// Agent Rooms Hub - the remote side of the multi-node room console.
//
// One Hub serves many OpenChamber nodes. A node keeps its own rooms and is the
// only writer of their data; the Hub stores a synced copy for remote viewing and
// routes small, allow-listed commands back to the owning node. Nodes connect
// outbound, so no OpenChamber instance needs an inbound port.

import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
import { createHash, createPrivateKey, createPublicKey, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { addressAllowed, allowsEntireAddressFamily, hubUrl, isLoopbackAddress, parseAddressRanges } from '../shared/vpn.ts';
import { createBrowserAuth } from './security.ts';
import { externalSessionPayload } from '../shared/session-id-text.js';
import {
  HUB_CAPABILITIES,
  INQUIRY_GROUP_KIND,
  collectInquiryAnswerErrors,
  isApprovalDecidePayload,
  isApprovalStatus,
  isApprovalView,
  normalizeInquiryAnswers,
  type ApprovalDecidePayload,
  type ApprovalUpsertEvent,
  type ApprovalView,
  type InquiryAnswer,
} from '../shared/approval-protocol.ts';
import {
  loadOrCreateVapidKeys,
  normalizePushSubscription,
  sendWebPush,
  type PushSubscription,
  type VapidKeys,
} from './web-push.ts';

import {
  COMMAND_TTL_MS,
  MAX_COMMANDS_PER_POLL,
  MAX_SYNC_EVENTS_PER_BATCH,
  NODE_OFFLINE_AFTER_MS,
  REGISTRATION_TTL_MS,
  REMOTE_PROTOCOL_VERSION,
  isAuthorView,
  isCommandInput,
  isDocFormat,
  isHandle,
  isLeaderStatusView,
  isMessageView,
  isRecord,
  isRoomNotify,
  isRoomQuotaSummary,
  isRuntimeStatus,
  isTicketDueAt,
  isTicketPriority,
  isTicketStatus,
  type CommandInput,
  type CommandView,
  type DocSnapshot,
  type LeaderStatusView,
  type NodeRegisterRequest,
  type NodeView,
  type RoomQuotaSummary,
  type RoomSnapshot,
  type RoomView,
  type SyncBatchRequest,
  type SyncEvent,
  type TicketView,
} from '../shared/remote-protocol.ts';

const HUB_VERSION = '0.5.3';
const port = Number(process.env.HUB_PORT) || 8787;
const host = process.env.HUB_HOST?.trim() || '127.0.0.1';
const dataDir = process.env.HUB_DATA_DIR?.trim() || path.join(process.cwd(), 'hub-data');
const publicDir = process.env.HUB_PUBLIC_DIR?.trim()
  || path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const adminToken = process.env.HUB_ADMIN_TOKEN?.trim() || '';
const maxBodyBytes = Number(process.env.HUB_MAX_BODY_BYTES) || 4 * 1024 * 1024;
const ticketWrites = process.env.HUB_ENABLE_TICKET_WRITES === '1';
const normalizedHost = host.replace(/^\[|\]$/g, '');
const origin = hubUrl(process.env.HUB_ORIGIN?.trim()
  || `http://${normalizedHost.includes(':') ? `[${normalizedHost}]` : normalizedHost}:${port}`).origin;
const wildcardBind = normalizedHost === '0.0.0.0' || normalizedHost === '::';
const allowWildcardBind = process.env.HUB_ALLOW_WILDCARD_BIND === '1';
if (isIP(normalizedHost) === 0 || (wildcardBind && !allowWildcardBind)) {
  throw new Error('HUB_HOST must be an IP literal. Wildcard binds require HUB_ALLOW_WILDCARD_BIND=1 and a host firewall allowlist.');
}
if (origin.startsWith('http:') && !isLoopbackAddress(normalizedHost)) {
  throw new Error('An HTTP development Hub must bind to a loopback IP. Network listeners require HTTPS.');
}
const publicOrigin = !isLoopbackAddress(new URL(origin).hostname);
const internetFacingBind = wildcardBind || !isLoopbackAddress(normalizedHost);
const tlsCertFile = process.env.HUB_TLS_CERT_FILE?.trim() || '';
const tlsKeyFile = process.env.HUB_TLS_KEY_FILE?.trim() || '';
if (internetFacingBind && origin.startsWith('http:')) {
  throw new Error('A public Hub origin must use HTTPS.');
}
if (origin.startsWith('https:') && (!tlsCertFile || !tlsKeyFile)) {
  throw new Error('HUB_TLS_CERT_FILE and HUB_TLS_KEY_FILE are required for an HTTPS Hub.');
}
let tlsMaterial: { cert: Buffer; key: Buffer } | null = null;
if (origin.startsWith('https:')) {
  const certPem = await fs.readFile(tlsCertFile);
  const keyPem = await fs.readFile(tlsKeyFile);
  const certificate = new X509Certificate(certPem);
  const hostname = new URL(origin).hostname.replace(/^\[|\]$/g, '');
  const matchedName = isIP(hostname) ? certificate.checkIP(hostname) : certificate.checkHost(hostname, { subject: 'never' });
  if (!matchedName) throw new Error('The TLS certificate SAN does not match HUB_ORIGIN.');
  const now = Date.now();
  if (now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo)) {
    throw new Error('The TLS certificate is not currently valid.');
  }
  const privatePublicKey = createPublicKey(createPrivateKey(keyPem)).export({ type: 'spki', format: 'der' });
  const certificatePublicKey = certificate.publicKey.export({ type: 'spki', format: 'der' });
  if (privatePublicKey.length !== certificatePublicKey.length || !timingSafeEqual(privatePublicKey, certificatePublicKey)) {
    throw new Error('The TLS private key does not match the certificate.');
  }
  tlsMaterial = { cert: certPem, key: keyPem };
}
const configuredRanges = process.env.HUB_ALLOWED_CIDRS?.trim() || '';
const allowedRanges = parseAddressRanges(configuredRanges || (isLoopbackAddress(normalizedHost) ? '127.0.0.1/32,::1/128' : ''));
if (!allowedRanges.length) throw new Error('HUB_ALLOWED_CIDRS is required. List the fixed public source IPs/CIDRs for phones and nodes.');
if ((publicOrigin || internetFacingBind)
  && (allowsEntireAddressFamily(allowedRanges, 4) || allowsEntireAddressFamily(allowedRanges, 6))) {
  throw new Error('HUB_ALLOWED_CIDRS must not allow the entire Internet for a public Hub.');
}

if (!adminToken) {
  console.error('HUB_ADMIN_TOKEN is required. The Hub refuses to start without an admin token.');
  process.exit(1);
}
if (adminToken.length < 32) {
  console.error('HUB_ADMIN_TOKEN must contain at least 32 characters. Generate a random secret before starting the Hub.');
  process.exit(1);
}
const browserAuth = createBrowserAuth(adminToken, origin);

await fs.mkdir(dataDir, { recursive: true });
const vapidSubject = process.env.HUB_VAPID_SUBJECT?.trim() || `mailto:admin@${new URL(origin).hostname}`;
const vapid: VapidKeys = await loadOrCreateVapidKeys(dataDir, vapidSubject);
const db = new DatabaseSync(path.join(dataDir, 'hub.sqlite'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec(`
  CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '',
    secret_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS registration_tokens (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS rooms (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    notify TEXT NOT NULL DEFAULT 'mentions',
    owner TEXT,
    lead_handle TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    doc_count INTEGER NOT NULL DEFAULT 0,
    ticket_count INTEGER NOT NULL DEFAULT 0,
    last_message_json TEXT,
    quota_json TEXT,
    leader_status_json TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (node_id, room_id)
  );

  CREATE TABLE IF NOT EXISTS members (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    handle TEXT NOT NULL,
    joined_at INTEGER NOT NULL DEFAULT 0,
    runtime TEXT NOT NULL DEFAULT 'unknown',
    runtime_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (node_id, room_id, handle)
  );

  CREATE TABLE IF NOT EXISTS messages (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    author_json TEXT NOT NULL,
    text TEXT NOT NULL,
    mentions_json TEXT NOT NULL,
    doc_refs_json TEXT,
    notice INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (node_id, room_id, message_id)
  );
  CREATE INDEX IF NOT EXISTS messages_room_ts ON messages(node_id, room_id, ts);

  CREATE TABLE IF NOT EXISTS docs (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    doc_id TEXT NOT NULL,
    title TEXT NOT NULL,
    format TEXT NOT NULL,
    summary TEXT NOT NULL,
    rev INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    author_json TEXT NOT NULL,
    updated_by_json TEXT NOT NULL,
    content TEXT NOT NULL,
    ticket_id TEXT,
    archived_at INTEGER,
    PRIMARY KEY (node_id, room_id, doc_id)
  );

  CREATE TABLE IF NOT EXISTS tickets (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    ticket_id TEXT NOT NULL,
    num INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL,
    priority TEXT NOT NULL,
    assignee_json TEXT,
    created_by_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    events_json TEXT NOT NULL,
    due_at INTEGER,
    PRIMARY KEY (node_id, room_id, ticket_id)
  );

  CREATE TABLE IF NOT EXISTS commands (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    delivered_at INTEGER,
    completed_at INTEGER,
    result_json TEXT,
    error TEXT,
    idempotency_key TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS commands_idempotency
    ON commands(node_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS commands_node_status ON commands(node_id, status, created_at);

  CREATE TABLE IF NOT EXISTS sync_events (
    event_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    received_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sync_state (
    node_id TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS approvals (
    node_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    approval_id TEXT NOT NULL,
    status TEXT NOT NULL,
    version INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    pushed_at INTEGER,
    PRIMARY KEY (node_id, room_id, approval_id)
  );
  CREATE INDEX IF NOT EXISTS approvals_status ON approvals(status, updated_at);
  CREATE INDEX IF NOT EXISTS approvals_room ON approvals(node_id, room_id, status);

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expiration_time INTEGER,
    user_agent TEXT
  );
`);
if (!(db.prepare('PRAGMA table_info(rooms)').all() as Array<{ name: string }>).some((column) => column.name === 'sync_enabled')) {
  db.exec('ALTER TABLE rooms ADD COLUMN sync_enabled INTEGER NOT NULL DEFAULT 1');
}
if (!(db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).some((column) => column.name === 'notice')) {
  db.exec('ALTER TABLE messages ADD COLUMN notice INTEGER NOT NULL DEFAULT 0');
}
if (!(db.prepare('PRAGMA table_info(rooms)').all() as Array<{ name: string }>).some((column) => column.name === 'quota_json')) {
  db.exec('ALTER TABLE rooms ADD COLUMN quota_json TEXT');
}
if (!(db.prepare('PRAGMA table_info(rooms)').all() as Array<{ name: string }>).some((column) => column.name === 'leader_status_json')) {
  db.exec('ALTER TABLE rooms ADD COLUMN leader_status_json TEXT');
}
if (!(db.prepare('PRAGMA table_info(docs)').all() as Array<{ name: string }>).some((column) => column.name === 'ticket_id')) {
  db.exec('ALTER TABLE docs ADD COLUMN ticket_id TEXT');
}
if (!(db.prepare('PRAGMA table_info(docs)').all() as Array<{ name: string }>).some((column) => column.name === 'archived_at')) {
  db.exec('ALTER TABLE docs ADD COLUMN archived_at INTEGER');
}
if (!(db.prepare('PRAGMA table_info(tickets)').all() as Array<{ name: string }>).some((column) => column.name === 'due_at')) {
  db.exec('ALTER TABLE tickets ADD COLUMN due_at INTEGER');
}

type NodeRow = {
  id: string;
  name: string;
  version: string;
  secret_hash: string;
  created_at: number;
  last_seen_at: number;
};

type RoomRow = {
  sync_enabled: number;
  node_id: string;
  room_id: string;
  name: string;
  created_at: number;
  notify: string;
  owner: string | null;
  lead_handle: string | null;
  message_count: number;
  doc_count: number;
  ticket_count: number;
  last_message_json: string | null;
  quota_json: string | null;
  leader_status_json: string | null;
  updated_at: number;
};

type MemberRow = {
  node_id: string;
  room_id: string;
  handle: string;
  joined_at: number;
  runtime: string;
  runtime_at: number;
};

type MessageRow = {
  node_id: string;
  room_id: string;
  message_id: string;
  ts: number;
  author_json: string;
  text: string;
  mentions_json: string;
  doc_refs_json: string | null;
  notice: number;
};

type DocRow = {
  node_id: string;
  room_id: string;
  doc_id: string;
  title: string;
  format: string;
  summary: string;
  rev: number;
  bytes: number;
  updated_at: number;
  author_json: string;
  updated_by_json: string;
  content: string;
  ticket_id: string | null;
  archived_at: number | null;
};

type TicketRow = {
  node_id: string;
  room_id: string;
  ticket_id: string;
  num: number;
  title: string;
  description: string;
  status: string;
  priority: string;
  assignee_json: string | null;
  created_by_json: string;
  created_at: number;
  updated_at: number;
  events_json: string;
  due_at: number | null;
};

type CommandRow = {
  id: string;
  node_id: string;
  room_id: string;
  type: string;
  payload_json: string;
  status: string;
  created_at: number;
  expires_at: number;
  delivered_at: number | null;
  completed_at: number | null;
  result_json: string | null;
  error: string | null;
  idempotency_key: string | null;
};

type ApprovalRow = {
  node_id: string;
  room_id: string;
  approval_id: string;
  status: string;
  version: number;
  payload_json: string;
  updated_at: number;
  pushed_at: number | null;
  room_name?: string | null;
  node_name?: string | null;
};

type PushSubscriptionRow = {
  endpoint: string;
  p256dh: string;
  auth: string;
  created_at: number;
  updated_at: number;
  expiration_time: number | null;
  user_agent: string | null;
};

type ApprovalPushJob = {
  nodeId: string;
  roomId: string;
  roomName: string;
  count: number;
};

type HubSyncEvent = SyncEvent | ApprovalUpsertEvent;

class HttpError extends Error {
  status: number;
  details?: Record<string, unknown>;
  constructor(status: number, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    if (details) this.details = details;
  }
}

const newId = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function bearer(req: http.IncomingMessage): string {
  const value = req.headers.authorization ?? '';
  return value.startsWith('Bearer ') ? value.slice('Bearer '.length).trim() : '';
}

function isAdmin(req: http.IncomingMessage): boolean {
  return browserAuth.authenticate(req);
}

function nodeFromRequest(req: http.IncomingMessage): NodeRow {
  const token = bearer(req);
  if (!token) throw new HttpError(401, 'Node credentials are required.');
  const node = db.prepare('SELECT * FROM nodes WHERE secret_hash = ?').get(hash(token)) as NodeRow | undefined;
  if (!node) throw new HttpError(401, 'Unknown node credentials.');
  touchNode(node.id);
  return node;
}

function touchNode(nodeId: string): void {
  db.prepare('UPDATE nodes SET last_seen_at = ? WHERE id = ?').run(Date.now(), nodeId);
}

function parseJson<T>(body: string): T {
  if (!body.trim()) return {} as T;
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON.');
  }
}

function asString(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, `${field} is invalid.`);
  }
  return value.trim();
}

function optionalString(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max) throw new HttpError(400, `${field} is invalid.`);
  return value.trim() || null;
}

function publicNode(node: NodeRow): NodeView {
  const lastSeq = db.prepare('SELECT last_seq FROM sync_state WHERE node_id = ?').get(node.id) as { last_seq: number } | undefined;
  const roomCount = db.prepare('SELECT count(*) AS n FROM rooms WHERE node_id = ?').get(node.id) as { n: number };
  return {
    id: node.id,
    name: node.name,
    version: node.version,
    status: Date.now() - node.last_seen_at <= NODE_OFFLINE_AFTER_MS ? 'online' : 'offline',
    createdAt: node.created_at,
    lastSeenAt: node.last_seen_at,
    lastSeq: lastSeq?.last_seq ?? 0,
    roomCount: roomCount.n,
  };
}

function roomMembers(nodeId: string, roomId: string) {
  const rows = db.prepare('SELECT * FROM members WHERE node_id = ? AND room_id = ? ORDER BY joined_at ASC, handle ASC')
    .all(nodeId, roomId) as MemberRow[];
  return rows.map((row) => ({
    handle: row.handle,
    joinedAt: row.joined_at,
    runtime: isRuntimeStatus(row.runtime) ? row.runtime : ('unknown' as const),
    runtimeAt: row.runtime_at,
  }));
}

function parseStoredJson<T>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    // A torn or legacy value must not break the whole room list; the optional
    // field is simply omitted until the owning node syncs a valid copy.
    return null;
  }
}

function publicRoom(row: RoomRow): RoomView {
  const lastMessage = row.last_message_json
    ? JSON.parse(row.last_message_json) as RoomView['lastMessage']
    : null;
  const quota = parseStoredJson<RoomQuotaSummary>(row.quota_json);
  const leaderStatus = parseStoredJson<LeaderStatusView>(row.leader_status_json);
  return {
    nodeId: row.node_id,
    syncEnabled: row.sync_enabled === 1,
    roomId: row.room_id,
    name: row.name,
    createdAt: row.created_at,
    notify: isRoomNotify(row.notify) ? row.notify : 'mentions',
    ...(row.owner ? { owner: row.owner } : {}),
    ...(row.lead_handle ? { leadHandle: row.lead_handle } : {}),
    members: roomMembers(row.node_id, row.room_id),
    messageCount: row.message_count,
    docCount: row.doc_count,
    ticketCount: row.ticket_count,
    lastMessage,
    updatedAt: row.updated_at,
    ...(quota && isRoomQuotaSummary(quota) ? { quota } : {}),
    ...(leaderStatus && isLeaderStatusView(leaderStatus) ? { leaderStatus } : {}),
  };
}

function publicMessage(row: MessageRow) {
  return {
    id: row.message_id,
    ts: row.ts,
    author: JSON.parse(row.author_json),
    text: row.text,
    mentions: JSON.parse(row.mentions_json),
    ...(row.doc_refs_json ? { docRefs: JSON.parse(row.doc_refs_json) } : {}),
    ...(row.notice === 1 ? { notice: true } : {}),
  };
}

function ticketNumForDoc(nodeId: string, roomId: string, ticketId: string): number | null {
  const row = db.prepare('SELECT num FROM tickets WHERE node_id = ? AND room_id = ? AND ticket_id = ?')
    .get(nodeId, roomId, ticketId) as { num: number } | undefined;
  return row ? row.num : null;
}

function publicDoc(row: DocRow) {
  const ticketId = row.ticket_id ?? null;
  const ticketNum = ticketId ? ticketNumForDoc(row.node_id, row.room_id, ticketId) : null;
  return {
    id: row.doc_id,
    title: row.title,
    format: isDocFormat(row.format) ? row.format : 'markdown',
    summary: row.summary,
    rev: row.rev,
    bytes: row.bytes,
    updatedAt: row.updated_at,
    author: JSON.parse(row.author_json),
    updatedBy: JSON.parse(row.updated_by_json),
    ticketId,
    archivedAt: row.archived_at ?? null,
    ...(ticketNum !== null ? { ticketNum } : {}),
  };
}

function publicTicket(row: TicketRow): TicketView {
  return {
    id: row.ticket_id,
    num: row.num,
    title: row.title,
    description: row.description,
    status: isTicketStatus(row.status) ? row.status : 'open',
    priority: isTicketPriority(row.priority) ? row.priority : 'normal',
    assignee: row.assignee_json ? JSON.parse(row.assignee_json) : null,
    createdBy: JSON.parse(row.created_by_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    dueAt: row.due_at ?? null,
    events: JSON.parse(row.events_json),
  };
}

function publicCommand(row: CommandRow): CommandView {
  return {
    id: row.id,
    nodeId: row.node_id,
    roomId: row.room_id,
    type: row.type as CommandView['type'],
    payload: JSON.parse(row.payload_json),
    status: row.status as CommandView['status'],
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.delivered_at ? { deliveredAt: row.delivered_at } : {}),
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
    ...(row.result_json ? { result: JSON.parse(row.result_json) } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
  };
}

function publicApproval(row: ApprovalRow): ApprovalView & { nodeId: string; nodeName: string; roomName: string } {
  const approval = JSON.parse(row.payload_json) as ApprovalView;
  return {
    ...approval,
    nodeId: row.node_id,
    nodeName: row.node_name || row.node_id,
    roomName: row.room_name || approval.roomId,
  };
}

function approvalRow(nodeId: string, roomId: string, approvalId: string): ApprovalRow {
  const row = db.prepare(`
    SELECT a.*, r.name AS room_name, n.name AS node_name
    FROM approvals a
    LEFT JOIN rooms r ON r.node_id = a.node_id AND r.room_id = a.room_id
    LEFT JOIN nodes n ON n.id = a.node_id
    WHERE a.node_id = ? AND a.room_id = ? AND a.approval_id = ?
  `).get(nodeId, roomId, approvalId) as ApprovalRow | undefined;
  if (!row) throw new HttpError(404, 'Approval not found.');
  return row;
}

function getRoom(nodeId: string, roomId: string): RoomRow {
  const row = db.prepare('SELECT * FROM rooms WHERE node_id = ? AND room_id = ?').get(nodeId, roomId) as RoomRow | undefined;
  if (!row) throw new HttpError(404, 'Room not found.');
  return row;
}

function ensureRoom(nodeId: string, roomId: string): void {
  const now = Date.now();
  db.prepare(`
    INSERT INTO rooms (node_id, room_id, name, created_at, notify, updated_at)
    VALUES (?, ?, ?, ?, 'mentions', ?)
    ON CONFLICT(node_id, room_id) DO NOTHING
  `).run(nodeId, roomId, roomId, now, now);
}

function refreshMessageStats(nodeId: string, roomId: string): void {
  const count = db.prepare('SELECT count(*) AS n FROM messages WHERE node_id = ? AND room_id = ?')
    .get(nodeId, roomId) as { n: number };
  const last = db.prepare(`
    SELECT * FROM messages WHERE node_id = ? AND room_id = ?
    ORDER BY ts DESC, message_id DESC LIMIT 1
  `).get(nodeId, roomId) as MessageRow | undefined;
  db.prepare('UPDATE rooms SET message_count = ?, last_message_json = ?, updated_at = ? WHERE node_id = ? AND room_id = ?')
    .run(count.n, last ? JSON.stringify(publicMessage(last)) : null, Date.now(), nodeId, roomId);
}

function refreshDocCount(nodeId: string, roomId: string): void {
  const count = db.prepare('SELECT count(*) AS n FROM docs WHERE node_id = ? AND room_id = ?')
    .get(nodeId, roomId) as { n: number };
  db.prepare('UPDATE rooms SET doc_count = ?, updated_at = ? WHERE node_id = ? AND room_id = ?')
    .run(count.n, Date.now(), nodeId, roomId);
}

function refreshTicketCount(nodeId: string, roomId: string): void {
  const count = db.prepare(`
    SELECT count(*) AS n FROM tickets
    WHERE node_id = ? AND room_id = ? AND status NOT IN ('done', 'cancelled')
  `).get(nodeId, roomId) as { n: number };
  db.prepare('UPDATE rooms SET ticket_count = ?, updated_at = ? WHERE node_id = ? AND room_id = ?')
    .run(count.n, Date.now(), nodeId, roomId);
}

function validateMember(value: unknown): { handle: string; joinedAt: number; runtime: string; runtimeAt: number } {
  if (!isRecord(value) || !isHandle(value.handle)) throw new HttpError(400, 'A member handle is invalid.');
  return {
    handle: value.handle,
    joinedAt: typeof value.joinedAt === 'number' ? value.joinedAt : 0,
    runtime: isRuntimeStatus(value.runtime) ? value.runtime : 'unknown',
    runtimeAt: typeof value.runtimeAt === 'number' ? value.runtimeAt : 0,
  };
}

function validateRoom(value: unknown): RoomSnapshot {
  if (!isRecord(value)) throw new HttpError(400, 'A room snapshot is invalid.');
  const roomId = asString(value.roomId, 'roomId', 64);
  const name = asString(value.name, 'name', 80);
  const members = Array.isArray(value.members) ? value.members.map(validateMember) : [];
  const last = value.lastMessage;
  const lastMessage = last === null || last === undefined
    ? null
    : (() => {
      if (!isRecord(last) || typeof last.id !== 'string' || typeof last.ts !== 'number'
        || !isAuthorView(last.author) || typeof last.text !== 'string'
        || !Array.isArray(last.mentions)
        || (last.notice !== undefined && typeof last.notice !== 'boolean')) {
        throw new HttpError(400, 'lastMessage is invalid.');
      }
      return {
        id: last.id,
        ts: last.ts,
        author: last.author,
        text: last.text,
        mentions: last.mentions.filter((entry): entry is string => typeof entry === 'string'),
        ...(last.notice === true ? { notice: true as const } : {}),
      };
    })();
  const quota = value.quota === undefined || value.quota === null ? undefined : (() => {
    if (!isRoomQuotaSummary(value.quota)) throw new HttpError(400, 'The room quota summary is invalid.');
    return value.quota;
  })();
  const leaderStatus = value.leaderStatus === undefined || value.leaderStatus === null ? undefined : (() => {
    if (!isLeaderStatusView(value.leaderStatus)) throw new HttpError(400, 'The room leader status is invalid.');
    return value.leaderStatus;
  })();
  return {
    roomId,
    name,
    createdAt: typeof value.createdAt === 'number' ? value.createdAt : Date.now(),
    notify: isRoomNotify(value.notify) ? value.notify : 'mentions',
    ...(typeof value.owner === 'string' ? { owner: value.owner } : {}),
    ...(typeof value.leadHandle === 'string' ? { leadHandle: value.leadHandle } : {}),
    members,
    messageCount: typeof value.messageCount === 'number' ? value.messageCount : 0,
    docCount: typeof value.docCount === 'number' ? value.docCount : 0,
    ticketCount: typeof value.ticketCount === 'number' ? value.ticketCount : 0,
    lastMessage,
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : Date.now(),
    ...(quota ? { quota } : {}),
    ...(leaderStatus ? { leaderStatus } : {}),
  };
}

function validateDoc(value: unknown): DocSnapshot {
  if (!isRecord(value)) throw new HttpError(400, 'A document snapshot is invalid.');
  const id = asString(value.id, 'doc id', 64);
  const title = asString(value.title, 'doc title', 120);
  if (!isAuthorView(value.author) || !isAuthorView(value.updatedBy)) {
    throw new HttpError(400, 'A document author is invalid.');
  }
  let ticketId: string | null = null;
  if (value.ticketId !== undefined && value.ticketId !== null) {
    if (typeof value.ticketId !== 'string' || !value.ticketId || value.ticketId.length > 64 || value.ticketId.trim() !== value.ticketId) {
      throw new HttpError(400, 'A document ticketId is invalid.');
    }
    ticketId = value.ticketId;
  }
  let archivedAt: number | null = null;
  if (value.archivedAt !== undefined && value.archivedAt !== null) {
    if (typeof value.archivedAt !== 'number' || !Number.isSafeInteger(value.archivedAt) || value.archivedAt < 0 || value.archivedAt > 4102444800000) {
      throw new HttpError(400, 'A document archivedAt is invalid.');
    }
    archivedAt = value.archivedAt;
  }
  if (value.ticketNum !== undefined && value.ticketNum !== null
    && (typeof value.ticketNum !== 'number' || !Number.isSafeInteger(value.ticketNum) || value.ticketNum < 0)) {
    throw new HttpError(400, 'A document ticketNum is invalid.');
  }
  return {
    id,
    title,
    format: isDocFormat(value.format) ? value.format : 'markdown',
    summary: typeof value.summary === 'string' ? value.summary.slice(0, 240) : '',
    rev: typeof value.rev === 'number' ? value.rev : 1,
    bytes: typeof value.bytes === 'number' ? value.bytes : 0,
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : Date.now(),
    author: value.author,
    updatedBy: value.updatedBy,
    content: typeof value.content === 'string' ? value.content : '',
    ticketId,
    archivedAt,
  };
}

function validateTicket(value: unknown): TicketView {
  if (!isRecord(value)) throw new HttpError(400, 'A ticket snapshot is invalid.');
  const id = asString(value.id, 'ticket id', 64);
  const title = asString(value.title, 'ticket title', 160);
  if (!isTicketStatus(value.status) || !isTicketPriority(value.priority)) {
    throw new HttpError(400, 'A ticket status or priority is invalid.');
  }
  if (!isAuthorView(value.createdBy)) throw new HttpError(400, 'A ticket author is invalid.');
  let dueAt: number | null = null;
  if (value.dueAt !== undefined && value.dueAt !== null) {
    if (!isTicketDueAt(value.dueAt)) throw new HttpError(400, 'A ticket dueAt is invalid.');
    dueAt = value.dueAt;
  }
  const assignee = value.assignee === null || value.assignee === undefined
    ? null
    : (isRecord(value.assignee) && isHandle(value.assignee.handle) ? { handle: value.assignee.handle } : null);
  const events = Array.isArray(value.events)
    ? value.events.filter((event) => (
      isRecord(event)
      && typeof event.ts === 'number'
      && typeof event.kind === 'string'
      && isAuthorView(event.by)
      && typeof event.text === 'string'
    )).map((event) => ({
      ts: event.ts as number,
      kind: (event as Record<string, unknown>).kind as TicketView['events'][number]['kind'],
      by: (event as Record<string, unknown>).by as TicketView['events'][number]['by'],
      text: (event as Record<string, unknown>).text as string,
    }))
    : [];
  return {
    id,
    num: typeof value.num === 'number' ? value.num : 0,
    title,
    description: typeof value.description === 'string' ? value.description : '',
    status: value.status,
    priority: value.priority,
    assignee,
    createdBy: value.createdBy,
    createdAt: typeof value.createdAt === 'number' ? value.createdAt : Date.now(),
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : Date.now(),
    dueAt,
    events,
  };
}

function validateSyncEvent(value: unknown): HubSyncEvent {
  if (!isRecord(value) || typeof value.type !== 'string') throw new HttpError(400, 'A sync event is invalid.');
  if (value.type === 'approval.upsert') {
    if (!isApprovalView(value.approval)) throw new HttpError(400, 'An approval snapshot is invalid.');
    const roomId = asString(value.roomId, 'roomId', 64);
    if (value.approval.roomId !== roomId) throw new HttpError(400, 'An approval roomId does not match its envelope.');
    return { type: 'approval.upsert', roomId, approval: value.approval };
  }
  switch (value.type) {
    case 'room.upsert':
      return { type: 'room.upsert', room: validateRoom(value.room) };
    case 'room.delete':
    case 'room.pause':
      return { type: value.type, roomId: asString(value.roomId, 'roomId', 64) };
    case 'message.append':
      if (!isMessageView(value.message)) throw new HttpError(400, 'A message is invalid.');
      return { type: 'message.append', roomId: asString(value.roomId, 'roomId', 64), message: value.message };
    case 'doc.upsert':
      return { type: 'doc.upsert', roomId: asString(value.roomId, 'roomId', 64), doc: validateDoc(value.doc) };
    case 'doc.delete':
      return { type: 'doc.delete', roomId: asString(value.roomId, 'roomId', 64), docId: asString(value.docId, 'docId', 64) };
    case 'ticket.upsert':
      return { type: 'ticket.upsert', roomId: asString(value.roomId, 'roomId', 64), ticket: validateTicket(value.ticket) };
    case 'ticket.delete':
      return { type: 'ticket.delete', roomId: asString(value.roomId, 'roomId', 64), ticketId: asString(value.ticketId, 'ticketId', 64) };
    case 'runtime.update': {
      const roomId = asString(value.roomId, 'roomId', 64);
      const members = Array.isArray(value.members) ? value.members : [];
      return {
        type: 'runtime.update',
        roomId,
        members: members.map((member) => {
          if (!isRecord(member) || !isHandle(member.handle) || !isRuntimeStatus(member.status)) {
            throw new HttpError(400, 'A runtime member is invalid.');
          }
          return {
            handle: member.handle,
            status: member.status,
            at: typeof member.at === 'number' ? member.at : Date.now(),
          };
        }),
      };
    }
    default:
      throw new HttpError(400, `Unknown sync event type "${value.type}".`);
  }
}

function applyEvent(nodeId: string, event: HubSyncEvent, pushJobs: ApprovalPushJob[] = []): void {
  if (event.type === 'room.pause') {
    db.prepare('UPDATE rooms SET sync_enabled = 0 WHERE node_id = ? AND room_id = ?').run(nodeId, event.roomId);
    db.prepare("UPDATE commands SET status = 'rejected', completed_at = ?, error = 'Room sync was disabled.' WHERE node_id = ? AND room_id = ? AND status IN ('queued', 'running')")
      .run(Date.now(), nodeId, event.roomId);
    return;
  }
  if (event.type === 'room.upsert') {
    db.prepare('UPDATE rooms SET sync_enabled = 1 WHERE node_id = ? AND room_id = ?').run(nodeId, event.room.roomId);
  }
  switch (event.type) {
    case 'room.upsert': {
      const room = event.room;
      ensureRoom(nodeId, room.roomId);
      db.prepare(`
        UPDATE rooms SET name = ?, created_at = ?, notify = ?, owner = ?, lead_handle = ?,
          message_count = ?, doc_count = ?, ticket_count = ?, last_message_json = ?,
          quota_json = ?, leader_status_json = ?, updated_at = ?
        WHERE node_id = ? AND room_id = ?
      `).run(
        room.name,
        room.createdAt,
        room.notify,
        room.owner ?? null,
        room.leadHandle ?? null,
        room.messageCount,
        room.docCount,
        room.ticketCount,
        room.lastMessage ? JSON.stringify(room.lastMessage) : null,
        room.quota ? JSON.stringify(room.quota) : null,
        room.leaderStatus ? JSON.stringify(room.leaderStatus) : null,
        room.updatedAt,
        nodeId,
        room.roomId,
      );
      db.prepare('DELETE FROM members WHERE node_id = ? AND room_id = ?').run(nodeId, room.roomId);
      const insertMember = db.prepare(`
        INSERT INTO members (node_id, room_id, handle, joined_at, runtime, runtime_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const member of room.members) {
        insertMember.run(nodeId, room.roomId, member.handle, member.joinedAt, member.runtime, member.runtimeAt);
      }
      return;
    }
    case 'room.delete': {
      db.prepare('DELETE FROM messages WHERE node_id = ? AND room_id = ?').run(nodeId, event.roomId);
      db.prepare('DELETE FROM docs WHERE node_id = ? AND room_id = ?').run(nodeId, event.roomId);
      db.prepare('DELETE FROM tickets WHERE node_id = ? AND room_id = ?').run(nodeId, event.roomId);
      db.prepare('DELETE FROM approvals WHERE node_id = ? AND room_id = ?').run(nodeId, event.roomId);
      db.prepare('DELETE FROM members WHERE node_id = ? AND room_id = ?').run(nodeId, event.roomId);
      db.prepare('DELETE FROM rooms WHERE node_id = ? AND room_id = ?').run(nodeId, event.roomId);
      return;
    }
    case 'message.append': {
      ensureRoom(nodeId, event.roomId);
      const message = event.message;
      db.prepare(`
        INSERT INTO messages (node_id, room_id, message_id, ts, author_json, text, mentions_json, doc_refs_json, notice)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, room_id, message_id) DO UPDATE SET
          ts = excluded.ts, author_json = excluded.author_json, text = excluded.text,
          mentions_json = excluded.mentions_json, doc_refs_json = excluded.doc_refs_json,
          notice = excluded.notice
      `).run(
        nodeId,
        event.roomId,
        message.id,
        message.ts,
        JSON.stringify(message.author),
        message.text,
        JSON.stringify(message.mentions),
        message.docRefs ? JSON.stringify(message.docRefs) : null,
        message.notice === true ? 1 : 0,
      );
      refreshMessageStats(nodeId, event.roomId);
      return;
    }
    case 'doc.upsert': {
      ensureRoom(nodeId, event.roomId);
      const doc = event.doc;
      db.prepare(`
        INSERT INTO docs (node_id, room_id, doc_id, title, format, summary, rev, bytes, updated_at, author_json, updated_by_json, content, ticket_id, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, room_id, doc_id) DO UPDATE SET
          title = excluded.title, format = excluded.format, summary = excluded.summary,
          rev = excluded.rev, bytes = excluded.bytes, updated_at = excluded.updated_at,
          author_json = excluded.author_json, updated_by_json = excluded.updated_by_json,
          content = excluded.content, ticket_id = excluded.ticket_id, archived_at = excluded.archived_at
      `).run(
        nodeId,
        event.roomId,
        doc.id,
        doc.title,
        doc.format,
        doc.summary,
        doc.rev,
        doc.bytes,
        doc.updatedAt,
        JSON.stringify(doc.author),
        JSON.stringify(doc.updatedBy),
        doc.content,
        doc.ticketId ?? null,
        doc.archivedAt ?? null,
      );
      refreshDocCount(nodeId, event.roomId);
      return;
    }
    case 'doc.delete': {
      db.prepare('DELETE FROM docs WHERE node_id = ? AND room_id = ? AND doc_id = ?')
        .run(nodeId, event.roomId, event.docId);
      refreshDocCount(nodeId, event.roomId);
      return;
    }
    case 'ticket.upsert': {
      ensureRoom(nodeId, event.roomId);
      const ticket = event.ticket;
      db.prepare(`
        INSERT INTO tickets (node_id, room_id, ticket_id, num, title, description, status, priority, assignee_json, created_by_json, created_at, updated_at, events_json, due_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, room_id, ticket_id) DO UPDATE SET
          num = excluded.num, title = excluded.title, description = excluded.description,
          status = excluded.status, priority = excluded.priority, assignee_json = excluded.assignee_json,
          created_by_json = excluded.created_by_json, created_at = excluded.created_at,
          updated_at = excluded.updated_at, events_json = excluded.events_json, due_at = excluded.due_at
      `).run(
        nodeId,
        event.roomId,
        ticket.id,
        ticket.num,
        ticket.title,
        ticket.description,
        ticket.status,
        ticket.priority,
        ticket.assignee ? JSON.stringify(ticket.assignee) : null,
        JSON.stringify(ticket.createdBy),
        ticket.createdAt,
        ticket.updatedAt,
        JSON.stringify(ticket.events),
        ticket.dueAt ?? null,
      );
      refreshTicketCount(nodeId, event.roomId);
      return;
    }
    case 'ticket.delete': {
      db.prepare('DELETE FROM tickets WHERE node_id = ? AND room_id = ? AND ticket_id = ?')
        .run(nodeId, event.roomId, event.ticketId);
      refreshTicketCount(nodeId, event.roomId);
      return;
    }
    case 'approval.upsert': {
      ensureRoom(nodeId, event.roomId);
      const approval = event.approval;
      const existing = db.prepare(`
        SELECT * FROM approvals WHERE node_id = ? AND room_id = ? AND approval_id = ?
      `).get(nodeId, event.roomId, approval.id) as ApprovalRow | undefined;
      // The node is authoritative. A duplicate or an older snapshot never
      // rolls a decision back.
      if (existing && existing.version >= approval.version) return;
      const pushedAt = existing?.pushed_at ?? null;
      db.prepare(`
        INSERT INTO approvals (node_id, room_id, approval_id, status, version, payload_json, updated_at, pushed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, room_id, approval_id) DO UPDATE SET
          status = excluded.status,
          version = excluded.version,
          payload_json = excluded.payload_json,
          updated_at = excluded.updated_at
      `).run(
        nodeId,
        event.roomId,
        approval.id,
        approval.status,
        approval.version,
        JSON.stringify(approval),
        Date.now(),
        pushedAt,
      );
      if (approval.status === 'pending' && approval.expiresAt > Date.now() && pushedAt === null) {
        db.prepare('UPDATE approvals SET pushed_at = ? WHERE node_id = ? AND room_id = ? AND approval_id = ?')
          .run(Date.now(), nodeId, event.roomId, approval.id);
        const room = db.prepare('SELECT name FROM rooms WHERE node_id = ? AND room_id = ?')
          .get(nodeId, event.roomId) as { name: string } | undefined;
        const count = db.prepare(`
          SELECT count(*) AS n FROM approvals
          WHERE node_id = ? AND room_id = ? AND status = 'pending'
        `).get(nodeId, event.roomId) as { n: number };
        pushJobs.push({
          nodeId,
          roomId: event.roomId,
          roomName: room?.name || event.roomId,
          count: count.n,
        });
      }
      return;
    }
    case 'runtime.update': {
      ensureRoom(nodeId, event.roomId);
      const update = db.prepare(`
        INSERT INTO members (node_id, room_id, handle, runtime, runtime_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(node_id, room_id, handle) DO UPDATE SET
          runtime = excluded.runtime, runtime_at = excluded.runtime_at
      `);
      for (const member of event.members) {
        update.run(nodeId, event.roomId, member.handle, member.status, member.at);
      }
      return;
    }
  }
}

const pushQueue: ApprovalPushJob[] = [];
let pushDraining = false;

function enqueueApprovalPush(job: ApprovalPushJob): void {
  pushQueue.push(job);
  void drainPushQueue();
}

function pushSubscriptions(): PushSubscription[] {
  const rows = db.prepare('SELECT * FROM push_subscriptions ORDER BY created_at ASC LIMIT 200').all() as PushSubscriptionRow[];
  return rows.map((row) => ({
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    expirationTime: row.expiration_time,
  }));
}

async function deliverPush(payload: unknown): Promise<{ sent: number; failed: number }> {
  // Log the plaintext just before encryption so the payload whitelist can be
  // checked without decrypting a push service request.
  console.log(`Agent Rooms Hub: push payload ${JSON.stringify(payload)}`);
  const subscriptions = pushSubscriptions();
  let sent = 0;
  let failed = 0;
  for (const subscription of subscriptions) {
    const result = await sendWebPush(subscription, payload, vapid);
    if (result.ok) {
      sent += 1;
    } else {
      failed += 1;
      let host = 'unknown';
      try { host = new URL(subscription.endpoint).host; } catch { /* keep placeholder */ }
      console.warn(`Agent Rooms Hub: push failed for ${host}: ${result.error || result.status || 'unknown error'}`);
    }
  }
  return { sent, failed };
}

async function drainPushQueue(): Promise<void> {
  if (pushDraining) return;
  pushDraining = true;
  try {
    while (pushQueue.length) {
      const job = pushQueue.shift()!;
      await deliverPush({
        v: 1,
        type: 'approval.pending',
        nodeId: job.nodeId,
        roomId: job.roomId,
        roomName: job.roomName,
        count: job.count,
      });
    }
  } finally {
    pushDraining = false;
    if (pushQueue.length) void drainPushQueue();
  }
}

async function sendTestPush(): Promise<{ ok: true; sent: number; failed: number; subscriptions: number }> {
  const subscriptions = pushSubscriptions();
  const result = await deliverPush({ v: 1, type: 'push.test' });
  return { ok: true, ...result, subscriptions: subscriptions.length };
}

async function syncBatch(node: NodeRow, body: string) {
  const input = parseJson<SyncBatchRequest>(body);
  if (!Array.isArray(input.events) || input.events.length > MAX_SYNC_EVENTS_PER_BATCH) {
    throw new HttpError(400, `events must be an array of at most ${MAX_SYNC_EVENTS_PER_BATCH}.`);
  }
  let accepted = 0;
  let duplicates = 0;
  let lastSeq = 0;
  const pushJobs: ApprovalPushJob[] = [];
  db.exec('BEGIN');
  try {
    for (const envelope of input.events) {
      if (!isRecord(envelope)) throw new HttpError(400, 'A sync event envelope is invalid.');
      const eventId = asString(envelope.eventId, 'eventId', 120);
      if (typeof envelope.seq !== 'number' || !Number.isFinite(envelope.seq)) {
        throw new HttpError(400, 'A sync event seq is invalid.');
      }
      const storedId = `${node.id}:${eventId}`;
      const existing = db.prepare('SELECT 1 FROM sync_events WHERE event_id = ?').get(storedId);
      if (existing) {
        duplicates += 1;
        continue;
      }
      const event = validateSyncEvent(envelope.event);
      applyEvent(node.id, event, pushJobs);
      db.prepare('INSERT INTO sync_events (event_id, node_id, seq, received_at) VALUES (?, ?, ?, ?)')
        .run(storedId, node.id, envelope.seq, Date.now());
      accepted += 1;
      lastSeq = Math.max(lastSeq, envelope.seq);
    }
    const state = db.prepare('SELECT last_seq FROM sync_state WHERE node_id = ?').get(node.id) as { last_seq: number } | undefined;
    const nextSeq = Math.max(state?.last_seq ?? 0, lastSeq);
    db.prepare(`
      INSERT INTO sync_state (node_id, last_seq) VALUES (?, ?)
      ON CONFLICT(node_id) DO UPDATE SET last_seq = excluded.last_seq
    `).run(node.id, nextSeq);
    db.exec('COMMIT');
    for (const job of pushJobs) enqueueApprovalPush(job);
    return { accepted, duplicates, lastSeq: nextSeq };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

async function pollCommands(node: NodeRow, url: URL) {
  expireCommands();
  const wait = Math.min(25, Math.max(0, Number(url.searchParams.get('wait')) || 0));
  const deadline = Date.now() + wait * 1_000;
  do {
    const active = db.prepare('SELECT secret_hash FROM nodes WHERE id = ?').get(node.id) as { secret_hash: string } | undefined;
    if (!active || active.secret_hash !== node.secret_hash) throw new HttpError(401, 'Node access was revoked.');
    const rows = db.prepare(`
      SELECT * FROM commands
      WHERE node_id = ? AND expires_at > ?
        AND (
          status = 'queued'
          OR (status = 'running' AND COALESCE(delivered_at, 0) < ?)
        )
      ORDER BY created_at ASC LIMIT ?
    `).all(node.id, Date.now(), Date.now() - 2 * 60 * 1_000, MAX_COMMANDS_PER_POLL) as CommandRow[];
    if (rows.length) return { commands: rows.map(publicCommand) };
    if (Date.now() >= deadline) return { commands: [] };
    await sleep(1_000);
  } while (Date.now() < deadline);
  return { commands: [] };
}

function commandForNode(node: NodeRow, commandId: string): CommandRow {
  const row = db.prepare('SELECT * FROM commands WHERE id = ? AND node_id = ?').get(commandId, node.id) as CommandRow | undefined;
  if (!row) throw new HttpError(404, 'Command not found.');
  return row;
}

function ackCommand(node: NodeRow, commandId: string, body: string) {
  expireCommands();
  const input = parseJson<{ status?: unknown }>(body);
  if (input.status !== 'running') throw new HttpError(400, 'status must be "running".');
  const row = commandForNode(node, commandId);
  if (!['queued', 'running'].includes(row.status)) throw new HttpError(409, 'This command is no longer executable.');
  if (row.status === 'queued' || row.status === 'running') {
    db.prepare('UPDATE commands SET status = ?, delivered_at = ? WHERE id = ?')
      .run('running', Date.now(), row.id);
  }
  return publicCommand(commandForNode(node, commandId));
}

function finishCommand(node: NodeRow, commandId: string, body: string) {
  const input = parseJson<{ status?: unknown; result?: unknown; error?: unknown }>(body);
  if (input.status !== 'succeeded' && input.status !== 'failed' && input.status !== 'rejected') {
    throw new HttpError(400, 'status must be succeeded, failed or rejected.');
  }
  const row = commandForNode(node, commandId);
  if (row.status === 'succeeded' || row.status === 'failed' || row.status === 'rejected' || row.status === 'expired') {
    return publicCommand(row);
  }
  const error = typeof input.error === 'string' ? input.error.slice(0, 2_000) : null;
  db.prepare(`
    UPDATE commands SET status = ?, completed_at = ?, result_json = ?, error = ?
    WHERE id = ?
  `).run(
    input.status,
    Date.now(),
    input.result === undefined ? null : JSON.stringify(input.result),
    error,
    row.id,
  );
  return publicCommand(commandForNode(node, commandId));
}

function listNodes() {
  const rows = db.prepare('SELECT * FROM nodes ORDER BY created_at ASC').all() as NodeRow[];
  return rows.map(publicNode);
}

function listRooms(url: URL) {
  const nodeId = url.searchParams.get('nodeId') ?? '';
  const rows = nodeId
    ? db.prepare('SELECT * FROM rooms WHERE node_id = ? ORDER BY updated_at DESC').all(nodeId) as RoomRow[]
    : db.prepare('SELECT * FROM rooms ORDER BY updated_at DESC').all() as RoomRow[];
  return { rooms: rows.map(publicRoom) };
}

function roomDetail(nodeId: string, roomId: string, url: URL) {
  const room = getRoom(nodeId, roomId);
  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
  const messages = (db.prepare(`
    SELECT * FROM messages WHERE node_id = ? AND room_id = ?
    ORDER BY ts DESC, message_id DESC LIMIT ?
  `).all(nodeId, roomId, limit) as MessageRow[]).reverse();
  const docs = (db.prepare('SELECT * FROM docs WHERE node_id = ? AND room_id = ? ORDER BY updated_at DESC')
    .all(nodeId, roomId) as DocRow[]).map(publicDoc);
  const tickets = (db.prepare('SELECT * FROM tickets WHERE node_id = ? AND room_id = ? ORDER BY updated_at DESC')
    .all(nodeId, roomId) as TicketRow[]).map(publicTicket);
  const docCounts = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END), 0) AS active,
      COALESCE(SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS archived,
      count(*) AS total
    FROM docs WHERE node_id = ? AND room_id = ?
  `).get(nodeId, roomId) as { active: number; archived: number; total: number };
  return {
    room: publicRoom(room),
    messages: messages.map(publicMessage),
    docs,
    docCounts: { active: docCounts.active, archived: docCounts.archived, total: docCounts.total },
    tickets,
    ticketWrites,
  };
}

function docDetail(nodeId: string, roomId: string, docId: string) {
  const row = db.prepare('SELECT * FROM docs WHERE node_id = ? AND room_id = ? AND doc_id = ?')
    .get(nodeId, roomId, docId) as DocRow | undefined;
  if (!row) throw new HttpError(404, 'Document not found.');
  return { doc: publicDoc(row), content: row.content };
}

function createRegistrationToken(body: string) {
  const input = parseJson<{ ttlSeconds?: unknown }>(body);
  const ttl = typeof input.ttlSeconds === 'number' && input.ttlSeconds > 0
    ? Math.min(input.ttlSeconds * 1_000, 24 * 60 * 60 * 1_000)
    : REGISTRATION_TTL_MS;
  const token = randomBytes(24).toString('base64url');
  const now = Date.now();
  db.prepare('INSERT INTO registration_tokens (token_hash, created_at, expires_at) VALUES (?, ?, ?)')
    .run(hash(token), now, now + ttl);
  return { token, expiresAt: now + ttl };
}

function registerNode(body: string) {
  const input = parseJson<NodeRegisterRequest>(body);
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  const name = asString(input.name, 'name', 80);
  const version = optionalString(input.version, 'version', 40) ?? '';
  if (!token) throw new HttpError(401, 'A registration token is required.');
  const now = Date.now();
  const row = db.prepare(`
    SELECT * FROM registration_tokens
    WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
  `).get(hash(token), now) as { token_hash: string } | undefined;
  if (!row) throw new HttpError(401, 'The registration token is invalid or expired.');
  db.prepare('UPDATE registration_tokens SET used_at = ? WHERE token_hash = ?').run(now, row.token_hash);
  const nodeId = newId('node');
  const nodeSecret = randomBytes(32).toString('base64url');
  db.prepare(`
    INSERT INTO nodes (id, name, version, secret_hash, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(nodeId, name, version, hash(nodeSecret), now, now);
  return {
    nodeId,
    nodeSecret,
    protocolVersion: REMOTE_PROTOCOL_VERSION,
  };
}

function queueCommand(
  nodeId: string,
  roomId: string,
  type: string,
  payload: unknown,
  idempotencyKey: string | null,
  allowOffline: boolean,
): CommandRow {
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId) as NodeRow | undefined;
  if (!node) throw new HttpError(404, 'Node not found.');
  if (!allowOffline && Date.now() - node.last_seen_at > NODE_OFFLINE_AFTER_MS) {
    throw new HttpError(409, 'The machine is offline. No command was queued.');
  }
  const command = {
    id: newId('cmd'),
    nodeId,
    roomId,
    createdAt: Date.now(),
    expiresAt: Date.now() + COMMAND_TTL_MS,
  };
  db.prepare(`
    INSERT INTO commands (id, node_id, room_id, type, payload_json, status, created_at, expires_at, idempotency_key)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)
  `).run(
    command.id,
    nodeId,
    roomId,
    type,
    JSON.stringify(payload),
    command.createdAt,
    command.expiresAt,
    idempotencyKey,
  );
  return db.prepare('SELECT * FROM commands WHERE id = ?').get(command.id) as CommandRow;
}

const TICKET_DUE_MIN_NODE_VERSION = '0.5.2';

function parseSemver(value: string): { major: number; minor: number; patch: number; prerelease: boolean } | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(value.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every((part) => Number.isSafeInteger(part))) return null;
  return { major, minor, patch, prerelease: Boolean(match[4]) };
}

function semverAtLeast(version: string, required: string): boolean {
  const left = parseSemver(version);
  const right = parseSemver(required);
  if (!left || !right) return false;
  if (left.major !== right.major) return left.major > right.major;
  if (left.minor !== right.minor) return left.minor > right.minor;
  if (left.patch !== right.patch) return left.patch > right.patch;
  // A prerelease of the same release sorts before the release itself.
  return !left.prerelease || right.prerelease;
}

function createCommand(nodeId: string, roomId: string, body: string) {
  if (getRoom(nodeId, roomId).sync_enabled !== 1) throw new HttpError(403, 'Room sync was disabled. The stored copy is read-only.');
  const input = parseJson<CommandInput & { idempotencyKey?: unknown }>(body);
  if (!isCommandInput(input)) throw new HttpError(400, 'The command payload is invalid.');
  if (input.type !== 'message.post' && !ticketWrites) throw new HttpError(403, 'Remote ticket writes are disabled.');
  if ((input.type === 'ticket.create' || input.type === 'ticket.update')
    && Object.prototype.hasOwnProperty.call(input.payload, 'dueAt')
    && (input.payload as { dueAt?: unknown }).dueAt !== undefined) {
    const node = db.prepare('SELECT version FROM nodes WHERE id = ?').get(nodeId) as { version: string } | undefined;
    const version = (node?.version || '').trim();
    if (!semverAtLeast(version, TICKET_DUE_MIN_NODE_VERSION)) {
      throw new HttpError(
        400,
        `This node (version ${version || 'unknown'}) does not support ticket due times. Upgrade it to ${TICKET_DUE_MIN_NODE_VERSION} or later.`,
      );
    }
  }
  const idempotencyKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
    ? input.idempotencyKey.trim().slice(0, 120)
    : null;
  if (idempotencyKey) {
    const existing = db.prepare('SELECT * FROM commands WHERE node_id = ? AND idempotency_key = ?')
      .get(nodeId, idempotencyKey) as CommandRow | undefined;
    if (existing) {
      if (existing.room_id !== roomId || existing.type !== input.type || existing.payload_json !== JSON.stringify(input.payload)) {
        throw new HttpError(409, 'This idempotency key was already used for another request.');
      }
      return publicCommand(existing);
    }
  }
  return publicCommand(queueCommand(nodeId, roomId, input.type, input.payload, idempotencyKey, false));
}

function listApprovals(url: URL, scope?: { nodeId: string; roomId: string }) {
  const rawStatus = (url.searchParams.get('status') || '').trim();
  if (rawStatus && !isApprovalStatus(rawStatus)) throw new HttpError(400, 'status is invalid.');
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 100));
  const scopeWhere = scope ? 'a.node_id = ? AND a.room_id = ?' : '';
  const scopeParams = scope ? [scope.nodeId, scope.roomId] : [];
  const select = `
    SELECT a.*, r.name AS room_name, n.name AS node_name
    FROM approvals a
    LEFT JOIN rooms r ON r.node_id = a.node_id AND r.room_id = a.room_id
    LEFT JOIN nodes n ON n.id = a.node_id
  `;
  let rows: ApprovalRow[];
  if (rawStatus) {
    const where = [scopeWhere, 'a.status = ?'].filter(Boolean).join(' AND ');
    rows = db.prepare(`${select} WHERE ${where} ORDER BY a.updated_at DESC LIMIT ?`)
      .all(...scopeParams, rawStatus, limit) as ApprovalRow[];
  } else {
    // Inbox order: every pending item first (soonest deadline first), then the
    // most recent decided items (at most 20, as the panel inbox does).
    const pendingWhere = [scopeWhere, "a.status = 'pending'"].filter(Boolean).join(' AND ');
    const pending = db.prepare(`${select} WHERE ${pendingWhere} ORDER BY a.updated_at DESC LIMIT ?`)
      .all(...scopeParams, Math.min(limit, 100)) as ApprovalRow[];
    const decidedWhere = [scopeWhere, "a.status <> 'pending'"].filter(Boolean).join(' AND ');
    const decided = db.prepare(`${select} WHERE ${decidedWhere} ORDER BY a.updated_at DESC LIMIT ?`)
      .all(...scopeParams, Math.min(limit, 20)) as ApprovalRow[];
    rows = [...pending, ...decided];
  }
  const countWhere = [scopeWhere, "status = 'pending'"].filter(Boolean).join(' AND ');
  const pendingCount = db.prepare(`SELECT count(*) AS n FROM approvals a WHERE ${countWhere}`)
    .get(...scopeParams) as { n: number };
  return { approvals: rows.map(publicApproval), pendingCount: pendingCount.n };
}

function hubInquiryAnswers(approval: ApprovalView, raw: unknown): InquiryAnswer[] {
  const questions = approval.questions ?? [];
  const errors = collectInquiryAnswerErrors(questions, raw);
  if (errors.length) {
    const first = errors[0]!;
    throw new HttpError(
      400,
      first.questionId ? `Question "${first.questionId}": ${first.message}` : first.message,
      { questionId: first.questionId, errors },
    );
  }
  const canonical = normalizeInquiryAnswers(questions, raw);
  if (!canonical) throw new HttpError(400, 'The answers for this inquiry group are invalid.');
  return canonical;
}

function decideApproval(nodeId: string, roomId: string, approvalId: string, req: http.IncomingMessage, body: string) {
  const room = getRoom(nodeId, roomId);
  if (room.sync_enabled !== 1) throw new HttpError(403, 'Room sync was disabled. The stored copy is read-only.');
  const row = approvalRow(nodeId, roomId, approvalId);
  const approval = JSON.parse(row.payload_json) as ApprovalView;
  const input = parseJson<Record<string, unknown>>(body);
  if (!isApprovalDecidePayload({
    approvalId,
    value: input.value,
    ...(input.answers !== undefined ? { answers: input.answers } : {}),
    message: input.message,
    decisionId: input.decisionId,
    expectedVersion: input.expectedVersion,
    sourceIp: input.sourceIp,
  })) {
    throw new HttpError(400, 'The decision payload is invalid.');
  }
  const decisionId = input.decisionId as string;
  const isGroup = approval.kind === INQUIRY_GROUP_KIND;
  if (!isGroup && input.answers !== undefined) {
    throw new HttpError(400, 'answers is only valid for an inquiry-group decision.');
  }
  const answers = isGroup ? hubInquiryAnswers(approval, input.answers) : undefined;
  // A group keeps its payload value empty; the node derives the readable
  // summary from the accepted answer set. Legacy kinds keep their value.
  const value = isGroup ? '' : input.value as string;
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  const expectedVersion = typeof input.expectedVersion === 'number' ? input.expectedVersion : undefined;
  const idempotencyKey = `approval.decide:${decisionId}`;
  const existing = db.prepare('SELECT * FROM commands WHERE node_id = ? AND idempotency_key = ?')
    .get(nodeId, idempotencyKey) as CommandRow | undefined;
  if (existing) {
    let previous: Record<string, unknown> = {};
    try { previous = JSON.parse(existing.payload_json) as Record<string, unknown>; } catch { /* keep empty */ }
    if (previous.approvalId !== approvalId || previous.value !== value
      || (previous.message ?? '') !== message
      || (previous.expectedVersion ?? undefined) !== expectedVersion
      || JSON.stringify(previous.answers ?? null) !== JSON.stringify(answers ?? null)) {
      throw new HttpError(409, 'This decision id was already used for another approval, value, answer set or expectedVersion.', {
        code: 'decision_conflict',
      });
    }
    return { command: publicCommand(existing), approval: publicApproval(row) };
  }
  if (approval.status !== 'pending') {
    throw new HttpError(409, `The approval is already ${approval.status}.`);
  }
  if (isGroup && expectedVersion === undefined) {
    throw new HttpError(400, 'expectedVersion is required for an inquiry-group decision.');
  }
  if (expectedVersion !== undefined && expectedVersion !== approval.version) {
    throw new HttpError(409, 'The approval changed. Refresh before deciding.');
  }
  if (!isGroup) {
    if (approval.kind === 'approval' && value !== 'approve' && value !== 'deny') {
      throw new HttpError(400, 'An approval value must be approve or deny.');
    }
    if (approval.kind === 'inquiry' && !value.trim()) {
      throw new HttpError(400, 'An inquiry needs an answer.');
    }
  }
  const sourceIp = typeof req.socket.remoteAddress === 'string'
    ? req.socket.remoteAddress.replace(/^::ffff:/, '')
    : undefined;
  const payload: ApprovalDecidePayload = {
    approvalId,
    value,
    ...(answers ? { answers } : {}),
    decisionId,
    ...(message ? { message } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    ...(sourceIp ? { sourceIp } : {}),
  };
  // A decision may be queued while a node is briefly offline: it still gets
  // the normal 30 second TTL, and the UI shows the command id if it expires.
  const command = queueCommand(nodeId, roomId, 'approval.decide', payload, idempotencyKey, true);
  console.log(`Agent Rooms Hub: approval decision queued ${command.id} ${approvalId} (${decisionId})`);
  return { command: publicCommand(command), approval: publicApproval(row) };
}

function expireCommands(): void {
  const now = Date.now();
  db.prepare(`
    UPDATE commands
    SET status = 'expired', completed_at = ?, error = 'The command expired before the node ran it.'
    WHERE status IN ('queued', 'running') AND expires_at <= ?
  `).run(now, now);
  // A node can disappear after it acknowledged a command. Do not leave that
  // command in "running" forever: a 15 minute silence is treated as failed.
  db.prepare(`
    UPDATE commands
    SET status = 'failed', completed_at = ?, error = 'The node stopped reporting before it returned a result.'
    WHERE status = 'running' AND delivered_at IS NOT NULL AND delivered_at < ?
  `).run(now, now - 15 * 60 * 1_000);
}

function getCommand(commandId: string) {
  expireCommands();
  const row = db.prepare('SELECT * FROM commands WHERE id = ?').get(commandId) as CommandRow | undefined;
  if (!row) throw new HttpError(404, 'Command not found.');
  return publicCommand(row);
}

function listCommands(url: URL) {
  expireCommands();
  const nodeId = url.searchParams.get('nodeId') ?? '';
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  const rows = nodeId
    ? db.prepare('SELECT * FROM commands WHERE node_id = ? ORDER BY created_at DESC LIMIT ?').all(nodeId, limit) as CommandRow[]
    : db.prepare('SELECT * FROM commands ORDER BY created_at DESC LIMIT ?').all(limit) as CommandRow[];
  return { commands: rows.map(publicCommand) };
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBodyBytes) throw new HttpError(413, 'Request body is too large.');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function json(res: http.ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(externalSessionPayload(value));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!addressAllowed(req.socket.remoteAddress ?? '', allowedRanges)) {
    throw new HttpError(403, 'The client IP is not allowed by HUB_ALLOWED_CIDRS.');
  }
  if (req.headers.host !== new URL(origin).host) throw new HttpError(403, 'Unexpected Hub host. Use its configured origin.');
  if (req.headers.origin && req.headers.origin !== origin) throw new HttpError(403, 'Cross-origin access is not allowed.');
  const url = new URL(req.url ?? '/', origin);
  const method = req.method ?? 'GET';
  if (['POST', 'PATCH', 'PUT'].includes(method) && !req.headers['content-type']?.startsWith('application/json')) {
    throw new HttpError(415, 'Use application/json.');
  }

  if (url.pathname === '/v1/auth/login' && method === 'POST') {
    const input = parseJson<{ token?: unknown }>(await readBody(req));
    const answer = browserAuth.login(req, res, input.token);
    json(res, answer.status, answer.body);
    return;
  }
  if (url.pathname === '/v1/auth/session' && method === 'GET') {
    const session = browserAuth.read(req);
    if (!session) throw new HttpError(401, 'Sign in to the Hub.');
    json(res, 200, { csrf: session.csrf, expiresAt: session.expires, ticketWrites });
    return;
  }
  if (url.pathname === '/v1/auth/logout' && method === 'POST') {
    if (!browserAuth.csrfAllowed(req)) throw new HttpError(403, 'Invalid session or CSRF token.');
    browserAuth.logout(req, res);
    json(res, 200, { ok: true });
    return;
  }

  if ((url.pathname === '/' || url.pathname === '/index.html') && method === 'GET') {
    try {
      const nonce = randomBytes(18).toString('base64');
      const page = (await fs.readFile(path.join(publicDir, 'index.html'), 'utf8')).replace('<script>', `<script nonce="${nonce}">`);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(page),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        'content-security-policy': `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
      });
      res.end(page);
    } catch {
      json(res, 503, { error: 'The Hub console is not installed (missing hub/public/index.html).' });
    }
    return;
  }

  if (url.pathname === '/favicon.ico' && method === 'GET') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (method === 'GET' && ['/manifest.webmanifest', '/sw.js', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'].includes(url.pathname)) {
    const name = url.pathname.slice(1);
    const types: Record<string, string> = {
      'manifest.webmanifest': 'application/manifest+json',
      'sw.js': 'text/javascript; charset=utf-8',
      'icon-192.png': 'image/png',
      'icon-512.png': 'image/png',
      'apple-touch-icon.png': 'image/png',
    };
    try {
      const body = await fs.readFile(path.join(publicDir, name));
      res.writeHead(200, {
        'content-type': types[name]!,
        'content-length': body.length,
        'cache-control': name === 'sw.js' ? 'no-cache' : 'no-store',
        'x-content-type-options': 'nosniff',
        ...(name === 'sw.js' ? { 'service-worker-allowed': '/' } : {}),
      });
      res.end(body);
    } catch {
      json(res, 404, { error: `${name} is not installed.` });
    }
    return;
  }

  if (url.pathname === '/v1/push/public-key' && method === 'GET') {
    json(res, 200, { publicKey: vapid.publicKey });
    return;
  }

  if (url.pathname === '/v1/push/subscribe' && method === 'POST') {
    if (!isAdmin(req)) throw new HttpError(401, 'Admin credentials are required.');
    let subscription: PushSubscription;
    try {
      subscription = normalizePushSubscription(parseJson<unknown>(await readBody(req)));
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'A push subscription is invalid.');
    }
    const now = Date.now();
    db.prepare(`
      INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at, updated_at, expiration_time, user_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        updated_at = excluded.updated_at,
        expiration_time = excluded.expiration_time,
        user_agent = excluded.user_agent
    `).run(
      subscription.endpoint,
      subscription.p256dh,
      subscription.auth,
      now,
      now,
      subscription.expirationTime,
      String(req.headers['user-agent'] || '').slice(0, 300),
    );
    json(res, 201, { ok: true });
    return;
  }

  if (url.pathname === '/v1/push/unsubscribe' && method === 'POST') {
    if (!isAdmin(req)) throw new HttpError(401, 'Admin credentials are required.');
    const input = parseJson<{ endpoint?: unknown }>(await readBody(req));
    if (typeof input.endpoint !== 'string' || !input.endpoint) throw new HttpError(400, 'endpoint is required.');
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(input.endpoint);
    json(res, 200, { ok: true });
    return;
  }

  if (url.pathname === '/v1/push/test' && method === 'POST') {
    if (!isAdmin(req)) throw new HttpError(401, 'Admin credentials are required.');
    json(res, 201, await sendTestPush());
    return;
  }

  if (url.pathname === '/health' && method === 'GET') {
    json(res, 200, {
      ok: true,
      name: 'agent-rooms-hub',
      version: HUB_VERSION,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      capabilities: [...HUB_CAPABILITIES],
      now: Date.now(),
    });
    return;
  }

  if (url.pathname === '/v1/nodes/register' && method === 'POST') {
    json(res, 200, registerNode(await readBody(req)));
    return;
  }

  if (url.pathname === '/v1/admin/registration-tokens' && method === 'POST') {
    if (!isAdmin(req)) throw new HttpError(401, 'Admin credentials are required.');
    json(res, 200, createRegistrationToken(await readBody(req)));
    return;
  }

  if (url.pathname.startsWith('/v1/admin/')) {
    if (!isAdmin(req)) throw new HttpError(401, 'Admin credentials are required.');
    if (url.pathname === '/v1/admin/approvals' && method === 'GET') {
      json(res, 200, listApprovals(url));
      return;
    }
    const approvalDecide = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals\/([^/]+)\/decide$/);
    if (approvalDecide && method === 'POST') {
      json(res, 200, decideApproval(
        decodeURIComponent(approvalDecide[1]!),
        decodeURIComponent(approvalDecide[2]!),
        decodeURIComponent(approvalDecide[3]!),
        req,
        await readBody(req),
      ));
      return;
    }
    const approvalDetail = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals\/([^/]+)$/);
    if (approvalDetail && method === 'GET') {
      json(res, 200, {
        approval: publicApproval(approvalRow(
          decodeURIComponent(approvalDetail[1]!),
          decodeURIComponent(approvalDetail[2]!),
          decodeURIComponent(approvalDetail[3]!),
        )),
      });
      return;
    }
    const approvalList = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals$/);
    if (approvalList && method === 'GET') {
      json(res, 200, listApprovals(url, {
        nodeId: decodeURIComponent(approvalList[1]!),
        roomId: decodeURIComponent(approvalList[2]!),
      }));
      return;
    }
    if (url.pathname === '/v1/admin/nodes' && method === 'GET') {
      json(res, 200, { nodes: listNodes() });
      return;
    }
    const revoke = url.pathname.match(/^\/v1\/admin\/nodes\/([^/]+)\/revoke$/);
    if (revoke && method === 'POST') {
      const nodeId = decodeURIComponent(revoke[1]!);
      const changed = db.prepare('UPDATE nodes SET secret_hash = ?, last_seen_at = 0 WHERE id = ?')
        .run(hash(randomBytes(32).toString('hex')), nodeId);
      if (!changed.changes) throw new HttpError(404, 'Node not found.');
      db.prepare('UPDATE rooms SET sync_enabled = 0 WHERE node_id = ?').run(nodeId);
      db.prepare("UPDATE commands SET status = 'rejected', completed_at = ?, error = 'Node access was revoked.' WHERE node_id = ? AND status IN ('queued', 'running')")
        .run(Date.now(), nodeId);
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname === '/v1/admin/rooms' && method === 'GET') {
      json(res, 200, listRooms(url));
      return;
    }
    if (url.pathname === '/v1/admin/commands' && method === 'GET') {
      json(res, 200, listCommands(url));
      return;
    }
    const commandMatch = url.pathname.match(/^\/v1\/admin\/commands\/([^/]+)$/);
    if (commandMatch && method === 'GET') {
      json(res, 200, getCommand(decodeURIComponent(commandMatch[1]!)));
      return;
    }
    const roomMatch = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)(?:\/(docs)\/([^/]+))?$/);
    if (roomMatch) {
      const nodeId = decodeURIComponent(roomMatch[1]!);
      const roomId = decodeURIComponent(roomMatch[2]!);
      if (roomMatch[3] === 'docs' && roomMatch[4] && method === 'GET') {
        json(res, 200, docDetail(nodeId, roomId, decodeURIComponent(roomMatch[4])));
        return;
      }
      if (method === 'GET') {
        json(res, 200, roomDetail(nodeId, roomId, url));
        return;
      }
      if (method === 'POST' && url.pathname.endsWith('/commands')) {
        // Handled below: the path has an extra segment.
      }
    }
    const commandCreateMatch = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/commands$/);
    if (commandCreateMatch && method === 'POST') {
      json(res, 200, createCommand(
        decodeURIComponent(commandCreateMatch[1]!),
        decodeURIComponent(commandCreateMatch[2]!),
        await readBody(req),
      ));
      return;
    }
    const purge = url.pathname.match(/^\/v1\/admin\/rooms\/([^/]+)\/([^/]+)\/purge$/);
    if (purge && method === 'POST') {
      const nodeId = decodeURIComponent(purge[1]!);
      const roomId = decodeURIComponent(purge[2]!);
      const input = parseJson<{ confirm?: unknown }>(await readBody(req));
      if (input.confirm !== roomId) throw new HttpError(400, 'Confirm the room id before deleting its stored copy.');
      if (getRoom(nodeId, roomId).sync_enabled === 1) throw new HttpError(409, 'Disable room sync on its owning machine first.');
      db.exec('BEGIN');
      try {
        applyEvent(nodeId, { type: 'room.delete', roomId });
        db.prepare('DELETE FROM commands WHERE node_id = ? AND room_id = ?').run(nodeId, roomId);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      json(res, 200, { ok: true });
      return;
    }
    throw new HttpError(404, 'Not found.');
  }

  if (url.pathname.startsWith('/v1/node/')) {
    const node = nodeFromRequest(req);
    if (url.pathname === '/v1/node/heartbeat' && method === 'POST') {
      const body = parseJson<{ version?: unknown }>(await readBody(req));
      if (typeof body.version === 'string' && body.version.length <= 40) {
        db.prepare('UPDATE nodes SET version = ? WHERE id = ?').run(body.version, node.id);
      }
      json(res, 200, { ok: true, now: Date.now(), protocolVersion: REMOTE_PROTOCOL_VERSION });
      return;
    }
    if (url.pathname === '/v1/node/sync' && method === 'POST') {
      json(res, 200, await syncBatch(node, await readBody(req)));
      return;
    }
    if (url.pathname === '/v1/node/commands' && method === 'GET') {
      json(res, 200, await pollCommands(node, url));
      return;
    }
    const ackMatch = url.pathname.match(/^\/v1\/node\/commands\/([^/]+)\/ack$/);
    if (ackMatch && method === 'POST') {
      json(res, 200, ackCommand(node, decodeURIComponent(ackMatch[1]!), await readBody(req)));
      return;
    }
    const resultMatch = url.pathname.match(/^\/v1\/node\/commands\/([^/]+)\/result$/);
    if (resultMatch && method === 'POST') {
      json(res, 200, finishCommand(node, decodeURIComponent(resultMatch[1]!), await readBody(req)));
      return;
    }
    throw new HttpError(404, 'Not found.');
  }

  throw new HttpError(404, 'Not found.');
}

const handleRequest = (req: http.IncomingMessage, res: http.ServerResponse): void => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (origin.startsWith('https:')) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  route(req, res).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) console.warn('Agent Rooms Hub: request failed:', error);
    json(res, status, {
      error: message,
      ...(error instanceof HttpError && error.details ? error.details : {}),
    });
  });
};
const server = origin.startsWith('https:')
  ? https.createServer({ ...tlsMaterial!, minVersion: 'TLSv1.2' }, handleRequest)
  : http.createServer(handleRequest);
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;

server.listen(port, normalizedHost, () => {
  console.log(`Agent Rooms Hub ${HUB_VERSION} on ${origin} (data: ${dataDir}; allowed: ${allowedRanges.length} source ranges)`);
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    try {
      db.close();
    } finally {
      process.exit(0);
    }
  });
}
