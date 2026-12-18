import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// Atomic replacement writes a sibling temp file and renames it over the
// target. On Windows a rename over an existing file can fail briefly with
// EPERM/EACCES/EBUSY while an indexer, antivirus scanner or another reader
// still holds a handle. Retry only those codes, with a hard attempt limit and
// a hard total window; everything else fails on the first attempt.
export const ATOMIC_RENAME_MAX_ATTEMPTS = 5;
export const ATOMIC_RENAME_RETRY_WINDOW_MS = 1_000;
export const ATOMIC_RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200];
export const ATOMIC_RENAME_RETRYABLE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

// Orphan cleanup only considers temp files created by this service's
// `${target}.${pid}.${8-hex}.tmp` naming: the rooms store in the data
// directory root and the plugin-status runtime telemetry in the runtime
// directory. Valid data files and any non-matching file are never candidates.
export const ORPHAN_TEMP_STALE_MS = 10 * 60_000;
const ORPHAN_TEMP_NAME_RE = /^(?:rooms\.json|plugin-status\.json)\.([1-9][0-9]*)\.([0-9a-f]{8})\.tmp$/;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function defaultIsProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH is the only proof that the owner is gone. EPERM (or anything
    // else) means the pid exists or cannot be inspected: keep the temp file.
    return error?.code !== 'ESRCH';
  }
}

export function createWriteTempPath(target) {
  return `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
}

/**
 * Rename `from` over `to` with a bounded retry for transient Windows rename
 * errors. Returns the number of attempts used on success. Non-retryable
 * errors are thrown unchanged on the first attempt; retry exhaustion throws
 * an error with `code` and `attempts` set from the last failure.
 */
export async function renameWithRetry(from, to, options = {}) {
  const rename = options.rename ?? fs.rename;
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? ATOMIC_RENAME_MAX_ATTEMPTS));
  const windowMs = Math.max(0, options.retryWindowMs ?? ATOMIC_RENAME_RETRY_WINDOW_MS);
  const delays = Array.isArray(options.retryDelaysMs) && options.retryDelaysMs.length
    ? options.retryDelaysMs
    : ATOMIC_RENAME_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const startedAt = now();
  let attempts = 0;
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attempts = attempt;
    try {
      await rename(from, to);
      return { attempts };
    } catch (error) {
      lastError = error;
      if (!ATOMIC_RENAME_RETRYABLE_CODES.has(error?.code)) throw error;
      if (attempt >= maxAttempts) break;
      const elapsed = now() - startedAt;
      if (elapsed >= windowMs) break;
      const requested = Number(delays[Math.min(attempt - 1, delays.length - 1)]);
      const delay = Number.isFinite(requested) && requested > 0 ? requested : 0;
      const wait = Math.min(delay, windowMs - elapsed);
      if (wait > 0) await sleep(wait);
    }
  }

  const code = lastError?.code ?? 'UNKNOWN';
  const detail = lastError?.message ?? String(lastError);
  const error = new Error(
    `Could not atomically replace ${path.basename(to)} after ${attempts} attempt${attempts === 1 ? '' : 's'} (${code}): ${detail}`,
    { cause: lastError },
  );
  error.code = lastError?.code;
  error.attempts = attempts;
  throw error;
}

// Serialize writes to the same target inside this process. Each temp file is
// still unique and the rename is atomic, but avoiding same-process rename
// contention on Windows prevents EPERM bursts when callers write concurrently.
const targetWriteQueues = new Map();

function enqueueTargetWrite(target, task) {
  const key = path.resolve(target);
  const previous = targetWriteQueues.get(key) ?? Promise.resolve();
  const run = previous.then(task);
  const tail = run.then(() => undefined, () => undefined);
  targetWriteQueues.set(key, tail);
  return run.finally(() => {
    if (targetWriteQueues.get(key) === tail) targetWriteQueues.delete(key);
  });
}

/** Write `content` to a sibling temp file then atomically rename it over
 * `target`. Same-process writes to one target are serialized; each call uses
 * its own temp file and on failure removes it while leaving the previous
 * target content untouched.
 */
export function atomicWriteFile(target, content, options = {}) {
  return enqueueTargetWrite(target, async () => {
    const encoding = options.encoding ?? 'utf8';
    const writeFile = options.writeFile ?? fs.writeFile;
    const rm = options.rm ?? fs.rm;
    const tmp = createWriteTempPath(target);
    try {
      await writeFile(tmp, content, { encoding });
      await renameWithRetry(tmp, target, options);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  });
}

/**
 * Remove stale orphaned `rooms.json.<pid>.<8-hex>.tmp` / `plugin-status.json.<pid>.<8-hex>.tmp`
 * files whose owner PID is no longer alive. A temp file is removed only when
 * its name matches the service pattern, it is a regular file (not a
 * directory/symlink), it is at least `staleMs` old, and its owner PID is
 * confirmed dead. Live PIDs (including this process and a recycled PID) are
 * always kept, so an in-use temp file is never deleted. Errors are reported
 * per file and never abort the sweep.
 */
export async function sweepOrphanedWriteTemps(directory, options = {}) {
  const staleMs = Number.isFinite(options.staleMs) && options.staleMs >= 0
    ? options.staleMs
    : ORPHAN_TEMP_STALE_MS;
  const now = options.now ?? Date.now();
  const selfPid = options.selfPid ?? process.pid;
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const result = {
    scanned: 0,
    removed: [],
    keptRecent: 0,
    keptLive: 0,
    skipped: 0,
    failed: [],
  };

  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return result;
    throw error;
  }

  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry.name;
    const match = ORPHAN_TEMP_NAME_RE.exec(name);
    if (!match) continue;
    result.scanned += 1;

    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      result.skipped += 1;
      continue;
    }

    const file = path.join(directory, name);
    let stat;
    try {
      stat = await fs.lstat(file);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      result.failed.push({ name, code: error?.code ?? 'UNKNOWN' });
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
    // Re-check liveness immediately before unlink to narrow the PID-reuse race.
    if (isProcessAlive(pid)) {
      result.keptLive += 1;
      continue;
    }

    try {
      await fs.unlink(file);
      result.removed.push(name);
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      result.failed.push({ name, code: error?.code ?? 'UNKNOWN' });
    }
  }

  return result;
}
