#!/usr/bin/env node
// End-to-end test for the remote node client plus a real Hub.
//
// Starts a throwaway Hub and a throwaway local Rooms service. The local room is
// private by default; after `remote: true` it must appear on the Hub, accept a
// remote message and a remote ticket, and disappear when sharing is turned off.
// The test also asserts that OpenCode session ids never reach the Hub.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN = 'remote-test-admin-token-0123456789abcdef-abcdefghijklmnopqrstuvwxyz';
const LOCAL_TOKEN = 'remote-test-service-token';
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
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(base + pathname, { method, headers, body, signal: AbortSignal.timeout(15_000) });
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
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last.message}` : ''}`);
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

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-remote-test-'));
  const hubPort = await freePort();
  const servicePort = await freePort();
  const hubBase = `http://127.0.0.1:${hubPort}`;
  const localBase = `http://127.0.0.1:${servicePort}`;
  const logs = { hub: '', service: '', host: '' };

  const hub = spawn(process.execPath, ['hub/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HUB_HOST: '127.0.0.1',
      HUB_PORT: String(hubPort),
      HUB_DATA_DIR: path.join(dataDir, 'hub-data'),
      HUB_ADMIN_TOKEN: ADMIN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  hub.stdout.setEncoding('utf8');
  hub.stderr.setEncoding('utf8');
  hub.stdout.on('data', (chunk) => { logs.hub += chunk; });
  hub.stderr.on('data', (chunk) => { logs.hub += chunk; });

  const host = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE', message: 'test host' } }));
    });
  });
  const hostPort = await listen(host);

  const admin = (method, pathname, body) => request(hubBase, method, pathname, { token: ADMIN, body });
  const local = (method, pathname, body) => request(localBase, method, pathname, { token: LOCAL_TOKEN, body });

  let service = null;
  const stopLocalService = async () => {
    const child = service;
    service = null;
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
  const startLocalService = () => {
    const child = spawn(process.execPath, ['service/main.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        OPENCHAMBER_SERVICE_PORT: String(servicePort),
        OPENCHAMBER_SERVICE_TOKEN: LOCAL_TOKEN,
        OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${hostPort}`,
        OPENCHAMBER_AGENT_ROOMS_DIR: dataDir,
        OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dataDir, 'leads'),
        OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE: 'off',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { logs.service += chunk; });
    child.stderr.on('data', (chunk) => { logs.service += chunk; });
    return child;
  };
  const appendLocalMessage = async (roomId, message) => {
    const file = path.join(dataDir, 'messages', `${roomId}.jsonl`);
    await fs.appendFile(file, `${JSON.stringify(message)}\n`, 'utf8');
  };
  const writeHubConfig = async (config) => {
    await fs.writeFile(path.join(dataDir, 'hub.json'), JSON.stringify(config, null, 2));
  };

  try {
    await waitFor('hub health', async () => (await request(hubBase, 'GET', '/health')).status === 200);
    const registration = await admin('POST', '/v1/admin/registration-tokens', { ttlSeconds: 900 });
    assert.equal(registration.status, 200);
    const hubConfig = {
      url: hubBase,
      name: 'Remote test node',
      registrationToken: registration.data.token,
      allowPrivateHttp: true,
    };
    await writeHubConfig(hubConfig);

    service = startLocalService();
    await waitFor('local service health', async () => (await local('GET', '/health')).status === 200);
    const created = await local('POST', '/rooms', { name: 'Remote test room' });
    assert.equal(created.status, 200, created.text);
    const roomId = created.data.room.id;
    await local('POST', `/rooms/${roomId}/post`, { text: 'private hello' });

    let room = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const rooms = await admin('GET', '/v1/admin/rooms');
      room = rooms.data.rooms.find((entry) => entry.roomId === roomId);
      if (room) break;
      await sleep(250);
    }
    await check('a private room is not sent to the Hub', async () => {
      assert.equal(room ?? null, null);
    });

    await local('PATCH', `/rooms/${roomId}`, { remote: true });
    await local('POST', `/rooms/${roomId}/docs`, { title: 'Remote spec', content: '# Spec\n\nDetails.', format: 'markdown' });
    await local('POST', `/rooms/${roomId}/tickets`, { title: 'Remote ticket', priority: 'high' });
    await local('POST', `/rooms/${roomId}/tickets`, { title: 'Remote ticket two', priority: 'normal' });
    await local('POST', `/rooms/${roomId}/tickets`, { title: 'Remote ticket three', priority: 'low' });
    const invited = await local('POST', `/rooms/${roomId}/join`, { sessionId: 'ses_remote_test', handle: 'alpha' });
    assert.equal(invited.status, 200, invited.text);

    // Make alpha the room lead and seed H1 notice messages plus a #25 notice
    // status line that must be ignored when the leader has no real status.
    const roomsFile = path.join(dataDir, 'rooms.json');
    const store = JSON.parse(await fs.readFile(roomsFile, 'utf8'));
    const savedRoom = store.rooms.find((entry) => entry.id === roomId);
    assert.ok(savedRoom, 'local room missing from rooms.json');
    savedRoom.createdBy = 'ses_remote_test';
    savedRoom.leadSessionId = 'ses_remote_test';
    await fs.writeFile(roomsFile, JSON.stringify(store, null, 2), 'utf8');
    const syncAt = Date.now();
    await appendLocalMessage(roomId, {
      v: 1,
      id: 'm_notice_remote',
      roomId,
      ts: syncAt,
      author: { kind: 'system', handle: 'rooms' },
      text: '[唤醒排队] 1 条提及排队：这不是已送达；在拥有该房间的电脑面板点「Wake now」会改用 force 池尝试。',
      mentions: [],
      silent: true,
      notice: true,
    });
    await appendLocalMessage(roomId, {
      v: 1,
      id: 'm_notice_status',
      roomId,
      ts: syncAt + 1,
      author: { kind: 'system', handle: 'rooms' },
      text: '[唤醒排队] 状态：完成 | 进展：notice 不应采用',
      mentions: [],
      silent: true,
      notice: true,
    });

    const shared = await waitFor('shared room on the Hub with quota and notice', async () => {
      const rooms = await admin('GET', '/v1/admin/rooms');
      const entry = rooms.data.rooms.find((item) => item.roomId === roomId);
      if (!entry || entry.leadHandle !== 'alpha' || !entry.quota) return null;
      const detail = await admin('GET', `/v1/admin/rooms/${entry.nodeId}/${roomId}`);
      const notice = detail.data.messages.find((message) => message.id === 'm_notice_remote');
      const noticeStatus = detail.data.messages.find((message) => message.id === 'm_notice_status');
      if (notice?.notice !== true || noticeStatus?.notice !== true) return null;
      return { entry, detail };
    });
    room = shared.entry;
    const nodeId = room.nodeId;

    await check('a shared room, messages, docs, tickets and members sync', async () => {
      assert.equal(room.name, 'Remote test room');
      assert.equal(room.members.length, 1);
      assert.equal(room.members[0].handle, 'alpha');
      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
      assert.equal(detail.status, 200, detail.text);
      assert.ok(detail.data.messages.some((message) => message.text === 'private hello'));
      assert.equal(detail.data.messages.find((message) => message.text === 'private hello').notice, undefined);
      assert.ok(detail.data.docs.some((doc) => doc.title === 'Remote spec'));
      assert.ok(detail.data.tickets.some((ticket) => ticket.title === 'Remote ticket'));
    });

    await check('#79: a multi-ticket room crosses sync_tickets, stores every ticket and persists the cycle', async () => {
      const expected = [
        { title: 'Remote ticket', priority: 'high', status: 'open' },
        { title: 'Remote ticket two', priority: 'normal', status: 'open' },
        { title: 'Remote ticket three', priority: 'low', status: 'open' },
      ];
      const tickets = await waitFor('all three tickets synced to the Hub', async () => {
        const answer = await admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
        const synced = Array.isArray(answer.data?.tickets) ? answer.data.tickets : [];
        return expected.every((want) => synced.some((ticket) => ticket.title === want.title)) ? synced : null;
      });
      assert.equal(tickets.length, 3);
      for (const want of expected) {
        const ticket = tickets.find((entry) => entry.title === want.title);
        assert.ok(ticket, `missing synced ticket ${want.title}`);
        assert.equal(ticket.status, want.status);
        assert.equal(ticket.priority, want.priority);
        assert.equal(ticket.description, '');
        assert.equal(typeof ticket.id, 'string');
        assert.ok(ticket.num > 0);
      }
      const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'hub-state.json'), 'utf8'));
      const known = saved.rooms?.[roomId];
      assert.ok(known, 'hub-state.json must persist the synced room');
      assert.deepEqual(
        Object.keys(known.ticketVersions ?? {}).sort(),
        tickets.map((ticket) => ticket.id).sort(),
        'sync_tickets must record every ticket version before persist',
      );
      assert.ok(typeof known.ticketsVersion === 'string' && known.ticketsVersion.length > 0);
    });

    await check('H1 notices sync as read-only soft notices and detail truncation carries counts', async () => {
      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
      const notice = detail.data.messages.find((message) => message.id === 'm_notice_remote');
      assert.ok(notice, 'notice message missing on the Hub');
      assert.equal(notice.notice, true);
      assert.equal(notice.author.kind, 'system');
      assert.match(notice.text, /拥有该房间的电脑面板点「Wake now」/);
      assert.equal(detail.data.room.lastMessage.notice, true);
      assert.ok(detail.data.room.messageCount >= detail.data.messages.length);
      const limited = await admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}?limit=2`);
      assert.equal(limited.status, 200);
      assert.equal(limited.data.messages.length, 2);
      assert.ok(limited.data.room.messageCount > limited.data.messages.length);
    });

    await check('H2 quota summary is synced read-only and desensitized; H3 is off by default', async () => {
      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
      const quota = detail.data.room.quota;
      assert.ok(quota, 'quota summary missing on the Hub');
      assert.ok(['ok', 'warn', 'full', 'host-limit'].includes(quota.level), `unexpected quota level ${quota.level}`);
      assert.ok(['ok', 'warn', 'full', 'host-limit'].includes(quota.overallLevel), `unexpected overall quota level ${quota.overallLevel}`);
      assert.equal(quota.warnPercent, 80);
      assert.equal(quota.hostPrompt.limit, 60);
      assert.equal(quota.hostPrompt.windowMs, 3_600_000);
      assert.equal(quota.pools.agent.limit, 0);
      assert.equal(quota.room.agent.limit, 0);
      assert.equal(quota.pools.human.limit, 50);
      assert.equal(quota.pools.force.limit, 60);
      assert.equal(typeof quota.room.queued.mentions, 'number');
      assert.ok(quota.room.queued.mentions >= 0);
      assert.equal(typeof quota.queued.mentions, 'number');
      assert.ok([null, 'pool-budget', 'host-limit', 'recipient-limit', 'send-failed'].includes(quota.room.queued.reason));
      assert.ok([null, 'pool-budget', 'host-limit', 'recipient-limit', 'send-failed'].includes(quota.queued.reason));
      assert.deepEqual(
        Object.keys(quota).sort(),
        ['asOf', 'hostPrompt', 'level', 'overallLevel', 'pools', 'queued', 'room', 'warnPercent'],
      );
      const blob = JSON.stringify({ quota, room: detail.data.room });
      for (const forbidden of ['guidance', 'rooms', 'reasons', 'roomId', 'ses_', LOCAL_TOKEN, 'Remote test room']) {
        assert.equal(JSON.stringify(quota).includes(forbidden), false, `quota leaked ${forbidden}`);
      }
      assert.ok(blob.includes('"leadHandle":"alpha"'));
      assert.equal(detail.data.room.leaderStatus, undefined, 'shareRuntime defaults off; leader status must not sync');
      const consolePage = await request(hubBase, 'GET', '/');
      assert.equal(consolePage.status, 200);
      assert.match(consolePage.text, /room-quota-guidance/);
      assert.match(consolePage.text, /room-leader-detail/);
      assert.match(consolePage.text, /非紧急等待自动重试/);
    });

    await check('session ids never leave the machine', async () => {
      const nodes = await admin('GET', '/v1/admin/nodes');
      const rooms = await admin('GET', '/v1/admin/rooms');
      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
      const blob = JSON.stringify({ nodes: nodes.data, rooms: rooms.data, detail: detail.data });
      assert.equal(blob.includes('ses_remote_test'), false);
      assert.equal(blob.includes('sessionId'), false);
    });

    await check('H3 opt-in sync reports the parsed #25 status line only, with unknown until reported', async () => {
      await stopLocalService();
      await writeHubConfig({ ...hubConfig, shareRuntime: true });
      service = startLocalService();
      await waitFor('restarted local service health', async () => (await local('GET', '/health')).status === 200);

      const unknown = await waitFor('leader status unknown on the opt-in Hub snapshot', async () => {
        const rooms = await admin('GET', '/v1/admin/rooms');
        const entry = rooms.data.rooms.find((item) => item.roomId === roomId);
        return entry?.leaderStatus?.state === 'unknown' ? entry : null;
      });
      assert.equal(unknown.leaderStatus.handle, 'alpha');
      assert.equal(unknown.leaderStatus.kind, 'unknown');
      assert.equal(unknown.leaderStatus.label, '');
      assert.equal(unknown.leaderStatus.at, null);
      assert.equal(unknown.leaderStatus.supplement, undefined);
      assert.equal(unknown.leaderStatus.progress, undefined);
      assert.equal(unknown.leaderStatus.next, undefined);

      await appendLocalMessage(roomId, {
        v: 1,
        id: 'm_status_done',
        roomId,
        ts: Date.now(),
        author: { kind: 'agent', sessionId: 'ses_remote_test', handle: 'alpha' },
        text: '**状态：完成（rev2 就绪） | 进展：已通过 12 项检查 | 下一步：/Users/private/secret ses_deadbeef**',
        mentions: [],
      });
      const reported = await waitFor('leader status reported on the Hub', async () => {
        const rooms = await admin('GET', '/v1/admin/rooms');
        const entry = rooms.data.rooms.find((item) => item.roomId === roomId);
        return entry?.leaderStatus?.state === 'reported' ? entry : null;
      });
      assert.equal(reported.leaderStatus.handle, 'alpha');
      assert.equal(reported.leaderStatus.kind, 'done');
      assert.equal(reported.leaderStatus.label, '完成');
      assert.equal(typeof reported.leaderStatus.at, 'number');
      assert.equal(reported.leaderStatus.supplement, 'rev2 就绪');
      assert.equal(reported.leaderStatus.progress, '已通过 12 项检查');
      assert.equal(reported.leaderStatus.next, undefined, 'unsafe next snippet must be dropped');
      const statusBlob = JSON.stringify(reported.leaderStatus);
      for (const forbidden of ['ses_', 'ses_remote_test', '/Users', LOCAL_TOKEN, 'Remote test room', 'Bearer ', 'token=']) {
        assert.equal(statusBlob.includes(forbidden), false, `leaderStatus leaked ${forbidden}`);
      }
      assert.deepEqual(
        Object.keys(reported.leaderStatus).sort(),
        ['at', 'handle', 'kind', 'label', 'progress', 'state', 'supplement'],
      );
    });

    await check('a remote message is stored locally and synced back', async () => {
      const command = await admin('POST', `/v1/admin/rooms/${nodeId}/${roomId}/commands`, {
        type: 'message.post',
        payload: { text: 'hello from the phone', mentions: ['alpha'] },
      });
      assert.equal(command.status, 200, command.text);
      const final = await waitFor('message command result', async () => {
        const answer = await admin('GET', `/v1/admin/commands/${command.data.id}`);
        return ['succeeded', 'failed', 'rejected', 'expired'].includes(answer.data.status) ? answer.data : null;
      });
      assert.equal(final.status, 'succeeded', final.error);
      const messages = await local('GET', `/rooms/${roomId}/messages?limit=50`);
      assert.ok(messages.data.messages.some((message) => message.text === 'hello from the phone'));
      const detail = await waitFor('remote message on the Hub', async () => {
        const answer = await admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
        return answer.data.messages.some((message) => message.text === 'hello from the phone') ? answer.data : null;
      });
      assert.ok(detail.messages.some((message) => message.text === 'hello from the phone'));
    });

    await check('remote ticket writes are off by default', async () => {
      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
      const ticket = detail.data.tickets.find((entry) => entry.title === 'Remote ticket');
      const command = await admin('POST', `/v1/admin/rooms/${nodeId}/${roomId}/commands`, {
        type: 'ticket.update',
        payload: { ticketId: ticket.id, status: 'doing', comment: 'from the phone', expectedUpdatedAt: ticket.updatedAt },
      });
      assert.equal(command.status, 403);
      const localTicket = await local('GET', `/rooms/${roomId}/tickets/${ticket.id}`);
      assert.equal(localTicket.data.ticket.status, 'open');
    });

    await check('turning sharing off pauses the Hub copy without deleting it', async () => {
      await local('PATCH', `/rooms/${roomId}`, { remote: false });
      const paused = await waitFor('room sharing pause', async () => {
        const rooms = await admin('GET', '/v1/admin/rooms');
        return rooms.data.rooms.find((entry) => entry.roomId === roomId && entry.syncEnabled === false) || null;
      });
      assert.equal(paused.name, 'Remote test room');
      const retained = await admin('GET', `/v1/admin/rooms/${nodeId}/${roomId}`);
      assert.ok(retained.data.messages.some((message) => message.text === 'private hello'));
      const denied = await admin('POST', `/v1/admin/rooms/${nodeId}/${roomId}/commands`, {
        type: 'message.post', payload: { text: 'must not be routed' },
      });
      assert.equal(denied.status, 403);
      const deleted = await admin('POST', `/v1/admin/rooms/${nodeId}/${roomId}/purge`, { confirm: roomId });
      assert.equal(deleted.status, 200);
      assert.equal((await admin('GET', '/v1/admin/rooms')).data.rooms.length, 0);
    });

    await check('the node saved credentials for a restart', async () => {
      const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'hub-state.json'), 'utf8'));
      assert.equal(saved.v, 1);
      assert.equal(saved.hubUrl, hubBase);
      assert.ok(saved.nodeSecret);
      assert.ok(Array.isArray(saved.executed));
    });
  } finally {
    await stopLocalService();
    hub.kill();
    await sleep(300);
    await new Promise((resolve) => host.close(resolve));
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  }

  console.log(`\n${checks.length} checks, ${failures} failed.`);
  if (failures) {
    console.log('--- service log ---');
    console.log(logs.service);
    console.log('--- hub log ---');
    console.log(logs.hub);
    process.exitCode = 1;
  }
};

await main();
