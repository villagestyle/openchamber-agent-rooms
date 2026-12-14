#!/usr/bin/env node
// End-to-end test for the 0.3.1 wake scheduler.
//
// Covers the acceptance matrix in the product note (§6.1):
//   - three independent pools: agent 50 / human 10 / force 10, total 70
//   - agent mentions coalesce for 30 s; human and force wakes take 2 s
//   - a full pool queues the message, posts a visible room notice and emits
//     wake-skipped with resetAt/queued/rooms/sessions/noticeId
//   - a notice counts as unread and as a new message
//   - force wakes still send at agent 50/50 + human 10/10 (total 61/70)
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
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'wake-test-token';
const HEALTH_TIMEOUT_MS = 10_000;
const AGENT_WINDOW_MS = 30_000;
const RECEIPT_TIMEOUT_MS = 1_500;
const ROOM_ID = 'r_waketest1';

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

/** A host callback that succeeds and records every call. `failNextSend` can be raised per test. */
const startHost = () => {
  const calls = [];
  const state = {
    failNextSend: 0,
    // A send the host accepts but OpenCode never queues: the target stays idle.
    stallSends: 0,
    status: new Map(),
    busyAfterMs: 120,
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
      if (method === 'sessions.send' && state.failNextSend > 0) {
        state.failNextSend -= 1;
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE', message: 'scheduled failure' } }));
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
  const child = spawn(process.execPath, ['service/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: TOKEN,
      OPENCHAMBER_HOST_CALLBACK_URL: callbackUrl,
      OPENCHAMBER_AGENT_ROOMS_DIR: dataDir,
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dataDir, 'leads'),
      OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS: String(RECEIPT_TIMEOUT_MS),
      ...env,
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
  await check('agent mentions are coalesced for 30 s and spend one agent slot', async () => {
    const dataDir = await makeDataDir('coalesce');
    const roomId = await seedRoom(dataDir, 'coalesce');
    await withPhase(dataDir, async (phase) => {
      await appendAgentMessage(phase.dataDir, roomId, { id: 'm_a1', text: 'agent one needs a review' });
      await sleep(4_000);
      assert.equal(sends(phase).length, 0, 'an agent mention must wait for the coalescing window');
      await appendAgentMessage(phase.dataDir, roomId, { id: 'm_a2', text: 'agent two also needs a review' });
      const send = await waitFor(() => sends(phase)[0], AGENT_WINDOW_MS + 12_000, 'the coalesced agent wake');
      assert.ok(String(send.input?.prompt).includes('agent one needs a review'), send.input?.prompt);
      assert.ok(String(send.input?.prompt).includes('agent two also needs a review'), send.input?.prompt);
      assert.equal(sends(phase).length, 1, 'two agent mentions became two prompts');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 1, limit: 50 });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.force, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.total, { used: 1, limit: 70 });
    });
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
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 50 });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 10 });
      const room = state.json.rooms.find((entry) => entry.id === roomId);
      assert.ok(room?.lastMentionAt > 0, `lastMentionAt missing: ${JSON.stringify(room)}`);
    });
  });

  await check('a human mention jumps an agent window and spends the human pool', async () => {
    const dataDir = await makeDataDir('priority');
    const roomId = await seedRoom(dataDir, 'priority');
    await withPhase(dataDir, async (phase) => {
      await appendAgentMessage(phase.dataDir, roomId, { id: 'm_b1', text: 'agent queued message' });
      await sleep(4_000);
      assert.equal(sends(phase).length, 0, 'the agent message must still be waiting');

      const started = Date.now();
      const posted = await phase.api('POST', `/rooms/${roomId}/post`, {
        body: { text: '@backend the user needs this now' },
      });
      assert.equal(posted.status, 200, posted.text);
      const send = await waitFor(() => sends(phase)[0], 8_000, 'the human wake');
      assert.ok(Date.now() - started < 8_000, 'the human wake waited for the agent window');
      assert.ok(String(send.input?.prompt).includes('agent queued message'), send.input?.prompt);
      assert.ok(String(send.input?.prompt).includes('the user needs this now'), send.input?.prompt);
      await sleep(1_000);
      assert.equal(sends(phase).length, 1, 'the human wake and the queued agent message must share one prompt');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.human, { used: 1, limit: 10 });
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 50 });
      assert.deepEqual(state.json.wake.total, { used: 1, limit: 70 });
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
      budget: { agent: 50, human: 0, force: 0 },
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
      assert.ok(notice.text.includes('50/50'), notice.text);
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
      assert.deepEqual(after.wake.agent, { used: 50, limit: 50 });
      assert.deepEqual(after.wake.human, { used: 1, limit: 10 });
      assert.deepEqual(after.wake.force, { used: 0, limit: 10 });
      assert.deepEqual(after.wake.total, { used: 51, limit: 70 });
      assert.equal(after.wake.used, 51, 'the legacy used alias must report the total');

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

  await check('agent wake:"now" at 50/50 + 10/10 spends force, clears pending and audits the wake', async () => {
    const dataDir = await makeDataDir('force');
    const roomId = await seedRoom(dataDir, 'force');
    const message = await appendAgentMessage(dataDir, roomId, {
      id: 'm_f1',
      text: 'please force this one',
      wake: 'now',
    });
    await writeWakeState(dataDir, baseWakeState({
      budget: { agent: 50, human: 10, force: 0 },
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
      assert.deepEqual(state.json.wake.agent, { used: 50, limit: 50 });
      assert.deepEqual(state.json.wake.human, { used: 10, limit: 10 });
      assert.deepEqual(state.json.wake.force, { used: 1, limit: 10 });
      assert.deepEqual(state.json.wake.total, { used: 61, limit: 70 });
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
      assert.ok(notice.text.includes('force 池 10/10'), notice.text);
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
      budget: { agent: 50, human: 10, force: 0 },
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
      assert.ok(unconfirmed.text.includes('点队列行『再试』'), unconfirmed.text);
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
        assert.ok(held[0].text.includes('点队列行『再试』'), held[0].text);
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
      const afterOne = await phase.api('GET', '/state');
      assert.deepEqual(
        afterOne.json.wake.pending.map((entry) => [entry.roomId, entry.count, entry.held]),
        [[roomTwo, 1, true]],
      );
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
      assert.deepEqual(state.json.wake.agent, { used: 50, limit: 50 });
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
      assert.deepEqual(state.json.wake.agent, { used: 40, limit: 50 });
      assert.deepEqual(state.json.wake.human, { used: 10, limit: 10 });
      assert.deepEqual(state.json.wake.force, { used: 0, limit: 10 });
      assert.deepEqual(state.json.wake.total, { used: 50, limit: 70 });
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

  console.log('');
  console.log(`${checks.length} checks, ${failures} failed`);
  const code = failures > 0 ? 1 : 0;
  console.log(code === 0 ? 'PASS' : 'FAIL');
  await new Promise((resolve) => process.stdout.write('', resolve));
  process.exit(code);
};

await main();
