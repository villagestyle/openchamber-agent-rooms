#!/usr/bin/env node
// Approval/inquiry harness for the local service and the OpenCode plugin.
//
//   node scripts/test-approvals.mjs
//
// Covers the P1 core: entity shape, state machine, idempotent decisions,
// expectedVersion 409, 401/403, option and free-text answers, cancellation,
// expiry without a wake, one wake per decision, the plugin tools, and the
// node -> Hub approval.upsert / approval.decide round trip against a mock Hub.
//
// No external dependencies. Exits 1 when any check fails; the temp dir is kept
// on failure for inspection.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'approval-test-token';
const ROOM_ID = 'r_testapprovals';
const ROOM_NAME = 'approval-room';
const LOCAL_ROOM_ID = 'r_testapprovalslocal';
const LOCAL_ROOM_NAME = 'local-approval-room';
const NOTIFY_ROOM_ID = 'r_testnotifygroups';
const NOTIFY_ROOM_NAME = 'notify-merge-room';
const LEGACY_APPROVAL_ID = 'a_aaaaaaaaaaaa';
const SESSION = {
  worker: 'ses_worker1111',
  other: 'ses_other2222',
};
const HEALTH_TIMEOUT_MS = 10_000;
const WAKE_WAIT_MS = 8_000;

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

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-rooms-approvals-${randomUUID().slice(0, 8)}-`));
process.env.OPENCHAMBER_AGENT_ROOMS_DIR = tempDir;
process.env.OPENCHAMBER_AGENT_ROOMS_LEADS_DIR = path.join(tempDir, 'leads');
await fs.mkdir(path.join(tempDir, 'leads'), { recursive: true });

// ---------------------------------------------------------------------------
// Fixture: one shared room with two agent members, no lead-session gate.

const now = Date.now();
const room = {
  id: ROOM_ID,
  name: ROOM_NAME,
  createdAt: now,
  createdBy: 'user',
  owner: 'you',
  leadSessionId: null,
  notify: 'mentions',
  remote: true,
  members: [
    { sessionId: SESSION.worker, handle: 'worker', joinedAt: now, lastReadAt: now },
    { sessionId: SESSION.other, handle: 'other', joinedAt: now, lastReadAt: now },
  ],
};
const localRoom = {
  ...room,
  id: LOCAL_ROOM_ID,
  name: LOCAL_ROOM_NAME,
  remote: false,
};
const notifyRoom = {
  ...room,
  id: NOTIFY_ROOM_ID,
  name: NOTIFY_ROOM_NAME,
  remote: false,
};
await fs.writeFile(path.join(tempDir, 'rooms.json'), JSON.stringify({ v: 1, rooms: [room, localRoom, notifyRoom] }, null, 2), 'utf8');
await fs.mkdir(path.join(tempDir, 'messages'), { recursive: true });
await fs.mkdir(path.join(tempDir, 'approvals'), { recursive: true });
await fs.writeFile(path.join(tempDir, 'approvals', `${LOCAL_ROOM_ID}.json`), JSON.stringify({
  v: 1,
  approvals: [{
    id: LEGACY_APPROVAL_ID,
    roomId: LOCAL_ROOM_ID,
    kind: 'approval',
    status: 'approved',
    title: 'Legacy departed requester',
    body: 'Legacy fixture',
    options: [{ value: 'approve', label: 'Approve' }, { value: 'deny', label: 'Deny' }],
    requestedBy: { sessionId: 'ses_departedrequester', handle: 'departed' },
    assignee: { sessionId: 'ses_legacyapprovalassignee', handle: 'you' },
    expiresAt: Date.now() + 60_000,
    version: 2,
    events: [{ ts: now, kind: 'created', by: '@departed', text: 'Legacy fixture event' }],
    createdAt: now,
    updatedAt: now,
  }],
}, null, 2), 'utf8');

const messageFile = path.join(tempDir, 'messages', `${ROOM_ID}.jsonl`);
const approvalFile = path.join(tempDir, 'approvals', `${ROOM_ID}.json`);

async function readMessagesFor(roomId) {
  try {
    const raw = await fs.readFile(path.join(tempDir, 'messages', `${roomId}.jsonl`), 'utf8');
    return raw.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function readMessages() {
  return readMessagesFor(ROOM_ID);
}

async function readApprovalFileFor(roomId) {
  return JSON.parse(await fs.readFile(path.join(tempDir, 'approvals', `${roomId}.json`), 'utf8'));
}

async function readApprovalFile() {
  return JSON.parse(await fs.readFile(approvalFile, 'utf8'));
}

async function rewriteApproval(approvalId, patch) {
  const store = await readApprovalFile();
  const approval = store.approvals.find((entry) => entry.id === approvalId);
  assert.ok(approval, `approval ${approvalId} should exist on disk`);
  Object.assign(approval, patch);
  await fs.writeFile(approvalFile, JSON.stringify(store, null, 2), 'utf8');
}

// ---------------------------------------------------------------------------
// Mock Hub: accepts sync batches, serves queued commands and records results.

const startMockHub = () => {
  const state = { events: [], results: [], commands: [], syncs: 0, groupCapability: true };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const send = (status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(value));
      };
      if (url.pathname === '/health' && req.method === 'GET') {
        send(200, state.groupCapability
          ? { ok: true, name: 'agent-rooms-hub', version: '0.3.12', protocolVersion: 1, capabilities: ['inquiry-group'], now: Date.now() }
          : { ok: true, name: 'agent-rooms-hub', version: '0.3.10', protocolVersion: 1, now: Date.now() });
        return;
      }
      if (url.pathname === '/v1/node/sync' && req.method === 'POST') {
        state.syncs += 1;
        for (const envelope of body?.events ?? []) state.events.push(envelope.event);
        send(200, { accepted: body?.events?.length ?? 0, duplicates: 0, lastSeq: state.syncs });
        return;
      }
      if (url.pathname === '/v1/node/heartbeat' && req.method === 'POST') {
        send(200, { ok: true, now: Date.now(), protocolVersion: 1 });
        return;
      }
      if (url.pathname === '/v1/node/commands' && req.method === 'GET') {
        const next = state.commands.shift();
        if (next) {
          send(200, { commands: [next] });
          return;
        }
        // Long-poll like the real Hub, but short enough for a fast test.
        setTimeout(() => send(200, { commands: [] }), 400);
        return;
      }
      const ack = url.pathname.match(/^\/v1\/node\/commands\/([^/]+)\/ack$/);
      if (ack && req.method === 'POST') {
        send(200, { id: decodeURIComponent(ack[1]), status: 'running' });
        return;
      }
      const result = url.pathname.match(/^\/v1\/node\/commands\/([^/]+)\/result$/);
      if (result && req.method === 'POST') {
        state.results.push({ id: decodeURIComponent(result[1]), body });
        send(200, { id: decodeURIComponent(result[1]), status: body?.status ?? 'succeeded' });
        return;
      }
      send(404, { error: 'not found' });
    });
  });
  return { server, state };
};

const hub = startMockHub();
const hubPort = await listen(hub.server);
await fs.writeFile(path.join(tempDir, 'hub.json'), JSON.stringify({
  url: `http://127.0.0.1:${hubPort}`,
  name: 'approval-test-hub',
  nodeId: 'node_approvaltest',
  nodeSecret: 'node-secret-for-approval-test',
  allowPrivateHttp: true,
  shareRuntime: false,
  enableTicketWrites: false,
}, null, 2), 'utf8');

// ---------------------------------------------------------------------------
// Host callback: accepts sends and records them; a target turns busy at once.

const startHost = () => {
  const calls = [];
  const status = new Map();
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let payload = null;
      try { payload = JSON.parse(raw); } catch { /* keep null */ }
      const method = payload?.method ?? null;
      const input = payload?.input ?? null;
      calls.push({ at: Date.now(), method, input });
      const respond = (body) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };
      if (method === 'sessions.status') {
        respond({ result: { status: status.get(input?.sessionId) ?? 'idle' } });
        return;
      }
      if (method === 'sessions.send') {
        // The target becomes busy after a send, so the wake scan settles.
        status.set(input?.sessionId, 'busy');
        respond({ result: { sent: true } });
        return;
      }
      respond({ result: method === 'panels.emit' ? { delivered: true } : { sent: true } });
    });
  });
  return { server, calls };
};

const host = startHost();
const hostPort = await listen(host.server);

const servicePort = await freePort();
const baseUrl = `http://127.0.0.1:${servicePort}`;

const service = spawn(process.execPath, ['service/main.js'], {
  cwd: ROOT,
  env: {
    ...process.env,
    OPENCHAMBER_SERVICE_PORT: String(servicePort),
    OPENCHAMBER_SERVICE_TOKEN: TOKEN,
    OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${hostPort}`,
    OPENCHAMBER_AGENT_ROOMS_DIR: tempDir,
    OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(tempDir, 'leads'),
    // These approval scenarios verify the pre-0.4.0 wake transport and force
    // accounting. Default-off migration/wake behavior is exercised by test:wake.
    OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE: 'legacy',
    OPENCHAMBER_AGENT_ROOMS_APPROVAL_SWEEP_MS: '500',
    OPENCHAMBER_AGENT_ROOMS_AGENT_DEBOUNCE_MS: '80',
    OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS: '1200',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
const logs = { stdout: '', stderr: '' };
service.stdout.setEncoding('utf8');
service.stderr.setEncoding('utf8');
service.stdout.on('data', (chunk) => { logs.stdout += chunk; });
service.stderr.on('data', (chunk) => { logs.stderr += chunk; });
const serviceState = { exited: false, code: null };
service.once('exit', (code) => { serviceState.exited = true; serviceState.code = code; });

const api = async (method, pathname, body, options = {}) => {
  const { auth = true, timeout = 10_000 } = options;
  const headers = {};
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: response.status, text, json };
};

async function waitFor(fn, timeout, label) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(`${label} did not happen within ${timeout}ms${lastError ? ` (last: ${lastError.message})` : ''}`);
}

const waitForHealth = async () => {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (serviceState.exited) {
      throw new Error(`service exited before becoming healthy (code=${serviceState.code})\n${logs.stdout}\n${logs.stderr}`);
    }
    try {
      const answer = await api('GET', '/health', undefined, { timeout: 1_500 });
      if (answer.status === 200) return;
    } catch {
      // Not listening yet.
    }
    await sleep(100);
  }
  throw new Error(`service did not become healthy\n${logs.stdout}\n${logs.stderr}`);
};

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    checks.push({ name, ok: false, error });
    console.log(`FAIL  ${name}`);
    const message = error instanceof Error ? error.message : String(error);
    for (const line of message.split('\n').slice(0, 14)) console.log(`      ${line}`);
  }
}

const sends = () => host.calls.filter((call) => call.method === 'sessions.send');

await waitForHealth();

// ---------------------------------------------------------------------------
// Plugin tools, loaded against the same store.

const tools = [];
const pluginCtx = {
  tool: { transform: async (fn) => fn({ add: (tool) => tools.push(tool) }) },
};
const plugin = (await import('../plugin/index.js')).default;
await plugin.setup(pluginCtx);
const toolByName = new Map(tools.map((tool) => [tool.name, tool]));

async function callTool(name, input, sessionId) {
  const tool = toolByName.get(name);
  assert.ok(tool, `${name} is not registered by the plugin`);
  const result = await tool.execute(input, { sessionID: sessionId });
  assert.equal(typeof result?.content, 'string', `${name} must return { content: string }`);
  return result.content;
}

let approvalSeq = 0;
const decisionId = () => `dec_${Date.now().toString(36)}_${++approvalSeq}`;

let createdApprovalId = '';

await check('the plugin registers exactly the four approval tools and no decide tool', async () => {
  const names = tools.map((tool) => tool.name).filter((name) => name.includes('approval'));
  assert.deepEqual(names.sort(), ['room_approval_cancel', 'room_approval_list', 'room_approval_read', 'room_approval_request']);
  assert.ok(!names.some((name) => /decide/.test(name)), 'agents must not get a decide tool');
});

await check('room_approval_request writes the entity, the approval message and returns id/status/expiry/version', async () => {
  const content = await callTool('room_approval_request', {
    room: ROOM_ID,
    kind: 'approval',
    title: 'Deploy 0.3.0 to the test Hub?',
    body: 'A pending change needs the user\'s decision.',
    expiresInMinutes: 90,
  }, SESSION.worker);
  const line = content.match(/Result: (\{.*\})/);
  assert.ok(line, content);
  const result = JSON.parse(line[1]);
  createdApprovalId = result.id;
  assert.match(result.id, /^a_[a-f0-9]{12}$/);
  assert.equal(result.status, 'pending');
  assert.equal(result.version, 1);
  assert.ok(result.expiresAt > Date.now(), 'expiresAt should be in the future');

  const store = await readApprovalFile();
  const approval = store.approvals.find((entry) => entry.id === result.id);
  assert.ok(approval, 'the approval should be on disk');
  assert.equal(approval.kind, 'approval');
  assert.deepEqual(approval.options.map((option) => option.value), ['approve', 'deny']);
  assert.equal(approval.requestedBy.sessionId, SESSION.worker);
  assert.deepEqual(approval.assignee, { sessionId: null, handle: 'you' });
  assert.equal(approval.events[0].kind, 'created');

  const messages = await readMessages();
  const requestMessage = messages.find((message) => message.approvalId === result.id);
  assert.ok(requestMessage, 'a room message should carry the approval id');
  assert.equal(requestMessage.topic, 'approval');
  assert.equal(requestMessage.author.kind, 'system');
  assert.ok(requestMessage.text.includes('审批请求：Deploy 0.3.0'), requestMessage.text);
  assert.ok(!requestMessage.mentions.includes('worker'), 'creating a request must not wake its requester');
});

await check('/state reports pendingApprovals globally and per room', async () => {
  const answer = await api('GET', '/state');
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.json.pendingApprovals, 1);
  const row = answer.json.rooms.find((entry) => entry.id === ROOM_ID);
  assert.ok(row, 'the room should be in /state');
  assert.equal(row.pendingApprovals, 1);
  assert.equal(row.approvalCount, 1);
});

await check('cross-room pending list and room list include the request', async () => {
  const all = await api('GET', '/approvals?status=pending');
  assert.equal(all.status, 200, all.text);
  assert.equal(all.json.counts.pending, 1);
  assert.equal(all.json.approvals[0].id, createdApprovalId);
  assert.equal(all.json.approvals[0].roomName, ROOM_NAME);

  const roomList = await api('GET', `/rooms/${ROOM_ID}/approvals?status=all`);
  assert.equal(roomList.status, 200, roomList.text);
  assert.equal(roomList.json.approvals.length, 1);
  assert.equal(roomList.json.approvals[0].status, 'pending');
  assert.equal(roomList.json.approvals[0].body, undefined, 'the list should be a summary without the body');

  const detail = await api('GET', `/rooms/${ROOM_ID}/approvals/${createdApprovalId}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.approval.body, 'A pending change needs the user\'s decision.');
  assert.ok(Array.isArray(detail.json.approval.events));
  for (const response of [all.json.approvals[0], roomList.json.approvals[0], detail.json.approval]) {
    assert.equal(response.requestedBy.sessionId, undefined, 'local approval API exposes only the requester handle');
    assert.equal(response.assignee.sessionId, undefined, 'local approval API exposes only the assignee handle');
  }
});

await check('startup preserves departed requester ids internally but local approval views omit session ids', async () => {
  const raw = JSON.parse(await fs.readFile(path.join(tempDir, 'approvals', `${LOCAL_ROOM_ID}.json`), 'utf8'));
  const persisted = raw.approvals.find((entry) => entry.id === LEGACY_APPROVAL_ID);
  assert.ok(persisted);
  assert.equal(persisted.requestedBy.sessionId, 'ses_departedrequester', 'startup migration preserves departed requester identity');
  assert.equal(persisted.assignee.sessionId, undefined, 'startup migration removes persisted assignee session id');

  const local = await api('GET', `/rooms/${LOCAL_ROOM_ID}/approvals/${LEGACY_APPROVAL_ID}`);
  assert.equal(local.status, 200, local.text);
  assert.equal(local.json.approval.requestedBy.handle, 'departed');
  assert.equal(local.json.approval.assignee.handle, 'you');
  assert.equal(local.json.approval.requestedBy.sessionId, undefined);
  assert.equal(local.json.approval.assignee.sessionId, undefined);
});

await check('plugin approval cancellation rejects session text and approval tool projections hide requester identity', async () => {
  const content = await callTool('room_approval_request', { room: LOCAL_ROOM_ID, kind: 'inquiry', title: 'Privacy cancellation probe', body: 'keep ses_document_body_marker' }, SESSION.worker);
  const id = JSON.parse(content.match(/Result: (\{.*\})/)[1]).id;
  assert.equal(content.includes(SESSION.worker), false);
  const file = path.join(tempDir, 'approvals', `${LOCAL_ROOM_ID}.json`);
  const before = await fs.readFile(file, 'utf8');
  const refused = await callTool('room_approval_cancel', { room: LOCAL_ROOM_ID, approval: id, reason: 'private ses_Reason123' }, SESSION.worker);
  assert.match(refused, /must not contain a session ID/);
  assert.equal(refused.includes('ses_Reason123'), false);
  assert.equal(await fs.readFile(file, 'utf8'), before);
  for (const tool of ['room_approval_list', 'room_approval_read']) {
    const output = await callTool(tool, { room: LOCAL_ROOM_ID, approval: id, status: 'all' }, SESSION.worker);
    assert.equal(output.includes(SESSION.worker), false);
    assert.equal(output.includes('ses_departedrequester'), false);
  }
  assert.equal(JSON.parse(before).approvals.find((entry) => entry.id === id).requestedBy.sessionId, SESSION.worker);
  const done = await callTool('room_approval_cancel', { room: LOCAL_ROOM_ID, approval: id, reason: 'keep ses_document_body_marker' }, SESSION.worker);
  assert.match(done, /Cancelled/);
});

await check('unauthenticated service requests are refused with 401', async () => {
  const answer = await api('GET', '/state', undefined, { auth: false });
  assert.equal(answer.status, 401, answer.text);
  assert.equal(answer.json.error, 'unauthorized');
});

await check('panel approval decides once, writes an audited decision, and wakes the requester once', async () => {
  const answer = await api('POST', `/rooms/${ROOM_ID}/approvals/${createdApprovalId}/decide`, {
    value: 'approve',
    message: 'Ship it after the checks.',
    decisionId: decisionId(),
    expectedVersion: 1,
  });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.json.approval.status, 'approved');
  assert.equal(answer.json.approval.version, 2);
  assert.equal(answer.json.approval.decision.value, 'approve');
  assert.equal(answer.json.approval.decision.message, 'Ship it after the checks.');
  assert.equal(answer.json.approval.decision.by.kind, 'user');
  assert.equal(answer.json.approval.decision.source, 'panel');
  assert.ok(answer.json.approval.decision.decisionId);
  assert.equal(answer.json.approval.decision.expectedVersion, 1, 'the decision keeps the original expectedVersion');
  assert.equal(answer.json.duplicate, false);
  assert.equal(answer.json.approval.requestedBy.sessionId, undefined, 'decision response does not expose requester session id');
  assert.equal(answer.json.approval.assignee.sessionId, undefined, 'decision response does not expose assignee session id');

  const storedAfterDecision = await readApprovalFile();
  const storedApproval = storedAfterDecision.approvals.find((entry) => entry.id === createdApprovalId);
  assert.equal(storedApproval.requestedBy.sessionId, SESSION.worker, 'requester session id remains stored for internal routing');

  const messages = await readMessages();
  const outcome = messages.find((message) => message.approvalId === createdApprovalId && message.text.includes('审批结果'));
  assert.ok(outcome, 'a decision message should be in the room log');
  assert.equal(outcome.topic, 'approval');
  assert.ok(outcome.mentions.includes('worker'), 'the requester should be mentioned');
  assert.deepEqual(outcome.systemWake, {
    id: `approval:${createdApprovalId}`,
    label: '审批决定',
    target: 'worker',
  });
  assert.equal(outcome.wake, 'now');

  const send = await waitFor(() => sends().find((entry) => entry.input?.sessionId === SESSION.worker), WAKE_WAIT_MS, 'the requester wake');
  assert.ok(String(send.input?.prompt).includes('Deploy 0.3.0'), send.input?.prompt);
  assert.ok(String(send.input?.prompt).includes('批准'), send.input?.prompt);
  await sleep(300);
  assert.equal(sends().length, 1, 'one decision must cause exactly one wake');

  const audit = await waitFor(async () => {
    const rows = await readMessages();
    return rows.find((message) => message.notice === true
      && message.text.startsWith('[系统优先唤醒]')
      && message.text.includes(`approval:${createdApprovalId}`));
  }, WAKE_WAIT_MS, 'the approval system-wake audit line');
  assert.ok(audit.text.includes('@worker'), audit.text);
  assert.ok(audit.text.includes('force 1/10'), audit.text);
  assert.equal(audit.notice, true);
  assert.deepEqual(audit.mentions, []);
  const state = await api('GET', '/state');
  assert.deepEqual(state.json.wake.force, { used: 1, limit: 10 });
  assert.deepEqual(state.json.wake.agent, { used: 0, limit: 100 });
});

await check('repeating a decision is idempotent and does not wake again or overwrite the result', async () => {
  const same = await api('POST', `/rooms/${ROOM_ID}/approvals/${createdApprovalId}/decide`, {
    value: 'approve',
    message: 'Ship it after the checks.',
    decisionId: decisionId(),
    expectedVersion: 2,
  });
  assert.equal(same.status, 200, same.text);
  assert.equal(same.json.duplicate, true);
  assert.equal(same.json.approval.status, 'approved');
  assert.equal(same.json.approval.version, 2);

  const conflicting = await api('POST', `/rooms/${ROOM_ID}/approvals/${createdApprovalId}/decide`, {
    value: 'deny',
    decisionId: 'dec_conflicting',
  });
  assert.equal(conflicting.status, 200, conflicting.text);
  assert.equal(conflicting.json.duplicate, true);
  assert.equal(conflicting.json.approval.decision.value, 'approve', 'a repeated click must not overwrite the decision');
  await sleep(600);
  assert.equal(sends().length, 1, 'duplicate decisions must not wake the requester again');
});

await check('invalid decision values, stale versions and unknown ids are rejected', async () => {
  const create = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'approval',
    title: 'Delete the preview database?',
  });
  assert.equal(create.status, 200, create.text);
  const id = create.json.approval.id;

  const badValue = await api('POST', `/rooms/${ROOM_ID}/approvals/${id}/decide`, {
    value: 'maybe',
    decisionId: decisionId(),
  });
  assert.equal(badValue.status, 400, badValue.text);

  const stale = await api('POST', `/rooms/${ROOM_ID}/approvals/${id}/decide`, {
    value: 'deny',
    decisionId: decisionId(),
    expectedVersion: 99,
  });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.json.approval.version, 1, 'a 409 should include the current entity');
  assert.equal(stale.json.approval.status, 'pending');

  const unknown = await api('POST', `/rooms/${ROOM_ID}/approvals/a_000000000000/decide`, {
    value: 'approve',
    decisionId: decisionId(),
  });
  assert.equal(unknown.status, 404, unknown.text);

  const badExpiry = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'approval',
    title: 'Too short',
    expiresInMinutes: 5,
  });
  assert.equal(badExpiry.status, 400, badExpiry.text);

  const longBody = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'approval',
    title: 'Too long',
    body: 'x'.repeat(4_001),
  });
  assert.equal(longBody.status, 400, longBody.text);

  const denied = await api('POST', `/rooms/${ROOM_ID}/approvals/${id}/decide`, {
    value: 'deny',
    message: 'Not this week.',
    decisionId: decisionId(),
  });
  assert.equal(denied.status, 200, denied.text);
  assert.equal(denied.json.approval.status, 'denied');
});

let inquiryId = '';
await check('an inquiry accepts an option value or free text and records it', async () => {
  const created = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'inquiry',
    title: 'Which window works?',
    options: [
      { value: 'tue', label: 'Tuesday 10:00' },
      { value: 'wed', label: 'Wednesday 10:00' },
    ],
  });
  assert.equal(created.status, 200, created.text);
  inquiryId = created.json.approval.id;
  assert.deepEqual(created.json.approval.options.map((option) => option.value), ['tue', 'wed']);

  const answered = await api('POST', `/rooms/${ROOM_ID}/approvals/${inquiryId}/decide`, {
    value: 'wed',
    message: 'Wednesday is calmer.',
    decisionId: decisionId(),
  });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.json.approval.status, 'answered');
  assert.equal(answered.json.approval.decision.value, 'wed');
});

await check('a free-text inquiry answer is accepted', async () => {
  const created = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'inquiry',
    title: 'Any other blocker?',
  });
  const answered = await api('POST', `/rooms/${ROOM_ID}/approvals/${created.json.approval.id}/decide`, {
    value: 'No blockers; the certificate renews tonight.',
    decisionId: decisionId(),
  });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.json.approval.status, 'answered');
  assert.ok(answered.json.approval.decision.value.startsWith('No blockers'));
});

await check('the plugin list/read tools see a decision and the audit event', async () => {
  const list = await callTool('room_approval_list', { room: ROOM_ID, status: 'approved' }, SESSION.worker);
  assert.ok(list.includes(createdApprovalId), list);
  assert.ok(list.includes('approved'), list);
  const read = await callTool('room_approval_read', { room: ROOM_ID, approval: createdApprovalId }, SESSION.worker);
  assert.ok(read.includes('Ship it after the checks.'), read);
  assert.ok(read.includes('decisionId'), read);
  const pending = await callTool('room_approval_list', { room: ROOM_ID }, SESSION.worker);
  assert.ok(!pending.includes(createdApprovalId), 'the approved request must leave the default pending list');
});

await check('room_approval_cancel refuses another member and cancels the requester\'s own pending request', async () => {
  const created = await callTool('room_approval_request', {
    room: ROOM_ID,
    kind: 'inquiry',
    title: 'Should I rename the preview room?',
  }, SESSION.worker);
  const id = JSON.parse(created.match(/Result: (\{.*\})/)[1]).id;

  const denied = await callTool('room_approval_cancel', { room: ROOM_ID, approval: id }, SESSION.other);
  assert.ok(denied.startsWith('Agent Rooms: only the requester can cancel'), denied);

  const cancelled = await callTool('room_approval_cancel', { room: ROOM_ID, approval: id, reason: 'No longer needed.' }, SESSION.worker);
  assert.ok(cancelled.includes('Cancelled'), cancelled);
  assert.ok(cancelled.includes('"status":"cancelled"'), cancelled);

  const store = await readApprovalFile();
  const approval = store.approvals.find((entry) => entry.id === id);
  assert.equal(approval.status, 'cancelled');
  assert.equal(approval.version, 2);
  assert.equal(approval.events.at(-1).kind, 'cancelled');
  assert.ok(approval.events.at(-1).text.includes('No longer needed.'));
});

await check('expiry writes an expired status and a room event without waking anyone', async () => {
  const created = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'approval',
    title: 'This one waits until it expires',
    expiresInMinutes: 10,
  });
  const id = created.json.approval.id;
  const beforeSends = sends().length;
  await rewriteApproval(id, { expiresAt: Date.now() - 1_000 });

  const expired = await waitFor(async () => {
    const answer = await api('GET', `/rooms/${ROOM_ID}/approvals/${id}`);
    return answer.json?.approval?.status === 'expired' ? answer.json.approval : null;
  }, 5_000, 'the expiry sweep');
  assert.equal(expired.version, 1 + 1);
  assert.ok(expired.events.some((event) => event.kind === 'expired'));
  assert.equal(expired.decision, undefined);

  const messages = await readMessages();
  const expiryMessage = messages.find((message) => message.approvalId === id && message.text.includes('已过期'));
  assert.ok(expiryMessage, 'an expiry event message should exist');
  assert.deepEqual(expiryMessage.mentions, [], 'expiry must not mention or wake the requester');
  await sleep(600);
  assert.equal(sends().length, beforeSends, 'expiry must not send a wake');
});

await check('a decision on an expired request returns 409 with the current entity', async () => {
  const created = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'approval',
    title: 'Expired before the click',
    expiresInMinutes: 10,
  });
  const id = created.json.approval.id;
  await rewriteApproval(id, { expiresAt: Date.now() - 1_000 });
  const answer = await api('POST', `/rooms/${ROOM_ID}/approvals/${id}/decide`, {
    value: 'approve',
    decisionId: decisionId(),
  });
  assert.equal(answer.status, 409, answer.text);
  assert.equal(answer.json.approval.status, 'expired');
});

await check('the node syncs approval.upsert and applies an approval.decide command from the mock Hub', async () => {
  const created = await callTool('room_approval_request', {
    room: ROOM_ID,
    kind: 'approval',
    title: 'Decide this from the phone',
    body: 'Hub command path.',
  }, SESSION.worker);
  const id = JSON.parse(created.match(/Result: (\{.*\})/)[1]).id;

  const syncEvent = await waitFor(
    () => hub.state.events.find((event) => event.type === 'approval.upsert' && event.approval?.id === id),
    12_000,
    'approval.upsert at the mock Hub',
  );
  assert.equal(syncEvent.roomId, ROOM_ID);
  assert.equal(syncEvent.approval.status, 'pending');
  assert.equal(syncEvent.approval.requestedBy.handle, 'worker');
  assert.equal(syncEvent.approval.requestedBy.sessionId, undefined, 'session ids must not leave the node');
  assert.ok(!JSON.stringify(syncEvent).includes(SESSION.worker), 'the sync payload must not contain a session id');

  const commandId = `cmd_${Date.now().toString(36)}`;
  hub.state.commands.push({
    id: commandId,
    nodeId: 'node_approvaltest',
    roomId: ROOM_ID,
    type: 'approval.decide',
    payload: {
      approvalId: id,
      value: 'approve',
      message: 'Approved from the Hub.',
      decisionId: 'dec_hub_1',
      expectedVersion: 1,
    },
    status: 'queued',
    createdAt: Date.now(),
    expiresAt: Date.now() + 30_000,
  });

  const result = await waitFor(
    () => hub.state.results.find((entry) => entry.id === commandId),
    15_000,
    'the approval.decide command result',
  );
  assert.equal(result.body.status, 'succeeded', JSON.stringify(result.body));
  assert.equal(result.body.result.approvalId, id);
  assert.equal(result.body.result.status, 'approved');

  const decided = await api('GET', `/rooms/${ROOM_ID}/approvals/${id}`);
  assert.equal(decided.status, 200, decided.text);
  assert.equal(decided.json.approval.status, 'approved');
  assert.equal(decided.json.approval.decision.source, 'hub');
  assert.equal(decided.json.approval.decision.by.kind, 'remote-admin');
  assert.equal(decided.json.approval.decision.commandId, commandId);

  const uploaded = await waitFor(
    () => hub.state.events.find((event) => event.type === 'approval.upsert'
      && event.approval?.id === id && event.approval.status === 'approved'),
    12_000,
    'the decided approval.upsert at the mock Hub',
  );
  assert.equal(uploaded.approval.decision.source, 'hub');
});

// ---------------------------------------------------------------------------
// #53 inquiry-group: one created group, one pending entry, one notification,
// one atomic answer set and one wake.

const groupQuestionsInput = [
  {
    id: 'scope',
    prompt: 'Does this change touch only the test Hub?',
    kind: 'choice',
    required: true,
    allowNA: false,
    options: [
      { value: 'test', label: 'Test Hub only' },
      { value: 'prod', label: 'Includes production' },
    ],
  },
  { id: 'window', prompt: "Is tonight's window acceptable?", kind: 'boolean', required: true, allowNA: true },
  { id: 'notes', prompt: 'Anything else to add?', kind: 'text', required: false, allowNA: false },
];

let groupId = '';
let groupVersion = 0;

await check('an inquiry group stores one entity with ordered questions and one request message', async () => {
  const created = await callTool('room_approval_request', {
    room: ROOM_ID,
    kind: 'inquiry-group',
    title: "Confirm tonight's rollout",
    body: 'Three quick checks before the window.',
    questions: groupQuestionsInput,
  }, SESSION.worker);
  const parsed = JSON.parse(created.match(/Result: (\{.*\})/)[1]);
  groupId = parsed.id;
  groupVersion = parsed.version;
  assert.match(groupId, /^a_[a-f0-9]{12}$/);
  assert.equal(parsed.status, 'pending');
  assert.equal(parsed.version, 1);

  const store = await readApprovalFile();
  const group = store.approvals.filter((entry) => entry.id === groupId);
  assert.equal(group.length, 1, 'one call must create exactly one entity');
  assert.equal(group[0].kind, 'inquiry-group');
  assert.deepEqual(group[0].questions.map((question) => question.id), ['scope', 'window', 'notes']);
  assert.deepEqual(group[0].options, [], 'a group must not carry flat options');
  assert.equal(group[0].requestedBy.sessionId, SESSION.worker);

  const messages = (await readMessages()).filter((message) => message.approvalId === groupId);
  assert.equal(messages.length, 1, 'a group must create one message, not one per question');
  assert.equal(messages[0].author.kind, 'system');

  const pending = await api('GET', '/approvals?status=pending');
  assert.equal(pending.status, 200, pending.text);
  assert.equal(pending.json.counts.pending, 1, 'the badge counts the group once, not its questions');
  assert.equal(pending.json.approvals[0].id, groupId);
});

await check('a malformed group is rejected as a whole and never split into single approvals', async () => {
  const beforeStore = (await readApprovalFile()).approvals.length;

  const duplicate = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'inquiry-group',
    title: 'Duplicate ids',
    questions: [
      { id: 'same', prompt: 'First?', kind: 'boolean', required: true, allowNA: false },
      { id: 'same', prompt: 'Second?', kind: 'boolean', required: true, allowNA: false },
    ],
  });
  assert.equal(duplicate.status, 400, duplicate.text);
  assert.match(duplicate.json.error, /Duplicate question id/);

  const flat = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'inquiry-group',
    title: 'Flat options',
    options: [{ value: 'x', label: 'X' }],
    questions: groupQuestionsInput,
  });
  assert.equal(flat.status, 400, flat.text);

  const missing = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'inquiry-group',
    title: 'No questions',
  });
  assert.equal(missing.status, 400, missing.text);

  const legacy = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'approval',
    title: 'Questions on a legacy approval',
    questions: groupQuestionsInput,
  });
  assert.equal(legacy.status, 400, legacy.text);

  const noOptions = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'inquiry-group',
    title: 'Choice without options',
    questions: [{ id: 'pick', prompt: 'Pick one?', kind: 'choice', required: true, allowNA: false, options: [] }],
  });
  assert.equal(noOptions.status, 400, noOptions.text);

  const tooMany = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
    kind: 'inquiry-group',
    title: 'Too many questions',
    questions: Array.from({ length: 13 }, (_, index) => ({
      id: `q${index}`,
      prompt: `Question ${index}`,
      kind: 'text',
      required: false,
      allowNA: false,
    })),
  });
  assert.equal(tooMany.status, 400, tooMany.text);
  assert.match(tooMany.json.error, /limited to 12/);

  const afterStore = (await readApprovalFile()).approvals.length;
  assert.equal(afterStore, beforeStore, 'rejected groups must not leave entities behind');
});

await check('a group answer set is validated per question and the whole submission is refused', async () => {
  const decide = (body) => api('POST', `/rooms/${ROOM_ID}/approvals/${groupId}/decide`, body);

  const noVersion = await decide({ answers: [], decisionId: decisionId() });
  assert.equal(noVersion.status, 400, noVersion.text);
  assert.match(noVersion.json.error, /expectedVersion/);

  const stale = await decide({ answers: [], decisionId: decisionId(), expectedVersion: groupVersion + 5 });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.json.code, 'version_conflict');

  const missingScope = await decide({
    decisionId: decisionId(),
    expectedVersion: groupVersion,
    answers: [
      { questionId: 'window', state: 'value', value: true },
      { questionId: 'notes', state: 'skipped' },
    ],
  });
  assert.equal(missingScope.status, 400, missingScope.text);
  assert.equal(missingScope.json.questionId, 'scope');
  assert.equal(missingScope.json.errors[0].code, 'missing_answer');

  const skippedRequired = await decide({
    decisionId: decisionId(),
    expectedVersion: groupVersion,
    answers: [
      { questionId: 'scope', state: 'value', value: 'test' },
      { questionId: 'window', state: 'skipped' },
      { questionId: 'notes', state: 'skipped' },
    ],
  });
  assert.equal(skippedRequired.status, 400, skippedRequired.text);
  assert.equal(skippedRequired.json.questionId, 'window');
  assert.equal(skippedRequired.json.errors[0].code, 'required_cannot_be_skipped');

  const wrongNa = await decide({
    decisionId: decisionId(),
    expectedVersion: groupVersion,
    answers: [
      { questionId: 'scope', state: 'na' },
      { questionId: 'window', state: 'na' },
      { questionId: 'notes', state: 'skipped' },
    ],
  });
  assert.equal(wrongNa.status, 400, wrongNa.text);
  assert.equal(wrongNa.json.questionId, 'scope');
  assert.equal(wrongNa.json.errors[0].code, 'na_not_allowed');

  const unknown = await decide({
    decisionId: decisionId(),
    expectedVersion: groupVersion,
    answers: [
      { questionId: 'scope', state: 'value', value: 'test' },
      { questionId: 'window', state: 'na' },
      { questionId: 'notes', state: 'skipped' },
      { questionId: 'ghost', state: 'na' },
    ],
  });
  assert.equal(unknown.status, 400, unknown.text);
  assert.equal(unknown.json.questionId, 'ghost');
  assert.equal(unknown.json.errors[0].code, 'unknown_question');

  const duplicate = await decide({
    decisionId: decisionId(),
    expectedVersion: groupVersion,
    answers: [
      { questionId: 'scope', state: 'value', value: 'test' },
      { questionId: 'scope', state: 'value', value: 'prod' },
      { questionId: 'window', state: 'na' },
      { questionId: 'notes', state: 'skipped' },
    ],
  });
  assert.equal(duplicate.status, 400, duplicate.text);
  assert.equal(duplicate.json.questionId, 'scope');
  assert.equal(duplicate.json.errors[0].code, 'duplicate_answer');

  const badOption = await decide({
    decisionId: decisionId(),
    expectedVersion: groupVersion,
    answers: [
      { questionId: 'scope', state: 'value', value: 'maybe' },
      { questionId: 'window', state: 'na' },
      { questionId: 'notes', state: 'skipped' },
    ],
  });
  assert.equal(badOption.status, 400, badOption.text);
  assert.equal(badOption.json.questionId, 'scope');
  assert.equal(badOption.json.errors[0].code, 'invalid_option');

  const tooLong = await decide({
    decisionId: decisionId(),
    expectedVersion: groupVersion,
    answers: [
      { questionId: 'scope', state: 'value', value: 'test' },
      { questionId: 'window', state: 'na' },
      { questionId: 'notes', state: 'value', value: 'x'.repeat(501) },
    ],
  });
  assert.equal(tooLong.status, 400, tooLong.text);
  assert.equal(tooLong.json.questionId, 'notes');
  assert.equal(tooLong.json.errors[0].code, 'too_long');

  const wrongField = await decide({
    decisionId: decisionId(),
    expectedVersion: groupVersion,
    value: 'approve',
    answers: [
      { questionId: 'scope', state: 'value', value: 'test' },
      { questionId: 'window', state: 'na' },
      { questionId: 'notes', state: 'skipped' },
    ],
  });
  assert.equal(wrongField.status, 400, wrongField.text);

  const store = await readApprovalFile();
  const group = store.approvals.find((entry) => entry.id === groupId);
  assert.equal(group.status, 'pending');
  assert.equal(group.version, 1, 'a rejected submission must not bump the version');
  assert.equal(group.decision, undefined);
  assert.equal(group.events.length, 1, 'a rejected submission must not write an audit event');
  const messages = (await readMessages()).filter((message) => message.approvalId === groupId);
  assert.equal(messages.length, 1, 'a rejected submission must not notify');
});

await check('one atomic group decision writes one decision, one message and one wake', async () => {
  const beforeSends = sends().length;
  const okDecisionId = decisionId();
  const answered = await api('POST', `/rooms/${ROOM_ID}/approvals/${groupId}/decide`, {
    answers: [
      { questionId: 'scope', state: 'value', value: 'test' },
      { questionId: 'window', state: 'na' },
      { questionId: 'notes', state: 'skipped' },
    ],
    message: 'Window confirmed, notes not needed.',
    decisionId: okDecisionId,
    expectedVersion: groupVersion,
  });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.json.duplicate, false);
  const approval = answered.json.approval;
  assert.equal(approval.status, 'answered');
  assert.equal(approval.version, 2);
  assert.equal(approval.decision.decisionId, okDecisionId);
  assert.deepEqual(
    approval.decision.answers.map((answer) => [answer.questionId, answer.state, answer.value]),
    [['scope', 'value', 'test'], ['window', 'na', undefined], ['notes', 'skipped', undefined]],
    'the stored answer set keeps the question order and the three answer states',
  );
  assert.match(approval.decision.value, /^1\/3 answered, 1 N\/A, 1 skipped$/);

  const groupMessages = (await readMessages()).filter((message) => message.approvalId === groupId);
  assert.equal(groupMessages.length, 2, 'one request and one outcome, never one message per question');
  const events = approval.events.filter((event) => event.kind === 'decided');
  assert.equal(events.length, 1, 'a group writes one decision event, not one per question');

  await waitFor(() => sends().length > beforeSends, WAKE_WAIT_MS, 'the one wake for the group decision');
  assert.equal(sends().length, beforeSends + 1, 'one group decision wakes the requester exactly once');

  const pending = await api('GET', '/approvals?status=pending');
  assert.equal(pending.json.counts.pending, 0, 'the answered group leaves the pending badge');
});

await check('repeating the same group decision is idempotent and never wakes twice', async () => {
  const storeBefore = await readApprovalFile();
  const groupBefore = storeBefore.approvals.find((entry) => entry.id === groupId);
  const repliesBefore = (await readMessages()).filter((message) => message.approvalId === groupId).length;
  const sendsBefore = sends().length;

  const replay = await api('POST', `/rooms/${ROOM_ID}/approvals/${groupId}/decide`, {
    answers: [
      { questionId: 'scope', state: 'value', value: 'test' },
      { questionId: 'window', state: 'na' },
      { questionId: 'notes', state: 'skipped' },
    ],
    message: 'Window confirmed, notes not needed.',
    decisionId: groupBefore.decision.decisionId,
    expectedVersion: 1,
  });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.duplicate, true);
  assert.equal(replay.json.approval.version, 2, 'a replay must not bump the version');

  const groupAfter = (await readApprovalFile()).approvals.find((entry) => entry.id === groupId);
  assert.equal(groupAfter.events.length, groupBefore.events.length, 'a replay must not write a second audit event');
  const repliesAfter = (await readMessages()).filter((message) => message.approvalId === groupId).length;
  assert.equal(repliesAfter, repliesBefore, 'a replay must not post a second message');
  await sleep(600);
  assert.equal(sends().length, sendsBefore, 'a replay must not wake anyone');

  const conflictId = groupBefore.decision.decisionId;
  const differentAnswers = await api('POST', `/rooms/${ROOM_ID}/approvals/${groupId}/decide`, {
    answers: [
      { questionId: 'scope', state: 'value', value: 'prod' },
      { questionId: 'window', state: 'value', value: true },
      { questionId: 'notes', state: 'skipped' },
    ],
    decisionId: conflictId,
    expectedVersion: 1,
  });
  assert.equal(differentAnswers.status, 409, differentAnswers.text);
  assert.equal(differentAnswers.json.code, 'decision_conflict');

  const settled = await api('POST', `/rooms/${ROOM_ID}/approvals/${groupId}/decide`, {
    answers: [
      { questionId: 'scope', state: 'value', value: 'test' },
      { questionId: 'window', state: 'na' },
      { questionId: 'notes', state: 'skipped' },
    ],
    decisionId: decisionId(),
    expectedVersion: 1,
  });
  assert.equal(settled.status, 409, settled.text);
  assert.equal(settled.json.code, 'already_answered');
  assert.equal(settled.json.approval.status, 'answered');
});

let optionalGroupId = '';
let optionalDecisionId = '';

await check('an omitted optional answer is normalized to skipped while explicit na stays na', async () => {
  const created = await callTool('room_approval_request', {
    room: ROOM_ID,
    kind: 'inquiry-group',
    title: 'Optional omission probe',
    body: 'Leave notes blank and submit.',
    questions: groupQuestionsInput,
  }, SESSION.worker);
  const parsed = JSON.parse(created.match(/Result: (\{.*\})/)[1]);
  optionalGroupId = parsed.id;
  assert.equal(parsed.version, 1);

  const decide = (body) => api('POST', `/rooms/${ROOM_ID}/approvals/${optionalGroupId}/decide`, body);

  // Required questions omitted: still rejected with the questionId + errors[].
  const missing = await decide({ answers: [], decisionId: decisionId(), expectedVersion: 1 });
  assert.equal(missing.status, 400, missing.text);
  assert.equal(missing.json.questionId, 'scope');
  assert.ok(Array.isArray(missing.json.errors), 'the response carries an errors[] list');
  assert.deepEqual(
    missing.json.errors.map((entry) => [entry.questionId, entry.code]),
    [['scope', 'missing_answer'], ['window', 'missing_answer']],
    'the optional notes question omitted is not an error',
  );

  optionalDecisionId = decisionId();
  const answered = await decide({
    // notes is optional and omitted; window is explicitly na.
    answers: [
      { questionId: 'scope', state: 'value', value: 'test' },
      { questionId: 'window', state: 'na' },
    ],
    message: 'notes left blank',
    decisionId: optionalDecisionId,
    expectedVersion: 1,
  });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.json.duplicate, false);
  assert.deepEqual(
    answered.json.approval.decision.answers.map((entry) => [entry.questionId, entry.state, entry.value]),
    [['scope', 'value', 'test'], ['window', 'na', undefined], ['notes', 'skipped', undefined]],
    'an omitted optional answer is normalized to skipped and explicit na stays na',
  );
  assert.deepEqual(answered.json.approval.answers, answered.json.approval.decision.answers);
  assert.equal(answered.json.approval.decision.decisionId, optionalDecisionId);
  assert.equal(answered.json.approval.decision.expectedVersion, 1, 'the decision audit keeps expectedVersion');
  const decidedEvent = answered.json.approval.events.find((event) => event.kind === 'decided');
  assert.ok(decidedEvent.text.includes('expectedVersion 1'), decidedEvent.text);

  const read = await callTool('room_approval_read', { room: ROOM_ID, approval: optionalGroupId }, SESSION.worker);
  assert.ok(read.includes('expectedVersion 1'), read);
  assert.ok(read.includes('notes=skipped'), read);
});

await check('a group replay requires the same decisionId, answers, expectedVersion and note', async () => {
  const groupBefore = (await readApprovalFile()).approvals.find((entry) => entry.id === optionalGroupId);
  const messagesBefore = (await readMessages()).filter((message) => message.approvalId === optionalGroupId).length;
  const sendsBefore = sends().length;
  const decide = (body) => api('POST', `/rooms/${ROOM_ID}/approvals/${optionalGroupId}/decide`, body);
  const submittedAnswers = [
    { questionId: 'scope', state: 'value', value: 'test' },
    { questionId: 'window', state: 'na' },
  ];

  const replay = await decide({
    answers: submittedAnswers,
    message: 'notes left blank',
    decisionId: optionalDecisionId,
    expectedVersion: 1,
  });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.duplicate, true);
  assert.equal(replay.json.approval.decision.decisionId, optionalDecisionId);

  const wrongVersion = await decide({
    answers: submittedAnswers,
    message: 'notes left blank',
    decisionId: optionalDecisionId,
    expectedVersion: 2,
  });
  assert.equal(wrongVersion.status, 409, wrongVersion.text);
  assert.equal(wrongVersion.json.code, 'decision_conflict');

  const omittedVersion = await decide({
    answers: submittedAnswers,
    message: 'notes left blank',
    decisionId: optionalDecisionId,
  });
  assert.equal(omittedVersion.status, 409, omittedVersion.text);
  assert.equal(omittedVersion.json.code, 'decision_conflict');

  const wrongNote = await decide({
    answers: submittedAnswers,
    message: 'a different note',
    decisionId: optionalDecisionId,
    expectedVersion: 1,
  });
  assert.equal(wrongNote.status, 409, wrongNote.text);
  assert.equal(wrongNote.json.code, 'decision_conflict');

  const wrongAnswers = await decide({
    answers: [
      { questionId: 'scope', state: 'value', value: 'prod' },
      { questionId: 'window', state: 'na' },
    ],
    message: 'notes left blank',
    decisionId: optionalDecisionId,
    expectedVersion: 1,
  });
  assert.equal(wrongAnswers.status, 409, wrongAnswers.text);
  assert.equal(wrongAnswers.json.code, 'decision_conflict');

  await sleep(500);
  const groupAfter = (await readApprovalFile()).approvals.find((entry) => entry.id === optionalGroupId);
  assert.equal(groupAfter.events.length, groupBefore.events.length, 'conflicts and replays write no audit event');
  assert.equal(groupAfter.version, groupBefore.version, 'conflicts and replays do not bump the version');
  assert.equal(
    (await readMessages()).filter((message) => message.approvalId === optionalGroupId).length,
    messagesBefore,
    'conflicts and replays post no room message',
  );
  assert.equal(sends().length, sendsBefore, 'conflicts and replays wake nobody');
});

await check('a choice question is limited to 6 options in the service and plugin', async () => {
  const sevenOptions = Array.from({ length: 7 }, (_, index) => ({
    value: `opt${index}`,
    label: `Option ${index}`,
  }));
  const input = {
    kind: 'inquiry-group',
    title: 'Seven options probe',
    questions: [{
      id: 'pick',
      prompt: 'Pick one of seven?',
      kind: 'choice',
      required: true,
      allowNA: false,
      options: sevenOptions,
    }],
  };
  const approvalsBefore = (await readApprovalFile()).approvals.length;
  const messagesBefore = (await readMessages()).length;

  const serviceResult = await api('POST', `/rooms/${ROOM_ID}/approvals`, input);
  assert.equal(serviceResult.status, 400, serviceResult.text);
  assert.equal(serviceResult.json.questionId, 'pick');
  assert.equal(serviceResult.json.errors?.[0]?.code, 'too_many_options');
  assert.ok(serviceResult.json.errors[0].message.includes('6 options'), serviceResult.json.errors[0].message);
  assert.ok(serviceResult.json.error.includes('question "pick"'), serviceResult.json.error);

  const pluginResult = await callTool('room_approval_request', { room: ROOM_ID, ...input }, SESSION.worker);
  assert.ok(pluginResult.startsWith('Agent Rooms: '), pluginResult);
  assert.ok(pluginResult.includes("question 'pick'"), pluginResult);
  assert.ok(pluginResult.includes('limited to 6 options'), pluginResult);

  assert.equal((await readApprovalFile()).approvals.length, approvalsBefore, 'no entity is written');
  assert.equal((await readMessages()).length, messagesBefore, 'no request message is written');
});

await check('a shared-room group is refused before writing when the Hub is 0.3.10, while a local room still works', async () => {
  hub.state.groupCapability = false;
  try {
    const approvalsBefore = (await readApprovalFile()).approvals.length;
    const messagesBefore = (await readMessages()).length;
    const eventsBefore = hub.state.events.length;

    const serviceResult = await api('POST', `/rooms/${ROOM_ID}/approvals`, {
      kind: 'inquiry-group',
      title: 'Old Hub service group',
      questions: groupQuestionsInput,
    });
    assert.equal(serviceResult.status, 409, serviceResult.text);
    assert.equal(serviceResult.json.code, 'hub_unsupported');
    assert.ok(serviceResult.json.error.includes('0.3.10'), serviceResult.json.error);
    assert.ok(serviceResult.json.error.includes('does not support inquiry-group'), serviceResult.json.error);

    const pluginResult = await callTool('room_approval_request', {
      room: ROOM_ID,
      kind: 'inquiry-group',
      title: 'Old Hub plugin group',
      questions: groupQuestionsInput,
    }, SESSION.worker);
    assert.ok(pluginResult.startsWith('Agent Rooms: '), pluginResult);
    assert.ok(pluginResult.includes('0.3.10'), pluginResult);
    assert.ok(pluginResult.includes('does not support inquiry-group'), pluginResult);
    assert.ok(pluginResult.includes('no request was created'), pluginResult);

    await sleep(900);
    assert.equal((await readApprovalFile()).approvals.length, approvalsBefore, 'no group entity is written');
    assert.equal((await readMessages()).length, messagesBefore, 'no group request message is written');
    const newGroupEvents = hub.state.events.slice(eventsBefore).filter((event) => (
      event.type === 'approval.upsert' && /^Old Hub /.test(event.approval?.title ?? '')
    ));
    assert.equal(newGroupEvents.length, 0, 'no group sync event is queued or sent');

    // A room that is not shared never probes the Hub and keeps working.
    const local = await api('POST', `/rooms/${LOCAL_ROOM_ID}/approvals`, {
      kind: 'inquiry-group',
      title: 'Local room group on old Hub',
      questions: groupQuestionsInput,
    });
    assert.equal(local.status, 200, local.text);
    const localId = local.json.approval.id;
    const localDecide = await api('POST', `/rooms/${LOCAL_ROOM_ID}/approvals/${localId}/decide`, {
      answers: [
        { questionId: 'scope', state: 'value', value: 'prod' },
        { questionId: 'window', state: 'value', value: true },
      ],
      decisionId: decisionId(),
      expectedVersion: 1,
    });
    assert.equal(localDecide.status, 200, localDecide.text);
    assert.equal(
      localDecide.json.approval.decision.answers.find((answer) => answer.questionId === 'notes').state,
      'skipped',
    );
  } finally {
    hub.state.groupCapability = true;
  }
});

await check('1-question and 10-question groups each create one pending row, one request, one receipt and one wake', async () => {
  const sendsBefore = sends().length;
  const pendingBefore = (await api('GET', '/approvals?status=pending')).json.counts.pending;
  const stateBefore = (await api('GET', '/state')).json;
  const notifyRoomBefore = stateBefore.rooms.find((entry) => entry.id === NOTIFY_ROOM_ID);
  assert.ok(notifyRoomBefore, 'notify room fixture missing');
  const messagesBefore = (await readMessagesFor(NOTIFY_ROOM_ID)).length;

  const oneQuestion = [{ id: 'only', prompt: 'Only question?', kind: 'text', required: true, allowNA: false }];
  const tenQuestions = Array.from({ length: 10 }, (_, index) => ({
    id: `q${index}`,
    prompt: `Question ${index}`,
    kind: 'text',
    required: false,
    allowNA: false,
  }));
  const createGroup = async (title, questions) => {
    const content = await callTool('room_approval_request', {
      room: NOTIFY_ROOM_ID,
      kind: 'inquiry-group',
      title,
      questions,
    }, SESSION.worker);
    return JSON.parse(content.match(/Result: (\{.*\})/)[1]);
  };
  const one = await createGroup('One-question group', oneQuestion);
  const ten = await createGroup('Ten-question group', tenQuestions);

  const pending = await api('GET', '/approvals?status=pending');
  assert.equal(pending.status, 200, pending.text);
  assert.equal(pending.json.approvals.filter((entry) => entry.id === one.id).length, 1);
  assert.equal(pending.json.approvals.filter((entry) => entry.id === ten.id).length, 1);
  assert.equal(
    pending.json.approvals.filter((entry) => entry.roomId === NOTIFY_ROOM_ID).length,
    2,
    'two groups are two rows, never eleven',
  );
  assert.equal(pending.json.counts.pending, pendingBefore + 2, 'the badge counts groups, not questions');
  const stateAfterCreate = (await api('GET', '/state')).json;
  const notifyRoomAfter = stateAfterCreate.rooms.find((entry) => entry.id === NOTIFY_ROOM_ID);
  assert.equal(notifyRoomAfter.pendingApprovals, notifyRoomBefore.pendingApprovals + 2, 'the room badge counts groups');
  const messagesAfterCreate = await readMessagesFor(NOTIFY_ROOM_ID);
  assert.equal(messagesAfterCreate.length, messagesBefore + 2, 'one request message per group');
  assert.equal(messagesAfterCreate.filter((message) => message.approvalId === one.id).length, 1);
  assert.equal(messagesAfterCreate.filter((message) => message.approvalId === ten.id).length, 1);

  const oneDecided = await api('POST', `/rooms/${NOTIFY_ROOM_ID}/approvals/${one.id}/decide`, {
    answers: [{ questionId: 'only', state: 'value', value: 'ok' }],
    decisionId: decisionId(),
    expectedVersion: one.version,
  });
  assert.equal(oneDecided.status, 200, oneDecided.text);
  await waitFor(() => sends().length >= sendsBefore + 1, WAKE_WAIT_MS, 'the one-question group wake');
  await sleep(250);
  assert.equal(sends().length, sendsBefore + 1, 'one wake for the 1-question group');
  const messagesAfterOne = await readMessagesFor(NOTIFY_ROOM_ID);
  assert.equal(messagesAfterOne.filter((message) => message.approvalId === one.id).length, 2, 'one request + one receipt');
  assert.equal(messagesAfterOne.filter((message) => message.approvalId === one.id && message.text.includes('审批结果')).length, 1);

  const tenDecided = await api('POST', `/rooms/${NOTIFY_ROOM_ID}/approvals/${ten.id}/decide`, {
    // Every question is optional and omitted: normalized to ten skipped answers.
    answers: [],
    decisionId: decisionId(),
    expectedVersion: ten.version,
  });
  assert.equal(tenDecided.status, 200, tenDecided.text);
  assert.equal(tenDecided.json.approval.decision.answers.length, 10);
  assert.ok(tenDecided.json.approval.decision.answers.every((answer) => answer.state === 'skipped'));
  assert.match(tenDecided.json.approval.decision.value, /^0\/10 answered, 10 skipped$/);
  assert.equal(tenDecided.json.approval.events.filter((event) => event.kind === 'decided').length, 1);
  assert.equal(oneDecided.json.approval.events.filter((event) => event.kind === 'decided').length, 1);
  await waitFor(() => sends().length >= sendsBefore + 2, WAKE_WAIT_MS, 'the ten-question group wake');
  await sleep(400);
  assert.equal(sends().length, sendsBefore + 2, 'one wake for the 10-question group, not ten');
  const messagesAfterTen = await readMessagesFor(NOTIFY_ROOM_ID);
  assert.equal(messagesAfterTen.filter((message) => message.approvalId === ten.id).length, 2, 'one request + one receipt');
  assert.equal(messagesAfterTen.filter((message) => message.approvalId === ten.id && message.text.includes('审批结果')).length, 1);

  const finalPending = await api('GET', '/approvals?status=pending');
  assert.equal(finalPending.json.counts.pending, pendingBefore, 'both groups left the pending badge');
  const finalState = (await api('GET', '/state')).json;
  assert.equal(
    finalState.rooms.find((entry) => entry.id === NOTIFY_ROOM_ID).pendingApprovals,
    0,
    'the room badge returns to zero after both groups are answered',
  );
});

await check('group prompts, options and answers keep XSS payloads literal without leaking session ids to the Hub', async () => {
  const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>';
  const created = await callTool('room_approval_request', {
    room: ROOM_ID,
    kind: 'inquiry-group',
    title: `XSS probe ${payload}`,
    questions: [
      { id: 'note', prompt: `Prompt ${payload}`, kind: 'text', required: true, allowNA: false },
      {
        id: 'pick',
        prompt: 'Pick a literal label',
        kind: 'choice',
        required: false,
        allowNA: false,
        options: [{ value: 'a', label: `Label ${payload}` }],
      },
    ],
  }, SESSION.worker);
  const parsed = JSON.parse(created.match(/Result: (\{.*\})/)[1]);
  const id = parsed.id;

  const pendingSync = await waitFor(
    () => hub.state.events.find((event) => event.type === 'approval.upsert' && event.approval?.id === id),
    12_000,
    'the XSS group sync event',
  );
  assert.equal(pendingSync.approval.title, `XSS probe ${payload}`);
  assert.equal(pendingSync.approval.questions[0].prompt, `Prompt ${payload}`);
  assert.equal(pendingSync.approval.questions[1].options[0].label, `Label ${payload}`);
  assert.equal(pendingSync.approval.requestedBy.sessionId, undefined, 'the requester session id never syncs');
  const pendingBlob = JSON.stringify(pendingSync);
  assert.equal(pendingBlob.includes(SESSION.worker), false);
  assert.equal(pendingBlob.includes('ses_'), false);
  assert.equal(pendingBlob.includes('"sessionId":"'), false);

  const answered = await api('POST', `/rooms/${ROOM_ID}/approvals/${id}/decide`, {
    answers: [{ questionId: 'note', state: 'value', value: payload }],
    decisionId: decisionId(),
    expectedVersion: parsed.version,
  });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.json.approval.decision.answers[0].value, payload);
  const answeredSync = await waitFor(
    () => hub.state.events.find((event) => (
      event.type === 'approval.upsert' && event.approval?.id === id && event.approval.status === 'answered'
    )),
    12_000,
    'the XSS answered sync event',
  );
  assert.equal(answeredSync.approval.decision.answers[0].value, payload);
  const answeredBlob = JSON.stringify(answeredSync);
  assert.equal(answeredBlob.includes(SESSION.worker), false);
  assert.equal(answeredBlob.includes('ses_'), false);
});

// ---------------------------------------------------------------------------
// Shutdown and report.

await closeServer(host.server);
await closeServer(hub.server);
service.kill();
await Promise.race([
  new Promise((resolve) => service.once('exit', resolve)),
  sleep(3_000),
]);

const failed = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed.`);
if (failed.length) {
  console.log(`Temp store kept for inspection: ${tempDir}`);
  console.log('Service log:');
  console.log(logs.stdout);
  console.log(logs.stderr);
  process.exit(1);
}
await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
console.log('Approvals harness passed.');
