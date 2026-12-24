// Shared wire types for the Agent Rooms multi-node Hub.
//
// The Hub never sees an OpenCode session id: nodes identify members by handle
// and keep the session mapping local. The same rule applies to authors and
// ticket assignees, so a leaked Hub snapshot cannot be used to address a local
// session directly.

// Approval wire types live in shared/approval-protocol.ts so the node and the
// Hub cannot drift apart. This file re-exports them and only adds the sync and
// command envelopes that reference them.
import {
  isApprovalDecidePayload,
  type ApprovalDecidePayload,
  type ApprovalView,
} from './approval-protocol.ts';
import { LEADER_STATUS_TEXT_MAX } from './leader-status.ts';

export type {
  ApprovalDecidePayload,
  ApprovalEvent,
  ApprovalKind,
  ApprovalOption,
  ApprovalStatus,
  ApprovalView,
  InquiryAnswer,
  InquiryAnswerState,
  InquiryFieldError,
  InquiryQuestion,
  InquiryQuestionKind,
  InquiryQuestionOption,
} from './approval-protocol.ts';
export {
  collectInquiryAnswerErrors,
  isApprovalDecidePayload,
  isApprovalKind,
  isApprovalStatus,
  isApprovalView,
  isInquiryQuestion,
  isInquiryQuestions,
  isValidInquiryAnswers,
} from './approval-protocol.ts';

export const REMOTE_PROTOCOL_VERSION = 1;
export const HUB_API_PREFIX = '/v1';
export const MAX_SYNC_EVENTS_PER_BATCH = 200;
export const MAX_COMMANDS_PER_POLL = 10;
export const NODE_OFFLINE_AFTER_MS = 60_000;
// An online-only action must not unexpectedly run a day later.
export const COMMAND_TTL_MS = 30 * 1_000;
export const REGISTRATION_TTL_MS = 15 * 60 * 1_000;
export const MAX_MESSAGE_TEXT = 6_000;
export const MAX_TICKET_TITLE = 160;
export const MAX_TICKET_DESCRIPTION = 20_000;
export const MAX_TICKET_COMMENT = 2_000;
export const MAX_TICKET_EVENTS = 500;
export const MAX_DOCS_PER_ROOM = 1000;
// v0.5.2 ticket due times: safe integer UTC epoch milliseconds in the closed
// range 2000-01-01T00:00:00Z .. 2100-01-01T00:00:00Z (inclusive).
export const MIN_TICKET_DUE_AT = 946684800000;
export const MAX_TICKET_DUE_AT = 4102444800000;

export const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export type RuntimeStatus = 'idle' | 'busy' | 'waiting' | 'unknown';
export type RoomNotify = 'mentions' | 'all';
export type TicketStatus = 'open' | 'doing' | 'blocked' | 'done' | 'cancelled';
export type TicketPriority = 'low' | 'normal' | 'high' | 'urgent';
export type TicketEventKind = 'created' | 'assigned' | 'unassigned' | 'status' | 'priority' | 'comment' | 'edited' | 'due';
export type DocFormat = 'markdown' | 'text';
export type CommandStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'rejected' | 'expired';

export type AuthorView = {
  kind: 'agent' | 'user' | 'system';
  handle: string;
};

export type DocRefView = {
  id: string;
  title: string;
  rev: number;
  bytes: number;
};

export type MessageView = {
  id: string;
  ts: number;
  author: AuthorView;
  text: string;
  mentions: string[];
  docRefs?: DocRefView[];
  topic?: string;
  approvalId?: string;
  // A room notice (system message the user must see, e.g. a queued wake).
  // Optional for compatibility with older nodes that never send it.
  notice?: boolean;
};

export type MessagePreview = {
  id: string;
  ts: number;
  author: AuthorView;
  text: string;
  mentions: string[];
  notice?: boolean;
};

export type MemberView = {
  handle: string;
  joinedAt: number;
  runtime: RuntimeStatus;
  runtimeAt: number;
};

// A read-only, desensitized wake-quota summary for one shared room. It carries
// only counts, times and state enums: no room names, session ids, messages,
// project paths or guidance text naming a member.
export type RoomQuotaLevel = 'ok' | 'warn' | 'full' | 'host-limit';
// Sanitized queue-reason enum: never free text, room names, session ids or
// arbitrary pending-row reasons. Optional for compatibility with older nodes.
export type RoomQuotaQueueReason = 'host-limit' | 'room-budget' | 'pool-budget' | 'recipient-limit' | 'send-failed';

export type RoomQuotaPool = {
  used: number;
  limit: number;
};

export type RoomQuotaSummary = {
  asOf: number;
  warnPercent: number;
  level: RoomQuotaLevel;
  overallLevel: RoomQuotaLevel;
  hostPrompt: {
    used: number;
    limit: number;
    windowMs: number;
    nextAt: number | null;
    resetAt: number | null;
    limited: boolean;
  };
  pools: {
    agent: RoomQuotaPool;
    human: RoomQuotaPool;
    force: RoomQuotaPool;
    total: RoomQuotaPool;
  };
  room: {
    agent: RoomQuotaPool;
    queued: {
      mentions: number;
      nextAt: number | null;
      hostLimited: boolean;
      reason?: RoomQuotaQueueReason | null;
    };
  };
  queued: {
    mentions: number;
    nextAt: number | null;
    hostLimited: boolean;
    reason?: RoomQuotaQueueReason | null;
  };
};

// A read-only leader work-status summary (#25 状态行 semantics). Only the
// parsed kind, a bounded/sanitized label, bounded/sanitized supplement/progress/
// next snippets and the source timestamp cross the wire; session ids, paths,
// URLs and credentials never do.
export type LeaderStatusKind = 'done' | 'waiting' | 'needs-decision' | 'blocked' | 'failed' | 'other' | 'unknown';

export type LeaderStatusView = {
  handle: string;
  state: 'reported' | 'unknown';
  kind: LeaderStatusKind;
  label: string;
  at: number | null;
  supplement?: string;
  progress?: string;
  next?: string;
};

export type RoomSnapshot = {
  roomId: string;
  name: string;
  createdAt: number;
  notify: RoomNotify;
  owner?: string;
  leadHandle?: string;
  members: MemberView[];
  messageCount: number;
  docCount: number;
  ticketCount: number;
  approvalCount?: number;
  pendingApprovals?: number;
  lastMessage: MessagePreview | null;
  updatedAt: number;
  // Optional for compatibility with older nodes and Hubs: newer nodes attach
  // the sanitized quota summary; the leader status is only attached when the
  // node opted in to sharing runtime/status data.
  quota?: RoomQuotaSummary;
  leaderStatus?: LeaderStatusView;
};

export type RoomView = RoomSnapshot & { nodeId: string; syncEnabled?: boolean };

export type DocView = {
  id: string;
  title: string;
  format: DocFormat;
  summary: string;
  rev: number;
  bytes: number;
  updatedAt: number;
  author: AuthorView;
  updatedBy: AuthorView;
  // v0.5.2, optional for compatibility with older nodes/Hubs. Old docs read as null.
  ticketId?: string | null;
  archivedAt?: number | null;
  ticketNum?: number | null;
};

export type DocSnapshot = DocView & { content: string };

export type DocCounts = {
  active: number;
  archived: number;
  total: number;
};

export type TicketEventView = {
  ts: number;
  kind: TicketEventKind;
  by: AuthorView;
  text: string;
};

export type TicketView = {
  id: string;
  num: number;
  title: string;
  description: string;
  status: TicketStatus;
  priority: TicketPriority;
  assignee: { handle: string } | null;
  createdBy: AuthorView;
  createdAt: number;
  updatedAt: number;
  dueAt?: number | null;
  events: TicketEventView[];
};

export type SessionRuntimeView = {
  handle: string;
  status: RuntimeStatus;
  at: number;
};

export type SyncEvent =
  | { type: 'room.upsert'; room: RoomSnapshot }
  | { type: 'room.pause'; roomId: string }
  | { type: 'room.delete'; roomId: string }
  | { type: 'message.append'; roomId: string; message: MessageView }
  | { type: 'doc.upsert'; roomId: string; doc: DocSnapshot }
  | { type: 'doc.delete'; roomId: string; docId: string }
  | { type: 'ticket.upsert'; roomId: string; ticket: TicketView }
  | { type: 'ticket.delete'; roomId: string; ticketId: string }
  | { type: 'approval.upsert'; roomId: string; approval: ApprovalView }
  | { type: 'runtime.update'; roomId: string; members: SessionRuntimeView[] };

export type SyncEventEnvelope = {
  eventId: string;
  seq: number;
  event: SyncEvent;
};

export type NodeStatus = 'online' | 'offline';

export type NodeView = {
  id: string;
  name: string;
  version: string;
  status: NodeStatus;
  createdAt: number;
  lastSeenAt: number;
  lastSeq: number;
  roomCount: number;
};

export type MessagePostPayload = {
  text: string;
  mentions?: string[];
  docs?: string[];
};

export type TicketCreatePayload = {
  title: string;
  description?: string;
  priority?: TicketPriority;
  assignee?: string | null;
  dueAt?: number | null;
};

export type TicketUpdatePayload = {
  ticketId: string;
  status?: TicketStatus;
  priority?: TicketPriority;
  assignee?: string | null;
  comment?: string;
  dueAt?: number | null;
  expectedUpdatedAt?: number;
};

export type CommandInput =
  | { type: 'message.post'; payload: MessagePostPayload }
  | { type: 'ticket.create'; payload: TicketCreatePayload }
  | { type: 'ticket.update'; payload: TicketUpdatePayload }
  | { type: 'approval.decide'; payload: ApprovalDecidePayload };

export type CommandView = CommandInput & {
  id: string;
  nodeId: string;
  roomId: string;
  status: CommandStatus;
  createdAt: number;
  expiresAt: number;
  deliveredAt?: number;
  completedAt?: number;
  result?: unknown;
  error?: string;
  idempotencyKey?: string;
};

export type NodeRegisterRequest = {
  token: string;
  name: string;
  version: string;
};

export type NodeRegisterResponse = {
  nodeId: string;
  nodeSecret: string;
  protocolVersion: number;
};

export type SyncBatchRequest = {
  batchId: string;
  events: SyncEventEnvelope[];
};

export type SyncBatchResponse = {
  accepted: number;
  duplicates: number;
  lastSeq: number;
};

export type CommandPollResponse = {
  commands: CommandView[];
};

export type CommandAckRequest = {
  status: 'running';
};

export type CommandResultRequest = {
  status: 'succeeded' | 'failed' | 'rejected';
  result?: unknown;
  error?: string;
};

export type RegistrationTokenResponse = {
  token: string;
  expiresAt: number;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isHandle(value: unknown): value is string {
  return typeof value === 'string' && HANDLE_RE.test(value);
}

export function isRuntimeStatus(value: unknown): value is RuntimeStatus {
  return value === 'idle' || value === 'busy' || value === 'waiting' || value === 'unknown';
}

export function isRoomNotify(value: unknown): value is RoomNotify {
  return value === 'mentions' || value === 'all';
}

export function isTicketStatus(value: unknown): value is TicketStatus {
  return value === 'open' || value === 'doing' || value === 'blocked' || value === 'done' || value === 'cancelled';
}

export function isTicketPriority(value: unknown): value is TicketPriority {
  return value === 'low' || value === 'normal' || value === 'high' || value === 'urgent';
}

export function isDocFormat(value: unknown): value is DocFormat {
  return value === 'markdown' || value === 'text';
}

export function isTicketDueAt(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= MIN_TICKET_DUE_AT
    && value <= MAX_TICKET_DUE_AT;
}

function isOptionalNullableTicketDueAt(value: unknown): boolean {
  return value === undefined || value === null || isTicketDueAt(value);
}

function isStringArray(value: unknown, maxItem = 200): value is string[] {
  return Array.isArray(value)
    && value.length <= 50
    && value.every((item) => typeof item === 'string' && item.length <= maxItem);
}

function optionalStringArray(value: unknown): value is string[] | undefined {
  return value === undefined || isStringArray(value);
}

function isCommandBase(value: Record<string, unknown>): boolean {
  return isHandle(value.handle) || value.handle === 'user';
}

function isMessagePostPayload(value: unknown): value is MessagePostPayload {
  if (!isRecord(value)) return false;
  if (typeof value.text !== 'string' || !value.text.trim() || value.text.length > MAX_MESSAGE_TEXT) return false;
  if (!optionalStringArray(value.mentions)) return false;
  if (!optionalStringArray(value.docs)) return false;
  return true;
}

function isTicketCreatePayload(value: unknown): value is TicketCreatePayload {
  if (!isRecord(value)) return false;
  if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > MAX_TICKET_TITLE) return false;
  if (value.description !== undefined && (typeof value.description !== 'string' || value.description.length > MAX_TICKET_DESCRIPTION)) return false;
  if (value.priority !== undefined && !isTicketPriority(value.priority)) return false;
  if (value.assignee !== undefined && value.assignee !== null && (typeof value.assignee !== 'string' || !value.assignee)) return false;
  if (!isOptionalNullableTicketDueAt(value.dueAt)) return false;
  return true;
}

function isTicketUpdatePayload(value: unknown): value is TicketUpdatePayload {
  if (!isRecord(value)) return false;
  if (typeof value.ticketId !== 'string' || !value.ticketId) return false;
  if (value.status !== undefined && !isTicketStatus(value.status)) return false;
  if (value.priority !== undefined && !isTicketPriority(value.priority)) return false;
  if (value.assignee !== undefined && value.assignee !== null && (typeof value.assignee !== 'string' || !value.assignee)) return false;
  if (value.comment !== undefined && (typeof value.comment !== 'string' || value.comment.length > MAX_TICKET_COMMENT)) return false;
  if (!isOptionalNullableTicketDueAt(value.dueAt)) return false;
  if (value.expectedUpdatedAt !== undefined && (typeof value.expectedUpdatedAt !== 'number' || !Number.isFinite(value.expectedUpdatedAt))) return false;
  return value.status !== undefined
    || value.priority !== undefined
    || value.assignee !== undefined
    || value.comment !== undefined
    || value.dueAt !== undefined;
}

export function isCommandInput(value: unknown): value is CommandInput {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  if (value.type === 'message.post') return isMessagePostPayload(value.payload);
  if (value.type === 'ticket.create') return isTicketCreatePayload(value.payload);
  if (value.type === 'ticket.update') return isTicketUpdatePayload(value.payload);
  if (value.type === 'approval.decide') return isApprovalDecidePayload(value.payload);
  return false;
}

// `handle` on a message author is informational; the Hub never uses it to wake
// anyone. The local executor resolves it inside its own room.
export function isAuthorView(value: unknown): value is AuthorView {
  if (!isRecord(value)) return false;
  if (value.kind !== 'agent' && value.kind !== 'user' && value.kind !== 'system') return false;
  return typeof value.handle === 'string' && value.handle.length > 0 && value.handle.length <= 32;
}

export function isQuotaLevel(value: unknown): value is RoomQuotaLevel {
  return value === 'ok' || value === 'warn' || value === 'full' || value === 'host-limit';
}

export function isRoomQuotaQueueReason(value: unknown): value is RoomQuotaQueueReason {
  return value === 'host-limit' || value === 'room-budget' || value === 'pool-budget'
    || value === 'recipient-limit' || value === 'send-failed';
}

function isOptionalQueueReason(value: unknown): boolean {
  return value === undefined || value === null || isRoomQuotaQueueReason(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNullableFinite(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function isQuotaPool(value: unknown): value is RoomQuotaPool {
  return isRecord(value)
    && isFiniteNonNegative(value.used)
    && isFiniteNonNegative(value.limit)
    && Object.keys(value).every((key) => key === 'used' || key === 'limit');
}

export function isRoomQuotaSummary(value: unknown): value is RoomQuotaSummary {
  if (!isRecord(value)) return false;
  if (!isFiniteNonNegative(value.asOf) || !isFiniteNonNegative(value.warnPercent)) return false;
  if (!isQuotaLevel(value.level) || !isQuotaLevel(value.overallLevel)) return false;
  const host = value.hostPrompt;
  if (!isRecord(host)
    || !isFiniteNonNegative(host.used) || !isFiniteNonNegative(host.limit)
    || !isFiniteNonNegative(host.windowMs)
    || !isNullableFinite(host.nextAt) || !isNullableFinite(host.resetAt)
    || typeof host.limited !== 'boolean') return false;
  const pools = value.pools;
  if (!isRecord(pools)
    || !isQuotaPool(pools.agent) || !isQuotaPool(pools.human)
    || !isQuotaPool(pools.force) || !isQuotaPool(pools.total)) return false;
  const room = value.room;
  if (!isRecord(room) || !isQuotaPool(room.agent) || !isRecord(room.queued)
    || !isFiniteNonNegative(room.queued.mentions)
    || !isNullableFinite(room.queued.nextAt)
    || typeof room.queued.hostLimited !== 'boolean'
    || !isOptionalQueueReason(room.queued.reason)) return false;
  const queued = value.queued;
  if (!isRecord(queued)
    || !isFiniteNonNegative(queued.mentions)
    || !isNullableFinite(queued.nextAt)
    || typeof queued.hostLimited !== 'boolean'
    || !isOptionalQueueReason(queued.reason)) return false;
  // Reject extra keys so a leaked field (room name, session id, guidance
  // text) can never be smuggled through a valid-looking summary.
  const allowedTop = new Set(['asOf', 'warnPercent', 'level', 'overallLevel', 'hostPrompt', 'pools', 'room', 'queued']);
  if (!Object.keys(value).every((key) => allowedTop.has(key))) return false;
  const allowedHost = new Set(['used', 'limit', 'windowMs', 'nextAt', 'resetAt', 'limited']);
  if (!Object.keys(host).every((key) => allowedHost.has(key))) return false;
  const allowedQueued = new Set(['mentions', 'nextAt', 'hostLimited', 'reason']);
  if (!Object.keys(queued).every((key) => allowedQueued.has(key))) return false;
  if (!Object.keys(room.queued).every((key) => allowedQueued.has(key))) return false;
  if (!Object.keys(pools).every((key) => key === 'agent' || key === 'human' || key === 'force' || key === 'total')) return false;
  if (!Object.keys(room).every((key) => key === 'agent' || key === 'queued')) return false;
  return true;
}

export function isLeaderStatusKind(value: unknown): value is LeaderStatusKind {
  return value === 'done' || value === 'waiting' || value === 'needs-decision'
    || value === 'blocked' || value === 'failed' || value === 'other' || value === 'unknown';
}

export function isLeaderStatusView(value: unknown): value is LeaderStatusView {
  if (!isRecord(value)) return false;
  if (!isHandle(value.handle)) return false;
  if (value.state !== 'reported' && value.state !== 'unknown') return false;
  if (!isLeaderStatusKind(value.kind)) return false;
  if (typeof value.label !== 'string' || value.label.length > 40) return false;
  if (!isNullableFinite(value.at)) return false;
  for (const key of ['supplement', 'progress', 'next'] as const) {
    const field = value[key];
    if (field === undefined) continue;
    if (typeof field !== 'string' || field.length > LEADER_STATUS_TEXT_MAX) return false;
    if (/[\u0000-\u001f\u007f]/.test(field)) return false;
  }
  if (value.state === 'unknown' && (value.kind !== 'unknown' || value.label !== '' || value.at !== null
    || value.supplement !== undefined || value.progress !== undefined || value.next !== undefined)) return false;
  if (value.state === 'reported' && (value.kind === 'unknown' || !value.label.trim())) return false;
  return Object.keys(value).every((key) => key === 'handle' || key === 'state' || key === 'kind'
    || key === 'label' || key === 'at' || key === 'supplement' || key === 'progress' || key === 'next');
}

export function isMessageView(value: unknown): value is MessageView {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string' || !value.id) return false;
  if (typeof value.ts !== 'number' || !Number.isFinite(value.ts)) return false;
  if (!isAuthorView(value.author)) return false;
  if (typeof value.text !== 'string') return false;
  if (!isStringArray(value.mentions)) return false;
  if (value.docRefs !== undefined) {
    if (!Array.isArray(value.docRefs) || value.docRefs.length > 8) return false;
    for (const ref of value.docRefs) {
      if (!isRecord(ref)
        || typeof ref.id !== 'string'
        || typeof ref.title !== 'string'
        || typeof ref.rev !== 'number'
        || typeof ref.bytes !== 'number') return false;
    }
  }
  if (value.topic !== undefined && (typeof value.topic !== 'string' || value.topic.length > 40)) return false;
  if (value.approvalId !== undefined && (typeof value.approvalId !== 'string' || value.approvalId.length > 64)) return false;
  if (value.notice !== undefined && typeof value.notice !== 'boolean') return false;
  return true;
}
