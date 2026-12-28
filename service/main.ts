// Agent Rooms - local service.
//
// Owns the room store on disk, serves the rail panel, and turns new room
// messages into short prompts to the mentioned sessions. The OpenCode plugin
// writes the same files, so the store works even while this process restarts.

import http from 'node:http';
import { spawn } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';

import { createServiceHost, type JsonValue } from '@openchamber/sdk';
import { withMessageFileLock as lockMessageFile } from '../shared/message-file-lock.js';
import { atomicWriteFile, ORPHAN_TEMP_STALE_MS, sweepOrphanedWriteTemps } from '../shared/atomic-write.js';
import {
  PLUGIN_STATUS_RELATIVE_PATH,
  PLUGIN_STATUS_SCHEMA,
  SEMVER_RE,
  buildSystemStatus,
  type SystemStatus,
  type SysLoadCheckStatus,
} from '../shared/system-status.ts';
import {
  assertNoSessionIdText as assertSessionText,
  containsSessionIdText,
  externalSessionPayload,
  redactSessionIdText,
} from '../shared/session-id-text.js';

import {
  APPROVAL_ID_RE,
  INQUIRY_ANSWER_STATES,
  INQUIRY_GROUP_KIND,
  INQUIRY_QUESTION_ID_RE,
  INQUIRY_QUESTION_KINDS,
  MAX_APPROVAL_BODY,
  MAX_APPROVAL_EVENTS,
  MAX_APPROVAL_MESSAGE,
  MAX_APPROVAL_OPTION_LABEL,
  MAX_APPROVAL_OPTION_VALUE,
  MAX_APPROVAL_OPTIONS,
  MAX_APPROVAL_TITLE,
  MAX_INQUIRY_ANSWER_TEXT,
  MAX_INQUIRY_QUESTION_ID,
  MAX_INQUIRY_QUESTION_OPTIONS,
  MAX_INQUIRY_QUESTION_PROMPT,
  MAX_INQUIRY_QUESTIONS,
  collectInquiryAnswerErrors,
  normalizeInquiryAnswers,
  type InquiryAnswer,
  type InquiryAnswerState,
  type InquiryFieldError,
  type InquiryQuestion,
  type InquiryQuestionKind,
} from '../shared/approval-protocol.ts';
import { startRemote } from './remote.ts';
import { createServiceLogger, safeErrorFields, safeFailureReason } from './redacted-log.ts';
import { attachmentStore, AttachmentError, type AttachmentRef } from './attachments.ts';
import { DocExportError, saveDocExport } from './doc-export.ts';
import { assertHubSupportsInquiryGroup, HubCapabilityError } from './hub-capabilities.ts';
import { findLatestStatusLine } from '../panel/status.ts';
import { sanitizeLeaderStatusLabel, sanitizeLeaderStatusText } from '../shared/leader-status.ts';
import { isTicketDueAt, type LeaderStatusView, type RoomQuotaQueueReason, type RoomQuotaSummary } from '../shared/remote-protocol.ts';
import {
  HubAdminError,
  hubAdminApprovalDetail,
  hubAdminApprovals,
  hubAdminCommand,
  hubAdminConnect,
  hubAdminCreateCommand,
  hubAdminDecide,
  hubAdminDisconnect,
  hubAdminDocDetail,
  hubAdminNodes,
  hubAdminPurge,
  hubAdminRevoke,
  hubAdminRoomApprovals,
  hubAdminRoomDetail,
  hubAdminRooms,
  hubAdminStatus,
  hubAdminTest,
  type HubAdminInput,
} from './hub-admin.ts';

const VERSION = 1;
const SERVICE_VERSION = '0.5.5';
const DATA_DIR = process.env.OPENCHAMBER_AGENT_ROOMS_DIR?.trim()
  || path.join(os.homedir(), '.openchamber-agent-rooms');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
const MESSAGES_DIR = path.join(DATA_DIR, 'messages');
const WORKSPACE_DIR = path.join(DATA_DIR, 'workspace');
const WAKE_FILE = path.join(DATA_DIR, 'wake-state.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const LOCK_DIR = path.join(DATA_DIR, 'rooms.lock');
const serviceLog = createServiceLogger({ dataDir: DATA_DIR });
// Attachment bytes and their index live under <dataDir>/attachments/<roomId>.
// Every call is disk IO, so it stays outside withStore (see postAsUser).
const files = attachmentStore(DATA_DIR);

// 0.4.2 H1/H2 (#56/#57). The service runs from <extension root>/service/main.js
// and the installed package.json sits one level up. It reads the install
// metadata, and merges a tiny `service` block into the plugin's runtime
// telemetry file once at startup (plan A1, best-effort). It never writes
// <extension root>/package.json or any existing store/wake-state file.
const EXTENSION_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION_PACKAGE_FILE = path.join(EXTENSION_ROOT, 'package.json');
const PLUGIN_ENTRY_FILE = path.join(EXTENSION_ROOT, 'plugin', 'index.js');
const PLUGIN_STATUS_FILE = path.join(DATA_DIR, PLUGIN_STATUS_RELATIVE_PATH);
const SERVICE_STARTED_AT = Date.now();
const PLUGIN_LOAD_CHECK_TIMEOUT_MS = 5_000;
// Throwaway self-check dirs use this prefix. At startup, dirs with this prefix
// whose mtime is older than 1h (leftovers from a killed service) are swept;
// fresh dirs (an active self-check) and anything without the prefix are kept.
const LOAD_CHECK_TEMP_PREFIX = 'agent-rooms-loadcheck-';
const LOAD_CHECK_STALE_MS = 60 * 60 * 1_000;
// `node --input-type=module -e`: import the installed plugin entry only (no
// setup), check the default export exposes setup, then exit. Isolated env,
// HOME/APPDATA/XDG/TEMP and data dirs all point at a throwaway temp directory.
const PLUGIN_LOAD_CHECK_SCRIPT = [
  "const { pathToFileURL } = await import('node:url');",
  "const entry = process.env.OPENCHAMBER_AGENT_ROOMS_LOAD_CHECK_ENTRY;",
  'const mod = await import(pathToFileURL(entry).href);',
  'const plugin = mod?.default;',
  "if (!plugin || typeof plugin.setup !== 'function') process.exit(3);",
].join(' ');

type PluginLoadCheck = { status: SysLoadCheckStatus; code: 'AR_PLUGIN_LOAD_FAILED' | null };
let loadCheck: PluginLoadCheck = { status: 'pending', code: null };
let loadCheckRun: Promise<void> | null = null;

// OpenChamber keeps one brief per lead (负责人) in <app data>/leads/<session>.md.
// The host gives a service its own folder under that same data dir, so the app
// data dir is two levels up. The override exists for unusual installs.
const SERVICE_DATA_DIR = process.env.OPENCHAMBER_SERVICE_DATA_DIR?.trim();
const LEADS_DIR_OVERRIDE = process.env.OPENCHAMBER_AGENT_ROOMS_LEADS_DIR?.trim();
const LEAD_ID_RE = /^ses_[A-Za-z0-9]+$/;
const LEAD_CACHE_MS = 5_000;
// S1-B: panel Add-agent candidates need a human-readable label for leads that
// live in OpenChamber Chats and therefore never show up in host project
// sessions. Labels are derived best-effort from the same leads directory and
// cached with the snapshot; no host DB or extra files are read.
const LEAD_LABEL_MAX_PREFIX = 16;
const LEAD_GENERIC_TITLES = new Set([
  '方向',
  '目标',
  '角色与边界',
  '当前目标与组织',
  '当前目标',
  '当前任务',
  '当前状态',
  '当前目标与状态',
  '当前目标与现状',
  '目标与当前状态',
  '目标与方向',
  '目标与定位',
  '目标与边界',
  '角色与定位',
  '角色与职责',
  '身份与定位',
  '职责',
  '职责与边界',
  '角色',
  '定位',
  '边界',
  '简报',
  '工作简报',
]);

function cleanLeadTitle(raw: string): string {
  let text = raw.replace(/^\uFEFF/, '').trim().replace(/^#+\s*/, '').trim();
  for (let pass = 0; pass < 4; pass += 1) {
    const before = text;
    text = text.replace(/[（(][^（）()]*[）)]/g, ' ');
    text = text.replace(/(?:^|[\s·•\-—–])*(?:工作简报|简报|brief)$/i, '');
    text = text.replace(/[\s·•\-—–]+$/g, '').trim();
    if (text === before) break;
  }
  return text;
}

function deriveLeadLabel(raw: string): string {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return '';
  const title = cleanLeadTitle(lines[0]!);
  if (title && !LEAD_GENERIC_TITLES.has(title.replace(/\s+/g, ''))) return title;
  // Generic or empty heading: fall back to the first body line written as
  // "Name：..." (e.g. 海梦：... / 产品项目管理（PMO）：...). Headings, list
  // bullets and quotes are not name lines.
  for (const line of lines.slice(1)) {
    if (/^#{1,6}\s/.test(line) || /^(?:[-*+>|]|\d+[.)、]\s)/.test(line)) continue;
    const match = line.match(/^([^：:]{1,16})[：:]/);
    const prefix = match?.[1]?.trim() ?? '';
    if (!prefix || LEAD_GENERIC_TITLES.has(prefix.replace(/\s+/g, ''))) continue;
    return prefix.slice(0, LEAD_LABEL_MAX_PREFIX * 4);
  }
  return '';
}

async function readLeadLabel(dir: string, id: string): Promise<string> {
  for (const suffix of ['.md', '.entry.md']) {
    let raw: string;
    try {
      raw = await fs.readFile(path.join(dir, `${id}${suffix}`), 'utf8');
    } catch {
      continue;
    }
    if (!raw.trim()) continue;
    return deriveLeadLabel(raw);
  }
  return '';
}

// 0.4.0 reserves the host prompt channel for user-triggered work. Agent wakes
// are disabled by default; `legacy` preserves the 0.3.x behavior as an escape
// hatch. Agent and room limits remain configurable for that legacy mode.
const WAKE_AGENT_DEFAULT = 0;
const WAKE_AGENT_LEGACY_DEFAULT = 100;
const WAKE_AGENT_MIN = 0;
const WAKE_AGENT_MAX = 1_000;
const WAKE_ROOM_DEFAULT = 0;
const WAKE_ROOM_LEGACY_DEFAULT = 40;
const WAKE_ROOM_MIN = 0;
const WAKE_ROOM_MAX = 1_000;
// OpenChamber's shared host prompt cap is a sliding window, separate from the
// fixed hourly agent/human/force pools below. The local ledger conservatively
// limits the service to this many host sends per window; it must not be set
// above the host's real limit (the host may still answer 429).
const HOST_PROMPT_LIMIT_DEFAULT = 60;
const HOST_PROMPT_LIMIT_MIN = 1;
const HOST_PROMPT_LIMIT_MAX = 10_000;
const HOST_PROMPT_WINDOW_DEFAULT = 3_600_000;
const HOST_PROMPT_WINDOW_MIN = 60_000;
const HOST_PROMPT_WINDOW_MAX = 86_400_000;
const HOST_PROMPT_MARGIN_MS = 1_000;
const HOST_PROMPT_PROBE_BASE_MS = 60_000;
const HOST_PROMPT_PROBE_MAX_MS = 15 * 60_000;
const HOST_PROMPT_PROBE_ON_MANUAL_DEFAULT = true;
const QUOTA_WARN_PERCENT = 80;

type WakeAgentMode = 'off' | 'legacy';

function readWakeAgentMode(): WakeAgentMode {
  const envMode = process.env.OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE ?? process.env.WAKE_AGENT_MODE;
  if (envMode !== undefined) {
    if (envMode === 'off' || envMode === 'legacy') return envMode;
    console.warn(`Agent Rooms: wake.agentMode=${JSON.stringify(envMode)} is invalid (expected off or legacy); using off`);
    return 'off';
  }
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) as { wake?: { agentMode?: unknown } };
    const mode = parsed?.wake?.agentMode;
    if (mode === undefined) return 'off';
    if (mode === 'off' || mode === 'legacy') return mode;
    console.warn(`Agent Rooms: config.json wake.agentMode=${JSON.stringify(mode)} is invalid (expected off or legacy); using off`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn(`Agent Rooms: could not read ${CONFIG_FILE}; using wake.agentMode=off:`, error);
    }
  }
  return 'off';
}

const WAKE_AGENT_MODE = readWakeAgentMode();
const WAKE_HUMAN_LIMIT = WAKE_AGENT_MODE === 'legacy' ? 10 : 50;
const WAKE_FORCE_LIMIT = WAKE_AGENT_MODE === 'legacy' ? 10 : 60;

function defaultWakeLimitConfig() {
  return {
    agentLimit: WAKE_AGENT_MODE === 'legacy' ? WAKE_AGENT_LEGACY_DEFAULT : WAKE_AGENT_DEFAULT,
    roomLimit: WAKE_AGENT_MODE === 'legacy' ? WAKE_ROOM_LEGACY_DEFAULT : WAKE_ROOM_DEFAULT,
    hostPromptLimit: HOST_PROMPT_LIMIT_DEFAULT,
    hostPromptWindowMs: HOST_PROMPT_WINDOW_DEFAULT,
    hostPromptProbeOnManual: HOST_PROMPT_PROBE_ON_MANUAL_DEFAULT,
  };
}

function configuredWakeLimit(value: unknown, min: number, max: number, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max) return value;
  console.warn(`Agent Rooms: config.json ${field}=${JSON.stringify(value)} is invalid (expected an integer ${min}-${max}); using ${fallback}`);
  return fallback;
}

function configuredWakeBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  console.warn(`Agent Rooms: config.json ${field}=${JSON.stringify(value)} is invalid (expected true or false); using ${fallback}`);
  return fallback;
}

function readWakeLimitConfig(): {
  agentLimit: number;
  roomLimit: number;
  hostPromptLimit: number;
  hostPromptWindowMs: number;
  hostPromptProbeOnManual: boolean;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
  } catch (error) {
    // A missing file is the normal case. A broken file must not stop the
    // service; say why the defaults apply and keep going.
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn(`Agent Rooms: could not read ${CONFIG_FILE}; using default wake limits:`, error);
    }
    return defaultWakeLimitConfig();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.warn('Agent Rooms: config.json must be a JSON object; using default wake limits');
    return defaultWakeLimitConfig();
  }
  const wake = (parsed as { wake?: unknown }).wake;
  if (wake === undefined) return defaultWakeLimitConfig();
  if (!wake || typeof wake !== 'object' || Array.isArray(wake)) {
    console.warn('Agent Rooms: config.json wake must be an object; using default wake limits');
    return defaultWakeLimitConfig();
  }
  const values = wake as {
    agentLimit?: unknown;
    roomLimit?: unknown;
    hostPromptLimit?: unknown;
    hostPromptWindowMs?: unknown;
    hostPromptProbeOnManual?: unknown;
  };
  return {
    agentLimit: configuredWakeLimit(
      values.agentLimit,
      WAKE_AGENT_MODE === 'legacy' ? 1 : WAKE_AGENT_MIN,
      WAKE_AGENT_MAX,
      'wake.agentLimit',
      WAKE_AGENT_MODE === 'legacy' ? WAKE_AGENT_LEGACY_DEFAULT : WAKE_AGENT_DEFAULT,
    ),
    roomLimit: configuredWakeLimit(
      values.roomLimit,
      WAKE_ROOM_MIN,
      WAKE_ROOM_MAX,
      'wake.roomLimit',
      WAKE_AGENT_MODE === 'legacy' ? WAKE_ROOM_LEGACY_DEFAULT : WAKE_ROOM_DEFAULT,
    ),
    hostPromptLimit: configuredWakeLimit(
      values.hostPromptLimit,
      HOST_PROMPT_LIMIT_MIN,
      HOST_PROMPT_LIMIT_MAX,
      'wake.hostPromptLimit',
      HOST_PROMPT_LIMIT_DEFAULT,
    ),
    hostPromptWindowMs: configuredWakeLimit(
      values.hostPromptWindowMs,
      HOST_PROMPT_WINDOW_MIN,
      HOST_PROMPT_WINDOW_MAX,
      'wake.hostPromptWindowMs',
      HOST_PROMPT_WINDOW_DEFAULT,
    ),
    hostPromptProbeOnManual: configuredWakeBoolean(
      values.hostPromptProbeOnManual,
      'wake.hostPromptProbeOnManual',
      HOST_PROMPT_PROBE_ON_MANUAL_DEFAULT,
    ),
  };
}

// The canonical prefix follows the other OPENCHAMBER_AGENT_ROOMS_* settings;
// the bare names are accepted too so `WAKE_AGENT_LIMIT` / `WAKE_ROOM_LIMIT`
// work as documented in the ticket. The first variable that is set wins.
function envWakeLimit(names: string[], fallback: number, min: number, max: number): number {
  for (const name of names) {
    const raw = process.env[name];
    if (raw === undefined) continue;
    const text = raw.trim();
    if (/^\d+$/.test(text)) {
      const value = Number(text);
      if (Number.isInteger(value) && value >= min && value <= max) return value;
    }
    console.warn(`Agent Rooms: ${name}=${JSON.stringify(raw)} is invalid (expected an integer ${min}-${max}); using ${fallback}`);
    return fallback;
  }
  return fallback;
}

const WAKE_CONFIG = readWakeLimitConfig();
const WAKE_AGENT_LIMIT = WAKE_AGENT_MODE === 'legacy'
  ? envWakeLimit(
    ['OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_LIMIT', 'WAKE_AGENT_LIMIT'],
    WAKE_CONFIG.agentLimit,
    1,
    WAKE_AGENT_MAX,
  )
  : 0;
const WAKE_ROOM_LIMIT = WAKE_AGENT_MODE === 'legacy'
  ? envWakeLimit(
    ['OPENCHAMBER_AGENT_ROOMS_WAKE_ROOM_LIMIT', 'WAKE_ROOM_LIMIT'],
    WAKE_CONFIG.roomLimit,
    WAKE_ROOM_MIN,
    WAKE_ROOM_MAX,
  )
  : 0;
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
const WAKE_HOST_PROMPT_PROBE_ON_MANUAL = WAKE_CONFIG.hostPromptProbeOnManual;
console.log(
  `Agent Rooms: wake.agentMode=${WAKE_AGENT_MODE}, wake limits agent ${WAKE_AGENT_LIMIT}/h, room ${WAKE_ROOM_LIMIT === 0 ? '0' : `${WAKE_ROOM_LIMIT}/h`}, `
  + `hostPromptLimit=${WAKE_HOST_PROMPT_LIMIT}/h, hostPromptWindowMs=${WAKE_HOST_PROMPT_WINDOW_MS}, `
  + `hostPromptProbeOnManual=${WAKE_HOST_PROMPT_PROBE_ON_MANUAL} (env > config.json > default)`,
);
const WAKE_TOTAL_CEILING = WAKE_AGENT_LIMIT + WAKE_HUMAN_LIMIT + WAKE_FORCE_LIMIT;
const WAKE_WINDOW_MS = 3_600_000;
const WAKE_METRICS_WINDOW_MS = 24 * 60 * 60 * 1_000;
const WAKE_ROOM_COUNT_MAX = 1_000;
// One notice per room and pool per episode. After the window a further queue
// event may post an updated count, so a long outage stays visible without
// flooding the room.
const WAKE_NOTICE_WINDOW_MS = (() => {
  const raw = Number(process.env.OPENCHAMBER_AGENT_ROOMS_NOTICE_MS);
  return Number.isFinite(raw) && raw >= 250 ? Math.min(raw, 3_600_000) : 600_000;
})();
// Retry backoff for a hard send error (the host refused the call). The base is
// five seconds in production; the override keeps the failure test quick. A
// prompt the host accepted but did not start is held instead, never retried
// into a duplicate.
const WAKE_RETRY_BASE_MS = (() => {
  const raw = Number(process.env.OPENCHAMBER_AGENT_ROOMS_RETRY_MS);
  return Number.isFinite(raw) && raw >= 20 ? Math.min(raw, 60_000) : 5_000;
})();
// A human mention is near-immediate (2 s); agent-to-agent mentions are batched
// for two minutes, so a burst of replies becomes one prompt instead of one per
// message.
const WAKE_DEBOUNCE_MS = 2_000;
const WAKE_AGENT_DEBOUNCE_MS = 120_000;
// `sessions.send` answers `{ sent: true }` as soon as the host accepted the
// call, even when OpenCode never queued the prompt. An idle target must leave
// idle after the send; if it does not, the prompt stays owed but is not sent
// again automatically (that used to duplicate prompts five times), and the
// budget is refunded. The override keeps the delivery test quick.
const WAKE_RECEIPT_TIMEOUT_MS = (() => {
  const raw = Number(process.env.OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS);
  return Number.isFinite(raw) && raw >= 300 ? Math.min(raw, 60_000) : 12_000;
})();
const WAKE_RECEIPT_POLL_MS = 400;
const MAX_WAKE_TARGETS = 12;
const MAX_PROMPT_CHARS = 8_000;
const MAX_TEXT = 6_000;
const MAX_CHAT_TEXT = 2_000;
const MAX_DOC_BYTES = 256 * 1024;
const MAX_DOCS_PER_ROOM = 1000;
const MAX_DOC_TITLE = 120;
const MAX_DOC_SUMMARY = 240;
const MAX_DOC_READ = 24_000;
const MAX_DOC_REFS = 8;
const DOC_ID_RE = /^d_[a-z0-9_]+$/;
const TICKETS_DIR = path.join(DATA_DIR, 'tickets');
const MAX_TICKETS_PER_ROOM = 500;
const MAX_TICKET_TITLE = 160;
const MAX_TICKET_DESCRIPTION = 20_000;
const MAX_TICKET_COMMENT = 2_000;
const MAX_TICKET_EVENTS = 500;
const TICKET_ID_RE = /^t_[a-z0-9_]+$/;
const TICKET_STATUSES = ['open', 'doing', 'blocked', 'done', 'cancelled'] as const;
const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
const APPROVALS_DIR = path.join(DATA_DIR, 'approvals');
const MAX_APPROVALS_PER_ROOM = 500;
const APPROVAL_KINDS = ['approval', 'inquiry', INQUIRY_GROUP_KIND] as const;
const APPROVAL_STATUSES = ['pending', 'approved', 'denied', 'answered', 'expired', 'cancelled'] as const;
const APPROVAL_DEFAULT_TTL_MS = { approval: 24 * 60 * 60 * 1_000, inquiry: 72 * 60 * 60 * 1_000, [INQUIRY_GROUP_KIND]: 72 * 60 * 60 * 1_000 };
const APPROVAL_MIN_TTL_MINUTES = 10;
const APPROVAL_MAX_TTL_MINUTES = 7 * 24 * 60;
const APPROVAL_SWEEP_MS = (() => {
  const raw = Number(process.env.OPENCHAMBER_AGENT_ROOMS_APPROVAL_SWEEP_MS);
  return Number.isFinite(raw) && raw >= 500 ? Math.min(raw, 60_000) : 60_000;
})();
const POLL_MS = 1_200;
const ORPHAN_TEMP_SWEEP_MS = ORPHAN_TEMP_STALE_MS;
const MARK_REFRESH_MS = 5_000;
const MARK_TEXT_MAX = 200;
const MAX_MARK_UPDATES = 3;

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
if (!port || !token) {
  console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

const host = createServiceHost({ env: process.env });

type Member = {
  sessionId: string;
  handle: string;
  joinedAt: number;
  lastReadAt: number;
};

type Room = {
  id: string;
  name: string;
  createdAt: number;
  createdBy: string;
  owner?: string;
  leadSessionId?: string | null;
  notify: 'mentions' | 'all';
  // Mirrored to the remote Hub only when this is true. Rooms are private by
  // default, and the Hub never learns about the others.
  remote?: boolean;
  members: Member[];
};

type Store = { v: 1; rooms: Room[] };

type DocAuthor = { kind: 'agent' | 'user'; sessionId?: string; handle: string };
type DocFormat = 'markdown' | 'text';
type Doc = {
  id: string;
  roomId: string;
  title: string;
  format: DocFormat;
  summary: string;
  createdAt: number;
  updatedAt: number;
  author: DocAuthor;
  updatedBy: DocAuthor;
  bytes: number;
  rev: number;
  // v0.5.2: each document belongs to at most one ticket; the archive state is
  // derived from the ticket while bound, or set manually while unbound. Older
  // index files have neither field and read as null without rewriting the file.
  ticketId?: string | null;
  archivedAt?: number | null;
};
type DocIndex = { v: 1; docs: Doc[] };
type DocRef = { id: string; title: string; rev: number; bytes: number };

type TicketStatus = typeof TICKET_STATUSES[number];
type TicketPriority = typeof TICKET_PRIORITIES[number];
type TicketAssignee = { sessionId?: string | null; handle: string };
type TicketEventKind = 'created' | 'assigned' | 'unassigned' | 'status' | 'priority' | 'comment' | 'edited' | 'due';
type TicketEvent = { ts: number; kind: TicketEventKind; by: DocAuthor; text: string };
type Ticket = {
  id: string;
  roomId: string;
  num: number;
  title: string;
  description: string;
  status: TicketStatus;
  priority: TicketPriority;
  assignee: TicketAssignee | null;
  createdBy: DocAuthor;
  createdAt: number;
  updatedAt: number;
  // v0.5.2: optional safe-integer UTC epoch milliseconds; older tickets read as null.
  dueAt?: number | null;
  // Monotonic revision, one per accepted change. System-wake event ids use it
  // so a repeated scan cannot deliver the same ticket decision twice. Older
  // tickets without the field start at their event count.
  version: number;
  events: TicketEvent[];
};
type TicketStore = { v: 1; next: number; tickets: Ticket[] };

type ApprovalKind = typeof APPROVAL_KINDS[number];
type ApprovalStatus = typeof APPROVAL_STATUSES[number];
type ApprovalOption = { value: string; label: string };
type ApprovalRequester = { sessionId?: string; handle: string };
type ApprovalDecision = {
  by: { kind: 'user' | 'remote-admin'; handle: 'you' };
  at: number;
  value: string;
  answers?: InquiryAnswer[];
  message?: string;
  source: 'panel' | 'hub';
  ip?: string;
  commandId?: string;
  decisionId: string;
};
type ApprovalEventKind = 'created' | 'decided' | 'expired' | 'cancelled';
type ApprovalEvent = { ts: number; kind: ApprovalEventKind; by: string; text?: string };
type Approval = {
  id: string;
  roomId: string;
  kind: ApprovalKind;
  status: ApprovalStatus;
  title: string;
  body: string;
  options: ApprovalOption[];
  /** Inquiry group only: the questions asked in one request. */
  questions?: InquiryQuestion[];
  /** Inquiry group only: the accepted answer set, present once answered. */
  answers?: InquiryAnswer[];
  requestedBy: ApprovalRequester;
  assignee: { sessionId: null; handle: 'you' };
  decision?: ApprovalDecision;
  expiresAt: number;
  version: number;
  events: ApprovalEvent[];
  createdAt: number;
  updatedAt: number;
};
type ApprovalStore = { v: 1; approvals: Approval[] };

type Message = {
  v: 1;
  id: string;
  roomId: string;
  ts: number;
  author: { kind: 'agent' | 'user' | 'system'; sessionId?: string; handle: string };
  text: string;
  mentions: string[];
  docRefs?: DocRef[];
  approvalId?: string;
  silent?: boolean;
  topic?: string;
  remoteCommandId?: string;
  // A room notice is a system message that still counts as unread and wakes
  // nobody: it is how the service tells the user a mention was queued.
  notice?: boolean;
  // A message that asked for an explicit force wake (`room_post wake:"now"`).
  wake?: 'now';
  // A system decision event: an approval decision, a ticket assignment, or a
  // ticket that changed to blocked/done. It wakes its target on the force pool
  // and is skipped by the ordinary mention scan, so one event cannot be woken
  // twice (the direct path and a later scan) or fall back to the agent pool.
  systemWake?: SystemWakeEvent;
  // Image attachments published to this room. Each ref carries metadata only;
  // the local path is derived from DATA_DIR when a wake prompt needs it.
  attachments?: AttachmentRef[];
  // Client-supplied idempotency key for POST /rooms/:id/post.
  clientPostId?: string;
};

type SystemWakeEvent = {
  // Idempotency key: approval:<approvalId> or
  // ticket:<ticketId>:v<version>:<assigned|blocked|done>.
  id: string;
  // Short human label used by the queue notice and the pending row.
  label: string;
  // Room handle of the member to wake.
  target: string;
};

type PendingRef = {
  roomId: string;
  id: string;
  attempts: number;
  // The host accepted a prompt but the target never left idle. Automatic
  // delivery stops here so a slow session cannot collect one prompt per retry;
  // a new mention sends only its own messages, and only an explicit Wake now
  // resends a held prompt. A restart leaves it held.
  hold?: boolean;
  // Why the ref is waiting. Persisted so a refresh or restart keeps the queue
  // reason; older state files leave it absent until the next queue event.
  reason?: WakeQueueReason;
  queuedAt?: number;
  // Present for a system decision event. Copied from the message so the queue
  // view and the event registry can identify it without reading the room.
  eventId?: string;
  event?: string;
};

type WakeKind = 'human' | 'agent' | 'force';

type WakeBudget = {
  windowStart: number;
  agent: number;
  human: number;
  force: number;
  // Agent wakes charged in this window, per room. Older state files have no
  // field; it starts empty, which reads as zero for every room.
  rooms?: Record<string, number>;
};

type WakeMetricCounts = Record<string, number>;
type WakeMetrics = {
  // A rolling 24-hour observation window. It is not a gate: it only records
  // what the wake scheduler did, by room, session and reason.
  windowStart: number;
  byRoom: WakeMetricCounts;
  bySession: WakeMetricCounts;
  byReason: WakeMetricCounts;
};

type WakeNotice = { at: number; pool: WakeKind; count: number; eventId?: string };

// Every system decision event is recorded under its idempotency key. Delivered
// and held records persist, so a restart neither replays a delivered event nor
// forgets that an accepted prompt is still held.
type WakeEventState = 'pending' | 'held' | 'delivered' | 'failed';
type WakeEventRecord = {
  at: number;
  roomId: string;
  sessionId: string;
  messageId: string;
  label: string;
  state: WakeEventState;
  deliveredAt?: number;
};

type WakeState = {
  v: 1;
  budget: WakeBudget;
  cursors: Record<string, { lastId: string; lastTs: number }>;
  skipped: number;
  pending?: Record<string, PendingRef[]>;
  // `"<roomId>|<pool>"` → the last queue notice, and
  // `"<roomId>|unconfirmed|<sessionId>"` → a held-wake notice. Persisted so a
  // restart neither repeats the notice nor forgets that an episode is open.
  // System events use `"<roomId>|event|<eventId>"` so each event keeps its own
  // notice instead of being hidden by an unrelated queue event in the room.
  notices?: Record<string, WakeNotice>;
  // Idempotency registry for system decision events. Older state files have no
  // field; it starts empty.
  events?: Record<string, WakeEventRecord>;
  metrics?: WakeMetrics;
  // Effective limits for this process, so the plugin can give an honest tool
  // receipt even when the values come from env or config.json.
  limits?: WakeLimits;
  // Sliding-window ledger for the host's shared prompt cap. Older 0.3.x state
  // files have no field; it loads as an empty ledger.
  hostPrompt?: HostPromptLedger;
  // Reserved for the quota snapshot and threshold-notice dedupe (T4/T5). The
  // snapshot is optional so a T1–T3 process neither invents nor drops one.
  quota?: QuotaSnapshot;
  quotaNotices?: Record<string, QuotaNoticeState>;
};

type HostPromptLedgerEvent = {
  // When host.sessions.send was attempted (a close approximation of the
  // host's own booking time).
  at: number;
  kind: WakeKind;
  // accepted = host accepted the call; uncertain = non-429 error where the
  // host may still have booked the prompt, so the slot stays conservative.
  outcome: 'accepted' | 'uncertain';
};

type HostPromptLedger = {
  events: HostPromptLedgerEvent[];
  lastLimitAt?: number;
  lastLimitUntil?: number;
  probeStep?: number;
};

type HostPromptReservation = {
  reservationId: number;
  at: number;
  kind: WakeKind;
  allowOverLimit: boolean;
};

type WakeLimits = {
  agentLimit: number;
  roomLimit: number;
  hostPromptLimit: number;
  hostPromptWindowMs: number;
  quotaWarnPercent: number;
};

type QuotaPool = {
  used: number;
  limit: number;
  remaining: number;
  percent: number;
  full: boolean;
};

type QuotaSnapshot = {
  asOf: number;
  warnPercent: number;
  hostPrompt: {
    used: number;
    limit: number;
    windowMs: number;
    remaining: number;
    nextAt: number | null;
    resetAt: number | null;
    limited: boolean;
    observedLimitAt: number | null;
  };
  pools: {
    agent: QuotaPool;
    human: QuotaPool;
    force: QuotaPool;
    total: { used: number; limit: number };
  };
  rooms?: Record<string, {
    roomId: string;
    agent: QuotaPool;
    queued: { mentions: number; nextAt: number | null; reasons: string[] };
    level: 'ok' | 'warn' | 'full' | 'host-limit';
  }>;
  overallLevel: 'ok' | 'warn' | 'full' | 'host-limit';
  queued: { mentions: number; nextAt: number | null; hostLimited: boolean };
  guidance: { level: 'normal' | 'near-limit' | 'limited'; text: string | null };
};

type QuotaNoticeState = {
  episode: string;
  warn80?: boolean;
  full?: boolean;
  recovered?: boolean;
  at?: number;
};

const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HUMAN_ALIASES = new Set(['user', 'you', 'human']);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const normalize = (value: unknown) => String(value ?? '').trim().toLowerCase();
const budgetCount = (value: unknown, max: number) => Math.min(max, Math.max(0, Math.floor(Number(value) || 0)));
const metricCount = (value: unknown) => Math.max(0, Math.min(1_000_000_000, Math.floor(Number(value) || 0)));

function readCountRecord(value: unknown): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return counts;
  for (const [key, raw] of Object.entries(value)) {
    if (!key) continue;
    const count = metricCount(raw);
    if (count > 0) counts[key] = count;
  }
  return counts;
}

const slugify = (value: unknown) => normalize(value)
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 40);

const newId = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const emptyStore = (): Store => ({ v: VERSION, rooms: [] });

const emptyWakeMetrics = (): WakeMetrics => ({
  windowStart: Date.now(),
  byRoom: {},
  bySession: {},
  byReason: {},
});

const defaultWakeLimits = (): WakeLimits => ({
  agentLimit: WAKE_AGENT_LIMIT,
  roomLimit: WAKE_ROOM_LIMIT,
  hostPromptLimit: WAKE_HOST_PROMPT_LIMIT,
  hostPromptWindowMs: WAKE_HOST_PROMPT_WINDOW_MS,
  quotaWarnPercent: QUOTA_WARN_PERCENT,
});

const defaultHostPromptLedger = (): HostPromptLedger => ({ events: [] });

const defaultWakeState = (): WakeState => ({
  v: VERSION,
  budget: { windowStart: Date.now(), agent: 0, human: 0, force: 0, rooms: {} },
  cursors: {},
  skipped: 0,
  pending: {},
  notices: {},
  events: {},
  metrics: emptyWakeMetrics(),
  limits: defaultWakeLimits(),
  hostPrompt: defaultHostPromptLedger(),
  quotaNotices: {},
});

async function ensureDirs(): Promise<void> {
  await fs.mkdir(MESSAGES_DIR, { recursive: true });
  // Only the shared root; the attachment store creates each room directory.
  await fs.mkdir(path.join(DATA_DIR, 'attachments'), { recursive: true, mode: 0o700 });
}

// 0.4.2 integration (#62 + A1): sweep stale orphaned temp files in the data
// directory root (rooms.json) and in the runtime telemetry directory
// (plugin-status.json, written by both the service and the plugin). Only
// names matching the `${target}.${pid}.${8-hex}.tmp` pattern, older than the
// stale threshold and owned by a confirmed-dead PID are removed.
async function sweepOrphanedTemps(): Promise<void> {
  for (const dir of [DATA_DIR, path.join(DATA_DIR, 'runtime')]) {
    try {
      const result = await sweepOrphanedWriteTemps(dir);
      if (result.removed.length > 0) {
        console.log(`Agent Rooms: removed ${result.removed.length} stale orphaned temporary file(s) from ${dir}`);
      }
      if (result.failed.length > 0) {
        console.warn(`Agent Rooms: could not remove ${result.failed.length} orphaned temporary file(s) from ${dir}`);
      }
    } catch (error) {
      console.warn('Agent Rooms: orphaned temporary file cleanup failed:', error);
    }
  }
}

// The quota snapshot is also persisted synchronously from places that do not
// read the room store. Keep the current room ids in memory so the snapshot can
// list every room without another async read; session ids and room names never
// enter the snapshot.
let knownRoomIds: string[] = [];

function rememberRoomIds(store: Store): void {
  const next = store.rooms.map((room) => room.id);
  const changed = next.length !== knownRoomIds.length
    || next.some((id, index) => id !== knownRoomIds[index]);
  if (changed) knownRoomIds = next;
}

async function readStore(): Promise<Store> {
  const started = Date.now();
  try {
    const raw = await fs.readFile(ROOMS_FILE, 'utf8');
    let parsed: Store;
    try {
      parsed = JSON.parse(raw) as Store;
    } catch (error) {
      serviceLog.log('warn', 'state.load', {
        store: 'rooms',
        outcome: 'invalid',
        durationMs: Date.now() - started,
        ...safeErrorFields(error),
        reason: safeFailureReason(error, 'state_error'),
      });
      throw error;
    }
    if (!parsed || parsed.v !== VERSION || !Array.isArray(parsed.rooms)) {
      knownRoomIds = [];
      serviceLog.log('warn', 'state.load', {
        store: 'rooms',
        outcome: 'invalid',
        durationMs: Date.now() - started,
        reason: 'state_error',
      });
      return emptyStore();
    }
    rememberRoomIds(parsed);
    serviceLog.log('debug', 'state.load', {
      store: 'rooms',
      outcome: 'ok',
      durationMs: Date.now() - started,
      count: parsed.rooms.length,
    });
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      knownRoomIds = [];
      serviceLog.log('debug', 'state.load', {
        store: 'rooms',
        outcome: 'missing',
        durationMs: Date.now() - started,
      });
      return emptyStore();
    }
    serviceLog.log('error', 'state.load', {
      store: 'rooms',
      outcome: 'error',
      durationMs: Date.now() - started,
      ...safeErrorFields(error),
      reason: safeFailureReason(error, 'state_error'),
    });
    throw error;
  }
}

async function writeStore(store: Store): Promise<void> {
  const started = Date.now();
  try {
    await ensureDirs();
    const payload = JSON.stringify(store, null, 2);
    await atomicWriteFile(ROOMS_FILE, payload);
    rememberRoomIds(store);
    scheduleSave();
    serviceLog.log('info', 'state.save', {
      store: 'rooms',
      outcome: 'ok',
      durationMs: Date.now() - started,
      bytes: payload.length,
    });
  } catch (error) {
    serviceLog.log('error', 'state.save', {
      store: 'rooms',
      outcome: 'error',
      durationMs: Date.now() - started,
      ...safeErrorFields(error),
      reason: safeFailureReason(error, 'state_error'),
    });
    throw error;
  }
}

async function acquireLock(): Promise<void> {
  await ensureDirs();
  const started = Date.now();
  for (;;) {
    try {
      await fs.mkdir(LOCK_DIR);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      try {
        const stat = await fs.stat(LOCK_DIR);
        if (Date.now() - stat.mtimeMs > 5_000) {
          await fs.rm(LOCK_DIR, { recursive: true, force: true });
          continue;
        }
      } catch {
        // The lock disappeared between mkdir and stat; retry at once.
      }
      if (Date.now() - started > 6_000) throw new Error('the rooms store is busy; try again');
      await sleep(25 + Math.floor(Math.random() * 40));
    }
  }
}

async function releaseLock(): Promise<void> {
  await fs.rm(LOCK_DIR, { recursive: true, force: true }).catch(() => undefined);
}

async function withStore<T>(mutate: (store: Store) => Promise<T> | T): Promise<T> {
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

function findRoom(store: Store, ref: string): Room | null {
  const needle = normalize(ref);
  if (!needle) return null;
  return store.rooms.find((room) => (
    room.id === ref
    || normalize(room.name) === needle
    || slugify(room.name) === needle
  )) ?? null;
}

// ---------------------------------------------------------------------------
// Room workspace documents
//
// A room has a small shared folder of text documents (Markdown or plain text).
// Metadata lives in workspace/<roomId>/index.json and each document body in its
// own file, so the panel lists documents without loading every body.

function workspaceDir(roomId: string): string {
  return path.join(WORKSPACE_DIR, roomId);
}

function docIndexFile(roomId: string): string {
  return path.join(workspaceDir(roomId), 'index.json');
}

function emptyDocIndex(): DocIndex {
  return { v: 1, docs: [] };
}

async function readDocIndex(roomId: string): Promise<DocIndex> {
  try {
    const raw = await fs.readFile(docIndexFile(roomId), 'utf8');
    const parsed = JSON.parse(raw) as DocIndex;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.docs)) return emptyDocIndex();
    return {
      v: 1,
      docs: parsed.docs
        .filter((doc) => (
          doc
          && typeof doc.id === 'string'
          && DOC_ID_RE.test(doc.id)
          && typeof doc.title === 'string'
        ))
        .map((doc) => ({
          ...doc,
          ticketId: typeof doc.ticketId === 'string' && doc.ticketId ? doc.ticketId : null,
          archivedAt: typeof doc.archivedAt === 'number' && Number.isFinite(doc.archivedAt) ? doc.archivedAt : null,
        })),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return emptyDocIndex();
    throw error;
  }
}

async function writeDocIndex(roomId: string, index: DocIndex): Promise<void> {
  const dir = workspaceDir(roomId);
  await fs.mkdir(dir, { recursive: true });
  const target = docIndexFile(roomId);
  const safeIndex: DocIndex = {
    ...index,
    docs: index.docs.map((doc) => ({
      ...doc,
      author: { kind: doc.author.kind, handle: doc.author.handle },
      updatedBy: { kind: doc.updatedBy.kind, handle: doc.updatedBy.handle },
    })),
  };
  await atomicWriteFile(target, JSON.stringify(safeIndex, null, 2));
}

const BULK_DELETE_MAX = 200;
const BULK_DELETE_STAGING_PREFIX = '.bulk-delete-';
const BULK_DELETE_FAILED_MESSAGE = 'Could not delete archived documents. No documents were deleted.';

// Remove leftover sibling staging entries from an interrupted bulk delete.
// Only names created by this service's `.bulk-delete-` prefix are candidates.
async function cleanupBulkDeleteStaging(roomId: string): Promise<void> {
  const dir = workspaceDir(roomId);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (!name.startsWith(BULK_DELETE_STAGING_PREFIX)) continue;
    await fs.rm(path.join(dir, name), { recursive: true, force: true });
  }
}

async function sweepBulkDeleteStaging(): Promise<void> {
  let rooms: string[];
  try {
    rooms = await fs.readdir(WORKSPACE_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
  for (const roomId of rooms) {
    if (!/^r_[a-z0-9_]+$/.test(roomId)) continue;
    try {
      await cleanupBulkDeleteStaging(roomId);
    } catch (error) {
      console.warn(`Agent Rooms: could not clean bulk-delete staging files for ${roomId}:`, error);
    }
  }
}

function docContentFile(roomId: string, doc: Doc): string {
  if (!DOC_ID_RE.test(doc.id)) throw new HttpError(400, 'The document id is not valid.');
  return path.join(workspaceDir(roomId), `${doc.id}.${doc.format === 'text' ? 'txt' : 'md'}`);
}

async function readDocContent(roomId: string, doc: Doc): Promise<string> {
  try {
    return await fs.readFile(docContentFile(roomId, doc), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return '';
    throw error;
  }
}

async function writeDocContent(roomId: string, doc: Doc, content: string): Promise<void> {
  assertNoSessionIdText(content, 'Document content');
  const dir = workspaceDir(roomId);
  await fs.mkdir(dir, { recursive: true });
  const target = docContentFile(roomId, doc);
  await atomicWriteFile(target, content);
}

async function removeDocContent(roomId: string, doc: Doc): Promise<void> {
  await fs.rm(docContentFile(roomId, doc), { force: true }).catch(() => undefined);
}

function findDoc(index: DocIndex, ref: string): Doc | null {
  const needle = normalize(ref);
  if (!needle) return null;
  return index.docs.find((doc) => (
    doc.id === ref
    || normalize(doc.title) === needle
  )) ?? null;
}

function docRef(doc: Doc): DocRef {
  return { id: doc.id, title: doc.title, rev: doc.rev, bytes: doc.bytes };
}

function resolveDocRefs(index: DocIndex, text: string, values: unknown): {
  refs: DocRef[];
  missing: string[];
  unresolved: string[];
  overflow: boolean;
} {
  const refs: DocRef[] = [];
  const seen = new Set<string>();
  const missing: string[] = [];
  const unresolved: string[] = [];
  const explicit = Array.isArray(values) ? values : [];
  if (explicit.length > MAX_DOC_REFS) return { refs, missing, unresolved, overflow: true };
  const add = (doc: Doc | null) => {
    if (!doc || seen.has(doc.id)) return;
    if (refs.length >= MAX_DOC_REFS) return;
    seen.add(doc.id);
    refs.push(docRef(doc));
  };
  for (const value of explicit) {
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

function cleanDocTitle(value: unknown): string {
  const title = String(value ?? '').trim().replace(/\s+/g, ' ');
  assertNoSessionIdText(title, 'Document title');
  if (!title) throw new HttpError(400, 'Document title is required.');
  if (title.length > MAX_DOC_TITLE) {
    throw new HttpError(400, `Document title is longer than ${MAX_DOC_TITLE} characters.`);
  }
  return title;
}

function cleanDocContent(value: unknown): string {
  const content = String(value ?? '');
  assertNoSessionIdText(content, 'Document content');
  if (Buffer.byteLength(content, 'utf8') > MAX_DOC_BYTES) {
    throw new HttpError(413, `Document is larger than ${Math.round(MAX_DOC_BYTES / 1024)} KB.`);
  }
  return content;
}

function cleanDocSummary(value: unknown, content: string): string {
  const explicit = String(value ?? '').trim().replace(/\s+/g, ' ');
  assertNoSessionIdText(explicit || content, 'Document summary');
  if (explicit) return explicit.slice(0, MAX_DOC_SUMMARY);
  const first = content
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => Boolean(line)) ?? '';
  return first.slice(0, MAX_DOC_SUMMARY);
}

function cleanDocFormat(value: unknown, fallback: DocFormat = 'markdown'): DocFormat {
  if (value === undefined) return fallback;
  return value === 'text' ? 'text' : value === 'markdown' ? 'markdown' : fallback;
}

function docView(doc: Doc, ticketNum?: number | null) {
  return {
    id: doc.id,
    roomId: doc.roomId,
    title: doc.title,
    format: doc.format,
    summary: doc.summary,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    author: { kind: doc.author.kind, handle: doc.author.handle },
    updatedBy: { kind: doc.updatedBy.kind, handle: doc.updatedBy.handle },
    bytes: doc.bytes,
    rev: doc.rev,
    ticketId: doc.ticketId ?? null,
    archivedAt: doc.archivedAt ?? null,
    ticketNum: ticketNum ?? null,
  };
}

async function appendDocEvent(room: Room, text: string, doc?: Doc): Promise<void> {
  const message = messageFor(room, { kind: 'system', handle: 'rooms' }, text, [], true);
  if (doc) message.docRefs = [docRef(doc)];
  await appendMessage(room.id, message);
}

function memberOf(room: Room, sessionId: string): Member | null {
  return room.members.find((member) => member.sessionId === sessionId) ?? null;
}

// A room created in the panel is led by the human; an agent-created room is led
// by its creator until it leaves, then by the earliest remaining member.
function leadSessionOf(room: Room): string | null {
  if (room.createdBy === 'user') return null;
  if (room.leadSessionId) return room.leadSessionId;
  if (room.members.some((member) => member.sessionId === room.createdBy)) return room.createdBy;
  return room.members.find((member) => member.handle === room.owner)?.sessionId ?? null;
}

function leadMemberOf(room: Room): Member | null {
  const sessionId = leadSessionOf(room);
  return sessionId ? memberOf(room, sessionId) : null;
}

function leadsCandidates(): string[] {
  if (LEADS_DIR_OVERRIDE) return [LEADS_DIR_OVERRIDE];
  const candidates: string[] = [];
  if (SERVICE_DATA_DIR) {
    candidates.push(path.join(path.resolve(SERVICE_DATA_DIR, '..', '..'), 'leads'));
  }
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  candidates.push(path.join(configHome, 'openchamber', 'leads'));
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'OpenChamber', 'leads'));
  candidates.push(path.join(os.homedir(), 'Library', 'Application Support', 'openchamber', 'leads'));
  return [...new Set(candidates)];
}

type LeadEntry = { id: string; label: string };

let leadCache: { at: number; dir: string | null; ids: string[]; entries: LeadEntry[] } = {
  at: 0,
  dir: null,
  ids: [],
  entries: [],
};

async function leadSnapshot(): Promise<{ dir: string | null; ids: string[]; entries: LeadEntry[] }> {
  if (Date.now() - leadCache.at < LEAD_CACHE_MS) return leadCache;
  let dir: string | null = null;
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
  let ids: string[] = [];
  const entries: LeadEntry[] = [];
  if (dir) {
    try {
      ids = (await fs.readdir(dir))
        .filter((name) => name.endsWith('.md'))
        .map((name) => name.endsWith('.entry.md')
          ? name.slice(0, -'.entry.md'.length)
          : name.slice(0, -'.md'.length))
        .filter((id) => LEAD_ID_RE.test(id))
        .sort();
      // Fixed order: id ascending. `ids` keeps the historical list (including
      // duplicate .md/.entry.md IDs); `leadEntries` is deduplicated.
      for (const id of [...new Set(ids)].sort()) {
        let label = '';
        try {
          label = await readLeadLabel(dir, id);
        } catch {
          label = '';
        }
        entries.push({ id, label });
      }
    } catch {
      ids = [];
      entries.length = 0;
    }
  }
  leadCache = { at: Date.now(), dir, ids, entries };
  return leadCache;
}

function uniqueHandle(room: Room, desired: unknown, sessionId: string): string {
  const wanted = normalize(desired).replace(/^@/, '');
  const base = (HANDLE_RE.test(wanted) ? wanted : `agent-${sessionId.slice(-4)}`).slice(0, 28);
  let candidate = base;
  let suffix = 2;
  while (room.members.some((member) => member.sessionId !== sessionId && member.handle === candidate)) {
    candidate = `${base.slice(0, 26)}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

function roomFile(roomId: string): string {
  return path.join(MESSAGES_DIR, `${roomId}.jsonl`);
}

const LOCAL_SESSION_ID_PATHS = new Set([
  'rooms[].members[].sessionId',
  'rooms[].leadSessionId',
  'leads[]',
  'leadEntries[].id',
  'wake.pending[].sessionId',
  'room.members[].sessionId',
  'room.leadSessionId',
  'member.sessionId',
  'members[].sessionId',
]);

function redactApiPayload(value: unknown, allowLocalAddressing = false): unknown {
  if (!allowLocalAddressing) return externalSessionPayload(value);
  const visit = (entry: unknown, path: string): unknown => {
    if (typeof entry === 'string') {
      const allowed = allowLocalAddressing && LOCAL_SESSION_ID_PATHS.has(path);
      return allowed && /^ses_[A-Za-z0-9]+$/.test(entry) ? entry : redactSessionIdText(entry);
    }
    if (Array.isArray(entry)) {
      const arrayPath = `${path}[]`;
      return entry.map((child) => visit(child, arrayPath));
    }
    if (!entry || typeof entry !== 'object') return entry;
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(entry)) {
      const childPath = path ? `${path}.${key}` : key;
      const allowed = allowLocalAddressing && LOCAL_SESSION_ID_PATHS.has(childPath);
      if ((/sessionid/i.test(key) && !allowed) || containsSessionIdText(key)) continue;
      result[key] = visit(child, childPath);
    }
    return result;
  };
  return visit(value, '');
}

function redactLocalStatePayload(value: unknown): unknown {
  return redactApiPayload(value, true);
}

const PERSISTED_USER_TEXT_KEYS = new Set([
  'title', 'summary', 'content', 'text', 'description', 'prompt', 'label', 'body', 'reason', 'message',
]);

function redactPersistedTextFields(value: unknown, parentKey = ''): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    if (PERSISTED_USER_TEXT_KEYS.has(parentKey)) {
      const redacted = redactSessionIdText(value);
      return { value: redacted, changed: redacted !== value };
    }
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const result = value.map((entry) => {
      const sanitized = redactPersistedTextFields(entry, parentKey);
      changed ||= sanitized.changed;
      return sanitized.value;
    });
    return { value: result, changed };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      // `value` is user-visible for option/answer records, but also carries
      // decision/status enums. Only scrub it in the two free-text DTO shapes.
      const isFreeTextValue = key === 'value' && (parentKey === 'options' || parentKey === 'answers');
      const sanitized = isFreeTextValue && typeof entry === 'string'
        ? { value: redactSessionIdText(entry), changed: redactSessionIdText(entry) !== entry }
        : redactPersistedTextFields(entry, key);
      result[key] = sanitized.value;
      changed ||= sanitized.changed;
    }
    return { value: result, changed };
  }
  return { value, changed: false };
}

function redactPersistedTextRecord(record: Record<string, unknown>): boolean {
  const sanitized = redactPersistedTextFields(record);
  if (!sanitized.changed) return false;
  Object.assign(record, sanitized.value as Record<string, unknown>);
  return true;
}

async function withMessageFileLock<T>(roomId: string, action: () => Promise<T>): Promise<T> {
  return lockMessageFile(roomFile(roomId), action);
}

function stripMessageAuthorSessionId(message: unknown): { message: unknown; changed: boolean } {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return { message, changed: false };
  const record = message as Record<string, unknown>;
  const author = record.author;
  if (!author || typeof author !== 'object' || Array.isArray(author)
    || !Object.prototype.hasOwnProperty.call(author, 'sessionId')) return { message, changed: false };
  const { sessionId: _sessionId, ...safeAuthor } = author as Record<string, unknown>;
  return { message: { ...record, author: safeAuthor }, changed: true };
}

async function migrateMessageAuthorSessionIds(): Promise<number> {
  let files: string[];
  try {
    files = await fs.readdir(MESSAGES_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
    throw error;
  }
  let migrated = 0;
  for (const name of files) {
    if (!/^r_[a-z0-9_]+\.jsonl$/.test(name)) continue;
    const roomId = name.slice(0, -'.jsonl'.length);
    await withMessageFileLock(roomId, async () => {
      const target = roomFile(roomId);
      const raw = await fs.readFile(target, 'utf8');
      const lines = raw.split('\n');
      let changed = false;
      const next = lines.map((line) => {
        if (!line.trim()) return line;
        try {
          const parsed: unknown = JSON.parse(line);
          const sanitized = stripMessageAuthorSessionId(parsed);
          const textChanged = sanitized.message && typeof sanitized.message === 'object' && !Array.isArray(sanitized.message)
            ? redactPersistedTextRecord(sanitized.message as Record<string, unknown>) : false;
          if (!sanitized.changed && !textChanged) return line;
          changed = true;
          return JSON.stringify(sanitized.message);
        } catch {
          // Preserve malformed legacy lines exactly; readMessages already skips them.
          return line;
        }
      });
      if (!changed) return;
      await atomicWriteFile(target, next.join('\n'));
      migrated += 1;
    });
  }
  return migrated;
}

function removeOwnSessionId(value: unknown): { value: unknown; changed: boolean } {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !Object.prototype.hasOwnProperty.call(value, 'sessionId')) return { value, changed: false };
  const { sessionId: _sessionId, ...safe } = value as Record<string, unknown>;
  return { value: safe, changed: true };
}

async function atomicWriteJson(target: string, value: unknown): Promise<void> {
  await atomicWriteFile(target, JSON.stringify(value, null, 2));
}

async function migrateLegacyActorMetadata(): Promise<{ documents: number; tickets: number; approvals: number }> {
  const counts = { documents: 0, tickets: 0, approvals: 0 };
  const roomStore = await readStore();
  const roomMembers = new Map(roomStore.rooms.map((room) => [
    room.id,
    new Map(room.members.map((member) => [member.sessionId, member.handle])),
  ]));
  const migrateFiles = async (
    directory: string,
    pattern: RegExp,
    migrate: (parsed: Record<string, unknown>, filename: string) => boolean,
    key: keyof typeof counts,
  ) => {
    let names: string[];
    try {
      names = await fs.readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw error;
    }
    for (const name of names) {
      if (!pattern.test(name)) continue;
      const target = path.join(directory, name);
      const raw = await fs.readFile(target, 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new Error(`Could not migrate legacy metadata in ${path.basename(directory)}/${name}: invalid JSON`, { cause: error });
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (migrate(parsed as Record<string, unknown>, name)) {
        await atomicWriteJson(target, parsed);
        counts[key] += 1;
      }
    }
  };

  // Workspace indexes are one level below WORKSPACE_DIR, so enumerate room
  // directories separately; bodies use the same atomic replacement as edits.
  let workspaceRooms: string[] = [];
  try {
    workspaceRooms = await fs.readdir(WORKSPACE_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  for (const roomId of workspaceRooms) {
    if (!/^r_[a-z0-9_]+$/.test(roomId)) continue;
    const target = docIndexFile(roomId);
    let raw: string;
    try {
      raw = await fs.readFile(target, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Could not migrate legacy document metadata in workspace/${roomId}/index.json: invalid JSON`, { cause: error });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const index = parsed as { docs?: unknown };
    let changed = false;
    if (Array.isArray(index.docs)) {
      for (const entry of index.docs) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const doc = entry as Record<string, unknown>;
        for (const key of ['author', 'updatedBy']) {
          const clean = removeOwnSessionId(doc[key]);
          if (clean.changed) {
            doc[key] = clean.value;
            changed = true;
          }
        }
        changed = redactPersistedTextRecord(doc) || changed;
        if (typeof doc.id === 'string' && DOC_ID_RE.test(doc.id)) {
          const content = await readDocContent(roomId, doc as unknown as Doc);
          const redacted = redactSessionIdText(content);
          if (redacted !== content) {
            await writeDocContent(roomId, doc as unknown as Doc, redacted);
            changed = true;
          }
          const bytes = Buffer.byteLength(redacted, 'utf8');
          if (doc.bytes !== bytes) { doc.bytes = bytes; changed = true; }
        }
      }
    }
    if (changed) {
      await atomicWriteJson(target, parsed);
      counts.documents += 1;
    }
  }

  await migrateFiles(
    TICKETS_DIR,
    /^r_[a-z0-9_]+\.json$/,
    (parsed, filename) => {
      let changed = false;
      const tickets = parsed.tickets;
      if (!Array.isArray(tickets)) return false;
      const roomId = filename.slice(0, -'.json'.length);
      const members = roomMembers.get(roomId);
      for (const entry of tickets) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const ticket = entry as Record<string, unknown>;
        for (const key of ['assignee', 'createdBy']) {
          const actor = ticket[key];
          const sessionId = actor && typeof actor === 'object' && !Array.isArray(actor)
            && typeof (actor as Record<string, unknown>).sessionId === 'string'
            ? (actor as Record<string, unknown>).sessionId as string
            : null;
          const clean = removeOwnSessionId(actor);
          if (clean.changed) {
            const currentHandle = sessionId ? members?.get(sessionId) : undefined;
            ticket[key] = currentHandle && clean.value && typeof clean.value === 'object'
              ? { ...(clean.value as Record<string, unknown>), handle: currentHandle }
              : clean.value;
            changed = true;
          }
        }
        if (Array.isArray(ticket.events)) {
          for (const eventEntry of ticket.events) {
            if (!eventEntry || typeof eventEntry !== 'object' || Array.isArray(eventEntry)) continue;
            const event = eventEntry as Record<string, unknown>;
            const actor = event.by;
            const sessionId = actor && typeof actor === 'object' && !Array.isArray(actor)
              && typeof (actor as Record<string, unknown>).sessionId === 'string'
              ? (actor as Record<string, unknown>).sessionId as string
              : null;
            const clean = removeOwnSessionId(actor);
            if (clean.changed) {
              const currentHandle = sessionId ? members?.get(sessionId) : undefined;
              event.by = currentHandle && clean.value && typeof clean.value === 'object'
                ? { ...(clean.value as Record<string, unknown>), handle: currentHandle }
                : clean.value;
              changed = true;
            }
          }
        }
      }
      return redactPersistedTextRecord(parsed) || changed;
    },
    'tickets',
  );

  await migrateFiles(
    APPROVALS_DIR,
    /^r_[a-z0-9_]+\.json$/,
    (parsed) => {
      let changed = false;
      const approvals = parsed.approvals;
      if (!Array.isArray(approvals)) return false;
      for (const entry of approvals) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const approval = entry as Record<string, unknown>;
        // Keep requestedBy.sessionId intact, including departed members: the
        // approval authorization and routing behavior owns this internal value.
        // Assignee session ids are not used operationally; assignments resolve
        // from the current roster by handle. Remove only if present.
        const clean = removeOwnSessionId(approval.assignee);
        if (clean.changed) {
          approval.assignee = clean.value;
          changed = true;
        }
        // inquiry.decision.value is free text; approval decision values are
        // the approve/deny enum and inquiry-group uses a generated summary.
        if (approval.kind === 'inquiry' && approval.decision && typeof approval.decision === 'object'
          && !Array.isArray(approval.decision)) {
          const decision = approval.decision as Record<string, unknown>;
          if (typeof decision.value === 'string') {
            const redacted = redactSessionIdText(decision.value);
            changed = redacted !== decision.value || changed;
            decision.value = redacted;
          }
        }
      }
      return redactPersistedTextRecord(parsed) || changed;
    },
    'approvals',
  );
  return counts;
}

async function migrateLegacySessionIdMetadata(): Promise<void> {
  const messageFiles = await migrateMessageAuthorSessionIds();
  await acquireLock();
  let actors: Awaited<ReturnType<typeof migrateLegacyActorMetadata>>;
  try {
    actors = await migrateLegacyActorMetadata();
  } finally {
    await releaseLock();
  }
  const changed = messageFiles + actors.documents + actors.tickets + actors.approvals;
  if (changed) {
    console.log(`Agent Rooms: migrated legacy session id metadata in ${changed} persisted files (messages ${messageFiles}, docs ${actors.documents}, tickets ${actors.tickets}, approvals ${actors.approvals}).`);
  }
}

async function appendMessage(roomId: string, message: Message): Promise<void> {
  await withMessageFileLock(roomId, async () => {
    await ensureDirs();
    const safe = stripMessageAuthorSessionId(message).message as Message;
    assertNoSessionIdText(safe.text, 'Message text');
    redactPersistedTextRecord(safe as unknown as Record<string, unknown>);
    await fs.appendFile(roomFile(roomId), `${JSON.stringify(safe)}\n`, 'utf8');
  });
}

async function readMessages(roomId: string): Promise<Message[]> {
  try {
    const raw = await fs.readFile(roomFile(roomId), 'utf8');
    const messages: Message[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        const { message: sanitized } = stripMessageAuthorSessionId(parsed);
        if (sanitized && typeof sanitized === 'object') redactPersistedTextRecord(sanitized as Record<string, unknown>);
        const message = sanitized as Message;
        if (message && message.v === VERSION && typeof message.id === 'string') messages.push(message);
      } catch {
        // A half-written line stays skipped; the next append completes normally.
      }
    }
    return messages;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw error;
  }
}

function messageFor(
  room: Room,
  author: Message['author'],
  text: string,
  mentions: string[],
  silent = false,
  topic?: string,
): Message {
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

function humanMentionHandle(room: Room): string | null {
  for (const handle of ['user', 'you', 'human']) {
    if (!room.members.some((member) => member.handle === handle)) return handle;
  }
  return null;
}

function canonicalMention(value: unknown, room: Room): string | null {
  const handle = normalize(value).replace(/^@/, '');
  if (!HANDLE_RE.test(handle)) return null;
  if (HUMAN_ALIASES.has(handle) && !room.members.some((member) => member.handle === handle)) {
    return humanMentionHandle(room) ?? handle;
  }
  return handle;
}

function parseMentions(text: string, explicit: unknown, room: Room): string[] {
  const found = new Set<string>();
  for (const match of String(text).matchAll(/@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g)) {
    const handle = canonicalMention(match[1], room);
    if (handle) found.add(handle);
  }
  if (Array.isArray(explicit)) {
    for (const value of explicit) {
      const handle = canonicalMention(value, room);
      if (handle) found.add(handle);
    }
  }
  return [...found];
}

// A message is addressed to the human when its mentions carry the room's human
// handle, or (for older messages written before the handle existed) when its
// text says @user/@you/@human and no real member owns that handle.
function mentionsUser(message: Message, room: Room): boolean {
  if (message.author.kind !== 'agent') return false;
  const humanHandle = humanMentionHandle(room);
  if (humanHandle && Array.isArray(message.mentions) && message.mentions.some((handle) => normalize(handle) === humanHandle)) {
    return true;
  }
  const members = new Set(room.members.map((member) => member.handle));
  for (const match of String(message.text).matchAll(/@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g)) {
    const handle = normalize(match[1]);
    if (HUMAN_ALIASES.has(handle) && !members.has(handle)) return true;
  }
  return false;
}

function visibleMessages(room: Room, member: Member, messages: Message[]): number {
  return messages.filter((message) => (
    // A notice is a system message the user must see: it counts as unread even
    // though it wakes nobody. Other system events stay out of the unread count.
    (message.author.kind !== 'system' || message.notice === true)
    && message.ts > (member.lastReadAt ?? 0)
    && !(message.author.kind === 'agent' && message.author.handle === member.handle)
  )).length;
}

// ---------------------------------------------------------------------------
// Wake state

let wakeState: WakeState = defaultWakeState();

function readWakeEvents(value: unknown): Record<string, WakeEventRecord> {
  const events: Record<string, WakeEventRecord> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return events;
  for (const [id, raw] of Object.entries(value)) {
    if (!id || id.length > 200) continue;
    const entry = raw as Partial<WakeEventRecord>;
    const at = Number(entry.at);
    const roomId = typeof entry.roomId === 'string' ? entry.roomId : '';
    const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId : '';
    const messageId = typeof entry.messageId === 'string' ? entry.messageId : '';
    const label = typeof entry.label === 'string' ? entry.label : '';
    const state = entry.state;
    if (!Number.isFinite(at) || !roomId || !sessionId || !messageId) continue;
    if (state !== 'pending' && state !== 'held' && state !== 'delivered' && state !== 'failed') continue;
    events[id] = {
      at,
      roomId,
      sessionId,
      messageId,
      label,
      state,
      ...(Number.isFinite(Number(entry.deliveredAt)) ? { deliveredAt: Number(entry.deliveredAt) } : {}),
    };
  }
  return events;
}

function readHostPromptLedger(value: unknown): HostPromptLedger {
  const ledger = defaultHostPromptLedger();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ledger;
  const raw = value as { events?: unknown; lastLimitAt?: unknown; lastLimitUntil?: unknown; probeStep?: unknown };
  if (Array.isArray(raw.events)) {
    for (const entry of raw.events) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const event = entry as { at?: unknown; kind?: unknown; outcome?: unknown };
      const at = Number(event.at);
      const kind = event.kind;
      const outcome = event.outcome;
      if (!Number.isFinite(at) || at <= 0) continue;
      if (kind !== 'agent' && kind !== 'human' && kind !== 'force') continue;
      if (outcome !== 'accepted' && outcome !== 'uncertain') continue;
      ledger.events.push({ at, kind, outcome });
    }
  }
  ledger.events.sort((a, b) => a.at - b.at);
  const cap = WAKE_HOST_PROMPT_LIMIT + 10;
  if (ledger.events.length > cap) ledger.events = ledger.events.slice(-cap);
  const lastLimitAt = Number(raw.lastLimitAt);
  if (Number.isFinite(lastLimitAt) && lastLimitAt > 0) ledger.lastLimitAt = lastLimitAt;
  const lastLimitUntil = Number(raw.lastLimitUntil);
  if (Number.isFinite(lastLimitUntil) && lastLimitUntil > 0) ledger.lastLimitUntil = lastLimitUntil;
  const probeStep = Number(raw.probeStep);
  if (Number.isFinite(probeStep) && probeStep >= 0) ledger.probeStep = Math.floor(probeStep);
  return ledger;
}

function readQuotaNotices(value: unknown): Record<string, QuotaNoticeState> {
  const notices: Record<string, QuotaNoticeState> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return notices;
  for (const [key, raw] of Object.entries(value)) {
    if (!key) continue;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Partial<QuotaNoticeState>;
    if (typeof entry.episode !== 'string' || !entry.episode) continue;
    notices[key] = {
      episode: entry.episode,
      ...(typeof entry.warn80 === 'boolean' ? { warn80: entry.warn80 } : {}),
      ...(typeof entry.full === 'boolean' ? { full: entry.full } : {}),
      ...(typeof entry.recovered === 'boolean' ? { recovered: entry.recovered } : {}),
      ...(typeof entry.at === 'number' && Number.isFinite(entry.at) ? { at: entry.at } : {}),
    };
  }
  return notices;
}

async function loadWakeState(): Promise<void> {
  try {
    const raw = await fs.readFile(WAKE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as WakeState & { budget?: { count?: number } };
    if (!parsed || parsed.v !== VERSION) return;
    const saved = parsed.budget ?? { windowStart: Date.now(), agent: 0, human: 0, force: 0 };
    // v0.1.7 and earlier kept one undifferentiated `count`. Charge it to the
    // agent pool first, so a restart does not hand the user a fresh quota the
    // old window had already spent.
    const split = typeof (saved as { agent?: unknown }).agent === 'number'
      && typeof (saved as { human?: unknown }).human === 'number';
    const legacy = budgetCount((saved as { count?: number }).count, WAKE_TOTAL_CEILING);
    const agent = split ? budgetCount(saved.agent, WAKE_AGENT_LIMIT) : Math.min(legacy, WAKE_AGENT_LIMIT);
    const human = split
      ? budgetCount(saved.human, WAKE_HUMAN_LIMIT)
      : Math.min(Math.max(0, legacy - agent), WAKE_HUMAN_LIMIT);
    // 0.3.0 state has no force pool; it starts at zero without resetting the
    // hourly window the other two pools already share.
    const force = split ? budgetCount((saved as { force?: unknown }).force, WAKE_FORCE_LIMIT) : 0;
    // 0.3.1 state has no per-room agent counts; an empty map means every room
    // starts this window at zero instead of the load failing.
    const rooms = readCountRecord((saved as { rooms?: unknown }).rooms);
    const notices: Record<string, WakeNotice> = {};
    if (parsed.notices && typeof parsed.notices === 'object') {
      for (const [key, value] of Object.entries(parsed.notices)) {
        const entry = value as { at?: unknown; pool?: unknown; count?: unknown };
        if (!entry || typeof entry !== 'object') continue;
        const at = Number(entry.at);
        const pool = entry.pool;
        if (!Number.isFinite(at) || (pool !== 'agent' && pool !== 'human' && pool !== 'force')) continue;
        const eventId = typeof (entry as { eventId?: unknown }).eventId === 'string'
          ? (entry as { eventId: string }).eventId
          : undefined;
        notices[key] = {
          at,
          pool,
          count: Math.max(0, Math.floor(Number(entry.count) || 0)),
          ...(eventId ? { eventId } : {}),
        };
      }
    }
    const events = readWakeEvents(parsed.events);
    const savedMetrics = parsed.metrics;
    const metricsStart = Number(savedMetrics?.windowStart) || Date.now();
    const metrics = savedMetrics && Date.now() - metricsStart < WAKE_METRICS_WINDOW_MS
      ? {
        windowStart: metricsStart,
        byRoom: readCountRecord(savedMetrics.byRoom),
        bySession: readCountRecord(savedMetrics.bySession),
        byReason: readCountRecord(savedMetrics.byReason),
      }
      : emptyWakeMetrics();
    wakeState = {
      v: VERSION,
      budget: {
        windowStart: Number(saved.windowStart) || Date.now(),
        agent,
        human,
        force,
        rooms,
      },
      cursors: parsed.cursors && typeof parsed.cursors === 'object' ? parsed.cursors : {},
      skipped: Number(parsed.skipped) || 0,
      pending: parsed.pending && typeof parsed.pending === 'object' ? parsed.pending : {},
      notices,
      events,
      metrics,
      limits: defaultWakeLimits(),
      hostPrompt: readHostPromptLedger(parsed.hostPrompt),
      quotaNotices: readQuotaNotices(parsed.quotaNotices),
      ...(parsed.quota && typeof parsed.quota === 'object' && !Array.isArray(parsed.quota)
        ? { quota: parsed.quota as QuotaSnapshot }
        : {}),
    };
    if (WAKE_AGENT_MODE === 'off') await clearLegacyAgentPending();
    // Drop entries that already slid out of the window before anything reads
    // the ledger. A later view or flush writes the pruned state back to disk.
    pruneHostPromptEvents(Date.now());
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn('Agent Rooms: could not read wake state:', error);
    }
  }
}

function ticketMember(room: Room, actor: { handle?: string; sessionId?: string | null } | null | undefined): Member | null {
  if (!actor) return null;
  return room.members.find((member) => (
    (actor.handle && member.handle === actor.handle)
    || (actor.sessionId && member.sessionId === actor.sessionId)
  )) ?? null;
}

// 0.3.x queued agent-authored room messages for extension delivery. In the
// default 0.4.0 mode, remove only those wake refs on load; the room messages
// themselves and all user-authored pending refs remain intact. Unknown refs
// are retained conservatively because their origin cannot be established.
async function clearLegacyAgentPending(): Promise<void> {
  const pending = wakeState.pending;
  if (!pending) return;
  const messagesByRoom = new Map<string, Map<string, Message>>();
  const roomIds = new Set(Object.values(pending).flatMap((refs) => (
    Array.isArray(refs) ? refs.map((ref) => ref.roomId).filter((id): id is string => typeof id === 'string') : []
  )));
  for (const roomId of roomIds) {
    const messages = await readMessages(roomId);
    messagesByRoom.set(roomId, new Map(messages.map((message) => [message.id, message])));
  }
  let removed = 0;
  for (const [sessionId, refs] of Object.entries(pending)) {
    if (!Array.isArray(refs)) continue;
    const kept = refs.filter((ref) => {
      const author = messagesByRoom.get(ref.roomId)?.get(ref.id)?.author;
      if (author?.kind !== 'agent') return true;
      removed += 1;
      return false;
    });
    if (kept.length) pending[sessionId] = kept;
    else delete pending[sessionId];
  }
  if (removed) {
    console.warn(`Agent Rooms: wake.agentMode=off cleared ${removed} legacy agent pending wake ref(s); user and unknown refs were preserved.`);
    await flushWakeState();
  }
}

// Rooms that already exist when the service starts are seeded at their newest
// message so a restart does not wake every member for old history. A room that
// appears later is new to this process and is read from the start, so its
// first messages (and the first mentions in them) are not lost.
async function seedExistingCursors(): Promise<void> {
  try {
    const store = await readStore();
    let changed = false;
    for (const room of store.rooms) {
      if (wakeState.cursors[room.id]) continue;
      const messages = await readMessages(room.id);
      const last = messages[messages.length - 1];
      wakeState.cursors[room.id] = { lastId: last?.id ?? '', lastTs: last?.ts ?? 0 };
      changed = true;
    }
    if (changed) await flushWakeState();
  } catch (error) {
    console.warn('Agent Rooms: could not seed wake cursors:', error);
  }
}

// Wakes that were scheduled before the last shutdown are resumed here: the
// cursor already moved past them, so without this the mention would be lost.
// One timer per session is enough: delivery resolves every ref that is still
// pending for that session, so a restart naturally merges old batches.
async function restorePendingWakes(): Promise<void> {
  const pending = wakeState.pending;
  if (!pending) return;
  let changed = false;
  for (const [sessionId, refs] of Object.entries(pending)) {
    if (!Array.isArray(refs) || !refs.length) {
      delete pending[sessionId];
      changed = true;
      continue;
    }
    // An entry that already used every automatic attempt, or whose prompt the
    // host accepted without starting the target, stays visible but is not
    // retried by a restart; a new mention sends only its own messages, and only
    // Wake now resends a held prompt. A mixed batch still restores the refs
    // that have attempts left.
    const eligible = refs.some((ref) => !ref.hold && (Number(ref.attempts) || 0) <= MAX_WAKE_ATTEMPTS);
    if (!eligible) continue;
    armWake(sessionId, RESTORE_WAKE_DELAY_MS, 'agent');
  }
  if (changed) await flushWakeState();
}

let saveChain: Promise<void> = Promise.resolve();
let saveTimer: NodeJS.Timeout | null = null;

function flushWakeState(): Promise<void> {
  // Serialize inside the chain: a snapshot taken at call time can be older than
  // a later mutation (the queue notice and its dedupe record are separate
  // updates), and writing it last would silently drop that record.
  saveChain = saveChain.then(async () => {
    const now = Date.now();
    pruneHostPromptEvents(now);
    wakeState.quota = quotaSnapshotFor({ now });
    const payload = JSON.stringify(wakeState, null, 2);
    await ensureDirs();
    await atomicWriteFile(WAKE_FILE, payload);
  }).catch((error) => {
    console.warn('Agent Rooms: could not save wake state:', error);
  });
  return saveChain;
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushWakeState();
  }, 400);
}

// ---------------------------------------------------------------------------
// Host prompt ledger
//
// OpenChamber caps the extension's prompts in a shared sliding window. The
// ledger records each host send attempt so preflight can queue before making
// another call, and a 429 can release the temporary reservation. The window
// length and limit come from wakeState.limits (env > config.json > default).

const hostPromptReservations = new Map<number, HostPromptLedgerEvent>();
let nextHostPromptReservationId = 0;

function hostPromptLimit(): number {
  const value = wakeState.limits?.hostPromptLimit;
  return Number.isInteger(value) && (value as number) >= HOST_PROMPT_LIMIT_MIN && (value as number) <= HOST_PROMPT_LIMIT_MAX
    ? value as number
    : WAKE_HOST_PROMPT_LIMIT;
}

function hostPromptWindow(): number {
  const value = wakeState.limits?.hostPromptWindowMs;
  return Number.isInteger(value) && (value as number) >= HOST_PROMPT_WINDOW_MIN && (value as number) <= HOST_PROMPT_WINDOW_MAX
    ? value as number
    : WAKE_HOST_PROMPT_WINDOW_MS;
}

function ensureHostPromptLedger(): HostPromptLedger {
  if (!wakeState.hostPrompt || typeof wakeState.hostPrompt !== 'object') {
    wakeState.hostPrompt = defaultHostPromptLedger();
  }
  if (!Array.isArray(wakeState.hostPrompt.events)) wakeState.hostPrompt.events = [];
  return wakeState.hostPrompt;
}

function pruneHostPromptEvents(now = Date.now()): boolean {
  const ledger = ensureHostPromptLedger();
  const before = ledger.events;
  const cutoff = now - hostPromptWindow();
  let next = before.filter((event) => event.at > cutoff);
  const cap = hostPromptLimit() + 10;
  if (next.length > cap) next = next.slice(next.length - cap);
  if (next.some((event, index) => index > 0 && event.at < next[index - 1].at)) {
    next = [...next].sort((a, b) => a.at - b.at);
  }
  const changed = next.length !== before.length || next.some((event, index) => event !== before[index]);
  if (changed) ledger.events = next;
  return changed;
}

function pruneHostPrompt(now = Date.now()): void {
  if (pruneHostPromptEvents(now)) scheduleSave();
}

function hostPromptUsed(now = Date.now()): number {
  pruneHostPrompt(now);
  return ensureHostPromptLedger().events.length;
}

// The earliest moment a full window frees one slot. Returns null while the
// ledger itself has room (a 429 probe backoff is tracked separately).
function hostPromptNextAt(now = Date.now()): number | null {
  pruneHostPrompt(now);
  const events = ensureHostPromptLedger().events;
  const limit = hostPromptLimit();
  if (events.length < limit) return null;
  const index = Math.max(0, events.length - limit);
  return events[index].at + hostPromptWindow() + HOST_PROMPT_MARGIN_MS;
}

// Effective retry time: the ledger's exact slot release when full, otherwise a
// 429 probe backoff still in force when the ledger looked incomplete.
function hostPromptRetryAt(now = Date.now()): number | null {
  const next = hostPromptNextAt(now);
  if (next !== null) return next;
  const until = ensureHostPromptLedger().lastLimitUntil;
  return typeof until === 'number' && until > now ? until : null;
}

function hostPromptLimited(now = Date.now()): boolean {
  return hostPromptRetryAt(now) !== null;
}

function hostPromptView(now = Date.now()) {
  const ledger = ensureHostPromptLedger();
  pruneHostPrompt(now);
  const events = ledger.events;
  const used = events.length;
  const limit = hostPromptLimit();
  const windowMs = hostPromptWindow();
  let nextAt: number | null = null;
  if (used >= limit) {
    const index = Math.max(0, used - limit);
    nextAt = events[index].at + windowMs + HOST_PROMPT_MARGIN_MS;
  } else if ((ledger.lastLimitUntil ?? 0) > now) {
    nextAt = ledger.lastLimitUntil as number;
  }
  return {
    used,
    limit,
    windowMs,
    nextAt,
    resetAt: used > 0 ? events[used - 1].at + windowMs : null,
    limited: nextAt !== null,
    observedLimitAt: ledger.lastLimitAt ?? null,
  };
}

// Synchronously take a temporary ledger slot before any await that leads to
// host.sessions.send. Node's single thread makes this the no-oversubscription
// gate. `allowOverLimit` is only for the manual Wake now probe (one call).
function reserveHostPrompt(kind: WakeKind, options: { allowOverLimit?: boolean } = {}): HostPromptReservation | null {
  const now = Date.now();
  pruneHostPrompt(now);
  if (!options.allowOverLimit && hostPromptLimited(now)) return null;
  const ledger = ensureHostPromptLedger();
  const event: HostPromptLedgerEvent = { at: now, kind, outcome: 'uncertain' };
  ledger.events.push(event);
  if (ledger.events.length > 1 && ledger.events[ledger.events.length - 2].at > now) {
    ledger.events.sort((a, b) => a.at - b.at);
  }
  nextHostPromptReservationId += 1;
  hostPromptReservations.set(nextHostPromptReservationId, event);
  scheduleSave();
  return {
    reservationId: nextHostPromptReservationId,
    at: now,
    kind,
    allowOverLimit: Boolean(options.allowOverLimit),
  };
}

// accepted: keep the slot (the host accepted the call); limit: release the
// temporary slot and start the 429 backoff/exact nextAt; keep-uncertain: keep
// the slot conservatively for a non-429 error; drop: release without a 429
// (NOT_GRANTED/DISABLED never reached the host's prompt accounting).
function settleHostPrompt(
  reservation: HostPromptReservation,
  outcome: 'accepted' | 'limit' | 'keep-uncertain' | 'drop',
  now = Date.now(),
): number | null {
  const ledger = ensureHostPromptLedger();
  const event = hostPromptReservations.get(reservation.reservationId) ?? null;
  hostPromptReservations.delete(reservation.reservationId);
  const release = () => {
    if (!event) return;
    const index = ledger.events.indexOf(event);
    if (index >= 0) ledger.events.splice(index, 1);
  };
  if (outcome === 'keep-uncertain') {
    scheduleSave();
    return hostPromptRetryAt(now);
  }
  if (outcome === 'accepted') {
    if (event) event.outcome = 'accepted';
    delete ledger.probeStep;
    delete ledger.lastLimitUntil;
    pruneHostPromptEvents(now);
    scheduleSave();
    return hostPromptRetryAt(now);
  }
  release();
  if (outcome === 'drop') {
    scheduleSave();
    return hostPromptRetryAt(now);
  }
  pruneHostPromptEvents(now);
  ledger.lastLimitAt = now;
  const exact = hostPromptNextAt(now);
  if (exact !== null) {
    ledger.lastLimitUntil = exact;
  } else {
    const step = Math.max(0, Math.floor(Number(ledger.probeStep) || 0));
    const backoff = Math.min(HOST_PROMPT_PROBE_MAX_MS, HOST_PROMPT_PROBE_BASE_MS * 2 ** step);
    ledger.probeStep = step + 1;
    ledger.lastLimitUntil = now + backoff;
  }
  scheduleSave();
  return hostPromptRetryAt(now);
}

// ---------------------------------------------------------------------------
// Durable pending wakes
//
// The scan advances the room cursor, so a mention that was scheduled but not
// delivered (the 2 s debounce, a host refusal, a restart) would otherwise be
// lost. Each target session keeps the message ids it still owes a prompt for;
// an entry is removed only after `sessions.send` succeeds.

const MAX_PENDING_PER_SESSION = 50;
const MAX_WAKE_ATTEMPTS = 5;
const RESTORE_WAKE_DELAY_MS = 750;
// Delivered and held event ids stay long enough to absorb a duplicate click or
// a repeated scan while keeping wake-state.json bounded.
const MAX_WAKE_EVENTS = 1_000;
const WAKE_EVENT_KEEP_MS = 7 * 24 * 60 * 60 * 1_000;
const refKey = (ref: { roomId: string; id: string }) => `${ref.roomId}|${ref.id}`;

function rememberPending(sessionId: string, message: Message): void {
  if (!wakeState.pending) wakeState.pending = {};
  const list = wakeState.pending[sessionId] ?? (wakeState.pending[sessionId] = []);
  const key = refKey(message);
  if (list.some((ref) => refKey(ref) === key)) return;
  const event = message.systemWake;
  list.push({
    roomId: message.roomId,
    id: message.id,
    attempts: 0,
    ...(event ? { eventId: event.id, event: event.label } : {}),
  });
  if (list.length > MAX_PENDING_PER_SESSION) list.splice(0, list.length - MAX_PENDING_PER_SESSION);
  scheduleSave();
}

function forgetPending(sessionId: string, messages: Message[]): boolean {
  const list = wakeState.pending?.[sessionId];
  if (!list) return false;
  const keys = new Set(messages.map(refKey));
  const next = list.filter((ref) => !keys.has(refKey(ref)));
  if (next.length === list.length) return false;
  if (next.length) wakeState.pending![sessionId] = next;
  else delete wakeState.pending![sessionId];
  return true;
}

function bumpAttempts(sessionId: string, messages: Message[]): number {
  const list = wakeState.pending?.[sessionId];
  if (!list) return MAX_WAKE_ATTEMPTS + 1;
  const keys = new Set(messages.map(refKey));
  let attempts = 0;
  for (const ref of list) {
    if (!keys.has(refKey(ref))) continue;
    ref.attempts += 1;
    attempts = Math.max(attempts, ref.attempts);
  }
  return attempts;
}

// The cause of a queued ref travels with the pending record, so a panel
// refresh or a service restart still explains why the mention is waiting.
function setPendingReason(
  sessionId: string,
  messages: Message[],
  reason: WakeQueueReason | undefined,
  now = Date.now(),
): void {
  const list = wakeState.pending?.[sessionId];
  if (!list || !messages.length) return;
  const keys = new Set(messages.map(refKey));
  let changed = false;
  for (const ref of list) {
    if (!keys.has(refKey(ref))) continue;
    if (reason) {
      if (ref.reason !== reason) {
        ref.reason = reason;
        changed = true;
      }
      if (ref.queuedAt === undefined) {
        ref.queuedAt = now;
        changed = true;
      }
    } else {
      if (ref.reason !== undefined) {
        delete ref.reason;
        changed = true;
      }
      if (ref.queuedAt !== undefined) {
        delete ref.queuedAt;
        changed = true;
      }
    }
  }
  if (changed) scheduleSave();
}

function pruneWakeEvents(now = Date.now()): void {
  const events = wakeState.events;
  if (!events) return;
  let changed = false;
  for (const [id, event] of Object.entries(events)) {
    if ((event.state === 'delivered' || event.state === 'failed') && now - event.at > WAKE_EVENT_KEEP_MS) {
      delete events[id];
      changed = true;
    }
  }
  const remaining = Object.entries(events);
  if (remaining.length > MAX_WAKE_EVENTS) {
    // Keep every pending/held record: dropping one would let its message be
    // registered again and woken twice. Only settle the oldest finished ids.
    const finished = remaining
      .filter(([, event]) => event.state === 'delivered' || event.state === 'failed')
      .sort((a, b) => a[1].at - b[1].at);
    const drop = Math.min(finished.length, remaining.length - MAX_WAKE_EVENTS);
    for (const [id] of finished.slice(0, drop)) {
      delete events[id];
      changed = true;
    }
  }
  if (changed) scheduleSave();
}

// The event registry follows the actual send outcome: delivered clears the
// idempotency entry for automatic delivery, held keeps it owed for Wake now,
// and failed still leaves the pending ref recoverable by hand.
function setWakeEventState(messages: Message[], state: WakeEventState): void {
  if (!wakeState.events) return;
  const now = Date.now();
  let changed = false;
  for (const message of messages) {
    const event = message.systemWake;
    if (!event) continue;
    const record = wakeState.events[event.id];
    if (!record) continue;
    if (record.state === state && (state !== 'delivered' || record.deliveredAt)) continue;
    record.state = state;
    if (state === 'delivered') record.deliveredAt = now;
    else delete record.deliveredAt;
    changed = true;
  }
  if (changed) scheduleSave();
}

// A hold is not an attempt: the host took the prompt, so re-sending it could
// only duplicate it. The messages stay visible and owed until someone acts.
function setPendingHold(sessionId: string, messages: Message[], hold: boolean): void {
  const list = wakeState.pending?.[sessionId];
  if (!list) return;
  const keys = new Set(messages.map(refKey));
  let changed = false;
  for (const ref of list) {
    if (!keys.has(refKey(ref)) || Boolean(ref.hold) === hold) continue;
    if (hold) ref.hold = true;
    else delete ref.hold;
    changed = true;
  }
  if (changed) {
    setWakeEventState(messages, hold ? 'held' : 'pending');
    scheduleSave();
  }
}

// Resolves everything the session still owes a prompt for. Delivery always
// re-reads this list, so messages that arrived while an earlier send was in
// flight — or while the budget was exhausted — go out together instead of as
// one prompt each.
async function resolvePending(sessionId: string): Promise<{ messages: Message[]; refs: PendingRef[] }> {
  const refs = [...(wakeState.pending?.[sessionId] ?? [])];
  if (!refs.length) return { messages: [], refs: [] };
  const cache = new Map<string, Message[]>();
  const messages: Message[] = [];
  const kept: PendingRef[] = [];
  const owed: PendingRef[] = [];
  for (const ref of refs) {
    let list = cache.get(ref.roomId);
    if (!list) {
      list = await readMessages(ref.roomId);
      cache.set(ref.roomId, list);
    }
    const message = list.find((entry) => entry.id === ref.id);
    if (!message) continue;
    // A held prompt stays owed and visible, but is left out of every automatic
    // send so a slow session cannot collect a duplicate. Wake now clears the
    // hold before it calls here.
    kept.push(ref);
    if (ref.hold) continue;
    messages.push(message);
    owed.push(ref);
  }
  if (kept.length !== refs.length) {
    if (kept.length) wakeState.pending![sessionId] = kept;
    else delete wakeState.pending![sessionId];
    scheduleSave();
  }
  messages.sort((a, b) => a.ts - b.ts);
  return { messages, refs: owed };
}

function refundBudget(windowStart: number, kind: WakeKind): void {
  if (wakeState.budget.windowStart !== windowStart) return;
  if (wakeState.budget[kind] <= 0) return;
  wakeState.budget[kind] -= 1;
  scheduleSave();
}

function wakeWindowExpired(now = Date.now()): boolean {
  return now - wakeState.budget.windowStart >= WAKE_WINDOW_MS;
}

function resetWakeWindow(now: number): void {
  const budget = wakeState.budget;
  budget.windowStart = now;
  budget.agent = 0;
  budget.human = 0;
  budget.force = 0;
  budget.rooms = {};
}

function roomAgentUsed(roomId: string): number {
  if (wakeWindowExpired()) return 0;
  return budgetCount(wakeState.budget.rooms?.[roomId], WAKE_ROOM_COUNT_MAX);
}

function roomAgentFull(roomId: string): boolean {
  return WAKE_ROOM_LIMIT > 0 && roomAgentUsed(roomId) >= WAKE_ROOM_LIMIT;
}

// Called only for agent deliveries that are about to be sent. A room is
// charged once per prompt that carries its messages, not once per message.
function takeRoomAgentBudgets(roomIds: string[]): void {
  const budget = wakeState.budget;
  if (!budget.rooms) budget.rooms = {};
  for (const roomId of new Set(roomIds)) {
    budget.rooms[roomId] = budgetCount(budget.rooms[roomId], WAKE_ROOM_COUNT_MAX) + 1;
  }
  scheduleSave();
}

function refundRoomAgentBudgets(windowStart: number, roomIds: string[]): void {
  if (wakeState.budget.windowStart !== windowStart) return;
  const rooms = wakeState.budget.rooms;
  if (!rooms) return;
  let changed = false;
  for (const roomId of new Set(roomIds)) {
    const used = budgetCount(rooms[roomId], WAKE_ROOM_COUNT_MAX);
    if (used <= 0) continue;
    if (used === 1) delete rooms[roomId];
    else rooms[roomId] = used - 1;
    changed = true;
  }
  if (changed) scheduleSave();
}

function activeMetrics(now = Date.now()): WakeMetrics {
  if (!wakeState.metrics || now - wakeState.metrics.windowStart >= WAKE_METRICS_WINDOW_MS) {
    wakeState.metrics = { ...emptyWakeMetrics(), windowStart: now };
    scheduleSave();
  }
  return wakeState.metrics;
}

function bumpMetric(counts: WakeMetricCounts, key: string, by = 1): void {
  counts[key] = (counts[key] ?? 0) + by;
}

// 24-hour observability only: the scheduler's outcome by room, session and
// reason. It never gates a wake. Persisted in wake-state.json and exposed in
// GET /state as wake.metrics; no panel or Hub UI depends on it.
function recordWakeMetric(roomIds: string[], sessionId: string | null, reason: string): void {
  const metrics = activeMetrics();
  for (const roomId of new Set(roomIds)) {
    if (roomId) bumpMetric(metrics.byRoom, roomId);
  }
  if (sessionId) bumpMetric(metrics.bySession, sessionId);
  bumpMetric(metrics.byReason, reason);
  scheduleSave();
}

function metricsView(): WakeMetrics {
  return activeMetrics();
}

function poolLimit(kind: WakeKind): number {
  return kind === 'human'
    ? WAKE_HUMAN_LIMIT
    : kind === 'force'
      ? WAKE_FORCE_LIMIT
      : WAKE_AGENT_LIMIT;
}

function budgetView() {
  const now = Date.now();
  const expired = wakeWindowExpired(now);
  const agent = expired ? 0 : wakeState.budget.agent;
  const human = expired ? 0 : wakeState.budget.human;
  const force = expired ? 0 : wakeState.budget.force;
  const rooms = expired ? {} : { ...(wakeState.budget.rooms ?? {}) };
  const total = agent + human + force;
  return {
    windowStart: expired ? now : wakeState.budget.windowStart,
    resetAt: expired ? now + WAKE_WINDOW_MS : wakeState.budget.windowStart + WAKE_WINDOW_MS,
    skipped: wakeState.skipped,
    agent: { used: agent, limit: WAKE_AGENT_LIMIT },
    human: { used: human, limit: WAKE_HUMAN_LIMIT },
    force: { used: force, limit: WAKE_FORCE_LIMIT },
    // Per-room agent usage in the same hourly window. The panel does not need
    // it yet; state and tests use it to explain a room-budget queue.
    agentRooms: { limit: WAKE_ROOM_LIMIT, used: rooms },
    total: { used: total, limit: WAKE_TOTAL_CEILING },
    // Kept beside the pools so an older panel still shows a sane number.
    used: total,
    limit: WAKE_TOTAL_CEILING,
  };
}

function canTakeBudget(kind: WakeKind): boolean {
  const now = Date.now();
  if (wakeWindowExpired(now)) resetWakeWindow(now);
  return wakeState.budget[kind] < poolLimit(kind);
}

function takeBudget(kind: WakeKind): boolean {
  const now = Date.now();
  const budget = wakeState.budget;
  if (wakeWindowExpired(now)) resetWakeWindow(now);
  // Only this pool gates this delivery. There is deliberately no shared total
  // test: a full agent pool must never block the human or force pool, and vice
  // versa. The room quota is checked only for agent wakes, before this call.
  if (budget[kind] >= poolLimit(kind)) {
    wakeState.skipped += 1;
    scheduleSave();
    return false;
  }
  budget[kind] += 1;
  scheduleSave();
  return true;
}

// ---------------------------------------------------------------------------
// Waking

type WakeTimer = { timer: NodeJS.Timeout; dueAt: number; kind: WakeKind; roomBlocked?: boolean; hostBlocked?: boolean };

// One timer per target session. A human mention shortens an agent coalescing
// window, so the user's @ is never queued behind agent chatter.
const wakeTimers = new Map<string, WakeTimer>();
const delivering = new Set<string>();

function armWake(
  sessionId: string,
  delay: number,
  kind: WakeKind,
  options: { roomBlocked?: boolean; hostBlocked?: boolean; dueAt?: number } = {},
): void {
  const existing = wakeTimers.get(sessionId);
  const wait = Math.max(0, delay);
  if (existing) {
    const remaining = existing.dueAt - Date.now();
    if (kind === 'agent') {
      // While the host prompt window is full, pure agent chatter only merges
      // into pending: it must not pull the timer ahead of the earliest slot.
      if (existing.hostBlocked) return;
      // Agent chatter keeps its coalescing window, but a session held for one
      // room's quota must not delay a newer mention from another room until
      // the hourly reset. A new mention may shorten a room-blocked timer.
      if (!existing.roomBlocked) return;
      if (wait >= remaining) return;
    } else if (remaining <= WAKE_DEBOUNCE_MS) {
      // A human or force wake jumps ahead of an agent coalescing window and
      // may also probe earlier than a host-limit timer (never on its own when
      // the preflight still sees a full ledger).
      return;
    }
    clearTimeout(existing.timer);
  }
  const dueAt = options.dueAt ?? (Date.now() + wait);
  const timer = setTimeout(() => {
    wakeTimers.delete(sessionId);
    void deliverWake(sessionId, { hintKind: kind });
  }, Math.max(0, dueAt - Date.now()));
  timer.unref?.();
  wakeTimers.set(sessionId, {
    timer,
    dueAt,
    kind,
    ...(options.roomBlocked ? { roomBlocked: true } : {}),
    ...(options.hostBlocked ? { hostBlocked: true } : {}),
  });
}

function disarmWake(sessionId: string): void {
  const existing = wakeTimers.get(sessionId);
  if (!existing) return;
  clearTimeout(existing.timer);
  wakeTimers.delete(sessionId);
}

// ---------------------------------------------------------------------------
// "Why was I not woken?" notices
//
// Every queued mention leaves one system message in the room: author.kind is
// system, but notice:true makes it count as unread and show up in the panel and
// the Hub. silent:true and mentions:[] keep it from waking anyone. The same
// room and pool get at most one notice per ten minutes, persisted in
// wake-state.json so a restart neither repeats nor forgets it.

type WakeQueueReason = 'agent-budget' | 'human-budget' | 'force-budget' | 'room-budget' | 'host-limit' | 'recipient-limit' | 'send-failed';

const POOL_LABEL: Record<WakeKind, string> = { agent: 'agent', human: 'human', force: 'force' };

function reasonForPool(kind: WakeKind): WakeQueueReason {
  return `${kind}-budget` as WakeQueueReason;
}

function formatNoticeClock(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function pendingMessageCount(roomId: string): number {
  const ids = new Set<string>();
  for (const refs of Object.values(wakeState.pending ?? {})) {
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) if (ref.roomId === roomId) ids.add(ref.id);
  }
  return ids.size;
}

function roomHasPending(roomId: string): boolean {
  for (const refs of Object.values(wakeState.pending ?? {})) {
    if (Array.isArray(refs) && refs.some((ref) => ref.roomId === roomId)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Quota snapshot (desensitized counts, times and state enums only)
//
// Single source for the panel/plugin views and the wake prompt tail: derived
// from the hourly budget view, the host sliding-window ledger, pending refs and
// effective limits. It must never carry a session id, room name, message body or
// path; the persisted copy lives in wake-state.json as `quota`.

const QUOTA_GUIDANCE_TEXT = '紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；房间保留工单/文档记录。';
const QUOTA_OFF_GUIDANCE_TEXT = '宿主额度留给用户，agent 协作请走私聊；如用户额度紧张可稍候重试。';

function makeQuotaPool(used: number, limit: number): QuotaPool {
  const safeUsed = Math.max(0, Math.floor(Number(used) || 0));
  const safeLimit = Math.max(0, Math.floor(Number(limit) || 0));
  const remaining = safeLimit > 0 ? Math.max(0, safeLimit - safeUsed) : 0;
  const percent = safeLimit > 0 ? Math.min(100, Math.round((safeUsed / safeLimit) * 100)) : 0;
  return {
    used: safeUsed,
    limit: safeLimit,
    remaining,
    percent,
    full: safeLimit > 0 && safeUsed >= safeLimit,
  };
}

function quotaSnapshotFor(options: {
  roomIds?: string[];
  excludePending?: { sessionId: string; keys: Set<string> };
  now?: number;
} = {}): QuotaSnapshot {
  const now = options.now ?? Date.now();
  const view = budgetView();
  const host = hostPromptView(now);
  const rawWarn = Number(wakeState.limits?.quotaWarnPercent);
  const warnPercent = Number.isInteger(rawWarn) && rawWarn >= 1 && rawWarn <= 100
    ? rawWarn
    : QUOTA_WARN_PERCENT;
  const scope = options.roomIds ? new Set(options.roomIds) : null;
  const exclude = options.excludePending;

  type RoomQueue = {
    mentions: number;
    nextAt: number | null;
    reasons: Set<string>;
    hostReason: boolean;
  };
  const roomQueues = new Map<string, RoomQueue>();
  let queuedMentions = 0;
  let queuedNextAt: number | null = null;
  let queuedHostReason = false;

  for (const [sessionId, refs] of Object.entries(wakeState.pending ?? {})) {
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      if (!ref || typeof ref.roomId !== 'string') continue;
      if (scope && !scope.has(ref.roomId)) continue;
      if (exclude && exclude.sessionId === sessionId && exclude.keys.has(`${ref.roomId}|${ref.id}`)) continue;
      const timerDue = wakeTimers.get(sessionId)?.dueAt ?? null;
      const isHostReason = ref.reason === 'host-limit';
      if (isHostReason) queuedHostReason = true;
      let nextAt: number | null;
      if (isHostReason) nextAt = host.nextAt ?? timerDue;
      else if (timerDue !== null) nextAt = timerDue;
      else if (!ref.hold) nextAt = view.resetAt;
      else nextAt = null;
      queuedMentions += 1;
      if (nextAt !== null) {
        queuedNextAt = queuedNextAt === null ? nextAt : Math.min(queuedNextAt, nextAt);
      }
      let entry = roomQueues.get(ref.roomId);
      if (!entry) {
        entry = { mentions: 0, nextAt: null, reasons: new Set(), hostReason: false };
        roomQueues.set(ref.roomId, entry);
      }
      entry.mentions += 1;
      if (ref.reason) entry.reasons.add(ref.reason);
      if (isHostReason) entry.hostReason = true;
      if (nextAt !== null) {
        entry.nextAt = entry.nextAt === null ? nextAt : Math.min(entry.nextAt, nextAt);
      }
    }
  }

  const roomIds = new Set<string>();
  for (const id of knownRoomIds) roomIds.add(id);
  for (const id of Object.keys(view.agentRooms?.used ?? {})) roomIds.add(id);
  for (const id of roomQueues.keys()) roomIds.add(id);
  if (scope) {
    for (const id of [...roomIds]) if (!scope.has(id)) roomIds.delete(id);
  }

  const rooms: NonNullable<QuotaSnapshot['rooms']> = {};
  const roomEntries: NonNullable<QuotaSnapshot['rooms']>[string][] = [];
  for (const roomId of [...roomIds].sort()) {
    const roomUsed = Math.max(0, Math.floor(Number(view.agentRooms?.used?.[roomId]) || 0));
    const agentPool = makeQuotaPool(roomUsed, view.agentRooms.limit);
    const queuedRoom = roomQueues.get(roomId);
    const reasons = [...(queuedRoom?.reasons ?? [])].sort();
    const mentions = queuedRoom?.mentions ?? 0;
    let level: 'ok' | 'warn' | 'full' | 'host-limit' = 'ok';
    if (queuedRoom?.hostReason || (host.limited && mentions > 0)) level = 'host-limit';
    else if (agentPool.full) level = 'full';
    else if (agentPool.limit > 0 && roomUsed * 100 >= warnPercent * agentPool.limit) level = 'warn';
    else if (mentions > 0) level = 'warn';
    const entry = {
      roomId,
      agent: agentPool,
      queued: {
        mentions,
        nextAt: queuedRoom?.nextAt ?? null,
        reasons,
      },
      level,
    };
    rooms[roomId] = entry;
    roomEntries.push(entry);
  }

  const pools = {
    agent: makeQuotaPool(view.agent.used, view.agent.limit),
    human: makeQuotaPool(view.human.used, view.human.limit),
    force: makeQuotaPool(view.force.used, view.force.limit),
    total: { used: Math.max(0, Math.floor(view.total.used)), limit: Math.max(0, Math.floor(view.total.limit)) },
  };
  const queuedHostLimited = queuedHostReason || host.limited;
  const poolFull = pools.agent.full || pools.human.full || pools.force.full;
  const poolWarn = [pools.agent, pools.human, pools.force]
    .some((pool) => pool.limit > 0 && pool.used * 100 >= warnPercent * pool.limit);
  const hostWarn = host.limit > 0 && host.used * 100 >= warnPercent * host.limit;
  const roomFull = WAKE_AGENT_MODE === 'legacy' && roomEntries.some((entry) => entry.level === 'full');
  const roomWarn = roomEntries.some((entry) => entry.level === 'host-limit')
    || (WAKE_AGENT_MODE === 'legacy' && roomEntries.some((entry) => entry.level === 'warn'));
  const userPoolFull = pools.human.full || pools.force.full;

  let overallLevel: 'ok' | 'warn' | 'full' | 'host-limit' = 'ok';
  if (host.limited || queuedHostLimited) overallLevel = 'host-limit';
  else if (host.used >= host.limit) overallLevel = 'full';
  else if (WAKE_AGENT_MODE === 'off' && userPoolFull) overallLevel = 'warn';
  else if (poolFull || roomFull) overallLevel = 'full';
  else if (poolWarn || hostWarn || roomWarn || queuedMentions > 0) overallLevel = 'warn';

  let guidanceLevel: 'normal' | 'near-limit' | 'limited';
  if (overallLevel === 'host-limit' || overallLevel === 'full') guidanceLevel = 'limited';
  else if (overallLevel === 'warn' || queuedMentions > 0) guidanceLevel = 'near-limit';
  else guidanceLevel = 'normal';
  const guidanceText = guidanceLevel === 'normal'
    ? null
    : WAKE_AGENT_MODE === 'off' ? QUOTA_OFF_GUIDANCE_TEXT : QUOTA_GUIDANCE_TEXT;

  return {
    asOf: now,
    warnPercent,
    hostPrompt: {
      used: host.used,
      limit: host.limit,
      windowMs: host.windowMs,
      remaining: Math.max(0, host.limit - host.used),
      nextAt: host.nextAt,
      resetAt: host.resetAt,
      limited: host.limited,
      observedLimitAt: host.observedLimitAt,
    },
    pools,
    rooms,
    overallLevel,
    queued: {
      mentions: queuedMentions,
      nextAt: queuedNextAt,
      hostLimited: queuedHostLimited,
    },
    guidance: {
      level: guidanceLevel,
      text: guidanceText,
    },
  };
}

function quotaPromptTail(snapshot: QuotaSnapshot, roomId: string | undefined): string[] {
  const host = snapshot.hostPrompt;
  const hostSuffix = host.limited && host.nextAt !== null
    ? `（最早 ${formatNoticeClock(host.nextAt)} 自动重试）`
    : '';
  const roomPool = roomId && snapshot.rooms?.[roomId]
    ? snapshot.rooms[roomId].agent
    : makeQuotaPool(roomId ? roomAgentUsed(roomId) : 0, WAKE_ROOM_LIMIT);
  const lines = [
    WAKE_AGENT_MODE === 'off'
      ? `用户唤醒额度（宿主专用）：${host.used}/${host.limit}（剩 ${Math.max(0, host.limit - host.used)}） · 用户提及 ${snapshot.pools.human.used}/${snapshot.pools.human.limit} · 审批/优先 ${snapshot.pools.force.used}/${snapshot.pools.force.limit} · 排队 ${snapshot.queued.mentions}。宿主额度留给用户，agent 协作请走私聊。`
      : `唤醒额度：宿主 ${host.used}/${host.limit}${hostSuffix} · agent ${snapshot.pools.agent.used}/${snapshot.pools.agent.limit} · human ${snapshot.pools.human.used}/${snapshot.pools.human.limit} · force ${snapshot.pools.force.used}/${snapshot.pools.force.limit} · 本房 ${roomPool.used}/${roomPool.limit}；排队 ${snapshot.queued.mentions}。`,
  ];
  if (snapshot.guidance.text) lines.push(snapshot.guidance.text);
  return lines;
}

function quotaSignature(snapshot: QuotaSnapshot): string {
  const { asOf: _asOf, ...rest } = snapshot;
  return JSON.stringify(rest);
}

// The poll loop refreshes the persisted snapshot so the plugin reading
// wake-state.json sees window slides and queue changes without a new wake.
// The file is only written when something other than asOf changed.
function syncQuotaSnapshot(now = Date.now()): void {
  const next = quotaSnapshotFor({ now });
  const previous = wakeState.quota;
  wakeState.quota = next;
  if (!previous || quotaSignature(previous) !== quotaSignature(next)) scheduleSave();
}

// ---------------------------------------------------------------------------
// Quota threshold notices (80% warn, 100%/limited full, recovery)
//
// Silent room notices only: author system/rooms, mentions:[], silent:true,
// notice:true. They never call the host, never spend force/agent/human and
// never arm a wake. Scopes: host prompt ledger, global agent/human/force pools
// and each room's agent pool (total is display only, roomLimit=0 is skipped).
// Records live in wakeState.quotaNotices keyed per scope/episode; a scope
// sends once per episode, honours the 5% recovery hysteresis, and starts a new
// episode no sooner than 60s after the previous notice.

const QUOTA_NOTICE_MIN_GAP_MS = 60_000;
const QUOTA_RECOVERY_HYSTERESIS = 5;

type QuotaNoticeAction = 'warn' | 'full' | 'recovery';

type QuotaNoticePlan = {
  action: QuotaNoticeAction;
  base: string;
  key: string;
  episode: string;
  scopeKind: 'host' | 'pool' | 'room';
  roomId?: string;
  label: string;
  recoveryName: string;
  used: number;
  limit: number;
  when: number;
  existing?: QuotaNoticeState;
};

let evaluatingQuotaNotices = false;

function quotaScopeGapElapsed(
  records: Record<string, QuotaNoticeState>,
  base: string,
  currentKey: string,
  now: number,
): boolean {
  let latest = 0;
  for (const [key, state] of Object.entries(records)) {
    const matches = base === 'host' ? key === 'host' : key.startsWith(`${base}|`);
    if (!matches || key === currentKey) continue;
    if (typeof state.at === 'number' && Number.isFinite(state.at)) {
      latest = Math.max(latest, state.at);
    }
  }
  return latest === 0 || now - latest >= QUOTA_NOTICE_MIN_GAP_MS;
}

function quotaScopeActive(state: QuotaNoticeState | undefined): boolean {
  return Boolean(state && !state.recovered && (state.warn80 || state.full));
}

function quotaWarnReached(used: number, limit: number, warnPercent: number): boolean {
  return limit > 0 && used > 0 && used * 100 >= warnPercent * limit;
}

function quotaRecoveredReached(used: number, limit: number, warnPercent: number): boolean {
  const threshold = Math.max(1, warnPercent - QUOTA_RECOVERY_HYSTERESIS);
  return limit <= 0 || used * 100 < threshold * limit;
}

function roomHasQuotaAudience(room: Room): boolean {
  return leadSessionOf(room) !== null;
}

async function queueQuotaNotice(room: Room, text: string): Promise<string> {
  const message = messageFor(
    room,
    { kind: 'system', handle: 'rooms' },
    text,
    [],
    true,
  );
  message.notice = true;
  await appendMessage(room.id, message);
  return message.id;
}

async function evaluateQuotaNotices(now = Date.now(), existingStore?: Store): Promise<void> {
  if (evaluatingQuotaNotices) return;
  evaluatingQuotaNotices = true;
  try {
    const store = existingStore ?? await readStore();
    const rooms = store.rooms.filter(roomHasQuotaAudience);
    if (!rooms.length) return;
    if (!wakeState.quotaNotices) wakeState.quotaNotices = {};
    const states = wakeState.quotaNotices;
    const view = budgetView();
    const snapshot = quotaSnapshotFor({ now });
    const warnPercent = snapshot.warnPercent;
    const plans: QuotaNoticePlan[] = [];

    // Host sliding-window scope.
    const host = snapshot.hostPrompt;
    const hostFull = host.used >= host.limit;
    const hostWarn = !hostFull && (host.limited || quotaWarnReached(host.used, host.limit, warnPercent));
    const hostRecoveredNow = !host.limited && quotaRecoveredReached(host.used, host.limit, warnPercent);
    const hostPercent = host.limit > 0 ? Math.min(100, Math.round((host.used / host.limit) * 100)) : 0;
    const hostLabel = WAKE_AGENT_MODE === 'off'
      ? `用户唤醒额度（宿主 ${host.limit}/h） ${host.used}/${host.limit}${host.limited && host.used < host.limit ? '（限流）' : `（${hostPercent}%）`}；宿主额度留给用户，agent 协作请走私聊`
      : `宿主 ${host.used}/${host.limit}${host.limited && host.used < host.limit ? '（限流）' : `（${hostPercent}%）`}`;
    const hostEvents = ensureHostPromptLedger().events;
    const hostWarnWhen = hostEvents.length ? hostEvents[0].at + hostPromptWindow() : view.resetAt;
    const hostRetryWhen = host.nextAt ?? host.resetAt ?? view.resetAt;
    const hostState = states.host;
    if (quotaScopeActive(hostState) && hostState) {
      if (hostRecoveredNow) {
        plans.push({
          action: 'recovery',
          base: 'host',
          key: 'host',
          episode: hostState.episode,
          scopeKind: 'host',
          label: hostLabel,
          recoveryName: '宿主',
          used: host.used,
          limit: host.limit,
          when: view.resetAt,
          existing: hostState,
        });
      } else if (hostFull && !hostState.full) {
        plans.push({
          action: 'full',
          base: 'host',
          key: 'host',
          episode: hostState.episode,
          scopeKind: 'host',
          label: hostLabel,
          recoveryName: '宿主',
          used: host.used,
          limit: host.limit,
          when: hostRetryWhen,
          existing: hostState,
        });
      } else if (hostWarn && !hostState.warn80 && !hostState.full) {
        plans.push({
          action: 'warn',
          base: 'host',
          key: 'host',
          episode: hostState.episode,
          scopeKind: 'host',
          label: hostLabel,
          recoveryName: '宿主',
          used: host.used,
          limit: host.limit,
          when: hostWarnWhen,
          existing: hostState,
        });
      }
    } else if (hostFull || hostWarn) {
      const hostGapOk = !hostState
        || typeof hostState.at !== 'number'
        || !Number.isFinite(hostState.at)
        || now - hostState.at >= QUOTA_NOTICE_MIN_GAP_MS;
      if (hostGapOk) {
        const episode = String(now);
        plans.push({
          action: hostFull ? 'full' : 'warn',
          base: 'host',
          key: 'host',
          episode,
          scopeKind: 'host',
          label: hostLabel,
          recoveryName: '宿主',
          used: host.used,
          limit: host.limit,
          when: hostFull ? hostRetryWhen : hostWarnWhen,
        });
      }
    }

    // Global agent/human/force pools (total is display only).
    for (const pool of ['agent', 'human', 'force'] as const) {
      if (WAKE_AGENT_MODE === 'off' && pool === 'agent') continue;
      const scope = snapshot.pools[pool];
      if (scope.limit <= 0) continue;
      const base = `pool|${pool}`;
      const episode = String(view.windowStart);
      const key = `${base}|${episode}`;
      const full = scope.full;
      const warn = !full && quotaWarnReached(scope.used, scope.limit, warnPercent);
      const recoveredNow = quotaRecoveredReached(scope.used, scope.limit, warnPercent);
      const label = WAKE_AGENT_MODE === 'off'
        ? `${pool === 'human' ? '用户提及' : '审批/优先'} ${scope.used}/${scope.limit}；宿主额度留给用户，agent 协作请走私聊`
        : `全局 ${pool} ${scope.used}/${scope.limit}`;
      const recoveryName = `全局 ${pool}`;
      const previousActive = Object.entries(states).filter(([entryKey, entry]) => (
        entryKey.startsWith(`${base}|`) && entryKey !== key && quotaScopeActive(entry)
      ));
      let recovering = false;
      if (recoveredNow) {
        for (const [oldKey, oldState] of previousActive) {
          plans.push({
            action: 'recovery',
            base,
            key: oldKey,
            episode: oldState.episode,
            scopeKind: 'pool',
            label,
            recoveryName,
            used: scope.used,
            limit: scope.limit,
            when: view.resetAt,
            existing: oldState,
          });
          recovering = true;
        }
      }
      if (recovering) continue;
      const state = states[key];
      if (state?.recovered) continue;
      if (state && (state.warn80 || state.full)) {
        if (recoveredNow) {
          plans.push({
            action: 'recovery',
            base,
            key,
            episode: state.episode,
            scopeKind: 'pool',
            label,
            recoveryName,
            used: scope.used,
            limit: scope.limit,
            when: view.resetAt,
            existing: state,
          });
        } else if (full && !state.full) {
          plans.push({
            action: 'full',
            base,
            key,
            episode,
            scopeKind: 'pool',
            label,
            recoveryName,
            used: scope.used,
            limit: scope.limit,
            when: view.resetAt,
            existing: state,
          });
        } else if (warn && !state.warn80 && !state.full) {
          plans.push({
            action: 'warn',
            base,
            key,
            episode,
            scopeKind: 'pool',
            label,
            recoveryName,
            used: scope.used,
            limit: scope.limit,
            when: view.resetAt,
            existing: state,
          });
        }
      } else if (full || warn) {
        if (quotaScopeGapElapsed(states, base, key, now)) {
          plans.push({
            action: full ? 'full' : 'warn',
            base,
            key,
            episode,
            scopeKind: 'pool',
            label,
            recoveryName,
            used: scope.used,
            limit: scope.limit,
            when: view.resetAt,
          });
        }
      }
    }

    // Per-room agent pools (own room only; in off mode there is no agent pool).
    for (const room of rooms) {
      const roomScope = snapshot.rooms?.[room.id]?.agent;
      if (WAKE_AGENT_MODE === 'off') continue;
      if (!roomScope || roomScope.limit <= 0) continue;
      const base = `room|${room.id}|agent`;
      const episode = String(view.windowStart);
      const key = `${base}|${episode}`;
      const used = roomScope.used;
      const limit = roomScope.limit;
      const full = roomScope.full;
      const warn = !full && quotaWarnReached(used, limit, warnPercent);
      const recoveredNow = quotaRecoveredReached(used, limit, warnPercent);
      const label = `本房 agent ${used}/${limit}`;
      const recoveryName = '本房 agent';
      const previousActive = Object.entries(states).filter(([entryKey, entry]) => (
        entryKey.startsWith(`${base}|`) && entryKey !== key && quotaScopeActive(entry)
      ));
      let recovering = false;
      if (recoveredNow) {
        for (const [oldKey, oldState] of previousActive) {
          plans.push({
            action: 'recovery',
            base,
            key: oldKey,
            episode: oldState.episode,
            scopeKind: 'room',
            roomId: room.id,
            label,
            recoveryName,
            used,
            limit,
            when: view.resetAt,
            existing: oldState,
          });
          recovering = true;
        }
      }
      if (recovering) continue;
      const state = states[key];
      if (state?.recovered) continue;
      if (state && (state.warn80 || state.full)) {
        if (recoveredNow) {
          plans.push({
            action: 'recovery',
            base,
            key,
            episode: state.episode,
            scopeKind: 'room',
            roomId: room.id,
            label,
            recoveryName,
            used,
            limit,
            when: view.resetAt,
            existing: state,
          });
        } else if (full && !state.full) {
          plans.push({
            action: 'full',
            base,
            key,
            episode,
            scopeKind: 'room',
            roomId: room.id,
            label,
            recoveryName,
            used,
            limit,
            when: view.resetAt,
            existing: state,
          });
        } else if (warn && !state.warn80 && !state.full) {
          plans.push({
            action: 'warn',
            base,
            key,
            episode,
            scopeKind: 'room',
            roomId: room.id,
            label,
            recoveryName,
            used,
            limit,
            when: view.resetAt,
            existing: state,
          });
        }
      } else if (full || warn) {
        if (quotaScopeGapElapsed(states, base, key, now)) {
          plans.push({
            action: full ? 'full' : 'warn',
            base,
            key,
            episode,
            scopeKind: 'room',
            roomId: room.id,
            label,
            recoveryName,
            used,
            limit,
            when: view.resetAt,
          });
        }
      }
    }

    if (!plans.length) return;
    const delivered = new Set<QuotaNoticePlan>();
    for (const room of rooms) {
      const applicable = plans.filter((plan) => !plan.roomId || plan.roomId === room.id);
      if (!applicable.length) continue;
      const queuedHere = pendingMessageCount(room.id) > 0;
      const warnPlans = applicable.filter((plan) => plan.action === 'warn');
      const fullPlans = applicable.filter((plan) => plan.action === 'full');
      const recoveryPlans = applicable.filter((plan) => plan.action === 'recovery');
      if (warnPlans.length) {
        const when = formatNoticeClock(Math.min(...warnPlans.map((plan) => plan.when)));
        const scopes = warnPlans.map((plan) => plan.label).join('；');
        const text = WAKE_AGENT_MODE === 'off'
          ? `[额度预警] 用户唤醒额度接近上限：${scopes}；最早 ${when} 开始释放。宿主额度留给用户，agent 协作请走私聊。`
          : `[额度预警] 唤醒额度接近上限：${scopes}；最早 ${when} 开始释放。紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；请在房间保留工单/文档记录。`;
        await queueQuotaNotice(room, text);
        for (const plan of warnPlans) delivered.add(plan);
      }
      if (fullPlans.length) {
        const when = formatNoticeClock(Math.min(...fullPlans.map((plan) => plan.when)));
        const scopes = fullPlans.map((plan) => plan.label).join('；');
        const text = WAKE_AGENT_MODE === 'off'
          ? `[额度预警] 用户唤醒额度已满：${scopes}；最早 ${when} 自动重试。${queuedHere ? '这不是已送达。' : ''}宿主额度留给用户，agent 协作请走私聊。`
          : `[额度预警] 唤醒额度已满：${scopes}；最早 ${when} 自动重试。${queuedHere ? '这不是已送达。' : ''}紧急事项可改为直接私聊对方负责人，非紧急等待自动重试；请在房间保留工单/文档记录。`;
        await queueQuotaNotice(room, text);
        for (const plan of fullPlans) delivered.add(plan);
      }
      if (recoveryPlans.length) {
        const names = recoveryPlans.map((plan) => plan.recoveryName).join('、');
        const counts = recoveryPlans.length === 1
          ? `${recoveryPlans[0].used}/${recoveryPlans[0].limit}`
          : recoveryPlans.map((plan) => `${plan.recoveryName} ${plan.used}/${plan.limit}`).join('、');
        const text = WAKE_AGENT_MODE === 'off'
          ? `[额度恢复] 用户唤醒额度（${names}）已回落到预警线以下（当前 ${counts}）。${queuedHere ? '排队中的提及将按计划自动重试；这不是已送达。' : ''}宿主额度留给用户，agent 协作请走私聊。`
          : `[额度恢复] ${names} 已回落到预警线以下（当前 ${counts}）。${queuedHere ? '排队中的提及将按计划自动重试；这不是已送达。' : ''}`;
        await queueQuotaNotice(room, text);
        for (const plan of recoveryPlans) delivered.add(plan);
      }
    }
    if (!delivered.size) return;
    for (const plan of delivered) {
      const previous = plan.existing ?? states[plan.key];
      if (plan.action === 'recovery') {
        states[plan.key] = {
          episode: plan.episode,
          warn80: previous?.warn80 ?? false,
          full: previous?.full ?? false,
          recovered: true,
          at: now,
        };
      } else if (plan.action === 'full') {
        states[plan.key] = {
          episode: plan.episode,
          warn80: true,
          full: true,
          recovered: false,
          at: now,
        };
      } else {
        states[plan.key] = {
          episode: plan.episode,
          warn80: true,
          full: previous?.full ?? false,
          recovered: false,
          at: now,
        };
      }
    }
    await flushWakeState();
  } finally {
    evaluatingQuotaNotices = false;
  }
}

function noticeText(input: {
  room: Room;
  pool: WakeKind;
  reason: WakeQueueReason;
  handles: string[];
  queued: number;
  retryAt?: number;
  systemEvent?: SystemWakeEvent;
}): string {
  const who = input.handles.length ? input.handles.join('、') : '有成员';
  const hostLimit = hostPromptLimit();
  if (input.systemEvent) {
    const target = String(input.systemEvent.target ?? '').replace(/^@+/, '');
    const prefix = `[系统优先唤醒排队] ${input.systemEvent.label} → ${target}（事件 ${input.systemEvent.id}）`;
    if (input.reason === 'send-failed') {
      return `${prefix} 唤醒失败（已重试 ${MAX_WAKE_ATTEMPTS} 次）。在拥有该房间的电脑面板点「Wake now」会重试（force 池满或唤醒额度满时仍会排队），不保证立即发送；这不是已送达。`;
    }
    if (input.reason === 'host-limit') {
      const when = formatNoticeClock(input.retryAt ?? hostPromptRetryAt(Date.now()) ?? Date.now());
      return `${prefix}待送达：唤醒额度 ${hostPromptUsed()}/${hostLimit} 已满，最早 ${when} 自动重试。这不是已送达。`;
    }
    const when = formatNoticeClock(input.retryAt ?? budgetView().resetAt);
    const view = budgetView();
    return `${prefix}待送达：force 池 ${view.force.used}/${view.force.limit} 已满，${when} 自动重试；重置后在拥有该房间的电脑面板点「Wake now」可继续发送。`;
  }
  if (input.reason === 'recipient-limit') {
    return `[唤醒排队] 超过单条消息 ${MAX_WAKE_TARGETS} 个唤醒目标的上限：${who} 等 ${input.queued} 个提及未排队；请拆分消息或分别提及后重发。`;
  }
  if (input.reason === 'send-failed') {
    return `[唤醒排队] ${who} 的 ${input.queued} 条提及唤醒失败（已重试 ${MAX_WAKE_ATTEMPTS} 次）。在拥有该房间的电脑面板点「Wake now」会重试（force 池满或唤醒额度满时仍会排队），不保证立即发送；这不是已送达。`;
  }
  const when = formatNoticeClock(input.retryAt ?? budgetView().resetAt);
  if (input.reason === 'host-limit') {
    const used = hostPromptUsed();
    return WAKE_AGENT_MODE === 'off'
      ? `[用户唤醒额度排队] ${who} 有 ${input.queued} 条提及排队：宿主 ${used}/${hostLimit} 已满，最早 ${when} 自动重试。这不是已送达；宿主额度留给用户，agent 协作请走私聊。`
      : `[唤醒额度排队] ${who} 有 ${input.queued} 条提及排队：唤醒额度已满（OpenChamber 每小时共享上限 ${hostLimit} 次，当前 ${used}/${hostLimit}），最早 ${when} 自动重试。这不是已送达；紧急事项可改为直接私聊对方负责人并在房间工单/文档留痕，非紧急等待自动重试。`;
  }
  if (input.reason === 'room-budget') {
    const used = roomAgentUsed(input.room.id);
    const view = budgetView();
    return `[唤醒排队] ${who} 有 ${input.queued} 条提及排队：本房额度已满（本房 agent ${used}/${WAKE_ROOM_LIMIT}，全局 agent ${view.agent.used}/${WAKE_AGENT_LIMIT}），最早 ${when} 自动重试。这不是已送达；在拥有该房间的电脑面板点「Wake now」会改用 force 池尝试（force 池满或唤醒额度满时仍会排队，不是已送达）。紧急事项可改为直接私聊对方负责人，非紧急等待自动重试。`;
  }
  const view = budgetView();
  const pool = view[input.pool];
  if (input.reason === 'force-budget') {
    return `[唤醒排队] ${who} 有 ${input.queued} 条提及排队：全局唤醒池已满（force 池 ${pool.used}/${pool.limit} 已满），最早 ${when} 自动重试。这不是已送达；重置后在拥有该房间的电脑面板点「Wake now」可继续发送。紧急事项可改为直接私聊对方负责人，非紧急等待自动重试。`;
  }
  return `[唤醒排队] ${who} 有 ${input.queued} 条提及排队：全局唤醒池已满（${POOL_LABEL[input.pool]} 池 ${pool.used}/${pool.limit}），最早 ${when} 自动重试。这不是已送达；在拥有该房间的电脑面板点「Wake now」会改用 force 池尝试（force 池满或唤醒额度满时仍会排队，不是已送达）。紧急事项可改为直接私聊对方负责人，非紧急等待自动重试。`;
}

async function queueNotice(input: {
  room: Room;
  pool: WakeKind;
  reason: WakeQueueReason;
  handles: string[];
  count?: number;
  retryAt?: number;
  systemEvent?: SystemWakeEvent;
}): Promise<{ noticeId: string | null; queued: number }> {
  const now = Date.now();
  // A system event keeps one notice per event and reason, not one per room and
  // pool: two decisions in the same ten minutes must both remain explainable,
  // and a failure after a force-full wait must not be swallowed by that wait.
  const key = input.systemEvent
    ? `${input.room.id}|event|${input.systemEvent.id}|${input.reason}`
    : `${input.room.id}|${input.reason}`;
  const queued = input.count !== undefined && input.count > 0
    ? input.count
    : pendingMessageCount(input.room.id);
  if (!wakeState.notices) wakeState.notices = {};
  const existing = wakeState.notices[key];
  if (existing && now - existing.at < WAKE_NOTICE_WINDOW_MS) {
    existing.count = Math.max(existing.count, queued);
    scheduleSave();
    return { noticeId: null, queued };
  }
  const message = messageFor(
    input.room,
    { kind: 'system', handle: 'rooms' },
    noticeText({ ...input, queued }),
    [],
    true,
  );
  message.notice = true;
  await appendMessage(input.room.id, message);
  wakeState.notices[key] = {
    at: now,
    pool: input.pool,
    count: queued,
    ...(input.systemEvent ? { eventId: input.systemEvent.id } : {}),
  };
  await flushWakeState();
  return { noticeId: message.id, queued };
}

// An automatic wake whose prompt the host accepted but the target never
// started is held, not failed. The panel gets a banner, but the room itself
// must also say why its queue stopped, because the Hub and phones only see
// room messages. One notice per room and session: a later hold updates the
// record instead of posting again. Wake now (or any path that clears the
// room's queue) removes the record through notifyQueueCleared.
const WAKE_RECEIPT_COPY_S = 12;

function heldMessageCount(roomId: string, sessionId: string): number {
  const refs = wakeState.pending?.[sessionId] ?? [];
  return refs.filter((ref) => ref.roomId === roomId).length;
}

async function unconfirmedNotice(input: {
  room: Room;
  sessionId: string;
  pool: WakeKind;
  count: number;
}): Promise<string | null> {
  const key = `${input.room.id}|unconfirmed|${input.sessionId}`;
  if (!wakeState.notices) wakeState.notices = {};
  const existing = wakeState.notices[key];
  if (existing) {
    existing.count = Math.max(existing.count, input.count);
    scheduleSave();
    return null;
  }
  const text = `[唤醒未确认] ${input.count} 条提及已由宿主接受，但目标 ${WAKE_RECEIPT_COPY_S} 秒内未启动。自动重发已暂停，避免重复；请在拥有该房间的电脑面板点队列行『再试』。`;
  const message = messageFor(
    input.room,
    { kind: 'system', handle: 'rooms' },
    text,
    [],
    true,
  );
  message.notice = true;
  await appendMessage(input.room.id, message);
  wakeState.notices[key] = { at: Date.now(), pool: input.pool, count: input.count };
  await flushWakeState();
  return message.id;
}

// The episode is over only when the room has no pending refs at all. A notice
// about one pool must not disappear while another pool still owes a wake.
async function notifyQueueCleared(roomId: string): Promise<string | null> {
  const notices = wakeState.notices ?? {};
  const keys = Object.keys(notices).filter((key) => key.startsWith(`${roomId}|`));
  if (!keys.length) return null;
  if (roomHasPending(roomId)) return null;
  const store = await readStore();
  const room = store.rooms.find((entry) => entry.id === roomId);
  if (!room) {
    for (const key of keys) delete notices[key];
    scheduleSave();
    return null;
  }
  const message = messageFor(
    room,
    { kind: 'system', handle: 'rooms' },
    '[唤醒已清] 队列已清空，所有提及已送达。',
    [],
    true,
  );
  message.notice = true;
  await appendMessage(room.id, message);
  for (const key of keys) delete notices[key];
  await flushWakeState();
  return message.id;
}

async function notifyQueueClearedFor(roomIds: string[]): Promise<void> {
  for (const roomId of new Set(roomIds)) await notifyQueueCleared(roomId);
}

// A force wake is auditable: the room gets a notice naming who forced what,
// and the `wake` event records kind: "force". Nobody is woken by this message.
async function announceForcedWake(room: Room, handles: string[], who: string): Promise<string | null> {
  if (!handles.length) return null;
  const view = budgetView();
  const message = messageFor(
    room,
    { kind: 'system', handle: 'rooms' },
    `[唤醒审计] ${who} 强制唤醒 ${handles.join('、')}（force ${view.force.used}/${view.force.limit}）。`,
    [],
    true,
  );
  message.notice = true;
  await appendMessage(room.id, message);
  return message.id;
}

// A system decision event is auditable even though it bypasses the mention
// scan: one notice per delivered event, carrying its idempotency id and the
// force count after the slot was charged.
async function announceSystemWake(room: Room, event: SystemWakeEvent): Promise<string | null> {
  const view = budgetView();
  const message = messageFor(
    room,
    { kind: 'system', handle: 'rooms' },
    `[系统优先唤醒] @${event.target}（${event.id}；force ${view.force.used}/${view.force.limit}）。`,
    [],
    true,
  );
  message.notice = true;
  await appendMessage(room.id, message);
  return message.id;
}

function resolveTargets(room: Room, message: Message): Member[] {
  const author = message.author.kind === 'agent'
    ? room.members.find((member) => member.handle === message.author.handle)
    : null;
  const mentioned = new Set(message.mentions.map(normalize));
  if (message.author.kind === 'system' && !mentioned.size) return [];
  if (mentioned.has('everyone') || (room.notify === 'all' && message.author.kind !== 'system')) {
    return room.members.filter((member) => member.sessionId !== author?.sessionId);
  }
  if (!mentioned.size) return [];
  return room.members.filter((member) => (
    mentioned.has(member.handle) && member.sessionId !== author?.sessionId
  ));
}

type SystemWakeEnqueue = {
  id: string;
  label: string;
  target: string;
  pool: 'force';
  queued: boolean;
  duplicate: boolean;
  forceFull: boolean;
  retryAt: number;
};

// Registers one system decision event and arms the target immediately. The
// event id is checked before the pending ref is added, so a repeated decision,
// a later scan of the same message, or a restart cannot send it twice. Delivery
// itself still decides whether the force slot is available; a full pool keeps
// the ref pending and posts the event-specific notice.
function enqueueSystemWake(room: Room, message: Message, member?: Member | null): SystemWakeEnqueue | null {
  const event = message.systemWake;
  if (!event) return null;
  if (WAKE_AGENT_MODE === 'off' && message.author.kind === 'agent') return null;
  const target = member ?? (() => {
    const handle = normalize(event.target).replace(/^@/, '');
    return room.members.find((entry) => entry.handle === handle) ?? null;
  })();
  if (!target || (message.author.kind === 'agent' && target.handle === message.author.handle)) return null;
  pruneWakeEvents();
  if (!wakeState.events) wakeState.events = {};
  const view = budgetView();
  const forceFull = view.force.used >= view.force.limit;
  const existing = wakeState.events[event.id];
  if (existing) {
    return {
      id: event.id,
      label: event.label,
      target: target.handle,
      pool: 'force',
      queued: existing.state === 'pending' || existing.state === 'held',
      duplicate: true,
      forceFull,
      retryAt: view.resetAt,
    };
  }
  wakeState.events[event.id] = {
    at: Date.now(),
    roomId: room.id,
    sessionId: target.sessionId,
    messageId: message.id,
    label: event.label,
    state: 'pending',
  };
  rememberPending(target.sessionId, message);
  armWake(target.sessionId, 0, 'force');
  scheduleSave();
  return {
    id: event.id,
    label: event.label,
    target: target.handle,
    pool: 'force',
    queued: true,
    duplicate: false,
    forceFull,
    retryAt: view.resetAt,
  };
}

function scheduleWake(room: Room, message: Message): void {
  // A decision event owns its delivery: it goes straight to the force pool and
  // has its own idempotency record. Letting the ordinary scan repeat it would
  // either wake an agent pool or send a duplicate after the direct path won.
  if (message.systemWake) {
    enqueueSystemWake(room, message);
    return;
  }
  if (message.author.kind === 'agent' && WAKE_AGENT_MODE === 'off') return;
  if (message.silent) return;
  const allTargets = resolveTargets(room, message);
  const targets = allTargets.slice(0, MAX_WAKE_TARGETS);
  const kind: WakeKind = message.author.kind === 'user'
    ? 'human'
    : message.wake === 'now'
      ? 'force'
      : 'agent';
  if (allTargets.length > targets.length) {
    const dropped = allTargets.slice(MAX_WAKE_TARGETS);
    // Dropped targets are still the user's problem: say so in the room, not
    // only in the sender's tool receipt.
    void (async () => {
      const { noticeId } = await queueNotice({
        room,
        pool: kind,
        reason: 'recipient-limit',
        handles: dropped.map((member) => member.handle),
        count: dropped.length,
        retryAt: budgetView().resetAt,
      });
      await emit('wake-skipped', {
        roomId: room.id,
        reason: 'recipient-limit',
        kind,
        resetAt: budgetView().resetAt,
        queued: dropped.length,
        rooms: [room.id],
        sessions: dropped.map((member) => member.sessionId),
        dropped: dropped.map((member) => member.handle),
        noticeId,
      });
      recordWakeMetric([room.id], null, 'recipient-limit');
    })().catch((error) => console.warn('Agent Rooms: could not report a recipient limit:', error));
  }
  // Only ordinary agent chatter coalesces for two minutes (120 s). A human
  // mention, an explicit force wake, or a system event (approval/ticket) goes
  // on the short 2 s debounce, so it is not held behind a chatty agent.
  const delay = message.author.kind === 'agent' && message.wake !== 'now'
    ? WAKE_AGENT_DEBOUNCE_MS
    : WAKE_DEBOUNCE_MS;
  for (const member of targets) {
    rememberPending(member.sessionId, message);
    armWake(member.sessionId, delay, kind);
  }
}

// Attachment lines are a protected block: the message body is cut around them,
// never through them. Each line is capped so a long data directory cannot
// crowd out the conversation.
const ATTACHMENT_PROMPT_HEADER = '图片附件（用文件读取工具打开下列本机绝对路径后再作答）:';
const MAX_PROMPT_ATTACHMENTS = 8;
const MAX_ATTACHMENT_LINE_CHARS = 180;

function attachmentPromptLine(ref: AttachmentRef, roomId: string): string {
  const absolutePath = path.join(DATA_DIR, 'attachments', roomId, `${ref.id}.${ref.ext}`);
  const full = `[图片] ${absolutePath} (${ref.mime}, ${ref.width}×${ref.height}, ${ref.bytes} B)`;
  if (full.length <= MAX_ATTACHMENT_LINE_CHARS) return full;
  const short = `[图片] ${absolutePath}`;
  if (short.length <= MAX_ATTACHMENT_LINE_CHARS) return short;
  console.warn(`Agent Rooms: an attachment path for ${ref.id} is longer than ${MAX_ATTACHMENT_LINE_CHARS} characters; truncating it in the wake prompt.`);
  return short.slice(0, MAX_ATTACHMENT_LINE_CHARS);
}

function attachmentPromptBlock(groups: { room: Room; messages: Message[] }[]): string {
  // Newest first across the groups (after each group's slice(-5)), at most 8
  // lines, then restored to chronological order for display.
  const picked: { roomId: string; refs: AttachmentRef[] }[] = [];
  let count = 0;
  for (const group of groups) {
    if (count >= MAX_PROMPT_ATTACHMENTS) break;
    for (const message of group.messages.slice(-5).slice().reverse()) {
      if (count >= MAX_PROMPT_ATTACHMENTS) break;
      const refs = message.attachments ?? [];
      if (!refs.length) continue;
      const take: AttachmentRef[] = [];
      for (const ref of refs) {
        if (count >= MAX_PROMPT_ATTACHMENTS) break;
        take.push(ref);
        count += 1;
      }
      if (take.length) picked.push({ roomId: group.room.id, refs: take });
    }
  }
  if (!picked.length) return '';
  const lines = picked.reverse().flatMap((entry) => entry.refs.map((ref) => attachmentPromptLine(ref, entry.roomId)));
  return [ATTACHMENT_PROMPT_HEADER, ...lines].join('\n');
}

function composeWake(
  groups: { room: Room; member: Member; messages: Message[] }[],
  sessionId?: string,
): string {
  const lines = ['[Agent Rooms] You have new messages in a shared room.'];
  // Fixed instructions live in the protected tail. The body is the only part
  // that truncates, so the "read the room" hint, the off-mode guidance and the
  // final "Answer in the room" line can never be cut away.
  const tail: string[] = [];
  for (const group of groups) {
    lines.push('');
    lines.push(`Room "${group.room.name}" (${group.room.id}) — you are @${group.member.handle}. Members: ${group.room.members.map((member) => `@${member.handle}`).join(', ')}.`);
    for (const message of group.messages.slice(-5)) {
      const who = message.author.kind === 'user'
        ? 'the user'
        : message.author.kind === 'system'
          ? 'rooms'
          : `@${message.author.handle}`;
      const text = message.text.length > 500 ? `${message.text.slice(0, 500)}…` : message.text;
      const time = new Date(message.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      lines.push(`[${time}] ${who}: ${text}`);
    }
    tail.push(`Read the room with room_read { "room": ${JSON.stringify(group.room.id)} } and reply with room_post. Check assigned tickets with room_ticket_list; put long reports, specs and notes in room_doc_write, not in chat.`);
  }
  if (WAKE_AGENT_MODE === 'off') {
    tail.push('Host wake quota is reserved for the user; agent collaboration should use session.send only when action is needed. Keep discussion and decisions in the room, and never copy session ids into room messages, tickets, docs, Panel or Hub.');
  }
  tail.push('Answer in the room, not in this chat; this is only the notification.');
  // M3: the quota tail (at most two lines) is appended after a blank line and
  // never shrinks the body; the body is cut around the block and the tail.
  const excludePending = sessionId
    ? {
      sessionId,
      keys: new Set(groups.flatMap((group) => group.messages).map((message) => `${message.roomId}|${message.id}`)),
    }
    : undefined;
  const snapshot = quotaSnapshotFor({ ...(excludePending ? { excludePending } : {}) });
  const quotaTail = quotaPromptTail(snapshot, groups[0]?.room.id);
  tail.push('', ...quotaTail);
  const block = attachmentPromptBlock(groups);
  const tailText = tail.join('\n');
  // Neither `block` nor `tailText` truncates; only the message body is sliced.
  // The reserve counts the "\n\n" separators actually used, so a truncated
  // prompt with attachments fills the budget exactly.
  const reserved = (block ? block.length + 2 : 0) + tailText.length + 2;
  const body = lines.join('\n').slice(0, Math.max(0, MAX_PROMPT_CHARS - reserved));
  return [body, block, tailText].filter(Boolean).join('\n\n');
}

// The guest host answers a send before the target has necessarily taken the
// prompt. For an idle target, leaving idle is the receipt: a queued prompt
// starts a turn. A host that cannot answer status is treated as delivered, so
// an older host keeps the previous fire-and-forget behaviour.
async function waitForWakeStart(sessionId: string): Promise<boolean> {
  const deadline = Date.now() + WAKE_RECEIPT_TIMEOUT_MS;
  let last = 'unknown';
  while (Date.now() < deadline) {
    try {
      const { status } = await host.sessions.status(sessionId);
      last = status;
      if (status !== 'idle') return true;
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, WAKE_RECEIPT_POLL_MS));
  }
  console.warn(`Agent Rooms: ${sessionId} stayed ${last} after the accepted wake prompt; holding it for Wake now`);
  return false;
}

type WakeDeliveryOutcome = {
  status: 'delivered' | 'queued' | 'nothing' | 'in-flight';
  delivered: number;
  queued: number;
  reason?: WakeQueueReason | 'nothing-pending' | 'in-flight' | 'unconfirmed';
  resetAt: number;
  nextAt?: number;
  noticeId?: string | null;
  message?: string;
};

type WakeGroup = { room: Room; member: Member; messages: Message[] };

function uniqueSystemEvents(messages: Message[]): SystemWakeEvent[] {
  const seen = new Set<string>();
  const events: SystemWakeEvent[] = [];
  for (const message of messages) {
    const event = message.systemWake;
    if (!event || seen.has(event.id)) continue;
    seen.add(event.id);
    events.push(event);
  }
  return events;
}

function pendingCountForSession(sessionId: string): number {
  return wakeState.pending?.[sessionId]?.length ?? 0;
}

// One visible queue notice per room and one wake-skipped receipt for the batch.
// The room's messages stay pending; this helper only explains the wait.
async function queueRoomBudgetGroups(
  sessionId: string,
  groups: WakeGroup[],
  retryAt: number,
): Promise<{ noticeId: string | null; queued: number; rooms: string[] }> {
  const rooms = groups.map((group) => group.room.id);
  const messages = groups.flatMap((group) => group.messages);
  const queued = messages.length;
  setPendingReason(sessionId, messages, 'room-budget');
  let noticeId: string | null = null;
  for (const group of groups) {
    const result = await queueNotice({
      room: group.room,
      pool: 'agent',
      reason: 'room-budget',
      handles: [group.member.handle],
      retryAt,
    });
    if (result.noticeId) noticeId = result.noticeId;
  }
  await emit('wake-skipped', {
    sessionId,
    reason: 'room-budget',
    kind: 'agent',
    resetAt: retryAt,
    queued,
    rooms,
    sessions: [sessionId],
    pending: pendingCountForSession(sessionId),
    noticeId,
    roomLimit: WAKE_ROOM_LIMIT,
    roomUsed: Object.fromEntries(rooms.map((roomId) => [roomId, roomAgentUsed(roomId)])),
  });
  recordWakeMetric(rooms, sessionId, 'room-budget');
  await flushWakeState();
  return { noticeId, queued, rooms };
}

function isHostLimitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const entry = error as { code?: unknown; status?: unknown };
  return entry.code === 'TOO_MANY_PROMPTS'
    || entry.code === 'RATE_LIMITED'
    || entry.status === 429;
}

// The single host prompt send point. Every wake path must go through here so
// the local sliding-window ledger stays the only gate around sessions.send.
async function sendHostPrompt(sessionId: string, prompt: string): Promise<void> {
  await host.sessions.send(sessionId, prompt);
}

function hostWaitDelay(nextAt: number, now = Date.now()): number {
  return Math.min(WAKE_WINDOW_MS, Math.max(250, nextAt - now));
}

async function queueHostLimitGroups(
  sessionId: string,
  groups: WakeGroup[],
  kind: WakeKind,
  nextAt: number,
): Promise<{ noticeId: string | null; queued: number; rooms: string[] }> {
  const rooms = groups.map((group) => group.room.id);
  const messages = groups.flatMap((group) => group.messages);
  const queued = messages.length;
  setPendingReason(sessionId, messages, 'host-limit');
  let noticeId: string | null = null;
  for (const group of groups) {
    const systemEvents = uniqueSystemEvents(group.messages);
    if (systemEvents.length) {
      for (const systemEvent of systemEvents) {
        const result = await queueNotice({
          room: group.room,
          pool: kind,
          reason: 'host-limit',
          handles: [group.member.handle],
          retryAt: nextAt,
          systemEvent,
        });
        if (result.noticeId) noticeId = result.noticeId;
      }
      continue;
    }
    const result = await queueNotice({
      room: group.room,
      pool: kind,
      reason: 'host-limit',
      handles: [group.member.handle],
      retryAt: nextAt,
    });
    if (result.noticeId) noticeId = result.noticeId;
  }
  await emit('wake-skipped', {
    sessionId,
    reason: 'host-limit',
    kind,
    resetAt: nextAt,
    nextAt,
    queued,
    rooms,
    sessions: [sessionId],
    pending: pendingCountForSession(sessionId),
    noticeId,
    hostPrompt: { used: hostPromptUsed(), limit: hostPromptLimit() },
  });
  recordWakeMetric(rooms, sessionId, 'host-limit');
  return { noticeId, queued, rooms };
}

async function deliverWake(
  sessionId: string,
  options: { force?: boolean; forcedBy?: string; manual?: boolean; hintKind?: WakeKind } = {},
): Promise<WakeDeliveryOutcome> {
  if (delivering.has(sessionId)) {
    // A send is in flight; whatever arrived meanwhile stays pending and goes out
    // after it, merged into one prompt. A human/force/manual batch keeps its
    // priority instead of being downgraded to agent chatter.
    const hint = options.force ? 'force' : options.hintKind ?? 'agent';
    armWake(sessionId, WAKE_DEBOUNCE_MS, hint);
    return {
      status: 'in-flight',
      delivered: 0,
      queued: pendingCountForSession(sessionId),
      reason: 'in-flight',
      resetAt: budgetView().resetAt,
    };
  }
  delivering.add(sessionId);
  let budgetWindow = 0;
  let budgetKind: WakeKind = 'agent';
  let budgetTaken = false;
  let messages: Message[] = [];
  let groups: WakeGroup[] = [];
  let sendGroups: WakeGroup[] = [];
  let sendMessages: Message[] = [];
  let roomBlockedGroups: WakeGroup[] = [];
  let roomBudgetWindow = 0;
  let roomBudgetRooms: string[] = [];
  let hostReservation: HostPromptReservation | null = null;
  try {
    const resolved = await resolvePending(sessionId);
    messages = resolved.messages;
    if (!messages.length) {
      return { status: 'nothing', delivered: 0, queued: 0, reason: 'nothing-pending', resetAt: budgetView().resetAt };
    }
    const store = await readStore();
    groups = [];
    for (const message of messages) {
      const room = store.rooms.find((entry) => entry.id === message.roomId);
      if (!room) continue;
      const member = memberOf(room, sessionId);
      if (!member) continue;
      let group = groups.find((entry) => entry.room.id === room.id);
      if (!group) {
        group = { room, member, messages: [] };
        groups.push(group);
      }
      group.messages.push(message);
    }
    if (!groups.length) {
      // The session left every room named here; nothing is owed any more.
      if (forgetPending(sessionId, messages)) await flushWakeState();
      return { status: 'nothing', delivered: 0, queued: 0, reason: 'nothing-pending', resetAt: budgetView().resetAt };
    }
    // Batch priority system event / force > human > agent; the pool that pays
    // is the pool of the most urgent message in the batch. A system decision
    // event always pays force and never borrows a human or agent slot, even if
    // it is batched with a pending mention. A manual Wake now always pays force.
    const messageWantsForce = messages.some((message) => message.wake === 'now');
    const hasSystemEvent = messages.some((message) => Boolean(message.systemWake));
    const kind: WakeKind = options.force || hasSystemEvent
      ? 'force'
      : messages.some((message) => message.author.kind === 'user')
        ? 'human'
        : messageWantsForce
          ? 'force'
          : 'agent';
    // Fairness is an agent-pool rule only. A room at its quota keeps its own
    // pending mentions, while another room in the same batch still goes out.
    // Human and force wakes are never held by the per-room quota.
    sendGroups = groups;
    if (kind === 'agent' && WAKE_ROOM_LIMIT > 0) {
      sendGroups = groups.filter((group) => !roomAgentFull(group.room.id));
      roomBlockedGroups = groups.filter((group) => roomAgentFull(group.room.id));
    }
    const retryAt = budgetView().resetAt;
    const retryWait = () => Math.min(WAKE_WINDOW_MS, Math.max(30_000, retryAt - Date.now() + 5_000));
    if (!sendGroups.length) {
      // Every room in this batch is at its agent quota. Nothing is sent or
      // charged globally; the messages stay pending until the window resets.
      const { noticeId, queued } = await queueRoomBudgetGroups(sessionId, roomBlockedGroups, retryAt);
      armWake(sessionId, retryWait(), 'agent', { roomBlocked: true });
      return { status: 'queued', delivered: 0, queued, reason: 'room-budget', resetAt: retryAt, noticeId };
    }
    // Own pool first: a full agent/human/force pool keeps its own reason even
    // when the host prompt window is also full. Check without charging so a
    // host-limit queue never touches the pool counters.
    if (!canTakeBudget(kind)) {
      wakeState.skipped += 1;
      scheduleSave();
      const rooms = groups.map((group) => group.room.id);
      const resetAt = budgetView().resetAt;
      setPendingReason(sessionId, messages, reasonForPool(kind));
      let noticeId: string | null = null;
      let eventId: string | null = null;
      for (const group of groups) {
        const systemEvents = uniqueSystemEvents(group.messages);
        if (systemEvents.length) {
          for (const systemEvent of systemEvents) {
            const result = await queueNotice({
              room: group.room,
              pool: kind,
              reason: reasonForPool(kind),
              handles: [group.member.handle],
              retryAt: resetAt,
              systemEvent,
            });
            if (result.noticeId) noticeId = result.noticeId;
            eventId = eventId ?? systemEvent.id;
          }
          continue;
        }
        const result = await queueNotice({
          room: group.room,
          pool: kind,
          reason: reasonForPool(kind),
          handles: [group.member.handle],
          retryAt: resetAt,
        });
        if (result.noticeId) noticeId = result.noticeId;
      }
      await emit('wake-skipped', {
        sessionId,
        reason: reasonForPool(kind),
        kind,
        resetAt,
        queued: messages.length,
        rooms,
        sessions: [sessionId],
        pending: pendingCountForSession(sessionId),
        noticeId,
        ...(eventId ? { eventId } : {}),
      });
      recordWakeMetric(rooms, sessionId, reasonForPool(kind));
      // Keep the messages pending and try again when the hourly window resets.
      // A system event keeps the force kind, so the retry cannot be mistaken
      // for agent chatter.
      const wait = Math.min(WAKE_WINDOW_MS, Math.max(30_000, resetAt - Date.now() + 5_000));
      armWake(sessionId, wait, kind);
      await flushWakeState();
      return { status: 'queued', delivered: 0, queued: messages.length, reason: reasonForPool(kind), resetAt, noticeId };
    }
    // Host prompt preflight. Automatic paths never probe a full ledger; the
    // manual Wake now click may make one probe call when configured to.
    const preflightAt = Date.now();
    const hostLimitedAt = hostPromptRetryAt(preflightAt);
    const allowProbe = options.manual === true && WAKE_HOST_PROMPT_PROBE_ON_MANUAL;
    if (hostLimitedAt !== null && !allowProbe) {
      const hostNotice = await queueHostLimitGroups(sessionId, sendGroups, kind, hostLimitedAt);
      let armAt = hostLimitedAt;
      if (roomBlockedGroups.length) {
        await queueRoomBudgetGroups(sessionId, roomBlockedGroups, retryAt);
        armAt = Math.max(armAt, retryAt + 5_000);
      }
      wakeState.skipped += 1;
      scheduleSave();
      armWake(sessionId, hostWaitDelay(armAt), kind, {
        hostBlocked: true,
        dueAt: armAt,
        ...(roomBlockedGroups.length ? { roomBlocked: true } : {}),
      });
      await flushWakeState();
      return {
        status: 'queued',
        delivered: 0,
        queued: messages.length,
        reason: 'host-limit',
        resetAt: hostLimitedAt,
        nextAt: hostLimitedAt,
        noticeId: hostNotice.noticeId,
      };
    }
    if (!takeBudget(kind)) {
      // Synchronous single-thread fallback; canTakeBudget just passed.
      return { status: 'queued', delivered: 0, queued: messages.length, reason: reasonForPool(kind), resetAt: budgetView().resetAt };
    }
    budgetWindow = wakeState.budget.windowStart;
    budgetKind = kind;
    budgetTaken = true;
    // Charge the per-room agent quota only for the groups that are about to be
    // sent. A failed or unconfirmed send refunds both the global slot and these
    // room slots, so the quota follows real deliveries, not attempts.
    if (kind === 'agent' && sendGroups.length) {
      roomBudgetWindow = wakeState.budget.windowStart;
      roomBudgetRooms = sendGroups.map((group) => group.room.id);
      takeRoomAgentBudgets(roomBudgetRooms);
    }
    sendMessages = sendGroups.flatMap((group) => group.messages);
    setPendingReason(sessionId, sendMessages, undefined);
    // Reserve the host slot synchronously before any await that leads to the
    // single host send, so concurrent timers cannot oversubscribe the ledger.
    hostReservation = reserveHostPrompt(kind, { allowOverLimit: allowProbe && hostLimitedAt !== null });
    if (!hostReservation) {
      if (budgetTaken) refundBudget(budgetWindow, budgetKind);
      if (roomBudgetRooms.length) refundRoomAgentBudgets(roomBudgetWindow, roomBudgetRooms);
      budgetTaken = false;
      roomBudgetRooms = [];
      const nextAt = hostPromptRetryAt(Date.now()) ?? Date.now() + HOST_PROMPT_PROBE_BASE_MS;
      const hostNotice = await queueHostLimitGroups(sessionId, sendGroups, kind, nextAt);
      armWake(sessionId, hostWaitDelay(nextAt), kind, { hostBlocked: true, dueAt: nextAt });
      await flushWakeState();
      return {
        status: 'queued',
        delivered: 0,
        queued: pendingCountForSession(sessionId),
        reason: 'host-limit',
        resetAt: nextAt,
        nextAt,
        noticeId: hostNotice.noticeId,
      };
    }
    // Ask before sending: only an idle target gives a clear receipt (it must
    // leave idle). A busy target already has a run; its prompt queues, and a
    // status that stays busy proves nothing either way.
    const before = await host.sessions.status(sessionId).catch(() => null);
    const prompt = composeWake(sendGroups, sessionId);
    await sendHostPrompt(sessionId, prompt);
    settleHostPrompt(hostReservation, 'accepted');
    hostReservation = null;
    await flushWakeState();
    if (before?.status === 'idle' && !(await waitForWakeStart(sessionId))) {
      // The host accepted the prompt but the target never left idle. Sending it
      // again would only duplicate the prompt; the refs stay owed and visible,
      // automatic delivery stops, and only Wake now resends them.
      if (budgetTaken) refundBudget(budgetWindow, budgetKind);
      if (roomBudgetRooms.length) refundRoomAgentBudgets(roomBudgetWindow, roomBudgetRooms);
      budgetTaken = false;
      roomBudgetRooms = [];
      setPendingHold(sessionId, sendMessages, true);
      if (!options.manual) {
        // The automatic path is the one the Hub and phones cannot see from the
        // panel banner. Write the room notice before emitting, so a reader that
        // reacts to the event already finds it in the message flow.
        let noticeId: string | null = null;
        try {
          for (const group of sendGroups) {
            const id = await unconfirmedNotice({
              room: group.room,
              sessionId,
              pool: kind,
              count: heldMessageCount(group.room.id, sessionId),
            });
            if (id) noticeId = id;
          }
        } catch (error) {
          console.warn('Agent Rooms: could not write the unconfirmed-wake notice:', error);
        }
        await emit('wake-unconfirmed', {
          sessionId,
          rooms: sendGroups.map((group) => group.room.id),
          handles: sendGroups.map((group) => group.member.handle),
          queued: sendMessages.length,
          noticeId,
        });
      }
      recordWakeMetric(sendGroups.map((group) => group.room.id), sessionId, 'unconfirmed');
      // A held prompt stops automatic delivery, but a room-quota hold is not a
      // hold: those messages were never sent and still retry at the reset.
      if (roomBlockedGroups.length) {
        await queueRoomBudgetGroups(sessionId, roomBlockedGroups, retryAt);
        armWake(sessionId, retryWait(), 'agent', { roomBlocked: true });
      }
      return {
        status: 'queued',
        delivered: 0,
        queued: pendingCountForSession(sessionId),
        reason: 'unconfirmed',
        resetAt: budgetView().resetAt,
        message: 'the host accepted the wake prompt, but the session stayed idle',
      };
    }
    budgetTaken = false;
    roomBudgetRooms = [];
    forgetPending(sessionId, sendMessages);
    setWakeEventState(sendMessages, 'delivered');
    // Flush the cleared pending refs and the delivered event ids together; a
    // restart between this send and the next scan must not replay the event.
    await flushWakeState();
    await notifyQueueClearedFor(sendGroups.map((group) => group.room.id));
    if (kind === 'force') {
      const forceMessage = sendMessages.find((message) => message.wake === 'now');
      const who = options.forcedBy ?? (forceMessage?.author.handle || 'an agent');
      for (const group of sendGroups) {
        const systemEvents = uniqueSystemEvents(group.messages);
        if (systemEvents.length) {
          for (const systemEvent of systemEvents) {
            await announceSystemWake(group.room, systemEvent).catch((error) => {
              console.warn('Agent Rooms: could not write the system-wake audit notice:', error);
            });
          }
        } else {
          await announceForcedWake(group.room, [group.member.handle], who).catch((error) => {
            console.warn('Agent Rooms: could not write the force-wake audit notice:', error);
          });
        }
      }
    }
    await emit('wake', {
      sessionId,
      rooms: sendGroups.map((group) => group.room.id),
      handles: sendGroups.map((group) => group.member.handle),
      kind,
    });
    recordWakeMetric(sendGroups.map((group) => group.room.id), sessionId, `delivered-${kind}`);
    // The rooms that were over quota wait for the window; their messages were
    // never part of this prompt and stay pending.
    if (roomBlockedGroups.length) {
      await queueRoomBudgetGroups(sessionId, roomBlockedGroups, retryAt);
      armWake(sessionId, retryWait(), 'agent', { roomBlocked: true });
    }
    return {
      status: 'delivered',
      delivered: sendMessages.length,
      queued: pendingCountForSession(sessionId),
      resetAt: budgetView().resetAt,
    };
  } catch (error) {
    if (hostReservation) {
      const reservation = hostReservation;
      hostReservation = null;
      if (isHostLimitError(error)) {
        // 429 is authoritative: drop the temporary slot, correct the schedule
        // from the ledger (or bounded probe backoff), refund the pools, and
        // queue as host-limit without spending attempts or reporting failure.
        const nextAt = settleHostPrompt(reservation, 'limit') ?? (Date.now() + HOST_PROMPT_PROBE_BASE_MS);
        if (budgetTaken) refundBudget(budgetWindow, budgetKind);
        if (roomBudgetRooms.length) refundRoomAgentBudgets(roomBudgetWindow, roomBudgetRooms);
        budgetTaken = false;
        roomBudgetRooms = [];
        const targetGroups = sendGroups.length ? sendGroups : groups;
        let noticeId: string | null = null;
        if (targetGroups.length) {
          const hostNotice = await queueHostLimitGroups(sessionId, targetGroups, budgetKind, nextAt);
          noticeId = hostNotice.noticeId;
        }
        let armAt = nextAt;
        if (roomBlockedGroups.length) {
          const retryReset = budgetView().resetAt;
          await queueRoomBudgetGroups(sessionId, roomBlockedGroups, retryReset);
          armAt = Math.max(armAt, retryReset + 5_000);
        }
        armWake(sessionId, hostWaitDelay(armAt), budgetKind, {
          hostBlocked: true,
          dueAt: armAt,
          ...(roomBlockedGroups.length ? { roomBlocked: true } : {}),
        });
        await flushWakeState();
        return {
          status: 'queued',
          delivered: 0,
          queued: pendingCountForSession(sessionId),
          reason: 'host-limit',
          resetAt: nextAt,
          nextAt,
          noticeId,
        };
      }
      const code = (error as { code?: unknown } | null)?.code;
      settleHostPrompt(reservation, code === 'NOT_GRANTED' || code === 'DISABLED' ? 'drop' : 'keep-uncertain');
    }
    if (budgetTaken) refundBudget(budgetWindow, budgetKind);
    if (roomBudgetRooms.length) refundRoomAgentBudgets(roomBudgetWindow, roomBudgetRooms);
    const attempted = sendMessages.length ? sendMessages : messages;
    const detail = error instanceof Error ? error.message : String(error);
    if (options.manual) {
      // One click gets one answer. Retrying a hard send error here would turn
      // the click into a multi-minute request and could duplicate the prompt.
      console.warn(`Agent Rooms: Wake now could not wake ${sessionId}:`, detail);
      setPendingReason(sessionId, attempted, 'send-failed');
      await emit('wake-failed', { sessionId, message: wakeErrorText(error), retrying: false, manual: true, kind: budgetKind });
      recordWakeMetric([...new Set(attempted.map((message) => message.roomId))], sessionId, 'send-failed');
      await flushWakeState();
      return {
        status: 'queued',
        delivered: 0,
        queued: pendingCountForSession(sessionId),
        reason: 'send-failed',
        resetAt: budgetView().resetAt,
        message: wakeErrorText(error),
      };
    }
    const attempts = bumpAttempts(sessionId, attempted);
    console.warn(`Agent Rooms: could not wake ${sessionId} (attempt ${attempts}):`, detail);
    if (attempts <= MAX_WAKE_ATTEMPTS) {
      scheduleSave();
      const delay = Math.min(60_000, WAKE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
      armWake(sessionId, delay, budgetKind);
      await emit('wake-failed', { sessionId, message: wakeErrorText(error), retrying: true, kind: budgetKind });
      recordWakeMetric([...new Set(attempted.map((message) => message.roomId))], sessionId, 'send-failed');
      await flushWakeState();
      return {
        status: 'queued',
        delivered: 0,
        queued: pendingCountForSession(sessionId),
        reason: 'send-failed',
        resetAt: budgetView().resetAt,
      };
    }
    // Out of automatic attempts. The queue stays visible (and the pending refs
    // stay on disk) so the user can still press Wake now; a final notice tells
    // them what happened. A system event records the exhausted state but keeps
    // the same pending ref, so Wake now can still deliver it by hand.
    setWakeEventState(attempted, 'failed');
    setPendingReason(sessionId, attempted, 'send-failed');
    let noticeId: string | null = null;
    let failedEventId: string | null = null;
    try {
      const store = await readStore();
      const rooms = new Set(attempted.map((message) => message.roomId));
      for (const roomId of rooms) {
        const room = store.rooms.find((entry) => entry.id === roomId);
        if (!room) continue;
        const member = memberOf(room, sessionId);
        const systemEvents = uniqueSystemEvents(attempted.filter((message) => message.roomId === roomId));
        if (systemEvents.length) {
          for (const systemEvent of systemEvents) {
            const result = await queueNotice({
              room,
              pool: 'force',
              reason: 'send-failed',
              handles: member ? [member.handle] : [],
              systemEvent,
            });
            if (result.noticeId) noticeId = result.noticeId;
            failedEventId = failedEventId ?? systemEvent.id;
          }
          continue;
        }
        const result = await queueNotice({
          room,
          pool: budgetKind,
          reason: 'send-failed',
          handles: member ? [member.handle] : [],
        });
        if (result.noticeId) noticeId = result.noticeId;
      }
    } catch (noticeError) {
      console.warn('Agent Rooms: could not write the failed-wake notice:', noticeError);
    }
    await emit('wake-failed', {
      sessionId,
      message: wakeErrorText(error),
      retrying: false,
      kind: budgetKind,
      noticeId,
      ...(failedEventId ? { eventId: failedEventId } : {}),
    });
    recordWakeMetric([...new Set(attempted.map((message) => message.roomId))], sessionId, 'send-failed');
    // A room-quota hold is independent of the failed send: those messages were
    // never attempted and still get their window retry.
    if (roomBlockedGroups.length) {
      await queueRoomBudgetGroups(sessionId, roomBlockedGroups, budgetView().resetAt);
      armWake(sessionId, Math.min(WAKE_WINDOW_MS, Math.max(30_000, budgetView().resetAt - Date.now() + 5_000)), 'agent', { roomBlocked: true });
    }
    await flushWakeState();
    return {
      status: 'queued',
      delivered: 0,
      queued: pendingCountForSession(sessionId),
      reason: 'send-failed',
      resetAt: budgetView().resetAt,
      noticeId,
    };
  } finally {
    delivering.delete(sessionId);
  }
}

function wakeErrorText(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  switch (code) {
    case 'NOT_GRANTED':
      return 'the extension is not approved to send prompts';
    case 'RATE_LIMITED':
    case 'TOO_MANY_PROMPTS':
      return `the host prompt limit (${hostPromptLimit()}/hour) was reached`;
    case 'SESSION_NOT_FOUND':
      return 'the session no longer exists';
    case 'HOST_UNAVAILABLE':
      return 'OpenChamber did not answer';
    case 'HOST_TIMEOUT':
      return 'OpenChamber did not answer in time';
    default:
      return typeof code === 'string' && code ? `the host refused the wake (${code})` : 'the host did not accept the wake';
  }
}

// ---------------------------------------------------------------------------
// Queue view and the human "Wake now" path

type WakePendingView = {
  roomId: string;
  sessionId: string;
  handle: string;
  count: number;
  oldestAt: number;
  nextAt: number;
  attempts: number;
  failed: boolean;
  held: boolean;
  reason: WakeQueueReason | null;
  queuedAt: number | null;
  // A queue row caused by a system decision event. The panel shows its label
  // instead of making it look like ordinary mention chatter.
  system: boolean;
  event: string | null;
  eventId: string | null;
};

async function pendingView(resetAt: number): Promise<WakePendingView[]> {
  const pending = wakeState.pending;
  if (!pending) return [];
  let store: Store | null = null;
  const cache = new Map<string, Message[]>();
  const rows: WakePendingView[] = [];
  for (const [sessionId, refs] of Object.entries(pending)) {
    if (!Array.isArray(refs) || !refs.length) continue;
    if (!store) store = await readStore();
    const byRoom = new Map<string, {
      count: number;
      oldestAt: number;
      attempts: number;
      held: boolean;
      reason: WakeQueueReason | null;
      queuedAt: number | null;
      event: string | null;
      eventId: string | null;
    }>();
    for (const ref of refs) {
      if (!store.rooms.some((room) => room.id === ref.roomId)) continue;
      let list = cache.get(ref.roomId);
      if (!list) {
        list = await readMessages(ref.roomId);
        cache.set(ref.roomId, list);
      }
      const message = list.find((entry) => entry.id === ref.id);
      const entry = byRoom.get(ref.roomId) ?? {
        count: 0,
        oldestAt: 0,
        attempts: 0,
        held: false,
        reason: null,
        queuedAt: null,
        event: null,
        eventId: null,
      };
      entry.count += 1;
      entry.attempts = Math.max(entry.attempts, Number(ref.attempts) || 0);
      entry.held = entry.held || ref.hold === true;
      entry.reason = entry.reason ?? ref.reason ?? null;
      if (typeof ref.queuedAt === 'number' && Number.isFinite(ref.queuedAt)) {
        entry.queuedAt = entry.queuedAt === null ? ref.queuedAt : Math.min(entry.queuedAt, ref.queuedAt);
      }
      entry.event = entry.event ?? ref.event ?? message?.systemWake?.label ?? null;
      entry.eventId = entry.eventId ?? ref.eventId ?? message?.systemWake?.id ?? null;
      if (message) entry.oldestAt = entry.oldestAt ? Math.min(entry.oldestAt, message.ts) : message.ts;
      byRoom.set(ref.roomId, entry);
    }
    for (const [roomId, entry] of byRoom) {
      const room = store.rooms.find((candidate) => candidate.id === roomId);
      if (!room) continue;
      const member = memberOf(room, sessionId);
      rows.push({
        roomId,
        sessionId,
        handle: member?.handle ?? 'agent',
        count: entry.count,
        oldestAt: entry.oldestAt,
        nextAt: wakeTimers.get(sessionId)?.dueAt ?? (entry.held ? 0 : resetAt),
        attempts: entry.attempts,
        failed: entry.attempts > MAX_WAKE_ATTEMPTS,
        held: entry.held,
        reason: entry.reason,
        queuedAt: entry.queuedAt,
        system: Boolean(entry.eventId),
        event: entry.event,
        eventId: entry.eventId,
      });
    }
  }
  rows.sort((a, b) => (a.oldestAt - b.oldestAt) || a.roomId.localeCompare(b.roomId) || a.sessionId.localeCompare(b.sessionId));
  return rows;
}

async function wakeView() {
  const view = budgetView();
  const quota = quotaSnapshotFor();
  wakeState.quota = quota;
  return {
    ...view,
    hostPrompt: hostPromptView(),
    quota,
    pending: await pendingView(view.resetAt),
    metrics: metricsView(),
    quotaNotices: { ...(wakeState.quotaNotices ?? {}) },
  };
}

// Wake one session now, on the force pool, regardless of the agent or human
// pools. Only the local panel reaches this route: the service listens on
// loopback and every request carries the host's service token.
async function wakeNow(roomId: string, sessionId: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  if (!memberOf(room, sessionId)) {
    throw new HttpError(400, 'That session is not a member of this room.');
  }
  const refs = (wakeState.pending?.[sessionId] ?? []).filter((ref) => ref.roomId === room.id);
  if (!refs.length) {
    return {
      ok: true,
      delivered: 0,
      queued: 0,
      reason: 'nothing-pending',
      resetAt: budgetView().resetAt,
      nextAt: null,
      hostPrompt: hostPromptView(),
    };
  }
  // A scheduled retry must not race the explicit request.
  disarmWake(sessionId);
  // Wake now is the only path that may resend a held prompt: release the hold
  // for this room before the delivery resolves its messages.
  let released = false;
  for (const ref of refs) {
    if (!ref.hold) continue;
    delete ref.hold;
    released = true;
    if (ref.eventId && wakeState.events?.[ref.eventId]) wakeState.events[ref.eventId].state = 'pending';
  }
  if (released) scheduleSave();
  const outcome = await deliverWake(sessionId, { force: true, forcedBy: '你', manual: true, hintKind: 'force' });
  return {
    ok: true,
    delivered: outcome.delivered,
    queued: outcome.queued,
    reason: outcome.reason ?? null,
    resetAt: outcome.resetAt,
    nextAt: outcome.nextAt ?? null,
    hostPrompt: hostPromptView(),
    noticeId: outcome.noticeId ?? null,
    message: outcome.message ?? null,
  };
}

// ---------------------------------------------------------------------------
// Marks (unread counts on session rows)

const lastMarks = new Map<string, string>();
let lastMarksAt = 0;
let marksDirty = true;
let marksRunning = false;
let markQueue: { sessionId: string; mark: { icon: string; tone: string; text: string } | null; signature: string }[] = [];

function queueMark(sessionId: string, count: number, roomNames: string[]): void {
  const signature = count ? `${count}:${roomNames.slice(0, 3).join(',')}` : '';
  if ((lastMarks.get(sessionId) ?? '') === signature) return;
  const text = roomNames.length > 1
    ? `${count} unread in ${roomNames.length} rooms`
    : `${count} unread in #${roomNames[0] ?? 'a room'}`;
  const entry = {
    sessionId,
    signature,
    mark: count
      ? { icon: 'chat-3', tone: (count >= 3 ? 'warning' : 'info') as 'warning' | 'info', text: text.slice(0, MARK_TEXT_MAX) }
      : null,
  };
  const existing = markQueue.findIndex((item) => item.sessionId === sessionId);
  if (existing >= 0) markQueue[existing] = entry;
  else markQueue.push(entry);
}

async function refreshMarks(store: Store, cache?: Map<string, Message[]>): Promise<void> {
  if (marksRunning) return;
  const now = Date.now();
  if (!marksDirty && now - lastMarksAt < 30_000) return;
  if (now - lastMarksAt < MARK_REFRESH_MS) {
    marksDirty = true;
    return;
  }
  lastMarksAt = now;
  marksDirty = false;
  marksRunning = true;

  try {
    const totals = new Map<string, { count: number; rooms: string[] }>();
    for (const room of store.rooms) {
      const messages = cache?.get(room.id) ?? await readMessages(room.id);
      for (const member of room.members) {
        const count = visibleMessages(room, member, messages);
        if (!count) continue;
        const entry = totals.get(member.sessionId) ?? { count: 0, rooms: [] };
        entry.count += count;
        entry.rooms.push(room.name);
        totals.set(member.sessionId, entry);
      }
    }
    for (const [sessionId, entry] of totals) queueMark(sessionId, entry.count, entry.rooms);
    for (const sessionId of lastMarks.keys()) {
      if (!totals.has(sessionId)) queueMark(sessionId, 0, []);
    }

    const updates = markQueue.splice(0, MAX_MARK_UPDATES);
    for (const update of updates) {
      try {
        await host.setMark({ sessionId: update.sessionId }, update.mark);
        if (update.signature) lastMarks.set(update.sessionId, update.signature);
        else lastMarks.delete(update.sessionId);
      } catch (error) {
        console.warn('Agent Rooms: could not set a session mark:', error);
        markQueue.push(update);
        break;
      }
    }
    if (markQueue.length) marksDirty = true;
  } finally {
    marksRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Polling the store

let scanning = false;
let storeMtime = 0;

async function scan(): Promise<void> {
  if (scanning) return;
  scanning = true;
  try {
    let roomsChanged = false;
    try {
      const stat = await fs.stat(ROOMS_FILE);
      if (stat.mtimeMs !== storeMtime) {
        storeMtime = stat.mtimeMs;
        roomsChanged = true;
      }
    } catch {
      // No store yet.
    }
    const store = await readStore();
    if (roomsChanged) {
      marksDirty = true;
      void emit('rooms-changed', { at: Date.now() });
    }

    let cursorsChanged = false;
    let freshAny = false;
    let newMessages = false;
    const messagesByRoom = new Map<string, Message[]>();
    for (const room of store.rooms) {
      const messages = await readMessages(room.id);
      messagesByRoom.set(room.id, messages);
      const cursor = wakeState.cursors[room.id];
      if (!cursor) {
        // Discovered while running: start from the beginning of this room.
        wakeState.cursors[room.id] = { lastId: '', lastTs: 0 };
        cursorsChanged = true;
      }
      const active = wakeState.cursors[room.id]!;
      const index = messages.findIndex((message) => message.id === active.lastId);
      const fresh = active.lastId && index >= 0
        ? messages.slice(index + 1)
        : messages.filter((message) => message.ts > active.lastTs);
      if (!fresh.length) continue;
      for (const message of fresh) scheduleWake(room, message);
      const last = fresh[fresh.length - 1]!;
      wakeState.cursors[room.id] = { lastId: last.id, lastTs: last.ts };
      cursorsChanged = true;
      marksDirty = true;
      freshAny = true;
      if (fresh.some((message) => !message.silent || message.notice === true)) newMessages = true;
    }
    if (cursorsChanged) await flushWakeState();
    syncQuotaSnapshot();
    await evaluateQuotaNotices(Date.now(), store).catch((error) => {
      console.warn('Agent Rooms: could not evaluate quota notices:', error);
    });
    if (newMessages) {
      // One event per scan: the panel reloads the thread on it, and this stays
      // inside the host's 30-events-per-second cap for a burst.
      void emit('message', { roomIds: store.rooms.map((room) => room.id), at: Date.now() });
    }
    if (freshAny) void emit('rooms-changed', { at: Date.now() });
    void refreshMarks(store, messagesByRoom).catch((error) => {
      console.warn('Agent Rooms: could not refresh marks:', error);
    });
  } catch (error) {
    console.warn('Agent Rooms: scan failed:', error);
  } finally {
    scanning = false;
  }
}

// ---------------------------------------------------------------------------
// HTTP

const json = (res: http.ServerResponse, status: number, body: JsonValue, localAddressing = false, preserveDocExportPath = false): void => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  // This exact endpoint's successful payload contains only service-generated filename/path.
  // Preserve those values verbatim so they still identify the file on disk; all other API
  // responses, including every error response, keep the existing global session redaction.
  let payload = localAddressing ? redactLocalStatePayload(body) : redactApiPayload(body);
  if (preserveDocExportPath && body && typeof body === 'object' && !Array.isArray(body)
    && body.ok === true && typeof body.fileName === 'string' && typeof body.path === 'string') {
    payload = { ...(payload as Record<string, unknown>), fileName: body.fileName, path: body.path };
  }
  res.end(JSON.stringify(payload));
};

const MAX_BODY_CHARS = 1_000_000;

const readBody = (req: http.IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  // Accumulate raw bytes: `body += chunk` corrupts a multi-byte UTF-8
  // character that straddles a TCP chunk boundary (Chinese attachment names).
  const chunks: Buffer[] = [];
  let bytes = 0;
  let tooLarge = false;
  // One UTF-8 character encodes to at most 4 bytes, so a body over
  // MAX_BODY_CHARS * 4 bytes can never decode to MAX_BODY_CHARS characters.
  // Rejecting there avoids buffering a 20 MiB base64 upload only to refuse it.
  const maxBytes = MAX_BODY_CHARS * 4;
  req.on('data', (chunk: Buffer | string) => {
    if (tooLarge) return;
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    bytes += buffer.length;
    if (bytes > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
      return;
    }
    chunks.push(buffer);
  });
  req.on('end', () => {
    if (tooLarge) {
      reject(new HttpError(413, 'Request body is too large.'));
      return;
    }
    const body = Buffer.concat(chunks).toString('utf8');
    if (body.length > MAX_BODY_CHARS) {
      reject(new HttpError(413, 'Request body is too large.'));
      return;
    }
    resolve(body);
  });
  req.on('error', reject);
});

function authorized(header: string | undefined): boolean {
  const expected = `Bearer ${token}`;
  if (!header || header.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(header), Buffer.from(expected));
  } catch {
    return false;
  }
}

function parseJson<T>(body: string): T {
  if (!body.trim()) return {} as T;
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON.');
  }
}

function roomView(room: Room, last: Message | null, messageCount: number) {
  return {
    id: room.id,
    name: room.name,
    createdAt: room.createdAt,
    notify: room.notify,
    remote: room.remote === true,
    owner: room.owner ?? (room.createdBy === 'user' ? 'you' : undefined),
    leadSessionId: leadSessionOf(room),
    members: room.members.map((member) => ({
      sessionId: member.sessionId,
      handle: member.handle,
      joinedAt: member.joinedAt,
    })),
    messageCount,
    lastMessage: last
      ? {
        id: last.id,
        ts: last.ts,
        author: { kind: last.author.kind, handle: last.author.handle },
        text: last.text,
        mentions: last.mentions,
        ...(last.notice === true ? { notice: true } : {}),
      }
      : null,
  };
}

// ---------------------------------------------------------------------------
// 0.4.2 H1/H2 (#56/#57) system status
//
// Reading side only. The service compares its own SERVICE_VERSION and the
// plugin's runtime telemetry against the installed <ext root>/package.json
// version, then merges everything into one notice the panel can render. Any
// missing / malformed / stale / future telemetry is treated as unknown and
// never warns.

async function readExtensionPackageVersionRaw(): Promise<unknown> {
  try {
    const raw = await fs.readFile(EXTENSION_PACKAGE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown } | null;
    return parsed && typeof parsed === 'object' ? parsed.version ?? null : null;
  } catch {
    return null;
  }
}

async function readPluginStatusRaw(): Promise<unknown> {
  try {
    const raw = await fs.readFile(PLUGIN_STATUS_FILE, 'utf8');
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

// Plan A1: the service stamps a tiny `service` block into the same runtime
// file the plugin writes (DATA_DIR/runtime/plugin-status.json). It does this
// once at startup, best-effort. The plugin's valid top-level fields are
// preserved, invalid fields and unknown keys are dropped, and any failure is
// swallowed so startup, /health and /state never depend on the write.
function pluginFieldsForMerge(existing: unknown): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return fields;
  const record = existing as Record<string, unknown>;
  if (record.schema !== PLUGIN_STATUS_SCHEMA) return fields;
  const runtimeVersion = typeof record.runtimeVersion === 'string' && SEMVER_RE.test(record.runtimeVersion.trim())
    ? record.runtimeVersion.trim()
    : null;
  if (runtimeVersion) fields.runtimeVersion = runtimeVersion;
  if (typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) && record.updatedAt > 0) {
    fields.updatedAt = record.updatedAt;
  }
  if (typeof record.startedAt === 'number' && Number.isFinite(record.startedAt) && record.startedAt > 0) {
    fields.startedAt = record.startedAt;
  }
  if (record.tools === 'ready' || record.tools === 'unavailable') fields.tools = record.tools;
  return fields;
}

function mergeServiceStatus(existing: unknown, now: number): Record<string, unknown> {
  return {
    schema: PLUGIN_STATUS_SCHEMA,
    ...pluginFieldsForMerge(existing),
    service: {
      runtimeVersion: SERVICE_VERSION,
      updatedAt: now,
      startedAt: SERVICE_STARTED_AT,
    },
  };
}

// 0.4.2 integration (#56/#57 + #62): same atomic-write helper the rest of the
// service uses (sibling temp + bounded rename retry + temp cleanup). The tiny
// runtime telemetry write is best-effort and never throws.
async function writeServiceStatus(): Promise<void> {
  try {
    let existing: unknown = null;
    try {
      existing = JSON.parse(await fs.readFile(PLUGIN_STATUS_FILE, 'utf8'));
    } catch {
      existing = null;
    }
    const payload = JSON.stringify(mergeServiceStatus(existing, Date.now()), null, 2);
    await fs.mkdir(path.dirname(PLUGIN_STATUS_FILE), { recursive: true });
    await atomicWriteFile(PLUGIN_STATUS_FILE, payload);
  } catch {
    // Best-effort telemetry only.
  }
}

async function systemStatusAnswer(): Promise<SystemStatus> {
  const [installedVersionRaw, pluginStatusRaw] = await Promise.all([
    readExtensionPackageVersionRaw(),
    readPluginStatusRaw(),
  ]);
  return buildSystemStatus({
    installedVersionRaw,
    serviceVersionRaw: SERVICE_VERSION,
    pluginStatusRaw,
    loadCheck: { status: loadCheck.status },
    now: Date.now(),
  });
}

// Startup sweep for leftover self-check dirs (e.g. after a killed service):
// removes only `agent-rooms-loadcheck-*` entries older than 1h. Fresh dirs and
// any directory without the prefix are kept. Best effort, never throws.
async function sweepStaleLoadCheckDirs(): Promise<void> {
  try {
    const now = Date.now();
    const entries = await fs.readdir(os.tmpdir(), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(LOAD_CHECK_TEMP_PREFIX)) continue;
      const dir = path.join(os.tmpdir(), entry.name);
      try {
        const stat = await fs.stat(dir);
        if (now - stat.mtimeMs <= LOAD_CHECK_STALE_MS) continue;
        await fs.rm(dir, { recursive: true, force: true });
      } catch {
        // Best effort: a concurrent removal or locked entry never fails startup.
      }
    }
  } catch {
    // Best effort: an unreadable temp root never fails startup.
  }
}

// Runs once at startup, asynchronously: spawn `process.execPath` with
// `--input-type=module` to import the installed plugin/index.js and check the
// default export exposes setup(). It does not call setup, uses a throwaway
// temp dir for cwd/HOME/APPDATA/data dirs, times out after 5s, cleans up, and
// never blocks or fails service startup or listen. It only proves the disk
// install is importable; it is not the in-process state of OpenCode's plugin
// loader.
function runPluginLoadCheck(): Promise<void> {
  if (loadCheckRun) return loadCheckRun;
  loadCheckRun = (async () => {
    let tempDir: string | null = null;
    let childCode: number | null = null;
    await sweepStaleLoadCheckDirs();
    try {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), LOAD_CHECK_TEMP_PREFIX));
      tempDir = dir;
      const tempHome = path.join(dir, 'home');
      const tempAppData = path.join(dir, 'appdata');
      const tempLocalAppData = path.join(dir, 'localappdata');
      const tempXdgConfig = path.join(dir, 'xdg-config');
      const tempXdgData = path.join(dir, 'xdg-data');
      const tempXdgCache = path.join(dir, 'xdg-cache');
      const tempTmp = path.join(dir, 'tmp');
      const tempData = path.join(dir, 'data');
      const tempLeads = path.join(dir, 'leads');
      const tempServiceData = path.join(dir, 'service-data');
      await Promise.all([
        tempHome,
        tempAppData,
        tempLocalAppData,
        tempXdgConfig,
        tempXdgData,
        tempXdgCache,
        tempTmp,
        tempData,
        tempLeads,
        tempServiceData,
      ].map((entry) => fs.mkdir(entry, { recursive: true })));
      const childEnv: NodeJS.ProcessEnv = {
        HOME: tempHome,
        USERPROFILE: tempHome,
        APPDATA: tempAppData,
        LOCALAPPDATA: tempLocalAppData,
        XDG_CONFIG_HOME: tempXdgConfig,
        XDG_DATA_HOME: tempXdgData,
        XDG_CACHE_HOME: tempXdgCache,
        TEMP: tempTmp,
        TMP: tempTmp,
        OPENCHAMBER_AGENT_ROOMS_DIR: tempData,
        OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: tempLeads,
        OPENCHAMBER_SERVICE_DATA_DIR: tempServiceData,
        OPENCHAMBER_AGENT_ROOMS_LOAD_CHECK_ENTRY: PLUGIN_ENTRY_FILE,
      };
      // Desktop hosts launch OpenCode through the Electron binary in Node mode
      // (ELECTRON_RUN_AS_NODE=1). A child spawned with the same process.execPath
      // must keep that flag or Electron would start the app instead of Node.
      const electronRunAsNode = (process.versions as Record<string, string | undefined>).electron
        ? '1'
        : process.env.ELECTRON_RUN_AS_NODE;
      if (electronRunAsNode) childEnv.ELECTRON_RUN_AS_NODE = electronRunAsNode;
      // Keep only what the Node binary itself needs to start on each platform.
      for (const key of ['PATH', 'Path', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS']) {
        if (process.env[key] !== undefined) childEnv[key] = process.env[key];
      }
      childCode = await new Promise<number | null>((resolve) => {
        let settled = false;
        const finish = (value: number | null): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        try {
          const child = spawn(process.execPath, ['--input-type=module', '-e', PLUGIN_LOAD_CHECK_SCRIPT], {
            cwd: dir,
            env: childEnv,
            stdio: ['ignore', 'ignore', 'ignore'],
            windowsHide: true,
            timeout: PLUGIN_LOAD_CHECK_TIMEOUT_MS,
            killSignal: 'SIGKILL',
          });
          child.once('error', () => finish(null));
          child.once('exit', (code) => finish(code));
        } catch {
          finish(null);
        }
      });
    } catch {
      childCode = null;
    }
    // Remove the throwaway dir BEFORE publishing loadCheck, so a caller that
    // observes loadCheck leaving `pending` also observes the dir already gone.
    if (tempDir) {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true });
          break;
        } catch {
          await sleep(50);
        }
      }
    }
    loadCheck = childCode === 0
      ? { status: 'ok', code: null }
      : { status: 'failed', code: 'AR_PLUGIN_LOAD_FAILED' };
    if (loadCheck.status === 'failed') {
      console.warn('Agent Rooms: plugin load self-check failed (AR_PLUGIN_LOAD_FAILED).');
    }
  })();
  return loadCheckRun;
}

async function stateAnswer() {
  const store = await readStore();
  const leadData = await leadSnapshot();
  const rooms = [];
  let pendingApprovals = 0;
  for (const room of store.rooms) {
    const messages = await readMessages(room.id);
    const docs = await readDocIndex(room.id);
    const tickets = await readTicketStore(room.id).catch(() => null);
    const approvals = await readApprovalStore(room.id).catch(() => null);
    const ticketList = tickets?.tickets ?? [];
    const approvalList = approvals?.approvals ?? [];
    const roomPending = approvalList.filter((approval) => approval.status === 'pending').length;
    pendingApprovals += roomPending;
    const lastMentionAt = messages.reduce(
      (max, message) => (mentionsUser(message, room) ? Math.max(max, message.ts) : max),
      0,
    );
    rooms.push({
      ...roomView(room, messages[messages.length - 1] ?? null, messages.length),
      lastMentionAt,
      docCount: docs.docs.length,
      docUpdatedAt: docs.docs.reduce((max, doc) => Math.max(max, doc.updatedAt), 0),
      ticketCount: ticketList.filter(isActiveTicket).length,
      ticketTotal: ticketList.length,
      ticketUpdatedAt: ticketList.reduce((max, ticket) => Math.max(max, ticket.updatedAt), 0),
      approvalCount: approvalList.length,
      pendingApprovals: roomPending,
      approvalUpdatedAt: approvalList.reduce((max, approval) => Math.max(max, approval.updatedAt), 0),
    });
  }
  rooms.sort((a, b) => (b.lastMessage?.ts ?? b.createdAt) - (a.lastMessage?.ts ?? a.createdAt));
  return {
    version: VERSION,
    storage: DATA_DIR,
    wake: await wakeView(),
    leads: leadData.ids,
    leadsDir: leadData.dir,
    leadEntries: leadData.entries,
    pendingApprovals,
    rooms,
    system: await systemStatusAnswer(),
  };
}

async function listDocs(roomId: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  const index = await readDocIndex(room.id);
  const ticketStore = await readTicketStore(room.id).catch(() => null);
  const ticketNums = new Map((ticketStore?.tickets ?? []).map((ticket) => [ticket.id, ticket.num]));
  const docs = index.docs
    .map((doc) => docView(doc, doc.ticketId ? ticketNums.get(doc.ticketId) ?? null : null))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const archived = index.docs.filter((doc) => (doc.archivedAt ?? null) !== null).length;
  return {
    roomId: room.id,
    docs,
    counts: { active: index.docs.length - archived, archived, total: index.docs.length },
  };
}

async function readDocDetail(roomId: string, docId: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  const index = await readDocIndex(room.id);
  const doc = findDoc(index, docId);
  if (!doc) throw new HttpError(404, 'Document not found.');
  const content = await readDocContent(room.id, doc);
  let ticketNum: number | null = null;
  if (doc.ticketId) {
    const ticketStore = await readTicketStore(room.id).catch(() => null);
    ticketNum = ticketStore?.tickets.find((ticket) => ticket.id === doc.ticketId)?.num ?? null;
  }
  return { doc: docView(doc, ticketNum), content };
}

function duplicateDocNameError(duplicate: Doc): HttpError {
  if ((duplicate.archivedAt ?? null) !== null) {
    return new HttpError(
      409,
      `a document named "${duplicate.title}" already exists (${duplicate.id}) and is archived. Restore it from Archived or use another title.`,
    );
  }
  return new HttpError(
    409,
    `a document named "${duplicate.title}" already exists (${duplicate.id}). Pass { "doc": "${duplicate.id}" } to update it.`,
  );
}

function ticketForDocRef(ticketStore: TicketStore, raw: string): Ticket | null {
  return ticketStore.tickets.find((ticket) => ticket.id === raw || `#${ticket.num}` === raw) ?? null;
}

function docTicketMissingError(room: Room, raw: string): HttpError {
  return new HttpError(400, `no ticket matches "${raw}" in #${room.name}. Use room_ticket_list to list them.`);
}

function isTerminalTicketStatus(status: TicketStatus): boolean {
  return status === 'done' || status === 'cancelled';
}

async function createDoc(
  roomId: string,
  input: {
    title?: unknown;
    content?: unknown;
    summary?: unknown;
    format?: unknown;
    ticketId?: unknown;
    archived?: unknown;
  },
) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const index = await readDocIndex(room.id);
    if (input.ticketId !== undefined && input.ticketId !== null && typeof input.ticketId !== 'string') {
      throw new HttpError(400, 'ticketId must be a string or null.');
    }
    if (input.archived !== undefined && typeof input.archived !== 'boolean') {
      throw new HttpError(400, 'archived must be a boolean.');
    }
    if (input.archived !== undefined) {
      throw new HttpError(400, 'archived is not accepted when creating a document.');
    }
    const now = Date.now();
    let ticketId: string | null = null;
    let ticketNum: number | null = null;
    let archivedAt: number | null = null;
    if (typeof input.ticketId === 'string') {
      const raw = input.ticketId.trim();
      if (!raw) throw new HttpError(400, 'ticketId must be a non-empty ticket reference or null.');
      const ticketStore = await readTicketStore(room.id);
      const ticket = ticketForDocRef(ticketStore, raw);
      if (!ticket) throw docTicketMissingError(room, raw);
      ticketId = ticket.id;
      ticketNum = ticket.num;
      if (isTerminalTicketStatus(ticket.status)) archivedAt = now;
    }
    if (index.docs.length >= MAX_DOCS_PER_ROOM) {
      throw new HttpError(
        409,
        `#${room.name} already has ${MAX_DOCS_PER_ROOM} documents (archived documents still count toward the limit). Delete archived documents first.`,
      );
    }
    const title = cleanDocTitle(input.title);
    const duplicate = index.docs.find((doc) => normalize(doc.title) === normalize(title));
    if (duplicate) throw duplicateDocNameError(duplicate);
    const content = cleanDocContent(input.content);
    const format = cleanDocFormat(input.format);
    const author: DocAuthor = { kind: 'user', handle: 'you' };
    const doc: Doc = {
      id: newId('d'),
      roomId: room.id,
      title,
      format,
      summary: cleanDocSummary(input.summary, content),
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
      `Document "${title}" added by the user (${doc.id}, rev ${doc.rev}, ${formatBytes(doc.bytes)}).`,
      doc,
    );
    return docView(doc, ticketNum);
  });
}

async function updateDoc(
  roomId: string,
  docId: string,
  input: {
    title?: unknown;
    content?: unknown;
    summary?: unknown;
    format?: unknown;
    ticketId?: unknown;
    archived?: unknown;
  },
) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const index = await readDocIndex(room.id);
    const doc = findDoc(index, docId);
    if (!doc) throw new HttpError(404, 'Document not found.');
    if (input.ticketId !== undefined && input.ticketId !== null && typeof input.ticketId !== 'string') {
      throw new HttpError(400, 'ticketId must be a string or null.');
    }
    if (input.archived !== undefined && typeof input.archived !== 'boolean') {
      throw new HttpError(400, 'archived must be a boolean.');
    }
    const ticketIdProvided = input.ticketId !== undefined;
    const archivedProvided = input.archived !== undefined;
    let ticketRefRaw: string | null = null;
    if (typeof input.ticketId === 'string') {
      ticketRefRaw = input.ticketId.trim();
      if (!ticketRefRaw) throw new HttpError(400, 'ticketId must be a non-empty ticket reference or null.');
      if (archivedProvided) throw new HttpError(400, 'pass either ticket or archived, not both.');
    }
    const now = Date.now();
    const currentTicketId = doc.ticketId ?? null;
    const currentArchivedAt = doc.archivedAt ?? null;
    const ticketStore = (ticketIdProvided || archivedProvided || currentTicketId)
      ? await readTicketStore(room.id)
      : null;
    if (archivedProvided && currentTicketId !== null && !(ticketIdProvided && input.ticketId === null)) {
      const boundTicket = ticketStore?.tickets.find((ticket) => ticket.id === currentTicketId) ?? null;
      if (boundTicket) {
        throw new HttpError(
          400,
          `manual archive is only for unbound documents; this document follows ticket #${boundTicket.num} (${boundTicket.status}).`,
        );
      }
      throw new HttpError(400, 'manual archive is only for unbound documents; this document follows a ticket.');
    }
    let nextTicketId = currentTicketId;
    let nextArchivedAt = currentArchivedAt;
    let nextTicketNum: number | null = null;
    if (ticketIdProvided) {
      if (input.ticketId === null) {
        nextTicketId = null;
        // Only a real unbind restores an archived unbound document to active.
        // Repeating ticketId:null on an unbound document is a no-op and must
        // preserve archivedAt (including content edits that echo ticketId:null).
        if (currentTicketId !== null) nextArchivedAt = null;
      } else {
        const ticket = ticketStore && ticketRefRaw ? ticketForDocRef(ticketStore, ticketRefRaw) : null;
        if (!ticket || !ticketRefRaw) throw docTicketMissingError(room, ticketRefRaw ?? '');
        nextTicketId = ticket.id;
        nextTicketNum = ticket.num;
        if (isTerminalTicketStatus(ticket.status)) {
          nextArchivedAt = currentArchivedAt ?? now;
        } else {
          nextArchivedAt = null;
        }
      }
    } else {
      nextTicketNum = currentTicketId
        ? ticketStore?.tickets.find((ticket) => ticket.id === currentTicketId)?.num ?? null
        : null;
    }
    if (archivedProvided) {
      nextArchivedAt = input.archived === true ? (nextArchivedAt ?? now) : null;
    }

    const contentFieldsPresent = input.title !== undefined || input.content !== undefined
      || input.summary !== undefined || input.format !== undefined;
    const metadataChanged = nextTicketId !== currentTicketId || nextArchivedAt !== currentArchivedAt;

    if (!contentFieldsPresent) {
      if (!metadataChanged) return docView(doc, nextTicketNum);
      const next: Doc = {
        ...doc,
        ticketId: nextTicketId,
        archivedAt: nextArchivedAt,
        updatedAt: now,
      };
      index.docs = index.docs.map((entry) => (entry.id === doc.id ? next : entry));
      await writeDocIndex(room.id, index);
      return docView(next, nextTicketNum);
    }

    const title = input.title === undefined ? doc.title : cleanDocTitle(input.title);
    if (title !== doc.title) {
      const duplicate = index.docs.find((entry) => entry.id !== doc.id && normalize(entry.title) === normalize(title));
      if (duplicate) throw duplicateDocNameError(duplicate);
    }
    const content = input.content === undefined ? await readDocContent(room.id, doc) : cleanDocContent(input.content);
    const format = cleanDocFormat(input.format, doc.format);
    const summary = input.summary !== undefined || input.content !== undefined
      ? cleanDocSummary(input.summary, content)
      : doc.summary;
    const next: Doc = {
      ...doc,
      title,
      format,
      summary,
      ticketId: nextTicketId,
      archivedAt: nextArchivedAt,
      updatedAt: now,
      updatedBy: { kind: 'user', handle: 'you' },
      bytes: Buffer.byteLength(content, 'utf8'),
      rev: doc.rev + 1,
    };
    await writeDocContent(room.id, next, content);
    if (format !== doc.format) await removeDocContent(room.id, doc);
    index.docs = index.docs.map((entry) => (entry.id === doc.id ? next : entry));
    await writeDocIndex(room.id, index);
    await appendDocEvent(
      room,
      `Document "${title}" updated by the user (${doc.id}, rev ${next.rev}, ${formatBytes(next.bytes)}).`,
      next,
    );
    return docView(next, nextTicketNum);
  });
}

async function deleteDoc(roomId: string, docId: string) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const index = await readDocIndex(room.id);
    const doc = findDoc(index, docId);
    if (!doc) throw new HttpError(404, 'Document not found.');
    await removeDocContent(room.id, doc);
    index.docs = index.docs.filter((entry) => entry.id !== doc.id);
    await writeDocIndex(room.id, index);
    await appendDocEvent(
      room,
      `Document "${doc.title}" removed by the user (${doc.id}, last rev ${doc.rev}, ${formatBytes(doc.bytes)}).`,
      doc,
    );
    return { removed: true, id: doc.id };
  });
}

// Permanently delete up to 200 archived documents as one atomic operation.
// Content files are first renamed into a sibling staging directory, then the
// document index is rewritten once, then the staged files are unlinked. Any
// failure before the index commit rolls the staged files back to their
// original paths and leaves the index untouched.
async function bulkDeleteDocs(roomId: string, input: { ids?: unknown }) {
  const rawIds = input?.ids;
  if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > BULK_DELETE_MAX) {
    throw new HttpError(400, `ids must contain 1-${BULK_DELETE_MAX} unique document ids.`);
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const id of rawIds) {
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) {
      throw new HttpError(400, `ids must contain 1-${BULK_DELETE_MAX} unique document ids.`);
    }
    seen.add(id);
    ids.push(id);
  }
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const index = await readDocIndex(room.id);
    await cleanupBulkDeleteStaging(room.id).catch((error) => {
      console.warn(`Agent Rooms: could not clean bulk-delete staging files for ${room.id}:`, error);
    });
    const targets: Array<{ doc: Doc; originalPath: string }> = [];
    for (const id of ids) {
      const doc = index.docs.find((entry) => entry.id === id);
      if (!doc || (doc.archivedAt ?? null) === null) {
        throw new HttpError(400, 'all ids must exist and be archived; nothing was deleted.');
      }
      try {
        const originalPath = docContentFile(room.id, doc);
        const stat = await fs.stat(originalPath);
        if (!stat.isFile()) throw new Error('document content is not a regular file');
        const handle = await fs.open(originalPath, 'r');
        await handle.close();
        targets.push({ doc, originalPath });
      } catch {
        throw new HttpError(400, 'all ids must exist and be archived; nothing was deleted.');
      }
    }
    let stagingDir: string | null = null;
    const staged: Array<{ originalPath: string; stagedPath: string }> = [];
    const rollbackStaged = async () => {
      for (const entry of staged.slice().reverse()) {
        try {
          await fs.rename(entry.stagedPath, entry.originalPath);
        } catch (rollbackError) {
          console.warn('Agent Rooms: could not roll back a staged archived document:', rollbackError);
        }
      }
      if (stagingDir) {
        await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
    };
    try {
      stagingDir = path.join(
        workspaceDir(room.id),
        `${BULK_DELETE_STAGING_PREFIX}${process.pid}-${randomBytes(4).toString('hex')}`,
      );
      await fs.mkdir(stagingDir, { recursive: true });
      for (const { doc, originalPath } of targets) {
        const stagedPath = path.join(stagingDir, `${doc.id}.${doc.format === 'text' ? 'txt' : 'md'}`);
        await fs.rename(originalPath, stagedPath);
        staged.push({ originalPath, stagedPath });
      }
    } catch (error) {
      await rollbackStaged();
      console.warn('Agent Rooms: could not stage archived documents for deletion:', error);
      throw new HttpError(500, BULK_DELETE_FAILED_MESSAGE);
    }
    const deleteIds = new Set(ids);
    const nextIndex: DocIndex = {
      v: 1,
      docs: index.docs.filter((entry) => !deleteIds.has(entry.id)),
    };
    try {
      await writeDocIndex(room.id, nextIndex);
    } catch (error) {
      await rollbackStaged();
      console.warn('Agent Rooms: could not commit archived document deletion:', error);
      throw new HttpError(500, BULK_DELETE_FAILED_MESSAGE);
    }
    // The index commit is authoritative. A failed unlink leaves only a
    // staged file that the next cleanup pass removes; the response stays 200.
    for (const entry of staged) {
      try {
        await fs.unlink(entry.stagedPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        console.warn('Agent Rooms: could not remove a staged archived document file:', error);
      }
    }
    if (stagingDir) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch((error) => {
        console.warn('Agent Rooms: could not remove the bulk-delete staging directory:', error);
      });
    }
    return { deleted: ids };
  });
}

// ---------------------------------------------------------------------------
// Room tickets
//
// A ticket is a small, structured task in one room: number, title, description,
// status, priority, assignee and an append-only history. The panel manages it;
// room members use the ticket tools. Assigning a ticket to another session
// posts one visible system message that mentions that session, which wakes it.
// Other changes post a silent ticket signal so the panel refreshes without
// waking anyone.

const PANEL_AUTHOR: DocAuthor = { kind: 'user', handle: 'you' };
const USER_ASSIGNEE_HANDLE = 'you';

function isUserAssignee(assignee: TicketAssignee | null | undefined): boolean {
  return Boolean(assignee) && assignee?.handle === USER_ASSIGNEE_HANDLE;
}

function ticketAssigneeLabel(assignee: TicketAssignee | null | undefined): string {
  if (!assignee) return 'unassigned';
  return isUserAssignee(assignee) ? 'the user' : `@${assignee.handle}`;
}

function sameTicketAssignee(a: TicketAssignee | null, b: TicketAssignee | null): boolean {
  if (!a || !b) return a === b;
  return a.handle === b.handle;
}

const TICKET_STATUS_LABEL: Record<TicketStatus, string> = {
  open: 'open',
  doing: 'in progress',
  blocked: 'blocked',
  done: 'done',
  cancelled: 'cancelled',
};

const TICKET_PRIORITY_WEIGHT: Record<TicketPriority, number> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
};

function ticketFile(roomId: string): string {
  if (!/^r_[a-z0-9_]+$/.test(roomId)) throw new HttpError(400, 'The room id is not valid.');
  return path.join(TICKETS_DIR, `${roomId}.json`);
}

function emptyTicketStore(): TicketStore {
  return { v: 1, next: 1, tickets: [] };
}

async function readTicketStore(roomId: string): Promise<TicketStore> {
  try {
    const raw = await fs.readFile(ticketFile(roomId), 'utf8');
    const parsed = JSON.parse(raw) as TicketStore;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.tickets)) return emptyTicketStore();
    return {
      v: 1,
      next: Math.max(1, Number(parsed.next) || parsed.tickets.length + 1),
      tickets: parsed.tickets
        .filter((ticket) => (
          ticket
          && typeof ticket.id === 'string'
          && TICKET_ID_RE.test(ticket.id)
          && typeof ticket.title === 'string'
          && Array.isArray(ticket.events)
        ))
        .map((ticket) => ({
          ...ticket,
          dueAt: typeof ticket.dueAt === 'number' && isTicketDueAt(ticket.dueAt) ? ticket.dueAt : null,
          // A store written before 0.3.2 has no version. Event count is the
          // closest existing revision and keeps the first new update distinct.
          version: Math.max(1, Number(ticket.version) || ticket.events.length),
        })),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return emptyTicketStore();
    throw error;
  }
}

async function writeTicketStore(roomId: string, store: TicketStore): Promise<void> {
  await fs.mkdir(TICKETS_DIR, { recursive: true });
  const target = ticketFile(roomId);
  const safeStore: TicketStore = {
    ...store,
    tickets: store.tickets.map((ticket) => ({
      ...ticket,
      assignee: ticket.assignee ? { handle: ticket.assignee.handle } : null,
      createdBy: { kind: ticket.createdBy.kind, handle: ticket.createdBy.handle },
      events: ticket.events.map((event) => ({
        ...event,
        by: { kind: event.by.kind, handle: event.by.handle },
      })),
    })),
  };
  await atomicWriteFile(target, JSON.stringify(safeStore, null, 2));
}

function findTicket(store: TicketStore, ref: string): Ticket | null {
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

function cleanTicketTitle(value: unknown): string {
  const title = String(value ?? '').trim().replace(/\s+/g, ' ');
  assertNoSessionIdText(title, 'Ticket title');
  if (!title) throw new HttpError(400, 'Ticket title is required.');
  if (title.length > MAX_TICKET_TITLE) {
    throw new HttpError(400, `Ticket title is longer than ${MAX_TICKET_TITLE} characters.`);
  }
  return title;
}

function cleanTicketDescription(value: unknown): string {
  const description = String(value ?? '');
  assertNoSessionIdText(description, 'Ticket description');
  if (description.length > MAX_TICKET_DESCRIPTION) {
    throw new HttpError(400, `Ticket description is longer than ${MAX_TICKET_DESCRIPTION} characters.`);
  }
  return description;
}

function cleanTicketComment(value: unknown): string {
  const comment = String(value ?? '').trim();
  assertNoSessionIdText(comment, 'Ticket comment');
  if (!comment) throw new HttpError(400, 'The note is empty.');
  if (comment.length > MAX_TICKET_COMMENT) {
    throw new HttpError(400, `A note is limited to ${MAX_TICKET_COMMENT} characters.`);
  }
  return comment;
}

function cleanTicketDueAt(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isTicketDueAt(value)) {
    throw new HttpError(400, 'due must be a safe integer timestamp between 2000-01-01 and 2100-01-01.');
  }
  return value;
}

function padTicketTimePart(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

// Format a due instant in the host's local timezone as
// `YYYY-MM-DD HH:MM (UTC±HH:MM)` for ticket history events.
function formatTicketDueAt(ts: number): string {
  const date = new Date(ts);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absolute = Math.abs(offsetMinutes);
  return `${padTicketTimePart(date.getFullYear(), 4)}-${padTicketTimePart(date.getMonth() + 1)}-${padTicketTimePart(date.getDate())} `
    + `${padTicketTimePart(date.getHours())}:${padTicketTimePart(date.getMinutes())} `
    + `(UTC${sign}${padTicketTimePart(Math.floor(absolute / 60))}:${padTicketTimePart(absolute % 60)})`;
}

function cleanTicketStatus(value: unknown): TicketStatus {
  if (typeof value !== 'string' || !TICKET_STATUSES.includes(value as TicketStatus)) {
    throw new HttpError(400, `Status must be one of: ${TICKET_STATUSES.join(', ')}.`);
  }
  return value as TicketStatus;
}

function cleanTicketPriority(value: unknown): TicketPriority {
  if (typeof value !== 'string' || !TICKET_PRIORITIES.includes(value as TicketPriority)) {
    throw new HttpError(400, `Priority must be one of: ${TICKET_PRIORITIES.join(', ')}.`);
  }
  return value as TicketPriority;
}

function isActiveTicket(ticket: Ticket): boolean {
  return ticket.status !== 'done' && ticket.status !== 'cancelled';
}

function compareTickets(a: Ticket, b: Ticket): number {
  const active = Number(isActiveTicket(b)) - Number(isActiveTicket(a));
  if (active) return active;
  const priority = TICKET_PRIORITY_WEIGHT[a.priority] - TICKET_PRIORITY_WEIGHT[b.priority];
  if (priority) return priority;
  return b.updatedAt - a.updatedAt;
}

function findMemberRef(room: Room, ref: string): Member | null {
  const raw = String(ref ?? '').trim();
  if (!raw) return null;
  const handle = normalize(raw).replace(/^@/, '');
  return room.members.find((member) => member.sessionId === raw || member.handle === handle) ?? null;
}

// undefined means "leave unchanged"; null or "none" clears the assignee.
function resolveTicketAssignee(
  room: Room,
  value: unknown,
  actor: DocAuthor,
): TicketAssignee | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const raw = String(value).trim();
  if (!raw || /^(none|unassigned)$/i.test(raw)) return null;
  const alias = raw.replace(/^@/, '').toLowerCase();
  if (alias === 'user' || alias === 'you' || alias === 'human') {
    return { handle: USER_ASSIGNEE_HANDLE };
  }
  if (alias === 'me') {
    const self = actor.sessionId ? memberOf(room, actor.sessionId) : null;
    if (self) return { handle: self.handle };
    if (actor.kind === 'user') return { handle: USER_ASSIGNEE_HANDLE };
    throw new HttpError(400, 'There is no agent session to assign this ticket to.');
  }
  const member = findMemberRef(room, raw);
  if (!member) {
    throw new HttpError(400, `Assignee must be a room member, "user" for the human, or "me": @${room.members.map((entry) => entry.handle).join(', @') || 'no members'}.`);
  }
  return { handle: member.handle };
}

function ticketSummary(ticket: Ticket) {
  const publicActor = (actor: DocAuthor) => ({ kind: actor.kind, handle: actor.handle });
  return {
    id: ticket.id,
    roomId: ticket.roomId,
    num: ticket.num,
    title: ticket.title,
    status: ticket.status,
    priority: ticket.priority,
    assignee: ticket.assignee ? { handle: ticket.assignee.handle } : null,
    createdBy: publicActor(ticket.createdBy),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    dueAt: ticket.dueAt ?? null,
    version: ticket.version,
    eventCount: ticket.events.length,
    lastEvent: ticket.events.length
      ? { ...ticket.events[ticket.events.length - 1]!, by: publicActor(ticket.events[ticket.events.length - 1]!.by) }
      : null,
  };
}

function ticketBoundDocView(doc: Doc) {
  return {
    id: doc.id,
    title: doc.title,
    rev: doc.rev,
    bytes: doc.bytes,
    archivedAt: doc.archivedAt ?? null,
    updatedAt: doc.updatedAt,
  };
}

function ticketDetail(ticket: Ticket, docs?: Doc[]) {
  return {
    ...ticketSummary(ticket),
    description: ticket.description,
    events: ticket.events.map((event) => ({
      ...event,
      by: { kind: event.by.kind, handle: event.by.handle },
    })),
    ...(docs
      ? {
        docs: docs
          .filter((doc) => (doc.ticketId ?? null) === ticket.id)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map(ticketBoundDocView),
      }
      : {}),
  };
}

async function appendTicketSignal(
  room: Room,
  text: string,
  systemWake?: SystemWakeEvent,
  silent = false,
): Promise<Message> {
  const message = messageFor(
    room,
    { kind: 'system', handle: 'rooms' },
    text,
    [],
    true,
    'ticket',
  );
  if (systemWake) {
    message.systemWake = systemWake;
    message.wake = 'now';
  }
  if (silent) message.silent = true;
  await appendMessage(room.id, message);
  return message;
}

async function appendTicketAssignment(
  room: Room,
  ticket: Ticket,
  assignee: TicketAssignee,
  systemWake?: SystemWakeEvent,
  silent = false,
): Promise<Message> {
  const message = messageFor(
    room,
    { kind: 'system', handle: 'rooms' },
    `Ticket #${ticket.num} "${ticket.title}" (${ticket.id}) is assigned to ${ticketAssigneeLabel(assignee)}.`,
    isUserAssignee(assignee) ? [] : [assignee.handle],
  );
  if (systemWake) {
    message.systemWake = systemWake;
    message.wake = 'now';
  }
  if (silent) message.silent = true;
  await appendMessage(room.id, message);
  return message;
}

async function listTickets(roomId: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  const ticketStore = await readTicketStore(room.id);
  const tickets = ticketStore.tickets.slice().sort(compareTickets).map(ticketSummary);
  return {
    roomId: room.id,
    tickets,
    counts: {
      total: ticketStore.tickets.length,
      active: ticketStore.tickets.filter(isActiveTicket).length,
    },
  };
}

async function readTicket(roomId: string, ticketRef: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  const ticketStore = await readTicketStore(room.id);
  const ticket = findTicket(ticketStore, ticketRef);
  if (!ticket) throw new HttpError(404, 'Ticket not found.');
  const docIndex = await readDocIndex(room.id);
  return { roomId: room.id, ticket: ticketDetail(ticket, docIndex.docs) };
}

async function createTicket(
  roomId: string,
  input: { title?: unknown; description?: unknown; priority?: unknown; assignee?: unknown; dueAt?: unknown },
  actor: DocAuthor = PANEL_AUTHOR,
) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const ticketStore = await readTicketStore(room.id);
    if (ticketStore.tickets.length >= MAX_TICKETS_PER_ROOM) {
      throw new HttpError(409, `This room already has ${MAX_TICKETS_PER_ROOM} tickets.`);
    }
    const title = cleanTicketTitle(input.title);
    const description = cleanTicketDescription(input.description);
    const priority = input.priority === undefined ? 'normal' : cleanTicketPriority(input.priority);
    const assignee = resolveTicketAssignee(room, input.assignee, actor) ?? null;
    const dueAt = cleanTicketDueAt(input.dueAt) ?? null;
    const now = Date.now();
    const ticket: Ticket = {
      id: newId('t'),
      roomId: room.id,
      num: ticketStore.next,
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
    ticketStore.tickets.push(ticket);
    ticketStore.next += 1;
    await writeTicketStore(room.id, ticketStore);
    let systemWake: SystemWakeEnqueue | null = null;
    const assigneeMember = ticketMember(room, assignee);
    if (assigneeMember && assigneeMember.sessionId !== actor.sessionId) {
      const systemEvent: SystemWakeEvent | undefined = WAKE_AGENT_MODE === 'legacy' || actor.kind === 'user'
        ? {
        id: `ticket:${ticket.id}:v${ticket.version}:assigned`,
        label: 'Ticket 指派',
        target: assignee.handle,
        }
        : undefined;
      const message = await appendTicketAssignment(
        room,
        ticket,
        assignee,
        systemEvent,
        WAKE_AGENT_MODE === 'off' && actor.kind === 'agent',
      );
      if (systemEvent) systemWake = enqueueSystemWake(room, message);
    } else {
      await appendTicketSignal(room, `Ticket #${ticket.num} "${ticket.title}" created (${ticket.id}).`);
    }
    return { room, ticket, systemWake };
  });
}

async function updateTicket(
  roomId: string,
  ticketRef: string,
  input: {
    title?: unknown;
    description?: unknown;
    status?: unknown;
    priority?: unknown;
    assignee?: unknown;
    comment?: unknown;
    dueAt?: unknown;
  },
  actor: DocAuthor = PANEL_AUTHOR,
) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const ticketStore = await readTicketStore(room.id);
    const ticket = findTicket(ticketStore, ticketRef);
    if (!ticket) throw new HttpError(404, 'Ticket not found.');
    const hasInput = input.title !== undefined || input.description !== undefined
      || input.status !== undefined || input.priority !== undefined
      || input.assignee !== undefined || input.comment !== undefined
      || input.dueAt !== undefined;
    if (!hasInput) throw new HttpError(400, 'No ticket change was provided.');
    const now = Date.now();
    const events: TicketEvent[] = [];
    let assignmentChanged = false;
    let nextAssignee: TicketAssignee | null = ticket.assignee;
    let statusChanged = false;
    let statusChangedTo: 'blocked' | 'done' | null = null;
    let dueChanged = false;

    if (input.title !== undefined) {
      const title = cleanTicketTitle(input.title);
      if (title !== ticket.title) {
        events.push({
          ts: now,
          kind: 'edited',
          by: actor,
          text: `Renamed from "${ticket.title}" to "${title}".`,
        });
        ticket.title = title;
      }
    }
    if (input.description !== undefined) {
      const description = cleanTicketDescription(input.description);
      if (description !== ticket.description) {
        events.push({ ts: now, kind: 'edited', by: actor, text: 'Updated the description.' });
        ticket.description = description;
      }
    }
    if (input.priority !== undefined) {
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
    if (input.status !== undefined) {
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
    if (input.dueAt !== undefined) {
      const dueAt = cleanTicketDueAt(input.dueAt) ?? null;
      const previousDueAt = ticket.dueAt ?? null;
      if (dueAt !== previousDueAt) {
        let text: string;
        if (previousDueAt === null) text = `Due set to ${formatTicketDueAt(dueAt!)}.`;
        else if (dueAt === null) text = 'Due cleared.';
        else text = `Due changed from ${formatTicketDueAt(previousDueAt)} to ${formatTicketDueAt(dueAt)}.`;
        events.push({ ts: now, kind: 'due', by: actor, text });
        ticket.dueAt = dueAt;
        dueChanged = true;
      }
    }
    if (input.assignee !== undefined) {
      const assignee = resolveTicketAssignee(room, input.assignee, actor) ?? null;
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
    if (input.comment !== undefined) {
      const comment = cleanTicketComment(input.comment);
      events.push({ ts: now, kind: 'comment', by: actor, text: `Note: ${comment}` });
    }
    if (!events.length) {
      // I8 no-op: every provided field already matches the stored ticket.
      // Leave updatedAt, version, history, messages and bound documents alone.
      const docIndex = await readDocIndex(room.id);
      return { room, ticket, assignmentChanged: false, systemWakes: [], docs: docIndex.docs };
    }
    if (ticket.events.length + events.length > MAX_TICKET_EVENTS) {
      throw new HttpError(409, 'This ticket history is full. Create a new ticket for further work.');
    }
    ticket.events.push(...events);
    ticket.updatedAt = now;
    ticket.version += 1;
    await writeTicketStore(room.id, ticketStore);

    // R8: a status change archives/restores every bound document in the same
    // lock, idempotently and silently. Only the document index is written;
    // no doc event, ticket event, or room message is added for the cascade.
    const docIndex = await readDocIndex(room.id);
    if (statusChanged) {
      const terminal = isTerminalTicketStatus(ticket.status);
      let docsChanged = false;
      for (const doc of docIndex.docs) {
        if ((doc.ticketId ?? null) !== ticket.id) continue;
        if (terminal) {
          if ((doc.archivedAt ?? null) === null) {
            doc.archivedAt = now;
            doc.updatedAt = now;
            docsChanged = true;
          }
        } else if ((doc.archivedAt ?? null) !== null) {
          doc.archivedAt = null;
          doc.updatedAt = now;
          docsChanged = true;
        }
      }
      if (docsChanged) await writeDocIndex(room.id, docIndex);
    }

    // Only a real hand-off and a move to blocked/done are decision events.
    // Edits, priorities, due times and ordinary comments stay silent, exactly
    // as before; a PATCH that changes dueAt never triggers a system wake.
    const allowWake = !dueChanged;
    const queued: { message: Message; event: SystemWakeEvent }[] = [];
    let wroteSpecific = false;
    const nextAssigneeMember = ticketMember(room, nextAssignee);
    if (assignmentChanged && nextAssignee && (!nextAssigneeMember || nextAssigneeMember.sessionId !== actor.sessionId)) {
      // Resolve the transient target from the room roster; persisted ticket
      // data contains only handles, never session ids.
      const event: SystemWakeEvent | undefined = allowWake && (WAKE_AGENT_MODE === 'legacy' || actor.kind === 'user')
        ? {
        id: `ticket:${ticket.id}:v${ticket.version}:assigned`,
        label: 'Ticket 指派',
        target: nextAssignee.handle,
        }
        : undefined;
      const message = await appendTicketAssignment(
        room,
        ticket,
        nextAssignee,
        event,
        WAKE_AGENT_MODE === 'off' && actor.kind === 'agent',
      );
      if (event) queued.push({ message, event });
      wroteSpecific = true;
    }
    if (statusChangedTo) {
      // blocked → the owner has the next step; done → the creator accepts the
      // result. An operator that is itself the target is never woken.
      const target = ticketMember(room, statusChangedTo === 'blocked' ? ticket.assignee : ticket.createdBy);
      if (target && target.sessionId !== actor.sessionId) {
        const label = statusChangedTo === 'blocked' ? 'Ticket blocked' : 'Ticket done';
        const event: SystemWakeEvent | undefined = allowWake && (WAKE_AGENT_MODE === 'legacy' || actor.kind === 'user')
          ? {
          id: `ticket:${ticket.id}:v${ticket.version}:${statusChangedTo}`,
          label,
          target: target.handle,
          }
          : undefined;
        const detail = statusChangedTo === 'blocked'
          ? `Ticket #${ticket.num} "${ticket.title}" is blocked (${ticket.id}); ${ticketAssigneeLabel(ticket.assignee)} owns the next step.`
          : `Ticket #${ticket.num} "${ticket.title}" is done (${ticket.id}); the creator should check the result.`;
        const message = await appendTicketSignal(room, detail, event, WAKE_AGENT_MODE === 'off' && actor.kind === 'agent');
        if (event) queued.push({ message, event });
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
    const systemWakes = queued
      .map(({ message, event }) => enqueueSystemWake(room, message) ?? {
        id: event.id,
        label: event.label,
        target: event.target,
        pool: 'force' as const,
        queued: false,
        duplicate: true,
        forceFull: false,
        retryAt: budgetView().resetAt,
      });
    return { room, ticket, assignmentChanged, systemWakes, docs: docIndex.docs };
  });
}

// ---------------------------------------------------------------------------
// Room approvals and inquiries
//
// An agent asks the user to decide something. The entity lives in
// approvals/<roomId>.json and the room message log stays the event authority:
// creation, decisions and expiry each append a message with topic="approval"
// and the approval id, so the panel can draw a card for the request.

type ApprovalActor = {
  kind: 'user' | 'agent' | 'remote-admin';
  sessionId?: string;
  handle: string;
  source: 'panel' | 'hub';
  ip?: string;
  commandId?: string;
};

function approvalFile(roomId: string): string {
  if (!/^r_[a-z0-9_]+$/.test(roomId)) throw new HttpError(400, 'The room id is not valid.');
  return path.join(APPROVALS_DIR, `${roomId}.json`);
}

function emptyApprovalStore(): ApprovalStore {
  return { v: 1, approvals: [] };
}

function validApprovalOption(value: unknown): value is ApprovalOption {
  return Boolean(value)
    && typeof (value as ApprovalOption).value === 'string'
    && typeof (value as ApprovalOption).label === 'string';
}

async function readApprovalStore(roomId: string): Promise<ApprovalStore> {
  try {
    const raw = await fs.readFile(approvalFile(roomId), 'utf8');
    const parsed = JSON.parse(raw) as ApprovalStore;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.approvals)) return emptyApprovalStore();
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
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return emptyApprovalStore();
    throw error;
  }
}

async function writeApprovalStore(roomId: string, store: ApprovalStore): Promise<void> {
  await fs.mkdir(APPROVALS_DIR, { recursive: true });
  const target = approvalFile(roomId);
  await atomicWriteFile(target, JSON.stringify(store, null, 2));
}

function findApproval(store: ApprovalStore, ref: string): Approval | null {
  const raw = String(ref ?? '').trim();
  if (!raw) return null;
  return store.approvals.find((approval) => approval.id === raw) ?? null;
}

function cleanApprovalKind(value: unknown): ApprovalKind {
  if (typeof value !== 'string' || !APPROVAL_KINDS.includes(value as ApprovalKind)) {
    throw new HttpError(400, `kind must be one of: ${APPROVAL_KINDS.join(', ')}.`);
  }
  return value as ApprovalKind;
}

function cleanApprovalTitle(value: unknown): string {
  const title = String(value ?? '').trim().replace(/\s+/g, ' ');
  assertNoSessionIdText(title, 'Approval title');
  if (!title) throw new HttpError(400, 'title is required.');
  if (title.length > MAX_APPROVAL_TITLE) {
    throw new HttpError(400, `title is longer than ${MAX_APPROVAL_TITLE} characters.`);
  }
  return title;
}

function cleanApprovalBody(value: unknown): string {
  const body = String(value ?? '');
  assertNoSessionIdText(body, 'Approval body');
  if (body.length > MAX_APPROVAL_BODY) {
    throw new HttpError(400, `body is longer than ${MAX_APPROVAL_BODY} characters.`);
  }
  return body;
}

function cleanApprovalOptions(value: unknown, kind: ApprovalKind): ApprovalOption[] {
  if (kind === 'approval') {
    return [
      { value: 'approve', label: 'Approve' },
      { value: 'deny', label: 'Deny' },
    ];
  }
  if (kind === INQUIRY_GROUP_KIND) {
    // A group must never be silently flattened into flat options.
    if (value !== undefined && value !== null && (!Array.isArray(value) || value.length > 0)) {
      throw new HttpError(400, 'inquiry-group uses questions[]; flat options is not supported.');
    }
    return [];
  }
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, 'options must be an array.');
  if (value.length > MAX_APPROVAL_OPTIONS) {
    throw new HttpError(400, `options is limited to ${MAX_APPROVAL_OPTIONS} entries.`);
  }
  const seen = new Set<string>();
  return value.map((entry) => {
    if (!validApprovalOption(entry)) {
      throw new HttpError(400, 'Each option needs a string value and label.');
    }
    const optionValue = entry.value.trim();
    const label = entry.label.trim();
    assertNoSessionIdText(optionValue, 'Approval option value');
    assertNoSessionIdText(label, 'Approval option label');
    if (!optionValue || optionValue.length > MAX_APPROVAL_OPTION_VALUE) {
      throw new HttpError(400, `An option value must be 1-${MAX_APPROVAL_OPTION_VALUE} characters.`);
    }
    if (!label || label.length > MAX_APPROVAL_OPTION_LABEL) {
      throw new HttpError(400, `An option label must be 1-${MAX_APPROVAL_OPTION_LABEL} characters.`);
    }
    if (seen.has(optionValue)) throw new HttpError(400, `Duplicate option value "${optionValue}".`);
    seen.add(optionValue);
    return { value: optionValue, label };
  });
}

function cleanInquiryQuestionOption(value: unknown, ref: string): InquiryQuestion['options'][number] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, `${ref}: each option needs { value, label }.`);
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== 'value' && key !== 'label') {
      throw new HttpError(400, `${ref}: unknown option field "${key}".`);
    }
  }
  if (typeof raw.value !== 'string' || typeof raw.label !== 'string') {
    throw new HttpError(400, `${ref}: each option needs a string value and label.`);
  }
  const optionValue = raw.value.trim();
  const label = raw.label.trim();
  assertNoSessionIdText(optionValue, `${ref} option value`);
  assertNoSessionIdText(label, `${ref} option label`);
  if (!optionValue || optionValue.length > MAX_APPROVAL_OPTION_VALUE) {
    throw new HttpError(400, `${ref}: an option value must be 1-${MAX_APPROVAL_OPTION_VALUE} characters.`);
  }
  if (!label || label.length > MAX_APPROVAL_OPTION_LABEL) {
    throw new HttpError(400, `${ref}: an option label must be 1-${MAX_APPROVAL_OPTION_LABEL} characters.`);
  }
  return { value: optionValue, label };
}

function cleanInquiryQuestions(value: unknown): InquiryQuestion[] {
  if (!Array.isArray(value) || !value.length) {
    throw new HttpError(400, 'inquiry-group requires questions[] with at least one question.');
  }
  if (value.length > MAX_INQUIRY_QUESTIONS) {
    throw new HttpError(400, `questions is limited to ${MAX_INQUIRY_QUESTIONS} entries.`);
  }
  const seen = new Set<string>();
  const questionError = (id: string, code: string, message: string): HttpError => new HttpError(
    400,
    `question "${id}": ${message}`,
    { questionId: id, errors: [{ questionId: id, code, message }] },
  );
  return value.map((entry, index) => {
    const fallbackRef = `questions[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new HttpError(400, `${fallbackRef} must be an object.`);
    }
    const raw = entry as Record<string, unknown>;
    for (const key of Object.keys(raw)) {
      if (!['id', 'prompt', 'kind', 'required', 'allowNA', 'options'].includes(key)) {
        throw new HttpError(400, `${fallbackRef}: unknown field "${key}".`);
      }
    }
    if (typeof raw.id !== 'string' || !raw.id || raw.id.length > MAX_INQUIRY_QUESTION_ID || !INQUIRY_QUESTION_ID_RE.test(raw.id)) {
      throw new HttpError(400, `${fallbackRef}: id must match ${INQUIRY_QUESTION_ID_RE} (up to ${MAX_INQUIRY_QUESTION_ID} characters).`);
    }
    const id = raw.id;
    const ref = `question "${id}"`;
    if (seen.has(id)) {
      throw new HttpError(400, `Duplicate question id "${id}".`, {
        questionId: id,
        errors: [{ questionId: id, code: 'duplicate_question', message: `Duplicate question id "${id}".` }],
      });
    }
    seen.add(id);
    if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
      throw questionError(id, 'invalid_prompt', 'prompt is required.');
    }
    const prompt = raw.prompt.trim();
    assertNoSessionIdText(prompt, `question "${id}" prompt`);
    if (prompt.length > MAX_INQUIRY_QUESTION_PROMPT) {
      throw questionError(id, 'invalid_prompt', `prompt is longer than ${MAX_INQUIRY_QUESTION_PROMPT} characters.`);
    }
    if (typeof raw.kind !== 'string' || !INQUIRY_QUESTION_KINDS.includes(raw.kind as InquiryQuestionKind)) {
      throw questionError(id, 'invalid_kind', `kind must be one of: ${INQUIRY_QUESTION_KINDS.join(', ')}.`);
    }
    const kind = raw.kind as InquiryQuestionKind;
    if (typeof raw.required !== 'boolean') throw questionError(id, 'invalid_required', 'required must be a boolean.');
    if (typeof raw.allowNA !== 'boolean') throw questionError(id, 'invalid_allowNA', 'allowNA must be a boolean.');
    let options: InquiryQuestion['options'] = [];
    if (kind === 'choice') {
      if (!Array.isArray(raw.options) || !raw.options.length) {
        throw questionError(id, 'invalid_options', `a choice question needs 1-${MAX_INQUIRY_QUESTION_OPTIONS} options.`);
      }
      if (raw.options.length > MAX_INQUIRY_QUESTION_OPTIONS) {
        throw questionError(id, 'too_many_options', `a choice question is limited to ${MAX_INQUIRY_QUESTION_OPTIONS} options.`);
      }
      const optionSeen = new Set<string>();
      options = raw.options.map((option) => {
        let cleaned;
        try {
          cleaned = cleanInquiryQuestionOption(option, ref);
        } catch (error) {
          const message = (error instanceof Error ? error.message : String(error)).replace(/^question "[^"]*":\s*/, '');
          throw questionError(id, 'invalid_option', message);
        }
        if (optionSeen.has(cleaned.value)) {
          throw questionError(id, 'duplicate_option', `duplicate option value "${cleaned.value}".`);
        }
        optionSeen.add(cleaned.value);
        return cleaned;
      });
    } else if (raw.options !== undefined && raw.options !== null) {
      if (!Array.isArray(raw.options) || raw.options.length) {
        throw questionError(id, 'options_not_allowed', 'options is only allowed on a choice question.');
      }
    }
    return { id, prompt, kind, required: raw.required, allowNA: raw.allowNA, options };
  });
}

function canonicalInquiryAnswers(questions: InquiryQuestion[], value: unknown): InquiryAnswer[] | null {
  return normalizeInquiryAnswers(questions, value);
}

function cleanInquiryAnswers(approval: Approval, value: unknown): InquiryAnswer[] {
  if (Array.isArray(value)) {
    for (const answer of value) assertNoSessionIdText(answer?.value, 'Inquiry answer');
  }
  const questions = approval.questions ?? [];
  const errors: InquiryFieldError[] = collectInquiryAnswerErrors(questions, value);
  if (errors.length) {
    const first = errors[0]!;
    const message = first.questionId
      ? `Question "${first.questionId}": ${first.message}`
      : first.message;
    throw new HttpError(400, message, { questionId: first.questionId, errors });
  }
  const canonical = canonicalInquiryAnswers(questions, value);
  if (!canonical) throw new HttpError(400, 'The answers for this inquiry group are invalid.');
  return canonical;
}

async function assertRoomHubSupportsInquiryGroup(room: Room): Promise<void> {
  if (room.remote !== true) return;
  try {
    await assertHubSupportsInquiryGroup(DATA_DIR);
  } catch (error) {
    if (error instanceof HubCapabilityError) {
      throw new HttpError(error.status, error.message, { code: error.code });
    }
    throw error;
  }
}

function inquiryAnswerSummary(answers: InquiryAnswer[]): string {
  const valueCount = answers.filter((answer) => answer.state === 'value').length;
  const naCount = answers.filter((answer) => answer.state === 'na').length;
  const skippedCount = answers.filter((answer) => answer.state === 'skipped').length;
  const parts = [`${valueCount}/${answers.length} answered`];
  if (naCount) parts.push(`${naCount} N/A`);
  if (skippedCount) parts.push(`${skippedCount} skipped`);
  return parts.join(', ').slice(0, MAX_APPROVAL_MESSAGE);
}

function cleanApprovalMessage(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'message must be a string.');
  const message = value.trim();
  assertNoSessionIdText(message, 'Approval message');
  if (!message) return undefined;
  if (message.length > MAX_APPROVAL_MESSAGE) {
    throw new HttpError(400, `message is longer than ${MAX_APPROVAL_MESSAGE} characters.`);
  }
  return message;
}

function cleanDecisionId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120) {
    throw new HttpError(400, 'decisionId is required (1-120 characters).');
  }
  return value.trim();
}

function approvalExpiry(kind: ApprovalKind, value: unknown): number {
  if (value === undefined || value === null) {
    return Date.now() + APPROVAL_DEFAULT_TTL_MS[kind];
  }
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < APPROVAL_MIN_TTL_MINUTES || minutes > APPROVAL_MAX_TTL_MINUTES) {
    throw new HttpError(400, `expiresInMinutes must be between ${APPROVAL_MIN_TTL_MINUTES} and ${APPROVAL_MAX_TTL_MINUTES}.`);
  }
  return Date.now() + Math.round(minutes * 60_000);
}

function pushApprovalEvent(approval: Approval, event: ApprovalEvent): void {
  approval.events.push(event);
  if (approval.events.length > MAX_APPROVAL_EVENTS) {
    approval.events.splice(0, approval.events.length - MAX_APPROVAL_EVENTS);
  }
}

function approvalSummary(approval: Approval) {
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

function approvalDetail(approval: Approval) {
  return {
    ...approvalSummary(approval),
    body: approval.body,
    events: approval.events,
  };
}

function compareApprovals(a: Approval, b: Approval): number {
  const active = Number(b.status === 'pending') - Number(a.status === 'pending');
  if (active) return active;
  if (a.status === 'pending' && b.status === 'pending') return a.expiresAt - b.expiresAt;
  return b.updatedAt - a.updatedAt;
}

function cleanApprovalStatusFilter(value: string | null): ApprovalStatus | 'all' {
  const raw = normalize(value || 'all');
  if (!raw || raw === 'all') return 'all';
  if (APPROVAL_STATUSES.includes(raw as ApprovalStatus)) return raw as ApprovalStatus;
  throw new HttpError(400, `status must be one of: all, ${APPROVAL_STATUSES.join(', ')}.`);
}

async function withRoomApproval<T>(
  roomId: string,
  mutate: (room: Room, store: ApprovalStore) => Promise<T> | T,
): Promise<T> {
  await acquireLock();
  try {
    const store = await readStore();
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const approvalStore = await readApprovalStore(room.id);
    const result = await mutate(room, approvalStore);
    await writeApprovalStore(room.id, approvalStore);
    return result;
  } finally {
    await releaseLock();
  }
}

async function appendApprovalMessage(
  room: Room,
  approval: Approval,
  text: string,
  mentions: string[] = [],
  silent = true,
  systemWake?: SystemWakeEvent,
): Promise<Message> {
  const message = messageFor(
    room,
    { kind: 'system', handle: 'rooms' },
    text,
    mentions,
    silent,
    'approval',
  );
  message.approvalId = approval.id;
  if (systemWake) {
    message.systemWake = systemWake;
    message.wake = 'now';
  }
  await appendMessage(room.id, message);
  return message;
}

async function createApproval(
  roomId: string,
  input: { kind?: unknown; title?: unknown; body?: unknown; value?: unknown; options?: unknown; questions?: unknown; expiresInMinutes?: unknown },
  actor: ApprovalActor,
) {
  return withRoomApproval(roomId, async (room, store) => {
    if (store.approvals.length >= MAX_APPROVALS_PER_ROOM) {
      throw new HttpError(409, `This room already has ${MAX_APPROVALS_PER_ROOM} approval requests.`);
    }
    const kind = cleanApprovalKind(input.kind);
    const title = cleanApprovalTitle(input.title);
    const body = cleanApprovalBody(input.body);
    if (kind === INQUIRY_GROUP_KIND) {
      // Validated below; reject the legacy fields so a group can never hide
      // its questions in a body or fall back to N single approvals.
      if (input.value !== undefined) {
        throw new HttpError(400, 'inquiry-group does not accept value.');
      }
    } else if (input.questions !== undefined && input.questions !== null) {
      throw new HttpError(400, 'questions is only supported for inquiry-group.');
    }
    const options = cleanApprovalOptions(input.options, kind);
    const questions = kind === INQUIRY_GROUP_KIND ? cleanInquiryQuestions(input.questions) : undefined;
    if (kind === INQUIRY_GROUP_KIND) {
      // A 0.3.10 Hub rejects inquiry-group snapshots with HTTP 400, which would
      // poison the sync queue. Probe its explicit capability before writing any
      // entity, message or sync event.
      await assertRoomHubSupportsInquiryGroup(room);
    }
    const now = Date.now();
    const expiresAt = approvalExpiry(kind, input.expiresInMinutes);
    const approval: Approval = {
      id: `a_${randomBytes(6).toString('hex')}`,
      roomId: room.id,
      kind,
      status: 'pending',
      title,
      body,
      options,
      ...(questions ? { questions } : {}),
      requestedBy: {
        ...(actor.sessionId ? { sessionId: actor.sessionId } : {}),
        handle: actor.handle,
      },
      assignee: { sessionId: null, handle: 'you' },
      expiresAt,
      version: 1,
      events: [{
        ts: now,
        kind: 'created',
        by: actor.sessionId ? `@${actor.handle}` : 'the user',
        text: kind === INQUIRY_GROUP_KIND
          ? `Requested answers to ${questions!.length} question${questions!.length === 1 ? '' : 's'}.`
          : `Requested ${kind === 'approval' ? 'an approval' : 'an answer'}.`,
      }],
      createdAt: now,
      updatedAt: now,
    };
    store.approvals.push(approval);
    await appendApprovalMessage(room, approval, `审批请求：${title}（待批）`);
    return { room, approval };
  });
}

function approvalDecisionStatus(approval: Approval, value: string): ApprovalStatus {
  if (approval.kind === 'inquiry') return 'answered';
  return value === 'approve' ? 'approved' : 'denied';
}

function cleanDecisionValue(approval: Approval, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'value is required.');
  }
  const raw = value.trim();
  assertNoSessionIdText(raw, 'Approval answer');
  if (approval.kind === 'approval') {
    if (raw !== 'approve' && raw !== 'deny') {
      throw new HttpError(400, 'value must be "approve" or "deny" for an approval.');
    }
    return raw;
  }
  if (raw.length > 500) throw new HttpError(400, 'An answer is limited to 500 characters.');
  return raw;
}

function approvalOutcomeText(approval: Approval, status: ApprovalStatus, decision: ApprovalDecision): string {
  const label = status === 'approved'
    ? '批准'
    : status === 'denied'
      ? '驳回'
      : status === 'answered'
        ? `回答：${decision.value}`
        : status;
  const note = decision.message ? `（备注：${decision.message}）` : '';
  return `审批结果：${approval.title} → ${label}${note}`;
}

async function decideApproval(
  roomId: string,
  approvalRef: string,
  input: {
    value?: unknown;
    answers?: unknown;
    message?: unknown;
    decisionId?: unknown;
    expectedVersion?: unknown;
  },
  actor: ApprovalActor,
) {
  return withRoomApproval(roomId, async (room, store) => {
    const approval = findApproval(store, approvalRef);
    if (!approval) throw new HttpError(404, 'Approval request not found.');
    const decisionId = cleanDecisionId(input.decisionId);
    const isGroup = approval.kind === INQUIRY_GROUP_KIND;
    const groupQuestions = isGroup ? approval.questions ?? [] : [];

    if (approval.status !== 'pending') {
      if (isGroup) {
        // A group decision is immutable. Repeating the exact same decision id
        // with the same answer set returns the stored result without audit,
        // notification or wake. A different answer set, or a different
        // decision id on a settled group, is rejected.
        if (!approval.decision) {
          throw new HttpError(409, `This request is already ${approval.status}.`, { approval: approvalDetail(approval) });
        }
        const stored = approval.decision;
        const incoming = canonicalInquiryAnswers(groupQuestions, input.answers);
        const sameAnswers = Boolean(incoming)
          && JSON.stringify(incoming) === JSON.stringify(stored.answers ?? []);
        const sameVersion = input.expectedVersion === stored.expectedVersion;
        const incomingMessage = input.message === undefined || input.message === null
          ? undefined
          : typeof input.message === 'string' ? input.message.trim() || undefined : Symbol('invalid');
        const sameMessage = incomingMessage === (stored.message ?? undefined);
        if (stored.decisionId === decisionId && sameAnswers && sameVersion && sameMessage) {
          return { room, approval, duplicate: true };
        }
        if (stored.decisionId === decisionId) {
          throw new HttpError(409, 'This decision id was already used with a different answer set, expectedVersion or note.', {
            code: 'decision_conflict',
            approval: approvalDetail(approval),
          });
        }
        throw new HttpError(409, `This request is already ${approval.status}.`, {
          code: 'already_answered',
          approval: approvalDetail(approval),
        });
      }
      // Repeating the same decision, or any decision on a settled request,
      // returns the stored result. It never overwrites or wakes again.
      if (approval.decision) return { room, approval, duplicate: true, systemWake: null };
      throw new HttpError(409, `This request is already ${approval.status}.`, { approval: approvalDetail(approval) });
    }

    const now = Date.now();
    if (approval.expiresAt <= now) {
      approval.status = 'expired';
      approval.version += 1;
      approval.updatedAt = now;
      pushApprovalEvent(approval, { ts: now, kind: 'expired', by: 'rooms', text: 'Expired without a decision.' });
      await writeApprovalStore(room.id, store);
      await appendApprovalMessage(room, approval, `审批请求：${approval.title}（已过期）`);
      throw new HttpError(409, 'This request has expired.', { approval: approvalDetail(approval) });
    }

    if (isGroup) {
      if (typeof input.expectedVersion !== 'number' || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
        throw new HttpError(400, 'expectedVersion is required for an inquiry-group decision.');
      }
      const expectedVersion = input.expectedVersion;
      if (expectedVersion !== approval.version) {
        throw new HttpError(409, 'This request changed since it was loaded. Refresh and try again.', {
          code: 'version_conflict',
          approval: approvalDetail(approval),
        });
      }
      if (input.value !== undefined && input.value !== null && String(input.value).trim()) {
        throw new HttpError(400, 'inquiry-group decisions use answers[]; value is not accepted.');
      }
      const answers = cleanInquiryAnswers(approval, input.answers);
      const message = cleanApprovalMessage(input.message);
      const status: ApprovalStatus = 'answered';
      const value = inquiryAnswerSummary(answers);
      const decision: ApprovalDecision = {
        by: { kind: actor.kind === 'remote-admin' ? 'remote-admin' : 'user', handle: 'you' },
        at: now,
        value,
        answers,
        ...(message ? { message } : {}),
        source: actor.source,
        ...(actor.ip ? { ip: actor.ip } : {}),
        ...(actor.commandId ? { commandId: actor.commandId } : {}),
        decisionId,
        expectedVersion,
      };
      approval.status = status;
      approval.decision = decision;
      approval.answers = answers;
      approval.version += 1;
      approval.updatedAt = now;
      pushApprovalEvent(approval, {
        ts: now,
        kind: 'decided',
        by: actor.kind === 'remote-admin' ? 'remote-admin' : 'the user',
        text: `${status}: ${value}${message ? ` — ${message}` : ''} (expectedVersion ${expectedVersion})`.slice(0, MAX_APPROVAL_MESSAGE),
      });
      await appendApprovalMessage(
        room,
        approval,
        approvalOutcomeText(approval, status, decision),
        approval.requestedBy.handle ? [approval.requestedBy.handle] : [],
        false,
      );
      return { room, approval, duplicate: false };
    }

    let expectedVersion: number | undefined;
    if (input.expectedVersion !== undefined && input.expectedVersion !== null) {
      const expected = Number(input.expectedVersion);
      if (!Number.isFinite(expected) || !Number.isInteger(expected) || expected < 1 || expected !== approval.version) {
        throw new HttpError(409, 'This request changed since it was loaded. Refresh and try again.', {
          approval: approvalDetail(approval),
        });
      }
      expectedVersion = expected;
    }

    const value = cleanDecisionValue(approval, input.value);
    const message = cleanApprovalMessage(input.message);
    const status = approvalDecisionStatus(approval, value);
    const decision: ApprovalDecision = {
      by: { kind: actor.kind === 'remote-admin' ? 'remote-admin' : 'user', handle: 'you' },
      at: now,
      value,
      ...(message ? { message } : {}),
      source: actor.source,
      ...(actor.ip ? { ip: actor.ip } : {}),
      ...(actor.commandId ? { commandId: actor.commandId } : {}),
      decisionId,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    };
    approval.status = status;
    approval.decision = decision;
    approval.version += 1;
    approval.updatedAt = now;
    pushApprovalEvent(approval, {
      ts: now,
      kind: 'decided',
      by: actor.kind === 'remote-admin' ? 'remote-admin' : 'the user',
      text: `${status}${message ? `: ${message}` : ''}${expectedVersion !== undefined ? ` (expectedVersion ${expectedVersion})` : ''}`.slice(0, MAX_APPROVAL_MESSAGE),
    });
    // A decided approval is a system decision event: wake the requester on the
    // force pool, not through the ordinary mention scan. The idempotency id is
    // the approval id; a repeated click returns above without reaching here.
    const requester = approval.requestedBy.sessionId
      ? memberOf(room, approval.requestedBy.sessionId)
      : null;
    const systemEvent: SystemWakeEvent | null = requester && requester.sessionId !== actor.sessionId
      ? { id: `approval:${approval.id}`, label: '审批决定', target: requester.handle }
      : null;
    const decisionMessage = await appendApprovalMessage(
      room,
      approval,
      approvalOutcomeText(approval, status, decision),
      approval.requestedBy.handle ? [approval.requestedBy.handle] : [],
      false,
      systemEvent ?? undefined,
    );
    const systemWake = systemEvent ? enqueueSystemWake(room, decisionMessage, requester) : null;
    return { room, approval, duplicate: false, systemWake };
  });
}

async function cancelApproval(
  roomId: string,
  approvalRef: string,
  input: { reason?: unknown },
  actor: ApprovalActor,
) {
  return withRoomApproval(roomId, async (room, store) => {
    const approval = findApproval(store, approvalRef);
    if (!approval) throw new HttpError(404, 'Approval request not found.');
    if (approval.status === 'cancelled') return { room, approval, duplicate: true };
    if (approval.status !== 'pending') {
      throw new HttpError(409, `This request is already ${approval.status}.`, { approval: approvalDetail(approval) });
    }
    if (actor.kind === 'agent' && approval.requestedBy.sessionId !== actor.sessionId) {
      throw new HttpError(403, 'Only the requester can cancel this request.');
    }
    const now = Date.now();
    if (approval.expiresAt <= now) {
      approval.status = 'expired';
      approval.version += 1;
      approval.updatedAt = now;
      pushApprovalEvent(approval, { ts: now, kind: 'expired', by: 'rooms', text: 'Expired without a decision.' });
      await writeApprovalStore(room.id, store);
      await appendApprovalMessage(room, approval, `审批请求：${approval.title}（已过期）`);
      throw new HttpError(409, 'This request has expired.', { approval: approvalDetail(approval) });
    }
    const reason = cleanApprovalMessage(input.reason);
    approval.status = 'cancelled';
    approval.version += 1;
    approval.updatedAt = now;
    pushApprovalEvent(approval, {
      ts: now,
      kind: 'cancelled',
      by: actor.kind === 'agent' ? `@${actor.handle}` : 'the user',
      ...(reason ? { text: reason } : {}),
    });
    await appendApprovalMessage(
      room,
      approval,
      `审批请求：${approval.title}（已取消）${reason ? `（原因：${reason}）` : ''}`,
    );
    return { room, approval, duplicate: false };
  });
}

async function listApprovals(roomId: string, status: ApprovalStatus | 'all') {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  const approvalStore = await readApprovalStore(room.id);
  const selected = approvalStore.approvals
    .filter((approval) => status === 'all' || approval.status === status)
    .sort(compareApprovals);
  return {
    roomId: room.id,
    approvals: selected.map(approvalSummary),
    counts: {
      total: approvalStore.approvals.length,
      pending: approvalStore.approvals.filter((approval) => approval.status === 'pending').length,
    },
  };
}

async function listAllApprovals(status: ApprovalStatus | 'all', limit: number) {
  const store = await readStore();
  const rows: Array<ReturnType<typeof approvalSummary> & { roomName: string }> = [];
  let pending = 0;
  let total = 0;
  for (const room of store.rooms) {
    const approvalStore = await readApprovalStore(room.id);
    for (const approval of approvalStore.approvals) {
      total += 1;
      if (approval.status === 'pending') pending += 1;
      if (status !== 'all' && approval.status !== status) continue;
      rows.push({ ...approvalSummary(approval), roomName: room.name });
    }
  }
  rows.sort((a, b) => {
    const active = Number(b.status === 'pending') - Number(a.status === 'pending');
    if (active) return active;
    if (a.status === 'pending' && b.status === 'pending') return a.expiresAt - b.expiresAt;
    return b.updatedAt - a.updatedAt;
  });
  return {
    approvals: rows.slice(0, limit),
    counts: { pending, total },
  };
}

async function readApproval(roomId: string, approvalRef: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  const approvalStore = await readApprovalStore(room.id);
  const approval = findApproval(approvalStore, approvalRef);
  if (!approval) throw new HttpError(404, 'Approval request not found.');
  return { roomId: room.id, approval: approvalDetail(approval) };
}

// Expiry is time-driven, not an agent action: it writes one system message
// per expired request and never mentions the requester, so nobody is woken.
async function expireApprovals(): Promise<number> {
  let files: string[];
  try {
    files = await fs.readdir(APPROVALS_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
    throw error;
  }
  await acquireLock();
  try {
    const store = await readStore();
    const now = Date.now();
    const changedRooms = new Set<string>();
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const roomId = file.slice(0, -'.json'.length);
      const room = store.rooms.find((entry) => entry.id === roomId);
      if (!room) continue;
      const approvalStore = await readApprovalStore(room.id);
      let changed = false;
      for (const approval of approvalStore.approvals) {
        if (approval.status !== 'pending' || approval.expiresAt > now) continue;
        approval.status = 'expired';
        approval.version += 1;
        approval.updatedAt = now;
        pushApprovalEvent(approval, { ts: now, kind: 'expired', by: 'rooms', text: 'Expired without a decision.' });
        await appendApprovalMessage(room, approval, `审批请求：${approval.title}（已过期）`);
        changed = true;
        changedRooms.add(room.id);
      }
      if (changed) await writeApprovalStore(room.id, approvalStore);
    }
    return changedRooms.size;
  } finally {
    await releaseLock();
  }
}

async function createRoom(name: string) {
  const clean = name.trim();
  assertNoSessionIdText(clean, 'Room name');
  if (!clean || clean.length > 60) throw new HttpError(400, 'Room name must be 1-60 characters.');
  return withStore(async (store) => {
    const existing = findRoom(store, clean);
    if (existing) throw new HttpError(409, `A room named "${existing.name}" already exists.`);
    const room: Room = {
      id: newId('r'),
      name: clean,
      createdAt: Date.now(),
      createdBy: 'user',
      owner: 'you',
      leadSessionId: null,
      notify: 'mentions',
      members: [],
    };
    store.rooms.push(room);
    await appendMessage(room.id, messageFor(
      room,
      { kind: 'system', handle: 'rooms' },
      'Room created. Add agents from the panel.',
      [],
      true,
    ));
    return room;
  });
}

async function patchRoom(roomId: string, patch: { name?: unknown; notify?: unknown; remote?: unknown }) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    if (patch.notify !== undefined && patch.notify !== 'mentions' && patch.notify !== 'all') {
      throw new HttpError(400, 'notify must be "mentions" or "all".');
    }
    if (patch.remote !== undefined) {
      if (typeof patch.remote !== 'boolean') throw new HttpError(400, 'remote must be true or false.');
      room.remote = patch.remote;
      await appendMessage(room.id, messageFor(
        room,
        { kind: 'system', handle: 'rooms' },
        patch.remote
          ? 'Room is now shared to the remote Hub.'
          : 'Room is no longer shared to the remote Hub.',
        [],
        true,
      ));
    }
    if (patch.name !== undefined) {
      const name = String(patch.name).trim();
      assertNoSessionIdText(name, 'Room name');
      if (!name || name.length > 60) throw new HttpError(400, 'Room name must be 1-60 characters.');
      const other = store.rooms.find((entry) => entry.id !== room.id && normalize(entry.name) === normalize(name));
      if (other) throw new HttpError(409, `A room named "${other.name}" already exists.`);
      if (name !== room.name) {
        const previous = room.name;
        room.name = name;
        await appendMessage(room.id, messageFor(
          room,
          { kind: 'system', handle: 'rooms' },
          `Room renamed from "${previous}" to "${name}".`,
          [],
          true,
        ));
      }
    }
    if (patch.notify !== undefined) {
      room.notify = patch.notify;
    }
    return room;
  });
}

async function addMember(roomId: string, input: { sessionId?: unknown; handle?: unknown }) {
  const sessionId = String(input.sessionId ?? '').trim();
  if (!sessionId || sessionId.length > 200) throw new HttpError(400, 'sessionId is required.');
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    if (room.createdBy !== 'user') {
      const lead = leadMemberOf(room);
      throw new HttpError(403, lead
        ? `Only the room lead (@${lead.handle}) can add agents.`
        : 'Only the room lead can add agents.');
    }
    let member = memberOf(room, sessionId);
    if (member) {
      if (input.handle !== undefined) {
        const handle = uniqueHandle(room, input.handle, sessionId);
        if (handle !== member.handle) {
          const previous = member.handle;
          member.handle = handle;
          await appendMessage(room.id, messageFor(
            room,
            { kind: 'system', handle: 'rooms' },
            `@${previous} is now @${handle}.`,
            [handle],
          ));
        }
      }
      return { room, member, added: false };
    }
    member = {
      sessionId,
      handle: uniqueHandle(room, input.handle, sessionId),
      joinedAt: Date.now(),
      lastReadAt: Date.now(),
    };
    const leads = await leadSnapshot();
    if (leads.ids.length && !leads.ids.includes(sessionId)) {
      throw new HttpError(403, 'Only sessions marked as a lead (负责人) can join a room.');
    }
    room.members.push(member);
    const joined = messageFor(
      room,
      { kind: 'system', handle: 'rooms' },
      `@${member.handle} joined the room.`,
      [member.handle],
    );
    await appendMessage(room.id, joined);
    member.lastReadAt = Math.max(member.lastReadAt, joined.ts);
    return { room, member, added: true };
  });
}

async function removeMember(roomId: string, input: { sessionId?: unknown }) {
  const sessionId = String(input.sessionId ?? '').trim();
  if (!sessionId) throw new HttpError(400, 'sessionId is required.');
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const member = memberOf(room, sessionId);
    if (!member) return { room, removed: false };
    const wasLead = leadSessionOf(room) === sessionId;
    room.members = room.members.filter((entry) => entry.sessionId !== sessionId);
    let nextLead: Member | null = null;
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
    return { room, removed: true, nextLead };
  });
}

// Client-supplied idempotency key for POST /rooms/:id/post.
const CLIENT_POST_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;

async function postAsUser(
  roomId: string,
  input: { text?: unknown; mentions?: unknown; docs?: unknown; attachments?: unknown; clientPostId?: unknown },
  remote?: { id: string; expiresAt: number },
) {
  const text = String(input.text ?? '').trim();
  assertNoSessionIdText(text, 'Message text');
  // The remote Hub may not attach images. Checked before anything else in this
  // path (attachment resolution and the idempotency lookup) so a replayed
  // remote command cannot smuggle one in either.
  if (remote && input.attachments !== undefined) {
    throw new HttpError(400, 'Attachments cannot be sent from the remote Hub.');
  }
  const attachmentIds = Array.isArray(input.attachments) ? input.attachments : [];
  if (!text && !attachmentIds.length) throw new HttpError(400, 'Message text is empty.');
  if (text.length > MAX_TEXT) throw new HttpError(400, `Message text is longer than ${MAX_TEXT} characters.`);
  let clientPostId: string | undefined;
  if (input.clientPostId !== undefined) {
    if (typeof input.clientPostId !== 'string' || !CLIENT_POST_ID_RE.test(input.clientPostId)) {
      throw new HttpError(400, 'clientPostId must be 1-200 characters of letters, digits, "_" or "-".');
    }
    clientPostId = input.clientPostId;
  }
  // Room lookup and attachment resolution happen before taking the store lock:
  // the attachment store does disk IO and must not hold the room lock. The
  // clientPostId replay is answered here too, because the original message has
  // already published its files (resolving them again would be a 409).
  const before = await readStore();
  const beforeRoom = findRoom(before, roomId);
  if (!beforeRoom) throw new HttpError(404, 'Room not found.');
  if (clientPostId) {
    const replay = await clientPostIdReplay(beforeRoom.id, clientPostId, text, attachmentIds);
    if (replay) return replay;
  }
  const refs = await attachmentRoute(files.resolve(beforeRoom.id, input.attachments));
  const result = await withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    if (remote) {
      if (room.remote !== true) throw new HttpError(403, 'This room is no longer shared.');
      const previous = (await readMessages(room.id)).find((entry) => entry.remoteCommandId === remote.id);
      if (previous) return { message: previous, humanMentioned: false, targets: [], docRefs: previous.docRefs ?? [], unresolvedDocs: [] };
      if (remote.expiresAt <= Date.now()) throw new HttpError(409, 'The remote command expired.');
    }
    if (clientPostId) {
      const replay = await clientPostIdReplay(room.id, clientPostId, text, attachmentIds);
      if (replay) return replay;
    }
    const docIndex = await readDocIndex(room.id);
    const cited = resolveDocRefs(docIndex, text, input.docs);
    if (cited.overflow) throw new HttpError(400, `docs is limited to ${MAX_DOC_REFS} documents.`);
    if (cited.missing.length) {
      throw new HttpError(400, `No document matches "${cited.missing[0]}" in this room.`);
    }
    const desired = parseMentions(text, input.mentions, room);
    const humanHandle = humanMentionHandle(room);
    const known = new Set(room.members.map((member) => member.handle));
    const mentions = desired.filter((handle) => (
      handle === 'everyone' || handle === humanHandle || known.has(handle)
    ));
    const message = messageFor(room, { kind: 'user', handle: remote ? 'remote-admin' : 'you' }, text, mentions);
    if (remote) message.remoteCommandId = remote.id;
    if (cited.refs.length) message.docRefs = cited.refs;
    if (refs.length) message.attachments = refs;
    if (clientPostId) message.clientPostId = clientPostId;
    for (const ref of refs) assertNoSessionIdText(ref.name, 'Attachment name');
    await appendMessage(room.id, message);
    await attachmentRoute(files.publish(room.id, refs, message.id));
    return {
      message,
      humanMentioned: Boolean(humanHandle) && mentions.includes(humanHandle),
      targets: mentions.includes('everyone')
        ? room.members.map((member) => member.handle)
        : mentions.filter((handle) => handle !== humanHandle),
      docRefs: cited.refs,
      unresolvedDocs: cited.unresolved,
    };
  });
  // Host calls stay outside the store lock: a slow host must not block agents.
  void emit('message', { roomId, message: result.message });
  void emit('rooms-changed', { at: Date.now() });
  return result;
}

// A clientPostId replay returns the original message when text and attachment
// ids are identical and is a 409 when either changed.
async function clientPostIdReplay(
  roomId: string,
  clientPostId: string,
  text: string,
  attachmentIds: string[],
): Promise<{ message: Message; humanMentioned: boolean; targets: string[]; docRefs: DocRef[]; unresolvedDocs: string[] } | null> {
  const previous = (await readMessages(roomId)).find((entry) => entry.clientPostId === clientPostId);
  if (!previous) return null;
  const previousIds = (previous.attachments ?? []).map((entry) => entry.id);
  const sameIds = previousIds.length === attachmentIds.length
    && previousIds.every((id, index) => id === attachmentIds[index]);
  if (previous.text !== text || !sameIds) {
    throw new HttpError(409, 'clientPostId was reused with different content.');
  }
  return { message: previous, humanMentioned: false, targets: [], docRefs: previous.docRefs ?? [], unresolvedDocs: [] };
}

// ---------------------------------------------------------------------------
// Local endpoints for the remote Hub client
//
// These stay on loopback and use the same service token as the panel. They
// return only what a shared room needs: no OpenCode session ids, project paths
// or transcript data. The remote client decides which rooms are shared.

const MAX_SYNC_PAGE = 500;

async function syncRoomMessages(roomId: string, url: URL) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  if (room.remote !== true) throw new HttpError(403, 'This room is not shared to the remote Hub.');
  const messages = await readMessages(room.id);
  const after = url.searchParams.get('after') ?? '';
  let selected = messages;
  if (after) {
    const index = messages.findIndex((message) => message.id === after);
    selected = index >= 0 ? messages.slice(index + 1) : messages;
  }
  const limit = Math.min(MAX_SYNC_PAGE, Math.max(1, Number(url.searchParams.get('limit')) || 200));
  const sliced = selected.slice(0, limit);
  // The Hub only needs a label and a size. Ids, MIME types and every path stay
  // on this machine, and a message without attachments keeps no key at all.
  const hubSafe = (message: Message) => {
    if (!message.attachments?.length) return message;
    return {
      ...message,
      attachments: message.attachments.map((attachment) => ({ name: attachment.name, bytes: attachment.bytes })),
    };
  };
  return {
    messages: sliced.map(hubSafe),
    lastId: sliced[sliced.length - 1]?.id ?? after,
    remaining: Math.max(0, selected.length - sliced.length),
  };
}

async function syncRoomDocs(roomId: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  if (room.remote !== true) throw new HttpError(403, 'This room is not shared to the remote Hub.');
  const index = await readDocIndex(room.id);
  const ticketStore = await readTicketStore(room.id).catch(() => null);
  const ticketNums = new Map((ticketStore?.tickets ?? []).map((ticket) => [ticket.id, ticket.num]));
  const docs = [];
  for (const doc of index.docs) {
    docs.push({
      ...docView(doc, doc.ticketId ? ticketNums.get(doc.ticketId) ?? null : null),
      content: await readDocContent(room.id, doc),
    });
  }
  return { roomId: room.id, docs };
}

async function syncRoomTickets(roomId: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  if (room.remote !== true) throw new HttpError(403, 'This room is not shared to the remote Hub.');
  const ticketStore = await readTicketStore(room.id);
  return {
    roomId: room.id,
    tickets: ticketStore.tickets.map((ticket) => ticketDetail(ticket)),
  };
}

// The Hub never needs local session ids. An approval is synced with only the
// handles and audit fields the remote console shows.
function approvalHubView(approval: Approval) {
  return {
    id: approval.id,
    roomId: approval.roomId,
    kind: approval.kind,
    status: approval.status,
    title: approval.title,
    body: approval.body,
    options: approval.options,
    ...(approval.kind === INQUIRY_GROUP_KIND ? { questions: approval.questions ?? [] } : {}),
    ...(approval.answers ? { answers: approval.answers } : {}),
    requestedBy: { handle: approval.requestedBy.handle },
    assignee: { sessionId: null, handle: approval.assignee.handle },
    ...(approval.decision ? { decision: approval.decision } : {}),
    expiresAt: approval.expiresAt,
    version: approval.version,
    events: approval.events,
    createdAt: approval.createdAt,
    updatedAt: approval.updatedAt,
  };
}

async function syncRoomApprovals(roomId: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  if (room.remote !== true) throw new HttpError(403, 'This room is not shared to the remote Hub.');
  const approvalStore = await readApprovalStore(room.id);
  return {
    roomId: room.id,
    approvals: approvalStore.approvals.map(approvalHubView),
  };
}

async function syncRoomRuntime(roomId: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  if (room.remote !== true) throw new HttpError(403, 'This room is not shared to the remote Hub.');
  const at = Date.now();
  const members = await Promise.all(room.members.slice(0, 50).map(async (member) => {
    try {
      const status = await host.sessions.status(member.sessionId);
      return { handle: member.handle, status: status.status, at };
    } catch {
      return { handle: member.handle, status: 'unknown' as const, at };
    }
  }));
  return { roomId: room.id, members };
}

function sanitizedQueueReason(reasons: string[] | undefined): RoomQuotaQueueReason | null {
  const list = Array.isArray(reasons) ? reasons : [];
  if (list.includes('host-limit')) return 'host-limit';
  if (list.includes('room-budget')) return 'room-budget';
  if (list.includes('agent-budget') || list.includes('human-budget') || list.includes('force-budget')) {
    return 'pool-budget';
  }
  if (list.includes('recipient-limit')) return 'recipient-limit';
  if (list.includes('send-failed')) return 'send-failed';
  return null;
}

// Read-only wake-quota summary for one shared room. Built from the same
// desensitized quotaSnapshotFor() the panel reads, then reduced again to the
// wire allow-list: counts, times and state enums only.
function sanitizedRoomQuota(roomId: string): RoomQuotaSummary {
  const snapshot = quotaSnapshotFor({ roomIds: [roomId], now: Date.now() });
  const entry = snapshot.rooms?.[roomId];
  const roomPool = entry?.agent ?? makeQuotaPool(roomAgentUsed(roomId), WAKE_ROOM_LIMIT);
  const roomQueued = entry?.queued ?? { mentions: 0, nextAt: null, reasons: [] as string[] };
  const pool = (value: QuotaPool) => ({ used: value.used, limit: value.limit });
  const roomHostLimited = roomQueued.reasons.includes('host-limit') || entry?.level === 'host-limit';
  const queueReason = sanitizedQueueReason(roomQueued.reasons);
  return {
    asOf: snapshot.asOf,
    warnPercent: snapshot.warnPercent,
    level: entry?.level ?? 'ok',
    overallLevel: snapshot.overallLevel,
    hostPrompt: {
      used: snapshot.hostPrompt.used,
      limit: snapshot.hostPrompt.limit,
      windowMs: snapshot.hostPrompt.windowMs,
      nextAt: snapshot.hostPrompt.nextAt,
      resetAt: snapshot.hostPrompt.resetAt,
      limited: snapshot.hostPrompt.limited,
    },
    pools: {
      agent: pool(snapshot.pools.agent),
      human: pool(snapshot.pools.human),
      force: pool(snapshot.pools.force),
      total: { used: snapshot.pools.total.used, limit: snapshot.pools.total.limit },
    },
    room: {
      agent: pool(roomPool),
      queued: {
        mentions: roomQueued.mentions,
        nextAt: roomQueued.nextAt,
        hostLimited: roomHostLimited,
        reason: queueReason,
      },
    },
    queued: {
      mentions: snapshot.queued.mentions,
      nextAt: snapshot.queued.nextAt,
      hostLimited: snapshot.queued.hostLimited,
      reason: queueReason,
    },
  };
}

async function syncRoomQuota(roomId: string): Promise<RoomQuotaSummary> {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  if (room.remote !== true) throw new HttpError(403, 'This room is not shared to the remote Hub.');
  return sanitizedRoomQuota(room.id);
}

// Only the parsed kind, bounded/sanitized label and optional supplement/
// progress/next snippets plus timestamp leave the machine. The shared pure
// helper (shared/leader-status.ts) enforces the same rules across sync,
// validation and status unit tests.
async function syncRoomLeaderStatus(roomId: string): Promise<LeaderStatusView | null> {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  if (room.remote !== true) throw new HttpError(403, 'This room is not shared to the remote Hub.');
  const leader = leadMemberOf(room);
  if (!leader) return null;
  const messages = await readMessages(room.id);
  const line = findLatestStatusLine(messages, { handle: leader.handle, sessionId: leader.sessionId });
  if (!line) {
    return { handle: leader.handle, state: 'unknown', kind: 'unknown', label: '', at: null };
  }
  const supplement = sanitizeLeaderStatusText(line.supplement);
  const progress = sanitizeLeaderStatusText(line.progress);
  const next = sanitizeLeaderStatusText(line.next);
  return {
    handle: leader.handle,
    state: 'reported',
    kind: line.kind,
    label: sanitizeLeaderStatusLabel(line.label, line.kind),
    at: line.ts,
    ...(supplement ? { supplement } : {}),
    ...(progress ? { progress } : {}),
    ...(next ? { next } : {}),
  };
}

class HttpError extends Error {
  status: number;
  details?: Record<string, unknown>;
  constructor(status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    if (details) this.details = details;
  }
}

function assertNoSessionIdText(value: unknown, field = 'Text'): void {
  try {
    assertSessionText(value, field);
  } catch (error) {
    if (error instanceof Error) throw new HttpError(400, error.message);
    throw error;
  }
}

// Any Hub failure is surfaced with its status and a stable code so the panel
// can explain 401/403/TLS/timeout without parsing English text.
async function hubRoute<T>(task: Promise<T>): Promise<T> {
  try {
    return await task;
  } catch (error) {
    if (error instanceof HubAdminError) {
      throw new HttpError(error.status, error.message, { code: error.code });
    }
    throw error;
  }
}

// Attachment failures carry a stable code and optional details (limitBytes,
// expected offset) that the panel and the tests branch on.
async function attachmentRoute<T>(task: Promise<T>): Promise<T> {
  try {
    return await task;
  } catch (error) {
    if (error instanceof AttachmentError) {
      throw new HttpError(error.status, error.message, { code: error.code, ...(error.details ?? {}) });
    }
    throw error;
  }
}

function hubPathPart(value: string, label: string): string {
  let text: string;
  try {
    text = decodeURIComponent(value);
  } catch {
    throw new HttpError(400, `The ${label} is not valid URL encoding.`);
  }
  if (!text || text.length > 200) throw new HttpError(400, `The ${label} is invalid.`);
  return text;
}

function hubApprovalQuery(params: URLSearchParams): string {
  const statuses = new Set(['pending', 'approved', 'denied', 'answered', 'expired', 'cancelled']);
  const query = new URLSearchParams();
  const status = (params.get('status') ?? '').trim();
  if (status) {
    if (!statuses.has(status)) throw new HttpError(400, 'The approval status filter is invalid.');
    query.set('status', status);
  }
  const limit = Math.min(200, Math.max(1, Number(params.get('limit')) || 0));
  if (limit) query.set('limit', String(limit));
  return query.toString();
}

function hubRoomIds(match: RegExpMatchArray): { nodeId: string; roomId: string } {
  return {
    nodeId: hubPathPart(match[1]!, 'node id'),
    roomId: hubPathPart(match[2]!, 'room id'),
  };
}

async function quotaAnswer(url: URL): Promise<QuotaSnapshot> {
  const store = await readStore();
  const requested = (url.searchParams.get('room') ?? '').trim();
  let scoped: string[] | undefined;
  if (requested) {
    const room = findRoom(store, requested) ?? store.rooms.find((entry) => entry.id === requested);
    if (!room) throw new HttpError(404, 'Room not found.');
    scoped = [room.id];
  }
  return quotaSnapshotFor({ ...(scoped ? { roomIds: scoped } : {}), now: Date.now() });
}

async function route(method: string, url: URL, body: string): Promise<JsonValue> {
  const pathname = url.pathname;
  if (pathname === '/state' && method === 'GET') return stateAnswer();
  if (pathname === '/quota' && method === 'GET') return quotaAnswer(url);

  // Markdown export: write the request's `content` bytes into the user's
  // Downloads folder. The filename is always re-sanitized here; the client
  // never supplies a path, and the body is never logged.
  if (pathname === '/docs/export' && method === 'POST') {
    const input = parseJson<unknown>(body);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new HttpError(400, '请求体必须是 JSON 对象。');
    }
    const { title, content } = input as { title?: unknown; content?: unknown };
    try {
      const saved = await saveDocExport({ title, content });
      return { ok: true, fileName: saved.fileName, path: saved.path };
    } catch (error) {
      if (error instanceof DocExportError) throw new HttpError(error.status, error.message);
      throw new HttpError(500, '无法写入下载文件夹。');
    }
  }

  // Remote Hub administration. The panel only ever sees these loopback routes;
  // the admin token stays in hub-admin.json and is added by this service.
  if (pathname === '/hub/admin/status' && method === 'GET') return hubRoute(hubAdminStatus(DATA_DIR));
  if (pathname === '/hub/admin/test' && method === 'POST') {
    const input = parseJson<HubAdminInput>(body);
    return hubRoute(hubAdminTest(DATA_DIR, input));
  }
  if (pathname === '/hub/admin/connect' && method === 'POST') {
    const input = parseJson<HubAdminInput & { replace?: unknown }>(body);
    return hubRoute(hubAdminConnect(DATA_DIR, input, input.replace === true));
  }
  if (pathname === '/hub/admin/disconnect' && method === 'POST') {
    return hubRoute(hubAdminDisconnect(DATA_DIR));
  }
  if (pathname === '/hub/admin/nodes' && method === 'GET') {
    return hubRoute(hubAdminNodes(DATA_DIR));
  }
  const hubRevoke = pathname.match(/^\/hub\/admin\/nodes\/([^/]+)\/revoke$/);
  if (hubRevoke && method === 'POST') {
    return hubRoute(hubAdminRevoke(DATA_DIR, hubPathPart(hubRevoke[1]!, 'node id')));
  }
  if (pathname === '/hub/admin/rooms' && method === 'GET') {
    const nodeId = url.searchParams.get('nodeId') ?? '';
    if (nodeId.length > 200) throw new HttpError(400, 'The node id is invalid.');
    return hubRoute(hubAdminRooms(DATA_DIR, nodeId));
  }
  if (pathname === '/hub/admin/approvals' && method === 'GET') {
    return hubRoute(hubAdminApprovals(DATA_DIR, hubApprovalQuery(url.searchParams)));
  }
  if (pathname === '/hub/admin/commands' && method === 'POST') {
    const input = parseJson<{
      nodeId?: unknown;
      roomId?: unknown;
      type?: unknown;
      payload?: unknown;
      idempotencyKey?: unknown;
    }>(body);
    const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : '';
    const roomId = typeof input.roomId === 'string' ? input.roomId.trim() : '';
    const type = typeof input.type === 'string' ? input.type : '';
    if (!nodeId || !roomId || !['message.post', 'ticket.create', 'ticket.update'].includes(type)) {
      throw new HttpError(400, 'A message or ticket command needs a node, room and supported type.');
    }
    if (!input.payload || typeof input.payload !== 'object') {
      throw new HttpError(400, 'The command payload is invalid.');
    }
    return hubRoute(hubAdminCreateCommand(DATA_DIR, nodeId, roomId, {
      type,
      payload: input.payload,
      ...(typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
        ? { idempotencyKey: input.idempotencyKey.trim().slice(0, 120) }
        : {}),
    }));
  }
  const hubCommand = pathname.match(/^\/hub\/admin\/commands\/([^/]+)$/);
  if (hubCommand && method === 'GET') {
    return hubRoute(hubAdminCommand(DATA_DIR, hubPathPart(hubCommand[1]!, 'command id')));
  }
  const hubApprovalDecide = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals\/([^/]+)\/decide$/);
  if (hubApprovalDecide && method === 'POST') {
    const { nodeId, roomId } = hubRoomIds(hubApprovalDecide);
    const approvalId = hubPathPart(hubApprovalDecide[3]!, 'approval id');
    const input = parseJson<{
      value?: unknown;
      answers?: unknown;
      message?: unknown;
      decisionId?: unknown;
      expectedVersion?: unknown;
    }>(body);
    const hasValue = typeof input.value === 'string' && Boolean(input.value.trim());
    const hasAnswers = Array.isArray(input.answers);
    if ((!hasValue && !hasAnswers)
      || typeof input.decisionId !== 'string' || !input.decisionId.trim()) {
      throw new HttpError(400, 'A decision needs a value or answers and a client decision id.');
    }
    return hubRoute(hubAdminDecide(DATA_DIR, nodeId, roomId, approvalId, {
      value: typeof input.value === 'string' ? input.value : '',
      ...(hasAnswers ? { answers: input.answers } : {}),
      ...(typeof input.message === 'string' ? { message: input.message } : {}),
      decisionId: input.decisionId,
      ...(typeof input.expectedVersion === 'number' ? { expectedVersion: input.expectedVersion } : {}),
    }));
  }
  const hubApprovalDetail = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals\/([^/]+)$/);
  if (hubApprovalDetail && method === 'GET') {
    const { nodeId, roomId } = hubRoomIds(hubApprovalDetail);
    return hubRoute(hubAdminApprovalDetail(DATA_DIR, nodeId, roomId, hubPathPart(hubApprovalDetail[3]!, 'approval id')));
  }
  const hubRoomApprovals = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals$/);
  if (hubRoomApprovals && method === 'GET') {
    const { nodeId, roomId } = hubRoomIds(hubRoomApprovals);
    return hubRoute(hubAdminRoomApprovals(DATA_DIR, nodeId, roomId, hubApprovalQuery(url.searchParams)));
  }
  const hubDocDetail = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)\/docs\/([^/]+)$/);
  if (hubDocDetail && method === 'GET') {
    const { nodeId, roomId } = hubRoomIds(hubDocDetail);
    return hubRoute(hubAdminDocDetail(DATA_DIR, nodeId, roomId, hubPathPart(hubDocDetail[3]!, 'document id')));
  }
  const hubPurge = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)\/purge$/);
  if (hubPurge && method === 'POST') {
    const { nodeId, roomId } = hubRoomIds(hubPurge);
    const input = parseJson<{ confirm?: unknown }>(body);
    if (typeof input.confirm !== 'string' || !input.confirm) {
      throw new HttpError(400, 'Type the room id to confirm a purge.');
    }
    return hubRoute(hubAdminPurge(DATA_DIR, nodeId, roomId, { confirm: input.confirm }));
  }
  const hubRoom = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)$/);
  if (hubRoom && method === 'GET') {
    const { nodeId, roomId } = hubRoomIds(hubRoom);
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
    return hubRoute(hubAdminRoomDetail(DATA_DIR, nodeId, roomId, limit));
  }


  const remoteMessage = pathname.match(/^\/sync\/rooms\/([^/]+)\/message$/);
  if (remoteMessage && method === 'POST') {
    const input = parseJson<{ commandId?: unknown; expiresAt?: unknown; text?: unknown; mentions?: unknown; docs?: unknown; attachments?: unknown }>(body);
    if (typeof input.commandId !== 'string' || !/^cmd_[a-z0-9_]+$/.test(input.commandId)
      || typeof input.expiresAt !== 'number' || !Number.isFinite(input.expiresAt)) {
      throw new HttpError(400, 'A valid remote command identity and expiry are required.');
    }
    return postAsUser(decodeURIComponent(remoteMessage[1]!), input, { id: input.commandId, expiresAt: input.expiresAt });
  }

  const syncMatch = pathname.match(/^\/sync\/rooms\/([^/]+)\/(messages|docs|tickets|approvals|runtime|quota|leader-status)$/);
  if (syncMatch) {
    if (method !== 'GET') throw new HttpError(404, 'Not found.');
    let roomId: string;
    try {
      roomId = decodeURIComponent(syncMatch[1]!);
    } catch {
      throw new HttpError(400, 'The room id is not valid URL encoding.');
    }
    if (syncMatch[2] === 'messages') return syncRoomMessages(roomId, url);
    if (syncMatch[2] === 'docs') return syncRoomDocs(roomId);
    if (syncMatch[2] === 'tickets') return syncRoomTickets(roomId);
    if (syncMatch[2] === 'approvals') return syncRoomApprovals(roomId);
    if (syncMatch[2] === 'quota') return syncRoomQuota(roomId);
    if (syncMatch[2] === 'leader-status') return syncRoomLeaderStatus(roomId);
    return syncRoomRuntime(roomId);
  }

  if (pathname === '/rooms' && method === 'POST') {
    const input = parseJson<{ name?: unknown }>(body);
    const room = await createRoom(String(input.name ?? ''));
    const messages = await readMessages(room.id);
    void emit('rooms-changed', { at: Date.now() });
    return { room: roomView(room, messages[messages.length - 1] ?? null, messages.length) };
  }

  if (pathname === '/approvals' && method === 'GET') {
    const status = cleanApprovalStatusFilter(url.searchParams.get('status') || 'pending');
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
    return listAllApprovals(status, limit);
  }

  const approvalsMatch = pathname.match(/^\/rooms\/([^/]+)\/approvals(?:\/([^/]+))?(?:\/(decide|cancel))?$/);
  if (approvalsMatch) {
    let roomId: string;
    let approvalId: string | null = null;
    try {
      roomId = decodeURIComponent(approvalsMatch[1]!);
      if (approvalsMatch[2]) approvalId = decodeURIComponent(approvalsMatch[2]);
    } catch {
      throw new HttpError(400, 'The room or approval id is not valid URL encoding.');
    }
    const action = approvalsMatch[3];
    const panelActor: ApprovalActor = { kind: 'user', handle: 'you', source: 'panel' };
    if (!approvalId && method === 'GET') {
      return listApprovals(roomId, cleanApprovalStatusFilter(url.searchParams.get('status') || 'all'));
    }
    if (!approvalId && method === 'POST') {
      const input = parseJson<{ kind?: unknown; title?: unknown; body?: unknown; options?: unknown; questions?: unknown; expiresInMinutes?: unknown }>(body);
      const result = await createApproval(roomId, input, panelActor);
      void emit('approvals-changed', { roomId: result.room.id, approvalId: result.approval.id });
      void emit('rooms-changed', { at: Date.now() });
      return { approval: approvalDetail(result.approval) };
    }
    if (approvalId && !action && method === 'GET') return readApproval(roomId, approvalId);
    if (approvalId && action === 'decide' && method === 'POST') {
      const input = parseJson<{
        value?: unknown;
        answers?: unknown;
        message?: unknown;
        decisionId?: unknown;
        expectedVersion?: unknown;
        remote?: { ip?: unknown; commandId?: unknown };
      }>(body);
      const remote = input.remote && typeof input.remote === 'object' ? input.remote : null;
      const actor: ApprovalActor = remote
        ? {
          kind: 'remote-admin',
          handle: 'remote-admin',
          source: 'hub',
          ...(typeof remote.ip === 'string' && remote.ip ? { ip: remote.ip.slice(0, 80) } : {}),
          ...(typeof remote.commandId === 'string' && remote.commandId ? { commandId: remote.commandId.slice(0, 120) } : {}),
        }
        : panelActor;
      const result = await decideApproval(roomId, approvalId, input, actor);
      void emit('approvals-changed', { roomId: result.room.id, approvalId: result.approval.id });
      void emit('rooms-changed', { at: Date.now() });
      return {
        approval: approvalDetail(result.approval),
        duplicate: result.duplicate,
        systemWake: result.systemWake,
      };
    }
    if (approvalId && action === 'cancel' && method === 'POST') {
      const input = parseJson<{ reason?: unknown }>(body);
      const result = await cancelApproval(roomId, approvalId, input, panelActor);
      void emit('approvals-changed', { roomId: result.room.id, approvalId: result.approval.id });
      void emit('rooms-changed', { at: Date.now() });
      return { approval: approvalDetail(result.approval), duplicate: result.duplicate };
    }
    throw new HttpError(404, 'Not found.');
  }

  const bulkDeleteMatch = pathname.match(/^\/rooms\/([^/]+)\/docs\/bulk-delete$/);
  if (bulkDeleteMatch) {
    if (method !== 'POST') throw new HttpError(404, 'Not found.');
    let roomId: string;
    try {
      roomId = decodeURIComponent(bulkDeleteMatch[1]!);
    } catch {
      throw new HttpError(400, 'The room id is not valid URL encoding.');
    }
    const input = parseJson<{ ids?: unknown }>(body);
    const result = await bulkDeleteDocs(roomId, input);
    void emit('rooms-changed', { at: Date.now() });
    return result;
  }

  const docsMatch = pathname.match(/^\/rooms\/([^/]+)\/docs(?:\/([^/]+))?$/);
  if (docsMatch) {
    let roomId: string;
    let docId: string | null = null;
    try {
      roomId = decodeURIComponent(docsMatch[1]!);
      if (docsMatch[2]) docId = decodeURIComponent(docsMatch[2]);
    } catch {
      throw new HttpError(400, 'The room or document id is not valid URL encoding.');
    }
    if (!docId && method === 'GET') return listDocs(roomId);
    if (!docId && method === 'POST') {
      const input = parseJson<{
        title?: unknown;
        content?: unknown;
        summary?: unknown;
        format?: unknown;
        ticketId?: unknown;
        archived?: unknown;
      }>(body);
      const doc = await createDoc(roomId, input);
      void emit('rooms-changed', { at: Date.now() });
      return { doc };
    }
    if (docId && method === 'GET') return readDocDetail(roomId, docId);
    if (docId && method === 'PATCH') {
      const input = parseJson<{
        title?: unknown;
        content?: unknown;
        summary?: unknown;
        format?: unknown;
        ticketId?: unknown;
        archived?: unknown;
      }>(body);
      const doc = await updateDoc(roomId, docId, input);
      void emit('rooms-changed', { at: Date.now() });
      return { doc };
    }
    if (docId && method === 'DELETE') {
      const result = await deleteDoc(roomId, docId);
      void emit('rooms-changed', { at: Date.now() });
      return result;
    }
    throw new HttpError(404, 'Not found.');
  }

  const ticketsMatch = pathname.match(/^\/rooms\/([^/]+)\/tickets(?:\/([^/]+))?$/);
  if (ticketsMatch) {
    let roomId: string;
    let ticketId: string | null = null;
    try {
      roomId = decodeURIComponent(ticketsMatch[1]!);
      if (ticketsMatch[2]) ticketId = decodeURIComponent(ticketsMatch[2]);
    } catch {
      throw new HttpError(400, 'The room or ticket id is not valid URL encoding.');
    }
    if (!ticketId && method === 'GET') return listTickets(roomId);
    if (!ticketId && method === 'POST') {
      const input = parseJson<{
        title?: unknown;
        description?: unknown;
        priority?: unknown;
        assignee?: unknown;
        dueAt?: unknown;
      }>(body);
      const result = await createTicket(roomId, input, PANEL_AUTHOR);
      void emit('tickets-changed', { roomId: result.room.id, ticketId: result.ticket.id });
      return {
        ticket: ticketDetail(result.ticket, []),
        systemWakes: result.systemWake ? [result.systemWake] : [],
      };
    }
    if (ticketId && method === 'GET') return readTicket(roomId, ticketId);
    if (ticketId && method === 'PATCH') {
      const input = parseJson<{
        title?: unknown;
        description?: unknown;
        status?: unknown;
        priority?: unknown;
        assignee?: unknown;
        comment?: unknown;
        dueAt?: unknown;
      }>(body);
      const result = await updateTicket(roomId, ticketId, input, PANEL_AUTHOR);
      void emit('tickets-changed', { roomId: result.room.id, ticketId: result.ticket.id });
      return { ticket: ticketDetail(result.ticket, result.docs), systemWakes: result.systemWakes };
    }
    throw new HttpError(404, 'Not found.');
  }

  const wakeMatch = pathname.match(/^\/rooms\/([^/]+)\/wake$/);
  if (wakeMatch) {
    if (method !== 'POST') throw new HttpError(404, 'Not found.');
    let roomId: string;
    try {
      roomId = decodeURIComponent(wakeMatch[1]!);
    } catch {
      throw new HttpError(400, 'The room id is not valid URL encoding.');
    }
    const input = parseJson<{ sessionId?: unknown }>(body);
    const sessionId = String(input.sessionId ?? '').trim();
    if (!sessionId || sessionId.length > 200) throw new HttpError(400, 'sessionId is required.');
    const result = await wakeNow(roomId, sessionId);
    void emit('rooms-changed', { at: Date.now() });
    return result;
  }

  // Attachments. The room is resolved first so the attachment store can never
  // be used to probe whether a room exists.
  const attachmentsMatch = pathname.match(/^\/rooms\/([^/]+)\/attachments(?:\/([^/]+))?$/);
  if (attachmentsMatch) {
    let roomId: string;
    let fileId: string | null = null;
    try {
      roomId = decodeURIComponent(attachmentsMatch[1]!);
      if (attachmentsMatch[2]) fileId = decodeURIComponent(attachmentsMatch[2]);
    } catch {
      throw new HttpError(400, 'The room or attachment id is not valid URL encoding.');
    }
    const store = await readStore();
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    if (!fileId && method === 'POST') {
      const input = parseJson<{ name?: unknown; bytes?: unknown; sha256?: unknown }>(body);
      return attachmentRoute(files.create(room.id, input));
    }
    if (fileId && method === 'PATCH') {
      const input = parseJson<{ offset?: unknown; data?: unknown }>(body);
      return attachmentRoute(files.upload(room.id, fileId, input));
    }
    if (fileId && method === 'GET') {
      const offset = Number(url.searchParams.get('offset') ?? 0);
      try {
        return await attachmentRoute(files.downloadChunk(room.id, fileId, offset));
      } catch (error) {
        // Same crash window as the raw reader: the message log decides.
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
        await recoverAttachmentOnDemand(room.id);
        return await attachmentRoute(files.downloadChunk(room.id, fileId, offset));
      }
    }
    if (fileId && method === 'DELETE') {
      return attachmentRoute(files.remove(room.id, fileId));
    }
    throw new HttpError(404, 'Not found.');
  }

  const match = pathname.match(/^\/rooms\/([^/]+)(?:\/(join|leave|post|messages))?$/);
  if (!match) throw new HttpError(404, 'Not found.');
  let roomId: string;
  try {
    roomId = decodeURIComponent(match[1]!);
  } catch {
    throw new HttpError(400, 'The room id is not valid URL encoding.');
  }
  const action = match[2];

  if (!action && method === 'PATCH') {
    const input = parseJson<{ name?: unknown; notify?: unknown; remote?: unknown }>(body);
    const room = await patchRoom(roomId, input);
    const messages = await readMessages(room.id);
    void emit('rooms-changed', { at: Date.now() });
    return { room: roomView(room, messages[messages.length - 1] ?? null, messages.length) };
  }

  if (action === 'join' && method === 'POST') {
    const input = parseJson<{ sessionId?: unknown; handle?: unknown }>(body);
    const result = await addMember(roomId, input);
    const messages = await readMessages(result.room.id);
    void emit('rooms-changed', { at: Date.now() });
    return {
      room: roomView(result.room, messages[messages.length - 1] ?? null, messages.length),
      member: result.member,
      added: result.added,
    };
  }

  if (action === 'leave' && method === 'POST') {
    const input = parseJson<{ sessionId?: unknown }>(body);
    const result = await removeMember(roomId, input);
    void emit('rooms-changed', { at: Date.now() });
    return { removed: result.removed, members: result.room.members };
  }

  if (action === 'post' && method === 'POST') {
    const input = parseJson<{ text?: unknown; mentions?: unknown; docs?: unknown; attachments?: unknown; clientPostId?: unknown }>(body);
    return postAsUser(roomId, input);
  }

  if (action === 'messages' && method === 'GET') {
    const store = await readStore();
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const messages = await readMessages(room.id);
    const after = url.searchParams.get('after') ?? '';
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));
    let selected = messages;
    if (after) {
      const index = messages.findIndex((message) => message.id === after);
      selected = index >= 0 ? messages.slice(index + 1) : messages;
    }
    if (url.searchParams.get('mention') === 'user') {
      selected = selected.filter((message) => mentionsUser(message, room));
    }
    const sliced = selected.slice(-limit);
    return {
      messages: sliced,
      lastId: sliced[sliced.length - 1]?.id ?? after,
      truncated: selected.length > sliced.length,
    };
  }

  throw new HttpError(404, 'Not found.');
}

// Raw image bytes skip route() and json(): the response is the image itself
// with the sniffed MIME type, served only once the attachment has been sent.
async function serveAttachmentRaw(res: http.ServerResponse, match: RegExpMatchArray): Promise<void> {
  try {
    let roomId: string;
    let fileId: string;
    try {
      roomId = decodeURIComponent(match[1]!);
      fileId = decodeURIComponent(match[2]!);
    } catch {
      throw new HttpError(400, 'The room or attachment id is not valid URL encoding.');
    }
    const store = await readStore();
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.', { code: 'AR_ATTACHMENT_NOT_FOUND' });
    let file: Awaited<ReturnType<typeof files.rawFile>>;
    try {
      file = await attachmentRoute(files.rawFile(room.id, fileId));
    } catch (error) {
      // "Not sent" is also what a crash between appendMessage and publish looks
      // like. Consult the message log once before answering 404: if the message
      // already announced this image, it becomes readable without a restart.
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      await recoverAttachmentOnDemand(room.id);
      file = await attachmentRoute(files.rawFile(room.id, fileId));
    }
    // At most 20 MiB: one read is simpler than a stream and cannot outlive the
    // response lifecycle.
    const data = await fs.readFile(file.path);
    res.writeHead(200, {
      'Content-Type': file.mime,
      'Content-Length': String(data.length),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    res.end(data);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) console.warn('Agent Rooms: attachment download failed:', error);
    json(res, status, {
      error: message,
      ...(error instanceof HttpError && error.details ? error.details : {}),
    });
  }
}

const server = http.createServer((req, res) => {
  if (!authorized(req.headers.authorization)) {
    json(res, 401, { error: 'unauthorized' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/health') {
    // `version` stays the store schema (1); `serviceVersion` is the running
    // package version (0.4.2 H2, #57).
    json(res, 200, { ok: true, version: VERSION, serviceVersion: SERVICE_VERSION });
    return;
  }
  // Raw attachment bytes: answered before readBody and outside route()/json().
  // Both the /raw suffix and ?raw=1 are accepted.
  const rawMatch = url.pathname.match(/^\/rooms\/([^/]+)\/attachments\/([^/]+)(?:\/raw)?$/);
  if (rawMatch && req.method === 'GET' && (url.pathname.endsWith('/raw') || url.searchParams.get('raw') === '1')) {
    void serveAttachmentRaw(res, rawMatch);
    return;
  }
  readBody(req)
    .then((body) => route(req.method ?? 'GET', url, body))
    .then((answer) => {
      const method = req.method ?? 'GET';
      const localAddressing = (method === 'GET' && url.pathname === '/state')
        || (method === 'POST' && url.pathname === '/rooms')
        || (method === 'PATCH' && /^\/rooms\/[^/]+$/.test(url.pathname))
        || (method === 'POST' && /^\/rooms\/[^/]+\/(join|leave|wake)$/.test(url.pathname));
      // Creating a draft attachment is the only 201: the file id is new.
      const status = method === 'POST' && /^\/rooms\/[^/]+\/attachments$/.test(url.pathname) ? 201 : 200;
      const preserveDocExportPath = method === 'POST' && url.pathname === '/docs/export'
        && (answer as { ok?: unknown } | null)?.ok === true;
      json(res, status, answer, localAddressing, preserveDocExportPath);
    })
    .catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (status >= 500) console.warn('Agent Rooms: request failed:', error);
      json(res, status, {
        error: message,
        ...(error instanceof HttpError && error.details ? error.details : {}),
      });
    });
});

async function emit(topic: string, data: JsonValue): Promise<void> {
  try {
    await host.emit(topic, data);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code !== 'HOST_UNAVAILABLE') {
      console.warn(`Agent Rooms: could not emit "${topic}":`, error);
    }
  }
}

// The message log is authoritative for which attachments were sent. A crash
// between appendMessage and files.publish leaves an entry without messageId,
// which the store treats as a draft and expires after 24 hours — the sent
// message's image would then 404 forever.
//
// Two repair paths cover that window, and they are deliberately different:
//   * startup, once per room: heals everything before the first request;
//   * per request, only when a download hits "not sent": a long-running
//     service must not need a restart to serve an image it already announced.
async function recoverAttachmentIndexes(): Promise<void> {
  const store = await readStore();
  for (const room of store.rooms) {
    try {
      await files.recover(room.id, await readMessages(room.id));
    } catch (error) {
      // A broken room must not stop the service; the repair repeats next start.
      console.warn(`Agent Rooms: could not reconcile attachments for ${room.id}:`, error);
    }
  }
}

// Called only after a read failed with "not sent". The message log decides
// whether the attachment was published; if it was not, the caller still 404s.
async function recoverAttachmentOnDemand(roomId: string): Promise<void> {
  await files.recover(roomId, await readMessages(roomId));
}

let stopRemote: (() => void) | null = null;

async function main(): Promise<void> {
  // Start the plugin import self-check first: it is asynchronous, never blocks
  // listen, and /state reports loadCheck.status='pending' until it settles.
  void runPluginLoadCheck();
  await ensureDirs();
  await sweepBulkDeleteStaging().catch((error) => {
    console.warn('Agent Rooms: bulk-delete staging cleanup failed at startup:', error);
  });
  await recoverAttachmentIndexes();
  await sweepOrphanedTemps();
  // Plan A1: publish this process's running version into the plugin's runtime
  // file once at startup (merged with any valid plugin fields). Best-effort.
  await writeServiceStatus();
  await migrateLegacySessionIdMetadata();
  await loadWakeState();
  await restorePendingWakes();
  await seedExistingCursors();
  // Persist the effective limits (and the fresh metrics block) even when there
  // is no pending wake yet, so the plugin can give an honest room-budget receipt.
  await flushWakeState();
  await expireApprovals().catch((error) => {
    console.warn('Agent Rooms: could not sweep expired approvals at startup:', error);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  console.log(`Agent Rooms service on 127.0.0.1:${port} (store: ${DATA_DIR})`);
  void startRemote({
    dataDir: DATA_DIR,
    localUrl: `http://127.0.0.1:${port}`,
    localToken: token,
    version: SERVICE_VERSION,
    logger: serviceLog,
  }).then((handle) => {
    stopRemote = handle.stop;
  }).catch((error) => {
    console.warn('Agent Rooms Hub: remote client stopped:', error);
  });
  void scan();
  setInterval(() => { void scan(); }, POLL_MS);
  setInterval(() => {
    void expireApprovals().then((count) => {
      if (!count) return;
      void emit('approvals-changed', { rooms: count, at: Date.now() });
      void emit('rooms-changed', { at: Date.now() });
    }).catch((error) => {
      console.warn('Agent Rooms: approval expiry sweep failed:', error);
    });
  }, APPROVAL_SWEEP_MS);
  setInterval(() => { void sweepOrphanedTemps(); }, ORPHAN_TEMP_SWEEP_MS);
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopRemote) {
      stopRemote();
    } else {
      serviceLog.log('info', 'service.stop', {
        version: SERVICE_VERSION,
        role: 'local-service',
        reason: 'signal',
      });
    }
    void flushWakeState().finally(() => process.exit(0));
  });
}

void main().catch((error) => {
  serviceLog.log('error', 'service.start_failed', {
    version: SERVICE_VERSION,
    role: 'local-service',
    outcome: 'error',
    ...safeErrorFields(error),
    reason: safeFailureReason(error, 'start_error'),
  });
  console.error('Agent Rooms service failed to start:', error);
  process.exit(1);
});
