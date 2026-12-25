// Agent Rooms - OpenCode tools.
//
// This file is carried by the Agent Rooms extension and loaded by OpenCode
// while the extension is on. It talks to the same files as the extension's
// local service, under ~/.openchamber-agent-rooms:
//
//   rooms.json          room metadata and membership
//   messages/<id>.jsonl append-only messages
//
// The service polls the files and wakes mentioned sessions with a prompt.
// Keeping the store on disk means a tool call still works when the service is
// restarting, and every session in every project sees the same rooms.

import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { withMessageFileLock } from '../shared/message-file-lock.js';
import { assertNoSessionIdText, redactSessionIdText } from '../shared/session-id-text.js';
import {
  HubCapabilityError,
  inspectHubConfig,
  inspectHubHealth,
} from '../shared/hub-capability.js';

const VERSION = 1;
// 0.4.2 H2 (#57): PLUGIN_VERSION is the package version of this running
// module. VERSION above stays the store schema. Read the installed version
// from the extension root package.json at runtime (never a static JSON
// import, so a hot reload query string and disk updates both resolve).
const PLUGIN_VERSION = '0.5.2';
const DATA_DIR = process.env.OPENCHAMBER_AGENT_ROOMS_DIR?.trim()
  || path.join(os.homedir(), '.openchamber-agent-rooms');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
const WAKE_FILE = path.join(DATA_DIR, 'wake-state.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const MESSAGES_DIR = path.join(DATA_DIR, 'messages');
const WORKSPACE_DIR = path.join(DATA_DIR, 'workspace');
const TICKETS_DIR = path.join(DATA_DIR, 'tickets');
const LOCK_DIR = path.join(DATA_DIR, 'rooms.lock');
// 0.4.2 H2 (#57): the only new runtime file. Best-effort telemetry for the
// service/panel; never holds session ids, tokens, paths or room content.
const RUNTIME_DIR = path.join(DATA_DIR, 'runtime');
const PLUGIN_STATUS_FILE = path.join(RUNTIME_DIR, 'plugin-status.json');
const PLUGIN_STATUS_SCHEMA = 1;
const PLUGIN_STATUS_WRITE_MIN_INTERVAL_MS = 60_000;
const PLUGIN_STATUS_TTL_MS = 24 * 60 * 60 * 1_000;
const PLUGIN_STATUS_FUTURE_SKEW_MS = 5 * 60 * 1_000;
const PLUGIN_STATUS_RENAME_RETRY_MS = [20, 40, 80, 160];
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const PACKAGE_FILE_URL = new URL('../package.json', import.meta.url);
const REQUIRED_RUNTIME_FILES = [
  new URL('../shared/hub-capability.js', import.meta.url),
  new URL('../shared/message-file-lock.js', import.meta.url),
  new URL('../shared/session-id-text.js', import.meta.url),
];
const PLUGIN_STARTED_AT = Date.now();

const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HUMAN_ALIASES = new Set(['user', 'you', 'human']);
const MAX_CHAT_TEXT = 2000;
const MAX_DOC_BYTES = 256 * 1024;
const MAX_DOCS_PER_ROOM = 1000;
const MAX_DOC_TITLE = 120;
const MAX_DOC_SUMMARY = 240;
const MAX_DOC_READ = 24_000;
const MAX_DOC_REFS = 8;
const DOC_ID_RE = /^d_[a-z0-9_]+$/;
const MAX_TICKETS_PER_ROOM = 500;
const MAX_TICKET_TITLE = 160;
const MAX_TICKET_DESCRIPTION = 20_000;
const MAX_TICKET_COMMENT = 2_000;
const MAX_TICKET_EVENTS = 500;
const MAX_TICKET_READ = 8_000;
const TICKET_ID_RE = /^t_[a-z0-9_]+$/;
const TICKET_STATUSES = ['open', 'doing', 'blocked', 'done', 'cancelled'];
const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'];
// v0.5.2: dueAt is a UTC epoch millisecond timestamp within 2000-01-01..2100-01-01.
const DUE_MIN = 946684800000;
const DUE_MAX = 4102444800000;
const DUE_DAY_MS = 24 * 60 * 60 * 1_000;
const DUE_FORMAT_ERROR = 'due must be an ISO-8601 timestamp with timezone offset, local "YYYY-MM-DD HH:00", "none", "" or null to clear, or omitted to keep it.';
const DUE_RANGE_ERROR = 'due must be a safe integer timestamp between 2000-01-01 and 2100-01-01.';
const dueLocalError = (value) => `due local time "${value}" is nonexistent or ambiguous in the host timezone. Use an ISO-8601 timestamp with an explicit offset.`;
const APPROVALS_DIR = path.join(DATA_DIR, 'approvals');
const MAX_APPROVALS_PER_ROOM = 500;
const MAX_APPROVAL_TITLE = 200;
const MAX_APPROVAL_BODY = 4_000;
const MAX_APPROVAL_OPTIONS = 6;
const MAX_APPROVAL_OPTION_VALUE = 80;
const MAX_APPROVAL_OPTION_LABEL = 120;
const MAX_APPROVAL_MESSAGE = 2_000;
const MAX_APPROVAL_EVENTS = 200;
const APPROVAL_ID_RE = /^a_[a-f0-9]{12}$/;
const INQUIRY_GROUP_KIND = 'inquiry-group';
const MAX_INQUIRY_QUESTIONS = 12;
const MAX_INQUIRY_QUESTION_ID = 64;
const INQUIRY_QUESTION_ID_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const MAX_INQUIRY_QUESTION_PROMPT = 400;
const MAX_INQUIRY_QUESTION_OPTIONS = 6;
const MAX_INQUIRY_ANSWER_TEXT = 500;
const INQUIRY_QUESTION_KINDS = ['choice', 'text', 'boolean'];
const APPROVAL_KINDS = ['approval', 'inquiry', INQUIRY_GROUP_KIND];
const APPROVAL_STATUSES = ['pending', 'approved', 'denied', 'answered', 'expired', 'cancelled'];
const APPROVAL_DEFAULT_TTL_MS = {
  approval: 24 * 60 * 60 * 1_000,
  inquiry: 72 * 60 * 60 * 1_000,
  [INQUIRY_GROUP_KIND]: 72 * 60 * 60 * 1_000,
};
const APPROVAL_MIN_TTL_MINUTES = 10;
const APPROVAL_MAX_TTL_MINUTES = 7 * 24 * 60;
const MAX_READ = 100;
const MAX_TRANSCRIPT = 20_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 0.4.2 H1/H2 (#56/#57). Success results stay the plain `{ content }` shape;
// the WeakSet only marks results produced by ok() so the execute wrapper can
// append the non-blocking H2 warning line without changing the shape.
const okResults = new WeakSet();
const ok = (content, transientSessionIds = []) => {
  let safe = redactSessionIdText(String(content));
  for (const entry of transientSessionIds) safe = safe.replaceAll(entry.marker, entry.sessionId);
  const result = { content: safe };
  okResults.add(result);
  return result;
};
const fail = (message) => ({ content: `Agent Rooms: ${redactSessionIdText(String(message))}` });

// ---------------------------------------------------------------------------
// Write-path text guards (H4 bare session IDs, H5 question-mark garbling)
//
// H4: reject bare session ID tokens in human-readable room text. The shared
// `session-id-text.js` guard stays the source of truth for complete ses_ tokens
// (including legacy short tokens and underscore-delimited marker exceptions);
// this local guard only adds the explicit write error hint requested for room
// tools. Kept inside plugin/index.js so the extension's 11-file runtime map
// needs no extra shared module.
//
// H5: reject garbled runs of question marks outside URLs and code snippets.
// Normal questions (single ? / ？, or incidental ??), URL query strings and
// Markdown/HTML code segments are exempt.

export const BARE_SESSION_ID_RE = /\bses_[A-Za-z0-9]{10,}/;

export function sessionIdWriteError(field = 'Text') {
  return `${field} must not contain a session ID. Use a role name, ticket number, or document id instead（请改用角色名、工单号或文档号）。`;
}

export function assertNoSessionIdForWrite(value, field = 'Text') {
  const text = String(value ?? '');
  if (BARE_SESSION_ID_RE.test(text)) {
    throw new Error(sessionIdWriteError(field));
  }
  try {
    assertNoSessionIdText(value, field);
  } catch {
    throw new Error(sessionIdWriteError(field));
  }
}

export const GARBLED_QUESTION_RUN_MIN = 3;
export const GARBLED_QUESTION_RUN_HARD = 4;
export const GARBLED_QUESTION_RATIO_MIN = 0.1;
export const GARBLED_DENSE_PAIR_MARKS_MIN = 4;
export const GARBLED_DENSE_PAIR_RATIO_MIN = 0.5;

const QUESTION_CHARS = new Set(['?', '？']);

function stripProtectedText(value) {
  return String(value ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/<pre\b[\s\S]*?<\/pre>/gi, ' ')
    .replace(/<code\b[\s\S]*?<\/code>/gi, ' ')
    .replace(/``[^`\r\n]*``/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`）】]+/gi, ' ')
    .replace(/\bwww\.[^\s<>"'`）】]+/gi, ' ')
    .replace(/(^|[\s(（\[【])\/[^\s<>"'`）】]*\?[^\s<>"'`）】]*/g, '$1 ')
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^\s<>"'`）】]*\?[^\s<>"'`）】]*/gi, ' ');
}

export function inspectQuestionMarkGarbling(value) {
  const unprotected = stripProtectedText(value);
  let longestRun = 0;
  let run = 0;
  let questionMarks = 0;
  for (const char of unprotected) {
    if (QUESTION_CHARS.has(char)) {
      questionMarks += 1;
      run += 1;
      if (run > longestRun) longestRun = run;
    } else {
      run = 0;
    }
  }
  const visibleChars = [...unprotected.replace(/\s+/g, '')].length;
  const ratio = visibleChars > 0 ? questionMarks / visibleChars : 0;
  const byHardRun = longestRun >= GARBLED_QUESTION_RUN_HARD;
  const byRunAndRatio = longestRun >= GARBLED_QUESTION_RUN_MIN && ratio >= GARBLED_QUESTION_RATIO_MIN;
  const byDensePairs = questionMarks >= GARBLED_DENSE_PAIR_MARKS_MIN
    && longestRun >= 2
    && ratio >= GARBLED_DENSE_PAIR_RATIO_MIN;
  return {
    garbled: questionMarks > 0 && (byHardRun || byRunAndRatio || byDensePairs),
    longestRun,
    questionMarks,
    visibleChars,
    ratio,
  };
}

export function garbledQuestionMarkError(field = 'Message text') {
  return `${field} looks garbled by an encoding problem: abnormal consecutive question marks were found outside URLs and code snippets. Check the encoding and resend（${field} 疑似编码乱码：URL 与代码片段之外出现异常连续问号，请检查编码后重发）。`;
}

export function assertNoGarbledQuestionMarks(value, field = 'Message text') {
  if (inspectQuestionMarkGarbling(value).garbled) {
    throw new Error(garbledQuestionMarkError(field));
  }
}

// H1 errors replace the whole result with two lines (verbatim 0.4.2 spec
// §3.1): what happened + data unchanged, then the recovery step. No prefix
// and no H2 line is ever appended to them.
const H1_ERROR_CONTENT = {
  AR_TOOL_UNAVAILABLE: 'Agent Rooms [AR_TOOL_UNAVAILABLE]: 房间工具当前不可用，本次操作未执行，房间数据未更改。\n恢复：重启 OpenCode（或重新加载 Agent Rooms 扩展）后重试；若仍失败，请把诊断码 AR_TOOL_UNAVAILABLE 告知用户。',
  AR_SERVICE_UNAVAILABLE: 'Agent Rooms [AR_SERVICE_UNAVAILABLE]: 房间服务未响应，本次操作未执行，房间数据未更改。\n恢复：重启 OpenCode 后重试；若仍失败，请把诊断码 AR_SERVICE_UNAVAILABLE 告知用户。',
  AR_PLUGIN_LOAD_FAILED: 'Agent Rooms [AR_PLUGIN_LOAD_FAILED]: 房间插件加载失败，本次操作未执行，房间数据未更改。\n恢复：重新安装当前版本 Agent Rooms 扩展，然后重启 OpenCode；若仍失败，请把诊断码 AR_PLUGIN_LOAD_FAILED 告知用户。',
};
const h1Error = (code) => ({ content: H1_ERROR_CONTENT[code] });
const SERVICE_UNAVAILABLE_CODES = new Set(['AR_SERVICE_UNAVAILABLE', 'SERVICE_FAILED', 'NO_SERVICE']);

function compareSemver(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

function normalizeSemver(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SEMVER_RE.test(trimmed) ? trimmed : null;
}

// Installed package version: extension root package.json, read fresh so a
// disk update is noticed by a running process. Missing/invalid -> null.
async function readInstalledVersion() {
  try {
    const parsed = JSON.parse(await fs.readFile(PACKAGE_FILE_URL, 'utf8'));
    return normalizeSemver(parsed?.version);
  } catch {
    return null;
  }
}

async function readStatusFileRaw() {
  try {
    const parsed = JSON.parse(await fs.readFile(PLUGIN_STATUS_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Plan A1: the service merges a tiny `service` block ({ runtimeVersion,
// updatedAt, startedAt }) into this same runtime file once at startup. Keep a
// structurally valid block when the plugin rewrites the file; missing, corrupt
// or invalid fields are dropped (then the service version is simply unknown).
function sanitizeServiceStatus(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (record.schema !== PLUGIN_STATUS_SCHEMA) return null;
  const raw = record.service;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const runtimeVersion = normalizeSemver(raw.runtimeVersion);
  if (!runtimeVersion) return null;
  const updatedAt = raw.updatedAt;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return null;
  const startedAt = typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) && raw.startedAt > 0
    ? raw.startedAt
    : null;
  return { runtimeVersion, updatedAt, startedAt };
}

// Running service version: runtime/plugin-status.json `service.runtimeVersion`
// (plan A1; no existing file is touched). Only a fresh, valid block counts;
// missing / invalid / stale / future -> null -> unknown, never a false alarm.
async function readServiceRuntimeVersion() {
  const service = sanitizeServiceStatus(await readStatusFileRaw());
  if (!service) return null;
  const age = Date.now() - service.updatedAt;
  if (age > PLUGIN_STATUS_TTL_MS || age < -PLUGIN_STATUS_FUTURE_SKEW_MS) return null;
  return service.runtimeVersion;
}

// H2 tool warning: appended to a successful result with a blank line in
// front. Returns null when versions agree, are missing/invalid, or the
// running side is newer (ahead). Never claims service staleness when the
// service did not report its version.
async function pluginStaleLine() {
  try {
    const installed = await readInstalledVersion();
    if (!installed) return null;
    const pluginStale = compareSemver(PLUGIN_VERSION, installed) < 0;
    const serviceVersion = await readServiceRuntimeVersion();
    const serviceStale = serviceVersion !== null && compareSemver(serviceVersion, installed) < 0;
    if (!pluginStale && !serviceStale) return null;
    if (pluginStale && serviceStale) {
      return `Agent Rooms [AR_PLUGIN_STALE]: 插件已更新，需重启 OpenCode 生效（运行 v${PLUGIN_VERSION} · 已安装 v${installed}；房间服务同样待重启）。本次操作已按运行版本完成。`;
    }
    if (pluginStale) {
      return `Agent Rooms [AR_PLUGIN_STALE]: 插件已更新，需重启 OpenCode 生效（运行 v${PLUGIN_VERSION} · 已安装 v${installed}）。本次操作已按运行版本完成。`;
    }
    return `Agent Rooms [AR_SERVICE_STALE]: 房间服务已更新，需重启 OpenCode 生效（运行 v${serviceVersion} · 已安装 v${installed}）。本次操作已按运行版本完成。`;
  } catch {
    return null;
  }
}

// Setup must have completed before a registered tool runs; when it did not
// (or registration stopped part-way) the wrapper reports AR_TOOL_UNAVAILABLE
// instead of executing against a half-initialized plugin.
//
// Registration is authoritative at the transform callback, not at the end of
// setup: the host records the callback and may run it on the next State.get
// (0.4.2 defers it past setup's await). `registrationAttempted` keeps the
// "callback has not run yet" state separate from a real partial/complete
// failure, so telemetry never reports a false unavailable before the host
// actually tried to register the tools.
let pluginReady = false;
let registrationAttempted = false;
let publishedToolsState = null;

function toolsState() {
  if (!registrationAttempted) return 'unknown';
  return pluginReady ? 'ready' : 'unavailable';
}

// Publish only when the observed registration result changes, so repeated
// State.get callbacks (the host runs them several times per reload) do not
// rewrite the file over and over. Best-effort like every status write.
async function publishPluginStatus() {
  const state = toolsState();
  if (state === publishedToolsState) {
    if (statusWriteInFlight) await statusWriteInFlight.catch(() => {});
    return;
  }
  publishedToolsState = state;
  await writePluginStatus(true);
}

// Install completeness check for the callable entry (root cause of the 0.3.12
// incident: a missing shared/* file). The three static imports are already in
// memory, so a missing file means the on-disk install is broken and the next
// reload will fail: refuse to run and ask for a reinstall instead of silently
// writing with a broken install.
async function installationComplete() {
  try {
    for (const file of REQUIRED_RUNTIME_FILES) await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

let lastStatusWriteAt = 0;
let statusWriteInFlight = null;

// Throttled atomic write of DATA_DIR/runtime/plugin-status.json. Temp file +
// same-directory rename; On Windows a rename can briefly hit EPERM/EACCES/
// EBUSY (antivirus, indexer) so retry a few times and always clean the temp
// file. Every failure is swallowed: telemetry never affects a tool call.
async function writePluginStatus(force = false) {
  const now = Date.now();
  if (!force && now - lastStatusWriteAt < PLUGIN_STATUS_WRITE_MIN_INTERVAL_MS) return;
  if (statusWriteInFlight) return statusWriteInFlight;
  lastStatusWriteAt = now;
  statusWriteInFlight = (async () => {
    let tmp = null;
    try {
      // Plan A1: read-modify-write, keeping a valid `service` block the
      // service merged at startup. A missing/corrupt file or invalid block is
      // simply dropped (the service side then reads as unknown).
      const service = sanitizeServiceStatus(await readStatusFileRaw());
      const status = {
        schema: PLUGIN_STATUS_SCHEMA,
        runtimeVersion: PLUGIN_VERSION,
        updatedAt: now,
        startedAt: PLUGIN_STARTED_AT,
        tools: toolsState(),
      };
      if (service) status.service = service;
      const payload = JSON.stringify(status, null, 2);
      await fs.mkdir(RUNTIME_DIR, { recursive: true });
      tmp = `${PLUGIN_STATUS_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, payload, 'utf8');
      for (let attempt = 0; ; attempt += 1) {
        try {
          await fs.rename(tmp, PLUGIN_STATUS_FILE);
          tmp = null;
          return;
        } catch (error) {
          const code = error?.code;
          const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
          if (retryable && attempt < PLUGIN_STATUS_RENAME_RETRY_MS.length) {
            await sleep(PLUGIN_STATUS_RENAME_RETRY_MS[attempt]);
            continue;
          }
          throw error;
        }
      }
    } catch {
      // Best-effort telemetry only.
    } finally {
      if (tmp) {
        try { await fs.rm(tmp, { force: true }); } catch { /* ignore */ }
      }
      statusWriteInFlight = null;
    }
  })();
  return statusWriteInFlight;
}

const normalize = (value) => String(value ?? '').trim().toLowerCase();

// The human is not a room member (there is no session to wake), so the room
// carries a pseudo-handle for mentions. `@user` is the public spelling; the
// aliases stay usable unless a real member already owns that handle.
function canonicalMention(value, room) {
  const handle = normalize(value).replace(/^@/, '');
  if (!HANDLE_RE.test(handle)) return null;
  if (HUMAN_ALIASES.has(handle) && !room.members.some((member) => member.handle === handle)) {
    return humanMentionHandle(room) ?? handle;
  }
  return handle;
}

function humanMentionHandle(room) {
  for (const handle of ['user', 'you', 'human']) {
    if (!room.members.some((member) => member.handle === handle)) return handle;
  }
  return null;
}

const slugify = (value) => normalize(value)
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 40);

const newId = (prefix) => `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;

const emptyStore = () => ({ v: VERSION, rooms: [] });

async function ensureDirs() {
  await fs.mkdir(MESSAGES_DIR, { recursive: true });
}

async function readStore() {
  try {
    const raw = await fs.readFile(ROOMS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== VERSION || !Array.isArray(parsed.rooms)) return emptyStore();
    return parsed;
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyStore();
    throw error;
  }
}

async function writeStore(store) {
  await ensureDirs();
  const tmp = `${ROOMS_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(store, null, 2), 'utf8');
  await fs.rename(tmp, ROOMS_FILE);
}

async function acquireLock() {
  await ensureDirs();
  const started = Date.now();
  for (;;) {
    try {
      await fs.mkdir(LOCK_DIR);
      return;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        const stat = await fs.stat(LOCK_DIR);
        if (Date.now() - stat.mtimeMs > 5_000) {
          await fs.rm(LOCK_DIR, { recursive: true, force: true });
          continue;
        }
      } catch {
        // The lock disappeared between mkdir and stat; retry at once.
      }
      if (Date.now() - started > 6_000) {
        throw new Error('the rooms store is busy; try again');
      }
      await sleep(25 + Math.floor(Math.random() * 40));
    }
  }
}

async function releaseLock() {
  await fs.rm(LOCK_DIR, { recursive: true, force: true }).catch(() => undefined);
}

async function withStore(mutate) {
  await acquireLock();
  try {
    const store = await readStore();
    const result = await mutate(store);
    await writeStore(store);
    return result;
  } finally {
    await releaseLock();
  }
}

function findRoom(store, ref) {
  const needle = normalize(ref);
  if (!needle) return null;
  return store.rooms.find((room) => (
    room.id === ref
    || normalize(room.name) === needle
    || slugify(room.name) === needle
  )) ?? null;
}

function memberOf(room, sessionId) {
  return room.members.find((member) => member.sessionId === sessionId) ?? null;
}

// Only the lead changes membership. A room created from the panel is led by the
// human, which has no session; an agent-created room is led by its creator.
function leadSession(room) {
  if (room.createdBy === 'user') return null;
  if (room.leadSessionId) return room.leadSessionId;
  if (room.members.some((member) => member.sessionId === room.createdBy)) return room.createdBy;
  return room.members.find((member) => member.handle === room.owner)?.sessionId ?? null;
}

function leadMember(room) {
  const sessionId = leadSession(room);
  return sessionId ? memberOf(room, sessionId) : null;
}

function isLead(room, sessionId) {
  return Boolean(sessionId) && leadSession(room) === sessionId;
}

function ticketActor(room, member) {
  return { kind: 'agent', handle: member.handle };
}

function leadName(room) {
  const lead = leadMember(room);
  if (lead) return `@${lead.handle}`;
  if (room.createdBy === 'user') return 'the user';
  return room.owner ? `@${room.owner}` : 'nobody';
}

function addDenied(room) {
  if (room.createdBy === 'user') {
    return `#${room.name} is led by the user; add this session from the Agent Rooms panel.`;
  }
  const who = leadName(room);
  return `only the room lead can add members to #${room.name}. The lead is ${who}; ask ${who} to add this session with room_add.`;
}

// OpenChamber stores one brief per lead (负责人) in <app data>/leads/<id>.md.
// Only those sessions may join a room. When the folder exists but is empty the
// workspace has no leads, so the restriction is skipped and rooms stay usable.
const SERVICE_DATA_DIR = process.env.OPENCHAMBER_SERVICE_DATA_DIR?.trim();
const LEADS_DIR_OVERRIDE = process.env.OPENCHAMBER_AGENT_ROOMS_LEADS_DIR?.trim();
const LEAD_ID_RE = /^ses_[A-Za-z0-9]+$/;
const LEAD_CACHE_MS = 5_000;

function leadsCandidates() {
  if (LEADS_DIR_OVERRIDE) return [LEADS_DIR_OVERRIDE];
  const candidates = [];
  if (SERVICE_DATA_DIR) {
    candidates.push(path.join(path.resolve(SERVICE_DATA_DIR, '..', '..'), 'leads'));
  }
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  candidates.push(path.join(configHome, 'openchamber', 'leads'));
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'OpenChamber', 'leads'));
  candidates.push(path.join(os.homedir(), 'Library', 'Application Support', 'openchamber', 'leads'));
  return [...new Set(candidates)];
}

let leadCache = { at: 0, dir: null, ids: [] };

async function leadSnapshot() {
  if (Date.now() - leadCache.at < LEAD_CACHE_MS) return leadCache;
  let dir = null;
  for (const candidate of leadsCandidates()) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) {
        dir = candidate;
        break;
      }
    } catch {
      // Try the next candidate.
    }
  }
  let ids = [];
  if (dir) {
    try {
      ids = (await fs.readdir(dir))
        .filter((name) => name.endsWith('.md'))
        .map((name) => name.endsWith('.entry.md')
          ? name.slice(0, -'.entry.md'.length)
          : name.slice(0, -'.md'.length))
        .filter((id) => LEAD_ID_RE.test(id))
        .sort();
    } catch {
      ids = [];
    }
  }
  leadCache = { at: Date.now(), dir, ids };
  return leadCache;
}

async function rejectNonLead(room, sessionId) {
  const leads = await leadSnapshot();
  if (!leads.ids.length) return null;
  if (leads.ids.includes(sessionId)) return null;
  return `only sessions marked as a lead (负责人) can join a room; ${sessionId} is not one.`;
}

function uniqueHandle(room, desired, sessionId) {
  const wanted = normalize(desired).replace(/^@/, '');
  const base = (HANDLE_RE.test(wanted) ? wanted : `agent-${String(sessionId).slice(-4)}`).slice(0, 28);
  let candidate = base;
  let suffix = 2;
  while (room.members.some((member) => member.sessionId !== sessionId && member.handle === candidate)) {
    candidate = `${base.slice(0, 26)}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function roomFile(roomId) {
  return path.join(MESSAGES_DIR, `${roomId}.jsonl`);
}

async function appendMessage(roomId, message) {
  await ensureDirs();
  assertNoSessionIdText(message?.text, 'Message text');
  const safe = { ...message, text: redactSessionIdText(String(message?.text ?? '')) };
  await withMessageFileLock(roomFile(roomId), () => fs.appendFile(roomFile(roomId), `${JSON.stringify(safe)}\n`, 'utf8'));
}

async function readMessages(roomId) {
  try {
    const raw = await fs.readFile(roomFile(roomId), 'utf8');
    const messages = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        if (message && message.v === VERSION && typeof message.id === 'string') messages.push(message);
      } catch {
        // A half-written line stays skipped; the next append completes normally.
      }
    }
    return messages;
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Room workspace documents
//
// The same files the service and panel use: workspace/<roomId>/index.json holds
// metadata, each document body is its own .md or .txt file.

function workspaceDir(roomId) {
  return path.join(WORKSPACE_DIR, roomId);
}

function docIndexFile(roomId) {
  return path.join(workspaceDir(roomId), 'index.json');
}

async function readDocIndex(roomId) {
  try {
    const raw = await fs.readFile(docIndexFile(roomId), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.docs)) return { v: 1, docs: [] };
    return {
      v: 1,
      docs: parsed.docs
        .filter((doc) => doc && typeof doc.id === 'string' && DOC_ID_RE.test(doc.id))
        // v0.5.2: old documents have no ticketId/archivedAt; they read as null
        // without rewriting the file until the document itself changes.
        .map((doc) => ({
          ...doc,
          ticketId: typeof doc.ticketId === 'string' && TICKET_ID_RE.test(doc.ticketId) ? doc.ticketId : null,
          archivedAt: Number.isSafeInteger(doc.archivedAt) ? doc.archivedAt : null,
        })),
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { v: 1, docs: [] };
    throw error;
  }
}

async function writeDocIndex(roomId, index) {
  const dir = workspaceDir(roomId);
  await fs.mkdir(dir, { recursive: true });
  const target = docIndexFile(roomId);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const safeIndex = {
    ...index,
    docs: index.docs.map((doc) => ({
      ...doc,
      author: sanitizeTicketActor(doc.author),
      updatedBy: sanitizeTicketActor(doc.updatedBy),
    })),
  };
  await fs.writeFile(tmp, JSON.stringify(safeIndex, null, 2), 'utf8');
  await fs.rename(tmp, target);
}

function docContentFile(roomId, doc) {
  if (!DOC_ID_RE.test(doc.id)) throw new Error('invalid document id');
  return path.join(workspaceDir(roomId), `${doc.id}.${doc.format === 'text' ? 'txt' : 'md'}`);
}

async function readDocContent(roomId, doc) {
  try {
    return await fs.readFile(docContentFile(roomId, doc), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

async function writeDocContent(roomId, doc, content) {
  const dir = workspaceDir(roomId);
  await fs.mkdir(dir, { recursive: true });
  const target = docContentFile(roomId, doc);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, target);
}

async function removeDocContent(roomId, doc) {
  await fs.rm(docContentFile(roomId, doc), { force: true }).catch(() => undefined);
}

function findDoc(index, ref) {
  const needle = normalize(ref);
  if (!needle) return null;
  return index.docs.find((doc) => doc.id === ref || normalize(doc.title) === needle) ?? null;
}

function docRef(doc) {
  return { id: doc.id, title: doc.title, rev: doc.rev, bytes: doc.bytes };
}

// Turn the document references a sender wrote into immutable snapshots. Auto
// extraction covers the common case (the id is already in the text); the
// explicit `docs` field is for title-only prose and for extra refs.
function resolveDocRefs(index, text, values) {
  const refs = [];
  const seen = new Set();
  const missing = [];
  const unresolved = [];
  if (Array.isArray(values) && values.length > MAX_DOC_REFS) {
    return { refs, missing, unresolved, overflow: true };
  }
  const add = (doc) => {
    if (!doc || seen.has(doc.id)) return;
    if (refs.length >= MAX_DOC_REFS) return;
    seen.add(doc.id);
    refs.push(docRef(doc));
  };
  for (const value of Array.isArray(values) ? values : []) {
    const raw = String(value ?? '').trim();
    if (!raw) continue;
    const doc = findDoc(index, raw);
    if (doc) add(doc);
    else missing.push(raw);
  }
  for (const match of String(text).matchAll(/d_[a-z0-9_]+/g)) {
    if (seen.has(match[0])) continue;
    const doc = findDoc(index, match[0]);
    if (doc) add(doc);
    else if (!unresolved.includes(match[0])) unresolved.push(match[0]);
  }
  return { refs, missing, unresolved, overflow: false };
}

function cleanDocTitle(value) {
  const title = String(value ?? '').trim().replace(/\s+/g, ' ');
  assertNoSessionIdForWrite(title, 'Document title');
  if (!title) throw new Error('title is required.');
  if (title.length > MAX_DOC_TITLE) throw new Error(`title is longer than ${MAX_DOC_TITLE} characters.`);
  return title;
}

function cleanDocContent(value) {
  const content = String(value ?? '');
  assertNoSessionIdForWrite(content, 'Document content');
  if (Buffer.byteLength(content, 'utf8') > MAX_DOC_BYTES) {
    throw new Error(`content is larger than ${Math.round(MAX_DOC_BYTES / 1024)} KB.`);
  }
  return content;
}

function cleanDocSummary(value, content) {
  const explicit = String(value ?? '').trim().replace(/\s+/g, ' ');
  assertNoSessionIdForWrite(explicit || content, 'Document summary');
  if (explicit) return explicit.slice(0, MAX_DOC_SUMMARY);
  const first = content
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find(Boolean) ?? '';
  return first.slice(0, MAX_DOC_SUMMARY);
}

function cleanDocFormat(value, fallback = 'markdown') {
  if (value === undefined) return fallback;
  return value === 'text' ? 'text' : value === 'markdown' ? 'markdown' : fallback;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function docAuthorLabel(author) {
  return author?.kind === 'user' ? 'the user' : `@${author?.handle ?? 'agent'}`;
}

async function appendDocEvent(room, text, doc) {
  const message = messageFor(room, { kind: 'system', handle: 'rooms' }, text, [], true);
  if (doc) message.docRefs = [docRef(doc)];
  await appendMessage(room.id, message);
}

function messageFor(room, author, text, mentions, silent = false, topic) {
  return {
    v: VERSION,
    id: newId('m'),
    roomId: room.id,
    ts: Date.now(),
    author: { kind: author.kind, handle: author.handle },
    text,
    mentions,
    ...(silent ? { silent: true } : {}),
    ...(topic ? { topic } : {}),
  };
}

function parseMentions(text, explicit, room, authorHandle) {
  const found = new Set();
  const self = normalize(authorHandle).replace(/^@/, '');
  const add = (handle) => {
    if (!handle) return;
    if (handle !== 'everyone' && self && handle === self) return;
    found.add(handle);
  };
  for (const match of String(text).matchAll(/@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g)) {
    add(canonicalMention(match[1], room));
  }
  for (const value of Array.isArray(explicit) ? explicit : []) {
    add(canonicalMention(value, room));
  }
  return [...found];
}

// ---------------------------------------------------------------------------
// Wake receipts for room_post
//
// The tool must not say "woken" when the service only queued the mention. The
// service keeps its queues in wake-state.json: a message is pending until
// sessions.send succeeded, and a full pool is visible as used >= limit. wake
// now waits briefly for the force debounce, so a healthy delivery can be
// reported as delivered; everything else is reported honestly as scheduled or
// queued.

const MAX_WAKE_TARGETS = 12;
const WAKE_AGENT_DEFAULT = 0;
const WAKE_AGENT_LEGACY_DEFAULT = 100;
const WAKE_AGENT_MIN = 0;
const WAKE_AGENT_MAX = 1_000;
const WAKE_ROOM_DEFAULT = 0;
const WAKE_ROOM_LEGACY_DEFAULT = 40;
const WAKE_ROOM_MIN = 0;
const WAKE_ROOM_MAX = 1_000;
const HOST_PROMPT_LIMIT_DEFAULT = 60;
const HOST_PROMPT_LIMIT_MIN = 1;
const HOST_PROMPT_LIMIT_MAX = 10_000;
const HOST_PROMPT_WINDOW_DEFAULT = 3_600_000;
const HOST_PROMPT_WINDOW_MIN = 60_000;
const HOST_PROMPT_WINDOW_MAX = 86_400_000;
const HOST_PROMPT_MARGIN_MS = 1_000;
// The service batches ordinary agent-to-agent mentions for two minutes.
const WAKE_AGENT_COALESCE_MS = 120_000;
const WAKE_AGENT_COALESCE_S = WAKE_AGENT_COALESCE_MS / 1_000;
const QUOTA_WARN_PERCENT_DEFAULT = 80;
const QUOTA_OUTPUT_MAX_BYTES = 2_048;
const QUOTA_REASON_VALUES = new Set([
  'agent-budget',
  'human-budget',
  'force-budget',
  'room-budget',
  'host-limit',
  'recipient-limit',
  'send-failed',
  'unconfirmed',
]);

function readWakeAgentMode() {
  const envMode = process.env.OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE ?? process.env.WAKE_AGENT_MODE;
  if (envMode !== undefined) {
    if (envMode === 'off' || envMode === 'legacy') return envMode;
    console.warn(`Agent Rooms plugin: wake.agentMode=${JSON.stringify(envMode)} is invalid (expected off or legacy); using off`);
    return 'off';
  }
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
    const mode = parsed?.wake?.agentMode;
    if (mode === undefined) return 'off';
    if (mode === 'off' || mode === 'legacy') return mode;
    console.warn(`Agent Rooms plugin: config.json wake.agentMode=${JSON.stringify(mode)} is invalid (expected off or legacy); using off`);
  } catch (error) {
    if (error?.code !== 'ENOENT') console.warn(`Agent Rooms plugin: could not read ${CONFIG_FILE}; using wake.agentMode=off:`, error);
  }
  return 'off';
}

const WAKE_AGENT_MODE = readWakeAgentMode();
const WAKE_HUMAN_LIMIT = WAKE_AGENT_MODE === 'legacy' ? 10 : 50;
const WAKE_FORCE_LIMIT = WAKE_AGENT_MODE === 'legacy' ? 10 : 60;

function configuredWakeLimit(value, min, max, field, fallback) {
  if (value === undefined) return fallback;
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) return value;
  console.warn(`Agent Rooms plugin: config.json ${field}=${JSON.stringify(value)} is invalid (expected an integer ${min}-${max}); using ${fallback}`);
  return fallback;
}

function readWakeLimitConfig() {
  const defaults = {
    agentLimit: WAKE_AGENT_MODE === 'legacy' ? WAKE_AGENT_LEGACY_DEFAULT : WAKE_AGENT_DEFAULT,
    roomLimit: WAKE_AGENT_MODE === 'legacy' ? WAKE_ROOM_LEGACY_DEFAULT : WAKE_ROOM_DEFAULT,
    hostPromptLimit: HOST_PROMPT_LIMIT_DEFAULT,
    hostPromptWindowMs: HOST_PROMPT_WINDOW_DEFAULT,
  };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn(`Agent Rooms plugin: could not read ${CONFIG_FILE}; using default wake limits:`, error);
    }
    return defaults;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.warn('Agent Rooms plugin: config.json must be a JSON object; using default wake limits');
    return defaults;
  }
  const wake = parsed.wake;
  if (wake === undefined) return defaults;
  if (!wake || typeof wake !== 'object' || Array.isArray(wake)) {
    console.warn('Agent Rooms plugin: config.json wake must be an object; using default wake limits');
    return defaults;
  }
  return {
    agentLimit: configuredWakeLimit(wake.agentLimit, WAKE_AGENT_MODE === 'legacy' ? 1 : WAKE_AGENT_MIN, WAKE_AGENT_MAX, 'wake.agentLimit', defaults.agentLimit),
    roomLimit: configuredWakeLimit(wake.roomLimit, WAKE_ROOM_MIN, WAKE_ROOM_MAX, 'wake.roomLimit', defaults.roomLimit),
    hostPromptLimit: configuredWakeLimit(
      wake.hostPromptLimit,
      HOST_PROMPT_LIMIT_MIN,
      HOST_PROMPT_LIMIT_MAX,
      'wake.hostPromptLimit',
      HOST_PROMPT_LIMIT_DEFAULT,
    ),
    hostPromptWindowMs: configuredWakeLimit(
      wake.hostPromptWindowMs,
      HOST_PROMPT_WINDOW_MIN,
      HOST_PROMPT_WINDOW_MAX,
      'wake.hostPromptWindowMs',
      HOST_PROMPT_WINDOW_DEFAULT,
    ),
  };
}

function envWakeLimit(names, fallback, min, max) {
  for (const name of names) {
    const raw = process.env[name];
    if (raw === undefined) continue;
    const text = raw.trim();
    if (/^\d+$/.test(text)) {
      const value = Number(text);
      if (Number.isInteger(value) && value >= min && value <= max) return value;
    }
    console.warn(`Agent Rooms plugin: ${name}=${JSON.stringify(raw)} is invalid (expected an integer ${min}-${max}); using ${fallback}`);
    return fallback;
  }
  return fallback;
}

const WAKE_CONFIG = readWakeLimitConfig();
const WAKE_AGENT_LIMIT = WAKE_AGENT_MODE === 'legacy' ? envWakeLimit(
  ['OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_LIMIT', 'WAKE_AGENT_LIMIT'],
  WAKE_CONFIG.agentLimit,
  WAKE_AGENT_MIN,
  WAKE_AGENT_MAX,
) : 0;
const WAKE_ROOM_LIMIT = WAKE_AGENT_MODE === 'legacy' ? envWakeLimit(
  ['OPENCHAMBER_AGENT_ROOMS_WAKE_ROOM_LIMIT', 'WAKE_ROOM_LIMIT'],
  WAKE_CONFIG.roomLimit,
  WAKE_ROOM_MIN,
  WAKE_ROOM_MAX,
) : 0;
const WAKE_HOST_PROMPT_LIMIT = envWakeLimit(
  ['OPENCHAMBER_AGENT_ROOMS_HOST_PROMPT_LIMIT', 'HOST_PROMPT_LIMIT'],
  WAKE_CONFIG.hostPromptLimit,
  HOST_PROMPT_LIMIT_MIN,
  HOST_PROMPT_LIMIT_MAX,
);
const WAKE_HOST_PROMPT_WINDOW_MS = envWakeLimit(
  ['OPENCHAMBER_AGENT_ROOMS_HOST_PROMPT_WINDOW_MS', 'HOST_PROMPT_WINDOW_MS'],
  WAKE_CONFIG.hostPromptWindowMs,
  HOST_PROMPT_WINDOW_MIN,
  HOST_PROMPT_WINDOW_MAX,
);
const WAKE_POOL_LIMITS = { agent: WAKE_AGENT_LIMIT, human: WAKE_HUMAN_LIMIT, force: WAKE_FORCE_LIMIT };
const WAKE_RECEIPT_WAIT_MS = (() => {
  const raw = Number(process.env.OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS);
  return Number.isFinite(raw) && raw >= 250 ? Math.min(raw, 30_000) : 6_000;
})();

const wakeClock = (ts) => new Date(ts).toLocaleTimeString([], {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

async function readWakeState() {
  try {
    const raw = await fs.readFile(WAKE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== VERSION) return null;
    return parsed;
  } catch {
    return null;
  }
}

function effectiveAgentLimit(state) {
  if (WAKE_AGENT_MODE === 'off') return 0;
  const saved = Number(state?.limits?.agentLimit);
  return Number.isInteger(saved) && saved >= WAKE_AGENT_MIN && saved <= WAKE_AGENT_MAX
    ? saved
    : WAKE_AGENT_LIMIT;
}

function effectiveRoomLimit(state) {
  if (WAKE_AGENT_MODE === 'off') return 0;
  const saved = Number(state?.limits?.roomLimit);
  return Number.isInteger(saved) && saved >= WAKE_ROOM_MIN && saved <= WAKE_ROOM_MAX
    ? saved
    : WAKE_ROOM_LIMIT;
}

function effectiveHostPromptLimit(state) {
  const saved = Number(state?.limits?.hostPromptLimit);
  return Number.isInteger(saved) && saved >= HOST_PROMPT_LIMIT_MIN && saved <= HOST_PROMPT_LIMIT_MAX
    ? saved
    : WAKE_HOST_PROMPT_LIMIT;
}

function effectiveHostPromptWindowMs(state) {
  const saved = Number(state?.limits?.hostPromptWindowMs);
  return Number.isInteger(saved) && saved >= HOST_PROMPT_WINDOW_MIN && saved <= HOST_PROMPT_WINDOW_MAX
    ? saved
    : WAKE_HOST_PROMPT_WINDOW_MS;
}

function effectiveQuotaWarnPercent(state) {
  const saved = Number(state?.limits?.quotaWarnPercent);
  if (Number.isInteger(saved) && saved >= 1 && saved <= 100) return saved;
  const snapshot = Number(state?.quota?.warnPercent);
  if (Number.isInteger(snapshot) && snapshot >= 1 && snapshot <= 100) return snapshot;
  return QUOTA_WARN_PERCENT_DEFAULT;
}

function quotaInt(value, fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const valueInt = Math.floor(n);
  if (valueInt < min) return min;
  if (valueInt > max) return max;
  return valueInt;
}

function quotaTime(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function makeQuotaPool(used, limit, { unlimited = false } = {}) {
  const u = quotaInt(used, 0, 0);
  const l = quotaInt(limit, 0, 0);
  if (unlimited && l <= 0) {
    return { used: u, limit: 0, remaining: 0, percent: 0, full: false };
  }
  const remaining = Math.max(0, l - u);
  const percent = l > 0 ? Math.min(100, Math.round((u / l) * 100)) : 0;
  return { used: u, limit: l, remaining, percent, full: l > 0 && u >= l };
}

function wakePoolFull(state, pool) {
  const used = Number(state?.budget?.[pool]);
  const limit = pool === 'agent' ? effectiveAgentLimit(state) : WAKE_POOL_LIMITS[pool];
  return Number.isFinite(used) && used >= limit;
}

function wakeRoomFull(state, roomId) {
  const limit = effectiveRoomLimit(state);
  if (limit <= 0) return false;
  const used = Number(state?.budget?.rooms?.[roomId]);
  return Number.isFinite(used) && used >= limit;
}

function hostPromptFromLedger(state, now = Date.now()) {
  const limit = effectiveHostPromptLimit(state);
  const windowMs = effectiveHostPromptWindowMs(state);
  const ledger = state?.hostPrompt && typeof state.hostPrompt === 'object' ? state.hostPrompt : {};
  const cutoff = now - windowMs;
  const events = (Array.isArray(ledger.events) ? ledger.events : [])
    .map((event) => ({ at: Number(event?.at) }))
    .filter((event) => Number.isFinite(event.at) && event.at > cutoff)
    .sort((a, b) => a.at - b.at);
  const used = events.length;
  let nextAt = null;
  if (used >= limit) {
    const index = Math.max(0, used - limit);
    nextAt = events[index].at + windowMs + HOST_PROMPT_MARGIN_MS;
  } else {
    const until = Number(ledger.lastLimitUntil);
    if (Number.isFinite(until) && until > now) nextAt = until;
  }
  const observed = Number(ledger.lastLimitAt);
  return {
    used,
    limit,
    windowMs,
    remaining: Math.max(0, limit - used),
    nextAt,
    resetAt: used > 0 ? events[used - 1].at + windowMs : null,
    limited: nextAt !== null,
    observedLimitAt: Number.isFinite(observed) && observed > 0 ? observed : null,
  };
}

function normalizeHostPrompt(raw, state, now) {
  const ledger = hostPromptFromLedger(state, now);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ledger;
  const rawLimit = Number(raw.limit);
  const limit = Number.isInteger(rawLimit) && rawLimit >= HOST_PROMPT_LIMIT_MIN && rawLimit <= HOST_PROMPT_LIMIT_MAX
    ? rawLimit
    : ledger.limit;
  const rawWindow = Number(raw.windowMs);
  const windowMs = Number.isInteger(rawWindow) && rawWindow >= HOST_PROMPT_WINDOW_MIN && rawWindow <= HOST_PROMPT_WINDOW_MAX
    ? rawWindow
    : ledger.windowMs;
  const used = quotaInt(raw.used, ledger.used, 0);
  let nextAt = quotaTime(raw.nextAt);
  const resetAt = quotaTime(raw.resetAt);
  const observedLimitAt = quotaTime(raw.observedLimitAt);
  let limited = raw.limited === true || used >= limit;
  if (nextAt !== null && nextAt <= now) {
    if (state?.hostPrompt && typeof state.hostPrompt === 'object' && Array.isArray(state.hostPrompt.events) && raw.limited === true) {
      return ledger;
    }
    nextAt = null;
    if (used < limit) limited = false;
  }
  if (used >= limit) limited = true;
  if (!limited && nextAt !== null && nextAt > now) limited = true;
  if (used >= limit && nextAt === null) nextAt = ledger.nextAt;
  if (!limited) nextAt = null;
  if (limited && nextAt === null) nextAt = ledger.nextAt;
  return {
    used,
    limit,
    windowMs,
    remaining: Math.max(0, limit - used),
    nextAt,
    resetAt,
    limited,
    observedLimitAt,
  };
}

function hostPromptFromState(state, now = Date.now()) {
  if (!state) return null;
  if (state.quota && typeof state.quota === 'object' && state.quota.hostPrompt) {
    return normalizeHostPrompt(state.quota.hostPrompt, state, now);
  }
  return hostPromptFromLedger(state, now);
}

function normalizeQuotaSnapshot(state, now = Date.now()) {
  const warnPercent = effectiveQuotaWarnPercent(state);
  const hostPrompt = hostPromptFromState(state, now) ?? hostPromptFromLedger(null, now);
  const budget = state?.budget && typeof state.budget === 'object' ? state.budget : {};
  const rawPools = state?.quota?.pools && typeof state.quota.pools === 'object' ? state.quota.pools : {};
  const poolLimits = {
    agent: effectiveAgentLimit(state),
    human: WAKE_HUMAN_LIMIT,
    force: WAKE_FORCE_LIMIT,
  };
  const pools = {};
  for (const name of ['agent', 'human', 'force']) {
    const raw = rawPools[name] && typeof rawPools[name] === 'object' ? rawPools[name] : null;
    const used = raw && Number.isFinite(Number(raw.used))
      ? quotaInt(raw.used, 0, 0)
      : quotaInt(budget[name], 0, 0);
    const rawLimit = Number(raw?.limit);
    const minLimit = name === 'agent' ? 1 : 0;
    const limit = WAKE_AGENT_MODE === 'off' && name === 'agent'
      ? 0
      : Number.isInteger(rawLimit) && rawLimit >= minLimit && rawLimit <= 1_000
        ? rawLimit
        : poolLimits[name];
    pools[name] = makeQuotaPool(used, limit);
  }
  pools.total = {
    used: pools.agent.used + pools.human.used + pools.force.used,
    limit: pools.agent.limit + pools.human.limit + pools.force.limit,
  };
  const snapshotRooms = {};
  const rawRooms = state?.quota?.rooms && typeof state.quota.rooms === 'object' && !Array.isArray(state.quota.rooms)
    ? state.quota.rooms
    : null;
  if (rawRooms) {
    for (const [roomId, raw] of Object.entries(rawRooms)) {
      if (!roomId || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rawAgent = raw.agent && typeof raw.agent === 'object' ? raw.agent : null;
      const rawAgentLimit = Number(rawAgent?.limit);
      const agentLimit = WAKE_AGENT_MODE === 'off'
        ? 0
        : rawAgent
        && Number.isInteger(rawAgentLimit)
        && rawAgentLimit >= 0
        && rawAgentLimit <= WAKE_ROOM_MAX
        ? rawAgentLimit
        : effectiveRoomLimit(state);
      const agent = rawAgent && Number.isFinite(Number(rawAgent.used))
        ? makeQuotaPool(rawAgent.used, agentLimit, { unlimited: agentLimit === 0 })
        : null;
      const rawQueued = raw.queued && typeof raw.queued === 'object' ? raw.queued : {};
      const reasons = Array.isArray(rawQueued.reasons)
        ? rawQueued.reasons.filter((reason) => typeof reason === 'string' && QUOTA_REASON_VALUES.has(reason))
        : [];
      snapshotRooms[roomId] = {
        roomId,
        ...(agent ? { agent } : {}),
        queued: {
          mentions: quotaInt(rawQueued.mentions, 0, 0),
          nextAt: quotaTime(rawQueued.nextAt),
          reasons,
        },
        ...(typeof raw.level === 'string' && ['ok', 'warn', 'full', 'host-limit'].includes(raw.level)
          ? { level: raw.level }
          : {}),
      };
    }
  }
  return {
    asOf: now,
    warnPercent,
    hostPrompt,
    pools,
    snapshotRooms,
  };
}

function pendingQueuedForRoom(state, roomId) {
  let mentions = 0;
  const reasons = new Set();
  const pending = state?.pending && typeof state.pending === 'object' ? state.pending : {};
  for (const list of Object.values(pending)) {
    if (!Array.isArray(list)) continue;
    for (const ref of list) {
      if (!ref || ref.roomId !== roomId) continue;
      mentions += 1;
      if (typeof ref.reason === 'string' && QUOTA_REASON_VALUES.has(ref.reason)) reasons.add(ref.reason);
      if (ref.hold === true) reasons.add('unconfirmed');
    }
  }
  return { mentions, reasons: [...reasons] };
}

function budgetWindowResetAt(state, now) {
  const start = Number(state?.budget?.windowStart);
  if (!Number.isFinite(start)) return null;
  const reset = start + 3_600_000;
  return reset > now ? reset : null;
}

function buildRoomEntry(state, snapshot, roomId, now = Date.now()) {
  const saved = snapshot.snapshotRooms?.[roomId];
  const savedAgent = saved?.agent ?? null;
  const limit = savedAgent ? savedAgent.limit : effectiveRoomLimit(state);
  const used = savedAgent ? savedAgent.used : quotaInt(state?.budget?.rooms?.[roomId], 0, 0);
  const agent = savedAgent ?? makeQuotaPool(used, limit, { unlimited: limit === 0 });
  const pending = pendingQueuedForRoom(state, roomId);
  const savedQueued = saved?.queued ?? { mentions: 0, nextAt: null, reasons: [] };
  const mentions = Math.max(pending.mentions, savedQueued.mentions);
  const reasons = [...new Set([...savedQueued.reasons, ...pending.reasons])];
  if (mentions > 0 && reasons.length === 0) {
    if (snapshot.hostPrompt.limited) reasons.push('host-limit');
    else if (agent.full) reasons.push('room-budget');
  }
  let nextAt = savedQueued.nextAt && savedQueued.nextAt > now ? savedQueued.nextAt : null;
  if (mentions > 0 && nextAt === null) {
    if (snapshot.hostPrompt.nextAt && snapshot.hostPrompt.nextAt > now
      && (snapshot.hostPrompt.limited || reasons.includes('host-limit'))) {
      nextAt = snapshot.hostPrompt.nextAt;
    } else if (reasons.some((reason) => reason.endsWith('-budget'))) {
      nextAt = budgetWindowResetAt(state, now);
    }
  }
  const hostLimited = reasons.includes('host-limit') || (snapshot.hostPrompt.limited && mentions > 0);
  const agentWarn = agent.limit > 0 && !agent.full && agent.used * 100 >= agent.limit * snapshot.warnPercent;
  let level;
  if (hostLimited) level = 'host-limit';
  else if (agent.full || (mentions > 0 && reasons.some((reason) => reason.endsWith('-budget')))) level = 'full';
  else if (mentions > 0 || agentWarn) level = 'warn';
  else level = 'ok';
  return {
    roomId,
    agent,
    queued: { mentions, nextAt, reasons },
    level,
  };
}

function computeQuotaView(snapshot, roomEntries, primaryEntry = null) {
  const entries = roomEntries.filter(Boolean);
  const host = snapshot.hostPrompt;
  const pools = snapshot.pools;
  let queuedMentions = 0;
  let nextAt = null;
  let hostLimited = host.limited;
  for (const entry of entries) {
    queuedMentions += entry.queued.mentions;
    if (entry.queued.nextAt && (nextAt === null || entry.queued.nextAt < nextAt)) nextAt = entry.queued.nextAt;
    if (entry.queued.reasons.includes('host-limit')) hostLimited = true;
  }
  if (host.limited && host.nextAt) {
    nextAt = nextAt === null ? host.nextAt : Math.min(nextAt, host.nextAt);
  }
  if (queuedMentions === 0 && !host.limited) nextAt = null;
  const hostFull = host.limited || host.used >= host.limit;
  const poolFull = pools.agent.full
    || pools.human.full
    || pools.force.full
    || entries.some((entry) => entry.agent.full);
  const hostWarn = host.limit > 0 && host.used * 100 >= host.limit * snapshot.warnPercent;
  const poolWarn = ['agent', 'human', 'force'].some((name) => {
    const pool = pools[name];
    return pool.limit > 0 && pool.used * 100 >= pool.limit * snapshot.warnPercent;
  }) || entries.some((entry) => (
    entry.agent.limit > 0 && entry.agent.used * 100 >= entry.agent.limit * snapshot.warnPercent
  ));
  let overallLevel;
  if (hostFull || hostLimited) overallLevel = 'host-limit';
  else if (poolFull) overallLevel = 'full';
  else if (queuedMentions > 0 || hostWarn || poolWarn) overallLevel = 'warn';
  else overallLevel = 'ok';
  const queued = { mentions: queuedMentions, nextAt, hostLimited };
  let guidanceLevel;
  if (overallLevel === 'ok' && queuedMentions === 0) guidanceLevel = 'normal';
  else if (overallLevel === 'warn' && queuedMentions === 0) guidanceLevel = 'near-limit';
  else guidanceLevel = 'limited';
  return {
    snapshot,
    room: primaryEntry,
    rooms: entries,
    queued,
    overallLevel,
    guidance: {
      level: guidanceLevel,
      text: guidanceLevel === 'normal' ? null : QUOTA_SHORT_GUIDANCE,
    },
  };
}

const QUOTA_SHORT_GUIDANCE = WAKE_AGENT_MODE === 'off'
  ? '宿主额度留给用户，agent 协作请走私聊；用户额度紧张时可稍候重试。'
  : '紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；在房间保留工单/文档记录。';

function formatHostPart(host, warnPercent) {
  const base = `宿主 ${host.used}/${host.limit}`;
  if (host.limited || host.used >= host.limit) {
    const pct = host.limit > 0 ? Math.min(100, Math.round((host.used / host.limit) * 100)) : 100;
    const when = host.nextAt ? `，最早 ${wakeClock(host.nextAt)} 自动重试` : '';
    return `${base}（${pct}%，已满${when}）`;
  }
  if (host.limit > 0 && host.used * 100 >= host.limit * warnPercent) {
    const pct = Math.min(100, Math.round((host.used / host.limit) * 100));
    return `${base}（${pct}%，接近上限）`;
  }
  return base;
}

function formatPoolPart(label, pool, warnPercent) {
  if (pool.limit <= 0) return `${label} ${pool.used}/不限`;
  const base = `${label} ${pool.used}/${pool.limit}`;
  if (pool.full) return `${base}（已满）`;
  if (pool.used * 100 >= pool.limit * warnPercent) {
    return `${base}（${pool.percent}%，接近上限）`;
  }
  return base;
}

function formatQuotaBlock(view, options = {}) {
  const snapshot = view.snapshot;
  const warnPercent = snapshot.warnPercent;
  const pools = snapshot.pools;
  if (WAKE_AGENT_MODE === 'off' && snapshot.pools.agent.limit === 0) {
    const host = snapshot.hostPrompt;
    const limit = Math.max(0, Number(host.limit) || WAKE_HOST_PROMPT_LIMIT);
    const used = Math.max(0, Number(host.used) || 0);
    const state = host.limited && used < limit
      ? '宿主限流'
      : used >= limit ? '已满' : used * 100 >= limit * warnPercent ? '接近上限' : '';
    const line = `宿主唤醒额度（用户专用）：已用 ${used}/${limit}（剩 ${Math.max(0, limit - used)}）${state ? ` · ${state}` : ''} · 用户提及 ${pools.human.used}/${pools.human.limit} · 审批/优先 ${pools.force.used}/${pools.force.limit} · 排队 ${view.queued.mentions}。宿主额度留给用户，agent 协作请走私聊（可用 room_members 查询本房 sessionId）。`;
    return view.guidance.level === 'normal' && !state && !view.queued.mentions ? line : `${line}\n${QUOTA_SHORT_GUIDANCE}`;
  }
  const parts = [
    formatHostPart(snapshot.hostPrompt, warnPercent),
    formatPoolPart('agent', pools.agent, warnPercent),
    formatPoolPart('human', pools.human, warnPercent),
    formatPoolPart('force', pools.force, warnPercent),
  ];
  if (view.room) parts.push(formatPoolPart('本房 agent', view.room.agent, warnPercent));
  if (Array.isArray(options.roomParts) && options.roomParts.length) {
    parts.push(`本房 agent：${options.roomParts.join('、')}`);
  }
  const line = `唤醒额度：${parts.join(' · ')}；排队 ${view.queued.mentions}。`;
  return view.guidance.level === 'normal' ? line : `${line}\n${QUOTA_SHORT_GUIDANCE}`;
}

function hardBoundaryGuidance(snapshot, view) {
  const next = view?.queued?.nextAt;
  const wait = next ? `非紧急等待最早 ${wakeClock(next)} 自动重试` : '非紧急等待自动重试';
  return [
    '唤醒额度不足时：紧急事项请用 session.list { leads: true } 找到对方负责人会话，再用 session.send 直接私聊对方负责人；同名负责人可能有多份，必须按房间成员、项目或会话上下文核对唯一目标，不能唯一确定时不猜 sessionId、不私聊，改为请用户代转或等自动重试。',
    '会话 id 只在本会话内使用，不要把会话 id 写进房间、工单、文档或面板；留痕只用裸 handle 名 + HH:MM + 工单/文档号，不写带提及符的名字，避免再次触发唤醒。',
    `私聊不占扩展 guest 的每小时共享上限（${snapshot.hostPrompt.limit}/h），也不占房间池，但会启动对方正常模型回合、消耗模型额度、受权限与用户设置约束、非保密，不能绕过权限。`,
    `私聊后不要重复提醒；排队中的提及仍会在恢复后自动重试。${wait}。`,
  ].join('\n');
}

function clipQuotaOutput(text, maxBytes = QUOTA_OUTPUT_MAX_BYTES) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '\n… 输出已截断；请用 room_quota 指定单个房间查看完整额度。';
  const budget = maxBytes - Buffer.byteLength(suffix, 'utf8');
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) low = mid;
    else high = mid - 1;
  }
  const cut = low > 0 && /[\uD800-\uDBFF]/.test(text[low - 1]) ? low - 1 : low;
  return `${text.slice(0, cut)}${suffix}`;
}

async function readQuotaSnapshot(now = Date.now()) {
  const state = await readWakeState();
  return normalizeQuotaSnapshot(state, now);
}

async function appendQuota(text, room, now = Date.now()) {
  const state = await readWakeState();
  const snapshot = normalizeQuotaSnapshot(state, now);
  const entry = buildRoomEntry(state, snapshot, room.id, now);
  const view = computeQuotaView(snapshot, [entry], entry);
  return `${text}\n\n${formatQuotaBlock(view)}`;
}

async function appendQuotaForRooms(text, rooms, now = Date.now()) {
  if (rooms.length === 1) return appendQuota(text, rooms[0], now);
  const state = await readWakeState();
  const snapshot = normalizeQuotaSnapshot(state, now);
  const entries = rooms.map((room) => buildRoomEntry(state, snapshot, room.id, now));
  const view = computeQuotaView(snapshot, entries, null);
  return `${text}\n\n${formatQuotaBlock(view)}`;
}

function pendingRefsFor(state, roomId, sessionIds) {
  const refs = [];
  for (const sessionId of sessionIds) {
    const list = state?.pending?.[sessionId];
    if (!Array.isArray(list)) continue;
    for (const ref of list) if (ref?.roomId === roomId) refs.push({ sessionId, ...ref });
  }
  return refs;
}

function retryAtFor(state, attempts) {
  if (!state) return undefined;
  const host = hostPromptFromState(state);
  if (host?.limited && host.nextAt) return host.nextAt;
  if (attempts > 0) return Date.now() + Math.min(60_000, WAKE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
  const start = Number(state.budget?.windowStart);
  if (!Number.isFinite(start)) return undefined;
  return start + 3_600_000;
}

const WAKE_RETRY_BASE_MS = 5_000;

function hostLimitReceipt(state, pool, refs, count) {
  const host = hostPromptFromState(state);
  const nextAt = host?.nextAt ?? null;
  return {
    status: 'queued',
    pool,
    queuedCount: Math.max(refs.length, Number(count) || 0),
    ...(nextAt ? { retryAt: nextAt } : {}),
    reason: 'host-limit',
    hostPrompt: {
      used: host?.used ?? 0,
      limit: host?.limit ?? effectiveHostPromptLimit(state),
      nextAt,
    },
  };
}

function refsRequestHostLimit(refs) {
  return refs.some((ref) => ref.reason === 'host-limit');
}

async function wakeReceipt({ room, message, targetMembers, wakeNow }) {
  const pool = wakeNow ? 'force' : 'agent';
  const sessionIds = targetMembers.map((member) => member.sessionId);
  const initial = await readWakeState();
  const initialRefs = pendingRefsFor(initial, room.id, sessionIds);
  const base = {
    status: 'scheduled',
    pool,
    queuedCount: initialRefs.length,
    retryAt: wakeNow ? undefined : Date.now() + WAKE_AGENT_COALESCE_MS,
  };
  const initialHost = hostPromptFromState(initial);
  if (initialHost?.limited || refsRequestHostLimit(initialRefs)) {
    return hostLimitReceipt(initial, pool, initialRefs, targetMembers.length);
  }
  const poolFull = Boolean(initial && wakePoolFull(initial, pool));
  const roomFull = pool === 'agent' && Boolean(initial && wakeRoomFull(initial, room.id));
  if (poolFull || roomFull) {
    return {
      status: 'queued',
      pool,
      queuedCount: Math.max(initialRefs.length, targetMembers.length),
      retryAt: retryAtFor(initial, 0),
      reason: roomFull ? 'room-budget' : `${pool}-budget`,
      ...(roomFull ? { roomLimit: effectiveRoomLimit(initial) } : {}),
    };
  }
  if (!wakeNow) return base;

  let seen = false;
  let latest = initial;
  const deadline = Date.now() + WAKE_RECEIPT_WAIT_MS;
  while (Date.now() < deadline) {
    const state = (await readWakeState()) ?? latest;
    latest = state;
    const refs = pendingRefsFor(state, room.id, sessionIds);
    const mine = refs.some((ref) => ref.id === message.id);
    if (mine) seen = true;
    // Pending refs are removed only after the host accepted the prompt and the
    // target left idle, so gone-after-seen is a real delivery receipt.
    else if (seen) {
      return { status: 'delivered', pool, queuedCount: 0 };
    }
    const host = hostPromptFromState(state);
    if (mine && (host?.limited || refsRequestHostLimit(refs))) {
      return hostLimitReceipt(state, pool, refs, targetMembers.length);
    }
    if (mine && refs.some((ref) => ref.hold === true)) {
      return { status: 'queued', pool, queuedCount: refs.length, reason: 'unconfirmed' };
    }
    const attempts = refs.reduce((max, ref) => Math.max(max, Number(ref.attempts) || 0), 0);
    const poolFullNow = wakePoolFull(state, pool);
    const roomFullNow = pool === 'agent' && wakeRoomFull(state, room.id);
    if (mine && (poolFullNow || roomFullNow || attempts > 0)) {
      return {
        status: 'queued',
        pool,
        queuedCount: refs.length,
        retryAt: retryAtFor(state, attempts),
        reason: attempts > 0 ? 'send-failed' : (roomFullNow ? 'room-budget' : `${pool}-budget`),
        ...(roomFullNow && attempts === 0 ? { roomLimit: effectiveRoomLimit(state) } : {}),
      };
    }
    await sleep(150);
  }
  const refs = pendingRefsFor(latest, room.id, sessionIds);
  if (seen) {
    const host = hostPromptFromState(latest);
    if (host?.limited || refsRequestHostLimit(refs)) {
      return hostLimitReceipt(latest, pool, refs, targetMembers.length);
    }
    if (refs.some((ref) => ref.hold === true)) {
      return { status: 'queued', pool, queuedCount: refs.length, reason: 'unconfirmed' };
    }
    const attempts = refs.reduce((max, ref) => Math.max(max, Number(ref.attempts) || 0), 0);
    const roomFullNow = pool === 'agent' && wakeRoomFull(latest, room.id);
    return {
      status: 'queued',
      pool,
      queuedCount: refs.length,
      retryAt: retryAtFor(latest, attempts),
      reason: attempts > 0 ? 'send-failed' : (roomFullNow ? 'room-budget' : `${pool}-budget`),
      ...(roomFullNow && attempts === 0 ? { roomLimit: effectiveRoomLimit(latest) } : {}),
    };
  }
  // The service has not scanned the message yet. It is not delivered; call it
  // scheduled until a pending ref or a delivery can be observed.
  return { ...base, queuedCount: refs.length };
}

function wakeReceiptText(receipt, targets) {
  const who = targets.join(', ');
  if (receipt.status === 'delivered') {
    return `Wake receipt: delivered. 已唤醒 ${who}（${receipt.pool} 池）。`;
  }
  if (receipt.status === 'scheduled') {
    return `Wake receipt: scheduled. 将在 ${receipt.pool === 'force' ? 2 : WAKE_AGENT_COALESCE_S}s 内尝试唤醒 ${who}；尚未送达。`;
  }
  const when = receipt.retryAt ? wakeClock(receipt.retryAt) : '';
  const retry = when ? `预计 ${when} 自动重试，` : '将自动重试，';
  if (receipt.reason === 'host-limit') {
    const host = receipt.hostPrompt ?? {};
    const used = Number.isFinite(Number(host.used)) ? Number(host.used) : 0;
    const limit = Number.isFinite(Number(host.limit)) && Number(host.limit) > 0
      ? Number(host.limit)
      : WAKE_HOST_PROMPT_LIMIT;
    return `Wake receipt: queued. 已排队，${retry}不是已送达。原因：唤醒额度已满（${used}/${limit}，OpenChamber 每小时共享上限）；紧急事项请直接私聊对方负责人，非紧急等待自动重试。`;
  }
  const reason = receipt.reason === 'recipient-limit'
    ? `超过单条消息 ${MAX_WAKE_TARGETS} 个唤醒目标的上限，${receipt.queuedCount} 个目标未排队；请拆分消息或分别提及后重发`
    : receipt.reason === 'unconfirmed'
      ? '宿主已接受但目标尚未确认启动（尚未确认，自动重发已暂停）；点面板唤醒条「Wake now」重试'
      : receipt.reason === 'send-failed'
        ? '上次投递未成功，服务会按退避重试'
        : receipt.reason === 'room-budget'
          ? `本房 agent 池 ${receipt.roomLimit ?? WAKE_ROOM_LIMIT}/小时已满（本房额度已满）`
          : `全局唤醒池已满（${receipt.reason ?? `${receipt.pool}-budget`} 池已满）`;
  const wakeNowNote = receipt.reason === 'recipient-limit' || receipt.reason === 'unconfirmed'
    ? ''
    : ' 额度释放后可在面板点「Wake now」（force 池未满且唤醒额度未满时才会发送）。';
  return `Wake receipt: queued. 已排队，${retry}不是已送达。原因：${reason}。${wakeNowNote}`.trim();
}

function memberList(room) {
  return room.members.map((member) => `@${member.handle}`).join(', ') || 'nobody';
}

function roomLine(room, viewer) {
  const you = viewer ? ` — you are @${viewer.handle} (${isLead(room, viewer.sessionId) ? 'room owner' : 'member'})` : '';
  const human = humanMentionHandle(room);
  const humanLine = human ? `; the user is @${human}` : '';
  return `#${room.name} (${room.id}) — ${room.members.length} member${room.members.length === 1 ? '' : 's'}: ${memberList(room)}${you}${humanLine}`;
}

function transientSessionMarker(sessionId, entries) {
  if (typeof sessionId !== 'string' || !/^ses_[A-Za-z0-9]+$/.test(sessionId)) return '[SESSION_ID]';
  const marker = `__AR_PRIVATE_SESSION_${randomBytes(16).toString('hex')}__`;
  entries.push({ marker, sessionId });
  return marker;
}

function memberSessionLines(room, members, viewerSessionId, transientSessionIds = []) {
  return members
    .filter((member) => member && member.sessionId && member.sessionId !== viewerSessionId)
    .map((member) => `${member.handle} -> ${transientSessionMarker(member.sessionId, transientSessionIds)}`);
}

function privateWakeGuidance(lines) {
  if (!lines.length) return '';
  return `\n如需对方行动，请用 session.send 私聊（每次最多通知 2 人；sessionId 仅用于本次私聊，勿写入房间/工单/文档/面板）：\n${lines.map((line) => `- ${line}`).join('\n')}\n门铃后请对方 room_read 并在房间回复；不要把讨论搬进私聊，也不要为纯知会或“收到/谢谢”私聊。`;
}

function agentRoomWriteReceipt(room, targets, viewerSessionId, transientSessionIds) {
  const lines = memberSessionLines(room, targets, viewerSessionId, transientSessionIds);
  return `\n已写入 #${room.name}（不触发房间唤醒——宿主额度留给用户，agent 协作请走私聊）。${privateWakeGuidance(lines)}`;
}

function formatTranscript(messages) {
  return messages.map((message) => {
    const who = message.author.kind === 'system'
      ? 'rooms'
      : message.author.kind === 'user'
        ? 'the user'
        : `@${message.author.handle}`;
    const time = new Date(message.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const lines = [`[${time}] ${who}: ${message.text}`];
    if (Array.isArray(message.attachments) && typeof message.roomId === 'string' && message.roomId) {
      for (const a of message.attachments) {
        if (!a || typeof a !== 'object') continue;
        if (typeof a.id !== 'string' || !a.id) continue;
        if (typeof a.ext !== 'string' || !a.ext) continue;
        if (typeof a.mime !== 'string' || !a.mime) continue;
        if (typeof a.width !== 'number' || !Number.isFinite(a.width)) continue;
        if (typeof a.height !== 'number' || !Number.isFinite(a.height)) continue;
        if (typeof a.bytes !== 'number' || !Number.isFinite(a.bytes)) continue;
        const absPath = path.join(DATA_DIR, 'attachments', message.roomId, `${a.id}.${a.ext}`);
        lines.push(`    [图片] ${absPath} (${a.mime}, ${String(a.width)}×${String(a.height)}, ${String(a.bytes)} B)`);
      }
    }
    return lines.join('\n');
  }).join('\n');
}

function clipTranscript(text) {
  if (text.length <= MAX_TRANSCRIPT) return text;
  const cut = text.lastIndexOf('\n', MAX_TRANSCRIPT);
  const head = text.slice(0, cut > 0 ? cut : MAX_TRANSCRIPT);
  return `${head}\n… transcript clipped at ${MAX_TRANSCRIPT} characters; read again with since set to the last shown message id.`;
}

// ---------------------------------------------------------------------------
// Room tickets
//
// tickets/<roomId>.json holds every ticket and its append-only history. The
// service and plugin share the file. Assignment to another session posts one
// ordinary system message with that handle mentioned, so the service wakes it.

const TICKET_STATUS_LABEL = {
  open: 'open',
  doing: 'in progress',
  blocked: 'blocked',
  done: 'done',
  cancelled: 'cancelled',
};

const TICKET_PRIORITY_WEIGHT = { urgent: 0, high: 1, normal: 2, low: 3 };
const USER_ASSIGNEE_HANDLE = 'you';

function isUserAssignee(assignee) {
  return Boolean(assignee) && assignee.handle === USER_ASSIGNEE_HANDLE;
}

function sameTicketAssignee(a, b) {
  if (!a || !b) return a === b;
  return a.handle === b.handle;
}

function ticketFile(roomId) {
  if (!/^r_[a-z0-9_]+$/.test(roomId)) throw new Error('invalid room id');
  return path.join(TICKETS_DIR, `${roomId}.json`);
}

async function readTicketStore(roomId) {
  try {
    const raw = await fs.readFile(ticketFile(roomId), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.tickets)) return { v: 1, next: 1, tickets: [] };
    return {
      v: 1,
      next: Math.max(1, Number(parsed.next) || parsed.tickets.length + 1),
      tickets: parsed.tickets
        .filter((ticket) => (
          ticket && typeof ticket.id === 'string' && TICKET_ID_RE.test(ticket.id) && Array.isArray(ticket.events)
        ))
        .map((ticket) => ({
          ...ticket,
          // v0.5.2: old tickets have no dueAt; read them as null.
          dueAt: Number.isSafeInteger(ticket.dueAt) ? ticket.dueAt : null,
          assignee: sanitizeTicketAssignee(ticket.assignee),
          createdBy: sanitizeTicketActor(ticket.createdBy),
          events: ticket.events.map((event) => ({ ...event, by: sanitizeTicketActor(event.by) })),
          // Older stores have no revision; the event count keeps the first new
          // update distinct without rewriting untouched tickets.
          version: Math.max(1, Number(ticket.version) || ticket.events.length),
        })),
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { v: 1, next: 1, tickets: [] };
    throw error;
  }
}

async function writeTicketStore(roomId, store) {
  await fs.mkdir(TICKETS_DIR, { recursive: true });
  const target = ticketFile(roomId);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const safeStore = {
    ...store,
    tickets: store.tickets.map((ticket) => ({
      ...ticket,
      assignee: sanitizeTicketAssignee(ticket.assignee),
      createdBy: sanitizeTicketActor(ticket.createdBy),
      events: ticket.events.map((event) => ({ ...event, by: sanitizeTicketActor(event.by) })),
    })),
  };
  await fs.writeFile(tmp, JSON.stringify(safeStore, null, 2), 'utf8');
  await fs.rename(tmp, target);
}

function findTicket(store, ref) {
  const raw = String(ref ?? '').trim();
  const needle = normalize(raw);
  if (!needle) return null;
  return store.tickets.find((ticket) => (
    ticket.id === raw
    || `#${ticket.num}` === raw
    || String(ticket.num) === raw
    || normalize(ticket.title) === needle
  )) ?? null;
}

function cleanTicketTitle(value) {
  const title = String(value ?? '').trim().replace(/\s+/g, ' ');
  assertNoSessionIdForWrite(title, 'Ticket title');
  if (!title) throw new Error('ticket title is required.');
  if (title.length > MAX_TICKET_TITLE) throw new Error(`ticket title is longer than ${MAX_TICKET_TITLE} characters.`);
  return title;
}

function cleanTicketDescription(value) {
  const description = String(value ?? '');
  assertNoSessionIdForWrite(description, 'Ticket description');
  if (description.length > MAX_TICKET_DESCRIPTION) {
    throw new Error(`ticket description is longer than ${MAX_TICKET_DESCRIPTION} characters.`);
  }
  return description;
}

function cleanTicketComment(value) {
  const comment = String(value ?? '').trim();
  assertNoSessionIdForWrite(comment, 'Ticket comment');
  if (!comment) throw new Error('the note is empty.');
  if (comment.length > MAX_TICKET_COMMENT) throw new Error(`a note is limited to ${MAX_TICKET_COMMENT} characters.`);
  return comment;
}

function cleanTicketStatus(value) {
  if (typeof value !== 'string' || !TICKET_STATUSES.includes(value)) {
    throw new Error(`status must be one of: ${TICKET_STATUSES.join(', ')}.`);
  }
  return value;
}

function cleanTicketPriority(value) {
  if (typeof value !== 'string' || !TICKET_PRIORITIES.includes(value)) {
    throw new Error(`priority must be one of: ${TICKET_PRIORITIES.join(', ')}.`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Ticket due times (v0.5.2)
//
// dueAt is stored as UTC epoch milliseconds. Agent tools accept either an
// ISO-8601 timestamp with an explicit offset or a local "YYYY-MM-DD HH:00"
// whole hour in the host timezone; the latter is validated with a local
// read-back (nonexistent DST hour) and a probe around the candidate
// (ambiguous repeated DST hour), never a silent rollover.

const DUE_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})$/;
const DUE_LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return day <= days;
}

function parseDueString(raw) {
  const value = String(raw);
  const iso = DUE_ISO_RE.exec(value);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    const hour = Number(iso[4]);
    const minute = Number(iso[5]);
    const second = iso[6] === undefined ? 0 : Number(iso[6]);
    const millis = iso[7] === undefined ? 0 : Number(iso[7].padEnd(3, '0'));
    if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      throw new Error(DUE_FORMAT_ERROR);
    }
    let offsetMinutes = 0;
    if (iso[8] !== 'Z') {
      const sign = iso[8][0] === '-' ? -1 : 1;
      const digits = iso[8].slice(1).replace(':', '');
      const offsetHours = Number(digits.slice(0, 2));
      const offsetMins = Number(digits.slice(2, 4));
      if (offsetHours > 23 || offsetMins > 59) throw new Error(DUE_FORMAT_ERROR);
      offsetMinutes = sign * (offsetHours * 60 + offsetMins);
    }
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, second, millis);
    const ms = date.getTime() - offsetMinutes * 60_000;
    if (!Number.isSafeInteger(ms) || ms < DUE_MIN || ms > DUE_MAX) throw new Error(DUE_RANGE_ERROR);
    return ms;
  }
  const local = DUE_LOCAL_RE.exec(value);
  if (local) {
    const year = Number(local[1]);
    const month = Number(local[2]);
    const day = Number(local[3]);
    const hour = Number(local[4]);
    const minute = Number(local[5]);
    if (minute !== 0 || hour > 23 || !isValidCalendarDate(year, month, day)) {
      throw new Error(DUE_FORMAT_ERROR);
    }
    const candidate = new Date(0);
    candidate.setFullYear(year, month - 1, day);
    candidate.setHours(hour, 0, 0, 0);
    if (
      candidate.getFullYear() !== year
      || candidate.getMonth() !== month - 1
      || candidate.getDate() !== day
      || candidate.getHours() !== hour
      || candidate.getMinutes() !== 0
      || candidate.getSeconds() !== 0
    ) {
      throw new Error(dueLocalError(value));
    }
    const ms = candidate.getTime();
    // A repeated local hour maps more than one UTC offset to the same local
    // hour bucket; DST shifts are 30 or 60 minutes (some zones use other
    // offsets), so probe both directions instead of assuming a one-hour shift.
    const baseOffset = candidate.getTimezoneOffset();
    for (const delta of [60_000, 1_800_000, 2_700_000, 3_600_000, 5_400_000, 7_200_000]) {
      for (const direction of [-1, 1]) {
        const probe = new Date(ms + direction * delta);
        if (
          probe.getTime() !== ms
          && probe.getFullYear() === year
          && probe.getMonth() === month - 1
          && probe.getDate() === day
          && probe.getHours() === hour
          && probe.getTimezoneOffset() !== baseOffset
        ) {
          throw new Error(dueLocalError(value));
        }
      }
    }
    if (!Number.isSafeInteger(ms) || ms < DUE_MIN || ms > DUE_MAX) throw new Error(DUE_RANGE_ERROR);
    return ms;
  }
  throw new Error(DUE_FORMAT_ERROR);
}

function parseTicketDueForCreate(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error(DUE_FORMAT_ERROR);
  const raw = value.trim();
  if (!raw || raw.toLowerCase() === 'none') return null;
  return parseDueString(raw);
}

function parseTicketDueForUpdate(value) {
  if (value === null) return null;
  if (typeof value !== 'string') throw new Error(DUE_FORMAT_ERROR);
  const raw = value.trim();
  if (!raw || raw.toLowerCase() === 'none') return null;
  return parseDueString(raw);
}

function isActiveTicket(ticket) {
  return ticket.status !== 'done' && ticket.status !== 'cancelled';
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

// Host-local due stamp: YYYY-MM-DD HH:MM (UTC±HH:MM) at the due instant.
function dueLocalStamp(ms) {
  const date = new Date(ms);
  const stamp = `${String(date.getFullYear()).padStart(4, '0')}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  return `${stamp} (UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)})`;
}

function ticketDueState(ticket, now = Date.now()) {
  if (ticket.dueAt == null) return null;
  if (!isActiveTicket(ticket)) return 'terminal';
  if (now > ticket.dueAt) return 'overdue';
  if (ticket.dueAt - now <= DUE_DAY_MS) return 'soon';
  return 'scheduled';
}

function ticketDueBracket(state) {
  if (state === 'overdue') return ' [overdue]';
  if (state === 'soon') return ' [due within 24h]';
  return '';
}

function ticketDueFragment(ticket) {
  if (ticket.dueAt == null) return '';
  return `, due ${dueLocalStamp(ticket.dueAt)}${ticketDueBracket(ticketDueState(ticket))}`;
}

function ticketDueReadLine(ticket) {
  if (ticket.dueAt == null) return 'due: none';
  return `due: ${dueLocalStamp(ticket.dueAt)}${ticketDueBracket(ticketDueState(ticket))}`;
}

function docTicketLabel(ticketStore, ticketId) {
  if (!ticketId) return null;
  const ticket = ticketStore.tickets.find((entry) => entry.id === ticketId);
  return ticket ? `#${ticket.num}` : ticketId;
}

function compareTickets(a, b) {
  const active = Number(isActiveTicket(b)) - Number(isActiveTicket(a));
  if (active) return active;
  const priority = TICKET_PRIORITY_WEIGHT[a.priority] - TICKET_PRIORITY_WEIGHT[b.priority];
  if (priority) return priority;
  return b.updatedAt - a.updatedAt;
}

function findMemberRef(room, ref) {
  const raw = String(ref ?? '').trim();
  if (!raw) return null;
  const handle = normalize(raw).replace(/^@/, '');
  return room.members.find((member) => member.sessionId === raw || member.handle === handle) ?? null;
}

function sanitizeTicketActor(actor) {
  if (!actor || typeof actor !== 'object') return actor;
  const { sessionId: _sessionId, ...safe } = actor;
  return safe;
}

function sanitizeTicketAssignee(assignee) {
  if (!assignee || typeof assignee !== 'object') return assignee ?? null;
  const { sessionId: _sessionId, ...safe } = assignee;
  return safe;
}

function ticketTargetMember(room, target) {
  if (!target) return null;
  return room.members.find((entry) => (
    (target.handle && entry.handle === target.handle)
    || (target.sessionId && entry.sessionId === target.sessionId)
  )) ?? null;
}

function ticketActionTargets(room, ticket, assignmentChanged = false, statusChangedTo = null) {
  const targets = [];
  if (assignmentChanged && ticket.assignee && !isUserAssignee(ticket.assignee)) {
    const assigned = ticketTargetMember(room, ticket.assignee);
    if (assigned) targets.push(assigned);
  }
  if (statusChangedTo === 'blocked') {
    const owner = ticketTargetMember(room, ticket.assignee);
    if (owner) targets.push(owner);
  } else if (statusChangedTo === 'done') {
    const creator = ticketTargetMember(room, ticket.createdBy);
    if (creator) targets.push(creator);
  }
  return [...new Map(targets.map((member) => [member.sessionId, member])).values()];
}

function resolveTicketAssignee(room, value, member) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const raw = String(value).trim();
  if (!raw || /^(none|unassigned)$/i.test(raw)) return null;
  const alias = raw.replace(/^@/, '').toLowerCase();
  if (alias === 'user' || alias === 'you' || alias === 'human') {
    return { handle: USER_ASSIGNEE_HANDLE };
  }
  if (alias === 'me') return { handle: member.handle };
  const target = findMemberRef(room, raw);
  if (!target) {
    throw new Error(`assignee must be a room member, "user" for the human, or "me": ${room.members.map((entry) => `@${entry.handle}`).join(', ') || 'no members'}.`);
  }
  return { handle: target.handle };
}

function ticketSummary(ticket) {
  return {
    id: ticket.id,
    roomId: ticket.roomId,
    num: ticket.num,
    title: ticket.title,
    status: ticket.status,
    priority: ticket.priority,
    assignee: ticket.assignee,
    createdBy: ticket.createdBy,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    dueAt: ticket.dueAt ?? null,
    version: ticket.version,
    eventCount: ticket.events.length,
    lastEvent: ticket.events[ticket.events.length - 1] ?? null,
  };
}

function ticketDetail(ticket) {
  return { ...ticketSummary(ticket), description: ticket.description, events: ticket.events };
}

function ticketSystemWake(ticket, kind, targetHandle) {
  const labels = { assigned: 'Ticket 指派', blocked: 'Ticket blocked', done: 'Ticket done' };
  return {
    id: `ticket:${ticket.id}:v${ticket.version}:${kind}`,
    label: labels[kind],
    target: targetHandle,
  };
}

async function appendTicketSignal(room, text, systemWake, silent = true) {
  const message = messageFor(room, { kind: 'system', handle: 'rooms' }, text, [], silent, 'ticket');
  if (systemWake) {
    message.systemWake = systemWake;
    message.wake = 'now';
  }
  await appendMessage(room.id, message);
  return message;
}

async function appendTicketAssignment(room, ticket, assignee, systemWake, silent = false) {
  const message = messageFor(
    room,
    { kind: 'system', handle: 'rooms' },
    `Ticket #${ticket.num} "${ticket.title}" (${ticket.id}) is assigned to ${ticketAssigneeLabel(assignee)}.`,
    isUserAssignee(assignee) ? [] : [assignee.handle],
    silent,
  );
  if (systemWake) {
    message.systemWake = systemWake;
    message.wake = 'now';
  }
  await appendMessage(room.id, message);
  return message;
}

function ticketAssigneeLabel(assignee) {
  if (!assignee) return 'unassigned';
  return isUserAssignee(assignee) ? 'the user' : `@${assignee.handle}`;
}

function ticketLine(ticket) {
  return `#${ticket.num} "${ticket.title}" (${ticket.id}) — ${TICKET_STATUS_LABEL[ticket.status] ?? ticket.status}, ${ticket.priority} priority, ${ticketAssigneeLabel(ticket.assignee)}, updated ${new Date(ticket.updatedAt).toLocaleString()}${ticketDueFragment(ticket)}`;
}

// v0.5.2: ticket status transitions cascade to documents bound to the ticket.
// Done/cancelled archives them (keeping the first archivedAt), reopening to an
// active status restores them. The cascade only touches the doc index:
// updatedAt moves, rev does not, and no doc event / ticket event / room
// message is appended.
async function cascadeDocsForTicketStatus(room, ticket, now) {
  const index = await readDocIndex(room.id);
  if (!index.docs.some((doc) => doc.ticketId === ticket.id)) return false;
  const terminal = !isActiveTicket(ticket);
  let changed = false;
  const docs = index.docs.map((doc) => {
    if (doc.ticketId !== ticket.id) return doc;
    const archivedAt = terminal ? (doc.archivedAt ?? now) : null;
    if (archivedAt === doc.archivedAt) return doc;
    changed = true;
    return { ...doc, archivedAt, updatedAt: now };
  });
  if (!changed) return false;
  await writeDocIndex(room.id, { ...index, docs });
  return true;
}

async function createTicketFor(room, member, input) {
  const index = await readTicketStore(room.id);
  if (index.tickets.length >= MAX_TICKETS_PER_ROOM) {
    throw new Error(`#${room.name} already has ${MAX_TICKETS_PER_ROOM} tickets.`);
  }
  const title = cleanTicketTitle(input?.title);
  const description = cleanTicketDescription(input?.description);
  const priority = input?.priority === undefined ? 'normal' : cleanTicketPriority(input.priority);
  const dueAt = parseTicketDueForCreate(input?.due);
  const assignee = resolveTicketAssignee(room, input?.assignee, member) ?? null;
  const now = Date.now();
  const actor = ticketActor(room, member);
  const ticket = {
    id: newId('t'),
    roomId: room.id,
    num: index.next,
    title,
    description,
    status: 'open',
    priority,
    assignee,
    dueAt,
    createdBy: actor,
    createdAt: now,
    updatedAt: now,
    version: 1,
    events: [{
      ts: now,
      kind: 'created',
      by: actor,
      text: `Created the ticket${assignee ? ` and assigned it to ${ticketAssigneeLabel(assignee)}` : ''}.`,
    }],
  };
  index.tickets.push(ticket);
  index.next += 1;
  await writeTicketStore(room.id, index);
  const assigneeMember = ticketTargetMember(room, assignee);
  if (assignee && (isUserAssignee(assignee) || assignee.handle !== member.handle)) {
    const event = WAKE_AGENT_MODE === 'legacy' && assigneeMember
      && !isUserAssignee(assignee)
      ? ticketSystemWake(ticket, 'assigned', assignee.handle)
      : undefined;
    await appendTicketAssignment(room, ticket, assignee, event, WAKE_AGENT_MODE === 'off');
  } else {
    await appendTicketSignal(room, `Ticket #${ticket.num} "${ticket.title}" created (${ticket.id}).`);
  }
  return ticket;
}

async function updateTicketFor(room, member, ticketRef, input) {
  const index = await readTicketStore(room.id);
  const ticket = findTicket(index, ticketRef);
  if (!ticket) return { missing: true };
  const now = Date.now();
  const actor = ticketActor(room, member);
  const events = [];
  let assignmentChanged = false;
  let nextAssignee = ticket.assignee;
  let statusChangedTo = null;
  let statusChanged = false;
  let dueChanged = false;

  if (input?.title !== undefined) {
    const title = cleanTicketTitle(input.title);
    if (title !== ticket.title) {
      events.push({ ts: now, kind: 'edited', by: actor, text: `Renamed from "${ticket.title}" to "${title}".` });
      ticket.title = title;
    }
  }
  if (input?.description !== undefined) {
    const description = cleanTicketDescription(input.description);
    if (description !== ticket.description) {
      events.push({ ts: now, kind: 'edited', by: actor, text: 'Updated the description.' });
      ticket.description = description;
    }
  }
  if (input?.priority !== undefined) {
    const priority = cleanTicketPriority(input.priority);
    if (priority !== ticket.priority) {
      events.push({
        ts: now,
        kind: 'priority',
        by: actor,
        text: `Priority ${TICKET_PRIORITY_WEIGHT[ticket.priority] < TICKET_PRIORITY_WEIGHT[priority] ? 'lowered' : 'raised'} from ${ticket.priority} to ${priority}.`,
      });
      ticket.priority = priority;
    }
  }
  if (input?.status !== undefined) {
    const status = cleanTicketStatus(input.status);
    if (status !== ticket.status) {
      events.push({
        ts: now,
        kind: 'status',
        by: actor,
        text: `Status ${TICKET_STATUS_LABEL[ticket.status]} → ${TICKET_STATUS_LABEL[status]}.`,
      });
      ticket.status = status;
      statusChanged = true;
      if (status === 'blocked' || status === 'done') statusChangedTo = status;
    }
  }
  if (input?.due !== undefined) {
    const dueAt = parseTicketDueForUpdate(input.due);
    const currentDueAt = ticket.dueAt ?? null;
    if (dueAt !== currentDueAt) {
      const text = dueAt === null
        ? 'Due cleared.'
        : currentDueAt === null
          ? `Due set to ${dueLocalStamp(dueAt)}.`
          : `Due changed from ${dueLocalStamp(currentDueAt)} to ${dueLocalStamp(dueAt)}.`;
      events.push({ ts: now, kind: 'due', by: actor, text });
      ticket.dueAt = dueAt;
      dueChanged = true;
    }
  }
  if (input?.assignee !== undefined) {
    const assignee = resolveTicketAssignee(room, input.assignee, member) ?? null;
    if (!sameTicketAssignee(assignee, ticket.assignee)) {
      assignmentChanged = true;
      nextAssignee = assignee;
      events.push({
        ts: now,
        kind: assignee ? 'assigned' : 'unassigned',
        by: actor,
        text: assignee
          ? `Assigned to ${ticketAssigneeLabel(assignee)}.`
          : `Unassigned${ticket.assignee ? ` (was ${ticketAssigneeLabel(ticket.assignee)})` : ''}.`,
      });
      ticket.assignee = assignee;
    }
  }
  if (input?.comment !== undefined) {
    const comment = cleanTicketComment(input.comment);
    events.push({ ts: now, kind: 'comment', by: actor, text: `Note: ${comment}` });
  }
  if (!events.length) return { unchanged: true, ticket };
  if (ticket.events.length + events.length > MAX_TICKET_EVENTS) {
    throw new Error('this ticket history is full. Create a new ticket for further work.');
  }
  ticket.events.push(...events);
  ticket.updatedAt = now;
  ticket.version += 1;
  await writeTicketStore(room.id, index);
  // R8: status+dueAt in one update follows the final status; the doc cascade
  // is silent (doc index only). Any update that changes dueAt never wakes.
  if (statusChanged) await cascadeDocsForTicketStatus(room, ticket, now);
  const suppressWake = dueChanged;
  let wroteSpecific = false;
  const nextAssigneeMember = ticketTargetMember(room, nextAssignee);
  if (assignmentChanged && nextAssignee && nextAssignee.handle !== member.handle) {
    const event = !suppressWake && WAKE_AGENT_MODE === 'legacy' && nextAssigneeMember
      ? ticketSystemWake(ticket, 'assigned', nextAssignee.handle)
      : undefined;
    await appendTicketAssignment(room, ticket, nextAssignee, event, WAKE_AGENT_MODE === 'off');
    wroteSpecific = true;
  }
  if (statusChangedTo) {
    // blocked → the owner; done → the creator. An agent that is also the
    // target stays silent, and the service never sees a marker for it.
    const target = ticketTargetMember(room, statusChangedTo === 'blocked' ? ticket.assignee : ticket.createdBy);
    if (
      target
      && target.sessionId !== member.sessionId
    ) {
      const detail = statusChangedTo === 'blocked'
        ? `Ticket #${ticket.num} "${ticket.title}" is blocked (${ticket.id}); ${ticketAssigneeLabel(ticket.assignee)} owns the next step.`
        : `Ticket #${ticket.num} "${ticket.title}" is done (${ticket.id}); the creator should check the result.`;
      const event = !suppressWake && WAKE_AGENT_MODE === 'legacy'
        ? ticketSystemWake(ticket, statusChangedTo, target.handle)
        : undefined;
      await appendTicketSignal(room, detail, event, WAKE_AGENT_MODE === 'off');
      wroteSpecific = true;
    }
  }
  if (!wroteSpecific) {
    const summary = events.map((event) => event.text).join(' ');
    await appendTicketSignal(
      room,
      `Ticket #${ticket.num} "${ticket.title}" updated: ${summary.length > 400 ? `${summary.slice(0, 400)}…` : summary}`,
    );
  }
  return {
    ticket,
    assignmentChanged,
    dueChanged,
    targets: dueChanged ? [] : ticketActionTargets(room, ticket, assignmentChanged, statusChangedTo),
  };
}


// ---------------------------------------------------------------------------
// Approvals and inquiries
//
// The plugin writes the same approvals/<roomId>.json file as the service, under
// the shared rooms lock. A room message with topic="approval" and approvalId is
// the visible request; only a human can decide it (the panel or the Hub).

function approvalFile(roomId) {
  if (!/^r_[a-z0-9_]+$/.test(roomId)) throw new Error('invalid room id');
  return path.join(APPROVALS_DIR, `${roomId}.json`);
}

function newApprovalId() {
  return `a_${randomBytes(6).toString('hex')}`;
}

async function readApprovalStore(roomId) {
  try {
    const raw = await fs.readFile(approvalFile(roomId), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.approvals)) return { v: 1, approvals: [] };
    return {
      v: 1,
      approvals: parsed.approvals.filter((approval) => (
        approval
        && typeof approval.id === 'string'
        && APPROVAL_ID_RE.test(approval.id)
        && APPROVAL_KINDS.includes(approval.kind)
        && APPROVAL_STATUSES.includes(approval.status)
        && typeof approval.title === 'string'
        && Array.isArray(approval.options)
        && Array.isArray(approval.events)
        && (approval.kind !== INQUIRY_GROUP_KIND
          || (Array.isArray(approval.questions) && approval.questions.length > 0))
      )),
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { v: 1, approvals: [] };
    throw error;
  }
}

async function writeApprovalStore(roomId, store) {
  await fs.mkdir(APPROVALS_DIR, { recursive: true });
  const target = approvalFile(roomId);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(store, null, 2), 'utf8');
  await fs.rename(tmp, target);
}

function findApproval(store, ref) {
  const raw = String(ref ?? '').trim();
  if (!raw) return null;
  return store.approvals.find((approval) => approval.id === raw) ?? null;
}

function cleanApprovalKind(value) {
  if (typeof value !== 'string' || !APPROVAL_KINDS.includes(value)) {
    throw new Error(`kind must be one of: ${APPROVAL_KINDS.join(', ')}.`);
  }
  return value;
}

function cleanApprovalTitle(value) {
  const title = String(value ?? '').trim().replace(/\s+/g, ' ');
  assertNoSessionIdText(title, 'Approval title');
  if (!title) throw new Error('title is required.');
  if (title.length > MAX_APPROVAL_TITLE) throw new Error(`title is longer than ${MAX_APPROVAL_TITLE} characters.`);
  return title;
}

function cleanApprovalBody(value) {
  const body = String(value ?? '');
  assertNoSessionIdText(body, 'Approval body');
  if (body.length > MAX_APPROVAL_BODY) throw new Error(`body is longer than ${MAX_APPROVAL_BODY} characters.`);
  return body;
}

function cleanApprovalOptions(value, kind) {
  if (kind === 'approval') {
    return [
      { value: 'approve', label: 'Approve' },
      { value: 'deny', label: 'Deny' },
    ];
  }
  if (kind === INQUIRY_GROUP_KIND) {
    // A group must never be silently flattened into flat options.
    if (value !== undefined && value !== null && (!Array.isArray(value) || value.length > 0)) {
      throw new Error('inquiry-group uses questions[]; flat options is not supported.');
    }
    return [];
  }
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('options must be an array.');
  if (value.length > MAX_APPROVAL_OPTIONS) throw new Error(`options is limited to ${MAX_APPROVAL_OPTIONS} entries.`);
  const seen = new Set();
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || typeof entry.value !== 'string' || typeof entry.label !== 'string') {
      throw new Error('each option needs a string value and label.');
    }
    const optionValue = entry.value.trim();
    const label = entry.label.trim();
    assertNoSessionIdText(optionValue, 'Approval option value');
    assertNoSessionIdText(label, 'Approval option label');
    if (!optionValue || optionValue.length > MAX_APPROVAL_OPTION_VALUE) {
      throw new Error(`an option value must be 1-${MAX_APPROVAL_OPTION_VALUE} characters.`);
    }
    if (!label || label.length > MAX_APPROVAL_OPTION_LABEL) {
      throw new Error(`an option label must be 1-${MAX_APPROVAL_OPTION_LABEL} characters.`);
    }
    if (seen.has(optionValue)) throw new Error(`duplicate option value "${optionValue}".`);
    seen.add(optionValue);
    return { value: optionValue, label };
  });
}

function cleanInquiryQuestions(value) {
  if (!Array.isArray(value) || !value.length) {
    throw new Error('inquiry-group requires questions[] with at least one question.');
  }
  if (value.length > MAX_INQUIRY_QUESTIONS) {
    throw new Error(`questions is limited to ${MAX_INQUIRY_QUESTIONS} entries.`);
  }
  const seen = new Set();
  return value.map((entry, index) => {
    const fallbackRef = `questions[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${fallbackRef} must be an object.`);
    }
    for (const key of Object.keys(entry)) {
      if (!['id', 'prompt', 'kind', 'required', 'allowNA', 'options'].includes(key)) {
        throw new Error(`${fallbackRef}: unknown field '${key}'.`);
      }
    }
    if (typeof entry.id !== 'string' || !entry.id || entry.id.length > MAX_INQUIRY_QUESTION_ID || !INQUIRY_QUESTION_ID_RE.test(entry.id)) {
      throw new Error(`${fallbackRef}: id must match ${INQUIRY_QUESTION_ID_RE} (up to ${MAX_INQUIRY_QUESTION_ID} characters).`);
    }
    const id = entry.id;
    const ref = `question '${id}'`;
    if (seen.has(id)) throw new Error(`Duplicate question id '${id}'.`);
    seen.add(id);
    if (typeof entry.prompt !== 'string' || !entry.prompt.trim()) throw new Error(`${ref}: prompt is required.`);
    const prompt = entry.prompt.trim();
    assertNoSessionIdText(prompt, 'Inquiry prompt');
    if (prompt.length > MAX_INQUIRY_QUESTION_PROMPT) {
      throw new Error(`${ref}: prompt is longer than ${MAX_INQUIRY_QUESTION_PROMPT} characters.`);
    }
    if (typeof entry.kind !== 'string' || !INQUIRY_QUESTION_KINDS.includes(entry.kind)) {
      throw new Error(`${ref}: kind must be one of: ${INQUIRY_QUESTION_KINDS.join(', ')}.`);
    }
    if (typeof entry.required !== 'boolean') throw new Error(`${ref}: required must be a boolean.`);
    if (typeof entry.allowNA !== 'boolean') throw new Error(`${ref}: allowNA must be a boolean.`);
    let options = [];
    if (entry.kind === 'choice') {
      if (!Array.isArray(entry.options) || !entry.options.length) {
        throw new Error(`${ref}: a choice question needs 1-${MAX_INQUIRY_QUESTION_OPTIONS} options.`);
      }
      if (entry.options.length > MAX_INQUIRY_QUESTION_OPTIONS) {
        throw new Error(`${ref}: a choice question is limited to ${MAX_INQUIRY_QUESTION_OPTIONS} options.`);
      }
      const optionSeen = new Set();
      options = entry.options.map((option) => {
        if (!option || typeof option !== 'object' || Array.isArray(option)
          || typeof option.value !== 'string' || typeof option.label !== 'string') {
          throw new Error(`${ref}: each option needs a string value and label.`);
        }
        for (const key of Object.keys(option)) {
          if (key !== 'value' && key !== 'label') throw new Error(`${ref}: unknown option field '${key}'.`);
        }
        const optionValue = option.value.trim();
        const label = option.label.trim();
        assertNoSessionIdText(optionValue, 'Inquiry option value');
        assertNoSessionIdText(label, 'Inquiry option label');
        if (!optionValue || optionValue.length > MAX_APPROVAL_OPTION_VALUE) {
          throw new Error(`${ref}: an option value must be 1-${MAX_APPROVAL_OPTION_VALUE} characters.`);
        }
        if (!label || label.length > MAX_APPROVAL_OPTION_LABEL) {
          throw new Error(`${ref}: an option label must be 1-${MAX_APPROVAL_OPTION_LABEL} characters.`);
        }
        if (optionSeen.has(optionValue)) throw new Error(`${ref}: duplicate option value '${optionValue}'.`);
        optionSeen.add(optionValue);
        return { value: optionValue, label };
      });
    } else if (entry.options !== undefined && entry.options !== null) {
      if (!Array.isArray(entry.options) || entry.options.length) {
        throw new Error(`${ref}: options is only allowed on a choice question.`);
      }
    }
    return { id, prompt, kind: entry.kind, required: entry.required, allowNA: entry.allowNA, options };
  });
}

function cleanApprovalReason(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('reason must be a string.');
  const reason = value.trim();
  assertNoSessionIdText(reason, 'Approval reason');
  if (!reason) return undefined;
  if (reason.length > MAX_APPROVAL_MESSAGE) throw new Error(`reason is longer than ${MAX_APPROVAL_MESSAGE} characters.`);
  return reason;
}

function approvalExpiry(kind, value) {
  if (value === undefined || value === null) return Date.now() + APPROVAL_DEFAULT_TTL_MS[kind];
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < APPROVAL_MIN_TTL_MINUTES || minutes > APPROVAL_MAX_TTL_MINUTES) {
    throw new Error(`expiresInMinutes must be between ${APPROVAL_MIN_TTL_MINUTES} and ${APPROVAL_MAX_TTL_MINUTES}.`);
  }
  return Date.now() + Math.round(minutes * 60_000);
}

function pushApprovalEvent(approval, event) {
  approval.events.push(event);
  if (approval.events.length > MAX_APPROVAL_EVENTS) {
    approval.events.splice(0, approval.events.length - MAX_APPROVAL_EVENTS);
  }
}

function approvalSummary(approval) {
  return {
    id: approval.id,
    roomId: approval.roomId,
    kind: approval.kind,
    status: approval.status,
    title: approval.title,
    options: approval.options,
    ...(approval.kind === INQUIRY_GROUP_KIND ? { questions: approval.questions ?? [] } : {}),
    ...(approval.answers ? { answers: approval.answers } : {}),
    requestedBy: { handle: approval.requestedBy.handle },
    assignee: { handle: approval.assignee.handle },
    ...(approval.decision ? { decision: approval.decision } : {}),
    expiresAt: approval.expiresAt,
    version: approval.version,
    createdAt: approval.createdAt,
    updatedAt: approval.updatedAt,
    eventCount: approval.events.length,
  };
}

function approvalDetail(approval) {
  return { ...approvalSummary(approval), body: approval.body, events: approval.events };
}

function compareApprovals(a, b) {
  const active = Number(b.status === 'pending') - Number(a.status === 'pending');
  if (active) return active;
  if (a.status === 'pending' && b.status === 'pending') return a.expiresAt - b.expiresAt;
  return b.updatedAt - a.updatedAt;
}

async function appendApprovalMessage(room, approval, text) {
  const message = messageFor(room, { kind: 'system', handle: 'rooms' }, text, [], true, 'approval');
  message.approvalId = approval.id;
  await appendMessage(room.id, message);
}

async function assertHubSupportsInquiryGroup() {
  const hubConfigFile = path.join(DATA_DIR, 'hub.json');
  let raw;
  try {
    raw = JSON.parse(await fs.readFile(hubConfigFile, 'utf8'));
  } catch (error) {
    throw new HubCapabilityError(409, error?.code === 'ENOENT'
      ? 'Cannot verify Hub support for inquiry-group: this shared room has no hub.json configuration.'
      : 'Cannot verify Hub support for inquiry-group: hub.json could not be read.', 'hub_unconfigured');
  }
  const { origin } = inspectHubConfig(raw);
  let status;
  let text;
  try {
    const response = await fetch(`${origin}/health`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    throw new HubCapabilityError(
      502,
      `Cannot verify Hub support for inquiry-group: the Hub at ${origin} did not answer /health (${error instanceof Error ? error.message : String(error)}).`,
      'hub_unavailable',
    );
  }
  inspectHubHealth(status, text, origin);
}
async function createApprovalFor(room, member, input) {
  const store = await readApprovalStore(room.id);
  if (store.approvals.length >= MAX_APPROVALS_PER_ROOM) {
    throw new Error(`#${room.name} already has ${MAX_APPROVALS_PER_ROOM} approval requests.`);
  }
  const kind = cleanApprovalKind(input?.kind);
  const title = cleanApprovalTitle(input?.title);
  const body = cleanApprovalBody(input?.body);
  if (kind === INQUIRY_GROUP_KIND) {
    if (input?.value !== undefined) throw new Error('inquiry-group does not accept value.');
  } else if (input?.questions !== undefined && input?.questions !== null) {
    throw new Error('questions is only supported for inquiry-group.');
  }
  const options = cleanApprovalOptions(input?.options, kind);
  const questions = kind === INQUIRY_GROUP_KIND ? cleanInquiryQuestions(input?.questions) : undefined;
  if (kind === INQUIRY_GROUP_KIND && room.remote === true) {
    await assertHubSupportsInquiryGroup();
  }
  const now = Date.now();
  const approval = {
    id: newApprovalId(),
    roomId: room.id,
    kind,
    status: 'pending',
    title,
    body,
    options,
    ...(questions ? { questions } : {}),
    requestedBy: { sessionId: member.sessionId, handle: member.handle },
    assignee: { sessionId: null, handle: 'you' },
    expiresAt: approvalExpiry(kind, input?.expiresInMinutes),
    version: 1,
    events: [{
      ts: now,
      kind: 'created',
      by: `@${member.handle}`,
      text: kind === INQUIRY_GROUP_KIND
        ? `Requested answers to ${questions.length} question${questions.length === 1 ? '' : 's'}.`
        : `Requested ${kind === 'approval' ? 'an approval' : 'an answer'}.`,
    }],
    createdAt: now,
    updatedAt: now,
  };
  store.approvals.push(approval);
  await writeApprovalStore(room.id, store);
  await appendApprovalMessage(room, approval, `审批请求：${title}（待批）`);
  return approval;
}

async function cancelApprovalFor(room, member, approvalRef, reasonValue) {
  const store = await readApprovalStore(room.id);
  const approval = findApproval(store, approvalRef);
  if (!approval) return { missing: true };
  if (approval.requestedBy?.sessionId !== member.sessionId) return { denied: true, approval };
  if (approval.status === 'cancelled') return { approval, duplicate: true };
  if (approval.status !== 'pending') return { settled: true, approval };
  const now = Date.now();
  if (approval.expiresAt <= now) {
    approval.status = 'expired';
    approval.version += 1;
    approval.updatedAt = now;
    pushApprovalEvent(approval, { ts: now, kind: 'expired', by: 'rooms', text: 'Expired without a decision.' });
    await writeApprovalStore(room.id, store);
    await appendApprovalMessage(room, approval, `审批请求：${approval.title}（已过期）`);
    return { expired: true, approval };
  }
  const reason = cleanApprovalReason(reasonValue);
  approval.status = 'cancelled';
  approval.version += 1;
  approval.updatedAt = now;
  pushApprovalEvent(approval, {
    ts: now,
    kind: 'cancelled',
    by: `@${member.handle}`,
    ...(reason ? { text: reason } : {}),
  });
  await writeApprovalStore(room.id, store);
  await appendApprovalMessage(
    room,
    approval,
    `审批请求：${approval.title}（已取消）${reason ? `（原因：${reason}）` : ''}`,
  );
  return { approval, duplicate: false };
}


const QUOTA_TOOL_GUIDANCE = WAKE_AGENT_MODE === 'off'
  ? `0.4.0 默认 off：agent 的房间消息、工单与拉人只留房间记录，不消耗宿主 ${WAKE_HOST_PROMPT_LIMIT}/h，也不自动唤醒其他 agent。协作四步：先写房间留痕；确需对方行动时才用 session.send；门铃简短并引导对方 room_read 后回房间；单次最多通知 2 人。纯知会不私聊，不把讨论搬入私聊，不回发“收到/谢谢”。先用 room_list 确认归属房间，需要同房目标时调用 room_members；sessionId 只用于当前 session.send 调用，严禁写入消息、工单、文档、Panel、Hub 或留痕。私聊会启动对方模型回合、消耗模型额度、受宿主权限和用户设置约束，不绕过权限；不要重复提醒。`
  : `legacy 模式保留旧房间唤醒/队列回执，宿主上限 ${WAKE_HOST_PROMPT_LIMIT}/h。额度不足时紧急事项可按 room_members 精确查询后 session.send；同名目标不确定时不猜。排队提及仍按回执自动重试。sessionId 只用于当前私聊，不写入房间记录；私聊同样消耗模型额度并受宿主权限约束。`;
const ROOM_QUOTA_DESCRIPTION = `Read-only wake quota snapshot for the caller: returns host wake quota (configured host limit ${WAKE_HOST_PROMPT_LIMIT}/h) and caller-visible user/agent pools; pass room (name or id) for one room, or omit it for all own rooms. Off mode reports host usage reserved for user-triggered work and no agent wake pool; legacy snapshots retain legacy pool values. Warnings explain queue/retry status without claiming delivery. room_quota returns only the caller's rooms, never session ids, tokens, secrets, message text, file paths or other rooms; writes no files, wakes nobody and makes no host prompt call. ` + QUOTA_TOOL_GUIDANCE;

const tools = [
  {
    name: 'room_list',
    description: 'List all shared rooms this session currently belongs to. Zero-argument discovery for a new session or after context compression; every row includes roomId, your handle and lead/member role, member count, unread count, documents and active tickets. Use it before room_read when unsure of room membership. ' + QUOTA_TOOL_GUIDANCE,
    input: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const store = await readStore();
      const mine = store.rooms.filter((room) => memberOf(room, sessionId));
      if (!mine.length) {
        return ok('You are not currently a member of any room. A room lead can add this session with room_add; the user can also add it from the Agent Rooms panel.');
      }
      const rows = [];
      for (const room of mine) {
        const member = memberOf(room, sessionId);
        const messages = await readMessages(room.id);
        const docs = await readDocIndex(room.id);
        const tickets = await readTicketStore(room.id);
        const last = messages[messages.length - 1];
        const unread = messages.filter((message) => (
          message.author.kind !== 'system'
          && message.ts > (member?.lastReadAt ?? 0)
          && message.author.handle !== member?.handle
        )).length;
        rows.push({
          room,
          member,
          unread,
          last,
          docCount: docs.docs.length,
          ticketCount: tickets.tickets.filter(isActiveTicket).length,
        });
      }
      rows.sort((a, b) => (b.last?.ts ?? 0) - (a.last?.ts ?? 0));
      const lines = rows.map(({ room, member, unread, last, docCount, ticketCount }) => {
        const preview = last
          ? `${last.author.kind === 'user' ? 'the user' : `@${last.author.handle}`}: ${last.text.replace(/\s+/g, ' ').slice(0, 140)}`
          : 'no messages yet';
        return `- ${roomLine(room, member)} — ${unread} unread, ${docCount} document${docCount === 1 ? '' : 's'}, ${ticketCount} active ticket${ticketCount === 1 ? '' : 's'}\n  latest: ${preview}`;
      });
      const text = `${rows.length} room${rows.length === 1 ? '' : 's'}:\n${lines.join('\n')}\n\nRead a room with room_read { "room": "<name or id>" }. Long documents live in room_docs and tasks in room_ticket_list, not in messages.`;
        return ok(await appendQuotaForRooms(text, mine));
    },
  },
  {
    name: 'room_members',
    description: 'Read-only lookup of exact session ids for every member of one room. This tool only reveals members of a room that the caller currently belongs to. Use room_list to discover your rooms, then room_members when a peer needs an action. sessionId is only for a current session.send call; never copy it into room messages, tickets, docs, Panel or Hub. No files are written and nobody is woken.',
    input: {
      type: 'object',
      properties: { room: { type: 'string', description: 'Required: room name, slug, or room id.' } },
      required: ['room'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const store = await readStore();
      const requested = String(input?.room ?? '').trim();
      const room = findRoom(store, requested);
      const caller = room && memberOf(room, sessionId);
      // Deliberately give missing and unauthorized rooms the same response; do
      // not confirm another room's existence or disclose any member metadata.
      if (!room || !caller) return fail('no matching room among your current rooms. Use room_list to see your rooms.');
      const transientSessionIds = [];
      const rows = room.members.map((member) => {
        const role = isLead(room, member.sessionId) ? 'lead' : 'member';
        const displayName = typeof member.displayName === 'string' && member.displayName.trim()
          ? `, displayName: ${member.displayName.trim()}`
          : '';
        const privateId = transientSessionMarker(member.sessionId, transientSessionIds);
        return `- @${member.handle}${member.sessionId === sessionId ? ' (you)' : ''} — ${privateId} — ${role} — joined ${member.joinedAt ?? 'unknown'}${displayName}`;
      });
      const ownRole = isLead(room, sessionId) ? 'lead / room owner' : 'member';
      return ok(`#${room.name} (${room.id}) — you are @${caller.handle}, ${ownRole}. Members:\n${rows.join('\n')}\n\n提示：sessionId 仅用于当前会话调用 session.send 私聊，严禁写入房间消息、工单、文档或面板。`, transientSessionIds);
    },
  },
  {
    name: 'room_create',
    description: 'Create a shared agent room and join it as its lead. Rooms are global across projects on this machine; members talk with room_post and are woken when mentioned.',
    input: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Room name, 1-60 characters, unique on this machine.' },
        handle: { type: 'string', description: 'Optional handle for this session inside the room, such as "backend". Defaults to agent-<session suffix>.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const name = String(input?.name ?? '').trim();
      assertNoSessionIdText(name, 'Room name');
      if (!name || name.length > 60) return fail('name must be 1-60 characters.');
      const result = await withStore(async (store) => {
        const existing = findRoom(store, name);
        if (existing) return { existing };
        const room = {
          id: newId('r'),
          name,
          createdAt: Date.now(),
          createdBy: sessionId,
          leadSessionId: sessionId,
          notify: 'mentions',
          members: [],
        };
        const handle = uniqueHandle(room, input?.handle, sessionId);
        room.owner = handle;
        room.members.push({ sessionId, handle, joinedAt: Date.now(), lastReadAt: 0 });
        store.rooms.push(room);
        const created = messageFor(
          room,
          { kind: 'system', handle: 'rooms' },
          `@${handle} created the room. Members: @${handle}.`,
          [],
          true,
        );
        await appendMessage(room.id, created);
        room.members[0].lastReadAt = created.ts;
        return { room, handle };
      });
      if (result.existing) {
        const existing = result.existing;
        const hint = existing.createdBy === 'user'
          ? 'The user can add this session from the Agent Rooms panel.'
          : `Ask its lead ${leadName(existing)} to add this session with room_add.`;
        return fail(`a room named "${existing.name}" already exists (${existing.id}). ${hint}`);
      }
      return ok(`Created #${result.room.name} (${result.room.id}). You are @${result.handle} and the room lead.\nAdd another session with room_add, or from the Agent Rooms panel.\nPost with room_post and mention members as @handle.`);
    },
  },
  {
    name: 'room_join',
    description: 'Open a shared agent room you already belong to and show its recent messages. room_join does not admit a new member: only the room lead adds members with room_add or from the Agent Rooms panel, and only sessions marked as a lead (负责人) can join.',
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        handle: { type: 'string', description: 'Optional handle for this session inside the room. Defaults to agent-<session suffix>.' },
      },
      required: ['room'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const result = await withStore(async (store) => {
        const room = findRoom(store, input?.room);
        if (!room) return { missing: true };
        let member = memberOf(room, sessionId);
        if (!member && !isLead(room, sessionId)) return { denied: true, room };
        let added = false;
        if (!member) {
          // The lead can rejoin a room it still leads after leaving an empty one.
          const rejection = await rejectNonLead(room, sessionId);
          if (rejection) return { notLead: true, room, rejection };
          const handle = uniqueHandle(room, input?.handle, sessionId);
          member = { sessionId, handle, joinedAt: Date.now(), lastReadAt: 0 };
          room.members.push(member);
          added = true;
          await appendMessage(room.id, messageFor(
            room,
            { kind: 'system', handle: 'rooms' },
            `@${handle} joined the room.`,
            [],
            true,
          ));
        }
        const messages = await readMessages(room.id);
        if (added) {
          const lastTs = messages[messages.length - 1]?.ts ?? Date.now();
          member.lastReadAt = Math.max(member.lastReadAt, lastTs);
        }
        return { room, member, added, messages: messages.slice(-20), docCount: (await readDocIndex(room.id)).docs.length };
      });
      if (result.missing) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      if (result.denied) return fail(addDenied(result.room));
      if (result.notLead) return fail(result.rejection);
      const header = `${result.added ? 'Joined' : 'Already in'} ${roomLine(result.room, result.member)}.`;
      const body = result.messages.length ? `\nRecent messages:\n${clipTranscript(formatTranscript(result.messages))}` : '\nNo messages yet.';
      return ok(`${header}${body}\n\nWorkspace: ${result.docCount} document${result.docCount === 1 ? '' : 's'}. List them with room_docs; long content belongs there, not in chat.\nPost with room_post { "room": ${JSON.stringify(result.room.id)}, "text": "..." }.`);
    },
  },
  {
    name: 'room_post',
    description: 'Post a short message to a shared agent room. Default 0.4.0 off mode records mentions and UI highlights only: zero queue and zero extension wake. When another member needs to act, the receipt supplies the same-room handle -> sessionId for session.send; do not privately notify for pure FYI. The human room handle is highlighted in the panel. Agent wake:"now" is rejected; it is reserved for the human panel. Document ids are citation snapshots; long content belongs in room_doc_write. ' + QUOTA_TOOL_GUIDANCE,
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        text: { type: 'string', description: 'Message text, 1-2000 characters. Mention members using their room handle; mention the human with the user handle. Document ids in the text are cited automatically. Longer content belongs in room_doc_write.' },
        mentions: { type: 'array', items: { type: 'string' }, description: 'Optional member handles, in addition to handles written in the text. Use "everyone" for all members; use "user" to address the human without a wake.' },
        docs: { type: 'array', items: { type: 'string' }, description: 'Optional document ids or exact titles to cite, up to 8. Ids already in the text are extracted automatically.' },
        wake: { type: 'string', enum: ['now'], description: 'Rejected for agents in default off mode; reserved for a human using the panel. Legacy mode only: explicit user request, force pool; cannot combine with everyone.' },
      },
      required: ['room', 'text'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const text = String(input?.text ?? '').trim();
      assertNoSessionIdForWrite(text, 'Message text');
      if (!text) return fail('text is empty.');
      if (text.length > MAX_CHAT_TEXT) {
        return fail(`text is longer than ${MAX_CHAT_TEXT} characters. Store it with room_doc_write and post a short note with the document id instead.`);
      }
      assertNoGarbledQuestionMarks(text, 'Message text');
      if (input?.wake !== undefined && input.wake !== 'now') {
        return fail('wake must be "now" when set.');
      }
      const wakeNow = input?.wake === 'now';
      if (WAKE_AGENT_MODE === 'off' && wakeNow) {
        return fail('wake:"now" is reserved for the human panel; agent collaboration should use room_post for room history and session.send only when another member needs to act.');
      }
      const result = await withStore(async (store) => {
        const room = findRoom(store, input?.room);
        if (!room) return { missing: true };
        const member = memberOf(room, sessionId);
        if (!member) return { notMember: true, room };
        const docValues = Array.isArray(input?.docs) ? input.docs : [];
        if (docValues.length > MAX_DOC_REFS) return { tooManyDocs: true };
        const docIndex = await readDocIndex(room.id);
        const cited = resolveDocRefs(docIndex, text, docValues);
        if (cited.missing.length) return { missingDoc: cited.missing[0], room };
        const desired = parseMentions(text, input?.mentions, room, member.handle);
        const humanHandle = humanMentionHandle(room);
        const known = new Set(room.members.map((entry) => entry.handle));
        const mentions = desired.filter((handle) => (
          handle === 'everyone' || handle === humanHandle || known.has(handle)
        ));
        if (wakeNow && mentions.includes('everyone')) return { wakeEveryone: true, room };
        const unknown = desired.filter((handle) => (
          handle !== 'everyone' && handle !== humanHandle && !known.has(handle)
        ));
        const targets = mentions.includes('everyone')
          ? room.members.filter((entry) => entry.sessionId !== sessionId).map((entry) => entry.handle)
          : mentions.filter((handle) => handle !== member.handle && handle !== humanHandle);
        if (wakeNow && !targets.length) return { wakeNoTargets: true, room };
        const message = messageFor(
          room,
          { kind: 'agent', sessionId, handle: member.handle },
          text,
          mentions,
        );
        if (wakeNow) message.wake = 'now';
        if (cited.refs.length) message.docRefs = cited.refs;
        await appendMessage(room.id, message);
        member.lastReadAt = Math.max(member.lastReadAt, message.ts);
        return {
          room,
          member,
          message,
          targets,
          unknown,
          humanMentioned: Boolean(humanHandle) && mentions.includes(humanHandle),
          docRefs: cited.refs,
          unresolvedDocs: cited.unresolved,
        };
      });
      if (result.missing) return fail(`no room matches "${input?.room}".`);
      if (result.notMember) {
        return fail(`this session is not a member of #${result.room.name}. Ask the room's lead to add it with room_add.`);
      }
      if (result.wakeEveryone) {
        return fail('wake:"now" cannot be combined with everyone; mention each agent that must be woken now.');
      }
      if (result.wakeNoTargets) {
        return fail('wake:"now" needs at least one agent member mentioned; nobody else can be force-woken.');
      }
      if (result.tooManyDocs) return fail(`docs is limited to ${MAX_DOC_REFS} documents.`);
      if (result.missingDoc) {
        return fail(`no document matches "${result.missingDoc}" in #${result.room.name}. Use room_docs to list them.`);
      }
      const targetMembers = result.targets
        .map((handle) => result.room.members.find((entry) => entry.handle === handle))
        .filter(Boolean);
      let receipt = null;
      if (WAKE_AGENT_MODE === 'off') {
        receipt = null;
      } else if (targetMembers.length > MAX_WAKE_TARGETS) {
        receipt = {
          status: 'queued',
          pool: wakeNow ? 'force' : 'agent',
          queuedCount: targetMembers.length - MAX_WAKE_TARGETS,
          reason: 'recipient-limit',
        };
      } else if (targetMembers.length) {
        receipt = await wakeReceipt({
          room: result.room,
          message: result.message,
          targetMembers,
          wakeNow,
        });
      }
      const wake = WAKE_AGENT_MODE === 'off'
        ? result.targets.length
          ? `Mentioned: ${result.targets.map((handle) => `@${handle}`).join(', ')}. Room history only; no agent wake was queued.`
          : result.humanMentioned ? 'No agents were mentioned.' : 'No members were mentioned; nobody will be woken.'
        : result.targets.length
        ? `Mentioned: ${result.targets.map((handle) => `@${handle}`).join(', ')}. ${receipt ? wakeReceiptText(receipt, result.targets) : ''}`
        : result.humanMentioned
          ? 'No agents were mentioned.'
          : 'No members were mentioned; nobody will be woken.';
      const human = result.humanMentioned
        ? `\nAddressed the user (@${humanMentionHandle(result.room) ?? 'user'}); the panel highlights it and no session wake is used.`
        : '';
      const cited = result.docRefs.length
        ? `\nCited: ${result.docRefs.map((doc) => `"${doc.title}" (${doc.id}, rev ${doc.rev}, ${formatBytes(doc.bytes)})`).join('; ')}.`
        : '';
      const unresolved = result.unresolvedDocs.length
        ? `\nNot cited (no such document in this room): ${result.unresolvedDocs.map((id) => `\`${id}\``).join(', ')}.`
        : '';
      const unknown = result.unknown.length
        ? `\nNot in the room: ${result.unknown.map((handle) => `@${handle}`).join(', ')}.`
        : '';
      const receiptLine = receipt ? `\nWake receipt: ${JSON.stringify(receipt)}` : '';
      const transientSessionIds = [];
      const targetMapping = WAKE_AGENT_MODE === 'off'
        ? agentRoomWriteReceipt(result.room, targetMembers, sessionId, transientSessionIds)
        : '';
      const output = `Posted to #${result.room.name} as @${result.member.handle} (message ${result.message.id}).\n${wake}${human}${cited}${unresolved}${unknown}${receiptLine}${targetMapping}`;
      return ok(await appendQuota(output, result.room), transientSessionIds);
    },
  },
  {
    name: 'room_read',
    description: 'Read messages from a shared agent room. By default returns unread messages oldest first and marks the returned ones read; pass since:"start" for history or since:"<message id>" for a cursor. When you need the human to decide, address the human room handle so the panel highlights it. ' + QUOTA_TOOL_GUIDANCE,
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        since: { type: 'string', description: 'Message id to read after, or "start" for the whole history. Omit for unread messages.' },
        limit: { type: 'number', description: 'Maximum messages to return, 1-100. Default 50.' },
        markRead: { type: 'boolean', description: 'Mark the returned messages read. Default true.' },
      },
      required: ['room'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const limit = Math.min(MAX_READ, Math.max(1, Number(input?.limit) || 50));
      const markRead = input?.markRead !== false;
      const since = String(input?.since ?? '').trim();
      const result = await withStore(async (store) => {
        const room = findRoom(store, input?.room);
        if (!room) return { missing: true };
        const member = memberOf(room, sessionId);
        if (!member) return { notMember: true, room };
        const all = await readMessages(room.id);
        let selected;
        if (since === 'start') {
          selected = all;
        } else if (since) {
          const index = all.findIndex((message) => message.id === since);
          selected = index >= 0 ? all.slice(index + 1) : all.filter((message) => message.ts > (member.lastReadAt ?? 0));
        } else {
          selected = all.filter((message) => message.ts > (member.lastReadAt ?? 0));
        }
        const shown = selected.slice(0, limit);
        if (markRead) {
          const newest = shown[shown.length - 1]?.ts ?? member.lastReadAt ?? 0;
          member.lastReadAt = Math.max(member.lastReadAt ?? 0, newest);
        }
        return { room, member, selected, shown };
      });
      if (result.missing) return fail(`no room matches "${input?.room}".`);
      if (result.notMember) return fail(`this session is not a member of #${result.room.name}. Ask the room's lead to add it with room_add.`);
      if (!result.shown.length) {
        const empty = `${roomLine(result.room, result.member)}\nNo ${since && since !== 'start' ? 'newer' : 'unread'} messages.`;
        return ok(await appendQuota(empty, result.room));
      }
      const skipped = result.selected.length - result.shown.length;
      const next = result.shown[result.shown.length - 1];
      const note = skipped > 0 && next
        ? `\n(${skipped} newer message${skipped === 1 ? '' : 's'} not shown; read them with since:"${next.id}".)`
        : '';
      // The path alone is not enough: the agent must open it with its file-read
      // tool, otherwise an attachment is just an opaque string. Only worth one
      // line when this read actually returned attachments.
      const imageHint = result.shown.some((message) => Array.isArray(message.attachments) && message.attachments.length)
        ? '\n含图片：用文件读取工具打开上面的 [图片] 路径后再作答。'
        : '';
      const text = `${roomLine(result.room, result.member)}\n${clipTranscript(formatTranscript(result.shown))}${note}${imageHint}\n\nReply with room_post { "room": ${JSON.stringify(result.room.id)}, "text": "..." }. When you need the user's decision, mention @user so the panel highlights it for them. Long documents belong in room_doc_write; list them with room_docs.`;
      return ok(await appendQuota(text, result.room));
    },
  },
  {
    name: 'room_add',
    description: 'Add another session to a room. In default off mode the join notice is silent and does not trigger an extension wake; the receipt gives the new member sessionId, room identity and a short session.send entry-bell template. Only the room lead can add members, and only sessions marked as a lead (负责人) can join. ' + QUOTA_TOOL_GUIDANCE,
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        sessionId: { type: 'string', description: 'OpenCode session id to add, such as ses_...' },
        handle: { type: 'string', description: 'Optional handle for the new member. Defaults to agent-<session suffix>.' },
      },
      required: ['room', 'sessionId'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const target = String(input?.sessionId ?? '').trim();
      if (!target) return fail('sessionId is required.');
      const result = await withStore(async (store) => {
        const room = findRoom(store, input?.room);
        if (!room) return { missing: true };
        if (!isLead(room, sessionId)) return { denied: true, room };
        if (!memberOf(room, sessionId)) return { notMember: true, room };
        const existing = memberOf(room, target);
        if (existing) return { room, member: existing, added: false };
        const rejection = await rejectNonLead(room, target);
        if (rejection) return { notLead: true, room, rejection };
        const member = {
          sessionId: target,
          handle: uniqueHandle(room, input?.handle, target),
          joinedAt: Date.now(),
          lastReadAt: 0,
        };
        room.members.push(member);
        const joined = messageFor(
          room,
          { kind: 'system', handle: 'rooms' },
          `@${member.handle} joined the room.`,
          [member.handle],
          WAKE_AGENT_MODE === 'off',
        );
        await appendMessage(room.id, joined);
        member.lastReadAt = Math.max(member.lastReadAt, joined.ts);
        return { room, member, added: true };
      });
      if (result.missing) return fail(`no room matches "${input?.room}".`);
      if (result.denied) return fail(addDenied(result.room));
      if (result.notLead) return fail(result.rejection);
      if (result.notMember) return fail(`this session is not a member of #${result.room.name}. Rejoin with room_join first.`);
      if (!result.added) {
        return ok(`That session is already @${result.member.handle} in #${result.room.name}.`);
      }
      const addedTarget = WAKE_AGENT_MODE === 'off'
        ? `Added ${result.member.handle} -> `
        : 'Added ';
      const transientSessionIds = [];
      const mappedTarget = transientSessionMarker(result.member.sessionId, transientSessionIds);
      const suffix = WAKE_AGENT_MODE === 'off' ? '' : ` as @${result.member.handle}`;
      return ok(`${addedTarget}${mappedTarget}${suffix} in #${result.room.name} (${result.room.id}); ${WAKE_AGENT_MODE === 'off' ? 'the join notice is silent and does not wake the extension. ' : 'the legacy join notice requests an extension wake. '}If the new member needs to act, use session.send with a short room-entry bell naming #${result.room.name} (${result.room.id}) and ${result.member.handle}; ask them to record this room in their Lead Brief. sessionId is for this private send only and must not be written to room data.`, transientSessionIds);
    },
  },
  {
    name: 'room_leave',
    description: 'Leave a shared agent room. This session stops being a member and will not be woken by the room until the lead adds it again. If the lead leaves, the earliest remaining member becomes the lead.',
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
      },
      required: ['room'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const result = await withStore(async (store) => {
        const room = findRoom(store, input?.room);
        if (!room) return { missing: true };
        const member = memberOf(room, sessionId);
        if (!member) return { notMember: true, room };
        const wasLead = isLead(room, sessionId);
        room.members = room.members.filter((entry) => entry.sessionId !== sessionId);
        let nextLead = null;
        if (wasLead && room.members.length) {
          nextLead = room.members.slice().sort((a, b) => a.joinedAt - b.joinedAt)[0] ?? null;
          if (nextLead) {
            room.owner = nextLead.handle;
            room.leadSessionId = nextLead.sessionId;
            await appendMessage(room.id, messageFor(
              room,
              { kind: 'system', handle: 'rooms' },
              `@${nextLead.handle} is now the lead of the room.`,
              [],
              true,
            ));
          }
        }
        await appendMessage(room.id, messageFor(
          room,
          { kind: 'system', handle: 'rooms' },
          `@${member.handle} left the room.`,
          [],
          true,
        ));
        return { room, member, nextLead, stillLead: wasLead && !nextLead };
      });
      if (result.missing) return fail(`no room matches "${input?.room}".`);
      if (result.notMember) return fail(`this session is not a member of #${result.room.name}.`);
      if (result.nextLead) {
        return ok(`You left #${result.room.name}. @${result.nextLead.handle} is now the lead.`);
      }
      if (result.stillLead) {
        return ok(`You left #${result.room.name}. You are still the lead; rejoin with room_join { "room": ${JSON.stringify(result.room.id)} } if needed.`);
      }
      return ok(`You left #${result.room.name}. Ask the room's lead to add you again if needed.`);
    },
  },
  {
    name: 'room_docs',
    description: 'List the documents in a room workspace. Long specs, reports, notes, logs and code dumps belong here, not in chat messages. Use room_doc_read to read one and room_doc_write to add or replace one.',
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        archived: {
          type: 'boolean',
          description: "List archived documents instead of active documents. Default false (active only). Output includes active/archived/total counts and each document's ticket and archived state.",
        },
      },
      required: ['room'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const store = await readStore();
      const room = findRoom(store, input?.room);
      if (!room) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      const member = memberOf(room, sessionId);
      if (!member) return fail(`this session is not a member of #${room.name}. Ask the room's lead to add it with room_add.`);
      const index = await readDocIndex(room.id);
      const ticketIndex = await readTicketStore(room.id);
      const active = index.docs.filter((doc) => doc.archivedAt == null).length;
      const archivedCount = index.docs.length - active;
      const total = index.docs.length;
      const wantArchived = input?.archived === true;
      const header = `${roomLine(room, member)}\n#${room.name} — ${active} active, ${archivedCount} archived (${total} total) documents:`;
      const docs = index.docs
        .filter((doc) => (wantArchived ? doc.archivedAt != null : doc.archivedAt == null))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      if (!docs.length) {
        const empty = wantArchived
          ? 'No archived documents yet.'
          : active === 0 && archivedCount > 0
            ? `No active documents (${archivedCount} archived).`
            : `No documents yet. Store long content with room_doc_write { "room": ${JSON.stringify(room.id)}, "title": "...", "content": "..." } instead of posting it as chat text.`;
        return ok(`${header}\n${empty}`);
      }
      const lines = docs.map((doc) => {
        const who = docAuthorLabel(doc.updatedBy ?? doc.author);
        const summary = doc.summary ? ` — ${doc.summary}` : '';
        const ticket = doc.ticketId ? ` · ticket ${docTicketLabel(ticketIndex, doc.ticketId)}` : '';
        const archived = doc.archivedAt != null ? ` · archived ${new Date(doc.archivedAt).toLocaleString()}` : '';
        return `- "${doc.title}" (${doc.id}, ${formatBytes(doc.bytes)}, rev ${doc.rev}, ${who}, updated ${new Date(doc.updatedAt).toLocaleString()})${summary}${ticket}${archived}`;
      });
      return ok(`${header}\n${lines.join('\n')}\n\nRead one with room_doc_read { "room": ${JSON.stringify(room.id)}, "doc": "<id>" }. Cite one in a message with room_post { "room": ${JSON.stringify(room.id)}, "text": "...", "docs": ["<id>"] }.`);
    },
  },
  {
    name: 'room_doc_read',
    description: 'Read a document from a room workspace, in pages (24,000 characters per call). Read the document here instead of asking a teammate to paste it into chat.',
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        doc: { type: 'string', description: 'Document id (d_...) or exact title.' },
        offset: { type: 'number', description: 'Character offset to start at. Default 0.' },
      },
      required: ['room', 'doc'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const store = await readStore();
      const room = findRoom(store, input?.room);
      if (!room) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      const member = memberOf(room, sessionId);
      if (!member) return fail(`this session is not a member of #${room.name}. Ask the room's lead to add it with room_add.`);
      const index = await readDocIndex(room.id);
      const doc = findDoc(index, String(input?.doc ?? '').trim());
      if (!doc) return fail(`no document matches "${input?.doc}" in #${room.name}. Use room_docs to list them.`);
      const ticketIndex = await readTicketStore(room.id);
      const content = await readDocContent(room.id, doc);
      const offset = Math.max(0, Math.min(content.length, Math.floor(Number(input?.offset) || 0)));
      const chunk = content.slice(offset, offset + MAX_DOC_READ);
      const author = docAuthorLabel(doc.author);
      const ticketLabel = docTicketLabel(ticketIndex, doc.ticketId);
      const relation = [
        `Ticket: ${ticketLabel ?? 'unbound'}`,
        ...(doc.archivedAt != null ? [`Archived: ${new Date(doc.archivedAt).toLocaleString()} (still readable)`] : []),
      ].join('\n');
      const header = `${roomLine(room, member)}\n"${doc.title}" (${doc.id}) — ${formatBytes(doc.bytes)}, revision ${doc.rev}, by ${author}, updated ${new Date(doc.updatedAt).toLocaleString()}\n${relation}`;
      const body = chunk ? `\n\n${chunk}` : (content ? '' : '\n\n(empty document)');
      const next = offset + chunk.length;
      const more = next < content.length
        ? `\n\n(Showing characters ${offset}-${next} of ${content.length}; continue with room_doc_read { "room": ${JSON.stringify(room.id)}, "doc": ${JSON.stringify(doc.id)}, "offset": ${next} }.)`
        : '';
      return ok(`${header}${body}${more}`);
    },
  },
  {
    name: 'room_doc_write',
    description: 'Store or replace a long document in a room workspace instead of posting it as chat text: specs, reports, research notes, code dumps. Every member can read it. Updating an existing document needs its id in "doc". A short room_post can then point teammates at the document.',
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        title: { type: 'string', description: 'Document title, 1-120 characters. Required for a new document; omit to keep the existing title.' },
        content: { type: 'string', description: 'Document body, Markdown or plain text, up to 256 KB. Required for a new document. On an existing document, omit content and pass only ticket/archived to update metadata without bumping rev; changes to content, title, summary or format always bump rev by 1.' },
        doc: { type: 'string', description: 'Existing document id to replace. Omit to create a new document.' },
        summary: { type: 'string', description: 'Optional one-line summary, up to 240 characters. Defaults to the first non-empty line.' },
        format: { type: 'string', enum: ['markdown', 'text'], description: 'Document format. Default markdown.' },
        ticket: { type: 'string', description: 'Bind this document to a ticket: "#12", "t_...", or "none"/"" to unbind. Each document belongs to at most one ticket; binding to a done/cancelled ticket archives it.' },
        archived: { type: 'boolean', description: 'Manually archive (true) or restore (false) an unbound document. Manual archive is rejected for documents bound to a ticket; their archive state follows the ticket. Not accepted when creating a new document.' },
      },
      required: ['room'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const result = await withStore(async (store) => {
        const room = findRoom(store, input?.room);
        if (!room) return { missing: true };
        const member = memberOf(room, sessionId);
        if (!member) return { notMember: true, room };
        const index = await readDocIndex(room.id);
        const existing = input?.doc ? findDoc(index, String(input.doc).trim()) : null;
        if (input?.doc && !existing) return { missingDoc: String(input.doc), room };
        const hasTitle = input?.title !== undefined;
        const hasContent = input?.content !== undefined;
        const hasSummary = input?.summary !== undefined;
        const hasFormat = input?.format !== undefined;
        const hasTicket = input?.ticket !== undefined;
        const hasArchived = input?.archived !== undefined;
        // R2: types are validated before combination rules; nothing is stored
        // when any check fails.
        if (hasTicket && input.ticket !== null && typeof input.ticket !== 'string') {
          throw new Error('ticketId must be a string or null.');
        }
        if (hasArchived && typeof input.archived !== 'boolean') {
          throw new Error('archived must be a boolean.');
        }
        const ticketRaw = hasTicket ? String(input.ticket ?? '').trim() : '';
        const ticketUnbind = hasTicket && (ticketRaw === '' || ticketRaw.toLowerCase() === 'none');
        const ticketBind = hasTicket && !ticketUnbind;
        const now = Date.now();
        const author = {
          kind: 'agent',
          handle: member.handle,
        };
        const duplicateError = (duplicate) => (duplicate.archivedAt != null
          ? `a document named "${duplicate.title}" already exists (${duplicate.id}) and is archived. Restore it from Archived or use another title.`
          : `a document named "${duplicate.title}" already exists (${duplicate.id}). Pass { "doc": ${JSON.stringify(duplicate.id)} } to update it.`);

        if (!existing) {
          // Creating a document derives its archive state only from a bound
          // ticket; passing archived is rejected even when false.
          if (hasArchived) throw new Error('archived is not accepted when creating a document.');
          const title = cleanDocTitle(input?.title);
          if (!hasContent) throw new Error('content is required for a new document.');
          const content = cleanDocContent(input.content);
          let ticketId = null;
          let archivedAt = null;
          if (ticketBind) {
            const tickets = await readTicketStore(room.id);
            const ticket = findTicket(tickets, ticketRaw);
            if (!ticket) {
              throw new Error(`no ticket matches "${ticketRaw}" in #${room.name}. Use room_ticket_list to list them.`);
            }
            ticketId = ticket.id;
            if (!isActiveTicket(ticket)) archivedAt = now;
          }
          if (index.docs.length >= MAX_DOCS_PER_ROOM) {
            throw new Error(`#${room.name} already has ${MAX_DOCS_PER_ROOM} documents (archived documents still count toward the limit). Delete archived documents first.`);
          }
          const duplicate = index.docs.find((doc) => normalize(doc.title) === normalize(title));
          if (duplicate) throw new Error(duplicateError(duplicate));
          const format = cleanDocFormat(input?.format, 'markdown');
          const doc = {
            id: newId('d'),
            roomId: room.id,
            title,
            format,
            summary: cleanDocSummary(input?.summary, content),
            createdAt: now,
            updatedAt: now,
            author,
            updatedBy: author,
            bytes: Buffer.byteLength(content, 'utf8'),
            rev: 1,
            ticketId,
            archivedAt,
          };
          await writeDocContent(room.id, doc, content);
          index.docs.push(doc);
          await writeDocIndex(room.id, index);
          await appendDocEvent(
            room,
            `Document "${doc.title}" added by @${member.handle} (${doc.id}, rev ${doc.rev}, ${formatBytes(doc.bytes)}).`,
            doc,
          );
          return { room, member, doc, updated: false, metadataOnly: false };
        }

        const hasEditableContent = hasTitle || hasContent || hasSummary || hasFormat;
        if (!hasEditableContent && !hasTicket && !hasArchived) {
          throw new Error('nothing to update: pass content, title, summary, format, ticket or archived.');
        }
        if (ticketBind && hasArchived) {
          throw new Error('pass either ticket or archived, not both.');
        }
        const tickets = ticketBind || (hasArchived && existing.ticketId) ? await readTicketStore(room.id) : null;
        if (hasArchived && !ticketUnbind && existing.ticketId) {
          const bound = tickets.tickets.find((ticket) => ticket.id === existing.ticketId);
          const label = bound ? `#${bound.num}` : existing.ticketId;
          const status = bound ? bound.status : 'unknown';
          throw new Error(`manual archive is only for unbound documents; this document follows ticket ${label} (${status}).`);
        }
        let nextTicketId = existing.ticketId ?? null;
        let boundTicket = null;
        if (hasTicket) {
          if (ticketUnbind) {
            nextTicketId = null;
          } else {
            const ticket = findTicket(tickets, ticketRaw);
            if (!ticket) {
              throw new Error(`no ticket matches "${ticketRaw}" in #${room.name}. Use room_ticket_list to list them.`);
            }
            nextTicketId = ticket.id;
            boundTicket = ticket;
          }
        }
        let nextArchivedAt = existing.archivedAt ?? null;
        if (hasTicket) {
          if (ticketUnbind) {
            // Unbinding a ticket-bound document restores it to active; a
            // same-request archived flag then acts on the now-unbound document.
            // On an already unbound document a bare ticket:null/none repeat is a
            // no-op that preserves archivedAt (product D2p), while an explicit
            // archived flag still acts on the document.
            if (existing.ticketId != null) nextArchivedAt = hasArchived && input.archived ? now : null;
            else if (hasArchived) nextArchivedAt = input.archived ? (existing.archivedAt ?? now) : null;
          } else {
            nextArchivedAt = isActiveTicket(boundTicket) ? null : (existing.archivedAt ?? now);
          }
        } else if (hasArchived) {
          nextArchivedAt = input.archived ? (existing.archivedAt ?? now) : null;
        }

        // Metadata-only updates (ticket/archived) do not bump rev and stay
        // silent: doc index only, no doc event, no ticket event, no message.
        if (!hasEditableContent) {
          const ticketChanged = nextTicketId !== (existing.ticketId ?? null);
          const archivedChanged = nextArchivedAt !== (existing.archivedAt ?? null);
          if (!ticketChanged && !archivedChanged) {
            return { room, member, doc: existing, updated: true, metadataOnly: true };
          }
          const doc = {
            ...existing,
            ticketId: nextTicketId,
            archivedAt: nextArchivedAt,
            updatedAt: now,
            updatedBy: author,
          };
          index.docs = index.docs.map((entry) => (entry.id === existing.id ? doc : entry));
          await writeDocIndex(room.id, index);
          return { room, member, doc, updated: true, metadataOnly: true };
        }

        let title = existing.title;
        if (hasTitle) {
          title = cleanDocTitle(input.title);
          if (title !== existing.title) {
            const duplicate = index.docs.find((doc) => doc.id !== existing.id && normalize(doc.title) === normalize(title));
            if (duplicate) throw new Error(duplicateError(duplicate));
          }
        }
        const content = hasContent ? cleanDocContent(input.content) : await readDocContent(room.id, existing);
        const format = cleanDocFormat(input?.format, existing.format);
        const summary = hasSummary || hasContent ? cleanDocSummary(input?.summary, content) : existing.summary;
        const doc = {
          ...existing,
          title,
          format,
          summary,
          updatedAt: now,
          updatedBy: author,
          bytes: Buffer.byteLength(content, 'utf8'),
          rev: existing.rev + 1,
          ticketId: nextTicketId,
          archivedAt: nextArchivedAt,
        };
        await writeDocContent(room.id, doc, content);
        if (format !== existing.format) await removeDocContent(room.id, existing);
        index.docs = index.docs.map((entry) => (entry.id === existing.id ? doc : entry));
        await writeDocIndex(room.id, index);
        await appendDocEvent(
          room,
          `Document "${doc.title}" updated by @${member.handle} (${doc.id}, rev ${doc.rev}, ${formatBytes(doc.bytes)}).`,
          doc,
        );
        return { room, member, doc, updated: true, metadataOnly: false };
      });
      if (result.missing) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      if (result.notMember) return fail(`this session is not a member of #${result.room.name}. Ask the room's lead to add it with room_add.`);
      if (result.missingDoc) return fail(`no document matches "${result.missingDoc}" in #${result.room.name}. Use room_docs to list them.`);
      const doc = result.doc;
      const ticketIndex = await readTicketStore(result.room.id);
      const ticketLabel = docTicketLabel(ticketIndex, doc.ticketId);
      const main = result.metadataOnly
        ? `Updated "${doc.title}" (${doc.id}, metadata only, revision ${doc.rev}) in #${result.room.name}.`
        : `${result.updated ? 'Updated' : 'Stored'} "${doc.title}" (${doc.id}, ${formatBytes(doc.bytes)}, revision ${doc.rev}) in #${result.room.name}.`;
      const lines = [
        main,
        `Ticket: ${ticketLabel ?? 'unbound'}`,
        `Archived: ${doc.archivedAt != null ? new Date(doc.archivedAt).toLocaleString() : 'no'}`,
      ];
      if (doc.archivedAt != null) {
        lines.push("Archived documents still count toward the room's 1000-document limit.");
      }
      lines.push(`Read it with room_doc_read { "room": ${JSON.stringify(result.room.id)}, "doc": ${JSON.stringify(doc.id)} }.`);
      lines.push(`Cite it with room_post { "room": ${JSON.stringify(result.room.id)}, "text": "short note", "docs": [${JSON.stringify(doc.id)}] }; the message stores this revision and size. Do not paste the document into chat.`);
      return ok(lines.join('\n'));
    },
  },
  {
    name: 'room_doc_delete',
    description: 'Delete a document from a room workspace. Its author or the room lead can delete it. Prefer writing a newer revision when the information is still useful.',
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        doc: { type: 'string', description: 'Document id or exact title.' },
      },
      required: ['room', 'doc'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const result = await withStore(async (store) => {
        const room = findRoom(store, input?.room);
        if (!room) return { missing: true };
        const member = memberOf(room, sessionId);
        if (!member) return { notMember: true, room };
        const index = await readDocIndex(room.id);
        const doc = findDoc(index, String(input?.doc ?? '').trim());
        if (!doc) return { missingDoc: String(input?.doc), room };
        const authored = doc.author?.kind === 'agent' && doc.author.handle === member.handle;
        if (!authored && !isLead(room, sessionId)) {
          return { denied: true, room, doc };
        }
        await removeDocContent(room.id, doc);
        index.docs = index.docs.filter((entry) => entry.id !== doc.id);
        await writeDocIndex(room.id, index);
        await appendDocEvent(
          room,
          `Document "${doc.title}" removed by @${member.handle} (${doc.id}, last rev ${doc.rev}, ${formatBytes(doc.bytes)}).`,
          doc,
        );
        return { room, member, doc };
      });
      if (result.missing) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      if (result.notMember) return fail(`this session is not a member of #${result.room.name}. Ask the room's lead to add it with room_add.`);
      if (result.missingDoc) return fail(`no document matches "${result.missingDoc}" in #${result.room.name}. Use room_docs to list them.`);
      if (result.denied) return fail(`only the document's author or the room lead can delete "${result.doc.title}".`);
      return ok(`Deleted "${result.doc.title}" (${result.doc.id}) from #${result.room.name}.`);
    },
  },
  {
    name: 'room_ticket_list',
    description: 'List tickets in a room, with status, priority, assignee and update time. Use it to find work assigned to you or to see what is still open. Tickets are short structured tasks; long documents belong in the room workspace. ' + QUOTA_TOOL_GUIDANCE,
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        status: { type: 'string', enum: ['active', 'all', 'open', 'doing', 'blocked', 'done', 'cancelled'], description: 'Filter by status. Default active (not done or cancelled).' },
        assignee: { type: 'string', description: 'Optional member handle, session id, "me", or "user" for tickets assigned to the human.' },
      },
      required: ['room'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const store = await readStore();
      const room = findRoom(store, input?.room);
      if (!room) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      const member = memberOf(room, sessionId);
      if (!member) return fail(`this session is not a member of #${room.name}. Ask the room's lead to add it with room_add.`);
      const index = await readTicketStore(room.id);
      const statusFilter = String(input?.status ?? 'active').trim().toLowerCase();
      let tickets = index.tickets.slice();
      if (statusFilter === 'active') tickets = tickets.filter(isActiveTicket);
      else if (statusFilter !== 'all') {
        if (!TICKET_STATUSES.includes(statusFilter)) {
          return fail(`status must be one of: active, all, ${TICKET_STATUSES.join(', ')}.`);
        }
        tickets = tickets.filter((ticket) => ticket.status === statusFilter);
      }
      if (input?.assignee !== undefined) {
        const raw = String(input.assignee).trim();
        const alias = raw.replace(/^@/, '').toLowerCase();
        if (alias === 'user' || alias === 'you' || alias === 'human') {
          tickets = tickets.filter((ticket) => isUserAssignee(ticket.assignee));
        } else {
          const target = /^me$/i.test(raw) ? member : findMemberRef(room, raw);
          if (!target) {
            return fail(`assignee "${raw}" is not a member of #${room.name}. Use "me" for your own tickets or "user" for the human. Members: ${room.members.map((entry) => `@${entry.handle}`).join(', ') || 'none'}.`);
          }
          tickets = tickets.filter((ticket) => ticket.assignee?.handle === target.handle);
        }
      }
      tickets.sort(compareTickets);
      if (!tickets.length) {
        const empty = `${roomLine(room, member)}\nNo matching tickets. Create one with room_ticket_create { "room": ${JSON.stringify(room.id)}, "title": "..." }.`;
        return ok(await appendQuota(empty, room));
      }
      const lines = tickets.map((ticket) => {
        const last = ticket.events[ticket.events.length - 1];
        const note = last ? ` — ${last.by?.handle ? `@${last.by.handle}: ` : ''}${last.text}` : '';
        return `- ${ticketLine(ticket)}${note}`;
      });
      const text = `${roomLine(room, member)}\n${tickets.length} ticket${tickets.length === 1 ? '' : 's'}:\n${lines.join('\n')}\n\nRead one with room_ticket_read { "room": ${JSON.stringify(room.id)}, "ticket": "<id or #num>" }.`;
      return ok(await appendQuota(text, room));
    },
  },
  {
    name: 'room_ticket_read',
    description: 'Read one ticket and its full history: status, priority, assignee, description and every change. 8,000 characters are returned per call; long descriptions are clipped. ' + QUOTA_TOOL_GUIDANCE,
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        ticket: { type: 'string', description: 'Ticket id (t_...), #number, number, or exact title.' },
      },
      required: ['room', 'ticket'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const store = await readStore();
      const room = findRoom(store, input?.room);
      if (!room) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      const member = memberOf(room, sessionId);
      if (!member) return fail(`this session is not a member of #${room.name}. Ask the room's lead to add it with room_add.`);
      const index = await readTicketStore(room.id);
      const ticket = findTicket(index, String(input?.ticket ?? '').trim());
      if (!ticket) return fail(`no ticket matches "${input?.ticket}" in #${room.name}. Use room_ticket_list to list them.`);
      const creator = ticket.createdBy?.kind === 'user' ? 'the user' : `@${ticket.createdBy?.handle ?? 'agent'}`;
      const description = ticket.description
        ? (ticket.description.length > 6_000 ? `${ticket.description.slice(0, 6_000)}\n… description clipped; ask the author to put a long spec in room_doc_write.` : ticket.description)
        : '(no description)';
      const history = ticket.events.slice(-50).map((event) => {
        const who = event.by?.kind === 'user' ? 'the user' : `@${event.by?.handle ?? 'agent'}`;
        return `- ${new Date(event.ts).toLocaleString()} ${who}: ${event.text}`;
      }).join('\n');
      const more = ticket.events.length > 50 ? `\n(Showing the last 50 of ${ticket.events.length} events.)` : '';
      const docsIndex = await readDocIndex(room.id);
      const boundDocs = docsIndex.docs
        .filter((doc) => doc.ticketId === ticket.id)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const boundBlock = boundDocs.length
        ? [
          `Bound documents (${boundDocs.length}):`,
          ...boundDocs.map((doc) => {
            const state = doc.archivedAt != null
              ? `archived ${new Date(doc.archivedAt).toLocaleString()} , updated ${new Date(doc.updatedAt).toLocaleString()}`
              : `active, updated ${new Date(doc.updatedAt).toLocaleString()}`;
            return `- "${doc.title}" (${doc.id}, rev ${doc.rev}, ${formatBytes(doc.bytes)}, ${state})`;
          }),
        ].join('\n')
        : 'Bound documents: none';
      const text = `${roomLine(room, member)}\n#${ticket.num} "${ticket.title}" (${ticket.id})\nStatus: ${TICKET_STATUS_LABEL[ticket.status] ?? ticket.status}; priority: ${ticket.priority}; assignee: ${ticketAssigneeLabel(ticket.assignee)}; created by ${creator} ${new Date(ticket.createdAt).toLocaleString()}; updated ${new Date(ticket.updatedAt).toLocaleString()}.\n${ticketDueReadLine(ticket)}\n\nDescription:\n${description}\n\n${boundBlock}\n\nHistory:\n${history}${more}`;
      const clipped = text.length > MAX_TICKET_READ ? `${text.slice(0, MAX_TICKET_READ)}\n… ticket clipped at ${MAX_TICKET_READ} characters.` : text;
      return ok(await appendQuota(clipped, room));
    },
  },
  {
    name: 'room_ticket_create',
    description: 'Create a short task in a room with optional assignee, priority and description. In default off mode, assignment writes a silent room record without systemWake, queue or host wake; the receipt gives the same-room target handle -> sessionId for session.send only when action is needed. Legacy mode uses the old wake receipt. "user" assigns the human. ' + QUOTA_TOOL_GUIDANCE,
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        title: { type: 'string', description: 'Short ticket title, 1-160 characters.' },
        description: { type: 'string', description: 'Optional Markdown description, up to 20,000 characters.' },
        assignee: { type: 'string', description: 'Member handle, session id, "me", or "user" for the human. Omit for an unassigned ticket.' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'], description: 'Default normal.' },
        due: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Optional due time. Use an ISO-8601 timestamp with timezone offset (e.g. 2026-12-27T18:00:00+08:00) or local "YYYY-MM-DD HH:00" in the host timezone. Omit, null, "none" or "" for no due time.',
        },
      },
      required: ['room', 'title'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const result = await withStore(async (store) => {
        const room = findRoom(store, input?.room);
        if (!room) return { missing: true };
        const member = memberOf(room, sessionId);
        if (!member) return { notMember: true, room };
        const ticket = await createTicketFor(room, member, input);
        return { room, member, ticket };
      });
      if (result.missing) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      if (result.notMember) return fail(`this session is not a member of #${result.room.name}. Ask the room's lead to add it with room_add.`);
      const { room, ticket } = result;
      const target = ticketTargetMember(room, ticket.assignee);
      const transientSessionIds = [];
      const targetLine = target && target.sessionId !== sessionId
        ? `${target.handle} -> ${transientSessionMarker(target.sessionId, transientSessionIds)}`
        : null;
      const wake = WAKE_AGENT_MODE === 'off'
        ? `\n已写入 #${room.name}（不触发房间唤醒——宿主额度留给用户，agent 协作请走私聊）。${targetLine ? privateWakeGuidance([targetLine]) : ''}`
        : target && target.sessionId !== sessionId ? ` 已请求唤醒 ${target.handle}（以房间回执为准）。` : '';
      const text = `Created ${ticketLine(ticket)} in #${room.name}.${wake}\nRead it with room_ticket_read { "room": ${JSON.stringify(room.id)}, "ticket": ${JSON.stringify(ticket.id)} }.\nUpdate status, priority, assignee or add a note with room_ticket_update.`;
      return ok(await appendQuota(text, room), transientSessionIds);
    },
  },
  {
    name: 'room_ticket_update',
    description: 'Update a ticket: status, priority, assignee, title, description or history note. In default off mode assignment/blocked/done records are silent: no systemWake, queue, force spend or host wake. The action receipt includes related same-room targets for session.send where action is needed. Legacy mode uses old wake receipts. ' + QUOTA_TOOL_GUIDANCE,
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        ticket: { type: 'string', description: 'Ticket id (t_...), #number, number, or exact title.' },
        status: { type: 'string', enum: ['open', 'doing', 'blocked', 'done', 'cancelled'], description: 'New status.' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'], description: 'New priority.' },
        assignee: { type: 'string', description: 'Member handle, session id, "me", "user" for the human, or "none" to unassign.' },
        title: { type: 'string', description: 'New title.' },
        description: { type: 'string', description: 'New description.' },
        comment: { type: 'string', description: 'A note for the history, up to 2,000 characters.' },
        due: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          description: 'New due time: ISO-8601 with timezone offset, local "YYYY-MM-DD HH:00", "none", "" or null to clear. Omit to keep the current due time.',
        },
      },
      required: ['room', 'ticket'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const result = await withStore(async (store) => {
        const room = findRoom(store, input?.room);
        if (!room) return { missing: true };
        const member = memberOf(room, sessionId);
        if (!member) return { notMember: true, room };
        const update = await updateTicketFor(room, member, String(input?.ticket ?? '').trim(), input);
        return { room, member, update };
      });
      if (result.missing) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      if (result.notMember) return fail(`this session is not a member of #${result.room.name}. Ask the room's lead to add it with room_add.`);
      if (result.update.missing) return fail(`no ticket matches "${input?.ticket}" in #${result.room.name}. Use room_ticket_list to list them.`);
      if (result.update.unchanged) {
        return ok(await appendQuota(`No change: ${ticketLine(result.update.ticket)}`, result.room));
      }
      const { ticket, targets = [] } = result.update;
      const transientSessionIds = [];
      const mapped = memberSessionLines(result.room, targets, sessionId, transientSessionIds);
      const wake = WAKE_AGENT_MODE === 'off'
        ? `\n已写入 #${result.room.name}（不触发房间唤醒——宿主额度留给用户，agent 协作请走私聊）。${privateWakeGuidance(mapped)}`
        : mapped.length ? ` 已请求唤醒 ${mapped.map((line) => line.split(' -> ')[0]).join(', ')}（以房间回执为准）。` : '';
      const text = `Updated ${ticketLine(ticket)} in #${result.room.name}.${wake}\nRead the full history with room_ticket_read { "room": ${JSON.stringify(result.room.id)}, "ticket": ${JSON.stringify(ticket.id)} }.`;
      return ok(await appendQuota(text, result.room), WAKE_AGENT_MODE === 'off' ? transientSessionIds : []);
    },
  },
  {
    name: 'room_quota',
    description: ROOM_QUOTA_DESCRIPTION,
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: '可选，房间名或 id；省略返回你所属全部房间的摘要' },
      },
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const store = await readStore();
      const state = await readWakeState();
      const now = Date.now();
      const snapshot = normalizeQuotaSnapshot(state, now);
      const mine = store.rooms.filter((room) => memberOf(room, sessionId));
      const requested = String(input?.room ?? '').trim();
      if (requested) {
        const needle = normalize(requested);
        const room = mine.find((entry) => (
          entry.id === requested
          || normalize(entry.name) === needle
          || slugify(entry.name) === needle
        ));
        if (!room) return fail('no matching room among your rooms. Use room_list to see your rooms.');
        const entry = buildRoomEntry(state, snapshot, room.id, now);
        const view = computeQuotaView(snapshot, [entry], entry);
        let text = formatQuotaBlock(view);
        if (view.guidance.level !== 'normal') text += `\n${hardBoundaryGuidance(snapshot, view)}`;
        return ok(clipQuotaOutput(text));
      }
      if (!mine.length) {
        const view = computeQuotaView(snapshot, [], null);
        let text = formatQuotaBlock(view);
        if (view.guidance.level !== 'normal') text += `\n${hardBoundaryGuidance(snapshot, view)}`;
        return ok(clipQuotaOutput(text));
      }
      const entries = mine.map((room) => ({
        room,
        entry: buildRoomEntry(state, snapshot, room.id, now),
      }));
      if (entries.length === 1) {
        const { entry } = entries[0];
        const view = computeQuotaView(snapshot, [entry], entry);
        let text = formatQuotaBlock(view);
        if (view.guidance.level !== 'normal') text += `\n${hardBoundaryGuidance(snapshot, view)}`;
        return ok(clipQuotaOutput(text));
      }
      const aggregate = computeQuotaView(snapshot, entries.map(({ entry }) => entry), null);
      const roomParts = entries.map(({ room, entry }) => (
        formatPoolPart(room.name, entry.agent, snapshot.warnPercent)
      ));
      let text = formatQuotaBlock(aggregate, { roomParts });
      if (aggregate.guidance.level !== 'normal') text += `\n${hardBoundaryGuidance(snapshot, aggregate)}`;
      return ok(clipQuotaOutput(text));
    },
  },
  {
    name: 'room_approval_request',
    description: 'Ask the user to approve a decision or answer a question. The request appears in the user\'s approval inbox in the panel and, when the room is shared, on the Hub. Only the human can approve, deny or answer it; this tool cannot decide. The user is woken once when they decide. Do not put secrets, passwords or tokens in the title or body. Use expiresInMinutes (10-10080) to override the default 24h approval / 72h inquiry / 72h inquiry-group expiry. For several related questions use kind "inquiry-group" with questions[]: it creates one pending card and takes one atomic submission (each question state is value, na, or skipped; required questions cannot be skipped) instead of N separate approvals or a question list stuffed into body.',
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        kind: { type: 'string', enum: ['approval', 'inquiry', 'inquiry-group'], description: 'approval: approve or deny; inquiry: choose an option or answer in free text; inquiry-group: 1-12 structured questions answered in one atomic submission.' },
        title: { type: 'string', description: 'Short request title, 1-200 characters. Do not include secrets.' },
        body: { type: 'string', description: 'Optional Markdown body, up to 4,000 characters. Explain what is being decided. Never include secrets, passwords or tokens.' },
        options: { type: 'array', description: 'For an inquiry: up to 6 answer choices, each { "value": "...", "label": "..." }. Ignored for an approval. Not allowed for inquiry-group.', items: { type: 'object' } },
        questions: { type: 'array', description: 'For kind "inquiry-group": 1-12 questions, each { "id": "...", "prompt": "...", "kind": "choice" | "text" | "boolean", "required": true|false, "allowNA": true|false, "options": [{ "value": "...", "label": "..." }] }. id must be a stable unique key (letters, digits, _ . -, up to 64 chars); options is required for choice (1-6 entries) and must be omitted for text and boolean. Only for inquiry-group.', items: { type: 'object' } },
        expiresInMinutes: { type: 'number', description: 'Optional expiry, 10-10080 minutes. Defaults to 24h for an approval and 72h for an inquiry or inquiry-group.' },
      },
      required: ['room', 'kind', 'title'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const result = await withStore(async (store) => {
        const room = findRoom(store, input?.room);
        if (!room) return { missing: true };
        const member = memberOf(room, sessionId);
        if (!member) return { notMember: true, room };
        const approval = await createApprovalFor(room, member, input);
        return { room, member, approval };
      });
      if (result.missing) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      if (result.notMember) return fail(`this session is not a member of #${result.room.name}. Ask the room's lead to add it with room_add.`);
      const { room, approval } = result;
      const summary = {
        id: approval.id,
        status: approval.status,
        expiresAt: approval.expiresAt,
        version: approval.version,
        ...(approval.questions ? { questionCount: approval.questions.length } : {}),
      };
      return ok(`Requested ${approval.kind} "${approval.title}" in #${room.name}.\nResult: ${JSON.stringify(summary)}\nThe user sees it in the approval inbox and will be woken when they decide. Read it with room_approval_read { "room": ${JSON.stringify(room.id)}, "approval": ${JSON.stringify(approval.id)} }; cancel it with room_approval_cancel if it is no longer needed.`);
    },
  },
  {
    name: 'room_approval_list',
    description: 'List approval requests in a room with kind, status, title and expiry. Use it to check whether the user decided, or what is still pending.',
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        status: { type: 'string', enum: ['pending', 'all', 'approved', 'denied', 'answered', 'expired', 'cancelled'], description: 'Filter by status. Default pending.' },
      },
      required: ['room'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const store = await readStore();
      const room = findRoom(store, input?.room);
      if (!room) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      const member = memberOf(room, sessionId);
      if (!member) return fail(`this session is not a member of #${room.name}. Ask the room's lead to add it with room_add.`);
      const status = String(input?.status ?? 'pending').trim().toLowerCase();
      if (status !== 'all' && !APPROVAL_STATUSES.includes(status)) {
        return fail(`status must be one of: pending, all, ${APPROVAL_STATUSES.join(', ')}.`);
      }
      const approvalStore = await readApprovalStore(room.id);
      const approvals = approvalStore.approvals
        .filter((approval) => status === 'all' || approval.status === status)
        .sort(compareApprovals);
      if (!approvals.length) {
        return ok(`${roomLine(room, member)}\nNo matching approval requests. Create one with room_approval_request { "room": ${JSON.stringify(room.id)}, "kind": "approval", "title": "..." }.`);
      }
      const lines = approvals.map((approval) => {
        const requester = approval.requestedBy?.kind === 'user' ? 'the user' : `@${approval.requestedBy?.handle ?? 'agent'}`;
        return `- ${approval.id} — ${approval.kind}, ${approval.status}, "${approval.title}", requested by ${requester}, expires ${new Date(approval.expiresAt).toLocaleString()}${approval.decision ? `, decided ${new Date(approval.decision.at).toLocaleString()}` : ''}`;
      });
      return ok(`${roomLine(room, member)}\n${approvals.length} request${approvals.length === 1 ? '' : 's'}:\n${lines.join('\n')}\n\nRead one with room_approval_read { "room": ${JSON.stringify(room.id)}, "approval": "<id>" }.`);
    },
  },
  {
    name: 'room_approval_read',
    description: 'Read one approval or inquiry with its body, options, decision and audit events.',
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        approval: { type: 'string', description: 'Approval id (a_...).' },
      },
      required: ['room', 'approval'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const store = await readStore();
      const room = findRoom(store, input?.room);
      if (!room) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      const member = memberOf(room, sessionId);
      if (!member) return fail(`this session is not a member of #${room.name}. Ask the room's lead to add it with room_add.`);
      const approvalStore = await readApprovalStore(room.id);
      const approval = findApproval(approvalStore, String(input?.approval ?? '').trim());
      if (!approval) return fail(`no approval matches "${input?.approval}" in #${room.name}. Use room_approval_list to list them.`);
      const requester = `@${approval.requestedBy?.handle ?? 'agent'}`;
      const options = approval.options.length
        ? approval.options.map((option) => `${option.value} (${option.label})`).join(', ')
        : '(free text)';
      const questions = Array.isArray(approval.questions) && approval.questions.length
        ? `\n\nQuestions:\n${approval.questions.map((question, index) => {
          const flags = [question.kind, question.required ? 'required' : 'optional', question.allowNA ? 'N/A allowed' : 'N/A not allowed'].join(', ');
          const choices = question.options?.length
            ? ` — options: ${question.options.map((option) => `${option.value} (${option.label})`).join(', ')}`
            : '';
          return `${index + 1}. [${question.id}] ${flags}: ${question.prompt}${choices}`;
        }).join('\n')}`
        : '';
      const answerText = (answers) => (Array.isArray(answers) ? answers : []).map((answer) => {
        if (answer.state !== 'value') return `${answer.questionId}=${answer.state}`;
        return `${answer.questionId}=${typeof answer.value === 'boolean' ? (answer.value ? 'true' : 'false') : String(answer.value)}`;
      }).join('; ');
      const decision = approval.decision
        ? `\nDecision: ${approval.decision.value}${approval.decision.message ? ` — ${approval.decision.message}` : ''} by ${approval.decision.by.kind === 'remote-admin' ? 'remote admin' : 'the user'} via ${approval.decision.source} at ${new Date(approval.decision.at).toLocaleString()} (decisionId ${approval.decision.decisionId}${approval.decision.expectedVersion !== undefined ? `, expectedVersion ${approval.decision.expectedVersion}` : ''}).`
          + (Array.isArray(approval.decision.answers) ? `\nAnswers: ${answerText(approval.decision.answers)}` : '')
        : '';
      const history = approval.events.slice(-50).map((event) => (
        `- ${new Date(event.ts).toLocaleString()} ${event.by}${event.kind ? ` (${event.kind})` : ''}: ${event.text ?? ''}`
      )).join('\n');
      const text = `${roomLine(room, member)}\n${approval.id} — ${approval.kind}, ${approval.status}, "${approval.title}"\nRequested by ${requester} ${new Date(approval.createdAt).toLocaleString()}; expires ${new Date(approval.expiresAt).toLocaleString()}; version ${approval.version}.\n\nBody:\n${approval.body || '(no body)'}${questions}\n\nOptions: ${options}${decision}\n\nHistory:\n${history}`;
      return ok(redactSessionIdText(text.length > 8_000 ? `${text.slice(0, 8_000)}\n… clipped at 8,000 characters.` : text));
    },
  },
  {
    name: 'room_approval_cancel',
    description: 'Cancel a pending approval or inquiry that this session requested. You cannot cancel a request somebody else made, and you cannot decide it.',
    input: {
      type: 'object',
      properties: {
        room: { type: 'string', description: 'Room name or id.' },
        approval: { type: 'string', description: 'Approval id (a_...).' },
        reason: { type: 'string', description: 'Optional reason, up to 2,000 characters.' },
      },
      required: ['room', 'approval'],
      additionalProperties: false,
    },
    async execute(input, context) {
      const sessionId = context?.sessionID;
      if (!sessionId) return fail('no session context was provided.');
      const result = await withStore(async (store) => {
        const room = findRoom(store, input?.room);
        if (!room) return { missing: true };
        const member = memberOf(room, sessionId);
        if (!member) return { notMember: true, room };
        const cancel = await cancelApprovalFor(room, member, String(input?.approval ?? '').trim(), input?.reason);
        return { room, member, cancel };
      });
      if (result.missing) return fail(`no room matches "${input?.room}". Use room_list to see your rooms.`);
      if (result.notMember) return fail(`this session is not a member of #${result.room.name}. Ask the room's lead to add it with room_add.`);
      const { room, cancel } = result;
      if (cancel.missing) return fail(`no approval matches "${input?.approval}" in #${room.name}. Use room_approval_list to list them.`);
      if (cancel.denied) return fail(`only the requester can cancel ${cancel.approval.id}.`);
      if (cancel.settled) return fail(`${cancel.approval.id} is already ${cancel.approval.status}; it cannot be cancelled.`);
      if (cancel.expired) return ok(`${cancel.approval.id} expired before it was decided. The room has an expiry event; nobody was woken.`);
      if (cancel.duplicate) return ok(`${cancel.approval.id} was already cancelled (version ${cancel.approval.version}).`);
      return ok(`Cancelled ${cancel.approval.id} "${cancel.approval.title}" in #${room.name}. Result: ${JSON.stringify({ id: cancel.approval.id, status: cancel.approval.status, version: cancel.approval.version })} The user is not woken.`);
    },
  },
];

// 0.4.2 H1/H2 (#56/#57): shared execute wrapper. Order matters:
//   1. H1 guard, before tool.execute (so it never writes room data):
//      setup incomplete -> AR_TOOL_UNAVAILABLE
//      install incomplete -> AR_PLUGIN_LOAD_FAILED
//   2. H2 warning is evaluated only for successful ok() results and appended
//      as one line after a blank line; fail() results and H1 errors never
//      receive it (H1 wins over H2).
//   3. A thrown service-unavailable error maps to AR_SERVICE_UNAVAILABLE; any
//      other thrown error keeps the existing `Agent Rooms: <message>` shape.
function wrapTool(tool) {
  return {
    name: tool.name,
    description: tool.description,
    options: { codemode: false },
    input: tool.input,
    async execute(input, context) {
      try {
        if (!pluginReady) return h1Error('AR_TOOL_UNAVAILABLE');
        if (!(await installationComplete())) return h1Error('AR_PLUGIN_LOAD_FAILED');
        const result = await tool.execute(input ?? {}, context ?? {});
        try {
          await writePluginStatus(false);
        } catch {
          // Telemetry is best-effort and must not affect the tool result.
        }
        if (result && typeof result === 'object' && okResults.has(result)) {
          const warning = await pluginStaleLine();
          if (warning) return { content: `${result.content}\n\n${warning}` };
        }
        return result;
      } catch (error) {
        if (error && typeof error === 'object' && SERVICE_UNAVAILABLE_CODES.has(error.code)) {
          return h1Error('AR_SERVICE_UNAVAILABLE');
        }
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export default {
  id: 'agent-rooms',
  setup: async (ctx) => {
    // The host runs this callback whenever it materializes the tool registry
    // (0.4.2: on the next State.get, after setup's await has already
    // resolved). Every run is the real registration result, so readiness and
    // telemetry are updated here rather than inferred from setup timing.
    const registerTools = (registry) => {
      let registered = 0;
      for (const tool of tools) {
        // Keep registering the remaining tools after one failure, but the
        // plugin stays unready: every wrapper then answers
        // AR_TOOL_UNAVAILABLE instead of running half-initialized.
        try {
          registry.add(wrapTool(tool));
          registered += 1;
        } catch (error) {
          console.warn(`Agent Rooms plugin: could not register ${tool.name}:`, error instanceof Error ? error.message : String(error));
        }
      }
      registrationAttempted = true;
      pluginReady = registered === tools.length;
      publishPluginStatus().catch(() => {});
    };

    try {
      await ctx.tool.transform(registerTools);
    } catch (error) {
      registrationAttempted = true;
      pluginReady = false;
      console.warn('Agent Rooms plugin: tool registration did not complete; room_* tools will report AR_TOOL_UNAVAILABLE:', error instanceof Error ? error.message : String(error));
    }

    // 0.4.2 records the transform callback and only runs it on the next
    // State.get, so the await above can settle before a single tool was
    // registered (registered = 0) while the callback later succeeds. Force
    // one read of the registry to run the callback now and decide readiness
    // from the real result. Hosts without tool.list still converge: the
    // callback publishes the result when it eventually runs.
    if (!registrationAttempted && typeof ctx.tool.list === 'function') {
      try {
        await ctx.tool.list();
      } catch (error) {
        console.warn('Agent Rooms plugin: could not flush tool registration; waiting for the host to run it:', error instanceof Error ? error.message : String(error));
      }
    }

    await publishPluginStatus();
  },
};
