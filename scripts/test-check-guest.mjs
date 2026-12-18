#!/usr/bin/env node
// Verifies scripts/check-guest.ts really loads plugin/index.js from an
// isolated copy of the 11 installed runtime files.
//
//   node scripts/test-check-guest.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checker = path.join(repoRoot, 'scripts', 'check-guest.ts');
const RUNTIME_FILES = [
  'package.json',
  'README.md',
  'panel/index.html',
  'panel/main.css',
  'panel/main.js',
  'plugin/index.js',
  'plugin/package.json',
  'service/main.js',
  'shared/hub-capability.js',
  'shared/message-file-lock.js',
  'shared/session-id-text.js',
];

const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-check-guest-test-'));
let fixtureCount = 0;

async function makeFixture(mutate) {
  fixtureCount += 1;
  const root = path.join(workRoot, `fixture-${fixtureCount}`);
  for (const file of RUNTIME_FILES) {
    const target = path.join(root, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(repoRoot, file), target);
  }
  if (mutate) await mutate(root);
  return root;
}

function runChecker(root, env = {}) {
  const result = spawnSync(process.execPath, [checker, root], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

async function listFiles(root) {
  const files = [];
  async function walk(dir, rel) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(full, next);
      else files.push(next);
    }
  }
  await walk(root, '');
  return files;
}

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    checks.push({ name, ok: false, error });
    console.log(`FAIL  ${name}`);
    const message = error instanceof Error ? error.message : String(error);
    for (const line of message.split('\n').slice(0, 16)) console.log(`      ${line}`);
  }
}

let canary;

try {
  await check('full 11-file runtime fixture loads plugin and keeps the success output', async () => {
    const root = await makeFixture();
    canary = path.join(workRoot, 'canary');
    const canaryData = path.join(canary, 'data');
    await fs.mkdir(canaryData, { recursive: true });
    await fs.writeFile(path.join(canaryData, 'config.json'), '{ not json', 'utf8');
    const beforeFixture = await listFiles(root);
    const beforeCanary = await listFiles(canary);

    const result = runChecker(root, {
      OPENCHAMBER_AGENT_ROOMS_DIR: canaryData,
      HOME: path.join(canary, 'home'),
      USERPROFILE: path.join(canary, 'home'),
      XDG_CONFIG_HOME: path.join(canary, 'xdg'),
      APPDATA: path.join(canary, 'appdata'),
    });

    assert.equal(result.status, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
    assert.equal(result.stderr, '', `unexpected stderr:\n${result.stderr}`);
    assert.match(result.stdout, /^Package is ready to add in Settings .+Extensions\.\r?\n$/);
    assert.deepEqual(await listFiles(root), beforeFixture, 'checker must not add or remove fixture files');
    assert.deepEqual(await listFiles(canary), beforeCanary, 'checker must not use the caller data dir');
  });

  for (const missing of [
    'shared/message-file-lock.js',
    'shared/session-id-text.js',
    'shared/hub-capability.js',
  ]) {
    await check(`missing ${missing} fails plugin load with a clear error`, async () => {
      const root = await makeFixture(async (dir) => {
        await fs.rm(path.join(dir, missing));
      });
      const result = runChecker(root);
      assert.equal(result.status, 1, `expected exit 1, got ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      assert.equal(result.stdout, '', `failure should not print the success line:\n${result.stdout}`);
      assert.ok(result.stderr.includes('plugin/index.js failed to load from the 11-file install fixture'), result.stderr);
      assert.ok(result.stderr.includes('ERR_MODULE_NOT_FOUND'), result.stderr);
      assert.ok(result.stderr.includes(path.basename(missing)), result.stderr);
    });
  }

  await check('missing plugin entry fails clearly', async () => {
    const root = await makeFixture(async (dir) => {
      await fs.rm(path.join(dir, 'plugin', 'index.js'));
    });
    const result = runChecker(root);
    assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.includes('plugin/index.js is missing.'), result.stderr);
  });

  await check('relative import outside the 11-file install mapping fails', async () => {
    const root = await makeFixture(async (dir) => {
      const entry = path.join(dir, 'plugin', 'index.js');
      const code = await fs.readFile(entry, 'utf8');
      await fs.writeFile(entry, `import '../shared/leader-status.ts';\n${code}`, 'utf8');
    });
    const result = runChecker(root);
    assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.ok(result.stderr.includes('plugin/index.js failed to load from the 11-file install fixture'), result.stderr);
    assert.ok(result.stderr.includes('ERR_MODULE_NOT_FOUND'), result.stderr);
    assert.ok(result.stderr.includes('leader-status.ts'), result.stderr);
  });

  await check('plugin entry without a default setup export fails', async () => {
    const root = await makeFixture(async (dir) => {
      await fs.writeFile(path.join(dir, 'plugin', 'index.js'), 'export default {};\n', 'utf8');
    });
    const result = runChecker(root);
    assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.ok(result.stderr.includes('default export has no setup() function'), result.stderr);
  });
} finally {
  if (checks.some((entry) => !entry.ok)) {
    console.log(`\nKept for inspection: ${workRoot}`);
  } else {
    await fs.rm(workRoot, { recursive: true, force: true });
  }
}

const failures = checks.filter((entry) => !entry.ok);
console.log(`\n${checks.length - failures.length}/${checks.length} checks passed, ${failures.length} failed.`);
process.exitCode = failures.length ? 1 : 0;
