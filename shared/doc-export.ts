/**
 * Shared Markdown export filename rules for the panel and the local service.
 * Pure string logic: never render, normalize or log the document body.
 */

export const DOC_EXPORT_ROUTE = '/docs/export';

export function docExportFilename(title: string): string {
  let name = title.trim()
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_')
    .replace(/_+/g, '_')
    .replace(/\s+/gu, ' ')
    .replace(/\.{2,}/g, '.')
    .replace(/^[ .]+|[ .]+$/g, '');
  name = Array.from(name).slice(0, 80).join('').replace(/[ .]+$/g, '');
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name.split('.')[0]!)) name = `_${name}`;
  if (!name) name = '未命名';
  return /\.md$/i.test(name) ? name : `${name}.md`;
}
