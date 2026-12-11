// service/main.ts
import http from "node:http";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";

// node_modules/@openchamber/sdk/dist/scrollbar-style.js
var GUEST_SCROLLING_ATTRIBUTE = "data-oc-scrolling";
var GUEST_SCROLLBAR_CSS = `
:root {
  /* Quiet at rest like the app's own thumbs; hover gives a clear grab target. */
  --oc-scrollbar-thumb: color-mix(in srgb, var(--oc-muted, currentColor) 18%, transparent);
  --oc-scrollbar-thumb-hover: color-mix(in srgb, var(--oc-muted, currentColor) 36%, transparent);
  scrollbar-gutter: stable;
}
* {
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}
:hover, [${GUEST_SCROLLING_ATTRIBUTE}] {
  scrollbar-color: var(--oc-scrollbar-thumb) transparent;
}
/* Chromium's standard scrollbar properties otherwise override its pseudo-elements. */
@supports selector(::-webkit-scrollbar) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-width: auto; scrollbar-color: auto; }
  ::-webkit-scrollbar { width: 6px; height: 6px; background: transparent; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: transparent;
    border-radius: 999px;
    min-width: 24px;
    min-height: 24px;
  }
  :hover::-webkit-scrollbar-thumb, [${GUEST_SCROLLING_ATTRIBUTE}]::-webkit-scrollbar-thumb { background: var(--oc-scrollbar-thumb); }
  ::-webkit-scrollbar-thumb:hover { background: var(--oc-scrollbar-thumb-hover); }
  ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
}
@media (forced-colors: active) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-color: auto; }
  ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-thumb:hover { background: CanvasText; }
}
`;
function installGuestScrollbarActivity(doc) {
  const root = doc.documentElement;
  if (root.hasAttribute("data-oc-scrollbar-activity"))
    return;
  root.setAttribute("data-oc-scrollbar-activity", "");
  const timers = /* @__PURE__ */ new WeakMap();
  doc.addEventListener("scroll", (event) => {
    const target = event.target === doc ? root : event.target;
    if (!(target instanceof Element))
      return;
    if (!target.hasAttribute("data-oc-scrolling"))
      target.setAttribute("data-oc-scrolling", "");
    const pending = timers.get(target);
    if (pending !== void 0)
      clearTimeout(pending);
    timers.set(target, setTimeout(() => {
      timers.delete(target);
      target.removeAttribute("data-oc-scrolling");
    }, 1e3));
  }, { capture: true, passive: true });
}
var GUEST_SCROLLBAR_SCRIPT = `(${installGuestScrollbarActivity.toString()})(document);`;

// node_modules/@openchamber/sdk/dist/manifest.js
var GUEST_PROVIDER_LOGO_BYTES_MAX = 1024 * 1024;
var TRACKER_URL_TOKENS = ["{id}", "{segment}", "{segments+}"];
var TRACKER_URL_TOKEN_SET = new Set(TRACKER_URL_TOKENS);

// node_modules/@openchamber/sdk/dist/session-events.js
var GUEST_SESSION_EVENT_TYPES = [
  "turn-finished",
  "turn-failed",
  "permission-asked",
  "question-asked",
  "turn-started",
  "session-created",
  "session-archived",
  "session-deleted"
];
var SESSION_EVENTS_IDLE_MS = 10 * 6e4;
var EVENT_TYPES = new Set(GUEST_SESSION_EVENT_TYPES);

// node_modules/@openchamber/sdk/dist/service-host.js
var SERVICE_HOST_PATH = "/service/call";
var OPENCHAMBER_HOST_CALLBACK_URL_ENV = "OPENCHAMBER_HOST_CALLBACK_URL";
var SERVICE_HOST_TIMEOUT_MS = 3e4;
var SERVICE_SCHEDULE_IDLE_MS = 10 * 6e4;
var MENTIONS_IDLE_MS = 10 * 6e4;
var ServiceHostError = class extends Error {
  code;
  status;
  constructor(message, code, status) {
    super(message);
    this.name = "ServiceHostError";
    this.code = code;
    this.status = status;
  }
};
var createServiceHost = ({ env }) => {
  const call = async (method, input) => {
    const base = env[OPENCHAMBER_HOST_CALLBACK_URL_ENV];
    const token2 = env.OPENCHAMBER_SERVICE_TOKEN;
    if (!base || !token2)
      throw new ServiceHostError("This service was not started by OpenChamber.", "HOST_UNAVAILABLE", 0);
    let response;
    try {
      response = await fetch(`${base.replace(/\/+$/, "")}${SERVICE_HOST_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token2}`, "Content-Type": "application/json" },
        body: JSON.stringify({ method, input }),
        signal: AbortSignal.timeout(SERVICE_HOST_TIMEOUT_MS)
      });
    } catch {
      throw new ServiceHostError("OpenChamber did not answer.", "HOST_UNAVAILABLE", 0);
    }
    const body = await response.json().catch(() => null);
    if (response.ok && body?.result !== void 0)
      return body.result;
    throw new ServiceHostError(body?.error?.message ?? `OpenChamber answered HTTP ${response.status}.`, body?.error?.code ?? "HOST_UNAVAILABLE", response.status);
  };
  return {
    sessions: {
      start: (input) => call("sessions.start", input),
      send: (sessionId, prompt) => call("sessions.send", { sessionId, prompt }),
      retry: (sessionId) => call("sessions.retry", { sessionId }),
      status: (sessionId) => call("sessions.status", { sessionId }),
      lastReply: (sessionId) => call("sessions.lastReply", { sessionId }),
      stop: (sessionId) => call("sessions.stop", { sessionId }),
      answerPermission: (sessionId, requestId, answer) => call("sessions.answerPermission", { sessionId, requestId, ...answer }),
      answerForm: (sessionId, formId, values, message) => call("sessions.answerForm", { sessionId, formId, values, ...message === void 0 ? {} : { message } })
    },
    setInstructions: (directory, text) => call("instructions.set", { directory, text }),
    emit: (topic, data) => call("panels.emit", { topic, data }),
    readSettings: () => call("settings.read", {}).then(({ settings }) => settings),
    needsConfiguration: (message) => call("status.set", { needsConfiguration: message }),
    setMark: (target, mark) => call("marks.set", { target, mark }),
    providerAccounts: {
      list: () => call("providerAccounts.list", {}).then(({ providers }) => providers),
      activate: (input) => call("providerAccounts.activate", input)
    }
  };
};

// node_modules/@openchamber/sdk/dist/contract.js
var GUEST_FILE_STAT_KINDS = ["file", "directory", "other", "missing"];
var GUEST_GENERATE_LATE_KEEP_MS = 60 * 6e4;
var HOST_REQUEST_ERROR_CODES = [
  "HOST_UNAVAILABLE",
  "HOST_TIMEOUT",
  "HOST_REJECTED",
  "DISCONNECTED",
  "DISABLED",
  "BAD_PATH",
  "NO_INTEGRATION",
  "NO_SERVICE",
  "SERVICE_FAILED",
  "REQUEST_FAILED",
  "RESPONSE_TOO_LARGE",
  "NO_SESSION",
  "SESSION_BUSY",
  "NOT_GRANTED",
  "NO_DIRECTORY",
  "NOT_FOUND",
  "FILE_TOO_LARGE",
  "DENIED",
  "NO_MODEL",
  "MODEL_FAILED",
  "UNSUPPORTED"
];
var SERVICE_STATUS_VALUES = ["stopped", "starting", "ready", "failed"];
var hostRequestErrorCodeSet = new Set(HOST_REQUEST_ERROR_CODES);
var serviceStatusSet = new Set(SERVICE_STATUS_VALUES);
var fileStatKindSet = new Set(GUEST_FILE_STAT_KINDS);

// node_modules/@openchamber/sdk/dist/service-providers.js
var BROWSER_CONTROL_ACTIONS = [
  "browser.open",
  "browser.snapshot",
  "browser.click",
  "browser.type",
  "browser.select",
  "browser.scroll",
  "browser.back",
  "browser.forward",
  "browser.inspect",
  "browser.capture",
  "browser.resize",
  "browser.close"
];
var BROWSER_PROVIDER_IDLE_MS = 10 * 6e4;
var CONTROL_ACTIONS = new Set(BROWSER_CONTROL_ACTIONS);
var SOURCE_CONTROL_PROVIDER_IDLE_MS = 10 * 6e4;
var NOTIFICATIONS_PROVIDER_IDLE_MS = 10 * 6e4;
var TRACKER_PROVIDER_IDLE_MS = 10 * 6e4;
var QUOTA_PROVIDER_IDLE_MS = 10 * 6e4;

// node_modules/@openchamber/sdk/dist/service-surface.js
var SURFACE_CONTROLLERS = ["none", "agent", "user"];
var CONTROLLERS = new Set(SURFACE_CONTROLLERS);

// service/main.ts
var VERSION = 1;
var DATA_DIR = process.env.OPENCHAMBER_AGENT_ROOMS_DIR?.trim() || path.join(os.homedir(), ".openchamber-agent-rooms");
var ROOMS_FILE = path.join(DATA_DIR, "rooms.json");
var MESSAGES_DIR = path.join(DATA_DIR, "messages");
var WORKSPACE_DIR = path.join(DATA_DIR, "workspace");
var WAKE_FILE = path.join(DATA_DIR, "wake-state.json");
var LOCK_DIR = path.join(DATA_DIR, "rooms.lock");
var SERVICE_DATA_DIR = process.env.OPENCHAMBER_SERVICE_DATA_DIR?.trim();
var LEADS_DIR_OVERRIDE = process.env.OPENCHAMBER_AGENT_ROOMS_LEADS_DIR?.trim();
var LEAD_ID_RE = /^ses_[A-Za-z0-9]+$/;
var LEAD_CACHE_MS = 5e3;
var WAKE_LIMIT = 50;
var WAKE_AGENT_LIMIT = 40;
var WAKE_HUMAN_LIMIT = 10;
var WAKE_WINDOW_MS = 36e5;
var WAKE_DEBOUNCE_MS = 2e3;
var WAKE_AGENT_DEBOUNCE_MS = 3e4;
var MAX_WAKE_TARGETS = 12;
var MAX_PROMPT_CHARS = 6e3;
var MAX_TEXT = 6e3;
var MAX_DOC_BYTES = 256 * 1024;
var MAX_DOCS_PER_ROOM = 100;
var MAX_DOC_TITLE = 120;
var MAX_DOC_SUMMARY = 240;
var DOC_ID_RE = /^d_[a-z0-9_]+$/;
var TICKETS_DIR = path.join(DATA_DIR, "tickets");
var MAX_TICKETS_PER_ROOM = 500;
var MAX_TICKET_TITLE = 160;
var MAX_TICKET_DESCRIPTION = 2e4;
var MAX_TICKET_COMMENT = 2e3;
var MAX_TICKET_EVENTS = 500;
var TICKET_ID_RE = /^t_[a-z0-9_]+$/;
var TICKET_STATUSES = ["open", "doing", "blocked", "done", "cancelled"];
var TICKET_PRIORITIES = ["low", "normal", "high", "urgent"];
var POLL_MS = 1200;
var MARK_REFRESH_MS = 5e3;
var MARK_TEXT_MAX = 200;
var MAX_MARK_UPDATES = 3;
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!port || !token) {
  console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}
var host = createServiceHost({ env: process.env });
var HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var normalize = (value) => String(value ?? "").trim().toLowerCase();
var budgetCount = (value, max) => Math.min(max, Math.max(0, Math.floor(Number(value) || 0)));
var slugify = (value) => normalize(value).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
var newId = (prefix) => `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
var emptyStore = () => ({ v: VERSION, rooms: [] });
var defaultWakeState = () => ({
  v: VERSION,
  budget: { windowStart: Date.now(), agent: 0, human: 0 },
  cursors: {},
  skipped: 0,
  pending: {}
});
async function ensureDirs() {
  await fs.mkdir(MESSAGES_DIR, { recursive: true });
}
async function readStore() {
  try {
    const raw = await fs.readFile(ROOMS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== VERSION || !Array.isArray(parsed.rooms)) return emptyStore();
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") return emptyStore();
    throw error;
  }
}
async function writeStore(store) {
  await ensureDirs();
  const tmp = `${ROOMS_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(store, null, 2), "utf8");
  await fs.rename(tmp, ROOMS_FILE);
}
async function acquireLock() {
  await ensureDirs();
  const started = Date.now();
  for (; ; ) {
    try {
      await fs.mkdir(LOCK_DIR);
      return;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = await fs.stat(LOCK_DIR);
        if (Date.now() - stat.mtimeMs > 5e3) {
          await fs.rm(LOCK_DIR, { recursive: true, force: true });
          continue;
        }
      } catch {
      }
      if (Date.now() - started > 6e3) throw new Error("the rooms store is busy; try again");
      await sleep(25 + Math.floor(Math.random() * 40));
    }
  }
}
async function releaseLock() {
  await fs.rm(LOCK_DIR, { recursive: true, force: true }).catch(() => void 0);
}
async function withStore(mutate) {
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
function findRoom(store, ref) {
  const needle = normalize(ref);
  if (!needle) return null;
  return store.rooms.find((room) => room.id === ref || normalize(room.name) === needle || slugify(room.name) === needle) ?? null;
}
function workspaceDir(roomId) {
  return path.join(WORKSPACE_DIR, roomId);
}
function docIndexFile(roomId) {
  return path.join(workspaceDir(roomId), "index.json");
}
function emptyDocIndex() {
  return { v: 1, docs: [] };
}
async function readDocIndex(roomId) {
  try {
    const raw = await fs.readFile(docIndexFile(roomId), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.docs)) return emptyDocIndex();
    return {
      v: 1,
      docs: parsed.docs.filter((doc) => doc && typeof doc.id === "string" && DOC_ID_RE.test(doc.id) && typeof doc.title === "string")
    };
  } catch (error) {
    if (error?.code === "ENOENT") return emptyDocIndex();
    throw error;
  }
}
async function writeDocIndex(roomId, index) {
  const dir = workspaceDir(roomId);
  await fs.mkdir(dir, { recursive: true });
  const target = docIndexFile(roomId);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(index, null, 2), "utf8");
  await fs.rename(tmp, target);
}
function docContentFile(roomId, doc) {
  if (!DOC_ID_RE.test(doc.id)) throw new HttpError(400, "The document id is not valid.");
  return path.join(workspaceDir(roomId), `${doc.id}.${doc.format === "text" ? "txt" : "md"}`);
}
async function readDocContent(roomId, doc) {
  try {
    return await fs.readFile(docContentFile(roomId, doc), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}
async function writeDocContent(roomId, doc, content) {
  const dir = workspaceDir(roomId);
  await fs.mkdir(dir, { recursive: true });
  const target = docContentFile(roomId, doc);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, content, "utf8");
  await fs.rename(tmp, target);
}
async function removeDocContent(roomId, doc) {
  await fs.rm(docContentFile(roomId, doc), { force: true }).catch(() => void 0);
}
function findDoc(index, ref) {
  const needle = normalize(ref);
  if (!needle) return null;
  return index.docs.find((doc) => doc.id === ref || normalize(doc.title) === needle) ?? null;
}
function cleanDocTitle(value) {
  const title = String(value ?? "").trim().replace(/\s+/g, " ");
  if (!title) throw new HttpError(400, "Document title is required.");
  if (title.length > MAX_DOC_TITLE) {
    throw new HttpError(400, `Document title is longer than ${MAX_DOC_TITLE} characters.`);
  }
  return title;
}
function cleanDocContent(value) {
  const content = String(value ?? "");
  if (Buffer.byteLength(content, "utf8") > MAX_DOC_BYTES) {
    throw new HttpError(413, `Document is larger than ${Math.round(MAX_DOC_BYTES / 1024)} KB.`);
  }
  return content;
}
function cleanDocSummary(value, content) {
  const explicit = String(value ?? "").trim().replace(/\s+/g, " ");
  if (explicit) return explicit.slice(0, MAX_DOC_SUMMARY);
  const first = content.split(/\r?\n/).map((line) => line.replace(/^#+\s*/, "").trim()).find((line) => Boolean(line)) ?? "";
  return first.slice(0, MAX_DOC_SUMMARY);
}
function cleanDocFormat(value, fallback = "markdown") {
  if (value === void 0) return fallback;
  return value === "text" ? "text" : value === "markdown" ? "markdown" : fallback;
}
function docView(doc) {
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
    rev: doc.rev
  };
}
async function appendDocEvent(room, text) {
  await appendMessage(room.id, messageFor(
    room,
    { kind: "system", handle: "rooms" },
    text,
    [],
    true
  ));
}
function memberOf(room, sessionId) {
  return room.members.find((member) => member.sessionId === sessionId) ?? null;
}
function leadSessionOf(room) {
  if (room.createdBy === "user") return null;
  if (room.leadSessionId) return room.leadSessionId;
  if (room.members.some((member) => member.sessionId === room.createdBy)) return room.createdBy;
  return room.members.find((member) => member.handle === room.owner)?.sessionId ?? null;
}
function leadMemberOf(room) {
  const sessionId = leadSessionOf(room);
  return sessionId ? memberOf(room, sessionId) : null;
}
function leadsCandidates() {
  if (LEADS_DIR_OVERRIDE) return [LEADS_DIR_OVERRIDE];
  const candidates = [];
  if (SERVICE_DATA_DIR) {
    candidates.push(path.join(path.resolve(SERVICE_DATA_DIR, "..", ".."), "leads"));
  }
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  candidates.push(path.join(configHome, "openchamber", "leads"));
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, "OpenChamber", "leads"));
  candidates.push(path.join(os.homedir(), "Library", "Application Support", "openchamber", "leads"));
  return [...new Set(candidates)];
}
var leadCache = { at: 0, dir: null, ids: [] };
async function leadSnapshot() {
  if (Date.now() - leadCache.at < LEAD_CACHE_MS) return leadCache;
  let dir = null;
  for (const candidate of leadsCandidates()) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) {
        dir = candidate;
        break;
      }
    } catch {
    }
  }
  let ids = [];
  if (dir) {
    try {
      ids = (await fs.readdir(dir)).filter((name) => name.endsWith(".md")).map((name) => name.endsWith(".entry.md") ? name.slice(0, -".entry.md".length) : name.slice(0, -".md".length)).filter((id) => LEAD_ID_RE.test(id)).sort();
    } catch {
      ids = [];
    }
  }
  leadCache = { at: Date.now(), dir, ids };
  return leadCache;
}
function uniqueHandle(room, desired, sessionId) {
  const wanted = normalize(desired).replace(/^@/, "");
  const base = (HANDLE_RE.test(wanted) ? wanted : `agent-${sessionId.slice(-4)}`).slice(0, 28);
  let candidate = base;
  let suffix = 2;
  while (room.members.some((member) => member.sessionId !== sessionId && member.handle === candidate)) {
    candidate = `${base.slice(0, 26)}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}
function roomFile(roomId) {
  return path.join(MESSAGES_DIR, `${roomId}.jsonl`);
}
async function appendMessage(roomId, message) {
  await ensureDirs();
  await fs.appendFile(roomFile(roomId), `${JSON.stringify(message)}
`, "utf8");
}
async function readMessages(roomId) {
  try {
    const raw = await fs.readFile(roomFile(roomId), "utf8");
    const messages = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        if (message && message.v === VERSION && typeof message.id === "string") messages.push(message);
      } catch {
      }
    }
    return messages;
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}
function messageFor(room, author, text, mentions, silent = false, topic) {
  return {
    v: VERSION,
    id: newId("m"),
    roomId: room.id,
    ts: Date.now(),
    author,
    text,
    mentions,
    ...silent ? { silent: true } : {},
    ...topic ? { topic } : {}
  };
}
function parseMentions(text, explicit) {
  const found = /* @__PURE__ */ new Set();
  for (const match of String(text).matchAll(/@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g)) {
    found.add(normalize(match[1]));
  }
  if (Array.isArray(explicit)) {
    for (const value of explicit) {
      const handle = normalize(value).replace(/^@/, "");
      if (HANDLE_RE.test(handle)) found.add(handle);
    }
  }
  return [...found];
}
function visibleMessages(room, member, messages) {
  return messages.filter((message) => message.author.kind !== "system" && message.ts > (member.lastReadAt ?? 0) && message.author.sessionId !== member.sessionId).length;
}
var wakeState = defaultWakeState();
async function loadWakeState() {
  try {
    const raw = await fs.readFile(WAKE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== VERSION) return;
    const saved = parsed.budget ?? { windowStart: Date.now(), agent: 0, human: 0 };
    const split = typeof saved.agent === "number" && typeof saved.human === "number";
    const legacy = budgetCount(saved.count, WAKE_LIMIT);
    const agent = split ? budgetCount(saved.agent, WAKE_AGENT_LIMIT) : Math.min(legacy, WAKE_AGENT_LIMIT);
    const human = split ? budgetCount(saved.human, WAKE_HUMAN_LIMIT) : Math.min(Math.max(0, legacy - agent), WAKE_HUMAN_LIMIT);
    wakeState = {
      v: VERSION,
      budget: {
        windowStart: Number(saved.windowStart) || Date.now(),
        agent,
        human
      },
      cursors: parsed.cursors && typeof parsed.cursors === "object" ? parsed.cursors : {},
      skipped: Number(parsed.skipped) || 0,
      pending: parsed.pending && typeof parsed.pending === "object" ? parsed.pending : {}
    };
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.warn("Agent Rooms: could not read wake state:", error);
    }
  }
}
async function seedExistingCursors() {
  try {
    const store = await readStore();
    let changed = false;
    for (const room of store.rooms) {
      if (wakeState.cursors[room.id]) continue;
      const messages = await readMessages(room.id);
      const last = messages[messages.length - 1];
      wakeState.cursors[room.id] = { lastId: last?.id ?? "", lastTs: last?.ts ?? 0 };
      changed = true;
    }
    if (changed) await flushWakeState();
  } catch (error) {
    console.warn("Agent Rooms: could not seed wake cursors:", error);
  }
}
async function restorePendingWakes() {
  const pending = wakeState.pending;
  if (!pending) return;
  let changed = false;
  for (const [sessionId, refs] of Object.entries(pending)) {
    if (!Array.isArray(refs) || !refs.length) {
      delete pending[sessionId];
      changed = true;
      continue;
    }
    armWake(sessionId, RESTORE_WAKE_DELAY_MS, "agent");
  }
  if (changed) await flushWakeState();
}
var saveChain = Promise.resolve();
var saveTimer = null;
function flushWakeState() {
  const payload = JSON.stringify(wakeState, null, 2);
  saveChain = saveChain.then(async () => {
    await ensureDirs();
    const tmp = `${WAKE_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(tmp, payload, "utf8");
    await fs.rename(tmp, WAKE_FILE);
  }).catch((error) => {
    console.warn("Agent Rooms: could not save wake state:", error);
  });
  return saveChain;
}
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushWakeState();
  }, 400);
}
var MAX_PENDING_PER_SESSION = 50;
var MAX_WAKE_ATTEMPTS = 5;
var RESTORE_WAKE_DELAY_MS = 750;
var refKey = (ref) => `${ref.roomId}|${ref.id}`;
function rememberPending(sessionId, message) {
  if (!wakeState.pending) wakeState.pending = {};
  const list = wakeState.pending[sessionId] ?? (wakeState.pending[sessionId] = []);
  const key = refKey(message);
  if (list.some((ref) => refKey(ref) === key)) return;
  list.push({ roomId: message.roomId, id: message.id, attempts: 0 });
  if (list.length > MAX_PENDING_PER_SESSION) list.splice(0, list.length - MAX_PENDING_PER_SESSION);
  scheduleSave();
}
function forgetPending(sessionId, messages) {
  const list = wakeState.pending?.[sessionId];
  if (!list) return false;
  const keys = new Set(messages.map(refKey));
  const next = list.filter((ref) => !keys.has(refKey(ref)));
  if (next.length === list.length) return false;
  if (next.length) wakeState.pending[sessionId] = next;
  else delete wakeState.pending[sessionId];
  return true;
}
function bumpAttempts(sessionId, messages) {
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
async function resolvePending(sessionId) {
  const refs = [...wakeState.pending?.[sessionId] ?? []];
  if (!refs.length) return { messages: [], refs: [] };
  const cache = /* @__PURE__ */ new Map();
  const messages = [];
  const kept = [];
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
    if (kept.length) wakeState.pending[sessionId] = kept;
    else delete wakeState.pending[sessionId];
    scheduleSave();
  }
  messages.sort((a, b) => a.ts - b.ts);
  return { messages, refs: kept };
}
function refundBudget(windowStart, kind) {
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
    human: { used: human, limit: WAKE_HUMAN_LIMIT }
  };
}
function takeBudget(kind) {
  const now = Date.now();
  const budget = wakeState.budget;
  if (now - budget.windowStart >= WAKE_WINDOW_MS) {
    budget.windowStart = now;
    budget.agent = 0;
    budget.human = 0;
  }
  const used = budget.agent + budget.human;
  const kindLimit = kind === "human" ? WAKE_HUMAN_LIMIT : WAKE_AGENT_LIMIT;
  if (used >= WAKE_LIMIT || budget[kind] >= kindLimit) {
    wakeState.skipped += 1;
    scheduleSave();
    return false;
  }
  budget[kind] += 1;
  scheduleSave();
  return true;
}
var wakeTimers = /* @__PURE__ */ new Map();
var delivering = /* @__PURE__ */ new Set();
function armWake(sessionId, delay, kind) {
  const existing = wakeTimers.get(sessionId);
  if (existing) {
    const remaining = existing.dueAt - Date.now();
    if (kind !== "human" || remaining <= WAKE_DEBOUNCE_MS) return;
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
function resolveTargets(room, message) {
  const authorId = message.author.kind === "agent" ? message.author.sessionId : void 0;
  const mentioned = new Set(message.mentions.map(normalize));
  if (message.author.kind === "system" && !mentioned.size) return [];
  if (mentioned.has("everyone") || room.notify === "all" && message.author.kind !== "system") {
    return room.members.filter((member) => member.sessionId !== authorId);
  }
  if (!mentioned.size) return [];
  return room.members.filter((member) => mentioned.has(member.handle) && member.sessionId !== authorId);
}
function scheduleWake(room, message) {
  if (message.silent) return;
  const allTargets = resolveTargets(room, message);
  const targets = allTargets.slice(0, MAX_WAKE_TARGETS);
  if (allTargets.length > targets.length) {
    void emit("wake-skipped", {
      roomId: room.id,
      reason: "recipient-limit",
      dropped: allTargets.slice(MAX_WAKE_TARGETS).map((member) => member.handle)
    });
  }
  const kind = message.author.kind === "user" ? "human" : "agent";
  const delay = message.author.kind === "agent" ? WAKE_AGENT_DEBOUNCE_MS : WAKE_DEBOUNCE_MS;
  for (const member of targets) {
    rememberPending(member.sessionId, message);
    armWake(member.sessionId, delay, kind);
  }
}
function composeWake(groups) {
  const lines = ["[Agent Rooms] You have new messages in a shared room."];
  for (const group of groups) {
    lines.push("");
    lines.push(`Room "${group.room.name}" (${group.room.id}) \u2014 you are @${group.member.handle}. Members: ${group.room.members.map((member) => `@${member.handle}`).join(", ")}.`);
    for (const message of group.messages.slice(-5)) {
      const who = message.author.kind === "user" ? "the user" : message.author.kind === "system" ? "rooms" : `@${message.author.handle}`;
      const text = message.text.length > 500 ? `${message.text.slice(0, 500)}\u2026` : message.text;
      const time = new Date(message.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      lines.push(`[${time}] ${who}: ${text}`);
    }
    lines.push(`Read the room with room_read { "room": ${JSON.stringify(group.room.id)} } and reply with room_post. Check assigned tickets with room_ticket_list; put long reports, specs and notes in room_doc_write, not in chat.`);
  }
  lines.push("");
  lines.push("Answer in the room, not in this chat; this is only the notification.");
  return lines.join("\n").slice(0, MAX_PROMPT_CHARS);
}
async function deliverWake(sessionId) {
  if (delivering.has(sessionId)) {
    armWake(sessionId, WAKE_DEBOUNCE_MS, "agent");
    return;
  }
  delivering.add(sessionId);
  let budgetWindow = 0;
  let budgetKind = "agent";
  let budgetTaken = false;
  let messages = [];
  try {
    const resolved = await resolvePending(sessionId);
    messages = resolved.messages;
    if (!messages.length) return;
    const store = await readStore();
    const groups = [];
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
      if (forgetPending(sessionId, messages)) await flushWakeState();
      return;
    }
    const kind = messages.some((message) => message.author.kind === "user") ? "human" : "agent";
    if (!takeBudget(kind)) {
      await emit("wake-skipped", {
        sessionId,
        reason: "budget",
        kind,
        rooms: groups.map((group) => group.room.id)
      });
      const wait = Math.min(WAKE_WINDOW_MS, Math.max(3e4, budgetView().resetAt - Date.now() + 5e3));
      armWake(sessionId, wait, "agent");
      return;
    }
    budgetWindow = wakeState.budget.windowStart;
    budgetKind = kind;
    budgetTaken = true;
    const prompt = composeWake(groups);
    await host.sessions.send(sessionId, prompt);
    budgetTaken = false;
    if (forgetPending(sessionId, messages)) await flushWakeState();
    await emit("wake", {
      sessionId,
      rooms: groups.map((group) => group.room.id),
      handles: groups.map((group) => group.member.handle),
      kind
    });
  } catch (error) {
    if (budgetTaken) refundBudget(budgetWindow, budgetKind);
    const attempts = bumpAttempts(sessionId, messages);
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`Agent Rooms: could not wake ${sessionId} (attempt ${attempts}):`, detail);
    if (attempts <= MAX_WAKE_ATTEMPTS) {
      scheduleSave();
      const delay = Math.min(6e4, 5e3 * 2 ** Math.max(0, attempts - 1));
      armWake(sessionId, delay, "agent");
      await emit("wake-failed", { sessionId, message: wakeErrorText(error), retrying: true });
      return;
    }
    if (forgetPending(sessionId, messages)) await flushWakeState();
    await emit("wake-failed", { sessionId, message: wakeErrorText(error), retrying: false });
  } finally {
    delivering.delete(sessionId);
  }
}
function wakeErrorText(error) {
  const code = error?.code;
  switch (code) {
    case "NOT_GRANTED":
      return "the extension is not approved to send prompts";
    case "RATE_LIMITED":
    case "TOO_MANY_PROMPTS":
      return "the hourly prompt limit was reached";
    case "SESSION_NOT_FOUND":
      return "the session no longer exists";
    case "HOST_UNAVAILABLE":
      return "OpenChamber did not answer";
    default:
      return typeof code === "string" && code ? `the host refused the wake (${code})` : "the host did not accept the wake";
  }
}
var lastMarks = /* @__PURE__ */ new Map();
var lastMarksAt = 0;
var marksDirty = true;
var marksRunning = false;
var markQueue = [];
function queueMark(sessionId, count, roomNames) {
  const signature = count ? `${count}:${roomNames.slice(0, 3).join(",")}` : "";
  if ((lastMarks.get(sessionId) ?? "") === signature) return;
  const text = roomNames.length > 1 ? `${count} unread in ${roomNames.length} rooms` : `${count} unread in #${roomNames[0] ?? "a room"}`;
  const entry = {
    sessionId,
    signature,
    mark: count ? { icon: "chat-3", tone: count >= 3 ? "warning" : "info", text: text.slice(0, MARK_TEXT_MAX) } : null
  };
  const existing = markQueue.findIndex((item) => item.sessionId === sessionId);
  if (existing >= 0) markQueue[existing] = entry;
  else markQueue.push(entry);
}
async function refreshMarks(store, cache) {
  if (marksRunning) return;
  const now = Date.now();
  if (!marksDirty && now - lastMarksAt < 3e4) return;
  if (now - lastMarksAt < MARK_REFRESH_MS) {
    marksDirty = true;
    return;
  }
  lastMarksAt = now;
  marksDirty = false;
  marksRunning = true;
  try {
    const totals = /* @__PURE__ */ new Map();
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
        console.warn("Agent Rooms: could not set a session mark:", error);
        markQueue.push(update);
        break;
      }
    }
    if (markQueue.length) marksDirty = true;
  } finally {
    marksRunning = false;
  }
}
var scanning = false;
var storeMtime = 0;
async function scan() {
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
    }
    const store = await readStore();
    if (roomsChanged) {
      marksDirty = true;
      void emit("rooms-changed", { at: Date.now() });
    }
    let cursorsChanged = false;
    let freshAny = false;
    let newMessages = false;
    const messagesByRoom = /* @__PURE__ */ new Map();
    for (const room of store.rooms) {
      const messages = await readMessages(room.id);
      messagesByRoom.set(room.id, messages);
      const cursor = wakeState.cursors[room.id];
      if (!cursor) {
        wakeState.cursors[room.id] = { lastId: "", lastTs: 0 };
        cursorsChanged = true;
      }
      const active = wakeState.cursors[room.id];
      const index = messages.findIndex((message) => message.id === active.lastId);
      const fresh = active.lastId && index >= 0 ? messages.slice(index + 1) : messages.filter((message) => message.ts > active.lastTs);
      if (!fresh.length) continue;
      for (const message of fresh) scheduleWake(room, message);
      const last = fresh[fresh.length - 1];
      wakeState.cursors[room.id] = { lastId: last.id, lastTs: last.ts };
      cursorsChanged = true;
      marksDirty = true;
      freshAny = true;
      if (fresh.some((message) => !message.silent)) newMessages = true;
    }
    if (cursorsChanged) await flushWakeState();
    if (newMessages) {
      void emit("message", { roomIds: store.rooms.map((room) => room.id), at: Date.now() });
    }
    if (freshAny) void emit("rooms-changed", { at: Date.now() });
    void refreshMarks(store, messagesByRoom).catch((error) => {
      console.warn("Agent Rooms: could not refresh marks:", error);
    });
  } catch (error) {
    console.warn("Agent Rooms: scan failed:", error);
  } finally {
    scanning = false;
  }
}
var json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};
var MAX_BODY_CHARS = 1e6;
var readBody = (req) => new Promise((resolve, reject) => {
  let body = "";
  let tooLarge = false;
  req.on("data", (chunk) => {
    if (tooLarge) return;
    body += chunk;
    if (body.length > MAX_BODY_CHARS) {
      tooLarge = true;
      body = "";
    }
  });
  req.on("end", () => {
    if (tooLarge) reject(new HttpError(413, "Request body is too large."));
    else resolve(body);
  });
  req.on("error", reject);
});
function authorized(header) {
  const expected = `Bearer ${token}`;
  if (!header || header.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(header), Buffer.from(expected));
  } catch {
    return false;
  }
}
function parseJson(body) {
  if (!body.trim()) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.");
  }
}
function roomView(room, last, messageCount) {
  return {
    id: room.id,
    name: room.name,
    createdAt: room.createdAt,
    notify: room.notify,
    owner: room.owner ?? (room.createdBy === "user" ? "you" : void 0),
    leadSessionId: leadSessionOf(room),
    members: room.members.map((member) => ({
      sessionId: member.sessionId,
      handle: member.handle,
      joinedAt: member.joinedAt
    })),
    messageCount,
    lastMessage: last ? {
      id: last.id,
      ts: last.ts,
      author: last.author,
      text: last.text,
      mentions: last.mentions
    } : null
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
    rooms.push({
      ...roomView(room, messages[messages.length - 1] ?? null, messages.length),
      docCount: docs.docs.length,
      ticketCount: ticketList.filter(isActiveTicket).length,
      ticketUpdatedAt: ticketList.reduce((max, ticket) => Math.max(max, ticket.updatedAt), 0)
    });
  }
  rooms.sort((a, b) => (b.lastMessage?.ts ?? b.createdAt) - (a.lastMessage?.ts ?? a.createdAt));
  return {
    version: VERSION,
    storage: DATA_DIR,
    wake: budgetView(),
    leads: leadData.ids,
    leadsDir: leadData.dir,
    rooms
  };
}
async function listDocs(roomId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  const index = await readDocIndex(room.id);
  const docs = index.docs.map(docView).sort((a, b) => b.updatedAt - a.updatedAt);
  return { roomId: room.id, docs };
}
async function readDocDetail(roomId, docId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  const index = await readDocIndex(room.id);
  const doc = findDoc(index, docId);
  if (!doc) throw new HttpError(404, "Document not found.");
  const content = await readDocContent(room.id, doc);
  return { doc: docView(doc), content };
}
async function createDoc(roomId, input) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const index = await readDocIndex(room.id);
    if (index.docs.length >= MAX_DOCS_PER_ROOM) {
      throw new HttpError(409, `This room already has ${MAX_DOCS_PER_ROOM} documents. Delete one first.`);
    }
    const title = cleanDocTitle(input.title);
    const duplicate = index.docs.find((doc2) => normalize(doc2.title) === normalize(title));
    if (duplicate) {
      throw new HttpError(409, `A document named "${duplicate.title}" already exists (${duplicate.id}). Update it instead.`);
    }
    const content = cleanDocContent(input.content);
    const format = cleanDocFormat(input.format);
    const now = Date.now();
    const author = { kind: "user", handle: "you" };
    const doc = {
      id: newId("d"),
      roomId: room.id,
      title,
      format,
      summary: cleanDocSummary(input.summary, content),
      createdAt: now,
      updatedAt: now,
      author,
      updatedBy: author,
      bytes: Buffer.byteLength(content, "utf8"),
      rev: 1
    };
    await writeDocContent(room.id, doc, content);
    index.docs.push(doc);
    await writeDocIndex(room.id, index);
    await appendDocEvent(room, `Document "${title}" added by the user (${doc.id}).`);
    return docView(doc);
  });
}
async function updateDoc(roomId, docId, input) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const index = await readDocIndex(room.id);
    const doc = findDoc(index, docId);
    if (!doc) throw new HttpError(404, "Document not found.");
    const title = input.title === void 0 ? doc.title : cleanDocTitle(input.title);
    if (title !== doc.title) {
      const duplicate = index.docs.find((entry) => entry.id !== doc.id && normalize(entry.title) === normalize(title));
      if (duplicate) {
        throw new HttpError(409, `A document named "${duplicate.title}" already exists (${duplicate.id}).`);
      }
    }
    const content = input.content === void 0 ? await readDocContent(room.id, doc) : cleanDocContent(input.content);
    const format = cleanDocFormat(input.format, doc.format);
    const summary = input.summary !== void 0 || input.content !== void 0 ? cleanDocSummary(input.summary, content) : doc.summary;
    const next = {
      ...doc,
      title,
      format,
      summary,
      updatedAt: Date.now(),
      updatedBy: { kind: "user", handle: "you" },
      bytes: Buffer.byteLength(content, "utf8"),
      rev: doc.rev + 1
    };
    await writeDocContent(room.id, next, content);
    if (format !== doc.format) await removeDocContent(room.id, doc);
    index.docs = index.docs.map((entry) => entry.id === doc.id ? next : entry);
    await writeDocIndex(room.id, index);
    await appendDocEvent(room, `Document "${title}" updated by the user (${doc.id}).`);
    return docView(next);
  });
}
async function deleteDoc(roomId, docId) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const index = await readDocIndex(room.id);
    const doc = findDoc(index, docId);
    if (!doc) throw new HttpError(404, "Document not found.");
    await removeDocContent(room.id, doc);
    index.docs = index.docs.filter((entry) => entry.id !== doc.id);
    await writeDocIndex(room.id, index);
    await appendDocEvent(room, `Document "${doc.title}" removed by the user (${doc.id}).`);
    return { removed: true, id: doc.id };
  });
}
var PANEL_AUTHOR = { kind: "user", handle: "you" };
var USER_ASSIGNEE_HANDLE = "you";
function isUserAssignee(assignee) {
  return Boolean(assignee) && !assignee?.sessionId;
}
function ticketAssigneeLabel(assignee) {
  if (!assignee) return "unassigned";
  return isUserAssignee(assignee) ? "the user" : `@${assignee.handle}`;
}
function sameTicketAssignee(a, b) {
  if (!a || !b) return a === b;
  return a.sessionId === b.sessionId && a.handle === b.handle;
}
var TICKET_STATUS_LABEL = {
  open: "open",
  doing: "in progress",
  blocked: "blocked",
  done: "done",
  cancelled: "cancelled"
};
var TICKET_PRIORITY_WEIGHT = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3
};
function ticketFile(roomId) {
  if (!/^r_[a-z0-9_]+$/.test(roomId)) throw new HttpError(400, "The room id is not valid.");
  return path.join(TICKETS_DIR, `${roomId}.json`);
}
function emptyTicketStore() {
  return { v: 1, next: 1, tickets: [] };
}
async function readTicketStore(roomId) {
  try {
    const raw = await fs.readFile(ticketFile(roomId), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.tickets)) return emptyTicketStore();
    return {
      v: 1,
      next: Math.max(1, Number(parsed.next) || parsed.tickets.length + 1),
      tickets: parsed.tickets.filter((ticket) => ticket && typeof ticket.id === "string" && TICKET_ID_RE.test(ticket.id) && typeof ticket.title === "string" && Array.isArray(ticket.events))
    };
  } catch (error) {
    if (error?.code === "ENOENT") return emptyTicketStore();
    throw error;
  }
}
async function writeTicketStore(roomId, store) {
  await fs.mkdir(TICKETS_DIR, { recursive: true });
  const target = ticketFile(roomId);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(store, null, 2), "utf8");
  await fs.rename(tmp, target);
}
function findTicket(store, ref) {
  const raw = String(ref ?? "").trim();
  const needle = normalize(raw);
  if (!needle) return null;
  return store.tickets.find((ticket) => ticket.id === raw || `#${ticket.num}` === raw || String(ticket.num) === raw || normalize(ticket.title) === needle) ?? null;
}
function cleanTicketTitle(value) {
  const title = String(value ?? "").trim().replace(/\s+/g, " ");
  if (!title) throw new HttpError(400, "Ticket title is required.");
  if (title.length > MAX_TICKET_TITLE) {
    throw new HttpError(400, `Ticket title is longer than ${MAX_TICKET_TITLE} characters.`);
  }
  return title;
}
function cleanTicketDescription(value) {
  const description = String(value ?? "");
  if (description.length > MAX_TICKET_DESCRIPTION) {
    throw new HttpError(400, `Ticket description is longer than ${MAX_TICKET_DESCRIPTION} characters.`);
  }
  return description;
}
function cleanTicketComment(value) {
  const comment = String(value ?? "").trim();
  if (!comment) throw new HttpError(400, "The note is empty.");
  if (comment.length > MAX_TICKET_COMMENT) {
    throw new HttpError(400, `A note is limited to ${MAX_TICKET_COMMENT} characters.`);
  }
  return comment;
}
function cleanTicketStatus(value) {
  if (typeof value !== "string" || !TICKET_STATUSES.includes(value)) {
    throw new HttpError(400, `Status must be one of: ${TICKET_STATUSES.join(", ")}.`);
  }
  return value;
}
function cleanTicketPriority(value) {
  if (typeof value !== "string" || !TICKET_PRIORITIES.includes(value)) {
    throw new HttpError(400, `Priority must be one of: ${TICKET_PRIORITIES.join(", ")}.`);
  }
  return value;
}
function isActiveTicket(ticket) {
  return ticket.status !== "done" && ticket.status !== "cancelled";
}
function compareTickets(a, b) {
  const active = Number(isActiveTicket(b)) - Number(isActiveTicket(a));
  if (active) return active;
  const priority = TICKET_PRIORITY_WEIGHT[a.priority] - TICKET_PRIORITY_WEIGHT[b.priority];
  if (priority) return priority;
  return b.updatedAt - a.updatedAt;
}
function findMemberRef(room, ref) {
  const raw = String(ref ?? "").trim();
  if (!raw) return null;
  const handle = normalize(raw).replace(/^@/, "");
  return room.members.find((member) => member.sessionId === raw || member.handle === handle) ?? null;
}
function resolveTicketAssignee(room, value, actor) {
  if (value === void 0) return void 0;
  if (value === null || value === "") return null;
  const raw = String(value).trim();
  if (!raw || /^(none|unassigned)$/i.test(raw)) return null;
  const alias = raw.replace(/^@/, "").toLowerCase();
  if (alias === "user" || alias === "you" || alias === "human") {
    return { sessionId: null, handle: USER_ASSIGNEE_HANDLE };
  }
  if (alias === "me") {
    const self = actor.sessionId ? memberOf(room, actor.sessionId) : null;
    if (self) return { sessionId: self.sessionId, handle: self.handle };
    if (actor.kind === "user") return { sessionId: null, handle: USER_ASSIGNEE_HANDLE };
    throw new HttpError(400, "There is no agent session to assign this ticket to.");
  }
  const member = findMemberRef(room, raw);
  if (!member) {
    throw new HttpError(400, `Assignee must be a room member, "user" for the human, or "me": @${room.members.map((entry) => entry.handle).join(", @") || "no members"}.`);
  }
  return { sessionId: member.sessionId, handle: member.handle };
}
function ticketSummary(ticket) {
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
    lastEvent: ticket.events[ticket.events.length - 1] ?? null
  };
}
function ticketDetail(ticket) {
  return {
    ...ticketSummary(ticket),
    description: ticket.description,
    events: ticket.events
  };
}
async function appendTicketSignal(room, text) {
  await appendMessage(room.id, messageFor(
    room,
    { kind: "system", handle: "rooms" },
    text,
    [],
    true,
    "ticket"
  ));
}
async function appendTicketAssignment(room, ticket, assignee) {
  await appendMessage(room.id, messageFor(
    room,
    { kind: "system", handle: "rooms" },
    `Ticket #${ticket.num} "${ticket.title}" (${ticket.id}) is assigned to ${ticketAssigneeLabel(assignee)}.`,
    isUserAssignee(assignee) ? [] : [assignee.handle]
  ));
}
async function listTickets(roomId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  const ticketStore = await readTicketStore(room.id);
  const tickets = ticketStore.tickets.slice().sort(compareTickets).map(ticketSummary);
  return {
    roomId: room.id,
    tickets,
    counts: {
      total: ticketStore.tickets.length,
      active: ticketStore.tickets.filter(isActiveTicket).length
    }
  };
}
async function readTicket(roomId, ticketRef) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  const ticketStore = await readTicketStore(room.id);
  const ticket = findTicket(ticketStore, ticketRef);
  if (!ticket) throw new HttpError(404, "Ticket not found.");
  return { roomId: room.id, ticket: ticketDetail(ticket) };
}
async function createTicket(roomId, input, actor = PANEL_AUTHOR) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const ticketStore = await readTicketStore(room.id);
    if (ticketStore.tickets.length >= MAX_TICKETS_PER_ROOM) {
      throw new HttpError(409, `This room already has ${MAX_TICKETS_PER_ROOM} tickets.`);
    }
    const title = cleanTicketTitle(input.title);
    const description = cleanTicketDescription(input.description);
    const priority = input.priority === void 0 ? "normal" : cleanTicketPriority(input.priority);
    const assignee = resolveTicketAssignee(room, input.assignee, actor) ?? null;
    const now = Date.now();
    const ticket = {
      id: newId("t"),
      roomId: room.id,
      num: ticketStore.next,
      title,
      description,
      status: "open",
      priority,
      assignee,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      events: [{
        ts: now,
        kind: "created",
        by: actor,
        text: `Created the ticket${assignee ? ` and assigned it to ${ticketAssigneeLabel(assignee)}` : ""}.`
      }]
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
async function updateTicket(roomId, ticketRef, input, actor = PANEL_AUTHOR) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const ticketStore = await readTicketStore(room.id);
    const ticket = findTicket(ticketStore, ticketRef);
    if (!ticket) throw new HttpError(404, "Ticket not found.");
    const now = Date.now();
    const events = [];
    let assignmentChanged = false;
    let nextAssignee = ticket.assignee;
    if (input.title !== void 0) {
      const title = cleanTicketTitle(input.title);
      if (title !== ticket.title) {
        events.push({
          ts: now,
          kind: "edited",
          by: actor,
          text: `Renamed from "${ticket.title}" to "${title}".`
        });
        ticket.title = title;
      }
    }
    if (input.description !== void 0) {
      const description = cleanTicketDescription(input.description);
      if (description !== ticket.description) {
        events.push({ ts: now, kind: "edited", by: actor, text: "Updated the description." });
        ticket.description = description;
      }
    }
    if (input.priority !== void 0) {
      const priority = cleanTicketPriority(input.priority);
      if (priority !== ticket.priority) {
        events.push({
          ts: now,
          kind: "priority",
          by: actor,
          text: `Priority ${TICKET_PRIORITY_WEIGHT[ticket.priority] < TICKET_PRIORITY_WEIGHT[priority] ? "lowered" : "raised"} from ${ticket.priority} to ${priority}.`
        });
        ticket.priority = priority;
      }
    }
    if (input.status !== void 0) {
      const status = cleanTicketStatus(input.status);
      if (status !== ticket.status) {
        events.push({
          ts: now,
          kind: "status",
          by: actor,
          text: `Status ${TICKET_STATUS_LABEL[ticket.status]} \u2192 ${TICKET_STATUS_LABEL[status]}.`
        });
        ticket.status = status;
      }
    }
    if (input.assignee !== void 0) {
      const assignee = resolveTicketAssignee(room, input.assignee, actor) ?? null;
      if (!sameTicketAssignee(assignee, ticket.assignee)) {
        assignmentChanged = true;
        nextAssignee = assignee;
        events.push({
          ts: now,
          kind: assignee ? "assigned" : "unassigned",
          by: actor,
          text: assignee ? `Assigned to ${ticketAssigneeLabel(assignee)}.` : `Unassigned${ticket.assignee ? ` (was ${ticketAssigneeLabel(ticket.assignee)})` : ""}.`
        });
        ticket.assignee = assignee;
      }
    }
    if (input.comment !== void 0) {
      const comment = cleanTicketComment(input.comment);
      events.push({ ts: now, kind: "comment", by: actor, text: `Note: ${comment}` });
    }
    if (!events.length) throw new HttpError(400, "No ticket change was provided.");
    if (ticket.events.length + events.length > MAX_TICKET_EVENTS) {
      throw new HttpError(409, "This ticket history is full. Create a new ticket for further work.");
    }
    ticket.events.push(...events);
    ticket.updatedAt = now;
    await writeTicketStore(room.id, ticketStore);
    if (assignmentChanged && nextAssignee && nextAssignee.sessionId !== actor.sessionId) {
      await appendTicketAssignment(room, ticket, nextAssignee);
    } else {
      const summary = events.map((event) => event.text).join(" ");
      await appendTicketSignal(
        room,
        `Ticket #${ticket.num} "${ticket.title}" updated: ${summary.length > 400 ? `${summary.slice(0, 400)}\u2026` : summary}`
      );
    }
    return { room, ticket, assignmentChanged };
  });
}
async function createRoom(name) {
  const clean = name.trim();
  if (!clean || clean.length > 60) throw new HttpError(400, "Room name must be 1-60 characters.");
  return withStore(async (store) => {
    const existing = findRoom(store, clean);
    if (existing) throw new HttpError(409, `A room named "${existing.name}" already exists.`);
    const room = {
      id: newId("r"),
      name: clean,
      createdAt: Date.now(),
      createdBy: "user",
      owner: "you",
      leadSessionId: null,
      notify: "mentions",
      members: []
    };
    store.rooms.push(room);
    await appendMessage(room.id, messageFor(
      room,
      { kind: "system", handle: "rooms" },
      "Room created. Add agents from the panel.",
      [],
      true
    ));
    return room;
  });
}
async function patchRoom(roomId, patch) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    if (patch.notify !== void 0 && patch.notify !== "mentions" && patch.notify !== "all") {
      throw new HttpError(400, 'notify must be "mentions" or "all".');
    }
    if (patch.name !== void 0) {
      const name = String(patch.name).trim();
      if (!name || name.length > 60) throw new HttpError(400, "Room name must be 1-60 characters.");
      const other = store.rooms.find((entry) => entry.id !== room.id && normalize(entry.name) === normalize(name));
      if (other) throw new HttpError(409, `A room named "${other.name}" already exists.`);
      if (name !== room.name) {
        const previous = room.name;
        room.name = name;
        await appendMessage(room.id, messageFor(
          room,
          { kind: "system", handle: "rooms" },
          `Room renamed from "${previous}" to "${name}".`,
          [],
          true
        ));
      }
    }
    if (patch.notify !== void 0) {
      room.notify = patch.notify;
    }
    return room;
  });
}
async function addMember(roomId, input) {
  const sessionId = String(input.sessionId ?? "").trim();
  if (!sessionId || sessionId.length > 200) throw new HttpError(400, "sessionId is required.");
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    if (room.createdBy !== "user") {
      const lead = leadMemberOf(room);
      throw new HttpError(403, lead ? `Only the room lead (@${lead.handle}) can add agents.` : "Only the room lead can add agents.");
    }
    let member = memberOf(room, sessionId);
    if (member) {
      if (input.handle !== void 0) {
        const handle = uniqueHandle(room, input.handle, sessionId);
        if (handle !== member.handle) {
          const previous = member.handle;
          member.handle = handle;
          await appendMessage(room.id, messageFor(
            room,
            { kind: "system", handle: "rooms" },
            `@${previous} is now @${handle}.`,
            [handle]
          ));
        }
      }
      return { room, member, added: false };
    }
    member = {
      sessionId,
      handle: uniqueHandle(room, input.handle, sessionId),
      joinedAt: Date.now(),
      lastReadAt: Date.now()
    };
    const leads = await leadSnapshot();
    if (leads.ids.length && !leads.ids.includes(sessionId)) {
      throw new HttpError(403, "Only sessions marked as a lead (\u8D1F\u8D23\u4EBA) can join a room.");
    }
    room.members.push(member);
    const joined = messageFor(
      room,
      { kind: "system", handle: "rooms" },
      `@${member.handle} joined the room.`,
      [member.handle]
    );
    await appendMessage(room.id, joined);
    member.lastReadAt = Math.max(member.lastReadAt, joined.ts);
    return { room, member, added: true };
  });
}
async function removeMember(roomId, input) {
  const sessionId = String(input.sessionId ?? "").trim();
  if (!sessionId) throw new HttpError(400, "sessionId is required.");
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const member = memberOf(room, sessionId);
    if (!member) return { room, removed: false };
    const wasLead = leadSessionOf(room) === sessionId;
    room.members = room.members.filter((entry) => entry.sessionId !== sessionId);
    let nextLead = null;
    if (wasLead && room.members.length) {
      nextLead = room.members.slice().sort((a, b) => a.joinedAt - b.joinedAt)[0] ?? null;
      if (nextLead) {
        room.owner = nextLead.handle;
        room.leadSessionId = nextLead.sessionId;
        await appendMessage(room.id, messageFor(
          room,
          { kind: "system", handle: "rooms" },
          `@${nextLead.handle} is now the lead of the room.`,
          [],
          true
        ));
      }
    }
    await appendMessage(room.id, messageFor(
      room,
      { kind: "system", handle: "rooms" },
      `@${member.handle} left the room.`,
      [],
      true
    ));
    return { room, removed: true, nextLead };
  });
}
async function postAsUser(roomId, input) {
  const text = String(input.text ?? "").trim();
  if (!text) throw new HttpError(400, "Message text is empty.");
  if (text.length > MAX_TEXT) throw new HttpError(400, `Message text is longer than ${MAX_TEXT} characters.`);
  const desired = parseMentions(text, input.mentions);
  const result = await withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const known = new Set(room.members.map((member) => member.handle));
    const mentions = desired.filter((handle) => handle === "everyone" || known.has(handle));
    const message = messageFor(room, { kind: "user", handle: "you" }, text, mentions);
    await appendMessage(room.id, message);
    return {
      message,
      targets: mentions.includes("everyone") ? room.members.map((member) => member.handle) : mentions
    };
  });
  void emit("message", { roomId, message: result.message });
  void emit("rooms-changed", { at: Date.now() });
  return result;
}
var HttpError = class extends Error {
  status;
  constructor(status, message) {
    super(message);
    this.status = status;
  }
};
async function route(method, url, body) {
  const pathname = url.pathname;
  if (pathname === "/state" && method === "GET") return stateAnswer();
  if (pathname === "/rooms" && method === "POST") {
    const input = parseJson(body);
    const room = await createRoom(String(input.name ?? ""));
    const messages = await readMessages(room.id);
    void emit("rooms-changed", { at: Date.now() });
    return { room: roomView(room, messages[messages.length - 1] ?? null, messages.length) };
  }
  const docsMatch = pathname.match(/^\/rooms\/([^/]+)\/docs(?:\/([^/]+))?$/);
  if (docsMatch) {
    let roomId2;
    let docId = null;
    try {
      roomId2 = decodeURIComponent(docsMatch[1]);
      if (docsMatch[2]) docId = decodeURIComponent(docsMatch[2]);
    } catch {
      throw new HttpError(400, "The room or document id is not valid URL encoding.");
    }
    if (!docId && method === "GET") return listDocs(roomId2);
    if (!docId && method === "POST") {
      const input = parseJson(body);
      const doc = await createDoc(roomId2, input);
      void emit("rooms-changed", { at: Date.now() });
      return { doc };
    }
    if (docId && method === "GET") return readDocDetail(roomId2, docId);
    if (docId && method === "PATCH") {
      const input = parseJson(body);
      const doc = await updateDoc(roomId2, docId, input);
      void emit("rooms-changed", { at: Date.now() });
      return { doc };
    }
    if (docId && method === "DELETE") {
      const result = await deleteDoc(roomId2, docId);
      void emit("rooms-changed", { at: Date.now() });
      return result;
    }
    throw new HttpError(404, "Not found.");
  }
  const ticketsMatch = pathname.match(/^\/rooms\/([^/]+)\/tickets(?:\/([^/]+))?$/);
  if (ticketsMatch) {
    let roomId2;
    let ticketId = null;
    try {
      roomId2 = decodeURIComponent(ticketsMatch[1]);
      if (ticketsMatch[2]) ticketId = decodeURIComponent(ticketsMatch[2]);
    } catch {
      throw new HttpError(400, "The room or ticket id is not valid URL encoding.");
    }
    if (!ticketId && method === "GET") return listTickets(roomId2);
    if (!ticketId && method === "POST") {
      const input = parseJson(body);
      const result = await createTicket(roomId2, input, PANEL_AUTHOR);
      void emit("tickets-changed", { roomId: result.room.id, ticketId: result.ticket.id });
      return { ticket: ticketDetail(result.ticket) };
    }
    if (ticketId && method === "GET") return readTicket(roomId2, ticketId);
    if (ticketId && method === "PATCH") {
      const input = parseJson(body);
      const result = await updateTicket(roomId2, ticketId, input, PANEL_AUTHOR);
      void emit("tickets-changed", { roomId: result.room.id, ticketId: result.ticket.id });
      return { ticket: ticketDetail(result.ticket) };
    }
    throw new HttpError(404, "Not found.");
  }
  const match = pathname.match(/^\/rooms\/([^/]+)(?:\/(join|leave|post|messages))?$/);
  if (!match) throw new HttpError(404, "Not found.");
  let roomId;
  try {
    roomId = decodeURIComponent(match[1]);
  } catch {
    throw new HttpError(400, "The room id is not valid URL encoding.");
  }
  const action = match[2];
  if (!action && method === "PATCH") {
    const input = parseJson(body);
    const room = await patchRoom(roomId, input);
    const messages = await readMessages(room.id);
    void emit("rooms-changed", { at: Date.now() });
    return { room: roomView(room, messages[messages.length - 1] ?? null, messages.length) };
  }
  if (action === "join" && method === "POST") {
    const input = parseJson(body);
    const result = await addMember(roomId, input);
    const messages = await readMessages(result.room.id);
    void emit("rooms-changed", { at: Date.now() });
    return {
      room: roomView(result.room, messages[messages.length - 1] ?? null, messages.length),
      member: result.member,
      added: result.added
    };
  }
  if (action === "leave" && method === "POST") {
    const input = parseJson(body);
    const result = await removeMember(roomId, input);
    void emit("rooms-changed", { at: Date.now() });
    return { removed: result.removed, members: result.room.members };
  }
  if (action === "post" && method === "POST") {
    const input = parseJson(body);
    return postAsUser(roomId, input);
  }
  if (action === "messages" && method === "GET") {
    const store = await readStore();
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const messages = await readMessages(room.id);
    const after = url.searchParams.get("after") ?? "";
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 100));
    let selected = messages;
    if (after) {
      const index = messages.findIndex((message) => message.id === after);
      selected = index >= 0 ? messages.slice(index + 1) : messages;
    }
    const sliced = selected.slice(-limit);
    return {
      messages: sliced,
      lastId: sliced[sliced.length - 1]?.id ?? after,
      truncated: selected.length > sliced.length
    };
  }
  throw new HttpError(404, "Not found.");
}
var server = http.createServer((req, res) => {
  if (!authorized(req.headers.authorization)) {
    json(res, 401, { error: "unauthorized" });
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/health") {
    json(res, 200, { ok: true, version: VERSION });
    return;
  }
  readBody(req).then((body) => route(req.method ?? "GET", url, body)).then((answer) => json(res, 200, answer)).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) console.warn("Agent Rooms: request failed:", error);
    json(res, status, { error: message });
  });
});
async function emit(topic, data) {
  try {
    await host.emit(topic, data);
  } catch (error) {
    const code = error?.code;
    if (code !== "HOST_UNAVAILABLE") {
      console.warn(`Agent Rooms: could not emit "${topic}":`, error);
    }
  }
}
async function main() {
  await ensureDirs();
  await loadWakeState();
  await restorePendingWakes();
  await seedExistingCursors();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  console.log(`Agent Rooms service on 127.0.0.1:${port} (store: ${DATA_DIR})`);
  void scan();
  setInterval(() => {
    void scan();
  }, POLL_MS);
}
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    void flushWakeState().finally(() => process.exit(0));
  });
}
void main().catch((error) => {
  console.error("Agent Rooms service failed to start:", error);
  process.exit(1);
});
