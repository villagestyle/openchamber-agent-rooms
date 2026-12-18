import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const GRACE_MS = 1_000;
const TIMEOUT_MS = 6_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code !== 'ESRCH'; }
};

async function reclaim(dir) {
  let names;
  let stat;
  try {
    stat = await fs.stat(dir);
    names = await fs.readdir(dir);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  if (names.length === 0) {
    if (Date.now() - stat.mtimeMs < GRACE_MS) return;
    await fs.rmdir(dir).catch((error) => {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw error;
    });
    return;
  }
  for (const name of names) {
    if (!/^owner\.\d+\.[a-f0-9]+\.json$/.test(name) && name !== 'owner.json') return;
    let owner;
    try { owner = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')); }
    catch { return; } // A malformed owner is not proof that its process died.
    if (!owner || typeof owner !== 'object' || Array.isArray(owner)) return;
    if (alive(owner.pid)) return;
    if (name !== 'owner.json' && name !== `owner.${owner.pid}.${owner.token}.json`) return;
    // New owners always publish a fresh, immutable filename. A reaper of an
    // older generation cannot unlink a replacement owner's token file.
    await fs.unlink(path.join(dir, name)).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
  }
  const current = await fs.stat(dir).catch(() => null);
  if (!current || current.ino !== stat.ino) return;
  // Never rm(recursive) or rename the canonical path. rmdir is an atomic
  // empty-directory check: a newly published nonempty owner is not removed.
  await fs.rmdir(dir).catch((error) => {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw error;
  });
}

export async function withMessageFileLock(file, action) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const dir = `${file}.lock`;
  const legacyRecovery = `${dir}.recovery`;
  const started = Date.now();
  for (;;) {
    if (Date.now() - started >= TIMEOUT_MS) {
      throw new Error(`message log ${path.basename(file)} is locked; try again`);
    }
    // Recover claims left by the previous implementation as well. No new
    // recovery guard is needed: immutable token unlink + rmdir is race-safe.
    await reclaim(legacyRecovery);
    try {
      await fs.stat(legacyRecovery);
      await sleep(25 + Math.floor(Math.random() * 40));
      continue;
    } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    const token = randomBytes(16).toString('hex');
    const ownerName = `owner.${process.pid}.${token}.json`;
    const staging = `${dir}.${process.pid}.${token}.claim`;
    await fs.mkdir(staging);
    let acquired = false;
    try {
      await fs.writeFile(path.join(staging, ownerName), JSON.stringify({ pid: process.pid, token }), { flag: 'wx' });
      try {
        // Publication includes the owner; there is no mkdir -> owner gap.
        await fs.rename(staging, dir);
        acquired = true;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error?.code)) throw error;
        await reclaim(dir);
      }
      if (acquired) {
        try { return await action(); }
        finally {
          await fs.unlink(path.join(dir, ownerName));
          await fs.rmdir(dir).catch((error) => {
            if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw error;
          });
        }
      }
    } finally {
      // Only this unpublished, uniquely named staging path is recursive.
      await fs.rm(staging, { recursive: true, force: true });
    }
    await sleep(25 + Math.floor(Math.random() * 40));
  }
}
