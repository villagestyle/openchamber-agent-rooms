import { connectHost, type GuestSessionRecord } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';
import './styles.css';

type Author = { kind: 'agent' | 'user' | 'system'; sessionId?: string; handle: string };
type DocRef = { id: string; title: string; rev: number; bytes: number };
type RoomMessage = {
  id: string;
  ts: number;
  author: Author;
  text: string;
  mentions: string[];
  docRefs?: DocRef[];
  topic?: string;
  approvalId?: string;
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
  ticketCount?: number;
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
};
type TicketStatus = 'open' | 'doing' | 'blocked' | 'done' | 'cancelled';
type TicketPriority = 'low' | 'normal' | 'high' | 'urgent';
type TicketEvent = { ts: number; kind: string; by: DocAuthor; text: string };
type TicketSummary = {
  id: string;
  roomId: string;
  num: number;
  title: string;
  status: TicketStatus;
  priority: TicketPriority;
  assignee: { sessionId: string | null; handle: string } | null;
  createdBy: DocAuthor;
  createdAt: number;
  updatedAt: number;
  eventCount: number;
  lastEvent: TicketEvent | null;
};
type Ticket = TicketSummary & { description: string; events: TicketEvent[] };
type ApprovalKind = 'approval' | 'inquiry';
type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'answered' | 'expired' | 'cancelled';
type ApprovalOption = { value: string; label: string };
type ApprovalRequester = { sessionId?: string; handle: string };
type ApprovalDecision = {
  by: { kind: 'user' | 'remote-admin'; handle: 'you' };
  at: number;
  value: string;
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
type WakeView = {
  limit: number;
  used: number;
  resetAt: number;
  skipped: number;
  agent: { used: number; limit: number };
  human: { used: number; limit: number };
};
type StateAnswer = {
  rooms: Room[];
  wake: WakeView;
  storage: string;
  leads: string[];
  leadsDir: string | null;
  pendingApprovals: number;
};
type SessionRow = GuestSessionRecord & { projectName: string };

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
const newTicketBtn = $<HTMLButtonElement>('#new-ticket');
const refreshTicketsBtn = $<HTMLButtonElement>('#refresh-tickets');
const ticketListEl = $<HTMLDivElement>('#ticket-list');
const ticketOverlayEl = $<HTMLDivElement>('#ticket-overlay');
const ticketTitleEl = $<HTMLElement>('#ticket-title');
const ticketMetaEl = $<HTMLDivElement>('#ticket-meta');
const ticketStatusEl = $<HTMLSelectElement>('#ticket-status');
const ticketPriorityEl = $<HTMLSelectElement>('#ticket-priority');
const ticketAssigneeEl = $<HTMLSelectElement>('#ticket-assignee');
const ticketDescriptionEl = $<HTMLDivElement>('#ticket-description');
const ticketHistoryEl = $<HTMLDivElement>('#ticket-history');
const ticketNoteEl = $<HTMLTextAreaElement>('#ticket-note-input');
const ticketNoteBtn = $<HTMLButtonElement>('#ticket-note-add');
const ticketCloseBtn = $<HTMLButtonElement>('#ticket-close');
const ticketEditorEl = $<HTMLDivElement>('#ticket-editor');
const ticketEditorTitleEl = $<HTMLInputElement>('#ticket-editor-title');
const ticketEditorDescriptionEl = $<HTMLTextAreaElement>('#ticket-editor-description');
const ticketEditorPriorityEl = $<HTMLSelectElement>('#ticket-editor-priority');
const ticketEditorAssigneeEl = $<HTMLSelectElement>('#ticket-editor-assignee');
const ticketEditorStatusEl = $<HTMLSpanElement>('#ticket-editor-status');
const ticketEditorSaveBtn = $<HTMLButtonElement>('#ticket-editor-save');
const ticketEditorCloseBtn = $<HTMLButtonElement>('#ticket-editor-close');
const newDocBtn = $<HTMLButtonElement>('#new-doc');
const refreshDocsBtn = $<HTMLButtonElement>('#refresh-docs');
const docListEl = $<HTMLDivElement>('#doc-list');
const docOverlayEl = $<HTMLDivElement>('#doc-overlay');
const docTitleEl = $<HTMLElement>('#doc-title');
const docMetaEl = $<HTMLDivElement>('#doc-meta');
const docViewContentEl = $<HTMLDivElement>('#doc-content');
const docCloseBtn = $<HTMLButtonElement>('#doc-close');
const docDeleteBtn = $<HTMLButtonElement>('#doc-delete');
const docEditBtn = $<HTMLButtonElement>('#doc-edit');
const docEditorEl = $<HTMLDivElement>('#doc-editor');
const docEditorHeading = $<HTMLElement>('#doc-editor-heading');
const docEditorTitleEl = $<HTMLInputElement>('#doc-editor-title');
const docEditorContentEl = $<HTMLTextAreaElement>('#doc-editor-content');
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
};

let state: StateAnswer | null = null;
let selectedId = '';
let loadedRoomId: string | null = null;
let messages: RoomMessage[] = [];
let lastId = '';
let sessions = new Map<string, SessionRow>();
let allSessions: SessionRow[] = [];
let sessionsLoadedAt = 0;
let loadingSessions: Promise<void> | null = null;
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
let docIndex: Doc[] = [];
let docIndexFor: string | null = null;
let docIndexLoading: Promise<void> | null = null;
let currentDoc: Doc | null = null;
let editorDoc: Doc | null = null;
let savingDoc = false;
let deleteArmed = false;
let deleteTimer: number | null = null;
let tickets: TicketSummary[] = [];
let ticketsLoadedFor: string | null = null;
let ticketsLoading = false;
let ticketsUpdatedAt = 0;
let currentTicket: Ticket | null = null;
let ticketFilter = 'active';
let ticketAssigneeFilter = '';
let ticketToken = 0;
let ticketSaving = false;
let creatingTicket = false;
let roomApprovals: ApprovalSummary[] = [];
let roomApprovalsFor: string | null = null;
let roomApprovalsUpdatedAt = 0;
let approvalInbox: ApprovalSummary[] = [];
let approvalDetail: Approval | null = null;
let approvalDetailToken = 0;
let approvalSaving = false;
let approvalTrigger: HTMLElement | null = null;
let approvalClockTimer: number | null = null;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toastError(error: unknown): void {
  showBanner(errorMessage(error), 'error', () => { void boot(); });
}

function showBanner(message: string, tone: 'warning' | 'error' = 'warning', retry?: () => void): void {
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
  if (tone === 'warning') {
    bannerTimer = window.setTimeout(() => hideBanner(), 12_000);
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

async function service<T>(method: Method, path: string, body?: unknown): Promise<T> {
  const answer = await host.serviceRequest({
    method,
    path,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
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
    throw new Error(message);
  }
  return parsed as T;
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
}

function autoHandle(session: SessionRow): string {
  return slug(session.title) || `agent-${session.id.slice(-4)}`;
}

// A member is identified in text by its handle, but people recognize the
// session by its title. Show the title first and keep the handle next to it.
function sessionTitle(sessionId: string | undefined): string {
  if (!sessionId) return '';
  return sessions.get(sessionId)?.title?.trim() ?? '';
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

// Messages carry light Markdown from agents (`**bold**`, inline `code`). Draw it
// with DOM nodes only: message text never becomes HTML. A known @handle is drawn
// as the member's title and clicking it inserts the real handle. Document ids and
// exact 《titles》 become links once the room document index is available.
function renderRichText(container: HTMLElement, text: string): void {
  const pattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`|@[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}|d_[a-z0-9_]+|《[^》\n]{1,160}》)/g;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  lines.forEach((line, index) => {
    if (index) container.append(document.createElement('br'));
    let last = 0;
    for (const match of line.matchAll(pattern)) {
      const start = match.index ?? 0;
      if (start > last) container.append(document.createTextNode(line.slice(last, start)));
      const token = match[0];
      if (token.startsWith('**')) {
        const strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        container.append(strong);
      } else if (token.startsWith('`')) {
        const code = document.createElement('code');
        code.textContent = token.slice(1, -1);
        container.append(code);
      } else if (token.startsWith('d_') || token.startsWith('《')) {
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
    if (last < line.length) container.append(document.createTextNode(line.slice(last)));
  });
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
  renderRoomSelect();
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

function renderRoomSelect(): void {
  const rooms = state?.rooms ?? [];
  const options = rooms.map((room) => {
    const unread = room.id !== selectedId && (room.lastMessage?.ts ?? 0) > seenAt(room.id);
    const mention = (room.lastMentionAt ?? 0) > seenAt(room.id);
    const prefix = mention ? '@ ' : unread ? '• ' : '';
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
    return;
  }
  roomSelect.replaceChildren(...options);
  roomSelect.disabled = false;
  if (rooms.some((room) => room.id === selectedId)) roomSelect.value = selectedId;
}

function renderHeader(): void {
  const room = selectedRoom();
  if (!room) {
    chatEl.classList.add('hidden');
    return;
  }
  chatEl.classList.remove('hidden');
  emptyEl.classList.add('hidden');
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
}

function renderMembers(): void {
  const room = selectedRoom();
  if (!room) {
    membersEl.replaceChildren();
    return;
  }
  if (!room.members.length) {
    const note = document.createElement('span');
    note.className = 'muted';
    note.textContent = 'No agents yet. Add one to start.';
    membersEl.replaceChildren(note);
    return;
  }
  const nodes = room.members.map((member) => {
    const session = sessions.get(member.sessionId);
    const activity = session?.activity ?? 'unknown';
    const title = session?.title?.trim();
    const button = document.createElement('button');
    button.className = 'member';
    button.type = 'button';
    button.dataset.activity = activity;
    button.title = title
      ? `${title} (${handleTag(member.handle)}) — ${ACTIVITY_LABEL[activity] ?? activity}`
      : `${handleTag(member.handle)} — ${ACTIVITY_LABEL[activity] ?? activity}`;
    const dot = document.createElement('span');
    dot.className = 'dot';
    const name = document.createElement('span');
    name.className = 'member-name';
    name.textContent = title || handleTag(member.handle);
    button.append(dot, name);
    if (title) {
      const handle = document.createElement('span');
      handle.className = 'member-handle';
      handle.textContent = handleTag(member.handle);
      button.append(handle);
    }
    button.addEventListener('click', () => insertMention(member.handle));
    return button;
  });
  membersEl.replaceChildren(...nodes);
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

function renderEventInline(container: HTMLElement, text: string): void {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()]+)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) container.append(document.createTextNode(text.slice(last, start)));
    const token = match[0];
    if (token.startsWith('`')) {
      const code = document.createElement('code');
      code.className = 'event-code';
      code.textContent = token.slice(1, -1);
      container.append(code);
    } else if (token.startsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      container.append(strong);
    } else {
      const link = token.startsWith('[')
        ? token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/)
        : null;
      const label = link ? link[1]! : token;
      const href = link ? link[2]! : token;
      let safe = false;
      try {
        const url = new URL(href);
        safe = url.protocol === 'http:' || url.protocol === 'https:';
      } catch {
        safe = false;
      }
      if (!safe) {
        container.append(document.createTextNode(token));
      } else {
        const anchor = document.createElement('a');
        anchor.className = 'event-link';
        anchor.href = href;
        anchor.target = '_blank';
        anchor.rel = 'noopener noreferrer';
        anchor.textContent = label;
        container.append(anchor);
      }
    }
    last = start + token.length;
  }
  if (last < text.length) container.append(document.createTextNode(text.slice(last)));
}

type EventListLine = { indent: number; ordered: boolean; text: string };

function eventListLine(line: string): EventListLine | null {
  const match = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
  if (!match) return null;
  const indent = match[1]!.replace(/\t/g, '    ').length;
  return {
    indent,
    ordered: /^\d/.test(match[2]!),
    text: match[3]!,
  };
}

function renderEventList(lines: string[], start: number, container: HTMLElement): number {
  let index = start;
  const first = eventListLine(lines[index]!)!;
  const root = document.createElement(first.ordered ? 'ol' : 'ul');
  root.className = 'event-list';
  container.append(root);
  const indentStack = [first.indent];
  const levelOf = (indent: number): number => {
    while (indentStack.length > 1 && indent < indentStack[indentStack.length - 1]!) indentStack.pop();
    if (indent > indentStack[indentStack.length - 1]!) indentStack.push(indent);
    return indentStack.length - 1;
  };
  const stack: { level: number; list: HTMLUListElement | HTMLOListElement; last: HTMLLIElement | null }[] = [
    { level: 0, list: root, last: null },
  ];
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      let look = index + 1;
      while (look < lines.length && !lines[look]!.trim()) look += 1;
      if (look < lines.length && eventListLine(lines[look]!)) {
        index = look;
        continue;
      }
      break;
    }
    const item = eventListLine(line);
    if (!item) break;
    const level = levelOf(item.indent);
    while (stack.length > 1 && level < stack[stack.length - 1]!.level) stack.pop();
    let current = stack[stack.length - 1]!;
    if (level > current.level && current.last) {
      const nested = document.createElement(item.ordered ? 'ol' : 'ul');
      nested.className = 'event-list event-list-nested';
      current.last.append(nested);
      current = { level, list: nested, last: null };
      stack.push(current);
    } else if (item.ordered !== (current.list.tagName === 'OL')) {
      // A different marker at the same indent starts a sibling list.
      const sibling = document.createElement(item.ordered ? 'ol' : 'ul');
      sibling.className = 'event-list';
      const parent = stack.length > 1
        ? stack[stack.length - 2]!.last
        : container;
      parent?.append(sibling);
      current = { level: current.level, list: sibling, last: null };
      stack[stack.length - 1] = current;
    }
    const li = document.createElement('li');
    renderEventInline(li, item.text);
    current.list.append(li);
    current.last = li;
    index += 1;
  }
  return index;
}

// Event notes use a deliberately small Markdown subset: paragraphs, real
// (nested) lists, inline code, bold and http(s) links. Nothing becomes HTML.
let eventNoteSeq = 0;

function renderEventNote(container: HTMLElement, text: string): void {
  container.replaceChildren();
  const content = document.createElement('div');
  content.className = 'event-note-content';
  content.id = `event-note-${++eventNoteSeq}`;
  container.dataset.noteLength = String(text.length);
  container.dataset.notePending = 'true';

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      index += 1;
      continue;
    }
    if (/^```/.test(line)) {
      index += 1;
      const code: string[] = [];
      while (index < lines.length && !/^```\s*$/.test(lines[index]!)) {
        code.push(lines[index]!);
        index += 1;
      }
      index += 1;
      const pre = document.createElement('pre');
      pre.className = 'event-pre';
      const node = document.createElement('code');
      node.textContent = code.join('\n');
      pre.append(node);
      content.append(pre);
      continue;
    }
    if (eventListLine(line)) {
      index = renderEventList(lines, index, content);
      continue;
    }
    const paragraph: string[] = [];
    while (index < lines.length && lines[index]!.trim() && !eventListLine(lines[index]!) && !/^```/.test(lines[index]!)) {
      paragraph.push(lines[index]!);
      index += 1;
    }
    const node = document.createElement('p');
    node.className = 'event-p';
    paragraph.forEach((entry, position) => {
      if (position) node.append(document.createElement('br'));
      renderEventInline(node, entry);
    });
    content.append(node);
  }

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
    meta.textContent = approval.decision
      ? `${formatWhen(at)} · ${approval.decision.source === 'hub' ? '来自 Hub' : '来自面板'}`
      : formatWhen(at);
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
    node.className = 'msg system';
    const text = document.createElement('div');
    text.className = 'text';
    text.textContent = readableSystemText(message.text);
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
  appendDocRefs(node, message);
  return node;
}

const MESSAGE_GROUP_MS = 5 * 60_000;

function renderMessages(stickToBottom: boolean): void {
  const previousScroll = messagesEl.scrollTop;
  const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 90;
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
  if (stickToBottom || nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
  else messagesEl.scrollTop = previousScroll;
}

function showEmpty(): void {
  setEmptyCopy(
    'No rooms yet',
    'Create a room, then add agents from your sessions.',
    true,
  );
  chatEl.classList.add('hidden');
  emptyEl.classList.remove('hidden');
  roomSelect.disabled = true;
}

function setEmptyCopy(title: string, text: string, showButton: boolean): void {
  const titleEl = emptyEl.querySelector('.empty-title');
  const textEl = emptyEl.querySelector('.empty-text');
  if (titleEl) titleEl.textContent = title;
  if (textEl) textEl.textContent = text;
  emptyNewBtn.classList.toggle('hidden', !showButton);
}

function showLoading(): void {
  setEmptyCopy('Loading rooms…', 'The local rooms service is starting.', false);
  chatEl.classList.add('hidden');
  emptyEl.classList.remove('hidden');
}

async function refreshState(): Promise<boolean> {
  const token = ++stateToken;
  const next = await service<StateAnswer>('GET', '/state');
  if (token !== stateToken) return false;
  state = next;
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
    docs = [];
    docsLoadedFor = null;
    docsLoading = false;
    docIndex = [];
    docIndexFor = null;
    docIndexLoading = null;
    tickets = [];
    ticketsLoadedFor = null;
    ticketsLoading = false;
    ticketsUpdatedAt = 0;
    ticketAssigneeFilter = '';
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
  renderMessages(true);
  try {
    const answer = await service<{ messages: RoomMessage[]; lastId: string }>(
      'GET',
      `/rooms/${encodeURIComponent(roomId)}/messages?limit=200`,
    );
    if (selectedId !== roomId) return;
    messages = answer.messages;
    lastId = answer.lastId;
    renderMessages(true);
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
  chip.className = 'status-chip';
  chip.dataset.status = approval.status;
  chip.textContent = APPROVAL_STATUS_LABEL[approval.status];
  const title = document.createElement('span');
  title.className = 'approval-row-title';
  title.textContent = approval.title;
  top.append(chip, title);

  const sub = document.createElement('div');
  sub.className = 'approval-row-sub';
  const room = approval.roomName
    ?? state?.rooms.find((entry) => entry.id === approval.roomId)?.name
    ?? approval.roomId;
  sub.append(document.createTextNode(
    `${APPROVAL_KIND_LABEL[approval.kind]} · #${room} · ${approvalRequesterLabel(approval)} · `,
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
    void openApprovalDetail(approval.roomId, approval.id, 'inbox', row);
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
  approvalTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : approvalsOpenBtn;
  approvalsOverlayEl.classList.remove('hidden');
  approvalsInboxEl.classList.remove('hidden');
  approvalDetailEl.classList.add('hidden');
  approvalDetail = null;
  approvalDetailToken += 1;
  approvalsSummaryEl.textContent = '加载中…';
  approvalListEl.replaceChildren();
  approvalsCloseBtn.focus();
  void loadApprovalInbox().catch((error) => {
    approvalsSummaryEl.textContent = errorMessage(error);
    toastError(error);
  });
}

function closeApprovals(): void {
  approvalDetailToken += 1;
  approvalSaving = false;
  approvalDetail = null;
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
  renderRichText(content, text);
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

function renderApprovalDetail(): void {
  const approval = approvalDetail;
  if (!approval) return;
  const room = state?.rooms.find((entry) => entry.id === approval.roomId);
  approvalDetailTitleEl.textContent = approval.title;
  approvalDetailChipEl.dataset.status = approval.status;
  approvalDetailChipEl.textContent = APPROVAL_STATUS_LABEL[approval.status];

  const meta: HTMLElement[] = [];
  const line = document.createElement('div');
  line.textContent = `${APPROVAL_KIND_LABEL[approval.kind]} · #${room?.name ?? approval.roomId} · 发起者 ${approvalRequesterLabel(approval)}`;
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
  const controls: HTMLElement[] = [];
  if (pending && !approvalSaving) {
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
  approvalNoteEl.placeholder = approval.kind === 'inquiry'
    ? '写下选择理由或补充说明'
    : '写下批准条件、驳回理由或补充说明';

  const actions: HTMLElement[] = [];
  if (pending) {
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
      ? '只有你能决定；请求者会收到一次唤醒。'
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
): Promise<void> {
  if (!roomId || !approvalId) return;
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
    const answer = await service<{ approval: Approval }>(
      'GET',
      `/rooms/${encodeURIComponent(roomId)}/approvals/${encodeURIComponent(approvalId)}`,
    );
    if (token !== approvalDetailToken) return;
    approvalDetail = answer.approval;
    renderApprovalDetail();
  } catch (error) {
    if (token !== approvalDetailToken) return;
    approvalDetailTitleEl.textContent = '无法加载审批';
    approvalDetailMetaEl.textContent = errorMessage(error);
    approvalDetailStatusEl.textContent = errorMessage(error);
  }
}

async function refreshApprovalDetail(): Promise<void> {
  const current = approvalDetail;
  if (!current || approvalSaving || approvalsOverlayEl.classList.contains('hidden')) return;
  const token = ++approvalDetailToken;
  try {
    const answer = await service<{ approval: Approval }>(
      'GET',
      `/rooms/${encodeURIComponent(current.roomId)}/approvals/${encodeURIComponent(current.id)}`,
    );
    if (token !== approvalDetailToken) return;
    approvalDetail = answer.approval;
    renderApprovalDetail();
  } catch {
    // A transient read failure leaves the last known state on screen.
  }
}

async function afterApprovalChange(roomId: string, approvalId: string): Promise<void> {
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
  rememberSelected(roomId);
  renderRoomSelect();
  renderHeader();
  forYouOnly = false;
  forYouEl.checked = false;
  mentionMessages = [];
  mentionLoadedFor = null;
  docs = [];
  docsLoadedFor = null;
  docsLoading = false;
  docIndex = [];
  docIndexFor = null;
  docIndexLoading = null;
  tickets = [];
  ticketsLoadedFor = null;
  ticketsLoading = false;
  ticketsUpdatedAt = 0;
  ticketAssigneeFilter = '';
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

function insertMention(handle: string): void {
  const start = inputEl.selectionStart ?? inputEl.value.length;
  const end = inputEl.selectionEnd ?? start;
  const before = inputEl.value.slice(0, start);
  const after = inputEl.value.slice(end);
  const space = before && !/\s$/.test(before) ? ' ' : '';
  const inserted = `${space}@${handle} `;
  inputEl.value = `${before}${inserted}${after}`;
  const caret = before.length + inserted.length;
  inputEl.focus();
  inputEl.setSelectionRange(caret, caret);
  autosize();
}

function autosize(): void {
  inputEl.style.height = 'auto';
  inputEl.style.height = `${Math.min(160, Math.max(56, inputEl.scrollHeight))}px`;
}

async function send(): Promise<void> {
  const text = inputEl.value.trim();
  if (!text || !selectedId || sending) return;
  sending = true;
  sendBtn.disabled = true;
  try {
    const answer = await service<{ message: RoomMessage }>(
      'POST',
      `/rooms/${encodeURIComponent(selectedId)}/post`,
      { text },
    );
    inputEl.value = '';
    autosize();
    if (!messages.some((message) => message.id === answer.message.id)) {
      messages.push(answer.message);
      lastId = answer.message.id;
      renderMessages(true);
    }
    await refreshState();
    markSeen(selectedId);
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

async function loadSessions(force = false): Promise<void> {
  if (!force && Date.now() - sessionsLoadedAt < 20_000 && sessions.size) return;
  if (loadingSessions) return loadingSessions;
  loadingSessions = (async () => {
    const projects = await host.listProjects();
    const rows: SessionRow[] = [];
    await Promise.all(projects.projects.map(async (project) => {
      try {
        const snapshot = await host.listSessions(project.id);
        for (const session of snapshot.sessions) {
          if (session.archivedAt) continue;
          rows.push({ ...session, projectName: project.name });
        }
      } catch {
        // A project that cannot be read now still leaves the others usable.
      }
    }));
    rows.sort((a, b) => b.updatedAt - a.updatedAt);
    allSessions = rows;
    sessions = new Map(rows.map((session) => [session.id, session]));
    sessionsLoadedAt = Date.now();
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
      title.textContent = session?.title?.trim() || handleTag(member.handle);
      const sub = document.createElement('div');
      sub.className = 'sub';
      const parts = [handleTag(member.handle)];
      if (session) parts.push(ACTIVITY_LABEL[session.activity] ?? session.activity);
      else parts.push(member.sessionId);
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
    if (!query) return true;
    return session.title.toLowerCase().includes(query)
      || session.projectName.toLowerCase().includes(query)
      || autoHandle(session).includes(query)
      || session.agent?.toLowerCase().includes(query);
  });
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'agent-empty';
    empty.textContent = query
      ? 'No matching sessions. Open a project and start a session first.'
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
      title.textContent = session.title || session.id;
      const sub = document.createElement('div');
      sub.className = 'sub';
      const parts = [session.projectName, handleTag(autoHandle(session))];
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

// Inline Markdown only (`**bold**`, `*italic*`, `` `code` ``); documents never
// become HTML.
function renderInlineMarkup(container: HTMLElement, text: string): void {
  const pattern = /(\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) container.append(document.createTextNode(text.slice(last, start)));
    const token = match[0];
    if (token.startsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = token.slice(2, -2);
      container.append(strong);
    } else if (token.startsWith('`')) {
      const code = document.createElement('code');
      code.textContent = token.slice(1, -1);
      container.append(code);
    } else {
      const em = document.createElement('em');
      em.textContent = token.slice(1, -1);
      container.append(em);
    }
    last = start + token.length;
  }
  if (last < text.length) container.append(document.createTextNode(text.slice(last)));
}

function isDocBlockStart(line: string): boolean {
  return /^```/.test(line)
    || /^#{1,4}\s+/.test(line)
    || /^>\s?/.test(line)
    || /^\s*[-*]\s+/.test(line)
    || /^\s*\d+[.)]\s+/.test(line)
    || /^\s*(?:---+|\*\*\*+)\s*$/.test(line);
}

// A small, safe Markdown reader: headings, lists, quotes, code fences and
// paragraphs. Good enough for specs and reports written by people and agents.
function renderDocBody(container: HTMLElement, text: string): void {
  container.replaceChildren();
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      index += 1;
      continue;
    }
    if (/^```/.test(line)) {
      index += 1;
      const code: string[] = [];
      while (index < lines.length && !/^```\s*$/.test(lines[index]!)) {
        code.push(lines[index]!);
        index += 1;
      }
      index += 1;
      const pre = document.createElement('pre');
      const node = document.createElement('code');
      node.textContent = code.join('\n');
      pre.append(node);
      container.append(pre);
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const node = document.createElement(`h${Math.min(4, heading[1]!.length)}`);
      renderInlineMarkup(node, heading[2]!);
      container.append(node);
      index += 1;
      continue;
    }
    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) {
      container.append(document.createElement('hr'));
      index += 1;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const quote = document.createElement('blockquote');
      while (index < lines.length && /^>\s?/.test(lines[index]!)) {
        if (quote.childNodes.length) quote.append(document.createElement('br'));
        renderInlineMarkup(quote, lines[index]!.replace(/^>\s?/, ''));
        index += 1;
      }
      container.append(quote);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const list = document.createElement('ul');
      while (index < lines.length && /^\s*[-*]\s+/.test(lines[index]!)) {
        const item = document.createElement('li');
        renderInlineMarkup(item, lines[index]!.replace(/^\s*[-*]\s+/, ''));
        list.append(item);
        index += 1;
      }
      container.append(list);
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const list = document.createElement('ol');
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index]!)) {
        const item = document.createElement('li');
        renderInlineMarkup(item, lines[index]!.replace(/^\s*\d+[.)]\s+/, ''));
        list.append(item);
        index += 1;
      }
      container.append(list);
      continue;
    }
    const paragraph: string[] = [];
    while (index < lines.length && lines[index]!.trim() && !isDocBlockStart(lines[index]!)) {
      paragraph.push(lines[index]!);
      index += 1;
    }
    if (!paragraph.length) {
      // A line that only looks like a block start but matched no branch above;
      // keep it as text rather than looping forever.
      paragraph.push(lines[index]!);
      index += 1;
    }
    const node = document.createElement('p');
    paragraph.forEach((entry, position) => {
      if (position) node.append(document.createElement('br'));
      renderInlineMarkup(node, entry);
    });
    container.append(node);
  }
}

function renderDocBadge(): void {
  const room = selectedRoom();
  const count = room?.docCount ?? (docsLoadedFor === room?.id ? docs.length : 0);
  docsCountEl.textContent = count ? String(count) : '';
}

function renderDocList(): void {
  renderDocBadge();
  refreshDocsBtn.disabled = docsLoading;
  refreshDocsBtn.setAttribute('aria-busy', String(docsLoading));
  if (docsLoading) {
    const loading = document.createElement('div');
    loading.className = 'doc-empty';
    loading.textContent = 'Loading documents…';
    docListEl.replaceChildren(loading);
    return;
  }
  if (!docs.length) {
    const empty = document.createElement('div');
    empty.className = 'doc-empty';
    const title = document.createElement('strong');
    title.textContent = 'No documents yet';
    empty.append(
      title,
      document.createTextNode('Use New doc for specs, reports and notes. Agents read and write the same workspace with room_docs and room_doc_write.'),
    );
    docListEl.replaceChildren(empty);
    return;
  }
  const rows = docs.map((doc) => {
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
    sub.textContent = `${docAuthorLabel(doc.updatedBy ?? doc.author)} · ${formatWhen(doc.updatedAt)} · ${formatBytes(doc.bytes)}`;
    grow.append(title, sub);
    if (doc.summary) {
      const summary = document.createElement('div');
      summary.className = 'summary';
      summary.textContent = doc.summary;
      grow.append(summary);
    }
    const badge = document.createElement('span');
    badge.className = 'doc-badge';
    badge.textContent = `rev ${doc.rev}`;
    button.append(grow, badge);
    button.addEventListener('click', () => { void openDoc(doc.id); });
    return button;
  });
  docListEl.replaceChildren(...rows);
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

async function loadDocs(force = false): Promise<void> {
  const room = selectedRoom();
  if (!room) {
    docs = [];
    docsLoadedFor = null;
    docsLoading = false;
    renderDocList();
    return;
  }
  if (!force && docsLoadedFor === room.id) {
    renderDocList();
    return;
  }
  if (docsLoadedFor !== room.id) docs = [];
  docsLoading = true;
  renderDocList();
  try {
    const answer = await service<{ roomId: string; docs: Doc[] }>(
      'GET',
      `/rooms/${encodeURIComponent(room.id)}/docs`,
    );
    if (selectedId !== room.id) return;
    docs = answer.docs;
    docsLoadedFor = room.id;
    docIndex = answer.docs;
    docIndexFor = room.id;
    if (selectedRoom()?.docCount !== docs.length) {
      const current = selectedRoom();
      if (current) current.docCount = docs.length;
    }
  } finally {
    docsLoading = false;
    if (selectedId === room.id) renderDocList();
  }
}

function refreshDocsNow(): void {
  if (!selectedRoom() || docsLoading) return;
  void loadDocs(true).catch((error) => toastError(error));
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

function closeDoc(): void {
  docToken += 1;
  currentDoc = null;
  docOverlayEl.classList.add('hidden');
  resetDeleteConfirm();
}

function closeEditor(): void {
  docEditorEl.classList.add('hidden');
  editorDoc = null;
  savingDoc = false;
  docEditorSaveBtn.disabled = false;
  docEditorStatusEl.textContent = 'Markdown is supported; every room member can read this.';
}

async function openDoc(docId: string): Promise<void> {
  const room = selectedRoom();
  if (!room) return;
  const token = ++docToken;
  currentDoc = null;
  docTitleEl.textContent = 'Document';
  docMetaEl.textContent = '';
  docViewContentEl.textContent = 'Loading…';
  resetDeleteConfirm();
  docOverlayEl.classList.remove('hidden');
  try {
    const answer = await service<{ doc: Doc; content: string }>(
      'GET',
      `/rooms/${encodeURIComponent(room.id)}/docs/${encodeURIComponent(docId)}`,
    );
    if (token !== docToken) return;
    currentDoc = answer.doc;
    docTitleEl.textContent = answer.doc.title;
    docMetaEl.textContent = `${docAuthorLabel(answer.doc.author)} · rev ${answer.doc.rev} · ${formatBytes(answer.doc.bytes)} · updated ${formatWhen(answer.doc.updatedAt)} by ${docAuthorLabel(answer.doc.updatedBy)}`;
    renderDocBody(docViewContentEl, answer.content);
  } catch (error) {
    if (token !== docToken) return;
    docViewContentEl.textContent = errorMessage(error);
    toastError(error);
  }
}

async function openEditor(doc: Doc | null): Promise<void> {
  const room = selectedRoom();
  if (!room) return;
  editorDoc = doc;
  docEditorHeading.textContent = doc ? 'Edit document' : 'New document';
  docEditorTitleEl.value = doc?.title ?? '';
  docEditorContentEl.value = '';
  docEditorStatusEl.textContent = doc ? 'Loading…' : 'Markdown is supported; every room member can read this.';
  docEditorSaveBtn.disabled = true;
  docEditorEl.classList.remove('hidden');
  docEditorTitleEl.focus();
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
    const answer = editorDoc
      ? await service<{ doc: Doc }>(
        'PATCH',
        `/rooms/${encodeURIComponent(room.id)}/docs/${encodeURIComponent(editorDoc.id)}`,
        { title, content },
      )
      : await service<{ doc: Doc }>(
        'POST',
        `/rooms/${encodeURIComponent(room.id)}/docs`,
        { title, content },
      );
    const saved = answer.doc;
    const wasEdit = Boolean(editorDoc);
    docEditorEl.classList.add('hidden');
    editorDoc = null;
    await loadDocs(true);
    await refreshState();
    if (!docOverlayEl.classList.contains('hidden') && currentDoc?.id === saved.id) {
      await openDoc(saved.id);
    }
    void host.toast({
      kind: 'success',
      message: `${wasEdit ? 'Updated' : 'Created'} "${saved.title}" in #${room.name}.`,
    });
  } catch (error) {
    docEditorStatusEl.textContent = errorMessage(error);
    toastError(error);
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
  open: 'Open',
  doing: 'In progress',
  blocked: 'Blocked',
  done: 'Done',
  cancelled: 'Cancelled',
};

const TICKET_PRIORITY_LABEL: Record<TicketPriority, string> = {
  low: 'Low',
  normal: 'Normal',
  high: 'High',
  urgent: 'Urgent',
};

const USER_ASSIGNEE_VALUE = 'you';

function assigneeIsUser(assignee: TicketSummary['assignee']): boolean {
  return assignee !== null && !assignee.sessionId;
}

function assigneeLabel(assignee: TicketSummary['assignee']): string {
  if (!assignee) return 'unassigned';
  return assigneeIsUser(assignee) ? 'you' : handleTag(assignee.handle);
}

function isActiveTicket(ticket: TicketSummary): boolean {
  return ticket.status !== 'done' && ticket.status !== 'cancelled';
}

function ticketActorLabel(author: DocAuthor | undefined): string {
  if (!author) return 'unknown';
  if (author.kind === 'user') return 'you';
  return handleTag(author.handle);
}

function fillAssigneeSelect(select: HTMLSelectElement, current: TicketSummary['assignee']): void {
  const room = selectedRoom();
  const members = room?.members ?? [];
  const options: HTMLOptionElement[] = [
    new Option('Unassigned', ''),
    new Option('You (the user)', USER_ASSIGNEE_VALUE),
  ];
  for (const member of members) {
    const title = sessionTitle(member.sessionId);
    options.push(new Option(title ? `${title} (${handleTag(member.handle)})` : handleTag(member.handle), member.handle));
  }
  if (current && !assigneeIsUser(current) && !members.some((member) => member.handle === current.handle)) {
    // Keep an assignment made before the agent left the room visible instead of
    // silently showing it as unassigned.
    options.push(new Option(`${handleTag(current.handle)} (not a member)`, current.sessionId ?? ''));
  }
  select.replaceChildren(...options);
  select.value = !current
    ? ''
    : assigneeIsUser(current)
      ? USER_ASSIGNEE_VALUE
      : members.some((member) => member.handle === current.handle)
        ? current.handle
        : (current.sessionId ?? '');
}

function fillEditorAssignees(): void {
  const room = selectedRoom();
  const options: HTMLOptionElement[] = [
    new Option('Unassigned', ''),
    new Option('You (the user)', USER_ASSIGNEE_VALUE),
  ];
  for (const member of room?.members ?? []) {
    const title = sessionTitle(member.sessionId);
    options.push(new Option(title ? `${title} (${handleTag(member.handle)})` : handleTag(member.handle), member.handle));
  }
  ticketEditorAssigneeEl.replaceChildren(...options);
  ticketEditorAssigneeEl.value = '';
}

function setTicketControlsEnabled(enabled: boolean): void {
  ticketStatusEl.disabled = !enabled;
  ticketPriorityEl.disabled = !enabled;
  ticketAssigneeEl.disabled = !enabled;
  ticketNoteEl.disabled = !enabled;
  ticketNoteBtn.disabled = !enabled;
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
    new Option('Anyone', ''),
    new Option('You', USER_ASSIGNEE_VALUE),
  ];
  for (const member of room?.members ?? []) {
    const title = sessionTitle(member.sessionId);
    options.push(new Option(title || handleTag(member.handle), member.sessionId));
  }
  options.push(new Option('Unassigned', 'none'));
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
  return ticket.assignee?.sessionId === ticketAssigneeFilter;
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
  refreshTicketsBtn.disabled = ticketsLoading;
  refreshTicketsBtn.setAttribute('aria-busy', String(ticketsLoading));
  if (ticketsLoading) {
    const loading = document.createElement('div');
    loading.className = 'doc-empty';
    loading.textContent = 'Loading tickets…';
    ticketListEl.replaceChildren(loading);
    return;
  }
  const visible = tickets.filter((ticket) => matchesTicketFilter(ticket) && matchesTicketAssigneeFilter(ticket));
  if (!visible.length) {
    const empty = document.createElement('div');
    empty.className = 'doc-empty';
    const noTickets = tickets.length === 0;
    const activeOnly = ticketFilter === 'active' && !ticketAssigneeFilter;
    const title = document.createElement('strong');
    title.textContent = noTickets ? 'No tickets yet' : activeOnly ? 'No active tickets' : 'No matching tickets';
    empty.append(
      title,
      document.createTextNode(noTickets
        ? 'Use New ticket for a task that needs an owner and a history. Agents create and update the same tickets with room_ticket_create and room_ticket_update.'
        : activeOnly
          ? 'Every ticket is done or cancelled. Switch the status filter to All to see the history.'
          : 'No ticket matches the current filters. Change the status or assignee filter to see more.'),
    );
    ticketListEl.replaceChildren(empty);
    return;
  }
  const rows = visible.map((ticket) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ticket-row';
    button.dataset.status = ticket.status;
    button.dataset.priority = ticket.priority;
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
    assignee.textContent = ticket.assignee ? `assigned to ${assigneeLabel(ticket.assignee)}` : 'unassigned';
    const when = document.createElement('span');
    when.className = 'muted';
    when.textContent = `updated ${formatWhen(ticket.updatedAt)}`;
    sub.append(assignee, when);

    const last = document.createElement('span');
    last.className = 'ticket-row-last';
    last.textContent = ticket.lastEvent
      ? `${ticketActorLabel(ticket.lastEvent.by)}: ${ticket.lastEvent.text}`
      : '';

    button.append(head, sub, last);
    button.addEventListener('click', () => { void openTicket(ticket.id); });
    return button;
  });
  ticketListEl.replaceChildren(...rows);
}

async function loadTickets(force = false): Promise<void> {
  const room = selectedRoom();
  if (!room) {
    tickets = [];
    ticketsLoadedFor = null;
    ticketsLoading = false;
    renderTicketList();
    return;
  }
  if (!force && ticketsLoadedFor === room.id) {
    renderTicketList();
    return;
  }
  if (ticketsLoadedFor !== room.id) tickets = [];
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
    ticketsUpdatedAt = tickets.reduce((max, ticket) => Math.max(max, ticket.updatedAt), 0);
    const current = selectedRoom();
    if (current) {
      current.ticketCount = answer.counts.active;
      current.ticketUpdatedAt = ticketsUpdatedAt;
    }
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
    empty.textContent = 'No history yet.';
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
    meta.textContent = `${ticketActorLabel(event.by)} · ${formatWhen(event.ts)}`;
    grow.append(text, meta);
    row.append(dot, grow);
    return row;
  });
  if (events.length > shown.length) {
    const more = document.createElement('div');
    more.className = 'muted';
    more.textContent = `Showing the last ${shown.length} of ${events.length} events.`;
    nodes.unshift(more);
  }
  ticketHistoryEl.replaceChildren(...nodes);
}

function renderTicketDetail(ticket: Ticket): void {
  currentTicket = ticket;
  ticketTitleEl.textContent = `#${ticket.num} ${ticket.title}`;
  ticketMetaEl.textContent = `${TICKET_STATUS_LABEL[ticket.status] ?? ticket.status} · ${TICKET_PRIORITY_LABEL[ticket.priority] ?? ticket.priority} priority · ${ticket.assignee ? `assigned to ${assigneeLabel(ticket.assignee)}` : 'unassigned'} · opened by ${docAuthorLabel(ticket.createdBy)} ${formatWhen(ticket.createdAt)} · updated ${formatWhen(ticket.updatedAt)}`;
  ticketStatusEl.value = ticket.status;
  ticketPriorityEl.value = ticket.priority;
  fillAssigneeSelect(ticketAssigneeEl, ticket.assignee);
  if (ticket.description.trim()) {
    renderDocBody(ticketDescriptionEl, ticket.description);
  } else {
    const empty = document.createElement('span');
    empty.className = 'muted';
    empty.textContent = 'No description.';
    ticketDescriptionEl.replaceChildren(empty);
  }
  renderTicketHistory(ticket.events);
  ticketNoteEl.value = '';
  setTicketControlsEnabled(!ticketSaving);
}

async function openTicket(ticketId: string): Promise<void> {
  const room = selectedRoom();
  if (!room) return;
  const token = ++ticketToken;
  currentTicket = null;
  ticketTitleEl.textContent = 'Ticket';
  ticketMetaEl.textContent = '';
  fillAssigneeSelect(ticketAssigneeEl, null);
  ticketDescriptionEl.textContent = 'Loading…';
  ticketHistoryEl.replaceChildren();
  ticketNoteEl.value = '';
  setTicketControlsEnabled(false);
  ticketOverlayEl.classList.remove('hidden');
  try {
    const answer = await service<{ ticket: Ticket }>(
      'GET',
      `/rooms/${encodeURIComponent(room.id)}/tickets/${encodeURIComponent(ticketId)}`,
    );
    if (token !== ticketToken) return;
    renderTicketDetail(answer.ticket);
  } catch (error) {
    if (token !== ticketToken) return;
    ticketDescriptionEl.textContent = errorMessage(error);
    toastError(error);
  }
}

function closeTicket(): void {
  ticketToken += 1;
  currentTicket = null;
  ticketOverlayEl.classList.add('hidden');
  ticketSaving = false;
  setTicketControlsEnabled(true);
}

async function applyTicketChange(patch: Record<string, string>, toast?: string): Promise<void> {
  const room = selectedRoom();
  const ticket = currentTicket;
  if (!room || !ticket || ticketSaving) return;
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
    await loadTickets(true);
    await refreshState();
    if (toast) void host.toast({ kind: 'success', message: toast });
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
  await applyTicketChange({ comment: note }, 'Note added to the ticket.');
}

function openTicketEditor(): void {
  ticketEditorTitleEl.value = '';
  ticketEditorDescriptionEl.value = '';
  ticketEditorPriorityEl.value = 'normal';
  fillEditorAssignees();
  ticketEditorStatusEl.textContent = 'Assigning to an agent wakes it once; assigning to you does not.';
  ticketEditorSaveBtn.disabled = false;
  ticketEditorEl.classList.remove('hidden');
  ticketEditorTitleEl.focus();
}

function closeTicketEditor(): void {
  ticketEditorEl.classList.add('hidden');
  creatingTicket = false;
  ticketEditorSaveBtn.disabled = false;
}

async function createTicketFromEditor(): Promise<void> {
  const room = selectedRoom();
  if (!room || creatingTicket) return;
  const title = ticketEditorTitleEl.value.trim();
  if (!title) {
    ticketEditorTitleEl.focus();
    return;
  }
  creatingTicket = true;
  ticketEditorSaveBtn.disabled = true;
  ticketEditorStatusEl.textContent = 'Creating…';
  try {
    const answer = await service<{ ticket: Ticket }>(
      'POST',
      `/rooms/${encodeURIComponent(room.id)}/tickets`,
      {
        title,
        description: ticketEditorDescriptionEl.value,
        priority: ticketEditorPriorityEl.value,
        assignee: ticketEditorAssigneeEl.value || undefined,
      },
    );
    ticketEditorEl.classList.add('hidden');
    await loadTickets(true);
    await refreshState();
    const assignee = answer.ticket.assignee;
    void host.toast({
      kind: 'success',
      message: `Created #${answer.ticket.num} "${answer.ticket.title}"${assignee ? ` for ${assigneeLabel(assignee)}` : ''}.`,
    });
    await openTicket(answer.ticket.id);
  } catch (error) {
    ticketEditorStatusEl.textContent = errorMessage(error);
    toastError(error);
  } finally {
    creatingTicket = false;
    ticketEditorSaveBtn.disabled = false;
  }
}

function scheduleSync(): void {
  if (!prefsLoaded || syncTimer) return;
  syncTimer = window.setTimeout(() => {
    syncTimer = null;
    void (async () => {
      try {
        const loaded = await refreshState();
        if (!loaded && selectedId && selectedId === loadedRoomId) await refreshMessages();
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
  showLoading();
  try {
    await loadPrefs();
    const loaded = await refreshState();
    if (!loaded && selectedId && selectedId === loadedRoomId) await refreshMessages();
    void loadSessions().catch(() => undefined);
    if (selectedId) inputEl.focus();
  } catch (error) {
    setEmptyCopy('Rooms are unavailable', 'The rooms service did not answer. Use Retry above.', false);
    emptyEl.classList.remove('hidden');
    chatEl.classList.add('hidden');
    showBanner(errorMessage(error), 'error', () => { void boot(); });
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
inputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    void send();
  }
});
inputEl.addEventListener('input', autosize);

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
newTicketBtn.addEventListener('click', openTicketEditor);
refreshTicketsBtn.addEventListener('click', refreshTicketsNow);
ticketCloseBtn.addEventListener('click', closeTicket);
ticketOverlayEl.addEventListener('click', (event) => {
  if (event.target === ticketOverlayEl) closeTicket();
});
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
docDeleteBtn.addEventListener('click', () => { void deleteOpenDoc(); });

docEditorCloseBtn.addEventListener('click', closeEditor);
docEditorEl.addEventListener('click', (event) => {
  if (event.target === docEditorEl) closeEditor();
});
docEditorSaveBtn.addEventListener('click', () => { void saveDoc(); });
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

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  void (async () => {
    try {
      const loaded = await refreshState();
      if (!loaded && selectedId && selectedId === loadedRoomId) await refreshMessages();
      void loadSessions(true).catch(() => undefined);
    } catch (error) {
      toastError(error);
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
    const payload = data as { reason?: unknown; kind?: unknown } | null;
    if (payload?.reason === 'recipient-limit') {
      showBanner('That message mentioned more agents than the wake cap of 12; the rest were not woken.', 'warning');
    } else if (payload?.kind === 'human') {
      showBanner('Your mentions reached the 10-per-hour human wake reserve. They are queued and will be sent when the window resets.', 'warning');
    } else {
      showBanner('The agent wake budget is used up (40 per hour). Agents will see new room messages on their next turn.', 'warning');
    }
    return;
  }
  if (topic === 'wake-failed') {
    const payload = data as { message?: unknown; retrying?: unknown } | null;
    const reason = payload?.message ? String(payload.message) : 'the session could not be reached';
    const suffix = payload?.retrying === true
      ? 'Retrying shortly; the message is still in the room.'
      : 'The message is still in the room.';
    showBanner(`Could not wake an agent: ${reason}. ${suffix}`, 'warning');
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
