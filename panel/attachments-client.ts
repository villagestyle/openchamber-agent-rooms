// Attachment data layer for the room panel (image v1, contract §6).
//
// This module uses only injected dependencies and platform-neutral logic. The
// panel passes in its transport and object-URL factory; the Node test passes
// fakes, so the same chunking, retry and cache rules run without a browser or
// a running service.

const DEFAULT_CHUNK_BYTES = 32 * 1024;
const DEFAULT_RETRIES = 2;
const DEFAULT_BLOB_LIMIT = 24;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export type AttachmentTransport = {
  create(
    roomId: string,
    input: { name: string; bytes: number; sha256: string },
  ): Promise<{
    attachment: { id: string; name: string; bytes: number };
    received: number;
    chunkBytes: number;
  }>;
  chunk(
    roomId: string,
    id: string,
    offset: number,
    data: string,
  ): Promise<{ received: number; complete: boolean }>;
};

export type UploadDeps = {
  transport: AttachmentTransport;
  digest: (bytes: Uint8Array) => Promise<string>; // lowercase 64 hex
  chunkBytes?: number; // default 32768, the service's frozen FILE_CHUNK_BYTES
  retries?: number; // default 2, network/5xx failures of one chunk only
  onProgress?: (fileId: string, sent: number, total: number) => void;
};

export type UploadedRef = { id: string; name: string; bytes: number };

// A resume point: the service already holds `offset` bytes of this attachment id.
// `uploadOne` skips `create()` and continues from that offset. The service
// requires `offset === file.received` exactly (AR_ATTACHMENT_OFFSET otherwise),
// so callers must pass the offset the service reported, never a local guess.
export type UploadResume = { id: string; offset: number };

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : fallback;
}

function retryBudget(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : DEFAULT_RETRIES;
}

function errorStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && Number.isFinite(status) ? status : null;
}

// A chunk may be retried only when the failure can be transient: a network
// error (no HTTP status at all) or a 5xx answer. A 4xx is the service saying
// the request itself is wrong (expired, offset, checksum, already sent), so
// retrying it would burn the budget and hide the code the UI must triage on.
function isRetryableChunkError(error: unknown): boolean {
  const status = errorStatus(error);
  return status === null || status >= 500;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// Base64 of `bytes.subarray(offset, offset + size)`, clamped to the buffer end.
// Hand-rolled on purpose: `btoa` is browser-only, `Buffer` is Node-only, and
// this file is bundled into the browser IIFE.
export function encodeChunk(bytes: Uint8Array, offset: number, size: number): string {
  const total = bytes ? bytes.length : 0;
  const start = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
  const wanted = Number.isFinite(size) ? Math.max(0, Math.trunc(size)) : 0;
  const end = Math.min(total, start + wanted);
  if (start >= end) return '';
  let out = '';
  let index = start;
  for (; index + 3 <= end; index += 3) {
    const n = (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
    out += BASE64_ALPHABET[(n >>> 18) & 63] + BASE64_ALPHABET[(n >>> 12) & 63]
      + BASE64_ALPHABET[(n >>> 6) & 63] + BASE64_ALPHABET[n & 63];
  }
  const rest = end - index;
  if (rest === 1) {
    const n = bytes[index] << 16;
    out += BASE64_ALPHABET[(n >>> 18) & 63] + BASE64_ALPHABET[(n >>> 12) & 63] + '==';
  } else if (rest === 2) {
    const n = (bytes[index] << 16) | (bytes[index + 1] << 8);
    out += BASE64_ALPHABET[(n >>> 18) & 63] + BASE64_ALPHABET[(n >>> 12) & 63]
      + BASE64_ALPHABET[(n >>> 6) & 63] + '=';
  }
  return out;
}

// Creates a pending file, sends every chunk in order and returns the finished
// reference. Errors from the transport are rethrown untouched so `status` and
// `code` (AR_ATTACHMENT_*) survive for the UI.
export async function uploadOne(
  roomId: string,
  file: { name: string; bytes: Uint8Array },
  deps: UploadDeps & { resume?: UploadResume | null },
): Promise<UploadedRef> {
  const bytes = file ? file.bytes : null;
  const total = bytes ? bytes.length : 0;
  // The service sniffs every finished upload, so zero bytes can never become
  // an image; rejecting here avoids leaving a pending record behind.
  if (!bytes || total === 0) throw new Error('An empty file cannot be uploaded.');

  const chunkBytes = positiveInt(deps.chunkBytes, DEFAULT_CHUNK_BYTES);
  const retries = retryBudget(deps.retries);

  // Resume: the pending record already exists on the service, so create() must
  // not run again (it would reserve a second record for the same bytes). The
  // offset has to be exactly what the service holds; anything else is a 409.
  const resume = deps.resume;
  const resumeOffset = resume && Number.isSafeInteger(resume.offset) && resume.offset > 0
    ? Math.min(resume.offset, total)
    : 0;
  const resumeId = resume && typeof resume.id === 'string' && resume.id ? resume.id : null;
  const resuming = Boolean(resumeId) && resumeOffset > 0;

  let shown: { id: string; name: string; bytes: number };
  if (resuming) {
    shown = { id: resumeId as string, name: file.name, bytes: total };
  } else {
    // The checksum covers the local bytes and must exist before the service
    // reserves the pending file: create() never accepts a replacement later.
    const rawDigest = await deps.digest(bytes);
    const sha256 = String(rawDigest === null || rawDigest === undefined ? '' : rawDigest)
      .trim()
      .toLowerCase();
    if (!SHA256_HEX_RE.test(sha256)) throw new Error('The computed SHA-256 digest is not 64 hex characters.');

    const created = await deps.transport.create(roomId, { name: file.name, bytes: total, sha256 });
    const id = String(created && created.attachment ? created.attachment.id : '');
    if (!id) throw new Error('The rooms service did not return an attachment id.');
    shown = { id, name: file.name, bytes: total };
  }

  const id = shown.id;
  let offset = resuming ? resumeOffset : 0;
  let complete = false;
  if (deps.onProgress && offset > 0) deps.onProgress(id, offset, total);
  while (offset < total && !complete) {
    // The last chunk is whatever is left, so it may be shorter than chunkBytes.
    const size = Math.min(chunkBytes, total - offset);
    const data = encodeChunk(bytes, offset, size);
    let attempt = 0;
    let answer: { received: number; complete: boolean } | null = null;
    for (;;) {
      try {
        answer = await deps.transport.chunk(roomId, id, offset, data);
        break;
      } catch (error) {
        // Retries stay on the same offset: the next chunk is chosen only after
        // this one is acknowledged, so nothing is skipped or reordered.
        if (attempt >= retries || !isRetryableChunkError(error)) throw error;
        attempt += 1;
      }
    }
    offset += size;
    complete = Boolean(answer && answer.complete);
    if (deps.onProgress) deps.onProgress(id, offset, total);
  }

  const returned = shown;
  return {
    id,
    name: typeof returned.name === 'string' && returned.name ? returned.name : file.name,
    bytes: typeof returned.bytes === 'number' && Number.isFinite(returned.bytes) && returned.bytes >= 0
      ? returned.bytes
      : total,
  };
}

export type BlobUrls = {
  create: (bytes: Uint8Array, mime: string) => string;
  revoke: (url: string) => void;
};

type BlobEntry = { url: string; refs: number };

// Object-URL cache keyed by attachment id (an id's bytes never change during
// its lifetime). `limit` bounds how many URLs exist at once; the caller must
// pass bytes again after the last release, because reaching zero references
// revokes and forgets the entry immediately.
export function makeBlobCache(api: BlobUrls, limit = DEFAULT_BLOB_LIMIT): {
  acquire(key: string, bytes?: { data: Uint8Array; mime: string }): string | null;
  release(key: string): void;
  drop(key: string): boolean;
  clear(): void;
  readonly size: number;
} {
  const entries = new Map<string, BlobEntry>();
  const max = positiveInt(limit, 1);

  // Map iteration follows insertion order, so re-inserting a key on every hit
  // keeps the first key as the least recently used one.
  function touch(key: string, entry: BlobEntry): void {
    entries.delete(key);
    entries.set(key, entry);
  }

  function forget(key: string): void {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    api.revoke(entry.url);
  }

  // LRU eviction is strict: when a new key pushes the cache over `limit`, the
  // least recently used entry loses its URL even if the panel still holds a
  // reference. Because a single `revoke` happens here and the entry is gone,
  // a later release/drop/clear of that key can never revoke it twice.
  function evict(): void {
    while (entries.size > max) {
      const oldest = entries.keys().next();
      if (oldest.done) return;
      forget(oldest.value);
    }
  }

  return {
    acquire(key: string, bytes?: { data: Uint8Array; mime: string }): string | null {
      const hit = entries.get(key);
      if (hit) {
        hit.refs += 1;
        touch(key, hit);
        return hit.url;
      }
      // A miss without bytes cannot produce a URL; the caller has to fetch the
      // attachment bytes again before it can show the image.
      if (!bytes) return null;
      const entry: BlobEntry = { url: api.create(bytes.data, bytes.mime), refs: 1 };
      entries.set(key, entry);
      evict();
      return entry.url;
    },
    release(key: string): void {
      const entry = entries.get(key);
      if (!entry) return;
      entry.refs -= 1;
      if (entry.refs <= 0) forget(key);
    },
    drop(key: string): boolean {
      if (!entries.has(key)) return false;
      forget(key);
      return true;
    },
    clear(): void {
      for (const key of [...entries.keys()]) forget(key);
    },
    get size(): number {
      return entries.size;
    },
  };
}
