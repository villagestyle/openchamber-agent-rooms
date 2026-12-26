/** Local-only Markdown export. Never render, normalize or log the document body. */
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

export function createMarkdownBlob(content: string): Blob {
  if (typeof content !== 'string') throw new TypeError('Document content must be a string.');
  return new Blob([content], { type: 'text/markdown;charset=utf-8', endings: 'transparent' });
}

export type DocExportEnvironment = {
  createBlob: (content: string) => Blob;
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
  createAnchor: () => Pick<HTMLAnchorElement, 'href' | 'download' | 'click' | 'remove'>;
};

/** A detached download anchor has no focus or layout side effects. */
export function downloadMarkdownDoc(title: string, content: string, env: DocExportEnvironment = {
  createBlob: createMarkdownBlob,
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
  createAnchor: () => document.createElement('a'),
}): void {
  if (typeof content !== 'string') throw new TypeError('Document content must be a string.');
  const blob = env.createBlob(content);
  const url = env.createObjectURL(blob);
  let anchor: ReturnType<DocExportEnvironment['createAnchor']> | undefined;
  try {
    anchor = env.createAnchor();
    anchor.href = url;
    anchor.download = docExportFilename(title);
    anchor.click();
  } finally {
    try {
      anchor?.remove();
    } finally {
      env.revokeObjectURL(url);
    }
  }
}
