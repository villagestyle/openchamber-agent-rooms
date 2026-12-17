#!/usr/bin/env node
// #53 inquiry-group real-UI evidence capture.
// Run: node scripts/test-inquiry-group-ux.mjs
//
// Uses only isolated temp fixtures:
//   - real built panel/index.html + panel/main.js + panel/main.css behind a
//     local guest-host harness and a temp local rooms service (service/main.js)
//   - real built Hub (hub/main.js + hub/public/index.html) with a temp data dir
//     and a temp node synced over the Hub's documented /v1/node/* APIs
//   - private headless Chrome profiles for panel and Hub
// No production Hub, SSH, live session, live wake endpoint or live data is touched.
//
// Writes screenshots, JSON metrics, redacted logs and a receipt under
// AR_EVIDENCE_DIR, defaulting to a temp directory when it is not set.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(ROOT, 'scripts', 'fixtures', 'group-053-ui');
const OUT = path.resolve(process.env.AR_EVIDENCE_DIR || path.join(os.tmpdir(), 'opencode', 'agent-rooms-inquiry-group-evidence'));
const SHOTS = path.join(OUT, 'shots');
const LOGS = path.join(OUT, 'logs');
const METRICS = path.join(OUT, 'metrics');
const TMP_ROOT = path.join(os.tmpdir(), 'opencode', `ar-053-group-evidence-${process.pid}`);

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

const ROOM_ID = 'r_group053fixture';
const ROOM_NAME = '质询组验收 fixture';
const PROJECT_ID = 'p_group053fixture';
const HUB_ROOM_ID = 'r_group053hub';
const HUB_ROOM_NAME = '质询组验收 Hub';
const HUB_PENDING_ID = 'a_053000000001';
const SERVICE_TOKEN = randomBytes(16).toString('hex');
const HUB_ADMIN_TOKEN = randomBytes(24).toString('hex');
const NOTE_TEXT = '先重跑表格与质询组用例。';
const HUB_NOTE_TEXT = '版本冲突后备注仍保留。';
const XSS_PAYLOAD = '<img src="http://127.0.0.1:1/group-xss-probe" onerror="window.__groupXssHit=true">';
const SCOPE_PROMPT = `这次变更只涉及测试 Hub 吗？ ${XSS_PAYLOAD}`;
const SCOPE_LABEL = `仅测试 Hub ${XSS_PAYLOAD}`;

const QUESTIONS = [
  {
    id: 'scope',
    prompt: SCOPE_PROMPT,
    kind: 'choice',
    required: true,
    allowNA: false,
    options: [
      { value: 'test', label: SCOPE_LABEL },
      { value: 'prod', label: '包含生产' },
    ],
  },
  {
    id: 'window',
    prompt: '今晚的窗口是否可以接受？',
    kind: 'boolean',
    required: true,
    allowNA: true,
    options: [],
  },
  {
    id: 'notes',
    prompt: '还有其他需要补充的吗？',
    kind: 'text',
    required: false,
    allowNA: false,
    options: [],
  },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs, label) {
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
    await sleep(120);
  }
  throw new Error(`timed out waiting for ${label}${last ? `; last=${String(last)}` : ''}`);
}

const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});

async function freePort() {
  const server = net.createServer();
  const port = await listen(server, 0);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    sleep(2_500).then(() => false),
  ]);
  if (!exited) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  }
  await sleep(150);
}

const redact = (text) => String(text ?? '')
  .replace(/[A-Za-z]:\\Users\\[^\\\r\n\s"']+/g, '<USER_HOME>')
  .replace(/[A-Za-z]:\/Users\/[^/\r\n\s"']+/g, '<USER_HOME>')
  .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer <REDACTED>')
  .replace(/[a-f0-9]{32,}/gi, '<HEX>')
  .replace(/\b(a_[a-f0-9]{12}|r_[a-z0-9_]{6,}|m_[a-z0-9_]{4,}|d_[a-z0-9_]{4,}|ses_[A-Za-z0-9_-]{4,})\b/g, '<ID>');

function makeLogger() {
  const lines = [];
  const log = (...args) => {
    const line = args.map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join(' ');
    lines.push(`${new Date().toISOString()} ${line}`);
    console.log(line);
  };
  return { log, dump: async () => { await fs.writeFile(path.join(LOGS, 'capture.log'), redact(lines.join('\n')) + '\n', 'utf8'); } };
}

async function writeJson(file, value) {
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

// --- CDP -------------------------------------------------------------------

let cdpId = 0;
function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const pending = new Map();
    const cdp = {
      socket,
      events: [],
      send(method, params = {}) {
        const id = ++cdpId;
        return new Promise((resolveCall, rejectCall) => {
          pending.set(id, { resolve: resolveCall, reject: rejectCall });
          socket.send(JSON.stringify({ id, method, params }));
        });
      },
    };
    socket.addEventListener('open', () => resolve(cdp));
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) {
        cdp.events.push(message);
        if (cdp.events.length > 400) cdp.events.shift();
        return;
      }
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

async function launchChrome(profile, label) {
  const port = await freePort();
  await fs.rm(profile, { recursive: true, force: true });
  const child = spawn(CHROME, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--window-size=1400,1000',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const wsUrl = await waitChrome(port);
  const cdp = await connectCdp(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  return { child, cdp, port, label };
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

// --- Panel harness ---------------------------------------------------------

function panelConfig() {
  const session = (id, title) => ({
    id,
    title,
    projectId: PROJECT_ID,
    directory: '/workspace/group-053-fixture',
    parentId: null,
    createdAt: Date.now() - 3_600_000,
    updatedAt: Date.now() - 60_000,
    archivedAt: null,
    worktree: null,
    activity: 'idle',
    outcome: null,
    items: [],
  });
  return {
    roomId: ROOM_ID,
    projectId: PROJECT_ID,
    directory: '/workspace/group-053-fixture',
    projects: [{ id: PROJECT_ID, name: '#53 evidence fixtures', directory: '/workspace/group-053-fixture' }],
    sessions: [session('fixture_worker_053', '验收发起者 · worker'), session('fixture_reviewer_053', '复核者 · reviewer')],
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

function startPanelHarness(servicePort, faults) {
  const config = panelConfig();
  const panelDir = path.join(ROOT, 'panel');
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      if (pathname === '/' || pathname === '/host.html') {
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
        res.end(await fs.readFile(path.join(FIXTURE_DIR, 'host.html')));
        return;
      }
      if (pathname === '/mock-host.js') {
        res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' });
        res.end(await fs.readFile(path.join(FIXTURE_DIR, 'mock-host.js')));
        return;
      }
      if (pathname === '/harness-config.js') {
        res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' });
        res.end(`window.__HARNESS_CONFIG = ${JSON.stringify(config)};`);
        return;
      }
      if (pathname === '/harness-events') {
        res.writeHead(200, { 'content-type': MIME['.json'], 'cache-control': 'no-store' });
        res.end(JSON.stringify({ seq: 0, events: [] }));
        return;
      }
      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (pathname.startsWith('/panel/')) {
        const rel = decodeURIComponent(pathname.slice('/panel/'.length));
        const file = path.resolve(panelDir, rel);
        if (!file.startsWith(panelDir)) {
          res.writeHead(403);
          res.end('forbidden');
          return;
        }
        const body = await fs.readFile(file);
        res.writeHead(200, {
          'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (pathname.startsWith('/svc/')) {
        const target = pathname.slice('/svc'.length) + url.search;
        if (req.method === 'POST' && /\/decide$/.test(pathname) && faults.failNextDecide) {
          faults.failNextDecide = false;
          res.writeHead(503, { 'content-type': MIME['.json'], 'cache-control': 'no-store' });
          res.end(JSON.stringify({ error: '本地服务暂时不可用（隔离 harness 注入网络失败）' }));
          return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const headers = { authorization: `Bearer ${SERVICE_TOKEN}` };
        if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
        const response = await fetch(`http://127.0.0.1:${servicePort}${target}`, {
          method: req.method || 'GET',
          headers,
          body: body && body.length ? body : undefined,
        });
        const text = await response.text();
        res.writeHead(response.status, {
          'content-type': response.headers.get('content-type') || MIME['.json'],
          'cache-control': 'no-store',
        });
        res.end(text);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`harness error: ${error && error.message ? error.message : error}`);
    }
  });
  return server;
}

const panelExpression = (body) => `(() => {
  const frame = document.querySelector('#panel');
  const win = frame && frame.contentWindow;
  const doc = win && win.document;
  if (!doc) return { error: 'no panel iframe' };
  return (${body});
})()`;

const panelEval = (cdp, body) => evaluate(cdp, panelExpression(body));

function panelMetricsScript(label) {
  return panelExpression(`(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const clean = (r) => ({
      left: round(r.left), top: round(r.top), right: round(r.right), bottom: round(r.bottom),
      width: round(r.width), height: round(r.height),
    });
    const vis = (node) => {
      if (!node) return false;
      const r = node.getBoundingClientRect();
      const style = win.getComputedStyle(node);
      return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const rect = (node) => node ? clean(node.getBoundingClientRect()) : null;
    const inViewport = (r) => Boolean(r && r.left >= -0.5 && r.top >= -0.5
      && r.right <= win.innerWidth + 0.5 && r.bottom <= win.innerHeight + 0.5);
    const info = (node) => {
      const r = rect(node);
      return { visible: vis(node), rect: r, inViewport: inViewport(r) };
    };
    const overlay = doc.querySelector('#approvals-overlay');
    const detail = doc.querySelector('#approval-detail');
    const inbox = doc.querySelector('#approvals-inbox');
    const group = doc.querySelector('.approval-group');
    const groups = [...doc.querySelectorAll('.approval-group')];
    const rows = [...doc.querySelectorAll('#approval-list .approval-row')];
    const questions = [...doc.querySelectorAll('.approval-group .approval-question')];
    const controls = {};
    const controlSelectors = {
      choiceSelect: '.approval-question[data-question-kind="choice"] select',
      choiceError: '.approval-question[data-question-kind="choice"] .approval-question-error',
      booleanGroup: '.approval-question[data-question-kind="boolean"] .approval-boolean-group',
      booleanError: '.approval-question[data-question-kind="boolean"] .approval-question-error',
      textarea: '.approval-question[data-question-kind="text"] textarea',
      textStateSelect: '.approval-question[data-question-kind="text"] .approval-question-state',
      textError: '.approval-question[data-question-kind="text"] .approval-question-error',
      submit: '[data-group-submit]',
      note: '#approval-note',
    };
    for (const [key, selector] of Object.entries(controlSelectors)) controls[key] = info(doc.querySelector(selector));
    const radios = [...doc.querySelectorAll('.approval-question[data-question-kind="boolean"] input[type="radio"]')]
      .map((node) => ({ value: node.value, checked: node.checked, ...info(node) }));
    const statusEl = doc.querySelector('#approval-detail-status');
    const banner = doc.querySelector('#banner');
    const toast = doc.querySelector('#toast');
    return {
      label: ${JSON.stringify(label)},
      viewport: {
        innerWidth: win.innerWidth,
        innerHeight: win.innerHeight,
        devicePixelRatio: win.devicePixelRatio,
        scrollWidth: doc.documentElement.scrollWidth,
        scrollHeight: doc.documentElement.scrollHeight,
      },
      overflowX: doc.documentElement.scrollWidth > win.innerWidth + 1,
      hostViewport: {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
      },
      hostOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      overlay: { visible: vis(overlay), rect: rect(overlay) },
      inbox: {
        visible: vis(inbox),
        rowCount: rows.length,
        rows: rows.map((node) => ({ status: node.dataset.status || '', text: node.textContent, ...info(node) })),
      },
      detail: detail ? {
        visible: vis(detail),
        rect: rect(detail),
        scrollTop: detail.scrollTop,
        scrollHeight: detail.scrollHeight,
        clientHeight: detail.clientHeight,
      } : null,
      group: {
        count: groups.length,
        visible: vis(group),
        rect: rect(group),
        inViewport: inViewport(rect(group)),
      },
      progress: doc.querySelector('[data-group-progress]')?.textContent || '',
      metaSummary: doc.querySelector('[data-group-summary]')?.textContent || '',
      questionCount: questions.length,
      questionKinds: {
        choice: doc.querySelectorAll('.approval-question[data-question-kind="choice"]').length,
        boolean: doc.querySelectorAll('.approval-question[data-question-kind="boolean"]').length,
        text: doc.querySelectorAll('.approval-question[data-question-kind="text"]').length,
      },
      readonly: Boolean(doc.querySelector('.approval-group-readonly')),
      optionsControlCount: doc.querySelectorAll('#approval-detail-options select, #approval-detail-options input, #approval-detail-options textarea, #approval-detail-options button').length,
      submitDisabled: doc.querySelector('[data-group-submit]')?.disabled ?? null,
      submitText: doc.querySelector('[data-group-submit]')?.textContent || '',
      chip: doc.querySelector('#approval-detail-chip')?.textContent || '',
      chipStatus: doc.querySelector('#approval-detail-chip')?.dataset.status || '',
      status: statusEl?.textContent || '',
      banner: banner && !banner.classList.contains('hidden') ? banner.textContent : '',
      toast: toast ? toast.textContent : '',
      controls,
      radios,
      questions: questions.map((node) => {
        const errorEl = node.querySelector('.approval-question-error');
        const controlEl = node.querySelector('select, textarea, .approval-boolean-group');
        return {
          id: node.dataset.questionId,
          kind: node.dataset.questionKind,
          required: node.dataset.required,
          allowNa: node.dataset.allowNa,
          ...info(node),
          promptText: node.querySelector('.approval-question-prompt')?.textContent || '',
          optionTexts: controlEl?.tagName === 'SELECT' ? [...controlEl.options].map((option) => option.textContent) : [],
          unsafeNodeCount: node.querySelectorAll('img,script,svg,[onerror]').length,
          errorText: errorEl ? errorEl.textContent : '',
          error: info(errorEl),
          errorId: errorEl?.id || '',
          errorRole: errorEl?.getAttribute('role') || '',
          invalid: Boolean(controlEl?.getAttribute('aria-invalid') === 'true'),
          accessibleName: controlEl?.getAttribute('aria-label') || '',
          describedBy: controlEl?.getAttribute('aria-describedby') || '',
          value: controlEl ? (controlEl.tagName === 'SELECT' ? controlEl.value : controlEl.tagName === 'TEXTAREA' ? controlEl.value : [...node.querySelectorAll('input[type=radio]')].find((r) => r.checked)?.value ?? '') : '',
        };
      }),
      readonlyAnswers: [...doc.querySelectorAll('.approval-question-answer')].map((node) => ({
        state: node.dataset.answerState || '',
        text: node.textContent,
        unsafeNodeCount: node.querySelectorAll('img,script,svg,[onerror]').length,
        ...info(node),
      })),
    };
  })()`);
}

async function panelSnapshot(cdp) {
  return panelEval(cdp, `(() => {
    const q = (sel) => doc.querySelector(sel);
    const select = q('.approval-question[data-question-kind="choice"] select');
    const textarea = q('.approval-question[data-question-kind="text"] textarea');
    const radios = [...doc.querySelectorAll('.approval-question[data-question-kind="boolean"] input[type="radio"]')];
    const submit = q('[data-group-submit]');
    return {
      progress: q('[data-group-progress]')?.textContent || '',
      status: q('#approval-detail-status')?.textContent || '',
      chip: q('#approval-detail-chip')?.textContent || '',
      chipStatus: q('#approval-detail-chip')?.dataset.status || '',
      metaSummary: q('[data-group-summary]')?.textContent || '',
      readonly: Boolean(q('.approval-group-readonly')),
      groupCount: doc.querySelectorAll('.approval-group').length,
      questionCount: doc.querySelectorAll('.approval-question').length,
      optionsControlCount: doc.querySelectorAll('#approval-detail-options select, #approval-detail-options input, #approval-detail-options textarea, #approval-detail-options button').length,
      submit: submit ? { disabled: submit.disabled, text: submit.textContent } : null,
      choiceValue: select ? select.value : null,
      textareaValue: textarea ? textarea.value : null,
      textareaDisabled: textarea ? textarea.disabled : null,
      radios: radios.map((node) => ({ value: node.value, checked: node.checked })),
      errors: [...doc.querySelectorAll('.approval-question')].map((node) => {
        const control = node.querySelector('select, textarea, .approval-boolean-group');
        const error = node.querySelector('.approval-question-error');
        return {
          id: node.dataset.questionId,
          kind: node.dataset.questionKind,
          required: node.dataset.required === 'true',
          error: error?.textContent || '',
          invalid: Boolean(node.querySelector('[aria-invalid="true"]')),
          accessibleName: control?.getAttribute('aria-label') || '',
          describedBy: control?.getAttribute('aria-describedby') || '',
          errorId: error?.id || '',
        };
      }),
      banner: (() => { const el = q('#banner'); return el && !el.classList.contains('hidden') ? el.textContent : ''; })(),
      noteValue: q('#approval-note')?.value || '',
      readonlyAnswers: [...doc.querySelectorAll('.approval-question-answer')].map((node) => ({
        state: node.dataset.answerState || '',
        text: node.textContent,
        unsafeNodeCount: node.querySelectorAll('img,script,svg,[onerror]').length,
      })),
    };
  })()`);
}

// --- Hub helpers -----------------------------------------------------------

function hubMetricsScript(label) {
  return `(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const clean = (r) => ({
      left: round(r.left), top: round(r.top), right: round(r.right), bottom: round(r.bottom),
      width: round(r.width), height: round(r.height),
    });
    const vis = (node) => {
      if (!node) return false;
      const r = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const rect = (node) => node ? clean(node.getBoundingClientRect()) : null;
    const inViewport = (r) => Boolean(r && r.left >= -0.5 && r.top >= -0.5
      && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5);
    const info = (node) => {
      const r = rect(node);
      return { visible: vis(node), rect: r, inViewport: inViewport(r) };
    };
    const panel = document.querySelector('#approval-detail-panel');
    const questions = [...document.querySelectorAll('#approval-detail-panel .ag-question')];
    const items = [...document.querySelectorAll('#approval-list .approval-item')];
    const main = document.querySelector('.main');
    const controls = {};
    const controlSelectors = {
      choiceSelect: '[data-ag-question][data-ag-kind="choice"]',
      booleanGroup: '[data-ag-question][data-ag-kind="boolean"]',
      textarea: '[data-ag-question][data-ag-kind="text"]',
      textStateSelect: '[data-ag-state]',
      submit: '#ag-submit',
      note: '#approval-note',
    };
    for (const [key, selector] of Object.entries(controlSelectors)) controls[key] = info(document.querySelector(selector));
    const radios = [...document.querySelectorAll('[data-ag-question][data-ag-kind="boolean"] input[type="radio"]')]
      .map((node) => ({ value: node.value, checked: node.checked, ...info(node) }));
    const noticeEl = document.querySelector('.approval-submit-status');
    return {
      label: ${JSON.stringify(label)},
      viewport: {
        innerWidth,
        innerHeight,
        devicePixelRatio,
        scrollWidth: document.documentElement.scrollWidth,
        scrollHeight: document.documentElement.scrollHeight,
      },
      overflowX: document.documentElement.scrollWidth > innerWidth + 1,
      windowScrollY: window.scrollY,
      main: main ? {
        scrollTop: main.scrollTop,
        scrollHeight: main.scrollHeight,
        clientHeight: main.clientHeight,
        rect: rect(main),
      } : null,
      app: {
        approvalsOpen: document.querySelector('#app')?.classList.contains('approvals-open') || false,
        loginHidden: document.querySelector('#login')?.classList.contains('hidden') || false,
      },
      list: {
        itemCount: items.length,
        items: items.map((node) => ({
          approvalId: node.dataset.approval || '',
          text: node.textContent,
          ...info(node),
        })),
      },
      detail: {
        open: document.querySelector('#approvals')?.classList.contains('detail-open') || false,
        panel: info(panel),
      },
      group: {
        count: document.querySelectorAll('#approval-detail-panel h1').length,
        progress: document.querySelector('[data-ag-progress]')?.textContent || '',
        questionCount: questions.length,
        questionKinds: {
          choice: document.querySelectorAll('.ag-question[data-question-kind="choice"]').length,
          boolean: document.querySelectorAll('.ag-question[data-question-kind="boolean"]').length,
          text: document.querySelectorAll('.ag-question[data-question-kind="text"]').length,
        },
        readonly: Boolean(document.querySelector('#approval-detail-panel .ag-readonly')),
      },
      title: document.querySelector('#approval-detail-panel h1')?.textContent || '',
      chip: document.querySelector('#approval-detail-panel .status-chip')?.textContent || '',
      chipStatus: document.querySelector('#approval-detail-panel .status-chip')?.className || '',
      notice: noticeEl ? { text: noticeEl.textContent, kind: noticeEl.className, ...info(noticeEl) } : null,
      controls,
      radios,
      optionsControlCount: document.querySelectorAll('#approval-detail-panel .ag-control, #approval-detail-panel #ag-submit').length,
      questions: questions.map((node) => {
        const errorEl = node.querySelector('.ag-error');
        const controlEl = node.querySelector('[data-ag-question]');
        const promptEl = node.querySelector('.ag-prompt');
        const groupNameId = node.getAttribute('aria-labelledby');
        return {
          id: node.dataset.questionId || '',
          kind: node.dataset.questionKind || '',
          ...info(node),
          promptText: promptEl?.textContent || '',
          optionTexts: controlEl?.tagName === 'SELECT' ? [...controlEl.options].map((option) => option.textContent) : [],
          unsafeNodeCount: node.querySelectorAll('img,script,svg,[onerror]').length,
          errorText: errorEl ? errorEl.textContent : '',
          error: info(errorEl),
          errorId: errorEl?.id || '',
          invalid: Boolean(controlEl?.getAttribute('aria-invalid') === 'true'),
          accessibleName: controlEl?.getAttribute('aria-label') || '',
          labelledBy: controlEl?.getAttribute('aria-labelledby') || '',
          describedBy: controlEl?.getAttribute('aria-describedby') || '',
          promptId: promptEl?.id || '',
          groupRole: node.getAttribute('role') || '',
          groupLabelledBy: groupNameId || '',
          groupAccessibleName: groupNameId ? document.getElementById(groupNameId)?.textContent || '' : '',
          errorRole: errorEl?.getAttribute('role') || '',
          value: controlEl ? (controlEl.tagName === 'SELECT' ? controlEl.value : controlEl.tagName === 'TEXTAREA' ? controlEl.value : [...node.querySelectorAll('input[type=radio]')].find((r) => r.checked)?.value ?? '') : '',
        };
      }),
      readonlyAnswers: [...document.querySelectorAll('#approval-detail-panel .ag-readonly .ag-answer')].map((node) => ({
        state: node.dataset.answerState || '',
        text: node.textContent,
        ...info(node),
      })),
    };
  })()`;
}

async function hubSnapshot(cdp) {
  return evaluate(cdp, `(() => {
    const q = (sel) => document.querySelector(sel);
    const select = q('[data-ag-question][data-ag-kind="choice"]');
    const textarea = q('[data-ag-question][data-ag-kind="text"]');
    const radios = [...document.querySelectorAll('[data-ag-question][data-ag-kind="boolean"] input[type="radio"]')];
    const submit = q('#ag-submit');
    const notice = q('.approval-submit-status');
    return {
      progress: q('[data-ag-progress]')?.textContent || '',
      notice: notice ? notice.textContent : '',
      noticeKind: notice ? notice.className : '',
      chip: q('#approval-detail-panel .status-chip')?.textContent || '',
      readonly: Boolean(q('#approval-detail-panel .ag-readonly')),
      questionCount: document.querySelectorAll('#approval-detail-panel .ag-question').length,
      optionsControlCount: document.querySelectorAll('#approval-detail-panel .ag-control, #approval-detail-panel #ag-submit').length,
      submit: submit ? { disabled: submit.disabled, text: submit.textContent } : null,
      choiceValue: select ? select.value : null,
      textareaValue: textarea ? textarea.value : null,
      radios: radios.map((node) => ({ value: node.value, checked: node.checked })),
      errors: [...document.querySelectorAll('#approval-detail-panel .ag-question')].map((node) => ({
        id: node.dataset.questionId || '',
        kind: node.dataset.questionKind || '',
        error: node.querySelector('.ag-error')?.textContent || '',
        invalid: Boolean(node.querySelector('[aria-invalid="true"]')),
      })),
      noteValue: q('#approval-note')?.value || '',
      readonlyAnswers: [...document.querySelectorAll('#approval-detail-panel .ag-readonly .ag-answer')].map((node) => ({
        state: node.dataset.answerState || '',
        text: node.textContent,
        unsafeNodeCount: node.querySelectorAll('img,script,svg,[onerror]').length,
      })),
    };
  })()`);
}

// --- HTTP helpers ----------------------------------------------------------

const serviceFetch = async (port, method, pathname, body) => {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${SERVICE_TOKEN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: response.status, text, json };
};

const hubAdmin = async (port, method, pathname, body) => {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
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

const hubNode = async (port, secret, method, pathname, body) => {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${secret}`,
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

function startFakeHost() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let payload = null;
      try { payload = JSON.parse(raw); } catch { /* keep null */ }
      const method = payload?.method ?? null;
      calls.push({ at: Date.now(), method });
      const reply = (body) => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };
      if (method === 'sessions.status') {
        reply({ result: { status: 'idle' } });
        return;
      }
      reply({ result: method === 'panels.emit' ? { delivered: true } : { sent: true } });
    });
  });
  return { server, calls };
}

function startService(port, dataDir, hostPort, log) {
  const child = spawn(process.execPath, ['service/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: SERVICE_TOKEN,
      OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${hostPort}`,
      OPENCHAMBER_AGENT_ROOMS_DIR: dataDir,
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dataDir, 'leads'),
      OPENCHAMBER_AGENT_ROOMS_APPROVAL_SWEEP_MS: '500',
      OPENCHAMBER_AGENT_ROOMS_AGENT_DEBOUNCE_MS: '80',
      OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS: '1200',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const out = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { out.stdout += chunk; });
  child.stderr.on('data', (chunk) => { out.stderr += chunk; });
  log.child = out;
  return { child, log };
}

function startHub(port, dataDir, log) {
  const child = spawn(process.execPath, ['hub/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HUB_HOST: '127.0.0.1',
      HUB_PORT: String(port),
      HUB_DATA_DIR: dataDir,
      HUB_ADMIN_TOKEN,
      HUB_ALLOWED_CIDRS: '127.0.0.1/32,::1/128',
      HUB_VAPID_SUBJECT: 'mailto:evidence@example.invalid',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const out = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { out.stdout += chunk; });
  child.stderr.on('data', (chunk) => { out.stderr += chunk; });
  log.child = out;
  return { child, log };
}

// --- Orchestration ---------------------------------------------------------

await fs.mkdir(SHOTS, { recursive: true });
await fs.mkdir(LOGS, { recursive: true });
await fs.mkdir(METRICS, { recursive: true });
await fs.rm(TMP_ROOT, { recursive: true, force: true });
await fs.mkdir(TMP_ROOT, { recursive: true });

assert.ok(CHROME && existsSync(CHROME), 'Chrome not found; set CHROME_PATH');
for (const file of ['panel/index.html', 'panel/main.js', 'panel/main.css', 'service/main.js', 'hub/main.js', 'hub/public/index.html']) {
  assert.ok(existsSync(path.join(ROOT, file)), `built file missing: ${file}`);
}

const logger = makeLogger();
const { log } = logger;
const faults = { failNextDecide: false };
const evidence = {
  generatedAt: new Date().toISOString(),
  head: '',
  node: process.version,
  panel: { pending: {}, interaction: {}, answered: {}, screenshots: [] },
  hub: { pending: {}, interaction: {}, answered: {}, screenshots: [] },
};
const serviceLogs = { panel: { stdout: '', stderr: '' }, hub: { stdout: '', stderr: '' } };
let panelService = null;
let hubService = null;
let hubProcess = null;
let harness = null;
let host = null;
let panelChrome = null;
let hubChrome = null;
const cleanup = [];

try {
  evidence.head = (await new Promise((resolve) => {
    const child = spawn('git', ['rev-parse', 'HEAD'], { cwd: ROOT, windowsHide: true });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('close', () => resolve(out.trim()));
  })) || '';
  log(`HEAD ${evidence.head}`);

  // ---------------------------------------------------------------- Panel --
  const panelData = path.join(TMP_ROOT, 'panel-data');
  await fs.mkdir(path.join(panelData, 'messages'), { recursive: true });
  await fs.mkdir(path.join(panelData, 'leads'), { recursive: true });
  const now = Date.now();
  const panelRoom = {
    id: ROOM_ID,
    name: ROOM_NAME,
    createdAt: now - 3_600_000,
    createdBy: 'you',
    owner: 'you',
    leadSessionId: null,
    notify: 'mentions',
    remote: false,
    members: [
      { sessionId: 'fixture_worker_053', handle: 'worker', joinedAt: now, lastReadAt: now },
    ],
  };
  await fs.writeFile(path.join(panelData, 'rooms.json'), JSON.stringify({ v: 1, rooms: [panelRoom] }, null, 2), 'utf8');

  host = startFakeHost();
  const hostPort = await listen(host.server);
  cleanup.push(async () => {
    host?.server.closeAllConnections?.();
    await new Promise((resolve) => host?.server.close(resolve));
  });

  const panelServicePort = await freePort();
  panelService = startService(panelServicePort, panelData, hostPort, serviceLogs.panel);
  await waitPort(`http://127.0.0.1:${panelServicePort}/health`, 15_000, 'panel service health');
  log(`panel service ready on 127.0.0.1:${panelServicePort} (temp data dir)`);

  const created = await serviceFetch(panelServicePort, 'POST', `/rooms/${encodeURIComponent(ROOM_ID)}/approvals`, {
    kind: 'inquiry-group',
    title: '确认今晚的发布窗口',
    body: '三个检查项：选择范围、确认窗口、补充说明。整组一次提交。',
    questions: QUESTIONS,
  });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.approval.kind, 'inquiry-group');
  assert.equal(created.json.approval.status, 'pending');
  assert.equal(created.json.approval.version, 1);
  assert.equal(created.json.approval.questions.length, 3);
  const panelApprovalId = created.json.approval.id;
  log(`created one pending inquiry-group fixture (3 questions)`);

  const allBefore = await serviceFetch(panelServicePort, 'GET', `/rooms/${encodeURIComponent(ROOM_ID)}/approvals?status=all`);
  assert.equal(allBefore.json.approvals.length, 1, 'one group entity, not one per question');
  assert.equal(allBefore.json.approvals[0].kind, 'inquiry-group');

  const harnessPort = await freePort();
  harness = startPanelHarness(panelServicePort, faults);
  await listen(harness, harnessPort);
  cleanup.push(async () => { await new Promise((resolve) => harness?.close(resolve)); });

  const panelProfile = path.join(TMP_ROOT, 'chrome-panel');
  panelChrome = await launchChrome(panelProfile, 'panel');
  cleanup.push(async () => { await stopChild(panelChrome?.child); });
  const panelCdp = panelChrome.cdp;

  await viewport(panelCdp, 1280, 900);
  await panelCdp.send('Page.navigate', { url: `http://127.0.0.1:${harnessPort}/?room=${encodeURIComponent(ROOM_ID)}` });
  await sleep(500);

  try {
    await waitFor(async () => {
      const value = await panelEval(panelCdp, `(() => ({
        ready: doc.readyState,
        name: doc.querySelector('#room-name')?.textContent || '',
        messages: doc.querySelector('#messages')?.children.length || 0,
        approvalButton: Boolean(doc.querySelector('#approvals-open')),
      }))()`);
      return value && value.ready === 'complete' && value.name === `#${ROOM_NAME}` && value.messages > 0 && value.approvalButton
        ? value : null;
    }, 30_000, 'panel render');
  } catch (error) {
    const debug = await panelEval(panelCdp, `(() => ({
      ready: doc.readyState,
      title: doc.title,
      url: win.location.href,
      name: doc.querySelector('#room-name')?.textContent || '',
      chatHidden: doc.querySelector('#chat')?.classList.contains('hidden'),
      messages: doc.querySelector('#messages')?.children.length || 0,
      approvalButton: Boolean(doc.querySelector('#approvals-open')),
      bodyText: (doc.body?.innerText || '').slice(0, 1200),
      banner: doc.querySelector('#banner')?.textContent || '',
    }))()`).catch((inner) => ({ innerError: String(inner) }));
    const hostState = await evaluate(panelCdp, `(() => ({
      title: document.title,
      iframe: Boolean(document.querySelector('#panel')),
      frameSrc: document.querySelector('#panel')?.src || '',
    }))()`).catch((inner) => ({ innerError: String(inner) }));
    const recent = panelCdp.events.filter((entry) => entry.method === 'Runtime.exceptionThrown' || entry.method === 'Runtime.consoleAPICalled' || entry.method === 'Log.entryAdded').slice(-30)
      .map((entry) => ({ method: entry.method, params: JSON.parse(JSON.stringify(entry.params || {})).exceptionDetails?.exception?.description
        || JSON.parse(JSON.stringify(entry.params || {})).args?.map((arg) => arg.value ?? arg.description)?.join(' ')
        || JSON.parse(JSON.stringify(entry.params || {})).entry?.text || '' }));
    await writeJson(path.join(LOGS, 'panel-debug.json'), { error: String(error), debug, hostState, recent });
    log(`panel render debug: ${JSON.stringify({ debug, hostState, recent })}`);
    throw error;
  }
  log('panel room rendered with one group request');

  const openInbox = await panelEval(panelCdp, `(() => {
    const button = doc.querySelector('#approvals-open');
    if (!button) return 'missing';
    button.click();
    return 'clicked';
  })()`);
  assert.equal(openInbox, 'clicked');
  await waitFor(async () => panelEval(panelCdp, `(() => {
    const overlay = doc.querySelector('#approvals-overlay');
    const rows = [...doc.querySelectorAll('#approval-list .approval-row')];
    return overlay && !overlay.classList.contains('hidden') && rows.length === 1;
  })()`), 15_000, 'panel approval inbox row');

  const inboxSnapshot = await panelEval(panelCdp, `(() => {
    const rows = [...doc.querySelectorAll('#approval-list .approval-row')];
    return {
      count: rows.length,
      text: rows.map((node) => node.textContent),
      status: rows.map((node) => node.dataset.status || ''),
      summary: doc.querySelector('#approvals-summary')?.textContent || '',
    };
  })()`);
  assert.equal(inboxSnapshot.count, 1, 'one pending inquiry-group row');
  assert.ok(inboxSnapshot.text[0].includes('质询组'), inboxSnapshot.text[0]);
  assert.ok(inboxSnapshot.text[0].includes('3 题'), inboxSnapshot.text[0]);
  assert.ok(inboxSnapshot.text[0].includes('确认今晚的发布窗口'), inboxSnapshot.text[0]);
  evidence.panel.inbox = inboxSnapshot;

  await panelEval(panelCdp, `(() => {
    doc.querySelector('#approval-list .approval-row').click();
    return true;
  })()`);
  await waitFor(async () => panelEval(panelCdp, `(() => {
    const detail = doc.querySelector('#approval-detail');
    return detail && !detail.classList.contains('hidden')
      && doc.querySelectorAll('.approval-group').length === 1
      && doc.querySelectorAll('.approval-group .approval-question').length === 3
      && Boolean(doc.querySelector('[data-group-submit]'));
  })()`), 15_000, 'panel inquiry-group detail');

  await panelEval(panelCdp, `(() => {
    const detail = doc.querySelector('#approval-detail');
    if (detail) detail.scrollTop = 0;
    return true;
  })()`);

  // Pending card at both requested panel viewports.
  for (const [width, height] of [[1280, 900], [480, 900]]) {
    await viewport(panelCdp, width, height);
    await panelEval(panelCdp, `(() => {
      const detail = doc.querySelector('#approval-detail');
      if (detail) detail.scrollTop = 0;
      return true;
    })()`);
    await sleep(400);
    const view = await evaluate(panelCdp, panelMetricsScript(`panel-pending-${width}x${height}`));
    const snapshot = await panelSnapshot(panelCdp);
    assert.equal(view.viewport.innerWidth, width, `panel innerWidth at ${width}`);
    assert.equal(view.viewport.innerHeight, height, `panel innerHeight at ${width}`);
    assert.equal(view.overflowX, false, `panel document overflows horizontally at ${width}`);
    assert.equal(view.hostOverflowX, false, `panel host overflows horizontally at ${width}`);
    assert.equal(view.detail.visible, true, `panel detail visible at ${width}`);
    assert.equal(view.inbox.rowCount, 1, `one group row in panel list at ${width}`);
    assert.ok(view.inbox.rows[0].text.includes('质询组') && view.inbox.rows[0].text.includes('3 题'), view.inbox.rows[0].text);
    assert.equal(view.group.count, 1, `one group card at ${width}`);
    assert.equal(view.group.visible, true, `group card visible at ${width}`);
    assert.ok(view.group.rect.width > 250 && view.group.rect.height > 250, `group card rect useful at ${width}: ${JSON.stringify(view.group.rect)}`);
    assert.equal(view.questionCount, 3, `three questions at ${width}`);
    assert.deepEqual(view.questionKinds, { choice: 1, boolean: 1, text: 1 }, `kinds at ${width}`);
    const scopeField = view.questions.find((question) => question.id === 'scope');
    assert.equal(scopeField.promptText, SCOPE_PROMPT, 'Panel renders the XSS prompt literally');
    assert.ok(scopeField.optionTexts.includes(SCOPE_LABEL), 'Panel renders the XSS option literally');
    assert.equal(scopeField.unsafeNodeCount, 0, 'Panel does not create executable XSS nodes');
    assert.equal(await panelEval(panelCdp, 'win.__groupXssHit === true'), false, 'Panel XSS handler did not run');
    assert.equal(panelChrome.cdp.events.some((event) => event.method === 'Network.requestWillBeSent'
      && String(event.params?.request?.url || '').includes('/group-xss-probe')), false, 'Panel made no XSS payload request');
    assert.equal(view.progress, '进度 0/3 · 还有 3 题未填', view.progress);
    assert.equal(view.controls.choiceSelect.visible, true, `choice select visible at ${width}`);
    assert.equal(view.controls.booleanGroup.visible, true, `boolean group visible at ${width}`);
    assert.equal(view.controls.textarea.visible, true, `textarea visible at ${width}`);
    assert.equal(view.controls.textStateSelect.visible, true, `text state select visible at ${width}`);
    assert.equal(view.controls.submit.visible, true, `submit visible at ${width}`);
    assert.equal(view.controls.choiceSelect.inViewport, true, `choice select in viewport at ${width}: ${JSON.stringify(view.controls.choiceSelect.rect)}`);
    assert.equal(view.controls.booleanGroup.inViewport, true, `boolean group in viewport at ${width}: ${JSON.stringify(view.controls.booleanGroup.rect)}`);
    assert.equal(view.controls.textarea.inViewport, true, `textarea in viewport at ${width}: ${JSON.stringify(view.controls.textarea.rect)}`);
    assert.equal(view.controls.submit.inViewport, true, `submit in viewport at ${width}: ${JSON.stringify(view.controls.submit.rect)}`);
    assert.equal(view.radios.length, 3, `boolean radios (yes/no/NA) at ${width}`);
    assert.equal(snapshot.readonly, false);
    assert.equal(snapshot.submit.disabled, false);
    evidence.panel.pending[`${width}x${height}`] = { snapshot, metrics: view };
    const png = await shot(panelCdp, `panel-pending-${width}x${height}.png`);
    assert.deepEqual([png.width, png.height], [width, height], `panel pending PNG ${width}x${height}`);
    evidence.panel.screenshots.push(png);
    log(`panel pending ${width}x${height} captured; group rect ${JSON.stringify(view.group.rect)}`);
  }

  // Field-level validation: empty submit.
  await viewport(panelCdp, 480, 900);
  await panelEval(panelCdp, `(() => { doc.querySelector('[data-group-submit]').click(); return true; })()`);
  await sleep(200);
  let snap = await panelSnapshot(panelCdp);
  assert.ok(snap.status.includes('有 2 题需要修正') && snap.status.includes('整组尚未提交'), snap.status);
  assert.equal(snap.progress, '进度 0/3 · 还有 3 题未填', snap.progress);
  assert.equal(snap.errors.length, 3);
  assert.equal(snap.errors.filter((entry) => entry.error).length, 2, 'only required questions block submit');
  assert.equal(snap.errors.find((entry) => entry.id === 'scope').error, '必答题，请作答。');
  assert.equal(snap.errors.find((entry) => entry.id === 'window').error, '必答题，请作答。');
  assert.equal(snap.errors.find((entry) => entry.id === 'notes').error, '', 'blank optional question has no error');
  assert.equal(snap.errors.find((entry) => entry.id === 'notes').invalid, false);
  assert.ok(snap.errors.filter((entry) => entry.required === 'true').every((entry) => entry.invalid), 'required fields marked aria-invalid');
  evidence.panel.interaction.emptyValidation = snap;
  log('panel empty submit shows exactly 2 required-field errors; blank optional field is allowed');

  for (const [width, height] of [[480, 900], [1280, 900]]) {
    if (width !== 480) await viewport(panelCdp, width, height);
    await panelEval(panelCdp, `(() => {
      const detail = doc.querySelector('#approval-detail');
      if (detail) detail.scrollTop = 0;
      return true;
    })()`);
    await sleep(350);
    const view = await evaluate(panelCdp, panelMetricsScript(`panel-validation-${width}x${height}`));
    assert.equal(view.viewport.innerWidth, width);
    assert.equal(view.viewport.innerHeight, height);
    assert.equal(view.overflowX, false, `panel validation overflow at ${width}`);
    assert.equal(view.group.count, 1);
    assert.equal(view.questions.length, 3);
    assert.equal(view.questions.filter((question) => question.errorText).length, 2);
    for (const question of view.questions) {
      assert.ok(question.accessibleName, `Panel ${question.kind} control has an accessible name`);
      assert.ok(question.errorId, `Panel ${question.kind} error has an id`);
      assert.equal(question.describedBy, question.errorId, `Panel ${question.kind} control is associated with its error`);
      assert.equal(question.errorRole, 'alert', `Panel ${question.kind} error is announced`);
      if (question.errorText) {
        assert.equal(question.error.visible, true, `error visible for ${question.kind} at ${width}`);
        assert.ok(question.error.rect.height > 0 && question.error.rect.width > 0, `error rect useful for ${question.kind} at ${width}`);
        assert.equal(question.error.inViewport, true, `error in viewport for ${question.kind} at ${width}: ${JSON.stringify(question.error.rect)}`);
        assert.equal(question.invalid, true, `aria-invalid for ${question.kind} at ${width}`);
      } else {
        assert.equal(question.id, 'notes', 'only optional notes may have no error');
        assert.equal(question.invalid, false, `optional notes is not aria-invalid at ${width}`);
      }
    }
    evidence.panel.interaction[`validationErrors_${width}x${height}`] = { snapshot: await panelSnapshot(panelCdp), metrics: view };
    const png = await shot(panelCdp, `panel-validation-${width}x${height}.png`);
    assert.deepEqual([png.width, png.height], [width, height]);
    evidence.panel.screenshots.push(png);
    log(`panel validation errors ${width}x${height} captured`);
  }

  // Partial fill: scope + notes; then re-submit to prove draft/errors survive re-render.
  await viewport(panelCdp, 480, 900);
  await panelEval(panelCdp, `(() => {
    const select = doc.querySelector('.approval-question[data-question-kind="choice"] select');
    select.value = 'v:0';
    select.dispatchEvent(new win.Event('change', { bubbles: true }));
    return select.value;
  })()`);
  await panelEval(panelCdp, `(() => {
    const textarea = doc.querySelector('.approval-question[data-question-kind="text"] textarea');
    textarea.value = ${JSON.stringify(NOTE_TEXT)};
    textarea.dispatchEvent(new win.Event('input', { bubbles: true }));
    return textarea.value;
  })()`);
  await sleep(150);
  snap = await panelSnapshot(panelCdp);
  assert.equal(snap.choiceValue, 'v:0');
  assert.equal(snap.textareaValue, NOTE_TEXT);
  assert.equal(snap.progress, '进度 2/3 · 还有 1 题未填', snap.progress);
  assert.equal(snap.errors.find((entry) => entry.id === 'scope').error, '');
  assert.equal(snap.errors.find((entry) => entry.id === 'notes').error, '');
  assert.equal(snap.errors.find((entry) => entry.id === 'window').error, '必答题，请作答。');
  evidence.panel.interaction.partialFill = snap;

  await panelEval(panelCdp, `(() => { doc.querySelector('[data-group-submit]').click(); return true; })()`);
  await sleep(200);
  snap = await panelSnapshot(panelCdp);
  assert.ok(snap.status.includes('有 1 题需要修正'), snap.status);
  assert.equal(snap.choiceValue, 'v:0', 'choice draft survives validation re-render');
  assert.equal(snap.textareaValue, NOTE_TEXT, 'text draft survives validation re-render');
  assert.equal(snap.progress, '进度 2/3 · 还有 1 题未填', snap.progress);
  assert.equal(snap.errors.find((entry) => entry.id === 'window').error, '必答题，请作答。');
  assert.equal(snap.errors.find((entry) => entry.id === 'scope').error, '');
  evidence.panel.interaction.validationRerender = snap;
  log('panel partial draft + remaining field error survive validation re-render');

  // Fill boolean.
  await panelEval(panelCdp, `(() => {
    const radio = doc.querySelector('.approval-question[data-question-kind="boolean"] input[value="__true"]');
    radio.click();
    return radio.checked;
  })()`);
  await sleep(150);
  snap = await panelSnapshot(panelCdp);
  assert.equal(snap.progress, '进度 3/3 · 已全部填写', snap.progress);
  assert.ok(snap.errors.every((entry) => !entry.error && !entry.invalid), JSON.stringify(snap.errors));
  assert.equal(snap.radios.find((entry) => entry.value === '__true').checked, true);
  assert.equal(snap.choiceValue, 'v:0');
  assert.equal(snap.textareaValue, NOTE_TEXT);
  evidence.panel.interaction.completeDraft = snap;

  // Version conflict: bump the stored version while the panel holds v1, submit -> real 409.
  const approvalFile = path.join(panelData, 'approvals', `${ROOM_ID}.json`);
  const store = JSON.parse(await fs.readFile(approvalFile, 'utf8'));
  const storedGroup = store.approvals.find((entry) => entry.id === panelApprovalId);
  assert.ok(storedGroup, 'group approval persisted');
  storedGroup.version = 2;
  storedGroup.updatedAt = Date.now();
  await fs.writeFile(approvalFile, JSON.stringify(store, null, 2), 'utf8');

  await panelEval(panelCdp, `(() => { doc.querySelector('[data-group-submit]').click(); return true; })()`);
  await waitFor(async () => {
    const value = await panelSnapshot(panelCdp);
    return value && value.status.includes('草稿已保留') && value.banner.length > 0 ? value : null;
  }, 10_000, 'panel version-conflict feedback');
  snap = await panelSnapshot(panelCdp);
  assert.equal(snap.readonly, false, 'version conflict keeps pending form');
  assert.equal(snap.choiceValue, 'v:0', 'choice draft survives version conflict');
  assert.equal(snap.textareaValue, NOTE_TEXT, 'text draft survives version conflict');
  assert.equal(snap.radios.find((entry) => entry.value === '__true')?.checked, true, 'boolean draft survives version conflict');
  assert.equal(snap.progress, '进度 3/3 · 已全部填写', snap.progress);
  assert.ok(snap.status.includes('草稿已保留'), snap.status);
  assert.ok(snap.banner.length > 0, 'version-conflict banner visible');
  const afterConflict = await serviceFetch(panelServicePort, 'GET', `/rooms/${encodeURIComponent(ROOM_ID)}/approvals/${panelApprovalId}`);
  assert.equal(afterConflict.status, 200, afterConflict.text);
  assert.equal(afterConflict.json.approval.status, 'pending', '409 must not settle the group');
  assert.equal(afterConflict.json.approval.version, 2, 'server version stays 2 after 409');
  evidence.panel.interaction.versionConflict = {
    snapshot: snap,
    server: { status: afterConflict.json.approval.status, version: afterConflict.json.approval.version },
    metrics: await evaluate(panelCdp, panelMetricsScript('panel-version-conflict-480x900')),
  };
  const conflictPng = await shot(panelCdp, 'panel-version-conflict-480x900.png');
  assert.deepEqual([conflictPng.width, conflictPng.height], [480, 900]);
  evidence.panel.screenshots.push(conflictPng);
  log(`panel version conflict 409 kept draft: ${snap.status}`);

  // Network failure via isolated harness proxy (503 once), then draft survives + real GET refresh.
  faults.failNextDecide = true;
  await panelEval(panelCdp, `(() => { doc.querySelector('[data-group-submit]').click(); return true; })()`);
  await waitFor(async () => {
    const value = await panelSnapshot(panelCdp);
    return value && value.status.includes('草稿已保留') && value.status.includes('harness') ? value : null;
  }, 10_000, 'panel injected network failure feedback');
  assert.equal(faults.failNextDecide, false, 'injected failure consumed');
  snap = await panelSnapshot(panelCdp);
  assert.equal(snap.readonly, false);
  assert.equal(snap.choiceValue, 'v:0', 'choice draft survives network failure');
  assert.equal(snap.textareaValue, NOTE_TEXT, 'text draft survives network failure');
  assert.equal(snap.radios.find((entry) => entry.value === '__true')?.checked, true, 'boolean draft survives network failure');
  assert.equal(snap.progress, '进度 3/3 · 已全部填写', snap.progress);
  assert.ok(snap.status.includes('草稿已保留'), snap.status);
  const afterNetwork = await serviceFetch(panelServicePort, 'GET', `/rooms/${encodeURIComponent(ROOM_ID)}/approvals/${panelApprovalId}`);
  assert.equal(afterNetwork.json.approval.status, 'pending', 'network failure must not settle the group');
  evidence.panel.interaction.networkFailure = {
    snapshot: snap,
    server: { status: afterNetwork.json.approval.status, version: afterNetwork.json.approval.version },
    metrics: await evaluate(panelCdp, panelMetricsScript('panel-network-failure-480x900')),
  };
  const networkPng = await shot(panelCdp, 'panel-network-failure-480x900.png');
  assert.deepEqual([networkPng.width, networkPng.height], [480, 900]);
  evidence.panel.screenshots.push(networkPng);
  log('panel injected network failure kept draft and field values');

  // The successful retry leaves the optional text empty; the server must
  // normalize the omitted answer to skipped for the read-only view/audit.
  await panelEval(panelCdp, `(() => {
    const textarea = doc.querySelector('.approval-question[data-question-kind="text"] textarea');
    textarea.value = '';
    textarea.dispatchEvent(new win.Event('input', { bubbles: true }));
    return true;
  })()`);
  snap = await panelSnapshot(panelCdp);
  assert.equal(snap.textareaValue, '', 'optional text is blank for successful submit');
  assert.equal(snap.errors.find((entry) => entry.id === 'notes').error, '');
  evidence.panel.interaction.optionalBlankBeforeSubmit = snap;

  // Successful one-shot submit.
  await panelEval(panelCdp, `(() => { doc.querySelector('[data-group-submit]').click(); return true; })()`);
  await waitFor(async () => {
    const value = await panelSnapshot(panelCdp);
    return value && value.readonly && value.chipStatus === 'answered' ? value : null;
  }, 15_000, 'panel answered read-only state');
  await sleep(600);
  snap = await panelSnapshot(panelCdp);
  assert.equal(snap.readonly, true, 'answered group is read-only');
  assert.equal(snap.chip, '已回答');
  assert.equal(snap.chipStatus, 'answered');
  assert.equal(snap.optionsControlCount, 0, 'no editable controls/buttons after answer');
  assert.equal(snap.questionCount, 3, 'one readonly row per question');
  assert.equal(snap.progress, '已回答 2/3 · 1 跳过', snap.progress);
  assert.equal(snap.metaSummary, '已回答 2/3 · 1 跳过', snap.metaSummary);
  assert.equal(snap.readonlyAnswers.length, 3);
  assert.deepEqual(snap.readonlyAnswers.map((entry) => entry.text), [SCOPE_LABEL, '是', '已跳过']);
  assert.deepEqual(snap.readonlyAnswers.map((entry) => entry.state), ['value', 'value', 'skipped']);
  assert.equal(snap.readonlyAnswers[0].unsafeNodeCount, 0, 'Panel XSS answer is rendered as literal text');
  assert.equal(await panelEval(panelCdp, 'win.__groupXssHit === true'), false, 'Panel answer XSS handler did not run');
  assert.equal(panelChrome.cdp.events.some((event) => event.method === 'Network.requestWillBeSent'
    && String(event.params?.request?.url || '').includes('/group-xss-probe')), false, 'Panel made no XSS answer request');
  const settled = await serviceFetch(panelServicePort, 'GET', `/rooms/${encodeURIComponent(ROOM_ID)}/approvals/${panelApprovalId}`);
  assert.equal(settled.status, 200, settled.text);
  assert.equal(settled.json.approval.status, 'answered');
  assert.equal(settled.json.approval.version, 3);
  assert.deepEqual(
    settled.json.approval.decision.answers.map((entry) => [entry.questionId, entry.state, entry.value]),
    [['scope', 'value', 'test'], ['window', 'value', true], ['notes', 'skipped', undefined]],
  );
  assert.equal(JSON.stringify(settled.json.approval).includes('ses_'), false, 'Panel decision response has no leaked session id');
  const pendingAfter = await serviceFetch(panelServicePort, 'GET', '/approvals?status=pending');
  assert.equal(pendingAfter.json.counts.pending, 0, 'answered group leaves the pending count');
  const allAfter = await serviceFetch(panelServicePort, 'GET', `/rooms/${encodeURIComponent(ROOM_ID)}/approvals?status=all`);
  assert.equal(allAfter.json.approvals.length, 1, 'one group entity after answering');
  evidence.panel.interaction.submit = { snapshot: snap, server: { status: settled.json.approval.status, version: settled.json.approval.version, pendingCount: pendingAfter.json.counts.pending } };
  log('panel one-shot submit settled as answered; read-only answers match');

  for (const [width, height] of [[1280, 900], [480, 900]]) {
    await viewport(panelCdp, width, height);
    await panelEval(panelCdp, `(() => {
      const detail = doc.querySelector('#approval-detail');
      if (detail) detail.scrollTop = 0;
      return true;
    })()`);
    await sleep(400);
    const view = await evaluate(panelCdp, panelMetricsScript(`panel-answered-${width}x${height}`));
    assert.equal(view.viewport.innerWidth, width);
    assert.equal(view.viewport.innerHeight, height);
    assert.equal(view.overflowX, false, `panel answered overflow at ${width}`);
    assert.equal(view.hostOverflowX, false, `panel host answered overflow at ${width}`);
    assert.equal(view.group.count, 1);
    assert.equal(view.readonly, true);
    assert.equal(view.optionsControlCount, 0, `read-only controls count at ${width}`);
    assert.equal(view.questionCount, 3);
    assert.equal(view.progress, '已回答 2/3 · 1 跳过');
    assert.equal(view.metaSummary, '已回答 2/3 · 1 跳过');
    assert.equal(view.readonlyAnswers.length, 3);
    for (const answer of view.readonlyAnswers) {
      assert.equal(answer.visible, true, `readonly answer visible at ${width}`);
      assert.ok(answer.rect.width > 0 && answer.rect.height > 0);
      assert.equal(answer.inViewport, true, `readonly answer in viewport at ${width}: ${JSON.stringify(answer.rect)}`);
    }
    evidence.panel.answered[`${width}x${height}`] = { snapshot: await panelSnapshot(panelCdp), metrics: view };
    const png = await shot(panelCdp, `panel-answered-${width}x${height}.png`);
    assert.deepEqual([png.width, png.height], [width, height]);
    evidence.panel.screenshots.push(png);
    log(`panel answered ${width}x${height} captured`);
  }

  // Close panel Chrome before starting the Hub phase.
  await stopChild(panelChrome.child);
  panelChrome = null;
  await new Promise((resolve) => harness.close(resolve));
  harness = null;
  await stopChild(panelService.child);
  panelService = null;

  // ------------------------------------------------------------------ Hub --
  const hubData = path.join(TMP_ROOT, 'hub-data');
  await fs.mkdir(hubData, { recursive: true });
  const hubPort = await freePort();
  hubProcess = startHub(hubPort, hubData, serviceLogs.hub);
  await waitPort(`http://127.0.0.1:${hubPort}/health`, 15_000, 'local Hub health');
  log(`local Hub ready on 127.0.0.1:${hubPort} (temp data dir)`);

  const registration = await hubAdmin(hubPort, 'POST', '/v1/admin/registration-tokens', { ttlSeconds: 300 });
  assert.equal(registration.status, 200, registration.text);
  const registrationToken = registration.json?.token;
  assert.ok(registrationToken);

  const registered = await (await fetch(`http://127.0.0.1:${hubPort}/v1/nodes/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: registrationToken, name: '053 evidence node', version: '0.3.12' }),
  })).json();
  const hubNodeId = registered.nodeId;
  const hubNodeSecret = registered.nodeSecret;
  assert.ok(hubNodeId && hubNodeSecret, JSON.stringify(registered));

  const hubNow = Date.now();
  const hubRoomView = {
    roomId: HUB_ROOM_ID,
    name: HUB_ROOM_NAME,
    createdAt: hubNow - 3_600_000,
    notify: 'mentions',
    owner: 'you',
    leadHandle: 'fixture-worker',
    members: [{ handle: 'fixture-worker', joinedAt: hubNow, runtime: 'idle', runtimeAt: hubNow }],
    messageCount: 1,
    docCount: 0,
    ticketCount: 0,
    lastMessage: {
      id: 'm_group053hub1',
      ts: hubNow,
      author: { kind: 'system', handle: 'system' },
      text: '审批请求：确认 Hub 上的发布窗口（待批）',
      mentions: [],
    },
    updatedAt: hubNow,
  };
  const hubQuestions = QUESTIONS.map((question) => ({
    id: question.id,
    prompt: question.prompt,
    kind: question.kind,
    required: question.required,
    allowNA: question.allowNA,
    options: question.options.map((option) => ({ value: option.value, label: option.label })),
  }));
  let hubApprovalVersion = 1;
  let hubApproval = {
    id: HUB_PENDING_ID,
    roomId: HUB_ROOM_ID,
    kind: 'inquiry-group',
    status: 'pending',
    title: '确认 Hub 上的发布窗口',
    body: '三个检查项：选择范围、确认窗口、补充说明。整组一次提交。',
    options: [],
    questions: hubQuestions,
    requestedBy: { handle: 'fixture-worker' },
    assignee: { sessionId: null, handle: 'you' },
    expiresAt: hubNow + 3_600_000,
    version: hubApprovalVersion,
    events: [{ ts: hubNow, kind: 'created', by: '@fixture-worker', text: 'Requested answers to 3 questions.' }],
    createdAt: hubNow,
    updatedAt: hubNow,
  };

  let syncSeq = 0;
  const syncEvents = async (events) => {
    const response = await hubNode(hubPort, hubNodeSecret, 'POST', '/v1/node/sync', {
      batchId: `batch-${randomBytes(4).toString('hex')}`,
      events: events.map((event) => ({ eventId: `evt-${++syncSeq}`, seq: syncSeq, event })),
    });
    assert.equal(response.status, 200, response.text);
    return response.json;
  };
  const synced = await syncEvents([
    { type: 'room.upsert', room: hubRoomView },
    { type: 'approval.upsert', roomId: HUB_ROOM_ID, approval: hubApproval },
    { type: 'message.append', roomId: HUB_ROOM_ID, message: hubRoomView.lastMessage },
  ]);
  assert.equal(synced.accepted, 3);
  const hubApprovalResponse = await hubAdmin(hubPort, 'GET', `/v1/admin/rooms/${hubNodeId}/${HUB_ROOM_ID}/approvals/${HUB_PENDING_ID}`);
  assert.equal(hubApprovalResponse.status, 200, hubApprovalResponse.text);
  assert.equal(hubApprovalResponse.json.approval.requestedBy.sessionId, undefined, 'Hub approval response has no requester sessionId');
  assert.equal(JSON.stringify(hubApprovalResponse.json).includes('ses_'), false, 'Hub approval response contains no session id');
  log('synced one pending inquiry-group approval to local Hub without leaking session ids');

  const hubProfile = path.join(TMP_ROOT, 'chrome-hub');
  hubChrome = await launchChrome(hubProfile, 'hub');
  cleanup.push(async () => { await stopChild(hubChrome?.child); });
  const hubCdp = hubChrome.cdp;
  await viewport(hubCdp, 390, 844);
  await hubCdp.send('Page.navigate', { url: `http://127.0.0.1:${hubPort}/` });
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
    const open = document.querySelector('#approvals-open');
    return app && !app.classList.contains('hidden') && open && !open.classList.contains('hidden');
  })()`), 20_000, 'Hub app');

  await evaluate(hubCdp, `(() => { document.querySelector('#approvals-open').click(); return true; })()`);
  await waitFor(async () => evaluate(hubCdp, `(() => {
    const views = document.querySelector('#approvals');
    const items = [...document.querySelectorAll('#approval-list .approval-item')];
    return views && !views.classList.contains('hidden') && items.length === 1
      && items[0].dataset.approval === ${JSON.stringify(HUB_PENDING_ID)};
  })()`), 20_000, 'Hub approval list');

  const hubInbox = await evaluate(hubCdp, `(() => {
    const items = [...document.querySelectorAll('#approval-list .approval-item')];
    return {
      count: items.length,
      texts: items.map((node) => node.textContent),
      pendingCount: document.querySelector('#approvals-head-count')?.textContent || '',
    };
  })()`);
  assert.equal(hubInbox.count, 1);
  assert.ok(hubInbox.texts[0].includes('确认 Hub 上的发布窗口'), hubInbox.texts[0]);
  evidence.hub.inbox = hubInbox;

  await evaluate(hubCdp, `(() => {
    document.querySelector('#approval-list .approval-item[data-approval=${JSON.stringify(HUB_PENDING_ID)}]').click();
    return true;
  })()`);
  await waitFor(async () => evaluate(hubCdp, `(() => {
    const approvals = document.querySelector('#approvals');
    return approvals && approvals.classList.contains('detail-open')
      && document.querySelectorAll('#approval-detail-panel .ag-question').length === 3
      && Boolean(document.querySelector('[data-ag-progress]'))
      && Boolean(document.querySelector('#ag-submit'));
  })()`), 20_000, 'Hub inquiry-group detail');

  const hubScrollToCard = async () => {
    await evaluate(hubCdp, `(() => {
      const panel = document.querySelector('#approval-detail-panel');
      if (!panel) return false;
      const r = panel.getBoundingClientRect();
      if (innerWidth <= 820) {
        window.scrollBy(0, r.top - 64);
      } else {
        const main = document.querySelector('.main');
        if (main && getComputedStyle(main).overflowY !== 'visible') main.scrollTop += r.top - 70;
        else window.scrollBy(0, r.top - 64);
      }
      return true;
    })()`);
    await sleep(250);
  };

  for (const [width, height] of [[390, 844], [1280, 800]]) {
    await viewport(hubCdp, width, height);
    await hubScrollToCard();
    await sleep(350);
    const view = await evaluate(hubCdp, hubMetricsScript(`hub-pending-${width}x${height}`));
    const snapshot = await hubSnapshot(hubCdp);
    assert.equal(view.viewport.innerWidth, width, `Hub innerWidth at ${width}`);
    assert.equal(view.viewport.innerHeight, height, `Hub innerHeight at ${width}`);
    assert.equal(view.overflowX, false, `Hub document overflows horizontally at ${width}`);
    assert.equal(view.app.loginHidden, true);
    assert.equal(view.app.approvalsOpen, true);
    assert.equal(view.list.itemCount, 1, `one group row in Hub list at ${width}`);
    assert.equal(view.group.questionCount, 3, `three questions in Hub card at ${width}`);
    assert.deepEqual(view.group.questionKinds, { choice: 1, boolean: 1, text: 1 });
    const hubScopeQuestion = view.questions.find((question) => question.id === 'scope');
    assert.equal(hubScopeQuestion.promptText, SCOPE_PROMPT, 'Hub renders the XSS prompt literally');
    assert.ok(hubScopeQuestion.optionTexts.includes(SCOPE_LABEL), 'Hub renders the XSS option literally');
    assert.equal(hubScopeQuestion.unsafeNodeCount, 0, 'Hub does not create executable XSS nodes');
    assert.equal(await evaluate(hubCdp, 'window.__groupXssHit === true'), false, 'Hub XSS handler did not run');
    assert.equal(hubChrome.cdp.events.some((event) => event.method === 'Network.requestWillBeSent'
      && String(event.params?.request?.url || '').includes('/group-xss-probe')), false, 'Hub made no XSS payload request');
    for (const question of view.questions) {
      assert.equal(question.groupRole, 'group', `Hub ${question.kind} question has a semantic group`);
      assert.ok(question.groupAccessibleName, `Hub ${question.kind} group has an accessible name`);
      assert.ok(question.promptId && question.groupLabelledBy === question.promptId, `Hub ${question.kind} group is named by its prompt`);
      assert.ok(question.accessibleName || question.labelledBy, `Hub ${question.kind} control has an accessible name`);
      if (question.labelledBy) assert.equal(question.labelledBy, question.promptId, `Hub ${question.kind} control is named by its prompt`);
      assert.ok(question.errorId, `Hub ${question.kind} error element has an id`);
      assert.equal(question.describedBy, question.errorId, `Hub ${question.kind} control is associated with its error`);
      assert.equal(question.errorRole, 'alert', `Hub ${question.kind} error is announced`);
    }
    assert.equal(view.group.progress, '已填 0/3', view.group.progress);
    assert.equal(view.group.readonly, false);
    assert.equal(view.controls.choiceSelect.visible, true, `Hub choice visible at ${width}`);
    assert.equal(view.controls.booleanGroup.visible, true, `Hub boolean visible at ${width}`);
    assert.equal(view.controls.textarea.visible, true, `Hub textarea visible at ${width}`);
    assert.equal(view.controls.textStateSelect.visible, true, `Hub text state select visible at ${width}`);
    assert.equal(view.controls.submit.visible, true, `Hub submit visible at ${width}`);
    // No horizontal overflow: every control and the card itself must fit inside the
    // viewport width. Vertical scroll (e.g. 390x844, where the full 3-question form is
    // taller than the screen) is expected and recorded per control as inViewport.
    for (const [key, info] of Object.entries({
      choiceSelect: view.controls.choiceSelect,
      booleanGroup: view.controls.booleanGroup,
      textarea: view.controls.textarea,
      textStateSelect: view.controls.textStateSelect,
      submit: view.controls.submit,
      note: view.controls.note,
    })) {
      assert.ok(info.rect && info.rect.width > 0 && info.rect.height > 0, `Hub ${key} has a rect at ${width}: ${JSON.stringify(info.rect)}`);
      assert.ok(info.rect.left >= -0.5 && info.rect.right <= width + 0.5, `Hub ${key} fits horizontally at ${width}: ${JSON.stringify(info.rect)}`);
    }
    assert.ok(view.detail.panel.rect.left >= -0.5 && view.detail.panel.rect.right <= width + 0.5, `Hub card fits horizontally at ${width}: ${JSON.stringify(view.detail.panel.rect)}`);
    assert.ok(view.detail.panel.rect.width > 250 && view.detail.panel.rect.height > 250, `Hub card rect useful at ${width}`);
    assert.equal(view.radios.length, 3);
    assert.ok(view.radios.every((radio) => radio.rect.left >= -0.5 && radio.rect.right <= width + 0.5 && radio.visible), `Hub radios fit horizontally at ${width}`);
    evidence.hub.pending[`${width}x${height}`] = { snapshot, metrics: view };
    const png = await shot(hubCdp, `hub-pending-${width}x${height}.png`);
    assert.deepEqual([png.width, png.height], [width, height], `Hub pending PNG ${width}x${height}`);
    evidence.hub.screenshots.push(png);
    log(`Hub pending ${width}x${height} captured; panel rect ${JSON.stringify(view.detail.panel.rect)}`);
    if (!view.controls.submit.inViewport) {
      // The full 3-question form is taller than this viewport (390x844 and 1280x800
      // both clip the submit button on first paint). Capture a scrolled view so the
      // submit button + note field are visible in an evidence image too.
      await evaluate(hubCdp, `(() => {
        const submit = document.querySelector('#ag-submit');
        submit.scrollIntoView({ block: 'center' });
        return true;
      })()`);
      await sleep(300);
      const scrolled = await evaluate(hubCdp, hubMetricsScript(`hub-pending-${width}x${height}-scrolled`));
      assert.equal(scrolled.overflowX, false, `Hub pending scrolled overflow at ${width}`);
      assert.equal(scrolled.controls.submit.inViewport, true, `Hub submit in viewport after scroll at ${width}: ${JSON.stringify(scrolled.controls.submit.rect)}`);
      assert.ok(scrolled.controls.submit.rect.left >= -0.5 && scrolled.controls.submit.rect.right <= width + 0.5, `Hub submit fits horizontally after scroll at ${width}`);
      assert.ok(scrolled.controls.note.rect.left >= -0.5 && scrolled.controls.note.rect.right <= width + 0.5, `Hub note fits horizontally after scroll at ${width}`);
      evidence.hub.pending[`${width}x${height}-scrolled`] = { snapshot: await hubSnapshot(hubCdp), metrics: scrolled };
      const scrolledPng = await shot(hubCdp, `hub-pending-${width}x${height}-scrolled.png`);
      assert.deepEqual([scrolledPng.width, scrolledPng.height], [width, height]);
      evidence.hub.screenshots.push(scrolledPng);
      log(`Hub pending ${width}x${height} scrolled (submit visible) captured`);
    }
  }

  // Hub field-level validation: empty submit shows errors for the two required questions only.
  await viewport(hubCdp, 390, 844);
  await evaluate(hubCdp, `(() => { document.querySelector('#ag-submit').click(); return true; })()`);
  await sleep(250);
  let hubSnap = await hubSnapshot(hubCdp);
  assert.ok(hubSnap.notice.includes('有 2 题需要修正') && hubSnap.notice.includes('整组尚未提交'), hubSnap.notice);
  assert.equal(hubSnap.progress, '已填 0/3');
  assert.equal(hubSnap.errors.length, 3);
  assert.equal(hubSnap.errors.filter((entry) => entry.error).length, 2, 'only required questions block Hub submit');
  assert.equal(hubSnap.errors.find((entry) => entry.id === 'scope').error, '必答题，请作答。');
  assert.equal(hubSnap.errors.find((entry) => entry.id === 'window').error, '必答题，请作答。');
  assert.equal(hubSnap.errors.find((entry) => entry.id === 'notes').error, '', 'blank optional question has no Hub error');
  assert.equal(hubSnap.errors.find((entry) => entry.id === 'notes').invalid, false);
  assert.ok(hubSnap.errors.filter((entry) => entry.id !== 'notes').every((entry) => entry.invalid));
  evidence.hub.interaction.emptyValidation = hubSnap;
  for (const [width, height] of [[390, 844], [1280, 800]]) {
    if (width !== 390) await viewport(hubCdp, width, height);
    await hubScrollToCard();
    await sleep(300);
    const view = await evaluate(hubCdp, hubMetricsScript(`hub-validation-${width}x${height}`));
    assert.equal(view.viewport.innerWidth, width);
    assert.equal(view.viewport.innerHeight, height);
    assert.equal(view.overflowX, false, `Hub validation overflow at ${width}`);
    assert.equal(view.group.questionCount, 3);
    assert.equal(view.questions.filter((question) => question.errorText).length, 2);
    for (const question of view.questions) {
      assert.equal(question.groupRole, 'group', `Hub ${question.kind} question has a semantic group`);
      assert.ok(question.groupAccessibleName, `Hub ${question.kind} group has an accessible name`);
      assert.ok(question.promptId && question.groupLabelledBy === question.promptId, `Hub ${question.kind} group is labelled by the prompt`);
      assert.ok(question.accessibleName || question.labelledBy, `Hub ${question.kind} control has an accessible name`);
      if (question.labelledBy) assert.equal(question.labelledBy, question.promptId);
      assert.ok(question.errorId);
      assert.equal(question.describedBy, question.errorId, `Hub ${question.kind} control is associated with the error`);
      assert.equal(question.errorRole, 'alert');
      if (question.errorText) {
        assert.equal(question.error.visible, true, `Hub error visible for ${question.kind} at ${width}`);
        assert.ok(question.error.rect.width > 0 && question.error.rect.height > 0);
        assert.ok(question.error.rect.left >= -0.5 && question.error.rect.right <= width + 0.5, `Hub error fits horizontally for ${question.kind} at ${width}: ${JSON.stringify(question.error.rect)}`);
        assert.equal(question.invalid, true);
      } else {
        assert.equal(question.id, 'notes');
        assert.equal(question.invalid, false, 'optional blank notes has no aria-invalid');
      }
    }
    evidence.hub.interaction[`validationErrors_${width}x${height}`] = { snapshot: await hubSnapshot(hubCdp), metrics: view };
    const png = await shot(hubCdp, `hub-validation-${width}x${height}.png`);
    assert.deepEqual([png.width, png.height], [width, height]);
    evidence.hub.screenshots.push(png);
    log(`Hub validation errors ${width}x${height} captured`);
    const noticeAfterSubmit = view.notice;
    if (!noticeAfterSubmit?.visible || !noticeAfterSubmit?.inViewport) {
      await evaluate(hubCdp, `(() => {
        const notice = document.querySelector('.approval-submit-status') || document.querySelector('#ag-submit');
        if (notice) notice.scrollIntoView({ block: 'center' });
        return true;
      })()`);
      await sleep(300);
      const scrolled = await evaluate(hubCdp, hubMetricsScript(`hub-validation-${width}x${height}-scrolled`));
      assert.equal(scrolled.overflowX, false, `Hub validation scrolled overflow at ${width}`);
      assert.equal(scrolled.notice?.visible, true, `Hub validation notice visible after scroll at ${width}`);
      assert.equal(scrolled.notice?.inViewport, true, `Hub validation notice in viewport after scroll at ${width}`);
      for (const question of scrolled.questions) {
        assert.ok(question.error.rect.left >= -0.5 && question.error.rect.right <= width + 0.5, `Hub scrolled error fits horizontally for ${question.kind} at ${width}`);
      }
      evidence.hub.interaction[`validationErrors_${width}x${height}-scrolled`] = { snapshot: await hubSnapshot(hubCdp), metrics: scrolled };
      const scrolledPng = await shot(hubCdp, `hub-validation-${width}x${height}-scrolled.png`);
      assert.deepEqual([scrolledPng.width, scrolledPng.height], [width, height]);
      evidence.hub.screenshots.push(scrolledPng);
      log(`Hub validation errors ${width}x${height} scrolled (notice + lower fields) captured`);
    }
  }

  // Fill all three fields in Hub UI (plus the optional note).
  await viewport(hubCdp, 390, 844);
  await evaluate(hubCdp, `(() => {
    const select = document.querySelector('[data-ag-question][data-ag-kind="choice"]');
    select.value = 'v:0';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    const radio = document.querySelector('[data-ag-question][data-ag-kind="boolean"] input[value="__true"]');
    radio.click();
    const textarea = document.querySelector('[data-ag-question][data-ag-kind="text"]');
    textarea.value = ${JSON.stringify(NOTE_TEXT)};
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    const note = document.querySelector('#approval-note');
    note.value = ${JSON.stringify(HUB_NOTE_TEXT)};
    note.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await sleep(200);
  hubSnap = await hubSnapshot(hubCdp);
  assert.equal(hubSnap.choiceValue, 'v:0');
  assert.equal(hubSnap.textareaValue, NOTE_TEXT);
  assert.equal(hubSnap.noteValue, HUB_NOTE_TEXT);
  assert.equal(hubSnap.radios.find((entry) => entry.value === '__true')?.checked, true);
  assert.equal(hubSnap.progress, '已填 3/3 · 已全部填写', hubSnap.progress);
  assert.ok(hubSnap.errors.every((entry) => !entry.error && !entry.invalid), JSON.stringify(hubSnap.errors));
  evidence.hub.interaction.completeDraft = hubSnap;

  // Record outgoing /decide request bodies so the evidence proves the conflict
  // request uses v1 and the retry after the v2 refresh uses expectedVersion v2
  // with a freshly rotated decisionId.
  await evaluate(hubCdp, `(() => {
    if (!window.__agDecideLog) {
      const originalFetch = window.fetch.bind(window);
      window.__agDecideLog = [];
      window.fetch = (input, init) => {
        try {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.includes('/decide') && init && typeof init.body === 'string') {
            window.__agDecideLog.push(JSON.parse(init.body));
          }
        } catch { /* ignore logging errors */ }
        return originalFetch(input, init);
      };
    }
    return true;
  })()`);

  // Version conflict in Hub: sync a newer pending v2 snapshot; UI still holds v1.
  hubApprovalVersion = 2;
  hubApproval = { ...hubApproval, version: 2, updatedAt: Date.now() };
  const syncV2 = await syncEvents([{ type: 'approval.upsert', roomId: HUB_ROOM_ID, approval: hubApproval }]);
  assert.equal(syncV2.accepted, 1);
  await evaluate(hubCdp, `(() => { document.querySelector('#ag-submit').click(); return true; })()`);
  await waitFor(async () => {
    const value = await hubSnapshot(hubCdp);
    return value && value.notice.includes('草稿已保留') && value.noticeKind.includes('error') ? value : null;
  }, 10_000, 'Hub version-conflict feedback');
  hubSnap = await hubSnapshot(hubCdp);
  assert.equal(hubSnap.choiceValue, 'v:0', 'Hub choice draft survives version failure');
  assert.equal(hubSnap.textareaValue, NOTE_TEXT, 'Hub text draft survives version failure');
  assert.equal(hubSnap.noteValue, HUB_NOTE_TEXT, 'Hub note survives version failure');
  assert.equal(hubSnap.radios.find((entry) => entry.value === '__true')?.checked, true, 'Hub boolean draft survives version failure');
  assert.equal(hubSnap.progress, '已填 3/3 · 已全部填写');
  assert.ok(hubSnap.notice.includes('草稿已保留'), hubSnap.notice);
  const decideLogAfterConflict = await evaluate(hubCdp, 'window.__agDecideLog');
  assert.equal(decideLogAfterConflict.length, 1, 'One conflict /decide request recorded');
  assert.equal(decideLogAfterConflict[0].expectedVersion, 1, 'Conflict submit targets the loaded v1');
  // Wait for the 6s poll to refresh the selected entity to v2. The group draft is
  // keyed by node/room/approval id (not by version), so the filled answers, note
  // and version-conflict notice must all survive the refresh.
  await waitFor(async () => evaluate(hubCdp, `(() => {
    const meta = document.querySelector('#approval-detail-panel .approval-detail-meta');
    return meta && meta.textContent.includes('版本 v2');
  })()`), 12_000, 'Hub v2 refresh after 409');
  hubSnap = await hubSnapshot(hubCdp);
  const draftAfterV2Refresh = {
    choiceValue: hubSnap.choiceValue,
    textareaValue: hubSnap.textareaValue,
    booleanChecked: hubSnap.radios.find((entry) => entry.value === '__true')?.checked === true,
    noteValue: hubSnap.noteValue,
    progress: hubSnap.progress,
    notice: hubSnap.notice,
    noticeKind: hubSnap.noticeKind,
  };
  const draftSurvivedV2Refresh = draftAfterV2Refresh.choiceValue === 'v:0'
    && draftAfterV2Refresh.textareaValue === NOTE_TEXT
    && draftAfterV2Refresh.booleanChecked === true
    && draftAfterV2Refresh.noteValue === HUB_NOTE_TEXT
    && draftAfterV2Refresh.progress === '已填 3/3 · 已全部填写';
  assert.equal(draftSurvivedV2Refresh, true, `Hub draft survives v2 refresh: ${JSON.stringify(draftAfterV2Refresh)}`);
  assert.ok(hubSnap.notice.includes('草稿已保留'), `Hub version-conflict notice remains after v2 refresh: ${hubSnap.notice}`);
  assert.ok(hubSnap.noticeKind.includes('error'), `Hub version-conflict notice keeps error style: ${hubSnap.noticeKind}`);
  assert.ok(hubSnap.errors.every((entry) => !entry.error && !entry.invalid), JSON.stringify(hubSnap.errors));
  evidence.hub.interaction.versionConflict = {
    draftSurvivedV2Refresh,
    draftAfterV2Refresh,
    snapshot: hubSnap,
    metrics: await evaluate(hubCdp, hubMetricsScript('hub-version-conflict-390x844')),
  };
  await hubScrollToCard();
  const hubConflictPng = await shot(hubCdp, 'hub-version-conflict-390x844.png');
  assert.deepEqual([hubConflictPng.width, hubConflictPng.height], [390, 844]);
  evidence.hub.screenshots.push(hubConflictPng);
  await evaluate(hubCdp, `(() => {
    const notice = document.querySelector('.approval-submit-status');
    if (notice) notice.scrollIntoView({ block: 'center' });
    return true;
  })()`);
  await sleep(300);
  const conflictNoticeMetrics = await evaluate(hubCdp, hubMetricsScript('hub-version-conflict-390x844-notice'));
  assert.equal(conflictNoticeMetrics.overflowX, false, 'Hub version-conflict notice view overflow at 390');
  assert.equal(conflictNoticeMetrics.notice?.visible, true, 'Hub version-conflict notice visible');
  assert.equal(conflictNoticeMetrics.notice?.inViewport, true, `Hub version-conflict notice in viewport: ${JSON.stringify(conflictNoticeMetrics.notice)}`);
  assert.ok(conflictNoticeMetrics.notice?.text.includes('草稿已保留'), JSON.stringify(conflictNoticeMetrics.notice));
  assert.equal(conflictNoticeMetrics.controls.submit.inViewport, true, 'Hub submit remains reachable in conflict view');
  evidence.hub.interaction.versionConflictNotice = {
    snapshot: await hubSnapshot(hubCdp),
    metrics: conflictNoticeMetrics,
  };
  const hubConflictNoticePng = await shot(hubCdp, 'hub-version-conflict-390x844-notice.png');
  assert.deepEqual([hubConflictNoticePng.width, hubConflictNoticePng.height], [390, 844]);
  evidence.hub.screenshots.push(hubConflictNoticePng);
  log(`Hub version conflict kept draft through 409 and v2 refresh (draftSurvivedV2Refresh=${draftSurvivedV2Refresh})`);

  // Leave the optional notes textarea empty on the successful retry. The Hub
  // request must omit it; the node's accepted read-only snapshot records skipped.
  await evaluate(hubCdp, `(() => {
    const textarea = document.querySelector('[data-ag-question][data-ag-kind="text"]');
    textarea.value = '';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  hubSnap = await hubSnapshot(hubCdp);
  assert.equal(hubSnap.textareaValue, '', 'Hub optional text is blank for successful submit');
  assert.equal(hubSnap.errors.find((entry) => entry.id === 'notes').error, '');
  evidence.hub.interaction.optionalBlankBeforeSubmit = hubSnap;

  // Successful Hub submit: simulate the node picking up the command, syncing the
  // answered snapshot and returning a succeeded command result.
  const hubAnsweredAnswers = [
    { questionId: 'scope', state: 'value', value: 'test' },
    { questionId: 'window', state: 'value', value: true },
    { questionId: 'notes', state: 'skipped' },
  ];
  let nodeWorkRunning = true;
  const nodeWorker = (async () => {
    while (nodeWorkRunning) {
      try {
        const polled = await hubNode(hubPort, hubNodeSecret, 'GET', '/v1/node/commands?wait=0');
        const commands = polled.json?.commands ?? [];
        for (const command of commands) {
          if (command.type !== 'approval.decide') continue;
          await hubNode(hubPort, hubNodeSecret, 'POST', `/v1/node/commands/${encodeURIComponent(command.id)}/ack`, { status: 'running' });
          const commandTime = Date.now();
          const answeredVersion = hubApprovalVersion + 1;
          const submittedAnswers = command.payload?.answers ?? hubAnsweredAnswers;
          const normalizedAnswers = submittedAnswers.some((answer) => answer.questionId === 'notes')
            ? submittedAnswers
            : [...submittedAnswers, { questionId: 'notes', state: 'skipped' }];
          const valueText = '2/3 answered, 1 skipped';
          const answeredApproval = {
            ...hubApproval,
            status: 'answered',
            version: answeredVersion,
            updatedAt: commandTime,
            answers: normalizedAnswers,
            decision: {
              by: { kind: 'remote-admin', handle: 'you' },
              at: commandTime,
              value: valueText,
              answers: normalizedAnswers,
              ...(command.payload?.message ? { message: command.payload.message } : {}),
              source: 'hub',
              ip: '127.0.0.1',
              commandId: command.id,
              decisionId: command.payload?.decisionId ?? 'dec_fixture_hub_053',
            },
            events: [
              ...hubApproval.events,
              { ts: commandTime, kind: 'decided', by: 'you', text: 'Answered from the Hub.' },
            ],
          };
          await hubNode(hubPort, hubNodeSecret, 'POST', '/v1/node/sync', {
            batchId: `batch-${randomBytes(4).toString('hex')}`,
            events: [{ eventId: `evt-${Date.now()}`, seq: answeredVersion + 100, event: { type: 'approval.upsert', roomId: HUB_ROOM_ID, approval: answeredApproval } }],
          });
          hubApproval = answeredApproval;
          hubApprovalVersion = answeredVersion;
          await hubNode(hubPort, hubNodeSecret, 'POST', `/v1/node/commands/${encodeURIComponent(command.id)}/result`, {
            status: 'succeeded',
            result: { approvalId: HUB_PENDING_ID, status: 'answered', version: answeredVersion, decisionId: answeredApproval.decision.decisionId },
          });
        }
      } catch {
        // Retry while the UI waits.
      }
      await sleep(200);
    }
  })();
  await evaluate(hubCdp, `(() => { document.querySelector('#ag-submit').click(); return true; })()`);
  await waitFor(async () => {
    const value = await hubSnapshot(hubCdp);
    return value && value.readonly && value.notice.includes('整组回答已送达') ? value : null;
  }, 20_000, 'Hub answered read-only state');
  nodeWorkRunning = false;
  await nodeWorker;
  await sleep(400);
  hubSnap = await hubSnapshot(hubCdp);
  assert.equal(hubSnap.readonly, true);
  assert.equal(hubSnap.optionsControlCount, 0, 'Hub answered card has no controls');
  assert.equal(hubSnap.questionCount, 3);
  assert.equal(hubSnap.progress, '已回答 2/3 · 1 跳过', hubSnap.progress);
  assert.equal(hubSnap.readonlyAnswers.length, 3);
  assert.deepEqual(hubSnap.readonlyAnswers.map((entry) => entry.text), [SCOPE_LABEL, '是', '已跳过']);
  assert.deepEqual(hubSnap.readonlyAnswers.map((entry) => entry.state), ['value', 'value', 'skipped']);
  assert.equal(hubSnap.readonlyAnswers[0].unsafeNodeCount, 0, 'Hub XSS answer is rendered as literal text');
  assert.equal(await evaluate(hubCdp, 'window.__groupXssHit === true'), false, 'Hub answer XSS handler did not run');
  assert.equal(hubChrome.cdp.events.some((event) => event.method === 'Network.requestWillBeSent'
    && String(event.params?.request?.url || '').includes('/group-xss-probe')), false, 'Hub made no XSS answer request');
  const decideLog = await evaluate(hubCdp, 'window.__agDecideLog');
  assert.equal(decideLog.length, 2, `Hub /decide requests: ${JSON.stringify(decideLog)}`);
  const conflictRequest = decideLog[0];
  const successRequest = decideLog[1];
  assert.equal(conflictRequest.expectedVersion, 1, 'Conflict submit targets loaded v1');
  assert.equal(successRequest.expectedVersion, 2, 'Post-refresh submit uses current approval.version (v2) as expectedVersion');
  assert.notEqual(successRequest.decisionId, conflictRequest.decisionId, 'decisionId rotates when version/answers/note payload changes');
  assert.equal(successRequest.message, HUB_NOTE_TEXT, 'Note is sent with the refreshed submit');
  assert.equal(JSON.stringify(successRequest).includes('ses_'), false, 'Hub decision request contains no session id');
  assert.deepEqual(successRequest.answers, [
    { questionId: 'scope', state: 'value', value: 'test' },
    { questionId: 'window', state: 'value', value: true },
  ], 'Hub omits the blank optional notes answer from /decide');
  evidence.hub.interaction.versionConflict.decideRequests = { conflict: conflictRequest, afterV2Refresh: successRequest };
  evidence.hub.interaction.submit = hubSnap;
  log('Hub one-shot submit delivered via simulated node command; answered card is read-only');

  for (const [width, height] of [[390, 844], [1280, 800]]) {
    await viewport(hubCdp, width, height);
    await hubScrollToCard();
    await sleep(350);
    const view = await evaluate(hubCdp, hubMetricsScript(`hub-answered-${width}x${height}`));
    assert.equal(view.viewport.innerWidth, width);
    assert.equal(view.viewport.innerHeight, height);
    assert.equal(view.overflowX, false, `Hub answered overflow at ${width}`);
    assert.equal(view.group.readonly, true);
    assert.equal(view.optionsControlCount, 0, `Hub answered controls at ${width}`);
    assert.equal(view.group.questionCount, 3);
    assert.equal(view.group.progress, '已回答 2/3 · 1 跳过');
    assert.equal(view.list.itemCount, 1);
    for (const answer of view.readonlyAnswers) {
      assert.equal(answer.visible, true, `Hub readonly answer visible at ${width}`);
      assert.ok(answer.rect.left >= -0.5 && answer.rect.right <= width + 0.5, `Hub readonly answer fits horizontally at ${width}: ${JSON.stringify(answer.rect)}`);
    }
    evidence.hub.answered[`${width}x${height}`] = { snapshot: await hubSnapshot(hubCdp), metrics: view };
    const png = await shot(hubCdp, `hub-answered-${width}x${height}.png`);
    assert.deepEqual([png.width, png.height], [width, height]);
    evidence.hub.screenshots.push(png);
    log(`Hub answered ${width}x${height} captured`);
    if (width === 390 && !view.readonlyAnswers.every((answer) => answer.inViewport)) {
      await evaluate(hubCdp, `(() => {
        const list = [...document.querySelectorAll('#approval-detail-panel .ag-readonly')];
        const last = list[list.length - 1];
        if (last) last.scrollIntoView({ block: 'center' });
        return true;
      })()`);
      await sleep(300);
      const scrolled = await evaluate(hubCdp, hubMetricsScript('hub-answered-390x844-scrolled'));
      assert.equal(scrolled.overflowX, false, 'Hub answered scrolled overflow at 390');
      evidence.hub.answered['390x844-scrolled'] = { snapshot: await hubSnapshot(hubCdp), metrics: scrolled };
      const scrolledPng = await shot(hubCdp, 'hub-answered-390x844-scrolled.png');
      assert.deepEqual([scrolledPng.width, scrolledPng.height], [width, height]);
      evidence.hub.screenshots.push(scrolledPng);
      log('Hub answered 390x844 scrolled (last answer visible) captured');
    }
  }

  await fs.writeFile(path.join(LOGS, 'panel-service.log'), redact(`${serviceLogs.panel.stdout}\n${serviceLogs.panel.stderr}`), 'utf8');
  await fs.writeFile(path.join(LOGS, 'hub.log'), redact(`${serviceLogs.hub.stdout}\n${serviceLogs.hub.stderr}`), 'utf8');
  await writeJson(path.join(METRICS, 'panel-metrics.json'), {
    generatedAt: evidence.generatedAt,
    head: evidence.head,
    viewports: ['480x900', '1280x900'],
    pending: evidence.panel.pending,
    interaction: evidence.panel.interaction,
    answered: evidence.panel.answered,
    screenshots: evidence.panel.screenshots,
  });
  await writeJson(path.join(METRICS, 'hub-metrics.json'), {
    generatedAt: evidence.generatedAt,
    head: evidence.head,
    viewports: ['390x844', '1280x800'],
    pending: evidence.hub.pending,
    interaction: evidence.hub.interaction,
    answered: evidence.hub.answered,
    inbox: evidence.hub.inbox,
    gaps: evidence.hub.gaps ?? [],
    screenshots: evidence.hub.screenshots,
  });
  await writeJson(path.join(METRICS, 'all-metrics.json'), evidence);
  log('wrote metrics JSON files');
} catch (error) {
  await writeJson(path.join(LOGS, 'debug.json'), {
    error: String(error?.stack ?? error),
    serviceLogs: {
      panel: redact(`${serviceLogs.panel.stdout}\n${serviceLogs.panel.stderr}`),
      hub: redact(`${serviceLogs.hub.stdout}\n${serviceLogs.hub.stderr}`),
    },
  }).catch(() => {});
  throw error;
} finally {
  await stopChild(hubChrome?.child);
  await stopChild(hubProcess?.child);
  await stopChild(panelService?.child);
  await stopChild(panelChrome?.child);
  if (harness) await new Promise((resolve) => harness.close(resolve));
  if (host) {
    host.server.closeAllConnections?.();
    await new Promise((resolve) => host.server.close(resolve));
  }
  await logger.dump().catch(() => {});
  await fs.writeFile(path.join(LOGS, 'panel-service.log'), redact(`${serviceLogs.panel.stdout}\n${serviceLogs.panel.stderr}`), 'utf8').catch(() => {});
  await fs.writeFile(path.join(LOGS, 'hub.log'), redact(`${serviceLogs.hub.stdout}\n${serviceLogs.hub.stderr}`), 'utf8').catch(() => {});
  await fs.rm(TMP_ROOT, { recursive: true, force: true }).catch(() => {});
}

console.log('EVIDENCE_CAPTURE_OK');
