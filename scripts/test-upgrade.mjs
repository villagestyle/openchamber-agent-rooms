#!/usr/bin/env node
// Upgrade regression test for hub-state.json.
//
// 0.2.3 wrote room entries without approvalsVersion / approvalVersions. The
// 0.3.0/0.3.1 loader copied them unchanged, so syncApprovals() called
// Object.keys(undefined), threw a TypeError before persist(), and the node kept
// retrying every 4 s with a cursor that never moved.
//
// This test starts the real local service (service/main.js) against a
// throwaway Hub endpoint. The seeded state mixes a 0.2.3-shaped room, a
// 0.3.0-shaped room, torn fields (null / arrays / strings) and a room that is
// missing from the state file, then proves every cursor advances, approvals are
// recorded and the Hub receives the events. A second phase starts a fresh
// install with no hub-state.json at all.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL_TOKEN = 'upgrade-test-service-token';
const NODE_ID = 'node_upgradetest';
const NODE_SECRET = 'node-secret-for-upgrade-test';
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
const request = async (base, method, pathname, options = {}) => {
  const headers = { accept: 'application/json' };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const response = await fetch(base + pathname, {
    method,
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, text, data };
};
const waitFor = async (label, fn, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ''}`);
};
const exists = (file) => fs.access(file).then(() => true, () => false);
const writeJson = async (file, value) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
};
const readJson = async (file) => {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
};

const fixtureRoom = (id, name) => ({
  id,
  name,
  createdAt: Date.now(),
  createdBy: 'user',
  owner: 'you',
  leadSessionId: null,
  notify: 'mentions',
  remote: true,
  members: [{ sessionId: `ses_${id}`, handle: 'alpha', joinedAt: Date.now(), lastReadAt: Date.now() }],
});
const fixtureMessage = (roomId, id, ts, text) => ({
  v: 1,
  id,
  roomId,
  ts,
  author: { kind: 'agent', sessionId: `ses_${roomId}`, handle: 'alpha' },
  text,
  mentions: [],
});
const fixtureApproval = (roomId, id, updatedAt) => ({
  id,
  roomId,
  kind: 'approval',
  status: 'pending',
  title: 'Upgrade fixture approval',
  body: 'Seeded before the upgrade.',
  options: [{ value: 'approve', label: 'Approve' }, { value: 'deny', label: 'Deny' }],
  requestedBy: { sessionId: `ses_${roomId}`, handle: 'alpha' },
  assignee: { sessionId: null, handle: 'you' },
  expiresAt: Date.now() + 3_600_000,
  version: 1,
  events: [{ ts: updatedAt, kind: 'created', by: 'alpha' }],
  createdAt: updatedAt,
  updatedAt,
});

const writeMessages = async (dataDir, roomId, messages) => {
  const dir = path.join(dataDir, 'messages');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, `${roomId}.jsonl`),
    messages.map((message) => JSON.stringify(message)).join('\n') + '\n',
    'utf8',
  );
};
const writeApprovals = async (dataDir, roomId, approvals) => {
  await writeJson(path.join(dataDir, 'approvals', `${roomId}.json`), { v: 1, approvals });
};

const startMockHub = () => {
  const state = { events: [], syncs: 0, heartbeats: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const send = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(value));
      };
      if (url.pathname === '/v1/node/sync' && req.method === 'POST') {
        state.syncs += 1;
        for (const envelope of body?.events ?? []) state.events.push(envelope.event);
        send(200, { accepted: body?.events?.length ?? 0, duplicates: 0, lastSeq: state.syncs });
        return;
      }
      if (url.pathname === '/v1/node/heartbeat' && req.method === 'POST') {
        state.heartbeats += 1;
        send(200, { ok: true, now: Date.now(), protocolVersion: 1 });
        return;
      }
      if (url.pathname === '/v1/node/commands' && req.method === 'GET') {
        setTimeout(() => send(200, { commands: [] }), 500);
        return;
      }
      if (/^\/v1\/node\/commands\/[^/]+\/(ack|result)$/.test(url.pathname)) {
        send(200, { ok: true });
        return;
      }
      send(404, { error: 'not found' });
    });
  });
  return { server, state };
};

const startHost = () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ result: { status: 'idle' } }));
    });
  });
  return { server };
};

const startService = async (dataDir, hostPort, logs, key) => {
  const port = await freePort();
  const child = spawn(process.execPath, ['service/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: LOCAL_TOKEN,
      OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${hostPort}`,
      OPENCHAMBER_AGENT_ROOMS_DIR: dataDir,
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dataDir, 'leads'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const capture = (chunk) => { logs[key] += chunk; };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  return { child, base: `http://127.0.0.1:${port}` };
};

const stopService = async (service) => {
  if (!service?.child || service.child.exitCode !== null) return;
  service.child.kill();
  await sleep(500);
};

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

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-upgrade-test-'));
  const upgradedDir = path.join(tempRoot, 'upgraded');
  const freshDir = path.join(tempRoot, 'fresh');
  const logs = { upgraded: '', fresh: '' };
  const hub = startMockHub();
  const hubPort = await listen(hub.server);
  const hubBase = `http://127.0.0.1:${hubPort}`;
  const host = startHost();
  const hostPort = await listen(host.server);
  let service = null;

  try {
    const seededAt = Date.now() - 60_000;
    const approvalA = fixtureApproval('r_upgrade_a', 'a_0a1b2c3d4e5f', seededAt);
    const approvalD = fixtureApproval('r_upgrade_d', 'a_1a2b3c4d5e6f', seededAt);

    const rooms = [
      fixtureRoom('r_upgrade_a', 'Legacy 0.2.3 room'),
      fixtureRoom('r_upgrade_b', '0.3.0 room'),
      fixtureRoom('r_upgrade_c', 'Torn room'),
      fixtureRoom('r_upgrade_d', 'Room missing from state'),
    ];
    await writeJson(path.join(upgradedDir, 'rooms.json'), { v: 1, rooms });
    await writeMessages(upgradedDir, 'r_upgrade_a', [
      fixtureMessage('r_upgrade_a', 'mA1', seededAt, 'A first message'),
      fixtureMessage('r_upgrade_a', 'mA2', seededAt + 1, 'A second message'),
    ]);
    await writeMessages(upgradedDir, 'r_upgrade_b', [
      fixtureMessage('r_upgrade_b', 'mB1', seededAt + 2, 'B first message'),
      fixtureMessage('r_upgrade_b', 'mB2', seededAt + 3, 'B second message'),
    ]);
    await writeMessages(upgradedDir, 'r_upgrade_c', [
      fixtureMessage('r_upgrade_c', 'mC1', seededAt + 4, 'C first message'),
      fixtureMessage('r_upgrade_c', 'mC2', seededAt + 5, 'C second message'),
    ]);
    await writeMessages(upgradedDir, 'r_upgrade_d', [
      fixtureMessage('r_upgrade_d', 'mD1', seededAt + 6, 'D first message'),
      fixtureMessage('r_upgrade_d', 'mD2', seededAt + 7, 'D second message'),
    ]);
    await writeApprovals(upgradedDir, 'r_upgrade_a', [approvalA]);
    await writeApprovals(upgradedDir, 'r_upgrade_d', [approvalD]);

    const hubConfig = {
      url: hubBase,
      name: 'Upgrade test node',
      nodeId: NODE_ID,
      nodeSecret: NODE_SECRET,
      allowPrivateHttp: true,
      shareRuntime: false,
      enableTicketWrites: false,
    };
    await writeJson(path.join(upgradedDir, 'hub.json'), hubConfig);

    // Exactly what 0.2.3 wrote: no approvalsVersion / approvalVersions in the
    // room entry. Room B is the 0.3.0 shape; room C is torn; room D is absent.
    await writeJson(path.join(upgradedDir, 'hub-state.json'), {
      v: 1,
      hubUrl: hubBase,
      nodeId: NODE_ID,
      nodeSecret: NODE_SECRET,
      name: 'Upgrade test node',
      seq: 7,
      pending: [],
      rooms: {
        r_upgrade_a: {
          cursor: 'mA1',
          fingerprint: '',
          docsVersion: '',
          ticketsVersion: '',
          docRevs: {},
          ticketVersions: {},
          legacyMarker: { keep: true },
        },
        r_upgrade_b: {
          cursor: 'mB1',
          fingerprint: '',
          docsVersion: '',
          ticketsVersion: '',
          approvalsVersion: '0:0',
          docRevs: {},
          ticketVersions: {},
          approvalVersions: {},
        },
        r_upgrade_c: {
          cursor: null,
          fingerprint: 42,
          docsVersion: ['bad'],
          ticketsVersion: {},
          approvalsVersion: 'stale',
          docRevs: null,
          ticketVersions: 'not-an-object',
          approvalVersions: 7,
        },
      },
      executed: ['cmd_old'],
    });

    service = await startService(upgradedDir, hostPort, logs, 'upgraded');
    await waitFor('upgraded service health', async () => (
      await request(service.base, 'GET', '/health', { token: LOCAL_TOKEN })
    ).status === 200, 20_000);

    const upgraded = await waitFor('the persisted cursor after the first sync', async () => {
      const saved = await readJson(path.join(upgradedDir, 'hub-state.json'));
      return saved?.rooms?.r_upgrade_a?.cursor === 'mA2' ? saved : null;
    }, 10_000);

    await check('a 0.2.3 room loads, syncs and persists its advanced cursor', async () => {
      const room = upgraded.rooms.r_upgrade_a;
      assert.equal(room.cursor, 'mA2');
      assert.equal(room.approvalsVersion, `1:${approvalA.updatedAt}`);
      assert.equal(room.approvalVersions[approvalA.id], `1:${approvalA.updatedAt}`);
      assert.deepEqual(room.legacyMarker, { keep: true }, 'unknown fields must survive normalization');
    });

    await check('a 0.3.0-shaped room keeps its approval fields', async () => {
      const room = upgraded.rooms.r_upgrade_b;
      assert.equal(room.cursor, 'mB2');
      assert.equal(typeof room.approvalsVersion, 'string');
      assert.equal(typeof room.approvalVersions, 'object');
      assert.equal(Array.isArray(room.approvalVersions), false);
    });

    await check('torn fields fall back without touching the other rooms', async () => {
      const room = upgraded.rooms.r_upgrade_c;
      assert.equal(room.cursor, 'mC2');
      for (const key of ['cursor', 'fingerprint', 'docsVersion', 'ticketsVersion', 'approvalsVersion']) {
        assert.equal(typeof room[key], 'string', `${key} should fall back to a string`);
      }
      assert.equal(room.docsVersion, '0:0');
      assert.equal(room.ticketsVersion, '0:0');
      assert.equal(room.approvalsVersion, '0:0');
      for (const key of ['docRevs', 'ticketVersions', 'approvalVersions']) {
        assert.equal(typeof room[key], 'object', `${key} should fall back to an object`);
        assert.equal(Array.isArray(room[key]), false, `${key} should not stay an array`);
        assert.ok(room[key] !== null, `${key} should not stay null`);
      }
      assert.equal(upgraded.rooms.r_upgrade_a.cursor, 'mA2');
      assert.equal(upgraded.rooms.r_upgrade_b.cursor, 'mB2');
    });

    await check('a room missing from the legacy state is synced from scratch', async () => {
      const room = upgraded.rooms.r_upgrade_d;
      assert.equal(room.cursor, 'mD2');
      assert.equal(room.approvalVersions[approvalD.id], `1:${approvalD.updatedAt}`);
    });

    await check('top-level state keeps its existing semantics', async () => {
      assert.equal(upgraded.v, 1);
      assert.equal(upgraded.hubUrl, hubBase);
      assert.equal(upgraded.nodeSecret, NODE_SECRET);
      assert.deepEqual(upgraded.executed, ['cmd_old']);
      assert.equal(typeof upgraded.seq, 'number');
    });

    await check('the Hub received the upgraded events', async () => {
      await waitFor('upgraded events on the Hub', async () => (
        hub.state.events.some((event) => event.type === 'message.append' && event.message.text === 'A second message')
          ? true
          : null
      ), 5_000);
      assert.ok(hub.state.events.some((event) => (
        event.type === 'approval.upsert' && event.approval.id === approvalA.id
      )), 'the stale approval should reach the Hub');
      assert.ok(hub.state.events.some((event) => (
        event.type === 'room.upsert' && event.room.roomId === 'r_upgrade_a'
      )), 'the legacy room should be upserted after its first snapshot');
    });

    await check('the upgrade produced no TypeError', async () => {
      assert.equal(logs.upgraded.includes('TypeError'), false, logs.upgraded);
      assert.equal(
        logs.upgraded.includes('Cannot convert undefined or null to object'),
        false,
        logs.upgraded,
      );
    });

    await stopService(service);
    service = null;

    // Fresh install: no hub-state.json at all.
    const freshRoom = fixtureRoom('r_fresh_f', 'Fresh install room');
    await writeJson(path.join(freshDir, 'rooms.json'), { v: 1, rooms: [freshRoom] });
    await writeMessages(freshDir, 'r_fresh_f', [
      fixtureMessage('r_fresh_f', 'mF1', seededAt + 8, 'F first message'),
      fixtureMessage('r_fresh_f', 'mF2', seededAt + 9, 'F second message'),
    ]);
    await writeJson(path.join(freshDir, 'hub.json'), hubConfig);
    assert.equal(await exists(path.join(freshDir, 'hub-state.json')), false);

    service = await startService(freshDir, hostPort, logs, 'fresh');
    await waitFor('fresh service health', async () => (
      await request(service.base, 'GET', '/health', { token: LOCAL_TOKEN })
    ).status === 200, 20_000);
    const fresh = await waitFor('the fresh state file after its first sync', async () => {
      const saved = await readJson(path.join(freshDir, 'hub-state.json'));
      return saved?.rooms?.r_fresh_f?.cursor === 'mF2' ? saved : null;
    }, 10_000);

    await check('a fresh install with no hub-state.json syncs', async () => {
      assert.equal(fresh.v, 1);
      assert.equal(fresh.hubUrl, hubBase);
      assert.equal(fresh.nodeSecret, NODE_SECRET);
      assert.equal(fresh.rooms.r_fresh_f.cursor, 'mF2');
      assert.equal(typeof fresh.rooms.r_fresh_f.approvalVersions, 'object');
      assert.equal(Array.isArray(fresh.rooms.r_fresh_f.approvalVersions), false);
    });

    await check('the fresh install produced no TypeError', async () => {
      assert.equal(logs.fresh.includes('TypeError'), false, logs.fresh);
    });
  } finally {
    await stopService(service);
    hub.server.closeAllConnections?.();
    host.server.closeAllConnections?.();
    await new Promise((resolve) => hub.server.close(resolve));
    await new Promise((resolve) => host.server.close(resolve));
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  console.log(`\n${checks.length} checks, ${failures} failed.`);
  if (failures) {
    console.log('--- upgraded service log ---');
    console.log(logs.upgraded);
    console.log('--- fresh service log ---');
    console.log(logs.fresh);
    process.exitCode = 1;
  }
};

await main();
