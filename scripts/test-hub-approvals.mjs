#!/usr/bin/env node
// Hub-side tests for P1 approvals + Web Push (design §4.6).
//
// Starts a throwaway Hub and a loopback mock push service, registers a node,
// mirrors approvals through the real node sync endpoint, routes decisions as
// commands, and checks the public/admin API, push payload whitelist and TTL.
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createHmac, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN = 'hub-approval-test-admin-0123456789abcdefghijklmnopqrstuvwxyz';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});
const freePort = async () => {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};
const closeServer = (server) => new Promise((resolve) => {
  server.closeAllConnections?.();
  server.close(resolve);
});

const hkdfExpand = (prk, info, length) => {
  const infoBytes = Buffer.isBuffer(info) ? info : Buffer.from(info, 'utf8');
  const chunks = [];
  let previous = Buffer.alloc(0);
  let counter = 1;
  let total = 0;
  while (total < length) {
    previous = createHmac('sha256', prk)
      .update(Buffer.concat([previous, infoBytes, Buffer.from([counter])]))
      .digest();
    chunks.push(previous);
    total += previous.length;
    counter += 1;
  }
  return Buffer.concat(chunks).subarray(0, length);
};

// Decrypt an RFC 8291 aes128gcm body with the browser-side subscription key.
// This proves the Hub output is a record a real push service can deliver.
const decryptPush = (body, device) => {
  const salt = body.subarray(0, 16);
  const keyLength = body[20];
  const applicationServerPublic = body.subarray(21, 21 + keyLength);
  const ciphertext = body.subarray(21 + keyLength);
  const userAgentPublic = Buffer.from(device.keys.p256dh, 'base64url');
  const authSecret = Buffer.from(device.keys.auth, 'base64url');
  const sharedSecret = device.ecdh.computeSecret(applicationServerPublic);
  const prkKey = createHmac('sha256', authSecret).update(sharedSecret).digest();
  const ikm = hkdfExpand(
    prkKey,
    Buffer.concat([
      Buffer.from('WebPush: info\0', 'utf8'),
      userAgentPublic,
      applicationServerPublic,
    ]),
    32,
  );
  const prk = createHmac('sha256', salt).update(ikm).digest();
  const cek = hkdfExpand(prk, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdfExpand(prk, 'Content-Encoding: nonce\0', 12);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const record = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  let end = record.length;
  while (end > 0 && record[end - 1] === 0) end -= 1;
  assert.equal(record[end - 1], 2, 'the aes128gcm padding delimiter is missing');
  return JSON.parse(record.subarray(0, end - 1).toString('utf8'));
};

const request = async (base, method, pathname, options = {}) => {
  const headers = { accept: 'application/json', ...(options.headers || {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(base + pathname, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, text, data, headers: response.headers };
};

const waitFor = async (predicate, timeoutMs = 5_000, label = 'condition') => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}.`);
};

const main = async () => {
  const checks = [];
  let failures = 0;
  const check = async (name, fn) => {
    try {
      await fn();
      checks.push(name);
      console.log(`PASS  ${name}`);
    } catch (error) {
      failures += 1;
      console.log(`FAIL  ${name}`);
      console.log(String(error?.stack ?? error).replace(/^/gm, '      '));
    }
  };

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-hub-approvals-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;

  const pushRequests = [];
  const pushServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      pushRequests.push({
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks),
        at: Date.now(),
      });
      res.writeHead(201, { 'content-type': 'text/plain' });
      res.end('ok');
    });
  });
  const pushPort = await listen(pushServer);
  const pushEndpoint = `http://127.0.0.1:${pushPort}/push/device-1`;

  const hub = spawn(process.execPath, ['hub/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HUB_HOST: '127.0.0.1',
      HUB_PORT: String(port),
      HUB_DATA_DIR: dataDir,
      HUB_ADMIN_TOKEN: ADMIN,
      HUB_ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
      HUB_VAPID_SUBJECT: 'mailto:hub-test@example.invalid',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { out: '', err: '' };
  hub.stdout.setEncoding('utf8');
  hub.stderr.setEncoding('utf8');
  hub.stdout.on('data', (chunk) => { logs.out += chunk; });
  hub.stderr.on('data', (chunk) => { logs.err += chunk; });
  const hubState = { exited: false, code: null };
  hub.once('exit', (code) => { hubState.exited = true; hubState.code = code; });

  let cookie = '';
  let csrf = '';
  let nodeId = '';
  let secret = '';
  const subscriptionDevice = (() => {
    const ecdh = createECDH('prime256v1');
    return {
      ecdh,
      keys: {
        p256dh: ecdh.generateKeys().toString('base64url'),
        auth: randomBytes(16).toString('base64url'),
      },
    };
  })();
  const subscriptionKeys = subscriptionDevice.keys;
  let approvalV1 = null;

  const admin = (method, pathname, body, extraHeaders = {}) => request(base, method, pathname, {
    token: ADMIN,
    body,
    headers: extraHeaders,
  });
  const node = (method, pathname, body) => request(base, method, pathname, { token: secret, body });

  const sync = async (events) => request(base, 'POST', '/v1/node/sync', {
    token: secret,
    body: { batchId: `batch-${randomBytes(4).toString('hex')}`, events },
  });

  const pushPayloadLogs = () => logs.out.split(/\r?\n/)
    .filter((line) => line.includes('push payload') && line.includes('"type"'))
    .map((line) => {
      const start = line.indexOf('{');
      return start >= 0 ? JSON.parse(line.slice(start)) : null;
    })
    .filter(Boolean);

  try {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if (hubState.exited) throw new Error(`Hub exited with ${hubState.code}\n${logs.out}\n${logs.err}`);
      try {
        const health = await request(base, 'GET', '/health');
        if (health.status === 200) break;
      } catch { /* retry */ }
      if (attempt === 149) throw new Error(`Hub did not start\n${logs.out}\n${logs.err}`);
      await sleep(100);
    }

    await check('first start creates a private VAPID key file', async () => {
      const file = path.join(dataDir, 'push-vapid.json');
      const stat = await fs.stat(file);
      const record = JSON.parse(await fs.readFile(file, 'utf8'));
      assert.equal(typeof record.privateKeyJwk?.d, 'string');
      assert.equal(typeof record.publicKey, 'string');
      assert.equal(Buffer.from(record.publicKey, 'base64url').length, 65);
      const mode = stat.mode & 0o777;
      if (process.platform === 'win32') {
        // Windows reports synthesized 0666 bits; the ACL is the real guard.
        const acl = execFileSync('icacls', [file], { encoding: 'utf8', windowsHide: true })
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .join(' | ');
        console.log(`      VAPID file mode on Windows: 0o${mode.toString(8)}; ACL: ${acl}`);
      } else {
        assert.equal(mode, 0o600);
      }
    });

    await check('push public key is readable and is a P-256 point', async () => {
      const answer = await request(base, 'GET', '/v1/push/public-key');
      assert.equal(answer.status, 200, answer.text);
      assert.equal(Buffer.from(answer.data.publicKey, 'base64url').length, 65);
      assert.equal(Buffer.from(answer.data.publicKey, 'base64url')[0], 4);
    });

    await check('push subscription writes require admin auth and a valid endpoint', async () => {
      const body = { endpoint: pushEndpoint, keys: subscriptionKeys };
      const unauthenticated = await request(base, 'POST', '/v1/push/subscribe', { body });
      assert.equal(unauthenticated.status, 401);
      const login = await request(base, 'POST', '/v1/auth/login', {
        body: { token: ADMIN },
        headers: { origin: base },
      });
      assert.equal(login.status, 200, login.text);
      const setCookie = login.headers.getSetCookie?.()[0] || login.headers.get('set-cookie') || '';
      cookie = setCookie.split(';')[0];
      const session = await request(base, 'GET', '/v1/auth/session', { headers: { cookie } });
      assert.equal(session.status, 200, session.text);
      csrf = session.data.csrf;
      const noCsrf = await request(base, 'POST', '/v1/push/subscribe', {
        body,
        headers: { cookie, origin: base },
      });
      assert.equal(noCsrf.status, 401, noCsrf.text);
      const wrongCsrf = await request(base, 'POST', '/v1/push/subscribe', {
        body,
        headers: { cookie, origin: base, 'x-hub-csrf': 'wrong' },
      });
      assert.equal(wrongCsrf.status, 401, wrongCsrf.text);
      const insecure = await admin('POST', '/v1/push/subscribe', {
        endpoint: 'http://push.example.com/device',
        keys: subscriptionKeys,
      });
      assert.equal(insecure.status, 400, insecure.text);
      const badKeys = await admin('POST', '/v1/push/subscribe', {
        endpoint: pushEndpoint,
        keys: { p256dh: 'not-a-key', auth: subscriptionKeys.auth },
      });
      assert.equal(badKeys.status, 400, badKeys.text);
      const created = await request(base, 'POST', '/v1/push/subscribe', {
        body,
        headers: { cookie, origin: base, 'x-hub-csrf': csrf },
      });
      assert.equal(created.status, 201, created.text);
    });

    await check('the push subscription is upserted once per endpoint', async () => {
      const database = new DatabaseSync(path.join(dataDir, 'hub.sqlite'));
      try {
        const row = database.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE endpoint = ?')
          .get(pushEndpoint);
        assert.ok(row, 'the subscription row exists');
        assert.equal(row.p256dh, subscriptionKeys.p256dh);
        const count = () => database.prepare('SELECT count(*) AS n FROM push_subscriptions').get().n;
        assert.equal(count(), 1);
        const repeated = await request(base, 'POST', '/v1/push/subscribe', {
          body: { endpoint: pushEndpoint, keys: subscriptionKeys },
          headers: { cookie, origin: base, 'x-hub-csrf': csrf },
        });
        assert.equal(repeated.status, 201, repeated.text);
        assert.equal(count(), 1, 'the endpoint was inserted twice');
      } finally {
        database.close();
      }
    });

    await check('test push returns 201 and delivers an encrypted VAPID request', async () => {
      const answer = await admin('POST', '/v1/push/test', {});
      assert.equal(answer.status, 201, answer.text);
      assert.equal(answer.data.sent, 1);
      await waitFor(() => pushRequests.length >= 1, 3_000, 'the test push');
      const sent = pushRequests[pushRequests.length - 1];
      assert.equal(sent.headers['content-encoding'], 'aes128gcm');
      assert.equal(sent.headers.ttl, '3600');
      assert.equal(sent.headers.urgency, 'high');
      assert.match(String(sent.headers.authorization), /^vapid t=[^,]+,\s*k=/);
      assert.ok(sent.body.length > 100);
      assert.equal(sent.body.readUInt32BE(16), 4_096);
      assert.equal(sent.body[20], 65);
      const payload = pushPayloadLogs().find((entry) => entry.type === 'push.test');
      assert.ok(payload, 'test payload was logged');
      assert.deepEqual(Object.keys(payload).sort(), ['type', 'v']);
      assert.deepEqual(decryptPush(sent.body, subscriptionDevice), { v: 1, type: 'push.test' });
    });

    await check('one-time registration creates the simulated node', async () => {
      const token = await admin('POST', '/v1/admin/registration-tokens', { ttlSeconds: 900 });
      assert.equal(token.status, 200, token.text);
      const registered = await request(base, 'POST', '/v1/nodes/register', {
        body: { token: token.data.token, name: 'Test PC', version: '0.3.0' },
      });
      assert.equal(registered.status, 200, registered.text);
      nodeId = registered.data.nodeId;
      secret = registered.data.nodeSecret;
    });

    await check('a room and a pending approval sync to the Hub', async () => {
      const now = Date.now();
      const room = {
        roomId: 'r_hubtest',
        name: 'Launch room',
        createdAt: now,
        notify: 'mentions',
        owner: 'you',
        leadHandle: 'alpha',
        members: [{ handle: 'alpha', joinedAt: now, runtime: 'idle', runtimeAt: now }],
        messageCount: 1,
        docCount: 0,
        ticketCount: 0,
        lastMessage: { id: 'm_one', ts: now, author: { kind: 'system', handle: 'system' }, text: '审批请求：Deploy production build?（待批）', mentions: [] },
        updatedAt: now,
      };
      approvalV1 = {
        id: 'a_0123456789ab',
        roomId: 'r_hubtest',
        kind: 'approval',
        status: 'pending',
        title: 'Deploy production build?',
        body: 'BODY-MUST-NOT-LEAK-9f3c',
        options: [],
        requestedBy: { handle: 'alpha' },
        assignee: { sessionId: null, handle: 'you' },
        expiresAt: now + 60 * 60 * 1000,
        version: 1,
        events: [{ ts: now, kind: 'created', by: 'alpha', text: 'Approval requested.' }],
        createdAt: now,
        updatedAt: now,
      };
      const answer = await sync([
        { eventId: 'room-1', seq: 1, event: { type: 'room.upsert', room } },
        { eventId: 'approval-1', seq: 2, event: { type: 'approval.upsert', roomId: 'r_hubtest', approval: approvalV1 } },
        { eventId: 'message-1', seq: 3, event: { type: 'message.append', roomId: 'r_hubtest', message: room.lastMessage } },
      ]);
      assert.equal(answer.status, 200, answer.text);
      assert.equal(answer.data.accepted, 3);
      assert.equal(answer.data.duplicates, 0);
      assert.equal((await admin('GET', '/v1/admin/approvals?status=pending')).data.approvals.length, 1);
    });

    await check('a pending approval pushes a title-free, body-free payload', async () => {
      await waitFor(() => pushPayloadLogs().some((entry) => entry.type === 'approval.pending'), 4_000, 'the approval push');
      const payload = pushPayloadLogs().find((entry) => entry.type === 'approval.pending');
      assert.deepEqual(Object.keys(payload).sort(), ['count', 'nodeId', 'roomId', 'roomName', 'type', 'v']);
      assert.equal(payload.v, 1);
      assert.equal(payload.type, 'approval.pending');
      assert.equal(payload.nodeId, nodeId);
      assert.equal(payload.roomId, 'r_hubtest');
      assert.equal(payload.roomName, 'Launch room');
      assert.equal(payload.count, 1);
      const line = logs.out.split(/\r?\n/).find((entry) => entry.includes('"type":"approval.pending"')) || '';
      assert.ok(!line.includes('Deploy production build?'), 'the push payload leaked the approval title');
      assert.ok(!line.includes('BODY-MUST-NOT-LEAK-9f3c'), 'the push payload leaked the approval body');
      const delivered = pushRequests
        .map((entry) => {
          try { return { entry, payload: decryptPush(entry.body, subscriptionDevice) }; }
          catch { return { entry, payload: null }; }
        })
        .find((item) => item.payload && item.payload.type === 'approval.pending');
      assert.ok(delivered, 'the approval push decrypts with the subscription key');
      assert.deepEqual(delivered.payload, {
        v: 1,
        type: 'approval.pending',
        nodeId,
        roomId: 'r_hubtest',
        roomName: 'Launch room',
        count: 1,
      });
      assert.ok(!JSON.stringify(delivered.payload).includes('Deploy production build?'));
      assert.ok(!JSON.stringify(delivered.payload).includes('BODY-MUST-NOT-LEAK-9f3c'));
      const countBefore = pushRequests.length;
      await sync([{ eventId: 'approval-1-again', seq: 4, event: { type: 'approval.upsert', roomId: 'r_hubtest', approval: approvalV1 } }]);
      await sleep(400);
      assert.equal(pushRequests.length, countBefore, 'a duplicate pending upsert pushed again');
    });

    await check('cross-node, room and detail approval APIs answer', async () => {
      const all = await admin('GET', '/v1/admin/approvals?status=pending');
      assert.equal(all.status, 200, all.text);
      assert.equal(all.data.approvals.length, 1);
      assert.equal(all.data.pendingCount, 1);
      assert.equal(all.data.approvals[0].nodeId, nodeId);
      assert.equal(all.data.approvals[0].nodeName, 'Test PC');
      assert.equal(all.data.approvals[0].roomName, 'Launch room');
      const scoped = await admin('GET', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals?status=pending`);
      assert.equal(scoped.status, 200, scoped.text);
      assert.equal(scoped.data.approvals.length, 1);
      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/a_0123456789ab`);
      assert.equal(detail.status, 200, detail.text);
      assert.equal(detail.data.approval.title, 'Deploy production build?');
      assert.equal(detail.data.approval.body, 'BODY-MUST-NOT-LEAK-9f3c');
      const inbox = await admin('GET', '/v1/admin/approvals');
      assert.equal(inbox.data.approvals.length, 1);
      const badFilter = await admin('GET', '/v1/admin/approvals?status=whatever');
      assert.equal(badFilter.status, 400);
      const missing = await admin('GET', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/a_ffffffffffff`);
      assert.equal(missing.status, 404);
      const noAuth = await request(base, 'GET', '/v1/admin/approvals');
      assert.equal(noAuth.status, 401);
    });

    await check('decision validation rejects bad values, stale versions and unauthenticated writes', async () => {
      const pathname = `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/a_0123456789ab/decide`;
      const noAuth = await request(base, 'POST', pathname, {
        body: { value: 'approve', decisionId: 'dec-noauth' },
      });
      assert.equal(noAuth.status, 401);
      const badValue = await admin('POST', pathname, { value: 'answered', decisionId: 'dec-bad', expectedVersion: 1 });
      assert.equal(badValue.status, 400, badValue.text);
      const stale = await admin('POST', pathname, { value: 'approve', decisionId: 'dec-stale', expectedVersion: 2 });
      assert.equal(stale.status, 409, stale.text);
      const wrongRoom = await admin('POST', `/v1/admin/rooms/${nodeId}/missing/approvals/a_0123456789ab/decide`, {
        value: 'approve', decisionId: 'dec-room', expectedVersion: 1,
      });
      assert.equal(wrongRoom.status, 404);
    });

    await check('a decision becomes an idempotent approval.decide command', async () => {
      const pathname = `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/a_0123456789ab/decide`;
      const created = await admin('POST', pathname, {
        value: 'approve',
        message: 'ship it',
        decisionId: 'dec-1',
        expectedVersion: 1,
      });
      assert.equal(created.status, 200, created.text);
      assert.equal(created.data.command.type, 'approval.decide');
      assert.equal(created.data.command.status, 'queued');
      assert.equal(created.data.command.payload.approvalId, 'a_0123456789ab');
      assert.equal(created.data.command.payload.value, 'approve');
      assert.equal(created.data.command.payload.message, 'ship it');
      assert.equal(created.data.command.payload.decisionId, 'dec-1');
      assert.equal(created.data.command.payload.expectedVersion, 1);
      assert.equal(created.data.command.payload.sourceIp, '127.0.0.1');
      assert.equal(created.data.approval.status, 'pending');
      const repeated = await admin('POST', pathname, {
        value: 'approve',
        message: 'ship it',
        decisionId: 'dec-1',
        expectedVersion: 1,
      });
      assert.equal(repeated.status, 200, repeated.text);
      assert.equal(repeated.data.command.id, created.data.command.id);
      const polled = await node('GET', '/v1/node/commands?wait=0');
      const command = polled.data.commands.find((entry) => entry.id === created.data.command.id);
      assert.ok(command, 'the simulated node received the decision');
      assert.equal(command.type, 'approval.decide');
      const ack = await node('POST', `/v1/node/commands/${command.id}/ack`, { status: 'running' });
      assert.equal(ack.data.status, 'running');
      const result = await node('POST', `/v1/node/commands/${command.id}/result`, {
        status: 'succeeded',
        result: { approvalId: 'a_0123456789ab', status: 'approved', version: 2 },
      });
      assert.equal(result.data.status, 'succeeded');
      const read = await admin('GET', `/v1/admin/commands/${command.id}`);
      assert.equal(read.data.status, 'succeeded');
      globalThis.decisionCommandId = command.id;
    });

    await check('the decision mirrors back and clears the pending inbox', async () => {
      const now = Date.now();
      const decided = {
        ...approvalV1,
        status: 'approved',
        version: 2,
        decision: {
          by: { kind: 'remote-admin', handle: 'you' },
          at: now,
          value: 'approve',
          message: 'ship it',
          source: 'hub',
          ip: '127.0.0.1',
          commandId: globalThis.decisionCommandId,
          decisionId: 'dec-1',
        },
        events: [
          ...approvalV1.events,
          { ts: now, kind: 'decided', by: 'you', text: 'Approved from the Hub.' },
        ],
        updatedAt: now,
      };
      const answer = await sync([
        { eventId: 'approval-2', seq: 5, event: { type: 'approval.upsert', roomId: 'r_hubtest', approval: decided } },
      ]);
      assert.equal(answer.status, 200, answer.text);
      const pending = await admin('GET', '/v1/admin/approvals?status=pending');
      assert.equal(pending.data.approvals.length, 0);
      assert.equal(pending.data.pendingCount, 0);
      const inbox = await admin('GET', '/v1/admin/approvals');
      assert.equal(inbox.data.approvals.length, 1);
      assert.equal(inbox.data.approvals[0].status, 'approved');
      assert.equal(inbox.data.approvals[0].decision.commandId, globalThis.decisionCommandId);
      const again = await admin('POST', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/a_0123456789ab/decide`, {
        value: 'approve',
        message: 'ship it',
        decisionId: 'dec-1',
        expectedVersion: 1,
      });
      assert.equal(again.status, 200, again.text);
      assert.equal(again.data.command.id, globalThis.decisionCommandId);
      const different = await admin('POST', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/a_0123456789ab/decide`, {
        value: 'deny',
        decisionId: 'dec-2',
        expectedVersion: 2,
      });
      assert.equal(different.status, 409, different.text);
    });

    await check('older approval versions cannot roll a decision back', async () => {
      const answer = await sync([
        { eventId: 'approval-old', seq: 6, event: { type: 'approval.upsert', roomId: 'r_hubtest', approval: approvalV1 } },
      ]);
      assert.equal(answer.status, 200, answer.text);
      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/a_0123456789ab`);
      assert.equal(detail.data.approval.status, 'approved');
      assert.equal(detail.data.approval.version, 2);
    });

    await check('inquiries accept option values and keep decision ids idempotent', async () => {
      const now = Date.now();
      const inquiry = {
        id: 'a_112233445566',
        roomId: 'r_hubtest',
        kind: 'inquiry',
        status: 'pending',
        title: 'Which target?',
        body: 'Choose a deployment target.',
        options: [{ value: 'staging', label: 'Staging' }, { value: 'production', label: 'Production' }],
        requestedBy: { handle: 'alpha' },
        assignee: { sessionId: null, handle: 'you' },
        expiresAt: now + 60 * 60 * 1000,
        version: 1,
        events: [{ ts: now, kind: 'created', by: 'alpha' }],
        createdAt: now,
        updatedAt: now,
      };
      const synced = await sync([
        { eventId: 'inquiry-1', seq: 7, event: { type: 'approval.upsert', roomId: 'r_hubtest', approval: inquiry } },
      ]);
      assert.equal(synced.status, 200, synced.text);
      const pathname = `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/a_112233445566/decide`;
      const answer = await admin('POST', pathname, {
        value: 'production',
        message: 'go live',
        decisionId: 'dec-inquiry-1',
        expectedVersion: 1,
      });
      assert.equal(answer.status, 200, answer.text);
      assert.equal(answer.data.command.payload.value, 'production');
      const conflict = await admin('POST', pathname, {
        value: 'staging',
        decisionId: 'dec-inquiry-1',
        expectedVersion: 1,
      });
      assert.equal(conflict.status, 409, conflict.text);
      const bad = await admin('POST', pathname, {
        value: 'another answer',
        decisionId: 'dec-inquiry-2',
        expectedVersion: 1,
      });
      assert.equal(bad.status, 200, bad.text);
      assert.equal(bad.data.command.payload.value, 'another answer');
    });

    await check('inquiry groups sync as one row, validate per question and key commands by decision id', async () => {
      const now = Date.now();
      const group = {
        id: 'a_998877665544',
        roomId: 'r_hubtest',
        kind: 'inquiry-group',
        status: 'pending',
        title: 'Confirm the rollout',
        body: 'Three checks before the window.',
        options: [],
        questions: [
          {
            id: 'scope',
            prompt: 'Test Hub only?',
            kind: 'choice',
            required: true,
            allowNA: false,
            options: [{ value: 'test', label: 'Test only' }, { value: 'prod', label: 'Includes production' }],
          },
          { id: 'window', prompt: 'Window acceptable?', kind: 'boolean', required: true, allowNA: true, options: [] },
          { id: 'notes', prompt: 'Anything else?', kind: 'text', required: false, allowNA: false, options: [] },
        ],
        requestedBy: { handle: 'alpha' },
        assignee: { sessionId: null, handle: 'you' },
        expiresAt: now + 60 * 60 * 1000,
        version: 1,
        events: [{ ts: now, kind: 'created', by: 'alpha' }],
        createdAt: now,
        updatedAt: now,
      };
      const synced = await sync([
        { eventId: 'group-1', seq: 7, event: { type: 'approval.upsert', roomId: 'r_hubtest', approval: group } },
      ]);
      assert.equal(synced.status, 200, synced.text);

      const list = await admin('GET', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals?status=pending`);
      const row = list.data.approvals.filter((entry) => entry.id === group.id);
      assert.equal(row.length, 1, 'one group must be one Hub row, never one row per question');
      assert.deepEqual(row[0].questions.map((question) => question.id), ['scope', 'window', 'notes']);

      const pathname = `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/${group.id}/decide`;
      const noVersion = await admin('POST', pathname, {
        answers: [
          { questionId: 'scope', state: 'value', value: 'test' },
          { questionId: 'window', state: 'na' },
          { questionId: 'notes', state: 'skipped' },
        ],
        value: '',
        decisionId: 'dec-group-noversion',
      });
      assert.equal(noVersion.status, 400, noVersion.text);
      assert.match(noVersion.data.error, /expectedVersion/);

      const wrongNa = await admin('POST', pathname, {
        answers: [
          { questionId: 'scope', state: 'na' },
          { questionId: 'window', state: 'na' },
          { questionId: 'notes', state: 'skipped' },
        ],
        value: '',
        decisionId: 'dec-group-bad',
        expectedVersion: 1,
      });
      assert.equal(wrongNa.status, 400, wrongNa.text);
      assert.equal(wrongNa.data.questionId, 'scope');
      assert.equal(wrongNa.data.errors[0].code, 'na_not_allowed');

      const accepted = await admin('POST', pathname, {
        answers: [
          { questionId: 'scope', state: 'value', value: 'test' },
          { questionId: 'window', state: 'na' },
          { questionId: 'notes', state: 'skipped' },
        ],
        value: '',
        message: 'Window confirmed.',
        decisionId: 'dec-group-1',
        expectedVersion: 1,
      });
      assert.equal(accepted.status, 200, accepted.text);
      assert.equal(accepted.data.command.payload.value, '', 'a group command keeps the value empty');
      assert.deepEqual(
        accepted.data.command.payload.answers.map((answer) => [answer.questionId, answer.state, answer.value]),
        [['scope', 'value', 'test'], ['window', 'na', undefined], ['notes', 'skipped', undefined]],
      );

      const replay = await admin('POST', pathname, {
        answers: [
          { questionId: 'scope', state: 'value', value: 'test' },
          { questionId: 'window', state: 'na' },
          { questionId: 'notes', state: 'skipped' },
        ],
        value: '',
        message: 'Window confirmed.',
        decisionId: 'dec-group-1',
        expectedVersion: 1,
      });
      assert.equal(replay.status, 200, replay.text);
      assert.equal(replay.data.command.id, accepted.data.command.id, 'the same decision id returns the same command');

      const conflict = await admin('POST', pathname, {
        answers: [
          { questionId: 'scope', state: 'value', value: 'prod' },
          { questionId: 'window', state: 'value', value: true },
          { questionId: 'notes', state: 'skipped' },
        ],
        value: '',
        decisionId: 'dec-group-1',
        expectedVersion: 1,
      });
      assert.equal(conflict.status, 409, conflict.text);
      assert.equal(conflict.data.code, 'decision_conflict');

      const versionConflict = await admin('POST', pathname, {
        answers: [
          { questionId: 'scope', state: 'value', value: 'test' },
          { questionId: 'window', state: 'na' },
          { questionId: 'notes', state: 'skipped' },
        ],
        value: '',
        decisionId: 'dec-group-1',
        expectedVersion: 2,
      });
      assert.equal(versionConflict.status, 409, versionConflict.text);
      assert.equal(versionConflict.data.code, 'decision_conflict', 'the same decisionId with another expectedVersion is a conflict');

      const omittedVersion = await admin('POST', pathname, {
        answers: [
          { questionId: 'scope', state: 'value', value: 'test' },
          { questionId: 'window', state: 'na' },
          { questionId: 'notes', state: 'skipped' },
        ],
        value: '',
        decisionId: 'dec-group-1',
      });
      assert.equal(omittedVersion.status, 409, omittedVersion.text);
      assert.equal(omittedVersion.data.code, 'decision_conflict');
    });

    await check('Hub normalizes an omitted optional group answer and refuses a 7-option question', async () => {
      const now = Date.now();
      const optionalGroup = {
        id: 'a_776655443322',
        roomId: 'r_hubtest',
        kind: 'inquiry-group',
        status: 'pending',
        title: 'Omitted optional answer',
        body: 'notes is optional',
        options: [],
        questions: [
          { id: 'scope', prompt: 'Only test Hub?', kind: 'choice', required: true, allowNA: false, options: [{ value: 'test', label: 'Test' }] },
          { id: 'notes', prompt: 'Anything else?', kind: 'text', required: false, allowNA: false, options: [] },
        ],
        requestedBy: { handle: 'alpha' },
        assignee: { sessionId: null, handle: 'you' },
        expiresAt: now + 60 * 60 * 1000,
        version: 1,
        events: [{ ts: now, kind: 'created', by: 'alpha' }],
        createdAt: now,
        updatedAt: now,
      };
      const synced = await sync([{ eventId: 'group-optional-1', seq: 10, event: { type: 'approval.upsert', roomId: 'r_hubtest', approval: optionalGroup } }]);
      assert.equal(synced.status, 200, synced.text);

      const pathname = `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/${optionalGroup.id}/decide`;
      const decided = await admin('POST', pathname, {
        answers: [{ questionId: 'scope', state: 'value', value: 'test' }],
        value: '',
        decisionId: 'dec-group-optional',
        expectedVersion: 1,
      });
      assert.equal(decided.status, 200, decided.text);
      assert.deepEqual(
        decided.data.command.payload.answers.map((answer) => [answer.questionId, answer.state, answer.value]),
        [['scope', 'value', 'test'], ['notes', 'skipped', undefined]],
        'the Hub normalizes the omitted optional answer to skipped',
      );

      const seven = {
        ...optionalGroup,
        id: 'a_665544332211',
        title: 'Seven options',
        questions: [{
          id: 'pick',
          prompt: 'Pick one?',
          kind: 'choice',
          required: true,
          allowNA: false,
          options: Array.from({ length: 7 }, (_, index) => ({ value: `opt${index}`, label: `Option ${index}` })),
        }],
      };
      const rejected = await sync([{ eventId: 'group-seven-1', seq: 11, event: { type: 'approval.upsert', roomId: 'r_hubtest', approval: seven } }]);
      assert.equal(rejected.status, 400, rejected.text);
      assert.match(rejected.data.error, /approval snapshot is invalid/);
      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/${seven.id}`);
      assert.equal(detail.status, 404, 'the invalid snapshot was not stored');
    });

    await check('Hub group payloads keep XSS literals without session ids and the page keeps one nonce script', async () => {
      const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>';
      const now = Date.now();
      const group = {
        id: 'a_554433221100',
        roomId: 'r_hubtest',
        kind: 'inquiry-group',
        status: 'pending',
        title: `XSS ${payload}`,
        body: 'Literal XSS payloads are stored unchanged.',
        options: [],
        questions: [{
          id: 'note',
          prompt: `Prompt ${payload}`,
          kind: 'choice',
          required: false,
          allowNA: false,
          options: [{ value: 'a', label: `Label ${payload}` }],
        }],
        requestedBy: { handle: 'alpha' },
        assignee: { sessionId: null, handle: 'you' },
        expiresAt: now + 60 * 60 * 1000,
        version: 1,
        events: [{ ts: now, kind: 'created', by: 'alpha' }],
        createdAt: now,
        updatedAt: now,
      };
      const synced = await sync([{ eventId: 'group-xss-1', seq: 12, event: { type: 'approval.upsert', roomId: 'r_hubtest', approval: group } }]);
      assert.equal(synced.status, 200, synced.text);

      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/${group.id}`);
      assert.equal(detail.status, 200, detail.text);
      const blob = JSON.stringify(detail.data);
      assert.equal(detail.data.approval.title, `XSS ${payload}`);
      assert.equal(detail.data.approval.questions[0].prompt, `Prompt ${payload}`);
      assert.equal(detail.data.approval.questions[0].options[0].label, `Label ${payload}`);
      assert.equal(detail.data.approval.requestedBy.sessionId, undefined);
      assert.equal(detail.data.approval.requestedBy.handle, 'alpha');
      assert.equal(detail.data.approval.body, 'Literal XSS payloads are stored unchanged.');
      assert.equal(blob.includes('ses_'), false, 'no session id is stored in the Hub snapshot');
      const sent = await admin('POST', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/${group.id}/decide`, {
        answers: [{ questionId: 'note', state: 'value', value: 'a' }],
        value: '',
        decisionId: 'dec-group-xss',
        expectedVersion: 1,
      });
      assert.equal(sent.status, 200, sent.text);
      assert.equal(sent.data.command.payload.answers[0].value, 'a');
      const commandBlob = JSON.stringify(sent.data.command);
      assert.equal(commandBlob.includes('ses_'), false);

      const page = await fetch(base + '/');
      const html = await page.text();
      assert.equal(html.match(/<script\b/gi)?.length, 1, 'one inline script');
      const csp = page.headers.get('content-security-policy') || '';
      const nonceMatches = csp.match(/'nonce-([^']+)'/g) || [];
      assert.equal(nonceMatches.length, 1, 'one CSP nonce');
      assert.match(html, /<script nonce="[^"]+">/, 'the script carries the nonce');
      assert.equal(/<script[^>]*\son\w+=/i.test(html), false, 'no inline event handler');
    });

    await check('1-question and 10-question groups each push one pending notification on the Hub', async () => {
      const groupsBefore = (await admin('GET', '/v1/admin/approvals?status=pending')).data.pendingCount;
      const pushesBefore = pushRequests.length;
      const now = Date.now();
      const makeGroup = (id, title, questions) => ({
        id,
        roomId: 'r_hubtest',
        kind: 'inquiry-group',
        status: 'pending',
        title,
        body: 'Group push probe',
        options: [],
        questions,
        requestedBy: { handle: 'alpha' },
        assignee: { sessionId: null, handle: 'you' },
        expiresAt: now + 60 * 60 * 1000,
        version: 1,
        events: [{ ts: now, kind: 'created', by: 'alpha' }],
        createdAt: now,
        updatedAt: now,
      });
      const one = makeGroup('a_443322110099', 'One question', [
        { id: 'only', prompt: 'Only?', kind: 'text', required: true, allowNA: false, options: [] },
      ]);
      const ten = makeGroup('a_332211009988', 'Ten questions', Array.from({ length: 10 }, (_, index) => ({
        id: `q${index}`, prompt: `Question ${index}`, kind: 'text', required: false, allowNA: false, options: [],
      })));
      const synced = await sync([
        { eventId: 'group-push-1', seq: 13, event: { type: 'approval.upsert', roomId: 'r_hubtest', approval: one } },
        { eventId: 'group-push-10', seq: 14, event: { type: 'approval.upsert', roomId: 'r_hubtest', approval: ten } },
      ]);
      assert.equal(synced.status, 200, synced.text);
      await waitFor(() => pushRequests.length >= pushesBefore + 2, 4_000, 'two group pending pushes');
      await sleep(250);
      assert.equal(pushRequests.length, pushesBefore + 2, 'one push per group, not per question');
      const groupPushes = pushPayloadLogs()
        .filter((entry) => entry.type === 'approval.pending' && entry.roomId === 'r_hubtest')
        .slice(-2);
      assert.equal(groupPushes.length, 2);
      assert.ok(groupPushes.every((entry) => Object.keys(entry).sort().join(',') === 'count,nodeId,roomId,roomName,type,v'));
      const pending = await admin('GET', '/v1/admin/approvals?status=pending');
      assert.equal(pending.data.pendingCount, groupsBefore + 2, 'badge counts groups, not questions');
      const rows = pending.data.approvals.filter((entry) => [one.id, ten.id].includes(entry.id));
      assert.equal(rows.length, 2);

      const decideOne = await admin('POST', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/${one.id}/decide`, {
        answers: [{ questionId: 'only', state: 'value', value: 'ok' }],
        value: '',
        decisionId: 'dec-group-push-1',
        expectedVersion: 1,
      });
      assert.equal(decideOne.status, 200, decideOne.text);
      const decideTen = await admin('POST', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/${ten.id}/decide`, {
        answers: [],
        value: '',
        decisionId: 'dec-group-push-10',
        expectedVersion: 1,
      });
      assert.equal(decideTen.status, 200, decideTen.text);
      assert.equal(decideTen.data.command.payload.answers.length, 10);
      assert.ok(decideTen.data.command.payload.answers.every((answer) => answer.state === 'skipped'));
      await sleep(350);
      assert.equal(pushRequests.length, pushesBefore + 2, 'a decision does not re-push the pending notification');
    });

    await check('a paused room rejects new decisions', async () => {
      const paused = await sync([
        { eventId: 'pause-1', seq: 8, event: { type: 'room.pause', roomId: 'r_hubtest' } },
      ]);
      assert.equal(paused.status, 200, paused.text);
      const denied = await admin('POST', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/a_112233445566/decide`, {
        value: 'staging',
        decisionId: 'dec-paused',
        expectedVersion: 1,
      });
      assert.equal(denied.status, 403, denied.text);
      const resumed = await sync([
        { eventId: 'resume-1', seq: 9, event: { type: 'room.upsert', room: {
          roomId: 'r_hubtest', name: 'Launch room', createdAt: Date.now(), notify: 'mentions', owner: 'you',
          leadHandle: 'alpha', members: [], messageCount: 1, docCount: 0, ticketCount: 0,
          lastMessage: null, updatedAt: Date.now(),
        } } },
      ]);
      assert.equal(resumed.status, 200, resumed.text);
    });

    await check('an undelivered decision expires after the 30 second TTL', async () => {
      const created = await admin('POST', `/v1/admin/rooms/${nodeId}/r_hubtest/approvals/a_112233445566/decide`, {
        value: 'staging',
        decisionId: 'dec-offline',
        expectedVersion: 1,
      });
      assert.equal(created.status, 200, created.text);
      const ttl = created.data.command.expiresAt - created.data.command.createdAt;
      assert.equal(ttl, 30_000);
      const started = Date.now();
      await sleep(31_000);
      const read = await admin('GET', `/v1/admin/commands/${created.data.command.id}`);
      assert.ok(Date.now() - started >= 30_000);
      assert.equal(read.data.status, 'expired', read.text);
      assert.match(read.data.error, /expired/i);
      console.log(`      command ${created.data.command.id} expired after ${Math.round((Date.now() - created.data.command.createdAt) / 1000)}s with no node delivery.`);
    });

    await check('the service worker, manifest and CSP are wired', async () => {
      const page = await fetch(base + '/');
      assert.equal(page.status, 200);
      const csp = page.headers.get('content-security-policy') || '';
      assert.match(csp, /worker-src 'self'/);
      assert.match(csp, /manifest-src 'self'/);
      assert.match(csp, /connect-src 'self'/);
      const html = await page.text();
      assert.match(html, /manifest\.webmanifest/);
      assert.match(html, /id="approvals-open"/);
      const manifest = await request(base, 'GET', '/manifest.webmanifest');
      assert.equal(manifest.status, 200);
      assert.match(manifest.headers.get('content-type') || '', /application\/manifest\+json/);
      assert.equal(manifest.data.display, 'standalone');
      const worker = await request(base, 'GET', '/sw.js');
      assert.equal(worker.status, 200);
      assert.match(worker.headers.get('content-type') || '', /text\/javascript/);
      assert.match(worker.headers.get('cache-control') || '', /no-cache/);
      assert.match(worker.text, /approval\.pending/);
      const icon = await fetch(base + '/icon-192.png');
      assert.equal(icon.status, 200);
      assert.match(icon.headers.get('content-type') || '', /image\/png/);
    });

    await check('unsubscribe removes the device and stops pushes', async () => {
      const before = pushRequests.length;
      const removed = await admin('POST', '/v1/push/unsubscribe', { endpoint: pushEndpoint });
      assert.equal(removed.status, 200, removed.text);
      const tested = await admin('POST', '/v1/push/test', {});
      assert.equal(tested.status, 201, tested.text);
      assert.equal(tested.data.subscriptions, 0);
      assert.equal(tested.data.sent, 0);
      await sleep(300);
      assert.equal(pushRequests.length, before);
    });
  } finally {
    hub.kill();
    await Promise.race([
      new Promise((resolve) => hub.once('exit', resolve)),
      sleep(3_000),
    ]);
    await closeServer(pushServer).catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  }

  console.log(`\n${checks.length} checks, ${failures} failed.`);
  if (failures) {
    console.log('--- hub stdout ---');
    console.log(logs.out);
    console.log('--- hub stderr ---');
    console.log(logs.err);
    process.exitCode = 1;
  }
};

await main();
