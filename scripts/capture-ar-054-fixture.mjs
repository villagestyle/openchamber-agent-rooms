#!/usr/bin/env node
// #54 (0.4.0) candidate UI fixture capture.
//
// Serves the real built Panel (panel/index.html + panel/main.js/main.css inside
// the OpenChamber SDK iframe shim) and the real built Hub page
// (hub/public/index.html with the same single-nonce CSP as hub/main.ts) from a
// loopback-only HTTP server, drives an isolated headless Chrome over CDP, and
// writes real-viewport PNGs + per-shot metrics + a manifest.
//
// All data is synthetic and local. No live Hub, production data, credentials,
// real session IDs (ses_*), real wake calls, or write requests are used.
// Fixture notices are composed from the documented 0.4.0 copy; they are NOT
// proof of the real service text (see the candidate real sample/assertions).
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = path.resolve(process.env.AR_EVIDENCE_DIR || path.join(ROOT, 'ar-054-evidence', 'candidate-0.4.0'));
const SHOTS = path.join(OUTPUT, 'shots');
const METRICS = path.join(OUTPUT, 'metrics');
const LOGS = path.join(OUTPUT, 'logs');
const PROFILE = path.join(os.tmpdir(), 'opencode', `ar054-fixture-${process.pid}`);
const CHROME = process.env.CHROME_PATH
  || path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (value) => JSON.stringify(value).replaceAll('<', '\\u003c');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const clockLabel = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const expect = (condition, message) => { if (!condition) throw new Error(`ASSERT: ${message}`); };

function git(args) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 ? String(result.stdout || '').trim() : '';
}
const CANDIDATE_SHA = process.env.AR_CANDIDATE_SHA || git(['rev-parse', 'HEAD']);
const BRANCH = git(['rev-parse', '--abbrev-ref', 'HEAD']);
const BASE_COMMIT = 'f17d24747977f19e99503df054fd2ccf05913b6d';
const PORCELAIN = git(['status', '--porcelain']).split(/\r?\n/).filter(Boolean);
const DIRTY_OUTSIDE_EVIDENCE = PORCELAIN.filter((line) => !/^\?\?\s+ar-054-evidence\//.test(line));

const PACKAGE_VERSION = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).version;
const PANEL_HTML_SOURCE = await fs.readFile(path.join(ROOT, 'panel/index.html'), 'utf8');
const HUB_HTML_SOURCE = await fs.readFile(path.join(ROOT, 'hub/public/index.html'), 'utf8');
const HUB_SOURCE_SCRIPT_COUNT = (HUB_HTML_SOURCE.match(/<script\b/g) || []).length;
expect(HUB_SOURCE_SCRIPT_COUNT === 1, `hub/public/index.html must contain exactly one <script>, got ${HUB_SOURCE_SCRIPT_COUNT}`);
expect(HUB_HTML_SOURCE.includes('<script>'), 'hub/public/index.html must contain the plain <script> tag for nonce injection');
expect(PANEL_HTML_SOURCE.includes('<head>'), 'panel/index.html must contain <head> for base href injection');

// ---------------------------------------------------------------------------
// Fixture constants and synthetic data
// ---------------------------------------------------------------------------
const ROOM_ID = 'r_fixture_054';
const HUB_ROOM_ID = 'hub_room_054';
const NODE_ID = 'node_fixture';
const DOC_ID = 'd_fixture_054';
const TICKET_ID = 't_fixture_054';
const APPROVAL_ID = 'a_fixture_group_054';
const ROOM_NAME = '0.4.0 验收房间';
const MEMBER_SESSION_PLACEHOLDER = 'fixture-member-opaque'; // deliberately NOT a ses_* marker
const HUB_NONCE = 'fixture-nonce-054';
const HUB_CSP = `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'nonce-${HUB_NONCE}'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;

const PANEL_GUIDANCE = '宿主额度留给用户，agent 协作请走私聊；如用户额度紧张可稍候重试。';
const PANEL_LEGACY_GUIDANCE = '唤醒额度不足时：紧急事项可改为直接私聊对方负责人；非紧急等待自动重试；房间保留工单/文档记录。';
const HUB_GUIDANCE = '宿主额度留给用户，agent 协作走私聊；如用户额度紧张可稍候重试';
const HUB_LEGACY_GUIDANCE = '紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；房间保留工单/文档记录。';

// status -> synthetic snapshot definition. See the candidate state table for
// the full threshold/priority matrix. All values are synthetic.
const STATUS_DEFS = {
  normal:         { snap: 'N', host: 5,  human: 5,  force: 0,  humanLimit: 50, forceLimit: 60, agentUsed: 0,  agentLimit: 0,   roomUsed: 0,  roomLimit: 0,  limited: false, level: 'ok',         queue: 0, reason: null,            next: false },
  warn80:         { snap: 'N', host: 48, human: 40, force: 48, humanLimit: 50, forceLimit: 60, agentUsed: 0,  agentLimit: 0,   roomUsed: 0,  roomLimit: 0,  limited: false, level: 'warn',       queue: 0, reason: null,            next: false },
  boundary:       { snap: 'N', host: 59, human: 49, force: 59, humanLimit: 50, forceLimit: 60, agentUsed: 0,  agentLimit: 0,   roomUsed: 0,  roomLimit: 0,  limited: false, level: 'warn',       queue: 0, reason: null,            next: false },
  'human-full':   { snap: 'N', host: 50, human: 50, force: 56, humanLimit: 50, forceLimit: 60, agentUsed: 0,  agentLimit: 0,   roomUsed: 0,  roomLimit: 0,  limited: false, level: 'warn',       queue: 0, reason: null,            next: false },
  full:           { snap: 'N', host: 60, human: 50, force: 60, humanLimit: 50, forceLimit: 60, agentUsed: 0,  agentLimit: 0,   roomUsed: 0,  roomLimit: 0,  limited: false, level: 'full',       queue: 0, reason: null,            next: true  },
  'limited-early':{ snap: 'N', host: 56, human: 46, force: 56, humanLimit: 50, forceLimit: 60, agentUsed: 0,  agentLimit: 0,   roomUsed: 0,  roomLimit: 0,  limited: true,  level: 'host-limit', queue: 0, reason: null,            next: true  },
  'limited-full': { snap: 'N', host: 60, human: 50, force: 60, humanLimit: 50, forceLimit: 60, agentUsed: 0,  agentLimit: 0,   roomUsed: 0,  roomLimit: 0,  limited: true,  level: 'host-limit', queue: 0, reason: null,            next: true  },
  queued:         { snap: 'N', host: 40, human: 20, force: 20, humanLimit: 50, forceLimit: 60, agentUsed: 0,  agentLimit: 0,   roomUsed: 0,  roomLimit: 0,  limited: false, level: 'warn',       queue: 2, reason: 'send-failed',   next: true  },
  'queued-no-next':{ snap: 'N', host: 40, human: 20, force: 20, humanLimit: 50, forceLimit: 60, agentUsed: 0,  agentLimit: 0,   roomUsed: 0,  roomLimit: 0,  limited: false, level: 'warn',       queue: 2, reason: 'recipient-limit', next: false },
  recovered:      { snap: 'N', host: 12, human: 10, force: 10, humanLimit: 50, forceLimit: 60, agentUsed: 0,  agentLimit: 0,   roomUsed: 0,  roomLimit: 0,  limited: false, level: 'ok',         queue: 0, reason: null,            next: false },
  legacy:         { snap: 'L', host: 24, human: 8,  force: 8,  humanLimit: 10, forceLimit: 10, agentUsed: 80, agentLimit: 100, roomUsed: 32, roomLimit: 40, limited: false, level: 'warn',       queue: 0, reason: null,            next: false },
  unknown:        { snap: 'U', host: 0,  human: 0,  force: 0,  humanLimit: 50, forceLimit: 60, agentUsed: 0,  agentLimit: 0,   roomUsed: 0,  roomLimit: 0,  limited: false, level: 'ok',         queue: 0, reason: null,            next: false },
};

const STATUS_TO_SLUG = {
  normal: 'new-normal',
  warn80: 'new-warn80',
  boundary: 'new-boundary',
  'human-full': 'new-human-full',
  full: 'new-full',
  'limited-early': 'new-limited-early',
  'limited-full': 'new-limited-full',
  queued: 'new-queued',
  'queued-no-next': 'new-queued-no-next',
  recovered: 'new-recovered',
  legacy: 'legacy-ok',
  unknown: 'unknown',
};

const CORE_VIEWPORTS = [[480, 900], [1280, 900]];
const COMPAT_HUB_VIEWPORTS = [[390, 844], [1280, 800]];
const ALL_STATUSES = ['normal', 'warn80', 'boundary', 'human-full', 'full', 'limited-early', 'limited-full', 'queued', 'queued-no-next', 'recovered', 'legacy', 'unknown'];
const COMPAT_HUB_STATUSES = ['normal', 'warn80', 'full', 'limited-early', 'queued', 'recovered', 'legacy', 'unknown'];
const PANEL_DETAIL_STATUSES = ['normal', 'full', 'limited-early', 'queued', 'legacy'];
const READING_SIZES = ['standard', 'large', 'xlarge'];

const BANNED_N = ['agent 100', '本房 40', 'agent 0/0', '本房 0/0', 'agent U/0', '本房 U/0', '全局 agent', '唤醒额度 唤醒额度', '··', '（（', 'NaN', 'undefined', 'null', '10/10', 'Invalid Date'];
const BANNED_L = ['agent 0/0', '本房 0/0', 'agent U/0', '本房 U/0', '唤醒额度 唤醒额度', '··', '（（', 'NaN', 'undefined', 'null', 'Invalid Date'];
const BANNED_U = BANNED_N;
function bannedFor(status) {
  if (status === 'legacy') return BANNED_L;
  if (status === 'unknown') return BANNED_U;
  return BANNED_N;
}

let caseNow = Math.floor(Date.now() / 60000) * 60000;

const makePool = (used, limit) => ({
  used,
  limit,
  remaining: Math.max(0, limit - used),
  percent: limit > 0 ? Math.round((used / limit) * 100) : 0,
  full: limit > 0 && used >= limit,
});

function makeQuota(status, roomId, now) {
  const def = STATUS_DEFS[status];
  if (status === 'unknown') return null;
  const hostTimed = status === 'full' || status === 'limited-early' || status === 'limited-full';
  const queuedTimed = status === 'queued';
  const nextAt = hostTimed || queuedTimed ? now + 10 * 60_000 : null;
  const hostPrompt = {
    used: def.host,
    limit: 60,
    windowMs: 3_600_000,
    remaining: Math.max(0, 60 - def.host),
    nextAt: hostTimed ? nextAt : null,
    resetAt: hostTimed ? nextAt : null,
    limited: def.limited,
    observedLimitAt: def.limited ? now - 5_000 : null,
  };
  const agent = makePool(def.agentUsed, def.agentLimit);
  const human = makePool(def.human, def.humanLimit);
  const force = makePool(def.force, def.forceLimit);
  const totalUsed = def.agentLimit > 0 ? def.agentUsed + def.human + def.force : def.human + def.force;
  const totalLimit = def.agentLimit > 0 ? def.agentLimit + def.humanLimit + def.forceLimit : def.humanLimit + def.forceLimit;
  const roomAgent = makePool(def.roomUsed, def.roomLimit);
  const queueNextAt = queuedTimed ? nextAt : null;
  const roomLevel = def.queue > 0 || (def.agentLimit > 0 && def.roomUsed >= def.roomLimit * 0.8) ? 'warn' : 'ok';
  const queuedBlock = { mentions: def.queue, nextAt: queueNextAt, hostLimited: def.limited, reason: def.queue > 0 ? def.reason : null };
  return {
    asOf: now,
    warnPercent: 80,
    level: def.level,
    overallLevel: def.level,
    hostPrompt,
    pools: { agent, human, force, total: { used: totalUsed, limit: totalLimit } },
    rooms: {
      [roomId]: {
        roomId,
        agent: roomAgent,
        queued: { mentions: def.queue, nextAt: queueNextAt, reasons: def.queue > 0 ? [def.reason] : [] },
        level: roomLevel,
      },
    },
    room: { agent: { used: def.roomUsed, limit: def.roomLimit }, queued: queuedBlock },
    queued: queuedBlock,
    guidance: {
      level: def.level === 'ok' ? 'normal' : (def.level === 'full' || def.level === 'host-limit' ? 'limited' : 'near-limit'),
      text: def.level === 'ok' ? null : (def.agentLimit > 0 ? HUB_LEGACY_GUIDANCE : PANEL_GUIDANCE),
    },
  };
}

function noticeFor(status, now) {
  const when = clockLabel(now + 10 * 60_000);
  switch (status) {
    case 'warn80':
      return `[额度预警] 用户唤醒额度接近上限：用户唤醒额度（宿主 60/h） 48/60（80%）；宿主额度留给用户，agent 协作请走私聊；最早 ${when} 开始释放。宿主额度留给用户，agent 协作请走私聊。`;
    case 'boundary':
      return `[额度预警] 用户唤醒额度接近上限：用户唤醒额度（宿主 60/h） 59/60（98%）；宿主额度留给用户，agent 协作请走私聊；最早 ${when} 开始释放。宿主额度留给用户，agent 协作请走私聊。`;
    case 'human-full':
      return `[额度预警] 用户唤醒额度接近上限：用户提及 50/50；宿主额度留给用户，agent 协作请走私聊；最早 ${when} 开始释放。宿主额度留给用户，agent 协作请走私聊。`;
    case 'full':
      return `[额度预警] 用户唤醒额度已满：用户唤醒额度（宿主 60/h） 60/60（100%）；宿主额度留给用户，agent 协作请走私聊；最早 ${when} 自动重试。宿主额度留给用户，agent 协作请走私聊。`;
    case 'limited-early':
      return `[额度预警] 用户唤醒额度接近上限：用户唤醒额度（宿主 60/h） 56/60（限流）；宿主额度留给用户，agent 协作请走私聊；最早 ${when} 开始释放。宿主额度留给用户，agent 协作请走私聊。`;
    case 'limited-full':
      return `[额度预警] 用户唤醒额度已满：用户唤醒额度（宿主 60/h） 60/60（100%）；宿主额度留给用户，agent 协作请走私聊；最早 ${when} 自动重试。宿主额度留给用户，agent 协作请走私聊。`;
    case 'recovered':
      return '[额度恢复] 用户唤醒额度（宿主）已回落到预警线以下（当前 12/60）。宿主额度留给用户，agent 协作请走私聊。';
    case 'legacy':
      return `[额度预警] 唤醒额度接近上限：全局 agent 80/100；最早 ${when} 开始释放。紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；请在房间保留工单/文档记录。`;
    default:
      return null;
  }
}

function messagesFor(status, now) {
  const notice = noticeFor(status, now);
  const first = notice
    ? { id: 'm_fixture_1', ts: now - 90_000, author: { kind: 'system', handle: 'rooms' }, text: notice, mentions: [], notice: true }
    : { id: 'm_fixture_1', ts: now - 90_000, author: { kind: 'system', handle: 'rooms' }, text: '房间已创建。唤醒额度与成员状态会随本机同步显示。', mentions: [], notice: false };
  return [
    first,
    { id: 'm_fixture_2', ts: now - 60_000, author: { kind: 'agent', handle: 'backend' }, text: '@you 宿主额度留给用户，后续协作走 @backend 私聊；房间记录照常保留。', mentions: ['you'], topic: '额度口径' },
    { id: 'm_fixture_3', ts: now - 30_000, author: { kind: 'user', handle: 'you' }, text: '收到，请把当前只读额度摘要发出来核对。', mentions: [] },
  ];
}

const DOC_CONTENT = [
  '# 0.4.0 验收说明',
  '',
  '本文件用于核对唤醒额度口径、详情分池与 6 列宽表在窄屏和宽屏下的布局。',
  '',
  '## 口径对照表',
  '',
  '| 限制 | 行为 | 作用域 · 时间窗口 · 计数口径 | 用户可见影响 | 误判 · 绕过风险 | 出处 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| 宿主 60/h 共享窗口 | 达到 80% 显示预警，100% 显示已满，429 早退避显示宿主限流 | 宿主 prompt 窗口按最近一小时滚动计数，仅统计面向用户的唤醒请求 | 徽章、详情与 Hub 信号条同步显示剩余次数，排队不等于已送达 | 把 429 早退避写成已满会误导用户等待，需以 limited 标志为准 | 需求 rev2 §3.2 |',
  '| 用户提及 50/h | 80% 预警，100% 仍保留宿主剩余额度 | 仅 human 池，独立于宿主窗口单独计数 | 详情分池展示 40/50 或 50/50，提示稍候重试 | 把 human 50/50 写成全部额度已满会与宿主 50/60 矛盾 | 需求 rev2 §3.3 |',
  '| 审批/优先 60/h | 与用户提及分开计数，Wake now 走 force 池 | force 池按小时滑动窗口独立计算 | 池满时按钮禁用并显示重置时间 | 混用 human 与 force 计数会导致排队原因错位 | 需求 rev2 §3.4 |',
  '| 排队与自动重试 | 显示排队数、原因与最早自动重试时间；缺失时显示未同步 | 按会话待唤醒条目聚合，nextAt 取最早正值 | 面板显示 2 条排队与原因，Hub 只读显示重试时间 | 排队被误读为已送达会隐藏未触达的成员 | 需求 rev2 §3.5 |',
  '| Agent 私聊协作 | off 模式下 agent 池为 0/0，不占宿主额度 | agent 唤醒池停用，协作请走私聊 | 新快照只展示用户唤醒额度与「agent 走私聊」 | 把 0/0 当作耗尽池会误报 agent 0/0 已满 | 需求 rev2 §2.1 |',
  '',
].join('\n');

const docSummary = (roomId, now) => ({
  id: DOC_ID,
  roomId,
  title: '0.4.0 验收说明',
  format: 'markdown',
  summary: '口径对照表与 6 列宽表回归样本',
  createdAt: now - 3_600_000,
  updatedAt: now - 1_800_000,
  author: { kind: 'user', handle: 'you' },
  updatedBy: { kind: 'user', handle: 'you' },
  bytes: Buffer.byteLength(DOC_CONTENT, 'utf8'),
  rev: 1,
});

const TICKET_DESCRIPTION = '核对 Panel 徽章、详情弹窗与 Hub 只读信号条；仅使用本地回环样本数据。';
function ticketSummary(roomId, now) {
  return {
    id: TICKET_ID,
    roomId,
    num: 48,
    title: '验收 0.4.0 唤醒额度只读摘要',
    status: 'doing',
    priority: 'high',
    assignee: { kind: 'agent', handle: 'backend' },
    createdBy: { kind: 'user', handle: 'you' },
    createdAt: now - 5_400_000,
    updatedAt: now - 900_000,
    eventCount: 2,
    lastEvent: { ts: now - 900_000, kind: 'commented', by: { kind: 'agent', handle: 'backend' }, text: '补充页面回归样本与断言' },
  };
}
function ticketDetail(roomId, now) {
  return {
    ...ticketSummary(roomId, now),
    description: TICKET_DESCRIPTION,
    events: [
      { ts: now - 5_400_000, kind: 'created', by: { kind: 'user', handle: 'you' }, text: '创建验收工单' },
      { ts: now - 900_000, kind: 'commented', by: { kind: 'agent', handle: 'backend' }, text: '补充页面回归样本与断言' },
    ],
  };
}

const APPROVAL_QUESTIONS = [
  { id: 'q1', prompt: '宿主额度与 Agent 私聊切分是否按 rev2 口径确认？', kind: 'choice', required: true, allowNA: false, options: [{ value: 'confirm', label: '确认按 rev2 口径' }, { value: 'revise', label: '需要调整' }] },
  { id: 'q2', prompt: '补充说明（可跳过）', kind: 'text', required: false, allowNA: false },
  { id: 'q3', prompt: '是否允许在旧节点继续保留 legacy 回退展示？', kind: 'boolean', required: true, allowNA: true },
];
function approvalSummary(roomId, forHub, now) {
  const base = {
    id: APPROVAL_ID,
    roomId,
    kind: 'inquiry-group',
    status: 'pending',
    title: '验收口径确认（分组质询）',
    options: [],
    requestedBy: { kind: 'agent', handle: 'lead' },
    assignee: { kind: 'user', handle: 'you' },
    expiresAt: now + 3_600_000,
    version: 2,
    createdAt: now - 120_000,
    updatedAt: now - 60_000,
    eventCount: 1,
  };
  if (forHub) {
    return {
      ...base,
      nodeId: NODE_ID,
      roomId: HUB_ROOM_ID,
      nodeName: '回环验收节点',
      roomName: ROOM_NAME,
      questions: APPROVAL_QUESTIONS.map((question) => ({ ...question })),
    };
  }
  return {
    ...base,
    roomName: ROOM_NAME,
    assignee: { kind: 'user', handle: 'you', sessionId: null },
    questions: APPROVAL_QUESTIONS.map((question) => ({ ...question })),
  };
}
function approvalDetail(roomId, forHub, now) {
  const summary = approvalSummary(roomId, forHub, now);
  return {
    ...summary,
    body: '请逐项核对唤醒额度口径、引导文案与 legacy 回退展示，再提交整组回答。',
    answers: [],
    decision: null,
    events: [
      // The Panel approval history renders `event.by` as plain text; the Hub
      // detail does not render approval events.
      forHub
        ? { ts: now - 120_000, kind: 'created', by: { kind: 'agent', handle: 'lead' }, text: '发起分组质询' }
        : { ts: now - 120_000, kind: 'created', by: 'agent @lead', text: '发起分组质询' },
    ],
  };
}

// ---------------------------------------------------------------------------
// Synthetic loopback server
// ---------------------------------------------------------------------------
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const parseCookies = (header) => {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
};

let requestLog = [];
let responseSesHits = 0;
let responseSecretHits = 0;
let responseHubSessionKeyHits = 0;
let lastHubDocMeta = null;

function scanResponseText(text, pathname) {
  const ses = text.match(/ses_[A-Za-z0-9_-]+/g);
  if (ses) responseSesHits += ses.length;
  const secret = text.match(/Bearer\s+[A-Za-z0-9._-]{6,}|sk-[A-Za-z0-9]{10,}|Administrator|C:\\\\Users/g);
  if (secret) responseSecretHits += secret.length;
  if (pathname.startsWith('/v1/')) {
    const keys = text.match(/"sessionId"\s*:/g);
    if (keys) responseHubSessionKeyHits += keys.length;
  }
}
function sendJson(res, value, status = 200) {
  const body = JSON.stringify(value);
  scanResponseText(body, '');
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(body);
}
function sendText(res, text, type, status = 200, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader('content-type', type);
  for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value);
  res.end(text);
}

function panelRoom(status, now) {
  const messages = messagesFor(status, now);
  return {
    id: ROOM_ID,
    name: ROOM_NAME,
    createdAt: now - 86_400_000,
    notify: 'mentions',
    leadSessionId: null,
    members: [{ sessionId: MEMBER_SESSION_PLACEHOLDER, handle: 'backend', joinedAt: now - 86_400_000 }],
    messageCount: messages.length,
    docCount: 1,
    ticketCount: 1,
    pendingApprovals: 1,
    lastMessage: messages[messages.length - 1],
  };
}

function panelState(status, now) {
  const quota = makeQuota(status, ROOM_ID, now);
  const hostPrompt = quota ? quota.hostPrompt : null;
  const agentPool = quota ? quota.pools.agent : { used: 0, limit: 0 };
  const humanPool = quota ? quota.pools.human : { used: 0, limit: 50 };
  const forcePool = quota ? quota.pools.force : { used: 0, limit: 60 };
  const totalPool = quota ? quota.pools.total : { used: 0, limit: 110 };
  const def = STATUS_DEFS[status];
  const pending = def.queue > 0
    ? [{
      roomId: ROOM_ID,
      sessionId: MEMBER_SESSION_PLACEHOLDER,
      handle: 'backend',
      count: 2,
      oldestAt: now - 120_000,
      nextAt: status === 'queued' ? now + 600_000 : 0,
      attempts: 0,
      failed: false,
      held: false,
      reason: def.reason,
      queuedAt: now - 60_000,
      system: false,
      event: null,
      eventId: null,
    }]
    : [];
  return {
    rooms: [panelRoom(status, now)],
    storage: 'local',
    leads: ['backend'],
    leadsDir: null,
    pendingApprovals: 1,
    wake: {
      used: hostPrompt ? hostPrompt.used : 0,
      limit: totalPool.limit,
      resetAt: now + 3_600_000,
      skipped: 0,
      agent: agentPool,
      human: humanPool,
      force: forcePool,
      total: totalPool,
      pending,
      hostPrompt,
      quota,
      limits: {
        agentLimit: agentPool.limit || 0,
        roomLimit: (quota && quota.rooms[ROOM_ID] && quota.rooms[ROOM_ID].agent.limit) || 0,
        hostPromptLimit: 60,
        quotaWarnPercent: 80,
      },
      agentRooms: {
        limit: (quota && quota.rooms[ROOM_ID] && quota.rooms[ROOM_ID].agent.limit) || 0,
        used: { [ROOM_ID]: (quota && quota.rooms[ROOM_ID] && quota.rooms[ROOM_ID].agent.used) || 0 },
      },
    },
  };
}

function hubRoomSummary(status, now) {
  const messages = messagesFor(status, now);
  const quota = makeQuota(status, HUB_ROOM_ID, now);
  return {
    nodeId: NODE_ID,
    roomId: HUB_ROOM_ID,
    name: ROOM_NAME,
    members: [{ handle: 'backend', runtime: 'idle' }, { handle: 'lead', runtime: 'idle' }],
    messageCount: messages.length,
    docCount: 1,
    ticketCount: 1,
    lastMessage: { ...messages[messages.length - 1] },
    quota,
    syncEnabled: true,
    leadHandle: 'lead',
    updatedAt: now,
    leaderStatus: {
      handle: 'lead',
      state: 'reported',
      kind: 'waiting',
      label: '等待验收',
      at: now - 45_000,
      supplement: '已核对 Panel 与 Hub 的只读额度摘要',
      progress: '等待独立复核',
      next: '完成候选验收后进入发布评审',
    },
  };
}

function hubDetail(status, now) {
  const messages = messagesFor(status, now);
  return {
    room: hubRoomSummary(status, now),
    messages,
    docs: [docSummary(HUB_ROOM_ID, now)],
    tickets: [ticketDetail(HUB_ROOM_ID, now)],
  };
}

let serverPort = 0;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const method = req.method || 'GET';
  const pathname = url.pathname;
  const cookies = parseCookies(req.headers.cookie);
  const status = STATUS_DEFS[cookies.fx_scenario] ? cookies.fx_scenario : 'normal';
  const gate = cookies.fx_gate === '1';
  const now = caseNow;
  requestLog.push({ method, path: pathname, query: url.search || '' });

  const send = (value, code = 200) => {
    const body = JSON.stringify(value);
    scanResponseText(body, pathname);
    res.statusCode = code;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(body);
  };

  if (pathname === '/favicon.ico') {
    res.statusCode = 204;
    return res.end();
  }
  if (pathname === '/panel') {
    const themeTokens = {
      background: '#ffffff', elevated: '#f8fafc', foreground: '#18212b', muted: '#64717d', subtle: '#94a3b8',
      border: '#dbe2e8', hover: '#f1f5f9', selection: '#dbeafe', focus: '#2563eb', primary: '#0f766e',
      mutedSurface: '#f4f6f8', elevatedForeground: '#18212b', active: '#e2f3f0', selectionForeground: '#18212b',
      primaryForeground: '#ffffff', primaryText: '#ffffff', successText: '#067647', warningText: '#b54708',
      errorText: '#b42318', infoText: '#175cd3', success: '#067647', warning: '#b54708', error: '#b42318',
      info: '#175cd3', font: 'Arial, sans-serif', fontSize: '14px', mono: 'Consolas, monospace', radius: '8px',
    };
    const wrapper = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body,#app{margin:0;width:100%;height:100%;overflow:hidden}#panel-fixture{position:fixed;inset:0;width:100vw;height:100vh;border:0}</style></head><body><div id="app"></div><script>
      const app=document.querySelector('#app');const frame=document.createElement('iframe');frame.id='panel-fixture';frame.title='Synthetic Agent Rooms Panel';frame.src='/panel-frame';
      window.addEventListener('message',async event=>{const m=event.data;if(event.source!==frame.contentWindow||!m||m.channel!=='openchamber.sdk'||m.v!==1||!m.id)return;let payload={};
        if(m.type==='storage')payload={storage:{op:m.payload.op,found:false}};
        else if(m.type==='service-status')payload={status:'ready'};
        else if(m.type==='service-request'){const p=m.payload;const u=new URL(p.path,location.origin);const r=await fetch(u.pathname+u.search,{method:p.method||'GET'});payload={status:r.status,body:await r.text()};}
        else if(m.type==='workspace-subscribe')payload={};
        frame.contentWindow.postMessage({channel:'openchamber.sdk',v:1,type:'result',id:m.id,ok:true,payload},'*');
        if(m.type==='workspace-subscribe')frame.contentWindow.postMessage({channel:'openchamber.sdk',v:1,type:'workspace',payload:{subscriptionId:m.payload.subscriptionId,snapshot:{kind:m.payload.query.kind,items:[]}}},'*');
      });app.append(frame);
      frame.addEventListener('load',()=>{const tokens=${JSON.stringify(themeTokens)};frame.contentWindow.postMessage({channel:'openchamber.sdk',v:1,type:'ready',payload:{surface:'panel',theme:{mode:'light',tokens},directory:'fixture',session:null,connection:{connected:false,account:''},settings:{},item:null,features:{}}},'*');},{once:true});
    </script></body></html>`;
    return sendText(res, wrapper, 'text/html; charset=utf-8');
  }
  if (pathname === '/panel-frame') {
    const html = PANEL_HTML_SOURCE.replace('<head>', '<head><base href="/">');
    return sendText(res, html, 'text/html; charset=utf-8', 200, { 'cache-control': 'no-store' });
  }
  if (pathname === '/main.css') {
    const body = await fs.readFile(path.join(ROOT, 'panel/main.css'));
    return sendText(res, body, 'text/css; charset=utf-8', 200, { 'cache-control': 'no-store' });
  }
  if (pathname === '/main.js') {
    const body = await fs.readFile(path.join(ROOT, 'panel/main.js'));
    return sendText(res, body, 'text/javascript; charset=utf-8', 200, { 'cache-control': 'no-store' });
  }
  if (pathname === '/hub') {
    const page = HUB_HTML_SOURCE.replace('<script>', `<script nonce="${HUB_NONCE}">`);
    const scriptNonceCount = (page.match(new RegExp(`<script nonce="${HUB_NONCE}">`, 'g')) || []).length;
    expect(scriptNonceCount === 1, `hub nonce injection failed (count ${scriptNonceCount})`);
    lastHubDocMeta = {
      nonce: HUB_NONCE,
      csp: HUB_CSP,
      sourceScriptCount: HUB_SOURCE_SCRIPT_COUNT,
      injectedScriptCount: scriptNonceCount,
      cspHasNonce: HUB_CSP.includes(`script-src 'nonce-${HUB_NONCE}'`),
    };
    return sendText(res, page, 'text/html; charset=utf-8', 200, {
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'content-security-policy': HUB_CSP,
    });
  }
  if (pathname === '/manifest.webmanifest') {
    return send({ name: 'Agent Rooms Fixture Hub', short_name: 'Fixture Hub', start_url: '/hub', display: 'standalone' });
  }
  if (pathname === '/sw.js') {
    return sendText(res, "self.addEventListener('install',()=>{self.skipWaiting();});self.addEventListener('activate',(event)=>{event.waitUntil(self.clients.claim());});", 'text/javascript; charset=utf-8', 200, { 'cache-control': 'no-store' });
  }
  if (pathname === '/apple-touch-icon.png' || pathname === '/icon-192.png' || pathname === '/icon-512.png') {
    return sendText(res, PNG_1X1, 'image/png');
  }

  // Panel (local service) routes.
  if (pathname === '/state') return send(panelState(status, now));
  let match = pathname.match(/^\/rooms\/([^/]+)\/messages$/);
  if (match) {
    const messages = messagesFor(status, now);
    return send({ messages: url.searchParams.has('after') ? [] : messages, lastId: messages[messages.length - 1].id });
  }
  match = pathname.match(/^\/rooms\/([^/]+)\/docs$/);
  if (match) return send({ roomId: ROOM_ID, docs: [docSummary(ROOM_ID, now)] });
  match = pathname.match(/^\/rooms\/([^/]+)\/docs\/([^/]+)$/);
  if (match) {
    if (decodeURIComponent(match[2]) !== DOC_ID) return send({ error: 'doc not found' }, 404);
    return send({ doc: docSummary(ROOM_ID, now), content: DOC_CONTENT });
  }
  match = pathname.match(/^\/rooms\/([^/]+)\/tickets$/);
  if (match) return send({ roomId: ROOM_ID, tickets: [ticketSummary(ROOM_ID, now)], counts: { total: 1, active: 1 } });
  match = pathname.match(/^\/rooms\/([^/]+)\/tickets\/([^/]+)$/);
  if (match) {
    if (decodeURIComponent(match[2]) !== TICKET_ID) return send({ error: 'ticket not found' }, 404);
    return send({ ticket: ticketDetail(ROOM_ID, now) });
  }
  match = pathname.match(/^\/rooms\/([^/]+)\/approvals$/);
  if (match) return send({ roomId: ROOM_ID, approvals: [approvalSummary(ROOM_ID, false, now)] });
  match = pathname.match(/^\/rooms\/([^/]+)\/approvals\/([^/]+)$/);
  if (match) {
    if (decodeURIComponent(match[2]) !== APPROVAL_ID) return send({ error: 'approval not found' }, 404);
    return send({ approval: approvalDetail(ROOM_ID, false, now) });
  }
  if (pathname === '/approvals') return send({ approvals: [approvalSummary(ROOM_ID, false, now)], counts: { pending: 1, total: 1 } });
  if (pathname === '/status' || pathname === '/hub/admin/status') return send({ sessions: [], configured: false, connected: false });

  // Hub remote routes.
  if (pathname.startsWith('/v1/')) {
    if (method !== 'GET') return send({ error: 'synthetic fixture is read-only' }, 405);
    if (gate) return send({ error: 'Sign in to the Hub.' }, 401);
    if (pathname === '/v1/auth/session') return send({ csrf: 'synthetic-only', ticketWrites: false, expiresAt: now + 12 * 3_600_000 });
    if (pathname === '/v1/admin/nodes') return send({ nodes: [{ id: NODE_ID, name: '回环验收节点', status: 'online', lastSeenAt: now - 5_000 }] });
    if (pathname === '/v1/admin/rooms') return send({ rooms: [hubRoomSummary(status, now)] });
    if (pathname === '/v1/admin/approvals') {
      const approval = approvalSummary(HUB_ROOM_ID, true, now);
      if (url.searchParams.get('status') === 'pending') return send({ approvals: [approval] });
      return send({ approvals: [approval], pendingCount: 1 });
    }
    match = pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)$/);
    if (match) return send(hubDetail(status, now));
    match = pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/docs\/([^/]+)$/);
    if (match) {
      if (decodeURIComponent(match[3]) !== DOC_ID) return send({ error: 'doc not found' }, 404);
      return send({ doc: docSummary(HUB_ROOM_ID, now), content: DOC_CONTENT });
    }
    match = pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals$/);
    if (match) return send({ approvals: [approvalSummary(HUB_ROOM_ID, true, now)], pendingCount: 1 });
    match = pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals\/([^/]+)$/);
    if (match) {
      if (decodeURIComponent(match[3]) !== APPROVAL_ID) return send({ error: 'approval not found' }, 404);
      return send({ approval: approvalDetail(HUB_ROOM_ID, true, now) });
    }
    return send({ error: 'not found' }, 404);
  }
  if (method !== 'GET') return send({ error: 'synthetic fixture is read-only' }, 405);
  res.statusCode = 404;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.end('not found');
});
serverPort = await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const baseUrl = `http://127.0.0.1:${serverPort}`;

// ---------------------------------------------------------------------------
// Page-side metric collectors (serialized into Runtime.evaluate)
// ---------------------------------------------------------------------------
function collectPanelMetric(opts) {
  const d = document.querySelector('#panel-fixture')?.contentDocument;
  const w = d?.defaultView;
  if (!d || !w) return { missingFrame: true };
  const rectOf = (node) => {
    if (!node) return null;
    const r = node.getBoundingClientRect();
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), width: +r.width.toFixed(1), height: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1) };
  };
  const visible = (node) => {
    if (!node) return false;
    const r = node.getBoundingClientRect();
    const style = w.getComputedStyle(node);
    return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const el = d.querySelector('.quota-bar');
  const badge = d.querySelector('.quota-badge-text');
  const stateEl = d.querySelector('.quota-state');
  const guidance = d.querySelector('.quota-guidance');
  const detailsBtn = d.querySelector('.quota-details-btn');
  const chip = d.querySelector('.wake-chip');
  const banner = d.querySelector('.wake-banner');
  const noticeNode = d.querySelector('.msg.notice');
  const systemNode = d.querySelector('.msg.system');
  const layer = d.querySelector('#quota-layer');
  const dlg = d.querySelector('.quota-dialog');
  const body = d.querySelector('.quota-dialog-body');
  const docBody = d.querySelector('#doc-content');
  const docText = docBody ? docBody.innerText : '';
  const bodyText = d.body ? d.body.innerText : '';
  const scanText = docText ? bodyText.split(docText).join('') : bodyText;
  const html = d.documentElement ? d.documentElement.outerHTML : '';
  const clone = d.documentElement.cloneNode(true);
  clone.querySelectorAll('script,style,noscript').forEach((node) => node.remove());
  // User-authored document bodies are content, not product copy. They are
  // excluded from the copy/residue scan so a doc may discuss terms like 0/0.
  clone.querySelectorAll('#doc-content').forEach((node) => node.remove());
  const markup = clone.outerHTML;
  const attrs = Array.from(d.querySelectorAll('[aria-label],[title]')).map((node) => `${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`).join('\n');
  const scopeText = `${scanText}\n${attrs}\n${markup}`;
  const bannedHits = (opts.banned || []).filter((token) => scopeText.includes(token));
  if (/排队[^。\n]{0,80}排队/.test(scanText)) bannedHits.push('排队…排队');
  const quotaRect = rectOf(el);
  let detail = { visible: false };
  if (layer && !layer.classList.contains('hidden') && dlg) {
    const rows = Array.from(d.querySelectorAll('.quota-detail-row')).map((row) => ({
      label: row.querySelector('.quota-detail-label')?.textContent || '',
      value: row.querySelector('.quota-detail-value')?.textContent || '',
    }));
    const scrollEl = [dlg, body].find((node) => node && node.scrollHeight > node.clientHeight + 1) || null;
    const dlgRect = rectOf(dlg);
    const visibleInDialog = (node) => {
      const r = rectOf(node);
      if (!r || !dlgRect) return false;
      return r.y >= dlgRect.y - 1 && r.bottom <= dlgRect.bottom + 1 && r.x >= dlgRect.x - 1 && r.right <= dlgRect.right + 1;
    };
    const labelledBy = dlg.getAttribute('aria-labelledby');
    const labelNode = labelledBy ? d.getElementById(labelledBy) : null;
    const lastRow = d.querySelector('.quota-detail-row:last-of-type');
    const limitNode = d.querySelector('.quota-detail-limit');
    const detailGuidanceNode = d.querySelector('.quota-detail-guidance');
    const lastContent = detailGuidanceNode || limitNode || lastRow;
    detail = {
      visible: visible(dlg),
      isSheet: dlg.classList.contains('is-sheet'),
      tag: dlg.tagName,
      role: dlg.getAttribute('role'),
      ariaModal: dlg.getAttribute('aria-modal'),
      ariaLabelledby: labelledBy,
      accessibleName: labelNode ? labelNode.textContent : '',
      title: d.querySelector('#quota-dialog-title')?.textContent || '',
      statusLabel: d.querySelector('.quota-dialog .quota-state')?.textContent || '',
      text: body ? body.innerText : dlg.innerText,
      rows,
      limitLine: limitNode ? limitNode.textContent : '',
      detailGuidance: detailGuidanceNode ? detailGuidanceNode.textContent : '',
      rect: dlgRect,
      scroll: scrollEl
        ? { element: scrollEl === dlg ? '.quota-dialog' : '.quota-dialog-body', scrollTop: scrollEl.scrollTop, scrollHeight: scrollEl.scrollHeight, clientHeight: scrollEl.clientHeight, scrollable: true }
        : { element: null, scrollTop: 0, scrollHeight: body ? body.scrollHeight : 0, clientHeight: body ? body.clientHeight : 0, scrollable: false },
      lastRowRect: rectOf(lastRow),
      limitLineRect: rectOf(limitNode),
      detailGuidanceRect: rectOf(detailGuidanceNode),
      lastRowInDialog: visibleInDialog(lastRow),
      limitLineInDialog: limitNode ? visibleInDialog(limitNode) : null,
      detailGuidanceInDialog: detailGuidanceNode ? visibleInDialog(detailGuidanceNode) : null,
      lastContentInDialog: lastContent ? visibleInDialog(lastContent) : null,
      closeBtn: rectOf(d.querySelector('.quota-dialog-close')),
      activeElementClass: d.activeElement ? d.activeElement.className : '',
      activeElementAria: d.activeElement ? (d.activeElement.getAttribute ? (d.activeElement.getAttribute('aria-label') || '') : '') : '',
    };
  }
  return {
    documentOverflowX: d.documentElement.scrollWidth > w.innerWidth + 1,
    innerWidth: w.innerWidth,
    innerHeight: w.innerHeight,
    quota: el ? {
      text: badge ? badge.textContent : el.innerText,
      fullText: el.innerText,
      stateLabel: stateEl ? stateEl.textContent : '',
      stateLabelHidden: stateEl ? stateEl.classList.contains('hidden') : true,
      stateLabelLevel: stateEl ? (stateEl.dataset.level || null) : null,
      state: el.dataset.level || null,
      tone: el.dataset.level || null,
      tag: el.tagName,
      role: el.getAttribute('role'),
      inViewport: Boolean(quotaRect && quotaRect.x >= -1 && quotaRect.y >= -1 && quotaRect.right <= w.innerWidth + 1 && quotaRect.bottom <= w.innerHeight + 1),
      rect: quotaRect,
      aria: detailsBtn ? detailsBtn.getAttribute('aria-label') : null,
      ariaExpanded: detailsBtn ? detailsBtn.getAttribute('aria-expanded') : null,
      detailsBtnAriaLabel: detailsBtn ? detailsBtn.getAttribute('aria-label') : null,
      detailsBtnRole: detailsBtn ? (detailsBtn.getAttribute('role') || 'button') : null,
      interactiveCount: el.querySelectorAll('button,a,input,select,[onclick],[tabindex]').length,
    } : null,
    controls: {
      detailsBtn: rectOf(detailsBtn),
      closeBtn: rectOf(d.querySelector('.quota-dialog-close')),
      wakeChip: chip && !chip.classList.contains('hidden') && visible(chip) ? { text: chip.textContent, title: chip.title, rect: rectOf(chip) } : null,
      wakeBanner: banner && !banner.classList.contains('hidden') && visible(banner) ? {
        text: d.querySelector('.wake-banner-text')?.textContent || '',
        buttonText: d.querySelector('.wake-banner .wake-now')?.textContent || '',
        rect: rectOf(banner),
      } : null,
    },
    guidance: guidance ? {
      text: guidance.textContent,
      hidden: guidance.classList.contains('hidden') || !visible(guidance),
      role: guidance.getAttribute('role'),
      rect: rectOf(guidance),
    } : null,
    notice: noticeNode ? { text: noticeNode.innerText, visible: visible(noticeNode), isNotice: true, rect: rectOf(noticeNode) }
      : (systemNode ? { text: systemNode.innerText, visible: visible(systemNode), isNotice: false, rect: rectOf(systemNode) } : null),
    messageCount: d.querySelectorAll('.msg').length,
    mentionCount: d.querySelectorAll('.mention').length,
    detail,
    sessionIdMatchCount: (html.match(/ses_[A-Za-z0-9_-]+/g) || []).length + (bodyText.match(/ses_[A-Za-z0-9_-]+/g) || []).length,
    secretPatternHitCount: (scopeText.match(/Bearer\s+[A-Za-z0-9._-]{6,}|sk-[A-Za-z0-9]{10,}|Administrator|C:\\\\Users/g) || []).length,
    inlineEventAttrCount: d.querySelectorAll('[onclick],[onload],[onerror],[onmouseover],[onsubmit]').length,
    scriptCount: Array.from(d.scripts).length,
    bannedHits,
    readingSize: d.querySelector('.app') ? (d.querySelector('.app').dataset.readingSize || null) : null,
    canvasFontSize: (() => { const node = d.querySelector('.msg .bubble, .msg .text'); return node ? w.getComputedStyle(node).fontSize : null; })(),
    topbarRect: rectOf(d.querySelector('.topbar')),
    appScrollWidth: d.documentElement.scrollWidth,
    appClientWidth: d.documentElement.clientWidth,
  };
}

function collectHubMetric(opts) {
  const d = document;
  const w = window;
  const rectOf = (node) => {
    if (!node) return null;
    const r = node.getBoundingClientRect();
    return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), width: +r.width.toFixed(1), height: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1) };
  };
  const visible = (node) => {
    if (!node) return false;
    const r = node.getBoundingClientRect();
    const style = w.getComputedStyle(node);
    return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const sig = d.querySelector('.quota-signal');
  const guidance = d.querySelector('#room-quota-guidance');
  const noticeNode = d.querySelector('#messages .msg.system.notice');
  const systemNode = d.querySelector('#messages .msg.system');
  const login = d.querySelector('#login');
  const app = d.querySelector('#app');
  const docBody = d.querySelector('#doc-view .doc-body');
  const docText = docBody ? docBody.innerText : '';
  const bodyText = d.body ? d.body.innerText : '';
  const scanText = docText ? bodyText.split(docText).join('') : bodyText;
  const html = d.documentElement ? d.documentElement.outerHTML : '';
  const clone = d.documentElement.cloneNode(true);
  clone.querySelectorAll('script,style,noscript').forEach((node) => node.remove());
  clone.querySelectorAll('#doc-view .doc-body').forEach((node) => node.remove());
  const markup = clone.outerHTML;
  const attrs = Array.from(d.querySelectorAll('[aria-label],[title]')).map((node) => `${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`).join('\n');
  const scopeText = `${scanText}\n${attrs}\n${markup}`;
  const bannedHits = (opts.banned || []).filter((token) => scopeText.includes(token));
  if (/排队[^。\n]{0,80}排队/.test(scanText)) bannedHits.push('排队…排队');
  const scripts = Array.from(d.scripts);
  const sigRect = rectOf(sig);
  const guidanceRect = rectOf(guidance);
  return {
    documentOverflowX: d.documentElement.scrollWidth > w.innerWidth + 1,
    innerWidth: w.innerWidth,
    innerHeight: w.innerHeight,
    quota: sig ? {
      text: sig.innerText.replace(/\s+/g, ' ').trim(),
      textRaw: sig.textContent,
      html: sig.innerHTML,
      state: sig.dataset.state || null,
      tone: sig.dataset.tone || null,
      tag: sig.tagName,
      role: sig.getAttribute('role'),
      aria: sig.getAttribute('aria-label'),
      title: sig.title,
      rect: sigRect,
      inViewport: Boolean(sigRect && sigRect.x >= -1 && sigRect.y >= -1 && sigRect.right <= w.innerWidth + 1 && sigRect.bottom <= w.innerHeight + 1),
      interactiveCount: sig.querySelectorAll('button,a,input,select,textarea,[onclick],[tabindex],[role="button"]').length,
      childTags: Array.from(sig.children).map((node) => node.tagName),
    } : null,
    guidance: guidance ? {
      text: guidance.textContent,
      hidden: guidance.classList.contains('hidden') || !visible(guidance),
      role: guidance.getAttribute('role'),
      state: guidance.dataset.state || null,
      tag: guidance.tagName,
      rect: guidanceRect,
      inViewport: Boolean(guidanceRect && guidanceRect.x >= -1 && guidanceRect.y >= -1 && guidanceRect.right <= w.innerWidth + 1 && guidanceRect.bottom <= w.innerHeight + 1),
      interactiveCount: guidance.querySelectorAll('button,a,input,select,textarea,[onclick],[tabindex],[role="button"]').length,
    } : null,
    notice: noticeNode ? { text: noticeNode.innerText, visible: visible(noticeNode), isNotice: true, rect: rectOf(noticeNode) }
      : (systemNode ? { text: systemNode.innerText, visible: visible(systemNode), isNotice: false, rect: rectOf(systemNode) } : null),
    messageCount: d.querySelectorAll('#messages .msg').length,
    mentionCount: d.querySelectorAll('#messages .mention').length,
    sidebarRoomCount: d.querySelectorAll('.room-btn').length,
    appVisible: Boolean(app && !app.classList.contains('hidden')),
    loginVisible: Boolean(login && !login.classList.contains('hidden') && visible(login)),
    gate: {
      appHidden: Boolean(app && app.classList.contains('hidden')),
      loginVisible: visible(login),
      loginTitle: login ? (login.querySelector('h1')?.textContent || '') : '',
      loginText: login ? login.innerText : '',
      quotaSignalPresent: Boolean(sig),
      sidebarRoomCount: d.querySelectorAll('.room-btn').length,
      approvalEntryHidden: Boolean(d.querySelector('#approvals-open')?.classList.contains('hidden')),
      roomName: d.querySelector('#room-name') ? d.querySelector('#room-name').textContent : '',
      tokenValue: d.querySelector('#token') ? d.querySelector('#token').value : '',
    },
    scripts: {
      count: scripts.length,
      inlineCount: scripts.filter((node) => !node.src).length,
      externalSrc: scripts.filter((node) => node.src).map((node) => node.getAttribute('src')),
      nonceAttrs: scripts.map((node) => node.getAttribute('nonce') || ''),
      nonceProps: scripts.map((node) => node.nonce || ''),
    },
    inlineEventAttrCount: d.querySelectorAll('[onclick],[onload],[onerror],[onmouseover],[onsubmit]').length,
    readingSize: d.documentElement ? d.documentElement.getAttribute('data-reading-size') : null,
    canvasFontSize: (() => { const node = d.querySelector('#messages .msg .bubble, #messages .msg .text, #messages .bubble'); return node ? w.getComputedStyle(node).fontSize : null; })(),
    activeTab: d.querySelector('.tab.active') ? d.querySelector('.tab.active').dataset.tab : null,
    sessionIdMatchCount: (html.match(/ses_[A-Za-z0-9_-]+/g) || []).length + (bodyText.match(/ses_[A-Za-z0-9_-]+/g) || []).length,
    secretPatternHitCount: (scopeText.match(/Bearer\s+[A-Za-z0-9._-]{6,}|sk-[A-Za-z0-9]{10,}|Administrator|C:\\\\Users/g) || []).length,
    bannedHits,
    topbarRect: rectOf(d.querySelector('.top')),
    appScrollWidth: d.documentElement.scrollWidth,
    appClientWidth: d.documentElement.clientWidth,
    scrollState: {
      windowY: w.scrollY || 0,
      htmlTop: d.documentElement.scrollTop || 0,
      bodyTop: d.body ? d.body.scrollTop : 0,
      scrolled: Array.from(d.querySelectorAll('*'))
        .filter((node) => node.scrollTop > 0)
        .map((node) => ({ tag: node.tagName, id: node.id || '', cls: String(node.className || '').slice(0, 60), top: Math.round(node.scrollTop) }))
        .slice(0, 12),
    },
  };
}

function collectPanelDocs() {
  const d = document.querySelector('#panel-fixture').contentDocument;
  const w = d.defaultView;
  const overlay = d.querySelector('#doc-overlay');
  const content = d.querySelector('#doc-content');
  const tables = Array.from(d.querySelectorAll('#doc-content table'));
  const wraps = Array.from(d.querySelectorAll('#doc-content .md-table-wrap'));
  const wrap = wraps[0] || null;
  const table = tables[0] || null;
  const p = d.querySelector('#doc-content .md-p');
  return {
    kind: 'docs',
    overlayVisible: Boolean(overlay && !overlay.classList.contains('hidden')),
    docTitle: d.querySelector('#doc-title') ? d.querySelector('#doc-title').textContent : '',
    docMeta: d.querySelector('#doc-meta') ? d.querySelector('#doc-meta').textContent : '',
    docListCount: d.querySelectorAll('#doc-list .doc-row').length,
    tableCount: tables.length,
    wrapCount: wraps.length,
    tableColsClass: table ? table.className : '',
    dataCols: table ? table.getAttribute('data-cols') : null,
    tableRect: table ? (() => { const r = table.getBoundingClientRect(); return { width: +r.width.toFixed(1), height: +r.height.toFixed(1) }; })() : null,
    wrapRect: wrap ? (() => { const r = wrap.getBoundingClientRect(); return { width: +r.width.toFixed(1), height: +r.height.toFixed(1) }; })() : null,
    wrapScrollWidth: wrap ? wrap.scrollWidth : 0,
    wrapClientWidth: wrap ? wrap.clientWidth : 0,
    canScrollX: Boolean(wrap && wrap.scrollWidth > wrap.clientWidth + 1),
    docFontSize: p ? w.getComputedStyle(p).fontSize : null,
    docTextStart: content ? content.innerText.slice(0, 400) : '',
    readingSize: d.querySelector('.app') ? d.querySelector('.app').dataset.readingSize : null,
  };
}

function collectPanelTickets() {
  const d = document.querySelector('#panel-fixture').contentDocument;
  const overlay = d.querySelector('#ticket-overlay');
  return {
    kind: 'tickets',
    listCount: d.querySelectorAll('#ticket-list .ticket-row').length,
    overlayVisible: Boolean(overlay && !overlay.classList.contains('hidden')),
    title: d.querySelector('#ticket-title') ? d.querySelector('#ticket-title').textContent : '',
    meta: d.querySelector('#ticket-meta') ? d.querySelector('#ticket-meta').textContent : '',
    descriptionText: d.querySelector('#ticket-description') ? d.querySelector('#ticket-description').innerText : '',
    historyText: d.querySelector('#ticket-history') ? d.querySelector('#ticket-history').innerText : '',
    historyCount: d.querySelectorAll('#ticket-history .ticket-event').length,
    overlayTextStart: overlay ? overlay.innerText.slice(0, 600) : '',
  };
}

function collectPanelApprovals() {
  const d = document.querySelector('#panel-fixture').contentDocument;
  const overlay = d.querySelector('#approvals-overlay');
  const detail = d.querySelector('#approval-detail');
  return {
    kind: 'approvals',
    overlayVisible: Boolean(overlay && !overlay.classList.contains('hidden')),
    inboxVisible: Boolean(d.querySelector('#approvals-inbox') && !d.querySelector('#approvals-inbox').classList.contains('hidden')),
    summary: d.querySelector('#approvals-summary') ? d.querySelector('#approvals-summary').textContent : '',
    rowCount: d.querySelectorAll('#approval-list .approval-row').length,
    firstRowText: d.querySelector('#approval-list .approval-row') ? d.querySelector('#approval-list .approval-row').innerText : '',
    detailHidden: Boolean(detail && detail.classList.contains('hidden')),
  };
}

function collectPanelApprovalGroup() {
  const d = document.querySelector('#panel-fixture').contentDocument;
  const overlay = d.querySelector('#approvals-overlay');
  const detail = d.querySelector('#approval-detail');
  const questions = Array.from(d.querySelectorAll('#approval-detail .approval-question'));
  return {
    kind: 'approval-group',
    overlayVisible: Boolean(overlay && !overlay.classList.contains('hidden')),
    detailVisible: Boolean(detail && !detail.classList.contains('hidden')),
    title: d.querySelector('#approval-detail-title') ? d.querySelector('#approval-detail-title').textContent : '',
    chip: d.querySelector('#approval-detail-chip') ? d.querySelector('#approval-detail-chip').textContent : '',
    meta: d.querySelector('#approval-detail-meta') ? d.querySelector('#approval-detail-meta').innerText : '',
    bodyText: d.querySelector('#approval-detail-body') ? d.querySelector('#approval-detail-body').innerText : '',
    progress: d.querySelector('.approval-group-progress') ? d.querySelector('.approval-group-progress').textContent : '',
    questionCount: questions.length,
    kinds: questions.map((node) => node.dataset.questionKind || ''),
    questionIds: questions.map((node) => node.dataset.questionId || ''),
    flags: questions.map((node) => Array.from(node.querySelectorAll('.approval-flag')).map((flag) => flag.textContent)),
    controlTags: questions.map((node) => {
      const control = node.querySelector('select, textarea, input, .approval-boolean, .approval-question-controls');
      return control ? control.tagName : null;
    }),
    submitText: d.querySelector('[data-group-submit]') ? d.querySelector('[data-group-submit]').textContent : '',
    detailTextStart: detail ? detail.innerText.slice(0, 800) : '',
  };
}

function collectHubTickets() {
  const d = document;
  const ticket = d.querySelector('#tickets .ticket[data-ticket]');
  const readonly = d.querySelector('#tickets-readonly-badge');
  const newTicket = d.querySelector('#new-ticket');
  const pane = d.querySelector('#pane-tickets');
  return {
    kind: 'tickets',
    activeTab: d.querySelector('.tab.active') ? d.querySelector('.tab.active').dataset.tab : null,
    paneVisible: Boolean(pane && !pane.classList.contains('hidden')),
    ticketCount: d.querySelectorAll('#tickets .ticket[data-ticket]').length,
    title: ticket ? (ticket.querySelector('h3') ? ticket.querySelector('h3').textContent : '') : '',
    numText: ticket ? (ticket.querySelector('.num') ? ticket.querySelector('.num').textContent : '') : '',
    descriptionText: ticket ? (ticket.querySelector('p') ? ticket.querySelector('p').textContent : '') : '',
    historySummary: ticket ? (ticket.querySelector('summary') ? ticket.querySelector('summary').textContent : '') : '',
    historyEvents: ticket ? ticket.querySelectorAll('.event').length : 0,
    pills: ticket ? Array.from(ticket.querySelectorAll('.pill')).map((node) => node.textContent) : [],
    readonlyBadgeVisible: Boolean(readonly && !readonly.classList.contains('hidden')),
    newTicketHidden: Boolean(newTicket && newTicket.classList.contains('hidden')),
    paneTextStart: pane ? pane.innerText.slice(0, 600) : '',
  };
}

function collectHubDocs() {
  const d = document;
  const view = d.querySelector('#doc-view');
  const body = d.querySelector('#doc-view .doc-body');
  const tables = Array.from(d.querySelectorAll('#doc-view .doc-body table'));
  const wraps = Array.from(d.querySelectorAll('#doc-view .doc-body .md-table-wrap'));
  const wrap = wraps[0] || null;
  const table = tables[0] || null;
  const p = d.querySelector('#doc-view .doc-body .md-p');
  const pane = d.querySelector('#pane-docs');
  return {
    kind: 'docs',
    activeTab: d.querySelector('.tab.active') ? d.querySelector('.tab.active').dataset.tab : null,
    paneVisible: Boolean(pane && !pane.classList.contains('hidden')),
    docListCount: d.querySelectorAll('#doc-list .doc-item[data-doc]').length,
    docTitle: view && view.querySelector('h2') ? view.querySelector('h2').textContent : '',
    docMeta: view && view.querySelector('.meta') ? view.querySelector('.meta').textContent : '',
    bodyPresent: Boolean(body),
    tableCount: tables.length,
    wrapCount: wraps.length,
    tableColsClass: table ? table.className : '',
    dataCols: table ? table.getAttribute('data-cols') : null,
    wrapScrollWidth: wrap ? wrap.scrollWidth : 0,
    wrapClientWidth: wrap ? wrap.clientWidth : 0,
    canScrollX: Boolean(wrap && wrap.scrollWidth > wrap.clientWidth + 1),
    docFontSize: p ? d.defaultView.getComputedStyle(p).fontSize : null,
    bodyTextStart: body ? body.innerText.slice(0, 400) : '',
  };
}

function collectHubApprovals() {
  const d = document;
  const approvals = d.querySelector('#approvals');
  const room = d.querySelector('#room');
  const app = d.querySelector('#app');
  const hint = d.querySelector('#push-hint');
  const enable = d.querySelector('#push-enable');
  return {
    kind: 'approvals',
    approvalsVisible: Boolean(approvals && !approvals.classList.contains('hidden')),
    detailOpen: Boolean(approvals && approvals.classList.contains('detail-open')),
    roomHidden: Boolean(room && room.classList.contains('hidden')),
    appClass: app ? app.className : '',
    headCount: d.querySelector('#approvals-head-count') ? d.querySelector('#approvals-head-count').textContent : '',
    listCount: d.querySelectorAll('#approval-list .approval-item[data-approval]').length,
    firstItemText: d.querySelector('#approval-list .approval-item') ? d.querySelector('#approval-list .approval-item').innerText : '',
    detailPanelText: d.querySelector('#approval-detail-panel') ? d.querySelector('#approval-detail-panel').innerText.slice(0, 300) : '',
    pushHintHidden: Boolean(hint && hint.classList.contains('hidden')),
    pushEnableHidden: Boolean(enable && enable.classList.contains('hidden')),
  };
}

function collectHubApprovalGroup() {
  const d = document;
  const approvals = d.querySelector('#approvals');
  const panel = d.querySelector('#approval-detail-panel');
  const questions = Array.from(d.querySelectorAll('#approval-detail-panel .ag-question'));
  return {
    kind: 'approval-group',
    approvalsVisible: Boolean(approvals && !approvals.classList.contains('hidden')),
    detailOpen: Boolean(approvals && approvals.classList.contains('detail-open')),
    title: panel && panel.querySelector('h1') ? panel.querySelector('h1').textContent : '',
    meta: panel && panel.querySelector('.approval-detail-meta') ? panel.querySelector('.approval-detail-meta').innerText : '',
    bodyText: panel && panel.querySelector('.approval-body') ? panel.querySelector('.approval-body').innerText : '',
    progress: d.querySelector('#approval-detail-panel .ag-progress') ? d.querySelector('#approval-detail-panel .ag-progress').textContent : '',
    questionCount: questions.length,
    kinds: questions.map((node) => node.dataset.questionKind || ''),
    questionIds: questions.map((node) => node.dataset.questionId || ''),
    prompts: questions.map((node) => (node.querySelector('.ag-prompt') ? node.querySelector('.ag-prompt').textContent : '')),
    submitText: d.querySelector('#ag-submit') ? d.querySelector('#ag-submit').textContent : '',
    detailPanelTextStart: panel ? panel.innerText.slice(0, 800) : '',
  };
}

function collectPanelReading() {
  const d = document.querySelector('#panel-fixture').contentDocument;
  const w = d.defaultView;
  const app = d.querySelector('.app');
  const r = (node) => { if (!node) return null; const b = node.getBoundingClientRect(); return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), width: +b.width.toFixed(1), height: +b.height.toFixed(1) }; };
  const msgText = d.querySelector('.msg:not(.system) .bubble, .msg:not(.system) .text, .msg:not(.system) .md');
  const docP = d.querySelector('#doc-content .md-p');
  const appStyle = app ? w.getComputedStyle(app) : null;
  return {
    kind: 'reading-size',
    readingSize: app ? app.dataset.readingSize : null,
    checkedInput: d.querySelector('input[name="ar-reading-size"]:checked') ? d.querySelector('input[name="ar-reading-size"]:checked').value : null,
    popoverHidden: Boolean(d.querySelector('#reading-size-popover') && d.querySelector('#reading-size-popover').classList.contains('hidden')),
    topbarRect: r(d.querySelector('.topbar')),
    quotaBarRect: r(d.querySelector('.quota-bar')),
    quotaBadgeText: d.querySelector('.quota-badge-text') ? d.querySelector('.quota-badge-text').textContent : '',
    detailsBtnRect: r(d.querySelector('.quota-details-btn')),
    msgFontSize: msgText ? w.getComputedStyle(msgText).fontSize : null,
    docFontSize: docP ? w.getComputedStyle(docP).fontSize : null,
    msgSizeToken: appStyle ? appStyle.getPropertyValue('--ar-msg-fs').trim() : '',
    docSizeToken: appStyle ? appStyle.getPropertyValue('--ar-doc-fs').trim() : '',
    msgLineToken: appStyle ? appStyle.getPropertyValue('--ar-msg-lh').trim() : '',
    noticeFontSize: (() => { const n = d.querySelector('.msg.system .bubble'); return n ? w.getComputedStyle(n).fontSize : null; })(),
    messageCount: d.querySelectorAll('.msg').length,
  };
}

function collectHubReading() {
  const d = document;
  const w = d.defaultView;
  const r = (node) => { if (!node) return null; const b = node.getBoundingClientRect(); return { x: +b.x.toFixed(1), y: +b.y.toFixed(1), width: +b.width.toFixed(1), height: +b.height.toFixed(1) }; };
  const msgText = d.querySelector('#messages .msg:not(.system) .bubble, #messages .msg:not(.system) .text');
  const notice = d.querySelector('#messages .msg.system .bubble');
  const rootStyle = w.getComputedStyle(d.documentElement);
  return {
    kind: 'reading-size',
    readingSize: d.documentElement ? d.documentElement.getAttribute('data-reading-size') : null,
    checkedInput: d.querySelector('input[name="hub-reading-size"]:checked') ? d.querySelector('input[name="hub-reading-size"]:checked').value : null,
    popoverHidden: Boolean(d.querySelector('#reading-size-popover') && d.querySelector('#reading-size-popover').classList.contains('hidden')),
    topbarRect: r(d.querySelector('.top')),
    quotaSignalRect: r(d.querySelector('.quota-signal')),
    quotaSignalText: d.querySelector('.quota-signal') ? d.querySelector('.quota-signal').innerText.replace(/\s+/g, ' ').trim() : '',
    msgFontSize: msgText ? w.getComputedStyle(msgText).fontSize : null,
    noticeFontSize: notice ? w.getComputedStyle(notice).fontSize : null,
    msgSizeToken: rootStyle.getPropertyValue('--ar-msg-fs').trim(),
    docSizeToken: rootStyle.getPropertyValue('--ar-doc-fs').trim(),
    msgLineToken: rootStyle.getPropertyValue('--ar-msg-lh').trim(),
    messageCount: d.querySelectorAll('#messages .msg').length,
  };
}

// ---------------------------------------------------------------------------
// CDP driver
// ---------------------------------------------------------------------------
async function freePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(0, '127.0.0.1', resolve); });
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

await fs.mkdir(SHOTS, { recursive: true });
await fs.mkdir(METRICS, { recursive: true });
await fs.mkdir(LOGS, { recursive: true });

const debugPort = await freePort();
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank'], { stdio: 'ignore', windowsHide: true });
let socket;
let records = [];
let requestCases = [];
let allCaseResults = [];

try {
  let wsUrl;
  const started = Date.now();
  while (!wsUrl && Date.now() - started < 20_000) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      wsUrl = list.find((item) => item.type === 'page')?.webSocketDebuggerUrl;
    } catch { /* Chrome is starting. */ }
    if (!wsUrl) await sleep(100);
  }
  if (!wsUrl) throw new Error('Timed out starting isolated Chrome CDP.');
  socket = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });

  let sequence = 0;
  const pending = new Map();
  let pageErrors = [];
  let consoleErrors = [];
  let logErrors = [];
  const sessionIdSet = new Set();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message)); else waiter.resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params?.exceptionDetails || {};
      pageErrors.push(String(details.exception?.description || details.text || 'exception'));
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params?.type === 'error') {
      const text = (message.params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
      consoleErrors.push(text || 'console.error');
    } else if (message.method === 'Log.entryAdded') {
      const entry = message.params?.entry || {};
      if (entry.level === 'error') logErrors.push(`${entry.text || 'log error'} ${entry.url || ''}`.trim());
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 25_000 });
    if (result.exceptionDetails) {
      throw new Error(`page evaluate failed: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
    }
    return result.result.value;
  };
  const waitUntil = async (expression, label, timeout = 20_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      let value = false;
      try { value = await evaluate(expression); } catch { value = false; }
      if (value) return true;
      await sleep(120);
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Log.enable');

  async function setScenarioCookie(state, gate = false) {
    await send('Network.setCookie', { name: 'fx_scenario', value: state, url: `${baseUrl}/`, path: '/' });
    if (gate) await send('Network.setCookie', { name: 'fx_gate', value: '1', url: `${baseUrl}/`, path: '/' });
    else await send('Network.deleteCookies', { name: 'fx_gate', url: `${baseUrl}/` });
  }
  async function setViewport(width, height) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  }

  let currentCase = { surface: '', viewport: { width: 0, height: 0 }, state: '', label: '', snapshotType: '' };
  function beginCase(surface, width, height, state) {
    caseNow = Math.floor(Date.now() / 60000) * 60000;
    requestLog = [];
    responseSesHits = 0;
    responseSecretHits = 0;
    responseHubSessionKeyHits = 0;
    pageErrors = [];
    consoleErrors = [];
    logErrors = [];
    lastHubDocMeta = null;
    currentCase = { surface, viewport: { width, height }, state, label: `${surface}:${state}:${width}x${height}`, snapshotType: STATUS_DEFS[state] ? STATUS_DEFS[state].snap : 'N' };
  }

  const panelReadyExpr = `(() => {
    const d = document.querySelector('#panel-fixture') && document.querySelector('#panel-fixture').contentDocument;
    if (!d) return false;
    const bar = d.querySelector('.quota-bar');
    const badge = d.querySelector('.quota-badge-text');
    const select = d.querySelector('#room-select');
    return Boolean(bar && !bar.classList.contains('hidden') && badge && badge.textContent.trim() && select && select.value && d.querySelectorAll('.msg').length >= 3);
  })()`;

  async function panelEval(body) {
    return evaluate(`(() => { const d = document.querySelector('#panel-fixture').contentDocument; const w = d.defaultView; ${body} })()`);
  }
  async function hubEval(body) {
    return evaluate(`(() => { const d = document; ${body} })()`);
  }

  function bannedForCase(state) {
    return bannedFor(state);
  }

  async function collectCommon() {
    const opts = { banned: bannedForCase(currentCase.state) };
    if (currentCase.surface === 'panel') return evaluate(`(${collectPanelMetric.toString()})(${json(opts)})`);
    return evaluate(`(${collectHubMetric.toString()})(${json(opts)})`);
  }

  function finalizeMetric(metric, png) {
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    const expectViewport = currentCase.viewport;
    expect(width === expectViewport.width && height === expectViewport.height, `${currentCase.label}: PNG ${width}x${height} != viewport ${expectViewport.width}x${expectViewport.height}`);
    expect(metric.innerWidth === width && metric.innerHeight === height, `${currentCase.label}: page viewport ${metric.innerWidth}x${metric.innerHeight} != ${width}x${height}`);
    const requests = requestLog.map((item) => ({ ...item }));
    const nonGetRequests = requests.filter((item) => item.method !== 'GET');
    const full = {
      label: currentCase.label,
      surface: currentCase.surface,
      snapshotType: currentCase.snapshotType,
      state: currentCase.state,
      viewport: { width, height },
      ...metric,
      png: { width, height, bytes: png.length, sha256: sha256(png) },
      requests,
      requestCount: requests.length,
      nonGetRequests: nonGetRequests.length,
      responseSessionIdHits: responseSesHits,
      responseSecretHits,
      responseHubSessionIdKeyHits: responseHubSessionKeyHits,
      errors: { page: pageErrors.slice(), console: consoleErrors.slice(), log: logErrors.slice() },
    };
    if (lastHubDocMeta) full.hubDocMeta = { ...lastHubDocMeta };
    return full;
  }

  function assertCommon(metric) {
    const label = metric.label;
    // The login-gate scene intentionally requests /v1/auth/session without a
    // session and expects the browser's network log for that 401. It is not an
    // application error; every other log entry must be empty.
    const unexpectedLogs = metric.errors.log.filter((line) => !(
      label.includes('hub:gate:') && line.includes('401 (Unauthorized)') && line.includes('/v1/auth/session')
    ));
    expect(metric.missingFrame !== true, `${label}: panel frame missing`);
    expect(metric.documentOverflowX === false, `${label}: horizontal overflow (scrollWidth ${metric.appScrollWidth} > clientWidth ${metric.appClientWidth})`);
    expect(metric.sessionIdMatchCount === 0, `${label}: ses_ marker found in DOM (${metric.sessionIdMatchCount})`);
    expect(metric.secretPatternHitCount === 0, `${label}: secret/path pattern found in DOM (${metric.secretPatternHitCount})`);
    expect(metric.inlineEventAttrCount === 0, `${label}: inline event attribute found (${metric.inlineEventAttrCount})`);
    expect(metric.bannedHits.length === 0, `${label}: banned copy hit(s): ${metric.bannedHits.join(' | ')}`);
    expect(metric.errors.page.length === 0, `${label}: page error(s): ${metric.errors.page.join(' | ')}`);
    expect(metric.errors.console.length === 0, `${label}: console error(s): ${metric.errors.console.join(' | ')}`);
    expect(unexpectedLogs.length === 0, `${label}: browser log error(s): ${unexpectedLogs.join(' | ')}`);
    expect(metric.nonGetRequests === 0, `${label}: non-GET request(s): ${metric.requests.filter((r) => r.method !== 'GET').map((r) => `${r.method} ${r.path}`).join(', ')}`);
    expect(metric.responseSessionIdHits === 0, `${label}: ses_ marker in fixture response (${metric.responseSessionIdHits})`);
    expect(metric.responseSecretHits === 0, `${label}: secret/path pattern in fixture response (${metric.responseSecretHits})`);
  }

  async function capture(name, metric) {
    const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const png = Buffer.from(shot.data, 'base64');
    await fs.writeFile(path.join(SHOTS, name), png);
    const full = finalizeMetric(metric, png);
    await fs.writeFile(path.join(METRICS, name.replace(/\.png$/, '.json')), `${JSON.stringify(full, null, 2)}\n`, 'utf8');
    records.push({
      file: name,
      label: full.label,
      surface: full.surface,
      snapshotType: full.snapshotType,
      state: full.state,
      viewport: full.viewport,
      bytes: png.length,
      sha256: sha256(png),
    });
    requestCases.push({
      file: name,
      surface: full.surface,
      label: full.label,
      state: full.state,
      viewport: full.viewport,
      requests: full.requests,
    });
    allCaseResults.push(full);
    return full;
  }

  // --- expected strings -----------------------------------------------------
  const panelExpect = (state) => {
    const def = STATUS_DEFS[state];
    const legacy = state === 'legacy';
    const unknown = state === 'unknown';
    const hostUsed = unknown ? 0 : def.host;
    const hostLimit = 60;
    const remain = Math.max(0, hostLimit - hostUsed);
    const level = {
      normal: 'ok', warn80: 'warn', boundary: 'warn', 'human-full': 'warn', full: 'full', 'limited-early': 'host-limit',
      'limited-full': 'full', queued: 'warn', 'queued-no-next': 'warn', recovered: 'ok', legacy: 'warn', unknown: 'ok',
    }[state];
    const label = { ok: '', warn: '接近上限', full: '已满', 'host-limit': '宿主限流' }[level];
    const guidance = level === 'ok' ? '' : (legacy ? PANEL_LEGACY_GUIDANCE : PANEL_GUIDANCE);
    const badge = legacy
      ? `唤醒额度 宿主 ${def.host}/60 · agent ${def.agentUsed}/100 · 本房 ${def.roomUsed}/40`
      : `用户唤醒额度 宿主 ${hostUsed}/60（剩 ${remain}） · agent 走私聊`;
    let aria;
    if (legacy) aria = `唤醒额度：宿主 ${def.host}/60，agent 80/100，本房 32/40；接近上限。打开详情`;
    else {
      const base = `用户唤醒额度：宿主 ${hostUsed}/60（剩 ${remain}） · agent 走私聊`;
      const statusPart = label ? `；${label}` : '';
      const hostNext = state === 'full' || state === 'limited-early' || state === 'limited-full';
      const when = hostNext ? '；最早 \\d{2}:\\d{2} 自动重试' : '';
      aria = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${statusPart}${when}。打开详情$`);
    }
    return { level, label, guidance, badge, aria };
  };

  const regexFromClock = (value) => new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/HH:MM/g, '\\d{2}:\\d{2}')}$`);
  const hubExpect = (state) => {
    const def = STATUS_DEFS[state];
    if (state === 'unknown') {
      return {
        state: 'unknown', tone: 'neutral', text: '唤醒额度 未同步', title: '该机器尚未同步唤醒额度摘要（旧节点或同步暂停）',
        guidanceHidden: true, guidance: '', guidanceState: 'unknown',
      };
    }
    const table = {
      normal: { state: 'ok', tone: 'ok', text: '用户唤醒额度 正常 · 宿主 5/60（剩 55） · agent 走私聊', guidanceHidden: true },
      warn80: { state: 'warn', tone: 'warn', text: '用户唤醒额度 预警 · 宿主 48/60（剩 12） · agent 走私聊', guidanceHidden: false },
      boundary: { state: 'warn', tone: 'warn', text: '用户唤醒额度 预警 · 宿主 59/60（剩 1） · agent 走私聊', guidanceHidden: false },
      'human-full': { state: 'warn', tone: 'warn', text: '用户唤醒额度 预警 · 宿主 50/60（剩 10） · agent 走私聊', guidanceHidden: false },
      full: { state: 'full', tone: 'error', text: '用户唤醒额度 已满 · 宿主 60/60（剩 0） · agent 走私聊 · 最早 HH:MM 自动重试', guidanceHidden: false },
      'limited-early': { state: 'host-limit', tone: 'error', text: '用户唤醒额度 宿主限流 · 宿主 56/60（剩 4） · agent 走私聊 · 最早 HH:MM 自动重试', guidanceHidden: false },
      'limited-full': { state: 'full', tone: 'error', text: '用户唤醒额度 已满 · 宿主 60/60（剩 0） · agent 走私聊 · 最早 HH:MM 自动重试', guidanceHidden: false },
      queued: { state: 'queued', tone: 'warn', text: '用户唤醒额度 2 条排队 · 宿主 40/60（剩 20） · agent 走私聊 · 原因 发送失败待重试 · 最早 HH:MM 自动重试', guidanceHidden: false },
      'queued-no-next': { state: 'queued', tone: 'warn', text: '用户唤醒额度 2 条排队 · 宿主 40/60（剩 20） · agent 走私聊 · 原因 接收方达到上限 · 自动重试时间未同步', guidanceHidden: false },
      recovered: { state: 'ok', tone: 'ok', text: '用户唤醒额度 正常 · 宿主 12/60（剩 48） · agent 走私聊', guidanceHidden: true },
      legacy: { state: 'warn', tone: 'warn', text: '唤醒额度 预警 · 宿主 24/60 · 本房 32/40 · 全局 agent 80/100', guidanceHidden: false },
    }[state];
    const legacy = state === 'legacy';
    const needsRetry = state === 'limited-early' || state === 'queued' || state === 'full' || state === 'limited-full';
    const title = `只读唤醒额度摘要，来自所属机器同步${needsRetry ? ' · 最早 HH:MM 自动重试' : (state === 'queued-no-next' ? ' · 自动重试时间未同步' : '')}`;
    return {
      state: table.state,
      tone: table.tone,
      text: regexFromClock(table.text),
      textRaw: table.text,
      title: regexFromClock(title),
      guidanceHidden: table.guidanceHidden,
      guidance: legacy ? HUB_LEGACY_GUIDANCE : HUB_GUIDANCE,
      guidanceState: table.state,
    };
  };

  function assertPanelState(metric) {
    const exp = panelExpect(metric.state);
    const q = metric.quota;
    expect(Boolean(q), `${metric.label}: quota bar missing`);
    expect(q.state === exp.level, `${metric.label}: data-level ${q.state} != ${exp.level}`);
    expect(q.text === exp.badge, `${metric.label}: badge "${q.text}" != "${exp.badge}"`);
    expect(q.stateLabel === exp.label, `${metric.label}: status label "${q.stateLabel}" != "${exp.label}"`);
    expect(q.stateLabelLevel === exp.level, `${metric.label}: status label data-level ${q.stateLabelLevel} != ${exp.level}`);
    expect(q.stateLabelHidden === (exp.label === ''), `${metric.label}: status label hidden mismatch`);
    expect(q.inViewport === true, `${metric.label}: quota bar outside viewport`);
    expect(q.interactiveCount === 1, `${metric.label}: quota bar expected exactly the details button, got ${q.interactiveCount}`);
    expect(metric.controls.detailsBtn && metric.controls.detailsBtn.width > 0 && metric.controls.detailsBtn.height > 0, `${metric.label}: details button rect missing`);
    if (exp.aria instanceof RegExp) expect(exp.aria.test(q.aria || ''), `${metric.label}: aria "${q.aria}" does not match ${exp.aria}`);
    else expect(q.aria === exp.aria, `${metric.label}: aria "${q.aria}" != "${exp.aria}"`);
    expect(typeof q.aria === 'string' && !q.aria.includes('唤醒额度：唤醒额度') && !q.aria.includes('唤醒额度 唤醒额度'), `${metric.label}: duplicated quota prefix in aria`);
    expect(Boolean(metric.guidance), `${metric.label}: guidance element missing`);
    expect(metric.guidance.hidden === (exp.guidance === ''), `${metric.label}: guidance visibility mismatch`);
    if (exp.guidance) expect(metric.guidance.text === exp.guidance, `${metric.label}: guidance "${metric.guidance.text}" != "${exp.guidance}"`);
    expect(metric.messageCount === 3, `${metric.label}: expected 3 messages, got ${metric.messageCount}`);
    expect(metric.mentionCount >= 1, `${metric.label}: expected mention highlight, got ${metric.mentionCount}`);
    expect(Boolean(metric.notice) && metric.notice.visible === true, `${metric.label}: system/notice message not visible`);
    const state = metric.state;
    if (['normal', 'queued', 'queued-no-next', 'unknown'].includes(state)) {
      expect(metric.notice.isNotice === false && metric.notice.text.includes('房间已创建'), `${metric.label}: unexpected notice for ${state}`);
    } else if (state === 'recovered') {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('[额度恢复]') && metric.notice.text.includes('12/60') && !metric.notice.text.includes('已满'), `${metric.label}: recovered notice inconsistent`);
    } else if (state === 'legacy') {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('唤醒额度接近上限') && !metric.notice.text.includes('agent 走私聊'), `${metric.label}: legacy notice inconsistent`);
    } else if (state === 'limited-early') {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('56/60（限流）') && metric.notice.text.includes('接近上限') && !metric.notice.text.includes('已满') && !metric.notice.text.includes('（限流） 自动重试') && metric.notice.text.includes('[额度预警]'), `${metric.label}: early-limit notice inconsistent`);
      expect(!metric.notice.text.includes('已满'), `${metric.label}: early-limit notice must not say 已满`);
    } else if (state === 'full' || state === 'limited-full') {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('[额度预警] 用户唤醒额度已满') && metric.notice.text.includes('60/60（100%）'), `${metric.label}: full notice inconsistent`);
    } else if (state === 'human-full') {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('接近上限') && !metric.notice.text.includes('已满'), `${metric.label}: human-full notice must stay 接近上限`);
    } else {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('接近上限') && metric.notice.text.includes('[额度预警]'), `${metric.label}: warn notice inconsistent`);
    }
    const queued = state === 'queued' || state === 'queued-no-next';
    if (queued) {
      expect(Boolean(metric.controls.wakeChip), `${metric.label}: wake chip missing`);
      expect(/^2 queued · \d{2}:\d{2}$/.test(metric.controls.wakeChip.text), `${metric.label}: wake chip text "${metric.controls.wakeChip.text}"`);
      expect(!metric.controls.wakeChip.text.includes('agent 0/0'), `${metric.label}: wake chip leaks agent 0/0`);
      expect(Boolean(metric.controls.wakeBanner), `${metric.label}: wake banner missing`);
      expect(/^2 条提及在唤醒队列，最早 \d{2}:\d{2} 自动重试。$/.test(metric.controls.wakeBanner.text), `${metric.label}: wake banner "${metric.controls.wakeBanner.text}"`);
      expect(metric.controls.wakeBanner.buttonText === 'Wake now', `${metric.label}: wake button "${metric.controls.wakeBanner.buttonText}"`);
      expect(!metric.controls.wakeChip.text.includes('池已满') && !metric.controls.wakeChip.text.includes('agent 0/0'), `${metric.label}: wake chip reports exhausted pool`);
    } else {
      expect(metric.controls.wakeChip === null, `${metric.label}: wake chip should be hidden`);
      expect(metric.controls.wakeBanner === null, `${metric.label}: wake banner should be hidden`);
    }
  }

  function assertHubState(metric) {
    const exp = hubExpect(metric.state);
    const q = metric.quota;
    expect(Boolean(q), `${metric.label}: quota signal missing`);
    expect(metric.appVisible === true, `${metric.label}: Hub app not visible`);
    expect(metric.sidebarRoomCount >= 1, `${metric.label}: room list missing`);
    expect(q.tag === 'SPAN', `${metric.label}: quota signal must be a span, got ${q.tag}`);
    expect(q.role === 'status', `${metric.label}: quota signal role ${q.role}`);
    expect(q.interactiveCount === 0, `${metric.label}: quota signal has interactive controls (${q.interactiveCount})`);
    expect(q.state === exp.state, `${metric.label}: data-state ${q.state} != ${exp.state}`);
    expect(q.tone === exp.tone, `${metric.label}: data-tone ${q.tone} != ${exp.tone}`);
    if (exp.text instanceof RegExp) expect(exp.text.test(q.text), `${metric.label}: signal "${q.text}" does not match ${exp.text}`);
    else expect(q.text === exp.text, `${metric.label}: signal "${q.text}" != "${exp.text}"`);
    if (exp.title instanceof RegExp) expect(exp.title.test(q.title || ''), `${metric.label}: title "${q.title}" does not match ${exp.title}`);
    else expect(q.title === exp.title, `${metric.label}: title "${q.title}" != "${exp.title}"`);
    expect(q.inViewport === true, `${metric.label}: quota signal outside viewport`);
    expect(Boolean(metric.guidance), `${metric.label}: guidance element missing`);
    expect(metric.guidance.tag === 'P', `${metric.label}: guidance must be a <p>, got ${metric.guidance.tag}`);
    expect(metric.guidance.role === 'note', `${metric.label}: guidance role ${metric.guidance.role}`);
    expect(metric.guidance.interactiveCount === 0, `${metric.label}: guidance has interactive controls`);
    expect(metric.guidance.hidden === exp.guidanceHidden, `${metric.label}: guidance hidden ${metric.guidance.hidden} != ${exp.guidanceHidden}`);
    expect(metric.guidance.state === exp.guidanceState, `${metric.label}: guidance data-state ${metric.guidance.state} != ${exp.guidanceState}`);
    if (!exp.guidanceHidden) expect(metric.guidance.text === exp.guidance, `${metric.label}: guidance "${metric.guidance.text}" != "${exp.guidance}"`);
    expect(metric.messageCount === 3, `${metric.label}: expected 3 Hub messages, got ${metric.messageCount}`);
    expect(metric.mentionCount >= 1, `${metric.label}: Hub mention highlight missing (${metric.mentionCount})`);
    // R6: single inline script with the matching nonce; CSP intact.
    expect(metric.scripts.count === 1 && metric.scripts.inlineCount === 1, `${metric.label}: Hub script count ${metric.scripts.count} inline ${metric.scripts.inlineCount}`);
    // Browsers hide the nonce content attribute (getAttribute returns ""), so
    // the exposed IDL property is the observable value; the served HTML keeps
    // the single nonce attribute recorded in hubDocMeta.
    expect(metric.scripts.nonceProps[0] === HUB_NONCE, `${metric.label}: Hub script nonce mismatch`);
    expect(Boolean(metric.hubDocMeta) && metric.hubDocMeta.nonce === HUB_NONCE && metric.hubDocMeta.cspHasNonce === true, `${metric.label}: Hub CSP nonce meta mismatch`);
    expect(metric.hubDocMeta.csp === HUB_CSP, `${metric.label}: Hub CSP header changed`);
    expect(metric.responseHubSessionIdKeyHits === 0, `${metric.label}: Hub response contains sessionId key (${metric.responseHubSessionIdKeyHits})`);
    const st = metric.state;
    if (['normal', 'queued', 'queued-no-next', 'unknown'].includes(st)) {
      expect(Boolean(metric.notice) && metric.notice.isNotice === false && metric.notice.text.includes('房间已创建'), `${metric.label}: unexpected Hub notice for ${st}`);
    } else if (st === 'recovered') {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('[额度恢复]') && metric.notice.text.includes('12/60') && !metric.notice.text.includes('已满'), `${metric.label}: Hub recovered notice inconsistent`);
    } else if (st === 'legacy') {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('唤醒额度接近上限') && !metric.notice.text.includes('agent 走私聊'), `${metric.label}: Hub legacy notice inconsistent`);
    } else if (st === 'limited-early') {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('56/60（限流）') && !metric.notice.text.includes('已满'), `${metric.label}: Hub early-limit notice inconsistent`);
    } else if (st === 'full' || st === 'limited-full') {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('已满'), `${metric.label}: Hub full notice inconsistent`);
    } else if (st === 'human-full') {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('接近上限') && !metric.notice.text.includes('已满'), `${metric.label}: Hub human-full notice must stay 接近上限`);
    } else {
      expect(metric.notice.isNotice === true && metric.notice.text.includes('接近上限'), `${metric.label}: Hub warn notice inconsistent`);
    }
  }

  const detailExpectations = (state) => {
    const def = STATUS_DEFS[state];
    const now = caseNow;
    const when = `\\d{2}:\\d{2}`;
    if (state === 'normal') {
      return {
        level: 'ok', label: '正常', rows: [
          ['宿主共享窗口（用户专用）', '5/60 · 8%'], ['用户提及', '5/50'], ['审批/优先', '0/60'],
          ['agent 协作', '宿主额度留给用户，agent 协作已切离并走私聊（0 占用宿主额度）'], ['时间', '窗口正常'], ['排队', '无'],
        ], limitLine: '', detailGuidance: '',
      };
    }
    if (state === 'full') {
      return {
        level: 'full', label: '已满', rows: [
          ['宿主共享窗口（用户专用）', '60/60 · 已限流'], ['用户提及', '50/50'], ['审批/优先', '60/60'],
          ['agent 协作', '宿主额度留给用户，agent 协作已切离并走私聊（0 占用宿主额度）'], ['时间', new RegExp(`^最早 ${when} 自动重试 · 窗口重置 ${when}$`)], ['排队', '无'],
        ], limitLine: new RegExp(`^用户唤醒额度已满 · 最早 ${when} 自动重试 · 宿主额度留给用户，agent 协作请走私聊$`), detailGuidance: PANEL_GUIDANCE,
      };
    }
    if (state === 'limited-early') {
      return {
        level: 'host-limit', label: '宿主限流', rows: [
          ['宿主共享窗口（用户专用）', '56/60 · 已限流'], ['用户提及', '46/50'], ['审批/优先', '56/60'],
          ['agent 协作', '宿主额度留给用户，agent 协作已切离并走私聊（0 占用宿主额度）'], ['时间', new RegExp(`^最早 ${when} 自动重试 · 窗口重置 ${when}$`)], ['排队', '无'],
        ], limitLine: new RegExp(`^宿主 56/60 当前限流 · 最早 ${when} 自动重试 · 宿主额度留给用户，agent 协作请走私聊$`), detailGuidance: PANEL_GUIDANCE,
      };
    }
    if (state === 'queued') {
      return {
        level: 'warn', label: '接近上限', rows: [
          ['宿主共享窗口（用户专用）', '40/60 · 67%'], ['用户提及', '20/50'], ['审批/优先', '20/60'],
          ['agent 协作', '宿主额度留给用户，agent 协作已切离并走私聊（0 占用宿主额度）'], ['时间', new RegExp(`^最早 ${when} 自动重试$`)], ['排队', new RegExp(`^发送失败待重试 · 2 条提及 · 最早 ${when} 自动重试 · 不是已送达$`)],
        ], limitLine: '', detailGuidance: PANEL_GUIDANCE,
      };
    }
    if (state === 'legacy') {
      return {
        level: 'warn', label: '接近上限', rows: [
          ['宿主 prompt 窗口', '24/60 · 40%'], ['全局池', 'agent 80/100 · human 8/10 · force 8/10'], ['本房', 'agent 32/40'],
          ['时间', '窗口正常'], ['排队', '无'],
        ], limitLine: '', detailGuidance: PANEL_LEGACY_GUIDANCE,
      };
    }
    throw new Error(`no detail expectation for ${state}`);
  };

  async function openPanelCase(state, width, height) {
    beginCase('panel', width, height, state);
    await setScenarioCookie(state, false);
    await setViewport(width, height);
    await send('Page.navigate', { url: `${baseUrl}/panel` });
    await waitUntil(panelReadyExpr, `panel ready ${state} ${width}x${height}`);
    await sleep(280);
    return collectCommon();
  }

  async function openHubCase(state, width, height) {
    beginCase('hub', width, height, state);
    await setScenarioCookie(state, false);
    await setViewport(width, height);
    await send('Page.navigate', { url: `${baseUrl}/hub` });
    await waitUntil(`(() => { const app = document.querySelector('#app'); return Boolean(app && !app.classList.contains('hidden') && document.querySelectorAll('.room-btn').length > 0); })()`, `hub app ${state} ${width}x${height}`);
    await sleep(350);
    const hasSignal = await evaluate(`Boolean(document.querySelector('.quota-signal'))`);
    if (!hasSignal) await hubEval(`const btn = d.querySelector('.room-btn'); if (btn) btn.click(); return true;`);
    await waitUntil(`(() => { const sig = document.querySelector('.quota-signal'); const room = document.querySelector('#room'); return Boolean(sig && room && !room.classList.contains('hidden') && document.querySelectorAll('#messages .msg').length >= 3); })()`, `hub detail ${state} ${width}x${height}`);
    // Mobile layout auto-scrolls the message list to the bottom after opening a room,
    // which can push the header signal chip above the viewport. Let that settle, then
    // bring the page back to the top so the signal chip is in the captured viewport.
    await sleep(650);
    await hubEval(`window.scrollTo(0, 0); for (const node of d.querySelectorAll('*')) { if (node.scrollTop > 0) node.scrollTop = 0; } return true;`);
    await sleep(220);
    return collectCommon();
  }

  // --- 1. Core state matrix (Panel + Hub, 480x900 / 1280x900) ---------------
  const scrolledDetails = [];
  const detailRecords = [];
  for (const [width, height] of CORE_VIEWPORTS) {
    for (const state of ALL_STATUSES) {
      const slug = STATUS_TO_SLUG[state];
      // Panel base state
      let metric = await openPanelCase(state, width, height);
      let full = await capture(`panel-${slug}-${width}x${height}.png`, metric);
      assertCommon(full);
      assertPanelState(full);
      // Panel detail dialog for S0/S3/S4 (+ queued, legacy)
      if (PANEL_DETAIL_STATUSES.includes(state)) {
        const opened = await panelEval(`const btn = d.querySelector('.quota-details-btn'); btn.click(); const dlg = d.querySelector('.quota-dialog'); return Boolean(dlg && !d.querySelector('#quota-layer').classList.contains('hidden'));`);
        expect(opened === true, `panel ${state} ${width}: detail dialog did not open`);
        await sleep(180);
        const detailMetric = await collectCommon();
        const detailShot = await capture(`panel-${slug}-${width}x${height}-detail.png`, detailMetric);
        assertCommon(detailShot);
        const d = detailShot.detail;
        const exp = detailExpectations(state);
        expect(d.visible === true, `${detailShot.label}: detail dialog not visible`);
        expect(d.role === 'dialog' && d.ariaModal === 'true', `${detailShot.label}: dialog semantics missing`);
        expect(d.ariaLabelledby === 'quota-dialog-title' && d.accessibleName === '唤醒额度' && d.title === '唤醒额度', `${detailShot.label}: dialog accessible name mismatch`);
        expect(d.statusLabel === exp.label, `${detailShot.label}: dialog status "${d.statusLabel}" != "${exp.label}"`);
        expect(d.rows.length === exp.rows.length, `${detailShot.label}: detail rows ${d.rows.length} != ${exp.rows.length}`);
        exp.rows.forEach(([label, value], index) => {
          expect(d.rows[index].label === label, `${detailShot.label}: row ${index} label "${d.rows[index].label}" != "${label}"`);
          if (value instanceof RegExp) expect(value.test(d.rows[index].value), `${detailShot.label}: row ${label} value "${d.rows[index].value}" does not match ${value}`);
          else expect(d.rows[index].value === value, `${detailShot.label}: row ${label} value "${d.rows[index].value}" != "${value}"`);
        });
        if (exp.limitLine instanceof RegExp) expect(exp.limitLine.test(d.limitLine), `${detailShot.label}: limitLine "${d.limitLine}" does not match ${exp.limitLine}`);
        else expect(d.limitLine === exp.limitLine, `${detailShot.label}: limitLine "${d.limitLine}" != "${exp.limitLine}"`);
        expect(d.detailGuidance === exp.detailGuidance, `${detailShot.label}: detail guidance "${d.detailGuidance}" != "${exp.detailGuidance}"`);
        if (state === 'limited-early') {
          expect(!d.limitLine.includes('已满') && !d.text.includes('已满'), `${detailShot.label}: early-limit detail must not say 已满`);
        }
        if (state === 'human-full') expect(!d.text.includes('已满'), `${detailShot.label}: human-full detail must not say 已满`);
        detailRecords.push({ file: detailShot.png ? `panel-${slug}-${width}x${height}-detail.png` : '', state, viewport: { width, height }, scrolled: false });
        let scrollInfo = null;
        if (d.scroll.scrollable) {
          const scrolled = await panelEval(`const dlg = d.querySelector('.quota-dialog'); const body = d.querySelector('.quota-dialog-body'); const el = [dlg, body].find((node) => node && node.scrollHeight > node.clientHeight + 1); if (!el) return false; el.scrollTop = el.scrollHeight; return true;`);
          expect(scrolled === true, `panel ${state} ${width}: could not scroll detail body`);
          await sleep(180);
          const scrollMetric = await collectCommon();
          const scrollShot = await capture(`panel-${slug}-${width}x${height}-detail-scrolled.png`, scrollMetric);
          assertCommon(scrollShot);
          const sd = scrollShot.detail;
          expect(sd.lastContentInDialog === true, `${scrollShot.label}: last detail content not reachable after scroll`);
          scrollInfo = { file: `panel-${slug}-${width}x${height}-detail-scrolled.png`, element: sd.scroll.element, scrollTop: sd.scroll.scrollTop, scrollHeight: sd.scroll.scrollHeight, clientHeight: sd.scroll.clientHeight, lastContentInDialog: sd.lastContentInDialog };
          scrolledDetails.push({ label: scrollShot.label, diagnostic: `panel ${state} ${width}x${height}`, ...scrollInfo });
          detailRecords[detailRecords.length - 1].scrolled = true;
          detailRecords[detailRecords.length - 1].scrolledFile = scrollInfo.file;
        }
        // close via the close button; verify aria-expanded reset and focus return
        const closed = await panelEval(`const btn = d.querySelector('.quota-dialog-close'); btn.click(); const layer = d.querySelector('#quota-layer'); const trigger = d.querySelector('.quota-details-btn'); return { hidden: layer.classList.contains('hidden'), expanded: trigger.getAttribute('aria-expanded'), focusClass: d.activeElement ? d.activeElement.className : '', focusIsTrigger: d.activeElement === trigger };`);
        expect(closed.hidden === true && closed.expanded === 'false', `${detailShot.label}: dialog did not close cleanly (${JSON.stringify(closed)})`);
        // Escape also closes (reopen -> Escape keydown on dialog)
        const escClosed = await panelEval(`const trigger = d.querySelector('.quota-details-btn'); trigger.click(); const dlg = d.querySelector('.quota-dialog'); dlg.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return d.querySelector('#quota-layer').classList.contains('hidden');`);
        expect(escClosed === true, `${detailShot.label}: Escape did not close the dialog`);
        detailRecords[detailRecords.length - 1].closedCleanly = true;
        detailRecords[detailRecords.length - 1].escapeClosed = true;
        detailRecords[detailRecords.length - 1].focusReturned = closed.focusIsTrigger === true;
      }
      // Hub base state
      metric = await openHubCase(state, width, height);
      full = await capture(`hub-${slug}-${width}x${height}.png`, metric);
      assertCommon(full);
      assertHubState(full);
    }
  }

  // --- 2. Hub compatibility viewports (390x844 / 1280x800) ------------------
  const compatShots = [];
  for (const [width, height] of COMPAT_HUB_VIEWPORTS) {
    for (const state of COMPAT_HUB_STATUSES) {
      const slug = STATUS_TO_SLUG[state];
      const metric = await openHubCase(state, width, height);
      const full = await capture(`hub-${slug}-${width}x${height}.png`, metric);
      assertCommon(full);
      assertHubState(full);
      compatShots.push({ file: `hub-${slug}-${width}x${height}.png`, state, viewport: { width, height } });
    }
  }

  // --- 3. Panel page regression (docs / tickets / approvals / approval-group)
  const pageRegressionRecords = [];
  for (const [width, height] of CORE_VIEWPORTS) {
    // Docs with the 6-column wide table
    await openPanelCase('warn80', width, height);
    await panelEval(`const tab = d.querySelector('#tab-docs'); tab.click(); return true;`);
    await waitUntil(`(() => { const d = document.querySelector('#panel-fixture').contentDocument; return Boolean(d && d.querySelectorAll('#doc-list .doc-row').length >= 1); })()`, `panel docs list ${width}`);
    // Docs list (before opening the first document)
    {
      const listMetric = await collectCommon();
      const listPage = await evaluate(`(${collectPanelDocs.toString()})()`);
      const listFull = await capture(`panel-new-warn80-${width}x${height}-page-doc-list.png`, { ...listMetric, pageRegression: { ...listPage, kind: 'doc-list' } });
      assertCommon(listFull);
      expect(listFull.pageRegression.overlayVisible === false && listFull.pageRegression.docListCount >= 1, `${listFull.label}: doc list not visible`);
      pageRegressionRecords.push({ file: listFull.file || `panel-new-warn80-${width}x${height}-page-doc-list.png`, kind: 'doc-list', viewport: { width, height } });
    }
    await panelEval(`const row = d.querySelector('#doc-list .doc-row'); row.click(); return true;`);
    await waitUntil(`(() => { const d = document.querySelector('#panel-fixture').contentDocument; const ov = d.querySelector('#doc-overlay'); return Boolean(ov && !ov.classList.contains('hidden') && d.querySelector('#doc-content table')); })()`, `panel docs open ${width}`);
    await sleep(320);
    let docsMetric = await collectCommon();
    let docsPage = await evaluate(`(${collectPanelDocs.toString()})()`);
    let full = await capture(`panel-new-warn80-${width}x${height}-page-docs.png`, { ...docsMetric, pageRegression: docsPage });
    assertCommon(full);
    expect(full.pageRegression.overlayVisible === true, `${full.label}: doc overlay not visible`);
    expect(full.pageRegression.docTitle === '0.4.0 验收说明', `${full.label}: doc title "${full.pageRegression.docTitle}"`);
    expect(full.pageRegression.tableCount >= 1 && full.pageRegression.wrapCount >= 1, `${full.label}: markdown table/wrap missing`);
    expect(full.pageRegression.tableColsClass.includes('md-table-cols-6') && full.pageRegression.dataCols === '6', `${full.label}: wide table columns class "${full.pageRegression.tableColsClass}" data-cols ${full.pageRegression.dataCols}`);
    if (width <= 480) expect(full.pageRegression.canScrollX === true, `${full.label}: 6-column table should scroll horizontally at 480`);
    pageRegressionRecords.push({ file: `panel-new-warn80-${width}x${height}-page-docs.png`, kind: 'docs', viewport: { width, height } });

    // Tickets list -> detail overlay
    await openPanelCase('warn80', width, height);
    await panelEval(`const tab = d.querySelector('#tab-tickets'); tab.click(); return true;`);
    await waitUntil(`(() => { const d = document.querySelector('#panel-fixture').contentDocument; return Boolean(d && d.querySelectorAll('#ticket-list .ticket-row').length >= 1); })()`, `panel tickets list ${width}`);
    // Ticket list (before opening the first ticket)
    {
      const listMetric = await collectCommon();
      const listPage = await evaluate(`(${collectPanelTickets.toString()})()`);
      const listFull = await capture(`panel-new-warn80-${width}x${height}-page-ticket-list.png`, { ...listMetric, pageRegression: { ...listPage, kind: 'ticket-list' } });
      assertCommon(listFull);
      expect(listFull.pageRegression.overlayVisible === false && listFull.pageRegression.listCount >= 1, `${listFull.label}: ticket list not visible`);
      pageRegressionRecords.push({ file: `panel-new-warn80-${width}x${height}-page-ticket-list.png`, kind: 'ticket-list', viewport: { width, height } });
    }
    await panelEval(`const row = d.querySelector('#ticket-list .ticket-row'); row.click(); return true;`);
    await waitUntil(`(() => { const d = document.querySelector('#panel-fixture').contentDocument; const ov = d.querySelector('#ticket-overlay'); const desc = d.querySelector('#ticket-description'); return Boolean(ov && !ov.classList.contains('hidden') && desc && desc.innerText.includes('核对 Panel 徽章')); })()`, `panel ticket detail ${width}`);
    await sleep(220);
    let ticketsMetric = await collectCommon();
    let ticketsPage = await evaluate(`(${collectPanelTickets.toString()})()`);
    full = await capture(`panel-new-warn80-${width}x${height}-page-tickets.png`, { ...ticketsMetric, pageRegression: ticketsPage });
    assertCommon(full);
    expect(full.pageRegression.overlayVisible === true, `${full.label}: ticket overlay not visible`);
    expect(full.pageRegression.listCount >= 1, `${full.label}: ticket list empty`);
    expect(full.pageRegression.title === '#48 验收 0.4.0 唤醒额度只读摘要', `${full.label}: ticket title "${full.pageRegression.title}"`);
    expect(full.pageRegression.descriptionText.includes('核对 Panel 徽章'), `${full.label}: ticket description missing`);
    expect(full.pageRegression.historyText.includes('补充页面回归样本与断言') && full.pageRegression.historyCount === 2, `${full.label}: ticket history missing`);
    pageRegressionRecords.push({ file: `panel-new-warn80-${width}x${height}-page-tickets.png`, kind: 'tickets', viewport: { width, height } });

    // Approvals inbox
    await openPanelCase('warn80', width, height);
    await panelEval(`const btn = d.querySelector('#approvals-open'); btn.click(); return true;`);
    await waitUntil(`(() => { const d = document.querySelector('#panel-fixture').contentDocument; const ov = d.querySelector('#approvals-overlay'); return Boolean(ov && !ov.classList.contains('hidden') && d.querySelectorAll('#approval-list .approval-row').length >= 1); })()`, `panel approvals inbox ${width}`);
    await sleep(200);
    let apprMetric = await collectCommon();
    let apprPage = await evaluate(`(${collectPanelApprovals.toString()})()`);
    full = await capture(`panel-new-warn80-${width}x${height}-page-approvals.png`, { ...apprMetric, pageRegression: apprPage });
    assertCommon(full);
    expect(full.pageRegression.overlayVisible === true && full.pageRegression.inboxVisible === true, `${full.label}: approvals inbox not visible`);
    expect(full.pageRegression.summary.includes('1 待批'), `${full.label}: approvals summary "${full.pageRegression.summary}"`);
    expect(full.pageRegression.rowCount === 1 && full.pageRegression.firstRowText.includes('验收口径确认'), `${full.label}: approvals list mismatch`);
    expect(full.pageRegression.detailHidden === true, `${full.label}: approval detail should stay hidden in inbox`);
    pageRegressionRecords.push({ file: `panel-new-warn80-${width}x${height}-page-approvals.png`, kind: 'approvals', viewport: { width, height } });

    // Inquiry-group detail form
    await panelEval(`const row = d.querySelector('#approval-list .approval-row'); row.click(); return true;`);
    await waitUntil(`(() => { const d = document.querySelector('#panel-fixture').contentDocument; const detail = d.querySelector('#approval-detail'); return Boolean(detail && !detail.classList.contains('hidden') && d.querySelectorAll('#approval-detail .approval-question').length === 3); })()`, `panel approval group ${width}`);
    await sleep(220);
    let groupMetric = await collectCommon();
    let groupPage = await evaluate(`(${collectPanelApprovalGroup.toString()})()`);
    full = await capture(`panel-new-warn80-${width}x${height}-page-approval-group.png`, { ...groupMetric, pageRegression: groupPage });
    assertCommon(full);
    expect(full.pageRegression.overlayVisible === true && full.pageRegression.detailVisible === true, `${full.label}: approval group detail not visible`);
    expect(full.pageRegression.title === '验收口径确认（分组质询）', `${full.label}: approval title "${full.pageRegression.title}"`);
    expect(full.pageRegression.questionCount === 3, `${full.label}: approval question count ${full.pageRegression.questionCount}`);
    expect(JSON.stringify(full.pageRegression.kinds) === JSON.stringify(['choice', 'text', 'boolean']), `${full.label}: approval question kinds ${JSON.stringify(full.pageRegression.kinds)}`);
    expect(full.pageRegression.bodyText.includes('请逐项核对'), `${full.label}: approval body text missing`);
    expect(full.pageRegression.submitText === '提交整组回答', `${full.label}: approval submit text "${full.pageRegression.submitText}"`);
    pageRegressionRecords.push({ file: `panel-new-warn80-${width}x${height}-page-approval-group.png`, kind: 'approval-group', viewport: { width, height } });

    // Hub page regression: tickets, docs, approvals inbox, approval group detail
    // Tickets
    await openHubCase('warn80', width, height);
    await hubEval(`const tab = d.querySelector('.tab[data-tab="tickets"]'); tab.click(); return true;`);
    await waitUntil(`(() => { const pane = document.querySelector('#pane-tickets'); return Boolean(pane && !pane.classList.contains('hidden') && document.querySelectorAll('#tickets .ticket[data-ticket]').length >= 1); })()`, `hub tickets ${width}`);
    await sleep(240);
    let hubTicketsMetric = await collectCommon();
    let hubTicketsPage = await evaluate(`(${collectHubTickets.toString()})()`);
    full = await capture(`hub-new-warn80-${width}x${height}-page-tickets.png`, { ...hubTicketsMetric, pageRegression: hubTicketsPage });
    assertCommon(full);
    expect(full.pageRegression.activeTab === 'tickets' && full.pageRegression.paneVisible === true, `${full.label}: Hub tickets tab not active`);
    expect(full.pageRegression.ticketCount === 1 && full.pageRegression.title === '验收 0.4.0 唤醒额度只读摘要' && full.pageRegression.numText === '#48', `${full.label}: Hub ticket content mismatch`);
    expect(full.pageRegression.readonlyBadgeVisible === true && full.pageRegression.newTicketHidden === true, `${full.label}: Hub ticket readonly state mismatch`);
    expect(full.pageRegression.historyEvents === 2, `${full.label}: Hub ticket history events ${full.pageRegression.historyEvents}`);
    pageRegressionRecords.push({ file: `hub-new-warn80-${width}x${height}-page-tickets.png`, kind: 'tickets', viewport: { width, height } });

    // Docs
    await openHubCase('warn80', width, height);
    await hubEval(`const tab = d.querySelector('.tab[data-tab="docs"]'); tab.click(); return true;`);
    await waitUntil(`(() => { const pane = document.querySelector('#pane-docs'); return Boolean(pane && !pane.classList.contains('hidden') && document.querySelectorAll('#doc-list .doc-item[data-doc]').length >= 1); })()`, `hub docs list ${width}`);
    await hubEval(`const item = d.querySelector('#doc-list .doc-item[data-doc]'); item.click(); return true;`);
    await waitUntil(`(() => { const body = document.querySelector('#doc-view .doc-body'); return Boolean(body && body.querySelector('table')); })()`, `hub docs open ${width}`);
    await sleep(300);
    let hubDocsMetric = await collectCommon();
    let hubDocsPage = await evaluate(`(${collectHubDocs.toString()})()`);
    full = await capture(`hub-new-warn80-${width}x${height}-page-docs.png`, { ...hubDocsMetric, pageRegression: hubDocsPage });
    assertCommon(full);
    expect(full.pageRegression.activeTab === 'docs' && full.pageRegression.paneVisible === true, `${full.label}: Hub docs tab not active`);
    expect(full.pageRegression.docListCount === 1 && full.pageRegression.docTitle === '0.4.0 验收说明', `${full.label}: Hub doc title/list mismatch`);
    expect(full.pageRegression.tableCount >= 1 && full.pageRegression.wrapCount >= 1, `${full.label}: Hub doc table missing`);
    expect(full.pageRegression.tableColsClass.includes('md-table-cols-6') && full.pageRegression.dataCols === '6', `${full.label}: Hub wide table class "${full.pageRegression.tableColsClass}" data-cols ${full.pageRegression.dataCols}`);
    expect(full.pageRegression.bodyPresent === true, `${full.label}: Hub doc body missing`);
    pageRegressionRecords.push({ file: `hub-new-warn80-${width}x${height}-page-docs.png`, kind: 'docs', viewport: { width, height } });

    // Approvals inbox
    await openHubCase('warn80', width, height);
    await hubEval(`const btn = d.querySelector('#approvals-open'); btn.click(); return true;`);
    await waitUntil(`(() => { const approvals = document.querySelector('#approvals'); return Boolean(approvals && !approvals.classList.contains('hidden') && document.querySelectorAll('#approval-list .approval-item[data-approval]').length >= 1); })()`, `hub approvals ${width}`);
    await sleep(260);
    let hubApprMetric = await collectCommon();
    let hubApprPage = await evaluate(`(${collectHubApprovals.toString()})()`);
    full = await capture(`hub-new-warn80-${width}x${height}-page-approvals.png`, { ...hubApprMetric, pageRegression: hubApprPage });
    assertCommon(full);
    expect(full.pageRegression.approvalsVisible === true && full.pageRegression.roomHidden === true, `${full.label}: Hub approvals view mismatch`);
    expect(full.pageRegression.headCount === '1' && full.pageRegression.listCount === 1, `${full.label}: Hub approvals count mismatch`);
    expect(full.pageRegression.firstItemText.includes('验收口径确认') && full.pageRegression.firstItemText.includes('待批'), `${full.label}: Hub approval item text mismatch`);
    expect(full.pageRegression.detailOpen === false, `${full.label}: Hub approval detail should not be open yet`);
    pageRegressionRecords.push({ file: `hub-new-warn80-${width}x${height}-page-approvals.png`, kind: 'approvals', viewport: { width, height } });

    // Approval group detail
    await hubEval(`const item = d.querySelector('#approval-list .approval-item[data-approval]'); item.click(); return true;`);
    await waitUntil(`(() => { const approvals = document.querySelector('#approvals'); return Boolean(approvals && approvals.classList.contains('detail-open') && document.querySelectorAll('#approval-detail-panel .ag-question').length === 3); })()`, `hub approval group ${width}`);
    await sleep(260);
    let hubGroupMetric = await collectCommon();
    let hubGroupPage = await evaluate(`(${collectHubApprovalGroup.toString()})()`);
    full = await capture(`hub-new-warn80-${width}x${height}-page-approval-group.png`, { ...hubGroupMetric, pageRegression: hubGroupPage });
    assertCommon(full);
    expect(full.pageRegression.detailOpen === true, `${full.label}: Hub approval detail not open`);
    expect(full.pageRegression.title === '验收口径确认（分组质询）', `${full.label}: Hub approval title "${full.pageRegression.title}"`);
    expect(full.pageRegression.questionCount === 3, `${full.label}: Hub approval question count ${full.pageRegression.questionCount}`);
    expect(JSON.stringify(full.pageRegression.kinds) === JSON.stringify(['choice', 'text', 'boolean']), `${full.label}: Hub approval kinds ${JSON.stringify(full.pageRegression.kinds)}`);
    expect(full.pageRegression.submitText === '提交整组回答', `${full.label}: Hub approval submit text "${full.pageRegression.submitText}"`);
    expect(full.pageRegression.bodyText.includes('请逐项核对'), `${full.label}: Hub approval body text missing`);
    pageRegressionRecords.push({ file: `hub-new-warn80-${width}x${height}-page-approval-group.png`, kind: 'approval-group', viewport: { width, height } });
  }

  // --- 4. Reading size three-step regression (standard / large / xlarge) ----
  const readingRecords = [];
  const readingChrome = {};
  async function capturePanelReading(width, height, size) {
    await openPanelCase('warn80', width, height);
    await panelEval(`const trigger = d.querySelector('#reading-size-open'); trigger.click(); const input = d.querySelector('input[name="ar-reading-size"][value="${size}"]'); input.click(); trigger.click(); return true;`);
    await waitUntil(`(() => { const d = document.querySelector('#panel-fixture').contentDocument; const app = d.querySelector('.app'); return Boolean(app && app.dataset.readingSize === ${json(size)}); })()`, `panel reading ${size}`);
    await sleep(260);
    const metric = await collectCommon();
    const page = await evaluate(`(${collectPanelReading.toString()})()`);
    const full = await capture(`panel-new-warn80-${width}x${height}-reading-${size}.png`, { ...metric, pageRegression: page });
    assertCommon(full);
    expect(full.pageRegression.readingSize === size && full.pageRegression.checkedInput === size, `${full.label}: reading size not applied (${full.pageRegression.readingSize}/${full.pageRegression.checkedInput})`);
    expect(full.pageRegression.popoverHidden === true, `${full.label}: reading popover left open`);
    expect(full.pageRegression.quotaBadgeText === '用户唤醒额度 宿主 48/60（剩 12） · agent 走私聊', `${full.label}: quota badge changed with reading size`);
    expect(full.pageRegression.messageCount === 3, `${full.label}: messages missing in reading size capture`);
    const key = `panel:${width}x${height}`;
    readingChrome[key] = readingChrome[key] || {};
    readingChrome[key][size] = {
      topbar: [full.pageRegression.topbarRect.width, full.pageRegression.topbarRect.height],
      quotaBar: [full.pageRegression.quotaBarRect.width, full.pageRegression.quotaBarRect.height],
      detailsBtn: [full.pageRegression.detailsBtnRect.width, full.pageRegression.detailsBtnRect.height],
      msgFontSize: full.pageRegression.msgFontSize,
      msgSizeToken: full.pageRegression.msgSizeToken,
      docSizeToken: full.pageRegression.docSizeToken,
      msgLineToken: full.pageRegression.msgLineToken,
    };
    readingRecords.push({ file: `panel-new-warn80-${width}x${height}-reading-${size}.png`, surface: 'panel', size, viewport: { width, height } });
  }
  async function captureHubReading(width, height, size) {
    await openHubCase('warn80', width, height);
    await hubEval(`const trigger = d.querySelector('#reading-size-open'); trigger.click(); const input = d.querySelector('input[name="hub-reading-size"][value="${size}"]'); input.click(); trigger.click(); return true;`);
    await waitUntil(`(() => document.documentElement.getAttribute('data-reading-size') === ${json(size)})()`, `hub reading ${size}`);
    await sleep(260);
    const metric = await collectCommon();
    const page = await evaluate(`(${collectHubReading.toString()})()`);
    const full = await capture(`hub-new-warn80-${width}x${height}-reading-${size}.png`, { ...metric, pageRegression: page });
    assertCommon(full);
    expect(full.pageRegression.readingSize === size && full.pageRegression.checkedInput === size, `${full.label}: Hub reading size not applied (${full.pageRegression.readingSize}/${full.pageRegression.checkedInput})`);
    expect(full.pageRegression.popoverHidden === true, `${full.label}: Hub reading popover left open`);
    expect(full.pageRegression.quotaSignalText === '用户唤醒额度 预警 · 宿主 48/60（剩 12） · agent 走私聊', `${full.label}: Hub signal changed with reading size`);
    const key = `hub:${width}x${height}`;
    readingChrome[key] = readingChrome[key] || {};
    readingChrome[key][size] = {
      topbar: [full.pageRegression.topbarRect.width, full.pageRegression.topbarRect.height],
      quotaSignal: [full.pageRegression.quotaSignalRect.width, full.pageRegression.quotaSignalRect.height],
      msgFontSize: full.pageRegression.msgFontSize,
      msgSizeToken: full.pageRegression.msgSizeToken,
      docSizeToken: full.pageRegression.docSizeToken,
      msgLineToken: full.pageRegression.msgLineToken,
    };
    readingRecords.push({ file: `hub-new-warn80-${width}x${height}-reading-${size}.png`, surface: 'hub', size, viewport: { width, height } });
  }
  for (const [width, height] of CORE_VIEWPORTS) {
    for (const size of READING_SIZES) await capturePanelReading(width, height, size);
    for (const size of READING_SIZES) await captureHubReading(width, height, size);
  }
  const px = (value) => parseFloat(String(value || '').replace('px', ''));
  for (const [key, sizes] of Object.entries(readingChrome)) {
    const isPanel = key.startsWith('panel:');
    const std = sizes.standard;
    const large = sizes.large;
    const xlarge = sizes.xlarge;
    if (isPanel) {
      expect(px(std.msgFontSize) < px(large.msgFontSize) && px(large.msgFontSize) < px(xlarge.msgFontSize), `${key}: expected increasing message font sizes, got ${std.msgFontSize}/${large.msgFontSize}/${xlarge.msgFontSize}`);
    } else {
      // Hub follows the 0.3.10 token table: standard and the 0.3.9-equivalent
      // large share a 14px message size; xlarge is larger, and the doc size
      // steps for all three.
      expect(px(std.msgFontSize) === px(large.msgFontSize) && px(xlarge.msgFontSize) > px(large.msgFontSize), `${key}: unexpected Hub message font sizes ${std.msgFontSize}/${large.msgFontSize}/${xlarge.msgFontSize}`);
    }
    expect(px(std.docSizeToken) < px(large.docSizeToken) && px(large.docSizeToken) < px(xlarge.docSizeToken), `${key}: expected increasing doc font tokens, got ${std.docSizeToken}/${large.docSizeToken}/${xlarge.docSizeToken}`);
    expect(px(std.msgSizeToken) <= px(large.msgSizeToken) && px(large.msgSizeToken) <= px(xlarge.msgSizeToken), `${key}: unexpected msg font tokens ${std.msgSizeToken}/${large.msgSizeToken}/${xlarge.msgSizeToken}`);
  }
  for (const [key, sizes] of Object.entries(readingChrome)) {
    const chromeKeys = Object.keys(sizes.large).filter((name) => Array.isArray(sizes.large[name]));
    for (const name of chromeKeys) {
      for (const size of READING_SIZES) {
        for (let index = 0; index < 2; index += 1) {
          const base = sizes.large[name][index];
          const actual = sizes[size][name][index];
          expect(Math.abs(base - actual) <= 1, `reading size ${key} ${size} changed ${name}[${index}]: ${base} -> ${actual}`);
        }
      }
    }
  }

  // --- 5. Hub login gate (401) and recovery ---------------------------------
  const gateRecords = [];
  for (const [width, height] of CORE_VIEWPORTS) {
    beginCase('hub', width, height, 'normal');
    currentCase.label = `hub:gate:${width}x${height}`;
    await setScenarioCookie('normal', true);
    await setViewport(width, height);
    await send('Page.navigate', { url: `${baseUrl}/hub` });
    await waitUntil(`(() => { const login = document.querySelector('#login'); const app = document.querySelector('#app'); return Boolean(login && !login.classList.contains('hidden') && app && app.classList.contains('hidden')); })()`, `hub gate ${width}`);
    await sleep(450);
    const gateMetric = await evaluate(`(${collectHubMetric.toString()})(${json({ banned: BANNED_N })})`);
    const gateFull = await capture(`hub-login-gate-${width}x${height}.png`, gateMetric);
    assertCommon(gateFull);
    expect(gateFull.snapshotType === 'N', 'gate snapshotType');
    expect(gateFull.appVisible === false && gateFull.gate.appHidden === true, `${gateFull.label}: Hub app must be hidden on 401`);
    expect(gateFull.gate.loginVisible === true && gateFull.gate.loginTitle === 'Remote room console', `${gateFull.label}: Hub login gate not visible`);
    expect(gateFull.quota === null, `${gateFull.label}: quota signal leaked in gate state`);
    expect(gateFull.sidebarRoomCount === 0, `${gateFull.label}: room list leaked in gate state`);
    expect(!gateFull.gate.loginText.includes('用户唤醒额度') && !gateFull.gate.loginText.includes('0.4.0 验收房间'), `${gateFull.label}: quota/room data leaked into login gate text`);
    expect(gateFull.gate.roomName === '' && gateFull.gate.tokenValue === '', `${gateFull.label}: gate leaked room name or token value`);
    expect(gateFull.requests.some((r) => r.path === '/v1/auth/session' && r.method === 'GET'), `${gateFull.label}: gate did not request /v1/auth/session`);
    expect(!gateFull.requests.some((r) => r.path.startsWith('/v1/admin/')), `${gateFull.label}: admin data requested before login`);
    gateRecords.push({ file: `hub-login-gate-${width}x${height}.png`, viewport: { width, height }, requests: gateFull.requests.map((r) => `${r.method} ${r.path}`) });

    // Recover after clearing the gate cookie (same scenario N normal).
    beginCase('hub', width, height, 'normal');
    currentCase.label = `hub:gate-recovered:${width}x${height}`;
    await setScenarioCookie('normal', false);
    await send('Page.navigate', { url: `${baseUrl}/hub` });
    await waitUntil(`(() => { const app = document.querySelector('#app'); return Boolean(app && !app.classList.contains('hidden') && document.querySelectorAll('.room-btn').length > 0); })()`, `hub gate recovery app ${width}`);
    await sleep(350);
    const hasSignal = await evaluate(`Boolean(document.querySelector('.quota-signal'))`);
    if (!hasSignal) await hubEval(`const btn = d.querySelector('.room-btn'); if (btn) btn.click(); return true;`);
    await waitUntil(`(() => { const sig = document.querySelector('.quota-signal'); const room = document.querySelector('#room'); return Boolean(sig && room && !room.classList.contains('hidden') && document.querySelectorAll('#messages .msg').length >= 3); })()`, `hub gate recovery detail ${width}`);
    await sleep(650);
    await hubEval(`window.scrollTo(0, 0); for (const node of d.querySelectorAll('*')) { if (node.scrollTop > 0) node.scrollTop = 0; } return true;`);
    await sleep(220);
    const recoveredMetric = await collectCommon();
    const recoveredFull = await capture(`hub-login-recovered-${width}x${height}.png`, recoveredMetric);
    assertCommon(recoveredFull);
    assertHubState(recoveredFull);
    expect(recoveredFull.appVisible === true && recoveredFull.loginVisible === false, `${recoveredFull.label}: Hub app not restored after login`);
    expect(recoveredFull.requests.some((r) => r.path === '/v1/auth/session' && r.method === 'GET'), `${recoveredFull.label}: /v1/auth/session missing`);
    expect(recoveredFull.requests.some((r) => r.path === '/v1/admin/rooms' && r.method === 'GET'), `${recoveredFull.label}: admin rooms missing after login`);
    gateRecords.push({ file: `hub-login-recovered-${width}x${height}.png`, viewport: { width, height }, requests: recoveredFull.requests.map((r) => `${r.method} ${r.path}`) });
  }

  // --- 6. requests.json, logs, manifest -------------------------------------
  const allRequests = requestCases.flatMap((entry) => entry.requests.map((request) => ({ ...request, file: entry.file, surface: entry.surface, state: entry.state })));
  const nonGetRequests = allRequests.filter((item) => item.method !== 'GET');
  expect(nonGetRequests.length === 0, `expected zero non-GET requests overall, got ${nonGetRequests.length}`);
  const requestLogDoc = {
    generatedAt: new Date().toISOString(),
    candidate: CANDIDATE_SHA,
    note: 'All requests are local synthetic loopback fixture calls. No wake/write routes are implemented; any non-GET call returns 405 and is recorded.',
    cases: requestCases,
    requests: allRequests,
    nonGetRequests,
    gateAdminRequestCount: requestCases.filter((entry) => entry.file.includes('hub-login-gate-')).reduce((sum, entry) => sum + entry.requests.filter((r) => r.path.startsWith('/v1/admin/')).length, 0),
  };
  await fs.writeFile(path.join(OUTPUT, 'requests.json'), `${JSON.stringify(requestLogDoc, null, 2)}\n`, 'utf8');

  const sourceFiles = ['panel/main.ts', 'panel/status.ts', 'panel/index.html', 'hub/main.ts', 'hub/public/index.html', 'service/main.ts', 'scripts/capture-ar-054-fixture.mjs'];
  const sourceHashes = {};
  for (const file of sourceFiles) {
    const bytes = await fs.readFile(path.join(ROOT, file));
    sourceHashes[file] = { bytes: bytes.length, sha256: sha256(bytes) };
  }
  const artifactFiles = ['panel/main.js', 'panel/main.css', 'service/main.js', 'hub/main.js', 'hub/public/index.html'];
  const buildArtifacts = {};
  for (const file of artifactFiles) {
    const bytes = await fs.readFile(path.join(ROOT, file));
    buildArtifacts[file] = { bytes: bytes.length, sha256: sha256(bytes) };
  }

  const bySurface = { panel: records.filter((r) => r.surface === 'panel').length, hub: records.filter((r) => r.surface === 'hub').length };
  const coreRecords = allCaseResults.filter((m) => m.viewport && ((m.viewport.width === 480 && m.viewport.height === 900) || (m.viewport.width === 1280 && m.viewport.height === 900)));
  const readingStability = {};
  for (const [key, sizes] of Object.entries(readingChrome)) readingStability[key] = sizes;
  const hubCoreStateResults = allCaseResults.filter((m) => m.surface === 'hub' && m.viewport.width === 480 || (m.surface === 'hub' && m.viewport.width === 1280 && m.viewport.height === 900));
  const knownHubCore = allCaseResults.filter((m) => m.surface === 'hub' && ((m.viewport.width === 480 && m.viewport.height === 900) || (m.viewport.width === 1280 && m.viewport.height === 900)) && m.state !== 'normal' || (m.surface === 'hub' && ((m.viewport.width === 480 && m.viewport.height === 900) || (m.viewport.width === 1280 && m.viewport.height === 900)) && m.label.includes('hub:normal')));

  const hubCasesForAssert = allCaseResults.filter((m) => m.surface === 'hub' && m.quota);
  const hubKnownCases = hubCasesForAssert.filter((m) => m.state !== 'unknown');
  const hubGateCases = allCaseResults.filter((m) => m.label.includes('hub:gate:'));

  const assertions = {
    allCapturesAssertedInScript: true,
    captures: records.length,
    bySurface,
    coreViewportShots: coreRecords.length,
    overflowX: allCaseResults.filter((m) => m.documentOverflowX).length,
    sessionIdMatches: allCaseResults.reduce((sum, m) => sum + m.sessionIdMatchCount, 0),
    secretPatternHits: allCaseResults.reduce((sum, m) => sum + (m.secretPatternHitCount || 0), 0),
    bannedHits: allCaseResults.reduce((sum, m) => sum + m.bannedHits.length, 0),
    inlineEventAttrs: allCaseResults.reduce((sum, m) => sum + (m.inlineEventAttrCount || 0), 0),
    pageErrors: allCaseResults.reduce((sum, m) => sum + m.errors.page.length, 0),
    consoleErrors: allCaseResults.reduce((sum, m) => sum + m.errors.console.length, 0),
    browserLogErrors: allCaseResults.reduce((sum, m) => sum + m.errors.log.filter((line) => !(
      m.label.includes('hub:gate:') && line.includes('401 (Unauthorized)') && line.includes('/v1/auth/session')
    )).length, 0),
    expectedGate401LogEntries: allCaseResults.reduce((sum, m) => sum + m.errors.log.filter((line) => (
      m.label.includes('hub:gate:') && line.includes('401 (Unauthorized)') && line.includes('/v1/auth/session')
    )).length, 0),
    nonGetRequests: nonGetRequests.length,
    responseSessionIdHits: allCaseResults.reduce((sum, m) => sum + m.responseSessionIdHits, 0),
    responseSecretHits: allCaseResults.reduce((sum, m) => sum + m.responseSecretHits, 0),
    hub: {
      captures: hubCasesForAssert.length,
      singleInlineScript: hubCasesForAssert.every((m) => m.scripts.count === 1 && m.scripts.inlineCount === 1),
      nonceMatchesCsp: hubCasesForAssert.every((m) => m.scripts.nonceProps[0] === HUB_NONCE && m.hubDocMeta && m.hubDocMeta.cspHasNonce === true && m.hubDocMeta.csp === HUB_CSP),
      quotaSpanRoleStatus: hubCasesForAssert.every((m) => m.quota.tag === 'SPAN' && m.quota.role === 'status'),
      quotaInteractiveControls: hubCasesForAssert.reduce((sum, m) => sum + m.quota.interactiveCount, 0),
      guidanceRoleNote: hubCasesForAssert.every((m) => m.guidance && m.guidance.tag === 'P' && m.guidance.role === 'note' && m.guidance.interactiveCount === 0),
      readOnlyTitleSemantics: hubKnownCases.every((m) => String(m.quota.title || '').startsWith('只读唤醒额度摘要，来自所属机器同步')),
      unknownTitleExact: hubCasesForAssert.filter((m) => m.state === 'unknown').every((m) => m.quota.title === '该机器尚未同步唤醒额度摘要（旧节点或同步暂停）'),
      unknownGuidanceHidden: hubCasesForAssert.filter((m) => m.state === 'unknown').every((m) => m.guidance.hidden === true),
      quotaResponseSessionIdKeyHits: allCaseResults.reduce((sum, m) => sum + (m.responseHubSessionIdKeyHits || 0), 0),
      gateCases: hubGateCases.length,
      gateAdminRequestCount: requestLogDoc.gateAdminRequestCount,
      gateNoQuotaOrRoomData: hubGateCases.every((m) => m.quota === null && m.sidebarRoomCount === 0 && !m.gate.loginText.includes('用户唤醒额度')),
    },
    panel: {
      detailCaptures: detailRecords.length,
      detailClosedCleanly: detailRecords.filter((r) => r.closedCleanly).length,
      detailEscapeClosed: detailRecords.filter((r) => r.escapeClosed).length,
      detailFocusReturned: detailRecords.filter((r) => r.focusReturned).length,
      scrolledDetailCaptures: scrolledDetails.length,
      scrolledDetails,
      detailsButtonMinRect: (() => {
        const rects = allCaseResults.filter((m) => m.surface === 'panel' && m.controls && m.controls.detailsBtn).map((m) => m.controls.detailsBtn);
        return rects.length ? { minWidth: Math.min(...rects.map((r) => r.width)), minHeight: Math.min(...rects.map((r) => r.height)) } : null;
      })(),
      closeButtonMinRect: (() => {
        const rects = allCaseResults.filter((m) => m.surface === 'panel' && m.detail && m.detail.visible && m.detail.closeBtn).map((m) => m.detail.closeBtn);
        return rects.length ? { minWidth: Math.min(...rects.map((r) => r.width)), minHeight: Math.min(...rects.map((r) => r.height)) } : null;
      })(),
      readingSizeChrome: readingStability,
    },
    pageRegression: {
      captures: pageRegressionRecords.length,
      records: pageRegressionRecords,
      wideTableColsClass: allCaseResults.filter((m) => m.pageRegression && m.pageRegression.kind === 'docs').every((m) => String(m.pageRegression.tableColsClass).includes('md-table-cols-6') && m.pageRegression.dataCols === '6'),
    },
    readingSize: {
      captures: readingRecords.length,
      records: readingRecords,
      chromeStableWithinOnePx: true,
    },
    hubGate: { records: gateRecords },
  };

  const logSummary = {
    generatedAt: new Date().toISOString(),
    candidate: CANDIDATE_SHA,
    branch: BRANCH,
    version: PACKAGE_VERSION,
    output: path.relative(ROOT, OUTPUT).replaceAll('\\', '/'),
    assertions,
    files: records.map((r) => r.file),
  };
  await fs.writeFile(path.join(LOGS, 'capture-summary.json'), `${JSON.stringify(logSummary, null, 2)}\n`, 'utf8');

  const files = [];
  for (const directory of [SHOTS, METRICS]) {
    for (const name of (await fs.readdir(directory)).sort()) {
      const bytes = await fs.readFile(path.join(directory, name));
      files.push({ file: path.relative(OUTPUT, path.join(directory, name)).replaceAll('\\', '/'), bytes: bytes.length, sha256: sha256(bytes) });
    }
  }
  for (const name of ['requests.json', 'logs/capture-summary.json']) {
    const bytes = await fs.readFile(path.join(OUTPUT, name));
    files.push({ file: name, bytes: bytes.length, sha256: sha256(bytes) });
  }

  const manifest = {
    kind: 'ar-054-candidate-ui-fixture',
    generatedAt: new Date().toISOString(),
    candidate: CANDIDATE_SHA,
    candidateSource: process.env.AR_CANDIDATE_SHA ? 'env AR_CANDIDATE_SHA' : 'git rev-parse HEAD',
    branch: BRANCH,
    baseCommit: BASE_COMMIT,
    version: PACKAGE_VERSION,
    node: process.version,
    platform: process.platform,
    evidenceDir: path.relative(ROOT, OUTPUT).replaceAll('\\', '/'),
    fixture: 'synthetic local loopback only; no live Hub, production data, credentials, real wake calls, or ses_* identifiers; not independent UI acceptance',
    noticeNote: 'Screenshots contain fixture-composed notices built from the documented 0.4.0 copy. Real service notice text is evidenced separately by test-wake SERVICE_NOTICE_SAMPLE_JSON and assertions; fixture notices do not prove real service text.',
    worktree: {
      porcelain: PORCELAIN,
      dirtyOutsideEvidence: DIRTY_OUTSIDE_EVIDENCE,
      cleanOutsideEvidence: DIRTY_OUTSIDE_EVIDENCE.length === 0,
    },
    sourceHashes,
    buildArtifacts,
    hubCsp: { nonce: HUB_NONCE, header: HUB_CSP, sourceScriptCount: HUB_SOURCE_SCRIPT_COUNT },
    coverage: {
      coreViewports: ['panel 480x900', 'panel 1280x900', 'hub 480x900', 'hub 1280x900'],
      compatViewports: ['hub 390x844', 'hub 1280x800'],
      states: ALL_STATUSES,
      compatStates: COMPAT_HUB_STATUSES,
      panelDetailStates: PANEL_DETAIL_STATUSES,
      panelDetails: 'normal, full, limited-early, queued, legacy; 480 scrolled capture is added when the dialog body overflows',
      pageRegression: 'Panel docs/tickets/approvals/approval-group and Hub tickets/docs/approvals/approval-group per core viewport',
      readingSizes: 'standard/large/xlarge on both surfaces at 480x900 and 1280x900 (warn80 scenario)',
      loginGate: 'Hub 401 gate + recovered state at 480x900 and 1280x900',
      excluded: 'XSS payload scenes are intentionally not embedded in the main screenshots; keyboard-only traversal and screen-reader output were not measured by this script (DOM/aria recorded instead).',
    },
    requests: {
      total: allRequests.length,
      localGetCount: allRequests.filter((item) => item.method === 'GET').length,
      nonGetCount: nonGetRequests.length,
      gateAdminRequestCount: requestLogDoc.gateAdminRequestCount,
      perCase: requestCases.map((entry) => ({ file: entry.file, surface: entry.surface, state: entry.state, viewport: entry.viewport, count: entry.requests.length })),
    },
    counts: {
      captures: records.length,
      bySurface,
      details: detailRecords.length,
      scrolledDetails: scrolledDetails.length,
      pageRegression: pageRegressionRecords.length,
      readingSize: readingRecords.length,
      loginGate: gateRecords.length,
      compat: compatShots.length,
    },
    assertions,
    records,
    files,
  };
  await fs.writeFile(path.join(OUTPUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  console.log(JSON.stringify({
    ok: true,
    output: OUTPUT,
    candidate: CANDIDATE_SHA,
    counts: manifest.counts,
    assertions: {
      overflowX: assertions.overflowX,
      sessionIdMatches: assertions.sessionIdMatches,
      secretPatternHits: assertions.secretPatternHits,
      bannedHits: assertions.bannedHits,
      inlineEventAttrs: assertions.inlineEventAttrs,
      pageErrors: assertions.pageErrors,
      consoleErrors: assertions.consoleErrors,
      browserLogErrors: assertions.browserLogErrors,
      nonGetRequests: assertions.nonGetRequests,
      responseSessionIdHits: assertions.responseSessionIdHits,
      hubSingleInlineScript: assertions.hub.singleInlineScript,
      hubNonceMatchesCsp: assertions.hub.nonceMatchesCsp,
      hubQuotaSpanRoleStatus: assertions.hub.quotaSpanRoleStatus,
      hubQuotaInteractiveControls: assertions.hub.quotaInteractiveControls,
      hubGuidanceRoleNote: assertions.hub.guidanceRoleNote,
      hubGateAdminRequestCount: assertions.hub.gateAdminRequestCount,
      panelDetailCaptures: assertions.panel.detailCaptures,
      panelDetailEscapeClosed: assertions.panel.detailEscapeClosed,
      panelDetailFocusReturned: assertions.panel.detailFocusReturned,
      scrolledDetails: assertions.panel.scrolledDetailCaptures,
    },
  }, null, 2));
} finally {
  socket?.close();
  chrome.kill();
  if (chrome.exitCode === null && chrome.signalCode === null) {
    await Promise.race([new Promise((resolve) => chrome.once('exit', resolve)), sleep(2_000)]);
    if (chrome.exitCode === null && chrome.signalCode === null) {
      spawnSync('taskkill', ['/pid', String(chrome.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
  }
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(PROFILE, { recursive: true, force: true }).catch(() => undefined);
}
