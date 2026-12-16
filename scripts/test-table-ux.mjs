import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { renderMarkdown } from '../shared/markdown-render.ts';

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
// Minimal DOM with the same safety contract as test-markdown.mjs:
// assigning HTML strings throws, so a regression to innerHTML is a hard fail.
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
  return { doc, root: doc.createElement('div') };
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
      // Table metadata is attribute-only so shared CSS can key on column count.
      if (name === 'data-cols') {
        assert.equal(element.localName, 'table');
        assert.match(value, /^[1-9][0-9]*$/);
        continue;
      }
      if (name.toLowerCase() === 'href') {
        assert.match(value, /^https?:\/\//i, `unsafe href ${value}`);
        assert.equal(element.localName, 'a');
      }
    }
  }
  assert.equal(byTag(root, 'script').length, 0, 'raw script element created');
  assert.equal(byTag(root, 'img').length, 0, 'image element created');
}

// ---------------------------------------------------------------------------
// Reusable fixtures: ledger 6-column wide table + normal 2/3-column tables.
// ---------------------------------------------------------------------------

const LONG_TOKEN = 'long_token_abcdefghijklmnopqrstuvwxyz0123456789';

const WIDE_LEDGER_TABLE = [
  '| 限制 | 行为 | 作用域·时间窗口·计数口径 | 用户可见影响 | 误判·绕过风险 | 出处 |',
  '| :--- | :---: | :--- | :--- | :--- | ---: |',
  `| 补丁候选 0.3.9 台账 | doing | villagestyle | 6 列宽表每列最小宽 11.5em，超宽时在 md-table-wrap 横向滚动 | 无（fixture 边界） | 待老板与产品核验候选回执 |`,
  `| 共享渲染器列数标记 | done | villagestyle | shared/markdown-render.ts 输出 md-table-cols-6 与 data-cols，两端同源构建 | 无 | 面板与 Hub 样式保持一致 |`,
  `| 窄视口横向滚动 | done | villagestyle | 表格超宽时在 md-table-wrap 横向滚动 ${LONG_TOKEN} | 真实活数据未测 | 等待四视口证据脚本复核 |`,
  '| <script>window.__tableXss=1</script> | 安全 | 纯文本 | <img src="https://example.invalid/x.png" onerror="window.__tableXss=2"> | [危险链接](javascript:alert(1)) | 不执行脚本也不加载图片 |',
].join('\n');

const NORMAL_2COL_TABLE = [
  '| 项目 | 说明 |',
  '| --- | --- |',
  '| 共享渲染器 | 面板与 Hub 同源构建，安全 DOM 渲染 |',
  '| 普通表格 | 2 列短表自适应，不无故出现滚动条 |',
  '| 安全链接 | [验收规范](https://example.invalid/table-spec) |',
].join('\n');

const NORMAL_3COL_TABLE = [
  '| 阶段 | 结果 | 备注 |',
  '| --- | --- | --- |',
  '| 根因定位 | 完成 | 列 min-content 被压到约 1 字 |',
  '| 修复实现 | 完成 | 宽表列最小宽 11.5em + 表头不换行 |',
  '| 四视口证据 | 待验收 | 面板 480/1280，Hub 390/1280 |',
].join('\n');

const DOC_FIXTURE = [
  '# 0.3.9 表格渲染验收',
  '',
  '共享安全渲染器同时用于 **Docs** 与房间消息。安全链接 [验收规范](https://example.invalid/table-spec) 保持可点；原始 HTML `<script>window.__tableXss=1</script>` 与图片语法 ![不加载图片](https://example.invalid/doc-tracker.png) 只显示为文本。',
  '',
  '## 6 列限制台账长文本表',
  '',
  WIDE_LEDGER_TABLE,
  '',
  '## 普通表格（2 列）',
  '',
  NORMAL_2COL_TABLE,
  '',
  '## 普通表格（3 列）',
  '',
  NORMAL_3COL_TABLE,
  '',
  '## 安全用例（必须显示为文本）',
  '',
  '<a href="javascript:alert(1)">raw link</a> 与 ![不加载图片](https://example.invalid/doc-tracker2.png) 保持纯文本。',
].join('\n');

const MESSAGE_FIXTURE = [
  '**消息：6 列台账宽表**',
  '',
  WIDE_LEDGER_TABLE,
  '',
  '请 @hr 验收，详见文档 d_table_039_fixture。',
  '',
  NORMAL_2COL_TABLE,
  '',
  NORMAL_3COL_TABLE,
  '',
  '图片语法 ![不加载图片](https://example.invalid/msg-tracker.png) 只显示为文本。',
].join('\n');

function assertRenderedFixture(root, mode) {
  assertSafeTree(root);
  const wraps = byClass(root, 'md-table-wrap');
  const tables = byTag(root, 'table');
  assert.equal(tables.length, 3, `${mode}: three tables expected`);
  assert.equal(wraps.length, 3, `${mode}: each table is wrapped in md-table-wrap`);

  const expected = [
    { cols: 6, headers: ['限制', '行为', '作用域·时间窗口·计数口径', '用户可见影响', '误判·绕过风险', '出处'], rows: 4, aligns: ['left', 'center', 'left', 'left', 'left', 'right'] },
    { cols: 2, headers: ['项目', '说明'], rows: 3, aligns: ['left', 'left'] },
    { cols: 3, headers: ['阶段', '结果', '备注'], rows: 3, aligns: ['left', 'left', 'left'] },
  ];

  expected.forEach((spec, index) => {
    const table = tables[index];
    const wrap = wraps[index];
    assert.equal(wrap.children.indexOf(table) >= 0, true, `${mode}: table ${spec.cols} is direct child of wrap`);
    assert.deepEqual(
      String(table.className).split(/\s+/).filter(Boolean).sort(),
      ['md-table', `md-table-cols-${spec.cols}`].sort(),
      `${mode}: table ${spec.cols} classes`,
    );
    assert.equal(table.getAttribute('data-cols'), String(spec.cols), `${mode}: data-cols ${spec.cols}`);
    assert.equal(table.hasAttribute('style'), false, `${mode}: no inline style on table`);

    const ths = byTag(table, 'th');
    assert.equal(ths.length, spec.cols, `${mode}: th count ${spec.cols}`);
    assert.deepEqual(ths.map((th) => th.textContent), spec.headers, `${mode}: headers ${spec.cols}`);
    assert.deepEqual(
      ths.map((th) => {
        const match = String(th.className).match(/md-align-(left|center|right)/);
        return match ? match[1] : null;
      }),
      spec.aligns,
      `${mode}: header alignment ${spec.cols}`,
    );

    const tbody = byTag(table, 'tbody')[0];
    assert.ok(tbody, `${mode}: tbody ${spec.cols}`);
    const rows = byTag(tbody, 'tr');
    assert.equal(rows.length, spec.rows, `${mode}: body rows ${spec.cols}`);
    for (const row of rows) {
      const cells = byTag(row, 'td');
      assert.equal(cells.length, spec.cols, `${mode}: every row has ${spec.cols} cells`);
      for (const cell of cells) {
        assert.ok(cell.textContent.length > 0, `${mode}: no empty cell`);
        assert.equal(cell.hasAttribute('style'), false, `${mode}: no inline style on td`);
      }
    }
  });

  // Long token stays literal in one cell with no injected markup.
  const wideTable = tables[0];
  const longTokenCells = byTag(wideTable, 'td').filter((td) => td.textContent.includes(LONG_TOKEN));
  assert.ok(longTokenCells.length >= 1, `${mode}: long token cell survives rendering`);
  assert.ok(longTokenCells[0].textContent.includes(LONG_TOKEN), `${mode}: long token text is intact`);

  // Raw HTML / dangerous protocol stay literal; image syntax never becomes <img>.
  const text = root.textContent;
  const minImageFallbacks = mode === 'doc' ? 2 : 1;
  assert.equal(byClass(root, 'md-image').length >= minImageFallbacks, true, `${mode}: image syntax rendered as inert text fallback`);
  assert.equal(byTag(root, 'a').every((a) => /^https:\/\//i.test(a.getAttribute('href') || '')), true, `${mode}: only https anchors`);
  assert.equal(
    byTag(root, 'a').every((a) => a.getAttribute('target') === '_blank'
      && String(a.getAttribute('rel')).includes('noopener')
      && String(a.getAttribute('rel')).includes('noreferrer')),
    true,
    `${mode}: safe link rel/target`,
  );
  if (mode === 'doc') {
    assert.ok(text.includes('<script>window.__tableXss=1</script>'), 'doc: raw script literal in table cell');
    assert.ok(text.includes('<img src="https://example.invalid/x.png" onerror="window.__tableXss=2">'), 'doc: raw img literal in table cell');
    assert.ok(text.includes('javascript:alert(1)'), 'doc: rejected javascript link stays literal');
    assert.ok(text.includes('![不加载图片](https://example.invalid/doc-tracker.png)') === false, 'doc: image syntax not shown raw');
    assert.ok(text.includes('不加载图片 (https://example.invalid/doc-tracker.png)'), 'doc: image fallback text present');
  } else {
    assert.ok(text.includes('请 @hr 验收'), 'message: mention text stays readable');
    assert.ok(text.includes('d_table_039_fixture'), 'message: doc reference token stays readable');
  }
}

// ---------------------------------------------------------------------------
// Shared renderer (panel + Hub same source)
// ---------------------------------------------------------------------------

test('shared renderer emits column-count metadata for 6-col ledger and 2/3-col tables in doc mode', () => {
  const { root } = mount();
  renderMarkdown(root, DOC_FIXTURE, { mode: 'doc' });
  assert.ok(root.classList.contains('md-rendered'));
  assertRenderedFixture(root, 'doc');
});

test('shared renderer emits the same column-count metadata in message mode', () => {
  const { root } = mount();
  renderMarkdown(root, MESSAGE_FIXTURE, { mode: 'message' });
  assertRenderedFixture(root, 'message');
});

test('column-count metadata tracks header cells for 2..6 columns and ragged rows', () => {
  for (const columns of [2, 3, 4, 5, 6]) {
    const header = Array.from({ length: columns }, (_, i) => `H${i + 1}`);
    const divider = Array.from({ length: columns }, () => '---');
    const shortRow = ['only-one'];
    const fullRow = Array.from({ length: columns }, (_, i) => `v${i + 1}`);
    const source = [`| ${header.join(' | ')} |`, `| ${divider.join(' | ')} |`, `| ${shortRow.join(' | ')} |`, `| ${fullRow.join(' | ')} |`].join('\n');
    const { root } = mount();
    renderMarkdown(root, source, { mode: 'message' });
    const table = byTag(root, 'table')[0];
    assert.ok(table, `${columns} cols: table exists`);
    assert.ok(table.classList.contains('md-table-cols-' + columns), `${columns} cols: class`);
    assert.equal(table.getAttribute('data-cols'), String(columns), `${columns} cols: data-cols`);
    assert.equal(byTag(table, 'th').length, columns, `${columns} cols: th count`);
    assert.equal(byTag(table, 'td').length >= columns, true, `${columns} cols: cells padded/rendered`);
    assert.equal(byTag(table, 'td').length % columns, 0, `${columns} cols: rectangular rows`);
    assert.equal(table.hasAttribute('style'), false, `${columns} cols: attribute-only metadata`);
    assertSafeTree(root);
  }
});

test('renderer source and built panel bundle keep attribute-only column metadata', () => {
  const rendererSource = readFileSync(path.join(ROOT, 'shared/markdown-render.ts'), 'utf8');
  assert.ok(rendererSource.includes('md-table-cols-${columnCount}'));
  assert.ok(rendererSource.includes("table.setAttribute('data-cols', String(columnCount))"));
  assert.equal(/table\.style\.|setAttribute\(['"]style['"]/.test(rendererSource), false, 'renderer must not set inline styles');
  const panelMain = readFileSync(path.join(ROOT, 'panel/main.ts'), 'utf8');
  assert.ok(panelMain.includes("import { renderMarkdown } from '../shared/markdown-render'"));
  const panelJs = readFileSync(path.join(ROOT, 'panel/main.js'), 'utf8');
  assert.ok(panelJs.includes('md-table-cols-'), 'built panel bundle contains column metadata');
  assert.ok(panelJs.includes('setAttribute("data-cols"') || panelJs.includes("setAttribute('data-cols'"), 'built panel bundle sets data-cols');
  assert.equal(panelJs.includes('innerHTML = `'), false, 'built panel bundle must not assemble table HTML strings');
});

// ---------------------------------------------------------------------------
// Built Hub renderer + CSS parity
// ---------------------------------------------------------------------------

const hubHtml = readFileSync(path.join(ROOT, 'hub/public/index.html'), 'utf8');
const panelCss = readFileSync(path.join(ROOT, 'panel/styles.css'), 'utf8');
const panelBuiltCss = readFileSync(path.join(ROOT, 'panel/main.css'), 'utf8');

function extractCssRule(css, selectorRegex) {
  const match = css.match(selectorRegex);
  assert.ok(match, `CSS rule not found: ${selectorRegex}`);
  return match[1];
}

function parseMinWidthEm(ruleBody, label, minEm, maxEm) {
  const match = ruleBody.match(/min-width:\s*([0-9.]+)em/);
  assert.ok(match, `${label}: min-width in em missing`);
  const value = Number(match[1]);
  assert.ok(
    value >= minEm && value <= maxEm,
    `${label}: min-width ${value}em should be between ${minEm}em and ${maxEm}em`,
  );
  return value;
}

test('Hub inline bundle renders the same 6-col ledger and normal tables safely', () => {
  const start = hubHtml.indexOf('/* @shared-markdown-render:start */');
  const end = hubHtml.indexOf('/* @shared-markdown-render:end */');
  assert.ok(start >= 0 && end > start, 'Hub inlined shared renderer markers');
  const bundle = hubHtml.slice(start, end);
  assert.ok(bundle.includes('md-table-cols-'), 'Hub bundle contains column metadata');
  assert.ok(bundle.includes('data-cols'), 'Hub bundle sets data-cols');
  const context = vm.createContext({ URL, console });
  vm.runInContext(bundle, context);
  assert.equal(typeof context.AgentRoomsMarkdown?.renderMarkdown, 'function');

  for (const mode of ['doc', 'message']) {
    const doc = new FakeDocument();
    const host = doc.createElement('div');
    context.AgentRoomsMarkdown.renderMarkdown(host, mode === 'doc' ? DOC_FIXTURE : MESSAGE_FIXTURE, { mode });
    assertRenderedFixture(host, mode);
  }
});

test('panel and Hub CSS share readable wide-table column width and compact normal-table rules', () => {
  const hubStyleMatch = hubHtml.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(hubStyleMatch, 'Hub inline style block');
  const hubCss = hubStyleMatch[1];
  const normalSelector = '\\.md-table-cols-2 th,\\s*\\.md-table-cols-2 td,\\s*\\.md-table-cols-3 th,\\s*\\.md-table-cols-3 td';

  // Panel source + built output.
  const panelCellRule = extractCssRule(panelCss, /\.md-table th,\s*\.md-table td\s*\{([^}]*)\}/);
  const panelNormalRule = extractCssRule(panelCss, new RegExp(`${normalSelector}\\s*\\{([^}]*)\\}`));
  const panelThRule = extractCssRule(panelCss, /\.md-table th\s*\{([^}]*)\}/);
  const panelWrapRule = extractCssRule(panelCss, /\.md-table-wrap,[^{]*\{([^}]*)\}/);
  const panelMin = parseMinWidthEm(panelCellRule, 'panel styles.css', 10, 13);
  const panelNormalMin = parseMinWidthEm(panelNormalRule, 'panel normal tables', 6, 8);
  assert.ok(panelMin >= 10, `panel wide column min-width ${panelMin}em should be readable (>=10em)`);
  assert.match(panelCellRule, /max-width:\s*24em/, 'panel caps a single wide column');
  assert.match(panelCellRule, /overflow-wrap:\s*anywhere/, 'panel keeps long-token wrapping');
  assert.match(panelCellRule, /vertical-align:\s*top/, 'panel keeps cell vertical alignment');
  assert.match(panelCellRule, /border:\s*1px solid/, 'panel keeps cell borders');
  assert.match(panelThRule, /white-space:\s*nowrap/, 'panel headers do not wrap mid-word');
  assert.match(panelWrapRule, /max-width:\s*100%/, 'panel wrap bounded by container');
  assert.match(panelWrapRule, /overflow-x:\s*auto/, 'panel wrap scrolls horizontally');

  // Built panel/main.css is minified; verify the same effective declarations.
  assert.ok(panelBuiltCss.includes(`min-width:${panelMin}em`), `built panel CSS contains min-width:${panelMin}em`);
  assert.ok(panelBuiltCss.includes(`max-width:24em`), 'built panel CSS contains max-width:24em');
  assert.ok(panelBuiltCss.includes(`min-width:${panelNormalMin}em`), `built panel CSS contains normal min-width:${panelNormalMin}em`);
  assert.ok(panelBuiltCss.includes('white-space:nowrap'), 'built panel CSS contains th nowrap');
  assert.ok(panelBuiltCss.includes('overflow-wrap:anywhere'), 'built panel CSS keeps overflow-wrap:anywhere');
  assert.ok(/\.md-table-wrap[^{]*\{[^}]*overflow-x:auto/.test(panelBuiltCss), 'built panel CSS keeps wrap overflow-x:auto');
  assert.ok(panelBuiltCss.includes('.md-table-cols-2 th'), 'built panel CSS keeps column-count scoped normal-table override');

  // Hub inline CSS.
  const hubCellRule = extractCssRule(hubCss, /\.md-table th,\s*\.md-table td\s*\{([^}]*)\}/);
  const hubNormalRule = extractCssRule(hubCss, new RegExp(`${normalSelector}\\s*\\{([^}]*)\\}`));
  const hubThMatch = hubCss.match(/\.md-table th\s*\{([^}]*)\}/);
  assert.ok(hubThMatch, 'Hub .md-table th rule');
  const hubWrapRule = extractCssRule(hubCss, /\.md-table-wrap\s*\{([^}]*)\}/);
  const hubMin = parseMinWidthEm(hubCellRule, 'Hub inline CSS', 10, 13);
  const hubNormalMin = parseMinWidthEm(hubNormalRule, 'Hub normal tables', 6, 8);
  assert.equal(hubMin, panelMin, 'panel and Hub use the same wide column min-width');
  assert.equal(hubNormalMin, panelNormalMin, 'panel and Hub use the same normal-table min-width');
  assert.match(hubCellRule, /max-width:\s*24em/, 'Hub caps a single wide column');
  assert.match(hubCellRule, /overflow-wrap:\s*anywhere/, 'Hub keeps long-token wrapping');
  assert.match(hubCellRule, /word-break:\s*break-word/, 'Hub keeps long-token word-break safety');
  assert.match(hubCellRule, /vertical-align:\s*top/, 'Hub keeps cell vertical alignment');
  assert.match(hubThMatch[1], /white-space:\s*nowrap/, 'Hub headers do not wrap mid-word');
  assert.match(hubWrapRule, /max-width:\s*100%/, 'Hub wrap bounded by container');
  assert.match(hubWrapRule, /overflow-x:\s*auto/, 'Hub wrap scrolls horizontally');

  // Neither surface may collapse cells back to min-content or force width:100%.
  assert.equal(/\.md-table\s*\{[^}]*table-layout:\s*fixed/.test(panelCss), false, 'panel must not use fixed table layout');
  assert.equal(/\.md-table\s*\{[^}]*table-layout:\s*fixed/.test(hubCss), false, 'Hub must not use fixed table layout');
  assert.equal(/\.md-table\s*\{[^}]*[^-]width:\s*100%/.test(panelCss), false, 'panel must not force table width 100%');
  assert.equal(/\.md-table\s*\{[^}]*[^-]width:\s*100%/.test(hubCss), false, 'Hub must not force table width 100%');
});

test('CSP and single-script Hub contract are unchanged by table metadata', () => {
  const hubMain = readFileSync(path.join(ROOT, 'hub/main.ts'), 'utf8');
  const cspMatch = hubMain.match(/'content-security-policy': `([^`]+)`/);
  assert.ok(cspMatch, 'CSP header not found in hub/main.ts');
  assert.equal(
    cspMatch[1],
    "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  assert.equal(hubHtml.match(/<script\b/gi)?.length, 1, 'Hub keeps a single inline script');
  assert.equal(/<script[^>]*\bsrc=/i.test(hubHtml), false, 'Hub loads no external script');
});

// ---------------------------------------------------------------------------
// Real headless-browser layout check at the four evidence viewports. Uses the
// actual panel/Hub CSS and the boss-screenshot 6-column fixture plus 2/3-column
// normal tables; skipped with a CSS layout-model fallback if no Chrome exists.
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) || null;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(fn, timeoutMs, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}${last ? `; last=${String(last)}` : ''}`);
}

let cdpNextId = 0;
function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const pending = new Map();
    socket.addEventListener('open', () => {
      resolve({
        close: () => socket.close(),
        send(method, params = {}) {
          const id = ++cdpNextId;
          return new Promise((resolveCall, rejectCall) => {
            pending.set(id, { resolve: resolveCall, reject: rejectCall });
            socket.send(JSON.stringify({ id, method, params }));
          });
        },
      });
    });
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${message.error.message} (${message.error.code})`));
      else waiter.resolve(message.result);
    });
    socket.addEventListener('error', reject);
  });
}

async function launchChrome(chromePath, profileDir) {
  const port = await freePort();
  const child = spawn(chromePath, [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--window-size=1400,1000',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  const wsUrl = await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const pages = await response.json();
      return pages.find((entry) => entry.type === 'page')?.webSocketDebuggerUrl ?? null;
    } catch {
      return null;
    }
  }, 20_000, 'headless Chrome CDP');
  const cdp = await connectCdp(wsUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return { child, cdp };
}

async function stopChrome(chrome) {
  if (!chrome) return;
  try { chrome.cdp.close(); } catch { /* ignore */ }
  if (chrome.child.exitCode === null && chrome.child.signalCode === null) {
    chrome.child.kill();
    const exited = await Promise.race([
      new Promise((resolve) => chrome.child.once('exit', () => resolve(true))),
      sleep(2_000).then(() => false),
    ]);
    if (!exited) spawnSync('taskkill', ['/pid', String(chrome.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  }
}

async function evaluateCdp(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: 20_000,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

const escapeHtml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const PROBE_WIDE = {
  cols: 6,
  headers: ['限制', '行为', '作用域·时间窗口·计数口径', '用户可见影响', '误判·绕过风险', '出处'],
  aligns: ['left', 'center', 'left', 'left', 'left', 'right'],
  rows: [
    ['任务派发上限', '同一房间每小时最多唤醒 12 次，超限后排队等待下一窗口', '仅统计 agent 房间消息，不含用户私聊；固定 60 分钟窗口按自然整点重置', '房间成员会看到「已排队」提示，重试由调度器自动完成', '多个短消息可能连续触发上限，但不绕过计数；手动触发同样计入', 'docs/system-wake-events-status.md §2.1'],
    ['单条消息字数', '超过 8,000 字拒绝写入并返回错误提示', '按 UTF-8 字符计数，不含 @ 提及与文档引用占位符，时间窗口为单次请求', '发送方看到红色错误条，消息不会进入列表，草稿保留', '拆分多条短消息可绕过长度限制，但每条仍计入频率配额', 'service/main.ts handlePostMessage'],
    ['表格列宽与滚动', `6 列宽表每列至少 11.5em，超宽时在 md-table-wrap 内横滑 ${LONG_TOKEN}`, '适用于 Docs 与房间消息的 Markdown 渲染，事件与审批正文同口径，无时间窗口', '窄屏首屏可见约 2 列并显示横向滚动条，1280 宽屏尽量整表展开', '长 token 自动折行，不撑破页面；普通 2/3 列短表不出现滚动条', 'shared/markdown-render.ts + panel/styles.css'],
    ['外部链接', '[验收规范](https://example.invalid/table-spec) 保持可点且新窗口打开', '仅允许 http/https 协议，javascript: 等危险协议按纯文本显示', '点击外部链接由宿主打开，不携带面板会话凭据', '纯文本展示的恶意协议不可点击，不能通过 Markdown 注入脚本', 'shared/markdown-render.ts sanitizeUrl'],
  ],
};
const PROBE_NORMAL2 = {
  cols: 2,
  headers: ['项目', '说明'],
  aligns: ['left', 'left'],
  rows: [
    ['普通表格', '2 列短表自适应，不产生多余滚动条'],
    ['安全链接', 'https://example.invalid/table-spec'],
  ],
};
const PROBE_NORMAL3 = {
  cols: 3,
  headers: ['阶段', '结果', '备注'],
  aligns: ['left', 'left', 'left'],
  rows: [
    ['根因', '完成', '7em 窄屏均摊列宽仍偏挤'],
    ['修复', '完成', '宽表列最小宽 11.5em + 整表横滚'],
  ],
};

function tableMarkup(spec) {
  const cellClass = (col, tag) => ` class="md-align-${spec.aligns[col]}"`;
  const head = `<tr>${spec.headers.map((text, col) => `<th${cellClass(col, 'th')}>${escapeHtml(text)}</th>`).join('')}</tr>`;
  const body = spec.rows.map((row) => `<tr>${row.map((text, col) => `<td${cellClass(col, 'td')}>${escapeHtml(text)}</td>`).join('')}</tr>`).join('');
  return `<div class="md-table-wrap"><table class="md-table md-table-cols-${spec.cols}" data-cols="${spec.cols}"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}

function probePage(css, rootFont, groups) {
  const probes = groups.map((group) => `<div class="probe" data-group="${group.id}" style="width:${group.width}px">${tableMarkup(PROBE_WIDE)}${tableMarkup(PROBE_NORMAL2)}${tableMarkup(PROBE_NORMAL3)}</div>`).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style><style>html,body{overflow:visible!important;height:auto!important;min-height:0!important;margin:0!important}${rootFont ? `html{font-size:${rootFont}px}` : ''}.probe{margin:0}</style></head><body class="doc-content"><div class="md-rendered">${probes}</div></body></html>`;
}

const PROBE_METRICS_EXPRESSION = `(() => {
  const round = (value) => Math.round(value * 100) / 100;
  const groups = [...document.querySelectorAll('.probe')].map((probe) => {
    const tables = [...probe.querySelectorAll('.md-table')].map((table) => {
      const wrap = table.closest('.md-table-wrap');
      const wrapStyle = getComputedStyle(wrap);
      const wrapBefore = wrap.scrollLeft;
      wrap.scrollLeft = 0;
      const maxScroll = Math.max(0, wrap.scrollWidth - wrap.clientWidth);
      wrap.scrollLeft = maxScroll > 0 ? Math.min(60, maxScroll) : 30;
      const scrollLeftAfter = wrap.scrollLeft;
      wrap.scrollLeft = 0;
      wrap.scrollLeft = wrapBefore;
      const cells = [...table.querySelectorAll('th, td')].map((cell) => {
        const rect = cell.getBoundingClientRect();
        const cs = getComputedStyle(cell);
        const fontSize = parseFloat(cs.fontSize) || 12;
        const lineHeight = parseFloat(cs.lineHeight) || fontSize * 1.45;
        const padL = parseFloat(cs.paddingLeft) || 0;
        const padR = parseFloat(cs.paddingRight) || 0;
        return {
          tag: cell.tagName.toLowerCase(),
          width: round(rect.width),
          height: round(rect.height),
          fontSize: round(fontSize),
          lineHeight: round(lineHeight),
          approxCharsPerLine: round(Math.max(0, rect.width - padL - padR) / fontSize),
          computedMinWidth: cs.minWidth,
          computedWhiteSpace: cs.whiteSpace,
        };
      });
      return {
        cols: Number(table.getAttribute('data-cols')),
        wrap: {
          clientWidth: wrap.clientWidth,
          scrollWidth: wrap.scrollWidth,
          maxScroll: round(maxScroll),
          scrollLeftAfter: round(scrollLeftAfter),
          canScrollX: scrollLeftAfter > 0 && maxScroll > 0,
          scrollbarHeight: Math.max(0, wrap.offsetHeight - wrap.clientHeight),
          overflowX: wrapStyle.overflowX,
          maxWidth: wrapStyle.maxWidth,
        },
        minCellWidth: round(Math.min(...cells.map((cell) => cell.width))),
        minApproxCharsPerLine: round(Math.min(...cells.map((cell) => cell.approxCharsPerLine))),
        cells,
      };
    });
    return { group: probe.getAttribute('data-group'), width: probe.getBoundingClientRect().width, tables };
  });
  return {
    innerWidth,
    innerHeight,
    documentScrollWidth: document.documentElement.scrollWidth,
    documentOverflowX: document.documentElement.scrollWidth > innerWidth + 1,
    groups,
  };
})()`;

async function browserLayoutCheck() {
  const chromePath = findChrome();
  const cases = [
    { surface: 'panel', css: panelCss, rootFont: 14, viewport: [480, 900], groups: [{ id: 'docs', width: 425, wide: 'scroll' }, { id: 'messages', width: 395, wide: 'scroll' }] },
    { surface: 'panel', css: panelCss, rootFont: 14, viewport: [1280, 900], groups: [{ id: 'docs', width: 1240, wide: 'fit' }, { id: 'messages', width: 1195, wide: 'fit' }] },
    { surface: 'hub', css: (hubHtml.match(/<style>([\s\S]*?)<\/style>/) || [])[1], rootFont: null, viewport: [390, 844], groups: [{ id: 'docs', width: 319, wide: 'scroll' }, { id: 'messages', width: 288, wide: 'scroll' }] },
    { surface: 'hub', css: (hubHtml.match(/<style>([\s\S]*?)<\/style>/) || [])[1], rootFont: null, viewport: [1280, 800], groups: [{ id: 'docs', width: 610, wide: 'scroll' }, { id: 'messages', width: 855, wide: 'fit' }] },
  ];
  if (!chromePath) {
    // CSS-derived lower bound fallback when no local Chrome is available.
    for (const entry of cases) {
      for (const group of entry.groups) {
        const fontSize = entry.surface === 'panel' ? 10.5 : 12;
        const wideMin = 6 * 11.5 * fontSize;
        const normal3Min = 3 * 7 * fontSize;
        if (group.wide === 'scroll') {
          assert.ok(wideMin >= group.width + 120, `${entry.surface} ${group.id} ${entry.viewport[0]}: wide min ${wideMin} not >= ${group.width + 120}`);
        } else {
          assert.ok(wideMin <= group.width + 1, `${entry.surface} ${group.id} ${entry.viewport[0]}: wide min ${wideMin} should fit ${group.width}`);
        }
        assert.ok(normal3Min <= group.width, `${entry.surface} ${group.id} ${entry.viewport[0]}: normal 3-col min ${normal3Min} > ${group.width}`);
      }
    }
    return { browser: false };
  }
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-rooms-table-ux-'));
  let chrome = null;
  try {
    await sleep(0);
    const profileDir = path.join(tmpDir, 'profile');
    chrome = await launchChrome(chromePath, profileDir);
    let caseIndex = 0;
    for (const entry of cases) {
      const [width, height] = entry.viewport;
      const pagePath = path.join(tmpDir, `probe-${caseIndex}.html`);
      caseIndex += 1;
      await writeFile(pagePath, probePage(entry.css, entry.rootFont, entry.groups), 'utf8');
      await chrome.cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        screenWidth: width,
        screenHeight: height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const url = `file:///${pagePath.replace(/\\/g, '/')}`;
      await chrome.cdp.send('Page.navigate', { url });
      await waitFor(async () => {
        const state = await evaluateCdp(chrome.cdp, `(() => ({ ready: document.readyState, tables: document.querySelectorAll('.md-table').length }))()`);
        return state && state.ready === 'complete' && state.tables === 6 ? state : null;
      }, 15_000, `probe ${entry.surface} ${width}x${height}`);
      await sleep(100);
      const metrics = await evaluateCdp(chrome.cdp, PROBE_METRICS_EXPRESSION);
      const tag = `${entry.surface} ${width}x${height}`;
      assert.equal(metrics.innerWidth, width, `${tag}: innerWidth`);
      assert.equal(metrics.documentOverflowX, false, `${tag}: documentOverflowX (${metrics.documentScrollWidth})`);
      assert.ok(metrics.documentScrollWidth <= width + 1, `${tag}: documentScrollWidth ${metrics.documentScrollWidth} > ${width}`);
      for (const expectedGroup of entry.groups) {
        const group = metrics.groups.find((item) => item.group === expectedGroup.id);
        assert.ok(group, `${tag} ${expectedGroup.id}: probe group missing`);
        assert.equal(group.tables.length, 3, `${tag} ${expectedGroup.id}: 3 tables`);
        const wide = group.tables.find((table) => table.cols === 6);
        const normal2 = group.tables.find((table) => table.cols === 2);
        const normal3 = group.tables.find((table) => table.cols === 3);
        assert.ok(wide && normal2 && normal3, `${tag} ${expectedGroup.id}: table set`);
        for (const table of group.tables) {
          const wideTable = table.cols >= 4;
          const minEm = wideTable ? 9 : 7;
          for (const cell of table.cells) {
            const minPx = minEm * cell.fontSize;
            assert.ok(cell.width >= minPx - 0.01, `${tag} ${expectedGroup.id} ${table.cols}col: cell width ${cell.width} < ${minEm}em`);
            assert.ok(parseFloat(cell.computedMinWidth) >= minPx - 0.01, `${tag} ${expectedGroup.id} ${table.cols}col: computed min-width ${cell.computedMinWidth} < ${minEm}em`);
            if (cell.tag === 'th') {
              assert.equal(cell.computedWhiteSpace, 'nowrap', `${tag} ${expectedGroup.id}: th nowrap`);
              assert.ok(cell.height <= cell.lineHeight * 2 + 2, `${tag} ${expectedGroup.id}: th single line`);
            }
          }
          if (wideTable) {
            assert.ok(table.minApproxCharsPerLine >= 10, `${tag} ${expectedGroup.id}: wide chars/line ${table.minApproxCharsPerLine} < 10`);
          }
        }
        assert.ok(wide.wrap.overflowX === 'auto' || wide.wrap.overflowX === 'scroll', `${tag} ${expectedGroup.id}: wrap overflow-x`);
        assert.equal(wide.wrap.maxWidth, '100%', `${tag} ${expectedGroup.id}: wrap max-width`);
        if (expectedGroup.wide === 'scroll') {
          assert.ok(wide.wrap.scrollWidth > wide.wrap.clientWidth, `${tag} ${expectedGroup.id}: wide must overflow (${wide.wrap.scrollWidth}/${wide.wrap.clientWidth})`);
          assert.ok(wide.wrap.maxScroll >= 120, `${tag} ${expectedGroup.id}: wide maxScroll ${wide.wrap.maxScroll} < 120`);
          assert.equal(wide.wrap.canScrollX, true, `${tag} ${expectedGroup.id}: wide canScrollX`);
          assert.ok(wide.wrap.scrollLeftAfter > 0, `${tag} ${expectedGroup.id}: wide scrollLeftAfter`);
          assert.ok(wide.wrap.scrollbarHeight > 0, `${tag} ${expectedGroup.id}: wide scrollbar not visible`);
        } else {
          assert.ok(wide.wrap.scrollWidth <= wide.wrap.clientWidth + 1, `${tag} ${expectedGroup.id}: wide should fit (${wide.wrap.scrollWidth}/${wide.wrap.clientWidth})`);
          assert.equal(wide.wrap.maxScroll, 0, `${tag} ${expectedGroup.id}: wide maxScroll`);
          assert.equal(wide.wrap.canScrollX, false, `${tag} ${expectedGroup.id}: wide canScrollX`);
        }
        for (const normal of [normal2, normal3]) {
          assert.ok(normal.wrap.scrollWidth <= normal.wrap.clientWidth + 1, `${tag} ${expectedGroup.id} ${normal.cols}col: normal overflows`);
          assert.equal(normal.wrap.maxScroll, 0, `${tag} ${expectedGroup.id} ${normal.cols}col: normal maxScroll`);
          assert.equal(normal.wrap.canScrollX, false, `${tag} ${expectedGroup.id} ${normal.cols}col: normal canScrollX`);
        }
      }
    }
    return { browser: true };
  } finally {
    await stopChrome(chrome);
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

try {
  const browserResult = await browserLayoutCheck();
  passed += 1;
  console.log(`ok ${passed} - real layout at 480/390/1280 for 6-col wide scroll and normal no-scroll tables${browserResult.browser ? '' : ' (CSS layout-model fallback: Chrome not found)'}`);
} catch (error) {
  failed += 1;
  console.error(`not ok ${passed + failed} - real layout at 480/390/1280 for 6-col wide scroll and normal no-scroll tables`);
  console.error(error);
}

if (failed) {
  console.error(`\n${passed} passed, ${failed} failed.`);
  process.exitCode = 1;
} else {
  console.log(`\n${passed} passed, 0 failed.`);
}
