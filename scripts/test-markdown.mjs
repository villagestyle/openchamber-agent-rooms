import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { isSafeMarkdownUrl, renderMarkdown } from '../shared/markdown-render.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok ${passed + failed} - ${name}`);
    console.error(error);
  }
}

// ---------------------------------------------------------------------------
// Minimal DOM for exercising the renderer's Node-only contract.
// It intentionally throws on innerHTML/outerHTML/insertAdjacentHTML so a test
// fails if the renderer ever starts assigning HTML strings.
// ---------------------------------------------------------------------------

class FakeClassList {
  constructor(element) {
    this.element = element;
  }

  _set() {
    return new Set(String(this.element._className || '').split(/\s+/).filter(Boolean));
  }

  _save(set) {
    this.element._className = [...set].join(' ');
  }

  add(...names) {
    const set = this._set();
    for (const name of names) if (name) set.add(name);
    this._save(set);
  }

  remove(...names) {
    const set = this._set();
    for (const name of names) set.delete(name);
    this._save(set);
  }

  contains(name) {
    return this._set().has(name);
  }

  toggle(name, force) {
    const set = this._set();
    const next = force === undefined ? !set.has(name) : Boolean(force);
    if (next) set.add(name);
    else set.delete(name);
    this._save(set);
    return next;
  }
}

class FakeText {
  constructor(doc, value) {
    this.ownerDocument = doc;
    this.nodeType = 3;
    this.data = String(value);
    this.parentNode = null;
  }

  get textContent() {
    return this.data;
  }

  set textContent(value) {
    this.data = String(value);
  }
}

class FakeElement {
  constructor(doc, tag) {
    this.ownerDocument = doc;
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.localName = String(tag).toLowerCase();
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this._className = '';
    this.classList = new FakeClassList(this);
  }

  get className() {
    return this._className;
  }

  set className(value) {
    this._className = String(value ?? '');
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }

  get id() {
    return this.getAttribute('id') || '';
  }

  set id(value) {
    this.setAttribute('id', String(value));
  }

  get textContent() {
    return this.childNodes.map((node) => node.textContent).join('');
  }

  set textContent(value) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (value !== null && value !== undefined && String(value) !== '') {
      const text = new FakeText(this.ownerDocument, value);
      text.parentNode = this;
      this.childNodes.push(text);
    }
  }

  set innerHTML(value) {
    throw new Error(`innerHTML assignment is forbidden (${String(value).slice(0, 40)})`);
  }

  get innerHTML() {
    throw new Error('innerHTML read is forbidden');
  }

  set outerHTML(value) {
    throw new Error(`outerHTML assignment is forbidden (${String(value).slice(0, 40)})`);
  }

  insertAdjacentHTML() {
    throw new Error('insertAdjacentHTML is forbidden');
  }

  append(...nodes) {
    for (const node of nodes) {
      if (node === null || node === undefined) continue;
      const child = typeof node === 'string' ? new FakeText(this.ownerDocument, node) : node;
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
    }
  }

  appendChild(node) {
    this.append(node);
    return node;
  }

  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }

  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.childNodes.indexOf(this);
    if (index >= 0) this.parentNode.childNodes.splice(index, 1);
    this.parentNode = null;
  }

  setAttribute(name, value) {
    const key = String(name);
    this.attributes.set(key, String(value));
    if (key === 'class') this._className = String(value);
  }

  getAttribute(name) {
    const key = String(name);
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(String(name));
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  dispatchEvent(event) {
    const payload = { type: event.type, target: this, currentTarget: this, preventDefault() {} };
    for (const listener of this.listeners.get(payload.type) || []) listener(payload);
  }

  click() {
    this.dispatchEvent({ type: 'click' });
  }

  querySelectorAll(selector) {
    const results = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matches(child, selector)) results.push(child);
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function matches(element, selector) {
  for (const part of String(selector).split(',').map((entry) => entry.trim()).filter(Boolean)) {
    if (part.startsWith('.')) {
      if (element.classList.contains(part.slice(1))) return true;
    } else if (part.startsWith('#')) {
      if (element.id === part.slice(1)) return true;
    } else if (part.includes('.')) {
      const [tag, cls] = part.split('.');
      if (element.localName === tag.toLowerCase() && element.classList.contains(cls)) return true;
    } else if (element.localName === part.toLowerCase()) {
      return true;
    }
  }
  return false;
}

class FakeDocument {
  createElement(tag) {
    return new FakeElement(this, tag);
  }

  createTextNode(value) {
    return new FakeText(this, value);
  }
}

function mount() {
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  return { doc, root };
}

function render(source, options = {}) {
  const { doc, root } = mount();
  renderMarkdown(root, source, options);
  return { doc, root };
}

function elements(node, predicate = () => true) {
  const results = [];
  const visit = (current) => {
    for (const child of current.childNodes || []) {
      if (child.nodeType === 1) {
        if (predicate(child)) results.push(child);
        visit(child);
      }
    }
  };
  visit(node);
  return results;
}

const byTag = (node, tag) => elements(node, (el) => el.localName === tag.toLowerCase());
const byClass = (node, cls) => elements(node, (el) => el.classList.contains(cls));

const ALLOWED_TAGS = new Set([
  'P', 'BR', 'STRONG', 'EM', 'CODE', 'PRE', 'DIV', 'SPAN', 'H1', 'H2', 'H3', 'H4', 'H5',
  'HR', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'A', 'BUTTON',
]);

function assertSafeTree(root) {
  for (const element of elements(root)) {
    assert.ok(ALLOWED_TAGS.has(element.tagName), `unexpected element <${element.localName}>`);
    for (const [name, value] of element.attributes) {
      assert.equal(/^on/i.test(name), false, `event handler attribute ${name} on <${element.localName}>`);
      assert.notEqual(name.toLowerCase(), 'src', `<${element.localName}> must not load a src`);
      assert.notEqual(name.toLowerCase(), 'style', `<${element.localName}> must not set inline style`);
      if (name.toLowerCase() === 'href') {
        assert.match(value, /^https?:\/\//i, `unsafe href ${value}`);
        assert.equal(element.localName, 'a');
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Renderer correctness
// ---------------------------------------------------------------------------

test('headings render in message mode and shift down one level in doc mode', () => {
  const source = '# One\n\n## Two\n\n### Three\n\n#### Four';
  const message = render(source, { mode: 'message' });
  assert.deepEqual(byTag(message.root, 'h1').map((el) => el.textContent), ['One']);
  assert.deepEqual(byTag(message.root, 'h2').map((el) => el.textContent), ['Two']);
  assert.deepEqual(byTag(message.root, 'h4').map((el) => el.textContent), ['Four']);
  assert.ok(byTag(message.root, 'h1')[0].classList.contains('md-heading'));

  const doc = render(source, { mode: 'doc' });
  assert.deepEqual(byTag(doc.root, 'h2').map((el) => el.textContent), ['One']);
  assert.deepEqual(byTag(doc.root, 'h3').map((el) => el.textContent), ['Two']);
  assert.deepEqual(byTag(doc.root, 'h5').map((el) => el.textContent), ['Four']);
  assert.equal(byTag(doc.root, 'h1').length, 0);
});

test('paragraphs preserve single newlines as br and split blank lines', () => {
  const { root } = render('line one\nline two\n\nline three', { mode: 'message' });
  const paragraphs = byTag(root, 'p');
  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].textContent, 'line oneline two');
  assert.equal(byTag(paragraphs[0], 'br').length, 1);
  assert.equal(paragraphs[1].textContent, 'line three');
  assert.ok(paragraphs[0].classList.contains('md-p'));
});

test('inline bold, italic and code render with nested emphasis', () => {
  const { root } = render('**bold** *em* `code <b>` **b *em* b**', { mode: 'message' });
  const strong = byTag(root, 'strong');
  assert.equal(strong.length, 2);
  assert.equal(strong[0].textContent, 'bold');
  assert.equal(strong[1].textContent, 'b em b');
  assert.equal(byTag(strong[1], 'em').length, 1);
  const em = byTag(root, 'em');
  assert.equal(em.length, 2);
  assert.equal(em[0].textContent, 'em');
  const code = byTag(root, 'code');
  assert.equal(code.length, 1);
  assert.equal(code[0].textContent, 'code <b>');
  assert.ok(code[0].classList.contains('md-code'));
});

test('fenced code blocks keep language, exact text and inert raw HTML', () => {
  const { root } = render('```ts\nconst html = "<img src=x onerror=alert(1)>";\n```', { mode: 'doc' });
  const wrapper = byClass(root, 'md-code-block')[0];
  assert.ok(wrapper);
  assert.equal(byClass(wrapper, 'md-code-lang')[0].textContent, 'ts');
  const pre = byTag(wrapper, 'pre')[0];
  assert.equal(pre.getAttribute('data-lang'), 'ts');
  assert.ok(pre.classList.contains('md-pre'));
  assert.equal(byTag(pre, 'img').length, 0);
  assert.equal(byTag(pre, 'code')[0].textContent, 'const html = "<img src=x onerror=alert(1)>";');
  assertSafeTree(root);
});

test('blockquotes, horizontal rules and nested lists render', () => {
  const source = [
    '> **quoted** line',
    '> second line',
    '',
    '---',
    '',
    '- root',
    '  - child',
    '    - grandchild',
    '      - too deep',
    '- second',
    '1. ordered one',
    '2. ordered two',
  ].join('\n');
  const { root } = render(source, { mode: 'message' });
  const quote = byTag(root, 'blockquote')[0];
  assert.ok(quote.classList.contains('md-quote'));
  assert.equal(byTag(quote, 'strong')[0].textContent, 'quoted');
  assert.equal(byTag(quote, 'br').length, 1);
  assert.equal(byTag(root, 'hr').length, 1);
  const lists = byTag(root, 'ul');
  assert.ok(lists.length >= 2);
  assert.ok(lists[0].classList.contains('md-list'));
  assert.equal(byClass(root, 'md-list-nested').length, 2);
  const fallback = byClass(root, 'md-list-fallback')[0];
  assert.ok(fallback);
  assert.equal(fallback.getAttribute('data-depth'), '3');
  assert.equal(fallback.textContent, 'too deep');
  const ordered = byTag(root, 'ol')[0];
  assert.ok(ordered);
  assert.deepEqual(byTag(ordered, 'li').map((el) => el.textContent), ['ordered one', 'ordered two']);
  assert.equal(byClass(root, 'md-li').length >= 6, true);
});

test('task list items render inert check boxes with accessible labels', () => {
  const { root } = render('- [x] done\n- [ ] todo', { mode: 'message' });
  const tasks = byClass(root, 'md-task');
  assert.equal(tasks.length, 2);
  assert.ok(tasks[0].classList.contains('md-task-checked'));
  assert.equal(tasks[0].getAttribute('data-checked'), 'true');
  assert.equal(tasks[0].getAttribute('role'), 'img');
  assert.equal(tasks[0].getAttribute('aria-label'), 'Checked');
  assert.ok(tasks[1].classList.contains('md-task-unchecked'));
  assert.equal(tasks[1].getAttribute('aria-label'), 'Unchecked');
  assert.equal(byTag(root, 'input').length, 0);
  assert.equal(byTag(root, 'li')[0].textContent, 'done');
});

test('tables render with alignment, inline markup and escaped pipes', () => {
  const source = [
    '| Name | Value | Note |',
    '| :--- | :---: | ---: |',
    '| **alpha** | `1` | a \\| b |',
    '| beta | https://example.com | [docs](https://example.com) |',
  ].join('\n');
  const { root } = render(source, { mode: 'doc' });
  const wrap = byClass(root, 'md-table-wrap')[0];
  assert.ok(wrap);
  const table = byTag(wrap, 'table')[0];
  assert.ok(table.classList.contains('md-table'));
  assert.ok(table.classList.contains('md-table-cols-3'));
  assert.equal(table.getAttribute('data-cols'), '3');
  assert.equal(byTag(table, 'th').length, 3);
  assert.ok(byTag(table, 'th')[0].classList.contains('md-align-left'));
  assert.ok(byTag(table, 'th')[1].classList.contains('md-align-center'));
  assert.ok(byTag(table, 'th')[2].classList.contains('md-align-right'));
  const cells = byTag(table, 'td');
  assert.equal(cells.length, 6);
  assert.equal(byTag(cells[0], 'strong')[0].textContent, 'alpha');
  assert.equal(byTag(cells[1], 'code')[0].textContent, '1');
  assert.equal(cells[2].textContent, 'a | b');
  assert.equal(cells[3].textContent, 'beta');
  assert.equal(cells[4].textContent, 'https://example.com');
  assert.equal(byTag(cells[5], 'a')[0].getAttribute('href'), 'https://example.com');
  assert.equal(byTag(cells[5], 'a')[0].textContent, 'docs');
  assertSafeTree(root);
});

test('http(s) links become safe anchors and rejected protocols stay literal text', () => {
  const valid = render('[docs](https://example.com/a?b=1#c)', { mode: 'message' });
  const anchor = byTag(valid.root, 'a')[0];
  assert.ok(anchor);
  assert.equal(anchor.getAttribute('href'), 'https://example.com/a?b=1#c');
  assert.equal(anchor.getAttribute('target'), '_blank');
  assert.equal(anchor.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(anchor.textContent, 'docs');
  assert.ok(anchor.classList.contains('md-link'));

  for (const url of [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///C:/Windows/win.ini',
    '/relative/path',
    '//evil.example/x',
    'https://example.com/\u0000',
  ]) {
    const { root } = render(`[click](${url})`, { mode: 'message' });
    assert.equal(byTag(root, 'a').length, 0, `url should be rejected: ${url}`);
    assert.ok(root.textContent.includes('click'), url);
    assertSafeTree(root);
  }

  const formatted = render('[**bold** `x`](https://example.com)', { mode: 'message' });
  const link = byTag(formatted.root, 'a')[0];
  assert.equal(byTag(link, 'strong')[0].textContent, 'bold');
  assert.equal(byTag(link, 'code')[0].textContent, 'x');
});

test('images never create img elements or fetch URLs', () => {
  const { root } = render('![alt text](https://evil.example/a.png)\n\n![](data:image/svg+xml,<svg onload=alert(1)>)', { mode: 'message' });
  assert.equal(byTag(root, 'img').length, 0);
  assert.equal(elements(root, (el) => el.hasAttribute('src')).length, 0);
  const fallback = byClass(root, 'md-image');
  assert.equal(fallback.length, 2);
  assert.equal(fallback[0].textContent, 'alt text (https://evil.example/a.png)');
  assert.ok(fallback[1].textContent.includes('data:image/svg+xml'));
  assertSafeTree(root);
});

test('raw HTML and mixed XSS vectors stay literal text with no unsafe nodes', () => {
  const source = [
    '# <script>alert("h")</script>',
    '',
    '<img src=x onerror=alert(1)> <b>bold html</b>',
    '',
    '- <svg onload=alert(2)>',
    '  - <iframe src="javascript:alert(3)"></iframe>',
    '',
    '> <a href="javascript:alert(4)">quote</a>',
    '',
    '| col |',
    '| --- |',
    '| <object data="javascript:alert(5)"> |',
    '',
    '```html',
    '<script>alert("code")</script>',
    '```',
    '',
    '[<img src=x onerror=alert(6)>](https://example.com)',
  ].join('\n');
  const { root } = render(source, { mode: 'doc' });
  assertSafeTree(root);
  for (const tag of ['img', 'script', 'svg', 'iframe', 'object', 'style', 'link', 'meta']) {
    assert.equal(byTag(root, tag).length, 0, tag);
  }
  const text = root.textContent;
  for (const literal of [
    '<script>alert("h")</script>',
    '<img src=x onerror=alert(1)>',
    '<b>bold html</b>',
    '<svg onload=alert(2)>',
    '<iframe src="javascript:alert(3)"></iframe>',
    '<a href="javascript:alert(4)">quote</a>',
    '<object data="javascript:alert(5)">',
  ]) {
    assert.ok(text.includes(literal), `literal missing: ${literal}`);
  }
  const safeLink = byTag(root, 'a')[0];
  assert.ok(safeLink);
  assert.equal(safeLink.getAttribute('href'), 'https://example.com');
  assert.equal(safeLink.textContent, '<img src=x onerror=alert(6)>');
});

test('text hooks receive plain chunks only and keep mentions/doc refs inline', () => {
  const seen = [];
  const hook = (container, text) => {
    seen.push(text);
    const pattern = /(@[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}|d_[a-z0-9_]+)/g;
    let last = 0;
    let matched = false;
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? 0;
      if (index > last) container.append(container.ownerDocument.createTextNode(text.slice(last, index)));
      const span = container.ownerDocument.createElement('span');
      span.className = match[0].startsWith('@') ? 'mention' : 'doc-ref-inline';
      span.textContent = match[0];
      container.append(span);
      matched = true;
      last = index + match[0].length;
    }
    if (!matched) return false;
    if (last < text.length) container.append(container.ownerDocument.createTextNode(text.slice(last)));
    return true;
  };
  const source = [
    'hello @dev see d_abc123',
    '',
    '- list @dev',
    '',
    '| @dev | d_abc123 |',
    '| --- | --- |',
    '| x | y |',
    '',
    '`@dev` [@dev](https://example.com)',
  ].join('\n');
  const { root } = render(source, { mode: 'message', textHook: hook });
  const mentions = byClass(root, 'mention');
  const refs = byClass(root, 'doc-ref-inline');
  assert.equal(mentions.length, 3);
  assert.equal(mentions[0].textContent, '@dev');
  assert.equal(refs.length, 2);
  assert.equal(byTag(root, 'code')[0].textContent, '@dev');
  assert.equal(byTag(root, 'a')[0].textContent, '@dev');
  assert.equal(seen.some((chunk) => chunk.includes('@dev') && chunk.includes('`')), false);
});

test('event mode autolinks bare http(s) URLs and trims trailing punctuation', () => {
  const event = render('see https://example.com/a?b=1. and http://x.test/p', { mode: 'event', autolinkBare: true });
  const anchors = byTag(event.root, 'a');
  assert.equal(anchors.length, 2);
  assert.equal(anchors[0].getAttribute('href'), 'https://example.com/a?b=1');
  assert.equal(anchors[0].textContent, 'https://example.com/a?b=1');
  assert.ok(anchors[0].classList.contains('event-link'));
  assert.ok(anchors[0].classList.contains('md-link'));
  assert.ok(byTag(event.root, 'p')[0].classList.contains('event-p'));

  const message = render('see https://example.com/a', { mode: 'message' });
  assert.equal(byTag(message.root, 'a').length, 0);
  assert.ok(message.root.textContent.includes('https://example.com/a'));
});

test('empty, null and CRLF sources render without throwing', () => {
  for (const source of ['', null, undefined, '\r\n\r\n']) {
    const { root } = render(source);
    assert.equal(root.childNodes.length, 0);
  }
  const { root } = render('## Title\r\n\r\nline\r\nnext', { mode: 'doc' });
  assert.equal(byTag(root, 'h3')[0].textContent, 'Title');
  assert.equal(byTag(root, 'p')[0].textContent, 'linenext');
});

test('isSafeMarkdownUrl accepts only absolute http(s) URLs without controls', () => {
  for (const good of ['http://example.com', 'https://example.com/a?b=1#c', '  https://example.com/x  ']) {
    assert.equal(isSafeMarkdownUrl(good), true, good);
  }
  for (const bad of [
    '', 'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,x', 'vbscript:x',
    'file:///tmp/x', '/relative', '//host/path', 'https://example.com/a\nb', 'https://example.com/\u0007',
    'mailto:user@example.com', 'ftp://example.com',
  ]) {
    assert.equal(isSafeMarkdownUrl(bad), false, bad);
  }
});

test('large input renders a capped first slice with an expand button and stays responsive', () => {
  const lines = [];
  for (let index = 0; index < 1400; index += 1) {
    lines.push(`## Section ${index}`, '', `Paragraph **bold ${index}** with \`code\` and [link](https://example.com/${index}).`, '', '- item one', '- item two', '');
  }
  const source = lines.join('\n');
  assert.ok(source.length > 100 * 1024, `source should exceed the cap: ${source.length}`);
  const { root } = mount();
  const started = performance.now();
  renderMarkdown(root, source, { mode: 'doc' });
  const initialMs = performance.now() - started;
  const notice = byClass(root, 'md-truncated')[0];
  assert.ok(notice, 'truncation notice missing');
  const button = byClass(root, 'md-expand-btn')[0];
  assert.ok(button);
  assert.equal(button.getAttribute('aria-label'), '展开全部 Markdown 内容');
  assert.ok(notice.textContent.includes(`共 ${source.length} 字符`));
  assert.equal(root.textContent.includes('Section 1399'), false);
  assert.ok(initialMs < 2500, `initial render took ${initialMs.toFixed(1)}ms`);
  const expandedStarted = performance.now();
  button.click();
  const expandMs = performance.now() - expandedStarted;
  assert.equal(byClass(root, 'md-truncated').length, 0);
  assert.ok(root.textContent.includes('Section 1399'));
  assert.ok(expandMs < 6000, `expand render took ${expandMs.toFixed(1)}ms`);
  console.log(`      large doc: ${source.length} chars, initial ${initialMs.toFixed(1)}ms, expand ${expandMs.toFixed(1)}ms`);
});

// ---------------------------------------------------------------------------
// Hub and panel integration contracts
// ---------------------------------------------------------------------------

const hubHtml = readFileSync(path.join(ROOT, 'hub/public/index.html'), 'utf8');
const hubMain = readFileSync(path.join(ROOT, 'hub/main.ts'), 'utf8');
const panelMain = readFileSync(path.join(ROOT, 'panel/main.ts'), 'utf8');
const rendererSource = readFileSync(path.join(ROOT, 'shared/markdown-render.ts'), 'utf8');

test('shared renderer source never assigns HTML strings or creates active elements', () => {
  const codeOnly = rendererSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'createElement(\'img\'', 'createElement("img"', 'createElement(\'script\'', 'createElement("script"']) {
    assert.equal(codeOnly.includes(forbidden), false, `renderer source contains ${forbidden}`);
  }
  assert.ok(rendererSource.includes("make(doc, 'a')"));
  assert.ok(rendererSource.includes('createTextNode'));
});

test('Hub CSP is unchanged and the renderer is inlined into its one nonce-only script', () => {
  const cspMatch = hubMain.match(/'content-security-policy': `([^`]+)`/);
  assert.ok(cspMatch, 'CSP header not found in hub/main.ts');
  const expectedCsp = "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  assert.equal(cspMatch[1], expectedCsp);
  const scriptSrc = cspMatch[1].split(';').map((part) => part.trim()).find((part) => part.startsWith('script-src'));
  assert.equal(scriptSrc, "script-src 'nonce-${nonce}'");
  assert.equal(hubHtml.match(/<script\b/gi)?.length, 1, 'Hub must keep a single inline script');
  assert.equal(/<script[^>]*\bsrc=/i.test(hubHtml), false, 'Hub must not load an external script');
  assert.ok(hubHtml.includes('/* @shared-markdown-render:start */'));
  assert.ok(hubHtml.includes('/* @shared-markdown-render:end */'));
  assert.ok(hubHtml.includes('AgentRoomsMarkdown'));
  assert.equal(hubHtml.includes('<pre class="doc-body">'), false);
  assert.equal(/innerHTML\s*=\s*[^;\n]*doc\.content/.test(hubHtml), false);
});

test('Hub inline bundle is the shared renderer and renders docs safely at runtime', () => {
  const start = hubHtml.indexOf('/* @shared-markdown-render:start */');
  const end = hubHtml.indexOf('/* @shared-markdown-render:end */');
  assert.ok(start >= 0 && end > start);
  const bundle = hubHtml.slice(start, end);
  assert.ok(bundle.includes('renderMarkdown'));
  const context = vm.createContext({ URL, console });
  vm.runInContext(bundle, context);
  assert.equal(typeof context.AgentRoomsMarkdown?.renderMarkdown, 'function');
  const doc = new FakeDocument();
  const host = doc.createElement('div');
  context.AgentRoomsMarkdown.renderMarkdown(host, '# Doc\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n<script>alert(1)</script>', { mode: 'doc' });
  assert.equal(byTag(host, 'h2')[0].textContent, 'Doc');
  assert.equal(byTag(host, 'table').length, 1);
  assert.equal(byTag(host, 'script').length, 0);
  assert.ok(host.textContent.includes('<script>alert(1)</script>'));
  assert.ok(host.classList.contains('md-rendered'));
});

test('Hub docs reader is DOM-built with the shared renderer and no raw pre block', () => {
  const start = hubHtml.indexOf('const renderDoc = () => {');
  assert.ok(start >= 0);
  const end = hubHtml.indexOf('\n  };', start);
  const body = hubHtml.slice(start, end);
  assert.ok(body.includes("window.AgentRoomsMarkdown.renderMarkdown(body, doc.content || '', { mode: 'doc' })"));
  assert.match(body, /host\.replaceChildren\([^)]*title[^)]*meta[^)]*body[^)]*\)/);
  assert.equal(body.includes('innerHTML'), false);
  assert.equal(body.includes('esc(doc.content'), false);
});

test('panel Docs uses the shared renderer and drops the old inline reader', () => {
  assert.ok(panelMain.includes("import { renderMarkdown } from '../shared/markdown-render'"));
  const start = panelMain.indexOf('function renderDocBody(');
  assert.ok(start >= 0);
  const end = panelMain.indexOf('\n}', start);
  const body = panelMain.slice(start, end);
  assert.ok(body.includes("renderMarkdown(container, text, { mode: 'doc' })"));
  assert.equal(panelMain.includes('function renderInlineMarkup('), false);
  assert.equal(panelMain.includes('function isDocBlockStart('), false);
  assert.equal(/\binnerHTML\b|\binsertAdjacentHTML\b|\bouterHTML\b/.test(panelMain), false);
});

test('old documents and plain text remain readable with the shared renderer', () => {
  const oldDoc = '# Plan\n\n- **done** item\n- item with `code`\n\n> quote\n\n```\ncode block\n```\n\nPlain line one\nline two';
  const { root } = render(oldDoc, { mode: 'doc' });
  assert.equal(byTag(root, 'h2')[0].textContent, 'Plan');
  assert.equal(byTag(root, 'strong')[0].textContent, 'done');
  assert.equal(byTag(root, 'code').length >= 2, true);
  assert.equal(byTag(root, 'blockquote').length, 1);
  assert.equal(byTag(root, 'pre').length, 1);
  assert.equal(byTag(root, 'p')[byTag(root, 'p').length - 1].textContent, 'Plain line oneline two');
});

test('old plain room messages with mentions and line breaks stay readable', () => {
  const { root } = render('hello @dev\n**bold** and `code`\nsee d_abc123', { mode: 'message' });
  assert.equal(byTag(root, 'p').length, 1);
  assert.equal(byTag(root, 'br').length, 2);
  assert.equal(byTag(root, 'strong')[0].textContent, 'bold');
  assert.equal(byTag(root, 'code')[0].textContent, 'code');
  assert.ok(root.textContent.includes('hello @dev'));
  assert.ok(root.textContent.includes('see d_abc123'));
});

test('event mode keeps legacy event classes used by event notes and approvals', () => {
  const { root } = render('paragraph\n\n- item 1\n- item 2\n\n`inline`\n\n```\nblock\n```\n\nhttps://example.com', {
    mode: 'event',
    autolinkBare: true,
  });
  const paragraph = byTag(root, 'p')[0];
  assert.ok(paragraph.classList.contains('md-p'));
  assert.ok(paragraph.classList.contains('event-p'));
  const list = byTag(root, 'ul')[0];
  assert.ok(list.classList.contains('md-list'));
  assert.ok(list.classList.contains('event-list'));
  assert.ok(byTag(root, 'code').some((el) => el.classList.contains('event-code')));
  assert.ok(byTag(root, 'pre')[0].classList.contains('event-pre'));
  const link = byTag(root, 'a')[0];
  assert.ok(link.classList.contains('md-link'));
  assert.ok(link.classList.contains('event-link'));
});

test('pathological unclosed brackets and emphasis stay responsive and literal', () => {
  const source = [
    '['.repeat(60000),
    '',
    '[x]('.repeat(20000),
    '',
    '*'.repeat(30001),
  ].join('\n');
  const { root } = mount();
  const started = performance.now();
  renderMarkdown(root, source, { mode: 'doc', maxInitial: 0 });
  const duration = performance.now() - started;
  assert.ok(root.textContent.includes('['.repeat(100)));
  assert.ok(root.textContent.includes('[x]('.repeat(10)));
  assert.ok(duration < 2500, `pathological input took ${duration.toFixed(1)}ms`);
  assertSafeTree(root);
  console.log(`      pathological inline: ${source.length} chars in ${duration.toFixed(1)}ms`);
});

test('panel room messages, system messages and tokens use the shared renderer', () => {
  assert.ok(panelMain.includes("import { renderMarkdown } from '../shared/markdown-render'"));
  const richStart = panelMain.indexOf('function renderRichText(');
  assert.ok(richStart >= 0);
  const richEnd = panelMain.indexOf('\n}', richStart);
  const richBody = panelMain.slice(richStart, richEnd);
  assert.ok(richBody.includes("renderMarkdown(container, text, { mode: 'message', textHook: renderPanelMarkdownTokens })"));
  const hookStart = panelMain.indexOf('function renderPanelMarkdownTokens(');
  assert.ok(hookStart >= 0);
  const hookEnd = panelMain.indexOf('\n}', hookStart);
  const hookBody = panelMain.slice(hookStart, hookEnd);
  assert.ok(hookBody.includes("mention.className = 'mention'"));
  assert.ok(hookBody.includes("mention.className = 'mention mention-you'"));
  assert.ok(hookBody.includes("insertMention(handle)"));
  assert.ok(hookBody.includes("docReferenceButton(token, doc, 'doc-ref-inline')"));
  assert.ok(panelMain.includes('renderMarkdown(text, readableSystemText(message.text), { mode: \'message\' })'));
  assert.equal(panelMain.includes('text.textContent = readableSystemText'), false);
  assert.equal(panelMain.includes('function renderEventInline('), false);
  assert.equal(panelMain.includes('function renderEventList('), false);
});

test('panel event notes and approval bodies keep collapse and token hooks', () => {
  const noteStart = panelMain.indexOf('function renderEventNote(');
  assert.ok(noteStart >= 0);
  const noteEnd = panelMain.indexOf('function applyEventNoteCollapse(', noteStart);
  const noteBody = panelMain.slice(noteStart, noteEnd);
  assert.ok(noteBody.includes("renderMarkdown(content, text, { mode: 'event', autolinkBare: true })"));
  assert.ok(noteBody.includes("content.className = 'event-note-content'"));
  assert.ok(noteBody.includes("toggle.className = 'event-note-toggle'"));
  const approvalStart = panelMain.indexOf('function renderApprovalBody(');
  assert.ok(approvalStart >= 0);
  const approvalEnd = panelMain.indexOf('\n}', approvalStart);
  const approvalBody = panelMain.slice(approvalStart, approvalEnd);
  assert.ok(approvalBody.includes("renderMarkdown(content, text, { mode: 'event', textHook: renderPanelMarkdownTokens })"));
  assert.ok(approvalBody.includes('applyEventNoteCollapse(container)'));
  assert.ok(panelMain.includes('function applyEventNoteCollapse('));
  assert.ok(panelMain.includes('applyEventNoteCollapse(messagesEl)'));
  assert.ok(panelMain.includes("content.classList.add('is-collapsed')"));
});

test('panel Markdown CSS normalizes system pre-wrap and keeps 44px expand target', () => {
  const styles = readFileSync(path.join(ROOT, 'panel/styles.css'), 'utf8');
  assert.match(styles, /\.md-rendered,\s*\.msg\.system \.text\.md-rendered\s*\{[^}]*white-space:\s*normal/);
  const expandRule = styles.match(/\.md-expand-btn\s*\{([^}]*)\}/);
  assert.ok(expandRule, 'missing .md-expand-btn rule');
  assert.match(expandRule[1], /min-width:\s*44px/);
  assert.match(expandRule[1], /min-height:\s*44px/);
  assert.ok(styles.includes('.md-table-wrap'));
  assert.ok(styles.includes('.md-task-checked'));
  assert.ok(styles.includes('.md-truncated'));
});

test('Hub room messages are DOM-built with the shared renderer, mentions, docrefs and approval jump', () => {
  const tokenStart = hubHtml.indexOf('const renderMarkdownTokens =');
  assert.ok(tokenStart >= 0);
  const tokenEnd = hubHtml.indexOf('const renderMessages =', tokenStart);
  assert.ok(tokenEnd > tokenStart);
  const tokenSource = hubHtml.slice(tokenStart, tokenEnd);
  assert.ok(tokenSource.includes("span.className = 'mention'"));
  assert.ok(tokenSource.includes('window.AgentRoomsMarkdown.renderMarkdown(container, text, { mode, textHook: renderMarkdownTokens })'));

  const messagesStart = hubHtml.indexOf('const renderMessages =');
  const messagesEnd = hubHtml.indexOf('const statusOrder =', messagesStart);
  assert.ok(messagesStart >= 0 && messagesEnd > messagesStart);
  const messagesSource = hubHtml.slice(messagesStart, messagesEnd);
  assert.ok(messagesSource.includes('const nodes = messages.map((message) => {'));
  assert.ok(messagesSource.includes('renderText(bubble, message.text)'));
  assert.ok(messagesSource.includes('host.replaceChildren(...nodes)'));
  assert.ok(messagesSource.includes("action.className = 'secondary approval-jump'"));
  assert.ok(messagesSource.includes("action.dataset.approvalJump = '1'"));
  assert.ok(messagesSource.includes('openApprovals({ nodeId: current.nodeId, roomId: current.roomId })'));
  assert.ok(messagesSource.includes("ref.className = 'docref'"));
  assert.ok(messagesSource.includes('docRefs'));
  assert.ok(messagesSource.includes('bubble.append(ref)'));
  assert.equal(messagesSource.includes('innerHTML = messages.map'), false);
  assert.equal(hubHtml.includes('const renderText = (text) => esc(text)'), false);
});

test('Hub approval body renders Markdown into a DOM container instead of an escaped string', () => {
  assert.equal(hubHtml.includes("'<div class=\"approval-body\">' + renderText(approval.body)"), false);
  const start = hubHtml.indexOf("panel.querySelector('.approval-body')");
  assert.ok(start >= 0);
  const snippet = hubHtml.slice(start - 120, start + 160);
  assert.ok(snippet.includes('if (approval.body) {'));
  assert.ok(snippet.includes('renderText(body, approval.body)'));
  const css = hubHtml;
  assert.match(css, /\.md-rendered\s*\{[^}]*white-space:\s*normal/);
  assert.match(css, /\.md-expand-btn\s*\{[^}]*min-width:\s*44px/);
});

if (failed) {
  console.error(`\n${passed} passed, ${failed} failed.`);
  process.exitCode = 1;
} else {
  console.log(`\n${passed} passed, 0 failed.`);
}
