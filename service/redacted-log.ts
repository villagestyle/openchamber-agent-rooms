// Redacted, bounded file logger for the Agent Rooms service.
//
// The file is a single-line structured JSON stream under <dataDir>/logs.
// Only whitelisted events, field names and fixed value classes are writable:
// there is no free-form message/error/body field. Error objects are reduced to
// name/code/status/timeout classification. Every filesystem operation is
// best-effort and swallowed; a broken log target must never disturb sync,
// heartbeat, local HTTP or persistence.
import {
  appendFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

export const LOG_ENV = 'OPENCHAMBER_AGENT_ROOMS_LOG';
export const LOG_DIR_NAME = 'logs';
export const LOG_FILE_NAME = 'service.log';
export const LOG_MAX_BYTES = 2 * 1024 * 1024;
export const LOG_ROTATED_FILES = 2;
export const LOG_FAILURE_THROTTLE_MS = 60_000;
const LOG_LINE_MAX_BYTES = 4_096;

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

export type LoggerFs = {
  appendFileSync: typeof appendFileSync;
  mkdirSync: typeof mkdirSync;
  renameSync: typeof renameSync;
  rmSync: typeof rmSync;
  statSync: typeof statSync;
};

export type LoggerOptions = {
  dataDir?: string;
  logDir?: string;
  file?: string;
  env?: Record<string, string | undefined>;
  enabled?: boolean;
  maxBytes?: number;
  rotatedFiles?: number;
  now?: () => number;
  consoleWarn?: (message: string) => void;
  fsOps?: Partial<LoggerFs>;
};

export type ServiceLogger = {
  log: (level: LogLevel, event: string, fields?: LogFields) => void;
  enabled: () => boolean;
  logPath: string;
};

const LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error']);

const EVENTS = new Set([
  'service.start',
  'service.stop',
  'service.start_failed',
  'service.signal',
  'sync.loop_start',
  'sync.loop_stop',
  'sync.round_start',
  'sync.round_end',
  'sync.retry_wait',
  'sync.cycle_start',
  'sync.cycle_skip',
  'sync.cycle_end',
  'sync.stage_start',
  'sync.stage_end',
  'sync.event_rejected',
  'http.request',
  'heartbeat.loop_start',
  'heartbeat.loop_stop',
  'heartbeat.round_end',
  'state.load',
  'state.save',
  'hub.config_error',
]);

const STRING_FIELDS: Record<string, Set<string>> = {
  version: new Set(),
  role: new Set(['local-service']),
  loop: new Set(['sync', 'heartbeat', 'command', 'runtime']),
  outcome: new Set([
    'ok', 'error', 'skipped', 'busy', 'cached', 'missing', 'invalid',
    'isolated', 'rejected', 'disabled', 'stopped', 'timeout',
  ]),
  reason: new Set([
    'interval', 'no_config', 'stopped', 'remote_stop', 'auth_rejected',
    'connect_refused', 'http_error', 'http_400', 'http_400_isolated',
    'http_status', 'network_error', 'timeout', 'aborted', 'dns_failed',
    'permission_denied', 'disk_full', 'invalid_json', 'sync_error',
    'persist_error', 'state_error', 'start_error', 'local_error', 'hub_error',
    'error', 'busy', 'no_state', 'store_missing', 'store_invalid',
    'loop_complete', 'signal',
  ]),
  phase: new Set([
    'ensure_credentials', 'local_state', 'room_scan', 'room_quota',
    'room_leader_status', 'room_upsert', 'sync_text', 'sync_docs',
    'sync_tickets', 'sync_approvals', 'persist', 'flush',
  ]),
  store: new Set(['hub', 'rooms', 'wake']),
  target: new Set(['hub', 'local']),
  method: new Set(['GET', 'POST', 'PATCH']),
  route: new Set([
    '/other',
    '/v1/nodes/register', '/v1/node/sync', '/v1/node/heartbeat',
    '/v1/node/commands', '/v1/node/commands/:id/ack',
    '/v1/node/commands/:id/result',
    '/state',
    '/sync/rooms/:id/runtime', '/sync/rooms/:id/quota',
    '/sync/rooms/:id/leader-status', '/sync/rooms/:id/messages',
    '/sync/rooms/:id/docs', '/sync/rooms/:id/tickets',
    '/sync/rooms/:id/approvals', '/sync/rooms/:id/message',
    '/rooms/:id/tickets', '/rooms/:id/tickets/:id',
    '/rooms/:id/approvals/:id/decide',
  ]),
  errorName: new Set([
    'Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError',
    'TimeoutError', 'RemoteStop', 'UnknownError',
  ]),
  errorCode: new Set([
    'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN',
    'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'EACCES', 'EPERM', 'EROFS',
    'ENOSPC', 'EMFILE', 'ENFILE', 'EIO', 'EBUSY', 'EEXIST', 'ENOENT',
    'ENOTDIR', 'EISDIR', 'ABORT_ERR', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
    'UND_ERR_CLOSED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'ERR',
  ]),
};

const NUMBER_FIELDS = new Set([
  'iteration', 'durationMs', 'delayMs', 'rooms', 'sharedRooms', 'pending',
  'count', 'batches', 'events', 'enqueued', 'bytes', 'status',
  'errorStatus', 'messages', 'docs', 'tickets', 'approvals', 'rejected',
]);

const BOOLEAN_FIELDS = new Set([
  'hubConfigured', 'shareRuntime', 'enableTicketWrites', 'allowPrivateHttp',
  'proxyConfigured', 'timeout',
]);

const SAFE_CODES = STRING_FIELDS.errorCode!;
const KNOWN_CODES = new Set([...SAFE_CODES].filter((code) => code !== 'ERR'));
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export function isServiceLogEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = String(env[LOG_ENV] ?? '').trim().toLowerCase();
  return !['0', 'false', 'off', 'no', 'disabled'].includes(raw);
}

function localIsoTimestamp(ms: number): string {
  const date = new Date(ms);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const local = new Date(ms + offsetMinutes * 60_000);
  const base = local.toISOString().replace(/\.\d{3}Z$/, '');
  const millis = String(local.getUTCMilliseconds()).padStart(3, '0');
  return `${base}.${millis}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

function errorCodeOf(error: unknown): string | null {
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : null;
  const direct = record?.code;
  if (typeof direct === 'string' && KNOWN_CODES.has(direct)) return direct;
  const cause = record?.cause;
  if (cause && typeof cause === 'object') {
    const causeCode = (cause as Record<string, unknown>).code;
    if (typeof causeCode === 'string' && KNOWN_CODES.has(causeCode)) return causeCode;
  }
  return null;
}

function errorStatusOf(error: unknown): number | null {
  const status = error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}

function errorNameOf(error: unknown, timeout: boolean): string {
  if (timeout) return 'TimeoutError';
  const name = error && typeof error === 'object' && typeof (error as { name?: unknown }).name === 'string'
    ? (error as { name: string }).name
    : '';
  if (name === 'RemoteStop') return 'RemoteStop';
  if (STRING_FIELDS.errorName!.has(name)) return name;
  return name ? 'UnknownError' : 'Error';
}

/** Extract only whitelisted error metadata. Never reads message, stack, body or arbitrary keys. */
export function safeErrorFields(error: unknown): LogFields {
  const name = error && typeof error === 'object' && typeof (error as { name?: unknown }).name === 'string'
    ? (error as { name: string }).name
    : '';
  const message = error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
    ? (error as { message: string }).message
    : '';
  const code = errorCodeOf(error);
  const status = errorStatusOf(error);
  const timeout = name === 'TimeoutError' || name === 'AbortError'
    || code === 'ETIMEDOUT' || code === 'ABORT_ERR' || code === 'UND_ERR_CONNECT_TIMEOUT'
    || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT'
    || /timeout|timed out|aborted/i.test(message);
  return {
    errorName: errorNameOf(error, timeout),
    ...(code ? { errorCode: code } : {}),
    ...(status !== null ? { errorStatus: status } : {}),
    timeout,
  };
}

/** Fixed failure classification for sync/heartbeat/state log lines. */
export function safeFailureReason(error: unknown, fallback = 'error'): string {
  const fields = safeErrorFields(error);
  const status = typeof fields.errorStatus === 'number' ? fields.errorStatus : null;
  const code = typeof fields.errorCode === 'string' ? fields.errorCode : '';
  const name = fields.errorName;
  if (name === 'RemoteStop') return 'remote_stop';
  if (status === 401) return 'auth_rejected';
  if (status === 400) return 'http_400';
  if (status !== null) return 'http_status';
  if (fields.timeout === true) return 'timeout';
  if (code === 'ECONNREFUSED') return 'connect_refused';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns_failed';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'permission_denied';
  if (code === 'ENOSPC') return 'disk_full';
  if (name === 'SyntaxError') return 'invalid_json';
  if (name === 'TypeError') return 'network_error';
  const known = STRING_FIELDS.reason!;
  return known.has(fallback) && fallback !== 'error' ? fallback : 'error';
}

function safeStringValue(key: string, value: string): string | null {
  if (key === 'version') return VERSION_RE.test(value) ? value : null;
  if (key === 'errorCode') return SAFE_CODES.has(value) ? value : 'ERR';
  const allowed = STRING_FIELDS[key];
  return allowed?.has(value) ? value : null;
}

function sanitizeFields(fields: LogFields | undefined): LogFields {
  const clean: LogFields = {};
  if (!fields || typeof fields !== 'object') return clean;
  for (const [key, value] of Object.entries(fields)) {
    if (BOOLEAN_FIELDS.has(key)) {
      if (typeof value === 'boolean') clean[key] = value;
      continue;
    }
    if (NUMBER_FIELDS.has(key)) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        clean[key] = Math.max(-1, Math.min(2_000_000_000, Math.round(value)));
      }
      continue;
    }
    if (Object.hasOwn(STRING_FIELDS, key)) {
      if (typeof value !== 'string') continue;
      const safe = safeStringValue(key, value);
      if (safe !== null) clean[key] = safe;
    }
  }
  return clean;
}

export function createServiceLogger(options: LoggerOptions = {}): ServiceLogger {
  const env = options.env ?? process.env;
  const baseDir = options.dataDir?.trim()
    || env.OPENCHAMBER_AGENT_ROOMS_DIR?.trim()
    || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.openchamber-agent-rooms');
  const logDir = options.logDir ?? path.join(baseDir, LOG_DIR_NAME);
  const file = options.file ?? LOG_FILE_NAME;
  const logPath = path.join(logDir, file);
  const enabled = options.enabled ?? isServiceLogEnabled(env);
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? LOG_MAX_BYTES));
  const rotatedFiles = Math.max(0, Math.min(4, Math.floor(options.rotatedFiles ?? LOG_ROTATED_FILES)));
  const now = options.now ?? (() => Date.now());
  const consoleWarn = options.consoleWarn ?? ((message: string) => console.warn(message));
  const fsOps: LoggerFs = {
    appendFileSync,
    mkdirSync,
    renameSync,
    rmSync,
    statSync,
    ...(options.fsOps ?? {}),
  };
  let lastFailureReportAt = -Infinity;

  const reportFailure = (error: unknown): void => {
    try {
      const current = now();
      if (current - lastFailureReportAt < LOG_FAILURE_THROTTLE_MS) return;
      lastFailureReportAt = current;
      const code = errorCodeOf(error) ?? 'ERR';
      consoleWarn(`Agent Rooms log: write failed (${code}); continuing without file logging until the next retry.`);
    } catch {
      // Logging must never escape into callers.
    }
  };

  const removeQuietly = (target: string): void => {
    try {
      fsOps.rmSync(target, { force: true });
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') throw error;
    }
  };

  const rotate = (): void => {
    if (rotatedFiles === 0) {
      removeQuietly(logPath);
      return;
    }
    removeQuietly(`${logPath}.${rotatedFiles}`);
    for (let index = rotatedFiles - 1; index >= 1; index -= 1) {
      const source = `${logPath}.${index}`;
      const target = `${logPath}.${index + 1}`;
      try {
        fsOps.renameSync(source, target);
      } catch (error) {
        if (errorCodeOf(error) !== 'ENOENT') throw error;
      }
    }
    try {
      fsOps.renameSync(logPath, `${logPath}.1`);
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') throw error;
    }
  };

  const writeLine = (line: string): void => {
    const bytes = Buffer.byteLength(line, 'utf8');
    fsOps.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    let currentSize = 0;
    try {
      currentSize = fsOps.statSync(logPath).size;
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') throw error;
    }
    if (currentSize > 0 && currentSize + bytes > maxBytes) rotate();
    fsOps.appendFileSync(logPath, line, { encoding: 'utf8', mode: 0o600 });
  };

  return {
    logPath,
    enabled: () => enabled,
    log: (level: LogLevel, event: string, fields?: LogFields): void => {
      if (!enabled) return;
      try {
        const safeLevel = LEVELS.has(level) ? level : 'info';
        const safeEvent = EVENTS.has(event) ? event : 'log.invalid';
        const record: Record<string, unknown> = {
          ts: localIsoTimestamp(now()),
          level: safeLevel,
          event: safeEvent,
          ...sanitizeFields(fields),
        };
        const line = `${JSON.stringify(record)}\n`;
        if (Buffer.byteLength(line, 'utf8') > LOG_LINE_MAX_BYTES) return;
        writeLine(line);
      } catch (error) {
        reportFailure(error);
      }
    },
  };
}
