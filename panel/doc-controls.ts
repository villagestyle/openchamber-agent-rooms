export type DocScope = 'active' | 'archived';
export type DocCounts = { active: number; archived: number; total: number };

export const DOC_BULK_LIMIT = 200;
export const DOC_BULK_PREVIEW_LIMIT = 5;

export function docIsArchived(doc: { archivedAt?: number | null }): boolean {
  return doc.archivedAt != null;
}

export function docTitleMatches(title: string, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return true;
  return title.trim().toLocaleLowerCase().includes(needle);
}

export function filterDocs<T extends { title: string; archivedAt?: number | null }>(
  docs: T[],
  scope: DocScope,
  query: string,
): T[] {
  const wantArchived = scope === 'archived';
  return docs.filter((doc) => docIsArchived(doc) === wantArchived && docTitleMatches(doc.title, query));
}

export function computeDocCounts(docs: Array<{ archivedAt?: number | null }>): DocCounts {
  let active = 0;
  let archived = 0;
  for (const doc of docs) {
    if (docIsArchived(doc)) archived += 1;
    else active += 1;
  }
  return { active, archived, total: active + archived };
}

/**
 * U2 truth table for the archived bulk selection:
 * search changes clear everything; refreshes, range switches and rooms-changed
 * keep only ids that still exist and are still archived; room switches clear.
 */
export function preserveArchivedSelection(
  selected: Iterable<string>,
  docs: Array<{ id: string; archivedAt?: number | null }>,
): Set<string> {
  const archived = new Set(
    docs.filter((doc) => docIsArchived(doc)).map((doc) => doc.id),
  );
  const next = new Set<string>();
  for (const id of selected) {
    if (archived.has(id)) next.add(id);
  }
  return next;
}

export function selectFirstArchived(ids: string[], limit = DOC_BULK_LIMIT): { ids: string[]; truncated: boolean } {
  const unique = [...new Set(ids)];
  const capped = unique.slice(0, limit);
  return { ids: capped, truncated: unique.length > limit };
}

export function bulkPreview<T extends { id: string; title: string }>(
  ids: string[],
  docs: T[],
  limit = DOC_BULK_PREVIEW_LIMIT,
): { titles: string[]; more: number } {
  const byId = new Map(docs.map((doc) => [doc.id, doc]));
  const titles = ids
    .map((id) => byId.get(id)?.title)
    .filter((title): title is string => typeof title === 'string')
    .slice(0, limit);
  return { titles, more: Math.max(0, ids.length - titles.length) };
}

export type BulkFailureKind = 'state-changed' | 'limit' | 'incomplete' | 'generic';

export function classifyBulkDeleteFailure(status: number | undefined, message: string): BulkFailureKind {
  const raw = message.trim();
  if (/ids must contain 1-200 unique document ids/i.test(raw)) return 'limit';
  if (/all ids must exist and are archived/i.test(raw)) return 'state-changed';
  if (status === 400 && /archived|exist/i.test(raw) && /nothing was deleted/i.test(raw)) return 'state-changed';
  return 'generic';
}

export const BULK_ERROR_TEXT = {
  stateChanged: '部分文档状态已变化（可能已恢复为活动或被删除），本次未删除任何文档。请关闭后重新选择。',
  limit: '每次最多删除 200 篇。',
  incomplete: '删除结果不完整，请刷新后核对。',
} as const;
