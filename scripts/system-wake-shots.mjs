// Candidate screenshots for #20: a system decision event queued because the
// force pool is full, with the system-event queue chip in the panel and the
// force-full notice in the room flow, plus the same notice in the local Hub
// read-only room message view.
//
// Uses the real panel build, real service build, real Hub build, a local mock
// host callback, a local temp Hub instance/data dir and an isolated Chrome
// profile. No live service, live session, live Hub or live force pool is touched.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs, existsSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HARNESS = path.join(ROOT, 'scripts', 'shots-harness');
const SHOTS = path.join(ROOT, '.shots');
const DATA_ROOT = path.join(os.tmpdir(), 'opencode', 'ar-020-system-wake-shots');
const CHROME_PROFILE_PANEL = path.join(DATA_ROOT, 'chrome-panel');
const CHROME_PROFILE_HUB = path.join(DATA_ROOT, 'chrome-hub');
function findChrome() {
  const programFiles = process.env.ProgramFiles;
  const programFilesX86 = process.env['ProgramFiles(x86)'];
  const localAppData = process.env.LOCALAPPDATA;
  const candidates = [
    process.env.CHROME_PATH,
    programFiles ? path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    programFilesX86 ? path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}
const CHROME = findChrome();
if (!CHROME) {
  console.error('Chrome not found; set CHROME_PATH');
  process.exit(1);
}

const PANEL_SERVICE_PORT = 39291;
const HUB_SERVICE_PORT = 39293;
const HOST_PORT = 39292;
const HARNESS_PORT = 39299;
const HUB_PORT = 39287;
const PANEL_CDP_PORT = 39433;
const HUB_CDP_PORT = 39434;

const TOKEN = randomBytes(16).toString('hex');
const HUB_ADMIN_TOKEN = randomBytes(24).toString('hex');

const ROOM_ID = 'r_mxljep0w_381595';
const ROOM_NAME = 'agent-rooms';
const HR = 'ses_d96d6ddadffeZs7fOeJXbI4AzF';
const PRODUCT = 'ses_d91a49f61ffeoEml9d6amoykao';
const DEV = 'ses_d91a49f55ffePCLmYWqacMapBP';
const TICKET_TITLE = '确认 #20 系统决策事件队列';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (fn, timeoutMs, label) => {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}${last ? `; last=${String(last)}` : ''}`);
};

const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});

const stopChild = async (child) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    sleep(2_500).then(() => false),
  ]);
  if (!exited) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  }
  await sleep(200);
};

async function ensureFresh(dir) {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(path.join(dir, 'messages'), { recursive: true });
  await fs.mkdir(path.join(dir, 'leads'), { recursive: true });
  for (const id of [HR, PRODUCT, DEV]) {
    await fs.writeFile(path.join(dir, 'leads', `${id}.md`), '# Lead brief\n', 'utf8');
  }
}

function roomRecord(now, remote = false) {
  return {
    id: ROOM_ID,
    name: ROOM_NAME,
    createdAt: now - 86_400_000,
    createdBy: HR,
    leadSessionId: HR,
    notify: 'mentions',
    owner: 'hr',
    remote,
    members: [
      { sessionId: HR, handle: 'hr', joinedAt: now - 86_400_000, lastReadAt: now },
      { sessionId: PRODUCT, handle: 'product', joinedAt: now - 86_000_000, lastReadAt: now },
      { sessionId: DEV, handle: 'dev', joinedAt: now - 85_000_000, lastReadAt: now },
    ],
  };
}

const messageFile = (dir) => path.join(dir, 'messages', `${ROOM_ID}.jsonl`);
const readRoomMessages = async (dir) => {
  try {
    const raw = await fs.readFile(messageFile(dir), 'utf8');
    return raw.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
};

async function seedNodeData(dir, remote) {
  await ensureFresh(dir);
  const now = Date.now();
  const base = now - 180_000;
  const seed = {
    v: 1,
    id: 'm_syswake_seed',
    roomId: ROOM_ID,
    ts: base,
    author: { kind: 'user', handle: 'you' },
    text: '开始收口 #20：系统决策事件优先唤醒。',
    mentions: [],
    silent: false,
  };
  await fs.writeFile(path.join(dir, 'rooms.json'), JSON.stringify({ v: 1, rooms: [roomRecord(now, remote)] }, null, 2), 'utf8');
  await fs.writeFile(messageFile(dir), `${JSON.stringify(seed)}\n`, 'utf8');
  await fs.writeFile(path.join(dir, 'wake-state.json'), JSON.stringify({
    v: 1,
    budget: { windowStart: now, agent: 0, human: 0, force: 10 },
    cursors: { [ROOM_ID]: { lastId: seed.id, lastTs: seed.ts } },
    skipped: 0,
    pending: {},
    notices: {},
    events: {},
  }, null, 2), 'utf8');
  return { now, seed };
}

function startFakeHost() {
  const calls = [];
  const state = { status: new Map(), failSend: 0, stallSend: false, busyAfterMs: 120 };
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
      const reply = (body) => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };
      if (method === 'sessions.status') {
        reply({ result: { status: state.status.get(input?.sessionId) ?? 'idle' } });
        return;
      }
      if (method === 'sessions.send') {
        if (state.failSend > 0) {
          state.failSend -= 1;
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE', message: 'mock host: send failed' } }));
          return;
        }
        if (!state.stallSend) {
          const sessionId = input?.sessionId;
          setTimeout(() => { if (sessionId) state.status.set(sessionId, 'busy'); }, state.busyAfterMs);
        }
        reply({ result: { sent: true } });
        return;
      }
      reply({ result: method === 'panels.emit' ? { delivered: true } : { sent: true } });
    });
  });
  return { server, calls, state };
}

function startService({ port, dataDir }) {
  const child = spawn(process.execPath, ['service/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: TOKEN,
      OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${HOST_PORT}`,
      OPENCHAMBER_AGENT_ROOMS_DIR: dataDir,
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dataDir, 'leads'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const log = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { log.stdout += chunk; });
  child.stderr.on('data', (chunk) => { log.stderr += chunk; });
  return { child, log };
}

function startHub(dataDir) {
  const child = spawn(process.execPath, ['hub/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HUB_HOST: '127.0.0.1',
      HUB_PORT: String(HUB_PORT),
      HUB_DATA_DIR: dataDir,
      HUB_ADMIN_TOKEN,
      HUB_ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
      HUB_VAPID_SUBJECT: 'mailto:shots@example.invalid',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const log = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { log.stdout += chunk; });
  child.stderr.on('data', (chunk) => { log.stderr += chunk; });
  return { child, log };
}

const serviceFetch = async (port, method, pathname, body) => {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: response.status, text, json };
};

const hubAdmin = async (method, pathname, body) => {
  const response = await fetch(`http://127.0.0.1:${HUB_PORT}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${HUB_ADMIN_TOKEN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: response.status, text, json };
};

const waitPort = (url, timeoutMs, label) => waitFor(async () => {
  try {
    const response = await fetch(url);
    return response.ok || response.status < 500;
  } catch {
    return false;
  }
}, timeoutMs, label);

// --- CDP -------------------------------------------------------------------

let cdpId = 0;
function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const pending = new Map();
    socket.addEventListener('open', () => {
      resolve({
        socket,
        send(method, params = {}) {
          const id = ++cdpId;
          return new Promise((resolveCall, rejectCall) => {
            pending.set(id, { resolve: resolveCall, reject: rejectCall });
            socket.send(JSON.stringify({ id, method, params }));
          });
        },
      });
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${message.error.message} (${message.error.code})`));
      else waiter.resolve(message.result);
    });
    socket.addEventListener('error', reject);
  });
}

async function waitChrome(port) {
  return waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const pages = await response.json();
    const page = pages.find((entry) => entry.type === 'page');
    return page?.webSocketDebuggerUrl ?? null;
  }, 20_000, 'Chrome CDP');
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: 30_000,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

async function launchChrome(port, profile) {
  await fs.rm(profile, { recursive: true, force: true });
  const child = spawn(CHROME, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--window-size=1400,1000',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const wsUrl = await waitChrome(port);
  const cdp = await connectCdp(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return { child, cdp };
}

async function viewport(cdp, width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    screenWidth: width,
    screenHeight: height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(350);
}

async function shot(cdp, name) {
  const result = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: false,
  });
  const buffer = Buffer.from(result.data, 'base64');
  const file = path.join(SHOTS, name);
  await fs.writeFile(file, buffer);
  assert.equal(buffer.subarray(1, 4).toString('ascii'), 'PNG', `${name} is not a PNG`);
  return { file, bytes: buffer.length, width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

const panelExpression = (body) => `(() => {
  const frame = document.querySelector('#panel');
  const win = frame && frame.contentWindow;
  const doc = win && win.document;
  if (!doc) return { error: 'no panel iframe' };
  return (${body});
})()`;

async function waitPanel(cdp) {
  return waitFor(async () => {
    const value = await evaluate(cdp, panelExpression(`({
      ready: doc.readyState,
      count: doc.querySelector('#messages') ? doc.querySelector('#messages').children.length : 0,
      name: doc.querySelector('#room-name') ? doc.querySelector('#room-name').textContent : '',
      chip: doc.querySelector('.wake-chip') && !doc.querySelector('.wake-chip').classList.contains('hidden'),
      notice: [...doc.querySelectorAll('.msg.system.notice')].some((node) => node.textContent.includes('[系统优先唤醒排队]'))
    })`));
    return value && value.ready === 'complete' && value.count > 0 && value.name && value.chip && value.notice ? value : null;
  }, 30_000, 'panel render');
}

async function scrollPanelFeed(cdp) {
  return evaluate(cdp, panelExpression(`(() => {
    const feed = doc.querySelector('#messages');
    if (feed) feed.scrollTop = feed.scrollHeight;
    return true;
  })()`));
}

async function expandWakePanel(cdp) {
  return evaluate(cdp, panelExpression(`(() => {
    const chip = doc.querySelector('.wake-chip');
    if (!chip) return { error: 'no wake chip' };
    if (chip.getAttribute('aria-expanded') !== 'true') chip.click();
    return { expanded: chip.getAttribute('aria-expanded') === 'true' };
  })()`));
}

async function panelMetrics(cdp) {
  return evaluate(cdp, panelExpression(`(() => {
    const cleanRect = (r) => {
      const round = (value) => Math.round(value * 100) / 100;
      return {
        left: round(r.left), top: round(r.top), right: round(r.right), bottom: round(r.bottom),
        width: round(r.width), height: round(r.height),
      };
    };
    const visible = (node) => {
      if (!node) return false;
      const r = node.getBoundingClientRect();
      const style = win.getComputedStyle(node);
      return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const rect = (node) => node ? cleanRect(node.getBoundingClientRect()) : null;
    const inViewport = (r) => Boolean(r && r.left >= -0.5 && r.top >= -0.5
      && r.right <= win.innerWidth + 0.5 && r.bottom <= win.innerHeight + 0.5);
    const chip = doc.querySelector('.wake-chip');
    const banner = doc.querySelector('.wake-banner');
    const panel = doc.querySelector('.wake-panel');
    const eventChip = doc.querySelector('.wake-event-chip');
    const entry = doc.querySelector('.wake-entry');
    const wakeButton = doc.querySelector('.wake-panel .wake-banner .wake-now, .wake-panel .wake-now');
    const bannerButton = doc.querySelector('.wake-banner .wake-now');
    const notices = [...doc.querySelectorAll('.msg.system.notice')];
    const noticeNode = notices.find((node) => node.textContent.includes('[系统优先唤醒排队]')) || null;
    const feed = doc.querySelector('#messages');
    const fill = (node) => ({
      visible: visible(node),
      text: node ? node.textContent : '',
      rect: rect(node),
      inViewport: inViewport(rect(node)),
    });
    const chipRect = rect(eventChip);
    const noticeRect = rect(noticeNode);
    const bannerRect = rect(banner);
    return {
      viewport: {
        innerWidth: win.innerWidth,
        innerHeight: win.innerHeight,
        devicePixelRatio: win.devicePixelRatio,
        scrollWidth: doc.documentElement.scrollWidth,
        scrollHeight: doc.documentElement.scrollHeight,
      },
      overflowX: doc.documentElement.scrollWidth > win.innerWidth + 1,
      feed: feed ? {
        scrollTop: feed.scrollTop,
        scrollHeight: feed.scrollHeight,
        clientHeight: feed.clientHeight,
        rect: rect(feed),
      } : null,
      wakeChip: { ...fill(chip), title: chip ? chip.title : '', expanded: chip ? chip.getAttribute('aria-expanded') : null },
      wakeBanner: { ...fill(banner), buttonDisabled: bannerButton ? bannerButton.disabled : null },
      wakePanel: {
        visible: visible(panel),
        rect: rect(panel),
        entries: [...doc.querySelectorAll('.wake-entry')].map((node) => ({ text: node.textContent, rect: rect(node) })),
      },
      systemChip: { ...fill(eventChip), title: eventChip ? eventChip.title : '' },
      entry: entry ? { text: entry.textContent, rect: rect(entry) } : null,
      wakeButton: wakeButton ? {
        visible: visible(wakeButton),
        label: wakeButton.textContent,
        disabled: wakeButton.disabled,
        ariaLabel: wakeButton.getAttribute('aria-label'),
        title: wakeButton.title,
        rect: rect(wakeButton),
      } : null,
      notice: {
        visible: visible(noticeNode),
        text: noticeNode ? noticeNode.textContent : '',
        rect: noticeRect,
        inViewport: inViewport(noticeRect),
        count: notices.length,
        className: noticeNode ? noticeNode.className : null,
      },
      messages: [...doc.querySelectorAll('#messages > *')].map((node) => ({
        className: node.className,
        text: node.textContent.slice(0, 400),
      })),
    };
  })()`));
}

const wakeSummary = (wake) => wake ? {
  force: wake.force,
  human: wake.human,
  agent: wake.agent,
  resetAt: wake.resetAt,
  pending: (wake.pending ?? []).map((entry) => ({
    handle: entry.handle,
    count: entry.count,
    attempts: entry.attempts,
    failed: entry.failed,
    held: entry.held,
    system: entry.system,
    event: entry.event,
    eventId: entry.eventId,
  })),
} : null;

// --- Orchestration ---------------------------------------------------------

await fs.mkdir(SHOTS, { recursive: true });
await fs.rm(DATA_ROOT, { recursive: true, force: true });
await fs.mkdir(DATA_ROOT, { recursive: true });

const host = startFakeHost();
await listen(host.server, HOST_PORT);

let panelService = null;
let hubService = null;
let harness = null;
let hub = null;
let panelChrome = null;
let hubChrome = null;
const harnessLog = { stdout: '', stderr: '' };

try {
  // === Panel: system event pending because force is full, with its notice ===
  const panelData = path.join(DATA_ROOT, 'panel-forcefull');
  await seedNodeData(panelData, false);

  harness = spawn(process.execPath, ['server.mjs'], {
    cwd: HARNESS,
    env: {
      ...process.env,
      HARNESS_PORT: String(HARNESS_PORT),
      HARNESS_SERVICE_BASE: `http://127.0.0.1:${PANEL_SERVICE_PORT}`,
      OPENCHAMBER_SERVICE_TOKEN: TOKEN,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  harness.stdout.setEncoding('utf8');
  harness.stderr.setEncoding('utf8');
  harness.stdout.on('data', (chunk) => { harnessLog.stdout += chunk; });
  harness.stderr.on('data', (chunk) => { harnessLog.stderr += chunk; });
  await waitPort(`http://127.0.0.1:${HARNESS_PORT}/`, 15_000, 'panel harness');

  panelService = startService({ port: PANEL_SERVICE_PORT, dataDir: panelData });
  await waitPort(`http://127.0.0.1:${PANEL_SERVICE_PORT}/health`, 15_000, 'panel service health');

  const created = await serviceFetch(PANEL_SERVICE_PORT, 'POST', `/rooms/${ROOM_ID}/tickets`, {
    title: TICKET_TITLE,
    assignee: 'product',
  });
  assert.equal(created.status, 200, created.text);
  const ticket = created.json?.ticket;
  assert.ok(ticket?.id, created.text);
  const eventId = `ticket:${ticket.id}:v1:assigned`;
  assert.equal(created.json?.systemWakes?.[0]?.id, eventId);
  assert.equal(created.json?.systemWakes?.[0]?.target, 'product');
  assert.equal(created.json?.systemWakes?.[0]?.forceFull, true);
  assert.equal(created.json?.systemWakes?.[0]?.queued, true);

  const pendingState = await waitFor(async () => {
    const answer = await serviceFetch(PANEL_SERVICE_PORT, 'GET', '/state');
    if (answer.status !== 200) return null;
    const pending = answer.json?.wake?.pending ?? [];
    return pending.length === 1 && pending[0].system === true ? answer.json : null;
  }, 10_000, 'the queued system event in /state');
  assert.deepEqual(pendingState.wake.force, { used: 10, limit: 10 });
  assert.deepEqual(pendingState.wake.agent, { used: 0, limit: 100 });
  assert.deepEqual(pendingState.wake.human, { used: 0, limit: 10 });
  assert.equal(pendingState.wake.pending[0].handle, 'product');
  assert.equal(pendingState.wake.pending[0].event, 'Ticket 指派');
  assert.equal(pendingState.wake.pending[0].eventId, eventId);

  const noticeMessage = await waitFor(async () => (await readRoomMessages(panelData))
    .find((message) => message.notice === true && message.text.startsWith('[系统优先唤醒排队]')
      && message.text.includes(eventId)), 8_000, 'the force-full system-event notice');
  const retryClock = new Date(pendingState.wake.resetAt).toLocaleTimeString([], {
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  assert.ok(noticeMessage.text.includes('@product'), noticeMessage.text);
  assert.ok(noticeMessage.text.includes('Ticket 指派'), noticeMessage.text);
  assert.ok(
    noticeMessage.text.includes(`（事件 ${eventId}）待送达：force 池 10/10 已满，${retryClock} 自动重试；重置后点面板「Wake now」可继续发送。`),
    noticeMessage.text,
  );
  assert.ok(!noticeMessage.text.includes('） 待送达'), noticeMessage.text);
  assert.ok(noticeMessage.text.includes('自动重试'), noticeMessage.text);
  assert.ok(/\d{2}:\d{2}/.test(noticeMessage.text), noticeMessage.text);
  assert.ok(noticeMessage.text.includes('Wake now'), noticeMessage.text);
  assert.ok(!noticeMessage.text.includes('可立即发送') && !noticeMessage.text.includes('可立即唤醒'), noticeMessage.text);
  assert.ok(!noticeMessage.text.includes('房间头部'), noticeMessage.text);
  assert.equal(noticeMessage.notice, true);
  assert.equal(noticeMessage.silent, true);
  assert.deepEqual(noticeMessage.mentions, []);

  const unreadMark = await waitFor(() => host.calls.find((call) => (
    call.method === 'marks.set'
    && call.input?.target?.sessionId === PRODUCT
    && String(call.input?.mark?.text ?? '').startsWith('1 unread')
  )), 12_000, 'the unread mark for the system-event notice');
  assert.ok(unreadMark.input.mark.text.includes(ROOM_NAME), unreadMark.input.mark.text);
  assert.equal(
    host.calls.some((call) => call.method === 'sessions.send'),
    false,
    'a force-full system event must not reach sessions.send',
  );

  panelChrome = await launchChrome(PANEL_CDP_PORT, CHROME_PROFILE_PANEL);
  const panelCdp = panelChrome.cdp;
  await viewport(panelCdp, 1280, 900);
  await panelCdp.send('Page.navigate', {
    url: `http://127.0.0.1:${HARNESS_PORT}/?room=${encodeURIComponent(ROOM_ID)}`,
  });
  await sleep(500);
  await waitPanel(panelCdp);
  await sleep(400);
  const expanded = await expandWakePanel(panelCdp);
  assert.equal(expanded?.expanded, true, JSON.stringify(expanded));
  await waitFor(async () => evaluate(panelCdp, panelExpression(`(() => {
    const chip = doc.querySelector('.wake-event-chip');
    const panel = doc.querySelector('.wake-panel');
    const notice = [...doc.querySelectorAll('.msg.system.notice')]
      .find((node) => node.textContent.includes('[系统优先唤醒排队]'));
    if (!chip || !panel || !notice) return false;
    const style = win.getComputedStyle(panel);
    return !panel.classList.contains('hidden') && style.display !== 'none'
      && chip.getBoundingClientRect().width > 0 && notice.getBoundingClientRect().height > 0;
  })()`)), 8_000, 'the expanded system-event queue row');

  const panelEvidence = {
    generatedAt: new Date().toISOString(),
    flow: 'ticket created via HTTP assignee=product at force 10/10',
    eventId,
    ticketId: ticket.id,
    ticketVersion: ticket.version,
    noticeText: noticeMessage.text,
    retryAt: pendingState.wake.resetAt,
    retryClock,
    buttonDisabled: null,
    unreadMark: unreadMark.input.mark.text,
    state: wakeSummary(pendingState.wake),
    screenshots: {},
  };

  for (const [width, height] of [[1280, 900], [480, 900]]) {
    await viewport(panelCdp, width, height);
    await scrollPanelFeed(panelCdp);
    await sleep(450);
    const view = await panelMetrics(panelCdp);
    assert.equal(view.viewport.innerWidth, width, `panel innerWidth at ${width}`);
    assert.equal(view.viewport.innerHeight, height, `panel innerHeight at ${width}`);
    assert.equal(view.overflowX, false, `panel overflows horizontally at ${width}`);
    assert.equal(view.wakeChip.visible, true, `wake chip hidden at ${width}`);
    assert.ok(view.wakeChip.inViewport, `wake chip outside viewport at ${width}: ${JSON.stringify(view.wakeChip.rect)}`);
    assert.ok(view.wakeChip.text.includes('系统事件 1'), view.wakeChip.text);
    assert.ok(view.wakeChip.text.includes('1 queued'), view.wakeChip.text);
    assert.ok(view.wakeChip.text.includes('force 10/10'), view.wakeChip.text);
    assert.equal(view.wakeBanner.visible, true, `wake banner hidden at ${width}`);
    assert.ok(view.wakeBanner.inViewport, `wake banner outside viewport at ${width}`);
    assert.ok(view.wakeBanner.text.includes('force 10/10 池已满'), view.wakeBanner.text);
    assert.ok(view.wakeBanner.text.includes('重置后才能 Wake now'), view.wakeBanner.text);
    assert.ok(view.wakeBanner.text.includes('系统决策事件 1 条'), view.wakeBanner.text);
    assert.equal(view.wakeBanner.buttonDisabled, true, `banner Wake now must be disabled at force 10/10 (${width})`);
    assert.equal(view.wakePanel.visible, true, `wake panel hidden at ${width}`);
    assert.equal(view.wakePanel.entries.length, 1, `wake panel rows at ${width}`);
    assert.equal(view.systemChip.visible, true, `system event chip hidden at ${width}`);
    assert.ok(view.systemChip.inViewport, `system chip outside viewport at ${width}: ${JSON.stringify(view.systemChip.rect)}`);
    assert.equal(view.systemChip.text, '系统 · Ticket 指派', view.systemChip.text);
    assert.ok(view.systemChip.title.includes(`事件 ${eventId}`), view.systemChip.title);
    assert.equal(view.wakeButton?.disabled, true, `queue Wake now must be disabled at force 10/10 (${width})`);
    assert.equal(view.notice.visible, true, `force-full notice hidden at ${width}`);
    assert.equal(view.notice.inViewport, true, `force-full notice outside viewport at ${width}: ${JSON.stringify(view.notice.rect)}`);
    assert.equal(view.notice.count, 1, `notice count at ${width}`);
    assert.ok(view.notice.text.startsWith('[系统优先唤醒排队]'), view.notice.text);
    assert.ok(view.notice.text.includes('@product'), view.notice.text);
    assert.ok(view.notice.text.includes(eventId), view.notice.text);
    assert.ok(
      view.notice.text.includes(`待送达：force 池 10/10 已满，${retryClock} 自动重试；重置后点面板「Wake now」可继续发送。`),
      view.notice.text,
    );
    assert.ok(!view.notice.text.includes('） 待送达'), view.notice.text);
    assert.ok(view.notice.text.includes('Wake now'), view.notice.text);
    assert.ok(!view.notice.text.includes('可立即发送') && !view.notice.text.includes('可立即唤醒'), view.notice.text);
    assert.ok(!view.notice.text.includes('房间头部'), view.notice.text);
    panelEvidence.buttonDisabled = {
      banner: view.wakeBanner.buttonDisabled === true,
      queueRow: view.wakeButton?.disabled === true,
    };
    assert.equal(panelEvidence.buttonDisabled.banner, true, `banner button state at ${width}`);
    assert.equal(panelEvidence.buttonDisabled.queueRow, true, `queue row button state at ${width}`);

    const png = await shot(panelCdp, `system-wake-forcefull-${width}x900.png`);
    assert.deepEqual([png.width, png.height], [width, 900], `${width} PNG size`);
    panelEvidence.screenshots[`${width}x900`] = { png, metrics: view };
  }
  await fs.writeFile(
    path.join(SHOTS, 'system-wake-forcefull-evidence.json'),
    JSON.stringify(panelEvidence, null, 2),
    'utf8',
  );
  console.log(`panel screenshots written: ${Object.keys(panelEvidence.screenshots).join(', ')}`);

  await stopChild(panelChrome.child);
  panelChrome = null;
  await stopChild(panelService.child);
  panelService = null;
  await stopChild(harness);
  harness = null;

  // === Hub: the same system-event notice in the local read-only room view ===
  const nodeData = path.join(DATA_ROOT, 'hub-node');
  const hubData = path.join(DATA_ROOT, 'hub-data');
  await seedNodeData(nodeData, true);
  await fs.rm(hubData, { recursive: true, force: true });
  await fs.mkdir(hubData, { recursive: true });

  hub = startHub(hubData);
  await waitPort(`http://127.0.0.1:${HUB_PORT}/health`, 15_000, 'local Hub health');

  const registration = await hubAdmin('POST', '/v1/admin/registration-tokens', { ttlSeconds: 300 });
  assert.equal(registration.status, 200, registration.text);
  const registrationToken = registration.json?.token;
  assert.ok(registrationToken, registration.text);

  await fs.writeFile(path.join(nodeData, 'hub.json'), JSON.stringify({
    url: `http://127.0.0.1:${HUB_PORT}`,
    name: 'syswake-shots-node',
    registrationToken,
    allowPrivateHttp: true,
    shareRuntime: false,
    enableTicketWrites: false,
  }, null, 2), 'utf8');

  hubService = startService({ port: HUB_SERVICE_PORT, dataDir: nodeData });
  await waitPort(`http://127.0.0.1:${HUB_SERVICE_PORT}/health`, 15_000, 'hub node service health');

  const hubRoom = await waitFor(async () => {
    const answer = await hubAdmin('GET', '/v1/admin/rooms');
    return (answer.json?.rooms ?? []).find((entry) => entry.roomId === ROOM_ID) ?? null;
  }, 60_000, 'Hub room sync');
  const nodeId = hubRoom.nodeId;
  assert.ok(nodeId, JSON.stringify(hubRoom));

  const hubTicket = await serviceFetch(HUB_SERVICE_PORT, 'POST', `/rooms/${ROOM_ID}/tickets`, {
    title: TICKET_TITLE,
    assignee: 'product',
  });
  assert.equal(hubTicket.status, 200, hubTicket.text);
  const hubEventId = `ticket:${hubTicket.json.ticket.id}:v1:assigned`;
  assert.equal(hubTicket.json.systemWakes?.[0]?.id, hubEventId);
  assert.equal(hubTicket.json.systemWakes?.[0]?.forceFull, true);

  const nodeNotice = await waitFor(async () => (await readRoomMessages(nodeData))
    .find((message) => message.notice === true && message.text.startsWith('[系统优先唤醒排队]')
      && message.text.includes(hubEventId)), 8_000, 'the node force-full notice');
  assert.ok(nodeNotice.text.includes('@product'), nodeNotice.text);
  const hubStateBefore = await serviceFetch(HUB_SERVICE_PORT, 'GET', '/state');
  const hubRetryAt = hubStateBefore.json?.wake?.resetAt;
  assert.ok(Number.isFinite(hubRetryAt), 'hub node state must expose retryAt/resetAt');
  const hubRetryClock = new Date(hubRetryAt).toLocaleTimeString([], {
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  assert.ok(
    nodeNotice.text.includes(`（事件 ${hubEventId}）待送达：force 池 10/10 已满，${hubRetryClock} 自动重试；重置后点面板「Wake now」可继续发送。`),
    nodeNotice.text,
  );
  assert.ok(!nodeNotice.text.includes('可立即发送') && !nodeNotice.text.includes('可立即唤醒'), nodeNotice.text);
  assert.ok(!nodeNotice.text.includes('房间头部'), nodeNotice.text);

  const hubDetail = await waitFor(async () => {
    const answer = await hubAdmin('GET', `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(ROOM_ID)}`);
    if (answer.status !== 200) return null;
    const messages = answer.json?.messages ?? [];
    return messages.some((message) => message.text === nodeNotice.text) ? answer.json : null;
  }, 60_000, 'Hub synced system-event notice');

  hubChrome = await launchChrome(HUB_CDP_PORT, CHROME_PROFILE_HUB);
  const hubCdp = hubChrome.cdp;
  await viewport(hubCdp, 390, 844);
  await hubCdp.send('Page.navigate', { url: `http://127.0.0.1:${HUB_PORT}/` });
  await sleep(500);

  await waitFor(async () => evaluate(hubCdp, `(() => {
    const gate = document.querySelector('#login');
    return gate && !gate.classList.contains('hidden');
  })()`), 20_000, 'Hub login gate');
  await evaluate(hubCdp, `(() => {
    document.querySelector('#token').value = ${JSON.stringify(HUB_ADMIN_TOKEN)};
    document.querySelector('#login-btn').click();
    return true;
  })()`);
  await waitFor(async () => evaluate(hubCdp, `(() => {
    const app = document.querySelector('#app');
    return app && !app.classList.contains('hidden') && document.querySelectorAll('.room-btn').length > 0;
  })()`), 20_000, 'Hub app');

  const opened = await evaluate(hubCdp, `(() => {
    const button = document.querySelector('.room-btn[data-room=' + ${JSON.stringify(ROOM_ID)} + ']');
    if (!button) return false;
    button.click();
    return true;
  })()`);
  assert.equal(opened, true, 'Hub room button missing');
  await waitFor(async () => evaluate(hubCdp, `(() => {
    const room = document.querySelector('#room');
    const text = document.querySelector('#messages')?.textContent || '';
    return room && !room.classList.contains('hidden')
      && text.includes('[系统优先唤醒排队]') && text.includes(${JSON.stringify(hubEventId)});
  })()`), 20_000, 'Hub room notice');
  await evaluate(hubCdp, `(() => {
    window.scrollTo(0, 0);
    const feed = document.querySelector('#messages');
    if (feed) feed.scrollTop = feed.scrollHeight;
    return true;
  })()`);
  await sleep(400);

  const hubMetrics = await evaluate(hubCdp, `(() => {
    const cleanRect = (r) => {
      const round = (value) => Math.round(value * 100) / 100;
      return {
        left: round(r.left), top: round(r.top), right: round(r.right), bottom: round(r.bottom),
        width: round(r.width), height: round(r.height),
      };
    };
    const visible = (node) => {
      if (!node) return false;
      const r = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const rect = (node) => node ? cleanRect(node.getBoundingClientRect()) : null;
    const inViewport = (r) => Boolean(r && r.left >= -0.5 && r.top >= -0.5
      && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5);
    const messages = [...document.querySelectorAll('#messages > *')];
    const noticeNode = messages.find((node) => node.textContent.includes('[系统优先唤醒排队]')) || null;
    const noticeRect = rect(noticeNode);
    const room = document.querySelector('#room');
    const feed = document.querySelector('#messages');
    return {
      viewport: {
        innerWidth,
        innerHeight,
        devicePixelRatio,
        scrollWidth: document.documentElement.scrollWidth,
        scrollHeight: document.documentElement.scrollHeight,
      },
      overflowX: document.documentElement.scrollWidth > innerWidth + 1,
      loginHidden: document.querySelector('#login')?.classList.contains('hidden') === true,
      room: {
        open: Boolean(room && !room.classList.contains('hidden')),
        name: document.querySelector('#room-name')?.textContent || '',
        nodePill: document.querySelector('#node-pill')?.textContent || '',
        activeTab: document.querySelector('.tab.active')?.textContent || '',
      },
      feed: feed ? {
        scrollTop: feed.scrollTop,
        scrollHeight: feed.scrollHeight,
        clientHeight: feed.clientHeight,
        rect: rect(feed),
      } : null,
      notice: {
        visible: visible(noticeNode),
        text: noticeNode ? noticeNode.textContent : '',
        rect: noticeRect,
        inViewport: inViewport(noticeRect),
        className: noticeNode ? noticeNode.className : null,
        bubbleClass: noticeNode?.querySelector('.bubble') ? noticeNode.querySelector('.bubble').className : null,
      },
      messageCount: messages.length,
      messages: messages.map((node) => ({
        className: node.className,
        text: node.textContent.slice(0, 400),
      })),
    };
  })()`);

  assert.equal(hubMetrics.viewport.innerWidth, 390, 'Hub innerWidth');
  assert.equal(hubMetrics.viewport.innerHeight, 844, 'Hub innerHeight');
  assert.equal(hubMetrics.overflowX, false, 'Hub overflows horizontally at 390');
  assert.equal(hubMetrics.loginHidden, true, 'Hub login gate should close after connect');
  assert.equal(hubMetrics.room.open, true, 'Hub room should be open');
  assert.equal(hubMetrics.room.name, ROOM_NAME, 'Hub room name');
  assert.ok(hubMetrics.room.activeTab.includes('Messages'), hubMetrics.room.activeTab);
  assert.equal(hubMetrics.notice.visible, true, 'Hub notice should be visible');
  assert.equal(hubMetrics.notice.className, 'msg system', 'Hub notice should be a system room message');
  assert.equal(hubMetrics.notice.bubbleClass, 'bubble', 'Hub notice should render in the message bubble');
  assert.ok(hubMetrics.notice.inViewport, `Hub notice outside viewport: ${JSON.stringify(hubMetrics.notice.rect)}`);
  assert.ok(
    hubMetrics.notice.text.startsWith(nodeNotice.text),
    'Hub notice text should render the node notice as a room message',
  );
  assert.ok(hubMetrics.notice.text.startsWith('[系统优先唤醒排队]'), hubMetrics.notice.text);
  assert.ok(hubMetrics.notice.text.includes('@product'), hubMetrics.notice.text);
  assert.ok(hubMetrics.notice.text.includes(hubEventId), hubMetrics.notice.text);
  assert.ok(
    hubMetrics.notice.text.includes(`待送达：force 池 10/10 已满，${hubRetryClock} 自动重试；重置后点面板「Wake now」可继续发送。`),
    hubMetrics.notice.text,
  );
  assert.ok(hubMetrics.notice.text.includes('Wake now'), hubMetrics.notice.text);
  assert.ok(!hubMetrics.notice.text.includes('可立即发送') && !hubMetrics.notice.text.includes('可立即唤醒'), hubMetrics.notice.text);
  assert.ok(!hubMetrics.notice.text.includes('房间头部'), hubMetrics.notice.text);

  const hubPng = await shot(hubCdp, 'system-wake-hub-390x844.png');
  assert.deepEqual([hubPng.width, hubPng.height], [390, 844], 'Hub PNG size');

  const hubEvidence = {
    generatedAt: new Date().toISOString(),
    flow: 'local Hub temp instance + temp data dir + temp node service; node room remote=true, force 10/10',
    nodeConfig: { enableTicketWrites: false, shareRuntime: false },
    hubRoomMessageCount: hubDetail.messages.length,
    hubRoomTicketSync: Boolean(hubDetail.room),
    eventId: hubEventId,
    retryAt: hubRetryAt,
    retryClock: hubRetryClock,
    noticeText: nodeNotice.text,
    screenshot: hubPng,
    metrics: hubMetrics,
  };
  await fs.writeFile(
    path.join(SHOTS, 'system-wake-hub-evidence.json'),
    JSON.stringify(hubEvidence, null, 2),
    'utf8',
  );
  console.log(`hub screenshot written: ${hubPng.file} (${hubPng.bytes} bytes, ${hubPng.width}x${hubPng.height})`);
} catch (error) {
  const debug = {
    error: String(error?.stack ?? error),
    hostCalls: host.calls.slice(-30),
    harness: harnessLog,
  };
  await fs.writeFile(path.join(SHOTS, 'system-wake-debug.json'), JSON.stringify(debug, null, 2), 'utf8').catch(() => {});
  throw error;
} finally {
  await stopChild(hubChrome?.child);
  await stopChild(panelChrome?.child);
  await stopChild(hubService?.child);
  await stopChild(panelService?.child);
  await stopChild(hub?.child);
  await stopChild(harness);
  host.server.closeAllConnections?.();
  await new Promise((resolve) => host.server.close(resolve));
}
