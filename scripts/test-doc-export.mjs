import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { docExportFilename, createMarkdownBlob, downloadMarkdownDoc } from '../panel/doc-export.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok ${++passed} - ${name}`); }
  catch (error) { failed++; console.error(`not ok - ${name}`, error); }
}
const safe = (name) => {
  assert.doesNotMatch(name, /[\\/:*?"<>|\x00-\x1f\x7f]/);
  assert.ok(!name.includes('..'));
  assert.doesNotMatch(name, /^[ .]|[ .]$/);
  assert.match(name, /\.md$/i);
};

await test('AC-03 ordinary, empty and existing suffix filename matrix', () => {
  for (const [title, expected] of [
    ['Plan', 'Plan.md'], ['  中文😀  ', '中文😀.md'], ['', '未命名.md'], [' \t\n ', '未命名.md'],
    ['notes.md', 'notes.md'], ['notes.MD', 'notes.MD'], ['a____b', 'a_b.md'],
    ['a   b\u00a0 c', 'a b c.md'], ['  a...  ', 'a.md'], ['...a..b...', 'a.b.md'], ['..', '未命名.md'],
  ]) { assert.equal(docExportFilename(title), expected); safe(docExportFilename(title)); }
});
await test('AC-03 each of nine illegal characters and C0/DEL are replaced', () => {
  for (const char of ['\\', '/', ':', '*', '?', '"', '<', '>', '|', ...Array.from({ length: 32 }, (_, i) => String.fromCodePoint(i)), '\x7f']) {
    assert.equal(docExportFilename(`a${char}b`), 'a_b.md');
  }
});
await test('AC-03 Windows reserved names use first dotted basename, case insensitive', () => {
  for (const name of ['CON', 'PRN', 'AUX', 'NUL', ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`)]) {
    assert.equal(docExportFilename(name), `_${name}.md`);
    assert.equal(docExportFilename(`${name.toLowerCase()}.MD`), `_${name.toLowerCase()}.MD`);
    assert.equal(docExportFilename(`${name}.notes`), `_${name}.notes.md`);
  }
  assert.equal(docExportFilename('COM10'), 'COM10.md');
});
await test('AC-03 80 Unicode code points, emoji pairs, post-truncation cleanup', () => {
  for (const unit of ['中', '😀']) {
    assert.equal(docExportFilename(unit.repeat(90)), `${unit.repeat(80)}.md`);
  }
  assert.equal(docExportFilename(`${'a'.repeat(79)}.more`), `${'a'.repeat(79)}.md`);
  assert.equal(docExportFilename(`${'a'.repeat(79)} more`), `${'a'.repeat(79)}.md`);
});
await test('AC-03 deterministic safety invariant on 1000 mixed titles', () => {
  for (let i = 0; i < 1000; i++) {
    const title = Array.from({ length: i % 100 }, (_, j) => String.fromCodePoint([0,31,127,46,32,95,47,58,0x4e2d,0x1f680][(i+j)%10])).join('');
    const name = docExportFilename(title);
    safe(name);
    assert.equal(name, docExportFilename(title));
  }
});
await test('AC-02 raw UTF-8 bytes and SHA256 preserve BOM, CJK, emoji, Markdown, CRLF/LF, whitespace and empty body', async () => {
  for (const content of ['', '\ufeff', '中文😀', '# 标题\n\n**bold** _em_ [link](https://example.invalid)\n', '```ts\r\nconst x = 1;  \r\n```\r\n\r\n', '\ufeff中文😀\r\n\n尾部  \n']) {
    const blob = createMarkdownBlob(content);
    const actual = Buffer.from(await blob.arrayBuffer());
    const expected = Buffer.from(content, 'utf8');
    assert.deepEqual(actual, expected);
    assert.equal(createHash('sha256').update(actual).digest('hex'), createHash('sha256').update(expected).digest('hex'));
    assert.equal(blob.type, 'text/markdown;charset=utf-8');
    assert.equal(blob.size, expected.length);
  }
  for (const value of [undefined, null, 1, {}]) assert.throws(() => createMarkdownBlob(value), TypeError);
});

function downloadFixture(failure) {
  const calls = [];
  const anchor = { href: '', download: '', click() { calls.push('click'); if (failure === 'click') throw Error('click'); }, remove() { calls.push('remove'); if (failure === 'remove') throw Error('remove'); } };
  const env = {
    createBlob(content) { calls.push('blob'); if (failure === 'blob') throw Error('blob'); return createMarkdownBlob(content); },
    createObjectURL(blob) { calls.push('url'); assert.equal(blob.size, 0); if (failure === 'url') throw Error('url'); return 'blob:local-test'; },
    createAnchor() { calls.push('anchor'); if (failure === 'anchor') throw Error('anchor'); return anchor; },
    revokeObjectURL(url) { calls.push('revoke'); assert.equal(url, 'blob:local-test'); },
  };
  return { calls, anchor, env };
}
await test('AC-02/04 empty body still downloads once with filename, detached anchor cleanup and URL revocation', () => {
  const f = downloadFixture();
  downloadMarkdownDoc('CON.md', '', f.env);
  assert.equal(f.anchor.download, '_CON.md');
  assert.equal(f.anchor.href, 'blob:local-test');
  assert.deepEqual(f.calls, ['blob', 'url', 'anchor', 'click', 'remove', 'revoke']);
});
await test('AC-05 Blob, URL, anchor, click and cleanup exceptions propagate without leaking an allocated URL', () => {
  for (const failure of ['blob', 'url', 'anchor', 'click', 'remove']) {
    const f = downloadFixture(failure);
    assert.throws(() => downloadMarkdownDoc('name', '', f.env), new RegExp(failure));
    assert.equal(f.calls.filter((x) => x === 'revoke').length, ['blob', 'url'].includes(failure) ? 0 : 1);
    if (failure === 'blob' || failure === 'url' || failure === 'anchor') assert.ok(!f.calls.includes('click'));
  }
});

await test('AC-01/06 local-only DOM order, native button, exact accessible label and live regions', () => {
  const html = read('panel/index.html');
  const overlay = html.slice(html.indexOf('id="doc-overlay"'), html.indexOf('id="doc-editor"'));
  assert.equal((html.match(/id="doc-export"/g) ?? []).length, 1);
  assert.match(overlay, /id="doc-archive-toggle"[\s\S]*id="doc-export"[\s\S]*id="doc-edit"[\s\S]*id="doc-export-feedback"[\s\S]*id="doc-actions-error"/);
  assert.match(overlay, /<button id="doc-export" class="secondary hidden" type="button" aria-label="导出 \.md 文件（当前文档）">导出 \.md<\/button>/);
  assert.match(overlay, /id="doc-export-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(overlay, /id="doc-export-error"[^>]*role="alert"/);
  assert.doesNotMatch(read('hub/main.ts'), /id="doc-export"/);
});
await test('AC-06 fixed 18px feedback slot, wrapping and existing 44px focus/target rules', () => {
  const css = read('panel/styles.css');
  const slot = css.match(/\.doc-export-feedback\s*\{[^}]*\}/s)?.[0] ?? '';
  for (const declaration of ['flex: 1 1 100%', 'min-width: 0', 'height: 18px', 'min-height: 18px', 'line-height: 18px', 'overflow-wrap: anywhere']) assert.ok(slot.includes(declaration));
  assert.match(css, /#doc-export:focus-visible,[^{]*\{\s*outline: 2px solid var\(--oc-focus, var\(--oc-primary\)\)/s);
  assert.match(css, /\.doc-actions \.secondary,[^{]*\{[^}]*min-height: 44px;[^}]*min-width: 44px;/s);
  assert.match(css, /#doc-export-status\s*\{\s*color: var\(--oc-success-text, var\(--oc-success\)\)/);
  assert.match(css, /#doc-export-error\s*\{\s*color: var\(--oc-error\)/);
});

function makeElement() {
  const classes = new Set();
  return { textContent: '', disabled: false, dataset: {}, scrollTop: 123,
    classList: { add: (x) => classes.add(x), remove: (x) => classes.delete(x), contains: (x) => classes.has(x),
      toggle: (x, on) => { if (on ?? !classes.has(x)) classes.add(x); else classes.delete(x); } },
    replaceChildren() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {},
  };
}
async function lifecycleFixture() {
  const source = read('panel/main.ts');
  const segment = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
  const functions = [segment('function closeDoc(): void {', 'function ticketSelectOptionLabel('), segment('async function openDoc(', 'async function openEditor(')].join('\n');
  const context = { calls: [], pending: [], room: { id: 'room-a' }, errorMessage: String,
    document: { createElement: makeElement, createTextNode: (x) => x },
    selectedRoom() { return context.room; },
    service() { return new Promise((resolve, reject) => context.pending.push({ resolve, reject })); },
    downloadMarkdownDoc(...args) { if (context.downloadError) throw Error('download'); context.calls.push(args); },
  };
  for (const name of ['docOverlayEl','docTitleEl','docMetaEl','docFlagsEl','docTicketSelectEl','docRelationHintEl','docRelationErrorEl','docRelationRetryBtn','docArchiveToggleBtn','docViewContentEl','docActionsErrorEl','docExportBtn','docExportStatusEl','docExportErrorEl']) context[name] = makeElement();
  for (const name of ['closeReadingSizePopover','resetDocRelationState','renderDocActionsError','resetDeleteConfirm','renderDocDetailAux','renderDocBody','loadDocRelationTickets','toastError']) context[name] = () => {};
  for (const name of ['docAuthorLabel','formatBytes','formatWhen']) context[name] = String;
  vm.createContext(context);
  const runnable = await transform(`let currentDoc: any=null;let currentDocContent: any=null;let docToken=0;let docActionSaving=false;let docActionError='';${functions}\nglobalThis.api={openDoc,closeDoc,exportCurrentDoc,get:()=>({currentDoc,currentDocContent})};`, { loader: 'ts', target: 'node20' });
  vm.runInContext(runnable.code, context);
  return context;
}
const doc = (id, format = 'markdown') => ({ id, format, title: id, author: {}, updatedBy: {}, rev: 1, bytes: 0 });
async function load(c, id, content, format = 'markdown') {
  const p = c.api.openDoc(id);
  c.pending.at(-1).resolve({ doc: doc(id, format), content });
  await p;
}
await test('AC-01/04 lifecycle executes actual open/close code: stale requests cannot restore old/closed content', async () => {
  const c = await lifecycleFixture();
  const first = c.api.openDoc('old');
  assert.ok(c.docExportBtn.classList.contains('hidden'));
  const next = c.api.openDoc('new');
  c.pending[0].resolve({ doc: doc('old'), content: 'old body' });
  await first;
  assert.equal(c.api.get().currentDoc, null);
  c.pending[1].resolve({ doc: doc('new'), content: 'new body' });
  await next;
  c.api.exportCurrentDoc();
  assert.deepEqual(c.calls[0], ['new', 'new body']);
  c.api.closeDoc();
  assert.equal(c.api.get().currentDocContent, null);
  const late = c.api.openDoc('late');
  c.api.closeDoc();
  c.pending.at(-1).resolve({ doc: doc('late'), content: 'late body' });
  await late;
  assert.equal(c.api.get().currentDoc, null);
  assert.ok(c.docExportBtn.classList.contains('hidden'));
});
await test('AC-01/05 format gating, invalid content, empty content and response id checks', async () => {
  const c = await lifecycleFixture();
  for (const format of ['text', 'html', null]) { await load(c, 'format', 'body', format); assert.ok(c.docExportBtn.classList.contains('hidden')); }
  for (const content of [undefined, null, 123, {}]) {
    await load(c, 'invalid', content);
    c.api.exportCurrentDoc();
    assert.equal(c.calls.length, 0);
    assert.equal(c.docExportErrorEl.textContent, '导出失败：文档内容不可用');
    assert.ok(c.docExportStatusEl.classList.contains('hidden'));
  }
  await load(c, 'empty', '');
  c.api.exportCurrentDoc();
  assert.deepEqual(c.calls[0], ['empty', '']);
  const wrong = c.api.openDoc('wanted');
  c.pending.at(-1).resolve({ doc: doc('wrong'), content: 'wrong' });
  await wrong;
  assert.equal(c.api.get().currentDocContent, null);
  assert.ok(c.docExportBtn.classList.contains('hidden'));
});
await test('AC-04/05 failure mutually excludes success, retry succeeds without closing, state mutation or scrolling', async () => {
  const c = await lifecycleFixture();
  await load(c, 'body', '\ufeff中文😀\r\n');
  const before = c.api.get().currentDoc;
  c.api.exportCurrentDoc();
  assert.equal(c.docExportStatusEl.textContent, '已开始下载 .md');
  c.downloadError = true;
  c.api.exportCurrentDoc();
  assert.equal(c.docExportErrorEl.textContent, '导出失败：无法开始下载，请重试');
  assert.ok(c.docExportStatusEl.classList.contains('hidden'));
  c.downloadError = false;
  c.api.exportCurrentDoc();
  assert.ok(c.docExportErrorEl.classList.contains('hidden'));
  assert.equal(c.api.get().currentDoc, before);
  assert.equal(c.docViewContentEl.scrollTop, 123);
  assert.ok(!c.docOverlayEl.classList.contains('hidden'));
  c.room = { id: 'different-room' };
  const n = c.calls.length;
  c.api.exportCurrentDoc();
  assert.equal(c.calls.length, n);
  const failedLoad = c.api.openDoc('load-failure');
  c.pending.at(-1).reject(Error('service'));
  await failedLoad;
  assert.equal(c.api.get().currentDocContent, null);
  assert.ok(c.docExportBtn.classList.contains('hidden'));
  assert.equal(c.docExportErrorEl.textContent, '');
});
await test('AC-04 source side-effect guard and built Panel export wiring', () => {
  const source = read('panel/main.ts');
  const start = source.indexOf('function exportCurrentDoc(): void {');
  const handler = source.slice(start, source.indexOf('\nfunction ticketSelectOptionLabel', start));
  assert.doesNotMatch(handler, /(?:currentDoc\s*=|openDoc\(|closeDoc\(|saveDoc\(|service\(|fetch\(|clipboard|\.focus\(|scrollTop\s*=)/);
  assert.match(source, /docExportBtn\.addEventListener\('click', exportCurrentDoc\)/);
  assert.doesNotMatch(read('panel/doc-export.ts'), /fetch\(|XMLHttpRequest|navigator\.|console\.|innerHTML|textContent/);
  const built = read('panel/main.js');
  for (const id of ['#doc-export', '#doc-export-status', '#doc-export-error']) assert.ok(built.includes(id));
});
console.log(`\n${passed} passed, ${failed} failed. (Node/fake DOM and static checks; real Panel host UNVERIFIED.)`);
if (failed) process.exitCode = 1;
