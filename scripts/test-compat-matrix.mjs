#!/usr/bin/env node
// #53 four-quadrant Hub compatibility matrix.
//
// Materializes the real 0.3.10 Hub and node bundles from git commit 61ac988 and
// runs all four combinations against the built 0.5.2 artifacts:
//
//   new node (0.5.2) x new Hub (0.5.2)
//   new node (0.5.2) x old Hub (0.3.10)
//   old node (0.3.10) x new Hub (0.5.2)
//   old node (0.3.10) x old Hub (0.3.10)
//
// On new node x old Hub it also proves:
// - both service and plugin creation paths refuse inquiry-group with 409
//   hub_unsupported before writing any entity, message or sync event;
// - a local (non-shared) room still creates and answers an inquiry-group;
// - ordinary sync keeps flowing after the refusal;
// - a seeded poison approval.upsert in pending is isolated by HTTP 400 bisect
//   and the following valid message.append still lands (flush never sticks).
//
// Uses only isolated temp fixtures; no live Hub, data or credentials are touched.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 0.5.2: the current build version comes from package.json; the old side
// stays pinned to the 0.3.10 commit.
const REPO_VERSION = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).version;
const OLD_COMMIT = '61ac988';
const ADMIN = 'compat-matrix-admin-token-0123456789abcdefghijklmnopqrstuvwxyz';
const LOCAL_TOKEN = 'compat-matrix-service-token';
const WORKER_SESSION = 'ses_compat_worker';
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
const closeServer = (server) => new Promise((resolve) => {
  if (!server) return resolve();
  server.closeAllConnections?.();
  server.close(resolve);
});

const request = async (base, method, pathname, options = {}) => {
  const headers = { accept: 'application/json' };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(base + pathname, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, text, data };
};

const waitFor = async (label, fn, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
};

const readJsonFile = async (file) => {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
};

const stopChild = async (child) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    sleep(3_000).then(() => false),
  ]);
  if (!exited && process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  }
};

const spawnWithLogs = (command, args, options) => {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const logs = { out: '', err: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.out += chunk; });
  child.stderr.on('data', (chunk) => { logs.err += chunk; });
  return { child, logs };
};

const materializeOld = async (root) => {
  const oldHubDir = path.join(root, 'old-hub');
  const oldServiceDir = path.join(root, 'old-service');
  await fs.mkdir(path.join(oldHubDir, 'public'), { recursive: true });
  await fs.mkdir(oldServiceDir, { recursive: true });
  const show = (spec) => execFileSync('git', ['show', `${OLD_COMMIT}:${spec}`], {
    cwd: ROOT,
    maxBuffer: 32 * 1024 * 1024,
  });
  await fs.writeFile(path.join(oldHubDir, 'main.js'), show('hub/main.js'));
  await fs.writeFile(path.join(oldHubDir, 'package.json'), JSON.stringify({ type: 'module' }));
  for (const file of ['index.html', 'sw.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png']) {
    await fs.writeFile(path.join(oldHubDir, 'public', file), show(`hub/public/${file}`));
  }
  await fs.writeFile(path.join(oldServiceDir, 'main.js'), show('service/main.js'));
  await fs.writeFile(path.join(oldServiceDir, 'package.json'), JSON.stringify({ type: 'module' }));
  return { oldHubDir, oldServiceDir };
};

const choices = [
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
  { id: 'notes', prompt: 'Anything else to add?', kind: 'text', required: false, allowNA: false },
];

const pluginGroupCall = (nodeDir, roomId, questions) => {
  const code = `
    import { pathToFileURL } from 'node:url';
    const plugin = (await import(pathToFileURL(process.argv[1]).href)).default;
    const tools = [];
    await plugin.setup({ tool: { transform: async (fn) => fn({ add: (tool) => tools.push(tool) }) } });
    const tool = tools.find((entry) => entry.name === 'room_approval_request');
    const result = await tool.execute({
      room: process.argv[2],
      kind: 'inquiry-group',
      title: 'Compat plugin group',
      questions: JSON.parse(process.argv[3]),
    }, { sessionID: '${WORKER_SESSION}' });
    process.stdout.write(JSON.stringify({ content: result.content }));
  `;
  const out = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', code, path.join(ROOT, 'plugin', 'index.js'), roomId, JSON.stringify(questions)],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        OPENCHAMBER_AGENT_ROOMS_DIR: nodeDir,
        OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(nodeDir, 'leads'),
      },
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  const line = out.trim().split(/\r?\n/).filter(Boolean).pop() || '{}';
  return JSON.parse(line).content;
};

const main = async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-compat-'));
  const old = await materializeOld(tmpRoot);
  const host = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE', message: 'compat matrix stub' } }));
    });
  });
  const hostPort = await listen(host);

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

  const matrix = [];
  const openPairs = [];

  const makePair = async (label, hubVersion, nodeVersion) => {
    const dir = path.join(tmpRoot, label);
    const hubData = path.join(dir, 'hub-data');
    const nodeData = path.join(dir, 'node-data');
    await fs.mkdir(hubData, { recursive: true });
    await fs.mkdir(nodeData, { recursive: true });
    const hubPort = await freePort();
    const servicePort = await freePort();
    const hubBase = `http://127.0.0.1:${hubPort}`;
    const localBase = `http://127.0.0.1:${servicePort}`;
    const hubArgs = hubVersion === 'old'
      ? { command: path.join(old.oldHubDir, 'main.js'), cwd: old.oldHubDir }
      : { command: path.join(ROOT, 'hub', 'main.js'), cwd: ROOT };
    const hubProc = spawnWithLogs(process.execPath, [hubArgs.command], {
      cwd: hubArgs.cwd,
      env: {
        ...process.env,
        HUB_HOST: '127.0.0.1',
        HUB_PORT: String(hubPort),
        HUB_DATA_DIR: hubData,
        HUB_ADMIN_TOKEN: ADMIN,
        HUB_ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
        HUB_VAPID_SUBJECT: 'mailto:compat@example.invalid',
      },
    });
    const hubHealth = await waitFor(`${label} Hub health`, async () => {
      if (hubProc.child.exitCode !== null) {
        throw new Error(`Hub exited (${hubProc.child.exitCode})\n${hubProc.logs.out}\n${hubProc.logs.err}`);
      }
      const answer = await request(hubBase, 'GET', '/health', { timeoutMs: 1_500 });
      return answer.status === 200 ? answer : null;
    }, 20_000);

    const admin = (method, pathname, body) => request(hubBase, method, pathname, { token: ADMIN, body });
    const token = await admin('POST', '/v1/admin/registration-tokens', { ttlSeconds: 900 });
    assert.equal(token.status, 200, `registration token failed: ${token.text}`);
    await fs.writeFile(path.join(nodeData, 'hub.json'), JSON.stringify({
      url: hubBase,
      name: `Compat ${nodeVersion} node`,
      registrationToken: token.data.token,
      allowPrivateHttp: true,
    }, null, 2), 'utf8');

    const nodeArgs = nodeVersion === 'old'
      ? { command: path.join(old.oldServiceDir, 'main.js'), cwd: old.oldServiceDir }
      : { command: path.join(ROOT, 'service', 'main.js'), cwd: ROOT };
    const startNode = () => spawnWithLogs(process.execPath, [nodeArgs.command], {
      cwd: nodeArgs.cwd,
      env: {
        ...process.env,
        OPENCHAMBER_SERVICE_PORT: String(servicePort),
        OPENCHAMBER_SERVICE_TOKEN: LOCAL_TOKEN,
        OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${hostPort}`,
        OPENCHAMBER_AGENT_ROOMS_DIR: nodeData,
        OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(nodeData, 'leads'),
        OPENCHAMBER_AGENT_ROOMS_NOTICE_MS: '200',
      },
    });
    let nodeProc = startNode();
    const local = (method, pathname, body) => request(localBase, method, pathname, { token: LOCAL_TOKEN, body });
    const waitNodeHealth = async () => {
      const answer = await waitFor(`${label} node health`, async () => {
        if (nodeProc.child.exitCode !== null) {
          throw new Error(`node exited (${nodeProc.child.exitCode})\n${nodeProc.logs.out}\n${nodeProc.logs.err}`);
        }
        const health = await local('GET', '/health');
        return health.status === 200 ? health : null;
      }, 20_000);
      return answer;
    };
    const nodeHealth = await waitNodeHealth();
    const nodeVersionOnHub = async () => {
      const nodes = await admin('GET', '/v1/admin/nodes');
      return nodes.data?.nodes?.[0]?.version ?? null;
    };

    const pair = {
      label,
      hubVersion,
      nodeVersion,
      dir,
      hubBase,
      localBase,
      nodeData,
      admin,
      local,
      hubHealth,
      nodeHealth,
      nodeVersionOnHub,
      hubProc,
      get nodeProc() { return nodeProc; },
      hubLogs: hubProc.logs,
      get nodeLogs() { return nodeProc.logs; },
      restartNode: async () => {
        await stopChild(nodeProc.child);
        nodeProc = startNode();
        return waitNodeHealth();
      },
      stop: async () => {
        await stopChild(nodeProc.child);
        await stopChild(hubProc.child);
        if (pair.hubLogs.err) console.log(`[${label}] hub stderr: ${pair.hubLogs.err.trim()}`);
        if (pair.nodeLogs.err) console.log(`[${label}] node stderr: ${pair.nodeLogs.err.trim()}`);
      },
    };
    openPairs.push(pair);
    return pair;
  };

  const setupSharedRoom = async (pair) => {
    const created = await pair.local('POST', '/rooms', { name: `Compat ${pair.label} room` });
    assert.equal(created.status, 200, created.text);
    const roomId = created.data.room.id;
    const joined = await pair.local('POST', `/rooms/${roomId}/join`, { sessionId: WORKER_SESSION, handle: 'worker' });
    assert.equal(joined.status, 200, joined.text);
    const patched = await pair.local('PATCH', `/rooms/${roomId}`, { remote: true });
    assert.equal(patched.status, 200, patched.text);
    const entry = await waitFor(`${pair.label} shared room on Hub`, async () => {
      const rooms = await pair.admin('GET', '/v1/admin/rooms');
      return rooms.data?.rooms?.find((item) => item.roomId === roomId) ?? null;
    });
    const nodeId = entry.nodeId;
    const posted = await pair.local('POST', `/rooms/${roomId}/post`, { text: `compat hello from ${pair.label}` });
    assert.equal(posted.status, 200, posted.text);
    await waitFor(`${pair.label} message on Hub`, async () => {
      const detail = await pair.admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
      return detail.status === 200
        && detail.data?.messages?.some((message) => message.text === `compat hello from ${pair.label}`);
    });
    return { roomId, nodeId };
  };

  const approve = async (pair, roomId, title) => pair.local('POST', `/rooms/${roomId}/approvals`, {
    kind: 'approval',
    title,
    body: 'Legacy approval from the compatibility matrix.',
  });

  try {
    // -----------------------------------------------------------------------
    // Quadrant 1: new node x new Hub
    // -----------------------------------------------------------------------
    const nn = await makePair('new-new', 'new', 'new');
    await check('new node x new Hub: /health advertises inquiry-group and a shared group syncs', async () => {
      assert.equal(nn.hubHealth.data.version, REPO_VERSION);
      assert.deepEqual(nn.hubHealth.data.capabilities, ['inquiry-group', 'ticket-due']);
      assert.equal(await nn.nodeVersionOnHub(), REPO_VERSION);
      matrix.push({
        quadrant: `new node ${REPO_VERSION} x new Hub ${REPO_VERSION}`,
        hubHealth: { version: nn.hubHealth.data.version, capabilities: nn.hubHealth.data.capabilities },
        result: 'inquiry-group allowed',
      });
      const { roomId, nodeId } = await setupSharedRoom(nn);
      const created = await nn.local('POST', `/rooms/${roomId}/approvals`, {
        kind: 'inquiry-group',
        title: 'Compat new-new group',
        questions: choices,
      });
      assert.equal(created.status, 200, created.text);
      const groupId = created.data.approval.id;
      const row = await waitFor('new-new group on Hub', async () => {
        const list = await nn.admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}/approvals?status=pending`);
        return list.data?.approvals?.find((entry) => entry.id === groupId) ?? null;
      });
      assert.equal(row.kind, 'inquiry-group');
      assert.equal(row.questions.length, 2);
    });
    await nn.stop();

    // -----------------------------------------------------------------------
    // Quadrant 2: new node x old Hub (0.3.10)
    // -----------------------------------------------------------------------
    const no = await makePair('new-old', 'old', 'new');
    let poisonResult = null;
    await check('new node x old Hub 0.3.10: /health has no capabilities and both create paths refuse groups', async () => {
      assert.equal(no.hubHealth.data.version, '0.3.10');
      assert.equal(no.hubHealth.data.capabilities, undefined);
      assert.equal(await no.nodeVersionOnHub(), REPO_VERSION);
      const { roomId, nodeId } = await setupSharedRoom(no);
      const approvalsFile = path.join(no.nodeData, 'approvals', `${roomId}.json`);
      const messagesFile = path.join(no.nodeData, 'messages', `${roomId}.jsonl`);
      const approvalsBefore = await fs.readFile(approvalsFile, 'utf8').catch(() => '');
      const messagesBefore = await fs.readFile(messagesFile, 'utf8').catch(() => '');

      const viaService = await no.local('POST', `/rooms/${roomId}/approvals`, {
        kind: 'inquiry-group',
        title: 'Compat refused group',
        questions: choices,
      });
      assert.equal(viaService.status, 409, viaService.text);
      assert.equal(viaService.data.code, 'hub_unsupported');
      assert.ok(viaService.data.error.includes('0.3.10'), viaService.data.error);
      assert.ok(viaService.data.error.includes('does not support inquiry-group'), viaService.data.error);
      assert.ok(viaService.data.error.includes('no request was created'), viaService.data.error);

      const viaPlugin = pluginGroupCall(no.nodeData, roomId, choices);
      assert.ok(viaPlugin.startsWith('Agent Rooms: '), viaPlugin);
      assert.ok(viaPlugin.includes('0.3.10'), viaPlugin);
      assert.ok(viaPlugin.includes('does not support inquiry-group'), viaPlugin);
      assert.ok(viaPlugin.includes('no request was created'), viaPlugin);

      assert.equal(await fs.readFile(approvalsFile, 'utf8').catch(() => ''), approvalsBefore, 'no entity is written');
      assert.equal(await fs.readFile(messagesFile, 'utf8').catch(() => ''), messagesBefore, 'no request message is written');

      // The refusal leaves the queue healthy: a normal message still syncs.
      await no.local('POST', `/rooms/${roomId}/post`, { text: 'compat after refusal still syncs' });
      await waitFor('message after refusal on old Hub', async () => {
        const detail = await no.admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
        return detail.status === 200
          && detail.data?.messages?.some((message) => message.text === 'compat after refusal still syncs');
      });
      const hubApprovals = await no.admin('GET', '/v1/admin/approvals');
      assert.equal(hubApprovals.data.approvals.some((entry) => entry.kind === 'inquiry-group'), false);
      matrix.push({
        quadrant: `new node ${REPO_VERSION} x old Hub 0.3.10`,
        hubHealth: { version: no.hubHealth.data.version, capabilities: no.hubHealth.data.capabilities ?? null },
        serviceCreate: { status: viaService.status, code: viaService.data.code, error: viaService.data.error },
        pluginCreate: { content: viaPlugin },
        result: 'inquiry-group refused before writing; queue still syncs',
      });
    });

    await check('new node x old Hub 0.3.10: a local non-shared room still creates and answers a group', async () => {
      const created = await no.local('POST', '/rooms', { name: 'Compat local room' });
      assert.equal(created.status, 200, created.text);
      const localRoomId = created.data.room.id;
      const group = await no.local('POST', `/rooms/${localRoomId}/approvals`, {
        kind: 'inquiry-group',
        title: 'Compat local group on old Hub',
        questions: choices,
      });
      assert.equal(group.status, 200, group.text);
      const decided = await no.local('POST', `/rooms/${localRoomId}/approvals/${group.data.approval.id}/decide`, {
        answers: [{ questionId: 'scope', state: 'value', value: 'test' }],
        decisionId: `dec_compat_local_${Date.now().toString(36)}`,
        expectedVersion: 1,
      });
      assert.equal(decided.status, 200, decided.text);
      assert.deepEqual(
        decided.data.approval.decision.answers.map((answer) => [answer.questionId, answer.state]),
        [['scope', 'value'], ['notes', 'skipped']],
      );
      const matrixRow = matrix.find((entry) => entry.quadrant.startsWith('new node'));
      if (matrixRow) matrixRow.localRoom = { createStatus: group.status, decideStatus: decided.status, answers: decided.data.approval.decision.answers };
    });

    await check('new node x old Hub 0.3.10: a poison event is isolated by 400 bisect and the next event still lands', async () => {
      const rooms = await no.admin('GET', '/v1/admin/rooms');
      const shared = rooms.data.rooms.find((entry) => entry.name.startsWith('Compat new-old room'));
      assert.ok(shared, 'shared room missing on old Hub');
      const { roomId, nodeId } = shared;
      const stateFile = path.join(no.nodeData, 'hub-state.json');
      await waitFor('pending queue drained before poison seed', async () => {
        const state = await readJsonFile(stateFile);
        return state && Array.isArray(state.pending) && state.pending.length === 0 ? state : null;
      }, 20_000);

      await stopChild(no.nodeProc.child);
      const state = await readJsonFile(stateFile);
      assert.ok(state?.nodeSecret, 'hub-state.json must carry node credentials');
      const now = Date.now();
      state.pending.push(
        {
          eventId: 'ev_compat_poison_group',
          seq: ++state.seq,
          event: {
            type: 'approval.upsert',
            roomId,
            approval: {
              id: 'a_0000000000aa',
              roomId,
              kind: 'inquiry-group',
              status: 'pending',
              title: 'Compat poison group',
              body: '',
              options: [],
              questions: choices.map((question) => ({ ...question, options: question.options ?? [] })),
              requestedBy: { handle: 'worker' },
              assignee: { sessionId: null, handle: 'you' },
              expiresAt: now + 3_600_000,
              version: 1,
              events: [{ ts: now, kind: 'created', by: 'worker', text: 'Poison group.' }],
              createdAt: now,
              updatedAt: now,
            },
          },
        },
        {
          eventId: 'ev_compat_valid_after_poison',
          seq: ++state.seq,
          event: {
            type: 'message.append',
            roomId,
            message: {
              id: 'm_compat_after_poison',
              ts: now + 1,
              author: { kind: 'agent', handle: 'worker' },
              text: 'compat valid message after poison',
              mentions: [],
            },
          },
        },
      );
      await fs.writeFile(stateFile, JSON.stringify(state), 'utf8');
      await no.restartNode();

      const settled = await waitFor('poison isolated and pending drained', async () => {
        const current = await readJsonFile(stateFile);
        if (!current) return null;
        const unsyncable = Array.isArray(current.unsyncable) ? current.unsyncable : [];
        const poison = unsyncable.find((entry) => entry.eventId === 'ev_compat_poison_group');
        return poison && current.pending.length === 0 ? { current, poison } : null;
      }, 25_000);
      assert.equal(settled.poison.type, 'approval.upsert');
      assert.match(settled.poison.reason, /approval snapshot is invalid/i);
      const valid = settled.current.pending.some((entry) => entry.eventId === 'ev_compat_valid_after_poison');
      assert.equal(valid, false, 'the valid event was delivered, not left in pending');

      await waitFor('valid event after poison on old Hub', async () => {
        const detail = await no.admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
        return detail.status === 200
          && detail.data?.messages?.some((message) => message.id === 'm_compat_after_poison');
      });
      await no.local('POST', `/rooms/${roomId}/post`, { text: 'compat after poison still syncs' });
      await waitFor('new message after poison on old Hub', async () => {
        const detail = await no.admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
        return detail.status === 200
          && detail.data?.messages?.some((message) => message.text === 'compat after poison still syncs');
      });
      poisonResult = {
        isolatedEventId: settled.poison.eventId,
        reason: settled.poison.reason,
        validEventDelivered: true,
        followupMessageSynced: true,
      };
      const matrixRow = matrix.find((entry) => entry.quadrant === `new node ${REPO_VERSION} x old Hub 0.3.10`);
      if (matrixRow) matrixRow.poisonIsolation = poisonResult;
    });
    await no.stop();

    // -----------------------------------------------------------------------
    // Quadrant 3: old node x new Hub
    // -----------------------------------------------------------------------
    const on = await makePair('old-new', 'new', 'old');
    await check(`old node 0.3.10 x new Hub ${REPO_VERSION}: room, message and legacy approval still sync`, async () => {
      assert.equal(on.hubHealth.data.version, REPO_VERSION);
      assert.deepEqual(on.hubHealth.data.capabilities, ['inquiry-group', 'ticket-due']);
      assert.equal(await on.nodeVersionOnHub(), '0.3.10');
      const { roomId, nodeId } = await setupSharedRoom(on);
      const approval = await approve(on, roomId, 'Compat old node approval on new Hub');
      assert.equal(approval.status, 200, approval.text);
      const approvalId = approval.data.approval.id;
      const row = await waitFor('old node approval on new Hub', async () => {
        const list = await on.admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}/approvals?status=pending`);
        return list.data?.approvals?.find((entry) => entry.id === approvalId) ?? null;
      });
      assert.equal(row.kind, 'approval');
      assert.equal(row.status, 'pending');
      matrix.push({
        quadrant: `old node 0.3.10 x new Hub ${REPO_VERSION}`,
        hubHealth: { version: on.hubHealth.data.version, capabilities: on.hubHealth.data.capabilities },
        nodeVersion: await on.nodeVersionOnHub(),
        legacyApproval: { status: approval.status, kind: row.kind, synced: true },
        result: 'legacy room/message/approval sync works',
      });
    });
    await on.stop();

    // -----------------------------------------------------------------------
    // Quadrant 4: old node x old Hub
    // -----------------------------------------------------------------------
    const oo = await makePair('old-old', 'old', 'old');
    await check('old node 0.3.10 x old Hub 0.3.10: baseline room, message and legacy approval sync', async () => {
      assert.equal(oo.hubHealth.data.version, '0.3.10');
      assert.equal(await oo.nodeVersionOnHub(), '0.3.10');
      const { roomId, nodeId } = await setupSharedRoom(oo);
      const approval = await approve(oo, roomId, 'Compat old node approval on old Hub');
      assert.equal(approval.status, 200, approval.text);
      const approvalId = approval.data.approval.id;
      const row = await waitFor('old node approval on old Hub', async () => {
        const list = await oo.admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}/approvals?status=pending`);
        return list.data?.approvals?.find((entry) => entry.id === approvalId) ?? null;
      });
      assert.equal(row.kind, 'approval');
      assert.equal(row.status, 'pending');
      matrix.push({
        quadrant: 'old node 0.3.10 x old Hub 0.3.10',
        hubHealth: { version: oo.hubHealth.data.version, capabilities: oo.hubHealth.data.capabilities ?? null },
        nodeVersion: await oo.nodeVersionOnHub(),
        legacyApproval: { status: approval.status, kind: row.kind, synced: true },
        result: 'baseline room/message/approval sync works',
      });
    });
    await oo.stop();
  } finally {
    for (const pair of openPairs) {
      await stopChild(pair.nodeProc.child).catch(() => undefined);
      await stopChild(pair.hubProc.child).catch(() => undefined);
    }
    await closeServer(host).catch(() => undefined);
    if (failures) {
      console.log(`Temp fixtures kept for inspection: ${tmpRoot}`);
    } else {
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  console.log('\nFour-quadrant compatibility matrix (observed):');
  for (const entry of matrix) {
    console.log(JSON.stringify(entry));
  }
  console.log(`\n${checks.length} checks, ${failures} failed.`);
  if (failures) process.exitCode = 1;
};

await main();
