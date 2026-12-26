// Local-only Markdown export to the user's Downloads folder.
//
// The service writes the exact UTF-8 bytes of the loaded document (`content`)
// into a single-level `.md` file inside <homedir>/Downloads and never logs or
// echoes the body. Existing files are never overwritten: candidates are created
// exclusively (`wx`) and rewritten as `name (1).md`, `name (2).md`, ... up to a
// bounded number of attempts. A failed write removes only the file created by
// this very call.

import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { docExportFilename } from '../shared/doc-export.ts';

export const DEFAULT_DOC_EXPORT_MAX_ATTEMPTS = 100;
const UNAVAILABLE_MESSAGE = '无法写入下载文件夹。';
const SYMLINK_MESSAGE = '无法写入下载文件夹：下载目录不能是符号链接。';
const NOT_DIRECTORY_MESSAGE = '无法写入下载文件夹：下载目录不可用。';
const BUSY_NAME_MESSAGE = '无法写入下载文件夹：同名文件过多。';

export class DocExportError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'DocExportError';
    this.status = status;
  }
}

export type DocExportInput = { title?: unknown; content?: unknown };
export type DocExportResult = { fileName: string; path: string };
export type DocExportSaveOptions = {
  /** Test seam: defaults to os.homedir()/Downloads. */
  downloadsDir?: string;
  /** Bounded number of candidate names tried (name, name (1), ...). */
  maxAttempts?: number;
  /** Test seam: replaces the byte write on the exclusively opened handle. */
  writeBytes?: (handle: FileHandle, bytes: Buffer) => Promise<void>;
};

export function defaultDocExportDownloadsDir(): string {
  return path.join(os.homedir(), 'Downloads');
}

/** Server-side single-level filename validation; never trust a caller-supplied path. */
export function assertSafeDocExportName(fileName: string): void {
  if (typeof fileName !== 'string' || !fileName
    || fileName === '.' || fileName === '..'
    || /[\\/:*?"<>|\x00-\x1f\x7f]/.test(fileName)
    || fileName.includes('..')
    || path.posix.basename(fileName) !== fileName
    || path.win32.basename(fileName) !== fileName
    || !/\.md$/i.test(fileName)) {
    throw new DocExportError(400, '导出文件名不合法。');
  }
  const base = fileName.split('.')[0] ?? '';
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(base)) {
    throw new DocExportError(400, '导出文件名不合法。');
  }
}

/** Resolve a sanitized single-level filename under downloadsDir, rejecting escapes. */
export function resolveDocExportTarget(downloadsDir: string, fileName: string): string {
  assertSafeDocExportName(fileName);
  const dir = path.resolve(downloadsDir);
  const target = path.resolve(dir, fileName);
  if (path.dirname(target) !== dir || path.basename(target) !== fileName) {
    throw new DocExportError(400, '导出文件名不合法。');
  }
  return target;
}

export function docExportCollisionName(fileName: string, attempt: number): string {
  if (!Number.isInteger(attempt) || attempt <= 0) return fileName;
  const match = /\.md$/i.exec(fileName);
  const suffix = match ? match[0] : '.md';
  const base = match ? fileName.slice(0, -suffix.length) : fileName;
  return `${base} (${attempt})${suffix}`;
}

function validateInput(input: unknown): { title: string; content: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new DocExportError(400, '请求体必须是 JSON 对象。');
  }
  const { title, content } = input as { title?: unknown; content?: unknown };
  if (typeof content !== 'string') throw new DocExportError(400, '文档内容必须是文本。');
  if (title !== undefined && typeof title !== 'string') throw new DocExportError(400, '文档标题必须是文本。');
  return { title: title ?? '', content };
}

async function ensureDownloadsDir(rawDir: string): Promise<{ downloadsDir: string; realDir: string }> {
  if (typeof rawDir !== 'string' || !rawDir.trim()) throw new DocExportError(500, NOT_DIRECTORY_MESSAGE);
  const downloadsDir = path.resolve(rawDir);
  let exists = true;
  try {
    const info = await fs.lstat(downloadsDir);
    if (info.isSymbolicLink()) throw new DocExportError(500, SYMLINK_MESSAGE);
    if (!info.isDirectory()) throw new DocExportError(500, NOT_DIRECTORY_MESSAGE);
  } catch (error) {
    if (error instanceof DocExportError) throw error;
    if ((error as { code?: unknown }).code === 'ENOENT') exists = false;
    else throw new DocExportError(500, UNAVAILABLE_MESSAGE);
  }
  if (!exists) {
    try {
      await fs.mkdir(downloadsDir, { recursive: true });
    } catch {
      throw new DocExportError(500, UNAVAILABLE_MESSAGE);
    }
  }
  // Re-check after creation: never follow a symlink/junction Downloads folder.
  let info: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    info = await fs.lstat(downloadsDir);
  } catch {
    throw new DocExportError(500, UNAVAILABLE_MESSAGE);
  }
  if (info.isSymbolicLink()) throw new DocExportError(500, SYMLINK_MESSAGE);
  if (!info.isDirectory()) throw new DocExportError(500, NOT_DIRECTORY_MESSAGE);
  try {
    return { downloadsDir, realDir: await fs.realpath(downloadsDir) };
  } catch {
    throw new DocExportError(500, UNAVAILABLE_MESSAGE);
  }
}

async function removeCreatedFile(target: string, identity: { dev: bigint; ino: bigint } | undefined): Promise<void> {
  try {
    if (identity) {
      const current = await fs.lstat(target, { bigint: true });
      if (current.isSymbolicLink() || !current.isFile()
        || current.dev !== identity.dev || current.ino !== identity.ino) {
        return;
      }
    }
    await fs.unlink(target);
  } catch {
    // Best-effort cleanup only; never touch anything but this call's own file.
  }
}

export async function saveDocExport(input: DocExportInput, options: DocExportSaveOptions = {}): Promise<DocExportResult> {
  const { title, content } = validateInput(input);
  const maxAttempts = options.maxAttempts ?? DEFAULT_DOC_EXPORT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10_000) {
    throw new DocExportError(500, UNAVAILABLE_MESSAGE);
  }
  const bytes = Buffer.from(content, 'utf8');
  const written = docExportFilename(title);
  const rawDir = options.downloadsDir ?? defaultDocExportDownloadsDir();
  const { downloadsDir, realDir } = await ensureDownloadsDir(rawDir);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const fileName = docExportCollisionName(written, attempt);
    const target = resolveDocExportTarget(downloadsDir, fileName);
    if (path.dirname(target) !== downloadsDir) throw new DocExportError(500, UNAVAILABLE_MESSAGE);
    let handle: FileHandle | undefined;
    let created = false;
    let identity: { dev: bigint; ino: bigint } | undefined;
    try {
      handle = await fs.open(target, 'wx');
      created = true;
      const opened = await handle.stat({ bigint: true });
      identity = { dev: opened.dev, ino: opened.ino };
      if (options.writeBytes) await options.writeBytes(handle, bytes);
      else await handle.writeFile(bytes);
      await handle.close();
      handle = undefined;
      // Resolve after writing: the file must still be a plain file directly in
      // the resolved Downloads folder that was verified before the write.
      const realTarget = await fs.realpath(target);
      const realDirNow = await fs.realpath(downloadsDir);
      const after = await fs.lstat(target, { bigint: true });
      if (after.isSymbolicLink() || !after.isFile()
        || after.dev !== identity.dev || after.ino !== identity.ino
        || path.dirname(realTarget) !== realDir || realDirNow !== realDir) {
        throw new DocExportError(500, NOT_DIRECTORY_MESSAGE);
      }
      return { fileName, path: target };
    } catch (error) {
      if (handle) {
        try { await handle.close(); } catch { /* cleanup continues below */ }
      }
      if (created) await removeCreatedFile(target, identity);
      if (error instanceof DocExportError) throw error;
      if (!created && (error as { code?: unknown })?.code === 'EEXIST') continue;
      throw new DocExportError(500, UNAVAILABLE_MESSAGE);
    }
  }
  throw new DocExportError(409, BUSY_NAME_MESSAGE);
}
