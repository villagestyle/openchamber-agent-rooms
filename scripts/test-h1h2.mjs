#!/usr/bin/env node
// 0.4.2 H1/H2 (#56/#57) test suite.
//   node scripts/test-h1h2.mjs
//
// Sections:
//   1. shared/system-status.ts contract (pure functions, full H2 matrix)
//   2. plugin/index.js H1/H2 tool results, plugin-status telemetry and guards
//      (each scenario runs in a throwaway extension copy + temp store)
//   3. service/main.js /health, /state.system, plugin load self-check
//      (throwaway stores and extension copies; no live data is touched)
//   4. built panel UI in headless Chrome behind a local guest-host harness
//      (real service + real panel/main.js; screenshots are stage 2, this only
//      asserts DOM, text, roles, focus and geometry)
//
// Everything runs against temp directories under the OS temp folder and is
// removed on success. No external dependencies.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(ROOT, 'scripts', 'fixtures', 'h1h2-ui');
const TMP_ROOT = path.join(os.tmpdir(), 'opencode', `ar-h1h2-test-${process.pid}`);
const shared = await import(pathToFileURL(path.join(ROOT, 'shared', 'system-status.ts')).href);
// 0.5.2: the current build version comes from the repo package.json so a
// future bump only has to touch package.json, plugin/package.json and the
// built bundles. Relative-version fixtures (0.4.0 / 0.4.1 / 0.4.2) stay
// literal and are pinned explicitly where they mean stale/ahead.
const REPO_VERSION = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8')).version;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const checks = [];
let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures += 1;
    checks.push({ name, ok: false });
    console.log(`FAIL  ${name}`);
    console.log(String(error?.stack ?? error).replace(/^/gm, '      '));
  }
}

async function waitFor(fn, timeoutMs, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}${last ? `; last=${String(last)}` : ''}`);
}

const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});

async function freePort() {
  const server = net.createServer();
  const port = await listen(server, 0);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    sleep(2_500).then(() => false),
  ]);
  if (!exited) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  }
  await sleep(100);
}

// ---------------------------------------------------------------------------
// Shared contract fixtures (spec §4.2 / §3.1 verbatim strings)

const T0 = 1_800_000_000_000;

const TEXT = {
  tool: {
    AR_TOOL_UNAVAILABLE: 'Agent Rooms [AR_TOOL_UNAVAILABLE]: 房间工具当前不可用，本次操作未执行，房间数据未更改。\n恢复：重启 OpenCode（或重新加载 Agent Rooms 扩展）后重试；若仍失败，请把诊断码 AR_TOOL_UNAVAILABLE 告知用户。',
    AR_SERVICE_UNAVAILABLE: 'Agent Rooms [AR_SERVICE_UNAVAILABLE]: 房间服务未响应，本次操作未执行，房间数据未更改。\n恢复：重启 OpenCode 后重试；若仍失败，请把诊断码 AR_SERVICE_UNAVAILABLE 告知用户。',
    AR_PLUGIN_LOAD_FAILED: 'Agent Rooms [AR_PLUGIN_LOAD_FAILED]: 房间插件加载失败，本次操作未执行，房间数据未更改。\n恢复：重新安装当前版本 Agent Rooms 扩展，然后重启 OpenCode；若仍失败，请把诊断码 AR_PLUGIN_LOAD_FAILED 告知用户。',
  },
  h2PluginStale: (run, inst) => `Agent Rooms [AR_PLUGIN_STALE]: 插件已更新，需重启 OpenCode 生效（运行 v${run} · 已安装 v${inst}）。本次操作已按运行版本完成。`,
  h2BothStale: (run, inst) => `Agent Rooms [AR_PLUGIN_STALE]: 插件已更新，需重启 OpenCode 生效（运行 v${run} · 已安装 v${inst}；房间服务同样待重启）。本次操作已按运行版本完成。`,
  h2ServiceStale: (run, inst) => `Agent Rooms [AR_SERVICE_STALE]: 房间服务已更新，需重启 OpenCode 生效（运行 v${run} · 已安装 v${inst}）。本次操作已按运行版本完成。`,
};

// ===========================================================================
// 1. shared/system-status.ts
// ===========================================================================

const freshPluginStatus = (over = {}) => ({
  schema: 1,
  runtimeVersion: '0.4.1',
  updatedAt: T0,
  startedAt: T0,
  tools: 'ready',
  ...over,
});

const buildStatus = (over = {}) => shared.buildSystemStatus({
  installedVersionRaw: '0.4.1',
  serviceVersionRaw: '0.4.1',
  pluginStatusRaw: freshPluginStatus(),
  loadCheck: { status: 'ok' },
  now: T0 + 1_000,
  ...over,
});

const sorted = (list) => [...list].sort();

async function runShared() {
  await check('shared: constants pin the runtime contract', () => {
    assert.equal(shared.PLUGIN_STATUS_RELATIVE_PATH, 'runtime/plugin-status.json');
    assert.equal(shared.PLUGIN_STATUS_SCHEMA, 1);
    assert.equal(shared.PLUGIN_STATUS_WRITE_MIN_INTERVAL_MS, 60_000);
    assert.equal(shared.PLUGIN_STATUS_TTL_MS, 24 * 60 * 60 * 1_000);
    assert.equal(shared.PLUGIN_STATUS_FUTURE_SKEW_MS, 5 * 60 * 1_000);
    assert.equal(shared.AR_VERSION_UNKNOWN, 'AR_VERSION_UNKNOWN');
    assert.equal(shared.AR_VERSION_AHEAD, 'AR_VERSION_AHEAD');
    assert.equal(shared.AR_PLUGIN_STALE, 'AR_PLUGIN_STALE');
    assert.equal(shared.AR_SERVICE_STALE, 'AR_SERVICE_STALE');
    assert.equal(shared.AR_PLUGIN_LOAD_FAILED, 'AR_PLUGIN_LOAD_FAILED');
    assert.equal(shared.AR_TOOL_UNAVAILABLE, 'AR_TOOL_UNAVAILABLE');
    assert.equal(shared.SEMVER_RE.test('0.4.1'), true);
    assert.equal(shared.SEMVER_RE.test('v0.4.1'), false);
    assert.equal(shared.SEMVER_RE.test('0.4'), false);
    assert.equal(shared.SEMVER_RE.test('0.4.1-beta'), false);
  });

  await check('shared: semver normalization and numeric comparison', () => {
    assert.equal(shared.normalizeSemver('0.4.1'), '0.4.1');
    assert.equal(shared.normalizeSemver('  0.4.1  '), '0.4.1');
    for (const bad of ['v0.4.1', '0.4', '0.4.1-beta', '0.4.x', '', null, undefined, 42, {}]) {
      assert.equal(shared.normalizeSemver(bad), null, `expected invalid: ${JSON.stringify(bad)}`);
    }
    assert.equal(shared.compareSemver('0.4.1', '0.4.1'), 0);
    assert.equal(shared.compareSemver('0.4.1', '0.4.2'), -1);
    assert.equal(shared.compareSemver('0.4.2', '0.4.1'), 1);
    assert.equal(shared.compareSemver('0.4.9', '0.4.10'), -1);
    assert.equal(shared.compareSemver('1.0.0', '0.9.9'), 1);
    assert.equal(shared.compareSemver('0.4.0', '0.4.00'), 0);
  });

  await check('shared: classifyRuntimeVersion covers ok / stale / ahead / unknown', () => {
    assert.deepEqual(shared.classifyRuntimeVersion('0.4.1', '0.4.1', 'AR_PLUGIN_STALE'), {
      runtimeVersion: '0.4.1', installedVersion: '0.4.1', status: 'ok', diagnostic: null,
    });
    assert.deepEqual(shared.classifyRuntimeVersion('0.4.0', '0.4.1', 'AR_PLUGIN_STALE'), {
      runtimeVersion: '0.4.0', installedVersion: '0.4.1', status: 'stale', diagnostic: 'AR_PLUGIN_STALE',
    });
    assert.deepEqual(shared.classifyRuntimeVersion('0.4.2', '0.4.1', 'AR_PLUGIN_STALE'), {
      runtimeVersion: '0.4.2', installedVersion: '0.4.1', status: 'ahead', diagnostic: 'AR_VERSION_AHEAD',
    });
    for (const [runtime, installed] of [[undefined, '0.4.1'], ['0.4.1', undefined], ['0.4', '0.4.1'], ['0.4.1', 'v0.4.1'], [null, null]]) {
      const result = shared.classifyRuntimeVersion(runtime, installed, 'AR_PLUGIN_STALE');
      assert.equal(result.status, 'unknown');
      assert.equal(result.diagnostic, 'AR_VERSION_UNKNOWN');
    }
  });

  await check('shared: parsePluginStatus freshness window (24h TTL, 5min future skew) and schema', () => {
    const now = T0;
    const at = (updatedAt, extra = {}) => shared.parsePluginStatus(freshPluginStatus({ updatedAt, ...extra }), now);

    // Schema / shape.
    assert.equal(at(T0).fresh, true);
    assert.equal(at(T0).schemaOk, true);
    assert.equal(shared.parsePluginStatus({ ...freshPluginStatus(), schema: 2 }, now).fresh, false);
    assert.equal(shared.parsePluginStatus({ ...freshPluginStatus(), schema: '1' }, now).fresh, false);
    assert.equal(shared.parsePluginStatus(null, now).fresh, false);
    assert.equal(shared.parsePluginStatus([], now).fresh, false);
    assert.equal(shared.parsePluginStatus({ schema: 1, runtimeVersion: '0.4.1', updatedAt: 'now' }, now).fresh, false);
    assert.equal(shared.parsePluginStatus({ schema: 1, runtimeVersion: '0.4.1', updatedAt: 0 }, now).fresh, false);
    assert.equal(shared.parsePluginStatus({ schema: 1, runtimeVersion: '0.4.1', updatedAt: -5 }, now).fresh, false);
    assert.equal(shared.parsePluginStatus({ schema: 1, runtimeVersion: '0.4.1', updatedAt: Number.NaN }, now).fresh, false);

    // TTL boundary: exactly 24h old is still fresh; 1ms past is not.
    assert.equal(at(now - shared.PLUGIN_STATUS_TTL_MS).fresh, true);
    assert.equal(at(now - shared.PLUGIN_STATUS_TTL_MS - 1).fresh, false);
    // Future skew: up to 5min ahead is fresh; 1ms more is not.
    assert.equal(at(now + shared.PLUGIN_STATUS_FUTURE_SKEW_MS).fresh, true);
    assert.equal(at(now + shared.PLUGIN_STATUS_FUTURE_SKEW_MS + 1).fresh, false);
    assert.equal(at(now + 60 * 60 * 1_000).fresh, false);

    // tools and runtimeVersion sanitising.
    assert.equal(at(T0, { tools: 'unavailable' }).tools, 'unavailable');
    assert.equal(at(T0, { tools: 'whatever' }).tools, 'unknown');
    assert.equal(at(T0, { tools: undefined }).tools, 'unknown');
    assert.equal(at(T0, { runtimeVersion: 'v0.4.1' }).runtimeVersion, null);
    assert.equal(shared.parsePluginStatus(freshPluginStatus({ startedAt: 'x' }), now).startedAt, null);
  });

  await check('shared: A1 service block parsing — own freshness window, schema gated, unknown on anything invalid', () => {
    const now = T0;
    const withService = (service, over = {}) => shared.parsePluginStatus({ ...freshPluginStatus(over), service }, now);
    const valid = { runtimeVersion: '0.4.0', updatedAt: T0 - 1_000, startedAt: T0 - 2_000 };

    // A service-only file (no plugin fields yet) still parses the service block.
    const serviceOnly = shared.parsePluginStatus({ schema: 1, service: valid }, now);
    assert.equal(serviceOnly.schemaOk, true);
    assert.equal(serviceOnly.fresh, false);
    assert.deepEqual(serviceOnly.service, { fresh: true, runtimeVersion: '0.4.0', updatedAt: T0 - 1_000, startedAt: T0 - 2_000 });
    assert.equal(shared.readServiceRuntimeVersionFromStatus({ schema: 1, service: valid }, now), '0.4.0');

    // Mixed file: plugin and service freshness are independent.
    assert.equal(withService(valid).fresh, true);
    assert.deepEqual(withService(valid).service, serviceOnly.service);
    const pluginExpired = shared.parsePluginStatus({
      ...freshPluginStatus({ updatedAt: T0 - shared.PLUGIN_STATUS_TTL_MS - 10 }),
      service: valid,
    }, now);
    assert.equal(pluginExpired.fresh, false);
    assert.equal(pluginExpired.service.fresh, true);

    // Bad schema hides the service block too.
    assert.equal(shared.parsePluginStatus({ schema: 2, service: valid }, now).service.fresh, false);
    assert.equal(shared.parsePluginStatus({ schema: '1', service: valid }, now).service.fresh, false);

    // Missing / malformed shape or timestamp.
    for (const bad of [
      undefined, null, 'v0.4.0', [], {}, { runtimeVersion: '0.4.0' },
      { runtimeVersion: '0.4.0', updatedAt: 0 }, { runtimeVersion: '0.4.0', updatedAt: -1 },
      { runtimeVersion: '0.4.0', updatedAt: 'now' }, { runtimeVersion: '0.4.0', updatedAt: Number.NaN },
    ]) {
      const parsed = withService(bad);
      assert.equal(parsed.service.fresh, false, `expected service not fresh for ${JSON.stringify(bad)}`);
      assert.equal(parsed.service.runtimeVersion, null);
      assert.equal(shared.readServiceRuntimeVersionFromStatus({ schema: 1, service: bad }, now), null);
    }

    // Timestamp-fresh but invalid/missing runtimeVersion -> fresh: true, version null, unknown.
    for (const badVersion of ['0.4', 'v0.4.0', 401, null, undefined]) {
      const parsed = withService({ runtimeVersion: badVersion, updatedAt: T0 });
      assert.equal(parsed.service.fresh, true, `freshness is timestamp-based (${JSON.stringify(badVersion)})`);
      assert.equal(parsed.service.runtimeVersion, null);
      assert.equal(shared.readServiceRuntimeVersionFromStatus({ schema: 1, service: { runtimeVersion: badVersion, updatedAt: T0 } }, now), null);
    }
    assert.equal(withService({ runtimeVersion: '0.4.0', updatedAt: T0 }).service.startedAt, null);

    // Freshness window measured on service.updatedAt: exactly 24h / +5min are
    // fresh, 1ms beyond is unknown.
    const at = (updatedAt) => shared.readServiceRuntimeVersionFromStatus({ schema: 1, service: { ...valid, updatedAt } }, now);
    assert.equal(at(now - shared.PLUGIN_STATUS_TTL_MS), '0.4.0');
    assert.equal(at(now - shared.PLUGIN_STATUS_TTL_MS - 1), null);
    assert.equal(at(now + shared.PLUGIN_STATUS_FUTURE_SKEW_MS), '0.4.0');
    assert.equal(at(now + shared.PLUGIN_STATUS_FUTURE_SKEW_MS + 1), null);
  });

  await check('shared: H2 matrix — plugin stale / service stale / both stale', () => {
    const ok = buildStatus();
    assert.equal(ok.notice, null);
    assert.deepEqual(ok.diagnostics, []);
    assert.equal(ok.installedVersion, '0.4.1');
    assert.deepEqual(ok.service, { version: '0.4.1', status: 'ok', diagnostic: null });
    assert.deepEqual(ok.plugin, {
      runtimeVersion: '0.4.1', status: 'ok', fresh: true, updatedAt: T0, tools: 'ready', diagnostic: null,
    });
    assert.deepEqual(ok.loadCheck, { status: 'ok', code: null });

    const pluginStale = buildStatus({ pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.0' }) });
    assert.deepEqual(pluginStale.notice, {
      code: 'AR_PLUGIN_STALE',
      tone: 'warning',
      state: 'plugin-stale',
      runtimeVersion: '0.4.0',
      installedVersion: '0.4.1',
      pluginRuntimeVersion: '0.4.0',
      serviceRuntimeVersion: '0.4.1',
    });
    assert.deepEqual(pluginStale.diagnostics, ['AR_PLUGIN_STALE']);
    assert.equal(pluginStale.plugin.status, 'stale');
    assert.equal(pluginStale.plugin.diagnostic, 'AR_PLUGIN_STALE');

    const serviceStale = buildStatus({ serviceVersionRaw: '0.4.0' });
    assert.deepEqual(serviceStale.notice, {
      code: 'AR_SERVICE_STALE',
      tone: 'warning',
      state: 'service-stale',
      runtimeVersion: '0.4.0',
      installedVersion: '0.4.1',
      pluginRuntimeVersion: '0.4.1',
      serviceRuntimeVersion: '0.4.0',
    });
    assert.deepEqual(serviceStale.diagnostics, ['AR_SERVICE_STALE']);
    assert.equal(serviceStale.service.status, 'stale');

    const bothStale = buildStatus({ serviceVersionRaw: '0.4.0', pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.0' }) });
    assert.deepEqual(bothStale.notice, {
      code: 'AR_PLUGIN_STALE',
      tone: 'warning',
      state: 'both-stale',
      runtimeVersion: '0.4.0',
      installedVersion: '0.4.1',
      pluginRuntimeVersion: '0.4.0',
      serviceRuntimeVersion: '0.4.0',
    });
    assert.deepEqual(sorted(bothStale.diagnostics), ['AR_PLUGIN_STALE', 'AR_SERVICE_STALE']);
  });

  await check('shared: H2 unknown / ahead / invalid — zero notices', () => {
    const missing = buildStatus({ pluginStatusRaw: null });
    assert.equal(missing.notice, null);
    assert.equal(missing.plugin.status, 'unknown');
    assert.equal(missing.plugin.runtimeVersion, null);
    assert.equal(missing.plugin.fresh, false);
    assert.equal(missing.plugin.tools, 'unknown');
    assert.deepEqual(missing.diagnostics, ['AR_VERSION_UNKNOWN']);

    const invalidRuntime = buildStatus({ pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4' }) });
    assert.equal(invalidRuntime.notice, null);
    assert.equal(invalidRuntime.plugin.status, 'unknown');
    assert.deepEqual(invalidRuntime.diagnostics, ['AR_VERSION_UNKNOWN']);

    const pluginAhead = buildStatus({ pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.2' }) });
    assert.equal(pluginAhead.notice, null);
    assert.equal(pluginAhead.plugin.status, 'ahead');
    assert.deepEqual(pluginAhead.diagnostics, ['AR_VERSION_AHEAD']);

    const serviceAhead = buildStatus({ serviceVersionRaw: '0.4.2', pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.2' }) });
    assert.equal(serviceAhead.notice, null);
    assert.equal(serviceAhead.service.status, 'ahead');
    assert.equal(serviceAhead.plugin.status, 'ahead');
    assert.deepEqual(serviceAhead.diagnostics, ['AR_VERSION_AHEAD']);

    const installedMissing = buildStatus({ installedVersionRaw: null });
    assert.equal(installedMissing.installedVersion, null);
    assert.equal(installedMissing.notice, null);
    assert.equal(installedMissing.plugin.status, 'unknown');
    assert.equal(installedMissing.service.status, 'unknown');
    assert.deepEqual(sorted(installedMissing.diagnostics), ['AR_VERSION_UNKNOWN']);

    const installedInvalid = buildStatus({ installedVersionRaw: 'v0.4.1' });
    assert.equal(installedInvalid.installedVersion, null);
    assert.equal(installedInvalid.notice, null);

    // Stale or future telemetry is unknown and never warns, even when it
    // would otherwise look stale.
    const expired = buildStatus({
      pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.0', updatedAt: T0 + 1_000 - shared.PLUGIN_STATUS_TTL_MS - 1 }),
    });
    assert.equal(expired.notice, null);
    assert.equal(expired.plugin.status, 'unknown');
    assert.equal(expired.plugin.fresh, false);
    assert.equal(expired.plugin.runtimeVersion, null);
    assert.equal(expired.plugin.updatedAt, null);
    const future = buildStatus({
      pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.0', updatedAt: T0 + 1_000 + shared.PLUGIN_STATUS_FUTURE_SKEW_MS + 1 }),
    });
    assert.equal(future.notice, null);
    assert.equal(future.plugin.status, 'unknown');
    assert.equal(future.plugin.fresh, false);

    const badSchema = buildStatus({ pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.0', schema: 2 }) });
    assert.equal(badSchema.notice, null);
    assert.equal(badSchema.plugin.fresh, false);

    // Service stale + plugin ahead: only the service warning shows.
    const mixed = buildStatus({ serviceVersionRaw: '0.4.0', pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.2' }) });
    assert.equal(mixed.notice.state, 'service-stale');
    assert.equal(mixed.notice.code, 'AR_SERVICE_STALE');
    assert.deepEqual(sorted(mixed.diagnostics), ['AR_SERVICE_STALE', 'AR_VERSION_AHEAD']);
  });

  await check('shared: H1 priority — load failure > tools unavailable > H2 warning', () => {
    const tools = buildStatus({ pluginStatusRaw: freshPluginStatus({ tools: 'unavailable' }) });
    assert.deepEqual(tools.notice, {
      code: 'AR_TOOL_UNAVAILABLE',
      tone: 'error',
      state: 'tools-unavailable',
      runtimeVersion: '0.4.1',
      installedVersion: '0.4.1',
      pluginRuntimeVersion: '0.4.1',
      serviceRuntimeVersion: '0.4.1',
    });
    assert.equal(tools.plugin.tools, 'unavailable');

    const toolsOverH2 = buildStatus({ serviceVersionRaw: '0.4.0', pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.0', tools: 'unavailable' }) });
    assert.equal(toolsOverH2.notice.code, 'AR_TOOL_UNAVAILABLE');
    assert.equal(toolsOverH2.notice.state, 'tools-unavailable');

    // An unknown / unfresh plugin is not evidence that tools are unavailable.
    const toolsUnknown = buildStatus({ pluginStatusRaw: freshPluginStatus({ tools: 'unavailable', updatedAt: T0 - shared.PLUGIN_STATUS_TTL_MS - 10_000 }) });
    assert.equal(toolsUnknown.notice, null);
    assert.equal(toolsUnknown.plugin.tools, 'unknown');

    const loadFailed = buildStatus({ loadCheck: { status: 'failed' }, serviceVersionRaw: '0.4.0', pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.0', tools: 'unavailable' }) });
    assert.deepEqual(loadFailed.loadCheck, { status: 'failed', code: 'AR_PLUGIN_LOAD_FAILED' });
    assert.deepEqual(loadFailed.notice, {
      code: 'AR_PLUGIN_LOAD_FAILED',
      tone: 'error',
      state: 'plugin-load-failed',
      runtimeVersion: '0.4.0',
      installedVersion: '0.4.1',
      pluginRuntimeVersion: '0.4.0',
      serviceRuntimeVersion: '0.4.0',
    });

    const pending = buildStatus({ loadCheck: { status: 'pending' }, pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.0' }) });
    assert.deepEqual(pending.loadCheck, { status: 'pending', code: null });
    assert.equal(pending.notice.state, 'plugin-stale');
  });

  await check('shared: sanitizeSystemNotice rejects mismatched or truncated notices', () => {
    const pluginStale = buildStatus({ pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.0' }) }).notice;
    assert.deepEqual(shared.sanitizeSystemNotice(pluginStale), pluginStale);
    // Extra unknown fields are dropped, not passed through.
    assert.deepEqual(shared.sanitizeSystemNotice({ ...pluginStale, text: '<script>', path: 'C:\\secret' }), pluginStale);

    for (const bad of [
      null,
      undefined,
      'AR_PLUGIN_STALE',
      [],
      {},
      { ...pluginStale, tone: 'error' },
      { ...pluginStale, code: 'AR_SERVICE_STALE' },
      { ...pluginStale, state: 'nope' },
      { ...pluginStale, installedVersion: null },
      { ...pluginStale, runtimeVersion: 'v0.4.0' },
      { ...pluginStale, pluginRuntimeVersion: '0.3.9' },
      { ...pluginStale, serviceRuntimeVersion: null },
    ]) {
      assert.equal(shared.sanitizeSystemNotice(bad), null, `expected null for ${JSON.stringify(bad)}`);
    }
    const both = buildStatus({ serviceVersionRaw: '0.4.0', pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.0' }) }).notice;
    assert.deepEqual(shared.sanitizeSystemNotice(both), both);
    assert.equal(shared.sanitizeSystemNotice({ ...both, serviceRuntimeVersion: null }), null);

    const serviceStale = buildStatus({ serviceVersionRaw: '0.4.0' }).notice;
    assert.deepEqual(shared.sanitizeSystemNotice(serviceStale), serviceStale);
    assert.equal(shared.sanitizeSystemNotice({ ...serviceStale, serviceRuntimeVersion: '0.4.1' }), null);

    for (const state of ['tools-unavailable', 'plugin-load-failed']) {
      const minimal = {
        state,
        code: state === 'tools-unavailable' ? 'AR_TOOL_UNAVAILABLE' : 'AR_PLUGIN_LOAD_FAILED',
        tone: 'error',
      };
      assert.equal(shared.sanitizeSystemNotice(minimal)?.state, state);
      assert.equal(shared.sanitizeSystemNotice({ ...minimal, tone: 'warning' }), null);
    }
  });

  await check('shared: readSystemSnapshot treats missing/malformed as unknown and settled', () => {
    assert.deepEqual(shared.readSystemSnapshot(undefined), { notice: null, loadCheck: 'ok' });
    assert.deepEqual(shared.readSystemSnapshot(null), { notice: null, loadCheck: 'ok' });
    assert.deepEqual(shared.readSystemSnapshot('x'), { notice: null, loadCheck: 'ok' });
    assert.deepEqual(shared.readSystemSnapshot([]), { notice: null, loadCheck: 'ok' });
    assert.deepEqual(shared.readSystemSnapshot({}), { notice: null, loadCheck: 'ok' });
    assert.deepEqual(shared.readSystemSnapshot({ notice: null }), { notice: null, loadCheck: 'ok' });
    assert.deepEqual(shared.readSystemSnapshot({ loadCheck: { status: 'pending' } }), { notice: null, loadCheck: 'pending' });
    assert.deepEqual(shared.readSystemSnapshot({ loadCheck: { status: 'failed' } }), { notice: null, loadCheck: 'failed' });
    assert.deepEqual(shared.readSystemSnapshot({ loadCheck: { status: 'ok' } }), { notice: null, loadCheck: 'ok' });
    assert.deepEqual(shared.readSystemSnapshot({ loadCheck: { status: 'weird' } }), { notice: null, loadCheck: 'ok' });
    assert.deepEqual(shared.readSystemSnapshot({ loadCheck: 'pending' }), { notice: null, loadCheck: 'ok' });

    const full = buildStatus({ pluginStatusRaw: freshPluginStatus({ runtimeVersion: '0.4.0' }) });
    assert.deepEqual(shared.readSystemSnapshot(full), { notice: full.notice, loadCheck: 'ok' });
    assert.deepEqual(shared.readSystemSnapshot({ loadCheck: { status: 'pending' }, notice: { state: 'plugin-stale', code: 'AR_PLUGIN_STALE', tone: 'warning' } }), {
      notice: null,
      loadCheck: 'pending',
    });
  });
}

// ===========================================================================
// 2. plugin/index.js
// ===========================================================================

const RUNNER_SOURCE = `
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const cfg = JSON.parse(process.env.H1H2_PLUGIN_CFG);
const dataDir = process.env.OPENCHAMBER_AGENT_ROOMS_DIR;
const statusFile = path.join(dataDir, 'runtime', 'plugin-status.json');
const out = { setupError: null, toolNames: [], calls: [] };

if (cfg.fakeClock) {
  let fake = Date.now();
  Date.now = () => fake;
  globalThis.__h1h2Advance = (ms) => { fake += ms; };
}

async function writeStatus(value) {
  await fs.mkdir(path.join(dataDir, 'runtime'), { recursive: true });
  await fs.writeFile(statusFile, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
}

if (cfg.statusBefore === 'corrupt') {
  await writeStatus('{ this is not json');
} else if (cfg.statusBefore === 'missing') {
  // No plugin-status file at all.
} else if (cfg.statusBefore !== undefined) {
  await writeStatus(cfg.statusBefore);
}

const reloadSuffix = cfg.reloadQuery ? '?' + cfg.reloadQuery : '';
const mod = await import(pathToFileURL(cfg.pluginPath).href + reloadSuffix);
const plugin = mod.default;

const registered = [];
const pendingTransforms = [];
function makeRegistry() {
  return {
    add: (tool) => {
      if (cfg.failAddTool && tool.name === cfg.failAddTool) throw new Error('add failed for ' + tool.name);
      registered.push(tool);
    },
  };
}
function runPendingTransforms() {
  // Models the host's State.get: editors (transform callbacks) run here.
  while (pendingTransforms.length > 0) pendingTransforms.shift()(makeRegistry());
}
const toolCtx = {
  transform: async (fn) => {
    if (cfg.transformThrows) throw new Error('registry unavailable');
    // 0.4.2 host: transform only records the callback; it runs on the next
    // State.get (tool.list / reload), long after transform's promise settles.
    if (cfg.deferredTransform) {
      pendingTransforms.push(fn);
      return { dispose: () => {} };
    }
    return fn(makeRegistry());
  },
};
if (!cfg.noList) {
  toolCtx.list = async () => {
    if (cfg.listThrows) throw new Error('tool list unavailable');
    runPendingTransforms();
    return registered.map((tool) => ({ name: tool.name }));
  };
}
const ctx = { tool: toolCtx };
try {
  await plugin.setup(ctx);
} catch (error) {
  out.setupError = String(error && error.message ? error.message : error);
}
const findTool = (name) => registered.find((tool) => tool.name === name);
out.transformMode = cfg.deferredTransform ? 'deferred' : 'sync';

async function snapshotData() {
  const list = [];
  async function walk(dir, rel) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      const r = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) { list.push(r + '/'); await walk(p, r); }
      else list.push(r);
    }
  }
  await walk(dataDir, '');
  return list.sort();
}

for (const op of cfg.ops || []) {
  if (op.op === 'call') {
    const tool = findTool(op.name);
    if (!tool) { out.calls.push({ op: 'call', name: op.name, missing: true }); continue; }
    const result = await tool.execute(op.input ?? {}, op.sessionID ? { sessionID: op.sessionID } : {});
    out.calls.push({
      op: 'call',
      name: op.name,
      content: result && result.content,
      keys: result && typeof result === 'object' ? Object.keys(result) : [],
    });
  } else if (op.op === 'parallel') {
    const contents = await Promise.all(op.calls.map(async (c) => {
      const tool = findTool(c.name);
      const result = await tool.execute(c.input ?? {}, c.sessionID ? { sessionID: c.sessionID } : {});
      return result && result.content;
    }));
    out.calls.push({ op: 'parallel', contents });
  } else if (op.op === 'remove') {
    await fs.rm(path.join(cfg.extDir, op.file), { force: true });
    out.calls.push({ op: 'remove', file: op.file });
  } else if (op.op === 'readStatus') {
    let raw = null;
    try { raw = await fs.readFile(path.join(dataDir, 'runtime', 'plugin-status.json'), 'utf8'); } catch { raw = null; }
    let files = [];
    try { files = (await fs.readdir(path.join(dataDir, 'runtime'))).sort(); } catch { files = []; }
    out.calls.push({ op: 'readStatus', raw, files });
  } else if (op.op === 'snapshotData') {
    out.calls.push({ op: 'snapshotData', files: await snapshotData() });
  } else if (op.op === 'writeStatus') {
    await writeStatus(op.value);
    out.calls.push({ op: 'writeStatus' });
  } else if (op.op === 'runTransforms') {
    const before = registered.length;
    runPendingTransforms();
    // The callback publishes telemetry asynchronously; give it a beat, like
    // the host's next poll would.
    await new Promise((resolve) => setTimeout(resolve, 100));
    out.calls.push({ op: 'runTransforms', added: registered.length - before });
  } else if (op.op === 'advanceClock') {
    globalThis.__h1h2Advance(op.ms);
  }
}

out.toolNames = registered.map((tool) => tool.name);
console.log('H1H2_RESULT ' + JSON.stringify(out));
`;

let runnerPath = '';

// 0.5.2 bump: the repo build is now 0.5.2 (read as REPO_VERSION from
// package.json). Stale/ahead fixtures keep their relative meaning by pinning
// the copied plugin (or copied service) runtime version: e.g. installed 0.5.2
// with the copied plugin pinned to 0.4.2 is the "running 0.4.2 · installed
// 0.5.2" stale pair.
function pinPluginVersion(version) {
  return (source) => {
    const patched = source.replace(/const PLUGIN_VERSION = '[^']*';/, `const PLUGIN_VERSION = '${version}';`);
    assert.notEqual(patched, source, 'plugin version pin did not apply');
    return patched;
  };
}

async function makeExt(name, options = {}) {
  const root = path.join(TMP_ROOT, `ext-${name}`);
  await fs.mkdir(path.join(root, 'shared'), { recursive: true });
  for (const file of ['hub-capability.js', 'message-file-lock.js', 'session-id-text.js']) {
    await fs.copyFile(path.join(ROOT, 'shared', file), path.join(root, 'shared', file));
  }
  if (!options.omitPlugin) {
    await fs.mkdir(path.join(root, 'plugin'), { recursive: true });
    let source = await fs.readFile(path.join(ROOT, 'plugin', 'index.js'), 'utf8');
    if (options.runtimeVersion) source = pinPluginVersion(options.runtimeVersion)(source);
    if (options.pluginPatch) source = options.pluginPatch(source);
    await fs.writeFile(path.join(root, 'plugin', 'index.js'), source, 'utf8');
  }
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  if (options.version === null) delete pkg.version;
  else if (options.version !== undefined) pkg.version = options.version;
  await fs.writeFile(path.join(root, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  return root;
}

async function makeStore(name) {
  const dir = path.join(TMP_ROOT, `store-${name}`);
  await fs.mkdir(path.join(dir, 'leads'), { recursive: true });
  await fs.writeFile(path.join(dir, 'leads', 'ses_fixturelead.md'), '# Lead brief\n', 'utf8');
  return dir;
}

function runPlugin(cfg) {
  const stdout = execFileSync(process.execPath, [runnerPath], {
    cwd: TMP_ROOT,
    env: {
      ...process.env,
      OPENCHAMBER_AGENT_ROOMS_DIR: cfg.storeDir,
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(cfg.storeDir, 'leads'),
      H1H2_PLUGIN_CFG: JSON.stringify(cfg),
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const line = stdout.split(/\r?\n/).filter((entry) => entry.startsWith('H1H2_RESULT ')).pop();
  if (!line) throw new Error(`plugin runner produced no result; stdout=${stdout}`);
  return JSON.parse(line.slice('H1H2_RESULT '.length));
}

function runPluginAsync(cfg) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runnerPath], {
      cwd: TMP_ROOT,
      env: {
        ...process.env,
        OPENCHAMBER_AGENT_ROOMS_DIR: cfg.storeDir,
        OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(cfg.storeDir, 'leads'),
        H1H2_PLUGIN_CFG: JSON.stringify(cfg),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 60_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      const line = stdout.split(/\r?\n/).filter((entry) => entry.startsWith('H1H2_RESULT ')).pop();
      if (code !== 0 || !line) {
        reject(new Error(`plugin runner exited ${code}; stdout=${stdout}\nstderr=${stderr}`));
        return;
      }
      resolve(JSON.parse(line.slice('H1H2_RESULT '.length)));
    });
  });
}

function callsOf(result) {
  return result.calls;
}

const LEAD_SESSION = 'ses_fixturelead';

const serviceBlock = (runtimeVersion, updatedAt = Date.now(), startedAt = updatedAt) => ({
  runtimeVersion,
  updatedAt,
  startedAt,
});
const serviceFile = (service, over = {}) => ({ schema: 1, service, ...over });

function probePluginPatch(source) {
  // Test-only copy: add three throwing probes whose errors carry the codes
  // the wrapper maps to AR_SERVICE_UNAVAILABLE, plus one plain error that
  // must keep the existing "Agent Rooms: <message>" shape.
  const probe = [
    "for (const __h1h2Code of ['SERVICE_FAILED', 'NO_SERVICE', 'AR_SERVICE_UNAVAILABLE', 'PLAIN']) {",
    '  tools.push({',
    '    name: `__h1h2_probe_${__h1h2Code}`,',
    "    description: 'test-only probe',",
    '    input: { type: \'object\', properties: {} },',
    '    async execute() {',
    "      const __error = new Error('probe failure');",
    "      if (__h1h2Code !== 'PLAIN') __error.code = __h1h2Code;",
    '      throw __error;',
    '    },',
    '  });',
    '}',
  ].join('\n');
  const patched = source.replace(/\nexport default \{/, `\n${probe}\nexport default {`);
  assert.notEqual(patched, source, 'probe patch did not apply');
  return patched;
}

async function runPluginTests() {
  await check('plugin: setup writes runtime/plugin-status.json atomically with only the telemetry fields', async () => {
    const extDir = await makeExt('status-basic', { version: REPO_VERSION });
    const storeDir = await makeStore('status-basic');
    const result = runPlugin({
      pluginPath: path.join(extDir, 'plugin', 'index.js'),
      extDir,
      storeDir,
      ops: [{ op: 'readStatus' }],
    });
    assert.equal(result.setupError, null);
    assert.ok(result.toolNames.length > 5, 'setup did not register tools');
    const status = callsOf(result).find((entry) => entry.op === 'readStatus');
    assert.deepEqual(status.files, ['plugin-status.json'], 'runtime dir contains temp or extra files');
    assert.ok(status.raw, 'plugin-status.json was not written during setup');
    const parsed = JSON.parse(status.raw);
    assert.deepEqual(Object.keys(parsed).sort(), ['runtimeVersion', 'schema', 'startedAt', 'tools', 'updatedAt']);
    assert.equal(parsed.schema, 1);
    assert.equal(parsed.runtimeVersion, REPO_VERSION);
    assert.equal(parsed.tools, 'ready');
    assert.ok(Number.isFinite(parsed.updatedAt) && Math.abs(parsed.updatedAt - Date.now()) < 30_000);
    assert.ok(Number.isFinite(parsed.startedAt) && parsed.startedAt <= parsed.updatedAt);
    for (const forbidden of ['ses_', storeDir, TMP_ROOT, 'token', 'Bearer', 'plugin-status.json.']) {
      assert.equal(status.raw.includes(forbidden), false, `plugin-status leaked ${forbidden}`);
    }
  });

  await check('plugin: plugin-status write is throttled to 60s after the mandatory setup write', async () => {
    const extDir = await makeExt('status-throttle', { version: REPO_VERSION });
    const storeDir = await makeStore('status-throttle');
    const result = runPlugin({
      pluginPath: path.join(extDir, 'plugin', 'index.js'),
      extDir,
      storeDir,
      fakeClock: true,
      ops: [
        { op: 'readStatus' },
        { op: 'advanceClock', ms: 5_000 },
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
        { op: 'readStatus' },
        { op: 'advanceClock', ms: 56_000 },
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
        { op: 'readStatus' },
        { op: 'advanceClock', ms: 9_000 },
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
        { op: 'readStatus' },
      ],
    });
    const statuses = callsOf(result).filter((entry) => entry.op === 'readStatus');
    const calls = callsOf(result).filter((entry) => entry.op === 'call');
    assert.deepEqual(calls.map((entry) => entry.missing), [undefined, undefined, undefined]);
    const first = JSON.parse(statuses[0].raw);
    const after5s = JSON.parse(statuses[1].raw);
    const after61s = JSON.parse(statuses[2].raw);
    const after70s = JSON.parse(statuses[3].raw);
    assert.equal(after5s.updatedAt, first.updatedAt, 'a tool call inside the 60s window rewrote plugin-status');
    assert.equal(after61s.updatedAt, first.updatedAt + 61_000, 'a tool call after the 60s window did not refresh plugin-status');
    assert.equal(after70s.updatedAt, after61s.updatedAt, 'a second call inside the next 60s window rewrote plugin-status');
    for (const status of statuses) assert.deepEqual(status.files, ['plugin-status.json']);
  });

  await check('plugin: A1 H2 matrix — plugin stale / both stale / service stale exact lines', async () => {
    // Baseline content (consistent versions, fresh matching service block) to
    // compare against.
    const baseExt = await makeExt('h2-base', { version: REPO_VERSION });
    const baseStore = await makeStore('h2-base');
    const base = runPlugin({
      pluginPath: path.join(baseExt, 'plugin', 'index.js'),
      extDir: baseExt,
      storeDir: baseStore,
      statusBefore: serviceFile(serviceBlock(REPO_VERSION)),
      ops: [
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
        { op: 'call', name: 'room_create', input: { name: 'h2-base-room' }, sessionID: LEAD_SESSION },
        { op: 'call', name: 'room_post', input: { text: '   ' }, sessionID: LEAD_SESSION },
      ],
    });
    assert.equal(base.setupError, null);
    const [baseList, baseCreate, baseFail] = callsOf(base).filter((entry) => entry.op === 'call');
    assert.ok(baseList.content.length > 0);
    assert.equal(baseList.content.includes('Agent Rooms [AR_'), false);
    assert.equal(baseList.content.includes('\n\nAgent Rooms [AR_'), false);
    assert.ok(baseCreate.content.includes('Created #h2-base-room'), baseCreate.content);
    assert.equal(baseCreate.content.includes('Agent Rooms [AR_'), false, 'consistent versions must not append a warning');
    assert.equal(baseFail.content, 'Agent Rooms: text is empty.', 'existing validation failure text changed');

    const expectAppended = (content, line, baseContent) => {
      assert.equal(content, `${baseContent}\n\n${line}`, `unexpected H2 tool result: ${JSON.stringify(content)}`);
    };

    // Installed package version 0.5.2 (REPO_VERSION) while the running plugin
    // code is pinned to 0.4.2 (the repo build is 0.5.2, so the stale pair is
    // explicit: 0.4.2 < 0.5.2).
    const extStale = await makeExt('h2-042', { version: REPO_VERSION, runtimeVersion: '0.4.2' });

    // (a) plugin stale only, service block absent -> service version unknown,
    // so the result must NOT mention the service at all.
    const pluginStaleStore = await makeStore('h2-plugin');
    const pluginStale = runPlugin({
      pluginPath: path.join(extStale, 'plugin', 'index.js'),
      extDir: extStale,
      storeDir: pluginStaleStore,
      ops: [
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
        { op: 'call', name: 'room_post', input: { text: '   ' }, sessionID: LEAD_SESSION },
      ],
    });
    const [psList, psFail] = callsOf(pluginStale).filter((entry) => entry.op === 'call');
    expectAppended(psList.content, TEXT.h2PluginStale('0.4.2', REPO_VERSION), baseList.content);
    assert.equal(psList.content.includes('房间服务同样待重启'), false, 'unknown service version must not claim service restart');
    assert.equal(psList.content.includes('AR_SERVICE_STALE'), false);
    assert.deepEqual(psList.keys, ['content'], 'result shape must stay { content }');
    assert.equal(psFail.content, 'Agent Rooms: text is empty.', 'fail() results must not receive an H2 warning');

    // (a2) plugin stale only, but the service block exists with a telemetry
    // timestamp 25h old (stale) -> service unknown -> still form (a) only.
    const staleBlockStore = await makeStore('h2-plugin-stale-block');
    const staleBlock = runPlugin({
      pluginPath: path.join(extStale, 'plugin', 'index.js'),
      extDir: extStale,
      storeDir: staleBlockStore,
      statusBefore: serviceFile(serviceBlock('0.4.2', Date.now() - shared.PLUGIN_STATUS_TTL_MS - 60_000)),
      ops: [{ op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION }],
    });
    expectAppended(callsOf(staleBlock)[0].content, TEXT.h2PluginStale('0.4.2', REPO_VERSION), baseList.content);

    // (a3) plugin stale only, service block timestamp beyond +5min future
    // skew -> service unknown -> form (a) only.
    const futureBlockStore = await makeStore('h2-plugin-future-block');
    const futureBlock = runPlugin({
      pluginPath: path.join(extStale, 'plugin', 'index.js'),
      extDir: extStale,
      storeDir: futureBlockStore,
      statusBefore: serviceFile(serviceBlock('0.4.2', Date.now() + shared.PLUGIN_STATUS_FUTURE_SKEW_MS + 60_000)),
      ops: [{ op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION }],
    });
    expectAppended(callsOf(futureBlock)[0].content, TEXT.h2PluginStale('0.4.2', REPO_VERSION), baseList.content);

    // (a4) plugin stale + service running newer than installed (ahead:
    // 0.5.5 > 0.5.4) -> no service-stale half, form (a) only.
    const aheadBlockStore = await makeStore('h2-plugin-ahead-block');
    const aheadBlock = runPlugin({
      pluginPath: path.join(extStale, 'plugin', 'index.js'),
      extDir: extStale,
      storeDir: aheadBlockStore,
      statusBefore: serviceFile(serviceBlock('0.5.5')),
      ops: [{ op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION }],
    });
    expectAppended(callsOf(aheadBlock)[0].content, TEXT.h2PluginStale('0.4.2', REPO_VERSION), baseList.content);

    // (b) both stale: plugin 0.4.2 < 0.5.2 and fresh service block 0.4.2 < 0.5.2.
    const bothStore = await makeStore('h2-both');
    const both = runPlugin({
      pluginPath: path.join(extStale, 'plugin', 'index.js'),
      extDir: extStale,
      storeDir: bothStore,
      statusBefore: serviceFile(serviceBlock('0.4.2')),
      ops: [{ op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION }],
    });
    expectAppended(callsOf(both)[0].content, TEXT.h2BothStale('0.4.2', REPO_VERSION), baseList.content);
    assert.ok(callsOf(both)[0].content.includes(`（运行 v0.4.2 · 已安装 v${REPO_VERSION}；房间服务同样待重启）。`));

    // (c) service stale only: plugin matches installed 0.5.2, fresh service 0.4.2.
    const extSame = await makeExt('h2-service', { version: REPO_VERSION });
    const serviceStore = await makeStore('h2-service');
    const serviceOnly = runPlugin({
      pluginPath: path.join(extSame, 'plugin', 'index.js'),
      extDir: extSame,
      storeDir: serviceStore,
      statusBefore: serviceFile(serviceBlock('0.4.2')),
      ops: [{ op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION }],
    });
    expectAppended(callsOf(serviceOnly)[0].content, TEXT.h2ServiceStale('0.4.2', REPO_VERSION), baseList.content);

    // (d) reload query string (?__opencode_reload=...) still resolves package.json.
    const reloadStore = await makeStore('h2-reload');
    const reload = runPlugin({
      pluginPath: path.join(extStale, 'plugin', 'index.js'),
      extDir: extStale,
      storeDir: reloadStore,
      statusBefore: serviceFile(serviceBlock('0.4.2')),
      reloadQuery: '__opencode_reload=1740000000',
      ops: [{ op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION }],
    });
    expectAppended(callsOf(reload)[0].content, TEXT.h2BothStale('0.4.2', REPO_VERSION), baseList.content);
  });

  await check('plugin: H2 zero-warning cases — missing/invalid/stale service block or install versions', async () => {
    const extSame = await makeExt('h2-zero-same', { version: REPO_VERSION });
    const extAhead = await makeExt('h2-zero-ahead', { version: '0.4.0' });
    const extBad = await makeExt('h2-zero-bad', { version: '0.4' });
    const extMissing = await makeExt('h2-zero-missing', { version: null });
    const now = Date.now();
    const pluginFields = {
      runtimeVersion: REPO_VERSION,
      updatedAt: now,
      startedAt: now - 1_000,
      tools: 'ready',
    };
    const cases = [
      { name: 'plugin-status file missing', ext: extSame },
      { name: 'plugin-status file corrupt JSON', ext: extSame, statusBefore: 'corrupt' },
      { name: 'service block missing, plugin fields present', ext: extSame, statusBefore: { schema: 1, ...pluginFields } },
      { name: 'service block is not an object', ext: extSame, statusBefore: { schema: 1, ...pluginFields, service: 'v0.4.0' } },
      { name: 'service runtimeVersion missing', ext: extSame, statusBefore: serviceFile({ updatedAt: now, startedAt: now }) },
      { name: 'service runtimeVersion invalid (0.4)', ext: extSame, statusBefore: serviceFile(serviceBlock('0.4')) },
      { name: 'service runtimeVersion invalid (v0.4.0)', ext: extSame, statusBefore: serviceFile(serviceBlock('v0.4.0')) },
      { name: 'service updatedAt missing', ext: extSame, statusBefore: serviceFile({ runtimeVersion: '0.4.0', startedAt: now }) },
      { name: 'service updatedAt string', ext: extSame, statusBefore: serviceFile(serviceBlock('0.4.0', 'yesterday')) },
      { name: 'service updatedAt zero', ext: extSame, statusBefore: serviceFile(serviceBlock('0.4.0', 0)) },
      { name: 'file schema 2 hides a stale service block', ext: extSame, statusBefore: { schema: 2, ...pluginFields, service: serviceBlock('0.4.0') } },
      { name: 'service telemetry expired (25h)', ext: extSame, statusBefore: serviceFile(serviceBlock('0.4.0', now - shared.PLUGIN_STATUS_TTL_MS - 60_000)) },
      { name: 'service telemetry in the future (+6min)', ext: extSame, statusBefore: serviceFile(serviceBlock('0.4.0', now + shared.PLUGIN_STATUS_FUTURE_SKEW_MS + 60_000)) },
      { name: 'installed older than runtime plugin (ahead)', ext: extAhead, statusBefore: serviceFile(serviceBlock('0.4.0')) },
      { name: 'installed version invalid', ext: extBad, statusBefore: serviceFile(serviceBlock('0.4.0')) },
      { name: 'installed version missing', ext: extMissing, statusBefore: serviceFile(serviceBlock('0.4.0')) },
    ];
    for (const entry of cases) {
      const storeDir = await makeStore(`zero-${randomBytes(3).toString('hex')}`);
      const result = runPlugin({
        pluginPath: path.join(entry.ext, 'plugin', 'index.js'),
        extDir: entry.ext,
        storeDir,
        ...(entry.statusBefore === undefined ? {} : { statusBefore: entry.statusBefore }),
        ops: [{ op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION }],
      });
      const [call] = callsOf(result).filter((item) => item.op === 'call');
      assert.ok(call && typeof call.content === 'string', `${entry.name}: no result`);
      assert.equal(call.content.includes('Agent Rooms [AR_'), false, `${entry.name}: unexpected warning ${JSON.stringify(call.content)}`);
      assert.equal(call.content.includes('\n\n'), false, `${entry.name}: unexpected appended block`);
    }
  });

  await check('plugin: A1 write preserves a valid service block, drops invalid ones, and recovers from corrupt files', async () => {
    const ext = await makeExt('a1-preserve', { version: REPO_VERSION });
    const now = Date.now();

    // Valid service block written by the service survives plugin setup and a
    // later throttled tool-call rewrite; its timestamps stay untouched.
    const storeKeep = await makeStore('a1-keep');
    const keepFile = await fs.mkdir(path.join(storeKeep, 'runtime'), { recursive: true }).then(() => path.join(storeKeep, 'runtime', 'plugin-status.json'));
    const keepService = serviceBlock('0.4.2', now - 5_000, now - 10_000);
    await fs.writeFile(keepFile, JSON.stringify(serviceFile(keepService), null, 2), 'utf8');
    const kept = runPlugin({
      pluginPath: path.join(ext, 'plugin', 'index.js'),
      extDir: ext,
      storeDir: storeKeep,
      fakeClock: true,
      ops: [
        { op: 'readStatus' },
        { op: 'advanceClock', ms: 61_000 },
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
        { op: 'readStatus' },
      ],
    });
    assert.equal(kept.setupError, null);
    const [setupRead, callRead] = callsOf(kept).filter((entry) => entry.op === 'readStatus');
    for (const snapshot of [setupRead, callRead]) {
      const parsed = JSON.parse(snapshot.raw);
      assert.deepEqual(Object.keys(parsed).sort(), ['runtimeVersion', 'schema', 'service', 'startedAt', 'tools', 'updatedAt']);
      assert.deepEqual(parsed.service, keepService, 'plugin rewrite modified or dropped the service block');
      assert.equal(parsed.tools, 'ready');
      assert.deepEqual(snapshot.files, ['plugin-status.json']);
    }

    // Invalid service blocks (bad version / bad timestamp / not an object)
    // are dropped on the next plugin write; plugin fields stay valid.
    for (const [label, bad] of [
      ['bad version', serviceBlock('0.4')],
      ['bad updatedAt', serviceBlock('0.4.1', 'nope')],
      ['not an object', 'v0.4.1'],
      ['null', null],
    ]) {
      const store = await makeStore(`a1-drop-${randomBytes(3).toString('hex')}`);
      const runtime = path.join(store, 'runtime');
      await fs.mkdir(runtime, { recursive: true });
      await fs.writeFile(path.join(runtime, 'plugin-status.json'), JSON.stringify(serviceFile(bad)), 'utf8');
      const result = runPlugin({
        pluginPath: path.join(ext, 'plugin', 'index.js'),
        extDir: ext,
        storeDir: store,
        ops: [{ op: 'readStatus' }],
      });
      assert.equal(result.setupError, null, `${label}: setup threw`);
      const status = callsOf(result)[0];
      const parsed = JSON.parse(status.raw);
      assert.equal(Object.hasOwn(parsed, 'service'), false, `${label}: invalid service block was preserved`);
      assert.deepEqual(Object.keys(parsed).sort(), ['runtimeVersion', 'schema', 'startedAt', 'tools', 'updatedAt']);
      assert.deepEqual(status.files, ['plugin-status.json']);
    }

    // Corrupt JSON: the plugin treats it as empty and rewrites a valid file.
    const storeCorrupt = await makeStore('a1-corrupt');
    const runtimeCorrupt = path.join(storeCorrupt, 'runtime');
    await fs.mkdir(runtimeCorrupt, { recursive: true });
    await fs.writeFile(path.join(runtimeCorrupt, 'plugin-status.json'), '{ this is not json', 'utf8');
    const recovered = runPlugin({
      pluginPath: path.join(ext, 'plugin', 'index.js'),
      extDir: ext,
      storeDir: storeCorrupt,
      ops: [{ op: 'readStatus' }],
    });
    assert.equal(recovered.setupError, null);
    const recoveredStatus = callsOf(recovered)[0];
    assert.deepEqual(recoveredStatus.files, ['plugin-status.json']);
    const recoveredParsed = JSON.parse(recoveredStatus.raw);
    assert.equal(recoveredParsed.schema, 1);
    assert.equal(recoveredParsed.runtimeVersion, REPO_VERSION);
    assert.equal(recoveredParsed.tools, 'ready');
    assert.equal(Object.hasOwn(recoveredParsed, 'service'), false);
  });

  await check('plugin: H1 AR_TOOL_UNAVAILABLE — partial registration guard, verbatim 2 lines, no writes, H1 beats H2', async () => {
    const extDir = await makeExt('h1-tools', { version: REPO_VERSION, runtimeVersion: '0.4.1' });
    const storeDir = await makeStore('h1-tools');
    const result = runPlugin({
      pluginPath: path.join(extDir, 'plugin', 'index.js'),
      extDir,
      storeDir,
      failAddTool: 'room_quota',
      ops: [
        { op: 'call', name: 'room_create', input: { name: 'must-not-exist' }, sessionID: LEAD_SESSION },
        { op: 'call', name: 'room_post', input: { room: 'must-not-exist', text: 'nope' }, sessionID: LEAD_SESSION },
        { op: 'readStatus' },
        { op: 'snapshotData' },
      ],
    });
    assert.equal(result.setupError, null, 'setup must not throw when one tool fails to register');
    assert.equal(result.toolNames.includes('room_quota'), false);
    assert.ok(result.toolNames.includes('room_create'));
    const calls = callsOf(result);
    const create = calls.find((entry) => entry.op === 'call' && entry.name === 'room_create');
    const post = calls.find((entry) => entry.op === 'call' && entry.name === 'room_post');
    assert.equal(create.content, TEXT.tool.AR_TOOL_UNAVAILABLE, 'AR_TOOL_UNAVAILABLE text is not verbatim');
    assert.equal(post.content, TEXT.tool.AR_TOOL_UNAVAILABLE);
    assert.equal(create.content.includes('AR_PLUGIN_STALE'), false, 'H1 result must not carry the H2 warning');
    assert.deepEqual(create.keys, ['content']);
    const status = JSON.parse(calls.find((entry) => entry.op === 'readStatus').raw);
    assert.equal(status.tools, 'unavailable', 'plugin-status must report tools unavailable');
    const files = calls.find((entry) => entry.op === 'snapshotData').files;
    assert.deepEqual(files.filter((file) => file === 'rooms.json'), [], 'guard must not create room data');
    assert.deepEqual(files.filter((file) => file.startsWith('messages/')), [], 'guard must not write messages');

    // Transform throwing outright: setup still resolves, status says unavailable.
    const extThrow = await makeExt('h1-tools-throw', { version: REPO_VERSION, runtimeVersion: '0.4.1' });
    const storeThrow = await makeStore('h1-tools-throw');
    const thrown = runPlugin({
      pluginPath: path.join(extThrow, 'plugin', 'index.js'),
      extDir: extThrow,
      storeDir: storeThrow,
      transformThrows: true,
      ops: [{ op: 'readStatus' }],
    });
    assert.equal(thrown.setupError, null, 'setup must swallow a failing transform');
    assert.deepEqual(thrown.toolNames, []);
    const thrownStatus = JSON.parse(callsOf(thrown)[0].raw);
    assert.equal(thrownStatus.tools, 'unavailable');
  });

  await check('plugin: deferred host transform — setup flush registers every tool and reports ready', async () => {
    const extDir = await makeExt('h1h2-deferred', { version: REPO_VERSION, runtimeVersion: '0.4.1' });
    const storeDir = await makeStore('h1h2-deferred');
    const result = runPlugin({
      pluginPath: path.join(extDir, 'plugin', 'index.js'),
      extDir,
      storeDir,
      deferredTransform: true,
      ops: [
        { op: 'runTransforms' },
        { op: 'readStatus' },
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
      ],
    });
    assert.equal(result.setupError, null);
    assert.equal(result.transformMode, 'deferred');
    assert.ok(result.toolNames.length > 5, 'deferred registration did not add tools');
    const calls = callsOf(result);
    const status = JSON.parse(calls.find((entry) => entry.op === 'readStatus').raw);
    assert.equal(status.tools, 'ready', 'a deferred transform must not report tools unavailable after registration');
    const list = calls.find((entry) => entry.op === 'call' && entry.name === 'room_list');
    assert.notEqual(list.content, TEXT.tool.AR_TOOL_UNAVAILABLE, 'a registered tool must not answer AR_TOOL_UNAVAILABLE');
  });

  await check('plugin: late transform callback (no tool.list) converges to ready instead of a stale unavailable', async () => {
    const extDir = await makeExt('h1h2-late', { version: REPO_VERSION, runtimeVersion: '0.4.1' });
    const storeDir = await makeStore('h1h2-late');
    const result = runPlugin({
      pluginPath: path.join(extDir, 'plugin', 'index.js'),
      extDir,
      storeDir,
      deferredTransform: true,
      noList: true,
      ops: [
        { op: 'readStatus' },
        { op: 'runTransforms' },
        { op: 'readStatus' },
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
      ],
    });
    assert.equal(result.setupError, null);
    const calls = callsOf(result);
    const statuses = calls.filter((entry) => entry.op === 'readStatus');
    const atSetup = JSON.parse(statuses[0].raw);
    assert.notEqual(atSetup.tools, 'unavailable', 'setup must not claim failure before the callback ran');
    const afterLate = JSON.parse(statuses[1].raw);
    assert.equal(afterLate.tools, 'ready', 'the late callback must update readiness/telemetry');
    const list = calls.find((entry) => entry.op === 'call' && entry.name === 'room_list');
    assert.notEqual(list.content, TEXT.tool.AR_TOOL_UNAVAILABLE, 'late registration must make the tool usable');
  });

  await check('plugin: deferred transform with a rejected add still reports tools unavailable', async () => {
    const extDir = await makeExt('h1h2-deferred-fail', { version: REPO_VERSION, runtimeVersion: '0.4.1' });
    const storeDir = await makeStore('h1h2-deferred-fail');
    const result = runPlugin({
      pluginPath: path.join(extDir, 'plugin', 'index.js'),
      extDir,
      storeDir,
      deferredTransform: true,
      failAddTool: 'room_quota',
      ops: [
        { op: 'runTransforms' },
        { op: 'readStatus' },
        { op: 'call', name: 'room_create', input: { name: 'must-not-exist' }, sessionID: LEAD_SESSION },
      ],
    });
    assert.equal(result.setupError, null);
    assert.equal(result.toolNames.includes('room_quota'), false);
    const calls = callsOf(result);
    const status = JSON.parse(calls.find((entry) => entry.op === 'readStatus').raw);
    assert.equal(status.tools, 'unavailable');
    const create = calls.find((entry) => entry.op === 'call' && entry.name === 'room_create');
    assert.equal(create.content, TEXT.tool.AR_TOOL_UNAVAILABLE);
  });

  await check('plugin: H1 AR_PLUGIN_LOAD_FAILED — incomplete install guard, verbatim 2 lines, no writes', async () => {
    const extDir = await makeExt('h1-load', { version: REPO_VERSION, runtimeVersion: '0.4.1' });
    const storeDir = await makeStore('h1-load');
    const result = runPlugin({
      pluginPath: path.join(extDir, 'plugin', 'index.js'),
      extDir,
      storeDir,
      ops: [
        { op: 'readStatus' },
        { op: 'remove', file: 'shared/session-id-text.js' },
        { op: 'call', name: 'room_create', input: { name: 'must-not-exist' }, sessionID: LEAD_SESSION },
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
        { op: 'snapshotData' },
      ],
    });
    const calls = callsOf(result);
    const setupStatus = JSON.parse(calls.find((entry) => entry.op === 'readStatus').raw);
    assert.equal(setupStatus.tools, 'ready', 'setup should report ready before the file was removed');
    const create = calls.find((entry) => entry.op === 'call' && entry.name === 'room_create');
    const list = calls.find((entry) => entry.op === 'call' && entry.name === 'room_list');
    assert.equal(create.content, TEXT.tool.AR_PLUGIN_LOAD_FAILED, 'AR_PLUGIN_LOAD_FAILED text is not verbatim');
    assert.equal(list.content, TEXT.tool.AR_PLUGIN_LOAD_FAILED);
    assert.equal(create.content.includes('AR_PLUGIN_STALE'), false, 'H1 result must not carry the H2 warning');
    const files = calls.find((entry) => entry.op === 'snapshotData').files;
    assert.equal(files.includes('rooms.json'), false, 'load-failed guard must not create room data');
  });

  await check('plugin: AR_SERVICE_UNAVAILABLE mapping for thrown service codes; plain errors keep the old shape', async () => {
    const extDir = await makeExt('h1-service-map', { version: REPO_VERSION, runtimeVersion: '0.4.1', pluginPatch: probePluginPatch });
    const storeDir = await makeStore('h1-service-map');
    const result = runPlugin({
      pluginPath: path.join(extDir, 'plugin', 'index.js'),
      extDir,
      storeDir,
      ops: [
        { op: 'call', name: '__h1h2_probe_SERVICE_FAILED', input: {}, sessionID: LEAD_SESSION },
        { op: 'call', name: '__h1h2_probe_NO_SERVICE', input: {}, sessionID: LEAD_SESSION },
        { op: 'call', name: '__h1h2_probe_AR_SERVICE_UNAVAILABLE', input: {}, sessionID: LEAD_SESSION },
        { op: 'call', name: '__h1h2_probe_PLAIN', input: {}, sessionID: LEAD_SESSION },
      ],
    });
    assert.equal(result.setupError, null);
    const calls = callsOf(result).filter((entry) => entry.op === 'call');
    for (const name of ['__h1h2_probe_SERVICE_FAILED', '__h1h2_probe_NO_SERVICE', '__h1h2_probe_AR_SERVICE_UNAVAILABLE']) {
      const call = calls.find((entry) => entry.name === name);
      assert.equal(call.content, TEXT.tool.AR_SERVICE_UNAVAILABLE, `${name} did not map to AR_SERVICE_UNAVAILABLE`);
      assert.equal(call.content.includes('AR_PLUGIN_STALE'), false, 'H1 result must not carry the H2 warning');
    }
    const plain = calls.find((entry) => entry.name === '__h1h2_probe_PLAIN');
    assert.equal(plain.content, 'Agent Rooms: probe failure', 'plain thrown errors must keep the existing fail() shape');
  });

  await check('plugin: plugin-status write failures are swallowed; concurrent calls leave no temp files', async () => {
    // Block the runtime directory with a regular file: mkdir/write must fail
    // silently and the tool call (plus its H2 line) still completes.
    const extDir = await makeExt('h1h2-writefail', { version: REPO_VERSION, runtimeVersion: '0.4.1' });
    const storeDir = await makeStore('h1h2-writefail');
    await fs.writeFile(path.join(storeDir, 'runtime'), 'not a directory', 'utf8');
    const blocked = runPlugin({
      pluginPath: path.join(extDir, 'plugin', 'index.js'),
      extDir,
      storeDir,
      ops: [
        { op: 'call', name: 'room_create', input: { name: 'blocked-runtime' }, sessionID: LEAD_SESSION },
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
      ],
    });
    assert.equal(blocked.setupError, null, 'a plugin-status write failure must not fail setup');
    const [blockedCreate, blockedList] = callsOf(blocked).filter((entry) => entry.op === 'call');
    assert.ok(blockedCreate.content.includes('Created #blocked-runtime'), blockedCreate.content);
    assert.ok(blockedCreate.content.endsWith(`\n\n${TEXT.h2PluginStale('0.4.1', REPO_VERSION)}`), 'tool result lost its H2 line after a telemetry write failure');
    assert.ok(blockedList.content.length > 0);

    // Ten parallel calls: one valid status file, no leftover temp files.
    const extPar = await makeExt('h1h2-parallel', { version: REPO_VERSION });
    const storePar = await makeStore('h1h2-parallel');
    const parallel = runPlugin({
      pluginPath: path.join(extPar, 'plugin', 'index.js'),
      extDir: extPar,
      storeDir: storePar,
      ops: [
        {
          op: 'parallel',
          calls: Array.from({ length: 10 }, () => ({ name: 'room_list', input: {}, sessionID: LEAD_SESSION })),
        },
        { op: 'readStatus' },
      ],
    });
    const parCalls = callsOf(parallel);
    const group = parCalls.find((entry) => entry.op === 'parallel');
    assert.equal(group.contents.length, 10);
    for (const content of group.contents) assert.ok(typeof content === 'string' && content.includes('You are not currently a member'));
    const status = parCalls.find((entry) => entry.op === 'readStatus');
    assert.deepEqual(status.files, ['plugin-status.json'], 'temp files were left behind');
    const parsed = JSON.parse(status.raw);
    assert.equal(parsed.schema, 1);
    assert.equal(parsed.tools, 'ready');
  });
}

// ===========================================================================
// 3. service/main.js
// ===========================================================================

const SERVICE_TOKEN = 'test-token';

function serviceApi(port) {
  return async (method, pathname, options = {}) => {
    const { body, auth = true, timeout = 5_000 } = options;
    const headers = {};
    if (auth) headers.Authorization = `Bearer ${SERVICE_TOKEN}`;
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeout),
    });
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
}

async function waitServiceHealth(service) {
  const deadline = Date.now() + 10_000;
  let last = '';
  while (Date.now() < deadline) {
    if (service.state.exited) {
      throw new Error(`service exited before health (code=${service.state.code})\n${service.logs.stderr}`);
    }
    try {
      const response = await service.api('GET', '/health', { timeout: 1_500 });
      if (response.status === 200) return response;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = String(error?.message ?? error);
    }
    await sleep(60);
  }
  throw new Error(`service did not become healthy: ${last}\n${service.logs.stderr}`);
}

async function startServiceProcess({ extRoot, dataDir, callbackUrl, nodeArgs = [], envExtra = {}, envDrop = [] }) {
  const port = await freePort();
  const childEnv = {
    ...process.env,
    OPENCHAMBER_SERVICE_PORT: String(port),
    OPENCHAMBER_SERVICE_TOKEN: SERVICE_TOKEN,
    OPENCHAMBER_HOST_CALLBACK_URL: callbackUrl,
    OPENCHAMBER_AGENT_ROOMS_DIR: dataDir,
    OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dataDir, 'leads'),
    OPENCHAMBER_SERVICE_DATA_DIR: path.join(dataDir, 'service-data'),
    ...envExtra,
  };
  for (const key of envDrop) delete childEnv[key];
  const child = spawn(process.execPath, [...nodeArgs, path.join(extRoot, 'service', 'main.js')], {
    cwd: extRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout += chunk; });
  child.stderr.on('data', (chunk) => { logs.stderr += chunk; });
  const state = { exited: false, code: null };
  child.once('exit', (code) => { state.exited = true; state.code = code; });
  const service = { child, logs, state, port, dataDir, extRoot, startedAt: Date.now(), api: serviceApi(port) };
  await waitServiceHealth(service);
  return service;
}

async function stopServiceProcess(service) {
  if (service) await stopChild(service.child);
}

async function writePluginStatusFile(dataDir, value) {
  const dir = path.join(dataDir, 'runtime');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'plugin-status.json');
  if (value === null) {
    await fs.rm(file, { force: true });
    return;
  }
  await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
}

async function readSystem(service) {
  const response = await service.api('GET', '/state');
  assert.equal(response.status, 200, `GET /state -> ${response.status} ${response.text}`);
  assert.ok(response.json && typeof response.json === 'object', 'state is not JSON');
  return response.json.system;
}

async function waitLoadCheck(service, expected, timeoutMs = 9_000) {
  return waitFor(async () => {
    const system = await readSystem(service);
    return system?.loadCheck?.status === expected ? system : null;
  }, timeoutMs, `loadCheck ${expected}`);
}

async function makeServiceExt(name, options = {}) {
  const root = await makeExt(name, options);
  await fs.mkdir(path.join(root, 'service'), { recursive: true });
  let source = await fs.readFile(path.join(ROOT, 'service', 'main.js'), 'utf8');
  if (options.serviceVersion) {
    const patched = source.replace(/var SERVICE_VERSION = "[^"]*";/, `var SERVICE_VERSION = "${options.serviceVersion}";`);
    assert.notEqual(patched, source, 'service version pin did not apply');
    source = patched;
  }
  await fs.writeFile(path.join(root, 'service', 'main.js'), source, 'utf8');
  return root;
}

const nowStatus = (over = {}) => freshPluginStatus({ updatedAt: Date.now(), startedAt: Date.now() - 1_000, runtimeVersion: REPO_VERSION, ...over });

// Test-only plugin patch for the self-check child: writes the env it actually
// received to a file outside the isolated temp dir so the test can verify the
// whitelist, mirror isolation and ELECTRON_RUN_AS_NODE handling end to end.
function envDumpPatch(dumpFile) {
  const target = JSON.stringify(dumpFile);
  const probe = [
    "import { writeFileSync as __h1h2WriteFileSync } from 'node:fs';",
    "import { homedir as __h1h2Homedir } from 'node:os';",
    'try {',
    `  __h1h2WriteFileSync(${target}, JSON.stringify({`,
    '    electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,',
    '    electronVersion: process.versions.electron ?? null,',
    '    nodeVersion: process.versions.node ?? null,',
    '    cwd: process.cwd(),',
    '    homedir: __h1h2Homedir(),',
    '    envKeys: Object.keys(process.env).sort(),',
    '    HOME: process.env.HOME ?? null,',
    '    USERPROFILE: process.env.USERPROFILE ?? null,',
    '    APPDATA: process.env.APPDATA ?? null,',
    '    LOCALAPPDATA: process.env.LOCALAPPDATA ?? null,',
    '    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,',
    '    XDG_DATA_HOME: process.env.XDG_DATA_HOME ?? null,',
    '    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null,',
    '    TEMP: process.env.TEMP ?? null,',
    '    TMP: process.env.TMP ?? null,',
    '    DATA_DIR: process.env.OPENCHAMBER_AGENT_ROOMS_DIR ?? null,',
    '    LEADS_DIR: process.env.OPENCHAMBER_AGENT_ROOMS_LEADS_DIR ?? null,',
    '    SERVICE_DATA_DIR: process.env.OPENCHAMBER_SERVICE_DATA_DIR ?? null,',
    '    SERVICE_TOKEN: process.env.OPENCHAMBER_SERVICE_TOKEN ?? null,',
    '    PATH: process.env.PATH ?? null,',
    '    Path: process.env.Path ?? null,',
    '    SystemRoot: process.env.SystemRoot ?? null,',
    '    windir: process.env.windir ?? null,',
    '    ComSpec: process.env.ComSpec ?? null,',
    '    PATHEXT: process.env.PATHEXT ?? null,',
    '    NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS ?? null,',
    '  }, null, 2), "utf8");',
    '} catch {}',
  ].join('\n');
  return (source) => `${probe}\n${source}`;
}

async function runServiceTests() {
  const dummy = http.createServer((req, res) => {
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE', message: 'dummy host callback' } }));
  });
  const dummyPort = await listen(dummy);
  const callbackUrl = `http://127.0.0.1:${dummyPort}`;

  // --- repo install (0.5.2) ------------------------------------------------
  await check('service: /health keeps version:1 + serviceVersion; wake-state keeps baseline keys; startup stamps the service block', async () => {
    const dataDir = await makeStore('svc-health');
    const service = await startServiceProcess({ extRoot: ROOT, dataDir, callbackUrl });
    try {
      const health = await service.api('GET', '/health');
      assert.equal(health.status, 200);
      assert.deepEqual(health.json, { ok: true, version: 1, serviceVersion: REPO_VERSION });
      const denied = await service.api('GET', '/health', { auth: false });
      assert.equal(denied.status, 401);
      const state = await service.api('GET', '/state');
      assert.equal(state.status, 200);
      assert.equal(state.json.version, 1, '/state.version must stay the store schema');

      // Plan A1: the running service writes its version into the same runtime
      // file the plugin uses (DATA_DIR/runtime/plugin-status.json), once at
      // startup. That is the only new runtime file.
      const runtimeDir = path.join(dataDir, 'runtime');
      assert.deepEqual((await fs.readdir(runtimeDir)).sort(), ['plugin-status.json']);
      const status = JSON.parse(await fs.readFile(path.join(runtimeDir, 'plugin-status.json'), 'utf8'));
      assert.deepEqual(Object.keys(status).sort(), ['schema', 'service']);
      assert.equal(status.schema, 1);
      assert.deepEqual(Object.keys(status.service).sort(), ['runtimeVersion', 'startedAt', 'updatedAt']);
      assert.equal(status.service.runtimeVersion, REPO_VERSION);
      assert.ok(Number.isFinite(status.service.updatedAt) && Math.abs(status.service.updatedAt - Date.now()) < 30_000);
      assert.ok(Number.isFinite(status.service.startedAt) && status.service.startedAt <= status.service.updatedAt);
      const statusText = JSON.stringify(status);
      for (const forbidden of [dataDir, SERVICE_TOKEN, 'ses_', TMP_ROOT]) {
        assert.equal(statusText.includes(forbidden), false, `plugin-status service block leaked ${forbidden}`);
      }

      // wake-state.json stays the baseline field set: no new keys (in
      // particular no serviceVersion, which an earlier stage-1 draft added).
      const wake = JSON.parse(await fs.readFile(path.join(dataDir, 'wake-state.json'), 'utf8'));
      assert.equal(wake.v, 1);
      assert.equal(Object.hasOwn(wake, 'serviceVersion'), false, 'wake-state must not carry serviceVersion');
      assert.deepEqual(
        Object.keys(wake).sort(),
        ['budget', 'cursors', 'events', 'hostPrompt', 'limits', 'metrics', 'notices', 'pending', 'quota', 'quotaNotices', 'skipped', 'v'],
        'wake-state.json must keep the baseline field set',
      );
    } finally {
      await stopServiceProcess(service);
    }
  });

  await check('service: startup merge — keeps valid plugin fields, drops junk, recovers a corrupt file, swallows write failure', async () => {
    // 1. Existing valid plugin fields + junk keys -> plugin fields survive,
    // junk keys are dropped, service block is added.
    const now = Date.now();
    const mergeStore = await makeStore('svc-merge');
    const mergeRuntime = path.join(mergeStore, 'runtime');
    await fs.mkdir(mergeRuntime, { recursive: true });
    const pluginFields = {
      schema: 1,
      runtimeVersion: REPO_VERSION,
      updatedAt: now - 1_000,
      startedAt: now - 5_000,
      tools: 'ready',
    };
    await fs.writeFile(
      path.join(mergeRuntime, 'plugin-status.json'),
      JSON.stringify({ ...pluginFields, token: 'must-not-survive', path: 'C:\\secret' }, null, 2),
      'utf8',
    );
    let service = await startServiceProcess({ extRoot: ROOT, dataDir: mergeStore, callbackUrl });
    try {
      const system = await waitLoadCheck(service, 'ok');
      assert.equal(system.installedVersion, REPO_VERSION);
      assert.equal(system.plugin.runtimeVersion, REPO_VERSION);
      assert.equal(system.plugin.status, 'ok');
      assert.equal(system.notice, null);
      const raw = await fs.readFile(path.join(mergeRuntime, 'plugin-status.json'), 'utf8');
      const parsed = JSON.parse(raw);
      assert.deepEqual(Object.keys(parsed).sort(), ['runtimeVersion', 'schema', 'service', 'startedAt', 'tools', 'updatedAt']);
      assert.equal(parsed.schema, 1);
      assert.equal(parsed.runtimeVersion, pluginFields.runtimeVersion);
      assert.equal(parsed.updatedAt, pluginFields.updatedAt, 'service rewrite must keep the plugin updatedAt');
      assert.equal(parsed.startedAt, pluginFields.startedAt);
      assert.equal(parsed.tools, 'ready');
      assert.equal(parsed.service.runtimeVersion, REPO_VERSION);
      assert.ok(Number.isFinite(parsed.service.updatedAt) && Number.isFinite(parsed.service.startedAt));
      assert.equal(raw.includes('must-not-survive'), false, 'unknown keys must be dropped');
      assert.equal(raw.includes('secret'), false, 'unknown keys must be dropped');
      assert.deepEqual((await fs.readdir(mergeRuntime)).sort(), ['plugin-status.json']);
    } finally {
      await stopServiceProcess(service);
    }

    // 2. Corrupt existing file -> service still starts and writes a valid file.
    const corruptStore = await makeStore('svc-corrupt-status');
    const corruptRuntime = path.join(corruptStore, 'runtime');
    await fs.mkdir(corruptRuntime, { recursive: true });
    await fs.writeFile(path.join(corruptRuntime, 'plugin-status.json'), '{ this is not json', 'utf8');
    service = await startServiceProcess({ extRoot: ROOT, dataDir: corruptStore, callbackUrl });
    try {
      assert.equal((await service.api('GET', '/health')).status, 200);
      const parsed = JSON.parse(await fs.readFile(path.join(corruptRuntime, 'plugin-status.json'), 'utf8'));
      assert.deepEqual(Object.keys(parsed).sort(), ['schema', 'service']);
      assert.equal(parsed.schema, 1);
      assert.equal(parsed.service.runtimeVersion, REPO_VERSION);
      assert.deepEqual((await fs.readdir(corruptRuntime)).sort(), ['plugin-status.json']);
    } finally {
      await stopServiceProcess(service);
    }

    // 3. The runtime directory path is blocked by a regular file: the write
    // fails silently and startup, /health and /state keep working.
    const blockedStore = await makeStore('svc-blocked-runtime');
    await fs.writeFile(path.join(blockedStore, 'runtime'), 'not a directory', 'utf8');
    service = await startServiceProcess({ extRoot: ROOT, dataDir: blockedStore, callbackUrl });
    try {
      assert.equal((await service.api('GET', '/health')).status, 200);
      const state = await service.api('GET', '/state');
      assert.equal(state.status, 200);
      assert.equal(state.json.system.service.version, REPO_VERSION);
      assert.equal(state.json.system.plugin.status, 'unknown');
      assert.equal(state.json.system.notice, null);
      assert.equal(service.state.exited, false);
    } finally {
      await stopServiceProcess(service);
    }
  });

  await check('service: /state.system — missing/malformed plugin telemetry is unknown and silent', async () => {
    const dataDir = await makeStore('svc-unknown');
    const service = await startServiceProcess({ extRoot: ROOT, dataDir, callbackUrl });
    try {
      const settled = await waitLoadCheck(service, 'ok');
      assert.deepEqual(settled, {
        installedVersion: REPO_VERSION,
        service: { version: REPO_VERSION, status: 'ok', diagnostic: null },
        plugin: {
          runtimeVersion: null,
          status: 'unknown',
          fresh: false,
          updatedAt: null,
          tools: 'unknown',
          diagnostic: 'AR_VERSION_UNKNOWN',
        },
        loadCheck: { status: 'ok', code: null },
        notice: null,
        diagnostics: ['AR_VERSION_UNKNOWN'],
      });
      const raw = (await service.api('GET', '/state')).text;
      const stateJson = JSON.parse(raw);
      const systemText = JSON.stringify(stateJson.system);
      for (const forbidden of [dataDir, SERVICE_TOKEN, 'ses_', TMP_ROOT]) {
        assert.equal(systemText.includes(forbidden), false, `state.system leaked ${forbidden}`);
      }

      const variants = [
        ['corrupt JSON', '{ this is not json', 'AR_VERSION_UNKNOWN'],
        ['JSON array', '[]', 'AR_VERSION_UNKNOWN'],
        ['JSON null', 'null', 'AR_VERSION_UNKNOWN'],
        ['schema 2', JSON.stringify(nowStatus({ runtimeVersion: '0.4.0', schema: 2 })), 'AR_VERSION_UNKNOWN'],
        ['schema string', JSON.stringify(nowStatus({ runtimeVersion: '0.4.0', schema: '1' })), 'AR_VERSION_UNKNOWN'],
        ['expired telemetry (25h old staling data)', JSON.stringify(nowStatus({ runtimeVersion: '0.4.0', updatedAt: Date.now() - shared.PLUGIN_STATUS_TTL_MS - 60_000 })), 'AR_VERSION_UNKNOWN'],
        ['future telemetry (+6min)', JSON.stringify(nowStatus({ runtimeVersion: '0.4.0', updatedAt: Date.now() + shared.PLUGIN_STATUS_FUTURE_SKEW_MS + 60_000 })), 'AR_VERSION_UNKNOWN'],
        ['updatedAt zero', JSON.stringify(nowStatus({ updatedAt: 0 })), 'AR_VERSION_UNKNOWN'],
        ['updatedAt string', JSON.stringify(nowStatus({ updatedAt: 'yesterday' })), 'AR_VERSION_UNKNOWN'],
      ];
      for (const [label, rawValue, diagnostic] of variants) {
        await writePluginStatusFile(dataDir, rawValue);
        const system = await readSystem(service);
        assert.equal(system.notice, null, `${label}: unexpected notice ${JSON.stringify(system.notice)}`);
        assert.equal(system.plugin.status, 'unknown', `${label}: plugin status`);
        assert.equal(system.plugin.fresh, false, `${label}: fresh`);
        assert.equal(system.plugin.runtimeVersion, null, `${label}: runtimeVersion`);
        assert.equal(system.plugin.tools, 'unknown', `${label}: tools`);
        assert.deepEqual(system.diagnostics, [diagnostic], `${label}: diagnostics`);
        assert.equal(system.loadCheck.status, 'ok');
      }

      // Fresh telemetry with an invalid/missing runtimeVersion is timestamp-
      // fresh but still unknown: never warns, and the version is dropped.
      for (const [label, status] of [
        ['invalid runtimeVersion', nowStatus({ runtimeVersion: '0.4' })],
        ['missing runtimeVersion', nowStatus({ runtimeVersion: undefined })],
      ]) {
        await writePluginStatusFile(dataDir, JSON.stringify(status));
        const system = await readSystem(service);
        assert.equal(system.notice, null, `${label}: unexpected notice`);
        assert.equal(system.plugin.status, 'unknown', `${label}: plugin status`);
        assert.equal(system.plugin.fresh, true, `${label}: freshness is timestamp-based`);
        assert.equal(system.plugin.runtimeVersion, null, `${label}: runtimeVersion`);
        assert.equal(system.plugin.tools, 'ready', `${label}: tools`);
        assert.deepEqual(system.diagnostics, ['AR_VERSION_UNKNOWN'], `${label}: diagnostics`);
      }

      await writePluginStatusFile(dataDir, null);
      const removed = await readSystem(service);
      assert.equal(removed.notice, null);
      assert.equal(removed.plugin.status, 'unknown');
    } finally {
      await stopServiceProcess(service);
    }
  });

  await check('service: /state.system — H2 matrix through runtime/plugin-status.json (fresh window boundaries)', async () => {
    const dataDir = await makeStore('svc-matrix');
    const service = await startServiceProcess({ extRoot: ROOT, dataDir, callbackUrl });
    try {
      await waitLoadCheck(service, 'ok');

      // Equal versions -> silent, diagnostics empty.
      await writePluginStatusFile(dataDir, nowStatus());
      let system = await readSystem(service);
      assert.equal(system.notice, null);
      assert.deepEqual(system.diagnostics, []);
      assert.deepEqual(system.plugin, {
        runtimeVersion: REPO_VERSION, status: 'ok', fresh: true, updatedAt: system.plugin.updatedAt, tools: 'ready', diagnostic: null,
      });
      assert.ok(Number.isFinite(system.plugin.updatedAt));

      // Plugin stale.
      await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: '0.4.0' }));
      system = await readSystem(service);
      assert.deepEqual(system.notice, {
        code: 'AR_PLUGIN_STALE',
        tone: 'warning',
        state: 'plugin-stale',
        runtimeVersion: '0.4.0',
        installedVersion: REPO_VERSION,
        pluginRuntimeVersion: '0.4.0',
        serviceRuntimeVersion: REPO_VERSION,
      });
      assert.equal(system.plugin.status, 'stale');
      assert.deepEqual(system.diagnostics, ['AR_PLUGIN_STALE']);

      // Plugin ahead -> silent + diagnostic only.
      await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: '0.5.5' }));
      system = await readSystem(service);
      assert.equal(system.notice, null);
      assert.equal(system.plugin.status, 'ahead');
      assert.deepEqual(system.diagnostics, ['AR_VERSION_AHEAD']);

      // Tools unavailable (same version) -> H1 error.
      await writePluginStatusFile(dataDir, nowStatus({ tools: 'unavailable' }));
      system = await readSystem(service);
      assert.deepEqual(system.notice, {
        code: 'AR_TOOL_UNAVAILABLE',
        tone: 'error',
        state: 'tools-unavailable',
        runtimeVersion: REPO_VERSION,
        installedVersion: REPO_VERSION,
        pluginRuntimeVersion: REPO_VERSION,
        serviceRuntimeVersion: REPO_VERSION,
      });
      assert.equal(system.plugin.tools, 'unavailable');

      // Tools unavailable + stale plugin: H1 wins; the H2 code stays diagnostic only.
      await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: '0.4.0', tools: 'unavailable' }));
      system = await readSystem(service);
      assert.equal(system.notice.code, 'AR_TOOL_UNAVAILABLE');
      assert.equal(system.notice.state, 'tools-unavailable');
      assert.equal(system.diagnostics.includes('AR_PLUGIN_STALE'), true);

      // Unknown tools value is not "unavailable".
      await writePluginStatusFile(dataDir, nowStatus({ tools: 'weird' }));
      system = await readSystem(service);
      assert.equal(system.plugin.tools, 'unknown');
      assert.equal(system.notice, null);
      assert.deepEqual(system.diagnostics, []);

      // Freshness window boundaries (constants from shared/system-status.ts).
      await writePluginStatusFile(dataDir, nowStatus({ updatedAt: Date.now() - shared.PLUGIN_STATUS_TTL_MS + 30_000 }));
      system = await readSystem(service);
      assert.equal(system.plugin.fresh, true, 'inside 24h TTL must be fresh');
      assert.equal(system.notice, null);
      await writePluginStatusFile(dataDir, nowStatus({ updatedAt: Date.now() - shared.PLUGIN_STATUS_TTL_MS - 1_000 }));
      system = await readSystem(service);
      assert.equal(system.plugin.fresh, false, 'past 24h TTL must be unknown');
      assert.equal(system.notice, null);
      await writePluginStatusFile(dataDir, nowStatus({ updatedAt: Date.now() + shared.PLUGIN_STATUS_FUTURE_SKEW_MS - 30_000 }));
      system = await readSystem(service);
      assert.equal(system.plugin.fresh, true, 'inside 5min future skew must be fresh');
      await writePluginStatusFile(dataDir, nowStatus({ updatedAt: Date.now() + shared.PLUGIN_STATUS_FUTURE_SKEW_MS + 1_000 }));
      system = await readSystem(service);
      assert.equal(system.plugin.fresh, false, 'beyond 5min future skew must be unknown');
      assert.equal(system.notice, null);
    } finally {
      await stopServiceProcess(service);
    }
  });

  // --- installed 0.5.2 copy (service still 0.4.2) ---------------------------
  await check('service: /state.system — installed 0.5.2 yields both-stale, service-stale and H1 precedence', async () => {
    const extRoot = await makeServiceExt('svc-042', { version: REPO_VERSION, serviceVersion: '0.4.2' });
    const dataDir = await makeStore('svc-042');
    const service = await startServiceProcess({ extRoot, dataDir, callbackUrl });
    try {
      const settled = await waitLoadCheck(service, 'ok');
      assert.equal(settled.installedVersion, REPO_VERSION);
      assert.equal(settled.service.version, '0.4.2');
      assert.equal(settled.loadCheck.code, null);

      await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: '0.4.2' }));
      let system = await readSystem(service);
      assert.deepEqual(system.notice, {
        code: 'AR_PLUGIN_STALE',
        tone: 'warning',
        state: 'both-stale',
        runtimeVersion: '0.4.2',
        installedVersion: REPO_VERSION,
        pluginRuntimeVersion: '0.4.2',
        serviceRuntimeVersion: '0.4.2',
      });
      assert.deepEqual(sorted(system.diagnostics), ['AR_PLUGIN_STALE', 'AR_SERVICE_STALE']);

      // Restarted plugin reports 0.5.2; only the service is still behind.
      await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: REPO_VERSION }));
      system = await readSystem(service);
      assert.deepEqual(system.notice, {
        code: 'AR_SERVICE_STALE',
        tone: 'warning',
        state: 'service-stale',
        runtimeVersion: '0.4.2',
        installedVersion: REPO_VERSION,
        pluginRuntimeVersion: REPO_VERSION,
        serviceRuntimeVersion: '0.4.2',
      });
      assert.deepEqual(system.diagnostics, ['AR_SERVICE_STALE']);
      assert.equal(system.plugin.status, 'ok');
      assert.equal(system.service.status, 'stale');

      // Tools unavailable beats both warnings.
      await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: '0.4.2', tools: 'unavailable' }));
      system = await readSystem(service);
      assert.deepEqual(system.notice, {
        code: 'AR_TOOL_UNAVAILABLE',
        tone: 'error',
        state: 'tools-unavailable',
        runtimeVersion: '0.4.2',
        installedVersion: REPO_VERSION,
        pluginRuntimeVersion: '0.4.2',
        serviceRuntimeVersion: '0.4.2',
      });
      await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: REPO_VERSION, tools: 'unavailable' }));
      system = await readSystem(service);
      assert.equal(system.notice.code, 'AR_TOOL_UNAVAILABLE');
      assert.equal(system.notice.state, 'tools-unavailable');
    } finally {
      await stopServiceProcess(service);
    }
  });

  // --- broken install: plugin directory missing ----------------------------
  await check('service: plugin load self-check failure -> AR_PLUGIN_LOAD_FAILED, service keeps serving, temp dir cleaned', async () => {
    const extRoot = await makeServiceExt('svc-noplugin', { version: REPO_VERSION, omitPlugin: true });
    const dataDir = await makeStore('svc-noplugin');
    const before = new Set((await fs.readdir(os.tmpdir())).filter((name) => name.startsWith('agent-rooms-loadcheck-')));
    const service = await startServiceProcess({ extRoot, dataDir, callbackUrl });
    try {
      const failed = await waitLoadCheck(service, 'failed');
      assert.deepEqual(failed.loadCheck, { status: 'failed', code: 'AR_PLUGIN_LOAD_FAILED' });
      assert.deepEqual(failed.notice, {
        code: 'AR_PLUGIN_LOAD_FAILED',
        tone: 'error',
        state: 'plugin-load-failed',
        runtimeVersion: null,
        installedVersion: REPO_VERSION,
        pluginRuntimeVersion: null,
        serviceRuntimeVersion: REPO_VERSION,
      });
      // The failed self-check does not stop the service from answering.
      assert.equal((await service.api('GET', '/health')).status, 200);
      assert.equal((await service.api('GET', '/state')).status, 200);

      // Even a healthy plugin telemetry file cannot outrank the load failure.
      await writePluginStatusFile(dataDir, nowStatus());
      const withStatus = await readSystem(service);
      assert.equal(withStatus.loadCheck.status, 'failed');
      assert.equal(withStatus.notice.code, 'AR_PLUGIN_LOAD_FAILED');
      assert.equal(withStatus.notice.state, 'plugin-load-failed');

      // Log line names the code only; no path or raw module error is printed.
      await waitFor(() => service.logs.stderr.includes('plugin load self-check failed (AR_PLUGIN_LOAD_FAILED)'), 3_000, 'self-check warning');
      const combined = `${service.logs.stdout}\n${service.logs.stderr}`;
      assert.equal(combined.includes('ERR_MODULE_NOT_FOUND'), false, 'self-check leaked a raw module error');
      assert.equal(combined.includes(extRoot), false, 'self-check leaked the install path');

      // Non-blocking ②: the throwaway dir is removed BEFORE loadCheck is
      // published, so it is already gone the moment loadCheck leaves pending
      // (no polling window needed).
      const after = (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith('agent-rooms-loadcheck-') && !before.has(name));
      assert.deepEqual(after, [], 'load-check temp dir still present after loadCheck settled');
    } finally {
      await stopServiceProcess(service);
    }
  });

  // --- stale load-check dirs (>1h) are swept at startup ---------------------
  await check('service: startup sweeps stale (>1h) load-check dirs, keeps fresh and unrelated ones', async () => {
    const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`;
    const staleDir = path.join(os.tmpdir(), `agent-rooms-loadcheck-stale-${suffix}`);
    const freshDir = path.join(os.tmpdir(), `agent-rooms-loadcheck-active-${suffix}`);
    const unrelatedDir = path.join(os.tmpdir(), `not-loadcheck-stale-${suffix}`);
    await fs.mkdir(staleDir, { recursive: true });
    await fs.mkdir(freshDir, { recursive: true });
    await fs.mkdir(unrelatedDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    await fs.utimes(staleDir, old, old);
    await fs.utimes(unrelatedDir, old, old);
    const extRoot = await makeServiceExt('svc-sweep', { version: REPO_VERSION });
    const dataDir = await makeStore('svc-sweep');
    const service = await startServiceProcess({ extRoot, dataDir, callbackUrl });
    try {
      await waitLoadCheck(service, 'ok');
      await waitFor(() => !existsSync(staleDir), 3_000, 'stale load-check dir swept');
      assert.equal(existsSync(staleDir), false, 'stale agent-rooms-loadcheck-* dir (>1h) was not swept');
      assert.equal(existsSync(freshDir), true, 'fresh agent-rooms-loadcheck-* dir must be kept');
      assert.equal(existsSync(unrelatedDir), true, 'dir without the load-check prefix must be kept');
    } finally {
      await stopServiceProcess(service);
      await fs.rm(staleDir, { recursive: true, force: true });
      await fs.rm(freshDir, { recursive: true, force: true });
      await fs.rm(unrelatedDir, { recursive: true, force: true });
    }
  });

  // --- slow plugin: listen is not blocked, loadCheck pending -> ok ----------
  await check('service: self-check is asynchronous — health answers and loadCheck is pending while the import runs', async () => {
    const extRoot = await makeServiceExt('svc-slow', {
      version: REPO_VERSION,
      pluginPatch: (source) => `await new Promise((resolve) => setTimeout(resolve, 2000));\n${source}`,
    });
    const dataDir = await makeStore('svc-slow');
    const started = Date.now();
    const service = await startServiceProcess({ extRoot, dataDir, callbackUrl });
    try {
      const healthElapsed = Date.now() - started;
      assert.ok(healthElapsed < 1_800, `listen blocked on the self-check (${healthElapsed}ms)`);
      const first = await readSystem(service);
      assert.deepEqual(first.loadCheck, { status: 'pending', code: null }, 'first /state should still be pending');
      assert.equal(first.notice, null, 'pending self-check must not raise a notice');
      assert.equal(first.plugin.status, 'unknown');
      const settled = await waitLoadCheck(service, 'ok', 8_000);
      const settleElapsed = Date.now() - started;
      assert.ok(settleElapsed >= 1_800, `loadCheck settled too early (${settleElapsed}ms) for a 2s import`);
      assert.deepEqual(settled.loadCheck, { status: 'ok', code: null });
      assert.equal(settled.notice, null);
    } finally {
      await stopServiceProcess(service);
    }
  });

  // --- hanging plugin: 5s timeout turns into AR_PLUGIN_LOAD_FAILED ----------
  await check('service: self-check timeout (5s) marks the load failed without blocking or crashing the service', async () => {
    const extRoot = await makeServiceExt('svc-hang', {
      version: REPO_VERSION,
      pluginPatch: (source) => `await new Promise(() => { setInterval(() => {}, 1000); });\n${source}`,
    });
    const dataDir = await makeStore('svc-hang');
    const started = Date.now();
    const service = await startServiceProcess({ extRoot, dataDir, callbackUrl });
    try {
      assert.ok(Date.now() - started < 2_000, 'listen blocked on a hanging plugin import');
      const first = await readSystem(service);
      assert.equal(first.loadCheck.status, 'pending');
      assert.equal(first.notice, null);
      const failed = await waitLoadCheck(service, 'failed', 9_000);
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 4_300, `timeout fired too early (${elapsed}ms)`);
      assert.ok(elapsed <= 9_000, `timeout fired too late (${elapsed}ms)`);
      assert.deepEqual(failed.loadCheck, { status: 'failed', code: 'AR_PLUGIN_LOAD_FAILED' });
      assert.equal(failed.notice.code, 'AR_PLUGIN_LOAD_FAILED');
      assert.equal(failed.notice.state, 'plugin-load-failed');
      assert.equal((await service.api('GET', '/health')).status, 200);
    } finally {
      await stopServiceProcess(service);
    }
  });

  // --- self-check env: ELECTRON_RUN_AS_NODE + mirrors isolated ---------------
  await check('service: self-check env — ELECTRON_RUN_AS_NODE passthrough/forced, mirrors + data dirs isolated, system vars kept', async () => {
    const assertDump = (dump, label, realDataDir) => {
      assert.equal(dump.electronRunAsNode, '1', `${label}: ELECTRON_RUN_AS_NODE missing in the self-check child`);
      assert.equal(dump.electronVersion, null, `${label}: self-check child must be plain Node (process.versions.electron undefined)`);
      assert.ok(typeof dump.nodeVersion === 'string' && dump.nodeVersion.length > 0, `${label}: node version`);
      const root = dump.cwd;
      assert.ok(typeof root === 'string' && root.startsWith(os.tmpdir()), `${label}: cwd not under os.tmpdir(): ${root}`);
      assert.ok(path.basename(root).startsWith('agent-rooms-loadcheck-'), `${label}: cwd is not the load-check temp dir: ${root}`);
      for (const key of [
        'cwd', 'homedir', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
        'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'TEMP', 'TMP',
        'DATA_DIR', 'LEADS_DIR', 'SERVICE_DATA_DIR',
      ]) {
        const value = dump[key];
        assert.equal(typeof value, 'string', `${label}: ${key} missing`);
        assert.ok(value === root || value.startsWith(root + path.sep), `${label}: ${key} not isolated under ${root}: ${value}`);
      }
      assert.notEqual(dump.DATA_DIR, realDataDir, `${label}: child data dir equals the real store`);
      assert.equal(dump.DATA_DIR.startsWith(realDataDir), false, `${label}: child data dir nested in the real store`);
      assert.notEqual(dump.homedir, os.homedir(), `${label}: child homedir is the real home`);
      const allowed = new Set([
        'PATH', 'Path', 'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS',
        'ELECTRON_RUN_AS_NODE',
        'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
        'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'TEMP', 'TMP',
        'OPENCHAMBER_AGENT_ROOMS_DIR', 'OPENCHAMBER_AGENT_ROOMS_LEADS_DIR',
        'OPENCHAMBER_SERVICE_DATA_DIR', 'OPENCHAMBER_AGENT_ROOMS_LOAD_CHECK_ENTRY',
      ]);
      // libuv/CreateProcess on Windows adds a few process-identity defaults
      // (HOMEDRIVE/HOMEPATH/LOGONSERVER/SYSTEMDRIVE/USERDOMAIN/USERNAME)
      // regardless of the env passed to spawn; they are not inherited from
      // the service's environment. TEMP is set explicitly by the service.
      const osAddedOnWindows = new Set(['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE', 'USERDOMAIN', 'USERNAME']);
      for (const key of dump.envKeys) {
        if (process.platform === 'win32' && osAddedOnWindows.has(key)) continue;
        assert.equal(allowed.has(key), true, `${label}: unexpected env key leaked: ${key}`);
      }
      assert.equal(JSON.stringify(dump).includes('must-not-leak'), false, `${label}: parent-only env var leaked`);
      assert.equal(dump.SERVICE_TOKEN, null, `${label}: service token leaked into the self-check child`);
      for (const key of ['OPENCHAMBER_SERVICE_PORT', 'OPENCHAMBER_HOST_CALLBACK_URL']) {
        assert.equal(dump.envKeys.includes(key), false, `${label}: ${key} leaked into the self-check child`);
      }
      assert.equal(dump.envKeys.includes('ELECTRON_RUN_AS_NODE'), true, `${label}: ELECTRON_RUN_AS_NODE not passed`);
      assert.equal(dump.envKeys.includes('OPENCHAMBER_AGENT_ROOMS_LOAD_CHECK_ENTRY'), true, `${label}: entry variable missing`);
      assert.ok(dump.PATH || dump.Path, `${label}: PATH missing`);
      for (const key of ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS']) {
        if (process.env[key] !== undefined) assert.equal(dump[key], process.env[key], `${label}: ${key} not preserved`);
      }
      if (process.platform === 'win32') assert.ok(dump.SystemRoot, `${label}: SystemRoot missing on Windows`);
    };

    const readDump = (file, label) => waitFor(async () => {
      try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
      } catch {
        return null;
      }
    }, 4_000, label);

    // 1. Plain Node host with ELECTRON_RUN_AS_NODE=1 in its env: passed through.
    const dumpPass = path.join(TMP_ROOT, 'env-dump-pass.json');
    const extPass = await makeServiceExt('svc-env-pass', { version: REPO_VERSION, pluginPatch: envDumpPatch(dumpPass) });
    const storePass = await makeStore('svc-env-pass');
    const svcPass = await startServiceProcess({
      extRoot: extPass,
      dataDir: storePass,
      callbackUrl,
      envExtra: { ELECTRON_RUN_AS_NODE: '1', H1H2_SECRET_MARKER: 'must-not-leak' },
    });
    try {
      await waitLoadCheck(svcPass, 'ok');
    } finally {
      await stopServiceProcess(svcPass);
    }
    assertDump(await readDump(dumpPass, 'env dump (passthrough)'), 'passthrough', storePass);

    // 2. Electron-as-Node host (process.versions.electron set, no env flag):
    // the child env forces ELECTRON_RUN_AS_NODE=1.
    const preload = path.join(TMP_ROOT, 'fake-electron-preload.mjs');
    await fs.writeFile(
      preload,
      "Object.defineProperty(process.versions, 'electron', { value: '39.0.0', enumerable: true, configurable: true });\n",
      'utf8',
    );
    const dumpElectron = path.join(TMP_ROOT, 'env-dump-electron.json');
    const extElectron = await makeServiceExt('svc-env-electron', { version: REPO_VERSION, pluginPatch: envDumpPatch(dumpElectron) });
    const storeElectron = await makeStore('svc-env-electron');
    const svcElectron = await startServiceProcess({
      extRoot: extElectron,
      dataDir: storeElectron,
      callbackUrl,
      nodeArgs: ['--import', pathToFileURL(preload).href],
      envDrop: ['ELECTRON_RUN_AS_NODE'],
    });
    try {
      await waitLoadCheck(svcElectron, 'ok');
    } finally {
      await stopServiceProcess(svcElectron);
    }
    assertDump(await readDump(dumpElectron, 'env dump (electron host)'), 'electron-host', storeElectron);
  });

  // --- A1 alternating + concurrent writers -----------------------------------
  await check('service+plugin: A1 runtime file survives alternating/concurrent writers, stays valid JSON, no temp files', async () => {
    const ext = await makeServiceExt('a1-alt', { version: REPO_VERSION });
    const pluginPath = path.join(ext, 'plugin', 'index.js');
    const store = await makeStore('a1-alt');
    const runtimeDir = path.join(store, 'runtime');
    const statusFile = path.join(runtimeDir, 'plugin-status.json');
    const readStatusFile = async () => {
      const parsed = JSON.parse(await fs.readFile(statusFile, 'utf8'));
      assert.deepEqual((await fs.readdir(runtimeDir)).sort(), ['plugin-status.json'], 'runtime dir contains temp or extra files');
      return parsed;
    };
    const validService = (service, label) => {
      assert.ok(service && typeof service === 'object' && !Array.isArray(service), `${label}: service block missing`);
      assert.deepEqual(Object.keys(service).sort(), ['runtimeVersion', 'startedAt', 'updatedAt'], `${label}: service keys`);
      assert.equal(service.runtimeVersion, REPO_VERSION, `${label}: service runtimeVersion`);
      assert.ok(Number.isFinite(service.updatedAt) && service.updatedAt > 0, `${label}: service updatedAt`);
      assert.ok(Number.isFinite(service.startedAt) && service.startedAt > 0, `${label}: service startedAt`);
      return service;
    };
    const validPlugin = (parsed, label) => {
      assert.equal(parsed.schema, 1, `${label}: schema`);
      assert.equal(parsed.runtimeVersion, REPO_VERSION, `${label}: plugin runtimeVersion`);
      assert.equal(parsed.tools, 'ready', `${label}: tools`);
      assert.ok(Number.isFinite(parsed.updatedAt) && parsed.updatedAt > 0, `${label}: plugin updatedAt`);
      assert.ok(Number.isFinite(parsed.startedAt) && parsed.startedAt > 0, `${label}: plugin startedAt`);
      return { runtimeVersion: parsed.runtimeVersion, updatedAt: parsed.updatedAt, startedAt: parsed.startedAt, tools: parsed.tools };
    };

    // 1. service writes first.
    let svc = await startServiceProcess({ extRoot: ext, dataDir: store, callbackUrl });
    await waitLoadCheck(svc, 'ok');
    await stopServiceProcess(svc);
    const afterService1 = await readStatusFile();
    assert.deepEqual(Object.keys(afterService1).sort(), ['schema', 'service']);
    const svc1 = structuredClone(validService(afterService1.service, 'service first write'));

    // 2. plugin setup + tool call after the service: service block survives untouched.
    const pluginRun = runPlugin({
      pluginPath,
      extDir: ext,
      storeDir: store,
      ops: [
        { op: 'readStatus' },
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
        { op: 'readStatus' },
      ],
    });
    assert.equal(pluginRun.setupError, null);
    const [setupSnap, callSnap] = callsOf(pluginRun).filter((entry) => entry.op === 'readStatus');
    const afterPlugin = JSON.parse(callSnap.raw);
    assert.deepEqual(afterPlugin.service, svc1, 'plugin rewrite dropped/modified the service block');
    const plugin1 = validPlugin(afterPlugin, 'plugin after service');
    assert.deepEqual(setupSnap.files, ['plugin-status.json']);
    const pluginCall = callsOf(pluginRun).find((entry) => entry.op === 'call');
    assert.equal(pluginCall.content.includes('Agent Rooms [AR_'), false, 'consistent versions must not warn');

    // 3. service restarts: plugin fields survive; service block refreshed.
    await sleep(5);
    svc = await startServiceProcess({ extRoot: ext, dataDir: store, callbackUrl });
    await waitLoadCheck(svc, 'ok');
    await stopServiceProcess(svc);
    const afterService2 = await readStatusFile();
    assert.equal(afterService2.schema, 1);
    assert.deepEqual(validPlugin(afterService2, 'plugin after service restart'), plugin1, 'service rewrite dropped/modified plugin fields');
    const svc2 = structuredClone(validService(afterService2.service, 'service second write'));
    assert.ok(svc2.updatedAt >= svc1.updatedAt);

    // 4. plugin rewrites (fake clock past the 60s throttle): the refreshed
    // service block survives both the setup write and the tool-call write.
    const pluginAgain = runPlugin({
      pluginPath,
      extDir: ext,
      storeDir: store,
      fakeClock: true,
      ops: [
        { op: 'readStatus' },
        { op: 'advanceClock', ms: 61_000 },
        { op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION },
        { op: 'readStatus' },
      ],
    });
    assert.equal(pluginAgain.setupError, null);
    const [againSetup, againAfter] = callsOf(pluginAgain).filter((entry) => entry.op === 'readStatus');
    const parsedAgainSetup = JSON.parse(againSetup.raw);
    const parsedAgainAfter = JSON.parse(againAfter.raw);
    assert.deepEqual(parsedAgainSetup.service, svc2, 'plugin setup rewrite dropped the refreshed service block');
    assert.deepEqual(parsedAgainAfter.service, svc2, 'throttled tool-call rewrite dropped the service block');
    assert.equal(parsedAgainAfter.updatedAt, parsedAgainSetup.updatedAt + 61_000);

    // 5. Concurrent writers: two plugin processes (setup + 5 throttled writes
    // each) while the service starts and writes its own block, plus a reader
    // polling the file. Every read must be complete JSON; no temp files may
    // remain; a final service start must restore both sides cleanly.
    const storeC = await makeStore('a1-concurrent');
    const runtimeC = path.join(storeC, 'runtime');
    const fileC = path.join(runtimeC, 'plugin-status.json');
    let reading = true;
    let parseFailures = 0;
    let reads = 0;
    const reader = (async () => {
      while (reading) {
        try {
          const raw = await fs.readFile(fileC, 'utf8');
          JSON.parse(raw);
          reads += 1;
        } catch (error) {
          if (error instanceof SyntaxError) parseFailures += 1;
        }
        await sleep(3);
      }
    })();
    const seqOps = [];
    for (let index = 0; index < 5; index += 1) {
      seqOps.push({ op: 'advanceClock', ms: 61_000 });
      seqOps.push({ op: 'call', name: 'room_list', input: {}, sessionID: LEAD_SESSION });
    }
    seqOps.push({ op: 'readStatus' });
    const runnerCfg = () => ({ pluginPath, extDir: ext, storeDir: storeC, fakeClock: true, ops: seqOps });
    const servicePromise = startServiceProcess({ extRoot: ext, dataDir: storeC, callbackUrl });
    const [runA, runB] = await Promise.all([runPluginAsync(runnerCfg()), runPluginAsync(runnerCfg())]);
    const svcC = await servicePromise;
    try {
      await waitLoadCheck(svcC, 'ok');
      assert.equal((await svcC.api('GET', '/health')).status, 200);
    } finally {
      await stopServiceProcess(svcC);
    }
    reading = false;
    await reader;
    for (const [label, run] of [['runner A', runA], ['runner B', runB]]) {
      assert.equal(run.setupError, null, `${label}: setupError`);
      const calls = run.calls.filter((entry) => entry.op === 'call');
      assert.equal(calls.length, 5, `${label}: call count`);
      for (const call of calls) {
        assert.equal(call.content.includes('Agent Rooms [AR_'), false, `${label}: unexpected H2 warning ${JSON.stringify(call.content)}`);
      }
      const snap = run.calls.find((entry) => entry.op === 'readStatus');
      // Another writer may be between tmp write and rename at this instant, so
      // only plugin-status.json and short-lived *.tmp entries are acceptable
      // here; the final directory check below requires tmp files to be gone.
      for (const file of snap.files) {
        assert.ok(file === 'plugin-status.json' || file.endsWith('.tmp'), `${label}: unexpected runtime file ${file}`);
      }
    }
    assert.equal(parseFailures, 0, 'a concurrent reader saw a partial/corrupt plugin-status.json');
    assert.ok(reads > 0, 'concurrent reader never observed the runtime file');
    const final = JSON.parse(await fs.readFile(fileC, 'utf8'));
    assert.equal(final.schema, 1);
    assert.equal(final.runtimeVersion, REPO_VERSION);
    assert.equal(final.tools, 'ready');
    assert.ok(Number.isFinite(final.updatedAt) && final.updatedAt > 0);
    if (Object.hasOwn(final, 'service')) validService(final.service, 'concurrent final service');
    const allowedKeys = ['schema', 'runtimeVersion', 'updatedAt', 'startedAt', 'tools', 'service'];
    for (const key of Object.keys(final)) assert.ok(allowedKeys.includes(key), `unexpected key in plugin-status.json: ${key}`);
    assert.deepEqual((await fs.readdir(runtimeC)).sort(), ['plugin-status.json'], 'temp files left after concurrent writes');
    const svcD = await startServiceProcess({ extRoot: ext, dataDir: storeC, callbackUrl });
    try {
      await waitLoadCheck(svcD, 'ok');
    } finally {
      await stopServiceProcess(svcD);
    }
    const healed = JSON.parse(await fs.readFile(fileC, 'utf8'));
    assert.equal(healed.schema, 1);
    validPlugin(healed, 'healed plugin fields');
    validService(healed.service, 'healed service block');
    assert.deepEqual((await fs.readdir(runtimeC)).sort(), ['plugin-status.json']);
  });

  dummy.closeAllConnections?.();
  await new Promise((resolve) => dummy.close(() => resolve()));
}

// ===========================================================================
// 4. panel UI (built panel in headless Chrome behind the local guest-host harness)
// ===========================================================================

function findChrome() {
  const programFiles = process.env.ProgramFiles;
  const programFilesX86 = process.env['ProgramFiles(x86)'];
  const localAppData = process.env.LOCALAPPDATA;
  const candidates = [
    process.env.CHROME_PATH,
    programFiles ? path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    programFilesX86 ? path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

const CHROME_PATH = findChrome();
const UI_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

const UI_TEXT = {
  h2PluginTitle: '插件已更新，需重启 OpenCode 生效',
  h2PluginDetail: (run, inst) => `运行 v${run} · 已安装 v${inst}。重启 OpenCode 后提示自动消失。`,
  h2PluginBadge: '系统提示：插件已更新，需重启 OpenCode 生效',
  h2PluginPopoverLine1: (plug, svc) => `运行：插件 v${plug} · 服务 v${svc}`,
  h2InstalledLine: (inst) => `已安装：v${inst}`,
  h2ServiceTitle: '房间服务已更新，需重启 OpenCode 生效',
  h2ServiceBadge: '系统提示：房间服务已更新，需重启 OpenCode 生效',
  h2ServicePopoverLine: (svc) => `运行：房间服务 v${svc}`,
  h2BothDetail: (run, inst) => `房间服务也已更新：运行 v${run} · 已安装 v${inst}。重启 OpenCode 后提示自动消失。`,
  h2BothExtra: '插件与房间服务均需重启后生效。',
  h2BothBadge: '系统提示：插件和服务已更新，需重启 OpenCode 生效',
  h2Note: '重启 OpenCode 后提示自动消失',
  h1ToolsTitle: '房间工具当前不可用',
  h1ToolsDetail: 'agent 暂时无法调用 room_* 工具；房间数据未受影响。重启 OpenCode 后重试。',
  h1ToolsBadge: '系统提示：房间工具当前不可用',
  h1ToolsBody: 'agent 暂时无法调用 room_* 工具。已保存的消息、文档和工单不受影响。',
  h1ToolsStep1: '重启 OpenCode（或重新加载 Agent Rooms 扩展）。',
  h1ToolsStep2: '回到会话后重试刚才的操作。',
  h1ServiceTitle: '房间服务未响应',
  h1ServiceDetail: '房间数据未丢失；当前显示上次加载的内容。重启 OpenCode 后重试。',
  h1ServiceBadge: '系统提示：房间服务未响应',
  h1ServiceBody: '本地房间服务没有响应。已保存的消息、文档和工单不会丢失。',
  h1ServiceStep2: '重新打开面板，或点击“重试”。',
  h1BootTitle: '房间服务不可用',
  h1BootText: '本地房间服务没有响应。已保存的消息、文档和工单不会丢失。重启 OpenCode 后点击“重试”。',
  h1LoadTitle: '房间插件加载失败',
  h1LoadDetail: '扩展安装可能不完整。请重新安装当前版本 Agent Rooms，然后重启 OpenCode。',
  h1LoadBadge: '系统提示：房间插件加载失败',
  h1LoadBody: 'Agent Rooms 扩展未能完整加载，可能是安装缺少文件。',
  h1LoadStep1: '重新安装当前版本 Agent Rooms 扩展（确认安装完整）。',
  h1LoadStep2: '重启 OpenCode 后重试。',
  h1Note: '重启 OpenCode 后重试',
  dismissError: '关闭提示（收起到顶栏状态徽标）',
  dismissWarning: '关闭提示',
  popoverClose: '关闭系统提示',
};

function uiConfig(over = {}) {
  return {
    roomId: '',
    projectId: 'p_h1h2',
    directory: '/workspace/h1h2-fixture',
    projects: [{ id: 'p_h1h2', name: 'H1/H2 fixtures', directory: '/workspace/h1h2-fixture' }],
    sessions: [],
    storage: {},
    ...over,
  };
}

async function startUiHarness(servicePort, config) {
  const control = { stateFault: null, ticketsDelayMs: 0 };
  const panelDir = path.join(ROOT, 'panel');
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      if (pathname === '/' || pathname === '/host.html') {
        res.writeHead(200, { 'content-type': UI_MIME['.html'], 'cache-control': 'no-store' });
        res.end(await fs.readFile(path.join(FIXTURE_DIR, 'host.html')));
        return;
      }
      if (pathname === '/mock-host.js') {
        res.writeHead(200, { 'content-type': UI_MIME['.js'], 'cache-control': 'no-store' });
        res.end(await fs.readFile(path.join(FIXTURE_DIR, 'mock-host.js')));
        return;
      }
      if (pathname === '/harness-config.js') {
        res.writeHead(200, { 'content-type': UI_MIME['.js'], 'cache-control': 'no-store' });
        res.end(`window.__HARNESS_CONFIG = ${JSON.stringify(config)};`);
        return;
      }
      if (pathname === '/harness-events') {
        res.writeHead(200, { 'content-type': UI_MIME['.json'], 'cache-control': 'no-store' });
        res.end(JSON.stringify({ seq: 0, events: [] }));
        return;
      }
      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (pathname.startsWith('/panel/')) {
        const rel = decodeURIComponent(pathname.slice('/panel/'.length));
        const file = path.resolve(panelDir, rel);
        if (!file.startsWith(panelDir)) {
          res.writeHead(403);
          res.end('forbidden');
          return;
        }
        const body = await fs.readFile(file);
        res.writeHead(200, {
          'content-type': UI_MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          'cache-control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (pathname.startsWith('/svc/')) {
        const target = pathname.slice('/svc'.length) + url.search;
        // M5: optionally delay a per-room /tickets answer so a later回填 is
        // guaranteed to land after the user has focused a row.
        if (control.ticketsDelayMs > 0 && /^\/svc\/rooms\/[^/]+\/tickets$/.test(url.pathname)) {
          await new Promise((resolve) => setTimeout(resolve, control.ticketsDelayMs));
        }
        if (url.pathname === '/svc/state' && control.stateFault === '503') {
          res.writeHead(503, { 'content-type': UI_MIME['.json'], 'cache-control': 'no-store' });
          res.end(JSON.stringify({ error: '本地服务暂时不可用（隔离 harness 注入）' }));
          return;
        }
        if (url.pathname === '/svc/state' && control.stateFault === 'network') {
          req.socket.destroy();
          return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const headers = { authorization: `Bearer ${SERVICE_TOKEN}` };
        if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
        const response = await fetch(`http://127.0.0.1:${servicePort}${target}`, {
          method: req.method || 'GET',
          headers,
          body: body && body.length ? body : undefined,
        });
        const text = await response.text();
        res.writeHead(response.status, {
          'content-type': response.headers.get('content-type') || UI_MIME['.json'],
          'cache-control': 'no-store',
        });
        res.end(text);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`harness error: ${error && error.message ? error.message : error}`);
    }
  });
  const port = await listen(server);
  return { server, port, control, base: `http://127.0.0.1:${port}` };
}

async function closeUiHarness(harness) {
  if (!harness) return;
  harness.server.closeAllConnections?.();
  await new Promise((resolve) => harness.server.close(() => resolve()));
}

let uiCdpId = 0;
function uiConnectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const pending = new Map();
    const cdp = {
      socket,
      send(method, params = {}) {
        const id = ++uiCdpId;
        return new Promise((resolveCall, rejectCall) => {
          pending.set(id, { resolve: resolveCall, reject: rejectCall });
          socket.send(JSON.stringify({ id, method, params }));
        });
      },
    };
    socket.addEventListener('open', () => resolve(cdp));
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${message.error.message} (${message.error.code})`));
      else waiter.resolve(message.result);
    });
    socket.addEventListener('error', reject);
  });
}

async function uiEvaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: 30_000,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

async function uiLaunchChrome(profile) {
  const port = await freePort();
  await fs.rm(profile, { recursive: true, force: true });
  const child = spawn(CHROME_PATH, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--window-size=1400,1000',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const wsUrl = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`);
    const pages = await response.json();
    const page = pages.find((entry) => entry.type === 'page');
    return page?.webSocketDebuggerUrl ?? null;
  }, 20_000, 'Chrome CDP');
  const cdp = await uiConnectCdp(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return { child, cdp, port };
}

async function uiViewport(cdp, width, height) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    screenWidth: width,
    screenHeight: height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(350);
}

const uiPanelExpression = (body) => `(() => {
  const frame = document.querySelector('#panel');
  const win = frame && frame.contentWindow;
  const doc = win && win.document;
  if (!doc) return { error: 'no panel iframe' };
  return (${body});
})()`;

const uiPanelEval = (cdp, body) => uiEvaluate(cdp, uiPanelExpression(body));

const UI_PANEL_SNAPSHOT = `(() => {
  const vis = (node) => {
    if (!node) return false;
    const r = node.getBoundingClientRect();
    const s = win.getComputedStyle(node);
    return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  };
  const box = (node) => {
    if (!node) return null;
    const r = node.getBoundingClientRect();
    const n = (v) => Math.round(v * 100) / 100;
    return { left: n(r.left), top: n(r.top), right: n(r.right), bottom: n(r.bottom), width: n(r.width), height: n(r.height) };
  };
  const txt = (sel) => { const n = doc.querySelector(sel); return n ? n.textContent : null; };
  const cs = (sel, prop) => { const n = doc.querySelector(sel); return n ? win.getComputedStyle(n)[prop] : null; };
  const badge = doc.querySelector('#sys-badge');
  const strip = doc.querySelector('#sys-notice');
  const pop = doc.querySelector('#sys-popover');
  const retry = doc.querySelector('#sys-notice-retry');
  const dismiss = doc.querySelector('#sys-notice-dismiss');
  const popClose = doc.querySelector('#sys-popover-close');
  const popRetry = doc.querySelector('#sys-popover-retry');
  const empty = doc.querySelector('#empty');
  const chat = doc.querySelector('#chat');
  const emptyCode = doc.querySelector('#empty-code');
  const emptyRetry = doc.querySelector('#empty-retry');
  const topbar = doc.querySelector('.topbar');
  const sidebar = doc.querySelector('.room-sidebar');
  const roomSelect = doc.querySelector('#room-select');
  const reading = doc.querySelector('#reading-size-open');
  const banner = doc.querySelector('#banner');
  const newRoomForm = doc.querySelector('#new-room-form');
  const active = doc.activeElement;
  const followedBy = (a, b) => Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
  const input = doc.querySelector('#input');
  return {
    readyState: doc.readyState,
    emptyVisible: vis(empty), chatVisible: vis(chat),
    badgeVisible: vis(badge), badgeLabel: badge.getAttribute('aria-label'), badgeGlyph: doc.querySelector('#sys-badge-glyph').textContent,
    badgeExpanded: badge.getAttribute('aria-expanded'), badgeHaspopup: badge.getAttribute('aria-haspopup'),
    badgeControls: badge.getAttribute('aria-controls'), badgeLang: badge.getAttribute('lang'), badgeTone: badge.getAttribute('data-tone'),
    badgeRect: box(badge), badgeFontSize: win.getComputedStyle(badge).fontSize,
    badgeGlyphHidden: doc.querySelector('#sys-badge-glyph').getAttribute('aria-hidden'),
    stripVisible: vis(strip), stripTone: strip.getAttribute('data-tone'),
    stripRole: strip.getAttribute('role'), stripLive: strip.getAttribute('aria-live'), stripAtomic: strip.getAttribute('aria-atomic'),
    stripLang: strip.getAttribute('lang'),
    stripTitle: txt('#sys-notice-title'), stripDetail: txt('#sys-notice-detail'), stripCode: txt('#sys-notice-code'),
    stripGlyph: txt('#sys-notice-glyph'), stripIconHidden: doc.querySelector('.sys-notice-icon').getAttribute('aria-hidden'),
    stripRetryVisible: vis(retry), stripRetryText: retry.textContent, stripRetryRect: box(retry),
    dismissLabel: dismiss.getAttribute('aria-label'), dismissTitle: dismiss.getAttribute('title'), dismissRect: box(dismiss),
    stripRect: box(strip), stripScrollWidth: strip.scrollWidth, stripClientWidth: strip.clientWidth,
    stripAfterTopbar: topbar.nextElementSibling === strip,
    stripBeforeNewRoomForm: followedBy(strip, newRoomForm), stripBeforeBanner: followedBy(strip, banner),
    badgeAfterRoomSelect: roomSelect.nextElementSibling === badge, badgeBeforeReading: badge.nextElementSibling === reading,
    popoverOpen: vis(pop), popoverRole: pop.getAttribute('role'), popoverModal: pop.getAttribute('aria-modal'),
    popoverLabel: pop.getAttribute('aria-label'), popoverLang: pop.getAttribute('lang'), popoverTabindex: pop.getAttribute('tabindex'),
    popoverKicker: txt('#sys-popover-kicker'), popoverTitle: txt('#sys-popover-title'),
    popoverBody: (doc.querySelector('#sys-popover-body') || {}).innerText || null,
    popoverRect: box(pop), popoverCloseRect: box(popClose), popoverCloseLabel: popClose.getAttribute('aria-label'),
    popoverRetryVisible: vis(popRetry),
    popoverScrollWidth: pop.scrollWidth, popoverClientWidth: pop.clientWidth,
    emptyTitle: txt('#empty .empty-title'), emptyText: txt('#empty .empty-text'), emptyCode: emptyCode.textContent,
    emptyCodeVisible: vis(emptyCode), emptyRetryVisible: vis(emptyRetry), emptyRetryRect: box(emptyRetry), emptyRetryText: emptyRetry.textContent,
    emptyLang: empty.getAttribute('lang'),
    roomSelectDisabled: roomSelect.disabled, roomSelectRect: box(roomSelect), readingRect: box(reading), topbarRect: box(topbar),
    sidebarRect: box(sidebar),
    activeId: active ? active.id : null,
    // B1/B2/M2/M5/M6 room-list facts, all read from the live DOM.
    roomRows: Array.from(doc.querySelectorAll('.room-sidebar .room-row')).map((node) => ({
      id: node.dataset.roomId,
      ariaCurrent: node.getAttribute('aria-current'),
      selected: node.classList.contains('selected'),
      time: (node.querySelector('.room-row-time') || {}).textContent || null,
      preview: (node.querySelector('.room-row-preview-text') || {}).textContent || null,
      targetRect: box(node.querySelector('.room-row-line1')),
      rect: box(node),
    })),
    activeTag: active ? active.tagName : null,
    activeClass: active ? String(active.className || '') : null,
    activeIsBody: active === doc.body,
    roomActiveRowId: active && active.classList.contains('room-row') ? active.dataset.roomId ?? null : null,
    roomActiveFilter: active && active.classList.contains('room-filter-chip') ? active.dataset.filter ?? null : null,
    roomActiveGroupTone: active && active.dataset ? active.dataset.groupTone ?? null : null,
    roomGroupToggles: Array.from(doc.querySelectorAll('.room-sidebar .room-group-toggle')).map((node) => ({
      tone: node.dataset.groupTone ?? null,
      expanded: node.getAttribute('aria-expanded'),
    })),
    roomFilterChips: Array.from(doc.querySelectorAll('.room-sidebar .room-filter-chip')).map((node) => ({
      filter: node.dataset.filter,
      text: node.textContent,
      pressed: node.getAttribute('aria-pressed'),
      top: Math.round(node.getBoundingClientRect().top),
    })),
    topbarRoomFirstNameOrder: (() => {
      const current = doc.querySelector('.topbar > .topbar-room-current');
      if (!current) return null;
      const first = topbar.firstElementChild;
      return { first: first ? first.className : null, currentIsFirst: current === first };
    })(),
    topbarCurrentVisible: vis(doc.querySelector('.topbar > .topbar-room-current')),
    drawerToggleVisible: vis(doc.querySelector('.topbar > .room-drawer-toggle')),
    drawerToggleText: (doc.querySelector('.room-drawer-toggle-current') || {}).textContent || null,
    drawerToggleMention: (doc.querySelector('.room-drawer-toggle-mention') || {}).textContent || null,
    drawerToggleMentionHidden: (doc.querySelector('.room-drawer-toggle-mention') || { classList: { contains: () => true } }).classList.contains('hidden'),
    drawerToggleLabel: (doc.querySelector('.room-drawer-toggle') || { getAttribute: () => null }).getAttribute('aria-label'),
    drawerToggleRect: box(doc.querySelector('.topbar > .room-drawer-toggle')),
    roomDrawerVisible: vis(doc.querySelector('#room-drawer')),
    roomDrawerRows: Array.from(doc.querySelectorAll('#room-drawer .room-row')).map((node) => node.dataset.roomId ?? null),
    roomDrawerRect: box(doc.querySelector('#room-drawer')),
    roomDrawerFilterTops: Array.from(doc.querySelectorAll('#room-drawer .room-filter-chip'))
      .map((node) => Math.round(node.getBoundingClientRect().top)),
    drawerToggleBadgeText: (doc.querySelector('.room-drawer-toggle-room-badge') || {}).textContent || null,
    warningBadgeColor: (() => {
      const node = doc.querySelector('.room-sidebar .room-badge[data-tone="warning"]');
      return node ? win.getComputedStyle(node).color : null;
    })(),
    warningChipColor: (() => {
      const node = doc.querySelector('.room-sidebar .room-chip[data-tone="warning"]');
      return node ? win.getComputedStyle(node).color : null;
    })(),
    docScrollWidth: doc.documentElement.scrollWidth, docClientWidth: doc.documentElement.clientWidth,
    innerWidth: win.innerWidth, innerHeight: win.innerHeight,
    titleFontSize: cs('#sys-notice-title', 'fontSize'), detailFontSize: cs('#sys-notice-detail', 'fontSize'), codeFontSize: cs('#sys-notice-code', 'fontSize'),
    inputValue: input ? input.value : null,
    bannerVisible: vis(banner), bannerText: banner.textContent,
    bodyText: doc.body.innerText,
  };
})()`;

async function uiSnapshot(cdp) {
  return uiPanelEval(cdp, UI_PANEL_SNAPSHOT);
}

async function uiWaitPanel(cdp, predicate, label, timeoutMs = 15_000) {
  return waitFor(async () => {
    const snap = await uiSnapshot(cdp);
    if (!snap || snap.error) return null;
    return snap.readyState === 'complete' && predicate(snap) ? snap : null;
  }, timeoutMs, label);
}

async function uiOpenHarness(cdp, harness) {
  await cdp.send('Page.navigate', { url: `${harness.base}/` });
  await waitFor(async () => {
    const ready = await uiEvaluate(cdp, `(() => {
      const f = document.querySelector('#panel');
      try {
        const d = f && f.contentWindow && f.contentWindow.document;
        return Boolean(d && d.readyState === 'complete' && d.querySelector('#sys-badge') && d.querySelector('#sys-notice'));
      } catch { return false; }
    })()`);
    return ready === true;
  }, 15_000, 'panel iframe document');
}

async function uiReloadPanel(cdp) {
  await uiEvaluate(cdp, `(() => {
    const w = document.querySelector('#panel').contentWindow;
    w.__h1h2Old = 1;
    w.location.reload();
    return true;
  })()`);
  await waitFor(async () => {
    try {
      return await uiEvaluate(cdp, `(() => {
        const w = document.querySelector('#panel').contentWindow;
        try { return w.document.readyState === 'complete' && w.__h1h2Old !== 1; } catch { return false; }
      })()`) === true;
    } catch { return false; }
  }, 15_000, 'panel iframe reload');
}

const uiClick = (cdp, selector) => uiPanelEval(cdp, `(() => { const n = doc.querySelector(${JSON.stringify(selector)}); if (!n) return false; n.click(); return true; })()`);
const uiKey = (cdp, key) => uiPanelEval(cdp, `(() => { doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true })); return true; })()`);
const uiVisibilityRefresh = (cdp) => uiPanelEval(cdp, `(() => { doc.dispatchEvent(new win.Event('visibilitychange')); return true; })()`);
const uiStorage = (cdp) => uiEvaluate(cdp, `(() => {
  const out = {};
  const map = window.__harnessStorage;
  if (map) for (const [key, value] of map.entries()) out[key] = value;
  return out;
})()`).then((value) => JSON.parse(JSON.stringify(value ?? {})));

async function uiStartService(name, options = {}) {
  const dataDir = await makeStore(`ui-${name}`);
  const extRoot = options.extRoot || ROOT;
  const service = await startServiceProcess({ extRoot, dataDir, callbackUrl: options.callbackUrl });
  if (options.waitLoadCheck !== false) await waitLoadCheck(service, options.loadCheck || 'ok');
  return { service, dataDir, extRoot };
}

// Shared room-list fixture for the #63 UI checks: one 待我处理 room (a pending
// approval + an agent @user message), one 进行中 room with a user message and
// one 已完成 room whose only ticket is closed.
//
// The returned `storage.seen` marks the closed-ticket room as read; without it
// its own ticket signal message would count as plain unread and the room would
// fall back to 进行中.
async function seedRoomListFixture(service, dataDir) {
  const create = async (name) => {
    const answer = await service.api('POST', '/rooms', { body: { name } });
    assert.equal(answer.status, 200, answer.text);
    return answer.json.room.id;
  };
  const needsId = await create('needs-room');
  const activeId = await create('active-room');
  const doneId = await create('done-room');
  const approval = await service.api('POST', `/rooms/${encodeURIComponent(needsId)}/approvals`, {
    body: { kind: 'approval', title: '发布前确认', body: '确认可以发布。' },
  });
  assert.equal(approval.status, 200, approval.text);
  // Appended directly (there is no agent-post route): an agent @user message
  // makes needs-room 待我处理 and gives it a `dev: …` preview.
  await fs.appendFile(
    path.join(dataDir, 'messages', `${needsId}.jsonl`),
    `${JSON.stringify({
      v: 1,
      id: 'm_fixtureneeds',
      roomId: needsId,
      ts: Date.now(),
      author: { kind: 'agent', handle: 'dev' },
      text: '@user 请看一下这条',
      mentions: ['user'],
    })}\n`,
    'utf8',
  );
  const posted = await service.api('POST', `/rooms/${encodeURIComponent(activeId)}/post`, {
    body: { text: 'active room last message' },
  });
  assert.equal(posted.status, 200, posted.text);
  const created = await service.api('POST', `/rooms/${encodeURIComponent(doneId)}/tickets`, {
    body: { title: 'closed ticket' },
  });
  assert.equal(created.status, 200, created.text);
  const closed = await service.api(
    'PATCH',
    `/rooms/${encodeURIComponent(doneId)}/tickets/${encodeURIComponent(created.json.ticket.id)}`,
    { body: { status: 'done' } },
  );
  assert.equal(closed.status, 200, closed.text);
  const seen = { [doneId]: Number.MAX_SAFE_INTEGER - 1 };
  return { needsId, activeId, doneId, storage: { seen } };
}
function uiBoxAtLeast(rect, width, height, label) {
  assert.ok(rect, `${label}: missing rect`);
  assert.ok(rect.width + 0.6 >= width, `${label}: width ${rect.width} < ${width}`);
  assert.ok(rect.height + 0.6 >= height, `${label}: height ${rect.height} < ${height}`);
}

function uiAssertNoHorizontalOverflow(snap, label) {
  assert.ok(snap.docScrollWidth <= snap.docClientWidth, `${label}: document overflows horizontally (${snap.docScrollWidth} > ${snap.docClientWidth})`);
  assert.ok(snap.stripScrollWidth <= snap.stripClientWidth, `${label}: strip overflows horizontally (${snap.stripScrollWidth} > ${snap.stripClientWidth})`);
}

async function runUiTests() {
  await check('ui: headless Chrome available for the panel harness', () => {
    assert.ok(CHROME_PATH, 'Chrome not found; set CHROME_PATH to run the panel UI checks');
  });
  if (!CHROME_PATH) return;

  const dummy = http.createServer((req, res) => {
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE', message: 'dummy host callback' } }));
  });
  const dummyPort = await listen(dummy);
  const callbackUrl = `http://127.0.0.1:${dummyPort}`;
  const chrome = await uiLaunchChrome(path.join(TMP_ROOT, 'chrome-profile'));
  const cdp = chrome.cdp;
  try {
    await uiViewport(cdp, 1280, 900);

    // ---- A. clean state, H2 plugin-stale, popover, dismissal, restore ----
    await check('ui: clean state is silent; plugin-stale renders verbatim strip/badge/popover; dismiss persists per pair; restore clears', async () => {
      const { service, dataDir } = await uiStartService('h2-plugin', { callbackUrl });
      const harness = await startUiHarness(service.port, uiConfig());
      try {
        await uiOpenHarness(cdp, harness);
        const clean = await uiWaitPanel(cdp, (s) => s.emptyVisible && s.emptyTitle !== 'Loading rooms…', 'clean empty state');
        assert.equal(clean.badgeVisible, false, 'clean state must not show the badge');
        assert.equal(clean.stripVisible, false, 'clean state must not show a strip');
        assert.equal(clean.bodyText.includes('AR_'), false, 'clean state must not expose diagnostic codes');

        // Write plugin telemetry 0.4.0 (running) while package.json stays 0.5.2.
        await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: '0.4.0' }));
        await uiReloadPanel(cdp);
        const s = await uiWaitPanel(cdp, (x) => x.stripVisible, 'plugin-stale strip');
        assert.equal(s.stripRole, 'status');
        assert.equal(s.stripLive, 'polite');
        assert.equal(s.stripAtomic, 'true');
        assert.equal(s.stripLang, 'zh-CN');
        assert.equal(s.stripTone, 'warning');
        assert.equal(s.stripTitle, UI_TEXT.h2PluginTitle);
        assert.equal(s.stripDetail, UI_TEXT.h2PluginDetail('0.4.0', REPO_VERSION));
        assert.equal(s.stripCode, '诊断码：AR_PLUGIN_STALE');
        assert.equal(s.stripGlyph, '↻');
        assert.equal(s.stripIconHidden, 'true');
        assert.equal(s.stripRetryVisible, false, 'H2 must not offer a retry button');
        assert.equal(s.dismissLabel, UI_TEXT.dismissWarning);
        assert.equal(s.dismissTitle, UI_TEXT.dismissWarning);
        assert.equal(s.badgeVisible, true);
        assert.equal(s.badgeGlyph, '↻');
        assert.equal(s.badgeLabel, UI_TEXT.h2PluginBadge);
        assert.equal(s.badgeHaspopup, 'dialog');
        assert.equal(s.badgeExpanded, 'false');
        assert.equal(s.badgeControls, 'sys-popover');
        assert.equal(s.badgeLang, 'zh-CN');
        assert.equal(s.badgeGlyphHidden, 'true');
        assert.equal(s.badgeTone, 'warning');
        assert.equal(s.badgeAfterRoomSelect, true, 'badge must follow room-select');
        assert.equal(s.badgeBeforeReading, true, 'badge must precede Aa');
        assert.equal(s.stripAfterTopbar, true, 'strip must sit directly after topbar');
        assert.equal(s.stripBeforeNewRoomForm, true);
        assert.equal(s.stripBeforeBanner, true);
        assert.equal(s.popoverOpen, false);
        assert.equal(s.bodyText.includes('插件已更新，需重启 OpenCode 生效'), true, 'verbatim H2 sentence missing from the strip');
        uiBoxAtLeast(s.badgeRect, 44, 44, 'badge');
        uiBoxAtLeast(s.dismissRect, 44, 44, 'strip dismiss');
        uiAssertNoHorizontalOverflow(s, 'plugin-stale 1280');

        // Open popover by clicking the badge.
        assert.equal(await uiClick(cdp, '#sys-badge'), true);
        const open = await uiWaitPanel(cdp, (x) => x.popoverOpen, 'popover open');
        assert.equal(open.badgeExpanded, 'true');
        assert.equal(open.popoverRole, 'dialog');
        assert.equal(open.popoverModal, 'false');
        assert.equal(open.popoverLabel, '系统提示');
        assert.equal(open.popoverLang, 'zh-CN');
        assert.equal(open.popoverTabindex, '-1');
        assert.equal(open.popoverKicker, '系统提示');
        assert.equal(open.popoverTitle, UI_TEXT.h2PluginTitle);
        assert.ok(open.popoverBody.includes(UI_TEXT.h2PluginPopoverLine1('0.4.0', REPO_VERSION)), open.popoverBody);
        assert.ok(open.popoverBody.includes(UI_TEXT.h2InstalledLine(REPO_VERSION)), open.popoverBody);
        assert.ok(open.popoverBody.includes('诊断码：AR_PLUGIN_STALE'), open.popoverBody);
        assert.ok(open.popoverBody.includes(UI_TEXT.h2Note), open.popoverBody);
        assert.equal(open.popoverRetryVisible, false, 'H2 popover must not offer retry');
        assert.equal(open.popoverCloseLabel, UI_TEXT.popoverClose);
        assert.equal(open.activeId, 'sys-popover-close', 'popover focus must enter the close button');
        uiBoxAtLeast(open.popoverCloseRect, 44, 44, 'popover close');
        assert.ok(open.popoverRect.left >= -0.5 && open.popoverRect.right <= open.innerWidth + 0.5, `popover outside viewport: ${JSON.stringify(open.popoverRect)}`);
        assert.ok(open.popoverScrollWidth <= open.popoverClientWidth, 'popover overflows horizontally');
        assert.equal(open.titleFontSize, '13px');
        assert.equal(open.detailFontSize, '12px');
        assert.equal(open.codeFontSize, '11px');

        // Esc closes the popover and returns focus to the badge.
        await uiKey(cdp, 'Escape');
        const closed = await uiWaitPanel(cdp, (x) => !x.popoverOpen, 'popover closed by Escape');
        assert.equal(closed.badgeExpanded, 'false');
        assert.equal(closed.activeId, 'sys-badge', 'Escape must return focus to the badge');

        // Close button returns focus to the badge.
        await uiClick(cdp, '#sys-badge');
        await uiWaitPanel(cdp, (x) => x.popoverOpen, 'popover reopen');
        await uiClick(cdp, '#sys-popover-close');
        const closedByBtn = await uiWaitPanel(cdp, (x) => !x.popoverOpen, 'popover closed by button');
        assert.equal(closedByBtn.badgeExpanded, 'false');
        assert.equal(closedByBtn.activeId, 'sys-badge');

        // Outside click closes without stealing focus.
        await uiClick(cdp, '#sys-badge');
        await uiWaitPanel(cdp, (x) => x.popoverOpen, 'popover reopen 2');
        await uiPanelEval(cdp, `(() => { doc.body.dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true })); return true; })()`);
        const closedByOutside = await uiWaitPanel(cdp, (x) => !x.popoverOpen, 'popover closed by outside pointerdown');
        assert.equal(closedByOutside.badgeExpanded, 'false');
        assert.equal(closedByOutside.activeId, 'sys-badge');

        // Dismiss the H2 strip: hides strip, keeps badge, writes the pair key, focuses the badge.
        await uiPanelEval(cdp, `(() => { doc.querySelector('#sys-notice-dismiss').focus(); return true; })()`);
        await uiClick(cdp, '#sys-notice-dismiss');
        const dismissed = await uiWaitPanel(cdp, (x) => !x.stripVisible, 'strip dismissed');
        assert.equal(dismissed.badgeVisible, true, 'badge must stay after dismissal');
        assert.equal(dismissed.activeId, 'sys-badge', 'focus must move to the badge after dismissal');
        await waitFor(async () => {
          const stored = await uiStorage(cdp);
          return stored.ar_sys_notice_dismissed && Object.hasOwn(stored.ar_sys_notice_dismissed, `AR_PLUGIN_STALE|0.4.0>${REPO_VERSION}`);
        }, 5_000, 'dismissal persisted to host storage');

        // Reopen the panel with the same version pair: badge only, no strip.
        await uiReloadPanel(cdp);
        await uiOpenHarnessWait(cdp);
        const reopened = await uiWaitPanel(cdp, (x) => x.badgeVisible && !x.stripVisible && x.emptyTitle !== 'Loading rooms…', 'reopened dismissed panel');
        assert.equal(reopened.stripVisible, false, 'same version pair must stay collapsed after reopen');
        assert.equal(reopened.badgeVisible, true);
        assert.equal(reopened.badgeLabel, UI_TEXT.h2PluginBadge);

        // A different version pair brings the strip back once.
        await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: '0.3.9' }));
        await uiReloadPanel(cdp);
        const newPair = await uiWaitPanel(cdp, (x) => x.stripVisible, 'strip for a new version pair');
        assert.equal(newPair.stripDetail, UI_TEXT.h2PluginDetail('0.3.9', REPO_VERSION));
        const storedNew = await uiStorage(cdp);
        assert.equal(Object.hasOwn(storedNew.ar_sys_notice_dismissed || {}, `AR_PLUGIN_STALE|0.3.9>${REPO_VERSION}`), false, 'old pair key must be pruned');

        // Back to consistent versions: badge and strip disappear, stored keys are cleaned.
        await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: REPO_VERSION }));
        await uiReloadPanel(cdp);
        await uiOpenHarnessWait(cdp);
        const restored = await uiWaitPanel(cdp, (x) => !x.badgeVisible && !x.stripVisible && x.emptyTitle !== 'Loading rooms…', 'restored consistent panel');
        assert.equal(restored.emptyVisible, true);
        assert.equal(restored.bodyText.includes('AR_'), false);
        await waitFor(async () => {
          const stored = await uiStorage(cdp);
          return !stored.ar_sys_notice_dismissed || Object.keys(stored.ar_sys_notice_dismissed).length === 0;
        }, 5_000, 'dismissal keys cleaned after recovery');
      } finally {
        await closeUiHarness(harness);
        await stopServiceProcess(service);
      }
    });

    // ---- B. installed 0.5.2: both-stale, service-stale, H1 precedence ----
    await check('ui: installed 0.5.2 shows both-stale, then service-stale, and H1 wins over H2', async () => {
      const extRoot = await makeServiceExt('ui-042-ext', { version: REPO_VERSION, serviceVersion: '0.4.2' });
      const { service, dataDir } = await uiStartService('both', { callbackUrl, extRoot });
      const harness = await startUiHarness(service.port, uiConfig());
      try {
        await uiOpenHarness(cdp, harness);
        await uiWaitPanel(cdp, (x) => x.emptyTitle !== 'Loading rooms…', 'initial panel');
        await uiViewport(cdp, 1280, 900);

        // Installed 0.5.2, running plugin 0.4.2 + service 0.4.2 -> both stale.
        await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: '0.4.2' }));
        await uiReloadPanel(cdp);
        const both = await uiWaitPanel(cdp, (x) => x.stripVisible, 'both-stale strip');
        assert.equal(both.stripTitle, UI_TEXT.h2PluginTitle);
        assert.equal(both.stripDetail, UI_TEXT.h2BothDetail('0.4.2', REPO_VERSION));
        assert.equal(both.stripCode, '诊断码：AR_PLUGIN_STALE');
        assert.equal(both.stripTone, 'warning');
        assert.equal(both.badgeLabel, UI_TEXT.h2BothBadge);
        assert.equal(both.badgeGlyph, '↻');
        await uiClick(cdp, '#sys-badge');
        const bothPop = await uiWaitPanel(cdp, (x) => x.popoverOpen, 'both-stale popover');
        assert.ok(bothPop.popoverBody.includes(UI_TEXT.h2PluginPopoverLine1('0.4.2', '0.4.2')), bothPop.popoverBody);
        assert.ok(bothPop.popoverBody.includes(UI_TEXT.h2InstalledLine(REPO_VERSION)), bothPop.popoverBody);
        assert.ok(bothPop.popoverBody.includes(UI_TEXT.h2BothExtra), bothPop.popoverBody);
        assert.ok(bothPop.popoverBody.includes('诊断码：AR_PLUGIN_STALE'), bothPop.popoverBody);
        await uiKey(cdp, 'Escape');
        await uiWaitPanel(cdp, (x) => !x.popoverOpen, 'popover closed');

        // Restarted plugin reports 0.5.2; service still 0.4.2 -> service stale only.
        await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: REPO_VERSION }));
        await uiReloadPanel(cdp);
        const stale = await uiWaitPanel(cdp, (x) => x.stripVisible && x.stripTitle === UI_TEXT.h2ServiceTitle, 'service-stale strip');
        assert.equal(stale.stripDetail, UI_TEXT.h2PluginDetail('0.4.2', REPO_VERSION));
        assert.equal(stale.stripCode, '诊断码：AR_SERVICE_STALE');
        assert.equal(stale.badgeLabel, UI_TEXT.h2ServiceBadge);
        assert.equal(stale.badgeGlyph, '↻');
        await uiClick(cdp, '#sys-badge');
        const svcPop = await uiWaitPanel(cdp, (x) => x.popoverOpen, 'service-stale popover');
        assert.ok(svcPop.popoverBody.includes(UI_TEXT.h2ServicePopoverLine('0.4.2')), svcPop.popoverBody);
        assert.ok(svcPop.popoverBody.includes(UI_TEXT.h2InstalledLine(REPO_VERSION)), svcPop.popoverBody);
        assert.ok(svcPop.popoverBody.includes('诊断码：AR_SERVICE_STALE'), svcPop.popoverBody);
        assert.ok(svcPop.popoverBody.includes(UI_TEXT.h2Note), svcPop.popoverBody);
        await uiKey(cdp, 'Escape');
        await uiWaitPanel(cdp, (x) => !x.popoverOpen, 'popover closed 2');

        // Missing plugin telemetry: the service comparison alone still warns.
        await writePluginStatusFile(dataDir, null);
        await uiReloadPanel(cdp);
        const svcOnly = await uiWaitPanel(cdp, (x) => x.stripVisible && x.stripTitle === UI_TEXT.h2ServiceTitle, 'service-stale without plugin telemetry');
        assert.equal(svcOnly.stripCode, '诊断码：AR_SERVICE_STALE');
        assert.equal(svcOnly.bodyText.includes('AR_VERSION_UNKNOWN'), false, 'diagnostics must never surface in the UI');

        // Plugin tools unavailable beats both H2 warnings (H1 > H2).
        await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: '0.4.2', tools: 'unavailable' }));
        await uiReloadPanel(cdp);
        const h1 = await uiWaitPanel(cdp, (x) => x.stripVisible && x.stripTitle === UI_TEXT.h1ToolsTitle, 'H1 tools over H2');
        assert.equal(h1.stripCode, '诊断码：AR_TOOL_UNAVAILABLE');
        assert.equal(h1.stripRole, 'alert');
        assert.equal(h1.badgeGlyph, '!');
        assert.equal(h1.badgeLabel, UI_TEXT.h1ToolsBadge);
        assert.equal(h1.stripRetryVisible, true);
      } finally {
        await closeUiHarness(harness);
        await stopServiceProcess(service);
      }
    });

    // ---- C. H1 tools: retry, dismissal, focus, banner independence ----
    await check('ui: tools-unavailable H1 strip/popover, retry recovery, no persisted dismissal, banner independence', async () => {
      const { service, dataDir } = await uiStartService('h1-tools', { callbackUrl });
      const harness = await startUiHarness(service.port, uiConfig());
      try {
        await uiOpenHarness(cdp, harness);
        await uiWaitPanel(cdp, (x) => x.emptyTitle !== 'Loading rooms…', 'initial panel');
        await uiViewport(cdp, 1280, 900);
        await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: REPO_VERSION, tools: 'unavailable' }));
        await uiReloadPanel(cdp);
        const s = await uiWaitPanel(cdp, (x) => x.stripVisible, 'tools-unavailable strip');
        assert.equal(s.stripRole, 'alert');
        assert.equal(s.stripLive, 'assertive');
        assert.equal(s.stripAtomic, 'true');
        assert.equal(s.stripLang, 'zh-CN');
        assert.equal(s.stripTone, 'error');
        assert.equal(s.stripTitle, UI_TEXT.h1ToolsTitle);
        assert.equal(s.stripDetail, UI_TEXT.h1ToolsDetail);
        assert.equal(s.stripCode, '诊断码：AR_TOOL_UNAVAILABLE');
        assert.equal(s.stripGlyph, '!');
        assert.equal(s.stripRetryVisible, true);
        assert.equal(s.stripRetryText, '重试');
        assert.equal(s.dismissLabel, UI_TEXT.dismissError);
        assert.equal(s.dismissTitle, UI_TEXT.dismissError);
        assert.equal(s.badgeVisible, true);
        assert.equal(s.badgeGlyph, '!');
        assert.equal(s.badgeLabel, UI_TEXT.h1ToolsBadge);
        assert.equal(s.badgeTone, 'error');
        uiBoxAtLeast(s.badgeRect, 44, 44, 'badge');
        uiBoxAtLeast(s.dismissRect, 44, 44, 'dismiss');
        uiBoxAtLeast(s.stripRetryRect, 44, 44, 'strip retry');
        assert.ok(s.stripRetryRect.width >= 48, `retry should be the wider 50px button, got ${s.stripRetryRect.width}`);
        uiAssertNoHorizontalOverflow(s, 'tools H1 1280');

        await uiClick(cdp, '#sys-badge');
        const pop = await uiWaitPanel(cdp, (x) => x.popoverOpen, 'tools popover');
        assert.equal(pop.popoverKicker, '系统错误');
        assert.equal(pop.popoverTitle, UI_TEXT.h1ToolsTitle);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1ToolsBody), pop.popoverBody);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1ToolsStep1), pop.popoverBody);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1ToolsStep2), pop.popoverBody);
        assert.ok(pop.popoverBody.includes('诊断码：AR_TOOL_UNAVAILABLE'), pop.popoverBody);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1Note), pop.popoverBody);
        assert.equal(pop.popoverRetryVisible, true, 'H1 tools popover must offer retry');
        await uiKey(cdp, 'Escape');
        await uiWaitPanel(cdp, (x) => !x.popoverOpen, 'popover closed');

        // Dismiss: strip hides, badge stays, nothing is persisted for H1.
        await uiClick(cdp, '#sys-notice-dismiss');
        const dismissed = await uiWaitPanel(cdp, (x) => !x.stripVisible, 'H1 strip dismissed');
        assert.equal(dismissed.badgeVisible, true);
        assert.equal(dismissed.activeId, 'sys-badge');
        const storedAfterDismiss = await uiStorage(cdp);
        assert.equal('ar_sys_notice_dismissed' in storedAfterDismiss, false, 'H1 dismissal must not be written to host storage');

        // Reload: the H1 strip comes back (not remembered).
        await uiReloadPanel(cdp);
        const again = await uiWaitPanel(cdp, (x) => x.stripVisible, 'H1 strip returns after reload');
        assert.equal(again.stripTitle, UI_TEXT.h1ToolsTitle);

        // Retry while still unavailable: strip stays, no error dialog.
        await uiClick(cdp, '#sys-notice-retry');
        await sleep(700);
        const still = await uiSnapshot(cdp);
        assert.equal(still.stripVisible, true, 'failed retry must keep the strip');
        assert.equal(still.stripTitle, UI_TEXT.h1ToolsTitle);
        assert.equal(still.bannerVisible, false, 'a failed retry must not raise the banner');

        // Recover: focus retry, then telemetry becomes ready and retry succeeds -> strip + badge removed,
        // focus lands on a topbar control rather than <body>.
        await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: REPO_VERSION }));
        await uiPanelEval(cdp, `(() => { doc.querySelector('#sys-notice-retry').focus(); return true; })()`);
        await uiClick(cdp, '#sys-notice-retry');
        await uiOpenHarnessWait(cdp);
        const recovered = await uiWaitPanel(cdp, (x) => !x.stripVisible && !x.badgeVisible, 'H1 tools recovered');
        assert.ok(['room-select', 'mode-local', 'mode-remote', 'reading-size-open', 'new-room', 'topbar-room-name'].includes(recovered.activeId), `focus after recovery went to ${recovered.activeId}`);
        assert.equal(recovered.popoverOpen, false);

        // Banner independence: H2 strip visible; a duplicate room name raises #banner; a successful
        // refreshState (hideBanner) must not clear the strip.
        const created = await service.api('POST', '/rooms', { body: { name: 'h1h2-room' } });
        assert.equal(created.status, 200, created.text);
        await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: '0.4.0' }));
        await uiReloadPanel(cdp);
        await uiWaitPanel(cdp, (x) => x.stripVisible, 'H2 strip before banner test');
        await uiClick(cdp, '#new-room');
        await uiPanelEval(cdp, `(() => {
          const input = doc.querySelector('#new-room-name');
          input.value = 'h1h2-room';
          input.dispatchEvent(new win.Event('input', { bubbles: true }));
          doc.querySelector('#create-room').click();
          return true;
        })()`);
        const withBanner = await uiWaitPanel(cdp, (x) => x.bannerVisible, 'banner raised by duplicate room name');
        assert.equal(withBanner.stripVisible, true, 'strip must stay visible alongside the banner');
        await uiVisibilityRefresh(cdp);
        const afterRefresh = await uiWaitPanel(cdp, (x) => !x.bannerVisible, 'banner cleared by refreshState');
        assert.equal(afterRefresh.stripVisible, true, 'refreshState/hideBanner must not clear the system strip');
        assert.equal(afterRefresh.bannerText, '');
      } finally {
        await closeUiHarness(harness);
        await stopServiceProcess(service);
      }
    });

    // ---- D. H1 service unavailable with existing content, retry, poll recovery ----
    await check('ui: /state failure keeps loaded content and draft, shows AR_SERVICE_UNAVAILABLE strip; retry and polling recover', async () => {
      const { service, dataDir } = await uiStartService('h1-service', { callbackUrl });
      const created = await service.api('POST', '/rooms', { body: { name: 'h1h2-room' } });
      assert.equal(created.status, 200, created.text);
      const roomId = created.json.room.id;
      const posted = await service.api('POST', `/rooms/${encodeURIComponent(roomId)}/post`, { body: { text: 'H1H2 fixture message' } });
      assert.equal(posted.status, 200, posted.text);
      const harness = await startUiHarness(service.port, uiConfig({ roomId }));
      try {
        await uiOpenHarness(cdp, harness);
        const loaded = await uiWaitPanel(cdp, (x) => x.chatVisible && x.bodyText.includes('H1H2 fixture message'), 'chat loaded with message');
        assert.equal(loaded.badgeVisible, false);
        assert.equal(loaded.stripVisible, false);

        // Draft in the composer must survive the failure and the recovery.
        await uiPanelEval(cdp, `(() => {
          const input = doc.querySelector('#input');
          input.value = 'draft-keep-me';
          input.dispatchEvent(new win.Event('input', { bubbles: true }));
          return true;
        })()`);

        // Inject /state HTTP 503 and let the panel refresh.
        harness.control.stateFault = '503';
        await uiVisibilityRefresh(cdp);
        const down = await uiWaitPanel(cdp, (x) => x.stripVisible, 'service-unavailable strip');
        assert.equal(down.stripRole, 'alert');
        assert.equal(down.stripLive, 'assertive');
        assert.equal(down.stripTone, 'error');
        assert.equal(down.stripTitle, UI_TEXT.h1ServiceTitle);
        assert.equal(down.stripDetail, UI_TEXT.h1ServiceDetail);
        assert.equal(down.stripCode, '诊断码：AR_SERVICE_UNAVAILABLE');
        assert.equal(down.stripGlyph, '!');
        assert.equal(down.stripRetryVisible, true);
        assert.equal(down.dismissLabel, UI_TEXT.dismissError);
        assert.equal(down.badgeGlyph, '!');
        assert.equal(down.badgeLabel, UI_TEXT.h1ServiceBadge);
        assert.equal(down.chatVisible, true, 'loaded content must stay visible');
        assert.equal(down.bodyText.includes('H1H2 fixture message'), true, 'message must stay rendered');
        assert.equal(down.inputValue, 'draft-keep-me', 'composer draft must be preserved');
        assert.equal(down.emptyVisible, false);

        await uiClick(cdp, '#sys-badge');
        const pop = await uiWaitPanel(cdp, (x) => x.popoverOpen, 'service-unavailable popover');
        assert.equal(pop.popoverKicker, '系统错误');
        assert.equal(pop.popoverTitle, UI_TEXT.h1ServiceTitle);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1ServiceBody), pop.popoverBody);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1ToolsStep1), pop.popoverBody);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1ServiceStep2), pop.popoverBody);
        assert.ok(pop.popoverBody.includes('诊断码：AR_SERVICE_UNAVAILABLE'), pop.popoverBody);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1Note), pop.popoverBody);
        assert.equal(pop.popoverRetryVisible, true);
        await uiKey(cdp, 'Escape');
        await uiWaitPanel(cdp, (x) => !x.popoverOpen, 'popover closed');

        // Retry still failing keeps the strip; no banner.
        await uiClick(cdp, '#sys-notice-retry');
        await sleep(700);
        const stillDown = await uiSnapshot(cdp);
        assert.equal(stillDown.stripVisible, true);
        assert.equal(stillDown.bannerVisible, false);
        assert.equal(stillDown.inputValue, 'draft-keep-me');

        // Retry once the service answers: strip and badge clear, content and draft remain.
        harness.control.stateFault = null;
        await uiClick(cdp, '#sys-notice-retry');
        const back = await uiWaitPanel(cdp, (x) => !x.stripVisible && !x.badgeVisible, 'service recovered via retry');
        assert.equal(back.chatVisible, true);
        assert.equal(back.bodyText.includes('H1H2 fixture message'), true);
        assert.equal(back.inputValue, 'draft-keep-me', 'draft must survive recovery');

        // Polling recovery: fail again, then clear the fault and wait for the 10s idle poll.
        harness.control.stateFault = '503';
        await uiVisibilityRefresh(cdp);
        await uiWaitPanel(cdp, (x) => x.stripVisible && x.stripCode === '诊断码：AR_SERVICE_UNAVAILABLE', 'strip on second failure');
        harness.control.stateFault = null;
        const polled = await uiWaitPanel(cdp, (x) => !x.stripVisible && !x.badgeVisible, 'polling recovered the panel', 16_000);
        assert.equal(polled.bodyText.includes('H1H2 fixture message'), true);
        assert.equal(polled.inputValue, 'draft-keep-me');
      } finally {
        await closeUiHarness(harness);
        await stopServiceProcess(service);
      }
    });

    // ---- E. H1 boot blocked ----
    await check('ui: initial /state failure shows the Chinese boot-blocked empty state + badge, retry recovers', async () => {
      const { service } = await uiStartService('h1-boot', { callbackUrl });
      const created = await service.api('POST', '/rooms', { body: { name: 'boot-room' } });
      assert.equal(created.status, 200, created.text);
      const harness = await startUiHarness(service.port, uiConfig({ roomId: created.json.room.id }));
      harness.control.stateFault = 'network';
      try {
        await uiOpenHarness(cdp, harness);
        const blocked = await uiWaitPanel(cdp, (x) => x.emptyVisible && x.emptyCodeVisible, 'boot-blocked empty state');
        assert.equal(blocked.emptyTitle, UI_TEXT.h1BootTitle);
        assert.equal(blocked.emptyText, UI_TEXT.h1BootText);
        assert.equal(blocked.emptyCode, '诊断码：AR_SERVICE_UNAVAILABLE');
        assert.equal(blocked.emptyLang, 'zh-CN');
        assert.equal(blocked.emptyRetryVisible, true);
        assert.equal(blocked.emptyRetryText, '重试');
        assert.equal(blocked.roomSelectDisabled, true, 'room select stays disabled while boot is blocked');
        assert.equal(blocked.chatVisible, false);
        assert.equal(blocked.stripVisible, false, 'boot-blocked state must not show a strip');
        assert.equal(blocked.badgeVisible, true);
        assert.equal(blocked.badgeGlyph, '!');
        assert.equal(blocked.badgeLabel, UI_TEXT.h1ServiceBadge);
        assert.equal(blocked.bodyText.includes('Rooms are unavailable'), false, 'old English boot copy must be gone');
        assert.equal(blocked.bodyText.includes('The rooms service did not answer'), false);
        assert.equal(blocked.bodyText.includes('Use Retry above'), false);
        assert.equal(blocked.bodyText.includes('Loading rooms'), false);
        uiBoxAtLeast(blocked.emptyRetryRect, 44, 44, 'empty retry');

        await uiClick(cdp, '#sys-badge');
        const pop = await uiWaitPanel(cdp, (x) => x.popoverOpen, 'boot popover');
        assert.equal(pop.popoverKicker, '系统错误');
        assert.equal(pop.popoverTitle, UI_TEXT.h1ServiceTitle);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1ServiceBody), pop.popoverBody);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1ServiceStep2), pop.popoverBody);
        assert.ok(pop.popoverBody.includes('诊断码：AR_SERVICE_UNAVAILABLE'), pop.popoverBody);
        assert.equal(pop.popoverRetryVisible, true);
        await uiKey(cdp, 'Escape');
        await uiWaitPanel(cdp, (x) => !x.popoverOpen, 'popover closed');

        // Clear the network fault and retry from the empty state.
        harness.control.stateFault = null;
        await uiClick(cdp, '#empty-retry');
        const recovered = await uiWaitPanel(cdp, (x) => x.chatVisible && !x.badgeVisible && !x.stripVisible, 'boot recovered from empty state');
        assert.equal(recovered.emptyVisible, false);
        assert.equal(recovered.roomSelectDisabled, false);
      } finally {
        await closeUiHarness(harness);
        await stopServiceProcess(service);
      }
    });

    // ---- F. H1 plugin load failed (service self-check) ----
    await check('ui: plugin-load-failed strip/popover has no retry and no stored dismissal', async () => {
      const extRoot = await makeServiceExt('ui-load-failed-ext', { version: REPO_VERSION, omitPlugin: true });
      const { service } = await uiStartService('h1-load', { callbackUrl, extRoot, loadCheck: 'failed' });
      const harness = await startUiHarness(service.port, uiConfig());
      try {
        await uiOpenHarness(cdp, harness);
        const s = await uiWaitPanel(cdp, (x) => x.stripVisible, 'load-failed strip');
        assert.equal(s.stripRole, 'alert');
        assert.equal(s.stripLive, 'assertive');
        assert.equal(s.stripTone, 'error');
        assert.equal(s.stripTitle, UI_TEXT.h1LoadTitle);
        assert.equal(s.stripDetail, UI_TEXT.h1LoadDetail);
        assert.equal(s.stripCode, '诊断码：AR_PLUGIN_LOAD_FAILED');
        assert.equal(s.stripGlyph, '!');
        assert.equal(s.stripRetryVisible, false, 'load-failed must not offer a retry button');
        assert.equal(s.badgeGlyph, '!');
        assert.equal(s.badgeLabel, UI_TEXT.h1LoadBadge);
        uiBoxAtLeast(s.dismissRect, 44, 44, 'dismiss');

        await uiClick(cdp, '#sys-badge');
        const pop = await uiWaitPanel(cdp, (x) => x.popoverOpen, 'load-failed popover');
        assert.equal(pop.popoverKicker, '系统错误');
        assert.equal(pop.popoverTitle, UI_TEXT.h1LoadTitle);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1LoadBody), pop.popoverBody);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1LoadStep1), pop.popoverBody);
        assert.ok(pop.popoverBody.includes(UI_TEXT.h1LoadStep2), pop.popoverBody);
        assert.ok(pop.popoverBody.includes('诊断码：AR_PLUGIN_LOAD_FAILED'), pop.popoverBody);
        assert.equal(pop.popoverRetryVisible, false, 'load-failed popover must not offer retry');
        await uiKey(cdp, 'Escape');
        await uiWaitPanel(cdp, (x) => !x.popoverOpen, 'popover closed');

        await uiClick(cdp, '#sys-notice-dismiss');
        const dismissed = await uiWaitPanel(cdp, (x) => !x.stripVisible, 'load-failed strip dismissed');
        assert.equal(dismissed.badgeVisible, true);
        assert.equal(dismissed.activeId, 'sys-badge');
        const stored = await uiStorage(cdp);
        assert.equal('ar_sys_notice_dismissed' in stored, false);
      } finally {
        await closeUiHarness(harness);
        await stopServiceProcess(service);
      }
    });

    // ---- F2. B1/B2/M1/M3/M4 room rows, aria-current, topbar order, filter grid ----
    await check('ui: room rows show 76px height + time + preview, aria-current on the current room only, a name-first topbar and a 2x2 filter grid', async () => {
      const { service, dataDir } = await uiStartService('roomlist', { callbackUrl });
      const fixture = await seedRoomListFixture(service, dataDir);
      const { needsId, activeId, doneId } = fixture;
      const harness = await startUiHarness(service.port, uiConfig({ roomId: activeId, storage: fixture.storage }));
      try {
        await uiViewport(cdp, 1280, 900);
        await uiOpenHarness(cdp, harness);
        // 已完成 starts collapsed, so only the 待我处理 and 进行中 rows render.
        const collapsed = await uiWaitPanel(
          cdp,
          (x) => x.roomRows.length === 2 && x.roomRows.every((row) => row.time && row.preview),
          'two room rows with time and preview',
        );
        assert.deepEqual(
          collapsed.roomRows.map((row) => row.id).sort(),
          [needsId, activeId].sort(),
          'the collapsed view must show 待我处理 + 进行中 only',
        );
        assert.equal(collapsed.roomGroupToggles.length, 1, 'only 已完成 is collapsible');
        assert.equal(collapsed.roomGroupToggles[0].tone, 'done');
        assert.equal(collapsed.roomGroupToggles[0].expanded, 'false');
        // Expand 已完成 so the third group renders. The sidebar copy is queried
        // explicitly: the drawer copy sits earlier in the DOM and is hidden.
        await uiPanelEval(cdp, `(() => {
          const toggle = doc.querySelector('.room-sidebar .room-group-toggle');
          toggle.focus({ preventScroll: true });
          toggle.click();
          return true;
        })()`);
        const s = await uiWaitPanel(cdp, (x) => x.roomRows.length === 3, 'three room rows');
        const rowOf = (id) => s.roomRows.find((row) => row.id === id);
        const activeRow = rowOf(activeId);
        const needsRow = rowOf(needsId);
        const doneRow = rowOf(doneId);
        assert.ok(activeRow && needsRow && doneRow, 'a fixture room row is missing');
        // B1: 76px rows, a right-hand time and a single preview line each.
        for (const row of s.roomRows) {
          assert.ok(row.rect.height + 0.6 >= 76, `row ${row.id} height ${row.rect.height} < 76`);
          assert.ok(row.rect.width > 0, `row ${row.id} has no width`);
          assert.ok(row.time && row.time.length > 0, `row ${row.id} missing time`);
          assert.ok(row.preview && row.preview.length > 0, `row ${row.id} missing preview`);
        }
        // Row 3 preview is `作者handle: 文本`, derived from /state room.lastMessage.
        assert.equal(activeRow.preview, 'you: active room last message');
        assert.equal(needsRow.preview, 'dev: @user 请看一下这条');
        assert.match(doneRow.preview, /^rooms: .*closed ticket/, `done preview ${doneRow.preview}`);
        // Row 1 time: today HH:MM for these fresh messages.
        for (const row of [activeRow, needsRow, doneRow]) {
          assert.match(row.time, /^\d{2}:\d{2}$/, `row ${row.id} time ${row.time}`);
        }
        // B2: aria-current exists on every row and is true only for the open room.
        for (const row of s.roomRows) {
          assert.ok(row.ariaCurrent === 'true' || row.ariaCurrent === 'false', `row ${row.id} aria-current ${row.ariaCurrent}`);
          assert.equal(row.selected, row.id === activeId, `row ${row.id} selected class`);
          assert.equal(row.ariaCurrent === 'true', row.id === activeId, `row ${row.id} aria-current must follow the open room`);
        }
        // B2 visuals: the selected row gets the elevated background, a visible
        // border and the primary bar; the 待我处理 row keeps a transparent
        // background plus the warning bar (Minor 6: no tint on @我 rows).
        const bars = await uiPanelEval(cdp, `(() => {
          const rows = Array.from(doc.querySelectorAll('.room-sidebar .room-row'));
          const styleOf = (id) => {
            const node = rows.find((row) => row.dataset.roomId === id);
            if (!node) return null;
            const st = win.getComputedStyle(node);
            return { boxShadow: st.boxShadow, background: st.backgroundColor, border: st.borderTopColor };
          };
          return { selected: styleOf(${JSON.stringify(activeId)}), needs: styleOf(${JSON.stringify(needsId)}) };
        })()`);
        assert.ok(bars.selected && bars.needs, 'missing row styles');
        assert.match(bars.selected.boxShadow, /inset/);
        assert.match(bars.needs.boxShadow, /inset/);
        assert.notEqual(bars.selected.boxShadow, bars.needs.boxShadow, 'the selected row must override the warning bar');
        assert.notEqual(bars.selected.background, 'rgba(0, 0, 0, 0)', 'the selected row needs the elevated background');
        assert.equal(bars.needs.background, 'rgba(0, 0, 0, 0)', 'no tint behind 待我处理 rows');
        assert.notEqual(bars.selected.border, 'rgba(0, 0, 0, 0)', 'the selected row needs a visible border');
        // M1: on wide screens the room name + badge lead the topbar.
        assert.equal(s.topbarCurrentVisible, true);
        assert.equal(s.topbarRoomFirstNameOrder.currentIsFirst, true);
        assert.equal(s.drawerToggleVisible, false);
        // M1 (the 902px gate case): the room name must own the far left of the
        // topbar, ahead of Aa and the system badge, not be pushed to the right.
        await uiViewport(cdp, 902, 900);
        const mid = await uiWaitPanel(cdp, (x) => Math.abs(x.innerWidth - 902) < 1, 'topbar at 902');
        const midOrder = await uiPanelEval(cdp, `(() => {
          const bar = doc.querySelector('.topbar');
          const current = bar.querySelector('.topbar-room-current');
          const reading = bar.querySelector('#reading-size-open');
          const badge = bar.querySelector('#sys-badge');
          const roomName = bar.querySelector('.topbar-room-name');
          const r = (n) => (n ? n.getBoundingClientRect() : null);
          const cur = r(current);
          const rd = r(reading);
          const bd = r(badge);
          const nm = r(roomName);
          return cur && rd && bd && nm
            ? { currentLeft: cur.left, readingLeft: rd.left, badgeLeft: bd.left, nameLeft: nm.left, currentRight: cur.right, readingRight: rd.right }
            : null;
        })()`);
        assert.ok(midOrder, 'missing topbar nodes at 902');
        assert.ok(
          midOrder.currentLeft <= midOrder.nameLeft + 0.5,
          `the room name must be at the left edge of its container (${midOrder.nameLeft} vs ${midOrder.currentLeft})`,
        );
        assert.ok(midOrder.currentLeft < midOrder.readingLeft || midOrder.currentLeft < midOrder.badgeLeft,
          `the room name container must lead on the left (current ${midOrder.currentLeft}, Aa ${midOrder.readingLeft}, badge ${midOrder.badgeLeft})`);
        uiAssertNoHorizontalOverflow(mid, 'room list 902');
        await uiViewport(cdp, 1280, 900);
        await uiWaitPanel(cdp, (x) => Math.abs(x.innerWidth - 1280) < 1, 'topbar back at 1280');
        // M3: the 240px sidebar lays the four filters out as a 2x2 grid.
        assert.equal(s.roomFilterChips.length, 4);
        assert.deepEqual(s.roomFilterChips.map((chip) => chip.filter), ['all', 'needs-you', 'active', 'done']);
        assert.deepEqual(s.roomFilterChips.map((chip) => chip.pressed), ['true', 'false', 'false', 'false']);
        const chipTops = [...new Set(s.roomFilterChips.map((chip) => chip.top))];
        assert.equal(chipTops.length, 2, `filters must occupy two rows, got tops ${chipTops.join(',')}`);
        // M4: the 待我处理 badge and the 待批 N chip must read the text-safe
        // --oc-warning-text token. Overriding it with a distinct value proves
        // which token the computed colour follows (the harness theme sets both
        // warning tokens to the same colour, so a colour compare cannot).
        const warning = await uiPanelEval(cdp, `(() => {
          const read = () => {
            const badge = doc.querySelector('.room-sidebar .room-badge[data-tone="warning"]');
            const chip = doc.querySelector('.room-sidebar .room-chip[data-tone="warning"]');
            return {
              badge: badge ? win.getComputedStyle(badge).color : null,
              chip: chip ? win.getComputedStyle(chip).color : null,
            };
          };
          const root = doc.documentElement;
          const saved = root.style.getPropertyValue('--oc-warning-text');
          const before = read();
          root.style.setProperty('--oc-warning-text', 'rgb(1, 2, 3)');
          const withToken = read();
          if (saved) root.style.setProperty('--oc-warning-text', saved);
          else root.style.removeProperty('--oc-warning-text');
          return { before, withToken };
        })()`);
        assert.ok(warning.before.badge, 'missing the 待我处理 badge');
        assert.ok(warning.before.chip, 'missing the 待批 N chip');
        assert.equal(warning.before.badge, warning.before.chip, 'badge and chip must share one text colour');
        assert.equal(warning.withToken.badge, 'rgb(1, 2, 3)', 'the 待我处理 badge must follow --oc-warning-text');
        assert.equal(warning.withToken.chip, 'rgb(1, 2, 3)', 'the 待批 N chip must follow --oc-warning-text');
        uiAssertNoHorizontalOverflow(s, 'room list 1280');
      } finally {
        await closeUiHarness(harness);
        await stopServiceProcess(service);
      }
    });

    // ---- F3. M5 focus keys, M6 roving navigation and the M2 narrow switch ----
    await check('ui: focus survives a delayed /tickets rebuild (row, group toggle, filter chip), arrows move between rows and the narrow switch holds room + @我', async () => {
      const { service, dataDir } = await uiStartService('roomlist-focus', { callbackUrl });
      const fixture = await seedRoomListFixture(service, dataDir);
      const { needsId, activeId } = fixture;
      const harness = await startUiHarness(service.port, uiConfig({ roomId: activeId, storage: fixture.storage }));
      try {
        await uiViewport(cdp, 1280, 900);
        // Delay every per-room /tickets answer so its rebuild is guaranteed to
        // land after the user has focused something.
        harness.control.ticketsDelayMs = 700;
        await uiOpenHarness(cdp, harness);
        await uiWaitPanel(cdp, (x) => x.roomRows.length === 2, 'rows for the focus test');

        // M5 (row key): focus the open room's row, change /state, then let the
        // delayed /tickets answer rebuild the list; focus stays on that row and
        // activeElement never falls back to <body>.
        const rowFocused = await uiPanelEval(cdp, `(() => {
          const row = doc.querySelector('.room-sidebar .room-row[data-room-id=' + JSON.stringify(${JSON.stringify(activeId)}) + ']');
          if (!row) return false;
          row.focus({ preventScroll: true });
          return doc.activeElement === row;
        })()`);
        assert.equal(rowFocused, true, 'the room row could not be focused');
        const focused = await uiSnapshot(cdp);
        assert.equal(focused.activeIsBody, false);
        assert.equal(focused.roomActiveRowId, activeId);
        const pushed = await service.api('POST', `/rooms/${encodeURIComponent(needsId)}/post`, { body: { text: '重建期间的新消息' } });
        assert.equal(pushed.status, 200, pushed.text);
        await uiVisibilityRefresh(cdp);
        await uiWaitPanel(
          cdp,
          (x) => x.roomRows.some((row) => row.id === needsId && row.preview === 'you: 重建期间的新消息'),
          'list rebuilt from /state',
        );
        // Wait past the delayed /tickets answer so its own rebuild happens too.
        await sleep(1_200);
        const afterBackfill = await uiSnapshot(cdp);
        assert.equal(afterBackfill.activeIsBody, false, 'activeElement fell back to <body> after the delayed /tickets rebuild');
        assert.equal(afterBackfill.activeTag, 'BUTTON');
        assert.equal(
          afterBackfill.roomActiveRowId,
          activeId,
          `focus moved off the row (activeClass=${afterBackfill.activeClass})`,
        );

        // M5 (group key): expand 已完成 by activating its toggle; the rebuilt
        // toggle must keep focus and the rows must grow to three.
        const expanded = await uiPanelEval(cdp, `(() => {
          const toggle = doc.querySelector('.room-sidebar .room-group-toggle');
          if (!toggle) return false;
          toggle.focus({ preventScroll: true });
          toggle.click();
          return true;
        })()`);
        assert.equal(expanded, true, 'the 已完成 toggle is missing');
        const afterToggle = await uiWaitPanel(cdp, (x) => x.roomRows.length === 3, '已完成 expanded');
        assert.equal(afterToggle.activeIsBody, false, 'expanding 已完成 dropped focus to <body>');
        assert.equal(
          afterToggle.roomActiveGroupTone,
          'done',
          `the group toggle lost focus (activeClass=${afterToggle.activeClass})`,
        );
        assert.equal(afterToggle.roomGroupToggles[0].expanded, 'true');

        // M5 (filter key): focus 待我处理, activate it, and the rebuilt chip keeps
        // focus while the list narrows to that single room. Selectors are scoped
        // to the sidebar: the drawer holds an identical, hidden chip list.
        await uiPanelEval(cdp, `(() => {
          const chip = doc.querySelector('.room-sidebar .room-filter-chip[data-filter="needs-you"]');
          if (!chip) return false;
          chip.focus({ preventScroll: true });
          chip.click();
          return true;
        })()`);
        const filtered = await uiSnapshot(cdp);
        assert.equal(filtered.activeIsBody, false, 'filtering dropped focus to <body>');
        assert.equal(filtered.roomActiveFilter, 'needs-you', 'the filter chip lost focus');
        assert.equal(filtered.roomRows.length, 1, 'the 待我处理 filter must show exactly one room');
        await uiClick(cdp, '.room-sidebar .room-filter-chip[data-filter="all"]');
        await uiWaitPanel(cdp, (x) => x.roomRows.length === 3, 'all rooms after the filter reset');

        // M6: ArrowDown/ArrowUp move and clamp, Home/End jump. Enter and Space
        // stay native <button> activation and must not move focus.
        const nav = await uiPanelEval(cdp, `(() => {
          const rows = Array.from(doc.querySelectorAll('.room-sidebar .room-row'));
          const idOf = () => (doc.activeElement && doc.activeElement.dataset ? doc.activeElement.dataset.roomId ?? null : null);
          const press = (key) => doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
          rows[0].focus({ preventScroll: true });
          const seen = [idOf()];
          press('ArrowDown'); seen.push(idOf());
          press('ArrowDown'); seen.push(idOf());
          press('ArrowDown'); seen.push(idOf());
          press('End'); seen.push(idOf());
          press('Home'); seen.push(idOf());
          press('ArrowUp'); seen.push(idOf());
          press('Enter'); seen.push(idOf());
          press(' '); seen.push(idOf());
          return { order: rows.map((row) => row.dataset.roomId), seen };
        })()`);
        assert.equal(nav.order.length, 3);
        assert.equal(nav.seen[0], nav.order[0], 'initial focus');
        assert.equal(nav.seen[1], nav.order[1], 'ArrowDown must move to the next row');
        assert.equal(nav.seen[2], nav.order[2], 'ArrowDown must reach the last row');
        assert.equal(nav.seen[3], nav.order[2], 'ArrowDown must clamp at the last row');
        assert.equal(nav.seen[4], nav.order[2], 'End must clamp at the last row');
        assert.equal(nav.seen[5], nav.order[0], 'Home must jump to the first row');
        assert.equal(nav.seen[6], nav.order[0], 'ArrowUp must clamp at the first row');
        assert.equal(nav.seen[7], nav.order[0], 'Enter must not move focus');
        assert.equal(nav.seen[8], nav.order[0], 'Space must not move focus');

        // M2 + M5(dialog): at 480 one flex:1 switch carries the room name, the
        // status badge, @我 N and ▾; picking a drawer row lands focus on it.
        harness.control.ticketsDelayMs = 0;
        await uiViewport(cdp, 480, 900);
        const narrow = await uiWaitPanel(
          cdp,
          (x) => Math.abs(x.innerWidth - 480) < 1 && x.drawerToggleVisible,
          'narrow room switch',
        );
        assert.equal(narrow.topbarCurrentVisible, false, 'the plain name span must be hidden at 480');
        uiBoxAtLeast(narrow.drawerToggleRect, 44, 44, 'narrow room switch');
        assert.match(narrow.drawerToggleText || '', /#active-room/);
        assert.equal(narrow.drawerToggleBadgeText, '进行中', 'the switch must show the current status badge');
        assert.match(narrow.drawerToggleText || '', /▾/);
        assert.equal(narrow.drawerToggleMentionHidden, false);
        assert.match(narrow.drawerToggleMention || '', /^@我 1$/);
        assert.match(narrow.drawerToggleLabel || '', /打开房间列表，1 个房间有未读提及/);
        await uiClick(cdp, '.room-drawer-toggle');
        await uiWaitPanel(cdp, (x) => x.roomDrawerVisible, 'room drawer opened');
        const landed = await uiPanelEval(cdp, `(() => {
          const row = doc.querySelector('.room-drawer .room-row[data-room-id=' + JSON.stringify(${JSON.stringify(needsId)}) + ']');
          if (!row) return 'missing-row';
          row.focus({ preventScroll: true });
          row.click();
          const active = doc.activeElement;
          if (!active) return 'none';
          if (active === doc.body) return 'body';
          if (active.classList && active.classList.contains('room-drawer-toggle')) return 'toggle';
          if (active.id === 'topbar-room-name') return 'room-name';
          return active.tagName;
        })()`);
        assert.equal(landed, 'toggle', `drawer selection landed on ${landed}`);
        const closed = await uiWaitPanel(
          cdp,
          (x) => !x.roomDrawerVisible && x.drawerToggleLabel === '打开房间列表',
          'drawer closed with focus back on the switch',
        );
        assert.equal(closed.activeIsBody, false, 'closing the drawer dropped focus to <body>');
        assert.match(closed.drawerToggleText || '', /#needs-room/);
        // M3 (drawer half): the 320px drawer keeps one row of four chips.
        await uiClick(cdp, '.room-drawer-toggle');
        const opened = await uiWaitPanel(cdp, (x) => x.roomDrawerVisible, 'drawer reopened for the chip row');
        assert.ok(opened.roomDrawerRect.width <= 320.5, `drawer width ${opened.roomDrawerRect.width} > 320`);
        assert.equal(opened.roomDrawerFilterTops.length, 4);
        assert.equal(
          new Set(opened.roomDrawerFilterTops).size,
          1,
          `the drawer must keep one row of four chips, got tops ${opened.roomDrawerFilterTops.join(',')}`,
        );
      } finally {
        await closeUiHarness(harness);
        await stopServiceProcess(service);
      }
    });

    // ---- G. 480 / 1280 geometry and reading sizes ----
    await check('ui: 480/1280 geometry, touch targets, fixed chrome fonts across reading sizes', async () => {
      const { service, dataDir } = await uiStartService('geometry', { callbackUrl });
      const harness = await startUiHarness(service.port, uiConfig());
      try {
        await uiOpenHarness(cdp, harness);
        await uiWaitPanel(cdp, (x) => x.emptyTitle !== 'Loading rooms…', 'initial panel');
        await writePluginStatusFile(dataDir, nowStatus({ runtimeVersion: REPO_VERSION, tools: 'unavailable' }));
        await uiReloadPanel(cdp);

        for (const [width, height] of [[480, 900], [1280, 900]]) {
          await uiViewport(cdp, width, height);
          const s = await uiWaitPanel(cdp, (x) => x.stripVisible && Math.abs(x.innerWidth - width) < 1, `H1 tools at ${width}`);
          uiAssertNoHorizontalOverflow(s, `H1 tools ${width}`);
          if (width > 700) {
            // Desktop sidebar reserves 240px; the strip must start beside it.
            assert.ok(s.sidebarRect && Math.abs(s.sidebarRect.right - 240) <= 0.5, `sidebar right ${s.sidebarRect && s.sidebarRect.right} (expected ~240)`);
            assert.ok(s.stripRect.left >= 239.5, `strip left ${s.stripRect.left} overlaps the 240px sidebar`);
            assert.ok(s.stripRect.left >= s.sidebarRect.right - 0.5, `strip left ${s.stripRect.left} < sidebar right ${s.sidebarRect.right}`);
            assert.ok(Math.abs(s.stripRect.width - (width - 240)) <= 1, `strip width ${s.stripRect.width} != viewport - 240 (${width - 240})`);
          } else {
            // Narrow viewport has no sidebar: strip stays full width under the topbar.
            assert.ok(s.stripRect.left <= 0.5, `strip left ${s.stripRect.left} != 0`);
            assert.ok(Math.abs(s.stripRect.width - width) <= 1, `strip width ${s.stripRect.width} != viewport ${width}`);
          }
          assert.ok(s.topbarRect.height >= 60 && s.topbarRect.height <= 62, `topbar height ${s.topbarRect.height} (expected ~61)`);
          uiBoxAtLeast(s.badgeRect, 44, 44, `badge ${width}`);
          uiBoxAtLeast(s.dismissRect, 44, 44, `dismiss ${width}`);
          uiBoxAtLeast(s.stripRetryRect, 44, 44, `retry ${width}`);
          assert.equal(s.badgeAfterRoomSelect, true);
          assert.equal(s.badgeBeforeReading, true);
          await uiClick(cdp, '#sys-badge');
          const open = await uiWaitPanel(cdp, (x) => x.popoverOpen, `popover ${width}`);
          assert.ok(open.popoverRect.left >= -0.5 && open.popoverRect.right <= width + 0.5, `${width}: popover horizontal bounds ${JSON.stringify(open.popoverRect)}`);
          assert.ok(open.popoverRect.top >= 0 && open.popoverRect.bottom <= height + 0.5, `${width}: popover vertical bounds ${JSON.stringify(open.popoverRect)}`);
          assert.ok(open.popoverRect.width <= Math.min(360, width - 16) + 1, `${width}: popover width ${open.popoverRect.width}`);
          assert.ok(Math.abs(open.popoverRect.right - (width - 8)) <= 1.5, `${width}: popover right ${open.popoverRect.right}`);
          assert.ok(open.popoverScrollWidth <= open.popoverClientWidth, `${width}: popover overflows horizontally`);
          uiBoxAtLeast(open.popoverCloseRect, 44, 44, `popover close ${width}`);
          uiAssertNoHorizontalOverflow(open, `H1 popover ${width}`);
          await uiKey(cdp, 'Escape');
          await uiWaitPanel(cdp, (x) => !x.popoverOpen, `popover closed ${width}`);
        }

        // H2 both-stale at 480 must wrap without horizontal overflow.
        const extRoot = await makeServiceExt('ui-geo-042-ext', { version: REPO_VERSION, serviceVersion: '0.4.2' });
        const other = await uiStartService('geometry-both', { callbackUrl, extRoot });
        const harness2 = await startUiHarness(other.service.port, uiConfig());
        try {
          await writePluginStatusFile(other.dataDir, nowStatus({ runtimeVersion: '0.4.2' }));
          await uiViewport(cdp, 480, 900);
          await uiOpenHarness(cdp, harness2);
          const both = await uiWaitPanel(cdp, (x) => x.stripVisible && x.stripTitle === UI_TEXT.h2PluginTitle, 'both-stale at 480');
          uiAssertNoHorizontalOverflow(both, 'both-stale 480');
          assert.ok(Math.abs(both.stripRect.width - 480) <= 1);
          assert.equal(both.titleFontSize, '13px');
          assert.equal(both.detailFontSize, '12px');
          assert.equal(both.codeFontSize, '11px');

          // Reading sizes: chrome stays fixed px.
          for (const size of ['standard', 'large', 'xlarge']) {
            await uiEvaluate(cdp, `(() => { window.__harnessStorage.set('ar_reading_size', ${JSON.stringify(size)}); return true; })()`);
            await uiReloadPanel(cdp);
            const sized = await uiWaitPanel(cdp, (x) => x.stripVisible, `strip at reading size ${size}`);
            assert.equal(sized.titleFontSize, '13px', `${size}: title font`);
            assert.equal(sized.detailFontSize, '12px', `${size}: detail font`);
            assert.equal(sized.codeFontSize, '11px', `${size}: code font`);
            uiBoxAtLeast(sized.badgeRect, 44, 44, `badge at ${size}`);
            uiAssertNoHorizontalOverflow(sized, `reading size ${size}`);
            const appSize = await uiPanelEval(cdp, `(() => doc.querySelector('.app').getAttribute('data-reading-size'))()`);
            assert.equal(appSize, size, 'panel did not apply the reading size class');
          }
        } finally {
          await closeUiHarness(harness2);
          await stopServiceProcess(other.service);
        }
      } finally {
        await closeUiHarness(harness);
        await stopServiceProcess(service);
      }
    });
  } finally {
    await stopChild(chrome.child);
    dummy.closeAllConnections?.();
    await new Promise((resolve) => dummy.close(() => resolve()));
  }
}

// After a reload the old "Loading rooms…" copy may flash; wait until boot settled.
async function uiOpenHarnessWait(cdp) {
  await waitFor(async () => {
    try {
      const s = await uiSnapshot(cdp);
      if (!s || s.error) return false;
      return s.readyState === 'complete' && (s.emptyTitle !== 'Loading rooms…' || s.chatVisible);
    } catch { return false; }
  }, 15_000, 'panel boot settled');
}

// ===========================================================================
// main
// ===========================================================================

async function main() {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
  await fs.mkdir(TMP_ROOT, { recursive: true });
  runnerPath = path.join(TMP_ROOT, 'plugin-runner.mjs');
  await fs.writeFile(runnerPath, RUNNER_SOURCE, 'utf8');
  try {
    await runShared();
    await runPluginTests();
    if (typeof runServiceTests === 'function') await runServiceTests();
    if (typeof runUiTests === 'function') await runUiTests();
  } finally {
    if (failures === 0) await fs.rm(TMP_ROOT, { recursive: true, force: true }).catch(() => undefined);
    else console.log(`\nTemp dir kept for inspection: ${TMP_ROOT}`);
  }
  console.log(`\n${checks.length} checks, ${failures} failed`);
  // Exit explicitly: the test keeps a few long-lived child processes and
  // servers around for speed, and some may hold handles open after the run.
  process.exit(failures ? 1 : 0);
}

await main();
