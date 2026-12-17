#!/usr/bin/env node
// End-to-end test for the Agent Rooms Hub (hub/main.js).
//
// Starts a throwaway Hub, registers one node, pushes a room snapshot, reads it
// back through the admin API, and runs one message command through the full
// node acknowledgement / result flow. Also checks the console page and the
// protocol's duplicate protection.
import assert from 'node:assert/strict';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_VERSION = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).version;
const TEST_CA = await fs.readFile(path.join(ROOT, 'scripts/fixtures/tls/hub-test-cert.pem'));
const ADMIN = 'hub-test-admin-token-0123456789abcdef-abcdefghijklmnopqrstuvwxyz';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quotaOk = {
  asOf: 100,
  warnPercent: 80,
  level: 'ok',
  overallLevel: 'ok',
  hostPrompt: { used: 1, limit: 60, windowMs: 3_600_000, nextAt: null, resetAt: null, limited: false },
  pools: {
    agent: { used: 0, limit: 100 },
    human: { used: 0, limit: 10 },
    force: { used: 0, limit: 10 },
    total: { used: 0, limit: 120 },
  },
  room: { agent: { used: 0, limit: 40 }, queued: { mentions: 0, nextAt: null, hostLimited: false } },
  queued: { mentions: 0, nextAt: null, hostLimited: false },
};
const leaderReported = {
  handle: 'alpha',
  state: 'reported',
  kind: 'done',
  label: '完成',
  at: 4,
  supplement: 'rev2 就绪',
  progress: '已通过 12 项检查',
  next: '等待验收',
};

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
const closeServer = async (server) => {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
};

const request = async (base, method, pathname, options = {}) => {
  const headers = { accept: 'application/json', ...(options.headers || {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(base + pathname, { method, headers, body, signal: AbortSignal.timeout(10_000) });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, text, data, headers: response.headers };
};

const tlsHealthRequest = (url) => new Promise((resolve, reject) => {
  const req = https.get(url, { ca: TEST_CA, minVersion: 'TLSv1.2' }, (res) => {
    const protocol = res.socket?.getProtocol();
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, protocol }));
  });
  req.setTimeout(5_000, () => req.destroy(new Error('TLS request timed out')));
  req.on('error', reject);
});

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

  const startupEnv = (overrides) => ({
    ...process.env,
    HUB_HOST: '0.0.0.0',
    HUB_PORT: '0',
    HUB_DATA_DIR: path.join(os.tmpdir(), `agent-rooms-hub-startup-${process.pid}`),
    HUB_ADMIN_TOKEN: ADMIN,
    ...overrides,
  });
  const expectStartupFailure = async (extra, expected) => {
    const child = spawn(process.execPath, ['hub/main.js'], {
      cwd: ROOT,
      env: startupEnv(extra),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const result = await Promise.race([
      new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
      sleep(10_000).then(() => ({ timeout: true })),
    ]);
    if ('timeout' in result) {
      child.kill();
      throw new Error(`Hub did not reject invalid startup configuration: ${stderr}`);
    }
    assert.notEqual(result.code, 0, stderr);
    assert.match(stderr, expected);
  };
  await check('public HTTP and unguarded wildcard binds are refused at startup', async () => {
    await expectStartupFailure({
      HUB_ORIGIN: 'http://203.0.113.10',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '198.51.100.20/32',
    }, /public Hub URL must use HTTPS/);
    await expectStartupFailure({
      HUB_ORIGIN: 'http://127.0.0.1:8787',
      HUB_ALLOWED_CIDRS: '127.0.0.1/32',
    }, /HUB_ALLOW_WILDCARD_BIND=1/);
    await expectStartupFailure({
      HUB_ORIGIN: 'http://127.0.0.1:8787',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '127.0.0.1/32',
    }, /must bind to a loopback IP/);
    await expectStartupFailure({
      HUB_ORIGIN: 'http://127.0.0.1:8787',
      HUB_HOST: '192.0.2.10',
      HUB_ALLOWED_CIDRS: '198.51.100.20/32',
    }, /network listeners require HTTPS/i);
    await expectStartupFailure({
      HUB_ORIGIN: 'https://127.0.0.1',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '0.0.0.0/1,128.0.0.0/1',
      HUB_TLS_CERT_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-cert.pem'),
      HUB_TLS_KEY_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-key.pem'),
    }, /must not allow the entire Internet/);
  });
  await check('public HTTPS requires a certificate and private key', async () => {
    await expectStartupFailure({
      HUB_ORIGIN: 'https://203.0.113.10',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '198.51.100.20/32',
    }, /HUB_TLS_CERT_FILE and HUB_TLS_KEY_FILE are required/);
    await expectStartupFailure({
      HUB_ORIGIN: 'https://127.0.0.1',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '127.0.0.1/32',
      HUB_TLS_CERT_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-cert.pem'),
      HUB_TLS_KEY_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-wrong-key.pem'),
    }, /private key does not match/);
    await expectStartupFailure({
      HUB_ORIGIN: 'https://127.0.0.2',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '127.0.0.1/32',
      HUB_TLS_CERT_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-cert.pem'),
      HUB_TLS_KEY_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-key.pem'),
    }, /SAN does not match/);
    await expectStartupFailure({
      HUB_ORIGIN: 'https://127.0.0.1',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '127.0.0.1/32',
      HUB_TLS_CERT_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-expired-cert.pem'),
      HUB_TLS_KEY_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-key.pem'),
    }, /not currently valid/);
  });

  await check('HTTPS listener negotiates TLS and serves health with HSTS', async () => {
    const port = await freePort();
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-hub-tls-'));
    const base = `https://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ['hub/main.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        HUB_HOST: '127.0.0.1',
        HUB_PORT: String(port),
        HUB_ORIGIN: base,
        HUB_DATA_DIR: dataDir,
        HUB_ADMIN_TOKEN: ADMIN,
        HUB_ALLOWED_CIDRS: '127.0.0.1/32',
        HUB_TLS_CERT_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-cert.pem'),
        HUB_TLS_KEY_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-key.pem'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    let started = false;
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (child.exitCode !== null) throw new Error(`TLS Hub exited: ${output}`);
        try {
          const response = await tlsHealthRequest(`${base}/health`);
          assert.equal(response.status, 200, response.body);
          assert.match(response.protocol, /^TLSv1\.[23]$/);
          assert.equal(response.headers['strict-transport-security'], 'max-age=31536000');
          started = true;
          break;
        } catch { await sleep(100); }
      }
      assert.equal(started, true, `TLS Hub did not start: ${output}`);
    } finally {
      child.kill();
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        sleep(3_000),
      ]);
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-hub-test-'));
  const aclPort = await freePort();
  const aclDataDir = path.join(dataDir, 'acl-denied');
  const aclBase = `http://127.0.0.1:${aclPort}`;
  const aclChild = spawn(process.execPath, ['hub/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HUB_HOST: '127.0.0.1',
      HUB_PORT: String(aclPort),
      HUB_DATA_DIR: aclDataDir,
      HUB_ADMIN_TOKEN: ADMIN,
      HUB_ALLOWED_CIDRS: '198.51.100.20/32',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const aclState = { exited: false, code: null, output: '' };
  aclChild.stdout.setEncoding('utf8');
  aclChild.stderr.setEncoding('utf8');
  aclChild.stdout.on('data', (chunk) => { aclState.output += chunk; });
  aclChild.stderr.on('data', (chunk) => { aclState.output += chunk; });
  aclChild.once('exit', (code) => { aclState.exited = true; aclState.code = code; });
  try {
    await check('Hub rejects a non-allowlisted socket peer and ignores spoofed forwarding headers', async () => {
      let denied;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (aclState.exited) throw new Error(`ACL Hub exited with ${aclState.code}: ${aclState.output}`);
        try {
          denied = await request(aclBase, 'GET', '/health');
          break;
        } catch { await sleep(100); }
      }
      assert.equal(denied?.status, 403, denied?.text || aclState.output);
      const spoofed = await request(aclBase, 'GET', '/health', { headers: { 'x-forwarded-for': '198.51.100.20' } });
      assert.equal(spoofed.status, 403, spoofed.text);
    });
  } finally {
    aclChild.kill();
    await Promise.race([
      new Promise((resolve) => aclChild.once('exit', resolve)),
      sleep(3_000),
    ]);
    await fs.rm(aclDataDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['hub/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HUB_HOST: '127.0.0.1',
      HUB_PORT: String(port),
      HUB_DATA_DIR: dataDir,
      HUB_ADMIN_TOKEN: ADMIN,
      HUB_ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { out: '', err: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.out += chunk; });
  child.stderr.on('data', (chunk) => { logs.err += chunk; });
  const state = { exited: false, code: null };
  child.once('exit', (code) => { state.exited = true; state.code = code; });

  const admin = (method, pathname, body) => request(base, method, pathname, { token: ADMIN, body });
  let nodeId = '';
  let secret = '';

  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (state.exited) throw new Error(`Hub exited with ${state.code}\n${logs.out}\n${logs.err}`);
      try {
        const health = await request(base, 'GET', '/health');
        if (health.status === 200) break;
      } catch { /* retry */ }
      await sleep(100);
      if (attempt === 99) throw new Error(`Hub did not start\n${logs.out}\n${logs.err}`);
    }

    await check('health reports the protocol version', async () => {
      const answer = await request(base, 'GET', '/health');
      assert.equal(answer.status, 200);
      assert.equal(answer.data.name, 'agent-rooms-hub');
      assert.equal(answer.data.protocolVersion, 1);
      // The Hub and extension share the release version in package.json.
      assert.equal(answer.data.version, PACKAGE_VERSION);
      assert.ok(Array.isArray(answer.data.capabilities), 'health advertises capabilities');
      assert.ok(answer.data.capabilities.includes('inquiry-group'), 'health advertises inquiry-group');
    });

    await check('source IP allowlist uses the socket peer, not a forwarding header', async () => {
      const answer = await fetch(base + '/health', { headers: { 'x-forwarded-for': '203.0.113.77' } });
      assert.equal(answer.status, 200);
    });

    await check('admin routes require the admin token', async () => {
      const answer = await request(base, 'GET', '/v1/admin/nodes');
      assert.equal(answer.status, 401);
    });

    await check('browser login uses an HttpOnly session and CSRF-protected writes', async () => {
      const wrong = await request(base, 'POST', '/v1/auth/login', { body: { token: 'wrong' }, headers: { origin: base } });
      assert.equal(wrong.status, 401);
      const login = await request(base, 'POST', '/v1/auth/login', {
        body: { token: ADMIN }, headers: { origin: base },
      });
      assert.equal(login.status, 200, login.text);
      const setCookie = login.headers.getSetCookie?.()[0] || login.headers.get('set-cookie') || '';
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Strict/);
      const cookie = setCookie.split(';')[0];
      const session = await request(base, 'GET', '/v1/auth/session', { headers: { cookie } });
      assert.equal(session.status, 200);
      assert.equal(session.data.ticketWrites, false);
      const denied = await request(base, 'POST', '/v1/admin/registration-tokens', {
        body: { ttlSeconds: 900 }, headers: { cookie, origin: base },
      });
      assert.equal(denied.status, 401);
      const allowed = await request(base, 'POST', '/v1/admin/registration-tokens', {
        body: { ttlSeconds: 900 }, headers: { cookie, origin: base, 'x-hub-csrf': session.data.csrf },
      });
      assert.equal(allowed.status, 200, allowed.text);
      const csrfFail = await request(base, 'POST', '/v1/admin/registration-tokens', {
        body: { ttlSeconds: 900 }, headers: { cookie, origin: 'http://attacker.invalid', 'x-hub-csrf': session.data.csrf },
      });
      assert.equal(csrfFail.status, 403);
    });

    await check('the console is served and has no wildcard CORS', async () => {
      const answer = await fetch(base + '/');
      assert.equal(answer.status, 200);
      assert.match(answer.headers.get('content-type') || '', /text\/html/);
      assert.equal(answer.headers.get('access-control-allow-origin'), null);
      const html = await answer.text();
      assert.match(html, /Remote room console/);
      assert.match(html, /id="room-signals"/);
      assert.match(html, /id="messages-truncated"/);
      assert.match(html, /notice-label/);
      assert.match(html, /quota-signal/);
      assert.match(html, /leader-signal/);
      assert.match(html, /room-quota-guidance/);
      assert.match(html, /room-leader-detail/);
      assert.match(html, /最近活动/);
      assert.match(html, /最早/);
      assert.match(html, /非紧急等待自动重试/);
    });

    await check('one-time registration creates a node secret', async () => {
      const token = await admin('POST', '/v1/admin/registration-tokens', { ttlSeconds: 900 });
      assert.equal(token.status, 200);
      assert.ok(token.data.token);
      const registered = await request(base, 'POST', '/v1/nodes/register', {
        body: { token: token.data.token, name: 'Test PC', version: '0.2.1' },
      });
      assert.equal(registered.status, 200);
      assert.match(registered.data.nodeId, /^node_/);
      assert.ok(registered.data.nodeSecret);
      nodeId = registered.data.nodeId;
      secret = registered.data.nodeSecret;
      const again = await request(base, 'POST', '/v1/nodes/register', {
        body: { token: token.data.token, name: 'Second try', version: '0.2.1' },
      });
      assert.equal(again.status, 401);
    });

    await check('node credentials are required for node routes', async () => {
      const answer = await request(base, 'GET', '/v1/node/commands?wait=0');
      assert.equal(answer.status, 401);
    });

    await check('a room snapshot, message, runtime, doc and ticket sync', async () => {
      const quota = {
        ...quotaOk,
        level: 'warn',
        overallLevel: 'warn',
        room: { agent: { used: 32, limit: 40 }, queued: { mentions: 1, nextAt: 1200, hostLimited: false, reason: 'room-budget' } },
        queued: { mentions: 1, nextAt: 1200, hostLimited: false, reason: 'room-budget' },
      };
      const room = {
        roomId: 'r_test',
        name: 'Test room',
        createdAt: 1,
        notify: 'mentions',
        owner: 'you',
        leadHandle: 'alpha',
        members: [{ handle: 'alpha', joinedAt: 2, runtime: 'waiting', runtimeAt: 3 }],
        messageCount: 2,
        docCount: 1,
        ticketCount: 1,
        lastMessage: {
          id: 'm_notice',
          ts: 4.5,
          author: { kind: 'system', handle: 'rooms' },
          text: '[唤醒排队] 1 条提及排队',
          mentions: [],
          notice: true,
        },
        quota,
        leaderStatus: leaderReported,
        updatedAt: 4.5,
      };
      const noticeMessage = {
        id: 'm_notice',
        ts: 4.5,
        author: { kind: 'system', handle: 'rooms' },
        text: '[唤醒排队] 1 条提及排队',
        mentions: [],
        notice: true,
      };
      const answer = await request(base, 'POST', '/v1/node/sync', {
        token: secret,
        body: {
          batchId: 'batch-1',
          events: [
            { eventId: 'event-room', seq: 1, event: { type: 'room.upsert', room } },
            { eventId: 'event-message', seq: 2, event: { type: 'message.append', roomId: 'r_test', message: { id: 'm1', ts: 4, author: { kind: 'user', handle: 'you' }, text: 'hello', mentions: [] } } },
            { eventId: 'event-message-notice', seq: 3, event: { type: 'message.append', roomId: 'r_test', message: noticeMessage } },
            { eventId: 'event-runtime', seq: 4, event: { type: 'runtime.update', roomId: 'r_test', members: [{ handle: 'alpha', status: 'waiting', at: 5 }] } },
            { eventId: 'event-doc', seq: 5, event: { type: 'doc.upsert', roomId: 'r_test', doc: { id: 'd_one', title: 'Spec', format: 'markdown', summary: 'Spec', rev: 1, bytes: 5, updatedAt: 6, author: { kind: 'user', handle: 'you' }, updatedBy: { kind: 'user', handle: 'you' }, content: '# Hi\n' } } },
            { eventId: 'event-ticket', seq: 6, event: { type: 'ticket.upsert', roomId: 'r_test', ticket: { id: 't_one', num: 1, title: 'Fix it', description: '', status: 'open', priority: 'normal', assignee: null, createdBy: { kind: 'user', handle: 'you' }, createdAt: 7, updatedAt: 7, events: [{ ts: 7, kind: 'created', by: { kind: 'user', handle: 'you' }, text: 'Created.' }] } } },
          ],
        },
      });
      assert.equal(answer.status, 200, answer.text);
      assert.equal(answer.data.accepted, 6);
      assert.equal(answer.data.duplicates, 0);
      const duplicate = await request(base, 'POST', '/v1/node/sync', {
        token: secret,
        body: { batchId: 'batch-1', events: [{ eventId: 'event-room', seq: 1, event: { type: 'room.upsert', room } }] },
      });
      assert.equal(duplicate.status, 200, duplicate.text);
      assert.equal(duplicate.data.duplicates, 1);
    });

    await check('admin can list nodes and rooms, and read a room', async () => {
      const nodes = await admin('GET', '/v1/admin/nodes');
      assert.equal(nodes.status, 200);
      assert.equal(nodes.data.nodes.length, 1);
      assert.equal(nodes.data.nodes[0].name, 'Test PC');
      const rooms = await admin('GET', '/v1/admin/rooms');
      assert.equal(rooms.status, 200);
      assert.equal(rooms.data.rooms.length, 1);
      assert.equal(rooms.data.rooms[0].members[0].runtime, 'waiting');
      assert.equal(rooms.data.rooms[0].messageCount, 2);
      assert.equal(rooms.data.rooms[0].quota.level, 'warn');
      assert.equal(rooms.data.rooms[0].quota.room.queued.mentions, 1);
      assert.equal(rooms.data.rooms[0].quota.room.queued.reason, 'room-budget');
      assert.equal(rooms.data.rooms[0].quota.queued.reason, 'room-budget');
      assert.equal(rooms.data.rooms[0].leaderStatus.kind, 'done');
      assert.equal(rooms.data.rooms[0].leaderStatus.label, '完成');
      assert.equal(rooms.data.rooms[0].leaderStatus.supplement, 'rev2 就绪');
      assert.equal(rooms.data.rooms[0].leaderStatus.progress, '已通过 12 项检查');
      assert.equal(rooms.data.rooms[0].leaderStatus.next, '等待验收');
      assert.equal(rooms.data.rooms[0].lastMessage.notice, true);
      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/r_test`);
      assert.equal(detail.status, 200);
      assert.equal(detail.data.messages[0].text, 'hello');
      assert.equal(detail.data.messages[0].notice, undefined);
      assert.equal(detail.data.messages[1].notice, true);
      assert.equal(detail.data.room.quota.level, 'warn');
      assert.equal(detail.data.docs[0].title, 'Spec');
      assert.equal(detail.data.tickets[0].title, 'Fix it');
      const limited = await admin('GET', `/v1/admin/rooms/${nodeId}/r_test?limit=1`);
      assert.equal(limited.status, 200);
      assert.equal(limited.data.messages.length, 1);
      assert.equal(limited.data.messages[0].id, 'm_notice');
      assert.equal(limited.data.room.messageCount, 2);
      const doc = await admin('GET', `/v1/admin/rooms/${nodeId}/r_test/docs/d_one`);
      assert.equal(doc.data.content, '# Hi\n');
    });

    await check('admin command is queued, acked and completed', async () => {
      const created = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'message.post',
        payload: { text: 'from the phone', mentions: [] },
        idempotencyKey: 'phone-1',
      });
      assert.equal(created.status, 200, created.text);
      assert.equal(created.data.status, 'queued');
      const duplicate = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'message.post',
        payload: { text: 'from the phone', mentions: [] },
        idempotencyKey: 'phone-1',
      });
      assert.equal(duplicate.data.id, created.data.id);
      const polled = await request(base, 'GET', '/v1/node/commands?wait=0', { token: secret });
      assert.equal(polled.status, 200);
      assert.ok(polled.data.commands.some((command) => command.id === created.data.id));
      const ack = await request(base, 'POST', `/v1/node/commands/${created.data.id}/ack`, {
        token: secret,
        body: { status: 'running' },
      });
      assert.equal(ack.data.status, 'running');
      const result = await request(base, 'POST', `/v1/node/commands/${created.data.id}/result`, {
        token: secret,
        body: { status: 'succeeded', result: { messageId: 'm2' } },
      });
      assert.equal(result.data.status, 'succeeded');
      const read = await admin('GET', `/v1/admin/commands/${created.data.id}`);
      assert.equal(read.data.status, 'succeeded');
      assert.equal(read.data.result.messageId, 'm2');
    });

    await check('unknown commands and invalid payloads are rejected', async () => {
      const badType = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'drop.database', payload: {},
      });
      assert.equal(badType.status, 400);
      const badRoom = await admin('POST', `/v1/admin/rooms/${nodeId}/missing/commands`, {
        type: 'message.post', payload: { text: 'x' },
      });
      assert.equal(badRoom.status, 404);
      const wrongNode = await request(base, 'POST', '/v1/node/sync', {
        token: 'not-a-secret',
        body: { batchId: 'b', events: [] },
      });
      assert.equal(wrongNode.status, 401);
    });

    await check('new optional fields validate strictly while legacy snapshots stay compatible', async () => {
      const syncOne = (eventId, seq, event) => request(base, 'POST', '/v1/node/sync', {
        token: secret,
        body: { batchId: `validate-${eventId}`, events: [{ eventId, seq, event }] },
      });
      const legacyRoom = (roomId) => ({
        roomId,
        name: 'Legacy-shaped room',
        createdAt: 10,
        notify: 'mentions',
        owner: 'you',
        leadHandle: 'alpha',
        members: [{ handle: 'alpha', joinedAt: 11, runtime: 'unknown', runtimeAt: 11 }],
        messageCount: 0,
        docCount: 0,
        ticketCount: 0,
        lastMessage: null,
        updatedAt: 12,
        legacyExtra: { keep: true },
      });

      const badQuotaExtra = await syncOne('bad-quota-extra', 20, {
        type: 'room.upsert',
        room: { ...legacyRoom('r_bad'), quota: { ...quotaOk, guidance: 'private text' } },
      });
      assert.equal(badQuotaExtra.status, 400, badQuotaExtra.text);
      assert.match(String(badQuotaExtra.data?.error), /quota summary is invalid/i);
      const badQuotaShape = await syncOne('bad-quota-shape', 21, {
        type: 'room.upsert',
        room: { ...legacyRoom('r_bad'), quota: { ...quotaOk, level: 'almost-full' } },
      });
      assert.equal(badQuotaShape.status, 400, badQuotaShape.text);
      const badQuotaReason = await syncOne('bad-quota-reason', 21, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_bad'),
          quota: { ...quotaOk, queued: { ...quotaOk.queued, reason: 'free text secret' } },
        },
      });
      assert.equal(badQuotaReason.status, 400, badQuotaReason.text);
      assert.match(String(badQuotaReason.data?.error), /quota summary is invalid/i);

      const badLeaderExtra = await syncOne('bad-leader-extra', 22, {
        type: 'room.upsert',
        room: { ...legacyRoom('r_bad'), leaderStatus: { ...leaderReported, sessionId: 'ses_secret' } },
      });
      assert.equal(badLeaderExtra.status, 400, badLeaderExtra.text);
      assert.match(String(badLeaderExtra.data?.error), /leader status is invalid/i);
      const badLeaderUnknown = await syncOne('bad-leader-unknown', 23, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_bad'),
          leaderStatus: { handle: 'alpha', state: 'unknown', kind: 'unknown', label: '完成', at: null },
        },
      });
      assert.equal(badLeaderUnknown.status, 400, badLeaderUnknown.text);
      const badLeaderText = await syncOne('bad-leader-text', 23, {
        type: 'room.upsert',
        room: { ...legacyRoom('r_bad'), leaderStatus: { ...leaderReported, progress: 'x'.repeat(121) } },
      });
      assert.equal(badLeaderText.status, 400, badLeaderText.text);
      const badLeaderUnknownExtra = await syncOne('bad-leader-unknown-extra', 23, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_bad'),
          leaderStatus: { handle: 'alpha', state: 'unknown', kind: 'unknown', label: '', at: null, progress: '旧状态' },
        },
      });
      assert.equal(badLeaderUnknownExtra.status, 400, badLeaderUnknownExtra.text);
      const legacyLeader = await syncOne('legacy-leader', 30, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_legacy_leader'),
          leaderStatus: { handle: 'alpha', state: 'reported', kind: 'done', label: '完成', at: 7 },
        },
      });
      assert.equal(legacyLeader.status, 200, legacyLeader.text);
      const legacyLeaderView = (await admin('GET', '/v1/admin/rooms')).data.rooms.find((entry) => entry.roomId === 'r_legacy_leader');
      assert.ok(legacyLeaderView?.leaderStatus, 'legacy leader status was not stored');
      assert.equal(legacyLeaderView.leaderStatus.progress, undefined);
      assert.equal(legacyLeaderView.leaderStatus.next, undefined);
      const legacyLeaderDelete = await syncOne('legacy-leader-delete', 31, { type: 'room.delete', roomId: 'r_legacy_leader' });
      assert.equal(legacyLeaderDelete.status, 200, legacyLeaderDelete.text);
      const badLastNotice = await syncOne('bad-last-notice', 24, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_bad'),
          lastMessage: { id: 'm_bad', ts: 1, author: { kind: 'system', handle: 'rooms' }, text: 'x', mentions: [], notice: 'yes' },
        },
      });
      assert.equal(badLastNotice.status, 400, badLastNotice.text);
      const badMessageNotice = await syncOne('bad-message-notice', 25, {
        type: 'message.append',
        roomId: 'r_bad',
        message: { id: 'm_bad', ts: 1, author: { kind: 'system', handle: 'rooms' }, text: 'x', mentions: [], notice: 'yes' },
      });
      assert.equal(badMessageNotice.status, 400, badMessageNotice.text);

      const legacy = await syncOne('legacy-room', 26, { type: 'room.upsert', room: legacyRoom('r_legacy') });
      assert.equal(legacy.status, 200, legacy.text);
      const legacyRoomView = (await admin('GET', '/v1/admin/rooms')).data.rooms.find((entry) => entry.roomId === 'r_legacy');
      assert.ok(legacyRoomView, 'legacy room was not stored');
      assert.equal(legacyRoomView.quota, undefined);
      assert.equal(legacyRoomView.leaderStatus, undefined);
      assert.equal(legacyRoomView.lastMessage, null);
      const legacyDetail = await admin('GET', `/v1/admin/rooms/${nodeId}/r_legacy`);
      assert.equal(legacyDetail.status, 200);
      assert.equal(legacyDetail.data.room.quota, undefined);
      await syncOne('legacy-pause', 28, { type: 'room.pause', roomId: 'r_legacy' });
      const legacyPurge = await admin('POST', `/v1/admin/rooms/${nodeId}/r_legacy/purge`, { confirm: 'r_legacy' });
      assert.equal(legacyPurge.status, 200, legacyPurge.text);

      const hostLimit = {
        ...quotaOk,
        level: 'host-limit',
        overallLevel: 'host-limit',
        hostPrompt: { ...quotaOk.hostPrompt, used: 60, limited: true, nextAt: 2000 },
        queued: { mentions: 2, nextAt: 2000, hostLimited: true },
      };
      const abnormal = await syncOne('limits-room', 27, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_limits'),
          quota: hostLimit,
          leaderStatus: { handle: 'alpha', state: 'unknown', kind: 'unknown', label: '', at: null },
        },
      });
      assert.equal(abnormal.status, 200, abnormal.text);
      const limitsView = (await admin('GET', '/v1/admin/rooms')).data.rooms.find((entry) => entry.roomId === 'r_limits');
      assert.ok(limitsView, 'abnormal-state room was not stored');
      assert.equal(limitsView.quota.level, 'host-limit');
      assert.equal(limitsView.quota.queued.mentions, 2);
      assert.equal(limitsView.leaderStatus.state, 'unknown');
      assert.equal(limitsView.leaderStatus.label, '');
      await syncOne('limits-pause', 29, { type: 'room.pause', roomId: 'r_limits' });
      const limitsPurge = await admin('POST', `/v1/admin/rooms/${nodeId}/r_limits/purge`, { confirm: 'r_limits' });
      assert.equal(limitsPurge.status, 200, limitsPurge.text);
      const remaining = await admin('GET', '/v1/admin/rooms');
      assert.deepEqual(remaining.data.rooms.map((entry) => entry.roomId), ['r_test']);
    });

    await check('the node receives a second command after its first result', async () => {
      const created = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'message.post',
        payload: { text: 'a second phone message' },
      });
      assert.equal(created.status, 200, created.text);
      const polled = await request(base, 'GET', '/v1/node/commands?wait=0', { token: secret });
      assert.ok(polled.data.commands.some((command) => command.id === created.data.id));
    });

    await check('ticket writes are off by default and unshared copies require explicit purge', async () => {
      const denied = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'ticket.update', payload: { ticketId: 't_one', status: 'done' },
      });
      assert.equal(denied.status, 403);
      const paused = await request(base, 'POST', '/v1/node/sync', {
        token: secret,
        body: { batchId: 'pause-1', events: [{ eventId: 'pause-r_test', seq: 6, event: { type: 'room.pause', roomId: 'r_test' } }] },
      });
      assert.equal(paused.status, 200, paused.text);
      const detail = await admin('GET', '/v1/admin/rooms');
      assert.equal(detail.data.rooms[0].syncEnabled, false);
      const blocked = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'message.post', payload: { text: 'should not send' },
      });
      assert.equal(blocked.status, 403);
      const purge = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/purge`, { confirm: 'wrong-id' });
      assert.equal(purge.status, 400);
      const deleted = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/purge`, { confirm: 'r_test' });
      assert.equal(deleted.status, 200, deleted.text);
      assert.equal((await admin('GET', '/v1/admin/rooms')).data.rooms.length, 0);
    });
  } finally {
    child.kill();
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      sleep(3_000),
    ]);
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
