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

// An inquiry group asks several questions in one request and takes one atomic
// submission. This is additive: a node or Hub that does not know the kind must
// reject it, never fold the questions into one body or split them into N
// single approvals.
export const INQUIRY_GROUP_KIND = 'inquiry-group' as const;
export {
  HUB_CAPABILITY_INQUIRY_GROUP,
  HUB_CAPABILITY_TICKET_DUE,
  HUB_CAPABILITIES,
  hubHealthSupportsInquiryGroup,
  hubHealthSupportsTicketDue,
} from './hub-capability.js';
export const MAX_INQUIRY_QUESTIONS = 12;
export const MAX_INQUIRY_QUESTION_ID = 64;
export const INQUIRY_QUESTION_ID_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
export const MAX_INQUIRY_QUESTION_PROMPT = 400;
export const MAX_INQUIRY_QUESTION_OPTIONS = MAX_APPROVAL_OPTIONS;
export const MAX_INQUIRY_ANSWER_TEXT = 500;
export const MAX_INQUIRY_ANSWER_MESSAGE = 2_000;
export const INQUIRY_QUESTION_KINDS = ['choice', 'text', 'boolean'] as const;
export const INQUIRY_ANSWER_STATES = ['value', 'na', 'skipped'] as const;

export type InquiryQuestionKind = (typeof INQUIRY_QUESTION_KINDS)[number];
export type InquiryAnswerState = (typeof INQUIRY_ANSWER_STATES)[number];

export type InquiryQuestionOption = {
  value: string;
  label: string;
};

export type InquiryQuestion = {
  id: string;
  prompt: string;
  kind: InquiryQuestionKind;
  required: boolean;
  allowNA: boolean;
  options: InquiryQuestionOption[];
};

export type InquiryAnswer = {
  questionId: string;
  state: InquiryAnswerState;
  value?: string | boolean;
};

/** A question field error, always pointing at one question id. */
export type InquiryFieldError = {
  questionId: string;
  code: string;
  message: string;
};

export type ApprovalKind = 'approval' | 'inquiry' | typeof INQUIRY_GROUP_KIND;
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
  /** Inquiry groups only: the full answer set accepted in one submission. */
  answers?: InquiryAnswer[];
  message?: string;
  source: ApprovalSource;
  ip?: string;
  commandId?: string;
  decisionId: string;
  /** The version the decider loaded; groups require it and replays must match. */
  expectedVersion?: number;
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
  /** Inquiry groups only: the questions. Absent on legacy approval/inquiry. */
  questions?: InquiryQuestion[];
  /** Inquiry groups only: present once answered. */
  answers?: InquiryAnswer[];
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
  /** Legacy single-value answer. Empty for an inquiry group; it sends answers. */
  value: string;
  /** Inquiry groups only: the complete answer set. */
  answers?: InquiryAnswer[];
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
  return value === 'approval' || value === 'inquiry' || value === INQUIRY_GROUP_KIND;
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

const hasOnlyKeys = (value: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key));

function isInquiryQuestionOption(value: unknown): value is InquiryQuestionOption {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const option = value as Record<string, unknown>;
  if (!hasOnlyKeys(option, ['value', 'label'])) return false;
  if (!isBoundedString(option.value, 1, MAX_APPROVAL_OPTION_VALUE) || option.value !== option.value.trim()) return false;
  if (!isBoundedString(option.label, 1, MAX_APPROVAL_OPTION_LABEL) || option.label !== option.label.trim()) return false;
  return true;
}

export function isInquiryQuestion(value: unknown): value is InquiryQuestion {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const question = value as Record<string, unknown>;
  if (!hasOnlyKeys(question, ['id', 'prompt', 'kind', 'required', 'allowNA', 'options'])) return false;
  if (typeof question.id !== 'string' || !INQUIRY_QUESTION_ID_RE.test(question.id)) return false;
  if (!isBoundedString(question.prompt, 1, MAX_INQUIRY_QUESTION_PROMPT)) return false;
  if (!question.prompt.trim()) return false;
  if (!INQUIRY_QUESTION_KINDS.includes(question.kind as InquiryQuestionKind)) return false;
  if (typeof question.required !== 'boolean' || typeof question.allowNA !== 'boolean') return false;
  if (!Array.isArray(question.options) || question.options.length > MAX_INQUIRY_QUESTION_OPTIONS) return false;
  if (!question.options.every(isInquiryQuestionOption)) return false;
  const optionValues = question.options.map((option) => (option as InquiryQuestionOption).value);
  if (new Set(optionValues).size !== optionValues.length) return false;
  if (question.kind === 'choice') return question.options.length >= 1;
  return question.options.length === 0;
}

export function isInquiryQuestions(value: unknown): value is InquiryQuestion[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_INQUIRY_QUESTIONS) return false;
  if (!value.every(isInquiryQuestion)) return false;
  const ids = value.map((question) => question.id);
  return new Set(ids).size === ids.length;
}

function isInquiryAnswerShape(value: unknown): value is InquiryAnswer {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const answer = value as Record<string, unknown>;
  if (!hasOnlyKeys(answer, ['questionId', 'state', 'value'])) return false;
  if (typeof answer.questionId !== 'string' || !INQUIRY_QUESTION_ID_RE.test(answer.questionId)) return false;
  if (!INQUIRY_ANSWER_STATES.includes(answer.state as InquiryAnswerState)) return false;
  if (answer.value !== undefined) {
    if (answer.state !== 'value') return false;
    if (typeof answer.value !== 'string' && typeof answer.value !== 'boolean') return false;
  }
  return true;
}

/**
 * Validate a submitted answer set against the questions. Returns every field
 * error with its questionId so callers can reject the whole submission and
 * point at the offending question. A group is all-or-nothing: every required
 * question needs an answer; an optional question may be omitted and is
 * normalized to state "skipped" by normalizeInquiryAnswers().
 */
export function collectInquiryAnswerErrors(questions: InquiryQuestion[], answers: unknown): InquiryFieldError[] {
  const errors: InquiryFieldError[] = [];
  if (!Array.isArray(answers)) {
    return [{ questionId: '', code: 'invalid_type', message: 'answers must be an array.' }];
  }
  const byId = new Map(questions.map((question) => [question.id, question]));
  const seen = new Set<string>();
  const answered = new Set<string>();
  for (const entry of answers) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push({ questionId: '', code: 'invalid_type', message: 'Each answer must be an object.' });
      continue;
    }
    const raw = entry as Record<string, unknown>;
    const questionId = typeof raw.questionId === 'string' ? raw.questionId : '';
    if (!hasOnlyKeys(raw, ['questionId', 'state', 'value'])) {
      errors.push({ questionId, code: 'unexpected_field', message: `Question ${questionId || '(missing id)'} has an unexpected field.` });
      continue;
    }
    const question = byId.get(questionId);
    if (!question) {
      errors.push({ questionId, code: 'unknown_question', message: `Unknown question id "${questionId}".` });
      continue;
    }
    if (seen.has(questionId)) {
      errors.push({ questionId, code: 'duplicate_answer', message: `Question "${questionId}" was answered more than once.` });
      continue;
    }
    seen.add(questionId);
    const state = raw.state as InquiryAnswerState;
    if (!INQUIRY_ANSWER_STATES.includes(state)) {
      errors.push({ questionId, code: 'invalid_state', message: `Question "${questionId}" needs state value, na or skipped.` });
      continue;
    }
    if (state === 'na') {
      if (raw.value !== undefined) {
        errors.push({ questionId, code: 'unexpected_field', message: `Question "${questionId}" must not carry a value when not applicable.` });
        continue;
      }
      if (!question.allowNA) {
        errors.push({ questionId, code: 'na_not_allowed', message: `Question "${questionId}" does not allow N/A.` });
        continue;
      }
      answered.add(questionId);
      continue;
    }
    if (state === 'skipped') {
      if (raw.value !== undefined) {
        errors.push({ questionId, code: 'unexpected_field', message: `Question "${questionId}" must not carry a value when skipped.` });
        continue;
      }
      if (question.required) {
        errors.push({ questionId, code: 'required_cannot_be_skipped', message: `Question "${questionId}" is required and cannot be skipped.` });
        continue;
      }
      answered.add(questionId);
      continue;
    }
    // state === 'value'
    if (raw.value === undefined) {
      errors.push({ questionId, code: 'missing_value', message: `Question "${questionId}" needs a value.` });
      continue;
    }
    if (question.kind === 'boolean') {
      if (typeof raw.value !== 'boolean') {
        errors.push({ questionId, code: 'invalid_value', message: `Question "${questionId}" expects true or false.` });
        continue;
      }
    } else if (question.kind === 'choice') {
      if (typeof raw.value !== 'string' || !question.options.some((option) => option.value === raw.value)) {
        errors.push({ questionId, code: 'invalid_option', message: `Question "${questionId}" expects one of its listed options.` });
        continue;
      }
    } else {
      if (typeof raw.value !== 'string' || !raw.value.trim()) {
        errors.push({ questionId, code: 'invalid_value', message: `Question "${questionId}" expects a text answer.` });
        continue;
      }
      if (raw.value.length > MAX_INQUIRY_ANSWER_TEXT) {
        errors.push({ questionId, code: 'too_long', message: `Question "${questionId}" is limited to ${MAX_INQUIRY_ANSWER_TEXT} characters.` });
        continue;
      }
    }
    answered.add(questionId);
  }
  for (const question of questions) {
    if (answered.has(question.id)) continue;
    if (!question.required) continue;
    errors.push({
      questionId: question.id,
      code: 'missing_answer',
      message: `Question "${question.id}" is required and needs an answer.`,
    });
  }
  return errors;
}

export function isValidInquiryAnswers(questions: InquiryQuestion[], answers: unknown): answers is InquiryAnswer[] {
  return Array.isArray(answers)
    && answers.length <= questions.length
    && answers.every(isInquiryAnswerShape)
    && collectInquiryAnswerErrors(questions, answers).length === 0;
}

/**
 * Stored answer sets are always canonical: one entry per question after
 * normalization, with omitted optional questions filled as "skipped". This is
 * stricter than a submitted set, which may omit optional questions.
 */
export function isStoredInquiryAnswers(questions: InquiryQuestion[], answers: unknown): answers is InquiryAnswer[] {
  return isValidInquiryAnswers(questions, answers) && answers.length === questions.length;
}

/**
 * Canonical answer set in question order. Every question has one entry after
 * normalization: an omitted optional question becomes { state: "skipped" },
 * while an explicit "na" stays "na" and is never folded into "skipped".
 */
export function normalizeInquiryAnswers(questions: InquiryQuestion[], value: unknown): InquiryAnswer[] | null {
  if (!isValidInquiryAnswers(questions, value)) return null;
  const byId = new Map((value as InquiryAnswer[]).map((answer) => [answer.questionId, answer]));
  return questions.map((question) => {
    const answer = byId.get(question.id);
    if (!answer) return { questionId: question.id, state: 'skipped' as const };
    if (answer.state !== 'value') return { questionId: question.id, state: answer.state };
    if (typeof answer.value === 'string') {
      return { questionId: question.id, state: 'value', value: answer.value.trim() };
    }
    return { questionId: question.id, state: 'value', value: Boolean(answer.value) };
  });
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
  if (decision.answers !== undefined && (!Array.isArray(decision.answers) || decision.answers.length < 1 || decision.answers.length > MAX_INQUIRY_QUESTIONS)) return false;
  if (Array.isArray(decision.answers) && !decision.answers.every(isInquiryAnswerShape)) return false;
  if (decision.message !== undefined && !isBoundedString(decision.message, 0, MAX_APPROVAL_MESSAGE)) return false;
  if (decision.source !== 'panel' && decision.source !== 'hub') return false;
  if (decision.ip !== undefined && !isBoundedString(decision.ip, 1, 120)) return false;
  if (decision.commandId !== undefined && !isBoundedString(decision.commandId, 1, 80)) return false;
  if (!isBoundedString(decision.decisionId, 1, 120)) return false;
  if (decision.expectedVersion !== undefined
    && (!isFiniteNumber(decision.expectedVersion) || !Number.isInteger(decision.expectedVersion) || decision.expectedVersion < 1)) return false;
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

  // An inquiry group carries questions instead of flat options. Legacy kinds
  // must not grow these fields, and a group must not silently look like an
  // inquiry with options: that would bypass per-question validation.
  const isGroup = approval.kind === INQUIRY_GROUP_KIND;
  if (isGroup) {
    if (!isInquiryQuestions(approval.questions)) return false;
    if (approval.options.length !== 0) return false;
  } else if (approval.questions !== undefined) {
    return false;
  }
  const questions = isGroup ? approval.questions as InquiryQuestion[] : [];
  if (approval.answers !== undefined) {
    if (!isGroup || !isStoredInquiryAnswers(questions, approval.answers)) return false;
    if (approval.status === 'pending') return false;
  }
  if (isGroup && approval.status === 'answered' && approval.answers === undefined) return false;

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
  if (approval.decision) {
    if (isGroup) {
      if (!isStoredInquiryAnswers(questions, approval.decision.answers)) return false;
    } else if (approval.decision.answers !== undefined) {
      return false;
    }
  }
  return true;
}

export function isApprovalDecidePayload(value: unknown): value is ApprovalDecidePayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const payload = value as Record<string, unknown>;
  if (typeof payload.approvalId !== 'string' || !APPROVAL_ID_RE.test(payload.approvalId)) return false;
  const hasAnswers = payload.answers !== undefined;
  if (!isBoundedString(payload.value, hasAnswers ? 0 : 1, MAX_APPROVAL_MESSAGE)) return false;
  if (hasAnswers) {
    if (!Array.isArray(payload.answers) || payload.answers.length > MAX_INQUIRY_QUESTIONS) return false;
    if (!payload.answers.every(isInquiryAnswerShape)) return false;
  }
  if (payload.message !== undefined && !isBoundedString(payload.message, 0, MAX_APPROVAL_MESSAGE)) return false;
  if (!isBoundedString(payload.decisionId, 1, 120)) return false;
  if (payload.expectedVersion !== undefined && (!isFiniteNumber(payload.expectedVersion) || !Number.isInteger(payload.expectedVersion) || payload.expectedVersion < 1)) return false;
  if (payload.sourceIp !== undefined && !isBoundedString(payload.sourceIp, 1, 120)) return false;
  return true;
}
