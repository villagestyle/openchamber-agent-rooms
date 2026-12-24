#!/usr/bin/env node
// End-to-end test for the Agent Rooms Hub (hub/main.js).
//
// Starts a throwaway Hub, registers one node, pushes a room snapshot, reads it
// back through the admin API, and runs one message command through the full
// node acknowledgement / result flow. Also checks the console page and the
// protocol's duplicate protection.
import assert from 'node:assert/strict';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_VERSION = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).version;
const TEST_CA = await fs.readFile(path.join(ROOT, 'scripts/fixtures/tls/hub-test-cert.pem'));
const ADMIN = 'hub-test-admin-token-0123456789abcdef-abcdefghijklmnopqrstuvwxyz';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quotaOk = {
  asOf: 100,
  warnPercent: 80,
  level: 'ok',
  overallLevel: 'ok',
  hostPrompt: { used: 1, limit: 60, windowMs: 3_600_000, nextAt: null, resetAt: null, limited: false },
  pools: {
    agent: { used: 0, limit: 100 },
    human: { used: 0, limit: 10 },
    force: { used: 0, limit: 10 },
    total: { used: 0, limit: 120 },
  },
  room: { agent: { used: 0, limit: 40 }, queued: { mentions: 0, nextAt: null, hostLimited: false } },
  queued: { mentions: 0, nextAt: null, hostLimited: false },
};
const leaderReported = {
  handle: 'alpha',
  state: 'reported',
  kind: 'done',
  label: '完成',
  at: 4,
  supplement: 'rev2 就绪',
  progress: '已通过 12 项检查',
  next: '等待验收',
};

const consoleInlineScript = (html) => {
  const blocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1]);
  const script = blocks.find((block) => block.includes('const DUE_MIN_NODE_VERSION'));
  assert.ok(script, 'Hub console application script is present');
  return script;
};
const consoleSourceBetween = (script, startMarker, endMarker) => {
  const start = script.indexOf(startMarker);
  const end = script.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0, `console source marker not found: ${startMarker}`);
  assert.ok(end > start, `console source end marker not found: ${endMarker}`);
  return script.slice(start, end);
};
const consoleHelper = (script, startMarker, endMarker, name, params = [], args = []) => {
  const source = consoleSourceBetween(script, startMarker, endMarker);
  return new Function(...params, `${source}\nreturn ${name};`)(...args);
};
const withTimeZone = (timeZone, run) => {
  const previous = process.env.TZ;
  process.env.TZ = timeZone;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
};
const withFixedNow = (now, run) => {
  const original = Date.now;
  Date.now = () => now;
  try {
    return run();
  } finally {
    Date.now = original;
  }
};
const countOccurrences = (text, pattern) => (String(text).match(pattern) || []).length;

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

const request = async (base, method, pathname, options = {}) => {
  const headers = { accept: 'application/json', ...(options.headers || {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  let body;
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(base + pathname, { method, headers, body, signal: AbortSignal.timeout(10_000) });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: response.status, text, data, headers: response.headers };
};

const tlsHealthRequest = (url) => new Promise((resolve, reject) => {
  const req = https.get(url, { ca: TEST_CA, minVersion: 'TLSv1.2' }, (res) => {
    const protocol = res.socket?.getProtocol();
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, protocol }));
  });
  req.setTimeout(5_000, () => req.destroy(new Error('TLS request timed out')));
  req.on('error', reject);
});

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

  const registerTestNode = async (baseUrl, name, version) => {
    const token = await request(baseUrl, 'POST', '/v1/admin/registration-tokens', {
      token: ADMIN, body: { ttlSeconds: 900 },
    });
    assert.equal(token.status, 200, token.text);
    const body = version === undefined
      ? { token: token.data.token, name }
      : { token: token.data.token, name, version };
    const registered = await request(baseUrl, 'POST', '/v1/nodes/register', { body });
    assert.equal(registered.status, 200, registered.text);
    return { nodeId: registered.data.nodeId, secret: registered.data.nodeSecret };
  };
  const waitForHub = async (hubBase, proc, exitState, hubLogs) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (exitState.exited) throw new Error(`Hub exited with ${exitState.code}\n${hubLogs.out}\n${hubLogs.err}`);
      try {
        const health = await request(hubBase, 'GET', '/health');
        if (health.status === 200) return health;
      } catch { /* retry */ }
      await sleep(100);
      if (attempt === 99) throw new Error(`Hub did not start\n${hubLogs.out}\n${hubLogs.err}`);
    }
    throw new Error('Hub did not start');
  };

  const startupEnv = (overrides) => ({
    ...process.env,
    HUB_HOST: '0.0.0.0',
    HUB_PORT: '0',
    HUB_DATA_DIR: path.join(os.tmpdir(), `agent-rooms-hub-startup-${process.pid}`),
    HUB_ADMIN_TOKEN: ADMIN,
    ...overrides,
  });
  const expectStartupFailure = async (extra, expected) => {
    const child = spawn(process.execPath, ['hub/main.js'], {
      cwd: ROOT,
      env: startupEnv(extra),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const result = await Promise.race([
      new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))),
      sleep(10_000).then(() => ({ timeout: true })),
    ]);
    if ('timeout' in result) {
      child.kill();
      throw new Error(`Hub did not reject invalid startup configuration: ${stderr}`);
    }
    assert.notEqual(result.code, 0, stderr);
    assert.match(stderr, expected);
  };
  await check('public HTTP and unguarded wildcard binds are refused at startup', async () => {
    await expectStartupFailure({
      HUB_ORIGIN: 'http://203.0.113.10',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '198.51.100.20/32',
    }, /public Hub URL must use HTTPS/);
    await expectStartupFailure({
      HUB_ORIGIN: 'http://127.0.0.1:8787',
      HUB_ALLOWED_CIDRS: '127.0.0.1/32',
    }, /HUB_ALLOW_WILDCARD_BIND=1/);
    await expectStartupFailure({
      HUB_ORIGIN: 'http://127.0.0.1:8787',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '127.0.0.1/32',
    }, /must bind to a loopback IP/);
    await expectStartupFailure({
      HUB_ORIGIN: 'http://127.0.0.1:8787',
      HUB_HOST: '192.0.2.10',
      HUB_ALLOWED_CIDRS: '198.51.100.20/32',
    }, /network listeners require HTTPS/i);
    await expectStartupFailure({
      HUB_ORIGIN: 'https://127.0.0.1',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '0.0.0.0/1,128.0.0.0/1',
      HUB_TLS_CERT_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-cert.pem'),
      HUB_TLS_KEY_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-key.pem'),
    }, /must not allow the entire Internet/);
  });
  await check('public HTTPS requires a certificate and private key', async () => {
    await expectStartupFailure({
      HUB_ORIGIN: 'https://203.0.113.10',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '198.51.100.20/32',
    }, /HUB_TLS_CERT_FILE and HUB_TLS_KEY_FILE are required/);
    await expectStartupFailure({
      HUB_ORIGIN: 'https://127.0.0.1',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '127.0.0.1/32',
      HUB_TLS_CERT_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-cert.pem'),
      HUB_TLS_KEY_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-wrong-key.pem'),
    }, /private key does not match/);
    await expectStartupFailure({
      HUB_ORIGIN: 'https://127.0.0.2',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '127.0.0.1/32',
      HUB_TLS_CERT_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-cert.pem'),
      HUB_TLS_KEY_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-key.pem'),
    }, /SAN does not match/);
    await expectStartupFailure({
      HUB_ORIGIN: 'https://127.0.0.1',
      HUB_ALLOW_WILDCARD_BIND: '1',
      HUB_ALLOWED_CIDRS: '127.0.0.1/32',
      HUB_TLS_CERT_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-expired-cert.pem'),
      HUB_TLS_KEY_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-key.pem'),
    }, /not currently valid/);
  });

  await check('HTTPS listener negotiates TLS and serves health with HSTS', async () => {
    const port = await freePort();
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-hub-tls-'));
    const base = `https://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ['hub/main.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        HUB_HOST: '127.0.0.1',
        HUB_PORT: String(port),
        HUB_ORIGIN: base,
        HUB_DATA_DIR: dataDir,
        HUB_ADMIN_TOKEN: ADMIN,
        HUB_ALLOWED_CIDRS: '127.0.0.1/32',
        HUB_TLS_CERT_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-cert.pem'),
        HUB_TLS_KEY_FILE: path.join(ROOT, 'scripts/fixtures/tls/hub-test-key.pem'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    let started = false;
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (child.exitCode !== null) throw new Error(`TLS Hub exited: ${output}`);
        try {
          const response = await tlsHealthRequest(`${base}/health`);
          assert.equal(response.status, 200, response.body);
          assert.match(response.protocol, /^TLSv1\.[23]$/);
          assert.equal(response.headers['strict-transport-security'], 'max-age=31536000');
          started = true;
          break;
        } catch { await sleep(100); }
      }
      assert.equal(started, true, `TLS Hub did not start: ${output}`);
    } finally {
      child.kill();
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        sleep(3_000),
      ]);
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-hub-test-'));
  const aclPort = await freePort();
  const aclDataDir = path.join(dataDir, 'acl-denied');
  const aclBase = `http://127.0.0.1:${aclPort}`;
  const aclChild = spawn(process.execPath, ['hub/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HUB_HOST: '127.0.0.1',
      HUB_PORT: String(aclPort),
      HUB_DATA_DIR: aclDataDir,
      HUB_ADMIN_TOKEN: ADMIN,
      HUB_ALLOWED_CIDRS: '198.51.100.20/32',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const aclState = { exited: false, code: null, output: '' };
  aclChild.stdout.setEncoding('utf8');
  aclChild.stderr.setEncoding('utf8');
  aclChild.stdout.on('data', (chunk) => { aclState.output += chunk; });
  aclChild.stderr.on('data', (chunk) => { aclState.output += chunk; });
  aclChild.once('exit', (code) => { aclState.exited = true; aclState.code = code; });
  try {
    await check('Hub rejects a non-allowlisted socket peer and ignores spoofed forwarding headers', async () => {
      let denied;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (aclState.exited) throw new Error(`ACL Hub exited with ${aclState.code}: ${aclState.output}`);
        try {
          denied = await request(aclBase, 'GET', '/health');
          break;
        } catch { await sleep(100); }
      }
      assert.equal(denied?.status, 403, denied?.text || aclState.output);
      const spoofed = await request(aclBase, 'GET', '/health', { headers: { 'x-forwarded-for': '198.51.100.20' } });
      assert.equal(spoofed.status, 403, spoofed.text);
    });
  } finally {
    aclChild.kill();
    await Promise.race([
      new Promise((resolve) => aclChild.once('exit', resolve)),
      sleep(3_000),
    ]);
    await fs.rm(aclDataDir, { recursive: true, force: true }).catch(() => undefined);
  }

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['hub/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HUB_HOST: '127.0.0.1',
      HUB_PORT: String(port),
      HUB_DATA_DIR: dataDir,
      HUB_ADMIN_TOKEN: ADMIN,
      HUB_ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { out: '', err: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.out += chunk; });
  child.stderr.on('data', (chunk) => { logs.err += chunk; });
  const state = { exited: false, code: null };
  child.once('exit', (code) => { state.exited = true; state.code = code; });

  const admin = (method, pathname, body) => request(base, method, pathname, { token: ADMIN, body });
  let nodeId = '';
  let secret = '';

  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (state.exited) throw new Error(`Hub exited with ${state.code}\n${logs.out}\n${logs.err}`);
      try {
        const health = await request(base, 'GET', '/health');
        if (health.status === 200) break;
      } catch { /* retry */ }
      await sleep(100);
      if (attempt === 99) throw new Error(`Hub did not start\n${logs.out}\n${logs.err}`);
    }

    await check('health reports the protocol version', async () => {
      const answer = await request(base, 'GET', '/health');
      assert.equal(answer.status, 200);
      assert.equal(answer.data.name, 'agent-rooms-hub');
      assert.equal(answer.data.protocolVersion, 1);
      // The Hub and extension share the release version in package.json.
      assert.equal(answer.data.version, PACKAGE_VERSION);
      assert.ok(Array.isArray(answer.data.capabilities), 'health advertises capabilities');
      assert.ok(answer.data.capabilities.includes('inquiry-group'), 'health advertises inquiry-group');
      assert.ok(answer.data.capabilities.includes('ticket-due'), 'health advertises ticket-due');
    });

    await check('source IP allowlist uses the socket peer, not a forwarding header', async () => {
      const answer = await fetch(base + '/health', { headers: { 'x-forwarded-for': '203.0.113.77' } });
      assert.equal(answer.status, 200);
    });

    await check('admin routes require the admin token', async () => {
      const answer = await request(base, 'GET', '/v1/admin/nodes');
      assert.equal(answer.status, 401);
    });

    await check('browser login uses an HttpOnly session and CSRF-protected writes', async () => {
      const wrong = await request(base, 'POST', '/v1/auth/login', { body: { token: 'wrong' }, headers: { origin: base } });
      assert.equal(wrong.status, 401);
      const login = await request(base, 'POST', '/v1/auth/login', {
        body: { token: ADMIN }, headers: { origin: base },
      });
      assert.equal(login.status, 200, login.text);
      const setCookie = login.headers.getSetCookie?.()[0] || login.headers.get('set-cookie') || '';
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Strict/);
      const cookie = setCookie.split(';')[0];
      const session = await request(base, 'GET', '/v1/auth/session', { headers: { cookie } });
      assert.equal(session.status, 200);
      assert.equal(session.data.ticketWrites, false);
      const denied = await request(base, 'POST', '/v1/admin/registration-tokens', {
        body: { ttlSeconds: 900 }, headers: { cookie, origin: base },
      });
      assert.equal(denied.status, 401);
      const allowed = await request(base, 'POST', '/v1/admin/registration-tokens', {
        body: { ttlSeconds: 900 }, headers: { cookie, origin: base, 'x-hub-csrf': session.data.csrf },
      });
      assert.equal(allowed.status, 200, allowed.text);
      const csrfFail = await request(base, 'POST', '/v1/admin/registration-tokens', {
        body: { ttlSeconds: 900 }, headers: { cookie, origin: 'http://attacker.invalid', 'x-hub-csrf': session.data.csrf },
      });
      assert.equal(csrfFail.status, 403);
    });

    await check('the console is served and has no wildcard CORS', async () => {
      const answer = await fetch(base + '/');
      assert.equal(answer.status, 200);
      assert.match(answer.headers.get('content-type') || '', /text\/html/);
      assert.equal(answer.headers.get('access-control-allow-origin'), null);
      const html = await answer.text();
      assert.match(html, /Remote room console/);
      assert.match(html, /id="room-signals"/);
      assert.match(html, /id="messages-truncated"/);
      assert.match(html, /notice-label/);
      assert.match(html, /quota-signal/);
      assert.match(html, /leader-signal/);
      assert.match(html, /room-quota-guidance/);
      assert.match(html, /room-leader-detail/);
      assert.match(html, /最近活动/);
      assert.match(html, /最早/);
      assert.match(html, /非紧急等待自动重试/);
    });

    await check('the console ships read-only docs filters and ticket due controls', async () => {
      const answer = await fetch(base + '/');
      assert.equal(answer.status, 200);
      const html = await answer.text();
      assert.match(html, /<div class="docs-scope-group" role="group" aria-label="文档范围">/);
      assert.match(html, /id="hub-docs-scope-active"[^>]*aria-pressed="true"/);
      assert.match(html, /id="hub-docs-scope-archived"[^>]*aria-pressed="false"/);
      assert.match(html, /全部活动/);
      assert.match(html, /已归档/);
      assert.match(html, /<label for="hub-doc-search">搜索文档标题<\/label>/);
      assert.match(html, /id="hub-doc-search"[^>]*aria-label="搜索文档标题"[^>]*aria-describedby="hub-doc-search-help"/);
      assert.match(html, /id="hub-doc-search-help"[^>]*>仅按标题筛选当前范围。</);
      assert.match(html, /id="hub-docs-error" role="alert" tabindex="-1"/);
      assert.match(html, /id="hub-tickets-error" role="alert" tabindex="-1"/);
      assert.match(html, /id="ticket-form-error" role="alert" tabindex="-1"/);
      assert.match(html, /id="ticket-due-error" role="alert"/);
      const formStart = html.indexOf('<div class="new-ticket hidden" id="ticket-form">');
      const rowStart = html.indexOf('<div class="row">', formStart);
      const rowClose = html.indexOf('</div>', rowStart);
      assert.ok(formStart >= 0 && rowStart > formStart && rowClose > rowStart, 'ticket form row exists');
      const rowSnippet = html.slice(rowStart, rowClose);
      assert.match(rowSnippet, /id="ticket-due-controls"[^>]*role="group" aria-labelledby="ticket-due-group-label"/);
      assert.match(rowSnippet, /id="ticket-due-date"[^>]*type="date"[^>]*min="2000-01-01"[^>]*max="2099-12-31"/);
      assert.match(rowSnippet, /id="ticket-due-hour"[^>]*aria-describedby="ticket-due-error"/);
      assert.match(html, /id="ticket-due-unsupported"/);
      const styleStart = html.indexOf('/* v0.5.2 Hub read-only Docs scope/search and ticket due times');
      const styleEnd = html.indexOf('/* Room messages', styleStart);
      assert.ok(styleStart >= 0 && styleEnd > styleStart, 'v0.5.2 console styles are present');
      const newCss = html.slice(styleStart, styleEnd);
      assert.doesNotMatch(newCss, /#[0-9a-fA-F]{3,8}\b/, 'new console CSS uses tokens, not raw hex');
      assert.match(newCss, /outline: 2px solid var\(--accent\); outline-offset: 2px;/);
      assert.match(newCss, /min-height: 44px/);
      assert.doesNotMatch(newCss, /outline:\s*none/);
      assert.match(html, /ticket-due-line/);
      assert.match(html, /archived-banner/);
    });

    await check('the console source enforces read-only docs, safe query text and persistent error slots', async () => {
      const answer = await fetch(base + '/');
      assert.equal(answer.status, 200);
      const html = await answer.text();
      const script = consoleInlineScript(html);
      const slice = (startMarker, endMarker) => consoleSourceBetween(script, startMarker, endMarker);

      const filterStart = html.indexOf('<div class="docs-filters" id="docs-filters">');
      const filterEnd = html.indexOf('<div class="hub-docs-error hidden" id="hub-docs-error"', filterStart);
      assert.ok(filterStart >= 0 && filterEnd > filterStart, 'docs filters block exists');
      const filterMarkup = html.slice(filterStart, filterEnd);
      assert.doesNotMatch(filterMarkup, /role="tab|tablist|aria-selected/, 'scope switch is not a tab widget');

      // Loading state: no fake zero counts, disabled controls, aria-busy list.
      assert.match(html, /id="tab-docs-n">—</);
      assert.match(html, /id="hub-docs-scope-active"[^>]*\bdisabled>全部活动 <span class="n">—<\/span>/);
      assert.match(html, /id="hub-docs-scope-archived"[^>]*\bdisabled>已归档 <span class="n">—<\/span>/);
      assert.match(html, /id="hub-doc-search"[^>]*\bdisabled>/);
      assert.match(html, /id="doc-list" aria-busy="true"/);
      assert.match(html, /id="tickets" aria-busy="true"/);
      assert.match(html, /Choose a document to read it\. Documents are read-only from the remote console\./);

      const header = slice('const renderHeader = () => {', 'const renderMarkdownTokens = ');
      assert.match(header, /\$\('#tab-docs-n'\)\.textContent = state\.detail \? String\(docCountsOf\(\)\.active\) : '—';/);

      const filters = slice('const renderDocsFilters = () => {', 'const renderDocs = () => {');
      assert.match(filters, /activeCount\.textContent = loaded \? String\(counts\.active\) : '—';/);
      assert.match(filters, /archivedCount\.textContent = loaded \? String\(counts\.archived\) : '—';/);
      assert.match(filters, /activeBtn\.disabled = !loaded;/);
      assert.match(filters, /archivedBtn\.disabled = !loaded;/);
      assert.match(filters, /search\.disabled = !loaded;/);
      assert.match(filters, /activeBtn\.setAttribute\('aria-pressed', scope === 'active' \? 'true' : 'false'\);/);
      assert.match(filters, /archivedBtn\.setAttribute\('aria-pressed', scope === 'archived' \? 'true' : 'false'\);/);

      const docsRender = slice('const renderDocs = () => {', 'const openDoc = async (docId) => {');
      assert.match(docsRender, /const query = state\.docSearch\.trim\(\);/);
      assert.match(docsRender, /if \(query\) empty\.textContent = '没有匹配“' \+ query \+ '”的文档。';/);
      assert.match(docsRender, /else if \(scope === 'archived'\) empty\.textContent = '还没有已归档的文档。';/);
      assert.match(docsRender, /else empty\.textContent = 'No documents in this room\.';/);
      assert.match(docsRender, /<span class="pill ticket-ref">' \+ \(num !== null \? '#' \+ esc\(String\(num\)\) : '已绑定工单'\) \+ '<\/span>/);
      assert.match(docsRender, /<span class="pill archived">已归档<\/span>/);
      assert.match(docsRender, /esc\(doc\.title\)/);
      // I9: the query only enters the DOM through textContent, never through HTML.
      for (const line of script.split(/\r?\n/)) {
        if (/innerHTML/.test(line)) {
          assert.doesNotMatch(line, /docSearch|\bquery\b/, 'docs query must not be interpolated into innerHTML');
        }
      }
      assert.doesNotMatch(script, /insertAdjacentHTML|outerHTML|document\.write/);
      assert.doesNotMatch(script, /(['"])docs?\.(?:upsert|archive|restore|bind|delete|bulk-delete)\1/);
      assert.doesNotMatch(script, /(['"])doc\.(?:write|create|update)\1/);

      const docRender = slice('const renderDoc = () => {', 'const approvalStatusLabel = ');
      assert.match(docRender, /banner\.textContent = '已归档 · ' \+ fmtDueFull\(Number\(doc\.archivedAt\)\) \+ '（只读）'/);
      assert.match(docRender, /' · 原工单 #' \+ ticketNum/);
      assert.match(docRender, /' · 所属工单 #' \+ ticketNum/);
      assert.match(docRender, /title\.textContent = doc\.title;/);
      assert.match(docRender, /meta\.textContent = metaText;/);
      assert.doesNotMatch(docRender, /createElement\('button'|innerHTML/);

      const loadDetail = slice('const loadDetail = async (showErrors) => {', 'const refreshDetailQuietly = async () => {');
      assert.match(loadDetail, /state\.docsLoad = 'error';/);
      assert.match(loadDetail, /state\.docsLoadError = error\?\.message \|\| '加载失败';/);
      assert.match(loadDetail, /const block = \$\('#hub-docs-error'\);/);
      assert.match(loadDetail, /const block = \$\('#hub-tickets-error'\);/);
      assert.equal(countOccurrences(loadDetail, /block\.focus\(\)/g), 2);

      const retry = slice('const retryRoomDetail = async () => {', 'const docCountsOf = () => {');
      assert.match(retry, /state\.docsLoad = 'loading';/);
      assert.match(retry, /state\.docsLoadError = '';/);
      assert.match(retry, /await loadDetail\(true\);/);

      const docsError = slice('const renderDocsLoadError = () => {', 'const renderDocsFilters = () => {');
      assert.match(docsError, /text\.textContent = '文档加载失败：' \+ \(state\.docsLoadError \|\| '请稍后重试。'\);/);
      assert.match(docsError, /retry\.textContent = '重试';/);
      assert.match(docsError, /void retryRoomDetail\(\);/);
      assert.match(docsError, /state\.docOpenErrorId/);
      assert.match(docsError, /text\.textContent = '加载文档失败：' \+ \(state\.docOpenError \|\| '请稍后重试。'\);/);
      assert.match(docsError, /block\.classList\.remove\('hidden'\);/);

      const ticketsError = slice('const renderTicketsLoadError = () => {', 'const renderTickets = () => {');
      assert.match(ticketsError, /text\.textContent = '工单加载失败：' \+ \(state\.docsLoadError \|\| '请稍后重试。'\);/);
      assert.match(ticketsError, /retry\.textContent = '重试';/);
      assert.match(ticketsError, /void retryRoomDetail\(\);/);

      const setTab = slice('const setTab = (tab) => {', 'const showAddNode = async () => {');
      assert.match(setTab, /state\.docsLoad === 'error' && block && !block\.classList\.contains\('hidden'\)\) block\.focus\(\);/);
      assert.equal(countOccurrences(setTab, /block\.focus\(\)/g), 2);

      const openDoc = slice('const openDoc = async (docId) => {', 'const renderDoc = () => {');
      assert.match(openDoc, /state\.docOpenErrorId = docId;/);
      assert.match(openDoc, /state\.docOpenError = error\?\.message \|\| '加载失败';/);
      assert.match(openDoc, /if \(block && !block\.classList\.contains\('hidden'\)\) block\.focus\(\);/);

      // Hub due markup: group label, visible labels, clear button, hint, unsupported prompt.
      const formMarkup = html.slice(
        html.indexOf('<div class="new-ticket hidden" id="ticket-form">'),
        html.indexOf('<div class="hub-docs-error hidden" id="hub-tickets-error"'),
      );
      assert.match(formMarkup, /id="ticket-due-group-label">截止（可选）<\/span>/);
      assert.match(formMarkup, /<label class="field" for="ticket-due-date">截止日期<input id="ticket-due-date"[^>]*aria-describedby="ticket-due-error"[^>]*disabled><\/label>/);
      assert.match(formMarkup, /<label class="field" for="ticket-due-hour">截止小时（本地时间）<select id="ticket-due-hour" aria-describedby="ticket-due-error" disabled><\/select><\/label>/);
      assert.match(formMarkup, /id="ticket-due-unsupported"/);
      assert.match(formMarkup, /id="ticket-due-error" role="alert"/);
      assert.match(formMarkup, /id="ticket-form-error" role="alert" tabindex="-1"/);

      const newDueUi = slice('const renderNewTicketDueUi = () => {', 'const validateNewTicketDueDraft = () => {');
      assert.match(newDueUi, /const canEdit = supportsDue && !offline && Boolean\(state\.detail\);/);
      assert.match(newDueUi, /date\.disabled = !canEdit;/);
      assert.match(newDueUi, /hour\.disabled = !canEdit \|\| !date\.value;/);
      assert.match(newDueUi, /hour\.innerHTML = hourOptionsHtml\(18\);/);
      assert.match(newDueUi, /controls\.classList\.toggle\('hidden', !supportsDue\);/);
      assert.match(newDueUi, /unsupported\.textContent = supportsDue \? '' : dueUnsupportedText\(\);/);

      const dueDraft = slice('const validateNewTicketDueDraft = () => {', 'const renderTicketsLoadError = () => {');
      assert.match(dueDraft, /setTicketFormError\(''\);/);
      assert.match(dueDraft, /const built = buildLocalDue\(dateInput\.value, hourInput\?\.value\);/);
      assert.match(dueDraft, /setTicketDueError\(built\.ok \? '' : built\.error, !built\.ok\);/);
      assert.equal(dueDraft.includes('runCommand('), false, 'due draft validation must not submit');

      const createSlice = slice('const createTicket = async () => {', 'const setCommandStatus = ');
      assert.match(createSlice, /if \(nodeSupportsDue\(\) && !nodeOffline\(\)\) \{/);
      assert.match(createSlice, /const built = buildLocalDue\(dateInput\.value, hourInput\?\.value\);/);
      assert.match(createSlice, /setTicketDueError\(built\.error, true\);\s+return;/);
      assert.match(createSlice, /if \(!built\.ok\) \{\s*setTicketDueError\(built\.error, true\);\s*return;\s*\}[\s\S]*?runCommand\('ticket\.create', payload\)/);
      assert.match(createSlice, /payload\.dueAt = built\.dueAt;/);
      assert.match(createSlice, /setTicketFormError\('Ticket title is required\.'\);/);
      assert.match(createSlice, /setTicketFormError\(state\.lastCommandError \|\| final\?\.error \|\| '创建工单失败，请稍后重试。'\);/);
      assert.match(createSlice, /if \(errorEl\) errorEl\.focus\(\);/);

      const saveSlice = slice('const saveTicket = async (ticket, card) => {', 'const createTicket = async () => {');
      assert.match(saveSlice, /if \(state\.busy\) return;/);
      assert.match(saveSlice, /const touched = state\.ticketDueTouched\.get\(ticket\.id\)\?\.touched === true;/);
      assert.match(saveSlice, /if \(supportsDue && touched\) \{/);
      assert.match(saveSlice, /if \(nextDueAt !== ticketDueValue\(ticket\)\) payload\.dueAt = nextDueAt;/);
      assert.match(saveSlice, /payload\.dueAt = /g);
      assert.equal(countOccurrences(saveSlice, /payload\.dueAt = /g), 1, 'untouched save never sends dueAt');
      assert.match(saveSlice, /setCardDueError\(card, built\.error\);/);
      assert.match(saveSlice, /if \(!built\.ok\) \{\s*setCardDueError\(card, built\.error\);\s*return;\s*\}[\s\S]*?runCommand\('ticket\.update'/);
      assert.match(saveSlice, /if \(saveButton\) saveButton\.disabled = true;/);
      assert.match(saveSlice, /state\.ticketSaveError = \{ ticketId: ticket\.id, message \};/);
      assert.match(saveSlice, /state\.ticketSaveError\?\.ticketId === ticket\.id/);
      assert.match(saveSlice, /const focusError = document\.getElementById\('ticket-error-' \+ ticket\.id\);/);
      assert.match(saveSlice, /if \(focusError\) focusError\.focus\(\);/);

      const ticketsRender = slice('const renderTickets = () => {', 'const setCardDueError = (card, text = ');
      assert.match(ticketsRender, /const duePrompt = supportsDue \? '' : dueUnsupportedText\(\);/);
      assert.match(ticketsRender, /\? '当前截止时间为 ' \+ fmtDueFull\(Number\(ticket\.dueAt\)\) \+ '；修改日期或小时后按整点保存。'/);
      assert.match(ticketsRender, /const dueMinutes = hasDue \? new Date\(Number\(ticket\.dueAt\)\)\.getMinutes\(\) : 0;/);
      assert.match(ticketsRender, /data-due-clear aria-label="清除截止时间"/);
      assert.match(ticketsRender, /\(hasDue \? '' : ' hidden'\)/);
      assert.match(ticketsRender, /\+ \(offline \|\| !state\.ticketWrites \? ' disabled' : ''\) \+ '>清除<\/button>'/);
      assert.match(ticketsRender, /\(!supportsDue && state\.ticketWrites \? '<div class="due-unsupported">' \+ esc\(duePrompt\) \+ '<\/div>' : ''\)/);
      assert.match(ticketsRender, /class="ticket-save-error' \+ \(saveError \? '' : ' hidden'\) \+ '" id="' \+ esc\(saveErrorId\) \+ '" role="alert" tabindex="-1">' \+ esc\(saveError\)/);
      assert.match(ticketsRender, /class="ticket-due-error hidden" id="' \+ esc\(dueErrorId\) \+ '" role="alert"/);
      assert.match(ticketsRender, /const describedBy = esc\(dueHelpId\) \+ ' ' \+ esc\(dueErrorId\);/);
      assert.match(ticketsRender, /min="2000-01-01" max="2099-12-31" value="' \+ esc\(parts\.date\) \+ '"/);
      assert.match(ticketsRender, /\(offline \|\| !state\.ticketWrites \|\| !parts\.date \? ' disabled' : ''\)/);
      assert.match(ticketsRender, /'<div class="ticket-grid' \+ \(state\.ticketWrites \? '' : ' hidden'\) \+ '">'/);
      assert.match(ticketsRender, /const saveError = state\.ticketSaveError && state\.ticketSaveError\.ticketId === ticket\.id \? state\.ticketSaveError\.message : '';/);
      assert.match(ticketsRender, /clearBtn\?\.addEventListener\('click', \(\) => \{\s+markTouched\(\);\s+dateInput\.value = '';\s+syncDueControls\(\);\s+dateInput\.focus\(\);/);
      assert.match(ticketsRender, /dateInput\.addEventListener\('input', \(\) => \{ markTouched\(\); syncDueControls\(\); validateDueDraft\(\); \}\);/);
      assert.match(ticketsRender, /hourInput\.addEventListener\('change', \(\) => \{ markTouched\(\); validateDueDraft\(\); \}\);/);
      assert.match(ticketsRender, /saveErrorEl\.textContent = '';/);

      const cardDueError = slice('const setCardDueError = (card, text = ', 'const saveTicket = async (ticket, card) => {');
      assert.match(cardDueError, /el\.textContent = text;/);
      assert.match(cardDueError, /date\.setAttribute\('aria-invalid', text \? 'true' : 'false'\);/);
      assert.match(cardDueError, /if \(text\) date\?\.focus\(\);/);

      const formError = slice('const setTicketFormError = (text = ', 'const renderNewTicketDueUi = () => {');
      assert.match(formError, /el\.textContent = text;/);
      assert.match(formError, /el\.classList\.toggle\('hidden', !text\);/);
      assert.match(formError, /date\.setAttribute\('aria-invalid', text \? 'true' : 'false'\);/);
      assert.match(formError, /if \(text && focusDate\) date\?\.focus\(\);/);

      const listeners = slice('$(\'#ticket-due-date\')?.addEventListener(\'input\'', '$(\'#hub-docs-scope-active\')');
      assert.equal(countOccurrences(listeners, /validateNewTicketDueDraft/g), 3);
      assert.match(listeners, /#ticket-due-hour'\)\?\.addEventListener\('change', validateNewTicketDueDraft\);/);

      // Styles: new focus ring uses --accent with 2px/2px; 44px boxes; tokens only; wraps long text.
      const styleStart = html.indexOf('/* v0.5.2 Hub read-only Docs scope/search and ticket due times');
      const styleEnd = html.indexOf('/* Room messages', styleStart);
      const newCss = html.slice(styleStart, styleEnd);
      assert.match(newCss, /\.docs-scope-btn:focus-visible, \.docs-search-field input:focus-visible,/);
      assert.match(newCss, /\.ticket-due-controls input:focus-visible,/);
      assert.match(newCss, /\.ticket-due-controls select:focus-visible, \.ticket-clear-due:focus-visible,/);
      assert.match(newCss, /\.ticket-grid button:focus-visible,/);
      assert.match(newCss, /\.ticket-actions button:focus-visible, \.ticket-actions input:focus-visible \{/);
      assert.match(newCss, /\.docs-scope-btn \{\s+min-height: 44px; min-width: 44px;/);
      assert.match(newCss, /\.docs-search-field input \{\s+width: 100%; min-width: 0; min-height: 44px;/);
      assert.match(newCss, /\.hub-docs-error button \{ min-height: 44px; min-width: 44px; \}/);
      assert.match(newCss, /\.ticket-clear-due \{ min-height: 44px; min-width: 44px;/);
      assert.match(newCss, /\.ticket-due-controls \.field select, \.ticket-due-controls \.field input,\s+\.new-ticket input, \.new-ticket select,\s+\.ticket-grid \.field select, \.ticket-grid \.field input,\s+\.ticket-actions input, \.ticket-actions button \{ min-height: 44px; \}/);
      assert.match(newCss, /\.ticket-actions button \{ min-width: 44px; \}/);
      assert.match(newCss, /\.docs-filters \{ display: flex; flex-direction: column; gap: 8px; min-width: 0;/);
      assert.match(newCss, /#doc-list \.empty-pane, #doc-view \.empty-pane, #tickets \.empty-pane \{ overflow-wrap: anywhere; \}/);
      assert.match(newCss, /\.ticket-top h3, \.ticket p, \.doc-item \.title, \.doc-item \.meta \{ overflow-wrap: anywhere; \}/);
      assert.match(newCss, /\.ticket-due-line \{[^}]*flex-wrap: wrap/);
      assert.doesNotMatch(newCss, /outline:\s*none|outline:\s*0\b/);
      assert.doesNotMatch(newCss, /#[0-9a-fA-F]{3,8}\b/);
      const focusOutside = html.replace(newCss, '').match(/:focus-visible/g) || [];
      assert.equal(focusOutside.length, 1, 'global focus styles are unchanged; only the pre-existing reading-size rule stays outside the new block');
      assert.match(html.replace(newCss, ''), /\.reading-size-option input:focus-visible \+ span \{/);
      const mobileStart = html.indexOf('@media (max-width: 820px)');
      const mobileEnd = html.indexOf('/* H1: Safe area insets', mobileStart);
      assert.ok(mobileStart >= 0 && mobileEnd > mobileStart, 'mobile media block exists');
      const mobileCss = html.slice(mobileStart, mobileEnd);
      assert.match(mobileCss, /\.ticket-due-controls \{ grid-template-columns: 1fr; \}/);
      assert.match(mobileCss, /\.docs-scope-btn \{ flex: 1 1 120px; \}/);
    });

    await check('the console docs and due helpers implement the specified rules', async () => {
      const answer = await fetch(base + '/');
      assert.equal(answer.status, 200);
      const html = await answer.text();
      const script = consoleInlineScript(html);

      const state = { tab: 'tickets', detail: null, ticketWrites: true };
      const nodes = new Map([['n1', { version: '0.5.2' }]]);
      const fakeDocument = {
        querySelectorAll: () => [],
        createElement: () => ({ className: '', textContent: '' }),
        createTextNode: (text) => ({ textContent: text }),
      };
      let offline = false;
      const escStub = (value) => String(value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const dueSource = consoleSourceBetween(script, 'const DUE_MIN_NODE_VERSION', 'const ticketsSignature');
      const due = new Function(
        'currentRoom', 'nodeById', 'state', 'esc', 'document', 'nodeOffline',
        `${dueSource}\nreturn { DUE_MIN_NODE_VERSION, DUE_MIN_AT, DUE_MAX_AT, DUE_SOON_WINDOW_MS, DUE_BUILD_ERRORS, pad2, fmtDueShort, fmtDueFull, parseDueSemver, semverAtLeast, nodeVersionText, nodeSupportsDue, dueUnsupportedText, dueToLocalParts, hourOptionsHtml, buildLocalDue, ticketDueLineHtml, ticketDueValue, refreshTicketDueLines, ticketUiSignature };`,
      )(
        () => ({ nodeId: 'n1' }),
        (id) => nodes.get(id) || null,
        state,
        escStub,
        fakeDocument,
        () => offline,
      );

      assert.equal(due.DUE_MIN_NODE_VERSION, '0.5.2');
      assert.equal(due.DUE_MIN_AT, 946684800000);
      assert.equal(due.DUE_MAX_AT, 4102444800000);
      assert.equal(due.DUE_SOON_WINDOW_MS, 86_400_000);
      assert.deepEqual(due.DUE_BUILD_ERRORS, {
        missing: '该本地时间在夏令时切换时不存在，请选择其他小时。',
        repeated: '该本地时间在夏令时切换时重复，请选择其他小时。',
        range: '截止时间无效，请选择 2000–2100 年之间的日期与小时。',
      });
      assert.equal(due.dueUnsupportedText(), '此节点版本（0.5.2）低于 v0.5.2，暂不支持截止时间。升级节点后可用。');

      for (const [version, expected] of [
        ['0.5.1', false], ['0.5.2', true], ['0.5.2-rc.1', false], ['0.5.2+build.1', true],
        ['0.5.10', true], ['0.10.0', true], ['1.0.0', true], ['0.5', false],
        ['v0.5.2', false], ['not-a-version', false], ['', false], ['   ', false],
      ]) {
        assert.equal(due.semverAtLeast(version), expected, `semver ${version}`);
      }
      nodes.set('n1', { version: ' 0.5.1 ' });
      assert.equal(due.nodeVersionText(), '0.5.1');
      assert.equal(due.nodeSupportsDue(), false);
      assert.equal(due.dueUnsupportedText(), '此节点版本（0.5.1）低于 v0.5.2，暂不支持截止时间。升级节点后可用。');
      nodes.set('n1', { version: '' });
      assert.equal(due.nodeSupportsDue(), false);
      assert.equal(due.dueUnsupportedText(), '此节点版本（未知）低于 v0.5.2，暂不支持截止时间。升级节点后可用。');
      nodes.set('n1', { version: '0.5.2' });
      assert.equal(due.nodeSupportsDue(), true);

      for (const value of [null, undefined, NaN, 'nope']) {
        assert.deepEqual(due.dueToLocalParts(value), { date: '', hour: 18 }, String(value));
      }
      const crossTzDue = Date.UTC(2027, 0, 5, 1, 30);
      withTimeZone('Asia/Shanghai', () => {
        assert.deepEqual(due.dueToLocalParts(crossTzDue), { date: '2027-01-05', hour: 9 });
      });
      withTimeZone('America/New_York', () => {
        assert.deepEqual(due.dueToLocalParts(crossTzDue), { date: '2027-01-04', hour: 20 });
      });

      const defaultHours = due.hourOptionsHtml();
      assert.equal(countOccurrences(defaultHours, /<option\b/g), 24);
      for (let hour = 0; hour < 24; hour += 1) {
        const label = String(hour).padStart(2, '0') + ':00';
        assert.ok(defaultHours.includes(`<option value="${hour}"${hour === 18 ? ' selected' : ''}>${label}</option>`), label);
      }
      assert.ok(due.hourOptionsHtml(0).includes('<option value="0" selected>00:00</option>'));
      assert.ok(due.hourOptionsHtml('7').includes('<option value="7" selected>07:00</option>'));
      assert.equal(countOccurrences(due.hourOptionsHtml(24), / selected/g), 0);
      assert.equal(due.ticketDueValue({ dueAt: 0 }), 0);
      assert.equal(due.ticketDueValue({ dueAt: null }), null);
      assert.equal(due.ticketDueValue({ dueAt: undefined }), null);

      const rangeError = '截止时间无效，请选择 2000–2100 年之间的日期与小时。';
      const missingError = '该本地时间在夏令时切换时不存在，请选择其他小时。';
      const repeatedError = '该本地时间在夏令时切换时重复，请选择其他小时。';
      withTimeZone('Asia/Shanghai', () => {
        const built = due.buildLocalDue('2027-01-05', '9');
        assert.equal(built.ok, true);
        assert.equal(built.dueAt, 1799110800000);
        assert.equal(new Date(built.dueAt).toISOString(), '2027-01-05T01:00:00.000Z');
        assert.equal(due.buildLocalDue('2027-01-05', 9).dueAt, built.dueAt);
        assert.equal(due.fmtDueFull(built.dueAt), '2027-01-05 09:00');
        assert.equal(due.fmtDueShort(built.dueAt), '01-05 09:00');
        // UTC+8: local 2000-01-01 00:00 is before the UTC lower bound.
        assert.deepEqual(due.buildLocalDue('2000-01-01', '0'), { ok: false, error: rangeError });
        assert.equal(due.buildLocalDue('2099-12-31', '23').dueAt, 4102412400000);
        for (const [date, hour] of [
          ['', '9'], ['2027-1-5', '9'], ['2027-02-30', '9'], ['2027-13-01', '9'],
          ['1999-12-31', '9'], ['2100-01-01', '9'], ['2027-01-05', ''], ['2027-01-05', 'x'],
          ['2027-01-05', '24'], ['2027-01-05', '-1'], ['2027-01-05', '1.5'], ['2027-01-05', 1.5],
          ['2027-01-05', 24], ['2027-01-05', -1], ['2027-01-05', NaN], ['2027-01-05', null],
        ]) {
          assert.deepEqual(due.buildLocalDue(date, hour), { ok: false, error: rangeError }, `${date} ${String(hour)}`);
        }
      });
      withTimeZone('UTC', () => {
        assert.equal(due.buildLocalDue('2000-01-01', '0').dueAt, 946684800000);
        assert.equal(due.buildLocalDue('2099-12-31', '23').dueAt, 4102441200000);
      });
      withTimeZone('Asia/Kolkata', () => {
        // UTC+05:30: local 2000-01-01 00:00 is before the lower bound; local
        // 2099-12-31 23:00 is 17:30Z and still within the closed range.
        assert.deepEqual(due.buildLocalDue('2000-01-01', '0'), { ok: false, error: rangeError });
        assert.equal(due.buildLocalDue('2099-12-31', '23').dueAt, Date.UTC(2099, 11, 31, 17, 30));
        const dueTs = Date.UTC(2026, 11, 27, 12, 30);
        assert.equal(due.fmtDueFull(dueTs), '2026-12-27 18:00');
        assert.equal(due.fmtDueShort(dueTs), '12-27 18:00');
        assert.deepEqual(due.dueToLocalParts(dueTs), { date: '2026-12-27', hour: 18 });
        const upperTs = Date.UTC(2099, 11, 31, 17, 30);
        assert.equal(due.fmtDueFull(upperTs), '2099-12-31 23:00');
        assert.deepEqual(due.dueToLocalParts(upperTs), { date: '2099-12-31', hour: 23 });
      });
      withTimeZone('America/New_York', () => {
        assert.equal(due.buildLocalDue('2000-01-01', '0').dueAt, 946702800000);
        assert.deepEqual(due.buildLocalDue('2099-12-31', '23'), { ok: false, error: rangeError });
        assert.deepEqual(due.buildLocalDue('2026-03-08', '2'), { ok: false, error: missingError });
        const springBefore = due.buildLocalDue('2026-03-08', '1');
        assert.equal(springBefore.ok, true);
        assert.equal(new Date(springBefore.dueAt).toISOString(), '2026-03-08T06:00:00.000Z');
        assert.equal(new Date(springBefore.dueAt).getTimezoneOffset(), 300);
        const springAfter = due.buildLocalDue('2026-03-08', '3');
        assert.equal(springAfter.ok, true);
        assert.equal(new Date(springAfter.dueAt).toISOString(), '2026-03-08T07:00:00.000Z');
        assert.equal(new Date(springAfter.dueAt).getTimezoneOffset(), 240);
        assert.deepEqual(due.buildLocalDue('2026-11-01', '1'), { ok: false, error: repeatedError });
        const fallBefore = due.buildLocalDue('2026-11-01', '0');
        assert.equal(fallBefore.ok, true);
        assert.equal(new Date(fallBefore.dueAt).toISOString(), '2026-11-01T04:00:00.000Z');
        const fallAfter = due.buildLocalDue('2026-11-01', '2');
        assert.equal(fallAfter.ok, true);
        assert.equal(new Date(fallAfter.dueAt).toISOString(), '2026-11-01T07:00:00.000Z');
      });
      withTimeZone('Australia/Lord_Howe', () => {
        // 30-minute DST: 02:00 jumps to 02:30, so the whole hour 02 is missing.
        assert.deepEqual(due.buildLocalDue('2026-10-04', '2'), { ok: false, error: missingError });
        const before = due.buildLocalDue('2026-10-04', '1');
        assert.equal(before.ok, true);
        assert.equal(new Date(before.dueAt).toISOString(), '2026-10-03T14:30:00.000Z');
        const after = due.buildLocalDue('2026-10-04', '3');
        assert.equal(after.ok, true);
        assert.equal(new Date(after.dueAt).toISOString(), '2026-10-03T16:00:00.000Z');
        // 30-minute fall-back splits 01:00-01:59 between +11:00 and +10:30.
        assert.deepEqual(due.buildLocalDue('2026-04-05', '1'), { ok: false, error: repeatedError });
        const autumnValid = due.buildLocalDue('2026-04-05', '2');
        assert.equal(autumnValid.ok, true);
        assert.equal(new Date(autumnValid.dueAt).toISOString(), '2026-04-04T15:30:00.000Z');
      });

      withTimeZone('UTC', () => {
        const now = Date.UTC(2027, 0, 5, 12, 0, 0);
        withFixedNow(now, () => {
          const short = due.fmtDueShort(now);
          assert.equal(due.ticketDueLineHtml({ dueAt: null, status: 'open' }), '');
          assert.equal(due.ticketDueLineHtml({ dueAt: undefined, status: 'open' }), '');
          assert.equal(due.ticketDueLineHtml({ dueAt: NaN, status: 'open' }), '');
          assert.equal(
            due.ticketDueLineHtml({ dueAt: now - 1, status: 'open' }),
            '<div class="ticket-due-line overdue"><span class="pill overdue">已逾期</span> 截止 ' + due.fmtDueShort(now - 1) + '</div>',
          );
          assert.equal(
            due.ticketDueLineHtml({ dueAt: now, status: 'open' }),
            '<div class="ticket-due-line due-soon"><span class="pill due-soon">即将到期</span> 截止 ' + short + '</div>',
          );
          assert.equal(
            due.ticketDueLineHtml({ dueAt: now + 86_400_000, status: 'doing' }),
            '<div class="ticket-due-line due-soon"><span class="pill due-soon">即将到期</span> 截止 ' + due.fmtDueShort(now + 86_400_000) + '</div>',
          );
          assert.equal(
            due.ticketDueLineHtml({ dueAt: now + 86_400_001, status: 'open' }),
            '<div class="ticket-due-line">截止 ' + due.fmtDueShort(now + 86_400_001) + '</div>',
          );
          for (const status of ['done', 'cancelled']) {
            assert.equal(
              due.ticketDueLineHtml({ dueAt: now - 1, status }),
              '<div class="ticket-due-line">截止 ' + due.fmtDueShort(now - 1) + '</div>',
              status,
            );
          }
          const nonzero = Date.UTC(2027, 0, 6, 3, 7, 45);
          assert.match(due.ticketDueLineHtml({ dueAt: nonzero, status: 'open' }), /截止 01-06 03:07/);
        });
      });

      const makeLine = () => ({
        className: 'ticket-due-line',
        textContent: '',
        children: [],
        removed: false,
        replaceChildren(...nodes) { this.children = nodes; this.textContent = ''; },
        remove() { this.removed = true; },
      });
      const cards = [
        { id: 't_over', line: makeLine() },
        { id: 't_soon', line: makeLine() },
        { id: 't_later', line: makeLine() },
        { id: 't_done', line: makeLine() },
        { id: 't_cancelled', line: makeLine() },
        { id: 't_none', line: makeLine() },
        { id: 't_orphan', line: makeLine() },
        { id: 't_noline', line: null },
      ];
      const queried = [];
      const dom = {
        querySelectorAll: (selector) => {
          queried.push(selector);
          if (selector !== '#tickets .ticket') return [];
          return cards.map((card) => ({
            dataset: { ticket: card.id },
            querySelector: (inner) => (inner === '.ticket-due-line' ? card.line : null),
          }));
        },
        createElement: () => ({ className: '', textContent: '' }),
        createTextNode: (text) => ({ textContent: text }),
      };
      const state2 = { tab: 'tickets', detail: null, ticketWrites: true };
      const refresh = new Function(
        'currentRoom', 'nodeById', 'state', 'esc', 'document', 'nodeOffline',
        `${dueSource}\nreturn { refreshTicketDueLines, ticketUiSignature };`,
      )(
        () => ({ nodeId: 'n1' }),
        () => ({ version: '0.5.2' }),
        state2,
        escStub,
        dom,
        () => offline,
      );
      const refreshNow = Date.UTC(2027, 0, 5, 12, 0, 0);
      withTimeZone('UTC', () => {
        withFixedNow(refreshNow, () => {
          state2.detail = {
            tickets: [
              { id: 't_over', dueAt: refreshNow - 1, status: 'open' },
              { id: 't_soon', dueAt: refreshNow + 1000, status: 'open' },
              { id: 't_later', dueAt: refreshNow + 86_400_001, status: 'open' },
              { id: 't_done', dueAt: refreshNow - 1000, status: 'done' },
              { id: 't_cancelled', dueAt: refreshNow - 1000, status: 'cancelled' },
              { id: 't_none', dueAt: null, status: 'open' },
            ],
          };
          refresh.refreshTicketDueLines();
          assert.deepEqual(queried, ['#tickets .ticket']);
          const lineOf = (id) => cards.find((card) => card.id === id).line;
          assert.equal(lineOf('t_over').className, 'ticket-due-line overdue');
          assert.deepEqual(lineOf('t_over').children.map((child) => child.textContent), ['已逾期', ' 截止 01-05 11:59']);
          assert.equal(lineOf('t_soon').className, 'ticket-due-line due-soon');
          assert.deepEqual(lineOf('t_soon').children.map((child) => child.textContent), ['即将到期', ' 截止 01-05 12:00']);
          assert.equal(lineOf('t_later').className, 'ticket-due-line');
          assert.equal(lineOf('t_later').textContent, '截止 01-06 12:00');
          assert.equal(lineOf('t_later').children.length, 0);
          for (const id of ['t_done', 't_cancelled']) {
            assert.equal(lineOf(id).className, 'ticket-due-line');
            assert.equal(lineOf(id).textContent, '截止 ' + due.fmtDueShort(refreshNow - 1000));
            assert.equal(lineOf(id).children.length, 0);
          }
          assert.equal(lineOf('t_none').removed, true);
          assert.equal(lineOf('t_orphan').className, 'ticket-due-line');
          assert.equal(lineOf('t_orphan').removed, false);

          // A later poll promotes a due-soon ticket to overdue in place.
          Date.now = () => refreshNow + 2000;
          refresh.refreshTicketDueLines();
          assert.equal(lineOf('t_soon').className, 'ticket-due-line overdue');
          assert.deepEqual(lineOf('t_soon').children.map((child) => child.textContent), ['已逾期', ' 截止 01-05 12:00']);

          // Only refreshes the ticket tab while a room detail is loaded.
          state2.tab = 'messages';
          lineOf('t_over').className = 'sentinel';
          refresh.refreshTicketDueLines();
          assert.equal(lineOf('t_over').className, 'sentinel');
          state2.tab = 'tickets';
          state2.detail = null;
          refresh.refreshTicketDueLines();
          assert.equal(lineOf('t_over').className, 'sentinel');
        });
      });

      offline = false;
      state.ticketWrites = true;
      nodes.set('n1', { version: '0.5.2' });
      const sigBase = due.ticketUiSignature();
      assert.deepEqual(JSON.parse(sigBase), [false, true, true, '0.5.2']);
      offline = true;
      assert.deepEqual(JSON.parse(due.ticketUiSignature()), [true, true, true, '0.5.2']);
      offline = false;
      state.ticketWrites = false;
      assert.notEqual(due.ticketUiSignature(), sigBase);
      state.ticketWrites = true;
      nodes.set('n1', { version: '0.5.1' });
      assert.deepEqual(JSON.parse(due.ticketUiSignature()), [false, false, true, '0.5.1']);
      nodes.set('n1', { version: '0.5.2' });
      assert.equal(due.ticketUiSignature(), sigBase);

      const ticketsSignature = consoleHelper(script, 'const ticketsSignature', 'const setTicketFormError', 'ticketsSignature');
      assert.equal(ticketsSignature(null), '[]');
      assert.equal(ticketsSignature(undefined), '[]');
      assert.equal(ticketsSignature([]), '[]');
      const baseTicket = {
        id: 't1', updatedAt: 10, status: 'open', priority: 'normal',
        assignee: { handle: 'alpha' }, title: 'T', events: [{}, {}], dueAt: 123,
      };
      const baseSig = ticketsSignature([baseTicket]);
      assert.equal(ticketsSignature([{ ...baseTicket }]), baseSig);
      for (const change of [
        { dueAt: null }, { dueAt: 124 }, { updatedAt: 11 }, { status: 'done' }, { priority: 'high' },
        { assignee: null }, { assignee: { handle: 'beta' } }, { title: 'T2' },
        { events: [{}] }, { events: [{}, {}, {}] },
      ]) {
        assert.notEqual(ticketsSignature([{ ...baseTicket, ...change }]), baseSig, JSON.stringify(change));
      }

      const countsSource = consoleSourceBetween(script, 'const docCountsOf = () => {', 'const renderDocsLoadError = () => {');
      const docsState = { detail: null };
      const docsHelpers = new Function('state', `${countsSource}\nreturn { docCountsOf, docTicketNum };`)(docsState);
      assert.deepEqual(docsHelpers.docCountsOf(), { active: 0, archived: 0, total: 0 });
      docsState.detail = { docCounts: { active: 3, archived: 2, total: 5 }, docs: [], tickets: [] };
      assert.deepEqual(docsHelpers.docCountsOf(), { active: 3, archived: 2, total: 5 });
      docsState.detail = { docCounts: { active: '3', archived: 2 } };
      assert.deepEqual(docsHelpers.docCountsOf(), { active: 3, archived: 2, total: 5 });
      docsState.detail = {
        docCounts: { active: 'nope', archived: 1 },
        docs: [{ archivedAt: null }, { archivedAt: 0 }, { archivedAt: 123 }],
      };
      assert.deepEqual(docsHelpers.docCountsOf(), { active: 1, archived: 2, total: 3 });
      docsState.detail = { docs: [{ archivedAt: null }, { archivedAt: 5 }] };
      assert.deepEqual(docsHelpers.docCountsOf(), { active: 1, archived: 1, total: 2 });
      docsState.detail = { tickets: [{ id: 't_a', num: 7 }, { id: 't_b', num: 'bad' }] };
      assert.equal(docsHelpers.docTicketNum({ ticketId: 't_a', ticketNum: 9 }), 9);
      assert.equal(docsHelpers.docTicketNum({ ticketId: 't_a' }), 7);
      assert.equal(docsHelpers.docTicketNum({ ticketId: 't_a', ticketNum: '9' }), 7);
      assert.equal(docsHelpers.docTicketNum({ ticketId: 't_missing' }), null);
      assert.equal(docsHelpers.docTicketNum({ ticketId: 't_b' }), null);
      assert.equal(docsHelpers.docTicketNum({ ticketNum: '9' }), null);
      assert.equal(docsHelpers.docTicketNum({}), null);
    });

    await check('one-time registration creates a node secret', async () => {
      const token = await admin('POST', '/v1/admin/registration-tokens', { ttlSeconds: 900 });
      assert.equal(token.status, 200);
      assert.ok(token.data.token);
      const registered = await request(base, 'POST', '/v1/nodes/register', {
        body: { token: token.data.token, name: 'Test PC', version: '0.2.1' },
      });
      assert.equal(registered.status, 200);
      assert.match(registered.data.nodeId, /^node_/);
      assert.ok(registered.data.nodeSecret);
      nodeId = registered.data.nodeId;
      secret = registered.data.nodeSecret;
      const again = await request(base, 'POST', '/v1/nodes/register', {
        body: { token: token.data.token, name: 'Second try', version: '0.2.1' },
      });
      assert.equal(again.status, 401);
    });

    await check('node credentials are required for node routes', async () => {
      const answer = await request(base, 'GET', '/v1/node/commands?wait=0');
      assert.equal(answer.status, 401);
    });

    await check('a room snapshot, message, runtime, doc and ticket sync', async () => {
      const quota = {
        ...quotaOk,
        level: 'warn',
        overallLevel: 'warn',
        room: { agent: { used: 32, limit: 40 }, queued: { mentions: 1, nextAt: 1200, hostLimited: false, reason: 'room-budget' } },
        queued: { mentions: 1, nextAt: 1200, hostLimited: false, reason: 'room-budget' },
      };
      const room = {
        roomId: 'r_test',
        name: 'Test room',
        createdAt: 1,
        notify: 'mentions',
        owner: 'you',
        leadHandle: 'alpha',
        members: [{ handle: 'alpha', joinedAt: 2, runtime: 'waiting', runtimeAt: 3 }],
        messageCount: 2,
        docCount: 1,
        ticketCount: 1,
        lastMessage: {
          id: 'm_notice',
          ts: 4.5,
          author: { kind: 'system', handle: 'rooms' },
          text: '[唤醒排队] 1 条提及排队',
          mentions: [],
          notice: true,
        },
        quota,
        leaderStatus: leaderReported,
        updatedAt: 4.5,
      };
      const noticeMessage = {
        id: 'm_notice',
        ts: 4.5,
        author: { kind: 'system', handle: 'rooms' },
        text: '[唤醒排队] 1 条提及排队',
        mentions: [],
        notice: true,
      };
      const answer = await request(base, 'POST', '/v1/node/sync', {
        token: secret,
        body: {
          batchId: 'batch-1',
          events: [
            { eventId: 'event-room', seq: 1, event: { type: 'room.upsert', room } },
            { eventId: 'event-message', seq: 2, event: { type: 'message.append', roomId: 'r_test', message: { id: 'm1', ts: 4, author: { kind: 'user', handle: 'you' }, text: 'hello', mentions: [] } } },
            { eventId: 'event-message-notice', seq: 3, event: { type: 'message.append', roomId: 'r_test', message: noticeMessage } },
            { eventId: 'event-runtime', seq: 4, event: { type: 'runtime.update', roomId: 'r_test', members: [{ handle: 'alpha', status: 'waiting', at: 5 }] } },
            { eventId: 'event-doc', seq: 5, event: { type: 'doc.upsert', roomId: 'r_test', doc: { id: 'd_one', title: 'Spec', format: 'markdown', summary: 'Spec', rev: 1, bytes: 5, updatedAt: 6, author: { kind: 'user', handle: 'you' }, updatedBy: { kind: 'user', handle: 'you' }, content: '# Hi\n' } } },
            { eventId: 'event-ticket', seq: 6, event: { type: 'ticket.upsert', roomId: 'r_test', ticket: { id: 't_one', num: 1, title: 'Fix it', description: '', status: 'open', priority: 'normal', assignee: null, createdBy: { kind: 'user', handle: 'you' }, createdAt: 7, updatedAt: 7, events: [{ ts: 7, kind: 'created', by: { kind: 'user', handle: 'you' }, text: 'Created.' }] } } },
          ],
        },
      });
      assert.equal(answer.status, 200, answer.text);
      assert.equal(answer.data.accepted, 6);
      assert.equal(answer.data.duplicates, 0);
      const duplicate = await request(base, 'POST', '/v1/node/sync', {
        token: secret,
        body: { batchId: 'batch-1', events: [{ eventId: 'event-room', seq: 1, event: { type: 'room.upsert', room } }] },
      });
      assert.equal(duplicate.status, 200, duplicate.text);
      assert.equal(duplicate.data.duplicates, 1);
    });

    await check('admin can list nodes and rooms, and read a room', async () => {
      const nodes = await admin('GET', '/v1/admin/nodes');
      assert.equal(nodes.status, 200);
      assert.equal(nodes.data.nodes.length, 1);
      assert.equal(nodes.data.nodes[0].name, 'Test PC');
      const rooms = await admin('GET', '/v1/admin/rooms');
      assert.equal(rooms.status, 200);
      assert.equal(rooms.data.rooms.length, 1);
      assert.equal(rooms.data.rooms[0].members[0].runtime, 'waiting');
      assert.equal(rooms.data.rooms[0].messageCount, 2);
      assert.equal(rooms.data.rooms[0].quota.level, 'warn');
      assert.equal(rooms.data.rooms[0].quota.room.queued.mentions, 1);
      assert.equal(rooms.data.rooms[0].quota.room.queued.reason, 'room-budget');
      assert.equal(rooms.data.rooms[0].quota.queued.reason, 'room-budget');
      assert.equal(rooms.data.rooms[0].leaderStatus.kind, 'done');
      assert.equal(rooms.data.rooms[0].leaderStatus.label, '完成');
      assert.equal(rooms.data.rooms[0].leaderStatus.supplement, 'rev2 就绪');
      assert.equal(rooms.data.rooms[0].leaderStatus.progress, '已通过 12 项检查');
      assert.equal(rooms.data.rooms[0].leaderStatus.next, '等待验收');
      assert.equal(rooms.data.rooms[0].lastMessage.notice, true);
      const detail = await admin('GET', `/v1/admin/rooms/${nodeId}/r_test`);
      assert.equal(detail.status, 200);
      assert.equal(detail.data.messages[0].text, 'hello');
      assert.equal(detail.data.messages[0].notice, undefined);
      assert.equal(detail.data.messages[1].notice, true);
      assert.equal(detail.data.room.quota.level, 'warn');
      assert.equal(detail.data.docs[0].title, 'Spec');
      assert.equal(detail.data.docs[0].ticketId, null);
      assert.equal(detail.data.docs[0].archivedAt, null);
      assert.equal(detail.data.docs[0].ticketNum, undefined);
      assert.equal(detail.data.tickets[0].title, 'Fix it');
      assert.equal(detail.data.tickets[0].dueAt, null);
      assert.deepEqual(detail.data.docCounts, { active: 1, archived: 0, total: 1 });
      assert.equal(detail.data.room.docCount, 1);
      assert.equal(detail.data.ticketWrites, false, 'room detail exposes the configured remote write gate');
      const limited = await admin('GET', `/v1/admin/rooms/${nodeId}/r_test?limit=1`);
      assert.equal(limited.status, 200);
      assert.equal(limited.data.messages.length, 1);
      assert.equal(limited.data.messages[0].id, 'm_notice');
      assert.equal(limited.data.room.messageCount, 2);
      const doc = await admin('GET', `/v1/admin/rooms/${nodeId}/r_test/docs/d_one`);
      assert.equal(doc.data.content, '# Hi\n');
    });

    await check('admin command is queued, acked and completed', async () => {
      const created = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'message.post',
        payload: { text: 'from the phone', mentions: [] },
        idempotencyKey: 'phone-1',
      });
      assert.equal(created.status, 200, created.text);
      assert.equal(created.data.status, 'queued');
      const duplicate = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'message.post',
        payload: { text: 'from the phone', mentions: [] },
        idempotencyKey: 'phone-1',
      });
      assert.equal(duplicate.data.id, created.data.id);
      const polled = await request(base, 'GET', '/v1/node/commands?wait=0', { token: secret });
      assert.equal(polled.status, 200);
      assert.ok(polled.data.commands.some((command) => command.id === created.data.id));
      const ack = await request(base, 'POST', `/v1/node/commands/${created.data.id}/ack`, {
        token: secret,
        body: { status: 'running' },
      });
      assert.equal(ack.data.status, 'running');
      const result = await request(base, 'POST', `/v1/node/commands/${created.data.id}/result`, {
        token: secret,
        body: { status: 'succeeded', result: { messageId: 'm2' } },
      });
      assert.equal(result.data.status, 'succeeded');
      const read = await admin('GET', `/v1/admin/commands/${created.data.id}`);
      assert.equal(read.data.status, 'succeeded');
      assert.equal(read.data.result.messageId, 'm2');
    });

    await check('unknown commands and invalid payloads are rejected', async () => {
      const badType = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'drop.database', payload: {},
      });
      assert.equal(badType.status, 400);
      const badRoom = await admin('POST', `/v1/admin/rooms/${nodeId}/missing/commands`, {
        type: 'message.post', payload: { text: 'x' },
      });
      assert.equal(badRoom.status, 404);
      const wrongNode = await request(base, 'POST', '/v1/node/sync', {
        token: 'not-a-secret',
        body: { batchId: 'b', events: [] },
      });
      assert.equal(wrongNode.status, 401);
    });

    await check('new optional fields validate strictly while legacy snapshots stay compatible', async () => {
      const syncOne = (eventId, seq, event) => request(base, 'POST', '/v1/node/sync', {
        token: secret,
        body: { batchId: `validate-${eventId}`, events: [{ eventId, seq, event }] },
      });
      const legacyRoom = (roomId) => ({
        roomId,
        name: 'Legacy-shaped room',
        createdAt: 10,
        notify: 'mentions',
        owner: 'you',
        leadHandle: 'alpha',
        members: [{ handle: 'alpha', joinedAt: 11, runtime: 'unknown', runtimeAt: 11 }],
        messageCount: 0,
        docCount: 0,
        ticketCount: 0,
        lastMessage: null,
        updatedAt: 12,
        legacyExtra: { keep: true },
      });

      const badQuotaExtra = await syncOne('bad-quota-extra', 20, {
        type: 'room.upsert',
        room: { ...legacyRoom('r_bad'), quota: { ...quotaOk, guidance: 'private text' } },
      });
      assert.equal(badQuotaExtra.status, 400, badQuotaExtra.text);
      assert.match(String(badQuotaExtra.data?.error), /quota summary is invalid/i);
      const badQuotaShape = await syncOne('bad-quota-shape', 21, {
        type: 'room.upsert',
        room: { ...legacyRoom('r_bad'), quota: { ...quotaOk, level: 'almost-full' } },
      });
      assert.equal(badQuotaShape.status, 400, badQuotaShape.text);
      const badQuotaReason = await syncOne('bad-quota-reason', 21, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_bad'),
          quota: { ...quotaOk, queued: { ...quotaOk.queued, reason: 'free text secret' } },
        },
      });
      assert.equal(badQuotaReason.status, 400, badQuotaReason.text);
      assert.match(String(badQuotaReason.data?.error), /quota summary is invalid/i);

      const badLeaderExtra = await syncOne('bad-leader-extra', 22, {
        type: 'room.upsert',
        room: { ...legacyRoom('r_bad'), leaderStatus: { ...leaderReported, sessionId: 'ses_secret' } },
      });
      assert.equal(badLeaderExtra.status, 400, badLeaderExtra.text);
      assert.match(String(badLeaderExtra.data?.error), /leader status is invalid/i);
      const badLeaderUnknown = await syncOne('bad-leader-unknown', 23, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_bad'),
          leaderStatus: { handle: 'alpha', state: 'unknown', kind: 'unknown', label: '完成', at: null },
        },
      });
      assert.equal(badLeaderUnknown.status, 400, badLeaderUnknown.text);
      const badLeaderText = await syncOne('bad-leader-text', 23, {
        type: 'room.upsert',
        room: { ...legacyRoom('r_bad'), leaderStatus: { ...leaderReported, progress: 'x'.repeat(121) } },
      });
      assert.equal(badLeaderText.status, 400, badLeaderText.text);
      const badLeaderUnknownExtra = await syncOne('bad-leader-unknown-extra', 23, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_bad'),
          leaderStatus: { handle: 'alpha', state: 'unknown', kind: 'unknown', label: '', at: null, progress: '旧状态' },
        },
      });
      assert.equal(badLeaderUnknownExtra.status, 400, badLeaderUnknownExtra.text);
      const legacyLeader = await syncOne('legacy-leader', 30, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_legacy_leader'),
          leaderStatus: { handle: 'alpha', state: 'reported', kind: 'done', label: '完成', at: 7 },
        },
      });
      assert.equal(legacyLeader.status, 200, legacyLeader.text);
      const legacyLeaderView = (await admin('GET', '/v1/admin/rooms')).data.rooms.find((entry) => entry.roomId === 'r_legacy_leader');
      assert.ok(legacyLeaderView?.leaderStatus, 'legacy leader status was not stored');
      assert.equal(legacyLeaderView.leaderStatus.progress, undefined);
      assert.equal(legacyLeaderView.leaderStatus.next, undefined);
      const legacyLeaderDelete = await syncOne('legacy-leader-delete', 31, { type: 'room.delete', roomId: 'r_legacy_leader' });
      assert.equal(legacyLeaderDelete.status, 200, legacyLeaderDelete.text);
      const badLastNotice = await syncOne('bad-last-notice', 24, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_bad'),
          lastMessage: { id: 'm_bad', ts: 1, author: { kind: 'system', handle: 'rooms' }, text: 'x', mentions: [], notice: 'yes' },
        },
      });
      assert.equal(badLastNotice.status, 400, badLastNotice.text);
      const badMessageNotice = await syncOne('bad-message-notice', 25, {
        type: 'message.append',
        roomId: 'r_bad',
        message: { id: 'm_bad', ts: 1, author: { kind: 'system', handle: 'rooms' }, text: 'x', mentions: [], notice: 'yes' },
      });
      assert.equal(badMessageNotice.status, 400, badMessageNotice.text);

      const legacy = await syncOne('legacy-room', 26, { type: 'room.upsert', room: legacyRoom('r_legacy') });
      assert.equal(legacy.status, 200, legacy.text);
      const legacyRoomView = (await admin('GET', '/v1/admin/rooms')).data.rooms.find((entry) => entry.roomId === 'r_legacy');
      assert.ok(legacyRoomView, 'legacy room was not stored');
      assert.equal(legacyRoomView.quota, undefined);
      assert.equal(legacyRoomView.leaderStatus, undefined);
      assert.equal(legacyRoomView.lastMessage, null);
      const legacyDetail = await admin('GET', `/v1/admin/rooms/${nodeId}/r_legacy`);
      assert.equal(legacyDetail.status, 200);
      assert.equal(legacyDetail.data.room.quota, undefined);
      await syncOne('legacy-pause', 28, { type: 'room.pause', roomId: 'r_legacy' });
      const legacyPurge = await admin('POST', `/v1/admin/rooms/${nodeId}/r_legacy/purge`, { confirm: 'r_legacy' });
      assert.equal(legacyPurge.status, 200, legacyPurge.text);

      const hostLimit = {
        ...quotaOk,
        level: 'host-limit',
        overallLevel: 'host-limit',
        hostPrompt: { ...quotaOk.hostPrompt, used: 60, limited: true, nextAt: 2000 },
        queued: { mentions: 2, nextAt: 2000, hostLimited: true },
      };
      const abnormal = await syncOne('limits-room', 27, {
        type: 'room.upsert',
        room: {
          ...legacyRoom('r_limits'),
          quota: hostLimit,
          leaderStatus: { handle: 'alpha', state: 'unknown', kind: 'unknown', label: '', at: null },
        },
      });
      assert.equal(abnormal.status, 200, abnormal.text);
      const limitsView = (await admin('GET', '/v1/admin/rooms')).data.rooms.find((entry) => entry.roomId === 'r_limits');
      assert.ok(limitsView, 'abnormal-state room was not stored');
      assert.equal(limitsView.quota.level, 'host-limit');
      assert.equal(limitsView.quota.queued.mentions, 2);
      assert.equal(limitsView.leaderStatus.state, 'unknown');
      assert.equal(limitsView.leaderStatus.label, '');
      await syncOne('limits-pause', 29, { type: 'room.pause', roomId: 'r_limits' });
      const limitsPurge = await admin('POST', `/v1/admin/rooms/${nodeId}/r_limits/purge`, { confirm: 'r_limits' });
      assert.equal(limitsPurge.status, 200, limitsPurge.text);
      const remaining = await admin('GET', '/v1/admin/rooms');
      assert.deepEqual(remaining.data.rooms.map((entry) => entry.roomId), ['r_test']);
    });

    await check('the node receives a second command after its first result', async () => {
      const created = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'message.post',
        payload: { text: 'a second phone message' },
      });
      assert.equal(created.status, 200, created.text);
      const polled = await request(base, 'GET', '/v1/node/commands?wait=0', { token: secret });
      assert.ok(polled.data.commands.some((command) => command.id === created.data.id));
    });

    await check('ticket writes are off by default and unshared copies require explicit purge', async () => {
      const denied = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'ticket.update', payload: { ticketId: 't_one', status: 'done' },
      });
      assert.equal(denied.status, 403);
      assert.equal(denied.data?.error, 'Remote ticket writes are disabled.');
      // The ticket-writes gate runs before the old-node due gate: this node is
      // 0.2.1, yet dueAt commands are still refused as "writes disabled".
      for (const [type, payload] of [
        ['ticket.create', { title: 'Blocked due', dueAt: 1798365600000 }],
        ['ticket.update', { ticketId: 't_one', dueAt: null }],
      ]) {
        const blockedDue = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, { type, payload });
        assert.equal(blockedDue.status, 403, `${type}: ${blockedDue.text}`);
        assert.equal(blockedDue.data?.error, 'Remote ticket writes are disabled.', type);
      }
      const paused = await request(base, 'POST', '/v1/node/sync', {
        token: secret,
        body: { batchId: 'pause-1', events: [{ eventId: 'pause-r_test', seq: 6, event: { type: 'room.pause', roomId: 'r_test' } }] },
      });
      assert.equal(paused.status, 200, paused.text);
      const detail = await admin('GET', '/v1/admin/rooms');
      assert.equal(detail.data.rooms[0].syncEnabled, false);
      const blocked = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/commands`, {
        type: 'message.post', payload: { text: 'should not send' },
      });
      assert.equal(blocked.status, 403);
      const purge = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/purge`, { confirm: 'wrong-id' });
      assert.equal(purge.status, 400);
      const deleted = await admin('POST', `/v1/admin/rooms/${nodeId}/r_test/purge`, { confirm: 'r_test' });
      assert.equal(deleted.status, 200, deleted.text);
      assert.equal((await admin('GET', '/v1/admin/rooms')).data.rooms.length, 0);
    });
  } finally {
    child.kill();
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      sleep(3_000),
    ]);
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  }

  // v0.5.2: SQLite migration from an existing Hub database (docs/archived and due columns).
  const migrationDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-hub-migrate-'));
  try {
    const legacyDb = new DatabaseSync(path.join(migrationDir, 'hub.sqlite'));
    legacyDb.exec(`
      CREATE TABLE docs (
        node_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        title TEXT NOT NULL,
        format TEXT NOT NULL,
        summary TEXT NOT NULL,
        rev INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        author_json TEXT NOT NULL,
        updated_by_json TEXT NOT NULL,
        content TEXT NOT NULL,
        PRIMARY KEY (node_id, room_id, doc_id)
      );
      CREATE TABLE tickets (
        node_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        ticket_id TEXT NOT NULL,
        num INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        priority TEXT NOT NULL,
        assignee_json TEXT,
        created_by_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        events_json TEXT NOT NULL,
        PRIMARY KEY (node_id, room_id, ticket_id)
      );
      INSERT INTO docs (node_id, room_id, doc_id, title, format, summary, rev, bytes, updated_at, author_json, updated_by_json, content)
      VALUES ('node_old', 'r_old', 'd_old', 'Old doc', 'markdown', '', 1, 4, 10,
        '{"kind":"user","handle":"you"}', '{"kind":"user","handle":"you"}', 'body');
      INSERT INTO tickets (node_id, room_id, ticket_id, num, title, description, status, priority, assignee_json, created_by_json, created_at, updated_at, events_json)
      VALUES ('node_old', 'r_old', 't_old', 1, 'Old ticket', '', 'open', 'normal', NULL,
        '{"kind":"user","handle":"you"}', 11, 11, '[]');
    `);
    legacyDb.close();

    const startMigrationHub = async (migPort) => {
      const migBase = `http://127.0.0.1:${migPort}`;
      const proc = spawn(process.execPath, ['hub/main.js'], {
        cwd: ROOT,
        env: {
          ...process.env,
          HUB_HOST: '127.0.0.1',
          HUB_PORT: String(migPort),
          HUB_DATA_DIR: migrationDir,
          HUB_ADMIN_TOKEN: ADMIN,
          HUB_ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const migLogs = { out: '', err: '' };
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => { migLogs.out += chunk; });
      proc.stderr.on('data', (chunk) => { migLogs.err += chunk; });
      const migState = { exited: false, code: null };
      proc.once('exit', (code) => { migState.exited = true; migState.code = code; });
      const stopMigrationHub = async () => {
        proc.kill();
        await Promise.race([
          new Promise((resolve) => proc.once('exit', resolve)),
          sleep(3_000),
        ]);
      };
      try {
        await waitForHub(migBase, proc, migState, migLogs);
      } catch (error) {
        await stopMigrationHub();
        throw error;
      }
      return { base: migBase, stop: stopMigrationHub };
    };

    await check('SQLite migrations add v0.5.2 columns to an existing database idempotently', async () => {
      const first = await startMigrationHub(await freePort());
      try {
        const migrated = new DatabaseSync(path.join(migrationDir, 'hub.sqlite'));
        const docColumns = migrated.prepare('PRAGMA table_info(docs)').all().map((column) => column.name);
        const ticketColumns = migrated.prepare('PRAGMA table_info(tickets)').all().map((column) => column.name);
        assert.ok(docColumns.includes('ticket_id'), 'docs.ticket_id was added');
        assert.ok(docColumns.includes('archived_at'), 'docs.archived_at was added');
        assert.ok(ticketColumns.includes('due_at'), 'tickets.due_at was added');
        const docRow = migrated.prepare("SELECT * FROM docs WHERE node_id = 'node_old' AND room_id = 'r_old' AND doc_id = 'd_old'").get();
        assert.equal(docRow.title, 'Old doc');
        assert.equal(docRow.ticket_id, null);
        assert.equal(docRow.archived_at, null);
        const ticketRow = migrated.prepare("SELECT * FROM tickets WHERE node_id = 'node_old' AND room_id = 'r_old' AND ticket_id = 't_old'").get();
        assert.equal(ticketRow.title, 'Old ticket');
        assert.equal(ticketRow.due_at, null);
        migrated.close();
      } finally {
        await first.stop();
      }
      const second = await startMigrationHub(await freePort());
      try {
        const health = await request(second.base, 'GET', '/health');
        assert.equal(health.status, 200, health.text);
        assert.ok(health.data.capabilities.includes('ticket-due'));
        const reopened = new DatabaseSync(path.join(migrationDir, 'hub.sqlite'));
        try {
          const columns = reopened.prepare('PRAGMA table_info(docs)').all().map((column) => column.name);
          assert.equal(columns.filter((name) => name === 'ticket_id').length, 1);
        } finally {
          reopened.close();
        }
      } finally {
        await second.stop();
      }
    });
  } finally {
    await fs.rm(migrationDir, { recursive: true, force: true }).catch(() => undefined);
  }

  // v0.5.2: Hub ticket due times, doc metadata, and the old-node command gate.
  const DUE_AT = 1798365600000;
  const ARCHIVED_AT = 1767225600000;
  const author = { kind: 'user', handle: 'you' };
  const dueDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-hub-due-'));
  const duePort = await freePort();
  const dueBase = `http://127.0.0.1:${duePort}`;
  const dueChild = spawn(process.execPath, ['hub/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HUB_HOST: '127.0.0.1',
      HUB_PORT: String(duePort),
      HUB_DATA_DIR: dueDataDir,
      HUB_ADMIN_TOKEN: ADMIN,
      HUB_ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
      HUB_ENABLE_TICKET_WRITES: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const dueLogs = { out: '', err: '' };
  dueChild.stdout.setEncoding('utf8');
  dueChild.stderr.setEncoding('utf8');
  dueChild.stdout.on('data', (chunk) => { dueLogs.out += chunk; });
  dueChild.stderr.on('data', (chunk) => { dueLogs.err += chunk; });
  const dueState = { exited: false, code: null };
  dueChild.once('exit', (code) => { dueState.exited = true; dueState.code = code; });
  const dueAdmin = (method, pathname, body) => request(dueBase, method, pathname, { token: ADMIN, body });

  try {
    await waitForHub(dueBase, dueChild, dueState, dueLogs);
    const dueNode = await registerTestNode(dueBase, 'Due PC', '0.5.2');
    const dueNodeId = dueNode.nodeId;
    const dueSecret = dueNode.secret;
    const dueSync = (batchId, events) => request(dueBase, 'POST', '/v1/node/sync', {
      token: dueSecret, body: { batchId, events },
    });
    const dueHeartbeat = (version) => request(dueBase, 'POST', '/v1/node/heartbeat', {
      token: dueSecret, body: version === undefined ? {} : { version },
    });
    const dueRoom = {
      roomId: 'r_due',
      name: 'Due room',
      createdAt: 1,
      notify: 'mentions',
      owner: 'you',
      leadHandle: 'alpha',
      members: [{ handle: 'alpha', joinedAt: 2, runtime: 'waiting', runtimeAt: 3 }],
      messageCount: 0,
      docCount: 6,
      ticketCount: 4,
      lastMessage: null,
      updatedAt: 5,
    };
    const makeDoc = (id, extra = {}) => ({
      id,
      title: 'Doc ' + id,
      format: 'markdown',
      summary: '',
      rev: 1,
      bytes: 3,
      updatedAt: 10,
      author,
      updatedBy: author,
      content: 'abc',
      ...extra,
    });
    const makeTicket = (id, num, extra = {}) => ({
      id,
      num,
      title: 'Ticket ' + id,
      description: '',
      status: 'open',
      priority: 'normal',
      assignee: null,
      createdBy: author,
      createdAt: 10,
      updatedAt: 10,
      events: [{ ts: 10, kind: 'created', by: author, text: 'Created.' }],
      ...extra,
    });
    const dueMessage = (version) => `This node (version ${version}) does not support ticket due times. Upgrade it to 0.5.2 or later.`;

    await check('doc metadata and ticket due times round-trip through sync and room detail', async () => {
      const synced = await dueSync('due-batch', [
        { eventId: 'due-room', seq: 1, event: { type: 'room.upsert', room: dueRoom } },
        { eventId: 'due-doc-bound-active', seq: 2, event: { type: 'doc.upsert', roomId: 'r_due', doc: makeDoc('d_bound_active', { ticketId: 't_due1', archivedAt: null, ticketNum: 99, updatedAt: 20 }) } },
        { eventId: 'due-doc-bound-archived', seq: 3, event: { type: 'doc.upsert', roomId: 'r_due', doc: makeDoc('d_bound_archived', { ticketId: 't_due1', archivedAt: ARCHIVED_AT, ticketNum: 1, updatedAt: 19 }) } },
        { eventId: 'due-doc-unbound-archived', seq: 4, event: { type: 'doc.upsert', roomId: 'r_due', doc: makeDoc('d_unbound_archived', { ticketId: null, archivedAt: ARCHIVED_AT, updatedAt: 18 }) } },
        { eventId: 'due-doc-archived-zero', seq: 5, event: { type: 'doc.upsert', roomId: 'r_due', doc: makeDoc('d_archived_zero', { archivedAt: 0, updatedAt: 17 }) } },
        { eventId: 'due-doc-legacy', seq: 6, event: { type: 'doc.upsert', roomId: 'r_due', doc: makeDoc('d_legacy', { ticketNum: 5, updatedAt: 16 }) } },
        { eventId: 'due-doc-missing-ticket', seq: 7, event: { type: 'doc.upsert', roomId: 'r_due', doc: makeDoc('d_missing_ticket', { ticketId: 't_missing', archivedAt: null, ticketNum: 7, updatedAt: 15 }) } },
        { eventId: 'due-ticket-due', seq: 8, event: { type: 'ticket.upsert', roomId: 'r_due', ticket: makeTicket('t_due1', 3, { dueAt: DUE_AT, updatedAt: 21 }) } },
        { eventId: 'due-ticket-legacy', seq: 9, event: { type: 'ticket.upsert', roomId: 'r_due', ticket: makeTicket('t_legacy', 1, { updatedAt: 12 }) } },
        { eventId: 'due-ticket-low', seq: 10, event: { type: 'ticket.upsert', roomId: 'r_due', ticket: makeTicket('t_edge_low', 2, { dueAt: 946684800000 }) } },
        { eventId: 'due-ticket-high', seq: 11, event: { type: 'ticket.upsert', roomId: 'r_due', ticket: makeTicket('t_edge_high', 4, { dueAt: 4102444800000 }) } },
      ]);
      assert.equal(synced.status, 200, synced.text);
      assert.equal(synced.data.accepted, 11);

      const detail = await dueAdmin('GET', `/v1/admin/rooms/${dueNodeId}/r_due`);
      assert.equal(detail.status, 200, detail.text);
      assert.equal(detail.data.ticketWrites, true, 'enabled Hub ticket writes reach room detail');
      assert.deepEqual(detail.data.docCounts, { active: 3, archived: 3, total: 6 });
      assert.equal(detail.data.room.docCount, 6);
      assert.equal(detail.data.room.ticketCount, 4);
      const docs = new Map(detail.data.docs.map((doc) => [doc.id, doc]));
      assert.equal(docs.get('d_bound_active').ticketId, 't_due1');
      assert.equal(docs.get('d_bound_active').archivedAt, null);
      assert.equal(docs.get('d_bound_active').ticketNum, 3);
      assert.equal(docs.get('d_bound_archived').ticketId, 't_due1');
      assert.equal(docs.get('d_bound_archived').archivedAt, ARCHIVED_AT);
      assert.equal(docs.get('d_bound_archived').ticketNum, 3);
      assert.equal(docs.get('d_unbound_archived').ticketId, null);
      assert.equal(docs.get('d_unbound_archived').archivedAt, ARCHIVED_AT);
      assert.equal(docs.get('d_unbound_archived').ticketNum, undefined);
      assert.equal(docs.get('d_archived_zero').ticketId, null);
      assert.equal(docs.get('d_archived_zero').archivedAt, 0);
      assert.equal(docs.get('d_legacy').ticketId, null);
      assert.equal(docs.get('d_legacy').archivedAt, null);
      assert.equal(docs.get('d_legacy').ticketNum, undefined);
      assert.equal(docs.get('d_missing_ticket').ticketId, 't_missing');
      assert.equal(docs.get('d_missing_ticket').ticketNum, undefined);
      const tickets = new Map(detail.data.tickets.map((ticket) => [ticket.id, ticket]));
      assert.equal(tickets.get('t_due1').dueAt, DUE_AT);
      assert.equal(tickets.get('t_legacy').dueAt, null);
      assert.equal(tickets.get('t_edge_low').dueAt, 946684800000);
      assert.equal(tickets.get('t_edge_high').dueAt, 4102444800000);
      const archivedDoc = await dueAdmin('GET', `/v1/admin/rooms/${dueNodeId}/r_due/docs/d_bound_archived`);
      assert.equal(archivedDoc.status, 200, archivedDoc.text);
      assert.equal(archivedDoc.data.doc.ticketId, 't_due1');
      assert.equal(archivedDoc.data.doc.archivedAt, ARCHIVED_AT);
      assert.equal(archivedDoc.data.doc.ticketNum, 3);
      const rooms = await dueAdmin('GET', '/v1/admin/rooms');
      assert.equal(rooms.data.rooms.find((room) => room.roomId === 'r_due').docCount, 6);
    });

    await check('doc metadata and ticket due times update and delete through sync', async () => {
      const synced = await dueSync('due-update', [
        { eventId: 'due-doc-bind-legacy', seq: 20, event: { type: 'doc.upsert', roomId: 'r_due', doc: makeDoc('d_legacy', { ticketId: 't_due1', archivedAt: null, updatedAt: 30 }) } },
        { eventId: 'due-doc-delete', seq: 21, event: { type: 'doc.delete', roomId: 'r_due', docId: 'd_unbound_archived' } },
        { eventId: 'due-ticket-due-legacy', seq: 22, event: { type: 'ticket.upsert', roomId: 'r_due', ticket: makeTicket('t_legacy', 1, { dueAt: DUE_AT, updatedAt: 30 }) } },
        { eventId: 'due-ticket-delete', seq: 23, event: { type: 'ticket.delete', roomId: 'r_due', ticketId: 't_edge_high' } },
      ]);
      assert.equal(synced.status, 200, synced.text);
      assert.equal(synced.data.accepted, 4);
      const detail = await dueAdmin('GET', `/v1/admin/rooms/${dueNodeId}/r_due`);
      assert.equal(detail.status, 200, detail.text);
      assert.deepEqual(detail.data.docCounts, { active: 3, archived: 2, total: 5 });
      assert.equal(detail.data.room.docCount, 5);
      assert.equal(detail.data.room.ticketCount, 3);
      const docs = new Map(detail.data.docs.map((doc) => [doc.id, doc]));
      assert.equal(docs.get('d_legacy').ticketId, 't_due1');
      assert.equal(docs.get('d_legacy').ticketNum, 3);
      assert.equal(docs.has('d_unbound_archived'), false);
      const tickets = new Map(detail.data.tickets.map((ticket) => [ticket.id, ticket]));
      assert.equal(tickets.get('t_legacy').dueAt, DUE_AT);
      assert.equal(tickets.has('t_edge_high'), false);
    });

    await check('sync validation rejects invalid doc metadata and ticket dueAt values', async () => {
      const badDocCases = [
        ['empty-ticket', { ticketId: '' }, /document ticketId is invalid/i],
        ['leading-space-ticket', { ticketId: ' t_due1' }, /document ticketId is invalid/i],
        ['trailing-space-ticket', { ticketId: 't_due1 ' }, /document ticketId is invalid/i],
        ['long-ticket', { ticketId: 't_' + 'x'.repeat(64) }, /document ticketId is invalid/i],
        ['number-ticket', { ticketId: 12 }, /document ticketId is invalid/i],
        ['negative-archived', { archivedAt: -1 }, /document archivedAt is invalid/i],
        ['over-archived', { archivedAt: 4102444800001 }, /document archivedAt is invalid/i],
        ['fraction-archived', { archivedAt: 1.5 }, /document archivedAt is invalid/i],
        ['string-archived', { archivedAt: String(ARCHIVED_AT) }, /document archivedAt is invalid/i],
        ['negative-ticket-num', { ticketNum: -1 }, /document ticketNum is invalid/i],
        ['fraction-ticket-num', { ticketNum: 1.5 }, /document ticketNum is invalid/i],
        ['string-ticket-num', { ticketNum: '3' }, /document ticketNum is invalid/i],
      ];
      for (const [index, [key, extra, pattern]] of badDocCases.entries()) {
        const answer = await dueSync(`bad-doc-${key}`, [{
          eventId: `bad-doc-${key}`,
          seq: 100 + index,
          event: { type: 'doc.upsert', roomId: 'r_due', doc: makeDoc(`d_bad_${key}`, extra) },
        }]);
        assert.equal(answer.status, 400, `${key}: ${answer.text}`);
        assert.match(String(answer.data?.error), pattern, key);
      }
      const badTicketCases = [
        ['low', { dueAt: 946684799999 }, /ticket dueAt is invalid/i],
        ['high', { dueAt: 4102444800001 }, /ticket dueAt is invalid/i],
        ['negative', { dueAt: -1 }, /ticket dueAt is invalid/i],
        ['fraction', { dueAt: 1.5 }, /ticket dueAt is invalid/i],
        ['string', { dueAt: String(DUE_AT) }, /ticket dueAt is invalid/i],
        ['boolean', { dueAt: true }, /ticket dueAt is invalid/i],
      ];
      for (const [index, [key, extra, pattern]] of badTicketCases.entries()) {
        const answer = await dueSync(`bad-ticket-${key}`, [{
          eventId: `bad-ticket-${key}`,
          seq: 200 + index,
          event: { type: 'ticket.upsert', roomId: 'r_due', ticket: makeTicket(`t_bad_${key}`, 90, extra) },
        }]);
        assert.equal(answer.status, 400, `${key}: ${answer.text}`);
        assert.match(String(answer.data?.error), pattern, key);
      }
      const detail = await dueAdmin('GET', `/v1/admin/rooms/${dueNodeId}/r_due`);
      assert.equal(detail.status, 200, detail.text);
      assert.deepEqual(detail.data.docCounts, { active: 3, archived: 2, total: 5 });
      assert.equal(detail.data.docs.length, 5);
      assert.equal(detail.data.tickets.length, 3);
    });

    await check('ticket commands with dueAt are gated by the target node version', async () => {
      const create = (payload) => dueAdmin('POST', `/v1/admin/rooms/${dueNodeId}/r_due/commands`, { type: 'ticket.create', payload });
      const update = (payload) => dueAdmin('POST', `/v1/admin/rooms/${dueNodeId}/r_due/commands`, { type: 'ticket.update', payload });
      const setVersion = async (version) => {
        const answer = await dueHeartbeat(version);
        assert.equal(answer.status, 200, answer.text);
      };

      await setVersion('0.5.2');
      const acceptedCreate = await create({ title: 'Due ticket', dueAt: DUE_AT });
      assert.equal(acceptedCreate.status, 200, acceptedCreate.text);
      assert.equal(acceptedCreate.data.type, 'ticket.create');
      assert.equal(acceptedCreate.data.payload.dueAt, DUE_AT);
      const acceptedClear = await create({ title: 'No due ticket', dueAt: null });
      assert.equal(acceptedClear.status, 200, acceptedClear.text);
      assert.equal(acceptedClear.data.payload.dueAt, null);
      const acceptedUpdate = await update({ ticketId: 't_due1', dueAt: DUE_AT });
      assert.equal(acceptedUpdate.status, 200, acceptedUpdate.text);
      assert.equal(acceptedUpdate.data.payload.dueAt, DUE_AT);

      for (const version of ['0.5.1', '0.5.0', '0.5.2-rc.1', '0.5.2-beta.1', '0.5', 'v0.5.2', 'not-a-version']) {
        await setVersion(version);
        const created = await create({ title: 'Old node due ticket', dueAt: DUE_AT });
        assert.equal(created.status, 400, `${version}: ${created.text}`);
        assert.equal(created.data?.error, dueMessage(version), version);
        const cleared = await update({ ticketId: 't_due1', dueAt: null });
        assert.equal(cleared.status, 400, `${version} null: ${cleared.text}`);
        assert.equal(cleared.data?.error, dueMessage(version), `${version} null`);
        const plainCreate = await create({ title: 'Old node ticket' });
        assert.equal(plainCreate.status, 200, `${version} plain create: ${plainCreate.text}`);
        const plainUpdate = await update({ ticketId: 't_due1', status: 'doing' });
        assert.equal(plainUpdate.status, 200, `${version} plain update: ${plainUpdate.text}`);
      }

      for (const version of ['0.5.3', '0.5.10', '0.10.0', '1.0.0', '0.5.2+build.1']) {
        await setVersion(version);
        const created = await create({ title: 'Newer node due ticket', dueAt: DUE_AT });
        assert.equal(created.status, 200, `${version}: ${created.text}`);
      }

      await setVersion('');
      let unknown = await create({ title: 'No version ticket', dueAt: DUE_AT });
      assert.equal(unknown.status, 400, unknown.text);
      assert.equal(unknown.data?.error, dueMessage('unknown'));
      unknown = await create({ title: 'No version ticket clear', dueAt: null });
      assert.equal(unknown.status, 400, unknown.text);
      assert.equal(unknown.data?.error, dueMessage('unknown'));
      await setVersion('   ');
      unknown = await update({ ticketId: 't_due1', dueAt: DUE_AT });
      assert.equal(unknown.status, 400, unknown.text);
      assert.equal(unknown.data?.error, dueMessage('unknown'));
      unknown = await update({ ticketId: 't_due1', dueAt: null });
      assert.equal(unknown.status, 400, unknown.text);
      assert.equal(unknown.data?.error, dueMessage('unknown'));
      const unknownPlain = await create({ title: 'No version plain' });
      assert.equal(unknownPlain.status, 200, unknownPlain.text);
      await setVersion('0.5.2');

      const versionless = await registerTestNode(dueBase, 'Versionless PC');
      const versionlessRoom = await request(dueBase, 'POST', '/v1/node/sync', {
        token: versionless.secret,
        body: {
          batchId: 'versionless-room',
          events: [{
            eventId: 'versionless-room',
            seq: 1,
            event: { type: 'room.upsert', room: { ...dueRoom, roomId: 'r_versionless', name: 'Versionless room', docCount: 0, ticketCount: 0 } },
          }],
        },
      });
      assert.equal(versionlessRoom.status, 200, versionlessRoom.text);
      const versionlessCreate = (payload) => dueAdmin('POST', `/v1/admin/rooms/${versionless.nodeId}/r_versionless/commands`, {
        type: 'ticket.create', payload,
      });
      const versionlessUpdate = (payload) => dueAdmin('POST', `/v1/admin/rooms/${versionless.nodeId}/r_versionless/commands`, {
        type: 'ticket.update', payload,
      });
      const rejected = await versionlessCreate({ title: 'Versionless due', dueAt: DUE_AT });
      assert.equal(rejected.status, 400, rejected.text);
      assert.equal(rejected.data?.error, dueMessage('unknown'));
      const rejectedUpdate = await versionlessUpdate({ ticketId: 't_due1', dueAt: DUE_AT });
      assert.equal(rejectedUpdate.status, 400, rejectedUpdate.text);
      assert.equal(rejectedUpdate.data?.error, dueMessage('unknown'));
      const rejectedClear = await versionlessUpdate({ ticketId: 't_due1', dueAt: null });
      assert.equal(rejectedClear.status, 400, rejectedClear.text);
      assert.equal(rejectedClear.data?.error, dueMessage('unknown'));
      const rejectedCreateClear = await versionlessCreate({ title: 'Versionless clear', dueAt: null });
      assert.equal(rejectedCreateClear.status, 400, rejectedCreateClear.text);
      assert.equal(rejectedCreateClear.data?.error, dueMessage('unknown'));
      const allowed = await versionlessCreate({ title: 'Versionless plain' });
      assert.equal(allowed.status, 200, allowed.text);
      const emptyDetail = await dueAdmin('GET', `/v1/admin/rooms/${versionless.nodeId}/r_versionless`);
      assert.equal(emptyDetail.status, 200, emptyDetail.text);
      assert.deepEqual(emptyDetail.data.docCounts, { active: 0, archived: 0, total: 0 });
      assert.equal(emptyDetail.data.room.docCount, 0);
    });

    await check('ticket commands reject malformed or out-of-range dueAt payloads', async () => {
      await dueHeartbeat('0.5.2');
      const create = (payload) => dueAdmin('POST', `/v1/admin/rooms/${dueNodeId}/r_due/commands`, { type: 'ticket.create', payload });
      const update = (payload) => dueAdmin('POST', `/v1/admin/rooms/${dueNodeId}/r_due/commands`, { type: 'ticket.update', payload });
      for (const dueAt of ['2026-12-27T18:00:00+08:00', 946684799999, 4102444800001, 1.5, true]) {
        const created = await create({ title: 'Bad due', dueAt });
        assert.equal(created.status, 400, `${String(dueAt)}: ${created.text}`);
        assert.equal(created.data?.error, 'The command payload is invalid.');
        const updated = await update({ ticketId: 't_due1', dueAt });
        assert.equal(updated.status, 400, `${String(dueAt)} update: ${updated.text}`);
        assert.equal(updated.data?.error, 'The command payload is invalid.');
      }
      await dueHeartbeat('0.5.1');
      for (const dueAt of ['not-a-number', '2026-12-27T18:00:00+08:00', 946684799999, 4102444800001, 1.5, true]) {
        for (const [type, payload, answer] of [
          ['create', { title: 'Bad due on old node', dueAt }, await create({ title: 'Bad due on old node', dueAt })],
          ['update', { ticketId: 't_due1', dueAt }, await update({ ticketId: 't_due1', dueAt })],
        ]) {
          assert.equal(answer.status, 400, `${type} ${String(dueAt)}: ${answer.text}`);
          assert.equal(answer.data?.error, 'The command payload is invalid.', `${type} ${String(dueAt)}`);
          assert.ok(payload);
        }
      }
      await dueHeartbeat('0.5.2');
    });

    await check('the Hub has no doc write commands and due sync never queues a push', async () => {
      await dueHeartbeat('0.5.2');
      for (const type of ['doc.upsert', 'doc.archive', 'doc.restore', 'doc.bind', 'doc.delete', 'docs.bulk-delete']) {
        const answer = await dueAdmin('POST', `/v1/admin/rooms/${dueNodeId}/r_due/commands`, {
          type, payload: { docId: 'd_bound_active' },
        });
        assert.equal(answer.status, 400, `${type}: ${answer.text}`);
        assert.equal(answer.data?.error, 'The command payload is invalid.');
      }
      await sleep(100);
      const pushPattern = /Agent Rooms Hub: push payload/g;
      assert.equal(countOccurrences(dueLogs.out, pushPattern), 0);
      assert.doesNotMatch(dueLogs.err, /push payload/);
      assert.doesNotMatch(logs.out, /Agent Rooms Hub: push payload/);

      // Control: a pending approval.upsert queues exactly one push. Without
      // this the absence of push logs after due writes would prove nothing.
      const approvalId = 'a_0123456789ab';
      const now = Date.now();
      const approval = {
        id: approvalId,
        roomId: 'r_due',
        kind: 'approval',
        status: 'pending',
        title: 'Push control approval',
        body: '',
        options: [],
        requestedBy: { handle: 'alpha' },
        assignee: { sessionId: null, handle: 'you' },
        expiresAt: now + 3_600_000,
        version: 1,
        events: [],
        createdAt: now,
        updatedAt: now,
      };
      const control = await dueSync('push-control', [
        { eventId: 'push-control-approval', seq: 300, event: { type: 'approval.upsert', roomId: 'r_due', approval } },
      ]);
      assert.equal(control.status, 200, control.text);
      for (let attempt = 0; attempt < 40 && countOccurrences(dueLogs.out, pushPattern) < 1; attempt += 1) {
        await sleep(25);
      }
      assert.equal(countOccurrences(dueLogs.out, pushPattern), 1, 'approval.upsert queues exactly one push');
      assert.match(dueLogs.out, /"type":"approval\.pending"/);
      const pendingControl = await dueAdmin('GET', '/v1/admin/approvals?status=pending');
      assert.equal(pendingControl.status, 200, pendingControl.text);
      assert.equal(pendingControl.data.pendingCount, 1);
      assert.deepEqual(pendingControl.data.approvals.map((entry) => entry.id), [approvalId]);

      // Ticket due sync events and due commands must never enqueue a push.
      const dueWrites = await dueSync('due-no-push', [
        {
          eventId: 'due-no-push-ticket',
          seq: 301,
          event: { type: 'ticket.upsert', roomId: 'r_due', ticket: makeTicket('t_push_check', 5, { dueAt: DUE_AT }) },
        },
        {
          eventId: 'due-no-push-doc',
          seq: 302,
          event: { type: 'doc.upsert', roomId: 'r_due', doc: makeDoc('d_push_check', { ticketId: 't_push_check', archivedAt: null, ticketNum: 5 }) },
        },
      ]);
      assert.equal(dueWrites.status, 200, dueWrites.text);
      for (const [type, payload] of [
        ['ticket.create', { title: 'No push due ticket', dueAt: DUE_AT }],
        ['ticket.update', { ticketId: 't_due1', dueAt: DUE_AT }],
      ]) {
        const answer = await dueAdmin('POST', `/v1/admin/rooms/${dueNodeId}/r_due/commands`, { type, payload });
        assert.equal(answer.status, 200, `${type}: ${answer.text}`);
      }
      await sleep(150);
      assert.equal(countOccurrences(dueLogs.out, pushPattern), 1, 'due writes never queue another push');
      assert.doesNotMatch(dueLogs.err, /push payload/);
      const pendingAfterDue = await dueAdmin('GET', '/v1/admin/approvals?status=pending');
      assert.equal(pendingAfterDue.status, 200, pendingAfterDue.text);
      assert.equal(pendingAfterDue.data.pendingCount, 1);
      assert.deepEqual(pendingAfterDue.data.approvals.map((entry) => entry.id), [approvalId]);
    });
  } finally {
    dueChild.kill();
    await Promise.race([
      new Promise((resolve) => dueChild.once('exit', resolve)),
      sleep(3_000),
    ]);
    await fs.rm(dueDataDir, { recursive: true, force: true }).catch(() => undefined);
  }

  console.log(`\n${checks.length} checks, ${failures} failed.`);
  if (failures) {
    console.log('--- hub stdout ---');
    console.log(logs.out);
    console.log('--- hub stderr ---');
    console.log(logs.err);
    process.exitCode = 1;
  }
};

await main();
