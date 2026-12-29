import { connectHost, type GuestSessionRecord } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';
import {
  HOST_LIMIT_SETTLE_NEXT,
  QUOTA_GUIDANCE_TEXT,
  aggregateWakeEntries,
  countTicketsAssignedToUser,
  deriveMentionWindow,
  deriveRoomTone,
  earliestQuotaRetryAt,
  exhaustedWakePoolSummary,
  findLatestStatusLine,
  formatClock,
  groupAndSortRooms,
  hostLimitBannerText,
  hostLimitReasonText,
  hostLimitSettleText,
  memberRole,
  memberRoleLabel,
  mentionFromStateOnly,
  normalizeHostLimit,
  quotaAriaLabel,
  quotaDetailModel,
  quotaLevel,
  quotaQueueReasonLabel,
  quotaWarnPercent,
  resolveMemberStatus,
  roomListAriaLabel,
  roomListChips,
  roomListPreview,
  roomRowNavIndex,
  formatRoomListTime,
  safePanelText,
  shouldShowTruncatedHint,
  wakeBannerText,
  wakeFailedBannerText,
  wakeRetryLabel,
  wakeSkippedPoolBudgetText,
  wakeSkippedRecipientLimitText,
  wakeSkippedRoomBudgetText,
  wakeUnconfirmedBannerText,
  type MemberStatus,
  type ParsedStatusLine,
  type QuotaDetailModel,
  type QuotaLevel,
  type QuotaViewInput,
  type RoomListSignal,
  type RoomMentionView,
  type SessionLoadState,
  type SessionStatusInput,
  type WakePendingLike,
} from './status';
import { renderMarkdown } from '../shared/markdown-render';
import { refreshTableLayouts } from '../shared/markdown-render';
import { readSystemSnapshot, type SysNotice, type SysTone } from '../shared/system-status';
import { attachMemberStripPan } from './member-strip';
import {
  applyMentionTrigger,
  buildMentionCandidates,
  computeMentionPopupPlacement,
  decideMentionKey,
  filterMentionCandidates,
  findMentionTrigger,
  insertMentionText,
  mentionCandidateAriaLabel,
  moveMentionActiveIndex,
  type MentionCandidate,
  type MentionTrigger,
} from './composer-mentions';
import {
  ATTACH_CLOSE_LABEL,
  ATTACH_DIALOG_LABEL,
  ATTACH_NEXT_LABEL,
  ATTACH_PREV_LABEL,
  UPLOAD_BUSY_TEXT,
  attachmentButtonState,
  attachmentCellFit,
  attachmentCellWidth,
  attachmentDisplayName,
  attachmentFullNotice,
  attachmentProgressText,
  buildAttachmentStrip,
  clipboardImageItems,
  composerDragState,
  composerSendSignature,
  createAttachError,
  createAttachRow,
  dragTypesHaveFiles,
  dropDecision,
  hideAttachError,
  intakeRejectionText,
  lightboxCounterText,
  lightboxNextIndex,
  lightboxShowsNav,
  nextClientPostId,
  planAttachmentIntake,
  planAttachStatusWrite,
  progressAnimation,
  renderAttachRow,
  shouldHandlePaste,
  showAttachError,
  triageAttachmentFailure,
  watchdogExpired,
  writeAttachStatus,
  type AttachChipModel,
  type AttachmentFailure,
  type AttachStatusWriteKind,
  type ClipboardItemLike,
  type ClientPostIdState,
  type IntakeFile,
} from './attachments-ui';
import {
  makeBlobCache,
  uploadOne,
  type AttachmentTransport,
  type UploadedRef,
} from './attachments-client';
import './styles.css';
import {
  DOC_EXPORT_CONTENT_UNAVAILABLE,
  DOC_EXPORT_PATH,
  docExportErrorToast,
  docExportFailureFromError,
  docExportFailureText,
  docExportSuccessText,
  docExportSuccessToast,
  isDocExportResult,
  type DocExportToast,
} from './doc-export';
import {
  leadAutoHandle,
  leadSessionMatchesQuery,
  leadTitleForId,
  mergeLeadSessions,
  type LeadEntry,
  type LeadSessionRow,
} from './lead-sessions';
import {
  buildLocalDue,
  deriveDueState,
  dueErrorText,
  dueInputValue,
  dueNonZeroHint,
  formatDueAt,
  matchesDueFilter,
  type DueErrorKind,
  type DueState,
} from './due-time';
import {
  BULK_ERROR_TEXT,
  DOC_BULK_LIMIT,
  bulkPreview,
  classifyBulkDeleteFailure,
  computeDocCounts,
  docIsArchived,
  docTitleMatches,
  filterDocs,
  preserveArchivedSelection,
  selectFirstArchived,
  type DocCounts,
  type DocScope,
} from './doc-controls';
import {
  remoteDueGate,
  type RemoteDueGate,
} from './remote-support';

type Author = { kind: 'agent' | 'user' | 'system'; sessionId?: string; handle: string };
type DocRef = { id: string; title: string; rev: number; bytes: number };
// Published image attachments (contract §1 AttachmentRef). Metadata only: the
// bytes are fetched lazily through the raw endpoint and shown as blob: URLs.
type AttachmentMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
type AttachmentRef = {
  id: string;
  name: string;
  bytes: number;
  mime: AttachmentMime;
  width: number;
  height: number;
  ext: string;
};
type RoomMessage = {
  id: string;
  ts: number;
  author: Author;
  text: string;
  mentions: string[];
  attachments?: AttachmentRef[];
  docRefs?: DocRef[];
  topic?: string;
  approvalId?: string;
  notice?: boolean;
  wake?: 'now';
};
type Member = { sessionId: string; handle: string; joinedAt: number };
type Room = {
  id: string;
  name: string;
  createdAt: number;
  notify: 'mentions' | 'all';
  remote?: boolean;
  owner?: string;
  leadSessionId: string | null;
  members: Member[];
  messageCount: number;
  docCount?: number;
  docUpdatedAt?: number;
  ticketCount?: number;
  ticketTotal?: number;
  ticketUpdatedAt?: number;
  approvalCount?: number;
  pendingApprovals?: number;
  approvalUpdatedAt?: number;
  lastMentionAt?: number;
  lastMessage: null | { id: string; ts: number; author: Author; text: string; mentions: string[] };
};
type DocAuthor = { kind: 'agent' | 'user'; sessionId?: string; handle: string };
type Doc = {
  id: string;
  roomId: string;
  title: string;
  format: 'markdown' | 'text';
  summary: string;
  createdAt: number;
  updatedAt: number;
  author: DocAuthor;
  updatedBy: DocAuthor;
  bytes: number;
  rev: number;
  ticketId?: string | null;
  archivedAt?: number | null;
  ticketNum?: number | null;
};
type TicketStatus = 'open' | 'doing' | 'blocked' | 'done' | 'cancelled';
type TicketPriority = 'low' | 'normal' | 'high' | 'urgent';
type TicketEvent = { ts: number; kind: string; by: DocAuthor; text: string };
type TicketBoundDoc = {
  id: string;
  title: string;
  rev: number;
  bytes: number;
  archivedAt?: number | null;
  updatedAt: number;
};
type TicketSummary = {
  id: string;
  roomId: string;
  num: number;
  title: string;
  status: TicketStatus;
  priority: TicketPriority;
  assignee: { handle: string } | null;
  dueAt?: number | null;
  createdBy: DocAuthor;
  createdAt: number;
  updatedAt: number;
  eventCount: number;
  lastEvent: TicketEvent | null;
};
type Ticket = TicketSummary & { description: string; events: TicketEvent[]; docs?: TicketBoundDoc[] };
type ApprovalKind = 'approval' | 'inquiry' | 'inquiry-group';
type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'answered' | 'expired' | 'cancelled';
type ApprovalOption = { value: string; label: string };
type InquiryQuestionKind = 'choice' | 'text' | 'boolean';
type InquiryQuestion = {
  id: string;
  prompt: string;
  kind: InquiryQuestionKind;
  required: boolean;
  allowNA: boolean;
  options: ApprovalOption[];
};
type InquiryAnswerState = 'value' | 'na' | 'skipped';
type InquiryAnswer = { questionId: string; state: InquiryAnswerState; value?: string | boolean };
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
type ApprovalEvent = { ts: number; kind: 'created' | 'decided' | 'expired' | 'cancelled'; by: string; text?: string };
type ApprovalSummary = {
  id: string;
  roomId: string;
  kind: ApprovalKind;
  status: ApprovalStatus;
  title: string;
  options: ApprovalOption[];
  questions?: InquiryQuestion[];
  answers?: InquiryAnswer[];
  requestedBy: ApprovalRequester;
  assignee: { sessionId: null; handle: 'you' };
  decision?: ApprovalDecision;
  expiresAt: number;
  version: number;
  createdAt: number;
  updatedAt: number;
  eventCount: number;
  roomName?: string;
};
type Approval = ApprovalSummary & { body: string; events: ApprovalEvent[] };
type RemoteApproval = ApprovalSummary & { nodeId: string; nodeName?: string; roomName?: string };
type RemoteStatus = {
  configured: boolean;
  url?: string;
  name?: string;
  allowPrivateHttp?: boolean;
  healthy?: boolean;
  lastCheckedAt?: number;
  error?: string;
};
type RemoteNode = {
  id: string;
  name: string;
  version: string;
  createdAt: number;
  lastSeenAt: number;
  roomCount: number;
  lastSeq?: number;
};
type RemoteMember = { handle: string; joinedAt: number; runtime: string; runtimeAt?: number };
type RemoteQuotaLevel = 'ok' | 'warn' | 'full' | 'host-limit';
type RemoteQuotaQueueReason = 'host-limit' | 'room-budget' | 'pool-budget';
type RemoteQuotaPool = { used: number; limit: number };
type RemoteQuotaSummary = {
  asOf: number;
  warnPercent: number;
  level: RemoteQuotaLevel;
  overallLevel: RemoteQuotaLevel;
  hostPrompt: { used: number; limit: number; windowMs: number; nextAt: number | null; resetAt: number | null; limited: boolean };
  pools: { agent: RemoteQuotaPool; human: RemoteQuotaPool; force: RemoteQuotaPool; total: RemoteQuotaPool };
  room: { agent: RemoteQuotaPool; queued: { mentions: number; nextAt: number | null; hostLimited: boolean; reason?: RemoteQuotaQueueReason | null } };
  queued: { mentions: number; nextAt: number | null; hostLimited: boolean; reason?: RemoteQuotaQueueReason | null };
};
type RemoteLeaderStatus = {
  handle: string;
  state: 'reported' | 'unknown';
  kind: 'done' | 'waiting' | 'needs-decision' | 'blocked' | 'failed' | 'other' | 'unknown';
  label: string;
  at: number | null;
  supplement?: string;
  progress?: string;
  next?: string;
};
type RemoteRoom = {
  nodeId: string;
  syncEnabled: boolean;
  roomId: string;
  name: string;
  createdAt: number;
  notify: 'mentions' | 'all';
  owner?: string;
  leadHandle?: string;
  members: RemoteMember[];
  messageCount: number;
  docCount: number;
  ticketCount: number;
  lastMessage: RoomMessage | null;
  updatedAt: number;
  quota?: RemoteQuotaSummary;
  leaderStatus?: RemoteLeaderStatus;
};
type RemoteDoc = {
  id: string;
  title: string;
  format: 'markdown' | 'text';
  summary: string;
  rev: number;
  bytes: number;
  updatedAt: number;
  author: DocAuthor;
  updatedBy: DocAuthor;
  ticketId?: string | null;
  archivedAt?: number | null;
  ticketNum?: number | null;
};
type RemoteTicket = {
  id: string;
  num: number;
  title: string;
  description: string;
  status: TicketStatus;
  priority: TicketPriority;
  assignee: { sessionId?: string | null; handle: string } | null;
  dueAt?: number | null;
  createdBy: DocAuthor;
  createdAt: number;
  updatedAt: number;
  events: TicketEvent[];
};
type RemoteRoomDetail = {
  room: RemoteRoom;
  messages: RoomMessage[];
  docs: RemoteDoc[];
  tickets: RemoteTicket[];
  docCounts?: { active: number; archived: number; total: number };
  hubCapabilities?: string[];
  hubVersion?: string;
  ticketWrites?: boolean;
};
type RemoteCommand = {
  id: string;
  nodeId: string;
  roomId: string;
  type: string;
  payload: unknown;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'expired' | 'rejected';
  createdAt: number;
  expiresAt: number;
  result?: unknown;
  error?: string;
};
type WakePending = {
  roomId: string;
  sessionId: string;
  handle: string;
  count: number;
  oldestAt: number;
  nextAt: number;
  attempts?: number;
  failed?: boolean;
  held?: boolean;
  system?: boolean;
  event?: string | null;
  eventId?: string | null;
  // Persisted by the service since T2; older builds omit it and the panel
  // falls back to the live wake-skipped cache.
  reason?: string | null;
  queuedAt?: number | null;
};
type HostPromptView = {
  used: number;
  limit: number;
  windowMs?: number;
  nextAt?: number | null;
  resetAt?: number | null;
  limited?: boolean;
  observedLimitAt?: number | null;
};
type QuotaPool = { used: number; limit: number; remaining?: number; percent?: number; full?: boolean };
type QuotaSnapshot = {
  asOf?: number;
  warnPercent?: number;
  hostPrompt?: HostPromptView;
  pools?: {
    agent?: QuotaPool;
    human?: QuotaPool;
    force?: QuotaPool;
    total?: { used: number; limit: number };
  };
  rooms?: Record<string, {
    roomId?: string;
    agent?: QuotaPool;
    queued?: { mentions?: number; nextAt?: number | null; reasons?: string[] };
    level?: 'ok' | 'warn' | 'full' | 'host-limit';
  }>;
  overallLevel?: 'ok' | 'warn' | 'full' | 'host-limit';
  queued?: { mentions?: number; nextAt?: number | null; hostLimited?: boolean };
  guidance?: { level?: string; text?: string | null };
};
type WakeLimitsView = {
  agentLimit?: number;
  roomLimit?: number;
  hostPromptLimit?: number;
  hostPromptWindowMs?: number;
  quotaWarnPercent?: number;
};
type WakeView = {
  limit: number;
  used: number;
  resetAt: number;
  skipped: number;
  agent: { used: number; limit: number };
  human: { used: number; limit: number };
  force: { used: number; limit: number };
  total: { used: number; limit: number };
  pending: WakePending[];
  hostPrompt?: HostPromptView | null;
  quota?: QuotaSnapshot | null;
  limits?: WakeLimitsView | null;
  agentRooms?: { limit: number; used: Record<string, number> } | null;
};
type StateAnswer = {
  rooms: Room[];
  wake: WakeView;
  storage: string;
  leads: string[];
  leadEntries?: LeadEntry[];
  leadsDir: string | null;
  pendingApprovals: number;
  // 0.4.2 H1/H2 (#56/#57): merged system status from the service. Kept as
  // `unknown` here and validated by readSystemSnapshot (anything missing or
  // malformed is unknown and never raises a notice).
  system?: unknown;
};
type SessionRow = LeadSessionRow;

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

const host = connectHost();
const $ = <T extends HTMLElement>(selector: string): T => {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Agent Rooms: missing ${selector}`);
  return element;
};

const roomSelect = $<HTMLSelectElement>('#room-select');
const newRoomBtn = $<HTMLButtonElement>('#new-room');
const newRoomForm = $<HTMLDivElement>('#new-room-form');
const newRoomName = $<HTMLInputElement>('#new-room-name');
const createRoomBtn = $<HTMLButtonElement>('#create-room');
const cancelRoomBtn = $<HTMLButtonElement>('#cancel-room');
const banner = $<HTMLDivElement>('#banner');
const emptyEl = $<HTMLDivElement>('#empty');
const emptyNewBtn = $<HTMLButtonElement>('#empty-new');
const emptyCodeEl = $<HTMLDivElement>('#empty-code');
const emptyRetryBtn = $<HTMLButtonElement>('#empty-retry');
const sysBadgeEl = $<HTMLButtonElement>('#sys-badge');
const sysBadgeGlyphEl = $<HTMLSpanElement>('#sys-badge-glyph');
const sysNoticeEl = $<HTMLDivElement>('#sys-notice');
const sysNoticeGlyphEl = $<HTMLSpanElement>('#sys-notice-glyph');
const sysNoticeTitleEl = $<HTMLSpanElement>('#sys-notice-title');
const sysNoticeDetailEl = $<HTMLSpanElement>('#sys-notice-detail');
const sysNoticeCodeEl = $<HTMLSpanElement>('#sys-notice-code');
const sysNoticeRetryBtn = $<HTMLButtonElement>('#sys-notice-retry');
const sysNoticeDismissBtn = $<HTMLButtonElement>('#sys-notice-dismiss');
const sysPopoverEl = $<HTMLDivElement>('#sys-popover');
const sysPopoverKickerEl = $<HTMLSpanElement>('#sys-popover-kicker');
const sysPopoverTitleEl = $<HTMLSpanElement>('#sys-popover-title');
const sysPopoverCloseBtn = $<HTMLButtonElement>('#sys-popover-close');
const sysPopoverBodyEl = $<HTMLDivElement>('#sys-popover-body');
const chatEl = $<HTMLDivElement>('#chat');
const roomNameEl = $<HTMLSpanElement>('#room-name');
const roomMetaEl = $<HTMLSpanElement>('#room-meta');
const notifyAllEl = $<HTMLInputElement>('#notify-all');
const remoteRoomEl = $<HTMLInputElement>('#remote-room');
const hubOverlayEl = $<HTMLDivElement>('#hub-overlay');
const hubShareBtn = $<HTMLButtonElement>('#hub-share');
const hubCancelBtn = $<HTMLButtonElement>('#hub-cancel');
const hubCloseBtn = $<HTMLButtonElement>('#hub-close');
const addAgentBtn = $<HTMLButtonElement>('#add-agent');
const membersEl = $<HTMLDivElement>('#members');
const messagesEl = $<HTMLDivElement>('#messages');
const inputEl = $<HTMLTextAreaElement>('#input');
const sendBtn = $<HTMLButtonElement>('#send');
const attachBtn = $<HTMLButtonElement>('#attach-btn');
const composerEl = $<HTMLDivElement>('.composer');
const appEl = $<HTMLDivElement>('.app');
const hintEl = $<HTMLSpanElement>('#hint');
const forYouEl = $<HTMLInputElement>('#for-you');
const forYouCountEl = $<HTMLSpanElement>('#for-you-count');
const overlayEl = $<HTMLDivElement>('#overlay');
const closeOverlayBtn = $<HTMLButtonElement>('#close-overlay');
const agentSearchEl = $<HTMLInputElement>('#agent-search');
const agentListEl = $<HTMLDivElement>('#agent-list');
const tabChatBtn = $<HTMLButtonElement>('#tab-chat');
const tabTicketsBtn = $<HTMLButtonElement>('#tab-tickets');
const tabDocsBtn = $<HTMLButtonElement>('#tab-docs');
const docsCountEl = $<HTMLSpanElement>('#docs-count');
const ticketsCountEl = $<HTMLSpanElement>('#tickets-count');
const viewChatEl = $<HTMLDivElement>('#view-chat');
const viewTicketsEl = $<HTMLDivElement>('#view-tickets');
const viewDocsEl = $<HTMLDivElement>('#view-docs');
const ticketFilterEl = $<HTMLSelectElement>('#ticket-filter');
const ticketAssigneeFilterEl = $<HTMLSelectElement>('#ticket-assignee-filter');
const ticketDueFilterEl = $<HTMLSelectElement>('#ticket-due-filter');
const newTicketBtn = $<HTMLButtonElement>('#new-ticket');
const refreshTicketsBtn = $<HTMLButtonElement>('#refresh-tickets');
const ticketListEl = $<HTMLDivElement>('#ticket-list');
const ticketOverlayEl = $<HTMLDivElement>('#ticket-overlay');
const ticketTitleEl = $<HTMLElement>('#ticket-title');
const ticketMetaEl = $<HTMLDivElement>('#ticket-meta');
const ticketStatusEl = $<HTMLSelectElement>('#ticket-status');
const ticketPriorityEl = $<HTMLSelectElement>('#ticket-priority');
const ticketAssigneeEl = $<HTMLSelectElement>('#ticket-assignee');
const ticketDueGroupEl = $<HTMLDivElement>('#ticket-due-group');
const ticketDueDateEl = $<HTMLInputElement>('#ticket-due-date');
const ticketDueHourEl = $<HTMLSelectElement>('#ticket-due-hour');
const ticketDueClearBtn = $<HTMLButtonElement>('#ticket-due-clear');
const ticketDueHelpEl = $<HTMLParagraphElement>('#ticket-due-help');
const ticketDueSavingEl = $<HTMLSpanElement>('#ticket-due-saving');
const ticketDueErrorEl = $<HTMLParagraphElement>('#ticket-due-error');
const ticketDescriptionEl = $<HTMLDivElement>('#ticket-description');
const ticketHistoryEl = $<HTMLDivElement>('#ticket-history');
const ticketDocsCountEl = $<HTMLSpanElement>('#ticket-docs-count');
const ticketBindOpenBtn = $<HTMLButtonElement>('#ticket-bind-open');
const ticketDocsErrorEl = $<HTMLDivElement>('#ticket-docs-error');
const ticketDocsRetryBtn = $<HTMLButtonElement>('#ticket-docs-retry');
const ticketBindRowEl = $<HTMLDivElement>('#ticket-bind-row');
const ticketBindDocEl = $<HTMLSelectElement>('#ticket-bind-doc');
const ticketBindDocFilterEl = $<HTMLInputElement>('#ticket-bind-doc-filter');
const ticketBindDocHelpEl = $<HTMLSpanElement>('#ticket-bind-doc-help');
const ticketBindNomatchEl = $<HTMLParagraphElement>('#ticket-bind-nomatch');
const ticketBindConfirmBtn = $<HTMLButtonElement>('#ticket-bind-confirm');
const ticketBindCancelBtn = $<HTMLButtonElement>('#ticket-bind-cancel');
const ticketBindErrorEl = $<HTMLDivElement>('#ticket-bind-error');
const ticketDocsListEl = $<HTMLDivElement>('#ticket-docs-list');
const ticketNoteEl = $<HTMLTextAreaElement>('#ticket-note-input');
const ticketNoteBtn = $<HTMLButtonElement>('#ticket-note-add');
const ticketCloseBtn = $<HTMLButtonElement>('#ticket-close');
const ticketEditorEl = $<HTMLDivElement>('#ticket-editor');
const ticketEditorTitleEl = $<HTMLInputElement>('#ticket-editor-title');
const ticketEditorDescriptionEl = $<HTMLTextAreaElement>('#ticket-editor-description');
const ticketEditorPriorityEl = $<HTMLSelectElement>('#ticket-editor-priority');
const ticketEditorAssigneeEl = $<HTMLSelectElement>('#ticket-editor-assignee');
const ticketEditorDueDateEl = $<HTMLInputElement>('#ticket-editor-due-date');
const ticketEditorDueHourEl = $<HTMLSelectElement>('#ticket-editor-due-hour');
const ticketEditorDueErrorEl = $<HTMLParagraphElement>('#ticket-editor-due-error');
const ticketEditorStatusEl = $<HTMLSpanElement>('#ticket-editor-status');
const ticketEditorSaveBtn = $<HTMLButtonElement>('#ticket-editor-save');
const ticketEditorCloseBtn = $<HTMLButtonElement>('#ticket-editor-close');
const newDocBtn = $<HTMLButtonElement>('#new-doc');
const refreshDocsBtn = $<HTMLButtonElement>('#refresh-docs');
const docListEl = $<HTMLDivElement>('#doc-list');
const docsScopeTabsEl = $<HTMLDivElement>('#docs-scope-tabs');
const docsScopeActiveBtn = $<HTMLButtonElement>('#docs-scope-active');
const docsScopeArchivedBtn = $<HTMLButtonElement>('#docs-scope-archived');
const docsActiveCountEl = $<HTMLSpanElement>('#docs-active-count');
const docsArchivedCountEl = $<HTMLSpanElement>('#docs-archived-count');
const docSearchEl = $<HTMLInputElement>('#doc-search');
const docSearchClearBtn = $<HTMLButtonElement>('#doc-search-clear');
const docBulkBarEl = $<HTMLDivElement>('#doc-bulk-bar');
const docBulkSelectAllBtn = $<HTMLButtonElement>('#doc-bulk-select-all');
const docBulkCountEl = $<HTMLSpanElement>('#doc-bulk-count');
const docBulkDeleteBtn = $<HTMLButtonElement>('#doc-bulk-delete');
const docBulkClearBtn = $<HTMLButtonElement>('#doc-bulk-clear');
const docBulkLimitHintEl = $<HTMLSpanElement>('#doc-bulk-limit-hint');
const docBulkConfirmEl = $<HTMLDivElement>('#doc-bulk-confirm');
const docBulkConfirmBoxEl = $<HTMLDivElement>('#doc-bulk-confirm-box');
const docBulkConfirmTitleEl = $<HTMLElement>('#doc-bulk-confirm-title');
const docBulkConfirmPreviewEl = $<HTMLUListElement>('#doc-bulk-confirm-preview');
const docBulkConfirmErrorEl = $<HTMLDivElement>('#doc-bulk-confirm-error');
const docBulkConfirmStatusEl = $<HTMLSpanElement>('#doc-bulk-confirm-status');
const docBulkCancelBtn = $<HTMLButtonElement>('#doc-bulk-cancel');
const docBulkConfirmBtn = $<HTMLButtonElement>('#doc-bulk-confirm-btn');
const docOverlayEl = $<HTMLDivElement>('#doc-overlay');
const docTitleEl = $<HTMLElement>('#doc-title');
const docMetaEl = $<HTMLDivElement>('#doc-meta');
const docViewContentEl = $<HTMLDivElement>('#doc-content');
const docCloseBtn = $<HTMLButtonElement>('#doc-close');
const docDeleteBtn = $<HTMLButtonElement>('#doc-delete');
const docEditBtn = $<HTMLButtonElement>('#doc-edit');
const docExportBtn = $<HTMLButtonElement>('#doc-export');
const docExportFeedbackEl = $<HTMLDivElement>('#doc-export-feedback');
const docExportStatusEl = $<HTMLSpanElement>('#doc-export-status');
const docExportErrorEl = $<HTMLSpanElement>('#doc-export-error');
const docFlagsEl = $<HTMLDivElement>('#doc-flags');
const docTicketSelectEl = $<HTMLSelectElement>('#doc-ticket-select');
const docRelationHintEl = $<HTMLParagraphElement>('#doc-relation-hint');
const docRelationErrorEl = $<HTMLParagraphElement>('#doc-relation-error');
const docRelationRetryBtn = $<HTMLButtonElement>('#doc-relation-retry');
const docArchiveToggleBtn = $<HTMLButtonElement>('#doc-archive-toggle');
const docActionsErrorEl = $<HTMLSpanElement>('#doc-actions-error');
const docEditorEl = $<HTMLDivElement>('#doc-editor');
const docEditorHeading = $<HTMLElement>('#doc-editor-heading');
const docEditorTitleEl = $<HTMLInputElement>('#doc-editor-title');
const docEditorContentEl = $<HTMLTextAreaElement>('#doc-editor-content');
const docEditorTicketEl = $<HTMLSelectElement>('#doc-editor-ticket');
const docEditorTicketErrorEl = $<HTMLParagraphElement>('#doc-editor-ticket-error');
const docEditorTicketRetryBtn = $<HTMLButtonElement>('#doc-editor-ticket-retry');
const docEditorStatusEl = $<HTMLSpanElement>('#doc-editor-status');
const docEditorSaveBtn = $<HTMLButtonElement>('#doc-editor-save');
const docEditorCloseBtn = $<HTMLButtonElement>('#doc-editor-close');
const approvalsOpenBtn = $<HTMLButtonElement>('#approvals-open');
const approvalsBadgeEl = $<HTMLSpanElement>('#approvals-badge');
const approvalsOverlayEl = $<HTMLDivElement>('#approvals-overlay');
const approvalsCloseBtn = $<HTMLButtonElement>('#approvals-close');
const approvalsSummaryEl = $<HTMLSpanElement>('#approvals-summary');
const approvalsRefreshBtn = $<HTMLButtonElement>('#approvals-refresh');
const approvalsInboxEl = $<HTMLDivElement>('#approvals-inbox');
const approvalListEl = $<HTMLDivElement>('#approval-list');
const approvalDetailEl = $<HTMLDivElement>('#approval-detail');
const approvalBackBtn = $<HTMLButtonElement>('#approval-back');
const approvalDetailTitleEl = $<HTMLElement>('#approval-detail-title');
const approvalDetailChipEl = $<HTMLSpanElement>('#approval-detail-chip');
const approvalDetailMetaEl = $<HTMLDivElement>('#approval-detail-meta');
const approvalDetailBodyEl = $<HTMLDivElement>('#approval-detail-body');
const approvalDetailOptionsEl = $<HTMLDivElement>('#approval-detail-options');
const approvalNoteFieldEl = $<HTMLLabelElement>('#approval-note-field');
const approvalNoteEl = $<HTMLTextAreaElement>('#approval-note');
const approvalDetailStatusEl = $<HTMLSpanElement>('#approval-detail-status');
const approvalDetailActionsEl = $<HTMLDivElement>('#approval-detail-actions');
const approvalDetailHistoryEl = $<HTMLDivElement>('#approval-detail-history');

const modeLocalBtn = $<HTMLButtonElement>('#mode-local');
const modeRemoteBtn = $<HTMLButtonElement>('#mode-remote');
const remoteBadgeEl = $<HTMLSpanElement>('#remote-badge');
const remoteTopLabelEl = $<HTMLSpanElement>('#remote-top-label');
const remoteSettingsOpenBtn = $<HTMLButtonElement>('#remote-settings-open');
const remoteViewEl = $<HTMLDivElement>('#remote-view');
const remoteBrowserEl = $<HTMLDivElement>('#remote-browser');
const remoteTitleEl = $<HTMLDivElement>('#remote-title');
const remoteSubtitleEl = $<HTMLDivElement>('#remote-subtitle');
const remoteNoticeEl = $<HTMLDivElement>('#remote-notice');
const remoteRefreshBtn = $<HTMLButtonElement>('#remote-refresh');
const remoteSettingsBtn = $<HTMLButtonElement>('#remote-settings');
const remoteNodeListEl = $<HTMLDivElement>('#remote-node-list');
const remoteNodeActionsEl = $<HTMLDivElement>('#remote-node-actions');
const remoteRoomListEl = $<HTMLDivElement>('#remote-room-list');
const remoteRoomPaneEl = $<HTMLDivElement>('#remote-room-panel');
const remoteBackBtn = $<HTMLButtonElement>('#remote-back');
const remoteRoomNameEl = $<HTMLSpanElement>('#remote-room-name');
const remoteRoomMetaEl = $<HTMLSpanElement>('#remote-room-meta');
const remoteRoomSignalsEl = $<HTMLDivElement>('#remote-room-signals');
const remoteQuotaGuidanceEl = $<HTMLParagraphElement>('#remote-quota-guidance');
const remoteLeaderDetailEl = $<HTMLDivElement>('#remote-leader-detail');
const remoteRoomRefreshBtn = $<HTMLButtonElement>('#remote-room-refresh');
const remoteRoomPurgeBtn = $<HTMLButtonElement>('#remote-room-purge');
const remoteReceiptEl = $<HTMLDivElement>('#remote-receipt');
const rtabChatBtn = $<HTMLButtonElement>('#rtab-chat');
const rtabTicketsBtn = $<HTMLButtonElement>('#rtab-tickets');
const rtabDocsBtn = $<HTMLButtonElement>('#rtab-docs');
const rtabApprovalsBtn = $<HTMLButtonElement>('#rtab-approvals');
const remoteTicketCountEl = $<HTMLSpanElement>('#remote-ticket-count');
const remoteDocCountEl = $<HTMLSpanElement>('#remote-doc-count');
const remoteApprovalCountEl = $<HTMLSpanElement>('#remote-approval-count');
const rviewChatEl = $<HTMLDivElement>('#rview-chat');
const rviewTicketsEl = $<HTMLDivElement>('#rview-tickets');
const rviewDocsEl = $<HTMLDivElement>('#rview-docs');
const rviewApprovalsEl = $<HTMLDivElement>('#rview-approvals');
const remoteMessagesEl = $<HTMLDivElement>('#remote-messages');
const remoteInputEl = $<HTMLTextAreaElement>('#remote-input');
const remoteSendBtn = $<HTMLButtonElement>('#remote-send');
const remoteHintEl = $<HTMLSpanElement>('#remote-hint');
const remoteTicketRefreshBtn = $<HTMLButtonElement>('#remote-ticket-refresh');
const remoteTicketNewBtn = $<HTMLButtonElement>('#remote-ticket-new');
const remoteTicketEditorEl = $<HTMLDivElement>('#remote-ticket-editor');
const remoteTicketTitleEl = $<HTMLInputElement>('#remote-ticket-title');
const remoteTicketDescriptionEl = $<HTMLTextAreaElement>('#remote-ticket-description');
const remoteTicketPriorityEl = $<HTMLSelectElement>('#remote-ticket-priority');
const remoteTicketDueGroupEl = $<HTMLDivElement>('#remote-ticket-due-group');
const remoteTicketDueDateEl = $<HTMLInputElement>('#remote-ticket-due-date');
const remoteTicketDueHourEl = $<HTMLSelectElement>('#remote-ticket-due-hour');
const remoteTicketDueHelpEl = $<HTMLParagraphElement>('#remote-ticket-due-help');
const remoteTicketDueErrorEl = $<HTMLParagraphElement>('#remote-ticket-due-error');
const remoteTicketDueUnsupportedEl = $<HTMLParagraphElement>('#remote-ticket-due-unsupported');
const remoteTicketCreateErrorEl = $<HTMLParagraphElement>('#remote-ticket-create-error');
const remoteTicketCancelBtn = $<HTMLButtonElement>('#remote-ticket-cancel');
const remoteTicketCreateBtn = $<HTMLButtonElement>('#remote-ticket-create');
const remoteTicketDetailEl = $<HTMLDivElement>('#remote-ticket-detail');
const remoteTicketListEl = $<HTMLDivElement>('#remote-tickets');
const remoteDocRefreshBtn = $<HTMLButtonElement>('#remote-doc-refresh');
const remoteDocFilterEl = $<HTMLSelectElement>('#remote-doc-filter');
const remoteDocsCountsEl = $<HTMLSpanElement>('#remote-docs-counts');
const remoteDocSearchEl = $<HTMLInputElement>('#remote-doc-search');
const remoteDocSearchClearEl = $<HTMLButtonElement>('#remote-doc-search-clear');
const remoteDocsErrorEl = $<HTMLSpanElement>('#remote-docs-error');
const remoteDocsRetryBtn = $<HTMLButtonElement>('#remote-docs-retry');
const remoteDocDetailEl = $<HTMLDivElement>('#remote-doc-detail');
const remoteDocListEl = $<HTMLDivElement>('#remote-docs');
const remoteApprovalRefreshBtn = $<HTMLButtonElement>('#remote-approval-refresh');
const remoteInboxOpenBtn = $<HTMLButtonElement>('#remote-inbox-open');
const remoteApprovalListEl = $<HTMLDivElement>('#remote-approvals');
const remoteSettingsOverlayEl = $<HTMLDivElement>('#remote-settings-overlay');
const remoteSettingsCloseBtn = $<HTMLButtonElement>('#remote-settings-close');
const remoteStatusCardEl = $<HTMLDivElement>('#remote-status-card');
const remoteUrlEl = $<HTMLInputElement>('#remote-url');
const remoteTokenEl = $<HTMLInputElement>('#remote-token');
const remoteNameEl = $<HTMLInputElement>('#remote-name');
const remotePrivateEl = $<HTMLInputElement>('#remote-private');
const remoteSettingsStatusEl = $<HTMLDivElement>('#remote-settings-status');
const remoteTestBtn = $<HTMLButtonElement>('#remote-test');
const remoteSaveBtn = $<HTMLButtonElement>('#remote-save');
const remoteDisconnectBtn = $<HTMLButtonElement>('#remote-disconnect');
const remoteConfirmOverlayEl = $<HTMLDivElement>('#remote-confirm-overlay');
const remoteConfirmTitleEl = $<HTMLElement>('#remote-confirm-title');
const remoteConfirmBodyEl = $<HTMLDivElement>('#remote-confirm-body');
const remoteConfirmLabelEl = $<HTMLSpanElement>('#remote-confirm-label');
const remoteConfirmInputEl = $<HTMLInputElement>('#remote-confirm-input');
const remoteConfirmHintEl = $<HTMLSpanElement>('#remote-confirm-hint');
const remoteConfirmCloseBtn = $<HTMLButtonElement>('#remote-confirm-close');
const remoteConfirmCancelBtn = $<HTMLButtonElement>('#remote-confirm-cancel');
const remoteConfirmRunBtn = $<HTMLButtonElement>('#remote-confirm-run');

const ROOM_KEY = 'selected-room';
const SEEN_KEY = 'seen';

const ACTIVITY_LABEL: Record<string, string> = {
  idle: 'idle',
  running: 'working',
  retrying: 'retrying',
  'waiting-permission': 'needs approval',
  'waiting-question': 'asks a question',
  unknown: 'unknown',
};

const APPROVAL_STATUS_LABEL: Record<ApprovalStatus, string> = {
  pending: '待批',
  approved: '已批准',
  denied: '已驳回',
  answered: '已回答',
  expired: '已过期',
  cancelled: '已取消',
};

const APPROVAL_KIND_LABEL: Record<ApprovalKind, string> = {
  approval: '审批',
  inquiry: '质询',
  'inquiry-group': '质询组',
};

let state: StateAnswer | null = null;
let selectedId = '';
let loadedRoomId: string | null = null;
let messages: RoomMessage[] = [];
let lastId = '';
let sessions = new Map<string, SessionRow>();
let hostSessions: SessionRow[] = [];
let allSessions: SessionRow[] = [];
let sessionsLoadedAt = 0;
let sessionsState: SessionLoadState = 'loading';
let loadingSessions: Promise<void> | null = null;
const subscribedProjects = new Set<string>();
const projectNames = new Map<string, string>();
let mounted = false;
let sending = false;
let bannerTimer: number | null = null;
let syncTimer: number | null = null;
let stateToken = 0;
let adding = new Set<string>();
let seenMap: Record<string, number> = {};
let prefsLoaded = false;
let seenSaveTimer: number | null = null;
let view: 'chat' | 'tickets' | 'docs' = 'chat';
let forYouOnly = false;
let mentionMessages: RoomMessage[] = [];
let mentionLoadedFor: string | null = null;
let docs: Doc[] = [];
let docsLoadedFor: string | null = null;
let docsLoading = false;
let docsCounts: DocCounts | null = null;
let docsScope: DocScope = 'active';
let docSearch = '';
let docsLoadError = '';
let docsRequestSeq = 0;
let selectedArchivedIds = new Set<string>();
let focusArchivedScopePending = false;
let docBulkTrigger: HTMLElement | null = null;
let docBulkFrozenIds: string[] | null = null;
let docBulkInFlight = false;
let docBulkAfterError = false;
let docBulkSubmitted = false;
let docIndex: Doc[] = [];
let docIndexFor: string | null = null;
let docIndexLoading: Promise<void> | null = null;
let currentDoc: Doc | null = null;
let currentDocContent: { docId: string; roomId: string; content: unknown } | null = null;
let docExportInFlight = false;
let docExportSeq = 0;
let editorDoc: Doc | null = null;
let savingDoc = false;
let deleteArmed = false;
let deleteTimer: number | null = null;
let docRelationTickets: TicketSummary[] | null = null;
let docRelationLoading = false;
let docRelationLoadFailed = false;
let docRelationSaving = false;
let docRelationSaveError = '';
let docRelationSeq = 0;
let docRelationFocusPending = false;
let docActionSaving = false;
let docActionError = '';
let editorTicketTickets: TicketSummary[] | null = null;
let editorTicketLoading = false;
let editorTicketLoadFailed = false;
let editorTicketSeq = 0;
let tickets: TicketSummary[] = [];
let ticketsLoadedFor: string | null = null;
let ticketsLoading = false;
let ticketsUpdatedAt = 0;
let ticketsLoadError = '';
let currentTicket: Ticket | null = null;
let ticketFilter = 'active';
let ticketAssigneeFilter = '';
let ticketDueFilter: 'any' | 'overdue' | 'soon' | 'none' = 'any';
let ticketToken = 0;
let ticketSaving = false;
let creatingTicket = false;
let ticketDueServer: number | null = null;
let ticketDueDraft: number | null = null;
let ticketDueInFlight = false;
let ticketDueTimer: number | null = null;
let ticketDueError = '';
let ticketDueErrorFor = '';
let ticketDueFocusPending = false;
let ticketDueLocked = true;
let ticketDueRequestSeq = 0;
let ticketDocs: TicketBoundDoc[] | null = null;
let ticketDocsLoading = false;
let ticketDocsError = '';
let ticketDocsLoadFailed = false;
let ticketDocsTicketId = '';
let ticketDocsSeq = 0;
let ticketBindOpen = false;
let ticketBindDocs: Doc[] | null = null;
let ticketBindDocsSeq = 0;
let ticketBindLoading = false;
let ticketBindFilter = '';
let ticketBindSaving = false;
let ticketBindError = '';
let ticketUnbindSavingId = '';
let roomApprovals: ApprovalSummary[] = [];
let roomApprovalsFor: string | null = null;
let roomApprovalsUpdatedAt = 0;
let approvalInbox: ApprovalSummary[] = [];
let approvalDetail: Approval | null = null;
let approvalDetailToken = 0;
let approvalSaving = false;
let approvalTrigger: HTMLElement | null = null;
let approvalClockTimer: number | null = null;
let localMentionUi: MentionAutocompleteUi | null = null;
let remoteMentionUi: MentionAutocompleteUi | null = null;

// Draft for an inquiry group. It is keyed by approval id so a conflict or a
// network error re-render keeps every answer the user already filled in.
type GroupDraftAnswer = { state: InquiryAnswerState; value?: string | boolean };
type GroupDraft = {
  approvalId: string;
  answers: Record<string, GroupDraftAnswer>;
  errors: Record<string, string>;
  lastDecision?: { decisionId: string; version: number; payloadKey: string };
};
let groupDraft: GroupDraft | null = null;

// Remote Hub state is separate from the local room state on purpose: switching
// modes never overwrites selectedId, and a remote room is keyed by
// (hubUrl, nodeId, roomId), not by a bare room id.
let mode: 'local' | 'remote' = 'local';
let remoteStatus: RemoteStatus | null = null;
let remoteNodes: RemoteNode[] = [];
let remoteRooms: RemoteRoom[] = [];
let remoteRoomsNode = '';
let remoteKey = '';
let remoteNodeId = '';
let remoteRoomId = '';
let remoteDetail: RemoteRoomDetail | null = null;
let remoteApprovals: RemoteApproval[] = [];
let remoteInbox: RemoteApproval[] = [];
let remoteInboxPending = 0;
let remoteView: 'chat' | 'tickets' | 'docs' | 'approvals' = 'chat';
let remoteSending = false;
let remoteLoading = false;
let remoteReceiptTimer: number | null = null;
let remoteReceiptCommand = '';
let remoteInboxOpen = false;
let approvalMode: 'local' | 'remote' = 'local';
let approvalRemoteNode = '';
let remoteTicketDetail: RemoteTicket | null = null;
let remoteDocContent: { doc: RemoteDoc; content: string } | null = null;
let remoteDetailLoading = false;
let remoteDetailError = '';
let remoteDetailSeq = 0;
let remoteDocScope: DocScope = 'active';
let remoteDocQuery = '';
let remoteDocsError = '';
let remoteDocsRetryDocId = '';
let remoteCreateDueError = '';
let remoteCreateError = '';
let remoteCreateSaving = false;
type RemoteDetailDueDraft = {
  ticketId: string;
  date: string;
  hour: string;
  touched: boolean;
};
let remoteDetailDueDraft: RemoteDetailDueDraft | null = null;
let remoteDetailDueError = '';
let remoteDetailDueErrorTicketId = '';
let remoteDetailSaving = false;
let remoteDetailActionError = '';
type RemoteDetailDueUi = {
  date: HTMLInputElement;
  hour: HTMLSelectElement;
  clear: HTMLButtonElement;
  help: HTMLParagraphElement;
  error: HTMLParagraphElement;
};
let remoteDetailDueUi: RemoteDetailDueUi | null = null;
let remoteConfirmAction: (() => Promise<void>) | null = null;
let remoteConfirmExpected = '';
let remoteSettingsReplace = '';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function errorMessage(error: unknown): string {
  return safePanelText(error instanceof Error ? error.message : String(error));
}

function toastError(error: unknown): void {
  showBanner(errorMessage(error), 'error', () => { void boot(); });
}

function showBanner(message: string, tone: 'warning' | 'error' | 'success' = 'warning', retry?: () => void): void {
  if (bannerTimer) {
    window.clearTimeout(bannerTimer);
    bannerTimer = null;
  }
  const text = document.createElement('span');
  text.className = 'banner-text';
  text.textContent = message;
  banner.replaceChildren(text);
  if (retry) {
    const button = document.createElement('button');
    button.className = 'link-btn';
    button.textContent = 'Retry';
    button.addEventListener('click', retry);
    banner.append(button);
  }
  banner.dataset.tone = tone;
  banner.classList.remove('hidden');
  if (tone !== 'error') {
    bannerTimer = window.setTimeout(() => hideBanner(), tone === 'success' ? 4_000 : 12_000);
  }
}

function hideBanner(): void {
  banner.classList.add('hidden');
  banner.replaceChildren();
  if (bannerTimer) {
    window.clearTimeout(bannerTimer);
    bannerTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Queue chip, room banner and the human "Wake now" button
//
// The panel HTML and stylesheet belong to the released package, so this block
// creates its elements and its small style sheet from the panel script itself.
// The chip is always in the room header; the banner sits above the message
// feed (never a toast over it); neither moves the scroll position on its own.

const wakeStyleEl = document.createElement('style');
wakeStyleEl.textContent = `
.wake-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 44px;
  min-width: 44px;
  height: auto;
  padding: 0 12px;
  border: 1px solid color-mix(in oklab, var(--oc-warning, #d69e2e) 50%, transparent);
  border-radius: 999px;
  background: color-mix(in oklab, var(--oc-warning, #d69e2e) 15%, transparent);
  color: var(--oc-fg, inherit);
  font: inherit;
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
}
.wake-chip:hover { background: color-mix(in oklab, var(--oc-warning, #d69e2e) 24%, transparent); }
.wake-chip:focus-visible { outline: 2px solid var(--oc-focus, #0969da); outline-offset: 2px; }
.wake-panel {
  margin-top: 6px;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  border: 1px solid color-mix(in oklab, var(--oc-warning, #d69e2e) 40%, transparent);
  border-radius: var(--oc-radius, 8px);
  background: color-mix(in oklab, var(--oc-warning, #d69e2e) 8%, transparent);
}
.wake-entry { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.wake-entry-info { min-width: 0; font-size: 0.75rem; color: var(--oc-fg, inherit); }
.wake-entry-info b { font-weight: 600; }
.wake-event-chip {
  display: inline-block;
  margin-right: 5px;
  padding: 1px 6px;
  border: 1px solid color-mix(in oklab, var(--oc-info, #2f6fed) 55%, transparent);
  border-radius: 999px;
  background: color-mix(in oklab, var(--oc-info, #2f6fed) 14%, transparent);
  font-size: 0.6875rem;
  font-weight: 600;
  white-space: nowrap;
}
.wake-now {
  min-height: 44px;
  min-width: 44px;
  padding: 0 14px;
  border: 1px solid color-mix(in oklab, var(--oc-warning, #d69e2e) 65%, transparent);
  border-radius: 8px;
  background: color-mix(in oklab, var(--oc-warning, #d69e2e) 22%, transparent);
  color: var(--oc-fg, inherit);
  font: inherit;
  font-size: 0.8125rem;
  font-weight: 600;
  cursor: pointer;
}
.wake-now:disabled { opacity: 0.6; cursor: progress; }
.wake-now:focus-visible { outline: 2px solid var(--oc-focus, #0969da); outline-offset: 2px; }
.wake-banner {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin: 0;
  padding: 7px 10px;
  border-left: 3px solid var(--oc-warning, #d69e2e);
  background: color-mix(in oklab, var(--oc-warning, #d69e2e) 12%, transparent);
  font-size: 0.8125rem;
}
.wake-banner-text { flex: 1 1 auto; min-width: 0; }
.wake-status {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 10px;
  margin: 0;
  padding: 7px 10px;
  border-left: 3px solid var(--oc-focus, #0969da);
  background: color-mix(in oklab, var(--oc-focus, #0969da) 10%, transparent);
  font-size: 0.8125rem;
}
.wake-status[data-phase="success"] {
  border-left-color: var(--oc-success, #2f9e5f);
  background: color-mix(in oklab, var(--oc-success, #2f9e5f) 12%, transparent);
}
.wake-status[data-phase="queued"] {
  border-left-color: var(--oc-warning, #d69e2e);
  background: color-mix(in oklab, var(--oc-warning, #d69e2e) 13%, transparent);
}
.wake-status[data-phase="failed"] {
  border-left-color: var(--oc-error, #e5484d);
  background: color-mix(in oklab, var(--oc-error, #e5484d) 12%, transparent);
}
.wake-status-text { flex: 1 1 auto; min-width: 0; }
.wake-status-counter { flex: 0 0 auto; font-variant-numeric: tabular-nums; opacity: 0.9; }
.wake-status-extra { display: contents; }
.wake-status-next { flex: 1 1 100%; font-size: 0.75rem; opacity: 0.9; }
.wake-busy {
  flex: 0 0 auto;
  margin: 0;
  padding: 5px 10px;
  border-left: 3px solid var(--oc-warning, #d69e2e);
  background: color-mix(in oklab, var(--oc-warning, #d69e2e) 10%, transparent);
  font-size: 0.75rem;
  color: var(--oc-fg, inherit);
}
.wake-status-detail { flex: 1 1 100%; font-size: 0.75rem; }
.wake-status-detail summary { cursor: pointer; opacity: 0.9; }
.wake-status-detail pre {
  margin: 4px 0 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--oc-muted-surface, rgba(127, 127, 127, 0.1));
  font: inherit;
  font-family: var(--oc-mono, ui-monospace, monospace);
  font-size: 0.6875rem;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.wake-chip[data-running="true"],
.wake-now[data-running="true"] {
  border-color: var(--oc-border, #d0d7de);
  background: var(--oc-hover, #f6f8fa);
  color: var(--oc-fg, inherit);
  cursor: progress;
}
.msg.system.notice { align-items: stretch; }
.msg.system.notice .text {
  padding: 7px 10px;
  border-left: 3px solid var(--oc-warning, #d69e2e);
  border-radius: 6px;
  background: color-mix(in oklab, var(--oc-warning, #d69e2e) 13%, transparent);
  color: var(--oc-fg, inherit);
  font-size: 0.75rem;
  text-align: left;
}
/* Wake quota badge and detail sheet (#31) ---------------------------------- */
.quota-bar {
  display: flex;
  flex-direction: column;
  gap: 4px;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  margin-top: 6px;
  padding: 4px 8px;
  border-left: 3px solid var(--oc-border, rgba(127, 127, 127, 0.35));
  border-radius: 6px;
  background: color-mix(in oklab, var(--oc-fg, #1f2328) 3%, transparent);
  color: var(--oc-fg, inherit);
  font-size: 0.75rem;
  line-height: 1.4;
}
.quota-bar[data-level="warn"] {
  border-left-color: var(--oc-warning, #d69e2e);
  background: color-mix(in oklab, var(--oc-warning, #d69e2e) 10%, transparent);
}
.quota-bar[data-level="full"],
.quota-bar[data-level="host-limit"] {
  border-left-color: var(--oc-error, #d64545);
  background: color-mix(in oklab, var(--oc-error, #d64545) 9%, transparent);
}
.quota-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  min-width: 0;
}
.quota-badge-text {
  flex: 1 1 220px;
  min-width: 0;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.quota-state {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--oc-border, rgba(127, 127, 127, 0.35));
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 600;
  white-space: nowrap;
}
.quota-state[data-level="warn"] {
  color: var(--oc-warning, #b7791f);
  border-color: color-mix(in oklab, var(--oc-warning, #d69e2e) 55%, transparent);
  background: color-mix(in oklab, var(--oc-warning, #d69e2e) 14%, transparent);
}
.quota-state[data-level="full"],
.quota-state[data-level="host-limit"] {
  color: var(--oc-error, #c53030);
  border-color: color-mix(in oklab, var(--oc-error, #d64545) 55%, transparent);
  background: color-mix(in oklab, var(--oc-error, #d64545) 14%, transparent);
}
.quota-details-btn {
  flex: 0 0 auto;
  min-height: 44px;
  min-width: 44px;
  padding: 0 12px;
  border: 1px solid var(--oc-border, rgba(127, 127, 127, 0.35));
  border-radius: 8px;
  background: var(--oc-elevated, transparent);
  color: inherit;
  font: inherit;
  font-size: 0.75rem;
  font-weight: 600;
  cursor: pointer;
}
.quota-details-btn:hover { background: var(--oc-hover, rgba(127, 127, 127, 0.12)); }
.quota-details-btn:focus-visible,
.quota-dialog-close:focus-visible {
  outline: 2px solid var(--oc-focus, #0969da);
  outline-offset: 2px;
}
.quota-guidance {
  margin: 0;
  font-size: 0.75rem;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.quota-layer {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(0, 0, 0, 0.18);
}
.quota-dialog {
  position: fixed;
  display: flex;
  flex-direction: column;
  width: 380px;
  max-height: 70vh;
  border: 1px solid var(--oc-border, rgba(127, 127, 127, 0.28));
  border-radius: 10px;
  background: var(--oc-elevated, var(--oc-bg, Canvas));
  color: var(--oc-fg, #1f2328);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  overflow: hidden;
  outline: none;
}
.quota-dialog.is-sheet {
  left: 0;
  right: 0;
  bottom: 0;
  top: auto;
  width: auto;
  max-height: 70vh;
  border-radius: 12px 12px 0 0;
}
.quota-dialog-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 8px 8px 16px;
}
.quota-dialog-title {
  flex: 1 1 auto;
  margin: 0;
  font-size: 0.95rem;
  font-weight: 600;
}
.quota-dialog-close {
  flex: 0 0 44px;
  width: 44px;
  height: 44px;
  min-width: 44px;
  min-height: 44px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 1.25rem;
  line-height: 1;
  cursor: pointer;
}
.quota-dialog-close:hover { background: var(--oc-hover, rgba(127, 127, 127, 0.12)); }
.quota-dialog-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 0 16px 16px;
  font-size: 0.8125rem;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.quota-detail-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  padding: 7px 0;
  border-top: 1px solid var(--oc-border, rgba(127, 127, 127, 0.2));
}
.quota-detail-label {
  flex: 0 0 104px;
  max-width: 100%;
  color: var(--oc-muted, rgba(127, 127, 127, 0.95));
  font-size: 0.75rem;
}
.quota-detail-value {
  flex: 1 1 180px;
  min-width: 0;
  font-variant-numeric: tabular-nums;
}
.quota-detail-limit {
  margin: 10px 0 0;
  padding: 8px 10px;
  border-left: 3px solid var(--oc-warning, #d69e2e);
  border-radius: 6px;
  background: color-mix(in oklab, var(--oc-warning, #d69e2e) 12%, transparent);
  font-size: 0.8125rem;
}
.quota-detail-limit[data-tone="error"] {
  border-left-color: var(--oc-error, #d64545);
  background: color-mix(in oklab, var(--oc-error, #d64545) 10%, transparent);
}
.quota-detail-guidance {
  margin: 10px 0 0;
  font-size: 0.75rem;
  line-height: 1.45;
  color: var(--oc-muted, rgba(127, 127, 127, 0.95));
}
.status-quota-guidance {
  margin: 12px 0 0;
  padding-top: 8px;
  border-top: 1px solid var(--oc-border, rgba(127, 127, 127, 0.22));
  font-size: 0.75rem;
  line-height: 1.45;
  color: var(--oc-muted, rgba(127, 127, 127, 0.95));
  overflow-wrap: anywhere;
}
@media (max-width: 520px) {
  .quota-detail-label { flex-basis: 100%; }
}
`;
document.head.append(wakeStyleEl);

const chatHeadEl = document.querySelector<HTMLDivElement>('.chat-head');
const headActionsEl = document.querySelector<HTMLDivElement>('.head-actions');
const wakeChipEl = document.createElement('button');
wakeChipEl.type = 'button';
wakeChipEl.className = 'wake-chip hidden';
wakeChipEl.setAttribute('aria-expanded', 'false');
wakeChipEl.setAttribute('aria-label', 'Queued wakes in this room');
wakeChipEl.addEventListener('click', () => {
  const open = wakeChipEl.getAttribute('aria-expanded') === 'true';
  wakeChipEl.setAttribute('aria-expanded', String(!open));
  wakePanelEl.classList.toggle('hidden', open);
});
headActionsEl?.append(wakeChipEl);

const wakePanelEl = document.createElement('div');
wakePanelEl.className = 'wake-panel hidden';
wakePanelEl.setAttribute('role', 'group');
wakePanelEl.setAttribute('aria-label', 'Queued wakes');
chatHeadEl?.append(wakePanelEl);

const wakeBannerEl = document.createElement('div');
wakeBannerEl.className = 'wake-banner hidden';
// No live role here: the banner holds the per-second button clock. The static
// receipt sentence below is the only live region for a Wake now run.
viewChatEl.prepend(wakeBannerEl);

// Result of the last Wake now click, kept next to the queue banner. It is a
// stable node on purpose: refreshState rebuilds the banner and the wake panel,
// and the receipt must survive that rebuild instead of vanishing with them.
// Only the static sentence lives in the live region. The visible elapsed
// counter is a sibling with aria-hidden, so a 1 s tick never re-announces the
// whole receipt to a screen reader.
const wakeStatusEl = document.createElement('div');
wakeStatusEl.className = 'wake-status hidden';
const wakeStatusLiveEl = document.createElement('span');
wakeStatusLiveEl.className = 'wake-status-text';
wakeStatusLiveEl.setAttribute('role', 'status');
wakeStatusLiveEl.setAttribute('aria-live', 'polite');
const wakeStatusCounterEl = document.createElement('span');
wakeStatusCounterEl.className = 'wake-status-counter';
wakeStatusCounterEl.setAttribute('aria-hidden', 'true');
const wakeStatusExtraEl = document.createElement('span');
wakeStatusExtraEl.className = 'wake-status-extra';
wakeStatusEl.append(wakeStatusLiveEl, wakeStatusCounterEl, wakeStatusExtraEl);
wakeBannerEl.after(wakeStatusEl);

// The duplicate-click hint stays beside the receipt, not in a top banner.
const wakeBusyEl = document.createElement('div');
wakeBusyEl.className = 'wake-busy hidden';
wakeBusyEl.setAttribute('aria-hidden', 'true');
wakeStatusEl.after(wakeBusyEl);

// Wake quota badge (#31): read-only count line plus a separate 44x44 details
// button. It sits below the room title so 1280 shows one compact row and 480
// can wrap without pushing the wake banner over Wake now. No live region here:
// the counts must not be re-announced on every state poll.
const quotaBarEl = document.createElement('div');
quotaBarEl.className = 'quota-bar hidden';
quotaBarEl.dataset.level = 'ok';
const quotaHeadEl = document.createElement('div');
quotaHeadEl.className = 'quota-head';
const quotaBadgeTextEl = document.createElement('span');
quotaBadgeTextEl.className = 'quota-badge-text';
const quotaStateEl = document.createElement('span');
quotaStateEl.className = 'quota-state hidden';
const quotaDetailsBtn = document.createElement('button');
quotaDetailsBtn.type = 'button';
quotaDetailsBtn.className = 'quota-details-btn';
quotaDetailsBtn.textContent = '额度详情';
quotaDetailsBtn.setAttribute('aria-haspopup', 'dialog');
quotaDetailsBtn.setAttribute('aria-controls', 'quota-dialog');
quotaDetailsBtn.setAttribute('aria-expanded', 'false');
quotaDetailsBtn.setAttribute('aria-label', '查看唤醒额度详情');
const quotaGuidanceEl = document.createElement('p');
quotaGuidanceEl.className = 'quota-guidance hidden';
quotaHeadEl.append(quotaBadgeTextEl, quotaStateEl, quotaDetailsBtn);
quotaBarEl.append(quotaHeadEl, quotaGuidanceEl);
const roomTitleEl = chatHeadEl?.querySelector('.room-title');
if (roomTitleEl) roomTitleEl.after(quotaBarEl);
else chatHeadEl?.prepend(quotaBarEl);

const quotaLayerEl = document.createElement('div');
quotaLayerEl.id = 'quota-layer';
quotaLayerEl.className = 'quota-layer hidden';
const quotaDialogEl = document.createElement('div');
quotaDialogEl.id = 'quota-dialog';
quotaDialogEl.className = 'quota-dialog';
quotaDialogEl.setAttribute('role', 'dialog');
quotaDialogEl.setAttribute('aria-modal', 'true');
quotaDialogEl.setAttribute('aria-labelledby', 'quota-dialog-title');
quotaDialogEl.tabIndex = -1;
const quotaDialogHeadEl = document.createElement('div');
quotaDialogHeadEl.className = 'quota-dialog-head';
const quotaDialogTitleEl = document.createElement('h2');
quotaDialogTitleEl.id = 'quota-dialog-title';
quotaDialogTitleEl.className = 'quota-dialog-title';
quotaDialogTitleEl.textContent = '唤醒额度';
const quotaDialogStateEl = document.createElement('span');
quotaDialogStateEl.className = 'quota-state hidden';
const quotaDialogCloseEl = document.createElement('button');
quotaDialogCloseEl.type = 'button';
quotaDialogCloseEl.className = 'quota-dialog-close';
quotaDialogCloseEl.setAttribute('aria-label', '关闭唤醒额度详情');
quotaDialogCloseEl.textContent = '×';
quotaDialogHeadEl.append(quotaDialogTitleEl, quotaDialogStateEl, quotaDialogCloseEl);
const quotaDialogBodyEl = document.createElement('div');
quotaDialogBodyEl.className = 'quota-dialog-body';
quotaDialogEl.append(quotaDialogHeadEl, quotaDialogBodyEl);
quotaLayerEl.append(quotaDialogEl);
const quotaHostEl = document.querySelector<HTMLDivElement>('.app') ?? document.body;
quotaHostEl.append(quotaLayerEl);
let quotaDetailOpen = false;
let quotaReturnFocus: HTMLElement | null = null;

quotaDetailsBtn.addEventListener('click', () => openQuotaDetails());
quotaDialogCloseEl.addEventListener('click', () => closeQuotaDetails());
quotaLayerEl.addEventListener('click', (event) => {
  if (event.target === quotaLayerEl) closeQuotaDetails();
});
quotaDialogEl.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeQuotaDetails();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusables = Array.from(quotaDialogEl.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )).filter((node) => node.offsetParent !== null);
  if (!focusables.length) {
    event.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !quotaDialogEl.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !quotaDialogEl.contains(active))) {
    event.preventDefault();
    first.focus();
  }
});

// Remember the last queue size per room so the panel can say "队列已清" once,
// when a room goes from queued to empty.
const lastWakeCounts = new Map<string, number>();

// A manual click already gets an inline receipt and the audit message, so the
// top banner is suppressed for the room whose queue that click cleared. The
// flag is room-level and survives refreshState; a later background clear in
// the same room still announces itself.
const suppressWakeClearBanner = new Set<string>();

// A click must always answer in the panel, even when the service is slow or
// the host channel never answers. 20 s is above the service's 12 s receipt
// window, so a normal delivery fits; a click that exceeds it says so instead
// of spinning forever.
const WAKE_NOW_TIMEOUT_MS = 20_000;
const WAKE_RECEIPT_TIMEOUT_S = 12;
const WAKE_SUCCESS_TTL_MS = 10_000;
const WAKE_FEEDBACK_TTL_MS = 45_000;
const WAKE_FAILURE_NEXT = '点唤醒条的 Wake now 重试；若仍失败请联系服务管理员检查 rooms 服务日志。';

class WakeNowTimeoutError extends Error {
  readonly code = 'WAKE_UI_TIMEOUT';

  constructor(ms: number) {
    super(`the rooms service did not answer within ${Math.round(ms / 1000)} s`);
    this.name = 'WakeNowTimeoutError';
  }
}

type WakeFeedbackPhase = 'running' | 'success' | 'queued' | 'failed';

type WakeFeedback = {
  roomId: string;
  sessionId: string;
  label: string;
  phase: WakeFeedbackPhase;
  text: string;
  next?: string;
  // The number of mentions this click covers. The running banner says
  // "正在唤醒 N 条提及…", and the chip and every room button follow it.
  count: number;
  // Raw code/message for the collapsed 技术详情 block. Never session content.
  detail?: string;
  startedAt: number;
  at: number;
};

// One click at a time. A second click gets a visible hint instead of being
// swallowed by a disabled button or a silent `return`.
type WakeAction = { roomId: string; sessionId: string; startedAt: number };

const wakeFeedback = new Map<string, WakeFeedback>();
let wakeAction: WakeAction | null = null;
let wakeFeedbackTimer: number | null = null;
let wakeTicker: number | null = null;
let wakeLiveKey = '';
let wakeBusyTimer: number | null = null;
let wakeBusyTicker: number | null = null;

// Why a member's mentions are waiting. The service emits wake-skipped with a
// reason (room-budget / *-budget / recipient-limit); /state only carries the
// pending rows, so the panel remembers the latest reason per room+session.
type WakeReasonRecord = { reason: string; at: number; resetAt?: number };
const wakeReasonByKey = new Map<string, WakeReasonRecord>();
const WAKE_REASON_TTL_MS = 120 * 60_000;
let statusTicker: number | null = null;

function formatWakeClock(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
}

function roomWakeEntries(roomId: string): WakePending[] {
  return (state?.wake?.pending ?? []).filter((entry) => entry.roomId === roomId);
}

function isForcePoolFull(): boolean {
  const wake = state?.wake;
  return Boolean(wake && wake.force.used >= wake.force.limit);
}

function pruneWakeReasons(): void {
  if (!wakeReasonByKey.size) return;
  const pending = state?.wake?.pending ?? [];
  const live = new Set(pending.map((entry) => `${entry.roomId}|${entry.sessionId}`));
  for (const key of [...wakeReasonByKey.keys()]) {
    if (!live.has(key)) wakeReasonByKey.delete(key);
  }
}

function hostPromptView(): HostPromptView | null {
  const wake = state?.wake;
  if (!wake) return null;
  const quota = wake.quota?.hostPrompt;
  const live = wake.hostPrompt;
  const limit = normalizeHostLimit(quota?.limit ?? live?.limit ?? wake.limits?.hostPromptLimit);
  const rawUsed = Number(quota?.used ?? live?.used ?? 0);
  return {
    used: Number.isFinite(rawUsed) && rawUsed > 0 ? rawUsed : 0,
    limit,
    windowMs: quota?.windowMs ?? live?.windowMs,
    nextAt: quota?.nextAt ?? live?.nextAt ?? null,
    resetAt: quota?.resetAt ?? live?.resetAt ?? null,
    limited: quota?.limited ?? live?.limited ?? false,
    observedLimitAt: quota?.observedLimitAt ?? live?.observedLimitAt ?? null,
  };
}

function hostPromptLimit(): number {
  return hostPromptView()?.limit ?? normalizeHostLimit(0);
}

function wakeReasonFor(roomId: string, sessionId: string, entry: WakePending): string | null {
  // T2 persists the reason on each pending row; for older state files the live
  // wake-skipped event cache is the only source. Never guess.
  if (typeof entry?.reason === 'string' && entry.reason) return entry.reason;
  const cached = wakeReasonByKey.get(`${roomId}|${sessionId}`);
  if (cached && Date.now() - cached.at < WAKE_REASON_TTL_MS) return cached.reason;
  return null;
}

function recordWakeReason(payload: {
  reason?: unknown;
  kind?: unknown;
  resetAt?: unknown;
  nextAt?: unknown;
  rooms?: unknown;
  sessions?: unknown;
  roomId?: unknown;
  sessionId?: unknown;
} | null): void {
  const reason = typeof payload?.reason === 'string' ? payload.reason : '';
  if (!reason) return;
  const resetAt = Number(payload?.nextAt ?? payload?.resetAt);
  const rooms = Array.isArray(payload?.rooms)
    ? payload.rooms.filter((value): value is string => typeof value === 'string' && Boolean(value))
    : typeof payload?.roomId === 'string' && payload.roomId
      ? [payload.roomId]
      : [];
  const sessions = Array.isArray(payload?.sessions)
    ? payload.sessions.filter((value): value is string => typeof value === 'string' && Boolean(value))
    : typeof payload?.sessionId === 'string' && payload.sessionId
      ? [payload.sessionId]
      : [];
  const record: WakeReasonRecord = {
    reason,
    at: Date.now(),
    ...(Number.isFinite(resetAt) && resetAt > 0 ? { resetAt } : {}),
  };
  for (const roomId of rooms) {
    for (const sessionId of sessions) wakeReasonByKey.set(`${roomId}|${sessionId}`, record);
  }
  if (!rooms.length && typeof payload?.sessionId === 'string' && payload.sessionId) {
    for (const entry of state?.wake?.pending ?? []) {
      if (entry.sessionId === payload.sessionId) {
        wakeReasonByKey.set(`${entry.roomId}|${entry.sessionId}`, record);
      }
    }
  }
}

function isWakingFor(roomId: string, sessionId: string): boolean {
  if (!wakeAction || wakeAction.roomId !== roomId) return false;
  if (wakeAction.sessionId !== '*' && wakeAction.sessionId !== sessionId) return false;
  return wakeFeedback.get(roomId)?.phase === 'running';
}

function wakePoolSummary(): string {
  return exhaustedWakePoolSummary(state?.wake);
}

type RoomQuotaView = QuotaViewInput & {
  roomId: string;
};

function quotaViewFor(roomId: string): RoomQuotaView | null {
  const wake = state?.wake;
  if (!wake) return null;
  const host = hostPromptView();
  const quota = wake.quota;
  const hostLimit = normalizeHostLimit(host?.limit ?? quota?.hostPrompt?.limit ?? wake.limits?.hostPromptLimit);
  const hostUsed = Math.max(0, Number(host?.used ?? quota?.hostPrompt?.used ?? 0) || 0);
  const quotaRoom = quota?.rooms?.[roomId];
  const entries = roomWakeEntries(roomId);
  const entryTotal = entries.reduce((sum, entry) => sum + Math.max(0, entry.count), 0);
  const queued = Math.max(0, entryTotal || Number(quotaRoom?.queued?.mentions) || 0);
  const queuedReason = entries
    .map((entry) => wakeReasonFor(roomId, entry.sessionId, entry))
    .find((reason) => Boolean(reason))
    ?? (queued > 0 ? quotaRoom?.queued?.reasons?.[0] ?? null : null);
  const hostReason = queuedReason === 'host-limit';
  const hostLimited = Boolean(
    host?.limited
    || quota?.hostPrompt?.limited
    || quota?.queued?.hostLimited
    || hostReason
    || (hostLimit > 0 && hostUsed >= hostLimit),
  );
  const entryNext = entries
    .map((entry) => Number(entry.nextAt))
    .filter((value) => Number.isFinite(value) && value > 0);
  const hostNextAt = positiveTime(host?.nextAt ?? quota?.hostPrompt?.nextAt);
  const hostResetAt = positiveTime(host?.resetAt ?? quota?.hostPrompt?.resetAt);
  const queuedNextAt = entryNext.length
    ? Math.min(...entryNext)
    : positiveTime(quotaRoom?.queued?.nextAt ?? quota?.queued?.nextAt);
  const roomUsed = Math.max(0, Number(quotaRoom?.agent?.used ?? wake.agentRooms?.used?.[roomId] ?? 0) || 0);
  const roomLimit = Math.max(0, Number(
    quotaRoom?.agent?.limit ?? wake.agentRooms?.limit ?? wake.limits?.roomLimit ?? 0,
  ) || 0);
  return {
    roomId,
    hostUsed,
    hostLimit,
    agentUsed: Math.max(0, Number(quota?.pools?.agent?.used ?? wake.agent.used) || 0),
    agentLimit: Math.max(0, Number(quota?.pools?.agent?.limit ?? wake.agent.limit) || 0),
    humanUsed: Math.max(0, Number(quota?.pools?.human?.used ?? wake.human.used) || 0),
    humanLimit: Math.max(0, Number(quota?.pools?.human?.limit ?? wake.human.limit) || 0),
    forceUsed: Math.max(0, Number(quota?.pools?.force?.used ?? wake.force.used) || 0),
    forceLimit: Math.max(0, Number(quota?.pools?.force?.limit ?? wake.force.limit) || 0),
    roomUsed,
    roomLimit,
    warnPercent: quotaWarnPercent(quota?.warnPercent ?? wake.limits?.quotaWarnPercent),
    limited: hostLimited,
    overallLevel: quota?.overallLevel ?? null,
    queued,
    hostNextAt,
    hostResetAt,
    queuedNextAt,
    queuedReason,
  };
}

function positiveTime(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function wakeEntryLabel(entry: WakePending): string {
  const title = sessionTitle(entry.sessionId);
  return title ? `${title} (@${entry.handle})` : `@${entry.handle}`;
}

function wakeReasonText(reason?: string | null): string {
  switch (reason) {
    case 'host-limit': return hostLimitReasonText(hostPromptLimit());
    case 'agent-budget': return 'agent 唤醒池已满';
    case 'human-budget': return 'human 唤醒池已满';
    case 'force-budget': return 'force 唤醒池已满';
    case 'room-budget': return '本房额度已满';
    case 'recipient-limit': return '目标的待唤醒提及超过上限';
    case 'send-failed': return '宿主未接受或未能投递唤醒提示';
    case 'in-flight': return '该会话已有一条唤醒提示正在发送';
    case 'unconfirmed': return `宿主已接受提示，但目标 ${WAKE_RECEIPT_TIMEOUT_S} 秒内没有启动`;
    case 'nothing-pending': return '没有待唤醒的提及';
    default: return reason ? `服务端返回 ${reason}` : '服务端没有给出原因';
  }
}

function wakeErrorText(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const status = (error as { status?: unknown } | null)?.status;
  switch (code) {
    case 'WAKE_UI_TIMEOUT':
      return `面板等待超过 ${WAKE_NOW_TIMEOUT_MS / 1000} 秒`;
    case 'HOST_TIMEOUT':
      return `OpenChamber 面板通道超过 ${WAKE_NOW_TIMEOUT_MS / 1000} 秒没有回应`;
    case 'HOST_UNAVAILABLE':
      return 'OpenChamber 没有响应，rooms 服务可能未运行';
    case 'NOT_GRANTED':
    case 'FORBIDDEN':
      return '扩展未获授权发送唤醒';
    case 'SESSION_NOT_FOUND':
      return '目标会话已不存在';
    default:
      break;
  }
  if (status === 401) return '服务令牌无效（401）';
  if (status === 403) return '扩展未获授权（403）';
  if (status === 404) return '房间已不存在（404）';
  if (status === 400) return '目标会话不是该房间成员（400）';
  if (status === 500) return 'rooms 服务内部错误（500）';
  return errorMessage(error) || '未知错误';
}

function wakeFeedbackElapsed(feedback: WakeFeedback): number {
  return Math.max(0, Math.round((Date.now() - feedback.startedAt) / 1000));
}

function wakeFailureCategory(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const status = Number((error as { status?: unknown } | null)?.status);
  if (Number.isFinite(status) && status >= 400) return String(status);
  if (code === 'WAKE_UI_TIMEOUT' || code === 'HOST_TIMEOUT') return '超时';
  if (typeof code === 'string' && code) return '宿主未接受';
  return '';
}

function sanitizeWakeDetail(value: string): string {
  return value
    .replace(/(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/g, '$1session')
    .replace(/\br_[A-Za-z0-9_-]+/g, 'room')
    .replace(/\bm_[A-Za-z0-9_-]+/g, 'message');
}

function wakeErrorDetail(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  const status = (error as { status?: unknown } | null)?.status;
  const message = errorMessage(error);
  const parts: string[] = [];
  if (typeof code === 'string' && code) parts.push(code);
  if (status !== undefined && status !== null) parts.push(`HTTP ${String(status)}`);
  if (message) parts.push(message);
  const raw = parts.join(' · ').trim();
  return raw ? sanitizeWakeDetail(raw) : undefined;
}

function wakeFailureText(count: number, category: string): string {
  return category
    ? `${count} 条提及未送达：服务端未确认（${category}）。`
    : `${count} 条提及未送达：服务端未确认送达（未提供原因）。`;
}

// The room-level running override. renderWake owns the idle/queued/failed
// banner, chip and buttons; this function repaints the three of them while a
// manual click is in flight, and renderWake repaints them again once the
// receipt settles.
function paintWakeRuntime(feedback: WakeFeedback | null, roomId: string | null): void {
  const running = Boolean(feedback && roomId && feedback.roomId === roomId && feedback.phase === 'running');
  if (!running) {
    wakeChipEl.removeAttribute('data-running');
    wakeChipEl.removeAttribute('aria-busy');
    wakeBannerEl.removeAttribute('data-running');
    for (const button of document.querySelectorAll<HTMLButtonElement>('.wake-now[data-running="true"]')) {
      button.removeAttribute('data-running');
      button.removeAttribute('aria-busy');
      button.textContent = 'Wake now';
      if (button.dataset.wakeAria) button.setAttribute('aria-label', button.dataset.wakeAria);
    }
    return;
  }
  const elapsed = wakeFeedbackElapsed(feedback!);
  wakeChipEl.classList.remove('hidden');
  wakeChipEl.textContent = '唤醒中';
  wakeChipEl.title = `正在唤醒 ${feedback!.count} 条提及…`;
  wakeChipEl.dataset.running = 'true';
  wakeChipEl.setAttribute('aria-busy', 'true');
  const bannerText = wakeBannerEl.querySelector<HTMLElement>('.wake-banner-text');
  if (bannerText) bannerText.textContent = `正在唤醒 ${feedback!.count} 条提及…`;
  wakeBannerEl.classList.remove('hidden');
  wakeBannerEl.dataset.running = 'true';
  // Every Wake now in the room follows the same clock: the banner's Wake all,
  // the entry buttons and the queue chip must never say "retry" while the
  // click is already running.
  for (const button of document.querySelectorAll<HTMLButtonElement>('.wake-now')) {
    if (button.dataset.wakeRoom !== feedback!.roomId) continue;
    button.textContent = `唤醒中… ${elapsed}s`;
    button.setAttribute('aria-busy', 'true');
    button.dataset.running = 'true';
    // The visible label counts every second; the accessible name stays static
    // so a screen reader does not follow that clock.
    button.setAttribute('aria-label', '唤醒中');
  }
}

function paintWakeFeedback(): void {
  const room = selectedRoom();
  const feedback = room ? wakeFeedback.get(room.id) : null;
  const failed = feedback?.phase === 'failed';
  // E3: failure is assertive (role=alert), every other receipt is polite. The
  // live region only holds the static sentence; the counter is aria-hidden.
  const liveMode = failed ? 'alert' : 'status';
  const liveLabel = failed ? 'assertive' : 'polite';
  if (wakeStatusLiveEl.getAttribute('role') !== liveMode) wakeStatusLiveEl.setAttribute('role', liveMode);
  if (wakeStatusLiveEl.getAttribute('aria-live') !== liveLabel) wakeStatusLiveEl.setAttribute('aria-live', liveLabel);
  if (!feedback) {
    wakeLiveKey = '';
    wakeStatusEl.classList.add('hidden');
    wakeStatusEl.removeAttribute('aria-busy');
    delete wakeStatusEl.dataset.phase;
    wakeStatusLiveEl.textContent = '';
    wakeStatusCounterEl.textContent = '';
    wakeStatusExtraEl.replaceChildren();
    paintWakeRuntime(null, room?.id ?? null);
    return;
  }
  const running = feedback.phase === 'running';
  const elapsed = wakeFeedbackElapsed(feedback);
  wakeStatusEl.dataset.phase = feedback.phase;
  if (running) wakeStatusEl.setAttribute('aria-busy', 'true');
  else wakeStatusEl.removeAttribute('aria-busy');
  // Write the static sentence only when it changes. A per-second tick then
  // updates only the aria-hidden counter, so the live region is not re-read.
  const liveKey = `${feedback.roomId}|${feedback.phase}|${feedback.text}`;
  if (liveKey !== wakeLiveKey) {
    wakeLiveKey = liveKey;
    wakeStatusLiveEl.textContent = feedback.text;
  }
  wakeStatusCounterEl.textContent = running
    ? `（已等待 ${elapsed} 秒，最长 ${WAKE_NOW_TIMEOUT_MS / 1000} 秒）`
    : '';
  wakeStatusExtraEl.replaceChildren();
  if (!running && feedback.next) {
    const next = document.createElement('span');
    next.className = 'wake-status-next';
    next.textContent = feedback.next;
    wakeStatusExtraEl.append(next);
  }
  if (!running && feedback.detail) {
    // Collapsed by default, textContent only, and already stripped of session
    // and room IDs by wakeErrorDetail.
    const details = document.createElement('details');
    details.className = 'wake-status-detail';
    const summary = document.createElement('summary');
    summary.textContent = '技术详情';
    const pre = document.createElement('pre');
    pre.textContent = feedback.detail;
    details.append(summary, pre);
    wakeStatusExtraEl.append(details);
  }
  wakeStatusEl.classList.remove('hidden');
  paintWakeRuntime(feedback, room?.id ?? null);
}

function setWakeFeedback(feedback: Omit<WakeFeedback, 'at'>): void {
  wakeFeedback.set(feedback.roomId, { ...feedback, at: Date.now() });
  paintWakeFeedback();
  refreshStatusUi();
  if (wakeFeedbackTimer) {
    window.clearTimeout(wakeFeedbackTimer);
    wakeFeedbackTimer = null;
  }
  if (feedback.phase !== 'running') {
    wakeFeedbackTimer = window.setTimeout(() => {
      wakeFeedbackTimer = null;
      wakeFeedback.delete(feedback.roomId);
      paintWakeFeedback();
      refreshStatusUi();
    }, feedback.phase === 'success' ? WAKE_SUCCESS_TTL_MS : WAKE_FEEDBACK_TTL_MS);
  }
}

function startWakeTicker(): void {
  if (wakeTicker) return;
  wakeTicker = window.setInterval(() => {
    paintWakeFeedback();
    if (!wakeAction) stopWakeTicker();
  }, 1_000);
}

function stopWakeTicker(): void {
  if (!wakeTicker) return;
  window.clearInterval(wakeTicker);
  wakeTicker = null;
}

function clearWakeBusyHint(): void {
  if (wakeBusyTimer) {
    window.clearTimeout(wakeBusyTimer);
    wakeBusyTimer = null;
  }
  if (wakeBusyTicker) {
    window.clearInterval(wakeBusyTicker);
    wakeBusyTicker = null;
  }
  wakeBusyEl.classList.add('hidden');
  wakeBusyEl.textContent = '';
}

function wakeBusyHint(): void {
  // A duplicate click answers next to the receipt, not in the top banner. One
  // element, one timer: repeated clicks replace the text instead of stacking.
  clearWakeBusyHint();
  const update = (): void => {
    if (!wakeAction) {
      clearWakeBusyHint();
      return;
    }
    const remaining = Math.max(
      0,
      Math.ceil((WAKE_NOW_TIMEOUT_MS - (Date.now() - wakeAction.startedAt)) / 1000),
    );
    wakeBusyEl.textContent = `正在唤醒，请稍候（剩余 ${remaining}s）`;
    wakeBusyEl.classList.remove('hidden');
  };
  update();
  wakeBusyTicker = window.setInterval(update, 1_000);
  wakeBusyTimer = window.setTimeout(() => clearWakeBusyHint(), 5_000);
}

type WakeNowAnswer = {
  ok?: boolean;
  delivered?: number;
  queued?: number;
  reason?: string | null;
  resetAt?: number;
  nextAt?: number | null;
  hostPrompt?: { used?: number; limit?: number } | null;
  message?: string | null;
};

function hostLimitAnswerNumbers(answer?: WakeNowAnswer | null): { used: number; limit: number; nextAt: number | null } {
  const current = hostPromptView();
  const answerHost = answer?.hostPrompt;
  const rawUsed = Number(answerHost?.used ?? current?.used ?? 0);
  const rawLimit = Number(answerHost?.limit ?? current?.limit ?? 0);
  const answerNext = Number(answer?.nextAt ?? answer?.resetAt);
  const nextAt = Number.isFinite(answerNext) && answerNext > 0
    ? answerNext
    : (current?.nextAt ?? current?.resetAt ?? null);
  return {
    used: Number.isFinite(rawUsed) && rawUsed > 0 ? rawUsed : 0,
    limit: Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 0,
    nextAt: typeof nextAt === 'number' && Number.isFinite(nextAt) && nextAt > 0 ? nextAt : null,
  };
}

function settleWakeAnswer(
  roomId: string,
  sessionId: string,
  label: string,
  answer: WakeNowAnswer,
  fallbackCount: number,
): void {
  const delivered = Math.max(0, answer.delivered ?? 0);
  const queued = Math.max(0, answer.queued ?? fallbackCount);
  const reset = answer.resetAt ? formatWakeClock(answer.resetAt) : '';
  if (delivered > 0) {
    setWakeFeedback({
      roomId,
      sessionId,
      label,
      phase: 'success',
      count: fallbackCount,
      startedAt: Date.now(),
      text: `已唤醒 ${label}：${delivered} 条提及已送达目标会话。`,
      next: '无需再点 Wake now；目标会话会在房间里回复。',
    });
    return;
  }
  if (queued > 0) {
    const reason = answer.reason ?? null;
    if (reason === 'host-limit') {
      // Host rate limiting is a queue wait, not a delivery failure (M4 #13).
      // The service already refunded the force slot and kept the pending rows.
      const host = hostLimitAnswerNumbers(answer);
      const when = host.nextAt ? formatWakeClock(host.nextAt) : '稍后';
      recordWakeReason({ reason: 'host-limit', resetAt: host.nextAt ?? undefined, rooms: [roomId], sessions: [sessionId] });
      setWakeFeedback({
        roomId,
        sessionId,
        label,
        phase: 'queued',
        count: queued,
        startedAt: Date.now(),
        text: hostLimitSettleText(label, queued, host.used, host.limit, when),
        next: HOST_LIMIT_SETTLE_NEXT,
      });
      return;
    }
    if (reason === 'send-failed') {
      suppressWakeClearBanner.delete(roomId);
      const raw = [answer.reason, answer.message].filter((part) => part).join(' · ');
      setWakeFeedback({
        roomId,
        sessionId,
        label,
        phase: 'failed',
        count: queued,
        startedAt: Date.now(),
        text: wakeFailureText(queued, '宿主未接受'),
        detail: raw ? sanitizeWakeDetail(raw) : undefined,
        next: WAKE_FAILURE_NEXT,
      });
      return;
    }
    if (reason === 'recipient-limit') {
      setWakeFeedback({
        roomId,
        sessionId,
        label,
        phase: 'queued',
        count: queued,
        startedAt: Date.now(),
        text: `超过单条消息的目标上限，${queued} 个提及未排队；请拆分消息或分别提及后重发。`,
        next: '这不是已送达。',
      });
      return;
    }
    if (reason === 'unconfirmed') {
      setWakeFeedback({
        roomId,
        sessionId,
        label,
        phase: 'queued',
        count: queued,
        startedAt: Date.now(),
        text: `${queued} 条提及尚未确认（宿主已接受，目标 ${WAKE_RECEIPT_TIMEOUT_S} 秒内未启动）；队列仍有 ${queued} 条。`,
        next: '可能仍在处理，先别重复发。',
      });
    } else {
      setWakeFeedback({
        roomId,
        sessionId,
        label,
        phase: 'queued',
        count: queued,
        startedAt: Date.now(),
        text: `${label} 的 ${queued} 条提及仍在队列：${wakeReasonText(reason)}${reset ? `，最早 ${reset} 自动重试` : ''}。`,
        next: '这不是已送达；稍后刷新队列查看结果。',
      });
    }
    return;
  }
  setWakeFeedback({
    roomId,
    sessionId,
    label,
    phase: 'success',
    count: fallbackCount,
    startedAt: Date.now(),
    text: `${label} 已没有待唤醒的提及（${answer.reason ?? 'nothing-pending'}）。`,
    next: '无需操作。',
  });
}

function settleWakeFailure(
  roomId: string,
  sessionId: string,
  label: string,
  error: unknown,
  count: number,
): void {
  suppressWakeClearBanner.delete(roomId);
  const category = wakeFailureCategory(error);
  setWakeFeedback({
    roomId,
    sessionId,
    label,
    phase: 'failed',
    count,
    startedAt: Date.now(),
    text: wakeFailureText(count, category),
    detail: wakeErrorDetail(error),
    next: WAKE_FAILURE_NEXT,
  });
}

async function wakeNowFor(entry: WakePending, button: HTMLButtonElement): Promise<void> {
  const roomId = entry.roomId;
  const label = wakeEntryLabel(entry);
  if (wakeAction) {
    wakeBusyHint();
    return;
  }
  const startedAt = Date.now();
  clearWakeBusyHint();
  suppressWakeClearBanner.add(roomId);
  wakeAction = { roomId, sessionId: entry.sessionId, startedAt };
  startWakeTicker();
  // Stay clickable on purpose: a second click must show the busy hint above
  // instead of hitting a disabled button that swallows it.
  button.setAttribute('aria-busy', 'true');
  button.textContent = '唤醒中… 0s';
  setWakeFeedback({
    roomId,
    sessionId: entry.sessionId,
    label,
    phase: 'running',
    count: entry.count,
    startedAt,
    text: `正在唤醒 ${label}（${entry.count} 条提及），等待服务端回执…`,
  });
  try {
    const answer = await service<WakeNowAnswer>(
      'POST',
      `/rooms/${encodeURIComponent(roomId)}/wake`,
      { sessionId: entry.sessionId },
      { timeoutMs: WAKE_NOW_TIMEOUT_MS },
    );
    settleWakeAnswer(roomId, entry.sessionId, label, answer, entry.count);
  } catch (error) {
    settleWakeFailure(roomId, entry.sessionId, label, error, entry.count);
  } finally {
    wakeAction = null;
    stopWakeTicker();
    clearWakeBusyHint();
    button.removeAttribute('aria-busy');
    button.removeAttribute('data-running');
    button.textContent = 'Wake now';
    if (button.dataset.wakeAria) button.setAttribute('aria-label', button.dataset.wakeAria);
    refreshStatusUi();
  }
  // Store the receipt before refreshing: renderWake rebuilds the queue UI and
  // must not replace the inline result.
  try {
    await refreshState();
    if (selectedId === roomId) await refreshMessages();
  } catch (error) {
    toastError(error);
    renderWake();
  }
  if (wakeFeedback.get(roomId)?.phase !== 'success') suppressWakeClearBanner.delete(roomId);
  paintWakeFeedback();
}

async function wakeRoomNow(entries: WakePending[], button: HTMLButtonElement): Promise<void> {
  if (!entries.length) return;
  if (wakeAction) {
    wakeBusyHint();
    return;
  }
  const roomId = entries[0].roomId;
  const total = entries.reduce((sum, entry) => sum + entry.count, 0);
  const label = `${entries.length} 个会话（${total} 条提及）`;
  const startedAt = Date.now();
  clearWakeBusyHint();
  suppressWakeClearBanner.add(roomId);
  wakeAction = { roomId, sessionId: '*', startedAt };
  startWakeTicker();
  button.setAttribute('aria-busy', 'true');
  button.textContent = '唤醒中… 0s';
  setWakeFeedback({
    roomId,
    sessionId: '*',
    label,
    phase: 'running',
    count: total,
    startedAt,
    text: `正在唤醒 ${label}，等待服务端回执…`,
  });
  let delivered = 0;
  let queued = 0;
  let unconfirmed = false;
  let hostLimited: { used: number; limit: number; nextAt: number | null } | null = null;
  const failures: unknown[] = [];
  try {
    for (const entry of entries) {
      try {
        const answer = await service<WakeNowAnswer>(
          'POST',
          `/rooms/${encodeURIComponent(entry.roomId)}/wake`,
          { sessionId: entry.sessionId },
          { timeoutMs: WAKE_NOW_TIMEOUT_MS },
        );
        delivered += Math.max(0, answer.delivered ?? 0);
        queued += Math.max(0, answer.queued ?? 0);
        // A held-but-accepted prompt is not a failure. Keep it in its own
        // branch so the screen never mixes "失败" with "尚未确认".
        if (answer.reason === 'unconfirmed') unconfirmed = true;
        if (answer.reason === 'host-limit') {
          hostLimited = hostLimitAnswerNumbers(answer);
          recordWakeReason({ reason: 'host-limit', resetAt: hostLimited.nextAt ?? undefined, rooms: [entry.roomId], sessions: [entry.sessionId] });
        }
        // The route answers 200 with a reason when the host refused the send;
        // that is a failure, not a normal queue wait.
        if (answer.reason === 'send-failed') {
          const failure = new Error([answer.reason, answer.message].filter((part) => part).join(' · '));
          Object.assign(failure, { code: answer.reason });
          failures.push(failure);
        }
      } catch (error) {
        failures.push(error);
        queued += entry.count;
      }
    }
    if (failures.length) {
      setWakeFeedback({
        roomId,
        sessionId: '*',
        label,
        phase: 'failed',
        count: total,
        startedAt: Date.now(),
        text: wakeFailureText(queued, wakeFailureCategory(failures[0]) || '宿主未接受'),
        detail: wakeErrorDetail(failures[0]),
        next: WAKE_FAILURE_NEXT,
      });
    } else if (hostLimited && queued > 0) {
      const when = hostLimited.nextAt ? formatWakeClock(hostLimited.nextAt) : '稍后';
      setWakeFeedback({
        roomId,
        sessionId: '*',
        label,
        phase: 'queued',
        count: total,
        startedAt: Date.now(),
        text: hostLimitSettleText('', queued, hostLimited.used, hostLimited.limit, when).replace(/^ 的 /, ''),
        next: HOST_LIMIT_SETTLE_NEXT,
      });
    } else if (unconfirmed && queued > 0) {
      setWakeFeedback({
        roomId,
        sessionId: '*',
        label,
        phase: 'queued',
        count: total,
        startedAt: Date.now(),
        text: `${queued} 条提及尚未确认（宿主已接受，目标 ${WAKE_RECEIPT_TIMEOUT_S} 秒内未启动）；队列仍有 ${queued} 条。`,
        next: '可能仍在处理，先别重复发。',
      });
    } else if (delivered > 0 && queued === 0) {
      setWakeFeedback({
        roomId,
        sessionId: '*',
        label,
        phase: 'success',
        count: total,
        startedAt: Date.now(),
        text: `已唤醒 ${delivered} 条提及（${entries.length} 个会话）。`,
        next: '无需再点 Wake now。',
      });
    } else if (queued > 0) {
      setWakeFeedback({
        roomId,
        sessionId: '*',
        label,
        phase: 'queued',
        count: total,
        startedAt: Date.now(),
        text: `唤醒结束：${delivered} 条提及已送达，${queued} 条仍在队列（不是已送达）。`,
        next: '这不是已送达；稍后刷新队列查看结果。',
      });
    } else {
      setWakeFeedback({
        roomId,
        sessionId: '*',
        label,
        phase: 'success',
        count: total,
        startedAt: Date.now(),
        text: `${entries.length} 个会话已没有待唤醒的提及。`,
        next: '无需操作。',
      });
    }
  } finally {
    wakeAction = null;
    stopWakeTicker();
    clearWakeBusyHint();
    button.removeAttribute('aria-busy');
    button.removeAttribute('data-running');
    button.textContent = 'Wake now';
    if (button.dataset.wakeAria) button.setAttribute('aria-label', button.dataset.wakeAria);
    refreshStatusUi();
  }
  try {
    await refreshState();
    if (selectedId) await refreshMessages();
  } catch (error) {
    toastError(error);
    renderWake();
  }
  if (wakeFeedback.get(roomId)?.phase !== 'success') suppressWakeClearBanner.delete(roomId);
  paintWakeFeedback();
}

function renderWake(): void {
  renderQuota();
  const room = selectedRoom();
  if (!room) {
    wakeChipEl.classList.add('hidden');
    wakePanelEl.classList.add('hidden');
    wakeBannerEl.classList.add('hidden');
    paintWakeFeedback();
    return;
  }
  const entries = roomWakeEntries(room.id);
  const total = entries.reduce((sum, entry) => sum + entry.count, 0);
  const systemCount = entries
    .filter((entry) => entry.system)
    .reduce((sum, entry) => sum + entry.count, 0);
  const previous = lastWakeCounts.get(room.id) ?? 0;
  lastWakeCounts.set(room.id, total);
  if (!entries.length) {
    wakeChipEl.classList.add('hidden');
    wakeChipEl.setAttribute('aria-expanded', 'false');
    wakePanelEl.classList.add('hidden');
    wakeBannerEl.classList.add('hidden');
    if (previous > 0 && view === 'chat') {
      // A click already got its inline receipt and the [唤醒已清] audit
      // message. Consume its room flag; a background clear still announces.
      if (suppressWakeClearBanner.has(room.id)) suppressWakeClearBanner.delete(room.id);
      else showBanner('队列已清：所有提及已送达。', 'success');
    }
    paintWakeFeedback();
    return;
  }
  // The queue is still there; a click cannot have produced the empty
  // transition this flag protects. Keep it while that click is in flight.
  const runningHere = wakeAction?.roomId === room.id
    || wakeFeedback.get(room.id)?.phase === 'running';
  if (!runningHere) suppressWakeClearBanner.delete(room.id);
  const hostPrompt = hostPromptView();
  const entryReasons = entries.map((entry) => wakeReasonFor(room.id, entry.sessionId, entry));
  const hostReason = entryReasons.includes('host-limit')
    || (!entryReasons.some(Boolean) && Boolean(hostPrompt && hostPrompt.limited));
  const primaryReason = hostReason
    ? 'host-limit'
    : entryReasons.find((reason) => reason === 'room-budget')
      ?? entryReasons.find((reason) => reason && reason.endsWith('-budget'))
      ?? entryReasons.find(Boolean)
      ?? null;
  const hostNext = hostPrompt?.nextAt ?? hostPrompt?.resetAt ?? 0;
  const nextAt = Math.min(...entries.map((entry) => (
    entry.nextAt > 0 ? entry.nextAt : (hostReason && hostNext > 0 ? hostNext : state?.wake.resetAt ?? Date.now())
  )));
  const failed = entries.some((entry) => entry.failed);
  const held = entries.some((entry) => entry.held);
  const pool = wakePoolSummary();
  const forceUsed = state?.wake.force.used ?? 0;
  const forceLimit = state?.wake.force.limit ?? 0;
  const forceFull = Boolean(state && forceUsed >= forceLimit);
  const forceReset = forceFull && state ? formatWakeClock(state.wake.resetAt) : '';
  const forcePoolLabel = `force ${forceUsed}/${forceLimit}`;
  const forceFullNote = forceFull
    ? `${pool === forcePoolLabel ? '' : `${forcePoolLabel} 池已满，`}${forceReset} 重置后才能 Wake now。`
    : '';
  wakeChipEl.classList.remove('hidden');
  const systemPrefix = systemCount > 0 ? `系统事件 ${systemCount} · ` : '';
  const retryLabel = wakeRetryLabel(held);
  const reasonChip = primaryReason === 'host-limit' ? ' · 额度已满' : '';
  wakeChipEl.textContent = failed
    ? `${systemPrefix}${total} queued · retry failed`
    : held
      ? `${systemPrefix}${total} queued · 自动重发已暂停`
      : `${systemPrefix}${total} queued${reasonChip} · ${formatWakeClock(nextAt)}${pool ? ` · ${pool}` : ''}`;
  wakeChipEl.title = `${entries.length} 个会话的 ${total} 条提及在队列${
    systemCount > 0 ? `（含 ${systemCount} 条系统决策事件，直接走 force 池）` : ''
  }${
    failed
      ? held
        ? `（自动重试已用尽，且上一次提示未确认；点${retryLabel}重试）`
        : `（自动重试已用尽，点 ${retryLabel}）`
      : held
        ? '（宿主已接受上一次提示但目标未启动，自动重发已暂停；点再试（Wake now）重试）'
        : primaryReason === 'host-limit'
          ? '（唤醒额度已满（限流），排队不是已送达）'
          : ''
  }`;

  wakeBannerEl.replaceChildren();
  const bannerText = document.createElement('span');
  bannerText.className = 'wake-banner-text';
  const systemNote = systemCount > 0 ? `（系统决策事件 ${systemCount} 条，force 池）` : '';
  bannerText.textContent = `${wakeBannerText({
    total,
    failed,
    held,
    retryLabel,
    pool,
    nextClock: formatWakeClock(nextAt),
    forceFullNote,
    reason: primaryReason,
    hostPrompt: primaryReason === 'host-limit' && hostPrompt
      ? { used: hostPrompt.used, limit: hostPrompt.limit }
      : null,
  })}${systemNote}`;
  const bannerButton = document.createElement('button');
  bannerButton.type = 'button';
  bannerButton.className = 'wake-now';
  bannerButton.textContent = retryLabel;
  bannerButton.dataset.wakeRoom = room.id;
  bannerButton.disabled = forceFull;
  if (forceFull) {
    bannerButton.title = `force 池 ${forceUsed}/${forceLimit} 已满，${forceReset} 重置`;
  }
  bannerButton.setAttribute(
    'aria-label',
    forceFull
      ? `Wake now unavailable: force pool full until ${forceReset}`
      : held
        ? `再试（Wake now）: ${total} queued mentions`
        : `Wake now: ${total} queued mentions`,
  );
  bannerButton.dataset.wakeAria = bannerButton.getAttribute('aria-label') ?? 'Wake now';
  bannerButton.addEventListener('click', () => { void wakeRoomNow(entries, bannerButton); });
  wakeBannerEl.append(bannerText, bannerButton);
  wakeBannerEl.classList.remove('hidden');

  wakePanelEl.replaceChildren();
  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'wake-entry';
    const info = document.createElement('span');
    info.className = 'wake-entry-info';
    if (entry.system) {
      const chip = document.createElement('span');
      chip.className = 'wake-event-chip';
      chip.textContent = `系统 · ${entry.event ?? '决策事件'}`;
      if (entry.eventId) chip.title = `事件 ${entry.eventId}`;
      info.append(chip);
    }
    const who = document.createElement('b');
    who.textContent = wakeEntryLabel(entry);
    info.append(who);
    const entryReason = wakeReasonFor(room.id, entry.sessionId, entry);
    const queueNote = entryReason === 'host-limit'
      ? `唤醒额度已满（限流） · 最早 ${formatWakeClock(entry.nextAt)} 自动重试`
      : entry.nextAt > 0
        ? `最早 ${formatWakeClock(entry.nextAt)} 自动重试`
        : '等待自动重试';
    const detail = entry.failed
      ? ` · ${entry.count} 条 · 自动重试已用尽`
      : entry.held
        ? ` · ${entry.count} 条 · 自动重发已暂停`
        : ` · ${entry.count} 条 · ${queueNote}`;
    info.append(document.createTextNode(detail));
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'wake-now';
    button.textContent = wakeRetryLabel(entry.held);
    button.dataset.wakeRoom = room.id;
    button.disabled = forceFull;
    if (forceFull) {
      button.title = `force 池 ${forceUsed}/${forceLimit} 已满，${forceReset} 重置`;
    }
    button.setAttribute(
      'aria-label',
      forceFull
        ? `Wake now for ${entry.handle} unavailable: force pool full until ${forceReset}`
        : entry.held
          ? `再试（Wake now） for ${entry.handle}`
          : `Wake now for ${entry.handle}`,
    );
    button.dataset.wakeAria = button.getAttribute('aria-label') ?? 'Wake now';
    button.addEventListener('click', () => { void wakeNowFor(entry, button); });
    row.append(info, button);
    wakePanelEl.append(row);
  }
  if (wakeChipEl.getAttribute('aria-expanded') !== 'true') wakePanelEl.classList.add('hidden');
  paintWakeFeedback();
}

let quotaBadgeCache = '';

function renderQuota(): void {
  const roomId = selectedId;
  const view = roomId ? quotaViewFor(roomId) : null;
  if (!roomId || !view) {
    quotaBarEl.classList.add('hidden');
    quotaBadgeCache = '';
    if (quotaDetailOpen) closeQuotaDetails(false);
    return;
  }
  const detail = quotaDetailModel(view);
  quotaBarEl.classList.remove('hidden');
  if (quotaBarEl.dataset.level !== detail.level) quotaBarEl.dataset.level = detail.level;
  if (quotaBadgeTextEl.textContent !== detail.badgeText) quotaBadgeTextEl.textContent = detail.badgeText;
  if (quotaStateEl.textContent !== detail.statusLabel) quotaStateEl.textContent = detail.statusLabel;
  quotaStateEl.classList.toggle('hidden', !detail.statusLabel);
  if (quotaStateEl.dataset.level !== detail.level) quotaStateEl.dataset.level = detail.level;
  if (quotaGuidanceEl.textContent !== detail.guidance) quotaGuidanceEl.textContent = detail.guidance;
  quotaGuidanceEl.classList.toggle('hidden', !detail.guidance);
  const aria = quotaAriaLabel(view);
  if (quotaBadgeCache !== aria) {
    quotaBadgeCache = aria;
    quotaDetailsBtn.setAttribute('aria-label', aria);
  }
  quotaDetailsBtn.setAttribute('aria-expanded', String(quotaDetailOpen));
  if (quotaDetailOpen) renderQuotaDetails();
}

function renderQuotaDetails(): void {
  const roomId = selectedId;
  const view = roomId ? quotaViewFor(roomId) : null;
  if (!view) {
    closeQuotaDetails(false);
    return;
  }
  const detail: QuotaDetailModel = quotaDetailModel(view);
  quotaDialogStateEl.textContent = detail.statusLabel || '正常';
  quotaDialogStateEl.classList.remove('hidden');
  quotaDialogStateEl.dataset.level = detail.level;
  quotaDialogEl.dataset.level = detail.level;
  const nodes: HTMLElement[] = [];
  for (const row of detail.lines) {
    const line = document.createElement('div');
    line.className = 'quota-detail-row';
    const label = document.createElement('span');
    label.className = 'quota-detail-label';
    label.textContent = row.label;
    const value = document.createElement('span');
    value.className = 'quota-detail-value';
    value.textContent = row.value;
    line.append(label, value);
    nodes.push(line);
  }
  if (detail.limitLine) {
    const limit = document.createElement('p');
    limit.className = 'quota-detail-limit';
    limit.dataset.tone = detail.level === 'host-limit' ? 'error' : 'warning';
    limit.textContent = detail.limitLine;
    nodes.push(limit);
  }
  if (detail.guidance) {
    const guidance = document.createElement('p');
    guidance.className = 'quota-detail-guidance';
    guidance.textContent = detail.guidance;
    nodes.push(guidance);
  }
  quotaDialogBodyEl.replaceChildren(...nodes);
}

function placeQuotaDialog(): void {
  if (!quotaDetailOpen) return;
  if (isNarrowStatusLayout()) {
    quotaDialogEl.classList.add('is-sheet');
    quotaDialogEl.style.left = '';
    quotaDialogEl.style.right = '';
    quotaDialogEl.style.top = '';
    quotaDialogEl.style.bottom = '';
    quotaDialogEl.style.width = '';
    quotaDialogEl.style.maxHeight = '';
    return;
  }
  quotaDialogEl.classList.remove('is-sheet');
  const rect = quotaDetailsBtn.getBoundingClientRect();
  const width = Math.min(380, Math.max(240, window.innerWidth - 24));
  const maxHeight = Math.max(180, Math.min(420, window.innerHeight * 0.7));
  const left = Math.min(Math.max(12, rect.right - width), Math.max(12, window.innerWidth - width - 12));
  let top = rect.bottom + 8;
  if (top + maxHeight > window.innerHeight - 12) {
    const above = rect.top - maxHeight - 8;
    top = above >= 12 ? above : Math.max(12, window.innerHeight - maxHeight - 12);
  }
  quotaDialogEl.style.width = `${width}px`;
  quotaDialogEl.style.maxHeight = `${maxHeight}px`;
  quotaDialogEl.style.left = `${left}px`;
  quotaDialogEl.style.top = `${top}px`;
  quotaDialogEl.style.right = 'auto';
  quotaDialogEl.style.bottom = 'auto';
}

function openQuotaDetails(): void {
  quotaReturnFocus = quotaDetailsBtn;
  quotaDetailOpen = true;
  quotaDetailsBtn.setAttribute('aria-expanded', 'true');
  quotaLayerEl.classList.remove('hidden');
  renderQuotaDetails();
  placeQuotaDialog();
  quotaDialogCloseEl.focus({ preventScroll: true });
}

function closeQuotaDetails(restoreFocus = true): void {
  if (!quotaDetailOpen) return;
  quotaDetailOpen = false;
  quotaLayerEl.classList.add('hidden');
  quotaDetailsBtn.setAttribute('aria-expanded', 'false');
  quotaDialogEl.classList.remove('is-sheet');
  quotaDialogEl.style.left = '';
  quotaDialogEl.style.right = '';
  quotaDialogEl.style.top = '';
  quotaDialogEl.style.bottom = '';
  quotaDialogEl.style.width = '';
  quotaDialogEl.style.maxHeight = '';
  const target = quotaReturnFocus;
  quotaReturnFocus = null;
  if (restoreFocus && target && target.isConnected) target.focus({ preventScroll: true });
}

async function service<T>(
  method: Method,
  path: string,
  body?: unknown,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const request = host.serviceRequest({
    method,
    path,
    responseType: 'text',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let answer: Awaited<typeof request>;
  if (!options.timeoutMs) {
    answer = await request;
  } else {
    let timer: number | null = null;
    try {
      answer = await Promise.race([
        request,
        new Promise<never>((_, reject) => {
          timer = window.setTimeout(
            () => reject(new WakeNowTimeoutError(options.timeoutMs ?? WAKE_NOW_TIMEOUT_MS)),
            options.timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer !== null) window.clearTimeout(timer);
    }
  }
  let parsed: unknown = null;
  if (answer.body) {
    try {
      parsed = JSON.parse(answer.body);
    } catch {
      parsed = null;
    }
  }
  if (answer.status >= 400) {
    const message = parsed && typeof parsed === 'object' && 'error' in parsed
      ? String((parsed as { error: unknown }).error)
      : `The rooms service answered ${answer.status}.`;
    const error = new Error(message) as Error & {
      status?: number;
      code?: string;
      questionId?: string;
      errors?: unknown;
      approval?: unknown;
      details?: unknown;
    };
    error.status = answer.status;
    if (parsed && typeof parsed === 'object' && 'code' in parsed) {
      error.code = String((parsed as { code: unknown }).code);
    }
    // The service flattens HttpError.details into the body top level
    // (`{ error, code, expected }`), so `AR_ATTACHMENT_OFFSET` carries
    // `expected` as a sibling of `code`, not under a `details` key. The
    // attachment retry path needs that offset to resume instead of re-sending
    // the whole file, so collect the fields it uses onto the thrown error.
    if (parsed && typeof parsed === 'object') {
      const body = parsed as Record<string, unknown>;
      const extra: Record<string, unknown> = {};
      if ('expected' in body) extra.expected = body.expected;
      if ('limitBytes' in body) extra.limitBytes = body.limitBytes;
      if ('received' in body) extra.received = body.received;
      if (Object.keys(extra).length > 0) error.details = extra;
    }
    if (parsed && typeof parsed === 'object' && 'questionId' in parsed && typeof (parsed as { questionId?: unknown }).questionId === 'string') {
      error.questionId = String((parsed as { questionId: unknown }).questionId);
    }
    if (parsed && typeof parsed === 'object' && 'errors' in parsed) {
      error.errors = (parsed as { errors: unknown }).errors;
    }
    if (parsed && typeof parsed === 'object' && 'approval' in parsed) {
      error.approval = (parsed as { approval: unknown }).approval;
    }
    throw error;
  }
  return parsed as T;
}

// Binary variant of service<T>() for attachment downloads. The host moves the
// bytes itself, so there is no body to parse and no per-call timeout wrapper;
// the SDK applies GUEST_SERVICE_BYTES_TIMEOUT_MS to the request.
async function serviceBytes(method: Method, path: string): Promise<{ status: number; bytes: Uint8Array }> {
  const answer = await host.serviceRequest({ method, path, responseType: 'bytes' });
  if (answer.status >= 400) {
    const error = new Error(`The rooms service answered ${answer.status}.`) as Error & { status?: number };
    error.status = answer.status;
    throw error;
  }
  return { status: answer.status, bytes: answer.bytes };
}

function autoHandle(session: SessionRow): string {
  return leadAutoHandle(session);
}

// A member is identified in text by its handle, but people recognize the
// session by its title. Show the title first and keep the handle next to it.
function sessionTitle(sessionId: string | undefined): string {
  if (!sessionId) return '';
  const title = sessions.get(sessionId)?.title?.trim();
  if (title) return safePanelText(title);
  return safePanelText(leadTitleForId(state?.leadEntries, sessionId));
}

// Rebuild the render map from the real host sessions plus /state.leadEntries.
// Chats leads are invisible to host.listSessions (outside every project root),
// so they are synthesized only for the panel and never written back.
function applyLeadSessions(): void {
  allSessions = mergeLeadSessions(hostSessions, state?.leadEntries ?? []);
  sessions = new Map(allSessions.map((session) => [session.id, session]));
}

function refreshLeadSessionUi(): void {
  applyLeadSessions();
  renderMembers();
  if (!overlayEl.classList.contains('hidden')) renderAgentList();
}

// Stable hue per agent so the avatar and the message edge stay the same color
// for the same member across renders.
const AGENT_HUES = [212, 156, 32, 278, 4, 190, 322, 96];
function agentHue(seed: string): number {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return AGENT_HUES[hash % AGENT_HUES.length];
}

function avatarNode(label: string, seed: string): HTMLElement {
  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  avatar.style.setProperty('--agent-hue', String(agentHue(seed)));
  avatar.textContent = Array.from(label.trim())[0]?.toUpperCase() ?? '?';
  return avatar;
}

function handleTag(handle: string): string {
  return `@${handle}`;
}

function findIndexedDoc(ref: string): Doc | null {
  const room = selectedRoom();
  if (!room || docIndexFor !== room.id) return null;
  const needle = ref.trim().toLowerCase();
  return docIndex.find((doc) => (
    doc.id === ref.trim() || doc.title.trim().toLowerCase() === needle
  )) ?? null;
}

function docReferenceButton(label: string, doc: Doc, className: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = label;
  button.title = `${doc.title} — rev ${doc.rev}, ${formatBytes(doc.bytes)}`;
  button.setAttribute('aria-label', `Open document ${doc.title} (revision ${doc.rev})`);
  button.addEventListener('click', () => { void openDoc(doc.id); });
  return button;
}

// Plain text leaves in messages still get @mention buttons (member title / You)
// and clickable d_… / 《title》 doc references. The shared Markdown renderer calls
// this hook for every plain inline text chunk, so tokens keep working inside
// paragraphs, list items, headings, quotes and table cells.
function renderPanelMarkdownTokens(container: Element, text: string): boolean {
  const pattern = /(@[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}|d_[a-z0-9_]+|《[^》\n]{1,160}》)/g;
  let last = 0;
  let matched = false;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) container.append(document.createTextNode(text.slice(last, start)));
    const token = match[0];
    matched = true;
    if (token.startsWith('d_') || token.startsWith('《')) {
      const ref = token.startsWith('《') ? token.slice(1, -1) : token;
      const doc = findIndexedDoc(ref);
      if (doc) container.append(docReferenceButton(token, doc, 'doc-ref-inline'));
      else container.append(document.createTextNode(token));
    } else {
      const handle = token.slice(1);
      const member = selectedRoom()?.members.find((entry) => entry.handle === handle);
      const title = member ? sessionTitle(member.sessionId) : '';
      if (member && title) {
        const mention = document.createElement('button');
        mention.type = 'button';
        mention.className = 'mention';
        mention.textContent = `@${title}`;
        mention.title = `Mention ${handleTag(handle)}`;
        mention.setAttribute('aria-label', `Mention ${handleTag(handle)} (${title})`);
        mention.addEventListener('click', () => insertMention(handle));
        container.append(mention);
      } else if (!member && HUMAN_ALIASES.has(handle)) {
        const mention = document.createElement('button');
        mention.type = 'button';
        mention.className = 'mention mention-you';
        mention.textContent = 'You';
        mention.title = `Mention the user (${handleTag(handle)})`;
        mention.setAttribute('aria-label', `Mention the user (${handleTag(handle)})`);
        mention.addEventListener('click', () => insertMention(handle));
        container.append(mention);
      } else {
        container.append(document.createTextNode(token));
      }
    }
    last = start + token.length;
  }
  if (!matched) return false;
  if (last < text.length) container.append(document.createTextNode(text.slice(last)));
  return true;
}

// Room messages use the shared safe Markdown renderer with the panel token hook.
function renderRichText(container: HTMLElement, text: string): void {
  renderMarkdown(container, text, { mode: 'message', textHook: renderPanelMarkdownTokens });
}

// System messages name members by handle; add their titles so the history stays
// readable after the panel has loaded session titles.
function readableSystemText(text: string): string {
  const room = selectedRoom();
  if (!room) return text;
  let result = text;
  const members = [...room.members].sort((a, b) => b.handle.length - a.handle.length);
  for (const member of members) {
    const title = sessionTitle(member.sessionId);
    if (!title) continue;
    result = result.replaceAll(handleTag(member.handle), `${title} (${handleTag(member.handle)})`);
  }
  return result;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function dayLabel(ts: number): string {
  const date = new Date(ts);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function seenAt(roomId: string): number {
  return seenMap[roomId] ?? 0;
}

function markSeen(roomId: string): void {
  // A mention is only seen when the Chat view is actually in front of the user;
  // opening Docs or hiding the panel must not clear the @ marker.
  if (view !== 'chat' || document.hidden) return;
  const room = state?.rooms.find((entry) => entry.id === roomId);
  if (!room?.lastMessage) return;
  if (room.lastMessage.ts <= seenAt(roomId)) return;
  seenMap = { ...seenMap, [roomId]: room.lastMessage.ts };
  if (seenSaveTimer) window.clearTimeout(seenSaveTimer);
  seenSaveTimer = window.setTimeout(() => {
    seenSaveTimer = null;
    void host.storage.set(SEEN_KEY, seenMap).catch(() => undefined);
  }, 300);
  // #63: markSeen only clears the unread cursor. Re-derive the @我 signal from
  // the fresh cursor so a mention-only 待我处理 can move to 进行中/已完成.
  invalidateMentionAfterSeen(roomId);
  renderRoomSelect();
}

type ReadingSize = 'standard' | 'large' | 'xlarge';

const READING_SIZE_KEY = 'ar_reading_size';
let readingSize: ReadingSize = 'large';
const readingSizePopoverEl = $<HTMLDivElement>('#reading-size-popover');
const readingSizeOpenBtn = $<HTMLButtonElement>('#reading-size-open');
const docReadingSizeBtn = $<HTMLButtonElement>('#doc-reading-size');
const readingSizeTriggers: HTMLButtonElement[] = [readingSizeOpenBtn, docReadingSizeBtn];
const readingSizeInputs = Array.from(
  readingSizePopoverEl.querySelectorAll<HTMLInputElement>('input[name="ar-reading-size"]'),
);
let readingSizeOpen = false;
let readingSizeTrigger: HTMLButtonElement | null = null;

function normalizeReadingSize(value: unknown): ReadingSize {
  return value === 'standard' || value === 'xlarge' || value === 'large' ? value : 'large';
}

function applyReadingSize(value: ReadingSize): void {
  readingSize = value;
  const app = document.querySelector<HTMLElement>('.app');
  if (app) app.dataset.readingSize = value;
  for (const input of readingSizeInputs) input.checked = input.value === value;
}

function refreshReadingSizeTables(): void {
  window.requestAnimationFrame(() => { refreshTableLayouts(document); });
}

function setReadingSize(value: ReadingSize): void {
  applyReadingSize(value);
  refreshReadingSizeTables();
  try {
    void host.storage.set(READING_SIZE_KEY, value).catch(() => undefined);
  } catch {
    // Storage failures keep the in-memory choice for this session.
  }
}

function setReadingSizeExpanded(open: boolean): void {
  for (const trigger of readingSizeTriggers) trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
}

// The topbar "Aa" entry only exists while a local room's messages are on screen.
// Empty/loading states and the remote gate keep it hidden (0.3.10 UI spec §4.1).
function syncReadingSizeEntry(): void {
  const hasRoom = Boolean(selectedId) && Boolean(selectedRoom());
  const visible = mode === 'local' && hasRoom && !chatEl.classList.contains('hidden');
  readingSizeOpenBtn.classList.toggle('hidden', !visible);
  if (!visible && readingSizeOpen && readingSizeTrigger === readingSizeOpenBtn) {
    closeReadingSizePopover(false);
  }
}

function positionReadingSizePopover(): void {
  const trigger = readingSizeTrigger;
  if (!trigger) return;
  const rect = trigger.getBoundingClientRect();
  const width = readingSizePopoverEl.offsetWidth;
  const height = readingSizePopoverEl.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left = rect.right - width;
  left = Math.min(Math.max(12, left), Math.max(12, vw - 12 - width));
  let top = rect.bottom + 6;
  if (top + height > vh - 12) {
    const above = rect.top - 6 - height;
    top = above >= 12 ? above : Math.max(12, vh - 12 - height);
  }
  readingSizePopoverEl.style.left = `${Math.round(left)}px`;
  readingSizePopoverEl.style.top = `${Math.round(top)}px`;
}

function openReadingSizePopover(trigger: HTMLButtonElement, focusSelected: boolean): void {
  readingSizeTrigger = trigger;
  readingSizeOpen = true;
  for (const input of readingSizeInputs) input.checked = input.value === readingSize;
  readingSizePopoverEl.classList.remove('hidden');
  setReadingSizeExpanded(true);
  positionReadingSizePopover();
  if (focusSelected) {
    const selected = readingSizeInputs.find((input) => input.checked) ?? readingSizeInputs[0];
    selected?.focus({ preventScroll: true });
  }
}

function closeReadingSizePopover(restoreFocus: boolean): void {
  if (!readingSizeOpen) return;
  readingSizeOpen = false;
  readingSizePopoverEl.classList.add('hidden');
  setReadingSizeExpanded(false);
  if (restoreFocus && readingSizeTrigger) readingSizeTrigger.focus({ preventScroll: true });
}

for (const trigger of readingSizeTriggers) {
  trigger.addEventListener('click', () => {
    if (readingSizeOpen && readingSizeTrigger === trigger) {
      closeReadingSizePopover(false);
      return;
    }
    openReadingSizePopover(trigger, true);
  });
}

for (const input of readingSizeInputs) {
  input.addEventListener('change', () => {
    if (!input.checked) return;
    setReadingSize(normalizeReadingSize(input.value));
  });
}

document.addEventListener('pointerdown', (event) => {
  if (!readingSizeOpen) return;
  const target = event.target as Node | null;
  if (target && (readingSizePopoverEl.contains(target) || readingSizeTriggers.some((entry) => entry.contains(target)))) return;
  closeReadingSizePopover(false);
}, true);

readingSizePopoverEl.addEventListener('focusout', (event) => {
  if (!readingSizeOpen) return;
  const next = event.relatedTarget as Node | null;
  if (next && (readingSizePopoverEl.contains(next) || readingSizeTriggers.some((entry) => entry.contains(next)))) return;
  closeReadingSizePopover(false);
});

window.addEventListener('resize', () => {
  if (readingSizeOpen) positionReadingSizePopover();
});

window.addEventListener('scroll', () => {
  if (readingSizeOpen) positionReadingSizePopover();
}, true);

// ---------------------------------------------------------------------------
// 0.4.2 H1/H2 system status (#56/#57), direction C
//
// App-level chrome: a warning/error strip directly under the topbar plus a
// 44x44 status badge in the topbar with a non-modal detail popover. The panel
// only renders the merged `system.notice` from GET /state (the service does
// the semver comparison and the priority merge). A /state failure the panel
// observes on its own maps to AR_SERVICE_UNAVAILABLE: boot-blocked empty state
// (badge only, no strip) or a strip over the last loaded content. Nothing here
// touches the Hub, CSP, wake semantics or room data.

const SYS_DISMISS_KEY = 'ar_sys_notice_dismissed';
const SYS_POLL_PENDING_MS = 1_000;
const SYS_POLL_BOOT_MS = 2_000;
const SYS_POLL_IDLE_MS = 10_000;
const SYS_POLL_PENDING_MAX_TRIES = 15;
const SYS_GLYPH: Record<SysTone, string> = { warning: '↻', error: '!' };

type SysItem = {
  // Stable identity for text/popover rewrites: state + versions + code.
  key: string;
  tone: SysTone;
  code: string;
  title: string;
  detail: string;
  badgeLabel: string;
  popoverTitle: string;
  popoverLines: string[];
  popoverSteps: string[];
  popoverNote: string;
  retry: boolean;
  // Boot-blocked item: badge + empty state only, never a strip.
  boot: boolean;
  // H2 dismissal key `CODE|run>installed`; null for H1/local items.
  h2Key: string | null;
};

let sysBootBlocked = false;
let sysServiceUnavailable = false;
let sysNoticeFromService: SysNotice | null = null;
let sysLoadCheckPending = false;
let sysPendingPolls = 0;
let sysDismissedH2: Record<string, number> = {};
const sysDismissedH1 = new Set<string>();
let sysPopoverOpen = false;
let sysPollTimer: number | null = null;
let sysPollInFlight = false;
let sysRetryInFlight: Promise<void> | null = null;
let sysNoticeTextKey = '';
let sysPopoverItemKey = '';

function sysH2Key(code: string, runtime: string | null, installed: string | null): string | null {
  if (!runtime || !installed) return null;
  return `${code}|${runtime}>${installed}`;
}

function sysNoticeH2Key(notice: SysNotice): string | null {
  return sysH2Key(notice.code, notice.runtimeVersion, notice.installedVersion);
}

function sysItemFromNotice(notice: SysNotice): SysItem {
  const installed = notice.installedVersion ?? '';
  const pluginRun = notice.pluginRuntimeVersion ?? '';
  const serviceRun = notice.serviceRuntimeVersion ?? '';
  const runtime = notice.runtimeVersion ?? '';
  switch (notice.state) {
    case 'plugin-stale':
      return {
        key: `plugin-stale|${runtime}|${serviceRun}|${installed}`,
        tone: notice.tone,
        code: notice.code,
        title: '插件已更新，需重启 OpenCode 生效',
        detail: `运行 v${runtime} · 已安装 v${installed}。重启 OpenCode 后提示自动消失。`,
        badgeLabel: '系统提示：插件已更新，需重启 OpenCode 生效',
        popoverTitle: '插件已更新，需重启 OpenCode 生效',
        popoverLines: [
          `运行：插件 v${pluginRun} · 服务 v${serviceRun}`,
          `已安装：v${installed}`,
        ],
        popoverSteps: [],
        popoverNote: '重启 OpenCode 后提示自动消失',
        retry: false,
        boot: false,
        h2Key: sysNoticeH2Key(notice),
      };
    case 'service-stale':
      return {
        key: `service-stale|${runtime}|${installed}`,
        tone: notice.tone,
        code: notice.code,
        title: '房间服务已更新，需重启 OpenCode 生效',
        detail: `运行 v${runtime} · 已安装 v${installed}。重启 OpenCode 后提示自动消失。`,
        badgeLabel: '系统提示：房间服务已更新，需重启 OpenCode 生效',
        popoverTitle: '房间服务已更新，需重启 OpenCode 生效',
        popoverLines: [
          `运行：房间服务 v${serviceRun}`,
          `已安装：v${installed}`,
        ],
        popoverSteps: [],
        popoverNote: '重启 OpenCode 后提示自动消失',
        retry: false,
        boot: false,
        h2Key: sysNoticeH2Key(notice),
      };
    case 'both-stale':
      return {
        key: `both-stale|${pluginRun}|${serviceRun}|${installed}`,
        tone: notice.tone,
        code: notice.code,
        title: '插件已更新，需重启 OpenCode 生效',
        detail: `房间服务也已更新：运行 v${runtime} · 已安装 v${installed}。重启 OpenCode 后提示自动消失。`,
        badgeLabel: '系统提示：插件和服务已更新，需重启 OpenCode 生效',
        popoverTitle: '插件已更新，需重启 OpenCode 生效',
        popoverLines: [
          `运行：插件 v${pluginRun} · 服务 v${serviceRun}`,
          `已安装：v${installed}`,
          '插件与房间服务均需重启后生效。',
        ],
        popoverSteps: [],
        popoverNote: '重启 OpenCode 后提示自动消失',
        retry: false,
        boot: false,
        h2Key: sysNoticeH2Key(notice),
      };
    case 'tools-unavailable':
      return {
        key: 'tools-unavailable',
        tone: notice.tone,
        code: notice.code,
        title: '房间工具当前不可用',
        detail: 'agent 暂时无法调用 room_* 工具；房间数据未受影响。重启 OpenCode 后重试。',
        badgeLabel: '系统提示：房间工具当前不可用',
        popoverTitle: '房间工具当前不可用',
        popoverLines: ['agent 暂时无法调用 room_* 工具。已保存的消息、文档和工单不受影响。'],
        popoverSteps: [
          '重启 OpenCode（或重新加载 Agent Rooms 扩展）。',
          '回到会话后重试刚才的操作。',
        ],
        popoverNote: '重启 OpenCode 后重试',
        retry: true,
        boot: false,
        h2Key: null,
      };
    case 'plugin-load-failed':
    default:
      return {
        key: 'plugin-load-failed',
        tone: 'error',
        code: 'AR_PLUGIN_LOAD_FAILED',
        title: '房间插件加载失败',
        detail: '扩展安装可能不完整。请重新安装当前版本 Agent Rooms，然后重启 OpenCode。',
        badgeLabel: '系统提示：房间插件加载失败',
        popoverTitle: '房间插件加载失败',
        popoverLines: ['Agent Rooms 扩展未能完整加载，可能是安装缺少文件。'],
        popoverSteps: [
          '重新安装当前版本 Agent Rooms 扩展（确认安装完整）。',
          '重启 OpenCode 后重试。',
        ],
        popoverNote: '重启 OpenCode 后重试',
        retry: false,
        boot: false,
        h2Key: null,
      };
  }
}

// Observed by the panel itself when /state stops answering after content was
// already loaded.
const SYS_SERVICE_UNAVAILABLE_ITEM: SysItem = {
  key: 'local|service-unavailable',
  tone: 'error',
  code: 'AR_SERVICE_UNAVAILABLE',
  title: '房间服务未响应',
  detail: '房间数据未丢失；当前显示上次加载的内容。重启 OpenCode 后重试。',
  badgeLabel: '系统提示：房间服务未响应',
  popoverTitle: '房间服务未响应',
  popoverLines: ['本地房间服务没有响应。已保存的消息、文档和工单不会丢失。'],
  popoverSteps: [
    '重启 OpenCode（或重新加载 Agent Rooms 扩展）。',
    '重新打开面板，或点击“重试”。',
  ],
  popoverNote: '重启 OpenCode 后重试',
  retry: true,
  boot: false,
  h2Key: null,
};

// Buttons in the popover body need the retry handler, which is a hoisted
// function declaration below.
function renderSysPopoverBody(item: SysItem): void {
  sysPopoverBodyEl.replaceChildren();
  if (item.popoverLines.length) {
    const detail = document.createElement('p');
    detail.className = 'sys-popover-detail';
    item.popoverLines.forEach((line, index) => {
      if (index) detail.append(document.createElement('br'));
      detail.append(document.createTextNode(line));
    });
    sysPopoverBodyEl.append(detail);
  }
  if (item.popoverSteps.length) {
    const steps = document.createElement('ol');
    steps.className = 'sys-popover-steps';
    for (const step of item.popoverSteps) {
      const li = document.createElement('li');
      li.textContent = step;
      steps.append(li);
    }
    sysPopoverBodyEl.append(steps);
  }
  const code = document.createElement('div');
  code.className = 'sys-popover-code';
  code.textContent = `诊断码：${item.code}`;
  sysPopoverBodyEl.append(code);
  const foot = document.createElement('div');
  foot.className = 'sys-popover-foot';
  if (item.retry) {
    const retry = document.createElement('button');
    retry.id = 'sys-popover-retry';
    retry.className = 'sys-btn';
    retry.type = 'button';
    retry.textContent = '重试';
    retry.addEventListener('click', () => { void retrySystemCheck(); });
    foot.append(retry);
  } else {
    foot.append(document.createElement('span'));
  }
  const note = document.createElement('span');
  note.className = 'sys-popover-note';
  note.textContent = item.popoverNote;
  foot.append(note);
  sysPopoverBodyEl.append(foot);
}

const SYS_BOOT_ITEM: SysItem = { ...SYS_SERVICE_UNAVAILABLE_ITEM, key: 'local|boot-unavailable', boot: true };

function currentSysItem(): SysItem | null {
  if (sysBootBlocked) return SYS_BOOT_ITEM;
  if (sysServiceUnavailable) return SYS_SERVICE_UNAVAILABLE_ITEM;
  if (sysNoticeFromService) return sysItemFromNotice(sysNoticeFromService);
  return null;
}

function sysItemDismissed(item: SysItem): boolean {
  if (item.tone === 'warning' && item.h2Key !== null) return Object.hasOwn(sysDismissedH2, item.h2Key);
  if (item.tone === 'error') return sysDismissedH1.has(item.code);
  return false;
}

function pruneSysDismissedH1(item: SysItem | null): void {
  if (!item || item.tone !== 'error') {
    sysDismissedH1.clear();
    return;
  }
  for (const code of [...sysDismissedH1]) {
    if (code !== item.code) sysDismissedH1.delete(code);
  }
}

function persistSysDismissedH2(): void {
  try {
    void host.storage.set(SYS_DISMISS_KEY, { ...sysDismissedH2 }).catch(() => undefined);
  } catch {
    // Storage write failures keep the dismissal for this session only.
  }
}

// Cleanup once the state agrees again (or the version pair moved on). While an
// H1 error is active the dismissed H2 pair is kept: the versions are not yet
// consistent again, and the H1 strip/badge is what the user sees.
function reconcileSysDismissedH2(notice: SysNotice | null): void {
  if (!Object.keys(sysDismissedH2).length) return;
  let next: Record<string, number>;
  if (!notice) {
    next = {};
  } else if (notice.tone === 'warning') {
    const key = sysNoticeH2Key(notice);
    next = key && Object.hasOwn(sysDismissedH2, key) ? { [key]: sysDismissedH2[key] } : {};
  } else {
    return;
  }
  if (JSON.stringify(next) !== JSON.stringify(sysDismissedH2)) {
    sysDismissedH2 = next;
    persistSysDismissedH2();
  }
}

// Focus must not fall to <body> when its control disappears (recovery, strip
// dismissal, popover close): land on .room-select or the first focusable
// control in .topbar.
function focusTopbarHome(): void {
  const candidates: HTMLElement[] = [roomSelect];
  const topbar = document.querySelector<HTMLElement>('.topbar');
  if (topbar) {
    candidates.push(...Array.from(topbar.querySelectorAll<HTMLElement>('button, select, input, textarea, a[href], [tabindex]')));
  }
  const roomName = document.querySelector<HTMLElement>('#topbar-room-name');
  if (roomName) candidates.push(roomName);
  for (const el of candidates) {
    if (!el.isConnected) continue;
    if (el.classList.contains('hidden')) continue;
    if ((el as HTMLButtonElement).disabled) continue;
    if (el === roomSelect && roomSelect.disabled) continue;
    if (el.getClientRects().length === 0) continue;
    el.focus({ preventScroll: true });
    return;
  }
}

function focusLostToHidden(active: HTMLElement | null): boolean {
  return Boolean(active && active !== document.body && active.isConnected && active.getClientRects().length === 0);
}

function renderSystemStatus(): void {
  const active = document.activeElement as HTMLElement | null;
  const activeWasSystem = Boolean(active && (
    active === sysBadgeEl
    || sysNoticeEl.contains(active)
    || sysPopoverEl.contains(active)
    || emptyEl.contains(active)
  ));
  const item = currentSysItem();
  pruneSysDismissedH1(item);
  if (!item) sysPopoverOpen = false;

  // Badge (always present while there is a system item) --------------------
  if (item) {
    sysBadgeEl.classList.remove('hidden');
    sysBadgeEl.dataset.tone = item.tone;
    sysBadgeEl.setAttribute('aria-label', item.badgeLabel);
    sysBadgeEl.setAttribute('aria-expanded', sysPopoverOpen ? 'true' : 'false');
    if (sysBadgeGlyphEl.textContent !== SYS_GLYPH[item.tone]) sysBadgeGlyphEl.textContent = SYS_GLYPH[item.tone];
  } else {
    sysBadgeEl.classList.add('hidden');
    sysBadgeEl.removeAttribute('data-tone');
    sysBadgeEl.setAttribute('aria-expanded', 'false');
    sysBadgeGlyphEl.textContent = '';
  }

  // Strip (independent of #banner; never touched by hideBanner) ------------
  const stripVisible = Boolean(item && !item.boot && !sysItemDismissed(item));
  if (stripVisible && item) {
    sysNoticeEl.classList.remove('hidden');
    sysNoticeEl.dataset.tone = item.tone;
    const role = item.tone === 'error' ? 'alert' : 'status';
    const live = item.tone === 'error' ? 'assertive' : 'polite';
    if (sysNoticeEl.getAttribute('role') !== role) sysNoticeEl.setAttribute('role', role);
    if (sysNoticeEl.getAttribute('aria-live') !== live) sysNoticeEl.setAttribute('aria-live', live);
    sysNoticeEl.setAttribute('aria-atomic', 'true');
    const dismissLabel = item.tone === 'error' ? '关闭提示（收起到顶栏状态徽标）' : '关闭提示';
    if (sysNoticeDismissBtn.getAttribute('aria-label') !== dismissLabel) {
      sysNoticeDismissBtn.setAttribute('aria-label', dismissLabel);
      sysNoticeDismissBtn.title = dismissLabel;
    }
    sysNoticeRetryBtn.classList.toggle('hidden', !item.retry);
    const textKey = `${item.key}|${item.code}`;
    // Same code + version pair on a later poll: keep the DOM text untouched
    // so a live region does not announce it again.
    if (sysNoticeTextKey !== textKey) {
      sysNoticeGlyphEl.textContent = SYS_GLYPH[item.tone];
      sysNoticeTitleEl.textContent = item.title;
      sysNoticeDetailEl.textContent = item.detail;
      sysNoticeCodeEl.textContent = `诊断码：${item.code}`;
      sysNoticeTextKey = textKey;
    }
  } else {
    sysNoticeEl.classList.add('hidden');
    sysNoticeTextKey = '';
  }

  // Detail popover ----------------------------------------------------------
  const popoverOpen = Boolean(item && sysPopoverOpen);
  if (popoverOpen && item) {
    if (sysPopoverItemKey !== item.key) {
      sysPopoverKickerEl.textContent = item.tone === 'error' ? '系统错误' : '系统提示';
      sysPopoverTitleEl.textContent = item.popoverTitle;
      renderSysPopoverBody(item);
      sysPopoverItemKey = item.key;
    }
    sysPopoverEl.classList.remove('hidden');
  } else {
    sysPopoverEl.classList.add('hidden');
    sysPopoverItemKey = '';
  }

  if (activeWasSystem && focusLostToHidden(active)) focusTopbarHome();
}

function openSysPopover(): void {
  if (!currentSysItem()) return;
  sysPopoverOpen = true;
  renderSystemStatus();
  sysPopoverCloseBtn.focus({ preventScroll: true });
}

function closeSysPopover(restoreFocus: boolean): void {
  if (!sysPopoverOpen) return;
  const active = document.activeElement as HTMLElement | null;
  const focusInside = Boolean(active && sysPopoverEl.contains(active));
  sysPopoverOpen = false;
  renderSystemStatus();
  if (restoreFocus || focusInside) {
    if (!sysBadgeEl.classList.contains('hidden')) sysBadgeEl.focus({ preventScroll: true });
    else focusTopbarHome();
  }
}

function applySystemPayload(system: unknown): void {
  const snapshot = readSystemSnapshot(system);
  sysNoticeFromService = snapshot.notice;
  if (snapshot.loadCheck === 'pending') {
    sysLoadCheckPending = true;
  } else {
    sysLoadCheckPending = false;
    sysPendingPolls = 0;
  }
  reconcileSysDismissedH2(sysNoticeFromService);
  renderSystemStatus();
}

function handleStateRefreshFailure(error: unknown): void {
  console.warn('Agent Rooms: the rooms service did not answer.', error);
  if (sysBootBlocked || state === null) return;
  sysServiceUnavailable = true;
  renderSystemStatus();
}

function systemPollDelay(): number {
  if (sysBootBlocked) return SYS_POLL_BOOT_MS;
  if (sysLoadCheckPending && sysPendingPolls < SYS_POLL_PENDING_MAX_TRIES) return SYS_POLL_PENDING_MS;
  return SYS_POLL_IDLE_MS;
}

function scheduleSystemPolling(): void {
  if (sysPollTimer !== null) return;
  sysPollTimer = window.setTimeout(() => {
    sysPollTimer = null;
    void pollSystemStatus().finally(() => { scheduleSystemPolling(); });
  }, systemPollDelay());
}

function startSystemStatusPolling(): void {
  scheduleSystemPolling();
}

// Lightweight app-level poll: reads /state only to refresh the system notice
// (never re-renders rooms, never clears drafts). Hidden panels skip the work.
// If boot was blocked, the first answer restarts the normal boot path.
async function pollSystemStatus(): Promise<void> {
  if (document.hidden || sysPollInFlight) return;
  sysPollInFlight = true;
  try {
    const next = await service<StateAnswer>('GET', '/state');
    if (sysLoadCheckPending) sysPendingPolls += 1;
    if (sysBootBlocked) {
      void boot();
      return;
    }
    sysServiceUnavailable = false;
    if (state) state = { ...state, system: next.system };
    applySystemPayload(next.system);
  } catch (error) {
    if (!sysBootBlocked && state !== null) {
      if (!sysServiceUnavailable) console.warn('Agent Rooms: the rooms service did not answer.', error);
      sysServiceUnavailable = true;
      renderSystemStatus();
    }
  } finally {
    sysPollInFlight = false;
  }
}

// "重试" for H1 tools / service and the boot-blocked empty state. Repeated
// clicks share one request; buttons stay focusable while it runs.
function retrySystemCheck(): Promise<void> {
  if (sysRetryInFlight) return sysRetryInFlight;
  sysRetryInFlight = (async () => {
    try {
      if (sysBootBlocked) {
        await boot();
        return;
      }
      try {
        const loaded = await refreshState();
        if (!loaded && selectedId && selectedId === loadedRoomId) await refreshMessages();
        void loadSessions(true).catch(() => undefined);
      } catch (error) {
        console.warn('Agent Rooms: the rooms service did not answer.', error);
        if (state !== null) {
          sysServiceUnavailable = true;
          renderSystemStatus();
        }
      }
    } finally {
      sysRetryInFlight = null;
    }
  })();
  return sysRetryInFlight;
}

sysBadgeEl.addEventListener('click', () => {
  if (sysPopoverOpen) closeSysPopover(true);
  else openSysPopover();
});

sysPopoverCloseBtn.addEventListener('click', () => closeSysPopover(true));

sysNoticeDismissBtn.addEventListener('click', () => {
  const item = currentSysItem();
  if (!item || item.boot) return;
  if (item.tone === 'warning') {
    if (item.h2Key) {
      sysDismissedH2 = { ...sysDismissedH2, [item.h2Key]: Date.now() };
      persistSysDismissedH2();
    }
  } else {
    sysDismissedH1.add(item.code);
  }
  sysPopoverOpen = false;
  renderSystemStatus();
  if (!sysBadgeEl.classList.contains('hidden')) sysBadgeEl.focus({ preventScroll: true });
  else focusTopbarHome();
});

sysNoticeRetryBtn.addEventListener('click', () => { void retrySystemCheck(); });
emptyRetryBtn.addEventListener('click', () => { void retrySystemCheck(); });

document.addEventListener('pointerdown', (event) => {
  if (!sysPopoverOpen) return;
  const target = event.target as Node | null;
  if (target && (sysPopoverEl.contains(target) || sysBadgeEl.contains(target))) return;
  closeSysPopover(false);
}, true);

function showBootUnavailable(): void {
  setEmptyCopy(
    '房间服务不可用',
    '本地房间服务没有响应。已保存的消息、文档和工单不会丢失。重启 OpenCode 后点击“重试”。',
    false,
    '诊断码：AR_SERVICE_UNAVAILABLE',
    true,
  );
  emptyEl.setAttribute('lang', 'zh-CN');
  roomSelect.disabled = true;
  chatEl.classList.add('hidden');
  emptyEl.classList.remove('hidden');
  syncReadingSizeEntry();
}

async function loadPrefs(): Promise<void> {
  if (prefsLoaded) return;
  try {
    const selected = await host.storage.get(ROOM_KEY);
    if (typeof selected === 'string' && selected) selectedId = selected;
    const seen = await host.storage.get(SEEN_KEY);
    if (seen && typeof seen === 'object' && !Array.isArray(seen)) {
      for (const [roomId, value] of Object.entries(seen)) {
        if (typeof value === 'number' && Number.isFinite(value)) seenMap[roomId] = value;
      }
    }
  } catch {
    // Preferences are optional; the panel still works without them.
  }
  try {
    const storedSize = await host.storage.get(READING_SIZE_KEY);
    applyReadingSize(normalizeReadingSize(storedSize));
  } catch {
    applyReadingSize('large');
  }
  try {
    const dismissed = await host.storage.get(SYS_DISMISS_KEY);
    if (dismissed && typeof dismissed === 'object' && !Array.isArray(dismissed)) {
      const next: Record<string, number> = {};
      for (const [key, value] of Object.entries(dismissed)) {
        if (typeof value !== 'number' || !Number.isFinite(value)) continue;
        if (!/^[A-Z0-9_|.>]+$/.test(key)) continue;
        next[key] = value;
      }
      sysDismissedH2 = next;
    }
  } catch {
    // Unreadable dismissal memory counts as not dismissed (fail-visible).
  }
  prefsLoaded = true;
}

function rememberSelected(roomId: string): void {
  selectedId = roomId;
  void host.storage.set(ROOM_KEY, roomId).catch(() => undefined);
}
function selectedRoom(): Room | null {
  return state?.rooms.find((room) => room.id === selectedId) ?? null;
}

const HUMAN_ALIASES = new Set(['user', 'you', 'human']);

// The human has no session, so the room reserves the first free alias as the
// mention handle. A real member with that handle always wins.
function humanMentionHandle(room: Room): string | null {
  for (const handle of ['user', 'you', 'human']) {
    if (!room.members.some((member) => member.handle === handle)) return handle;
  }
  return null;
}

function isHumanMention(message: RoomMessage): boolean {
  if (message.author.kind !== 'agent') return false;
  const room = selectedRoom();
  if (!room) return false;
  const human = humanMentionHandle(room);
  if (human && message.mentions.some((handle) => handle.trim().toLowerCase() === human)) {
    return true;
  }
  const members = new Set(room.members.map((member) => member.handle));
  for (const match of message.text.matchAll(/@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g)) {
    const handle = match[1].toLowerCase();
    if (HUMAN_ALIASES.has(handle) && !members.has(handle)) return true;
  }
  return false;
}

// The panel is the human's console: only a room the human leads (created in the
// panel) can be changed from here. An agent-led room is managed by its lead.
function humanLeads(room: Room): boolean {
  return room.leadSessionId === null;
}

function leadLabel(room: Room): string {
  const title = sessionTitle(room.leadSessionId);
  if (title && room.owner) return `${title} (${handleTag(room.owner)})`;
  if (title) return title;
  return room.owner ? handleTag(room.owner) : 'the room lead';
}

function addBlockedMessage(room: Room): string {
  return `Only ${leadLabel(room)} can add agents to #${room.name}. Ask the lead in its chat.`;
}

function setComposerEnabled(enabled: boolean): void {
  inputEl.disabled = !enabled;
  sendBtn.disabled = !enabled || sending;
}

// ---------------------------------------------------------------------------
// Image attachments v1 (G module)
//
// Data layer: attachments-client.ts (uploadOne / makeBlobCache).
// View rules: attachments-ui.ts (geometry, copy, triage, focus arithmetic).
// This block only wires them to the panel: intake, chips, message strip,
// lightbox, and the two composer status regions.
// ---------------------------------------------------------------------------

type PendingAttachment = {
  key: string;
  // Bumped whenever the in-flight upload must be ignored (removed, cleared,
  // timed out). Every async continuation compares it before touching state.
  token: number;
  file: File;
  name: string;
  previewUrl: string;
  state: 'uploading' | 'ready' | 'failed';
  uploaded: UploadedRef | null;
  failure: AttachmentFailure | null;
  retryMode: 'retry' | 'resume' | null;
  lastProgressAt: number;
  sent: number;
  total: number;
  // The service-side id and byte offset once a resumable interruption is known,
  // so "继续" can continue from exactly what the service holds. Cleared on a
  // fresh upload and after a successful one.
  resumeFrom: { id: string; offset: number } | null;
  // The service-side id learned from the first progress tick, so a failure
  // before success still knows which pending record to resume.
  uploadedId: string | null;
};

class AttachmentAborted extends Error {}

const pendingAttachments: PendingAttachment[] = [];
let attachSeq = 0;
let attachWatchdog: number | null = null;
let attachStatusTimer: number | null = null;
// L1: the polite failure message that outranks later progress/notice writes.
let attachStatusPending: string | null = null;
let lastPostId: ClientPostIdState | null = null;
const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

// The panel passes its own transport; `service()` already attaches the
// service error `code` (main.ts:2504) so the UI can triage it directly.
const attachmentTransport: AttachmentTransport = {
  create: (roomId, input) => service<{
    attachment: { id: string; name: string; bytes: number };
    received: number;
    chunkBytes: number;
  }>('POST', `/rooms/${encodeURIComponent(roomId)}/attachments`, input),
  chunk: (roomId, id, offset, data) => service<{ received: number; complete: boolean }>(
    'PATCH',
    `/rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(id)}`,
    { offset, data },
  ),
};

// Lowercase 64-hex SHA-256, as the service requires.
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const digest = await crypto.subtle.digest('SHA-256', buffer as ArrayBuffer);
  let hex = '';
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

// --- composer nodes (created here, never in index.html) --------------------

const attachRowEl = createAttachRow(document);
const attachStatusEl = document.createElement('div');
attachStatusEl.id = 'attach-status';
attachStatusEl.setAttribute('role', 'status');
attachStatusEl.setAttribute('aria-live', 'polite');
attachStatusEl.setAttribute('aria-atomic', 'true');
attachStatusEl.dataset.empty = 'true';
// Size comes from styles.css (`#attach-status { font-size: 0.6875rem }`). The
// polite line is deliberately smaller than the assertive B-layer line (12px):
// §9.4 wants a hierarchy between "still going / did not make it" and "you must
// change something to send". An inline override here made that CSS rule dead.
const attachErrorRefs = createAttachError(document);
inputEl.before(attachRowEl, attachStatusEl, attachErrorRefs.box);

const dragHintEl = document.createElement('div');
dragHintEl.className = 'composer-drag-hint';
dragHintEl.textContent = '松开即可添加图片';
dragHintEl.setAttribute('aria-hidden', 'true');
dragHintEl.hidden = true;
composerEl.append(dragHintEl);

attachErrorRefs.dismiss.addEventListener('click', () => {
  hideAttachError(attachErrorRefs);
  attachBtn.focus({ preventScroll: true });
});

// --- composer status regions ----------------------------------------------

// `role="status"` is a live region: writing the same string twice is not
// announced again, so an identical message is cleared first (§6 row 8 wants a
// re-announcement when the full button is pressed again).
//
// `kind` decides precedence (L1): a polite failure stays on screen until the user
// changes something; a later progress/notice write must not talk over it.
function setAttachStatus(text: string, kind: AttachStatusWriteKind = 'progress'): void {
  if (attachStatusTimer !== null) {
    window.clearTimeout(attachStatusTimer);
    attachStatusTimer = null;
  }
  const plan = planAttachStatusWrite({ next: text, kind, pending: attachStatusPending });
  attachStatusPending = plan.pending;
  writeAttachStatus(attachStatusEl, plan.text, (run) => {
    attachStatusTimer = window.setTimeout(() => {
      attachStatusTimer = null;
      run();
    }, 30);
  });
}

function isAttachFull(): boolean {
  return attachmentButtonState(pendingAttachments.length).full;
}

// §6 row 8 goes to the polite status region, never to the assertive error line.
// `added` is only passed when a batch was partially taken (over-limit copy).
// `kind` is 'clear' when the notice answers an explicit user action (clicking the
// full button, dropping/pasting onto a full composer): that counts as a user
// change, so it may replace a pending failure line. A notice driven by progress
// must not (L1).
function showAttachNotice(added?: number, kind: AttachStatusWriteKind = 'progress'): void {
  const notice = attachmentFullNotice(added);
  if (notice.region === 'status') {
    setAttachStatus(notice.text, kind);
    return;
  }
  showAttachError(attachErrorRefs, notice.text);
}

function syncAttachButton(): void {
  const state = attachmentButtonState(pendingAttachments.length);
  attachBtn.setAttribute('aria-disabled', String(state.ariaDisabled));
  attachBtn.dataset.full = state.dataFull ? 'true' : 'false';
  attachBtn.title = state.title;
}

function attachChipModel(pending: PendingAttachment): AttachChipModel {
  return {
    key: pending.key,
    name: pending.name,
    alt: pending.name,
    previewUrl: pending.previewUrl,
    state: pending.state,
    retryMode: pending.retryMode,
  };
}

// Writes `data-count` and the chips in the same call (T1 / K3).
function renderAttachChips(): void {
  renderAttachRow({
    doc: document,
    row: attachRowEl,
    chips: pendingAttachments.map(attachChipModel),
    motion: progressAnimation({ reducedMotion: reducedMotionQuery.matches }),
    onRemove: removePendingAttachment,
    onRetry: retryPendingAttachment,
  });
  syncAttachButton();
}

// --- upload lifecycle ------------------------------------------------------

function createPendingAttachment(file: File): PendingAttachment {
  attachSeq += 1;
  return {
    key: `p_${attachSeq}`,
    token: 0,
    file,
    // The chip shows the user's original name (§4.4); only a blank one falls
    // back, and the extension then comes from the real file name.
    name: attachmentDisplayName({ name: file.name, ext: file.name }),
    previewUrl: URL.createObjectURL(file),
    state: 'uploading',
    uploaded: null,
    failure: null,
    retryMode: null,
    lastProgressAt: Date.now(),
    sent: 0,
    total: file.size,
    resumeFrom: null,
    uploadedId: null,
  };
}

async function startUpload(pending: PendingAttachment): Promise<void> {
  const roomId = selectedId;
  if (!roomId) return;
  pending.token += 1;
  const token = pending.token;
  // A resume keeps the offset the service already holds; a fresh upload starts
  // from zero. `resumeFrom` is cleared as soon as the resumed upload succeeds.
  const resume = pending.resumeFrom && pending.resumeFrom.offset > 0 ? pending.resumeFrom : null;
  pending.state = 'uploading';
  pending.failure = null;
  pending.retryMode = null;
  pending.sent = resume ? resume.offset : 0;
  pending.lastProgressAt = Date.now();
  renderAttachChips();
  armAttachWatchdog();
  try {
    const bytes = new Uint8Array(await pending.file.arrayBuffer());
    if (pending.token !== token) return;
    const uploaded = await uploadOne(roomId, { name: pending.name, bytes }, {
      transport: attachmentTransport,
      digest: sha256Hex,
      resume,
      onProgress: (fileId, sent, total) => {
        // Throwing here is the only cancellation the data layer offers: the
        // chunk loop calls onProgress after each acknowledged chunk, so an
        // aborted upload stops before the next request.
        if (pending.token !== token) throw new AttachmentAborted();
        // The id is needed to resume after a later failure: `pending.uploaded`
        // only exists on success, so remember it from the first progress tick.
        if (typeof fileId === 'string' && fileId) pending.uploadedId = fileId;
        pending.sent = sent;
        pending.total = total;
        pending.lastProgressAt = Date.now();
      },
    });
    if (pending.token !== token) return;
    pending.uploaded = uploaded;
    pending.state = 'ready';
    pending.resumeFrom = null;
    pending.lastProgressAt = Date.now();
    renderAttachChips();
    // S2: the file made it, so a red B-layer line about the earlier failure is
    // now false. Clear it or the same screen says "已丢弃。请重试。" next to two
    // ready chips.
    hideAttachError(attachErrorRefs);
    announceAttachProgress();
  } catch (error) {
    if (error instanceof AttachmentAborted || pending.token !== token) return;
    const code = (error as { code?: unknown } | null)?.code;
    // The service flattens its error details into the body top level, so
    // `expected` (= file.received) arrives as a sibling of `code`. The service
    // only accepts a chunk whose offset is exactly that value.
    const details = (error as { details?: unknown } | null)?.details as { expected?: unknown } | undefined;
    const expectedRaw = details && typeof details === 'object' ? Number(details.expected) : NaN;
    const totalBytes = pending.total || pending.file.size;
    const haveId = pending.uploadedId ?? (resume ? resume.id : null);
    // An offset equal to the file size means every byte is already there and
    // only the completion step failed; resuming there would be a no-op, so that
    // stays a plain retry. The record we were resuming may also be gone (expired
    // or deleted between sessions), in which case the next attempt must create a
    // new one instead of pointing at the same dead id forever.
    const recordGone = resume !== null && (
      code === 'AR_ATTACHMENT_NOT_FOUND'
      || code === 'AR_ATTACHMENT_EXPIRED'
      || code === 'AR_ATTACHMENT_INVALID_ID'
      || code === 'AR_ATTACHMENT_INCOMPLETE'
    );
    if (recordGone) {
      pending.resumeFrom = null;
      pending.uploadedId = null;
    } else if (Number.isSafeInteger(expectedRaw) && expectedRaw > 0 && expectedRaw < totalBytes && haveId) {
      pending.resumeFrom = { id: haveId, offset: expectedRaw };
    }
    const failure = triageAttachmentFailure({
      code,
      status: (error as { status?: unknown } | null)?.status,
      name: pending.name,
      bytes: pending.file.size,
      received: Number.isSafeInteger(expectedRaw) && expectedRaw > 0 ? expectedRaw : pending.sent,
      total: totalBytes,
      mime: pending.file.type,
    });
    if (!recordGone && pending.resumeFrom === null) {
      // A network drop has no `expected` in the body, but `pending.sent` is the
      // last acknowledged chunk boundary, and the service treats a chunk that is
      // already inside its received range as an exact replay (it compares the
      // bytes and answers 409 only on a mismatch). So that boundary is a safe
      // resume point; without it every blip would restart the whole file.
      const fallback = pending.sent;
      if (failure.resume && Number.isSafeInteger(fallback) && fallback > 0 && fallback < totalBytes && haveId) {
        pending.resumeFrom = { id: haveId, offset: fallback };
      }
    }
    if (recordGone) {
      // The bytes are still local and the user is looking at the same chip, so a
      // fresh upload is the useful offer; the copy keeps its "重新选择" wording.
      failure.retryable = true;
      failure.resume = false;
    }
    failPendingAttachment(pending, failure);
  }
}

function announceAttachProgress(): void {
  if (isAttachFull()) {
    showAttachNotice();
    return;
  }
  const ready = pendingAttachments.filter((pending) => pending.state === 'ready').length;
  setAttachStatus(ready > 0 ? attachmentProgressText('done', ready) : '');
}

function failPendingAttachment(pending: PendingAttachment, failure: AttachmentFailure): void {
  pending.state = 'failed';
  pending.failure = failure;
  // `uploadOne` restarts at offset 0 unless a resume point is known, and the
  // service accepts an exact replay of the bytes it already holds. So "继续" is
  // offered only when the failure itself says resume AND a usable resume point
  // was recorded; otherwise it is a plain "重试".
  const resumable = failure.resume
    && pending.resumeFrom !== null
    && pending.resumeFrom.offset > 0;
  pending.retryMode = resumable
    ? 'resume'
    : (failure.retryable ? 'retry' : null);
  pending.lastProgressAt = 0;
  renderAttachChips();
  if (failure.announce === 'alert') {
    // A batch-breaking rejection: assertive line, and the polite progress line
    // must not keep saying "正在上传…" once this upload is over. Other files may
    // already be ready, so fall back to their summary.
    showAttachError(attachErrorRefs, failure.message);
    const ready = pendingAttachments.filter((entry) => entry.state === 'ready').length;
    // A progress write, not a clear: if a DIFFERENT chip has an unhandled polite
    // failure, the alert from this chip must not silently erase it (L1). With no
    // such pending message this still drops "正在上传…" to the ready summary.
    setAttachStatus(ready > 0 ? attachmentProgressText('done', ready) : '', 'progress');
  } else {
    // A retryable single-file failure is polite (§9.4 L610): it goes to the
    // status region with the §6 sentence, and the alert line stays clear. This
    // is the `failure` kind, so it outranks a sibling chip finishing later (L1).
    hideAttachError(attachErrorRefs);
    setAttachStatus(failure.message, 'failure');
  }
}

function removePendingAttachment(key: string): void {
  const index = pendingAttachments.findIndex((pending) => pending.key === key);
  if (index < 0) return;
  const [removed] = pendingAttachments.splice(index, 1);
  removed.token += 1;
  URL.revokeObjectURL(removed.previewUrl);
  renderAttachChips();
  if (!isAttachFull()) setAttachStatus('', 'clear');
  const chips = attachRowEl.querySelectorAll<HTMLElement>('.attach-chip');
  const next = chips[Math.min(index, chips.length - 1)];
  const target = next?.querySelector<HTMLElement>('.attach-remove') ?? attachBtn;
  target.focus({ preventScroll: true });
}

function retryPendingAttachment(key: string): void {
  const pending = pendingAttachments.find((entry) => entry.key === key);
  if (!pending || pending.state === 'uploading') return;
  // L1: pressing retry/continue is a user change, so the previous failure line
  // must not outlive the action taken on it.
  setAttachStatus('', 'clear');
  void startUpload(pending);
}

function clearPendingAttachments(): void {
  if (!pendingAttachments.length) {
    renderAttachChips();
    return;
  }
  for (const pending of pendingAttachments) {
    pending.token += 1;
    URL.revokeObjectURL(pending.previewUrl);
  }
  pendingAttachments.length = 0;
  renderAttachChips();
  setAttachStatus('', 'clear');
  hideAttachError(attachErrorRefs);
  disarmAttachWatchdog();
}

// §6 "不出现永久上传中": 30s without a new acknowledged chunk converges to the
// offline copy instead of spinning forever.
function armAttachWatchdog(): void {
  if (attachWatchdog !== null) return;
  attachWatchdog = window.setInterval(() => {
    const now = Date.now();
    let uploading = false;
    for (const pending of pendingAttachments) {
      if (pending.state !== 'uploading') continue;
      uploading = true;
      if (!watchdogExpired(pending.lastProgressAt, now)) continue;
      pending.token += 1;
      failPendingAttachment(pending, triageAttachmentFailure({
        name: pending.name,
        received: pending.sent,
        total: pending.total || pending.file.size,
        timeout: true,
      }));
    }
    if (!uploading || !pendingAttachments.some((pending) => pending.state === 'uploading')) {
      disarmAttachWatchdog();
    }
  }, 1000);
}

function disarmAttachWatchdog(): void {
  if (attachWatchdog === null) return;
  window.clearInterval(attachWatchdog);
  attachWatchdog = null;
}

// --- intake (picker / drag / paste share these rules) ---------------------

function openAttachPicker(): void {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg,image/webp,image/gif';
  input.multiple = true;
  input.hidden = true;
  const drop = (): void => input.remove();
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    drop();
    if (files.length) void addAttachmentFiles(files, selectedId);
  });
  input.addEventListener('cancel', drop);
  composerEl.append(input);
  input.click();
}

async function addAttachmentFiles(files: File[], roomId: string): Promise<void> {
  if (!roomId || !files.length) return;
  if (isAttachFull()) {
    // §6 row 8: a reminder, not an error; role="status" keeps it polite. The
    // user just picked files, so this may replace an earlier failure line (L1).
    showAttachNotice(undefined, 'clear');
    return;
  }
  const plan = planAttachmentIntake(files as unknown as IntakeFile[], pendingAttachments.length);
  const rejection = plan.reject[0];
  if (rejection) showAttachError(attachErrorRefs, intakeRejectionText(rejection));
  // §6 L398 "或用户改动后消失": picking new files is a user change, so a stale
  // red line from the previous attempt must not sit above the new chips. A
  // rejection from THIS batch re-shows its own line just below.
  // L1: a new intake also consents to losing an earlier polite failure line.
  if (!rejection) hideAttachError(attachErrorRefs);
  setAttachStatus('', 'clear');

  const added: PendingAttachment[] = [];
  for (const file of plan.accept as unknown as File[]) {
    const pending = createPendingAttachment(file);
    pendingAttachments.push(pending);
    added.push(pending);
  }
  if (!added.length) {
    if (plan.overflow > 0) showAttachNotice();
    return;
  }
  renderAttachChips();
  // A partially taken batch reports how many were kept (§2.1); a batch that
  // exactly fills the last slots reports the plain ceiling reminder.
  if (plan.overflow > 0) showAttachNotice(added.length);
  else if (isAttachFull()) showAttachNotice();
  else setAttachStatus(attachmentProgressText('start', added.length));
  for (const pending of added) void startUpload(pending);
}

// --- drag and drop (T2: the document always prevents default) --------------

function updateComposerDrag(event: DragEvent, over: boolean): void {
  const types = event.dataTransfer ? (event.dataTransfer.types as unknown as ArrayLike<string>) : null;
  const state = over
    ? composerDragState({
      inside: true,
      hasFiles: dragTypesHaveFiles(types),
      hasImage: null,
      full: isAttachFull(),
    })
    : 'idle';
  composerEl.dataset.drag = state;
  dragHintEl.hidden = state !== 'over';
}

function dragFiles(event: DragEvent): File[] {
  const list = event.dataTransfer?.files;
  return list ? Array.from(list) : [];
}

// --- paste (D5: silent unless an image item exists) -----------------------

function pasteFiles(event: ClipboardEvent): File[] {
  const items = event.clipboardData?.items ?? null;
  if (!shouldHandlePaste(items as unknown as ArrayLike<ClipboardItemLike> | null)) return [];
  const picked = clipboardImageItems(items as unknown as ArrayLike<ClipboardItemLike>);
  const files: File[] = [];
  for (const item of picked) {
    const file = item.getAsFile ? item.getAsFile() : null;
    if (file) files.push(file as File);
  }
  return files;
}

// --- message strip --------------------------------------------------------

const attachmentBlobUrls = makeBlobCache({
  create: (bytes, mime) => URL.createObjectURL(new Blob([bytes], { type: mime })),
  revoke: (url) => URL.revokeObjectURL(url),
}, 32);
const attachmentFetching = new Set<string>();
const attachmentFailed = new Set<string>();
const attachmentWaiters = new Map<string, Set<(url: string) => void>>();
// Ids the current DOM holds a URL for. Every re-render releases the previous
// set before acquiring the new one, so the cache's reference count cannot grow
// without bound and LRU eviction cannot drop a URL that is still on screen.
let attachmentHeld = new Set<string>();

function releaseAttachmentUrls(): void {
  if (!attachmentHeld.size) return;
  for (const id of attachmentHeld) attachmentBlobUrls.release(id);
  attachmentHeld = new Set<string>();
}

// Returns a blob: URL when the bytes are already cached; otherwise null and the
// caller re-renders the node once the bytes arrive. Nothing but blob: URLs is
// ever put on an <img> src.
//
// `hold` decides who owns the reference. The message strip hands its ids to the
// render-scoped set so every re-render can release the previous one; the
// lightbox keeps its own single held id so a re-render cannot revoke the image
// the user is currently looking at.
function attachmentUrlFor(
  roomId: string,
  ref: { id: string; mime?: unknown },
  onReady: (url: string) => void,
  hold: (id: string) => void = (id) => { attachmentHeld.add(id); },
): string | null {
  const ready = attachmentBlobUrls.acquire(ref.id);
  if (ready) {
    hold(ref.id);
    return ready;
  }
  if (attachmentFailed.has(ref.id)) return null;
  const waiters = attachmentWaiters.get(ref.id) ?? new Set<(url: string) => void>();
  // The holder runs when the bytes finally arrive, so the reference the panel
  // takes here is released by the same render-scoped sweep as the cached path.
  waiters.add((url) => {
    hold(ref.id);
    onReady(url);
  });
  attachmentWaiters.set(ref.id, waiters);
  if (attachmentFetching.has(ref.id) || !roomId) return null;
  attachmentFetching.add(ref.id);
  void serviceBytes('GET', `/rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(ref.id)}/raw`)
    .then((answer) => {
      const mime = typeof ref.mime === 'string' && ref.mime ? ref.mime : 'application/octet-stream';
      const url = attachmentBlobUrls.acquire(ref.id, { data: answer.bytes, mime });
      if (!url) return;
      for (const notify of attachmentWaiters.get(ref.id) ?? []) notify(url);
    })
    .catch(() => {
      attachmentFailed.add(ref.id);
    })
    .finally(() => {
      attachmentFetching.delete(ref.id);
      attachmentWaiters.delete(ref.id);
    });
  return null;
}

function attachmentStripNode(message: RoomMessage): HTMLElement | null {
  const refs = Array.isArray(message.attachments) ? message.attachments : [];
  if (!refs.length) return null;
  const roomId = loadedRoomId ?? selectedId;
  return buildAttachmentStrip({
    doc: document,
    refs: refs.map((ref) => ({
      id: ref.id,
      name: ref.name,
      ext: ref.ext,
      mime: ref.mime,
      width: ref.width,
      height: ref.height,
    })),
    // Only used for the initial object-fit guess; applyAttachmentLayout()
    // replaces it with the measured strip width once the node is in the DOM.
    containerWidth: messagesEl.clientWidth || 506,
    resolveUrl: (id) => {
      const ref = refs.find((entry) => entry.id === id);
      return attachmentUrlFor(roomId, ref ?? { id }, (url) => {
        for (const img of messagesEl.querySelectorAll<HTMLImageElement>(`img[data-attachment-id="${id}"]`)) {
          img.src = url;
        }
      });
    },
    onOpen: (id) => openLightbox(refs, id, roomId),
  });
}

// Multi-image cells are sized from the measured strip width: height =
// min(cellWidth * h / w, 320), and only a clamped cell crops.
function applyAttachmentLayout(): void {
  for (const strip of messagesEl.querySelectorAll<HTMLElement>('.msg-attachments')) {
    if (Number(strip.dataset.count) < 2) continue;
    const width = strip.getBoundingClientRect().width;
    if (!width) continue;
    const cell = attachmentCellWidth(width);
    for (const img of strip.querySelectorAll<HTMLImageElement>('img')) {
      const natural = { w: Number(img.getAttribute('width')), h: Number(img.getAttribute('height')) };
      const fit = attachmentCellFit(natural.w, natural.h, cell);
      if (fit.objectFit === 'cover') img.dataset.fit = 'cover';
      else delete img.dataset.fit;
      if (fit.height > 0) img.style.height = `${fit.height}px`;
    }
  }
}

// --- lightbox -------------------------------------------------------------

const lightboxEl = document.createElement('div');
lightboxEl.id = 'image-lightbox';
lightboxEl.className = 'hidden';
lightboxEl.setAttribute('role', 'dialog');
lightboxEl.setAttribute('aria-modal', 'true');
lightboxEl.setAttribute('aria-label', ATTACH_DIALOG_LABEL);
const lightboxImg = document.createElement('img');
lightboxImg.alt = '';

function lightboxButton(glyph: string, label: string, className: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = glyph;
  button.setAttribute('aria-label', label);
  return button;
}

const lightboxClose = lightboxButton('×', ATTACH_CLOSE_LABEL, 'lightbox-close');
const lightboxPrev = lightboxButton('‹', ATTACH_PREV_LABEL, 'lightbox-nav');
lightboxPrev.dataset.step = 'prev';
const lightboxNext = lightboxButton('›', ATTACH_NEXT_LABEL, 'lightbox-nav');
lightboxNext.dataset.step = 'next';
const lightboxCounter = document.createElement('div');
lightboxCounter.className = 'lightbox-counter';
lightboxCounter.setAttribute('aria-hidden', 'true');
lightboxEl.append(lightboxImg, lightboxClose, lightboxPrev, lightboxNext, lightboxCounter);
appEl.append(lightboxEl);

type LightboxState = { refs: AttachmentRef[]; index: number; roomId: string } | null;
let lightboxState: LightboxState = null;
let lightboxReturnFocus: HTMLElement | null = null;

// The lightbox owns exactly one reference at a time, released when it moves to
// another image or closes, so a message re-render cannot revoke the image the
// user is looking at.
let lightboxHeldId: string | null = null;

function releaseLightboxUrl(): void {
  if (!lightboxHeldId) return;
  attachmentBlobUrls.release(lightboxHeldId);
  lightboxHeldId = null;
}

function renderLightbox(): void {
  const current = lightboxState;
  if (!current) return;
  const ref = current.refs[current.index];
  if (!ref) return;
  if (lightboxHeldId && lightboxHeldId !== ref.id) releaseLightboxUrl();
  lightboxImg.alt = attachmentDisplayName(ref);
  lightboxImg.removeAttribute('src');
  const url = attachmentUrlFor(current.roomId, ref, (ready) => {
    if (lightboxState && lightboxState.refs[lightboxState.index]?.id === ref.id) lightboxImg.src = ready;
  }, (id) => { lightboxHeldId = id; });
  if (url) lightboxImg.src = url;
  const nav = lightboxShowsNav(current.refs.length);
  lightboxPrev.classList.toggle('hidden', !nav);
  lightboxNext.classList.toggle('hidden', !nav);
  lightboxCounter.textContent = nav ? lightboxCounterText(current.index, current.refs.length) : '';
}

function stepLightbox(step: number): void {
  if (!lightboxState) return;
  lightboxState.index = lightboxNextIndex(lightboxState.index, lightboxState.refs.length, step);
  renderLightbox();
}

function openLightbox(refs: AttachmentRef[], id: string, roomId: string): void {
  const index = refs.findIndex((ref) => ref.id === id);
  lightboxState = { refs, index: index < 0 ? 0 : index, roomId };
  // Return focus lands on the thumbnail that opened the overlay (§5.1).
  lightboxReturnFocus = Array.from(messagesEl.querySelectorAll<HTMLElement>('.msg-image-btn'))
    .find((button) => button.dataset.attachmentId === id) ?? attachBtn;
  renderLightbox();
  lightboxEl.classList.remove('hidden');
  lightboxClose.focus({ preventScroll: true });
}

function closeLightbox(restoreFocus = true): void {
  if (lightboxEl.classList.contains('hidden')) return;
  lightboxState = null;
  releaseLightboxUrl();
  lightboxImg.removeAttribute('src');
  lightboxEl.classList.add('hidden');
  const target = lightboxReturnFocus;
  lightboxReturnFocus = null;
  if (!restoreFocus) return;
  const next = target && target.isConnected ? target : attachBtn;
  next.focus({ preventScroll: true });
}

lightboxClose.addEventListener('click', () => closeLightbox(true));
lightboxPrev.addEventListener('click', () => stepLightbox(-1));
lightboxNext.addEventListener('click', () => stepLightbox(1));
lightboxEl.addEventListener('click', (event) => {
  if (event.target === lightboxEl) closeLightbox(true);
});
// Tab trap: the same algorithm as the room drawer (main.ts:3730-3752).
lightboxEl.addEventListener('keydown', (event) => {
  if (!lightboxState) return;
  if (event.key === 'ArrowRight') {
    event.preventDefault();
    stepLightbox(1);
    return;
  }
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    stepLightbox(-1);
    return;
  }
  if (event.key !== 'Tab') return;
  const focusables = Array.from(lightboxEl.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )).filter((node) => node.getClientRects().length > 0);
  if (!focusables.length) {
    event.preventDefault();
    return;
  }
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !lightboxEl.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !lightboxEl.contains(active))) {
    event.preventDefault();
    first.focus();
  }
});

// ---------------------------------------------------------------------------
// #63 Panel room list: per-room derived signals, cache and grouped rendering.
//
// All signals come from the existing read-only APIs: /state plus, per room,
// GET /rooms/{id}/tickets and GET /rooms/{id}/messages?mention=user&limit=200.
// No service/plugin/hub changes, no new endpoints, no wake semantics touched.
// Remote list rendering (remoteRoomListEl) is deliberately left untouched.
// ---------------------------------------------------------------------------

type RoomDetailState = 'unknown' | 'ok' | 'failed';
type RoomDetail = {
  signature: string;
  tickets: TicketSummary[];
  ticketsState: RoomDetailState;
  ticketsLoading: boolean;
  ticketsRequest: number;
  mention: RoomMentionView;
  mentionState: RoomDetailState;
  mentionLoading: boolean;
  mentionRequest: number;
};

const roomDetailCache = new Map<string, RoomDetail>();

function roomSignalSignature(room: Room): string {
  return [
    room.messageCount,
    room.lastMentionAt ?? 0,
    room.lastMessage?.ts ?? 0,
    room.ticketCount ?? 0,
    room.ticketTotal ?? 0,
    room.ticketUpdatedAt ?? 0,
    room.pendingApprovals ?? 0,
    room.approvalUpdatedAt ?? 0,
  ].join('|');
}

const emptyMention = (): RoomMentionView => ({ hasUnread: false, count: 0, earliestAt: null });

function freshRoomDetail(room: Room): RoomDetail {
  return {
    signature: roomSignalSignature(room),
    tickets: [],
    ticketsState: 'unknown',
    ticketsLoading: false,
    ticketsRequest: 0,
    mention: emptyMention(),
    mentionState: 'unknown',
    mentionLoading: false,
    mentionRequest: 0,
  };
}

type MentionAnswer = { messages: Array<{ ts: number }>; truncated: boolean };

// Refresh a room's tickets + mention cache only when its /state signals change
// or when it is (re)entered. Failures remain unknown for their signal and are
// retried only on a later /state change or room entry (not an immediate loop).
function ensureRoomDetail(room: Room, force = false): void {
  const signature = roomSignalSignature(room);
  const cached = roomDetailCache.get(room.id);
  const detail = cached && cached.signature === signature ? cached : freshRoomDetail(room);
  roomDetailCache.set(room.id, detail);

  if (force) {
    detail.ticketsRequest += 1;
    detail.ticketsLoading = false;
    detail.ticketsState = 'unknown';
    detail.mentionRequest += 1;
    detail.mentionLoading = false;
    detail.mentionState = 'unknown';
  }
  if (detail.ticketsState === 'unknown' && !detail.ticketsLoading) {
    detail.ticketsLoading = true;
    const request = ++detail.ticketsRequest;
    void service<{ tickets: TicketSummary[] }>('GET', `/rooms/${encodeURIComponent(room.id)}/tickets`)
      .then((answer) => {
        if (roomDetailCache.get(room.id) !== detail || request !== detail.ticketsRequest) return;
        detail.tickets = Array.isArray(answer?.tickets) ? answer.tickets : [];
        detail.ticketsState = 'ok';
      })
      .catch(() => {
        if (roomDetailCache.get(room.id) === detail && request === detail.ticketsRequest) detail.ticketsState = 'failed';
      })
      .finally(() => {
        if (request === detail.ticketsRequest) detail.ticketsLoading = false;
        if (roomDetailCache.get(room.id) === detail) renderRoomList();
      });
  }
  if (detail.mentionState === 'unknown' && !detail.mentionLoading) {
    detail.mentionLoading = true;
    const request = ++detail.mentionRequest;
    void service<MentionAnswer>('GET', `/rooms/${encodeURIComponent(room.id)}/messages?mention=user&limit=200`)
      .then((answer) => {
        if (roomDetailCache.get(room.id) !== detail || request !== detail.mentionRequest) return;
        const messages = Array.isArray(answer?.messages) ? answer.messages : [];
        detail.mention = deriveMentionWindow({
          truncated: answer?.truncated === true,
          messages,
          seenAt: seenAt(room.id),
          lastMentionAt: room.lastMentionAt ?? 0,
        });
        detail.mentionState = 'ok';
      })
      .catch(() => {
        if (roomDetailCache.get(room.id) !== detail || request !== detail.mentionRequest) return;
        detail.mention = mentionFromStateOnly(room.lastMentionAt ?? 0, seenAt(room.id));
        detail.mentionState = 'failed';
      })
      .finally(() => {
        if (request === detail.mentionRequest) detail.mentionLoading = false;
        if (roomDetailCache.get(room.id) === detail) renderRoomList();
      });
  }
}

// Invalidate only the mention cache after markSeen clears the unread cursor,
// so a mention-only 待我处理 recalculates to 进行中/已完成 without waiting for
// a /state signal change.
function invalidateMentionAfterSeen(roomId: string): void {
  const detail = roomDetailCache.get(roomId);
  if (detail) detail.mentionState = 'unknown';
  const room = state?.rooms.find((entry) => entry.id === roomId);
  if (room) ensureRoomDetail(room);
}

function roomSignal(room: Room): RoomListSignal {
  const detail = roomDetailCache.get(room.id);
  const assignedToYou = detail?.ticketsState === 'ok'
    ? countTicketsAssignedToUser(detail.tickets)
    : 0;
  // Before the per-room request completes, use the /state boolean for @我 with
  // no count and no earliest time (never a guessed number).
  const mention = detail?.mentionState === 'ok'
    ? detail.mention
    : mentionFromStateOnly(room.lastMentionAt ?? 0, seenAt(room.id));
  const hasPlainUnread = !mention.hasUnread && (room.lastMessage?.ts ?? 0) > seenAt(room.id);
  return {
    id: room.id,
    name: room.name,
    pendingApprovals: room.pendingApprovals ?? 0,
    assignedToYou,
    ticketCount: room.ticketCount ?? 0,
    ticketTotal: room.ticketTotal ?? 0,
    mention,
    plainUnread: hasPlainUnread ? 1 : 0,
    lastActivityAt: Math.max(
      room.lastMessage?.ts ?? 0,
      room.ticketUpdatedAt ?? 0,
      room.approvalUpdatedAt ?? 0,
      room.createdAt,
    ),
    lastMessageAt: room.lastMessage?.ts ?? null,
  };
}

type RoomFilter = 'all' | RoomTone;
let roomFilter: RoomFilter = 'all';
const doneCollapsed = new Set<string>(['all']); // only the all-rooms view starts collapsed

const roomSidebarEl = document.createElement('aside');
roomSidebarEl.className = 'room-sidebar';
roomSidebarEl.setAttribute('aria-label', '房间列表');
const drawerToggleEl = document.createElement('button');
drawerToggleEl.type = 'button';
drawerToggleEl.className = 'room-drawer-toggle';
drawerToggleEl.setAttribute('aria-haspopup', 'dialog');
drawerToggleEl.setAttribute('aria-expanded', 'false');
drawerToggleEl.setAttribute('aria-controls', 'room-drawer');
drawerToggleEl.setAttribute('aria-label', '打开房间列表');
// M2: on narrow viewports this single flex:1 button carries the current room
// name, status badge, @我 reminder and the ▾ affordance. Desktop keeps a
// non-interactive name span (M1) and a separate 44px toggle in the topbar.
const drawerToggleCurrentEl = document.createElement('span');
drawerToggleCurrentEl.className = 'room-drawer-toggle-current';
const drawerToggleNameEl = document.createElement('span');
drawerToggleNameEl.id = 'drawer-toggle-room-name';
drawerToggleNameEl.className = 'room-drawer-toggle-name';
const drawerToggleBadgeEl = document.createElement('span');
drawerToggleBadgeEl.className = 'room-drawer-toggle-room-badge';
const drawerToggleMentionEl = document.createElement('span');
drawerToggleMentionEl.className = 'room-drawer-toggle-mention hidden';
drawerToggleMentionEl.setAttribute('aria-hidden', 'true');
const drawerToggleCaretEl = document.createElement('span');
drawerToggleCaretEl.className = 'room-drawer-toggle-caret';
drawerToggleCaretEl.setAttribute('aria-hidden', 'true');
drawerToggleCaretEl.textContent = '▾';
drawerToggleCurrentEl.append(drawerToggleNameEl, drawerToggleBadgeEl, drawerToggleMentionEl, drawerToggleCaretEl);
const drawerToggleGlyphEl = document.createElement('span');
drawerToggleGlyphEl.className = 'room-drawer-toggle-glyph';
drawerToggleGlyphEl.setAttribute('aria-hidden', 'true');
drawerToggleGlyphEl.textContent = '☰';
const drawerMentionBadgeEl = document.createElement('span');
drawerMentionBadgeEl.className = 'room-drawer-toggle-badge hidden';
drawerMentionBadgeEl.setAttribute('aria-hidden', 'true');
drawerToggleEl.append(drawerToggleCurrentEl, drawerToggleGlyphEl, drawerMentionBadgeEl);
const topbarCurrentEl = document.createElement('span');
topbarCurrentEl.className = 'topbar-room-current';
const topbarRoomNameEl = document.createElement('span');
topbarRoomNameEl.id = 'topbar-room-name';
topbarRoomNameEl.className = 'topbar-room-name';
topbarRoomNameEl.tabIndex = -1;
const topbarRoomBadgeEl = document.createElement('span');
topbarRoomBadgeEl.className = 'topbar-room-badge';
topbarCurrentEl.append(topbarRoomNameEl, topbarRoomBadgeEl);
const drawerMaskEl = document.createElement('div');
drawerMaskEl.className = 'room-drawer-mask hidden';
const drawerEl = document.createElement('div');
drawerEl.id = 'room-drawer';
drawerEl.className = 'room-drawer hidden';
drawerEl.setAttribute('role', 'dialog');
drawerEl.setAttribute('aria-modal', 'true');
drawerEl.setAttribute('aria-label', '房间');
const drawerHeadEl = document.createElement('div');
drawerHeadEl.className = 'room-drawer-head';
const drawerTitleEl = document.createElement('span');
drawerTitleEl.className = 'room-drawer-title';
drawerTitleEl.textContent = '房间';
const drawerCloseEl = document.createElement('button');
drawerCloseEl.type = 'button';
drawerCloseEl.className = 'room-drawer-close';
drawerCloseEl.setAttribute('aria-label', '关闭房间列表');
drawerCloseEl.textContent = '×';
drawerHeadEl.append(drawerTitleEl, drawerCloseEl);
const drawerBodyEl = document.createElement('div');
drawerBodyEl.className = 'room-drawer-body';
drawerEl.append(drawerHeadEl, drawerBodyEl);

let drawerReturnFocus: HTMLElement | null = null;
let roomListChromeInstalled = false;

function installRoomListChrome(): void {
  if (roomListChromeInstalled) return;
  const app = document.querySelector<HTMLElement>('.app');
  if (!app) return;
  roomListChromeInstalled = true;
  const topbar = app.querySelector<HTMLElement>('.topbar');
  if (topbar) {
    // M1: room name + badge lead the topbar; Aa / sys-badge stay to the right.
    // Prepending keeps the existing room-select -> sys-badge -> Aa DOM adjacency
    // that H1/H2 geometry checks rely on.
    topbar.prepend(topbarCurrentEl);
    topbar.append(drawerToggleEl);
  }
  // The drawer and sidebar mount on .app; the remote list node and its
  // rendering are not moved or changed.
  app.append(drawerMaskEl, drawerEl, roomSidebarEl);
  drawerToggleEl.addEventListener('click', () => openRoomDrawer());
  drawerCloseEl.addEventListener('click', () => closeRoomDrawer(true));
  drawerMaskEl.addEventListener('click', () => closeRoomDrawer(true));
  drawerEl.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeRoomDrawer(true);
      return;
    }
    if (event.key !== 'Tab') return;
    const focusables = Array.from(drawerEl.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )).filter((node) => node.getClientRects().length > 0);
    if (!focusables.length) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !drawerEl.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !drawerEl.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !drawerEl.classList.contains('hidden')) closeRoomDrawer(true);
  });
}

function openRoomDrawer(): void {
  drawerReturnFocus = drawerToggleEl;
  drawerEl.classList.remove('hidden');
  drawerMaskEl.classList.remove('hidden');
  drawerToggleEl.setAttribute('aria-expanded', 'true');
  const firstFocus = drawerEl.querySelector<HTMLElement>('.room-drawer-close');
  firstFocus?.focus({ preventScroll: true });
}

function closeRoomDrawer(restoreFocus: boolean): void {
  if (drawerEl.classList.contains('hidden')) return;
  drawerEl.classList.add('hidden');
  drawerMaskEl.classList.add('hidden');
  drawerToggleEl.setAttribute('aria-expanded', 'false');
  const target = drawerReturnFocus;
  drawerReturnFocus = null;
  if (restoreFocus && target) target.focus({ preventScroll: true });
}

type ListNode = {
  head: HTMLElement;
  title: HTMLElement;
  modeRow: HTMLElement;
  filterRow: HTMLElement;
  groups: HTMLElement;
  footer: HTMLElement;
};

function buildListNode(container: HTMLElement, inDrawer: boolean): ListNode {
  // Mode switch (local/remote) moved out of the topbar into the sidebar/drawer.
  const head = document.createElement('div');
  head.className = 'room-list-head';
  const title = document.createElement('span');
  title.className = 'room-list-title';
  title.textContent = '房间 0';
  const newBtn = document.createElement('button');
  newBtn.type = 'button';
  newBtn.className = 'room-list-new';
  newBtn.setAttribute('aria-label', '新建房间');
  newBtn.textContent = '+';
  newBtn.addEventListener('click', () => {
    newRoomForm.classList.remove('hidden');
    newRoomName.focus();
    if (inDrawer) closeRoomDrawer(false);
  });
  head.append(title, newBtn);

  const modeRow = document.createElement('div');
  modeRow.className = 'room-mode-row';
  modeRow.setAttribute('role', 'group');
  modeRow.setAttribute('aria-label', '连接模式');
  const local = document.createElement('button');
  local.type = 'button';
  local.className = 'mode-btn room-mode-btn';
  local.textContent = '本地';
  local.addEventListener('click', () => {
    setMode('local');
    if (inDrawer) closeRoomDrawer(false);
  });
  const remote = document.createElement('button');
  remote.type = 'button';
  remote.className = 'mode-btn room-mode-btn';
  remote.textContent = '远程';
  remote.addEventListener('click', () => {
    setMode('remote');
    if (inDrawer) closeRoomDrawer(false);
  });
  modeRow.append(local, remote);

  const filterRow = document.createElement('div');
  filterRow.className = 'room-filter-row';
  filterRow.setAttribute('role', 'group');
  filterRow.setAttribute('aria-label', '房间筛选');

  const groups = document.createElement('div');
  groups.className = 'room-groups';

  const footer = document.createElement('div');
  footer.className = 'room-list-footer';
  if (!inDrawer) {
    const footerNew = document.createElement('button');
    footerNew.type = 'button';
    footerNew.className = 'room-footer-new';
    footerNew.textContent = '+ 新建房间';
    footerNew.addEventListener('click', () => {
      newRoomForm.classList.remove('hidden');
      newRoomName.focus();
    });
    footer.append(footerNew);
  }

  container.replaceChildren(modeRow, filterRow, groups, footer);
  if (inDrawer) {
    drawerHeadEl.replaceChildren();
    drawerHeadEl.append(head);
    drawerCloseEl.addEventListener('click', () => closeRoomDrawer(true));
    drawerHeadEl.append(drawerCloseEl);
  } else {
    container.prepend(head);
  }
  return { head, title, modeRow, filterRow, groups, footer };
}

const sidebarList = buildListNode(roomSidebarEl, false);
const drawerList = buildListNode(drawerBodyEl, true);

function filterCounts(groups: ReturnType<typeof groupAndSortRooms>): Record<RoomFilter, number> {
  return {
    all: groups.needsYou.length + groups.active.length + groups.done.length,
    'needs-you': groups.needsYou.length,
    active: groups.active.length,
    done: groups.done.length,
  };
}

function renderListInto(
  list: ListNode,
  groups: ReturnType<typeof groupAndSortRooms>,
  counts: Record<RoomFilter, number>,
  previews: Map<string, { time: string; preview: string; hasPlainUnread: boolean }>,
): void {
  // M5: capture the focus key before any replaceChildren so a rebuild caused
  // by filtering/collapse/selection or a delayed /tickets|mention回填 restores
  // focus to the equivalent node instead of dropping it on <body>.
  const active = document.activeElement as HTMLElement | null;
  const inThisList = Boolean(active && (list.groups.contains(active) || list.filterRow.contains(active)));
  const focus = inThisList && active
    ? {
      filter: active.dataset.filter ?? null,
      groupTone: active.dataset.groupTone ?? null,
      roomId: active.dataset.roomId ?? null,
      inThisList: true,
    }
    : { filter: null, groupTone: null, roomId: null, inThisList: false };

  list.title.textContent = `房间 ${counts.all}`;
  // Mode buttons mirror the current mode.
  const modeButtons = Array.from(list.modeRow.querySelectorAll<HTMLButtonElement>('.room-mode-btn'));
  modeButtons.forEach((button, index) => {
    const isActive = (index === 0) === (mode === 'local');
    button.classList.toggle('active', isActive);
    button.setAttribute('aria-pressed', String(isActive));
  });

  // Filter chips: 全部 / 待我处理 / 进行中 / 已完成, each >=44 high, auto-wrap.
  const filters: Array<{ id: RoomFilter; label: string }> = [
    { id: 'all', label: '全部' },
    { id: 'needs-you', label: '待我处理' },
    { id: 'active', label: '进行中' },
    { id: 'done', label: '已完成' },
  ];
  const filterNodes = filters.map(({ id, label }) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'room-filter-chip';
    chip.dataset.filter = id;
    chip.textContent = `${label} ${counts[id]}`;
    chip.setAttribute('aria-pressed', String(roomFilter === id));
    chip.addEventListener('click', () => {
      // Choosing the done filter is an explicit request to see that group.
      if (id === 'done') doneCollapsed.delete('done');
      roomFilter = id;
      renderRoomList();
    });
    return chip;
  });
  list.filterRow.replaceChildren(...filterNodes);
  if (focus.inThisList && focus.filter) {
    const chip = list.filterRow.querySelector<HTMLElement>(`[data-filter="${focus.filter}"]`);
    chip?.focus({ preventScroll: true });
  }

  const sections: Array<{ tone: RoomTone; label: string; entries: typeof groups.needsYou }> = [
    { tone: 'needs-you', label: '待我处理', entries: groups.needsYou },
    { tone: 'active', label: '进行中', entries: groups.active },
    { tone: 'done', label: '已完成', entries: groups.done },
  ];
  const sectionNodes: HTMLElement[] = [];
  for (const section of sections) {
    if (roomFilter !== 'all' && roomFilter !== section.tone) continue;
    // Minor: a zero-room group is never rendered as an empty shell.
    if (section.entries.length === 0) continue;
    const groupEl = document.createElement('section');
    groupEl.className = 'room-group';
    groupEl.dataset.tone = section.tone;
    const collapsed = section.tone === 'done' && doneCollapsed.has(roomFilter);

    let headerEl: HTMLElement;
    if (section.tone === 'done') {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'room-group-head room-group-toggle';
      toggle.dataset.groupTone = section.tone;
      toggle.setAttribute('aria-expanded', String(!collapsed));
      toggle.setAttribute('aria-label', `${section.label}（${section.entries.length}）${collapsed ? '，展开' : '，折叠'}`);
      const caret = document.createElement('span');
      caret.className = 'room-group-caret';
      caret.setAttribute('aria-hidden', 'true');
      caret.textContent = collapsed ? '▸' : '▾';
      const label = document.createElement('span');
      label.textContent = `${section.label}（${section.entries.length}）`;
      toggle.append(label, caret);
      toggle.addEventListener('click', () => {
        if (doneCollapsed.has(roomFilter)) doneCollapsed.delete(roomFilter);
        else doneCollapsed.add(roomFilter);
        renderRoomList();
      });
      // A native button already supports Enter and Space activation; adding a
      // second key handler here would make keyboard activation toggle twice.
      headerEl = toggle;
    } else {
      const head = document.createElement('div');
      head.className = 'room-group-head';
      head.textContent = `${section.label}（${section.entries.length}）`;
      headerEl = head;
    }
    groupEl.append(headerEl);

    if (!collapsed) {
      const rows = section.entries.map((entry) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'room-row';
        row.dataset.roomId = entry.signal.id;
        row.dataset.tone = section.tone;
        const selected = entry.signal.id === selectedId;
        if (selected) row.classList.add('selected');
        // B2: every row carries aria-current; only the current room is true.
        row.setAttribute('aria-current', String(selected));
        const chips = roomListChips(entry.signal);
        // Badge pill.
        const badge = document.createElement('span');
        badge.className = 'room-badge';
        badge.dataset.tone = chips.badge.tone;
        badge.textContent = chips.badge.text;
        // Detail chips (at most 2).
        const chipWrap = document.createElement('span');
        chipWrap.className = 'room-chips';
        chipWrap.append(badge);
        for (const chip of chips.details) {
          const el = document.createElement('span');
          el.className = 'room-chip';
          el.dataset.kind = chip.kind;
          el.dataset.tone = chip.tone;
          el.textContent = chip.text;
          chipWrap.append(el);
        }
        const meta = previews.get(entry.signal.id) ?? { time: '—', preview: '还没有消息', hasPlainUnread: false };
        // Row 1: room name left, muted tabular time right (B1).
        const line1 = document.createElement('span');
        line1.className = 'room-row-line1';
        const name = document.createElement('span');
        name.className = 'room-row-name';
        name.textContent = `#${entry.signal.name}`;
        const time = document.createElement('span');
        time.className = 'room-row-time';
        time.textContent = meta.time;
        line1.append(name, time);
        // Row 3: one-line preview; plain-unread dot sits here (Minor 1), not
        // in the chip row, and never takes a chip slot.
        const preview = document.createElement('span');
        preview.className = 'room-row-preview';
        if (chips.plainUnreadDot && meta.hasPlainUnread) {
          const dot = document.createElement('span');
          dot.className = 'room-plain-unread';
          dot.setAttribute('aria-hidden', 'true');
          preview.append(dot);
        }
        const previewText = document.createElement('span');
        previewText.className = 'room-row-preview-text';
        previewText.textContent = meta.preview;
        preview.append(previewText);
        const lastClock = meta.time === '—' ? '' : meta.time.replace('昨天 ', '');
        row.setAttribute('aria-label', roomListAriaLabel(entry.signal, lastClock));
        row.append(line1, chipWrap, preview);
        row.addEventListener('click', () => {
          const fromDrawer = list === drawerList;
          openRoom(entry.signal.id);
          if (fromDrawer) {
            // M5: drawer rows disappear when the dialog closes; land focus on
            // the reopen control (or the desktop room name) instead of <body>.
            closeRoomDrawer(false);
            const landing = drawerToggleEl.getClientRects().length > 0
              ? drawerToggleEl
              : topbarRoomNameEl;
            landing.focus({ preventScroll: true });
          }
        });
        // M6: arrow/Home/End move focus across visible rows in one list;
        // Enter/Space stay native <button> activation (no duplicate handler).
        row.addEventListener('keydown', (event) => {
          const key = (event as KeyboardEvent).key;
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
          const rows = Array.from(list.groups.querySelectorAll<HTMLElement>('.room-row'));
          const index = rows.indexOf(row);
          const next = roomRowNavIndex(key, index, rows.length);
          if (next < 0 || next === index) return;
          event.preventDefault();
          rows[next]?.focus({ preventScroll: true });
          rows[next]?.scrollIntoView?.({ block: 'nearest' });
        });
        return row;
      });
      groupEl.append(...rows);
    }
    sectionNodes.push(groupEl);
  }
  list.groups.replaceChildren(...sectionNodes);

  if (focus.inThisList) {
    if (focus.roomId) {
      list.groups.querySelector<HTMLElement>(`.room-row[data-room-id="${focus.roomId}"]`)?.focus({ preventScroll: true });
    } else if (focus.groupTone) {
      list.groups.querySelector<HTMLElement>(`.room-group-toggle[data-group-tone="${focus.groupTone}"]`)?.focus({ preventScroll: true });
    }
  }
}

// Render the grouped room list into both the sidebar and the drawer. The <select>
// is kept and updated for the existing keyboard/focus/E2E contract; the visible
// list is the accessible grouped UI that replaces its flat option display.
function renderRoomList(): void {
  const rooms = state?.rooms ?? [];
  const signals = rooms.map(roomSignal);
  const groups = groupAndSortRooms(signals);
  const counts = filterCounts(groups);
  const previews = new Map<string, { time: string; preview: string; hasPlainUnread: boolean }>();
  for (const room of rooms) {
    previews.set(room.id, {
      time: formatRoomListTime(room.lastMessage?.ts ?? null),
      preview: roomListPreview(room.lastMessage ?? null),
      hasPlainUnread: Boolean(room.lastMessage?.ts && room.lastMessage.ts > seenAt(room.id)),
    });
  }
  renderListInto(sidebarList, groups, counts, previews);
  renderListInto(drawerList, groups, counts, previews);

  const currentRoom = rooms.find((room) => room.id === selectedId);
  const remoteRoom = mode === 'remote' ? remoteDetail?.room : null;
  const roomText = remoteRoom ? `#${remoteRoom.name}` : currentRoom ? `#${currentRoom.name}` : '房间';
  topbarRoomNameEl.textContent = roomText;
  const currentSignal = currentRoom ? signals.find((signal) => signal.id === currentRoom.id) ?? null : null;
  const currentChips = currentSignal ? roomListChips(currentSignal) : null;
  const badgeText = mode === 'remote' ? '远程' : currentChips?.badge.text ?? '';
  const badgeTone = mode === 'remote' ? 'neutral' : currentChips?.badge.tone ?? 'neutral';
  topbarRoomBadgeEl.textContent = badgeText;
  topbarRoomBadgeEl.dataset.tone = badgeTone;
  // M2: the single narrow toggle carries the same room name, badge and ▾.
  drawerToggleNameEl.textContent = roomText;
  drawerToggleBadgeEl.textContent = badgeText;
  drawerToggleBadgeEl.dataset.tone = badgeTone;
  drawerTitleEl.textContent = `房间 ${rooms.length}`;
  const unreadMentionRooms = signals.filter((signal) => signal.mention.hasUnread).length;
  drawerMentionBadgeEl.textContent = unreadMentionRooms > 0 ? String(unreadMentionRooms) : '';
  drawerMentionBadgeEl.classList.toggle('hidden', unreadMentionRooms === 0);
  // M2: visible @我 N text inside the toggle (not just a bare number badge).
  drawerToggleMentionEl.textContent = unreadMentionRooms > 0 ? `@我 ${unreadMentionRooms}` : '';
  drawerToggleMentionEl.classList.toggle('hidden', unreadMentionRooms === 0);
  drawerToggleEl.setAttribute(
    'aria-label',
    unreadMentionRooms > 0 ? `打开房间列表，${unreadMentionRooms} 个房间有未读提及` : '打开房间列表',
  );
  drawerToggleEl.setAttribute('aria-expanded', String(!drawerEl.classList.contains('hidden')));
}

function renderRoomSelect(): void {
  for (const room of state?.rooms ?? []) ensureRoomDetail(room);
  const rooms = state?.rooms ?? [];
  const pendingByRoom = new Map<string, number>();
  for (const entry of state?.wake?.pending ?? []) {
    pendingByRoom.set(entry.roomId, (pendingByRoom.get(entry.roomId) ?? 0) + entry.count);
  }
  const options = rooms.map((room) => {
    const unread = room.id !== selectedId && (room.lastMessage?.ts ?? 0) > seenAt(room.id);
    const mention = (room.lastMentionAt ?? 0) > seenAt(room.id);
    const queued = (pendingByRoom.get(room.id) ?? 0) > 0;
    const prefix = queued ? '⏳ ' : mention ? '@ ' : unread ? '• ' : '';
    const option = document.createElement('option');
    option.value = room.id;
    option.textContent = `${prefix}#${room.name} (${room.members.length})`;
    return option;
  });
  if (!options.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'No rooms';
    option.disabled = true;
    option.selected = true;
    roomSelect.replaceChildren(option);
    roomSelect.disabled = true;
    renderRoomList();
    return;
  }
  roomSelect.replaceChildren(...options);
  roomSelect.disabled = false;
  if (rooms.some((room) => room.id === selectedId)) roomSelect.value = selectedId;
  renderRoomList();
}

function renderHeader(): void {
  const room = selectedRoom();
  if (!room) {
    chatEl.classList.add('hidden');
    syncReadingSizeEntry();
    return;
  }
  const active = document.activeElement as HTMLElement | null;
  const activeInEmpty = Boolean(active && emptyEl.contains(active));
  chatEl.classList.remove('hidden');
  emptyEl.classList.add('hidden');
  if (activeInEmpty && focusLostToHidden(active)) focusTopbarHome();
  syncReadingSizeEntry();
  roomNameEl.textContent = `#${room.name}`;
  const lead = humanLeads(room)
    ? 'you'
    : leadLabel(room);
  roomMetaEl.textContent = `${room.members.length} agent${room.members.length === 1 ? '' : 's'}${lead ? ` · lead ${lead}` : ''}`;
  addAgentBtn.title = humanLeads(room) ? 'Add an agent' : `Only ${leadLabel(room)} can add agents`;
  notifyAllEl.checked = room.notify === 'all';
  remoteRoomEl.checked = room.remote === true;
  renderMembers();
  renderDocBadge();
  renderTicketBadge();
  renderWake();
}

function renderMembers(): void {
  const room = selectedRoom();
  if (!room) {
    membersEl.replaceChildren();
    membersEl.removeAttribute('role');
    membersEl.removeAttribute('aria-label');
    membersEl.classList.remove('has-more-right');
    chipRefs.clear();
    if (statusDetail) closeStatusDetail({ restoreFocus: false });
    return;
  }
  if (!room.members.length) {
    const note = document.createElement('span');
    note.className = 'muted';
    note.textContent = 'No agents yet. Add one to start.';
    membersEl.replaceChildren(note);
    membersEl.removeAttribute('role');
    membersEl.removeAttribute('aria-label');
    membersEl.classList.remove('has-more-right');
    chipRefs.clear();
    if (statusDetail) closeStatusDetail({ restoreFocus: false });
    return;
  }
  membersEl.setAttribute('role', 'group');
  membersEl.setAttribute('aria-label', '成员状态，可横向滚动');
  const memberHandles = new Set(room.members.map((member) => member.handle));
  for (const handle of [...chipRefs.keys()]) {
    if (!memberHandles.has(handle)) {
      chipRefs.get(handle)?.root.remove();
      chipRefs.delete(handle);
    }
  }
  const openHandle = statusDetail && statusDetail.roomId === room.id ? statusDetail.handle : '';
  const nodes = room.members.map((member) => {
    const status = memberStatusFor(room, member);
    let ref = chipRefs.get(member.handle);
    if (!ref) {
      ref = createChipRef(member.handle);
      chipRefs.set(member.handle, ref);
    }
    const open = member.handle === openHandle;
    ref.root.dataset.status = status.statusClass;
    ref.root.dataset.highlight = status.highlight;
    ref.root.dataset.open = open ? 'true' : 'false';
    ref.root.dataset.wake = status.wakeState ?? '';
    ref.root.dataset.conclusion = status.conclusion && status.conclusion.kind !== 'none' ? status.conclusion.kind : '';
    ref.root.dataset.conclusionRole = status.conclusionRole;
    ref.root.dataset.session = status.hasSession ? 'ready' : status.sessionState;
    ref.main.setAttribute('aria-expanded', open ? 'true' : 'false');
    ref.main.setAttribute('aria-label', status.ariaLabel);
    ref.main.title = status.tooltipTitle;
    ref.dot.dataset.tone = status.dotTone;
    ref.title.textContent = status.primaryText;
    ref.title.dataset.fallback = status.isFallback ? 'true' : 'false';
    ref.role.textContent = status.roleLabel;
    ref.role.dataset.role = status.role;
    ref.second.textContent = status.secondLine;
    ref.second.dataset.tone = status.secondTone;
    ref.at.setAttribute('aria-label', `插入 @${member.handle} 到输入框`);
    ref.at.title = `插入 @${member.handle}`;
    return ref.root;
  });
  const roomChanged = stripRoomId !== room.id;
  if (roomChanged) {
    stripRoomId = room.id;
    membersEl.scrollLeft = 0;
  }
  const current = Array.from(membersEl.children);
  const same = current.length === nodes.length && nodes.every((node, index) => current[index] === node);
  if (!same) {
    const previousScroll = roomChanged ? 0 : membersEl.scrollLeft;
    membersEl.replaceChildren(...nodes);
    membersEl.scrollLeft = previousScroll;
  }
  updateStatusFade();
  syncStatusDetail();
}

// ---------------------------------------------------------------------------
// Member status chips and the detail card (#25)
//
// Each chip is split: the body opens a modal-free detail card (a bottom drawer
// at 480, an anchored popover at 1280) and the 44x44 @ segment inserts a mention.
// The card only reads the room messages and the live /state wake queue; it
// never shows a session id, transcript or secret.

type ChipRef = {
  root: HTMLDivElement;
  main: HTMLButtonElement;
  at: HTMLButtonElement;
  dot: HTMLSpanElement;
  title: HTMLSpanElement;
  role: HTMLSpanElement;
  second: HTMLSpanElement;
};

type StatusDetailState = { roomId: string; handle: string; sessionId: string };

const chipRefs = new Map<string, ChipRef>();
let statusDetail: StatusDetailState | null = null;
let stripRoomId = '';

const statusAppEl = $<HTMLDivElement>('.app');
const statusLayerEl = document.createElement('div');
statusLayerEl.id = 'status-layer';
statusLayerEl.className = 'status-layer hidden';
const statusDialogEl = document.createElement('div');
statusDialogEl.id = 'status-dialog';
statusDialogEl.className = 'status-dialog';
statusDialogEl.setAttribute('role', 'dialog');
statusDialogEl.setAttribute('aria-modal', 'true');
statusDialogEl.setAttribute('aria-labelledby', 'status-dialog-title');
statusDialogEl.tabIndex = -1;

const statusGrabberEl = document.createElement('div');
statusGrabberEl.className = 'status-dialog-grabber';
statusGrabberEl.setAttribute('aria-hidden', 'true');
const statusScrollEl = document.createElement('div');
statusScrollEl.className = 'status-dialog-scroll';

const statusHeadEl = document.createElement('div');
statusHeadEl.className = 'status-dialog-head';
const statusWhoEl = document.createElement('div');
statusWhoEl.className = 'status-dialog-who';
const statusTitleEl = document.createElement('h2');
statusTitleEl.id = 'status-dialog-title';
statusTitleEl.className = 'status-dialog-handle';
const statusTitleDotEl = document.createElement('span');
statusTitleDotEl.className = 'status-dot';
const statusTitleTextEl = document.createElement('span');
statusTitleTextEl.id = 'status-dialog-handle-text';
statusTitleTextEl.className = 'status-dialog-handle-text';
statusTitleEl.append(statusTitleDotEl, statusTitleTextEl);
const statusMetaEl = document.createElement('div');
statusMetaEl.id = 'status-dialog-meta';
statusMetaEl.className = 'status-dialog-meta';
statusWhoEl.append(statusTitleEl, statusMetaEl);
const statusCloseBtn = document.createElement('button');
statusCloseBtn.id = 'status-dialog-close';
statusCloseBtn.type = 'button';
statusCloseBtn.className = 'status-dialog-x';
statusCloseBtn.setAttribute('aria-label', '关闭');
statusCloseBtn.textContent = '×';
statusHeadEl.append(statusWhoEl, statusCloseBtn);

const statusCurrentEl = document.createElement('div');
statusCurrentEl.id = 'status-dialog-current';
statusCurrentEl.className = 'status-dialog-current';
const statusCurrentRowEl = document.createElement('div');
statusCurrentRowEl.className = 'status-current-row';
const statusCurrentLabelEl = document.createElement('span');
statusCurrentLabelEl.className = 'status-current-label';
statusCurrentLabelEl.textContent = '当前状态';
const statusCurrentValueEl = document.createElement('span');
statusCurrentValueEl.className = 'status-current-value';
const statusCurrentDotEl = document.createElement('span');
statusCurrentDotEl.className = 'status-dot';
const statusCurrentWordEl = document.createElement('span');
statusCurrentWordEl.id = 'status-current-word';
statusCurrentValueEl.append(statusCurrentDotEl, statusCurrentWordEl);
statusCurrentRowEl.append(statusCurrentLabelEl, statusCurrentValueEl);
const statusCurrentNoteEl = document.createElement('div');
statusCurrentNoteEl.id = 'status-current-note';
statusCurrentNoteEl.className = 'status-dialog-note hidden';
statusCurrentEl.append(statusCurrentRowEl, statusCurrentNoteEl);

const statusWakeEl = document.createElement('div');
statusWakeEl.id = 'status-dialog-wake';
statusWakeEl.className = 'status-wake-block hidden';

const statusConclusionEl = document.createElement('div');
statusConclusionEl.id = 'status-dialog-conclusion';
statusConclusionEl.className = 'status-conclusion-section hidden';
const statusConclusionTitleRowEl = document.createElement('div');
statusConclusionTitleRowEl.className = 'status-conclusion-title-row';
const statusConclusionTitleEl = document.createElement('span');
statusConclusionTitleEl.id = 'status-conclusion-title';
statusConclusionTitleEl.className = 'status-conclusion-title';
const statusConclusionUnfinishedEl = document.createElement('span');
statusConclusionUnfinishedEl.id = 'status-conclusion-unfinished';
statusConclusionUnfinishedEl.className = 'status-unfinished';
statusConclusionUnfinishedEl.textContent = '（本轮尚未结束）';
const statusConclusionBodyEl = document.createElement('div');
statusConclusionBodyEl.id = 'status-conclusion-body';
statusConclusionBodyEl.className = 'status-conclusion-body';
statusConclusionTitleRowEl.append(statusConclusionTitleEl, statusConclusionUnfinishedEl);
statusConclusionEl.append(statusConclusionTitleRowEl, statusConclusionBodyEl);

const statusGuidanceEl = document.createElement('p');
statusGuidanceEl.id = 'status-dialog-guidance';
statusGuidanceEl.className = 'status-quota-guidance hidden';

statusScrollEl.append(statusHeadEl, statusCurrentEl, statusWakeEl, statusConclusionEl, statusGuidanceEl);
const statusActionsEl = document.createElement('div');
statusActionsEl.className = 'status-dialog-actions';
const statusInsertBtn = document.createElement('button');
statusInsertBtn.id = 'status-dialog-insert';
statusInsertBtn.type = 'button';
statusInsertBtn.className = 'primary status-dialog-insert';
const statusDismissBtn = document.createElement('button');
statusDismissBtn.id = 'status-dialog-dismiss';
statusDismissBtn.type = 'button';
statusDismissBtn.className = 'secondary status-dialog-dismiss';
statusDismissBtn.textContent = '关闭';
statusActionsEl.append(statusInsertBtn, statusDismissBtn);
statusDialogEl.append(statusGrabberEl, statusScrollEl, statusActionsEl);
statusLayerEl.append(statusDialogEl);
statusAppEl.append(statusLayerEl);

statusLayerEl.addEventListener('click', (event) => {
  if (event.target === statusLayerEl) closeStatusDetail();
});
statusCloseBtn.addEventListener('click', () => closeStatusDetail());
statusDismissBtn.addEventListener('click', () => closeStatusDetail());
statusInsertBtn.addEventListener('click', () => {
  const detail = statusDetail;
  if (!detail) return;
  closeStatusDetail({ restoreFocus: false });
  insertMention(detail.handle);
});
statusDialogEl.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeStatusDetail();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusables = Array.from(statusDialogEl.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )).filter((element) => !element.classList.contains('hidden') && element.offsetParent !== null);
  if (!focusables.length) {
    event.preventDefault();
    statusDialogEl.focus();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (!active || !statusDialogEl.contains(active)) {
    event.preventDefault();
    first.focus();
    return;
  }
  if (event.shiftKey) {
    if (active === first || active === statusDialogEl) {
      event.preventDefault();
      last.focus();
    }
  } else if (active === last) {
    event.preventDefault();
    first.focus();
  }
});

// Wheel-to-horizontal panning, mouse/pen drag panning (click suppression),
// native touch pan-x and Tab focus reveal all live in one shared helper (#43).
attachMemberStripPan(membersEl, { onScroll: updateStatusFade });
membersEl.addEventListener('scroll', () => { updateStatusFade(); }, { passive: true });
window.addEventListener('resize', () => {
  updateStatusFade();
  if (statusDetail) placeStatusDialog();
  if (quotaDetailOpen) placeQuotaDialog();
});
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(() => updateStatusFade()).observe(membersEl);
}

function createChipRef(handle: string): ChipRef {
  const root = document.createElement('div');
  root.className = 'status-chip';
  root.dataset.handle = handle;
  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'status-chip-main';
  main.setAttribute('aria-haspopup', 'dialog');
  main.setAttribute('aria-controls', 'status-dialog');
  main.setAttribute('aria-expanded', 'false');
  const row1 = document.createElement('span');
  row1.className = 'status-chip-row status-chip-row1';
  const dot = document.createElement('span');
  dot.className = 'status-dot';
  const titleEl = document.createElement('span');
  titleEl.className = 'status-chip-title';
  const roleEl = document.createElement('span');
  roleEl.className = 'status-chip-role';
  row1.append(dot, titleEl, roleEl);
  const second = document.createElement('span');
  second.className = 'status-chip-row status-chip-second';
  main.append(row1, second);
  const at = document.createElement('button');
  at.type = 'button';
  at.className = 'status-chip-at';
  at.textContent = '@';
  root.append(main, at);
  main.addEventListener('click', () => {
    const room = selectedRoom();
    const member = room?.members.find((entry) => entry.handle === handle);
    if (!room || !member) return;
    openStatusDetail(room.id, member);
  });
  at.addEventListener('click', () => {
    insertMention(handle);
  });
  return { root, main, at, dot, title: titleEl, role: roleEl, second };
}

function refreshStatusUi(): void {
  if (!selectedId) return;
  renderMembers();
}

function startStatusTicker(): void {
  if (statusTicker) return;
  // Relative times (刚刚 / N 分钟前 / 昨天 HH:MM) are recomputed once a
  // minute while the panel is visible. A hidden panel does no work.
  statusTicker = window.setInterval(() => {
    if (document.hidden || mode === 'remote') return;
    if (selectedId) refreshStatusUi();
    if (Date.now() - sessionsLoadedAt > 60_000) {
      void loadSessions(true).catch(() => undefined);
    }
  }, 60_000);
}

function updateStatusFade(): void {
  const room = selectedRoom();
  if (!room || !room.members.length) {
    membersEl.classList.remove('has-more-right');
    return;
  }
  const more = membersEl.scrollWidth - membersEl.clientWidth - membersEl.scrollLeft > 1;
  membersEl.classList.toggle('has-more-right', more);
}

function memberStatusFor(room: Room, member: Member): MemberStatus {
  const session = sessions.get(member.sessionId) ?? null;
  const sessionState: SessionLoadState = session ? 'ready' : sessionsState;
  const roomMessages = loadedRoomId === room.id ? messages : [];
  const statusLine: ParsedStatusLine | null = findLatestStatusLine(roomMessages, {
    handle: member.handle,
    sessionId: member.sessionId,
  });
  const entries = roomWakeEntries(room.id);
  const ownEntries = entries.filter((entry) => entry.sessionId === member.sessionId);
  const quotaView = quotaViewFor(room.id);
  let wake = null;
  if (ownEntries.length) {
    const waking = isWakingFor(room.id, member.sessionId);
    const reasonEntry = ownEntries.find((entry) => !entry.failed && !entry.held) ?? ownEntries[0];
    let reason = reasonEntry && !reasonEntry.failed && !reasonEntry.held
      ? wakeReasonFor(room.id, member.sessionId, reasonEntry)
      : null;
    // Older services omit pending[].reason; during host rate limiting the
    // global ledger is still enough to explain a waiting card correctly.
    if (!reason && reasonEntry && !reasonEntry.failed && !reasonEntry.held && quotaView?.limited) {
      reason = 'host-limit';
    }
    wake = aggregateWakeEntries(
      entries as WakePendingLike[],
      room.id,
      member.sessionId,
      waking,
      reason,
      state?.wake?.resetAt ?? null,
    );
  }
  const sessionInput: SessionStatusInput | null = session
    ? {
      title: safePanelText(session.title),
      activity: session.activity,
      outcome: session.outcome,
      doneSuggested: session.doneSuggested === true,
      updatedAt: session.updatedAt,
    }
    : null;
  return resolveMemberStatus({
    handle: member.handle,
    role: memberRole(room, member),
    sessionId: member.sessionId,
    sessionState,
    session: sessionInput,
    statusLine,
    wake,
    quotaLevel: quotaView ? quotaLevel(quotaView) : null,
    now: Date.now(),
  });
}

function findRoomMember(room: Room | null, handle: string): Member | null {
  if (!room) return null;
  return room.members.find((member) => member.handle === handle) ?? null;
}

function conclusionNodes(status: MemberStatus): HTMLElement[] {
  const conclusion = status.conclusion;
  if (!conclusion) return [];
  const nodes: HTMLElement[] = [];
  if (conclusion.kind === 'none') {
    const empty = document.createElement('div');
    empty.className = 'status-conclusion-empty';
    empty.textContent = conclusion.explanation || '暂无本轮结论。';
    nodes.push(empty);
    return nodes;
  }
  const badgeRow = document.createElement('div');
  badgeRow.className = 'status-badge-row';
  const badge = document.createElement('span');
  badge.className = 'status-badge';
  badge.dataset.tone = conclusion.tone;
  badge.dataset.kind = conclusion.kind;
  badge.textContent = conclusion.badgeLabel;
  badgeRow.append(badge);
  if (conclusion.supplement) {
    const supplement = document.createElement('span');
    supplement.className = 'status-conclusion-supplement';
    supplement.textContent = conclusion.supplement;
    badgeRow.append(supplement);
  }
  nodes.push(badgeRow);
  if (conclusion.explanation) {
    const note = document.createElement('p');
    note.className = 'status-conclusion-note';
    note.textContent = conclusion.explanation;
    nodes.push(note);
  }
  if (conclusion.progress) {
    const line = document.createElement('div');
    line.className = 'status-conclusion-line';
    const key = document.createElement('span');
    key.className = 'status-conclusion-key';
    key.textContent = '进展：';
    const value = document.createElement('span');
    value.textContent = conclusion.progress;
    line.append(key, value);
    nodes.push(line);
  }
  if (conclusion.next) {
    const line = document.createElement('div');
    line.className = 'status-conclusion-line';
    const key = document.createElement('span');
    key.className = 'status-conclusion-key';
    key.textContent = '下一步：';
    const value = document.createElement('span');
    value.textContent = conclusion.next;
    line.append(key, value);
    nodes.push(line);
  }
  if (conclusion.sourceLine) {
    const source = document.createElement('div');
    source.className = 'status-conclusion-source';
    source.textContent = conclusion.sourceLine;
    nodes.push(source);
  }
  return nodes;
}

function updateStatusDialogContent(): void {
  if (!statusDetail) return;
  const room = selectedRoom();
  if (!room || room.id !== statusDetail.roomId) {
    closeStatusDetail({ restoreFocus: false });
    return;
  }
  const member = findRoomMember(room, statusDetail.handle);
  if (!member) {
    closeStatusDetail({ restoreFocus: false });
    return;
  }
  if (statusDetail.sessionId !== member.sessionId) {
    statusDetail = { ...statusDetail, sessionId: member.sessionId };
  }
  const status = memberStatusFor(room, member);
  const activeBefore = document.activeElement as HTMLElement | null;
  const focusAction = activeBefore && statusWakeEl.contains(activeBefore)
    ? activeBefore.dataset.statusAction ?? ''
    : '';
  statusTitleTextEl.textContent = status.primaryText;
  statusTitleDotEl.dataset.tone = status.dotTone;
  statusMetaEl.replaceChildren();
  if (!status.isFallback && status.cardMeta.startsWith(`@${status.handle} · `)) {
    const handleMeta = document.createElement('span');
    handleMeta.className = 'status-dialog-handle-meta';
    handleMeta.textContent = `@${status.handle}`;
    statusMetaEl.append(handleMeta, document.createTextNode(status.cardMeta.slice(`@${status.handle}`.length)));
  } else {
    statusMetaEl.textContent = status.cardMeta;
  }
  statusCurrentEl.dataset.status = status.statusClass;
  statusCurrentDotEl.dataset.tone = status.dotTone;
  statusCurrentWordEl.textContent = status.statusWord;
  if (status.unknownNote) {
    statusCurrentNoteEl.textContent = status.unknownNote;
    statusCurrentNoteEl.classList.remove('hidden');
  } else {
    statusCurrentNoteEl.textContent = '';
    statusCurrentNoteEl.classList.add('hidden');
  }
  if (status.wakeBlock) {
    statusWakeEl.classList.remove('hidden');
    statusWakeEl.dataset.tone = status.wakeBlock.tone;
    statusWakeEl.dataset.state = status.wakeBlock.state;
    const left = document.createElement('div');
    left.className = 'status-wake-copy';
    const title = document.createElement('div');
    title.className = 'status-wake-title';
    title.textContent = status.wakeBlock.title;
    left.append(title);
    if (status.wakeBlock.detail) {
      const detail = document.createElement('div');
      detail.className = 'status-wake-detail';
      detail.textContent = status.wakeBlock.detail;
      left.append(detail);
    }
    const children: HTMLElement[] = [left];
    if (status.wakeBlock.action && status.wakeBlock.actionLabel) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'status-wake-action';
      button.dataset.statusAction = status.wakeBlock.action;
      button.textContent = status.wakeBlock.actionLabel;
      const forceFull = isForcePoolFull();
      button.disabled = forceFull;
      if (forceFull && state) {
        button.title = `force 池 ${state.wake.force.used}/${state.wake.force.limit} 已满，${formatWakeClock(state.wake.resetAt)} 重置`;
      }
      button.addEventListener('click', () => retryMemberWake(member.sessionId));
      children.push(button);
    }
    statusWakeEl.replaceChildren(...children);
    if (focusAction) {
      const next = statusWakeEl.querySelector<HTMLButtonElement>(`button[data-status-action="${focusAction}"]`);
      if (next && !next.disabled) next.focus();
    }
  } else {
    statusWakeEl.classList.add('hidden');
    statusWakeEl.replaceChildren();
    statusWakeEl.removeAttribute('data-tone');
    statusWakeEl.removeAttribute('data-state');
  }
  if (!status.conclusion || !status.conclusionTitle) {
    statusConclusionEl.classList.add('hidden');
    statusConclusionEl.removeAttribute('data-role');
    statusConclusionTitleEl.textContent = '';
    statusConclusionUnfinishedEl.classList.add('hidden');
    statusConclusionBodyEl.replaceChildren();
  } else {
    statusConclusionEl.classList.remove('hidden');
    statusConclusionEl.dataset.role = status.conclusionRole;
    statusConclusionTitleEl.textContent = status.conclusionTitle;
    if (status.conclusionUnfinished) statusConclusionUnfinishedEl.classList.remove('hidden');
    else statusConclusionUnfinishedEl.classList.add('hidden');
    statusConclusionBodyEl.replaceChildren(...conclusionNodes(status));
  }
  if (status.guidance) {
    statusGuidanceEl.textContent = status.guidance;
    statusGuidanceEl.classList.remove('hidden');
  } else {
    statusGuidanceEl.textContent = '';
    statusGuidanceEl.classList.add('hidden');
  }
  statusInsertBtn.textContent = `插入 @${status.handle}`;
  statusInsertBtn.setAttribute('aria-label', `插入 @${status.handle} 到输入框`);
  if (focusAction && !statusWakeEl.contains(document.activeElement) && !statusDialogEl.contains(document.activeElement)) {
    statusCloseBtn.focus({ preventScroll: true });
  }
  placeStatusDialog();
}

function syncStatusDetail(): void {
  if (!statusDetail) return;
  const room = selectedRoom();
  if (!room || room.id !== statusDetail.roomId) {
    closeStatusDetail({ restoreFocus: false });
    return;
  }
  const member = findRoomMember(room, statusDetail.handle);
  if (!member) {
    closeStatusDetail({ restoreFocus: false });
    return;
  }
  updateStatusDialogContent();
}

function retryMemberWake(sessionId: string): void {
  const room = selectedRoom();
  if (!room || !statusDetail) return;
  const entries = roomWakeEntries(room.id).filter((entry) => entry.sessionId === sessionId);
  const entry = entries.find((item) => item.failed)
    ?? entries.find((item) => item.held)
    ?? entries[0];
  if (!entry) return;
  closeStatusDetail({ restoreFocus: true });
  const button = document.createElement('button');
  button.type = 'button';
  void wakeNowFor(entry, button);
}

function openStatusDetail(roomId: string, member: Member): void {
  if (statusDetail && statusDetail.roomId === roomId && statusDetail.handle === member.handle) {
    statusDetail = { ...statusDetail, sessionId: member.sessionId };
    syncStatusDetail();
    return;
  }
  statusDetail = { roomId, handle: member.handle, sessionId: member.sessionId };
  statusLayerEl.classList.remove('hidden');
  statusScrollEl.scrollTop = 0;
  renderMembers();
  statusCloseBtn.focus({ preventScroll: true });
  placeStatusDialog();
}

function closeStatusDetail(options: { restoreFocus?: boolean } = {}): void {
  const detail = statusDetail;
  if (!detail) return;
  statusDetail = null;
  statusLayerEl.classList.add('hidden');
  statusDialogEl.style.left = '';
  statusDialogEl.style.right = '';
  statusDialogEl.style.top = '';
  statusDialogEl.style.bottom = '';
  statusDialogEl.style.width = '';
  statusDialogEl.style.maxHeight = '';
  statusScrollEl.scrollTop = 0;
  statusWakeEl.replaceChildren();
  statusConclusionBodyEl.replaceChildren();
  statusGuidanceEl.textContent = '';
  statusGuidanceEl.classList.add('hidden');
  for (const ref of chipRefs.values()) {
    ref.root.dataset.open = 'false';
    ref.main.setAttribute('aria-expanded', 'false');
  }
  if (options.restoreFocus !== false) {
    const ref = detail.roomId === selectedId ? chipRefs.get(detail.handle) : null;
    if (ref && ref.main.isConnected) ref.main.focus();
  }
}

function isNarrowStatusLayout(): boolean {
  return window.matchMedia('(max-width: 520px)').matches;
}

function placeStatusDialog(): void {
  if (!statusDetail) return;
  if (isNarrowStatusLayout()) {
    statusDialogEl.style.left = '';
    statusDialogEl.style.right = '';
    statusDialogEl.style.top = '';
    statusDialogEl.style.bottom = '';
    statusDialogEl.style.width = '';
    statusDialogEl.style.maxHeight = '';
    return;
  }
  const ref = chipRefs.get(statusDetail.handle);
  if (!ref) return;
  const rect = ref.root.getBoundingClientRect();
  const viewWidth = window.innerWidth;
  const viewHeight = window.innerHeight;
  const gap = 6;
  const margin = 12;
  const maxDialogHeight = 480;
  const width = Math.min(360, Math.max(280, viewWidth - margin * 2));
  let left = rect.left;
  if (left + width > viewWidth - margin) left = viewWidth - margin - width;
  left = Math.max(margin, left);
  statusDialogEl.style.width = `${width}px`;
  statusDialogEl.style.left = `${left}px`;
  statusDialogEl.style.right = 'auto';
  statusDialogEl.style.top = `${Math.max(margin, rect.bottom + gap)}px`;
  statusDialogEl.style.bottom = 'auto';
  statusDialogEl.style.maxHeight = `${maxDialogHeight}px`;
  const naturalHeight = statusDialogEl.offsetHeight;
  const spaceBelow = viewHeight - rect.bottom - gap - margin;
  const spaceAbove = rect.top - gap - margin;
  const desired = Math.min(naturalHeight, maxDialogHeight);
  if (desired > spaceBelow && spaceAbove > spaceBelow) {
    const cap = Math.max(120, Math.min(maxDialogHeight, spaceAbove));
    statusDialogEl.style.maxHeight = `${cap}px`;
    const actual = statusDialogEl.offsetHeight;
    statusDialogEl.style.top = `${Math.max(margin, rect.top - gap - actual)}px`;
  } else {
    statusDialogEl.style.maxHeight = `${Math.max(120, Math.min(maxDialogHeight, spaceBelow))}px`;
    statusDialogEl.style.top = `${Math.max(margin, rect.bottom + gap)}px`;
  }
}

function appendDocRefs(node: HTMLElement, message: RoomMessage): void {
  if (!message.docRefs?.length) return;
  const room = selectedRoom();
  const row = document.createElement('div');
  row.className = 'doc-refs';
  for (const ref of message.docRefs) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'doc-ref-chip';
    const title = document.createElement('span');
    title.className = 'doc-ref-title';
    title.textContent = ref.title;
    const meta = document.createElement('span');
    meta.className = 'doc-ref-meta';
    const current = room && docIndexFor === room.id
      ? docIndex.find((doc) => doc.id === ref.id)
      : undefined;
    let status = '';
    if (room && docIndexFor === room.id) {
      if (!current) {
        status = 'removed';
        meta.textContent = `rev ${ref.rev} · removed`;
      } else if (current.rev !== ref.rev) {
        status = 'stale';
        meta.textContent = `rev ${ref.rev} → ${current.rev} · ${formatBytes(ref.bytes)}`;
      } else {
        meta.textContent = `rev ${ref.rev} · ${formatBytes(ref.bytes)}`;
      }
    } else {
      meta.textContent = `rev ${ref.rev} · ${formatBytes(ref.bytes)}`;
    }
    if (status) button.classList.add(status);
    button.title = status === 'stale'
      ? `Cited at revision ${ref.rev}; the document is now revision ${current?.rev ?? '?'}. Open for the current text.`
      : status === 'removed'
        ? 'This document was removed from the room.'
        : `Open ${ref.title} (revision ${ref.rev}).`;
    button.append(title, meta);
    button.addEventListener('click', () => { void openDoc(ref.id); });
    row.append(button);
  }
  node.append(row);
}

// Event notes and approval bodies share the same renderer with the compact
// event class names; the legacy bare-URL autolink is kept for event notes.
let eventNoteSeq = 0;

function renderEventNote(container: HTMLElement, text: string): void {
  container.replaceChildren();
  const content = document.createElement('div');
  content.className = 'event-note-content';
  content.id = `event-note-${++eventNoteSeq}`;
  container.dataset.noteLength = String(text.length);
  container.dataset.notePending = 'true';

  renderMarkdown(content, text, { mode: 'event', autolinkBare: true });

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'event-note-toggle';
  toggle.hidden = true;
  toggle.textContent = '展开';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', content.id);
  toggle.addEventListener('click', () => {
    const collapsed = content.classList.toggle('is-collapsed');
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.textContent = collapsed ? '展开' : '收起';
  });

  container.append(content, toggle);
}

function applyEventNoteCollapse(root: HTMLElement = messagesEl): void {
  const notes = root.querySelectorAll<HTMLElement>('.event-note[data-note-pending]');
  notes.forEach((note) => {
    const content = note.querySelector<HTMLElement>('.event-note-content');
    const toggle = note.querySelector<HTMLButtonElement>('.event-note-toggle');
    if (!content || !toggle) return;
    const style = getComputedStyle(content);
    const fontSize = Number.parseFloat(style.fontSize) || 12;
    const lineHeight = Number.parseFloat(style.lineHeight) || fontSize * 1.5;
    const longText = Number(note.dataset.noteLength ?? '0') > 500;
    const tall = content.scrollHeight > lineHeight * 6 + 1;
    delete note.dataset.notePending;
    if (!longText && !tall) {
      toggle.remove();
      return;
    }
    content.classList.add('is-collapsed');
    toggle.hidden = false;
  });
}

type TicketSignal = {
  num: string;
  title: string;
  action: 'created' | 'updated';
  ticketId: string;
  changes: string;
  note: string;
};

function parseTicketSignal(text: string): TicketSignal | null {
  const match = text.match(/^Ticket #(\d+) "([^"]*)" (created|updated)(?: \(([^)]+)\))?\.?:?\s*([\s\S]*)$/);
  if (!match) return null;
  const rest = (match[5] ?? '').trim();
  let changes = rest;
  let note = '';
  if (match[3] === 'updated') {
    const noteAt = rest.search(/(?:^|\s)Note:\s*/);
    if (noteAt >= 0) {
      changes = rest.slice(0, noteAt).trim();
      note = rest.slice(noteAt).replace(/^\s*Note:\s*/, '').trim();
    }
  }
  changes = changes.replace(/^:\s*/, '').replace(/\.\s*$/, '').trim();
  return {
    num: match[1]!,
    title: match[2]!,
    action: match[3] as 'created' | 'updated',
    ticketId: match[4] ?? '',
    changes,
    note,
  };
}

function ticketChangeLabel(signal: TicketSignal): { label: string; kind: string; detail: string } {
  if (signal.action === 'created') {
    return { label: 'Created', kind: 'created', detail: signal.ticketId };
  }
  const status = signal.changes.match(/\bStatus\s+([a-z][a-z -]*?)\s*(?:→|->)\s*([a-z][a-z -]*?)(?=\s*(?:\.|,|;|\s+Note:|$))/i);
  if (status) {
    return {
      label: `Status ${status[1]!.trim()} → ${status[2]!.trim()}`,
      kind: 'status',
      detail: signal.changes,
    };
  }
  const moved = signal.changes.match(/\bMoved to\s+([a-z][a-z -]*?)(?=\s*(?:\.|,|;|\s+Note:|$))/i);
  if (moved) {
    return { label: `Moved to ${moved[1]!.trim()}`, kind: 'status', detail: signal.changes };
  }
  const priority = signal.changes.match(/\bPriority\s+(?:raised|lowered)?\s*from\s+([a-z-]+)\s+to\s+([a-z-]+)/i);
  if (priority) {
    return { label: `Priority ${priority[1]} → ${priority[2]}`, kind: 'update', detail: signal.changes };
  }
  if (/\bRenamed from\b/i.test(signal.changes)) {
    return { label: 'Renamed', kind: 'update', detail: signal.changes };
  }
  if (/\bUpdated the description\b/i.test(signal.changes)) {
    return { label: 'Description updated', kind: 'update', detail: signal.changes };
  }
  return {
    label: signal.changes ? 'Updated' : signal.note ? 'Note' : 'Event',
    kind: 'update',
    detail: signal.changes,
  };
}

function ticketEventNode(message: RoomMessage): HTMLElement | null {
  const signal = parseTicketSignal(message.text);
  if (!signal) return null;
  const card = document.createElement('article');
  card.className = 'feed-event-card';
  card.dataset.topic = 'ticket';

  const head = document.createElement('div');
  head.className = 'event-head';
  const kind = document.createElement('span');
  kind.className = 'event-kind';
  kind.textContent = 'Ticket';

  const object = document.createElement('span');
  object.className = 'event-object';
  const num = document.createElement('span');
  num.className = 'event-num';
  num.textContent = `#${signal.num}`;
  const title = document.createElement('span');
  title.className = 'event-title';
  title.textContent = signal.title;
  object.append(num, title);

  const change = ticketChangeLabel(signal);
  const badge = document.createElement('span');
  badge.className = 'event-change';
  badge.dataset.kind = change.kind;
  badge.textContent = change.label;
  if (change.detail) badge.title = change.detail;

  const time = document.createElement('time');
  time.className = 'event-time';
  time.dateTime = new Date(message.ts).toISOString();
  time.textContent = formatTime(message.ts);

  head.append(kind, object, badge, time);
  card.append(head);
  if (signal.note) {
    const note = document.createElement('div');
    note.className = 'event-note';
    renderEventNote(note, signal.note);
    card.append(note);
  }
  appendDocRefs(card, message);
  return card;
}

function approvalEventNode(message: RoomMessage): HTMLElement | null {
  if (!message.approvalId) return null;
  // One card per approval: only the request message becomes the card. Later
  // decision/expiry messages are folded into it, so the card refreshes in place
  // instead of adding a second card at the bottom of the room.
  if (!message.text.startsWith('审批请求：') || !message.text.includes('（待批）')) return null;
  const roomId = selectedId;
  const approval = roomId ? approvalSummaryFor(roomId, message.approvalId) : null;
  const status = approval?.status ?? approvalStatusFromMessage(message.text);
  const kind: ApprovalKind = approval?.kind ?? 'approval';
  const title = approvalCardTitle(message, approval);

  const card = document.createElement('article');
  card.className = 'feed-event-card';
  card.dataset.topic = 'approval';
  card.dataset.approvalId = message.approvalId;
  card.dataset.approvalKind = kind;

  const head = document.createElement('div');
  head.className = 'event-head';
  const kindEl = document.createElement('span');
  kindEl.className = 'event-kind';
  kindEl.textContent = APPROVAL_KIND_LABEL[kind];
  const object = document.createElement('span');
  object.className = 'event-object';
  const titleEl = document.createElement('span');
  titleEl.className = 'event-title';
  titleEl.textContent = title;
  object.append(titleEl);
  const badge = approvalCardChip(status);
  const time = document.createElement('time');
  time.className = 'event-time';
  time.dateTime = new Date(message.ts).toISOString();
  time.textContent = formatTime(message.ts);
  head.append(kindEl, object, badge, time);
  card.append(head);

  if (approval && status !== 'pending') {
    const meta = document.createElement('div');
    meta.className = 'approval-card-meta';
    const at = approval.decision?.at ?? approval.updatedAt;
    const progress = approval.kind === 'inquiry-group' ? `${groupProgressLabel(approval)} · ` : '';
    meta.textContent = approval.decision
      ? `${progress}${formatWhen(at)} · ${approval.decision.source === 'hub' ? '来自 Hub' : '来自面板'}`
      : `${progress}${formatWhen(at)}`;
    card.append(meta);
  }

  const noteText = approval?.decision?.message ?? approvalCardNote(message);
  if (noteText) {
    const note = document.createElement('div');
    note.className = 'event-note';
    renderEventNote(note, noteText);
    card.append(note);
  }

  const actions = document.createElement('div');
  actions.className = 'approval-card-actions';
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'link-btn';
  open.textContent = '查看';
  open.addEventListener('click', () => {
    if (roomId && message.approvalId) void openApprovalDetail(roomId, message.approvalId, 'card', open);
  });
  actions.append(open);
  if (status === 'pending') {
    const decide = document.createElement('button');
    decide.type = 'button';
    decide.className = 'primary';
    decide.textContent = '决定';
    decide.addEventListener('click', () => {
      if (roomId && message.approvalId) void openApprovalDetail(roomId, message.approvalId, 'card', decide);
    });
    actions.append(decide);
  }
  card.append(actions);
  return card;
}

function messageNode(message: RoomMessage, grouped: boolean): HTMLElement {
  if (message.topic === 'approval') {
    const card = approvalEventNode(message);
    if (card) return card;
    if (message.approvalId) {
      // The decision, expiry and cancel events stay in the log and the detail
      // history; the card above already shows their result.
      const folded = document.createElement('div');
      folded.className = 'approval-folded hidden';
      folded.dataset.approvalId = message.approvalId;
      return folded;
    }
  }
  if (message.topic === 'ticket') {
    const card = ticketEventNode(message);
    if (card) return card;
  }
  const node = document.createElement('div');
  if (message.author.kind === 'system') {
    node.className = message.notice ? 'msg system notice' : 'msg system';
    const text = document.createElement('div');
    text.className = 'text';
    renderMarkdown(text, readableSystemText(message.text), { mode: 'message' });
    node.append(text);
    appendDocRefs(node, message);
    return node;
  }
  const isUser = message.author.kind === 'user';
  const mentionsYou = !isUser && isHumanMention(message);
  node.className = `msg ${message.author.kind}${grouped ? ' grouped' : ''}${mentionsYou ? ' mentions-you' : ''}`;
  if (isUser) {
    node.style.setProperty('--agent-hue', String(agentHue('you')));
  } else {
    node.style.setProperty('--agent-hue', String(agentHue(message.author.handle)));
  }
  if (!grouped) {
    const head = document.createElement('div');
    head.className = 'msg-head';
    if (!isUser) {
      const title = sessionTitle(message.author.sessionId);
      head.append(avatarNode(title || message.author.handle, message.author.handle));
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = title || handleTag(message.author.handle);
      if (title) who.title = handleTag(message.author.handle);
      head.append(who);
      if (title) {
        const handle = document.createElement('span');
        handle.className = 'author-handle';
        handle.textContent = handleTag(message.author.handle);
        head.append(handle);
      }
    } else {
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = 'You';
      head.append(who);
    }
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = formatTime(message.ts);
    head.append(time);
    node.append(head);
  }
  if (mentionsYou) {
    const flag = document.createElement('div');
    flag.className = 'msg-flag';
    flag.textContent = 'To you';
    node.append(flag);
  }
  const text = document.createElement('div');
  text.className = 'text';
  renderRichText(text, message.text);
  node.append(text);
  // The strip follows the text so the reading order matches the visual order.
  const strip = attachmentStripNode(message);
  if (strip) node.append(strip);
  appendDocRefs(node, message);
  return node;
}

const MESSAGE_GROUP_MS = 5 * 60_000;

function renderMessages(stickToBottom: boolean): void {
  const previousScroll = messagesEl.scrollTop;
  const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 90;
  // Drop the URLs the previous DOM held before the new DOM acquires its own.
  releaseAttachmentUrls();
  messagesEl.replaceChildren();
  const shown = forYouOnly ? mentionMessages : messages;
  const mentionCount = forYouOnly
    ? mentionMessages.length
    : messages.filter((message) => isHumanMention(message)).length;
  forYouCountEl.textContent = mentionCount ? String(mentionCount) : '';
  if (!shown.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-thread';
    const room = selectedRoom();
    empty.textContent = forYouOnly
      ? 'No messages mention you yet. Agents can address you with @user.'
      : room?.members.length
        ? 'No messages yet. Say something, or mention an agent with @handle.'
        : room && !humanLeads(room)
          ? `No agents yet. Only ${leadLabel(room)} can add them.`
          : 'No agents in this room yet. Add one from your sessions.';
    messagesEl.append(empty);
  } else {
    let lastDay = '';
    let previous: RoomMessage | null = null;
    for (const message of shown) {
      const day = dayLabel(message.ts);
      if (day !== lastDay) {
        const separator = document.createElement('div');
        separator.className = 'date-sep';
        separator.textContent = day;
        messagesEl.append(separator);
        lastDay = day;
        previous = null;
      }
      const grouped = message.author.kind !== 'system'
        && previous !== null
        && previous.author.kind === message.author.kind
        && previous.author.sessionId === message.author.sessionId
        && previous.author.handle === message.author.handle
        && message.ts - previous.ts < MESSAGE_GROUP_MS;
      messagesEl.append(messageNode(message, grouped));
      previous = message.author.kind === 'system' ? null : message;
    }
  }
  applyEventNoteCollapse(messagesEl);
  applyAttachmentLayout();
  if (stickToBottom || nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
  else messagesEl.scrollTop = previousScroll;
}

function showEmpty(): void {
  // Disable before rewriting the empty state so focus recovery never lands on
  // a control that is about to become disabled.
  roomSelect.disabled = true;
  setEmptyCopy(
    'No rooms yet',
    'Create a room, then add agents from your sessions.',
    true,
  );
  chatEl.classList.add('hidden');
  emptyEl.classList.remove('hidden');
  syncReadingSizeEntry();
}

function setEmptyCopy(
  title: string,
  text: string,
  showButton: boolean,
  systemCode: string | null = null,
  showRetry = false,
): void {
  const active = document.activeElement as HTMLElement | null;
  const activeInEmpty = Boolean(active && emptyEl.contains(active));
  const titleEl = emptyEl.querySelector('.empty-title');
  const textEl = emptyEl.querySelector('.empty-text');
  if (titleEl) titleEl.textContent = title;
  if (textEl) textEl.textContent = text;
  emptyNewBtn.classList.toggle('hidden', !showButton);
  emptyCodeEl.textContent = systemCode ?? '';
  emptyCodeEl.classList.toggle('hidden', !systemCode);
  emptyRetryBtn.classList.toggle('hidden', !showRetry);
  if (!showRetry) emptyEl.removeAttribute('lang');
  if (activeInEmpty && focusLostToHidden(active)) focusTopbarHome();
}

function showLoading(): void {
  setEmptyCopy('Loading rooms…', 'The local rooms service is starting.', false);
  chatEl.classList.add('hidden');
  emptyEl.classList.remove('hidden');
  syncReadingSizeEntry();
}

async function refreshState(): Promise<boolean> {
  const token = ++stateToken;
  const next = await service<StateAnswer>('GET', '/state');
  if (token !== stateToken) return false;
  state = next;
  refreshLeadSessionUi();
  sysBootBlocked = false;
  sysServiceUnavailable = false;
  applySystemPayload(next.system);
  pruneWakeReasons();
  updateApprovalBadge();
  hideBanner();
  if (!selectedId || !next.rooms.some((room) => room.id === selectedId)) {
    selectedId = next.rooms[0]?.id ?? '';
    if (selectedId) rememberSelected(selectedId);
  }
  renderRoomSelect();
  if (!selectedId) {
    loadedRoomId = null;
    showEmpty();
    return false;
  }
  renderHeader();
  if (selectedId !== loadedRoomId) {
    resetDocsForRoom();
    docIndex = [];
    docIndexFor = null;
    docIndexLoading = null;
    tickets = [];
    ticketsLoadedFor = null;
    ticketsLoading = false;
    ticketsUpdatedAt = 0;
    ticketsLoadError = '';
    ticketAssigneeFilter = '';
    ticketDueFilter = 'any';
    ticketDueFilterEl.value = 'any';
    closeTicket();
    renderDocBadge();
    renderTicketBadge();
    await loadMessages(selectedId);
    if (view === 'docs') void loadDocs().catch((error) => toastError(error));
    if (view === 'tickets') void loadTickets().catch((error) => toastError(error));
    return true;
  }
  return false;
}

async function loadMessages(roomId: string): Promise<void> {
  setComposerEnabled(false);
  messages = [];
  lastId = '';
  loadedRoomId = roomId;
  // Attachment URLs belong to the room that was just left: close any open
  // lightbox, drop every cached blob and the failure memory, and clear the
  // composer chips before the first render.
  closeLightbox(false);
  releaseAttachmentUrls();
  attachmentBlobUrls.clear();
  attachmentFailed.clear();
  clearPendingAttachments();
  renderMessages(true);
  refreshStatusUi();
  try {
    const answer = await service<{ messages: RoomMessage[]; lastId: string }>(
      'GET',
      `/rooms/${encodeURIComponent(roomId)}/messages?limit=200`,
    );
    if (selectedId !== roomId) return;
    messages = answer.messages;
    lastId = answer.lastId;
    renderMessages(true);
    refreshStatusUi();
    void ensureDocIndex(roomId).catch((error) => toastError(error));
    void loadRoomApprovals(roomId).catch((error) => toastError(error));
    markSeen(roomId);
    setComposerEnabled(true);
  } catch (error) {
    if (loadedRoomId === roomId) loadedRoomId = null;
    throw error;
  }
}

async function loadMentionMessages(roomId: string): Promise<void> {
  const answer = await service<{ messages: RoomMessage[]; lastId: string }>(
    'GET',
    `/rooms/${encodeURIComponent(roomId)}/messages?mention=user&limit=200`,
  );
  if (selectedId !== roomId || !forYouOnly) return;
  mentionMessages = answer.messages;
  mentionLoadedFor = roomId;
  renderMessages(true);
}

async function refreshMessages(): Promise<void> {
  const roomId = selectedId;
  if (!roomId || roomId !== loadedRoomId) return;
  const answer = await service<{ messages: RoomMessage[]; lastId: string }>(
    'GET',
    `/rooms/${encodeURIComponent(roomId)}/messages?after=${encodeURIComponent(lastId)}&limit=200`,
  );
  if (selectedId !== roomId) return;
  if (answer.messages.length) {
    const known = new Set(messages.map((message) => message.id));
    for (const message of answer.messages) {
      if (!known.has(message.id)) messages.push(message);
    }
    lastId = answer.lastId;
    if (messages.length > 400) messages = messages.slice(-400);
    renderMessages(false);
    refreshStatusUi();
    if (answer.messages.some((message) => message.docRefs?.length)) {
      // A document event carries the new revision; refresh the index so open
      // citations can mark earlier revisions as outdated.
      void ensureDocIndex(roomId, true).catch((error) => toastError(error));
    }
    if (forYouOnly) void loadMentionMessages(roomId).catch((error) => toastError(error));
  }
  markSeen(roomId);
  renderHeader();
}

// ---------------------------------------------------------------------------
// Approvals and inquiries
//
// approvals/<roomId>.json is the entity store; the room message log is the
// visible event stream. A message with topic="approval" and approvalId becomes
// a feed card, and the panel is where the human decides. Decisions are idempotent
// on decisionId and expectedVersion, so a double click never changes a result.

function newApprovalDecisionId(): string {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '')
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `dec_${random}`.slice(0, 120);
}

function approvalRequesterLabel(approval: ApprovalSummary): string {
  if (approval.requestedBy.handle === 'you') return '你';
  const title = sessionTitle(approval.requestedBy.sessionId);
  return title ? `${title} (@${approval.requestedBy.handle})` : `@${approval.requestedBy.handle}`;
}

function remainingLabel(expiresAt: number): string {
  const ms = expiresAt - Date.now();
  if (ms <= 0) return '已到期，等待扫描';
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `剩余 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `剩余 ${hours} 小时${minutes % 60 ? ` ${minutes % 60} 分` : ''}`;
  const days = Math.floor(hours / 24);
  return `剩余 ${days} 天${hours % 24 ? ` ${hours % 24} 小时` : ''}`;
}

function approvalClockNode(expiresAt: number): HTMLSpanElement {
  const clock = document.createElement('span');
  clock.className = 'approval-clock';
  clock.dataset.approvalClock = String(expiresAt);
  clock.textContent = remainingLabel(expiresAt);
  return clock;
}

function updateApprovalClocks(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>('[data-approval-clock]').forEach((node) => {
    const expiresAt = Number(node.dataset.approvalClock);
    if (Number.isFinite(expiresAt)) node.textContent = remainingLabel(expiresAt);
  });
}

function startApprovalClock(): void {
  if (approvalClockTimer) return;
  approvalClockTimer = window.setInterval(() => {
    updateApprovalClocks(approvalsOverlayEl);
    if (!messagesEl.classList.contains('hidden')) updateApprovalClocks(messagesEl);
  }, 1_000);
}

function stopApprovalClock(): void {
  if (!approvalClockTimer) return;
  window.clearInterval(approvalClockTimer);
  approvalClockTimer = null;
}

function approvalSummaryFor(roomId: string, approvalId: string): ApprovalSummary | null {
  return roomApprovals.find((approval) => approval.id === approvalId && approval.roomId === roomId)
    ?? approvalInbox.find((approval) => approval.id === approvalId && approval.roomId === roomId)
    ?? null;
}

function approvalValueLabel(
  approval: Pick<ApprovalSummary, 'kind' | 'options'>,
  value: string,
): string {
  if (approval.kind !== 'approval') {
    const option = approval.options.find((entry) => entry.value === value);
    return option?.label ?? value;
  }
  if (value === 'approve') return '批准';
  if (value === 'deny') return '驳回';
  return value;
}

function approvalCardTitle(message: RoomMessage, approval: ApprovalSummary | null): string {
  if (approval) return approval.title;
  const request = message.text.match(/^审批请求：([\s\S]*?)（[^）]*）$/);
  const result = message.text.match(/^审批结果：([\s\S]*?) → /);
  return request?.[1] ?? result?.[1] ?? message.text;
}

function approvalStatusFromMessage(text: string): ApprovalStatus {
  if (text.includes('（已过期）')) return 'expired';
  if (text.includes('（已取消）')) return 'cancelled';
  if (text.includes('（待批）')) return 'pending';
  const outcome = text.match(/^审批结果：[\s\S]*? → (批准|驳回|回答：)/);
  if (outcome?.[1] === '批准') return 'approved';
  if (outcome?.[1] === '驳回') return 'denied';
  if (outcome?.[1] === '回答：') return 'answered';
  return 'pending';
}

function approvalCardNote(message: RoomMessage): string {
  const match = message.text.match(/^审批结果：[\s\S]*?（备注：([\s\S]*)）$/);
  return match?.[1] ?? '';
}

function approvalCardChip(status: ApprovalStatus): HTMLSpanElement {
  const badge = document.createElement('span');
  badge.className = 'event-change';
  badge.dataset.kind = status === 'pending'
    ? 'status'
    : status === 'approved' || status === 'answered'
      ? 'created'
      : 'update';
  badge.textContent = APPROVAL_STATUS_LABEL[status];
  return badge;
}

async function loadRoomApprovals(roomId: string, force = false): Promise<void> {
  if (!force && roomApprovalsFor === roomId) return;
  const answer = await service<{ roomId: string; approvals: ApprovalSummary[] }>(
    'GET',
    `/rooms/${encodeURIComponent(roomId)}/approvals?status=all`,
  );
  if (selectedId !== roomId) return;
  roomApprovals = answer.approvals;
  roomApprovalsFor = roomId;
  roomApprovalsUpdatedAt = selectedRoom()?.approvalUpdatedAt ?? 0;
  if (view === 'chat') renderMessages(false);
}

function updateApprovalBadge(): void {
  const count = state?.pendingApprovals
    ?? (state?.rooms.reduce((total, room) => total + (room.pendingApprovals ?? 0), 0) ?? 0);
  approvalsBadgeEl.textContent = count ? String(count) : '';
  approvalsOpenBtn.classList.toggle('has-pending', count > 0);
  approvalsOpenBtn.setAttribute('aria-label', count
    ? `Approvals: ${count} pending`
    : 'Approvals: none pending');
  if (approvalsBadgeEl.dataset.count !== String(count)) {
    approvalsBadgeEl.dataset.count = String(count);
    void host.setBadge(count).catch(() => undefined);
  }
}

function approvalRow(approval: ApprovalSummary): HTMLButtonElement {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'approval-row';
  row.dataset.status = approval.status;

  const top = document.createElement('div');
  top.className = 'approval-row-top';
  const chip = document.createElement('span');
  chip.className = 'approval-chip';
  chip.dataset.status = approval.status;
  chip.textContent = APPROVAL_STATUS_LABEL[approval.status];
  const title = document.createElement('span');
  title.className = 'approval-row-title';
  title.textContent = approval.title;
  top.append(chip, title);

  const sub = document.createElement('div');
  sub.className = 'approval-row-sub';
  const remote = approval as RemoteApproval;
  const room = approval.roomName
    ?? remote.roomName
    ?? state?.rooms.find((entry) => entry.id === approval.roomId)?.name
    ?? approval.roomId;
  const place = remote.nodeName ? `${remote.nodeName} · #${room}` : `#${room}`;
  sub.append(document.createTextNode(
    `${APPROVAL_KIND_LABEL[approval.kind]}${approval.kind === 'inquiry-group' ? ` · ${groupProgressLabel(approval)}` : ''} · ${place} · ${approvalRequesterLabel(approval)} · `,
  ));
  if (approval.status === 'pending') {
    sub.append(approvalClockNode(approval.expiresAt));
  } else {
    sub.append(document.createTextNode(
      `${APPROVAL_STATUS_LABEL[approval.status]} · ${formatWhen(approval.updatedAt)}`,
    ));
  }
  if (approval.decision?.message) {
    const note = document.createElement('div');
    note.className = 'approval-row-note';
    note.textContent = `备注：${approval.decision.message}`;
    row.append(top, sub, note);
  } else {
    row.append(top, sub);
  }
  row.addEventListener('click', () => {
    void openApprovalDetail(approval.roomId, approval.id, 'inbox', row, remote.nodeId);
  });
  return row;
}

function renderApprovalInbox(): void {
  const pending = approvalInbox.filter((approval) => approval.status === 'pending');
  const settled = approvalInbox.filter((approval) => approval.status !== 'pending').slice(0, 20);
  const nodes: HTMLElement[] = [];
  if (!pending.length && !settled.length) {
    const empty = document.createElement('div');
    empty.className = 'agent-empty';
    empty.textContent = '没有审批或质询。Agent 需要你拍板时会出现在这里。';
    nodes.push(empty);
  }
  if (pending.length) {
    const label = document.createElement('div');
    label.className = 'section-label';
    label.textContent = `待批 ${pending.length}`;
    nodes.push(label, ...pending.map(approvalRow));
  }
  if (settled.length) {
    const label = document.createElement('div');
    label.className = 'section-label';
    label.textContent = '最近已决';
    nodes.push(label, ...settled.map(approvalRow));
  }
  approvalListEl.replaceChildren(...nodes);
  updateApprovalClocks(approvalListEl);
  if (pending.length) startApprovalClock();
  else stopApprovalClock();
}

async function loadApprovalInbox(): Promise<void> {
  if (approvalMode === 'remote') {
    const answer = await service<{
      approvals: RemoteApproval[];
      pendingCount: number;
    }>('GET', '/hub/admin/approvals?limit=200');
    remoteInbox = answer.approvals;
    approvalInbox = answer.approvals;
    remoteInboxPending = answer.pendingCount;
    updateRemoteBadge();
    approvalsSummaryEl.textContent = `远程 · ${answer.pendingCount} 待批 · ${answer.approvals.length} 条`;
    if (approvalsOverlayEl.classList.contains('hidden')) return;
    if (approvalDetailEl.classList.contains('hidden')) renderApprovalInbox();
    updateApprovalClocks(approvalsOverlayEl);
    return;
  }
  const answer = await service<{
    approvals: ApprovalSummary[];
    counts: { pending: number; total: number };
  }>('GET', '/approvals?status=all&limit=500');
  approvalInbox = answer.approvals;
  approvalsSummaryEl.textContent = answer.counts.pending
    ? `${answer.counts.pending} 待批 · ${answer.counts.total} 总计`
    : `没有待批 · ${answer.counts.total} 总计`;
  if (approvalsOverlayEl.classList.contains('hidden')) return;
  if (approvalDetailEl.classList.contains('hidden')) renderApprovalInbox();
  updateApprovalClocks(approvalsOverlayEl);
}

function openApprovals(): void {
  approvalMode = mode === 'remote' ? 'remote' : 'local';
  approvalTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : approvalsOpenBtn;
  approvalsOverlayEl.classList.remove('hidden');
  approvalsInboxEl.classList.remove('hidden');
  approvalDetailEl.classList.add('hidden');
  approvalDetail = null;
  approvalDetailToken += 1;
  approvalsSummaryEl.textContent = approvalMode === 'remote' ? '远程 · 加载中…' : '加载中…';
  approvalListEl.replaceChildren();
  approvalsCloseBtn.focus();
  void loadApprovalInbox().catch((error) => {
    approvalsSummaryEl.textContent = remoteErrorMessage(error);
    toastError(error);
  });
}

function closeApprovals(): void {
  approvalDetailToken += 1;
  approvalSaving = false;
  approvalDetail = null;
  groupDraft = null;
  approvalCancelArmed = false;
  approvalsOverlayEl.classList.add('hidden');
  stopApprovalClock();
  const trigger = approvalTrigger;
  approvalTrigger = null;
  if (trigger?.isConnected) trigger.focus();
}

function showApprovalInbox(): void {
  approvalDetailToken += 1;
  approvalDetail = null;
  groupDraft = null;
  approvalCancelArmed = false;
  approvalDetailEl.classList.add('hidden');
  approvalsInboxEl.classList.remove('hidden');
  void loadApprovalInbox()
    .then(() => {
      const first = approvalListEl.querySelector<HTMLButtonElement>('.approval-row');
      (first ?? approvalsCloseBtn).focus();
    })
    .catch((error) => toastError(error));
}

// The detail body uses the message renderer (mentions and document citations),
// but the collapse rule stays the one from event notes: >500 chars or >6 lines.
function renderApprovalBody(container: HTMLElement, text: string): void {
  container.replaceChildren();
  if (!text.trim()) {
    const empty = document.createElement('div');
    empty.className = 'muted approval-body-empty';
    empty.textContent = '（无正文）';
    container.append(empty);
    return;
  }
  const note = document.createElement('div');
  note.className = 'event-note';
  note.dataset.noteLength = String(text.length);
  note.dataset.notePending = 'true';
  const content = document.createElement('div');
  content.className = 'event-note-content';
  const id = `approval-body-${++eventNoteSeq}`;
  content.id = id;
  renderMarkdown(content, text, { mode: 'event', textHook: renderPanelMarkdownTokens });
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'event-note-toggle';
  toggle.hidden = true;
  toggle.textContent = '展开';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', id);
  toggle.addEventListener('click', () => {
    const collapsed = content.classList.toggle('is-collapsed');
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.textContent = collapsed ? '展开' : '收起';
  });
  note.append(content, toggle);
  container.append(note);
  applyEventNoteCollapse(container);
}

function ensureGroupDraft(approval: Approval): GroupDraft {
  if (!groupDraft || groupDraft.approvalId !== approval.id) {
    groupDraft = { approvalId: approval.id, answers: {}, errors: {} };
  }
  return groupDraft;
}

function groupAnswerLabel(question: InquiryQuestion, answer: InquiryAnswer | undefined): string {
  if (!answer) return '未回答';
  if (answer.state === 'na') return '不适用（N/A）';
  if (answer.state === 'skipped') return '已跳过';
  if (question.kind === 'boolean') return answer.value === true ? '是' : answer.value === false ? '否' : '未回答';
  if (question.kind === 'choice') {
    const option = question.options.find((entry) => entry.value === answer.value);
    return option ? option.label : String(answer.value ?? '');
  }
  return typeof answer.value === 'string' ? answer.value : '';
}

function groupProgressLabel(approval: ApprovalSummary): string {
  const questions = approval.questions ?? [];
  if (approval.status === 'pending') return `${questions.length} 题`;
  const answers = approval.decision?.answers ?? approval.answers ?? [];
  const answered = answers.filter((answer) => answer.state === 'value').length;
  const na = answers.filter((answer) => answer.state === 'na').length;
  const skipped = answers.filter((answer) => answer.state === 'skipped').length;
  const extras = [na ? `${na} N/A` : '', skipped ? `${skipped} 跳过` : ''].filter(Boolean).join(' · ');
  return `已回答 ${answered}/${questions.length}${extras ? ` · ${extras}` : ''}`;
}

function groupFormProgress(approval: Approval, draft: GroupDraft): string {
  const questions = approval.questions ?? [];
  const filled = questions.filter((question) => draft.answers[question.id]).length;
  const remaining = questions.length - filled;
  return `进度 ${filled}/${questions.length}${remaining ? ` · 还有 ${remaining} 题未填` : ' · 已全部填写'}`;
}

function renderGroupForm(approval: Approval): HTMLElement {
  const questions = approval.questions ?? [];
  const draft = ensureGroupDraft(approval);
  const form = document.createElement('div');
  form.className = 'approval-group';
  const progress = document.createElement('div');
  progress.className = 'approval-group-progress';
  progress.dataset.groupProgress = 'true';
  progress.textContent = groupFormProgress(approval, draft);
  form.append(progress);

  questions.forEach((question, index) => {
    const field = document.createElement('div');
    field.className = 'approval-question';
    field.dataset.questionId = question.id;
    field.dataset.questionKind = question.kind;
    field.dataset.required = String(question.required);
    field.dataset.allowNa = String(question.allowNA);

    const head = document.createElement('div');
    head.className = 'approval-question-head';
    const num = document.createElement('span');
    num.className = 'approval-question-num';
    num.textContent = String(index + 1);
    const prompt = document.createElement('span');
    prompt.className = 'approval-question-prompt';
    prompt.textContent = question.prompt;
    head.append(num, prompt);

    const flags = document.createElement('div');
    flags.className = 'approval-question-flags';
    const requiredFlag = document.createElement('span');
    requiredFlag.className = 'approval-flag';
    requiredFlag.dataset.flag = question.required ? 'required' : 'optional';
    requiredFlag.textContent = question.required ? '必答' : '选答';
    flags.append(requiredFlag);
    if (question.allowNA) {
      const naFlag = document.createElement('span');
      naFlag.className = 'approval-flag';
      naFlag.dataset.flag = 'na';
      naFlag.textContent = '可 N/A';
      flags.append(naFlag);
    }
    if (!question.required) {
      const skipFlag = document.createElement('span');
      skipFlag.className = 'approval-flag';
      skipFlag.dataset.flag = 'skippable';
      skipFlag.textContent = '可跳过';
      flags.append(skipFlag);
    }
    head.append(flags);

    const controlId = `approval-q-${index}-${approval.id}`;
    const errorId = `${controlId}-error`;
    const current = draft.answers[question.id];
    const errorEl = document.createElement('div');
    errorEl.className = 'approval-question-error';
    errorEl.id = errorId;
    errorEl.setAttribute('role', 'alert');
    if (draft.errors[question.id]) errorEl.textContent = draft.errors[question.id];
    const setAnswer = (answer: GroupDraftAnswer | undefined): void => {
      if (answer) draft.answers[question.id] = answer;
      else delete draft.answers[question.id];
      delete draft.errors[question.id];
      errorEl.textContent = '';
      field.querySelectorAll('[aria-invalid="true"]').forEach((node) => node.removeAttribute('aria-invalid'));
      progress.textContent = groupFormProgress(approval, draft);
    };

    if (question.kind === 'choice') {
      const select = document.createElement('select');
      select.className = 'search approval-question-select';
      select.id = controlId;
      select.setAttribute('aria-label', question.prompt);
      select.setAttribute('aria-describedby', errorId);
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = '请选择…';
      select.append(placeholder);
      question.options.forEach((option, optionIndex) => {
        const node = document.createElement('option');
        node.value = `v:${optionIndex}`;
        node.textContent = option.label;
        select.append(node);
      });
      if (question.allowNA) {
        const node = document.createElement('option');
        node.value = '__na';
        node.textContent = '不适用（N/A）';
        select.append(node);
      }
      if (!question.required) {
        const node = document.createElement('option');
        node.value = '__skipped';
        node.textContent = '跳过此题';
        select.append(node);
      }
      if (current?.state === 'na') select.value = '__na';
      else if (current?.state === 'skipped') select.value = '__skipped';
      else if (current?.state === 'value') {
        const optionIndex = question.options.findIndex((option) => option.value === current.value);
        if (optionIndex >= 0) select.value = `v:${optionIndex}`;
      }
      if (draft.errors[question.id]) select.setAttribute('aria-invalid', 'true');
      select.addEventListener('change', () => {
        if (!select.value) setAnswer(undefined);
        else if (select.value === '__na') setAnswer({ state: 'na' });
        else if (select.value === '__skipped') setAnswer({ state: 'skipped' });
        else {
          const option = question.options[Number(select.value.slice(2))];
          setAnswer(option ? { state: 'value', value: option.value } : undefined);
        }
      });
      field.append(head, select, errorEl);
      form.append(field);
      return;
    }

    if (question.kind === 'boolean') {
      const group = document.createElement('div');
      group.className = 'approval-boolean-group';
      group.id = controlId;
      group.setAttribute('role', 'radiogroup');
      group.setAttribute('aria-label', question.prompt);
      group.setAttribute('aria-describedby', errorId);
      if (draft.errors[question.id]) group.setAttribute('aria-invalid', 'true');
      const name = `approval-bool-${approval.id}-${index}`;
      const choices: Array<{ value: string; label: string }> = [
        { value: '__true', label: '是' },
        { value: '__false', label: '否' },
      ];
      if (question.allowNA) choices.push({ value: '__na', label: '不适用（N/A）' });
      if (!question.required) choices.push({ value: '__skipped', label: '跳过此题' });
      let selected = '';
      if (current?.state === 'na') selected = '__na';
      else if (current?.state === 'skipped') selected = '__skipped';
      else if (current?.state === 'value') {
        selected = current.value === true ? '__true' : current.value === false ? '__false' : '';
      }
      choices.forEach((choice) => {
        const label = document.createElement('label');
        label.className = 'approval-boolean-choice';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = name;
        input.value = choice.value;
        input.checked = selected === choice.value;
        input.addEventListener('change', () => {
          if (!input.checked) return;
          if (choice.value === '__na') setAnswer({ state: 'na' });
          else if (choice.value === '__skipped') setAnswer({ state: 'skipped' });
          else setAnswer({ state: 'value', value: choice.value === '__true' });
        });
        const textNode = document.createElement('span');
        textNode.textContent = choice.label;
        label.append(input, textNode);
        group.append(label);
      });
      field.append(head, group, errorEl);
      form.append(field);
      return;
    }

    const textarea = document.createElement('textarea');
    textarea.className = 'approval-question-text';
    textarea.id = controlId;
    textarea.rows = 2;
    textarea.maxLength = 500;
    textarea.placeholder = '输入回答（最多 500 字）';
    textarea.setAttribute('aria-label', question.prompt);
    textarea.setAttribute('aria-describedby', errorId);
    const nonValueState = current?.state === 'na' || current?.state === 'skipped';
    textarea.disabled = nonValueState;
    textarea.value = current?.state === 'value' && typeof current.value === 'string' ? current.value : '';
    if (draft.errors[question.id]) textarea.setAttribute('aria-invalid', 'true');
    textarea.addEventListener('input', () => {
      setAnswer({ state: 'value', value: textarea.value });
    });
    const row = document.createElement('div');
    row.className = 'approval-question-row';
    if (question.allowNA || !question.required) {
      const stateSelect = document.createElement('select');
      stateSelect.className = 'search approval-question-state';
      stateSelect.setAttribute('aria-label', `${question.prompt} 的状态`);
      const valueOption = document.createElement('option');
      valueOption.value = 'value';
      valueOption.textContent = '作答';
      stateSelect.append(valueOption);
      if (question.allowNA) {
        const naOption = document.createElement('option');
        naOption.value = 'na';
        naOption.textContent = '不适用（N/A）';
        stateSelect.append(naOption);
      }
      if (!question.required) {
        const skippedOption = document.createElement('option');
        skippedOption.value = 'skipped';
        skippedOption.textContent = '跳过此题';
        stateSelect.append(skippedOption);
      }
      stateSelect.value = current?.state ?? 'value';
      stateSelect.addEventListener('change', () => {
        if (stateSelect.value === 'value') {
          textarea.disabled = false;
          setAnswer({ state: 'value', value: textarea.value });
          textarea.focus();
        } else if (stateSelect.value === 'na') {
          textarea.disabled = true;
          setAnswer({ state: 'na' });
        } else {
          textarea.disabled = true;
          setAnswer({ state: 'skipped' });
        }
      });
      row.append(stateSelect);
    }
    field.append(head, textarea, row, errorEl);
    form.append(field);
  });
  return form;
}

function renderGroupAnswers(approval: Approval): HTMLElement {
  const questions = approval.questions ?? [];
  const answers = approval.decision?.answers ?? approval.answers ?? [];
  const byId = new Map(answers.map((answer) => [answer.questionId, answer]));
  const box = document.createElement('div');
  box.className = 'approval-group approval-group-readonly';
  const progress = document.createElement('div');
  progress.className = 'approval-group-progress';
  progress.dataset.groupProgress = 'true';
  progress.textContent = groupProgressLabel(approval);
  box.append(progress);
  questions.forEach((question, index) => {
    const row = document.createElement('div');
    row.className = 'approval-question approval-question-readonly';
    row.dataset.questionId = question.id;
    row.dataset.questionKind = question.kind;
    const head = document.createElement('div');
    head.className = 'approval-question-head';
    const num = document.createElement('span');
    num.className = 'approval-question-num';
    num.textContent = String(index + 1);
    const prompt = document.createElement('span');
    prompt.className = 'approval-question-prompt';
    prompt.textContent = question.prompt;
    head.append(num, prompt);
    const answer = byId.get(question.id);
    const value = document.createElement('div');
    value.className = 'approval-question-answer';
    value.dataset.answerState = answer?.state ?? 'unanswered';
    value.textContent = groupAnswerLabel(question, answer);
    row.append(head, value);
    box.append(row);
  });
  return box;
}

function renderApprovalDetail(): void {
  const approval = approvalDetail;
  if (!approval) return;
  const remote = approval as Approval & { nodeId?: string; nodeName?: string; roomName?: string };
  const room = state?.rooms.find((entry) => entry.id === approval.roomId);
  approvalDetailTitleEl.textContent = approval.title;
  approvalDetailChipEl.dataset.status = approval.status;
  approvalDetailChipEl.textContent = APPROVAL_STATUS_LABEL[approval.status];

  const meta: HTMLElement[] = [];
  const line = document.createElement('div');
  const place = remote.nodeName
    ? `${remote.nodeName} · #${remote.roomName ?? room?.name ?? approval.roomId}`
    : `#${remote.roomName ?? room?.name ?? approval.roomId}`;
  line.textContent = `${approvalMode === 'remote' ? '远程 · ' : ''}${APPROVAL_KIND_LABEL[approval.kind]} · ${place} · 发起者 ${approvalRequesterLabel(approval)}`;
  meta.push(line);
  const timing = document.createElement('div');
  timing.className = 'approval-meta-line';
  timing.append(document.createTextNode(`创建 ${formatWhen(approval.createdAt)} · 截止 ${formatWhen(approval.expiresAt)} · `));
  if (approval.status === 'pending') {
    const clock = approvalClockNode(approval.expiresAt);
    timing.append(clock);
  } else {
    timing.append(document.createTextNode(`${APPROVAL_STATUS_LABEL[approval.status]} ${formatWhen(approval.updatedAt)}`));
  }
  meta.push(timing);
  if (approval.kind === 'inquiry-group') {
    const progress = document.createElement('div');
    progress.className = 'approval-meta-line';
    progress.dataset.groupSummary = 'true';
    progress.textContent = groupProgressLabel(approval);
    meta.push(progress);
  }
  approvalDetailMetaEl.replaceChildren(...meta);

  approvalDetailBodyEl.parentElement?.querySelectorAll('.approval-decision-block')
    .forEach((node) => node.remove());
  renderApprovalBody(approvalDetailBodyEl, approval.body);
  if (approval.decision) {
    const block = document.createElement('div');
    block.className = 'approval-decision-block';
    const decided = document.createElement('div');
    decided.className = 'approval-meta-line';
    decided.textContent = `决定：${approvalValueLabel(approval, approval.decision.value)} · ${formatWhen(approval.decision.at)} · 来源 ${approval.decision.source === 'hub' ? 'Hub' : '面板'}${approval.decision.by.kind === 'remote-admin' ? '（远程管理员）' : ''}`;
    block.append(decided);
    if (approval.decision.message) {
      const note = document.createElement('div');
      note.className = 'approval-decision-note';
      note.textContent = `备注：${approval.decision.message}`;
      block.append(note);
    }
    approvalDetailBodyEl.after(block);
  }

  const pending = approval.status === 'pending';
  const isGroup = approval.kind === 'inquiry-group';
  const controls: HTMLElement[] = [];
  if (isGroup && pending) {
    const form = renderGroupForm(approval);
    if (approvalSaving) {
      form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>('select, input, textarea, button')
        .forEach((node) => { node.disabled = true; });
    }
    controls.push(form);
    const submitRow = document.createElement('div');
    submitRow.className = 'approval-group-submit';
    const submit = document.createElement('button');
    submit.type = 'button';
    submit.className = 'primary';
    submit.dataset.groupSubmit = 'true';
    submit.disabled = approvalSaving;
    submit.textContent = approvalSaving ? '提交中…' : '提交整组回答';
    submit.addEventListener('click', () => { void submitGroupDecision(); });
    submitRow.append(submit);
    controls.push(submitRow);
  } else if (isGroup) {
    controls.push(renderGroupAnswers(approval));
  } else if (pending && !approvalSaving) {
    if (approval.kind === 'approval') {
      const approve = document.createElement('button');
      approve.type = 'button';
      approve.className = 'primary';
      approve.textContent = '批准';
      approve.addEventListener('click', () => { void submitApprovalDecision('approve'); });
      const deny = document.createElement('button');
      deny.type = 'button';
      deny.className = 'secondary';
      deny.textContent = '驳回';
      deny.addEventListener('click', () => { void submitApprovalDecision('deny'); });
      controls.push(approve, deny);
    } else {
      for (const option of approval.options) {
        const choice = document.createElement('button');
        choice.type = 'button';
        choice.className = 'secondary';
        choice.textContent = option.label;
        choice.title = `回答 ${option.value}`;
        choice.addEventListener('click', () => { void submitApprovalDecision(option.value); });
        controls.push(choice);
      }
      const answerRow = document.createElement('div');
      answerRow.className = 'approval-answer-row';
      const answer = document.createElement('input');
      answer.className = 'search';
      answer.placeholder = approval.options.length ? '或输入自定义回答' : '输入回答';
      answer.maxLength = 500;
      answer.setAttribute('aria-label', 'Answer');
      const answerBtn = document.createElement('button');
      answerBtn.type = 'button';
      answerBtn.className = 'primary';
      answerBtn.textContent = '回答';
      const submit = (): void => {
        const value = answer.value.trim();
        if (!value) {
          answer.focus();
          return;
        }
        void submitApprovalDecision(value);
      };
      answerBtn.addEventListener('click', submit);
      answer.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          submit();
        }
      });
      answerRow.append(answer, answerBtn);
      controls.push(answerRow);
    }
  } else if (!pending && approval.decision) {
    const result = document.createElement('div');
    result.className = 'approval-result';
    result.textContent = `结果：${approvalValueLabel(approval, approval.decision.value)}`;
    controls.push(result);
  }
  approvalDetailOptionsEl.replaceChildren(...controls);
  approvalNoteFieldEl.classList.toggle('hidden', !pending);
  approvalNoteEl.disabled = !pending || approvalSaving;
  approvalNoteEl.placeholder = approval.kind === 'inquiry-group'
    ? '补充说明（可选，随整组回答一起记录）'
    : approval.kind === 'inquiry'
      ? '写下选择理由或补充说明'
      : '写下批准条件、驳回理由或补充说明';

  const actions: HTMLElement[] = [];
  if (pending && approvalMode === 'local') {
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'link-btn danger';
    cancel.textContent = approvalCancelArmed ? '确认取消？' : '取消请求';
    cancel.disabled = approvalSaving;
    cancel.addEventListener('click', () => { void cancelApprovalRequest(); });
    actions.push(cancel);
  }
  approvalDetailActionsEl.replaceChildren(...actions);

  approvalDetailStatusEl.textContent = approvalSaving
    ? '提交中…'
    : pending
      ? isGroup
        ? approvalMode === 'remote'
          ? '整组经 Hub 命令一次送达节点；成功与超时都会显示命令回执，草稿会保留。'
          : '整组一次提交；任一处不合法都会整组退回，草稿会保留。'
        : approvalMode === 'remote'
          ? '决定会经 Hub 命令送达节点；成功与超时都会显示命令回执。'
          : '只有你能决定；请求者会收到一次唤醒。'
      : `${APPROVAL_STATUS_LABEL[approval.status]} · ${formatWhen(approval.updatedAt)}`;

  const events = approval.events.map((event) => {
    const row = document.createElement('div');
    row.className = 'approval-history-row';
    const time = document.createElement('span');
    time.className = 'approval-history-time';
    time.textContent = formatWhen(event.ts);
    const text = document.createElement('span');
    text.textContent = `${event.by} · ${event.kind}${event.text ? ` · ${event.text}` : ''}`;
    row.append(time, text);
    return row;
  });
  approvalDetailHistoryEl.replaceChildren(...events);
  startApprovalClock();
}

async function openApprovalDetail(
  roomId: string,
  approvalId: string,
  origin: 'inbox' | 'card',
  trigger?: HTMLElement,
  nodeId?: string,
): Promise<void> {
  if (!roomId || !approvalId) return;
  if (nodeId) {
    approvalMode = 'remote';
    approvalRemoteNode = nodeId;
  } else if (mode === 'remote' && !approvalRemoteNode) {
    approvalMode = 'remote';
    const known = remoteApprovals.find((entry) => entry.id === approvalId)
      ?? remoteInbox.find((entry) => entry.id === approvalId);
    approvalRemoteNode = known?.nodeId ?? remoteDetail?.room.nodeId ?? '';
  } else if (mode === 'local' && !nodeId) {
    approvalMode = 'local';
    approvalRemoteNode = '';
  }
  if (approvalsOverlayEl.classList.contains('hidden')) {
    approvalTrigger = trigger
      ?? (document.activeElement instanceof HTMLElement ? document.activeElement : approvalsOpenBtn);
    approvalsOverlayEl.classList.remove('hidden');
    void loadApprovalInbox().catch(() => undefined);
  } else if (trigger) {
    approvalTrigger = trigger;
  }
  approvalCancelArmed = false;
  approvalsInboxEl.classList.add('hidden');
  approvalDetailEl.classList.remove('hidden');
  approvalDetail = null;
  groupDraft = null;
  approvalSaving = false;
  approvalNoteEl.value = '';
  approvalDetailToken += 1;
  const token = approvalDetailToken;
  approvalDetailTitleEl.textContent = '加载中…';
  approvalDetailChipEl.textContent = '';
  approvalDetailChipEl.dataset.status = '';
  approvalDetailMetaEl.replaceChildren();
  approvalDetailBodyEl.replaceChildren();
  approvalDetailOptionsEl.replaceChildren();
  approvalDetailActionsEl.replaceChildren();
  approvalDetailHistoryEl.replaceChildren();
  approvalDetailStatusEl.textContent = '';
  approvalDetailTitleEl.focus();
  try {
    const answer = approvalMode === 'remote'
      ? await service<{ approval: Approval }>(
        'GET',
        `/hub/admin/rooms/${encodeURIComponent(approvalRemoteNode)}/${encodeURIComponent(roomId)}/approvals/${encodeURIComponent(approvalId)}`,
      )
      : await service<{ approval: Approval }>(
        'GET',
        `/rooms/${encodeURIComponent(roomId)}/approvals/${encodeURIComponent(approvalId)}`,
      );
    if (token !== approvalDetailToken) return;
    if (approvalMode === 'remote') {
      const known = [...remoteInbox, ...remoteApprovals].find((entry) => entry.id === approvalId)
        ?? remoteApprovals.find((entry) => entry.id === approvalId);
      approvalDetail = {
        ...answer.approval,
        ...(known?.nodeName ? { nodeName: known.nodeName } : {}),
        ...(known?.roomName ? { roomName: known.roomName } : {}),
      } as Approval;
    } else {
      approvalDetail = answer.approval;
    }
    renderApprovalDetail();
  } catch (error) {
    if (token !== approvalDetailToken) return;
    approvalDetailTitleEl.textContent = '无法加载审批';
    approvalDetailMetaEl.textContent = remoteErrorMessage(error);
    approvalDetailStatusEl.textContent = remoteErrorMessage(error);
  }
}

async function refreshApprovalDetail(): Promise<void> {
  const current = approvalDetail;
  if (!current || approvalSaving || approvalsOverlayEl.classList.contains('hidden')) return;
  const token = ++approvalDetailToken;
  try {
    const answer = approvalMode === 'remote'
      ? await service<{ approval: Approval }>(
        'GET',
        `/hub/admin/rooms/${encodeURIComponent(approvalRemoteNode)}/${encodeURIComponent(current.roomId)}/approvals/${encodeURIComponent(current.id)}`,
      )
      : await service<{ approval: Approval }>(
        'GET',
        `/rooms/${encodeURIComponent(current.roomId)}/approvals/${encodeURIComponent(current.id)}`,
      );
    if (token !== approvalDetailToken) return;
    if (approvalMode === 'remote') {
      const known = [...remoteInbox, ...remoteApprovals].find((entry) => entry.id === current.id);
      approvalDetail = {
        ...answer.approval,
        ...(known?.nodeName ? { nodeName: known.nodeName } : {}),
        ...(known?.roomName ? { roomName: known.roomName } : {}),
      } as Approval;
    } else {
      approvalDetail = answer.approval;
    }
    renderApprovalDetail();
  } catch {
    // A transient read failure leaves the last known state on screen.
  }
}

async function afterApprovalChange(roomId: string, approvalId: string): Promise<void> {
  if (approvalMode === 'remote') {
    if (!approvalsOverlayEl.classList.contains('hidden')) {
      await loadApprovalInbox().catch(() => undefined);
      if (approvalDetail?.id === approvalId) await refreshApprovalDetail();
    }
    if (remoteKey) {
      await loadRemoteRoomApprovals().catch(() => undefined);
      await loadRemoteRoom().catch(() => undefined);
    }
    updateRemoteBadge();
    return;
  }
  try {
    await loadRoomApprovals(roomId, true);
    await refreshState();
  } catch (error) {
    toastError(error);
    return;
  }
  if (selectedId === roomId) {
    await refreshMessages().catch((error) => toastError(error));
    await loadRoomApprovals(roomId, true).catch(() => undefined);
  }
  if (!approvalsOverlayEl.classList.contains('hidden')) {
    await loadApprovalInbox().catch(() => undefined);
    if (approvalDetail?.id === approvalId && !approvalsOverlayEl.classList.contains('hidden')) {
      await refreshApprovalDetail();
    }
  }
}

async function submitApprovalDecision(value: string): Promise<void> {
  const approval = approvalDetail;
  if (!approval || approval.status !== 'pending' || approvalSaving) return;
  const message = approvalNoteEl.value.trim();
  if (approvalMode === 'remote') {
    await submitRemoteApprovalDecision(approval, value, message);
    return;
  }
  approvalSaving = true;
  approvalDetailStatusEl.textContent = '提交中…';
  approvalDetailOptionsEl.querySelectorAll('button').forEach((button) => { button.disabled = true; });
  approvalDetailOptionsEl.querySelectorAll('input').forEach((input) => { input.disabled = true; });
  approvalDetailActionsEl.querySelectorAll('button').forEach((button) => { button.disabled = true; });
  approvalNoteEl.disabled = true;
  try {
    const answer = await service<{ approval: Approval; duplicate: boolean }>(
      'POST',
      `/rooms/${encodeURIComponent(approval.roomId)}/approvals/${encodeURIComponent(approval.id)}/decide`,
      {
        value,
        ...(message ? { message } : {}),
        decisionId: newApprovalDecisionId(),
        expectedVersion: approval.version,
      },
    );
    approvalSaving = false;
    approvalDetail = answer.approval;
    approvalNoteEl.value = '';
    await afterApprovalChange(approval.roomId, approval.id);
    if (approvalDetail?.id === approval.id) renderApprovalDetail();
  } catch (error) {
    approvalSaving = false;
    showBanner(errorMessage(error), 'warning');
    approvalDetailStatusEl.textContent = errorMessage(error);
    await refreshApprovalDetail();
  }
}

function setApprovalControlsBusy(busy: boolean): void {
  approvalDetailOptionsEl
    .querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('button, input, select, textarea')
    .forEach((node) => { node.disabled = busy; });
  approvalDetailActionsEl.querySelectorAll<HTMLButtonElement>('button').forEach((button) => { button.disabled = busy; });
  approvalNoteEl.disabled = busy || approvalDetail?.status !== 'pending';
}

function collectGroupAnswers(approval: Approval, draft: GroupDraft): { answers: InquiryAnswer[]; errors: Record<string, string> } {
  const questions = approval.questions ?? [];
  const errors: Record<string, string> = {};
  const answers: InquiryAnswer[] = [];
  for (const question of questions) {
    const answer = draft.answers[question.id];
    if (!answer) {
      // An optional question may be left blank; the server normalizes an
      // omitted optional answer to state "skipped".
      if (question.required) errors[question.id] = '必答题，请作答。';
      continue;
    }
    if (answer.state === 'na') {
      if (!question.allowNA) errors[question.id] = '此题不允许 N/A。';
      else answers.push({ questionId: question.id, state: 'na' });
      continue;
    }
    if (answer.state === 'skipped') {
      if (question.required) errors[question.id] = '必答题不能跳过。';
      else answers.push({ questionId: question.id, state: 'skipped' });
      continue;
    }
    if (question.kind === 'boolean') {
      if (typeof answer.value !== 'boolean') errors[question.id] = '请选择“是”或“否”。';
      else answers.push({ questionId: question.id, state: 'value', value: answer.value });
      continue;
    }
    if (question.kind === 'choice') {
      if (typeof answer.value !== 'string' || !question.options.some((option) => option.value === answer.value)) {
        errors[question.id] = '请选择一个选项。';
      } else {
        answers.push({ questionId: question.id, state: 'value', value: answer.value });
      }
      continue;
    }
    const text = typeof answer.value === 'string' ? answer.value.trim() : '';
    if (!text) {
      if (question.required) errors[question.id] = '请输入回答。';
      // An optional text left blank is omitted and normalized to "skipped".
    } else if (text.length > 500) errors[question.id] = `回答最多 500 字（当前 ${text.length} 字）。`;
    else answers.push({ questionId: question.id, state: 'value', value: text });
  }
  return { answers, errors };
}

function applyGroupServerErrors(error: unknown): void {
  const draft = groupDraft;
  if (!draft) return;
  const detail = error as { questionId?: unknown; errors?: unknown; message?: unknown };
  const strip = (message: string): string => message.replace(/^Question\s+"[^"]*":\s*/i, '');
  if (Array.isArray(detail.errors)) {
    for (const entry of detail.errors) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.questionId !== 'string' || !record.questionId) continue;
      if (typeof record.message === 'string' && record.message) {
        draft.errors[record.questionId] = strip(record.message);
      }
    }
  }
  if (typeof detail.questionId === 'string' && detail.questionId && !draft.errors[detail.questionId]) {
    draft.errors[detail.questionId] = strip(typeof detail.message === 'string' ? detail.message : errorMessage(error));
  }
}

async function submitGroupDecision(): Promise<void> {
  const approval = approvalDetail;
  if (!approval || approval.kind !== 'inquiry-group' || approval.status !== 'pending' || approvalSaving) return;
  const questions = approval.questions ?? [];
  const draft = ensureGroupDraft(approval);
  const { answers, errors } = collectGroupAnswers(approval, draft);
  draft.errors = errors;
  if (Object.keys(errors).length) {
    renderApprovalDetail();
    const first = questions.find((question) => errors[question.id]);
    if (first) {
      const field = approvalDetailOptionsEl.querySelector<HTMLElement>(`[data-question-id="${first.id}"]`);
      field?.querySelector<HTMLElement>('select, textarea, input')?.focus();
    }
    approvalDetailStatusEl.textContent = `有 ${Object.keys(errors).length} 题需要修正；整组尚未提交。`;
    return;
  }
  const message = approvalNoteEl.value.trim();
  const payloadKey = JSON.stringify({ version: approval.version, answers, message });
  if (!draft.lastDecision || draft.lastDecision.version !== approval.version || draft.lastDecision.payloadKey !== payloadKey) {
    draft.lastDecision = { decisionId: newApprovalDecisionId(), version: approval.version, payloadKey };
  }
  const decisionId = draft.lastDecision.decisionId;
  if (approvalMode === 'remote' && !approvalRemoteNode) {
    approvalDetailStatusEl.textContent = '缺少节点信息，无法提交远程决定。';
    return;
  }
  approvalSaving = true;
  approvalDetailStatusEl.textContent = '提交中…';
  setApprovalControlsBusy(true);
  let finalStatus = '';
  try {
    if (approvalMode === 'remote') {
      const answer = await service<{ command: RemoteCommand; approval: Approval }>(
        'POST',
        `/hub/admin/rooms/${encodeURIComponent(approvalRemoteNode)}/${encodeURIComponent(approval.roomId)}/approvals/${encodeURIComponent(approval.id)}/decide`,
        {
          answers,
          ...(message ? { message } : {}),
          decisionId,
          expectedVersion: approval.version,
        },
      );
      approvalDetailStatusEl.textContent = `命令 ${answer.command.id} 已提交，等待节点回执…`;
      const command = await watchRemoteCommand(answer.command, '质询组回答');
      if (command.status === 'succeeded') {
        approvalDetailStatusEl.textContent = '节点已记录整组回答；正在刷新 Hub 副本…';
        await sleepPanel(500);
        await afterApprovalChange(approval.roomId, approval.id);
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const mirrored = remoteApprovals.find((entry) => entry.id === approval.id);
          if (mirrored && mirrored.status !== 'pending') break;
          await sleepPanel(800);
          await afterApprovalChange(approval.roomId, approval.id);
        }
        if (approvalDetail?.id === approval.id && approvalDetail.status !== 'pending') groupDraft = null;
        if (approvalDetail?.id === approval.id && approvalDetail.status === 'pending') {
          finalStatus = '节点已执行，Hub 副本仍待同步；稍后刷新。';
        }
      } else {
        finalStatus = `未送达（${commandStatusLabel(command.status)}）${command.error ? `：${safePanelText(command.error)}` : ''}；草稿已保留。`;
      }
    } else {
      const answer = await service<{ approval: Approval; duplicate: boolean }>(
        'POST',
        `/rooms/${encodeURIComponent(approval.roomId)}/approvals/${encodeURIComponent(approval.id)}/decide`,
        {
          answers,
          ...(message ? { message } : {}),
          decisionId,
          expectedVersion: approval.version,
        },
      );
      approvalSaving = false;
      groupDraft = null;
      approvalDetail = answer.approval;
      approvalNoteEl.value = '';
      await afterApprovalChange(approval.roomId, approval.id);
      if (approvalDetail?.id === approval.id) renderApprovalDetail();
      return;
    }
  } catch (error) {
    applyGroupServerErrors(error);
    finalStatus = `${remoteErrorMessage(error)}（草稿已保留）`;
    showBanner(remoteErrorMessage(error), 'warning');
  } finally {
    approvalSaving = false;
    if (approvalDetail?.id === approval.id) {
      renderApprovalDetail();
      if (finalStatus) approvalDetailStatusEl.textContent = finalStatus;
      await refreshApprovalDetail().catch(() => undefined);
      if (finalStatus && approvalDetail?.id === approval.id) approvalDetailStatusEl.textContent = finalStatus;
    }
  }
}

let approvalCancelArmed = false;

async function cancelApprovalRequest(): Promise<void> {
  const approval = approvalDetail;
  if (!approval || approval.status !== 'pending' || approvalSaving) return;
  if (!approvalCancelArmed) {
    approvalCancelArmed = true;
    renderApprovalDetail();
    return;
  }
  approvalCancelArmed = false;
  const reason = approvalNoteEl.value.trim();
  approvalSaving = true;
  approvalDetailStatusEl.textContent = '提交中…';
  try {
    const answer = await service<{ approval: Approval; duplicate: boolean }>(
      'POST',
      `/rooms/${encodeURIComponent(approval.roomId)}/approvals/${encodeURIComponent(approval.id)}/cancel`,
      { ...(reason ? { reason } : {}) },
    );
    approvalSaving = false;
    approvalDetail = answer.approval;
    approvalNoteEl.value = '';
    await afterApprovalChange(approval.roomId, approval.id);
    if (approvalDetail?.id === approval.id) renderApprovalDetail();
  } catch (error) {
    approvalSaving = false;
    showBanner(errorMessage(error), 'warning');
    await refreshApprovalDetail();
  }
}

function openRoom(roomId: string): void {
  if (statusDetail) closeStatusDetail({ restoreFocus: false });
  localMentionUi?.close();
  rememberSelected(roomId);
  const room = state?.rooms.find((entry) => entry.id === roomId);
  if (room) ensureRoomDetail(room, true);
  renderRoomSelect();
  renderHeader();
  forYouOnly = false;
  forYouEl.checked = false;
  mentionMessages = [];
  mentionLoadedFor = null;
  resetDocsForRoom();
  docIndex = [];
  docIndexFor = null;
  docIndexLoading = null;
  tickets = [];
  ticketsLoadedFor = null;
  ticketsLoading = false;
  ticketsUpdatedAt = 0;
  ticketsLoadError = '';
  ticketAssigneeFilter = '';
  ticketDueFilter = 'any';
  ticketDueFilterEl.value = 'any';
  closeDoc();
  closeEditor();
  closeTicket();
  closeTicketEditor();
  closeHubOverlay();
  renderDocList();
  renderTicketList();
  if (view === 'docs') void loadDocs().catch((error) => toastError(error));
  if (view === 'tickets') void loadTickets().catch((error) => toastError(error));
  void loadMessages(roomId).catch((error) => toastError(error));
}

function mentionLimitFor(target: HTMLTextAreaElement): number | undefined {
  return target.maxLength > 0 ? target.maxLength : undefined;
}

// Shared mention insertion (#25/#44). Without a trigger this keeps the
// original strip/message-chip insertion at the caret or selection; with a
// trigger it replaces the active @query range (autocomplete confirmation).
function insertMention(handle: string, target: HTMLTextAreaElement = inputEl, trigger: MentionTrigger | null = null): boolean {
  const start = target.selectionStart ?? target.value.length;
  const end = target.selectionEnd ?? start;
  const limit = mentionLimitFor(target);
  const result = trigger
    ? applyMentionTrigger(target.value, trigger, handle, { maxLength: limit })
    : insertMentionText(target.value, start, end, handle, { maxLength: limit });
  if (!result.inserted) {
    target.focus();
    return false;
  }
  target.value = result.value;
  target.focus();
  target.setSelectionRange(result.caret, result.caret);
  if (target === inputEl) autosize();
  return true;
}

function localMentionCandidates(room: Room | null): MentionCandidate[] {
  if (!room) return [];
  const inputs = room.members.map((member) => {
    const session = sessions.get(member.sessionId);
    const activity = session ? (ACTIVITY_LABEL[session.activity] ?? session.activity) : '';
    return {
      handle: member.handle,
      title: safePanelText(session?.title?.trim() || ''),
      role: memberRoleLabel(memberRole(room, member)),
      detail: [activity, session ? safePanelText(session.projectName) : ''].filter(Boolean).join(' · '),
    };
  });
  return buildMentionCandidates(inputs, {
    includeHuman: true,
    humanTitle: '你自己（人类）',
    humanRole: '人类',
  });
}

function remoteMentionCandidates(room: RemoteRoom | null): MentionCandidate[] {
  if (!room) return [];
  const runtimeLabel: Record<string, string> = {
    idle: '空闲',
    busy: '工作中',
    waiting: '等待中',
    unknown: '状态未知',
  };
  const leadHandle = String(room.leadHandle ?? room.owner ?? '').toLowerCase();
  const inputs = room.members.map((member) => {
    const runtime = runtimeLabel[member.runtime] ?? member.runtime ?? '';
    return {
      handle: member.handle,
      title: runtime ? `远程成员 · 状态：${runtime}` : '远程成员',
      role: leadHandle && member.handle.toLowerCase() === leadHandle ? '负责人' : '成员',
      detail: '当前远程房间成员',
    };
  });
  return buildMentionCandidates(inputs, {
    includeHuman: true,
    humanTitle: '你自己（人类，远程）',
    humanRole: '人类',
  });
}

type MentionAutocompleteUi = {
  close: () => void;
  refresh: () => void;
  isOpen: () => boolean;
  handleKeydown: (event: KeyboardEvent) => boolean;
};

type MentionAutocompleteOptions = {
  key: string;
  textarea: HTMLTextAreaElement;
  getCandidates: () => MentionCandidate[];
  onConfirm: (candidate: MentionCandidate, trigger: MentionTrigger) => boolean;
};

function setupMentionAutocomplete(options: MentionAutocompleteOptions): MentionAutocompleteUi {
  const { key, textarea, getCandidates, onConfirm } = options;

  const popup = document.createElement('div');
  popup.id = `mention-popup-${key}`;
  popup.className = 'mention-popup hidden';
  popup.dataset.for = key;
  const head = document.createElement('div');
  head.className = 'mention-popup-head';
  const title = document.createElement('span');
  title.className = 'mention-popup-title';
  title.textContent = '提及成员';
  const countEl = document.createElement('span');
  countEl.id = `mention-count-${key}`;
  countEl.className = 'mention-popup-count';
  countEl.setAttribute('aria-live', 'polite');
  head.append(title, countEl);
  const listbox = document.createElement('div');
  listbox.id = `mention-listbox-${key}`;
  listbox.className = 'mention-listbox';
  listbox.setAttribute('role', 'listbox');
  listbox.setAttribute('aria-label', '成员候选');
  listbox.tabIndex = -1;
  const emptyEl = document.createElement('div');
  emptyEl.id = `mention-empty-${key}`;
  emptyEl.className = 'mention-popup-empty hidden';
  emptyEl.setAttribute('role', 'status');
  emptyEl.textContent = '没有匹配的成员';
  const hint = document.createElement('div');
  hint.className = 'mention-popup-hint';
  hint.textContent = '↑↓ 选择 · Enter/Tab 插入 · Esc 关闭';
  popup.append(head, listbox, emptyEl, hint);
  document.body.append(popup);

  textarea.setAttribute('role', 'combobox');
  textarea.setAttribute('aria-haspopup', 'listbox');
  textarea.setAttribute('aria-autocomplete', 'list');
  textarea.setAttribute('aria-expanded', 'false');
  textarea.setAttribute('aria-controls', listbox.id);
  if (!textarea.getAttribute('aria-label')) {
    textarea.setAttribute('aria-label', key === 'local' ? '消息输入框，输入 @ 提及成员' : '远程消息输入框，输入 @ 提及成员');
  }

  let open = false;
  let trigger: MentionTrigger | null = null;
  let candidates: MentionCandidate[] = [];
  let activeIndex = -1;
  let composing = false;
  let optionEls: HTMLElement[] = [];

  function updateActiveUi(scroll = false): void {
    if (!open) return;
    for (let index = 0; index < optionEls.length; index += 1) {
      optionEls[index].setAttribute('aria-selected', index === activeIndex ? 'true' : 'false');
    }
    const current = candidates[activeIndex];
    if (!current) {
      textarea.removeAttribute('aria-activedescendant');
      countEl.textContent = candidates.length ? `${candidates.length} 个候选` : '无匹配成员';
      return;
    }
    const activeEl = optionEls[activeIndex];
    if (activeEl) textarea.setAttribute('aria-activedescendant', activeEl.id);
    else textarea.removeAttribute('aria-activedescendant');
    countEl.textContent = `${candidates.length} 个候选 · 当前 @${current.handle}（${current.role}）`;
    if (scroll && activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  function setActive(index: number, scroll = true): void {
    if (!candidates.length) return;
    const next = Math.max(0, Math.min(candidates.length - 1, index));
    if (next === activeIndex && !scroll) return;
    activeIndex = next;
    updateActiveUi(scroll);
  }

  function positionPopup(): void {
    if (!open) return;
    popup.style.visibility = 'hidden';
    popup.style.maxHeight = '';
    popup.style.left = '0px';
    popup.style.top = '0px';
    const anchor = textarea.getBoundingClientRect();
    const anchorWidth = Math.max(0, anchor.right - anchor.left);
    const width = Math.max(120, Math.min(360, Math.max(240, anchorWidth), Math.max(120, window.innerWidth - 16)));
    popup.style.width = `${Math.round(width)}px`;
    const measured = popup.getBoundingClientRect();
    const placement = computeMentionPopupPlacement({
      anchor: { left: anchor.left, top: anchor.top, right: anchor.right, bottom: anchor.bottom },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      popup: { height: measured.height },
    });
    popup.style.left = `${Math.round(placement.left)}px`;
    popup.style.top = `${Math.round(placement.top)}px`;
    popup.style.width = `${Math.round(placement.width)}px`;
    popup.style.maxHeight = `${Math.round(placement.maxHeight)}px`;
    popup.dataset.placement = placement.placement;
    popup.style.visibility = 'visible';
  }

  function render(): void {
    optionEls = [];
    listbox.replaceChildren();
    if (!candidates.length) {
      listbox.classList.add('hidden');
      emptyEl.classList.remove('hidden');
      emptyEl.textContent = '没有匹配的成员';
      listbox.setAttribute('aria-label', '成员候选，无匹配');
      textarea.setAttribute('aria-expanded', 'true');
      textarea.setAttribute('aria-describedby', emptyEl.id);
      popup.classList.remove('hidden');
      updateActiveUi();
      positionPopup();
      return;
    }
    listbox.classList.remove('hidden');
    emptyEl.classList.add('hidden');
    textarea.removeAttribute('aria-describedby');
    candidates.forEach((candidate, index) => {
      const option = document.createElement('div');
      option.className = 'mention-option';
      option.id = `${listbox.id}-option-${index}`;
      option.setAttribute('role', 'option');
      option.dataset.index = String(index);
      option.dataset.handle = candidate.handle;
      option.dataset.kind = candidate.kind;
      option.setAttribute('aria-label', mentionCandidateAriaLabel(candidate));
      option.setAttribute('aria-selected', index === activeIndex ? 'true' : 'false');
      const top = document.createElement('span');
      top.className = 'mention-option-top';
      const handleEl = document.createElement('span');
      handleEl.className = 'mention-option-handle';
      handleEl.textContent = `@${candidate.handle}`;
      const roleEl = document.createElement('span');
      roleEl.className = 'mention-option-role';
      roleEl.textContent = candidate.role;
      top.append(handleEl, roleEl);
      if (candidate.kind === 'human') {
        const humanEl = document.createElement('span');
        humanEl.className = 'mention-option-human';
        humanEl.textContent = '你';
        top.append(humanEl);
      }
      const titleEl = document.createElement('span');
      titleEl.className = 'mention-option-title';
      titleEl.textContent = candidate.title || candidate.detail || (candidate.kind === 'human' ? '你自己（人类）' : '房间成员');
      option.append(top, titleEl);
      option.addEventListener('pointerdown', (event) => {
        if (event.pointerType !== 'touch') event.preventDefault();
      });
      option.addEventListener('pointermove', () => {
        if (activeIndex !== index) setActive(index, false);
      });
      option.addEventListener('click', (event) => {
        event.preventDefault();
        choose(index);
      });
      optionEls.push(option);
      listbox.append(option);
    });
    listbox.setAttribute('aria-label', `成员候选，共 ${candidates.length} 个`);
    textarea.setAttribute('aria-expanded', 'true');
    popup.classList.remove('hidden');
    updateActiveUi();
    positionPopup();
  }

  function close(): void {
    open = false;
    trigger = null;
    candidates = [];
    activeIndex = -1;
    optionEls = [];
    popup.classList.add('hidden');
    popup.style.visibility = '';
    listbox.replaceChildren();
    listbox.classList.remove('hidden');
    emptyEl.classList.add('hidden');
    countEl.textContent = '';
    textarea.setAttribute('aria-expanded', 'false');
    textarea.removeAttribute('aria-activedescendant');
    textarea.removeAttribute('aria-describedby');
  }

  function refresh(): void {
    if (composing) return;
    if (textarea.disabled) {
      close();
      return;
    }
    const value = textarea.value;
    const selectionStart = textarea.selectionStart ?? value.length;
    const selectionEnd = textarea.selectionEnd ?? selectionStart;
    const nextTrigger = findMentionTrigger(value, selectionStart, selectionEnd);
    if (!nextTrigger) {
      close();
      return;
    }
    const filtered = filterMentionCandidates(getCandidates(), nextTrigger.query);
    const triggerChanged = !open
      || !trigger
      || trigger.start !== nextTrigger.start
      || trigger.end !== nextTrigger.end
      || trigger.query !== nextTrigger.query;
    open = true;
    trigger = nextTrigger;
    candidates = filtered;
    if (triggerChanged) activeIndex = candidates.length ? 0 : -1;
    else if (activeIndex >= candidates.length) activeIndex = candidates.length ? 0 : -1;
    if (candidates.length && activeIndex < 0) activeIndex = 0;
    render();
  }

  function choose(index: number): void {
    if (!open) return;
    const candidate = candidates[index];
    if (!candidate) return;
    const value = textarea.value;
    const selectionStart = textarea.selectionStart ?? value.length;
    const selectionEnd = textarea.selectionEnd ?? selectionStart;
    let currentTrigger = findMentionTrigger(value, selectionStart, selectionEnd);
    if (!currentTrigger && trigger && trigger.end <= value.length && value.slice(trigger.start, trigger.end) === `@${trigger.query}`) {
      currentTrigger = trigger;
    }
    if (!currentTrigger) {
      close();
      textarea.focus();
      return;
    }
    const inserted = onConfirm(candidate, currentTrigger);
    close();
    if (inserted) textarea.focus();
  }

  function handleKeydown(event: KeyboardEvent): boolean {
    const action = decideMentionKey({
      key: event.key,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      isComposing: event.isComposing,
      keyCode: event.keyCode,
      composing,
    }, { open, itemCount: candidates.length });
    if (action === 'ignore') return true;
    if (action === 'next' || action === 'prev') {
      event.preventDefault();
      const next = moveMentionActiveIndex(activeIndex, candidates.length, action === 'next' ? 1 : -1);
      setActive(next, true);
      return true;
    }
    if (action === 'confirm') {
      event.preventDefault();
      choose(activeIndex >= 0 ? activeIndex : 0);
      return true;
    }
    if (action === 'dismiss') {
      if (event.key === 'Escape') event.preventDefault();
      close();
      return true;
    }
    return false;
  }

  const onInput = (event: Event): void => {
    if (composing || (event as InputEvent).isComposing) return;
    refresh();
  };
  const onKeyUp = (event: KeyboardEvent): void => {
    if (composing || event.isComposing) return;
    if (open && (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End')) {
      refresh();
    }
  };
  const onClick = (): void => {
    if (open) refresh();
  };
  const onSelect = (): void => {
    if (open) refresh();
  };
  const onCompositionStart = (): void => {
    composing = true;
    close();
  };
  const onCompositionEnd = (): void => {
    composing = false;
    refresh();
  };
  const onDocumentPointerDown = (event: PointerEvent): void => {
    if (!open) return;
    const target = event.target as Node | null;
    if (target && (popup.contains(target) || target === textarea)) return;
    close();
  };
  const onFocusOut = (): void => {
    if (!open) return;
    // Let a touch tap on an option dispatch its click before closing; mouse and
    // pen option presses already keep focus on the textarea.
    window.setTimeout(() => {
      if (!open) return;
      const active = document.activeElement;
      if (active !== textarea && !(active && popup.contains(active))) close();
    }, 180);
  };
  const onResize = (): void => {
    if (open) positionPopup();
  };

  textarea.addEventListener('input', onInput);
  textarea.addEventListener('keyup', onKeyUp);
  textarea.addEventListener('click', onClick);
  textarea.addEventListener('select', onSelect);
  textarea.addEventListener('compositionstart', onCompositionStart);
  textarea.addEventListener('compositionend', onCompositionEnd);
  textarea.addEventListener('focusout', onFocusOut);
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  window.addEventListener('resize', onResize);

  return {
    close,
    refresh,
    isOpen: () => open,
    handleKeydown,
  };
}

function autosize(): void {
  inputEl.style.height = 'auto';
  inputEl.style.height = `${Math.min(160, Math.max(56, inputEl.scrollHeight))}px`;
}

async function send(): Promise<void> {
  localMentionUi?.close();
  const text = inputEl.value.trim();
  if ((!text && !pendingAttachments.length) || !selectedId || sending) return;
  if (pendingAttachments.some((pending) => pending.state === 'uploading')) {
    // §6 row 8's sibling: nothing can be sent until each chip converges.
    setAttachStatus(UPLOAD_BUSY_TEXT);
    return;
  }
  // A failed chip blocks the send: the message would silently lose an image.
  const failed = pendingAttachments.find((pending) => pending.state !== 'ready');
  if (failed) {
    // Pressing send is an explicit user action, so re-announcing the failure is
    // wanted: 'failure' keeps it pending (and a repeated string is re-announced).
    setAttachStatus(failed.failure ? failed.failure.message : UPLOAD_BUSY_TEXT, failed.failure ? 'failure' : 'progress');
    return;
  }
  sending = true;
  sendBtn.disabled = true;
  const ids = pendingAttachments.map((pending) => pending.uploaded?.id ?? '');
  try {
    const answer = await service<{ message: RoomMessage }>(
      'POST',
      `/rooms/${encodeURIComponent(selectedId)}/post`,
      {
        text,
        ...(ids.length ? { attachments: ids } : {}),
        // Retrying the same content reuses the id so the service replays the
        // original message instead of posting a duplicate.
        clientPostId: (lastPostId = nextClientPostId(
          lastPostId,
          composerSendSignature(text, ids),
          () => `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
        )).id,
      },
    );
    inputEl.value = '';
    autosize();
    clearPendingAttachments();
    if (!messages.some((message) => message.id === answer.message.id)) {
      messages.push(answer.message);
      lastId = answer.message.id;
      renderMessages(true);
    }
    await refreshState();
    markSeen(selectedId);
    // The content changed, so the next send needs a fresh idempotency key.
    lastPostId = null;
  } catch (error) {
    toastError(error);
  } finally {
    sending = false;
    sendBtn.disabled = false;
    inputEl.focus();
  }
}

async function createRoom(): Promise<void> {
  const name = newRoomName.value.trim();
  if (!name) {
    newRoomName.focus();
    return;
  }
  createRoomBtn.disabled = true;
  try {
    const answer = await service<{ room: Room }>('POST', '/rooms', { name });
    newRoomName.value = '';
    newRoomForm.classList.add('hidden');
    rememberSelected(answer.room.id);
    selectedId = answer.room.id;
    await refreshState();
    inputEl.focus();
  } catch (error) {
    toastError(error);
  } finally {
    createRoomBtn.disabled = false;
  }
}

function setAddOpen(open: boolean): void {
  if (open) {
    const room = selectedRoom();
    if (!room || !humanLeads(room)) return;
  }
  overlayEl.classList.toggle('hidden', !open);
  if (open) {
    agentSearchEl.value = '';
    agentListEl.replaceChildren();
    const loading = document.createElement('div');
    loading.className = 'agent-empty';
    loading.textContent = 'Loading sessions…';
    agentListEl.append(loading);
    void loadSessions(true)
      .then(() => renderAgentList())
      .catch((error) => {
        agentListEl.replaceChildren();
        const row = document.createElement('div');
        row.className = 'agent-empty';
        row.textContent = errorMessage(error);
        agentListEl.append(row);
      });
    agentSearchEl.focus();
  }
}

function subscribeProjectSessions(projectId: string): void {
  if (subscribedProjects.has(projectId)) return;
  subscribedProjects.add(projectId);
  void host.onSessions(projectId, (snapshot) => {
    if (!snapshot || snapshot.kind !== 'sessions') return;
    if (snapshot.state === 'loading') return;
    const projectName = projectNames.get(snapshot.projectId) ?? '';
    const rows: SessionRow[] = [];
    for (const raw of snapshot.sessions ?? []) {
      // doneSuggested is not part of the 2.9.1 session schema yet; read it
      // defensively so the display rule is ready when the host starts sending
      // it, without ever inventing it client-side.
      const session = raw as GuestSessionRecord & { doneSuggested?: unknown };
      if (session.archivedAt) continue;
      rows.push({ ...session, projectName, doneSuggested: session.doneSuggested === true });
    }
    const others = hostSessions.filter((session) => session.projectId !== snapshot.projectId);
    hostSessions = [...others, ...rows].sort((a, b) => b.updatedAt - a.updatedAt);
    applyLeadSessions();
    sessionsLoadedAt = Date.now();
    sessionsState = 'ready';
    renderMembers();
    if (!overlayEl.classList.contains('hidden')) renderAgentList();
  }).catch(() => {
    subscribedProjects.delete(projectId);
  });
}

async function loadSessions(force = false): Promise<void> {
  if (!force && Date.now() - sessionsLoadedAt < 20_000 && sessions.size) return;
  if (loadingSessions) return loadingSessions;
  loadingSessions = (async () => {
    try {
      const projects = await host.listProjects();
      const rows: SessionRow[] = [];
      await Promise.all(projects.projects.map(async (project) => {
        projectNames.set(project.id, project.name);
        subscribeProjectSessions(project.id);
        try {
          const snapshot = await host.listSessions(project.id);
          for (const raw of snapshot.sessions) {
            const session = raw as GuestSessionRecord & { doneSuggested?: unknown };
            if (session.archivedAt) continue;
            rows.push({ ...session, projectName: project.name, doneSuggested: session.doneSuggested === true });
          }
        } catch {
          // A project that cannot be read now still leaves the others usable.
        }
      }));
      rows.sort((a, b) => b.updatedAt - a.updatedAt);
      hostSessions = rows;
      applyLeadSessions();
      sessionsLoadedAt = Date.now();
      sessionsState = 'ready';
    } catch (error) {
      sessionsState = sessions.size ? 'ready' : 'error';
      refreshStatusUi();
      throw error;
    }
    renderMembers();
    renderHeader();
    if (messages.length) renderMessages(false);
  })();
  try {
    await loadingSessions;
  } finally {
    loadingSessions = null;
  }
}

function sectionLabel(text: string): HTMLElement {
  const label = document.createElement('div');
  label.className = 'section-label';
  label.textContent = text;
  return label;
}

function renderAgentList(): void {
  const room = selectedRoom();
  if (!room) return;
  const leadIds = new Set(state?.leads ?? []);
  const onlyLeads = leadIds.size > 0;
  const children: HTMLElement[] = [];

  if (onlyLeads) {
    const note = document.createElement('div');
    note.className = 'overlay-note';
    note.textContent = 'Only sessions marked as a lead (负责人) in OpenChamber can join.';
    children.push(note);
  }

  if (room.members.length) {
    children.push(sectionLabel('In this room'));
    for (const member of room.members) {
      const session = sessions.get(member.sessionId);
      const row = document.createElement('div');
      row.className = 'agent-row member-row';
      const grow = document.createElement('div');
      grow.className = 'grow';
      const title = document.createElement('div');
      title.className = 'title';
      const fallbackTitle = leadTitleForId(state?.leadEntries, member.sessionId);
      title.textContent = safePanelText(session?.title?.trim() || fallbackTitle || handleTag(member.handle));
      const sub = document.createElement('div');
      sub.className = 'sub';
      const parts = [handleTag(member.handle)];
      if (session) parts.push(ACTIVITY_LABEL[session.activity] ?? session.activity);
      else if (fallbackTitle) parts.push('unknown');
      else parts.push('Session unavailable');
      sub.textContent = parts.join(' · ');
      grow.append(title, sub);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'link-btn danger';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => { void removeAgent(member); });
      row.append(grow, remove);
      children.push(row);
    }
    children.push(sectionLabel(onlyLeads ? 'Add another lead' : 'Add another'));
  }

  const query = agentSearchEl.value.trim().toLowerCase();
  const memberIds = new Set(room.members.map((member) => member.sessionId));
  const rows = allSessions.filter((session) => {
    if (memberIds.has(session.id)) return false;
    if (onlyLeads ? !leadIds.has(session.id) : Boolean(session.parentId)) return false;
    return leadSessionMatchesQuery(session, query);
  });
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'agent-empty';
    empty.textContent = query
      ? 'No matching sessions.'
      : onlyLeads
        ? 'No other lead sessions. Mark a session as a lead (负责人) in OpenChamber, then reopen this picker.'
        : 'Every known top-level session is already in this room.';
    children.push(empty);
  } else {
    children.push(...rows.slice(0, 120).map((session) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'agent-row';
      button.disabled = adding.has(session.id);
      const grow = document.createElement('div');
      grow.className = 'grow';
      const title = document.createElement('div');
      title.className = 'title';
      title.textContent = safePanelText(session.title || `Session ${autoHandle(session)}`);
      const sub = document.createElement('div');
      sub.className = 'sub';
      const parts = [safePanelText(session.projectName), handleTag(autoHandle(session))];
      if (session.parentId) parts.push('subagent');
      parts.push(ACTIVITY_LABEL[session.activity] ?? session.activity);
      sub.textContent = parts.join(' · ');
      grow.append(title, sub);
      const add = document.createElement('span');
      add.className = 'link-btn';
      add.textContent = adding.has(session.id) ? 'Adding…' : 'Add';
      button.append(grow, add);
      button.addEventListener('click', () => { void addAgent(session); });
      return button;
    }));
  }
  agentListEl.replaceChildren(...children);
}

async function removeAgent(member: Member): Promise<void> {
  const room = selectedRoom();
  if (!room) return;
  try {
    await service('POST', `/rooms/${encodeURIComponent(room.id)}/leave`, { sessionId: member.sessionId });
    await refreshState();
    renderAgentList();
    void host.toast({ kind: 'success', message: `@${member.handle} left #${room.name}.` });
  } catch (error) {
    toastError(error);
  }
}

async function addAgent(session: SessionRow): Promise<void> {
  const room = selectedRoom();
  if (!room || adding.has(session.id)) return;
  if (!humanLeads(room)) {
    showBanner(addBlockedMessage(room), 'warning');
    setAddOpen(false);
    return;
  }
  adding.add(session.id);
  renderAgentList();
  try {
    const handle = autoHandle(session);
    const answer = await service<{ member: Member; added: boolean }>(
      'POST',
      `/rooms/${encodeURIComponent(room.id)}/join`,
      { sessionId: session.id, handle },
    );
    setAddOpen(false);
    await refreshState();
    void host.toast({
      kind: 'success',
      message: answer.added
        ? `@${answer.member.handle} joined #${room.name}.`
        : `@${answer.member.handle} is already in #${room.name}.`,
    });
  } catch (error) {
    toastError(error);
  } finally {
    adding.delete(session.id);
    renderAgentList();
  }
}

// ---------------------------------------------------------------------------
// Shared workspace (documents)
//
// The room's documents are long-lived notes (specs, reports, research) that
// would flood the chat. The panel previews and edits them; agents use the same
// files through room_docs / room_doc_read / room_doc_write.

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatWhen(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return `today ${formatTime(ts)}`;
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function docAuthorLabel(author: DocAuthor | undefined): string {
  if (!author) return 'unknown';
  if (author.kind === 'user') return 'you';
  const title = sessionTitle(author.sessionId);
  return title ? `${title} (${handleTag(author.handle)})` : handleTag(author.handle);
}

// Documents use the shared safe Markdown renderer in doc mode: headings shift
// down one level below the viewer's own title and raw HTML stays literal text.
function renderDocBody(container: HTMLElement, text: string): void {
  renderMarkdown(container, text, { mode: 'doc' });
}

function renderDocBadge(): void {
  const room = selectedRoom();
  if (!room) {
    docsCountEl.textContent = '';
    return;
  }
  if (docsLoadedFor === room.id && docsCounts) {
    docsCountEl.textContent = docsCounts.active ? String(docsCounts.active) : '';
  } else {
    docsCountEl.textContent = '—';
  }
}

function docsLoadedForSelected(): boolean {
  const room = selectedRoom();
  return Boolean(room && docsLoadedFor === room.id);
}

function docsInitialLoading(): boolean {
  const room = selectedRoom();
  return Boolean(room && docsLoading && docsLoadedFor !== room.id);
}

function syncDocScopeUi(): void {
  const room = selectedRoom();
  const loaded = docsLoadedForSelected();
  const counts = loaded ? docsCounts : null;
  const initialLoading = docsInitialLoading();
  docsScopeActiveBtn.classList.toggle('active', docsScope === 'active');
  docsScopeArchivedBtn.classList.toggle('active', docsScope === 'archived');
  docsScopeActiveBtn.setAttribute('aria-pressed', String(docsScope === 'active'));
  docsScopeArchivedBtn.setAttribute('aria-pressed', String(docsScope === 'archived'));
  docsActiveCountEl.textContent = counts ? String(counts.active) : '—';
  docsArchivedCountEl.textContent = counts ? String(counts.archived) : '—';
  docsScopeActiveBtn.disabled = initialLoading;
  docsScopeArchivedBtn.disabled = initialLoading;
  docSearchEl.disabled = initialLoading;
  docSearchClearBtn.disabled = initialLoading;
  docSearchClearBtn.classList.toggle('hidden', docSearch.length === 0);
  docsScopeTabsEl.setAttribute('aria-busy', String(Boolean(room && docsLoading)));
}

function docBulkBarVisible(): boolean {
  return docsScope === 'archived'
    && docsLoadedForSelected()
    && !docsLoadError
    && (docsCounts?.archived ?? 0) > 0;
}

function updateDocSelectBoxes(): void {
  const atLimit = selectedArchivedIds.size >= DOC_BULK_LIMIT;
  const boxes = docListEl.querySelectorAll<HTMLInputElement>('.doc-select');
  for (const box of boxes) {
    const id = box.dataset.docId ?? '';
    const checked = selectedArchivedIds.has(id);
    box.checked = checked;
    const disabled = !checked && atLimit;
    box.disabled = disabled;
    if (disabled) box.title = `每次最多删除 ${DOC_BULK_LIMIT} 篇`;
    else box.removeAttribute('title');
  }
}

function resetDocBulkConfirmDialog(): void {
  docBulkConfirmEl.classList.add('hidden');
  docBulkFrozenIds = null;
  docBulkInFlight = false;
  docBulkAfterError = false;
  docBulkSubmitted = false;
  docBulkTrigger = null;
  docBulkConfirmErrorEl.textContent = '';
  docBulkConfirmErrorEl.classList.add('hidden');
  docBulkConfirmStatusEl.textContent = '';
  docBulkConfirmBtn.disabled = false;
  docBulkConfirmBtn.removeAttribute('aria-busy');
  docBulkConfirmBtn.textContent = '';
  docBulkCancelBtn.disabled = false;
}

function maybeCloseBulkConfirmAfterExternalCleanup(): void {
  if (docBulkConfirmEl.classList.contains('hidden')) return;
  if (docBulkInFlight || docBulkSubmitted) return;
  if (selectedArchivedIds.size > 0) return;
  resetDocBulkConfirmDialog();
  focusDocScopeArchived();
}

function syncDocBulkUi(): void {
  const visible = docBulkBarVisible();
  docBulkBarEl.classList.toggle('hidden', !visible);
  const count = selectedArchivedIds.size;
  docBulkCountEl.textContent = `已选 ${count} 篇`;
  docBulkDeleteBtn.disabled = count === 0 || docBulkInFlight;
  docBulkClearBtn.classList.toggle('hidden', count === 0);
  docBulkClearBtn.disabled = count === 0 || docBulkInFlight;
  const atLimit = count >= DOC_BULK_LIMIT;
  docBulkLimitHintEl.classList.toggle('hidden', !atLimit);
  docBulkLimitHintEl.textContent = atLimit
    ? `每次最多删除 ${DOC_BULK_LIMIT} 篇，已选择前 ${DOC_BULK_LIMIT} 篇。`
    : '';
  const visibleArchived = filterDocs(docs, 'archived', docSearch);
  docBulkSelectAllBtn.disabled = !visible || visibleArchived.length === 0 || docBulkInFlight;
  updateDocSelectBoxes();
  maybeCloseBulkConfirmAfterExternalCleanup();
}

function focusDocScopeArchived(): void {
  if (docsScopeArchivedBtn.disabled) {
    focusArchivedScopePending = true;
    return;
  }
  focusArchivedScopePending = false;
  docsScopeArchivedBtn.focus();
}

function docsErrorBlock(): HTMLElement {
  const block = document.createElement('div');
  block.className = 'doc-empty doc-error-block';
  block.setAttribute('role', 'alert');
  block.textContent = `加载文档失败：${docsLoadError}`;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'secondary';
  retry.textContent = '重试';
  retry.addEventListener('click', () => {
    void loadDocs(true).catch((error) => toastError(error));
  });
  block.append(' ', retry);
  return block;
}

function docEmptyState(titleText: string, bodyText: string, withClear: boolean): HTMLElement {
  const empty = document.createElement('div');
  empty.className = 'doc-empty';
  const title = document.createElement('strong');
  title.textContent = titleText;
  empty.append(title);
  if (bodyText) empty.append(document.createTextNode(bodyText));
  if (withClear) {
    const clear = document.createElement('button');
    clear.id = 'doc-search-empty-clear';
    clear.type = 'button';
    clear.className = 'secondary';
    clear.textContent = '清除搜索';
    clear.addEventListener('click', () => clearDocSearch(true));
    empty.append(clear);
  }
  return empty;
}

function docTicketFlagLabel(doc: Doc): string | null {
  if (!doc.ticketId) return null;
  if (typeof doc.ticketNum === 'number' && Number.isFinite(doc.ticketNum)) return `#${doc.ticketNum}`;
  const local = tickets.find((ticket) => ticket.id === doc.ticketId);
  return local ? `#${local.num}` : '已绑定';
}

function buildDocRowButton(doc: Doc, archived: boolean): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'doc-row';
  button.title = doc.title;
  const grow = document.createElement('div');
  grow.className = 'grow';
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = doc.title;
  const sub = document.createElement('div');
  sub.className = 'sub';
  const baseSub = `${docAuthorLabel(doc.updatedBy ?? doc.author)} · ${formatWhen(doc.updatedAt)} · ${formatBytes(doc.bytes)}`;
  sub.textContent = archived && doc.archivedAt != null
    ? `已归档 ${formatDueAt(doc.archivedAt, false)} · ${baseSub}`
    : baseSub;
  grow.append(title, sub);
  if (doc.summary) {
    const summary = document.createElement('div');
    summary.className = 'summary';
    summary.textContent = doc.summary;
    grow.append(summary);
  }
  button.append(grow);
  const ticketLabel = docTicketFlagLabel(doc);
  if (ticketLabel) {
    const flag = document.createElement('span');
    flag.className = 'doc-flag';
    flag.textContent = ticketLabel;
    button.append(flag);
  }
  if (archived) {
    const flag = document.createElement('span');
    flag.className = 'doc-flag';
    flag.textContent = '已归档';
    button.append(flag);
  }
  const badge = document.createElement('span');
  badge.className = 'doc-badge';
  badge.textContent = `rev ${doc.rev}`;
  button.append(badge);
  button.addEventListener('click', () => { void openDoc(doc.id); });
  return button;
}

function buildArchivedDocRow(doc: Doc): HTMLElement {
  const item = document.createElement('div');
  item.className = 'doc-item-row';
  const wrap = document.createElement('label');
  wrap.className = 'doc-select-wrap';
  wrap.title = '选择文档';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'doc-select';
  checkbox.dataset.docId = doc.id;
  checkbox.setAttribute('aria-label', `选择 ${doc.title}`);
  checkbox.checked = selectedArchivedIds.has(doc.id);
  checkbox.addEventListener('change', () => {
    if (checkbox.checked) {
      if (selectedArchivedIds.size >= DOC_BULK_LIMIT) {
        checkbox.checked = false;
        return;
      }
      selectedArchivedIds.add(doc.id);
    } else {
      selectedArchivedIds.delete(doc.id);
    }
    syncDocBulkUi();
  });
  wrap.append(checkbox);
  item.append(wrap, buildDocRowButton(doc, true));
  return item;
}

function renderDocList(): void {
  renderDocBadge();
  syncDocScopeUi();
  refreshDocsBtn.disabled = docsLoading;
  refreshDocsBtn.setAttribute('aria-busy', String(docsLoading));
  const room = selectedRoom();
  const loadedForRoom = docsLoadedForSelected();
  const initialLoading = docsInitialLoading();
  docListEl.setAttribute('aria-busy', String(Boolean(room && (docsLoading || initialLoading))));
  if (!room) {
    docListEl.replaceChildren();
    syncDocBulkUi();
    return;
  }
  if (initialLoading || (!loadedForRoom && !docsLoadError && !docsLoading)) {
    const loading = document.createElement('div');
    loading.className = 'doc-empty';
    loading.textContent = '正在加载…';
    docListEl.replaceChildren(loading);
    syncDocBulkUi();
    return;
  }
  if (!loadedForRoom) {
    docListEl.replaceChildren(docsErrorBlock());
    syncDocBulkUi();
    return;
  }
  const nodes: HTMLElement[] = [];
  if (docsLoadError) nodes.push(docsErrorBlock());
  const visible = filterDocs(docs, docsScope, docSearch);
  const query = docSearch.trim();
  if (!visible.length) {
    if (!docsLoadError) {
      if (docsScope === 'archived') {
        if (query) {
          nodes.push(docEmptyState(`没有匹配“${query}”的已归档文档`, '', true));
        } else {
          nodes.push(docEmptyState(
            '还没有已归档的文档',
            '工单完成或取消时，其绑定的文档会自动归档；未绑定文档可在文档详情中手动归档。',
            false,
          ));
        }
      } else if (query) {
        nodes.push(docEmptyState(`没有匹配“${query}”的活动文档`, '', true));
      } else {
        nodes.push(docEmptyState(
          'No documents yet',
          'Use New doc for specs, reports and notes. Agents read and write the same workspace with room_docs and room_doc_write.',
          false,
        ));
      }
    }
  } else if (docsScope === 'archived') {
    for (const doc of visible) nodes.push(buildArchivedDocRow(doc));
  } else {
    for (const doc of visible) nodes.push(buildDocRowButton(doc, false));
  }
  docListEl.replaceChildren(...nodes);
  syncDocBulkUi();
  if (focusArchivedScopePending && !docsScopeArchivedBtn.disabled && docBulkConfirmEl.classList.contains('hidden')) {
    focusArchivedScopePending = false;
    docsScopeArchivedBtn.focus();
  }
}

function ensureDocIndex(roomId: string, force = false): Promise<void> {
  if (!force && docIndexFor === roomId) return Promise.resolve();
  if (!force && docsLoadedFor === roomId) {
    docIndex = docs;
    docIndexFor = roomId;
    return Promise.resolve();
  }
  if (docIndexLoading) return docIndexLoading;
  docIndexLoading = (async () => {
    try {
      const answer = await service<{ roomId: string; docs: Doc[] }>(
        'GET',
        `/rooms/${encodeURIComponent(roomId)}/docs`,
      );
      if (selectedId !== roomId) return;
      docIndex = answer.docs;
      docIndexFor = roomId;
      if (view === 'chat') renderMessages(false);
    } finally {
      docIndexLoading = null;
    }
  })();
  return docIndexLoading;
}

function resetDocsForRoom(): void {
  docs = [];
  docsLoadedFor = null;
  docsLoading = false;
  docsCounts = null;
  docsLoadError = '';
  docsRequestSeq += 1;
  docsScope = 'active';
  docSearch = '';
  docSearchEl.value = '';
  selectedArchivedIds = new Set();
  focusArchivedScopePending = false;
  resetDocBulkConfirmDialog();
}

async function loadDocs(force = false): Promise<void> {
  const room = selectedRoom();
  if (!room) {
    docs = [];
    docsLoadedFor = null;
    docsLoading = false;
    docsCounts = null;
    docsLoadError = '';
    selectedArchivedIds = new Set();
    renderDocList();
    return;
  }
  if (!force && docsLoadedFor === room.id) {
    renderDocList();
    return;
  }
  if (docsLoadedFor !== room.id) {
    docs = [];
    docsCounts = null;
    docsLoadError = '';
  }
  const seq = ++docsRequestSeq;
  docsLoading = true;
  renderDocList();
  try {
    const answer = await service<{ roomId: string; docs: Doc[]; counts?: DocCounts }>(
      'GET',
      `/rooms/${encodeURIComponent(room.id)}/docs`,
    );
    if (seq !== docsRequestSeq || selectedId !== room.id) return;
    const counts = answer.counts ?? computeDocCounts(answer.docs);
    docs = answer.docs;
    docsCounts = counts;
    docsLoadedFor = room.id;
    docsLoadError = '';
    selectedArchivedIds = preserveArchivedSelection(selectedArchivedIds, answer.docs);
    docIndex = answer.docs;
    docIndexFor = room.id;
    const current = selectedRoom();
    if (current && current.docCount !== counts.total) current.docCount = counts.total;
  } catch (error) {
    if (seq === docsRequestSeq && selectedId === room.id) {
      docsLoadError = errorMessage(error);
    }
    throw error;
  } finally {
    if (seq === docsRequestSeq) {
      docsLoading = false;
      if (selectedId === room.id) renderDocList();
    }
  }
}

function refreshDocsNow(): void {
  if (!selectedRoom() || docsLoading) return;
  void loadDocs(true).catch((error) => toastError(error));
}

function clearDocSearch(focusSearch = false): void {
  docSearch = '';
  docSearchEl.value = '';
  selectedArchivedIds = new Set();
  renderDocList();
  if (focusSearch) docSearchEl.focus();
}

function setDocsScope(scope: DocScope): void {
  if (docsScope === scope) return;
  docsScope = scope;
  selectedArchivedIds = preserveArchivedSelection(selectedArchivedIds, docs);
  renderDocList();
}

function selectAllFilteredArchived(): void {
  if (docBulkInFlight || !docBulkBarVisible()) return;
  const visible = filterDocs(docs, 'archived', docSearch);
  const result = selectFirstArchived(visible.map((doc) => doc.id), DOC_BULK_LIMIT);
  selectedArchivedIds = new Set(result.ids);
  syncDocBulkUi();
}

function renderDocBulkConfirmFrozen(): void {
  const ids = docBulkFrozenIds ?? [];
  docBulkConfirmTitleEl.textContent = `永久删除 ${ids.length} 篇已归档文档？`;
  const preview = bulkPreview(ids, docs);
  const nodes: HTMLElement[] = preview.titles.map((title) => {
    const li = document.createElement('li');
    li.textContent = `· ${title}`;
    return li;
  });
  if (preview.more > 0) {
    const li = document.createElement('li');
    li.className = 'doc-bulk-confirm-more';
    li.textContent = `… 等 ${preview.more} 篇`;
    nodes.push(li);
  }
  docBulkConfirmPreviewEl.replaceChildren(...nodes);
  docBulkConfirmBtn.textContent = `永久删除 ${ids.length} 篇`;
}

function showDocBulkConfirmError(message: string): void {
  docBulkConfirmErrorEl.textContent = message;
  docBulkConfirmErrorEl.classList.remove('hidden');
}

function restoreDocBulkConfirmButtons(): void {
  const count = docBulkFrozenIds?.length ?? 0;
  docBulkConfirmBtn.textContent = `永久删除 ${count} 篇`;
  docBulkConfirmBtn.disabled = docBulkAfterError || count === 0;
  docBulkConfirmBtn.removeAttribute('aria-busy');
  docBulkCancelBtn.disabled = false;
}

function openDocBulkConfirm(): void {
  if (docBulkInFlight || !docBulkBarVisible()) return;
  if (selectedArchivedIds.size === 0) return;
  const ids = [...selectedArchivedIds].slice(0, DOC_BULK_LIMIT);
  docBulkFrozenIds = ids;
  docBulkSubmitted = false;
  docBulkAfterError = false;
  docBulkInFlight = false;
  docBulkTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : docBulkDeleteBtn;
  docBulkConfirmErrorEl.textContent = '';
  docBulkConfirmErrorEl.classList.add('hidden');
  docBulkConfirmStatusEl.textContent = '';
  renderDocBulkConfirmFrozen();
  docBulkConfirmBtn.disabled = false;
  docBulkConfirmBtn.removeAttribute('aria-busy');
  docBulkCancelBtn.disabled = false;
  docBulkConfirmEl.classList.remove('hidden');
  docBulkCancelBtn.focus();
}

function closeDocBulkConfirm(): void {
  if (docBulkInFlight) return;
  resetDocBulkConfirmDialog();
  selectedArchivedIds = new Set();
  renderDocList();
  focusDocScopeArchived();
}

async function confirmDocBulkDelete(): Promise<void> {
  const room = selectedRoom();
  const ids = docBulkFrozenIds;
  if (!room || !ids || ids.length === 0 || docBulkInFlight || docBulkAfterError || docBulkConfirmBtn.disabled) return;
  docBulkSubmitted = true;
  docBulkInFlight = true;
  docBulkConfirmBtn.disabled = true;
  docBulkConfirmBtn.textContent = '正在删除…';
  docBulkConfirmBtn.setAttribute('aria-busy', 'true');
  docBulkCancelBtn.disabled = true;
  docBulkConfirmErrorEl.textContent = '';
  docBulkConfirmErrorEl.classList.add('hidden');
  docBulkConfirmBoxEl.focus();
  try {
    const answer = await service<{ deleted?: string[] }>(
      'POST',
      `/rooms/${encodeURIComponent(room.id)}/docs/bulk-delete`,
      { ids },
    );
    const deleted = Array.isArray(answer.deleted) ? answer.deleted : [];
    if (deleted.length !== ids.length) {
      docBulkInFlight = false;
      restoreDocBulkConfirmButtons();
      showDocBulkConfirmError(BULK_ERROR_TEXT.incomplete);
      docBulkConfirmErrorEl.focus();
      void loadDocs(true).catch(() => undefined);
      return;
    }
    const deletedSet = new Set(ids);
    docBulkInFlight = false;
    resetDocBulkConfirmDialog();
    selectedArchivedIds = new Set();
    if (currentDoc && deletedSet.has(currentDoc.id)) closeDoc();
    await Promise.allSettled([
      loadDocs(true),
      loadTickets(true),
      refreshState(),
    ]);
    if (selectedId === room.id) renderDocList();
    void host.toast({ kind: 'success', message: `已永久删除 ${ids.length} 篇已归档文档。` });
    focusDocScopeArchived();
  } catch (error) {
    docBulkInFlight = false;
    const status = (error as { status?: number } | null)?.status;
    const raw = errorMessage(error);
    const kind = classifyBulkDeleteFailure(status, raw);
    if (kind === 'state-changed' || kind === 'limit') {
      docBulkAfterError = true;
      restoreDocBulkConfirmButtons();
      showDocBulkConfirmError(kind === 'limit' ? BULK_ERROR_TEXT.limit : BULK_ERROR_TEXT.stateChanged);
      docBulkConfirmErrorEl.focus();
      toastError(error);
      await loadDocs(true).catch(() => undefined);
    } else {
      restoreDocBulkConfirmButtons();
      showDocBulkConfirmError(`删除失败：${raw}`);
      docBulkConfirmErrorEl.focus();
      toastError(error);
    }
  }
}

function docBulkFocusable(): HTMLElement[] {
  return [docBulkCancelBtn, docBulkConfirmBtn].filter((button) => !button.disabled);
}

function setView(next: 'chat' | 'tickets' | 'docs'): void {
  view = next;
  const isChat = next === 'chat';
  const isTickets = next === 'tickets';
  const isDocs = next === 'docs';
  viewChatEl.classList.toggle('hidden', !isChat);
  viewTicketsEl.classList.toggle('hidden', !isTickets);
  viewDocsEl.classList.toggle('hidden', !isDocs);
  tabChatBtn.classList.toggle('active', isChat);
  tabTicketsBtn.classList.toggle('active', isTickets);
  tabDocsBtn.classList.toggle('active', isDocs);
  tabChatBtn.setAttribute('aria-selected', String(isChat));
  tabTicketsBtn.setAttribute('aria-selected', String(isTickets));
  tabDocsBtn.setAttribute('aria-selected', String(isDocs));
  renderDocBadge();
  renderTicketBadge();
  if (isTickets) {
    // Tickets change often while agents work; reload on every tab entry instead
    // of showing a cached list from before they picked up a task.
    void loadTickets(true).catch((error) => toastError(error));
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  } else if (isDocs) {
    // Force a reload on tab entry too: a doc added while another view was open
    // must show up without waiting for a rooms-changed event.
    void loadDocs(true).catch((error) => toastError(error));
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  } else if (selectedId) {
    renderMessages(false);
    markSeen(selectedId);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}

let docToken = 0;

function resetDeleteConfirm(): void {
  if (deleteTimer) {
    window.clearTimeout(deleteTimer);
    deleteTimer = null;
  }
  deleteArmed = false;
  docDeleteBtn.textContent = 'Delete';
  docDeleteBtn.dataset.armed = 'false';
}

function resetDocRelationState(): void {
  docRelationSeq += 1;
  docRelationTickets = null;
  docRelationLoading = false;
  docRelationLoadFailed = false;
  docRelationSaving = false;
  docRelationSaveError = '';
  docRelationFocusPending = false;
}

function closeDoc(): void {
  closeReadingSizePopover(false);
  docToken += 1;
  currentDoc = null;
  resetDocExport();
  resetDocRelationState();
  docActionSaving = false;
  docActionError = '';
  docFlagsEl.replaceChildren();
  docFlagsEl.classList.add('hidden');
  docTicketSelectEl.replaceChildren();
  docTicketSelectEl.disabled = true;
  docRelationHintEl.textContent = '';
  docRelationErrorEl.textContent = '';
  docRelationErrorEl.classList.add('hidden');
  docRelationRetryBtn.classList.add('hidden');
  docArchiveToggleBtn.classList.add('hidden');
  docArchiveToggleBtn.disabled = false;
  docArchiveToggleBtn.removeAttribute('aria-busy');
  docActionsErrorEl.textContent = '';
  docActionsErrorEl.classList.add('hidden');
  docOverlayEl.classList.add('hidden');
  resetDeleteConfirm();
}

function clearDocExportFeedback(): void {
  docExportStatusEl.textContent = '';
  docExportStatusEl.classList.add('hidden');
  docExportErrorEl.textContent = '';
  docExportErrorEl.classList.add('hidden');
}

function resetDocExport(): void {
  docExportSeq += 1;
  docExportInFlight = false;
  currentDocContent = null;
  docExportBtn.classList.add('hidden');
  docExportBtn.removeAttribute('aria-busy');
  docExportFeedbackEl.removeAttribute('aria-busy');
  clearDocExportFeedback();
}

function showDocExportSuccess(path: string): void {
  docExportErrorEl.textContent = '';
  docExportErrorEl.classList.add('hidden');
  docExportStatusEl.textContent = docExportSuccessText(path);
  docExportStatusEl.classList.remove('hidden');
}

function showDocExportFailure(message: string): void {
  docExportStatusEl.textContent = '';
  docExportStatusEl.classList.add('hidden');
  docExportErrorEl.textContent = message;
  docExportErrorEl.classList.remove('hidden');
}

function notifyDocExportToast(toast: DocExportToast): void {
  try {
    const pending: unknown = host.toast(toast);
    if (pending && typeof (pending as Promise<unknown>).catch === 'function') {
      void (pending as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // A toast failure never changes the inline export result.
  }
}

async function exportCurrentDoc(): Promise<void> {
  if (docExportInFlight) return;
  const doc = currentDoc;
  const room = selectedRoom();
  if (!doc || !room || docOverlayEl.classList.contains('hidden') || docExportBtn.classList.contains('hidden')
    || (doc.format !== undefined && doc.format !== 'markdown')) return;
  clearDocExportFeedback();
  const loaded = currentDocContent;
  if (!loaded || loaded.docId !== doc.id || loaded.roomId !== room.id
    || typeof loaded.content !== 'string') {
    const message = DOC_EXPORT_CONTENT_UNAVAILABLE;
    showDocExportFailure(message);
    notifyDocExportToast(docExportErrorToast(message));
    return;
  }
  const seq = docExportSeq;
  docExportInFlight = true;
  docExportBtn.setAttribute('aria-busy', 'true');
  docExportFeedbackEl.setAttribute('aria-busy', 'true');
  try {
    const answer = await service<unknown>('POST', DOC_EXPORT_PATH, {
      title: doc.title,
      content: loaded.content,
    });
    if (seq !== docExportSeq) return;
    if (!isDocExportResult(answer)) {
      const message = docExportFailureText('invalid-response');
      showDocExportFailure(message);
      notifyDocExportToast(docExportErrorToast(message));
      return;
    }
    showDocExportSuccess(answer.path);
    notifyDocExportToast(docExportSuccessToast(answer.path));
  } catch (error) {
    if (seq !== docExportSeq) return;
    const failure = docExportFailureFromError(error);
    const message = docExportFailureText(failure.kind, failure.status);
    showDocExportFailure(message);
    notifyDocExportToast(docExportErrorToast(message));
  } finally {
    if (seq === docExportSeq) {
      docExportInFlight = false;
      docExportBtn.removeAttribute('aria-busy');
      docExportFeedbackEl.removeAttribute('aria-busy');
    }
  }
}

function ticketSelectOptionLabel(ticket: TicketSummary): string {
  return `#${ticket.num} ${ticket.title}（${TICKET_STATUS_LABEL[ticket.status] ?? ticket.status}）`;
}

function fillTicketSelect(
  select: HTMLSelectElement,
  list: TicketSummary[] | null,
  currentId: string | null,
  failed: boolean,
): void {
  const options: HTMLOptionElement[] = [];
  const add = (value: string, label: string) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    options.push(option);
  };
  if (list && !failed) {
    add('', '未绑定');
    const sorted = list.slice().sort((a, b) => b.num - a.num);
    for (const ticket of sorted) add(ticket.id, ticketSelectOptionLabel(ticket));
    if (currentId && !sorted.some((ticket) => ticket.id === currentId)) {
      const known = tickets.find((ticket) => ticket.id === currentId);
      add(currentId, known ? ticketSelectOptionLabel(known) : '已绑定工单');
    }
  } else if (currentId) {
    const known = tickets.find((ticket) => ticket.id === currentId);
    add(currentId, known ? ticketSelectOptionLabel(known) : '已绑定工单');
  } else {
    add('', '未绑定');
  }
  select.replaceChildren(...options);
  select.value = currentId ?? '';
}

function renderDocActionsError(): void {
  docActionsErrorEl.textContent = docActionError;
  docActionsErrorEl.classList.toggle('hidden', !docActionError);
}

function renderDocDetailAux(): void {
  const doc = currentDoc;
  if (!doc) {
    docFlagsEl.replaceChildren();
    docFlagsEl.classList.add('hidden');
    return;
  }
  docFlagsEl.replaceChildren();
  const boundTicket = doc.ticketId
    ? (docRelationTickets?.find((ticket) => ticket.id === doc.ticketId)
      ?? tickets.find((ticket) => ticket.id === doc.ticketId)
      ?? null)
    : null;
  const knownNum = doc.ticketNum ?? boundTicket?.num ?? null;
  let flagCount = 0;
  if (doc.ticketId && knownNum != null) {
    const chip = document.createElement('button');
    chip.id = 'doc-ticket-chip';
    chip.type = 'button';
    chip.className = 'link-btn doc-ticket-chip';
    chip.textContent = boundTicket ? `#${knownNum} · ${boundTicket.title}` : `#${knownNum}`;
    chip.setAttribute('aria-label', boundTicket ? `打开工单 #${knownNum} ${boundTicket.title}` : `打开工单 #${knownNum}`);
    chip.addEventListener('click', () => {
      const ticketId = doc.ticketId;
      if (!ticketId) return;
      closeDoc();
      void openTicket(ticketId);
    });
    docFlagsEl.append(chip);
    flagCount += 1;
  }
  if (doc.archivedAt != null) {
    const flag = document.createElement('span');
    flag.id = 'doc-archived-flag';
    flag.className = 'doc-flag doc-archived-flag';
    flag.dataset.tone = 'archived';
    flag.textContent = `已归档 · ${formatDueAt(doc.archivedAt)}`;
    docFlagsEl.append(flag);
    flagCount += 1;
  }
  docFlagsEl.classList.toggle('hidden', flagCount === 0);

  docRelationHintEl.textContent = doc.ticketId
    ? (knownNum != null ? `归档状态随工单 #${knownNum} 的状态自动变化。` : '归档状态随工单的状态自动变化。')
    : '未绑定工单；可手动归档或恢复。';
  fillTicketSelect(docTicketSelectEl, docRelationTickets, doc.ticketId ?? null, docRelationLoadFailed);
  const relationDisabled = docRelationSaving || docRelationLoading || docRelationLoadFailed || !docRelationTickets;
  docTicketSelectEl.disabled = relationDisabled;
  docTicketSelectEl.setAttribute('aria-busy', String(docRelationLoading || docRelationSaving));
  const relationErrorText = docRelationLoadFailed ? '无法加载工单列表，请重试。' : docRelationSaveError;
  docRelationErrorEl.textContent = relationErrorText;
  docRelationErrorEl.classList.toggle('hidden', !relationErrorText);
  docRelationRetryBtn.classList.toggle('hidden', !docRelationLoadFailed);
  docRelationRetryBtn.disabled = docRelationLoading;
  if (docRelationFocusPending && !relationDisabled && !docOverlayEl.classList.contains('hidden')) {
    docRelationFocusPending = false;
    docTicketSelectEl.focus();
  }

  const unbound = !doc.ticketId;
  docArchiveToggleBtn.classList.toggle('hidden', !unbound);
  docArchiveToggleBtn.textContent = doc.archivedAt != null ? '恢复' : '归档';
  docArchiveToggleBtn.disabled = docActionSaving || docRelationSaving;
  docArchiveToggleBtn.setAttribute('aria-busy', String(docActionSaving));
  renderDocActionsError();
}

async function loadDocRelationTickets(expectedDocId: string): Promise<void> {
  const room = selectedRoom();
  if (!room) return;
  const seq = ++docRelationSeq;
  docRelationLoading = true;
  docRelationLoadFailed = false;
  renderDocDetailAux();
  try {
    const answer = await service<{ tickets: TicketSummary[] }>(
      'GET',
      `/rooms/${encodeURIComponent(room.id)}/tickets`,
    );
    if (seq !== docRelationSeq || currentDoc?.id !== expectedDocId || docOverlayEl.classList.contains('hidden')) return;
    docRelationTickets = answer.tickets;
    docRelationLoading = false;
    docRelationLoadFailed = false;
    renderDocDetailAux();
  } catch (error) {
    if (seq !== docRelationSeq || currentDoc?.id !== expectedDocId || docOverlayEl.classList.contains('hidden')) return;
    docRelationTickets = null;
    docRelationLoading = false;
    docRelationLoadFailed = true;
    if (docRelationFocusPending) {
      docRelationFocusPending = false;
      docRelationErrorEl.focus();
    }
    renderDocDetailAux();
    toastError(error);
  }
}

function retryDocRelationTickets(): void {
  if (!currentDoc || docRelationLoading) return;
  docRelationLoadFailed = false;
  docRelationSaveError = '';
  void loadDocRelationTickets(currentDoc.id);
}

async function changeDocTicket(): Promise<void> {
  const room = selectedRoom();
  const doc = currentDoc;
  if (!room || !doc || docRelationSaving || docRelationLoadFailed || !docRelationTickets) return;
  const previousId = doc.ticketId ?? null;
  const nextId = docTicketSelectEl.value || null;
  if (previousId === nextId) return;
  const targetTicket = nextId ? docRelationTickets.find((ticket) => ticket.id === nextId) ?? null : null;
  const wasArchived = doc.archivedAt != null;
  docRelationSaving = true;
  docRelationSaveError = '';
  docRelationFocusPending = true;
  renderDocDetailAux();
  try {
    const answer = await service<{ doc: Doc }>(
      'PATCH',
      `/rooms/${encodeURIComponent(room.id)}/docs/${encodeURIComponent(doc.id)}`,
      { ticketId: nextId },
    );
    const updated = answer.doc;
    docRelationSaving = false;
    await Promise.allSettled([loadDocs(true), loadTickets(true), refreshState()]);
    if (docOverlayEl.classList.contains('hidden') || currentDoc?.id !== doc.id) return;
    await openDoc(doc.id);
    docRelationFocusPending = true;
    renderDocDetailAux();
    const targetTerminal = targetTicket?.status === 'done' || targetTicket?.status === 'cancelled';
    const nowArchived = updated.archivedAt != null;
    let message = `已更新「${updated.title || doc.title}」的所属工单。`;
    if (!wasArchived && nowArchived && targetTerminal) {
      message += ' 关联工单已结束，文档已归档。';
    } else if (wasArchived && !nowArchived) {
      message += ' 文档已恢复为活动。';
    }
    void host.toast({ kind: 'success', message });
  } catch (error) {
    docRelationSaving = false;
    if (currentDoc?.id !== doc.id) return;
    docRelationSaveError = `更新所属工单失败：${errorMessage(error)}`;
    docRelationFocusPending = false;
    renderDocDetailAux();
    docTicketSelectEl.focus();
    toastError(error);
    void loadDocs(true).catch(() => undefined);
    void loadTickets(true).catch(() => undefined);
  }
}

async function toggleDocArchive(): Promise<void> {
  const room = selectedRoom();
  const doc = currentDoc;
  if (!room || !doc || docActionSaving || doc.ticketId) return;
  const archive = doc.archivedAt == null;
  const title = doc.title;
  docActionSaving = true;
  docActionError = '';
  renderDocDetailAux();
  try {
    await service<{ doc: Doc }>(
      'PATCH',
      `/rooms/${encodeURIComponent(room.id)}/docs/${encodeURIComponent(doc.id)}`,
      archive ? { archived: true } : { archived: false },
    );
    docActionSaving = false;
    await Promise.allSettled([loadDocs(true), refreshState()]);
    const message = archive ? `已归档「${title}」。` : `已恢复「${title}」为活动文档。`;
    if (docOverlayEl.classList.contains('hidden') || currentDoc?.id !== doc.id) {
      void host.toast({ kind: 'success', message });
      return;
    }
    await openDoc(doc.id);
    void host.toast({ kind: 'success', message });
    if (!docArchiveToggleBtn.classList.contains('hidden') && !docArchiveToggleBtn.disabled) {
      docArchiveToggleBtn.focus();
    } else {
      docCloseBtn.focus();
    }
  } catch (error) {
    docActionSaving = false;
    docActionError = errorMessage(error);
    renderDocDetailAux();
    toastError(error);
    if (currentDoc?.id === doc.id) {
      await openDoc(doc.id, { keepActionError: true });
    }
    if (!docOverlayEl.classList.contains('hidden') && currentDoc?.id === doc.id) {
      if (!docArchiveToggleBtn.classList.contains('hidden') && !docArchiveToggleBtn.disabled) {
        docArchiveToggleBtn.focus();
      } else {
        docActionsErrorEl.focus();
      }
    }
  }
}

function closeEditor(): void {
  editorTicketSeq += 1;
  editorTicketTickets = null;
  editorTicketLoading = false;
  editorTicketLoadFailed = false;
  docEditorTicketEl.replaceChildren();
  docEditorTicketEl.disabled = true;
  docEditorTicketErrorEl.textContent = '';
  docEditorTicketErrorEl.classList.add('hidden');
  docEditorTicketRetryBtn.classList.add('hidden');
  docEditorEl.classList.add('hidden');
  editorDoc = null;
  savingDoc = false;
  docEditorSaveBtn.disabled = false;
  docEditorStatusEl.textContent = 'Markdown is supported; every room member can read this.';
}

function fillEditorTicketSelect(currentId: string | null): void {
  fillTicketSelect(docEditorTicketEl, editorTicketTickets, currentId, editorTicketLoadFailed);
  docEditorTicketEl.disabled = editorTicketLoading || editorTicketLoadFailed || !editorTicketTickets;
  docEditorTicketEl.setAttribute('aria-busy', String(editorTicketLoading));
  docEditorTicketErrorEl.textContent = editorTicketLoadFailed ? '无法加载工单列表，请重试。' : '';
  docEditorTicketErrorEl.classList.toggle('hidden', !editorTicketLoadFailed);
  docEditorTicketRetryBtn.classList.toggle('hidden', !editorTicketLoadFailed);
  docEditorTicketRetryBtn.disabled = editorTicketLoading;
}

async function loadEditorTickets(targetDoc: Doc | null): Promise<void> {
  const room = selectedRoom();
  if (!room) return;
  const seq = ++editorTicketSeq;
  editorTicketLoading = true;
  editorTicketLoadFailed = false;
  fillEditorTicketSelect(targetDoc?.ticketId ?? null);
  try {
    const answer = await service<{ tickets: TicketSummary[] }>(
      'GET',
      `/rooms/${encodeURIComponent(room.id)}/tickets`,
    );
    if (seq !== editorTicketSeq || docEditorEl.classList.contains('hidden')) return;
    editorTicketTickets = answer.tickets;
    editorTicketLoading = false;
    editorTicketLoadFailed = false;
    fillEditorTicketSelect(targetDoc?.ticketId ?? null);
  } catch (error) {
    if (seq !== editorTicketSeq || docEditorEl.classList.contains('hidden')) return;
    editorTicketTickets = null;
    editorTicketLoading = false;
    editorTicketLoadFailed = true;
    fillEditorTicketSelect(targetDoc?.ticketId ?? null);
    toastError(error);
  }
}

function retryEditorTickets(): void {
  if (editorTicketLoading) return;
  void loadEditorTickets(editorDoc);
}

async function openDoc(docId: string, options: { keepActionError?: boolean } = {}): Promise<void> {
  const room = selectedRoom();
  if (!room) return;
  closeReadingSizePopover(false);
  const token = ++docToken;
  currentDoc = null;
  resetDocExport();
  resetDocRelationState();
  if (!options.keepActionError) {
    docActionSaving = false;
    docActionError = '';
  }
  docTitleEl.textContent = 'Document';
  docMetaEl.textContent = '';
  docFlagsEl.replaceChildren();
  docFlagsEl.classList.add('hidden');
  docTicketSelectEl.replaceChildren();
  docTicketSelectEl.disabled = true;
  docTicketSelectEl.removeAttribute('aria-busy');
  docRelationHintEl.textContent = '';
  docRelationErrorEl.textContent = '';
  docRelationErrorEl.classList.add('hidden');
  docRelationRetryBtn.classList.add('hidden');
  docArchiveToggleBtn.classList.add('hidden');
  docArchiveToggleBtn.disabled = false;
  docArchiveToggleBtn.removeAttribute('aria-busy');
  renderDocActionsError();
  docViewContentEl.textContent = 'Loading…';
  docViewContentEl.setAttribute('aria-busy', 'true');
  resetDeleteConfirm();
  docOverlayEl.classList.remove('hidden');
  try {
    const answer = await service<{ doc: Doc; content: string }>(
      'GET',
      `/rooms/${encodeURIComponent(room.id)}/docs/${encodeURIComponent(docId)}`,
    );
    if (token !== docToken || docOverlayEl.classList.contains('hidden')) return;
    if (answer.doc.id !== docId) throw new Error('Document response does not match the requested document.');
    docViewContentEl.removeAttribute('aria-busy');
    currentDoc = answer.doc;
    docTitleEl.textContent = answer.doc.title;
    docMetaEl.textContent = `${docAuthorLabel(answer.doc.author)} · rev ${answer.doc.rev} · ${formatBytes(answer.doc.bytes)} · updated ${formatWhen(answer.doc.updatedAt)} by ${docAuthorLabel(answer.doc.updatedBy)}`;
    renderDocDetailAux();
    renderDocBody(docViewContentEl, typeof answer.content === 'string' ? answer.content : '');
    currentDocContent = { docId: answer.doc.id, roomId: room.id, content: answer.content };
    docExportBtn.classList.toggle('hidden', answer.doc.format !== undefined && answer.doc.format !== 'markdown');
    void loadDocRelationTickets(answer.doc.id);
  } catch (error) {
    if (token !== docToken) return;
    currentDoc = null;
    resetDocExport();
    docViewContentEl.removeAttribute('aria-busy');
    const block = document.createElement('div');
    block.setAttribute('role', 'alert');
    block.textContent = `加载文档失败：${errorMessage(error)}`;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'secondary';
    retry.textContent = '重试';
    retry.addEventListener('click', () => { void openDoc(docId, options); });
    docViewContentEl.replaceChildren(block, document.createTextNode(' '), retry);
    toastError(error);
  }
}

async function openEditor(doc: Doc | null): Promise<void> {
  const room = selectedRoom();
  if (!room) return;
  editorDoc = doc;
  editorTicketSeq += 1;
  editorTicketTickets = null;
  editorTicketLoading = true;
  editorTicketLoadFailed = false;
  docEditorHeading.textContent = doc ? 'Edit document' : 'New document';
  docEditorTitleEl.value = doc?.title ?? '';
  docEditorContentEl.value = '';
  docEditorStatusEl.textContent = doc ? 'Loading…' : 'Markdown is supported; every room member can read this.';
  docEditorSaveBtn.disabled = true;
  fillEditorTicketSelect(doc?.ticketId ?? null);
  docEditorEl.classList.remove('hidden');
  docEditorTitleEl.focus();
  void loadEditorTickets(doc);
  if (!doc) {
    docEditorSaveBtn.disabled = false;
    return;
  }
  try {
    const answer = await service<{ doc: Doc; content: string }>(
      'GET',
      `/rooms/${encodeURIComponent(room.id)}/docs/${encodeURIComponent(doc.id)}`,
    );
    if (editorDoc?.id !== doc.id || docEditorEl.classList.contains('hidden')) return;
    docEditorTitleEl.value = answer.doc.title;
    docEditorContentEl.value = answer.content;
    docEditorStatusEl.textContent = `${formatBytes(answer.doc.bytes)} · revision ${answer.doc.rev}`;
  } catch (error) {
    docEditorStatusEl.textContent = errorMessage(error);
    toastError(error);
  } finally {
    if (editorDoc?.id === doc.id) docEditorSaveBtn.disabled = false;
  }
}

async function saveDoc(): Promise<void> {
  const room = selectedRoom();
  if (!room || savingDoc) return;
  const title = docEditorTitleEl.value.trim();
  if (!title) {
    docEditorTitleEl.focus();
    return;
  }
  savingDoc = true;
  docEditorSaveBtn.disabled = true;
  docEditorStatusEl.textContent = 'Saving…';
  try {
    const content = docEditorContentEl.value;
    const ticketLoadFailed = editorTicketLoadFailed;
    const ticketValue = docEditorTicketEl.value || null;
    const payload: Record<string, unknown> = { title, content };
    if (!ticketLoadFailed) payload.ticketId = ticketValue;
    const answer = editorDoc
      ? await service<{ doc: Doc }>(
        'PATCH',
        `/rooms/${encodeURIComponent(room.id)}/docs/${encodeURIComponent(editorDoc.id)}`,
        payload,
      )
      : await service<{ doc: Doc }>(
        'POST',
        `/rooms/${encodeURIComponent(room.id)}/docs`,
        payload,
      );
    const saved = answer.doc;
    const wasEdit = Boolean(editorDoc);
    const wasArchived = editorDoc?.archivedAt != null;
    const targetTicket = ticketValue && editorTicketTickets
      ? editorTicketTickets.find((ticket) => ticket.id === ticketValue) ?? null
      : null;
    const targetTerminal = targetTicket?.status === 'done' || targetTicket?.status === 'cancelled';
    const terminalArchiveHint = !ticketLoadFailed && saved.archivedAt != null && !wasArchived && targetTerminal;
    docEditorEl.classList.add('hidden');
    editorDoc = null;
    await Promise.allSettled([loadDocs(true), loadTickets(true), refreshState()]);
    if (!docOverlayEl.classList.contains('hidden') && currentDoc?.id === saved.id) {
      await openDoc(saved.id);
    }
    void host.toast({
      kind: 'success',
      message: `${wasEdit ? 'Updated' : 'Created'} "${saved.title}" in #${room.name}.${terminalArchiveHint ? ' 关联工单已结束，文档已归档。' : ''}`,
    });
  } catch (error) {
    const message = errorMessage(error);
    docEditorStatusEl.textContent = message;
    toastError(error);
    if (!docEditorEl.classList.contains('hidden')) {
      if (!docEditorTicketEl.disabled && /ticket|工单/i.test(message)) {
        docEditorTicketEl.focus();
      } else {
        docEditorTitleEl.focus();
      }
    }
  } finally {
    savingDoc = false;
    if (!docEditorEl.classList.contains('hidden')) docEditorSaveBtn.disabled = false;
  }
}

async function deleteOpenDoc(): Promise<void> {
  const room = selectedRoom();
  const doc = currentDoc;
  if (!room || !doc) return;
  if (!deleteArmed) {
    deleteArmed = true;
    docDeleteBtn.textContent = 'Delete? Click again';
    docDeleteBtn.dataset.armed = 'true';
    if (deleteTimer) window.clearTimeout(deleteTimer);
    deleteTimer = window.setTimeout(() => resetDeleteConfirm(), 4_000);
    return;
  }
  resetDeleteConfirm();
  try {
    await service('DELETE', `/rooms/${encodeURIComponent(room.id)}/docs/${encodeURIComponent(doc.id)}`);
    closeDoc();
    await loadDocs(true);
    await refreshState();
    void host.toast({ kind: 'success', message: `Deleted "${doc.title}" from #${room.name}.` });
  } catch (error) {
    toastError(error);
  }
}

// ---------------------------------------------------------------------------
// Room tickets
//
// A ticket is a small, structured task. The list is what the room still has to
// do; the history is how an assignment can be traced later. Agents use the same
// store through room_ticket_list / room_ticket_read / room_ticket_create /
// room_ticket_update.

const TICKET_STATUS_LABEL: Record<TicketStatus, string> = {
  open: '待处理',
  doing: '进行中',
  blocked: '已阻塞',
  done: '已完成',
  cancelled: '已取消',
};

const TICKET_PRIORITY_LABEL: Record<TicketPriority, string> = {
  low: '低',
  normal: '普通',
  high: '高',
  urgent: '紧急',
};

const USER_ASSIGNEE_VALUE = 'you';

function assigneeIsUser(assignee: TicketSummary['assignee']): boolean {
  return assignee !== null && assignee.handle === 'you';
}

function assigneeLabel(assignee: TicketSummary['assignee']): string {
  if (!assignee) return '未指派';
  if (assigneeIsUser(assignee)) return '我（用户）';
  const isMember = selectedRoom()?.members.some((member) => member.handle === assignee.handle) ?? false;
  return isMember ? handleTag(assignee.handle) : `${handleTag(assignee.handle)}（已不在房间）`;
}

function isActiveTicket(ticket: TicketSummary): boolean {
  return ticket.status !== 'done' && ticket.status !== 'cancelled';
}

function ticketCreatorLabel(author: DocAuthor | undefined): string {
  if (!author) return '未知';
  if (author.kind === 'user') return '我（用户）';
  return handleTag(author.handle);
}

function ticketActorLabel(author: DocAuthor | undefined): string {
  return ticketCreatorLabel(author); // 缺失→未知；user→我（用户）；agent→@handle
}

function fillAssigneeSelect(select: HTMLSelectElement, current: TicketSummary['assignee']): void {
  const room = selectedRoom();
  const members = room?.members ?? [];
  const options: HTMLOptionElement[] = [
    new Option('未指派', ''),
    new Option('我（用户）', USER_ASSIGNEE_VALUE),
  ];
  for (const member of members) {
    const title = sessionTitle(member.sessionId);
    options.push(new Option(title ? `${title}（${handleTag(member.handle)}）` : handleTag(member.handle), member.handle));
  }
  if (current && !assigneeIsUser(current) && !members.some((member) => member.handle === current.handle)) {
    // 保留离房成员的历史指派，value 用 handle，避免坍缩成空串而回显为「未指派」。
    options.push(new Option(`${handleTag(current.handle)}（已不在房间）`, current.handle));
  }
  select.replaceChildren(...options);
  select.value = !current
    ? ''
    : assigneeIsUser(current)
      ? USER_ASSIGNEE_VALUE
      : current.handle;
}

function fillEditorAssignees(): void {
  const room = selectedRoom();
  const options: HTMLOptionElement[] = [
    new Option('未指派', ''),
    new Option('我（用户）', USER_ASSIGNEE_VALUE),
  ];
  for (const member of room?.members ?? []) {
    const title = sessionTitle(member.sessionId);
    options.push(new Option(title ? `${title}（${handleTag(member.handle)}）` : handleTag(member.handle), member.handle));
  }
  ticketEditorAssigneeEl.replaceChildren(...options);
  ticketEditorAssigneeEl.value = '';
}

function setNonDueTicketControlsEnabled(enabled: boolean): void {
  ticketStatusEl.disabled = !enabled;
  ticketPriorityEl.disabled = !enabled;
  ticketAssigneeEl.disabled = !enabled;
  ticketNoteEl.disabled = !enabled;
  ticketNoteBtn.disabled = !enabled;
}

function updateTicketDueControlStates(): void {
  const locked = ticketDueLocked;
  ticketDueDateEl.disabled = locked;
  ticketDueHourEl.disabled = locked || ticketDueDateEl.value === '';
  ticketDueClearBtn.disabled = locked || (ticketDueServer == null && ticketDueDraft == null);
  ticketDueGroupEl.setAttribute('aria-busy', String(ticketDueInFlight));
  ticketDueSavingEl.classList.toggle('hidden', !ticketDueInFlight);
}

function setTicketControlsEnabled(enabled: boolean): void {
  ticketDueLocked = !enabled;
  setNonDueTicketControlsEnabled(enabled);
  updateTicketDueControlStates();
}

function ticketChip(label: string, kind: 'status' | 'priority', value: string): HTMLSpanElement {
  const chip = document.createElement('span');
  chip.className = 'ticket-chip';
  chip.dataset.kind = kind;
  chip.dataset.value = value;
  chip.textContent = label;
  return chip;
}

function renderTicketAssigneeFilter(): void {
  const room = selectedRoom();
  const options: HTMLOptionElement[] = [
    new Option('所有人', ''),
    new Option('我（用户）', USER_ASSIGNEE_VALUE),
  ];
  for (const member of room?.members ?? []) {
    const title = sessionTitle(member.sessionId);
    options.push(new Option(
      title ? `${title}（${handleTag(member.handle)}）` : handleTag(member.handle),
      `member:${member.handle}`,
    ));
  }
  options.push(new Option('未指派', 'none'));
  ticketAssigneeFilterEl.replaceChildren(...options);
  if (!options.some((option) => option.value === ticketAssigneeFilter)) {
    ticketAssigneeFilter = '';
  }
  ticketAssigneeFilterEl.value = ticketAssigneeFilter;
}

function matchesTicketFilter(ticket: TicketSummary): boolean {
  if (ticketFilter === 'all') return true;
  if (ticketFilter === 'active') return isActiveTicket(ticket);
  return ticket.status === ticketFilter;
}

function matchesTicketAssigneeFilter(ticket: TicketSummary): boolean {
  if (!ticketAssigneeFilter) return true;
  if (ticketAssigneeFilter === USER_ASSIGNEE_VALUE) return assigneeIsUser(ticket.assignee);
  if (ticketAssigneeFilter === 'none') return ticket.assignee === null;
  if (ticketAssigneeFilter.startsWith('member:')) {
    const handle = ticketAssigneeFilter.slice('member:'.length);
    return ticket.assignee?.handle === handle;
  }
  return false;
}

function matchesTicketDueFilter(ticket: TicketSummary, now: number): boolean {
  return matchesDueFilter(ticket.dueAt, ticket.status, ticketDueFilter, now);
}

function ticketDueElement(ticket: TicketSummary, dueState: DueState, full = false): HTMLSpanElement {
  const due = document.createElement('span');
  due.className = 'ticket-due';
  due.dataset.due = dueState;
  if (ticket.dueAt == null || dueState === 'none') {
    due.textContent = '无截止';
    return due;
  }
  if (dueState === 'overdue' || dueState === 'soon') {
    const badge = document.createElement('span');
    badge.className = 'ticket-due-badge';
    badge.dataset.due = dueState;
    badge.textContent = dueState === 'overdue' ? '已逾期' : '即将到期';
    due.append(badge);
  }
  due.append(document.createTextNode(`截止 ${formatDueAt(ticket.dueAt, full)}`));
  return due;
}

function renderTicketBadge(): void {
  const room = selectedRoom();
  const count = room?.ticketCount
    ?? (ticketsLoadedFor === room?.id ? tickets.filter(isActiveTicket).length : 0);
  ticketsCountEl.textContent = count ? String(count) : '';
}

function renderTicketList(): void {
  renderTicketBadge();
  renderTicketAssigneeFilter();
  ticketDueFilterEl.value = ticketDueFilter;
  refreshTicketsBtn.disabled = ticketsLoading;
  refreshTicketsBtn.setAttribute('aria-busy', String(ticketsLoading));
  ticketDueFilterEl.disabled = ticketsLoading;
  ticketListEl.setAttribute('aria-busy', String(ticketsLoading));
  const room = selectedRoom();
  const loadedForRoom = Boolean(room && ticketsLoadedFor === room.id);
  const nodes: HTMLElement[] = [];
  if (ticketsLoadError) {
    const error = document.createElement('div');
    error.className = 'doc-empty';
    error.setAttribute('role', 'alert');
    error.textContent = `加载工单失败：${ticketsLoadError}`;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'secondary';
    retry.textContent = '重试';
    retry.addEventListener('click', () => { void loadTickets(true).catch((loadError) => toastError(loadError)); });
    error.append(' ', retry);
    nodes.push(error);
  }
  if (ticketsLoading && !loadedForRoom) {
    const loading = document.createElement('div');
    loading.className = 'doc-empty';
    loading.textContent = '正在加载…';
    nodes.push(loading);
    ticketListEl.replaceChildren(...nodes);
    return;
  }
  if (!loadedForRoom && !ticketsLoadError) {
    const loading = document.createElement('div');
    loading.className = 'doc-empty';
    loading.textContent = '正在加载…';
    nodes.push(loading);
    ticketListEl.replaceChildren(...nodes);
    return;
  }
  const now = Date.now();
  const visible = tickets.filter((ticket) => matchesTicketFilter(ticket)
    && matchesTicketAssigneeFilter(ticket)
    && matchesTicketDueFilter(ticket, now));
  if (!visible.length) {
    if (ticketsLoadError && !loadedForRoom) {
      ticketListEl.replaceChildren(...nodes);
      return;
    }
    const empty = document.createElement('div');
    empty.className = 'doc-empty';
    const noTickets = tickets.length === 0;
    const dueFiltered = ticketDueFilter !== 'any';
    const activeOnly = ticketFilter === 'active' && !ticketAssigneeFilter && !dueFiltered;
    const title = document.createElement('strong');
    title.textContent = dueFiltered
      ? '没有匹配的工单'
      : noTickets ? '还没有工单' : activeOnly ? '没有活动工单' : '没有匹配的工单';
    empty.append(
      title,
      document.createTextNode(dueFiltered
        ? '没有工单符合当前状态、负责人与截止筛选。调整筛选条件查看其他工单。'
        : noTickets
          ? '点击“新建工单”创建需要负责人和历史的工单；Agent 也可用 room_ticket_create 与 room_ticket_update 创建和更新同一批工单。'
          : activeOnly
            ? '所有工单都已完成或已取消。将状态筛选切换到“全部”查看历史记录。'
            : '没有工单符合当前筛选。调整状态或负责人筛选查看更多工单。'),
    );
    nodes.push(empty);
    ticketListEl.replaceChildren(...nodes);
    return;
  }
  const rows = visible.map((ticket) => {
    const dueState = deriveDueState(ticket.dueAt, ticket.status, now);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ticket-row';
    button.dataset.status = ticket.status;
    button.dataset.priority = ticket.priority;
    button.dataset.due = dueState;
    button.title = `#${ticket.num} ${ticket.title}`;

    const head = document.createElement('span');
    head.className = 'ticket-row-head';
    const num = document.createElement('span');
    num.className = 'ticket-num';
    num.textContent = `#${ticket.num}`;
    const title = document.createElement('span');
    title.className = 'ticket-title';
    title.textContent = ticket.title;
    head.append(num, title, ticketChip(TICKET_STATUS_LABEL[ticket.status] ?? ticket.status, 'status', ticket.status));

    const sub = document.createElement('span');
    sub.className = 'ticket-row-sub';
    sub.append(ticketChip(TICKET_PRIORITY_LABEL[ticket.priority] ?? ticket.priority, 'priority', ticket.priority));
    const assignee = document.createElement('span');
    assignee.className = 'ticket-assignee';
    assignee.textContent = `负责人：${assigneeLabel(ticket.assignee)}`;
    const due = ticketDueElement(ticket, dueState);
    const when = document.createElement('span');
    when.className = 'muted';
    when.textContent = `更新 ${formatDueAt(ticket.updatedAt, false)}`;
    sub.append(assignee, due, when);

    const last = document.createElement('span');
    last.className = 'ticket-row-last';
    last.textContent = ticket.lastEvent
      ? `${ticketActorLabel(ticket.lastEvent.by)}：${ticket.lastEvent.text}`
      : '';

    button.append(head, sub, last);
    button.addEventListener('click', () => { void openTicket(ticket.id); });
    return button;
  });
  ticketListEl.replaceChildren(...nodes, ...rows);
}

async function loadTickets(force = false): Promise<void> {
  const room = selectedRoom();
  if (!room) {
    tickets = [];
    ticketsLoadedFor = null;
    ticketsLoading = false;
    ticketsLoadError = '';
    renderTicketList();
    return;
  }
  if (!force && ticketsLoadedFor === room.id) {
    renderTicketList();
    return;
  }
  if (ticketsLoadedFor !== room.id) {
    tickets = [];
    ticketsLoadError = '';
  }
  ticketsLoading = true;
  renderTicketList();
  try {
    const answer = await service<{
      roomId: string;
      tickets: TicketSummary[];
      counts: { total: number; active: number };
    }>('GET', `/rooms/${encodeURIComponent(room.id)}/tickets`);
    if (selectedId !== room.id) return;
    tickets = answer.tickets;
    ticketsLoadedFor = room.id;
    ticketsLoadError = '';
    ticketsUpdatedAt = tickets.reduce((max, ticket) => Math.max(max, ticket.updatedAt), 0);
    const current = selectedRoom();
    if (current) {
      current.ticketCount = answer.counts.active;
      current.ticketUpdatedAt = ticketsUpdatedAt;
    }
  } catch (error) {
    if (selectedId === room.id) ticketsLoadError = errorMessage(error);
    throw error;
  } finally {
    ticketsLoading = false;
    if (selectedId === room.id) renderTicketList();
  }
}

function refreshTicketsNow(): void {
  if (!selectedRoom() || ticketsLoading) return;
  void loadTickets(true).catch((error) => toastError(error));
}

function renderTicketHistory(events: TicketEvent[]): void {
  if (!events.length) {
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.textContent = '暂无历史记录。';
    ticketHistoryEl.replaceChildren(empty);
    return;
  }
  const shown = events.length > 100 ? events.slice(-100) : events;
  const nodes = shown.map((event) => {
    const row = document.createElement('div');
    row.className = 'ticket-event';
    row.dataset.kind = event.kind;
    const dot = document.createElement('span');
    dot.className = 'ticket-event-dot';
    dot.dataset.kind = event.kind;
    const grow = document.createElement('div');
    grow.className = 'grow';
    const text = document.createElement('div');
    text.className = 'ticket-event-text';
    text.textContent = event.text;
    const meta = document.createElement('div');
    meta.className = 'ticket-event-meta';
    meta.textContent = `${ticketActorLabel(event.by)} · ${formatDueAt(event.ts)}`;
    grow.append(text, meta);
    row.append(dot, grow);
    return row;
  });
  if (events.length > shown.length) {
    const more = document.createElement('div');
    more.className = 'muted';
    more.textContent = `仅显示最近 ${shown.length} 条，共 ${events.length} 条事件。`;
    nodes.unshift(more);
  }
  ticketHistoryEl.replaceChildren(...nodes);
}

function hideTicketDueError(): void {
  ticketDueErrorEl.textContent = '';
  ticketDueErrorEl.classList.add('hidden');
}

function showTicketDueError(message: string): void {
  ticketDueErrorEl.textContent = message;
  ticketDueErrorEl.classList.remove('hidden');
}

function clearTicketDueTimer(): void {
  if (ticketDueTimer != null) {
    window.clearTimeout(ticketDueTimer);
    ticketDueTimer = null;
  }
}

function syncTicketDueControls(): void {
  const view = dueInputValue(ticketDueDraft);
  ticketDueDateEl.value = view.date;
  ticketDueHourEl.value = view.hour;
  updateTicketDueControlStates();
}

function updateTicketDueHelp(): void {
  if (!currentTicket) {
    ticketDueHelpEl.textContent = '';
    return;
  }
  if (ticketDueServer != null && new Date(ticketDueServer).getMinutes() !== 0) {
    ticketDueHelpEl.textContent = dueNonZeroHint(ticketDueServer);
  } else {
    ticketDueHelpEl.textContent = '';
  }
}

function resetTicketDueDraft(ticket: Ticket): void {
  clearTicketDueTimer();
  ticketDueServer = ticket.dueAt ?? null;
  ticketDueDraft = ticketDueServer;
  ticketDueInFlight = false;
  ticketDueLocked = false;
  syncTicketDueControls();
  updateTicketDueHelp();
}

function scheduleTicketDueFlush(): void {
  clearTicketDueTimer();
  ticketDueTimer = window.setTimeout(() => {
    ticketDueTimer = null;
    void flushTicketDue();
  }, 500);
}

function handleTicketDueChange(): void {
  if (!currentTicket || ticketDueLocked) return;
  const rawDate = ticketDueDateEl.value;
  const hour = Number(ticketDueHourEl.value);
  if (!rawDate) {
    ticketDueDraft = null;
  } else {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawDate);
    const result = match
      ? buildLocalDue(Number(match[1]), Number(match[2]), Number(match[3]), hour)
      : { ok: false as const, kind: 'invalid' as DueErrorKind };
    if (!result.ok) {
      const text = dueErrorText(result.kind);
      ticketDueError = text;
      ticketDueErrorFor = currentTicket.id;
      // Keep the invalid input visible with its error; cancel any pending or
      // stale valid draft so blur/Enter cannot submit the last valid hour.
      ticketDueDraft = ticketDueServer;
      showTicketDueError(text);
      clearTicketDueTimer();
      updateTicketDueControlStates();
      ticketDueDateEl.focus();
      return;
    }
    ticketDueDraft = result.dueAt;
  }
  ticketDueError = '';
  ticketDueErrorFor = '';
  hideTicketDueError();
  updateTicketDueHelp();
  syncTicketDueControls();
  if (ticketDueDraft === ticketDueServer) clearTicketDueTimer();
  else scheduleTicketDueFlush();
}

function clearTicketDue(): void {
  if (!currentTicket || ticketDueLocked) return;
  clearTicketDueTimer();
  ticketDueDraft = null;
  ticketDueError = '';
  ticketDueErrorFor = '';
  hideTicketDueError();
  updateTicketDueHelp();
  syncTicketDueControls();
  void flushTicketDue();
}

async function flushTicketDue(): Promise<void> {
  clearTicketDueTimer();
  const ticket = currentTicket;
  const room = selectedRoom();
  if (!ticket || !room || ticketDueLocked || ticketDueInFlight || ticketSaving) return;
  if (ticketDueDraft === ticketDueServer) return;
  const ticketId = ticket.id;
  const sent = ticketDueDraft;
  const seq = ++ticketDueRequestSeq;
  ticketDueInFlight = true;
  updateTicketDueControlStates();
  setNonDueTicketControlsEnabled(false);
  const isCurrent = () => seq === ticketDueRequestSeq
    && selectedId === room.id
    && currentTicket?.id === ticketId;
  try {
    const answer = await service<{ ticket: Ticket }>(
      'PATCH',
      `/rooms/${encodeURIComponent(room.id)}/tickets/${encodeURIComponent(ticketId)}`,
      { dueAt: sent },
    );
    if (seq !== ticketDueRequestSeq) return;
    ticketDueInFlight = false;
    if (isCurrent()) {
      ticketDueServer = answer.ticket.dueAt ?? null;
      ticketDueError = '';
      ticketDueErrorFor = '';
      hideTicketDueError();
      renderTicketDetail(answer.ticket, { preserveDue: true });
      const view = dueInputValue(ticketDueDraft);
      ticketDueDateEl.value = view.date;
      ticketDueHourEl.value = view.hour;
      updateTicketDueControlStates();
    }
    const hasNewerDraft = isCurrent() && ticketDueDraft !== ticketDueServer;
    await Promise.allSettled([loadTickets(true), refreshState()]);
    if (hasNewerDraft && isCurrent() && !ticketDueLocked) void flushTicketDue();
  } catch (error) {
    if (seq !== ticketDueRequestSeq) return;
    ticketDueInFlight = false;
    if (isCurrent()) {
      const text = `保存截止时间失败：${errorMessage(error)}`;
      ticketDueError = text;
      ticketDueErrorFor = ticketId;
      showTicketDueError(text);
      toastError(error);
      clearTicketDueTimer();
      ticketDueDraft = ticketDueServer;
      updateTicketDueControlStates();
      await loadTickets(true).catch(() => undefined);
      if (isCurrent()) await openTicket(ticketId, { keepDueError: true, focusDue: true });
    } else {
      toastError(error);
    }
  } finally {
    if (seq === ticketDueRequestSeq) {
      ticketDueInFlight = false;
      if (currentTicket?.id === ticketId) {
        updateTicketDueControlStates();
        setNonDueTicketControlsEnabled(!ticketSaving);
      }
    }
  }
}

type RenderTicketOptions = { preserveDue?: boolean };

function findTicketDocButton(kind: 'open' | 'unbind', docId: string): HTMLButtonElement | null {
  const selector = kind === 'open' ? '.ticket-doc-open' : '.ticket-doc-unbind';
  for (const button of ticketDocsListEl.querySelectorAll<HTMLButtonElement>(selector)) {
    if (button.dataset.docId === docId) return button;
  }
  return null;
}

function ticketBindCandidates(): Doc[] {
  const ticket = currentTicket;
  if (!ticket || !ticketBindDocs) return [];
  return ticketBindDocs
    .filter((doc) => doc.ticketId !== ticket.id)
    .slice()
    .sort((a, b) => {
      const archivedA = docIsArchived(a) ? 1 : 0;
      const archivedB = docIsArchived(b) ? 1 : 0;
      if (archivedA !== archivedB) return archivedA - archivedB;
      return b.updatedAt - a.updatedAt;
    });
}

function ticketBindOptionLabel(doc: Doc, ticket: Ticket): string {
  let label = `${doc.title} · rev ${doc.rev}`;
  if (docIsArchived(doc)) return `${label} · 已归档`;
  if (doc.ticketId && doc.ticketId !== ticket.id) {
    const other = tickets.find((entry) => entry.id === doc.ticketId);
    const num = doc.ticketNum ?? other?.num ?? null;
    if (num != null) label += ` · 当前 #${num}`;
  }
  return label;
}

function renderTicketBindRow(): void {
  const ticket = currentTicket;
  const visible = ticketBindOpen
    && Boolean(ticket)
    && !ticketDocsLoading
    && !ticketDocsLoadFailed
    && !ticketUnbindSavingId;
  ticketBindRowEl.classList.toggle('hidden', !visible);
  ticketBindRowEl.setAttribute('aria-busy', String(ticketBindLoading || ticketBindSaving));
  ticketBindErrorEl.textContent = ticketBindError;
  ticketBindErrorEl.classList.toggle('hidden', !ticketBindError);
  if (ticketBindDocFilterEl.value !== ticketBindFilter) ticketBindDocFilterEl.value = ticketBindFilter;
  if (!visible || !ticket) return;
  const all = ticketBindCandidates();
  const filtered = all.filter((doc) => docTitleMatches(doc.title, ticketBindFilter));
  const previous = ticketBindDocEl.value;
  const keep = filtered.some((doc) => doc.id === previous) ? previous : '';
  const options: HTMLOptionElement[] = [];
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = '选择要绑定的文档…';
  options.push(placeholder);
  for (const doc of filtered) {
    const option = document.createElement('option');
    option.value = doc.id;
    option.textContent = ticketBindOptionLabel(doc, ticket);
    options.push(option);
  }
  ticketBindDocEl.replaceChildren(...options);
  ticketBindDocEl.value = keep;
  const busy = ticketBindLoading || ticketBindSaving;
  const noCandidates = !ticketBindLoading && ticketBindDocs !== null && all.length === 0;
  const selectDisabled = busy || noCandidates || filtered.length === 0;
  ticketBindDocEl.disabled = selectDisabled;
  ticketBindDocEl.setAttribute('aria-busy', String(busy));
  ticketBindDocFilterEl.disabled = busy;
  if (ticketBindLoading) {
    ticketBindDocHelpEl.textContent = '正在加载…';
  } else if (noCandidates) {
    ticketBindDocHelpEl.textContent = '没有可绑定的文档。';
  } else {
    ticketBindDocHelpEl.textContent = `显示 ${filtered.length} / ${all.length} 篇候选`;
  }
  ticketBindNomatchEl.classList.toggle('hidden', !(!ticketBindLoading && all.length > 0 && filtered.length === 0));
  ticketBindConfirmBtn.disabled = busy || selectDisabled || keep === '';
  ticketBindConfirmBtn.setAttribute('aria-busy', String(ticketBindSaving));
  ticketBindCancelBtn.disabled = ticketBindSaving;
}

function renderTicketDocsSection(): void {
  const loading = ticketDocsLoading;
  const countKnown = !loading && !ticketDocsLoadFailed && ticketDocs !== null;
  ticketDocsCountEl.textContent = countKnown ? `(${ticketDocs!.length})` : '(—)';
  ticketDocsListEl.setAttribute('aria-busy', String(loading || Boolean(ticketUnbindSavingId) || ticketBindSaving));
  const blocked = loading || ticketDocsLoadFailed || !currentTicket;
  ticketBindOpenBtn.disabled = blocked || ticketBindSaving || Boolean(ticketUnbindSavingId);
  ticketBindOpenBtn.setAttribute('aria-expanded', String(ticketBindOpen));
  ticketBindOpenBtn.setAttribute('aria-busy', String(ticketBindLoading));
  let errorText = '';
  if (ticketDocsLoadFailed) errorText = `加载关联文档失败：${ticketDocsError}`;
  else if (ticketDocsError) errorText = ticketDocsError;
  ticketDocsErrorEl.textContent = errorText;
  ticketDocsErrorEl.classList.toggle('hidden', !errorText);
  ticketDocsRetryBtn.classList.toggle('hidden', !ticketDocsLoadFailed);
  ticketDocsRetryBtn.disabled = loading;
  if (loading) {
    const loadingNode = document.createElement('div');
    loadingNode.className = 'ticket-docs-empty';
    loadingNode.textContent = '正在加载…';
    ticketDocsListEl.replaceChildren(loadingNode);
  } else if (ticketDocsLoadFailed || ticketDocs === null) {
    ticketDocsListEl.replaceChildren();
  } else if (ticketDocs.length === 0) {
    const empty = document.createElement('div');
    empty.id = 'ticket-docs-empty';
    empty.className = 'ticket-docs-empty';
    empty.tabIndex = -1;
    const title = document.createElement('strong');
    title.textContent = '还没有关联文档。';
    empty.append(title, document.createTextNode('点击“绑定文档”选择一篇；也可在文档详情的“所属工单”中选择本工单。'));
    ticketDocsListEl.replaceChildren(empty);
  } else {
    const rows = ticketDocs.map((doc) => {
      const pending = ticketUnbindSavingId === doc.id;
      const item = document.createElement('div');
      item.className = 'ticket-doc-item';
      item.setAttribute('role', 'group');
      item.setAttribute('aria-label', doc.title);
      item.dataset.docId = doc.id;
      item.setAttribute('aria-busy', String(pending));

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'ticket-doc-open';
      openBtn.dataset.docId = doc.id;
      openBtn.setAttribute('aria-label', `打开文档 ${doc.title}`);
      openBtn.disabled = pending;
      const titleEl = document.createElement('span');
      titleEl.className = 'ticket-doc-title';
      titleEl.textContent = doc.title;
      const subEl = document.createElement('span');
      subEl.className = 'ticket-doc-sub';
      subEl.append(document.createTextNode(`rev ${doc.rev} · ${formatBytes(doc.bytes)} · 更新 ${formatDueAt(doc.updatedAt, false)}`));
      if (doc.archivedAt != null) {
        subEl.append(document.createTextNode(' '));
        const flag = document.createElement('span');
        flag.className = 'ticket-doc-archived';
        flag.textContent = '已归档';
        subEl.append(flag);
      }
      openBtn.append(titleEl, subEl);
      openBtn.addEventListener('click', () => {
        closeTicket();
        void openDoc(doc.id);
      });

      const unbindBtn = document.createElement('button');
      unbindBtn.type = 'button';
      unbindBtn.className = 'ticket-doc-unbind';
      unbindBtn.dataset.docId = doc.id;
      unbindBtn.setAttribute('aria-label', `解绑 ${doc.title}`);
      unbindBtn.textContent = '解绑';
      unbindBtn.disabled = loading || Boolean(ticketUnbindSavingId) || ticketBindSaving;
      unbindBtn.setAttribute('aria-busy', String(pending));
      unbindBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        void unbindTicketDoc(doc);
      });
      item.append(openBtn, unbindBtn);
      return item;
    });
    ticketDocsListEl.replaceChildren(...rows);
  }
  renderTicketBindRow();
}

async function loadTicketBindDocs(): Promise<void> {
  const room = selectedRoom();
  if (!room) return;
  const seq = ++ticketBindDocsSeq;
  ticketBindLoading = true;
  ticketBindDocs = null;
  ticketBindError = '';
  renderTicketBindRow();
  try {
    const answer = await service<{ roomId: string; docs: Doc[] }>(
      'GET',
      `/rooms/${encodeURIComponent(room.id)}/docs`,
    );
    if (seq !== ticketBindDocsSeq || !ticketBindOpen || !currentTicket) return;
    ticketBindDocs = answer.docs;
    ticketBindLoading = false;
    ticketBindError = '';
    renderTicketBindRow();
  } catch (error) {
    if (seq !== ticketBindDocsSeq || !ticketBindOpen || !currentTicket) return;
    ticketBindDocs = null;
    ticketBindLoading = false;
    ticketBindError = errorMessage(error);
    renderTicketBindRow();
    toastError(error);
  }
}

function closeTicketBindRow(focusOpen = false): void {
  if (ticketBindSaving) return;
  ticketBindDocsSeq += 1;
  ticketBindOpen = false;
  ticketBindLoading = false;
  ticketBindDocs = null;
  ticketBindFilter = '';
  ticketBindError = '';
  ticketBindDocFilterEl.value = '';
  ticketBindRowEl.classList.add('hidden');
  ticketBindOpenBtn.setAttribute('aria-expanded', 'false');
  if (focusOpen) ticketBindOpenBtn.focus();
  renderTicketDocsSection();
}

function toggleTicketBindRow(): void {
  if (!currentTicket || ticketDocsLoading || ticketDocsLoadFailed) return;
  if (ticketBindOpen) {
    closeTicketBindRow(true);
    return;
  }
  ticketBindOpen = true;
  ticketBindFilter = '';
  ticketBindError = '';
  ticketBindDocFilterEl.value = '';
  ticketDocsError = '';
  ticketDocsLoadFailed = false;
  renderTicketDocsSection();
  if (!ticketBindDocEl.disabled) ticketBindDocEl.focus();
  else ticketBindDocFilterEl.focus();
  void loadTicketBindDocs();
}

async function refreshTicketDocsFromServer(ticketId: string): Promise<boolean> {
  const room = selectedRoom();
  if (!room) return false;
  const seq = ++ticketDocsSeq;
  ticketDocsLoading = true;
  ticketDocsError = '';
  ticketDocsLoadFailed = false;
  renderTicketDocsSection();
  try {
    const answer = await service<{ ticket: Ticket }>(
      'GET',
      `/rooms/${encodeURIComponent(room.id)}/tickets/${encodeURIComponent(ticketId)}`,
    );
    if (seq !== ticketDocsSeq || currentTicket?.id !== ticketId) return false;
    ticketDocsLoading = false;
    ticketDocs = Array.isArray(answer.ticket.docs) ? answer.ticket.docs : [];
    ticketDocsError = '';
    ticketDocsLoadFailed = false;
    currentTicket = { ...currentTicket, ...answer.ticket, docs: ticketDocs };
    renderTicketDocsSection();
    return true;
  } catch (error) {
    if (seq !== ticketDocsSeq || currentTicket?.id !== ticketId) return false;
    ticketDocsLoading = false;
    ticketDocs = null;
    ticketDocsError = errorMessage(error);
    ticketDocsLoadFailed = true;
    renderTicketDocsSection();
    return false;
  }
}

function retryTicketDocs(): void {
  if (ticketDocsLoading) return;
  const ticketId = currentTicket?.id ?? ticketDocsTicketId;
  if (!ticketId) return;
  if (!currentTicket) {
    void openTicket(ticketId);
    return;
  }
  void refreshTicketDocsFromServer(ticketId).then((ok) => {
    if (ok && currentTicket?.id === ticketId && !ticketBindOpenBtn.disabled) {
      if (!ticketBindOpenBtn.classList.contains('hidden')) ticketBindOpenBtn.focus();
    }
  });
}

async function submitTicketBind(): Promise<void> {
  const room = selectedRoom();
  const ticket = currentTicket;
  if (!room || !ticket || ticketBindSaving) return;
  const docId = ticketBindDocEl.value;
  if (!docId) return;
  const doc = ticketBindCandidates().find((entry) => entry.id === docId);
  if (!doc) return;
  const terminal = ticket.status === 'done' || ticket.status === 'cancelled';
  ticketBindSaving = true;
  ticketBindError = '';
  renderTicketBindRow();
  const refreshes = Promise.allSettled([loadDocs(true), loadTickets(true), refreshState()]);
  try {
    await service<{ doc: Doc }>(
      'PATCH',
      `/rooms/${encodeURIComponent(room.id)}/docs/${encodeURIComponent(doc.id)}`,
      { ticketId: ticket.id },
    );
    ticketBindSaving = false;
    ticketBindDocsSeq += 1;
    ticketBindOpen = false;
    ticketBindDocs = null;
    ticketBindFilter = '';
    ticketBindDocFilterEl.value = '';
    ticketBindError = '';
    renderTicketDocsSection();
    const docsOk = await refreshTicketDocsFromServer(ticket.id);
    await refreshes;
    if (currentTicket?.id !== ticket.id) return;
    renderTicketDocsSection();
    let message = `已将「${doc.title}」绑定到工单 #${ticket.num}。`;
    if (terminal) message += ' 文档已归档。';
    void host.toast({ kind: 'success', message });
    const newOpen = docsOk ? findTicketDocButton('open', doc.id) : null;
    if (newOpen) newOpen.focus();
    else ticketBindOpenBtn.focus();
  } catch (error) {
    ticketBindSaving = false;
    if (currentTicket?.id !== ticket.id) return;
    ticketBindError = `绑定失败：${errorMessage(error)}`;
    renderTicketBindRow();
    toastError(error);
    if (!ticketBindDocEl.disabled) ticketBindDocEl.focus();
    else if (!ticketBindErrorEl.classList.contains('hidden')) ticketBindErrorEl.focus();
    void loadDocs(true).catch(() => undefined);
    void loadTickets(true).catch(() => undefined);
    void refreshState().catch(() => undefined);
  }
}

async function unbindTicketDoc(doc: TicketBoundDoc): Promise<void> {
  const room = selectedRoom();
  const ticket = currentTicket;
  if (!room || !ticket || ticketUnbindSavingId || ticketBindSaving) return;
  ticketUnbindSavingId = doc.id;
  ticketDocsError = '';
  ticketDocsLoadFailed = false;
  renderTicketDocsSection();
  const index = (ticketDocs ?? []).findIndex((entry) => entry.id === doc.id);
  const nextDocId = index >= 0 ? (ticketDocs ?? [])[index + 1]?.id ?? null : null;
  const refreshes = Promise.allSettled([loadDocs(true), loadTickets(true), refreshState()]);
  try {
    await service(
      'PATCH',
      `/rooms/${encodeURIComponent(room.id)}/docs/${encodeURIComponent(doc.id)}`,
      { ticketId: null },
    );
    ticketUnbindSavingId = '';
    const docsOk = await refreshTicketDocsFromServer(ticket.id);
    await refreshes;
    if (currentTicket?.id !== ticket.id) return;
    renderTicketDocsSection();
    void host.toast({ kind: 'success', message: `已解除「${doc.title}」与工单 #${ticket.num} 的绑定；文档恢复为活动。` });
    if (!docsOk) {
      if (!ticketDocsRetryBtn.classList.contains('hidden')) ticketDocsRetryBtn.focus();
      else ticketDocsErrorEl.focus();
      return;
    }
    const nextOpen = nextDocId ? findTicketDocButton('open', nextDocId) : null;
    if (nextOpen) nextOpen.focus();
    else ticketBindOpenBtn.focus();
  } catch (error) {
    ticketUnbindSavingId = '';
    if (currentTicket?.id !== ticket.id) return;
    const errorText = errorMessage(error);
    toastError(error);
    const docsOk = await refreshTicketDocsFromServer(ticket.id);
    await refreshes;
    if (currentTicket?.id !== ticket.id) return;
    if (docsOk) {
      ticketDocsError = errorText;
      ticketDocsLoadFailed = false;
      renderTicketDocsSection();
      const unbindBtn = findTicketDocButton('unbind', doc.id);
      if (unbindBtn && !unbindBtn.disabled) unbindBtn.focus();
      else ticketDocsErrorEl.focus();
    } else if (!ticketDocsRetryBtn.classList.contains('hidden')) {
      ticketDocsRetryBtn.focus();
    } else {
      ticketDocsErrorEl.focus();
    }
  }
}

function ticketSummaryItem(label: string, value: Node): HTMLDivElement {
  const item = document.createElement('div');
  item.className = 'ticket-summary-item';
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.append(value);
  item.append(dt, dd);
  return item;
}

function renderTicketDetail(ticket: Ticket, options: RenderTicketOptions = {}): void {
  currentTicket = ticket;
  if (Array.isArray(ticket.docs)) {
    ticketDocs = ticket.docs;
    ticketDocsLoading = false;
    ticketDocsLoadFailed = false;
    ticketDocsError = '';
  }
  ticketTitleEl.textContent = `#${ticket.num} ${ticket.title}`;
  const now = Date.now();
  const dueState = deriveDueState(ticket.dueAt, ticket.status, now);
  const summary = document.createElement('dl');
  summary.className = 'ticket-summary';
  summary.append(
    ticketSummaryItem('状态', ticketChip(TICKET_STATUS_LABEL[ticket.status] ?? ticket.status, 'status', ticket.status)),
    ticketSummaryItem('优先级', ticketChip(TICKET_PRIORITY_LABEL[ticket.priority] ?? ticket.priority, 'priority', ticket.priority)),
    ticketSummaryItem('负责人', document.createTextNode(assigneeLabel(ticket.assignee))),
    ticketSummaryItem('截止', ticketDueElement(ticket, dueState, true)),
    ticketSummaryItem('创建者', document.createTextNode(ticketCreatorLabel(ticket.createdBy))),
    ticketSummaryItem('创建时间', document.createTextNode(formatDueAt(ticket.createdAt))),
    ticketSummaryItem('更新时间', document.createTextNode(formatDueAt(ticket.updatedAt))),
  );
  ticketMetaEl.replaceChildren(summary);
  ticketStatusEl.value = ticket.status;
  ticketPriorityEl.value = ticket.priority;
  fillAssigneeSelect(ticketAssigneeEl, ticket.assignee);
  if (!options.preserveDue) {
    if (ticketDueErrorFor !== ticket.id) {
      ticketDueError = '';
      ticketDueErrorFor = '';
    }
    resetTicketDueDraft(ticket);
    if (ticketDueErrorFor === ticket.id && ticketDueError) showTicketDueError(ticketDueError);
    else hideTicketDueError();
  } else {
    updateTicketDueHelp();
    if (ticketDueErrorFor === ticket.id && ticketDueError) showTicketDueError(ticketDueError);
    else hideTicketDueError();
  }
  if (ticket.description.trim()) {
    renderDocBody(ticketDescriptionEl, ticket.description);
  } else {
    const empty = document.createElement('span');
    empty.className = 'muted';
    empty.textContent = '暂无描述。';
    ticketDescriptionEl.replaceChildren(empty);
  }
  renderTicketHistory(ticket.events);
  ticketNoteEl.value = '';
  setTicketControlsEnabled(!ticketSaving);
  if (ticketDueInFlight) setNonDueTicketControlsEnabled(false);
  renderTicketDocsSection();
}

async function openTicket(
  ticketId: string,
  options: { keepDueError?: boolean; focusDue?: boolean } = {},
): Promise<void> {
  const room = selectedRoom();
  if (!room) return;
  const token = ++ticketToken;
  currentTicket = null;
  clearTicketDueTimer();
  ticketDueRequestSeq += 1;
  ticketDueInFlight = false;
  ticketDueServer = null;
  ticketDueDraft = null;
  ticketDueLocked = true;
  ticketDueHelpEl.textContent = '正在加载…';
  ticketDueSavingEl.classList.add('hidden');
  ticketDueDateEl.value = '';
  ticketDueHourEl.value = '18';
  updateTicketDueControlStates();
  if (!options.keepDueError || ticketDueErrorFor !== ticketId) {
    ticketDueError = '';
    ticketDueErrorFor = '';
  }
  if (ticketDueErrorFor === ticketId && ticketDueError) showTicketDueError(ticketDueError);
  else hideTicketDueError();
  ticketDueFocusPending = options.focusDue === true;
  ticketTitleEl.textContent = '工单';
  ticketMetaEl.textContent = '';
  fillAssigneeSelect(ticketAssigneeEl, null);
  ticketDescriptionEl.textContent = '正在加载…';
  ticketHistoryEl.replaceChildren();
  ticketNoteEl.value = '';
  ticketDocsSeq += 1;
  ticketDocsTicketId = ticketId;
  ticketDocs = null;
  ticketDocsLoading = true;
  ticketDocsError = '';
  ticketDocsLoadFailed = false;
  ticketBindDocsSeq += 1;
  ticketBindOpen = false;
  ticketBindDocs = null;
  ticketBindLoading = false;
  ticketBindFilter = '';
  ticketBindSaving = false;
  ticketBindError = '';
  ticketUnbindSavingId = '';
  ticketBindDocFilterEl.value = '';
  renderTicketDocsSection();
  setTicketControlsEnabled(false);
  ticketOverlayEl.classList.remove('hidden');
  try {
    const answer = await service<{ ticket: Ticket }>(
      'GET',
      `/rooms/${encodeURIComponent(room.id)}/tickets/${encodeURIComponent(ticketId)}`,
    );
    if (token !== ticketToken) return;
    ticketDocsSeq += 1;
    ticketDocsLoading = false;
    ticketDocs = Array.isArray(answer.ticket.docs) ? answer.ticket.docs : [];
    ticketDocsError = '';
    ticketDocsLoadFailed = false;
    renderTicketDetail(answer.ticket);
    if (ticketDueFocusPending) {
      ticketDueFocusPending = false;
      ticketDueDateEl.focus();
    }
  } catch (error) {
    if (token !== ticketToken) return;
    ticketDueHelpEl.textContent = '';
    ticketDocsSeq += 1;
    ticketDocsLoading = false;
    ticketDocs = null;
    ticketDocsError = errorMessage(error);
    ticketDocsLoadFailed = true;
    renderTicketDocsSection();
    const block = document.createElement('div');
    block.setAttribute('role', 'alert');
    block.textContent = `加载工单失败：${errorMessage(error)}`;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'secondary';
    retry.textContent = '重试';
    retry.addEventListener('click', () => {
      void openTicket(ticketId, { keepDueError: ticketDueErrorFor === ticketId, focusDue: ticketDueFocusPending });
    });
    ticketDescriptionEl.replaceChildren(block, document.createTextNode(' '), retry);
    toastError(error);
  }
}

function closeTicket(): void {
  ticketToken += 1;
  currentTicket = null;
  clearTicketDueTimer();
  ticketDueRequestSeq += 1;
  ticketDueInFlight = false;
  ticketDueServer = null;
  ticketDueDraft = null;
  ticketDueLocked = true;
  ticketDueError = '';
  ticketDueErrorFor = '';
  ticketDueFocusPending = false;
  ticketDueHelpEl.textContent = '';
  hideTicketDueError();
  ticketDueSavingEl.classList.add('hidden');
  updateTicketDueControlStates();
  ticketDocsSeq += 1;
  ticketBindDocsSeq += 1;
  ticketDocs = null;
  ticketDocsLoading = false;
  ticketDocsError = '';
  ticketDocsLoadFailed = false;
  ticketDocsTicketId = '';
  ticketBindOpen = false;
  ticketBindDocs = null;
  ticketBindLoading = false;
  ticketBindFilter = '';
  ticketBindSaving = false;
  ticketBindError = '';
  ticketUnbindSavingId = '';
  ticketDocsCountEl.textContent = '(—)';
  ticketDocsListEl.replaceChildren();
  ticketDocsListEl.removeAttribute('aria-busy');
  ticketDocsErrorEl.textContent = '';
  ticketDocsErrorEl.classList.add('hidden');
  ticketDocsRetryBtn.classList.add('hidden');
  ticketBindRowEl.classList.add('hidden');
  ticketBindOpenBtn.setAttribute('aria-expanded', 'false');
  ticketBindOpenBtn.disabled = false;
  ticketBindOpenBtn.removeAttribute('aria-busy');
  ticketBindErrorEl.textContent = '';
  ticketBindErrorEl.classList.add('hidden');
  ticketBindDocEl.replaceChildren();
  ticketBindDocEl.disabled = false;
  ticketBindDocFilterEl.value = '';
  ticketBindDocHelpEl.textContent = '';
  ticketBindNomatchEl.classList.add('hidden');
  ticketBindConfirmBtn.disabled = true;
  ticketBindConfirmBtn.removeAttribute('aria-busy');
  ticketBindCancelBtn.disabled = false;
  ticketOverlayEl.classList.add('hidden');
  ticketSaving = false;
  setTicketControlsEnabled(true);
}

async function applyTicketChange(patch: Record<string, string>, toast?: string): Promise<void> {
  const room = selectedRoom();
  const ticket = currentTicket;
  if (!room || !ticket || ticketSaving || ticketDueInFlight) return;
  if (ticketDueDraft !== ticketDueServer) {
    clearTicketDueTimer();
    await flushTicketDue();
    if (ticketSaving || ticketDueInFlight || currentTicket?.id !== ticket.id) return;
  }
  const previousStatus = ticket.status;
  const wasTerminal = previousStatus === 'done' || previousStatus === 'cancelled';
  const boundDocsCount = ticket.docs != null
    ? ticket.docs.length
    : docs.filter((doc) => doc.ticketId === ticket.id).length;
  ticketSaving = true;
  setTicketControlsEnabled(false);
  try {
    const answer = await service<{ ticket: Ticket }>(
      'PATCH',
      `/rooms/${encodeURIComponent(room.id)}/tickets/${encodeURIComponent(ticket.id)}`,
      patch,
    );
    if (currentTicket?.id !== ticket.id) return;
    renderTicketDetail(answer.ticket);
    const nowTerminal = answer.ticket.status === 'done' || answer.ticket.status === 'cancelled';
    let cascadeToast = '';
    if (patch.status && answer.ticket.status !== previousStatus && boundDocsCount > 0) {
      if (nowTerminal && !wasTerminal) {
        cascadeToast = `工单 #${answer.ticket.num} 已结束；${boundDocsCount} 篇关联文档已归档。`;
      } else if (wasTerminal && !nowTerminal) {
        cascadeToast = `工单 #${answer.ticket.num} 已重新打开；${boundDocsCount} 篇关联文档已恢复活动。`;
      }
    }
    const message = cascadeToast || toast || '';
    await loadTickets(true).catch(() => undefined);
    await loadDocs(true).catch(() => undefined);
    await refreshState().catch(() => undefined);
    if (message) void host.toast({ kind: 'success', message });
  } catch (error) {
    toastError(error);
    await loadTickets(true).catch(() => undefined);
    if (currentTicket?.id === ticket.id) await openTicket(ticket.id);
  } finally {
    ticketSaving = false;
    if (currentTicket?.id === ticket.id) setTicketControlsEnabled(true);
  }
}

async function addTicketNote(): Promise<void> {
  const note = ticketNoteEl.value.trim();
  if (!note) {
    ticketNoteEl.focus();
    return;
  }
  await applyTicketChange({ comment: note }, '已为工单添加备注。');
}

function hideTicketEditorDueError(): void {
  ticketEditorDueErrorEl.textContent = '';
  ticketEditorDueErrorEl.classList.add('hidden');
}

function showTicketEditorDueError(message: string): void {
  ticketEditorDueErrorEl.textContent = message;
  ticketEditorDueErrorEl.classList.remove('hidden');
}

function openTicketEditor(): void {
  ticketEditorTitleEl.value = '';
  ticketEditorDescriptionEl.value = '';
  ticketEditorPriorityEl.value = 'normal';
  ticketEditorDueDateEl.value = '';
  ticketEditorDueHourEl.value = '18';
  ticketEditorDueHourEl.disabled = true;
  hideTicketEditorDueError();
  fillEditorAssignees();
  ticketEditorStatusEl.textContent = '指派给 Agent 会唤醒它一次；指派给我（用户）不会唤醒。';
  ticketEditorSaveBtn.disabled = false;
  ticketEditorEl.classList.remove('hidden');
  ticketEditorTitleEl.focus();
}

function closeTicketEditor(): void {
  ticketEditorEl.classList.add('hidden');
  creatingTicket = false;
  ticketEditorSaveBtn.disabled = false;
  hideTicketEditorDueError();
}

async function createTicketFromEditor(): Promise<void> {
  const room = selectedRoom();
  if (!room || creatingTicket) return;
  const title = ticketEditorTitleEl.value.trim();
  if (!title) {
    ticketEditorTitleEl.focus();
    return;
  }
  let dueAt: number | undefined;
  const rawDate = ticketEditorDueDateEl.value;
  if (rawDate) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawDate);
    const result = match
      ? buildLocalDue(Number(match[1]), Number(match[2]), Number(match[3]), Number(ticketEditorDueHourEl.value))
      : { ok: false as const, kind: 'invalid' as DueErrorKind };
    if (!result.ok) {
      showTicketEditorDueError(dueErrorText(result.kind));
      ticketEditorDueDateEl.focus();
      return;
    }
    dueAt = result.dueAt;
  }
  hideTicketEditorDueError();
  creatingTicket = true;
  ticketEditorSaveBtn.disabled = true;
  ticketEditorStatusEl.textContent = '正在创建…';
  try {
    const answer = await service<{ ticket: Ticket }>(
      'POST',
      `/rooms/${encodeURIComponent(room.id)}/tickets`,
      {
        title,
        description: ticketEditorDescriptionEl.value,
        priority: ticketEditorPriorityEl.value,
        assignee: ticketEditorAssigneeEl.value || undefined,
        ...(dueAt !== undefined ? { dueAt } : {}),
      },
    );
    ticketEditorEl.classList.add('hidden');
    await loadTickets(true);
    await refreshState();
    const assignee = answer.ticket.assignee;
    void host.toast({
      kind: 'success',
      message: `已创建 #${answer.ticket.num}「${answer.ticket.title}」${assignee ? `，负责人：${assigneeLabel(assignee)}` : ''}。`,
    });
    await openTicket(answer.ticket.id);
  } catch (error) {
    ticketEditorStatusEl.textContent = errorMessage(error);
    if (dueAt !== undefined) {
      showTicketEditorDueError(ticketEditorStatusEl.textContent);
      ticketEditorDueDateEl.focus();
    }
    toastError(error);
  } finally {
    creatingTicket = false;
    ticketEditorSaveBtn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Remote Hub (P2)
//
// Everything in this section goes through `/hub/admin/*` on the local service.
// The panel never learns the admin token: it only sends it once to the service
// when connecting, and the service keeps it in hub-admin.json. Remote state is
// a separate namespace from the local rooms; switching modes never rewrites
// the local `selectedId` or the local room cache.

function remoteErrorMessage(error: unknown): string {
  const status = (error as { status?: number } | null)?.status;
  const code = (error as { code?: string } | null)?.code;
  const message = error instanceof Error ? error.message : '';
  if (status === 401 || code === 'auth') return 'token 无效或已轮换';
  if (status === 403 || code === 'forbidden') {
    return message ? `Hub 拒绝（403）：${message}` : 'Hub 拒绝（403）';
  }
  if (code === 'tls') return 'TLS 证书校验失败';
  if (code === 'dns') return '无法解析 Hub 域名';
  if (code === 'network') return '无法连接 Hub，检查地址与网络';
  if (status === 504 || code === 'timeout') return '连接超时（10s）';
  return errorMessage(error);
}

function remoteNodeName(nodeId: string): string {
  return remoteNodes.find((node) => node.id === nodeId)?.name ?? nodeId;
}

function remoteInlineError(element: HTMLElement, message: string, tone: 'error' | 'success' | 'warning' = 'error'): void {
  element.textContent = message;
  element.dataset.tone = tone;
  element.classList.remove('hidden');
}

function remoteClearNotice(): void {
  remoteNoticeEl.textContent = '';
  remoteNoticeEl.dataset.tone = '';
  remoteNoticeEl.classList.add('hidden');
}

function showRemoteNotice(message: string, tone: 'error' | 'warning' = 'warning'): void {
  remoteInlineError(remoteNoticeEl, message, tone);
}

function updateRemoteBadge(): void {
  remoteBadgeEl.textContent = remoteInboxPending ? String(remoteInboxPending) : '';
  modeRemoteBtn.setAttribute('aria-label', remoteInboxPending
    ? `远程（${remoteInboxPending} 条待批）`
    : '远程');
}

function remotePlaceLabel(room: RemoteRoom): string {
  return `${remoteNodeName(room.nodeId)} · #${room.name}`;
}

function renderRemoteTopLabel(): void {
  if (!remoteStatus?.configured) {
    remoteTopLabelEl.textContent = '远程 · 未连接';
    return;
  }
  remoteTopLabelEl.textContent = `远程 · ${remoteStatus.name || remoteStatus.url || 'Hub'}`;
}

function applyModeChrome(): void {
  const remote = mode === 'remote';
  modeLocalBtn.classList.toggle('active', !remote);
  modeLocalBtn.setAttribute('aria-pressed', String(!remote));
  modeRemoteBtn.classList.toggle('active', remote);
  modeRemoteBtn.setAttribute('aria-pressed', String(remote));
  roomSelect.classList.toggle('hidden', remote);
  newRoomBtn.classList.toggle('hidden', remote);
  remoteTopLabelEl.classList.toggle('hidden', !remote);
  remoteSettingsOpenBtn.classList.toggle('hidden', !remote);
  remoteViewEl.classList.toggle('hidden', !remote);
  if (!remote) {
    remoteViewEl.classList.add('hidden');
    renderRoomSelect();
    renderHeader();
    if (!selectedId) showEmpty();
    else chatEl.classList.remove('hidden');
    syncReadingSizeEntry();
    return;
  }
  chatEl.classList.add('hidden');
  emptyEl.classList.add('hidden');
  syncReadingSizeEntry();
  renderRemoteTopLabel();
}

function setMode(next: 'local' | 'remote'): void {
  if (mode === next) return;
  localMentionUi?.close();
  remoteMentionUi?.close();
  mode = next;
  applyModeChrome();
  renderRoomList();
  if (next === 'remote') {
    void openRemote();
    return;
  }
  // Local events were paused while the remote surface was shown; refresh the
  // cached room once without touching any remote state.
  void (async () => {
    try {
      await refreshState();
      if (selectedId) await refreshMessages();
    } catch (error) {
      handleStateRefreshFailure(error);
    }
  })();
}

function showRemoteReceipt(text: string, tone: 'success' | 'error' | 'warning', commandId = ''): void {
  if (remoteReceiptTimer) {
    window.clearTimeout(remoteReceiptTimer);
    remoteReceiptTimer = null;
  }
  remoteReceiptCommand = commandId || remoteReceiptCommand;
  remoteReceiptEl.replaceChildren();
  remoteReceiptEl.dataset.tone = tone;
  const label = document.createElement('span');
  label.textContent = text;
  remoteReceiptEl.append(label);
  if (commandId) {
    const code = document.createElement('code');
    code.textContent = commandId;
    remoteReceiptEl.append(code);
  }
  remoteReceiptEl.classList.remove('hidden');
}

function commandStatusLabel(status: RemoteCommand['status']): string {
  return {
    queued: '排队中',
    running: '执行中',
    succeeded: '已送达',
    failed: '失败',
    expired: '已过期（节点未取走）',
    rejected: '被节点拒绝',
  }[status] ?? status;
}

function sleepPanel(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function remoteDetailSignature(): string {
  return JSON.stringify({
    messages: (remoteDetail?.messages ?? []).slice(-4).map((message) => message.id),
    tickets: (remoteDetail?.tickets ?? []).map((ticket) => `${ticket.id}:${ticket.status}:${ticket.updatedAt}`),
    approvals: remoteApprovals.map((approval) => `${approval.id}:${approval.status}:${approval.version}`),
  });
}

async function refreshRemoteAfterWrite(): Promise<void> {
  if (!remoteKey) return;
  const before = remoteDetailSignature();
  // The Hub mirrors the node's write on its next sync tick. Poll a few times
  // so a successful command is not immediately followed by a stale view.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await sleepPanel(attempt === 0 ? 700 : 500);
    await loadRemoteRoom().catch((error) => showRemoteNotice(remoteErrorMessage(error), 'warning'));
    await loadRemoteRoomApprovals().catch(() => undefined);
    if (remoteDetailSignature() !== before) return;
  }
}

async function watchRemoteCommand(
  command: RemoteCommand,
  label: string,
): Promise<RemoteCommand> {
  showRemoteReceipt(`${label} · ${command.id} · ${commandStatusLabel(command.status)}`, 'warning', command.id);
  const deadline = Date.now() + 15_000;
  let latest = command;
  while (Date.now() < deadline) {
    await sleepPanel(700);
    try {
      latest = await service<RemoteCommand>('GET', `/hub/admin/commands/${encodeURIComponent(command.id)}`);
    } catch (error) {
      showRemoteReceipt(`${label}回执读取失败：${remoteErrorMessage(error)}`, 'error', command.id);
      return latest;
    }
    if (latest.status === 'succeeded') {
      showRemoteReceipt(`${label}已送达`, 'success', latest.id);
      // Hub mirrors the node's write on its next sync tick; give it one short
      // beat before re-reading, so the refreshed view is not the pre-write one.
      await sleepPanel(700);
      await refreshRemoteAfterWrite();
      return latest;
    }
    if (latest.status === 'failed' || latest.status === 'expired' || latest.status === 'rejected') {
      const reason = latest.error ? `：${latest.error}` : '';
      showRemoteReceipt(`${label}未送达（${commandStatusLabel(latest.status)}）${reason}`, 'error', latest.id);
      return latest;
    }
    showRemoteReceipt(`${label} · ${latest.id} · ${commandStatusLabel(latest.status)}`, 'warning', latest.id);
  }
  showRemoteReceipt(`${label}已提交，稍后在 Hub 查看`, 'warning', command.id);
  return latest;
}

// --- Remote lists -----------------------------------------------------------

async function loadRemoteInboxCount(): Promise<void> {
  try {
    const answer = await service<{ approvals: RemoteApproval[]; pendingCount: number }>('GET', '/hub/admin/approvals?limit=50');
    remoteInboxPending = answer.pendingCount;
    if (!remoteKey) remoteInbox = answer.approvals;
    updateRemoteBadge();
  } catch {
    // A badge failure must not hide the room list.
  }
}

async function loadRemoteLists(): Promise<void> {
  const [nodes, rooms] = await Promise.all([
    service<{ nodes: RemoteNode[] }>('GET', '/hub/admin/nodes'),
    service<{ rooms: RemoteRoom[] }>('GET', '/hub/admin/rooms'),
  ]);
  remoteNodes = nodes.nodes;
  remoteRooms = rooms.rooms;
  if (remoteRoomsNode && !remoteNodes.some((node) => node.id === remoteRoomsNode)) remoteRoomsNode = '';
  renderRemoteBrowser();
  void loadRemoteInboxCount();
}

async function openRemote(): Promise<void> {
  if (remoteLoading) return;
  remoteLoading = true;
  remoteClearNotice();
  try {
    remoteStatus = await service<RemoteStatus>('GET', '/hub/admin/status');
    renderRemoteTopLabel();
    if (!remoteStatus.configured) {
      remoteNodes = [];
      remoteRooms = [];
      remoteNodeId = '';
      remoteRoomId = '';
      remoteKey = '';
      remoteDetail = null;
      remoteApprovals = [];
      remoteInboxPending = 0;
      updateRemoteBadge();
      remoteBrowserEl.classList.remove('hidden');
      remoteRoomPaneEl.classList.add('hidden');
      renderRemoteBrowser();
      return;
    }
    if (remoteKey && remoteDetail) {
      renderRemoteRoom();
      await loadRemoteRoom();
      await loadRemoteRoomApprovals();
      void loadRemoteLists().catch(() => undefined);
      return;
    }
    await loadRemoteLists();
    remoteBrowserEl.classList.remove('hidden');
    remoteRoomPaneEl.classList.add('hidden');
  } catch (error) {
    showRemoteNotice(remoteErrorMessage(error), 'error');
    renderRemoteBrowser();
  } finally {
    remoteLoading = false;
  }
}

function renderRemoteBrowser(): void {
  const configured = remoteStatus?.configured === true;
  remoteTitleEl.textContent = configured ? `远程 Hub · ${remoteStatus?.name || 'Hub'}` : '远程 Hub';
  const last = remoteStatus?.lastCheckedAt ? `最后检查 ${formatWhen(remoteStatus.lastCheckedAt)}` : '尚未检查';
  remoteSubtitleEl.textContent = configured
    ? `${remoteStatus?.url ?? ''} · ${remoteNodes.length} 节点 · ${remoteRooms.length} 房间 · ${last}`
    : '填写 Hub URL 与 admin token 后连接。远程请求全部经本地 service 代理。';

  remoteNodeListEl.replaceChildren();
  remoteNodeActionsEl.replaceChildren();
  remoteNodeActionsEl.classList.add('hidden');
  if (configured && remoteNodes.length) {
    const all = document.createElement('button');
    all.type = 'button';
    all.className = `remote-node-chip${remoteRoomsNode ? '' : ' active'}`;
    all.textContent = `全部节点 (${remoteRooms.length})`;
    all.addEventListener('click', () => {
      remoteRoomsNode = '';
      renderRemoteBrowser();
    });
    remoteNodeListEl.append(all);
    for (const node of remoteNodes) {
      const chip = document.createElement('button');
      chip.type = 'button';
      const offline = Date.now() - node.lastSeenAt > 60_000;
      chip.className = `remote-node-chip${remoteRoomsNode === node.id ? ' active' : ''}${offline ? ' offline' : ''}`;
      chip.title = `${node.name} · ${node.version || 'unknown version'} · 最后心跳 ${formatWhen(node.lastSeenAt)}`;
      const dot = document.createElement('span');
      dot.className = 'dot';
      const label = document.createElement('span');
      label.textContent = `${node.name} (${node.roomCount})`;
      chip.append(dot, label);
      chip.addEventListener('click', () => {
        remoteRoomsNode = node.id;
        renderRemoteBrowser();
      });
      remoteNodeListEl.append(chip);
    }
  }
  const selectedNode = remoteNodes.find((node) => node.id === remoteRoomsNode);
  if (configured && selectedNode) {
    const label = document.createElement('span');
    label.className = 'muted';
    label.textContent = `${selectedNode.name} · 最后心跳 ${formatWhen(selectedNode.lastSeenAt)}`;
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'link-btn danger';
    revoke.textContent = '撤销节点';
    revoke.title = '撤销 node secret 并停止这个节点的 Hub 同步；节点上的房间不受影响';
    revoke.addEventListener('click', () => confirmRemoteRevoke(selectedNode));
    const actions = document.createElement('div');
    actions.className = 'toolbar-actions';
    actions.append(revoke);
    remoteNodeActionsEl.append(label, actions);
    remoteNodeActionsEl.classList.remove('hidden');
  }

  remoteRoomListEl.replaceChildren();
  if (!configured) {
    const wrap = document.createElement('div');
    wrap.className = 'remote-empty';
    wrap.append(document.createTextNode('还没有连接远程 Hub。打开连接设置填写 URL 与 admin token。'));
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'primary';
    open.textContent = '连接远程 Hub';
    open.style.marginTop = '10px';
    open.addEventListener('click', () => openRemoteSettings());
    wrap.append(document.createElement('br'), open);
    remoteRoomListEl.append(wrap);
    return;
  }
  const rooms = remoteRooms.filter((room) => !remoteRoomsNode || room.nodeId === remoteRoomsNode);
  if (!rooms.length) {
    const empty = document.createElement('div');
    empty.className = 'remote-empty';
    empty.textContent = '这个 Hub 还没有共享房间。节点侧打开「Hub」开关后会出现在这里。';
    remoteRoomListEl.append(empty);
    return;
  }
  for (const room of rooms) {
    const card = document.createElement('div');
    card.className = 'remote-room-card';
    card.dataset.disabled = String(!room.syncEnabled);
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'remote-room-main remote-room-open';
    const name = document.createElement('div');
    name.className = 'remote-room-name';
    name.textContent = `#${room.name}`;
    const sub = document.createElement('div');
    sub.className = 'remote-room-sub';
    const lastText = room.lastMessage ? ` · ${room.lastMessage.text.slice(0, 80)}` : '';
    sub.textContent = `${remoteNodeName(room.nodeId)} · ${room.members.length} 成员 · ${room.messageCount} 消息 · ${room.docCount} 文档 · ${room.ticketCount} 工单${room.syncEnabled ? '' : ' · 只读（同步已关闭）'}${lastText}`;
    main.append(name, sub);
    main.addEventListener('click', () => { void enterRemoteRoom(room); });
    const actions = document.createElement('div');
    actions.className = 'remote-room-actions';
    const purge = document.createElement('button');
    purge.type = 'button';
    purge.className = 'link-btn danger';
    purge.textContent = '清除副本';
    purge.title = room.syncEnabled
      ? '先在节点上关闭房间的 Hub 共享，才能清除 Hub 副本'
      : '删除 Hub 上的存储副本；节点上的房间不受影响';
    purge.disabled = room.syncEnabled;
    purge.addEventListener('click', () => confirmRemotePurge(room));
    actions.append(purge);
    card.append(main, actions);
    remoteRoomListEl.append(card);
  }
}

// --- Remote room ------------------------------------------------------------

function resetRemoteRoomViewState(): void {
  remoteDetailSeq += 1;
  remoteDetailLoading = false;
  remoteDetailError = '';
  remoteDocsError = '';
  remoteDocsRetryDocId = '';
  remoteDocScope = 'active';
  remoteDocQuery = '';
  remoteDocFilterEl.value = 'active';
  remoteDocSearchEl.value = '';
  remoteDocSearchClearEl.classList.add('hidden');
  remoteDocContent = null;
  remoteTicketDetail = null;
  remoteDetailDueDraft = null;
  remoteDetailDueError = '';
  remoteDetailDueErrorTicketId = '';
  remoteDetailDueUi = null;
  remoteDetailSaving = false;
  remoteDetailActionError = '';
  remoteCreateDueError = '';
  remoteCreateError = '';
  remoteCreateSaving = false;
  remoteTicketEditorEl.classList.add('hidden');
  remoteTicketTitleEl.disabled = false;
  remoteTicketDescriptionEl.disabled = false;
  remoteTicketPriorityEl.disabled = false;
  remoteTicketCreateErrorEl.textContent = '';
  remoteTicketCreateErrorEl.classList.add('hidden');
  remoteTicketDetailEl.replaceChildren();
  remoteTicketDetailEl.classList.add('hidden');
  remoteTicketDetailEl.removeAttribute('aria-busy');
  remoteDocDetailEl.replaceChildren();
  remoteDocDetailEl.classList.add('hidden');
  remoteTicketListEl.replaceChildren();
  remoteDocListEl.replaceChildren();
  remoteDocListEl.removeAttribute('aria-busy');
  remoteTicketListEl.removeAttribute('aria-busy');
  remoteTicketDueErrorEl.textContent = '';
  remoteTicketDueErrorEl.classList.add('hidden');
  remoteTicketDueUnsupportedEl.textContent = '';
  remoteTicketDueUnsupportedEl.classList.add('hidden');
  remoteTicketDueDateEl.value = '';
  remoteTicketDueHourEl.value = '18';
  remoteDocCountEl.textContent = '—';
  remoteTicketCountEl.textContent = '—';
  remoteDocsCountsEl.textContent = '—';
  remoteDocsErrorEl.textContent = '';
  remoteDocsErrorEl.classList.add('hidden');
  remoteDocsRetryBtn.classList.add('hidden');
  remoteDocsRetryBtn.disabled = false;
  remoteDocFilterEl.disabled = true;
  remoteDocSearchEl.disabled = true;
  remoteDocSearchClearEl.disabled = true;
  remoteTicketCreateBtn.disabled = false;
  remoteTicketCreateBtn.removeAttribute('aria-busy');
  remoteTicketCancelBtn.disabled = false;
}

async function enterRemoteRoom(room: RemoteRoom): Promise<void> {
  remoteMentionUi?.close();
  remoteNodeId = room.nodeId;
  remoteRoomId = room.roomId;
  remoteKey = `${remoteStatus?.url ?? ''}|${room.nodeId}|${room.roomId}`;
  remoteDetail = null;
  remoteApprovals = [];
  remoteReceiptCommand = '';
  remoteReceiptEl.classList.add('hidden');
  resetRemoteRoomViewState();
  remoteDetailLoading = true;
  remoteDetailError = '';
  remoteBrowserEl.classList.add('hidden');
  remoteRoomPaneEl.classList.remove('hidden');
  remoteRoomNameEl.textContent = `#${room.name}`;
  remoteRoomMetaEl.textContent = remotePlaceLabel(room);
  renderRoomList();
  setRemoteTab('chat');
  renderRemoteDocs();
  renderRemoteTickets();
  await loadRemoteRoom().catch((error) => showRemoteNotice(remoteErrorMessage(error), 'error'));
  await loadRemoteRoomApprovals().catch(() => undefined);
}

function leaveRemoteRoom(): void {
  remoteMentionUi?.close();
  remoteKey = '';
  remoteNodeId = '';
  remoteRoomId = '';
  remoteDetail = null;
  remoteApprovals = [];
  resetRemoteRoomViewState();
  remoteRoomPaneEl.classList.add('hidden');
  remoteBrowserEl.classList.remove('hidden');
  renderRemoteBrowser();
  // Writes in the room change the Hub's summary; refresh the list instead of
  // showing the counts captured when the room was opened.
  void loadRemoteLists().catch(() => undefined);
}

async function loadRemoteRoom(): Promise<void> {
  if (!remoteNodeId || !remoteRoomId) return;
  const key = `${remoteStatus?.url ?? ''}|${remoteNodeId}|${remoteRoomId}`;
  const seq = ++remoteDetailSeq;
  remoteDetailLoading = true;
  remoteDetailError = '';
  remoteDocsError = '';
  remoteDocsRetryDocId = '';
  if (remoteDetail) {
    remoteDocListEl.setAttribute('aria-busy', 'true');
    remoteTicketListEl.setAttribute('aria-busy', 'true');
    renderRemoteDocsErrorState();
  } else {
    renderRemoteDocs();
    renderRemoteTickets();
  }
  try {
    const detail = await service<RemoteRoomDetail>(
      'GET',
      `/hub/admin/rooms/${encodeURIComponent(remoteNodeId)}/${encodeURIComponent(remoteRoomId)}?limit=200`,
    );
    if (seq !== remoteDetailSeq || remoteKey !== key) return;
    remoteDetail = detail;
    remoteDetailLoading = false;
    remoteDetailError = '';
    remoteDocContent = remoteDocContent
      ? { ...remoteDocContent, doc: detail.docs.find((doc) => doc.id === remoteDocContent!.doc.id) ?? remoteDocContent.doc }
      : null;
    renderRemoteRoom();
  } catch (error) {
    if (seq !== remoteDetailSeq || remoteKey !== key) return;
    remoteDetailLoading = false;
    remoteDetailError = errorMessage(error);
    remoteDocsError = `加载文档失败：${remoteDetailError}`;
    remoteDocsRetryDocId = '';
    renderRemoteDocs();
    renderRemoteTickets();
    throw error;
  }
}

async function loadRemoteRoomApprovals(): Promise<void> {
  if (!remoteNodeId || !remoteRoomId) return;
  const answer = await service<{ approvals: RemoteApproval[]; pendingCount: number }>(
    'GET',
    `/hub/admin/rooms/${encodeURIComponent(remoteNodeId)}/${encodeURIComponent(remoteRoomId)}/approvals`,
  );
  remoteApprovals = answer.approvals;
  remoteApprovalCountEl.textContent = String(answer.pendingCount || '');
  if (remoteView === 'approvals') renderRemoteApprovals();
  updateRemoteBadge();
}

function setRemoteTab(next: 'chat' | 'tickets' | 'docs' | 'approvals'): void {
  remoteView = next;
  const tabs: Array<[HTMLButtonElement, HTMLDivElement, string]> = [
    [rtabChatBtn, rviewChatEl, 'chat'],
    [rtabTicketsBtn, rviewTicketsEl, 'tickets'],
    [rtabDocsBtn, rviewDocsEl, 'docs'],
    [rtabApprovalsBtn, rviewApprovalsEl, 'approvals'],
  ];
  for (const [button, pane, name] of tabs) {
    const active = name === next;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
    pane.classList.toggle('hidden', !active);
  }
  if (next === 'tickets') renderRemoteTickets();
  if (next === 'docs') renderRemoteDocs();
  if (next === 'approvals') renderRemoteApprovals();
}

function renderRemoteRoom(): void {
  const detail = remoteDetail;
  if (!detail) return;
  const room = detail.room;
  const detailDocCounts = detail.docCounts ?? computeDocCounts(detail.docs);
  remoteRoomNameEl.textContent = `#${room.name}`;
  remoteRoomMetaEl.textContent = `${remotePlaceLabel(room)} · ${room.members.length} 成员 · ${room.syncEnabled ? '可写' : '只读'}`;
  renderRemoteSignals(room);
  remoteTicketCountEl.textContent = room.ticketCount ? String(room.ticketCount) : '';
  remoteDocCountEl.textContent = String(detailDocCounts.active);
  remoteApprovalCountEl.textContent = String(remoteApprovals.filter((entry) => entry.status === 'pending').length || '');
  remoteInputEl.disabled = !room.syncEnabled || remoteSending;
  remoteSendBtn.disabled = !room.syncEnabled || remoteSending;
  if (remoteInputEl.disabled) remoteMentionUi?.close();
  else if (remoteMentionUi?.isOpen()) remoteMentionUi.refresh();
  remoteHintEl.textContent = room.syncEnabled
    ? '消息经本地 service 代理发送；房间顶部显示命令回执。'
    : 'Hub 上这个房间的同步已关闭，只能阅读。';
  remoteRoomPurgeBtn.disabled = room.syncEnabled;
  remoteRoomPurgeBtn.title = room.syncEnabled
    ? '先在节点上关闭房间的 Hub 共享，才能清除 Hub 副本'
    : '删除 Hub 上的存储副本；节点上的房间不受影响';
  renderRemoteMessages();
  renderRemoteTickets();
  renderRemoteDocs();
  renderRemoteApprovals();
  if (!remoteTicketEditorEl.classList.contains('hidden')) syncRemoteCreateDueUi();
}

function remoteSignalChip(label: string, text: string, tone: string): HTMLSpanElement {
  const chip = document.createElement('span');
  chip.className = 'remote-signal';
  chip.dataset.tone = tone;
  chip.setAttribute('role', 'status');
  const strong = document.createElement('strong');
  strong.textContent = label;
  chip.append(strong, document.createTextNode(` ${text}`));
  return chip;
}

function renderRemoteSignals(room: RemoteRoom): void {
  const nodes: HTMLElement[] = [];
  const quota = room.quota;
  let quotaState = 'unknown';
  if (quota && typeof quota === 'object') {
    const roomQueued = Number(quota.room?.queued?.mentions) || 0;
    const totalQueued = Number(quota.queued?.mentions) || 0;
    const queuedCount = roomQueued || totalQueued;
    let state = 'ok';
    if (quota.hostPrompt?.limited || quota.overallLevel === 'host-limit' || quota.level === 'host-limit') state = 'host-limit';
    else if (quota.level === 'full' || quota.overallLevel === 'full') state = 'full';
    else if (queuedCount > 0) state = 'queued';
    else if (quota.level === 'warn' || quota.overallLevel === 'warn') state = 'warn';
    quotaState = state;
    const tone = state === 'ok' ? 'ok' : state === 'full' || state === 'host-limit' ? 'error' : 'warn';
    const stateLabel = state === 'ok' ? '正常'
      : state === 'warn' ? '预警'
        : state === 'full' ? '已满'
          : state === 'host-limit' ? '唤醒额度已满（限流）'
            : `${queuedCount} 条排队`;
    const host = quota.hostPrompt;
    const roomAgent = quota.room?.agent;
    const agent = quota.pools?.agent;
    const detail = `宿主 ${Number(host?.used) || 0}/${Number(host?.limit) || 0}`
      + ` · 本房 ${Number(roomAgent?.used) || 0}/${Number(roomAgent?.limit) || 0}`
      + ` · 全局 agent ${Number(agent?.used) || 0}/${Number(agent?.limit) || 0}`
      + (queuedCount ? ` · 排队 ${queuedCount}` : '');
    const reason = quota.room?.queued?.reason ?? quota.queued?.reason ?? null;
    const reasonLabel = quotaQueueReasonLabel(reason);
    const retryAt = earliestQuotaRetryAt(quota);
    const needsRetry = state === 'queued' || state === 'host-limit' || queuedCount > 0;
    const retryText = retryAt ? `最早 ${formatClock(retryAt)} 自动重试`
      : needsRetry ? '自动重试时间未同步' : '';
    const parts = [stateLabel, detail];
    if (queuedCount > 0) parts.push(reasonLabel ? `原因 ${reasonLabel}` : '排队原因未同步');
    if (retryText) parts.push(retryText);
    const chip = remoteSignalChip('唤醒额度', parts.join(' · '), tone);
    chip.classList.add('quota-signal');
    chip.dataset.signal = 'quota';
    chip.dataset.state = state;
    chip.title = `只读唤醒额度摘要，来自所属机器同步${retryText ? ` · ${retryText}` : ''}`;
    nodes.push(chip);
  } else {
    const chip = remoteSignalChip('唤醒额度', '未同步', 'neutral');
    chip.classList.add('quota-signal');
    chip.dataset.signal = 'quota';
    chip.dataset.state = 'unknown';
    chip.title = '该机器尚未同步唤醒额度摘要（旧节点或同步暂停）';
    nodes.push(chip);
  }
  const showGuidance = quotaState === 'warn' || quotaState === 'full'
    || quotaState === 'host-limit' || quotaState === 'queued';
  remoteQuotaGuidanceEl.textContent = showGuidance ? QUOTA_GUIDANCE_TEXT : '';
  remoteQuotaGuidanceEl.dataset.state = quotaState;
  remoteQuotaGuidanceEl.classList.toggle('hidden', !showGuidance);
  const leader = room.leaderStatus && typeof room.leaderStatus === 'object'
    ? room.leaderStatus
    : (room.leadHandle ? { handle: room.leadHandle, state: 'unknown', kind: 'unknown', label: '', at: null } : null);
  remoteLeaderDetailEl.replaceChildren();
  let hasLeaderDetail = false;
  if (leader) {
    const reported = leader.state === 'reported';
    const kind = reported ? leader.kind : 'unknown';
    const tone = kind === 'done' ? 'ok'
      : kind === 'waiting' ? 'info'
        : kind === 'needs-decision' ? 'warn'
          : kind === 'blocked' || kind === 'failed' ? 'error' : 'neutral';
    const activity = reported && leader.at ? `最近活动 ${formatClock(leader.at)}` : '';
    const chipText = [`@${leader.handle || ''} · ${reported ? leader.label : '状态未知'}`, activity].filter(Boolean).join(' · ');
    const chip = remoteSignalChip('负责人', chipText, tone);
    chip.classList.add('leader-signal');
    chip.dataset.signal = 'leader';
    chip.dataset.state = reported ? 'reported' : 'unknown';
    chip.dataset.kind = kind;
    chip.title = `只读负责人工作状态摘要（#25 状态行）${reported && leader.at ? ` · ${formatWhen(leader.at)}` : ''}`;
    nodes.push(chip);
    if (reported) {
      const rows: Array<[string, string]> = [];
      if (leader.supplement) rows.push(['补充', leader.supplement]);
      if (leader.progress) rows.push(['进展', leader.progress]);
      if (leader.next) rows.push(['下一步', leader.next]);
      for (const [label, value] of rows) {
        const row = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = label;
        row.append(strong, document.createTextNode(value));
        remoteLeaderDetailEl.append(row);
      }
      hasLeaderDetail = rows.length > 0;
    }
  }
  remoteLeaderDetailEl.classList.toggle('hidden', !hasLeaderDetail);
  remoteRoomSignalsEl.replaceChildren(...nodes);
}

function remoteMessageRow(message: RoomMessage): HTMLElement {
  const row = document.createElement('div');
  const isNotice = message.author.kind === 'system' && message.notice === true;
  row.className = isNotice ? 'remote-message notice' : 'remote-message';
  const head = document.createElement('div');
  head.className = 'remote-message-head';
  const author = document.createElement('span');
  author.className = 'remote-message-author';
  author.textContent = isNotice ? '系统通知' : (message.author.kind === 'system' ? 'system' : `@${message.author.handle}`);
  const time = document.createElement('span');
  time.textContent = formatWhen(message.ts);
  head.append(author, time);
  const body = document.createElement('div');
  body.className = 'remote-message-body';
  body.textContent = message.text;
  row.append(head, body);
  const meta = document.createElement('div');
  meta.className = 'remote-message-meta';
  if (message.topic === 'approval' && message.approvalId) {
    const approval = remoteApprovals.find((entry) => entry.id === message.approvalId);
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'remote-message-chip';
    chip.textContent = approval
      ? `${APPROVAL_KIND_LABEL[approval.kind]} ${APPROVAL_STATUS_LABEL[approval.status]} · 查看`
      : `审批 ${message.approvalId}`;
    chip.addEventListener('click', () => {
      void openApprovalDetail(message.roomId, message.approvalId!, 'card', chip, remoteNodeId);
    });
    meta.append(chip);
  }
  if (message.docRefs?.length) {
    for (const ref of message.docRefs) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'remote-message-chip';
      chip.textContent = `《${ref.title}》rev ${ref.rev}`;
      chip.addEventListener('click', () => { void openRemoteDoc(ref.id); });
      meta.append(chip);
    }
  }
  if (meta.childElementCount) row.append(meta);
  return row;
}

function renderRemoteMessages(): void {
  const detail = remoteDetail;
  if (!detail) return;
  const messages = detail.messages.slice(-200);
  const total = Math.max(0, Number(detail.room.messageCount) || 0);
  const nodes: HTMLElement[] = [];
  if (shouldShowTruncatedHint(messages.length, total)) {
    const hint = document.createElement('div');
    hint.className = 'remote-truncated-hint';
    hint.id = 'remote-messages-truncated';
    hint.setAttribute('role', 'status');
    hint.textContent = `仅显示最近 ${messages.length} 条，共 ${total} 条消息；更早的消息保留在所属机器上。`;
    nodes.push(hint);
  }
  if (!messages.length) {
    const empty = document.createElement('div');
    empty.className = 'remote-empty';
    empty.textContent = 'Hub 上还没有这个房间的消息。';
    nodes.push(empty);
    remoteMessagesEl.replaceChildren(...nodes);
    return;
  }
  nodes.push(...messages.map(remoteMessageRow));
  remoteMessagesEl.replaceChildren(...nodes);
  remoteMessagesEl.scrollTop = remoteMessagesEl.scrollHeight;
}

async function sendRemoteMessage(): Promise<void> {
  remoteMentionUi?.close();
  const text = remoteInputEl.value.trim();
  if (!text || !remoteKey || !remoteDetail?.room.syncEnabled || remoteSending) return;
  remoteSending = true;
  remoteInputEl.disabled = true;
  remoteSendBtn.disabled = true;
  try {
    const command = await service<RemoteCommand>('POST', '/hub/admin/commands', {
      nodeId: remoteNodeId,
      roomId: remoteRoomId,
      type: 'message.post',
      payload: { text },
    });
    remoteInputEl.value = '';
    showRemoteReceipt(`消息已提交 · ${command.id} · ${commandStatusLabel(command.status)}`, 'warning', command.id);
    await watchRemoteCommand(command, '消息');
  } catch (error) {
    showRemoteReceipt(remoteErrorMessage(error), 'error');
  } finally {
    remoteSending = false;
    remoteInputEl.disabled = !(remoteDetail?.room.syncEnabled ?? false);
    remoteSendBtn.disabled = !(remoteDetail?.room.syncEnabled ?? false);
    remoteInputEl.focus();
  }
}

// --- Remote documents -------------------------------------------------------

function renderRemoteDocsErrorState(): void {
  remoteDocsErrorEl.textContent = remoteDocsError;
  remoteDocsErrorEl.classList.toggle('hidden', !remoteDocsError);
  remoteDocsRetryBtn.classList.toggle('hidden', !remoteDocsError);
  remoteDocsRetryBtn.disabled = remoteDetailLoading;
}

function remoteDocTicketLabel(doc: RemoteDoc, detail: RemoteRoomDetail): string | null {
  if (!doc.ticketId) return null;
  const num = doc.ticketNum ?? detail.tickets.find((ticket) => ticket.id === doc.ticketId)?.num ?? null;
  return num != null ? `#${num}` : '已绑定';
}

function clearRemoteDocSearch(focus = true): void {
  remoteDocQuery = '';
  remoteDocSearchEl.value = '';
  renderRemoteDocs();
  if (focus && !remoteDocSearchEl.disabled) remoteDocSearchEl.focus();
}

function retryRemoteDocs(): void {
  if (remoteDetailLoading) return;
  if (remoteDocsRetryDocId) {
    void openRemoteDoc(remoteDocsRetryDocId);
    return;
  }
  void loadRemoteRoom().catch((error) => showRemoteNotice(remoteErrorMessage(error), 'error'));
}

function renderRemoteDocs(): void {
  const detail = remoteDetail;
  const counts = detail ? (detail.docCounts ?? computeDocCounts(detail.docs)) : null;
  remoteDocFilterEl.value = remoteDocScope;
  remoteDocFilterEl.disabled = !detail;
  remoteDocSearchEl.disabled = !detail;
  remoteDocSearchClearEl.disabled = !detail;
  if (!detail) remoteDocCountEl.textContent = '—';
  remoteDocsCountsEl.textContent = counts
    ? `活动文档 ${counts.active} · 已归档 ${counts.archived}`
    : '—';
  remoteDocSearchClearEl.classList.toggle('hidden', !remoteDocQuery.trim());
  remoteDocListEl.setAttribute('aria-busy', String(remoteDetailLoading));
  renderRemoteDocsErrorState();

  remoteDocListEl.replaceChildren();
  if (!detail) {
    if (remoteDetailLoading) {
      const loading = document.createElement('div');
      loading.className = 'remote-empty';
      loading.textContent = '正在加载…';
      remoteDocListEl.append(loading);
    }
    remoteDocDetailEl.replaceChildren();
    remoteDocDetailEl.classList.add('hidden');
    return;
  }

  const filtered = filterDocs(detail.docs, remoteDocScope, remoteDocQuery);
  if (!filtered.length) {
    if (remoteDetailError) {
      // Keep the persistent error + retry visible instead of a stale empty state.
    } else {
      const empty = document.createElement('div');
      empty.className = 'remote-empty';
      const query = remoteDocQuery.trim();
      if (query) {
        const text = document.createElement('div');
        text.textContent = `没有匹配“${query}”的文档。`;
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'link-btn';
        clear.textContent = '清除搜索';
        clear.addEventListener('click', () => clearRemoteDocSearch(true));
        empty.append(text, clear);
      } else if (remoteDocScope === 'archived') {
        empty.textContent = '还没有已归档的文档。';
      } else {
        empty.textContent = 'Hub 上没有这个房间的文档。';
      }
      remoteDocListEl.append(empty);
    }
  } else {
    for (const doc of filtered) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'remote-row';
      const main = document.createElement('div');
      main.className = 'remote-row-main';
      const title = document.createElement('div');
      title.className = 'remote-row-title';
      title.textContent = doc.title;
      const sub = document.createElement('div');
      sub.className = 'remote-row-sub';
      let subText = `rev ${doc.rev} · ${formatBytes(doc.bytes)} · 更新 ${formatWhen(doc.updatedAt)} · @${doc.updatedBy.handle}`;
      const ticketLabel = remoteDocTicketLabel(doc, detail);
      if (ticketLabel) subText += ` · ${ticketLabel}`;
      if (doc.archivedAt != null) subText += ' · 已归档';
      sub.textContent = subText;
      main.append(title, sub);
      row.append(main);
      row.addEventListener('click', () => { void openRemoteDoc(doc.id); });
      remoteDocListEl.append(row);
    }
  }

  remoteDocDetailEl.replaceChildren();
  if (!remoteDocContent) {
    remoteDocDetailEl.classList.add('hidden');
    return;
  }
  const fresh = detail.docs.find((doc) => doc.id === remoteDocContent!.doc.id);
  const doc = fresh ?? remoteDocContent.doc;
  const { content } = remoteDocContent;
  remoteDocDetailEl.classList.remove('hidden');
  const ticketLabel = remoteDocTicketLabel(doc, detail);
  const ticketNum = doc.ticketId
    ? (doc.ticketNum ?? detail.tickets.find((ticket) => ticket.id === doc.ticketId)?.num ?? null)
    : null;
  if (doc.archivedAt != null) {
    const banner = document.createElement('div');
    banner.className = 'remote-archived-banner';
    banner.textContent = `已归档 · ${formatDueAt(doc.archivedAt)}（只读）${ticketNum != null ? ` · 原工单 #${ticketNum}` : ''}`;
    remoteDocDetailEl.append(banner);
  }
  const head = document.createElement('div');
  head.className = 'remote-detail-actions';
  const title = document.createElement('h3');
  title.textContent = doc.title;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'link-btn';
  close.textContent = '关闭';
  close.addEventListener('click', () => {
    remoteDocContent = null;
    remoteDocsError = '';
    remoteDocsRetryDocId = '';
    renderRemoteDocs();
  });
  head.append(title, close);
  const meta = document.createElement('div');
  meta.className = 'remote-row-sub';
  let metaText = `rev ${doc.rev} · ${formatBytes(doc.bytes)} · 更新 ${formatWhen(doc.updatedAt)} · @${doc.updatedBy.handle}`;
  if (ticketLabel) metaText += ` · 所属工单 ${ticketLabel}`;
  meta.textContent = metaText;
  const body = document.createElement('div');
  body.className = 'doc-content';
  renderDocBody(body, content);
  remoteDocDetailEl.append(head, meta, body);
}

async function openRemoteDoc(docId: string): Promise<void> {
  if (!remoteKey) return;
  try {
    const answer = await service<{ doc: RemoteDoc; content: string }>(
      'GET',
      `/hub/admin/rooms/${encodeURIComponent(remoteNodeId)}/${encodeURIComponent(remoteRoomId)}/docs/${encodeURIComponent(docId)}`,
    );
    if (!remoteKey) return;
    remoteDocContent = { doc: answer.doc, content: answer.content };
    remoteDocsError = '';
    remoteDocsRetryDocId = '';
    setRemoteTab('docs');
    renderRemoteDocs();
    remoteDocDetailEl.scrollIntoView({ block: 'nearest' });
  } catch (error) {
    remoteDocsError = `加载文档失败：${remoteErrorMessage(error)}`;
    remoteDocsRetryDocId = docId;
    if (remoteView === 'docs') renderRemoteDocs();
    showRemoteNotice(remoteDocsError, 'error');
  }
}

// --- Remote tickets ---------------------------------------------------------

function remoteTicketRow(ticket: RemoteTicket): HTMLElement {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'remote-row';
  const main = document.createElement('div');
  main.className = 'remote-row-main';
  const title = document.createElement('div');
  title.className = 'remote-row-title';
  title.textContent = `#${ticket.num} ${ticket.title}`;
  const sub = document.createElement('div');
  sub.className = 'remote-row-sub';
  let subText = `${ticket.status} · ${ticket.priority} · ${ticket.assignee ? `@${ticket.assignee.handle}` : '未指派'} · 更新 ${formatWhen(ticket.updatedAt)}`;
  if (ticket.dueAt != null) {
    subText += ` · 截止 ${formatDueAt(ticket.dueAt, false)}`;
    const dueState = deriveDueState(ticket.dueAt, ticket.status, Date.now());
    if (dueState === 'overdue') subText += ' · 已逾期';
    else if (dueState === 'soon') subText += ' · 即将到期';
  }
  sub.textContent = subText;
  main.append(title, sub);
  row.append(main);
  row.addEventListener('click', () => {
    remoteTicketDetail = ticket;
    remoteDetailDueDraft = null;
    remoteDetailDueError = '';
    remoteDetailDueErrorTicketId = '';
    remoteDetailActionError = '';
    renderRemoteTickets();
    remoteTicketDetailEl.scrollIntoView({ block: 'nearest' });
  });
  return row;
}

function remoteTicketDueGate(): RemoteDueGate {
  const detail = remoteDetail;
  if (!detail) return { supported: false, reason: 'offline', message: '' };
  const node = remoteNodes.find((entry) => entry.id === detail.room.nodeId)
    ?? remoteNodes.find((entry) => entry.id === remoteNodeId);
  return remoteDueGate({
    capabilities: detail.hubCapabilities,
    nodeVersion: node?.version ?? null,
    lastSeenAt: node?.lastSeenAt ?? null,
    ticketWrites: typeof detail.ticketWrites === 'boolean' ? detail.ticketWrites : null,
    syncEnabled: detail.room.syncEnabled,
    now: Date.now(),
  });
}

function syncRemoteCreateDueUi(): void {
  const gate = remoteTicketDueGate();
  const supported = gate.supported && Boolean(remoteDetail);
  remoteTicketDueGroupEl.classList.toggle('hidden', !supported);
  remoteTicketDueUnsupportedEl.textContent = supported ? '' : gate.message;
  remoteTicketDueUnsupportedEl.classList.toggle('hidden', supported || !gate.message);
  const rawDate = remoteTicketDueDateEl.value;
  remoteTicketDueDateEl.disabled = !supported || remoteCreateSaving;
  remoteTicketDueHourEl.disabled = !supported || remoteCreateSaving || !rawDate;
  remoteTicketDueHelpEl.textContent = '';
  remoteTicketDueErrorEl.textContent = supported ? remoteCreateDueError : '';
  remoteTicketDueErrorEl.classList.toggle('hidden', !supported || !remoteCreateDueError);
}

function ensureRemoteDetailDueDraft(ticket: RemoteTicket): RemoteDetailDueDraft {
  const initial = dueInputValue(ticket.dueAt ?? null);
  if (!remoteDetailDueDraft || remoteDetailDueDraft.ticketId !== ticket.id) {
    remoteDetailDueDraft = { ticketId: ticket.id, date: initial.date, hour: initial.hour, touched: false };
    remoteDetailDueError = '';
    remoteDetailDueErrorTicketId = '';
  } else if (!remoteDetailDueDraft.touched) {
    remoteDetailDueDraft.date = initial.date;
    remoteDetailDueDraft.hour = initial.hour;
  }
  return remoteDetailDueDraft;
}

function remoteDetailDraftDue(
  draft: RemoteDetailDueDraft,
): { ok: true; dueAt: number | null } | { ok: false; kind: DueErrorKind } {
  if (!draft.date) return { ok: true, dueAt: null };
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(draft.date);
  const hour = Number(draft.hour);
  const result = match
    ? buildLocalDue(Number(match[1]), Number(match[2]), Number(match[3]), hour)
    : { ok: false as const, kind: 'invalid' as DueErrorKind };
  return result.ok ? { ok: true, dueAt: result.dueAt } : { ok: false, kind: result.kind };
}

function syncRemoteDetailDueUi(ticket: RemoteTicket): void {
  const ui = remoteDetailDueUi;
  if (!ui) return;
  const gate = remoteTicketDueGate();
  const draft = ensureRemoteDetailDueDraft(ticket);
  ui.date.value = draft.date;
  ui.hour.value = draft.hour;
  ui.date.disabled = remoteDetailSaving || !gate.supported;
  ui.hour.disabled = remoteDetailSaving || !gate.supported || !draft.date;
  const clearVisible = ticket.dueAt != null || draft.date !== '';
  ui.clear.classList.toggle('hidden', !clearVisible);
  ui.clear.disabled = remoteDetailSaving || !gate.supported;
  ui.help.textContent = ticket.dueAt != null
    && new Date(ticket.dueAt).getMinutes() !== 0
    && !draft.touched
    ? dueNonZeroHint(ticket.dueAt)
    : '';
  const errorText = remoteDetailDueErrorTicketId === ticket.id ? remoteDetailDueError : '';
  ui.error.textContent = errorText;
  ui.error.classList.toggle('hidden', !errorText);
}

function buildRemoteDetailDueSection(ticket: RemoteTicket): HTMLDivElement {
  ensureRemoteDetailDueDraft(ticket);
  const section = document.createElement('div');
  section.className = 'ticket-due-field remote-detail-due-field';
  section.setAttribute('role', 'group');
  section.setAttribute('aria-labelledby', 'remote-detail-due-label');
  section.setAttribute('aria-describedby', 'remote-detail-due-help remote-detail-due-error');
  const label = document.createElement('span');
  label.id = 'remote-detail-due-label';
  label.className = 'field-label';
  label.textContent = '截止';
  const inputs = document.createElement('div');
  inputs.className = 'ticket-due-inputs';
  const dateWrap = document.createElement('div');
  dateWrap.className = 'ticket-due-input';
  const dateLabel = document.createElement('label');
  dateLabel.htmlFor = 'remote-detail-due-date';
  dateLabel.textContent = '截止日期';
  const dateInput = document.createElement('input');
  dateInput.id = 'remote-detail-due-date';
  dateInput.type = 'date';
  dateInput.className = 'search';
  dateInput.min = '2000-01-01';
  dateInput.max = '2099-12-31';
  dateInput.setAttribute('aria-label', '截止日期');
  dateInput.setAttribute('aria-describedby', 'remote-detail-due-help remote-detail-due-error');
  dateWrap.append(dateLabel, dateInput);
  const hourWrap = document.createElement('div');
  hourWrap.className = 'ticket-due-input';
  const hourLabel = document.createElement('label');
  hourLabel.htmlFor = 'remote-detail-due-hour';
  hourLabel.textContent = '截止小时（本地时间）';
  const hourSelect = document.createElement('select');
  hourSelect.id = 'remote-detail-due-hour';
  hourSelect.className = 'search';
  hourSelect.setAttribute('aria-label', '截止小时（本地时间）');
  hourSelect.setAttribute('aria-describedby', 'remote-detail-due-help remote-detail-due-error');
  for (let hour = 0; hour < 24; hour += 1) {
    const option = document.createElement('option');
    option.value = String(hour);
    option.textContent = `${String(hour).padStart(2, '0')}:00`;
    hourSelect.append(option);
  }
  hourWrap.append(hourLabel, hourSelect);
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.id = 'remote-detail-due-clear';
  clear.className = 'secondary';
  clear.textContent = '清除';
  clear.setAttribute('aria-label', '清除截止时间');
  clear.setAttribute('aria-describedby', 'remote-detail-due-help remote-detail-due-error');
  inputs.append(dateWrap, hourWrap, clear);
  const help = document.createElement('p');
  help.id = 'remote-detail-due-help';
  help.className = 'hint';
  const error = document.createElement('p');
  error.id = 'remote-detail-due-error';
  error.className = 'field-error hidden';
  error.setAttribute('role', 'alert');
  error.tabIndex = -1;
  section.append(label, inputs, help, error);
  remoteDetailDueUi = { date: dateInput, hour: hourSelect, clear, help, error };

  const applyDraftChange = (focusDateOnError: boolean): void => {
    const draft = ensureRemoteDetailDueDraft(ticket);
    draft.touched = true;
    remoteDetailDueError = '';
    remoteDetailDueErrorTicketId = '';
    const result = remoteDetailDraftDue(draft);
    if (!result.ok) {
      remoteDetailDueError = dueErrorText(result.kind);
      remoteDetailDueErrorTicketId = ticket.id;
    }
    syncRemoteDetailDueUi(ticket);
    if (!result.ok && focusDateOnError) dateInput.focus();
  };
  dateInput.addEventListener('change', () => {
    const draft = ensureRemoteDetailDueDraft(ticket);
    draft.date = dateInput.value;
    applyDraftChange(true);
  });
  hourSelect.addEventListener('change', () => {
    const draft = ensureRemoteDetailDueDraft(ticket);
    draft.hour = hourSelect.value;
    applyDraftChange(true);
  });
  clear.addEventListener('click', () => {
    const draft = ensureRemoteDetailDueDraft(ticket);
    draft.date = '';
    draft.touched = true;
    remoteDetailDueError = '';
    remoteDetailDueErrorTicketId = '';
    syncRemoteDetailDueUi(ticket);
    dateInput.focus();
  });
  syncRemoteDetailDueUi(ticket);
  return section;
}

function setRemoteDetailBusy(busy: boolean): void {
  remoteTicketDetailEl.setAttribute('aria-busy', String(busy));
  const controls = remoteTicketDetailEl.querySelectorAll<
    HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
  >('button, input, select, textarea');
  for (const control of controls) {
    if (busy) {
      if (!control.disabled) {
        control.dataset.remoteWasEnabled = '1';
        control.disabled = true;
      }
    } else if (control.dataset.remoteWasEnabled === '1') {
      delete control.dataset.remoteWasEnabled;
      control.disabled = false;
    }
  }
  if (!busy && remoteTicketDetail) syncRemoteDetailDueUi(remoteTicketDetail);
}

function renderRemoteTickets(): void {
  const detail = remoteDetail;
  remoteTicketNewBtn.disabled = !detail;
  remoteDetailDueUi = null;
  remoteTicketListEl.setAttribute('aria-busy', String(remoteDetailLoading));
  remoteTicketListEl.replaceChildren();
  if (!detail) {
    if (remoteDetailLoading) {
      const loading = document.createElement('div');
      loading.className = 'remote-empty';
      loading.textContent = '正在加载…';
      remoteTicketListEl.append(loading);
    } else if (remoteDetailError) {
      const block = document.createElement('div');
      block.className = 'doc-error-block';
      block.setAttribute('role', 'alert');
      block.textContent = `加载工单失败：${remoteDetailError}`;
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'secondary';
      retry.textContent = '重试';
      retry.addEventListener('click', () => {
        void loadRemoteRoom().catch((error) => showRemoteNotice(remoteErrorMessage(error), 'error'));
      });
      block.append(document.createTextNode(' '), retry);
      remoteTicketListEl.append(block);
    }
    remoteTicketDetailEl.replaceChildren();
    remoteTicketDetailEl.classList.add('hidden');
    remoteTicketDetailEl.removeAttribute('aria-busy');
    return;
  }
  if (!detail.tickets.length) {
    if (!remoteDetailError) {
      const empty = document.createElement('div');
      empty.className = 'remote-empty';
      empty.textContent = 'Hub 上没有这个房间的工单。';
      remoteTicketListEl.append(empty);
    }
  } else {
    for (const ticket of detail.tickets) remoteTicketListEl.append(remoteTicketRow(ticket));
  }
  if (remoteDetailError) {
    const block = document.createElement('div');
    block.className = 'doc-error-block';
    block.setAttribute('role', 'alert');
    block.textContent = `加载工单失败：${remoteDetailError}`;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'secondary';
    retry.textContent = '重试';
    retry.addEventListener('click', () => {
      void loadRemoteRoom().catch((error) => showRemoteNotice(remoteErrorMessage(error), 'error'));
    });
    block.append(document.createTextNode(' '), retry);
    remoteTicketListEl.append(block);
  }

  remoteTicketDetailEl.replaceChildren();
  let ticket = remoteTicketDetail;
  if (ticket) {
    const fresh = detail.tickets.find((entry) => entry.id === ticket!.id);
    if (fresh) ticket = fresh;
    else ticket = null;
    remoteTicketDetail = ticket;
  }
  if (!ticket) {
    remoteTicketDetailEl.classList.add('hidden');
    remoteTicketDetailEl.removeAttribute('aria-busy');
    return;
  }
  remoteTicketDetailEl.classList.remove('hidden');
  remoteTicketDetailEl.setAttribute('aria-busy', String(remoteDetailSaving));
  const head = document.createElement('div');
  head.className = 'remote-detail-actions';
  const title = document.createElement('h3');
  title.textContent = `#${ticket.num} ${ticket.title}`;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'link-btn';
  close.textContent = '关闭';
  close.addEventListener('click', () => {
    remoteTicketDetail = null;
    remoteDetailDueDraft = null;
    remoteDetailDueError = '';
    remoteDetailDueErrorTicketId = '';
    remoteDetailActionError = '';
    renderRemoteTickets();
  });
  head.append(title, close);
  const meta = document.createElement('div');
  meta.className = 'remote-row-sub';
  meta.textContent = `${ticket.status} · ${ticket.priority} · ${ticket.assignee ? `@${ticket.assignee.handle}` : '未指派'} · 创建 ${formatWhen(ticket.createdAt)}`;
  if (ticket.dueAt != null) {
    meta.append(document.createTextNode(` · 截止 ${formatDueAt(ticket.dueAt)}`));
    const dueState = deriveDueState(ticket.dueAt, ticket.status, Date.now());
    if (dueState === 'overdue' || dueState === 'soon') {
      const badge = document.createElement('span');
      badge.className = 'ticket-due-badge';
      badge.dataset.due = dueState;
      badge.textContent = dueState === 'overdue' ? '已逾期' : '即将到期';
      meta.append(document.createTextNode(' '), badge);
    }
  }
  const body = document.createElement('div');
  body.className = 'doc-content';
  renderDocBody(body, ticket.description || '（没有描述）');
  const gate = remoteTicketDueGate();
  ensureRemoteDetailDueDraft(ticket);
  const dueSection = gate.supported ? buildRemoteDetailDueSection(ticket) : null;
  const actions = document.createElement('div');
  actions.className = 'remote-detail-actions';
  const status = document.createElement('select');
  status.className = 'search ticket-filter';
  status.setAttribute('aria-label', 'Ticket status');
  for (const value of ['open', 'doing', 'blocked', 'done', 'cancelled']) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    if (value === ticket.status) option.selected = true;
    status.append(option);
  }
  const priority = document.createElement('select');
  priority.className = 'search ticket-filter';
  priority.setAttribute('aria-label', 'Ticket priority');
  for (const value of ['low', 'normal', 'high', 'urgent']) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    if (value === ticket.priority) option.selected = true;
    priority.append(option);
  }
  const note = document.createElement('input');
  note.className = 'search';
  note.placeholder = '备注（可选）';
  note.maxLength = 2_000;
  note.setAttribute('aria-label', 'Ticket comment');
  const update = document.createElement('button');
  update.type = 'button';
  update.className = 'primary';
  update.textContent = '提交命令';
  update.addEventListener('click', () => {
    void updateRemoteTicket(ticket, {
      status: status.value,
      priority: priority.value,
      comment: note.value.trim() || undefined,
    });
  });
  actions.append(status, priority, note, update);
  const history = document.createElement('div');
  history.className = 'ticket-history';
  for (const event of ticket.events.slice(-20)) {
    const row = document.createElement('div');
    row.className = 'remote-row-sub';
    row.textContent = `${formatWhen(event.ts)} · @${event.by.handle} · ${event.kind}${event.text ? ` · ${event.text}` : ''}`;
    history.append(row);
  }
  remoteTicketDetailEl.append(head, meta, body);
  if (dueSection) {
    remoteTicketDetailEl.append(dueSection);
  } else if (gate.message) {
    const unsupported = document.createElement('p');
    unsupported.className = 'hint due-unsupported';
    unsupported.textContent = gate.message;
    remoteTicketDetailEl.append(unsupported);
  }
  if (remoteDetailActionError) {
    const actionError = document.createElement('p');
    actionError.id = 'remote-detail-error';
    actionError.className = 'field-error';
    actionError.setAttribute('role', 'alert');
    actionError.tabIndex = -1;
    actionError.textContent = remoteDetailActionError;
    remoteTicketDetailEl.append(actionError);
  }
  remoteTicketDetailEl.append(actions, history);
}

async function updateRemoteTicket(
  ticket: RemoteTicket,
  patch: { status?: string; priority?: string; comment?: string },
): Promise<void> {
  if (!remoteKey || remoteDetailSaving) return;
  const gate = remoteTicketDueGate();
  let dueAtForPayload: number | null | undefined;
  const draft = gate.supported && remoteDetailDueDraft?.ticketId === ticket.id
    ? remoteDetailDueDraft
    : null;
  if (gate.supported && draft && draft.touched) {
    const result = remoteDetailDraftDue(draft);
    if (!result.ok) {
      remoteDetailDueError = dueErrorText(result.kind);
      remoteDetailDueErrorTicketId = ticket.id;
      syncRemoteDetailDueUi(ticket);
      const ui = remoteDetailDueUi;
      if (ui && !ui.date.disabled) ui.date.focus();
      else if (ui) ui.error.focus();
      return;
    }
    remoteDetailDueError = '';
    remoteDetailDueErrorTicketId = '';
    if (result.dueAt !== (ticket.dueAt ?? null)) dueAtForPayload = result.dueAt;
  }
  remoteDetailActionError = '';
  remoteDetailSaving = true;
  setRemoteDetailBusy(true);
  let succeeded = false;
  try {
    const command = await service<RemoteCommand>('POST', '/hub/admin/commands', {
      nodeId: remoteNodeId,
      roomId: remoteRoomId,
      type: 'ticket.update',
      payload: {
        ticketId: ticket.id,
        status: patch.status,
        priority: patch.priority,
        ...(patch.comment ? { comment: patch.comment } : {}),
        ...(dueAtForPayload !== undefined ? { dueAt: dueAtForPayload } : {}),
        expectedUpdatedAt: ticket.updatedAt,
      },
    });
    const latest = await watchRemoteCommand(command, '工单更新');
    succeeded = latest.status === 'succeeded';
    if (succeeded) {
      remoteDetailDueDraft = null;
      remoteDetailDueError = '';
      remoteDetailDueErrorTicketId = '';
      remoteDetailActionError = '';
    } else {
      const reason = latest.error || commandStatusLabel(latest.status);
      if (dueAtForPayload !== undefined) {
        remoteDetailDueError = `保存截止时间失败：${reason}`;
        remoteDetailDueErrorTicketId = ticket.id;
      } else {
        remoteDetailActionError = `更新工单失败：${reason}`;
      }
    }
  } catch (error) {
    const message = remoteErrorMessage(error);
    showRemoteReceipt(message, 'error');
    if (dueAtForPayload !== undefined) {
      remoteDetailDueError = `保存截止时间失败：${message}`;
      remoteDetailDueErrorTicketId = ticket.id;
    } else {
      remoteDetailActionError = `更新工单失败：${message}`;
    }
  } finally {
    remoteDetailSaving = false;
    if (remoteTicketDetail?.id === ticket.id) {
      renderRemoteTickets();
      if (!succeeded) {
        const ui = remoteDetailDueUi;
        if (ui && remoteDetailDueErrorTicketId === ticket.id && remoteDetailDueError) {
          if (!ui.date.disabled) ui.date.focus();
          else ui.error.focus();
        } else {
          remoteTicketDetailEl.querySelector<HTMLElement>('#remote-detail-error')?.focus();
        }
      }
    }
  }
}

function setRemoteCreateBusy(busy: boolean): void {
  remoteTicketTitleEl.disabled = busy;
  remoteTicketDescriptionEl.disabled = busy;
  remoteTicketPriorityEl.disabled = busy;
  remoteTicketCancelBtn.disabled = busy;
  remoteTicketCreateBtn.disabled = busy;
  if (busy) remoteTicketCreateBtn.setAttribute('aria-busy', 'true');
  else remoteTicketCreateBtn.removeAttribute('aria-busy');
}

function syncRemoteCreateErrorUi(): void {
  remoteTicketCreateErrorEl.textContent = remoteCreateError;
  remoteTicketCreateErrorEl.classList.toggle('hidden', !remoteCreateError);
}

function showRemoteTicketEditor(show: boolean): void {
  remoteTicketEditorEl.classList.toggle('hidden', !show);
  remoteCreateError = '';
  syncRemoteCreateErrorUi();
  if (show) {
    remoteTicketTitleEl.value = '';
    remoteTicketDescriptionEl.value = '';
    remoteTicketPriorityEl.value = 'normal';
    remoteTicketDueDateEl.value = '';
    remoteTicketDueHourEl.value = '18';
    remoteCreateDueError = '';
    setRemoteCreateBusy(false);
    syncRemoteCreateDueUi();
    remoteTicketTitleEl.focus();
  } else {
    remoteCreateDueError = '';
    remoteTicketDueErrorEl.textContent = '';
    remoteTicketDueErrorEl.classList.add('hidden');
    remoteTicketDueDateEl.value = '';
    remoteTicketDueHourEl.value = '18';
    setRemoteCreateBusy(false);
    syncRemoteCreateDueUi();
  }
}

async function createRemoteTicket(): Promise<void> {
  if (remoteCreateSaving) return;
  const title = remoteTicketTitleEl.value.trim();
  if (!title) {
    remoteTicketTitleEl.focus();
    return;
  }
  if (!remoteKey) return;
  const gate = remoteTicketDueGate();
  const rawDate = remoteTicketDueDateEl.value;
  let dueAt: number | undefined;
  if (gate.supported && rawDate) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawDate);
    const hour = Number(remoteTicketDueHourEl.value);
    const result = match
      ? buildLocalDue(Number(match[1]), Number(match[2]), Number(match[3]), hour)
      : { ok: false as const, kind: 'invalid' as DueErrorKind };
    if (!result.ok) {
      remoteCreateDueError = dueErrorText(result.kind);
      syncRemoteCreateDueUi();
      remoteTicketDueDateEl.focus();
      return;
    }
    dueAt = result.dueAt;
  }
  remoteCreateError = '';
  syncRemoteCreateErrorUi();
  remoteCreateSaving = true;
  setRemoteCreateBusy(true);
  syncRemoteCreateDueUi();
  let succeeded = false;
  try {
    const payload: Record<string, unknown> = {
      title,
      description: remoteTicketDescriptionEl.value.trim(),
      priority: remoteTicketPriorityEl.value,
    };
    if (gate.supported && dueAt != null) payload.dueAt = dueAt;
    const command = await service<RemoteCommand>('POST', '/hub/admin/commands', {
      nodeId: remoteNodeId,
      roomId: remoteRoomId,
      type: 'ticket.create',
      payload,
    });
    const latest = await watchRemoteCommand(command, '工单创建');
    succeeded = latest.status === 'succeeded';
    if (succeeded) {
      showRemoteTicketEditor(false);
    } else {
      const reason = latest.error || commandStatusLabel(latest.status);
      remoteCreateError = `工单创建失败：${reason}`;
    }
  } catch (error) {
    const message = remoteErrorMessage(error);
    showRemoteReceipt(message, 'error');
    remoteCreateError = `工单创建失败：${message}`;
  } finally {
    remoteCreateSaving = false;
    setRemoteCreateBusy(false);
    if (!remoteTicketEditorEl.classList.contains('hidden')) {
      syncRemoteCreateDueUi();
      syncRemoteCreateErrorUi();
      if (remoteCreateError) remoteTicketCreateErrorEl.focus();
    }
  }
}

// --- Remote approvals -------------------------------------------------------

function renderRemoteApprovals(): void {
  remoteApprovalListEl.replaceChildren();
  if (!remoteApprovals.length) {
    const empty = document.createElement('div');
    empty.className = 'remote-empty';
    empty.textContent = 'Hub 上没有这个房间的审批或质询。';
    remoteApprovalListEl.append(empty);
    return;
  }
  const pending = remoteApprovals.filter((entry) => entry.status === 'pending');
  const settled = remoteApprovals.filter((entry) => entry.status !== 'pending').slice(0, 20);
  if (pending.length) {
    const label = document.createElement('div');
    label.className = 'section-label';
    label.textContent = `待批 ${pending.length}`;
    remoteApprovalListEl.append(label, ...pending.map((entry) => approvalRow(entry)));
  }
  if (settled.length) {
    const label = document.createElement('div');
    label.className = 'section-label';
    label.textContent = '最近已决';
    remoteApprovalListEl.append(label, ...settled.map((entry) => approvalRow(entry)));
  }
  updateApprovalClocks(remoteApprovalListEl);
}

async function submitRemoteApprovalDecision(approval: Approval, value: string, message: string): Promise<void> {
  if (!approvalRemoteNode) {
    approvalDetailStatusEl.textContent = '缺少节点信息，无法提交远程决定。';
    return;
  }
  approvalSaving = true;
  approvalDetailStatusEl.textContent = '提交中…';
  approvalDetailOptionsEl.querySelectorAll('button').forEach((button) => { button.disabled = true; });
  approvalDetailOptionsEl.querySelectorAll('input').forEach((input) => { input.disabled = true; });
  approvalDetailActionsEl.querySelectorAll('button').forEach((button) => { button.disabled = true; });
  approvalNoteEl.disabled = true;
  try {
    const answer = await service<{ command: RemoteCommand; approval: Approval }>(
      'POST',
      `/hub/admin/rooms/${encodeURIComponent(approvalRemoteNode)}/${encodeURIComponent(approval.roomId)}/approvals/${encodeURIComponent(approval.id)}/decide`,
      {
        value,
        ...(message ? { message } : {}),
        decisionId: newApprovalDecisionId(),
        expectedVersion: approval.version,
      },
    );
    approvalNoteEl.value = '';
    approvalDetailStatusEl.textContent = `命令 ${answer.command.id} 已提交，等待节点回执…`;
    const command = await watchRemoteCommand(answer.command, '审批决定');
    if (command.status === 'succeeded') {
      approvalDetailStatusEl.textContent = '节点已记录决定；正在刷新 Hub 副本…';
      await sleepPanel(500);
      await afterApprovalChange(approval.roomId, approval.id);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const mirrored = remoteApprovals.find((entry) => entry.id === approval.id);
        if (mirrored && mirrored.status !== 'pending') break;
        await sleepPanel(800);
        await afterApprovalChange(approval.roomId, approval.id);
      }
      if (approvalDetail?.id === approval.id && approvalDetail.status === 'pending') {
        approvalDetailStatusEl.textContent = '节点已执行，Hub 副本仍待同步；稍后刷新。';
      }
    } else {
      approvalDetailStatusEl.textContent = `未送达（${commandStatusLabel(command.status)}）${command.error ? `：${safePanelText(command.error)}` : ''}`;
      await refreshApprovalDetail();
    }
  } catch (error) {
    approvalDetailStatusEl.textContent = remoteErrorMessage(error);
    showBanner(remoteErrorMessage(error), 'warning');
  } finally {
    approvalSaving = false;
    if (approvalDetail?.id === approval.id) {
      renderApprovalDetail();
      void refreshApprovalDetail();
    }
  }
}

// --- Remote connection settings --------------------------------------------

let remoteDisconnectArmed = false;

function renderRemoteStatusCard(nodeError = ''): void {
  remoteStatusCardEl.replaceChildren();
  const status = remoteStatus;
  if (!status?.configured) {
    remoteStatusCardEl.dataset.state = '';
    const line = document.createElement('div');
    line.className = 'remote-status-line';
    line.textContent = '未连接远程 Hub。';
    remoteStatusCardEl.append(line);
    remoteDisconnectBtn.disabled = true;
    return;
  }
  remoteStatusCardEl.dataset.state = status.healthy === false ? 'error' : 'ok';
  const rows: Array<[string, string]> = [
    ['状态', status.healthy === false ? '不可用' : '已连接'],
    ['名称', status.name || '（未命名）'],
    ['URL', status.url || ''],
    ['节点', nodeError ? `读取失败：${nodeError}` : String(remoteNodes.length)],
    ['最后检查', status.lastCheckedAt ? formatWhen(status.lastCheckedAt) : '尚未请求'],
  ];
  if (status.error && status.healthy === false) rows.push(['错误', remoteErrorMessage({ message: status.error })]);
  for (const [label, value] of rows) {
    const line = document.createElement('div');
    line.className = 'remote-status-line';
    const strong = document.createElement('strong');
    strong.textContent = `${label}:`;
    const text = document.createElement('span');
    text.textContent = value;
    line.append(strong, text);
    remoteStatusCardEl.append(line);
  }
  remoteDisconnectBtn.disabled = false;
}

async function refreshRemoteSettings(): Promise<void> {
  remoteSettingsStatusEl.textContent = '正在读取状态…';
  remoteSettingsStatusEl.dataset.tone = '';
  try {
    remoteStatus = await service<RemoteStatus>('GET', '/hub/admin/status');
    if (remoteStatus.configured) {
      remoteUrlEl.value = remoteStatus.url ?? '';
      remoteNameEl.value = remoteStatus.name ?? '';
      remotePrivateEl.checked = remoteStatus.allowPrivateHttp === true;
    }
    let nodeError = '';
    if (remoteStatus.configured) {
      try {
        const answer = await service<{ nodes: RemoteNode[] }>('GET', '/hub/admin/nodes');
        remoteNodes = answer.nodes;
      } catch (error) {
        nodeError = remoteErrorMessage(error);
      }
    }
    renderRemoteStatusCard(nodeError);
    renderRemoteTopLabel();
    remoteSettingsStatusEl.textContent = '';
  } catch (error) {
    remoteSettingsStatusEl.textContent = remoteErrorMessage(error);
    remoteSettingsStatusEl.dataset.tone = 'error';
  }
}

function openRemoteSettings(): void {
  remoteDisconnectArmed = false;
  remoteDisconnectBtn.textContent = '断开';
  remoteSettingsReplace = '';
  remoteSaveBtn.textContent = '保存并连接';
  remoteSettingsStatusEl.textContent = '';
  remoteSettingsStatusEl.dataset.tone = '';
  remoteTokenEl.value = '';
  remoteSettingsOverlayEl.classList.remove('hidden');
  remoteSettingsCloseBtn.focus();
  void refreshRemoteSettings();
}

function closeRemoteSettings(): void {
  remoteSettingsOverlayEl.classList.add('hidden');
  remoteTokenEl.value = '';
}

function remoteSettingsInput(): { url: string; token: string; name: string; allowPrivateHttp: boolean } {
  return {
    url: remoteUrlEl.value.trim(),
    token: remoteTokenEl.value.trim(),
    name: remoteNameEl.value.trim(),
    allowPrivateHttp: remotePrivateEl.checked,
  };
}

async function testRemoteConnection(): Promise<void> {
  const input = remoteSettingsInput();
  if (!input.url || !input.token) {
    remoteSettingsStatusEl.textContent = '先填写 Hub URL 与 admin token。';
    remoteSettingsStatusEl.dataset.tone = 'error';
    return;
  }
  remoteTestBtn.disabled = true;
  remoteSettingsStatusEl.textContent = '正在测试连接…';
  remoteSettingsStatusEl.dataset.tone = '';
  try {
    const answer = await service<{ ok: true; nodeCount: number }>('POST', '/hub/admin/test', input);
    remoteSettingsStatusEl.textContent = `连接成功 · ${answer.nodeCount} 个节点`;
    remoteSettingsStatusEl.dataset.tone = 'success';
    remoteSettingsReplace = '';
    remoteSaveBtn.textContent = '保存并连接';
  } catch (error) {
    remoteSettingsStatusEl.textContent = remoteErrorMessage(error);
    remoteSettingsStatusEl.dataset.tone = 'error';
  } finally {
    remoteTestBtn.disabled = false;
  }
}

async function saveRemoteConnection(): Promise<void> {
  const input = remoteSettingsInput();
  if (!input.url || !input.token) {
    remoteSettingsStatusEl.textContent = '先填写 Hub URL 与 admin token。';
    remoteSettingsStatusEl.dataset.tone = 'error';
    return;
  }
  if (remoteStatus?.configured && remoteStatus.url !== input.url && remoteSettingsReplace !== input.url) {
    remoteSettingsReplace = input.url;
    remoteSaveBtn.textContent = '确认替换并连接';
    remoteSettingsStatusEl.textContent = `当前连接 ${remoteStatus.url}。再次点击「确认替换并连接」会断开当前 Hub 并保存新的 URL。`;
    remoteSettingsStatusEl.dataset.tone = '';
    return;
  }
  remoteSaveBtn.disabled = true;
  remoteSettingsStatusEl.textContent = '正在验证并保存…';
  remoteSettingsStatusEl.dataset.tone = '';
  try {
    const answer = await service<RemoteStatus & { nodeCount: number }>('POST', '/hub/admin/connect', {
      ...input,
      ...(remoteSettingsReplace === input.url ? { replace: true } : {}),
    });
    remoteStatus = answer;
    remoteTokenEl.value = '';
    remoteSettingsReplace = '';
    remoteSaveBtn.textContent = '保存并连接';
    remoteSettingsStatusEl.textContent = `已连接 · ${answer.nodeCount} 个节点`;
    remoteSettingsStatusEl.dataset.tone = 'success';
    remoteKey = '';
    remoteNodeId = '';
    remoteRoomId = '';
    remoteDetail = null;
    remoteApprovals = [];
    remoteNodes = [];
    remoteRooms = [];
    closeRemoteSettings();
    setMode('remote');
    if (mode === 'remote') {
      mode = 'remote';
      applyModeChrome();
      void openRemote();
    }
  } catch (error) {
    remoteSettingsStatusEl.textContent = remoteErrorMessage(error);
    remoteSettingsStatusEl.dataset.tone = 'error';
  } finally {
    remoteSaveBtn.disabled = false;
  }
}

async function disconnectRemote(): Promise<void> {
  if (!remoteDisconnectArmed) {
    remoteDisconnectArmed = true;
    remoteDisconnectBtn.textContent = '确认断开？';
    return;
  }
  remoteDisconnectArmed = false;
  remoteDisconnectBtn.textContent = '断开';
  remoteDisconnectBtn.disabled = true;
  try {
    await service('POST', '/hub/admin/disconnect', {});
    remoteStatus = { configured: false };
    remoteNodes = [];
    remoteRooms = [];
    remoteNodeId = '';
    remoteRoomId = '';
    remoteKey = '';
    remoteDetail = null;
    remoteApprovals = [];
    remoteInbox = [];
    remoteInboxPending = 0;
    updateRemoteBadge();
    remoteTokenEl.value = '';
    remoteUrlEl.value = '';
    remoteNameEl.value = '';
    remotePrivateEl.checked = false;
    renderRemoteStatusCard();
    renderRemoteTopLabel();
    remoteSettingsStatusEl.textContent = '已断开；本地 token 已删除。服务端 token 仍然有效。';
    remoteSettingsStatusEl.dataset.tone = 'success';
    remoteBrowserEl.classList.remove('hidden');
    remoteRoomPaneEl.classList.add('hidden');
    renderRemoteBrowser();
  } catch (error) {
    remoteSettingsStatusEl.textContent = remoteErrorMessage(error);
    remoteSettingsStatusEl.dataset.tone = 'error';
  } finally {
    remoteDisconnectBtn.disabled = !remoteStatus?.configured;
  }
}

// --- Dangerous remote operations -------------------------------------------

function closeRemoteConfirm(): void {
  remoteConfirmOverlayEl.classList.add('hidden');
  remoteConfirmAction = null;
  remoteConfirmExpected = '';
  remoteConfirmInputEl.value = '';
  remoteConfirmRunBtn.disabled = true;
  remoteConfirmHintEl.textContent = '';
}

function openRemoteConfirm(options: {
  title: string;
  body: string;
  expected: string;
  label: string;
  hint: string;
  run: () => Promise<void>;
}): void {
  remoteConfirmTitleEl.textContent = options.title;
  remoteConfirmBodyEl.textContent = options.body;
  remoteConfirmLabelEl.textContent = options.label;
  remoteConfirmHintEl.textContent = options.hint;
  remoteConfirmInputEl.value = '';
  remoteConfirmRunBtn.disabled = true;
  remoteConfirmAction = options.run;
  remoteConfirmExpected = options.expected;
  remoteConfirmOverlayEl.classList.remove('hidden');
  remoteConfirmInputEl.focus();
}

async function runRemoteConfirm(): Promise<void> {
  if (!remoteConfirmAction || remoteConfirmInputEl.value !== remoteConfirmExpected) return;
  const action = remoteConfirmAction;
  remoteConfirmRunBtn.disabled = true;
  remoteConfirmHintEl.textContent = '执行中…';
  try {
    await action();
    closeRemoteConfirm();
  } catch (error) {
    remoteConfirmHintEl.textContent = remoteErrorMessage(error);
    remoteConfirmRunBtn.disabled = false;
  }
}

function confirmRemoteRevoke(node: RemoteNode): void {
  openRemoteConfirm({
    title: '撤销节点',
    body: `撤销 ${node.name} 的 node secret 并停止它的 Hub 同步。节点上的房间和数据不会被删除。`,
    expected: node.name,
    label: `输入节点名「${node.name}」确认`,
    hint: '这是对远程节点的破坏性操作，输入准确名称后才能继续。',
    run: async () => {
      await service('POST', `/hub/admin/nodes/${encodeURIComponent(node.id)}/revoke`, {});
      showRemoteNotice(`节点 ${node.name} 已撤销。`, 'warning');
      await loadRemoteLists();
    },
  });
}

function confirmRemotePurge(room: RemoteRoom): void {
  openRemoteConfirm({
    title: '清除 Hub 副本',
    body: `删除 Hub 上 #${room.name} 的消息、文档、工单和审批副本。节点上的房间仍是权威，不会被删除。`,
    expected: room.name,
    label: `输入房间名「${room.name}」确认`,
    hint: 'Hub 上这个房间的存储副本会被删除；需要重新共享才能恢复。',
    run: async () => {
      await service('POST', `/hub/admin/rooms/${encodeURIComponent(room.nodeId)}/${encodeURIComponent(room.roomId)}/purge`, {
        confirm: room.roomId,
      });
      showRemoteNotice(`Hub 副本 #${room.name} 已删除。`, 'warning');
      if (remoteKey === `${remoteStatus?.url ?? ''}|${room.nodeId}|${room.roomId}`) leaveRemoteRoom();
      await loadRemoteLists();
    },
  });
}

function scheduleSync(): void {
  if (mode === 'remote') return;
  if (!prefsLoaded || syncTimer) return;
  syncTimer = window.setTimeout(() => {
    syncTimer = null;
    void (async () => {
      try {
        try {
          const loaded = await refreshState();
          if (!loaded && selectedId && selectedId === loadedRoomId) await refreshMessages();
        } catch (error) {
          handleStateRefreshFailure(error);
          return;
        }
        const room = selectedRoom();
        if (room && view === 'docs' && (
          docsLoadedFor !== room.id
          || (room.docCount ?? docs.length) !== docs.length
        )) {
          await loadDocs(true);
        }
        if (room && view === 'chat' && docIndexFor === room.id && (
          (room.docCount ?? docIndex.length) !== docIndex.length
        )) {
          await ensureDocIndex(room.id, true);
        }
        if (room && view === 'tickets' && (
          ticketsLoadedFor !== room.id
          || (room.ticketUpdatedAt ?? ticketsUpdatedAt) !== ticketsUpdatedAt
          || (room.ticketCount ?? tickets.filter(isActiveTicket).length) !== tickets.filter(isActiveTicket).length
        )) {
          await loadTickets(true);
        }
        if (room && (
          roomApprovalsFor !== room.id
          || (room.approvalUpdatedAt ?? 0) !== roomApprovalsUpdatedAt
        )) {
          await loadRoomApprovals(room.id, true);
        }
        if (room && !approvalsOverlayEl.classList.contains('hidden')) {
          await loadApprovalInbox();
        }
      } catch (error) {
        toastError(error);
      }
    })();
  }, 150);
}

async function boot(): Promise<void> {
  const hadState = state !== null;
  installRoomListChrome();
  if (!hadState) showLoading();
  startStatusTicker();
  startSystemStatusPolling();
  try {
    await loadPrefs();
    const loaded = await refreshState();
    if (!loaded && selectedId && selectedId === loadedRoomId) await refreshMessages();
    void loadSessions().catch(() => undefined);
    if (selectedId) inputEl.focus();
  } catch (error) {
    // 0.4.2 H1 (#56): the old English banner + raw exception text is replaced
    // by the Chinese boot-blocked empty state with an error badge. The raw
    // exception only goes to the console.
    console.warn('Agent Rooms: the rooms service did not answer.', error);
    if (hadState) {
      sysServiceUnavailable = true;
      renderSystemStatus();
    } else {
      sysBootBlocked = true;
      sysServiceUnavailable = false;
      showBootUnavailable();
      renderSystemStatus();
    }
  }
  // Remote status is best-effort: an unconfigured Hub must not affect local rooms.
  try {
    remoteStatus = await service<RemoteStatus>('GET', '/hub/admin/status');
    renderRemoteTopLabel();
    if (remoteStatus.configured) void loadRemoteInboxCount();
  } catch {
    remoteStatus = { configured: false };
  }
}

roomSelect.addEventListener('change', () => {
  if (roomSelect.value && roomSelect.value !== selectedId) openRoom(roomSelect.value);
});

newRoomBtn.addEventListener('click', () => {
  const showing = !newRoomForm.classList.contains('hidden');
  newRoomForm.classList.toggle('hidden', showing);
  if (!showing) {
    newRoomName.focus();
    newRoomName.select();
  }
});

emptyNewBtn.addEventListener('click', () => {
  newRoomForm.classList.remove('hidden');
  newRoomName.focus();
});

cancelRoomBtn.addEventListener('click', () => {
  newRoomForm.classList.add('hidden');
  newRoomName.value = '';
});

createRoomBtn.addEventListener('click', () => { void createRoom(); });
newRoomName.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    void createRoom();
  }
  if (event.key === 'Escape') {
    newRoomForm.classList.add('hidden');
    newRoomName.value = '';
  }
});

addAgentBtn.addEventListener('click', () => {
  const room = selectedRoom();
  if (room && !humanLeads(room)) {
    showBanner(addBlockedMessage(room), 'warning');
    return;
  }
  setAddOpen(true);
});
closeOverlayBtn.addEventListener('click', () => setAddOpen(false));
overlayEl.addEventListener('click', (event) => {
  if (event.target === overlayEl) setAddOpen(false);
});
agentSearchEl.addEventListener('input', () => renderAgentList());
agentSearchEl.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') setAddOpen(false);
});

notifyAllEl.addEventListener('change', () => {
  if (!selectedId) return;
  const notify = notifyAllEl.checked ? 'all' : 'mentions';
  void service('PATCH', `/rooms/${encodeURIComponent(selectedId)}`, { notify })
    .then(() => refreshState())
    .catch((error) => {
      notifyAllEl.checked = !notifyAllEl.checked;
      toastError(error);
    });
});

let hubRoomId = '';
let hubBusy = false;

function closeHubOverlay(): void {
  hubRoomId = '';
  hubOverlayEl.classList.add('hidden');
}

async function setRemote(roomId: string, remote: boolean): Promise<void> {
  try {
    await service('PATCH', `/rooms/${encodeURIComponent(roomId)}`, { remote });
    await refreshState();
  } catch (error) {
    remoteRoomEl.checked = !remote;
    toastError(error);
  }
}

remoteRoomEl.addEventListener('change', () => {
  if (!selectedId) return;
  if (!remoteRoomEl.checked) {
    void setRemote(selectedId, false);
    return;
  }
  hubRoomId = selectedId;
  hubOverlayEl.classList.remove('hidden');
  hubShareBtn.focus();
});

hubShareBtn.addEventListener('click', async () => {
  if (!hubRoomId || hubBusy) return;
  hubBusy = true;
  hubShareBtn.disabled = true;
  hubCancelBtn.disabled = true;
  hubShareBtn.textContent = 'Sharing…';
  try {
    await service('PATCH', `/rooms/${encodeURIComponent(hubRoomId)}`, { remote: true });
    closeHubOverlay();
    await refreshState();
  } catch (error) {
    remoteRoomEl.checked = false;
    toastError(error);
  } finally {
    hubBusy = false;
    hubShareBtn.disabled = false;
    hubCancelBtn.disabled = false;
    hubShareBtn.textContent = 'Share room';
  }
});

const cancelShare = (): void => {
  remoteRoomEl.checked = selectedRoom()?.remote === true;
  closeHubOverlay();
};
hubCancelBtn.addEventListener('click', cancelShare);
hubCloseBtn.addEventListener('click', cancelShare);

forYouEl.addEventListener('change', () => {
  forYouOnly = forYouEl.checked;
  if (!selectedId) {
    renderMessages(true);
    return;
  }
  if (forYouOnly && mentionLoadedFor !== selectedId) {
    void loadMentionMessages(selectedId).catch((error) => {
      forYouOnly = false;
      forYouEl.checked = false;
      renderMessages(true);
      toastError(error);
    });
    return;
  }
  renderMessages(true);
});

sendBtn.addEventListener('click', () => { void send(); });
inputEl.addEventListener('input', () => {
  autosize();
  // S2/§6 L398: a B-layer error also clears on "或用户改动后消失" — typing is a
  // user change, so a stale red line must not survive it. The chip keeps its own
  // short red line and retry button, so nothing about the failure is lost.
  hideAttachError(attachErrorRefs);
  // L1: typing also consents to losing the polite failure line; otherwise a
  // retryable failure would sit there for the rest of the session.
  setAttachStatus('', 'clear');
});
localMentionUi = setupMentionAutocomplete({
  key: 'local',
  textarea: inputEl,
  getCandidates: () => localMentionCandidates(selectedRoom()),
  onConfirm: (candidate, trigger) => insertMention(candidate.handle, inputEl, trigger),
});
inputEl.addEventListener('keydown', (event) => {
  if (localMentionUi?.handleKeydown(event)) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    void send();
  }
});

// --- attachment entry points (picker / drag / paste) ----------------------

// `aria-disabled` keeps the button focusable, so Enter/Space are handled here
// instead of relying on the native activation.
attachBtn.addEventListener('click', () => {
  if (isAttachFull()) {
    // An explicit press re-announces the ceiling, and consents to dropping an
    // earlier failure line (L1).
    showAttachNotice(undefined, 'clear');
    return;
  }
  openAttachPicker();
});

function isAttachActivation(event: KeyboardEvent): boolean {
  return event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar';
}

attachBtn.addEventListener('keydown', (event) => {
  if (!isAttachActivation(event)) return;
  event.preventDefault();
  attachBtn.click();
});

// T2: an unhandled drop inside the panel iframe navigates the whole frame to
// the dropped file, so the document always prevents the default; only a drop
// inside `.composer` uploads.
document.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = composerEl.contains(event.target as Node) ? 'copy' : 'none';
});

document.addEventListener('drop', (event) => {
  event.preventDefault();
  const inside = composerEl.contains(event.target as Node);
  const files = inside ? dragFiles(event) : [];
  const decision = dropDecision({ insideComposer: inside, fileCount: files.length, count: pendingAttachments.length });
  updateComposerDrag(event, false);
  if (!inside) return;
  if (decision.overflow) {
    showAttachNotice(undefined, 'clear');
    return;
  }
  if (!decision.upload) return;
  void addAttachmentFiles(files, selectedId);
});

composerEl.addEventListener('dragenter', (event) => {
  event.preventDefault();
  updateComposerDrag(event, true);
});

composerEl.addEventListener('dragover', (event) => {
  event.preventDefault();
  updateComposerDrag(event, true);
});

composerEl.addEventListener('dragleave', (event) => {
  const next = event.relatedTarget as Node | null;
  if (next && composerEl.contains(next)) return;
  updateComposerDrag(event, false);
});

// Paste on the textarea: the default is only suppressed when an image item is
// actually present, so text and rich-text pastes keep their normal behaviour.
inputEl.addEventListener('paste', (event) => {
  const files = pasteFiles(event);
  if (!files.length) return;
  event.preventDefault();
  if (isAttachFull()) {
    showAttachNotice(undefined, 'clear');
    return;
  }
  void addAttachmentFiles(files, selectedId);
});

// Chips and the strip are re-measured when the panel width changes.
window.addEventListener('resize', () => {
  applyAttachmentLayout();
  if (lightboxState) renderLightbox();
});

tabChatBtn.addEventListener('click', () => setView('chat'));
tabTicketsBtn.addEventListener('click', () => setView('tickets'));
tabDocsBtn.addEventListener('click', () => setView('docs'));
newDocBtn.addEventListener('click', () => { void openEditor(null); });
refreshDocsBtn.addEventListener('click', refreshDocsNow);

ticketFilterEl.addEventListener('change', () => {
  ticketFilter = ticketFilterEl.value;
  renderTicketList();
});
ticketAssigneeFilterEl.addEventListener('change', () => {
  ticketAssigneeFilter = ticketAssigneeFilterEl.value;
  renderTicketList();
});
ticketDueFilterEl.addEventListener('change', () => {
  const value = ticketDueFilterEl.value;
  ticketDueFilter = value === 'overdue' || value === 'soon' || value === 'none' ? value : 'any';
  renderTicketList();
});
newTicketBtn.addEventListener('click', openTicketEditor);
refreshTicketsBtn.addEventListener('click', refreshTicketsNow);
ticketCloseBtn.addEventListener('click', closeTicket);
ticketOverlayEl.addEventListener('click', (event) => {
  if (event.target === ticketOverlayEl) closeTicket();
});
ticketBindOpenBtn.addEventListener('click', toggleTicketBindRow);
ticketBindCancelBtn.addEventListener('click', () => closeTicketBindRow(true));
ticketBindDocEl.addEventListener('change', () => {
  ticketBindError = '';
  renderTicketBindRow();
});
ticketBindDocFilterEl.addEventListener('input', () => {
  ticketBindFilter = ticketBindDocFilterEl.value;
  ticketBindError = '';
  renderTicketBindRow();
});
ticketBindConfirmBtn.addEventListener('click', () => { void submitTicketBind(); });
ticketDocsRetryBtn.addEventListener('click', retryTicketDocs);
ticketDueDateEl.addEventListener('change', handleTicketDueChange);
ticketDueHourEl.addEventListener('change', handleTicketDueChange);
ticketDueClearBtn.addEventListener('click', clearTicketDue);
ticketDueGroupEl.addEventListener('focusout', (event) => {
  const next = event.relatedTarget as Node | null;
  if (next && ticketDueGroupEl.contains(next)) return;
  if (ticketDueTimer != null) clearTicketDueTimer();
  void flushTicketDue();
});
for (const control of [ticketDueDateEl, ticketDueHourEl]) {
  control.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    clearTicketDueTimer();
    void flushTicketDue();
  });
}
ticketStatusEl.addEventListener('change', () => {
  void applyTicketChange({ status: ticketStatusEl.value });
});
ticketPriorityEl.addEventListener('change', () => {
  void applyTicketChange({ priority: ticketPriorityEl.value });
});
ticketAssigneeEl.addEventListener('change', () => {
  void applyTicketChange({ assignee: ticketAssigneeEl.value || 'none' });
});
ticketNoteBtn.addEventListener('click', () => { void addTicketNote(); });
ticketNoteEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void addTicketNote();
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    closeTicket();
  }
});

ticketEditorCloseBtn.addEventListener('click', closeTicketEditor);
ticketEditorEl.addEventListener('click', (event) => {
  if (event.target === ticketEditorEl) closeTicketEditor();
});
ticketEditorSaveBtn.addEventListener('click', () => { void createTicketFromEditor(); });
ticketEditorDueDateEl.addEventListener('change', () => {
  ticketEditorDueHourEl.disabled = ticketEditorDueDateEl.value === '';
  if (!ticketEditorDueDateEl.value) ticketEditorDueHourEl.value = '18';
  hideTicketEditorDueError();
});
ticketEditorDueHourEl.addEventListener('change', () => {
  hideTicketEditorDueError();
});
ticketEditorTitleEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    ticketEditorDescriptionEl.focus();
  }
  if (event.key === 'Escape') closeTicketEditor();
});
ticketEditorDescriptionEl.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeTicketEditor();
  }
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void createTicketFromEditor();
  }
});

docCloseBtn.addEventListener('click', closeDoc);
docOverlayEl.addEventListener('click', (event) => {
  if (event.target === docOverlayEl) closeDoc();
});
docEditBtn.addEventListener('click', () => {
  if (currentDoc) void openEditor(currentDoc);
});
docExportBtn.addEventListener('click', () => { void exportCurrentDoc(); });
docDeleteBtn.addEventListener('click', () => { void deleteOpenDoc(); });
docTicketSelectEl.addEventListener('change', () => { void changeDocTicket(); });
docRelationRetryBtn.addEventListener('click', retryDocRelationTickets);
docArchiveToggleBtn.addEventListener('click', () => { void toggleDocArchive(); });
docsScopeActiveBtn.addEventListener('click', () => setDocsScope('active'));
docsScopeArchivedBtn.addEventListener('click', () => setDocsScope('archived'));
docSearchEl.addEventListener('input', () => {
  if (docSearchEl.value === docSearch) return;
  docSearch = docSearchEl.value;
  selectedArchivedIds = new Set();
  renderDocList();
});
docSearchEl.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && docSearch !== '') {
    event.preventDefault();
    event.stopPropagation();
    clearDocSearch(true);
  }
});
docSearchClearBtn.addEventListener('click', () => clearDocSearch(true));
docBulkSelectAllBtn.addEventListener('click', selectAllFilteredArchived);
docBulkDeleteBtn.addEventListener('click', openDocBulkConfirm);
docBulkClearBtn.addEventListener('click', () => {
  selectedArchivedIds = new Set();
  syncDocBulkUi();
});
docBulkCancelBtn.addEventListener('click', closeDocBulkConfirm);
docBulkConfirmBtn.addEventListener('click', () => { void confirmDocBulkDelete(); });
document.addEventListener('keydown', (event) => {
  if (docBulkConfirmEl.classList.contains('hidden')) return;
  if (event.key !== 'Tab') return;
  const focusables = docBulkFocusable();
  if (!focusables.length) {
    event.preventDefault();
    docBulkConfirmBoxEl.focus();
    return;
  }
  const current = document.activeElement;
  const index = focusables.indexOf(current as HTMLElement);
  if (event.shiftKey) {
    if (index <= 0) {
      event.preventDefault();
      focusables[focusables.length - 1].focus();
    }
  } else if (index === -1 || index === focusables.length - 1) {
    event.preventDefault();
    focusables[0].focus();
  }
});

docEditorCloseBtn.addEventListener('click', closeEditor);
docEditorEl.addEventListener('click', (event) => {
  if (event.target === docEditorEl) closeEditor();
});
docEditorSaveBtn.addEventListener('click', () => { void saveDoc(); });
docEditorTicketRetryBtn.addEventListener('click', retryEditorTickets);
docEditorTitleEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    docEditorContentEl.focus();
  }
  if (event.key === 'Escape') closeEditor();
});
docEditorContentEl.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeEditor();
  }
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void saveDoc();
  }
});

approvalsOpenBtn.addEventListener('click', openApprovals);
approvalsCloseBtn.addEventListener('click', closeApprovals);
approvalBackBtn.addEventListener('click', showApprovalInbox);
approvalsRefreshBtn.addEventListener('click', () => {
  if (approvalDetail && !approvalDetailEl.classList.contains('hidden')) {
    void refreshApprovalDetail();
    return;
  }
  void loadApprovalInbox().catch((error) => toastError(error));
});
approvalNoteEl.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeApprovals();
  }
});

// --- Remote Hub wiring ------------------------------------------------------

modeLocalBtn.addEventListener('click', () => setMode('local'));
modeRemoteBtn.addEventListener('click', () => setMode('remote'));
remoteSettingsOpenBtn.addEventListener('click', openRemoteSettings);
remoteSettingsBtn.addEventListener('click', openRemoteSettings);
remoteRefreshBtn.addEventListener('click', () => {
  remoteClearNotice();
  void openRemote().catch((error) => showRemoteNotice(remoteErrorMessage(error), 'error'));
});
remoteBackBtn.addEventListener('click', leaveRemoteRoom);
remoteRoomRefreshBtn.addEventListener('click', () => {
  void (async () => {
    try {
      await loadRemoteRoom();
      await loadRemoteRoomApprovals();
    } catch (error) {
      showRemoteNotice(remoteErrorMessage(error), 'error');
    }
  })();
});
remoteRoomPurgeBtn.addEventListener('click', () => {
  if (remoteDetail) confirmRemotePurge(remoteDetail.room);
});
rtabChatBtn.addEventListener('click', () => setRemoteTab('chat'));
rtabTicketsBtn.addEventListener('click', () => setRemoteTab('tickets'));
rtabDocsBtn.addEventListener('click', () => setRemoteTab('docs'));
rtabApprovalsBtn.addEventListener('click', () => setRemoteTab('approvals'));
remoteSendBtn.addEventListener('click', () => { void sendRemoteMessage(); });
remoteMentionUi = setupMentionAutocomplete({
  key: 'remote',
  textarea: remoteInputEl,
  getCandidates: () => remoteMentionCandidates(remoteDetail?.room ?? null),
  onConfirm: (candidate, trigger) => insertMention(candidate.handle, remoteInputEl, trigger),
});
remoteInputEl.addEventListener('keydown', (event) => {
  if (remoteMentionUi?.handleKeydown(event)) return;
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    void sendRemoteMessage();
  }
  if (event.key === 'Escape') remoteInputEl.blur();
});
remoteTicketRefreshBtn.addEventListener('click', () => {
  void loadRemoteRoom().catch((error) => showRemoteNotice(remoteErrorMessage(error), 'error'));
});
remoteTicketNewBtn.addEventListener('click', () => showRemoteTicketEditor(true));
remoteTicketCancelBtn.addEventListener('click', () => showRemoteTicketEditor(false));
remoteTicketCreateBtn.addEventListener('click', () => { void createRemoteTicket(); });
remoteTicketDueDateEl.addEventListener('change', () => {
  remoteCreateDueError = '';
  syncRemoteCreateDueUi();
});
remoteTicketDueHourEl.addEventListener('change', () => {
  remoteCreateDueError = '';
  syncRemoteCreateDueUi();
});
remoteDocRefreshBtn.addEventListener('click', () => {
  void loadRemoteRoom().catch((error) => showRemoteNotice(remoteErrorMessage(error), 'error'));
});
remoteDocFilterEl.addEventListener('change', () => {
  remoteDocScope = remoteDocFilterEl.value === 'archived' ? 'archived' : 'active';
  renderRemoteDocs();
});
remoteDocSearchEl.addEventListener('input', () => {
  remoteDocQuery = remoteDocSearchEl.value;
  renderRemoteDocs();
});
remoteDocSearchEl.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  clearRemoteDocSearch(true);
});
remoteDocSearchClearEl.addEventListener('click', () => clearRemoteDocSearch(true));
remoteDocsRetryBtn.addEventListener('click', retryRemoteDocs);
remoteApprovalRefreshBtn.addEventListener('click', () => {
  void loadRemoteRoomApprovals().catch((error) => showRemoteNotice(remoteErrorMessage(error), 'error'));
});
remoteInboxOpenBtn.addEventListener('click', openApprovals);
remoteSettingsCloseBtn.addEventListener('click', closeRemoteSettings);
remoteSettingsOverlayEl.addEventListener('click', (event) => {
  if (event.target === remoteSettingsOverlayEl) closeRemoteSettings();
});
remoteTestBtn.addEventListener('click', () => { void testRemoteConnection(); });
remoteSaveBtn.addEventListener('click', () => { void saveRemoteConnection(); });
remoteDisconnectBtn.addEventListener('click', () => { void disconnectRemote(); });
remoteTokenEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    void saveRemoteConnection();
  }
});
remoteConfirmRunBtn.addEventListener('click', () => { void runRemoteConfirm(); });
remoteConfirmCancelBtn.addEventListener('click', closeRemoteConfirm);
remoteConfirmCloseBtn.addEventListener('click', closeRemoteConfirm);
remoteConfirmOverlayEl.addEventListener('click', (event) => {
  if (event.target === remoteConfirmOverlayEl) closeRemoteConfirm();
});
remoteConfirmInputEl.addEventListener('input', () => {
  remoteConfirmRunBtn.disabled = remoteConfirmInputEl.value !== remoteConfirmExpected;
});
remoteConfirmInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !remoteConfirmRunBtn.disabled) {
    event.preventDefault();
    void runRemoteConfirm();
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  void (async () => {
    if (mode === 'remote') {
      try {
        if (!remoteStatus?.configured) return;
        if (remoteKey) {
          await loadRemoteRoom();
          await loadRemoteRoomApprovals();
        } else {
          await loadRemoteLists();
        }
      } catch (error) {
        toastError(error);
      }
      return;
    }
    try {
      const loaded = await refreshState();
      if (!loaded && selectedId && selectedId === loadedRoomId) await refreshMessages();
      void loadSessions(true).catch(() => undefined);
    } catch (error) {
      handleStateRefreshFailure(error);
    }
  })();
});

host.onServiceEvent(({ topic, data }) => {
  if (topic === 'message' || topic === 'rooms-changed' || topic === 'tickets-changed' || topic === 'approvals-changed') {
    if (topic === 'approvals-changed' && !approvalsOverlayEl.classList.contains('hidden') && approvalDetail) {
      void refreshApprovalDetail();
    }
    scheduleSync();
    return;
  }
  if (topic === 'wake-skipped') {
    const payload = data as {
      reason?: unknown;
      kind?: unknown;
      resetAt?: unknown;
      nextAt?: unknown;
      hostPrompt?: { used?: unknown; limit?: unknown } | null;
      queued?: unknown;
      rooms?: unknown;
      sessions?: unknown;
      roomId?: unknown;
      sessionId?: unknown;
    } | null;
    recordWakeReason(payload);
    const rawReset = Number(payload?.nextAt ?? payload?.resetAt);
    const resetAt = Number.isFinite(rawReset) && rawReset > 0 ? formatWakeClock(rawReset) : '';
    const when = resetAt || '稍后';
    const queued = Number(payload?.queued) || 0;
    const reason = typeof payload?.reason === 'string' ? payload.reason : '';
    const pool = payload?.kind === 'human' ? 'human' : payload?.kind === 'force' ? 'force' : 'agent';
    if (reason === 'host-limit') {
      const live = hostPromptView();
      const used = Number(payload?.hostPrompt?.used ?? live?.used ?? 0) || 0;
      const limit = Number(payload?.hostPrompt?.limit ?? live?.limit ?? 0) || hostPromptLimit();
      showBanner(hostLimitBannerText(queued, used, limit, when), 'warning');
    } else if (reason === 'room-budget') {
      showBanner(wakeSkippedRoomBudgetText(queued, when), 'warning');
    } else if (reason === 'agent-budget' || reason === 'human-budget' || reason === 'force-budget') {
      showBanner(wakeSkippedPoolBudgetText(pool, queued, when), 'warning');
    } else if (reason === 'recipient-limit') {
      showBanner(wakeSkippedRecipientLimitText(12, queued), 'warning');
    } else {
      showBanner(`${pool} 池已满，${queued} 条提及已排队${resetAt ? `到 ${resetAt}` : ''}，不是已送达。`, 'warning');
    }
    scheduleSync();
    return;
  }
  if (topic === 'wake-unconfirmed') {
    const payload = data as { queued?: unknown } | null;
    const queued = Number(payload?.queued) || 0;
    showBanner(wakeUnconfirmedBannerText(queued, WAKE_RECEIPT_TIMEOUT_S), 'warning');
    scheduleSync();
    return;
  }
  if (topic === 'wake-failed') {
    const payload = data as { message?: unknown; retrying?: unknown; manual?: unknown; reason?: unknown } | null;
    if (payload?.manual === true) {
      // The click that asked for this wake already shows the failure inline.
      scheduleSync();
      return;
    }
    const reason = payload?.message ? String(payload.message) : '目标会话未能连接';
    showBanner(wakeFailedBannerText(reason, payload?.retrying === true), 'warning');
    scheduleSync();
  }
});

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  if (mounted) return;
  mounted = true;
  void boot();
});

// The overlay starts hidden; make sure Escape also closes the new-room form.
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!docBulkConfirmEl.classList.contains('hidden')) {
    event.preventDefault();
    if (!docBulkInFlight) closeDocBulkConfirm();
    return;
  }
  if (sysPopoverOpen) {
    event.preventDefault();
    closeSysPopover(true);
    return;
  }
  if (readingSizeOpen) {
    event.preventDefault();
    closeReadingSizePopover(true);
    return;
  }
  if (quotaDetailOpen) {
    closeQuotaDetails();
    return;
  }
  if (statusDetail) {
    closeStatusDetail();
    return;
  }
  if (!remoteConfirmOverlayEl.classList.contains('hidden')) {
    closeRemoteConfirm();
    return;
  }
  if (!remoteSettingsOverlayEl.classList.contains('hidden')) {
    closeRemoteSettings();
    return;
  }
  if (!approvalsOverlayEl.classList.contains('hidden')) {
    closeApprovals();
    return;
  }
  if (!ticketEditorEl.classList.contains('hidden')) {
    closeTicketEditor();
    return;
  }
  if (!ticketOverlayEl.classList.contains('hidden')) {
    closeTicket();
    return;
  }
  if (!docEditorEl.classList.contains('hidden')) {
    closeEditor();
    return;
  }
  // The image lightbox sits above every other overlay (z 30), so it closes
  // before the doc overlay and before the add-agent overlay.
  if (!lightboxEl.classList.contains('hidden')) {
    event.preventDefault();
    closeLightbox(true);
    return;
  }
  if (!docOverlayEl.classList.contains('hidden')) {
    closeDoc();
    return;
  }
  if (!overlayEl.classList.contains('hidden')) {
    setAddOpen(false);
    return;
  }
  if (!newRoomForm.classList.contains('hidden')) {
    newRoomForm.classList.add('hidden');
    newRoomName.value = '';
  }
});

// Keep the composer disabled until the first room loads.
setComposerEnabled(false);
autosize();
