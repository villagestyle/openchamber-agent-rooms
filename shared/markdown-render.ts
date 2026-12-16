// Shared safe Markdown renderer for phone/panel docs and room messages.
//
// The renderer only creates whitelisted elements and text nodes. It never
// assigns HTML strings (`innerHTML`) and only ever stores an href after the
// URL has parsed as http: or https:. Raw HTML in the source therefore stays
// literal text, images stay inert text, and unsupported link protocols never
// become anchors.

export type MarkdownMode = 'doc' | 'message' | 'event';

/** Custom inline text hook (mentions, doc references). Return true when the
 * hook appended nodes for the whole text chunk. */
export type MarkdownTextHook = (container: Element, text: string) => boolean;

export type MarkdownOptions = {
  /** doc: readable document typography and headings shifted down one level.
   *  message: compact bubble typography with small block headings.
   *  event: message syntax with the legacy event-note class names. */
  mode?: MarkdownMode;
  /** Runs only on plain text chunks (not inside inline code or link labels). */
  textHook?: MarkdownTextHook;
  /** Event notes historically linked bare http(s) URLs; keep that behavior. */
  autolinkBare?: boolean;
  /** Initial render cap for very large documents (default 100 KiB). */
  maxInitial?: number;
};

type LinkParts = { label: string; url: string; end: number };

type InlinePairs = {
  brackets: Map<number, number>;
  parens: Map<number, number>;
};

const INITIAL_LIMIT = 100 * 1024;
const MAX_LIST_NEST_DEPTH = 2;

function resolveDocument(container: Element): Document {
  const owner = (container as { ownerDocument?: Document }).ownerDocument;
  if (owner) return owner;
  const globalDocument = (globalThis as { document?: Document }).document;
  if (!globalDocument) throw new Error('renderMarkdown requires a DOM container');
  return globalDocument;
}

function safeHttpUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return value;
  } catch {
    // Relative URLs, malformed input and non-http schemes never click through.
  }
  return null;
}

export function isSafeMarkdownUrl(value: string): boolean {
  return safeHttpUrl(value) !== null;
}

function make(doc: Document, tag: string): HTMLElement {
  return doc.createElement(tag) as HTMLElement;
}

function eventClass(options: MarkdownOptions, base: string, legacy: string): string {
  return options.mode === 'event' ? `${base} ${legacy}` : base;
}

function emitText(doc: Document, container: Element, text: string, options: MarkdownOptions & { inLink?: boolean }): void {
  if (!text) return;
  if (!options.inLink && options.textHook) {
    if (options.textHook(container, text)) return;
  }
  container.append(doc.createTextNode(text));
}

// Match nested [..] and (..) pairs once per inline chunk so pathological
// inputs (thousands of unclosed brackets) stay linear instead of freezing.
function buildInlinePairs(text: string): InlinePairs {
  const brackets = new Map<number, number>();
  const parens = new Map<number, number>();
  const bracketStack: number[] = [];
  const parenStack: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '\n') {
      bracketStack.length = 0;
      parenStack.length = 0;
      continue;
    }
    if (ch === '[') {
      bracketStack.push(i);
    } else if (ch === ']') {
      const open = bracketStack.pop();
      if (open !== undefined) brackets.set(open, i);
    } else if (ch === '(') {
      parenStack.push(i);
    } else if (ch === ')') {
      const open = parenStack.pop();
      if (open !== undefined) parens.set(open, i);
    }
  }
  return { brackets, parens };
}

function parseBracketLink(text: string, start: number, pairs: InlinePairs): LinkParts | null {
  // start points at '['.
  const close = pairs.brackets.get(start);
  if (close === undefined || text[close + 1] !== '(') return null;
  const end = pairs.parens.get(close + 1);
  if (end === undefined) return null;
  return {
    label: text.slice(start + 1, close),
    url: text.slice(close + 2, end).trim(),
    end: end + 1,
  };
}

function renderInline(
  doc: Document,
  container: Element,
  text: string,
  options: MarkdownOptions & { inLink?: boolean },
): void {
  const pairs = buildInlinePairs(text);
  let buffer = '';
  const flush = (): void => {
    if (!buffer) return;
    emitText(doc, container, buffer, options);
    buffer = '';
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        const code = make(doc, 'code');
        code.className = eventClass(options, 'md-code', 'event-code');
        code.textContent = text.slice(i + 1, end);
        container.append(code);
        i = end + 1;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }

    if (ch === '!' && text[i + 1] === '[') {
      const parsed = parseBracketLink(text, i + 1, pairs);
      if (parsed) {
        flush();
        const fallback = make(doc, 'span');
        fallback.className = 'md-image';
        const label = parsed.label.trim();
        const url = parsed.url.trim();
        let textValue: string;
        if (label && url) textValue = `${label} (${url})`;
        else textValue = label || url;
        fallback.textContent = textValue;
        container.append(fallback);
        i = parsed.end;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }

    if (ch === '[' && !options.inLink) {
      const parsed = parseBracketLink(text, i, pairs);
      if (parsed) {
        flush();
        const safe = safeHttpUrl(parsed.url);
        if (!safe) {
          const label = parsed.label.trim();
          const url = parsed.url.trim();
          const textValue = label && url ? `${label} (${url})` : (label || url || parsed.label);
          container.append(doc.createTextNode(textValue));
        } else {
          const anchor = make(doc, 'a');
          anchor.className = eventClass(options, 'md-link', 'event-link');
          anchor.setAttribute('href', safe);
          anchor.setAttribute('target', '_blank');
          anchor.setAttribute('rel', 'noopener noreferrer');
          const label = parsed.label || safe;
          const innerOptions: MarkdownOptions & { inLink?: boolean } = { ...options, inLink: true };
          renderInline(doc, anchor, label, innerOptions);
          container.append(anchor);
        }
        i = parsed.end;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }

    if (ch === '*' && text[i + 1] === '*') {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        const strong = make(doc, 'strong');
        renderInline(doc, strong, text.slice(i + 2, end), options);
        container.append(strong);
        i = end + 2;
        continue;
      }
      buffer += '**';
      i += 2;
      continue;
    }

    if (ch === '*' && text[i + 1] !== '*') {
      let end = -1;
      for (let j = i + 1; j < text.length; j += 1) {
        if (text[j] !== '*') continue;
        if (text[j + 1] === '*') {
          j += 1;
          continue;
        }
        if (text[j - 1] === '*') continue;
        end = j;
        break;
      }
      if (end > i + 1) {
        flush();
        const em = make(doc, 'em');
        renderInline(doc, em, text.slice(i + 1, end), options);
        container.append(em);
        i = end + 1;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }

    if (options.autolinkBare && ch === 'h' && !options.inLink) {
      const rest = text.slice(i);
      const match = /^https?:\/\/[^\s<>()]+/.exec(rest);
      if (match) {
        let raw = match[0];
        const trailing = /[.,;:!?]+$/.exec(raw);
        if (trailing) raw = raw.slice(0, raw.length - trailing[0].length);
        const safe = safeHttpUrl(raw);
        if (safe && raw.length > 0) {
          flush();
          const anchor = make(doc, 'a');
          anchor.className = eventClass(options, 'md-link', 'event-link');
          anchor.setAttribute('href', safe);
          anchor.setAttribute('target', '_blank');
          anchor.setAttribute('rel', 'noopener noreferrer');
          anchor.textContent = raw;
          container.append(anchor);
          i += raw.length;
          continue;
        }
      }
    }

    buffer += ch;
    i += 1;
  }
  flush();
}

function splitTableRow(line: string): string[] {
  let source = line.trim();
  if (source.startsWith('|')) source = source.slice(1);
  if (source.endsWith('|') && !source.endsWith('\\|')) source = source.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === '\\' && source[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function tableAlignment(cell: string): 'left' | 'center' | 'right' | null {
  const value = cell.trim();
  if (!/^:?-+:?$/.test(value)) return null;
  const left = value.startsWith(':');
  const right = value.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  return 'left';
}

function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const header = lines[index]!;
  const delimiter = lines[index + 1]!;
  if (!header.includes('|') || !delimiter.includes('|') || !delimiter.includes('-')) return false;
  const headerCells = splitTableRow(header);
  const delimiterCells = splitTableRow(delimiter);
  if (!headerCells.length || headerCells.length !== delimiterCells.length) return false;
  return delimiterCells.every((cell) => tableAlignment(cell) !== null);
}

export type TableColumnTier = 's' | 'm' | 'l' | 'xl';

function isFullWidthCodePoint(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0xa4cf)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1faff)
    || (code >= 0x20000 && code <= 0x3fffd);
}

// Visual character width W: full-width glyphs count 1em, half-width ~0.55em.
// Column tiers depend on this width, never on pixel font size, so the same
// column classes work for every reading-size tier and both surfaces.
function tableCellVisualWidth(cell: string): number {
  let plain = cell.trim();
  plain = plain.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  plain = plain.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  plain = plain.replace(/[`*~]/g, '');
  let width = 0;
  for (const ch of plain) {
    if (ch === '\n' || ch === '\r') continue;
    const code = ch.codePointAt(0) ?? 0;
    width += isFullWidthCodePoint(code) ? 1 : 0.55;
  }
  return width;
}

export function classifyTableColumns(
  columnCount: number,
  headerCells: string[],
  bodyRows: string[][],
): (TableColumnTier | null)[] {
  const tiers: (TableColumnTier | null)[] = [];
  for (let column = 0; column < columnCount; column += 1) {
    if (columnCount <= 3) {
      tiers.push(null);
      continue;
    }
    let width = tableCellVisualWidth(headerCells[column] ?? '');
    for (const row of bodyRows) {
      width = Math.max(width, tableCellVisualWidth(row[column] ?? ''));
    }
    if (width <= 12) tiers.push('s');
    else if (width <= 60) tiers.push('m');
    else if (width <= 200) tiers.push('l');
    else tiers.push('xl');
  }
  return tiers;
}

type BrowserWindowLike = Window & {
  ResizeObserver?: typeof ResizeObserver;
  requestAnimationFrame?: (callback: FrameRequestCallback) => number;
};

const enhancedTableWraps = new WeakSet<Element>();
const tableWrapObservers = new WeakMap<object, ResizeObserver>();

// Only scrolling tables get the hint chip, right-edge fade and sticky first
// column. State attributes are derived from measured layout (never guessed)
// and stay JS-only evidence; hidden tables re-measure through ResizeObserver.
function updateTableWrap(wrap: HTMLElement): void {
  const view = wrap.ownerDocument?.defaultView as BrowserWindowLike | null;
  const table = wrap.querySelector('table.md-table');
  if (!view || !table) return;
  const maxScroll = Math.max(0, wrap.scrollWidth - wrap.clientWidth);
  const scrollable = maxScroll > 0.5;
  if (wrap.scrollLeft > maxScroll) wrap.scrollLeft = maxScroll;
  if (wrap.scrollLeft < 0) wrap.scrollLeft = 0;
  const left = wrap.scrollLeft;
  wrap.setAttribute('data-scrollable', scrollable ? 'true' : 'false');
  wrap.setAttribute('data-at-start', scrollable && left > 0.5 ? 'false' : 'true');
  wrap.setAttribute('data-at-end', !scrollable || left >= maxScroll - 0.5 ? 'true' : 'false');
  const cols = Number(table.getAttribute('data-cols')) || table.querySelectorAll('thead th').length;
  const firstHeader = table.querySelector('thead th');
  const stickyFirst = scrollable && cols >= 4 && !!firstHeader && firstHeader.classList.contains('md-col-s');
  if (stickyFirst) wrap.setAttribute('data-sticky-first', 'true');
  else wrap.removeAttribute('data-sticky-first');
}

function enhanceTableWrap(wrap: HTMLElement): void {
  const doc = wrap.ownerDocument;
  const view = doc?.defaultView as BrowserWindowLike | null;
  if (!doc || !view || typeof view.requestAnimationFrame !== 'function') return;
  if (!enhancedTableWraps.has(wrap)) {
    enhancedTableWraps.add(wrap);
    if (!wrap.querySelector(':scope > .md-table-scroll-hint')) {
      const hint = make(doc, 'div');
      hint.className = 'md-table-scroll-hint';
      hint.setAttribute('aria-hidden', 'true');
      const label = make(doc, 'span');
      label.textContent = '← 左右滑动 →';
      hint.append(label);
      wrap.prepend(hint);
    }
    wrap.addEventListener('scroll', () => { updateTableWrap(wrap); }, { passive: true });
    let observer = tableWrapObservers.get(view);
    if (!observer && typeof view.ResizeObserver === 'function') {
      observer = new view.ResizeObserver((entries) => {
        const seen = new Set<Element>();
        for (const entry of entries) {
          const target = entry.target;
          const candidate = (target.closest?.('.md-table-wrap') ?? target) as HTMLElement;
          if (candidate && !seen.has(candidate)) {
            seen.add(candidate);
            updateTableWrap(candidate);
          }
        }
      });
      tableWrapObservers.set(view, observer);
    }
    if (observer) {
      observer.observe(wrap);
      const table = wrap.querySelector('table.md-table');
      if (table) observer.observe(table);
    }
  }
  updateTableWrap(wrap);
  view.requestAnimationFrame(() => { updateTableWrap(wrap); });
}

export function refreshTableLayouts(root: ParentNode = globalThis.document): void {
  if (!root || typeof (root as Document).querySelectorAll !== 'function') return;
  const wraps = Array.from(root.querySelectorAll('.md-table-wrap')) as HTMLElement[];
  for (const wrap of wraps) enhanceTableWrap(wrap);
}

function renderTable(
  doc: Document,
  container: Element,
  lines: string[],
  start: number,
  options: MarkdownOptions,
): number {
  const headerCells = splitTableRow(lines[start]!);
  const delimiterCells = splitTableRow(lines[start + 1]!);
  const alignments = delimiterCells.map((cell) => tableAlignment(cell) ?? 'left');
  let index = start + 2;
  const bodyRows: string[][] = [];
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim() || !line.includes('|')) break;
    if (/^```/.test(line) || /^#{1,4}\s+/.test(line) || /^>\s?/.test(line)) break;
    const cells = splitTableRow(line);
    const row: string[] = [];
    for (let i = 0; i < headerCells.length; i += 1) row.push(cells[i] ?? '');
    bodyRows.push(row);
    index += 1;
  }

  const wrap = make(doc, 'div');
  wrap.className = 'md-table-wrap';
  const table = make(doc, 'table');
  const columnCount = headerCells.length;
  // Column count metadata lets both surfaces (panel and Hub) share table
  // width/scroll rules without inline styles or innerHTML.
  table.className = `md-table md-table-cols-${columnCount}`;
  table.setAttribute('data-cols', String(columnCount));
  const tiers = classifyTableColumns(columnCount, headerCells, bodyRows);
  const thead = make(doc, 'thead');
  const headRow = make(doc, 'tr');
  headerCells.forEach((cell, column) => {
    const th = make(doc, 'th');
    const tier = tiers[column];
    th.className = `md-align-${alignments[column] ?? 'left'}${tier ? ` md-col-${tier}` : ''}`;
    renderInline(doc, th, cell, options);
    headRow.append(th);
  });
  thead.append(headRow);
  table.append(thead);
  if (bodyRows.length) {
    const tbody = make(doc, 'tbody');
    for (const cells of bodyRows) {
      const tr = make(doc, 'tr');
      cells.forEach((cell, column) => {
        const td = make(doc, 'td');
        const tier = tiers[column];
        td.className = `md-align-${alignments[column] ?? 'left'}${tier ? ` md-col-${tier}` : ''}`;
        renderInline(doc, td, cell, options);
        tr.append(td);
      });
      tbody.append(tr);
    }
    table.append(tbody);
  }
  wrap.append(table);
  container.append(wrap);
  if (doc.defaultView) enhanceTableWrap(wrap);
  return index;
}

type ListLine = { indent: number; ordered: boolean; marker: string; text: string };

function parseListLine(line: string): ListLine | null {
  const match = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
  if (!match) return null;
  return {
    indent: match[1]!.replace(/\t/g, '    ').length,
    ordered: /^\d/.test(match[2]!),
    marker: match[2]!,
    text: match[3]!,
  };
}

function listClassName(options: MarkdownOptions, nested: boolean): string {
  const base = nested ? 'md-list md-list-nested' : 'md-list';
  if (options.mode !== 'event') return base;
  return nested ? `${base} event-list event-list-nested` : `${base} event-list`;
}

function renderList(
  doc: Document,
  container: Element,
  lines: string[],
  start: number,
  options: MarkdownOptions,
): number {
  const first = parseListLine(lines[start]!)!;
  const root = make(doc, first.ordered ? 'ol' : 'ul');
  root.className = listClassName(options, false);
  container.append(root);

  type Frame = {
    indent: number;
    depth: number;
    list: HTMLElement;
    lastLi: HTMLElement | null;
    ordered: boolean;
  };
  const stack: Frame[] = [{ indent: first.indent, depth: 0, list: root, lastLi: null, ordered: first.ordered }];
  let index = start;

  const renderListItemContent = (li: HTMLElement, item: ListLine): void => {
    const task = /^\[([ xX])\]\s+([\s\S]*)$/.exec(item.text);
    if (task) {
      const checked = task[1]!.toLowerCase() === 'x';
      const box = make(doc, 'span');
      box.className = `md-task ${checked ? 'md-task-checked' : 'md-task-unchecked'}`;
      box.setAttribute('data-checked', checked ? 'true' : 'false');
      box.setAttribute('role', 'img');
      box.setAttribute('aria-label', checked ? 'Checked' : 'Unchecked');
      li.append(box);
      renderInline(doc, li, task[2]!, options);
      return;
    }
    renderInline(doc, li, item.text, options);
  };

  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      let look = index + 1;
      while (look < lines.length && !lines[look]!.trim()) look += 1;
      if (look < lines.length && parseListLine(lines[look]!)) {
        index = look;
        continue;
      }
      break;
    }
    const item = parseListLine(line);
    if (!item) break;

    while (stack.length > 1 && item.indent < stack[stack.length - 1]!.indent) stack.pop();
    let top = stack[stack.length - 1]!;

    if (item.indent > top.indent) {
      const nextDepth = top.depth + 1;
      if (nextDepth > MAX_LIST_NEST_DEPTH) {
        const host = top.lastLi ?? top.list;
        const fallback = make(doc, 'div');
        fallback.className = 'md-list-fallback';
        fallback.setAttribute('data-depth', String(nextDepth));
        renderListItemContent(fallback, item);
        host.append(fallback);
        index += 1;
        continue;
      }
      if (top.lastLi) {
        const nested = make(doc, item.ordered ? 'ol' : 'ul');
        nested.className = listClassName(options, true);
        top.lastLi.append(nested);
        const frame: Frame = {
          indent: item.indent,
          depth: nextDepth,
          list: nested,
          lastLi: null,
          ordered: item.ordered,
        };
        stack.push(frame);
        top = frame;
      }
    } else if (item.ordered !== top.ordered) {
      const sibling = make(doc, item.ordered ? 'ol' : 'ul');
      sibling.className = listClassName(options, top.depth > 0);
      const parent = stack.length > 1 ? stack[stack.length - 2]!.lastLi : container;
      (parent ?? container).append(sibling);
      top = {
        indent: item.indent,
        depth: top.depth,
        list: sibling,
        lastLi: null,
        ordered: item.ordered,
      };
      stack[stack.length - 1] = top;
    }

    const li = make(doc, 'li');
    li.className = 'md-li';
    renderListItemContent(li, item);
    top.list.append(li);
    top.lastLi = li;
    index += 1;
  }
  return index;
}

function startsBlock(lines: string[], index: number): boolean {
  const line = lines[index]!;
  if (/^```/.test(line)) return true;
  if (/^#{1,4}\s+/.test(line)) return true;
  if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) return true;
  if (/^>\s?/.test(line)) return true;
  if (parseListLine(line)) return true;
  if (isTableStart(lines, index)) return true;
  return false;
}

function renderCodeBlock(
  doc: Document,
  container: Element,
  language: string,
  content: string,
  options: MarkdownOptions,
): void {
  const block = make(doc, 'div');
  block.className = 'md-code-block';
  if (language) {
    const label = make(doc, 'div');
    label.className = 'md-code-lang';
    label.textContent = language;
    block.append(label);
  }
  const pre = make(doc, 'pre');
  pre.className = eventClass(options, 'md-pre', 'event-pre');
  if (language) pre.setAttribute('data-lang', language);
  const code = make(doc, 'code');
  code.className = 'md-code-block-code';
  code.textContent = content;
  pre.append(code);
  block.append(pre);
  container.append(block);
}

function renderHeading(
  doc: Document,
  container: Element,
  sourceLevel: number,
  sourceText: string,
  options: MarkdownOptions,
): void {
  const offset = options.mode === 'doc' ? 1 : 0;
  const level = Math.min(5, Math.max(1, sourceLevel + offset));
  const node = make(doc, `h${level}`);
  node.className = `md-heading md-h${level}`;
  renderInline(doc, node, sourceText, options);
  container.append(node);
}

function renderBlocks(
  doc: Document,
  container: Element,
  source: string,
  options: MarkdownOptions,
): void {
  const lines = source.split('\n');
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      index += 1;
      continue;
    }

    if (/^```/.test(line)) {
      const language = line.slice(3).trim().split(/\s+/)[0] ?? '';
      index += 1;
      const code: string[] = [];
      while (index < lines.length && !/^```\s*$/.test(lines[index]!)) {
        code.push(lines[index]!);
        index += 1;
      }
      if (index < lines.length) index += 1;
      renderCodeBlock(doc, container, language, code.join('\n'), options);
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      renderHeading(doc, container, heading[1]!.length, heading[2]!, options);
      index += 1;
      continue;
    }

    if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) {
      const hr = make(doc, 'hr');
      hr.className = 'md-hr';
      container.append(hr);
      index += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quote = make(doc, 'blockquote');
      quote.className = 'md-quote';
      let firstLine = true;
      while (index < lines.length && /^>\s?/.test(lines[index]!)) {
        if (!firstLine) quote.append(make(doc, 'br'));
        firstLine = false;
        renderInline(doc, quote, lines[index]!.replace(/^>\s?/, ''), options);
        index += 1;
      }
      container.append(quote);
      continue;
    }

    if (isTableStart(lines, index)) {
      index = renderTable(doc, container, lines, index, options);
      continue;
    }

    if (parseListLine(line)) {
      index = renderList(doc, container, lines, index, options);
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length && lines[index]!.trim() && !startsBlock(lines, index)) {
      paragraph.push(lines[index]!);
      index += 1;
    }
    if (!paragraph.length) {
      // Defensive: a line that looked like a block start but matched no branch.
      paragraph.push(lines[index]!);
      index += 1;
    }
    const p = make(doc, 'p');
    p.className = eventClass(options, 'md-p', 'event-p');
    paragraph.forEach((entry, position) => {
      if (position) p.append(make(doc, 'br'));
      renderInline(doc, p, entry, options);
    });
    container.append(p);
  }
}

function appendTruncated(
  doc: Document,
  container: Element,
  source: string,
  options: MarkdownOptions,
  shownLength: number,
): void {
  const notice = make(doc, 'div');
  notice.className = 'md-truncated';
  const text = make(doc, 'span');
  text.className = 'md-truncated-text';
  const total = source.length;
  text.textContent = `内容较大：先显示前 ${Math.min(shownLength, source.length)} 字符（共 ${total} 字符，约 ${Math.ceil(total / 1024)} KB）。`;
  const button = make(doc, 'button');
  button.type = 'button';
  button.className = 'md-expand-btn';
  button.textContent = '展开全部';
  button.setAttribute('aria-label', '展开全部 Markdown 内容');
  button.addEventListener('click', () => {
    container.replaceChildren();
    const fullOptions: MarkdownOptions = { ...options };
    delete (fullOptions as { maxInitial?: number }).maxInitial;
    renderBlocks(doc, container, source, fullOptions);
  });
  notice.append(text, button);
  container.append(notice);
}

/**
 * Render Markdown into `container`, replacing its current children.
 * Large inputs render the first 100 KiB followed by an expand button so the
 * page stays responsive without throwing away any source content.
 */
export function renderMarkdown(container: Element, rawSource: string, options: MarkdownOptions = {}): void {
  const doc = resolveDocument(container);
  if (container.classList) container.classList.add('md-rendered');
  const source = String(rawSource ?? '').replace(/\r\n?/g, '\n');
  const limit = options.maxInitial ?? INITIAL_LIMIT;
  if (limit > 0 && source.length > limit) {
    container.replaceChildren();
    let cut = source.lastIndexOf('\n', limit);
    if (cut < limit * 0.8) cut = limit;
    const head = source.slice(0, cut);
    const merged: MarkdownOptions = { ...options };
    delete (merged as { maxInitial?: number }).maxInitial;
    renderBlocks(doc, container, head, merged);
    appendTruncated(doc, container, source, options, cut);
    return;
  }
  container.replaceChildren();
  renderBlocks(doc, container, source, options);
}
