#!/usr/bin/env node
// End-to-end test for the wake scheduler.
//
// Covers the rules added through 0.1.10:
//   - agent-to-agent mentions are coalesced for 30 s, human mentions are not
//   - the budget is split 40 agent / 10 human inside the 50/hour self-limit
//   - a target owes one prompt, not one per message: pending refs are merged
//   - a send that leaves an idle target idle is treated as lost and retried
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
  const { body, timeout = 5_000 } = options;
  const headers = { Authorization: `Bearer ${TOKEN}` };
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
      OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS: String(RECEIPT_TIMEOUT_MS),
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
    const value = predicate();
    if (value) return value;
    await sleep(200);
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

const launch = async (dataDir) => {
  const host = startHost();
  const hostPort = await listen(host.server);
  const port = await freePort();
  const service = startService({ port, callbackUrl: `http://127.0.0.1:${hostPort}`, dataDir });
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

// Seeds a room and two members before the service starts, so the join system
// messages never enter the wake path and every send belongs to the test.
const seedRoom = async (dataDir, name) => {
  const base = Date.now() - 60_000;
  const room = {
    id: 'r_waketest1',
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

const messageFile = (dataDir, roomId) => path.join(dataDir, 'messages', `${roomId}.jsonl`);

const appendAgentMessage = async (dataDir, roomId, { id, text, mentions = ['backend'] }) => {
  const message = {
    v: 1,
    id,
    roomId,
    ts: Date.now(),
    author: { kind: 'agent', sessionId: 'ses_aaaa', handle: 'frontend' },
    text,
    mentions,
  };
  await fs.appendFile(messageFile(dataDir, roomId), `${JSON.stringify(message)}\n`, 'utf8');
  return message;
};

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

const withPhase = async (dataDir, fn) => {
  const phase = await launch(dataDir);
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
  await check('agent mentions are coalesced for 30 s into one prompt', async () => {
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
      assert.deepEqual(state.json.wake.agent, { used: 1, limit: 40 });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 10 });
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
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 40 });
      assert.deepEqual(state.json.wake.human, { used: 0, limit: 10 });
      const room = state.json.rooms.find((entry) => entry.id === roomId);
      assert.ok(room?.lastMentionAt > 0, `lastMentionAt missing: ${JSON.stringify(room)}`);
    });
  });

  await check('a human mention jumps an agent window and carries its message', async () => {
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
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 40 });
    });
  });

  await check('a full agent pool still leaves the human reserve spendable', async () => {
    const dataDir = await makeDataDir('reserve');
    const roomId = await seedRoom(dataDir, 'reserve');
    let keep = false;
    let phase = await launch(dataDir);
    try {
      const pending = await appendAgentMessage(dataDir, roomId, {
        id: 'm_c1',
        text: 'agent message while the agent pool is full',
      });
      await stopPhase(phase);

      await fs.writeFile(path.join(dataDir, 'wake-state.json'), JSON.stringify({
        v: 1,
        budget: { windowStart: Date.now(), agent: 40, human: 0 },
        cursors: {},
        skipped: 0,
        pending: { ses_bbbb: [{ roomId, id: pending.id, attempts: 0 }] },
      }, null, 2), 'utf8');

      phase = await launch(dataDir);
      const refusal = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-skipped'
        && call.input?.data?.kind === 'agent'
      )), 10_000, 'the agent budget refusal');
      assert.equal(refusal.input.data.reason, 'budget');
      assert.equal(sends(phase).length, 0, 'a full agent pool must not send');

      const posted = await phase.api('POST', `/rooms/${roomId}/post`, {
        body: { text: '@backend human message from the reserve' },
      });
      assert.equal(posted.status, 200, posted.text);
      const send = await waitFor(() => sends(phase)[0], 10_000, 'the human wake on the reserved quota');
      assert.ok(String(send.input?.prompt).includes('human message from the reserve'), send.input?.prompt);
      assert.ok(String(send.input?.prompt).includes('agent message while the agent pool is full'), send.input?.prompt);
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 40, limit: 40 });
      assert.deepEqual(state.json.wake.human, { used: 1, limit: 10 });
      assert.equal(state.json.wake.used, 41);
    } catch (error) {
      keep = true;
      throw error;
    } finally {
      await stopPhase(phase);
      if (!keep) await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  await check('a failed send is retried once with every queued message', async () => {
    const dataDir = await makeDataDir('merge');
    const roomId = await seedRoom(dataDir, 'merge');
    await withPhase(dataDir, async (phase) => {
      phase.host.state.failNextSend = 1;

      const first = await phase.api('POST', `/rooms/${roomId}/post`, {
        body: { text: '@backend first message' },
      });
      assert.equal(first.status, 200, first.text);
      const failed = await waitFor(() => sends(phase)[0], 8_000, 'the first send');
      assert.ok(String(failed.input?.prompt).includes('first message'), failed.input?.prompt);

      await sleep(1_000);
      const second = await phase.api('POST', `/rooms/${roomId}/post`, {
        body: { text: '@backend second message' },
      });
      assert.equal(second.status, 200, second.text);
      const retried = await waitFor(() => sends(phase)[1], 10_000, 'the retried send');
      assert.ok(String(retried.input?.prompt).includes('first message'), retried.input?.prompt);
      assert.ok(String(retried.input?.prompt).includes('second message'), retried.input?.prompt);
      assert.equal(sends(phase).length, 2, 'the retry must not send the two messages separately');
    });
  });

  await check('a send that leaves an idle target idle is re-queued and retried', async () => {
    const dataDir = await makeDataDir('receipt');
    const roomId = await seedRoom(dataDir, 'receipt');
    await withPhase(dataDir, async (phase) => {
      phase.host.state.stallSends = 1;

      const posted = await phase.api('POST', `/rooms/${roomId}/post`, {
        body: { text: '@backend this wake must survive a silent drop' },
      });
      assert.equal(posted.status, 200, posted.text);

      const first = await waitFor(() => sends(phase)[0], 8_000, 'the first send');
      assert.ok(String(first.input?.prompt).includes('this wake must survive a silent drop'), first.input?.prompt);

      const failure = await waitFor(() => phase.host.calls.find((call) => (
        call.method === 'panels.emit'
        && call.input?.topic === 'wake-failed'
        && call.input?.data?.sessionId === 'ses_bbbb'
      )), 6_000, 'the wake-failed receipt');
      assert.equal(failure.input.data.retrying, true);
      assert.match(String(failure.input.data.message), /stayed idle/);

      const retried = await waitFor(() => sends(phase)[1], 12_000, 'the retried send');
      assert.ok(String(retried.input?.prompt).includes('this wake must survive a silent drop'), retried.input?.prompt);

      await sleep(2_000);
      assert.equal(sends(phase).length, 2, 'the retry must be one prompt, not a fast loop');
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.human, { used: 1, limit: 10 });
      assert.deepEqual(state.json.wake.agent, { used: 0, limit: 40 });
      assert.equal(state.json.wake.used, 1);
    });
  });

  await check('a legacy hourly count is split without re-opening the window', async () => {
    const dataDir = await makeDataDir('migrate');
    await fs.writeFile(path.join(dataDir, 'wake-state.json'), JSON.stringify({
      v: 1,
      budget: { windowStart: Date.now(), count: 50 },
      cursors: {},
      skipped: 0,
      pending: {},
    }, null, 2), 'utf8');
    await withPhase(dataDir, async (phase) => {
      const state = await phase.api('GET', '/state');
      assert.deepEqual(state.json.wake.agent, { used: 40, limit: 40 });
      assert.deepEqual(state.json.wake.human, { used: 10, limit: 10 });
      assert.equal(state.json.wake.used, 50);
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
