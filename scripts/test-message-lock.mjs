#!/usr/bin/env node
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withMessageFileLock } from '../shared/message-file-lock.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (process.argv[2] === '--worker') {
  const [file, mode, count, signal] = process.argv.slice(3);
  if (mode === 'hold') {
    await withMessageFileLock(file, async () => {
      await fs.writeFile(signal, 'locked');
      // Keep the worker's event loop alive until the parent kills it; an
      // unresolved promise alone lets Node exit with "unsettled top-level await".
      await new Promise(() => { setInterval(() => {}, 1_000); });
    });
    process.exit(0);
  }
  for (let i = 0; i < Number(count); i++) {
    await withMessageFileLock(file, async () => {
      if (mode === 'migrate') {
        const raw = await fs.readFile(file, 'utf8');
        await sleep(8);
        await fs.writeFile(file, raw.replaceAll('legacy', 'clean'));
      } else {
        await fs.appendFile(file, `${JSON.stringify({ id: `${process.pid}-${i}`, text: 'legacy' })}\n`);
      }
      await sleep(3);
    });
  }
  process.exit(0);
}
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-lock-'));
const file = path.join(root, 'r_lock.jsonl');
let failed = 0;
let total = 0;
const check = async (name, action) => {
  total++;
  try { await action(); console.log(`PASS  ${name}`); }
  catch (error) { failed++; console.error(`FAIL  ${name}\n${error.stack}`); }
};
const child = (mode, count) => new Promise((resolve, reject) => {
  const worker = fork(fileURLToPath(import.meta.url), ['--worker', file, mode, String(count)], { stdio: 'pipe' });
  let stderr = '';
  worker.stderr.on('data', (data) => { stderr += data; });
  worker.on('error', reject);
  worker.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`worker exit ${code}: ${stderr}`)));
});
const waitForFile = async (target, timeout = 5_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { await fs.access(target); return; } catch { await sleep(20); }
  }
  throw new Error(`timed out waiting for ${path.basename(target)}`);
};
try {
  await fs.writeFile(file, '');
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  await check('confirmed dead owner is recovered', async () => {
    await fs.mkdir(`${file}.lock`);
    await fs.writeFile(path.join(`${file}.lock`, 'owner.json'), JSON.stringify({ pid: dead, token: 'dead' }));
    await withMessageFileLock(file, () => fs.appendFile(file, 'dead recovered\n'));
    await assert.rejects(fs.stat(`${file}.lock`), { code: 'ENOENT' });
  });
  await check('an actually killed cross-process owner is reclaimed', async () => {
    const ready = path.join(root, 'holder.ready');
    const worker = fork(fileURLToPath(import.meta.url), ['--worker', file, 'hold', '0', ready], { stdio: 'pipe' });
    await waitForFile(ready);
    const exited = new Promise((resolve, reject) => {
      worker.once('exit', () => resolve());
      worker.once('error', reject);
    });
    worker.kill('SIGKILL');
    await exited;
    await withMessageFileLock(file, () => fs.appendFile(file, 'killed owner recovered\n'));
    await assert.rejects(fs.stat(`${file}.lock`), { code: 'ENOENT' });
  });
  await check('fresh ownerless claim gets a grace period then recovers', async () => {
    await fs.mkdir(`${file}.lock`);
    const started = Date.now();
    await withMessageFileLock(file, async () => assert.ok(Date.now() - started >= 850));
  });
  await check('stale recovery claim from previous implementation is recovered', async () => {
    await fs.mkdir(`${file}.lock.recovery`);
    await fs.writeFile(path.join(`${file}.lock.recovery`, 'owner.json'), JSON.stringify({ pid: dead, token: 'dead' }));
    await withMessageFileLock(file, async () => {});
    await assert.rejects(fs.stat(`${file}.lock.recovery`), { code: 'ENOENT' });
  });
  await check('live owner contention waits and never removes its token', async () => {
    let entered = false;
    let pending;
    await withMessageFileLock(file, async () => {
      const names = await fs.readdir(`${file}.lock`);
      pending = child('append', 1).then(() => { entered = true; });
      await sleep(250);
      assert.equal(entered, false);
      assert.deepEqual(await fs.readdir(`${file}.lock`), names);
    });
    await pending;
  });
  await check('live unreleased claim returns a bounded timeout', async () => {
    await fs.mkdir(`${file}.lock`);
    await fs.writeFile(path.join(`${file}.lock`, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live' }));
    const started = Date.now();
    try { await assert.rejects(withMessageFileLock(file, async () => {}), /is locked/); }
    finally { await fs.rm(`${file}.lock`, { recursive: true, force: true }); }
    assert.ok(Date.now() - started >= 5900 && Date.now() - started < 9000);
  });
  await check('valid JSON with malformed owner shape is retained and times out safely', async () => {
    await fs.mkdir(`${file}.lock`);
    await fs.writeFile(path.join(`${file}.lock`, 'owner.json'), 'null');
    const started = Date.now();
    try { await assert.rejects(withMessageFileLock(file, async () => {}), /is locked/); }
    finally { await fs.rm(`${file}.lock`, { recursive: true, force: true }); }
    assert.ok(Date.now() - started >= 5900 && Date.now() - started < 9000);
  });
  await check('concurrent stale reapers and migration/append preserve every message', async () => {
    await fs.writeFile(file, `${JSON.stringify({ id: 'seed', text: 'legacy' })}\n`);
    await fs.mkdir(`${file}.lock`);
    await fs.writeFile(path.join(`${file}.lock`, `owner.${dead}.dead.json`), JSON.stringify({ pid: dead, token: 'dead' }));
    await Promise.all([child('migrate', 10), ...Array.from({ length: 5 }, () => child('append', 15))]);
    const messages = (await fs.readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(messages.length, 76);
    assert.equal(new Set(messages.map((message) => message.id)).size, 76);
    await assert.rejects(fs.stat(`${file}.lock`), { code: 'ENOENT' });
  });
} finally { await fs.rm(root, { recursive: true, force: true }); }
console.log(`${total} checks, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
