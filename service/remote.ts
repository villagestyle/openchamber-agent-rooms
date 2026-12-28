// Agent Rooms - remote node client.
//
// Runs inside the local Rooms service. The local room store stays authoritative:
// this module mirrors explicitly shared rooms to a self-hosted Hub and executes
// the small set of commands the Hub sends back. It deliberately talks to the
// local service over loopback HTTP instead of importing store internals, so a
// remote command goes through exactly the same validation and wake path as the
// panel.
//
// Security boundary:
// - only rooms with `remote: true` are mirrored;
// - OpenCode session ids never leave this machine; only member handles do;
// - the node opens an outbound HTTPS connection to the Hub and never listens for the Hub;
// - remote messages and ticket changes are applied by the local service, so the
//   normal wake budget and mention rules still apply.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { externalSessionPayload } from '../shared/session-id-text.js';
import { hubUrl } from '../shared/vpn.ts';
import { parseHubProxy, proxyRequest, type HubProxy } from './hub-proxy.ts';
import {
  createServiceLogger,
  safeErrorFields,
  safeFailureReason,
  type LogFields,
  type ServiceLogger,
} from './redacted-log.ts';

import {
  MAX_SYNC_EVENTS_PER_BATCH,
  REMOTE_PROTOCOL_VERSION,
  isCommandInput,
  isLeaderStatusView,
  isRoomQuotaSummary,
  type AuthorView,
  type CommandInput,
  type CommandView,
  type DocSnapshot,
  type LeaderStatusView,
  type MessageView,
  type RoomQuotaSummary,
  type RoomSnapshot,
  type SyncEvent,
  type SyncEventEnvelope,
  type TicketView,
} from '../shared/remote-protocol.ts';
import type { ApprovalView } from '../shared/approval-protocol.ts';

const CONFIG_FILE = 'hub.json';
const STATE_FILE = 'hub-state.json';
const SYNC_INTERVAL_MS = 4_000;
const RUNTIME_INTERVAL_MS = 12_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const CONFIG_RETRY_MS = 15_000;
const COMMAND_POLL_WAIT_SECONDS = 20;
const MESSAGE_PAGE_SIZE = 200;
const MAX_PENDING_EVENTS = 20_000;
const MAX_UNSYNCABLE_EVENTS = 1_000;

type HubConfig = {
  url: string;
  name: string;
  registrationToken?: string;
  nodeSecret?: string;
  nodeId?: string;
  allowPrivateHttp: boolean;
  shareRuntime: boolean;
  enableTicketWrites: boolean;
  proxy?: HubProxy;
};

type KnownRoom = {
  cursor: string;
  fingerprint: string;
  docsVersion: string;
  ticketsVersion: string;
  approvalsVersion: string;
  docRevs: Record<string, string>;
  ticketVersions: Record<string, string>;
  approvalVersions: Record<string, string>;
};

type UnsyncableEvent = {
  eventId: string;
  seq: number;
  type: string;
  roomId: string;
  reason: string;
  at: number;
};

type HubState = {
  v: 1;
  hubUrl: string;
  nodeId: string;
  nodeSecret: string;
  name: string;
  seq: number;
  pending: SyncEventEnvelope[];
  /** Events a Hub permanently rejected with HTTP 400 (for example an inquiry-group on 0.3.10). */
  unsyncable: UnsyncableEvent[];
  rooms: Record<string, KnownRoom>;
  executed: string[];
};

type LocalRoom = {
  id: string;
  name: string;
  createdAt: number;
  notify: 'mentions' | 'all';
  owner?: string;
  leadSessionId?: string | null;
  remote?: boolean;
  members: Array<{ sessionId: string; handle: string; joinedAt: number }>;
  messageCount: number;
  docCount: number;
  docUpdatedAt?: number;
  ticketCount: number;
  ticketTotal?: number;
  ticketUpdatedAt?: number;
  approvalCount?: number;
  pendingApprovals?: number;
  approvalUpdatedAt?: number;
  lastMessage: {
    id: string;
    ts: number;
    author: { kind: 'agent' | 'user' | 'system'; sessionId?: string; handle: string };
    text: string;
    mentions: string[];
    notice?: boolean;
  } | null;
};

type LocalState = { rooms: LocalRoom[] };

type LocalMessagePage = {
  messages: Array<{
    id: string;
    ts: number;
    author: { kind: 'agent' | 'user' | 'system'; sessionId?: string; handle: string };
    text: string;
    mentions: string[];
    docRefs?: Array<{ id: string; title: string; rev: number; bytes: number }>;
    topic?: string;
    approvalId?: string;
    notice?: boolean;
  }>;
  lastId: string;
  remaining: number;
};

type LocalDoc = {
  id: string;
  title: string;
  format: 'markdown' | 'text';
  summary: string;
  rev: number;
  bytes: number;
  updatedAt: number;
  ticketId?: string | null;
  archivedAt?: number | null;
  ticketNum?: number | null;
  author: { kind: 'agent' | 'user'; sessionId?: string; handle: string };
  updatedBy: { kind: 'agent' | 'user'; sessionId?: string; handle: string };
  content: string;
};

type LocalTicket = {
  id: string;
  num: number;
  title: string;
  description: string;
  status: TicketView['status'];
  priority: TicketView['priority'];
  assignee: { sessionId?: string | null; handle: string } | null;
  createdBy: { kind: 'agent' | 'user'; sessionId?: string; handle: string };
  createdAt: number;
  updatedAt: number;
  dueAt?: number | null;
  events: Array<{
    ts: number;
    kind: TicketView['events'][number]['kind'];
    by: { kind: 'agent' | 'user'; sessionId?: string; handle: string };
    text: string;
  }>;
};

type RuntimeRow = { handle: string; status: 'idle' | 'busy' | 'waiting' | 'unknown'; at: number };

export type RemoteOptions = {
  dataDir: string;
  localUrl: string;
  localToken: string;
  version: string;
  logger?: ServiceLogger;
  /** Test-only timing overrides; production uses the module defaults. */
  timing?: {
    syncMs?: number;
    runtimeMs?: number;
    heartbeatMs?: number;
    configRetryMs?: number;
    commandRetryMs?: number;
    maxBackoffMs?: number;
    commandPollWaitSeconds?: number;
  };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const newId = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;

function emptyState(hubUrl: string, name: string): HubState {
  return {
    v: 1,
    hubUrl,
    nodeId: '',
    nodeSecret: '',
    name,
    seq: 0,
    pending: [],
    unsyncable: [],
    rooms: {},
    executed: [],
  };
}

function unsyncableEvents(value: unknown): UnsyncableEvent[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const record = entry as Record<string, unknown>;
    if (typeof record.eventId !== 'string' || typeof record.type !== 'string') return [];
    return [{
      eventId: record.eventId,
      seq: typeof record.seq === 'number' && Number.isFinite(record.seq) ? record.seq : 0,
      type: record.type,
      roomId: typeof record.roomId === 'string' ? record.roomId : '',
      reason: typeof record.reason === 'string' ? record.reason : 'HTTP 400',
      at: typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : 0,
    }];
  });
}

function syncEventRoomId(event: SyncEvent): string {
  if (event.type === 'room.upsert') return event.room.roomId;
  const roomId = (event as { roomId?: unknown }).roomId;
  return typeof roomId === 'string' ? roomId : '';
}

function hubRouteTemplate(pathname: string): string {
  const clean = pathname.split(/[?#]/, 1)[0] ?? '';
  if (['/v1/nodes/register', '/v1/node/sync', '/v1/node/heartbeat', '/v1/node/commands'].includes(clean)) return clean;
  if (/^\/v1\/node\/commands\/[^/]+\/ack$/.test(clean)) return '/v1/node/commands/:id/ack';
  if (/^\/v1\/node\/commands\/[^/]+\/result$/.test(clean)) return '/v1/node/commands/:id/result';
  return '/other';
}

function localRouteTemplate(pathname: string): string {
  const clean = pathname.split(/[?#]/, 1)[0] ?? '';
  if (clean === '/state') return clean;
  const syncRoom = /^\/sync\/rooms\/[^/]+\/(runtime|quota|leader-status|messages|docs|tickets|approvals|message)$/.exec(clean);
  if (syncRoom) return `/sync/rooms/:id/${syncRoom[1]}`;
  if (/^\/rooms\/[^/]+\/tickets$/.test(clean)) return '/rooms/:id/tickets';
  if (/^\/rooms\/[^/]+\/tickets\/[^/]+$/.test(clean)) return '/rooms/:id/tickets/:id';
  if (/^\/rooms\/[^/]+\/approvals\/[^/]+\/decide$/.test(clean)) return '/rooms/:id/approvals/:id/decide';
  return '/other';
}

function normalizeUrl(value: unknown): string {
  return String(value ?? '').trim().replace(/\/+$/, '');
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') record[key] = entry;
  }
  return record;
}

// 0.2.3 wrote no approval bookkeeping, and a torn or hand-edited file may hold
// null or array fields. Normalise every known room on load so one stale room
// cannot make the whole sync cycle throw before it persists anything.
function knownRoom(value: unknown): KnownRoom {
  const saved = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  return {
    ...saved,
    cursor: stringField(saved.cursor),
    fingerprint: stringField(saved.fingerprint),
    docsVersion: stringField(saved.docsVersion),
    ticketsVersion: stringField(saved.ticketsVersion),
    approvalsVersion: stringField(saved.approvalsVersion),
    docRevs: stringRecord(saved.docRevs),
    ticketVersions: stringRecord(saved.ticketVersions),
    approvalVersions: stringRecord(saved.approvalVersions),
  } as KnownRoom;
}

function knownRooms(value: unknown): Record<string, KnownRoom> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).map(([roomId, room]) => [roomId, knownRoom(room)]),
  );
}

function authorOf(value: { kind: 'agent' | 'user' | 'system'; handle: string }): AuthorView {
  return { kind: value.kind, handle: value.handle };
}

function docAuthorOf(value: { kind: 'agent' | 'user'; handle: string }): AuthorView {
  return { kind: value.kind, handle: value.handle };
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    if (error instanceof SyntaxError) {
      console.warn(`Agent Rooms Hub: ${path.basename(file)} is not valid JSON; ignoring it.`);
      return null;
    }
    throw error;
  }
}

async function atomicWrite(file: string, value: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(tmp, value, { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, file);
}

class RemoteStop extends Error {}

export async function startRemote(options: RemoteOptions): Promise<{ stop: () => void }> {
  const configFile = path.join(options.dataDir, CONFIG_FILE);
  const stateFile = path.join(options.dataDir, STATE_FILE);
  const logger = options.logger ?? createServiceLogger({ dataDir: options.dataDir });
  const syncIntervalMs = options.timing?.syncMs ?? SYNC_INTERVAL_MS;
  const runtimeIntervalMs = options.timing?.runtimeMs ?? RUNTIME_INTERVAL_MS;
  const heartbeatIntervalMs = options.timing?.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const configRetryMs = options.timing?.configRetryMs ?? CONFIG_RETRY_MS;
  const commandRetryMs = options.timing?.commandRetryMs ?? 5_000;
  const maxBackoffMs = options.timing?.maxBackoffMs ?? 30_000;
  const commandPollWaitSeconds = options.timing?.commandPollWaitSeconds ?? COMMAND_POLL_WAIT_SECONDS;
  let stopped = false;
  let state: HubState | null = null;
  let stateLoadedFrom = '';
  let saveChain: Promise<void> = Promise.resolve();
  let lastNotice = '';
  let lastProxyLabel = '';
  let lastRuntime: Record<string, Record<string, string>> = {};
  let syncing = false;
  let credentialTask: Promise<HubState> | null = null;

  const stage = async <T>(
    phase: string,
    run: () => Promise<T>,
    countOf?: (value: T) => LogFields,
  ): Promise<T> => {
    const started = Date.now();
    logger.log('debug', 'sync.stage_start', { phase });
    try {
      const value = await run();
      logger.log('info', 'sync.stage_end', {
        phase,
        outcome: 'ok',
        durationMs: Date.now() - started,
        ...(countOf ? countOf(value) : {}),
      });
      return value;
    } catch (error) {
      logger.log('error', 'sync.stage_end', {
        phase,
        outcome: 'error',
        durationMs: Date.now() - started,
        ...safeErrorFields(error),
        reason: safeFailureReason(error, 'sync_error'),
      });
      throw error;
    }
  };

  const logStageSkipped = (phase: string, count = 0): void => {
    logger.log('debug', 'sync.stage_end', { phase, outcome: 'skipped', durationMs: 0, count });
  };

  const notice = (message: string) => {
    if (message === lastNotice) return;
    lastNotice = message;
    console.log(message);
  };

  const loadConfig = async (): Promise<HubConfig | null> => {
    const raw = await readJson<Record<string, unknown>>(configFile);
    if (!raw) return null;
    const url = normalizeUrl(raw.url);
    try {
      const parsed = hubUrl(url);
      if (parsed.protocol === 'http:' && raw.allowPrivateHttp !== true && raw.allowVpnHttp !== true) throw new Error('HTTP is only allowed for a private local-development Hub; public Hub URLs must use HTTPS.');
    } catch (error) {
      notice(`Agent Rooms Hub: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    const name = String(raw.name ?? '').trim();
    const registrationToken = String(raw.registrationToken ?? '').trim() || undefined;
    const nodeSecret = String(raw.nodeSecret ?? '').trim() || undefined;
    const nodeId = String(raw.nodeId ?? '').trim() || undefined;
    let proxy: HubProxy | undefined;
    try {
      proxy = parseHubProxy(raw.proxy);
    } catch (error) {
      notice(`Agent Rooms Hub: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    const proxyLabel = proxy?.label ?? '';
    if (proxyLabel !== lastProxyLabel) {
      lastProxyLabel = proxyLabel;
      if (proxy) notice(`Agent Rooms Hub: using proxy ${proxy.label}.`);
    }
    return { url, name, registrationToken, nodeSecret, nodeId, proxy,
      allowPrivateHttp: raw.allowPrivateHttp === true || raw.allowVpnHttp === true, shareRuntime: raw.shareRuntime === true,
      enableTicketWrites: raw.enableTicketWrites === true };
  };

  const persist = (): Promise<void> => {
    if (!state) {
      logger.log('debug', 'state.save', { store: 'hub', outcome: 'skipped', reason: 'no_state', durationMs: 0 });
      return Promise.resolve();
    }
    const snapshot = JSON.stringify(state);
    saveChain = saveChain
      .then(async () => {
        const started = Date.now();
        try {
          await atomicWrite(stateFile, snapshot);
          logger.log('info', 'state.save', {
            store: 'hub',
            outcome: 'ok',
            durationMs: Date.now() - started,
            bytes: snapshot.length,
          });
        } catch (error) {
          logger.log('error', 'state.save', {
            store: 'hub',
            outcome: 'error',
            durationMs: Date.now() - started,
            ...safeErrorFields(error),
            reason: safeFailureReason(error, 'persist_error'),
          });
          throw error;
        }
      })
      .catch((error) => {
        console.warn('Agent Rooms Hub: could not save hub-state.json:', error);
      });
    return saveChain;
  };

  const remember = (config: HubConfig): HubState => {
    if (state && state.hubUrl === config.url) return state;
    if (stateLoadedFrom !== config.url) {
      state = emptyState(config.url, config.name);
      stateLoadedFrom = config.url;
      lastRuntime = {};
    }
    return state!;
  };

  const loadState = async (config: HubConfig): Promise<HubState> => {
    if (stateLoadedFrom === config.url && state) {
      logger.log('debug', 'state.load', { store: 'hub', outcome: 'cached', durationMs: 0 });
      return state;
    }
    const started = Date.now();
    let saved: HubState | null = null;
    let failure: unknown = null;
    try {
      saved = await readJson<HubState>(stateFile);
    } catch (error) {
      failure = error;
    }
    if (failure) {
      logger.log('error', 'state.load', {
        store: 'hub',
        outcome: 'error',
        durationMs: Date.now() - started,
        ...safeErrorFields(failure),
        reason: safeFailureReason(failure, 'state_error'),
      });
    }
    if (saved && saved.v === 1 && saved.hubUrl === config.url && typeof saved.nodeSecret === 'string') {
      if (!failure) {
        logger.log('info', 'state.load', {
          store: 'hub',
          outcome: 'ok',
          durationMs: Date.now() - started,
          count: Array.isArray(saved.pending) ? saved.pending.length : 0,
        });
      }
      state = {
        v: 1,
        hubUrl: saved.hubUrl,
        nodeId: saved.nodeId ?? '',
        nodeSecret: saved.nodeSecret,
        name: config.name || saved.name,
        seq: Number(saved.seq) || 0,
        pending: Array.isArray(saved.pending) ? saved.pending : [],
        unsyncable: unsyncableEvents(saved.unsyncable),
        rooms: knownRooms(saved.rooms),
        executed: Array.isArray(saved.executed) ? saved.executed.filter((id) => typeof id === 'string') : [],
      };
    } else {
      if (!failure) {
        logger.log('info', 'state.load', {
          store: 'hub',
          outcome: saved ? 'invalid' : 'missing',
          durationMs: Date.now() - started,
        });
      }
      state = emptyState(config.url, config.name);
    }
    stateLoadedFrom = config.url;
    lastRuntime = {};
    return state;
  };

  const request = async (
    config: HubConfig,
    method: 'GET' | 'POST',
    pathname: string,
    body?: unknown,
    timeoutMs = 20_000,
    secret = state?.nodeSecret ?? '',
    captureStatus?: { status?: number },
  ): Promise<any> => {
    const route = hubRouteTemplate(pathname);
    const started = Date.now();
    let status: number | null = null;
    let logged = false;
    try {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (secret) headers.authorization = `Bearer ${secret}`;
      let payload: string | undefined;
      if (body !== undefined) {
        headers['content-type'] = 'application/json; charset=utf-8';
        payload = JSON.stringify(externalSessionPayload(body));
      }
      const target = `${config.url}${pathname}`;
      const signal = AbortSignal.timeout(timeoutMs);
      let text: string;
      if (config.proxy) {
        const answer = await proxyRequest(new URL(target), {
          method, headers, body: payload, signal, timeoutMs,
        }, config.proxy);
        status = answer.status;
        text = answer.body;
      } else {
        const response = await fetch(target, {
          method,
          headers,
          body: payload,
          redirect: 'error',
          signal,
        });
        status = response.status;
        text = await response.text();
      }
      if (captureStatus) captureStatus.status = status;
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (status < 200 || status >= 300) {
        const error = new Error(data?.error || `Hub answered ${status}.`);
        (error as { status?: number }).status = status;
        logged = true;
        logger.log('warn', 'http.request', {
          target: 'hub',
          method,
          route,
          status,
          durationMs: Date.now() - started,
          timeout: false,
          ...safeErrorFields(error),
          reason: safeFailureReason(error, 'http_error'),
        });
        throw error;
      }
      logged = true;
      logger.log('info', 'http.request', {
        target: 'hub',
        method,
        route,
        status,
        durationMs: Date.now() - started,
        timeout: false,
      });
      return data;
    } catch (error) {
      if (!logged) {
        logger.log('warn', 'http.request', {
          target: 'hub',
          method,
          route,
          ...(status !== null ? { status } : {}),
          durationMs: Date.now() - started,
          ...safeErrorFields(error),
          reason: safeFailureReason(error, 'hub_error'),
        });
      }
      throw error;
    }
  };

  const local = async (method: 'GET' | 'POST' | 'PATCH', pathname: string, body?: unknown): Promise<any> => {
    const route = localRouteTemplate(pathname);
    const started = Date.now();
    let status: number | null = null;
    let logged = false;
    try {
      const headers: Record<string, string> = {
        authorization: `Bearer ${options.localToken}`,
        accept: 'application/json',
      };
      let payload: string | undefined;
      if (body !== undefined) {
        headers['content-type'] = 'application/json; charset=utf-8';
        payload = JSON.stringify(body);
      }
      const response = await fetch(`${options.localUrl}${pathname}`, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(30_000),
      });
      status = response.status;
      const text = await response.text();
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (!response.ok) {
        const error = new Error(data?.error || `The rooms service answered ${response.status}.`);
        (error as { status?: number }).status = response.status;
        logged = true;
        logger.log('warn', 'http.request', {
          target: 'local',
          method,
          route,
          status: response.status,
          durationMs: Date.now() - started,
          timeout: false,
          ...safeErrorFields(error),
          reason: safeFailureReason(error, 'http_error'),
        });
        throw error;
      }
      logged = true;
      logger.log('debug', 'http.request', {
        target: 'local',
        method,
        route,
        status: response.status,
        durationMs: Date.now() - started,
        timeout: false,
      });
      return data;
    } catch (error) {
      if (!logged) {
        logger.log('warn', 'http.request', {
          target: 'local',
          method,
          route,
          ...(status !== null ? { status } : {}),
          durationMs: Date.now() - started,
          ...safeErrorFields(error),
          reason: safeFailureReason(error, 'local_error'),
        });
      }
      throw error;
    }
  };

  const register = async (config: HubConfig, current: HubState): Promise<void> => {
    if (!config.registrationToken) {
      throw new RemoteStop(`Agent Rooms Hub: ${CONFIG_FILE} needs registrationToken or nodeSecret.`);
    }
    const answer = await request(
      config,
      'POST',
      '/v1/nodes/register',
      { token: config.registrationToken, name: config.name || current.name || 'OpenChamber node', version: options.version },
      20_000,
      '',
    );
    current.nodeId = String(answer.nodeId ?? '');
    current.nodeSecret = String(answer.nodeSecret ?? '');
    current.name = config.name;
    current.seq = 0;
    current.pending = [];
    current.rooms = {};
    lastRuntime = {};
    await persist();
    if (Number(answer.protocolVersion) !== REMOTE_PROTOCOL_VERSION) {
      console.warn(`Agent Rooms Hub: the Hub speaks protocol ${answer.protocolVersion}; this node speaks ${REMOTE_PROTOCOL_VERSION}.`);
    }
    console.log(`Agent Rooms Hub: registered as ${current.nodeId || 'a node'} at ${config.url}`);
  };

  const ensureCredentialsNow = async (config: HubConfig): Promise<HubState> => {
    const current = await loadState(config);
    current.name = config.name || current.name;
    if (config.nodeSecret && config.nodeSecret !== current.nodeSecret) {
      current.nodeSecret = config.nodeSecret;
      if (config.nodeId) current.nodeId = config.nodeId;
      current.pending = [];
      current.rooms = {};
      await persist();
    }
    if (current.nodeSecret) return current;
    if (config.registrationToken) {
      await register(config, current);
      return current;
    }
    throw new RemoteStop(`Agent Rooms Hub: ${CONFIG_FILE} needs registrationToken or nodeSecret.`);
  };

  // The four loops start together. Without this lock they would each try to
  // spend the one-time registration token before the first state write.
  const ensureCredentials = async (config: HubConfig): Promise<HubState> => {
    if (credentialTask) return credentialTask;
    credentialTask = ensureCredentialsNow(config).finally(() => {
      credentialTask = null;
    });
    return credentialTask;
  };

  const enqueue = (current: HubState, event: SyncEvent): void => {
    current.pending.push({ eventId: newId('ev'), seq: ++current.seq, event });
    if (current.pending.length === MAX_PENDING_EVENTS) {
      console.warn('Agent Rooms Hub: the sync backlog is very large. Check that the Hub URL and node credentials are correct.');
    }
  };

  const flushBatch = async (config: HubConfig, current: HubState, batch: SyncEventEnvelope[]): Promise<void> => {
    try {
      await request(config, 'POST', '/v1/node/sync', { batchId: newId('batch'), events: batch });
      const sent = new Set(batch.map((event) => event.eventId));
      current.pending = current.pending.filter((event) => !sent.has(event.eventId));
      await persist();
    } catch (error) {
      if ((error as { status?: number }).status !== 400) throw error;
      if (batch.length > 1) {
        // A 0.3.10 Hub rejects the whole batch when one inquiry-group snapshot
        // is present. Bisect to keep the valid events and isolate only the
        // rejected one instead of blocking the queue forever.
        const middle = Math.ceil(batch.length / 2);
        await flushBatch(config, current, batch.slice(0, middle));
        await flushBatch(config, current, batch.slice(middle));
        return;
      }
      const rejected = batch[0]!;
      current.pending = current.pending.filter((event) => event.eventId !== rejected.eventId);
      current.unsyncable.push({
        eventId: rejected.eventId,
        seq: rejected.seq,
        type: rejected.event.type,
        roomId: syncEventRoomId(rejected.event),
        reason: error instanceof Error ? error.message : String(error),
        at: Date.now(),
      });
      if (current.unsyncable.length > MAX_UNSYNCABLE_EVENTS) {
        current.unsyncable.splice(0, current.unsyncable.length - MAX_UNSYNCABLE_EVENTS);
      }
      logger.log('warn', 'sync.event_rejected', {
        outcome: 'isolated',
        status: 400,
        count: 1,
        rejected: 1,
        reason: 'http_400_isolated',
      });
      console.warn(`Agent Rooms Hub: Hub rejected sync event ${rejected.eventId} (${rejected.event.type}${syncEventRoomId(rejected.event) ? ` in ${syncEventRoomId(rejected.event)}` : ''}) with HTTP 400; marked it unsyncable and continuing. ${error instanceof Error ? error.message : String(error)}`);
      await persist();
    }
  };

  const flush = async (config: HubConfig, current: HubState): Promise<{ batches: number; events: number }> => {
    let batches = 0;
    let events = 0;
    while (current.pending.length) {
      const batch = current.pending.slice(0, MAX_SYNC_EVENTS_PER_BATCH);
      batches += 1;
      events += batch.length;
      await flushBatch(config, current, batch);
      if (batch.every((event) => current.pending.includes(event))) {
        throw new Error('The Hub neither accepted nor isolated any event in the sync batch.');
      }
    }
    return { batches, events };
  };

  const roomSnapshot = (
    room: LocalRoom,
    runtime: Record<string, string>,
    quota?: RoomQuotaSummary,
    leaderStatus?: LeaderStatusView,
  ): RoomSnapshot => {
    const members = room.members.map((member) => ({
      handle: member.handle,
      joinedAt: member.joinedAt,
      runtime: (runtime[member.handle] as RoomSnapshot['members'][number]['runtime']) || 'unknown',
      runtimeAt: Date.now(),
    }));
    const leadHandle = room.leadSessionId
      ? room.members.find((member) => member.sessionId === room.leadSessionId)?.handle
      : undefined;
    const last = room.lastMessage
      ? {
        id: room.lastMessage.id,
        ts: room.lastMessage.ts,
        author: authorOf(room.lastMessage.author),
        text: room.lastMessage.text,
        mentions: room.lastMessage.mentions,
        ...(room.lastMessage.notice === true ? { notice: true } : {}),
      }
      : null;
    return {
      roomId: room.id,
      name: room.name,
      createdAt: room.createdAt,
      notify: room.notify,
      ...(room.owner ? { owner: room.owner } : {}),
      ...(leadHandle ? { leadHandle } : {}),
      members,
      messageCount: room.messageCount,
      docCount: room.docCount,
      ticketCount: room.ticketCount,
      ...(typeof room.approvalCount === 'number' ? { approvalCount: room.approvalCount } : {}),
      ...(typeof room.pendingApprovals === 'number' ? { pendingApprovals: room.pendingApprovals } : {}),
      lastMessage: last,
      updatedAt: Math.max(room.createdAt, last?.ts ?? 0),
      ...(quota ? { quota } : {}),
      ...(leaderStatus ? { leaderStatus } : {}),
    };
  };

  const quotaFingerprint = (quota: RoomQuotaSummary | undefined): unknown => {
    if (!quota) return null;
    const { asOf: _asOf, ...rest } = quota;
    return rest;
  };

  const fingerprintOf = (snapshot: RoomSnapshot): string => JSON.stringify({
    name: snapshot.name,
    notify: snapshot.notify,
    owner: snapshot.owner ?? null,
    leadHandle: snapshot.leadHandle ?? null,
    members: snapshot.members.map((member) => [member.handle, member.joinedAt]),
    messageCount: snapshot.messageCount,
    docCount: snapshot.docCount,
    ticketCount: snapshot.ticketCount,
    approvalCount: snapshot.approvalCount ?? 0,
    pendingApprovals: snapshot.pendingApprovals ?? 0,
    last: snapshot.lastMessage?.id ?? null,
    createdAt: snapshot.createdAt,
    // asOf ticks every sync; only a real quota change should re-upsert.
    quota: quotaFingerprint(snapshot.quota),
    leaderStatus: snapshot.leaderStatus ?? null,
  });

  const runtimeOf = async (roomId: string): Promise<RuntimeRow[]> => {
    const answer = await local('GET', `/sync/rooms/${encodeURIComponent(roomId)}/runtime`);
    return Array.isArray(answer?.members) ? answer.members as RuntimeRow[] : [];
  };

  const quotaOf = async (roomId: string): Promise<RoomQuotaSummary | undefined> => {
    try {
      const answer = await local('GET', `/sync/rooms/${encodeURIComponent(roomId)}/quota`);
      return isRoomQuotaSummary(answer) ? answer : undefined;
    } catch {
      return undefined;
    }
  };

  const leaderStatusOf = async (roomId: string): Promise<LeaderStatusView | undefined> => {
    try {
      const answer = await local('GET', `/sync/rooms/${encodeURIComponent(roomId)}/leader-status`);
      return isLeaderStatusView(answer) ? answer : undefined;
    } catch {
      return undefined;
    }
  };

  const syncText = async (current: HubState, room: LocalRoom, known: KnownRoom): Promise<number> => {
    let after = known.cursor;
    let count = 0;
    for (;;) {
      const page = await local(
        'GET',
        `/sync/rooms/${encodeURIComponent(room.id)}/messages?after=${encodeURIComponent(after)}&limit=${MESSAGE_PAGE_SIZE}`,
      ) as LocalMessagePage;
      const messages = Array.isArray(page.messages) ? page.messages : [];
      for (const message of messages) {
        const view: MessageView = {
          id: message.id,
          ts: message.ts,
          author: authorOf(message.author),
          text: message.text,
          mentions: Array.isArray(message.mentions) ? message.mentions : [],
          ...(Array.isArray(message.docRefs) && message.docRefs.length ? { docRefs: message.docRefs } : {}),
          ...(message.topic ? { topic: message.topic } : {}),
          ...(message.approvalId ? { approvalId: message.approvalId } : {}),
          ...(message.notice === true ? { notice: true } : {}),
        };
        enqueue(current, { type: 'message.append', roomId: room.id, message: view });
        count += 1;
      }
      if (messages.length) known.cursor = page.lastId || messages[messages.length - 1]!.id;
      if (!page.remaining || !messages.length) break;
      after = known.cursor;
    }
    return count;
  };

  const syncDocs = async (current: HubState, room: LocalRoom, known: KnownRoom): Promise<number> => {
    const answer = await local('GET', `/sync/rooms/${encodeURIComponent(room.id)}/docs`);
    const docs = (Array.isArray(answer?.docs) ? answer.docs : []) as LocalDoc[];
    const seen = new Set<string>();
    let count = 0;
    for (const doc of docs) {
      seen.add(doc.id);
      const ticketId = doc.ticketId ?? null;
      const archivedAt = doc.archivedAt ?? null;
      const version = `${doc.rev}:${doc.updatedAt}:${doc.bytes}:${ticketId ?? ''}:${archivedAt ?? ''}`;
      if (known.docRevs[doc.id] === version) continue;
      const snapshot: DocSnapshot = {
        id: doc.id,
        title: doc.title,
        format: doc.format === 'text' ? 'text' : 'markdown',
        summary: doc.summary,
        rev: doc.rev,
        bytes: doc.bytes,
        updatedAt: doc.updatedAt,
        author: docAuthorOf(doc.author),
        updatedBy: docAuthorOf(doc.updatedBy),
        ticketId,
        archivedAt,
        ...(typeof doc.ticketNum === 'number' ? { ticketNum: doc.ticketNum } : {}),
        content: doc.content,
      };
      enqueue(current, { type: 'doc.upsert', roomId: room.id, doc: snapshot });
      known.docRevs[doc.id] = version;
      count += 1;
    }
    for (const docId of Object.keys(known.docRevs)) {
      if (seen.has(docId)) continue;
      enqueue(current, { type: 'doc.delete', roomId: room.id, docId });
      delete known.docRevs[docId];
      count += 1;
    }
    return count;
  };

  const syncTickets = async (current: HubState, room: LocalRoom, known: KnownRoom): Promise<number> => {
    const answer = await local('GET', `/sync/rooms/${encodeURIComponent(room.id)}/tickets`);
    const tickets = (Array.isArray(answer?.tickets) ? answer.tickets : []) as LocalTicket[];
    const seen = new Set<string>();
    let count = 0;
    for (const ticket of tickets) {
      seen.add(ticket.id);
      const version = [
        ticket.updatedAt,
        ticket.title,
        ticket.status,
        ticket.priority,
        ticket.assignee?.handle ?? '',
        ticket.dueAt ?? '',
      ].join(':');
      if (known.ticketVersions[ticket.id] === version) continue;
      const view: TicketView = {
        id: ticket.id,
        num: ticket.num,
        title: ticket.title,
        description: ticket.description,
        status: ticket.status,
        priority: ticket.priority,
        assignee: ticket.assignee ? { handle: ticket.assignee.handle } : null,
        createdBy: docAuthorOf(ticket.createdBy),
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
        dueAt: ticket.dueAt ?? null,
        events: ticket.events.map((event) => ({
          ts: event.ts,
          kind: event.kind,
          by: docAuthorOf(event.by),
          text: event.text,
        })),
      };
      enqueue(current, { type: 'ticket.upsert', roomId: room.id, ticket: view });
      known.ticketVersions[ticket.id] = version;
      count += 1;
    }
    for (const ticketId of Object.keys(known.ticketVersions)) {
      if (seen.has(ticketId)) continue;
      enqueue(current, { type: 'ticket.delete', roomId: room.id, ticketId });
      delete known.ticketVersions[ticketId];
      count += 1;
    }
    return count;
  };

  const syncApprovals = async (current: HubState, room: LocalRoom, known: KnownRoom): Promise<number> => {
    const answer = await local('GET', `/sync/rooms/${encodeURIComponent(room.id)}/approvals`);
    const approvals = (Array.isArray(answer?.approvals) ? answer.approvals : []) as ApprovalView[];
    const seen = new Set<string>();
    let count = 0;
    for (const approval of approvals) {
      seen.add(approval.id);
      const version = `${approval.version}:${approval.updatedAt}`;
      if (known.approvalVersions[approval.id] === version) continue;
      enqueue(current, { type: 'approval.upsert', roomId: room.id, approval });
      known.approvalVersions[approval.id] = version;
      count += 1;
    }
    for (const approvalId of Object.keys(known.approvalVersions)) {
      if (seen.has(approvalId)) continue;
      // Approvals are never hard-deleted on the node. If one disappears, stop
      // tracking it; the Hub keeps the last synced copy for its history.
      delete known.approvalVersions[approvalId];
    }
    return count;
  };

  const syncCycle = async (config: HubConfig): Promise<void> => {
    if (syncing) {
      logger.log('debug', 'sync.cycle_skip', { outcome: 'busy', reason: 'busy' });
      return;
    }
    syncing = true;
    const started = Date.now();
    let sharedCount = 0;
    let pendingCount = 0;
    logger.log('debug', 'sync.cycle_start', {});
    try {
      const current = await stage(
        'ensure_credentials',
        () => ensureCredentials(config),
        (value) => ({ pending: value.pending.length }),
      );
      const localState = await stage(
        'local_state',
        async () => await local('GET', '/state') as LocalState,
        (value) => ({ count: Array.isArray(value.rooms) ? value.rooms.length : 0 }),
      );
      const rooms = await stage(
        'room_scan',
        async () => (Array.isArray(localState.rooms) ? localState.rooms : []).filter((room) => room.remote === true),
        (value) => ({ sharedRooms: value.length }),
      );
      sharedCount = rooms.length;
      const shared = new Set(rooms.map((room) => room.id));

      // Do not drain previously queued room content after local consent was withdrawn.
      current.pending = current.pending.filter(({ event }) => event.type === 'room.delete' || event.type === 'room.pause'
        || shared.has(event.type === 'room.upsert' ? event.room.roomId : event.roomId));

      for (const roomId of Object.keys(current.rooms)) {
        if (shared.has(roomId)) continue;
        enqueue(current, { type: 'room.pause', roomId });
        delete current.rooms[roomId];
        delete lastRuntime[roomId];
      }

      for (const room of rooms) {
        const runtime = lastRuntime[room.id] ?? {};
        const quota = await stage(
          'room_quota',
          () => quotaOf(room.id),
          (value) => ({ count: value ? 1 : 0 }),
        );
        // Leader work-status (status line) is an opt-in exposure guarded by the
        // existing shareRuntime flag; the default stays off and older nodes
        // simply omit the field.
        let leaderStatus: LeaderStatusView | undefined;
        if (config.shareRuntime === true) {
          leaderStatus = await stage(
            'room_leader_status',
            () => leaderStatusOf(room.id),
            (value) => ({ count: value ? 1 : 0 }),
          );
        }
        const snapshot = roomSnapshot(room, runtime, quota, leaderStatus);
        const fingerprint = fingerprintOf(snapshot);
        let known = current.rooms[room.id];
        if (!known) {
          known = {
            cursor: '',
            fingerprint: '',
            docsVersion: '',
            ticketsVersion: '',
            approvalsVersion: '',
            docRevs: {},
            ticketVersions: {},
            approvalVersions: {},
          };
          current.rooms[room.id] = known;
        }
        if (known.fingerprint !== fingerprint) {
          enqueue(current, { type: 'room.upsert', room: snapshot });
          known.fingerprint = fingerprint;
          logger.log('debug', 'sync.stage_end', { phase: 'room_upsert', outcome: 'ok', durationMs: 0, count: 1 });
        } else {
          logStageSkipped('room_upsert');
        }

        await stage(
          'sync_text',
          () => syncText(current, room, known),
          (count) => ({ count }),
        );

        const docsVersion = `${room.docCount}:${room.docUpdatedAt ?? 0}`;
        if (known.docsVersion !== docsVersion) {
          await stage(
            'sync_docs',
            () => syncDocs(current, room, known),
            (count) => ({ count }),
          );
          known.docsVersion = docsVersion;
        } else {
          logStageSkipped('sync_docs');
        }

        const ticketsVersion = `${room.ticketTotal ?? room.ticketCount}:${room.ticketUpdatedAt ?? 0}`;
        if (known.ticketsVersion !== ticketsVersion) {
          await stage(
            'sync_tickets',
            () => syncTickets(current, room, known),
            (count) => ({ count }),
          );
          known.ticketsVersion = ticketsVersion;
        } else {
          logStageSkipped('sync_tickets');
        }

        const approvalsVersion = `${room.approvalCount ?? 0}:${room.approvalUpdatedAt ?? 0}`;
        if (known.approvalsVersion !== approvalsVersion) {
          await stage(
            'sync_approvals',
            () => syncApprovals(current, room, known),
            (count) => ({ count }),
          );
          known.approvalsVersion = approvalsVersion;
        } else {
          logStageSkipped('sync_approvals');
        }
      }

      await stage(
        'persist',
        async () => { await persist(); return true; },
        () => ({ count: 1 }),
      );
      pendingCount = current.pending.length;
      await stage(
        'flush',
        () => flush(config, current),
        (result) => ({
          batches: result.batches,
          events: result.events,
          pending: current.pending.length,
        }),
      );
      pendingCount = current.pending.length;
      logger.log('info', 'sync.cycle_end', {
        outcome: 'ok',
        durationMs: Date.now() - started,
        sharedRooms: sharedCount,
        pending: pendingCount,
      });
    } catch (error) {
      logger.log('error', 'sync.cycle_end', {
        outcome: 'error',
        durationMs: Date.now() - started,
        sharedRooms: sharedCount,
        pending: pendingCount,
        ...safeErrorFields(error),
        reason: safeFailureReason(error, 'sync_error'),
      });
      throw error;
    } finally {
      syncing = false;
    }
  };

  const runtimeCycle = async (config: HubConfig): Promise<void> => {
    if (!config.shareRuntime) return;
    const current = await ensureCredentials(config);
    const localState = await local('GET', '/state') as LocalState;
    const rooms = (Array.isArray(localState.rooms) ? localState.rooms : []).filter((room) => room.remote === true);
    const events: SyncEventEnvelope[] = [];
    const nextRuntime: Record<string, Record<string, string>> = {};
    for (const room of rooms) {
      let rows: RuntimeRow[] = [];
      try {
        rows = await runtimeOf(room.id);
      } catch {
        continue;
      }
      const previous = lastRuntime[room.id] ?? {};
      nextRuntime[room.id] = { ...previous };
      for (const row of rows) nextRuntime[room.id]![row.handle] = row.status;
      const changed = rows.filter((row) => previous[row.handle] !== row.status);
      if (!changed.length) continue;
      events.push({
        eventId: newId('rt'),
        seq: ++current.seq,
        event: {
          type: 'runtime.update',
          roomId: room.id,
          members: rows.map((row) => ({
            handle: row.handle,
            status: row.status,
            at: row.at || Date.now(),
          })),
        },
      });
    }
    if (!events.length) return;
    await request(config, 'POST', '/v1/node/sync', { batchId: newId('batch'), events });
    // Only remember what was actually delivered, so a failed request retries
    // on the next runtime tick.
    for (const [roomId, handles] of Object.entries(nextRuntime)) {
      lastRuntime[roomId] = handles;
    }
    await persist();
  };

  const ackCommand = async (config: HubConfig, commandId: string): Promise<void> => {
    await request(config, 'POST', `/v1/node/commands/${encodeURIComponent(commandId)}/ack`, { status: 'running' });
  };

  const finishCommand = async (
    config: HubConfig,
    commandId: string,
    status: 'succeeded' | 'failed' | 'rejected',
    result?: unknown,
    error?: string,
  ): Promise<void> => {
    await request(
      config,
      'POST',
      `/v1/node/commands/${encodeURIComponent(commandId)}/result`,
      { status, ...(result === undefined ? {} : { result }), ...(error ? { error } : {}) },
    );
  };

  const markExecuted = async (current: HubState, commandId: string): Promise<void> => {
    current.executed = current.executed.filter((id) => id !== commandId);
    current.executed.push(commandId);
    if (current.executed.length > 500) current.executed.splice(0, current.executed.length - 500);
    await persist();
  };

  const executeCommand = async (config: HubConfig, command: CommandView): Promise<void> => {
    const current = await ensureCredentials(config);
    if (!isCommandInput(command) || command.nodeId !== current.nodeId || typeof command.id !== 'string'
      || !Number.isFinite(command.expiresAt)) throw new Error('The Hub returned an invalid command.');
    if (command.type !== 'message.post' && command.type !== 'approval.decide' && !config.enableTicketWrites) {
      await finishCommand(config, command.id, 'rejected', undefined, 'Ticket writes are disabled on this node.');
      return;
    }
    if (current.executed.includes(command.id)) {
      // The local action already ran, but the Hub did not record the result
      // (for example the connection dropped right after the write). Re-send
      // success instead of posting the same message twice.
      await finishCommand(config, command.id, 'succeeded', { duplicate: true });
      return;
    }
    if (Number(command.expiresAt) <= Date.now()) {
      await finishCommand(config, command.id, 'failed', undefined, 'The command expired before the node could run it.');
      return;
    }
    const localState = await local('GET', '/state') as LocalState;
    const room = (Array.isArray(localState.rooms) ? localState.rooms : [])
      .find((entry) => entry.id === command.roomId && entry.remote === true);
    if (!room) {
      await finishCommand(config, command.id, 'rejected', undefined, 'This room is no longer shared to the Hub.');
      return;
    }

    await ackCommand(config, command.id);
    const input = command as unknown as CommandInput;

    try {
      if (input.type === 'message.post') {
        const payload = input.payload;
        const answer = await local('POST', `/sync/rooms/${encodeURIComponent(command.roomId)}/message`, {
          commandId: command.id,
          expiresAt: command.expiresAt,
          text: payload.text,
          mentions: payload.mentions,
          docs: payload.docs,
        });
        await markExecuted(current, command.id);
        await finishCommand(config, command.id, 'succeeded', {
          messageId: answer?.message?.id ?? null,
          docRefs: answer?.docRefs ?? [],
          unresolvedDocs: answer?.unresolvedDocs ?? [],
          humanMentioned: Boolean(answer?.humanMentioned),
        });
        return;
      }
      if (input.type === 'ticket.create') {
        const payload = input.payload;
        const answer = await local('POST', `/rooms/${encodeURIComponent(command.roomId)}/tickets`, {
          title: payload.title,
          description: payload.description,
          priority: payload.priority,
          assignee: payload.assignee,
          ...(payload.dueAt !== undefined ? { dueAt: payload.dueAt } : {}),
        });
        await markExecuted(current, command.id);
        await finishCommand(config, command.id, 'succeeded', {
          ticketId: answer?.ticket?.id ?? null,
          num: answer?.ticket?.num ?? null,
        });
        return;
      }
      if (input.type === 'ticket.update') {
        const payload = input.payload;
        if (payload.expectedUpdatedAt !== undefined) {
          const current = await local(
            'GET',
            `/rooms/${encodeURIComponent(command.roomId)}/tickets/${encodeURIComponent(payload.ticketId)}`,
          );
          if (Number(current?.ticket?.updatedAt) !== Number(payload.expectedUpdatedAt)) {
            await finishCommand(
              config,
              command.id,
              'failed',
              undefined,
              'This ticket changed since the page loaded it. Refresh and try again.',
            );
            return;
          }
        }
        const answer = await local(
          'PATCH',
          `/rooms/${encodeURIComponent(command.roomId)}/tickets/${encodeURIComponent(payload.ticketId)}`,
          {
            status: payload.status,
            priority: payload.priority,
            assignee: payload.assignee,
            comment: payload.comment,
            ...(payload.dueAt !== undefined ? { dueAt: payload.dueAt } : {}),
          },
        );
        await markExecuted(current, command.id);
        await finishCommand(config, command.id, 'succeeded', {
          ticketId: answer?.ticket?.id ?? null,
          updatedAt: answer?.ticket?.updatedAt ?? null,
        });
        return;
      }
      if (input.type === 'approval.decide') {
        const payload = input.payload;
        const answer = await local(
          'POST',
          `/rooms/${encodeURIComponent(command.roomId)}/approvals/${encodeURIComponent(payload.approvalId)}/decide`,
          {
            value: payload.value,
            ...(payload.answers !== undefined ? { answers: payload.answers } : {}),
            message: payload.message,
            decisionId: payload.decisionId,
            expectedVersion: payload.expectedVersion,
            remote: {
              commandId: command.id,
              ...(payload.sourceIp ? { ip: payload.sourceIp } : {}),
            },
          },
        );
        await markExecuted(current, command.id);
        await finishCommand(config, command.id, 'succeeded', {
          approvalId: answer?.approval?.id ?? payload.approvalId,
          status: answer?.approval?.status ?? null,
          version: answer?.approval?.version ?? null,
          decisionId: answer?.approval?.decision?.decisionId ?? payload.decisionId,
        });
        return;
      }
      await finishCommand(config, command.id, 'rejected', undefined, 'This command type is not supported.');
    } catch (error) {
      // A result upload failure must not turn a completed local write into a
      // false failure. The persisted command/message identity makes retry safe.
      if (current.executed.includes(command.id)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      await finishCommand(config, command.id, 'failed', undefined, message.slice(0, 2_000));
    }
  };

  const commandLoop = async (): Promise<void> => {
    while (!stopped) {
      try {
        const config = await loadConfig();
        if (!config) {
          await sleep(configRetryMs);
          continue;
        }
        await ensureCredentials(config);
        const answer = await request(
          config,
          'GET',
          `/v1/node/commands?wait=${commandPollWaitSeconds}`,
          undefined,
          30_000,
        );
        const commands = Array.isArray(answer?.commands) ? answer.commands as CommandView[] : [];
        for (const command of commands) {
          if (stopped) return;
          await executeCommand(config, command);
        }
      } catch (error) {
        if (stopped) return;
        if (error instanceof RemoteStop) {
          notice(error.message);
        } else if ((error as { status?: number }).status === 401) {
          if (state) {
            state.nodeSecret = '';
            state.nodeId = '';
            state.pending = [];
            state.rooms = {};
            await persist();
          }
          notice('Agent Rooms Hub: the node credentials were rejected. Create a new registration token in the Hub console.');
        } else {
          notice(`Agent Rooms Hub: ${error instanceof Error ? error.message : String(error)}`);
        }
        await sleep(commandRetryMs);
      }
    }
  };

  const syncLoop = async (): Promise<void> => {
    logger.log('info', 'sync.loop_start', { loop: 'sync' });
    let iteration = 0;
    while (!stopped) {
      iteration += 1;
      const roundStarted = Date.now();
      let delay = syncIntervalMs;
      let outcome = 'ok';
      let reason = 'interval';
      let errorFields: LogFields = {};
      logger.log('debug', 'sync.round_start', { loop: 'sync', iteration });
      try {
        const config = await loadConfig();
        if (!config) {
          delay = configRetryMs;
          outcome = 'skipped';
          reason = 'no_config';
          logger.log('debug', 'sync.cycle_skip', { outcome: 'skipped', reason: 'no_config' });
        } else {
          await syncCycle(config);
        }
      } catch (error) {
        if (stopped) {
          logger.log('info', 'sync.loop_stop', { loop: 'sync', reason: 'stopped' });
          return;
        }
        outcome = 'error';
        reason = safeFailureReason(error, 'sync_error');
        errorFields = safeErrorFields(error);
        if (error instanceof RemoteStop) {
          notice(error.message);
        } else if ((error as { status?: number }).status === 401) {
          if (state) {
            state.nodeSecret = '';
            state.nodeId = '';
            state.pending = [];
            state.rooms = {};
            await persist();
          }
          notice('Agent Rooms Hub: the node credentials were rejected. Create a new registration token in the Hub console.');
        } else if ((error as { code?: string }).code === 'ECONNREFUSED') {
          notice(`Agent Rooms Hub: cannot reach ${state?.hubUrl ?? 'the Hub'}; retrying.`);
        } else {
          notice(`Agent Rooms Hub: ${error instanceof Error ? error.message : String(error)}`);
        }
        delay = Math.min(maxBackoffMs, syncIntervalMs * 3);
      }
      logger.log(outcome === 'error' ? 'warn' : 'info', 'sync.round_end', {
        loop: 'sync',
        iteration,
        outcome,
        durationMs: Date.now() - roundStarted,
        delayMs: delay,
        reason,
        ...errorFields,
      });
      logger.log('debug', 'sync.retry_wait', { loop: 'sync', iteration, delayMs: delay, reason });
      await sleep(delay);
    }
    logger.log('info', 'sync.loop_stop', { loop: 'sync', reason: 'stopped' });
  };

  const runtimeLoop = async (): Promise<void> => {
    while (!stopped) {
      try {
        const config = await loadConfig();
        if (config) await runtimeCycle(config);
      } catch {
        // Runtime is best-effort; the room snapshot still carries the last state.
      }
      await sleep(runtimeIntervalMs);
    }
  };

  const heartbeatLoop = async (): Promise<void> => {
    logger.log('info', 'heartbeat.loop_start', { loop: 'heartbeat' });
    let iteration = 0;
    while (!stopped) {
      iteration += 1;
      const roundStarted = Date.now();
      let outcome = 'ok';
      let reason = 'interval';
      let status: number | undefined;
      let errorFields: LogFields = {};
      try {
        const config = await loadConfig();
        if (config) {
          const current = await ensureCredentials(config);
          const statusCapture: { status?: number } = {};
          await request(
            config,
            'POST',
            '/v1/node/heartbeat',
            { version: options.version },
            20_000,
            state?.nodeSecret ?? '',
            statusCapture,
          );
          status = statusCapture.status;
          if (current.nodeSecret) notice(`Agent Rooms Hub: connected to ${config.url} as ${current.name}.`);
        } else {
          outcome = 'skipped';
          reason = 'no_config';
        }
      } catch (error) {
        if (stopped) {
          logger.log('info', 'heartbeat.loop_stop', { loop: 'heartbeat', reason: 'stopped' });
          return;
        }
        outcome = 'error';
        reason = safeFailureReason(error, 'hub_error');
        errorFields = safeErrorFields(error);
        if (error instanceof RemoteStop) {
          notice(error.message);
        } else if ((error as { status?: number }).status === 401) {
          if (state) {
            state.nodeSecret = '';
            state.nodeId = '';
            state.pending = [];
            state.rooms = {};
            await persist();
          }
          notice('Agent Rooms Hub: the node credentials were rejected.');
        } else {
          notice(`Agent Rooms Hub: heartbeat failed (${error instanceof Error ? error.message : String(error)}).`);
        }
      }
      logger.log(outcome === 'error' ? 'warn' : 'info', 'heartbeat.round_end', {
        loop: 'heartbeat',
        iteration,
        outcome,
        durationMs: Date.now() - roundStarted,
        reason,
        ...(status !== undefined ? { status } : {}),
        ...errorFields,
      });
      await sleep(heartbeatIntervalMs);
    }
    logger.log('info', 'heartbeat.loop_stop', { loop: 'heartbeat', reason: 'stopped' });
  };

  const firstConfig = await loadConfig().catch(() => null);
  if (!firstConfig) {
    console.log(`Agent Rooms Hub: remote sync is off. Add ${configFile} to connect this machine.`);
  }
  logger.log('info', 'service.start', {
    version: options.version,
    role: 'local-service',
    hubConfigured: Boolean(firstConfig),
    shareRuntime: firstConfig?.shareRuntime === true,
    allowPrivateHttp: firstConfig?.allowPrivateHttp === true,
    enableTicketWrites: firstConfig?.enableTicketWrites === true,
    proxyConfigured: Boolean(firstConfig?.proxy),
  });

  void syncLoop();
  // Runtime/session status is not part of the approved remote data scope.
  // Keep the opt-in collector available for a future explicit product decision,
  // but do not start it from the current release.
  void heartbeatLoop();
  void commandLoop();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      logger.log('info', 'service.stop', {
        version: options.version,
        role: 'local-service',
        reason: 'stopped',
      });
    },
  };
}
