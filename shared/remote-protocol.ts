// Shared wire types for the Agent Rooms multi-node Hub.
//
// The Hub never sees an OpenCode session id: nodes identify members by handle
// and keep the session mapping local. The same rule applies to authors and
// ticket assignees, so a leaked Hub snapshot cannot be used to address a local
// session directly.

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
export const MAX_DOCS_PER_ROOM = 100;

export const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export type RuntimeStatus = 'idle' | 'busy' | 'waiting' | 'unknown';
export type RoomNotify = 'mentions' | 'all';
export type TicketStatus = 'open' | 'doing' | 'blocked' | 'done' | 'cancelled';
export type TicketPriority = 'low' | 'normal' | 'high' | 'urgent';
export type TicketEventKind = 'created' | 'assigned' | 'unassigned' | 'status' | 'priority' | 'comment' | 'edited';
export type DocFormat = 'markdown' | 'text';
export type CommandStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'rejected' | 'expired';
export type ApprovalKind = 'approval' | 'inquiry';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'answered' | 'expired' | 'cancelled';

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
};

export type MessagePreview = {
  id: string;
  ts: number;
  author: AuthorView;
  text: string;
  mentions: string[];
};

export type MemberView = {
  handle: string;
  joinedAt: number;
  runtime: RuntimeStatus;
  runtimeAt: number;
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
};

export type DocSnapshot = DocView & { content: string };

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
  events: TicketEventView[];
};

export type ApprovalOptionView = {
  value: string;
  label: string;
};

export type ApprovalDecisionView = {
  by: { kind: 'user' | 'remote-admin'; handle: 'you' };
  at: number;
  value: string;
  message?: string;
  source: 'panel' | 'hub';
  ip?: string;
  commandId?: string;
  decisionId: string;
};

export type ApprovalEventView = {
  ts: number;
  kind: 'created' | 'decided' | 'expired' | 'cancelled';
  by: string;
  text?: string;
};

export type ApprovalView = {
  id: string;
  roomId: string;
  kind: ApprovalKind;
  status: ApprovalStatus;
  title: string;
  body: string;
  options: ApprovalOptionView[];
  requestedBy: { handle: string };
  assignee: { handle: string };
  decision?: ApprovalDecisionView;
  expiresAt: number;
  version: number;
  events: ApprovalEventView[];
  createdAt: number;
  updatedAt: number;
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
};

export type TicketUpdatePayload = {
  ticketId: string;
  status?: TicketStatus;
  priority?: TicketPriority;
  assignee?: string | null;
  comment?: string;
  expectedUpdatedAt?: number;
};

export type ApprovalDecidePayload = {
  approvalId: string;
  value: string;
  message?: string;
  decisionId: string;
  expectedVersion?: number;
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

export function isApprovalKind(value: unknown): value is ApprovalKind {
  return value === 'approval' || value === 'inquiry';
}

export function isApprovalStatus(value: unknown): value is ApprovalStatus {
  return value === 'pending'
    || value === 'approved'
    || value === 'denied'
    || value === 'answered'
    || value === 'expired'
    || value === 'cancelled';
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
  return true;
}

function isTicketUpdatePayload(value: unknown): value is TicketUpdatePayload {
  if (!isRecord(value)) return false;
  if (typeof value.ticketId !== 'string' || !value.ticketId) return false;
  if (value.status !== undefined && !isTicketStatus(value.status)) return false;
  if (value.priority !== undefined && !isTicketPriority(value.priority)) return false;
  if (value.assignee !== undefined && value.assignee !== null && (typeof value.assignee !== 'string' || !value.assignee)) return false;
  if (value.comment !== undefined && (typeof value.comment !== 'string' || value.comment.length > MAX_TICKET_COMMENT)) return false;
  if (value.expectedUpdatedAt !== undefined && (typeof value.expectedUpdatedAt !== 'number' || !Number.isFinite(value.expectedUpdatedAt))) return false;
  return value.status !== undefined
    || value.priority !== undefined
    || value.assignee !== undefined
    || value.comment !== undefined;
}

function isApprovalDecisionView(value: unknown): value is ApprovalDecisionView {
  if (!isRecord(value)) return false;
  if (!isRecord(value.by) || (value.by.kind !== 'user' && value.by.kind !== 'remote-admin')) return false;
  if (value.by.handle !== 'you') return false;
  if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return false;
  if (typeof value.value !== 'string' || !value.value || value.value.length > 500) return false;
  if (value.message !== undefined && (typeof value.message !== 'string' || value.message.length > 2000)) return false;
  if (value.source !== 'panel' && value.source !== 'hub') return false;
  if (value.ip !== undefined && (typeof value.ip !== 'string' || value.ip.length > 80)) return false;
  if (value.commandId !== undefined && (typeof value.commandId !== 'string' || value.commandId.length > 120)) return false;
  return typeof value.decisionId === 'string' && value.decisionId.length > 0 && value.decisionId.length <= 120;
}

export function isApprovalView(value: unknown): value is ApprovalView {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string' || !value.id) return false;
  if (typeof value.roomId !== 'string' || !value.roomId) return false;
  if (!isApprovalKind(value.kind) || !isApprovalStatus(value.status)) return false;
  if (typeof value.title !== 'string' || !value.title || value.title.length > 200) return false;
  if (typeof value.body !== 'string' || value.body.length > 4000) return false;
  if (!Array.isArray(value.options) || value.options.length > 6) return false;
  for (const option of value.options) {
    if (!isRecord(option) || typeof option.value !== 'string' || typeof option.label !== 'string') return false;
  }
  if (!isRecord(value.requestedBy) || typeof value.requestedBy.handle !== 'string') return false;
  if (!isRecord(value.assignee) || typeof value.assignee.handle !== 'string') return false;
  if (value.decision !== undefined && !isApprovalDecisionView(value.decision)) return false;
  if (typeof value.expiresAt !== 'number' || typeof value.version !== 'number') return false;
  if (!Array.isArray(value.events) || value.events.length > 200) return false;
  for (const event of value.events) {
    if (!isRecord(event) || typeof event.ts !== 'number' || typeof event.kind !== 'string' || typeof event.by !== 'string') return false;
  }
  return typeof value.createdAt === 'number' && typeof value.updatedAt === 'number';
}

function isApprovalDecidePayload(value: unknown): value is ApprovalDecidePayload {
  if (!isRecord(value)) return false;
  if (typeof value.approvalId !== 'string' || !value.approvalId) return false;
  if (typeof value.value !== 'string' || !value.value.trim() || value.value.length > 500) return false;
  if (value.message !== undefined && (typeof value.message !== 'string' || value.message.length > 2000)) return false;
  if (typeof value.decisionId !== 'string' || !value.decisionId.trim() || value.decisionId.length > 120) return false;
  if (value.expectedVersion !== undefined && (typeof value.expectedVersion !== 'number' || !Number.isFinite(value.expectedVersion))) return false;
  return true;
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
  return true;
}
