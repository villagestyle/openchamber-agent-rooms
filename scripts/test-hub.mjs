#!/usr/bin/env node
// End-to-end test for the Agent Rooms Hub (hub/main.js).
//
// Starts a throwaway Hub, registers one node, pushes a room snapshot, reads it
// back through the admin API, and runs one message command through the full
// node acknowledgement / result flow. Also checks the console page and the
// protocol's duplicate protection.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN = 'hub-test-admin-token-0123456789abcdef-abcdefghijklmnopqrstuvwxyz';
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

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-hub-test-'));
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
      assert.match(await answer.text(), /Remote room console/);
    });

    await check('one-time registration creates a node secret', async () => {
      const token = await admin('POST', '/v1/admin/registration-tokens', { ttlSeconds: 900 });
      assert.equal(token.status, 200);
      assert.ok(token.data.token);
      const registered = await request(base, 'POST', '/v1/nodes/register', {
        body: { token: token.data.token, name: 'Test PC', version: '0.2.0' },
      });
      assert.equal(registered.status, 200);
      assert.match(registered.data.nodeId, /^node_/);
      assert.ok(registered.data.nodeSecret);
      nodeId = registered.data.nodeId;
      secret = registered.data.nodeSecret;
      const again = await request(base, 'POST', '/v1/nodes/register', {
        body: { token: token.data.token, name: 'Second try', version: '0.2.0' },
      });
      assert.equal(again.status, 401);
    });

    await check('node credentials are required for node routes', async () => {
      const answer = await request(base, 'GET', '/v1/node/commands?wait=0');
      assert.equal(answer.status, 401);
    });

    await check('a room snapshot, message, runtime, doc and ticket sync', async () => {
      const room = {
        roomId: 'r_test',
        name: 'Test room',
        createdAt: 1,
        notify: 'mentions',
        owner: 'you',
        leadHandle: 'alpha',
        members: [{ handle: 'alpha', joinedAt: 2, runtime: 'waiting', runtimeAt: 3 }],
        messageCount: 1,
        docCount: 1,
        ticketCount: 1,
        lastMessage: { id: 'm1', ts: 4, author: { kind: 'user', handle: 'you' }, text: 'hello', mentions: [] },
        updatedAt: 4,
      };
      const answer = await request(base, 'POST', '/v1/node/sync', {
        token: secret,
        body: {
          batchId: 'batch-1',
          events: [
            { eventId: 'event-room', seq: 1, event: { type: 'room.upsert', room } },
            { eventId: 'event-message', seq: 2, event: { type: 'message.append', roomId: 'r_test', message: { id: 'm1', ts: 4, author: { kind: 'user', handle: 'you' }, text: 'hello', mentions: [] } } },
            { eventId: 'event-runtime', seq: 3, event: { type: 'runtime.update', roomId: 'r_test', members: [{ handle: 'alpha', status: 'waiting', at: 5 }] } },
            { eventId: 'event-doc', seq: 4, event: { type: 'doc.upsert', roomId: 'r_test', doc: { id: 'd_one', title: 'Spec', format: 'markdown', summary: 'Spec', rev: 1, bytes: 5, updatedAt: 6, author: { kind: 'user', handle: 'you' }, updatedBy: { kind: 'user', handle: 'you' }, content: '# Hi\n' } } },
            { eventId: 'event-ticket', seq: 5, event: { type: 'ticket.upsert', roomId: 'r_test', ticket: { id: 't_one', num: 1, title: 'Fix it', description: '', status: 'open', priority: 'normal', assignee: null, createdBy: { kind: 'user', handle: 'you' }, createdAt: 7, updatedAt: 7, events: [{ ts: 7, kind: 'created', by: { kind: 'user', handle: 'you' }, text: 'Created.' }] } } },
          ],
        },
      });
      assert.equal(answer.status, 200, answer.text);
      assert.equal(answer.data.accepted, 5);
      assert.equal(answer.data.duplicates, 0);
      const duplicate = await request(base, 'POST', '/v1/node/sync', {
        token: secret,
        body: { batchId: 'batch-1', events: [{ eventId: 'event-room', seq: 1, event: { type: 'room.upsert', room } }] },
      });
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
      assert.equal(rooms.data.rooms[0].messageCount, 1);
      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/r_test`);
      assert.equal(detail.status, 200);
      assert.equal(detail.data.messages[0].text, 'hello');
      assert.equal(detail.data.docs[0].title, 'Spec');
      assert.equal(detail.data.tickets[0].title, 'Fix it');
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
