#!/usr/bin/env node
// Unit and concurrency tests for shared/atomic-write.js:
// bounded Windows rename retries, failure cleanup, concurrent writes and
// conservative orphan temp cleanup. All fixtures live in os.tmpdir().
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ATOMIC_RENAME_MAX_ATTEMPTS,
  ATOMIC_RENAME_RETRY_DELAYS_MS,
  ATOMIC_RENAME_RETRY_WINDOW_MS,
  ORPHAN_TEMP_STALE_MS,
  atomicWriteFile,
  createWriteTempPath,
  sweepOrphanedWriteTemps,
} from '../shared/atomic-write.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
};
const errorWithCode = (message, code) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

if (process.argv[2] === '--write-worker') {
  const [target, tag, count] = process.argv.slice(3);
  try {
    for (let i = 0; i < Number(count); i += 1) {
      await atomicWriteFile(target, JSON.stringify({
        tag,
        i,
        payload: `${tag}:${i}:`.padEnd(1024 + i, 'x'),
      }));
      await sleep(1);
    }
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}

const checks = [];
let failures = 0;
const check = async (name, fn) => {
  try {
    await fn();
    checks.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures += 1;
    checks.push({ name, ok: false, error });
    console.log(`FAIL  ${name}`);
    console.log(String(error?.stack ?? error).replace(/^/gm, '      '));
  }
};

const forkWriters = (target, count) => {
  const tags = ['w1', 'w2', 'w3', 'w4'];
  return Promise.all(tags.map((tag) => new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), '--write-worker', target, tag, String(count)],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve(tag);
      else reject(new Error(`writer ${tag} exited ${code}: ${stderr}`));
    });
  })));
};

const main = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-atomic-'));
  try {
    await check('transient EPERM/EACCES/EBUSY on rename retries then succeeds', async () => {
      for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
        const dir = await fs.mkdtemp(path.join(root, `retry-${code.toLowerCase()}-`));
        const target = path.join(dir, 'state.json');
        await fs.writeFile(target, 'old', 'utf8');
        let attempts = 0;
        await atomicWriteFile(target, `new-${code}`, {
          rename: async (from, to) => {
            attempts += 1;
            if (attempts === 1) throw errorWithCode(`${code}: transient rename failure`, code);
            await fs.rename(from, to);
          },
        });
        assert.equal(attempts, 2, `${code} should retry once`);
        assert.equal(await fs.readFile(target, 'utf8'), `new-${code}`);
        assert.deepEqual((await fs.readdir(dir)).sort(), ['state.json'], `${code} left a temp file`);
      }
    });

    await check('persistent EPERM fails in bounded attempts/time and cleans its temp', async () => {
      const dir = await fs.mkdtemp(path.join(root, 'persistent-'));
      const target = path.join(dir, 'state.json');
      await fs.writeFile(target, 'old-content', 'utf8');
      let attempts = 0;
      const started = Date.now();
      let caught;
      try {
        await atomicWriteFile(target, 'never-written', {
          rename: async () => {
            attempts += 1;
            throw errorWithCode('EPERM: operation not permitted, rename', 'EPERM');
          },
        });
      } catch (error) {
        caught = error;
      }
      const elapsed = Date.now() - started;
      assert.ok(caught, 'persistent EPERM must reject');
      assert.equal(attempts, ATOMIC_RENAME_MAX_ATTEMPTS);
      assert.equal(caught.code, 'EPERM');
      assert.equal(caught.attempts, ATOMIC_RENAME_MAX_ATTEMPTS);
      assert.match(caught.message, /Could not atomically replace state\.json after 5 attempts \(EPERM\)/);
      const expectedDelay = ATOMIC_RENAME_RETRY_DELAYS_MS.reduce((sum, value) => sum + value, 0);
      assert.ok(expectedDelay < ATOMIC_RENAME_RETRY_WINDOW_MS, 'default delays must stay inside the retry window');
      assert.ok(elapsed >= expectedDelay - 50, `expected backoff wait, elapsed=${elapsed}ms`);
      assert.ok(elapsed < 3_000, `retry must be bounded, elapsed=${elapsed}ms`);
      assert.equal(await fs.readFile(target, 'utf8'), 'old-content', 'target must stay intact');
      assert.deepEqual((await fs.readdir(dir)).sort(), ['state.json'], 'failed write must remove its temp');
    });

    await check('non-retryable rename errors fail on the first attempt without delay', async () => {
      for (const code of ['EXDEV', 'ENOENT', 'EISDIR', 'ENOSPC']) {
        const dir = await fs.mkdtemp(path.join(root, `fast-${code.toLowerCase()}-`));
        const target = path.join(dir, 'state.json');
        await fs.writeFile(target, 'old', 'utf8');
        let attempts = 0;
        const started = Date.now();
        let caught;
        try {
          await atomicWriteFile(target, 'new', {
            rename: async () => {
              attempts += 1;
              throw errorWithCode(`${code}: permanent rename failure`, code);
            },
          });
        } catch (error) {
          caught = error;
        }
        assert.ok(caught);
        assert.equal(caught.code, code);
        assert.equal(attempts, 1, `${code} must not retry`);
        assert.ok(Date.now() - started < 500, `${code} must fail fast`);
        assert.equal(await fs.readFile(target, 'utf8'), 'old');
        assert.deepEqual((await fs.readdir(dir)).sort(), ['state.json']);
      }
    });

    await check('retry window caps total wait even when a single delay exceeds it', async () => {
      const dir = await fs.mkdtemp(path.join(root, 'window-'));
      const target = path.join(dir, 'state.json');
      await fs.writeFile(target, 'old', 'utf8');
      let clock = 0;
      const waits = [];
      let attempts = 0;
      let caught;
      try {
        await atomicWriteFile(target, 'new', {
          rename: async () => {
            attempts += 1;
            throw errorWithCode('EPERM: still locked', 'EPERM');
          },
          now: () => clock,
          sleep: async (ms) => {
            waits.push(ms);
            clock += ms;
          },
          retryWindowMs: 60,
          retryDelaysMs: [1_000, 1_000],
        });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught);
      assert.equal(caught.code, 'EPERM');
      assert.equal(attempts, 2, 'window must stop before all attempts are spent');
      assert.ok(waits.reduce((sum, value) => sum + value, 0) <= 60, `waited=${JSON.stringify(waits)}`);
      assert.deepEqual(waits, [60]);
      assert.equal(await fs.readFile(target, 'utf8'), 'old');
      assert.deepEqual((await fs.readdir(dir)).sort(), ['state.json']);
    });

    await check('temp write failure cleans the partial temp and preserves target', async () => {
      const dir = await fs.mkdtemp(path.join(root, 'write-fail-'));
      const target = path.join(dir, 'state.json');
      await fs.writeFile(target, 'old', 'utf8');
      let tempPath = null;
      let caught;
      try {
        await atomicWriteFile(target, 'new', {
          writeFile: async (tmp, content) => {
            tempPath = tmp;
            await fs.writeFile(tmp, content, 'utf8');
            throw errorWithCode('ENOSPC: no space left on device', 'ENOSPC');
          },
        });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught);
      assert.equal(caught.code, 'ENOSPC');
      assert.ok(tempPath);
      await assert.rejects(fs.stat(tempPath), { code: 'ENOENT' });
      assert.equal(await fs.readFile(target, 'utf8'), 'old');
      assert.deepEqual((await fs.readdir(dir)).sort(), ['state.json']);
    });

    await check('concurrent in-process atomic writes leave one complete JSON target', async () => {
      const dir = await fs.mkdtemp(path.join(root, 'concurrent-inproc-'));
      const target = path.join(dir, 'state.json');
      const payloads = Array.from({ length: 24 }, (_, index) => JSON.stringify({
        index,
        payload: `${index}:`.padEnd(2_000 + index, 'a'),
      }));
      await Promise.all(payloads.map((payload) => atomicWriteFile(target, payload)));
      const raw = await fs.readFile(target, 'utf8');
      assert.ok(payloads.includes(raw), 'target must equal one complete payload, never a mix');
      assert.doesNotThrow(() => JSON.parse(raw));
      assert.deepEqual((await fs.readdir(dir)).sort(), ['state.json'], 'no temp files may remain');
    });

    await check('concurrent cross-process atomic writes leave one complete JSON target', async () => {
      const dir = await fs.mkdtemp(path.join(root, 'concurrent-proc-'));
      const target = path.join(dir, 'state.json');
      await forkWriters(target, 20);
      const raw = await fs.readFile(target, 'utf8');
      const parsed = JSON.parse(raw);
      assert.ok(['w1', 'w2', 'w3', 'w4'].includes(parsed.tag));
      assert.ok(Number.isInteger(parsed.i) && parsed.i >= 0 && parsed.i < 20);
      assert.ok(typeof parsed.payload === 'string' && parsed.payload.startsWith(`${parsed.tag}:${parsed.i}:`));
      assert.deepEqual((await fs.readdir(dir)).sort(), ['state.json'], 'no temp files may remain');
    });

    await check('orphan sweep removes only stale dead-owner rooms.json temp files', async () => {
      const dir = await fs.mkdtemp(path.join(root, 'orphans-'));
      const deadPid = spawnSync(process.execPath, ['-e', ''], { windowsHide: true, stdio: 'ignore' }).pid;
      assert.ok(Number.isInteger(deadPid) && deadPid > 0);
      assert.equal(pidAlive(deadPid), false, 'fixture requires a confirmed dead pid');
      const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      try {
        const livePid = liveChild.pid;
        assert.ok(Number.isInteger(livePid) && livePid > 0);
        assert.equal(pidAlive(livePid), true, 'fixture requires a live pid');

        const oldTime = new Date(Date.now() - ORPHAN_TEMP_STALE_MS - 60_000);
        const roomsContent = JSON.stringify({ v: 1, rooms: [{ id: 'r_canary' }] }, null, 2);
        const staleDeadA = `rooms.json.${deadPid}.a1b2c3d4.tmp`;
        const staleDeadB = `rooms.json.${deadPid}.00000000.tmp`;
        const freshDead = `rooms.json.${deadPid}.11223344.tmp`;
        const oldLive = `rooms.json.${livePid}.55667788.tmp`;
        const oldSelf = `rooms.json.${process.pid}.99aabbcc.tmp`;
        const keptNames = [
          'rooms.json',
          'rooms.json.tmp',
          `rooms.json.${deadPid}.A1B2C3D5.tmp`,
          `rooms.json.${deadPid}.a1b2c3d4.tmp.bak`,
          `rooms.json.${deadPid}.a1b2c3d.tmp`,
          `rooms.jsonx.${deadPid}.a1b2c3d4.tmp`,
          `wake-state.json.${deadPid}.a1b2c3d4.tmp`,
          'notes.tmp',
          `rooms.json.0.a1b2c3d4.tmp`,
          freshDead,
          oldLive,
          oldSelf,
          `rooms.json.${deadPid}.cafebabe.tmp`,
        ];
        await fs.writeFile(path.join(dir, 'rooms.json'), roomsContent, 'utf8');
        for (const name of keptNames) {
          if (name === 'rooms.json') continue;
          if (name === `rooms.json.${deadPid}.cafebabe.tmp`) {
            await fs.mkdir(path.join(dir, name));
          } else {
            await fs.writeFile(path.join(dir, name), 'fixture', 'utf8');
          }
        }
        await fs.writeFile(path.join(dir, staleDeadA), 'orphan-a', 'utf8');
        await fs.writeFile(path.join(dir, staleDeadB), 'orphan-b', 'utf8');
        for (const name of [staleDeadA, staleDeadB, oldLive, oldSelf, `rooms.json.${deadPid}.cafebabe.tmp`]) {
          await fs.utimes(path.join(dir, name), oldTime, oldTime);
        }

        const result = await sweepOrphanedWriteTemps(dir, { now: Date.now() });
        assert.deepEqual(result.removed.sort(), [staleDeadA, staleDeadB].sort());
        assert.equal(result.failed.length, 0);
        assert.equal(result.keptRecent, 1, 'fresh dead-owner temp must wait for the stale threshold');
        assert.equal(result.keptLive, 2, 'live-owner and self-owner temps must be kept');
        assert.equal(result.skipped, 1, 'matching directory name must be skipped');
        const names = (await fs.readdir(dir)).sort();
        assert.equal(names.includes(staleDeadA), false);
        assert.equal(names.includes(staleDeadB), false);
        for (const name of keptNames) {
          assert.equal(names.includes(name), true, `${name} must not be removed`);
        }
        assert.equal(await fs.readFile(path.join(dir, 'rooms.json'), 'utf8'), roomsContent);

        const again = await sweepOrphanedWriteTemps(dir, { now: Date.now() });
        assert.equal(again.removed.length, 0, 'second sweep must be a no-op');
      } finally {
        liveChild.kill();
        await new Promise((resolve) => {
          if (liveChild.exitCode !== null || liveChild.signalCode !== null) resolve();
          else liveChild.once('exit', resolve);
        });
      }
    });

    await check('orphan sweep treats a missing directory as empty and never throws', async () => {
      const missing = path.join(root, 'does-not-exist');
      const result = await sweepOrphanedWriteTemps(missing);
      assert.deepEqual(result, {
        scanned: 0,
        removed: [],
        keptRecent: 0,
        keptLive: 0,
        skipped: 0,
        failed: [],
      });
    });

    await check('generated temp names follow the service naming pattern', async () => {
      const target = path.join(root, 'rooms.json');
      const tmp = createWriteTempPath(target);
      const match = /^rooms\.json\.([1-9][0-9]*)\.([0-9a-f]{8})\.tmp$/.exec(path.basename(tmp));
      assert.ok(match, `unexpected temp name: ${tmp}`);
      assert.equal(Number(match[1]), process.pid);
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }

  console.log('');
  console.log(`${checks.length} checks, ${failures} failed`);
  const code = failures > 0 ? 1 : 0;
  console.log(code === 0 ? 'PASS' : 'FAIL');
  await new Promise((resolve) => process.stdout.write('', resolve));
  process.exit(code);
};

await main();
