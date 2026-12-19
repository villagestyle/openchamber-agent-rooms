#!/usr/bin/env node
// Real-host reproduction for the 0.4.2 AR_TOOL_UNAVAILABLE defect (H1).
//
//   node scripts/repro-h1-ready-host.mjs [--out <dir>] [--keep] [--timeout <ms>]
//
// Starts the OpenChamber built-in OpenCode server (serve.mjs) in a completely
// isolated instance (own XDG config/data/cache/state, chats, rooms dir and
// port; all inherited OPENCODE_*/OPENCHAMBER_* variables are dropped) with a
// single probe plugin. The probe wraps the real plugin in this repo and calls
// its setup(ctx), recording:
//
//   - when setup starts/ends and when ctx.tool.transform settles
//   - when the host actually runs the transform callback, and how many tools
//     the callback managed to add
//   - what plugin-status.json says right after setup and after the callback
//   - whether the host registry later exposes room_* tools
//   - what a registered room_* wrapper answers after the callback ran
//
// On the 0.4.2 code (base c7c5856) this reproduces: transform settles with
// 0 callbacks, setup writes tools=unavailable, the host runs the callback on
// the next State.get, all 21 tools register, yet plugin-status stays
// `unavailable` and room_list still answers AR_TOOL_UNAVAILABLE.
//
// Exit codes: 0 = fixed behaviour observed (tools=ready and a registered tool
// runs), 1 = defect reproduced / assertion failed, 2 = harness cannot run
// (no host install or server did not start).
//
// Nothing outside the OS temp directory (or --out) is touched: no live
// extension install, no production Hub, no real data directory, no session
// ids, tokens or passwords are printed.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMP_ROOT = path.join(os.tmpdir(), 'opencode');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const OUT_DIR = option('--out', null);
const KEEP = args.includes('--keep');
const TIMEOUT_MS = Number(option('--timeout', '60000'));
const HOST_SERVE = process.env.AR_OPENCODE_SERVE
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', '@openchamberelectron', 'resources', 'opencode-server', 'serve.mjs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message) {
  process.stdout.write(`${message}\n`);
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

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

const PROBE_SOURCE = `import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';

const LOG = process.env.AR_PROBE_LOG;
const t0 = Date.now();
function log(event, data) {
  try { appendFileSync(LOG, JSON.stringify({ t: Date.now() - t0, at: new Date().toISOString(), event, ...data }) + '\\n'); } catch {}
}
const safe = (error) => String(error && error.message ? error.message : error);
process.on('uncaughtException', (error) => log('uncaught', { message: safe(error), stack: error && error.stack }));
process.on('unhandledRejection', (error) => log('unhandled', { message: safe(error), stack: error && error.stack }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const STATUS = path.join(process.env.OPENCHAMBER_AGENT_ROOMS_DIR, 'runtime', 'plugin-status.json');

function readStatus(label) {
  try {
    const raw = readFileSync(STATUS, 'utf8');
    log('status:' + label, { raw: raw.replace(/\\s+/g, ' ') });
  } catch {
    log('status:' + label, { missing: true });
  }
}

export default {
  id: 'ar-h1-ready-probe',
  setup: async (hostCtx) => {
    log('setup:start');
    const captured = [];
    let callbacks = 0;
    const proxy = {
      ...hostCtx,
      tool: {
        ...hostCtx.tool,
        transform: (callback) => {
          log('real:transform-called');
          const pending = hostCtx.tool.transform((registry) => {
            callbacks += 1;
            log('real:cb:enter', { n: callbacks, add: typeof (registry && registry.add) });
            const add = registry.add.bind(registry);
            registry.add = (tool) => {
              const result = add(tool);
              captured.push(tool);
              return result;
            };
            const outcome = callback(registry);
            log('real:cb:exit', { n: callbacks, captured: captured.length });
            return outcome;
          });
          log('real:transform-returned', { thenable: pending && typeof pending.then === 'function' });
          return pending;
        },
      },
    };
    const real = (await import(${JSON.stringify('__REAL_PLUGIN_URL__')})).default;
    await real.setup(proxy);
    log('real:setup-returned', { callbacks, captured: captured.length });
    readStatus('after-setup');

    await sleep(5000);
    log('after:5s', { callbacks, captured: captured.length });
    readStatus('before-list');

    let listed = [];
    try {
      listed = await hostCtx.tool.list();
    } catch (error) {
      log('tool:list-error', { message: safe(error) });
    }
    log('tool:list', {
      total: listed.length,
      room: listed.filter((tool) => String(tool && tool.name).startsWith('room_')).length,
      callbacks,
      captured: captured.length,
    });
    readStatus('after-list');

    const roomList = captured.find((tool) => tool.name === 'room_list');
    log('room_list:captured', { found: !!roomList });
    if (roomList) {
      try {
        const result = await roomList.execute({}, {});
        log('room_list:result', { content: String(result && result.content).slice(0, 300) });
      } catch (error) {
        log('room_list:threw', { message: safe(error) });
      }
    }
    await sleep(1500);
    log('end', { callbacks, captured: captured.length });
  },
};
`;

async function prepare(root) {
  const ext = path.join(root, 'ext');
  await fs.mkdir(path.join(ext, 'plugin'), { recursive: true });
  await fs.mkdir(path.join(ext, 'shared'), { recursive: true });
  await fs.copyFile(path.join(ROOT, 'package.json'), path.join(ext, 'package.json'));
  await fs.copyFile(path.join(ROOT, 'plugin', 'index.js'), path.join(ext, 'plugin', 'index.js'));
  await fs.copyFile(path.join(ROOT, 'plugin', 'package.json'), path.join(ext, 'plugin', 'package.json'));
  for (const file of ['hub-capability.js', 'message-file-lock.js', 'session-id-text.js']) {
    await fs.copyFile(path.join(ROOT, 'shared', file), path.join(ext, 'shared', file));
  }

  const probeDir = path.join(root, 'probe');
  await fs.mkdir(probeDir, { recursive: true });
  await fs.writeFile(path.join(probeDir, 'package.json'), JSON.stringify({
    name: 'ar-h1-ready-probe', version: '0.0.1', private: true, type: 'module', main: 'index.js',
  }, null, 2) + '\n', 'utf8');
  const realUrl = pathToFileURL(path.join(ext, 'plugin', 'index.js')).href;
  await fs.writeFile(path.join(probeDir, 'index.js'), PROBE_SOURCE.replace('__REAL_PLUGIN_URL__', realUrl), 'utf8');

  const dirs = {
    data: path.join(root, 'xdg-data'),
    config: path.join(root, 'xdg-config'),
    cache: path.join(root, 'xdg-cache'),
    state: path.join(root, 'xdg-state'),
    chats: path.join(root, 'chats'),
    rooms: path.join(root, 'rooms'),
    work: path.join(root, 'work'),
  };
  for (const dir of Object.values(dirs)) await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(path.join(dirs.config, 'opencode'), { recursive: true });
  await fs.mkdir(path.join(dirs.rooms, 'agent-rooms'), { recursive: true });
  return { dirs, probeDir };
}

function isolatedEnv(dirs, probeDir, probeLog, password) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    // The parent process is usually inside OpenChamber itself: OPENCODE_CONFIG
    // would inject the live instance's extension/plugin list into this probe.
    if (/^(OPENCODE|OPENCHAMBER)_/i.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    XDG_DATA_HOME: dirs.data,
    XDG_CONFIG_HOME: dirs.config,
    XDG_CACHE_HOME: dirs.cache,
    XDG_STATE_HOME: dirs.state,
    OPENCODE_CONFIG_DIR: path.join(dirs.config, 'opencode'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: [probeDir] }),
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_CLIENT: 'ar-h1-ready-probe',
    OPENCODE_PRINT_LOGS: '1',
    OPENCODE_SERVER_PASSWORD: password,
    OPENCHAMBER_DATA_DIR: dirs.rooms,
    OPENCHAMBER_CHATS_DIR: dirs.chats,
    OPENCHAMBER_AGENT_ROOMS_DIR: path.join(dirs.rooms, 'agent-rooms'),
    AR_PROBE_LOG: probeLog,
    NO_PROXY: '*',
  });
  return env;
}

async function main() {
  if (!existsSync(HOST_SERVE)) {
    log(`SKIP: OpenChamber built-in OpenCode server not found at ${HOST_SERVE}`);
    log('Set AR_OPENCODE_SERVE to .../opencode-server/serve.mjs to run this probe.');
    return 2;
  }

  const root = path.join(TEMP_ROOT, `ar-h1-ready-${process.pid}-${Date.now()}`);
  const { dirs, probeDir } = await prepare(root);
  const probeLog = path.join(root, 'probe.jsonl');
  const password = `probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const env = isolatedEnv(dirs, probeDir, probeLog, password);
  const port = await freePort();

  const outPath = path.join(root, 'host.out.log');
  const errPath = path.join(root, 'host.err.log');
  const out = await fs.open(outPath, 'w');
  const err = await fs.open(errPath, 'w');
  const child = spawn(process.execPath, [HOST_SERVE, 'serve', '--port', String(port), '--hostname', '127.0.0.1'], {
    cwd: dirs.work,
    env,
    stdio: ['ignore', out.fd, err.fd],
    windowsHide: true,
  });
  out.close();
  err.close();
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  const started = Date.now();
  let listening = false;
  while (Date.now() - started < 30000) {
    if (exited) break;
    try {
      if (/server listening on/i.test(await fs.readFile(outPath, 'utf8'))) { listening = true; break; }
    } catch { /* not written yet */ }
    await sleep(150);
  }

  let result = { ok: false, reason: 'host did not start' };
  if (listening) {
    const auth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const call = async (method, target, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${target}`, {
        method,
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, text: await response.text() };
    };
    const session = await call('POST', '/api/session', {});
    if (session.status !== 200) {
      result = { ok: false, reason: `session creation failed with ${session.status}` };
    }

    // Creating a session activates the project; poll the plugin registry like
    // the panel does so the supervisor resolves the configured probe plugin.
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const plugins = await call('GET', '/api/plugin');
      try {
        const rows = JSON.parse(plugins.text).data || [];
        if (rows.some((row) => String(row.id) === 'ar-h1-ready-probe')) break;
      } catch { /* registry not ready yet */ }
      await sleep(500);
    }

    const deadline = Date.now() + TIMEOUT_MS;
    let raw = '';
    while (Date.now() < deadline) {
      if (existsSync(probeLog)) {
        raw = await fs.readFile(probeLog, 'utf8');
        if (raw.includes('"event":"end"')) break;
      }
      await sleep(250);
    }

    const entries = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const find = (event) => entries.find((entry) => entry.event === event);
    const statusOf = (label) => {
      const entry = find(`status:${label}`);
      if (!entry || entry.missing) return null;
      try { return JSON.parse(entry.raw); } catch { return null; }
    };
    const setupReturned = find('real:setup-returned');
    const listEvent = find('tool:list');
    const roomResult = find('room_list:result');
    const afterSetup = statusOf('after-setup');
    const afterList = statusOf('after-list');
    const content = String(roomResult?.content ?? '');
    const ok = !!setupReturned
      && afterSetup?.tools === 'ready'
      && afterList?.tools === 'ready'
      && (listEvent?.room ?? 0) > 0
      && !!roomResult
      && !content.includes('AR_TOOL_UNAVAILABLE');

    result = {
      ok,
      listening,
      probeEntries: entries.length,
      setupReturned,
      transformReturned: find('real:transform-returned'),
      callback: find('real:cb:exit'),
      afterSetup,
      afterList,
      toolList: listEvent,
      roomListResult: content,
      reason: ok ? 'fixed behaviour observed' : 'defect reproduced or probe incomplete',
    };
  }

  if (!exited) killTree(child);
  await sleep(300);
  const hostOut = existsSync(outPath) ? await fs.readFile(outPath, 'utf8') : '';
  const hostErr = existsSync(errPath) ? await fs.readFile(errPath, 'utf8') : '';
  const probeRaw = existsSync(probeLog) ? await fs.readFile(probeLog, 'utf8') : '';

  if (OUT_DIR) {
    await fs.mkdir(OUT_DIR, { recursive: true });
    await fs.writeFile(path.join(OUT_DIR, 'probe.jsonl'), probeRaw, 'utf8');
    await fs.writeFile(path.join(OUT_DIR, 'host.out.log'), hostOut, 'utf8');
    await fs.writeFile(path.join(OUT_DIR, 'host.err.log'), hostErr, 'utf8');
    await fs.writeFile(path.join(OUT_DIR, 'summary.json'), JSON.stringify({ root, port, ...result }, null, 2) + '\n', 'utf8');
  }

  const sanitize = (text) => text.replace(/server password \S+/gi, 'server password [redacted]');
  log('--- H1 ready probe (isolated real host) ---');
  log(`host: ${HOST_SERVE}`);
  log(`temp: ${root}`);
  log(`listening: ${result.listening}`);
  log(`setup returned: callbacks=${result.setupReturned?.callbacks ?? 'n/a'} captured=${result.setupReturned?.captured ?? 'n/a'}`);
  log(`transform settled before callback: ${result.setupReturned?.callbacks === 0 ? 'yes (0 callbacks)' : 'no'}`);
  log(`plugin-status after setup: tools=${result.afterSetup?.tools ?? 'missing'}`);
  log(`callback registered: ${result.callback?.captured ?? 'n/a'} tools`);
  log(`tool.list room_*: ${result.toolList?.room ?? 'n/a'} of ${result.toolList?.total ?? 'n/a'}`);
  log(`plugin-status after list: tools=${result.afterList?.tools ?? 'missing'}`);
  log(`room_list answer: ${String(result.roomListResult).replace(/\s+/g, ' ').slice(0, 160)}`);
  log(`RESULT: ${result.ok ? 'PASS (fixed)' : 'FAIL (defect reproduced)'} - ${result.reason}`);

  if (!KEEP) await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  else log(`kept: ${root}`);
  return result.ok ? 0 : 1;
}

process.exitCode = await main();
