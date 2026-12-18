// 0.4.2 H1/H2 (#56/#57) shared system-status contract.
//
// Both the local service and the panel bundle this module. The service builds
// the `system` block of GET /state from two sources:
//   - the extension root package.json (installed version), and
//   - DATA_DIR/runtime/plugin-status.json, the single runtime telemetry file:
//     the plugin writes its fields at setup and (throttled) on tool calls, and
//     the service merges a tiny `service` block ({ runtimeVersion, updatedAt,
//     startedAt }) at startup. Both sides preserve the other's valid fields.
// The panel only renders system.notice (plus the service-unavailable state it
// observes on its own when /state stops answering). It never compares
// /health.version or /state.version: those stay the store schema `1`.
//
// Version rules (zero false positives):
//   runtime == installed            -> ok      (silent)
//   runtime  < installed            -> stale   (warning)
//   runtime  > installed            -> ahead   (silent, diagnostic AR_VERSION_AHEAD)
//   missing / invalid / read failed -> unknown (silent, diagnostic AR_VERSION_UNKNOWN)
//   stale or future plugin telemetry -> unknown (silent)

export type SysVersionStatus = 'ok' | 'stale' | 'ahead' | 'unknown';
export type SysPluginTools = 'ready' | 'unavailable' | 'unknown';
export type SysLoadCheckStatus = 'pending' | 'ok' | 'failed';
export type SysNoticeState = 'plugin-load-failed' | 'tools-unavailable' | 'plugin-stale' | 'service-stale' | 'both-stale';
export type SysNoticeCode = 'AR_PLUGIN_LOAD_FAILED' | 'AR_TOOL_UNAVAILABLE' | 'AR_PLUGIN_STALE' | 'AR_SERVICE_STALE';
export type SysTone = 'warning' | 'error';

export type SysNotice = {
  code: SysNoticeCode;
  tone: SysTone;
  state: SysNoticeState;
  runtimeVersion: string | null;
  installedVersion: string | null;
  pluginRuntimeVersion: string | null;
  serviceRuntimeVersion: string | null;
};

export type SystemStatus = {
  installedVersion: string | null;
  service: { version: string | null; status: SysVersionStatus; diagnostic: string | null };
  plugin: {
    runtimeVersion: string | null;
    status: SysVersionStatus;
    fresh: boolean;
    updatedAt: number | null;
    tools: SysPluginTools;
    diagnostic: string | null;
  };
  loadCheck: { status: SysLoadCheckStatus; code: 'AR_PLUGIN_LOAD_FAILED' | null };
  notice: SysNotice | null;
  diagnostics: string[];
};

export type ParsedServiceStatus = {
  fresh: boolean;
  runtimeVersion: string | null;
  updatedAt: number | null;
  startedAt: number | null;
};

export type ParsedPluginStatus = {
  schemaOk: boolean;
  fresh: boolean;
  runtimeVersion: string | null;
  updatedAt: number | null;
  startedAt: number | null;
  tools: SysPluginTools;
  // Plan A1: the service stamps its running version + timestamps into the same
  // runtime file. It has its own freshness window; never shared with the
  // plugin's top-level updatedAt.
  service: ParsedServiceStatus;
};

// Path under DATA_DIR. Not user data, not in the 11-file install map, never
// synced to the Hub or remote admin.
export const PLUGIN_STATUS_RELATIVE_PATH = 'runtime/plugin-status.json';
export const PLUGIN_STATUS_SCHEMA = 1;
// The plugin always writes at setup and at most once per minute on tool calls.
export const PLUGIN_STATUS_WRITE_MIN_INTERVAL_MS = 60_000;
// A telemetry file older than 24h (or more than 5 min in the future) is stale
// or from a previous process; it is treated as unknown and never warns.
export const PLUGIN_STATUS_TTL_MS = 24 * 60 * 60 * 1_000;
export const PLUGIN_STATUS_FUTURE_SKEW_MS = 5 * 60 * 1_000;

export const AR_VERSION_UNKNOWN = 'AR_VERSION_UNKNOWN';
export const AR_VERSION_AHEAD = 'AR_VERSION_AHEAD';
export const AR_PLUGIN_STALE = 'AR_PLUGIN_STALE';
export const AR_SERVICE_STALE = 'AR_SERVICE_STALE';
export const AR_PLUGIN_LOAD_FAILED = 'AR_PLUGIN_LOAD_FAILED';
export const AR_TOOL_UNAVAILABLE = 'AR_TOOL_UNAVAILABLE';

export const SEMVER_RE = /^\d+\.\d+\.\d+$/;

const NOTICE_STATES: Record<SysNoticeState, { code: SysNoticeCode; tone: SysTone }> = {
  'plugin-load-failed': { code: 'AR_PLUGIN_LOAD_FAILED', tone: 'error' },
  'tools-unavailable': { code: 'AR_TOOL_UNAVAILABLE', tone: 'error' },
  'plugin-stale': { code: AR_PLUGIN_STALE, tone: 'warning' },
  'service-stale': { code: AR_SERVICE_STALE, tone: 'warning' },
  'both-stale': { code: AR_PLUGIN_STALE, tone: 'warning' },
};

export function normalizeSemver(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SEMVER_RE.test(trimmed) ? trimmed : null;
}

export function compareSemver(left: string, right: string): number {
  const a = left.split('.').map((part) => Number(part));
  const b = right.split('.').map((part) => Number(part));
  for (let index = 0; index < 3; index += 1) {
    const x = a[index] ?? 0;
    const y = b[index] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function classifyRuntimeVersion(
  runtimeValue: unknown,
  installedValue: unknown,
  staleCode: string,
): { runtimeVersion: string | null; installedVersion: string | null; status: SysVersionStatus; diagnostic: string | null } {
  const runtimeVersion = normalizeSemver(runtimeValue);
  const installedVersion = normalizeSemver(installedValue);
  if (!runtimeVersion || !installedVersion) {
    return { runtimeVersion, installedVersion, status: 'unknown', diagnostic: AR_VERSION_UNKNOWN };
  }
  const order = compareSemver(runtimeVersion, installedVersion);
  if (order === 0) return { runtimeVersion, installedVersion, status: 'ok', diagnostic: null };
  if (order < 0) return { runtimeVersion, installedVersion, status: 'stale', diagnostic: staleCode };
  return { runtimeVersion, installedVersion, status: 'ahead', diagnostic: AR_VERSION_AHEAD };
}

function isFreshWindow(updatedAt: number, now: number): boolean {
  const age = now - updatedAt;
  return age <= PLUGIN_STATUS_TTL_MS && age >= -PLUGIN_STATUS_FUTURE_SKEW_MS;
}

const EMPTY_SERVICE_STATUS: ParsedServiceStatus = {
  fresh: false,
  runtimeVersion: null,
  updatedAt: null,
  startedAt: null,
};

function parseServiceStatus(record: Record<string, unknown>, now: number): ParsedServiceStatus {
  const raw = record.service;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...EMPTY_SERVICE_STATUS };
  const service = raw as Record<string, unknown>;
  const updatedAtRaw = service.updatedAt;
  if (typeof updatedAtRaw !== 'number' || !Number.isFinite(updatedAtRaw) || updatedAtRaw <= 0) {
    return { ...EMPTY_SERVICE_STATUS };
  }
  const startedAtRaw = service.startedAt;
  const startedAt = typeof startedAtRaw === 'number' && Number.isFinite(startedAtRaw) && startedAtRaw > 0
    ? startedAtRaw
    : null;
  return {
    fresh: isFreshWindow(updatedAtRaw, now),
    runtimeVersion: normalizeSemver(service.runtimeVersion),
    updatedAt: updatedAtRaw,
    startedAt,
  };
}

export function parsePluginStatus(value: unknown, now: number): ParsedPluginStatus {
  const empty: ParsedPluginStatus = {
    schemaOk: false,
    fresh: false,
    runtimeVersion: null,
    updatedAt: null,
    startedAt: null,
    tools: 'unknown',
    service: { ...EMPTY_SERVICE_STATUS },
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return empty;
  const record = value as Record<string, unknown>;
  if (record.schema !== PLUGIN_STATUS_SCHEMA) return empty;
  const service = parseServiceStatus(record, now);
  const updatedAtRaw = record.updatedAt;
  if (typeof updatedAtRaw !== 'number' || !Number.isFinite(updatedAtRaw) || updatedAtRaw <= 0) {
    return { ...empty, schemaOk: true, service };
  }
  const fresh = isFreshWindow(updatedAtRaw, now);
  const startedAtRaw = record.startedAt;
  const startedAt = typeof startedAtRaw === 'number' && Number.isFinite(startedAtRaw) && startedAtRaw > 0
    ? startedAtRaw
    : null;
  const tools: SysPluginTools = record.tools === 'ready' || record.tools === 'unavailable' ? record.tools : 'unknown';
  return {
    schemaOk: true,
    fresh,
    runtimeVersion: normalizeSemver(record.runtimeVersion),
    updatedAt: updatedAtRaw,
    startedAt,
    tools,
    service,
  };
}

// Plan A1, reading side used by the plugin tool path (the plugin carries its
// own JS copy; this is the shared contract for tests). A service block only
// counts when the file schema is 1, its own updatedAt is inside the fresh
// window, and its runtimeVersion is a valid semver. Anything else is unknown
// (null) and must never produce a service-stale warning.
export function readServiceRuntimeVersionFromStatus(pluginStatusRaw: unknown, now: number): string | null {
  const parsed = parsePluginStatus(pluginStatusRaw, now);
  if (!parsed.schemaOk || !parsed.service.fresh) return null;
  return parsed.service.runtimeVersion;
}

export type SystemStatusInput = {
  installedVersionRaw: unknown;
  serviceVersionRaw: unknown;
  // Parsed JSON from runtime/plugin-status.json, or null when the file is
  // missing / unreadable / not JSON.
  pluginStatusRaw: unknown;
  loadCheck: { status: SysLoadCheckStatus };
  now: number;
};

export function buildSystemStatus(input: SystemStatusInput): SystemStatus {
  const installedVersion = normalizeSemver(input.installedVersionRaw);
  const diagnostics: string[] = [];
  const note = (code: string | null): void => {
    if (code && !diagnostics.includes(code)) diagnostics.push(code);
  };

  const serviceClass = classifyRuntimeVersion(input.serviceVersionRaw, installedVersion, AR_SERVICE_STALE);
  note(serviceClass.diagnostic);
  const service: SystemStatus['service'] = {
    version: serviceClass.runtimeVersion,
    status: serviceClass.status,
    diagnostic: serviceClass.diagnostic,
  };

  const parsed = parsePluginStatus(input.pluginStatusRaw, input.now);
  let pluginStatus: SysVersionStatus = 'unknown';
  let pluginRuntime: string | null = null;
  let pluginDiagnostic: string | null = AR_VERSION_UNKNOWN;
  let pluginTools: SysPluginTools = 'unknown';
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
  const plugin: SystemStatus['plugin'] = {
    runtimeVersion: pluginRuntime,
    status: pluginStatus,
    fresh: parsed.fresh,
    updatedAt: parsed.fresh ? parsed.updatedAt : null,
    tools: pluginTools,
    diagnostic: pluginDiagnostic,
  };

  const loadCheck: SystemStatus['loadCheck'] = input.loadCheck.status === 'failed'
    ? { status: 'failed', code: AR_PLUGIN_LOAD_FAILED }
    : input.loadCheck.status === 'ok'
      ? { status: 'ok', code: null }
      : { status: 'pending', code: null };

  // Priority: H1 error (load failure, then tools unavailable) > H2 warning
  // (both stale > plugin stale > service stale). A single notice at most.
  let notice: SysNotice | null = null;
  const base = {
    installedVersion,
    pluginRuntimeVersion: plugin.runtimeVersion,
    serviceRuntimeVersion: service.version,
  };
  if (loadCheck.status === 'failed') {
    notice = {
      code: 'AR_PLUGIN_LOAD_FAILED',
      tone: 'error',
      state: 'plugin-load-failed',
      runtimeVersion: plugin.runtimeVersion,
      ...base,
    };
  } else if (pluginTools === 'unavailable' && plugin.status !== 'unknown') {
    notice = {
      code: 'AR_TOOL_UNAVAILABLE',
      tone: 'error',
      state: 'tools-unavailable',
      runtimeVersion: plugin.runtimeVersion,
      ...base,
    };
  } else if (plugin.status === 'stale' && service.status === 'stale') {
    notice = {
      code: AR_PLUGIN_STALE,
      tone: 'warning',
      state: 'both-stale',
      runtimeVersion: plugin.runtimeVersion,
      ...base,
    };
  } else if (plugin.status === 'stale') {
    notice = {
      code: AR_PLUGIN_STALE,
      tone: 'warning',
      state: 'plugin-stale',
      runtimeVersion: plugin.runtimeVersion,
      ...base,
    };
  } else if (service.status === 'stale') {
    notice = {
      code: AR_SERVICE_STALE,
      tone: 'warning',
      state: 'service-stale',
      runtimeVersion: service.version,
      ...base,
    };
  }

  return { installedVersion, service, plugin, loadCheck, notice, diagnostics };
}

// The panel never trusts /state blindly: a missing or malformed notice is
// treated as unknown (no warning) so a partial payload cannot raise a
// false alarm.
export function sanitizeSystemNotice(value: unknown): SysNotice | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const state = typeof record.state === 'string' ? record.state as SysNoticeState : null;
  if (!state || !Object.hasOwn(NOTICE_STATES, state)) return null;
  const expected = NOTICE_STATES[state];
  if (record.code !== expected.code || record.tone !== expected.tone) return null;
  const installedVersion = normalizeSemver(record.installedVersion);
  const runtimeVersion = normalizeSemver(record.runtimeVersion);
  const pluginRuntimeVersion = normalizeSemver(record.pluginRuntimeVersion);
  const serviceRuntimeVersion = normalizeSemver(record.serviceRuntimeVersion);
  const ok = (): SysNotice => ({
    code: expected.code,
    tone: expected.tone,
    state,
    runtimeVersion,
    installedVersion,
    pluginRuntimeVersion,
    serviceRuntimeVersion,
  });

  if (state === 'plugin-load-failed' || state === 'tools-unavailable') return ok();
  if (!installedVersion || !runtimeVersion) return null;
  if (state === 'plugin-stale') {
    if (!pluginRuntimeVersion || pluginRuntimeVersion !== runtimeVersion) return null;
    // The popover compares plugin and service runtime versions.
    if (!serviceRuntimeVersion) return null;
    return ok();
  }
  if (state === 'both-stale') {
    if (!pluginRuntimeVersion || pluginRuntimeVersion !== runtimeVersion) return null;
    if (!serviceRuntimeVersion) return null;
    return ok();
  }
  // service-stale
  if (serviceRuntimeVersion !== runtimeVersion) return null;
  return ok();
}

export type SystemSnapshot = { notice: SysNotice | null; loadCheck: SysLoadCheckStatus };

// Panel-side read of GET /state `system`. Anything missing or malformed is
// unknown: no notice, and the load-check is assumed settled (no short poll on
// an older service that has no `system` block).
export function readSystemSnapshot(system: unknown): SystemSnapshot {
  if (!system || typeof system !== 'object' || Array.isArray(system)) {
    return { notice: null, loadCheck: 'ok' };
  }
  const record = system as Record<string, unknown>;
  const loadRaw = record.loadCheck;
  let loadCheck: SysLoadCheckStatus = 'ok';
  if (loadRaw && typeof loadRaw === 'object' && !Array.isArray(loadRaw)) {
    const status = (loadRaw as Record<string, unknown>).status;
    if (status === 'pending' || status === 'ok' || status === 'failed') loadCheck = status;
  }
  return { notice: sanitizeSystemNotice(record.notice), loadCheck };
}
