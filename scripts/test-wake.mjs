#!/usr/bin/env node
// End-to-end test for the 0.3.3 wake scheduler.
//
// Covers the acceptance matrix in the product note (§6.1):
//   - three independent pools: agent 100 (40 per room) / human 10 / force 10, total 120
//   - agent mentions coalesce for 2 minutes (120 s); human and force wakes take 2 s
//   - a full pool queues the message, posts a visible room notice and emits
//     wake-skipped with resetAt/queued/rooms/sessions/noticeId
//   - a notice counts as unread and as a new message
//   - force wakes still send at agent 100/100 + human 10/10 (total 111/120)
//   - the 11th force and 11th human wake are refused, pending is kept
//   - POST /rooms/:id/wake force-sends a queued mention and clears pending
//   - a prompt the host accepts without starting the target is held after one
//     send (no duplicate retries) and refunds the pool; a later mention sends
//     only its own messages, and Wake now is what resends the held prompt
//   - a hard send error refunds the pool, retries five times with backoff, then
//     leaves a send-failed notice and keeps pending for Wake now
//   - notice dedupe per room and pool, and [唤醒已清] when the queue empties
//   - legacy state without force, and an old undifferentiated count
//   - restart neither re-sends a finished wake nor repeats a queued notice
//   - the recipient cap still drops targets but now says so in a notice
//
// Each phase gets its own store, dummy host callback and service process.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'wake-test-token';
const HEALTH_TIMEOUT_MS = 10_000;
const AGENT_WINDOW_MS = 120_000;
const RECEIPT_TIMEOUT_MS = 1_500;
const ROOM_ID = 'r_waketest1';
const ROOM_TWO = 'r_waketest2';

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

/**
 * A host callback that succeeds and records every call. Tests can raise
 * `failNextSend` (HOST_UNAVAILABLE), `rateLimitNextSend` (HTTP 429
 * TOO_MANY_PROMPTS), or push entries onto `sendFailures` for other codes.
 */
const startHost = () => {
  const calls = [];
  const state = {
    failNextSend: 0,
    rateLimitNextSend: 0,
    sendFailures: [],
    // A send the host accepts but OpenCode never queues: the target stays idle.
    stallSends: 0,
    status: new Map(),
    busyAfterMs: 120,
  };
  const failSend = (res, status, code, message) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { code, message } }));
  };
  const statusOf = (sessionId) => state.status.get(sessionId) ?? 'idle';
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
        respond({ result: { status: statusOf(input?.sessionId) } });
        return;
      }
      if (method === 'sessions.send' && state.sendFailures.length > 0) {
        const failure = state.sendFailures.shift();
        failSend(res, failure.status ?? 500, failure.code ?? 'HOST_UNAVAILABLE', failure.message ?? 'scheduled failure');
        return;
      }
      if (method === 'sessions.send' && state.rateLimitNextSend > 0) {
        state.rateLimitNextSend -= 1;
        failSend(res, 429, 'TOO_MANY_PROMPTS', 'host prompt limit reached');
        return;
      }
      if (method === 'sessions.send' && state.failNextSend > 0) {
        state.failNextSend -= 1;
        failSend(res, 500, 'HOST_UNAVAILABLE', 'scheduled failure');
        return;
      }
      if (method === 'sessions.send') {
        if (state.stallSends > 0) {
          state.stallSends -= 1;
        } else {
          const sessionId = input?.sessionId;
          setTimeout(() => {
            if (sessionId) state.status.set(sessionId, 'busy');
          }, state.busyAfterMs);
        }
        respond({ result: { sent: true } });
        return;
      }
      respond({ result: method === 'panels.emit' ? { delivered: true } : { sent: true } });
    });
  });
  return { server, calls, state };
};

const createClient = (baseUrl) => async (method, pathname, options = {}) => {
  const { body, timeout = 5_000, auth = true } = options;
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

const startService = ({ port, callbackUrl, dataDir, env = {} }) => {
  const { OPENCHAMBER_TEST_PRELOAD: preload, WAKE_AGENT_MODE: wakeAgentMode, ...serviceEnv } = env;
  const nodeArgs = preload ? ['--import', preload, 'service/main.js'] : ['service/main.js'];
  const child = spawn(process.execPath, nodeArgs, {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: TOKEN,
      OPENCHAMBER_HOST_CALLBACK_URL: callbackUrl,
      OPENCHAMBER_AGENT_ROOMS_DIR: dataDir,
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dataDir, 'leads'),
      OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS: String(RECEIPT_TIMEOUT_MS),
      // Most existing scheduler cases exercise the 0.3.x escape hatch. The
      // explicit 0.4.0 cases below omit this override or set it to `off`.
      OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE: wakeAgentMode ?? 'legacy',
      ...serviceEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout += chunk; });
  child.stderr.on('data', (chunk) => { logs.stderr += chunk; });
  const state = { exited: false, code: null, signal: null };
  child.once('exit', (code, signal) => {
    state.exited = true;
    state.code = code;
    state.signal = signal;
  });
  return { child, logs, state };
};

const waitForHealth = async (api, service) => {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let last = 'no request attempted';
  while (Date.now() < deadline) {
    if (service.state.exited) {
      throw new Error(`service exited before becoming healthy (code=${service.state.code})\n${service.logs.stdout}\n${service.logs.stderr}`);
    }
    try {
      const response = await api('GET', '/health', { timeout: 1_500 });
      if (response.status === 200) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = `${error.name}: ${error.message}`;
    }
    await sleep(100);
  }
  throw new Error(`service did not answer /health within ${HEALTH_TIMEOUT_MS} ms; last: ${last}`);
};

const stopChild = async (child) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    sleep(3_000).then(() => false),
  ]);
  if (!exited) {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGKILL');
    }
  }
};

const waitFor = async (predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}`);
};

const makeDataDir = async (name) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-rooms-wake-${name}-`));
  await fs.mkdir(path.join(dataDir, 'leads'), { recursive: true });
  for (const id of ['ses_aaaa', 'ses_bbbb']) {
    await fs.writeFile(path.join(dataDir, 'leads', `${id}.md`), '# Lead brief\n', 'utf8');
  }
  return dataDir;
};

// The service's real agent coalescing window is two minutes. For the checks
// that must observe the window itself, a preload scales only the 120_000 ms
// timer down to a few seconds; human/force/system 2 s timers and every other
// timer stay real. A 30_000 ms timer would not be scaled and would fail the
// check on timeout, so the tests still distinguish 120 s from 30 s.
const agentWindowScaleEnv = async (dataDir, scaledWindowMs) => {
  const preload = path.join(dataDir, 'scale-agent-window.mjs');
  await fs.writeFile(preload, [
    'const realSetTimeout = globalThis.setTimeout;',
    'const scaledWindow = Number(process.env.OPENCHAMBER_TEST_AGENT_WINDOW_MS);',
    'if (Number.isFinite(scaledWindow) && scaledWindow > 0) {',
    '  globalThis.setTimeout = (fn, delay = 0, ...args) => {',
    '    const ms = Number(delay) >= 119_000 && Number(delay) <= 120_500 ? scaledWindow : delay;',
    '    return realSetTimeout(fn, ms, ...args);',
    '  };',
    '}',
    '',
  ].join('\n'), 'utf8');
  return {
    OPENCHAMBER_TEST_PRELOAD: pathToFileURL(preload).href,
    OPENCHAMBER_TEST_AGENT_WINDOW_MS: String(scaledWindowMs),
  };
};

const launch = async (dataDir, env = {}) => {
  const host = startHost();
  const hostPort = await listen(host.server);
  const port = await freePort();
  const service = startService({ port, callbackUrl: `http://127.0.0.1:${hostPort}`, dataDir, env });
  const api = createClient(`http://127.0.0.1:${port}`);
  const phase = { dataDir, host, service, api, port };
  try {
    await waitForHealth(api, service);
  } catch (error) {
    await stopChild(service.child);
    await closeServer(host.server);
    throw error;
  }
  return phase;
};

const stopPhase = async (phase) => {
  if (!phase) return;
  await stopChild(phase.service.child);
  await closeServer(phase.host.server);
};

const messageFile = (dataDir, roomId = ROOM_ID) => path.join(dataDir, 'messages', `${roomId}.jsonl`);
const wakeFile = (dataDir) => path.join(dataDir, 'wake-state.json');

// Seeds a room and two members before the service starts, so the join system
// messages never enter the wake path and every send belongs to the test.
const seedRoom = async (dataDir, name, extraHandles = []) => {
  const base = Date.now() - 60_000;
  const members = [
    { sessionId: 'ses_aaaa', handle: 'frontend', joinedAt: base + 1, lastReadAt: base + 1 },
    { sessionId: 'ses_bbbb', handle: 'backend', joinedAt: base + 2, lastReadAt: base + 2 },
    ...extraHandles.map((handle, index) => ({
      sessionId: `ses_extra${index}`,
      handle,
      joinedAt: base + 3 + index,
      lastReadAt: base + 3 + index,
    })),
  ];
  const room = {
    id: ROOM_ID,
    name,
    createdAt: base,
    createdBy: 'user',
    owner: 'you',
    leadSessionId: null,
    notify: 'mentions',
    members,
  };
  await fs.mkdir(path.join(dataDir, 'messages'), { recursive: true });
  await fs.writeFile(path.join(dataDir, 'rooms.json'), JSON.stringify({ v: 1, rooms: [room] }, null, 2), 'utf8');
  await fs.writeFile(
    messageFile(dataDir, room.id),
    `${JSON.stringify({
      v: 1,
      id: 'm_seed',
      roomId: room.id,
      ts: base,
      author: { kind: 'system', handle: 'rooms' },
      text: 'Room created.',
      mentions: [],
      silent: true,
    })}\n`,
    'utf8',
  );
  return room.id;
};

// Adds a second room to a store seeded by seedRoom. Both rooms share the same
// two members, so one held session can owe a notice in each of them.
const addRoom = async (dataDir, roomId, name) => {
  const base = Date.now() - 60_000;
  const store = JSON.parse(await fs.readFile(path.join(dataDir, 'rooms.json'), 'utf8'));
  store.rooms.push({
    id: roomId,
    name,
    createdAt: base,
    createdBy: 'user',
    owner: 'you',
    leadSessionId: null,
    notify: 'mentions',
    members: [
      { sessionId: 'ses_aaaa', handle: 'frontend', joinedAt: base + 1, lastReadAt: base + 1 },
      { sessionId: 'ses_bbbb', handle: 'backend', joinedAt: base + 2, lastReadAt: base + 2 },
    ],
  });
  await fs.writeFile(path.join(dataDir, 'rooms.json'), JSON.stringify(store, null, 2), 'utf8');
  await fs.writeFile(
    messageFile(dataDir, roomId),
    `${JSON.stringify({
      v: 1,
      id: `m_seed_${roomId}`,
      roomId,
      ts: base,
      author: { kind: 'system', handle: 'rooms' },
      text: 'Room created.',
      mentions: [],
      silent: true,
    })}\n`,
    'utf8',
  );
  return roomId;
};

const appendMessage = async (dataDir, roomId, message) => {
  const full = {
    v: 1,
    roomId,
    ts: Date.now(),
    ...message,
  };
  await fs.appendFile(messageFile(dataDir, roomId), `${JSON.stringify(full)}\n`, 'utf8');
  return full;
};

const appendAgentMessage = async (dataDir, roomId, {
  id,
  text,
  mentions = ['backend'],
  wake,
  authorSessionId = 'ses_aaaa',
  handle = 'frontend',
}) => appendMessage(dataDir, roomId, {
  id,
  ts: Date.now(),
  author: { kind: 'agent', sessionId: authorSessionId, handle },
  text,
  mentions,
  ...(wake ? { wake } : {}),
});

const appendUserMessage = async (dataDir, roomId, { id, text, mentions = ['backend'] }) => appendMessage(dataDir, roomId, {
  id,
  ts: Date.now(),
  author: { kind: 'user', handle: 'you' },
  text,
  mentions,
});

const writeWakeState = async (dataDir, state) => {
  await fs.writeFile(wakeFile(dataDir), JSON.stringify(state, null, 2), 'utf8');
};

const setRoomLead = async (dataDir, roomId, leadSessionId = 'ses_aaaa') => {
  const file = path.join(dataDir, 'rooms.json');
  const store = JSON.parse(await fs.readFile(file, 'utf8'));
  const room = store.rooms.find((entry) => entry.id === roomId);
  if (!room) throw new Error(`room not found: ${roomId}`);
  const member = room.members.find((entry) => entry.sessionId === leadSessionId);
  room.createdBy = leadSessionId;
  room.leadSessionId = leadSessionId;
  room.owner = member?.handle ?? 'frontend';
  await fs.writeFile(file, JSON.stringify(store, null, 2), 'utf8');
};

const writeConfig = async (dataDir, config) => {
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    typeof config === 'string' ? config : JSON.stringify(config, null, 2),
    'utf8',
  );
};

const seedPendingApproval = async (dataDir, roomId, { id = 'a_aaaaaaaaaaaa', requester = { sessionId: 'ses_bbbb', handle: 'backend' } } = {}) => {
  const now = Date.now();
  await fs.mkdir(path.join(dataDir, 'approvals'), { recursive: true });
  await fs.writeFile(
    path.join(dataDir, 'approvals', `${roomId}.json`),
    JSON.stringify({
      v: 1,
      approvals: [{
        id,
        roomId,
        kind: 'approval',
        status: 'pending',
        title: 'Ship the system wake events?',
        body: 'A decision event must wake the requester through force.',
        options: [
          { value: 'approve', label: 'Approve' },
          { value: 'deny', label: 'Deny' },
        ],
        requestedBy: requester,
        assignee: { sessionId: null, handle: 'you' },
        expiresAt: now + 30 * 60_000,
        version: 1,
        events: [{ ts: now, kind: 'created', by: `@${requester.handle}`, text: 'Requested an approval.' }],
        createdAt: now,
        updatedAt: now,
      }],
    }, null, 2),
    'utf8',
  );
  return id;
};

const seedTicketStore = async (dataDir, roomId, tickets) => {
  await fs.mkdir(path.join(dataDir, 'tickets'), { recursive: true });
  await fs.writeFile(
    path.join(dataDir, 'tickets', `${roomId}.json`),
    JSON.stringify({ v: 1, next: tickets.length + 1, tickets }, null, 2),
    'utf8',
  );
};

const readTicketStore = async (dataDir, roomId) => JSON.parse(
  await fs.readFile(path.join(dataDir, 'tickets', `${roomId}.json`), 'utf8'),
);

const readWakeState = async (dataDir) => JSON.parse(await fs.readFile(wakeFile(dataDir), 'utf8'));

const appendSystemWakeMessage = async (dataDir, roomId, {
  id,
  text,
  event,
  mentions = [event.target],
  wake = 'now',
  silent,
}) => appendMessage(dataDir, roomId, {
  id,
  ts: Date.now(),
  author: { kind: 'system', handle: 'rooms' },
  text,
  mentions,
  ...(silent === undefined ? {} : { silent }),
  ...(wake ? { wake } : {}),
  ...(event ? { systemWake: event } : {}),
});

const baseWakeState = (overrides = {}) => ({
  v: 1,
  budget: {
    windowStart: Date.now(),
    agent: 0,
    human: 0,
    force: 0,
    ...(overrides.budget ?? {}),
  },
  cursors: overrides.cursors ?? {},
  skipped: overrides.skipped ?? 0,
  pending: overrides.pending ?? {},
  notices: overrides.notices ?? {},
});

const makeHostEvents = (count, oldestAgoMs, spacingMs = 1_000, kind = 'agent') => {
  const now = Date.now();
  return Array.from({ length: count }, (_, index) => ({
    at: now - oldestAgoMs + index * spacingMs,
    kind,
    outcome: 'accepted',
  }));
};

const readRoomMessages = async (dataDir, roomId = ROOM_ID) => {
  try {
    const raw = await fs.readFile(messageFile(dataDir, roomId), 'utf8');
    return raw.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
};

const noticesIn = (messages) => messages.filter((message) => message.notice === true);
const sends = (phase) => phase.host.calls.filter((call) => call.method === 'sessions.send');

const checks = [];
let failures = 0;

const check = async (name, fn) => {
  try {
    await fn();
    checks.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures += 1;
    checks.push({ name, ok: false, error });
    console.log(`FAIL  ${name}`);
    console.log(String(error?.stack ?? error).replace(/^/gm, '      '));
  }
};

const withPhase = async (dataDir, fn, env = {}) => {
  const phase = await launch(dataDir, env);
  let keep = false;
  try {
    await fn(phase);
  } catch (error) {
    keep = true;
    throw error;
  } finally {
    await stopPhase(phase);
    if (!keep) await fs.rm(dataDir, { recursive: true, force: true });
  }
};

const main = async () => {
  await check('0.4.0 defaults disable agent wakes and reserve 50/60 user pools', async () => {
    const dataDir = await makeDataDir('wake-off-defaults');
    const roomId = await seedRoom(dataDir, 'wake-off-defaults');
    const phase = await launch(dataDir, { WAKE_AGENT_MODE: 'off' });
    try {
      await appendAgentMessage(dataDir, roomId, { id: 'm_agent_off', text: 'agent message in off mode' });
      await sleep(700);
      assert.equal(sends(phase).length, 0, 'agent messages must not prompt the host in off mode');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 0 });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 50 });
      assert.deepEqual(state.json.wake.force, { used: 0, limit: 60 });
      assert.deepEqual(state.json.wake.total, { used: 0, limit: 110 });
      assert.deepEqual(state.json.wake.pending, [], 'agent messages must not be queued');
    } finally {
      await stopPhase(phase);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('0.4.0 startup removes only agent pending refs and keeps user pending messages', async () => {
    const dataDir = await makeDataDir('wake-off-migration');
    const roomId = await seedRoom(dataDir, 'wake-off-migration');
    const agentMessage = await appendAgentMessage(dataDir, roomId, {
      id: 'm_legacy_agent_pending',
      text: 'legacy agent pending message',
      mentions: ['backend'],
    });
    const userMessage = await appendUserMessage(dataDir, roomId, {
      id: 'm_user_pending',
      text: 'user pending message',
      mentions: ['backend'],
    });
    await writeWakeState(dataDir, baseWakeState({
      pending: {
        ses_bbbb: [
          { roomId, id: agentMessage.id, attempts: 0, hold: true },
          { roomId, id: userMessage.id, attempts: 0, hold: true },
        ],
      },
    }));
    const phase = await launch(dataDir, { WAKE_AGENT_MODE: 'off' });
    try {
      await waitFor(async () => {
        const saved = await readWakeState(dataDir);
        return saved.pending?.ses_bbbb?.length === 1 ? saved : null;
      }, 4_000, 'only the user pending ref after migration');
      const saved = await readWakeState(dataDir);
      assert.deepEqual(saved.pending.ses_bbbb.map((ref) => ref.id), [userMessage.id]);
      const messages = await readRoomMessages(dataDir, roomId);
      assert.ok(messages.some((message) => message.id === agentMessage.id), 'migration must not remove room history');
      assert.ok(messages.some((message) => message.id === userMessage.id), 'user room history must remain');
      assert.match(phase.service.logs.stderr, /wake\.agentMode=off cleared 1 legacy agent pending wake ref/);
      assert.equal(sends(phase).length, 0, 'held user pending remains recoverable without automatic send');
    } finally {
      await stopPhase(phase);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('coalescing constants keep the 120_000 ms agent window and 2_000 ms human/system debounce', async () => {
    assert.equal(AGENT_WINDOW_MS, 120_000);
    const ts = await fs.readFile(path.join(ROOT, 'service/main.ts'), 'utf8');
    const js = await fs.readFile(path.join(ROOT, 'service/main.js'), 'utf8');
    assert.match(ts, /const WAKE_DEBOUNCE_MS = 2_000;/);
    assert.match(ts, /const WAKE_AGENT_DEBOUNCE_MS = 120_000;/);
    assert.match(js, /var WAKE_DEBOUNCE_MS = (?:2_000|2000|2e3);/);
    assert.match(js, /var WAKE_AGENT_DEBOUNCE_MS = (?:120_000|120000|120e3|12e4);/);
  });

  await check('agent mentions inside the 2-minute window coalesce into one wake and spend one agent slot', async () => {
    const dataDir = await makeDataDir('coalesce');
    const roomId = await seedRoom(dataDir, 'coalesce');
    const acceleration = await agentWindowScaleEnv(dataDir, 4_000);
    await withPhase(dataDir, async (phase) => {
      await appendAgentMessage(phase.dataDir, roomId, { id: 'm_a1', text: 'agent one needs a review' });
      await waitFor(async () => {
        const state = await phase.api('GET', '/state');
        return state.json.wake.pending?.some((entry) => entry.sessionId === 'ses_bbbb');
      }, 5_000, 'the first agent mention pending in its window');
      // 2.2 s of the scaled 4 s window is 66 s of the real 120 s window: still
      // inside the coalescing window, and early enough for the next 1.2 s scan
      // to queue the second mention before the timer fires.
      await sleep(2_200);
      assert.equal(sends(phase).length, 0, 'an agent mention must wait for the coalescing window');
      await appendAgentMessage(phase.dataDir, roomId, { id: 'm_a2', text: 'agent two also needs a review' });
      const send = await waitFor(() => sends(phase)[0], 8_000, 'the coalesced agent wake');
      assert.ok(String(send.input?.prompt).includes('agent one needs a review'), send.input?.prompt);
      assert.ok(String(send.input?.prompt).includes('agent two also needs a review'), send.input?.prompt);
      assert.equal(sends(phase).length, 1, 'two agent mentions became two prompts');
      await waitFor(async () => {
        const state = await phase.api('GET', '/state');
        return state.json.wake.pending.length === 0 ? state.json : null;
      }, 4_000, 'the coalesced wake clearing pending');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 1, limit: 100 });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.force, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.total, { used: 1, limit: 120 });
    }, acceleration);
  });

  await check('an agent mention after the 2-minute window starts a new wake', async () => {
    const dataDir = await makeDataDir('coalesce-next');
    const roomId = await seedRoom(dataDir, 'coalesce-next');
    const acceleration = await agentWindowScaleEnv(dataDir, 2_000);
    await withPhase(dataDir, async (phase) => {
      const first = await appendAgentMessage(phase.dataDir, roomId, {
        id: 'm_a3',
        text: 'agent message in the first window',
      });
      const firstSend = await waitFor(() => sends(phase)[0], 7_000, 'the first-window agent wake');
      assert.ok(String(firstSend.input?.prompt).includes('agent message in the first window'), firstSend.input?.prompt);
      await waitFor(async () => {
        const state = await phase.api('GET', '/state');
        return state.json.wake.pending.length === 0 ? state.json : null;
      }, 4_000, 'the first-window wake clearing pending');
      await sleep(250);
      const second = await appendAgentMessage(phase.dataDir, roomId, {
        id: 'm_a4',
        text: 'agent message in the next window',
      });
      const secondSend = await waitFor(() => sends(phase)[1], 7_000, 'the next-window agent wake');
      assert.ok(String(secondSend.input?.prompt).includes('agent message in the next window'), secondSend.input?.prompt);
      assert.ok(!String(secondSend.input?.prompt).includes('agent message in the first window'), secondSend.input?.prompt);
      assert.equal(sends(phase).length, 2, 'a mention after the window must start a new wake');
      assert.ok(second.ts > first.ts);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 2, limit: 100 });
      assert.deepEqual(state.json.wake.total, { used: 2, limit: 120 });
    }, acceleration);
  });

  await check('an agent @user mention highlights but wakes nobody and spends no budget', async () => {
    const dataDir = await makeDataDir('humanmention');
    const roomId = await seedRoom(dataDir, 'humanmention');
    await withPhase(dataDir, async (phase) => {
      await appendAgentMessage(phase.dataDir, roomId, {
        id: 'm_c1',
        text: '@user please decide',
        mentions: ['user'],
      });
      await sleep(4_000);
      assert.equal(sends(phase).length, 0, 'addressing the human must not send a session prompt');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 100 });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 10 });
      const room = state.json.rooms.find((entry) => entry.id === roomId);
      assert.ok(room?.lastMentionAt > 0, `lastMentionAt missing: ${JSON.stringify(room)}`);
    });
  });

  await check('a human mention keeps its 2 s debounce, jumps the 2-minute agent window and spends the human pool', async () => {
    const dataDir = await makeDataDir('priority');
    const roomId = await seedRoom(dataDir, 'priority');
    await withPhase(dataDir, async (phase) => {
      await appendAgentMessage(phase.dataDir, roomId, { id: 'm_b1', text: 'agent queued message' });
      await waitFor(async () => {
        const state = await phase.api('GET', '/state');
        return state.json.wake.pending?.some((entry) => entry.sessionId === 'ses_bbbb');
      }, 5_000, 'the agent mention pending in its 2-minute window');
      await sleep(500);
      assert.equal(sends(phase).length, 0, 'the agent message must still be waiting inside its 2-minute window');

      const started = Date.now();
      const posted = await phase.api('POST', `/rooms/${roomId}/post`, {
        body: { text: '@backend the user needs this now' },
      });
      assert.equal(posted.status, 200, posted.text);
      const send = await waitFor(() => sends(phase)[0], 8_000, 'the human wake');
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 5_000, `the human wake must not wait for the 2-minute agent window, took ${elapsed} ms`);
      assert.ok(elapsed >= 1_500, `the human wake must keep its 2 s debounce, took ${elapsed} ms`);
      assert.ok(String(send.input?.prompt).includes('agent queued message'), send.input?.prompt);
      assert.ok(String(send.input?.prompt).includes('the user needs this now'), send.input?.prompt);
      await sleep(1_000);
      assert.equal(sends(phase).length, 1, 'the human wake and the queued agent message must share one prompt');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.human, { used: 1, limit: 10 });
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 100 });
      assert.deepEqual(state.json.wake.total, { used: 1, limit: 120 });
    });
  });

  await check('agent wake:"now" skips an existing 2-minute agent window and keeps the force debounce', async () => {
    const dataDir = await makeDataDir('force-jump');
    const roomId = await seedRoom(dataDir, 'force-jump');
    await withPhase(dataDir, async (phase) => {
      await appendAgentMessage(phase.dataDir, roomId, { id: 'm_fj1', text: 'ordinary agent chatter waiting' });
      await waitFor(async () => {
        const state = await phase.api('GET', '/state');
        return state.json.wake.pending?.some((entry) => entry.sessionId === 'ses_bbbb');
      }, 5_000, 'the ordinary agent mention pending in its window');
      await sleep(500);
      assert.equal(sends(phase).length, 0, 'the ordinary agent mention must still be inside its window');

      const started = Date.now();
      await appendAgentMessage(phase.dataDir, roomId, {
        id: 'm_fj2',
        text: 'the urgent mention with wake now',
        wake: 'now',
      });
      const send = await waitFor(() => sends(phase)[0], 8_000, 'the force wake skipping the agent window');
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 6_000, `wake:"now" must skip the 2-minute agent window, took ${elapsed} ms`);
      assert.ok(elapsed >= 1_500, `wake:"now" must keep the 2 s force debounce, took ${elapsed} ms`);
      assert.ok(String(send.input?.prompt).includes('ordinary agent chatter waiting'), send.input?.prompt);
      assert.ok(String(send.input?.prompt).includes('the urgent mention with wake now'), send.input?.prompt);
      await sleep(500);
      assert.equal(sends(phase).length, 1);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 100 });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.force, { used: 1, limit: 10 });
    });
  });

  await check('a full agent pool queues, posts one notice, marks it unread and still lets the human pool send', async () => {
    const dataDir = await makeDataDir('reserve');
    const roomId = await seedRoom(dataDir, 'reserve');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_c1',
      text: 'agent message while the agent pool is full',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 100, human: 0, force: 0 },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));

    const phase = await launch(dataDir);
    let keep = false;
    try {
      const refusal = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.kind === 'agent'
      )), 10_000, 'the agent-budget refusal');
      assert.equal(refusal.input.data.reason, 'agent-budget');
      assert.equal(refusal.input.data.resetAt > Date.now(), true, 'wake-skipped must carry resetAt');
      assert.equal(refusal.input.data.queued, 1);
      assert.deepEqual(refusal.input.data.rooms, [roomId]);
      assert.deepEqual(refusal.input.data.sessions, ['ses_bbbb']);
      assert.ok(String(refusal.input.data.noticeId).startsWith('m_'), 'wake-skipped must carry noticeId');
      assert.equal(sends(phase).length, 0, 'a full agent pool must not send');

      const notices = noticesIn(await readRoomMessages(dataDir, roomId));
      assert.equal(notices.length, 1, `expected one notice, got ${notices.length}`);
      const notice = notices[0];
      assert.equal(notice.author.kind, 'system');
      assert.equal(notice.author.handle, 'rooms');
      assert.equal(notice.silent, true);
      assert.equal(notice.notice, true);
      assert.deepEqual(notice.mentions, []);
      assert.match(notice.text, /^\[唤醒排队\]/, notice.text);
      assert.ok(notice.text.includes('100/100'), notice.text);
      assert.ok(notice.text.includes('Wake now'), notice.text);
      assert.ok(!notice.text.includes('@'), `notice must not mention anyone: ${notice.text}`);

      const state = await phase.api('GET', '/state');
      const room = state.json.rooms.find((entry) => entry.id === roomId);
      assert.equal(room.lastMessage.id, notice.id, 'the notice must be the room preview');
      assert.deepEqual(state.json.wake.pending.map((entry) => entry.sessionId), ['ses_bbbb']);
      assert.equal(state.json.wake.pending[0].roomId, roomId);
      assert.equal(state.json.wake.pending[0].count, 1);
      assert.equal(state.json.wake.pending[0].failed, false);

      const mark = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'marks.set'
        && call.input?.target?.sessionId === 'ses_aaaa'
        && String(call.input?.mark?.text ?? '').startsWith('1 unread')
      )), 12_000, 'the unread mark for the notice');
      assert.ok(mark, 'notice must add exactly one unread for ses_aaaa');

      const posted = await phase.api('POST', `/rooms/${roomId}/post`, {
        body: { text: '@backend human message from the reserve' },
      });
      assert.equal(posted.status, 200, posted.text);
      const send = await waitFor(() => sends(phase)[0], 10_000, 'the human wake on the reserved quota');
      assert.ok(String(send.input?.prompt).includes('human message from the reserve'), send.input?.prompt);
      assert.ok(String(send.input?.prompt).includes('agent message while the agent pool is full'), send.input?.prompt);
      const after = await waitFor(async () => {
        const response = await phase.api('GET', '/state');
        return response.json.wake.pending.length === 0 ? response.json : null;
      }, 8_000, 'the cleared queue');
      assert.deepEqual(after.wake.agent, { used: 100, limit: 100 });
      assert.deepEqual(after.wake.human, { used: 1, limit: 10 });
      assert.deepEqual(after.wake.force, { used: 0, limit: 10 });
      assert.deepEqual(after.wake.total, { used: 101, limit: 120 });
      assert.equal(after.wake.used, 101, 'the legacy used alias must report the total');

      const clear = await waitFor(async () => {
        const messages = await readRoomMessages(dataDir, roomId);
        return noticesIn(messages).find((entry) => entry.text.startsWith('[唤醒已清]'));
      }, 5_000, 'the [唤醒已清] notice');
      assert.ok(clear, 'a cleared queue must post one [唤醒已清] notice');
      assert.deepEqual(clear.mentions, []);
    } catch (error) {
      keep = true;
      throw error;
    } finally {
      await stopPhase(phase);
      if (!keep) await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('agent wake:"now" at 100/100 + 10/10 spends force, clears pending and audits the wake', async () => {
    const dataDir = await makeDataDir('force');
    const roomId = await seedRoom(dataDir, 'force');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_f1',
      text: 'please force this one',
      wake: 'now',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 100, human: 10, force: 0 },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));

    await withPhase(dataDir, async (phase) => {
      const send = await waitFor(() => sends(phase)[0], 10_000, 'the forced wake');
      assert.ok(String(send.input?.prompt).includes('please force this one'), send.input?.prompt);
      const wakeEvent = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake'
        && call.input?.data?.kind === 'force'
      )), 5_000, 'the force wake event');
      assert.deepEqual(wakeEvent.input.data.handles, ['backend']);

      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 100, limit: 100 });
      assert.deepEqual(state.json.wake.human, { used: 10, limit: 10 });
      assert.deepEqual(state.json.wake.force, { used: 1, limit: 10 });
      assert.deepEqual(state.json.wake.total, { used: 111, limit: 120 });
      assert.deepEqual(state.json.wake.pending, []);

      const messages = await readRoomMessages(dataDir, roomId);
      const audit = noticesIn(messages).find((entry) => entry.text.startsWith('[唤醒审计]'));
      assert.ok(audit, 'force wake must leave an audit notice');
      assert.match(audit.text, /你|frontend/);
      assert.ok(audit.text.includes('force 1/10'), audit.text);
    });
  });

  await check('the 11th force wake is refused with a force-budget notice and keeps pending', async () => {
    const dataDir = await makeDataDir('forcefull');
    const roomId = await seedRoom(dataDir, 'forcefull');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_f2',
      text: 'an eleventh force wake',
      wake: 'now',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 50, human: 10, force: 10 },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));

    await withPhase(dataDir, async (phase) => {
      const refusal = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.kind === 'force'
      )), 10_000, 'the force-budget refusal');
      assert.equal(refusal.input.data.reason, 'force-budget');
      assert.equal(refusal.input.data.queued, 1);
      assert.equal(sends(phase).length, 0, 'a full force pool must not send');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 10, limit: 10 });
      assert.equal(state.json.wake.used, 70);
      assert.equal(state.json.wake.pending.length, 1, 'the refused force wake stays pending');
      const notice = noticesIn(await readRoomMessages(dataDir, roomId))
        .find((entry) => entry.text.startsWith('[唤醒排队]'));
      assert.ok(notice, 'force budget must leave a queue notice');
      assert.ok(notice.text.includes('force 池 10/10 已满'), notice.text);
      assert.ok(notice.text.includes('重置后在拥有该房间的电脑面板点「Wake now」可继续发送'), notice.text);
      assert.ok(!notice.text.includes('可立即发送') && !notice.text.includes('可立即唤醒'), `force-full notice must not promise an immediate wake: ${notice.text}`);
      assert.ok(!notice.text.includes('房间头部'), notice.text);
    });
  });

  await check('POST /rooms/:id/wake force-sends a queued mention and clears pending', async () => {
    const dataDir = await makeDataDir('wakenow');
    const roomId = await seedRoom(dataDir, 'wakenow');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_w1',
      text: 'waiting for the human Wake now',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 100, human: 10, force: 0 },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));

    await withPhase(dataDir, async (phase) => {
      // The restore path queues first and posts the episode notice.
      await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId)).length === 1, 8_000, 'the queued notice');
      const noAuth = await phase.api('POST', `/rooms/${roomId}/wake`, {
        auth: false,
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(noAuth.status, 401, noAuth.text);

      const foreign = await phase.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_zzzz' },
      });
      assert.equal(foreign.status, 400, foreign.text);

      const result = await phase.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(result.status, 200, result.text);
      assert.equal(result.json?.ok, true);
      assert.equal(result.json?.delivered, 1);
      assert.equal(result.json?.queued, 0);
      assert.ok(result.json?.resetAt > Date.now());

      const send = await waitFor(() => sends(phase)[0], 5_000, 'the wake now send');
      assert.ok(String(send.input?.prompt).includes('waiting for the human Wake now'), send.input?.prompt);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 1, limit: 10 });
      assert.deepEqual(state.json.wake.pending, []);
      const notices = noticesIn(await readRoomMessages(dataDir, roomId));
      assert.ok(notices.some((entry) => entry.text.startsWith('[唤醒审计]')), 'Wake now must be audited');
      assert.ok(notices.some((entry) => entry.text.startsWith('[唤醒已清]')), 'queue clear must be visible');
    });
  });

  await check('a human pool at 10/10 queues the 11th human mention with a human-budget notice', async () => {
    const dataDir = await makeDataDir('humanfull');
    const roomId = await seedRoom(dataDir, 'humanfull');
    const message = await appendUserMessage(dataDir, roomId, {
      id: 'm_h1',
      text: 'the eleventh human mention',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 0, human: 10, force: 0 },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));

    await withPhase(dataDir, async (phase) => {
      const refusal = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.kind === 'human'
      )), 10_000, 'the human-budget refusal');
      assert.equal(refusal.input.data.reason, 'human-budget');
      assert.equal(sends(phase).length, 0, 'a full human pool must not send');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.human, { used: 10, limit: 10 });
      assert.equal(state.json.wake.pending.length, 1);
      const notice = noticesIn(await readRoomMessages(dataDir, roomId))
        .find((entry) => entry.text.startsWith('[唤醒排队]'));
      assert.ok(notice, 'human budget must leave a queue notice');
      assert.ok(notice.text.includes('human 池 10/10'), notice.text);
    });
  });

  await check('a prompt the host accepts but never starts is held after one send, with force refunded', async () => {
    const dataDir = await makeDataDir('unconfirmed');
    const roomId = await seedRoom(dataDir, 'unconfirmed');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_u1',
      text: 'the host accepts but never starts this wake',
      wake: 'now',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 50, human: 10, force: 4 },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));

    await withPhase(dataDir, async (phase) => {
      phase.host.state.stallSends = 99;
      const receipt = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-unconfirmed'
      )), 10_000, 'the unconfirmed receipt');
      assert.equal(receipt.input.data.queued, 1);
      await sleep(600);
      assert.equal(sends(phase).length, 1, `an accepted but idle send must not be repeated; got ${sends(phase).length}`);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 4, limit: 10 }, 'an unconfirmed wake must refund force');
      assert.equal(state.json.wake.pending.length, 1, 'the mention stays owed for Wake now');
      assert.equal(state.json.wake.pending[0].held, true, 'the unconfirmed mention must be held');
      assert.equal(state.json.wake.pending[0].failed, false, 'an unconfirmed send is not an exhausted retry');
      const notices = noticesIn(await readRoomMessages(dataDir, roomId));
      assert.equal(
        notices.filter((entry) => entry.text.startsWith('[唤醒排队]')).length,
        0,
        'an unconfirmed send must not post the send-failed notice',
      );
      const unconfirmed = notices.find((entry) => entry.text.startsWith('[唤醒未确认]'));
      assert.ok(unconfirmed, 'an unconfirmed send must post a visible room notice');
      assert.ok(unconfirmed.text.includes('1 条提及已由宿主接受'), unconfirmed.text);
      assert.ok(unconfirmed.text.includes('12 秒内未启动'), unconfirmed.text);
      assert.ok(unconfirmed.text.includes('自动重发已暂停，避免重复'), unconfirmed.text);
      assert.ok(unconfirmed.text.includes('请在拥有该房间的电脑面板点队列行『再试』'), unconfirmed.text);
      assert.ok(!unconfirmed.text.includes('Wake now'), 'the notice must point at the queue retry button');
      assert.ok(!unconfirmed.text.includes('@'), `notice must not mention anyone: ${unconfirmed.text}`);
      assert.ok(!/ses_[A-Za-z0-9]/.test(unconfirmed.text), 'notice must not contain a session id');
      const unread = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'marks.set'
        && call.input?.target?.sessionId === 'ses_aaaa'
        && String(call.input?.mark?.text ?? '').startsWith('1 unread')
      )), 12_000, 'the unread mark for the unconfirmed notice');
      assert.ok(unread, 'the unconfirmed notice must count as one unread');
      const saved = JSON.parse(await fs.readFile(wakeFile(dataDir), 'utf8'));
      assert.ok(
        Object.keys(saved.notices ?? {}).some((key) => key.includes('|unconfirmed|')),
        'the held-wake notice must be recorded for dedupe',
      );

      phase.host.state.stallSends = 0;
      const result = await phase.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(result.status, 200, result.text);
      assert.equal(result.json?.delivered, 1);
      assert.equal(result.json?.queued, 0);
      const after = await phase.api('GET', '/state');
      assert.deepEqual(after.json.wake.pending, []);
      assert.deepEqual(after.json.wake.force, { used: 5, limit: 10 });
      const cleared = JSON.parse(await fs.readFile(wakeFile(dataDir), 'utf8'));
      assert.equal(
        Object.keys(cleared.notices ?? {}).filter((key) => key.includes('|unconfirmed|')).length,
        0,
        'Wake now must clear the held-wake notice record',
      );
    });
  });

  await check('a new mention sends only itself while a held prompt waits for Wake now', async () => {
    const dataDir = await makeDataDir('held-mixed');
    const roomId = await seedRoom(dataDir, 'held-mixed');
    const held = await appendAgentMessage(dataDir, roomId, {
      id: 'm_held1',
      text: 'the held prompt must not ride along',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 0, human: 0, force: 4 },
      pending: { ses_bbbb: [{ roomId, id: held.id, attempts: 1, hold: true }] },
    }));

    await withPhase(dataDir, async (phase) => {
      await appendUserMessage(dataDir, roomId, {
        id: 'm_fresh1',
        text: 'a fresh mention goes out alone',
      });
      const send = await waitFor(() => sends(phase)[0], 10_000, 'the fresh mention wake');
      const prompt = String(send.input?.prompt ?? '');
      assert.ok(prompt.includes('a fresh mention goes out alone'), prompt);
      assert.ok(!prompt.includes('the held prompt must not ride along'), prompt);
      await sleep(600);
      assert.equal(sends(phase).length, 1, 'the held prompt must not ride along');
      const mid = await phase.api('GET', '/state');
      assert.equal(mid.json.wake.pending.length, 1);
      assert.equal(mid.json.wake.pending[0].held, true);
      assert.deepEqual(mid.json.wake.force, { used: 4, limit: 10 });

      const manual = await phase.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(manual.status, 200, manual.text);
      assert.equal(manual.json?.delivered, 1, manual.text);
      assert.equal(sends(phase).length, 2);
      const after = await phase.api('GET', '/state');
      assert.deepEqual(after.json.wake.pending, []);
      assert.deepEqual(after.json.wake.force, { used: 5, limit: 10 });
    });
  });

  await check('an unconfirmed notice is per room and session, counts unread, and clears after Wake now', async () => {
    const dataDir = await makeDataDir('unconfirmed-rooms');
    const roomOne = await seedRoom(dataDir, 'unconfirmed-rooms');
    const roomTwo = await addRoom(dataDir, 'r_waketest2', 'unconfirmed-rooms-b');
    const first = await appendAgentMessage(dataDir, roomOne, {
      id: 'm_u_room1',
      text: 'room one waits for a held wake',
      wake: 'now',
    });
    const second = await appendAgentMessage(dataDir, roomTwo, {
      id: 'm_u_room2',
      text: 'room two waits for a held wake',
      wake: 'now',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 50, human: 0, force: 0 },
      pending: {
        ses_bbbb: [
          { roomId: roomOne, id: first.id, attempts: 0 },
          { roomId: roomTwo, id: second.id, attempts: 0 },
        ],
      },
    }));

    await withPhase(dataDir, async (phase) => {
      phase.host.state.stallSends = 99;
      const receipt = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-unconfirmed'
      )), 12_000, 'the cross-room unconfirmed receipt');
      assert.equal(receipt.input.data.queued, 2, 'one unsent prompt carries both rooms');
      assert.equal(receipt.input.data.rooms.length, 2);
      assert.ok(receipt.input.data.rooms.includes(roomOne));
      assert.ok(receipt.input.data.rooms.includes(roomTwo));
      assert.ok(String(receipt.input.data.noticeId).startsWith('m_'), 'the receipt carries a notice id');
      await sleep(400);
      assert.equal(sends(phase).length, 1, 'an accepted but idle send must not be repeated');

      const noticesOne = noticesIn(await readRoomMessages(dataDir, roomOne));
      const noticesTwo = noticesIn(await readRoomMessages(dataDir, roomTwo));
      for (const [roomId, notices] of [[roomOne, noticesOne], [roomTwo, noticesTwo]]) {
        const held = notices.filter((entry) => entry.text.startsWith('[唤醒未确认]'));
        assert.equal(held.length, 1, `room ${roomId} must get exactly one held-wake notice`);
        assert.ok(held[0].text.includes('1 条提及已由宿主接受'), held[0].text);
        assert.ok(held[0].text.includes('12 秒内未启动'), held[0].text);
        assert.ok(held[0].text.includes('自动重发已暂停，避免重复'), held[0].text);
        assert.ok(held[0].text.includes('请在拥有该房间的电脑面板点队列行『再试』'), held[0].text);
        assert.ok(!held[0].text.includes('Wake now'), 'the notice must point at the queue retry button');
        assert.ok(!held[0].text.includes('@'), `notice must not mention anyone: ${held[0].text}`);
        const state = await phase.api('GET', '/state');
        const room = state.json.rooms.find((entry) => entry.id === roomId);
        assert.equal(room.lastMessage.id, held[0].id, 'the notice must be the room preview');
        assert.equal(room.messageCount, (await readRoomMessages(dataDir, roomId)).length);
      }

      const unread = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'marks.set'
        && call.input?.target?.sessionId === 'ses_aaaa'
        && String(call.input?.mark?.text ?? '').startsWith('2 unread')
      )), 12_000, 'the unread mark for both notices');
      assert.ok(unread.input.mark.text.includes('2 rooms'), unread.input.mark.text);

      const firstEventCount = phase.host.calls.filter((call) => (
        call.method === 'panels.emit' && call.input?.topic === 'wake-unconfirmed'
      )).length;
      await appendAgentMessage(dataDir, roomOne, {
        id: 'm_u_room1_again',
        text: 'a second hold in the same room and session',
        wake: 'now',
      });
      const secondReceipt = await waitFor(async () => {
        const calls = phase.host.calls.filter((call) => (
          call.method === 'panels.emit' && call.input?.topic === 'wake-unconfirmed'
        ));
        return calls.length > firstEventCount ? calls[calls.length - 1] : null;
      }, 12_000, 'the second unconfirmed receipt');
      assert.equal(secondReceipt.input.data.queued, 1);
      await sleep(400);
      assert.equal(sends(phase).length, 2, 'the new mention goes out alone');
      assert.equal(
        noticesIn(await readRoomMessages(dataDir, roomOne))
          .filter((entry) => entry.text.startsWith('[唤醒未确认]')).length,
        1,
        'a second hold in the same room and session must not post another notice',
      );
      assert.equal(
        noticesIn(await readRoomMessages(dataDir, roomTwo))
          .filter((entry) => entry.text.startsWith('[唤醒未确认]')).length,
        1,
        'the other room keeps its own single notice',
      );
      const saved = JSON.parse(await fs.readFile(wakeFile(dataDir), 'utf8'));
      assert.equal(
        saved.notices[`${roomOne}|unconfirmed|ses_bbbb`].count,
        2,
        'the dedupe record follows the held count without posting again',
      );
      const mid = await phase.api('GET', '/state');
      assert.deepEqual(
        mid.json.wake.pending.map((entry) => [entry.roomId, entry.count, entry.held]),
        [[roomOne, 2, true], [roomTwo, 1, true]],
      );

      // Wake now releases only this room's hold; the other room stays paused.
      phase.host.state.stallSends = 0;
      const manualOne = await phase.api('POST', `/rooms/${roomOne}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(manualOne.status, 200, manualOne.text);
      assert.equal(manualOne.json?.delivered, 2, manualOne.text);
      // The other room's held mention is still owed, so the route reports it.
      assert.equal(manualOne.json?.queued, 1, manualOne.text);
      assert.equal(manualOne.json?.pending, undefined, 'the direct Wake now response does not include a pending-address list');
      assert.deepEqual(Object.keys(manualOne.json ?? {}).sort(), [
        'delivered', 'hostPrompt', 'message', 'nextAt', 'noticeId', 'ok', 'queued', 'reason', 'resetAt',
      ].sort(), 'direct Wake now returns a receipt, not a Panel addressing payload');
      assert.doesNotMatch(manualOne.text, /ses_[A-Za-z0-9]+/, 'the direct Wake now response contains no session address');
      const afterOne = await phase.api('GET', '/state');
      assert.deepEqual(
        afterOne.json.wake.pending.map((entry) => [entry.roomId, entry.count, entry.held]),
        [[roomTwo, 1, true]],
      );
      assert.equal(afterOne.json.wake.pending[0].sessionId, 'ses_bbbb', 'local /state still returns the address for a pending room after Wake now');
      const clearedOne = JSON.parse(await fs.readFile(wakeFile(dataDir), 'utf8'));
      assert.ok(
        !Object.keys(clearedOne.notices ?? {}).some((key) => key.startsWith(`${roomOne}|unconfirmed|`)),
        'Wake now must clear the held notice record for its room',
      );
      assert.ok(
        Object.keys(clearedOne.notices ?? {}).some((key) => key.startsWith(`${roomTwo}|unconfirmed|`)),
        'the other room keeps its held record until its own Wake now',
      );
      const noticesOneAfter = noticesIn(await readRoomMessages(dataDir, roomOne));
      assert.equal(noticesOneAfter.filter((entry) => entry.text.startsWith('[唤醒未确认]')).length, 1);
      assert.equal(noticesOneAfter.filter((entry) => entry.text.startsWith('[唤醒已清]')).length, 1);
      assert.equal(
        noticesIn(await readRoomMessages(dataDir, roomTwo))
          .filter((entry) => entry.text.startsWith('[唤醒已清]')).length,
        0,
        'the other room must not claim its queue was cleared',
      );

      const manualTwo = await phase.api('POST', `/rooms/${roomTwo}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(manualTwo.status, 200, manualTwo.text);
      assert.equal(manualTwo.json?.delivered, 1, manualTwo.text);
      const afterTwo = await phase.api('GET', '/state');
      assert.deepEqual(afterTwo.json.wake.pending, []);
      const clearedTwo = JSON.parse(await fs.readFile(wakeFile(dataDir), 'utf8'));
      assert.equal(
        Object.keys(clearedTwo.notices ?? {}).filter((key) => key.includes('|unconfirmed|')).length,
        0,
        'both held records are gone after their own Wake now',
      );
      assert.equal(
        noticesIn(await readRoomMessages(dataDir, roomTwo))
          .filter((entry) => entry.text.startsWith('[唤醒已清]')).length,
        1,
      );
    });
  });

  await check('a failing send retries five times, leaves a notice and stays recoverable', async () => {
    const dataDir = await makeDataDir('sendfail');
    const roomId = await seedRoom(dataDir, 'sendfail');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_r1',
      text: 'this send fails until the retries are gone',
      wake: 'now',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 50, human: 10, force: 4 },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));

    await withPhase(dataDir, async (phase) => {
      phase.host.state.failNextSend = 6;
      const finalFailure = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-failed'
        && call.input?.data?.retrying === false
      )), 25_000, 'the final wake-failed receipt');
      assert.ok(finalFailure);
      assert.equal(sends(phase).length, 6, `expected 6 attempts, got ${sends(phase).length}`);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 4, limit: 10 }, 'every failed attempt must refund force');
      assert.equal(state.json.wake.pending.length, 1, 'the failed message stays pending for Wake now');
      assert.equal(state.json.wake.pending[0].failed, true);
      const notice = noticesIn(await readRoomMessages(dataDir, roomId))
        .find((entry) => entry.text.startsWith('[唤醒排队]'));
      assert.ok(notice, 'final failure must leave a send-failed notice');
      assert.ok(notice.text.includes('失败'), notice.text);

      const before = sends(phase).length;
      const result = await phase.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(result.status, 200, result.text);
      assert.equal(result.json?.delivered, 1);
      assert.ok(sends(phase).length > before, 'Wake now must retry a final-failed message');
      const after = await phase.api('GET', '/state');
      assert.deepEqual(after.json.wake.pending, []);
      assert.deepEqual(after.json.wake.force, { used: 5, limit: 10 });
    }, { OPENCHAMBER_AGENT_ROOMS_RETRY_MS: '20' });
  });

  await check('Wake now makes one send, refunds force on a hard error, then succeeds on retry', async () => {
    const dataDir = await makeDataDir('manualfail');
    const roomId = await seedRoom(dataDir, 'manualfail');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_mf1',
      text: 'the manual wake fails exactly once',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 50, human: 10, force: 4 },
      // Exhausted automatic attempts keep the restore timer quiet; only the
      // explicit click may send here.
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 6 }] },
    }));

    await withPhase(dataDir, async (phase) => {
      phase.host.state.failNextSend = 1;
      const result = await phase.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(result.status, 200, result.text);
      assert.equal(result.json?.delivered, 0);
      assert.equal(result.json?.queued, 1);
      assert.equal(result.json?.reason, 'send-failed');
      assert.equal(typeof result.json?.message, 'string', `missing human message: ${result.text}`);
      assert.equal(sends(phase).length, 1, 'a click must make exactly one send even when it fails');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 4, limit: 10 }, 'a failed manual wake must refund force');
      assert.equal(state.json.wake.pending.length, 1);

      const retry = await phase.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(retry.status, 200, retry.text);
      assert.equal(retry.json?.delivered, 1);
      assert.equal(sends(phase).length, 2);
      const after = await phase.api('GET', '/state');
      assert.deepEqual(after.json.wake.pending, []);
      assert.deepEqual(after.json.wake.force, { used: 5, limit: 10 });
    });
  });

  await check('notice dedupe posts one notice per room and pool, then an update after the window', async () => {
    const dataDir = await makeDataDir('dedupe');
    const roomId = await seedRoom(dataDir, 'dedupe');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_d1',
      text: 'dedupe target',
      wake: 'now',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 50, human: 10, force: 10 },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));

    await withPhase(dataDir, async (phase) => {
      for (let index = 0; index < 3; index += 1) {
        const result = await phase.api('POST', `/rooms/${roomId}/wake`, {
          body: { sessionId: 'ses_bbbb' },
        });
        assert.equal(result.status, 200, result.text);
        assert.equal(result.json?.queued, 1);
        assert.equal(result.json?.reason, 'force-budget');
      }
      const firstCount = noticesIn(await readRoomMessages(dataDir, roomId)).length;
      assert.equal(firstCount, 1, `three queue events inside the window must post one notice, got ${firstCount}`);

      // A new pending message changes the queue count while the episode stays open.
      const second = await appendAgentMessage(dataDir, roomId, {
        id: 'm_d2',
        text: 'dedupe target two',
        wake: 'now',
      });
      // Wait for the scan to add the second message to the same session queue.
      await waitFor(async () => {
        const state = await phase.api('GET', '/state');
        return state.json.wake.pending[0]?.count >= 2;
      }, 6_000, 'the second pending message');
      await sleep(1_100);
      const result = await phase.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(result.status, 200, result.text);
      assert.equal(result.json?.queued, 2);
      const notices = noticesIn(await readRoomMessages(dataDir, roomId));
      assert.equal(notices.length, 2, 'a queue event after the dedupe window posts an update');
      assert.ok(notices[1].text.includes('2 条'), notices[1].text);
      assert.equal(second.wake, 'now');
    }, { OPENCHAMBER_AGENT_ROOMS_NOTICE_MS: '1000' });
  });

  await check('restart does not re-send a delivered wake or repeat its notice', async () => {
    const dataDir = await makeDataDir('restart');
    const roomId = await seedRoom(dataDir, 'restart');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_restart',
      text: 'delivered once, never twice',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 3, human: 0, force: 0 },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));

    const first = await launch(dataDir);
    try {
      await waitFor(() => sends(first)[0], 8_000, 'the first delivery');
      await waitFor(async () => (await first.api('GET', '/state')).json.wake.pending.length === 0, 5_000, 'cleared pending');
    } finally {
      await stopPhase(first);
    }
    await waitFor(async () => {
      const persisted = JSON.parse(await fs.readFile(wakeFile(dataDir), 'utf8'));
      return Object.keys(persisted.pending ?? {}).length === 0 ? persisted : null;
    }, 5_000, 'the cleared pending refs persisted before restart');
    const stateAfterFirst = JSON.parse(await fs.readFile(wakeFile(dataDir), 'utf8'));
    assert.equal(stateAfterFirst.budget.agent, 4);
    assert.deepEqual(stateAfterFirst.pending, {});

    const second = await launch(dataDir);
    try {
      await sleep(2_000);
      assert.equal(sends(second).length, 0, 'a restart must not wake a delivered message again');
      const notices = noticesIn(await readRoomMessages(dataDir, roomId));
      assert.equal(notices.length, 0, 'a clean delivery needs no notice');
    } finally {
      await stopPhase(second);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('an old undifferentiated hourly count is split without reopening the window', async () => {
    const dataDir = await makeDataDir('migrate');
    await writeWakeState(dataDir, {
      v: 1,
      budget: { windowStart: Date.now(), count: 50 },
      cursors: {},
      skipped: 0,
      pending: {},
    });
    await withPhase(dataDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 50, limit: 100 });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.force, { used: 0, limit: 10 });
      assert.equal(state.json.wake.used, 50);
    });
  });

  await check('0.3.0 state without force is kept and force starts at zero', async () => {
    const dataDir = await makeDataDir('forcelegacy');
    await writeWakeState(dataDir, {
      v: 1,
      budget: { windowStart: Date.now(), agent: 40, human: 10 },
      cursors: {},
      skipped: 0,
      pending: {},
    });
    await withPhase(dataDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 40, limit: 100 });
      assert.deepEqual(state.json.wake.human, { used: 10, limit: 10 });
      assert.deepEqual(state.json.wake.force, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.total, { used: 50, limit: 120 });
    });
  });

  await check('the recipient limit drops extra targets but reports them in a notice', async () => {
    const dataDir = await makeDataDir('recipients');
    const extras = Array.from({ length: 12 }, (_, index) => `extra${index}`);
    const roomId = await seedRoom(dataDir, 'recipients', extras);
    await withPhase(dataDir, async (phase) => {
      const message = await appendAgentMessage(dataDir, roomId, {
        id: 'm_cap',
        text: 'everyone please look',
        mentions: ['everyone'],
      });
      const skip = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.reason === 'recipient-limit'
      )), 8_000, 'the recipient-limit receipt');
      assert.equal(skip.input.data.queued, 1, 'one target over the cap must be reported');
      assert.equal(skip.input.data.dropped.length, 1);
      assert.equal(skip.input.data.rooms.includes(roomId), true);
      const notice = noticesIn(await readRoomMessages(dataDir, roomId))
        .find((entry) => entry.text.startsWith('[唤醒排队]'));
      assert.ok(notice, 'the dropped target must leave a room notice');
      assert.ok(notice.text.includes('12'), notice.text);
      assert.ok(!notice.text.includes('@'), notice.text);
      assert.equal(message.mentions[0], 'everyone');
    });
  });

  await check('legacy escape-hatch wake budgets default to 100/hour globally and 40/hour per room', async () => {
    const dataDir = await makeDataDir('defaults');
    await seedRoom(dataDir, 'defaults');
    await withPhase(dataDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 100 });
      assert.deepEqual(state.json.wake.agentRooms, { limit: 40, used: {} });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.force, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.total, { used: 0, limit: 120 });
      assert.ok(state.json.wake.metrics, '24h metrics must be present');
      assert.equal(typeof state.json.wake.metrics.byRoom, 'object');
      assert.equal(typeof state.json.wake.metrics.bySession, 'object');
      assert.equal(typeof state.json.wake.metrics.byReason, 'object');
    });
  });

  await check('legacy config.json overrides the global and per-room agent limits', async () => {
    const dataDir = await makeDataDir('config');
    await seedRoom(dataDir, 'config');
    await writeConfig(dataDir, { wake: { agentLimit: 7, roomLimit: 2 } });
    await withPhase(dataDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 7 });
      assert.deepEqual(state.json.wake.agentRooms, { limit: 2, used: {} });
      assert.deepEqual(state.json.wake.total, { used: 0, limit: 27 });
    });
  });

  await check('legacy environment overrides config and the bare WAKE_* aliases work', async () => {
    const prefixed = await makeDataDir('env-prefixed');
    await seedRoom(prefixed, 'env-prefixed');
    await writeConfig(prefixed, { wake: { agentLimit: 7, roomLimit: 2 } });
    await withPhase(prefixed, async (phase) => {
      const state = await phase.api('GET', '/state');
      // The prefixed names win over both the config and the bare aliases.
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 9 });
      assert.deepEqual(state.json.wake.agentRooms, { limit: 3, used: {} });
    }, {
      OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_LIMIT: '9',
      OPENCHAMBER_AGENT_ROOMS_WAKE_ROOM_LIMIT: '3',
      WAKE_AGENT_LIMIT: '11',
      WAKE_ROOM_LIMIT: '4',
    });

    const bare = await makeDataDir('env-bare');
    await seedRoom(bare, 'env-bare');
    await withPhase(bare, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 6 });
      assert.deepEqual(state.json.wake.agentRooms, { limit: 1, used: {} });
    }, { WAKE_AGENT_LIMIT: '6', WAKE_ROOM_LIMIT: '1' });
  });

  await check('invalid legacy config and environment values fall back to defaults with warnings', async () => {
    const malformed = await makeDataDir('config-broken');
    await seedRoom(malformed, 'config-broken');
    await writeConfig(malformed, '{ not valid json');
    await withPhase(malformed, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 100 });
      assert.deepEqual(state.json.wake.agentRooms, { limit: 40, used: {} });
      assert.match(phase.service.logs.stderr, /could not read .*config\.json/);
      assert.match(phase.service.logs.stderr, /using default wake limits/);
    }, { WAKE_AGENT_MODE: 'legacy' });

    const outOfRange = await makeDataDir('config-range');
    await seedRoom(outOfRange, 'config-range');
    await writeConfig(outOfRange, { wake: { agentLimit: 0, roomLimit: 1001 } });
    await withPhase(outOfRange, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 100 });
      assert.deepEqual(state.json.wake.agentRooms, { limit: 40, used: {} });
      assert.match(phase.service.logs.stderr, /wake\.agentLimit=0 is invalid/);
      assert.match(phase.service.logs.stderr, /wake\.roomLimit=1001 is invalid/);
    }, { WAKE_AGENT_MODE: 'legacy' });

    const badEnv = await makeDataDir('env-invalid');
    await seedRoom(badEnv, 'env-invalid');
    await withPhase(badEnv, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 100 });
      assert.deepEqual(state.json.wake.agentRooms, { limit: 40, used: {} });
      assert.match(phase.service.logs.stderr, /WAKE_AGENT_LIMIT="0" is invalid/);
      assert.match(phase.service.logs.stderr, /WAKE_ROOM_LIMIT="1001" is invalid/);
    }, { WAKE_AGENT_MODE: 'legacy', WAKE_AGENT_LIMIT: '0', WAKE_ROOM_LIMIT: '1001' });
  });

  await check('host prompt config and ledger defaults are exposed and persisted', async () => {
    const dataDir = await makeDataDir('host-default');
    await seedRoom(dataDir, 'host-default');
    await withPhase(dataDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.hostPrompt, {
        used: 0,
        limit: 60,
        windowMs: 3_600_000,
        nextAt: null,
        resetAt: null,
        limited: false,
        observedLimitAt: null,
      });
      assert.match(phase.service.logs.stdout, /hostPromptLimit=60\/h/);
      assert.match(phase.service.logs.stdout, /hostPromptWindowMs=3600000/);
      assert.match(phase.service.logs.stdout, /hostPromptProbeOnManual=true/);
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(dataDir);
          return parsed?.limits ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the persisted wake state');
      assert.deepEqual(disk.hostPrompt, { events: [] });
      assert.deepEqual(disk.limits, {
        agentLimit: 100,
        roomLimit: 40,
        hostPromptLimit: 60,
        hostPromptWindowMs: 3_600_000,
        quotaWarnPercent: 80,
      });
      assert.deepEqual(disk.quotaNotices, {});
      const quota = disk.quota;
      assert.ok(quota && Number.isFinite(quota.asOf), 'T4 must persist the quota snapshot');
      assert.equal(quota.warnPercent, 80);
      assert.deepEqual(quota.hostPrompt, {
        used: 0,
        limit: 60,
        windowMs: 3_600_000,
        remaining: 60,
        nextAt: null,
        resetAt: null,
        limited: false,
        observedLimitAt: null,
      });
      assert.equal(quota.overallLevel, 'ok');
      assert.deepEqual(quota.queued, { mentions: 0, nextAt: null, hostLimited: false });
      assert.deepEqual(quota.guidance, { level: 'normal', text: null });
      assert.ok(quota.rooms && Object.keys(quota.rooms).length === 1, 'the snapshot lists the seeded room');
    });
  });

  await check('host prompt limit and window use env > config.json > default', async () => {
    const configDir = await makeDataDir('hostprompt-config');
    await seedRoom(configDir, 'hostprompt-config');
    await writeConfig(configDir, { wake: { hostPromptLimit: 30, hostPromptWindowMs: 120_000 } });
    await withPhase(configDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.equal(state.json.wake.hostPrompt.limit, 30);
      assert.equal(state.json.wake.hostPrompt.windowMs, 120_000);
      assert.match(phase.service.logs.stdout, /hostPromptLimit=30\/h/);
      assert.match(phase.service.logs.stdout, /hostPromptWindowMs=120000/);
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(phase.dataDir);
          return parsed?.limits?.hostPromptLimit === 30 ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the persisted configured host prompt limits');
      assert.equal(disk.limits.hostPromptWindowMs, 120_000);
      assert.equal(disk.limits.quotaWarnPercent, 80);
    });

    const envDir = await makeDataDir('hostprompt-env');
    await seedRoom(envDir, 'hostprompt-env');
    await writeConfig(envDir, { wake: { hostPromptLimit: 30, hostPromptWindowMs: 120_000 } });
    await withPhase(envDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.equal(state.json.wake.hostPrompt.limit, 45);
      assert.equal(state.json.wake.hostPrompt.windowMs, 180_000);
      assert.match(phase.service.logs.stdout, /hostPromptLimit=45\/h/);
      assert.match(phase.service.logs.stdout, /hostPromptWindowMs=180000/);
    }, {
      OPENCHAMBER_AGENT_ROOMS_HOST_PROMPT_LIMIT: '45',
      OPENCHAMBER_AGENT_ROOMS_HOST_PROMPT_WINDOW_MS: '180000',
      HOST_PROMPT_LIMIT: '50',
      HOST_PROMPT_WINDOW_MS: '200000',
    });

    const bareDir = await makeDataDir('hostprompt-bare');
    await seedRoom(bareDir, 'hostprompt-bare');
    await writeConfig(bareDir, { wake: { hostPromptLimit: 30, hostPromptWindowMs: 120_000 } });
    await withPhase(bareDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.equal(state.json.wake.hostPrompt.limit, 50);
      assert.equal(state.json.wake.hostPrompt.windowMs, 200_000);
    }, { HOST_PROMPT_LIMIT: '50', HOST_PROMPT_WINDOW_MS: '200000' });
  });

  await check('invalid host prompt config and environment values fall back with warnings', async () => {
    const configDir = await makeDataDir('hostprompt-invalid-config');
    await seedRoom(configDir, 'hostprompt-invalid-config');
    await writeConfig(configDir, {
      wake: { hostPromptLimit: 0, hostPromptWindowMs: 59_999, hostPromptProbeOnManual: 'yes' },
    });
    await withPhase(configDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.equal(state.json.wake.hostPrompt.limit, 60);
      assert.equal(state.json.wake.hostPrompt.windowMs, 3_600_000);
      assert.match(phase.service.logs.stderr, /wake\.hostPromptLimit=0 is invalid/);
      assert.match(phase.service.logs.stderr, /wake\.hostPromptWindowMs=59999 is invalid/);
      assert.match(phase.service.logs.stderr, /wake\.hostPromptProbeOnManual="yes" is invalid/);
      assert.match(phase.service.logs.stdout, /hostPromptProbeOnManual=true/);
    });

    const envDir = await makeDataDir('hostprompt-invalid-env');
    await seedRoom(envDir, 'hostprompt-invalid-env');
    await writeConfig(envDir, {
      wake: { hostPromptLimit: 30, hostPromptWindowMs: 120_000, hostPromptProbeOnManual: false },
    });
    await withPhase(envDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.equal(state.json.wake.hostPrompt.limit, 30, 'an invalid env value falls back to config.json');
      assert.equal(state.json.wake.hostPrompt.windowMs, 120_000);
      assert.match(phase.service.logs.stderr, /HOST_PROMPT_LIMIT="0" is invalid/);
      assert.match(phase.service.logs.stderr, /HOST_PROMPT_WINDOW_MS="abc" is invalid/);
      assert.match(phase.service.logs.stdout, /hostPromptProbeOnManual=false/);
    }, { HOST_PROMPT_LIMIT: '0', HOST_PROMPT_WINDOW_MS: 'abc' });
  });

  await check('host prompt ledger prunes old events, computes the earliest slot release, and survives restart', async () => {
    const dataDir = await makeDataDir('hostprompt-ledger');
    await seedRoom(dataDir, 'hostprompt-ledger');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 5, hostPromptWindowMs: 60_000 } });
    const now = Date.now();
    const recent = [
      { at: now - 50_000, kind: 'agent', outcome: 'accepted' },
      { at: now - 40_000, kind: 'human', outcome: 'accepted' },
      { at: now - 30_000, kind: 'force', outcome: 'accepted' },
      { at: now - 20_000, kind: 'agent', outcome: 'accepted' },
      { at: now - 10_000, kind: 'agent', outcome: 'accepted' },
    ];
    await writeWakeState(dataDir, {
      v: 1,
      budget: { windowStart: Date.now(), agent: 0, human: 0, force: 0, rooms: {} },
      cursors: {},
      skipped: 0,
      pending: {},
      notices: {},
      hostPrompt: {
        events: [
          { at: now - 80_000, kind: 'agent', outcome: 'accepted' },
          { at: now - 70_000, kind: 'agent', outcome: 'accepted' },
          ...recent,
        ],
        lastLimitAt: now - 5_000,
        lastLimitUntil: now + 60_000,
        probeStep: 2,
      },
    });

    const first = await launch(dataDir);
    let keep = false;
    try {
      const expected = {
        used: 5,
        limit: 5,
        windowMs: 60_000,
        nextAt: recent[0].at + 60_000 + 1_000,
        resetAt: recent[4].at + 60_000,
        limited: true,
        observedLimitAt: now - 5_000,
      };
      const state = await first.api('GET', '/state');
      assert.deepEqual(state.json.wake.hostPrompt, expected);
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(dataDir);
          return parsed?.hostPrompt?.events?.length === 5 ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the pruned host prompt ledger on disk');
      assert.equal(disk.hostPrompt.events[0].at, recent[0].at);
      assert.equal(disk.hostPrompt.events[4].at, recent[4].at);
      assert.equal(disk.hostPrompt.lastLimitAt, now - 5_000);
      assert.equal(disk.hostPrompt.lastLimitUntil, now + 60_000);
      assert.equal(disk.hostPrompt.probeStep, 2);
      assert.deepEqual(disk.limits, {
        agentLimit: 100,
        roomLimit: 40,
        hostPromptLimit: 5,
        hostPromptWindowMs: 60_000,
        quotaWarnPercent: 80,
      });
    } catch (error) {
      keep = true;
      throw error;
    } finally {
      await stopPhase(first);
    }

    const second = await launch(dataDir);
    try {
      const state = await second.api('GET', '/state');
      assert.deepEqual(state.json.wake.hostPrompt, {
        used: 5,
        limit: 5,
        windowMs: 60_000,
        nextAt: recent[0].at + 60_000 + 1_000,
        resetAt: recent[4].at + 60_000,
        limited: true,
        observedLimitAt: now - 5_000,
      });
    } finally {
      await stopPhase(second);
      if (!keep) await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('host prompt ledger probe backoff and reserved quota fields persist across restart', async () => {
    const dataDir = await makeDataDir('hostprompt-probe');
    await seedRoom(dataDir, 'hostprompt-probe');
    const now = Date.now();
    const events = [
      { at: now - 20_000, kind: 'agent', outcome: 'accepted' },
      { at: now - 10_000, kind: 'agent', outcome: 'uncertain' },
    ];
    const quota = {
      asOf: now,
      warnPercent: 80,
      hostPrompt: {
        used: 2,
        limit: 60,
        windowMs: 3_600_000,
        remaining: 58,
        nextAt: null,
        resetAt: null,
        limited: false,
        observedLimitAt: now - 5_000,
      },
      pools: {
        agent: { used: 0, limit: 100, remaining: 100, percent: 0, full: false },
        human: { used: 0, limit: 10, remaining: 10, percent: 0, full: false },
        force: { used: 0, limit: 10, remaining: 10, percent: 0, full: false },
        total: { used: 0, limit: 120 },
      },
      overallLevel: 'ok',
      queued: { mentions: 0, nextAt: null, hostLimited: false },
      guidance: { level: 'normal', text: null },
    };
    await writeWakeState(dataDir, {
      v: 1,
      budget: { windowStart: now, agent: 0, human: 0, force: 0, rooms: {} },
      cursors: {},
      skipped: 0,
      pending: {},
      notices: {},
      hostPrompt: {
        events,
        lastLimitAt: now - 5_000,
        lastLimitUntil: now + 60_000,
        probeStep: 2,
      },
      quotaNotices: { 'host|episode-1': { episode: 'episode-1', warn80: true, full: false, recovered: true } },
      quota,
    });

    const first = await launch(dataDir);
    try {
      const state = await first.api('GET', '/state');
      assert.deepEqual(state.json.wake.hostPrompt, {
        used: 2,
        limit: 60,
        windowMs: 3_600_000,
        nextAt: now + 60_000,
        resetAt: now - 10_000 + 3_600_000,
        limited: true,
        observedLimitAt: now - 5_000,
      });
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(dataDir);
          return parsed?.hostPrompt?.probeStep === 2 ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the persisted probe backoff');
      assert.deepEqual(disk.hostPrompt, {
        events,
        lastLimitAt: now - 5_000,
        lastLimitUntil: now + 60_000,
        probeStep: 2,
      });
      assert.deepEqual(disk.quotaNotices, {
        'host|episode-1': { episode: 'episode-1', warn80: true, full: false, recovered: true },
      });
      // T4 derives the snapshot fresh from the ledger instead of trusting a
      // seeded copy: the active probe backoff makes the host prompt limited.
      assert.equal(disk.quota.hostPrompt.used, 2);
      assert.equal(disk.quota.hostPrompt.limit, 60);
      assert.equal(disk.quota.hostPrompt.limited, true);
      assert.equal(disk.quota.hostPrompt.nextAt, now + 60_000);
      assert.equal(disk.quota.hostPrompt.observedLimitAt, now - 5_000);
      assert.equal(disk.quota.overallLevel, 'host-limit');
      assert.equal(disk.quota.guidance.level, 'limited');
    } finally {
      await stopPhase(first);
    }

    const second = await launch(dataDir);
    try {
      const state = await second.api('GET', '/state');
      assert.equal(state.json.wake.hostPrompt.nextAt, now + 60_000);
      assert.equal(state.json.wake.hostPrompt.limited, true);
      const disk = await readWakeState(dataDir);
      assert.equal(disk.hostPrompt.probeStep, 2);
      assert.equal(disk.quota?.overallLevel, 'host-limit');
      assert.equal(disk.quotaNotices?.['host|episode-1']?.episode, 'episode-1');
    } finally {
      await stopPhase(second);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('legacy 0.3.0 wake state without hostPrompt loads with an empty ledger and new limits', async () => {
    const dataDir = await makeDataDir('hostprompt-legacy');
    await seedRoom(dataDir, 'hostprompt-legacy');
    await writeWakeState(dataDir, {
      v: 1,
      budget: { windowStart: Date.now(), agent: 40, human: 10 },
      cursors: {},
      skipped: 0,
      pending: {},
    });
    await withPhase(dataDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 40, limit: 100 });
      assert.deepEqual(state.json.wake.human, { used: 10, limit: 10 });
      assert.deepEqual(state.json.wake.force, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.hostPrompt, {
        used: 0,
        limit: 60,
        windowMs: 3_600_000,
        nextAt: null,
        resetAt: null,
        limited: false,
        observedLimitAt: null,
      });
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(dataDir);
          return parsed?.limits?.hostPromptLimit === 60 ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the migrated wake state');
      assert.deepEqual(disk.hostPrompt, { events: [] });
      assert.deepEqual(disk.quotaNotices, {});
      assert.deepEqual(disk.limits, {
        agentLimit: 100,
        roomLimit: 40,
        hostPromptLimit: 60,
        hostPromptWindowMs: 3_600_000,
        quotaWarnPercent: 80,
      });
    });
  });

  await check('a room at its agent quota queues alone while another room still wakes', async () => {
    const dataDir = await makeDataDir('fairness');
    const roomA = await seedRoom(dataDir, 'fairness-a');
    const roomB = await addRoom(dataDir, ROOM_TWO, 'fairness-b');
    const messageA = await appendAgentMessage(dataDir, roomA, {
      id: 'm_fair_a',
      text: 'room A is over its quota',
    });
    const messageB = await appendAgentMessage(dataDir, roomB, {
      id: 'm_fair_b',
      text: 'room B still has capacity',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 10, human: 0, force: 0, rooms: { [roomA]: 40, [roomB]: 0 } },
      pending: {
        ses_bbbb: [
          { roomId: roomA, id: messageA.id, attempts: 0 },
          { roomId: roomB, id: messageB.id, attempts: 0 },
        ],
      },
    }));

    await withPhase(dataDir, async (phase) => {
      const send = await waitFor(() => sends(phase)[0], 8_000, 'the room B wake');
      const prompt = String(send.input?.prompt);
      assert.ok(prompt.includes('room B still has capacity'), prompt);
      assert.ok(!prompt.includes('room A is over its quota'), 'a quota-full room must not ride another room\'s prompt');

      const skip = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.reason === 'room-budget'
      )), 8_000, 'the room-budget receipt');
      assert.deepEqual(skip.input.data.rooms, [roomA]);
      assert.equal(skip.input.data.queued, 1);
      assert.equal(skip.input.data.roomLimit, 40);
      assert.ok(skip.input.data.resetAt > Date.now(), 'room-budget must carry retryAt');

      const noticesA = noticesIn(await readRoomMessages(dataDir, roomA))
        .filter((entry) => entry.text.startsWith('[唤醒排队]'));
      assert.equal(noticesA.length, 1);
      assert.ok(noticesA[0].text.includes('40/40'), noticesA[0].text);
      assert.ok(!noticesA[0].text.includes('@'), `notice must not mention anyone: ${noticesA[0].text}`);
      const noticesB = noticesIn(await readRoomMessages(dataDir, roomB))
        .filter((entry) => entry.text.startsWith('[唤醒排队]'));
      assert.equal(noticesB.length, 0, 'the room that woke must not get a queue notice');

      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 11, limit: 100 });
      assert.deepEqual(state.json.wake.agentRooms, { limit: 40, used: { [roomA]: 40, [roomB]: 1 } });
      assert.equal(state.json.wake.pending.length, 1);
      assert.equal(state.json.wake.pending[0].roomId, roomA);
      assert.equal(state.json.wake.pending[0].count, 1);
      assert.ok(state.json.wake.metrics.byRoom[roomA] >= 1, 'metrics must count the queued room');
      assert.equal(JSON.stringify(state.json.wake.metrics).includes('ses_bbbb'), false, 'external metrics projection must not reveal the session key');
      const persistedWake = JSON.parse(await fs.readFile(path.join(dataDir, 'wake-state.json'), 'utf8'));
      assert.ok(persistedWake.metrics.bySession.ses_bbbb >= 1, 'internal metrics still count the session');
      assert.ok(state.json.wake.metrics.byReason['room-budget'] >= 1, 'metrics must count the reason');
    });
  });

  await check('both rooms queue at 40 and every room queues once the global agent pool is at 100', async () => {
    const roomQuota = await makeDataDir('both-rooms');
    const roomA = await seedRoom(roomQuota, 'both-rooms-a');
    const roomB = await addRoom(roomQuota, ROOM_TWO, 'both-rooms-b');
    const firstA = await appendAgentMessage(roomQuota, roomA, { id: 'm_both_a', text: 'room A at forty' });
    const firstB = await appendAgentMessage(roomQuota, roomB, { id: 'm_both_b', text: 'room B at forty' });
    await writeWakeState(roomQuota, baseWakeState({
      budget: { agent: 80, human: 0, force: 0, rooms: { [roomA]: 40, [roomB]: 40 } },
      pending: {
        ses_bbbb: [
          { roomId: roomA, id: firstA.id, attempts: 0 },
          { roomId: roomB, id: firstB.id, attempts: 0 },
        ],
      },
    }));

    await withPhase(roomQuota, async (phase) => {
      const skip = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.reason === 'room-budget'
      )), 8_000, 'the two-room quota receipt');
      assert.deepEqual(new Set(skip.input.data.rooms), new Set([roomA, roomB]));
      assert.equal(skip.input.data.queued, 2);
      assert.ok(skip.input.data.resetAt > Date.now());
      await sleep(400);
      assert.equal(sends(phase).length, 0, 'neither room may send at its room quota');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 80, limit: 100 });
      assert.deepEqual(state.json.wake.agentRooms, { limit: 40, used: { [roomA]: 40, [roomB]: 40 } });
      assert.equal(state.json.wake.pending.length, 2, 'both rooms keep their pending mentions');
      for (const roomId of [roomA, roomB]) {
        const notice = noticesIn(await readRoomMessages(roomQuota, roomId))
          .find((entry) => entry.text.startsWith('[唤醒排队]'));
        assert.ok(notice, `room ${roomId} needs a queue notice`);
        assert.ok(notice.text.includes('40/40'), notice.text);
      }
    });

    const globalFull = await makeDataDir('global-full');
    const globalA = await seedRoom(globalFull, 'global-full-a');
    const globalB = await addRoom(globalFull, ROOM_TWO, 'global-full-b');
    const secondA = await appendAgentMessage(globalFull, globalA, { id: 'm_global_a', text: 'room A under quota' });
    const secondB = await appendAgentMessage(globalFull, globalB, { id: 'm_global_b', text: 'room B under quota' });
    await writeWakeState(globalFull, baseWakeState({
      budget: { agent: 100, human: 0, force: 0, rooms: { [globalA]: 39, [globalB]: 39 } },
      pending: {
        ses_bbbb: [
          { roomId: globalA, id: secondA.id, attempts: 0 },
          { roomId: globalB, id: secondB.id, attempts: 0 },
        ],
      },
    }));

    await withPhase(globalFull, async (phase) => {
      const skip = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.reason === 'agent-budget'
      )), 8_000, 'the global agent receipt');
      assert.deepEqual(new Set(skip.input.data.rooms), new Set([globalA, globalB]));
      assert.equal(skip.input.data.queued, 2);
      assert.ok(skip.input.data.resetAt > Date.now());
      assert.equal(sends(phase).length, 0, 'a full global agent pool must not send');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 100, limit: 100 });
      assert.equal(state.json.wake.pending.length, 2);
      for (const roomId of [globalA, globalB]) {
        const notice = noticesIn(await readRoomMessages(globalFull, roomId))
          .find((entry) => entry.text.startsWith('[唤醒排队]'));
        assert.ok(notice, `room ${roomId} needs a global-budget notice`);
        assert.ok(notice.text.includes('100/100'), notice.text);
      }
    });
  });

  await check('a full room agent quota does not block human or force wakes', async () => {
    const humanDir = await makeDataDir('human-bypass');
    const humanRoom = await seedRoom(humanDir, 'human-bypass');
    const humanMessage = await appendUserMessage(humanDir, humanRoom, {
      id: 'm_bypass_human',
      text: 'the user still needs this now',
    });
    await writeWakeState(humanDir, baseWakeState({
      budget: { agent: 100, human: 0, force: 0, rooms: { [humanRoom]: 40 } },
      pending: { ses_bbbb: [{ roomId: humanRoom, id: humanMessage.id, attempts: 0 }] },
    }));
    await withPhase(humanDir, async (phase) => {
      const send = await waitFor(() => sends(phase)[0], 8_000, 'the human wake above the room quota');
      assert.ok(String(send.input?.prompt).includes('the user still needs this now'), send.input?.prompt);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.human, { used: 1, limit: 10 });
      assert.deepEqual(state.json.wake.agent, { used: 100, limit: 100 });
      assert.deepEqual(state.json.wake.agentRooms, { limit: 40, used: { [humanRoom]: 40 } });
      assert.equal(
        phase.host.calls.some((call) => call.input?.topic === 'wake-skipped' && call.input?.data?.reason === 'room-budget'),
        false,
        'a human wake must not be reported as room-budget',
      );
    });

    const forceDir = await makeDataDir('force-bypass');
    const forceRoom = await seedRoom(forceDir, 'force-bypass');
    const forceMessage = await appendAgentMessage(forceDir, forceRoom, {
      id: 'm_bypass_force',
      text: 'force this wake above the room quota',
      wake: 'now',
    });
    await writeWakeState(forceDir, baseWakeState({
      budget: { agent: 100, human: 0, force: 0, rooms: { [forceRoom]: 40 } },
      pending: { ses_bbbb: [{ roomId: forceRoom, id: forceMessage.id, attempts: 0 }] },
    }));
    await withPhase(forceDir, async (phase) => {
      const send = await waitFor(() => sends(phase)[0], 8_000, 'the force wake above the room quota');
      assert.ok(String(send.input?.prompt).includes('force this wake above the room quota'), send.input?.prompt);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 1, limit: 10 });
      assert.deepEqual(state.json.wake.agent, { used: 100, limit: 100 });
      assert.deepEqual(state.json.wake.agentRooms, { limit: 40, used: { [forceRoom]: 40 } });
      assert.equal(
        phase.host.calls.some((call) => call.input?.topic === 'wake-skipped' && call.input?.data?.reason === 'room-budget'),
        false,
        'a force wake must not be reported as room-budget',
      );
    });
  });

  await check('old wake state without per-room counts starts at zero and keeps counts across a restart', async () => {
    const dataDir = await makeDataDir('room-persist');
    const roomId = await seedRoom(dataDir, 'room-persist');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_room_persist',
      text: 'count this room once',
    });
    await writeWakeState(dataDir, {
      v: 1,
      budget: { windowStart: Date.now(), agent: 5, human: 0, force: 0 },
      cursors: {},
      skipped: 0,
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    });

    const first = await launch(dataDir);
    try {
      await waitFor(() => sends(first)[0], 8_000, 'the first room-counted wake');
      await waitFor(async () => (await first.api('GET', '/state')).json.wake.pending.length === 0, 5_000, 'the cleared queue');
      const state = await first.api('GET', '/state');
      assert.deepEqual(state.json.wake.agentRooms, { limit: 40, used: { [roomId]: 1 } });
      assert.ok(state.json.wake.metrics, 'old state must gain an empty metrics block');
      assert.ok(state.json.wake.metrics.byRoom[roomId] >= 1);
      assert.deepEqual(state.json.wake.agent, { used: 6, limit: 100 });
    } finally {
      await stopPhase(first);
    }

    const saved = await waitFor(async () => {
      const state = JSON.parse(await fs.readFile(wakeFile(dataDir), 'utf8'));
      return state.budget.rooms?.[roomId] === 1 ? state : null;
    }, 3_000, 'the persisted per-room count');
    assert.equal(saved.budget.rooms?.[roomId], 1, 'the per-room count must be persisted');

    const second = await launch(dataDir);
    try {
      await sleep(2_000);
      assert.equal(sends(second).length, 0, 'a restart must not wake the delivered message again');
      const state = await second.api('GET', '/state');
      assert.deepEqual(state.json.wake.agentRooms, { limit: 40, used: { [roomId]: 1 } });
      assert.deepEqual(state.json.wake.agent, { used: 6, limit: 100 });
    } finally {
      await stopPhase(second);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('approval decide wakes the requester on force, audits once and never replays after restart', async () => {
    const dataDir = await makeDataDir('approval-syswake');
    const roomId = await seedRoom(dataDir, 'approval-syswake');
    const approvalId = await seedPendingApproval(dataDir, roomId);
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 100, human: 10, force: 9 },
    }));
    const eventId = `approval:${approvalId}`;

    const first = await launch(dataDir);
    let keep = false;
    try {
      const started = Date.now();
      const decided = await first.api('POST', `/rooms/${roomId}/approvals/${approvalId}/decide`, {
        body: { value: 'approve', message: 'Ship #20.', decisionId: 'dec_sys_1', expectedVersion: 1 },
      });
      assert.equal(decided.status, 200, decided.text);
      assert.equal(decided.json?.duplicate, false);
      assert.equal(decided.json?.systemWake?.id, eventId);
      assert.equal(decided.json?.systemWake?.target, 'backend');
      assert.equal(decided.json?.systemWake?.pool, 'force');
      const send = await waitFor(() => sends(first)[0], 5_000, 'the approval system wake');
      assert.ok(Date.now() - started < 2_000, `a system event must be delivered within 2 s, took ${Date.now() - started} ms`);
      assert.equal(send.input?.sessionId, 'ses_bbbb');
      assert.ok(String(send.input?.prompt).includes('审批结果'), send.input?.prompt);
      assert.ok(String(send.input?.prompt).includes('批准'), send.input?.prompt);

      const state = await waitFor(async () => {
        const answer = await first.api('GET', '/state');
        return answer.json.wake.pending.length === 0 ? answer.json : null;
      }, 5_000, 'the approval wake clearing pending');
      assert.deepEqual(state.wake.agent, { used: 100, limit: 100 });
      assert.deepEqual(state.wake.human, { used: 10, limit: 10 });
      assert.deepEqual(state.wake.force, { used: 10, limit: 10 });
      assert.deepEqual(state.wake.total, { used: 120, limit: 120 });

      const audit = await waitFor(async () => {
        const messages = await readRoomMessages(dataDir, roomId);
        return noticesIn(messages).find((entry) => entry.text.startsWith('[系统优先唤醒]')
          && entry.text.includes(eventId));
      }, 5_000, 'the approval system-wake audit line');
      assert.ok(audit.text.includes('@backend'), audit.text);
      assert.ok(audit.text.includes('force 10/10'), audit.text);
      assert.equal(audit.notice, true);
      assert.equal(audit.silent, true);
      assert.deepEqual(audit.mentions, []);

      const saved = await waitFor(async () => {
        const disk = await readWakeState(dataDir);
        return disk.events?.[eventId]?.state === 'delivered' ? disk : null;
      }, 5_000, 'the delivered event record');
      assert.deepEqual(saved.pending, {});
      assert.ok(saved.events[eventId].deliveredAt > 0);

      const repeated = await first.api('POST', `/rooms/${roomId}/approvals/${approvalId}/decide`, {
        body: { value: 'approve', message: 'Ship #20.', decisionId: 'dec_sys_2', expectedVersion: 2 },
      });
      assert.equal(repeated.status, 200, repeated.text);
      assert.equal(repeated.json?.duplicate, true);
      assert.equal(repeated.json?.systemWake, null);
      await sleep(1_500);
      assert.equal(sends(first).length, 1, 'a repeated approval decision must not wake again');
      const outcomeMessages = (await readRoomMessages(dataDir, roomId))
        .filter((message) => message.approvalId === approvalId && message.text.includes('审批结果'));
      assert.equal(outcomeMessages.length, 1, 'a repeated decision must not append another outcome');
    } catch (error) {
      keep = true;
      throw error;
    } finally {
      await stopPhase(first);
    }

    const second = await launch(dataDir);
    try {
      await sleep(2_200);
      assert.equal(sends(second).length, 0, 'a restart must not replay a delivered system event');
      const restarted = await second.api('GET', '/state');
      assert.deepEqual(restarted.json.wake.force, { used: 10, limit: 10 });
      const audits = noticesIn(await readRoomMessages(dataDir, roomId))
        .filter((entry) => entry.text.startsWith('[系统优先唤醒]'));
      assert.equal(audits.length, 1, 'a restart must not repeat the audit line');

      // Manual Wake now shares the same 10/h force cap: with force at 10/10 it
      // cannot bypass the hard cap that the system event just filled.
      await appendAgentMessage(dataDir, roomId, {
        id: 'm_manual_after_system',
        text: 'manual force must share the exhausted force pool',
        mentions: ['frontend'],
        wake: 'now',
        authorSessionId: 'ses_bbbb',
        handle: 'backend',
      });
      const skipped = await waitFor(() => second.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.reason === 'force-budget'
      )), 10_000, 'the shared force-cap refusal');
      assert.equal(skipped.input.data.kind, 'force');
      await sleep(800);
      assert.equal(sends(second).length, 0, 'manual force must not bypass the hard cap');
      const capped = await second.api('GET', '/state');
      assert.deepEqual(capped.json.wake.force, { used: 10, limit: 10 });
      const notice = noticesIn(await readRoomMessages(dataDir, roomId))
        .find((entry) => entry.text.startsWith('[唤醒排队]') && entry.text.includes('force 池 10/10'));
      assert.ok(notice, 'a refused manual force wake must still leave its ordinary notice');
      assert.ok(notice.text.includes('重置后在拥有该房间的电脑面板点「Wake now」可继续发送'), notice.text);
      assert.ok(!notice.text.includes('可立即发送') && !notice.text.includes('可立即唤醒'), `force-full notice must not promise an immediate wake: ${notice.text}`);
    } finally {
      await stopPhase(second);
      if (!keep) await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('ticket create, reassign and blocked wake their targets on force while edits stay silent', async () => {
    const dataDir = await makeDataDir('ticket-syswake');
    const roomId = await seedRoom(dataDir, 'ticket-syswake');
    await withPhase(dataDir, async (phase) => {
      const created = await phase.api('POST', `/rooms/${roomId}/tickets`, {
        body: { title: 'Ship #20', description: 'system decision events', assignee: 'frontend' },
      });
      assert.equal(created.status, 200, created.text);
      const ticketId = created.json?.ticket?.id;
      assert.match(ticketId, /^t_[a-z0-9_]+$/);
      assert.equal(created.json.ticket.version, 1);
      const assignedV1 = `ticket:${ticketId}:v1:assigned`;
      assert.equal(created.json?.systemWakes?.[0]?.id, assignedV1);
      assert.equal(created.json.systemWakes[0].target, 'frontend');

      const firstSend = await waitFor(() => sends(phase)[0], 5_000, 'the ticket assignment wake');
      assert.equal(firstSend.input?.sessionId, 'ses_aaaa');
      assert.ok(String(firstSend.input?.prompt).includes('Ship #20'), firstSend.input?.prompt);
      await waitFor(async () => (await phase.api('GET', '/state')).json.wake.pending.length === 0, 5_000, 'assigned pending clear');
      let state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 1, limit: 10 });
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 100 });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 10 });
      await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId))
        .some((entry) => entry.text.startsWith('[系统优先唤醒]') && entry.text.includes(assignedV1)
          && entry.text.includes('@frontend') && entry.text.includes('force 1/10')), 5_000, 'the assignment audit line');

      const reassigned = await phase.api('PATCH', `/rooms/${roomId}/tickets/${ticketId}`, {
        body: { assignee: 'backend' },
      });
      assert.equal(reassigned.status, 200, reassigned.text);
      assert.equal(reassigned.json.ticket.version, 2);
      const assignedV2 = `ticket:${ticketId}:v2:assigned`;
      assert.equal(reassigned.json?.systemWakes?.[0]?.id, assignedV2);
      const secondSend = await waitFor(() => sends(phase)[1], 5_000, 'the reassignment wake');
      assert.equal(secondSend.input?.sessionId, 'ses_bbbb');
      await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId))
        .some((entry) => entry.text.startsWith('[系统优先唤醒]') && entry.text.includes(assignedV2)
          && entry.text.includes('@backend') && entry.text.includes('force 2/10')), 5_000, 'the reassignment audit line');

      const blocked = await phase.api('PATCH', `/rooms/${roomId}/tickets/${ticketId}`, {
        body: { status: 'blocked' },
      });
      assert.equal(blocked.status, 200, blocked.text);
      assert.equal(blocked.json.ticket.version, 3);
      const blockedV3 = `ticket:${ticketId}:v3:blocked`;
      assert.equal(blocked.json?.systemWakes?.[0]?.id, blockedV3);
      const thirdSend = await waitFor(() => sends(phase)[2], 5_000, 'the blocked-owner wake');
      assert.equal(thirdSend.input?.sessionId, 'ses_bbbb');
      assert.ok(String(thirdSend.input?.prompt).includes('blocked'), thirdSend.input?.prompt);
      await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId))
        .some((entry) => entry.text.startsWith('[系统优先唤醒]') && entry.text.includes(blockedV3)
          && entry.text.includes('@backend') && entry.text.includes('force 3/10')), 5_000, 'the blocked audit line');
      state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 3, limit: 10 });

      // done → creator; this ticket was created by the panel user (no agent
      // session), so no session is woken and no system event is registered.
      const done = await phase.api('PATCH', `/rooms/${roomId}/tickets/${ticketId}`, {
        body: { status: 'done' },
      });
      assert.equal(done.status, 200, done.text);
      assert.equal(done.json.ticket.version, 4);
      assert.deepEqual(done.json.systemWakes, []);
      // Ordinary comment/priority/status edits stay silent too.
      const comment = await phase.api('PATCH', `/rooms/${roomId}/tickets/${ticketId}`, {
        body: { priority: 'high', comment: 'ordinary note', status: 'doing' },
      });
      assert.equal(comment.status, 200, comment.text);
      assert.equal(comment.json.ticket.version, 5);
      assert.deepEqual(comment.json.systemWakes, []);
      await sleep(1_000);
      assert.equal(sends(phase).length, 3, 'user-created done and ordinary edits must not wake anyone');
      state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 3, limit: 10 });
      const messages = await readRoomMessages(dataDir, roomId);
      assert.equal(
        messages.some((message) => message.systemWake?.id === `ticket:${ticketId}:v4:done`),
        false,
        'a user-created ticket has no agent creator to wake on done',
      );
    });
  });

  await check('ticket done wakes its agent creator on force with a versioned event id', async () => {
    const dataDir = await makeDataDir('ticket-done-creator');
    const roomId = await seedRoom(dataDir, 'ticket-done-creator');
    const now = Date.now();
    const creator = { kind: 'agent', sessionId: 'ses_bbbb', handle: 'backend' };
    await seedTicketStore(dataDir, roomId, [{
      id: 't_donewake',
      roomId,
      num: 1,
      title: 'Creator checks the result',
      description: '',
      status: 'doing',
      priority: 'normal',
      assignee: { sessionId: 'ses_aaaa', handle: 'frontend' },
      createdBy: creator,
      createdAt: now,
      updatedAt: now,
      version: 1,
      events: [{ ts: now, kind: 'created', by: creator, text: 'Created the ticket.' }],
    }]);
    await withPhase(dataDir, async (phase) => {
      const done = await phase.api('PATCH', `/rooms/${roomId}/tickets/t_donewake`, {
        body: { status: 'done' },
      });
      assert.equal(done.status, 200, done.text);
      assert.equal(done.json.ticket.version, 2);
      const eventId = 'ticket:t_donewake:v2:done';
      assert.equal(done.json.systemWakes?.[0]?.id, eventId);
      assert.equal(done.json.systemWakes[0].target, 'backend');
      const send = await waitFor(() => sends(phase)[0], 5_000, 'the done-creator wake');
      assert.equal(send.input?.sessionId, 'ses_bbbb');
      assert.ok(String(send.input?.prompt).includes('is done'), send.input?.prompt);
      const state = await waitFor(async () => {
        const answer = await phase.api('GET', '/state');
        return answer.json.wake.pending.length === 0 ? answer.json : null;
      }, 5_000, 'done wake clearing pending');
      assert.deepEqual(state.wake.force, { used: 1, limit: 10 });
      await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId))
        .some((entry) => entry.text.startsWith('[系统优先唤醒]') && entry.text.includes(eventId)
          && entry.text.includes('@backend') && entry.text.includes('force 1/10')), 5_000, 'the done audit line');
    });
  });

  await check('a plugin-style system event marker wakes on scan and a duplicate event id never sends twice', async () => {
    const dataDir = await makeDataDir('scan-syswake');
    const roomId = await seedRoom(dataDir, 'scan-syswake');
    await withPhase(dataDir, async (phase) => {
      const event = { id: 'ticket:t_scan1:v1:assigned', label: 'Ticket 指派', target: 'backend' };
      await appendSystemWakeMessage(dataDir, roomId, {
        id: 'm_sys_scan1',
        text: 'Ticket #1 "Plugin marker" (t_scan1) is assigned to @backend.',
        event,
        mentions: ['backend'],
        wake: 'now',
        silent: false,
      });
      const send = await waitFor(() => sends(phase)[0], 8_000, 'the scanned system event wake');
      assert.equal(send.input?.sessionId, 'ses_bbbb');
      assert.ok(String(send.input?.prompt).includes('Plugin marker'), send.input?.prompt);
      await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId))
        .some((entry) => entry.text.startsWith('[系统优先唤醒]') && entry.text.includes(event.id)
          && entry.text.includes('@backend') && entry.text.includes('force 1/10')), 5_000, 'the scanned event audit line');
      const first = await phase.api('GET', '/state');
      assert.deepEqual(first.json.wake.force, { used: 1, limit: 10 });
      assert.deepEqual(first.json.wake.agent, { used: 0, limit: 100 });

      // The same idempotency key in a second message, plus a silent ticket
      // comment, must not wake or spend again.
      await appendSystemWakeMessage(dataDir, roomId, {
        id: 'm_sys_scan2',
        text: 'Ticket #1 "Plugin marker" (t_scan1) is assigned to @backend.',
        event,
        mentions: ['backend'],
        wake: 'now',
        silent: false,
      });
      await appendSystemWakeMessage(dataDir, roomId, {
        id: 'm_sys_comment',
        text: 'Ticket #1 "Plugin marker" updated: Note: ordinary comment.',
        event: null,
        mentions: [],
        wake: null,
        silent: true,
      });
      await sleep(3_000);
      assert.equal(sends(phase).length, 1, 'a duplicate event id and an ordinary comment must not send another wake');
      const second = await phase.api('GET', '/state');
      assert.deepEqual(second.json.wake.force, { used: 1, limit: 10 });
      assert.deepEqual(second.json.wake.pending, []);
      const audits = noticesIn(await readRoomMessages(dataDir, roomId))
        .filter((entry) => entry.text.startsWith('[系统优先唤醒]') && entry.text.includes(event.id));
      assert.equal(audits.length, 1, 'one event id gets exactly one audit line');
      const saved = await waitFor(async () => {
        const disk = await readWakeState(dataDir);
        return disk.events?.[event.id]?.state === 'delivered' ? disk : null;
      }, 4_000, 'the scanned event record');
      assert.equal(saved.events[event.id].messageId, 'm_sys_scan1');
    });
  });

  await check('a force-full system event stays pending with its notice, refuses Wake now, then delivers after restart', async () => {
    const dataDir = await makeDataDir('system-forcefull');
    const roomId = await seedRoom(dataDir, 'system-forcefull');
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 100, human: 10, force: 10 },
    }));
    let eventId = '';
    const first = await launch(dataDir);
    try {
      const created = await first.api('POST', `/rooms/${roomId}/tickets`, {
        body: { title: 'Queued system event', assignee: 'frontend' },
      });
      assert.equal(created.status, 200, created.text);
      eventId = `ticket:${created.json.ticket.id}:v1:assigned`;
      assert.equal(created.json.systemWakes?.[0]?.id, eventId);
      assert.equal(created.json.systemWakes?.[0]?.forceFull, true);
      assert.equal(created.json.systemWakes?.[0]?.queued, true);

      const skipped = await waitFor(() => first.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.eventId === eventId
      )), 8_000, 'the system-event force-budget refusal');
      assert.equal(skipped.input.data.kind, 'force');
      assert.equal(skipped.input.data.reason, 'force-budget');
      assert.equal(skipped.input.data.resetAt > Date.now(), true);
      assert.equal(sends(first).length, 0, 'a full force pool must not send');

      const notice = await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId))
        .find((entry) => entry.text.startsWith('[系统优先唤醒排队]') && entry.text.includes(eventId)), 5_000, 'the system-event queue notice');
      assert.equal(notice.notice, true);
      assert.equal(notice.silent, true);
      assert.deepEqual(notice.mentions, []);
      assert.ok(notice.text.includes('Ticket 指派'), notice.text);
      assert.ok(notice.text.includes('frontend'), notice.text);
      assert.ok(!notice.text.includes('@'), `queue notice must not include @ literals: ${notice.text}`);
      assert.ok(notice.text.includes(`（事件 ${eventId}）待送达：force 池 10/10 已满`), notice.text);
      assert.ok(!notice.text.includes('） 待送达'), notice.text);
      assert.ok(notice.text.includes('自动重试'), notice.text);
      assert.ok(/\d{2}:\d{2}/.test(notice.text), `retry clock missing: ${notice.text}`);
      assert.ok(notice.text.includes('重置后在拥有该房间的电脑面板点「Wake now」可继续发送'), notice.text);
      assert.ok(!notice.text.includes('可立即发送') && !notice.text.includes('可立即唤醒'), `force-full system notice must not promise an immediate send: ${notice.text}`);
      assert.ok(!notice.text.includes('房间头部'), notice.text);

      const state = await first.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 10, limit: 10 });
      assert.deepEqual(state.json.wake.agent, { used: 100, limit: 100 });
      assert.deepEqual(state.json.wake.human, { used: 10, limit: 10 });
      const retryClock = new Date(state.json.wake.resetAt).toLocaleTimeString([], {
        hour: '2-digit', minute: '2-digit', hour12: false,
      });
      assert.ok(notice.text.includes(retryClock), `notice clock must match resetAt ${retryClock}: ${notice.text}`);
      assert.deepEqual(
        state.json.wake.pending.map((entry) => [entry.roomId, entry.sessionId, entry.count, entry.system, entry.event, entry.eventId]),
        [[roomId, 'ses_aaaa', 1, true, 'Ticket 指派', eventId]],
      );
      const mark = await waitFor(() => first.host.calls.find((call) => (
        call.method === 'marks.set'
        && call.input?.target?.sessionId === 'ses_aaaa'
        && String(call.input?.mark?.text ?? '').startsWith('1 unread')
      )), 12_000, 'the unread mark for the system-event notice');
      assert.ok(mark, 'a system-event notice must count as unread');

      const manual = await first.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_aaaa' },
      });
      assert.equal(manual.status, 200, manual.text);
      assert.equal(manual.json?.delivered, 0);
      assert.equal(manual.json?.queued, 1);
      assert.equal(manual.json?.reason, 'force-budget');
      await sleep(500);
      assert.equal(sends(first).length, 0, 'manual Wake now cannot bypass a full force pool');
      assert.equal(
        noticesIn(await readRoomMessages(dataDir, roomId))
          .filter((entry) => entry.text.startsWith('[系统优先唤醒排队]') && entry.text.includes(eventId)).length,
        1,
        'the system-event notice stays deduped inside its window',
      );
    } finally {
      await stopPhase(first);
    }

    // Simulate the hourly window reset while keeping the pending event and its
    // notice record on disk, then restart.
    const disk = await readWakeState(dataDir);
    const savedEvent = disk.events?.[eventId];
    assert.equal(savedEvent?.state, 'pending');
    await writeWakeState(dataDir, {
      ...disk,
      budget: { windowStart: Date.now(), agent: 100, human: 10, force: 0, rooms: {} },
    });

    const second = await launch(dataDir);
    try {
      const send = await waitFor(() => sends(second)[0], 8_000, 'the restored system event after reset');
      assert.equal(send.input?.sessionId, 'ses_aaaa');
      const cleared = await waitFor(async () => {
        const answer = await second.api('GET', '/state');
        return answer.json.wake.pending.length === 0 ? answer.json : null;
      }, 5_000, 'the restored system event clearing pending');
      assert.deepEqual(cleared.wake.force, { used: 1, limit: 10 });
      assert.deepEqual(cleared.wake.agent, { used: 100, limit: 100 });
      assert.deepEqual(cleared.wake.human, { used: 10, limit: 10 });
      await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId))
        .some((entry) => entry.text.startsWith('[系统优先唤醒]') && entry.text.includes(eventId)
          && entry.text.includes('force 1/10')), 5_000, 'the restored event audit line');
      const after = await readWakeState(dataDir);
      assert.equal(after.events[eventId].state, 'delivered');
      assert.deepEqual(after.pending, {});
      const queueNotices = noticesIn(await readRoomMessages(dataDir, roomId))
        .filter((entry) => entry.text.startsWith('[系统优先唤醒排队]') && entry.text.includes(eventId));
      assert.equal(queueNotices.length, 1, 'restarting the pending event must not repeat its queue notice');
    } finally {
      await stopPhase(second);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('an accepted-but-idle system event is held with force refunded, survives restart and resends only on Wake now', async () => {
    const dataDir = await makeDataDir('system-held');
    const roomId = await seedRoom(dataDir, 'system-held');
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 50, human: 10, force: 4 },
    }));
    let eventId = '';
    const first = await launch(dataDir);
    try {
      first.host.state.stallSends = 99;
      const created = await first.api('POST', `/rooms/${roomId}/tickets`, {
        body: { title: 'Accepted but idle', assignee: 'frontend' },
      });
      assert.equal(created.status, 200, created.text);
      eventId = `ticket:${created.json.ticket.id}:v1:assigned`;

      const held = await waitFor(() => first.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-unconfirmed'
      )), 10_000, 'the unconfirmed receipt for the system event');
      assert.equal(held.input.data.queued, 1);
      await sleep(700);
      assert.equal(sends(first).length, 1, 'an accepted but idle system event must not be retried automatically');
      const state = await first.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 4, limit: 10 }, 'an unconfirmed system wake must refund force');
      assert.deepEqual(state.json.wake.pending.map((entry) => ({
        held: entry.held, failed: entry.failed, system: entry.system, eventId: entry.eventId,
      })), [{ held: true, failed: false, system: true, eventId }]);
      const notice = noticesIn(await readRoomMessages(dataDir, roomId))
        .find((entry) => entry.text.startsWith('[唤醒未确认]'));
      assert.ok(notice, 'the held system event must leave the #22 unconfirmed notice');
      assert.ok(notice.text.includes('自动重发已暂停'), notice.text);
      assert.equal(
        noticesIn(await readRoomMessages(dataDir, roomId)).filter((entry) => entry.text.startsWith('[系统优先唤醒]')).length,
        0,
        'a held system event must not post a delivered audit line yet',
      );
      const saved = await waitFor(async () => {
        const disk = await readWakeState(dataDir);
        return disk.events?.[eventId]?.state === 'held' ? disk : null;
      }, 4_000, 'the held event record');
      assert.equal(saved.pending.ses_aaaa[0].hold, true);
      assert.equal(saved.pending.ses_aaaa[0].eventId, eventId);
    } finally {
      await stopPhase(first);
    }

    const second = await launch(dataDir);
    try {
      await sleep(2_200);
      assert.equal(sends(second).length, 0, 'a restart must keep a held system event paused');
      const mid = await second.api('GET', '/state');
      assert.equal(mid.json.wake.pending.length, 1);
      assert.equal(mid.json.wake.pending[0].held, true);
      assert.equal(mid.json.wake.pending[0].system, true);
      const midDisk = await readWakeState(dataDir);
      assert.equal(midDisk.events[eventId].state, 'held');

      const manual = await second.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_aaaa' },
      });
      assert.equal(manual.status, 200, manual.text);
      assert.equal(manual.json?.delivered, 1, manual.text);
      assert.equal(manual.json?.queued, 0, manual.text);
      assert.equal(sends(second).length, 1, 'Wake now must resend the held system event exactly once');
      const after = await second.api('GET', '/state');
      assert.deepEqual(after.json.wake.pending, []);
      assert.deepEqual(after.json.wake.force, { used: 5, limit: 10 });
      await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId))
        .some((entry) => entry.text.startsWith('[系统优先唤醒]') && entry.text.includes(eventId)
          && entry.text.includes('force 5/10')), 5_000, 'the manual system-wake audit line');
      const finalDisk = await readWakeState(dataDir);
      assert.equal(finalDisk.events[eventId].state, 'delivered');
    } finally {
      await stopPhase(second);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('a failing system event refunds force, retries five times, leaves its event notice and stays recoverable', async () => {
    const dataDir = await makeDataDir('system-sendfail');
    const roomId = await seedRoom(dataDir, 'system-sendfail');
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 0, human: 0, force: 4 },
    }));
    await withPhase(dataDir, async (phase) => {
      phase.host.state.failNextSend = 6;
      const created = await phase.api('POST', `/rooms/${roomId}/tickets`, {
        body: { title: 'Fails five retries', assignee: 'frontend' },
      });
      assert.equal(created.status, 200, created.text);
      const eventId = `ticket:${created.json.ticket.id}:v1:assigned`;

      const finalFailure = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-failed'
        && call.input?.data?.retrying === false
        && call.input?.data?.eventId === eventId
      )), 20_000, 'the final system-event failure receipt');
      assert.ok(finalFailure);
      assert.equal(sends(phase).length, 6, `expected initial send plus 5 retries, got ${sends(phase).length}`);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 4, limit: 10 }, 'every failed system attempt must refund force');
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 100 });
      assert.equal(state.json.wake.pending.length, 1);
      assert.equal(state.json.wake.pending[0].failed, true);
      assert.equal(state.json.wake.pending[0].system, true);
      assert.equal(state.json.wake.pending[0].eventId, eventId);

      const notice = await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId))
        .find((entry) => entry.text.startsWith('[系统优先唤醒排队]') && entry.text.includes(eventId)), 5_000, 'the system-event failure notice');
      assert.ok(notice.text.includes('frontend'), notice.text);
      assert.ok(!notice.text.includes('@'), `queue notice must not include @ literals: ${notice.text}`);
      assert.ok(notice.text.includes('唤醒失败'), notice.text);
      assert.ok(notice.text.includes('已重试 5 次'), notice.text);
      assert.ok(notice.text.includes('Wake now'), notice.text);
      assert.equal(notice.notice, true);
      assert.deepEqual(notice.mentions, []);
      const saved = await waitFor(async () => {
        const disk = await readWakeState(dataDir);
        return disk.events?.[eventId]?.state === 'failed' ? disk : null;
      }, 4_000, 'the failed event record');
      assert.equal(saved.pending.ses_aaaa[0].attempts, 6);

      const before = sends(phase).length;
      const retry = await phase.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_aaaa' },
      });
      assert.equal(retry.status, 200, retry.text);
      assert.equal(retry.json?.delivered, 1, retry.text);
      assert.equal(sends(phase).length, before + 1);
      const after = await phase.api('GET', '/state');
      assert.deepEqual(after.json.wake.pending, []);
      assert.deepEqual(after.json.wake.force, { used: 5, limit: 10 });
      await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId))
        .some((entry) => entry.text.startsWith('[系统优先唤醒]') && entry.text.includes(eventId)
          && entry.text.includes('force 5/10')), 5_000, 'the recovered system-wake audit line');
      const finalDisk = await readWakeState(dataDir);
      assert.equal(finalDisk.events[eventId].state, 'delivered');
    }, { OPENCHAMBER_AGENT_ROOMS_RETRY_MS: '20' });
  });

  await check('host prompt preflight queues host-limit without calling the host or spending pools', async () => {
    const dataDir = await makeDataDir('host-limit-preflight');
    const roomId = await seedRoom(dataDir, 'host-limit-preflight');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 30, hostPromptWindowMs: 60_000 } });
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_preflight',
      text: 'the thirtieth prompt is already booked',
    });
    const events = makeHostEvents(30, 50_000, 1_000);
    const expectedNextAt = events[0].at + 60_000 + 1_000;
    await writeWakeState(dataDir, {
      ...baseWakeState({
        budget: { windowStart: Date.now(), agent: 5, human: 0, force: 0, rooms: {} },
        pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
      }),
      hostPrompt: { events },
    });
    await withPhase(dataDir, async (phase) => {
      const skip = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.reason === 'host-limit'
      )), 8_000, 'the host-limit preflight receipt');
      assert.equal(skip.input.data.kind, 'agent');
      assert.equal(skip.input.data.nextAt, expectedNextAt);
      assert.equal(skip.input.data.resetAt, expectedNextAt);
      assert.deepEqual(skip.input.data.hostPrompt, { used: 30, limit: 30 });
      assert.equal(sends(phase).length, 0, 'a full host ledger must refuse before calling sessions.send');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 5, limit: 100 });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.force, { used: 0, limit: 10 });
      assert.equal(state.json.wake.pending.length, 1);
      assert.equal(state.json.wake.pending[0].reason, 'host-limit');
      assert.equal(typeof state.json.wake.pending[0].queuedAt, 'number');
      assert.equal(state.json.wake.pending[0].nextAt, expectedNextAt);
      assert.equal(state.json.wake.pending[0].attempts, 0);
      assert.equal(state.json.wake.pending[0].failed, false);
      assert.equal(state.json.wake.metrics.byReason['host-limit'] >= 1, true);
      assert.equal(state.json.wake.metrics.byReason['send-failed'] ?? 0, 0);
      assert.equal(phase.host.calls.some((call) => call.input?.topic === 'wake-failed'), false);
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(dataDir);
          return parsed?.pending?.ses_bbbb?.[0]?.reason === 'host-limit' ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the persisted host-limit pending reason');
      assert.equal(disk.pending.ses_bbbb[0].attempts, 0);
      assert.equal(typeof disk.pending.ses_bbbb[0].queuedAt, 'number');
      const notices = noticesIn(await readRoomMessages(dataDir, roomId));
      assert.equal(notices.length, 1);
      const notice = notices[0];
      assert.match(notice.text, /^\[唤醒额度排队\]/);
      assert.ok(notice.text.includes('唤醒额度已满（OpenChamber 每小时共享上限 30 次，当前 30/30）'), notice.text);
      assert.ok(!notice.text.includes('每小时共享上限 60') && !notice.text.includes('/60'), `limit must interpolate 30: ${notice.text}`);
      assert.ok(notice.text.includes('最早') && /\d{2}:\d{2} 自动重试/.test(notice.text), notice.text);
      assert.ok(notice.text.includes('这不是已送达'), notice.text);
      assert.ok(!notice.text.includes('@'), `host-limit notice must not contain @: ${notice.text}`);
      for (const banned of ['宿主拒绝', '重试 5 次', '唤醒失败（已重试 5 次）', '房间头部', '可立即唤醒', '可立即发送']) {
        assert.ok(!notice.text.includes(banned), `host-limit notice has banned "${banned}": ${notice.text}`);
      }
      assert.equal(notice.silent, true);
      assert.equal(notice.notice, true);
      assert.deepEqual(notice.mentions, []);
    });
  });

  await check('host-limit retry arms at the earliest sliding-window release and sends once', async () => {
    const dataDir = await makeDataDir('host-limit-release');
    const roomId = await seedRoom(dataDir, 'host-limit-release');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 2, hostPromptWindowMs: 60_000 } });
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_release',
      text: 'wait for the earliest slot to slide out',
    });
    const events = makeHostEvents(2, 57_000, 1_000);
    await writeWakeState(dataDir, {
      ...baseWakeState({
        budget: { windowStart: Date.now(), agent: 0, human: 0, force: 0, rooms: {} },
        pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
      }),
      hostPrompt: { events },
    });
    await withPhase(dataDir, async (phase) => {
      const send = await waitFor(() => sends(phase)[0], 9_000, 'the host-limit retry');
      const prompt = String(send.input?.prompt);
      assert.ok(prompt.includes('wait for the earliest slot to slide out'), prompt);
      assert.ok(send.at >= events[0].at + 60_000 + 1_000 - 50, `sent before the safe slot release: ${send.at} < ${events[0].at + 61_000}`);
      const cleared = await waitFor(async () => {
        const answer = await phase.api('GET', '/state');
        return answer.json.wake.pending.length === 0 ? answer.json : null;
      }, 5_000, 'the cleared host-limit queue');
      assert.deepEqual(cleared.wake.agent, { used: 1, limit: 100 });
      assert.equal(cleared.wake.hostPrompt.used, 1);
      assert.equal(cleared.wake.metrics.byReason['host-limit'] >= 1, true);
      assert.equal(cleared.wake.metrics.byReason['send-failed'] ?? 0, 0);
      await sleep(1_000);
      assert.equal(sends(phase).length, 1, 'the retry must send exactly once');
      const notices = noticesIn(await readRoomMessages(dataDir, roomId));
      assert.ok(notices.some((entry) => entry.text.startsWith('[唤醒额度排队]')));
      const clear = await waitFor(async () => noticesIn(await readRoomMessages(dataDir, roomId))
        .find((entry) => entry.text.startsWith('[唤醒已清]')), 4_000, 'the [唤醒已清] notice');
      assert.deepEqual(clear.mentions, []);
    });
  });

  await check('new mentions for the same session merge into an armed host-limit batch without a second prompt', async () => {
    const dataDir = await makeDataDir('host-limit-merge');
    const roomId = await seedRoom(dataDir, 'host-limit-merge');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 2, hostPromptWindowMs: 60_000 } });
    const first = await appendAgentMessage(dataDir, roomId, {
      id: 'm_merge_first',
      text: 'the first waiting mention',
    });
    const events = makeHostEvents(2, 55_000, 1_000);
    await writeWakeState(dataDir, {
      ...baseWakeState({
        budget: { windowStart: Date.now(), agent: 0, human: 0, force: 0, rooms: {} },
        pending: { ses_bbbb: [{ roomId, id: first.id, attempts: 0 }] },
      }),
      hostPrompt: { events },
    });
    await withPhase(dataDir, async (phase) => {
      const skip = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.reason === 'host-limit'
      )), 6_000, 'the armed host-limit receipt');
      const armedNextAt = skip.input.data.nextAt;
      await appendAgentMessage(dataDir, roomId, {
        id: 'm_merge_second',
        text: 'the second merged mention',
      });
      await waitFor(async () => (await phase.api('GET', '/state')).json.wake.pending[0]?.count === 2, 5_000, 'the second merged pending mention');
      const mid = await phase.api('GET', '/state');
      assert.equal(mid.json.wake.pending[0].nextAt, armedNextAt, 'a pure agent mention must not pull the host-limit timer forward');
      await sleep(1_200);
      assert.equal(sends(phase).length, 0, 'the merged mention must not send before the slot is free');
      const send = await waitFor(() => sends(phase)[0], 12_000, 'the merged host-limit delivery');
      const prompt = String(send.input?.prompt);
      assert.ok(prompt.includes('the first waiting mention'), prompt);
      assert.ok(prompt.includes('the second merged mention'), prompt);
      await sleep(500);
      assert.equal(sends(phase).length, 1, 'both mentions must share one restored prompt');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.pending, []);
      assert.deepEqual(state.json.wake.agent, { used: 1, limit: 100 });
      assert.ok(state.json.wake.metrics.byReason['delivered-agent'] >= 1);
    });
  });

  await check('manual Wake now under a full host window probes once and keeps the queue on 429 without attempts', async () => {
    const dataDir = await makeDataDir('host-limit-manual');
    const roomId = await seedRoom(dataDir, 'host-limit-manual');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 2, hostPromptWindowMs: 60_000 } });
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_manual_probe',
      text: 'manual probe under a full host window',
    });
    const events = makeHostEvents(2, 20_000, 10_000);
    const expectedNextAt = events[0].at + 60_000 + 1_000;
    await writeWakeState(dataDir, {
      ...baseWakeState({
        budget: { windowStart: Date.now(), agent: 5, human: 0, force: 4, rooms: {} },
        pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0, reason: 'host-limit' }] },
      }),
      hostPrompt: { events },
    });
    await withPhase(dataDir, async (phase) => {
      await waitFor(async () => (await phase.api('GET', '/state')).json.wake.pending[0]?.reason === 'host-limit', 4_000, 'the host-limit pending row');
      assert.equal(sends(phase).length, 0, 'the automatic path must not probe a full host window');
      phase.host.state.rateLimitNextSend = 1;
      const result = await phase.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(result.status, 200, result.text);
      assert.equal(result.json?.delivered, 0);
      assert.equal(result.json?.queued, 1);
      assert.equal(result.json?.reason, 'host-limit');
      assert.equal(result.json?.nextAt, expectedNextAt);
      assert.equal(result.json?.resetAt, expectedNextAt);
      assert.equal(result.json?.hostPrompt?.limit, 2);
      assert.equal(result.json?.hostPrompt?.used, 2);
      assert.equal(sends(phase).length, 1, 'one click makes at most one host call');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 4, limit: 10 }, 'a manual 429 must refund the force slot');
      assert.deepEqual(state.json.wake.agent, { used: 5, limit: 100 });
      assert.equal(state.json.wake.hostPrompt.used, 2, 'the temporary probe slot is released');
      assert.equal(state.json.wake.hostPrompt.limited, true);
      assert.equal(state.json.wake.hostPrompt.nextAt, expectedNextAt);
      assert.ok(state.json.wake.hostPrompt.observedLimitAt > 0);
      assert.equal(state.json.wake.pending[0].reason, 'host-limit');
      assert.equal(state.json.wake.pending[0].attempts, 0);
      assert.equal(state.json.wake.pending[0].failed, false);
      assert.equal(state.json.wake.pending[0].nextAt, expectedNextAt);
      assert.equal(state.json.wake.metrics.byReason['send-failed'] ?? 0, 0);
      assert.equal(phase.host.calls.some((call) => call.input?.topic === 'wake-failed'), false, 'a 429 must not emit wake-failed');
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(dataDir);
          return parsed?.hostPrompt?.lastLimitAt > 0 ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the persisted observed host limit');
      assert.equal(disk.hostPrompt.events.length, 2, 'no extra event may remain in the ledger');
      assert.equal(disk.hostPrompt.lastLimitUntil, expectedNextAt);
      assert.equal(disk.hostPrompt.probeStep, undefined);
      await sleep(500);
      assert.equal(sends(phase).length, 1, 'the click must not retry itself');
    });

    const offDir = await makeDataDir('host-limit-probe-off');
    const offRoom = await seedRoom(offDir, 'host-limit-probe-off');
    await writeConfig(offDir, { wake: { hostPromptLimit: 2, hostPromptWindowMs: 60_000, hostPromptProbeOnManual: false } });
    const offMessage = await appendAgentMessage(offDir, offRoom, {
      id: 'm_probe_off',
      text: 'probes are disabled',
    });
    const offEvents = makeHostEvents(2, 20_000, 10_000);
    await writeWakeState(offDir, {
      ...baseWakeState({
        budget: { windowStart: Date.now(), agent: 0, human: 0, force: 4, rooms: {} },
        pending: { ses_bbbb: [{ roomId: offRoom, id: offMessage.id, attempts: 0, reason: 'host-limit' }] },
      }),
      hostPrompt: { events: offEvents },
    });
    await withPhase(offDir, async (phase) => {
      await waitFor(async () => (await phase.api('GET', '/state')).json.wake.pending[0]?.reason === 'host-limit', 4_000, 'the host-limit pending row');
      const result = await phase.api('POST', `/rooms/${offRoom}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(result.status, 200, result.text);
      assert.equal(result.json?.reason, 'host-limit');
      assert.equal(result.json?.nextAt, offEvents[0].at + 61_000);
      assert.equal(sends(phase).length, 0, 'probe disabled must not call the host');
      assert.deepEqual(result.json?.hostPrompt?.used, 2);
      assert.equal(result.json?.hostPrompt?.limit, 2);
    });
  });

  await check('a 429 after an incomplete ledger falls back to bounded probe backoff without attempts', async () => {
    const dataDir = await makeDataDir('host-429-backoff');
    const roomId = await seedRoom(dataDir, 'host-429-backoff');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 5, hostPromptWindowMs: 60_000 } });
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_429_backoff',
      text: 'the ledger is empty but the host says 429',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { windowStart: Date.now(), agent: 2, human: 0, force: 0, rooms: {} },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));
    await withPhase(dataDir, async (phase) => {
      phase.host.state.rateLimitNextSend = 1;
      const skip = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.reason === 'host-limit'
      )), 6_000, 'the 429 host-limit receipt');
      assert.equal(sends(phase).length, 1, 'only the failed attempt may call the host');
      const state = await phase.api('GET', '/state');
      assert.equal(state.json.wake.hostPrompt.used, 0, 'the 429 temporary slot must be released');
      assert.equal(state.json.wake.hostPrompt.limited, true);
      const observed = state.json.wake.hostPrompt.observedLimitAt;
      const nextAt = state.json.wake.hostPrompt.nextAt;
      assert.ok(observed > 0);
      assert.ok(nextAt - observed >= 59_000 && nextAt - observed <= 61_000, `fallback probe backoff should be ~60s, got ${nextAt - observed}`);
      assert.equal(skip.input.data.nextAt, nextAt);
      assert.deepEqual(state.json.wake.agent, { used: 2, limit: 100 }, 'a 429 must refund the agent slot');
      assert.equal(state.json.wake.pending[0].reason, 'host-limit');
      assert.equal(state.json.wake.pending[0].attempts, 0);
      assert.equal(state.json.wake.pending[0].nextAt, nextAt);
      assert.equal(state.json.wake.metrics.byReason['send-failed'] ?? 0, 0);
      assert.equal(phase.host.calls.some((call) => call.input?.topic === 'wake-failed'), false);
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(dataDir);
          return parsed?.hostPrompt?.probeStep === 1 ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the persisted probe step');
      assert.equal(disk.hostPrompt.events.length, 0);
      assert.equal(disk.hostPrompt.lastLimitAt, observed);
      assert.equal(disk.hostPrompt.lastLimitUntil, nextAt);
      const notices = noticesIn(await readRoomMessages(dataDir, roomId));
      assert.equal(notices.filter((entry) => entry.text.startsWith('[唤醒额度排队]')).length, 1);
    });

    const capDir = await makeDataDir('host-429-backoff-cap');
    const capRoom = await seedRoom(capDir, 'host-429-backoff-cap');
    await writeConfig(capDir, { wake: { hostPromptLimit: 5, hostPromptWindowMs: 60_000 } });
    const capMessage = await appendAgentMessage(capDir, capRoom, {
      id: 'm_429_cap',
      text: 'backoff must cap at fifteen minutes',
    });
    const now = Date.now();
    await writeWakeState(capDir, {
      ...baseWakeState({
        budget: { windowStart: now, agent: 1, human: 0, force: 0, rooms: {} },
        pending: { ses_bbbb: [{ roomId: capRoom, id: capMessage.id, attempts: 0 }] },
      }),
      hostPrompt: { events: [], lastLimitAt: now - 120_000, lastLimitUntil: now - 60_000, probeStep: 5 },
    });
    await withPhase(capDir, async (phase) => {
      phase.host.state.rateLimitNextSend = 1;
      const skip = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.reason === 'host-limit'
      )), 6_000, 'the capped backoff receipt');
      const state = await phase.api('GET', '/state');
      const observed = state.json.wake.hostPrompt.observedLimitAt;
      const nextAt = state.json.wake.hostPrompt.nextAt;
      assert.equal(nextAt, skip.input.data.nextAt);
      assert.ok(nextAt - observed >= 899_000 && nextAt - observed <= 901_000, `probe backoff must cap at 15 min, got ${nextAt - observed}`);
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(capDir);
          return parsed?.hostPrompt?.probeStep === 6 ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the capped probe step');
      assert.equal(disk.hostPrompt.lastLimitUntil, nextAt);
      assert.equal(state.json.wake.pending[0].attempts, 0);
      assert.deepEqual(state.json.wake.agent, { used: 1, limit: 100 });
    });
  });

  await check('host prompt ledger survives service restart and reload keeps host-limit queued', async () => {
    const dataDir = await makeDataDir('host-limit-restart');
    const roomId = await seedRoom(dataDir, 'host-limit-restart');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 2, hostPromptWindowMs: 60_000 } });
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_restart_limit',
      text: 'still limited after a service restart',
    });
    const events = makeHostEvents(2, 10_000, 1_000);
    const expectedNextAt = events[0].at + 60_000 + 1_000;
    await writeWakeState(dataDir, {
      ...baseWakeState({
        budget: { windowStart: Date.now(), agent: 0, human: 0, force: 0, rooms: {} },
        pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
      }),
      hostPrompt: { events },
    });
    const first = await launch(dataDir);
    try {
      await waitFor(() => first.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.reason === 'host-limit'
      )), 6_000, 'the first host-limit receipt');
      await waitFor(async () => (await first.api('GET', '/state')).json.wake.pending[0]?.reason === 'host-limit', 4_000, 'the persisted pending reason');
      assert.equal(sends(first).length, 0);
      assert.equal(noticesIn(await readRoomMessages(dataDir, roomId)).filter((entry) => entry.text.startsWith('[唤醒额度排队]')).length, 1);
    } finally {
      await stopPhase(first);
    }
    const second = await launch(dataDir);
    try {
      const state = await waitFor(async () => {
        const answer = await second.api('GET', '/state');
        return answer.json.wake.pending[0]?.nextAt === expectedNextAt ? answer.json : null;
      }, 5_000, 'the restored host-limit timer');
      assert.equal(sends(second).length, 0, 'a restart must not probe the host ledger');
      assert.equal(state.wake.hostPrompt.used, 2);
      assert.equal(state.wake.hostPrompt.limit, 2);
      assert.equal(state.wake.hostPrompt.nextAt, expectedNextAt);
      assert.equal(state.wake.hostPrompt.limited, true);
      assert.equal(state.wake.pending[0].reason, 'host-limit');
      assert.equal(typeof state.wake.pending[0].queuedAt, 'number');
      assert.equal(state.wake.pending[0].attempts, 0);
      await sleep(700);
      assert.equal(sends(second).length, 0);
      assert.equal(
        noticesIn(await readRoomMessages(dataDir, roomId)).filter((entry) => entry.text.startsWith('[唤醒额度排队]')).length,
        1,
        'a restart must not repeat the host-limit notice',
      );
    } finally {
      await stopPhase(second);
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('a non-429 host error keeps the conservative ledger slot and uses existing five-attempt backoff', async () => {
    const dataDir = await makeDataDir('host-error-keep');
    const roomId = await seedRoom(dataDir, 'host-error-keep');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_error_keep',
      text: 'a hard error may still have booked a host slot',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { windowStart: Date.now(), agent: 1, human: 0, force: 0, rooms: {} },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));
    await withPhase(dataDir, async (phase) => {
      phase.host.state.failNextSend = 1;
      const failed = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-failed'
        && call.input?.data?.retrying === true
      )), 6_000, 'the retrying wake-failed event');
      assert.equal(failed.input.data.kind, 'agent');
      await waitFor(() => sends(phase)[1], 6_000, 'the retried send');
      const state = await waitFor(async () => {
        const answer = await phase.api('GET', '/state');
        return answer.json.wake.pending.length === 0 ? answer.json : null;
      }, 4_000, 'the cleared retry queue');
      assert.deepEqual(state.wake.agent, { used: 2, limit: 100 }, 'the failed attempt refunds the agent slot; the retry spends one');
      assert.equal(sends(phase).length, 2);
      assert.equal(state.wake.hostPrompt.used, 2);
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(dataDir);
          return parsed?.hostPrompt?.events?.length === 2 ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the conservative ledger events');
      assert.equal(disk.hostPrompt.events[0].outcome, 'uncertain');
      assert.equal(disk.hostPrompt.events[0].kind, 'agent');
      assert.equal(disk.hostPrompt.events[1].outcome, 'accepted');
      assert.equal(state.wake.metrics.byReason['send-failed'] >= 1, true);
      assert.equal(phase.host.calls.some((call) => call.input?.data?.reason === 'host-limit'), false);
    }, { OPENCHAMBER_AGENT_ROOMS_RETRY_MS: '20' });
  });

  await check('force and human retry keep their original kind after a hard error', async () => {
    const forceDir = await makeDataDir('retry-kind-force');
    const forceRoom = await seedRoom(forceDir, 'retry-kind-force');
    const forceMessage = await appendAgentMessage(forceDir, forceRoom, {
      id: 'm_kind_force',
      text: 'force kind survives the retry',
      wake: 'now',
    });
    await writeWakeState(forceDir, baseWakeState({
      budget: { windowStart: Date.now(), agent: 0, human: 0, force: 4, rooms: {} },
      pending: { ses_bbbb: [{ roomId: forceRoom, id: forceMessage.id, attempts: 0 }] },
    }));
    await withPhase(forceDir, async (phase) => {
      phase.host.state.failNextSend = 1;
      const failed = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-failed'
        && call.input?.data?.retrying === true
      )), 6_000, 'the force retry event');
      assert.equal(failed.input.data.kind, 'force');
      await waitFor(() => sends(phase)[1], 6_000, 'the force retry send');
      const cleared = await waitFor(async () => {
        const answer = await phase.api('GET', '/state');
        return answer.json.wake.pending.length === 0 ? answer.json : null;
      }, 4_000, 'the cleared force retry');
      assert.deepEqual(cleared.wake.force, { used: 5, limit: 10 });
      assert.deepEqual(cleared.wake.agent, { used: 0, limit: 100 });
      const wakes = phase.host.calls.filter((call) => call.method === 'panels.emit' && call.input?.topic === 'wake');
      assert.equal(wakes[wakes.length - 1]?.input?.data?.kind, 'force');
    }, { OPENCHAMBER_AGENT_ROOMS_RETRY_MS: '20' });

    const humanDir = await makeDataDir('retry-kind-human');
    const humanRoom = await seedRoom(humanDir, 'retry-kind-human');
    const humanMessage = await appendUserMessage(humanDir, humanRoom, {
      id: 'm_kind_human',
      text: 'human kind survives the retry',
    });
    await writeWakeState(humanDir, baseWakeState({
      budget: { windowStart: Date.now(), agent: 0, human: 2, force: 0, rooms: {} },
      pending: { ses_bbbb: [{ roomId: humanRoom, id: humanMessage.id, attempts: 0 }] },
    }));
    await withPhase(humanDir, async (phase) => {
      phase.host.state.failNextSend = 1;
      const failed = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-failed'
        && call.input?.data?.retrying === true
      )), 6_000, 'the human retry event');
      assert.equal(failed.input.data.kind, 'human');
      await waitFor(() => sends(phase)[1], 6_000, 'the human retry send');
      const cleared = await waitFor(async () => {
        const answer = await phase.api('GET', '/state');
        return answer.json.wake.pending.length === 0 ? answer.json : null;
      }, 4_000, 'the cleared human retry');
      assert.deepEqual(cleared.wake.human, { used: 3, limit: 10 });
      assert.deepEqual(cleared.wake.agent, { used: 0, limit: 100 });
      const wakes = phase.host.calls.filter((call) => call.method === 'panels.emit' && call.input?.topic === 'wake');
      assert.equal(wakes[wakes.length - 1]?.input?.data?.kind, 'human');
    }, { OPENCHAMBER_AGENT_ROOMS_RETRY_MS: '20' });
  });

  await check('NOT_GRANTED and DISABLED drop the ledger reservation while other non-429 errors keep it conservatively', async () => {
    const runDropping = async (name, code) => {
      const dataDir = await makeDataDir(`drop-${name}`);
      const roomId = await seedRoom(dataDir, `drop-${name}`);
      const message = await appendAgentMessage(dataDir, roomId, {
        id: `m_drop_${name}`,
        text: `the host rejects with ${code}`,
      });
      await writeWakeState(dataDir, baseWakeState({
        budget: { windowStart: Date.now(), agent: 0, human: 0, force: 0, rooms: {} },
        pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
      }));
      await withPhase(dataDir, async (phase) => {
        phase.host.state.sendFailures.push({ status: 403, code, message: `rejected with ${code}` });
        await waitFor(() => sends(phase)[0], 6_000, `the ${code} attempt`);
        await waitFor(() => sends(phase)[1], 6_000, `the ${code} retry`);
        const state = await waitFor(async () => {
          const answer = await phase.api('GET', '/state');
          return answer.json.wake.pending.length === 0 ? answer.json : null;
        }, 4_000, `the cleared ${code} retry`);
        assert.deepEqual(state.wake.agent, { used: 1, limit: 100 });
        assert.equal(state.wake.hostPrompt.used, 1, `${code} must not leave a ledger slot`);
        const disk = await waitFor(async () => {
          try {
            const parsed = await readWakeState(dataDir);
            return parsed?.hostPrompt?.events?.length === 1 ? parsed : null;
          } catch {
            return null;
          }
        }, 3_000, `the ${code} ledger`);
        assert.equal(disk.hostPrompt.events[0].outcome, 'accepted');
        assert.equal(disk.hostPrompt.events[0].kind, 'agent');
      }, { OPENCHAMBER_AGENT_ROOMS_RETRY_MS: '20' });
    };
    await runDropping('not-granted', 'NOT_GRANTED');
    await runDropping('disabled', 'DISABLED');
  });

  await check('system event batches keep force priority on host-limit and interpolate the configured limit without @ literals', async () => {
    const dataDir = await makeDataDir('host-limit-system');
    const roomId = await seedRoom(dataDir, 'host-limit-system');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 30, hostPromptWindowMs: 60_000 } });
    const event = { id: 'ticket:t_hostlim:v1:assigned', label: 'Ticket 指派', target: 'backend' };
    const message = await appendSystemWakeMessage(dataDir, roomId, {
      id: 'm_sys_hostlimit',
      text: 'Ticket #1 "Host limit" (t_hostlim) is assigned to @backend.',
      event,
      mentions: ['backend'],
      wake: 'now',
      silent: false,
    });
    const events = makeHostEvents(30, 50_000, 1_000);
    const expectedNextAt = events[0].at + 60_000 + 1_000;
    await writeWakeState(dataDir, {
      ...baseWakeState({
        budget: { windowStart: Date.now(), agent: 0, human: 0, force: 5, rooms: {} },
        pending: {
          ses_bbbb: [{ roomId, id: message.id, attempts: 0, eventId: event.id, event: event.label }],
        },
        notices: {},
      }),
      hostPrompt: { events },
    });
    await withPhase(dataDir, async (phase) => {
      const skip = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.reason === 'host-limit'
      )), 6_000, 'the system host-limit receipt');
      assert.equal(skip.input.data.kind, 'force');
      assert.equal(skip.input.data.nextAt, expectedNextAt);
      assert.deepEqual(skip.input.data.hostPrompt, { used: 30, limit: 30 });
      assert.equal(sends(phase).length, 0);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.force, { used: 5, limit: 10 }, 'a host-limit queue must not spend force');
      assert.equal(state.json.wake.pending.length, 1);
      assert.equal(state.json.wake.pending[0].reason, 'host-limit');
      assert.equal(state.json.wake.pending[0].system, true);
      assert.equal(state.json.wake.pending[0].eventId, event.id);
      assert.equal(state.json.wake.pending[0].nextAt, expectedNextAt);
      const notices = noticesIn(await readRoomMessages(dataDir, roomId));
      assert.equal(notices.length, 1);
      const notice = notices[0];
      assert.match(notice.text, /^\[系统优先唤醒排队\] Ticket 指派 → backend（事件 ticket:t_hostlim:v1:assigned）待送达：唤醒额度 30\/30 已满，最早 \d{2}:\d{2} 自动重试。这不是已送达。$/);
      assert.ok(!notice.text.includes('@'), `system host-limit notice must not contain @: ${notice.text}`);
      assert.ok(!notice.text.includes('force 池'), notice.text);
      assert.ok(!notice.text.includes('Wake now'), notice.text);
      assert.ok(!notice.text.includes('agent') && !notice.text.includes('human'), notice.text);
      for (const banned of ['宿主拒绝', '重试 5 次', '唤醒失败', '房间头部', '可立即唤醒', '可立即发送']) {
        assert.ok(!notice.text.includes(banned), `system host-limit notice has banned "${banned}": ${notice.text}`);
      }
      assert.equal(notice.silent, true);
      assert.equal(notice.notice, true);
      assert.deepEqual(notice.mentions, []);
    });
  });

  await check('unconfirmed holds keep their host slot while refunding the room and agent pools', async () => {
    const dataDir = await makeDataDir('host-unconfirmed');
    const roomId = await seedRoom(dataDir, 'host-unconfirmed');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_unconfirmed_host',
      text: 'accepted but idle keeps the host ledger slot',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { windowStart: Date.now(), agent: 1, human: 0, force: 0, rooms: {} },
      pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0 }] },
    }));
    const phase = await launch(dataDir);
    let keep = false;
    try {
      phase.host.state.stallSends = 99;
      await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-unconfirmed'
      )), 10_000, 'the unconfirmed receipt');
      await sleep(400);
      assert.equal(sends(phase).length, 1);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 1, limit: 100 }, 'an unconfirmed send refunds the agent pool');
      assert.deepEqual(state.json.wake.agentRooms, { limit: 40, used: {} }, 'an unconfirmed send refunds the room pool');
      assert.equal(state.json.wake.pending[0].held, true);
      assert.equal(state.json.wake.hostPrompt.used, 1, 'the accepted host slot stays in the ledger');
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(dataDir);
          return parsed?.hostPrompt?.events?.length === 1 ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the accepted host ledger event');
      assert.equal(disk.hostPrompt.events[0].outcome, 'accepted');
      assert.equal(disk.hostPrompt.events[0].kind, 'agent');

      phase.host.state.stallSends = 0;
      const manual = await phase.api('POST', `/rooms/${roomId}/wake`, {
        body: { sessionId: 'ses_bbbb' },
      });
      assert.equal(manual.status, 200, manual.text);
      assert.equal(manual.json?.delivered, 1, manual.text);
      const after = await phase.api('GET', '/state');
      assert.deepEqual(after.json.wake.pending, []);
      assert.equal(after.json.wake.hostPrompt.used, 2, 'Wake now is a second accepted host send');
      assert.deepEqual(after.json.wake.force, { used: 1, limit: 10 });
    } catch (error) {
      keep = true;
      throw error;
    } finally {
      await stopPhase(phase);
      if (!keep) await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('quota snapshot reports host and pool usage, nextAt, and strips session identifiers', async () => {
    const dataDir = await makeDataDir('quota-snapshot');
    const roomId = await seedRoom(dataDir, 'quota-snapshot');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 5, hostPromptWindowMs: 60_000 } });
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_quota_secret',
      text: 'SECRET_MESSAGE_BODY_NEVER_IN_SNAPSHOT',
    });
    const events = makeHostEvents(5, 50_000, 1_000);
    const expectedNextAt = events[0].at + 60_000 + 1_000;
    await writeWakeState(dataDir, {
      ...baseWakeState({
        budget: { windowStart: Date.now(), agent: 80, human: 8, force: 4, rooms: { [roomId]: 10 } },
        pending: { ses_bbbb: [{ roomId, id: message.id, attempts: 0, reason: 'host-limit' }] },
      }),
      hostPrompt: { events },
    });
    await withPhase(dataDir, async (phase) => {
      const state = await waitFor(async () => {
        const answer = await phase.api('GET', '/state');
        return answer.json.wake.quota?.hostPrompt?.limited ? answer.json : null;
      }, 6_000, 'the limited quota snapshot');
      const quota = state.wake.quota;
      assert.ok(Number.isFinite(quota.asOf), 'asOf must be a timestamp');
      assert.equal(quota.warnPercent, 80);
      assert.deepEqual(quota.hostPrompt, {
        used: 5,
        limit: 5,
        windowMs: 60_000,
        remaining: 0,
        nextAt: expectedNextAt,
        resetAt: events[4].at + 60_000,
        limited: true,
        observedLimitAt: null,
      });
      assert.deepEqual(quota.pools, {
        agent: { used: 80, limit: 100, remaining: 20, percent: 80, full: false },
        human: { used: 8, limit: 10, remaining: 2, percent: 80, full: false },
        force: { used: 4, limit: 10, remaining: 6, percent: 40, full: false },
        total: { used: 92, limit: 120 },
      });
      assert.deepEqual(quota.rooms[roomId], {
        roomId,
        agent: { used: 10, limit: 40, remaining: 30, percent: 25, full: false },
        queued: { mentions: 1, nextAt: expectedNextAt, reasons: ['host-limit'] },
        level: 'host-limit',
      });
      assert.equal(quota.overallLevel, 'host-limit');
      assert.deepEqual(quota.queued, { mentions: 1, nextAt: expectedNextAt, hostLimited: true });
      assert.deepEqual(quota.guidance, {
        level: 'limited',
        text: '紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；房间保留工单/文档记录。',
      });
      const raw = JSON.stringify(quota);
      assert.equal(raw.includes('ses_'), false, `snapshot leaked session id: ${raw}`);
      assert.equal(raw.includes(message.id), false, `snapshot leaked message id: ${raw}`);
      assert.equal(raw.includes('SECRET_MESSAGE_BODY'), false, `snapshot leaked message text: ${raw}`);
      assert.equal(raw.includes('quota-snapshot'), false, `snapshot leaked room name: ${raw}`);
      assert.equal(raw.includes('test-token'), false, `snapshot leaked token: ${raw}`);
      assert.equal(raw.includes('@'), false, `snapshot must not contain @ literals: ${raw}`);
      assert.equal(sends(phase).length, 0, 'host-limit preflight must not call the host');
      const disk = await waitFor(async () => {
        try {
          const parsed = await readWakeState(dataDir);
          return parsed?.quota?.hostPrompt?.limit === 5 ? parsed : null;
        } catch {
          return null;
        }
      }, 3_000, 'the persisted quota snapshot');
      assert.equal(disk.quota.hostPrompt.used, 5);
      assert.equal(disk.quota.rooms?.[roomId]?.queued?.mentions, 1);
      const sessionCallsBefore = phase.host.calls.filter((call) => call.method?.startsWith('sessions.')).length;
      const read = await phase.api('GET', '/quota');
      assert.equal(read.status, 200, read.text);
      assert.equal(read.json?.hostPrompt?.limit, 5);
      assert.equal(read.json?.overallLevel, 'host-limit');
      assert.equal(JSON.stringify(read.json).includes('ses_'), false);
      assert.equal(sends(phase).length, 0);
      assert.equal(
        phase.host.calls.filter((call) => call.method?.startsWith('sessions.')).length,
        sessionCallsBefore,
        'GET /quota must not call the host',
      );
    });
  });

  await check('normal quota tail keeps one count line while warn and limited add guidance and earliest retry', async () => {
    const normalDir = await makeDataDir('quota-tail-normal');
    const normalRoom = await seedRoom(normalDir, 'quota-tail-normal');
    await writeConfig(normalDir, { wake: { hostPromptLimit: 30 } });
    const normalMessage = await appendAgentMessage(normalDir, normalRoom, {
      id: 'm_tail_normal',
      text: 'normal wake quota tail',
    });
    await writeWakeState(normalDir, baseWakeState({
      pending: { ses_bbbb: [{ roomId: normalRoom, id: normalMessage.id, attempts: 0 }] },
    }));
    await withPhase(normalDir, async (phase) => {
      const send = await waitFor(() => sends(phase)[0], 6_000, 'the normal quota tail wake');
      const prompt = String(send.input?.prompt);
      const index = prompt.lastIndexOf('\n\n唤醒额度：');
      assert.ok(index >= 0, `missing quota tail: ${prompt}`);
      const tail = prompt.slice(index + 2).split('\n');
      assert.deepEqual(tail, ['唤醒额度：宿主 1/30 · agent 1/100 · human 0/10 · force 0/10 · 本房 1/40；排队 0。']);
      assert.equal(tail.join('\n').includes('私聊'), false, 'normal tail must omit direct-chat guidance');
      assert.equal(tail.join('\n').includes('@'), false, `quota tail must not contain @: ${tail.join('\n')}`);
      assert.equal(tail.join('\n').includes('ses_'), false, `quota tail must not contain session ids: ${tail.join('\n')}`);
      const state = await waitFor(async () => {
        const answer = await phase.api('GET', '/state');
        return answer.json.wake.pending.length === 0 ? answer.json : null;
      }, 5_000, 'the cleared normal quota wake');
      assert.equal(state.wake.quota.overallLevel, 'ok');
      assert.equal(state.wake.quota.guidance.level, 'normal');
      assert.equal(state.wake.quota.guidance.text, null);
      assert.equal(state.wake.quota.hostPrompt.limit, 30);
      assert.equal(state.wake.quota.hostPrompt.used, 1);
      assert.equal(state.wake.quota.queued.mentions, 0);
    });

    const warnDir = await makeDataDir('quota-tail-warn');
    const warnRoom = await seedRoom(warnDir, 'quota-tail-warn');
    await writeConfig(warnDir, { wake: { hostPromptLimit: 30 } });
    const warnMessage = await appendAgentMessage(warnDir, warnRoom, {
      id: 'm_tail_warn',
      text: 'warning wake quota tail',
    });
    await writeWakeState(warnDir, baseWakeState({
      budget: { windowStart: Date.now(), agent: 80, human: 0, force: 0, rooms: {} },
      pending: { ses_bbbb: [{ roomId: warnRoom, id: warnMessage.id, attempts: 0 }] },
    }));
    await withPhase(warnDir, async (phase) => {
      const send = await waitFor(() => sends(phase)[0], 6_000, 'the warning quota tail wake');
      const prompt = String(send.input?.prompt);
      const index = prompt.lastIndexOf('\n\n唤醒额度：');
      assert.ok(index >= 0, `missing warning quota tail: ${prompt}`);
      const tail = prompt.slice(index + 2).split('\n');
      assert.equal(tail.length, 2);
      assert.equal(tail[0], '唤醒额度：宿主 1/30 · agent 81/100 · human 0/10 · force 0/10 · 本房 1/40；排队 0。');
      assert.equal(tail[1], '紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；房间保留工单/文档记录。');
      assert.equal(tail[0].includes('最早'), false, 'a near-limit tail must not pretend the host window is limited');
      const state = await waitFor(async () => {
        const answer = await phase.api('GET', '/state');
        return answer.json.wake.pending.length === 0 ? answer.json : null;
      }, 5_000, 'the cleared warning quota wake');
      assert.equal(state.wake.quota.overallLevel, 'warn');
      assert.equal(state.wake.quota.guidance.level, 'near-limit');
      assert.ok(state.wake.quota.guidance.text?.includes('直接私聊对方负责人'));
    });
  });

  await check('composeWake truncates the body before appending a limited quota tail without shrinking it', async () => {
    const dataDir = await makeDataDir('quota-tail-trunc');
    const roomId = await seedRoom(dataDir, 'quota-tail-trunc');
    const secondRoom = 'r_quota_trunc2';
    const thirdRoom = 'r_quota_trunc3';
    await addRoom(dataDir, secondRoom, 'quota-tail-trunc-2');
    await addRoom(dataDir, thirdRoom, 'quota-tail-trunc-3');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 1, hostPromptWindowMs: 60_000 } });
    const refs = [];
    for (const room of [roomId, secondRoom, thirdRoom]) {
      for (let index = 0; index < 5; index += 1) {
        const message = await appendAgentMessage(dataDir, room, {
          id: `m_trunc_${room}_${index}`,
          text: `${room}-${index} ${'x'.repeat(1200)}`,
        });
        refs.push({ roomId: room, id: message.id, attempts: 0 });
      }
    }
    await writeWakeState(dataDir, baseWakeState({
      pending: { ses_bbbb: refs },
    }));
    await withPhase(dataDir, async (phase) => {
      const send = await waitFor(() => sends(phase)[0], 8_000, 'the truncated quota tail wake');
      const prompt = String(send.input?.prompt);
      const index = prompt.lastIndexOf('\n\n唤醒额度：');
      assert.ok(index >= 0, `missing quota tail: ${prompt}`);
      assert.equal(prompt.length, 8_000, 'a truncated prompt fills the 8000 character budget exactly');
      assert.ok(
        index > 0 && index < 8_000,
        `the body must be cut so the protected tail fits inside 8000 characters (index=${index})`,
      );
      const tail = prompt.slice(index + 2).split('\n');
      assert.equal(tail.length, 2);
      assert.match(
        tail[0],
        /^唤醒额度：宿主 1\/1（最早 \d{2}:\d{2} 自动重试） · agent 1\/100 · human 0\/10 · force 0\/10 · 本房 1\/40；排队 0。$/,
      );
      assert.equal(tail[1], '紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；房间保留工单/文档记录。');
      assert.equal(tail.join('\n').includes('@'), false, `quota tail must not contain @: ${tail.join('\n')}`);
      assert.equal(tail.join('\n').includes('ses_'), false, `quota tail must not contain session ids: ${tail.join('\n')}`);
      const state = await waitFor(async () => {
        const answer = await phase.api('GET', '/state');
        return answer.json.wake.pending.length === 0 ? answer.json : null;
      }, 5_000, 'the cleared truncated quota wake');
      assert.equal(state.wake.quota.overallLevel, 'host-limit');
      assert.equal(state.wake.quota.hostPrompt.limit, 1);
      assert.equal(state.wake.quota.hostPrompt.limited, true);
      const scoped = await phase.api('GET', `/quota?room=${encodeURIComponent(roomId)}`);
      assert.equal(scoped.status, 200, scoped.text);
      assert.deepEqual(Object.keys(scoped.json?.rooms ?? {}), [roomId]);
      const raw = JSON.stringify(scoped.json);
      assert.equal(raw.includes(secondRoom) || raw.includes(thirdRoom), false, `scoped quota leaked another room id: ${raw}`);
      assert.equal(raw.includes('quota-tail-trunc-2') || raw.includes('quota-tail-trunc-3'), false, `scoped quota leaked another room name: ${raw}`);
    });
  });

  await check('quota threshold notices are silent, interpolate hostPromptLimit, reach only led rooms, and post once per episode', async () => {
    const dataDir = await makeDataDir('quota-notice-warn');
    const roomA = await seedRoom(dataDir, 'quota-notice-warn');
    const roomB = 'r_quota_notice_b';
    const roomC = 'r_quota_notice_c';
    await addRoom(dataDir, roomB, 'quota-notice-b');
    await addRoom(dataDir, roomC, 'quota-notice-c');
    await setRoomLead(dataDir, roomA, 'ses_aaaa');
    await setRoomLead(dataDir, roomB, 'ses_bbbb');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 30, hostPromptWindowMs: 60_000 } });
    const now = Date.now();
    const events = Array.from({ length: 24 }, (_, index) => ({
      at: now - 30_000 + index * 500,
      kind: 'agent',
      outcome: 'accepted',
    }));
    await writeWakeState(dataDir, {
      ...baseWakeState({ budget: { windowStart: now, agent: 0, human: 0, force: 0, rooms: {} } }),
      hostPrompt: { events },
    });
    await withPhase(dataDir, async (phase) => {
      const noticeFor = (roomId) => waitFor(async () => (
        (await readRoomMessages(dataDir, roomId)).find((message) => (
          message.notice === true && String(message.text).startsWith('[额度预警]')
        )) ?? null
      ), 6_000, `the quota warning in ${roomId}`);
      const [noticeA, noticeB] = await Promise.all([noticeFor(roomA), noticeFor(roomB)]);
      for (const notice of [noticeA, noticeB]) {
        assert.equal(notice.author.kind, 'system');
        assert.equal(notice.author.handle, 'rooms');
        assert.equal(notice.silent, true);
        assert.equal(notice.notice, true);
        assert.deepEqual(notice.mentions, []);
        assert.match(notice.text, /^\[额度预警\] 唤醒额度接近上限：宿主 24\/30（80%）；最早 \d{2}:\d{2} 开始释放。/);
        assert.ok(notice.text.includes('紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；请在房间保留工单/文档记录。'));
        assert.equal(notice.text.includes('@'), false, `silent notice must not contain @: ${notice.text}`);
        assert.equal(/房间头部|可立即唤醒|可立即发送|宿主拒绝|重试 5 次|唤醒失败（已重试 5 次）|session\.list|session\.send/.test(notice.text), false, notice.text);
        assert.equal(notice.text.includes('60'), false, 'configured hostPromptLimit=30 must not render 60');
      }
      await sleep(1_500);
      const noticesA = noticesIn(await readRoomMessages(dataDir, roomA)).filter((entry) => entry.text.startsWith('[额度预警]'));
      const noticesB = noticesIn(await readRoomMessages(dataDir, roomB)).filter((entry) => entry.text.startsWith('[额度预警]'));
      const noticesC = noticesIn(await readRoomMessages(dataDir, roomC));
      assert.equal(noticesA.length, 1, 'warn must post once per scope per episode');
      assert.equal(noticesB.length, 1);
      assert.equal(noticesC.length, 0, 'rooms without a lead must not receive quota notices');
      assert.equal(sends(phase).length, 0, 'quota notices must not wake anyone');
      assert.equal(phase.host.calls.filter((call) => call.method?.startsWith('sessions.')).length, 0);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 100 });
      assert.deepEqual(state.json.wake.force, { used: 0, limit: 10 });
      assert.equal(state.json.wake.quotaNotices?.host?.warn80, true);
      assert.equal(state.json.wake.quotaNotices?.host?.full, false);
      assert.equal(state.json.wake.quotaNotices?.host?.recovered, false);
      const disk = await waitFor(async () => {
        const parsed = await readWakeState(dataDir);
        return parsed.quotaNotices?.host?.warn80 === true ? parsed : null;
      }, 3_000, 'the persisted host quota notice state');
      assert.ok(Number.isFinite(disk.quotaNotices.host.at));
      assert.equal(disk.quotaNotices.host.episode.length > 0, true);
    });
  });

  await check('0.4.0 off-mode quota notice uses the user-only copy and is not a wake', async () => {
    const dataDir = await makeDataDir('quota-notice-off-copy');
    const roomId = await seedRoom(dataDir, 'quota-notice-off-copy');
    await setRoomLead(dataDir, roomId, 'ses_aaaa');
    await writeConfig(dataDir, { wake: { hostPromptLimit: 60, hostPromptWindowMs: 3_600_000 } });
    const now = Date.now();
    await writeWakeState(dataDir, {
      ...baseWakeState({ budget: { windowStart: now, agent: 0, human: 0, force: 0, rooms: {} } }),
      hostPrompt: { events: Array.from({ length: 48 }, (_, index) => ({
        at: now - 30_000 + index * 500,
        kind: 'human',
        outcome: 'accepted',
      })) },
    });
    await withPhase(dataDir, async (phase) => {
      const notice = await waitFor(async () => (
        (await readRoomMessages(dataDir, roomId)).find((message) => (
          message.notice === true && String(message.text).startsWith('[额度预警] 用户唤醒额度接近上限：')
        )) ?? null
      ), 6_000, 'the 0.4.0 user-only quota warning notice');
      assert.match(notice.text, /^\[额度预警\] 用户唤醒额度接近上限：用户唤醒额度（宿主 60\/h） 48\/60（80%）；宿主额度留给用户，agent 协作请走私聊；最早 \d{2}:\d{2} 开始释放。宿主额度留给用户，agent 协作请走私聊。$/);
      assert.equal(notice.author.kind, 'system');
      assert.equal(notice.notice, true);
      assert.equal(notice.silent, true);
      assert.deepEqual(notice.mentions, []);
      assert.equal(sends(phase).length, 0, 'quota notices must not call sessions.send');
      console.log(`SERVICE_NOTICE_SAMPLE_JSON ${JSON.stringify(notice.text)}`);
    }, { WAKE_AGENT_MODE: 'off' });
  });

  await check('quota full notice marks not-delivered only with queued mentions and recovery honors hysteresis and restart dedupe', async () => {
    const fullDir = await makeDataDir('quota-notice-full');
    const fullRoomA = await seedRoom(fullDir, 'quota-notice-full');
    const fullRoomB = 'r_quota_full_b';
    await addRoom(fullDir, fullRoomB, 'quota-notice-full-b');
    await setRoomLead(fullDir, fullRoomA, 'ses_aaaa');
    await setRoomLead(fullDir, fullRoomB, 'ses_bbbb');
    await writeConfig(fullDir, { wake: { hostPromptLimit: 30, hostPromptWindowMs: 60_000 } });
    const now = Date.now();
    const fullEvents = Array.from({ length: 30 }, (_, index) => ({
      at: now - 25_000 + index * 500,
      kind: 'agent',
      outcome: 'accepted',
    }));
    const pendingMessage = await appendAgentMessage(fullDir, fullRoomA, {
      id: 'm_quota_full_pending',
      text: 'queued mention for the full quota notice',
    });
    await writeWakeState(fullDir, {
      ...baseWakeState({
        budget: { windowStart: now, agent: 0, human: 0, force: 0, rooms: {} },
        pending: { ses_bbbb: [{ roomId: fullRoomA, id: pendingMessage.id, attempts: 0, reason: 'host-limit' }] },
      }),
      hostPrompt: { events: fullEvents },
    });
    await withPhase(fullDir, async (phase) => {
      const fullNotice = (roomId) => waitFor(async () => (
        (await readRoomMessages(fullDir, roomId)).find((message) => (
          message.notice === true && String(message.text).startsWith('[额度预警] 唤醒额度已满：')
        )) ?? null
      ), 6_000, `the quota full notice in ${roomId}`);
      const [noticeA, noticeB] = await Promise.all([fullNotice(fullRoomA), fullNotice(fullRoomB)]);
      assert.match(noticeA.text, /^\[额度预警\] 唤醒额度已满：宿主 30\/30（100%）；最早 \d{2}:\d{2} 自动重试。这不是已送达。紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；请在房间保留工单\/文档记录。$/);
      assert.equal(noticeB.text.includes('这不是已送达'), false, 'no queued mention means no not-delivered sentence');
      assert.match(noticeB.text, /^\[额度预警\] 唤醒额度已满：宿主 30\/30（100%）；最早 \d{2}:\d{2} 自动重试。紧急事项/);
      for (const notice of [noticeA, noticeB]) {
        assert.deepEqual(notice.mentions, []);
        assert.equal(notice.silent, true);
        assert.equal(notice.author.kind, 'system');
        assert.equal(notice.author.handle, 'rooms');
        assert.equal(notice.text.includes('@'), false, notice.text);
      }
      assert.equal(sends(phase).length, 0, 'full host window must not send a prompt for quota notices');
      const state = await phase.api('GET', '/state');
      assert.equal(state.json.wake.quotaNotices?.host?.full, true);
      assert.equal(state.json.wake.quotaNotices?.host?.warn80, true);
    });

    const recoveryDir = await makeDataDir('quota-notice-recovery');
    const recoveryRoom = await seedRoom(recoveryDir, 'quota-notice-recovery');
    await setRoomLead(recoveryDir, recoveryRoom, 'ses_aaaa');
    const oldWindow = Date.now() - 3_600_000 - 5_000;
    await writeWakeState(recoveryDir, {
      ...baseWakeState({ budget: { windowStart: oldWindow, agent: 90, human: 0, force: 0, rooms: {} } }),
      quotaNotices: {
        [`pool|agent|${oldWindow}`]: {
          episode: String(oldWindow),
          warn80: true,
          full: true,
          recovered: false,
          at: Date.now() - 120_000,
        },
      },
    });
    const first = await launch(recoveryDir);
    try {
      const recovery = await waitFor(async () => (
        (await readRoomMessages(recoveryDir, recoveryRoom)).find((message) => (
          message.notice === true && String(message.text).startsWith('[额度恢复]')
        )) ?? null
      ), 6_000, 'the quota recovery notice');
      assert.equal(recovery.text, '[额度恢复] 全局 agent 已回落到预警线以下（当前 0/100）。');
      assert.deepEqual(recovery.mentions, []);
      assert.equal(recovery.silent, true);
      assert.equal(recovery.notice, true);
      assert.equal(recovery.author.kind, 'system');
      assert.equal(recovery.author.handle, 'rooms');
      assert.equal(sends(first).length, 0);
      const disk = await waitFor(async () => {
        const parsed = await readWakeState(recoveryDir);
        return parsed.quotaNotices?.[`pool|agent|${oldWindow}`]?.recovered === true ? parsed : null;
      }, 3_000, 'the recovery notice persisted state');
      assert.equal(disk.quotaNotices[`pool|agent|${oldWindow}`].warn80, true);
      assert.equal(disk.quotaNotices[`pool|agent|${oldWindow}`].full, true);
      await sleep(1_500);
      const after = noticesIn(await readRoomMessages(recoveryDir, recoveryRoom)).filter((entry) => entry.text.startsWith('[额度恢复]'));
      assert.equal(after.length, 1, 'recovery must post once and stay deduplicated');
    } finally {
      await stopPhase(first);
    }
    const second = await launch(recoveryDir);
    try {
      await sleep(2_000);
      const notices = noticesIn(await readRoomMessages(recoveryDir, recoveryRoom)).filter((entry) => entry.text.startsWith('[额度恢复]'));
      assert.equal(notices.length, 1, 'restart must not repeat the recovery notice');
      assert.equal(sends(second).length, 0);
    } finally {
      await stopPhase(second);
    }

    // 5% hysteresis: 80% warn, but 78% is not below 75% so no recovery yet.
    const holdDir = await makeDataDir('quota-notice-hysteresis');
    const holdRoom = await seedRoom(holdDir, 'quota-notice-hysteresis');
    await setRoomLead(holdDir, holdRoom, 'ses_aaaa');
    const holdWindow = Date.now();
    await writeWakeState(holdDir, {
      ...baseWakeState({ budget: { windowStart: holdWindow, agent: 78, human: 0, force: 0, rooms: {} } }),
      quotaNotices: {
        [`pool|agent|${holdWindow}`]: {
          episode: String(holdWindow),
          warn80: true,
          full: false,
          recovered: false,
          at: holdWindow - 120_000,
        },
      },
    });
    await withPhase(holdDir, async (phase) => {
      await sleep(2_200);
      const notices = noticesIn(await readRoomMessages(holdDir, holdRoom));
      assert.equal(notices.length, 0, '78% is above the 75% recovery line and must not send');
      const state = await phase.api('GET', '/state');
      assert.equal(state.json.wake.quotaNotices?.[`pool|agent|${holdWindow}`]?.recovered, false);
      assert.equal(sends(phase).length, 0);
    });
  });

  await check('quota notice min gap holds a new episode, room scope stays in its own room, and roomLimit=0 is skipped', async () => {
    const gapDir = await makeDataDir('quota-notice-gap');
    const gapRoom = await seedRoom(gapDir, 'quota-notice-gap');
    await setRoomLead(gapDir, gapRoom, 'ses_aaaa');
    const gapWindow = Date.now();
    await writeWakeState(gapDir, {
      ...baseWakeState({ budget: { windowStart: gapWindow, agent: 80, human: 0, force: 0, rooms: {} } }),
      quotaNotices: {
        'pool|agent|previous': {
          episode: 'previous',
          warn80: true,
          full: true,
          recovered: true,
          at: Date.now() - 30_000,
        },
      },
    });
    await withPhase(gapDir, async (phase) => {
      await sleep(2_200);
      assert.equal(noticesIn(await readRoomMessages(gapDir, gapRoom)).length, 0, 'a new episode within 60s must be held');
      assert.equal(sends(phase).length, 0);
    });

    const gapOldDir = await makeDataDir('quota-notice-gap-old');
    const gapOldRoom = await seedRoom(gapOldDir, 'quota-notice-gap-old');
    await setRoomLead(gapOldDir, gapOldRoom, 'ses_aaaa');
    await writeWakeState(gapOldDir, {
      ...baseWakeState({ budget: { windowStart: Date.now(), agent: 80, human: 0, force: 0, rooms: {} } }),
      quotaNotices: {
        'pool|agent|previous': {
          episode: 'previous',
          warn80: true,
          full: true,
          recovered: true,
          at: Date.now() - 61_000,
        },
      },
    });
    await withPhase(gapOldDir, async (phase) => {
      const notice = await waitFor(async () => (
        (await readRoomMessages(gapOldDir, gapOldRoom)).find((message) => (
          message.notice === true && String(message.text).startsWith('[额度预警]')
        )) ?? null
      ), 6_000, 'the warning after the 60s gap');
      assert.match(notice.text, /^\[额度预警\] 唤醒额度接近上限：全局 agent 80\/100；/);
      assert.equal(notice.text.includes('@'), false);
      assert.equal(notice.text.includes('60'), false, 'hostPromptLimit=30 must be interpolated if host scope is named');
    });

    const roomDir = await makeDataDir('quota-notice-room');
    const roomA = await seedRoom(roomDir, 'quota-notice-room');
    const roomB = 'r_quota_notice_room_b';
    await addRoom(roomDir, roomB, 'quota-notice-room-b');
    await setRoomLead(roomDir, roomA, 'ses_aaaa');
    await setRoomLead(roomDir, roomB, 'ses_bbbb');
    const roomWindow = Date.now();
    await writeWakeState(roomDir, {
      ...baseWakeState({
        budget: { windowStart: roomWindow, agent: 0, human: 0, force: 0, rooms: { [roomA]: 32, [roomB]: 10 } },
      }),
    });
    await withPhase(roomDir, async (phase) => {
      const notice = await waitFor(async () => (
        (await readRoomMessages(roomDir, roomA)).find((message) => (
          message.notice === true && String(message.text).startsWith('[额度预警]')
        )) ?? null
      ), 6_000, 'the per-room quota warning');
      assert.match(notice.text, /^\[额度预警\] 唤醒额度接近上限：本房 agent 32\/40；/);
      assert.equal(notice.text.includes(roomB), false, 'room notice must not leak another room id');
      assert.equal(notice.text.includes('quota-notice-room-b'), false, 'room notice must not leak another room name');
      assert.equal(notice.text.includes('10/40'), false, 'room notice must not leak another room usage');
      assert.equal(notice.text.includes('@'), false);
      assert.deepEqual(notice.mentions, []);
      assert.equal(notice.silent, true);
      assert.equal(notice.notice, true);
      await sleep(1_500);
      assert.equal(noticesIn(await readRoomMessages(roomDir, roomB)).length, 0, 'room-level notice must stay in its own room');
      assert.equal(sends(phase).length, 0);
      const disk = await readWakeState(roomDir);
      assert.equal(disk.quotaNotices?.[`room|${roomA}|agent|${roomWindow}`]?.warn80, true);
      assert.equal(disk.quotaNotices?.[`room|${roomB}|agent|${roomWindow}`], undefined);
    });

    const unlimitedDir = await makeDataDir('quota-notice-unlimited');
    const unlimitedRoom = await seedRoom(unlimitedDir, 'quota-notice-unlimited');
    await setRoomLead(unlimitedDir, unlimitedRoom, 'ses_aaaa');
    await writeConfig(unlimitedDir, { wake: { roomLimit: 0 } });
    await writeWakeState(unlimitedDir, baseWakeState({
      budget: { windowStart: Date.now(), agent: 0, human: 0, force: 0, rooms: { [unlimitedRoom]: 50 } },
    }));
    await withPhase(unlimitedDir, async (phase) => {
      await sleep(2_200);
      assert.equal(noticesIn(await readRoomMessages(unlimitedDir, unlimitedRoom)).length, 0, 'roomLimit=0 must skip room scopes');
      const state = await phase.api('GET', '/state');
      assert.equal(state.json.wake.quotaNotices?.[`room|${unlimitedRoom}|agent|${Math.floor(state.json.wake.windowStart)}`], undefined);
      assert.equal(sends(phase).length, 0);
    });
  });

  console.log('');
  console.log(`${checks.length} checks, ${failures} failed`);
  const code = failures > 0 ? 1 : 0;
  console.log(code === 0 ? 'PASS' : 'FAIL');
  await new Promise((resolve) => process.stdout.write('', resolve));
  process.exit(code);
};

await main();
