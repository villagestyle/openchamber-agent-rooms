#!/usr/bin/env node
// Dedicated suite for the local Markdown export:
//   - shared/doc-export.ts filename rules (v0.5.3 oracle + 19 samples + reserved names)
//   - service/doc-export.ts byte-exact disk writes, collisions, cleanup, path safety
//   - the real POST /docs/export route (temp-built service, temp HOME/Downloads)
//
// Every write goes to a fresh throwaway directory. The real user Downloads
// folder is never touched: the spawned service gets USERPROFILE/HOME pointing
// at a temp folder, verified by a probe child before any route request.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { docExportFilename } from '../shared/doc-export.ts';
import {
  DocExportError,
  assertSafeDocExportName,
  defaultDocExportDownloadsDir,
  docExportCollisionName,
  resolveDocExportTarget,
  saveDocExport,
} from '../service/doc-export.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'doc-export-test-token';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

let passed = 0;
let failed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    console.log(`ok ${++passed} - ${name}`);
  } catch (error) {
    failed += 1;
    failures.push(name);
    console.error(`not ok - ${name}`);
    console.error(error?.stack ?? error);
  }
}

const TEMP_ROOT = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-doc-export-'));
let dirSeq = 0;
const freshDir = async (label = 'case') => {
  const dir = path.join(TEMP_ROOT, `${++dirSeq}-${label}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
};
const listNames = async (dir) => (await fs.readdir(dir)).sort();

// Frozen copy of the v0.5.3 panel rule; shared/doc-export.ts must stay equivalent.
function legacyDocExportFilename(title) {
  let name = title.trim()
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_')
    .replace(/_+/g, '_')
    .replace(/\s+/gu, ' ')
    .replace(/\.{2,}/g, '.')
    .replace(/^[ .]+|[ .]+$/g, '');
  name = Array.from(name).slice(0, 80).join('').replace(/[ .]+$/g, '');
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name.split('.')[0])) name = `_${name}`;
  if (!name) name = '未命名';
  return /\.md$/i.test(name) ? name : `${name}.md`;
}

const FILENAME_19 = [
  ['Plan', 'Plan.md'],
  ['  中文😀  ', '中文😀.md'],
  ['', '未命名.md'],
  [' \t\n ', '未命名.md'],
  ['notes.md', 'notes.md'],
  ['notes.MD', 'notes.MD'],
  ['a____b', 'a_b.md'],
  ['a   b\u00a0 c', 'a b c.md'],
  ['  a...  ', 'a.md'],
  ['...a..b...', 'a.b.md'],
  ['..', '未命名.md'],
  ['CON.md', '_CON.md'],
  ['prn.notes', '_prn.notes.md'],
  ['a/b\\c:d*e?f"g<h>i|j', 'a_b_c_d_e_f_g_h_i_j.md'],
  ['中文  标题', '中文 标题.md'],
  ['x'.repeat(90), `${'x'.repeat(80)}.md`],
  ['😀'.repeat(90), `${'😀'.repeat(80)}.md`],
  ['report.MD', 'report.MD'],
  ['COM10', 'COM10.md'],
];

await test('shared filename: 19 rule samples match frozen v0.5.3 oracle and safety invariants', () => {
  assert.equal(FILENAME_19.length, 19);
  for (const [title, expected] of FILENAME_19) {
    const actual = docExportFilename(title);
    assert.equal(actual, expected, `title=${JSON.stringify(title)}`);
    assert.equal(actual, legacyDocExportFilename(title), `oracle mismatch for ${JSON.stringify(title)}`);
    assert.doesNotMatch(actual, /[\\/:*?"<>|\x00-\x1f\x7f]/);
    assert.ok(!actual.includes('..'));
    assert.doesNotMatch(actual, /^[ .]|[ .]$/);
    assert.match(actual, /\.md$/i);
  }
});

await test('shared filename: nine illegal chars, C0 controls, DEL and Windows reserved names', () => {
  for (const char of ['\\', '/', ':', '*', '?', '"', '<', '>', '|', ...Array.from({ length: 32 }, (_, i) => String.fromCodePoint(i)), '\x7f']) {
    assert.equal(docExportFilename(`a${char}b`), 'a_b.md');
  }
  for (const name of ['CON', 'PRN', 'AUX', 'NUL', ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`)]) {
    assert.equal(docExportFilename(name), `_${name}.md`);
    assert.equal(docExportFilename(`${name.toLowerCase()}.MD`), `_${name.toLowerCase()}.MD`);
    assert.equal(docExportFilename(`${name}.notes`), `_${name}.notes.md`);
  }
  assert.equal(docExportFilename(`${'a'.repeat(79)}.more`), `${'a'.repeat(79)}.md`);
  assert.equal(docExportFilename(`${'a'.repeat(79)} more`), `${'a'.repeat(79)}.md`);
});

await test('shared filename: 1000 mixed titles stay deterministic and equal to the oracle', () => {
  for (let i = 0; i < 1000; i += 1) {
    const title = Array.from({ length: i % 100 }, (_, j) => String.fromCodePoint([0, 31, 127, 46, 32, 95, 47, 58, 0x4e2d, 0x1f680][(i + j) % 10])).join('');
    const name = docExportFilename(title);
    assert.equal(name, docExportFilename(title));
    assert.equal(name, legacyDocExportFilename(title));
  }
});

await test('helper: default Downloads folder is os.homedir()/Downloads', () => {
  assert.equal(defaultDocExportDownloadsDir(), path.join(os.homedir(), 'Downloads'));
});

await test('helper: exact UTF-8 bytes (BOM/no BOM, CRLF/LF, emoji, no added trailing newline, empty = 0 bytes)', async () => {
  const downloadsDir = path.join(await freshDir('bytes'), 'Downloads');
  const cases = [
    ['empty', ''],
    ['bom-only', '\ufeff'],
    ['cjk-emoji', '中文😀'],
    ['lf', '# 标题\n\n**bold** _em_ [link](https://example.invalid)\n'],
    ['crlf-no-final-newline', '```ts\r\nconst x = 1;  \r\n```\r\n\r\n尾行'],
    ['mixed', '\ufeff中文😀\r\n\n尾部  \n'],
    ['cr-only', 'a\rb\r'],
  ];
  for (const [title, content] of cases) {
    const saved = await saveDocExport({ title, content }, { downloadsDir });
    assert.equal(path.isAbsolute(saved.path), true);
    assert.equal(path.dirname(saved.path), path.resolve(downloadsDir));
    assert.equal(saved.fileName, docExportFilename(title));
    const actual = await fs.readFile(saved.path);
    const expected = Buffer.from(content, 'utf8');
    assert.deepEqual(actual, expected, `bytes differ for ${title}`);
    assert.equal(sha256(actual), sha256(expected));
    assert.equal(actual.length, expected.length);
    if (content === '') assert.equal(actual.length, 0);
    assert.equal(actual.toString('utf8'), content);
  }
  assert.equal((await listNames(downloadsDir)).length, cases.length);
});

await test('helper: missing Downloads folder is created (including nested) and write succeeds', async () => {
  const root = await freshDir('missing');
  const downloadsDir = path.join(root, 'nested', 'home', 'Downloads');
  const saved = await saveDocExport({ title: '新建目录', content: 'body' }, { downloadsDir });
  assert.equal(path.dirname(saved.path), path.resolve(downloadsDir));
  assert.equal(await fs.readFile(saved.path, 'utf8'), 'body');
  assert.equal((await fs.stat(downloadsDir)).isDirectory(), true);
});

await test('helper: invalid content/title/body types are rejected 4xx before any disk access', async () => {
  const root = await freshDir('invalid');
  const downloadsDir = path.join(root, 'never-created', 'Downloads');
  const badContents = [undefined, null, 123, true, ['x'], { secret: 'BODY_MARKER' }];
  for (const content of badContents) {
    await assert.rejects(
      () => saveDocExport({ title: 'ok', content }, { downloadsDir }),
      (error) => error instanceof DocExportError && error.status === 400 && !String(error.message).includes('BODY_MARKER'),
    );
  }
  for (const title of [null, 1, true, {}, []]) {
    await assert.rejects(
      () => saveDocExport({ title, content: 'ok' }, { downloadsDir }),
      (error) => error instanceof DocExportError && error.status === 400,
    );
  }
  for (const input of [null, undefined, [], 'x', 5]) {
    await assert.rejects(
      () => saveDocExport(input, { downloadsDir }),
      (error) => error instanceof DocExportError && error.status === 400,
    );
  }
  await assert.rejects(() => fs.stat(path.join(root, 'never-created')), { code: 'ENOENT' });
});

await test('helper: missing/empty/whitespace title falls back to 未命名 and keeps content bytes', async () => {
  const downloadsDir = path.join(await freshDir('untitled'), 'Downloads');
  const a = await saveDocExport({ content: 'a' }, { downloadsDir });
  const b = await saveDocExport({ title: '', content: 'b' }, { downloadsDir });
  const c = await saveDocExport({ title: ' \t\n ', content: 'c' }, { downloadsDir });
  assert.deepEqual([a.fileName, b.fileName, c.fileName], ['未命名.md', '未命名 (1).md', '未命名 (2).md']);
  for (const [entry, expected] of [[a, 'a'], [b, 'b'], [c, 'c']]) {
    assert.equal(path.dirname(entry.path), path.resolve(downloadsDir));
    assert.equal(await fs.readFile(entry.path, 'utf8'), expected);
  }
});

await test('helper: collisions use (1)/(2), skip existing (1), keep suffix case, never overwrite', async () => {
  const downloadsDir = path.join(await freshDir('collide'), 'Downloads');
  await fs.mkdir(downloadsDir, { recursive: true });
  const originalPlan = Buffer.from('ORIGINAL PLAN\r\n', 'utf8');
  await fs.writeFile(path.join(downloadsDir, 'Plan.md'), originalPlan);
  const first = await saveDocExport({ title: 'Plan', content: 'NEW 1' }, { downloadsDir });
  const second = await saveDocExport({ title: 'Plan', content: 'NEW 2' }, { downloadsDir });
  assert.equal(first.fileName, 'Plan (1).md');
  assert.equal(second.fileName, 'Plan (2).md');
  assert.deepEqual(await fs.readFile(path.join(downloadsDir, 'Plan.md')), originalPlan);
  assert.equal(await fs.readFile(first.path, 'utf8'), 'NEW 1');
  assert.equal(await fs.readFile(second.path, 'utf8'), 'NEW 2');

  await fs.writeFile(path.join(downloadsDir, 'notes.MD'), 'KEEP UPPER');
  const upper = await saveDocExport({ title: 'notes.MD', content: 'new upper' }, { downloadsDir });
  assert.equal(upper.fileName, 'notes (1).MD');
  assert.equal(await fs.readFile(path.join(downloadsDir, 'notes.MD'), 'utf8'), 'KEEP UPPER');

  await fs.writeFile(path.join(downloadsDir, '已有.md'), 'KEEP 0');
  await fs.writeFile(path.join(downloadsDir, '已有 (2).md'), 'KEEP 2');
  const skip = await saveDocExport({ title: '已有', content: 'NEW' }, { downloadsDir });
  assert.equal(skip.fileName, '已有 (1).md');
  const after = await saveDocExport({ title: '已有', content: 'NEW 3' }, { downloadsDir });
  assert.equal(after.fileName, '已有 (3).md');
  assert.equal(await fs.readFile(path.join(downloadsDir, '已有.md'), 'utf8'), 'KEEP 0');
  assert.equal(await fs.readFile(path.join(downloadsDir, '已有 (2).md'), 'utf8'), 'KEEP 2');
  assert.equal(docExportCollisionName('a.MD', 0), 'a.MD');
  assert.equal(docExportCollisionName('a.MD', 3), 'a (3).MD');
});

await test('helper: collision retries are bounded and leave existing files untouched', async () => {
  const downloadsDir = path.join(await freshDir('bounded'), 'Downloads');
  await fs.mkdir(downloadsDir, { recursive: true });
  await fs.writeFile(path.join(downloadsDir, '爆满.md'), 'ORIGINAL 0');
  await fs.writeFile(path.join(downloadsDir, '爆满 (1).md'), 'ORIGINAL 1');
  await fs.writeFile(path.join(downloadsDir, '爆满 (2).md'), 'ORIGINAL 2');
  await assert.rejects(
    () => saveDocExport({ title: '爆满', content: 'NEW' }, { downloadsDir, maxAttempts: 3 }),
    (error) => error instanceof DocExportError && error.status === 409 && error.message.includes('无法写入下载文件夹'),
  );
  assert.deepEqual(await listNames(downloadsDir), ['爆满 (1).md', '爆满 (2).md', '爆满.md']);
  assert.equal(await fs.readFile(path.join(downloadsDir, '爆满.md'), 'utf8'), 'ORIGINAL 0');
  assert.equal(await fs.readFile(path.join(downloadsDir, '爆满 (1).md'), 'utf8'), 'ORIGINAL 1');
  assert.equal(await fs.readFile(path.join(downloadsDir, '爆满 (2).md'), 'utf8'), 'ORIGINAL 2');
});

await test('helper: concurrent same-title saves create unique exclusive files with intact bytes', async () => {
  const downloadsDir = path.join(await freshDir('concurrent'), 'Downloads');
  const count = 12;
  const results = await Promise.all(Array.from({ length: count }, (_, i) => (
    saveDocExport({ title: '并发', content: `内容-${i}-😀` }, { downloadsDir })
  )));
  const names = results.map((result) => result.fileName).sort();
  const expected = ['并发.md', ...Array.from({ length: count - 1 }, (_, i) => `并发 (${i + 1}).md`)].sort();
  assert.deepEqual(names, expected);
  assert.equal(new Set(results.map((result) => result.path)).size, count);
  for (let i = 0; i < count; i += 1) {
    assert.equal(path.dirname(results[i].path), path.resolve(downloadsDir));
    assert.equal(await fs.readFile(results[i].path, 'utf8'), `内容-${i}-😀`);
  }
  assert.deepEqual(await listNames(downloadsDir), expected);
});

await test('helper: failed write removes only this call half-written file, never existing files', async () => {
  const downloadsDir = path.join(await freshDir('cleanup'), 'Downloads');
  await fs.mkdir(downloadsDir, { recursive: true });
  await fs.writeFile(path.join(downloadsDir, '清理.md'), 'EXISTING');

  const failingWrite = async (handle) => {
    await handle.write(Buffer.from('PARTIAL', 'utf8'));
    throw new Error('injected write failure BODY_SECRET_MARKER');
  };
  await assert.rejects(
    () => saveDocExport({ title: '清理', content: 'NEW' }, { downloadsDir, writeBytes: failingWrite }),
    (error) => error instanceof DocExportError && error.status === 500
      && error.message.includes('无法写入下载文件夹') && !error.message.includes('BODY_SECRET_MARKER'),
  );
  assert.deepEqual(await listNames(downloadsDir), ['清理.md']);
  assert.equal(await fs.readFile(path.join(downloadsDir, '清理.md'), 'utf8'), 'EXISTING');

  await assert.rejects(
    () => saveDocExport({ title: '半成品', content: 'NEW' }, { downloadsDir, writeBytes: failingWrite }),
    (error) => error instanceof DocExportError && error.status === 500,
  );
  assert.deepEqual(await listNames(downloadsDir), ['清理.md']);
});

await test('helper: unsafe names and path escapes are rejected; sanitized titles stay single-level in Downloads', async () => {
  for (const bad of ['', '.', '..', '../evil.md', '..\\evil.md', 'a/b.md', 'a\\b.md', '/abs.md', 'C:\\evil.md', 'a\0b.md', 'CON.md', 'nul.md', 'x.txt', 'a..md', 'ses.md/..']) {
    assert.throws(() => assertSafeDocExportName(bad), DocExportError, `expected reject for ${JSON.stringify(bad)}`);
    assert.throws(() => resolveDocExportTarget(TEMP_ROOT, bad), DocExportError, `expected reject for ${JSON.stringify(bad)}`);
  }
  assert.throws(() => assertSafeDocExportName('COM1.md'), DocExportError);
  assert.throws(() => assertSafeDocExportName('LPT9.MD'), DocExportError);
  const good = resolveDocExportTarget(TEMP_ROOT, '正常 标题.md');
  assert.equal(path.dirname(good), path.resolve(TEMP_ROOT));
  assert.equal(path.basename(good), '正常 标题.md');

  const sandbox = await freshDir('escape');
  const downloadsDir = path.join(sandbox, 'Downloads');
  for (const title of ['../../escape', '..\\..\\escape', '../outside', '/etc/passwd', 'C:\\Windows\\evil', 'a/b/c', '..', '.']) {
    const saved = await saveDocExport({ title, content: 'x' }, { downloadsDir });
    assert.equal(path.dirname(saved.path), path.resolve(downloadsDir));
    assert.equal(path.basename(saved.path), saved.fileName);
    assert.equal(path.relative(downloadsDir, saved.path).includes(path.sep), false);
    assert.ok(!saved.fileName.includes('/') && !saved.fileName.includes('\\') && !saved.fileName.includes('..'));
    assert.equal(await fs.readFile(saved.path, 'utf8'), 'x');
  }
  assert.deepEqual(await listNames(sandbox), ['Downloads']);
  assert.equal((await listNames(downloadsDir)).length, 8);
});

await test('helper: unusable Downloads (file, file parent, symlink/junction) fails explicitly with nothing written', async () => {
  const root = await freshDir('bad-dirs');
  const filePath = path.join(root, 'Downloads-file');
  await fs.writeFile(filePath, 'NOT A DIR');
  await assert.rejects(
    () => saveDocExport({ title: 'x', content: 'y' }, { downloadsDir: filePath }),
    (error) => error instanceof DocExportError && error.status === 500 && error.message.includes('无法写入下载文件夹'),
  );
  assert.equal(await fs.readFile(filePath, 'utf8'), 'NOT A DIR');

  const parentFile = path.join(root, 'parent-file');
  await fs.writeFile(parentFile, 'FILE');
  await assert.rejects(
    () => saveDocExport({ title: 'x', content: 'y' }, { downloadsDir: path.join(parentFile, 'Downloads') }),
    (error) => error instanceof DocExportError && error.status === 500 && error.message.includes('无法写入下载文件夹'),
  );

  const outside = path.join(root, 'outside');
  await fs.mkdir(outside);
  const linkPath = path.join(root, 'Downloads-link');
  await fs.symlink(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    () => saveDocExport({ title: '越界', content: 'y' }, { downloadsDir: linkPath }),
    (error) => error instanceof DocExportError && error.status === 500 && error.message.includes('无法写入下载文件夹'),
  );
  assert.deepEqual(await listNames(outside), []);
});

// ---------------------------------------------------------------------------
// Real service route: built to a temp folder (never writes service/main.js).

const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});
const closeServer = async (server) => {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
};
const freePort = async () => {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
};

const buildTempService = async () => {
  const buildRoot = path.join(TEMP_ROOT, 'build');
  const outDir = path.join(buildRoot, 'service');
  await fs.mkdir(outDir, { recursive: true });
  const outfile = path.join(outDir, 'main.js');
  const packageName = `${process.platform}-${process.arch}`;
  const binary = path.join(ROOT, 'node_modules', '@esbuild', packageName, process.platform === 'win32' ? 'esbuild.exe' : path.join('bin', 'esbuild'));
  execFileSync(binary, [
    'service/main.ts', '--bundle', '--format=esm', '--platform=node', '--target=node20',
    '--legal-comments=none', `--outfile=${outfile}`,
  ], { cwd: ROOT, stdio: 'pipe' });
  return outfile;
};

await test('route: real service authentication, 4xx validation, exact bytes, real absolute path, isolation', async () => {
  const builtService = await buildTempService();
  const tempHome = path.join(TEMP_ROOT, 'home-ses_exportfixture123');
  const dataDir = path.join(TEMP_ROOT, 'data');
  await fs.mkdir(tempHome, { recursive: true });
  const childEnvBase = {
    ...process.env,
    USERPROFILE: tempHome,
    HOME: tempHome,
    OPENCHAMBER_AGENT_ROOMS_DIR: dataDir,
    OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dataDir, 'leads'),
  };
  // Safety gate: prove os.homedir() in a child with this env is the temp home
  // BEFORE the service can ever resolve the default Downloads folder.
  const probe = spawnSync(process.execPath, ['-e', "process.stdout.write(require('node:os').homedir())"], {
    env: childEnvBase, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(path.resolve(probe.stdout), path.resolve(tempHome), 'temp HOME override must work before any export');

  const hostCalls = [];
  const host = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      hostCalls.push(req.url);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE', message: 'dummy host' } }));
    });
  });
  const hostPort = await listen(host);
  const port = await freePort();
  const logs = { stdout: '', stderr: '' };
  const child = spawn(process.execPath, [builtService], {
    cwd: ROOT,
    env: {
      ...childEnvBase,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: TOKEN,
      OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${hostPort}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout += chunk; });
  child.stderr.on('data', (chunk) => { logs.stderr += chunk; });
  const exited = { value: false, code: null, signal: null };
  child.once('exit', (code, signal) => { exited.value = true; exited.code = code; exited.signal = signal; });

  const baseUrl = `http://127.0.0.1:${port}`;
  const request = async (method, pathname, options = {}) => {
    const { body, raw = false, auth = true, timeout = 8_000 } = options;
    const headers = {};
    if (auth) headers.Authorization = `Bearer ${TOKEN}`;
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      payload = raw ? body : JSON.stringify(body);
    }
    const response = await fetch(`${baseUrl}${pathname}`, {
      method, headers, body: payload, signal: AbortSignal.timeout(timeout),
    });
    const text = await response.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };

  const downloadsDir = path.join(tempHome, 'Downloads');
  const exportFile = (title, content) => request('POST', '/docs/export', { body: { title, content } });

  try {
    // Wait for /health (authorized).
    const deadline = Date.now() + 10_000;
    let healthy = false;
    while (Date.now() < deadline) {
      if (exited.value) {
        throw new Error(`service exited early (code=${exited.code}, signal=${exited.signal})\nstdout:\n${logs.stdout}\nstderr:\n${logs.stderr}`);
      }
      try {
        const response = await request('GET', '/health', { timeout: 1_500 });
        if (response.status === 200 && response.json?.ok === true) { healthy = true; break; }
      } catch { /* not listening yet */ }
      await sleep(100);
    }
    assert.equal(healthy, true, `service not healthy\nstdout:\n${logs.stdout}\nstderr:\n${logs.stderr}`);

    // 1) auth is enforced before any body handling or disk write.
    let res = await request('POST', '/docs/export', { body: { title: 'auth', content: 'x' }, auth: false });
    assert.equal(res.status, 401);
    assert.equal(res.json?.error, 'unauthorized');
    res = await request('POST', '/docs/export', {
      body: { title: 'auth', content: 'x' }, auth: false,
    });
    // wrong token
    const wrong = await fetch(`${baseUrl}/docs/export`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token', 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ title: 'auth', content: 'x' }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(wrong.status, 401);
    await fs.stat(path.join(tempHome, 'Downloads')).then(
      () => assert.fail('Downloads must not exist after rejected unauthenticated requests'),
      (error) => assert.equal(error.code, 'ENOENT'),
    );

    // 2) method and input validation: 4xx, no disk writes at all.
    res = await request('GET', '/docs/export');
    assert.equal(res.status, 404);
    res = await request('PUT', '/docs/export', { body: { title: 'a', content: 'b' } });
    assert.equal(res.status, 404);
    res = await request('POST', '/docs/export', { body: '{bad json', raw: true });
    assert.equal(res.status, 400);
    for (const rawBody of ['null', '[]', '"x"', '12']) {
      res = await request('POST', '/docs/export', { body: rawBody, raw: true });
      assert.equal(res.status, 400, `raw body ${rawBody}: ${res.text}`);
    }
    for (const body of [
      {}, { title: 'ok' }, { title: 'ok', content: null }, { title: 'ok', content: 123 },
      { title: 'ok', content: true }, { title: 'ok', content: ['x'] }, { title: 'ok', content: { x: 1 } },
      { title: null, content: 'ok' }, { title: 123, content: 'ok' }, { title: {}, content: 'ok' }, { title: [], content: 'ok' },
    ]) {
      res = await request('POST', '/docs/export', { body });
      assert.ok(res.status >= 400 && res.status < 500, `expected 4xx for ${JSON.stringify(body)}, got ${res.status} ${res.text}`);
      assert.equal(typeof res.json?.error, 'string');
    }
    await fs.stat(path.join(tempHome, 'Downloads')).then(
      () => assert.fail('Downloads must not exist after rejected invalid requests'),
      (error) => assert.equal(error.code, 'ENOENT'),
    );

    // 3) success: missing Downloads is created; response has real absolute path.
    const exactContent = '\ufeff行1\r\n行2\n😀 末尾无换行';
    res = await exportFile('真实 😀 路由', exactContent);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json?.ok, true);
    assert.equal(res.json?.fileName, '真实 😀 路由.md');
    assert.equal(res.json?.path, path.join(downloadsDir, '真实 😀 路由.md'));
    assert.equal(path.isAbsolute(res.json.path), true);
    assert.equal(path.dirname(res.json.path), path.resolve(downloadsDir));
    assert.deepEqual(await fs.readFile(res.json.path), Buffer.from(exactContent, 'utf8'));
    assert.equal(sha256(await fs.readFile(res.json.path)), sha256(Buffer.from(exactContent, 'utf8')));

    // Filename and HOME may resemble a session id but must still address the real file.
    // This is a local export response exception, not a global redaction exemption.
    res = await exportFile('ses_exportfixture456', 'path-preservation-fixture');
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(Object.keys(res.json).sort(), ['fileName', 'ok', 'path']);
    assert.equal(res.json.fileName, 'ses_exportfixture456.md');
    assert.equal(res.json.path, path.join(downloadsDir, 'ses_exportfixture456.md'));
    assert.equal(await fs.readFile(res.json.path, 'utf8'), 'path-preservation-fixture');

    // 4) missing/empty title → 未命名.md with 0-byte empty content.
    res = await request('POST', '/docs/export', { body: { content: '' } });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual({ ok: res.json?.ok, fileName: res.json?.fileName, path: res.json?.path }, {
      ok: true, fileName: '未命名.md', path: path.join(downloadsDir, '未命名.md'),
    });
    assert.equal((await fs.stat(res.json.path)).size, 0);
    res = await exportFile('', 'x');
    assert.equal(res.json?.fileName, '未命名 (1).md');
    res = await exportFile('   ', 'y');
    assert.equal(res.json?.fileName, '未命名 (2).md');

    // 5) collision never overwrites: existing file bytes stay intact.
    const original = Buffer.from('EXISTING BYTES\r\n', 'utf8');
    await fs.writeFile(path.join(downloadsDir, '撞名.md'), original);
    res = await exportFile('撞名', 'NEW BYTES');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json?.fileName, '撞名 (1).md');
    assert.equal(res.json?.path, path.join(downloadsDir, '撞名 (1).md'));
    assert.deepEqual(await fs.readFile(path.join(downloadsDir, '撞名.md')), original);
    assert.equal(await fs.readFile(res.json.path, 'utf8'), 'NEW BYTES');

    // 6) traversal titles stay single-level inside temp Downloads; nothing outside.
    for (const title of ['../../escape', '..\\..\\evil', '/abs/path', 'C:\\Windows\\evil']) {
      res = await exportFile(title, 'escape-check');
      assert.equal(res.status, 200, res.text);
      assert.equal(path.dirname(res.json.path), path.resolve(downloadsDir));
      assert.ok(!path.relative(downloadsDir, res.json.path).includes(path.sep));
      assert.equal(await fs.readFile(res.json.path, 'utf8'), 'escape-check');
    }
    assert.deepEqual(await listNames(tempHome), ['Downloads']);
    for (const name of ['escape', 'evil', 'escape.md', 'evil.md']) {
      await fs.stat(path.join(TEMP_ROOT, name)).then(
        () => assert.fail(`unexpected escaped file at temp root: ${name}`),
        (error) => assert.equal(error.code, 'ENOENT'),
      );
      await fs.stat(path.join(tempHome, name)).then(
        () => assert.fail(`unexpected escaped file in home: ${name}`),
        (error) => assert.equal(error.code, 'ENOENT'),
      );
    }

    // 7) concurrent same-title route calls: distinct files, matching bytes.
    const parallel = await Promise.all(Array.from({ length: 5 }, (_, i) => exportFile('并行', `并行内容-${i}`)));
    for (const entry of parallel) assert.equal(entry.status, 200, entry.text);
    const parallelNames = parallel.map((entry) => entry.json.fileName).sort();
    assert.deepEqual(parallelNames, ['并行 (1).md', '并行 (2).md', '并行 (3).md', '并行 (4).md', '并行.md']);
    for (let i = 0; i < parallel.length; i += 1) {
      assert.equal(await fs.readFile(parallel[i].json.path, 'utf8'), `并行内容-${i}`);
    }

    // 8) the document body never appears in responses or service logs.
    const marker = 'SECRET_BODY_MARKER_9f3a';
    res = await exportFile('日志检查', `第一行\r\n${marker}\n`);
    assert.equal(res.status, 200, res.text);
    assert.ok(!res.text.includes(marker));
    res = await exportFile(123, marker);
    assert.equal(res.status, 400);
    assert.ok(!res.text.includes(marker));
    assert.ok(!logs.stdout.includes(marker));
    assert.ok(!logs.stderr.includes(marker));

    // 9) readBody limit stays 1,000,000 chars: oversized body is rejected 413 without writing.
    const beforeOversize = await listNames(downloadsDir);
    res = await request('POST', '/docs/export', {
      body: JSON.stringify({ title: '超大', content: 'x'.repeat(1_000_001) }),
      raw: true, timeout: 20_000,
    });
    assert.equal(res.status, 413, res.text);
    assert.deepEqual(await listNames(downloadsDir), beforeOversize);
    res = await request('GET', '/health');
    assert.equal(res.status, 200);

    // 10) Downloads symlink/junction is rejected and nothing is written outside.
    const outside = path.join(TEMP_ROOT, 'outside');
    const realDownloads = path.join(TEMP_ROOT, 'downloads-real');
    await fs.mkdir(outside, { recursive: true });
    await fs.rename(downloadsDir, realDownloads);
    await fs.symlink(outside, downloadsDir, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const beforeLogLength = logs.stdout.length + logs.stderr.length;
      res = await exportFile('越界链接', 'nope');
      assert.ok(res.status >= 400, `expected failure, got ${res.status} ${res.text}`);
      assert.equal(typeof res.json?.error, 'string');
      assert.ok(res.json.error.includes('无法写入下载文件夹'));
      assert.deepEqual(await listNames(outside), []);
      assert.ok(!res.text.includes('越界链接'));
      assert.ok((logs.stdout.length + logs.stderr.length) >= beforeLogLength);
    } finally {
      await fs.unlink(downloadsDir);
      await fs.rename(realDownloads, downloadsDir);
    }

    // 11) Downloads path occupied by a regular file fails explicitly without modifying it.
    const backup = path.join(TEMP_ROOT, 'downloads-backup');
    await fs.rename(downloadsDir, backup);
    await fs.writeFile(downloadsDir, 'NOT A DIRECTORY');
    try {
      res = await exportFile('不可用目录', 'nope');
      assert.ok(res.status >= 400, `expected failure, got ${res.status} ${res.text}`);
      assert.ok(res.json?.error?.includes('无法写入下载文件夹'));
      assert.equal(await fs.readFile(downloadsDir, 'utf8'), 'NOT A DIRECTORY');
    } finally {
      await fs.unlink(downloadsDir);
      await fs.rename(backup, downloadsDir);
    }

    // 12) symlinked Downloads removal test above restores a working folder; export still works.
    res = await exportFile('恢复后', 'still works');
    assert.equal(res.status, 200, res.text);
    assert.equal(await fs.readFile(res.json.path, 'utf8'), 'still works');
  } finally {
    if (!exited.value) {
      child.kill();
      const stopped = await Promise.race([
        new Promise((resolve) => child.once('exit', () => resolve(true))),
        sleep(3_000).then(() => false),
      ]);
      if (!stopped && process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      }
    }
    await closeServer(host);
  }
});

if (failed) {
  console.error(`\n${passed} passed, ${failed} failed.`);
  for (const name of failures) console.error(`failed: ${name}`);
  console.error(`Temp evidence kept at: ${TEMP_ROOT}`);
  process.exitCode = 1;
} else {
  await fs.rm(TEMP_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  console.log(`\n${passed} passed, ${failed} failed. (Temp-built service + temp HOME/Downloads; real host/live Downloads UNVERIFIED.)`);
}
