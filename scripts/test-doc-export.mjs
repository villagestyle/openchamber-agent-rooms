import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';
import vm from 'node:vm';
import { externalSessionPayload } from '../shared/session-id-text.js';
import { docExportFilename } from '../shared/doc-export.ts';
import {
  DOC_EXPORT_CONTENT_UNAVAILABLE,
  DOC_EXPORT_PATH,
  docExportErrorToast,
  docExportFailureFromError,
  docExportFailureText,
  docExportSuccessText,
  docExportSuccessToast,
  isDocExportResult,
  truncateDocExportToast,
} from '../panel/doc-export.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`ok ${++passed} - ${name}`); }
  catch (error) { failed++; console.error(`not ok - ${name}`, error); }
}

await test('shared filename rules preserve the 19 frozen samples, reserved names and truncation', () => {
  for (const [title, expected] of [
    ['Plan', 'Plan.md'], ['  中文😀  ', '中文😀.md'], ['', '未命名.md'], [' \t\n ', '未命名.md'],
    ['notes.md', 'notes.md'], ['notes.MD', 'notes.MD'], ['a____b', 'a_b.md'],
    ['a   b\u00a0 c', 'a b c.md'], ['  a...  ', 'a.md'], ['...a..b...', 'a.b.md'], ['..', '未命名.md'],
    ['CON.md', '_CON.md'], ['prn.notes', '_prn.notes.md'], ['a/b\\c:d*e?f"g<h>i|j', 'a_b_c_d_e_f_g_h_i_j.md'],
    ['中文  标题', '中文 标题.md'], ['x'.repeat(90), `${'x'.repeat(80)}.md`], ['😀'.repeat(90), `${'😀'.repeat(80)}.md`],
    ['report.MD', 'report.MD'], ['COM10', 'COM10.md'],
  ]) assert.equal(docExportFilename(title), expected);
  for (const name of ['CON', 'PRN', 'AUX', 'NUL', ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`), ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`)]) {
    assert.equal(docExportFilename(name), `_${name}.md`);
    assert.equal(docExportFilename(`${name.toLowerCase()}.MD`), `_${name.toLowerCase()}.MD`);
    assert.equal(docExportFilename(`${name}.notes`), `_${name}.notes.md`);
  }
  for (const char of ['\\', '/', ':', '*', '?', '"', '<', '>', '|', ...Array.from({length:32},(_,i)=>String.fromCodePoint(i)), '\x7f']) assert.equal(docExportFilename(`a${char}b`), 'a_b.md');
  for (let i=0;i<1000;i++) {
    const title = Array.from({length:i%100},(_,j)=>String.fromCodePoint([0,31,127,46,32,95,47,58,0x4e2d,0x1f680][(i+j)%10])).join('');
    const name=docExportFilename(title);
    assert.doesNotMatch(name, /[\\/:*?"<>|\x00-\x1f\x7f]/); assert.equal(name.includes('..'),false);
    assert.doesNotMatch(name, /^[ .]|[ .]$/); assert.match(name,/\.md$/i); assert.equal(name,docExportFilename(title));
  }
  for (const suffix of ['.more',' more']) assert.equal(docExportFilename(`${'a'.repeat(79)}${suffix}`),`${'a'.repeat(79)}.md`);
  assert.equal(read('panel/doc-export.ts').includes('function docExportFilename('), false);
  assert.match(read('panel/doc-export.ts'), /export \{ docExportFilename \} from '\.\.\/shared\/doc-export\.ts'/);
});

await test('success response, complete inline path and toast copy remain bounded', () => {
  const fileName = '_ses_abcdefgh.md';
  const savedPath = `C:\\Users\\Test\\Downloads\\${fileName}`;
  const result = { ok: true, fileName, path: savedPath };
  assert.equal(isDocExportResult(result), true);
  assert.equal(isDocExportResult({ ...result, ok: false }), false);
  assert.equal(isDocExportResult({ ...result, path: 'relative/file.md' }), false);
  assert.equal(docExportSuccessText(savedPath), `已保存到：${savedPath}`);
  assert.deepEqual(docExportSuccessToast(savedPath), { kind: 'success', message: `已保存到：${savedPath}`, copy: { text: savedPath } });
  const longToast = docExportSuccessToast(`C:\\${'x'.repeat(600)}.md`);
  assert.ok(Array.from(longToast.message).length <= 500);
  assert.equal(longToast.copy.text.length > longToast.message.length, true);
  assert.equal(truncateDocExportToast('中文😀'.repeat(200)).length > 0, true);
  assert.equal(docExportErrorToast('failure').kind, 'error');
  assert.equal(DOC_EXPORT_PATH, '/docs/export');
  assert.equal(DOC_EXPORT_CONTENT_UNAVAILABLE, '导出失败：文档内容不可用');
});

await test('failure categories are readable and contain no saved path', () => {
  assert.deepEqual(docExportFailureFromError(Object.assign(new Error('bad'), { status: 403 })), { kind: 'rejected', status: 403 });
  assert.deepEqual(docExportFailureFromError(Object.assign(new Error('disk'), { status: 500 })), { kind: 'write', status: 500 });
  assert.equal(docExportFailureFromError(new Error('offline')).kind, 'unreachable');
  assert.match(docExportFailureText('write', 500), /写入下载文件夹失败.*请重试/);
  assert.doesNotMatch(docExportFailureText('write', 500), /[A-Z]:\\/);
});

await test('service path exception restores only two success fields and leaves global redaction intact', async () => {
  const serviceSource = read('service/main.ts');
  const from = serviceSource.indexOf('const json = (res:');
  const end = serviceSource.indexOf('\nconst MAX_BODY_CHARS', from);
  assert.ok(from > 0 && end > from);
  const rendered = [];
  const response = { writeHead() {}, end(text) { rendered.push(JSON.parse(text)); } };
  const context = { redactApiPayload: externalSessionPayload, redactLocalStatePayload: externalSessionPayload };
  vm.createContext(context);
  const compiled = await transform(`${serviceSource.slice(from, end)}\nglobalThis.respond=json;`, { loader:'ts', target:'node20' });
  vm.runInContext(compiled.code, context);
  const marker = ['ses', 'exportfixture987'].join('_');
  const body = { ok:true, fileName:`${marker}.md`, path:`C:\\${marker}\\Downloads\\${marker}.md`, extra:marker, sessionId:marker };
  context.respond(response, 200, body);
  assert.equal(rendered.at(-1).fileName, '[SESSION_ID].md');
  assert.equal(rendered.at(-1).extra, '[SESSION_ID]');
  assert.equal('sessionId' in rendered.at(-1), false);
  context.respond(response, 200, body, false, true);
  assert.equal(rendered.at(-1).fileName, body.fileName);
  assert.equal(rendered.at(-1).path, body.path);
  assert.equal(rendered.at(-1).extra, '[SESSION_ID]');
  assert.equal('sessionId' in rendered.at(-1), false);
  context.respond(response, 500, { ok:false, error:marker, path:body.path }, false, true);
  assert.equal(rendered.at(-1).error, '[SESSION_ID]');
  assert.equal(rendered.at(-1).path.includes(marker), false);
  assert.match(serviceSource, /const preserveDocExportPath = method === 'POST' && url\.pathname === '\/docs\/export'\s*&& \(answer as \{ ok\?: unknown \} \| null\)\?\.ok === true/);
});

function makeElement() {
  const classes = new Set();
  const attributes = new Map();
  return { textContent: '', disabled: false, dataset: {}, scrollTop: 123, attributes,
    classList: { add: (x) => classes.add(x), remove: (x) => classes.delete(x), contains: (x) => classes.has(x),
      toggle: (x, on) => { if (on ?? !classes.has(x)) classes.add(x); else classes.delete(x); } },
    replaceChildren() {}, setAttribute: (k, v) => attributes.set(k, v), removeAttribute: (k) => attributes.delete(k), addEventListener() {},
  };
}
async function lifecycleFixture() {
  const source = read('panel/main.ts');
  const segment = (start, end) => {
    const from = source.indexOf(start); const to = source.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `source segment ${start}`);
    return source.slice(from, to);
  };
  const functions = [segment('function closeDoc(): void {', 'function ticketSelectOptionLabel('), segment('async function openDoc(', 'async function openEditor(')].join('\n');
  const context = { serviceCalls: [], pending: [], toastCalls: [], room: { id: 'room-a' }, toastFailure: false, errorMessage:String,
    document: { createElement: makeElement, createTextNode: (x) => x },
    selectedRoom() { return context.room; },
    service(method, route, payload) { return new Promise((resolve, reject) => context.pending.push({ method, route, payload, resolve, reject })); },
    host: { toast(value) { context.toastCalls.push(value); return context.toastFailure ? Promise.reject(new Error('toast')) : Promise.resolve(); } },
    DOC_EXPORT_CONTENT_UNAVAILABLE, DOC_EXPORT_PATH, docExportErrorToast, docExportFailureFromError,
    docExportFailureText, docExportSuccessText, docExportSuccessToast, isDocExportResult,
  };
  for (const name of ['docOverlayEl','docTitleEl','docMetaEl','docFlagsEl','docTicketSelectEl','docRelationHintEl','docRelationErrorEl','docRelationRetryBtn','docArchiveToggleBtn','docViewContentEl','docActionsErrorEl','docExportBtn','docExportStatusEl','docExportErrorEl','docExportFeedbackEl']) context[name] = makeElement();
  for (const name of ['closeReadingSizePopover','resetDocRelationState','renderDocActionsError','resetDeleteConfirm','renderDocDetailAux','renderDocBody','loadDocRelationTickets','toastError']) context[name] = () => {};
  for (const name of ['docAuthorLabel','formatBytes','formatWhen']) context[name] = String;
  vm.createContext(context);
  const runnable = await transform(`let currentDoc: any=null;let currentDocContent: any=null;let docToken=0;let docActionSaving=false;let docActionError='';let docExportInFlight=false;let docExportSeq=0;${functions}\nglobalThis.api={openDoc,closeDoc,exportCurrentDoc,get:()=>({currentDoc,currentDocContent})};`, { loader: 'ts', target: 'node20' });
  vm.runInContext(runnable.code, context);
  return context;
}
const doc = (id, format = 'markdown') => ({ id, format, title: id, author: {}, updatedBy: {}, rev: 1, bytes: 0 });
async function load(c, id, content, format = 'markdown') {
  const p = c.api.openDoc(id);
  c.pending.at(-1).resolve({ doc: doc(id, format), content });
  await p;
}

await test('lifecycle only sends currently loaded Markdown source and accepts success after service confirms', async () => {
  const c = await lifecycleFixture();
  await load(c, 'doc-a', '\ufeff中文\r\nraw');
  const beforeDoc = c.api.get().currentDoc;
  const beforeScroll = c.docViewContentEl.scrollTop;
  const pending = c.api.exportCurrentDoc();
  assert.equal(c.pending.length, 2);
  const call = c.pending.at(-1);
  assert.equal(call.method, 'POST'); assert.equal(call.route, '/docs/export');
  assert.deepEqual(JSON.parse(JSON.stringify(call.payload)), { title: 'doc-a', content: '\ufeff中文\r\nraw' });
  assert.equal(c.docExportBtn.attributes.get('aria-busy'), 'true');
  assert.equal(c.api.get().currentDoc, beforeDoc);
  assert.equal(c.toastCalls.length, 0);
  call.resolve({ ok: true, fileName: 'doc-a.md', path: 'C:\\Users\\Test\\Downloads\\doc-a.md' });
  await pending;
  assert.equal(c.docExportStatusEl.textContent, '已保存到：C:\\Users\\Test\\Downloads\\doc-a.md');
  assert.ok(c.docExportErrorEl.classList.contains('hidden'));
  assert.deepEqual(c.toastCalls[0], { kind: 'success', message: '已保存到：C:\\Users\\Test\\Downloads\\doc-a.md', copy: { text: 'C:\\Users\\Test\\Downloads\\doc-a.md' } });
  assert.equal(c.docViewContentEl.scrollTop, beforeScroll);
  assert.equal(c.api.get().currentDoc, beforeDoc);
  assert.ok(!c.docOverlayEl.classList.contains('hidden'));
  assert.equal(c.docExportBtn.attributes.has('aria-busy'), false);
});

await test('in-flight double click makes one request; failed save shows no path, error toast and can retry', async () => {
  const c = await lifecycleFixture(); await load(c, 'retry-doc', 'body');
  const first = c.api.exportCurrentDoc();
  await c.api.exportCurrentDoc();
  assert.equal(c.pending.length, 2, 'open-doc request plus one export request');
  c.pending.at(-1).reject(Object.assign(new Error('network'), { status: 503 }));
  await first;
  assert.equal(c.docExportStatusEl.textContent, '');
  assert.match(c.docExportErrorEl.textContent, /写入下载文件夹失败.*请重试/);
  assert.equal(c.docExportErrorEl.textContent.includes('C:\\'), false);
  assert.deepEqual(c.toastCalls[0], { kind: 'error', message: c.docExportErrorEl.textContent });
  const retry = c.api.exportCurrentDoc();
  c.pending.at(-1).resolve({ ok: true, fileName: 'retry-doc.md', path: 'C:\\Users\\Test\\Downloads\\retry-doc.md' });
  await retry;
  assert.equal(c.toastCalls.at(-1).kind, 'success');
});

await test('toast rejection does not flip success or suppress complete inline path', async () => {
  const c = await lifecycleFixture(); await load(c, 'toast-doc', 'body'); c.toastFailure = true;
  const pending = c.api.exportCurrentDoc();
  c.pending.at(-1).resolve({ ok: true, fileName: 'toast-doc.md', path: 'C:\\Users\\Test\\Downloads\\toast-doc.md' });
  await pending;
  await Promise.resolve();
  assert.equal(c.docExportStatusEl.textContent, '已保存到：C:\\Users\\Test\\Downloads\\toast-doc.md');
  assert.ok(c.docExportErrorEl.classList.contains('hidden'));
});

await test('stale response after document switch or close cannot show success or toast', async () => {
  const c = await lifecycleFixture(); await load(c, 'old-doc', 'old content');
  const stale = c.api.exportCurrentDoc(); const oldCall = c.pending.at(-1);
  await load(c, 'new-doc', 'new content');
  oldCall.resolve({ ok: true, fileName: 'old-doc.md', path: 'C:\\Downloads\\old-doc.md' }); await stale;
  assert.equal(c.docExportStatusEl.textContent, ''); assert.equal(c.toastCalls.length, 0);
  const closing = c.api.exportCurrentDoc(); const closeCall = c.pending.at(-1); c.api.closeDoc();
  closeCall.resolve({ ok: true, fileName: 'new-doc.md', path: 'C:\\Downloads\\new-doc.md' }); await closing;
  assert.equal(c.docExportStatusEl.textContent, ''); assert.equal(c.toastCalls.length, 0);
  assert.equal(c.api.get().currentDocContent, null);
});

await test('format/content/room validation rejects export before service request', async () => {
  const c = await lifecycleFixture();
  for (const format of ['text', 'html', null]) { await load(c, 'format', 'body', format); c.api.exportCurrentDoc(); }
  assert.equal(c.pending.length, 3);
  await load(c, 'valid', 'body'); c.room = { id: 'other-room' }; c.api.exportCurrentDoc();
  assert.equal(c.pending.length, 4);
  c.room = { id: 'room-a' }; c.api.get().currentDocContent.content = undefined; c.api.exportCurrentDoc();
  assert.equal(c.pending.length, 4);
  assert.equal(c.docExportErrorEl.textContent, DOC_EXPORT_CONTENT_UNAVAILABLE);
  assert.equal(c.toastCalls.at(-1).kind, 'error');
});

await test('empty source and legacy Markdown export; malformed success stays failure without path', async () => {
  const c = await lifecycleFixture(); await load(c, 'empty-doc', '');
  c.api.get().currentDoc.format = undefined;
  const pending = c.api.exportCurrentDoc();
  assert.equal(c.pending.at(-1).payload.content, '');
  c.pending.at(-1).resolve({ ok:true, fileName:'empty-doc.md', path:'relative/empty-doc.md' });
  await pending;
  assert.equal(c.docExportStatusEl.textContent, '');
  assert.match(c.docExportErrorEl.textContent, /未返回有效的保存路径/);
  assert.equal(c.toastCalls.at(-1).kind, 'error');
  const retry = c.api.exportCurrentDoc();
  c.pending.at(-1).resolve({ ok:true, fileName:'empty-doc.md', path:'C:\\Downloads\\empty-doc.md' });
  await retry;
  assert.equal(c.toastCalls.at(-1).kind, 'success');
});

await test('loading/error/format transitions hide the action and reject out-of-order document fetches', async () => {
  const c = await lifecycleFixture();
  const a = c.api.openDoc('doc-a'); const aCall = c.pending.at(-1);
  assert.ok(c.docExportBtn.classList.contains('hidden'));
  const b = c.api.openDoc('doc-b'); const bCall = c.pending.at(-1);
  bCall.resolve({ doc:doc('doc-b'), content:'body-b' }); await b;
  aCall.resolve({ doc:doc('doc-a'), content:'body-a' }); await a;
  assert.equal(c.api.get().currentDocContent.docId, 'doc-b');
  assert.equal(c.api.get().currentDocContent.content, 'body-b');
  const broken = c.api.openDoc('broken'); c.pending.at(-1).reject(new Error('unavailable')); await broken;
  assert.ok(c.docExportBtn.classList.contains('hidden'));
  assert.equal(c.api.get().currentDocContent, null);
  for (const format of ['text','html',null]) {
    await load(c, 'format', 'body', format);
    assert.ok(c.docExportBtn.classList.contains('hidden'));
  }
  await load(c, 'final', 'body'); assert.equal(c.docExportBtn.classList.contains('hidden'), false);
  c.api.closeDoc(); assert.ok(c.docExportBtn.classList.contains('hidden'));
  const late=c.api.openDoc('late'); c.api.closeDoc();
  c.pending.at(-1).resolve({doc:doc('late'),content:'late body'}); await late;
  assert.equal(c.api.get().currentDoc,null); assert.ok(c.docExportBtn.classList.contains('hidden'));
  const wrong=c.api.openDoc('wanted'); c.pending.at(-1).resolve({doc:doc('wrong'),content:'wrong'}); await wrong;
  assert.equal(c.api.get().currentDocContent,null); assert.ok(c.docExportBtn.classList.contains('hidden'));
  for (const content of [undefined,null,123,{}]) {
    await load(c,'invalid',content); const before=c.pending.length;
    await c.api.exportCurrentDoc(); assert.equal(c.pending.length,before);
    assert.equal(c.docExportErrorEl.textContent,DOC_EXPORT_CONTENT_UNAVAILABLE);
    assert.ok(c.docExportStatusEl.classList.contains('hidden'));
  }
});

await test('source removes old false-success and Blob/anchor export while retaining service-only wiring', () => {
  const source = read('panel/main.ts');
  const handler = source.slice(source.indexOf('async function exportCurrentDoc(): Promise<void> {'), source.indexOf('\nfunction ticketSelectOptionLabel', source.indexOf('async function exportCurrentDoc(): Promise<void> {')));
  assert.match(handler, /service<unknown>\('POST', DOC_EXPORT_PATH/);
  assert.match(handler, /currentDocContent[\s\S]*loaded\.content/);
  assert.match(handler, /isDocExportResult\(answer\)/);
  assert.doesNotMatch(handler, /currentDoc\s*=|openDoc\(|closeDoc\(|saveDoc\(|fetch\(|clipboard|\.focus\(|scrollTop\s*=|innerHTML|document\.querySelector|createObjectURL|createElement\(['"]a['"]\)|\.click\(/);
  assert.equal(/已开始下载 \.md/.test(source), false);
  assert.equal(/无法开始下载，请重试/.test(source), false);
  assert.equal(/createMarkdownBlob|downloadMarkdownDoc|URL\.createObjectURL/.test(read('panel/doc-export.ts')), false);
  assert.doesNotMatch(read('panel/doc-export.ts'), /fetch\(|XMLHttpRequest|navigator\.|console\.|innerHTML|textContent/);
  assert.match(source, /docExportBtn\.addEventListener\('click', \(\) => \{ void exportCurrentDoc\(\); \}\)/);
  for (const id of ['#doc-export','#doc-export-status','#doc-export-error']) assert.ok(read('panel/main.js').includes(id));
});

await test('feedback HTML/CSS keeps distinct live regions, fixed slot, touch target and focus ring', () => {
  const html = read('panel/index.html'); const css = read('panel/styles.css');
  const overlay = html.slice(html.indexOf('id="doc-overlay"'), html.indexOf('id="doc-editor"'));
  assert.equal((html.match(/id="doc-export"/g)??[]).length,1);
  assert.match(overlay,/id="doc-archive-toggle"[\s\S]*id="doc-export"[\s\S]*id="doc-edit"[\s\S]*id="doc-export-feedback"[\s\S]*id="doc-actions-error"/);
  assert.match(overlay,/<button id="doc-export" class="secondary hidden" type="button" aria-label="导出 \.md 文件（当前文档）">导出 \.md<\/button>/);
  assert.doesNotMatch(read('hub/main.ts'),/id="doc-export"/);
  assert.match(overlay, /id="doc-export"[^>]*aria-label="导出 \.md 文件（当前文档）"/);
  assert.match(overlay, /id="doc-export-status"[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"/);
  assert.match(overlay, /id="doc-export-error"[^>]*role="alert"[^>]*aria-atomic="true"/);
  const slot = css.match(/\.doc-export-feedback\s*\{[^}]*\}/s)?.[0] ?? '';
  for (const declaration of ['height: 36px', 'min-height: 36px', 'max-height: 36px', 'overflow-y: auto', 'overflow-wrap: anywhere']) assert.ok(slot.includes(declaration));
  assert.match(css, /#doc-export:focus-visible,[^{]*\{\s*outline: 2px solid var\(--oc-focus, var\(--oc-primary\)\)/s);
  assert.match(css, /\.doc-actions \.secondary,[^{]*\{[^}]*min-height: 44px;[^}]*min-width: 44px;/s);
  assert.match(css,/#doc-export-status\s*\{\s*color: var\(--oc-success-text, var\(--oc-success\)\)/);
  assert.match(css,/#doc-export-error\s*\{\s*color: var\(--oc-error\)/);
});

console.log(`\n${passed} passed, ${failed} failed. (Node/fake DOM + static checks; real Panel host UNVERIFIED.)`);
if (failed) process.exitCode = 1;
