// Wire types for room approvals / inquiries across the local node and the Hub.
//
// The node owns the approval entity. The Hub keeps a read copy and only routes
// a decision command; it never decides on its own. Keep this file additive so a
// 0.2.3 node can ignore the new event and command types.

export const APPROVAL_ID_RE = /^a_[a-f0-9]{12}$/;
export const MAX_APPROVAL_TITLE = 200;
export const MAX_APPROVAL_BODY = 4_000;
export const MAX_APPROVAL_MESSAGE = 2_000;
export const MAX_APPROVAL_OPTIONS = 6;
export const MAX_APPROVAL_OPTION_VALUE = 80;
export const MAX_APPROVAL_OPTION_LABEL = 120;
export const MAX_APPROVAL_EVENTS = 200;

export type ApprovalKind = 'approval' | 'inquiry';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'answered' | 'expired' | 'cancelled';
export type ApprovalSource = 'panel' | 'hub';
export type ApprovalEventKind = 'created' | 'decided' | 'expired' | 'cancelled';

export type ApprovalOption = {
  value: string;
  label: string;
};

export type ApprovalRequestedBy = {
  sessionId?: string;
  handle: string;
};

export type ApprovalAssignee = {
  sessionId: null;
  handle: string;
};

export type ApprovalDecision = {
  by: { kind: 'user' | 'remote-admin'; handle: 'you' };
  at: number;
  value: string;
  message?: string;
  source: ApprovalSource;
  ip?: string;
  commandId?: string;
  decisionId: string;
};

export type ApprovalEvent = {
  ts: number;
  kind: ApprovalEventKind;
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
  options: ApprovalOption[];
  requestedBy: ApprovalRequestedBy;
  assignee: ApprovalAssignee;
  decision?: ApprovalDecision;
  expiresAt: number;
  version: number;
  events: ApprovalEvent[];
  createdAt: number;
  updatedAt: number;
};

/** node -> Hub: the complete entity, or a newer version of it. */
export type ApprovalUpsertEvent = {
  type: 'approval.upsert';
  roomId: string;
  approval: ApprovalView;
};

/** Hub -> node: a human decision, routed as a normal short-lived command. */
export type ApprovalDecidePayload = {
  approvalId: string;
  value: string;
  message?: string;
  decisionId: string;
  expectedVersion?: number;
  /** The Hub request source, recorded by the node when it accepts the command. */
  sourceIp?: string;
};

export type ApprovalDecideCommand = {
  type: 'approval.decide';
  payload: ApprovalDecidePayload;
};

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isBoundedString = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' && value.length >= min && value.length <= max;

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

function isApprovalEventKind(value: unknown): value is ApprovalEventKind {
  return value === 'created' || value === 'decided' || value === 'expired' || value === 'cancelled';
}

function isApprovalOption(value: unknown): value is ApprovalOption {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const option = value as Record<string, unknown>;
  return isBoundedString(option.value, 1, MAX_APPROVAL_OPTION_VALUE)
    && isBoundedString(option.label, 1, MAX_APPROVAL_OPTION_LABEL);
}

function isApprovalDecision(value: unknown): value is ApprovalDecision {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const decision = value as Record<string, unknown>;
  const by = decision.by;
  if (!by || typeof by !== 'object' || Array.isArray(by)) return false;
  const author = by as Record<string, unknown>;
  if (author.kind !== 'user' && author.kind !== 'remote-admin') return false;
  if (author.handle !== 'you') return false;
  if (!isFiniteNumber(decision.at)) return false;
  if (!isBoundedString(decision.value, 1, MAX_APPROVAL_MESSAGE)) return false;
  if (decision.message !== undefined && !isBoundedString(decision.message, 0, MAX_APPROVAL_MESSAGE)) return false;
  if (decision.source !== 'panel' && decision.source !== 'hub') return false;
  if (decision.ip !== undefined && !isBoundedString(decision.ip, 1, 120)) return false;
  if (decision.commandId !== undefined && !isBoundedString(decision.commandId, 1, 80)) return false;
  if (!isBoundedString(decision.decisionId, 1, 120)) return false;
  return true;
}

function isApprovalEvent(value: unknown): value is ApprovalEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  if (!isFiniteNumber(event.ts) || !isApprovalEventKind(event.kind)) return false;
  if (!isBoundedString(event.by, 1, 80)) return false;
  if (event.text !== undefined && !isBoundedString(event.text, 0, MAX_APPROVAL_MESSAGE)) return false;
  return true;
}

/**
 * Validate the complete entity. This is deliberately stricter than a generic
 * JSON check: the Hub renders title/body and derives a decision command from
 * these fields, so malformed data must never enter the mirror.
 */
export function isApprovalView(value: unknown): value is ApprovalView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const approval = value as Record<string, unknown>;
  if (typeof approval.id !== 'string' || !APPROVAL_ID_RE.test(approval.id)) return false;
  if (!isBoundedString(approval.roomId, 1, 64)) return false;
  if (!isApprovalKind(approval.kind) || !isApprovalStatus(approval.status)) return false;
  if (!isBoundedString(approval.title, 1, MAX_APPROVAL_TITLE)) return false;
  if (typeof approval.body !== 'string' || approval.body.length > MAX_APPROVAL_BODY) return false;
  if (!Array.isArray(approval.options) || approval.options.length > MAX_APPROVAL_OPTIONS) return false;
  if (!approval.options.every(isApprovalOption)) return false;
  const optionValues = approval.options.map((option) => option.value);
  if (new Set(optionValues).size !== optionValues.length) return false;

  const requestedBy = approval.requestedBy;
  if (!requestedBy || typeof requestedBy !== 'object' || Array.isArray(requestedBy)) return false;
  const requester = requestedBy as Record<string, unknown>;
  if (!isBoundedString(requester.handle, 1, 32)) return false;
  if (requester.sessionId !== undefined && !isBoundedString(requester.sessionId, 1, 120)) return false;

  const assignee = approval.assignee;
  if (!assignee || typeof assignee !== 'object' || Array.isArray(assignee)) return false;
  const target = assignee as Record<string, unknown>;
  if (target.sessionId !== null) return false;
  if (!isBoundedString(target.handle, 1, 32)) return false;

  if (!isFiniteNumber(approval.expiresAt) || !isFiniteNumber(approval.createdAt) || !isFiniteNumber(approval.updatedAt)) return false;
  if (!isFiniteNumber(approval.version) || approval.version < 1 || !Number.isInteger(approval.version)) return false;
  if (!Array.isArray(approval.events) || approval.events.length > MAX_APPROVAL_EVENTS) return false;
  if (!approval.events.every(isApprovalEvent)) return false;
  if (approval.decision !== undefined && approval.decision !== null && !isApprovalDecision(approval.decision)) return false;
  if (['approved', 'denied', 'answered'].includes(approval.status) && !approval.decision) return false;
  return true;
}

export function isApprovalDecidePayload(value: unknown): value is ApprovalDecidePayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const payload = value as Record<string, unknown>;
  if (typeof payload.approvalId !== 'string' || !APPROVAL_ID_RE.test(payload.approvalId)) return false;
  if (!isBoundedString(payload.value, 1, MAX_APPROVAL_MESSAGE)) return false;
  if (payload.message !== undefined && !isBoundedString(payload.message, 0, MAX_APPROVAL_MESSAGE)) return false;
  if (!isBoundedString(payload.decisionId, 1, 120)) return false;
  if (payload.expectedVersion !== undefined && (!isFiniteNumber(payload.expectedVersion) || !Number.isInteger(payload.expectedVersion))) return false;
  if (payload.sourceIp !== undefined && !isBoundedString(payload.sourceIp, 1, 120)) return false;
  return true;
}
