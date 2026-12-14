#!/usr/bin/env node
// End-to-end approvals harness across a real Hub and a real node service.
//
//   node scripts/e2e-hub-approvals.mjs
//
// No arguments are required. The Hub, the node service and the host callback
// all bind ephemeral ports, so this harness can run beside another environment.
// Starts hub/main.js and service/main.js as separate processes, registers the
// node with a one-time token, creates an approval through the OpenCode plugin,
// waits for the Hub mirror, decides from the Hub admin API, and checks the
// wake, the mirrored decision, duplicate decisionId behaviour and the 30 second
// command TTL while the node is offline.
//
// The temp store is kept on failure. Set E2E_LOG to also write the transcript
// to a file.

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
const ADMIN = 'hub-e2e-approval-admin-0123456789abcdefghijklmnopqrstuvwxyz';
const SERVICE_TOKEN = ['e2e', 'approval', 'service', 'token'].join('-');
const ROOM_ID = 'r_e2eapprovals';
const ROOM_NAME = 'e2e-approval-room';
const SESSION = {
  worker: 'ses_e2eworker1111',
  other: 'ses_e2eother2222',
};
const WAIT_MS = 15_000;
const TTL_WAIT_MS = 40_000;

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

const waitFor = async (predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
};

const request = async (base, method, pathname, options = {}) => {
  const headers = { accept: 'application/json', ...(options.headers || {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let payload;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    payload = JSON.stringify(options.body);
  }
  const response = await fetch(base + pathname, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, text, data };
};

const stopProcess = async (child, label) => {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await Promise.race([exited, sleep(5_000)]);
  if (child.exitCode === null && !child.signalCode) {
    child.kill('SIGKILL');
    await Promise.race([exited, sleep(2_000)]);
  }
  if (child.exitCode === null && !child.signalCode) throw new Error(`${label} did not stop.`);
};

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-e2e-approvals-'));
const nodeDir = path.join(tempRoot, 'node');
const hubDir = path.join(tempRoot, 'hub');
await fs.mkdir(path.join(nodeDir, 'leads'), { recursive: true });
await fs.mkdir(hubDir, { recursive: true });
process.env.OPENCHAMBER_AGENT_ROOMS_DIR = nodeDir;
process.env.OPENCHAMBER_AGENT_ROOMS_LEADS_DIR = path.join(nodeDir, 'leads');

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
await fs.writeFile(path.join(nodeDir, 'rooms.json'), JSON.stringify({ v: 1, rooms: [room] }, null, 2), 'utf8');
await fs.mkdir(path.join(nodeDir, 'messages'), { recursive: true });

const approvalFile = path.join(nodeDir, 'approvals', `${ROOM_ID}.json`);
const readLocalApproval = async (approvalId) => {
  const store = JSON.parse(await fs.readFile(approvalFile, 'utf8'));
  const approval = store.approvals.find((entry) => entry.id === approvalId);
  assert.ok(approval, `approval ${approvalId} should exist in the node store`);
  return approval;
};

// The plugin writes the same store as the service, so load it after the temp
// directory is in the environment.
const tools = [];
const pluginCtx = {
  tool: { transform: async (fn) => fn({ add: (tool) => tools.push(tool) }) },
};
const plugin = (await import('../plugin/index.js')).default;
await plugin.setup(pluginCtx);
const toolByName = new Map(tools.map((tool) => [tool.name, tool]));
const callTool = async (name, input, sessionId) => {
  const tool = toolByName.get(name);
  assert.ok(tool, `${name} is not registered`);
  const result = await tool.execute(input, { sessionID: sessionId });
  assert.equal(typeof result?.content, 'string', `${name} must return text`);
  return result.content;
};

// ---------------------------------------------------------------------------
// Host callback: counts real wakes and keeps a target busy after a send.

const hostCalls = [];
const hostStatus = new Map();
const hostServer = http.createServer((req, res) => {
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', () => {
    let payload = null;
    try { payload = JSON.parse(raw); } catch { /* keep null */ }
    const method = payload?.method ?? null;
    const input = payload?.input ?? null;
    hostCalls.push({ at: Date.now(), method, input });
    const respond = (body) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    if (method === 'sessions.status') {
      respond({ result: { status: hostStatus.get(input?.sessionId) ?? 'idle' } });
      return;
    }
    if (method === 'sessions.send') {
      hostStatus.set(input?.sessionId, 'busy');
      respond({ result: { sent: true } });
      return;
    }
    respond({ result: { delivered: true } });
  });
});
const hostPort = await listen(hostServer);
const wakeCount = (sessionId) => hostCalls.filter((call) => (
  call.method === 'sessions.send' && call.input?.sessionId === sessionId
)).length;

// ---------------------------------------------------------------------------
// Real Hub.

const hubPort = await freePort();
const hubBase = `http://127.0.0.1:${hubPort}`;
const hub = spawn(process.execPath, ['hub/main.js'], {
  cwd: ROOT,
  env: {
    ...process.env,
    HUB_HOST: '127.0.0.1',
    HUB_PORT: String(hubPort),
    HUB_DATA_DIR: hubDir,
    HUB_ADMIN_TOKEN: ADMIN,
    HUB_ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
    HUB_VAPID_SUBJECT: 'mailto:e2e@example.invalid',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
const hubLogs = { stdout: '', stderr: '' };
hub.stdout.setEncoding('utf8');
hub.stderr.setEncoding('utf8');
hub.stdout.on('data', (chunk) => { hubLogs.stdout += chunk; });
hub.stderr.on('data', (chunk) => { hubLogs.stderr += chunk; });
const hubExit = { exited: false, code: null };
hub.once('exit', (code) => { hubExit.exited = true; hubExit.code = code; });

const admin = (method, pathname, body) => request(hubBase, method, pathname, { token: ADMIN, body });

// ---------------------------------------------------------------------------
// Real node service.

const servicePort = await freePort();
const nodeApi = (method, pathname, body) => request(`http://127.0.0.1:${servicePort}`, method, pathname, {
  token: SERVICE_TOKEN,
  body,
});
const serviceEnv = {
  ...process.env,
  OPENCHAMBER_SERVICE_PORT: String(servicePort),
  OPENCHAMBER_SERVICE_TOKEN: SERVICE_TOKEN,
  OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${hostPort}`,
  OPENCHAMBER_AGENT_ROOMS_DIR: nodeDir,
  OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(nodeDir, 'leads'),
  OPENCHAMBER_AGENT_ROOMS_APPROVAL_SWEEP_MS: '500',
  OPENCHAMBER_AGENT_ROOMS_AGENT_DEBOUNCE_MS: '80',
  OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS: '1200',
};
const serviceLogs = { stdout: '', stderr: '' };
let service = null;
const startService = () => {
  const child = spawn(process.execPath, ['service/main.js'], {
    cwd: ROOT,
    env: serviceEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { serviceLogs.stdout += chunk; });
  child.stderr.on('data', (chunk) => { serviceLogs.stderr += chunk; });
  return child;
};

const checks = [];
const receipts = {};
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

let nodeId = '';
let approvalId = '';
let firstCommandId = '';
let offlineApprovalId = '';
let offlineCommandId = '';
let wakeBeforeOffline = 0;

try {
  await waitFor(async () => {
    if (hubExit.exited) throw new Error(`Hub exited with ${hubExit.code}\n${hubLogs.stdout}\n${hubLogs.stderr}`);
    const health = await request(hubBase, 'GET', '/health');
    return health.status === 200;
  }, WAIT_MS, 'the Hub to start');

  const registration = await admin('POST', '/v1/admin/registration-tokens', { ttlSeconds: 300 });
  assert.equal(registration.status, 200, registration.text);
  const registrationToken = registration.data.token;

  await fs.writeFile(path.join(nodeDir, 'hub.json'), JSON.stringify({
    url: hubBase,
    name: 'e2e-approval-node',
    registrationToken,
    allowPrivateHttp: true,
    shareRuntime: false,
    enableTicketWrites: false,
  }, null, 2), 'utf8');

  service = startService();
  await waitFor(async () => {
    if (service.exitCode !== null) throw new Error(`node exited with ${service.exitCode}\n${serviceLogs.stderr}`);
    const health = await nodeApi('GET', '/health');
    return health.status === 200;
  }, WAIT_MS, 'the node to start');

  await check('the Hub accepts a one-time node registration', async () => {
    const nodes = await waitFor(async () => {
      const answer = await admin('GET', '/v1/admin/nodes');
      const found = (answer.data?.nodes ?? []).find((node) => node.name === 'e2e-approval-node');
      return found?.status === 'online' ? found : null;
    }, WAIT_MS, 'the node to register');
    assert.match(nodes.id, /^node_/);
    nodeId = nodes.id;
  });

  await check('the real node syncs the shared room to the Hub', async () => {
    const rooms = await waitFor(async () => {
      const answer = await admin('GET', '/v1/admin/rooms');
      const found = (answer.data?.rooms ?? []).find((entry) => entry.roomId === ROOM_ID);
      return found ?? null;
    }, WAIT_MS, 'the room to sync');
    assert.equal(rooms.nodeId, nodeId);
    assert.equal(rooms.name, ROOM_NAME);
    assert.equal(rooms.syncEnabled, true);
  });

  await check('agent room_approval_request creates a pending approval on the Hub', async () => {
    const content = await callTool('room_approval_request', {
      room: ROOM_ID,
      kind: 'approval',
      title: 'Deploy 0.3.0 to the test Hub?',
      body: 'The P1 integration is ready for the final decision.',
    }, SESSION.worker);
    approvalId = JSON.parse(content.match(/Result: (\{.*\})/)[1]).id;
    assert.match(approvalId, /^a_[a-f0-9]{12}$/);

    const pending = await waitFor(async () => {
      const answer = await admin('GET', '/v1/admin/approvals?status=pending');
      const found = (answer.data?.approvals ?? []).find((entry) => entry.id === approvalId);
      return found ?? null;
    }, WAIT_MS, 'the approval to reach the Hub');
    assert.equal(pending.status, 'pending');
    assert.equal(pending.version, 1);
    assert.equal(pending.roomId, ROOM_ID);
    assert.equal(pending.nodeId, nodeId);
    assert.equal(pending.title, 'Deploy 0.3.0 to the test Hub?');
    assert.equal(pending.requestedBy.handle, 'worker');
    assert.equal(pending.requestedBy.sessionId, undefined);
    assert.equal(pending.assignee.sessionId, null);
    assert.equal(pending.assignee.handle, 'you');
    receipts.pendingOnHub = pending;
  });

  await check('a Hub decision queues one approval.decide command', async () => {
    const answer = await admin(
      'POST',
      `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(ROOM_ID)}/approvals/${encodeURIComponent(approvalId)}/decide`,
      {
        value: 'approve',
        message: 'Ship it after the checks.',
        decisionId: 'dec-e2e-1',
        expectedVersion: 1,
      },
    );
    assert.equal(answer.status, 200, answer.text);
    assert.equal(answer.data.command.type, 'approval.decide');
    assert.equal(answer.data.command.status, 'queued');
    assert.equal(answer.data.command.payload.decisionId, 'dec-e2e-1');
    assert.equal(answer.data.command.payload.approvalId, approvalId);
    assert.equal(answer.data.command.payload.sourceIp, '127.0.0.1');
    firstCommandId = answer.data.command.id;
    receipts.command = answer.data.command;
  });

  await check('the node applies the Hub decision and records its source and audit fields', async () => {
    const detail = await waitFor(async () => {
      const answer = await nodeApi('GET', `/rooms/${encodeURIComponent(ROOM_ID)}/approvals/${encodeURIComponent(approvalId)}`);
      const found = answer.data?.approval;
      return found?.status === 'approved' ? found : null;
    }, WAIT_MS, 'the node to apply the decision');
    assert.equal(detail.version, 2);
    assert.equal(detail.decision.value, 'approve');
    assert.equal(detail.decision.message, 'Ship it after the checks.');
    assert.equal(detail.decision.source, 'hub');
    assert.equal(detail.decision.by.kind, 'remote-admin');
    assert.equal(detail.decision.by.handle, 'you');
    assert.equal(detail.decision.decisionId, 'dec-e2e-1');
    assert.equal(detail.decision.commandId, firstCommandId);
    assert.equal(detail.decision.ip, '127.0.0.1');
    receipts.localDecision = detail;
  });

  await check('the requester wakes exactly once with the decision text', async () => {
    await waitFor(() => wakeCount(SESSION.worker) === 1, WAIT_MS, 'one wake');
    const send = hostCalls.find((call) => call.method === 'sessions.send' && call.input?.sessionId === SESSION.worker);
    const text = String(send?.input?.text ?? send?.input?.prompt ?? '');
    assert.ok(text.includes('Ship it after the checks.'), text);
    assert.ok(text.includes('Deploy 0.3.0 to the test Hub?'), text);
    receipts.wake = { count: wakeCount(SESSION.worker), text };
  });

  await check('the decided entity upserts back to the Hub at version 2', async () => {
    const mirrored = await waitFor(async () => {
      const answer = await admin(
        'GET',
        `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(ROOM_ID)}/approvals/${encodeURIComponent(approvalId)}`,
      );
      const found = answer.data?.approval;
      return found?.status === 'approved' ? found : null;
    }, WAIT_MS, 'the decision to sync back');
    assert.equal(mirrored.version, 2);
    assert.equal(mirrored.decision.decisionId, 'dec-e2e-1');
    assert.equal(mirrored.decision.source, 'hub');
    assert.equal(mirrored.decision.commandId, firstCommandId);
    assert.equal(mirrored.decision.ip, '127.0.0.1');

    const inbox = await admin('GET', '/v1/admin/approvals');
    assert.equal((inbox.data?.approvals ?? []).some((entry) => entry.id === approvalId && entry.status === 'approved'), true);
    receipts.hubDecision = mirrored;
  });

  await check('repeating the same decisionId is idempotent and never wakes again', async () => {
    const answer = await admin(
      'POST',
      `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(ROOM_ID)}/approvals/${encodeURIComponent(approvalId)}/decide`,
      {
        value: 'approve',
        message: 'Ship it after the checks.',
        decisionId: 'dec-e2e-1',
        expectedVersion: 1,
      },
    );
    assert.equal(answer.status, 200, answer.text);
    assert.equal(answer.data.command.id, firstCommandId);
    await sleep(5_000);
    assert.equal(wakeCount(SESSION.worker), 1, 'a duplicate decision must not wake the requester again');
    const local = await readLocalApproval(approvalId);
    assert.equal(local.status, 'approved');
    assert.equal(local.version, 2);
    const commands = await admin('GET', `/v1/admin/commands?nodeId=${encodeURIComponent(nodeId)}`);
    const matching = (commands.data?.commands ?? []).filter((command) => (
      command.type === 'approval.decide' && command.payload?.approvalId === approvalId
    ));
    assert.equal(matching.length, 1, 'only one command exists for the decision id');
    receipts.duplicate = {
      commandId: answer.data.command.id,
      commandCount: matching.length,
      wakeCount: wakeCount(SESSION.worker),
      version: local.version,
    };
  });

  await check('an offline decision expires after the 30 second TTL without reaching the node', async () => {
    const content = await callTool('room_approval_request', {
      room: ROOM_ID,
      kind: 'approval',
      title: 'This one is decided while the node is offline',
    }, SESSION.worker);
    offlineApprovalId = JSON.parse(content.match(/Result: (\{.*\})/)[1]).id;

    await waitFor(async () => {
      const answer = await admin('GET', '/v1/admin/approvals?status=pending');
      return (answer.data?.approvals ?? []).some((entry) => entry.id === offlineApprovalId);
    }, WAIT_MS, 'the offline approval to reach the Hub');

    await stopProcess(service, 'node service');
    service = null;
    hostStatus.set(SESSION.worker, 'idle');
    wakeBeforeOffline = wakeCount(SESSION.worker);

    const queued = await admin(
      'POST',
      `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(ROOM_ID)}/approvals/${encodeURIComponent(offlineApprovalId)}/decide`,
      {
        value: 'approve',
        decisionId: 'dec-e2e-offline',
        expectedVersion: 1,
      },
    );
    assert.equal(queued.status, 200, queued.text);
    assert.equal(queued.data.command.status, 'queued');
    offlineCommandId = queued.data.command.id;

    const expired = await waitFor(async () => {
      const answer = await admin('GET', `/v1/admin/commands/${encodeURIComponent(offlineCommandId)}`);
      return answer.data?.status === 'expired' ? answer.data : null;
    }, TTL_WAIT_MS, 'the offline command to expire');
    assert.equal(expired.id, offlineCommandId);
    assert.match(String(expired.error), /expired/i);

    const local = await readLocalApproval(offlineApprovalId);
    assert.equal(local.status, 'pending');
    assert.equal(local.version, 1);
    assert.equal(local.decision, undefined);
    receipts.offline = { approvalId: offlineApprovalId, command: expired, local };
  });

  await check('a restarted node does not apply the expired decision or wake the requester', async () => {
    service = startService();
    await waitFor(async () => {
      if (service.exitCode !== null) throw new Error(`node exited with ${service.exitCode}\n${serviceLogs.stderr}`);
      const health = await nodeApi('GET', '/health');
      return health.status === 200;
    }, WAIT_MS, 'the node to restart');

    await waitFor(async () => {
      const answer = await admin('GET', '/v1/admin/nodes');
      const found = (answer.data?.nodes ?? []).find((node) => node.id === nodeId);
      return found?.status === 'online';
    }, WAIT_MS, 'the node to register again');

    await sleep(6_000);
    const local = await readLocalApproval(offlineApprovalId);
    assert.equal(local.status, 'pending');
    assert.equal(local.version, 1);
    assert.equal(local.decision, undefined);
    assert.equal(wakeCount(SESSION.worker), wakeBeforeOffline, 'the expired command must not wake anyone');
    const mirrored = await admin(
      'GET',
      `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(ROOM_ID)}/approvals/${encodeURIComponent(offlineApprovalId)}`,
    );
    assert.equal(mirrored.data?.approval?.status, 'pending');
    assert.equal(mirrored.data?.approval?.version, 1);
    receipts.afterRestart = {
      localStatus: local.status,
      localVersion: local.version,
      wakeCount: wakeCount(SESSION.worker),
    };
  });
} catch (error) {
  failures += 1;
  console.error('E2E harness aborted:', error);
} finally {
  await stopProcess(service, 'node service').catch(() => {});
  await stopProcess(hub, 'Hub').catch(() => {});
  await closeServer(hostServer).catch(() => {});
}

if (process.env.E2E_LOG) {
  const document = {
    generatedAt: new Date().toISOString(),
    nodeId,
    roomId: ROOM_ID,
    approvalId,
    checks,
    failures,
    receipts,
  };
  try {
    await fs.writeFile(process.env.E2E_LOG, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
    console.log(`Wrote receipt: ${process.env.E2E_LOG}`);
  } catch (error) {
    console.error('Could not write the E2E receipt:', error);
  }
}

console.log(`\n${checks.length} checks passed, ${failures} failed.`);
if (failures === 0) {
  await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  console.log(`Removed temp dir: ${tempRoot}`);
} else {
  console.log(`Temp dir kept for inspection: ${tempRoot}`);
  console.log('Hub log:', hubLogs.stdout.slice(-4_000), hubLogs.stderr.slice(-2_000));
  console.log('Node log:', serviceLogs.stdout.slice(-4_000), serviceLogs.stderr.slice(-2_000));
  process.exitCode = 1;
}
