// service/main.ts
import http2 from "node:http";
import { spawn } from "node:child_process";
import { promises as fs8, readFileSync } from "node:fs";
import os2 from "node:os";
import path9 from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes as randomBytes6, timingSafeEqual } from "node:crypto";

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
  const call2 = async (method, input) => {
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
      start: (input) => call2("sessions.start", input),
      send: (sessionId, prompt) => call2("sessions.send", { sessionId, prompt }),
      retry: (sessionId) => call2("sessions.retry", { sessionId }),
      status: (sessionId) => call2("sessions.status", { sessionId }),
      lastReply: (sessionId) => call2("sessions.lastReply", { sessionId }),
      stop: (sessionId) => call2("sessions.stop", { sessionId }),
      answerPermission: (sessionId, requestId, answer) => call2("sessions.answerPermission", { sessionId, requestId, ...answer }),
      answerForm: (sessionId, formId, values, message) => call2("sessions.answerForm", { sessionId, formId, values, ...message === void 0 ? {} : { message } })
    },
    setInstructions: (directory, text) => call2("instructions.set", { directory, text }),
    emit: (topic, data) => call2("panels.emit", { topic, data }),
    readSettings: () => call2("settings.read", {}).then(({ settings }) => settings),
    needsConfiguration: (message) => call2("status.set", { needsConfiguration: message }),
    setMark: (target, mark) => call2("marks.set", { target, mark }),
    providerAccounts: {
      list: () => call2("providerAccounts.list", {}).then(({ providers }) => providers),
      activate: (input) => call2("providerAccounts.activate", input)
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

// shared/message-file-lock.js
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
var GRACE_MS = 1e3;
var TIMEOUT_MS = 6e3;
var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
};
async function reclaim(dir) {
  let names;
  let stat;
  try {
    stat = await fs.stat(dir);
    names = await fs.readdir(dir);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (names.length === 0) {
    if (Date.now() - stat.mtimeMs < GRACE_MS) return;
    await fs.rmdir(dir).catch((error) => {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error?.code)) throw error;
    });
    return;
  }
  for (const name of names) {
    if (!/^owner\.\d+\.[a-f0-9]+\.json$/.test(name) && name !== "owner.json") return;
    let owner;
    try {
      owner = JSON.parse(await fs.readFile(path.join(dir, name), "utf8"));
    } catch {
      return;
    }
    if (!owner || typeof owner !== "object" || Array.isArray(owner)) return;
    if (alive(owner.pid)) return;
    if (name !== "owner.json" && name !== `owner.${owner.pid}.${owner.token}.json`) return;
    await fs.unlink(path.join(dir, name)).catch((error) => {
      if (error?.code !== "ENOENT") throw error;
    });
  }
  const current = await fs.stat(dir).catch(() => null);
  if (!current || current.ino !== stat.ino) return;
  await fs.rmdir(dir).catch((error) => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error?.code)) throw error;
  });
}
async function withMessageFileLock(file, action) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const dir = `${file}.lock`;
  const legacyRecovery = `${dir}.recovery`;
  const started = Date.now();
  for (; ; ) {
    if (Date.now() - started >= TIMEOUT_MS) {
      throw new Error(`message log ${path.basename(file)} is locked; try again`);
    }
    await reclaim(legacyRecovery);
    try {
      await fs.stat(legacyRecovery);
      await sleep(25 + Math.floor(Math.random() * 40));
      continue;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const token2 = randomBytes(16).toString("hex");
    const ownerName = `owner.${process.pid}.${token2}.json`;
    const staging = `${dir}.${process.pid}.${token2}.claim`;
    await fs.mkdir(staging);
    let acquired = false;
    try {
      await fs.writeFile(path.join(staging, ownerName), JSON.stringify({ pid: process.pid, token: token2 }), { flag: "wx" });
      try {
        await fs.rename(staging, dir);
        acquired = true;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error?.code)) throw error;
        await reclaim(dir);
      }
      if (acquired) {
        try {
          return await action();
        } finally {
          await fs.unlink(path.join(dir, ownerName));
          await fs.rmdir(dir).catch((error) => {
            if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error?.code)) throw error;
          });
        }
      }
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
    await sleep(25 + Math.floor(Math.random() * 40));
  }
}

// shared/atomic-write.js
import { promises as fs2 } from "node:fs";
import path2 from "node:path";
import { randomBytes as randomBytes2 } from "node:crypto";
var ATOMIC_RENAME_MAX_ATTEMPTS = 5;
var ATOMIC_RENAME_RETRY_WINDOW_MS = 1e3;
var ATOMIC_RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200];
var ATOMIC_RENAME_RETRYABLE_CODES = /* @__PURE__ */ new Set(["EPERM", "EACCES", "EBUSY"]);
var ORPHAN_TEMP_STALE_MS = 10 * 6e4;
var ORPHAN_TEMP_NAME_RE = /^(?:rooms\.json|plugin-status\.json)\.([1-9][0-9]*)\.([0-9a-f]{8})\.tmp$/;
var defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function defaultIsProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}
function createWriteTempPath(target) {
  return `${target}.${process.pid}.${randomBytes2(4).toString("hex")}.tmp`;
}
async function renameWithRetry(from, to, options = {}) {
  const rename = options.rename ?? fs2.rename;
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? ATOMIC_RENAME_MAX_ATTEMPTS));
  const windowMs = Math.max(0, options.retryWindowMs ?? ATOMIC_RENAME_RETRY_WINDOW_MS);
  const delays = Array.isArray(options.retryDelaysMs) && options.retryDelaysMs.length ? options.retryDelaysMs : ATOMIC_RENAME_RETRY_DELAYS_MS;
  const sleep4 = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const startedAt = now();
  let attempts = 0;
  let lastError2;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attempts = attempt;
    try {
      await rename(from, to);
      return { attempts };
    } catch (error2) {
      lastError2 = error2;
      if (!ATOMIC_RENAME_RETRYABLE_CODES.has(error2?.code)) throw error2;
      if (attempt >= maxAttempts) break;
      const elapsed = now() - startedAt;
      if (elapsed >= windowMs) break;
      const requested = Number(delays[Math.min(attempt - 1, delays.length - 1)]);
      const delay = Number.isFinite(requested) && requested > 0 ? requested : 0;
      const wait = Math.min(delay, windowMs - elapsed);
      if (wait > 0) await sleep4(wait);
    }
  }
  const code = lastError2?.code ?? "UNKNOWN";
  const detail = lastError2?.message ?? String(lastError2);
  const error = new Error(
    `Could not atomically replace ${path2.basename(to)} after ${attempts} attempt${attempts === 1 ? "" : "s"} (${code}): ${detail}`,
    { cause: lastError2 }
  );
  error.code = lastError2?.code;
  error.attempts = attempts;
  throw error;
}
var targetWriteQueues = /* @__PURE__ */ new Map();
function enqueueTargetWrite(target, task) {
  const key = path2.resolve(target);
  const previous = targetWriteQueues.get(key) ?? Promise.resolve();
  const run = previous.then(task);
  const tail = run.then(() => void 0, () => void 0);
  targetWriteQueues.set(key, tail);
  return run.finally(() => {
    if (targetWriteQueues.get(key) === tail) targetWriteQueues.delete(key);
  });
}
function atomicWriteFile(target, content, options = {}) {
  return enqueueTargetWrite(target, async () => {
    const encoding = options.encoding ?? "utf8";
    const writeFile = options.writeFile ?? fs2.writeFile;
    const rm = options.rm ?? fs2.rm;
    const tmp = createWriteTempPath(target);
    try {
      await writeFile(tmp, content, { encoding });
      await renameWithRetry(tmp, target, options);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => void 0);
      throw error;
    }
  });
}
async function sweepOrphanedWriteTemps(directory, options = {}) {
  const staleMs = Number.isFinite(options.staleMs) && options.staleMs >= 0 ? options.staleMs : ORPHAN_TEMP_STALE_MS;
  const now = options.now ?? Date.now();
  const selfPid = options.selfPid ?? process.pid;
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const result = {
    scanned: 0,
    removed: [],
    keptRecent: 0,
    keptLive: 0,
    skipped: 0,
    failed: []
  };
  let entries;
  try {
    entries = await fs2.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return result;
    throw error;
  }
  for (const entry of entries) {
    const name = typeof entry === "string" ? entry : entry.name;
    const match = ORPHAN_TEMP_NAME_RE.exec(name);
    if (!match) continue;
    result.scanned += 1;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      result.skipped += 1;
      continue;
    }
    const file = path2.join(directory, name);
    let stat;
    try {
      stat = await fs2.lstat(file);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      result.failed.push({ name, code: error?.code ?? "UNKNOWN" });
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      result.skipped += 1;
      continue;
    }
    if (now - stat.mtimeMs < staleMs) {
      result.keptRecent += 1;
      continue;
    }
    if (pid === selfPid || isProcessAlive(pid)) {
      result.keptLive += 1;
      continue;
    }
    if (isProcessAlive(pid)) {
      result.keptLive += 1;
      continue;
    }
    try {
      await fs2.unlink(file);
      result.removed.push(name);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      result.failed.push({ name, code: error?.code ?? "UNKNOWN" });
    }
  }
  return result;
}

// shared/system-status.ts
var PLUGIN_STATUS_RELATIVE_PATH = "runtime/plugin-status.json";
var PLUGIN_STATUS_SCHEMA = 1;
var PLUGIN_STATUS_TTL_MS = 24 * 60 * 60 * 1e3;
var PLUGIN_STATUS_FUTURE_SKEW_MS = 5 * 60 * 1e3;
var AR_VERSION_UNKNOWN = "AR_VERSION_UNKNOWN";
var AR_VERSION_AHEAD = "AR_VERSION_AHEAD";
var AR_PLUGIN_STALE = "AR_PLUGIN_STALE";
var AR_SERVICE_STALE = "AR_SERVICE_STALE";
var AR_PLUGIN_LOAD_FAILED = "AR_PLUGIN_LOAD_FAILED";
var SEMVER_RE = /^\d+\.\d+\.\d+$/;
function normalizeSemver(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return SEMVER_RE.test(trimmed) ? trimmed : null;
}
function compareSemver(left, right) {
  const a = left.split(".").map((part) => Number(part));
  const b = right.split(".").map((part) => Number(part));
  for (let index = 0; index < 3; index += 1) {
    const x = a[index] ?? 0;
    const y = b[index] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
function classifyRuntimeVersion(runtimeValue, installedValue, staleCode) {
  const runtimeVersion = normalizeSemver(runtimeValue);
  const installedVersion = normalizeSemver(installedValue);
  if (!runtimeVersion || !installedVersion) {
    return { runtimeVersion, installedVersion, status: "unknown", diagnostic: AR_VERSION_UNKNOWN };
  }
  const order = compareSemver(runtimeVersion, installedVersion);
  if (order === 0) return { runtimeVersion, installedVersion, status: "ok", diagnostic: null };
  if (order < 0) return { runtimeVersion, installedVersion, status: "stale", diagnostic: staleCode };
  return { runtimeVersion, installedVersion, status: "ahead", diagnostic: AR_VERSION_AHEAD };
}
function isFreshWindow(updatedAt, now) {
  const age = now - updatedAt;
  return age <= PLUGIN_STATUS_TTL_MS && age >= -PLUGIN_STATUS_FUTURE_SKEW_MS;
}
var EMPTY_SERVICE_STATUS = {
  fresh: false,
  runtimeVersion: null,
  updatedAt: null,
  startedAt: null
};
function parseServiceStatus(record, now) {
  const raw = record.service;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...EMPTY_SERVICE_STATUS };
  const service = raw;
  const updatedAtRaw = service.updatedAt;
  if (typeof updatedAtRaw !== "number" || !Number.isFinite(updatedAtRaw) || updatedAtRaw <= 0) {
    return { ...EMPTY_SERVICE_STATUS };
  }
  const startedAtRaw = service.startedAt;
  const startedAt = typeof startedAtRaw === "number" && Number.isFinite(startedAtRaw) && startedAtRaw > 0 ? startedAtRaw : null;
  return {
    fresh: isFreshWindow(updatedAtRaw, now),
    runtimeVersion: normalizeSemver(service.runtimeVersion),
    updatedAt: updatedAtRaw,
    startedAt
  };
}
function parsePluginStatus(value, now) {
  const empty = {
    schemaOk: false,
    fresh: false,
    runtimeVersion: null,
    updatedAt: null,
    startedAt: null,
    tools: "unknown",
    service: { ...EMPTY_SERVICE_STATUS }
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) return empty;
  const record = value;
  if (record.schema !== PLUGIN_STATUS_SCHEMA) return empty;
  const service = parseServiceStatus(record, now);
  const updatedAtRaw = record.updatedAt;
  if (typeof updatedAtRaw !== "number" || !Number.isFinite(updatedAtRaw) || updatedAtRaw <= 0) {
    return { ...empty, schemaOk: true, service };
  }
  const fresh = isFreshWindow(updatedAtRaw, now);
  const startedAtRaw = record.startedAt;
  const startedAt = typeof startedAtRaw === "number" && Number.isFinite(startedAtRaw) && startedAtRaw > 0 ? startedAtRaw : null;
  const tools = record.tools === "ready" || record.tools === "unavailable" ? record.tools : "unknown";
  return {
    schemaOk: true,
    fresh,
    runtimeVersion: normalizeSemver(record.runtimeVersion),
    updatedAt: updatedAtRaw,
    startedAt,
    tools,
    service
  };
}
function buildSystemStatus(input) {
  const installedVersion = normalizeSemver(input.installedVersionRaw);
  const diagnostics = [];
  const note = (code) => {
    if (code && !diagnostics.includes(code)) diagnostics.push(code);
  };
  const serviceClass = classifyRuntimeVersion(input.serviceVersionRaw, installedVersion, AR_SERVICE_STALE);
  note(serviceClass.diagnostic);
  const service = {
    version: serviceClass.runtimeVersion,
    status: serviceClass.status,
    diagnostic: serviceClass.diagnostic
  };
  const parsed = parsePluginStatus(input.pluginStatusRaw, input.now);
  let pluginStatus = "unknown";
  let pluginRuntime = null;
  let pluginDiagnostic = AR_VERSION_UNKNOWN;
  let pluginTools = "unknown";
  if (parsed.fresh) {
    const pluginClass = classifyRuntimeVersion(parsed.runtimeVersion, installedVersion, AR_PLUGIN_STALE);
    pluginStatus = pluginClass.status;
    pluginRuntime = pluginClass.runtimeVersion;
    pluginDiagnostic = pluginClass.diagnostic;
    pluginTools = parsed.tools;
    note(pluginClass.diagnostic);
  } else {
    note(AR_VERSION_UNKNOWN);
  }
  const plugin = {
    runtimeVersion: pluginRuntime,
    status: pluginStatus,
    fresh: parsed.fresh,
    updatedAt: parsed.fresh ? parsed.updatedAt : null,
    tools: pluginTools,
    diagnostic: pluginDiagnostic
  };
  const loadCheck2 = input.loadCheck.status === "failed" ? { status: "failed", code: AR_PLUGIN_LOAD_FAILED } : input.loadCheck.status === "ok" ? { status: "ok", code: null } : { status: "pending", code: null };
  let notice = null;
  const base = {
    installedVersion,
    pluginRuntimeVersion: plugin.runtimeVersion,
    serviceRuntimeVersion: service.version
  };
  if (loadCheck2.status === "failed") {
    notice = {
      code: "AR_PLUGIN_LOAD_FAILED",
      tone: "error",
      state: "plugin-load-failed",
      runtimeVersion: plugin.runtimeVersion,
      ...base
    };
  } else if (pluginTools === "unavailable" && plugin.status !== "unknown") {
    notice = {
      code: "AR_TOOL_UNAVAILABLE",
      tone: "error",
      state: "tools-unavailable",
      runtimeVersion: plugin.runtimeVersion,
      ...base
    };
  } else if (plugin.status === "stale" && service.status === "stale") {
    notice = {
      code: AR_PLUGIN_STALE,
      tone: "warning",
      state: "both-stale",
      runtimeVersion: plugin.runtimeVersion,
      ...base
    };
  } else if (plugin.status === "stale") {
    notice = {
      code: AR_PLUGIN_STALE,
      tone: "warning",
      state: "plugin-stale",
      runtimeVersion: plugin.runtimeVersion,
      ...base
    };
  } else if (service.status === "stale") {
    notice = {
      code: AR_SERVICE_STALE,
      tone: "warning",
      state: "service-stale",
      runtimeVersion: service.version,
      ...base
    };
  }
  return { installedVersion, service, plugin, loadCheck: loadCheck2, notice, diagnostics };
}

// shared/session-id-text.js
var containsSessionIdText = (value) => /(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/.test(value);
var redactSessionIdText = (value) => value.replace(/(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/g, "$1[SESSION_ID]");
function findSessionIdText(value) {
  if (typeof value === "string") return containsSessionIdText(value);
  if (Array.isArray(value)) return value.some(findSessionIdText);
  if (value && typeof value === "object") {
    return Object.entries(value).some(([key, child]) => key !== "sessionId" && findSessionIdText(child));
  }
  return false;
}
function assertNoSessionIdText(value, field = "Text") {
  if (findSessionIdText(value)) {
    throw new Error(`${field} must not contain a session ID.`);
  }
}
var SEMANTIC_FIELDS = /* @__PURE__ */ new Set([
  "id",
  "roomId",
  "docId",
  "ticketId",
  "approvalId",
  "eventId",
  "remoteCommandId",
  "commandId",
  "decisionId",
  "questionId",
  "lastId"
]);
function redactIdentifier(value) {
  return value.replace(/(^|[^A-Za-z0-9_])ses_([A-Za-z0-9]+)(?![A-Za-z0-9_])/g, "$1private_$2");
}
function externalSessionPayload(value, field = "", path10 = "") {
  if (typeof value === "string") return SEMANTIC_FIELDS.has(field) ? redactIdentifier(value) : redactSessionIdText(value);
  if (Array.isArray(value)) return value.map((entry) => externalSessionPayload(entry, field, `${path10}[]`));
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (containsSessionIdText(key)) continue;
    if (/sessionid/i.test(key)) {
      if (key === "sessionId" && child === null && /(?:^|\.)(?:approval|approvals\[\])\.assignee$/.test(path10)) result[key] = null;
      continue;
    }
    result[key] = externalSessionPayload(child, key, path10 ? `${path10}.${key}` : key);
  }
  return result;
}

// shared/hub-capability.js
var HUB_CAPABILITY_INQUIRY_GROUP = "inquiry-group";
var HubCapabilityError = class extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = "HubCapabilityError";
    this.status = status;
    this.code = code;
  }
};
function hubHealthSupportsInquiryGroup(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const capabilities = value.capabilities;
  return Array.isArray(capabilities) && capabilities.includes(HUB_CAPABILITY_INQUIRY_GROUP);
}
function inspectHubConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HubCapabilityError(409, "Cannot verify Hub support for inquiry-group: hub.json is invalid.", "hub_unconfigured");
  }
  const value = String(raw.url ?? "").trim().replace(/\/+$/, "");
  if (!value) {
    throw new HubCapabilityError(409, "Cannot verify Hub support for inquiry-group: hub.json has no Hub URL.", "hub_unconfigured");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new HubCapabilityError(409, "Cannot verify Hub support for inquiry-group: the Hub URL in hub.json is invalid.", "hub_unconfigured");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "" && url.pathname !== "/") {
    throw new HubCapabilityError(409, "Cannot verify Hub support for inquiry-group: the Hub URL in hub.json must be an origin without credentials, query or path.", "hub_unconfigured");
  }
  if (url.protocol === "http:" && raw.allowPrivateHttp !== true && raw.allowVpnHttp !== true) {
    throw new HubCapabilityError(409, "Cannot verify Hub support for inquiry-group: HTTP is only allowed for a private local-development Hub in hub.json.", "hub_unconfigured");
  }
  return { origin: url.origin };
}
function inspectHubHealth(status, text, origin) {
  if (status < 200 || status >= 300) {
    throw new HubCapabilityError(
      502,
      `Cannot verify Hub support for inquiry-group: the Hub at ${origin} answered /health with HTTP ${status}.`,
      "hub_unavailable"
    );
  }
  let health;
  try {
    health = text ? JSON.parse(text) : null;
  } catch {
    health = null;
  }
  if (!health || typeof health !== "object" || Array.isArray(health)) {
    throw new HubCapabilityError(
      502,
      `Cannot verify Hub support for inquiry-group: the Hub at ${origin} returned an invalid /health response.`,
      "hub_unavailable"
    );
  }
  const version = typeof health.version === "string" ? health.version : void 0;
  if (!hubHealthSupportsInquiryGroup(health)) {
    throw new HubCapabilityError(
      409,
      `The connected Hub${version ? ` (${version})` : ""} does not support inquiry-group (missing capability "${HUB_CAPABILITY_INQUIRY_GROUP}"). Upgrade the Hub before creating a group in a shared room; no request was created.`,
      "hub_unsupported"
    );
  }
  const capabilities = Array.isArray(health.capabilities) ? health.capabilities.filter((entry) => typeof entry === "string") : [];
  return { ...version ? { version } : {}, capabilities };
}

// shared/approval-protocol.ts
var APPROVAL_ID_RE = /^a_[a-f0-9]{12}$/;
var MAX_APPROVAL_TITLE = 200;
var MAX_APPROVAL_BODY = 4e3;
var MAX_APPROVAL_MESSAGE = 2e3;
var MAX_APPROVAL_OPTIONS = 6;
var MAX_APPROVAL_OPTION_VALUE = 80;
var MAX_APPROVAL_OPTION_LABEL = 120;
var MAX_APPROVAL_EVENTS = 200;
var INQUIRY_GROUP_KIND = "inquiry-group";
var MAX_INQUIRY_QUESTIONS = 12;
var MAX_INQUIRY_QUESTION_ID = 64;
var INQUIRY_QUESTION_ID_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
var MAX_INQUIRY_QUESTION_PROMPT = 400;
var MAX_INQUIRY_QUESTION_OPTIONS = MAX_APPROVAL_OPTIONS;
var MAX_INQUIRY_ANSWER_TEXT = 500;
var INQUIRY_QUESTION_KINDS = ["choice", "text", "boolean"];
var INQUIRY_ANSWER_STATES = ["value", "na", "skipped"];
var isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
var isBoundedString = (value, min, max) => typeof value === "string" && value.length >= min && value.length <= max;
var hasOnlyKeys = (value, allowed) => Object.keys(value).every((key) => allowed.includes(key));
function isInquiryAnswerShape(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const answer = value;
  if (!hasOnlyKeys(answer, ["questionId", "state", "value"])) return false;
  if (typeof answer.questionId !== "string" || !INQUIRY_QUESTION_ID_RE.test(answer.questionId)) return false;
  if (!INQUIRY_ANSWER_STATES.includes(answer.state)) return false;
  if (answer.value !== void 0) {
    if (answer.state !== "value") return false;
    if (typeof answer.value !== "string" && typeof answer.value !== "boolean") return false;
  }
  return true;
}
function collectInquiryAnswerErrors(questions, answers) {
  const errors = [];
  if (!Array.isArray(answers)) {
    return [{ questionId: "", code: "invalid_type", message: "answers must be an array." }];
  }
  const byId = new Map(questions.map((question) => [question.id, question]));
  const seen = /* @__PURE__ */ new Set();
  const answered = /* @__PURE__ */ new Set();
  for (const entry of answers) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push({ questionId: "", code: "invalid_type", message: "Each answer must be an object." });
      continue;
    }
    const raw = entry;
    const questionId = typeof raw.questionId === "string" ? raw.questionId : "";
    if (!hasOnlyKeys(raw, ["questionId", "state", "value"])) {
      errors.push({ questionId, code: "unexpected_field", message: `Question ${questionId || "(missing id)"} has an unexpected field.` });
      continue;
    }
    const question = byId.get(questionId);
    if (!question) {
      errors.push({ questionId, code: "unknown_question", message: `Unknown question id "${questionId}".` });
      continue;
    }
    if (seen.has(questionId)) {
      errors.push({ questionId, code: "duplicate_answer", message: `Question "${questionId}" was answered more than once.` });
      continue;
    }
    seen.add(questionId);
    const state = raw.state;
    if (!INQUIRY_ANSWER_STATES.includes(state)) {
      errors.push({ questionId, code: "invalid_state", message: `Question "${questionId}" needs state value, na or skipped.` });
      continue;
    }
    if (state === "na") {
      if (raw.value !== void 0) {
        errors.push({ questionId, code: "unexpected_field", message: `Question "${questionId}" must not carry a value when not applicable.` });
        continue;
      }
      if (!question.allowNA) {
        errors.push({ questionId, code: "na_not_allowed", message: `Question "${questionId}" does not allow N/A.` });
        continue;
      }
      answered.add(questionId);
      continue;
    }
    if (state === "skipped") {
      if (raw.value !== void 0) {
        errors.push({ questionId, code: "unexpected_field", message: `Question "${questionId}" must not carry a value when skipped.` });
        continue;
      }
      if (question.required) {
        errors.push({ questionId, code: "required_cannot_be_skipped", message: `Question "${questionId}" is required and cannot be skipped.` });
        continue;
      }
      answered.add(questionId);
      continue;
    }
    if (raw.value === void 0) {
      errors.push({ questionId, code: "missing_value", message: `Question "${questionId}" needs a value.` });
      continue;
    }
    if (question.kind === "boolean") {
      if (typeof raw.value !== "boolean") {
        errors.push({ questionId, code: "invalid_value", message: `Question "${questionId}" expects true or false.` });
        continue;
      }
    } else if (question.kind === "choice") {
      if (typeof raw.value !== "string" || !question.options.some((option) => option.value === raw.value)) {
        errors.push({ questionId, code: "invalid_option", message: `Question "${questionId}" expects one of its listed options.` });
        continue;
      }
    } else {
      if (typeof raw.value !== "string" || !raw.value.trim()) {
        errors.push({ questionId, code: "invalid_value", message: `Question "${questionId}" expects a text answer.` });
        continue;
      }
      if (raw.value.length > MAX_INQUIRY_ANSWER_TEXT) {
        errors.push({ questionId, code: "too_long", message: `Question "${questionId}" is limited to ${MAX_INQUIRY_ANSWER_TEXT} characters.` });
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
      code: "missing_answer",
      message: `Question "${question.id}" is required and needs an answer.`
    });
  }
  return errors;
}
function isValidInquiryAnswers(questions, answers) {
  return Array.isArray(answers) && answers.length <= questions.length && answers.every(isInquiryAnswerShape) && collectInquiryAnswerErrors(questions, answers).length === 0;
}
function normalizeInquiryAnswers(questions, value) {
  if (!isValidInquiryAnswers(questions, value)) return null;
  const byId = new Map(value.map((answer) => [answer.questionId, answer]));
  return questions.map((question) => {
    const answer = byId.get(question.id);
    if (!answer) return { questionId: question.id, state: "skipped" };
    if (answer.state !== "value") return { questionId: question.id, state: answer.state };
    if (typeof answer.value === "string") {
      return { questionId: question.id, state: "value", value: answer.value.trim() };
    }
    return { questionId: question.id, state: "value", value: Boolean(answer.value) };
  });
}
function isApprovalDecidePayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const payload = value;
  if (typeof payload.approvalId !== "string" || !APPROVAL_ID_RE.test(payload.approvalId)) return false;
  const hasAnswers = payload.answers !== void 0;
  if (!isBoundedString(payload.value, hasAnswers ? 0 : 1, MAX_APPROVAL_MESSAGE)) return false;
  if (hasAnswers) {
    if (!Array.isArray(payload.answers) || payload.answers.length > MAX_INQUIRY_QUESTIONS) return false;
    if (!payload.answers.every(isInquiryAnswerShape)) return false;
  }
  if (payload.message !== void 0 && !isBoundedString(payload.message, 0, MAX_APPROVAL_MESSAGE)) return false;
  if (!isBoundedString(payload.decisionId, 1, 120)) return false;
  if (payload.expectedVersion !== void 0 && (!isFiniteNumber(payload.expectedVersion) || !Number.isInteger(payload.expectedVersion) || payload.expectedVersion < 1)) return false;
  if (payload.sourceIp !== void 0 && !isBoundedString(payload.sourceIp, 1, 120)) return false;
  return true;
}

// service/remote.ts
import { promises as fs3 } from "node:fs";
import path4 from "node:path";
import { randomBytes as randomBytes3 } from "node:crypto";

// shared/vpn.ts
import { isIP } from "node:net";
function addressBytes(value) {
  let ip = value.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(ip) === 4) {
    const parts = ip.split(".").map(Number);
    return { family: 4, bytes: Uint8Array.from(parts) };
  }
  if (isIP(ip) !== 6) return null;
  if (ip.includes(".")) {
    const colon = ip.lastIndexOf(":");
    if (colon < 0 || isIP(ip.slice(colon + 1)) !== 4) return null;
    const octets = ip.slice(colon + 1).split(".").map(Number);
    ip = `${ip.slice(0, colon)}:${(octets[0] << 8 | octets[1]).toString(16)}:${(octets[2] << 8 | octets[3]).toString(16)}`;
  }
  const [left, right, ...extra] = ip.split("::");
  if (extra.length) return null;
  const parseHalf = (half) => half ? half.split(":").map((part) => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) throw new Error("Invalid IPv6 address.");
    return Number.parseInt(part, 16);
  }) : [];
  try {
    const leftWords = parseHalf(left ?? "");
    const rightWords = parseHalf(right ?? "");
    const words = ip.includes("::") ? [...leftWords, ...Array(8 - leftWords.length - rightWords.length).fill(0), ...rightWords] : [...leftWords];
    if (words.length !== 8) return null;
    const bytes = new Uint8Array(16);
    words.forEach((word, index) => {
      bytes[index * 2] = word >> 8;
      bytes[index * 2 + 1] = word & 255;
    });
    if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 255 && bytes[11] === 255) {
      return { family: 4, bytes: bytes.slice(12) };
    }
    return { family: 6, bytes };
  } catch {
    return null;
  }
}
function isPrivateAddress(address) {
  const parsed = addressBytes(address);
  if (!parsed) return false;
  if (parsed.family === 4) {
    const [a, b] = parsed.bytes;
    return a === 127 || a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127;
  }
  const first = parsed.bytes[0];
  const loopback = parsed.bytes.slice(0, 15).every((byte) => byte === 0) && parsed.bytes[15] === 1;
  return loopback || first === 252 || first === 253;
}
function isLoopbackAddress(address) {
  const parsed = addressBytes(address);
  if (!parsed) return address.trim().toLowerCase() === "localhost";
  if (parsed.family === 4) return parsed.bytes[0] === 127;
  return parsed.bytes.slice(0, 15).every((byte) => byte === 0) && parsed.bytes[15] === 1;
}
function hubUrl(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.protocol === "http:" && !isLoopbackAddress(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("A public Hub URL must use HTTPS; the URL must be an origin without credentials, query, or path.");
  }
  return url;
}

// service/hub-proxy.ts
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
var PROXY_PROTOCOLS = /* @__PURE__ */ new Set(["http:", "socks5:", "socks5h:"]);
function parseHubProxy(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return void 0;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("proxy must be a URL such as http://127.0.0.1:10809.");
  }
  if (!PROXY_PROTOCOLS.has(url.protocol)) {
    throw new Error("proxy must use http://, socks5:// or socks5h://.");
  }
  if (url.pathname !== "" && url.pathname !== "/") {
    throw new Error("proxy must not include a path.");
  }
  if (url.search || url.hash) {
    throw new Error("proxy must not include a query or fragment.");
  }
  const protocol = url.protocol === "http:" ? "http:" : "socks5:";
  const port2 = Number(url.port || (protocol === "http:" ? 80 : 1080));
  if (!Number.isInteger(port2) || port2 < 1 || port2 > 65535) {
    throw new Error("proxy port is invalid.");
  }
  const host2 = url.hostname.replace(/^\[|\]$/g, "");
  if (!host2) throw new Error("proxy needs a host.");
  if (url.username || /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url.href)) {
    throw new Error("proxy credentials are not supported; use a local proxy without authentication.");
  }
  return {
    protocol,
    host: host2,
    port: port2,
    label: `${protocol}//${host2}:${port2}`
  };
}
var ByteReader = class {
  buffer = Buffer.alloc(0);
  socket;
  waiters = [];
  error = null;
  ended = false;
  constructor(socket) {
    this.socket = socket;
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("end", this.onEnd);
    socket.on("close", this.onClose);
  }
  onData = (chunk) => {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.flush();
  };
  onError = (error) => {
    this.error = error;
    this.rejectWaiters(error);
  };
  onEnd = () => {
    this.ended = true;
    this.rejectWaiters(new Error("Proxy closed the connection."));
  };
  onClose = () => {
    this.ended = true;
    this.rejectWaiters(new Error("Proxy connection closed."));
  };
  read(length) {
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      this.waiters.push({ length, resolve, reject });
      this.flush();
    });
  }
  flush() {
    while (this.waiters.length) {
      const waiter = this.waiters[0];
      if (this.buffer.length < waiter.length) return;
      this.waiters.shift();
      const value = this.buffer.subarray(0, waiter.length);
      this.buffer = this.buffer.subarray(waiter.length);
      waiter.resolve(value);
    }
  }
  rejectWaiters(error) {
    while (this.waiters.length) this.waiters.shift().reject(error);
  }
  detach() {
    if (this.error) throw this.error;
    this.socket.off("data", this.onData);
    this.socket.off("error", this.onError);
    this.socket.off("end", this.onEnd);
    this.socket.off("close", this.onClose);
    if (this.buffer.length) this.socket.unshift(this.buffer);
    this.buffer = Buffer.alloc(0);
  }
};
async function readHttpHead(reader, max = 8192) {
  let text = "";
  while (text.length <= max) {
    text += (await reader.read(1)).toString("latin1");
    if (text.endsWith("\r\n\r\n")) return text;
  }
  throw new Error("Proxy response is too large.");
}
function authorityFor(host2, port2) {
  return `${host2.includes(":") ? `[${host2}]` : host2}:${port2}`;
}
async function httpHandshake(socket, reader, host2, port2) {
  const authority = authorityFor(host2, port2);
  const lines = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    "Proxy-Connection: Keep-Alive"
  ];
  socket.write(`${lines.join("\r\n")}\r
\r
`);
  const head = await readHttpHead(reader);
  const status = head.split("\r\n", 1)[0] ?? "";
  const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(status);
  if (!match || Number(match[1]) !== 200) {
    throw new Error(`Proxy refused the tunnel (${status || "no status"}).`);
  }
}
async function socksHandshake(socket, reader, host2, port2) {
  socket.write(Buffer.from([5, 1, 0]));
  const greeting = await reader.read(2);
  if (greeting[0] !== 5 || greeting[1] !== 0) {
    throw new Error("SOCKS5 proxy requires authentication or is not SOCKS5.");
  }
  const hostBytes = Buffer.from(host2);
  if (!hostBytes.length || hostBytes.length > 255) throw new Error("SOCKS5 target name is invalid.");
  socket.write(Buffer.concat([
    Buffer.from([5, 1, 0, 3, hostBytes.length]),
    hostBytes,
    Buffer.from([port2 >> 8, port2 & 255])
  ]));
  const reply = await reader.read(4);
  if (reply[0] !== 5 || reply[1] !== 0) {
    throw new Error(`SOCKS5 proxy refused the connection (code ${reply[1]}).`);
  }
  const addressType = reply[3];
  if (addressType === 1) await reader.read(4);
  else if (addressType === 4) await reader.read(16);
  else if (addressType === 3) {
    const length = (await reader.read(1))[0];
    await reader.read(length);
  } else {
    throw new Error("SOCKS5 proxy returned an unsupported address type.");
  }
  await reader.read(2);
}
async function connectTunnel(proxy, host2, port2, timeoutMs, signal) {
  if (signal?.aborted) throw new Error("The request was aborted.");
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  const reader = new ByteReader(socket);
  const timer = setTimeout(() => socket.destroy(new Error("Proxy connection timed out.")), timeoutMs);
  const onAbort = () => socket.destroy(new Error("The request was aborted."));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    if (proxy.protocol === "http:") await httpHandshake(socket, reader, host2, port2);
    else await socksHandshake(socket, reader, host2, port2);
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    reader.detach();
    return socket;
  } catch (error) {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    socket.destroy();
    throw error;
  }
}
function createTunnelAgent(proxy, secure, timeoutMs, tlsOptions, signal) {
  const connect = (host2, port2, servername) => connectTunnel(proxy, host2, port2, timeoutMs, signal).then((socket) => {
    if (!secure) return socket;
    return new Promise((resolve, reject) => {
      const identity = servername || host2;
      const secureSocket = tls.connect({
        ...tlsOptions,
        socket,
        host: identity,
        servername: net.isIP(identity) ? void 0 : identity
      });
      const onError = (error) => reject(error);
      secureSocket.once("error", onError);
      secureSocket.once("secureConnect", () => {
        secureSocket.off("error", onError);
        resolve(secureSocket);
      });
    });
  });
  if (secure) {
    const agent2 = new https.Agent({ keepAlive: false, maxSockets: 1 });
    agent2.createConnection = (options, callback) => {
      const host2 = String(options.host ?? "");
      const port2 = Number(options.port);
      const servername = String(options.servername ?? host2);
      connect(host2, port2, servername).then((socket) => callback(null, socket), (error) => callback(error));
    };
    return agent2;
  }
  const agent = new http.Agent({ keepAlive: false, maxSockets: 1 });
  agent.createConnection = (options, callback) => {
    const host2 = String(options.host ?? "");
    const port2 = Number(options.port);
    connect(host2, port2, host2).then((socket) => callback(null, socket), (error) => callback(error));
  };
  return agent;
}
function proxyRequest(url, init, proxy) {
  const secure = url.protocol === "https:";
  const agent = createTunnelAgent(proxy, secure, init.timeoutMs, init.tls, init.signal);
  const requestOptions = {
    method: init.method,
    headers: init.headers,
    agent,
    signal: init.signal
  };
  return new Promise((resolve, reject) => {
    const handler = (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      response.on("error", reject);
    };
    const request = secure ? https.request(url, requestOptions, handler) : http.request(url, requestOptions, handler);
    request.on("error", reject);
    request.end(init.body);
  });
}

// service/redacted-log.ts
import {
  appendFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync
} from "node:fs";
import path3 from "node:path";
var LOG_ENV = "OPENCHAMBER_AGENT_ROOMS_LOG";
var LOG_DIR_NAME = "logs";
var LOG_FILE_NAME = "service.log";
var LOG_MAX_BYTES = 2 * 1024 * 1024;
var LOG_ROTATED_FILES = 2;
var LOG_FAILURE_THROTTLE_MS = 6e4;
var LOG_LINE_MAX_BYTES = 4096;
var LEVELS = /* @__PURE__ */ new Set(["debug", "info", "warn", "error"]);
var EVENTS = /* @__PURE__ */ new Set([
  "service.start",
  "service.stop",
  "service.start_failed",
  "service.signal",
  "sync.loop_start",
  "sync.loop_stop",
  "sync.round_start",
  "sync.round_end",
  "sync.retry_wait",
  "sync.cycle_start",
  "sync.cycle_skip",
  "sync.cycle_end",
  "sync.stage_start",
  "sync.stage_end",
  "sync.event_rejected",
  "http.request",
  "heartbeat.loop_start",
  "heartbeat.loop_stop",
  "heartbeat.round_end",
  "state.load",
  "state.save",
  "hub.config_error"
]);
var STRING_FIELDS = {
  version: /* @__PURE__ */ new Set(),
  role: /* @__PURE__ */ new Set(["local-service"]),
  loop: /* @__PURE__ */ new Set(["sync", "heartbeat", "command", "runtime"]),
  outcome: /* @__PURE__ */ new Set([
    "ok",
    "error",
    "skipped",
    "busy",
    "cached",
    "missing",
    "invalid",
    "isolated",
    "rejected",
    "disabled",
    "stopped",
    "timeout"
  ]),
  reason: /* @__PURE__ */ new Set([
    "interval",
    "no_config",
    "stopped",
    "remote_stop",
    "auth_rejected",
    "connect_refused",
    "http_error",
    "http_400",
    "http_400_isolated",
    "http_status",
    "network_error",
    "timeout",
    "aborted",
    "dns_failed",
    "permission_denied",
    "disk_full",
    "invalid_json",
    "sync_error",
    "persist_error",
    "state_error",
    "start_error",
    "local_error",
    "hub_error",
    "error",
    "busy",
    "no_state",
    "store_missing",
    "store_invalid",
    "loop_complete",
    "signal"
  ]),
  phase: /* @__PURE__ */ new Set([
    "ensure_credentials",
    "local_state",
    "room_scan",
    "room_quota",
    "room_leader_status",
    "room_upsert",
    "sync_text",
    "sync_docs",
    "sync_tickets",
    "sync_approvals",
    "persist",
    "flush"
  ]),
  store: /* @__PURE__ */ new Set(["hub", "rooms", "wake"]),
  target: /* @__PURE__ */ new Set(["hub", "local"]),
  method: /* @__PURE__ */ new Set(["GET", "POST", "PATCH"]),
  route: /* @__PURE__ */ new Set([
    "/other",
    "/v1/nodes/register",
    "/v1/node/sync",
    "/v1/node/heartbeat",
    "/v1/node/commands",
    "/v1/node/commands/:id/ack",
    "/v1/node/commands/:id/result",
    "/state",
    "/sync/rooms/:id/runtime",
    "/sync/rooms/:id/quota",
    "/sync/rooms/:id/leader-status",
    "/sync/rooms/:id/messages",
    "/sync/rooms/:id/docs",
    "/sync/rooms/:id/tickets",
    "/sync/rooms/:id/approvals",
    "/sync/rooms/:id/message",
    "/rooms/:id/tickets",
    "/rooms/:id/tickets/:id",
    "/rooms/:id/approvals/:id/decide"
  ]),
  errorName: /* @__PURE__ */ new Set([
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "AbortError",
    "TimeoutError",
    "RemoteStop",
    "UnknownError"
  ]),
  errorCode: /* @__PURE__ */ new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "ENOTFOUND",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "EPIPE",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EACCES",
    "EPERM",
    "EROFS",
    "ENOSPC",
    "EMFILE",
    "ENFILE",
    "EIO",
    "EBUSY",
    "EEXIST",
    "ENOENT",
    "ENOTDIR",
    "EISDIR",
    "ABORT_ERR",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
    "UND_ERR_SOCKET",
    "UND_ERR_CLOSED",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "CERT_HAS_EXPIRED",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "ERR"
  ])
};
var NUMBER_FIELDS = /* @__PURE__ */ new Set([
  "iteration",
  "durationMs",
  "delayMs",
  "rooms",
  "sharedRooms",
  "pending",
  "count",
  "batches",
  "events",
  "enqueued",
  "bytes",
  "status",
  "errorStatus",
  "messages",
  "docs",
  "tickets",
  "approvals",
  "rejected"
]);
var BOOLEAN_FIELDS = /* @__PURE__ */ new Set([
  "hubConfigured",
  "shareRuntime",
  "enableTicketWrites",
  "allowPrivateHttp",
  "proxyConfigured",
  "timeout"
]);
var SAFE_CODES = STRING_FIELDS.errorCode;
var KNOWN_CODES = new Set([...SAFE_CODES].filter((code) => code !== "ERR"));
var VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
function isServiceLogEnabled(env = process.env) {
  const raw = String(env[LOG_ENV] ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no", "disabled"].includes(raw);
}
function localIsoTimestamp(ms) {
  const date = new Date(ms);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const local = new Date(ms + offsetMinutes * 6e4);
  const base = local.toISOString().replace(/\.\d{3}Z$/, "");
  const millis = String(local.getUTCMilliseconds()).padStart(3, "0");
  return `${base}.${millis}${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}
function errorCodeOf(error) {
  const record = error && typeof error === "object" ? error : null;
  const direct = record?.code;
  if (typeof direct === "string" && KNOWN_CODES.has(direct)) return direct;
  const cause = record?.cause;
  if (cause && typeof cause === "object") {
    const causeCode = cause.code;
    if (typeof causeCode === "string" && KNOWN_CODES.has(causeCode)) return causeCode;
  }
  return null;
}
function errorStatusOf(error) {
  const status = error && typeof error === "object" ? error.status : void 0;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}
function errorNameOf(error, timeout) {
  if (timeout) return "TimeoutError";
  const name = error && typeof error === "object" && typeof error.name === "string" ? error.name : "";
  if (name === "RemoteStop") return "RemoteStop";
  if (STRING_FIELDS.errorName.has(name)) return name;
  return name ? "UnknownError" : "Error";
}
function safeErrorFields(error) {
  const name = error && typeof error === "object" && typeof error.name === "string" ? error.name : "";
  const message = error && typeof error === "object" && typeof error.message === "string" ? error.message : "";
  const code = errorCodeOf(error);
  const status = errorStatusOf(error);
  const timeout = name === "TimeoutError" || name === "AbortError" || code === "ETIMEDOUT" || code === "ABORT_ERR" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT" || /timeout|timed out|aborted/i.test(message);
  return {
    errorName: errorNameOf(error, timeout),
    ...code ? { errorCode: code } : {},
    ...status !== null ? { errorStatus: status } : {},
    timeout
  };
}
function safeFailureReason(error, fallback = "error") {
  const fields = safeErrorFields(error);
  const status = typeof fields.errorStatus === "number" ? fields.errorStatus : null;
  const code = typeof fields.errorCode === "string" ? fields.errorCode : "";
  const name = fields.errorName;
  if (name === "RemoteStop") return "remote_stop";
  if (status === 401) return "auth_rejected";
  if (status === 400) return "http_400";
  if (status !== null) return "http_status";
  if (fields.timeout === true) return "timeout";
  if (code === "ECONNREFUSED") return "connect_refused";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns_failed";
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "permission_denied";
  if (code === "ENOSPC") return "disk_full";
  if (name === "SyntaxError") return "invalid_json";
  if (name === "TypeError") return "network_error";
  const known = STRING_FIELDS.reason;
  return known.has(fallback) && fallback !== "error" ? fallback : "error";
}
function safeStringValue(key, value) {
  if (key === "version") return VERSION_RE.test(value) ? value : null;
  if (key === "errorCode") return SAFE_CODES.has(value) ? value : "ERR";
  const allowed = STRING_FIELDS[key];
  return allowed?.has(value) ? value : null;
}
function sanitizeFields(fields) {
  const clean = {};
  if (!fields || typeof fields !== "object") return clean;
  for (const [key, value] of Object.entries(fields)) {
    if (BOOLEAN_FIELDS.has(key)) {
      if (typeof value === "boolean") clean[key] = value;
      continue;
    }
    if (NUMBER_FIELDS.has(key)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        clean[key] = Math.max(-1, Math.min(2e9, Math.round(value)));
      }
      continue;
    }
    if (Object.hasOwn(STRING_FIELDS, key)) {
      if (typeof value !== "string") continue;
      const safe = safeStringValue(key, value);
      if (safe !== null) clean[key] = safe;
    }
  }
  return clean;
}
function createServiceLogger(options = {}) {
  const env = options.env ?? process.env;
  const baseDir = options.dataDir?.trim() || env.OPENCHAMBER_AGENT_ROOMS_DIR?.trim() || path3.join(process.env.USERPROFILE || process.env.HOME || ".", ".openchamber-agent-rooms");
  const logDir = options.logDir ?? path3.join(baseDir, LOG_DIR_NAME);
  const file = options.file ?? LOG_FILE_NAME;
  const logPath = path3.join(logDir, file);
  const enabled = options.enabled ?? isServiceLogEnabled(env);
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? LOG_MAX_BYTES));
  const rotatedFiles = Math.max(0, Math.min(4, Math.floor(options.rotatedFiles ?? LOG_ROTATED_FILES)));
  const now = options.now ?? (() => Date.now());
  const consoleWarn = options.consoleWarn ?? ((message) => console.warn(message));
  const fsOps = {
    appendFileSync,
    mkdirSync,
    renameSync,
    rmSync,
    statSync,
    ...options.fsOps ?? {}
  };
  let lastFailureReportAt = -Infinity;
  const reportFailure = (error) => {
    try {
      const current = now();
      if (current - lastFailureReportAt < LOG_FAILURE_THROTTLE_MS) return;
      lastFailureReportAt = current;
      const code = errorCodeOf(error) ?? "ERR";
      consoleWarn(`Agent Rooms log: write failed (${code}); continuing without file logging until the next retry.`);
    } catch {
    }
  };
  const removeQuietly = (target) => {
    try {
      fsOps.rmSync(target, { force: true });
    } catch (error) {
      if (errorCodeOf(error) !== "ENOENT") throw error;
    }
  };
  const rotate = () => {
    if (rotatedFiles === 0) {
      removeQuietly(logPath);
      return;
    }
    removeQuietly(`${logPath}.${rotatedFiles}`);
    for (let index = rotatedFiles - 1; index >= 1; index -= 1) {
      const source = `${logPath}.${index}`;
      const target = `${logPath}.${index + 1}`;
      try {
        fsOps.renameSync(source, target);
      } catch (error) {
        if (errorCodeOf(error) !== "ENOENT") throw error;
      }
    }
    try {
      fsOps.renameSync(logPath, `${logPath}.1`);
    } catch (error) {
      if (errorCodeOf(error) !== "ENOENT") throw error;
    }
  };
  const writeLine = (line) => {
    const bytes = Buffer.byteLength(line, "utf8");
    fsOps.mkdirSync(logDir, { recursive: true, mode: 448 });
    let currentSize = 0;
    try {
      currentSize = fsOps.statSync(logPath).size;
    } catch (error) {
      if (errorCodeOf(error) !== "ENOENT") throw error;
    }
    if (currentSize > 0 && currentSize + bytes > maxBytes) rotate();
    fsOps.appendFileSync(logPath, line, { encoding: "utf8", mode: 384 });
  };
  return {
    logPath,
    enabled: () => enabled,
    log: (level, event, fields) => {
      if (!enabled) return;
      try {
        const safeLevel = LEVELS.has(level) ? level : "info";
        const safeEvent = EVENTS.has(event) ? event : "log.invalid";
        const record = {
          ts: localIsoTimestamp(now()),
          level: safeLevel,
          event: safeEvent,
          ...sanitizeFields(fields)
        };
        const line = `${JSON.stringify(record)}
`;
        if (Buffer.byteLength(line, "utf8") > LOG_LINE_MAX_BYTES) return;
        writeLine(line);
      } catch (error) {
        reportFailure(error);
      }
    }
  };
}

// shared/leader-status.ts
var LEADER_STATUS_LABEL_MAX = 40;
var LEADER_STATUS_TEXT_MAX = 120;
function normalizeLeaderText(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}
function hasSensitiveLeaderText(text) {
  return /[\\/]/.test(text) || /(?:^|[^a-z0-9])ses_[a-z0-9]/i.test(text) || /https?:\/\//i.test(text) || /\bbearer\s+\S+/i.test(text) || /\b(?:api[_-]?key|token|secret|password)\s*[:=]/i.test(text) || /\bsk-[a-z0-9_-]{8,}/i.test(text);
}
function sanitizeLeaderStatusText(value, max = LEADER_STATUS_TEXT_MAX) {
  const text = normalizeLeaderText(value);
  if (!text || hasSensitiveLeaderText(text)) return "";
  const cap = Math.max(1, Math.min(LEADER_STATUS_TEXT_MAX, Math.floor(Number(max) || LEADER_STATUS_TEXT_MAX)));
  return text.length > cap ? text.slice(0, cap) : text;
}
function sanitizeLeaderStatusLabel(label, kind) {
  if (kind !== "other" && kind !== "unknown") {
    const known = String(label ?? "").trim().slice(0, LEADER_STATUS_LABEL_MAX);
    return known || "\u72B6\u6001";
  }
  const text = normalizeLeaderText(label);
  if (!text || text.length > LEADER_STATUS_LABEL_MAX || hasSensitiveLeaderText(text)) return "\u5176\u4ED6";
  return text;
}

// shared/remote-protocol.ts
var REMOTE_PROTOCOL_VERSION = 1;
var MAX_SYNC_EVENTS_PER_BATCH = 200;
var COMMAND_TTL_MS = 30 * 1e3;
var REGISTRATION_TTL_MS = 15 * 60 * 1e3;
var MAX_MESSAGE_TEXT = 6e3;
var MAX_TICKET_TITLE = 160;
var MAX_TICKET_DESCRIPTION = 2e4;
var MAX_TICKET_COMMENT = 2e3;
var MIN_TICKET_DUE_AT = 9466848e5;
var MAX_TICKET_DUE_AT = 41024448e5;
var HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function isHandle(value) {
  return typeof value === "string" && HANDLE_RE.test(value);
}
function isTicketStatus(value) {
  return value === "open" || value === "doing" || value === "blocked" || value === "done" || value === "cancelled";
}
function isTicketPriority(value) {
  return value === "low" || value === "normal" || value === "high" || value === "urgent";
}
function isTicketDueAt(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_TICKET_DUE_AT && value <= MAX_TICKET_DUE_AT;
}
function isOptionalNullableTicketDueAt(value) {
  return value === void 0 || value === null || isTicketDueAt(value);
}
function isStringArray(value, maxItem = 200) {
  return Array.isArray(value) && value.length <= 50 && value.every((item) => typeof item === "string" && item.length <= maxItem);
}
function optionalStringArray(value) {
  return value === void 0 || isStringArray(value);
}
function isMessagePostPayload(value) {
  if (!isRecord(value)) return false;
  if (typeof value.text !== "string" || !value.text.trim() || value.text.length > MAX_MESSAGE_TEXT) return false;
  if (!optionalStringArray(value.mentions)) return false;
  if (!optionalStringArray(value.docs)) return false;
  return true;
}
function isTicketCreatePayload(value) {
  if (!isRecord(value)) return false;
  if (typeof value.title !== "string" || !value.title.trim() || value.title.length > MAX_TICKET_TITLE) return false;
  if (value.description !== void 0 && (typeof value.description !== "string" || value.description.length > MAX_TICKET_DESCRIPTION)) return false;
  if (value.priority !== void 0 && !isTicketPriority(value.priority)) return false;
  if (value.assignee !== void 0 && value.assignee !== null && (typeof value.assignee !== "string" || !value.assignee)) return false;
  if (!isOptionalNullableTicketDueAt(value.dueAt)) return false;
  return true;
}
function isTicketUpdatePayload(value) {
  if (!isRecord(value)) return false;
  if (typeof value.ticketId !== "string" || !value.ticketId) return false;
  if (value.status !== void 0 && !isTicketStatus(value.status)) return false;
  if (value.priority !== void 0 && !isTicketPriority(value.priority)) return false;
  if (value.assignee !== void 0 && value.assignee !== null && (typeof value.assignee !== "string" || !value.assignee)) return false;
  if (value.comment !== void 0 && (typeof value.comment !== "string" || value.comment.length > MAX_TICKET_COMMENT)) return false;
  if (!isOptionalNullableTicketDueAt(value.dueAt)) return false;
  if (value.expectedUpdatedAt !== void 0 && (typeof value.expectedUpdatedAt !== "number" || !Number.isFinite(value.expectedUpdatedAt))) return false;
  return value.status !== void 0 || value.priority !== void 0 || value.assignee !== void 0 || value.comment !== void 0 || value.dueAt !== void 0;
}
function isCommandInput(value) {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.type === "message.post") return isMessagePostPayload(value.payload);
  if (value.type === "ticket.create") return isTicketCreatePayload(value.payload);
  if (value.type === "ticket.update") return isTicketUpdatePayload(value.payload);
  if (value.type === "approval.decide") return isApprovalDecidePayload(value.payload);
  return false;
}
function isQuotaLevel(value) {
  return value === "ok" || value === "warn" || value === "full" || value === "host-limit";
}
function isRoomQuotaQueueReason(value) {
  return value === "host-limit" || value === "room-budget" || value === "pool-budget" || value === "recipient-limit" || value === "send-failed";
}
function isOptionalQueueReason(value) {
  return value === void 0 || value === null || isRoomQuotaQueueReason(value);
}
function isFiniteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function isNullableFinite(value) {
  return value === null || typeof value === "number" && Number.isFinite(value);
}
function isQuotaPool(value) {
  return isRecord(value) && isFiniteNonNegative(value.used) && isFiniteNonNegative(value.limit) && Object.keys(value).every((key) => key === "used" || key === "limit");
}
function isRoomQuotaSummary(value) {
  if (!isRecord(value)) return false;
  if (!isFiniteNonNegative(value.asOf) || !isFiniteNonNegative(value.warnPercent)) return false;
  if (!isQuotaLevel(value.level) || !isQuotaLevel(value.overallLevel)) return false;
  const host2 = value.hostPrompt;
  if (!isRecord(host2) || !isFiniteNonNegative(host2.used) || !isFiniteNonNegative(host2.limit) || !isFiniteNonNegative(host2.windowMs) || !isNullableFinite(host2.nextAt) || !isNullableFinite(host2.resetAt) || typeof host2.limited !== "boolean") return false;
  const pools = value.pools;
  if (!isRecord(pools) || !isQuotaPool(pools.agent) || !isQuotaPool(pools.human) || !isQuotaPool(pools.force) || !isQuotaPool(pools.total)) return false;
  const room = value.room;
  if (!isRecord(room) || !isQuotaPool(room.agent) || !isRecord(room.queued) || !isFiniteNonNegative(room.queued.mentions) || !isNullableFinite(room.queued.nextAt) || typeof room.queued.hostLimited !== "boolean" || !isOptionalQueueReason(room.queued.reason)) return false;
  const queued = value.queued;
  if (!isRecord(queued) || !isFiniteNonNegative(queued.mentions) || !isNullableFinite(queued.nextAt) || typeof queued.hostLimited !== "boolean" || !isOptionalQueueReason(queued.reason)) return false;
  const allowedTop = /* @__PURE__ */ new Set(["asOf", "warnPercent", "level", "overallLevel", "hostPrompt", "pools", "room", "queued"]);
  if (!Object.keys(value).every((key) => allowedTop.has(key))) return false;
  const allowedHost = /* @__PURE__ */ new Set(["used", "limit", "windowMs", "nextAt", "resetAt", "limited"]);
  if (!Object.keys(host2).every((key) => allowedHost.has(key))) return false;
  const allowedQueued = /* @__PURE__ */ new Set(["mentions", "nextAt", "hostLimited", "reason"]);
  if (!Object.keys(queued).every((key) => allowedQueued.has(key))) return false;
  if (!Object.keys(room.queued).every((key) => allowedQueued.has(key))) return false;
  if (!Object.keys(pools).every((key) => key === "agent" || key === "human" || key === "force" || key === "total")) return false;
  if (!Object.keys(room).every((key) => key === "agent" || key === "queued")) return false;
  return true;
}
function isLeaderStatusKind(value) {
  return value === "done" || value === "waiting" || value === "needs-decision" || value === "blocked" || value === "failed" || value === "other" || value === "unknown";
}
function isLeaderStatusView(value) {
  if (!isRecord(value)) return false;
  if (!isHandle(value.handle)) return false;
  if (value.state !== "reported" && value.state !== "unknown") return false;
  if (!isLeaderStatusKind(value.kind)) return false;
  if (typeof value.label !== "string" || value.label.length > 40) return false;
  if (!isNullableFinite(value.at)) return false;
  for (const key of ["supplement", "progress", "next"]) {
    const field = value[key];
    if (field === void 0) continue;
    if (typeof field !== "string" || field.length > LEADER_STATUS_TEXT_MAX) return false;
    if (/[\u0000-\u001f\u007f]/.test(field)) return false;
  }
  if (value.state === "unknown" && (value.kind !== "unknown" || value.label !== "" || value.at !== null || value.supplement !== void 0 || value.progress !== void 0 || value.next !== void 0)) return false;
  if (value.state === "reported" && (value.kind === "unknown" || !value.label.trim())) return false;
  return Object.keys(value).every((key) => key === "handle" || key === "state" || key === "kind" || key === "label" || key === "at" || key === "supplement" || key === "progress" || key === "next");
}

// service/remote.ts
var CONFIG_FILE = "hub.json";
var STATE_FILE = "hub-state.json";
var SYNC_INTERVAL_MS = 4e3;
var RUNTIME_INTERVAL_MS = 12e3;
var HEARTBEAT_INTERVAL_MS = 2e4;
var CONFIG_RETRY_MS = 15e3;
var COMMAND_POLL_WAIT_SECONDS = 20;
var MESSAGE_PAGE_SIZE = 200;
var MAX_PENDING_EVENTS = 2e4;
var MAX_UNSYNCABLE_EVENTS = 1e3;
var sleep2 = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var newId = (prefix) => `${prefix}_${Date.now().toString(36)}_${randomBytes3(4).toString("hex")}`;
function emptyState(hubUrl2, name) {
  return {
    v: 1,
    hubUrl: hubUrl2,
    nodeId: "",
    nodeSecret: "",
    name,
    seq: 0,
    pending: [],
    unsyncable: [],
    rooms: {},
    executed: []
  };
}
function unsyncableEvents(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
    const record = entry;
    if (typeof record.eventId !== "string" || typeof record.type !== "string") return [];
    return [{
      eventId: record.eventId,
      seq: typeof record.seq === "number" && Number.isFinite(record.seq) ? record.seq : 0,
      type: record.type,
      roomId: typeof record.roomId === "string" ? record.roomId : "",
      reason: typeof record.reason === "string" ? record.reason : "HTTP 400",
      at: typeof record.at === "number" && Number.isFinite(record.at) ? record.at : 0
    }];
  });
}
function syncEventRoomId(event) {
  if (event.type === "room.upsert") return event.room.roomId;
  const roomId = event.roomId;
  return typeof roomId === "string" ? roomId : "";
}
function hubRouteTemplate(pathname) {
  const clean = pathname.split(/[?#]/, 1)[0] ?? "";
  if (["/v1/nodes/register", "/v1/node/sync", "/v1/node/heartbeat", "/v1/node/commands"].includes(clean)) return clean;
  if (/^\/v1\/node\/commands\/[^/]+\/ack$/.test(clean)) return "/v1/node/commands/:id/ack";
  if (/^\/v1\/node\/commands\/[^/]+\/result$/.test(clean)) return "/v1/node/commands/:id/result";
  return "/other";
}
function localRouteTemplate(pathname) {
  const clean = pathname.split(/[?#]/, 1)[0] ?? "";
  if (clean === "/state") return clean;
  const syncRoom = /^\/sync\/rooms\/[^/]+\/(runtime|quota|leader-status|messages|docs|tickets|approvals|message)$/.exec(clean);
  if (syncRoom) return `/sync/rooms/:id/${syncRoom[1]}`;
  if (/^\/rooms\/[^/]+\/tickets$/.test(clean)) return "/rooms/:id/tickets";
  if (/^\/rooms\/[^/]+\/tickets\/[^/]+$/.test(clean)) return "/rooms/:id/tickets/:id";
  if (/^\/rooms\/[^/]+\/approvals\/[^/]+\/decide$/.test(clean)) return "/rooms/:id/approvals/:id/decide";
  return "/other";
}
function normalizeUrl(value) {
  return String(value ?? "").trim().replace(/\/+$/, "");
}
function stringField(value) {
  return typeof value === "string" ? value : "";
}
function stringRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") record[key] = entry;
  }
  return record;
}
function knownRoom(value) {
  const saved = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    ...saved,
    cursor: stringField(saved.cursor),
    fingerprint: stringField(saved.fingerprint),
    docsVersion: stringField(saved.docsVersion),
    ticketsVersion: stringField(saved.ticketsVersion),
    approvalsVersion: stringField(saved.approvalsVersion),
    docRevs: stringRecord(saved.docRevs),
    ticketVersions: stringRecord(saved.ticketVersions),
    approvalVersions: stringRecord(saved.approvalVersions)
  };
}
function knownRooms(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).map(([roomId, room]) => [roomId, knownRoom(room)])
  );
}
function authorOf(value) {
  return { kind: value.kind, handle: value.handle };
}
function docAuthorOf(value) {
  return { kind: value.kind, handle: value.handle };
}
async function readJson(file) {
  try {
    return JSON.parse(await fs3.readFile(file, "utf8"));
  } catch (error) {
    const code = error?.code;
    if (code === "ENOENT") return null;
    if (error instanceof SyntaxError) {
      console.warn(`Agent Rooms Hub: ${path4.basename(file)} is not valid JSON; ignoring it.`);
      return null;
    }
    throw error;
  }
}
async function atomicWrite(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes3(4).toString("hex")}.tmp`;
  await fs3.mkdir(path4.dirname(file), { recursive: true });
  await fs3.writeFile(tmp, value, { encoding: "utf8", mode: 384 });
  await fs3.rename(tmp, file);
}
var RemoteStop = class extends Error {
};
async function startRemote(options) {
  const configFile2 = path4.join(options.dataDir, CONFIG_FILE);
  const stateFile = path4.join(options.dataDir, STATE_FILE);
  const logger = options.logger ?? createServiceLogger({ dataDir: options.dataDir });
  const syncIntervalMs = options.timing?.syncMs ?? SYNC_INTERVAL_MS;
  const runtimeIntervalMs = options.timing?.runtimeMs ?? RUNTIME_INTERVAL_MS;
  const heartbeatIntervalMs = options.timing?.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const configRetryMs = options.timing?.configRetryMs ?? CONFIG_RETRY_MS;
  const commandRetryMs = options.timing?.commandRetryMs ?? 5e3;
  const maxBackoffMs = options.timing?.maxBackoffMs ?? 3e4;
  const commandPollWaitSeconds = options.timing?.commandPollWaitSeconds ?? COMMAND_POLL_WAIT_SECONDS;
  let stopped = false;
  let state = null;
  let stateLoadedFrom = "";
  let saveChain2 = Promise.resolve();
  let lastNotice = "";
  let lastProxyLabel = "";
  let lastRuntime = {};
  let syncing = false;
  let credentialTask = null;
  const stage = async (phase, run, countOf) => {
    const started = Date.now();
    logger.log("debug", "sync.stage_start", { phase });
    try {
      const value = await run();
      logger.log("info", "sync.stage_end", {
        phase,
        outcome: "ok",
        durationMs: Date.now() - started,
        ...countOf ? countOf(value) : {}
      });
      return value;
    } catch (error) {
      logger.log("error", "sync.stage_end", {
        phase,
        outcome: "error",
        durationMs: Date.now() - started,
        ...safeErrorFields(error),
        reason: safeFailureReason(error, "sync_error")
      });
      throw error;
    }
  };
  const logStageSkipped = (phase, count = 0) => {
    logger.log("debug", "sync.stage_end", { phase, outcome: "skipped", durationMs: 0, count });
  };
  const notice = (message) => {
    if (message === lastNotice) return;
    lastNotice = message;
    console.log(message);
  };
  const loadConfig = async () => {
    const raw = await readJson(configFile2);
    if (!raw) return null;
    const url = normalizeUrl(raw.url);
    try {
      const parsed = hubUrl(url);
      if (parsed.protocol === "http:" && raw.allowPrivateHttp !== true && raw.allowVpnHttp !== true) throw new Error("HTTP is only allowed for a private local-development Hub; public Hub URLs must use HTTPS.");
    } catch (error) {
      notice(`Agent Rooms Hub: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    const name = String(raw.name ?? "").trim();
    const registrationToken = String(raw.registrationToken ?? "").trim() || void 0;
    const nodeSecret = String(raw.nodeSecret ?? "").trim() || void 0;
    const nodeId = String(raw.nodeId ?? "").trim() || void 0;
    let proxy;
    try {
      proxy = parseHubProxy(raw.proxy);
    } catch (error) {
      notice(`Agent Rooms Hub: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    const proxyLabel = proxy?.label ?? "";
    if (proxyLabel !== lastProxyLabel) {
      lastProxyLabel = proxyLabel;
      if (proxy) notice(`Agent Rooms Hub: using proxy ${proxy.label}.`);
    }
    return {
      url,
      name,
      registrationToken,
      nodeSecret,
      nodeId,
      proxy,
      allowPrivateHttp: raw.allowPrivateHttp === true || raw.allowVpnHttp === true,
      shareRuntime: raw.shareRuntime === true,
      enableTicketWrites: raw.enableTicketWrites === true
    };
  };
  const persist = () => {
    if (!state) {
      logger.log("debug", "state.save", { store: "hub", outcome: "skipped", reason: "no_state", durationMs: 0 });
      return Promise.resolve();
    }
    const snapshot = JSON.stringify(state);
    saveChain2 = saveChain2.then(async () => {
      const started = Date.now();
      try {
        await atomicWrite(stateFile, snapshot);
        logger.log("info", "state.save", {
          store: "hub",
          outcome: "ok",
          durationMs: Date.now() - started,
          bytes: snapshot.length
        });
      } catch (error) {
        logger.log("error", "state.save", {
          store: "hub",
          outcome: "error",
          durationMs: Date.now() - started,
          ...safeErrorFields(error),
          reason: safeFailureReason(error, "persist_error")
        });
        throw error;
      }
    }).catch((error) => {
      console.warn("Agent Rooms Hub: could not save hub-state.json:", error);
    });
    return saveChain2;
  };
  const remember = (config) => {
    if (state && state.hubUrl === config.url) return state;
    if (stateLoadedFrom !== config.url) {
      state = emptyState(config.url, config.name);
      stateLoadedFrom = config.url;
      lastRuntime = {};
    }
    return state;
  };
  const loadState = async (config) => {
    if (stateLoadedFrom === config.url && state) {
      logger.log("debug", "state.load", { store: "hub", outcome: "cached", durationMs: 0 });
      return state;
    }
    const started = Date.now();
    let saved = null;
    let failure = null;
    try {
      saved = await readJson(stateFile);
    } catch (error) {
      failure = error;
    }
    if (failure) {
      logger.log("error", "state.load", {
        store: "hub",
        outcome: "error",
        durationMs: Date.now() - started,
        ...safeErrorFields(failure),
        reason: safeFailureReason(failure, "state_error")
      });
    }
    if (saved && saved.v === 1 && saved.hubUrl === config.url && typeof saved.nodeSecret === "string") {
      if (!failure) {
        logger.log("info", "state.load", {
          store: "hub",
          outcome: "ok",
          durationMs: Date.now() - started,
          count: Array.isArray(saved.pending) ? saved.pending.length : 0
        });
      }
      state = {
        v: 1,
        hubUrl: saved.hubUrl,
        nodeId: saved.nodeId ?? "",
        nodeSecret: saved.nodeSecret,
        name: config.name || saved.name,
        seq: Number(saved.seq) || 0,
        pending: Array.isArray(saved.pending) ? saved.pending : [],
        unsyncable: unsyncableEvents(saved.unsyncable),
        rooms: knownRooms(saved.rooms),
        executed: Array.isArray(saved.executed) ? saved.executed.filter((id) => typeof id === "string") : []
      };
    } else {
      if (!failure) {
        logger.log("info", "state.load", {
          store: "hub",
          outcome: saved ? "invalid" : "missing",
          durationMs: Date.now() - started
        });
      }
      state = emptyState(config.url, config.name);
    }
    stateLoadedFrom = config.url;
    lastRuntime = {};
    return state;
  };
  const request = async (config, method, pathname, body, timeoutMs = 2e4, secret = state?.nodeSecret ?? "", captureStatus) => {
    const route2 = hubRouteTemplate(pathname);
    const started = Date.now();
    let status = null;
    let logged = false;
    try {
      const headers = { accept: "application/json" };
      if (secret) headers.authorization = `Bearer ${secret}`;
      let payload;
      if (body !== void 0) {
        headers["content-type"] = "application/json; charset=utf-8";
        payload = JSON.stringify(externalSessionPayload(body));
      }
      const target = `${config.url}${pathname}`;
      const signal = AbortSignal.timeout(timeoutMs);
      let text;
      if (config.proxy) {
        const answer = await proxyRequest(new URL(target), {
          method,
          headers,
          body: payload,
          signal,
          timeoutMs
        }, config.proxy);
        status = answer.status;
        text = answer.body;
      } else {
        const response = await fetch(target, {
          method,
          headers,
          body: payload,
          redirect: "error",
          signal
        });
        status = response.status;
        text = await response.text();
      }
      if (captureStatus) captureStatus.status = status;
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (status < 200 || status >= 300) {
        const error = new Error(data?.error || `Hub answered ${status}.`);
        error.status = status;
        logged = true;
        logger.log("warn", "http.request", {
          target: "hub",
          method,
          route: route2,
          status,
          durationMs: Date.now() - started,
          timeout: false,
          ...safeErrorFields(error),
          reason: safeFailureReason(error, "http_error")
        });
        throw error;
      }
      logged = true;
      logger.log("info", "http.request", {
        target: "hub",
        method,
        route: route2,
        status,
        durationMs: Date.now() - started,
        timeout: false
      });
      return data;
    } catch (error) {
      if (!logged) {
        logger.log("warn", "http.request", {
          target: "hub",
          method,
          route: route2,
          ...status !== null ? { status } : {},
          durationMs: Date.now() - started,
          ...safeErrorFields(error),
          reason: safeFailureReason(error, "hub_error")
        });
      }
      throw error;
    }
  };
  const local = async (method, pathname, body) => {
    const route2 = localRouteTemplate(pathname);
    const started = Date.now();
    let status = null;
    let logged = false;
    try {
      const headers = {
        authorization: `Bearer ${options.localToken}`,
        accept: "application/json"
      };
      let payload;
      if (body !== void 0) {
        headers["content-type"] = "application/json; charset=utf-8";
        payload = JSON.stringify(body);
      }
      const response = await fetch(`${options.localUrl}${pathname}`, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(3e4)
      });
      status = response.status;
      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (!response.ok) {
        const error = new Error(data?.error || `The rooms service answered ${response.status}.`);
        error.status = response.status;
        logged = true;
        logger.log("warn", "http.request", {
          target: "local",
          method,
          route: route2,
          status: response.status,
          durationMs: Date.now() - started,
          timeout: false,
          ...safeErrorFields(error),
          reason: safeFailureReason(error, "http_error")
        });
        throw error;
      }
      logged = true;
      logger.log("debug", "http.request", {
        target: "local",
        method,
        route: route2,
        status: response.status,
        durationMs: Date.now() - started,
        timeout: false
      });
      return data;
    } catch (error) {
      if (!logged) {
        logger.log("warn", "http.request", {
          target: "local",
          method,
          route: route2,
          ...status !== null ? { status } : {},
          durationMs: Date.now() - started,
          ...safeErrorFields(error),
          reason: safeFailureReason(error, "local_error")
        });
      }
      throw error;
    }
  };
  const register = async (config, current) => {
    if (!config.registrationToken) {
      throw new RemoteStop(`Agent Rooms Hub: ${CONFIG_FILE} needs registrationToken or nodeSecret.`);
    }
    const answer = await request(
      config,
      "POST",
      "/v1/nodes/register",
      { token: config.registrationToken, name: config.name || current.name || "OpenChamber node", version: options.version },
      2e4,
      ""
    );
    current.nodeId = String(answer.nodeId ?? "");
    current.nodeSecret = String(answer.nodeSecret ?? "");
    current.name = config.name;
    current.seq = 0;
    current.pending = [];
    current.rooms = {};
    lastRuntime = {};
    await persist();
    if (Number(answer.protocolVersion) !== REMOTE_PROTOCOL_VERSION) {
      console.warn(`Agent Rooms Hub: the Hub speaks protocol ${answer.protocolVersion}; this node speaks ${REMOTE_PROTOCOL_VERSION}.`);
    }
    console.log(`Agent Rooms Hub: registered as ${current.nodeId || "a node"} at ${config.url}`);
  };
  const ensureCredentialsNow = async (config) => {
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
  const ensureCredentials = async (config) => {
    if (credentialTask) return credentialTask;
    credentialTask = ensureCredentialsNow(config).finally(() => {
      credentialTask = null;
    });
    return credentialTask;
  };
  const enqueue = (current, event) => {
    current.pending.push({ eventId: newId("ev"), seq: ++current.seq, event });
    if (current.pending.length === MAX_PENDING_EVENTS) {
      console.warn("Agent Rooms Hub: the sync backlog is very large. Check that the Hub URL and node credentials are correct.");
    }
  };
  const flushBatch = async (config, current, batch) => {
    try {
      await request(config, "POST", "/v1/node/sync", { batchId: newId("batch"), events: batch });
      const sent = new Set(batch.map((event) => event.eventId));
      current.pending = current.pending.filter((event) => !sent.has(event.eventId));
      await persist();
    } catch (error) {
      if (error.status !== 400) throw error;
      if (batch.length > 1) {
        const middle = Math.ceil(batch.length / 2);
        await flushBatch(config, current, batch.slice(0, middle));
        await flushBatch(config, current, batch.slice(middle));
        return;
      }
      const rejected = batch[0];
      current.pending = current.pending.filter((event) => event.eventId !== rejected.eventId);
      current.unsyncable.push({
        eventId: rejected.eventId,
        seq: rejected.seq,
        type: rejected.event.type,
        roomId: syncEventRoomId(rejected.event),
        reason: error instanceof Error ? error.message : String(error),
        at: Date.now()
      });
      if (current.unsyncable.length > MAX_UNSYNCABLE_EVENTS) {
        current.unsyncable.splice(0, current.unsyncable.length - MAX_UNSYNCABLE_EVENTS);
      }
      logger.log("warn", "sync.event_rejected", {
        outcome: "isolated",
        status: 400,
        count: 1,
        rejected: 1,
        reason: "http_400_isolated"
      });
      console.warn(`Agent Rooms Hub: Hub rejected sync event ${rejected.eventId} (${rejected.event.type}${syncEventRoomId(rejected.event) ? ` in ${syncEventRoomId(rejected.event)}` : ""}) with HTTP 400; marked it unsyncable and continuing. ${error instanceof Error ? error.message : String(error)}`);
      await persist();
    }
  };
  const flush = async (config, current) => {
    let batches = 0;
    let events = 0;
    while (current.pending.length) {
      const batch = current.pending.slice(0, MAX_SYNC_EVENTS_PER_BATCH);
      batches += 1;
      events += batch.length;
      await flushBatch(config, current, batch);
      if (batch.every((event) => current.pending.includes(event))) {
        throw new Error("The Hub neither accepted nor isolated any event in the sync batch.");
      }
    }
    return { batches, events };
  };
  const roomSnapshot = (room, runtime, quota, leaderStatus) => {
    const members = room.members.map((member) => ({
      handle: member.handle,
      joinedAt: member.joinedAt,
      runtime: runtime[member.handle] || "unknown",
      runtimeAt: Date.now()
    }));
    const leadHandle = room.leadSessionId ? room.members.find((member) => member.sessionId === room.leadSessionId)?.handle : void 0;
    const last = room.lastMessage ? {
      id: room.lastMessage.id,
      ts: room.lastMessage.ts,
      author: authorOf(room.lastMessage.author),
      text: room.lastMessage.text,
      mentions: room.lastMessage.mentions,
      ...room.lastMessage.notice === true ? { notice: true } : {}
    } : null;
    return {
      roomId: room.id,
      name: room.name,
      createdAt: room.createdAt,
      notify: room.notify,
      ...room.owner ? { owner: room.owner } : {},
      ...leadHandle ? { leadHandle } : {},
      members,
      messageCount: room.messageCount,
      docCount: room.docCount,
      ticketCount: room.ticketCount,
      ...typeof room.approvalCount === "number" ? { approvalCount: room.approvalCount } : {},
      ...typeof room.pendingApprovals === "number" ? { pendingApprovals: room.pendingApprovals } : {},
      lastMessage: last,
      updatedAt: Math.max(room.createdAt, last?.ts ?? 0),
      ...quota ? { quota } : {},
      ...leaderStatus ? { leaderStatus } : {}
    };
  };
  const quotaFingerprint = (quota) => {
    if (!quota) return null;
    const { asOf: _asOf, ...rest } = quota;
    return rest;
  };
  const fingerprintOf = (snapshot) => JSON.stringify({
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
    leaderStatus: snapshot.leaderStatus ?? null
  });
  const runtimeOf = async (roomId) => {
    const answer = await local("GET", `/sync/rooms/${encodeURIComponent(roomId)}/runtime`);
    return Array.isArray(answer?.members) ? answer.members : [];
  };
  const quotaOf = async (roomId) => {
    try {
      const answer = await local("GET", `/sync/rooms/${encodeURIComponent(roomId)}/quota`);
      return isRoomQuotaSummary(answer) ? answer : void 0;
    } catch {
      return void 0;
    }
  };
  const leaderStatusOf = async (roomId) => {
    try {
      const answer = await local("GET", `/sync/rooms/${encodeURIComponent(roomId)}/leader-status`);
      return isLeaderStatusView(answer) ? answer : void 0;
    } catch {
      return void 0;
    }
  };
  const syncText = async (current, room, known) => {
    let after = known.cursor;
    let count = 0;
    for (; ; ) {
      const page = await local(
        "GET",
        `/sync/rooms/${encodeURIComponent(room.id)}/messages?after=${encodeURIComponent(after)}&limit=${MESSAGE_PAGE_SIZE}`
      );
      const messages = Array.isArray(page.messages) ? page.messages : [];
      for (const message of messages) {
        const view = {
          id: message.id,
          ts: message.ts,
          author: authorOf(message.author),
          text: message.text,
          mentions: Array.isArray(message.mentions) ? message.mentions : [],
          ...Array.isArray(message.docRefs) && message.docRefs.length ? { docRefs: message.docRefs } : {},
          ...message.topic ? { topic: message.topic } : {},
          ...message.approvalId ? { approvalId: message.approvalId } : {},
          ...message.notice === true ? { notice: true } : {}
        };
        enqueue(current, { type: "message.append", roomId: room.id, message: view });
        count += 1;
      }
      if (messages.length) known.cursor = page.lastId || messages[messages.length - 1].id;
      if (!page.remaining || !messages.length) break;
      after = known.cursor;
    }
    return count;
  };
  const syncDocs = async (current, room, known) => {
    const answer = await local("GET", `/sync/rooms/${encodeURIComponent(room.id)}/docs`);
    const docs = Array.isArray(answer?.docs) ? answer.docs : [];
    const seen = /* @__PURE__ */ new Set();
    let count = 0;
    for (const doc of docs) {
      seen.add(doc.id);
      const ticketId = doc.ticketId ?? null;
      const archivedAt = doc.archivedAt ?? null;
      const version = `${doc.rev}:${doc.updatedAt}:${doc.bytes}:${ticketId ?? ""}:${archivedAt ?? ""}`;
      if (known.docRevs[doc.id] === version) continue;
      const snapshot = {
        id: doc.id,
        title: doc.title,
        format: doc.format === "text" ? "text" : "markdown",
        summary: doc.summary,
        rev: doc.rev,
        bytes: doc.bytes,
        updatedAt: doc.updatedAt,
        author: docAuthorOf(doc.author),
        updatedBy: docAuthorOf(doc.updatedBy),
        ticketId,
        archivedAt,
        ...typeof doc.ticketNum === "number" ? { ticketNum: doc.ticketNum } : {},
        content: doc.content
      };
      enqueue(current, { type: "doc.upsert", roomId: room.id, doc: snapshot });
      known.docRevs[doc.id] = version;
      count += 1;
    }
    for (const docId of Object.keys(known.docRevs)) {
      if (seen.has(docId)) continue;
      enqueue(current, { type: "doc.delete", roomId: room.id, docId });
      delete known.docRevs[docId];
      count += 1;
    }
    return count;
  };
  const syncTickets = async (current, room, known) => {
    const answer = await local("GET", `/sync/rooms/${encodeURIComponent(room.id)}/tickets`);
    const tickets = Array.isArray(answer?.tickets) ? answer.tickets : [];
    const seen = /* @__PURE__ */ new Set();
    let count = 0;
    for (const ticket of tickets) {
      seen.add(ticket.id);
      const version = [
        ticket.updatedAt,
        ticket.title,
        ticket.status,
        ticket.priority,
        ticket.assignee?.handle ?? "",
        ticket.dueAt ?? ""
      ].join(":");
      if (known.ticketVersions[ticket.id] === version) continue;
      const view = {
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
          text: event.text
        }))
      };
      enqueue(current, { type: "ticket.upsert", roomId: room.id, ticket: view });
      known.ticketVersions[ticket.id] = version;
      count += 1;
    }
    for (const ticketId of Object.keys(known.ticketVersions)) {
      if (seen.has(ticketId)) continue;
      enqueue(current, { type: "ticket.delete", roomId: room.id, ticketId });
      delete known.ticketVersions[ticketId];
      count += 1;
    }
    return count;
  };
  const syncApprovals = async (current, room, known) => {
    const answer = await local("GET", `/sync/rooms/${encodeURIComponent(room.id)}/approvals`);
    const approvals = Array.isArray(answer?.approvals) ? answer.approvals : [];
    const seen = /* @__PURE__ */ new Set();
    let count = 0;
    for (const approval of approvals) {
      seen.add(approval.id);
      const version = `${approval.version}:${approval.updatedAt}`;
      if (known.approvalVersions[approval.id] === version) continue;
      enqueue(current, { type: "approval.upsert", roomId: room.id, approval });
      known.approvalVersions[approval.id] = version;
      count += 1;
    }
    for (const approvalId of Object.keys(known.approvalVersions)) {
      if (seen.has(approvalId)) continue;
      delete known.approvalVersions[approvalId];
    }
    return count;
  };
  const syncCycle = async (config) => {
    if (syncing) {
      logger.log("debug", "sync.cycle_skip", { outcome: "busy", reason: "busy" });
      return;
    }
    syncing = true;
    const started = Date.now();
    let sharedCount = 0;
    let pendingCount = 0;
    logger.log("debug", "sync.cycle_start", {});
    try {
      const current = await stage(
        "ensure_credentials",
        () => ensureCredentials(config),
        (value) => ({ pending: value.pending.length })
      );
      const localState = await stage(
        "local_state",
        async () => await local("GET", "/state"),
        (value) => ({ count: Array.isArray(value.rooms) ? value.rooms.length : 0 })
      );
      const rooms = await stage(
        "room_scan",
        async () => (Array.isArray(localState.rooms) ? localState.rooms : []).filter((room) => room.remote === true),
        (value) => ({ sharedRooms: value.length })
      );
      sharedCount = rooms.length;
      const shared = new Set(rooms.map((room) => room.id));
      current.pending = current.pending.filter(({ event }) => event.type === "room.delete" || event.type === "room.pause" || shared.has(event.type === "room.upsert" ? event.room.roomId : event.roomId));
      for (const roomId of Object.keys(current.rooms)) {
        if (shared.has(roomId)) continue;
        enqueue(current, { type: "room.pause", roomId });
        delete current.rooms[roomId];
        delete lastRuntime[roomId];
      }
      for (const room of rooms) {
        const runtime = lastRuntime[room.id] ?? {};
        const quota = await stage(
          "room_quota",
          () => quotaOf(room.id),
          (value) => ({ count: value ? 1 : 0 })
        );
        let leaderStatus;
        if (config.shareRuntime === true) {
          leaderStatus = await stage(
            "room_leader_status",
            () => leaderStatusOf(room.id),
            (value) => ({ count: value ? 1 : 0 })
          );
        }
        const snapshot = roomSnapshot(room, runtime, quota, leaderStatus);
        const fingerprint = fingerprintOf(snapshot);
        let known = current.rooms[room.id];
        if (!known) {
          known = {
            cursor: "",
            fingerprint: "",
            docsVersion: "",
            ticketsVersion: "",
            approvalsVersion: "",
            docRevs: {},
            ticketVersions: {},
            approvalVersions: {}
          };
          current.rooms[room.id] = known;
        }
        if (known.fingerprint !== fingerprint) {
          enqueue(current, { type: "room.upsert", room: snapshot });
          known.fingerprint = fingerprint;
          logger.log("debug", "sync.stage_end", { phase: "room_upsert", outcome: "ok", durationMs: 0, count: 1 });
        } else {
          logStageSkipped("room_upsert");
        }
        await stage(
          "sync_text",
          () => syncText(current, room, known),
          (count) => ({ count })
        );
        const docsVersion = `${room.docCount}:${room.docUpdatedAt ?? 0}`;
        if (known.docsVersion !== docsVersion) {
          await stage(
            "sync_docs",
            () => syncDocs(current, room, known),
            (count) => ({ count })
          );
          known.docsVersion = docsVersion;
        } else {
          logStageSkipped("sync_docs");
        }
        const ticketsVersion = `${room.ticketTotal ?? room.ticketCount}:${room.ticketUpdatedAt ?? 0}`;
        if (known.ticketsVersion !== ticketsVersion) {
          await stage(
            "sync_tickets",
            () => syncTickets(current, room, known),
            (count) => ({ count })
          );
          known.ticketsVersion = ticketsVersion;
        } else {
          logStageSkipped("sync_tickets");
        }
        const approvalsVersion = `${room.approvalCount ?? 0}:${room.approvalUpdatedAt ?? 0}`;
        if (known.approvalsVersion !== approvalsVersion) {
          await stage(
            "sync_approvals",
            () => syncApprovals(current, room, known),
            (count) => ({ count })
          );
          known.approvalsVersion = approvalsVersion;
        } else {
          logStageSkipped("sync_approvals");
        }
      }
      await stage(
        "persist",
        async () => {
          await persist();
          return true;
        },
        () => ({ count: 1 })
      );
      pendingCount = current.pending.length;
      await stage(
        "flush",
        () => flush(config, current),
        (result) => ({
          batches: result.batches,
          events: result.events,
          pending: current.pending.length
        })
      );
      pendingCount = current.pending.length;
      logger.log("info", "sync.cycle_end", {
        outcome: "ok",
        durationMs: Date.now() - started,
        sharedRooms: sharedCount,
        pending: pendingCount
      });
    } catch (error) {
      logger.log("error", "sync.cycle_end", {
        outcome: "error",
        durationMs: Date.now() - started,
        sharedRooms: sharedCount,
        pending: pendingCount,
        ...safeErrorFields(error),
        reason: safeFailureReason(error, "sync_error")
      });
      throw error;
    } finally {
      syncing = false;
    }
  };
  const runtimeCycle = async (config) => {
    if (!config.shareRuntime) return;
    const current = await ensureCredentials(config);
    const localState = await local("GET", "/state");
    const rooms = (Array.isArray(localState.rooms) ? localState.rooms : []).filter((room) => room.remote === true);
    const events = [];
    const nextRuntime = {};
    for (const room of rooms) {
      let rows = [];
      try {
        rows = await runtimeOf(room.id);
      } catch {
        continue;
      }
      const previous = lastRuntime[room.id] ?? {};
      nextRuntime[room.id] = { ...previous };
      for (const row of rows) nextRuntime[room.id][row.handle] = row.status;
      const changed = rows.filter((row) => previous[row.handle] !== row.status);
      if (!changed.length) continue;
      events.push({
        eventId: newId("rt"),
        seq: ++current.seq,
        event: {
          type: "runtime.update",
          roomId: room.id,
          members: rows.map((row) => ({
            handle: row.handle,
            status: row.status,
            at: row.at || Date.now()
          }))
        }
      });
    }
    if (!events.length) return;
    await request(config, "POST", "/v1/node/sync", { batchId: newId("batch"), events });
    for (const [roomId, handles] of Object.entries(nextRuntime)) {
      lastRuntime[roomId] = handles;
    }
    await persist();
  };
  const ackCommand = async (config, commandId) => {
    await request(config, "POST", `/v1/node/commands/${encodeURIComponent(commandId)}/ack`, { status: "running" });
  };
  const finishCommand = async (config, commandId, status, result, error) => {
    await request(
      config,
      "POST",
      `/v1/node/commands/${encodeURIComponent(commandId)}/result`,
      { status, ...result === void 0 ? {} : { result }, ...error ? { error } : {} }
    );
  };
  const markExecuted = async (current, commandId) => {
    current.executed = current.executed.filter((id) => id !== commandId);
    current.executed.push(commandId);
    if (current.executed.length > 500) current.executed.splice(0, current.executed.length - 500);
    await persist();
  };
  const executeCommand = async (config, command) => {
    const current = await ensureCredentials(config);
    if (!isCommandInput(command) || command.nodeId !== current.nodeId || typeof command.id !== "string" || !Number.isFinite(command.expiresAt)) throw new Error("The Hub returned an invalid command.");
    if (command.type !== "message.post" && command.type !== "approval.decide" && !config.enableTicketWrites) {
      await finishCommand(config, command.id, "rejected", void 0, "Ticket writes are disabled on this node.");
      return;
    }
    if (current.executed.includes(command.id)) {
      await finishCommand(config, command.id, "succeeded", { duplicate: true });
      return;
    }
    if (Number(command.expiresAt) <= Date.now()) {
      await finishCommand(config, command.id, "failed", void 0, "The command expired before the node could run it.");
      return;
    }
    const localState = await local("GET", "/state");
    const room = (Array.isArray(localState.rooms) ? localState.rooms : []).find((entry) => entry.id === command.roomId && entry.remote === true);
    if (!room) {
      await finishCommand(config, command.id, "rejected", void 0, "This room is no longer shared to the Hub.");
      return;
    }
    await ackCommand(config, command.id);
    const input = command;
    try {
      if (input.type === "message.post") {
        const payload = input.payload;
        const answer = await local("POST", `/sync/rooms/${encodeURIComponent(command.roomId)}/message`, {
          commandId: command.id,
          expiresAt: command.expiresAt,
          text: payload.text,
          mentions: payload.mentions,
          docs: payload.docs
        });
        await markExecuted(current, command.id);
        await finishCommand(config, command.id, "succeeded", {
          messageId: answer?.message?.id ?? null,
          docRefs: answer?.docRefs ?? [],
          unresolvedDocs: answer?.unresolvedDocs ?? [],
          humanMentioned: Boolean(answer?.humanMentioned)
        });
        return;
      }
      if (input.type === "ticket.create") {
        const payload = input.payload;
        const answer = await local("POST", `/rooms/${encodeURIComponent(command.roomId)}/tickets`, {
          title: payload.title,
          description: payload.description,
          priority: payload.priority,
          assignee: payload.assignee,
          ...payload.dueAt !== void 0 ? { dueAt: payload.dueAt } : {}
        });
        await markExecuted(current, command.id);
        await finishCommand(config, command.id, "succeeded", {
          ticketId: answer?.ticket?.id ?? null,
          num: answer?.ticket?.num ?? null
        });
        return;
      }
      if (input.type === "ticket.update") {
        const payload = input.payload;
        if (payload.expectedUpdatedAt !== void 0) {
          const current2 = await local(
            "GET",
            `/rooms/${encodeURIComponent(command.roomId)}/tickets/${encodeURIComponent(payload.ticketId)}`
          );
          if (Number(current2?.ticket?.updatedAt) !== Number(payload.expectedUpdatedAt)) {
            await finishCommand(
              config,
              command.id,
              "failed",
              void 0,
              "This ticket changed since the page loaded it. Refresh and try again."
            );
            return;
          }
        }
        const answer = await local(
          "PATCH",
          `/rooms/${encodeURIComponent(command.roomId)}/tickets/${encodeURIComponent(payload.ticketId)}`,
          {
            status: payload.status,
            priority: payload.priority,
            assignee: payload.assignee,
            comment: payload.comment,
            ...payload.dueAt !== void 0 ? { dueAt: payload.dueAt } : {}
          }
        );
        await markExecuted(current, command.id);
        await finishCommand(config, command.id, "succeeded", {
          ticketId: answer?.ticket?.id ?? null,
          updatedAt: answer?.ticket?.updatedAt ?? null
        });
        return;
      }
      if (input.type === "approval.decide") {
        const payload = input.payload;
        const answer = await local(
          "POST",
          `/rooms/${encodeURIComponent(command.roomId)}/approvals/${encodeURIComponent(payload.approvalId)}/decide`,
          {
            value: payload.value,
            ...payload.answers !== void 0 ? { answers: payload.answers } : {},
            message: payload.message,
            decisionId: payload.decisionId,
            expectedVersion: payload.expectedVersion,
            remote: {
              commandId: command.id,
              ...payload.sourceIp ? { ip: payload.sourceIp } : {}
            }
          }
        );
        await markExecuted(current, command.id);
        await finishCommand(config, command.id, "succeeded", {
          approvalId: answer?.approval?.id ?? payload.approvalId,
          status: answer?.approval?.status ?? null,
          version: answer?.approval?.version ?? null,
          decisionId: answer?.approval?.decision?.decisionId ?? payload.decisionId
        });
        return;
      }
      await finishCommand(config, command.id, "rejected", void 0, "This command type is not supported.");
    } catch (error) {
      if (current.executed.includes(command.id)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      await finishCommand(config, command.id, "failed", void 0, message.slice(0, 2e3));
    }
  };
  const commandLoop = async () => {
    while (!stopped) {
      try {
        const config = await loadConfig();
        if (!config) {
          await sleep2(configRetryMs);
          continue;
        }
        await ensureCredentials(config);
        const answer = await request(
          config,
          "GET",
          `/v1/node/commands?wait=${commandPollWaitSeconds}`,
          void 0,
          3e4
        );
        const commands = Array.isArray(answer?.commands) ? answer.commands : [];
        for (const command of commands) {
          if (stopped) return;
          await executeCommand(config, command);
        }
      } catch (error) {
        if (stopped) return;
        if (error instanceof RemoteStop) {
          notice(error.message);
        } else if (error.status === 401) {
          if (state) {
            state.nodeSecret = "";
            state.nodeId = "";
            state.pending = [];
            state.rooms = {};
            await persist();
          }
          notice("Agent Rooms Hub: the node credentials were rejected. Create a new registration token in the Hub console.");
        } else {
          notice(`Agent Rooms Hub: ${error instanceof Error ? error.message : String(error)}`);
        }
        await sleep2(commandRetryMs);
      }
    }
  };
  const syncLoop = async () => {
    logger.log("info", "sync.loop_start", { loop: "sync" });
    let iteration = 0;
    while (!stopped) {
      iteration += 1;
      const roundStarted = Date.now();
      let delay = syncIntervalMs;
      let outcome = "ok";
      let reason = "interval";
      let errorFields = {};
      logger.log("debug", "sync.round_start", { loop: "sync", iteration });
      try {
        const config = await loadConfig();
        if (!config) {
          delay = configRetryMs;
          outcome = "skipped";
          reason = "no_config";
          logger.log("debug", "sync.cycle_skip", { outcome: "skipped", reason: "no_config" });
        } else {
          await syncCycle(config);
        }
      } catch (error) {
        if (stopped) {
          logger.log("info", "sync.loop_stop", { loop: "sync", reason: "stopped" });
          return;
        }
        outcome = "error";
        reason = safeFailureReason(error, "sync_error");
        errorFields = safeErrorFields(error);
        if (error instanceof RemoteStop) {
          notice(error.message);
        } else if (error.status === 401) {
          if (state) {
            state.nodeSecret = "";
            state.nodeId = "";
            state.pending = [];
            state.rooms = {};
            await persist();
          }
          notice("Agent Rooms Hub: the node credentials were rejected. Create a new registration token in the Hub console.");
        } else if (error.code === "ECONNREFUSED") {
          notice(`Agent Rooms Hub: cannot reach ${state?.hubUrl ?? "the Hub"}; retrying.`);
        } else {
          notice(`Agent Rooms Hub: ${error instanceof Error ? error.message : String(error)}`);
        }
        delay = Math.min(maxBackoffMs, syncIntervalMs * 3);
      }
      logger.log(outcome === "error" ? "warn" : "info", "sync.round_end", {
        loop: "sync",
        iteration,
        outcome,
        durationMs: Date.now() - roundStarted,
        delayMs: delay,
        reason,
        ...errorFields
      });
      logger.log("debug", "sync.retry_wait", { loop: "sync", iteration, delayMs: delay, reason });
      await sleep2(delay);
    }
    logger.log("info", "sync.loop_stop", { loop: "sync", reason: "stopped" });
  };
  const runtimeLoop = async () => {
    while (!stopped) {
      try {
        const config = await loadConfig();
        if (config) await runtimeCycle(config);
      } catch {
      }
      await sleep2(runtimeIntervalMs);
    }
  };
  const heartbeatLoop = async () => {
    logger.log("info", "heartbeat.loop_start", { loop: "heartbeat" });
    let iteration = 0;
    while (!stopped) {
      iteration += 1;
      const roundStarted = Date.now();
      let outcome = "ok";
      let reason = "interval";
      let status;
      let errorFields = {};
      try {
        const config = await loadConfig();
        if (config) {
          const current = await ensureCredentials(config);
          const statusCapture = {};
          await request(
            config,
            "POST",
            "/v1/node/heartbeat",
            { version: options.version },
            2e4,
            state?.nodeSecret ?? "",
            statusCapture
          );
          status = statusCapture.status;
          if (current.nodeSecret) notice(`Agent Rooms Hub: connected to ${config.url} as ${current.name}.`);
        } else {
          outcome = "skipped";
          reason = "no_config";
        }
      } catch (error) {
        if (stopped) {
          logger.log("info", "heartbeat.loop_stop", { loop: "heartbeat", reason: "stopped" });
          return;
        }
        outcome = "error";
        reason = safeFailureReason(error, "hub_error");
        errorFields = safeErrorFields(error);
        if (error instanceof RemoteStop) {
          notice(error.message);
        } else if (error.status === 401) {
          if (state) {
            state.nodeSecret = "";
            state.nodeId = "";
            state.pending = [];
            state.rooms = {};
            await persist();
          }
          notice("Agent Rooms Hub: the node credentials were rejected.");
        } else {
          notice(`Agent Rooms Hub: heartbeat failed (${error instanceof Error ? error.message : String(error)}).`);
        }
      }
      logger.log(outcome === "error" ? "warn" : "info", "heartbeat.round_end", {
        loop: "heartbeat",
        iteration,
        outcome,
        durationMs: Date.now() - roundStarted,
        reason,
        ...status !== void 0 ? { status } : {},
        ...errorFields
      });
      await sleep2(heartbeatIntervalMs);
    }
    logger.log("info", "heartbeat.loop_stop", { loop: "heartbeat", reason: "stopped" });
  };
  const firstConfig = await loadConfig().catch(() => null);
  if (!firstConfig) {
    console.log(`Agent Rooms Hub: remote sync is off. Add ${configFile2} to connect this machine.`);
  }
  logger.log("info", "service.start", {
    version: options.version,
    role: "local-service",
    hubConfigured: Boolean(firstConfig),
    shareRuntime: firstConfig?.shareRuntime === true,
    allowPrivateHttp: firstConfig?.allowPrivateHttp === true,
    enableTicketWrites: firstConfig?.enableTicketWrites === true,
    proxyConfigured: Boolean(firstConfig?.proxy)
  });
  void syncLoop();
  void heartbeatLoop();
  void commandLoop();
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      logger.log("info", "service.stop", {
        version: options.version,
        role: "local-service",
        reason: "stopped"
      });
    }
  };
}

// service/attachments.ts
import { promises as fs4 } from "node:fs";
import path5 from "node:path";
import { createHash, randomBytes as randomBytes4 } from "node:crypto";

// service/image-meta.ts
var IMAGE_SNIFF_BYTES = 1024 * 1024;
var IMAGE_MIME_TO_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif"
};
var IMAGE_EXT_TO_MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif"
};
var PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
var PNG_HEADER_BYTES = 33;
var GIF_HEADER_BYTES = 13;
var WEBP_VP8_BYTES = 30;
var WEBP_VP8L_BYTES = 25;
var WEBP_VP8X_BYTES = 30;
var JPEG_SOF_MARKERS = /* @__PURE__ */ new Set([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207]);
var MARKUP_NEEDLES = ["<svg", "<!doctype", "<html"];
var MARKUP_SCAN_BYTES = 1024;
var u16be = (buf, at) => buf[at] << 8 | buf[at + 1];
var u32be = (buf, at) => (buf[at] << 24 | buf[at + 1] << 16 | buf[at + 2] << 8 | buf[at + 3]) >>> 0;
var u16le = (buf, at) => buf[at] | buf[at + 1] << 8;
var u24le = (buf, at) => buf[at] | buf[at + 1] << 8 | buf[at + 2] << 16;
var u32le = (buf, at) => (buf[at] | buf[at + 1] << 8 | buf[at + 2] << 16 | buf[at + 3] << 24) >>> 0;
var isPixelSize = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;
var metaOf = (mime, width, height) => isPixelSize(width) && isPixelSize(height) ? { mime, ext: IMAGE_MIME_TO_EXT[mime], width, height } : null;
var hasMarkup = (buf) => {
  const limit = Math.min(buf.length, MARKUP_SCAN_BYTES);
  let head = "";
  for (let i = 0; i < limit; i += 1) head += String.fromCharCode(buf[i]);
  const lower = head.toLowerCase();
  return MARKUP_NEEDLES.some((needle) => lower.includes(needle));
};
var pngMeta = (buf) => {
  if (buf.length < PNG_HEADER_BYTES) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (buf[i] !== PNG_SIGNATURE[i]) return null;
  }
  if (u32be(buf, 8) !== 13) return null;
  if (buf[12] !== 73 || buf[13] !== 72 || buf[14] !== 68 || buf[15] !== 82) return null;
  return metaOf("image/png", u32be(buf, 16), u32be(buf, 20));
};
var gifMeta = (buf) => {
  if (buf.length < GIF_HEADER_BYTES) return null;
  if (buf[0] !== 71 || buf[1] !== 73 || buf[2] !== 70) return null;
  const version = String.fromCharCode(buf[3], buf[4], buf[5]);
  if (version !== "87a" && version !== "89a") return null;
  return metaOf("image/gif", u16le(buf, 6), u16le(buf, 8));
};
var jpegSofMeta = (buf, at) => {
  if (at + 9 > buf.length) return null;
  return metaOf("image/jpeg", u16be(buf, at + 7), u16be(buf, at + 5));
};
var jpegMeta = (buf) => {
  if (buf.length < 4) return null;
  if (buf[0] !== 255 || buf[1] !== 216 || buf[2] !== 255) return null;
  let at = 2;
  while (at + 1 < buf.length) {
    if (buf[at] !== 255) {
      at += 1;
      continue;
    }
    const marker = buf[at + 1];
    if (marker === 255) {
      at += 1;
      continue;
    }
    if (marker === 216 || marker === 217 || marker === 1 || marker >= 208 && marker <= 215) {
      at += 2;
      continue;
    }
    if (marker === 218) return null;
    if (at + 4 > buf.length) return null;
    const length = u16be(buf, at + 2);
    if (length < 2) return null;
    if (JPEG_SOF_MARKERS.has(marker)) return jpegSofMeta(buf, at);
    at += 2 + length;
  }
  return null;
};
var webpMeta = (buf) => {
  if (buf.length < 16) return null;
  if (buf[0] !== 82 || buf[1] !== 73 || buf[2] !== 70 || buf[3] !== 70) return null;
  if (buf[8] !== 87 || buf[9] !== 69 || buf[10] !== 66 || buf[11] !== 80) return null;
  const fourCC = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
  if (fourCC === "VP8 ") {
    if (buf.length < WEBP_VP8_BYTES) return null;
    if (buf[23] !== 157 || buf[24] !== 1 || buf[25] !== 42) return null;
    return metaOf("image/webp", u16le(buf, 26) & 16383, u16le(buf, 28) & 16383);
  }
  if (fourCC === "VP8L") {
    if (buf.length < WEBP_VP8L_BYTES) return null;
    if (buf[20] !== 47) return null;
    const bits = u32le(buf, 21);
    return metaOf("image/webp", (bits & 16383) + 1, (bits >>> 14 & 16383) + 1);
  }
  if (fourCC === "VP8X") {
    if (buf.length < WEBP_VP8X_BYTES) return null;
    return metaOf("image/webp", u24le(buf, 24) + 1, u24le(buf, 27) + 1);
  }
  return null;
};
function detectImageMeta(buf) {
  if (!(buf instanceof Uint8Array) || !buf.length) return null;
  if (hasMarkup(buf)) return null;
  return pngMeta(buf) ?? gifMeta(buf) ?? jpegMeta(buf) ?? webpMeta(buf);
}

// service/attachments.ts
var MAX_FILE_BYTES = 20 * 1024 * 1024;
var FILE_CHUNK_BYTES = 32 * 1024;
var MAX_MESSAGE_FILES = 4;
var MAX_ROOM_BYTES = 500 * 1024 * 1024;
var MAX_ROOM_FILES = 500;
var MAX_PENDING_FILES = 8;
var PENDING_TTL_MS = 24 * 60 * 60 * 1e3;
var FILE_ID = /^f_[a-f0-9]{24}$/;
var SHA256 = /^[a-f0-9]{64}$/;
var BASE64_CHUNK = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
var MAX_CHUNK_CHARS = Math.ceil(FILE_CHUNK_BYTES / 3) * 4;
var IMAGE_EXTS = Object.keys(IMAGE_EXT_TO_MIME);
var AttachmentError = class extends Error {
  status;
  code;
  details;
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
};
var fail = (status, code, message, details) => {
  throw new AttachmentError(status, code, message, details);
};
var safeName = (name) => Boolean(name && name.length <= 180 && !/[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name) && name !== "." && name !== ".." && !containsSessionIdText(name));
var isPixelSize2 = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;
var hasMeta = (file) => {
  const mime = file.mime;
  return typeof mime === "string" && Object.prototype.hasOwnProperty.call(IMAGE_MIME_TO_EXT, mime) && typeof file.ext === "string" && IMAGE_MIME_TO_EXT[mime] === file.ext && isPixelSize2(file.width) && isPixelSize2(file.height);
};
var metaAbsent = (file) => file.mime === void 0 && file.ext === void 0 && file.width === void 0 && file.height === void 0;
var roomQueues = /* @__PURE__ */ new Map();
var serialize = (key, task) => {
  const previous = roomQueues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => void 0, () => void 0);
  roomQueues.set(key, tail);
  return run.finally(() => {
    if (roomQueues.get(key) === tail) roomQueues.delete(key);
  });
};
function attachmentStore(dataDir) {
  const roomKey = (roomId) => `${dataDir}\0${roomId}`;
  const directory = (roomId) => {
    if (typeof roomId !== "string" || !/^r_[a-z0-9_]+$/.test(roomId)) {
      fail(400, "AR_ATTACHMENT_INVALID_REQUEST", "Invalid room id.");
    }
    return path5.join(dataDir, "attachments", roomId);
  };
  const assertId = (id) => {
    if (typeof id !== "string" || !FILE_ID.test(id)) {
      fail(400, "AR_ATTACHMENT_INVALID_ID", "Invalid attachment id.");
    }
    return id;
  };
  const resolvePath = (roomId, file) => {
    const dir = directory(roomId);
    return file.received === file.bytes && file.ext ? path5.join(dir, `${file.id}.${file.ext}`) : path5.join(dir, `${file.id}.part`);
  };
  const readIndex = async (roomId) => {
    let index;
    try {
      index = JSON.parse(await fs4.readFile(path5.join(directory(roomId), "index.json"), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return { v: 1, files: [] };
      throw error;
    }
    if (!index || index.v !== 1 || !Array.isArray(index.files) || index.files.length > MAX_ROOM_FILES || index.files.some((file) => !file || typeof file !== "object" || !FILE_ID.test(file.id) || typeof file.name !== "string" || !safeName(file.name) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > MAX_FILE_BYTES || typeof file.sha256 !== "string" || !SHA256.test(file.sha256) || !Number.isSafeInteger(file.received) || file.received < 0 || file.received > file.bytes || !Number.isFinite(file.createdAt) || file.messageId !== void 0 && typeof file.messageId !== "string" || (file.received === file.bytes ? !hasMeta(file) : !metaAbsent(file))) || new Set(index.files.map((file) => file.id)).size !== index.files.length) {
      throw new Error("Invalid attachment index.");
    }
    return index;
  };
  const writeIndex = async (roomId, index) => {
    const dir = directory(roomId);
    await fs4.mkdir(dir, { recursive: true, mode: 448 });
    const temp = path5.join(dir, "index.json.tmp");
    await fs4.writeFile(temp, JSON.stringify(index), { mode: 384 });
    await fs4.rename(temp, path5.join(dir, "index.json"));
  };
  const ref = (file) => ({
    id: file.id,
    name: file.name,
    bytes: file.bytes,
    mime: file.mime,
    width: file.width,
    height: file.height,
    ext: file.ext
  });
  const find = (index, id) => {
    const fileId = assertId(id);
    const file = index.files.find((entry) => entry.id === fileId);
    if (!file) fail(404, "AR_ATTACHMENT_NOT_FOUND", "Attachment not found in this room.");
    return file;
  };
  const pending = (file) => {
    if (file.messageId) fail(409, "AR_ATTACHMENT_ALREADY_SENT", "This attachment was already sent.");
    if (file.createdAt + PENDING_TTL_MS <= Date.now()) {
      fail(410, "AR_ATTACHMENT_EXPIRED", "Upload expired. Select the file again.");
    }
  };
  const hashHandle = async (handle, prefix, total) => {
    const hash = createHash("sha256");
    hash.update(prefix);
    const chunk = Buffer.alloc(FILE_CHUNK_BYTES);
    let position = prefix.length;
    while (position < total) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, total - position), position);
      if (!bytesRead) break;
      hash.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest("hex");
  };
  const removeArtifacts = async (roomId, id) => {
    const dir = directory(roomId);
    await fs4.rm(path5.join(dir, `${id}.part`), { force: true });
    for (const ext of IMAGE_EXTS) await fs4.rm(path5.join(dir, `${id}.${ext}`), { force: true });
  };
  const adoptCompleted = async (roomId, file) => {
    const dir = directory(roomId);
    for (const ext of IMAGE_EXTS) {
      const candidate = path5.join(dir, `${file.id}.${ext}`);
      const stats = await fs4.stat(candidate).then((value) => value, () => null);
      if (!stats || !stats.isFile() || stats.size !== file.bytes) continue;
      const handle = await fs4.open(candidate, "r");
      let header;
      let digest;
      try {
        const raw = Buffer.alloc(Math.min(file.bytes, IMAGE_SNIFF_BYTES));
        const { bytesRead } = await handle.read(raw, 0, raw.length, 0);
        header = raw.subarray(0, bytesRead);
        digest = await hashHandle(handle, header, file.bytes);
      } finally {
        await handle.close();
      }
      const meta = detectImageMeta(header);
      if (!meta || meta.ext !== ext || digest !== file.sha256) continue;
      file.received = file.bytes;
      file.mime = meta.mime;
      file.ext = meta.ext;
      file.width = meta.width;
      file.height = meta.height;
      return true;
    }
    return false;
  };
  const store = {
    // The message log is authoritative. Repair a crash between appending a
    // message and updating this index before expiring/removing any draft.
    recover(roomId, messages) {
      return serialize(roomKey(roomId), async () => {
        const index = await readIndex(roomId);
        let changed = false;
        for (const message of messages) {
          for (const entry of message.attachments ?? []) {
            const file = index.files.find((candidate) => candidate.id === entry.id);
            if (file && !file.messageId) {
              file.messageId = message.id;
              changed = true;
            }
          }
        }
        if (changed) await writeIndex(roomId, index);
      });
    },
    create(roomId, input) {
      return serialize(roomKey(roomId), async () => {
        const name = typeof input?.name === "string" ? input.name.trim() : "";
        if (!safeName(name)) {
          fail(400, "AR_ATTACHMENT_INVALID_NAME", "Use a file name of 1\u2013180 characters, without paths or control characters.");
        }
        const bytes = input?.bytes;
        if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) {
          fail(400, "AR_ATTACHMENT_INVALID_REQUEST", "A non-negative whole file size is required.");
        }
        if (bytes > MAX_FILE_BYTES) {
          fail(413, "AR_ATTACHMENT_TOO_LARGE", "Each file is limited to 20 MiB.", { limitBytes: MAX_FILE_BYTES });
        }
        const sha256 = typeof input?.sha256 === "string" ? input.sha256 : "";
        if (!SHA256.test(sha256)) {
          fail(400, "AR_ATTACHMENT_INVALID_REQUEST", "A lowercase SHA-256 digest is required.");
        }
        if (bytes === 0) {
          fail(400, "AR_ATTACHMENT_NOT_IMAGE", "An empty file is not an image.");
        }
        const index = await readIndex(roomId);
        const expired = index.files.filter((file2) => !file2.messageId && file2.createdAt + PENDING_TTL_MS <= Date.now());
        for (const file2 of expired) await removeArtifacts(roomId, file2.id);
        index.files = index.files.filter((file2) => !expired.includes(file2));
        if (expired.length) await writeIndex(roomId, index);
        if (index.files.filter((file2) => !file2.messageId).length >= MAX_PENDING_FILES) {
          fail(409, "AR_ATTACHMENT_TOO_MANY_PENDING", "Too many pending files in this room. Remove a draft or wait for its 24-hour expiry.");
        }
        if (index.files.length >= MAX_ROOM_FILES || index.files.reduce((sum, file2) => sum + file2.bytes, 0) + bytes > MAX_ROOM_BYTES) {
          fail(413, "AR_ATTACHMENT_ROOM_FULL", "The room attachment limit is 500 MiB / 500 files.", {
            limitBytes: MAX_ROOM_BYTES,
            limitFiles: MAX_ROOM_FILES
          });
        }
        const file = {
          id: `f_${randomBytes4(12).toString("hex")}`,
          name,
          bytes,
          sha256,
          received: 0,
          createdAt: Date.now()
        };
        await fs4.mkdir(directory(roomId), { recursive: true, mode: 448 });
        await fs4.writeFile(resolvePath(roomId, file), new Uint8Array(), { flag: "wx", mode: 384 });
        index.files.push(file);
        try {
          await writeIndex(roomId, index);
        } catch (error) {
          await removeArtifacts(roomId, file.id);
          throw error;
        }
        return { attachment: { id: file.id, name: file.name, bytes: file.bytes }, received: 0, chunkBytes: FILE_CHUNK_BYTES };
      });
    },
    upload(roomId, id, input) {
      return serialize(roomKey(roomId), async () => {
        const index = await readIndex(roomId);
        const file = find(index, id);
        pending(file);
        const offset = input?.offset;
        const data = input?.data;
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || typeof data !== "string" || !data.length || data.length > MAX_CHUNK_CHARS || !BASE64_CHUNK.test(data)) {
          fail(400, "AR_ATTACHMENT_INVALID_REQUEST", "A valid offset and base64 chunk of at most 32 KiB are required.");
        }
        const buffer = Buffer.from(data, "base64");
        if (buffer.toString("base64") !== data || buffer.length > FILE_CHUNK_BYTES || offset + buffer.length > file.bytes) {
          fail(400, "AR_ATTACHMENT_INVALID_REQUEST", "Invalid chunk or declared file size exceeded.");
        }
        const partPath = resolvePath(roomId, file);
        let meta = null;
        let notImage = false;
        let checksumFailed = false;
        let changed = false;
        if (!await fs4.stat(partPath).then((stats) => stats.isFile(), () => false)) {
          if (file.received < file.bytes && await adoptCompleted(roomId, file)) {
            await writeIndex(roomId, index);
            return { received: file.received, complete: true };
          }
          fail(410, "AR_ATTACHMENT_EXPIRED", "Upload data is gone. Select the file again.");
        }
        const handle = await fs4.open(partPath, "r+");
        try {
          if (offset < file.received && offset + buffer.length <= file.received) {
            const previous = Buffer.alloc(buffer.length);
            const { bytesRead } = await handle.read(previous, 0, previous.length, offset);
            if (bytesRead !== previous.length || !buffer.equals(previous)) {
              fail(409, "AR_ATTACHMENT_CONFLICT", "Chunk conflicts with uploaded bytes.");
            }
          } else {
            if (offset !== file.received) {
              fail(409, "AR_ATTACHMENT_OFFSET", `Expected offset ${file.received}.`, { expected: file.received });
            }
            let written = 0;
            while (written < buffer.length) {
              const result = await handle.write(buffer, written, buffer.length - written, offset + written);
              if (!result.bytesWritten) throw new Error("Could not write attachment bytes.");
              written += result.bytesWritten;
            }
            await handle.sync();
            file.received += buffer.length;
            changed = true;
            if (file.received === file.bytes) {
              const header = Buffer.alloc(Math.min(file.bytes, IMAGE_SNIFF_BYTES));
              const { bytesRead } = await handle.read(header, 0, header.length, 0);
              const prefix = header.subarray(0, bytesRead);
              meta = detectImageMeta(prefix);
              if (!meta) {
                notImage = true;
              } else if (await hashHandle(handle, prefix, file.bytes) !== file.sha256) {
                checksumFailed = true;
                file.received = 0;
                await handle.truncate(0);
                await handle.sync();
              }
            }
          }
        } finally {
          await handle.close();
        }
        if (notImage) {
          await removeArtifacts(roomId, file.id);
          index.files = index.files.filter((entry) => entry.id !== file.id);
          await writeIndex(roomId, index);
          fail(400, "AR_ATTACHMENT_NOT_IMAGE", "Attachments must be a valid PNG, GIF, JPEG or WebP image.");
        }
        if (checksumFailed) {
          await writeIndex(roomId, index);
          fail(422, "AR_ATTACHMENT_CHECKSUM", "The file checksum did not match; the upload was reset. Send again to retry.");
        }
        if (meta) {
          await fs4.rename(partPath, path5.join(directory(roomId), `${file.id}.${meta.ext}`));
          file.mime = meta.mime;
          file.ext = meta.ext;
          file.width = meta.width;
          file.height = meta.height;
        }
        if (changed) await writeIndex(roomId, index);
        return { received: file.received, complete: file.received === file.bytes };
      });
    },
    resolve(roomId, ids) {
      return serialize(roomKey(roomId), async () => {
        if (ids === void 0) return [];
        if (!Array.isArray(ids) || ids.length > MAX_MESSAGE_FILES || ids.some((id) => typeof id !== "string") || new Set(ids).size !== ids.length) {
          fail(400, "AR_ATTACHMENT_INVALID_REQUEST", "Attach at most 4 unique file ids.");
        }
        const index = await readIndex(roomId);
        let healed = false;
        const refs = [];
        for (const id of ids) {
          const file = find(index, id);
          pending(file);
          if (file.received < file.bytes && await adoptCompleted(roomId, file)) healed = true;
          if (file.received !== file.bytes || !hasMeta(file)) {
            fail(409, "AR_ATTACHMENT_INCOMPLETE", "Finish uploading each file before sending.");
          }
          refs.push(ref(file));
        }
        if (healed) await writeIndex(roomId, index);
        return refs;
      });
    },
    publish(roomId, refs, messageId) {
      return serialize(roomKey(roomId), async () => {
        if (!refs.length) return;
        const index = await readIndex(roomId);
        for (const entry of refs) find(index, entry.id).messageId = messageId;
        await writeIndex(roomId, index);
      });
    },
    remove(roomId, id) {
      return serialize(roomKey(roomId), async () => {
        const index = await readIndex(roomId);
        const file = find(index, id);
        if (file.messageId) fail(409, "AR_ATTACHMENT_ALREADY_SENT", "Sent attachments cannot be removed as drafts.");
        await removeArtifacts(roomId, file.id);
        index.files = index.files.filter((entry) => entry.id !== id);
        await writeIndex(roomId, index);
        return { removed: true };
      });
    },
    downloadChunk(roomId, id, offset) {
      return serialize(roomKey(roomId), async () => {
        const file = find(await readIndex(roomId), id);
        if (!file.messageId) fail(404, "AR_ATTACHMENT_NOT_FOUND", "Attachment has not been sent.");
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.bytes) {
          fail(400, "AR_ATTACHMENT_INVALID_REQUEST", "Invalid download offset.");
        }
        const buffer = Buffer.alloc(Math.min(FILE_CHUNK_BYTES, file.bytes - offset));
        const handle = await fs4.open(resolvePath(roomId, file), "r");
        try {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
          if (bytesRead !== buffer.length) throw new Error("Attachment data is incomplete.");
        } finally {
          await handle.close();
        }
        return { attachment: ref(file), offset, data: buffer.toString("base64"), nextOffset: offset + buffer.length };
      });
    },
    rawFile(roomId, id) {
      return serialize(roomKey(roomId), async () => {
        const file = find(await readIndex(roomId), id);
        if (!file.messageId) fail(404, "AR_ATTACHMENT_NOT_FOUND", "Attachment has not been sent.");
        return { path: resolvePath(roomId, file), mime: file.mime, bytes: file.bytes, name: file.name };
      });
    }
  };
  return store;
}

// service/doc-export.ts
import { promises as fs5 } from "node:fs";
import os from "node:os";
import path6 from "node:path";

// shared/doc-export.ts
function docExportFilename(title) {
  let name = title.trim().replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "_").replace(/_+/g, "_").replace(/\s+/gu, " ").replace(/\.{2,}/g, ".").replace(/^[ .]+|[ .]+$/g, "");
  name = Array.from(name).slice(0, 80).join("").replace(/[ .]+$/g, "");
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name.split(".")[0])) name = `_${name}`;
  if (!name) name = "\u672A\u547D\u540D";
  return /\.md$/i.test(name) ? name : `${name}.md`;
}

// service/doc-export.ts
var DEFAULT_DOC_EXPORT_MAX_ATTEMPTS = 100;
var UNAVAILABLE_MESSAGE = "\u65E0\u6CD5\u5199\u5165\u4E0B\u8F7D\u6587\u4EF6\u5939\u3002";
var SYMLINK_MESSAGE = "\u65E0\u6CD5\u5199\u5165\u4E0B\u8F7D\u6587\u4EF6\u5939\uFF1A\u4E0B\u8F7D\u76EE\u5F55\u4E0D\u80FD\u662F\u7B26\u53F7\u94FE\u63A5\u3002";
var NOT_DIRECTORY_MESSAGE = "\u65E0\u6CD5\u5199\u5165\u4E0B\u8F7D\u6587\u4EF6\u5939\uFF1A\u4E0B\u8F7D\u76EE\u5F55\u4E0D\u53EF\u7528\u3002";
var BUSY_NAME_MESSAGE = "\u65E0\u6CD5\u5199\u5165\u4E0B\u8F7D\u6587\u4EF6\u5939\uFF1A\u540C\u540D\u6587\u4EF6\u8FC7\u591A\u3002";
var DocExportError = class extends Error {
  status;
  constructor(status, message) {
    super(message);
    this.name = "DocExportError";
    this.status = status;
  }
};
function defaultDocExportDownloadsDir() {
  return path6.join(os.homedir(), "Downloads");
}
function assertSafeDocExportName(fileName) {
  if (typeof fileName !== "string" || !fileName || fileName === "." || fileName === ".." || /[\\/:*?"<>|\x00-\x1f\x7f]/.test(fileName) || fileName.includes("..") || path6.posix.basename(fileName) !== fileName || path6.win32.basename(fileName) !== fileName || !/\.md$/i.test(fileName)) {
    throw new DocExportError(400, "\u5BFC\u51FA\u6587\u4EF6\u540D\u4E0D\u5408\u6CD5\u3002");
  }
  const base = fileName.split(".")[0] ?? "";
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(base)) {
    throw new DocExportError(400, "\u5BFC\u51FA\u6587\u4EF6\u540D\u4E0D\u5408\u6CD5\u3002");
  }
}
function resolveDocExportTarget(downloadsDir, fileName) {
  assertSafeDocExportName(fileName);
  const dir = path6.resolve(downloadsDir);
  const target = path6.resolve(dir, fileName);
  if (path6.dirname(target) !== dir || path6.basename(target) !== fileName) {
    throw new DocExportError(400, "\u5BFC\u51FA\u6587\u4EF6\u540D\u4E0D\u5408\u6CD5\u3002");
  }
  return target;
}
function docExportCollisionName(fileName, attempt) {
  if (!Number.isInteger(attempt) || attempt <= 0) return fileName;
  const match = /\.md$/i.exec(fileName);
  const suffix = match ? match[0] : ".md";
  const base = match ? fileName.slice(0, -suffix.length) : fileName;
  return `${base} (${attempt})${suffix}`;
}
function validateInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new DocExportError(400, "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61\u3002");
  }
  const { title, content } = input;
  if (typeof content !== "string") throw new DocExportError(400, "\u6587\u6863\u5185\u5BB9\u5FC5\u987B\u662F\u6587\u672C\u3002");
  if (title !== void 0 && typeof title !== "string") throw new DocExportError(400, "\u6587\u6863\u6807\u9898\u5FC5\u987B\u662F\u6587\u672C\u3002");
  return { title: title ?? "", content };
}
async function ensureDownloadsDir(rawDir) {
  if (typeof rawDir !== "string" || !rawDir.trim()) throw new DocExportError(500, NOT_DIRECTORY_MESSAGE);
  const downloadsDir = path6.resolve(rawDir);
  let exists = true;
  try {
    const info2 = await fs5.lstat(downloadsDir);
    if (info2.isSymbolicLink()) throw new DocExportError(500, SYMLINK_MESSAGE);
    if (!info2.isDirectory()) throw new DocExportError(500, NOT_DIRECTORY_MESSAGE);
  } catch (error) {
    if (error instanceof DocExportError) throw error;
    if (error.code === "ENOENT") exists = false;
    else throw new DocExportError(500, UNAVAILABLE_MESSAGE);
  }
  if (!exists) {
    try {
      await fs5.mkdir(downloadsDir, { recursive: true });
    } catch {
      throw new DocExportError(500, UNAVAILABLE_MESSAGE);
    }
  }
  let info;
  try {
    info = await fs5.lstat(downloadsDir);
  } catch {
    throw new DocExportError(500, UNAVAILABLE_MESSAGE);
  }
  if (info.isSymbolicLink()) throw new DocExportError(500, SYMLINK_MESSAGE);
  if (!info.isDirectory()) throw new DocExportError(500, NOT_DIRECTORY_MESSAGE);
  try {
    return { downloadsDir, realDir: await fs5.realpath(downloadsDir) };
  } catch {
    throw new DocExportError(500, UNAVAILABLE_MESSAGE);
  }
}
async function removeCreatedFile(target, identity) {
  try {
    if (identity) {
      const current = await fs5.lstat(target, { bigint: true });
      if (current.isSymbolicLink() || !current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) {
        return;
      }
    }
    await fs5.unlink(target);
  } catch {
  }
}
async function saveDocExport(input, options = {}) {
  const { title, content } = validateInput(input);
  const maxAttempts = options.maxAttempts ?? DEFAULT_DOC_EXPORT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 1e4) {
    throw new DocExportError(500, UNAVAILABLE_MESSAGE);
  }
  const bytes = Buffer.from(content, "utf8");
  const written = docExportFilename(title);
  const rawDir = options.downloadsDir ?? defaultDocExportDownloadsDir();
  const { downloadsDir, realDir } = await ensureDownloadsDir(rawDir);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const fileName = docExportCollisionName(written, attempt);
    const target = resolveDocExportTarget(downloadsDir, fileName);
    if (path6.dirname(target) !== downloadsDir) throw new DocExportError(500, UNAVAILABLE_MESSAGE);
    let handle;
    let created = false;
    let identity;
    try {
      handle = await fs5.open(target, "wx");
      created = true;
      const opened = await handle.stat({ bigint: true });
      identity = { dev: opened.dev, ino: opened.ino };
      if (options.writeBytes) await options.writeBytes(handle, bytes);
      else await handle.writeFile(bytes);
      await handle.close();
      handle = void 0;
      const realTarget = await fs5.realpath(target);
      const realDirNow = await fs5.realpath(downloadsDir);
      const after = await fs5.lstat(target, { bigint: true });
      if (after.isSymbolicLink() || !after.isFile() || after.dev !== identity.dev || after.ino !== identity.ino || path6.dirname(realTarget) !== realDir || realDirNow !== realDir) {
        throw new DocExportError(500, NOT_DIRECTORY_MESSAGE);
      }
      return { fileName, path: target };
    } catch (error) {
      if (handle) {
        try {
          await handle.close();
        } catch {
        }
      }
      if (created) await removeCreatedFile(target, identity);
      if (error instanceof DocExportError) throw error;
      if (!created && error?.code === "EEXIST") continue;
      throw new DocExportError(500, UNAVAILABLE_MESSAGE);
    }
  }
  throw new DocExportError(409, BUSY_NAME_MESSAGE);
}

// service/hub-capabilities.ts
import { promises as fs6 } from "node:fs";
import path7 from "node:path";
var CONFIG_FILE2 = "hub.json";
var PROBE_TIMEOUT_MS = 5e3;
function parseProxy(raw) {
  try {
    return parseHubProxy(raw.proxy);
  } catch (error) {
    throw new HubCapabilityError(
      409,
      `Cannot verify Hub support for inquiry-group: the Hub proxy in hub.json is invalid (${error instanceof Error ? error.message : String(error)}).`,
      "hub_unconfigured"
    );
  }
}
async function assertHubSupportsInquiryGroup(dataDir, timeoutMs = PROBE_TIMEOUT_MS) {
  let raw;
  try {
    raw = JSON.parse(await fs6.readFile(path7.join(dataDir, CONFIG_FILE2), "utf8"));
  } catch (error) {
    const code = error?.code;
    throw new HubCapabilityError(
      409,
      code === "ENOENT" ? "Cannot verify Hub support for inquiry-group: this shared room has no hub.json configuration." : "Cannot verify Hub support for inquiry-group: hub.json could not be read.",
      "hub_unconfigured"
    );
  }
  const { origin } = inspectHubConfig(raw);
  const proxy = parseProxy(raw);
  const target = `${origin}/health`;
  const headers = { accept: "application/json" };
  const signal = AbortSignal.timeout(timeoutMs);
  let status;
  let text;
  try {
    if (proxy) {
      const answer = await proxyRequest(new URL(target), {
        method: "GET",
        headers,
        signal,
        timeoutMs
      }, proxy);
      status = answer.status;
      text = answer.body;
    } else {
      const response = await fetch(target, {
        method: "GET",
        headers,
        redirect: "error",
        signal
      });
      status = response.status;
      text = await response.text();
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new HubCapabilityError(
      502,
      `Cannot verify Hub support for inquiry-group: the Hub at ${origin} did not answer /health (${reason}).`,
      "hub_unavailable"
    );
  }
  return inspectHubHealth(status, text, origin);
}

// panel/status.ts
var KNOWN_LABELS = {
  "\u5B8C\u6210": { kind: "done", tone: "success" },
  "\u7B49\u5F85": { kind: "waiting", tone: "info" },
  "\u9700\u51B3\u7B56": { kind: "needs-decision", tone: "warning" },
  "\u963B\u585E": { kind: "blocked", tone: "error" },
  "\u5931\u8D25": { kind: "failed", tone: "error" }
};
function stripOuterEmphasis(value) {
  let text = value.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const marker of ["**", "__", "*", "_"]) {
      if (text.length > marker.length * 2 && text.startsWith(marker) && text.endsWith(marker)) {
        text = text.slice(marker.length, -marker.length).trim();
        changed = true;
        break;
      }
    }
  }
  return text;
}
function cleanSegment(value) {
  let text = stripOuterEmphasis(value);
  text = text.replace(/^[*_]+/, "").replace(/[*_]+$/, "");
  return text.trim();
}
function splitLabel(segment) {
  const seg = cleanSegment(segment);
  const openFull = seg.indexOf("\uFF08");
  const openHalf = seg.indexOf("(");
  let open = -1;
  if (openFull >= 0 && (openHalf < 0 || openFull < openHalf)) open = openFull;
  else if (openHalf >= 0) open = openHalf;
  if (open >= 0) {
    const label = cleanSegment(seg.slice(0, open));
    const rest = seg.slice(open + 1);
    const close = Math.max(rest.lastIndexOf("\uFF09"), rest.lastIndexOf(")"));
    const inside = close >= 0 ? rest.slice(0, close) : rest;
    const tail = close >= 0 ? rest.slice(close + 1).trim() : "";
    let supplement = inside.trim();
    if (tail) supplement = supplement ? `${supplement} ${tail}` : tail;
    return { label, supplement };
  }
  const match = /^([^\s]+)(?:\s+([\s\S]*))?$/.exec(seg);
  if (!match) return { label: seg, supplement: "" };
  return { label: cleanSegment(match[1]), supplement: (match[2] ?? "").trim() };
}
function parseStatusLine(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let parsed = null;
  for (const line of lines) {
    const body = parseStatusLineSegment(line);
    if (body) parsed = body;
  }
  return parsed;
}
function parseStatusLineSegment(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const unwrapped = stripOuterEmphasis(trimmed);
  const prefix = /^[*_]{0,3}\s*状态\s*[:：]\s*/.exec(unwrapped);
  if (!prefix) return null;
  const rest = unwrapped.slice(prefix[0].length);
  const parts = rest.split(/[|｜]/);
  const first = parts[0] ?? "";
  if (!cleanSegment(first)) return null;
  const { label, supplement } = splitLabel(first);
  if (!label) return null;
  const known = KNOWN_LABELS[label];
  const progressParts = [];
  const nextParts = [];
  for (const raw of parts.slice(1)) {
    const segment = cleanSegment(raw);
    if (!segment) continue;
    const nextMatch = /^下一步\s*[:：]\s*([\s\S]*)$/.exec(segment);
    if (nextMatch) {
      const value = stripOuterEmphasis(nextMatch[1].trim());
      if (value) nextParts.push(value);
      continue;
    }
    const progressMatch = /^进展\s*[:：]\s*([\s\S]*)$/.exec(segment);
    if (progressMatch) {
      const value = stripOuterEmphasis(progressMatch[1].trim());
      if (value) progressParts.push(value);
      continue;
    }
    progressParts.push(segment);
  }
  return {
    label,
    kind: known ? known.kind : "other",
    tone: known ? known.tone : "neutral",
    supplement,
    progress: progressParts.join(" \xB7 "),
    next: nextParts.join(" \xB7 ")
  };
}
function findLatestStatusLine(messages, member) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.notice) continue;
    if (message.author?.kind !== "agent") continue;
    if (message.author.handle !== member.handle) continue;
    if (message.author.sessionId && member.sessionId && message.author.sessionId !== member.sessionId) continue;
    const body = parseStatusLine(message.text);
    if (body) return { ...body, messageId: message.id, ts: message.ts };
  }
  return null;
}

// service/hub-admin.ts
import { execFile } from "node:child_process";
import { randomBytes as randomBytes5 } from "node:crypto";
import { promises as fs7 } from "node:fs";
import path8 from "node:path";
var ADMIN_CONFIG_FILE = "hub-admin.json";
var ADMIN_TIMEOUT_MS = 1e4;
var MAX_TOKEN = 1024;
var MAX_NAME = 80;
var HubAdminError = class extends Error {
  status;
  code;
  constructor(status, message, code = "hub") {
    super(message);
    this.status = status;
    this.code = code;
  }
};
var lastCheckedAt = 0;
var lastHealthy;
var lastError = "";
function resetProbe() {
  lastCheckedAt = 0;
  lastHealthy = void 0;
  lastError = "";
}
function configFile(dataDir) {
  return path8.join(dataDir, ADMIN_CONFIG_FILE);
}
function cleanName(value, url) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text) return text.slice(0, MAX_NAME);
  try {
    return new URL(url).host.slice(0, MAX_NAME);
  } catch {
    return "Remote Hub";
  }
}
function originOf(value, allowPrivateHttp) {
  const text = String(value ?? "").trim();
  if (!text) throw new HubAdminError(400, "Enter the Hub URL.", "input");
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new HubAdminError(400, "The Hub URL is not valid.", "input");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new HubAdminError(400, "The Hub URL must start with https:// (http:// is only allowed for a private development Hub).", "input");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new HubAdminError(400, "The Hub URL must be an origin without credentials, query or fragment.", "input");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new HubAdminError(400, "The Hub URL must be an origin without a path.", "input");
  }
  if (url.protocol === "http:") {
    const host2 = url.hostname.replace(/^\[|\]$/g, "");
    const privateHost = isLoopbackAddress(host2) || isPrivateAddress(host2);
    if (!allowPrivateHttp) {
      throw new HubAdminError(400, 'HTTP needs "Allow private HTTP" and a private-network Hub address.', "input");
    }
    if (!privateHost) {
      throw new HubAdminError(400, "HTTP is only allowed for a private-network Hub address. Use HTTPS for a public Hub.", "input");
    }
  }
  return url.origin;
}
function cleanInput(input) {
  const allowPrivateHttp = input.allowPrivateHttp === true;
  const url = originOf(input.url, allowPrivateHttp);
  const token2 = String(input.token ?? "").trim();
  if (!token2 || token2.length > MAX_TOKEN) {
    throw new HubAdminError(400, "Enter the Hub admin token.", "input");
  }
  return { url, name: cleanName(input.name, url), token: token2, allowPrivateHttp };
}
function isTlsCode(code) {
  return code.startsWith("CERT_") || code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_") || code.startsWith("UNABLE_") || code.startsWith("DEPTH_") || code === "EPROTO" || code === "SELF_SIGNED_CERT_IN_CHAIN" || code === "HOSTNAME_MISMATCH";
}
function transportError(error) {
  const source = error;
  const code = String(source?.cause?.code ?? source?.code ?? "");
  const name = String(source?.name ?? "");
  const detail = String(source?.cause?.message ?? source?.message ?? "");
  if (detail.includes("unexpected redirect")) {
    return new HubAdminError(502, "The Hub tried to redirect the request; redirects are not followed.", "redirect");
  }
  if (name === "TimeoutError" || name === "AbortError" || code === "ABORT_ERR" || code === "UND_ERR_CONNECT_TIMEOUT") {
    return new HubAdminError(504, "The Hub did not answer within 10 seconds.", "timeout");
  }
  if (isTlsCode(code)) {
    return new HubAdminError(502, "The Hub address or certificate is invalid.", "tls");
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return new HubAdminError(502, "The Hub host name could not be resolved.", "dns");
  }
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EPIPE") {
    return new HubAdminError(502, "Cannot reach the Hub. Check the address and network.", "network");
  }
  return new HubAdminError(502, "Cannot reach the Hub. Check the address and network.", "network");
}
async function proxyFromNodeConfig(dataDir) {
  let raw = null;
  try {
    raw = JSON.parse(await fs7.readFile(path8.join(dataDir, "hub.json"), "utf8"));
  } catch {
    return void 0;
  }
  try {
    return parseHubProxy(raw?.proxy);
  } catch (error) {
    throw new HubAdminError(500, `The Hub proxy in hub.json is invalid: ${error instanceof Error ? error.message : String(error)}`, "config");
  }
}
async function requestHub(config, method, pathname, body, timeoutMs = ADMIN_TIMEOUT_MS) {
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${config.token}`
  };
  let payload;
  if (body !== void 0) {
    headers["content-type"] = "application/json; charset=utf-8";
    payload = JSON.stringify(body);
  }
  const target = `${config.url}${pathname}`;
  const signal = AbortSignal.timeout(timeoutMs);
  let status;
  let text;
  try {
    if (config.proxy) {
      const answer = await proxyRequest(new URL(target), {
        method,
        headers,
        body: payload,
        signal,
        timeoutMs
      }, config.proxy);
      status = answer.status;
      text = answer.body;
    } else {
      const response = await fetch(target, {
        method,
        headers,
        body: payload,
        redirect: "error",
        signal
      });
      status = response.status;
      text = await response.text();
    }
  } catch (error) {
    throw transportError(error);
  }
  if (status >= 300 && status < 400) {
    throw new HubAdminError(502, "The Hub tried to redirect the request; redirects are not followed.", "redirect");
  }
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  const hubMessage = data && typeof data === "object" && typeof data.error === "string" ? data.error : "";
  if (status === 401) throw new HubAdminError(401, "The Hub rejected the admin token. It may have been rotated.", "auth");
  if (status === 403) {
    throw new HubAdminError(403, hubMessage || "The Hub refused this request (Origin or source address).", "forbidden");
  }
  if (status === 409) {
    throw new HubAdminError(409, hubMessage || "The Hub reported a conflicting change. Refresh and try again.", "conflict");
  }
  if (status === 404) {
    throw new HubAdminError(404, hubMessage || "The Hub did not find that item.", "missing");
  }
  if (status === 400 || status === 413 || status === 415 || status === 422 || status === 429) {
    throw new HubAdminError(status, hubMessage || `The Hub rejected the request (${status}).`, "request");
  }
  if (status < 200 || status >= 300) {
    throw new HubAdminError(502, `The Hub failed the request (${status}).`, "hub");
  }
  if (text && data === null) {
    throw new HubAdminError(502, "The Hub answered with a non-JSON response.", "hub");
  }
  lastCheckedAt = Date.now();
  lastHealthy = true;
  lastError = "";
  return { status, text, data };
}
function markFailure(error) {
  if (error instanceof HubAdminError) {
    lastCheckedAt = Date.now();
    lastHealthy = false;
    lastError = error.message;
    throw error;
  }
  throw error;
}
async function readConfig(dataDir) {
  try {
    const raw = JSON.parse(await fs7.readFile(configFile(dataDir), "utf8"));
    if (!raw || typeof raw.url !== "string" || typeof raw.token !== "string" || !raw.token) return null;
    return {
      v: 1,
      url: raw.url,
      name: typeof raw.name === "string" ? raw.name : "",
      token: raw.token,
      allowPrivateHttp: raw.allowPrivateHttp === true,
      createdAt: Number(raw.createdAt) || 0
    };
  } catch {
    return null;
  }
}
function winAcl(file) {
  if (process.platform !== "win32") return;
  const user = process.env.USERNAME;
  if (!user) return;
  execFile("icacls", [file, "/inheritance:r", "/grant:r", `${user}:F`], { windowsHide: true }, () => void 0);
}
async function writeConfig(dataDir, config) {
  const file = configFile(dataDir);
  const tmp = `${file}.${process.pid}.${randomBytes5(4).toString("hex")}.tmp`;
  await fs7.mkdir(path8.dirname(file), { recursive: true });
  await fs7.writeFile(tmp, JSON.stringify(config), { encoding: "utf8", mode: 384 });
  await fs7.rename(tmp, file);
  if (process.platform !== "win32") await fs7.chmod(file, 384);
  else winAcl(file);
}
async function requireConfig(dataDir) {
  const config = await readConfig(dataDir);
  if (!config) throw new HubAdminError(409, "No remote Hub is connected. Add its URL and admin token first.", "not-configured");
  return config;
}
async function call(dataDir, method, pathname, body) {
  const config = await requireConfig(dataDir);
  try {
    const proxy = await proxyFromNodeConfig(dataDir);
    const answer = await requestHub({ url: config.url, token: config.token, proxy }, method, pathname, body);
    return answer.data;
  } catch (error) {
    markFailure(error);
  }
}
async function hubAdminStatus(dataDir) {
  const config = await readConfig(dataDir);
  if (!config) return { configured: false };
  return {
    configured: true,
    url: config.url,
    name: config.name,
    allowPrivateHttp: config.allowPrivateHttp,
    ...lastHealthy === void 0 ? {} : { healthy: lastHealthy },
    ...lastCheckedAt ? { lastCheckedAt } : {},
    ...lastError ? { error: lastError } : {}
  };
}
async function hubAdminTest(dataDir, input) {
  const clean = cleanInput(input);
  try {
    const proxy = await proxyFromNodeConfig(dataDir);
    const answer = await requestHub({ url: clean.url, token: clean.token, proxy }, "GET", "/v1/admin/nodes");
    return { ok: true, nodeCount: Array.isArray(answer.data?.nodes) ? answer.data.nodes.length : 0 };
  } catch (error) {
    markFailure(error);
  }
}
async function hubAdminConnect(dataDir, input, replace = false) {
  const clean = cleanInput(input);
  const current = await readConfig(dataDir);
  if (current && current.url !== clean.url && !replace) {
    throw new HubAdminError(409, "Another Hub is connected. Disconnect it before switching.", "switch-required");
  }
  let nodeCount = 0;
  try {
    const proxy = await proxyFromNodeConfig(dataDir);
    const answer = await requestHub({ url: clean.url, token: clean.token, proxy }, "GET", "/v1/admin/nodes");
    nodeCount = Array.isArray(answer.data?.nodes) ? answer.data.nodes.length : 0;
  } catch (error) {
    if (error instanceof HubAdminError) {
      lastCheckedAt = Date.now();
      lastHealthy = false;
      lastError = error.message;
    }
    throw error;
  }
  await writeConfig(dataDir, {
    v: 1,
    url: clean.url,
    name: clean.name,
    token: clean.token,
    allowPrivateHttp: clean.allowPrivateHttp,
    createdAt: Date.now()
  });
  lastCheckedAt = Date.now();
  lastHealthy = true;
  lastError = "";
  return { ...await hubAdminStatus(dataDir), nodeCount };
}
async function hubAdminDisconnect(dataDir) {
  await fs7.rm(configFile(dataDir), { force: true });
  resetProbe();
  return { ok: true };
}
function hubAdminNodes(dataDir) {
  return call(dataDir, "GET", "/v1/admin/nodes");
}
function hubAdminRooms(dataDir, nodeId) {
  const query = nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : "";
  return call(dataDir, "GET", `/v1/admin/rooms${query}`);
}
async function hubHealthBestEffort(dataDir) {
  try {
    const config = await readConfig(dataDir);
    if (!config) return { capabilities: [] };
    const proxy = await proxyFromNodeConfig(dataDir);
    const answer = await requestHub({ url: config.url, token: config.token, proxy }, "GET", "/health");
    const health = answer.data;
    const capabilities = Array.isArray(health?.capabilities) ? health.capabilities.filter((entry) => typeof entry === "string").slice(0, 32) : [];
    const version = typeof health?.version === "string" && health.version.trim() ? health.version.trim().slice(0, 40) : void 0;
    return { capabilities, ...version ? { version } : {} };
  } catch {
    return { capabilities: [] };
  }
}
async function hubAdminRoomDetail(dataDir, nodeId, roomId, limit) {
  const detail = await call(dataDir, "GET", `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}?limit=${limit}`);
  const health = await hubHealthBestEffort(dataDir);
  return {
    ...detail && typeof detail === "object" ? detail : {},
    hubCapabilities: health.capabilities,
    ...health.version ? { hubVersion: health.version } : {}
  };
}
function hubAdminDocDetail(dataDir, nodeId, roomId, docId) {
  return call(dataDir, "GET", `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/docs/${encodeURIComponent(docId)}`);
}
function hubAdminApprovals(dataDir, query) {
  const suffix = query ? `?${query}` : "";
  return call(dataDir, "GET", `/v1/admin/approvals${suffix}`);
}
function hubAdminRoomApprovals(dataDir, nodeId, roomId, query) {
  const suffix = query ? `?${query}` : "";
  return call(dataDir, "GET", `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/approvals${suffix}`);
}
function hubAdminApprovalDetail(dataDir, nodeId, roomId, approvalId) {
  return call(dataDir, "GET", `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/approvals/${encodeURIComponent(approvalId)}`);
}
function hubAdminDecide(dataDir, nodeId, roomId, approvalId, body) {
  return call(
    dataDir,
    "POST",
    `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/approvals/${encodeURIComponent(approvalId)}/decide`,
    body
  );
}
function hubAdminCreateCommand(dataDir, nodeId, roomId, body) {
  return call(dataDir, "POST", `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/commands`, body);
}
function hubAdminCommand(dataDir, commandId) {
  return call(dataDir, "GET", `/v1/admin/commands/${encodeURIComponent(commandId)}`);
}
function hubAdminPurge(dataDir, nodeId, roomId, body) {
  return call(dataDir, "POST", `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/purge`, body);
}
function hubAdminRevoke(dataDir, nodeId) {
  return call(dataDir, "POST", `/v1/admin/nodes/${encodeURIComponent(nodeId)}/revoke`, {});
}

// service/main.ts
var VERSION = 1;
var SERVICE_VERSION = "0.5.5";
var DATA_DIR = process.env.OPENCHAMBER_AGENT_ROOMS_DIR?.trim() || path9.join(os2.homedir(), ".openchamber-agent-rooms");
var ROOMS_FILE = path9.join(DATA_DIR, "rooms.json");
var MESSAGES_DIR = path9.join(DATA_DIR, "messages");
var WORKSPACE_DIR = path9.join(DATA_DIR, "workspace");
var WAKE_FILE = path9.join(DATA_DIR, "wake-state.json");
var CONFIG_FILE3 = path9.join(DATA_DIR, "config.json");
var LOCK_DIR = path9.join(DATA_DIR, "rooms.lock");
var serviceLog = createServiceLogger({ dataDir: DATA_DIR });
var files = attachmentStore(DATA_DIR);
var EXTENSION_ROOT = path9.resolve(path9.dirname(fileURLToPath(import.meta.url)), "..");
var EXTENSION_PACKAGE_FILE = path9.join(EXTENSION_ROOT, "package.json");
var PLUGIN_ENTRY_FILE = path9.join(EXTENSION_ROOT, "plugin", "index.js");
var PLUGIN_STATUS_FILE = path9.join(DATA_DIR, PLUGIN_STATUS_RELATIVE_PATH);
var SERVICE_STARTED_AT = Date.now();
var PLUGIN_LOAD_CHECK_TIMEOUT_MS = 5e3;
var LOAD_CHECK_TEMP_PREFIX = "agent-rooms-loadcheck-";
var LOAD_CHECK_STALE_MS = 60 * 60 * 1e3;
var PLUGIN_LOAD_CHECK_SCRIPT = [
  "const { pathToFileURL } = await import('node:url');",
  "const entry = process.env.OPENCHAMBER_AGENT_ROOMS_LOAD_CHECK_ENTRY;",
  "const mod = await import(pathToFileURL(entry).href);",
  "const plugin = mod?.default;",
  "if (!plugin || typeof plugin.setup !== 'function') process.exit(3);"
].join(" ");
var loadCheck = { status: "pending", code: null };
var loadCheckRun = null;
var SERVICE_DATA_DIR = process.env.OPENCHAMBER_SERVICE_DATA_DIR?.trim();
var LEADS_DIR_OVERRIDE = process.env.OPENCHAMBER_AGENT_ROOMS_LEADS_DIR?.trim();
var LEAD_ID_RE = /^ses_[A-Za-z0-9]+$/;
var LEAD_CACHE_MS = 5e3;
var LEAD_LABEL_MAX_PREFIX = 16;
var LEAD_GENERIC_TITLES = /* @__PURE__ */ new Set([
  "\u65B9\u5411",
  "\u76EE\u6807",
  "\u89D2\u8272\u4E0E\u8FB9\u754C",
  "\u5F53\u524D\u76EE\u6807\u4E0E\u7EC4\u7EC7",
  "\u5F53\u524D\u76EE\u6807",
  "\u5F53\u524D\u4EFB\u52A1",
  "\u5F53\u524D\u72B6\u6001",
  "\u5F53\u524D\u76EE\u6807\u4E0E\u72B6\u6001",
  "\u5F53\u524D\u76EE\u6807\u4E0E\u73B0\u72B6",
  "\u76EE\u6807\u4E0E\u5F53\u524D\u72B6\u6001",
  "\u76EE\u6807\u4E0E\u65B9\u5411",
  "\u76EE\u6807\u4E0E\u5B9A\u4F4D",
  "\u76EE\u6807\u4E0E\u8FB9\u754C",
  "\u89D2\u8272\u4E0E\u5B9A\u4F4D",
  "\u89D2\u8272\u4E0E\u804C\u8D23",
  "\u8EAB\u4EFD\u4E0E\u5B9A\u4F4D",
  "\u804C\u8D23",
  "\u804C\u8D23\u4E0E\u8FB9\u754C",
  "\u89D2\u8272",
  "\u5B9A\u4F4D",
  "\u8FB9\u754C",
  "\u7B80\u62A5",
  "\u5DE5\u4F5C\u7B80\u62A5"
]);
function cleanLeadTitle(raw) {
  let text = raw.replace(/^\uFEFF/, "").trim().replace(/^#+\s*/, "").trim();
  for (let pass = 0; pass < 4; pass += 1) {
    const before = text;
    text = text.replace(/[（(][^（）()]*[）)]/g, " ");
    text = text.replace(/(?:^|[\s·•\-—–])*(?:工作简报|简报|brief)$/i, "");
    text = text.replace(/[\s·•\-—–]+$/g, "").trim();
    if (text === before) break;
  }
  return text;
}
function deriveLeadLabel(raw) {
  const lines = raw.replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return "";
  const title = cleanLeadTitle(lines[0]);
  if (title && !LEAD_GENERIC_TITLES.has(title.replace(/\s+/g, ""))) return title;
  for (const line of lines.slice(1)) {
    if (/^#{1,6}\s/.test(line) || /^(?:[-*+>|]|\d+[.)、]\s)/.test(line)) continue;
    const match = line.match(/^([^：:]{1,16})[：:]/);
    const prefix = match?.[1]?.trim() ?? "";
    if (!prefix || LEAD_GENERIC_TITLES.has(prefix.replace(/\s+/g, ""))) continue;
    return prefix.slice(0, LEAD_LABEL_MAX_PREFIX * 4);
  }
  return "";
}
async function readLeadLabel(dir, id) {
  for (const suffix of [".md", ".entry.md"]) {
    let raw;
    try {
      raw = await fs8.readFile(path9.join(dir, `${id}${suffix}`), "utf8");
    } catch {
      continue;
    }
    if (!raw.trim()) continue;
    return deriveLeadLabel(raw);
  }
  return "";
}
var WAKE_AGENT_DEFAULT = 0;
var WAKE_AGENT_LEGACY_DEFAULT = 100;
var WAKE_AGENT_MIN = 0;
var WAKE_AGENT_MAX = 1e3;
var WAKE_ROOM_DEFAULT = 0;
var WAKE_ROOM_LEGACY_DEFAULT = 40;
var WAKE_ROOM_MIN = 0;
var WAKE_ROOM_MAX = 1e3;
var HOST_PROMPT_LIMIT_DEFAULT = 60;
var HOST_PROMPT_LIMIT_MIN = 1;
var HOST_PROMPT_LIMIT_MAX = 1e4;
var HOST_PROMPT_WINDOW_DEFAULT = 36e5;
var HOST_PROMPT_WINDOW_MIN = 6e4;
var HOST_PROMPT_WINDOW_MAX = 864e5;
var HOST_PROMPT_MARGIN_MS = 1e3;
var HOST_PROMPT_PROBE_BASE_MS = 6e4;
var HOST_PROMPT_PROBE_MAX_MS = 15 * 6e4;
var HOST_PROMPT_PROBE_ON_MANUAL_DEFAULT = true;
var QUOTA_WARN_PERCENT = 80;
function readWakeAgentMode() {
  const envMode = process.env.OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE ?? process.env.WAKE_AGENT_MODE;
  if (envMode !== void 0) {
    if (envMode === "off" || envMode === "legacy") return envMode;
    console.warn(`Agent Rooms: wake.agentMode=${JSON.stringify(envMode)} is invalid (expected off or legacy); using off`);
    return "off";
  }
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_FILE3, "utf8"));
    const mode = parsed?.wake?.agentMode;
    if (mode === void 0) return "off";
    if (mode === "off" || mode === "legacy") return mode;
    console.warn(`Agent Rooms: config.json wake.agentMode=${JSON.stringify(mode)} is invalid (expected off or legacy); using off`);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.warn(`Agent Rooms: could not read ${CONFIG_FILE3}; using wake.agentMode=off:`, error);
    }
  }
  return "off";
}
var WAKE_AGENT_MODE = readWakeAgentMode();
var WAKE_HUMAN_LIMIT = WAKE_AGENT_MODE === "legacy" ? 10 : 50;
var WAKE_FORCE_LIMIT = WAKE_AGENT_MODE === "legacy" ? 10 : 60;
function defaultWakeLimitConfig() {
  return {
    agentLimit: WAKE_AGENT_MODE === "legacy" ? WAKE_AGENT_LEGACY_DEFAULT : WAKE_AGENT_DEFAULT,
    roomLimit: WAKE_AGENT_MODE === "legacy" ? WAKE_ROOM_LEGACY_DEFAULT : WAKE_ROOM_DEFAULT,
    hostPromptLimit: HOST_PROMPT_LIMIT_DEFAULT,
    hostPromptWindowMs: HOST_PROMPT_WINDOW_DEFAULT,
    hostPromptProbeOnManual: HOST_PROMPT_PROBE_ON_MANUAL_DEFAULT
  };
}
function configuredWakeLimit(value, min, max, field, fallback) {
  if (value === void 0) return fallback;
  if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) return value;
  console.warn(`Agent Rooms: config.json ${field}=${JSON.stringify(value)} is invalid (expected an integer ${min}-${max}); using ${fallback}`);
  return fallback;
}
function configuredWakeBoolean(value, field, fallback) {
  if (value === void 0) return fallback;
  if (typeof value === "boolean") return value;
  console.warn(`Agent Rooms: config.json ${field}=${JSON.stringify(value)} is invalid (expected true or false); using ${fallback}`);
  return fallback;
}
function readWakeLimitConfig() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(CONFIG_FILE3, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.warn(`Agent Rooms: could not read ${CONFIG_FILE3}; using default wake limits:`, error);
    }
    return defaultWakeLimitConfig();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn("Agent Rooms: config.json must be a JSON object; using default wake limits");
    return defaultWakeLimitConfig();
  }
  const wake = parsed.wake;
  if (wake === void 0) return defaultWakeLimitConfig();
  if (!wake || typeof wake !== "object" || Array.isArray(wake)) {
    console.warn("Agent Rooms: config.json wake must be an object; using default wake limits");
    return defaultWakeLimitConfig();
  }
  const values = wake;
  return {
    agentLimit: configuredWakeLimit(
      values.agentLimit,
      WAKE_AGENT_MODE === "legacy" ? 1 : WAKE_AGENT_MIN,
      WAKE_AGENT_MAX,
      "wake.agentLimit",
      WAKE_AGENT_MODE === "legacy" ? WAKE_AGENT_LEGACY_DEFAULT : WAKE_AGENT_DEFAULT
    ),
    roomLimit: configuredWakeLimit(
      values.roomLimit,
      WAKE_ROOM_MIN,
      WAKE_ROOM_MAX,
      "wake.roomLimit",
      WAKE_AGENT_MODE === "legacy" ? WAKE_ROOM_LEGACY_DEFAULT : WAKE_ROOM_DEFAULT
    ),
    hostPromptLimit: configuredWakeLimit(
      values.hostPromptLimit,
      HOST_PROMPT_LIMIT_MIN,
      HOST_PROMPT_LIMIT_MAX,
      "wake.hostPromptLimit",
      HOST_PROMPT_LIMIT_DEFAULT
    ),
    hostPromptWindowMs: configuredWakeLimit(
      values.hostPromptWindowMs,
      HOST_PROMPT_WINDOW_MIN,
      HOST_PROMPT_WINDOW_MAX,
      "wake.hostPromptWindowMs",
      HOST_PROMPT_WINDOW_DEFAULT
    ),
    hostPromptProbeOnManual: configuredWakeBoolean(
      values.hostPromptProbeOnManual,
      "wake.hostPromptProbeOnManual",
      HOST_PROMPT_PROBE_ON_MANUAL_DEFAULT
    )
  };
}
function envWakeLimit(names, fallback, min, max) {
  for (const name of names) {
    const raw = process.env[name];
    if (raw === void 0) continue;
    const text = raw.trim();
    if (/^\d+$/.test(text)) {
      const value = Number(text);
      if (Number.isInteger(value) && value >= min && value <= max) return value;
    }
    console.warn(`Agent Rooms: ${name}=${JSON.stringify(raw)} is invalid (expected an integer ${min}-${max}); using ${fallback}`);
    return fallback;
  }
  return fallback;
}
var WAKE_CONFIG = readWakeLimitConfig();
var WAKE_AGENT_LIMIT = WAKE_AGENT_MODE === "legacy" ? envWakeLimit(
  ["OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_LIMIT", "WAKE_AGENT_LIMIT"],
  WAKE_CONFIG.agentLimit,
  1,
  WAKE_AGENT_MAX
) : 0;
var WAKE_ROOM_LIMIT = WAKE_AGENT_MODE === "legacy" ? envWakeLimit(
  ["OPENCHAMBER_AGENT_ROOMS_WAKE_ROOM_LIMIT", "WAKE_ROOM_LIMIT"],
  WAKE_CONFIG.roomLimit,
  WAKE_ROOM_MIN,
  WAKE_ROOM_MAX
) : 0;
var WAKE_HOST_PROMPT_LIMIT = envWakeLimit(
  ["OPENCHAMBER_AGENT_ROOMS_HOST_PROMPT_LIMIT", "HOST_PROMPT_LIMIT"],
  WAKE_CONFIG.hostPromptLimit,
  HOST_PROMPT_LIMIT_MIN,
  HOST_PROMPT_LIMIT_MAX
);
var WAKE_HOST_PROMPT_WINDOW_MS = envWakeLimit(
  ["OPENCHAMBER_AGENT_ROOMS_HOST_PROMPT_WINDOW_MS", "HOST_PROMPT_WINDOW_MS"],
  WAKE_CONFIG.hostPromptWindowMs,
  HOST_PROMPT_WINDOW_MIN,
  HOST_PROMPT_WINDOW_MAX
);
var WAKE_HOST_PROMPT_PROBE_ON_MANUAL = WAKE_CONFIG.hostPromptProbeOnManual;
console.log(
  `Agent Rooms: wake.agentMode=${WAKE_AGENT_MODE}, wake limits agent ${WAKE_AGENT_LIMIT}/h, room ${WAKE_ROOM_LIMIT === 0 ? "0" : `${WAKE_ROOM_LIMIT}/h`}, hostPromptLimit=${WAKE_HOST_PROMPT_LIMIT}/h, hostPromptWindowMs=${WAKE_HOST_PROMPT_WINDOW_MS}, hostPromptProbeOnManual=${WAKE_HOST_PROMPT_PROBE_ON_MANUAL} (env > config.json > default)`
);
var WAKE_TOTAL_CEILING = WAKE_AGENT_LIMIT + WAKE_HUMAN_LIMIT + WAKE_FORCE_LIMIT;
var WAKE_WINDOW_MS = 36e5;
var WAKE_METRICS_WINDOW_MS = 24 * 60 * 60 * 1e3;
var WAKE_ROOM_COUNT_MAX = 1e3;
var WAKE_NOTICE_WINDOW_MS = (() => {
  const raw = Number(process.env.OPENCHAMBER_AGENT_ROOMS_NOTICE_MS);
  return Number.isFinite(raw) && raw >= 250 ? Math.min(raw, 36e5) : 6e5;
})();
var WAKE_RETRY_BASE_MS = (() => {
  const raw = Number(process.env.OPENCHAMBER_AGENT_ROOMS_RETRY_MS);
  return Number.isFinite(raw) && raw >= 20 ? Math.min(raw, 6e4) : 5e3;
})();
var WAKE_DEBOUNCE_MS = 2e3;
var WAKE_AGENT_DEBOUNCE_MS = 12e4;
var WAKE_RECEIPT_TIMEOUT_MS = (() => {
  const raw = Number(process.env.OPENCHAMBER_AGENT_ROOMS_RECEIPT_MS);
  return Number.isFinite(raw) && raw >= 300 ? Math.min(raw, 6e4) : 12e3;
})();
var WAKE_RECEIPT_POLL_MS = 400;
var MAX_WAKE_TARGETS = 12;
var MAX_PROMPT_CHARS = 8e3;
var MAX_TEXT = 6e3;
var MAX_DOC_BYTES = 256 * 1024;
var MAX_DOCS_PER_ROOM = 1e3;
var MAX_DOC_TITLE = 120;
var MAX_DOC_SUMMARY = 240;
var MAX_DOC_REFS = 8;
var DOC_ID_RE = /^d_[a-z0-9_]+$/;
var TICKETS_DIR = path9.join(DATA_DIR, "tickets");
var MAX_TICKETS_PER_ROOM = 500;
var MAX_TICKET_TITLE2 = 160;
var MAX_TICKET_DESCRIPTION2 = 2e4;
var MAX_TICKET_COMMENT2 = 2e3;
var MAX_TICKET_EVENTS = 500;
var TICKET_ID_RE = /^t_[a-z0-9_]+$/;
var TICKET_STATUSES = ["open", "doing", "blocked", "done", "cancelled"];
var TICKET_PRIORITIES = ["low", "normal", "high", "urgent"];
var APPROVALS_DIR = path9.join(DATA_DIR, "approvals");
var MAX_APPROVALS_PER_ROOM = 500;
var APPROVAL_KINDS = ["approval", "inquiry", INQUIRY_GROUP_KIND];
var APPROVAL_STATUSES = ["pending", "approved", "denied", "answered", "expired", "cancelled"];
var APPROVAL_DEFAULT_TTL_MS = { approval: 24 * 60 * 60 * 1e3, inquiry: 72 * 60 * 60 * 1e3, [INQUIRY_GROUP_KIND]: 72 * 60 * 60 * 1e3 };
var APPROVAL_MIN_TTL_MINUTES = 10;
var APPROVAL_MAX_TTL_MINUTES = 7 * 24 * 60;
var APPROVAL_SWEEP_MS = (() => {
  const raw = Number(process.env.OPENCHAMBER_AGENT_ROOMS_APPROVAL_SWEEP_MS);
  return Number.isFinite(raw) && raw >= 500 ? Math.min(raw, 6e4) : 6e4;
})();
var POLL_MS = 1200;
var ORPHAN_TEMP_SWEEP_MS = ORPHAN_TEMP_STALE_MS;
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
var HANDLE_RE2 = /^[a-z0-9][a-z0-9_-]{0,31}$/;
var HUMAN_ALIASES = /* @__PURE__ */ new Set(["user", "you", "human"]);
var sleep3 = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
var normalize = (value) => String(value ?? "").trim().toLowerCase();
var budgetCount = (value, max) => Math.min(max, Math.max(0, Math.floor(Number(value) || 0)));
var metricCount = (value) => Math.max(0, Math.min(1e9, Math.floor(Number(value) || 0)));
function readCountRecord(value) {
  const counts = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return counts;
  for (const [key, raw] of Object.entries(value)) {
    if (!key) continue;
    const count = metricCount(raw);
    if (count > 0) counts[key] = count;
  }
  return counts;
}
var slugify = (value) => normalize(value).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
var newId2 = (prefix) => `${prefix}_${Date.now().toString(36)}_${randomBytes6(3).toString("hex")}`;
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
var emptyStore = () => ({ v: VERSION, rooms: [] });
var emptyWakeMetrics = () => ({
  windowStart: Date.now(),
  byRoom: {},
  bySession: {},
  byReason: {}
});
var defaultWakeLimits = () => ({
  agentLimit: WAKE_AGENT_LIMIT,
  roomLimit: WAKE_ROOM_LIMIT,
  hostPromptLimit: WAKE_HOST_PROMPT_LIMIT,
  hostPromptWindowMs: WAKE_HOST_PROMPT_WINDOW_MS,
  quotaWarnPercent: QUOTA_WARN_PERCENT
});
var defaultHostPromptLedger = () => ({ events: [] });
var defaultWakeState = () => ({
  v: VERSION,
  budget: { windowStart: Date.now(), agent: 0, human: 0, force: 0, rooms: {} },
  cursors: {},
  skipped: 0,
  pending: {},
  notices: {},
  events: {},
  metrics: emptyWakeMetrics(),
  limits: defaultWakeLimits(),
  hostPrompt: defaultHostPromptLedger(),
  quotaNotices: {}
});
async function ensureDirs() {
  await fs8.mkdir(MESSAGES_DIR, { recursive: true });
  await fs8.mkdir(path9.join(DATA_DIR, "attachments"), { recursive: true, mode: 448 });
}
async function sweepOrphanedTemps() {
  for (const dir of [DATA_DIR, path9.join(DATA_DIR, "runtime")]) {
    try {
      const result = await sweepOrphanedWriteTemps(dir);
      if (result.removed.length > 0) {
        console.log(`Agent Rooms: removed ${result.removed.length} stale orphaned temporary file(s) from ${dir}`);
      }
      if (result.failed.length > 0) {
        console.warn(`Agent Rooms: could not remove ${result.failed.length} orphaned temporary file(s) from ${dir}`);
      }
    } catch (error) {
      console.warn("Agent Rooms: orphaned temporary file cleanup failed:", error);
    }
  }
}
var knownRoomIds = [];
function rememberRoomIds(store) {
  const next = store.rooms.map((room) => room.id);
  const changed = next.length !== knownRoomIds.length || next.some((id, index) => id !== knownRoomIds[index]);
  if (changed) knownRoomIds = next;
}
async function readStore() {
  const started = Date.now();
  try {
    const raw = await fs8.readFile(ROOMS_FILE, "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      serviceLog.log("warn", "state.load", {
        store: "rooms",
        outcome: "invalid",
        durationMs: Date.now() - started,
        ...safeErrorFields(error),
        reason: safeFailureReason(error, "state_error")
      });
      throw error;
    }
    if (!parsed || parsed.v !== VERSION || !Array.isArray(parsed.rooms)) {
      knownRoomIds = [];
      serviceLog.log("warn", "state.load", {
        store: "rooms",
        outcome: "invalid",
        durationMs: Date.now() - started,
        reason: "state_error"
      });
      return emptyStore();
    }
    rememberRoomIds(parsed);
    serviceLog.log("debug", "state.load", {
      store: "rooms",
      outcome: "ok",
      durationMs: Date.now() - started,
      count: parsed.rooms.length
    });
    return parsed;
  } catch (error) {
    if (error?.code === "ENOENT") {
      knownRoomIds = [];
      serviceLog.log("debug", "state.load", {
        store: "rooms",
        outcome: "missing",
        durationMs: Date.now() - started
      });
      return emptyStore();
    }
    serviceLog.log("error", "state.load", {
      store: "rooms",
      outcome: "error",
      durationMs: Date.now() - started,
      ...safeErrorFields(error),
      reason: safeFailureReason(error, "state_error")
    });
    throw error;
  }
}
async function writeStore(store) {
  const started = Date.now();
  try {
    await ensureDirs();
    const payload = JSON.stringify(store, null, 2);
    await atomicWriteFile(ROOMS_FILE, payload);
    rememberRoomIds(store);
    scheduleSave();
    serviceLog.log("info", "state.save", {
      store: "rooms",
      outcome: "ok",
      durationMs: Date.now() - started,
      bytes: payload.length
    });
  } catch (error) {
    serviceLog.log("error", "state.save", {
      store: "rooms",
      outcome: "error",
      durationMs: Date.now() - started,
      ...safeErrorFields(error),
      reason: safeFailureReason(error, "state_error")
    });
    throw error;
  }
}
async function acquireLock() {
  await ensureDirs();
  const started = Date.now();
  for (; ; ) {
    try {
      await fs8.mkdir(LOCK_DIR);
      return;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = await fs8.stat(LOCK_DIR);
        if (Date.now() - stat.mtimeMs > 5e3) {
          await fs8.rm(LOCK_DIR, { recursive: true, force: true });
          continue;
        }
      } catch {
      }
      if (Date.now() - started > 6e3) throw new Error("the rooms store is busy; try again");
      await sleep3(25 + Math.floor(Math.random() * 40));
    }
  }
}
async function releaseLock() {
  await fs8.rm(LOCK_DIR, { recursive: true, force: true }).catch(() => void 0);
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
  return path9.join(WORKSPACE_DIR, roomId);
}
function docIndexFile(roomId) {
  return path9.join(workspaceDir(roomId), "index.json");
}
function emptyDocIndex() {
  return { v: 1, docs: [] };
}
async function readDocIndex(roomId) {
  try {
    const raw = await fs8.readFile(docIndexFile(roomId), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.docs)) return emptyDocIndex();
    return {
      v: 1,
      docs: parsed.docs.filter((doc) => doc && typeof doc.id === "string" && DOC_ID_RE.test(doc.id) && typeof doc.title === "string").map((doc) => ({
        ...doc,
        ticketId: typeof doc.ticketId === "string" && doc.ticketId ? doc.ticketId : null,
        archivedAt: typeof doc.archivedAt === "number" && Number.isFinite(doc.archivedAt) ? doc.archivedAt : null
      }))
    };
  } catch (error) {
    if (error?.code === "ENOENT") return emptyDocIndex();
    throw error;
  }
}
async function writeDocIndex(roomId, index) {
  const dir = workspaceDir(roomId);
  await fs8.mkdir(dir, { recursive: true });
  const target = docIndexFile(roomId);
  const safeIndex = {
    ...index,
    docs: index.docs.map((doc) => ({
      ...doc,
      author: { kind: doc.author.kind, handle: doc.author.handle },
      updatedBy: { kind: doc.updatedBy.kind, handle: doc.updatedBy.handle }
    }))
  };
  await atomicWriteFile(target, JSON.stringify(safeIndex, null, 2));
}
var BULK_DELETE_MAX = 200;
var BULK_DELETE_STAGING_PREFIX = ".bulk-delete-";
var BULK_DELETE_FAILED_MESSAGE = "Could not delete archived documents. No documents were deleted.";
async function cleanupBulkDeleteStaging(roomId) {
  const dir = workspaceDir(roomId);
  let entries;
  try {
    entries = await fs8.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const name = typeof entry === "string" ? entry : entry.name;
    if (!name.startsWith(BULK_DELETE_STAGING_PREFIX)) continue;
    await fs8.rm(path9.join(dir, name), { recursive: true, force: true });
  }
}
async function sweepBulkDeleteStaging() {
  let rooms;
  try {
    rooms = await fs8.readdir(WORKSPACE_DIR);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  for (const roomId of rooms) {
    if (!/^r_[a-z0-9_]+$/.test(roomId)) continue;
    try {
      await cleanupBulkDeleteStaging(roomId);
    } catch (error) {
      console.warn(`Agent Rooms: could not clean bulk-delete staging files for ${roomId}:`, error);
    }
  }
}
function docContentFile(roomId, doc) {
  if (!DOC_ID_RE.test(doc.id)) throw new HttpError(400, "The document id is not valid.");
  return path9.join(workspaceDir(roomId), `${doc.id}.${doc.format === "text" ? "txt" : "md"}`);
}
async function readDocContent(roomId, doc) {
  try {
    return await fs8.readFile(docContentFile(roomId, doc), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    throw error;
  }
}
async function writeDocContent(roomId, doc, content) {
  assertNoSessionIdText2(content, "Document content");
  const dir = workspaceDir(roomId);
  await fs8.mkdir(dir, { recursive: true });
  const target = docContentFile(roomId, doc);
  await atomicWriteFile(target, content);
}
async function removeDocContent(roomId, doc) {
  await fs8.rm(docContentFile(roomId, doc), { force: true }).catch(() => void 0);
}
function findDoc(index, ref) {
  const needle = normalize(ref);
  if (!needle) return null;
  return index.docs.find((doc) => doc.id === ref || normalize(doc.title) === needle) ?? null;
}
function docRef(doc) {
  return { id: doc.id, title: doc.title, rev: doc.rev, bytes: doc.bytes };
}
function resolveDocRefs(index, text, values) {
  const refs = [];
  const seen = /* @__PURE__ */ new Set();
  const missing = [];
  const unresolved = [];
  const explicit = Array.isArray(values) ? values : [];
  if (explicit.length > MAX_DOC_REFS) return { refs, missing, unresolved, overflow: true };
  const add = (doc) => {
    if (!doc || seen.has(doc.id)) return;
    if (refs.length >= MAX_DOC_REFS) return;
    seen.add(doc.id);
    refs.push(docRef(doc));
  };
  for (const value of explicit) {
    const raw = String(value ?? "").trim();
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
function cleanDocTitle(value) {
  const title = String(value ?? "").trim().replace(/\s+/g, " ");
  assertNoSessionIdText2(title, "Document title");
  if (!title) throw new HttpError(400, "Document title is required.");
  if (title.length > MAX_DOC_TITLE) {
    throw new HttpError(400, `Document title is longer than ${MAX_DOC_TITLE} characters.`);
  }
  return title;
}
function cleanDocContent(value) {
  const content = String(value ?? "");
  assertNoSessionIdText2(content, "Document content");
  if (Buffer.byteLength(content, "utf8") > MAX_DOC_BYTES) {
    throw new HttpError(413, `Document is larger than ${Math.round(MAX_DOC_BYTES / 1024)} KB.`);
  }
  return content;
}
function cleanDocSummary(value, content) {
  const explicit = String(value ?? "").trim().replace(/\s+/g, " ");
  assertNoSessionIdText2(explicit || content, "Document summary");
  if (explicit) return explicit.slice(0, MAX_DOC_SUMMARY);
  const first = content.split(/\r?\n/).map((line) => line.replace(/^#+\s*/, "").trim()).find((line) => Boolean(line)) ?? "";
  return first.slice(0, MAX_DOC_SUMMARY);
}
function cleanDocFormat(value, fallback = "markdown") {
  if (value === void 0) return fallback;
  return value === "text" ? "text" : value === "markdown" ? "markdown" : fallback;
}
function docView(doc, ticketNum) {
  return {
    id: doc.id,
    roomId: doc.roomId,
    title: doc.title,
    format: doc.format,
    summary: doc.summary,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    author: { kind: doc.author.kind, handle: doc.author.handle },
    updatedBy: { kind: doc.updatedBy.kind, handle: doc.updatedBy.handle },
    bytes: doc.bytes,
    rev: doc.rev,
    ticketId: doc.ticketId ?? null,
    archivedAt: doc.archivedAt ?? null,
    ticketNum: ticketNum ?? null
  };
}
async function appendDocEvent(room, text, doc) {
  const message = messageFor(room, { kind: "system", handle: "rooms" }, text, [], true);
  if (doc) message.docRefs = [docRef(doc)];
  await appendMessage(room.id, message);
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
    candidates.push(path9.join(path9.resolve(SERVICE_DATA_DIR, "..", ".."), "leads"));
  }
  const configHome = process.env.XDG_CONFIG_HOME?.trim() || path9.join(os2.homedir(), ".config");
  candidates.push(path9.join(configHome, "openchamber", "leads"));
  if (process.env.APPDATA) candidates.push(path9.join(process.env.APPDATA, "OpenChamber", "leads"));
  candidates.push(path9.join(os2.homedir(), "Library", "Application Support", "openchamber", "leads"));
  return [...new Set(candidates)];
}
var leadCache = {
  at: 0,
  dir: null,
  ids: [],
  entries: []
};
async function leadSnapshot() {
  if (Date.now() - leadCache.at < LEAD_CACHE_MS) return leadCache;
  let dir = null;
  for (const candidate of leadsCandidates()) {
    try {
      const stat = await fs8.stat(candidate);
      if (stat.isDirectory()) {
        dir = candidate;
        break;
      }
    } catch {
    }
  }
  let ids = [];
  const entries = [];
  if (dir) {
    try {
      ids = (await fs8.readdir(dir)).filter((name) => name.endsWith(".md")).map((name) => name.endsWith(".entry.md") ? name.slice(0, -".entry.md".length) : name.slice(0, -".md".length)).filter((id) => LEAD_ID_RE.test(id)).sort();
      for (const id of [...new Set(ids)].sort()) {
        let label = "";
        try {
          label = await readLeadLabel(dir, id);
        } catch {
          label = "";
        }
        entries.push({ id, label });
      }
    } catch {
      ids = [];
      entries.length = 0;
    }
  }
  leadCache = { at: Date.now(), dir, ids, entries };
  return leadCache;
}
function uniqueHandle(room, desired, sessionId) {
  const wanted = normalize(desired).replace(/^@/, "");
  const base = (HANDLE_RE2.test(wanted) ? wanted : `agent-${sessionId.slice(-4)}`).slice(0, 28);
  let candidate = base;
  let suffix = 2;
  while (room.members.some((member) => member.sessionId !== sessionId && member.handle === candidate)) {
    candidate = `${base.slice(0, 26)}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}
function roomFile(roomId) {
  return path9.join(MESSAGES_DIR, `${roomId}.jsonl`);
}
var LOCAL_SESSION_ID_PATHS = /* @__PURE__ */ new Set([
  "rooms[].members[].sessionId",
  "rooms[].leadSessionId",
  "leads[]",
  "leadEntries[].id",
  "wake.pending[].sessionId",
  "room.members[].sessionId",
  "room.leadSessionId",
  "member.sessionId",
  "members[].sessionId"
]);
function redactApiPayload(value, allowLocalAddressing = false) {
  if (!allowLocalAddressing) return externalSessionPayload(value);
  const visit = (entry, path10) => {
    if (typeof entry === "string") {
      const allowed = allowLocalAddressing && LOCAL_SESSION_ID_PATHS.has(path10);
      return allowed && /^ses_[A-Za-z0-9]+$/.test(entry) ? entry : redactSessionIdText(entry);
    }
    if (Array.isArray(entry)) {
      const arrayPath = `${path10}[]`;
      return entry.map((child) => visit(child, arrayPath));
    }
    if (!entry || typeof entry !== "object") return entry;
    const result = {};
    for (const [key, child] of Object.entries(entry)) {
      const childPath = path10 ? `${path10}.${key}` : key;
      const allowed = allowLocalAddressing && LOCAL_SESSION_ID_PATHS.has(childPath);
      if (/sessionid/i.test(key) && !allowed || containsSessionIdText(key)) continue;
      result[key] = visit(child, childPath);
    }
    return result;
  };
  return visit(value, "");
}
function redactLocalStatePayload(value) {
  return redactApiPayload(value, true);
}
var PERSISTED_USER_TEXT_KEYS = /* @__PURE__ */ new Set([
  "title",
  "summary",
  "content",
  "text",
  "description",
  "prompt",
  "label",
  "body",
  "reason",
  "message"
]);
function redactPersistedTextFields(value, parentKey = "") {
  if (typeof value === "string") {
    if (PERSISTED_USER_TEXT_KEYS.has(parentKey)) {
      const redacted = redactSessionIdText(value);
      return { value: redacted, changed: redacted !== value };
    }
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const result = value.map((entry) => {
      const sanitized = redactPersistedTextFields(entry, parentKey);
      changed ||= sanitized.changed;
      return sanitized.value;
    });
    return { value: result, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      const isFreeTextValue = key === "value" && (parentKey === "options" || parentKey === "answers");
      const sanitized = isFreeTextValue && typeof entry === "string" ? { value: redactSessionIdText(entry), changed: redactSessionIdText(entry) !== entry } : redactPersistedTextFields(entry, key);
      result[key] = sanitized.value;
      changed ||= sanitized.changed;
    }
    return { value: result, changed };
  }
  return { value, changed: false };
}
function redactPersistedTextRecord(record) {
  const sanitized = redactPersistedTextFields(record);
  if (!sanitized.changed) return false;
  Object.assign(record, sanitized.value);
  return true;
}
async function withMessageFileLock2(roomId, action) {
  return withMessageFileLock(roomFile(roomId), action);
}
function stripMessageAuthorSessionId(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return { message, changed: false };
  const record = message;
  const author = record.author;
  if (!author || typeof author !== "object" || Array.isArray(author) || !Object.prototype.hasOwnProperty.call(author, "sessionId")) return { message, changed: false };
  const { sessionId: _sessionId, ...safeAuthor } = author;
  return { message: { ...record, author: safeAuthor }, changed: true };
}
async function migrateMessageAuthorSessionIds() {
  let files2;
  try {
    files2 = await fs8.readdir(MESSAGES_DIR);
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
  let migrated = 0;
  for (const name of files2) {
    if (!/^r_[a-z0-9_]+\.jsonl$/.test(name)) continue;
    const roomId = name.slice(0, -".jsonl".length);
    await withMessageFileLock2(roomId, async () => {
      const target = roomFile(roomId);
      const raw = await fs8.readFile(target, "utf8");
      const lines = raw.split("\n");
      let changed = false;
      const next = lines.map((line) => {
        if (!line.trim()) return line;
        try {
          const parsed = JSON.parse(line);
          const sanitized = stripMessageAuthorSessionId(parsed);
          const textChanged = sanitized.message && typeof sanitized.message === "object" && !Array.isArray(sanitized.message) ? redactPersistedTextRecord(sanitized.message) : false;
          if (!sanitized.changed && !textChanged) return line;
          changed = true;
          return JSON.stringify(sanitized.message);
        } catch {
          return line;
        }
      });
      if (!changed) return;
      await atomicWriteFile(target, next.join("\n"));
      migrated += 1;
    });
  }
  return migrated;
}
function removeOwnSessionId(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.prototype.hasOwnProperty.call(value, "sessionId")) return { value, changed: false };
  const { sessionId: _sessionId, ...safe } = value;
  return { value: safe, changed: true };
}
async function atomicWriteJson(target, value) {
  await atomicWriteFile(target, JSON.stringify(value, null, 2));
}
async function migrateLegacyActorMetadata() {
  const counts = { documents: 0, tickets: 0, approvals: 0 };
  const roomStore = await readStore();
  const roomMembers = new Map(roomStore.rooms.map((room) => [
    room.id,
    new Map(room.members.map((member) => [member.sessionId, member.handle]))
  ]));
  const migrateFiles = async (directory, pattern, migrate, key) => {
    let names;
    try {
      names = await fs8.readdir(directory);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    for (const name of names) {
      if (!pattern.test(name)) continue;
      const target = path9.join(directory, name);
      const raw = await fs8.readFile(target, "utf8");
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new Error(`Could not migrate legacy metadata in ${path9.basename(directory)}/${name}: invalid JSON`, { cause: error });
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      if (migrate(parsed, name)) {
        await atomicWriteJson(target, parsed);
        counts[key] += 1;
      }
    }
  };
  let workspaceRooms = [];
  try {
    workspaceRooms = await fs8.readdir(WORKSPACE_DIR);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  for (const roomId of workspaceRooms) {
    if (!/^r_[a-z0-9_]+$/.test(roomId)) continue;
    const target = docIndexFile(roomId);
    let raw;
    try {
      raw = await fs8.readFile(target, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Could not migrate legacy document metadata in workspace/${roomId}/index.json: invalid JSON`, { cause: error });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const index = parsed;
    let changed = false;
    if (Array.isArray(index.docs)) {
      for (const entry of index.docs) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const doc = entry;
        for (const key of ["author", "updatedBy"]) {
          const clean = removeOwnSessionId(doc[key]);
          if (clean.changed) {
            doc[key] = clean.value;
            changed = true;
          }
        }
        changed = redactPersistedTextRecord(doc) || changed;
        if (typeof doc.id === "string" && DOC_ID_RE.test(doc.id)) {
          const content = await readDocContent(roomId, doc);
          const redacted = redactSessionIdText(content);
          if (redacted !== content) {
            await writeDocContent(roomId, doc, redacted);
            changed = true;
          }
          const bytes = Buffer.byteLength(redacted, "utf8");
          if (doc.bytes !== bytes) {
            doc.bytes = bytes;
            changed = true;
          }
        }
      }
    }
    if (changed) {
      await atomicWriteJson(target, parsed);
      counts.documents += 1;
    }
  }
  await migrateFiles(
    TICKETS_DIR,
    /^r_[a-z0-9_]+\.json$/,
    (parsed, filename) => {
      let changed = false;
      const tickets = parsed.tickets;
      if (!Array.isArray(tickets)) return false;
      const roomId = filename.slice(0, -".json".length);
      const members = roomMembers.get(roomId);
      for (const entry of tickets) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const ticket = entry;
        for (const key of ["assignee", "createdBy"]) {
          const actor = ticket[key];
          const sessionId = actor && typeof actor === "object" && !Array.isArray(actor) && typeof actor.sessionId === "string" ? actor.sessionId : null;
          const clean = removeOwnSessionId(actor);
          if (clean.changed) {
            const currentHandle = sessionId ? members?.get(sessionId) : void 0;
            ticket[key] = currentHandle && clean.value && typeof clean.value === "object" ? { ...clean.value, handle: currentHandle } : clean.value;
            changed = true;
          }
        }
        if (Array.isArray(ticket.events)) {
          for (const eventEntry of ticket.events) {
            if (!eventEntry || typeof eventEntry !== "object" || Array.isArray(eventEntry)) continue;
            const event = eventEntry;
            const actor = event.by;
            const sessionId = actor && typeof actor === "object" && !Array.isArray(actor) && typeof actor.sessionId === "string" ? actor.sessionId : null;
            const clean = removeOwnSessionId(actor);
            if (clean.changed) {
              const currentHandle = sessionId ? members?.get(sessionId) : void 0;
              event.by = currentHandle && clean.value && typeof clean.value === "object" ? { ...clean.value, handle: currentHandle } : clean.value;
              changed = true;
            }
          }
        }
      }
      return redactPersistedTextRecord(parsed) || changed;
    },
    "tickets"
  );
  await migrateFiles(
    APPROVALS_DIR,
    /^r_[a-z0-9_]+\.json$/,
    (parsed) => {
      let changed = false;
      const approvals = parsed.approvals;
      if (!Array.isArray(approvals)) return false;
      for (const entry of approvals) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const approval = entry;
        const clean = removeOwnSessionId(approval.assignee);
        if (clean.changed) {
          approval.assignee = clean.value;
          changed = true;
        }
        if (approval.kind === "inquiry" && approval.decision && typeof approval.decision === "object" && !Array.isArray(approval.decision)) {
          const decision = approval.decision;
          if (typeof decision.value === "string") {
            const redacted = redactSessionIdText(decision.value);
            changed = redacted !== decision.value || changed;
            decision.value = redacted;
          }
        }
      }
      return redactPersistedTextRecord(parsed) || changed;
    },
    "approvals"
  );
  return counts;
}
async function migrateLegacySessionIdMetadata() {
  const messageFiles = await migrateMessageAuthorSessionIds();
  await acquireLock();
  let actors;
  try {
    actors = await migrateLegacyActorMetadata();
  } finally {
    await releaseLock();
  }
  const changed = messageFiles + actors.documents + actors.tickets + actors.approvals;
  if (changed) {
    console.log(`Agent Rooms: migrated legacy session id metadata in ${changed} persisted files (messages ${messageFiles}, docs ${actors.documents}, tickets ${actors.tickets}, approvals ${actors.approvals}).`);
  }
}
async function appendMessage(roomId, message) {
  await withMessageFileLock2(roomId, async () => {
    await ensureDirs();
    const safe = stripMessageAuthorSessionId(message).message;
    assertNoSessionIdText2(safe.text, "Message text");
    redactPersistedTextRecord(safe);
    await fs8.appendFile(roomFile(roomId), `${JSON.stringify(safe)}
`, "utf8");
  });
}
async function readMessages(roomId) {
  try {
    const raw = await fs8.readFile(roomFile(roomId), "utf8");
    const messages = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        const { message: sanitized } = stripMessageAuthorSessionId(parsed);
        if (sanitized && typeof sanitized === "object") redactPersistedTextRecord(sanitized);
        const message = sanitized;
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
    id: newId2("m"),
    roomId: room.id,
    ts: Date.now(),
    author: { kind: author.kind, handle: author.handle },
    text,
    mentions,
    ...silent ? { silent: true } : {},
    ...topic ? { topic } : {}
  };
}
function humanMentionHandle(room) {
  for (const handle of ["user", "you", "human"]) {
    if (!room.members.some((member) => member.handle === handle)) return handle;
  }
  return null;
}
function canonicalMention(value, room) {
  const handle = normalize(value).replace(/^@/, "");
  if (!HANDLE_RE2.test(handle)) return null;
  if (HUMAN_ALIASES.has(handle) && !room.members.some((member) => member.handle === handle)) {
    return humanMentionHandle(room) ?? handle;
  }
  return handle;
}
function parseMentions(text, explicit, room) {
  const found = /* @__PURE__ */ new Set();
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
function mentionsUser(message, room) {
  if (message.author.kind !== "agent") return false;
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
function visibleMessages(room, member, messages) {
  return messages.filter((message) => (
    // A notice is a system message the user must see: it counts as unread even
    // though it wakes nobody. Other system events stay out of the unread count.
    (message.author.kind !== "system" || message.notice === true) && message.ts > (member.lastReadAt ?? 0) && !(message.author.kind === "agent" && message.author.handle === member.handle)
  )).length;
}
var wakeState = defaultWakeState();
function readWakeEvents(value) {
  const events = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return events;
  for (const [id, raw] of Object.entries(value)) {
    if (!id || id.length > 200) continue;
    const entry = raw;
    const at = Number(entry.at);
    const roomId = typeof entry.roomId === "string" ? entry.roomId : "";
    const sessionId = typeof entry.sessionId === "string" ? entry.sessionId : "";
    const messageId = typeof entry.messageId === "string" ? entry.messageId : "";
    const label = typeof entry.label === "string" ? entry.label : "";
    const state = entry.state;
    if (!Number.isFinite(at) || !roomId || !sessionId || !messageId) continue;
    if (state !== "pending" && state !== "held" && state !== "delivered" && state !== "failed") continue;
    events[id] = {
      at,
      roomId,
      sessionId,
      messageId,
      label,
      state,
      ...Number.isFinite(Number(entry.deliveredAt)) ? { deliveredAt: Number(entry.deliveredAt) } : {}
    };
  }
  return events;
}
function readHostPromptLedger(value) {
  const ledger = defaultHostPromptLedger();
  if (!value || typeof value !== "object" || Array.isArray(value)) return ledger;
  const raw = value;
  if (Array.isArray(raw.events)) {
    for (const entry of raw.events) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const event = entry;
      const at = Number(event.at);
      const kind = event.kind;
      const outcome = event.outcome;
      if (!Number.isFinite(at) || at <= 0) continue;
      if (kind !== "agent" && kind !== "human" && kind !== "force") continue;
      if (outcome !== "accepted" && outcome !== "uncertain") continue;
      ledger.events.push({ at, kind, outcome });
    }
  }
  ledger.events.sort((a, b) => a.at - b.at);
  const cap = WAKE_HOST_PROMPT_LIMIT + 10;
  if (ledger.events.length > cap) ledger.events = ledger.events.slice(-cap);
  const lastLimitAt = Number(raw.lastLimitAt);
  if (Number.isFinite(lastLimitAt) && lastLimitAt > 0) ledger.lastLimitAt = lastLimitAt;
  const lastLimitUntil = Number(raw.lastLimitUntil);
  if (Number.isFinite(lastLimitUntil) && lastLimitUntil > 0) ledger.lastLimitUntil = lastLimitUntil;
  const probeStep = Number(raw.probeStep);
  if (Number.isFinite(probeStep) && probeStep >= 0) ledger.probeStep = Math.floor(probeStep);
  return ledger;
}
function readQuotaNotices(value) {
  const notices = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return notices;
  for (const [key, raw] of Object.entries(value)) {
    if (!key) continue;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw;
    if (typeof entry.episode !== "string" || !entry.episode) continue;
    notices[key] = {
      episode: entry.episode,
      ...typeof entry.warn80 === "boolean" ? { warn80: entry.warn80 } : {},
      ...typeof entry.full === "boolean" ? { full: entry.full } : {},
      ...typeof entry.recovered === "boolean" ? { recovered: entry.recovered } : {},
      ...typeof entry.at === "number" && Number.isFinite(entry.at) ? { at: entry.at } : {}
    };
  }
  return notices;
}
async function loadWakeState() {
  try {
    const raw = await fs8.readFile(WAKE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== VERSION) return;
    const saved = parsed.budget ?? { windowStart: Date.now(), agent: 0, human: 0, force: 0 };
    const split = typeof saved.agent === "number" && typeof saved.human === "number";
    const legacy = budgetCount(saved.count, WAKE_TOTAL_CEILING);
    const agent = split ? budgetCount(saved.agent, WAKE_AGENT_LIMIT) : Math.min(legacy, WAKE_AGENT_LIMIT);
    const human = split ? budgetCount(saved.human, WAKE_HUMAN_LIMIT) : Math.min(Math.max(0, legacy - agent), WAKE_HUMAN_LIMIT);
    const force = split ? budgetCount(saved.force, WAKE_FORCE_LIMIT) : 0;
    const rooms = readCountRecord(saved.rooms);
    const notices = {};
    if (parsed.notices && typeof parsed.notices === "object") {
      for (const [key, value] of Object.entries(parsed.notices)) {
        const entry = value;
        if (!entry || typeof entry !== "object") continue;
        const at = Number(entry.at);
        const pool = entry.pool;
        if (!Number.isFinite(at) || pool !== "agent" && pool !== "human" && pool !== "force") continue;
        const eventId = typeof entry.eventId === "string" ? entry.eventId : void 0;
        notices[key] = {
          at,
          pool,
          count: Math.max(0, Math.floor(Number(entry.count) || 0)),
          ...eventId ? { eventId } : {}
        };
      }
    }
    const events = readWakeEvents(parsed.events);
    const savedMetrics = parsed.metrics;
    const metricsStart = Number(savedMetrics?.windowStart) || Date.now();
    const metrics = savedMetrics && Date.now() - metricsStart < WAKE_METRICS_WINDOW_MS ? {
      windowStart: metricsStart,
      byRoom: readCountRecord(savedMetrics.byRoom),
      bySession: readCountRecord(savedMetrics.bySession),
      byReason: readCountRecord(savedMetrics.byReason)
    } : emptyWakeMetrics();
    wakeState = {
      v: VERSION,
      budget: {
        windowStart: Number(saved.windowStart) || Date.now(),
        agent,
        human,
        force,
        rooms
      },
      cursors: parsed.cursors && typeof parsed.cursors === "object" ? parsed.cursors : {},
      skipped: Number(parsed.skipped) || 0,
      pending: parsed.pending && typeof parsed.pending === "object" ? parsed.pending : {},
      notices,
      events,
      metrics,
      limits: defaultWakeLimits(),
      hostPrompt: readHostPromptLedger(parsed.hostPrompt),
      quotaNotices: readQuotaNotices(parsed.quotaNotices),
      ...parsed.quota && typeof parsed.quota === "object" && !Array.isArray(parsed.quota) ? { quota: parsed.quota } : {}
    };
    if (WAKE_AGENT_MODE === "off") await clearLegacyAgentPending();
    pruneHostPromptEvents(Date.now());
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.warn("Agent Rooms: could not read wake state:", error);
    }
  }
}
function ticketMember(room, actor) {
  if (!actor) return null;
  return room.members.find((member) => actor.handle && member.handle === actor.handle || actor.sessionId && member.sessionId === actor.sessionId) ?? null;
}
async function clearLegacyAgentPending() {
  const pending = wakeState.pending;
  if (!pending) return;
  const messagesByRoom = /* @__PURE__ */ new Map();
  const roomIds = new Set(Object.values(pending).flatMap((refs) => Array.isArray(refs) ? refs.map((ref) => ref.roomId).filter((id) => typeof id === "string") : []));
  for (const roomId of roomIds) {
    const messages = await readMessages(roomId);
    messagesByRoom.set(roomId, new Map(messages.map((message) => [message.id, message])));
  }
  let removed = 0;
  for (const [sessionId, refs] of Object.entries(pending)) {
    if (!Array.isArray(refs)) continue;
    const kept = refs.filter((ref) => {
      const author = messagesByRoom.get(ref.roomId)?.get(ref.id)?.author;
      if (author?.kind !== "agent") return true;
      removed += 1;
      return false;
    });
    if (kept.length) pending[sessionId] = kept;
    else delete pending[sessionId];
  }
  if (removed) {
    console.warn(`Agent Rooms: wake.agentMode=off cleared ${removed} legacy agent pending wake ref(s); user and unknown refs were preserved.`);
    await flushWakeState();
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
    const eligible = refs.some((ref) => !ref.hold && (Number(ref.attempts) || 0) <= MAX_WAKE_ATTEMPTS);
    if (!eligible) continue;
    armWake(sessionId, RESTORE_WAKE_DELAY_MS, "agent");
  }
  if (changed) await flushWakeState();
}
var saveChain = Promise.resolve();
var saveTimer = null;
function flushWakeState() {
  saveChain = saveChain.then(async () => {
    const now = Date.now();
    pruneHostPromptEvents(now);
    wakeState.quota = quotaSnapshotFor({ now });
    const payload = JSON.stringify(wakeState, null, 2);
    await ensureDirs();
    await atomicWriteFile(WAKE_FILE, payload);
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
var hostPromptReservations = /* @__PURE__ */ new Map();
var nextHostPromptReservationId = 0;
function hostPromptLimit() {
  const value = wakeState.limits?.hostPromptLimit;
  return Number.isInteger(value) && value >= HOST_PROMPT_LIMIT_MIN && value <= HOST_PROMPT_LIMIT_MAX ? value : WAKE_HOST_PROMPT_LIMIT;
}
function hostPromptWindow() {
  const value = wakeState.limits?.hostPromptWindowMs;
  return Number.isInteger(value) && value >= HOST_PROMPT_WINDOW_MIN && value <= HOST_PROMPT_WINDOW_MAX ? value : WAKE_HOST_PROMPT_WINDOW_MS;
}
function ensureHostPromptLedger() {
  if (!wakeState.hostPrompt || typeof wakeState.hostPrompt !== "object") {
    wakeState.hostPrompt = defaultHostPromptLedger();
  }
  if (!Array.isArray(wakeState.hostPrompt.events)) wakeState.hostPrompt.events = [];
  return wakeState.hostPrompt;
}
function pruneHostPromptEvents(now = Date.now()) {
  const ledger = ensureHostPromptLedger();
  const before = ledger.events;
  const cutoff = now - hostPromptWindow();
  let next = before.filter((event) => event.at > cutoff);
  const cap = hostPromptLimit() + 10;
  if (next.length > cap) next = next.slice(next.length - cap);
  if (next.some((event, index) => index > 0 && event.at < next[index - 1].at)) {
    next = [...next].sort((a, b) => a.at - b.at);
  }
  const changed = next.length !== before.length || next.some((event, index) => event !== before[index]);
  if (changed) ledger.events = next;
  return changed;
}
function pruneHostPrompt(now = Date.now()) {
  if (pruneHostPromptEvents(now)) scheduleSave();
}
function hostPromptUsed(now = Date.now()) {
  pruneHostPrompt(now);
  return ensureHostPromptLedger().events.length;
}
function hostPromptNextAt(now = Date.now()) {
  pruneHostPrompt(now);
  const events = ensureHostPromptLedger().events;
  const limit = hostPromptLimit();
  if (events.length < limit) return null;
  const index = Math.max(0, events.length - limit);
  return events[index].at + hostPromptWindow() + HOST_PROMPT_MARGIN_MS;
}
function hostPromptRetryAt(now = Date.now()) {
  const next = hostPromptNextAt(now);
  if (next !== null) return next;
  const until = ensureHostPromptLedger().lastLimitUntil;
  return typeof until === "number" && until > now ? until : null;
}
function hostPromptLimited(now = Date.now()) {
  return hostPromptRetryAt(now) !== null;
}
function hostPromptView(now = Date.now()) {
  const ledger = ensureHostPromptLedger();
  pruneHostPrompt(now);
  const events = ledger.events;
  const used = events.length;
  const limit = hostPromptLimit();
  const windowMs = hostPromptWindow();
  let nextAt = null;
  if (used >= limit) {
    const index = Math.max(0, used - limit);
    nextAt = events[index].at + windowMs + HOST_PROMPT_MARGIN_MS;
  } else if ((ledger.lastLimitUntil ?? 0) > now) {
    nextAt = ledger.lastLimitUntil;
  }
  return {
    used,
    limit,
    windowMs,
    nextAt,
    resetAt: used > 0 ? events[used - 1].at + windowMs : null,
    limited: nextAt !== null,
    observedLimitAt: ledger.lastLimitAt ?? null
  };
}
function reserveHostPrompt(kind, options = {}) {
  const now = Date.now();
  pruneHostPrompt(now);
  if (!options.allowOverLimit && hostPromptLimited(now)) return null;
  const ledger = ensureHostPromptLedger();
  const event = { at: now, kind, outcome: "uncertain" };
  ledger.events.push(event);
  if (ledger.events.length > 1 && ledger.events[ledger.events.length - 2].at > now) {
    ledger.events.sort((a, b) => a.at - b.at);
  }
  nextHostPromptReservationId += 1;
  hostPromptReservations.set(nextHostPromptReservationId, event);
  scheduleSave();
  return {
    reservationId: nextHostPromptReservationId,
    at: now,
    kind,
    allowOverLimit: Boolean(options.allowOverLimit)
  };
}
function settleHostPrompt(reservation, outcome, now = Date.now()) {
  const ledger = ensureHostPromptLedger();
  const event = hostPromptReservations.get(reservation.reservationId) ?? null;
  hostPromptReservations.delete(reservation.reservationId);
  const release = () => {
    if (!event) return;
    const index = ledger.events.indexOf(event);
    if (index >= 0) ledger.events.splice(index, 1);
  };
  if (outcome === "keep-uncertain") {
    scheduleSave();
    return hostPromptRetryAt(now);
  }
  if (outcome === "accepted") {
    if (event) event.outcome = "accepted";
    delete ledger.probeStep;
    delete ledger.lastLimitUntil;
    pruneHostPromptEvents(now);
    scheduleSave();
    return hostPromptRetryAt(now);
  }
  release();
  if (outcome === "drop") {
    scheduleSave();
    return hostPromptRetryAt(now);
  }
  pruneHostPromptEvents(now);
  ledger.lastLimitAt = now;
  const exact = hostPromptNextAt(now);
  if (exact !== null) {
    ledger.lastLimitUntil = exact;
  } else {
    const step = Math.max(0, Math.floor(Number(ledger.probeStep) || 0));
    const backoff = Math.min(HOST_PROMPT_PROBE_MAX_MS, HOST_PROMPT_PROBE_BASE_MS * 2 ** step);
    ledger.probeStep = step + 1;
    ledger.lastLimitUntil = now + backoff;
  }
  scheduleSave();
  return hostPromptRetryAt(now);
}
var MAX_PENDING_PER_SESSION = 50;
var MAX_WAKE_ATTEMPTS = 5;
var RESTORE_WAKE_DELAY_MS = 750;
var MAX_WAKE_EVENTS = 1e3;
var WAKE_EVENT_KEEP_MS = 7 * 24 * 60 * 60 * 1e3;
var refKey = (ref) => `${ref.roomId}|${ref.id}`;
function rememberPending(sessionId, message) {
  if (!wakeState.pending) wakeState.pending = {};
  const list = wakeState.pending[sessionId] ?? (wakeState.pending[sessionId] = []);
  const key = refKey(message);
  if (list.some((ref) => refKey(ref) === key)) return;
  const event = message.systemWake;
  list.push({
    roomId: message.roomId,
    id: message.id,
    attempts: 0,
    ...event ? { eventId: event.id, event: event.label } : {}
  });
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
function setPendingReason(sessionId, messages, reason, now = Date.now()) {
  const list = wakeState.pending?.[sessionId];
  if (!list || !messages.length) return;
  const keys = new Set(messages.map(refKey));
  let changed = false;
  for (const ref of list) {
    if (!keys.has(refKey(ref))) continue;
    if (reason) {
      if (ref.reason !== reason) {
        ref.reason = reason;
        changed = true;
      }
      if (ref.queuedAt === void 0) {
        ref.queuedAt = now;
        changed = true;
      }
    } else {
      if (ref.reason !== void 0) {
        delete ref.reason;
        changed = true;
      }
      if (ref.queuedAt !== void 0) {
        delete ref.queuedAt;
        changed = true;
      }
    }
  }
  if (changed) scheduleSave();
}
function pruneWakeEvents(now = Date.now()) {
  const events = wakeState.events;
  if (!events) return;
  let changed = false;
  for (const [id, event] of Object.entries(events)) {
    if ((event.state === "delivered" || event.state === "failed") && now - event.at > WAKE_EVENT_KEEP_MS) {
      delete events[id];
      changed = true;
    }
  }
  const remaining = Object.entries(events);
  if (remaining.length > MAX_WAKE_EVENTS) {
    const finished = remaining.filter(([, event]) => event.state === "delivered" || event.state === "failed").sort((a, b) => a[1].at - b[1].at);
    const drop = Math.min(finished.length, remaining.length - MAX_WAKE_EVENTS);
    for (const [id] of finished.slice(0, drop)) {
      delete events[id];
      changed = true;
    }
  }
  if (changed) scheduleSave();
}
function setWakeEventState(messages, state) {
  if (!wakeState.events) return;
  const now = Date.now();
  let changed = false;
  for (const message of messages) {
    const event = message.systemWake;
    if (!event) continue;
    const record = wakeState.events[event.id];
    if (!record) continue;
    if (record.state === state && (state !== "delivered" || record.deliveredAt)) continue;
    record.state = state;
    if (state === "delivered") record.deliveredAt = now;
    else delete record.deliveredAt;
    changed = true;
  }
  if (changed) scheduleSave();
}
function setPendingHold(sessionId, messages, hold) {
  const list = wakeState.pending?.[sessionId];
  if (!list) return;
  const keys = new Set(messages.map(refKey));
  let changed = false;
  for (const ref of list) {
    if (!keys.has(refKey(ref)) || Boolean(ref.hold) === hold) continue;
    if (hold) ref.hold = true;
    else delete ref.hold;
    changed = true;
  }
  if (changed) {
    setWakeEventState(messages, hold ? "held" : "pending");
    scheduleSave();
  }
}
async function resolvePending(sessionId) {
  const refs = [...wakeState.pending?.[sessionId] ?? []];
  if (!refs.length) return { messages: [], refs: [] };
  const cache = /* @__PURE__ */ new Map();
  const messages = [];
  const kept = [];
  const owed = [];
  for (const ref of refs) {
    let list = cache.get(ref.roomId);
    if (!list) {
      list = await readMessages(ref.roomId);
      cache.set(ref.roomId, list);
    }
    const message = list.find((entry) => entry.id === ref.id);
    if (!message) continue;
    kept.push(ref);
    if (ref.hold) continue;
    messages.push(message);
    owed.push(ref);
  }
  if (kept.length !== refs.length) {
    if (kept.length) wakeState.pending[sessionId] = kept;
    else delete wakeState.pending[sessionId];
    scheduleSave();
  }
  messages.sort((a, b) => a.ts - b.ts);
  return { messages, refs: owed };
}
function refundBudget(windowStart, kind) {
  if (wakeState.budget.windowStart !== windowStart) return;
  if (wakeState.budget[kind] <= 0) return;
  wakeState.budget[kind] -= 1;
  scheduleSave();
}
function wakeWindowExpired(now = Date.now()) {
  return now - wakeState.budget.windowStart >= WAKE_WINDOW_MS;
}
function resetWakeWindow(now) {
  const budget = wakeState.budget;
  budget.windowStart = now;
  budget.agent = 0;
  budget.human = 0;
  budget.force = 0;
  budget.rooms = {};
}
function roomAgentUsed(roomId) {
  if (wakeWindowExpired()) return 0;
  return budgetCount(wakeState.budget.rooms?.[roomId], WAKE_ROOM_COUNT_MAX);
}
function roomAgentFull(roomId) {
  return WAKE_ROOM_LIMIT > 0 && roomAgentUsed(roomId) >= WAKE_ROOM_LIMIT;
}
function takeRoomAgentBudgets(roomIds) {
  const budget = wakeState.budget;
  if (!budget.rooms) budget.rooms = {};
  for (const roomId of new Set(roomIds)) {
    budget.rooms[roomId] = budgetCount(budget.rooms[roomId], WAKE_ROOM_COUNT_MAX) + 1;
  }
  scheduleSave();
}
function refundRoomAgentBudgets(windowStart, roomIds) {
  if (wakeState.budget.windowStart !== windowStart) return;
  const rooms = wakeState.budget.rooms;
  if (!rooms) return;
  let changed = false;
  for (const roomId of new Set(roomIds)) {
    const used = budgetCount(rooms[roomId], WAKE_ROOM_COUNT_MAX);
    if (used <= 0) continue;
    if (used === 1) delete rooms[roomId];
    else rooms[roomId] = used - 1;
    changed = true;
  }
  if (changed) scheduleSave();
}
function activeMetrics(now = Date.now()) {
  if (!wakeState.metrics || now - wakeState.metrics.windowStart >= WAKE_METRICS_WINDOW_MS) {
    wakeState.metrics = { ...emptyWakeMetrics(), windowStart: now };
    scheduleSave();
  }
  return wakeState.metrics;
}
function bumpMetric(counts, key, by = 1) {
  counts[key] = (counts[key] ?? 0) + by;
}
function recordWakeMetric(roomIds, sessionId, reason) {
  const metrics = activeMetrics();
  for (const roomId of new Set(roomIds)) {
    if (roomId) bumpMetric(metrics.byRoom, roomId);
  }
  if (sessionId) bumpMetric(metrics.bySession, sessionId);
  bumpMetric(metrics.byReason, reason);
  scheduleSave();
}
function metricsView() {
  return activeMetrics();
}
function poolLimit(kind) {
  return kind === "human" ? WAKE_HUMAN_LIMIT : kind === "force" ? WAKE_FORCE_LIMIT : WAKE_AGENT_LIMIT;
}
function budgetView() {
  const now = Date.now();
  const expired = wakeWindowExpired(now);
  const agent = expired ? 0 : wakeState.budget.agent;
  const human = expired ? 0 : wakeState.budget.human;
  const force = expired ? 0 : wakeState.budget.force;
  const rooms = expired ? {} : { ...wakeState.budget.rooms ?? {} };
  const total = agent + human + force;
  return {
    windowStart: expired ? now : wakeState.budget.windowStart,
    resetAt: expired ? now + WAKE_WINDOW_MS : wakeState.budget.windowStart + WAKE_WINDOW_MS,
    skipped: wakeState.skipped,
    agent: { used: agent, limit: WAKE_AGENT_LIMIT },
    human: { used: human, limit: WAKE_HUMAN_LIMIT },
    force: { used: force, limit: WAKE_FORCE_LIMIT },
    // Per-room agent usage in the same hourly window. The panel does not need
    // it yet; state and tests use it to explain a room-budget queue.
    agentRooms: { limit: WAKE_ROOM_LIMIT, used: rooms },
    total: { used: total, limit: WAKE_TOTAL_CEILING },
    // Kept beside the pools so an older panel still shows a sane number.
    used: total,
    limit: WAKE_TOTAL_CEILING
  };
}
function canTakeBudget(kind) {
  const now = Date.now();
  if (wakeWindowExpired(now)) resetWakeWindow(now);
  return wakeState.budget[kind] < poolLimit(kind);
}
function takeBudget(kind) {
  const now = Date.now();
  const budget = wakeState.budget;
  if (wakeWindowExpired(now)) resetWakeWindow(now);
  if (budget[kind] >= poolLimit(kind)) {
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
function armWake(sessionId, delay, kind, options = {}) {
  const existing = wakeTimers.get(sessionId);
  const wait = Math.max(0, delay);
  if (existing) {
    const remaining = existing.dueAt - Date.now();
    if (kind === "agent") {
      if (existing.hostBlocked) return;
      if (!existing.roomBlocked) return;
      if (wait >= remaining) return;
    } else if (remaining <= WAKE_DEBOUNCE_MS) {
      return;
    }
    clearTimeout(existing.timer);
  }
  const dueAt = options.dueAt ?? Date.now() + wait;
  const timer = setTimeout(() => {
    wakeTimers.delete(sessionId);
    void deliverWake(sessionId, { hintKind: kind });
  }, Math.max(0, dueAt - Date.now()));
  timer.unref?.();
  wakeTimers.set(sessionId, {
    timer,
    dueAt,
    kind,
    ...options.roomBlocked ? { roomBlocked: true } : {},
    ...options.hostBlocked ? { hostBlocked: true } : {}
  });
}
function disarmWake(sessionId) {
  const existing = wakeTimers.get(sessionId);
  if (!existing) return;
  clearTimeout(existing.timer);
  wakeTimers.delete(sessionId);
}
var POOL_LABEL = { agent: "agent", human: "human", force: "force" };
function reasonForPool(kind) {
  return `${kind}-budget`;
}
function formatNoticeClock(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}
function pendingMessageCount(roomId) {
  const ids = /* @__PURE__ */ new Set();
  for (const refs of Object.values(wakeState.pending ?? {})) {
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) if (ref.roomId === roomId) ids.add(ref.id);
  }
  return ids.size;
}
function roomHasPending(roomId) {
  for (const refs of Object.values(wakeState.pending ?? {})) {
    if (Array.isArray(refs) && refs.some((ref) => ref.roomId === roomId)) return true;
  }
  return false;
}
var QUOTA_GUIDANCE_TEXT = "\u7D27\u6025\u4E8B\u9879\u53EF\u6539\u4E3A\u76F4\u63A5\u79C1\u804A\u5BF9\u65B9\u8D1F\u8D23\u4EBA\uFF0C\u975E\u7D27\u6025\u7B49\u5F85\u81EA\u52A8\u91CD\u8BD5\uFF1B\u623F\u95F4\u4FDD\u7559\u5DE5\u5355/\u6587\u6863\u8BB0\u5F55\u3002";
var QUOTA_OFF_GUIDANCE_TEXT = "\u5BBF\u4E3B\u989D\u5EA6\u7559\u7ED9\u7528\u6237\uFF0Cagent \u534F\u4F5C\u8BF7\u8D70\u79C1\u804A\uFF1B\u5982\u7528\u6237\u989D\u5EA6\u7D27\u5F20\u53EF\u7A0D\u5019\u91CD\u8BD5\u3002";
function makeQuotaPool(used, limit) {
  const safeUsed = Math.max(0, Math.floor(Number(used) || 0));
  const safeLimit = Math.max(0, Math.floor(Number(limit) || 0));
  const remaining = safeLimit > 0 ? Math.max(0, safeLimit - safeUsed) : 0;
  const percent = safeLimit > 0 ? Math.min(100, Math.round(safeUsed / safeLimit * 100)) : 0;
  return {
    used: safeUsed,
    limit: safeLimit,
    remaining,
    percent,
    full: safeLimit > 0 && safeUsed >= safeLimit
  };
}
function quotaSnapshotFor(options = {}) {
  const now = options.now ?? Date.now();
  const view = budgetView();
  const host2 = hostPromptView(now);
  const rawWarn = Number(wakeState.limits?.quotaWarnPercent);
  const warnPercent = Number.isInteger(rawWarn) && rawWarn >= 1 && rawWarn <= 100 ? rawWarn : QUOTA_WARN_PERCENT;
  const scope = options.roomIds ? new Set(options.roomIds) : null;
  const exclude = options.excludePending;
  const roomQueues2 = /* @__PURE__ */ new Map();
  let queuedMentions = 0;
  let queuedNextAt = null;
  let queuedHostReason = false;
  for (const [sessionId, refs] of Object.entries(wakeState.pending ?? {})) {
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      if (!ref || typeof ref.roomId !== "string") continue;
      if (scope && !scope.has(ref.roomId)) continue;
      if (exclude && exclude.sessionId === sessionId && exclude.keys.has(`${ref.roomId}|${ref.id}`)) continue;
      const timerDue = wakeTimers.get(sessionId)?.dueAt ?? null;
      const isHostReason = ref.reason === "host-limit";
      if (isHostReason) queuedHostReason = true;
      let nextAt;
      if (isHostReason) nextAt = host2.nextAt ?? timerDue;
      else if (timerDue !== null) nextAt = timerDue;
      else if (!ref.hold) nextAt = view.resetAt;
      else nextAt = null;
      queuedMentions += 1;
      if (nextAt !== null) {
        queuedNextAt = queuedNextAt === null ? nextAt : Math.min(queuedNextAt, nextAt);
      }
      let entry = roomQueues2.get(ref.roomId);
      if (!entry) {
        entry = { mentions: 0, nextAt: null, reasons: /* @__PURE__ */ new Set(), hostReason: false };
        roomQueues2.set(ref.roomId, entry);
      }
      entry.mentions += 1;
      if (ref.reason) entry.reasons.add(ref.reason);
      if (isHostReason) entry.hostReason = true;
      if (nextAt !== null) {
        entry.nextAt = entry.nextAt === null ? nextAt : Math.min(entry.nextAt, nextAt);
      }
    }
  }
  const roomIds = /* @__PURE__ */ new Set();
  for (const id of knownRoomIds) roomIds.add(id);
  for (const id of Object.keys(view.agentRooms?.used ?? {})) roomIds.add(id);
  for (const id of roomQueues2.keys()) roomIds.add(id);
  if (scope) {
    for (const id of [...roomIds]) if (!scope.has(id)) roomIds.delete(id);
  }
  const rooms = {};
  const roomEntries = [];
  for (const roomId of [...roomIds].sort()) {
    const roomUsed = Math.max(0, Math.floor(Number(view.agentRooms?.used?.[roomId]) || 0));
    const agentPool = makeQuotaPool(roomUsed, view.agentRooms.limit);
    const queuedRoom = roomQueues2.get(roomId);
    const reasons = [...queuedRoom?.reasons ?? []].sort();
    const mentions = queuedRoom?.mentions ?? 0;
    let level = "ok";
    if (queuedRoom?.hostReason || host2.limited && mentions > 0) level = "host-limit";
    else if (agentPool.full) level = "full";
    else if (agentPool.limit > 0 && roomUsed * 100 >= warnPercent * agentPool.limit) level = "warn";
    else if (mentions > 0) level = "warn";
    const entry = {
      roomId,
      agent: agentPool,
      queued: {
        mentions,
        nextAt: queuedRoom?.nextAt ?? null,
        reasons
      },
      level
    };
    rooms[roomId] = entry;
    roomEntries.push(entry);
  }
  const pools = {
    agent: makeQuotaPool(view.agent.used, view.agent.limit),
    human: makeQuotaPool(view.human.used, view.human.limit),
    force: makeQuotaPool(view.force.used, view.force.limit),
    total: { used: Math.max(0, Math.floor(view.total.used)), limit: Math.max(0, Math.floor(view.total.limit)) }
  };
  const queuedHostLimited = queuedHostReason || host2.limited;
  const poolFull = pools.agent.full || pools.human.full || pools.force.full;
  const poolWarn = [pools.agent, pools.human, pools.force].some((pool) => pool.limit > 0 && pool.used * 100 >= warnPercent * pool.limit);
  const hostWarn = host2.limit > 0 && host2.used * 100 >= warnPercent * host2.limit;
  const roomFull = WAKE_AGENT_MODE === "legacy" && roomEntries.some((entry) => entry.level === "full");
  const roomWarn = roomEntries.some((entry) => entry.level === "host-limit") || WAKE_AGENT_MODE === "legacy" && roomEntries.some((entry) => entry.level === "warn");
  const userPoolFull = pools.human.full || pools.force.full;
  let overallLevel = "ok";
  if (host2.limited || queuedHostLimited) overallLevel = "host-limit";
  else if (host2.used >= host2.limit) overallLevel = "full";
  else if (WAKE_AGENT_MODE === "off" && userPoolFull) overallLevel = "warn";
  else if (poolFull || roomFull) overallLevel = "full";
  else if (poolWarn || hostWarn || roomWarn || queuedMentions > 0) overallLevel = "warn";
  let guidanceLevel;
  if (overallLevel === "host-limit" || overallLevel === "full") guidanceLevel = "limited";
  else if (overallLevel === "warn" || queuedMentions > 0) guidanceLevel = "near-limit";
  else guidanceLevel = "normal";
  const guidanceText = guidanceLevel === "normal" ? null : WAKE_AGENT_MODE === "off" ? QUOTA_OFF_GUIDANCE_TEXT : QUOTA_GUIDANCE_TEXT;
  return {
    asOf: now,
    warnPercent,
    hostPrompt: {
      used: host2.used,
      limit: host2.limit,
      windowMs: host2.windowMs,
      remaining: Math.max(0, host2.limit - host2.used),
      nextAt: host2.nextAt,
      resetAt: host2.resetAt,
      limited: host2.limited,
      observedLimitAt: host2.observedLimitAt
    },
    pools,
    rooms,
    overallLevel,
    queued: {
      mentions: queuedMentions,
      nextAt: queuedNextAt,
      hostLimited: queuedHostLimited
    },
    guidance: {
      level: guidanceLevel,
      text: guidanceText
    }
  };
}
function quotaPromptTail(snapshot, roomId) {
  const host2 = snapshot.hostPrompt;
  const hostSuffix = host2.limited && host2.nextAt !== null ? `\uFF08\u6700\u65E9 ${formatNoticeClock(host2.nextAt)} \u81EA\u52A8\u91CD\u8BD5\uFF09` : "";
  const roomPool = roomId && snapshot.rooms?.[roomId] ? snapshot.rooms[roomId].agent : makeQuotaPool(roomId ? roomAgentUsed(roomId) : 0, WAKE_ROOM_LIMIT);
  const lines = [
    WAKE_AGENT_MODE === "off" ? `\u7528\u6237\u5524\u9192\u989D\u5EA6\uFF08\u5BBF\u4E3B\u4E13\u7528\uFF09\uFF1A${host2.used}/${host2.limit}\uFF08\u5269 ${Math.max(0, host2.limit - host2.used)}\uFF09 \xB7 \u7528\u6237\u63D0\u53CA ${snapshot.pools.human.used}/${snapshot.pools.human.limit} \xB7 \u5BA1\u6279/\u4F18\u5148 ${snapshot.pools.force.used}/${snapshot.pools.force.limit} \xB7 \u6392\u961F ${snapshot.queued.mentions}\u3002\u5BBF\u4E3B\u989D\u5EA6\u7559\u7ED9\u7528\u6237\uFF0Cagent \u534F\u4F5C\u8BF7\u8D70\u79C1\u804A\u3002` : `\u5524\u9192\u989D\u5EA6\uFF1A\u5BBF\u4E3B ${host2.used}/${host2.limit}${hostSuffix} \xB7 agent ${snapshot.pools.agent.used}/${snapshot.pools.agent.limit} \xB7 human ${snapshot.pools.human.used}/${snapshot.pools.human.limit} \xB7 force ${snapshot.pools.force.used}/${snapshot.pools.force.limit} \xB7 \u672C\u623F ${roomPool.used}/${roomPool.limit}\uFF1B\u6392\u961F ${snapshot.queued.mentions}\u3002`
  ];
  if (snapshot.guidance.text) lines.push(snapshot.guidance.text);
  return lines;
}
function quotaSignature(snapshot) {
  const { asOf: _asOf, ...rest } = snapshot;
  return JSON.stringify(rest);
}
function syncQuotaSnapshot(now = Date.now()) {
  const next = quotaSnapshotFor({ now });
  const previous = wakeState.quota;
  wakeState.quota = next;
  if (!previous || quotaSignature(previous) !== quotaSignature(next)) scheduleSave();
}
var QUOTA_NOTICE_MIN_GAP_MS = 6e4;
var QUOTA_RECOVERY_HYSTERESIS = 5;
var evaluatingQuotaNotices = false;
function quotaScopeGapElapsed(records, base, currentKey, now) {
  let latest = 0;
  for (const [key, state] of Object.entries(records)) {
    const matches = base === "host" ? key === "host" : key.startsWith(`${base}|`);
    if (!matches || key === currentKey) continue;
    if (typeof state.at === "number" && Number.isFinite(state.at)) {
      latest = Math.max(latest, state.at);
    }
  }
  return latest === 0 || now - latest >= QUOTA_NOTICE_MIN_GAP_MS;
}
function quotaScopeActive(state) {
  return Boolean(state && !state.recovered && (state.warn80 || state.full));
}
function quotaWarnReached(used, limit, warnPercent) {
  return limit > 0 && used > 0 && used * 100 >= warnPercent * limit;
}
function quotaRecoveredReached(used, limit, warnPercent) {
  const threshold = Math.max(1, warnPercent - QUOTA_RECOVERY_HYSTERESIS);
  return limit <= 0 || used * 100 < threshold * limit;
}
function roomHasQuotaAudience(room) {
  return leadSessionOf(room) !== null;
}
async function queueQuotaNotice(room, text) {
  const message = messageFor(
    room,
    { kind: "system", handle: "rooms" },
    text,
    [],
    true
  );
  message.notice = true;
  await appendMessage(room.id, message);
  return message.id;
}
async function evaluateQuotaNotices(now = Date.now(), existingStore) {
  if (evaluatingQuotaNotices) return;
  evaluatingQuotaNotices = true;
  try {
    const store = existingStore ?? await readStore();
    const rooms = store.rooms.filter(roomHasQuotaAudience);
    if (!rooms.length) return;
    if (!wakeState.quotaNotices) wakeState.quotaNotices = {};
    const states = wakeState.quotaNotices;
    const view = budgetView();
    const snapshot = quotaSnapshotFor({ now });
    const warnPercent = snapshot.warnPercent;
    const plans = [];
    const host2 = snapshot.hostPrompt;
    const hostFull = host2.used >= host2.limit;
    const hostWarn = !hostFull && (host2.limited || quotaWarnReached(host2.used, host2.limit, warnPercent));
    const hostRecoveredNow = !host2.limited && quotaRecoveredReached(host2.used, host2.limit, warnPercent);
    const hostPercent = host2.limit > 0 ? Math.min(100, Math.round(host2.used / host2.limit * 100)) : 0;
    const hostLabel = WAKE_AGENT_MODE === "off" ? `\u7528\u6237\u5524\u9192\u989D\u5EA6\uFF08\u5BBF\u4E3B ${host2.limit}/h\uFF09 ${host2.used}/${host2.limit}${host2.limited && host2.used < host2.limit ? "\uFF08\u9650\u6D41\uFF09" : `\uFF08${hostPercent}%\uFF09`}\uFF1B\u5BBF\u4E3B\u989D\u5EA6\u7559\u7ED9\u7528\u6237\uFF0Cagent \u534F\u4F5C\u8BF7\u8D70\u79C1\u804A` : `\u5BBF\u4E3B ${host2.used}/${host2.limit}${host2.limited && host2.used < host2.limit ? "\uFF08\u9650\u6D41\uFF09" : `\uFF08${hostPercent}%\uFF09`}`;
    const hostEvents = ensureHostPromptLedger().events;
    const hostWarnWhen = hostEvents.length ? hostEvents[0].at + hostPromptWindow() : view.resetAt;
    const hostRetryWhen = host2.nextAt ?? host2.resetAt ?? view.resetAt;
    const hostState = states.host;
    if (quotaScopeActive(hostState) && hostState) {
      if (hostRecoveredNow) {
        plans.push({
          action: "recovery",
          base: "host",
          key: "host",
          episode: hostState.episode,
          scopeKind: "host",
          label: hostLabel,
          recoveryName: "\u5BBF\u4E3B",
          used: host2.used,
          limit: host2.limit,
          when: view.resetAt,
          existing: hostState
        });
      } else if (hostFull && !hostState.full) {
        plans.push({
          action: "full",
          base: "host",
          key: "host",
          episode: hostState.episode,
          scopeKind: "host",
          label: hostLabel,
          recoveryName: "\u5BBF\u4E3B",
          used: host2.used,
          limit: host2.limit,
          when: hostRetryWhen,
          existing: hostState
        });
      } else if (hostWarn && !hostState.warn80 && !hostState.full) {
        plans.push({
          action: "warn",
          base: "host",
          key: "host",
          episode: hostState.episode,
          scopeKind: "host",
          label: hostLabel,
          recoveryName: "\u5BBF\u4E3B",
          used: host2.used,
          limit: host2.limit,
          when: hostWarnWhen,
          existing: hostState
        });
      }
    } else if (hostFull || hostWarn) {
      const hostGapOk = !hostState || typeof hostState.at !== "number" || !Number.isFinite(hostState.at) || now - hostState.at >= QUOTA_NOTICE_MIN_GAP_MS;
      if (hostGapOk) {
        const episode = String(now);
        plans.push({
          action: hostFull ? "full" : "warn",
          base: "host",
          key: "host",
          episode,
          scopeKind: "host",
          label: hostLabel,
          recoveryName: "\u5BBF\u4E3B",
          used: host2.used,
          limit: host2.limit,
          when: hostFull ? hostRetryWhen : hostWarnWhen
        });
      }
    }
    for (const pool of ["agent", "human", "force"]) {
      if (WAKE_AGENT_MODE === "off" && pool === "agent") continue;
      const scope = snapshot.pools[pool];
      if (scope.limit <= 0) continue;
      const base = `pool|${pool}`;
      const episode = String(view.windowStart);
      const key = `${base}|${episode}`;
      const full = scope.full;
      const warn = !full && quotaWarnReached(scope.used, scope.limit, warnPercent);
      const recoveredNow = quotaRecoveredReached(scope.used, scope.limit, warnPercent);
      const label = WAKE_AGENT_MODE === "off" ? `${pool === "human" ? "\u7528\u6237\u63D0\u53CA" : "\u5BA1\u6279/\u4F18\u5148"} ${scope.used}/${scope.limit}\uFF1B\u5BBF\u4E3B\u989D\u5EA6\u7559\u7ED9\u7528\u6237\uFF0Cagent \u534F\u4F5C\u8BF7\u8D70\u79C1\u804A` : `\u5168\u5C40 ${pool} ${scope.used}/${scope.limit}`;
      const recoveryName = `\u5168\u5C40 ${pool}`;
      const previousActive = Object.entries(states).filter(([entryKey, entry]) => entryKey.startsWith(`${base}|`) && entryKey !== key && quotaScopeActive(entry));
      let recovering = false;
      if (recoveredNow) {
        for (const [oldKey, oldState] of previousActive) {
          plans.push({
            action: "recovery",
            base,
            key: oldKey,
            episode: oldState.episode,
            scopeKind: "pool",
            label,
            recoveryName,
            used: scope.used,
            limit: scope.limit,
            when: view.resetAt,
            existing: oldState
          });
          recovering = true;
        }
      }
      if (recovering) continue;
      const state = states[key];
      if (state?.recovered) continue;
      if (state && (state.warn80 || state.full)) {
        if (recoveredNow) {
          plans.push({
            action: "recovery",
            base,
            key,
            episode: state.episode,
            scopeKind: "pool",
            label,
            recoveryName,
            used: scope.used,
            limit: scope.limit,
            when: view.resetAt,
            existing: state
          });
        } else if (full && !state.full) {
          plans.push({
            action: "full",
            base,
            key,
            episode,
            scopeKind: "pool",
            label,
            recoveryName,
            used: scope.used,
            limit: scope.limit,
            when: view.resetAt,
            existing: state
          });
        } else if (warn && !state.warn80 && !state.full) {
          plans.push({
            action: "warn",
            base,
            key,
            episode,
            scopeKind: "pool",
            label,
            recoveryName,
            used: scope.used,
            limit: scope.limit,
            when: view.resetAt,
            existing: state
          });
        }
      } else if (full || warn) {
        if (quotaScopeGapElapsed(states, base, key, now)) {
          plans.push({
            action: full ? "full" : "warn",
            base,
            key,
            episode,
            scopeKind: "pool",
            label,
            recoveryName,
            used: scope.used,
            limit: scope.limit,
            when: view.resetAt
          });
        }
      }
    }
    for (const room of rooms) {
      const roomScope = snapshot.rooms?.[room.id]?.agent;
      if (WAKE_AGENT_MODE === "off") continue;
      if (!roomScope || roomScope.limit <= 0) continue;
      const base = `room|${room.id}|agent`;
      const episode = String(view.windowStart);
      const key = `${base}|${episode}`;
      const used = roomScope.used;
      const limit = roomScope.limit;
      const full = roomScope.full;
      const warn = !full && quotaWarnReached(used, limit, warnPercent);
      const recoveredNow = quotaRecoveredReached(used, limit, warnPercent);
      const label = `\u672C\u623F agent ${used}/${limit}`;
      const recoveryName = "\u672C\u623F agent";
      const previousActive = Object.entries(states).filter(([entryKey, entry]) => entryKey.startsWith(`${base}|`) && entryKey !== key && quotaScopeActive(entry));
      let recovering = false;
      if (recoveredNow) {
        for (const [oldKey, oldState] of previousActive) {
          plans.push({
            action: "recovery",
            base,
            key: oldKey,
            episode: oldState.episode,
            scopeKind: "room",
            roomId: room.id,
            label,
            recoveryName,
            used,
            limit,
            when: view.resetAt,
            existing: oldState
          });
          recovering = true;
        }
      }
      if (recovering) continue;
      const state = states[key];
      if (state?.recovered) continue;
      if (state && (state.warn80 || state.full)) {
        if (recoveredNow) {
          plans.push({
            action: "recovery",
            base,
            key,
            episode: state.episode,
            scopeKind: "room",
            roomId: room.id,
            label,
            recoveryName,
            used,
            limit,
            when: view.resetAt,
            existing: state
          });
        } else if (full && !state.full) {
          plans.push({
            action: "full",
            base,
            key,
            episode,
            scopeKind: "room",
            roomId: room.id,
            label,
            recoveryName,
            used,
            limit,
            when: view.resetAt,
            existing: state
          });
        } else if (warn && !state.warn80 && !state.full) {
          plans.push({
            action: "warn",
            base,
            key,
            episode,
            scopeKind: "room",
            roomId: room.id,
            label,
            recoveryName,
            used,
            limit,
            when: view.resetAt,
            existing: state
          });
        }
      } else if (full || warn) {
        if (quotaScopeGapElapsed(states, base, key, now)) {
          plans.push({
            action: full ? "full" : "warn",
            base,
            key,
            episode,
            scopeKind: "room",
            roomId: room.id,
            label,
            recoveryName,
            used,
            limit,
            when: view.resetAt
          });
        }
      }
    }
    if (!plans.length) return;
    const delivered = /* @__PURE__ */ new Set();
    for (const room of rooms) {
      const applicable = plans.filter((plan) => !plan.roomId || plan.roomId === room.id);
      if (!applicable.length) continue;
      const queuedHere = pendingMessageCount(room.id) > 0;
      const warnPlans = applicable.filter((plan) => plan.action === "warn");
      const fullPlans = applicable.filter((plan) => plan.action === "full");
      const recoveryPlans = applicable.filter((plan) => plan.action === "recovery");
      if (warnPlans.length) {
        const when = formatNoticeClock(Math.min(...warnPlans.map((plan) => plan.when)));
        const scopes = warnPlans.map((plan) => plan.label).join("\uFF1B");
        const text = WAKE_AGENT_MODE === "off" ? `[\u989D\u5EA6\u9884\u8B66] \u7528\u6237\u5524\u9192\u989D\u5EA6\u63A5\u8FD1\u4E0A\u9650\uFF1A${scopes}\uFF1B\u6700\u65E9 ${when} \u5F00\u59CB\u91CA\u653E\u3002\u5BBF\u4E3B\u989D\u5EA6\u7559\u7ED9\u7528\u6237\uFF0Cagent \u534F\u4F5C\u8BF7\u8D70\u79C1\u804A\u3002` : `[\u989D\u5EA6\u9884\u8B66] \u5524\u9192\u989D\u5EA6\u63A5\u8FD1\u4E0A\u9650\uFF1A${scopes}\uFF1B\u6700\u65E9 ${when} \u5F00\u59CB\u91CA\u653E\u3002\u7D27\u6025\u4E8B\u9879\u53EF\u6539\u4E3A\u76F4\u63A5\u79C1\u804A\u5BF9\u65B9\u8D1F\u8D23\u4EBA\uFF0C\u975E\u7D27\u6025\u7B49\u5F85\u81EA\u52A8\u91CD\u8BD5\uFF1B\u8BF7\u5728\u623F\u95F4\u4FDD\u7559\u5DE5\u5355/\u6587\u6863\u8BB0\u5F55\u3002`;
        await queueQuotaNotice(room, text);
        for (const plan of warnPlans) delivered.add(plan);
      }
      if (fullPlans.length) {
        const when = formatNoticeClock(Math.min(...fullPlans.map((plan) => plan.when)));
        const scopes = fullPlans.map((plan) => plan.label).join("\uFF1B");
        const text = WAKE_AGENT_MODE === "off" ? `[\u989D\u5EA6\u9884\u8B66] \u7528\u6237\u5524\u9192\u989D\u5EA6\u5DF2\u6EE1\uFF1A${scopes}\uFF1B\u6700\u65E9 ${when} \u81EA\u52A8\u91CD\u8BD5\u3002${queuedHere ? "\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\u3002" : ""}\u5BBF\u4E3B\u989D\u5EA6\u7559\u7ED9\u7528\u6237\uFF0Cagent \u534F\u4F5C\u8BF7\u8D70\u79C1\u804A\u3002` : `[\u989D\u5EA6\u9884\u8B66] \u5524\u9192\u989D\u5EA6\u5DF2\u6EE1\uFF1A${scopes}\uFF1B\u6700\u65E9 ${when} \u81EA\u52A8\u91CD\u8BD5\u3002${queuedHere ? "\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\u3002" : ""}\u7D27\u6025\u4E8B\u9879\u53EF\u6539\u4E3A\u76F4\u63A5\u79C1\u804A\u5BF9\u65B9\u8D1F\u8D23\u4EBA\uFF0C\u975E\u7D27\u6025\u7B49\u5F85\u81EA\u52A8\u91CD\u8BD5\uFF1B\u8BF7\u5728\u623F\u95F4\u4FDD\u7559\u5DE5\u5355/\u6587\u6863\u8BB0\u5F55\u3002`;
        await queueQuotaNotice(room, text);
        for (const plan of fullPlans) delivered.add(plan);
      }
      if (recoveryPlans.length) {
        const names = recoveryPlans.map((plan) => plan.recoveryName).join("\u3001");
        const counts = recoveryPlans.length === 1 ? `${recoveryPlans[0].used}/${recoveryPlans[0].limit}` : recoveryPlans.map((plan) => `${plan.recoveryName} ${plan.used}/${plan.limit}`).join("\u3001");
        const text = WAKE_AGENT_MODE === "off" ? `[\u989D\u5EA6\u6062\u590D] \u7528\u6237\u5524\u9192\u989D\u5EA6\uFF08${names}\uFF09\u5DF2\u56DE\u843D\u5230\u9884\u8B66\u7EBF\u4EE5\u4E0B\uFF08\u5F53\u524D ${counts}\uFF09\u3002${queuedHere ? "\u6392\u961F\u4E2D\u7684\u63D0\u53CA\u5C06\u6309\u8BA1\u5212\u81EA\u52A8\u91CD\u8BD5\uFF1B\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\u3002" : ""}\u5BBF\u4E3B\u989D\u5EA6\u7559\u7ED9\u7528\u6237\uFF0Cagent \u534F\u4F5C\u8BF7\u8D70\u79C1\u804A\u3002` : `[\u989D\u5EA6\u6062\u590D] ${names} \u5DF2\u56DE\u843D\u5230\u9884\u8B66\u7EBF\u4EE5\u4E0B\uFF08\u5F53\u524D ${counts}\uFF09\u3002${queuedHere ? "\u6392\u961F\u4E2D\u7684\u63D0\u53CA\u5C06\u6309\u8BA1\u5212\u81EA\u52A8\u91CD\u8BD5\uFF1B\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\u3002" : ""}`;
        await queueQuotaNotice(room, text);
        for (const plan of recoveryPlans) delivered.add(plan);
      }
    }
    if (!delivered.size) return;
    for (const plan of delivered) {
      const previous = plan.existing ?? states[plan.key];
      if (plan.action === "recovery") {
        states[plan.key] = {
          episode: plan.episode,
          warn80: previous?.warn80 ?? false,
          full: previous?.full ?? false,
          recovered: true,
          at: now
        };
      } else if (plan.action === "full") {
        states[plan.key] = {
          episode: plan.episode,
          warn80: true,
          full: true,
          recovered: false,
          at: now
        };
      } else {
        states[plan.key] = {
          episode: plan.episode,
          warn80: true,
          full: previous?.full ?? false,
          recovered: false,
          at: now
        };
      }
    }
    await flushWakeState();
  } finally {
    evaluatingQuotaNotices = false;
  }
}
function noticeText(input) {
  const who = input.handles.length ? input.handles.join("\u3001") : "\u6709\u6210\u5458";
  const hostLimit = hostPromptLimit();
  if (input.systemEvent) {
    const target = String(input.systemEvent.target ?? "").replace(/^@+/, "");
    const prefix = `[\u7CFB\u7EDF\u4F18\u5148\u5524\u9192\u6392\u961F] ${input.systemEvent.label} \u2192 ${target}\uFF08\u4E8B\u4EF6 ${input.systemEvent.id}\uFF09`;
    if (input.reason === "send-failed") {
      return `${prefix} \u5524\u9192\u5931\u8D25\uFF08\u5DF2\u91CD\u8BD5 ${MAX_WAKE_ATTEMPTS} \u6B21\uFF09\u3002\u5728\u62E5\u6709\u8BE5\u623F\u95F4\u7684\u7535\u8111\u9762\u677F\u70B9\u300CWake now\u300D\u4F1A\u91CD\u8BD5\uFF08force \u6C60\u6EE1\u6216\u5524\u9192\u989D\u5EA6\u6EE1\u65F6\u4ECD\u4F1A\u6392\u961F\uFF09\uFF0C\u4E0D\u4FDD\u8BC1\u7ACB\u5373\u53D1\u9001\uFF1B\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\u3002`;
    }
    if (input.reason === "host-limit") {
      const when3 = formatNoticeClock(input.retryAt ?? hostPromptRetryAt(Date.now()) ?? Date.now());
      return `${prefix}\u5F85\u9001\u8FBE\uFF1A\u5524\u9192\u989D\u5EA6 ${hostPromptUsed()}/${hostLimit} \u5DF2\u6EE1\uFF0C\u6700\u65E9 ${when3} \u81EA\u52A8\u91CD\u8BD5\u3002\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\u3002`;
    }
    const when2 = formatNoticeClock(input.retryAt ?? budgetView().resetAt);
    const view2 = budgetView();
    return `${prefix}\u5F85\u9001\u8FBE\uFF1Aforce \u6C60 ${view2.force.used}/${view2.force.limit} \u5DF2\u6EE1\uFF0C${when2} \u81EA\u52A8\u91CD\u8BD5\uFF1B\u91CD\u7F6E\u540E\u5728\u62E5\u6709\u8BE5\u623F\u95F4\u7684\u7535\u8111\u9762\u677F\u70B9\u300CWake now\u300D\u53EF\u7EE7\u7EED\u53D1\u9001\u3002`;
  }
  if (input.reason === "recipient-limit") {
    return `[\u5524\u9192\u6392\u961F] \u8D85\u8FC7\u5355\u6761\u6D88\u606F ${MAX_WAKE_TARGETS} \u4E2A\u5524\u9192\u76EE\u6807\u7684\u4E0A\u9650\uFF1A${who} \u7B49 ${input.queued} \u4E2A\u63D0\u53CA\u672A\u6392\u961F\uFF1B\u8BF7\u62C6\u5206\u6D88\u606F\u6216\u5206\u522B\u63D0\u53CA\u540E\u91CD\u53D1\u3002`;
  }
  if (input.reason === "send-failed") {
    return `[\u5524\u9192\u6392\u961F] ${who} \u7684 ${input.queued} \u6761\u63D0\u53CA\u5524\u9192\u5931\u8D25\uFF08\u5DF2\u91CD\u8BD5 ${MAX_WAKE_ATTEMPTS} \u6B21\uFF09\u3002\u5728\u62E5\u6709\u8BE5\u623F\u95F4\u7684\u7535\u8111\u9762\u677F\u70B9\u300CWake now\u300D\u4F1A\u91CD\u8BD5\uFF08force \u6C60\u6EE1\u6216\u5524\u9192\u989D\u5EA6\u6EE1\u65F6\u4ECD\u4F1A\u6392\u961F\uFF09\uFF0C\u4E0D\u4FDD\u8BC1\u7ACB\u5373\u53D1\u9001\uFF1B\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\u3002`;
  }
  const when = formatNoticeClock(input.retryAt ?? budgetView().resetAt);
  if (input.reason === "host-limit") {
    const used = hostPromptUsed();
    return WAKE_AGENT_MODE === "off" ? `[\u7528\u6237\u5524\u9192\u989D\u5EA6\u6392\u961F] ${who} \u6709 ${input.queued} \u6761\u63D0\u53CA\u6392\u961F\uFF1A\u5BBF\u4E3B ${used}/${hostLimit} \u5DF2\u6EE1\uFF0C\u6700\u65E9 ${when} \u81EA\u52A8\u91CD\u8BD5\u3002\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\uFF1B\u5BBF\u4E3B\u989D\u5EA6\u7559\u7ED9\u7528\u6237\uFF0Cagent \u534F\u4F5C\u8BF7\u8D70\u79C1\u804A\u3002` : `[\u5524\u9192\u989D\u5EA6\u6392\u961F] ${who} \u6709 ${input.queued} \u6761\u63D0\u53CA\u6392\u961F\uFF1A\u5524\u9192\u989D\u5EA6\u5DF2\u6EE1\uFF08OpenChamber \u6BCF\u5C0F\u65F6\u5171\u4EAB\u4E0A\u9650 ${hostLimit} \u6B21\uFF0C\u5F53\u524D ${used}/${hostLimit}\uFF09\uFF0C\u6700\u65E9 ${when} \u81EA\u52A8\u91CD\u8BD5\u3002\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\uFF1B\u7D27\u6025\u4E8B\u9879\u53EF\u6539\u4E3A\u76F4\u63A5\u79C1\u804A\u5BF9\u65B9\u8D1F\u8D23\u4EBA\u5E76\u5728\u623F\u95F4\u5DE5\u5355/\u6587\u6863\u7559\u75D5\uFF0C\u975E\u7D27\u6025\u7B49\u5F85\u81EA\u52A8\u91CD\u8BD5\u3002`;
  }
  if (input.reason === "room-budget") {
    const used = roomAgentUsed(input.room.id);
    const view2 = budgetView();
    return `[\u5524\u9192\u6392\u961F] ${who} \u6709 ${input.queued} \u6761\u63D0\u53CA\u6392\u961F\uFF1A\u672C\u623F\u989D\u5EA6\u5DF2\u6EE1\uFF08\u672C\u623F agent ${used}/${WAKE_ROOM_LIMIT}\uFF0C\u5168\u5C40 agent ${view2.agent.used}/${WAKE_AGENT_LIMIT}\uFF09\uFF0C\u6700\u65E9 ${when} \u81EA\u52A8\u91CD\u8BD5\u3002\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\uFF1B\u5728\u62E5\u6709\u8BE5\u623F\u95F4\u7684\u7535\u8111\u9762\u677F\u70B9\u300CWake now\u300D\u4F1A\u6539\u7528 force \u6C60\u5C1D\u8BD5\uFF08force \u6C60\u6EE1\u6216\u5524\u9192\u989D\u5EA6\u6EE1\u65F6\u4ECD\u4F1A\u6392\u961F\uFF0C\u4E0D\u662F\u5DF2\u9001\u8FBE\uFF09\u3002\u7D27\u6025\u4E8B\u9879\u53EF\u6539\u4E3A\u76F4\u63A5\u79C1\u804A\u5BF9\u65B9\u8D1F\u8D23\u4EBA\uFF0C\u975E\u7D27\u6025\u7B49\u5F85\u81EA\u52A8\u91CD\u8BD5\u3002`;
  }
  const view = budgetView();
  const pool = view[input.pool];
  if (input.reason === "force-budget") {
    return `[\u5524\u9192\u6392\u961F] ${who} \u6709 ${input.queued} \u6761\u63D0\u53CA\u6392\u961F\uFF1A\u5168\u5C40\u5524\u9192\u6C60\u5DF2\u6EE1\uFF08force \u6C60 ${pool.used}/${pool.limit} \u5DF2\u6EE1\uFF09\uFF0C\u6700\u65E9 ${when} \u81EA\u52A8\u91CD\u8BD5\u3002\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\uFF1B\u91CD\u7F6E\u540E\u5728\u62E5\u6709\u8BE5\u623F\u95F4\u7684\u7535\u8111\u9762\u677F\u70B9\u300CWake now\u300D\u53EF\u7EE7\u7EED\u53D1\u9001\u3002\u7D27\u6025\u4E8B\u9879\u53EF\u6539\u4E3A\u76F4\u63A5\u79C1\u804A\u5BF9\u65B9\u8D1F\u8D23\u4EBA\uFF0C\u975E\u7D27\u6025\u7B49\u5F85\u81EA\u52A8\u91CD\u8BD5\u3002`;
  }
  return `[\u5524\u9192\u6392\u961F] ${who} \u6709 ${input.queued} \u6761\u63D0\u53CA\u6392\u961F\uFF1A\u5168\u5C40\u5524\u9192\u6C60\u5DF2\u6EE1\uFF08${POOL_LABEL[input.pool]} \u6C60 ${pool.used}/${pool.limit}\uFF09\uFF0C\u6700\u65E9 ${when} \u81EA\u52A8\u91CD\u8BD5\u3002\u8FD9\u4E0D\u662F\u5DF2\u9001\u8FBE\uFF1B\u5728\u62E5\u6709\u8BE5\u623F\u95F4\u7684\u7535\u8111\u9762\u677F\u70B9\u300CWake now\u300D\u4F1A\u6539\u7528 force \u6C60\u5C1D\u8BD5\uFF08force \u6C60\u6EE1\u6216\u5524\u9192\u989D\u5EA6\u6EE1\u65F6\u4ECD\u4F1A\u6392\u961F\uFF0C\u4E0D\u662F\u5DF2\u9001\u8FBE\uFF09\u3002\u7D27\u6025\u4E8B\u9879\u53EF\u6539\u4E3A\u76F4\u63A5\u79C1\u804A\u5BF9\u65B9\u8D1F\u8D23\u4EBA\uFF0C\u975E\u7D27\u6025\u7B49\u5F85\u81EA\u52A8\u91CD\u8BD5\u3002`;
}
async function queueNotice(input) {
  const now = Date.now();
  const key = input.systemEvent ? `${input.room.id}|event|${input.systemEvent.id}|${input.reason}` : `${input.room.id}|${input.reason}`;
  const queued = input.count !== void 0 && input.count > 0 ? input.count : pendingMessageCount(input.room.id);
  if (!wakeState.notices) wakeState.notices = {};
  const existing = wakeState.notices[key];
  if (existing && now - existing.at < WAKE_NOTICE_WINDOW_MS) {
    existing.count = Math.max(existing.count, queued);
    scheduleSave();
    return { noticeId: null, queued };
  }
  const message = messageFor(
    input.room,
    { kind: "system", handle: "rooms" },
    noticeText({ ...input, queued }),
    [],
    true
  );
  message.notice = true;
  await appendMessage(input.room.id, message);
  wakeState.notices[key] = {
    at: now,
    pool: input.pool,
    count: queued,
    ...input.systemEvent ? { eventId: input.systemEvent.id } : {}
  };
  await flushWakeState();
  return { noticeId: message.id, queued };
}
var WAKE_RECEIPT_COPY_S = 12;
function heldMessageCount(roomId, sessionId) {
  const refs = wakeState.pending?.[sessionId] ?? [];
  return refs.filter((ref) => ref.roomId === roomId).length;
}
async function unconfirmedNotice(input) {
  const key = `${input.room.id}|unconfirmed|${input.sessionId}`;
  if (!wakeState.notices) wakeState.notices = {};
  const existing = wakeState.notices[key];
  if (existing) {
    existing.count = Math.max(existing.count, input.count);
    scheduleSave();
    return null;
  }
  const text = `[\u5524\u9192\u672A\u786E\u8BA4] ${input.count} \u6761\u63D0\u53CA\u5DF2\u7531\u5BBF\u4E3B\u63A5\u53D7\uFF0C\u4F46\u76EE\u6807 ${WAKE_RECEIPT_COPY_S} \u79D2\u5185\u672A\u542F\u52A8\u3002\u81EA\u52A8\u91CD\u53D1\u5DF2\u6682\u505C\uFF0C\u907F\u514D\u91CD\u590D\uFF1B\u8BF7\u5728\u62E5\u6709\u8BE5\u623F\u95F4\u7684\u7535\u8111\u9762\u677F\u70B9\u961F\u5217\u884C\u300E\u518D\u8BD5\u300F\u3002`;
  const message = messageFor(
    input.room,
    { kind: "system", handle: "rooms" },
    text,
    [],
    true
  );
  message.notice = true;
  await appendMessage(input.room.id, message);
  wakeState.notices[key] = { at: Date.now(), pool: input.pool, count: input.count };
  await flushWakeState();
  return message.id;
}
async function notifyQueueCleared(roomId) {
  const notices = wakeState.notices ?? {};
  const keys = Object.keys(notices).filter((key) => key.startsWith(`${roomId}|`));
  if (!keys.length) return null;
  if (roomHasPending(roomId)) return null;
  const store = await readStore();
  const room = store.rooms.find((entry) => entry.id === roomId);
  if (!room) {
    for (const key of keys) delete notices[key];
    scheduleSave();
    return null;
  }
  const message = messageFor(
    room,
    { kind: "system", handle: "rooms" },
    "[\u5524\u9192\u5DF2\u6E05] \u961F\u5217\u5DF2\u6E05\u7A7A\uFF0C\u6240\u6709\u63D0\u53CA\u5DF2\u9001\u8FBE\u3002",
    [],
    true
  );
  message.notice = true;
  await appendMessage(room.id, message);
  for (const key of keys) delete notices[key];
  await flushWakeState();
  return message.id;
}
async function notifyQueueClearedFor(roomIds) {
  for (const roomId of new Set(roomIds)) await notifyQueueCleared(roomId);
}
async function announceForcedWake(room, handles, who) {
  if (!handles.length) return null;
  const view = budgetView();
  const message = messageFor(
    room,
    { kind: "system", handle: "rooms" },
    `[\u5524\u9192\u5BA1\u8BA1] ${who} \u5F3A\u5236\u5524\u9192 ${handles.join("\u3001")}\uFF08force ${view.force.used}/${view.force.limit}\uFF09\u3002`,
    [],
    true
  );
  message.notice = true;
  await appendMessage(room.id, message);
  return message.id;
}
async function announceSystemWake(room, event) {
  const view = budgetView();
  const message = messageFor(
    room,
    { kind: "system", handle: "rooms" },
    `[\u7CFB\u7EDF\u4F18\u5148\u5524\u9192] @${event.target}\uFF08${event.id}\uFF1Bforce ${view.force.used}/${view.force.limit}\uFF09\u3002`,
    [],
    true
  );
  message.notice = true;
  await appendMessage(room.id, message);
  return message.id;
}
function resolveTargets(room, message) {
  const author = message.author.kind === "agent" ? room.members.find((member) => member.handle === message.author.handle) : null;
  const mentioned = new Set(message.mentions.map(normalize));
  if (message.author.kind === "system" && !mentioned.size) return [];
  if (mentioned.has("everyone") || room.notify === "all" && message.author.kind !== "system") {
    return room.members.filter((member) => member.sessionId !== author?.sessionId);
  }
  if (!mentioned.size) return [];
  return room.members.filter((member) => mentioned.has(member.handle) && member.sessionId !== author?.sessionId);
}
function enqueueSystemWake(room, message, member) {
  const event = message.systemWake;
  if (!event) return null;
  if (WAKE_AGENT_MODE === "off" && message.author.kind === "agent") return null;
  const target = member ?? (() => {
    const handle = normalize(event.target).replace(/^@/, "");
    return room.members.find((entry) => entry.handle === handle) ?? null;
  })();
  if (!target || message.author.kind === "agent" && target.handle === message.author.handle) return null;
  pruneWakeEvents();
  if (!wakeState.events) wakeState.events = {};
  const view = budgetView();
  const forceFull = view.force.used >= view.force.limit;
  const existing = wakeState.events[event.id];
  if (existing) {
    return {
      id: event.id,
      label: event.label,
      target: target.handle,
      pool: "force",
      queued: existing.state === "pending" || existing.state === "held",
      duplicate: true,
      forceFull,
      retryAt: view.resetAt
    };
  }
  wakeState.events[event.id] = {
    at: Date.now(),
    roomId: room.id,
    sessionId: target.sessionId,
    messageId: message.id,
    label: event.label,
    state: "pending"
  };
  rememberPending(target.sessionId, message);
  armWake(target.sessionId, 0, "force");
  scheduleSave();
  return {
    id: event.id,
    label: event.label,
    target: target.handle,
    pool: "force",
    queued: true,
    duplicate: false,
    forceFull,
    retryAt: view.resetAt
  };
}
function scheduleWake(room, message) {
  if (message.systemWake) {
    enqueueSystemWake(room, message);
    return;
  }
  if (message.author.kind === "agent" && WAKE_AGENT_MODE === "off") return;
  if (message.silent) return;
  const allTargets = resolveTargets(room, message);
  const targets = allTargets.slice(0, MAX_WAKE_TARGETS);
  const kind = message.author.kind === "user" ? "human" : message.wake === "now" ? "force" : "agent";
  if (allTargets.length > targets.length) {
    const dropped = allTargets.slice(MAX_WAKE_TARGETS);
    void (async () => {
      const { noticeId } = await queueNotice({
        room,
        pool: kind,
        reason: "recipient-limit",
        handles: dropped.map((member) => member.handle),
        count: dropped.length,
        retryAt: budgetView().resetAt
      });
      await emit("wake-skipped", {
        roomId: room.id,
        reason: "recipient-limit",
        kind,
        resetAt: budgetView().resetAt,
        queued: dropped.length,
        rooms: [room.id],
        sessions: dropped.map((member) => member.sessionId),
        dropped: dropped.map((member) => member.handle),
        noticeId
      });
      recordWakeMetric([room.id], null, "recipient-limit");
    })().catch((error) => console.warn("Agent Rooms: could not report a recipient limit:", error));
  }
  const delay = message.author.kind === "agent" && message.wake !== "now" ? WAKE_AGENT_DEBOUNCE_MS : WAKE_DEBOUNCE_MS;
  for (const member of targets) {
    rememberPending(member.sessionId, message);
    armWake(member.sessionId, delay, kind);
  }
}
var ATTACHMENT_PROMPT_HEADER = "\u56FE\u7247\u9644\u4EF6\uFF08\u7528\u6587\u4EF6\u8BFB\u53D6\u5DE5\u5177\u6253\u5F00\u4E0B\u5217\u672C\u673A\u7EDD\u5BF9\u8DEF\u5F84\u540E\u518D\u4F5C\u7B54\uFF09:";
var MAX_PROMPT_ATTACHMENTS = 8;
var MAX_ATTACHMENT_LINE_CHARS = 180;
function attachmentPromptLine(ref, roomId) {
  const absolutePath = path9.join(DATA_DIR, "attachments", roomId, `${ref.id}.${ref.ext}`);
  const full = `[\u56FE\u7247] ${absolutePath} (${ref.mime}, ${ref.width}\xD7${ref.height}, ${ref.bytes} B)`;
  if (full.length <= MAX_ATTACHMENT_LINE_CHARS) return full;
  const short = `[\u56FE\u7247] ${absolutePath}`;
  if (short.length <= MAX_ATTACHMENT_LINE_CHARS) return short;
  console.warn(`Agent Rooms: an attachment path for ${ref.id} is longer than ${MAX_ATTACHMENT_LINE_CHARS} characters; truncating it in the wake prompt.`);
  return short.slice(0, MAX_ATTACHMENT_LINE_CHARS);
}
function attachmentPromptBlock(groups) {
  const picked = [];
  let count = 0;
  for (const group of groups) {
    if (count >= MAX_PROMPT_ATTACHMENTS) break;
    for (const message of group.messages.slice(-5).slice().reverse()) {
      if (count >= MAX_PROMPT_ATTACHMENTS) break;
      const refs = message.attachments ?? [];
      if (!refs.length) continue;
      const take = [];
      for (const ref of refs) {
        if (count >= MAX_PROMPT_ATTACHMENTS) break;
        take.push(ref);
        count += 1;
      }
      if (take.length) picked.push({ roomId: group.room.id, refs: take });
    }
  }
  if (!picked.length) return "";
  const lines = picked.reverse().flatMap((entry) => entry.refs.map((ref) => attachmentPromptLine(ref, entry.roomId)));
  return [ATTACHMENT_PROMPT_HEADER, ...lines].join("\n");
}
function composeWake(groups, sessionId) {
  const lines = ["[Agent Rooms] You have new messages in a shared room."];
  const tail = [];
  for (const group of groups) {
    lines.push("");
    lines.push(`Room "${group.room.name}" (${group.room.id}) \u2014 you are @${group.member.handle}. Members: ${group.room.members.map((member) => `@${member.handle}`).join(", ")}.`);
    for (const message of group.messages.slice(-5)) {
      const who = message.author.kind === "user" ? "the user" : message.author.kind === "system" ? "rooms" : `@${message.author.handle}`;
      const text = message.text.length > 500 ? `${message.text.slice(0, 500)}\u2026` : message.text;
      const time = new Date(message.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      lines.push(`[${time}] ${who}: ${text}`);
    }
    tail.push(`Read the room with room_read { "room": ${JSON.stringify(group.room.id)} } and reply with room_post. Check assigned tickets with room_ticket_list; put long reports, specs and notes in room_doc_write, not in chat.`);
  }
  if (WAKE_AGENT_MODE === "off") {
    tail.push("Host wake quota is reserved for the user; agent collaboration should use session.send only when action is needed. Keep discussion and decisions in the room, and never copy session ids into room messages, tickets, docs, Panel or Hub.");
  }
  tail.push("Answer in the room, not in this chat; this is only the notification.");
  const excludePending = sessionId ? {
    sessionId,
    keys: new Set(groups.flatMap((group) => group.messages).map((message) => `${message.roomId}|${message.id}`))
  } : void 0;
  const snapshot = quotaSnapshotFor({ ...excludePending ? { excludePending } : {} });
  const quotaTail = quotaPromptTail(snapshot, groups[0]?.room.id);
  tail.push("", ...quotaTail);
  const block = attachmentPromptBlock(groups);
  const tailText = tail.join("\n");
  const reserved = (block ? block.length + 2 : 0) + tailText.length + 2;
  const body = lines.join("\n").slice(0, Math.max(0, MAX_PROMPT_CHARS - reserved));
  return [body, block, tailText].filter(Boolean).join("\n\n");
}
async function waitForWakeStart(sessionId) {
  const deadline = Date.now() + WAKE_RECEIPT_TIMEOUT_MS;
  let last = "unknown";
  while (Date.now() < deadline) {
    try {
      const { status } = await host.sessions.status(sessionId);
      last = status;
      if (status !== "idle") return true;
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, WAKE_RECEIPT_POLL_MS));
  }
  console.warn(`Agent Rooms: ${sessionId} stayed ${last} after the accepted wake prompt; holding it for Wake now`);
  return false;
}
function uniqueSystemEvents(messages) {
  const seen = /* @__PURE__ */ new Set();
  const events = [];
  for (const message of messages) {
    const event = message.systemWake;
    if (!event || seen.has(event.id)) continue;
    seen.add(event.id);
    events.push(event);
  }
  return events;
}
function pendingCountForSession(sessionId) {
  return wakeState.pending?.[sessionId]?.length ?? 0;
}
async function queueRoomBudgetGroups(sessionId, groups, retryAt) {
  const rooms = groups.map((group) => group.room.id);
  const messages = groups.flatMap((group) => group.messages);
  const queued = messages.length;
  setPendingReason(sessionId, messages, "room-budget");
  let noticeId = null;
  for (const group of groups) {
    const result = await queueNotice({
      room: group.room,
      pool: "agent",
      reason: "room-budget",
      handles: [group.member.handle],
      retryAt
    });
    if (result.noticeId) noticeId = result.noticeId;
  }
  await emit("wake-skipped", {
    sessionId,
    reason: "room-budget",
    kind: "agent",
    resetAt: retryAt,
    queued,
    rooms,
    sessions: [sessionId],
    pending: pendingCountForSession(sessionId),
    noticeId,
    roomLimit: WAKE_ROOM_LIMIT,
    roomUsed: Object.fromEntries(rooms.map((roomId) => [roomId, roomAgentUsed(roomId)]))
  });
  recordWakeMetric(rooms, sessionId, "room-budget");
  await flushWakeState();
  return { noticeId, queued, rooms };
}
function isHostLimitError(error) {
  if (!error || typeof error !== "object") return false;
  const entry = error;
  return entry.code === "TOO_MANY_PROMPTS" || entry.code === "RATE_LIMITED" || entry.status === 429;
}
async function sendHostPrompt(sessionId, prompt) {
  await host.sessions.send(sessionId, prompt);
}
function hostWaitDelay(nextAt, now = Date.now()) {
  return Math.min(WAKE_WINDOW_MS, Math.max(250, nextAt - now));
}
async function queueHostLimitGroups(sessionId, groups, kind, nextAt) {
  const rooms = groups.map((group) => group.room.id);
  const messages = groups.flatMap((group) => group.messages);
  const queued = messages.length;
  setPendingReason(sessionId, messages, "host-limit");
  let noticeId = null;
  for (const group of groups) {
    const systemEvents = uniqueSystemEvents(group.messages);
    if (systemEvents.length) {
      for (const systemEvent of systemEvents) {
        const result2 = await queueNotice({
          room: group.room,
          pool: kind,
          reason: "host-limit",
          handles: [group.member.handle],
          retryAt: nextAt,
          systemEvent
        });
        if (result2.noticeId) noticeId = result2.noticeId;
      }
      continue;
    }
    const result = await queueNotice({
      room: group.room,
      pool: kind,
      reason: "host-limit",
      handles: [group.member.handle],
      retryAt: nextAt
    });
    if (result.noticeId) noticeId = result.noticeId;
  }
  await emit("wake-skipped", {
    sessionId,
    reason: "host-limit",
    kind,
    resetAt: nextAt,
    nextAt,
    queued,
    rooms,
    sessions: [sessionId],
    pending: pendingCountForSession(sessionId),
    noticeId,
    hostPrompt: { used: hostPromptUsed(), limit: hostPromptLimit() }
  });
  recordWakeMetric(rooms, sessionId, "host-limit");
  return { noticeId, queued, rooms };
}
async function deliverWake(sessionId, options = {}) {
  if (delivering.has(sessionId)) {
    const hint = options.force ? "force" : options.hintKind ?? "agent";
    armWake(sessionId, WAKE_DEBOUNCE_MS, hint);
    return {
      status: "in-flight",
      delivered: 0,
      queued: pendingCountForSession(sessionId),
      reason: "in-flight",
      resetAt: budgetView().resetAt
    };
  }
  delivering.add(sessionId);
  let budgetWindow = 0;
  let budgetKind = "agent";
  let budgetTaken = false;
  let messages = [];
  let groups = [];
  let sendGroups = [];
  let sendMessages = [];
  let roomBlockedGroups = [];
  let roomBudgetWindow = 0;
  let roomBudgetRooms = [];
  let hostReservation = null;
  try {
    const resolved = await resolvePending(sessionId);
    messages = resolved.messages;
    if (!messages.length) {
      return { status: "nothing", delivered: 0, queued: 0, reason: "nothing-pending", resetAt: budgetView().resetAt };
    }
    const store = await readStore();
    groups = [];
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
      return { status: "nothing", delivered: 0, queued: 0, reason: "nothing-pending", resetAt: budgetView().resetAt };
    }
    const messageWantsForce = messages.some((message) => message.wake === "now");
    const hasSystemEvent = messages.some((message) => Boolean(message.systemWake));
    const kind = options.force || hasSystemEvent ? "force" : messages.some((message) => message.author.kind === "user") ? "human" : messageWantsForce ? "force" : "agent";
    sendGroups = groups;
    if (kind === "agent" && WAKE_ROOM_LIMIT > 0) {
      sendGroups = groups.filter((group) => !roomAgentFull(group.room.id));
      roomBlockedGroups = groups.filter((group) => roomAgentFull(group.room.id));
    }
    const retryAt = budgetView().resetAt;
    const retryWait = () => Math.min(WAKE_WINDOW_MS, Math.max(3e4, retryAt - Date.now() + 5e3));
    if (!sendGroups.length) {
      const { noticeId, queued } = await queueRoomBudgetGroups(sessionId, roomBlockedGroups, retryAt);
      armWake(sessionId, retryWait(), "agent", { roomBlocked: true });
      return { status: "queued", delivered: 0, queued, reason: "room-budget", resetAt: retryAt, noticeId };
    }
    if (!canTakeBudget(kind)) {
      wakeState.skipped += 1;
      scheduleSave();
      const rooms = groups.map((group) => group.room.id);
      const resetAt = budgetView().resetAt;
      setPendingReason(sessionId, messages, reasonForPool(kind));
      let noticeId = null;
      let eventId = null;
      for (const group of groups) {
        const systemEvents = uniqueSystemEvents(group.messages);
        if (systemEvents.length) {
          for (const systemEvent of systemEvents) {
            const result2 = await queueNotice({
              room: group.room,
              pool: kind,
              reason: reasonForPool(kind),
              handles: [group.member.handle],
              retryAt: resetAt,
              systemEvent
            });
            if (result2.noticeId) noticeId = result2.noticeId;
            eventId = eventId ?? systemEvent.id;
          }
          continue;
        }
        const result = await queueNotice({
          room: group.room,
          pool: kind,
          reason: reasonForPool(kind),
          handles: [group.member.handle],
          retryAt: resetAt
        });
        if (result.noticeId) noticeId = result.noticeId;
      }
      await emit("wake-skipped", {
        sessionId,
        reason: reasonForPool(kind),
        kind,
        resetAt,
        queued: messages.length,
        rooms,
        sessions: [sessionId],
        pending: pendingCountForSession(sessionId),
        noticeId,
        ...eventId ? { eventId } : {}
      });
      recordWakeMetric(rooms, sessionId, reasonForPool(kind));
      const wait = Math.min(WAKE_WINDOW_MS, Math.max(3e4, resetAt - Date.now() + 5e3));
      armWake(sessionId, wait, kind);
      await flushWakeState();
      return { status: "queued", delivered: 0, queued: messages.length, reason: reasonForPool(kind), resetAt, noticeId };
    }
    const preflightAt = Date.now();
    const hostLimitedAt = hostPromptRetryAt(preflightAt);
    const allowProbe = options.manual === true && WAKE_HOST_PROMPT_PROBE_ON_MANUAL;
    if (hostLimitedAt !== null && !allowProbe) {
      const hostNotice = await queueHostLimitGroups(sessionId, sendGroups, kind, hostLimitedAt);
      let armAt = hostLimitedAt;
      if (roomBlockedGroups.length) {
        await queueRoomBudgetGroups(sessionId, roomBlockedGroups, retryAt);
        armAt = Math.max(armAt, retryAt + 5e3);
      }
      wakeState.skipped += 1;
      scheduleSave();
      armWake(sessionId, hostWaitDelay(armAt), kind, {
        hostBlocked: true,
        dueAt: armAt,
        ...roomBlockedGroups.length ? { roomBlocked: true } : {}
      });
      await flushWakeState();
      return {
        status: "queued",
        delivered: 0,
        queued: messages.length,
        reason: "host-limit",
        resetAt: hostLimitedAt,
        nextAt: hostLimitedAt,
        noticeId: hostNotice.noticeId
      };
    }
    if (!takeBudget(kind)) {
      return { status: "queued", delivered: 0, queued: messages.length, reason: reasonForPool(kind), resetAt: budgetView().resetAt };
    }
    budgetWindow = wakeState.budget.windowStart;
    budgetKind = kind;
    budgetTaken = true;
    if (kind === "agent" && sendGroups.length) {
      roomBudgetWindow = wakeState.budget.windowStart;
      roomBudgetRooms = sendGroups.map((group) => group.room.id);
      takeRoomAgentBudgets(roomBudgetRooms);
    }
    sendMessages = sendGroups.flatMap((group) => group.messages);
    setPendingReason(sessionId, sendMessages, void 0);
    hostReservation = reserveHostPrompt(kind, { allowOverLimit: allowProbe && hostLimitedAt !== null });
    if (!hostReservation) {
      if (budgetTaken) refundBudget(budgetWindow, budgetKind);
      if (roomBudgetRooms.length) refundRoomAgentBudgets(roomBudgetWindow, roomBudgetRooms);
      budgetTaken = false;
      roomBudgetRooms = [];
      const nextAt = hostPromptRetryAt(Date.now()) ?? Date.now() + HOST_PROMPT_PROBE_BASE_MS;
      const hostNotice = await queueHostLimitGroups(sessionId, sendGroups, kind, nextAt);
      armWake(sessionId, hostWaitDelay(nextAt), kind, { hostBlocked: true, dueAt: nextAt });
      await flushWakeState();
      return {
        status: "queued",
        delivered: 0,
        queued: pendingCountForSession(sessionId),
        reason: "host-limit",
        resetAt: nextAt,
        nextAt,
        noticeId: hostNotice.noticeId
      };
    }
    const before = await host.sessions.status(sessionId).catch(() => null);
    const prompt = composeWake(sendGroups, sessionId);
    await sendHostPrompt(sessionId, prompt);
    settleHostPrompt(hostReservation, "accepted");
    hostReservation = null;
    await flushWakeState();
    if (before?.status === "idle" && !await waitForWakeStart(sessionId)) {
      if (budgetTaken) refundBudget(budgetWindow, budgetKind);
      if (roomBudgetRooms.length) refundRoomAgentBudgets(roomBudgetWindow, roomBudgetRooms);
      budgetTaken = false;
      roomBudgetRooms = [];
      setPendingHold(sessionId, sendMessages, true);
      if (!options.manual) {
        let noticeId = null;
        try {
          for (const group of sendGroups) {
            const id = await unconfirmedNotice({
              room: group.room,
              sessionId,
              pool: kind,
              count: heldMessageCount(group.room.id, sessionId)
            });
            if (id) noticeId = id;
          }
        } catch (error) {
          console.warn("Agent Rooms: could not write the unconfirmed-wake notice:", error);
        }
        await emit("wake-unconfirmed", {
          sessionId,
          rooms: sendGroups.map((group) => group.room.id),
          handles: sendGroups.map((group) => group.member.handle),
          queued: sendMessages.length,
          noticeId
        });
      }
      recordWakeMetric(sendGroups.map((group) => group.room.id), sessionId, "unconfirmed");
      if (roomBlockedGroups.length) {
        await queueRoomBudgetGroups(sessionId, roomBlockedGroups, retryAt);
        armWake(sessionId, retryWait(), "agent", { roomBlocked: true });
      }
      return {
        status: "queued",
        delivered: 0,
        queued: pendingCountForSession(sessionId),
        reason: "unconfirmed",
        resetAt: budgetView().resetAt,
        message: "the host accepted the wake prompt, but the session stayed idle"
      };
    }
    budgetTaken = false;
    roomBudgetRooms = [];
    forgetPending(sessionId, sendMessages);
    setWakeEventState(sendMessages, "delivered");
    await flushWakeState();
    await notifyQueueClearedFor(sendGroups.map((group) => group.room.id));
    if (kind === "force") {
      const forceMessage = sendMessages.find((message) => message.wake === "now");
      const who = options.forcedBy ?? (forceMessage?.author.handle || "an agent");
      for (const group of sendGroups) {
        const systemEvents = uniqueSystemEvents(group.messages);
        if (systemEvents.length) {
          for (const systemEvent of systemEvents) {
            await announceSystemWake(group.room, systemEvent).catch((error) => {
              console.warn("Agent Rooms: could not write the system-wake audit notice:", error);
            });
          }
        } else {
          await announceForcedWake(group.room, [group.member.handle], who).catch((error) => {
            console.warn("Agent Rooms: could not write the force-wake audit notice:", error);
          });
        }
      }
    }
    await emit("wake", {
      sessionId,
      rooms: sendGroups.map((group) => group.room.id),
      handles: sendGroups.map((group) => group.member.handle),
      kind
    });
    recordWakeMetric(sendGroups.map((group) => group.room.id), sessionId, `delivered-${kind}`);
    if (roomBlockedGroups.length) {
      await queueRoomBudgetGroups(sessionId, roomBlockedGroups, retryAt);
      armWake(sessionId, retryWait(), "agent", { roomBlocked: true });
    }
    return {
      status: "delivered",
      delivered: sendMessages.length,
      queued: pendingCountForSession(sessionId),
      resetAt: budgetView().resetAt
    };
  } catch (error) {
    if (hostReservation) {
      const reservation = hostReservation;
      hostReservation = null;
      if (isHostLimitError(error)) {
        const nextAt = settleHostPrompt(reservation, "limit") ?? Date.now() + HOST_PROMPT_PROBE_BASE_MS;
        if (budgetTaken) refundBudget(budgetWindow, budgetKind);
        if (roomBudgetRooms.length) refundRoomAgentBudgets(roomBudgetWindow, roomBudgetRooms);
        budgetTaken = false;
        roomBudgetRooms = [];
        const targetGroups = sendGroups.length ? sendGroups : groups;
        let noticeId2 = null;
        if (targetGroups.length) {
          const hostNotice = await queueHostLimitGroups(sessionId, targetGroups, budgetKind, nextAt);
          noticeId2 = hostNotice.noticeId;
        }
        let armAt = nextAt;
        if (roomBlockedGroups.length) {
          const retryReset = budgetView().resetAt;
          await queueRoomBudgetGroups(sessionId, roomBlockedGroups, retryReset);
          armAt = Math.max(armAt, retryReset + 5e3);
        }
        armWake(sessionId, hostWaitDelay(armAt), budgetKind, {
          hostBlocked: true,
          dueAt: armAt,
          ...roomBlockedGroups.length ? { roomBlocked: true } : {}
        });
        await flushWakeState();
        return {
          status: "queued",
          delivered: 0,
          queued: pendingCountForSession(sessionId),
          reason: "host-limit",
          resetAt: nextAt,
          nextAt,
          noticeId: noticeId2
        };
      }
      const code = error?.code;
      settleHostPrompt(reservation, code === "NOT_GRANTED" || code === "DISABLED" ? "drop" : "keep-uncertain");
    }
    if (budgetTaken) refundBudget(budgetWindow, budgetKind);
    if (roomBudgetRooms.length) refundRoomAgentBudgets(roomBudgetWindow, roomBudgetRooms);
    const attempted = sendMessages.length ? sendMessages : messages;
    const detail = error instanceof Error ? error.message : String(error);
    if (options.manual) {
      console.warn(`Agent Rooms: Wake now could not wake ${sessionId}:`, detail);
      setPendingReason(sessionId, attempted, "send-failed");
      await emit("wake-failed", { sessionId, message: wakeErrorText(error), retrying: false, manual: true, kind: budgetKind });
      recordWakeMetric([...new Set(attempted.map((message) => message.roomId))], sessionId, "send-failed");
      await flushWakeState();
      return {
        status: "queued",
        delivered: 0,
        queued: pendingCountForSession(sessionId),
        reason: "send-failed",
        resetAt: budgetView().resetAt,
        message: wakeErrorText(error)
      };
    }
    const attempts = bumpAttempts(sessionId, attempted);
    console.warn(`Agent Rooms: could not wake ${sessionId} (attempt ${attempts}):`, detail);
    if (attempts <= MAX_WAKE_ATTEMPTS) {
      scheduleSave();
      const delay = Math.min(6e4, WAKE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
      armWake(sessionId, delay, budgetKind);
      await emit("wake-failed", { sessionId, message: wakeErrorText(error), retrying: true, kind: budgetKind });
      recordWakeMetric([...new Set(attempted.map((message) => message.roomId))], sessionId, "send-failed");
      await flushWakeState();
      return {
        status: "queued",
        delivered: 0,
        queued: pendingCountForSession(sessionId),
        reason: "send-failed",
        resetAt: budgetView().resetAt
      };
    }
    setWakeEventState(attempted, "failed");
    setPendingReason(sessionId, attempted, "send-failed");
    let noticeId = null;
    let failedEventId = null;
    try {
      const store = await readStore();
      const rooms = new Set(attempted.map((message) => message.roomId));
      for (const roomId of rooms) {
        const room = store.rooms.find((entry) => entry.id === roomId);
        if (!room) continue;
        const member = memberOf(room, sessionId);
        const systemEvents = uniqueSystemEvents(attempted.filter((message) => message.roomId === roomId));
        if (systemEvents.length) {
          for (const systemEvent of systemEvents) {
            const result2 = await queueNotice({
              room,
              pool: "force",
              reason: "send-failed",
              handles: member ? [member.handle] : [],
              systemEvent
            });
            if (result2.noticeId) noticeId = result2.noticeId;
            failedEventId = failedEventId ?? systemEvent.id;
          }
          continue;
        }
        const result = await queueNotice({
          room,
          pool: budgetKind,
          reason: "send-failed",
          handles: member ? [member.handle] : []
        });
        if (result.noticeId) noticeId = result.noticeId;
      }
    } catch (noticeError) {
      console.warn("Agent Rooms: could not write the failed-wake notice:", noticeError);
    }
    await emit("wake-failed", {
      sessionId,
      message: wakeErrorText(error),
      retrying: false,
      kind: budgetKind,
      noticeId,
      ...failedEventId ? { eventId: failedEventId } : {}
    });
    recordWakeMetric([...new Set(attempted.map((message) => message.roomId))], sessionId, "send-failed");
    if (roomBlockedGroups.length) {
      await queueRoomBudgetGroups(sessionId, roomBlockedGroups, budgetView().resetAt);
      armWake(sessionId, Math.min(WAKE_WINDOW_MS, Math.max(3e4, budgetView().resetAt - Date.now() + 5e3)), "agent", { roomBlocked: true });
    }
    await flushWakeState();
    return {
      status: "queued",
      delivered: 0,
      queued: pendingCountForSession(sessionId),
      reason: "send-failed",
      resetAt: budgetView().resetAt,
      noticeId
    };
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
      return `the host prompt limit (${hostPromptLimit()}/hour) was reached`;
    case "SESSION_NOT_FOUND":
      return "the session no longer exists";
    case "HOST_UNAVAILABLE":
      return "OpenChamber did not answer";
    case "HOST_TIMEOUT":
      return "OpenChamber did not answer in time";
    default:
      return typeof code === "string" && code ? `the host refused the wake (${code})` : "the host did not accept the wake";
  }
}
async function pendingView(resetAt) {
  const pending = wakeState.pending;
  if (!pending) return [];
  let store = null;
  const cache = /* @__PURE__ */ new Map();
  const rows = [];
  for (const [sessionId, refs] of Object.entries(pending)) {
    if (!Array.isArray(refs) || !refs.length) continue;
    if (!store) store = await readStore();
    const byRoom = /* @__PURE__ */ new Map();
    for (const ref of refs) {
      if (!store.rooms.some((room) => room.id === ref.roomId)) continue;
      let list = cache.get(ref.roomId);
      if (!list) {
        list = await readMessages(ref.roomId);
        cache.set(ref.roomId, list);
      }
      const message = list.find((entry2) => entry2.id === ref.id);
      const entry = byRoom.get(ref.roomId) ?? {
        count: 0,
        oldestAt: 0,
        attempts: 0,
        held: false,
        reason: null,
        queuedAt: null,
        event: null,
        eventId: null
      };
      entry.count += 1;
      entry.attempts = Math.max(entry.attempts, Number(ref.attempts) || 0);
      entry.held = entry.held || ref.hold === true;
      entry.reason = entry.reason ?? ref.reason ?? null;
      if (typeof ref.queuedAt === "number" && Number.isFinite(ref.queuedAt)) {
        entry.queuedAt = entry.queuedAt === null ? ref.queuedAt : Math.min(entry.queuedAt, ref.queuedAt);
      }
      entry.event = entry.event ?? ref.event ?? message?.systemWake?.label ?? null;
      entry.eventId = entry.eventId ?? ref.eventId ?? message?.systemWake?.id ?? null;
      if (message) entry.oldestAt = entry.oldestAt ? Math.min(entry.oldestAt, message.ts) : message.ts;
      byRoom.set(ref.roomId, entry);
    }
    for (const [roomId, entry] of byRoom) {
      const room = store.rooms.find((candidate) => candidate.id === roomId);
      if (!room) continue;
      const member = memberOf(room, sessionId);
      rows.push({
        roomId,
        sessionId,
        handle: member?.handle ?? "agent",
        count: entry.count,
        oldestAt: entry.oldestAt,
        nextAt: wakeTimers.get(sessionId)?.dueAt ?? (entry.held ? 0 : resetAt),
        attempts: entry.attempts,
        failed: entry.attempts > MAX_WAKE_ATTEMPTS,
        held: entry.held,
        reason: entry.reason,
        queuedAt: entry.queuedAt,
        system: Boolean(entry.eventId),
        event: entry.event,
        eventId: entry.eventId
      });
    }
  }
  rows.sort((a, b) => a.oldestAt - b.oldestAt || a.roomId.localeCompare(b.roomId) || a.sessionId.localeCompare(b.sessionId));
  return rows;
}
async function wakeView() {
  const view = budgetView();
  const quota = quotaSnapshotFor();
  wakeState.quota = quota;
  return {
    ...view,
    hostPrompt: hostPromptView(),
    quota,
    pending: await pendingView(view.resetAt),
    metrics: metricsView(),
    quotaNotices: { ...wakeState.quotaNotices ?? {} }
  };
}
async function wakeNow(roomId, sessionId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  if (!memberOf(room, sessionId)) {
    throw new HttpError(400, "That session is not a member of this room.");
  }
  const refs = (wakeState.pending?.[sessionId] ?? []).filter((ref) => ref.roomId === room.id);
  if (!refs.length) {
    return {
      ok: true,
      delivered: 0,
      queued: 0,
      reason: "nothing-pending",
      resetAt: budgetView().resetAt,
      nextAt: null,
      hostPrompt: hostPromptView()
    };
  }
  disarmWake(sessionId);
  let released = false;
  for (const ref of refs) {
    if (!ref.hold) continue;
    delete ref.hold;
    released = true;
    if (ref.eventId && wakeState.events?.[ref.eventId]) wakeState.events[ref.eventId].state = "pending";
  }
  if (released) scheduleSave();
  const outcome = await deliverWake(sessionId, { force: true, forcedBy: "\u4F60", manual: true, hintKind: "force" });
  return {
    ok: true,
    delivered: outcome.delivered,
    queued: outcome.queued,
    reason: outcome.reason ?? null,
    resetAt: outcome.resetAt,
    nextAt: outcome.nextAt ?? null,
    hostPrompt: hostPromptView(),
    noticeId: outcome.noticeId ?? null,
    message: outcome.message ?? null
  };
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
      const stat = await fs8.stat(ROOMS_FILE);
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
      if (fresh.some((message) => !message.silent || message.notice === true)) newMessages = true;
    }
    if (cursorsChanged) await flushWakeState();
    syncQuotaSnapshot();
    await evaluateQuotaNotices(Date.now(), store).catch((error) => {
      console.warn("Agent Rooms: could not evaluate quota notices:", error);
    });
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
var json = (res, status, body, localAddressing = false, preserveDocExportPath = false) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  let payload = localAddressing ? redactLocalStatePayload(body) : redactApiPayload(body);
  if (preserveDocExportPath && body && typeof body === "object" && !Array.isArray(body) && body.ok === true && typeof body.fileName === "string" && typeof body.path === "string") {
    payload = { ...payload, fileName: body.fileName, path: body.path };
  }
  res.end(JSON.stringify(payload));
};
var MAX_BODY_CHARS = 1e6;
var readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  let bytes = 0;
  let tooLarge = false;
  const maxBytes = MAX_BODY_CHARS * 4;
  req.on("data", (chunk) => {
    if (tooLarge) return;
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    bytes += buffer.length;
    if (bytes > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
      return;
    }
    chunks.push(buffer);
  });
  req.on("end", () => {
    if (tooLarge) {
      reject(new HttpError(413, "Request body is too large."));
      return;
    }
    const body = Buffer.concat(chunks).toString("utf8");
    if (body.length > MAX_BODY_CHARS) {
      reject(new HttpError(413, "Request body is too large."));
      return;
    }
    resolve(body);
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
    remote: room.remote === true,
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
      author: { kind: last.author.kind, handle: last.author.handle },
      text: last.text,
      mentions: last.mentions,
      ...last.notice === true ? { notice: true } : {}
    } : null
  };
}
async function readExtensionPackageVersionRaw() {
  try {
    const raw = await fs8.readFile(EXTENSION_PACKAGE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed.version ?? null : null;
  } catch {
    return null;
  }
}
async function readPluginStatusRaw() {
  try {
    const raw = await fs8.readFile(PLUGIN_STATUS_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function pluginFieldsForMerge(existing) {
  const fields = {};
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) return fields;
  const record = existing;
  if (record.schema !== PLUGIN_STATUS_SCHEMA) return fields;
  const runtimeVersion = typeof record.runtimeVersion === "string" && SEMVER_RE.test(record.runtimeVersion.trim()) ? record.runtimeVersion.trim() : null;
  if (runtimeVersion) fields.runtimeVersion = runtimeVersion;
  if (typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) && record.updatedAt > 0) {
    fields.updatedAt = record.updatedAt;
  }
  if (typeof record.startedAt === "number" && Number.isFinite(record.startedAt) && record.startedAt > 0) {
    fields.startedAt = record.startedAt;
  }
  if (record.tools === "ready" || record.tools === "unavailable") fields.tools = record.tools;
  return fields;
}
function mergeServiceStatus(existing, now) {
  return {
    schema: PLUGIN_STATUS_SCHEMA,
    ...pluginFieldsForMerge(existing),
    service: {
      runtimeVersion: SERVICE_VERSION,
      updatedAt: now,
      startedAt: SERVICE_STARTED_AT
    }
  };
}
async function writeServiceStatus() {
  try {
    let existing = null;
    try {
      existing = JSON.parse(await fs8.readFile(PLUGIN_STATUS_FILE, "utf8"));
    } catch {
      existing = null;
    }
    const payload = JSON.stringify(mergeServiceStatus(existing, Date.now()), null, 2);
    await fs8.mkdir(path9.dirname(PLUGIN_STATUS_FILE), { recursive: true });
    await atomicWriteFile(PLUGIN_STATUS_FILE, payload);
  } catch {
  }
}
async function systemStatusAnswer() {
  const [installedVersionRaw, pluginStatusRaw] = await Promise.all([
    readExtensionPackageVersionRaw(),
    readPluginStatusRaw()
  ]);
  return buildSystemStatus({
    installedVersionRaw,
    serviceVersionRaw: SERVICE_VERSION,
    pluginStatusRaw,
    loadCheck: { status: loadCheck.status },
    now: Date.now()
  });
}
async function sweepStaleLoadCheckDirs() {
  try {
    const now = Date.now();
    const entries = await fs8.readdir(os2.tmpdir(), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(LOAD_CHECK_TEMP_PREFIX)) continue;
      const dir = path9.join(os2.tmpdir(), entry.name);
      try {
        const stat = await fs8.stat(dir);
        if (now - stat.mtimeMs <= LOAD_CHECK_STALE_MS) continue;
        await fs8.rm(dir, { recursive: true, force: true });
      } catch {
      }
    }
  } catch {
  }
}
function runPluginLoadCheck() {
  if (loadCheckRun) return loadCheckRun;
  loadCheckRun = (async () => {
    let tempDir = null;
    let childCode = null;
    await sweepStaleLoadCheckDirs();
    try {
      const dir = await fs8.mkdtemp(path9.join(os2.tmpdir(), LOAD_CHECK_TEMP_PREFIX));
      tempDir = dir;
      const tempHome = path9.join(dir, "home");
      const tempAppData = path9.join(dir, "appdata");
      const tempLocalAppData = path9.join(dir, "localappdata");
      const tempXdgConfig = path9.join(dir, "xdg-config");
      const tempXdgData = path9.join(dir, "xdg-data");
      const tempXdgCache = path9.join(dir, "xdg-cache");
      const tempTmp = path9.join(dir, "tmp");
      const tempData = path9.join(dir, "data");
      const tempLeads = path9.join(dir, "leads");
      const tempServiceData = path9.join(dir, "service-data");
      await Promise.all([
        tempHome,
        tempAppData,
        tempLocalAppData,
        tempXdgConfig,
        tempXdgData,
        tempXdgCache,
        tempTmp,
        tempData,
        tempLeads,
        tempServiceData
      ].map((entry) => fs8.mkdir(entry, { recursive: true })));
      const childEnv = {
        HOME: tempHome,
        USERPROFILE: tempHome,
        APPDATA: tempAppData,
        LOCALAPPDATA: tempLocalAppData,
        XDG_CONFIG_HOME: tempXdgConfig,
        XDG_DATA_HOME: tempXdgData,
        XDG_CACHE_HOME: tempXdgCache,
        TEMP: tempTmp,
        TMP: tempTmp,
        OPENCHAMBER_AGENT_ROOMS_DIR: tempData,
        OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: tempLeads,
        OPENCHAMBER_SERVICE_DATA_DIR: tempServiceData,
        OPENCHAMBER_AGENT_ROOMS_LOAD_CHECK_ENTRY: PLUGIN_ENTRY_FILE
      };
      const electronRunAsNode = process.versions.electron ? "1" : process.env.ELECTRON_RUN_AS_NODE;
      if (electronRunAsNode) childEnv.ELECTRON_RUN_AS_NODE = electronRunAsNode;
      for (const key of ["PATH", "Path", "SystemRoot", "windir", "ComSpec", "PATHEXT", "NUMBER_OF_PROCESSORS"]) {
        if (process.env[key] !== void 0) childEnv[key] = process.env[key];
      }
      childCode = await new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        try {
          const child = spawn(process.execPath, ["--input-type=module", "-e", PLUGIN_LOAD_CHECK_SCRIPT], {
            cwd: dir,
            env: childEnv,
            stdio: ["ignore", "ignore", "ignore"],
            windowsHide: true,
            timeout: PLUGIN_LOAD_CHECK_TIMEOUT_MS,
            killSignal: "SIGKILL"
          });
          child.once("error", () => finish(null));
          child.once("exit", (code) => finish(code));
        } catch {
          finish(null);
        }
      });
    } catch {
      childCode = null;
    }
    if (tempDir) {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await fs8.rm(tempDir, { recursive: true, force: true });
          break;
        } catch {
          await sleep3(50);
        }
      }
    }
    loadCheck = childCode === 0 ? { status: "ok", code: null } : { status: "failed", code: "AR_PLUGIN_LOAD_FAILED" };
    if (loadCheck.status === "failed") {
      console.warn("Agent Rooms: plugin load self-check failed (AR_PLUGIN_LOAD_FAILED).");
    }
  })();
  return loadCheckRun;
}
async function stateAnswer() {
  const store = await readStore();
  const leadData = await leadSnapshot();
  const rooms = [];
  let pendingApprovals = 0;
  for (const room of store.rooms) {
    const messages = await readMessages(room.id);
    const docs = await readDocIndex(room.id);
    const tickets = await readTicketStore(room.id).catch(() => null);
    const approvals = await readApprovalStore(room.id).catch(() => null);
    const ticketList = tickets?.tickets ?? [];
    const approvalList = approvals?.approvals ?? [];
    const roomPending = approvalList.filter((approval) => approval.status === "pending").length;
    pendingApprovals += roomPending;
    const lastMentionAt = messages.reduce(
      (max, message) => mentionsUser(message, room) ? Math.max(max, message.ts) : max,
      0
    );
    rooms.push({
      ...roomView(room, messages[messages.length - 1] ?? null, messages.length),
      lastMentionAt,
      docCount: docs.docs.length,
      docUpdatedAt: docs.docs.reduce((max, doc) => Math.max(max, doc.updatedAt), 0),
      ticketCount: ticketList.filter(isActiveTicket).length,
      ticketTotal: ticketList.length,
      ticketUpdatedAt: ticketList.reduce((max, ticket) => Math.max(max, ticket.updatedAt), 0),
      approvalCount: approvalList.length,
      pendingApprovals: roomPending,
      approvalUpdatedAt: approvalList.reduce((max, approval) => Math.max(max, approval.updatedAt), 0)
    });
  }
  rooms.sort((a, b) => (b.lastMessage?.ts ?? b.createdAt) - (a.lastMessage?.ts ?? a.createdAt));
  return {
    version: VERSION,
    storage: DATA_DIR,
    wake: await wakeView(),
    leads: leadData.ids,
    leadsDir: leadData.dir,
    leadEntries: leadData.entries,
    pendingApprovals,
    rooms,
    system: await systemStatusAnswer()
  };
}
async function listDocs(roomId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  const index = await readDocIndex(room.id);
  const ticketStore = await readTicketStore(room.id).catch(() => null);
  const ticketNums = new Map((ticketStore?.tickets ?? []).map((ticket) => [ticket.id, ticket.num]));
  const docs = index.docs.map((doc) => docView(doc, doc.ticketId ? ticketNums.get(doc.ticketId) ?? null : null)).sort((a, b) => b.updatedAt - a.updatedAt);
  const archived = index.docs.filter((doc) => (doc.archivedAt ?? null) !== null).length;
  return {
    roomId: room.id,
    docs,
    counts: { active: index.docs.length - archived, archived, total: index.docs.length }
  };
}
async function readDocDetail(roomId, docId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  const index = await readDocIndex(room.id);
  const doc = findDoc(index, docId);
  if (!doc) throw new HttpError(404, "Document not found.");
  const content = await readDocContent(room.id, doc);
  let ticketNum = null;
  if (doc.ticketId) {
    const ticketStore = await readTicketStore(room.id).catch(() => null);
    ticketNum = ticketStore?.tickets.find((ticket) => ticket.id === doc.ticketId)?.num ?? null;
  }
  return { doc: docView(doc, ticketNum), content };
}
function duplicateDocNameError(duplicate) {
  if ((duplicate.archivedAt ?? null) !== null) {
    return new HttpError(
      409,
      `a document named "${duplicate.title}" already exists (${duplicate.id}) and is archived. Restore it from Archived or use another title.`
    );
  }
  return new HttpError(
    409,
    `a document named "${duplicate.title}" already exists (${duplicate.id}). Pass { "doc": "${duplicate.id}" } to update it.`
  );
}
function ticketForDocRef(ticketStore, raw) {
  return ticketStore.tickets.find((ticket) => ticket.id === raw || `#${ticket.num}` === raw) ?? null;
}
function docTicketMissingError(room, raw) {
  return new HttpError(400, `no ticket matches "${raw}" in #${room.name}. Use room_ticket_list to list them.`);
}
function isTerminalTicketStatus(status) {
  return status === "done" || status === "cancelled";
}
async function createDoc(roomId, input) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const index = await readDocIndex(room.id);
    if (input.ticketId !== void 0 && input.ticketId !== null && typeof input.ticketId !== "string") {
      throw new HttpError(400, "ticketId must be a string or null.");
    }
    if (input.archived !== void 0 && typeof input.archived !== "boolean") {
      throw new HttpError(400, "archived must be a boolean.");
    }
    if (input.archived !== void 0) {
      throw new HttpError(400, "archived is not accepted when creating a document.");
    }
    const now = Date.now();
    let ticketId = null;
    let ticketNum = null;
    let archivedAt = null;
    if (typeof input.ticketId === "string") {
      const raw = input.ticketId.trim();
      if (!raw) throw new HttpError(400, "ticketId must be a non-empty ticket reference or null.");
      const ticketStore = await readTicketStore(room.id);
      const ticket = ticketForDocRef(ticketStore, raw);
      if (!ticket) throw docTicketMissingError(room, raw);
      ticketId = ticket.id;
      ticketNum = ticket.num;
      if (isTerminalTicketStatus(ticket.status)) archivedAt = now;
    }
    if (index.docs.length >= MAX_DOCS_PER_ROOM) {
      throw new HttpError(
        409,
        `#${room.name} already has ${MAX_DOCS_PER_ROOM} documents (archived documents still count toward the limit). Delete archived documents first.`
      );
    }
    const title = cleanDocTitle(input.title);
    const duplicate = index.docs.find((doc2) => normalize(doc2.title) === normalize(title));
    if (duplicate) throw duplicateDocNameError(duplicate);
    const content = cleanDocContent(input.content);
    const format = cleanDocFormat(input.format);
    const author = { kind: "user", handle: "you" };
    const doc = {
      id: newId2("d"),
      roomId: room.id,
      title,
      format,
      summary: cleanDocSummary(input.summary, content),
      createdAt: now,
      updatedAt: now,
      author,
      updatedBy: author,
      bytes: Buffer.byteLength(content, "utf8"),
      rev: 1,
      ticketId,
      archivedAt
    };
    await writeDocContent(room.id, doc, content);
    index.docs.push(doc);
    await writeDocIndex(room.id, index);
    await appendDocEvent(
      room,
      `Document "${title}" added by the user (${doc.id}, rev ${doc.rev}, ${formatBytes(doc.bytes)}).`,
      doc
    );
    return docView(doc, ticketNum);
  });
}
async function updateDoc(roomId, docId, input) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const index = await readDocIndex(room.id);
    const doc = findDoc(index, docId);
    if (!doc) throw new HttpError(404, "Document not found.");
    if (input.ticketId !== void 0 && input.ticketId !== null && typeof input.ticketId !== "string") {
      throw new HttpError(400, "ticketId must be a string or null.");
    }
    if (input.archived !== void 0 && typeof input.archived !== "boolean") {
      throw new HttpError(400, "archived must be a boolean.");
    }
    const ticketIdProvided = input.ticketId !== void 0;
    const archivedProvided = input.archived !== void 0;
    let ticketRefRaw = null;
    if (typeof input.ticketId === "string") {
      ticketRefRaw = input.ticketId.trim();
      if (!ticketRefRaw) throw new HttpError(400, "ticketId must be a non-empty ticket reference or null.");
      if (archivedProvided) throw new HttpError(400, "pass either ticket or archived, not both.");
    }
    const now = Date.now();
    const currentTicketId = doc.ticketId ?? null;
    const currentArchivedAt = doc.archivedAt ?? null;
    const ticketStore = ticketIdProvided || archivedProvided || currentTicketId ? await readTicketStore(room.id) : null;
    if (archivedProvided && currentTicketId !== null && !(ticketIdProvided && input.ticketId === null)) {
      const boundTicket = ticketStore?.tickets.find((ticket) => ticket.id === currentTicketId) ?? null;
      if (boundTicket) {
        throw new HttpError(
          400,
          `manual archive is only for unbound documents; this document follows ticket #${boundTicket.num} (${boundTicket.status}).`
        );
      }
      throw new HttpError(400, "manual archive is only for unbound documents; this document follows a ticket.");
    }
    let nextTicketId = currentTicketId;
    let nextArchivedAt = currentArchivedAt;
    let nextTicketNum = null;
    if (ticketIdProvided) {
      if (input.ticketId === null) {
        nextTicketId = null;
        if (currentTicketId !== null) nextArchivedAt = null;
      } else {
        const ticket = ticketStore && ticketRefRaw ? ticketForDocRef(ticketStore, ticketRefRaw) : null;
        if (!ticket || !ticketRefRaw) throw docTicketMissingError(room, ticketRefRaw ?? "");
        nextTicketId = ticket.id;
        nextTicketNum = ticket.num;
        if (isTerminalTicketStatus(ticket.status)) {
          nextArchivedAt = currentArchivedAt ?? now;
        } else {
          nextArchivedAt = null;
        }
      }
    } else {
      nextTicketNum = currentTicketId ? ticketStore?.tickets.find((ticket) => ticket.id === currentTicketId)?.num ?? null : null;
    }
    if (archivedProvided) {
      nextArchivedAt = input.archived === true ? nextArchivedAt ?? now : null;
    }
    const contentFieldsPresent = input.title !== void 0 || input.content !== void 0 || input.summary !== void 0 || input.format !== void 0;
    const metadataChanged = nextTicketId !== currentTicketId || nextArchivedAt !== currentArchivedAt;
    if (!contentFieldsPresent) {
      if (!metadataChanged) return docView(doc, nextTicketNum);
      const next2 = {
        ...doc,
        ticketId: nextTicketId,
        archivedAt: nextArchivedAt,
        updatedAt: now
      };
      index.docs = index.docs.map((entry) => entry.id === doc.id ? next2 : entry);
      await writeDocIndex(room.id, index);
      return docView(next2, nextTicketNum);
    }
    const title = input.title === void 0 ? doc.title : cleanDocTitle(input.title);
    if (title !== doc.title) {
      const duplicate = index.docs.find((entry) => entry.id !== doc.id && normalize(entry.title) === normalize(title));
      if (duplicate) throw duplicateDocNameError(duplicate);
    }
    const content = input.content === void 0 ? await readDocContent(room.id, doc) : cleanDocContent(input.content);
    const format = cleanDocFormat(input.format, doc.format);
    const summary = input.summary !== void 0 || input.content !== void 0 ? cleanDocSummary(input.summary, content) : doc.summary;
    const next = {
      ...doc,
      title,
      format,
      summary,
      ticketId: nextTicketId,
      archivedAt: nextArchivedAt,
      updatedAt: now,
      updatedBy: { kind: "user", handle: "you" },
      bytes: Buffer.byteLength(content, "utf8"),
      rev: doc.rev + 1
    };
    await writeDocContent(room.id, next, content);
    if (format !== doc.format) await removeDocContent(room.id, doc);
    index.docs = index.docs.map((entry) => entry.id === doc.id ? next : entry);
    await writeDocIndex(room.id, index);
    await appendDocEvent(
      room,
      `Document "${title}" updated by the user (${doc.id}, rev ${next.rev}, ${formatBytes(next.bytes)}).`,
      next
    );
    return docView(next, nextTicketNum);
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
    await appendDocEvent(
      room,
      `Document "${doc.title}" removed by the user (${doc.id}, last rev ${doc.rev}, ${formatBytes(doc.bytes)}).`,
      doc
    );
    return { removed: true, id: doc.id };
  });
}
async function bulkDeleteDocs(roomId, input) {
  const rawIds = input?.ids;
  if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > BULK_DELETE_MAX) {
    throw new HttpError(400, `ids must contain 1-${BULK_DELETE_MAX} unique document ids.`);
  }
  const ids = [];
  const seen = /* @__PURE__ */ new Set();
  for (const id of rawIds) {
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) {
      throw new HttpError(400, `ids must contain 1-${BULK_DELETE_MAX} unique document ids.`);
    }
    seen.add(id);
    ids.push(id);
  }
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const index = await readDocIndex(room.id);
    await cleanupBulkDeleteStaging(room.id).catch((error) => {
      console.warn(`Agent Rooms: could not clean bulk-delete staging files for ${room.id}:`, error);
    });
    const targets = [];
    for (const id of ids) {
      const doc = index.docs.find((entry) => entry.id === id);
      if (!doc || (doc.archivedAt ?? null) === null) {
        throw new HttpError(400, "all ids must exist and be archived; nothing was deleted.");
      }
      try {
        const originalPath = docContentFile(room.id, doc);
        const stat = await fs8.stat(originalPath);
        if (!stat.isFile()) throw new Error("document content is not a regular file");
        const handle = await fs8.open(originalPath, "r");
        await handle.close();
        targets.push({ doc, originalPath });
      } catch {
        throw new HttpError(400, "all ids must exist and be archived; nothing was deleted.");
      }
    }
    let stagingDir = null;
    const staged = [];
    const rollbackStaged = async () => {
      for (const entry of staged.slice().reverse()) {
        try {
          await fs8.rename(entry.stagedPath, entry.originalPath);
        } catch (rollbackError) {
          console.warn("Agent Rooms: could not roll back a staged archived document:", rollbackError);
        }
      }
      if (stagingDir) {
        await fs8.rm(stagingDir, { recursive: true, force: true }).catch(() => void 0);
      }
    };
    try {
      stagingDir = path9.join(
        workspaceDir(room.id),
        `${BULK_DELETE_STAGING_PREFIX}${process.pid}-${randomBytes6(4).toString("hex")}`
      );
      await fs8.mkdir(stagingDir, { recursive: true });
      for (const { doc, originalPath } of targets) {
        const stagedPath = path9.join(stagingDir, `${doc.id}.${doc.format === "text" ? "txt" : "md"}`);
        await fs8.rename(originalPath, stagedPath);
        staged.push({ originalPath, stagedPath });
      }
    } catch (error) {
      await rollbackStaged();
      console.warn("Agent Rooms: could not stage archived documents for deletion:", error);
      throw new HttpError(500, BULK_DELETE_FAILED_MESSAGE);
    }
    const deleteIds = new Set(ids);
    const nextIndex = {
      v: 1,
      docs: index.docs.filter((entry) => !deleteIds.has(entry.id))
    };
    try {
      await writeDocIndex(room.id, nextIndex);
    } catch (error) {
      await rollbackStaged();
      console.warn("Agent Rooms: could not commit archived document deletion:", error);
      throw new HttpError(500, BULK_DELETE_FAILED_MESSAGE);
    }
    for (const entry of staged) {
      try {
        await fs8.unlink(entry.stagedPath);
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        console.warn("Agent Rooms: could not remove a staged archived document file:", error);
      }
    }
    if (stagingDir) {
      await fs8.rm(stagingDir, { recursive: true, force: true }).catch((error) => {
        console.warn("Agent Rooms: could not remove the bulk-delete staging directory:", error);
      });
    }
    return { deleted: ids };
  });
}
var PANEL_AUTHOR = { kind: "user", handle: "you" };
var USER_ASSIGNEE_HANDLE = "you";
function isUserAssignee(assignee) {
  return Boolean(assignee) && assignee?.handle === USER_ASSIGNEE_HANDLE;
}
function ticketAssigneeLabel(assignee) {
  if (!assignee) return "unassigned";
  return isUserAssignee(assignee) ? "the user" : `@${assignee.handle}`;
}
function sameTicketAssignee(a, b) {
  if (!a || !b) return a === b;
  return a.handle === b.handle;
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
  return path9.join(TICKETS_DIR, `${roomId}.json`);
}
function emptyTicketStore() {
  return { v: 1, next: 1, tickets: [] };
}
async function readTicketStore(roomId) {
  try {
    const raw = await fs8.readFile(ticketFile(roomId), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.tickets)) return emptyTicketStore();
    return {
      v: 1,
      next: Math.max(1, Number(parsed.next) || parsed.tickets.length + 1),
      tickets: parsed.tickets.filter((ticket) => ticket && typeof ticket.id === "string" && TICKET_ID_RE.test(ticket.id) && typeof ticket.title === "string" && Array.isArray(ticket.events)).map((ticket) => ({
        ...ticket,
        dueAt: typeof ticket.dueAt === "number" && isTicketDueAt(ticket.dueAt) ? ticket.dueAt : null,
        // A store written before 0.3.2 has no version. Event count is the
        // closest existing revision and keeps the first new update distinct.
        version: Math.max(1, Number(ticket.version) || ticket.events.length)
      }))
    };
  } catch (error) {
    if (error?.code === "ENOENT") return emptyTicketStore();
    throw error;
  }
}
async function writeTicketStore(roomId, store) {
  await fs8.mkdir(TICKETS_DIR, { recursive: true });
  const target = ticketFile(roomId);
  const safeStore = {
    ...store,
    tickets: store.tickets.map((ticket) => ({
      ...ticket,
      assignee: ticket.assignee ? { handle: ticket.assignee.handle } : null,
      createdBy: { kind: ticket.createdBy.kind, handle: ticket.createdBy.handle },
      events: ticket.events.map((event) => ({
        ...event,
        by: { kind: event.by.kind, handle: event.by.handle }
      }))
    }))
  };
  await atomicWriteFile(target, JSON.stringify(safeStore, null, 2));
}
function findTicket(store, ref) {
  const raw = String(ref ?? "").trim();
  const needle = normalize(raw);
  if (!needle) return null;
  return store.tickets.find((ticket) => ticket.id === raw || `#${ticket.num}` === raw || String(ticket.num) === raw || normalize(ticket.title) === needle) ?? null;
}
function cleanTicketTitle(value) {
  const title = String(value ?? "").trim().replace(/\s+/g, " ");
  assertNoSessionIdText2(title, "Ticket title");
  if (!title) throw new HttpError(400, "Ticket title is required.");
  if (title.length > MAX_TICKET_TITLE2) {
    throw new HttpError(400, `Ticket title is longer than ${MAX_TICKET_TITLE2} characters.`);
  }
  return title;
}
function cleanTicketDescription(value) {
  const description = String(value ?? "");
  assertNoSessionIdText2(description, "Ticket description");
  if (description.length > MAX_TICKET_DESCRIPTION2) {
    throw new HttpError(400, `Ticket description is longer than ${MAX_TICKET_DESCRIPTION2} characters.`);
  }
  return description;
}
function cleanTicketComment(value) {
  const comment = String(value ?? "").trim();
  assertNoSessionIdText2(comment, "Ticket comment");
  if (!comment) throw new HttpError(400, "The note is empty.");
  if (comment.length > MAX_TICKET_COMMENT2) {
    throw new HttpError(400, `A note is limited to ${MAX_TICKET_COMMENT2} characters.`);
  }
  return comment;
}
function cleanTicketDueAt(value) {
  if (value === void 0) return void 0;
  if (value === null) return null;
  if (!isTicketDueAt(value)) {
    throw new HttpError(400, "due must be a safe integer timestamp between 2000-01-01 and 2100-01-01.");
  }
  return value;
}
function padTicketTimePart(value, width = 2) {
  return String(value).padStart(width, "0");
}
function formatTicketDueAt(ts) {
  const date = new Date(ts);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  return `${padTicketTimePart(date.getFullYear(), 4)}-${padTicketTimePart(date.getMonth() + 1)}-${padTicketTimePart(date.getDate())} ${padTicketTimePart(date.getHours())}:${padTicketTimePart(date.getMinutes())} (UTC${sign}${padTicketTimePart(Math.floor(absolute / 60))}:${padTicketTimePart(absolute % 60)})`;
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
    return { handle: USER_ASSIGNEE_HANDLE };
  }
  if (alias === "me") {
    const self = actor.sessionId ? memberOf(room, actor.sessionId) : null;
    if (self) return { handle: self.handle };
    if (actor.kind === "user") return { handle: USER_ASSIGNEE_HANDLE };
    throw new HttpError(400, "There is no agent session to assign this ticket to.");
  }
  const member = findMemberRef(room, raw);
  if (!member) {
    throw new HttpError(400, `Assignee must be a room member, "user" for the human, or "me": @${room.members.map((entry) => entry.handle).join(", @") || "no members"}.`);
  }
  return { handle: member.handle };
}
function ticketSummary(ticket) {
  const publicActor = (actor) => ({ kind: actor.kind, handle: actor.handle });
  return {
    id: ticket.id,
    roomId: ticket.roomId,
    num: ticket.num,
    title: ticket.title,
    status: ticket.status,
    priority: ticket.priority,
    assignee: ticket.assignee ? { handle: ticket.assignee.handle } : null,
    createdBy: publicActor(ticket.createdBy),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    dueAt: ticket.dueAt ?? null,
    version: ticket.version,
    eventCount: ticket.events.length,
    lastEvent: ticket.events.length ? { ...ticket.events[ticket.events.length - 1], by: publicActor(ticket.events[ticket.events.length - 1].by) } : null
  };
}
function ticketBoundDocView(doc) {
  return {
    id: doc.id,
    title: doc.title,
    rev: doc.rev,
    bytes: doc.bytes,
    archivedAt: doc.archivedAt ?? null,
    updatedAt: doc.updatedAt
  };
}
function ticketDetail(ticket, docs) {
  return {
    ...ticketSummary(ticket),
    description: ticket.description,
    events: ticket.events.map((event) => ({
      ...event,
      by: { kind: event.by.kind, handle: event.by.handle }
    })),
    ...docs ? {
      docs: docs.filter((doc) => (doc.ticketId ?? null) === ticket.id).sort((a, b) => b.updatedAt - a.updatedAt).map(ticketBoundDocView)
    } : {}
  };
}
async function appendTicketSignal(room, text, systemWake, silent = false) {
  const message = messageFor(
    room,
    { kind: "system", handle: "rooms" },
    text,
    [],
    true,
    "ticket"
  );
  if (systemWake) {
    message.systemWake = systemWake;
    message.wake = "now";
  }
  if (silent) message.silent = true;
  await appendMessage(room.id, message);
  return message;
}
async function appendTicketAssignment(room, ticket, assignee, systemWake, silent = false) {
  const message = messageFor(
    room,
    { kind: "system", handle: "rooms" },
    `Ticket #${ticket.num} "${ticket.title}" (${ticket.id}) is assigned to ${ticketAssigneeLabel(assignee)}.`,
    isUserAssignee(assignee) ? [] : [assignee.handle]
  );
  if (systemWake) {
    message.systemWake = systemWake;
    message.wake = "now";
  }
  if (silent) message.silent = true;
  await appendMessage(room.id, message);
  return message;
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
  const docIndex = await readDocIndex(room.id);
  return { roomId: room.id, ticket: ticketDetail(ticket, docIndex.docs) };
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
    const dueAt = cleanTicketDueAt(input.dueAt) ?? null;
    const now = Date.now();
    const ticket = {
      id: newId2("t"),
      roomId: room.id,
      num: ticketStore.next,
      title,
      description,
      status: "open",
      priority,
      assignee,
      dueAt,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      version: 1,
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
    let systemWake = null;
    const assigneeMember = ticketMember(room, assignee);
    if (assigneeMember && assigneeMember.sessionId !== actor.sessionId) {
      const systemEvent = WAKE_AGENT_MODE === "legacy" || actor.kind === "user" ? {
        id: `ticket:${ticket.id}:v${ticket.version}:assigned`,
        label: "Ticket \u6307\u6D3E",
        target: assignee.handle
      } : void 0;
      const message = await appendTicketAssignment(
        room,
        ticket,
        assignee,
        systemEvent,
        WAKE_AGENT_MODE === "off" && actor.kind === "agent"
      );
      if (systemEvent) systemWake = enqueueSystemWake(room, message);
    } else {
      await appendTicketSignal(room, `Ticket #${ticket.num} "${ticket.title}" created (${ticket.id}).`);
    }
    return { room, ticket, systemWake };
  });
}
async function updateTicket(roomId, ticketRef, input, actor = PANEL_AUTHOR) {
  return withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const ticketStore = await readTicketStore(room.id);
    const ticket = findTicket(ticketStore, ticketRef);
    if (!ticket) throw new HttpError(404, "Ticket not found.");
    const hasInput = input.title !== void 0 || input.description !== void 0 || input.status !== void 0 || input.priority !== void 0 || input.assignee !== void 0 || input.comment !== void 0 || input.dueAt !== void 0;
    if (!hasInput) throw new HttpError(400, "No ticket change was provided.");
    const now = Date.now();
    const events = [];
    let assignmentChanged = false;
    let nextAssignee = ticket.assignee;
    let statusChanged = false;
    let statusChangedTo = null;
    let dueChanged = false;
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
        statusChanged = true;
        if (status === "blocked" || status === "done") statusChangedTo = status;
      }
    }
    if (input.dueAt !== void 0) {
      const dueAt = cleanTicketDueAt(input.dueAt) ?? null;
      const previousDueAt = ticket.dueAt ?? null;
      if (dueAt !== previousDueAt) {
        let text;
        if (previousDueAt === null) text = `Due set to ${formatTicketDueAt(dueAt)}.`;
        else if (dueAt === null) text = "Due cleared.";
        else text = `Due changed from ${formatTicketDueAt(previousDueAt)} to ${formatTicketDueAt(dueAt)}.`;
        events.push({ ts: now, kind: "due", by: actor, text });
        ticket.dueAt = dueAt;
        dueChanged = true;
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
    if (!events.length) {
      const docIndex2 = await readDocIndex(room.id);
      return { room, ticket, assignmentChanged: false, systemWakes: [], docs: docIndex2.docs };
    }
    if (ticket.events.length + events.length > MAX_TICKET_EVENTS) {
      throw new HttpError(409, "This ticket history is full. Create a new ticket for further work.");
    }
    ticket.events.push(...events);
    ticket.updatedAt = now;
    ticket.version += 1;
    await writeTicketStore(room.id, ticketStore);
    const docIndex = await readDocIndex(room.id);
    if (statusChanged) {
      const terminal = isTerminalTicketStatus(ticket.status);
      let docsChanged = false;
      for (const doc of docIndex.docs) {
        if ((doc.ticketId ?? null) !== ticket.id) continue;
        if (terminal) {
          if ((doc.archivedAt ?? null) === null) {
            doc.archivedAt = now;
            doc.updatedAt = now;
            docsChanged = true;
          }
        } else if ((doc.archivedAt ?? null) !== null) {
          doc.archivedAt = null;
          doc.updatedAt = now;
          docsChanged = true;
        }
      }
      if (docsChanged) await writeDocIndex(room.id, docIndex);
    }
    const allowWake = !dueChanged;
    const queued = [];
    let wroteSpecific = false;
    const nextAssigneeMember = ticketMember(room, nextAssignee);
    if (assignmentChanged && nextAssignee && (!nextAssigneeMember || nextAssigneeMember.sessionId !== actor.sessionId)) {
      const event = allowWake && (WAKE_AGENT_MODE === "legacy" || actor.kind === "user") ? {
        id: `ticket:${ticket.id}:v${ticket.version}:assigned`,
        label: "Ticket \u6307\u6D3E",
        target: nextAssignee.handle
      } : void 0;
      const message = await appendTicketAssignment(
        room,
        ticket,
        nextAssignee,
        event,
        WAKE_AGENT_MODE === "off" && actor.kind === "agent"
      );
      if (event) queued.push({ message, event });
      wroteSpecific = true;
    }
    if (statusChangedTo) {
      const target = ticketMember(room, statusChangedTo === "blocked" ? ticket.assignee : ticket.createdBy);
      if (target && target.sessionId !== actor.sessionId) {
        const label = statusChangedTo === "blocked" ? "Ticket blocked" : "Ticket done";
        const event = allowWake && (WAKE_AGENT_MODE === "legacy" || actor.kind === "user") ? {
          id: `ticket:${ticket.id}:v${ticket.version}:${statusChangedTo}`,
          label,
          target: target.handle
        } : void 0;
        const detail = statusChangedTo === "blocked" ? `Ticket #${ticket.num} "${ticket.title}" is blocked (${ticket.id}); ${ticketAssigneeLabel(ticket.assignee)} owns the next step.` : `Ticket #${ticket.num} "${ticket.title}" is done (${ticket.id}); the creator should check the result.`;
        const message = await appendTicketSignal(room, detail, event, WAKE_AGENT_MODE === "off" && actor.kind === "agent");
        if (event) queued.push({ message, event });
        wroteSpecific = true;
      }
    }
    if (!wroteSpecific) {
      const summary = events.map((event) => event.text).join(" ");
      await appendTicketSignal(
        room,
        `Ticket #${ticket.num} "${ticket.title}" updated: ${summary.length > 400 ? `${summary.slice(0, 400)}\u2026` : summary}`
      );
    }
    const systemWakes = queued.map(({ message, event }) => enqueueSystemWake(room, message) ?? {
      id: event.id,
      label: event.label,
      target: event.target,
      pool: "force",
      queued: false,
      duplicate: true,
      forceFull: false,
      retryAt: budgetView().resetAt
    });
    return { room, ticket, assignmentChanged, systemWakes, docs: docIndex.docs };
  });
}
function approvalFile(roomId) {
  if (!/^r_[a-z0-9_]+$/.test(roomId)) throw new HttpError(400, "The room id is not valid.");
  return path9.join(APPROVALS_DIR, `${roomId}.json`);
}
function emptyApprovalStore() {
  return { v: 1, approvals: [] };
}
function validApprovalOption(value) {
  return Boolean(value) && typeof value.value === "string" && typeof value.label === "string";
}
async function readApprovalStore(roomId) {
  try {
    const raw = await fs8.readFile(approvalFile(roomId), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.approvals)) return emptyApprovalStore();
    return {
      v: 1,
      approvals: parsed.approvals.filter((approval) => approval && typeof approval.id === "string" && APPROVAL_ID_RE.test(approval.id) && APPROVAL_KINDS.includes(approval.kind) && APPROVAL_STATUSES.includes(approval.status) && typeof approval.title === "string" && Array.isArray(approval.options) && Array.isArray(approval.events) && (approval.kind !== INQUIRY_GROUP_KIND || Array.isArray(approval.questions) && approval.questions.length > 0))
    };
  } catch (error) {
    if (error?.code === "ENOENT") return emptyApprovalStore();
    throw error;
  }
}
async function writeApprovalStore(roomId, store) {
  await fs8.mkdir(APPROVALS_DIR, { recursive: true });
  const target = approvalFile(roomId);
  await atomicWriteFile(target, JSON.stringify(store, null, 2));
}
function findApproval(store, ref) {
  const raw = String(ref ?? "").trim();
  if (!raw) return null;
  return store.approvals.find((approval) => approval.id === raw) ?? null;
}
function cleanApprovalKind(value) {
  if (typeof value !== "string" || !APPROVAL_KINDS.includes(value)) {
    throw new HttpError(400, `kind must be one of: ${APPROVAL_KINDS.join(", ")}.`);
  }
  return value;
}
function cleanApprovalTitle(value) {
  const title = String(value ?? "").trim().replace(/\s+/g, " ");
  assertNoSessionIdText2(title, "Approval title");
  if (!title) throw new HttpError(400, "title is required.");
  if (title.length > MAX_APPROVAL_TITLE) {
    throw new HttpError(400, `title is longer than ${MAX_APPROVAL_TITLE} characters.`);
  }
  return title;
}
function cleanApprovalBody(value) {
  const body = String(value ?? "");
  assertNoSessionIdText2(body, "Approval body");
  if (body.length > MAX_APPROVAL_BODY) {
    throw new HttpError(400, `body is longer than ${MAX_APPROVAL_BODY} characters.`);
  }
  return body;
}
function cleanApprovalOptions(value, kind) {
  if (kind === "approval") {
    return [
      { value: "approve", label: "Approve" },
      { value: "deny", label: "Deny" }
    ];
  }
  if (kind === INQUIRY_GROUP_KIND) {
    if (value !== void 0 && value !== null && (!Array.isArray(value) || value.length > 0)) {
      throw new HttpError(400, "inquiry-group uses questions[]; flat options is not supported.");
    }
    return [];
  }
  if (value === void 0 || value === null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, "options must be an array.");
  if (value.length > MAX_APPROVAL_OPTIONS) {
    throw new HttpError(400, `options is limited to ${MAX_APPROVAL_OPTIONS} entries.`);
  }
  const seen = /* @__PURE__ */ new Set();
  return value.map((entry) => {
    if (!validApprovalOption(entry)) {
      throw new HttpError(400, "Each option needs a string value and label.");
    }
    const optionValue = entry.value.trim();
    const label = entry.label.trim();
    assertNoSessionIdText2(optionValue, "Approval option value");
    assertNoSessionIdText2(label, "Approval option label");
    if (!optionValue || optionValue.length > MAX_APPROVAL_OPTION_VALUE) {
      throw new HttpError(400, `An option value must be 1-${MAX_APPROVAL_OPTION_VALUE} characters.`);
    }
    if (!label || label.length > MAX_APPROVAL_OPTION_LABEL) {
      throw new HttpError(400, `An option label must be 1-${MAX_APPROVAL_OPTION_LABEL} characters.`);
    }
    if (seen.has(optionValue)) throw new HttpError(400, `Duplicate option value "${optionValue}".`);
    seen.add(optionValue);
    return { value: optionValue, label };
  });
}
function cleanInquiryQuestionOption(value, ref) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, `${ref}: each option needs { value, label }.`);
  }
  const raw = value;
  for (const key of Object.keys(raw)) {
    if (key !== "value" && key !== "label") {
      throw new HttpError(400, `${ref}: unknown option field "${key}".`);
    }
  }
  if (typeof raw.value !== "string" || typeof raw.label !== "string") {
    throw new HttpError(400, `${ref}: each option needs a string value and label.`);
  }
  const optionValue = raw.value.trim();
  const label = raw.label.trim();
  assertNoSessionIdText2(optionValue, `${ref} option value`);
  assertNoSessionIdText2(label, `${ref} option label`);
  if (!optionValue || optionValue.length > MAX_APPROVAL_OPTION_VALUE) {
    throw new HttpError(400, `${ref}: an option value must be 1-${MAX_APPROVAL_OPTION_VALUE} characters.`);
  }
  if (!label || label.length > MAX_APPROVAL_OPTION_LABEL) {
    throw new HttpError(400, `${ref}: an option label must be 1-${MAX_APPROVAL_OPTION_LABEL} characters.`);
  }
  return { value: optionValue, label };
}
function cleanInquiryQuestions(value) {
  if (!Array.isArray(value) || !value.length) {
    throw new HttpError(400, "inquiry-group requires questions[] with at least one question.");
  }
  if (value.length > MAX_INQUIRY_QUESTIONS) {
    throw new HttpError(400, `questions is limited to ${MAX_INQUIRY_QUESTIONS} entries.`);
  }
  const seen = /* @__PURE__ */ new Set();
  const questionError = (id, code, message) => new HttpError(
    400,
    `question "${id}": ${message}`,
    { questionId: id, errors: [{ questionId: id, code, message }] }
  );
  return value.map((entry, index) => {
    const fallbackRef = `questions[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new HttpError(400, `${fallbackRef} must be an object.`);
    }
    const raw = entry;
    for (const key of Object.keys(raw)) {
      if (!["id", "prompt", "kind", "required", "allowNA", "options"].includes(key)) {
        throw new HttpError(400, `${fallbackRef}: unknown field "${key}".`);
      }
    }
    if (typeof raw.id !== "string" || !raw.id || raw.id.length > MAX_INQUIRY_QUESTION_ID || !INQUIRY_QUESTION_ID_RE.test(raw.id)) {
      throw new HttpError(400, `${fallbackRef}: id must match ${INQUIRY_QUESTION_ID_RE} (up to ${MAX_INQUIRY_QUESTION_ID} characters).`);
    }
    const id = raw.id;
    const ref = `question "${id}"`;
    if (seen.has(id)) {
      throw new HttpError(400, `Duplicate question id "${id}".`, {
        questionId: id,
        errors: [{ questionId: id, code: "duplicate_question", message: `Duplicate question id "${id}".` }]
      });
    }
    seen.add(id);
    if (typeof raw.prompt !== "string" || !raw.prompt.trim()) {
      throw questionError(id, "invalid_prompt", "prompt is required.");
    }
    const prompt = raw.prompt.trim();
    assertNoSessionIdText2(prompt, `question "${id}" prompt`);
    if (prompt.length > MAX_INQUIRY_QUESTION_PROMPT) {
      throw questionError(id, "invalid_prompt", `prompt is longer than ${MAX_INQUIRY_QUESTION_PROMPT} characters.`);
    }
    if (typeof raw.kind !== "string" || !INQUIRY_QUESTION_KINDS.includes(raw.kind)) {
      throw questionError(id, "invalid_kind", `kind must be one of: ${INQUIRY_QUESTION_KINDS.join(", ")}.`);
    }
    const kind = raw.kind;
    if (typeof raw.required !== "boolean") throw questionError(id, "invalid_required", "required must be a boolean.");
    if (typeof raw.allowNA !== "boolean") throw questionError(id, "invalid_allowNA", "allowNA must be a boolean.");
    let options = [];
    if (kind === "choice") {
      if (!Array.isArray(raw.options) || !raw.options.length) {
        throw questionError(id, "invalid_options", `a choice question needs 1-${MAX_INQUIRY_QUESTION_OPTIONS} options.`);
      }
      if (raw.options.length > MAX_INQUIRY_QUESTION_OPTIONS) {
        throw questionError(id, "too_many_options", `a choice question is limited to ${MAX_INQUIRY_QUESTION_OPTIONS} options.`);
      }
      const optionSeen = /* @__PURE__ */ new Set();
      options = raw.options.map((option) => {
        let cleaned;
        try {
          cleaned = cleanInquiryQuestionOption(option, ref);
        } catch (error) {
          const message = (error instanceof Error ? error.message : String(error)).replace(/^question "[^"]*":\s*/, "");
          throw questionError(id, "invalid_option", message);
        }
        if (optionSeen.has(cleaned.value)) {
          throw questionError(id, "duplicate_option", `duplicate option value "${cleaned.value}".`);
        }
        optionSeen.add(cleaned.value);
        return cleaned;
      });
    } else if (raw.options !== void 0 && raw.options !== null) {
      if (!Array.isArray(raw.options) || raw.options.length) {
        throw questionError(id, "options_not_allowed", "options is only allowed on a choice question.");
      }
    }
    return { id, prompt, kind, required: raw.required, allowNA: raw.allowNA, options };
  });
}
function canonicalInquiryAnswers(questions, value) {
  return normalizeInquiryAnswers(questions, value);
}
function cleanInquiryAnswers(approval, value) {
  if (Array.isArray(value)) {
    for (const answer of value) assertNoSessionIdText2(answer?.value, "Inquiry answer");
  }
  const questions = approval.questions ?? [];
  const errors = collectInquiryAnswerErrors(questions, value);
  if (errors.length) {
    const first = errors[0];
    const message = first.questionId ? `Question "${first.questionId}": ${first.message}` : first.message;
    throw new HttpError(400, message, { questionId: first.questionId, errors });
  }
  const canonical = canonicalInquiryAnswers(questions, value);
  if (!canonical) throw new HttpError(400, "The answers for this inquiry group are invalid.");
  return canonical;
}
async function assertRoomHubSupportsInquiryGroup(room) {
  if (room.remote !== true) return;
  try {
    await assertHubSupportsInquiryGroup(DATA_DIR);
  } catch (error) {
    if (error instanceof HubCapabilityError) {
      throw new HttpError(error.status, error.message, { code: error.code });
    }
    throw error;
  }
}
function inquiryAnswerSummary(answers) {
  const valueCount = answers.filter((answer) => answer.state === "value").length;
  const naCount = answers.filter((answer) => answer.state === "na").length;
  const skippedCount = answers.filter((answer) => answer.state === "skipped").length;
  const parts = [`${valueCount}/${answers.length} answered`];
  if (naCount) parts.push(`${naCount} N/A`);
  if (skippedCount) parts.push(`${skippedCount} skipped`);
  return parts.join(", ").slice(0, MAX_APPROVAL_MESSAGE);
}
function cleanApprovalMessage(value) {
  if (value === void 0 || value === null) return void 0;
  if (typeof value !== "string") throw new HttpError(400, "message must be a string.");
  const message = value.trim();
  assertNoSessionIdText2(message, "Approval message");
  if (!message) return void 0;
  if (message.length > MAX_APPROVAL_MESSAGE) {
    throw new HttpError(400, `message is longer than ${MAX_APPROVAL_MESSAGE} characters.`);
  }
  return message;
}
function cleanDecisionId(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 120) {
    throw new HttpError(400, "decisionId is required (1-120 characters).");
  }
  return value.trim();
}
function approvalExpiry(kind, value) {
  if (value === void 0 || value === null) {
    return Date.now() + APPROVAL_DEFAULT_TTL_MS[kind];
  }
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes < APPROVAL_MIN_TTL_MINUTES || minutes > APPROVAL_MAX_TTL_MINUTES) {
    throw new HttpError(400, `expiresInMinutes must be between ${APPROVAL_MIN_TTL_MINUTES} and ${APPROVAL_MAX_TTL_MINUTES}.`);
  }
  return Date.now() + Math.round(minutes * 6e4);
}
function pushApprovalEvent(approval, event) {
  approval.events.push(event);
  if (approval.events.length > MAX_APPROVAL_EVENTS) {
    approval.events.splice(0, approval.events.length - MAX_APPROVAL_EVENTS);
  }
}
function approvalSummary(approval) {
  return {
    id: approval.id,
    roomId: approval.roomId,
    kind: approval.kind,
    status: approval.status,
    title: approval.title,
    options: approval.options,
    ...approval.kind === INQUIRY_GROUP_KIND ? { questions: approval.questions ?? [] } : {},
    ...approval.answers ? { answers: approval.answers } : {},
    requestedBy: { handle: approval.requestedBy.handle },
    assignee: { handle: approval.assignee.handle },
    ...approval.decision ? { decision: approval.decision } : {},
    expiresAt: approval.expiresAt,
    version: approval.version,
    createdAt: approval.createdAt,
    updatedAt: approval.updatedAt,
    eventCount: approval.events.length
  };
}
function approvalDetail(approval) {
  return {
    ...approvalSummary(approval),
    body: approval.body,
    events: approval.events
  };
}
function compareApprovals(a, b) {
  const active = Number(b.status === "pending") - Number(a.status === "pending");
  if (active) return active;
  if (a.status === "pending" && b.status === "pending") return a.expiresAt - b.expiresAt;
  return b.updatedAt - a.updatedAt;
}
function cleanApprovalStatusFilter(value) {
  const raw = normalize(value || "all");
  if (!raw || raw === "all") return "all";
  if (APPROVAL_STATUSES.includes(raw)) return raw;
  throw new HttpError(400, `status must be one of: all, ${APPROVAL_STATUSES.join(", ")}.`);
}
async function withRoomApproval(roomId, mutate) {
  await acquireLock();
  try {
    const store = await readStore();
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    const approvalStore = await readApprovalStore(room.id);
    const result = await mutate(room, approvalStore);
    await writeApprovalStore(room.id, approvalStore);
    return result;
  } finally {
    await releaseLock();
  }
}
async function appendApprovalMessage(room, approval, text, mentions = [], silent = true, systemWake) {
  const message = messageFor(
    room,
    { kind: "system", handle: "rooms" },
    text,
    mentions,
    silent,
    "approval"
  );
  message.approvalId = approval.id;
  if (systemWake) {
    message.systemWake = systemWake;
    message.wake = "now";
  }
  await appendMessage(room.id, message);
  return message;
}
async function createApproval(roomId, input, actor) {
  return withRoomApproval(roomId, async (room, store) => {
    if (store.approvals.length >= MAX_APPROVALS_PER_ROOM) {
      throw new HttpError(409, `This room already has ${MAX_APPROVALS_PER_ROOM} approval requests.`);
    }
    const kind = cleanApprovalKind(input.kind);
    const title = cleanApprovalTitle(input.title);
    const body = cleanApprovalBody(input.body);
    if (kind === INQUIRY_GROUP_KIND) {
      if (input.value !== void 0) {
        throw new HttpError(400, "inquiry-group does not accept value.");
      }
    } else if (input.questions !== void 0 && input.questions !== null) {
      throw new HttpError(400, "questions is only supported for inquiry-group.");
    }
    const options = cleanApprovalOptions(input.options, kind);
    const questions = kind === INQUIRY_GROUP_KIND ? cleanInquiryQuestions(input.questions) : void 0;
    if (kind === INQUIRY_GROUP_KIND) {
      await assertRoomHubSupportsInquiryGroup(room);
    }
    const now = Date.now();
    const expiresAt = approvalExpiry(kind, input.expiresInMinutes);
    const approval = {
      id: `a_${randomBytes6(6).toString("hex")}`,
      roomId: room.id,
      kind,
      status: "pending",
      title,
      body,
      options,
      ...questions ? { questions } : {},
      requestedBy: {
        ...actor.sessionId ? { sessionId: actor.sessionId } : {},
        handle: actor.handle
      },
      assignee: { sessionId: null, handle: "you" },
      expiresAt,
      version: 1,
      events: [{
        ts: now,
        kind: "created",
        by: actor.sessionId ? `@${actor.handle}` : "the user",
        text: kind === INQUIRY_GROUP_KIND ? `Requested answers to ${questions.length} question${questions.length === 1 ? "" : "s"}.` : `Requested ${kind === "approval" ? "an approval" : "an answer"}.`
      }],
      createdAt: now,
      updatedAt: now
    };
    store.approvals.push(approval);
    await appendApprovalMessage(room, approval, `\u5BA1\u6279\u8BF7\u6C42\uFF1A${title}\uFF08\u5F85\u6279\uFF09`);
    return { room, approval };
  });
}
function approvalDecisionStatus(approval, value) {
  if (approval.kind === "inquiry") return "answered";
  return value === "approve" ? "approved" : "denied";
}
function cleanDecisionValue(approval, value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, "value is required.");
  }
  const raw = value.trim();
  assertNoSessionIdText2(raw, "Approval answer");
  if (approval.kind === "approval") {
    if (raw !== "approve" && raw !== "deny") {
      throw new HttpError(400, 'value must be "approve" or "deny" for an approval.');
    }
    return raw;
  }
  if (raw.length > 500) throw new HttpError(400, "An answer is limited to 500 characters.");
  return raw;
}
function approvalOutcomeText(approval, status, decision) {
  const label = status === "approved" ? "\u6279\u51C6" : status === "denied" ? "\u9A73\u56DE" : status === "answered" ? `\u56DE\u7B54\uFF1A${decision.value}` : status;
  const note = decision.message ? `\uFF08\u5907\u6CE8\uFF1A${decision.message}\uFF09` : "";
  return `\u5BA1\u6279\u7ED3\u679C\uFF1A${approval.title} \u2192 ${label}${note}`;
}
async function decideApproval(roomId, approvalRef, input, actor) {
  return withRoomApproval(roomId, async (room, store) => {
    const approval = findApproval(store, approvalRef);
    if (!approval) throw new HttpError(404, "Approval request not found.");
    const decisionId = cleanDecisionId(input.decisionId);
    const isGroup = approval.kind === INQUIRY_GROUP_KIND;
    const groupQuestions = isGroup ? approval.questions ?? [] : [];
    if (approval.status !== "pending") {
      if (isGroup) {
        if (!approval.decision) {
          throw new HttpError(409, `This request is already ${approval.status}.`, { approval: approvalDetail(approval) });
        }
        const stored = approval.decision;
        const incoming = canonicalInquiryAnswers(groupQuestions, input.answers);
        const sameAnswers = Boolean(incoming) && JSON.stringify(incoming) === JSON.stringify(stored.answers ?? []);
        const sameVersion = input.expectedVersion === stored.expectedVersion;
        const incomingMessage = input.message === void 0 || input.message === null ? void 0 : typeof input.message === "string" ? input.message.trim() || void 0 : /* @__PURE__ */ Symbol("invalid");
        const sameMessage = incomingMessage === (stored.message ?? void 0);
        if (stored.decisionId === decisionId && sameAnswers && sameVersion && sameMessage) {
          return { room, approval, duplicate: true };
        }
        if (stored.decisionId === decisionId) {
          throw new HttpError(409, "This decision id was already used with a different answer set, expectedVersion or note.", {
            code: "decision_conflict",
            approval: approvalDetail(approval)
          });
        }
        throw new HttpError(409, `This request is already ${approval.status}.`, {
          code: "already_answered",
          approval: approvalDetail(approval)
        });
      }
      if (approval.decision) return { room, approval, duplicate: true, systemWake: null };
      throw new HttpError(409, `This request is already ${approval.status}.`, { approval: approvalDetail(approval) });
    }
    const now = Date.now();
    if (approval.expiresAt <= now) {
      approval.status = "expired";
      approval.version += 1;
      approval.updatedAt = now;
      pushApprovalEvent(approval, { ts: now, kind: "expired", by: "rooms", text: "Expired without a decision." });
      await writeApprovalStore(room.id, store);
      await appendApprovalMessage(room, approval, `\u5BA1\u6279\u8BF7\u6C42\uFF1A${approval.title}\uFF08\u5DF2\u8FC7\u671F\uFF09`);
      throw new HttpError(409, "This request has expired.", { approval: approvalDetail(approval) });
    }
    if (isGroup) {
      if (typeof input.expectedVersion !== "number" || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
        throw new HttpError(400, "expectedVersion is required for an inquiry-group decision.");
      }
      const expectedVersion2 = input.expectedVersion;
      if (expectedVersion2 !== approval.version) {
        throw new HttpError(409, "This request changed since it was loaded. Refresh and try again.", {
          code: "version_conflict",
          approval: approvalDetail(approval)
        });
      }
      if (input.value !== void 0 && input.value !== null && String(input.value).trim()) {
        throw new HttpError(400, "inquiry-group decisions use answers[]; value is not accepted.");
      }
      const answers = cleanInquiryAnswers(approval, input.answers);
      const message2 = cleanApprovalMessage(input.message);
      const status2 = "answered";
      const value2 = inquiryAnswerSummary(answers);
      const decision2 = {
        by: { kind: actor.kind === "remote-admin" ? "remote-admin" : "user", handle: "you" },
        at: now,
        value: value2,
        answers,
        ...message2 ? { message: message2 } : {},
        source: actor.source,
        ...actor.ip ? { ip: actor.ip } : {},
        ...actor.commandId ? { commandId: actor.commandId } : {},
        decisionId,
        expectedVersion: expectedVersion2
      };
      approval.status = status2;
      approval.decision = decision2;
      approval.answers = answers;
      approval.version += 1;
      approval.updatedAt = now;
      pushApprovalEvent(approval, {
        ts: now,
        kind: "decided",
        by: actor.kind === "remote-admin" ? "remote-admin" : "the user",
        text: `${status2}: ${value2}${message2 ? ` \u2014 ${message2}` : ""} (expectedVersion ${expectedVersion2})`.slice(0, MAX_APPROVAL_MESSAGE)
      });
      await appendApprovalMessage(
        room,
        approval,
        approvalOutcomeText(approval, status2, decision2),
        approval.requestedBy.handle ? [approval.requestedBy.handle] : [],
        false
      );
      return { room, approval, duplicate: false };
    }
    let expectedVersion;
    if (input.expectedVersion !== void 0 && input.expectedVersion !== null) {
      const expected = Number(input.expectedVersion);
      if (!Number.isFinite(expected) || !Number.isInteger(expected) || expected < 1 || expected !== approval.version) {
        throw new HttpError(409, "This request changed since it was loaded. Refresh and try again.", {
          approval: approvalDetail(approval)
        });
      }
      expectedVersion = expected;
    }
    const value = cleanDecisionValue(approval, input.value);
    const message = cleanApprovalMessage(input.message);
    const status = approvalDecisionStatus(approval, value);
    const decision = {
      by: { kind: actor.kind === "remote-admin" ? "remote-admin" : "user", handle: "you" },
      at: now,
      value,
      ...message ? { message } : {},
      source: actor.source,
      ...actor.ip ? { ip: actor.ip } : {},
      ...actor.commandId ? { commandId: actor.commandId } : {},
      decisionId,
      ...expectedVersion !== void 0 ? { expectedVersion } : {}
    };
    approval.status = status;
    approval.decision = decision;
    approval.version += 1;
    approval.updatedAt = now;
    pushApprovalEvent(approval, {
      ts: now,
      kind: "decided",
      by: actor.kind === "remote-admin" ? "remote-admin" : "the user",
      text: `${status}${message ? `: ${message}` : ""}${expectedVersion !== void 0 ? ` (expectedVersion ${expectedVersion})` : ""}`.slice(0, MAX_APPROVAL_MESSAGE)
    });
    const requester = approval.requestedBy.sessionId ? memberOf(room, approval.requestedBy.sessionId) : null;
    const systemEvent = requester && requester.sessionId !== actor.sessionId ? { id: `approval:${approval.id}`, label: "\u5BA1\u6279\u51B3\u5B9A", target: requester.handle } : null;
    const decisionMessage = await appendApprovalMessage(
      room,
      approval,
      approvalOutcomeText(approval, status, decision),
      approval.requestedBy.handle ? [approval.requestedBy.handle] : [],
      false,
      systemEvent ?? void 0
    );
    const systemWake = systemEvent ? enqueueSystemWake(room, decisionMessage, requester) : null;
    return { room, approval, duplicate: false, systemWake };
  });
}
async function cancelApproval(roomId, approvalRef, input, actor) {
  return withRoomApproval(roomId, async (room, store) => {
    const approval = findApproval(store, approvalRef);
    if (!approval) throw new HttpError(404, "Approval request not found.");
    if (approval.status === "cancelled") return { room, approval, duplicate: true };
    if (approval.status !== "pending") {
      throw new HttpError(409, `This request is already ${approval.status}.`, { approval: approvalDetail(approval) });
    }
    if (actor.kind === "agent" && approval.requestedBy.sessionId !== actor.sessionId) {
      throw new HttpError(403, "Only the requester can cancel this request.");
    }
    const now = Date.now();
    if (approval.expiresAt <= now) {
      approval.status = "expired";
      approval.version += 1;
      approval.updatedAt = now;
      pushApprovalEvent(approval, { ts: now, kind: "expired", by: "rooms", text: "Expired without a decision." });
      await writeApprovalStore(room.id, store);
      await appendApprovalMessage(room, approval, `\u5BA1\u6279\u8BF7\u6C42\uFF1A${approval.title}\uFF08\u5DF2\u8FC7\u671F\uFF09`);
      throw new HttpError(409, "This request has expired.", { approval: approvalDetail(approval) });
    }
    const reason = cleanApprovalMessage(input.reason);
    approval.status = "cancelled";
    approval.version += 1;
    approval.updatedAt = now;
    pushApprovalEvent(approval, {
      ts: now,
      kind: "cancelled",
      by: actor.kind === "agent" ? `@${actor.handle}` : "the user",
      ...reason ? { text: reason } : {}
    });
    await appendApprovalMessage(
      room,
      approval,
      `\u5BA1\u6279\u8BF7\u6C42\uFF1A${approval.title}\uFF08\u5DF2\u53D6\u6D88\uFF09${reason ? `\uFF08\u539F\u56E0\uFF1A${reason}\uFF09` : ""}`
    );
    return { room, approval, duplicate: false };
  });
}
async function listApprovals(roomId, status) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  const approvalStore = await readApprovalStore(room.id);
  const selected = approvalStore.approvals.filter((approval) => status === "all" || approval.status === status).sort(compareApprovals);
  return {
    roomId: room.id,
    approvals: selected.map(approvalSummary),
    counts: {
      total: approvalStore.approvals.length,
      pending: approvalStore.approvals.filter((approval) => approval.status === "pending").length
    }
  };
}
async function listAllApprovals(status, limit) {
  const store = await readStore();
  const rows = [];
  let pending = 0;
  let total = 0;
  for (const room of store.rooms) {
    const approvalStore = await readApprovalStore(room.id);
    for (const approval of approvalStore.approvals) {
      total += 1;
      if (approval.status === "pending") pending += 1;
      if (status !== "all" && approval.status !== status) continue;
      rows.push({ ...approvalSummary(approval), roomName: room.name });
    }
  }
  rows.sort((a, b) => {
    const active = Number(b.status === "pending") - Number(a.status === "pending");
    if (active) return active;
    if (a.status === "pending" && b.status === "pending") return a.expiresAt - b.expiresAt;
    return b.updatedAt - a.updatedAt;
  });
  return {
    approvals: rows.slice(0, limit),
    counts: { pending, total }
  };
}
async function readApproval(roomId, approvalRef) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  const approvalStore = await readApprovalStore(room.id);
  const approval = findApproval(approvalStore, approvalRef);
  if (!approval) throw new HttpError(404, "Approval request not found.");
  return { roomId: room.id, approval: approvalDetail(approval) };
}
async function expireApprovals() {
  let files2;
  try {
    files2 = await fs8.readdir(APPROVALS_DIR);
  } catch (error) {
    if (error?.code === "ENOENT") return 0;
    throw error;
  }
  await acquireLock();
  try {
    const store = await readStore();
    const now = Date.now();
    const changedRooms = /* @__PURE__ */ new Set();
    for (const file of files2) {
      if (!file.endsWith(".json")) continue;
      const roomId = file.slice(0, -".json".length);
      const room = store.rooms.find((entry) => entry.id === roomId);
      if (!room) continue;
      const approvalStore = await readApprovalStore(room.id);
      let changed = false;
      for (const approval of approvalStore.approvals) {
        if (approval.status !== "pending" || approval.expiresAt > now) continue;
        approval.status = "expired";
        approval.version += 1;
        approval.updatedAt = now;
        pushApprovalEvent(approval, { ts: now, kind: "expired", by: "rooms", text: "Expired without a decision." });
        await appendApprovalMessage(room, approval, `\u5BA1\u6279\u8BF7\u6C42\uFF1A${approval.title}\uFF08\u5DF2\u8FC7\u671F\uFF09`);
        changed = true;
        changedRooms.add(room.id);
      }
      if (changed) await writeApprovalStore(room.id, approvalStore);
    }
    return changedRooms.size;
  } finally {
    await releaseLock();
  }
}
async function createRoom(name) {
  const clean = name.trim();
  assertNoSessionIdText2(clean, "Room name");
  if (!clean || clean.length > 60) throw new HttpError(400, "Room name must be 1-60 characters.");
  return withStore(async (store) => {
    const existing = findRoom(store, clean);
    if (existing) throw new HttpError(409, `A room named "${existing.name}" already exists.`);
    const room = {
      id: newId2("r"),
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
    if (patch.remote !== void 0) {
      if (typeof patch.remote !== "boolean") throw new HttpError(400, "remote must be true or false.");
      room.remote = patch.remote;
      await appendMessage(room.id, messageFor(
        room,
        { kind: "system", handle: "rooms" },
        patch.remote ? "Room is now shared to the remote Hub." : "Room is no longer shared to the remote Hub.",
        [],
        true
      ));
    }
    if (patch.name !== void 0) {
      const name = String(patch.name).trim();
      assertNoSessionIdText2(name, "Room name");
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
var CLIENT_POST_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
async function postAsUser(roomId, input, remote) {
  const text = String(input.text ?? "").trim();
  assertNoSessionIdText2(text, "Message text");
  if (remote && input.attachments !== void 0) {
    throw new HttpError(400, "Attachments cannot be sent from the remote Hub.");
  }
  const attachmentIds = Array.isArray(input.attachments) ? input.attachments : [];
  if (!text && !attachmentIds.length) throw new HttpError(400, "Message text is empty.");
  if (text.length > MAX_TEXT) throw new HttpError(400, `Message text is longer than ${MAX_TEXT} characters.`);
  let clientPostId;
  if (input.clientPostId !== void 0) {
    if (typeof input.clientPostId !== "string" || !CLIENT_POST_ID_RE.test(input.clientPostId)) {
      throw new HttpError(400, 'clientPostId must be 1-200 characters of letters, digits, "_" or "-".');
    }
    clientPostId = input.clientPostId;
  }
  const before = await readStore();
  const beforeRoom = findRoom(before, roomId);
  if (!beforeRoom) throw new HttpError(404, "Room not found.");
  if (clientPostId) {
    const replay = await clientPostIdReplay(beforeRoom.id, clientPostId, text, attachmentIds);
    if (replay) return replay;
  }
  const refs = await attachmentRoute(files.resolve(beforeRoom.id, input.attachments));
  const result = await withStore(async (store) => {
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.");
    if (remote) {
      if (room.remote !== true) throw new HttpError(403, "This room is no longer shared.");
      const previous = (await readMessages(room.id)).find((entry) => entry.remoteCommandId === remote.id);
      if (previous) return { message: previous, humanMentioned: false, targets: [], docRefs: previous.docRefs ?? [], unresolvedDocs: [] };
      if (remote.expiresAt <= Date.now()) throw new HttpError(409, "The remote command expired.");
    }
    if (clientPostId) {
      const replay = await clientPostIdReplay(room.id, clientPostId, text, attachmentIds);
      if (replay) return replay;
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
    const mentions = desired.filter((handle) => handle === "everyone" || handle === humanHandle || known.has(handle));
    const message = messageFor(room, { kind: "user", handle: remote ? "remote-admin" : "you" }, text, mentions);
    if (remote) message.remoteCommandId = remote.id;
    if (cited.refs.length) message.docRefs = cited.refs;
    if (refs.length) message.attachments = refs;
    if (clientPostId) message.clientPostId = clientPostId;
    for (const ref of refs) assertNoSessionIdText2(ref.name, "Attachment name");
    await appendMessage(room.id, message);
    await attachmentRoute(files.publish(room.id, refs, message.id));
    return {
      message,
      humanMentioned: Boolean(humanHandle) && mentions.includes(humanHandle),
      targets: mentions.includes("everyone") ? room.members.map((member) => member.handle) : mentions.filter((handle) => handle !== humanHandle),
      docRefs: cited.refs,
      unresolvedDocs: cited.unresolved
    };
  });
  void emit("message", { roomId, message: result.message });
  void emit("rooms-changed", { at: Date.now() });
  return result;
}
async function clientPostIdReplay(roomId, clientPostId, text, attachmentIds) {
  const previous = (await readMessages(roomId)).find((entry) => entry.clientPostId === clientPostId);
  if (!previous) return null;
  const previousIds = (previous.attachments ?? []).map((entry) => entry.id);
  const sameIds = previousIds.length === attachmentIds.length && previousIds.every((id, index) => id === attachmentIds[index]);
  if (previous.text !== text || !sameIds) {
    throw new HttpError(409, "clientPostId was reused with different content.");
  }
  return { message: previous, humanMentioned: false, targets: [], docRefs: previous.docRefs ?? [], unresolvedDocs: [] };
}
var MAX_SYNC_PAGE = 500;
async function syncRoomMessages(roomId, url) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  if (room.remote !== true) throw new HttpError(403, "This room is not shared to the remote Hub.");
  const messages = await readMessages(room.id);
  const after = url.searchParams.get("after") ?? "";
  let selected = messages;
  if (after) {
    const index = messages.findIndex((message) => message.id === after);
    selected = index >= 0 ? messages.slice(index + 1) : messages;
  }
  const limit = Math.min(MAX_SYNC_PAGE, Math.max(1, Number(url.searchParams.get("limit")) || 200));
  const sliced = selected.slice(0, limit);
  const hubSafe = (message) => {
    if (!message.attachments?.length) return message;
    return {
      ...message,
      attachments: message.attachments.map((attachment) => ({ name: attachment.name, bytes: attachment.bytes }))
    };
  };
  return {
    messages: sliced.map(hubSafe),
    lastId: sliced[sliced.length - 1]?.id ?? after,
    remaining: Math.max(0, selected.length - sliced.length)
  };
}
async function syncRoomDocs(roomId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  if (room.remote !== true) throw new HttpError(403, "This room is not shared to the remote Hub.");
  const index = await readDocIndex(room.id);
  const ticketStore = await readTicketStore(room.id).catch(() => null);
  const ticketNums = new Map((ticketStore?.tickets ?? []).map((ticket) => [ticket.id, ticket.num]));
  const docs = [];
  for (const doc of index.docs) {
    docs.push({
      ...docView(doc, doc.ticketId ? ticketNums.get(doc.ticketId) ?? null : null),
      content: await readDocContent(room.id, doc)
    });
  }
  return { roomId: room.id, docs };
}
async function syncRoomTickets(roomId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  if (room.remote !== true) throw new HttpError(403, "This room is not shared to the remote Hub.");
  const ticketStore = await readTicketStore(room.id);
  return {
    roomId: room.id,
    tickets: ticketStore.tickets.map((ticket) => ticketDetail(ticket))
  };
}
function approvalHubView(approval) {
  return {
    id: approval.id,
    roomId: approval.roomId,
    kind: approval.kind,
    status: approval.status,
    title: approval.title,
    body: approval.body,
    options: approval.options,
    ...approval.kind === INQUIRY_GROUP_KIND ? { questions: approval.questions ?? [] } : {},
    ...approval.answers ? { answers: approval.answers } : {},
    requestedBy: { handle: approval.requestedBy.handle },
    assignee: { sessionId: null, handle: approval.assignee.handle },
    ...approval.decision ? { decision: approval.decision } : {},
    expiresAt: approval.expiresAt,
    version: approval.version,
    events: approval.events,
    createdAt: approval.createdAt,
    updatedAt: approval.updatedAt
  };
}
async function syncRoomApprovals(roomId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  if (room.remote !== true) throw new HttpError(403, "This room is not shared to the remote Hub.");
  const approvalStore = await readApprovalStore(room.id);
  return {
    roomId: room.id,
    approvals: approvalStore.approvals.map(approvalHubView)
  };
}
async function syncRoomRuntime(roomId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  if (room.remote !== true) throw new HttpError(403, "This room is not shared to the remote Hub.");
  const at = Date.now();
  const members = await Promise.all(room.members.slice(0, 50).map(async (member) => {
    try {
      const status = await host.sessions.status(member.sessionId);
      return { handle: member.handle, status: status.status, at };
    } catch {
      return { handle: member.handle, status: "unknown", at };
    }
  }));
  return { roomId: room.id, members };
}
function sanitizedQueueReason(reasons) {
  const list = Array.isArray(reasons) ? reasons : [];
  if (list.includes("host-limit")) return "host-limit";
  if (list.includes("room-budget")) return "room-budget";
  if (list.includes("agent-budget") || list.includes("human-budget") || list.includes("force-budget")) {
    return "pool-budget";
  }
  if (list.includes("recipient-limit")) return "recipient-limit";
  if (list.includes("send-failed")) return "send-failed";
  return null;
}
function sanitizedRoomQuota(roomId) {
  const snapshot = quotaSnapshotFor({ roomIds: [roomId], now: Date.now() });
  const entry = snapshot.rooms?.[roomId];
  const roomPool = entry?.agent ?? makeQuotaPool(roomAgentUsed(roomId), WAKE_ROOM_LIMIT);
  const roomQueued = entry?.queued ?? { mentions: 0, nextAt: null, reasons: [] };
  const pool = (value) => ({ used: value.used, limit: value.limit });
  const roomHostLimited = roomQueued.reasons.includes("host-limit") || entry?.level === "host-limit";
  const queueReason = sanitizedQueueReason(roomQueued.reasons);
  return {
    asOf: snapshot.asOf,
    warnPercent: snapshot.warnPercent,
    level: entry?.level ?? "ok",
    overallLevel: snapshot.overallLevel,
    hostPrompt: {
      used: snapshot.hostPrompt.used,
      limit: snapshot.hostPrompt.limit,
      windowMs: snapshot.hostPrompt.windowMs,
      nextAt: snapshot.hostPrompt.nextAt,
      resetAt: snapshot.hostPrompt.resetAt,
      limited: snapshot.hostPrompt.limited
    },
    pools: {
      agent: pool(snapshot.pools.agent),
      human: pool(snapshot.pools.human),
      force: pool(snapshot.pools.force),
      total: { used: snapshot.pools.total.used, limit: snapshot.pools.total.limit }
    },
    room: {
      agent: pool(roomPool),
      queued: {
        mentions: roomQueued.mentions,
        nextAt: roomQueued.nextAt,
        hostLimited: roomHostLimited,
        reason: queueReason
      }
    },
    queued: {
      mentions: snapshot.queued.mentions,
      nextAt: snapshot.queued.nextAt,
      hostLimited: snapshot.queued.hostLimited,
      reason: queueReason
    }
  };
}
async function syncRoomQuota(roomId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  if (room.remote !== true) throw new HttpError(403, "This room is not shared to the remote Hub.");
  return sanitizedRoomQuota(room.id);
}
async function syncRoomLeaderStatus(roomId) {
  const store = await readStore();
  const room = findRoom(store, roomId);
  if (!room) throw new HttpError(404, "Room not found.");
  if (room.remote !== true) throw new HttpError(403, "This room is not shared to the remote Hub.");
  const leader = leadMemberOf(room);
  if (!leader) return null;
  const messages = await readMessages(room.id);
  const line = findLatestStatusLine(messages, { handle: leader.handle, sessionId: leader.sessionId });
  if (!line) {
    return { handle: leader.handle, state: "unknown", kind: "unknown", label: "", at: null };
  }
  const supplement = sanitizeLeaderStatusText(line.supplement);
  const progress = sanitizeLeaderStatusText(line.progress);
  const next = sanitizeLeaderStatusText(line.next);
  return {
    handle: leader.handle,
    state: "reported",
    kind: line.kind,
    label: sanitizeLeaderStatusLabel(line.label, line.kind),
    at: line.ts,
    ...supplement ? { supplement } : {},
    ...progress ? { progress } : {},
    ...next ? { next } : {}
  };
}
var HttpError = class extends Error {
  status;
  details;
  constructor(status, message, details) {
    super(message);
    this.status = status;
    if (details) this.details = details;
  }
};
function assertNoSessionIdText2(value, field = "Text") {
  try {
    assertNoSessionIdText(value, field);
  } catch (error) {
    if (error instanceof Error) throw new HttpError(400, error.message);
    throw error;
  }
}
async function hubRoute(task) {
  try {
    return await task;
  } catch (error) {
    if (error instanceof HubAdminError) {
      throw new HttpError(error.status, error.message, { code: error.code });
    }
    throw error;
  }
}
async function attachmentRoute(task) {
  try {
    return await task;
  } catch (error) {
    if (error instanceof AttachmentError) {
      throw new HttpError(error.status, error.message, { code: error.code, ...error.details ?? {} });
    }
    throw error;
  }
}
function hubPathPart(value, label) {
  let text;
  try {
    text = decodeURIComponent(value);
  } catch {
    throw new HttpError(400, `The ${label} is not valid URL encoding.`);
  }
  if (!text || text.length > 200) throw new HttpError(400, `The ${label} is invalid.`);
  return text;
}
function hubApprovalQuery(params) {
  const statuses = /* @__PURE__ */ new Set(["pending", "approved", "denied", "answered", "expired", "cancelled"]);
  const query = new URLSearchParams();
  const status = (params.get("status") ?? "").trim();
  if (status) {
    if (!statuses.has(status)) throw new HttpError(400, "The approval status filter is invalid.");
    query.set("status", status);
  }
  const limit = Math.min(200, Math.max(1, Number(params.get("limit")) || 0));
  if (limit) query.set("limit", String(limit));
  return query.toString();
}
function hubRoomIds(match) {
  return {
    nodeId: hubPathPart(match[1], "node id"),
    roomId: hubPathPart(match[2], "room id")
  };
}
async function quotaAnswer(url) {
  const store = await readStore();
  const requested = (url.searchParams.get("room") ?? "").trim();
  let scoped;
  if (requested) {
    const room = findRoom(store, requested) ?? store.rooms.find((entry) => entry.id === requested);
    if (!room) throw new HttpError(404, "Room not found.");
    scoped = [room.id];
  }
  return quotaSnapshotFor({ ...scoped ? { roomIds: scoped } : {}, now: Date.now() });
}
async function route(method, url, body) {
  const pathname = url.pathname;
  if (pathname === "/state" && method === "GET") return stateAnswer();
  if (pathname === "/quota" && method === "GET") return quotaAnswer(url);
  if (pathname === "/docs/export" && method === "POST") {
    const input = parseJson(body);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new HttpError(400, "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61\u3002");
    }
    const { title, content } = input;
    try {
      const saved = await saveDocExport({ title, content });
      return { ok: true, fileName: saved.fileName, path: saved.path };
    } catch (error) {
      if (error instanceof DocExportError) throw new HttpError(error.status, error.message);
      throw new HttpError(500, "\u65E0\u6CD5\u5199\u5165\u4E0B\u8F7D\u6587\u4EF6\u5939\u3002");
    }
  }
  if (pathname === "/hub/admin/status" && method === "GET") return hubRoute(hubAdminStatus(DATA_DIR));
  if (pathname === "/hub/admin/test" && method === "POST") {
    const input = parseJson(body);
    return hubRoute(hubAdminTest(DATA_DIR, input));
  }
  if (pathname === "/hub/admin/connect" && method === "POST") {
    const input = parseJson(body);
    return hubRoute(hubAdminConnect(DATA_DIR, input, input.replace === true));
  }
  if (pathname === "/hub/admin/disconnect" && method === "POST") {
    return hubRoute(hubAdminDisconnect(DATA_DIR));
  }
  if (pathname === "/hub/admin/nodes" && method === "GET") {
    return hubRoute(hubAdminNodes(DATA_DIR));
  }
  const hubRevoke = pathname.match(/^\/hub\/admin\/nodes\/([^/]+)\/revoke$/);
  if (hubRevoke && method === "POST") {
    return hubRoute(hubAdminRevoke(DATA_DIR, hubPathPart(hubRevoke[1], "node id")));
  }
  if (pathname === "/hub/admin/rooms" && method === "GET") {
    const nodeId = url.searchParams.get("nodeId") ?? "";
    if (nodeId.length > 200) throw new HttpError(400, "The node id is invalid.");
    return hubRoute(hubAdminRooms(DATA_DIR, nodeId));
  }
  if (pathname === "/hub/admin/approvals" && method === "GET") {
    return hubRoute(hubAdminApprovals(DATA_DIR, hubApprovalQuery(url.searchParams)));
  }
  if (pathname === "/hub/admin/commands" && method === "POST") {
    const input = parseJson(body);
    const nodeId = typeof input.nodeId === "string" ? input.nodeId.trim() : "";
    const roomId2 = typeof input.roomId === "string" ? input.roomId.trim() : "";
    const type = typeof input.type === "string" ? input.type : "";
    if (!nodeId || !roomId2 || !["message.post", "ticket.create", "ticket.update"].includes(type)) {
      throw new HttpError(400, "A message or ticket command needs a node, room and supported type.");
    }
    if (!input.payload || typeof input.payload !== "object") {
      throw new HttpError(400, "The command payload is invalid.");
    }
    return hubRoute(hubAdminCreateCommand(DATA_DIR, nodeId, roomId2, {
      type,
      payload: input.payload,
      ...typeof input.idempotencyKey === "string" && input.idempotencyKey.trim() ? { idempotencyKey: input.idempotencyKey.trim().slice(0, 120) } : {}
    }));
  }
  const hubCommand = pathname.match(/^\/hub\/admin\/commands\/([^/]+)$/);
  if (hubCommand && method === "GET") {
    return hubRoute(hubAdminCommand(DATA_DIR, hubPathPart(hubCommand[1], "command id")));
  }
  const hubApprovalDecide = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals\/([^/]+)\/decide$/);
  if (hubApprovalDecide && method === "POST") {
    const { nodeId, roomId: roomId2 } = hubRoomIds(hubApprovalDecide);
    const approvalId = hubPathPart(hubApprovalDecide[3], "approval id");
    const input = parseJson(body);
    const hasValue = typeof input.value === "string" && Boolean(input.value.trim());
    const hasAnswers = Array.isArray(input.answers);
    if (!hasValue && !hasAnswers || typeof input.decisionId !== "string" || !input.decisionId.trim()) {
      throw new HttpError(400, "A decision needs a value or answers and a client decision id.");
    }
    return hubRoute(hubAdminDecide(DATA_DIR, nodeId, roomId2, approvalId, {
      value: typeof input.value === "string" ? input.value : "",
      ...hasAnswers ? { answers: input.answers } : {},
      ...typeof input.message === "string" ? { message: input.message } : {},
      decisionId: input.decisionId,
      ...typeof input.expectedVersion === "number" ? { expectedVersion: input.expectedVersion } : {}
    }));
  }
  const hubApprovalDetail = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals\/([^/]+)$/);
  if (hubApprovalDetail && method === "GET") {
    const { nodeId, roomId: roomId2 } = hubRoomIds(hubApprovalDetail);
    return hubRoute(hubAdminApprovalDetail(DATA_DIR, nodeId, roomId2, hubPathPart(hubApprovalDetail[3], "approval id")));
  }
  const hubRoomApprovals = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)\/approvals$/);
  if (hubRoomApprovals && method === "GET") {
    const { nodeId, roomId: roomId2 } = hubRoomIds(hubRoomApprovals);
    return hubRoute(hubAdminRoomApprovals(DATA_DIR, nodeId, roomId2, hubApprovalQuery(url.searchParams)));
  }
  const hubDocDetail = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)\/docs\/([^/]+)$/);
  if (hubDocDetail && method === "GET") {
    const { nodeId, roomId: roomId2 } = hubRoomIds(hubDocDetail);
    return hubRoute(hubAdminDocDetail(DATA_DIR, nodeId, roomId2, hubPathPart(hubDocDetail[3], "document id")));
  }
  const hubPurge = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)\/purge$/);
  if (hubPurge && method === "POST") {
    const { nodeId, roomId: roomId2 } = hubRoomIds(hubPurge);
    const input = parseJson(body);
    if (typeof input.confirm !== "string" || !input.confirm) {
      throw new HttpError(400, "Type the room id to confirm a purge.");
    }
    return hubRoute(hubAdminPurge(DATA_DIR, nodeId, roomId2, { confirm: input.confirm }));
  }
  const hubRoom = pathname.match(/^\/hub\/admin\/rooms\/([^/]+)\/([^/]+)$/);
  if (hubRoom && method === "GET") {
    const { nodeId, roomId: roomId2 } = hubRoomIds(hubRoom);
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200));
    return hubRoute(hubAdminRoomDetail(DATA_DIR, nodeId, roomId2, limit));
  }
  const remoteMessage = pathname.match(/^\/sync\/rooms\/([^/]+)\/message$/);
  if (remoteMessage && method === "POST") {
    const input = parseJson(body);
    if (typeof input.commandId !== "string" || !/^cmd_[a-z0-9_]+$/.test(input.commandId) || typeof input.expiresAt !== "number" || !Number.isFinite(input.expiresAt)) {
      throw new HttpError(400, "A valid remote command identity and expiry are required.");
    }
    return postAsUser(decodeURIComponent(remoteMessage[1]), input, { id: input.commandId, expiresAt: input.expiresAt });
  }
  const syncMatch = pathname.match(/^\/sync\/rooms\/([^/]+)\/(messages|docs|tickets|approvals|runtime|quota|leader-status)$/);
  if (syncMatch) {
    if (method !== "GET") throw new HttpError(404, "Not found.");
    let roomId2;
    try {
      roomId2 = decodeURIComponent(syncMatch[1]);
    } catch {
      throw new HttpError(400, "The room id is not valid URL encoding.");
    }
    if (syncMatch[2] === "messages") return syncRoomMessages(roomId2, url);
    if (syncMatch[2] === "docs") return syncRoomDocs(roomId2);
    if (syncMatch[2] === "tickets") return syncRoomTickets(roomId2);
    if (syncMatch[2] === "approvals") return syncRoomApprovals(roomId2);
    if (syncMatch[2] === "quota") return syncRoomQuota(roomId2);
    if (syncMatch[2] === "leader-status") return syncRoomLeaderStatus(roomId2);
    return syncRoomRuntime(roomId2);
  }
  if (pathname === "/rooms" && method === "POST") {
    const input = parseJson(body);
    const room = await createRoom(String(input.name ?? ""));
    const messages = await readMessages(room.id);
    void emit("rooms-changed", { at: Date.now() });
    return { room: roomView(room, messages[messages.length - 1] ?? null, messages.length) };
  }
  if (pathname === "/approvals" && method === "GET") {
    const status = cleanApprovalStatusFilter(url.searchParams.get("status") || "pending");
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200));
    return listAllApprovals(status, limit);
  }
  const approvalsMatch = pathname.match(/^\/rooms\/([^/]+)\/approvals(?:\/([^/]+))?(?:\/(decide|cancel))?$/);
  if (approvalsMatch) {
    let roomId2;
    let approvalId = null;
    try {
      roomId2 = decodeURIComponent(approvalsMatch[1]);
      if (approvalsMatch[2]) approvalId = decodeURIComponent(approvalsMatch[2]);
    } catch {
      throw new HttpError(400, "The room or approval id is not valid URL encoding.");
    }
    const action2 = approvalsMatch[3];
    const panelActor = { kind: "user", handle: "you", source: "panel" };
    if (!approvalId && method === "GET") {
      return listApprovals(roomId2, cleanApprovalStatusFilter(url.searchParams.get("status") || "all"));
    }
    if (!approvalId && method === "POST") {
      const input = parseJson(body);
      const result = await createApproval(roomId2, input, panelActor);
      void emit("approvals-changed", { roomId: result.room.id, approvalId: result.approval.id });
      void emit("rooms-changed", { at: Date.now() });
      return { approval: approvalDetail(result.approval) };
    }
    if (approvalId && !action2 && method === "GET") return readApproval(roomId2, approvalId);
    if (approvalId && action2 === "decide" && method === "POST") {
      const input = parseJson(body);
      const remote = input.remote && typeof input.remote === "object" ? input.remote : null;
      const actor = remote ? {
        kind: "remote-admin",
        handle: "remote-admin",
        source: "hub",
        ...typeof remote.ip === "string" && remote.ip ? { ip: remote.ip.slice(0, 80) } : {},
        ...typeof remote.commandId === "string" && remote.commandId ? { commandId: remote.commandId.slice(0, 120) } : {}
      } : panelActor;
      const result = await decideApproval(roomId2, approvalId, input, actor);
      void emit("approvals-changed", { roomId: result.room.id, approvalId: result.approval.id });
      void emit("rooms-changed", { at: Date.now() });
      return {
        approval: approvalDetail(result.approval),
        duplicate: result.duplicate,
        systemWake: result.systemWake
      };
    }
    if (approvalId && action2 === "cancel" && method === "POST") {
      const input = parseJson(body);
      const result = await cancelApproval(roomId2, approvalId, input, panelActor);
      void emit("approvals-changed", { roomId: result.room.id, approvalId: result.approval.id });
      void emit("rooms-changed", { at: Date.now() });
      return { approval: approvalDetail(result.approval), duplicate: result.duplicate };
    }
    throw new HttpError(404, "Not found.");
  }
  const bulkDeleteMatch = pathname.match(/^\/rooms\/([^/]+)\/docs\/bulk-delete$/);
  if (bulkDeleteMatch) {
    if (method !== "POST") throw new HttpError(404, "Not found.");
    let roomId2;
    try {
      roomId2 = decodeURIComponent(bulkDeleteMatch[1]);
    } catch {
      throw new HttpError(400, "The room id is not valid URL encoding.");
    }
    const input = parseJson(body);
    const result = await bulkDeleteDocs(roomId2, input);
    void emit("rooms-changed", { at: Date.now() });
    return result;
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
      return {
        ticket: ticketDetail(result.ticket, []),
        systemWakes: result.systemWake ? [result.systemWake] : []
      };
    }
    if (ticketId && method === "GET") return readTicket(roomId2, ticketId);
    if (ticketId && method === "PATCH") {
      const input = parseJson(body);
      const result = await updateTicket(roomId2, ticketId, input, PANEL_AUTHOR);
      void emit("tickets-changed", { roomId: result.room.id, ticketId: result.ticket.id });
      return { ticket: ticketDetail(result.ticket, result.docs), systemWakes: result.systemWakes };
    }
    throw new HttpError(404, "Not found.");
  }
  const wakeMatch = pathname.match(/^\/rooms\/([^/]+)\/wake$/);
  if (wakeMatch) {
    if (method !== "POST") throw new HttpError(404, "Not found.");
    let roomId2;
    try {
      roomId2 = decodeURIComponent(wakeMatch[1]);
    } catch {
      throw new HttpError(400, "The room id is not valid URL encoding.");
    }
    const input = parseJson(body);
    const sessionId = String(input.sessionId ?? "").trim();
    if (!sessionId || sessionId.length > 200) throw new HttpError(400, "sessionId is required.");
    const result = await wakeNow(roomId2, sessionId);
    void emit("rooms-changed", { at: Date.now() });
    return result;
  }
  const attachmentsMatch = pathname.match(/^\/rooms\/([^/]+)\/attachments(?:\/([^/]+))?$/);
  if (attachmentsMatch) {
    let roomId2;
    let fileId = null;
    try {
      roomId2 = decodeURIComponent(attachmentsMatch[1]);
      if (attachmentsMatch[2]) fileId = decodeURIComponent(attachmentsMatch[2]);
    } catch {
      throw new HttpError(400, "The room or attachment id is not valid URL encoding.");
    }
    const store = await readStore();
    const room = findRoom(store, roomId2);
    if (!room) throw new HttpError(404, "Room not found.");
    if (!fileId && method === "POST") {
      const input = parseJson(body);
      return attachmentRoute(files.create(room.id, input));
    }
    if (fileId && method === "PATCH") {
      const input = parseJson(body);
      return attachmentRoute(files.upload(room.id, fileId, input));
    }
    if (fileId && method === "GET") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      try {
        return await attachmentRoute(files.downloadChunk(room.id, fileId, offset));
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
        await recoverAttachmentOnDemand(room.id);
        return await attachmentRoute(files.downloadChunk(room.id, fileId, offset));
      }
    }
    if (fileId && method === "DELETE") {
      return attachmentRoute(files.remove(room.id, fileId));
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
    if (url.searchParams.get("mention") === "user") {
      selected = selected.filter((message) => mentionsUser(message, room));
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
async function serveAttachmentRaw(res, match) {
  try {
    let roomId;
    let fileId;
    try {
      roomId = decodeURIComponent(match[1]);
      fileId = decodeURIComponent(match[2]);
    } catch {
      throw new HttpError(400, "The room or attachment id is not valid URL encoding.");
    }
    const store = await readStore();
    const room = findRoom(store, roomId);
    if (!room) throw new HttpError(404, "Room not found.", { code: "AR_ATTACHMENT_NOT_FOUND" });
    let file;
    try {
      file = await attachmentRoute(files.rawFile(room.id, fileId));
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      await recoverAttachmentOnDemand(room.id);
      file = await attachmentRoute(files.rawFile(room.id, fileId));
    }
    const data = await fs8.readFile(file.path);
    res.writeHead(200, {
      "Content-Type": file.mime,
      "Content-Length": String(data.length),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=31536000, immutable"
    });
    res.end(data);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) console.warn("Agent Rooms: attachment download failed:", error);
    json(res, status, {
      error: message,
      ...error instanceof HttpError && error.details ? error.details : {}
    });
  }
}
var server = http2.createServer((req, res) => {
  if (!authorized(req.headers.authorization)) {
    json(res, 401, { error: "unauthorized" });
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/health") {
    json(res, 200, { ok: true, version: VERSION, serviceVersion: SERVICE_VERSION });
    return;
  }
  const rawMatch = url.pathname.match(/^\/rooms\/([^/]+)\/attachments\/([^/]+)(?:\/raw)?$/);
  if (rawMatch && req.method === "GET" && (url.pathname.endsWith("/raw") || url.searchParams.get("raw") === "1")) {
    void serveAttachmentRaw(res, rawMatch);
    return;
  }
  readBody(req).then((body) => route(req.method ?? "GET", url, body)).then((answer) => {
    const method = req.method ?? "GET";
    const localAddressing = method === "GET" && url.pathname === "/state" || method === "POST" && url.pathname === "/rooms" || method === "PATCH" && /^\/rooms\/[^/]+$/.test(url.pathname) || method === "POST" && /^\/rooms\/[^/]+\/(join|leave|wake)$/.test(url.pathname);
    const status = method === "POST" && /^\/rooms\/[^/]+\/attachments$/.test(url.pathname) ? 201 : 200;
    const preserveDocExportPath = method === "POST" && url.pathname === "/docs/export" && answer?.ok === true;
    json(res, status, answer, localAddressing, preserveDocExportPath);
  }).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (status >= 500) console.warn("Agent Rooms: request failed:", error);
    json(res, status, {
      error: message,
      ...error instanceof HttpError && error.details ? error.details : {}
    });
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
async function recoverAttachmentIndexes() {
  const store = await readStore();
  for (const room of store.rooms) {
    try {
      await files.recover(room.id, await readMessages(room.id));
    } catch (error) {
      console.warn(`Agent Rooms: could not reconcile attachments for ${room.id}:`, error);
    }
  }
}
async function recoverAttachmentOnDemand(roomId) {
  await files.recover(roomId, await readMessages(roomId));
}
var stopRemote = null;
async function main() {
  void runPluginLoadCheck();
  await ensureDirs();
  await sweepBulkDeleteStaging().catch((error) => {
    console.warn("Agent Rooms: bulk-delete staging cleanup failed at startup:", error);
  });
  await recoverAttachmentIndexes();
  await sweepOrphanedTemps();
  await writeServiceStatus();
  await migrateLegacySessionIdMetadata();
  await loadWakeState();
  await restorePendingWakes();
  await seedExistingCursors();
  await flushWakeState();
  await expireApprovals().catch((error) => {
    console.warn("Agent Rooms: could not sweep expired approvals at startup:", error);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  console.log(`Agent Rooms service on 127.0.0.1:${port} (store: ${DATA_DIR})`);
  void startRemote({
    dataDir: DATA_DIR,
    localUrl: `http://127.0.0.1:${port}`,
    localToken: token,
    version: SERVICE_VERSION,
    logger: serviceLog
  }).then((handle) => {
    stopRemote = handle.stop;
  }).catch((error) => {
    console.warn("Agent Rooms Hub: remote client stopped:", error);
  });
  void scan();
  setInterval(() => {
    void scan();
  }, POLL_MS);
  setInterval(() => {
    void expireApprovals().then((count) => {
      if (!count) return;
      void emit("approvals-changed", { rooms: count, at: Date.now() });
      void emit("rooms-changed", { at: Date.now() });
    }).catch((error) => {
      console.warn("Agent Rooms: approval expiry sweep failed:", error);
    });
  }, APPROVAL_SWEEP_MS);
  setInterval(() => {
    void sweepOrphanedTemps();
  }, ORPHAN_TEMP_SWEEP_MS);
}
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    if (stopRemote) {
      stopRemote();
    } else {
      serviceLog.log("info", "service.stop", {
        version: SERVICE_VERSION,
        role: "local-service",
        reason: "signal"
      });
    }
    void flushWakeState().finally(() => process.exit(0));
  });
}
void main().catch((error) => {
  serviceLog.log("error", "service.start_failed", {
    version: SERVICE_VERSION,
    role: "local-service",
    outcome: "error",
    ...safeErrorFields(error),
    reason: safeFailureReason(error, "start_error")
  });
  console.error("Agent Rooms service failed to start:", error);
  process.exit(1);
});
