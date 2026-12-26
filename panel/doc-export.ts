/**
 * Panel-side helpers for exporting the currently loaded Markdown document.
 *
 * The Panel sends the already loaded original content to the local service and
 * waits for its saved path. These helpers are pure so Node tests can exercise
 * validation, feedback copy and toast text limits directly.
 */
export { docExportFilename } from '../shared/doc-export.ts';

export const DOC_EXPORT_PATH = '/docs/export';
export const DOC_EXPORT_TOAST_LIMIT = 500;
export const DOC_EXPORT_CONTENT_UNAVAILABLE = '导出失败：文档内容不可用';
export const DOC_EXPORT_SUCCESS_PREFIX = '已保存到：';

export type DocExportResult = { ok: true; fileName: string; path: string };
export type DocExportFailureKind = 'unreachable' | 'rejected' | 'write' | 'invalid-response';
export type DocExportFailure = { kind: DocExportFailureKind; status?: number };
export type DocExportSuccessToast = { kind: 'success'; message: string; copy: { text: string } };
export type DocExportErrorToast = { kind: 'error'; message: string };
export type DocExportToast = DocExportSuccessToast | DocExportErrorToast;

function isAbsolutePathLike(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\/.test(value) || /^\//.test(value);
}

/** A success response is trustworthy only with ok:true and a usable saved path. */
export function isDocExportResult(value: unknown): value is DocExportResult {
  if (value === null || typeof value !== 'object') return false;
  const answer = value as Record<string, unknown>;
  if (answer.ok !== true) return false;
  if (typeof answer.fileName !== 'string' || typeof answer.path !== 'string') return false;
  if (/[\u0000-\u001f\u007f]/.test(answer.fileName) || /[\u0000-\u001f\u007f]/.test(answer.path)) return false;
  if (answer.fileName.trim() === '' || answer.path.trim() === '') return false;
  if (!isAbsolutePathLike(answer.path)) return false;
  const leaf = answer.path.slice(Math.max(answer.path.lastIndexOf('/'), answer.path.lastIndexOf('\\')) + 1);
  return leaf === answer.fileName;
}

/** Truncate toast text by Unicode code points; copy.text keeps the full path. */
export function truncateDocExportToast(message: string, limit = DOC_EXPORT_TOAST_LIMIT): string {
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DOC_EXPORT_TOAST_LIMIT;
  const chars = Array.from(message);
  if (chars.length <= max) return message;
  if (max === 0) return '';
  if (max === 1) return '…';
  return `${chars.slice(0, max - 1).join('')}…`;
}

export function docExportSuccessText(path: string): string {
  return `${DOC_EXPORT_SUCCESS_PREFIX}${path}`;
}

export function docExportSuccessToast(path: string): DocExportSuccessToast {
  return {
    kind: 'success',
    message: truncateDocExportToast(docExportSuccessText(path)),
    copy: { text: path },
  };
}

export function docExportErrorToast(message: string): DocExportErrorToast {
  return { kind: 'error', message: truncateDocExportToast(message) };
}

export function docExportFailureFromError(error: unknown): DocExportFailure {
  const status = error !== null && typeof error === 'object'
    && typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status
    : NaN;
  if (Number.isFinite(status)) {
    if (status >= 400 && status < 500) return { kind: 'rejected', status: Math.trunc(status) };
    if (status >= 500) return { kind: 'write', status: Math.trunc(status) };
  }
  return { kind: 'unreachable' };
}

/** Category-only failure copy: never echoes a path or raw document detail. */
export function docExportFailureText(kind: DocExportFailureKind, status?: number): string {
  switch (kind) {
    case 'unreachable':
      return '导出失败：无法连接本地服务，请重试。';
    case 'rejected':
      return status
        ? `导出失败：服务拒绝导出请求（HTTP ${status}），请重试。`
        : '导出失败：服务拒绝导出请求，请重试。';
    case 'write':
      return status
        ? `导出失败：写入下载文件夹失败（HTTP ${status}），请重试。`
        : '导出失败：写入下载文件夹失败，请重试。';
    case 'invalid-response':
      return '导出失败：服务未返回有效的保存路径，请重试。';
  }
}
