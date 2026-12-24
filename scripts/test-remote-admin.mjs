#!/usr/bin/env node
// Tests for the P2 remote Hub administration proxy.
//
//   node scripts/test-remote-admin.mjs
//
// Starts the built service against a throwaway data directory and a mock Hub,
// then exercises the loopback `/hub/admin/*` routes:
//   - status is unconfigured and never contains the admin token
//   - connect proves the token first and rejects 401 without saving
//   - HTTP is limited to explicitly allowed private addresses
//   - nodes/rooms/detail/docs/approvals/commands/purge/revoke are proxied
//   - redirects, 403 and unauthenticated service requests are refused
//   - remote administration never touches the local room store
//   - disconnect deletes hub-admin.json
//
// No external dependencies. Exits 1 when any check fails.

import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'remote-admin-test-service-token';
const ADMIN = 'hub-admin-token-0123456789abcdefghijklmnopqrstuvwxyz';
const NODE_ID = 'node_remote1';
const ROOM_ID = 'r_remote1';
const APPROVAL_ID = 'a_0123456789ab';
const HEALTH_TIMEOUT_MS = 10_000;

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
  const headers = { accept: 'application/json' };
  if (options.auth !== false) headers.authorization = `Bearer ${TOKEN}`;
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(base + pathname, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(options.timeout || 15_000),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, text, data };
};

const readBody = (req) => new Promise((resolve) => {
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    try { resolve(raw ? JSON.parse(raw) : null); } catch { resolve(null); }
  });
});

const now = Date.now();
const approval = {
  id: APPROVAL_ID,
  roomId: ROOM_ID,
  kind: 'approval',
  status: 'pending',
  title: 'Deploy the remote build?',
  body: 'The staging checks passed.',
  options: [],
  requestedBy: { handle: 'builder' },
  assignee: { sessionId: null, handle: 'you' },
  expiresAt: now + 3_600_000,
  version: 1,
  events: [{ ts: now, kind: 'created', by: 'builder' }],
  createdAt: now,
  updatedAt: now,
};
const quota = {
  asOf: now,
  warnPercent: 80,
  level: 'warn',
  overallLevel: 'warn',
  hostPrompt: { used: 0, limit: 60, windowMs: 3_600_000, nextAt: null, resetAt: null, limited: false },
  pools: {
    agent: { used: 0, limit: 100 },
    human: { used: 0, limit: 10 },
    force: { used: 0, limit: 10 },
    total: { used: 0, limit: 120 },
  },
  room: { agent: { used: 32, limit: 40 }, queued: { mentions: 1, nextAt: now + 30_000, hostLimited: false, reason: 'room-budget' } },
  queued: { mentions: 1, nextAt: now + 30_000, hostLimited: false, reason: 'room-budget' },
};
const leaderStatus = {
  handle: 'builder',
  state: 'reported',
  kind: 'done',
  label: '完成',
  at: now,
  supplement: 'rev2 就绪',
  progress: '已通过 12 项检查',
  next: '等待验收',
};
const noticeMessage = {
  id: 'm_remote3',
  ts: now,
  author: { kind: 'system', handle: 'rooms' },
  text: '仅在所属机器面板可操作。',
  mentions: [],
  notice: true,
};
const room = {
  nodeId: NODE_ID,
  syncEnabled: true,
  roomId: ROOM_ID,
  name: 'Remote room',
  createdAt: now,
  notify: 'mentions',
  owner: 'you',
  leadHandle: 'builder',
  members: [{ handle: 'builder', joinedAt: now, runtime: 'idle', runtimeAt: now }],
  messageCount: 3,
  docCount: 1,
  ticketCount: 1,
  lastMessage: noticeMessage,
  quota,
  leaderStatus,
  updatedAt: now,
};
const messages = [
  { id: 'm_remote1', ts: now - 2_000, author: { kind: 'system', handle: 'system' }, text: '审批请求：Deploy the remote build?（待批）', mentions: [] },
  {
    id: 'm_remote2',
    ts: now - 1_000,
    author: { kind: 'agent', handle: 'builder' },
    text: 'Remote message from the node',
    mentions: [],
  },
  room.lastMessage,
];
const docs = [{
  id: 'd_remote1', title: 'Remote notes', format: 'markdown', summary: 'Remote document',
  rev: 1, bytes: 17, updatedAt: now, author: { kind: 'agent', handle: 'builder' },
  updatedBy: { kind: 'agent', handle: 'builder' },
}];
const tickets = [{
  id: 't_remote1', num: 1, title: 'Remote ticket', description: 'Do the remote thing',
  status: 'open', priority: 'normal', assignee: { handle: 'builder' },
  createdBy: { kind: 'agent', handle: 'builder' }, createdAt: now, updatedAt: now,
  events: [{ ts: now, kind: 'created', by: { kind: 'agent', handle: 'builder' }, text: 'opened' }],
}];

const startMockHub = () => {
  const state = {
    requests: [],
    commands: new Map(),
    authFailures: 0,
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await readBody(req);
    state.requests.push({
      method: req.method,
      path: url.pathname + url.search,
      authorization: req.headers.authorization ?? '',
    });
    const send = (status, value) => {
      // Inject fields an upstream/new DTO might accidentally add. None is a
      // legitimate local Panel addressing exception on /hub/admin/**.
      const payload = JSON.stringify({ ...value, unexpected: { sessionId: 'ses_Upstream123', leadSessionId: 'ses_Lead123', text: 'upstream ses_Text123' } });
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
    };
    if (req.headers.authorization !== `Bearer ${ADMIN}`) {
      state.authFailures += 1;
      send(401, { error: 'Admin credentials are required.' });
      return;
    }
    if (url.pathname === '/v1/admin/nodes' && req.method === 'GET') {
      send(200, {
        nodes: [{
          id: NODE_ID, name: 'Test PC', version: '0.3.0', createdAt: now,
          lastSeenAt: Date.now(), roomCount: 1, lastSeq: 9,
        }],
      });
      return;
    }
    if (url.pathname === '/v1/admin/rooms' && req.method === 'GET') {
      const filtered = url.searchParams.get('nodeId') && url.searchParams.get('nodeId') !== NODE_ID ? [] : [room];
      send(200, { rooms: filtered });
      return;
    }
    if (url.pathname === `/v1/admin/rooms/${NODE_ID}/${ROOM_ID}` && req.method === 'GET') {
      send(200, { room, messages, docs, tickets, ticketWrites: true });
      return;
    }
    if (url.pathname === `/v1/admin/rooms/${NODE_ID}/${ROOM_ID}/docs/d_remote1` && req.method === 'GET') {
      send(200, { doc: docs[0], content: '# Remote notes\n\nproxied content' });
      return;
    }
    if (url.pathname === '/v1/admin/approvals' && req.method === 'GET') {
      send(200, { approvals: [{ ...approval, nodeId: NODE_ID, nodeName: 'Test PC', roomName: room.name }], pendingCount: 1 });
      return;
    }
    if (url.pathname === `/v1/admin/rooms/${NODE_ID}/${ROOM_ID}/approvals` && req.method === 'GET') {
      send(200, { approvals: [{ ...approval, nodeId: NODE_ID, nodeName: 'Test PC', roomName: room.name }], pendingCount: 1 });
      return;
    }
    if (url.pathname === `/v1/admin/rooms/${NODE_ID}/${ROOM_ID}/approvals/${APPROVAL_ID}` && req.method === 'GET') {
      send(200, { approval: { ...approval, nodeId: NODE_ID, nodeName: 'Test PC', roomName: room.name } });
      return;
    }
    if (url.pathname === `/v1/admin/rooms/${NODE_ID}/${ROOM_ID}/approvals/${APPROVAL_ID}/decide` && req.method === 'POST') {
      if (!body || typeof body.value !== 'string' || typeof body.decisionId !== 'string') {
        send(400, { error: 'The decision payload is invalid.' });
        return;
      }
      const command = {
        id: 'cmd_decide1', nodeId: NODE_ID, roomId: ROOM_ID, type: 'approval.decide',
        payload: { approvalId: APPROVAL_ID, ...body }, status: 'queued',
        createdAt: Date.now(), expiresAt: Date.now() + 30_000,
      };
      state.commands.set(command.id, command);
      send(200, { command, approval: { ...approval, nodeId: NODE_ID, roomName: room.name } });
      return;
    }
    if (url.pathname === `/v1/admin/rooms/${NODE_ID}/${ROOM_ID}/commands` && req.method === 'POST') {
      if (!body || !['message.post', 'ticket.create', 'ticket.update'].includes(body.type)) {
        send(400, { error: 'The command payload is invalid.' });
        return;
      }
      const command = {
        id: 'cmd_message1', nodeId: NODE_ID, roomId: ROOM_ID, type: body.type,
        payload: body.payload, status: 'queued', createdAt: Date.now(), expiresAt: Date.now() + 30_000,
      };
      state.commands.set(command.id, command);
      send(200, command);
      return;
    }
    if (url.pathname.startsWith('/v1/admin/commands/') && req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.split('/').pop());
      const command = state.commands.get(id);
      if (!command) {
        send(404, { error: 'Command not found.' });
        return;
      }
      const type = command.type;
      const result = type === 'approval.decide'
        ? { approvalId: APPROVAL_ID, status: 'approved', version: 2 }
        : { messageId: 'm_remote_new' };
      send(200, { ...command, status: 'succeeded', completedAt: Date.now(), result });
      return;
    }
    if (url.pathname === `/v1/admin/rooms/${NODE_ID}/${ROOM_ID}/purge` && req.method === 'POST') {
      if (!body || body.confirm !== ROOM_ID) {
        send(400, { error: 'Confirm the room id before deleting its stored copy.' });
        return;
      }
      send(200, { ok: true });
      return;
    }
    if (url.pathname === `/v1/admin/nodes/${NODE_ID}/revoke` && req.method === 'POST') {
      send(200, { ok: true });
      return;
    }
    send(404, { error: 'Not found.' });
  });
  return { server, state };
};

const startStatusServer = (status, body) => {
  const state = { hits: 0 };
  const server = http.createServer((req, res) => {
    state.hits += 1;
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', location: '/v1/admin/nodes' });
    res.end(JSON.stringify(body));
  });
  return { server, state };
};

const startService = ({ port, callbackUrl, dataDir }) => {
  const child = spawn(process.execPath, ['service/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: TOKEN,
      OPENCHAMBER_HOST_CALLBACK_URL: callbackUrl,
      OPENCHAMBER_AGENT_ROOMS_DIR: dataDir,
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dataDir, 'leads'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout += chunk; });
  child.stderr.on('data', (chunk) => { logs.stderr += chunk; });
  const state = { exited: false, code: null };
  child.once('exit', (code) => {
    state.exited = true;
    state.code = code;
  });
  return { child, logs, state };
};

const waitForHealth = async (api, service) => {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let last = 'no attempt';
  while (Date.now() < deadline) {
    if (service.state.exited) {
      throw new Error(`service exited before becoming healthy\n${service.logs.stdout}\n${service.logs.stderr}`);
    }
    try {
      const answer = await api('GET', '/health', { timeout: 1_500 });
      if (answer.status === 200) return answer;
      last = `HTTP ${answer.status}`;
    } catch (error) {
      last = error.message;
    }
    await sleep(100);
  }
  throw new Error(`service did not answer /health: ${last}\n${service.logs.stdout}\n${service.logs.stderr}`);
};

const containsToken = (value) => JSON.stringify(value).includes(ADMIN);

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

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-remote-admin-'));
  const callback = http.createServer((req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE' } }));
  });
  const callbackPort = await listen(callback);
  const servicePort = await freePort();
  const service = startService({
    port: servicePort,
    callbackUrl: `http://127.0.0.1:${callbackPort}`,
    dataDir,
  });
  const base = `http://127.0.0.1:${servicePort}`;
  const api = (method, pathname, options = {}) => request(base, method, pathname, options);

  const hub = startMockHub();
  const hubPort = await listen(hub.server);
  const hubUrl = `http://127.0.0.1:${hubPort}`;

  const redirect = startStatusServer(302, { error: 'moved' });
  const redirectPort = await listen(redirect.server);
  const forbidden = startStatusServer(403, { error: 'The client IP is not allowed by HUB_ALLOWED_CIDRS.' });
  const forbiddenPort = await listen(forbidden.server);

  try {
    await waitForHealth(api, service);

    await check('unconfigured status exposes no token', async () => {
      const answer = await api('GET', '/hub/admin/status');
      assert.equal(answer.status, 200, answer.text);
      assert.deepEqual(answer.data, { configured: false });
      assert.equal(answer.text.includes(ADMIN), false);
    });

    await check('the service token is required for every admin route', async () => {
      const answer = await api('GET', '/hub/admin/status', { auth: false });
      assert.equal(answer.status, 401, answer.text);
    });

    await check('connect refuses a wrong token without saving it', async () => {
      const answer = await api('POST', '/hub/admin/connect', {
        body: { url: hubUrl, token: 'definitely-not-the-admin-token', allowPrivateHttp: true },
      });
      assert.equal(answer.status, 401, answer.text);
      assert.equal(answer.data.code, 'auth');
      await assert.rejects(fs.stat(path.join(dataDir, 'hub-admin.json')));
      assert.equal(hub.state.authFailures >= 1, true);
    });

    await check('public HTTP needs an explicit private-address allow', async () => {
      const noFlag = await api('POST', '/hub/admin/test', {
        body: { url: 'http://93.184.216.34:8080', token: ADMIN, allowPrivateHttp: false },
      });
      assert.equal(noFlag.status, 400, noFlag.text);
      const publicWithFlag = await api('POST', '/hub/admin/test', {
        body: { url: 'http://93.184.216.34:8080', token: ADMIN, allowPrivateHttp: true },
      });
      assert.equal(publicWithFlag.status, 400, publicWithFlag.text);
      assert.match(publicWithFlag.data.error, /private|HTTPS/i);
    });

    await check('a redirect is refused instead of carrying the token', async () => {
      const answer = await api('POST', '/hub/admin/test', {
        body: { url: `http://127.0.0.1:${redirectPort}`, token: ADMIN, allowPrivateHttp: true },
      });
      assert.equal(answer.status, 502, answer.text);
      assert.equal(answer.data.code, 'redirect');
      assert.equal(redirect.state.hits, 1);
      assert.equal(redirect.state.hits, 1);
    });

    await check('a Hub 403 is forwarded as a forbidden error', async () => {
      const answer = await api('POST', '/hub/admin/test', {
        body: { url: `http://127.0.0.1:${forbiddenPort}`, token: ADMIN, allowPrivateHttp: true },
      });
      assert.equal(answer.status, 403, answer.text);
      assert.equal(answer.data.code, 'forbidden');
    });

    await check('an HTTPS probe against a plain HTTP Hub reports a TLS error', async () => {
      const answer = await api('POST', '/hub/admin/test', {
        body: { url: `https://127.0.0.1:${hubPort}`, token: ADMIN, allowPrivateHttp: true },
      });
      assert.equal(answer.status, 502, answer.text);
      assert.equal(answer.data.code, 'tls');
    });

    await check('connect saves hub-admin.json and reports the node count', async () => {
      const answer = await api('POST', '/hub/admin/connect', {
        body: { url: hubUrl, name: 'Local test Hub', token: ADMIN, allowPrivateHttp: true },
      });
      assert.equal(answer.status, 200, answer.text);
      assert.equal(answer.data.configured, true);
      assert.equal(answer.data.nodeCount, 1);
      assert.equal(answer.data.url, hubUrl);
      assert.equal(answer.data.name, 'Local test Hub');
      assert.equal(answer.text.includes(ADMIN), false);
      const file = path.join(dataDir, 'hub-admin.json');
      const raw = JSON.parse(await fs.readFile(file, 'utf8'));
      assert.equal(raw.token, ADMIN);
      assert.equal(raw.allowPrivateHttp, true);
      if (process.platform === 'win32') {
        await sleep(150);
        const acl = execFileSync('icacls', [file], { encoding: 'utf8', windowsHide: true });
        assert.match(acl, /Administrator|Users|OWNER|F:/i);
      } else {
        assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
      }
      const status = await api('GET', '/hub/admin/status');
      assert.equal(status.data.configured, true);
      assert.equal(status.data.healthy, true);
      assert.equal(containsToken(status.data), false);
    });

    await check('nodes and rooms are proxied with a Bearer header and clean URLs', async () => {
      const start = hub.state.requests.length;
      const nodes = await api('GET', '/hub/admin/nodes');
      assert.equal(nodes.status, 200, nodes.text);
      assert.equal(nodes.data.nodes[0].id, NODE_ID);
      assert.equal(nodes.text.includes(ADMIN), false);
      const rooms = await api('GET', `/hub/admin/rooms?nodeId=${NODE_ID}`);
      assert.equal(rooms.status, 200, rooms.text);
      assert.equal(rooms.data.rooms[0].roomId, ROOM_ID);
      assert.equal(rooms.data.rooms[0].quota.level, 'warn');
      assert.equal(rooms.data.rooms[0].quota.room.queued.mentions, 1);
      assert.equal(rooms.data.rooms[0].quota.room.queued.reason, 'room-budget');
      assert.equal(rooms.data.rooms[0].leaderStatus.kind, 'done');
      assert.equal(rooms.data.rooms[0].lastMessage.notice, true);
      const detail = await api('GET', `/hub/admin/rooms/${NODE_ID}/${ROOM_ID}?limit=50`);
      assert.doesNotMatch(detail.text, /ses_[A-Za-z0-9]+|sessionId/i);
      assert.equal(detail.data.unexpected.text, 'upstream [SESSION_ID]');
      assert.equal(detail.status, 200, detail.text);
      assert.equal(detail.data.messages.length, 3);
      assert.equal(detail.data.messages[1].notice, undefined);
      assert.equal(detail.data.messages[2].notice, true);
      assert.equal(detail.data.room.quota.overallLevel, 'warn');
      assert.equal(detail.data.room.leaderStatus.state, 'reported');
      assert.equal(detail.data.room.leaderStatus.label, '完成');
      assert.equal(detail.data.room.leaderStatus.supplement, 'rev2 就绪');
      assert.equal(detail.data.room.leaderStatus.progress, '已通过 12 项检查');
      assert.equal(detail.data.room.leaderStatus.next, '等待验收');
      assert.equal(detail.data.docs[0].title, 'Remote notes');
      assert.equal(detail.data.tickets[0].title, 'Remote ticket');
      assert.equal(detail.data.ticketWrites, true, 'service preserves the Hub remote ticket-write gate');
      const doc = await api('GET', `/hub/admin/rooms/${NODE_ID}/${ROOM_ID}/docs/d_remote1`);
      assert.equal(doc.status, 200, doc.text);
      assert.match(doc.data.content, /proxied content/);
      assert.ok(hub.state.requests.length > start);
      for (const entry of hub.state.requests) {
        assert.equal(entry.path.includes(ADMIN), false);
      }
      for (const entry of hub.state.requests.slice(start)) {
        assert.equal(entry.authorization, `Bearer ${ADMIN}`);
      }
    });

    await check('approvals are listed with node and room names', async () => {
      const inbox = await api('GET', '/hub/admin/approvals?limit=100');
      assert.equal(inbox.status, 200, inbox.text);
      assert.equal(inbox.data.pendingCount, 1);
      assert.equal(inbox.data.approvals[0].nodeId, NODE_ID);
      assert.equal(inbox.data.approvals[0].roomName, 'Remote room');
      const roomList = await api('GET', `/hub/admin/rooms/${NODE_ID}/${ROOM_ID}/approvals`);
      assert.equal(roomList.status, 200, roomList.text);
      const detail = await api('GET', `/hub/admin/rooms/${NODE_ID}/${ROOM_ID}/approvals/${APPROVAL_ID}`);
      assert.equal(detail.data.approval.title, 'Deploy the remote build?');
      const bad = await api('GET', '/hub/admin/approvals?status=whatever');
      assert.equal(bad.status, 400, bad.text);
    });

    await check('a message command is created and can be polled', async () => {
      const created = await api('POST', '/hub/admin/commands', {
        body: {
          nodeId: NODE_ID, roomId: ROOM_ID, type: 'message.post',
          payload: { text: 'Remote hello from the panel' }, idempotencyKey: 'panel-msg-1',
        },
      });
      assert.equal(created.status, 200, created.text);
      assert.equal(created.data.id, 'cmd_message1');
      assert.equal(created.data.type, 'message.post');
      const polled = await api('GET', '/hub/admin/commands/cmd_message1');
      assert.equal(polled.status, 200, polled.text);
      assert.equal(polled.data.status, 'succeeded');
      assert.equal(polled.data.result.messageId, 'm_remote_new');
      const unsupported = await api('POST', '/hub/admin/commands', {
        body: { nodeId: NODE_ID, roomId: ROOM_ID, type: 'room.delete', payload: {} },
      });
      assert.equal(unsupported.status, 400, unsupported.text);
    });

    await check('a remote approval decision becomes a command with expectedVersion', async () => {
      const answer = await api('POST', `/hub/admin/rooms/${NODE_ID}/${ROOM_ID}/approvals/${APPROVAL_ID}/decide`, {
        body: {
          value: 'approve', message: 'ship it', decisionId: 'dec_remote_1', expectedVersion: 1,
        },
      });
      assert.equal(answer.status, 200, answer.text);
      assert.equal(answer.data.command.type, 'approval.decide');
      assert.equal(answer.data.command.payload.decisionId, 'dec_remote_1');
      const polled = await api('GET', '/hub/admin/commands/cmd_decide1');
      assert.equal(polled.data.status, 'succeeded');
      assert.equal(polled.data.result.status, 'approved');
      const bad = await api('POST', `/hub/admin/rooms/${NODE_ID}/${ROOM_ID}/approvals/${APPROVAL_ID}/decide`, {
        body: { value: 'approve' },
      });
      assert.equal(bad.status, 400, bad.text);
    });

    await check('purge and revoke require the exact confirmation and work', async () => {
      const bad = await api('POST', `/hub/admin/rooms/${NODE_ID}/${ROOM_ID}/purge`, {
        body: { confirm: 'Remote room' },
      });
      assert.equal(bad.status, 400, bad.text);
      const good = await api('POST', `/hub/admin/rooms/${NODE_ID}/${ROOM_ID}/purge`, {
        body: { confirm: ROOM_ID },
      });
      assert.equal(good.status, 200, good.text);
      const revoke = await api('POST', `/hub/admin/nodes/${NODE_ID}/revoke`);
      assert.equal(revoke.status, 200, revoke.text);
    });

    await check('remote work never touches the local room store', async () => {
      const created = await api('POST', '/rooms', { body: { name: 'Local only' } });
      assert.equal(created.status, 200, created.text);
      const localId = created.data.room.id;
      const state = await api('GET', '/state');
      const ids = state.data.rooms.map((entry) => entry.id);
      assert.deepEqual(ids, [localId]);
      assert.equal(ids.includes(ROOM_ID), false);
      const messages = await api('GET', `/rooms/${localId}/messages`);
      assert.equal(messages.data.messages.some((message) => String(message.text).includes('Remote hello')), false);
      assert.equal(state.text.includes('Remote hello'), false);
      assert.equal(state.text.includes(APPROVAL_ID), false);
      assert.equal(state.text.includes(ROOM_ID), false);
    });

    await check('switching to another Hub needs an explicit replace', async () => {
      const answer = await api('POST', '/hub/admin/connect', {
        body: { url: `http://localhost:${hubPort + 1}`, token: ADMIN, allowPrivateHttp: true },
      });
      assert.equal(answer.status, 409, answer.text);
      assert.equal(answer.data.code, 'switch-required');
    });

    await check('disconnect deletes the stored token', async () => {
      const answer = await api('POST', '/hub/admin/disconnect', { body: {} });
      assert.equal(answer.status, 200, answer.text);
      await assert.rejects(fs.stat(path.join(dataDir, 'hub-admin.json')));
      const status = await api('GET', '/hub/admin/status');
      assert.deepEqual(status.data, { configured: false });
      const nodes = await api('GET', '/hub/admin/nodes');
      assert.equal(nodes.status, 409, nodes.text);
      assert.equal(nodes.data.code, 'not-configured');
    });

    await check('the admin token does not appear in service logs', async () => {
      const logs = service.logs.stdout + service.logs.stderr;
      assert.equal(logs.includes(ADMIN), false);
    });
  } finally {
    service.child.kill();
    await closeServer(hub.server);
    await closeServer(redirect.server);
    await closeServer(forbidden.server);
    await closeServer(callback);
    await sleep(150);
    try {
      await fs.rm(dataDir, { recursive: true, force: true });
    } catch { /* keep the temp dir for inspection */ }
  }

  console.log(`\n${checks.length} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
};

main().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
