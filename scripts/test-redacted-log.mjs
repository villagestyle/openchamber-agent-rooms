#!/usr/bin/env node
// Redacted service file-log tests. Every store/log directory is a throwaway
// directory; all tokens, ids and bodies are synthetic sentinels.
import assert from 'node:assert/strict';
import { promises as fs, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const logModule = await import(pathToFileURL(path.join(ROOT, 'service/redacted-log.ts')).href);
const remoteModule = await import(pathToFileURL(path.join(ROOT, 'service/remote.ts')).href);
const protocolModule = await import(pathToFileURL(path.join(ROOT, 'shared/remote-protocol.ts')).href);
const {
  createServiceLogger,
  safeErrorFields,
  safeFailureReason,
  isServiceLogEnabled,
  LOG_ENV,
} = logModule;
const { startRemote } = remoteModule;
const { REMOTE_PROTOCOL_VERSION } = protocolModule;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const closeServer = async (server) => {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
};
const linesOf = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const waitFor = async (label, fn, timeoutMs = 8_000) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(50);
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-redacted-log-'));
  const temp = (name) => fs.mkdtemp(path.join(root, name));
  try {
    await check('logger writes local-ISO structured JSONL with whitelisted fields', async () => {
      const dir = await temp('basic-');
      const logger = createServiceLogger({ dataDir: dir, env: {}, consoleWarn: () => undefined });
      logger.log('info', 'service.start', {
        version: '0.5.4', role: 'local-service', hubConfigured: true,
        shareRuntime: false, allowPrivateHttp: true, enableTicketWrites: false,
        proxyConfigured: false,
      });
      logger.log('info', 'sync.stage_end', { phase: 'sync_text', outcome: 'ok', durationMs: 12, count: 3 });
      logger.log('debug', 'http.request', {
        target: 'local', method: 'GET', route: '/sync/rooms/:id/messages',
        status: 200, durationMs: 4, timeout: false,
      });
      const file = path.join(dir, 'logs', 'service.log');
      assert.equal(logger.logPath, file);
      assert.equal(logger.enabled(), true);
      const records = linesOf(file);
      assert.equal(records.length, 3);
      for (const record of records) {
        assert.match(record.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
        assert.ok(['debug', 'info', 'warn', 'error'].includes(record.level));
      }
      assert.equal(records[0].event, 'service.start');
      assert.equal(records[0].version, '0.5.4');
      assert.equal(records[0].hubConfigured, true);
      assert.equal(records[1].phase, 'sync_text');
      assert.equal(records[1].count, 3);
      assert.equal(records[2].route, '/sync/rooms/:id/messages');
      assert.equal(records[2].target, 'local');
    });

    await check('redaction: arbitrary keys/strings, error message, token/query/headers/ids/body/URL are dropped', async () => {
      const dir = await temp('redact-');
      const logger = createServiceLogger({ dataDir: dir, env: {}, consoleWarn: () => undefined });
      const sentinels = [
        'SYNTH_TOKEN_alpha_9f8e7d',
        'SYNTH_QUERY_after=42&limit=7',
        'SYNTH_HEADER_Bearer_xyz',
        'SYNTH_ROOM_ID_r_12345',
        'SYNTH_EVENT_ID_ev_777',
        'SYNTH_BODY_secret',
        'https://user:pass@example.invalid/private?token=SYNTH_URL_TOKEN',
      ];
      const error = Object.assign(new Error(sentinels.join(' | ')), {
        name: 'SYNTH_ERROR_NAME',
        code: 'SYNTH_SECRET_CODE',
        status: 400,
      });
      const fields = {
        ...safeErrorFields(error),
        reason: safeFailureReason(error, 'sync_error'),
        token: sentinels[0], query: sentinels[1], headers: sentinels[2],
        roomId: sentinels[3], eventId: sentinels[4], message: sentinels[5],
        body: sentinels[6], url: sentinels[6], authorization: sentinels[2],
      };
      logger.log('error', 'sync.cycle_end', fields);
      logger.log('error', 'UNSAFE_EVENT_SYNTH', { reason: sentinels[0], phase: sentinels[0] });
      logger.log('error', 'sync.loop_error', { loop: 'sync', iteration: 1, outcome: 'error', reason: 'http_400' });
      const raw = readFileSync(path.join(dir, 'logs', 'service.log'), 'utf8');
      for (const sentinel of sentinels) assert.equal(raw.includes(sentinel), false, `leaked sentinel: ${sentinel}`);
      for (const key of ['token', 'query', 'headers', 'roomId', 'eventId', 'message', 'body', 'url', 'authorization']) {
        assert.equal(raw.includes(`"${key}"`), false, `leaked key: ${key}`);
      }
      assert.equal(raw.includes('SYNTH_ERROR_NAME'), false);
      assert.equal(raw.includes('SYNTH_SECRET_CODE'), false);
      assert.equal(raw.includes('https://'), false);
      const records = linesOf(path.join(dir, 'logs', 'service.log'));
      assert.equal(records[0].event, 'sync.cycle_end');
      assert.equal(records[0].reason, 'http_400');
      assert.equal(records[0].errorName, 'UnknownError');
      assert.equal(records[0].status, undefined);
      assert.equal(records[0].errorStatus, 400);
      assert.equal(records[1].event, 'log.invalid');
      assert.equal(records[1].reason, undefined);
      assert.equal(records[2].reason, 'http_400');
    });

    await check('switch: disabled logger creates no directory and writes nothing', async () => {
      const dir = await temp('off-');
      for (const value of ['0', 'off', 'false', 'no']) {
        assert.equal(isServiceLogEnabled({ [LOG_ENV]: value }), false);
      }
      assert.equal(isServiceLogEnabled({}), true);
      assert.equal(isServiceLogEnabled({ [LOG_ENV]: 'on' }), true);
      const logger = createServiceLogger({ dataDir: dir, env: { [LOG_ENV]: 'off' }, consoleWarn: () => undefined });
      assert.equal(logger.enabled(), false);
      logger.log('error', 'sync.cycle_end', { outcome: 'error' });
      assert.equal(existsSync(path.join(dir, 'logs')), false);
    });

    await check('rotation: 2 MiB default config, injected small cap keeps <= cap per file and 2 rotated files', async () => {
      assert.equal(logModule.LOG_MAX_BYTES, 2 * 1024 * 1024);
      assert.equal(logModule.LOG_ROTATED_FILES, 2);
      const dir = await temp('rotate-');
      const maxBytes = 260;
      const logger = createServiceLogger({
        dataDir: dir, env: {}, maxBytes, rotatedFiles: 2, consoleWarn: () => undefined,
      });
      for (let i = 0; i < 30; i += 1) {
        logger.log('info', 'sync.stage_end', {
          phase: 'sync_text', outcome: 'ok', durationMs: i, count: i,
        });
      }
      const logsDir = path.join(dir, 'logs');
      const names = (await fs.readdir(logsDir)).sort();
      assert.ok(names.includes('service.log'));
      assert.ok(names.includes('service.log.1'));
      assert.ok(names.includes('service.log.2'));
      assert.equal(names.includes('service.log.3'), false);
      let total = 0;
      for (const name of names) {
        const size = statSync(path.join(logsDir, name)).size;
        assert.ok(size <= maxBytes, `${name} size ${size} exceeds ${maxBytes}`);
        total += size;
        for (const line of readFileSync(path.join(logsDir, name), 'utf8').split('\n').filter(Boolean)) {
          JSON.parse(line);
        }
      }
      assert.ok(total <= maxBytes * 3, `total ${total} exceeds cap ${maxBytes * 3}`);
    });

    await check('failure isolation: injected fs errors, blocked log path and throttled console warning never throw', async () => {
      const dir = await temp('fault-');
      let clock = 1_000_000;
      const warnings = [];
      const sentinel = 'SYNTH_LOG_FAIL_SECRET';
      const logger = createServiceLogger({
        dataDir: dir, env: {}, now: () => clock, consoleWarn: (message) => warnings.push(message),
        fsOps: {
          appendFileSync: () => { throw Object.assign(new Error(sentinel), { code: 'EACCES' }); },
        },
      });
      for (let i = 0; i < 5; i += 1) {
        assert.doesNotThrow(() => logger.log('info', 'sync.stage_end', { phase: 'persist', outcome: 'ok' }));
      }
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes(sentinel), false);
      assert.equal(warnings[0].includes('EACCES'), true);
      clock += 61_000;
      assert.doesNotThrow(() => logger.log('info', 'sync.stage_end', { phase: 'persist', outcome: 'ok' }));
      assert.equal(warnings.length, 2);

      const blockedDir = await temp('blocked-');
      await fs.writeFile(path.join(blockedDir, 'logs'), 'not a directory', 'utf8');
      const blockedWarnings = [];
      const blocked = createServiceLogger({
        dataDir: blockedDir, env: {}, consoleWarn: (message) => blockedWarnings.push(message),
      });
      assert.doesNotThrow(() => blocked.log('info', 'service.start', { version: '0.5.4' }));
      assert.equal(blockedWarnings.length, 1);
      assert.equal(existsSync(path.join(blockedDir, 'logs', 'service.log')), false);
    });

    const SENTINEL = {
      regToken: 'SYNTH_REG_TOKEN_9f8e7d',
      nodeSecret: 'SYNTH_NODE_SECRET_123456',
      nodeId: 'node_SENTINEL_ID_789',
      localToken: 'SYNTH_LOCAL_TOKEN_456',
      roomId: 'r_SENTINEL_ROOM_ABC',
      roomName: 'SENTINEL_ROOM_NAME_秘密',
      msgId: 'm_SENTINEL_MSG_1',
      author: 'sentinel_author_xyz',
      body: 'SENTINEL_MESSAGE_BODY_秘密',
      docId: 'd_SENTINEL_DOC_1',
      docBody: 'SENTINEL_DOC_BODY_秘密',
      ticketId: 't_SENTINEL_TICKET_1',
    };
    const localHandler = (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;
      const send = (value) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (p === '/state') {
        return send({ rooms: [{
          id: SENTINEL.roomId, name: SENTINEL.roomName, createdAt: 1, notify: 'mentions',
          remote: true, members: [{ sessionId: 'ses_SENTINEL_SESSION', handle: SENTINEL.author, joinedAt: 1 }],
          messageCount: 1, docCount: 1, docUpdatedAt: 1, ticketCount: 1, ticketTotal: 1,
          ticketUpdatedAt: 1, approvalCount: 1, approvalUpdatedAt: 1,
          lastMessage: {
            id: SENTINEL.msgId, ts: 2, author: { kind: 'agent', handle: SENTINEL.author },
            text: SENTINEL.body, mentions: [],
          },
        }] });
      }
      if (p === `/sync/rooms/${SENTINEL.roomId}/messages`) {
        return send({
          messages: [{
            id: SENTINEL.msgId, ts: 2, author: { kind: 'agent', handle: SENTINEL.author },
            text: SENTINEL.body, mentions: [],
          }],
          lastId: SENTINEL.msgId, remaining: 0,
        });
      }
      if (p === `/sync/rooms/${SENTINEL.roomId}/docs`) {
        return send({ docs: [{
          id: SENTINEL.docId, title: 'SENTINEL_DOC_TITLE', format: 'markdown',
          summary: 'SENTINEL_DOC_SUMMARY', rev: 1, bytes: SENTINEL.docBody.length, updatedAt: 1,
          author: { kind: 'agent', handle: SENTINEL.author },
          updatedBy: { kind: 'agent', handle: SENTINEL.author },
          content: SENTINEL.docBody,
        }] });
      }
      if (p === `/sync/rooms/${SENTINEL.roomId}/tickets`) {
        return send({ tickets: [{
          id: SENTINEL.ticketId, num: 1, title: 'SENTINEL_TICKET_TITLE',
          description: 'SENTINEL_TICKET_BODY', status: 'open', priority: 'normal',
          assignee: null, createdBy: { kind: 'agent', handle: SENTINEL.author },
          createdAt: 1, updatedAt: 1, dueAt: null, events: [],
        }] });
      }
      if (p === `/sync/rooms/${SENTINEL.roomId}/approvals`) return send({ approvals: [] });
      if (p === `/sync/rooms/${SENTINEL.roomId}/quota`) return send({});
      return send({});
    };

    const startFakeHub = async () => {
      const seen = { register: 0, sync: 0, heartbeat: 0, paths: [], auth: [] };
      const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        seen.paths.push(url.pathname);
        if (req.headers.authorization) seen.auth.push(req.headers.authorization);
        req.resume();
        req.on('end', () => {
          const reply = (status, value) => {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(value));
          };
          if (url.pathname === '/v1/nodes/register') {
            seen.register += 1;
            return reply(200, {
              nodeId: SENTINEL.nodeId, nodeSecret: SENTINEL.nodeSecret,
              protocolVersion: REMOTE_PROTOCOL_VERSION,
            });
          }
          if (url.pathname === '/v1/node/sync') {
            seen.sync += 1;
            return reply(200, { ok: true });
          }
          if (url.pathname === '/v1/node/heartbeat') {
            seen.heartbeat += 1;
            return reply(200, { ok: true });
          }
          if (url.pathname === '/v1/node/commands') {
            setTimeout(() => reply(200, { commands: [] }), 250);
            return undefined;
          }
          return reply(200, {});
        });
      });
      const port = await listen(server);
      return { server, base: `http://127.0.0.1:${port}`, seen };
    };
    const setupRemote = async (label, loggerFactory, timing, expectLogs) => {
      const local = http.createServer(localHandler);
      const localPort = await listen(local);
      const hub = await startFakeHub();
      const dataDir = await temp(label);
      await fs.writeFile(path.join(dataDir, 'hub.json'), JSON.stringify({
        url: hub.base, name: 'SENTINEL_NODE_NAME',
        registrationToken: SENTINEL.regToken, allowPrivateHttp: true,
        shareRuntime: false, enableTicketWrites: false,
      }, null, 2), 'utf8');
      const logger = loggerFactory(dataDir);
      const handle = await startRemote({
        dataDir,
        localUrl: `http://127.0.0.1:${localPort}`,
        localToken: SENTINEL.localToken,
        version: '0.5.4',
        logger,
        timing,
      });
      try {
        await waitFor('hub sync and heartbeat', async () => hub.seen.sync > 0 && hub.seen.heartbeat > 0, 8_000);
        if (expectLogs) {
          await waitFor('sync stage events', () => {
            const file = logger.logPath;
            if (!existsSync(file)) return false;
            const raw = readFileSync(file, 'utf8');
            return raw.includes('"event":"sync.cycle_end"') && raw.includes('"phase":"flush"');
          }, 4_000);
        }
      } finally {
        handle.stop();
        await sleep(700);
        await closeServer(local);
        await closeServer(hub.server);
      }
      return { dataDir, logger, hub };
    };

    const timing = {
      syncMs: 150, heartbeatMs: 120, runtimeMs: 60_000, configRetryMs: 100,
      commandRetryMs: 400, maxBackoffMs: 1_000, commandPollWaitSeconds: 0,
    };

    await check('remote sync/heartbeat logs stages, HTTP routes and statuses; all synthetic sentinels absent', async () => {
      const warnings = [];
      const { logger, hub, dataDir } = await setupRemote(
        'remote-log-',
        (dir) => createServiceLogger({
          dataDir: dir, env: { [LOG_ENV]: '1' }, consoleWarn: (message) => warnings.push(message),
        }),
        timing,
        true,
      );
      assert.ok(hub.seen.register > 0);
      assert.ok(hub.seen.auth.some((value) => value.includes(SENTINEL.nodeSecret)));
      assert.equal(existsSync(path.join(dataDir, 'hub-state.json')), true);
      const raw = await fs.readFile(logger.logPath, 'utf8');
      const records = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
      const events = new Set(records.map((record) => record.event));
      for (const event of [
        'service.start', 'service.stop', 'sync.loop_start', 'sync.round_start',
        'sync.cycle_start', 'sync.cycle_end', 'sync.stage_end', 'http.request',
        'heartbeat.loop_start', 'heartbeat.round_end', 'state.save',
      ]) {
        assert.ok(events.has(event), `missing event ${event}`);
      }
      const start = records.find((record) => record.event === 'service.start');
      assert.equal(start.version, '0.5.4');
      assert.equal(start.role, 'local-service');
      assert.equal(start.hubConfigured, true);
      assert.equal(start.shareRuntime, false);
      assert.equal(start.enableTicketWrites, false);
      assert.equal(start.proxyConfigured, false);
      const phases = new Set(records.filter((r) => r.event === 'sync.stage_end').map((r) => r.phase));
      for (const phase of [
        'ensure_credentials', 'local_state', 'room_scan', 'room_quota',
        'sync_text', 'sync_docs', 'sync_tickets', 'sync_approvals', 'persist', 'flush',
      ]) {
        assert.ok(phases.has(phase), `missing stage phase ${phase}`);
      }
      const cycle = records.find((r) => r.event === 'sync.cycle_end' && r.outcome === 'ok');
      assert.equal(typeof cycle.durationMs, 'number');
      assert.equal(cycle.sharedRooms, 1);
      const hubSync = records.find((r) => r.event === 'http.request' && r.target === 'hub' && r.route === '/v1/node/sync');
      assert.ok(hubSync, 'hub sync HTTP event missing');
      assert.equal(hubSync.method, 'POST');
      assert.equal(hubSync.status, 200);
      assert.equal(hubSync.timeout, false);
      assert.equal(typeof hubSync.durationMs, 'number');
      const localMessages = records.find((r) => r.event === 'http.request' && r.target === 'local' && r.route === '/sync/rooms/:id/messages');
      assert.ok(localMessages, 'local messages HTTP event missing');
      assert.equal(localMessages.method, 'GET');
      assert.equal(localMessages.status, 200);
      const heartbeat = records.find((r) => r.event === 'heartbeat.round_end' && r.outcome === 'ok');
      assert.ok(heartbeat, 'heartbeat result missing');
      assert.equal(heartbeat.status, 200);
      assert.equal(typeof heartbeat.durationMs, 'number');
      const saved = records.find((r) => r.event === 'state.save' && r.store === 'hub' && r.outcome === 'ok');
      assert.ok(saved, 'state.save event missing');
      for (const sentinel of [
        SENTINEL.regToken, SENTINEL.nodeSecret, SENTINEL.nodeId, SENTINEL.localToken,
        SENTINEL.roomId, SENTINEL.roomName, SENTINEL.msgId, SENTINEL.author,
        SENTINEL.body, SENTINEL.docId, SENTINEL.docBody, SENTINEL.ticketId,
        'SENTINEL_NODE_NAME', 'SENTINEL_DOC_TITLE', 'SENTINEL_TICKET_TITLE',
        'Bearer', 'Authorization', '?',
      ]) {
        assert.equal(raw.includes(sentinel), false, `log leaked sentinel: ${sentinel}`);
      }
      assert.equal(/https?:\/\//.test(raw), false, 'log leaked a URL');
      for (const key of ['token', 'secret', 'query', 'headers', 'body', 'roomId', 'eventId', 'url', 'authorization']) {
        assert.equal(raw.includes(`"${key}"`), false, `log leaked key: ${key}`);
      }
      assert.equal(warnings.length, 0);
    });

    await check('log-write failures do not break sync, heartbeat or persist; warning stays throttled and redacted', async () => {
      const warnings = [];
      const { dataDir, hub } = await setupRemote(
        'remote-fault-',
        (dir) => createServiceLogger({
          dataDir: dir,
          env: { [LOG_ENV]: '1' },
          consoleWarn: (message) => warnings.push(message),
          fsOps: {
            appendFileSync: () => { throw Object.assign(new Error('SYNTH_LOG_FAIL_SECRET'), { code: 'EACCES' }); },
          },
        }),
        timing,
        false,
      );
      assert.ok(hub.seen.sync > 0, 'sync did not reach Hub while log writes failed');
      assert.ok(hub.seen.heartbeat > 0, 'heartbeat did not reach Hub while log writes failed');
      const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'hub-state.json'), 'utf8'));
      assert.equal(saved.nodeSecret, SENTINEL.nodeSecret);
      assert.ok(warnings.length >= 1);
      assert.ok(warnings.length <= 2, `expected throttled warnings, got ${warnings.length}`);
      for (const warning of warnings) {
        assert.equal(warning.includes('SYNTH_LOG_FAIL_SECRET'), false);
        assert.equal(warning.includes('EACCES'), true);
      }
    });

    await check('main service path: startup/stop plus rooms/hub state events in a throwaway service', async () => {
      // Covered by the direct remote run for hub state; this check exercises
      // the built service end-to-end with a temp data dir and the log switch.
      const dir = await temp('service-e2e-');
      const portServer = net.createServer();
      const port = await listen(portServer);
      await new Promise((resolve) => portServer.close(resolve));
      const host = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE', message: 'synthetic host' } }));
        });
      });
      const hostPort = await listen(host);
      const { spawn } = await import('node:child_process');
      const child = spawn(process.execPath, ['service/main.js'], {
        cwd: ROOT,
        env: {
          ...process.env,
          OPENCHAMBER_SERVICE_PORT: String(port),
          OPENCHAMBER_SERVICE_TOKEN: SENTINEL.localToken,
          OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${hostPort}`,
          OPENCHAMBER_AGENT_ROOMS_DIR: dir,
          OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dir, 'leads'),
          OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE: 'off',
          [LOG_ENV]: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      try {
        await waitFor('built service health', async () => {
          const response = await fetch(`http://127.0.0.1:${port}/health`, {
            headers: { authorization: `Bearer ${SENTINEL.localToken}` },
            signal: AbortSignal.timeout(1_000),
          });
          if (response.status !== 200) throw new Error(`status ${response.status}`);
          return true;
        }, 10_000);
        const created = await fetch(`http://127.0.0.1:${port}/rooms`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${SENTINEL.localToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ name: SENTINEL.roomName }),
          signal: AbortSignal.timeout(5_000),
        });
        assert.equal(created.status, 200, `create room failed: ${await created.text()}`);
        await waitFor('room state log', () => {
          const file = path.join(dir, 'logs', 'service.log');
          if (!existsSync(file)) return false;
          const raw = readFileSync(file, 'utf8');
          return raw.includes('"store":"rooms"') && raw.includes('"event":"state.save"');
        }, 4_000);
      } finally {
        child.kill();
        await Promise.race([
          new Promise((resolve) => child.once('exit', resolve)),
          sleep(2_000),
        ]);
        await closeServer(host);
      }
      const file = path.join(dir, 'logs', 'service.log');
      assert.equal(existsSync(file), true, `service log missing; stdout=${stdout} stderr=${stderr}`);
      const raw = await fs.readFile(file, 'utf8');
      const records = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
      assert.ok(records.some((r) => r.event === 'service.start'));
      assert.ok(records.some((r) => r.event === 'state.load' && r.store === 'rooms'));
      assert.ok(records.some((r) => r.event === 'state.save' && r.store === 'rooms'));
      for (const sentinel of [
        SENTINEL.localToken, SENTINEL.roomName, SENTINEL.roomId, SENTINEL.body,
        'Bearer', 'Authorization', '?',
      ]) {
        assert.equal(raw.includes(sentinel), false, `service log leaked sentinel: ${sentinel}`);
      }
      assert.equal(/https?:\/\//.test(raw), false);
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
  console.log(`\n${checks.length} checks, ${failures} failed.`);
  if (failures > 0) process.exitCode = 1;
};

await main();
