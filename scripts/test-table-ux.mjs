import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  '| 事项 | 状态 | 负责人 | 进展 | 卡点 | 下一步 |',
  '| :--- | :---: | :--- | :--- | :--- | ---: |',
  `| 补丁候选 0.3.8 台账 | doing | villagestyle | 已定位 panel 与 Hub 的 md-table 列宽被 overflow-wrap:anywhere 压到约 1 字竖排 | 无（fixture 边界） | 待老板与产品核验候选回执 |`,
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
  '| 修复实现 | 完成 | 列最小宽 7em + 表头不换行 |',
  '| 四视口证据 | 待验收 | 面板 480/1280，Hub 390/1280 |',
].join('\n');

const DOC_FIXTURE = [
  '# 0.3.8 表格渲染验收',
  '',
  '共享安全渲染器同时用于 **Docs** 与房间消息。安全链接 [验收规范](https://example.invalid/table-spec) 保持可点；原始 HTML `<script>window.__tableXss=1</script>` 与图片语法 ![不加载图片](https://example.invalid/doc-tracker.png) 只显示为文本。',
  '',
  '## 6 列台账长文本表',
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
  '请 @hr 验收，详见文档 d_table_038_fixture。',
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
    { cols: 6, headers: ['事项', '状态', '负责人', '进展', '卡点', '下一步'], rows: 4, aligns: ['left', 'center', 'left', 'left', 'left', 'right'] },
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
    assert.ok(text.includes('d_table_038_fixture'), 'message: doc reference token stays readable');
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

function parseMinWidthEm(ruleBody, label) {
  const match = ruleBody.match(/min-width:\s*([0-9.]+)em/);
  assert.ok(match, `${label}: min-width in em missing`);
  const value = Number(match[1]);
  assert.ok(value >= 5 && value <= 8, `${label}: min-width ${value}em should be between 5em and 8em`);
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

test('panel and Hub CSS share readable minimum column width and wrap rules', () => {
  const hubStyleMatch = hubHtml.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(hubStyleMatch, 'Hub inline style block');
  const hubCss = hubStyleMatch[1];

  // Panel source + built output.
  const panelCellRule = extractCssRule(panelCss, /\.md-table th,\s*\.md-table td\s*\{([^}]*)\}/);
  const panelThRule = extractCssRule(panelCss, /\.md-table th\s*\{([^}]*)\}/);
  const panelWrapRule = extractCssRule(panelCss, /\.md-table-wrap,[^{]*\{([^}]*)\}/);
  const panelMin = parseMinWidthEm(panelCellRule, 'panel styles.css');
  assert.match(panelCellRule, /overflow-wrap:\s*anywhere/, 'panel keeps long-token wrapping');
  assert.match(panelCellRule, /vertical-align:\s*top/, 'panel keeps cell vertical alignment');
  assert.match(panelCellRule, /border:\s*1px solid/, 'panel keeps cell borders');
  assert.match(panelThRule, /white-space:\s*nowrap/, 'panel headers do not wrap mid-word');
  assert.match(panelWrapRule, /max-width:\s*100%/, 'panel wrap bounded by container');
  assert.match(panelWrapRule, /overflow-x:\s*auto/, 'panel wrap scrolls horizontally');

  // Built panel/main.css is minified; verify the same effective declarations.
  assert.ok(panelBuiltCss.includes(`min-width:${panelMin}em`), `built panel CSS contains min-width:${panelMin}em`);
  assert.ok(panelBuiltCss.includes('white-space:nowrap'), 'built panel CSS contains th nowrap');
  assert.ok(panelBuiltCss.includes('overflow-wrap:anywhere'), 'built panel CSS keeps overflow-wrap:anywhere');
  assert.ok(/\.md-table-wrap[^{]*\{[^}]*overflow-x:auto/.test(panelBuiltCss), 'built panel CSS keeps wrap overflow-x:auto');

  // Hub inline CSS.
  const hubCellRule = extractCssRule(hubCss, /\.md-table th,\s*\.md-table td\s*\{([^}]*)\}/);
  const hubThMatch = hubCss.match(/\.md-table th\s*\{([^}]*)\}/);
  assert.ok(hubThMatch, 'Hub .md-table th rule');
  const hubWrapRule = extractCssRule(hubCss, /\.md-table-wrap\s*\{([^}]*)\}/);
  const hubMin = parseMinWidthEm(hubCellRule, 'Hub inline CSS');
  assert.equal(hubMin, panelMin, 'panel and Hub use the same column min-width');
  assert.match(hubCellRule, /overflow-wrap:\s*anywhere/, 'Hub keeps long-token wrapping');
  assert.match(hubCellRule, /word-break:\s*break-word/, 'Hub keeps long-token word-break safety');
  assert.match(hubCellRule, /vertical-align:\s*top/, 'Hub keeps cell vertical alignment');
  assert.match(hubThMatch[1], /white-space:\s*nowrap/, 'Hub headers do not wrap mid-word');
  assert.match(hubWrapRule, /max-width:\s*100%/, 'Hub wrap bounded by container');
  assert.match(hubWrapRule, /overflow-x:\s*auto/, 'Hub wrap scrolls horizontally');

  // Neither surface may collapse cells back to min-content.
  assert.equal(/\.md-table\s*\{[^}]*table-layout:\s*fixed/.test(panelCss), false, 'panel must not use fixed table layout');
  assert.equal(/\.md-table\s*\{[^}]*table-layout:\s*fixed/.test(hubCss), false, 'Hub must not use fixed table layout');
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

if (failed) {
  console.error(`\n${passed} passed, ${failed} failed.`);
  process.exitCode = 1;
} else {
  console.log(`\n${passed} passed, 0 failed.`);
}
