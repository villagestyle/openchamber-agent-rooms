#!/usr/bin/env node
// End-to-end test for the Agent Rooms service (service/main.js).
//
// Starts a throwaway store, a dummy host-callback server that always fails,
// and the built service. The service must stay up and keep answering /health
// even when its wake RPC to the host fails.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAULT_PRELOAD_URL = pathToFileURL(path.join(ROOT, 'scripts', 'test-fault-injection-preload.mjs')).href;
// 0.5.1: current build version comes from package.json so test assertions
// follow a version bump without a second edit.
const REPO_VERSION = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).version;
const TOKEN = 'test-token';
const HEALTH_TIMEOUT_MS = 10_000;
const WAKE_WAIT_MS = 5_500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const pathExists = async (target) => {
  try {
    await fs.stat(target);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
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

/** A host callback that records every RPC and always answers 500. */
const startDummyHost = () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let payload = null;
      try { payload = JSON.parse(raw); } catch { /* not JSON, still fail */ }
      calls.push({
        at: Date.now(),
        path: req.url,
        method: payload?.method ?? null,
        topic: payload?.input?.topic ?? null,
        promptClass: String(payload?.input?.prompt ?? '').includes('Ticket #1')
          ? 'ticket-system-event'
          : String(payload?.input?.prompt ?? '').includes('please check @backend')
            ? 'human-mention'
            : 'room-mention',
      });
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE', message: 'dummy host callback: always fails' } }));
    });
  });
  return { server, calls };
};

const createClient = (baseUrl) => async (method, pathname, options = {}) => {
  const { body, raw = false, auth = true, timeout = 5_000 } = options;
  const headers = {};
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    payload = raw ? body : JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    const cause = error?.cause?.code ?? error?.cause?.message;
    if (cause) error.message = `${method} ${pathname}: ${error.message} (${cause})`;
    throw error;
  }
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { method, path: pathname, status: response.status, text, json };
};

const startService = ({ port, callbackUrl, dataDir, extraArgs = [], extraEnv = {} }) => {
  const child = spawn(process.execPath, [...extraArgs, 'service/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: TOKEN,
      OPENCHAMBER_HOST_CALLBACK_URL: callbackUrl,
      OPENCHAMBER_AGENT_ROOMS_DIR: dataDir,
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dataDir, 'leads'),
      // These service API cases preserve the pre-0.4.0 quota contract. The
      // default-off migration and wake behavior is covered in test:wake.
      OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE: 'legacy',
      ...extraEnv,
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
      throw new Error(
        `service exited before becoming healthy (code=${service.state.code}, signal=${service.state.signal})\n`
        + `--- stdout ---\n${service.logs.stdout || '(empty)'}\n--- stderr ---\n${service.logs.stderr || '(empty)'}`,
      );
    }
    try {
      const response = await api('GET', '/health', { timeout: 1_500 });
      if (response.status === 200) return response;
      last = `HTTP ${response.status} body=${response.text}`;
    } catch (error) {
      last = `${error.name}: ${error.message}`;
    }
    await sleep(100);
  }
  throw new Error(
    `service did not answer /health within ${HEALTH_TIMEOUT_MS} ms; last attempt: ${last}\n`
    + `--- stdout ---\n${service.logs.stdout || '(empty)'}\n--- stderr ---\n${service.logs.stderr || '(empty)'}`,
  );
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

const assertStatus = (response, expected) => {
  assert.equal(
    response.status,
    expected,
    `${response.method} ${response.path} expected HTTP ${expected}, got ${response.status}; body=${response.text}`,
  );
};

// I1 tests run the real built service in a throwaway store with the test-only
// fault preload. The preload patches fs.promises in the child before service
// modules load and only injects once the gate file exists.
const withFaultService = async (rules, run) => {
  const faultDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-fault-'));
  const faultHost = startDummyHost();
  let started = null;
  try {
    const hostPort = await listen(faultHost.server);
    const port = await freePort();
    const gateFile = path.join(faultDir, 'fault-gate');
    const logFile = path.join(faultDir, 'fault-log.jsonl');
    started = startService({
      port,
      callbackUrl: `http://127.0.0.1:${hostPort}`,
      dataDir: faultDir,
      extraArgs: ['--import', FAULT_PRELOAD_URL],
      extraEnv: {
        OPENCHAMBER_TEST_FAULTS: JSON.stringify({ gateFile, logFile, rules }),
      },
    });
    const client = createClient(`http://127.0.0.1:${port}`);
    await waitForHealth(client, started);
    const arm = () => fs.writeFile(gateFile, 'armed', 'utf8');
    const readLog = async () => {
      if (!(await pathExists(logFile))) return [];
      return (await fs.readFile(logFile, 'utf8'))
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line));
    };
    return await run({ api: client, dataDir: faultDir, arm, readLog, service: started });
  } finally {
    await stopChild(started?.child);
    await closeServer(faultHost.server).catch(() => undefined);
    await fs.rm(faultDir, { recursive: true, force: true }).catch(() => undefined);
  }
};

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

const main = async () => {
  let dataDir = null;
  let dummy = null;
  let service = null;
  let api = null;

  const created = { roomId: null, userMessageId: null, lastId: null, opsRoomId: null, docId: null, ticketId: null, v052RoomId: null };
  let orphanFixtures = null;
  const roomId = () => {
    assert.ok(created.roomId, 'room id unavailable because POST /rooms failed');
    return created.roomId;
  };

  try {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-test-'));
    await fs.mkdir(path.join(dataDir, 'leads'), { recursive: true });
    for (const id of ['ses_aaaa', 'ses_bbbb', 'ses_lead', 'ses_worker']) {
      // OpenChamber writes <id>.md once a brief exists and may leave only an
      // <id>.entry.md (empty at first). Both mark the session as a lead.
      const name = id === 'ses_aaaa' ? `${id}.entry.md` : `${id}.md`;
      await fs.writeFile(path.join(dataDir, 'leads', name), '# Lead brief\n', 'utf8');
    }
    // S1-B fixtures: OpenChamber Chats leads use template headings in .md or
    // .entry.md; cover the 7 chat samples, a workspace sample, duplicate
    // .entry.md, empty files and entry-only files.
    const leadFixtures = {
      'ses_chatHr01.md': '# 招聘人事负责人 · 工作简报\n\n## 当前任务\n- 样例\n',
      'ses_chatHr01.entry.md': '# 招聘人事负责人 · 工作简报\n\n## 当前任务\n- 样例\n',
      'ses_chatHaimeng.md': '# 角色与边界\n海梦：老板的资深秘书助理，直接服务老板。\n\n# 对接与规则\n- 样例\n',
      'ses_chatPmo.md': '# 方向\n产品项目管理（PMO）：统筹整个业务板块的项目进度，向用户上报。\n',
      'ses_chatChair.md': '# 智囊团议事长\n服务 #think-tank，组织研究、独立红队与选项收敛。\n',
      'ses_chatRedx.md': '# 红方 X（独立红队评审，lead）\n## 身份与定位\n- 样例\n',
      'ses_chatMember1.md': '# 智囊团 · 成员 1（lead）简报\n## 用户目标\n- 样例\n',
      'ses_chatMember2.entry.md': '',
      'ses_entryonly.entry.md': '# 外部顾问（lead）\n',
      'ses_emptyMD.md': '',
      'ses_emptyMD.entry.md': '# 空头衔回退\n',
      'ses_work01.md': '# UI/产品招聘负责人（角色与边界）\n',
    };
    for (const [name, body] of Object.entries(leadFixtures)) {
      await fs.writeFile(path.join(dataDir, 'leads', name), body, 'utf8');
    }
    // Seed orphan temp fixtures before the service starts to verify the
    // startup sweep end-to-end. All are inside this temporary fixture store.
    const deadPid = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
    assert.ok(Number.isInteger(deadPid) && deadPid > 0, 'could not obtain a dead fixture pid');
    const oldTime = new Date(Date.now() - 60 * 60_000);
    const staleOrphan = `rooms.json.${deadPid}.0badf00d.tmp`;
    const freshOrphan = `rooms.json.${deadPid}.feedface.tmp`;
    const liveOrphan = `rooms.json.${process.pid}.cafebabe.tmp`;
    const keptFixtures = [
      'rooms.json.tmp',
      'rooms.json.keep',
      `rooms.json.${deadPid}.nothex.tmp`,
      `wake-state.json.${deadPid}.deadbeef.tmp`,
    ];
    const initialRooms = JSON.stringify({ v: 1, rooms: [] }, null, 2);
    await fs.writeFile(path.join(dataDir, 'rooms.json'), initialRooms, 'utf8');
    for (const name of [staleOrphan, freshOrphan, liveOrphan, ...keptFixtures]) {
      await fs.writeFile(path.join(dataDir, name), 'orphan-fixture', 'utf8');
    }
    await fs.utimes(path.join(dataDir, staleOrphan), oldTime, oldTime);
    await fs.utimes(path.join(dataDir, liveOrphan), oldTime, oldTime);
    // 0.4.2 integration (#62 + A1): the same startup sweep also covers orphan
    // temp files in the runtime telemetry directory written by the shared
    // atomic-write helper (service) and the plugin's inline atomic write.
    const runtimeDir = path.join(dataDir, 'runtime');
    await fs.mkdir(runtimeDir, { recursive: true });
    const staleRuntimeOrphan = `plugin-status.json.${deadPid}.0badf00d.tmp`;
    const freshRuntimeOrphan = `plugin-status.json.${deadPid}.feedface.tmp`;
    const liveRuntimeOrphan = `plugin-status.json.${process.pid}.cafebabe.tmp`;
    const keptRuntimeFixtures = [
      `plugin-status.json.${deadPid}.nothex.tmp`,
      `wake-state.json.${deadPid}.deadbeef.tmp`,
    ];
    for (const name of [staleRuntimeOrphan, freshRuntimeOrphan, liveRuntimeOrphan, ...keptRuntimeFixtures]) {
      await fs.writeFile(path.join(runtimeDir, name), 'orphan-fixture', 'utf8');
    }
    await fs.utimes(path.join(runtimeDir, staleRuntimeOrphan), oldTime, oldTime);
    await fs.utimes(path.join(runtimeDir, liveRuntimeOrphan), oldTime, oldTime);
    orphanFixtures = {
      staleOrphan,
      freshOrphan,
      liveOrphan,
      keptFixtures,
      initialRooms,
      runtimeDir,
      staleRuntimeOrphan,
      freshRuntimeOrphan,
      liveRuntimeOrphan,
      keptRuntimeFixtures,
    };
    // 0.5.2: leftover staging entries from an interrupted bulk delete are
    // best-effort removed at startup without touching real workspace files.
    const stagingFixtureRoom = 'r_stageleftover';
    const stagingFixtureDir = path.join(dataDir, 'workspace', stagingFixtureRoom, '.bulk-delete-999-deadbeef');
    await fs.mkdir(stagingFixtureDir, { recursive: true });
    await fs.writeFile(path.join(stagingFixtureDir, 'd_leftover.md'), 'leftover', 'utf8');
    const stagingKeptFile = path.join(dataDir, 'workspace', stagingFixtureRoom, 'keep.txt');
    await fs.writeFile(stagingKeptFile, 'keep', 'utf8');
    dummy = startDummyHost();
    const dummyPort = await listen(dummy.server);
    const servicePort = await freePort();
    const callbackUrl = `http://127.0.0.1:${dummyPort}`;
    service = startService({ port: servicePort, callbackUrl, dataDir });
    api = createClient(`http://127.0.0.1:${servicePort}`);

    await waitForHealth(api, service);

    await check('startup sweep removes only stale dead-owner rooms.json temp fixtures', async () => {
      const names = await fs.readdir(dataDir);
      assert.equal(names.includes(orphanFixtures.staleOrphan), false, 'stale dead-owner temp must be removed');
      assert.equal(names.includes(orphanFixtures.freshOrphan), true, 'fresh dead-owner temp must be kept');
      assert.equal(names.includes(orphanFixtures.liveOrphan), true, 'live-owner temp must be kept');
      for (const name of orphanFixtures.keptFixtures) {
        assert.equal(names.includes(name), true, `non-matching ${name} must be kept`);
      }
      assert.equal(
        await fs.readFile(path.join(dataDir, 'rooms.json'), 'utf8'),
        orphanFixtures.initialRooms,
        'valid rooms.json data must not be touched by cleanup',
      );
    });

    await check('startup sweep also covers stale dead-owner runtime plugin-status temp fixtures', async () => {
      const names = await fs.readdir(orphanFixtures.runtimeDir);
      assert.equal(names.includes(orphanFixtures.staleRuntimeOrphan), false, 'stale dead-owner runtime temp must be removed');
      assert.equal(names.includes(orphanFixtures.freshRuntimeOrphan), true, 'fresh dead-owner runtime temp must be kept');
      assert.equal(names.includes(orphanFixtures.liveRuntimeOrphan), true, 'live-owner runtime temp must be kept');
      for (const name of orphanFixtures.keptRuntimeFixtures) {
        assert.equal(names.includes(name), true, `non-matching runtime ${name} must be kept`);
      }
      // The service stamped its A1 `service` block through the shared
      // atomic-write helper: valid JSON, no temp file left behind.
      const status = JSON.parse(await fs.readFile(path.join(orphanFixtures.runtimeDir, 'plugin-status.json'), 'utf8'));
      assert.equal(status.schema, 1);
      assert.equal(status.service.runtimeVersion, REPO_VERSION);
      assert.ok(typeof status.service.updatedAt === 'number' && status.service.updatedAt > 0);
      assert.ok(typeof status.service.startedAt === 'number' && status.service.startedAt > 0);
      const unexpected = names.filter((name) => ![
        'plugin-status.json',
        orphanFixtures.freshRuntimeOrphan,
        orphanFixtures.liveRuntimeOrphan,
        ...orphanFixtures.keptRuntimeFixtures,
      ].includes(name));
      assert.deepEqual(unexpected, [], 'runtime/ contains no unexpected files after startup (no temp left by the A1 write)');
    });

    await check('startup sweep removes bulk-delete staging leftovers only', async () => {
      assert.equal(await pathExists(stagingFixtureDir), false, 'staging leftover directory must be removed at startup');
      assert.equal(await fs.readFile(stagingKeptFile, 'utf8'), 'keep', 'real workspace files must be kept');
    });

    await check('GET /health -> 200 {ok:true,version:1,serviceVersion}', async () => {
      const response = await api('GET', '/health');
      assertStatus(response, 200);
      // 0.4.2 H2 (#57): `version` stays the store schema 1; `serviceVersion`
      // is the running package version.
      assert.deepEqual(response.json, { ok: true, version: 1, serviceVersion: REPO_VERSION });
    });

    await check('GET /health without bearer -> 401', async () => {
      const response = await api('GET', '/health', { auth: false });
      assertStatus(response, 401);
      assert.equal(typeof response.json?.error, 'string', `expected JSON error body, got ${response.text}`);
    });

    await check('GET /state starts empty', async () => {
      const response = await api('GET', '/state');
      assertStatus(response, 200);
      assert.equal(response.json?.version, 1);
      assert.equal(response.json?.storage, dataDir);
      assert.deepEqual(response.json?.rooms, []);
      const wake = response.json?.wake;
      assert.ok(wake, 'missing wake view');
      assert.equal(wake.limit, 120);
      assert.equal(wake.used, 0);
      assert.equal(wake.skipped, 0);
      assert.deepEqual(wake.agent, { used: 0, limit: 100 });
      assert.deepEqual(wake.agentRooms, { limit: 40, used: {} });
      assert.deepEqual(wake.human, { used: 0, limit: 10 });
      assert.deepEqual(wake.force, { used: 0, limit: 10 });
      assert.deepEqual(wake.total, { used: 0, limit: 120 });
      assert.deepEqual(wake.hostPrompt, {
        used: 0,
        limit: 60,
        windowMs: 3_600_000,
        nextAt: null,
        resetAt: null,
        limited: false,
        observedLimitAt: null,
      });
      assert.ok(wake.quota && Number.isFinite(wake.quota.asOf), 'missing quota snapshot in /state');
      assert.deepEqual({ ...wake.quota, asOf: 0 }, {
        asOf: 0,
        warnPercent: 80,
        hostPrompt: {
          used: 0,
          limit: 60,
          windowMs: 3_600_000,
          remaining: 60,
          nextAt: null,
          resetAt: null,
          limited: false,
          observedLimitAt: null,
        },
        pools: {
          agent: { used: 0, limit: 100, remaining: 100, percent: 0, full: false },
          human: { used: 0, limit: 10, remaining: 10, percent: 0, full: false },
          force: { used: 0, limit: 10, remaining: 10, percent: 0, full: false },
          total: { used: 0, limit: 120 },
        },
        rooms: {},
        overallLevel: 'ok',
        queued: { mentions: 0, nextAt: null, hostLimited: false },
        guidance: { level: 'normal', text: null },
      });
      assert.deepEqual(wake.pending, []);
      assert.ok(Number.isFinite(wake.resetAt) && wake.resetAt > Date.now(), `unexpected resetAt: ${wake.resetAt}`);
      assert.ok(Array.isArray(response.json?.leads), 'missing leads in /state');
      assert.ok(response.json.leads.includes('ses_aaaa'), 'the test lead ses_aaaa is missing');
      assert.ok(response.json.leads.includes('ses_bbbb'), 'the test lead ses_bbbb is missing');
      assert.equal(response.text.includes('ses_aaaa'), true, '/state retains leads needed by local Panel addressing');
      assert.ok(String(response.json?.leadsDir).includes('leads'), `unexpected leadsDir: ${response.json?.leadsDir}`);
    });

    await check('S1-B: /state leadEntries derive labels from the leads directory', async () => {
      const response = await api('GET', '/state');
      assertStatus(response, 200);
      const leads = response.json?.leads;
      assert.ok(Array.isArray(leads), 'leads must stay a string array');
      assert.equal(
        leads.filter((id) => id === 'ses_chatHr01').length,
        2,
        'leads keeps the historical duplicate .md/.entry.md ids',
      );
      const entries = response.json?.leadEntries;
      assert.ok(Array.isArray(entries), 'missing leadEntries in /state');
      const expectedLabels = {
        ses_chatHr01: '招聘人事负责人',
        ses_chatHaimeng: '海梦',
        ses_chatPmo: '产品项目管理（PMO）',
        ses_chatChair: '智囊团议事长',
        ses_chatRedx: '红方 X',
        ses_chatMember1: '智囊团 · 成员 1',
        ses_chatMember2: '',
        ses_entryonly: '外部顾问',
        ses_emptyMD: '空头衔回退',
        ses_work01: 'UI/产品招聘负责人',
        ses_aaaa: 'Lead',
        ses_bbbb: 'Lead',
        ses_lead: 'Lead',
        ses_worker: 'Lead',
      };
      const expectedIds = Object.keys(expectedLabels).sort();
      assert.deepEqual(
        entries.map((entry) => entry.id),
        expectedIds,
        'leadEntries must be unique and sorted by id ascending',
      );
      for (const entry of entries) {
        assert.deepEqual(Object.keys(entry).sort(), ['id', 'label']);
        assert.equal(entry.label, expectedLabels[entry.id], `unexpected label for ${entry.id}`);
      }
      assert.equal(response.text.includes('ses_chatHr01'), true, 'local /state must keep lead ids addressable');
    });

    await check('S1-B: /state leadEntries fall back to empty when the leads dir is missing', async () => {
      const missingDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-leads-missing-'));
      const port = await freePort();
      const isolated = startService({ port, callbackUrl: 'http://127.0.0.1:1', dataDir: missingDataDir });
      const isolatedApi = createClient(`http://127.0.0.1:${port}`);
      try {
        await waitForHealth(isolatedApi, isolated);
        const state = await isolatedApi('GET', '/state');
        assertStatus(state, 200);
        assert.deepEqual(state.json?.leads, []);
        assert.deepEqual(state.json?.leadEntries, []);
        assert.equal(state.json?.leadsDir, null);
      } finally {
        await stopChild(isolated.child);
        await fs.rm(missingDataDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });

    await check('POST /rooms {name:"build"} -> room with 0 members', async () => {
      const response = await api('POST', '/rooms', { body: { name: 'build' } });
      assertStatus(response, 200);
      const room = response.json?.room;
      assert.ok(room, `missing room in ${response.text}`);
      assert.equal(room.name, 'build');
      assert.equal(room.notify, 'mentions');
      assert.deepEqual(room.members, []);
      assert.equal(room.leadSessionId, null, 'a newly created room has no lead address to preserve');
      assert.equal(Object.hasOwn(room, 'sessionId'), false, 'room creation response does not expose an unrelated session address');
      assert.doesNotMatch(response.text, /ses_[A-Za-z0-9]+/, 'empty-room creation response has no session address to preserve');
      assert.ok(typeof room.id === 'string' && room.id.startsWith('r_'), `unexpected room id: ${room.id}`);
      assert.ok(Number.isFinite(room.createdAt), 'missing createdAt');
      created.roomId = room.id;
    });

    await check('POST /rooms duplicate name -> 409', async () => {
      const response = await api('POST', '/rooms', { body: { name: 'build' } });
      assertStatus(response, 409);
      assert.equal(typeof response.json?.error, 'string', `expected JSON error body, got ${response.text}`);
    });

    await check('POST join ses_aaaa as frontend -> added true, one member', async () => {
      const response = await api('POST', `/rooms/${roomId()}/join`, {
        body: { sessionId: 'ses_aaaa', handle: 'frontend' },
      });
      assertStatus(response, 200);
      assert.equal(response.json?.added, true);
      assert.equal(response.json?.member?.sessionId, 'ses_aaaa');
      assert.equal(response.json?.member?.handle, 'frontend');
      assert.equal(response.json?.room?.members?.length, 1);
      assert.equal(response.json?.room?.members?.[0]?.handle, 'frontend');
      assert.equal(response.json.room.members[0].sessionId, 'ses_aaaa', 'local join response retains the address needed by the Panel');
      assert.equal(response.json.member.sessionId, 'ses_aaaa', 'local join member.sessionId is retained');
    });

    await check('POST join ses_aaaa again as frontend -> added false', async () => {
      const response = await api('POST', `/rooms/${roomId()}/join`, {
        body: { sessionId: 'ses_aaaa', handle: 'frontend' },
      });
      assertStatus(response, 200);
      assert.equal(response.json?.added, false);
      assert.equal(response.json?.member?.handle, 'frontend');
      assert.equal(response.json?.room?.members?.length, 1);
    });

    await check('POST join ses_bbbb as backend -> added true, two members', async () => {
      const response = await api('POST', `/rooms/${roomId()}/join`, {
        body: { sessionId: 'ses_bbbb', handle: 'backend' },
      });
      assertStatus(response, 200);
      assert.equal(response.json?.added, true);
      assert.equal(response.json?.member?.handle, 'backend');
      assert.equal(response.json?.room?.members?.length, 2);
    });

    await check('POST join of a session that is not a lead -> 403', async () => {
      const response = await api('POST', `/rooms/${roomId()}/join`, {
        body: { sessionId: 'ses_nolead', handle: 'nolead' },
      });
      assertStatus(response, 403);
      assert.match(String(response.json?.error), /marked as a lead/);

      const state = await api('GET', '/state');
      const room = state.json?.rooms?.find((entry) => entry.id === roomId());
      assert.ok(room, 'room missing from /state');
      assert.ok(
        !room.members.some((member) => member.sessionId === 'ses_nolead'),
        'a refused join must not add a member',
      );
    });

    await check('POST join into an agent-led room -> 403, membership unchanged', async () => {
      const storeFile = path.join(dataDir, 'rooms.json');
      const store = JSON.parse(await fs.readFile(storeFile, 'utf8'));
      const base = Date.now() - 1_000;
      store.rooms.push({
        id: 'r_agentled1',
        name: 'agent-led',
        createdAt: base,
        createdBy: 'ses_lead',
        owner: 'bridge',
        leadSessionId: 'ses_lead',
        notify: 'mentions',
        members: [
          { sessionId: 'ses_lead', handle: 'bridge', joinedAt: base, lastReadAt: base },
          { sessionId: 'ses_worker', handle: 'worker', joinedAt: base + 1, lastReadAt: base },
        ],
      });
      await fs.writeFile(storeFile, JSON.stringify(store, null, 2), 'utf8');
      await fs.writeFile(
        path.join(dataDir, 'messages', 'r_agentled1.jsonl'),
        `${JSON.stringify({
          v: 1,
          id: 'm_agentled1',
          roomId: 'r_agentled1',
          ts: base,
          author: { kind: 'system', handle: 'rooms' },
          text: 'Room created by @bridge.',
          mentions: [],
          silent: true,
        })}\n`,
        'utf8',
      );

      const denied = await api('POST', '/rooms/r_agentled1/join', {
        body: { sessionId: 'ses_aaaa', handle: 'frontend' },
      });
      assertStatus(denied, 403);
      assert.match(String(denied.json?.error), /Only the room lead \(@bridge\) can add agents\./);

      const afterDenied = JSON.parse(await fs.readFile(storeFile, 'utf8'));
      const unchanged = afterDenied.rooms.find((entry) => entry.id === 'r_agentled1');
      assert.equal(unchanged.members.length, 2, 'a refused join must not add a member');

      const left = await api('POST', '/rooms/r_agentled1/leave', { body: { sessionId: 'ses_lead' } });
      assertStatus(left, 200);
      assert.equal(left.json?.removed, true);

      const afterLeave = JSON.parse(await fs.readFile(storeFile, 'utf8'));
      const promoted = afterLeave.rooms.find((entry) => entry.id === 'r_agentled1');
      assert.equal(promoted.owner, 'worker');
      assert.equal(promoted.leadSessionId, 'ses_worker');
      assert.equal(promoted.members.length, 1);
      assert.equal(promoted.members[0].sessionId, 'ses_worker');
    });

    await check('POST post as user -> author.kind user, targets backend', async () => {
      const response = await api('POST', `/rooms/${roomId()}/post`, {
        body: { text: 'please check @backend' },
      });
      assertStatus(response, 200);
      const message = response.json?.message;
      assert.ok(message, `missing message in ${response.text}`);
      assert.equal(message.author?.kind, 'user');
      assert.equal(message.text, 'please check @backend');
      assert.ok(Array.isArray(message.mentions) && message.mentions.includes('backend'), `mentions=${JSON.stringify(message.mentions)}`);
      assert.ok(Array.isArray(response.json?.targets) && response.json.targets.includes('backend'), `targets=${JSON.stringify(response.json?.targets)}`);
      created.userMessageId = message.id;
    });

    await check('GET messages limit=200 has joins + user message; after=lastId empty', async () => {
      const response = await api('GET', `/rooms/${roomId()}/messages?limit=200`);
      assertStatus(response, 200);
      const messages = response.json?.messages;
      assert.ok(Array.isArray(messages), `missing messages in ${response.text}`);
      assert.ok(messages.length >= 3, `expected at least 3 messages, got ${messages.length}`);
      const joins = messages.filter((message) => message.author?.kind === 'system' && String(message.text).includes('joined the room'));
      assert.ok(joins.length >= 2, `expected two join system messages, got ${joins.length}`);
      assert.equal(messages.filter((message) => message.id === created.userMessageId).length, 1);
      assert.equal(messages.at(-1)?.id, created.userMessageId);
      assert.equal(response.json?.lastId, created.userMessageId);
      assert.equal(response.json?.truncated, false);
      created.lastId = response.json.lastId;

      const after = await api('GET', `/rooms/${roomId()}/messages?after=${encodeURIComponent(created.lastId)}&limit=200`);
      assertStatus(after, 200);
      assert.deepEqual(after.json?.messages, []);
      assert.equal(after.json?.lastId, created.lastId);
      assert.equal(after.json?.truncated, false);
    });

    await check('messages?mention=user finds an agent @user message; /state exposes lastMentionAt', async () => {
      const ts = Date.now();
      const message = {
        v: 1,
        id: 'm_humanmention1',
        roomId: roomId(),
        ts,
        author: { kind: 'agent', sessionId: 'ses_aaaa', handle: 'frontend' },
        text: '@user please decide',
        mentions: ['user'],
      };
      await fs.appendFile(
        path.join(dataDir, 'messages', `${roomId()}.jsonl`),
        `${JSON.stringify(message)}\n`,
        'utf8',
      );

      const systemMessage = {
        v: 1,
        id: 'm_humanmention_system',
        roomId: roomId(),
        ts: ts + 1,
        author: { kind: 'system', handle: 'rooms' },
        text: '@user joined the room.',
        mentions: [],
      };
      await fs.appendFile(
        path.join(dataDir, 'messages', `${roomId()}.jsonl`),
        `${JSON.stringify(systemMessage)}\n`,
        'utf8',
      );

      const filtered = await api('GET', `/rooms/${roomId()}/messages?mention=user&limit=200`);
      assertStatus(filtered, 200);
      assert.ok(
        filtered.json?.messages?.some((entry) => entry.id === message.id),
        `mention filter missed the seeded message: ${filtered.text}`,
      );
      assert.ok(
        !filtered.json?.messages?.some((entry) => entry.id === systemMessage.id),
        'a system line must not count as a message addressed to the human',
      );
      assert.ok(
        filtered.json.messages.every((entry) => entry.author?.kind !== 'user'),
        'the mention filter must only return messages addressed to the human',
      );

      const state = await api('GET', '/state');
      const room = state.json?.rooms?.find((entry) => entry.id === roomId());
      assert.equal(room?.lastMentionAt, ts, `lastMentionAt=${room?.lastMentionAt}, expected ${ts}`);
    });

    await check('wake attempt against failing host callback does not kill service', async () => {
      await sleep(WAKE_WAIT_MS);

      const health = await api('GET', '/health');
      assertStatus(health, 200);
      assert.deepEqual(health.json, { ok: true, version: 1, serviceVersion: REPO_VERSION });

      const sends = dummy.calls.filter((call) => call.method === 'sessions.send');
      assert.ok(sends.length >= 1, `dummy callback never saw sessions.send; calls=${JSON.stringify(dummy.calls)}`);
      const wakeFailed = dummy.calls.filter((call) => call.method === 'panels.emit' && call.topic === 'wake-failed');
      assert.ok(wakeFailed.length >= 1, `dummy callback never saw a wake-failed emit; calls=${JSON.stringify(dummy.calls)}`);
    });

    await check('PATCH notify "all" -> room.notify all', async () => {
      const response = await api('PATCH', `/rooms/${roomId()}`, { body: { notify: 'all' } });
      assertStatus(response, 200);
      assert.equal(response.json?.room?.notify, 'all');
      assert.equal(response.json?.room?.name, 'build');
    });

    await check('PATCH name "build-2" -> renamed', async () => {
      const response = await api('PATCH', `/rooms/${roomId()}`, { body: { name: 'build-2' } });
      assertStatus(response, 200);
      assert.equal(response.json?.room?.name, 'build-2');
      assert.equal(response.json?.room?.notify, 'all');
    });

    await check('POST /rooms creates a second room "ops"', async () => {
      const response = await api('POST', '/rooms', { body: { name: 'ops' } });
      assertStatus(response, 200);
      assert.equal(response.json?.room?.name, 'ops');
      assert.ok(response.json?.room?.id, `missing room id in ${response.text}`);
      created.opsRoomId = response.json.room.id;
    });

    await check('PATCH /rooms/ops name "build-2" -> 409 duplicate', async () => {
      assert.ok(created.opsRoomId, 'second room id unavailable');
      const response = await api('PATCH', `/rooms/${created.opsRoomId}`, { body: { name: 'build-2' } });
      assertStatus(response, 409);
      assert.equal(typeof response.json?.error, 'string', `expected JSON error body, got ${response.text}`);
    });

    await check('POST leave ses_bbbb -> removed true', async () => {
      const response = await api('POST', `/rooms/${roomId()}/leave`, { body: { sessionId: 'ses_bbbb' } });
      assertStatus(response, 200);
      assert.equal(response.json?.removed, true);
      assert.equal(response.json?.members?.length, 1);
      assert.equal(response.json?.members?.[0]?.sessionId, 'ses_aaaa');
      assert.deepEqual(response.json.members.map((entry) => entry.sessionId), ['ses_aaaa'], 'local leave response retains remaining addressing fields');
      assert.equal(response.text.includes('ses_aaaa'), true, 'local leave returns sessionId for remaining members');
      assert.equal(response.text.includes('[SESSION_ID]'), false, 'local leave sessionId fields are preserved, not scrubbed');
    });

    await check('POST leave ses_bbbb again -> removed false', async () => {
      const response = await api('POST', `/rooms/${roomId()}/leave`, { body: { sessionId: 'ses_bbbb' } });
      assertStatus(response, 200);
      assert.equal(response.json?.removed, false);
      assert.equal(response.json?.members?.length, 1);
    });

    await check('POST /rooms/:id/docs creates a workspace document', async () => {
      const response = await api('POST', `/rooms/${roomId()}/docs`, {
        body: {
          title: 'API migration',
          content: '# API migration\n\nMove `/v1` to `/v2`.\n',
        },
      });
      assertStatus(response, 200);
      const doc = response.json?.doc;
      assert.ok(doc, `missing doc in ${response.text}`);
      assert.match(doc.id, /^d_[a-z0-9_]+$/);
      assert.equal(doc.title, 'API migration');
      assert.equal(doc.format, 'markdown');
      assert.equal(doc.rev, 1);
      assert.equal(doc.bytes, Buffer.byteLength('# API migration\n\nMove `/v1` to `/v2`.\n'));
      assert.equal(doc.author.kind, 'user');
      assert.equal(doc.author.handle, 'you');
      created.docId = doc.id;

      const state = await api('GET', '/state');
      const room = state.json?.rooms?.find((entry) => entry.id === roomId());
      assert.equal(room?.docCount, 1, 'state should count workspace documents');
    });

    await check('GET /rooms/:id/docs lists metadata without bodies', async () => {
      const response = await api('GET', `/rooms/${roomId()}/docs`);
      assertStatus(response, 200);
      assert.equal(response.json?.docs?.length, 1);
      assert.equal(response.json?.docs?.[0]?.id, created.docId);
      assert.equal(response.json?.docs?.[0]?.title, 'API migration');
      assert.ok(!('content' in response.json.docs[0]), 'the list should not load document bodies');
    });

    await check('GET /rooms/:id/docs/:docId returns the body', async () => {
      assert.ok(created.docId, 'document id unavailable');
      const response = await api('GET', `/rooms/${roomId()}/docs/${created.docId}`);
      assertStatus(response, 200);
      assert.equal(response.json?.doc?.id, created.docId);
      assert.match(String(response.json?.content), /Move `\/v1` to `\/v2`/);
    });

    await check('PATCH /rooms/:id/docs/:docId updates and bumps revision', async () => {
      assert.ok(created.docId, 'document id unavailable');
      const response = await api('PATCH', `/rooms/${roomId()}/docs/${created.docId}`, {
        body: {
          title: 'API migration v2',
          content: 'Approved.\n',
          summary: 'Approved plan',
        },
      });
      assertStatus(response, 200);
      assert.equal(response.json?.doc?.title, 'API migration v2');
      assert.equal(response.json?.doc?.rev, 2);
      assert.equal(response.json?.doc?.summary, 'Approved plan');
      assert.equal(response.json?.doc?.updatedBy?.kind, 'user');
    });

    await check('document events and user posts carry revision snapshots', async () => {
      assert.ok(created.docId, 'document id unavailable');
      const messages = await api('GET', `/rooms/${roomId()}/messages?limit=200`);
      assertStatus(messages, 200);
      const createdEvent = messages.json?.messages?.find((entry) => (
        entry.author?.kind === 'system' && String(entry.text).includes('added by the user')
      ));
      assert.ok(createdEvent, `document create event missing: ${messages.text}`);
      assert.equal(createdEvent.docRefs?.[0]?.rev, 1);
      const updatedEvent = messages.json.messages.find((entry) => (
        entry.author?.kind === 'system' && String(entry.text).includes('updated by the user')
      ));
      assert.ok(updatedEvent, `document update event missing: ${messages.text}`);
      assert.equal(updatedEvent.docRefs?.[0]?.id, created.docId);
      assert.equal(updatedEvent.docRefs?.[0]?.rev, 2);
      assert.match(String(updatedEvent.text), /rev 2/);

      const posted = await api('POST', `/rooms/${roomId()}/post`, {
        body: {
          text: `See ${created.docId} and 《API migration v2》`,
          docs: [created.docId],
        },
      });
      assertStatus(posted, 200);
      const expected = {
        id: created.docId,
        title: 'API migration v2',
        rev: 2,
        bytes: Buffer.byteLength('Approved.\n'),
      };
      assert.deepEqual(posted.json?.docRefs, [expected]);
      assert.deepEqual(posted.json?.message?.docRefs, [expected]);

      const missing = await api('POST', `/rooms/${roomId()}/post`, {
        body: { text: 'Broken reference', docs: ['No such document'] },
      });
      assertStatus(missing, 400);
      assert.match(String(missing.json?.error), /No document matches/);
    });

    await check('POST /rooms/:id/docs duplicate title -> 409', async () => {
      const response = await api('POST', `/rooms/${roomId()}/docs`, {
        body: { title: 'API migration v2', content: 'duplicate' },
      });
      assertStatus(response, 409);
      assert.match(String(response.json?.error), /already exists/);
    });

    await check('GET /rooms/:id/docs no longer leaks a deleted document', async () => {
      assert.ok(created.docId, 'document id unavailable');
      const removed = await api('DELETE', `/rooms/${roomId()}/docs/${created.docId}`);
      assertStatus(removed, 200);
      assert.equal(removed.json?.removed, true);

      const list = await api('GET', `/rooms/${roomId()}/docs`);
      assertStatus(list, 200);
      assert.deepEqual(list.json?.docs, []);

      const missing = await api('GET', `/rooms/${roomId()}/docs/${created.docId}`);
      assertStatus(missing, 404);

      const state = await api('GET', '/state');
      const room = state.json?.rooms?.find((entry) => entry.id === roomId());
      assert.equal(room?.docCount, 0);
    });

    await check('POST /rooms/:id/docs allows the 1000th document and rejects the 1001st', async () => {
      const workspace = path.join(dataDir, 'workspace', roomId());
      const indexPath = path.join(workspace, 'index.json');
      let originalRaw = null;
      try {
        originalRaw = await fs.readFile(indexPath, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      const seed = Array.from({ length: 999 }, (_, index) => ({
        id: `d_seed_${index.toString(36)}`,
        title: `Seed ${index}`,
        format: 'markdown',
        summary: '',
        rev: 1,
        bytes: 0,
        createdAt: 1,
        updatedAt: 1,
        author: { kind: 'user', handle: 'you' },
        updatedBy: { kind: 'user', handle: 'you' },
      }));
      await fs.mkdir(workspace, { recursive: true });
      await fs.writeFile(indexPath, JSON.stringify({ v: 1, docs: seed }, null, 2), 'utf8');
      let createdId = null;
      try {
        const allowed = await api('POST', `/rooms/${roomId()}/docs`, {
          body: { title: 'The 1000th document', content: 'ok' },
        });
        assertStatus(allowed, 200);
        createdId = allowed.json?.doc?.id;
        assert.ok(createdId, `missing doc id in ${allowed.text}`);
        const indexAtCap = JSON.parse(await fs.readFile(indexPath, 'utf8'));
        assert.equal(indexAtCap.docs.length, 1000, 'the 1000th document should be stored');

        const rejected = await api('POST', `/rooms/${roomId()}/docs`, {
          body: { title: 'The 1001st document', content: 'too many' },
        });
        assertStatus(rejected, 409);
        assert.match(String(rejected.json?.error), /already has 1000 documents/);
        const indexAfter = JSON.parse(await fs.readFile(indexPath, 'utf8'));
        assert.equal(indexAfter.docs.length, 1000, 'the rejected document must not be stored');
      } finally {
        await fs.writeFile(indexPath, originalRaw ?? JSON.stringify({ v: 1, docs: [] }, null, 2), 'utf8');
        if (createdId) await fs.rm(path.join(workspace, `${createdId}.md`), { force: true });
      }
    });

    await check('POST /rooms/:id/tickets creates an assigned ticket and counts it as active', async () => {
      const response = await api('POST', `/rooms/${roomId()}/tickets`, {
        body: {
          title: 'Ship the v2 API',
          description: '# Scope\n\nMove every endpoint and update the docs.',
          priority: 'high',
          assignee: 'frontend',
        },
      });
      assertStatus(response, 200);
      const ticket = response.json?.ticket;
      assert.ok(ticket, `missing ticket in ${response.text}`);
      assert.match(ticket.id, /^t_[a-z0-9_]+$/);
      assert.equal(ticket.num, 1);
      assert.equal(ticket.title, 'Ship the v2 API');
      assert.equal(ticket.status, 'open');
      assert.equal(ticket.priority, 'high');
      assert.equal(ticket.assignee?.sessionId, undefined, 'ticket responses must not expose session ids');
      assert.equal(ticket.assignee?.handle, 'frontend');
      assert.equal(ticket.createdBy?.kind, 'user');
      assert.equal(ticket.createdBy?.handle, 'you');
      assert.equal(ticket.events?.length, 1);
      assert.equal(ticket.events?.[0]?.kind, 'created');
      created.ticketId = ticket.id;

      const state = await api('GET', '/state');
      const room = state.json?.rooms?.find((entry) => entry.id === roomId());
      assert.equal(room?.ticketCount, 1, 'state should count active tickets');
      assert.equal(room?.ticketUpdatedAt, ticket.updatedAt, 'state should expose the ticket revision');

      const thread = await api('GET', `/rooms/${roomId()}/messages?limit=200`);
      const assignment = thread.json?.messages?.findLast((message) => String(message?.text).includes(ticket.id));
      assert.equal(assignment?.author?.kind, 'system');
      assert.ok(assignment?.mentions?.includes('frontend'), 'the assignment should mention the assignee');
      assert.ok(String(assignment?.text).includes('Ticket #1'), `unexpected assignment text: ${assignment?.text}`);
    });

    await check('GET /rooms/:id/tickets lists metadata and counts without bodies', async () => {
      const response = await api('GET', `/rooms/${roomId()}/tickets`);
      assertStatus(response, 200);
      assert.equal(response.json?.tickets?.length, 1);
      assert.equal(response.json?.counts?.total, 1);
      assert.equal(response.json?.counts?.active, 1);
      assert.equal(response.json?.tickets?.[0]?.id, created.ticketId);
      assert.equal(response.json?.tickets?.[0]?.lastEvent?.kind, 'created');
      assert.ok(
        !('description' in response.json.tickets[0]),
        'the ticket list should not load descriptions',
      );
      assert.ok(!('events' in response.json.tickets[0]), 'the ticket list should not load histories');
    });

    await check('GET /rooms/:id/tickets/:id returns the description and full history', async () => {
      assert.ok(created.ticketId, 'ticket id unavailable');
      const response = await api('GET', `/rooms/${roomId()}/tickets/${created.ticketId}`);
      assertStatus(response, 200);
      assert.equal(response.json?.ticket?.id, created.ticketId);
      assert.match(String(response.json?.ticket?.description), /Move every endpoint/);
      assert.equal(response.json?.ticket?.events?.length, 1);
    });

    await check('PATCH a ticket status and note appends history; the signal stays silent', async () => {
      assert.ok(created.ticketId, 'ticket id unavailable');
      const response = await api('PATCH', `/rooms/${roomId()}/tickets/${created.ticketId}`, {
        body: { status: 'doing', comment: 'Picked up in the sprint.' },
      });
      assertStatus(response, 200);
      const ticket = response.json?.ticket;
      assert.equal(ticket?.status, 'doing');
      assert.equal(ticket?.events?.length, 3);
      assert.equal(ticket?.events?.at(-2)?.kind, 'status');
      assert.equal(ticket?.events?.at(-1)?.kind, 'comment');
      assert.equal(ticket?.events?.at(-1)?.by?.handle, 'you');

      const thread = await api('GET', `/rooms/${roomId()}/messages?limit=200`);
      const signal = thread.json?.messages?.at(-1);
      assert.equal(signal?.topic, 'ticket');
      assert.equal(signal?.silent, true, 'ticket changes should not wake the room');
      assert.ok(String(signal?.text).includes('Ticket #1'));
    });

    await check('PATCH a ticket assignee rejects non-members, accepts the user, and "none" clears the owner', async () => {
      assert.ok(created.ticketId, 'ticket id unavailable');
      const unknown = await api('PATCH', `/rooms/${roomId()}/tickets/${created.ticketId}`, {
        body: { assignee: 'ghost' },
      });
      assertStatus(unknown, 400);
      assert.match(String(unknown.json?.error), /must be a room member/);

      const toUser = await api('PATCH', `/rooms/${roomId()}/tickets/${created.ticketId}`, {
        body: { assignee: 'user' },
      });
      assertStatus(toUser, 200);
      assert.equal(toUser.json?.ticket?.assignee?.sessionId, undefined);
      assert.equal(toUser.json?.ticket?.assignee?.handle, 'you');
      assert.equal(toUser.json?.ticket?.events?.at(-1)?.kind, 'assigned');
      assert.equal(toUser.json?.ticket?.events?.at(-1)?.text, 'Assigned to the user.');

      const thread = await api('GET', `/rooms/${roomId()}/messages?limit=200`);
      const assignment = thread.json?.messages?.at(-1);
      assert.equal(assignment?.author?.kind, 'system');
      assert.ok(String(assignment?.text).includes('assigned to the user'), `unexpected assignment text: ${assignment?.text}`);
      assert.deepEqual(assignment?.mentions, [], 'assigning to the user must not wake anyone');

      const cleared = await api('PATCH', `/rooms/${roomId()}/tickets/${created.ticketId}`, {
        body: { assignee: 'none' },
      });
      assertStatus(cleared, 200);
      assert.equal(cleared.json?.ticket?.assignee, null);
      assert.equal(cleared.json?.ticket?.events?.at(-1)?.kind, 'unassigned');
    });

    await check('PATCH a ticket done drops the active count but keeps it listed', async () => {
      assert.ok(created.ticketId, 'ticket id unavailable');
      const response = await api('PATCH', `/rooms/${roomId()}/tickets/${created.ticketId}`, {
        body: { status: 'done' },
      });
      assertStatus(response, 200);
      assert.equal(response.json?.ticket?.status, 'done');

      const list = await api('GET', `/rooms/${roomId()}/tickets`);
      assertStatus(list, 200);
      assert.equal(list.json?.counts?.total, 1);
      assert.equal(list.json?.counts?.active, 0);
      assert.equal(list.json?.tickets?.[0]?.status, 'done');

      const state = await api('GET', '/state');
      const room = state.json?.rooms?.find((entry) => entry.id === roomId());
      assert.equal(room?.ticketCount, 0);
      assert.equal(room?.ticketUpdatedAt, response.json?.ticket?.updatedAt);
    });

    await check('POST /rooms/:id/tickets rejects a blank title and an unknown priority', async () => {
      const blank = await api('POST', `/rooms/${roomId()}/tickets`, { body: { title: '   ' } });
      assertStatus(blank, 400);
      assert.match(String(blank.json?.error), /title is required/);

      const badPriority = await api('POST', `/rooms/${roomId()}/tickets`, {
        body: { title: 'Unassigned task', priority: 'whenever' },
      });
      assertStatus(badPriority, 400);
      assert.match(String(badPriority.json?.error), /Priority must be one of/);
    });

    await check('POST /rooms/:id/wake validates the room, method, session and membership', async () => {
      const unknown = await api('POST', '/rooms/r_missing/wake', { body: { sessionId: 'ses_aaaa' } });
      assertStatus(unknown, 404);
      const wrongMethod = await api('GET', `/rooms/${roomId()}/wake`);
      assertStatus(wrongMethod, 404);
      const blank = await api('POST', `/rooms/${roomId()}/wake`, { body: {} });
      assertStatus(blank, 400);
      assert.match(String(blank.json?.error), /sessionId is required/);
      const foreign = await api('POST', `/rooms/${roomId()}/wake`, { body: { sessionId: 'ses_nothere' } });
      assertStatus(foreign, 400);
      assert.match(String(foreign.json?.error), /not a member of this room/);
    });

    await check('POST /rooms invalid JSON -> 400 with error field', async () => {
      const response = await api('POST', '/rooms', { body: '{ this is not json', raw: true });
      assertStatus(response, 400);
      assert.equal(typeof response.json?.error, 'string', `expected JSON error body, got ${response.text}`);
    });

    await check('GET /quota is read-only, desensitized, and scoped to one room when asked', async () => {
      const beforeCalls = dummy.calls.length;
      const state = await api('GET', '/state');
      assertStatus(state, 200);
      const wakeQuota = state.json?.wake?.quota;
      assert.ok(wakeQuota && Number.isFinite(wakeQuota.asOf), '/state has no wake.quota');
      const quota = await api('GET', '/quota');
      assertStatus(quota, 200);
      assert.deepEqual({ ...quota.json, asOf: 0 }, { ...wakeQuota, asOf: 0 });
      assert.equal(JSON.stringify(quota.json).includes('ses_'), false, 'GET /quota leaked a session id');
      assert.equal(JSON.stringify(quota.json).includes(TOKEN), false, 'GET /quota leaked the service token');
      assert.ok(quota.json?.rooms && Object.keys(quota.json.rooms).length >= 1, 'GET /quota has no room entries');
      const scoped = await api('GET', `/quota?room=${encodeURIComponent(roomId())}`);
      assertStatus(scoped, 200);
      assert.deepEqual(Object.keys(scoped.json?.rooms ?? {}), [roomId()]);
      assert.equal(JSON.stringify(scoped.json).includes('ses_'), false);
      const missing = await api('GET', '/quota?room=r_missing');
      assertStatus(missing, 404);
      const noAuth = await api('GET', '/quota', { auth: false });
      assertStatus(noAuth, 401);
      assert.equal(dummy.calls.length, beforeCalls, 'GET /quota must not call the host');
      const disk = JSON.parse(await fs.readFile(path.join(dataDir, 'wake-state.json'), 'utf8'));
      assert.equal(disk.quota?.hostPrompt?.limit, 60);
      assert.equal(disk.quota?.overallLevel, wakeQuota.overallLevel);
    });

    await check('H1 notices stay flagged through state, room messages and the sync endpoint', async () => {
      const notice = {
        v: 1,
        id: 'm_notice_service',
        roomId: roomId(),
        ts: Date.now(),
        author: { kind: 'system', handle: 'rooms' },
        text: '[唤醒排队] 1 条提及排队：这不是已送达；在拥有该房间的电脑面板点「Wake now」会改用 force 池尝试。',
        mentions: [],
        silent: true,
        notice: true,
      };
      await fs.appendFile(
        path.join(dataDir, 'messages', `${roomId()}.jsonl`),
        `${JSON.stringify(notice)}\n`,
        'utf8',
      );
      const state = await api('GET', '/state');
      assertStatus(state, 200);
      const room = state.json?.rooms?.find((entry) => entry.id === roomId());
      assert.equal(room?.lastMessage?.id, notice.id);
      assert.equal(room?.lastMessage?.notice, true);

      const messages = await api('GET', `/rooms/${roomId()}/messages?limit=1`);
      assertStatus(messages, 200);
      assert.equal(messages.json?.messages?.[0]?.id, notice.id);
      assert.equal(messages.json?.messages?.[0]?.notice, true);

      const shared = await api('PATCH', `/rooms/${roomId()}`, { body: { remote: true } });
      assertStatus(shared, 200);
      const synced = await api('GET', `/sync/rooms/${encodeURIComponent(roomId())}/messages?limit=500`);
      assertStatus(synced, 200);
      const syncedNotice = synced.json?.messages?.find((entry) => entry.id === notice.id);
      assert.ok(syncedNotice, 'notice missing from sync messages');
      assert.equal(syncedNotice.notice, true);
      const plain = synced.json.messages.find((entry) => entry.id === created.userMessageId);
      assert.ok(plain, 'plain user message missing from sync messages');
      assert.equal(plain.notice, undefined);
    });

    await check('sync quota and leader-status endpoints are shared-room only and read-only', async () => {
      const beforeCalls = dummy.calls.length;
      const quota = await api('GET', `/sync/rooms/${encodeURIComponent(roomId())}/quota`);
      assertStatus(quota, 200);
      const q = quota.json;
      assert.ok(q && typeof q === 'object');
      assert.deepEqual(
        Object.keys(q).sort(),
        ['asOf', 'hostPrompt', 'level', 'overallLevel', 'pools', 'queued', 'room', 'warnPercent'],
      );
      assert.ok(['ok', 'warn', 'full', 'host-limit'].includes(q.level));
      assert.equal(q.warnPercent, 80);
      assert.equal(q.hostPrompt.limit, 60);
      assert.equal(q.hostPrompt.windowMs, 3_600_000);
      assert.deepEqual(Object.keys(q.pools).sort(), ['agent', 'force', 'human', 'total']);
      assert.equal(q.pools.agent.limit, 100);
      assert.equal(q.pools.human.limit, 10);
      assert.equal(q.pools.force.limit, 10);
      assert.equal(q.room.agent.limit, 40);
      assert.equal(typeof q.queued.mentions, 'number');
      assert.equal(typeof q.room.queued.mentions, 'number');
      assert.equal(q.queued.reason, null);
      assert.equal(q.room.queued.reason, null);
      const quotaText = JSON.stringify(q);
      for (const forbidden of ['ses_', TOKEN, 'build-2', 'guidance', 'reasons', 'roomId']) {
        assert.equal(quotaText.includes(forbidden), false, `quota leaked ${forbidden}`);
      }

      const leader = await api('GET', `/sync/rooms/${encodeURIComponent(roomId())}/leader-status`);
      assertStatus(leader, 200);
      assert.equal(leader.json, null, 'a user-led room has no agent leader to report');

      assert.equal(dummy.calls.length, beforeCalls, 'sync summary endpoints must not call the host');
      assertStatus(await api('GET', `/sync/rooms/${created.opsRoomId}/quota`), 403);
      assertStatus(await api('GET', `/sync/rooms/${created.opsRoomId}/leader-status`), 403);
      assertStatus(await api('GET', '/sync/rooms/r_missing/quota'), 404);
      assertStatus(await api('GET', '/sync/rooms/r_missing/leader-status'), 404);
      assertStatus(await api('POST', `/sync/rooms/${roomId()}/quota`, { body: {} }), 404);
      assertStatus(await api('GET', `/sync/rooms/${roomId()}/quota`, { auth: false }), 401);
    });

    await check('sync fixtures cover abnormal quota states, #25 leader status and sanitization', async () => {
      const syncDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-sync-fixture-'));
      const now = Date.now();
      const base = now - 60_000;
      const makeRoom = (id, remote = true) => ({
        id,
        name: `Fixture ${id}`,
        createdAt: base,
        createdBy: 'ses_lead',
        owner: 'alpha',
        leadSessionId: 'ses_lead',
        notify: 'mentions',
        ...(remote ? { remote: true } : { remote: false }),
        members: [{ sessionId: 'ses_lead', handle: 'alpha', joinedAt: base + 1, lastReadAt: base + 1 }],
      });
        const roomIds = ['r_sync', 'r_unknown', 'r_other', 'r_unshared'];
      const rooms = [
        makeRoom('r_sync'),
        makeRoom('r_unknown'),
        makeRoom('r_other'),
        makeRoom('r_unshared', false),
      ];
      const statusTs = base + 30_000;
      const messagesByRoom = {
        r_sync: [
          { v: 1, id: 'm_old', roomId: 'r_sync', ts: base + 10_000, author: { kind: 'agent', sessionId: 'ses_lead', handle: 'alpha' }, text: '状态：/Users/private/secret ses_deadbeef | 进展：旧路径 ses_document_body_marker', mentions: [], docRefs: [{ id: 'd_reference', title: 'Ref ses_Ref123', rev: 2, bytes: 19 }], systemWake: { id: 'event:ses_Identity123', label: 'Label ses_Label123', target: 'alpha' } },
          { v: 1, id: 'm_notice', roomId: 'r_sync', ts: base + 20_000, author: { kind: 'system', handle: 'rooms' }, text: '状态：失败 | 进展：notice 不应采用', mentions: [], notice: true, silent: true },
          { v: 1, id: 'm_done', roomId: 'r_sync', ts: statusTs, author: { kind: 'agent', sessionId: 'ses_lead', handle: 'alpha' }, text: '**状态：完成（rev2 就绪） | 进展：内部路径 /Users/private/secret 会话 ses_deadbeef | 下一步：等待产品验收**', mentions: [] },
          { v: 1, id: 'm_other', roomId: 'r_sync', ts: base + 40_000, author: { kind: 'agent', sessionId: 'ses_other', handle: 'beta' }, text: '状态：阻塞 | 进展：别人的', mentions: [] },
        ],
        r_unknown: [
          { v: 1, id: 'm_notice_unknown', roomId: 'r_unknown', ts: base + 20_000, author: { kind: 'system', handle: 'rooms' }, text: '状态：完成 | 进展：notice 不应采用', mentions: [], notice: true, silent: true },
        ],
        r_other: [
          { v: 1, id: 'm_bad_label', roomId: 'r_other', ts: base + 25_000, author: { kind: 'agent', sessionId: 'ses_lead', handle: 'alpha' }, text: '状态：/Users/private/secret ses_deadbeef | 进展：x', mentions: [] },
        ],
        r_unshared: [],
      };
      let tempService = null;
      const tempHost = startDummyHost();
      try {
        const tempHostPort = await listen(tempHost.server);
        const tempCallbackUrl = `http://127.0.0.1:${tempHostPort}`;
        await fs.mkdir(path.join(syncDir, 'messages'), { recursive: true });
        const legacyMessage = messagesByRoom.r_sync[0];
        await fs.writeFile(path.join(syncDir, 'rooms.json'), JSON.stringify({ v: 1, rooms }, null, 2), 'utf8');
        for (const roomId of roomIds) {
          const lines = (messagesByRoom[roomId] ?? []).map((message) => JSON.stringify(message)).join('\n');
          await fs.writeFile(path.join(syncDir, 'messages', `${roomId}.jsonl`), lines ? `${lines}\n` : '', 'utf8');
        }
        const legacyWorkspace = path.join(syncDir, 'workspace', 'r_sync');
        await fs.mkdir(legacyWorkspace, { recursive: true });
        const legacyDoc = {
          id: 'd_legacyprivacy', roomId: 'r_sync', title: 'Legacy privacy doc ses_Doc123', format: 'markdown',
          summary: 'metadata fixture ses_Summary123', createdAt: base, updatedAt: base + 1,
          author: { kind: 'agent', sessionId: 'ses_doc_author', handle: 'alpha' },
          updatedBy: { kind: 'agent', sessionId: 'ses_doc_editor', handle: 'alpha' },
          bytes: 36, rev: 1,
        };
        const legacyDocBody = 'Keep this body: ses_DocBody123 ses_document_body_marker';
        const cleanDocBody = 'Keep this body: [SESSION_ID] ses_document_body_marker';
        await fs.writeFile(path.join(legacyWorkspace, 'index.json'), JSON.stringify({ v: 1, docs: [legacyDoc] }, null, 2), 'utf8');
        await fs.writeFile(path.join(legacyWorkspace, 'd_legacyprivacy.md'), legacyDocBody, 'utf8');
        const legacyTicket = {
          id: 't_legacyprivacy', roomId: 'r_sync', num: 17, title: 'Legacy ticket ses_Ticket123',
          description: 'Keep this ticket text: ses_TicketBody123 ses_ticket_text_marker', status: 'open', priority: 'normal',
          assignee: { sessionId: 'ses_lead', handle: 'former-alpha' },
          createdBy: { kind: 'agent', sessionId: 'ses_lead', handle: 'former-alpha' },
          createdAt: base, updatedAt: base + 1, version: 1,
          events: [{ ts: base, kind: 'created', by: { kind: 'agent', sessionId: 'ses_lead', handle: 'former-alpha' }, text: 'Created with ses_Event123 ses_ticket_event_text_marker' }],
        };
        await fs.mkdir(path.join(syncDir, 'tickets'), { recursive: true });
        await fs.writeFile(path.join(syncDir, 'tickets', 'r_sync.json'), JSON.stringify({ v: 1, next: 18, tickets: [legacyTicket] }, null, 2), 'utf8');
        await fs.mkdir(path.join(syncDir, 'approvals'), { recursive: true });
        const legacyApproval = {
          id: 'a_123456abcdef', roomId: 'r_sync', kind: 'inquiry', status: 'answered',
          title: 'Title ses_Title123', body: 'Body ses_Body123 ses_document_body_marker',
          options: [{ value: 'ses_Option123', label: 'Option ses_Label123' }],
          questions: [{ id: 'question.ses_Identity123', prompt: 'Prompt ses_Prompt123', kind: 'choice', required: true, allowNA: false, options: [{ value: 'ses_Choice123', label: 'Choice ses_Label123' }] }],
          answers: [{ questionId: 'question.ses_Identity123', state: 'value', value: 'ses_Choice123' }],
          requestedBy: { sessionId: 'ses_Requester123', handle: 'alpha' }, assignee: { sessionId: null, handle: 'you' },
          decision: { by: { kind: 'user', handle: 'you' }, at: base, value: 'ses_Answer123', message: 'Decision ses_Message123', answers: [{ questionId: 'question.ses_Identity123', state: 'value', value: 'ses_Choice123' }], source: 'panel', decisionId: 'decision:ses_Identity123' },
          expiresAt: now + 3600000, version: 2, createdAt: base, updatedAt: base,
          events: [{ ts: base, kind: 'decided', by: 'you', text: 'Event ses_Event123' }],
        };
        await fs.writeFile(path.join(syncDir, 'approvals', 'r_sync.json'), JSON.stringify({ v: 1, approvals: [legacyApproval] }));
        const startTemp = async () => {
          const port = await freePort();
          const { child, logs, state } = startService({ port, callbackUrl: tempCallbackUrl, dataDir: syncDir });
          const client = createClient(`http://127.0.0.1:${port}`);
          await waitForHealth(client, { child, logs, state });
          return { child, client };
        };
        const stopTemp = async () => {
          if (!tempService) return;
          await stopChild(tempService.child);
          tempService = null;
        };
        const assertSanitized = (value) => {
          const text = JSON.stringify(value);
          for (const forbidden of ['ses_', '/Users', '内部路径', '明天复验', 'Fixture', TOKEN, 'guidance', 'reasons', 'roomId', 'Bearer ', 'token=']) {
            assert.equal(text.includes(forbidden), false, `sync summary leaked ${forbidden}: ${text}`);
          }
        };

        const startupMessageLock = path.join(syncDir, 'messages', 'r_sync.jsonl.lock');
        await fs.mkdir(startupMessageLock);
        await fs.writeFile(path.join(startupMessageLock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'test-startup-lock' }), 'utf8');
        let startupResolved = false;
        const startup = startTemp().then((started) => {
          tempService = started;
          startupResolved = true;
          return started;
        });
        try {
          await sleep(200);
          assert.equal(startupResolved, false, 'startup migration waits for a message-file lock held by another process');
        } finally {
          await fs.rm(startupMessageLock, { recursive: true, force: true });
        }
        tempService = await startup;
        const migratedMessages = (await fs.readFile(path.join(syncDir, 'messages', 'r_sync.jsonl'), 'utf8'))
          .trim().split('\n').map((line) => JSON.parse(line));
        const migratedLegacyMessage = migratedMessages.find((entry) => entry.id === legacyMessage.id);
        assert.ok(migratedLegacyMessage, 'legacy message remains on disk');
        assert.equal(migratedLegacyMessage.author.sessionId, undefined, 'startup migration strips persisted message author session ids');
        assert.equal(migratedLegacyMessage.text, '状态：/Users/private/secret [SESSION_ID] | 进展：旧路径 ses_document_body_marker');
        assert.equal(migratedLegacyMessage.docRefs[0].title, 'Ref [SESSION_ID]');
        assert.equal(migratedLegacyMessage.systemWake.label, 'Label [SESSION_ID]');
        assert.equal(migratedLegacyMessage.systemWake.id, legacyMessage.systemWake.id, 'semantic identity is not rewritten on disk');
        assert.equal(migratedLegacyMessage.id, legacyMessage.id);
        assert.equal(migratedLegacyMessage.ts, legacyMessage.ts);
        const localState = await tempService.client('GET', '/state');
        assertStatus(localState, 200);
        assert.equal(localState.json.rooms.find((entry) => entry.id === 'r_sync').members[0].sessionId, 'ses_lead');
        assert.equal(localState.json.rooms.find((entry) => entry.id === 'r_sync').leadSessionId, 'ses_lead');
        assert.equal(localState.json.rooms[0].lastMessage?.author?.sessionId, undefined);
        const localMessages = await tempService.client('GET', '/rooms/r_sync/messages?limit=200');
        assertStatus(localMessages, 200);
        const localLegacyMessage = localMessages.json?.messages?.find((entry) => entry.id === legacyMessage.id);
        assert.ok(localLegacyMessage);
        assert.equal(localLegacyMessage.author.sessionId, undefined, 'local message response omits author.sessionId');
        const syncedMessages = await tempService.client('GET', '/sync/rooms/r_sync/messages?limit=200');
        assertStatus(syncedMessages, 200);
        const syncedLegacyMessage = syncedMessages.json?.messages?.find((entry) => entry.id === legacyMessage.id);
        assert.ok(syncedLegacyMessage);
        assert.equal(syncedLegacyMessage.author.sessionId, undefined, 'Hub sync message response omits author.sessionId');

        const migratedIndex = JSON.parse(await fs.readFile(path.join(legacyWorkspace, 'index.json'), 'utf8'));
        assert.equal(migratedIndex.docs[0].author.sessionId, undefined);
        assert.equal(migratedIndex.docs[0].updatedBy.sessionId, undefined);
        assert.equal(migratedIndex.docs[0].title, 'Legacy privacy doc [SESSION_ID]');
        assert.equal(migratedIndex.docs[0].summary, 'metadata fixture [SESSION_ID]');
        assert.equal(migratedIndex.docs[0].bytes, Buffer.byteLength(cleanDocBody));
        assert.equal(migratedIndex.docs[0].rev, 1, 'privacy migration is not a user edit revision');
        assert.equal(await fs.readFile(path.join(legacyWorkspace, 'd_legacyprivacy.md'), 'utf8'), cleanDocBody);
        const syncedDocs = await tempService.client('GET', '/sync/rooms/r_sync/docs');
        assertStatus(syncedDocs, 200);
        const syncedDoc = syncedDocs.json?.docs?.find((entry) => entry.id === legacyDoc.id);
        assert.ok(syncedDoc);
        assert.equal(syncedDoc.content, cleanDocBody);
        assert.equal(syncedDoc.author.sessionId, undefined);

        const migratedTickets = JSON.parse(await fs.readFile(path.join(syncDir, 'tickets', 'r_sync.json'), 'utf8'));
        const diskTicket = migratedTickets.tickets.find((entry) => entry.id === legacyTicket.id);
        assert.ok(diskTicket);
        assert.equal(diskTicket.assignee.sessionId, undefined);
        assert.equal(diskTicket.assignee.handle, 'alpha', 'assignee session lookup is preserved by resolving its current handle before removal');
        assert.equal(diskTicket.createdBy.sessionId, undefined);
        assert.equal(diskTicket.createdBy.handle, 'alpha');
        assert.equal(diskTicket.events[0].by.sessionId, undefined);
        assert.equal(diskTicket.events[0].by.handle, 'alpha');
        assert.equal(diskTicket.title, 'Legacy ticket [SESSION_ID]');
        assert.equal(diskTicket.description, 'Keep this ticket text: [SESSION_ID] ses_ticket_text_marker');
        assert.equal(diskTicket.events[0].text, 'Created with [SESSION_ID] ses_ticket_event_text_marker');
        assert.equal(diskTicket.status, legacyTicket.status);
        assert.equal(diskTicket.version, 1);
        const localTicket = await tempService.client('GET', '/rooms/r_sync/tickets/t_legacyprivacy');
        assertStatus(localTicket, 200);
        assert.equal(localTicket.json?.ticket?.assignee?.handle, 'alpha', 'ticket assignment lookup remains by handle');
        assert.equal(localTicket.json?.ticket?.description, diskTicket.description);
        assert.equal(localTicket.json?.ticket?.createdBy?.sessionId, undefined);
        const syncedTickets = await tempService.client('GET', '/sync/rooms/r_sync/tickets');
        assertStatus(syncedTickets, 200);
        const syncedTicket = syncedTickets.json?.tickets?.find((entry) => entry.id === legacyTicket.id);
        assert.ok(syncedTicket);
        assert.equal(syncedTicket.assignee?.sessionId, undefined);
        assert.equal(syncedTicket.description, diskTicket.description);
        const approvalStore = JSON.parse(await fs.readFile(path.join(syncDir, 'approvals', 'r_sync.json'), 'utf8'));
        const migratedApproval = approvalStore.approvals[0];
        assert.equal(migratedApproval.requestedBy.sessionId, legacyApproval.requestedBy.sessionId);
        assert.equal(migratedApproval.questions[0].id, legacyApproval.questions[0].id);
        assert.equal(migratedApproval.answers[0].questionId, legacyApproval.answers[0].questionId);
        assert.equal(migratedApproval.decision.decisionId, legacyApproval.decision.decisionId);
        for (const field of ['title', 'body']) assert.ok(migratedApproval[field].includes('[SESSION_ID]'));
      assert.equal(migratedApproval.options[0].value, '[SESSION_ID]');
      assert.equal(migratedApproval.decision.value, '[SESSION_ID]', 'free-text inquiry answer is scrubbed');
        assert.equal(migratedApproval.questions[0].prompt, 'Prompt [SESSION_ID]');
        assert.equal(migratedApproval.questions[0].options[0].label, 'Choice [SESSION_ID]');
        assert.equal(migratedApproval.answers[0].value, '[SESSION_ID]');
        assert.equal(migratedApproval.decision.answers[0].value, '[SESSION_ID]');
        assert.equal(migratedApproval.decision.message, 'Decision [SESSION_ID]');
        assert.equal(migratedApproval.events[0].text, 'Event [SESSION_ID]');
        const noActualIds = (payload) => {
          assert.doesNotMatch(JSON.stringify(payload), /(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/);
          const checkKeys = (value, path = '') => {
            if (Array.isArray(value)) return value.forEach((entry) => checkKeys(entry, `${path}[]`));
            if (!value || typeof value !== 'object') return;
            for (const [key, child] of Object.entries(value)) {
              const childPath = path ? `${path}.${key}` : key;
              if (/sessionid/i.test(key)) {
                assert.equal(childPath, 'approvals[].assignee.sessionId', `unexpected sessionId field at ${childPath}`);
                assert.equal(child, null, 'only the Hub schema null discriminator may remain');
              }
              checkKeys(child, childPath);
            }
          };
          checkKeys(payload);
        };
        for (const endpoint of ['messages', 'docs', 'tickets', 'approvals', 'quota', 'runtime', 'leader-status']) {
          const response = await tempService.client('GET', `/sync/rooms/r_sync/${endpoint}`);
          assertStatus(response, 200);
          noActualIds(response.json);
        }
        for (const endpoint of ['docs/d_legacyprivacy', 'tickets/t_legacyprivacy', 'approvals/a_123456abcdef']) {
          const response = await tempService.client('GET', `/rooms/r_sync/${endpoint}`);
          assertStatus(response, 200);
          noActualIds(response.json);
        }
        const refused = await tempService.client('POST', '/rooms/r_sync/post', { body: { text: 'must reject ses_New123' } });
        assertStatus(refused, 400);
        noActualIds(refused.json);
        assert.equal((await fs.readFile(path.join(syncDir, 'messages', 'r_sync.jsonl'), 'utf8')).includes('ses_New123'), false);

        const messageLock = path.join(syncDir, 'messages', 'r_sync.jsonl.lock');
        await fs.mkdir(messageLock);
        await fs.writeFile(path.join(messageLock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'test-process-lock' }), 'utf8');
        let postCompleted = false;
        const pendingPost = tempService.client('POST', '/rooms/r_sync/post', {
          body: { text: 'cross-process lock fixture without mentions' },
        }).then((response) => {
          postCompleted = true;
          return response;
        });
        try {
          await sleep(150);
          assert.equal(postCompleted, false, 'append waits while a cooperating process owns the message lock');
        } finally {
          await fs.rm(messageLock, { recursive: true, force: true });
        }
        const posted = await pendingPost;
        assertStatus(posted, 200);
        assert.equal(posted.json?.message?.text, 'cross-process lock fixture without mentions');
        // Wait for the temp service's startup scan to finish its one-time host
        // mark/emit callbacks so the read-only assertion below only measures
        // the sync summary requests.
        const startupDeadline = Date.now() + 2_000;
        while (!tempHost.calls.some((call) => call.method === 'marks.set') && Date.now() < startupDeadline) {
          await sleep(20);
        }
        await sleep(30);
        const beforeCalls = tempHost.calls.length;
        const ok = await tempService.client('GET', '/sync/rooms/r_sync/quota');
        assertStatus(ok, 200);
        assert.equal(ok.json?.level, 'ok');
        assert.equal(ok.json?.overallLevel, 'ok');
        assert.equal(ok.json?.hostPrompt?.used, 0);
        assert.equal(ok.json?.queued?.mentions, 0);
        assert.equal(ok.json?.queued?.reason, null);
        assert.equal(ok.json?.room?.queued?.reason, null);
        assertSanitized(ok.json);

        const leader = await tempService.client('GET', '/sync/rooms/r_sync/leader-status');
        assertStatus(leader, 200);
        assert.deepEqual(leader.json, {
          handle: 'alpha',
          state: 'reported',
          kind: 'done',
          label: '完成',
          at: statusTs,
          supplement: 'rev2 就绪',
          next: '等待产品验收',
        });
        assertSanitized(leader.json);

        const unknown = await tempService.client('GET', '/sync/rooms/r_unknown/leader-status');
        assertStatus(unknown, 200);
        assert.deepEqual(unknown.json, {
          handle: 'alpha',
          state: 'unknown',
          kind: 'unknown',
          label: '',
          at: null,
        });
        assertSanitized(unknown.json);

        const other = await tempService.client('GET', '/sync/rooms/r_other/leader-status');
        assertStatus(other, 200);
        assert.equal(other.json?.state, 'reported');
        assert.equal(other.json?.kind, 'other');
        assert.equal(other.json?.label, '其他');
        assert.equal(other.json?.at, base + 25_000);
        assertSanitized(other.json);

        assertStatus(await tempService.client('GET', '/sync/rooms/r_unshared/leader-status'), 403);
        assertStatus(await tempService.client('GET', '/sync/rooms/r_unshared/quota'), 403);
        assertStatus(await tempService.client('GET', '/sync/rooms/r_missing/leader-status'), 404);
        assertStatus(await tempService.client('POST', '/sync/rooms/r_sync/leader-status', { body: {} }), 404);
        assertStatus(await tempService.client('GET', '/sync/rooms/r_sync/quota', { auth: false }), 401);
        assert.equal(tempHost.calls.length, beforeCalls, `leader/quota sync summaries must be read-only: ${JSON.stringify(tempHost.calls)}`);
        await stopTemp();

        const abnormal = [
          {
            name: 'warn',
            wake: { v: 1, budget: { windowStart: now, agent: 0, human: 0, force: 0, rooms: { r_sync: 32 } } },
            expect: (q) => {
              assert.equal(q.level, 'warn');
              assert.equal(q.overallLevel, 'warn');
              assert.equal(q.room.agent.used, 32);
              assert.equal(q.room.agent.limit, 40);
              assert.equal(q.queued.mentions, 0);
            },
          },
          {
            name: 'full',
            wake: { v: 1, budget: { windowStart: now, agent: 0, human: 0, force: 0, rooms: { r_sync: 40 } } },
            expect: (q) => {
              assert.equal(q.level, 'full');
              assert.equal(q.overallLevel, 'full');
              assert.equal(q.room.agent.used, 40);
              assert.equal(q.room.agent.limit, 40);
            },
          },
          {
            name: 'queued',
            wake: {
              v: 1,
              budget: { windowStart: now, agent: 0, human: 0, force: 0, rooms: {} },
              pending: {
                ses_lead: [{ roomId: 'r_sync', id: 'm_hold_queued', attempts: 0, queuedAt: now - 1_000, hold: true, reason: 'agent-budget' }],
              },
            },
            expect: (q) => {
              assert.equal(q.level, 'warn');
              assert.equal(q.queued.mentions, 1);
              assert.equal(q.room.queued.mentions, 1);
              assert.equal(q.room.queued.hostLimited, false);
              assert.equal(q.queued.hostLimited, false);
              assert.equal(q.room.queued.reason, 'pool-budget');
              assert.equal(q.queued.reason, 'pool-budget');
            },
          },
          {
            name: 'room-budget',
            wake: {
              v: 1,
              budget: { windowStart: now, agent: 0, human: 0, force: 0, rooms: {} },
              pending: {
                ses_lead: [{ roomId: 'r_sync', id: 'm_hold_room', attempts: 0, queuedAt: now - 1_000, hold: true, reason: 'room-budget' }],
              },
            },
            expect: (q) => {
              assert.equal(q.queued.mentions, 1);
              assert.equal(q.room.queued.reason, 'room-budget');
              assert.equal(q.queued.reason, 'room-budget');
            },
          },
          {
            name: 'host-limit',
            wake: {
              v: 1,
              budget: { windowStart: now, agent: 0, human: 0, force: 0, rooms: {} },
              pending: {
                ses_lead: [{ roomId: 'r_sync', id: 'm_hold_host', attempts: 0, queuedAt: now - 1_000, hold: true, reason: 'host-limit' }],
              },
            },
            expect: (q) => {
              assert.equal(q.level, 'host-limit');
              assert.equal(q.overallLevel, 'host-limit');
              assert.equal(q.queued.mentions, 1);
              assert.equal(q.room.queued.mentions, 1);
              assert.equal(q.room.queued.hostLimited, true);
              assert.equal(q.queued.hostLimited, true);
              assert.equal(q.room.queued.reason, 'host-limit');
              assert.equal(q.queued.reason, 'host-limit');
            },
          },
        ];
        for (const scenario of abnormal) {
          await fs.writeFile(path.join(syncDir, 'wake-state.json'), JSON.stringify(scenario.wake, null, 2), 'utf8');
          tempService = await startTemp();
          const answer = await tempService.client('GET', '/sync/rooms/r_sync/quota');
          assertStatus(answer, 200);
          scenario.expect(answer.json);
          assertSanitized(answer.json);
          await stopTemp();
        }
      } finally {
        await stopChild(tempService?.child);
        tempService = null;
        await closeServer(tempHost.server).catch(() => undefined);
        await fs.rm(syncDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });

    await check('#79: sync tickets returns every ticket in a multi-ticket room without passing the array index as docs', async () => {
      const ticketSyncDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-sync-tickets-'));
      const now = Date.now();
      const base = now - 60_000;
      const makeRoom = (id, remote) => ({
        id,
        name: `Fixture ${id}`,
        createdAt: base,
        createdBy: 'ses_lead',
        owner: 'alpha',
        leadSessionId: 'ses_lead',
        notify: 'mentions',
        remote,
        members: [{ sessionId: 'ses_lead', handle: 'alpha', joinedAt: base + 1, lastReadAt: base + 1 }],
      });
      const ticketFixtures = [
        {
          id: 't_multi_one', roomId: 'r_tickets_multi', num: 1, title: 'First ticket', description: 'First description',
          status: 'open', priority: 'low', assignee: null, createdBy: { kind: 'user', handle: 'you' },
          createdAt: base, updatedAt: base + 1, version: 1,
          events: [{ ts: base, kind: 'created', by: { kind: 'user', handle: 'you' }, text: 'Created first.' }],
        },
        {
          id: 't_multi_two', roomId: 'r_tickets_multi', num: 2, title: 'Second ticket', description: 'Second description',
          status: 'doing', priority: 'normal', assignee: { handle: 'alpha' }, createdBy: { kind: 'agent', handle: 'alpha' },
          createdAt: base, updatedAt: base + 2, version: 2,
          events: [
            { ts: base, kind: 'created', by: { kind: 'agent', handle: 'alpha' }, text: 'Created second.' },
            { ts: base + 2, kind: 'status', by: { kind: 'agent', handle: 'alpha' }, text: 'Status open -> doing.' },
          ],
        },
        {
          id: 't_multi_three', roomId: 'r_tickets_multi', num: 3, title: 'Third ticket', description: 'Third description',
          status: 'blocked', priority: 'urgent', assignee: null, createdBy: { kind: 'user', handle: 'you' },
          createdAt: base, updatedAt: base + 3, version: 3,
          events: [
            { ts: base, kind: 'created', by: { kind: 'user', handle: 'you' }, text: 'Created third.' },
            { ts: base + 3, kind: 'status', by: { kind: 'user', handle: 'you' }, text: 'Status open -> blocked.' },
          ],
        },
      ];
      const tempHost = startDummyHost();
      let tempService = null;
      try {
        const tempHostPort = await listen(tempHost.server);
        await fs.mkdir(path.join(ticketSyncDir, 'messages'), { recursive: true });
        await fs.writeFile(
          path.join(ticketSyncDir, 'rooms.json'),
          JSON.stringify({
            v: 1,
            rooms: [
              makeRoom('r_tickets_multi', true),
              makeRoom('r_tickets_empty', true),
              makeRoom('r_tickets_private', false),
            ],
          }, null, 2),
          'utf8',
        );
        await fs.mkdir(path.join(ticketSyncDir, 'tickets'), { recursive: true });
        await fs.writeFile(
          path.join(ticketSyncDir, 'tickets', 'r_tickets_multi.json'),
          JSON.stringify({ v: 1, next: 4, tickets: ticketFixtures }, null, 2),
          'utf8',
        );
        await fs.writeFile(
          path.join(ticketSyncDir, 'tickets', 'r_tickets_private.json'),
          JSON.stringify({ v: 1, next: 2, tickets: [ticketFixtures[0]] }, null, 2),
          'utf8',
        );
        const port = await freePort();
        const started = startService({ port, callbackUrl: `http://127.0.0.1:${tempHostPort}`, dataDir: ticketSyncDir });
        tempService = started;
        const client = createClient(`http://127.0.0.1:${port}`);
        await waitForHealth(client, started);

        const response = await client('GET', '/sync/rooms/r_tickets_multi/tickets');
        assertStatus(response, 200);
        assert.equal(response.json?.roomId, 'r_tickets_multi');
        const tickets = response.json?.tickets;
        assert.ok(Array.isArray(tickets), 'sync tickets response must contain a tickets array');
        assert.equal(tickets.length, 3, 'all three tickets must be returned');
        assert.deepEqual(tickets.map((ticket) => ticket.id), ticketFixtures.map((ticket) => ticket.id));
        for (const fixture of ticketFixtures) {
          const actual = tickets.find((ticket) => ticket.id === fixture.id);
          assert.ok(actual, `ticket ${fixture.id} missing from sync response`);
          assert.equal(actual.roomId, fixture.roomId);
          assert.equal(actual.num, fixture.num);
          assert.equal(actual.title, fixture.title);
          assert.equal(actual.status, fixture.status);
          assert.equal(actual.priority, fixture.priority);
          assert.equal(actual.description, fixture.description);
          assert.deepEqual(actual.assignee, fixture.assignee);
          assert.equal(actual.dueAt, null);
          assert.equal(actual.version, fixture.version);
          assert.equal(actual.eventCount, fixture.events.length);
          assert.equal(actual.events.length, fixture.events.length);
          assert.equal(actual.events[0].text, fixture.events[0].text);
          assert.deepEqual(actual.events.map((event) => ({ kind: event.by.kind, handle: event.by.handle })), fixture.events.map((event) => event.by));
          assert.deepEqual(actual.lastEvent.by, fixture.events[fixture.events.length - 1].by);
          assert.equal(actual.lastEvent.kind, fixture.events[fixture.events.length - 1].kind);
          assert.equal(actual.createdBy.kind, fixture.createdBy.kind);
          assert.equal(actual.createdBy.handle, fixture.createdBy.handle);
          assert.equal('sessionId' in actual.createdBy, false);
          assert.equal(actual.assignee?.sessionId, undefined);
          assert.equal(actual.events.some((event) => 'sessionId' in event.by), false);
          assert.equal('docs' in actual, false, 'sync ticket detail must not add a docs field');
        }
        assert.equal(JSON.stringify(response.json).includes('"docs"'), false, 'sync tickets payload must not contain a docs key');

        const empty = await client('GET', '/sync/rooms/r_tickets_empty/tickets');
        assertStatus(empty, 200);
        assert.deepEqual(empty.json, { roomId: 'r_tickets_empty', tickets: [] });
        assertStatus(await client('GET', '/sync/rooms/r_tickets_private/tickets'), 403);
        assertStatus(await client('GET', '/sync/rooms/r_tickets_missing/tickets'), 404);
        assertStatus(await client('GET', '/sync/rooms/r_tickets_multi/tickets', { auth: false }), 401);
        assertStatus(await client('POST', '/sync/rooms/r_tickets_multi/tickets', { body: {} }), 404);
      } finally {
        await stopChild(tempService?.child);
        tempService = null;
        await closeServer(tempHost.server).catch(() => undefined);
        await fs.rm(ticketSyncDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });

    const MIN_DUE_AT = 946684800000;
  const MAX_DUE_AT = 4102444800000;
  const DUE_RANGE_ERROR = 'due must be a safe integer timestamp between 2000-01-01 and 2100-01-01.';
  const pad2 = (value, width = 2) => String(value).padStart(width, '0');
  const formatDueText = (ts) => {
    const date = new Date(ts);
    const offsetMinutes = -date.getTimezoneOffset();
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMinutes);
    return `${pad2(date.getFullYear(), 4)}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} `
      + `${pad2(date.getHours())}:${pad2(date.getMinutes())} `
      + `(UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)})`;
  };
  const dueEventRe = /^Due (?:set to \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\)|changed from \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\) to \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\)|cleared)\.$/;

  const messageCount = async () => {
    const response = await api('GET', `/rooms/${created.v052RoomId}/messages?limit=200`);
    assertStatus(response, 200);
    return response.json?.messages?.length ?? 0;
  };

  const createV052Doc = async (body) => {
    const response = await api('POST', `/rooms/${created.v052RoomId}/docs`, { body });
    assertStatus(response, 200);
    return response.json.doc;
  };

  const createV052Ticket = async (body) => {
    const response = await api('POST', `/rooms/${created.v052RoomId}/tickets`, { body });
    assertStatus(response, 200);
    return response.json;
  };

  const patchV052Ticket = async (ticketId, body) => {
    const response = await api('PATCH', `/rooms/${created.v052RoomId}/tickets/${ticketId}`, { body });
    assertStatus(response, 200);
    return response.json;
  };

  const readV052Ticket = async (ticketId) => {
    const response = await api('GET', `/rooms/${created.v052RoomId}/tickets/${ticketId}`);
    assertStatus(response, 200);
    return response.json.ticket;
  };

  await check('0.5.2: dueAt create validation, boundaries and exact due events', async () => {
    const room = await api('POST', '/rooms', { body: { name: 'v052-due-and-docs' } });
    assertStatus(room, 200);
    created.v052RoomId = room.json.room.id;

    const due1 = Date.UTC(2026, 11, 27, 10, 0, 0);
    const due2 = Date.UTC(2026, 11, 25, 1, 30, 17, 123);
    const { ticket, systemWakes } = await createV052Ticket({ title: 'Due ticket', dueAt: due1 });
    assert.equal(ticket.dueAt, due1);
    assert.deepEqual(systemWakes, []);
    assert.equal(ticket.events.length, 1);
    assert.equal(ticket.events[0].kind, 'created');

    const list = await api('GET', `/rooms/${created.v052RoomId}/tickets`);
    assertStatus(list, 200);
    assert.equal(list.json.tickets[0].dueAt, due1);

    const noDue = await createV052Ticket({ title: 'No due ticket', dueAt: null });
    assert.equal(noDue.ticket.dueAt, null);
    const omitted = await createV052Ticket({ title: 'Omitted due ticket' });
    assert.equal(omitted.ticket.dueAt, null);

    for (const invalid of [MIN_DUE_AT - 1, MAX_DUE_AT + 1, 1.5, '2026-12-27', {}, -1]) {
      const bad = await api('POST', `/rooms/${created.v052RoomId}/tickets`, {
        body: { title: 'Bad due', dueAt: invalid },
      });
      assertStatus(bad, 400);
      assert.equal(bad.json.error, DUE_RANGE_ERROR);
    }
    for (const valid of [MIN_DUE_AT, MAX_DUE_AT, MIN_DUE_AT + 86_400_000]) {
      const good = await createV052Ticket({ title: `Boundary ${valid}`, dueAt: valid });
      assert.equal(good.ticket.dueAt, valid);
    }
    const ticketsAfter = await api('GET', `/rooms/${created.v052RoomId}/tickets`);
    assert.equal(ticketsAfter.json.tickets.length, 6, 'rejected creates must not persist');
    created.v052DueTicketId = ticket.id;
    created.v052Due1 = due1;
    created.v052Due2 = due2;

    const changed = await patchV052Ticket(ticket.id, { dueAt: due2 });
    assert.equal(changed.ticket.dueAt, due2);
    assert.deepEqual(changed.systemWakes, []);
    assert.equal(changed.ticket.events.at(-1).kind, 'due');
    assert.equal(
      changed.ticket.events.at(-1).text,
      `Due changed from ${formatDueText(due1)} to ${formatDueText(due2)}.`,
    );
    assert.match(changed.ticket.events.at(-1).text, dueEventRe);

    const cleared = await patchV052Ticket(ticket.id, { dueAt: null });
    assert.equal(cleared.ticket.dueAt, null);
    assert.deepEqual(cleared.systemWakes, []);
    assert.equal(cleared.ticket.events.at(-1).kind, 'due');
    assert.equal(cleared.ticket.events.at(-1).text, 'Due cleared.');

    const set = await patchV052Ticket(ticket.id, { dueAt: due1 });
    assert.equal(set.ticket.dueAt, due1);
    assert.deepEqual(set.systemWakes, []);
    assert.equal(set.ticket.events.at(-1).kind, 'due');
    assert.equal(set.ticket.events.at(-1).text, `Due set to ${formatDueText(due1)}.`);

    for (const invalid of [MIN_DUE_AT - 1, MAX_DUE_AT + 1, 1.5, '2026-12-27', {}, -1]) {
      const bad = await api('PATCH', `/rooms/${created.v052RoomId}/tickets/${ticket.id}`, {
        body: { dueAt: invalid },
      });
      assertStatus(bad, 400);
      assert.equal(bad.json.error, DUE_RANGE_ERROR);
    }
    const unchanged = await readV052Ticket(created.v052DueTicketId);
    assert.equal(unchanged.dueAt, due1, 'invalid PATCH must not persist');
    assert.equal(unchanged.events.length, 4, 'invalid PATCH must not append events');
  });

  await check('0.5.2: ticket no-op (same status/dueAt) is silent and leaves updatedAt unchanged', async () => {
    const before = await readV052Ticket(created.v052DueTicketId);
    const messagesBefore = await messageCount();
    const sameDue = await patchV052Ticket(created.v052DueTicketId, { dueAt: created.v052Due1 });
    assert.deepEqual(sameDue.systemWakes, []);
    assert.equal(sameDue.ticket.updatedAt, before.updatedAt);
    assert.equal(sameDue.ticket.version, before.version);
    assert.equal(sameDue.ticket.events.length, before.events.length);
    const sameStatus = await patchV052Ticket(created.v052DueTicketId, { status: 'open' });
    assert.deepEqual(sameStatus.systemWakes, []);
    assert.equal(sameStatus.ticket.updatedAt, before.updatedAt);
    assert.equal(sameStatus.ticket.events.length, before.events.length);
    const bothSame = await patchV052Ticket(created.v052DueTicketId, {
      status: 'open',
      dueAt: created.v052Due1,
    });
    assert.deepEqual(bothSame.systemWakes, []);
    assert.equal(bothSame.ticket.updatedAt, before.updatedAt);
    assert.equal(bothSame.ticket.events.length, before.events.length);
    assert.equal(await messageCount(), messagesBefore, 'no-op must add no room messages');
  });

  await check('0.5.2: ticket docs binding, due-only and status+dueAt cascade', async () => {
    const docA = await createV052Doc({ title: 'Bound A', content: 'A' });
    const docB = await createV052Doc({ title: 'Bound B', content: 'B', ticketId: `#${1}` });
    const bindA = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${docA.id}`, {
      body: { ticketId: created.v052DueTicketId },
    });
    assertStatus(bindA, 200);
    assert.equal(docA.ticketId, null);
    assert.equal(docA.archivedAt, null);
    assert.equal(docB.ticketId, created.v052DueTicketId, 'a #num ticket reference must resolve to the canonical id');
    assert.equal(docB.archivedAt, null);
    assert.equal(docB.ticketNum, 1);
    assert.equal(bindA.json.doc.rev, 1, 'metadata-only bind must not bump rev');
    assert.equal(bindA.json.doc.ticketId, created.v052DueTicketId);
    assert.ok(bindA.json.doc.updatedAt >= docA.updatedAt);
    const messagesBefore = await messageCount();
    const detailBefore = await readV052Ticket(created.v052DueTicketId);
    assert.deepEqual(
      detailBefore.docs.map((entry) => entry.id).sort(),
      [docA.id, docB.id].sort(),
      'ticket detail must list bound docs',
    );
    for (const entry of detailBefore.docs) {
      assert.deepEqual(Object.keys(entry).sort(), ['archivedAt', 'bytes', 'id', 'rev', 'title', 'updatedAt']);
    }

    const dueOnly = await patchV052Ticket(created.v052DueTicketId, {
      dueAt: Date.UTC(2027, 0, 2, 12, 0, 0),
    });
    assert.deepEqual(dueOnly.systemWakes, []);
    assert.equal(dueOnly.ticket.events.length, detailBefore.events.length + 1);
    assert.equal(dueOnly.ticket.events.at(-1).kind, 'due');
    assert.equal(await messageCount(), messagesBefore + 1, 'due-only writes one ticket signal');
    const docsAfterDue = await api('GET', `/rooms/${created.v052RoomId}/docs`);
    assert.equal(docsAfterDue.json.docs.find((entry) => entry.id === docA.id).archivedAt, null);

    const messagesBeforeStatusDue = await messageCount();
    const statusAndDue = await patchV052Ticket(created.v052DueTicketId, {
      status: 'done',
      dueAt: created.v052Due2,
    });
    assert.deepEqual(statusAndDue.systemWakes, [], 'status+dueAt PATCH must not trigger a system wake');
    assert.equal(statusAndDue.ticket.events.length, dueOnly.ticket.events.length + 2);
    assert.equal(statusAndDue.ticket.events.at(-2).kind, 'status');
    assert.equal(statusAndDue.ticket.events.at(-1).kind, 'due');
    assert.equal(
      statusAndDue.ticket.events.at(-1).text,
      `Due changed from ${formatDueText(Date.UTC(2027, 0, 2, 12, 0, 0))} to ${formatDueText(created.v052Due2)}.`,
    );
    assert.equal(await messageCount(), messagesBeforeStatusDue + 1, 'no extra message for cascade or due event');
    const afterDone = await api('GET', `/rooms/${created.v052RoomId}/docs`);
    const archivedA = afterDone.json.docs.find((entry) => entry.id === docA.id);
    const archivedB = afterDone.json.docs.find((entry) => entry.id === docB.id);
    assert.ok(Number.isFinite(archivedA.archivedAt) && archivedA.archivedAt > 0);
    assert.ok(Number.isFinite(archivedB.archivedAt) && archivedB.archivedAt > 0);
    assert.equal(archivedA.rev, 1, 'cascade must not bump rev');
    assert.equal(afterDone.json.counts.archived, 2);
    assert.equal(afterDone.json.counts.total, 2);

    const messagesBeforeReplay = await messageCount();
    const replay = await patchV052Ticket(created.v052DueTicketId, { status: 'done' });
    assert.equal(replay.ticket.updatedAt, statusAndDue.ticket.updatedAt);
    assert.equal(replay.ticket.events.length, statusAndDue.ticket.events.length);
    assert.equal(await messageCount(), messagesBeforeReplay);

    const doneToCancelled = await patchV052Ticket(created.v052DueTicketId, { status: 'cancelled' });
    assert.equal(doneToCancelled.ticket.events.length, replay.ticket.events.length + 1);
    const afterCancelled = await api('GET', `/rooms/${created.v052RoomId}/docs`);
    assert.equal(afterCancelled.json.docs.find((entry) => entry.id === docA.id).archivedAt, archivedA.archivedAt, 'done→cancelled keeps the first archivedAt');

    const reopened = await patchV052Ticket(created.v052DueTicketId, { status: 'open' });
    const afterReopen = await api('GET', `/rooms/${created.v052RoomId}/docs`);
    assert.equal(afterReopen.json.docs.find((entry) => entry.id === docA.id).archivedAt, null, 'reopening restores bound docs');
    assert.equal(afterReopen.json.docs.find((entry) => entry.id === docB.id).archivedAt, null);
    assert.equal(afterReopen.json.counts.active, 2);
    assert.equal(afterReopen.json.counts.archived, 0);

    const joinedWorker = await api('POST', `/rooms/${created.v052RoomId}/join`, {
      body: { sessionId: 'ses_aaaa', handle: 'worker' },
    });
    assertStatus(joinedWorker, 200);
    const assignedWorker = await patchV052Ticket(created.v052DueTicketId, { assignee: 'worker' });
    assert.equal(assignedWorker.ticket.assignee?.handle, 'worker');

    const messagesBeforeBlocked = await messageCount();
    const blocked = await patchV052Ticket(created.v052DueTicketId, { status: 'blocked' });
    assert.ok(blocked.systemWakes.length >= 1, 'status-only blocked preserves existing wake behavior');
    assert.equal(blocked.ticket.events.at(-1).kind, 'status');
    const afterBlocked = await api('GET', `/rooms/${created.v052RoomId}/docs`);
    assert.equal(afterBlocked.json.docs.find((entry) => entry.id === docA.id).archivedAt, null, 'blocked does not archive');
    assert.equal(await messageCount(), messagesBeforeBlocked + 1);

    const doneAgain = await patchV052Ticket(created.v052DueTicketId, { status: 'done' });
    assert.equal(doneAgain.ticket.events.length, blocked.ticket.events.length + 1, 'status-only done appends one status event');
    assert.equal(doneAgain.ticket.events.at(-1).kind, 'status');
    const afterDoneAgain = await api('GET', `/rooms/${created.v052RoomId}/docs`);
    const redoneArchivedAt = afterDoneAgain.json.docs.find((entry) => entry.id === docA.id).archivedAt;
    assert.ok(redoneArchivedAt > archivedA.archivedAt, 're-done takes a new archive timestamp');
    assert.equal(afterDoneAgain.json.docs.find((entry) => entry.id === docB.id).archivedAt, redoneArchivedAt);
    created.v052DocA = docA.id;
    created.v052DocB = docB.id;
    created.v052FirstArchivedAt = archivedA.archivedAt;
  });

  await check('0.5.2: doc write validation, rev boundary, manual archive and ticket detail docs', async () => {
    const postArchived = await api('POST', `/rooms/${created.v052RoomId}/docs`, {
      body: { title: 'Post archived', content: 'x', archived: true },
    });
    assertStatus(postArchived, 400);
    assert.equal(postArchived.json.error, 'archived is not accepted when creating a document.');
    const postArchivedFalse = await api('POST', `/rooms/${created.v052RoomId}/docs`, {
      body: { title: 'Post archived false', content: 'x', archived: false },
    });
    assertStatus(postArchivedFalse, 400);
    assert.equal(postArchivedFalse.json.error, 'archived is not accepted when creating a document.');

    const both = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${created.v052DocA}`, {
      body: { ticketId: created.v052DueTicketId, archived: true },
    });
    assertStatus(both, 400);
    assert.equal(both.json.error, 'pass either ticket or archived, not both.');

    for (const [body, expected] of [
      [{ ticketId: 123 }, 'ticketId must be a string or null.'],
      [{ archived: 'true' }, 'archived must be a boolean.'],
      [{ ticketId: '' }, 'ticketId must be a non-empty ticket reference or null.'],
      [{ ticketId: '   ' }, 'ticketId must be a non-empty ticket reference or null.'],
      [{ ticketId: 't_missing' }, 'no ticket matches "t_missing" in #v052-due-and-docs. Use room_ticket_list to list them.'],
    ]) {
      const bad = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${created.v052DocA}`, { body });
      assertStatus(bad, 400);
      assert.equal(bad.json.error, expected);
    }
    const postEmpty = await api('POST', `/rooms/${created.v052RoomId}/docs`, {
      body: { title: 'Empty ref', content: 'x', ticketId: '' },
    });
    assertStatus(postEmpty, 400);
    assert.equal(postEmpty.json.error, 'ticketId must be a non-empty ticket reference or null.');

    const manualBound = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${created.v052DocA}`, {
      body: { archived: true },
    });
    assertStatus(manualBound, 400);
    assert.equal(
      manualBound.json.error,
      'manual archive is only for unbound documents; this document follows ticket #1 (done).',
    );
    const manualBoundContent = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${created.v052DocA}`, {
      body: { content: 'new body', archived: false },
    });
    assertStatus(manualBoundContent, 400);
    assert.match(manualBoundContent.json.error, /^manual archive is only for unbound documents; this document follows ticket #1 \(done\)\.$/);

    const messagesBefore = await messageCount();
    const unbound = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${created.v052DocA}`, {
      body: { ticketId: null },
    });
    assertStatus(unbound, 200);
    assert.equal(unbound.json.doc.ticketId, null);
    assert.equal(unbound.json.doc.archivedAt, null, 'unbind restores active');
    assert.equal(unbound.json.doc.rev, 1);
    assert.equal(await messageCount(), messagesBefore, 'metadata-only unbind is silent');

    const manualArchive = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${created.v052DocA}`, {
      body: { archived: true },
    });
    assertStatus(manualArchive, 200);
    assert.ok(Number.isFinite(manualArchive.json.doc.archivedAt));
    assert.equal(manualArchive.json.doc.rev, 1);
    assert.equal(await messageCount(), messagesBefore);
    const archivedAtFirst = manualArchive.json.doc.archivedAt;
    const replayArchive = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${created.v052DocA}`, {
      body: { archived: true },
    });
    assertStatus(replayArchive, 200);
    assert.equal(replayArchive.json.doc.archivedAt, archivedAtFirst, 'archived:true replay preserves archivedAt');
    assert.equal(replayArchive.json.doc.updatedAt, manualArchive.json.doc.updatedAt, 'I8 no-op keeps updatedAt');

    const duplicateArchived = await api('POST', `/rooms/${created.v052RoomId}/docs`, {
      body: { title: 'Bound A', content: 'duplicate' },
    });
    assertStatus(duplicateArchived, 409);
    assert.equal(
      duplicateArchived.json.error,
      `a document named "Bound A" already exists (${created.v052DocA}) and is archived. Restore it from Archived or use another title.`,
    );

    const messagesBeforeEdit = await messageCount();
    const editArchived = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${created.v052DocA}`, {
      body: { content: 'Still archived body', summary: 'Edited while archived' },
    });
    assertStatus(editArchived, 200);
    assert.equal(editArchived.json.doc.rev, 2, 'content edit bumps rev');
    assert.equal(editArchived.json.doc.archivedAt, archivedAtFirst, 'archive state stays on content edit');
    assert.equal(await messageCount(), messagesBeforeEdit + 1, 'content edit keeps its room message');

    const contentAndTicket = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${created.v052DocA}`, {
      body: { content: 'Bound to done ticket', ticketId: created.v052DueTicketId },
    });
    assertStatus(contentAndTicket, 200);
    assert.equal(contentAndTicket.json.doc.rev, 3);
    assert.equal(contentAndTicket.json.doc.ticketId, created.v052DueTicketId);
    assert.ok(Number.isFinite(contentAndTicket.json.doc.archivedAt));
    assert.ok(contentAndTicket.json.doc.archivedAt >= archivedAtFirst);

    const unboundManual = await createV052Doc({ title: 'Manual only', content: 'm' });
    const manualFalseNoop = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${unboundManual.id}`, {
      body: { archived: false },
    });
    assertStatus(manualFalseNoop, 200);
    assert.equal(manualFalseNoop.json.doc.updatedAt, unboundManual.updatedAt);
    assert.equal(manualFalseNoop.json.doc.rev, 1);

    const detail = await readV052Ticket(created.v052DueTicketId);
    assert.ok(detail.docs.some((entry) => entry.id === created.v052DocA && entry.archivedAt !== null));
    assert.ok(detail.docs.some((entry) => entry.id === created.v052DocB && entry.archivedAt !== null));
    created.v052ManualDocId = unboundManual.id;
  });

  await check('0.5.2 D2: archived unbound content edit with ticketId:null preserves archivedAt bit-for-bit', async () => {
    const doc = await createV052Doc({ title: 'D2 archived edit', content: 'original archived body' });
    const archive = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${doc.id}`, {
      body: { archived: true },
    });
    assertStatus(archive, 200);
    const archivedAt = archive.json.doc.archivedAt;
    assert.ok(Number.isFinite(archivedAt), 'fixture must be archived with a numeric timestamp');
    const indexFile = path.join(dataDir, 'workspace', created.v052RoomId, 'index.json');
    const rawBefore = await fs.readFile(indexFile, 'utf8');
    const indexBefore = JSON.parse(rawBefore).docs.find((entry) => entry.id === doc.id);
    assert.equal(indexBefore.archivedAt, archivedAt, 'raw index fixture must contain the exact archivedAt');

    const messagesBeforeEdit = await messageCount();
    const edited = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${doc.id}`, {
      body: { title: doc.title, content: 'edited archived doc', ticketId: null },
    });
    assertStatus(edited, 200);
    assert.equal(edited.json.doc.ticketId, null);
    assert.equal(edited.json.doc.archivedAt, archivedAt, 'content edit with ticketId:null must preserve archivedAt bit-for-bit');
    assert.equal(edited.json.doc.rev, doc.rev + 1, 'content edit must bump rev');
    assert.ok(edited.json.doc.updatedAt > archive.json.doc.updatedAt, 'content edit must update updatedAt');
    assert.equal(edited.json.doc.summary, 'edited archived doc');
    const rawAfter = JSON.parse(await fs.readFile(indexFile, 'utf8')).docs.find((entry) => entry.id === doc.id);
    assert.equal(rawAfter.archivedAt, archivedAt, 'raw index must keep the original archivedAt');
    assert.equal(rawAfter.rev, doc.rev + 1);
    const detail = await api('GET', `/rooms/${created.v052RoomId}/docs/${doc.id}`);
    assertStatus(detail, 200);
    assert.equal(detail.json.content, 'edited archived doc');
    assert.equal(detail.json.doc.archivedAt, archivedAt);
    assert.equal(await messageCount(), messagesBeforeEdit + 1, 'content edit keeps its normal room message');

    const rawBeforeNoop = await fs.readFile(indexFile, 'utf8');
    const messagesBeforeNoop = await messageCount();
    const sameNull = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${doc.id}`, {
      body: { ticketId: null },
    });
    assertStatus(sameNull, 200);
    assert.equal(sameNull.json.doc.ticketId, null);
    assert.equal(sameNull.json.doc.archivedAt, archivedAt, 'same-value ticketId:null must not clear archivedAt');
    assert.equal(sameNull.json.doc.updatedAt, edited.json.doc.updatedAt, 'same-value ticketId:null is a no-op');
    assert.equal(sameNull.json.doc.rev, edited.json.doc.rev);
    assert.equal(await fs.readFile(indexFile, 'utf8'), rawBeforeNoop, 'same-value ticketId:null leaves raw index bytes unchanged');
    assert.equal(await messageCount(), messagesBeforeNoop, 'same-value ticketId:null adds no room message');

    // Real unbind from a terminal ticket still restores active.
    const terminal = await createV052Ticket({ title: 'D2 terminal ticket' });
    const done = await patchV052Ticket(terminal.ticket.id, { status: 'done' });
    assert.equal(done.ticket.status, 'done');
    const bound = await createV052Doc({
      title: 'D2 bound terminal',
      content: 'bound body',
      ticketId: terminal.ticket.id,
    });
    assert.ok(Number.isFinite(bound.archivedAt), 'binding to a terminal ticket must archive');
    const boundArchivedAt = bound.archivedAt;
    const realUnbind = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${bound.id}`, {
      body: { ticketId: null },
    });
    assertStatus(realUnbind, 200);
    assert.equal(realUnbind.json.doc.ticketId, null);
    assert.equal(realUnbind.json.doc.archivedAt, null, 'real unbind must still restore active');
    assert.notEqual(boundArchivedAt, null);
    assert.equal(realUnbind.json.doc.rev, bound.rev, 'metadata-only real unbind keeps rev');

    // Archived document list/counts still include the edited archived doc.
    const list = await api('GET', `/rooms/${created.v052RoomId}/docs`);
    assertStatus(list, 200);
    const listed = list.json.docs.find((entry) => entry.id === doc.id);
    assert.ok(listed && listed.archivedAt === archivedAt);
    assert.ok(list.json.counts.archived >= 1);
  });

  await check('0.5.2: 1000 limit message includes archived documents', async () => {
    const workspace = path.join(dataDir, 'workspace', created.v052RoomId);
    const indexPath = path.join(workspace, 'index.json');
    const originalRaw = await fs.readFile(indexPath, 'utf8');
    const seed = Array.from({ length: 999 }, (_, index) => ({
      id: `d_v052seed_${index.toString(36)}`,
      title: `V052 Seed ${index}`,
      format: 'markdown',
      summary: '',
      rev: 1,
      bytes: 0,
      createdAt: 1,
      updatedAt: 1,
      author: { kind: 'user', handle: 'you' },
      updatedBy: { kind: 'user', handle: 'you' },
      ...(index % 2 === 0 ? { archivedAt: 1 } : {}),
      ticketId: null,
    }));
    let createdId = null;
    try {
      await fs.writeFile(indexPath, JSON.stringify({ v: 1, docs: seed }, null, 2), 'utf8');
      const allowed = await createV052Doc({ title: 'V052 1000th', content: 'ok' });
      createdId = allowed.id;
      const rejected = await api('POST', `/rooms/${created.v052RoomId}/docs`, {
        body: { title: 'V052 1001st', content: 'no' },
      });
      assertStatus(rejected, 409);
      assert.equal(
        rejected.json.error,
        '#v052-due-and-docs already has 1000 documents (archived documents still count toward the limit). Delete archived documents first.',
      );
      const list = await api('GET', `/rooms/${created.v052RoomId}/docs`);
      assert.deepEqual(list.json.counts, { active: 500, archived: 500, total: 1000 });
    } finally {
      await fs.writeFile(indexPath, originalRaw, 'utf8');
      if (createdId) await fs.rm(path.join(workspace, `${createdId}.md`), { force: true });
    }
  });

  await check('0.5.2: bulk delete archived documents is atomic and validates ids', async () => {
    const doc1 = await createV052Doc({ title: 'Bulk 1', content: 'one' });
    const doc2 = await createV052Doc({ title: 'Bulk 2', content: 'two' });
    const doc3 = await createV052Doc({ title: 'Bulk 3', content: 'three' });
    const active = await createV052Doc({ title: 'Bulk active', content: 'active' });
    for (const doc of [doc1, doc2, doc3]) {
      const archived = await api('PATCH', `/rooms/${created.v052RoomId}/docs/${doc.id}`, {
        body: { archived: true },
      });
      assertStatus(archived, 200);
    }
    const listBefore = await api('GET', `/rooms/${created.v052RoomId}/docs`);
    const indexBefore = await fs.readFile(path.join(dataDir, 'workspace', created.v052RoomId, 'index.json'), 'utf8');
    const messagesBefore = await messageCount();

    for (const ids of [[], [doc1.id, doc1.id], [123], [''], Array.from({ length: 201 }, (_, i) => `d_${i}`)]) {
      const bad = await api('POST', `/rooms/${created.v052RoomId}/docs/bulk-delete`, { body: { ids } });
      assertStatus(bad, 400);
      assert.equal(bad.json.error, 'ids must contain 1-200 unique document ids.');
    }
    for (const ids of [[active.id], [doc1.id, active.id], [doc1.id, 'd_missing000000000']]) {
      const bad = await api('POST', `/rooms/${created.v052RoomId}/docs/bulk-delete`, { body: { ids } });
      assertStatus(bad, 400);
      assert.equal(bad.json.error, 'all ids must exist and be archived; nothing was deleted.');
      assert.equal(
        await fs.readFile(path.join(dataDir, 'workspace', created.v052RoomId, 'index.json'), 'utf8'),
        indexBefore,
        'a 400 bulk delete must not rewrite the index',
      );
      for (const doc of [doc1, doc2, doc3, active]) {
        const detail = await api('GET', `/rooms/${created.v052RoomId}/docs/${doc.id}`);
        assertStatus(detail, 200, `atomic 400 must leave ${doc.id} readable`);
      }
    }

    const deleted = await api('POST', `/rooms/${created.v052RoomId}/docs/bulk-delete`, {
      body: { ids: [doc3.id, doc1.id] },
    });
    assertStatus(deleted, 200);
    assert.deepEqual(deleted.json, { deleted: [doc3.id, doc1.id] });
    for (const id of [doc1.id, doc3.id]) {
      assert.equal(await pathExists(path.join(dataDir, 'workspace', created.v052RoomId, `${id}.md`)), false);
      assertStatus(await api('GET', `/rooms/${created.v052RoomId}/docs/${id}`), 404);
    }
    const stillThere = await api('GET', `/rooms/${created.v052RoomId}/docs/${doc2.id}`);
    assertStatus(stillThere, 200);
    assert.match(String(stillThere.json.content), /two/);
    assert.equal(await messageCount(), messagesBefore, 'bulk delete is silent');
    const listAfter = await api('GET', `/rooms/${created.v052RoomId}/docs`);
    assert.equal(listAfter.json.counts.total, listBefore.json.counts.total - 2);
    const stagingDirs = (await fs.readdir(path.join(dataDir, 'workspace', created.v052RoomId)))
      .filter((name) => name.startsWith('.bulk-delete-'));
    assert.deepEqual(stagingDirs, [], 'successful bulk delete cleans its staging directory');
  });

  const createFaultRoom = async (client, name) => {
    const response = await client('POST', '/rooms', { body: { name } });
    assertStatus(response, 200);
    return response.json.room.id;
  };
  const createFaultArchivedDoc = async (client, roomId, title, content) => {
    const createdDoc = await client('POST', `/rooms/${roomId}/docs`, { body: { title, content } });
    assertStatus(createdDoc, 200);
    const archived = await client('PATCH', `/rooms/${roomId}/docs/${createdDoc.json.doc.id}`, {
      body: { archived: true },
    });
    assertStatus(archived, 200);
    assert.ok(Number.isFinite(archived.json.doc.archivedAt), 'fixture doc must be archived');
    return archived.json.doc;
  };

  await check('0.5.2 I1: second staging rename failure rolls back staged files without writing the index', async () => {
    await withFaultService([
      {
        id: 'staging-rename-2',
        op: 'rename',
        toIncludes: '.bulk-delete-',
        skip: 1,
        times: 1,
        code: 'EIO',
      },
    ], async ({ api: client, dataDir: faultDir, arm, readLog }) => {
      const room = await createFaultRoom(client, 'v052-fault-staging');
      const docs = [
        await createFaultArchivedDoc(client, room, 'Fault staging one', 'staging-body-one'),
        await createFaultArchivedDoc(client, room, 'Fault staging two', 'staging-body-two'),
      ];
      const ws = path.join(faultDir, 'workspace', room);
      const indexFile = path.join(ws, 'index.json');
      const beforeRaw = await fs.readFile(indexFile);
      const beforeIndex = JSON.parse(beforeRaw.toString('utf8'));
      const beforeUpdatedAt = Object.fromEntries(beforeIndex.docs.map((doc) => [doc.id, doc.updatedAt]));
      const beforeContent = new Map();
      for (const [index, doc] of docs.entries()) {
        beforeContent.set(doc.id, await fs.readFile(path.join(ws, `${doc.id}.md`)));
        assert.equal(beforeContent.get(doc.id).toString('utf8'), ['staging-body-one', 'staging-body-two'][index]);
      }
      const beforeList = await client('GET', `/rooms/${room}/docs`);
      assertStatus(beforeList, 200);
      assert.deepEqual(await readLog(), [], 'fault rules must not fire before the gate is armed');

      await arm();
      const deleted = await client('POST', `/rooms/${room}/docs/bulk-delete`, {
        body: { ids: docs.map((doc) => doc.id) },
      });
      assertStatus(deleted, 500);
      assert.deepEqual(deleted.json, {
        error: 'Could not delete archived documents. No documents were deleted.',
      });

      const afterRaw = await fs.readFile(indexFile);
      assert.equal(afterRaw.equals(beforeRaw), true, 'second staging rename failure must keep index raw bytes identical');
      const afterIndex = JSON.parse(afterRaw.toString('utf8'));
      assert.deepEqual(
        afterIndex.docs.map((doc) => [doc.id, doc.updatedAt, doc.archivedAt]),
        beforeIndex.docs.map((doc) => [doc.id, doc.updatedAt, doc.archivedAt]),
        'documents and updatedAt must be unchanged',
      );
      const afterList = await client('GET', `/rooms/${room}/docs`);
      assertStatus(afterList, 200);
      assert.deepEqual(afterList.json, beforeList.json, 'list and counts must match the pre-request state');
      for (const doc of docs) {
        const detail = await client('GET', `/rooms/${room}/docs/${doc.id}`);
        assertStatus(detail, 200);
        assert.equal(detail.json.doc.updatedAt, beforeUpdatedAt[doc.id], `${doc.id} updatedAt must not change`);
        assert.equal(detail.json.doc.archivedAt, doc.archivedAt, `${doc.id} archivedAt must not change`);
        assert.equal(detail.json.content, beforeContent.get(doc.id).toString('utf8'), `${doc.id} must stay readable`);
        const contentRaw = await fs.readFile(path.join(ws, `${doc.id}.md`));
        assert.equal(contentRaw.equals(beforeContent.get(doc.id)), true, `${doc.id} file bytes must be restored`);
      }
      const entries = await fs.readdir(ws);
      assert.deepEqual(
        entries.filter((name) => name.startsWith('.bulk-delete-') || name.startsWith('index.json.')),
        [],
        'rollback must remove staging and temp files',
      );
      const log = await readLog();
      const ruleLog = log.filter((entry) => entry.rule === 'staging-rename-2');
      assert.deepEqual(ruleLog.map((entry) => entry.action), ['skipped', 'applied']);
      assert.equal(ruleLog[1].op, 'rename');
      assert.ok(String(ruleLog[1].to).includes('.bulk-delete-'), 'applied fault must target the staging rename');
    });
  });

  await check('0.5.2 I1: index atomic-write failure rolls back all staged renames and leaves index unchanged', async () => {
    await withFaultService([
      {
        id: 'index-write-fail',
        op: 'rename',
        toRegex: 'index\\.json$',
        times: 1,
        code: 'EIO',
      },
    ], async ({ api: client, dataDir: faultDir, arm, readLog }) => {
      const room = await createFaultRoom(client, 'v052-fault-index');
      const docs = [
        await createFaultArchivedDoc(client, room, 'Fault index one', 'index-body-one'),
        await createFaultArchivedDoc(client, room, 'Fault index two', 'index-body-two'),
      ];
      const ws = path.join(faultDir, 'workspace', room);
      const indexFile = path.join(ws, 'index.json');
      const beforeRaw = await fs.readFile(indexFile);
      const beforeIndex = JSON.parse(beforeRaw.toString('utf8'));
      const beforeUpdatedAt = Object.fromEntries(beforeIndex.docs.map((doc) => [doc.id, doc.updatedAt]));
      const beforeContent = new Map();
      for (const [index, doc] of docs.entries()) {
        beforeContent.set(doc.id, await fs.readFile(path.join(ws, `${doc.id}.md`)));
        assert.equal(beforeContent.get(doc.id).toString('utf8'), ['index-body-one', 'index-body-two'][index]);
      }
      const beforeList = await client('GET', `/rooms/${room}/docs`);
      assertStatus(beforeList, 200);
      assert.deepEqual(await readLog(), [], 'fault rules must not fire before the gate is armed');

      await arm();
      const deleted = await client('POST', `/rooms/${room}/docs/bulk-delete`, {
        body: { ids: docs.map((doc) => doc.id) },
      });
      assertStatus(deleted, 500);
      assert.deepEqual(deleted.json, {
        error: 'Could not delete archived documents. No documents were deleted.',
      });

      const afterRaw = await fs.readFile(indexFile);
      assert.equal(afterRaw.equals(beforeRaw), true, 'index write failure must keep index raw bytes identical');
      const afterIndex = JSON.parse(afterRaw.toString('utf8'));
      assert.deepEqual(
        afterIndex.docs.map((doc) => [doc.id, doc.updatedAt]),
        beforeIndex.docs.map((doc) => [doc.id, doc.updatedAt]),
        'index entries and updatedAt must be unchanged',
      );
      const afterList = await client('GET', `/rooms/${room}/docs`);
      assertStatus(afterList, 200);
      assert.deepEqual(afterList.json, beforeList.json, 'list and counts must match the pre-request state');
      for (const doc of docs) {
        const detail = await client('GET', `/rooms/${room}/docs/${doc.id}`);
        assertStatus(detail, 200);
        assert.equal(detail.json.doc.updatedAt, beforeUpdatedAt[doc.id]);
        assert.equal(detail.json.doc.archivedAt, doc.archivedAt);
        assert.equal(detail.json.content, beforeContent.get(doc.id).toString('utf8'), `${doc.id} must stay readable`);
        const contentRaw = await fs.readFile(path.join(ws, `${doc.id}.md`));
        assert.equal(contentRaw.equals(beforeContent.get(doc.id)), true, `${doc.id} staged rename must be rolled back`);
      }
      const entries = await fs.readdir(ws);
      assert.deepEqual(
        entries.filter((name) => name.startsWith('.bulk-delete-') || name.startsWith('index.json.')),
        [],
        'rollback must remove staging and temp files',
      );
      const log = await readLog();
      assert.deepEqual(log.map((entry) => [entry.rule, entry.action]), [['index-write-fail', 'applied']]);
      assert.equal(log[0].op, 'rename');
      assert.match(String(log[0].to), /index\.json$/);
      assert.match(String(log[0].from), /index\.json\..+\.tmp$/);
    });
  });

  await check('0.5.2 I1: post-commit unlink failure still returns 200 and residue is cleaned on next bulk delete', async () => {
    await withFaultService([
      { id: 'post-commit-unlink', op: 'unlink', pathIncludes: '.bulk-delete-', times: 1, code: 'EIO' },
      { id: 'post-commit-rm', op: 'rm', pathIncludes: '.bulk-delete-', times: 1, code: 'EIO' },
    ], async ({ api: client, dataDir: faultDir, arm, readLog, service: faultService }) => {
      const room = await createFaultRoom(client, 'v052-fault-unlink');
      const docs = [
        await createFaultArchivedDoc(client, room, 'Fault unlink one', 'unlink-body-one'),
        await createFaultArchivedDoc(client, room, 'Fault unlink two', 'unlink-body-two'),
        await createFaultArchivedDoc(client, room, 'Fault unlink keep', 'unlink-body-keep'),
        await createFaultArchivedDoc(client, room, 'Fault unlink next', 'unlink-body-next'),
      ];
      const ws = path.join(faultDir, 'workspace', room);
      const indexFile = path.join(ws, 'index.json');
      assert.deepEqual(await readLog(), [], 'fault rules must not fire before the gate is armed');

      await arm();
      const deleted = await client('POST', `/rooms/${room}/docs/bulk-delete`, {
        body: { ids: [docs[0].id, docs[1].id] },
      });
      assertStatus(deleted, 200);
      assert.deepEqual(deleted.json, { deleted: [docs[0].id, docs[1].id] });

      const committedRaw = await fs.readFile(indexFile, 'utf8');
      const committedIndex = JSON.parse(committedRaw);
      assert.deepEqual(committedIndex.docs.map((doc) => doc.id).sort(), [docs[2].id, docs[3].id].sort());
      assert.equal(committedRaw.includes(docs[0].id), false, 'committed index must not reference the first deleted id');
      assert.equal(committedRaw.includes(docs[1].id), false, 'committed index must not reference the second deleted id');
      for (const removed of [docs[0], docs[1]]) {
        assertStatus(await client('GET', `/rooms/${room}/docs/${removed.id}`), 404);
        assert.equal(await pathExists(path.join(ws, `${removed.id}.md`)), false, 'deleted doc must not be at its original path');
      }
      const listAfter = await client('GET', `/rooms/${room}/docs`);
      assertStatus(listAfter, 200);
      assert.deepEqual(listAfter.json.counts, { active: 0, archived: 2, total: 2 });
      assert.deepEqual(listAfter.json.docs.map((doc) => doc.id).sort(), [docs[2].id, docs[3].id].sort());
      const keptDetail = await client('GET', `/rooms/${room}/docs/${docs[2].id}`);
      assertStatus(keptDetail, 200);
      assert.equal(keptDetail.json.content, 'unlink-body-keep');

      const log = await readLog();
      const applied = log.filter((entry) => entry.action === 'applied');
      assert.deepEqual(applied.map((entry) => entry.rule), ['post-commit-unlink', 'post-commit-rm']);
      assert.equal(applied[0].op, 'unlink');
      assert.ok(String(applied[0].path).includes('.bulk-delete-'));
      assert.equal(applied[1].op, 'rm');
      assert.ok(String(applied[1].path).includes('.bulk-delete-'));
      const entriesAfter = await fs.readdir(ws);
      const staging = entriesAfter.filter((name) => name.startsWith('.bulk-delete-'));
      assert.equal(staging.length, 1, 'post-commit cleanup failure leaves one staging directory for best-effort cleanup');
      const stagedFiles = await fs.readdir(path.join(ws, staging[0]));
      assert.deepEqual(stagedFiles, [`${docs[0].id}.md`], 'first staged file survives failed unlink; second unlink succeeded');
      assert.deepEqual(entriesAfter.filter((name) => name.startsWith('index.json.')), [], 'no index temp file may remain');
      const waitForLog = async (needle) => {
        const deadline = Date.now() + 1_500;
        while (Date.now() < deadline) {
          if (`${faultService.logs.stderr}\n${faultService.logs.stdout}`.includes(needle)) return true;
          await sleep(25);
        }
        return false;
      };
      assert.equal(await waitForLog('could not remove a staged archived document file'), true, 'failed unlink must be logged');
      assert.equal(await waitForLog('could not remove the bulk-delete staging directory'), true, 'failed staging cleanup must be logged');

      const next = await client('POST', `/rooms/${room}/docs/bulk-delete`, { body: { ids: [docs[3].id] } });
      assertStatus(next, 200);
      assert.deepEqual(next.json, { deleted: [docs[3].id] });
      const finalEntries = await fs.readdir(ws);
      assert.deepEqual(
        finalEntries.filter((name) => name.startsWith('.bulk-delete-') || name.startsWith('index.json.')),
        [],
        'next bulk delete must sweep the leftover staging directory and clean its own staging',
      );
      assert.deepEqual(finalEntries.sort(), ['index.json', `${docs[2].id}.md`].sort());
      const finalRaw = await fs.readFile(indexFile, 'utf8');
      const finalIndex = JSON.parse(finalRaw);
      assert.deepEqual(finalIndex.docs.map((doc) => doc.id), [docs[2].id]);
      for (const removed of [docs[0], docs[1], docs[3]]) {
        assert.equal(finalRaw.includes(removed.id), false, `final index must not reference ${removed.id}`);
        assertStatus(await client('GET', `/rooms/${room}/docs/${removed.id}`), 404);
      }
      assertStatus(await client('GET', `/rooms/${room}/docs/${docs[2].id}`), 200);
      const finalLog = await readLog();
      assert.deepEqual(
        finalLog.filter((entry) => entry.action === 'applied').map((entry) => entry.rule),
        ['post-commit-unlink', 'post-commit-rm'],
        'exhausted fault rules must not fire again during cleanup',
      );
    });
  });

  await check('0.5.2 I6: HTTP blank ticketId is rejected without changing doc bytes, index or updatedAt', async () => {
    const room = created.v052RoomId;
    const manualId = created.v052ManualDocId;
    const boundId = created.v052DocA;
    assert.ok(manualId && boundId, 'fixture doc ids missing');
    const ws = path.join(dataDir, 'workspace', room);
    const indexFile = path.join(ws, 'index.json');
    const entriesBefore = (await fs.readdir(ws)).sort();
    const rawBefore = new Map();
    for (const name of entriesBefore) {
      const full = path.join(ws, name);
      const stat = await fs.stat(full);
      if (stat.isFile()) rawBefore.set(name, await fs.readFile(full));
    }
    const messagesBefore = await messageCount();
    const manualBefore = await api('GET', `/rooms/${room}/docs/${manualId}`);
    assertStatus(manualBefore, 200);
    const boundBefore = await api('GET', `/rooms/${room}/docs/${boundId}`);
    assertStatus(boundBefore, 200);
    const blankError = 'ticketId must be a non-empty ticket reference or null.';

    for (const blank of ['', '   ']) {
      const patch = await api('PATCH', `/rooms/${room}/docs/${manualId}`, { body: { ticketId: blank } });
      assertStatus(patch, 400);
      assert.equal(patch.json.error, blankError);
      const patchWithContent = await api('PATCH', `/rooms/${room}/docs/${manualId}`, {
        body: { ticketId: blank, content: 'must not be written' },
      });
      assertStatus(patchWithContent, 400);
      assert.equal(patchWithContent.json.error, blankError);
      const post = await api('POST', `/rooms/${room}/docs`, {
        body: { title: `Blank ticket ${JSON.stringify(blank)}`, content: 'must not be created', ticketId: blank },
      });
      assertStatus(post, 400);
      assert.equal(post.json.error, blankError);
      const patchBound = await api('PATCH', `/rooms/${room}/docs/${boundId}`, { body: { ticketId: blank } });
      assertStatus(patchBound, 400);
      assert.equal(patchBound.json.error, blankError);
    }
    assert.equal(await messageCount(), messagesBefore, 'rejected blank ticketId calls must not append messages');
    const entriesAfter = (await fs.readdir(ws)).sort();
    assert.deepEqual(entriesAfter, entriesBefore, 'rejected blank ticketId calls must not create files');
    assert.equal(await fs.readFile(indexFile, 'utf8'), rawBefore.get('index.json').toString('utf8'));
    for (const name of entriesBefore) {
      const full = path.join(ws, name);
      if (!rawBefore.has(name)) continue;
      const afterRaw = await fs.readFile(full);
      assert.equal(afterRaw.equals(rawBefore.get(name)), true, `${name} bytes must be unchanged`);
    }
    const manualAfter = await api('GET', `/rooms/${room}/docs/${manualId}`);
    assertStatus(manualAfter, 200);
    assert.deepEqual(manualAfter.json, manualBefore.json, 'unbound doc detail, ticketId and updatedAt must be unchanged');
    const boundAfter = await api('GET', `/rooms/${room}/docs/${boundId}`);
    assertStatus(boundAfter, 200);
    assert.deepEqual(boundAfter.json, boundBefore.json, 'bound doc detail, ticketId and updatedAt must be unchanged');
  });

  await check('0.5.2 I3: service due history uses the due instant local offset (Asia/Kolkata UTC+05:30) and persists static text', async () => {
    const kolkataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-kolkata-'));
    const kolkataHost = startDummyHost();
    let kolkataChild = null;
    try {
      const hostPort = await listen(kolkataHost.server);
      const callbackUrl = `http://127.0.0.1:${hostPort}`;
      const startKolkata = async (tz) => {
        const port = await freePort();
        const started = startService({
          port,
          callbackUrl,
          dataDir: kolkataDir,
          extraEnv: { TZ: tz },
        });
        const client = createClient(`http://127.0.0.1:${port}`);
        await waitForHealth(client, started);
        return { started, client };
      };

      let current = await startKolkata('Asia/Kolkata');
      kolkataChild = current.started.child;
      let kapi = current.client;
      const roomResponse = await kapi('POST', '/rooms', { body: { name: 'v052-kolkata-timezone' } });
      assertStatus(roomResponse, 200);
      const kolkataRoom = roomResponse.json.room.id;
      const createdTicket = await kapi('POST', `/rooms/${kolkataRoom}/tickets`, {
        body: { title: 'Kolkata history' },
      });
      assertStatus(createdTicket, 200);
      const ticketId = createdTicket.json.ticket.id;
      const due1 = Date.UTC(2026, 11, 27, 12, 30, 0);
      const due2 = Date.UTC(2026, 11, 28, 12, 45, 30);
      const set = await kapi('PATCH', `/rooms/${kolkataRoom}/tickets/${ticketId}`, { body: { dueAt: due1 } });
      assertStatus(set, 200);
      assert.deepEqual(set.json.systemWakes, []);
      assert.equal(set.json.ticket.dueAt, due1);
      assert.equal(set.json.ticket.events.at(-1).kind, 'due');
      assert.equal(set.json.ticket.events.at(-1).text, 'Due set to 2026-12-27 18:00 (UTC+05:30).');
      const changed = await kapi('PATCH', `/rooms/${kolkataRoom}/tickets/${ticketId}`, { body: { dueAt: due2 } });
      assertStatus(changed, 200);
      assert.deepEqual(changed.json.systemWakes, []);
      assert.equal(
        changed.json.ticket.events.at(-1).text,
        'Due changed from 2026-12-27 18:00 (UTC+05:30) to 2026-12-28 18:15 (UTC+05:30).',
      );
      const cleared = await kapi('PATCH', `/rooms/${kolkataRoom}/tickets/${ticketId}`, { body: { dueAt: null } });
      assertStatus(cleared, 200);
      assert.deepEqual(cleared.json.systemWakes, []);
      assert.equal(cleared.json.ticket.events.at(-1).text, 'Due cleared.');
      assert.equal(cleared.json.ticket.dueAt, null);
      const expectedEvents = [
        'Due set to 2026-12-27 18:00 (UTC+05:30).',
        'Due changed from 2026-12-27 18:00 (UTC+05:30) to 2026-12-28 18:15 (UTC+05:30).',
        'Due cleared.',
      ];
      const ticketFile = path.join(kolkataDir, 'tickets', `${kolkataRoom}.json`);
      const rawTickets = await fs.readFile(ticketFile, 'utf8');
      const stored = JSON.parse(rawTickets);
      assert.deepEqual(
        stored.tickets.find((entry) => entry.id === ticketId).events.slice(-3).map((event) => event.text),
        expectedEvents,
      );
      assert.ok(rawTickets.includes('2026-12-27 18:00 (UTC+05:30)'));
      assert.ok(rawTickets.includes('2026-12-28 18:15 (UTC+05:30)'));

      await stopChild(kolkataChild);
      kolkataChild = null;
      current = await startKolkata('UTC');
      kolkataChild = current.started.child;
      kapi = current.client;
      const history = await kapi('GET', `/rooms/${kolkataRoom}/tickets/${ticketId}`);
      assertStatus(history, 200);
      assert.deepEqual(
        history.json.ticket.events.slice(-3).map((event) => event.text),
        expectedEvents,
        'persisted due history text must stay static across a restart in another host timezone',
      );
      const rawBeforeInvalid = await fs.readFile(ticketFile);
      const invalidRange = await kapi('PATCH', `/rooms/${kolkataRoom}/tickets/${ticketId}`, {
        body: { dueAt: 946684799999 },
      });
      assertStatus(invalidRange, 400);
      assert.equal(invalidRange.json.error, 'due must be a safe integer timestamp between 2000-01-01 and 2100-01-01.');
      const invalidType = await kapi('PATCH', `/rooms/${kolkataRoom}/tickets/${ticketId}`, {
        body: { dueAt: '2026-12-27 18:00' },
      });
      assertStatus(invalidType, 400);
      assert.equal(invalidType.json.error, 'due must be a safe integer timestamp between 2000-01-01 and 2100-01-01.');
      const rawAfterInvalid = await fs.readFile(ticketFile);
      assert.equal(rawAfterInvalid.equals(rawBeforeInvalid), true, 'rejected due writes must leave the ticket file unchanged');
    } finally {
      await stopChild(kolkataChild);
      await closeServer(kolkataHost.server).catch(() => undefined);
      await fs.rm(kolkataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  await check('on-disk rooms.json, messages/*.jsonl and wake-state.json parse', async () => {
      // Ticket creation schedules a system event; let the short wake debounce
      // complete so the host ledger snapshot includes its initial attempt.
      await sleep(WAKE_WAIT_MS);
      const store = JSON.parse(await fs.readFile(path.join(dataDir, 'rooms.json'), 'utf8'));
      assert.equal(store.v, 1);
      assert.ok(Array.isArray(store.rooms), 'rooms is not an array');
      assert.deepEqual(store.rooms.map((room) => room.name).sort(), ['agent-led', 'build-2', 'ops', 'v052-due-and-docs']);

      const build = store.rooms.find((room) => room.id === roomId());
      assert.ok(build, 'build room missing from rooms.json');
      assert.equal(build.notify, 'all');
      assert.deepEqual(build.members.map((member) => member.sessionId), ['ses_aaaa']);
      assert.ok(Number.isFinite(build.createdAt), 'missing createdAt in rooms.json');

      let messageTotal = 0;
      for (const room of store.rooms) {
        const file = path.join(dataDir, 'messages', `${room.id}.jsonl`);
        const lines = (await fs.readFile(file, 'utf8')).split('\n').filter((line) => line.trim());
        assert.ok(lines.length >= 1, `${file} is empty`);
        for (const [index, line] of lines.entries()) {
          let message;
          try {
            message = JSON.parse(line);
          } catch (error) {
            throw new Error(`${file} line ${index + 1} is not JSON: ${error.message}; line=${line}`);
          }
          assert.equal(message.v, 1, `${file} line ${index + 1} has v=${message.v}`);
          assert.equal(typeof message.id, 'string', `${file} line ${index + 1} has no id`);
          assert.equal(message.roomId, room.id, `${file} line ${index + 1} belongs to ${message.roomId}`);
        }
        messageTotal += lines.length;
      }
      assert.ok(messageTotal >= 5, `expected at least 5 messages on disk, got ${messageTotal}`);

      const ticketFile = path.join(dataDir, 'tickets', `${roomId()}.json`);
      const ticketStore = JSON.parse(await fs.readFile(ticketFile, 'utf8'));
      assert.equal(ticketStore.v, 1);
      assert.equal(ticketStore.next, 2);
      assert.equal(ticketStore.tickets.length, 1);
      assert.equal(ticketStore.tickets[0].id, created.ticketId);
      assert.equal(ticketStore.tickets[0].status, 'done');
      assert.ok(ticketStore.tickets[0].events.length >= 4, 'the ticket history should be on disk');
      for (const event of ticketStore.tickets[0].events) {
        assert.ok(Number.isFinite(event.ts), 'every ticket event needs a timestamp');
        assert.equal(typeof event.text, 'string');
      }

      let wakeText = null;
      try {
        wakeText = await fs.readFile(path.join(dataDir, 'wake-state.json'), 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      if (wakeText !== null) {
        const wake = JSON.parse(wakeText);
        assert.equal(wake.v, 1);
        assert.ok(wake.budget, 'wake-state.json has no budget');
        assert.ok(Number.isFinite(wake.budget.windowStart), 'wake-state.json budget.windowStart is not a number');
        assert.ok(Number.isFinite(wake.budget.agent), 'wake-state.json budget.agent is not a number');
        assert.ok(Number.isFinite(wake.budget.human), 'wake-state.json budget.human is not a number');
        assert.ok(wake.budget.rooms && typeof wake.budget.rooms === 'object', 'wake-state.json has no per-room counts');
        assert.ok(wake.metrics && typeof wake.metrics === 'object', 'wake-state.json has no 24h metrics');
        assert.deepEqual(wake.limits, {
          agentLimit: 100,
          roomLimit: 40,
          hostPromptLimit: 60,
          hostPromptWindowMs: 3_600_000,
          quotaWarnPercent: 80,
        });
        // Serial fixture checks may let the pending ticket decision event
        // retry. Its force-priority retry remains attributable by prompt class.
        const sends = dummy.calls.filter((call) => call.method === 'sessions.send');
        assert.equal(Array.isArray(wake.hostPrompt?.events), true, 'hostPrompt.events is not an array');
        assert.equal(wake.hostPrompt.events.length, sends.length, 'every failed host send must keep exactly one uncertain host slot');
        assert.ok(wake.hostPrompt.events.every((event) => event.outcome === 'uncertain'), 'failed sends must remain uncertain');
        const kinds = wake.hostPrompt.events.map((event) => event.kind);
        assert.ok(kinds.includes('agent') && kinds.includes('human') && kinds.includes('force'), 'fixture must cover agent, force and human host-prompt kinds');
        const ticketSystemSends = sends.filter((call) => call.promptClass === 'ticket-system-event');
        assert.ok(ticketSystemSends.length >= 1, 'ticket assignment system event must reach the dummy host');
        assert.equal(kinds.filter((kind) => kind === 'force').length, ticketSystemSends.length, 'each force slot must correspond to a ticket system-event send attempt');
        const ticketEventId = `ticket:${created.ticketId}:v1:assigned`;
        const ticketEvent = wake.events?.[ticketEventId];
        assert.ok(ticketEvent, 'the ticket system event remains registered after the failed host callback');
        assert.equal(ticketEvent.state, 'pending', 'failed ticket system event remains eligible for retry');
        const ticketRef = wake.pending?.ses_aaaa?.find((ref) => ref.eventId === ticketEventId);
        assert.ok(ticketRef, 'the failed ticket system event remains in the pending queue');
        assert.equal(ticketRef.attempts, ticketSystemSends.length, 'each send of this event increments the same pending event retry count');
        assert.equal(sends.length, kinds.length, 'every dummy sessions.send attempt must be represented in the host prompt ledger');
        const kindCounts = Object.fromEntries(['agent', 'human', 'force'].map((kind) => [kind, kinds.filter((entry) => entry === kind).length]));
        console.log(`Host prompt fixture: sends=${sends.length}, kinds=${JSON.stringify(kindCounts)}, ticket-event attempts=${ticketSystemSends.length}, pending event attempts=${ticketRef.attempts}`);
        assert.deepEqual(wake.quotaNotices, {});
        assert.ok(wake.quota && Number.isFinite(wake.quota.asOf), 'wake-state.json has no quota snapshot');
        assert.deepEqual(wake.quota.pools.agent, { used: 0, limit: 100, remaining: 100, percent: 0, full: false });
        assert.equal(JSON.stringify(wake.quota).includes('ses_'), false, 'quota snapshot must not contain session ids');
        assert.ok(wake.cursors && typeof wake.cursors === 'object', 'wake-state.json has no cursors object');
        assert.ok(Number.isFinite(wake.skipped), 'wake-state.json skipped is not a number');
      }
    });
  } catch (error) {
    failures += 1;
    checks.push({ name: 'setup', ok: false, error });
    console.log('FAIL  setup');
    console.log(String(error?.stack ?? error).replace(/^/gm, '      '));
  } finally {
    await stopChild(service?.child);
    if (dummy?.server) await closeServer(dummy.server);

    if (failures > 0) {
      console.log('');
      if (service) {
        console.log('--- service stdout ---');
        console.log(service.logs.stdout.trim() || '(empty)');
        console.log('--- service stderr ---');
        console.log(service.logs.stderr.trim() || '(empty)');
      }
      if (dataDir) console.log(`Temp store kept for inspection: ${dataDir}`);
    } else if (dataDir) {
      await fs.rm(dataDir, { recursive: true, force: true });
    }

    if (dummy) {
      const sends = dummy.calls.filter((call) => call.method === 'sessions.send').length;
      const wakeFailed = dummy.calls.filter((call) => call.method === 'panels.emit' && call.topic === 'wake-failed').length;
      console.log('');
      console.log(`Dummy host callback requests: ${dummy.calls.length} (${sends} sessions.send, ${wakeFailed} wake-failed emits)`);
      console.log(`Session send prompt classes: ${JSON.stringify(dummy.calls.filter((call) => call.method === 'sessions.send').map((call) => call.promptClass))}`);
    }
    console.log(`${checks.length} checks, ${failures} failed`);
    const code = failures > 0 ? 1 : 0;
    console.log(code === 0 ? 'PASS' : 'FAIL');
    await new Promise((resolve) => process.stdout.write('', resolve));
    process.exit(code);
  }
};

await main();
