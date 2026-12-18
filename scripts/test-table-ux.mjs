// 0.3.10 wide-table tiers (#48 A + D) and configurable reading size (#49).
//
// Node tests cover the shared safe renderer classification, the documented
// tokens/rules on both surfaces, DOM/JS wiring and version parity. When Chrome
// is available, a headless pass loads the real built panel CSS + built panel
// bundle and the real Hub inline CSS + bundle at the four evidence viewports
// and checks computed sizes, per-line density, column tiers, scroll states,
// sticky first column, hint/mask/scrollbar chrome and security invariants.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { classifyTableColumns, renderMarkdown } from '../shared/markdown-render.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readLf = (rel) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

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

async function testAsync(name, fn) {
  try {
    await fn();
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
  constructor(element) { this.element = element; }
  _set() { return new Set(String(this.element._className || '').split(/\s+/).filter(Boolean)); }
  _save(set) { this.element._className = [...set].join(' '); }
  add(...names) { const set = this._set(); for (const name of names) if (name) set.add(name); this._save(set); }
  remove(...names) { const set = this._set(); for (const name of names) set.delete(name); this._save(set); }
  contains(name) { return this._set().has(name); }
}

class FakeText {
  constructor(doc, value) { this.ownerDocument = doc; this.nodeType = 3; this.data = String(value); this.parentNode = null; }
  get textContent() { return this.data; }
  set textContent(value) { this.data = String(value); }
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
  get className() { return this._className; }
  set className(value) { this._className = String(value ?? ''); }
  get children() { return this.childNodes.filter((node) => node.nodeType === 1); }
  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', String(value)); }
  get textContent() { return this.childNodes.map((node) => node.textContent).join(''); }
  set textContent(value) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (value !== null && value !== undefined && String(value) !== '') {
      const text = new FakeText(this.ownerDocument, value);
      text.parentNode = this;
      this.childNodes.push(text);
    }
  }
  set innerHTML(value) { throw new Error(`innerHTML assignment is forbidden (${String(value).slice(0, 40)})`); }
  get innerHTML() { throw new Error('innerHTML read is forbidden'); }
  set outerHTML(value) { throw new Error(`outerHTML assignment is forbidden (${String(value).slice(0, 40)})`); }
  insertAdjacentHTML() { throw new Error('insertAdjacentHTML is forbidden'); }
  append(...nodes) {
    for (const node of nodes) {
      if (node === null || node === undefined) continue;
      const child = typeof node === 'string' ? new FakeText(this.ownerDocument, node) : node;
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.childNodes.push(child);
    }
  }
  appendChild(node) { this.append(node); return node; }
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
  hasAttribute(name) { return this.attributes.has(String(name)); }
  removeAttribute(name) { this.attributes.delete(String(name)); }
}

class FakeDocument {
  createElement(tag) { return new FakeElement(this, tag); }
  createTextNode(value) { return new FakeText(this, value); }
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
const classesOf = (el) => String(el.className || '').split(/\s+/).filter(Boolean);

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
// Fixtures: 5-col case table, 6-col ledger, normal 2/3-col tables.
// Visual width W uses full-width 1em, half-width 0.55em, markdown stripped.
// ---------------------------------------------------------------------------

const LONG_TOKEN = 'long_token_abcdefghijklmnopqrstuvwxyz0123456789';
const cjk = (n) => {
  const base = '限制行为作用域时间窗口计数口径用户可见影响误判绕过风险出处证据问题修订动作判断核验结论复核';
  let value = '';
  while (value.length < n) value += base;
  return value.slice(0, n);
};

const CASE5_HEADERS = ['编号', '对应 chair', 'rev1 问题与证据', 'rev2 最小修订动作', '检方判断'];
const CASE5_ROW = ['B1', 'chair-docs', cjk(520), cjk(123), '基本成立'];
const CASE5_TABLE = [
  `| ${CASE5_HEADERS.join(' | ')} |`,
  '| :--- | :--- | :--- | :--- | :--- |',
  `| ${CASE5_ROW.join(' | ')} |`,
].join('\n');

const LEDGER6_HEADERS = ['限制', '行为', '作用域·时间窗口·计数口径', '用户可见影响', '误判·绕过风险', '出处'];
const LEDGER6_ROWS = [
  ['任务派发上限', '同一房间每小时最多唤醒 12 次，超限后排队等待下一窗口', cjk(123), '房间成员会看到「已排队」提示，重试由调度器自动完成', cjk(210), 'docs/system-wake-events-status.md §2.1'],
  ['单条消息字数', '超过 8,000 字拒绝写入并返回错误提示', cjk(80), '发送方看到红色错误条，消息不会进入列表，草稿保留', cjk(230), 'docs/message-limits.md §2.2'],
  ['窄屏', `长 token｜${LONG_TOKEN} <script>window.__tableXss=1</script>`, '<img src="https://example.invalid/x.png" onerror="window.__tableXss=2">', '[危险链接](javascript:alert(1))', '不执行脚本也不加载图片', 'docs/security.md §3'],
];
const LEDGER6_TABLE = [
  `| ${LEDGER6_HEADERS.join(' | ')} |`,
  '| :--- | :--- | :--- | :--- | :--- | ---: |',
  ...LEDGER6_ROWS.map((row) => `| ${row.join(' | ')} |`),
].join('\n');

const NORMAL2_TABLE = [
  '| 项目 | 说明 |',
  '| --- | --- |',
  '| 共享渲染器 | 面板与 Hub 同源构建，安全 DOM 渲染 |',
  '| 普通表格 | 2 列短表自适应，不无故出现滚动条 |',
  '| 安全链接 | [验收规范](https://example.invalid/table-spec) |',
].join('\n');

const NORMAL3_TABLE = [
  '| 阶段 | 结果 | 备注 |',
  '| --- | --- | --- |',
  '| 根因定位 | 完成 | 列 min-content 被压到约 1 字 |',
  '| 修复实现 | 完成 | 宽表列分档 + 表头 only-S nowrap |',
  '| 四视口证据 | 待验收 | 面板 480/1280，Hub 390/1280 |',
].join('\n');

const DOC_FIXTURE = [
  '# 0.3.10 表格与阅读字号验收',
  '',
  '共享安全渲染器同时用于 **Docs** 与房间消息。安全链接 [验收规范](https://example.invalid/table-spec) 保持可点；原始 HTML `<script>window.__tableXss=1</script>` 与图片语法 ![不加载图片](https://example.invalid/doc-tracker.png) 只显示为文本。',
  '',
  '## 病例表（5 列）',
  '',
  CASE5_TABLE,
  '',
  '### 6 列限制台账长文本表',
  '',
  LEDGER6_TABLE,
  '',
  '#### 普通表格（2 列）',
  '',
  NORMAL2_TABLE,
  '',
  '##### 普通表格（3 列）',
  '',
  NORMAL3_TABLE,
  '',
  '段落间距与列表：',
  '',
  '- 列表第一项',
  '- 列表第二项',
  '',
  '> 引用段落',
  '',
  '```js',
  'const readingSize = "large";',
  '```',
  '',
  '---',
  '',
  '<a href="javascript:alert(1)">raw link</a> 与 ![不加载图片](https://example.invalid/doc-tracker2.png) 保持纯文本。',
].join('\n');

const MESSAGE_FIXTURE = [
  '**消息：5 列病例表与 6 列台账**',
  '',
  '# 消息一级标题',
  '',
  '## 消息二级标题',
  '',
  '#### 消息内标题',
  '',
  '请 @hr 验收，详见文档 d_table_0310_fixture。',
  '',
  CASE5_TABLE,
  '',
  LEDGER6_TABLE,
  '',
  '列表：',
  '',
  '- 消息列表项',
  '',
  '> 消息引用',
  '',
  '```ts',
  'const size: "standard" | "large" | "xlarge" = "large";',
  '```',
  '',
  NORMAL2_TABLE,
  '',
  NORMAL3_TABLE,
  '',
  '图片语法 ![不加载图片](https://example.invalid/msg-tracker.png) 只显示为文本。',
].join('\n');

const EXPECTED_TIERS = {
  case5: ['s', 's', 'xl', 'l', 's'],
  ledger6: ['s', 'm', 'l', 'm', 'xl', 'm'],
  normal2: [null, null],
  normal3: [null, null, null],
};

function assertTierClasses(table, tiers, label) {
  const ths = byTag(table, 'th');
  const tds = byTag(table, 'td');
  assert.equal(ths.length, tiers.length, `${label}: th count`);
  const tierOf = (el) => {
    const found = classesOf(el).map((name) => /^md-col-(s|m|l|xl)$/.exec(name)?.[1]).filter(Boolean);
    assert.ok(found.length <= 1, `${label}: at most one md-col class (${classesOf(el).join(' ')})`);
    return found[0] ?? null;
  };
  tiers.forEach((tier, index) => {
    assert.equal(tierOf(ths[index]), tier, `${label}: th[${index}] tier`);
    for (const td of tds.filter((_, i) => i % tiers.length === index)) {
      assert.equal(tierOf(td), tier, `${label}: td col ${index} tier`);
    }
  });
  const colClasses = elements(table, (el) => classesOf(el).some((name) => name.startsWith('md-col-')));
  if (tiers.every((tier) => tier === null)) {
    assert.equal(colClasses.length, 0, `${label}: <=3 cols must not carry md-col-* classes`);
  } else {
    assert.ok(colClasses.length >= tiers.length, `${label}: 4+ cols carry md-col-* classes`);
  }
}

function assertRenderedFixture(root, mode) {
  assertSafeTree(root);
  const wraps = byClass(root, 'md-table-wrap');
  const tables = byTag(root, 'table');
  assert.equal(tables.length, 4, `${mode}: four tables expected`);
  assert.equal(wraps.length, 4, `${mode}: each table is wrapped in md-table-wrap`);

  const expected = [
    { cols: 5, tiers: EXPECTED_TIERS.case5, rows: 1, aligns: ['left', 'left', 'left', 'left', 'left'] },
    { cols: 6, tiers: EXPECTED_TIERS.ledger6, rows: 3, aligns: ['left', 'left', 'left', 'left', 'left', 'right'] },
    { cols: 2, tiers: EXPECTED_TIERS.normal2, rows: 3, aligns: ['left', 'left'] },
    { cols: 3, tiers: EXPECTED_TIERS.normal3, rows: 3, aligns: ['left', 'left', 'left'] },
  ];

  expected.forEach((spec, index) => {
    const table = tables[index];
    const wrap = wraps[index];
    const label = `${mode} table ${index} (${spec.cols} cols)`;
    assert.ok(wrap.children.includes(table), `${label}: table is direct child of wrap`);
    assert.deepEqual(classesOf(table).sort(), ['md-table', `md-table-cols-${spec.cols}`].sort(), `${label}: table classes`);
    assert.equal(table.getAttribute('data-cols'), String(spec.cols), `${label}: data-cols`);
    assert.equal(table.hasAttribute('style'), false, `${label}: no inline style on table`);
    assert.equal(wrap.hasAttribute('style'), false, `${label}: no inline style on wrap`);

    const ths = byTag(table, 'th');
    assert.equal(ths.length, spec.cols, `${label}: th count`);
    assert.deepEqual(
      ths.map((th) => (/md-align-(left|center|right)/.exec(String(th.className)) || [])[1] ?? null),
      spec.aligns,
      `${label}: header alignment`,
    );
    assertTierClasses(table, spec.tiers, label);

    const tbody = byTag(table, 'tbody')[0];
    assert.ok(tbody, `${label}: tbody`);
    const rows = byTag(tbody, 'tr');
    assert.equal(rows.length, spec.rows, `${label}: body rows`);
    for (const row of rows) {
      const cells = byTag(row, 'td');
      assert.equal(cells.length, spec.cols, `${label}: rectangular row`);
      for (const cell of cells) {
        assert.ok(cell.textContent.length > 0, `${label}: no empty cell`);
        assert.equal(cell.hasAttribute('style'), false, `${label}: no inline style on td`);
      }
    }
  });

  // Long token and 520-char case cell stay literal in one cell.
  const caseTable = tables[0];
  const caseCells = byTag(caseTable, 'td');
  assert.ok(caseCells[2].textContent.includes(cjk(520)), `${mode}: 520-char case evidence intact`);
  assert.ok(byTag(tables[1], 'td').some((td) => td.textContent.includes(LONG_TOKEN)), `${mode}: long token cell survives`);

  // Raw HTML / dangerous protocol stay literal; image syntax never becomes <img>.
  const text = root.textContent;
  assert.equal(byClass(root, 'md-image').length >= 1, true, `${mode}: image syntax rendered as inert text fallback`);
  assert.equal(byTag(root, 'a').every((a) => /^https:\/\//i.test(a.getAttribute('href') || '')), true, `${mode}: only https anchors`);
  assert.equal(
    byTag(root, 'a').every((a) => a.getAttribute('target') === '_blank'
      && String(a.getAttribute('rel')).includes('noopener')
      && String(a.getAttribute('rel')).includes('noreferrer')),
    true,
    `${mode}: safe link rel/target`,
  );
  assert.ok(text.includes('<script>window.__tableXss=1</script>'), `${mode}: raw script literal`);
  assert.ok(text.includes('<img src="https://example.invalid/x.png" onerror="window.__tableXss=2">'), `${mode}: raw img literal`);
  assert.ok(text.includes('javascript:alert(1)'), `${mode}: rejected javascript link stays literal`);
  assert.ok(text.includes('不加载图片 (https://example.invalid/msg-tracker.png)') || text.includes('不加载图片 (https://example.invalid/doc-tracker.png)'), `${mode}: image fallback text`);
  if (mode === 'message') {
    assert.ok(text.includes('请 @hr 验收'), 'message: mention text stays readable');
    assert.ok(text.includes('d_table_0310_fixture'), 'message: doc reference token stays readable');
  }
}

// ---------------------------------------------------------------------------
// Group 1-2: shared renderer + column tiers (panel and Hub same source)
// ---------------------------------------------------------------------------

test('classifyTableColumns applies W thresholds S<=12, M<=60, L<=200, XL>200', () => {
  const classify = (cell) => classifyTableColumns(4, ['a', 'b', 'c', 'd'], [['x', 'y', 'z', cell]])[3];
  // Full-width glyphs count 1em; thresholds are inclusive at 12 / 60 / 200.
  assert.equal(classify('限'.repeat(12)), 's');
  assert.equal(classify('限'.repeat(13)), 'm');
  assert.equal(classify('限'.repeat(60)), 'm');
  assert.equal(classify('限'.repeat(61)), 'l');
  assert.equal(classify('限'.repeat(200)), 'l');
  assert.equal(classify('限'.repeat(201)), 'xl');
  // Half-width glyphs count 0.55em.
  assert.equal(classify('a'.repeat(21)), 's'); // 11.55
  assert.equal(classify('a'.repeat(22)), 'm'); // 12.1
  assert.equal(classify('a'.repeat(109)), 'm'); // 59.95
  assert.equal(classify('a'.repeat(110)), 'l'); // 60.5
  // Header width participates in the max.
  assert.deepEqual(
    classifyTableColumns(4, ['编号', 'x', 'y', cjk(70)], [['B1', '', '', '短']]),
    ['s', 's', 's', 'l'],
  );
  // Markdown markers are stripped; links count their label; images count alt text.
  const classifyCell = (cell) => classifyTableColumns(4, ['a', 'b', 'c', 'd'], [['x', 'y', 'z', cell]])[3];
  assert.equal(classifyCell('`code`'), 's');
  assert.equal(classifyCell('**bold**'), 's');
  assert.equal(classifyCell('[文字](https://example.invalid/very-long-url-here)'), 's');
  assert.equal(classifyCell('![说明](https://example.invalid/very-long-image-url-here)'), 's');
  assert.equal(classifyCell('x'.repeat(22)), 'm');
  assert.equal(classifyCell('**' + 'x'.repeat(22) + '**'), 'm');
  // 2/3-column tables never get column tiers.
  assert.deepEqual(classifyTableColumns(2, [cjk(300), cjk(300)], [[cjk(500), cjk(500)]]), [null, null]);
  assert.deepEqual(classifyTableColumns(3, ['a', 'b', 'c'], [[cjk(500), 'b', 'c']]), [null, null, null]);
});

test('5-col case table classifies as [s, s, xl, l, s]; 6-col ledger as [s, m, l, m, xl, m]', () => {
  assert.deepEqual(classifyTableColumns(5, CASE5_HEADERS, [CASE5_ROW]), EXPECTED_TIERS.case5);
  assert.deepEqual(classifyTableColumns(6, LEDGER6_HEADERS, LEDGER6_ROWS), EXPECTED_TIERS.ledger6);
});

test('renderer emits safe markdown tables with column tiers in doc mode', () => {
  const { root } = mount();
  renderMarkdown(root, DOC_FIXTURE, { mode: 'doc' });
  assert.ok(root.classList.contains('md-rendered'));
  assertRenderedFixture(root, 'doc');
});

test('renderer emits safe markdown tables with column tiers in message mode', () => {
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
    assert.equal(byTag(table, 'td').length % columns, 0, `${columns} cols: rectangular rows`);
    assert.equal(table.hasAttribute('style'), false, `${columns} cols: attribute-only metadata`);
    assertSafeTree(root);
  }
});

test('renderer source and built panel bundle keep DOM-only tiers and table refresh hook', () => {
  const rendererSource = readLf('shared/markdown-render.ts');
  assert.ok(rendererSource.includes('export function classifyTableColumns'));
  assert.ok(rendererSource.includes('export function refreshTableLayouts'));
  assert.ok(rendererSource.includes('md-table-cols-${columnCount}'));
  assert.ok(rendererSource.includes("table.setAttribute('data-cols', String(columnCount))"));
  assert.ok(rendererSource.includes('`md-align-${alignments[column] ?? \'left\'}${tier ? ` md-col-${tier}` : \'\'}`'));
  assert.ok(rendererSource.includes("hint.setAttribute('aria-hidden', 'true')"));
  assert.ok(rendererSource.includes('hint.textContent') || rendererSource.includes("label.textContent = '← 左右滑动 →'"), 'hint label text is set via textContent');
  assert.equal(/\.innerHTML\s*=|setAttribute\(['"]innerhtml['"]/.test(rendererSource), false, 'renderer must not assign innerHTML');
  assert.equal(/table\.style\.|setAttribute\(['"]style['"]/.test(rendererSource), false, 'renderer must not set inline styles');
  assert.ok(rendererSource.includes('ResizeObserver'));
  assert.ok(rendererSource.includes('observer.observe(wrap)'));
  assert.ok(rendererSource.includes('observer.observe(table)'));

  const panelMain = readFileSync(path.join(ROOT, 'panel/main.ts'), 'utf8');
  assert.ok(panelMain.includes("import { refreshTableLayouts } from '../shared/markdown-render'"));
  const panelJs = readFileSync(path.join(ROOT, 'panel/main.js'), 'utf8');
  assert.ok(panelJs.includes('md-table-cols-'), 'built panel bundle contains column metadata');
  assert.ok(panelJs.includes('md-col-'), 'built panel bundle contains column tier classes');
  assert.ok(panelJs.includes('data-cols'), 'built panel bundle sets data-cols');
  assert.ok(panelJs.includes('data-sticky-first') && panelJs.includes('data-scrollable'), 'built panel bundle contains table refresh and D state machine');
  assert.equal(panelJs.includes('innerHTML = `'), false, 'built panel bundle must not assemble table HTML strings');
});

test('Hub inline bundle renders the same fixtures and column tiers safely', () => {
  const html = readFileSync(path.join(ROOT, 'hub/public/index.html'), 'utf8');
  const start = html.indexOf('/* @shared-markdown-render:start */');
  const end = html.indexOf('/* @shared-markdown-render:end */');
  assert.ok(start >= 0 && end > start, 'Hub inlined shared renderer markers');
  const bundle = html.slice(start, end);
  assert.ok(bundle.includes('md-table-cols-'), 'Hub bundle contains column metadata');
  assert.ok(bundle.includes('md-col-'), 'Hub bundle contains column tiers');
  assert.ok(bundle.includes('data-sticky-first'), 'Hub bundle contains sticky-first state logic');
  const context = vm.createContext({ URL, console });
  vm.runInContext(bundle, context);
  assert.equal(typeof context.AgentRoomsMarkdown?.renderMarkdown, 'function');
  assert.equal(typeof context.AgentRoomsMarkdown?.refreshTableLayouts, 'function');
  assert.equal(typeof context.AgentRoomsMarkdown?.classifyTableColumns, 'function');

  for (const mode of ['doc', 'message']) {
    const doc = new FakeDocument();
    const host = doc.createElement('div');
    context.AgentRoomsMarkdown.renderMarkdown(host, mode === 'doc' ? DOC_FIXTURE : MESSAGE_FIXTURE, { mode });
    assertRenderedFixture(host, mode);
  }
});

// ---------------------------------------------------------------------------
// Group 3-4: tokens, scope rules, table tiers, D chrome, controls CSS
// ---------------------------------------------------------------------------

const panelCss = readLf('panel/styles.css');
const panelBuiltCss = readLf('panel/main.css');
const hubHtml = readLf('hub/public/index.html');
const hubStyleMatch = hubHtml.match(/<style>([\s\S]*?)<\/style>/);
assert.ok(hubStyleMatch, 'Hub inline style block');
const hubCss = hubStyleMatch[1];

const PANEL_TOKENS = {
  large: {
    '--ar-doc-fs': '14.5px', '--ar-doc-lh': '1.7', '--ar-doc-h2': '19px', '--ar-doc-h3': '17px', '--ar-doc-h45': '15.5px',
    '--ar-doc-head-mt': '18px', '--ar-doc-head-mb': '8px', '--ar-doc-p-mb': '10px',
    '--ar-doc-list-mt': '6px', '--ar-doc-list-mb': '10px', '--ar-doc-list-pl': '22px', '--ar-doc-li-my': '3px', '--ar-doc-hr-my': '12px', '--ar-doc-pre-pad': '10px',
    '--ar-code-fs': '13px', '--ar-code-lh': '1.55',
    '--ar-msg-fs': '14px', '--ar-msg-lh': '1.7', '--ar-msg-h1': '16px', '--ar-msg-h2': '15px', '--ar-msg-h35': '14px',
    '--ar-msg-head-mt': '10px', '--ar-msg-head-mb': '5px', '--ar-msg-p-mb': '8px',
    '--ar-msg-list-mt': '4px', '--ar-msg-list-mb': '8px', '--ar-msg-list-pl': '20px', '--ar-msg-li-my': '2px',
    '--ar-msg-quote-my': '6px 8px', '--ar-msg-quote-pad': '2px 10px', '--ar-msg-code-mt': '8px', '--ar-msg-code-mb': '12px', '--ar-msg-pre-pad': '10px',
    '--ar-table-fs': '13px', '--ar-table-lh': '1.55', '--ar-table-pad-y': '5px', '--ar-table-pad-x': '8px',
  },
  standard: {
    '--ar-doc-fs': '11.375px', '--ar-doc-lh': '1.6', '--ar-doc-h2': '14.875px', '--ar-doc-h3': '13.125px', '--ar-doc-h45': '12.25px',
    '--ar-doc-head-mt': '14px', '--ar-doc-head-mb': '6px', '--ar-doc-p-mb': '8px',
    '--ar-doc-list-mt': '4px', '--ar-doc-list-mb': '8px', '--ar-doc-list-pl': '20px', '--ar-doc-li-my': '2px', '--ar-doc-hr-my': '10px', '--ar-doc-pre-pad': '8px',
    '--ar-code-fs': '10.5px', '--ar-code-lh': '1.6',
    '--ar-msg-fs': '11.375px', '--ar-msg-lh': '1.55', '--ar-msg-h1': '13.125px', '--ar-msg-h2': '12.25px', '--ar-msg-h35': '11.375px',
    '--ar-msg-head-mt': '8px', '--ar-msg-head-mb': '4px', '--ar-msg-p-mb': '6px',
    '--ar-msg-list-mt': '3px', '--ar-msg-list-mb': '6px', '--ar-msg-list-pl': '18px', '--ar-msg-li-my': '1px',
    '--ar-msg-quote-my': '4px 6px', '--ar-msg-quote-pad': '2px 8px', '--ar-msg-code-mt': '4px', '--ar-msg-code-mb': '6px', '--ar-msg-pre-pad': '6px 8px',
    '--ar-table-fs': '10.5px', '--ar-table-lh': '1.45', '--ar-table-pad-y': '3px', '--ar-table-pad-x': '6px',
  },
  xlarge: {
    '--ar-doc-fs': '16px', '--ar-doc-lh': '1.7', '--ar-doc-h2': '21px', '--ar-doc-h3': '18.5px', '--ar-doc-h45': '17px',
    '--ar-doc-head-mt': '20px', '--ar-doc-head-mb': '9px', '--ar-doc-p-mb': '12px',
    '--ar-doc-list-mt': '7px', '--ar-doc-list-mb': '12px', '--ar-doc-list-pl': '24px', '--ar-doc-li-my': '4px', '--ar-doc-hr-my': '14px', '--ar-doc-pre-pad': '12px',
    '--ar-code-fs': '14.5px', '--ar-code-lh': '1.55',
    '--ar-msg-fs': '15.5px', '--ar-msg-lh': '1.7', '--ar-msg-h1': '17.5px', '--ar-msg-h2': '16.5px', '--ar-msg-h35': '15.5px',
    '--ar-msg-head-mt': '12px', '--ar-msg-head-mb': '6px', '--ar-msg-p-mb': '10px',
    '--ar-msg-list-mt': '5px', '--ar-msg-list-mb': '10px', '--ar-msg-list-pl': '22px', '--ar-msg-li-my': '3px',
    '--ar-msg-quote-my': '7px 10px', '--ar-msg-quote-pad': '3px 12px', '--ar-msg-code-mt': '10px', '--ar-msg-code-mb': '14px', '--ar-msg-pre-pad': '12px',
    '--ar-table-fs': '14.5px', '--ar-table-lh': '1.55', '--ar-table-pad-y': '6px', '--ar-table-pad-x': '9px',
  },
};

const HUB_TOKENS = {
  large: {
    '--ar-doc-fs': '14.5px', '--ar-doc-lh': '1.7', '--ar-doc-h2': '20px', '--ar-doc-h3': '17px', '--ar-doc-h4': '15.5px', '--ar-doc-h5': '15px',
    '--ar-doc-head-mt': '20px', '--ar-doc-head-mb': '8px', '--ar-doc-p-mb': '11px',
    '--ar-doc-list-mt': '5px', '--ar-doc-list-mb': '11px', '--ar-doc-list-pl': '24px', '--ar-doc-li-my': '3px', '--ar-doc-hr-my': '12px', '--ar-doc-pre-pad': '10px 12px',
    '--ar-code-fs': '13px', '--ar-code-lh': '1.55',
    '--ar-msg-fs': '14px', '--ar-msg-lh': '1.7', '--ar-msg-h1': '16px', '--ar-msg-h2': '15px', '--ar-msg-h35': '14px',
    '--ar-msg-head-mt': '10px', '--ar-msg-head-mb': '5px', '--ar-msg-p-mb': '8px',
    '--ar-msg-list-mt': '4px', '--ar-msg-list-mb': '8px', '--ar-msg-list-pl': '22px', '--ar-msg-li-my': '3px',
    '--ar-msg-quote-my': '6px 8px', '--ar-msg-quote-pad': '2px 10px', '--ar-msg-code-mt': '8px', '--ar-msg-code-mb': '12px', '--ar-msg-pre-pad': '10px',
    '--ar-msg-top-b': '13px', '--ar-msg-top-time': '11px',
    '--ar-table-fs': '13px', '--ar-table-lh': '1.55', '--ar-table-pad-y': '6px', '--ar-table-pad-x': '9px',
  },
  standard: {
    '--ar-doc-fs': '13px', '--ar-doc-lh': '1.6', '--ar-doc-h2': '18px', '--ar-doc-h3': '15.5px', '--ar-doc-h4': '14px', '--ar-doc-h5': '13.5px',
    '--ar-doc-head-mt': '16px', '--ar-doc-head-mb': '6px', '--ar-doc-p-mb': '9px',
    '--ar-doc-list-mt': '4px', '--ar-doc-list-mb': '9px', '--ar-doc-list-pl': '22px', '--ar-doc-li-my': '2px', '--ar-doc-hr-my': '10px', '--ar-doc-pre-pad': '8px 10px',
    '--ar-code-fs': '12px', '--ar-code-lh': '1.55',
    '--ar-msg-fs': '14px', '--ar-msg-lh': '1.45', '--ar-msg-h1': '14px', '--ar-msg-h2': '13.5px', '--ar-msg-h35': '13px',
    '--ar-msg-head-mt': '8px', '--ar-msg-head-mb': '4px', '--ar-msg-p-mb': '6px',
    '--ar-msg-list-mt': '3px', '--ar-msg-list-mb': '6px', '--ar-msg-list-pl': '20px', '--ar-msg-li-my': '2px',
    '--ar-msg-quote-my': '4px 6px', '--ar-msg-quote-pad': '2px 8px', '--ar-msg-code-mt': '4px', '--ar-msg-code-mb': '6px', '--ar-msg-pre-pad': '8px 10px',
    '--ar-msg-top-b': '12.5px', '--ar-msg-top-time': '10.5px',
    '--ar-table-fs': '12px', '--ar-table-lh': '1.5', '--ar-table-pad-y': '5px', '--ar-table-pad-x': '8px',
  },
  xlarge: {
    '--ar-doc-fs': '16px', '--ar-doc-lh': '1.7', '--ar-doc-h2': '22px', '--ar-doc-h3': '18.5px', '--ar-doc-h4': '17px', '--ar-doc-h5': '16.5px',
    '--ar-doc-head-mt': '22px', '--ar-doc-head-mb': '9px', '--ar-doc-p-mb': '13px',
    '--ar-doc-list-mt': '6px', '--ar-doc-list-mb': '13px', '--ar-doc-list-pl': '26px', '--ar-doc-li-my': '4px', '--ar-doc-hr-my': '14px', '--ar-doc-pre-pad': '12px 14px',
    '--ar-code-fs': '14.5px', '--ar-code-lh': '1.55',
    '--ar-msg-fs': '15.5px', '--ar-msg-lh': '1.7', '--ar-msg-h1': '17.5px', '--ar-msg-h2': '16.5px', '--ar-msg-h35': '15.5px',
    '--ar-msg-head-mt': '12px', '--ar-msg-head-mb': '6px', '--ar-msg-p-mb': '10px',
    '--ar-msg-list-mt': '5px', '--ar-msg-list-mb': '10px', '--ar-msg-list-pl': '24px', '--ar-msg-li-my': '4px',
    '--ar-msg-quote-my': '7px 10px', '--ar-msg-quote-pad': '3px 12px', '--ar-msg-code-mt': '10px', '--ar-msg-code-mb': '14px', '--ar-msg-pre-pad': '12px',
    '--ar-msg-top-b': '14px', '--ar-msg-top-time': '12px',
    '--ar-table-fs': '14.5px', '--ar-table-lh': '1.55', '--ar-table-pad-y': '7px', '--ar-table-pad-x': '10px',
  },
};

function extractTokenBlock(css, marker, label) {
  const start = css.indexOf(marker);
  assert.ok(start >= 0, `${label}: marker missing`);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  assert.ok(open > start && close > open, `${label}: block missing`);
  const out = {};
  for (const match of css.slice(open + 1, close).matchAll(/(--ar-[a-z0-9-]+)\s*:\s*([^;]+);/g)) out[match[1]] = match[2].trim();
  return out;
}

function assertTokens(css, marker, expected, label) {
  const actual = extractTokenBlock(css, marker, label);
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${label}: token names`);
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(actual[name], value, `${label}: ${name}`);
  }
}

test('panel CSS defines explicit px tokens for all three reading sizes (standard = 0.3.9 computed at 14px root)', () => {
  assert.ok(panelCss.includes('0.3.9 computed'), 'panel calibration note present');
  const largeStart = panelCss.indexOf('/* 0.3.10 reading sizes (#49)');
  assert.ok(largeStart > 0);
  const largeCss = panelCss.slice(largeStart);
  for (const size of ['large', 'standard', 'xlarge']) {
    const marker = size === 'large' ? '\n.app {' : `.app[data-reading-size="${size}"] {`;
    assertTokens(largeCss, marker, PANEL_TOKENS[size], `panel ${size}`);
  }
  assert.equal(/\brem\b/.test(extractTokenBlock(largeCss, '\n.app {', 'panel large') ? panelCss.slice(largeStart, panelCss.indexOf('}', largeStart)) : ''), false);
  // No root font-size scaling for reading sizes anywhere.
  for (const size of ['standard', 'large', 'xlarge']) {
    assert.equal(panelCss.includes(`data-reading-size="${size}"] { font-size`), false, `panel ${size} must not set font-size on scope root`);
  }
  assert.equal(/html\s*\{[^}]*font-size/.test(panelCss), false, 'panel must not scale html root font-size');
});

test('Hub CSS defines explicit px tokens for all three reading sizes', () => {
  for (const size of ['large', 'standard', 'xlarge']) {
    const marker = size === 'large' ? ':root {\n    --ar-doc-fs' : `:root[data-reading-size="${size}"] {`;
    assertTokens(hubCss, marker, HUB_TOKENS[size], `hub ${size}`);
  }
  assert.equal(/:root\[data-reading-size="[a-z]+"\]\s*\{[^}]*font-size\s*:/.test(hubCss), false, 'Hub must not scale root font-size');
  assert.equal(/html\s*\[data-reading-size[^{]*\{[^}]*font-size/.test(hubCss), false);
});

test('reading rules apply tokens only to docs/messages/table content on both surfaces', () => {
  const need = (css, re, label) => assert.ok(re.test(css), label);
  // Panel
  need(panelCss, /\.doc-content\s*\{[^}]*font-size:\s*var\(--ar-doc-fs\)[^}]*line-height:\s*var\(--ar-doc-lh\)/, 'panel doc-content tokens');
  need(panelCss, /\.doc-content \.md-h2\s*\{[^}]*font-size:\s*var\(--ar-doc-h2\)/, 'panel doc h2');
  need(panelCss, /\.doc-content \.md-h3\s*\{[^}]*font-size:\s*var\(--ar-doc-h3\)/, 'panel doc h3');
  need(panelCss, /\.doc-content \.md-h4,\s*\.doc-content \.md-h5\s*\{[^}]*font-size:\s*var\(--ar-doc-h45\)/, 'panel doc h45');
  need(panelCss, /\.doc-content \.md-p\s*\{[^}]*margin:\s*0 0 var\(--ar-doc-p-mb\)/, 'panel doc p');
  need(panelCss, /\.doc-content \.md-list\s*\{[^}]*margin:\s*var\(--ar-doc-list-mt\) 0 var\(--ar-doc-list-mb\)[^}]*padding-left:\s*var\(--ar-doc-list-pl\)/, 'panel doc list');
  need(panelCss, /\.doc-content \.md-li\s*\{[^}]*margin:\s*var\(--ar-doc-li-my\) 0/, 'panel doc li');
  need(panelCss, /\.doc-content \.md-hr\s*\{[^}]*margin:\s*var\(--ar-doc-hr-my\) 0/, 'panel doc hr');
  need(panelCss, /\.doc-content \.md-pre\s*\{[^}]*padding:\s*var\(--ar-doc-pre-pad\)/, 'panel doc pre');
  need(panelCss, /\.doc-content \.md-pre code\s*\{[^}]*font-size:\s*var\(--ar-code-fs\)[^}]*line-height:\s*var\(--ar-code-lh\)/, 'panel doc code');
  need(panelCss, /\.doc-content \.md-table\s*\{[^}]*font-size:\s*var\(--ar-table-fs\)[^}]*line-height:\s*var\(--ar-table-lh\)/, 'panel doc table');
  need(panelCss, /\.text\s*\{[^}]*font-size:\s*var\(--ar-msg-fs\)[^}]*line-height:\s*var\(--ar-msg-lh\)/, 'panel msg text');
  need(panelCss, /\.text \.md-h1\s*\{[^}]*font-size:\s*var\(--ar-msg-h1\)/, 'panel msg h1');
  need(panelCss, /\.text \.md-h3,\s*\.text \.md-h4,\s*\.text \.md-h5\s*\{[^}]*font-size:\s*var\(--ar-msg-h35\)/, 'panel msg h35');
  need(panelCss, /\.text \.md-p\s*\{[^}]*margin:\s*0 0 var\(--ar-msg-p-mb\)/, 'panel msg p');
  need(panelCss, /\.text \.md-list\s*\{[^}]*margin:\s*var\(--ar-msg-list-mt\) 0 var\(--ar-msg-list-mb\)[^}]*padding-left:\s*var\(--ar-msg-list-pl\)/, 'panel msg list');
  need(panelCss, /\.text \.md-li\s*\{[^}]*margin:\s*var\(--ar-msg-li-my\) 0/, 'panel msg li');
  need(panelCss, /\.text \.md-quote\s*\{[^}]*margin:\s*var\(--ar-msg-quote-my\)[^}]*padding:\s*var\(--ar-msg-quote-pad\)/, 'panel msg quote');
  need(panelCss, /\.text \.md-code-block\s*\{[^}]*margin:\s*var\(--ar-msg-code-mt\) 0 var\(--ar-msg-code-mb\)/, 'panel msg code block');
  need(panelCss, /\.text \.md-pre\s*\{[^}]*padding:\s*var\(--ar-msg-pre-pad\)/, 'panel msg pre');
  need(panelCss, /\.text \.md-table\s*\{[^}]*font-size:\s*var\(--ar-table-fs\)[^}]*line-height:\s*var\(--ar-table-lh\)/, 'panel msg table');
  // System/notice stays fixed chrome size.
  need(panelCss, /\.msg\.system \.text\s*\{[^}]*font-size:\s*0\.6875rem[^}]*line-height:\s*1\.55/, 'panel system text fixed');
  // Hub
  need(hubCss, /\.doc-body\s*\{[^}]*font-size:\s*var\(--ar-doc-fs\)[^}]*line-height:\s*var\(--ar-doc-lh\)/, 'hub doc-body tokens');
  need(hubCss, /\.doc-body \.md-h2\s*\{[^}]*font-size:\s*var\(--ar-doc-h2\)/, 'hub doc h2');
  need(hubCss, /\.doc-body \.md-h5\s*\{[^}]*font-size:\s*var\(--ar-doc-h5\)/, 'hub doc h5');
  need(hubCss, /\.doc-body \.md-p\s*\{[^}]*margin:\s*0 0 var\(--ar-doc-p-mb\)/, 'hub doc p');
  need(hubCss, /\.md-table\s*\{[^}]*font-size:\s*var\(--ar-table-fs\)[^}]*line-height:\s*var\(--ar-table-lh\)/, 'hub doc table');
  need(hubCss, /\.bubble\s*\{[^}]*font-size:\s*var\(--ar-msg-fs\)[^}]*line-height:\s*var\(--ar-msg-lh\)/, 'hub bubble tokens');
  need(hubCss, /\.bubble \.md-h1\s*\{[^}]*font-size:\s*var\(--ar-msg-h1\)/, 'hub msg h1');
  need(hubCss, /\.bubble \.md-h3,\s*\.bubble \.md-h4,\s*\.bubble \.md-h5\s*\{[^}]*font-size:\s*var\(--ar-msg-h35\)/, 'hub msg h35');
  need(hubCss, /\.bubble \.md-p\s*\{[^}]*margin:\s*0 0 var\(--ar-msg-p-mb\)/, 'hub msg p');
  need(hubCss, /\.bubble \.md-list\s*\{[^}]*margin:\s*var\(--ar-msg-list-mt\) 0 var\(--ar-msg-list-mb\)[^}]*padding-left:\s*var\(--ar-msg-list-pl\)/, 'hub msg list');
  need(hubCss, /\.bubble \.md-quote\s*\{[^}]*margin:\s*var\(--ar-msg-quote-my\)[^}]*padding:\s*var\(--ar-msg-quote-pad\)/, 'hub msg quote');
  need(hubCss, /\.md-table\s*\{[^}]*font-size:\s*var\(--ar-table-fs\)[^}]*line-height:\s*var\(--ar-table-lh\)/, 'hub msg table');
  need(hubCss, /\.msg-top b\s*\{[^}]*font-size:\s*var\(--ar-msg-top-b\)/, 'hub msg top b');
  need(hubCss, /\.msg-top time\s*\{[^}]*font-size:\s*var\(--ar-msg-top-time\)/, 'hub msg top time');
  need(hubCss, /\.msg\.system \.bubble\s*\{[^}]*font-size:\s*12px[^}]*line-height:\s*1\.45/, 'hub system bubble fixed');
  need(hubCss, /\.msg\.system \.msg-top time\s*\{[^}]*font-size:\s*10\.5px/, 'hub system time fixed');
});

test('#48 A table rules: content tiers, max-content table, container-query wide tiers, 2/3-col 7em, narrow xlarge 3-col', () => {
  for (const [name, css] of [['panel', panelCss], ['hub', hubCss]]) {
    const tableRule = (css.match(/\.md-table\s*\{([^}]*)\}/g) || []).map((rule) => rule.slice(rule.indexOf('{') + 1, -1)).find((body) => body.includes('table-layout')) || '';
    assert.ok(tableRule, `${name}: .md-table table-layout rule present`);
    assert.match(tableRule, /width:\s*max-content/, `${name}: table width max-content`);
    assert.match(tableRule, /table-layout:\s*auto/, `${name}: table-layout auto`);
    assert.equal(/[^-]width:\s*100%/.test(tableRule), false, `${name}: table must not force width 100%`);
    assert.equal(/table-layout:\s*fixed/.test(css), false, `${name}: no fixed table layout`);
    assert.match(css, /\.md-table th,\s*\.md-table td\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*none;/, `${name}: generic cells reset min/max width`);
    assert.equal(css.includes('24em'), false, `${name}: old 24em cap removed`);
    assert.match(css, /\.md-table-wrap\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*ar-table;/, `${name}: wrap container ar-table`);
    assert.match(css, /\.md-table-wrap\s*\{[^}]*overflow-x:\s*auto/, `${name}: wrap overflow-x auto`);
    assert.match(css, /\.md-table \.md-col-s\s*\{[^}]*white-space:\s*nowrap;[^}]*min-width:\s*3em;[^}]*max-width:\s*none;/, `${name}: S tier nowrap min 3em (natural width wins)`);
    assert.match(css, /\.md-table th\s*\{[^}]*white-space:\s*normal;/, `${name}: generic th wraps (only S nowrap)`);
    assert.equal(/\.md-table th\s*\{[^}]*white-space:\s*nowrap/.test(css), false, `${name}: th must not be globally nowrap`);
    assert.match(css, /\.md-table \.md-col-m\s*\{[^}]*min-width:\s*8em;[^}]*max-width:\s*12em;/, `${name}: M compact 8-12em`);
    assert.match(css, /\.md-table \.md-col-l\s*\{[^}]*min-width:\s*11\.5em;[^}]*max-width:\s*11\.5em;/, `${name}: L compact 11.5em`);
    assert.match(css, /\.md-table \.md-col-xl\s*\{[^}]*min-width:\s*19em;[^}]*max-width:\s*19em;/, `${name}: XL compact 19em`);
    assert.match(css, /\.md-table-cols-2 th,\s*\.md-table-cols-2 td,\s*\.md-table-cols-3 th,\s*\.md-table-cols-3 td\s*\{[^}]*min-width:\s*7em;[^}]*max-width:\s*none;/, `${name}: 2/3 cols 7em auto`);
    assert.match(css, /@container ar-table \(min-width:\s*820px\)\s*\{[\s\S]*?\.md-table \.md-col-m\s*\{[^}]*min-width:\s*8em;[^}]*max-width:\s*16em;[\s\S]*?\.md-table \.md-col-l\s*\{[^}]*min-width:\s*18em;[^}]*max-width:\s*18em;[\s\S]*?\.md-table \.md-col-xl\s*\{[^}]*min-width:\s*28em;[^}]*max-width:\s*28em;/, `${name}: wide container query 16/18/28em`);
    assert.match(css, /@container ar-table \(max-width:\s*306px\)\s*\{[^@]*\[data-reading-size="xlarge"\] \.md-table-cols-3 th,\s*\[data-reading-size="xlarge"\] \.md-table-cols-3 td\s*\{[^}]*min-width:\s*6\.5em;/, `${name}: narrow xlarge 3-col 6.5em fallback`);
  }
});

test('#48 D rules: 8px scrollbar, 28px mask, 22px hint, sticky first column with shadow', () => {
  for (const [name, css] of [['panel', panelCss], ['hub', hubCss]]) {
    assert.match(css, /\.md-table-wrap::-webkit-scrollbar\s*\{[^}]*height:\s*8px;[^}]*width:\s*8px;/, `${name}: 8px scrollbar`);
    assert.match(css, /\.md-table-wrap::-webkit-scrollbar-track\s*\{/, `${name}: scrollbar track`);
    assert.match(css, /\.md-table-wrap::-webkit-scrollbar-thumb\s*\{/, `${name}: scrollbar thumb`);
    assert.match(css, /\.md-table-wrap\[data-scrollable="true"\]:not\(\[data-at-end="true"\]\)\s*\{[^}]*-webkit-mask-image:\s*linear-gradient\(to right, #000 calc\(100% - 28px\), transparent 100%\);[^}]*mask-image:\s*linear-gradient\(to right, #000 calc\(100% - 28px\), transparent 100%\)/, `${name}: right-edge 28px fade only while scrollable and not at end`);
    assert.match(css, /\.md-table-scroll-hint\s*\{[^}]*display:\s*none;/, `${name}: hint hidden by default (no layout space)`);
    assert.match(css, /\.md-table-wrap\[data-scrollable="true"\] > \.md-table-scroll-hint\s*\{[^}]*position:\s*sticky;[^}]*left:\s*0;[^}]*display:\s*flex;[^}]*height:\s*22px;[^}]*font-size:\s*11\.5px;[^}]*pointer-events:\s*none;/, `${name}: hint sticky/flex 22px 11.5px`);
    assert.match(css, /\.md-table-wrap\[data-sticky-first="true"\] \.md-table th:first-child,\s*\.md-table-wrap\[data-sticky-first="true"\] \.md-table td:first-child\s*\{[^}]*position:\s*sticky;[^}]*left:\s*0;[^}]*z-index:\s*2;[^}]*background:\s*var\(--ar-sticky-bg/, `${name}: sticky first cell conditional with opaque background`);
    assert.match(css, /\.md-table-wrap\[data-sticky-first="true"\]\[data-at-start="false"\] \.md-table th:first-child,\s*\.md-table-wrap\[data-sticky-first="true"\]\[data-at-start="false"\] \.md-table td:first-child\s*\{[^}]*box-shadow:\s*6px 0 8px -4px rgba\(0,\s*0,\s*0,\s*0?\.22\)/, `${name}: sticky shadow once scrolled`);
    assert.match(css, /\.doc-(content|body) \.md-table-wrap\s*\{[^}]*--ar-sticky-bg:/, `${name}: surface sticky background token`);
  }
  assert.ok(panelCss.includes('.msg.user .text .md-table-wrap'));
  assert.ok(hubCss.includes('.msg.user .bubble .md-table-wrap'));
});

test('reading-size control CSS matches the 44px hit-area, segmented track and popover spec', () => {
  for (const [name, css] of [['panel', panelCss], ['hub', hubCss]]) {
    assert.match(css, /\.reading-size-btn\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;[^}]*font-size:\s*15px;[^}]*font-weight:\s*600;/, `${name}: Aa 44x44 15px/600`);
    assert.match(css, /\.reading-size-popover\s*\{[^}]*position:\s*fixed;[^}]*min-width:\s*236px;[^}]*max-width:\s*calc\(100vw - 24px\);[^}]*padding:\s*12px;[^}]*border-radius:\s*(10|12)px;/, `${name}: popover geometry`);
    assert.match(css, /\.reading-size-title\s*\{[^}]*font-size:\s*13px;[^}]*font-weight:\s*650;/, `${name}: title 13/650`);
    assert.match(css, /\.reading-size-group\s*\{[^}]*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\);[^}]*gap:\s*3px;[^}]*height:\s*50px;[^}]*padding:\s*3px;/, `${name}: segmented track 50px pad 3 gap 3`);
    assert.match(css, /\.reading-size-option span\s*\{[^}]*min-width:\s*64px;[^}]*min-height:\s*44px;[^}]*font-size:\s*13px;[^}]*font-weight:\s*500;/, `${name}: option 44h min 64 13px/500`);
    assert.match(css, /\.reading-size-option input:checked \+ span\s*\{[^}]*font-weight:\s*600;[^}]*border-color:\s*var\(--(?:oc-primary|accent)[^}]*background:\s*color-mix\(in oklab, var\(--(?:oc-primary|accent)[^}]*16%/, `${name}: selected weight 600 + border + 16% tint`);
    assert.match(css, /\.reading-size-option input:focus-visible \+ span\s*\{[^}]*outline:\s*2px solid[^}]*outline-offset:\s*-2px;/, `${name}: focus ring 2px inset`);
    assert.match(css, /\.reading-size-note\s*\{[^}]*font-size:\s*11\.5px;/, `${name}: note 11.5px`);
    assert.match(css, /@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.reading-size-option span\s*\{[^}]*transition:/, `${name}: transitions only without reduced motion`);
  }
  assert.match(panelCss, /\.reading-size-popover\s*\{[^}]*border-radius:\s*10px;[^}]*box-shadow:\s*0 8px 24px rgba\(0, 0, 0, 0\.18\);/, 'panel popover radius 10 + shadow');
  assert.match(hubCss, /\.reading-size-popover\s*\{[^}]*border-radius:\s*12px;[^}]*box-shadow:\s*var\(--shadow\);/, 'Hub popover radius 12 + shadow');
  // Chrome tokens: hint/scrollbar/popover text must not use --ar-* tokens.
  assert.equal(/\.reading-size-[a-z-]+[^{]*\{[^}]*var\(--ar-/.test(panelCss), false, 'panel popover never reads reading-size tokens');
  assert.equal(/\.reading-size-[a-z-]+[^{]*\{[^}]*var\(--ar-/.test(hubCss), false, 'Hub popover never reads reading-size tokens');
  assert.equal(/\.md-table-scroll-hint[^{]*\{[^}]*var\(--ar-/.test(panelCss + hubCss), false, 'hint chrome never reads reading-size tokens');
});

test('built panel/main.css keeps the new tables, D chrome and reading-size rules', () => {
  const checks = [
    'min-width:3em', 'min-width:11.5em', 'min-width:19em', 'min-width:28em', '@container ar-table',
    'min-width:6.5em', 'min-width: 820px', 'max-width: 306px',
    'data-scrollable', 'data-sticky-first', 'data-at-start', 'mask-image', '::-webkit-scrollbar',
    'reading-size-popover', 'reading-size-btn', 'data-reading-size=standard', 'data-reading-size=xlarge',
    '--ar-doc-fs: 14.5px', '--ar-doc-fs: 11.375px', '--ar-doc-fs: 16px',
  ];
  for (const needle of checks) assert.ok(panelBuiltCss.includes(needle), `panel/main.css missing ${needle}`);
  assert.equal(panelBuiltCss.includes('24em'), false, 'built panel CSS must not keep old 24em cap');
});

// ---------------------------------------------------------------------------
// Group 5-7: DOM wiring, a11y, persistence, version + CSP invariants
// ---------------------------------------------------------------------------

const panelHtml = readLf('panel/index.html');
const hubMain = readLf('hub/main.ts');
const panelMain = readLf('panel/main.ts');

function assertReadingSizeMarkup(html, opts) {
  const { surface, attrPattern, radioName } = opts;
  assert.match(html, attrPattern, `${surface}: static default data-reading-size="large"`);
  assert.ok(html.includes('aria-label="阅读字号"'), `${surface}: dialog label`);
  assert.ok(html.includes('role="dialog"'), `${surface}: dialog role`);
  assert.ok(html.includes('aria-modal="false"'), `${surface}: non-modal`);
  assert.ok(html.includes('role="radiogroup"'), `${surface}: radiogroup`);
  assert.ok(html.includes('class="reading-size-title">阅读字号</div>'), `${surface}: title`);
  assert.ok(html.includes('仅影响文档与消息正文；保存在本机。'), `${surface}: note`);
  const radios = [...html.matchAll(new RegExp(`<input type="radio" name="${radioName}" value="(standard|large|xlarge)"([^>]*)><span>([^<]+)</span>`, 'g'))];
  assert.deepEqual(radios.map((m) => m[1]), ['standard', 'large', 'xlarge'], `${surface}: radio order`);
  assert.deepEqual(radios.map((m) => m[3]), ['标准', '大', '特大'], `${surface}: radio labels`);
  assert.ok(radios[1][2].includes('checked'), `${surface}: large checked by default`);
  assert.equal(radios[0][2].includes('checked') || radios[2][2].includes('checked'), false, `${surface}: only large default checked`);
  assert.equal(html.includes('aria-live="polite">阅读字号') || /reading-size[^>]*aria-live/.test(html), false, `${surface}: no aria-live on control`);
  for (const trigger of opts.triggers) {
    assert.ok(html.includes(trigger), `${surface}: trigger missing ${trigger.slice(0, 60)}`);
  }
}

test('panel markup: two Aa entries, static large default, non-modal radiogroup dialog', () => {
  assertReadingSizeMarkup(panelHtml, {
    surface: 'panel',
    attrPattern: /<div class="app" data-reading-size="large">/,
    radioName: 'ar-reading-size',
    triggers: [
      '<button id="reading-size-open" class="icon-btn reading-size-btn" type="button" aria-label="阅读字号" title="阅读字号" aria-haspopup="dialog" aria-expanded="false" aria-controls="reading-size-popover">Aa</button>',
      '<button id="doc-reading-size" class="icon-btn reading-size-btn" type="button" aria-label="阅读字号" title="阅读字号" aria-haspopup="dialog" aria-expanded="false" aria-controls="reading-size-popover">Aa</button>',
    ],
  });
  const topbar = panelHtml.slice(panelHtml.indexOf('<div class="topbar">'), panelHtml.indexOf('<div id="new-room-form"'));
  assert.ok(topbar.indexOf('id="reading-size-open"') >= 0, 'panel topbar Aa exists');
  assert.ok(topbar.indexOf('id="reading-size-open"') < topbar.indexOf('id="new-room"'), 'panel topbar Aa sits left of + (new-room)');
  const overlayHead = panelHtml.slice(panelHtml.indexOf('overlay-head'), panelHtml.indexOf('id="doc-content"'));
  assert.ok(overlayHead.indexOf('id="doc-reading-size"') >= 0, 'panel doc overlay Aa exists');
  assert.ok(overlayHead.indexOf('id="doc-reading-size"') < overlayHead.indexOf('id="doc-close"'), 'panel doc overlay Aa sits left of close');
  assert.ok(panelHtml.includes('id="doc-reading-size"') && panelHtml.includes('aria-haspopup="dialog"'), 'panel doc Aa attributes');
});

test('Hub markup: html static large, Aa outside tablist in tabs-row, single script and no inline events', () => {
  assertReadingSizeMarkup(hubHtml, {
    surface: 'hub',
    attrPattern: /<html lang="en" data-reading-size="large">/,
    radioName: 'hub-reading-size',
    triggers: [
      '<button id="reading-size-open" class="icon-btn reading-size-btn" type="button" aria-label="阅读字号" title="阅读字号" aria-haspopup="dialog" aria-expanded="false" aria-controls="reading-size-popover">Aa</button>',
    ],
  });
  const rowStart = hubHtml.indexOf('<div class="tabs-row">');
  const rowEnd = hubHtml.indexOf('</div>', hubHtml.indexOf('id="reading-size-open"'));
  const row = hubHtml.slice(rowStart, rowEnd + 6);
  assert.ok(rowStart >= 0 && row.includes('class="tabs" role="tablist"'), 'tabs-row wraps tablist');
  const tablistStart = hubHtml.indexOf('<div class="tabs" role="tablist"');
  const tablistEnd = hubHtml.indexOf('</div>', hubHtml.indexOf('data-tab="docs"', tablistStart));
  const tablist = hubHtml.slice(tablistStart, tablistEnd);
  assert.ok(tablist.includes('data-tab="messages"') && tablist.includes('data-tab="tickets"') && tablist.includes('data-tab="docs"'), 'tablist has 3 tabs');
  assert.equal(tablist.includes('reading-size-open'), false, 'Aa button must not be inside role=tablist');
  assert.ok(hubHtml.indexOf('id="reading-size-open"') > tablistEnd, 'Aa follows tablist in tabs-row');
  assert.match(hubCss, /\.tabs-row\s*\{[^}]*display:\s*flex;[^}]*position:\s*sticky;[^}]*top:\s*0;/, 'tabs-row is sticky flex row at the .main scrollport top');
  assert.match(hubCss, /@media \(min-width:\s*821px\)\s*\{\s*html,\s*body\s*\{[^}]*overflow:\s*hidden;/, 'desktop locks window scroll so .main stays the scrollport');
  assert.match(hubCss, /\.tabs-row\s*\{\s*top:\s*58px;\s*\}/, 'mobile sticky tabs-row sits below the fixed 58px topbar');
  assert.match(hubCss, /\.tabs\s*\{[^}]*display:\s*flex;[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;/, 'tabs flex shrinkable');
  assert.match(hubCss, /\.tab\s*\{[^}]*padding:\s*10px 14px;[^}]*font-size:\s*13px;[^}]*min-height:\s*44px;/, 'tabs compact enough for 390');
  assert.equal(hubHtml.match(/<script\b/gi)?.length, 1, 'Hub keeps a single inline script');
  assert.equal(/<script[^>]*\bsrc=/i.test(hubHtml), false, 'Hub loads no external script');
  const bodyWithoutScripts = hubHtml.slice(hubHtml.indexOf('<body')).replace(/<script[\s\S]*?<\/script>/gi, '');
  assert.equal(/\son[a-z]+\s*=/i.test(bodyWithoutScripts), false, 'Hub body has no inline event handler attributes');
  assert.equal(/<link[^>]*\brel=["']?stylesheet/i.test(hubHtml), false, 'Hub loads no external stylesheet');
  assert.equal(/<script[^>]*\bsrc=/i.test(hubHtml), false, 'Hub loads no external script');
  // Gate/login/list views never get the room Aa button: only one reading-size trigger exists, inside the room header.
  assert.equal((hubHtml.match(/id="reading-size-open"/g) || []).length, 1, 'Hub has a single Aa trigger in the room view');
  assert.ok(hubHtml.indexOf('id="reading-size-open"') > hubHtml.indexOf('id="room"'), 'Hub Aa lives inside room view (hidden on login/list/empty/gate)');
});

test('panel JS: storage key, default fallback, rAF table refresh, focus/Esc/outside close and no auto-close', () => {
  const src = panelMain;
  assert.ok(src.includes("const READING_SIZE_KEY = 'ar_reading_size';"));
  assert.match(src, /function normalizeReadingSize\(value: unknown\): ReadingSize \{\s*return value === 'standard' \|\| value === 'xlarge' \|\| value === 'large' \? value : 'large';/, 'invalid/missing value falls back to large');
  assert.match(src, /function applyReadingSize\(value: ReadingSize\)[\s\S]*?app\.dataset\.readingSize = value;[\s\S]*?input\.checked = input\.value === value;/, 'apply sets .app data-reading-size and checked radios');
  assert.match(src, /function refreshReadingSizeTables\(\): void \{\s*window\.requestAnimationFrame\(\(\) => \{ refreshTableLayouts\(document\); \}\);/, 'rAF refreshTableLayouts');
  assert.match(src, /void host\.storage\.set\(READING_SIZE_KEY, value\)\.catch\(\(\) => undefined\);[\s\S]*?catch \{[\s\S]*?in-memory choice/, 'storage set failure keeps session choice silently');
  assert.match(src, /const storedSize = await host\.storage\.get\(READING_SIZE_KEY\);[\s\S]*?applyReadingSize\(normalizeReadingSize\(storedSize\)\);[\s\S]*?catch \{[\s\S]*?applyReadingSize\('large'\);/, 'storage get failure falls back to large');
  assert.match(src, /selected\?\.focus\(\{ preventScroll: true \}\);/, 'opening focuses selected radio without scrolling');
  assert.match(src, /input\.addEventListener\('change', \(\) => \{[\s\S]*?setReadingSize\(normalizeReadingSize\(input\.value\)\);[\s\S]*?\}\);/, 'radio change applies size and does not close the popover');
  assert.match(src, /document\.addEventListener\('pointerdown', \(event\) => \{[\s\S]*?if \(target && \(readingSizePopoverEl\.contains\(target\) \|\| readingSizeTriggers\.some\(\(entry\) => entry\.contains\(target\)\)\)\) return;[\s\S]*?closeReadingSizePopover\(false\);/, 'outside pointerdown closes');
  assert.match(src, /readingSizePopoverEl\.addEventListener\('focusout', \(event\) => \{[\s\S]*?closeReadingSizePopover\(false\);/, 'focus leaving popover closes');
  assert.match(src, /addEventListener\('keydown',[\s\S]*?if \(event\.key !== 'Escape'\) return;[\s\S]*?if \(readingSizeOpen\) \{[\s\S]*?closeReadingSizePopover\(true\);/, 'Esc closes and restores focus');
  assert.match(src, /setReadingSizeExpanded\(open: boolean\)[\s\S]*?aria-expanded/, 'aria-expanded synced on both triggers');
  assert.match(src, /window\.addEventListener\('resize', \(\) => \{[\s\S]*?positionReadingSizePopover\(\)/, 'resize repositions');
  assert.match(src, /window\.addEventListener\('scroll', \(\) => \{[\s\S]*?positionReadingSizePopover\(\)[\s\S]*?\}, true\);/, 'scroll repositions');
  assert.match(src, /if \(top \+ height > vh - 12\) \{[\s\S]*?above = rect\.top - 6 - height;[\s\S]*?above >= 12 \? above/, 'popover flips above when below lacks space');
  assert.ok(src.includes("trigger.setAttribute('aria-haspopup', 'dialog')") || panelHtml.includes('aria-haspopup="dialog"'), 'trigger aria-haspopup');
  assert.ok(src.includes("trigger.setAttribute('aria-controls', 'reading-size-popover')") || panelHtml.includes('aria-controls="reading-size-popover"'), 'trigger aria-controls');
  assert.equal(/innerHTML\s*=\s*[^;]*reading|reading[^;]*innerHTML\s*=/.test(src), false, 'reading-size code never uses innerHTML');
});

test('Hub JS: localStorage key, read/write fallbacks, single script startup, table refresh and close hooks', () => {
  const start = hubHtml.indexOf('const READING_SIZE_KEY');
  const end = hubHtml.indexOf('const state = {', start);
  assert.ok(start > 0 && end > start, 'Hub reading-size block exists in single script');
  const block = hubHtml.slice(start, end);
  assert.ok(block.includes("const READING_SIZE_KEY = 'hub_reading_size';"));
  assert.ok(block.includes("const READING_SIZE_VALUES = ['standard', 'large', 'xlarge'];"));
  assert.match(block, /const normalizeReadingSize = \(value\) => \(READING_SIZE_VALUES\.includes\(value\) \? value : 'large'\);/, 'Hub invalid falls back to large');
  assert.match(block, /try \{ return normalizeReadingSize\(localStorage\.getItem\(READING_SIZE_KEY\)\); \}\s*catch \{ return 'large'; \}/, 'Hub read failure falls back to large');
  assert.match(block, /try \{ localStorage\.setItem\(READING_SIZE_KEY, readingSize\); \} catch \{ \/\* keep this session's choice \*\/ \}/, 'Hub write failure keeps session choice');
  assert.match(block, /document\.documentElement\.setAttribute\('data-reading-size', readingSize\);/, 'Hub applies attribute on html');
  assert.match(block, /window\.requestAnimationFrame\(\(\) => \{[\s\S]*?refreshTableLayouts\?\.\(document\);/, 'Hub rAF refreshTableLayouts');
  assert.match(block, /readingSizeInputs\.find\(\(input\) => input\.checked\) \|\| readingSizeInputs\[0\];[\s\S]*?focus\(\{ preventScroll: true \}\)/, 'Hub focuses selected radio');
  assert.match(block, /input\.addEventListener\('change',[\s\S]*?selectReadingSize\(input\.value\);[\s\S]*?\}\);/, 'Hub change applies and keeps popover open');
  assert.match(block, /document\.addEventListener\('pointerdown',[\s\S]*?closeReadingSizePopover\(false\);/, 'Hub outside click closes');
  assert.match(block, /readingSizePopoverEl\?\.addEventListener\('focusout',[\s\S]*?closeReadingSizePopover\(false\);/, 'Hub focusout closes');
  assert.match(block, /addEventListener\('keydown', \(event\) => \{[\s\S]*?event\.key !== 'Escape' \|\| !readingSizeOpen[\s\S]*?closeReadingSizePopover\(true\);/, 'Hub Esc closes and restores focus');
  assert.match(block, /applyReadingSize\(readStoredReadingSize\(\)\);/, 'Hub applies stored size during startup');
  assert.ok(hubHtml.includes('closeReadingSizePopover(false)'), 'Hub closes popover in view transitions');
  // signOut and clearRoom reset/close the popover so Aa is not left open on gate/list.
  assert.match(hubHtml, /const signOut = \(\) => \{[\s\S]*?closeReadingSizePopover\(false\)/, 'signOut closes popover');
  assert.match(hubHtml, /const clearRoom = \(\) => \{[\s\S]*?closeReadingSizePopover\(false\)/, 'clearRoom closes popover');
});

test('the package version is consistent across package, plugin, service and Hub', () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const pluginPkg = JSON.parse(readFileSync(path.join(ROOT, 'plugin/package.json'), 'utf8'));
  const pluginSrc = readFileSync(path.join(ROOT, 'plugin/index.js'), 'utf8');
  const serviceMain = readFileSync(path.join(ROOT, 'service/main.ts'), 'utf8');
  const hubMainSrc = readFileSync(path.join(ROOT, 'hub/main.ts'), 'utf8');
  const version = pkg.version;
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  assert.equal(pluginPkg.version, version);
  // 0.4.2 H2 (#57): the plugin's running package version is explicit; it is
  // never the store schema VERSION = 1.
  assert.match(pluginSrc, new RegExp(`PLUGIN_VERSION\\s*=\\s*'${escaped}'`));
  assert.match(serviceMain, new RegExp(`SERVICE_VERSION\\s*=\\s*'${escaped}'`));
  assert.match(hubMainSrc, new RegExp(`HUB_VERSION\\s*=\\s*'${escaped}'`));
  const serviceJs = readFileSync(path.join(ROOT, 'service/main.js'), 'utf8');
  const hubJs = readFileSync(path.join(ROOT, 'hub/main.js'), 'utf8');
  assert.match(serviceJs, new RegExp(`SERVICE_VERSION = ['"]${escaped}['"]`), `built service/main.js has ${version}`);
  assert.match(hubJs, new RegExp(`HUB_VERSION = ['"]${escaped}['"]`), `built hub/main.js has ${version}`);
});

test('CSP and single-script Hub contract are unchanged (nonce script, no inline events)', () => {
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
// Real headless-browser checks at the four evidence viewports. Uses the real
// built panel/main.css + panel/main.js bundle and the real Hub inline CSS +
// inline shared bundle. Skipped with CSS-derived fallback only if no Chrome.
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findChrome() {
  const programFiles = process.env.ProgramFiles;
  const programFilesX86 = process.env['ProgramFiles(x86)'];
  const localAppData = process.env.LOCALAPPDATA;
  const candidates = [
    process.env.CHROME_PATH,
    programFiles ? path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    programFilesX86 ? path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
    localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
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
function connectCdp(wsUrl, hooks = {}) {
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
      if (!message.id) {
        if (message.method && hooks.onEvent) hooks.onEvent(message.method, message.params || {});
        return;
      }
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
  const exceptions = [];
  const cdp = await connectCdp(wsUrl, {
    onEvent(method, params) {
      if (method === 'Runtime.exceptionThrown') {
        exceptions.push(params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'exception');
      }
    },
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return { child, cdp, exceptions };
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
    if (!exited) {
      try { spawnSync('taskkill', ['/pid', String(chrome.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* ignore */ }
    }
  }
}

async function evaluateCdp(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: 30_000,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

const HUB_CSS_FIXTURE = `html, body { height: auto !important; overflow: visible !important; }
body { margin: 0; }
.shell { display: block !important; height: auto !important; margin: 0 !important; max-width: none !important; }
.main { overflow: visible !important; padding: 0 !important; }
.doc-view { overflow: visible !important; padding: 0 !important; border: 0 !important; background: transparent !important; min-height: 0 !important; }
.room { max-width: none !important; margin: 0 !important; }
#chrome-zone .reading-size-popover { position: static !important; }
#chrome-zone .top { position: static !important; }
#chrome-zone { margin-bottom: 12px; }
.probe { flex: none; }`;

const PANEL_CSS_FIXTURE = `html { font-size: 14px; }
html, body { height: auto !important; overflow: visible !important; }
body { margin: 0; }
.app { height: auto !important; display: block !important; }
.doc-content, .text { height: auto !important; max-height: none !important; overflow: visible !important; }
#chrome-zone .reading-size-popover { position: static !important; }
#chrome-zone { padding: 8px; }`;

function fixtureHtml(surface, wd, wm) {
  const case5 = CASE5_TABLE;
  const ledger = LEDGER6_TABLE;
  const normal2 = NORMAL2_TABLE;
  const normal3 = NORMAL3_TABLE;
  const docSource = DOC_FIXTURE;
  const msgSource = MESSAGE_FIXTURE;
  const bundleStart = hubHtml.indexOf('/* @shared-markdown-render:start */');
  const bundleEnd = hubHtml.indexOf('/* @shared-markdown-render:end */');
  const sharedBundle = hubHtml.slice(bundleStart, bundleEnd);
  const script = sharedBundle;
  const css = surface === 'panel' ? panelBuiltCss : hubCss;
  const extra = surface === 'panel' ? PANEL_CSS_FIXTURE : HUB_CSS_FIXTURE;
  const popover = `<div class="reading-size-popover">
      <div class="reading-size-title">阅读字号</div>
      <div class="reading-size-group" role="radiogroup" aria-label="阅读字号">
        <label class="reading-size-option"><input type="radio" name="fixture-size" value="standard"><span>标准</span></label>
        <label class="reading-size-option"><input type="radio" name="fixture-size" value="large" checked><span>大</span></label>
        <label class="reading-size-option"><input type="radio" name="fixture-size" value="xlarge"><span>特大</span></label>
      </div>
      <div class="reading-size-note">仅影响文档与消息正文；保存在本机。</div>
    </div>`;
  const chromePanel = `<div id="chrome-zone">
      <button class="icon-btn reading-size-btn" type="button">Aa</button>
      ${popover}
      <div class="msg system"><div class="text md-rendered">system notice</div></div>
    </div>`;
  const chromeHub = `<div id="chrome-zone">
      <div class="top"><button class="tab" type="button">Messages</button></div>
      <span class="signal-chip">chip</span>
      <div class="composer"><textarea id="chrome-composer">draft</textarea></div>
      <div class="msg system"><div class="bubble">system notice</div></div>
      <button class="icon-btn reading-size-btn" type="button">Aa</button>
      ${popover}
    </div>`;
  const body = surface === 'panel'
    ? `<div id="root"><div class="app" data-reading-size="large">
        ${chromePanel}
        <div class="doc-content"><div class="probe" id="docs-probe" data-group="docs"></div></div>
        <div class="msg"><div class="text"><div class="probe" id="messages-probe" data-group="messages"></div></div></div>
      </div></div>`
    : `<div id="app"><div class="shell"><main class="main"><div id="room" class="room">
        ${chromeHub}
        <div class="doc-view"><div class="doc-body"><div class="probe" id="docs-probe" data-group="docs"></div></div></div>
        <div class="messages"><div class="msg agent"><div class="msg-body"><div class="msg-top"><b id="fixture-msg-top-b">@dev</b><time id="fixture-msg-top-time">now</time></div><div class="bubble"><div class="probe" id="messages-probe" data-group="messages"></div></div></div></div></div>
      </div></main></div></div>`;
  const htmlOpen = surface === 'panel'
    ? '<!doctype html><html lang="zh-CN">'
    : '<!doctype html><html lang="en" data-reading-size="large">';
  const safeScript = script.replace(/<\/script/gi, '<\\/script');
  const js = (value) => JSON.stringify(value).replace(/</g, '\\u003c');
  return `${htmlOpen}<head><meta charset="utf-8"><style>${css}</style><style>${extra}</style></head><body>
${body}
<script>${safeScript}</script>
<script>
(() => {
  const docs = document.getElementById('docs-probe');
  const messages = document.getElementById('messages-probe');
  docs.style.width = ${JSON.stringify(wd)} + 'px';
  messages.style.width = ${JSON.stringify(wm)} + 'px';
  const render = window.AgentRoomsMarkdown && window.AgentRoomsMarkdown.renderMarkdown;
  render(docs, ${js(docSource)}, { mode: 'doc' });
  render(messages, ${js(msgSource)}, { mode: 'message' });
  window.__fixtureReady = true;
})();
</script></body></html>`;
}

const COLLECT_EXPRESSION = (surface, size) => `(async () => {
  const surface = ${JSON.stringify(surface)};
  const size = ${JSON.stringify(size)};
  const win = window;
  const doc = document;
  const round = (v) => Math.round(v * 100) / 100;
  const px = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
  const frames = (n = 3) => new Promise((resolve) => {
    const step = (left) => left <= 0 ? resolve(true) : requestAnimationFrame(() => step(left - 1));
    step(n);
  });
  const scope = surface === 'panel' ? doc.querySelector('.app') : doc.documentElement;
  const bundle = win.AgentRoomsMarkdown;
  if (!bundle || typeof bundle.refreshTableLayouts !== 'function') throw new Error('bundle missing refreshTableLayouts');
  scope.setAttribute('data-reading-size', size);
  bundle.refreshTableLayouts(doc);
  await frames(4);

  const ratio = (cs) => { const fs = px(cs.fontSize); const lh = px(cs.lineHeight); return fs > 0 ? lh / fs : 0; };
  const one = (el) => {
    if (!el) return null;
    const cs = win.getComputedStyle(el);
    return { fs: round(px(cs.fontSize)), lhRatio: round(ratio(cs)) };
  };
  const collectStyles = (group, rootSel, isHub) => {
    const probe = doc.getElementById(group + '-probe');
    const root = probe && probe.closest(rootSel);
    if (!root) return null;
    const q = (sel) => root.querySelector(sel);
    const csRoot = win.getComputedStyle(root);
    const csP = q('.md-p') ? win.getComputedStyle(q('.md-p')) : null;
    const csList = q('.md-list') ? win.getComputedStyle(q('.md-list')) : null;
    const csLi = q('.md-li') ? win.getComputedStyle(q('.md-li')) : null;
    const csHr = q('.md-hr') ? win.getComputedStyle(q('.md-hr')) : null;
    const csPre = q('.md-pre') ? win.getComputedStyle(q('.md-pre')) : null;
    const csCode = q('.md-pre code') ? win.getComputedStyle(q('.md-pre code')) : null;
    const csTable = q('.md-table') ? win.getComputedStyle(q('.md-table')) : null;
    const csTd = q('.md-table tbody td') ? win.getComputedStyle(q('.md-table tbody td')) : null;
    const csQuote = q('.md-quote') ? win.getComputedStyle(q('.md-quote')) : null;
    const block = (cs) => cs ? {
      mt: round(px(cs.marginTop)), mb: round(px(cs.marginBottom)), ml: round(px(cs.marginLeft)), mr: round(px(cs.marginRight)),
      pt: round(px(cs.paddingTop)), pr: round(px(cs.paddingRight)), pb: round(px(cs.paddingBottom)), pl: round(px(cs.paddingLeft)),
    } : null;
    return {
      root: { fs: round(px(csRoot.fontSize)), lhRatio: round(ratio(csRoot)) },
      h1: one(q('.md-h1')), h2: one(q('.md-h2')), h3: one(q('.md-h3')), h4: one(q('.md-h4')), h5: one(q('.md-h5')),
      p: csP ? { mb: round(px(csP.marginBottom)) } : null,
      list: csList ? block(csList) : null,
      li: csLi ? block(csLi) : null,
      hr: csHr ? block(csHr) : null,
      pre: csPre ? block(csPre) : null,
      code: one(q('.md-pre code')),
      table: csTable ? { fs: round(px(csTable.fontSize)), lhRatio: round(ratio(csTable)) } : null,
      td: csTd ? block(csTd) : null,
      quote: csQuote ? block(csQuote) : null,
    };
  };
  const csDocRoot = surface === 'panel' ? doc.querySelector('.doc-content') : doc.querySelector('.doc-body');
  const csMsgRoot = surface === 'panel'
    ? doc.querySelector('#messages-probe').closest('.text')
    : doc.querySelector('#messages-probe').closest('.bubble');
  const styles = {
    docs: collectStyles('docs', surface === 'panel' ? '.doc-content' : '.doc-body', surface === 'hub'),
    messages: collectStyles('messages', surface === 'panel' ? '.text' : '.bubble', surface === 'hub'),
    msgTop: surface === 'hub'
      ? { b: one(doc.getElementById('fixture-msg-top-b')), time: one(doc.getElementById('fixture-msg-top-time')) }
      : null,
  };
  const chrome = {
    btn: round(px(win.getComputedStyle(doc.querySelector('#chrome-zone .reading-size-btn')).fontSize)),
    title: round(px(win.getComputedStyle(doc.querySelector('#chrome-zone .reading-size-title')).fontSize)),
    option: round(px(win.getComputedStyle(doc.querySelector('#chrome-zone .reading-size-option span')).fontSize)),
    note: round(px(win.getComputedStyle(doc.querySelector('#chrome-zone .reading-size-note')).fontSize)),
  };
  if (surface === 'panel') {
    chrome.system = round(px(win.getComputedStyle(doc.querySelector('#chrome-zone .msg.system .text')).fontSize));
  } else {
    chrome.system = round(px(win.getComputedStyle(doc.querySelector('#chrome-zone .msg.system .bubble')).fontSize));
    chrome.tab = round(px(win.getComputedStyle(doc.querySelector('#chrome-zone .tab')).fontSize));
    chrome.chip = round(px(win.getComputedStyle(doc.querySelector('#chrome-zone .signal-chip')).fontSize));
    chrome.composer = round(px(win.getComputedStyle(doc.querySelector('#chrome-zone .composer textarea')).fontSize));
  }

  const collectTable = async (table, group) => {
    const wrap = table.closest('.md-table-wrap');
    const ths = [...table.querySelectorAll('thead th')];
    const firstRow = [...table.querySelectorAll('tbody tr:first-child td')];
    const tierOf = (el) => { const m = String(el.className).match(/md-col-(s|m|l|xl)/); return m ? m[1] : null; };
    const cellInfo = (el, row, col) => {
      const cs = win.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const fs = px(cs.fontSize);
      const lh = px(cs.lineHeight);
      const padL = px(cs.paddingLeft);
      const padR = px(cs.paddingRight);
      const padT = px(cs.paddingTop);
      const padB = px(cs.paddingBottom);
      return {
        tag: el.tagName.toLowerCase(), row, col, tier: tierOf(el),
        left: round(r.left), top: round(r.top),
        width: round(r.width), height: round(r.height),
        fs: round(fs), lh: round(lh), lhRatio: round(fs > 0 ? lh / fs : 0),
        padL: round(padL), padR: round(padR), padT: round(padT), padB: round(padB),
        contentWidth: round(r.width - padL - padR), contentHeight: round(r.height - padT - padB),
        charsPerLine: round((r.width - padL - padR) / fs),
        lines: Math.max(1, Math.round((r.height - padT - padB) / lh)),
        whiteSpace: cs.whiteSpace, position: cs.position, bg: cs.backgroundColor, boxShadow: cs.boxShadow,
        minWidth: round(px(cs.minWidth)), maxWidth: cs.maxWidth,
      };
    };
    const state = () => ({
      scrollable: wrap.getAttribute('data-scrollable'),
      atStart: wrap.getAttribute('data-at-start'),
      atEnd: wrap.getAttribute('data-at-end'),
      stickyFirst: wrap.getAttribute('data-sticky-first'),
      scrollLeft: round(wrap.scrollLeft),
    });
    const wrapStyle = win.getComputedStyle(wrap);
    const hint = wrap.querySelector(':scope > .md-table-scroll-hint');
    const hintStyle = hint ? win.getComputedStyle(hint) : null;
    const hintRect = hint ? hint.getBoundingClientRect() : null;
    const maxScroll = Math.max(0, wrap.scrollWidth - wrap.clientWidth);
    wrap.scrollLeft = 0;
    await frames(3);
    const start = state();
    const startCell = cellInfo(ths[0], 'head', 0);
    const maskAt = () => { const s = win.getComputedStyle(wrap); return s.maskImage && s.maskImage !== 'none' ? s.maskImage : (s.webkitMaskImage || 'none'); };
    const maskStart = maskAt();
    let mid = null;
    let end = null;
    if (maxScroll > 0.5) {
      wrap.scrollLeft = Math.max(1, maxScroll / 2);
      await frames(3);
      const midCell = cellInfo(ths[0], 'head', 0);
      mid = { state: state(), cell: midCell, mask: maskAt() };
      wrap.scrollLeft = maxScroll;
      await frames(3);
      const endCell = cellInfo(ths[0], 'head', 0);
      end = { state: state(), cell: endCell, mask: maskAt() };
      wrap.scrollLeft = 0;
      await frames(2);
    }
    const thCells = ths.map((el, col) => cellInfo(el, 'head', col));
    const tdCells = firstRow.map((el, col) => cellInfo(el, 'body', col));
    return {
      group, cols: Number(table.getAttribute('data-cols')), tiers: thCells.map((cell) => cell.tier),
      tableWidth: round(table.getBoundingClientRect().width),
      wrap: {
        clientWidth: wrap.clientWidth, scrollWidth: wrap.scrollWidth, maxScroll: round(maxScroll),
        scrollbarHeight: Math.max(0, wrap.offsetHeight - wrap.clientHeight),
        overflowX: wrapStyle.overflowX, containerType: wrapStyle.containerType, containerName: wrapStyle.containerName,
      },
      hint: hint ? {
        display: hintStyle.display, height: round(hintRect.height), width: round(hintRect.width),
        fontSize: round(px(hintStyle.fontSize)), text: hint.textContent, ariaHidden: hint.getAttribute('aria-hidden'),
        position: hintStyle.position, pointerEvents: hintStyle.pointerEvents,
      } : null,
      start, startCell, maskStart, mid, end,
      thCells, tdCells,
    };
  };

  const groups = [];
  for (const [group, rootSel] of [['docs', surface === 'panel' ? '.doc-content' : '.doc-body'], ['messages', surface === 'panel' ? '.text' : '.bubble']]) {
    const probe = doc.getElementById(group + '-probe');
    const root = probe.closest(rootSel);
    const rootCs = win.getComputedStyle(root);
    const probeRect = probe.getBoundingClientRect();
    const fontSize = px(rootCs.fontSize);
    const tables = [];
    for (const table of probe.querySelectorAll('.md-table')) tables.push(await collectTable(table, group));
    groups.push({
      group, containerWidth: round(probeRect.width), fontSize: round(fontSize),
      charsPerLine: round(probeRect.width / fontSize), tables,
    });
  }
  const security = (() => {
    const scopeEl = doc.getElementById('room') || doc.querySelector('.app');
    const text = scopeEl.textContent || '';
    const anchors = [...scopeEl.querySelectorAll('a')].map((a) => ({ href: a.getAttribute('href') || '', target: a.getAttribute('target') || '', rel: a.getAttribute('rel') || '' }));
    return {
      imgCount: scopeEl.querySelectorAll('img').length,
      scriptCount: scopeEl.querySelectorAll('script').length,
      badAnchors: anchors.filter((a) => !/^https?:\\/\\//i.test(a.href) || a.target !== '_blank' || !a.rel.includes('noopener') || !a.rel.includes('noreferrer')).length,
      safeAnchors: anchors.filter((a) => /^https?:\\/\\//i.test(a.href)).length,
      imageFallback: scopeEl.querySelectorAll('.md-image').length,
      literalScript: text.includes('<script>window.__tableXss=1</script>'),
      literalImg: text.includes('<img src="https://example.invalid/x.png" onerror="window.__tableXss=2">'),
      literalJavascript: text.includes('javascript:alert(1)'),
      xssVar: typeof win.__tableXss === 'undefined' ? null : win.__tableXss,
    };
  })();
  return {
    surface, size,
    attr: scope.getAttribute('data-reading-size'),
    viewport: {
      innerWidth: win.innerWidth, innerHeight: win.innerHeight,
      documentScrollWidth: doc.documentElement.scrollWidth,
      documentOverflowX: doc.documentElement.scrollWidth > win.innerWidth + 1,
    },
    styles, chrome, security, groups,
    docWidths: { docs: csDocRoot ? round(px(win.getComputedStyle(csDocRoot).fontSize)) : null, messages: csMsgRoot ? round(px(win.getComputedStyle(csMsgRoot).fontSize)) : null },
  };
})()`;

const DYNAMIC_EXPRESSION = `(async () => {
  const win = window;
  const doc = document;
  const frames = (n = 3) => new Promise((resolve) => {
    const step = (left) => left <= 0 ? resolve(true) : requestAnimationFrame(() => step(left - 1));
    step(n);
  });
  const scope = doc.querySelector('.app');
  const bundle = win.AgentRoomsMarkdown;
  const wrap = doc.querySelector('#docs-probe .md-table[data-cols="5"]').closest('.md-table-wrap');
  const setSize = async (size) => { scope.setAttribute('data-reading-size', size); bundle.refreshTableLayouts(doc); await frames(4); };
  const state = () => ({
    maxScroll: Math.max(0, wrap.scrollWidth - wrap.clientWidth),
    scrollLeft: wrap.scrollLeft,
    scrollable: wrap.getAttribute('data-scrollable'),
    atStart: wrap.getAttribute('data-at-start'),
    atEnd: wrap.getAttribute('data-at-end'),
    stickyFirst: wrap.getAttribute('data-sticky-first'),
    shadow: win.getComputedStyle(wrap.querySelector('thead th')).boxShadow,
  });
  await setSize('xlarge');
  const xlarge = state();
  wrap.scrollLeft = xlarge.maxScroll;
  await frames(3);
  const atEndX = state();
  await setSize('standard');
  const clamped = state();
  wrap.scrollLeft = 0;
  await frames(2);
  // ResizeObserver: widening the reading column must clear scroll state without an explicit refresh.
  const probe = doc.getElementById('docs-probe');
  await setSize('large');
  const narrow = state();
  probe.style.width = '1000px';
  await new Promise((resolve) => setTimeout(resolve, 250));
  await frames(3);
  const widened = state();
  probe.style.width = '425px';
  await new Promise((resolve) => setTimeout(resolve, 250));
  await frames(3);
  const restored = state();
  return { xlarge, atEndX, clamped, narrow, widened, restored };
})()`;

function parseBox(value) {
  const parts = String(value).trim().split(/\s+/).map((part) => parseFloat(part));
  if (parts.length === 1) return { t: parts[0], r: parts[0], b: parts[0], l: parts[0] };
  if (parts.length === 2) return { t: parts[0], r: parts[1], b: parts[0], l: parts[1] };
  if (parts.length === 3) return { t: parts[0], r: parts[1], b: parts[2], l: parts[1] };
  return { t: parts[0], r: parts[1], b: parts[2], l: parts[3] };
}

function near(actual, expected, tolerance, label) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} not within ${tolerance} of ${expected}`);
}

function assertStyles(metrics, surface) {
  const { size } = metrics;
  const T = surface === 'panel' ? PANEL_TOKENS[size] : HUB_TOKENS[size];
  const pxv = (name) => parseFloat(T[name]);
  const docs = metrics.styles.docs;
  const messages = metrics.styles.messages;
  const label = `${surface} ${metrics.viewport.innerWidth} ${size}`;
  assert.ok(docs && messages, `${label}: style groups present`);

  // Document reading content.
  near(docs.root.fs, pxv('--ar-doc-fs'), 0.06, `${label} docs font-size`);
  near(docs.root.lhRatio, parseFloat(T['--ar-doc-lh']), 0.02, `${label} docs line-height ratio`);
  near(docs.h2.fs, pxv('--ar-doc-h2'), 0.06, `${label} docs h2`);
  near(docs.h3.fs, pxv('--ar-doc-h3'), 0.06, `${label} docs h3`);
  if (surface === 'panel') {
    near(docs.h4.fs, pxv('--ar-doc-h45'), 0.06, `${label} docs h4`);
    near(docs.h5.fs, pxv('--ar-doc-h45'), 0.06, `${label} docs h5`);
  } else {
    near(docs.h4.fs, pxv('--ar-doc-h4'), 0.06, `${label} docs h4`);
    near(docs.h5.fs, pxv('--ar-doc-h5'), 0.06, `${label} docs h5`);
  }
  near(docs.p.mb, pxv('--ar-doc-p-mb'), 0.06, `${label} docs p margin-bottom`);
  near(docs.list.mt, pxv('--ar-doc-list-mt'), 0.06, `${label} docs list margin-top`);
  near(docs.list.mb, pxv('--ar-doc-list-mb'), 0.06, `${label} docs list margin-bottom`);
  near(docs.list.pl, pxv('--ar-doc-list-pl'), 0.06, `${label} docs list padding-left`);
  near(docs.li.mt, pxv('--ar-doc-li-my'), 0.06, `${label} docs li margin`);
  near(docs.hr.mt, pxv('--ar-doc-hr-my'), 0.06, `${label} docs hr margin`);
  const docPre = parseBox(T['--ar-doc-pre-pad']);
  near(docs.pre.pt, docPre.t, 0.06, `${label} docs pre padding-top`);
  near(docs.pre.pl, docPre.l, 0.06, `${label} docs pre padding-left`);
  near(docs.code.fs, pxv('--ar-code-fs'), 0.06, `${label} docs code font-size`);
  near(docs.code.lhRatio, parseFloat(T['--ar-code-lh']), 0.02, `${label} docs code line-height ratio`);
  near(docs.table.fs, pxv('--ar-table-fs'), 0.06, `${label} docs table font-size`);
  near(docs.table.lhRatio, parseFloat(T['--ar-table-lh']), 0.02, `${label} docs table line-height ratio`);
  near(docs.td.pt, pxv('--ar-table-pad-y'), 0.06, `${label} docs td padding-y`);
  near(docs.td.pl, pxv('--ar-table-pad-x'), 0.06, `${label} docs td padding-x`);

  // Message reading content.
  near(messages.root.fs, pxv('--ar-msg-fs'), 0.06, `${label} msg font-size`);
  near(messages.root.lhRatio, parseFloat(T['--ar-msg-lh']), 0.02, `${label} msg line-height ratio`);
  near(messages.h1.fs, pxv('--ar-msg-h1'), 0.06, `${label} msg h1`);
  near(messages.h2.fs, pxv('--ar-msg-h2'), 0.06, `${label} msg h2`);
  near(messages.h4.fs, pxv('--ar-msg-h35'), 0.06, `${label} msg h3-5`);
  near(messages.p.mb, pxv('--ar-msg-p-mb'), 0.06, `${label} msg p margin-bottom`);
  near(messages.list.mt, pxv('--ar-msg-list-mt'), 0.06, `${label} msg list margin-top`);
  near(messages.list.mb, pxv('--ar-msg-list-mb'), 0.06, `${label} msg list margin-bottom`);
  near(messages.list.pl, pxv('--ar-msg-list-pl'), 0.06, `${label} msg list padding-left`);
  near(messages.li.mt, pxv('--ar-msg-li-my'), 0.06, `${label} msg li margin`);
  const quoteM = parseBox(T['--ar-msg-quote-my']);
  const quoteP = parseBox(T['--ar-msg-quote-pad']);
  near(messages.quote.mt, quoteM.t, 0.06, `${label} msg quote margin-top`);
  near(messages.quote.ml, quoteM.l, 0.06, `${label} msg quote margin-left`);
  near(messages.quote.pt, quoteP.t, 0.06, `${label} msg quote padding-top`);
  near(messages.quote.pl, quoteP.l, 0.06, `${label} msg quote padding-left`);
  near(messages.table.fs, pxv('--ar-table-fs'), 0.06, `${label} msg table font-size`);
  near(messages.table.lhRatio, parseFloat(T['--ar-table-lh']), 0.02, `${label} msg table line-height ratio`);
  near(messages.td.pl, pxv('--ar-table-pad-x'), 0.06, `${label} msg td padding-x`);
  const msgPre = parseBox(T['--ar-msg-pre-pad']);
  near(messages.pre.pt, msgPre.t, 0.06, `${label} msg pre padding-top`);
  near(messages.pre.pl, msgPre.l, 0.06, `${label} msg pre padding-left`);
  near(messages.code.fs, pxv('--ar-code-fs'), 0.06, `${label} msg code font-size`);

  if (surface === 'hub') {
    near(metrics.styles.msgTop.b.fs, pxv('--ar-msg-top-b'), 0.06, `${label} msg-top b`);
    near(metrics.styles.msgTop.time.fs, pxv('--ar-msg-top-time'), 0.06, `${label} msg-top time`);
  } else {
    assert.equal(metrics.styles.msgTop, null, `${label}: panel has no msg-top token scaling`);
  }
}

function assertTableTiers(metrics, surface) {
  const { size, viewport } = metrics;
  const label = `${surface} ${viewport.innerWidth} ${size}`;
  for (const group of metrics.groups) {
    assert.equal(group.tables.length, 4, `${label} ${group.group}: four tables`);
    const case5 = group.tables.find((table) => table.cols === 5);
    const ledger = group.tables.find((table) => table.cols === 6);
    const normal2 = group.tables.find((table) => table.cols === 2);
    const normal3 = group.tables.find((table) => table.cols === 3);
    assert.ok(case5 && ledger && normal2 && normal3, `${label} ${group.group}: table set`);
    assert.deepEqual(case5.tiers, EXPECTED_TIERS.case5, `${label} ${group.group}: case5 tiers`);
    assert.deepEqual(ledger.tiers, EXPECTED_TIERS.ledger6, `${label} ${group.group}: ledger6 tiers`);
    assert.deepEqual(normal2.tiers, [null, null], `${label} ${group.group}: 2-col has no tiers`);
    assert.deepEqual(normal3.tiers, [null, null, null], `${label} ${group.group}: 3-col has no tiers`);

    const fs = case5.thCells[0].fs;
    const wideMode = group.containerWidth >= 820;
    for (const table of [case5, ledger]) {
      for (const cell of [...table.thCells, ...table.tdCells]) {
        const tier = cell.tier;
        const expectedFs = size === 'standard'
          ? (surface === 'panel' ? 10.5 : 12)
          : size === 'large' ? 13 : 14.5;
        near(cell.fs, expectedFs, 0.06, `${label} ${group.group} ${table.cols}col cell font-size`);
        if (tier === 's') {
          assert.equal(cell.whiteSpace, 'nowrap', `${label} ${group.group} S cell nowrap`);
          assert.ok(cell.width >= 3 * cell.fs - 0.6, `${label} ${group.group} S width ${cell.width} < 3em`);
          assert.ok(cell.minWidth >= 3 * cell.fs - 0.6, `${label} ${group.group} S computed min-width ${cell.minWidth}`);
          // Natural nowrap width; row height follows the tallest cell so only width is checked here.
          assert.ok(cell.width <= 12 * cell.fs + cell.padL + cell.padR + 1, `${label} ${group.group} S cell wider than 12em ${cell.width}`);
        } else if (tier === 'm') {
          assert.equal(cell.whiteSpace, 'normal', `${label} ${group.group} M normal wrap`);
          const minEm = 8;
          const maxEm = wideMode ? 16 : 12;
          assert.ok(cell.width >= minEm * fs - 0.8, `${label} ${group.group} M width ${cell.width} < ${minEm}em`);
          assert.ok(cell.width <= maxEm * fs + 1.5, `${label} ${group.group} M width ${cell.width} > ${maxEm}em`);
        } else if (tier === 'l') {
          assert.equal(cell.whiteSpace, 'normal', `${label} ${group.group} L normal wrap`);
          const em = wideMode ? 18 : 11.5;
          near(cell.width, em * fs, 0.8, `${label} ${group.group} L width (${wideMode ? 'wide' : 'compact'})`);
        } else if (tier === 'xl') {
          assert.equal(cell.whiteSpace, 'normal', `${label} ${group.group} XL normal wrap`);
          const em = wideMode ? 28 : 19;
          near(cell.width, em * fs, 0.8, `${label} ${group.group} XL width (${wideMode ? 'wide' : 'compact'})`);
        }
      }
    }
    // Normal 2/3-col tables: 7em floor (xlarge narrow Hub 3-col 6.5em fallback), fit everywhere.
    for (const normal of [normal2, normal3]) {
      const narrowXlargeFallback = normal.cols === 3 && size === 'xlarge' && group.containerWidth <= 306;
      const minEm = narrowXlargeFallback ? 6.5 : 7;
      for (const cell of [...normal.thCells, ...normal.tdCells]) {
        assert.equal(cell.whiteSpace, 'normal', `${label} ${group.group} normal${normal.cols} wraps`);
        assert.ok(cell.width >= minEm * cell.fs - 0.6, `${label} ${group.group} normal${normal.cols} width ${cell.width} < ${minEm}em`);
        assert.ok(cell.minWidth >= minEm * cell.fs - 0.6, `${label} ${group.group} normal${normal.cols} min-width ${cell.minWidth} < ${minEm}em`);
      }
    }
  }
}

function assertDocumentAndSecurity(metrics, surface, width) {
  const label = `${surface} ${width} ${metrics.size}`;
  assert.equal(metrics.attr, metrics.size, `${label}: scope attribute applied`);
  assert.equal(metrics.viewport.innerWidth, width, `${label}: innerWidth`);
  assert.equal(metrics.viewport.documentOverflowX, false, `${label}: page horizontal overflow (${metrics.viewport.documentScrollWidth})`);
  assert.ok(metrics.viewport.documentScrollWidth <= width + 1, `${label}: document scrollWidth ${metrics.viewport.documentScrollWidth}`);
  const sec = metrics.security;
  assert.equal(sec.imgCount, 0, `${label}: no <img>`);
  assert.equal(sec.scriptCount, 0, `${label}: no <script> nodes created in scope`);
  assert.equal(sec.badAnchors, 0, `${label}: unsafe anchors`);
  assert.ok(sec.safeAnchors >= 1, `${label}: safe link kept`);
  assert.ok(sec.imageFallback >= 1, `${label}: image fallback text`);
  assert.equal(sec.literalScript, true, `${label}: raw script literal text`);
  assert.equal(sec.literalImg, true, `${label}: raw img literal text`);
  assert.equal(sec.literalJavascript, true, `${label}: javascript link literal text`);
  assert.equal(sec.xssVar, null, `${label}: XSS variable never set`);
}

function assertDAndScroll(metrics, surface) {
  const { size, viewport } = metrics;
  const width = viewport.innerWidth;
  const label = `${surface} ${width} ${size}`;
  for (const group of metrics.groups) {
    const tag = `${label} ${group.group}`;
    const case5 = group.tables.find((table) => table.cols === 5);
    const ledger = group.tables.find((table) => table.cols === 6);
    const normal2 = group.tables.find((table) => table.cols === 2);
    const normal3 = group.tables.find((table) => table.cols === 3);

    // Normal 2-3 col tables never scroll at any tier/viewport.
    for (const normal of [normal2, normal3]) {
      assert.equal(normal.wrap.maxScroll, 0, `${tag}: normal${normal.cols} maxScroll ${normal.wrap.maxScroll}`);
      assert.ok(normal.wrap.scrollWidth <= normal.wrap.clientWidth + 1, `${tag}: normal${normal.cols} overflows`);
      assert.equal(normal.start.scrollable, 'false', `${tag}: normal${normal.cols} data-scrollable false`);
      assert.equal(normal.hint.display, 'none', `${tag}: normal${normal.cols} hint hidden`);
      assert.equal(normal.hint.height, 0, `${tag}: normal${normal.cols} hidden hint occupies no space`);
      assert.equal(normal.start.stickyFirst, null, `${tag}: normal${normal.cols} no sticky`);
      assert.equal(normal.startCell.position === 'sticky', false, `${tag}: normal${normal.cols} not sticky position`);
      assert.equal(normal.maskStart, 'none', `${tag}: normal${normal.cols} no fade mask`);
    }

    // Hard target: Hub 1280 Docs large case table fits with maxScroll=0.
    if (surface === 'hub' && width === 1280 && size === 'large' && group.group === 'docs') {
      assert.equal(case5.wrap.maxScroll, 0, `${tag}: hard target Hub 1280 Docs large maxScroll=0 (${case5.wrap.maxScroll})`);
      assert.ok(case5.tableWidth >= 560 && case5.tableWidth <= 632, `${tag}: Hub 1280 Docs large case table width ${case5.tableWidth}`);
    }
    if (surface === 'hub' && width === 1280 && size === 'large' && group.group === 'messages') {
      assert.equal(case5.wrap.maxScroll, 0, `${tag}: Hub 1280 Messages large should fit (${case5.wrap.maxScroll})`);
    }
    if (surface === 'panel' && width === 1280) {
      assert.equal(case5.wrap.maxScroll, 0, `${tag}: panel 1280 case table fits (${case5.wrap.maxScroll})`);
    }
    if (surface === 'panel' && width === 480) {
      assert.ok(case5.wrap.maxScroll > 0.5, `${tag}: panel 480 case5 scrolls (${case5.wrap.maxScroll})`);
      if (size !== 'standard') assert.ok(case5.wrap.maxScroll >= 120, `${tag}: panel 480 ${size} case5 has obvious scroll (${case5.wrap.maxScroll})`);
    }
    if (surface === 'hub' && width === 390) {
      assert.ok(case5.wrap.maxScroll >= 120, `${tag}: Hub 390 case5 has obvious scroll (${case5.wrap.maxScroll})`);
    }
    if (surface === 'hub' && width === 1280 && group.group === 'docs' && size === 'large') {
      assert.equal(case5.start.stickyFirst, null, `${tag}: no sticky when fitting`);
    }

    for (const table of group.tables) {
      const ttag = `${tag} ${table.cols}col`;
      const scrollable = table.wrap.maxScroll > 0.5;
      const hint = table.hint;
      assert.ok(hint, `${ttag}: hint node exists`);
      assert.equal(hint.text, '← 左右滑动 →', `${ttag}: hint text`);
      assert.equal(hint.ariaHidden, 'true', `${ttag}: hint aria-hidden`);
      if (!scrollable) {
        assert.equal(table.start.scrollable, 'false', `${ttag}: data-scrollable false`);
        assert.equal(table.start.atStart, 'true', `${ttag}: at-start true when no scroll`);
        assert.equal(table.start.atEnd, 'true', `${ttag}: at-end true when no scroll`);
        assert.equal(table.start.stickyFirst, null, `${ttag}: no data-sticky-first when fitting`);
        assert.equal(hint.display, 'none', `${ttag}: hint display none when fitting`);
        assert.equal(hint.height, 0, `${ttag}: hidden hint has zero height`);
        assert.equal(table.maskStart, 'none', `${ttag}: no mask when fitting`);
        assert.equal(table.wrap.scrollbarHeight, 0, `${ttag}: no scrollbar when fitting`);
        assert.equal(table.startCell.position === 'sticky', false, `${ttag}: first cell not sticky when fitting`);
        assert.equal(table.startCell.boxShadow, 'none', `${ttag}: no sticky shadow when fitting`);
        continue;
      }
      assert.equal(table.start.scrollable, 'true', `${ttag}: data-scrollable true`);
      assert.equal(hint.pointerEvents, 'none', `${ttag}: hint pointer-events none when visible`);
      assert.equal(table.start.atStart, 'true', `${ttag}: at-start at scrollLeft 0`);
      assert.equal(table.start.atEnd, 'false', `${ttag}: not at-end at scrollLeft 0`);
      assert.equal(hint.display, 'flex', `${ttag}: hint visible flex`);
      near(hint.height, 22, 1, `${ttag}: hint height 22`);
      near(hint.fontSize, 11.5, 0.06, `${ttag}: hint font-size 11.5`);
      assert.ok(hint.width > 0, `${ttag}: hint width > 0`);
      near(table.wrap.scrollbarHeight, 8, 0.6, `${ttag}: scrollbar height 8px visible`);
      assert.ok(String(table.maskStart).includes('linear-gradient'), `${ttag}: right-edge fade present at start (${table.maskStart})`);
      const expectSticky = table.cols >= 4 && table.tiers[0] === 's';
      if (expectSticky) {
        assert.equal(table.start.stickyFirst, 'true', `${ttag}: data-sticky-first true`);
        assert.equal(table.startCell.position, 'sticky', `${ttag}: first th sticky`);
        assert.notEqual(table.startCell.bg, 'rgba(0, 0, 0, 0)', `${ttag}: sticky first cell opaque background`);
        assert.equal(table.startCell.boxShadow, 'none', `${ttag}: no shadow at start`);
      } else {
        assert.equal(table.start.stickyFirst, null, `${ttag}: no sticky unless >=4 cols with S first column`);
      }
      assert.ok(table.mid && table.end, `${ttag}: scrolled states collected`);
      assert.equal(table.mid.state.atStart, 'false', `${ttag}: at-start false after scrolling`);
      assert.equal(table.mid.state.atEnd, 'false', `${ttag}: not at-end mid-scroll`);
      assert.ok(String(table.mid.mask).includes('linear-gradient'), `${ttag}: fade while mid-scroll`);
      if (expectSticky) {
        assert.ok(table.mid.cell.boxShadow && table.mid.cell.boxShadow !== 'none', `${ttag}: sticky shadow appears after scrolling`);
        assert.ok(table.mid.cell.boxShadow.includes('0.22') || table.mid.cell.boxShadow.includes('0, 0, 0'), `${ttag}: sticky shadow value ${table.mid.cell.boxShadow}`);
        near(table.mid.cell.width, table.startCell.width, 0.6, `${ttag}: sticky first column keeps width`);
      }
      assert.equal(table.end.state.atEnd, 'true', `${ttag}: at-end true at max scroll`);
      assert.equal(table.end.state.atStart, 'false', `${ttag}: at-start false at end`);
      assert.equal(table.end.mask, 'none', `${ttag}: fade removed at end (${table.end.mask})`);
      assert.ok(table.end.cell.boxShadow && table.end.cell.boxShadow !== 'none', `${ttag}: sticky shadow remains at end`);
    }
  }
}

// Sticky first column keeps its viewport x position while scrollLeft moves 0→max.
function assertDStickyLeft(metrics, surface) {
  const { size, viewport } = metrics;
  const label = `${surface} ${viewport.innerWidth} ${size}`;
  for (const group of metrics.groups) {
    for (const table of group.tables) {
      if (table.wrap.maxScroll <= 0.5) continue;
      if (!(table.cols >= 4 && table.tiers[0] === 's')) continue;
      const tag = `${label} ${group.group} ${table.cols}col`;
      assert.ok(Number.isFinite(table.startCell.left), `${tag}: start cell left collected`);
      near(table.mid.cell.left, table.startCell.left, 1, `${tag}: sticky cell left stable mid-scroll`);
      near(table.end.cell.left, table.startCell.left, 1, `${tag}: sticky cell left stable at end`);
    }
  }
}

function assertLargeDensity(metrics, surface) {
  if (metrics.size !== 'large') return;
  const width = metrics.viewport.innerWidth;
  const label = `large ${surface} ${width}`;
  const docs = metrics.groups.find((group) => group.group === 'docs');
  const messages = metrics.groups.find((group) => group.group === 'messages');
  // §6.2.1 default large computed values.
  near(metrics.styles.docs.root.fs, 14.5, 0.06, `${label} docs 14.5px`);
  near(metrics.styles.docs.root.fs * metrics.styles.docs.root.lhRatio, 24.65, 0.3, `${label} docs line-height 24.65`);
  near(metrics.styles.messages.root.fs, 14, 0.06, `${label} msg 14px`);
  near(metrics.styles.messages.root.fs * metrics.styles.messages.root.lhRatio, 23.8, 0.3, `${label} msg line-height 23.8`);
  near(metrics.styles.docs.table.fs, 13, 0.06, `${label} table 13px`);
  near(metrics.styles.docs.table.fs * metrics.styles.docs.table.lhRatio, 20.15, 0.3, `${label} table line-height 20.15`);

  // §6.2.3 per-line density thresholds (viewport-specific, no 30-40 rule on narrow).
  if (surface === 'panel' && width === 480) {
    assert.ok(docs.charsPerLine >= 27, `${label} docs chars/line ${docs.charsPerLine} < 27`);
    assert.ok(messages.charsPerLine >= 26, `${label} messages chars/line ${messages.charsPerLine} < 26`);
  }
  if (surface === 'hub' && width === 390) {
    assert.ok(docs.charsPerLine >= 20, `${label} docs chars/line ${docs.charsPerLine} < 20`);
    assert.ok(messages.charsPerLine >= 19, `${label} messages chars/line ${messages.charsPerLine} < 19`);
  }
  if (surface === 'hub' && width === 1280) {
    assert.ok(docs.charsPerLine <= 45, `${label} docs chars/line ${docs.charsPerLine} > 45`);
  }
  // xlarge narrow Hub density floor (>=18 chars/line).
  // Case table geometry at large: XL >=17 chars/line & <=32 lines, L >=9.5 chars/line, S widths bounded.
  for (const group of metrics.groups) {
    const case5 = group.tables.find((table) => table.cols === 5);
    const tag = `${label} ${group.group} case5`;
    const xl = case5.tdCells[2];
    const l = case5.tdCells[3];
    assert.ok(xl.charsPerLine >= 17, `${tag}: XL chars/line ${xl.charsPerLine} < 17`);
    assert.ok(xl.lines >= 18 && xl.lines <= 32, `${tag}: XL lines ${xl.lines} outside 18-32`);
    assert.ok(l.charsPerLine >= 9.5, `${tag}: L chars/line ${l.charsPerLine} < 9.5`);
    // S widths expected (编号 <=50, chair <=90, 判断 <=75) at large, both surfaces.
    assert.ok(case5.thCells[0].width <= 50, `${tag}: 编号 width ${case5.thCells[0].width} > 50`);
    assert.ok(case5.thCells[1].width <= 90, `${tag}: chair width ${case5.thCells[1].width} > 90`);
    assert.ok(case5.thCells[4].width <= 75, `${tag}: 判断 width ${case5.thCells[4].width} > 75`);
  }
  if (surface === 'hub' && width === 390) {
    const docsX = metrics;
    assert.ok(docsX.groups[0].charsPerLine >= 20, 'hub 390 docs >=20');
  }
}

function assertDensityAllTiers(metrics, surface) {
  const width = metrics.viewport.innerWidth;
  const label = `${surface} ${width} ${metrics.size}`;
  const docs = metrics.groups.find((group) => group.group === 'docs');
  const messages = metrics.groups.find((group) => group.group === 'messages');
  // Viewport floors across all tiers (standard/large/xlarge).
  if (surface === 'panel' && width === 480) {
    assert.ok(docs.charsPerLine >= 26, `${label} docs chars/line ${docs.charsPerLine} < 26`);
    assert.ok(messages.charsPerLine >= 25, `${label} messages chars/line ${messages.charsPerLine} < 25`);
  }
  if (surface === 'hub' && width === 390) {
    assert.ok(docs.charsPerLine >= 19.5, `${label} docs chars/line ${docs.charsPerLine} < 19.5`);
    assert.ok(messages.charsPerLine >= 18, `${label} messages chars/line ${messages.charsPerLine} < 18`);
  }
  if (surface === 'hub' && width === 390 && metrics.size === 'xlarge') {
    assert.ok(docs.charsPerLine >= 18, `${label} xlarge docs chars/line ${docs.charsPerLine} < 18`);
    assert.ok(messages.charsPerLine >= 18, `${label} xlarge messages chars/line ${messages.charsPerLine} < 18`);
  }
  // Wide-table readability for every tier through measured column widths.
  for (const group of metrics.groups) {
    const case5 = group.tables.find((table) => table.cols === 5);
    const xl = case5.tdCells[2];
    assert.ok(xl.charsPerLine >= 15.5, `${label} ${group.group} XL chars/line ${xl.charsPerLine}`);
    assert.ok(case5.tdCells[3].charsPerLine >= 9, `${label} ${group.group} L chars/line ${case5.tdCells[3].charsPerLine}`);
  }
}

async function browserCheck() {
  const chromePath = findChrome();
  const viewports = [
    { surface: 'panel', width: 480, height: 900, wd: 425, wm: 395 },
    { surface: 'panel', width: 1280, height: 900, wd: 1240, wm: 1195 },
    { surface: 'hub', width: 390, height: 844, wd: 319, wm: 288 },
    { surface: 'hub', width: 1280, height: 800, wd: 610, wm: 855 },
  ];
  const sizes = ['standard', 'large', 'xlarge'];
  if (!chromePath) {
    // CSS-derived fallback (no local Chrome): checks tier widths and D rule declarations.
    for (const vp of viewports) {
      const css = vp.surface === 'panel' ? panelBuiltCss : hubCss;
      assert.ok(css.includes('@container ar-table'), `${vp.surface}: container query missing`);
      assert.ok(css.includes('data-sticky-first'), `${vp.surface}: sticky rules missing`);
    }
    return { browser: false, results: {} };
  }
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-table-ux-0310-'));
  let chrome = null;
  const results = {};
  try {
    chrome = await launchChrome(chromePath, path.join(tmpDir, 'profile'));
    const { cdp } = chrome;
    let pageIndex = 0;
    for (const vp of viewports) {
      const pagePath = path.join(tmpDir, `fixture-${pageIndex++}.html`);
      await writeFile(pagePath, fixtureHtml(vp.surface, vp.wd, vp.wm), 'utf8');
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width, height: vp.height, screenWidth: vp.width, screenHeight: vp.height, deviceScaleFactor: 1, mobile: false,
      });
      await cdp.send('Page.navigate', { url: `file:///${pagePath.replace(/\\/g, '/')}` });
      await waitFor(async () => {
        const state = await evaluateCdp(cdp, `(() => ({ ready: document.readyState, fixture: window.__fixtureReady === true, tables: document.querySelectorAll('.md-table').length }))()`);
        return state && state.ready === 'complete' && state.fixture === true && state.tables === 8 ? state : null;
      }, 20_000, `fixture ${vp.surface} ${vp.width}`);
      const chromeValues = {};
      for (const size of sizes) {
        const metrics = await evaluateCdp(cdp, COLLECT_EXPRESSION(vp.surface, size));
        const key = `${vp.surface}-${vp.width}-${size}`;
        results[key] = metrics;
        assertStyles(metrics, vp.surface);
        assertDocumentAndSecurity(metrics, vp.surface, vp.width);
        assertTableTiers(metrics, vp.surface);
        assertDAndScroll(metrics, vp.surface);
        assertDStickyLeft(metrics, vp.surface);
        assertLargeDensity(metrics, vp.surface);
        assertDensityAllTiers(metrics, vp.surface);
        chromeValues[size] = metrics.chrome;
      }
      // Three tiers only move reading content: chrome computed sizes identical.
      for (const key of Object.keys(chromeValues.large)) {
        near(chromeValues.standard[key], chromeValues.large[key], 0.01, `${vp.surface} ${vp.width} chrome ${key} standard vs large`);
        near(chromeValues.xlarge[key], chromeValues.large[key], 0.01, `${vp.surface} ${vp.width} chrome ${key} xlarge vs large`);
      }
      // Fixed chrome values (not token-scaled).
      assert.equal(chromeValues.large.btn, 15, `${vp.surface} ${vp.width}: Aa 15px`);
      assert.equal(chromeValues.large.title, 13, `${vp.surface} ${vp.width}: popover title 13px`);
      assert.equal(chromeValues.large.option, 13, `${vp.surface} ${vp.width}: popover option 13px`);
      assert.equal(chromeValues.large.note, 11.5, `${vp.surface} ${vp.width}: popover note 11.5px`);
      if (vp.surface === 'hub') {
        assert.equal(chromeValues.large.tab, 13, 'Hub tab fixed 13px');
        assert.equal(chromeValues.large.system, 12, 'Hub system line fixed 12px');
      } else {
        near(chromeValues.large.system, 9.625, 0.2, 'panel system line fixed 0.6875rem at 14px root');
      }

      // Switch-tier refresh, clamp and ResizeObserver behavior on panel 480.
      if (vp.surface === 'panel' && vp.width === 480) {
        const dynamic = await evaluateCdp(cdp, DYNAMIC_EXPRESSION);
        assert.ok(dynamic.xlarge.maxScroll > dynamic.clamped.maxScroll, 'xlarge scroll range larger than standard');
        assert.ok(dynamic.atEndX.scrollLeft > dynamic.clamped.maxScroll, 'xlarge scrolled near end');
        assert.ok(dynamic.clamped.scrollLeft <= dynamic.clamped.maxScroll + 1, `switch to standard clamps scrollLeft ${dynamic.clamped.scrollLeft} <= ${dynamic.clamped.maxScroll}`);
        assert.equal(dynamic.clamped.scrollable, 'true', 'standard still scrollable at 480');
        assert.equal(dynamic.clamped.atEnd, 'true', 'clamped scroll is at end');
        assert.ok((dynamic.clamped.shadow || '').includes('0'), 'shadow shown after clamp');
        assert.ok(dynamic.xlarge.scrollable === 'true' && dynamic.xlarge.atStart === 'true', 'xlarge attrs at start');
        assert.equal(dynamic.narrow.scrollable, 'true', 'large panel 480 scrollable before resize');
        assert.equal(dynamic.widened.scrollable, 'false', 'ResizeObserver clears scrollable after widening');
        assert.equal(dynamic.widened.maxScroll, 0, 'widened maxScroll 0');
        assert.equal(dynamic.widened.stickyFirst, null, 'widened sticky removed');
        assert.equal(dynamic.widened.atEnd, 'true', 'widened atEnd true');
        assert.equal(dynamic.restored.scrollable, 'true', 'restored narrow scrollable again');
        assert.equal(dynamic.restored.stickyFirst, 'true', 'restored sticky first true');
      }
    }
    assert.deepEqual(chrome.exceptions, [], `page exceptions: ${JSON.stringify(chrome.exceptions)}`);
    return { browser: true, results };
  } finally {
    await stopChrome(chrome);
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

try {
  const browserResult = await browserCheck();
  passed += 1;
  console.log(`ok ${passed} - headless layout, density, D states and tier switches at 4 viewports x 3 reading sizes${browserResult.browser ? '' : ' (CSS fallback: Chrome not found)'}`);
} catch (error) {
  failed += 1;
  console.error(`not ok ${passed + failed} - headless layout, density, D states and tier switches at 4 viewports x 3 reading sizes`);
  console.error(error);
}

if (failed) {
  console.error(`\n${passed} passed, ${failed} failed.`);
  process.exitCode = 1;
} else {
  console.log(`\n${passed} passed, 0 failed.`);
}

