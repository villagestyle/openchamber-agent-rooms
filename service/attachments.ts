// Local-only opaque image files. File names are labels, never paths. No
// attachment bytes or paths enter Hub sync.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { containsSessionIdText } from '../shared/session-id-text.js';
import {
  IMAGE_EXT_TO_MIME,
  IMAGE_MIME_TO_EXT,
  IMAGE_SNIFF_BYTES,
  detectImageMeta,
  type ImageExt,
  type ImageMime,
  type ImageMeta,
} from './image-meta.ts';

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const FILE_CHUNK_BYTES = 32 * 1024;
export const MAX_MESSAGE_FILES = 4;
export const MAX_ROOM_BYTES = 500 * 1024 * 1024;
export const MAX_ROOM_FILES = 500;
export const MAX_PENDING_FILES = 8;
export const PENDING_TTL_MS = 24 * 60 * 60 * 1000;

const FILE_ID = /^f_[a-f0-9]{24}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const BASE64_CHUNK = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_CHUNK_CHARS = Math.ceil(FILE_CHUNK_BYTES / 3) * 4;
const IMAGE_EXTS = Object.keys(IMAGE_EXT_TO_MIME) as ImageExt[];

export type AttachmentRef = {
  id: string;
  name: string;
  bytes: number;
  mime: ImageMime;
  width: number;
  height: number;
  ext: ImageExt;
};

type StoredFile = {
  id: string;
  name: string;
  bytes: number;
  sha256: string;
  received: number;
  createdAt: number;
  messageId?: string;
  // These four exist iff received === bytes, and are absent otherwise.
  mime?: ImageMime;
  ext?: ImageExt;
  width?: number;
  height?: number;
};
type Index = { v: 1; files: StoredFile[] };

export class AttachmentError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}

const fail = (status: number, code: string, message: string, details?: Record<string, unknown>): never => {
  throw new AttachmentError(status, code, message, details);
};

const safeName = (name: string) =>
  Boolean(name
    && name.length <= 180
    && !/[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(name)
    && name !== '.'
    && name !== '..'
    && !containsSessionIdText(name));

const isPixelSize = (value: unknown) =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65535;

// The four metadata fields are consistent only as a complete set, and only
// for a file whose bytes all arrived.
const hasMeta = (file: StoredFile) => {
  const mime = file.mime as unknown;
  return typeof mime === 'string'
    && Object.prototype.hasOwnProperty.call(IMAGE_MIME_TO_EXT, mime)
    && typeof file.ext === 'string'
    && IMAGE_MIME_TO_EXT[mime as ImageMime] === file.ext
    && isPixelSize(file.width)
    && isPixelSize(file.height);
};
const metaAbsent = (file: StoredFile) =>
  file.mime === undefined && file.ext === undefined && file.width === undefined && file.height === undefined;

// Index writes are read-modify-write, and the service does not hold its store
// lock while attachment bytes are in flight, so serialize per room here.
const roomQueues = new Map<string, Promise<unknown>>();
const serialize = <T>(key: string, task: () => Promise<T>): Promise<T> => {
  const previous = roomQueues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => undefined, () => undefined);
  roomQueues.set(key, tail);
  return run.finally(() => {
    if (roomQueues.get(key) === tail) roomQueues.delete(key);
  });
};

export type AttachmentStore = {
  recover(roomId: string, messages: Array<{ id: string; attachments?: AttachmentRef[] }>): Promise<void>;
  create(roomId: string, input: { name?: unknown; bytes?: unknown; sha256?: unknown }):
    Promise<{ attachment: { id: string; name: string; bytes: number }; received: 0; chunkBytes: number }>;
  upload(roomId: string, id: string, input: { offset?: unknown; data?: unknown }):
    Promise<{ received: number; complete: boolean }>;
  resolve(roomId: string, ids: unknown): Promise<AttachmentRef[]>;
  publish(roomId: string, refs: AttachmentRef[], messageId: string): Promise<void>;
  remove(roomId: string, id: string): Promise<{ removed: true }>;
  downloadChunk(roomId: string, id: string, offset: number):
    Promise<{ attachment: AttachmentRef; offset: number; data: string; nextOffset: number }>;
  rawFile(roomId: string, id: string): Promise<{ path: string; mime: ImageMime; bytes: number; name: string }>;
};

export function attachmentStore(dataDir: string): AttachmentStore {
  const roomKey = (roomId: string) => `${dataDir}\u0000${roomId}`;
  // roomId must come from a resolved room, not directly from a URL parameter.
  const directory = (roomId: string) => {
    if (typeof roomId !== 'string' || !/^r_[a-z0-9_]+$/.test(roomId)) {
      fail(400, 'AR_ATTACHMENT_INVALID_REQUEST', 'Invalid room id.');
    }
    return path.join(dataDir, 'attachments', roomId);
  };
  const assertId = (id: unknown): string => {
    if (typeof id !== 'string' || !FILE_ID.test(id)) {
      fail(400, 'AR_ATTACHMENT_INVALID_ID', 'Invalid attachment id.');
    }
    return id;
  };
  // An in-progress upload lives at <id>.part; once complete it is renamed to
  // <id>.<ext>, so the on-disk path is derived from the stored entry.
  const resolvePath = (roomId: string, file: StoredFile) => {
    const dir = directory(roomId);
    return file.received === file.bytes && file.ext
      ? path.join(dir, `${file.id}.${file.ext}`)
      : path.join(dir, `${file.id}.part`);
  };
  const readIndex = async (roomId: string): Promise<Index> => {
    let index: Index;
    try {
      index = JSON.parse(await fs.readFile(path.join(directory(roomId), 'index.json'), 'utf8')) as Index;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { v: 1, files: [] };
      throw error;
    }
    if (!index || index.v !== 1 || !Array.isArray(index.files) || index.files.length > MAX_ROOM_FILES
      || index.files.some((file) => !file || typeof file !== 'object' || !FILE_ID.test(file.id)
        || typeof file.name !== 'string' || !safeName(file.name)
        || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > MAX_FILE_BYTES
        || typeof file.sha256 !== 'string' || !SHA256.test(file.sha256)
        || !Number.isSafeInteger(file.received) || file.received < 0 || file.received > file.bytes
        || !Number.isFinite(file.createdAt)
        || (file.messageId !== undefined && typeof file.messageId !== 'string')
        || (file.received === file.bytes ? !hasMeta(file) : !metaAbsent(file)))
      || new Set(index.files.map((file) => file.id)).size !== index.files.length) {
      throw new Error('Invalid attachment index.');
    }
    return index;
  };
  const writeIndex = async (roomId: string, index: Index) => {
    const dir = directory(roomId);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = path.join(dir, 'index.json.tmp');
    await fs.writeFile(temp, JSON.stringify(index), { mode: 0o600 });
    await fs.rename(temp, path.join(dir, 'index.json'));
  };
  const ref = (file: StoredFile): AttachmentRef => ({
    id: file.id,
    name: file.name,
    bytes: file.bytes,
    mime: file.mime as ImageMime,
    width: file.width as number,
    height: file.height as number,
    ext: file.ext as ImageExt,
  });
  const find = (index: Index, id: unknown) => {
    const fileId = assertId(id);
    const file = index.files.find((entry) => entry.id === fileId);
    if (!file) fail(404, 'AR_ATTACHMENT_NOT_FOUND', 'Attachment not found in this room.');
    return file;
  };
  const pending = (file: StoredFile) => {
    if (file.messageId) fail(409, 'AR_ATTACHMENT_ALREADY_SENT', 'This attachment was already sent.');
    if (file.createdAt + PENDING_TTL_MS <= Date.now()) {
      fail(410, 'AR_ATTACHMENT_EXPIRED', 'Upload expired. Select the file again.');
    }
  };
  const hashHandle = async (handle: Awaited<ReturnType<typeof fs.open>>, prefix: Buffer, total: number) => {
    const hash = createHash('sha256');
    hash.update(prefix);
    const chunk = Buffer.alloc(FILE_CHUNK_BYTES);
    let position = prefix.length;
    while (position < total) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, total - position), position);
      if (!bytesRead) break;
      hash.update(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest('hex');
  };
  // Dropping an entry must drop every on-disk copy of it. A crash can leave a
  // finished <id>.<ext> beside a still-partial index, so both names go.
  const removeArtifacts = async (roomId: string, id: string) => {
    const dir = directory(roomId);
    await fs.rm(path.join(dir, `${id}.part`), { force: true });
    for (const ext of IMAGE_EXTS) await fs.rm(path.join(dir, `${id}.${ext}`), { force: true });
  };
  // A crash between the completion rename and the index write leaves a finished
  // file at <id>.<ext> while the index still says "partial". The declared length
  // and the client's committed sha256 are the integrity gate, so an adoption is
  // verified, never assumed: anything else leaves the entry untouched and the
  // caller reports the draft as lost. This heals on the next upload instead of
  // turning one unlucky exit into a permanently unreadable attachment.
  const adoptCompleted = async (roomId: string, file: StoredFile): Promise<boolean> => {
    const dir = directory(roomId);
    for (const ext of IMAGE_EXTS) {
      const candidate = path.join(dir, `${file.id}.${ext}`);
      const stats = await fs.stat(candidate).then((value) => value, () => null);
      // A completed file is exactly the declared length; anything else is a
      // leftover that must not be promoted.
      if (!stats || !stats.isFile() || stats.size !== file.bytes) continue;
      const handle = await fs.open(candidate, 'r');
      let header: Buffer;
      let digest: string;
      try {
        const raw = Buffer.alloc(Math.min(file.bytes, IMAGE_SNIFF_BYTES));
        const { bytesRead } = await handle.read(raw, 0, raw.length, 0);
        header = raw.subarray(0, bytesRead);
        digest = await hashHandle(handle, header, file.bytes);
      } finally {
        await handle.close();
      }
      const meta = detectImageMeta(header);
      // The length, the sniffed type, the extension on disk and the digest all
      // have to agree before the entry is treated as complete.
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

  const store: AttachmentStore = {
    // The message log is authoritative. Repair a crash between appending a
    // message and updating this index before expiring/removing any draft.
    recover(roomId, messages) {
      return serialize(roomKey(roomId), async () => {
        const index = await readIndex(roomId);
        let changed = false;
        for (const message of messages) {
          for (const entry of message.attachments ?? []) {
            const file = index.files.find((candidate) => candidate.id === entry.id);
            if (file && !file.messageId) { file.messageId = message.id; changed = true; }
          }
        }
        if (changed) await writeIndex(roomId, index);
      });
    },

    create(roomId, input) {
      return serialize(roomKey(roomId), async () => {
        const name = typeof input?.name === 'string' ? input.name.trim() : '';
        if (!safeName(name)) {
          fail(400, 'AR_ATTACHMENT_INVALID_NAME', 'Use a file name of 1–180 characters, without paths or control characters.');
        }
        const bytes = input?.bytes;
        if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
          fail(400, 'AR_ATTACHMENT_INVALID_REQUEST', 'A non-negative whole file size is required.');
        }
        if (bytes > MAX_FILE_BYTES) {
          fail(413, 'AR_ATTACHMENT_TOO_LARGE', 'Each file is limited to 20 MiB.', { limitBytes: MAX_FILE_BYTES });
        }
        const sha256 = typeof input?.sha256 === 'string' ? input.sha256 : '';
        if (!SHA256.test(sha256)) {
          fail(400, 'AR_ATTACHMENT_INVALID_REQUEST', 'A lowercase SHA-256 digest is required.');
        }
        // An empty file can never pass the image gate, and the index invariant
        // reserves "received === bytes" for entries that carry sniffed metadata.
        if (bytes === 0) {
          fail(400, 'AR_ATTACHMENT_NOT_IMAGE', 'An empty file is not an image.');
        }
        const index = await readIndex(roomId);
        const expired = index.files.filter((file) => !file.messageId && file.createdAt + PENDING_TTL_MS <= Date.now());
        for (const file of expired) await removeArtifacts(roomId, file.id);
        index.files = index.files.filter((file) => !expired.includes(file));
        if (expired.length) await writeIndex(roomId, index);
        if (index.files.filter((file) => !file.messageId).length >= MAX_PENDING_FILES) {
          fail(409, 'AR_ATTACHMENT_TOO_MANY_PENDING', 'Too many pending files in this room. Remove a draft or wait for its 24-hour expiry.');
        }
        if (index.files.length >= MAX_ROOM_FILES
          || index.files.reduce((sum, file) => sum + file.bytes, 0) + bytes > MAX_ROOM_BYTES) {
          fail(413, 'AR_ATTACHMENT_ROOM_FULL', 'The room attachment limit is 500 MiB / 500 files.', {
            limitBytes: MAX_ROOM_BYTES,
            limitFiles: MAX_ROOM_FILES,
          });
        }
        const file: StoredFile = {
          id: `f_${randomBytes(12).toString('hex')}`,
          name,
          bytes,
          sha256,
          received: 0,
          createdAt: Date.now(),
        };
        await fs.mkdir(directory(roomId), { recursive: true, mode: 0o700 });
        await fs.writeFile(resolvePath(roomId, file), new Uint8Array(), { flag: 'wx', mode: 0o600 });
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
        if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
          || typeof data !== 'string' || !data.length || data.length > MAX_CHUNK_CHARS || !BASE64_CHUNK.test(data)) {
          fail(400, 'AR_ATTACHMENT_INVALID_REQUEST', 'A valid offset and base64 chunk of at most 32 KiB are required.');
        }
        const buffer = Buffer.from(data, 'base64');
        if (buffer.toString('base64') !== data || buffer.length > FILE_CHUNK_BYTES || offset + buffer.length > file.bytes) {
          fail(400, 'AR_ATTACHMENT_INVALID_REQUEST', 'Invalid chunk or declared file size exceeded.');
        }
        const partPath = resolvePath(roomId, file);
        let meta: ImageMeta | null = null;
        let notImage = false;
        let checksumFailed = false;
        let changed = false;
        // The .part exists for every live draft, so one stat keeps the common
        // path cheap. Its absence has exactly two meanings: a crash between the
        // completion rename and the index write, or bytes that are simply gone.
        if (!(await fs.stat(partPath).then((stats) => stats.isFile(), () => false))) {
          if (file.received < file.bytes && await adoptCompleted(roomId, file)) {
            // Verified complete: report it instead of failing on a missing .part.
            await writeIndex(roomId, index);
            return { received: file.received, complete: true };
          }
          // A bare ENOENT would be a 500 the client cannot act on, so surface
          // the loss as the expired draft it effectively is.
          fail(410, 'AR_ATTACHMENT_EXPIRED', 'Upload data is gone. Select the file again.');
        }
        const handle = await fs.open(partPath, 'r+');
        try {
          if (offset < file.received && offset + buffer.length <= file.received) {
            // An acknowledgement can be lost: exact replay is safe, overwrite is not.
            const previous = Buffer.alloc(buffer.length);
            const { bytesRead } = await handle.read(previous, 0, previous.length, offset);
            if (bytesRead !== previous.length || !buffer.equals(previous)) {
              fail(409, 'AR_ATTACHMENT_CONFLICT', 'Chunk conflicts with uploaded bytes.');
            }
          } else {
            if (offset !== file.received) {
              fail(409, 'AR_ATTACHMENT_OFFSET', `Expected offset ${file.received}.`, { expected: file.received });
            }
            let written = 0;
            while (written < buffer.length) {
              const result = await handle.write(buffer, written, buffer.length - written, offset + written);
              if (!result.bytesWritten) throw new Error('Could not write attachment bytes.');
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
          fail(400, 'AR_ATTACHMENT_NOT_IMAGE', 'Attachments must be a valid PNG, GIF, JPEG or WebP image.');
        }
        if (checksumFailed) {
          await writeIndex(roomId, index);
          fail(422, 'AR_ATTACHMENT_CHECKSUM', 'The file checksum did not match; the upload was reset. Send again to retry.');
        }
        if (meta) {
          // Rename only after the handle is closed: Windows refuses to rename
          // a file that is still open. Set the metadata before the single
          // index write so received === bytes always travels with a full set.
          await fs.rename(partPath, path.join(directory(roomId), `${file.id}.${meta.ext}`));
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
        if (ids === undefined) return [];
        if (!Array.isArray(ids) || ids.length > MAX_MESSAGE_FILES || ids.some((id) => typeof id !== 'string')
          || new Set(ids).size !== ids.length) {
          fail(400, 'AR_ATTACHMENT_INVALID_REQUEST', 'Attach at most 4 unique file ids.');
        }
        const index = await readIndex(roomId);
        let healed = false;
        const refs: AttachmentRef[] = [];
        for (const id of ids as string[]) {
          const file = find(index, id);
          pending(file);
          // Same crash window as upload, but the user may never retry the last
          // chunk: a finished file whose index write was lost is verified and
          // adopted here so the draft stays sendable.
          if (file.received < file.bytes && await adoptCompleted(roomId, file)) healed = true;
          if (file.received !== file.bytes || !hasMeta(file)) {
            fail(409, 'AR_ATTACHMENT_INCOMPLETE', 'Finish uploading each file before sending.');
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
        if (file.messageId) fail(409, 'AR_ATTACHMENT_ALREADY_SENT', 'Sent attachments cannot be removed as drafts.');
        await removeArtifacts(roomId, file.id);
        index.files = index.files.filter((entry) => entry.id !== id);
        await writeIndex(roomId, index);
        return { removed: true };
      });
    },

    downloadChunk(roomId, id, offset) {
      return serialize(roomKey(roomId), async () => {
        const file = find(await readIndex(roomId), id);
        if (!file.messageId) fail(404, 'AR_ATTACHMENT_NOT_FOUND', 'Attachment has not been sent.');
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.bytes) {
          fail(400, 'AR_ATTACHMENT_INVALID_REQUEST', 'Invalid download offset.');
        }
        const buffer = Buffer.alloc(Math.min(FILE_CHUNK_BYTES, file.bytes - offset));
        const handle = await fs.open(resolvePath(roomId, file), 'r');
        try {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
          if (bytesRead !== buffer.length) throw new Error('Attachment data is incomplete.');
        } finally {
          await handle.close();
        }
        return { attachment: ref(file), offset, data: buffer.toString('base64'), nextOffset: offset + buffer.length };
      });
    },

    rawFile(roomId, id) {
      return serialize(roomKey(roomId), async () => {
        const file = find(await readIndex(roomId), id);
        if (!file.messageId) fail(404, 'AR_ATTACHMENT_NOT_FOUND', 'Attachment has not been sent.');
        return { path: resolvePath(roomId, file), mime: file.mime as ImageMime, bytes: file.bytes, name: file.name };
      });
    },
  };
  return store;
}
