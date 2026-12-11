// Verifies that a wake which failed before a service restart is retried from
// the persisted pending list. Run with `node scripts/test-restore.mjs`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function api(port, token, method, pathname, body) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Keep null; the assertion prints the raw text.
  }
  return { status: response.status, json, text };
}

async function waitFor(description, fn, timeoutMs = 10_000) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(`${description} did not happen in ${timeoutMs} ms${lastError ? `: ${lastError.message}` : ''}`);
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-restore-'));
await fs.mkdir(path.join(dir, 'leads'), { recursive: true });
await fs.writeFile(path.join(dir, 'leads', 'ses_restore1.md'), '# Lead brief\n', 'utf8');
const token = 'restore-test-token';
let mode = 'fail';
const calls = [];

const dummy = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch { /* ignore */ }
    calls.push({ method: parsed?.method, at: Date.now() });
    if (mode === 'fail') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE', message: 'dummy failure' } }));
      return;
    }
    let result = {};
    if (parsed?.method === 'sessions.send') result = { sent: true };
    if (parsed?.method === 'panels.emit') result = { delivered: true };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ result }));
  });
});
await new Promise((resolve) => dummy.listen(0, '127.0.0.1', resolve));
const callbackUrl = `http://127.0.0.1:${dummy.address().port}`;

let child = null;
let childLog = '';

function startService(port) {
  childLog = '';
  const spawned = spawn(process.execPath, ['service/main.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: token,
      OPENCHAMBER_HOST_CALLBACK_URL: callbackUrl,
      OPENCHAMBER_AGENT_ROOMS_DIR: dir,
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dir, 'leads'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  spawned.stdout.on('data', (chunk) => { childLog += chunk.toString(); });
  spawned.stderr.on('data', (chunk) => { childLog += chunk.toString(); });
  return spawned;
}

async function stop(childProcess) {
  if (!childProcess || childProcess.exitCode !== null) return;
  childProcess.kill();
  await Promise.race([
    new Promise((resolve) => childProcess.once('exit', resolve)),
    sleep(3_000).then(() => {
      if (childProcess.exitCode === null) {
        spawn('taskkill', ['/pid', String(childProcess.pid), '/T', '/F'], { stdio: 'ignore' });
      }
    }),
  ]);
}

try {
  const port1 = await freePort();
  child = startService(port1);
  await waitFor('first service /health', async () => {
    const answer = await api(port1, token, 'GET', '/health');
    return answer.status === 200;
  });

  const created = await api(port1, token, 'POST', '/rooms', { name: 'restore' });
  assert.equal(created.status, 200, created.text);
  const roomId = created.json.room.id;
  const join = await api(port1, token, 'POST', `/rooms/${roomId}/join`, { sessionId: 'ses_restore1', handle: 'frontend' });
  assert.equal(join.status, 200, join.text);
  const posted = await api(port1, token, 'POST', `/rooms/${roomId}/post`, { text: 'please look @frontend' });
  assert.equal(posted.status, 200, posted.text);

  await waitFor('a failed sessions.send attempt', async () => (
    calls.some((call) => call.method === 'sessions.send')
  ), 8_000);

  const state = JSON.parse(await fs.readFile(path.join(dir, 'wake-state.json'), 'utf8'));
  const pendingSessions = Object.keys(state.pending ?? {});
  assert.ok(pendingSessions.length >= 1, `wake-state.json has no pending wakes: ${JSON.stringify(state)}`);

  child.kill();
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    sleep(3_000),
  ]);
  child = null;

  mode = 'ok';
  const sendsBefore = calls.filter((call) => call.method === 'sessions.send').length;
  const port2 = await freePort();
  child = startService(port2);
  await waitFor('second service /health', async () => {
    const answer = await api(port2, token, 'GET', '/health');
    return answer.status === 200;
  });

  await waitFor('a successful retry after restart', async () => {
    const sends = calls.filter((call) => call.method === 'sessions.send').length;
    return sends > sendsBefore;
  }, 10_000);

  const stateAfter = JSON.parse(await fs.readFile(path.join(dir, 'wake-state.json'), 'utf8'));
  const stillPending = Object.keys(stateAfter.pending ?? {});
  assert.equal(stillPending.length, 0, `pending wakes were not cleared: ${JSON.stringify(stateAfter.pending)}`);

  console.log('PASS  a pending wake survives a restart and is delivered');
} catch (error) {
  console.error('FAIL ', error.message);
  console.error('service log:\n' + childLog);
  console.error('host calls:', JSON.stringify(calls));
  console.error('temp store kept:', dir);
  process.exitCode = 1;
} finally {
  await stop(child);
  await new Promise((resolve) => dummy.close(resolve));
  if (!process.exitCode) {
    await fs.rm(dir, { recursive: true, force: true });
    console.log('Removed temp dir:', dir);
  }
}
