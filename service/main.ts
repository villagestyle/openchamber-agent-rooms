// Agent Rooms - local service.
//
// Owns the room store on disk, serves the rail panel, and turns new room
// messages into short prompts to the mentioned sessions. The OpenCode plugin
// writes the same files, so the store works even while this process restarts.

import http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';

import { createServiceHost, type JsonValue } from '@openchamber/sdk';

import { startRemote } from './remote.ts';

const VERSION = 1;
const SERVICE_VERSION = '0.2.0';
const DATA_DIR = process.env.OPENCHAMBER_AGENT_ROOMS_DIR?.trim()
  || path.join(os.homedir(), '.openchamber-agent-rooms');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
const MESSAGES_DIR = path.join(DATA_DIR, 'messages');
const WORKSPACE_DIR = path.join(DATA_DIR, 'workspace');
const WAKE_FILE = path.join(DATA_DIR, 'wake-state.json');
const LOCK_DIR = path.join(DATA_DIR, 'rooms.lock');

// OpenChamber keeps one brief per lead (负责人) in <app data>/leads/<session>.md.
// The host gives a service its own folder under that same data dir, so the app
// data dir is two levels up. The override exists for unusual installs.
const SERVICE_DATA_DIR = process.env.OPENCHAMBER_SERVICE_DATA_DIR?.trim();
const LEADS_DIR_OVERRIDE = process.env.OPENCHAMBER_AGENT_ROOMS_LEADS_DIR?.trim();
const LEAD_ID_RE = /^ses_[A-Za-z0-9]+$/;
const LEAD_CACHE_MS = 5_000;

const WAKE_LIMIT = 50;
// The host allows 60 prompts an hour per extension. The 50 here keep 10 in
// reserve, and the split keeps agent-to-agent chatter from eating the human's
// share: 40 for agent-originated wakes, 10 held for the user's mentions.
const WAKE_AGENT_LIMIT = 40;
const WAKE_HUMAN_LIMIT = 10;
const WAKE_WINDOW_MS = 3_600_000;
// A human mention is near-immediate; agent-to-agent mentions are batched, so a
// burst of replies becomes one prompt instead of one per message.
const WAKE_DEBOUNCE_MS = 2_000;
const WAKE_AGENT_DEBOUNCE_MS = 30_000;
// `sessions.send` answers `{ sent: true }` as soon as the host accepted the
// call, even when OpenCode never queued the prompt. An idle target must leave
// idle after the send; if it does not, the prompt is owed again and the budget
// is refunded. The override keeps the delivery test quick.
const WAKE_RECEIPT_TIMEOUT_MS = (() => {
  const raw = Number(process.env.OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS);
  return Number.isFinite(raw) && raw >= 300 ? Math.min(raw, 60_000) : 12_000;
})();
const WAKE_RECEIPT_POLL_MS = 400;
const MAX_WAKE_TARGETS = 12;
const MAX_PROMPT_CHARS = 6_000;
const MAX_TEXT = 6_000;
const MAX_CHAT_TEXT = 2_000;
const MAX_DOC_BYTES = 256 * 1024;
const MAX_DOCS_PER_ROOM = 100;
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
const POLL_MS = 1_200;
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
};
type DocIndex = { v: 1; docs: Doc[] };
type DocRef = { id: string; title: string; rev: number; bytes: number };

type TicketStatus = typeof TICKET_STATUSES[number];
type TicketPriority = typeof TICKET_PRIORITIES[number];
type TicketAssignee = { sessionId: string | null; handle: string };
type TicketEventKind = 'created' | 'assigned' | 'unassigned' | 'status' | 'priority' | 'comment' | 'edited';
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
  events: TicketEvent[];
};
type TicketStore = { v: 1; next: number; tickets: Ticket[] };

type Message = {
  v: 1;
  id: string;
  roomId: string;
  ts: number;
  author: { kind: 'agent' | 'user' | 'system'; sessionId?: string; handle: string };
  text: string;
  mentions: string[];
  docRefs?: DocRef[];
  silent?: boolean;
  topic?: string;
  remoteCommandId?: string;
};

type PendingRef = {
  roomId: string;
  id: string;
  attempts: number;
};

type WakeKind = 'human' | 'agent';

type WakeBudget = { windowStart: number; agent: number; human: number };

type WakeState = {
  v: 1;
  budget: WakeBudget;
  cursors: Record<string, { lastId: string; lastTs: number }>;
  skipped: number;
  pending?: Record<string, PendingRef[]>;
};

const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HUMAN_ALIASES = new Set(['user', 'you', 'human']);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const normalize = (value: unknown) => String(value ?? '').trim().toLowerCase();
const budgetCount = (value: unknown, max: number) => Math.min(max, Math.max(0, Math.floor(Number(value) || 0)));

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

const defaultWakeState = (): WakeState => ({
  v: VERSION,
  budget: { windowStart: Date.now(), agent: 0, human: 0 },
  cursors: {},
  skipped: 0,
  pending: {},
});

async function ensureDirs(): Promise<void> {
  await fs.mkdir(MESSAGES_DIR, { recursive: true });
}

async function readStore(): Promise<Store> {
  try {
    const raw = await fs.readFile(ROOMS_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Store;
    if (!parsed || parsed.v !== VERSION || !Array.isArray(parsed.rooms)) return emptyStore();
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return emptyStore();
    throw error;
  }
}

async function writeStore(store: Store): Promise<void> {
  await ensureDirs();
  const tmp = `${ROOMS_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(store, null, 2), 'utf8');
  await fs.rename(tmp, ROOMS_FILE);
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
      docs: parsed.docs.filter((doc) => (
        doc
        && typeof doc.id === 'string'
        && DOC_ID_RE.test(doc.id)
        && typeof doc.title === 'string'
      )),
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
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(index, null, 2), 'utf8');
  await fs.rename(tmp, target);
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
  const dir = workspaceDir(roomId);
  await fs.mkdir(dir, { recursive: true });
  const target = docContentFile(roomId, doc);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, target);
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
  if (!title) throw new HttpError(400, 'Document title is required.');
  if (title.length > MAX_DOC_TITLE) {
    throw new HttpError(400, `Document title is longer than ${MAX_DOC_TITLE} characters.`);
  }
  return title;
}

function cleanDocContent(value: unknown): string {
  const content = String(value ?? '');
  if (Buffer.byteLength(content, 'utf8') > MAX_DOC_BYTES) {
    throw new HttpError(413, `Document is larger than ${Math.round(MAX_DOC_BYTES / 1024)} KB.`);
  }
  return content;
}

function cleanDocSummary(value: unknown, content: string): string {
  const explicit = String(value ?? '').trim().replace(/\s+/g, ' ');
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

function docView(doc: Doc) {
  return {
    id: doc.id,
    roomId: doc.roomId,
    title: doc.title,
    format: doc.format,
    summary: doc.summary,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    author: doc.author,
    updatedBy: doc.updatedBy,
    bytes: doc.bytes,
    rev: doc.rev,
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

let leadCache: { at: number; dir: string | null; ids: string[] } = { at: 0, dir: null, ids: [] };

async function leadSnapshot(): Promise<{ dir: string | null; ids: string[] }> {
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

async function appendMessage(roomId: string, message: Message): Promise<void> {
  await ensureDirs();
  await fs.appendFile(roomFile(roomId), `${JSON.stringify(message)}\n`, 'utf8');
}

async function readMessages(roomId: string): Promise<Message[]> {
  try {
    const raw = await fs.readFile(roomFile(roomId), 'utf8');
    const messages: Message[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line) as Message;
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
    author,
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
    message.author.kind !== 'system'
    && message.ts > (member.lastReadAt ?? 0)
    && message.author.sessionId !== member.sessionId
  )).length;
}

// ---------------------------------------------------------------------------
// Wake state

let wakeState: WakeState = defaultWakeState();

async function loadWakeState(): Promise<void> {
  try {
    const raw = await fs.readFile(WAKE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as WakeState & { budget?: { count?: number } };
    if (!parsed || parsed.v !== VERSION) return;
    const saved = parsed.budget ?? { windowStart: Date.now(), agent: 0, human: 0 };
    // v0.1.7 and earlier kept one undifferentiated `count`. Charge it to the
    // agent pool first, so a restart does not hand the user a fresh quota the
    // old window had already spent.
    const split = typeof (saved as { agent?: unknown }).agent === 'number'
      && typeof (saved as { human?: unknown }).human === 'number';
    const legacy = budgetCount((saved as { count?: number }).count, WAKE_LIMIT);
    const agent = split ? budgetCount(saved.agent, WAKE_AGENT_LIMIT) : Math.min(legacy, WAKE_AGENT_LIMIT);
    const human = split
      ? budgetCount(saved.human, WAKE_HUMAN_LIMIT)
      : Math.min(Math.max(0, legacy - agent), WAKE_HUMAN_LIMIT);
    wakeState = {
      v: VERSION,
      budget: {
        windowStart: Number(saved.windowStart) || Date.now(),
        agent,
        human,
      },
      cursors: parsed.cursors && typeof parsed.cursors === 'object' ? parsed.cursors : {},
      skipped: Number(parsed.skipped) || 0,
      pending: parsed.pending && typeof parsed.pending === 'object' ? parsed.pending : {},
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn('Agent Rooms: could not read wake state:', error);
    }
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
    armWake(sessionId, RESTORE_WAKE_DELAY_MS, 'agent');
  }
  if (changed) await flushWakeState();
}

let saveChain: Promise<void> = Promise.resolve();
let saveTimer: NodeJS.Timeout | null = null;

function flushWakeState(): Promise<void> {
  const payload = JSON.stringify(wakeState, null, 2);
  saveChain = saveChain.then(async () => {
    await ensureDirs();
    const tmp = `${WAKE_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, payload, 'utf8');
    await fs.rename(tmp, WAKE_FILE);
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
// Durable pending wakes
//
// The scan advances the room cursor, so a mention that was scheduled but not
// delivered (the 2 s debounce, a host refusal, a restart) would otherwise be
// lost. Each target session keeps the message ids it still owes a prompt for;
// an entry is removed only after `sessions.send` succeeds.

const MAX_PENDING_PER_SESSION = 50;
const MAX_WAKE_ATTEMPTS = 5;
const RESTORE_WAKE_DELAY_MS = 750;
const refKey = (ref: { roomId: string; id: string }) => `${ref.roomId}|${ref.id}`;

function rememberPending(sessionId: string, message: Message): void {
  if (!wakeState.pending) wakeState.pending = {};
  const list = wakeState.pending[sessionId] ?? (wakeState.pending[sessionId] = []);
  const key = refKey(message);
  if (list.some((ref) => refKey(ref) === key)) return;
  list.push({ roomId: message.roomId, id: message.id, attempts: 0 });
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
  for (const ref of refs) {
    let list = cache.get(ref.roomId);
    if (!list) {
      list = await readMessages(ref.roomId);
      cache.set(ref.roomId, list);
    }
    const message = list.find((entry) => entry.id === ref.id);
    if (!message) continue;
    messages.push(message);
    kept.push(ref);
  }
  if (kept.length !== refs.length) {
    if (kept.length) wakeState.pending![sessionId] = kept;
    else delete wakeState.pending![sessionId];
    scheduleSave();
  }
  messages.sort((a, b) => a.ts - b.ts);
  return { messages, refs: kept };
}

function refundBudget(windowStart: number, kind: WakeKind): void {
  if (wakeState.budget.windowStart !== windowStart) return;
  if (wakeState.budget[kind] <= 0) return;
  wakeState.budget[kind] -= 1;
  scheduleSave();
}

function budgetView() {
  const now = Date.now();
  const expired = now - wakeState.budget.windowStart >= WAKE_WINDOW_MS;
  const agent = expired ? 0 : wakeState.budget.agent;
  const human = expired ? 0 : wakeState.budget.human;
  return {
    limit: WAKE_LIMIT,
    used: agent + human,
    resetAt: expired ? now + WAKE_WINDOW_MS : wakeState.budget.windowStart + WAKE_WINDOW_MS,
    skipped: wakeState.skipped,
    agent: { used: agent, limit: WAKE_AGENT_LIMIT },
    human: { used: human, limit: WAKE_HUMAN_LIMIT },
  };
}

function takeBudget(kind: WakeKind): boolean {
  const now = Date.now();
  const budget = wakeState.budget;
  if (now - budget.windowStart >= WAKE_WINDOW_MS) {
    budget.windowStart = now;
    budget.agent = 0;
    budget.human = 0;
  }
  const used = budget.agent + budget.human;
  const kindLimit = kind === 'human' ? WAKE_HUMAN_LIMIT : WAKE_AGENT_LIMIT;
  if (used >= WAKE_LIMIT || budget[kind] >= kindLimit) {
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

type WakeTimer = { timer: NodeJS.Timeout; dueAt: number };

// One timer per target session. A human mention shortens an agent coalescing
// window, so the user's @ is never queued behind agent chatter.
const wakeTimers = new Map<string, WakeTimer>();
const delivering = new Set<string>();

function armWake(sessionId: string, delay: number, kind: WakeKind): void {
  const existing = wakeTimers.get(sessionId);
  if (existing) {
    const remaining = existing.dueAt - Date.now();
    if (kind !== 'human' || remaining <= WAKE_DEBOUNCE_MS) return;
    clearTimeout(existing.timer);
  }
  const wait = Math.max(0, delay);
  const timer = setTimeout(() => {
    wakeTimers.delete(sessionId);
    void deliverWake(sessionId);
  }, wait);
  timer.unref?.();
  wakeTimers.set(sessionId, { timer, dueAt: Date.now() + wait });
}

function resolveTargets(room: Room, message: Message): Member[] {
  const authorId = message.author.kind === 'agent' ? message.author.sessionId : undefined;
  const mentioned = new Set(message.mentions.map(normalize));
  if (message.author.kind === 'system' && !mentioned.size) return [];
  if (mentioned.has('everyone') || (room.notify === 'all' && message.author.kind !== 'system')) {
    return room.members.filter((member) => member.sessionId !== authorId);
  }
  if (!mentioned.size) return [];
  return room.members.filter((member) => (
    mentioned.has(member.handle) && member.sessionId !== authorId
  ));
}

function scheduleWake(room: Room, message: Message): void {
  if (message.silent) return;
  const allTargets = resolveTargets(room, message);
  const targets = allTargets.slice(0, MAX_WAKE_TARGETS);
  if (allTargets.length > targets.length) {
    void emit('wake-skipped', {
      roomId: room.id,
      reason: 'recipient-limit',
      dropped: allTargets.slice(MAX_WAKE_TARGETS).map((member) => member.handle),
    });
  }
  const kind: WakeKind = message.author.kind === 'user' ? 'human' : 'agent';
  // Only agent chatter waits: a ticket assignment or an add carries a system
  // message and should still reach the target quickly.
  const delay = message.author.kind === 'agent' ? WAKE_AGENT_DEBOUNCE_MS : WAKE_DEBOUNCE_MS;
  for (const member of targets) {
    rememberPending(member.sessionId, message);
    armWake(member.sessionId, delay, kind);
  }
}

function composeWake(
  groups: { room: Room; member: Member; messages: Message[] }[],
): string {
  const lines = ['[Agent Rooms] You have new messages in a shared room.'];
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
    lines.push(`Read the room with room_read { "room": ${JSON.stringify(group.room.id)} } and reply with room_post. Check assigned tickets with room_ticket_list; put long reports, specs and notes in room_doc_write, not in chat.`);
  }
  lines.push('');
  lines.push('Answer in the room, not in this chat; this is only the notification.');
  return lines.join('\n').slice(0, MAX_PROMPT_CHARS);
}

class WakeNotDeliveredError extends Error {
  readonly code = 'WAKE_NOT_DELIVERED';

  constructor() {
    super('the session stayed idle after the wake prompt');
    this.name = 'WakeNotDeliveredError';
  }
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
  console.warn(`Agent Rooms: ${sessionId} stayed ${last} after the wake prompt; re-queueing it`);
  return false;
}

async function deliverWake(sessionId: string): Promise<void> {
  if (delivering.has(sessionId)) {
    // A send is in flight; whatever arrived meanwhile stays pending and goes out
    // after it, merged into one prompt.
    armWake(sessionId, WAKE_DEBOUNCE_MS, 'agent');
    return;
  }
  delivering.add(sessionId);
  let budgetWindow = 0;
  let budgetKind: WakeKind = 'agent';
  let budgetTaken = false;
  let messages: Message[] = [];
  try {
    const resolved = await resolvePending(sessionId);
    messages = resolved.messages;
    if (!messages.length) return;
    const store = await readStore();
    const groups: { room: Room; member: Member; messages: Message[] }[] = [];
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
      return;
    }
    // The human pool pays only when the user is actually behind the batch.
    const kind: WakeKind = messages.some((message) => message.author.kind === 'user') ? 'human' : 'agent';
    if (!takeBudget(kind)) {
      await emit('wake-skipped', {
        sessionId,
        reason: 'budget',
        kind,
        rooms: groups.map((group) => group.room.id),
      });
      // Keep the messages pending and try again when the hourly window resets.
      const wait = Math.min(WAKE_WINDOW_MS, Math.max(30_000, budgetView().resetAt - Date.now() + 5_000));
      armWake(sessionId, wait, 'agent');
      return;
    }
    budgetWindow = wakeState.budget.windowStart;
    budgetKind = kind;
    budgetTaken = true;
    // Ask before sending: only an idle target gives a clear receipt (it must
    // leave idle). A busy target already has a run; its prompt queues, and a
    // status that stays busy proves nothing either way.
    const before = await host.sessions.status(sessionId).catch(() => null);
    const prompt = composeWake(groups);
    await host.sessions.send(sessionId, prompt);
    if (before?.status === 'idle' && !(await waitForWakeStart(sessionId))) {
      throw new WakeNotDeliveredError();
    }
    budgetTaken = false;
    if (forgetPending(sessionId, messages)) await flushWakeState();
    await emit('wake', {
      sessionId,
      rooms: groups.map((group) => group.room.id),
      handles: groups.map((group) => group.member.handle),
      kind,
    });
  } catch (error) {
    if (budgetTaken) refundBudget(budgetWindow, budgetKind);
    const attempts = bumpAttempts(sessionId, messages);
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`Agent Rooms: could not wake ${sessionId} (attempt ${attempts}):`, detail);
    if (attempts <= MAX_WAKE_ATTEMPTS) {
      scheduleSave();
      const delay = Math.min(60_000, 5_000 * 2 ** Math.max(0, attempts - 1));
      armWake(sessionId, delay, 'agent');
      await emit('wake-failed', { sessionId, message: wakeErrorText(error), retrying: true });
      return;
    }
    if (forgetPending(sessionId, messages)) await flushWakeState();
    await emit('wake-failed', { sessionId, message: wakeErrorText(error), retrying: false });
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
      return 'the hourly prompt limit was reached';
    case 'SESSION_NOT_FOUND':
      return 'the session no longer exists';
    case 'HOST_UNAVAILABLE':
      return 'OpenChamber did not answer';
    case 'WAKE_NOT_DELIVERED':
      return 'the session stayed idle after the wake prompt';
    default:
      return typeof code === 'string' && code ? `the host refused the wake (${code})` : 'the host did not accept the wake';
  }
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
      if (fresh.some((message) => !message.silent)) newMessages = true;
    }
    if (cursorsChanged) await flushWakeState();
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

const json = (res: http.ServerResponse, status: number, body: JsonValue): void => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

const MAX_BODY_CHARS = 1_000_000;

const readBody = (req: http.IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  let body = '';
  let tooLarge = false;
  req.on('data', (chunk) => {
    if (tooLarge) return;
    body += chunk;
    if (body.length > MAX_BODY_CHARS) {
      tooLarge = true;
      body = '';
    }
  });
  req.on('end', () => {
    if (tooLarge) reject(new HttpError(413, 'Request body is too large.'));
    else resolve(body);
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
        author: last.author,
        text: last.text,
        mentions: last.mentions,
      }
      : null,
  };
}

async function stateAnswer() {
  const store = await readStore();
  const leadData = await leadSnapshot();
  const rooms = [];
  for (const room of store.rooms) {
    const messages = await readMessages(room.id);
    const docs = await readDocIndex(room.id);
    const tickets = await readTicketStore(room.id).catch(() => null);
    const ticketList = tickets?.tickets ?? [];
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
    });
  }
  rooms.sort((a, b) => (b.lastMessage?.ts ?? b.createdAt) - (a.lastMessage?.ts ?? a.createdAt));
  return {
    version: VERSION,
    storage: DATA_DIR,
    wake: budgetView(),
    leads: leadData.ids,
    leadsDir: leadData.dir,
    rooms,
  };
}

async function listDocs(roomId: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  const index = await readDocIndex(room.id);
  const docs = index.docs
    .map(docView)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return { roomId: room.id, docs };
}

async function readDocDetail(roomId: string, docId: string) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, 'Room not found.');
  const index = await readDocIndex(room.id);
  const doc = findDoc(index, docId);
  if (!doc) throw new HttpError(404, 'Document not found.');
  const content = await readDocContent(room.id, doc);
  return { doc: docView(doc), content };
}

async function createDoc(roomId: string, input: { title?: unknown; content?: unknown; summary?: unknown; format?: unknown }) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const index = await readDocIndex(room.id);
    if (index.docs.length >= MAX_DOCS_PER_ROOM) {
      throw new HttpError(409, `This room already has ${MAX_DOCS_PER_ROOM} documents. Delete one first.`);
    }
    const title = cleanDocTitle(input.title);
    const duplicate = index.docs.find((doc) => normalize(doc.title) === normalize(title));
    if (duplicate) {
      throw new HttpError(409, `A document named "${duplicate.title}" already exists (${duplicate.id}). Update it instead.`);
    }
    const content = cleanDocContent(input.content);
    const format = cleanDocFormat(input.format);
    const now = Date.now();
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
    };
    await writeDocContent(room.id, doc, content);
    index.docs.push(doc);
    await writeDocIndex(room.id, index);
    await appendDocEvent(
      room,
      `Document "${title}" added by the user (${doc.id}, rev ${doc.rev}, ${formatBytes(doc.bytes)}).`,
      doc,
    );
    return docView(doc);
  });
}

async function updateDoc(
  roomId: string,
  docId: string,
  input: { title?: unknown; content?: unknown; summary?: unknown; format?: unknown },
) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const index = await readDocIndex(room.id);
    const doc = findDoc(index, docId);
    if (!doc) throw new HttpError(404, 'Document not found.');
    const title = input.title === undefined ? doc.title : cleanDocTitle(input.title);
    if (title !== doc.title) {
      const duplicate = index.docs.find((entry) => entry.id !== doc.id && normalize(entry.title) === normalize(title));
      if (duplicate) {
        throw new HttpError(409, `A document named "${duplicate.title}" already exists (${duplicate.id}).`);
      }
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
      updatedAt: Date.now(),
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
    return docView(next);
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
  return Boolean(assignee) && !assignee?.sessionId;
}

function ticketAssigneeLabel(assignee: TicketAssignee | null | undefined): string {
  if (!assignee) return 'unassigned';
  return isUserAssignee(assignee) ? 'the user' : `@${assignee.handle}`;
}

function sameTicketAssignee(a: TicketAssignee | null, b: TicketAssignee | null): boolean {
  if (!a || !b) return a === b;
  return a.sessionId === b.sessionId && a.handle === b.handle;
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
      tickets: parsed.tickets.filter((ticket) => (
        ticket
        && typeof ticket.id === 'string'
        && TICKET_ID_RE.test(ticket.id)
        && typeof ticket.title === 'string'
        && Array.isArray(ticket.events)
      )),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return emptyTicketStore();
    throw error;
  }
}

async function writeTicketStore(roomId: string, store: TicketStore): Promise<void> {
  await fs.mkdir(TICKETS_DIR, { recursive: true });
  const target = ticketFile(roomId);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(store, null, 2), 'utf8');
  await fs.rename(tmp, target);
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
  if (!title) throw new HttpError(400, 'Ticket title is required.');
  if (title.length > MAX_TICKET_TITLE) {
    throw new HttpError(400, `Ticket title is longer than ${MAX_TICKET_TITLE} characters.`);
  }
  return title;
}

function cleanTicketDescription(value: unknown): string {
  const description = String(value ?? '');
  if (description.length > MAX_TICKET_DESCRIPTION) {
    throw new HttpError(400, `Ticket description is longer than ${MAX_TICKET_DESCRIPTION} characters.`);
  }
  return description;
}

function cleanTicketComment(value: unknown): string {
  const comment = String(value ?? '').trim();
  if (!comment) throw new HttpError(400, 'The note is empty.');
  if (comment.length > MAX_TICKET_COMMENT) {
    throw new HttpError(400, `A note is limited to ${MAX_TICKET_COMMENT} characters.`);
  }
  return comment;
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
    return { sessionId: null, handle: USER_ASSIGNEE_HANDLE };
  }
  if (alias === 'me') {
    const self = actor.sessionId ? memberOf(room, actor.sessionId) : null;
    if (self) return { sessionId: self.sessionId, handle: self.handle };
    if (actor.kind === 'user') return { sessionId: null, handle: USER_ASSIGNEE_HANDLE };
    throw new HttpError(400, 'There is no agent session to assign this ticket to.');
  }
  const member = findMemberRef(room, raw);
  if (!member) {
    throw new HttpError(400, `Assignee must be a room member, "user" for the human, or "me": @${room.members.map((entry) => entry.handle).join(', @') || 'no members'}.`);
  }
  return { sessionId: member.sessionId, handle: member.handle };
}

function ticketSummary(ticket: Ticket) {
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
    eventCount: ticket.events.length,
    lastEvent: ticket.events[ticket.events.length - 1] ?? null,
  };
}

function ticketDetail(ticket: Ticket) {
  return {
    ...ticketSummary(ticket),
    description: ticket.description,
    events: ticket.events,
  };
}

async function appendTicketSignal(room: Room, text: string): Promise<void> {
  await appendMessage(room.id, messageFor(
    room,
    { kind: 'system', handle: 'rooms' },
    text,
    [],
    true,
    'ticket',
  ));
}

async function appendTicketAssignment(room: Room, ticket: Ticket, assignee: TicketAssignee): Promise<void> {
  await appendMessage(room.id, messageFor(
    room,
    { kind: 'system', handle: 'rooms' },
    `Ticket #${ticket.num} "${ticket.title}" (${ticket.id}) is assigned to ${ticketAssigneeLabel(assignee)}.`,
    isUserAssignee(assignee) ? [] : [assignee.handle],
  ));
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
  return { roomId: room.id, ticket: ticketDetail(ticket) };
}

async function createTicket(
  roomId: string,
  input: { title?: unknown; description?: unknown; priority?: unknown; assignee?: unknown },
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
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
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
    if (assignee && assignee.sessionId !== actor.sessionId) {
      await appendTicketAssignment(room, ticket, assignee);
    } else {
      await appendTicketSignal(room, `Ticket #${ticket.num} "${ticket.title}" created (${ticket.id}).`);
    }
    return { room, ticket };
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
  },
  actor: DocAuthor = PANEL_AUTHOR,
) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    const ticketStore = await readTicketStore(room.id);
    const ticket = findTicket(ticketStore, ticketRef);
    if (!ticket) throw new HttpError(404, 'Ticket not found.');
    const now = Date.now();
    const events: TicketEvent[] = [];
    let assignmentChanged = false;
    let nextAssignee: TicketAssignee | null = ticket.assignee;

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
    if (!events.length) throw new HttpError(400, 'No ticket change was provided.');
    if (ticket.events.length + events.length > MAX_TICKET_EVENTS) {
      throw new HttpError(409, 'This ticket history is full. Create a new ticket for further work.');
    }
    ticket.events.push(...events);
    ticket.updatedAt = now;
    await writeTicketStore(room.id, ticketStore);

    if (assignmentChanged && nextAssignee && nextAssignee.sessionId !== actor.sessionId) {
      await appendTicketAssignment(room, ticket, nextAssignee);
    } else {
      const summary = events.map((event) => event.text).join(' ');
      await appendTicketSignal(
        room,
        `Ticket #${ticket.num} "${ticket.title}" updated: ${summary.length > 400 ? `${summary.slice(0, 400)}…` : summary}`,
      );
    }
    return { room, ticket, assignmentChanged };
  });
}

async function createRoom(name: string) {
  const clean = name.trim();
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

async function postAsUser(roomId: string, input: { text?: unknown; mentions?: unknown; docs?: unknown }, remote?: { id: string; expiresAt: number }) {
  const text = String(input.text ?? '').trim();
  if (!text) throw new HttpError(400, 'Message text is empty.');
  if (text.length > MAX_TEXT) throw new HttpError(400, `Message text is longer than ${MAX_TEXT} characters.`);
  const result = await withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, 'Room not found.');
    if (remote) {
      if (room.remote !== true) throw new HttpError(403, 'This room is no longer shared.');
      const previous = (await readMessages(room.id)).find((entry) => entry.remoteCommandId === remote.id);
      if (previous) return { message: previous, humanMentioned: false, targets: [], docRefs: previous.docRefs ?? [], unresolvedDocs: [] };
      if (remote.expiresAt <= Date.now()) throw new HttpError(409, 'The remote command expired.');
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
    await appendMessage(room.id, message);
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
  return {
    messages: sliced,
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
  const docs = [];
  for (const doc of index.docs) {
    docs.push({ ...docView(doc), content: await readDocContent(room.id, doc) });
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
    tickets: ticketStore.tickets.map(ticketDetail),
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

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function route(method: string, url: URL, body: string): Promise<JsonValue> {
  const pathname = url.pathname;
  if (pathname === '/state' && method === 'GET') return stateAnswer();

  const remoteMessage = pathname.match(/^\/sync\/rooms\/([^/]+)\/message$/);
  if (remoteMessage && method === 'POST') {
    const input = parseJson<{ commandId?: unknown; expiresAt?: unknown; text?: unknown; mentions?: unknown; docs?: unknown }>(body);
    if (typeof input.commandId !== 'string' || !/^cmd_[a-z0-9_]+$/.test(input.commandId)
      || typeof input.expiresAt !== 'number' || !Number.isFinite(input.expiresAt)) {
      throw new HttpError(400, 'A valid remote command identity and expiry are required.');
    }
    return postAsUser(decodeURIComponent(remoteMessage[1]!), input, { id: input.commandId, expiresAt: input.expiresAt });
  }

  const syncMatch = pathname.match(/^\/sync\/rooms\/([^/]+)\/(messages|docs|tickets|runtime)$/);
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
    return syncRoomRuntime(roomId);
  }

  if (pathname === '/rooms' && method === 'POST') {
    const input = parseJson<{ name?: unknown }>(body);
    const room = await createRoom(String(input.name ?? ''));
    const messages = await readMessages(room.id);
    void emit('rooms-changed', { at: Date.now() });
    return { room: roomView(room, messages[messages.length - 1] ?? null, messages.length) };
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
      const input = parseJson<{ title?: unknown; content?: unknown; summary?: unknown; format?: unknown }>(body);
      const doc = await createDoc(roomId, input);
      void emit('rooms-changed', { at: Date.now() });
      return { doc };
    }
    if (docId && method === 'GET') return readDocDetail(roomId, docId);
    if (docId && method === 'PATCH') {
      const input = parseJson<{ title?: unknown; content?: unknown; summary?: unknown; format?: unknown }>(body);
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
      const input = parseJson<{ title?: unknown; description?: unknown; priority?: unknown; assignee?: unknown }>(body);
      const result = await createTicket(roomId, input, PANEL_AUTHOR);
      void emit('tickets-changed', { roomId: result.room.id, ticketId: result.ticket.id });
      return { ticket: ticketDetail(result.ticket) };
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
      }>(body);
      const result = await updateTicket(roomId, ticketId, input, PANEL_AUTHOR);
      void emit('tickets-changed', { roomId: result.room.id, ticketId: result.ticket.id });
      return { ticket: ticketDetail(result.ticket) };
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
    const input = parseJson<{ text?: unknown; mentions?: unknown }>(body);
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

const server = http.createServer((req, res) => {
  if (!authorized(req.headers.authorization)) {
    json(res, 401, { error: 'unauthorized' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/health') {
    json(res, 200, { ok: true, version: VERSION });
    return;
  }
  readBody(req)
    .then((body) => route(req.method ?? 'GET', url, body))
    .then((answer) => json(res, 200, answer))
    .catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (status >= 500) console.warn('Agent Rooms: request failed:', error);
      json(res, status, { error: message });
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

async function main(): Promise<void> {
  await ensureDirs();
  await loadWakeState();
  await restorePendingWakes();
  await seedExistingCursors();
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
  }).catch((error) => {
    console.warn('Agent Rooms Hub: remote client stopped:', error);
  });
  void scan();
  setInterval(() => { void scan(); }, POLL_MS);
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void flushWakeState().finally(() => process.exit(0));
  });
}

void main().catch((error) => {
  console.error('Agent Rooms service failed to start:', error);
  process.exit(1);
});
