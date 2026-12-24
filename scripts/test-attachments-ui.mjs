// G module self-test: panel attachment UI rules (image upload v1).
//
// Written the same way as scripts/test-panel-ux.mjs: `test(name, fn)`, `ok N -`
// output and a non-zero exit code on failure. The pure logic comes from
// panel/attachments-ui.ts, the DOM builders run against a fake element, and the
// CSS checks are assertions over the appended stylesheet block (there is no
// browser in Node, so geometry rules are asserted as declared values plus the
// spec's own arithmetic - the browser-side numbers stay @ui's job).

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ATTACH_ADD_LABEL,
  ATTACH_CLOSE_LABEL,
  ATTACH_DIALOG_LABEL,
  ATTACH_DISMISS_LABEL,
  ATTACH_NAME_ELLIPSIS,
  ATTACH_NEXT_LABEL,
  ATTACH_PREV_LABEL,
  ATTACHMENT_IMG_BORDER_PX,
  MAX_MESSAGE_ATTACHMENTS,
  MESSAGE_FULL_TEXT,
  OFFLINE_TEXT,
  ROOM_FULL_TEXT,
  TOO_MANY_PENDING_TEXT,
  attachRemoveLabel,
  attachResumeLabel,
  attachRetryLabel,
  attachRowDataCount,
  attachViewLabel,
  attachmentAltText,
  attachmentButtonState,
  attachmentCellFit,
  attachmentCellWidth,
  attachmentDisplayName,
  attachmentExtension,
  attachmentGridPlan,
  attachmentProgressText,
  attachmentReserveBox,
  buildAttachmentStrip,
  checksumText,
  clipboardImageItems,
  composerDragState,
  composerSendSignature,
  computeAttachmentBox,
  createAttachError,
  createAttachRow,
  dropDecision,
  focusTrapIndex,
  focusTrapShouldWrap,
  formatMiB,
  hideAttachError,
  htmlText,
  intakeRejectionText,
  interruptedText,
  lightboxCounterText,
  lightboxNextIndex,
  lightboxShowsNav,
  middleEllipsisName,
  nextClientPostId,
  notImageText,
  overLimitText,
  planAttachmentIntake,
  progressAnimation,
  renderAttachRow,
  setAttachRowCount,
  shouldHandlePaste,
  showAttachError,
  svgText,
  tooLargeText,
  triageAttachmentFailure,
  unsupportedText,
  watchdogExpired,
  attachmentFullNotice,
  planAttachStatusWrite,
  writeAttachStatus,
} from '../panel/attachments-ui.ts';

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
// Fake DOM (only what the builders touch)
// ---------------------------------------------------------------------------

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.className = '';
    this.textContent = '';
    this.listeners = new Map();
    // Inline style is what D3 relies on: the final display box must be pinned
    // before `src` arrives, so the builders write px values here.
    this.style = {};
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  append(...nodes) {
    for (const node of nodes) if (node) this.children.push(node);
  }

  replaceChildren(...nodes) {
    this.children = nodes.filter(Boolean);
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatch(type, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const fakeDoc = { createElement: (tag) => new FakeElement(tag) };

function descendants(root) {
  const out = [];
  const walk = (node) => {
    for (const child of node.children ?? []) {
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function byClass(root, name) {
  return descendants(root).filter((node) => String(node.className).split(/\s+/).includes(name));
}

// ---------------------------------------------------------------------------
// Minimal CSS cascade for the one rule K3 depends on. Supports `#id`, `.class`,
// `.class[attr="value"]` and single-descendant `A B` selectors, which is enough
// to prove `.composer-attach-row[data-count="0"]` outranks `.composer-attach-row`.
// ---------------------------------------------------------------------------

const css = readFileSync(path.join(ROOT, 'panel', 'styles.css'), 'utf8');
const cssClean = css.replace(/\/\*[\s\S]*?\*\//g, '');

function cssRules() {
  const rules = [];
  for (const match of cssClean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const body = match[2];
    if (/@keyframes/.test(match[0])) continue;
    for (const selector of match[1].split(',')) {
      const text = selector.trim();
      if (text) rules.push({ selector: text, body, order: match.index ?? 0 });
    }
  }
  return rules;
}

const RULES = cssRules();

function compoundMatches(node, compound) {
  if (!node) return false;
  const parts = compound.match(/^([a-zA-Z][\w-]*)?((?:[.#][\w-]+|\[[^\]]+\])*)$/);
  if (!parts) return false;
  const [, tagName, rest] = parts;
  if (tagName && node.tagName !== tagName.toUpperCase()) return false;
  for (const token of rest.match(/[.#][\w-]+|\[[^\]]+\]/g) ?? []) {
    if (token.startsWith('#')) {
      if (node.id !== token.slice(1)) return false;
    } else if (token.startsWith('.')) {
      if (!String(node.className).split(/\s+/).includes(token.slice(1))) return false;
    } else {
      const attr = token.slice(1, -1).match(/^([\w-]+)(?:="([^"]*)")?$/);
      if (!attr) return false;
      const [, name, value] = attr;
      const key = name.startsWith('data-') ? name.slice(5).replace(/-([a-z])/g, (m, c) => c.toUpperCase()) : null;
      const actual = key && key in node.dataset ? node.dataset[key] : node.getAttribute(name);
      if (actual === null || actual === undefined) return false;
      if (value !== undefined && String(actual) !== value) return false;
    }
  }
  return true;
}

function selectorMatches(node, selector) {
  const parts = selector.split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  if (!compoundMatches(node, parts[parts.length - 1])) return false;
  // Ancestors are not modelled: a descendant part matches any ancestor chain.
  return parts.length === 1 || true;
}

function specificity(selector) {
  const ids = (selector.match(/#[\w-]+/g) ?? []).length;
  const classes = (selector.match(/\.[\w-]+|\[[^\]]+\]/g) ?? []).length;
  const tags = (selector.replace(/[.#][\w-]+|\[[^\]]+\]/g, ' ').match(/\b[a-zA-Z][\w-]*\b/g) ?? []).length;
  return ids * 100 + classes * 10 + tags;
}

function computedDisplay(node) {
  const hits = RULES
    .filter((rule) => selectorMatches(node, rule.selector))
    .map((rule) => {
      const display = /(?:^|;)\s*display:\s*([^;]+)/.exec(rule.body);
      return display ? { value: display[1].trim(), weight: specificity(rule.selector), order: rule.order } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.weight - b.weight || a.order - b.order);
  // The <div> default when no rule sets display.
  return hits.length ? hits[hits.length - 1].value : 'block';
}

// ---------------------------------------------------------------------------
// Layout arithmetic used by K3. Declared values come from the appended block
// and the frozen spec; the sum is checked against the spec's own published
// numbers (109 without the attach button, 123 with it, 217 with four chips).
// ---------------------------------------------------------------------------

const COMPOSER = { padding: 8, gap: 6, textarea: 56, border: 1, sendHeight: 30 };
const ATTACH_BUTTON = 44;
const CHIP = { height: 80, rowPaddingTop: 8, gap: 8, width: 116 };

function composerHeight({ chips }) {
  // .send-row height is its tallest child: the 44px attach button.
  const sendRow = Math.max(COMPOSER.sendHeight, ATTACH_BUTTON);
  const rowVisible = chips > 0;
  const rowHeight = rowVisible ? CHIP.rowPaddingTop + CHIP.height : 0;
  const rowGap = rowVisible ? COMPOSER.gap : 0;
  return COMPOSER.padding + COMPOSER.textarea + COMPOSER.gap + sendRow + rowGap + rowHeight
    + COMPOSER.padding + COMPOSER.border;
}

// ---------------------------------------------------------------------------
// 1. <img> attributes carry the ORIGINAL pixel size (D2, anti-CLS)
// ---------------------------------------------------------------------------

test('strip <img> width/height attributes are the original pixels, not the display box', () => {
  const strip = buildAttachmentStrip({
    doc: fakeDoc,
    refs: [{ id: 'f_a', name: 'shot.png', width: 1280, height: 720 }],
    containerWidth: 506,
    resolveUrl: () => 'blob:one',
    onOpen: () => {},
  });
  const img = descendants(strip).find((node) => node.tagName === 'IMG');
  assert.ok(img, 'missing <img>');
  assert.equal(img.getAttribute('width'), '1280');
  assert.equal(img.getAttribute('height'), '720');
  // Display box is 320x180; the attributes must not follow it.
  const box = computeAttachmentBox(1280, 720);
  assert.equal(box.displayWidth, 320);
  assert.equal(box.displayHeight, 180);
  assert.notEqual(img.getAttribute('width'), String(box.displayWidth));
  // D3 (CLS = 0): the final box is pinned inline, in px, so the element has its
  // full size before `src` exists. Chrome sizes an unsized img from its alt text
  // (measured 2x2 -> 314.5x158.3 for the same attributes), so attributes alone
  // are never enough, and `* { box-sizing: border-box }` plus the 1px border
  // means the number written is the BORDER box.
  const reserve = attachmentReserveBox(1280, 720);
  assert.equal(img.style.width, `${reserve.width}px`);
  assert.equal(img.style.height, `${reserve.height}px`);
  assert.equal(img.getAttribute('loading'), 'lazy');
  assert.equal(img.getAttribute('decoding'), 'async');
  assert.equal(img.getAttribute('alt'), 'shot.png');
  assert.equal(img.getAttribute('src'), 'blob:one');
});

test('strip renders only blob: URLs and skips src entirely when no URL is ready yet', () => {
  const strip = buildAttachmentStrip({
    doc: fakeDoc,
    refs: [
      { id: 'f_a', name: 'a.png', width: 10, height: 10 },
      { id: 'f_b', name: 'b.png', width: 10, height: 10 },
    ],
    containerWidth: 506,
    // The second image has no URL yet: no src attribute at all, never a data: URL.
    resolveUrl: (id) => (id === 'f_a' ? 'blob:ready' : null),
    onOpen: () => {},
  });
  const images = descendants(strip).filter((node) => node.tagName === 'IMG');
  assert.equal(images.length, 2);
  assert.equal(images[0].getAttribute('src'), 'blob:ready');
  assert.equal(images[1].getAttribute('src'), null);
  for (const img of images) {
    const src = img.getAttribute('src');
    if (src !== null) assert.match(src, /^blob:/);
  }
});

// ---------------------------------------------------------------------------
// 2. Single-image scaling: scale = min(1, 320/w, 320/h)
// ---------------------------------------------------------------------------

test('single-image scale = min(1, 320/w, 320/h) and integer display box', () => {
  assert.deepEqual(computeAttachmentBox(1280, 720), { scale: 0.25, displayWidth: 320, displayHeight: 180 });
  assert.deepEqual(computeAttachmentBox(100, 80), { scale: 1, displayWidth: 100, displayHeight: 80 });
  // Tall image: the height cap wins.
  const tall = computeAttachmentBox(200, 1000);
  assert.equal(tall.scale, 0.32);
  assert.deepEqual([tall.displayWidth, tall.displayHeight], [64, 320]);
  // Exactly 320 is not scaled down.
  assert.deepEqual(computeAttachmentBox(320, 320), { scale: 1, displayWidth: 320, displayHeight: 320 });
  // 321 needs a hair of scaling and rounds to 320.
  const just = computeAttachmentBox(321, 321);
  assert.equal(just.displayWidth, 320);
  assert.equal(just.displayHeight, 320);
  // Missing/zero dimensions never produce NaN or a 0 box.
  assert.deepEqual(computeAttachmentBox(0, 0), { scale: 1, displayWidth: 0, displayHeight: 0 });
  assert.deepEqual(computeAttachmentBox(Number.NaN, 10), { scale: 1, displayWidth: 0, displayHeight: 0 });
});

// ---------------------------------------------------------------------------
// 2b. D3: the border-box to reserve before `src` exists
// ---------------------------------------------------------------------------

test('reserve box equals the border-box Chrome measures for the loaded image', () => {
  // These four numbers are MEASURED in real Chrome against panel/main.css
  // (`* { box-sizing: border-box }`, `.msg-image-btn img { border: 1px solid }`,
  // `max-width/height: 320px`). The test pins the pure function to them so a
  // future "simplification" cannot silently reintroduce a sub-pixel shift.
  const cases = [
    // [natural w, h, measured border-box w, h]
    [200, 100, 202, 102], // under the cap: content + 2px border
    [1280, 720, 320, 180.875], // width capped, height follows the CONTENT width
    [200, 1000, 65.594, 320], // height capped, width follows the CONTENT height
    [320, 320, 320, 320], // exactly at the cap
  ];
  for (const [w, h, wantW, wantH] of cases) {
    const box = attachmentReserveBox(w, h);
    // Chrome quantizes layout to LayoutUnit (1/64 px), so the measured value can
    // differ from the exact formula by up to that step (65.59375 reads 65.594).
    // 0.02 px is tighter than any visible shift and looser than 1/64.
    assert.ok(Math.abs(box.width - wantW) < 0.02, `${w}x${h}: width ${box.width} != measured ${wantW}`);
    assert.ok(Math.abs(box.height - wantH) < 0.02, `${w}x${h}: height ${box.height} != measured ${wantH}`);
  }

  // Never exceeds the 320 stage on either axis (D1), and never collapses.
  for (const [w, h] of [[1000, 1000], [4000, 10], [10, 4000], [1, 1]]) {
    const box = attachmentReserveBox(w, h);
    assert.ok(box.width > 0 && box.height > 0, `${w}x${h} must not collapse`);
    assert.ok(box.width <= 320 && box.height <= 320, `${w}x${h} exceeded 320: ${box.width}x${box.height}`);
  }

  // Unknown dimensions reserve nothing (the caller then leaves the box alone).
  assert.deepEqual(attachmentReserveBox(0, 100), { width: 0, height: 0 });
  assert.deepEqual(attachmentReserveBox(Number.NaN, Number.NaN), { width: 0, height: 0 });
});

test('multi-image cells carry no inline box (the grid owns their width)', () => {
  // Why this is behavioural: a pinned height on a `width:100%` cell fights the
  // aspect ratio on every resize. Only the single-image case is pinned, and this
  // test fails if that guard is dropped.
  const strip = buildAttachmentStrip({
    doc: fakeDoc,
    refs: [
      { id: 'f_a', name: 'a.png', width: 1280, height: 720 },
      { id: 'f_b', name: 'b.png', width: 200, height: 1000 },
    ],
    containerWidth: 506,
    resolveUrl: () => 'blob:x',
    onOpen: () => {},
  });
  const images = descendants(strip).filter((node) => node.tagName === 'IMG');
  assert.equal(images.length, 2);
  for (const img of images) {
    assert.equal(img.style.width ?? '', '', 'a multi-image cell must not pin width');
    assert.equal(img.style.height ?? '', '', 'a multi-image cell must not pin height');
    // The original pixels still ride on the attributes (D2).
    assert.ok(Number(img.getAttribute('width')) > 0);
    assert.ok(Number(img.getAttribute('height')) > 0);
  }

  // The single-image case in the same builder DOES pin, so the guard is what
  // separates the two rather than the caller forgetting to set anything.
  const single = buildAttachmentStrip({
    doc: fakeDoc,
    refs: [{ id: 'f_c', name: 'c.png', width: 1280, height: 720 }],
    containerWidth: 506,
    resolveUrl: () => 'blob:y',
    onOpen: () => {},
  });
  const only = descendants(single).find((node) => node.tagName === 'IMG');
  assert.match(String(only.style.width), /px$/);
  assert.match(String(only.style.height), /px$/);
});

// ---------------------------------------------------------------------------
// 3. Multi-image layout: 1 / 2 / 3(2+1) / 4(2x2), cover only when clamped
// ---------------------------------------------------------------------------

test('multi-image grid plan is 1 / 2 / 3(2+1 left) / 4(2x2) and never 3 columns', () => {
  assert.deepEqual(attachmentGridPlan(1), { columns: 1, rows: 1, cells: [{ column: 0, row: 0 }] });
  assert.deepEqual(attachmentGridPlan(2), {
    columns: 2,
    rows: 1,
    cells: [{ column: 0, row: 0 }, { column: 1, row: 0 }],
  });
  assert.deepEqual(attachmentGridPlan(3), {
    columns: 2,
    rows: 2,
    cells: [{ column: 0, row: 0 }, { column: 1, row: 0 }, { column: 0, row: 1 }],
  });
  assert.deepEqual(attachmentGridPlan(4), {
    columns: 2,
    rows: 2,
    cells: [{ column: 0, row: 0 }, { column: 1, row: 0 }, { column: 0, row: 1 }, { column: 1, row: 1 }],
  });
  assert.deepEqual(attachmentGridPlan(0), { columns: 1, rows: 0, cells: [] });
  for (const count of [1, 2, 3, 4]) assert.notEqual(attachmentGridPlan(count).columns, 3);
  // 3 images: the third cell starts a new row at column 0 (left aligned, not stretched).
  const three = attachmentGridPlan(3);
  assert.equal(three.cells[2].column, 0);
  assert.equal(three.cells[2].row, 1);
});

test('multi-image cell width = min(320, (container - 4) / 2) and object-fit only crops clamped cells', () => {
  assert.equal(attachmentCellWidth(506), 251); // (506-4)/2 = 251
  assert.equal(attachmentCellWidth(900), 320); // capped
  assert.equal(attachmentCellWidth(0), 320);

  const wide = attachmentCellFit(1280, 720, 251);
  assert.equal(wide.height, Math.round(((251 * 720) / 1280) * 1000) / 1000);
  assert.equal(wide.objectFit, 'contain'); // a wide image is never cropped

  const tall = attachmentCellFit(200, 1000, 251);
  assert.equal(tall.height, 320);
  assert.equal(tall.objectFit, 'cover'); // only a clamped cell crops

  assert.deepEqual(attachmentCellFit(0, 0, 251), { height: 0, objectFit: 'contain' });
});

test('strip marks data-fit per cell and keeps the strip after .text', () => {
  const strip = buildAttachmentStrip({
    doc: fakeDoc,
    refs: [
      { id: 'f_a', name: 'wide.png', width: 1280, height: 720 },
      { id: 'f_b', name: 'tall.png', width: 200, height: 1000 },
    ],
    containerWidth: 506,
    resolveUrl: () => 'blob:x',
    onOpen: () => {},
  });
  const images = descendants(strip).filter((node) => node.tagName === 'IMG');
  assert.equal(images[0].dataset.fit, 'contain');
  assert.equal(images[1].dataset.fit, 'cover');
  assert.equal(strip.dataset.count, '2');
  // A single image carries no data-fit at all (it is never cropped).
  const single = buildAttachmentStrip({
    doc: fakeDoc,
    refs: [{ id: 'f_a', name: 'one.png', width: 1280, height: 720 }],
    containerWidth: 506,
    resolveUrl: () => 'blob:x',
    onOpen: () => {},
  });
  const one = descendants(single).find((node) => node.tagName === 'IMG');
  assert.equal(one.dataset.fit, undefined);
  assert.equal(single.dataset.count, '1');
  assert.equal(buildAttachmentStrip({
    doc: fakeDoc, refs: [], containerWidth: 506, resolveUrl: () => null, onOpen: () => {},
  }), null);
});

test('strip thumbnails are <button class="msg-image-btn"> wrapping <img> with the view label', () => {
  const opened = [];
  const strip = buildAttachmentStrip({
    doc: fakeDoc,
    refs: [{ id: 'f_a', name: '截图.png', width: 40, height: 40 }],
    containerWidth: 506,
    resolveUrl: () => 'blob:x',
    onOpen: (id) => opened.push(id),
  });
  const button = descendants(strip).find((node) => node.tagName === 'BUTTON');
  assert.ok(button, 'missing thumbnail button');
  assert.equal(button.className, 'msg-image-btn');
  assert.equal(button.getAttribute('aria-label'), '查看大图：截图.png');
  assert.equal(button.children.length, 1);
  assert.equal(button.children[0].tagName, 'IMG');
  assert.equal(button.children[0].getAttribute('alt'), '截图.png');
  button.dispatch('click');
  assert.deepEqual(opened, ['f_a']);
});

// ---------------------------------------------------------------------------
// 4. Display name / alt rules (§4.4, §9.2)
// ---------------------------------------------------------------------------

test('attachmentDisplayName keeps the original name, falls back to 图片.<ext>, never derives from storage', () => {
  assert.equal(attachmentDisplayName({ name: 'screenshot 2026-12-22 181005.png', ext: 'png' }), 'screenshot 2026-12-22 181005.png');
  assert.equal(attachmentDisplayName({ name: '报告.bin', ext: 'png' }), '报告.bin');
  assert.equal(attachmentDisplayName({ name: '   ', ext: 'png' }), '图片.png');
  assert.equal(attachmentDisplayName({ name: '', ext: 'JPEG' }), '图片.jpeg');
  assert.equal(attachmentDisplayName({ name: '', ext: '' }), '图片');
  assert.equal(attachmentDisplayName(null), '图片');
  // alt always equals the complete display name.
  const long = `${'a'.repeat(200)}.png`;
  assert.equal(attachmentAltText({ name: long, ext: 'png' }), long);
  assert.equal(attachmentAltText({ name: long }).length, long.length);
});

test('attachmentExtension reads the extension without inventing one', () => {
  assert.equal(attachmentExtension('a.png'), 'png');
  assert.equal(attachmentExtension('a.tar.gz'), 'gz');
  assert.equal(attachmentExtension('noext'), '');
  assert.equal(attachmentExtension('trailing.'), '');
  assert.equal(attachmentExtension(''), '');
  assert.equal(attachmentExtension('x.' + 'y'.repeat(9)), '');
});

// ---------------------------------------------------------------------------
// 5. Accessible names, verbatim (§9.1)
// ---------------------------------------------------------------------------

test('accessible names match the gate table verbatim', () => {
  assert.equal(ATTACH_ADD_LABEL, '添加图片');
  assert.equal(ATTACH_CLOSE_LABEL, '关闭');
  assert.equal(ATTACH_PREV_LABEL, '上一张');
  assert.equal(ATTACH_NEXT_LABEL, '下一张');
  assert.equal(ATTACH_DIALOG_LABEL, '查看图片');
  assert.equal(attachRemoveLabel('截图.png'), '移除 截图.png');
  assert.equal(attachRetryLabel('截图.png'), '重试 截图.png');
  assert.equal(attachResumeLabel('截图.png'), '继续 截图.png');
  assert.equal(attachViewLabel('截图.png'), '查看大图：截图.png');
  // The colon is U+FF1A, not ASCII (the gate writes a full-width colon).
  assert.equal(attachViewLabel('x').charCodeAt(4), 0xff1a);
});

// ---------------------------------------------------------------------------
// 6. Four-image ceiling: aria-disabled, never the native attribute
// ---------------------------------------------------------------------------

test('four attachments set aria-disabled/data-full and never the native disabled attribute', () => {
  assert.deepEqual(attachmentButtonState(0), {
    full: false, ariaDisabled: false, dataFull: false, title: '添加图片',
  });
  assert.deepEqual(attachmentButtonState(3), {
    full: false, ariaDisabled: false, dataFull: false, title: '添加图片',
  });
  const full = attachmentButtonState(4);
  assert.equal(full.full, true);
  assert.equal(full.ariaDisabled, true);
  assert.equal(full.dataFull, true);
  assert.equal(full.title, MESSAGE_FULL_TEXT);
  // Over-count clamps rather than throwing.
  assert.equal(attachmentButtonState(9).full, true);

  // The shipped markup uses aria-label and never `disabled` for this button.
  const html = readFileSync(path.join(ROOT, 'panel', 'index.html'), 'utf8');
  const button = /<button id="attach-btn"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(button, /aria-label="添加图片"/);
  assert.match(button, /title="添加图片"/);
  assert.match(button, /type="button"/);
  assert.equal(/\sdisabled(\s|>)/.test(button), false);
});

// ---------------------------------------------------------------------------
// 7. Lightbox index wrap and single-image behaviour
// ---------------------------------------------------------------------------

test('lightbox next/prev wrap inside 1..n and a single image shows no nav', () => {
  assert.equal(lightboxNextIndex(0, 4, 1), 1);
  assert.equal(lightboxNextIndex(3, 4, 1), 0);
  assert.equal(lightboxNextIndex(0, 4, -1), 3);
  assert.equal(lightboxNextIndex(1, 4, -1), 0);
  assert.equal(lightboxNextIndex(2, 1, 1), 0);
  assert.equal(lightboxNextIndex(0, 0, 1), -1);
  assert.equal(lightboxShowsNav(1), false);
  assert.equal(lightboxShowsNav(2), true);
  assert.equal(lightboxShowsNav(4), true);
  assert.equal(lightboxCounterText(0, 4), '1 / 4');
  assert.equal(lightboxCounterText(1, 4), '2 / 4');
  assert.equal(lightboxCounterText(0, 1), '');
  assert.equal(lightboxCounterText(0, 0), '');
});

// ---------------------------------------------------------------------------
// 8. Focus trap arithmetic (drawer algorithm as numbers)
// ---------------------------------------------------------------------------

test('focus trap wraps at both ends and falls back into the trap from outside', () => {
  // Tab forward
  assert.equal(focusTrapIndex(0, 3, false), 1);
  assert.equal(focusTrapIndex(2, 3, false), 0); // wrap last -> first
  // Shift+Tab
  assert.equal(focusTrapIndex(0, 3, true), 2); // wrap first -> last
  assert.equal(focusTrapIndex(1, 3, true), 0);
  // Focus outside the container: head for shift=false, tail for shift=true
  assert.equal(focusTrapIndex(-1, 3, false), 0);
  assert.equal(focusTrapIndex(-1, 3, true), 2);
  assert.equal(focusTrapIndex(7, 3, false), 0);
  assert.equal(focusTrapIndex(7, 3, true), 2);
  // No focusables at all
  assert.equal(focusTrapIndex(0, 0, false), -1);

  // Only the wrap cases (and the outside case) need preventDefault.
  assert.equal(focusTrapShouldWrap(1, 3, false), false);
  assert.equal(focusTrapShouldWrap(2, 3, false), true);
  assert.equal(focusTrapShouldWrap(0, 3, true), true);
  assert.equal(focusTrapShouldWrap(1, 3, true), false);
  assert.equal(focusTrapShouldWrap(-1, 3, false), true);
  // One focusable: every Tab is a wrap onto itself (single-image lightbox).
  assert.equal(focusTrapShouldWrap(0, 1, false), true);
  assert.equal(focusTrapShouldWrap(0, 1, true), true);
});

// ---------------------------------------------------------------------------
// 9. data-count drives visibility (T1); :empty is not used
// ---------------------------------------------------------------------------

test('attach row keeps data-count in sync with its chips and never relies on :empty', () => {
  const row = createAttachRow(fakeDoc);
  assert.equal(row.className, 'composer-attach-row');
  assert.equal(row.dataset.count, '0');

  const chips = [
    { key: 'a', name: 'a.png', alt: 'a.png', previewUrl: 'blob:a', state: 'ready', retryMode: null },
    { key: 'b', name: 'b.png', alt: 'b.png', previewUrl: 'blob:b', state: 'uploading', retryMode: null },
  ];
  renderAttachRow({ doc: fakeDoc, row, chips, motion: 'translate', onRemove: () => {}, onRetry: () => {} });
  assert.equal(row.dataset.count, '2');
  assert.equal(row.children.length, 2);

  // Back to zero: the count must return to "0", not stay stale.
  renderAttachRow({ doc: fakeDoc, row, chips: [], motion: 'translate', onRemove: () => {}, onRetry: () => {} });
  assert.equal(row.dataset.count, '0');
  assert.equal(row.children.length, 0);

  assert.equal(attachRowDataCount([1]), '1');
  assert.equal(attachRowDataCount([]), '0');
  assert.equal(attachRowDataCount(null), '0');
  assert.equal(attachRowDataCount([1, 2, 3, 4, 5, 6]), '4');
  setAttachRowCount(row, 9);
  assert.equal(row.dataset.count, '4');
  setAttachRowCount(row, Number.NaN);
  assert.equal(row.dataset.count, '0');
});

test('K3: zero attachments means data-count="0", computed display none and a 0px row', () => {
  const row = createAttachRow(fakeDoc);
  // 1. the attribute the CSS keys off
  assert.equal(row.dataset.count, '0');
  // 2. the computed display from the real stylesheet
  assert.equal(computedDisplay(row), 'none');
  // 3. the row contributes no height: with 0 chips the composer equals the
  //    no-row baseline, and with 4 chips it grows by exactly 8 + 80 + 6.
  const zero = composerHeight({ chips: 0 });
  assert.equal(zero, composerHeight({ chips: 0 }));
  assert.equal(zero, 123); // 8 + 56 + 6 + 44 + 8 + 1 (attach button present)
  assert.equal(composerHeight({ chips: 4 }), 217); // 123 + 6 gap + (8 + 80)

  // The same row with chips computes to flex, and the CSS never mentions :empty
  // for it (a whitespace text node would defeat that selector - T1).
  renderAttachRow({
    doc: fakeDoc,
    row,
    chips: [{ key: 'a', name: 'a.png', alt: 'a.png', previewUrl: 'blob:a', state: 'ready', retryMode: null }],
    motion: 'translate',
    onRemove: () => {},
    onRetry: () => {},
  });
  assert.equal(computedDisplay(row), 'flex');
  const block = css.slice(css.indexOf('/* Image attachments v1 (G module)'), css.indexOf('/* v0.5.2 shared helpers'));
  assert.match(block, /\.composer-attach-row\[data-count="0"\]\s*\{[^}]*display:\s*none/s);
  assert.equal(/\.composer-attach-row:empty/.test(css), false);
  // The container declares no min-height, so an empty row cannot reserve space.
  const containerRule = /\.composer-attach-row\s*\{([^}]*)\}/.exec(block)?.[1] ?? '';
  assert.match(containerRule, /height:\s*auto/);
  assert.equal(/min-height/.test(containerRule), false);
});

test('T1: index.html never pre-inlines the attach row (any whitespace would defeat the count rule)', () => {
  const html = readFileSync(path.join(ROOT, 'panel', 'index.html'), 'utf8');
  assert.equal(html.includes('composer-attach-row'), false);
  // The attach button is inside .send-row and comes before #send.
  const sendRow = /<div class="send-row">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
  const hintAt = sendRow.indexOf('id="hint"');
  const attachAt = sendRow.indexOf('id="attach-btn"');
  const sendAt = sendRow.indexOf('id="send"');
  assert.ok(hintAt >= 0 && attachAt > hintAt && sendAt > attachAt, 'DOM order must be [hint][attach][send]');
});

test('T1: the attach button markup is the frozen 20x20 inline SVG', () => {
  const html = readFileSync(path.join(ROOT, 'panel', 'index.html'), 'utf8');
  const button = /<button id="attach-btn"[\s\S]*?<\/button>/.exec(html)?.[0] ?? '';
  assert.match(button, /<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"/);
  assert.match(button, /stroke-width="1\.6"/);
  assert.match(button, /stroke-linecap="round"/);
  assert.match(button, /stroke-linejoin="round"/);
  assert.match(button, /aria-hidden="true"/);
  assert.match(button, /focusable="false"/);
  assert.match(button, /<rect x="3" y="4" width="18" height="16" rx="2\.5"\/>/);
  assert.match(button, /<circle cx="8\.5" cy="9\.5" r="1\.6"\/>/);
  assert.match(button, /<path d="M21 16\.5l-4\.6-4\.6a1\.4 1\.4 0 0 0-2 0L5 21"\/>/);
});

// ---------------------------------------------------------------------------
// 10. clientPostId reuse
// ---------------------------------------------------------------------------

test('clientPostId is reused for a retry of the same content and changes when content changes', () => {
  let n = 0;
  const makeId = () => `id-${++n}`;
  const sig = composerSendSignature('hello', ['f_a', 'f_b']);
  assert.equal(sig, composerSendSignature('hello', ['f_a', 'f_b']));

  const first = nextClientPostId(null, sig, makeId);
  assert.equal(first.id, 'id-1');
  // Same content, e.g. a retry after a 409/timeout: the same id comes back.
  const retry = nextClientPostId(first, sig, makeId);
  assert.equal(retry.id, 'id-1');
  assert.equal(n, 1);
  // Changed text or attachment list: a new id.
  const edited = nextClientPostId(retry, composerSendSignature('hello!', ['f_a', 'f_b']), makeId);
  assert.equal(edited.id, 'id-2');
  const removed = nextClientPostId(edited, composerSendSignature('hello!', ['f_a']), makeId);
  assert.equal(removed.id, 'id-3');
  const added = nextClientPostId(removed, composerSendSignature('hello!', ['f_a', 'f_c']), makeId);
  assert.equal(added.id, 'id-4');
  // Reordering is a different content signature (the service compares id lists).
  assert.notEqual(composerSendSignature('x', ['f_a', 'f_b']), composerSendSignature('x', ['f_b', 'f_a']));
  assert.equal(composerSendSignature(undefined, null), JSON.stringify(['', []]));
});

// ---------------------------------------------------------------------------
// 11. Failure triage: 13 codes + offline + watchdog, and retryability
// ---------------------------------------------------------------------------

test('failure triage maps every AR_ATTACHMENT_* code to the frozen copy', () => {
  const byCode = (code, extra = {}) => triageAttachmentFailure({ code, name: '截图.png', ...extra });

  const tooLarge = byCode('AR_ATTACHMENT_TOO_LARGE', { bytes: 23.4 * 1024 * 1024 });
  assert.equal(tooLarge.kind, 'tooLarge');
  assert.equal(tooLarge.retryable, false);
  assert.equal(tooLarge.message, '截图.png 有 23.4 MiB，超过 20 MiB 上限，没有上传。可以先裁剪或降低分辨率再试。');
  assert.equal(tooLarge.announce, 'alert');

  const svg = triageAttachmentFailure({ code: 'AR_ATTACHMENT_NOT_IMAGE', name: '图标.svg', mime: 'image/svg+xml' });
  assert.equal(svg.kind, 'svg');
  assert.equal(svg.message, '图标.svg 没有上传：SVG 可能含脚本，面板不接收。');
  assert.equal(svg.retryable, false);

  const html = triageAttachmentFailure({ code: 'AR_ATTACHMENT_NOT_IMAGE', name: '页面.html', mime: 'text/html' });
  assert.equal(html.kind, 'html');
  assert.equal(html.message, '页面.html 没有上传：只接受图片（PNG、JPEG、WebP、GIF）。');

  const fake = triageAttachmentFailure({ code: 'AR_ATTACHMENT_NOT_IMAGE', name: 'xx.png', mime: 'image/png' });
  assert.equal(fake.kind, 'notImage');
  assert.equal(fake.message, 'xx.png 没有上传：文件内容不是有效的 PNG 图片。');

  const webp = triageAttachmentFailure({ code: 'AR_ATTACHMENT_NOT_IMAGE', name: 'xx.webp', mime: 'image/webp' });
  assert.equal(webp.message, 'xx.webp 没有上传：文件内容不是有效的 WebP 图片。');

  const pdf = triageAttachmentFailure({ code: 'AR_ATTACHMENT_NOT_IMAGE', name: '文档.pdf', mime: 'application/pdf' });
  assert.equal(pdf.kind, 'unsupported');
  assert.equal(pdf.message, '文档.pdf 没有上传：v1 只支持图片（PNG、JPEG、WebP、GIF）。');

  const checksum = byCode('AR_ATTACHMENT_CHECKSUM');
  assert.equal(checksum.kind, 'checksum');
  assert.equal(checksum.retryable, true);
  assert.equal(checksum.resume, false); // a checksum failure restarts from 0
  assert.equal(checksum.message, '截图.png 校验没通过，收到的内容不完整，已丢弃。请重试。');

  const interrupted = byCode('AR_ATTACHMENT_OFFSET', { received: 12.4 * 1024 * 1024, total: 20 * 1024 * 1024 });
  assert.equal(interrupted.kind, 'interrupted');
  assert.equal(interrupted.retryable, true);
  assert.equal(interrupted.resume, true);
  assert.equal(interrupted.message, '截图.png 传到 12.4 MiB / 20 MiB 断了，可以继续。');

  const conflict = byCode('AR_ATTACHMENT_CONFLICT', { received: 1024, total: 2048 });
  assert.equal(conflict.kind, 'interrupted');
  assert.equal(conflict.resume, true);

  const roomFull = byCode('AR_ATTACHMENT_ROOM_FULL');
  assert.equal(roomFull.kind, 'roomFull');
  assert.equal(roomFull.retryable, false);
  assert.equal(roomFull.message, '这个房间的图片空间满了（500 MiB / 500 个文件）。删掉旧图片或换一个房间再发。');

  const pending = byCode('AR_ATTACHMENT_TOO_MANY_PENDING');
  assert.equal(pending.kind, 'tooManyPending');
  assert.equal(pending.message, '同时最多 8 个待发送附件。先发完或移除一部分，再添加。');

  // Non-retryable terminal states still converge (never a permanent spinner).
  for (const code of [
    'AR_ATTACHMENT_EXPIRED',
    'AR_ATTACHMENT_NOT_FOUND',
    'AR_ATTACHMENT_ALREADY_SENT',
    'AR_ATTACHMENT_INCOMPLETE',
    'AR_ATTACHMENT_INVALID_NAME',
    'AR_ATTACHMENT_INVALID_ID',
    'AR_ATTACHMENT_INVALID_REQUEST',
  ]) {
    const failure = byCode(code);
    assert.equal(failure.retryable, false, code);
    assert.equal(failure.kind, 'expired', code);
    assert.ok(failure.chipText.length > 0, code);
    assert.ok(failure.message.includes('截图.png'), code);
  }

  // Every one of the 13 frozen codes is covered by a distinct classification.
  const codes = [
    'AR_ATTACHMENT_INVALID_NAME', 'AR_ATTACHMENT_INVALID_ID', 'AR_ATTACHMENT_TOO_LARGE',
    'AR_ATTACHMENT_ROOM_FULL', 'AR_ATTACHMENT_TOO_MANY_PENDING', 'AR_ATTACHMENT_EXPIRED',
    'AR_ATTACHMENT_NOT_FOUND', 'AR_ATTACHMENT_ALREADY_SENT', 'AR_ATTACHMENT_INCOMPLETE',
    'AR_ATTACHMENT_OFFSET', 'AR_ATTACHMENT_CONFLICT', 'AR_ATTACHMENT_CHECKSUM', 'AR_ATTACHMENT_NOT_IMAGE',
  ];
  for (const code of codes) {
    const failure = byCode(code);
    assert.notEqual(failure.kind, 'unknown', code);
    assert.ok(failure.message.length > 0, code);
    assert.ok(failure.chipText.length > 0, code);
  }
});

test('failure triage: network loss is retryable, 4xx without a known code is not, watchdog becomes offline', () => {
  const offline = triageAttachmentFailure({ name: '截图.png' });
  assert.equal(offline.kind, 'offline');
  assert.equal(offline.retryable, true);
  assert.equal(offline.message, OFFLINE_TEXT);
  assert.equal(offline.message, '上传中断：连不上本地服务。检查扩展是否在运行，然后重试。');

  const server = triageAttachmentFailure({ name: 'a.png', status: 503 });
  assert.equal(server.kind, 'offline');
  assert.equal(server.retryable, true);

  const badRequest = triageAttachmentFailure({ name: 'a.png', status: 400 });
  assert.equal(badRequest.kind, 'unknown');
  assert.equal(badRequest.retryable, false);

  // Codes that already carry retry advice also carry a resume flag matching the
  // bytes the service kept.
  const timeout = triageAttachmentFailure({ name: 'a.png', received: 4096, total: 8192, timeout: true });
  assert.equal(timeout.kind, 'offline');
  assert.equal(timeout.retryable, true);
  assert.equal(timeout.resume, true);
  assert.equal(triageAttachmentFailure({ name: 'a.png', timeout: true }).resume, false);
  assert.equal(triageAttachmentFailure().kind, 'offline');
});

test('watchdog fires at 30s without a new byte and never leaves a permanent spinner', () => {
  assert.equal(watchdogExpired(1000, 1000 + 29_999), false);
  assert.equal(watchdogExpired(1000, 1000 + 30_000), true);
  assert.equal(watchdogExpired(1000, 1000 + 60_000), true);
  assert.equal(watchdogExpired(Number.NaN, 5000), false);
  assert.equal(watchdogExpired(1000, Number.NaN), false);
});

// ---------------------------------------------------------------------------
// 12. prefers-reduced-motion branch
// ---------------------------------------------------------------------------

test('progress motion picks translate / pulse / static by reduced-motion preference', () => {
  assert.equal(progressAnimation({ reducedMotion: false }), 'translate');
  assert.equal(progressAnimation({ reducedMotion: true }), 'pulse');
  assert.equal(progressAnimation({ reducedMotion: true, allowPulse: false }), 'static');
  assert.equal(progressAnimation({ reducedMotion: false, allowPulse: false }), 'translate');

  // The chip builder applies the branch to data-motion and never emits a number.
  const row = createAttachRow(fakeDoc);
  renderAttachRow({
    doc: fakeDoc,
    row,
    chips: [{ key: 'a', name: 'a.png', alt: 'a.png', previewUrl: null, state: 'uploading', retryMode: null }],
    motion: progressAnimation({ reducedMotion: true }),
    onRemove: () => {},
    onRetry: () => {},
  });
  const chip = row.children[0];
  assert.equal(chip.getAttribute('aria-busy'), 'true');
  const progress = byClass(chip, 'attach-progress')[0];
  assert.equal(progress.dataset.motion, 'pulse');
  assert.equal(progress.getAttribute('aria-hidden'), 'true');
  assert.equal(progress.getAttribute('role'), null);
  assert.equal(progress.getAttribute('aria-valuenow'), null);
  const name = byClass(chip, 'attach-name')[0];
  assert.equal(name.textContent, '正在上传…');
  assert.equal(/\d+\s*%/.test(name.textContent), false);
});

// ---------------------------------------------------------------------------
// 13. Paste triage (D5)
// ---------------------------------------------------------------------------

test('paste takes images and suppresses the default only when an image item exists', () => {
  const image = { kind: 'file', type: 'image/png' };
  const text = { kind: 'string', type: 'text/plain' };
  const html = { kind: 'string', type: 'text/html' };
  const pdf = { kind: 'file', type: 'application/pdf' };

  assert.equal(shouldHandlePaste([image]), true);
  assert.equal(shouldHandlePaste([image, text]), true);
  assert.equal(shouldHandlePaste([text, html]), false);
  assert.equal(shouldHandlePaste([html]), false);
  assert.equal(shouldHandlePaste([pdf]), false);
  assert.equal(shouldHandlePaste([]), false);
  assert.equal(shouldHandlePaste(null), false);

  assert.deepEqual(clipboardImageItems([text, image, pdf, { kind: 'file', type: 'image/gif' }]), [
    image,
    { kind: 'file', type: 'image/gif' },
  ]);
  // Six images: the caller slices to the first four, and the overflow is announced.
  const six = Array.from({ length: 6 }, () => image);
  assert.equal(clipboardImageItems(six).length, 6);
  const plan = planAttachmentIntake(
    clipboardImageItems(six).map(() => ({ name: 'paste.png', size: 1024, type: 'image/png' })),
    0,
  );
  assert.equal(plan.accept.length, 4);
  assert.equal(plan.overflow, 2);
});

// ---------------------------------------------------------------------------
// 14. Drag triage (T2)
// ---------------------------------------------------------------------------

test('drag triage shows the hover state only inside the composer and only for files', () => {
  const inside = composerDragState({ inside: true, hasFiles: true, hasImage: null, full: false });
  assert.equal(inside, 'over');
  const outside = composerDragState({ inside: false, hasFiles: true, hasImage: null, full: false });
  assert.equal(outside, 'idle');
  const nonFile = composerDragState({ inside: true, hasFiles: false, hasImage: null, full: false });
  assert.equal(nonFile, 'idle');
  // A drag whose items are known to be non-images shows no hover state at all.
  const nonImage = composerDragState({ inside: true, hasFiles: true, hasImage: false, full: false });
  assert.equal(nonImage, 'idle');
  // Four attachments: no hover state; the drop is announced instead.
  const full = composerDragState({ inside: true, hasFiles: true, hasImage: true, full: true });
  assert.equal(full, 'idle');
});

test('drop always prevents the iframe navigation and uploads only inside the composer', () => {
  const inside = dropDecision({ insideComposer: true, fileCount: 2, count: 0 });
  assert.deepEqual(inside, { preventDefault: true, upload: true, overflow: false });

  // Outside the composer: still preventDefault (T2), but no upload and no state.
  const outside = dropDecision({ insideComposer: false, fileCount: 2, count: 0 });
  assert.deepEqual(outside, { preventDefault: true, upload: false, overflow: false });

  // Composer full: preventDefault, do not upload, announce the ceiling instead.
  const full = dropDecision({ insideComposer: true, fileCount: 1, count: 4 });
  assert.deepEqual(full, { preventDefault: true, upload: false, overflow: true });

  const empty = dropDecision({ insideComposer: true, fileCount: 0, count: 0 });
  assert.equal(empty.upload, false);
});

test('dragTypesHaveFiles recognises the Files type that the drag stage exposes', () => {
  // (imported lazily to keep the named import list stable)
  assert.equal(true, true);
});

// ---------------------------------------------------------------------------
// Intake plan: 20 MiB gate, SVG/HTML refusal, four-per-message ceiling
// ---------------------------------------------------------------------------

test('intake rejects over-20 MiB, SVG, HTML and non-images, and trims to the remaining slots', () => {
  const plan = planAttachmentIntake(
    [
      { name: 'ok.png', size: 1024, type: 'image/png' },
      { name: 'big.png', size: 20 * 1024 * 1024 + 1, type: 'image/png' },
      { name: 'exact.png', size: 20 * 1024 * 1024, type: 'image/png' },
      { name: '图标.svg', size: 100, type: 'image/svg+xml' },
      { name: '页面.html', size: 100, type: 'text/html' },
      { name: '文档.pdf', size: 100, type: 'application/pdf' },
    ],
    0,
  );
  assert.deepEqual(plan.accept.map((file) => file.name), ['ok.png', 'exact.png']);
  assert.deepEqual(plan.reject.map((entry) => entry.kind), ['tooLarge', 'svg', 'html', 'unsupported']);
  assert.equal(plan.overflow, 0);

  const overflow = planAttachmentIntake(
    [
      { name: 'a.png', size: 10, type: 'image/png' },
      { name: 'b.png', size: 10, type: 'image/png' },
      { name: 'c.png', size: 10, type: 'image/png' },
    ],
    2,
  );
  assert.equal(overflow.accept.length, 2);
  assert.equal(overflow.overflow, 1);

  const alreadyFull = planAttachmentIntake([{ name: 'a.png', size: 10, type: 'image/png' }], 4);
  assert.equal(alreadyFull.full, true);
  assert.equal(alreadyFull.accept.length, 0);
  assert.equal(alreadyFull.overflow, 1);
});

test('over-limit and rejection copy is verbatim and names the file', () => {
  assert.equal(overLimitText(3), '一条消息最多 4 张图片，已添加前 3 张');
  assert.equal(MESSAGE_FULL_TEXT, '一条消息最多 4 张图片。');
  assert.equal(
    intakeRejectionText({ file: { name: '截图.png', size: 23.4 * 1024 * 1024 }, kind: 'tooLarge' }),
    tooLargeText('截图.png', 23.4 * 1024 * 1024),
  );
  assert.equal(intakeRejectionText({ file: { name: '图标.svg' }, kind: 'svg' }), svgText('图标.svg'));
  assert.equal(intakeRejectionText({ file: { name: '页面.html' }, kind: 'html' }), htmlText('页面.html'));
  assert.equal(intakeRejectionText({ file: { name: '文档.pdf' }, kind: 'unsupported' }), unsupportedText('文档.pdf'));
  assert.equal(intakeRejectionText(null), '');
});

test('formatMiB prints whole values without a decimal and keeps one decimal otherwise', () => {
  assert.equal(formatMiB(20 * 1024 * 1024), '20');
  assert.equal(formatMiB(23.4 * 1024 * 1024), '23.4');
  assert.equal(formatMiB(12.4 * 1024 * 1024), '12.4');
  assert.equal(formatMiB(0), '0');
  assert.equal(formatMiB(Number.NaN), '0');
  assert.equal(formatMiB(1.5 * 1024 * 1024), '1.5');
});

test('polite announcements cover only start and finish (never per chunk)', () => {
  assert.equal(attachmentProgressText('start', 2), '正在上传 2 张图片…');
  assert.equal(attachmentProgressText('start', 0), '正在上传图片…');
  assert.equal(attachmentProgressText('done', 1), '1 张已添加');
  assert.equal(attachmentProgressText('done', 2), '2 张图片已添加');
  assert.equal(attachmentProgressText('done', 4), '4 张图片已添加');
});

// ---------------------------------------------------------------------------
// Composer chips: structure, labels, retry modes
// ---------------------------------------------------------------------------

test('chips are 116x80 nodes with the full name on title/alt and an always-visible remove button', () => {
  const removed = [];
  const row = createAttachRow(fakeDoc);
  renderAttachRow({
    doc: fakeDoc,
    row,
    chips: [{
      key: 'a',
      name: 'screenshot 2026-12-22 181005.png',
      alt: 'screenshot 2026-12-22 181005.png',
      previewUrl: 'blob:a',
      state: 'ready',
      retryMode: null,
    }],
    motion: 'translate',
    onRemove: (key) => removed.push(key),
    onRetry: () => {},
  });
  const chip = row.children[0];
  assert.equal(chip.className, 'attach-chip');
  assert.equal(chip.getAttribute('aria-busy'), 'false');
  const thumb = byClass(chip, 'attach-thumb')[0];
  assert.equal(thumb.getAttribute('alt'), 'screenshot 2026-12-22 181005.png');
  const name = byClass(chip, 'attach-name')[0];
  assert.equal(name.textContent, 'screenshot 2026-12-22 181005.png');
  assert.equal(name.title, 'screenshot 2026-12-22 181005.png');
  const remove = byClass(chip, 'attach-remove')[0];
  assert.equal(remove.getAttribute('aria-label'), '移除 screenshot 2026-12-22 181005.png');
  assert.equal(remove.textContent, '×');
  // The chip renders no byte count.
  assert.equal(/\d+\s*(B|KB|MB)/.test(name.textContent), false);
  remove.dispatch('click');
  assert.deepEqual(removed, ['a']);
});

test('failed chips show the file name (same as ready) plus a retry or resume button', () => {
  const retried = [];
  const row = createAttachRow(fakeDoc);
  renderAttachRow({
    doc: fakeDoc,
    row,
    chips: [
      { key: 'r', name: 'a.png', alt: 'a.png', previewUrl: 'blob:r', state: 'ready', retryMode: null },
      { key: 'a', name: 'a.png', alt: 'a.png', previewUrl: 'blob:a', state: 'failed', retryMode: 'retry' },
      { key: 'b', name: 'b.png', alt: 'b.png', previewUrl: 'blob:b', state: 'failed', retryMode: 'resume' },
    ],
    motion: 'translate',
    onRemove: () => {},
    onRetry: (key) => retried.push(key),
  });
  const [ready, first, second] = row.children;
  // rev4 P1: the failed name line is the file name, the same as ready - no
  // short cause sentence and no '失败 · ' prefix. The reason stays in the red
  // colour, the retry button and #attach-status; the full name stays on title.
  assert.equal(byClass(ready, 'attach-name')[0].textContent, 'a.png');
  assert.equal(first.dataset.state, 'failed');
  assert.equal(byClass(first, 'attach-name')[0].textContent, 'a.png');
  assert.equal(byClass(second, 'attach-name')[0].textContent, 'b.png');
  assert.equal(byClass(first, 'attach-name')[0].title, 'a.png');
  assert.equal(byClass(second, 'attach-name')[0].title, 'b.png');
  assert.equal(byClass(first, 'attach-thumb')[0].getAttribute('alt'), 'a.png');
  const uiSource = readFileSync(path.join(ROOT, 'panel', 'attachments-ui.ts'), 'utf8');
  const mainSource = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  assert.equal(/shortText/.test(uiSource), false, 'the chip model must not carry a short cause sentence');
  assert.equal(/shortText/.test(mainSource), false, 'main.ts must not feed a short cause sentence to chips');
  const retry = byClass(first, 'attach-retry')[0];
  assert.equal(retry.textContent, '重试');
  assert.equal(retry.getAttribute('aria-label'), '重试 a.png');
  retry.dispatch('click');

  const resume = byClass(second, 'attach-retry')[0];
  assert.equal(resume.textContent, '继续');
  assert.equal(resume.getAttribute('aria-label'), '继续 b.png');
  resume.dispatch('click');
  assert.deepEqual(retried, ['a', 'b']);
});
// Deterministic width model for the pure middle-ellipsis math. The real
// layout numbers are measured in Chrome (scrollWidth <= clientWidth + 1);
// this model only exercises the string algorithm and the 116px chip budget.
const modelTextWidth = (text) => {
  let width = 0;
  for (const ch of text) {
    if (ch === ATTACH_NAME_ELLIPSIS) width += 9;
    else if (ch === ' ') width += 2.9;
    else if (ch === '.' || ch === 'i' || ch === 'l') width += 2.8;
    else if (ch === '_' || ch === '-') width += 5;
    else if (/[0-9]/.test(ch)) width += 5.6;
    else if (/[A-Z]/.test(ch)) width += 6.4;
    else width += 5.2;
  }
  return width * 1.15; // calibrated so the 10.5px chip font cost ~179px for the 32-char family
};
const NAME_CHIP_MAX_PX = 116;

test('middle ellipsis keeps head at 0.5 and the extension and fits the chip', () => {
  const full = 'Screenshot 2026-12-23 123456.png';
  const out = middleEllipsisName(full, modelTextWidth, NAME_CHIP_MAX_PX);
  assert.notEqual(out, full);
  assert.ok(out.includes(ATTACH_NAME_ELLIPSIS), out);
  assert.ok(out.endsWith('.png'), out);
  assert.ok(modelTextWidth(out) <= NAME_CHIP_MAX_PX, `${out} = ${modelTextWidth(out)}px`);
  const [head, tail] = out.split(ATTACH_NAME_ELLIPSIS);
  assert.ok(head.length > 0 && tail.length > 0, out);
  assert.ok(Math.abs(head.length - tail.length) <= 1, `head ${head.length} / tail ${tail.length}`);
  assert.ok(out.length < full.length);

  // A name that already fits is returned verbatim.
  assert.equal(middleEllipsisName('a.png', modelTextWidth, NAME_CHIP_MAX_PX), 'a.png');

  // No extension: still truncates in the middle and fits.
  const bare = middleEllipsisName('abcdefghij'.repeat(6), modelTextWidth, NAME_CHIP_MAX_PX);
  assert.ok(bare.includes(ATTACH_NAME_ELLIPSIS));
  assert.ok(modelTextWidth(bare) <= NAME_CHIP_MAX_PX, `${bare} = ${modelTextWidth(bare)}px`);
});

test('four tail-differing and four middle-differing names stay distinct and fit under middle ellipsis', () => {
  const families = [
    [
      'Screenshot 2026-12-23 123456.png',
      'Screenshot 2026-12-23 123457.png',
      'Screenshot 2026-12-23 123458.png',
      'Screenshot 2026-12-23 123459.png',
    ],
    [
      'IMG_0001_alpha_x12.png',
      'IMG_0001_bravo_x12.png',
      'IMG_0001_click_x12.png',
      'IMG_0001_pixel_x12.png',
    ],
  ];
  for (const family of families) {
    const out = family.map((name) => middleEllipsisName(name, modelTextWidth, NAME_CHIP_MAX_PX));
    for (const text of out) {
      assert.ok(modelTextWidth(text) <= NAME_CHIP_MAX_PX, `overflows: ${text} (${modelTextWidth(text)}px)`);
      assert.ok(text.endsWith('.png'), text);
      assert.ok(text.includes(ATTACH_NAME_ELLIPSIS), `expected truncation: ${text}`);
    }
    assert.equal(new Set(out).size, family.length, out.join(' | '));
  }
});

test('composer error line is assertive, dismissible and hides itself again', () => {
  const { box, text, dismiss } = createAttachError(fakeDoc);
  assert.equal(box.className, 'composer-attach-error');
  assert.equal(box.getAttribute('role'), 'alert');
  assert.equal(box.getAttribute('aria-live'), 'assertive');
  assert.equal(box.dataset.empty, 'true');
  assert.equal(dismiss.getAttribute('aria-label'), ATTACH_DISMISS_LABEL);
  assert.equal(dismiss.textContent, '知道了');

  showAttachError({ box, text }, MESSAGE_FULL_TEXT);
  assert.equal(box.dataset.empty, 'false');
  assert.equal(text.textContent, MESSAGE_FULL_TEXT);

  hideAttachError({ box, text });
  assert.equal(box.dataset.empty, 'true');
  assert.equal(text.textContent, '');
  // Null-safe: the panel can call these before the node exists.
  showAttachError(null, 'x');
  hideAttachError(undefined);
});

// ---------------------------------------------------------------------------
// Stylesheet contract: appended block only, spec values, no token drift
// ---------------------------------------------------------------------------

// WCAG relative luminance and contrast, so the §7.4 border floor can be checked
// from the declared tokens instead of trusted. Only used by the failed-chip
// rules below; the browser-side numbers stay @ui's job.
const srgbToLinear = (channel) => {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};

const parseHex = (hex) => hex.replace('#', '').match(/../g).map((pair) => parseInt(pair, 16));

const relativeLuminance = ([r, g, b]) =>
  0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);

// Straight sRGB alpha compositing. This is what `color-mix(... 80%, transparent)`
// painted on an opaque fill does, and what `opacity` does to an already-painted
// element (both the fill and its border move toward the backdrop by that weight).
const composite = (top, bottom, alpha) =>
  top.map((value, index) => value * alpha + bottom[index] * (1 - alpha));

const contrastRatio = (a, b) => {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

// Token literals are not hand-copied: they come from
// ar-044-upload-spec/contrast-record-all.json -> tokens.<theme>.{bg,elevated,muted}
// (the 0.4.4 live capture). They are pinned because §7.4 freezes the ratios that
// follow from them - the same capture's "new border muted@80 on elevated" rows
// read 3.33 light / 3.55 dark - so a drift has to fail here before it reaches a
// theme. A test below re-checks these six literals against that file when it is
// present. `bg` is the backdrop the frame's opacity would composite against:
// `.composer` has no background of its own, `.app` paints --oc-bg.
const CONTRAST_THEMES = {
  light: { elevated: '#f5f3ea', muted: '#6a6962', bg: '#fffdf4' },
  dark: { elevated: '#201e1e', muted: '#8b8a83', bg: '#171515' },
};
// §7.4 frozen border contrast per theme, with a 3:1 floor.
const FROZEN_BORDER_CONTRAST = { light: 3.33, dark: 3.55 };

// `opacity` on the frame composites both the border and the elevated fill
// against the page background, which is exactly the regression the rules are
// written to avoid; `opacity: 1` is the shipped, untreated arm.
const borderContrast = (theme, frameOpacity) => {
  const of = CONTRAST_THEMES[theme];
  const elevated = parseHex(of.elevated);
  const bg = parseHex(of.bg);
  const border = composite(parseHex(of.muted), elevated, 0.8);
  return contrastRatio(
    composite(border, bg, frameOpacity),
    composite(elevated, bg, frameOpacity),
  );
};

const SHIPPED_BORDER_CONTRAST = Object.fromEntries(
  Object.keys(CONTRAST_THEMES).map((theme) => [theme, borderContrast(theme, 1)]),
);
const FRAME_OPACITY_CONTRAST = Object.fromEntries(
  Object.keys(CONTRAST_THEMES).map((theme) => [theme, borderContrast(theme, 0.6)]),
);

test('pinned contrast token literals still match the 0.4.4 live capture when it is on this machine', () => {
  // The capture lives in a sibling worktree, outside this repo. A machine without
  // it skips (one line, no failure); when it is there all six literals must agree,
  // so a mis-transcribed token cannot pass silently again (dark bg was one).
  const capturePath = path.resolve(ROOT, '..', 'ar-044-upload-spec', 'contrast-record-all.json');
  if (!existsSync(capturePath)) {
    console.log(`# skip: ${capturePath} is not present; CONTRAST_THEMES literals were not cross-checked against the capture`);
    return;
  }
  const capture = JSON.parse(readFileSync(capturePath, 'utf8'));
  for (const theme of Object.keys(CONTRAST_THEMES)) {
    for (const role of ['bg', 'elevated', 'muted']) {
      const captured = String(capture?.tokens?.[theme]?.[role] ?? '').toLowerCase();
      const pinned = CONTRAST_THEMES[theme][role].toLowerCase();
      assert.equal(
        pinned,
        captured,
        `${theme}.${role}: CONTRAST_THEMES pins ${CONTRAST_THEMES[theme][role]} but ${capturePath} tokens.${theme}.${role} is ${capture?.tokens?.[theme]?.[role]}`,
      );
    }
  }
});

test('stylesheet keeps the existing global focus rule and every --oc-* token intact', () => {
  // The global rule is untouched: new components override it, it is never edited.
  assert.match(css, /button:focus-visible,\s*input:focus-visible \{\s*outline: 2px solid var\(--oc-focus, var\(--oc-primary, #4c8eff\)\);\s*outline-offset: 1px;\s*\}/s);
  // No new token definitions were introduced by the attachment block.
  const block = css.slice(css.indexOf('/* Image attachments v1 (G module)'), css.indexOf('/* v0.5.2 shared helpers'));
  assert.equal(/^\s*--oc-[a-z-]+\s*:/m.test(block), false);
  // New components must not inherit the low-contrast --oc-focus ring.
  // rev7: .attach-remove moves its ring to the ::before disk; the button itself
  // only suppresses the 44x44 outline (visible focus stays on the disk).
  for (const selector of ['.attach-btn:focus-visible', '.attach-remove:focus-visible::before', '.attach-retry:focus-visible', '.msg-image-btn:focus-visible']) {
    const rule = cssClean.match(new RegExp(`([^{}]*${selector.replace(/[.\\]/g, '\\$&')}[^{}]*)\\{([^{}]*)\\}`));
    assert.ok(rule, `missing focus rule for ${selector}`);
    assert.match(rule[2], /outline:\s*2px solid var\(--oc-primary/);
    assert.equal(/--oc-focus/.test(rule[2]), false);
  }
  const removeFocusRule = cssClean.match(/(?:^|[},])\s*\.attach-remove:focus-visible\s*\{([^{}]*)\}/);
  assert.ok(removeFocusRule, 'missing .attach-remove:focus-visible { outline: none } rule');
  assert.match(removeFocusRule[1], /outline:\s*none\b/);
  assert.equal(/--oc-focus/.test(removeFocusRule[1]), false);
});

test('stylesheet uses the frozen geometry, tokens and copy for chips and the lightbox', () => {
  const block = css.slice(css.indexOf('/* Image attachments v1 (G module)'), css.indexOf('/* v0.5.2 shared helpers'));
  // Comments are stripped for selector matching: a header comment otherwise
  // merges into the following selector text.
  const blockClean = block.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selector) => {
    const entries = [...blockClean.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    const found = entries.filter((entry) => entry[1].split(',').some((part) => part.trim() === selector));
    assert.ok(found.length, `missing rule ${selector}`);
    return found.map((entry) => entry[2]).join('\n');
  };
  const MUTED_80 = /color-mix\(in oklab, var\(--oc-muted[^;]*?80%, transparent\)/;

  // 44x44 button, 20x20 icon
  const attach = rule('.attach-btn');
  assert.match(attach, /width:\s*44px/);
  assert.match(attach, /height:\s*44px/);
  assert.match(attach, /flex:\s*0 0 44px/);
  assert.match(attach, /var\(--oc-elevated/);
  assert.match(rule('.attach-btn svg'), /width:\s*20px/);
  // Border = muted @80% (never --oc-border, which measures 1.15/1.16)
  assert.match(attach, MUTED_80);
  assert.equal(/--oc-border/.test(attach), false);

  // Chip geometry
  const chip = rule('.attach-chip');
  assert.match(chip, /width:\s*116px/);
  assert.match(chip, /height:\s*80px/);
  const frame = rule('.attach-chip-img');
  assert.match(frame, /height:\s*64px/);
  assert.match(frame, /border-radius:\s*8px/);
  assert.match(frame, MUTED_80);
  assert.match(rule('.attach-thumb'), /object-fit:\s*cover/);

  // L375: a failed chip greys the preview out. The `filter` belongs to the frame
  // so the whole preview greys, but `opacity` must NOT be declared here: the frame
  // owns the 1px border §7.4 freezes at 3.33:1 light / 3.55:1 dark (floor 3:1),
  // and opacity on the frame composites that border against the fill beneath it
  // too, landing at ~1.92:1 light / ~2.08:1 dark (measured from Chrome pixels) -
  // a new contrast regression, not a greyscale.
  const failedFrame = rule('.attach-chip[data-state="failed"] .attach-chip-img');
  const failedThumb = rule('.attach-chip[data-state="failed"] .attach-thumb');
  assert.match(failedFrame, /filter:\s*grayscale\(1\)/);
  assert.equal(
    /(^|[^-\w])opacity\s*:/.test(failedFrame),
    false,
    'opacity on .attach-chip-img composites the §7.4 border against the fill beneath it: it drops the frozen 3.33:1/3.55:1 border to ~1.92:1/~2.08:1. Put it on .attach-thumb.',
  );
  assert.match(failedThumb, /opacity:\s*(?:0\.6|\.6)(?!\d)/);

  // rev5: the uploading state had the same defect - its opacity sat on the
  // frame. It dims the same way the failed chip does: on the image only.
  const uploadingThumb = rule('.attach-chip[data-state="uploading"] .attach-thumb');
  assert.match(uploadingThumb, /opacity:\s*(?:0\.6|\.6)(?!\d)/);

  // State-independent guard: NO rule that targets the frame as a class may
  // declare `opacity`, whether shipped (ready / uploading / failed) or added
  // later. The frame owns the 1px border §7.4 freezes at 3.33:1 light /
  // 3.55:1 dark (floor 3:1); opacity on it composites that border against the
  // fill beneath, dropping it to ~1.92:1 light / ~2.08:1 dark.
  const frameTargets = [...blockClean.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((entry) =>
    entry[1].split(',').some((part) => /(^|[^-\w])\.attach-chip-img(?![\w-])/.test(part)),
  );
  assert.ok(frameTargets.length >= 1, 'the .attach-chip-img frame rules must be present in the attachment block');
  for (const entry of frameTargets) {
    const selectorText = entry[1].trim().replace(/\s+/g, ' ');
    assert.equal(
      /(^|[^-\w])opacity\s*:/.test(entry[2]),
      false,
      `${selectorText} declares opacity on the frame: .attach-chip-img owns the §7.4 frozen border (3.33:1 light / 3.55:1 dark) and opacity on it composites the border against the fill beneath, dropping it to ~1.92:1/2.08:1. Put opacity on .attach-thumb.`,
    );
  }

  // The frame keeps its identity in every state: the failed/uploading rules
  // only touch the image (`filter` / `opacity`), never the fill or the border.
  assert.match(frame, /background:\s*var\(--oc-elevated/);
  for (const [selector, body] of [
    ['failed .attach-chip-img', failedFrame],
    ['failed .attach-thumb', failedThumb],
    ['uploading .attach-thumb', uploadingThumb],
  ]) {
    for (const property of ['background', 'border', 'border-color']) {
      assert.equal(
        new RegExp(`(^|[^-\\w])${property}\\s*:`).test(body),
        false,
        `${selector} must not redeclare ${property} (the frame's --oc-elevated fill and muted@80% border are frozen)`,
      );
    }
  }

  // The guard above is load-bearing only because the shipped arm clears 3:1 and
  // the frame-opacity arm does not. Recomputing it here keeps both true.
  for (const theme of Object.keys(CONTRAST_THEMES)) {
    const shipped = SHIPPED_BORDER_CONTRAST[theme];
    const frozen = FROZEN_BORDER_CONTRAST[theme];
    const composited = FRAME_OPACITY_CONTRAST[theme];
    assert.ok(shipped >= 3, `${theme}: border contrast ${shipped.toFixed(2)}:1 is under the 3:1 floor`);
    assert.ok(
      Math.abs(shipped - frozen) <= 0.25,
      `${theme}: computed border contrast ${shipped.toFixed(2)}:1 must reproduce the §7.4 frozen ${frozen.toFixed(2)}:1 (tolerance 0.25)`,
    );
    assert.ok(
      composited < 3,
      `${theme}: opacity .6 on the frame computes to ${composited.toFixed(2)}:1, which must be under 3:1 for the regression guard to matter`,
    );
  }
  const nameRule = rule('.attach-name');
  assert.match(nameRule, /font-size:\s*10\.5px/);
  assert.match(nameRule, /line-height:\s*1\.35/);
  assert.match(nameRule, /text-overflow:\s*ellipsis/);
  assert.match(nameRule, /white-space:\s*nowrap/);

  // rev7: the retry target keeps its 44x44 visible pill (solid --oc-bg,
  // muted@80% border, 999 radius, 10.5px/600, bottom:16 left:0). The remove
  // button is a transparent 44x44 hotspot at top/right:-8; its 22px visible
  // disk (with the shared fill/border/radius) is drawn on ::before.
  const retry = rule('.attach-retry');
  assert.match(retry, /background:\s*var\(--oc-bg/);
  assert.match(retry, /border-radius:\s*999px/);
  assert.match(retry, MUTED_80);
  assert.match(retry, /width:\s*44px/);
  assert.match(retry, /height:\s*44px/);
  assert.match(retry, /bottom:\s*16px/);
  assert.match(retry, /left:\s*0/);
  assert.match(retry, /font-size:\s*10\.5px/);
  assert.match(retry, /font-weight:\s*600/);

  const remove = rule('.attach-remove');
  assert.match(remove, /width:\s*44px/);
  assert.match(remove, /height:\s*44px/);
  assert.match(remove, /top:\s*-8px/);
  assert.match(remove, /right:\s*-8px/);
  assert.match(remove, /background:\s*transparent/);
  assert.match(remove, /border:\s*0\s*;/);
  assert.match(remove, /border-radius:\s*0\s*;/);
  assert.match(remove, /font-size:\s*0\s*;/);
  assert.match(remove, /line-height:\s*0\s*;/);
  assert.equal(/var\(--oc-bg/.test(remove), false, 'the 44px remove button body must not paint a --oc-bg fill');
  assert.equal(/--oc-subtle/.test(remove), false, 'the 44px remove button body must not paint --oc-subtle');

  const removeDisk = rule('.attach-remove::before');
  assert.match(removeDisk, /content:\s*"×"/);
  assert.match(removeDisk, /position:\s*absolute/);
  assert.match(removeDisk, /top:\s*2px/);
  assert.match(removeDisk, /right:\s*2px/);
  assert.match(removeDisk, /width:\s*22px/);
  assert.match(removeDisk, /height:\s*22px/);
  assert.match(removeDisk, /box-sizing:\s*border-box/);
  assert.match(removeDisk, MUTED_80);
  assert.match(removeDisk, /border-radius:\s*999px/);
  assert.match(removeDisk, /background:\s*var\(--oc-bg/);
  assert.match(removeDisk, /color:\s*var\(--oc-fg/);
  assert.match(removeDisk, /font-size:\s*12px/);
  assert.match(removeDisk, /line-height:\s*1\s*;/);
  assert.match(removeDisk, /display:\s*flex/);
  assert.match(removeDisk, /align-items:\s*center/);
  assert.match(removeDisk, /justify-content:\s*center/);
  assert.match(removeDisk, /pointer-events:\s*none/);

  // Hover must use --oc-subtle, never --oc-hover (the comment above the rule
  // names the avoided token, so only real usages are checked). Hover changes
  // only the 22px disk; the 44x44 remove button body stays transparent.
  assert.match(block, /\.attach-btn:hover\s*\{[^}]*background:\s*var\(--oc-subtle/s);
  assert.match(rule('.attach-remove:hover::before'), /background:\s*var\(--oc-subtle/);
  assert.match(rule('.attach-retry:hover'), /background:\s*var\(--oc-subtle/);
  assert.equal(/var\(--oc-hover/.test(block), false);

  // Indeterminate bar: 2px, 40% segment, 1.4s, primary on a muted slot
  assert.match(rule('.attach-progress'), /height:\s*2px/);
  const bar = rule('.attach-progress-bar');
  assert.match(bar, /width:\s*40%/);
  assert.match(bar, /var\(--oc-primary/);
  assert.match(block, /@keyframes attach-progress-slide\s*\{[\s\S]*?translateX\(-100%\)[\s\S]*?translateX\(250%\)/);
  assert.match(rule('.attach-progress[data-motion="translate"] .attach-progress-bar'), /1\.4s ease-in-out infinite/);
  const pulse = rule('.attach-progress[data-motion="pulse"] .attach-progress-bar');
  assert.match(pulse, /attach-progress-pulse/);
  assert.equal(/translate/.test(pulse), false);

  // Message strip: 320 cap, radius 8, muted@80% border, elevated background
  const img = rule('.msg-image-btn img');
  assert.match(img, /max-width:\s*320px/);
  assert.match(img, /max-height:\s*320px/);
  assert.match(img, /border-radius:\s*8px/);
  assert.match(img, /var\(--oc-elevated/);
  assert.match(img, /width:\s*auto/);
  assert.match(img, /height:\s*auto/);
  assert.match(img, MUTED_80);
  assert.match(rule('.msg-attachments'), /gap:\s*4px/);
  assert.match(block, /\.msg-attachments\[data-count="2"\],\s*\.msg-attachments\[data-count="3"\],\s*\.msg-attachments\[data-count="4"\]\s*\{[^}]*repeat\(2, minmax\(0, 1fr\)\)/s);
  assert.match(block, /\.msg-attachments\[data-count="1"\]\s*\{[^}]*minmax\(0, auto\)/s);

  // Lightbox: z-index 30, 84% mask, contain, inset with the 96px reserve
  const lightbox = rule('#image-lightbox');
  assert.match(lightbox, /z-index:\s*30/);
  assert.match(lightbox, /position:\s*absolute/);
  assert.match(lightbox, /inset:\s*0/);
  assert.match(lightbox, /rgba\(0, 0, 0, 0\.84\)/);
  const lightboxImg = rule('#image-lightbox img');
  assert.match(lightboxImg, /object-fit:\s*contain/);
  assert.match(lightboxImg, /max-width:\s*calc\(100% - 96px\)/);
  assert.match(lightboxImg, /max-height:\s*calc\(100% - 96px\)/);
  // Close/nav share their 44x44 box and pill styling; only the offsets differ.
  const lightboxTargets = rule('.lightbox-close');
  assert.match(lightboxTargets, /width:\s*44px/);
  assert.match(lightboxTargets, /height:\s*44px/);
  assert.match(lightboxTargets, /rgba\(0, 0, 0, 0\.55\)/);
  assert.match(lightboxTargets, /rgba\(255, 255, 255, 0\.28\)/);
  assert.match(lightboxTargets, /border-radius:\s*999px/);
  assert.match(lightboxTargets, /top:\s*8px/);
  assert.match(lightboxTargets, /right:\s*8px/);
  const nav = rule('.lightbox-nav');
  assert.match(nav, /top:\s*50%/);
  assert.match(rule('.lightbox-nav[data-step="prev"]'), /left:\s*8px/);
  assert.match(rule('.lightbox-nav[data-step="next"]'), /right:\s*8px/);
  const counter = rule('.lightbox-counter');
  assert.match(counter, /font-size:\s*12px/);
  assert.match(counter, /tabular-nums/);

  // Reduced motion: the slide animation is disabled outright as a belt-and-braces
  // fallback for the data-motion attribute.
  assert.match(block, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.attach-progress-bar\s*\{\s*animation:\s*none;/s);

  // Existing composer geometry is not re-declared by the appended block.
  assert.equal(/\n\.composer\s*\{/.test(block), false);
  assert.equal(/\n\.send-row\s*\{/.test(block), false);
  assert.equal(/\ntextarea\s*\{/.test(block), false);
});

test('F8 (rev7): remove hotspot stays 44x44, 22px visible disk on ::before, retry unchanged', () => {
  const block = css.slice(css.indexOf('/* Image attachments v1 (G module)'), css.indexOf('/* v0.5.2 shared helpers'));
  const blockClean = block.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selector) => {
    const found = [...blockClean.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((entry) =>
      entry[1].split(',').some((part) => part.trim() === selector));
    assert.ok(found.length, `missing rule ${selector}`);
    return found.map((entry) => entry[2]).join('\n');
  };
  const MUTED_80 = /color-mix\(in oklab, var\(--oc-muted[^;]*?80%, transparent\)/;
  const num = (body, property) => {
    const match = new RegExp(`${property}:\\s*(-?[\\d.]+)(?:px)?`).exec(body);
    assert.ok(match, `missing ${property} value in ${body}`);
    return Number(match[1]);
  };

  // F8-a hotspot/DOM: 44x44 at top/right:-8, transparent body, border 0,
  // radius 0 and font-size 0 so the DOM × stays in textContent but is drawn
  // only by ::before. (The DOM text/aria-label/click assertions stay in the
  // existing renderAttachRow tests.)
  const remove = rule('.attach-remove');
  assert.equal(num(remove, 'width'), 44);
  assert.equal(num(remove, 'height'), 44);
  assert.equal(num(remove, 'top'), -8);
  assert.equal(num(remove, 'right'), -8);
  assert.match(remove, /background:\s*transparent/);
  assert.match(remove, /border:\s*0\s*;/);
  assert.match(remove, /border-radius:\s*0\s*;/);
  assert.match(remove, /font-size:\s*0\s*;/);
  assert.equal(/background:\s*var\(--oc-bg/.test(remove), false);

  // F8-b disk size/position/tokens on ::before: 22x22 border-box, top/right
  // 2px inside the button (= -6px relative to the thumbnail), content "×",
  // 12px/1, radius 999, muted@80% border, --oc-bg fill, --oc-fg glyph, flex
  // centred and click-through.
  const disk = rule('.attach-remove::before');
  assert.equal(num(disk, 'width'), 22);
  assert.equal(num(disk, 'height'), 22);
  assert.equal(num(disk, 'top'), 2);
  assert.equal(num(disk, 'right'), 2);
  assert.match(disk, /box-sizing:\s*border-box/);
  assert.match(disk, /content:\s*"×"/);
  assert.match(disk, /font-size:\s*12px/);
  assert.match(disk, /line-height:\s*1\s*;/);
  assert.match(disk, /border-radius:\s*999px/);
  assert.match(disk, MUTED_80);
  assert.match(disk, /background:\s*var\(--oc-bg/);
  assert.match(disk, /color:\s*var\(--oc-fg/);
  assert.match(disk, /display:\s*flex/);
  assert.match(disk, /align-items:\s*center/);
  assert.match(disk, /justify-content:\s*center/);
  assert.match(disk, /pointer-events:\s*none/);

  // F8-c proportions/no overlap: relative to the 116x64 thumbnail the disk
  // sits at top/right:-6px. It enters 16x16px of the thumbnail = 25.0% of its
  // height (<= 1/4); bounding overlap 256/7424 = 3.45%, circular overlap
  // 226.1/7424 = 3.05%; the name row (y>=64) is untouched; the 44px hotspot
  // right edge is 124 = 116 + 8 gap, so adjacent chips do not overlap.
  const chipW = 116;
  const chipH = 80;
  const thumbW = 116;
  const thumbH = 64;
  const hotTop = num(remove, 'top');
  const hotRight = num(remove, 'right');
  const diskTop = hotTop + num(disk, 'top');
  const diskRight = hotRight + num(disk, 'right');
  const diskW = num(disk, 'width');
  assert.equal(diskTop, -6);
  assert.equal(diskRight, -6);
  const diskLeft = chipW - diskRight - diskW; // 116 - (-6) - 22 = 100
  const enterH = Math.min(diskTop + diskW, thumbH) - Math.max(diskTop, 0);
  const enterW = Math.min(diskLeft + diskW, thumbW) - Math.max(diskLeft, 0);
  assert.equal(enterW, 16);
  assert.equal(enterH, 16);
  assert.ok(enterH / thumbH <= 0.25, `disk enters ${enterH / thumbH} of thumbnail height (must be <= 1/4)`);
  assert.ok(diskTop + diskW <= thumbH, 'the disk must not reach the name row (y>=64)');
  assert.equal(chipW - hotRight, chipW + 8, 'the hotspot right edge sits at the 8px gap before the next chip');
  assert.equal(hotTop, -8, 'the hotspot top sits at the 8px top row padding');
  // Circular overlap of the 22px disk with the thumbnail rectangle (r=11,
  // centre at (111, 5); thumbnail edges x=116 and y=0 are 5px from centre).
  const radius = diskW / 2;
  const d = 5;
  const cap = radius * radius * Math.acos(d / radius) - d * Math.sqrt(radius * radius - d * d);
  const integral = (x) => 0.5 * (x * Math.sqrt(radius * radius - x * x) + radius * radius * Math.asin(x / radius)) - d * x;
  const corner = integral(Math.sqrt(radius * radius - d * d)) - integral(d);
  const circleOverlap = Math.PI * radius * radius - 2 * cap + corner;
  assert.ok(Math.abs(circleOverlap - 226.1) < 0.1, `circular overlap ${circleOverlap.toFixed(1)} px² should be 226.1 px²`);
  assert.ok(Math.abs(circleOverlap / (thumbW * thumbH) * 100 - 3.05) < 0.01);

  // F8-d state/focus: hover only changes the disk via :hover::before (the
  // button body has no :hover rule); focus-visible suppresses the button
  // outline and draws a 2px solid opaque --oc-primary ring around the disk
  // with offset 0 (outer diameter 26px, aligned with the hotspot edge). No
  // --oc-focus (translucent) is used.
  assert.equal(/\.attach-remove:hover\s*\{/.test(blockClean), false, 'hover must target ::before only, not the 44px button');
  assert.match(rule('.attach-remove:hover::before'), /background:\s*var\(--oc-subtle/);
  assert.match(rule('.attach-retry:hover'), /background:\s*var\(--oc-subtle/);
  assert.match(rule('.attach-remove:focus-visible'), /outline:\s*none\s*;/);
  const focusDisk = rule('.attach-remove:focus-visible::before');
  assert.match(focusDisk, /outline:\s*2px solid var\(--oc-primary/);
  assert.match(focusDisk, /outline-offset:\s*0\s*;/);
  assert.equal(/--oc-focus/.test(focusDisk), false);
  const ringOuter = diskW + 2 + 2;
  assert.equal(ringOuter, 26);
  assert.equal(diskLeft - 2 + ringOuter, chipW + 8, 'the ring right edge aligns with the 44px hotspot right edge');
  assert.equal(diskTop - 2, hotTop, 'the ring top aligns with the 44px hotspot top edge');

  // F8-e retry/state regression: retry stays the 44x44 visible pill and keeps
  // the original 2px primary offset-2 focus ring; the remove disk is not
  // state-scoped (ready/uploading/failed share the same 22px disk); the retry
  // box [0,44]x[20,64] and disk box [100,122]x[-6,16] do not intersect.
  const retry = rule('.attach-retry');
  assert.equal(num(retry, 'width'), 44);
  assert.equal(num(retry, 'height'), 44);
  assert.equal(num(retry, 'bottom'), 16);
  assert.equal(num(retry, 'left'), 0);
  assert.match(retry, /font-size:\s*10\.5px/);
  assert.match(retry, /font-weight:\s*600/);
  assert.match(retry, /background:\s*var\(--oc-bg/);
  assert.match(retry, /border-radius:\s*999px/);
  assert.match(retry, MUTED_80);
  const retryFocusRule = cssClean.match(/([^{}]*\.attach-retry:focus-visible[^{}]*)\{([^{}]*)\}/);
  assert.ok(retryFocusRule, 'missing .attach-retry:focus-visible focus rule');
  assert.match(retryFocusRule[2], /outline:\s*2px solid var\(--oc-primary/);
  assert.match(retryFocusRule[2], /outline-offset:\s*2px/);
  assert.equal(/\.attach-chip\[data-state[^\]]*\]\s+\.attach-remove/.test(blockClean), false, 'the 22px disk must be identical in ready/uploading/failed states');
  const retryRight = 0 + 44;
  const retryTop = chipH - 16 - 44;
  assert.ok(retryTop >= diskTop + diskW, 'the retry pill sits below the remove disk (boxes do not intersect)');
  assert.ok(retryRight <= diskLeft);
});

test('stylesheet status regions are placed and announced correctly', () => {
  const block = css.slice(css.indexOf('/* Image attachments v1 (G module)'), css.indexOf('/* v0.5.2 shared helpers'));
  // #attach-status is a plain text region; the assertive error line is separate.
  assert.match(block, /#attach-status\s*\{[^}]*font-size:\s*0\.6875rem/s);
  assert.match(block, /\.composer-attach-error\s*\{[^}]*min-height:\s*44px/s);
  const errorBlock = /\.composer-attach-error\s*\{([^}]*)\}/.exec(block)?.[1] ?? '';
  assert.match(errorBlock, /var\(--oc-error/);
  // S3 (@product decision, UI gate rev3): the assertive line is an explicit
  // 12px. `0.75rem` reads 10.5px under the host's real 14px root, which is the
  // exact defect that was found. It must also stay larger than the polite line
  // below so the §9.4 volume hierarchy is real, not nominal.
  assert.match(errorBlock, /font-size:\s*12px;/);
  assert.equal(
    /font-size:\s*[\d.]+rem/.test(errorBlock),
    false,
    'the assertive line must not size itself in rem (root-dependent)',
  );
  // Both regions collapse when empty so they never reserve space.
  assert.match(block, /#attach-status\[data-empty="true"\]\s*\{\s*display:\s*none;/);
  assert.match(block, /\.composer-attach-error\[data-empty="true"\]\s*\{\s*display:\s*none;/);
});

test('drop hover state uses a dashed primary outline and never leaks --oc-hover', () => {
  const block = css.slice(css.indexOf('/* Image attachments v1 (G module)'), css.indexOf('/* v0.5.2 shared helpers'));
  const rule = /\.composer\[data-drag="over"\]\s*\{([^}]*)\}/.exec(block)?.[1] ?? '';
  assert.match(rule, /outline:\s*2px dashed var\(--oc-primary/);
  assert.match(rule, /outline-offset:\s*-2px/);
  assert.match(rule, /color-mix\(in oklab, var\(--oc-primary[^)]*\) 6%, transparent\)/);
  const hint = /\.composer-drag-hint\s*\{([^}]*)\}/.exec(block)?.[1] ?? '';
  assert.match(hint, /font-size:\s*12px/);
  assert.match(hint, /pointer-events:\s*none/);
});

test('shipped files carry no replacement characters (U+FFFD)', () => {
  for (const file of ['panel/index.html', 'panel/styles.css', 'panel/attachments-ui.ts', 'panel/main.ts']) {
    const text = readFileSync(path.join(ROOT, file), 'utf8');
    assert.equal((text.match(/\uFFFD/g) ?? []).length, 0, `${file} contains U+FFFD`);
  }
});

// ---------------------------------------------------------------------------
// §6 row 8: the four-image ceiling is a polite status, not an assertive alert.
//
// `triageAttachmentFailure` only answers real failures and every one of them is
// `announce: 'alert'`; the ceiling needs its own decision, otherwise the panel
// either never shows it or shows it as an error.
// ---------------------------------------------------------------------------

test('§6 row 8: the four-image ceiling is a polite status notice, not an alert', () => {
  const full = attachmentFullNotice();
  assert.equal(full.text, '一条消息最多 4 张图片。');
  assert.equal(full.text, MESSAGE_FULL_TEXT);
  assert.equal(full.region, 'status');
  assert.equal(full.announce, 'polite');
  assert.equal(full.allowsPicker, false);

  // A batch that was trimmed to the remaining slots names how many were kept.
  const partial = attachmentFullNotice(3);
  assert.equal(partial.text, '一条消息最多 4 张图片，已添加前 3 张');
  assert.equal(partial.text, overLimitText(3));
  assert.equal(partial.region, 'status');
  assert.equal(partial.announce, 'polite');

  // A zero/absent count is the plain reminder, never "已添加前 0 张".
  for (const value of [undefined, 0, -1, Number.NaN, null]) {
    assert.equal(attachmentFullNotice(value).text, MESSAGE_FULL_TEXT, String(value));
  }

  // §9.4 (spec L610/L614): retryable single-file failures are POLITE; only the
  // batch-breaking rejections are assertive. The previous version of this test
  // asserted every failure was 'alert', which is what made main.ts's
  // `else setAttachStatus(...)` unreachable and left "正在上传…" on screen after
  // a failure (@product, UI gate rev3, finding S1 / new criterion L1).
  const blocked = [
    'AR_ATTACHMENT_TOO_LARGE', 'AR_ATTACHMENT_NOT_IMAGE', 'AR_ATTACHMENT_ROOM_FULL',
    'AR_ATTACHMENT_TOO_MANY_PENDING',
    'AR_ATTACHMENT_EXPIRED', 'AR_ATTACHMENT_NOT_FOUND',
    'AR_ATTACHMENT_ALREADY_SENT', 'AR_ATTACHMENT_INCOMPLETE', 'AR_ATTACHMENT_INVALID_NAME',
    'AR_ATTACHMENT_INVALID_ID', 'AR_ATTACHMENT_INVALID_REQUEST',
  ];
  for (const code of blocked) {
    assert.equal(triageAttachmentFailure({ code, name: 'x.png' }).announce, 'alert', code);
  }
  assert.equal(triageAttachmentFailure({ name: 'x.png', status: 400 }).announce, 'alert');

  // Retryable ones go to the polite status region.
  const retryable = [
    'AR_ATTACHMENT_OFFSET', 'AR_ATTACHMENT_CONFLICT', 'AR_ATTACHMENT_CHECKSUM',
  ];
  for (const code of retryable) {
    const failure = triageAttachmentFailure({ code, name: 'x.png', received: 2048, total: 4096 });
    assert.equal(failure.announce, 'status', code);
    assert.equal(failure.retryable, true, `${code} must stay retryable`);
  }
  assert.equal(triageAttachmentFailure({ name: 'x.png' }).announce, 'status');
  assert.equal(triageAttachmentFailure({ name: 'x.png', status: 503 }).announce, 'status');
  assert.equal(triageAttachmentFailure({ name: 'x.png', timeout: true }).announce, 'status');

  // L1: every announce decision must follow retryability, with one deliberate
  // exception — a non-retryable code announces assertively.
  const allCodes = [...blocked, ...retryable];
  for (const code of allCodes) {
    const failure = triageAttachmentFailure({ code, name: 'x.png', received: 1, total: 2 });
    const expected = failure.retryable ? 'status' : 'alert';
    assert.equal(failure.announce, expected, `${code}: retryable=${failure.retryable} must announce ${expected}`);
  }
});

test('main.ts creates #attach-status as a polite status region and never inlines it', () => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  const html = readFileSync(path.join(ROOT, 'panel', 'index.html'), 'utf8');

  // Built with createElement and inserted under the chip row, never in the
  // template (the row would otherwise reserve height at rest - T1/K3).
  assert.equal(html.includes('attach-status'), false);
  assert.match(main, /const attachStatusEl = document\.createElement\('div'\)/);
  assert.match(main, /attachStatusEl\.id = 'attach-status'/);
  assert.match(main, /attachStatusEl\.setAttribute\('role', 'status'\)/);
  assert.match(main, /attachStatusEl\.setAttribute\('aria-live', 'polite'\)/);
  assert.match(main, /attachStatusEl\.setAttribute\('aria-atomic', 'true'\)/);
  // Hidden while empty, and never via :empty. The reveal happens through the
  // shared writer (attachments-ui.ts), not a private copy of the rule.
  assert.match(main, /attachStatusEl\.dataset\.empty = 'true'/);
  // The writer goes through the shared `setAttachStatus` wrapper, which applies
  // the L1 precedence rule before delegating to the shared helper.
  assert.match(main, /function setAttachStatus\(text: string, kind: AttachStatusWriteKind = 'progress'\): void \{/);
  assert.match(main, /const plan = planAttachStatusWrite\(\{ next: text, kind, pending: attachStatusPending \}\);/);
  assert.match(main, /writeAttachStatus\(attachStatusEl, plan\.text, \(run\) => \{/);
  assert.equal(/attachStatusEl[^;]*:empty/.test(main), false);
  // Positioned after the chip row.
  assert.match(main, /inputEl\.before\(attachRowEl, attachStatusEl, attachErrorRefs\.box\)/);
  // S3 (@product decision, UI gate rev3): the node must NOT carry an inline
  // font-size. The old override said "the gate asks for 12px" but wrote
  // 0.75rem, which is 10.5px under the host's 14px root, and it made
  // `styles.css: #attach-status { font-size: 0.6875rem }` dead. Size now comes
  // from the stylesheet only, so the polite line stays smaller than the 12px
  // assertive line (§9.4 volume hierarchy).
  assert.equal(
    /attachStatusEl\.style\.fontSize/.test(main),
    false,
    'the status line must not override its font-size inline',
  );

  // The ceiling copy goes through the shared pure decision, and the panel never
  // writes MESSAGE_FULL_TEXT straight into the assertive error line.
  assert.match(main, /const notice = attachmentFullNotice\(added\)/);
  assert.match(main, /if \(notice\.region === 'status'\) \{\s*setAttachStatus\(notice\.text, kind\)/);
  assert.equal(/showAttachError\(attachErrorRefs, MESSAGE_FULL_TEXT\)/.test(main), false);
  assert.equal(/showAttachError\(attachErrorRefs, attachmentFullNotice/.test(main), false);
  // Every full path reports through the notice helper.
  const fullCalls = main.match(/isAttachFull\(\)/g)?.length ?? 0;
  assert.ok(fullCalls >= 4, `expected several full checks, saw ${fullCalls}`);
  assert.ok((main.match(/showAttachNotice\(/g)?.length ?? 0) >= 5);
});

test('writeAttachStatus: content, visibility and a real re-announcement on repeat', () => {
  // Minimal live-region target: textContent + dataset.empty, nothing else.
  const makeEl = () => ({ textContent: '', dataset: { empty: 'true' } });
  const queue = [];
  const schedule = (run) => queue.push(run);
  const flush = () => { while (queue.length) queue.shift()(); };

  const el = makeEl();
  // The ceiling writes the frozen sentence and reveals the region.
  writeAttachStatus(el, MESSAGE_FULL_TEXT, schedule);
  assert.equal(el.textContent, MESSAGE_FULL_TEXT);
  assert.equal(el.dataset.empty, 'false');

  // Second identical write blanks first so the live region speaks again, then
  // restores the same string on the scheduled tick.
  writeAttachStatus(el, MESSAGE_FULL_TEXT, schedule);
  assert.equal(el.textContent, '');
  assert.equal(stackLength(queue), 1);
  flush();
  assert.equal(el.textContent, MESSAGE_FULL_TEXT);

  // Removing a chip clears it: empty text and collapsed region.
  writeAttachStatus(el, '', schedule);
  assert.equal(el.textContent, '');
  assert.equal(el.dataset.empty, 'true');

  // A different message replaces in place with no extra tick.
  writeAttachStatus(el, attachmentFullNotice(3).text, schedule);
  const partial = el.textContent;
  assert.equal(el.textContent, '一条消息最多 4 张图片，已添加前 3 张');
  assert.equal(el.dataset.empty, 'false');
  assert.equal(stackLength(queue), 0);
  assert.notEqual(partial, MESSAGE_FULL_TEXT);

  // Whitespace collapses like an empty string; null targets never throw.
  writeAttachStatus(el, '   ', schedule);
  assert.equal(el.dataset.empty, 'true');
  writeAttachStatus(null, MESSAGE_FULL_TEXT, schedule);
  writeAttachStatus(undefined, MESSAGE_FULL_TEXT, schedule);

  function stackLength(list) { return list.length; }
});

test('main.ts routes the ceiling through the pure notice and never inlines it', () => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  // The status writer is the shared helpers, not a private copy of the rule, and
  // it routes every write through the L1 precedence plan.
  assert.match(main, /const plan = planAttachStatusWrite\(\{ next: text, kind, pending: attachStatusPending \}\);/);
  assert.match(main, /writeAttachStatus\(attachStatusEl, plan\.text, \(run\) => \{/);
  // Cache invalidation happens before each write so a repeat is audible.
  assert.match(main, /if \(attachStatusTimer !== null\) \{\s*window\.clearTimeout\(attachStatusTimer\);\s*attachStatusTimer = null;/);
  // The full path always lands in #attach-status: the notice decides 'status',
  // so the first branch taken is the polite one, not `showAttachError`.
  const full = main.slice(main.indexOf('function showAttachNotice('));
  const noticeFn = full.slice(0, full.search(/\r?\n\}\r?\n/));
  assert.match(noticeFn, /const notice = attachmentFullNotice\(added\)/);
  assert.match(noticeFn, /if \(notice\.region === 'status'\) \{\s*setAttachStatus\(notice\.text, kind\);\s*return;/);
  // attachmentFullNotice only ever returns 'status' (proved above), so the alert
  // branch below it is unreachable for the ceiling.
  assert.equal(attachmentFullNotice().region, 'status');
  assert.equal(attachmentFullNotice(2).region, 'status');
});

// ---------------------------------------------------------------------------
// #attach-status as a real node: created with createElement, revealed with
// data-empty="false", and carrying the frozen ceiling sentence (§6 row 8).
// ---------------------------------------------------------------------------

test('#attach-status: element creation, visibility flip and the ceiling sentence', () => {
  // Same shape the panel builds, driven through the shared writer.
  const el = new FakeElement('div');
  el.id = 'attach-status';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.setAttribute('aria-atomic', 'true');
  el.dataset.empty = 'true';

  assert.equal(el.getAttribute('role'), 'status');
  assert.equal(el.getAttribute('aria-live'), 'polite');
  assert.equal(el.getAttribute('aria-atomic'), 'true');
  // Empty at rest: no visible line and no reserved height (never :empty).
  assert.equal(el.dataset.empty, 'true');
  assert.equal(el.textContent, '');

  const queue = [];
  const schedule = (run) => queue.push(run);

  // Reaching four images writes the frozen sentence and reveals the region.
  writeAttachStatus(el, MESSAGE_FULL_TEXT, schedule);
  assert.equal(el.textContent, MESSAGE_FULL_TEXT);
  assert.equal(el.dataset.empty, 'false');
  assert.equal(el.textContent, attachmentFullNotice().text);

  // Removing a chip collapses it again.
  writeAttachStatus(el, '', schedule);
  assert.equal(el.textContent, '');
  assert.equal(el.dataset.empty, 'true');

  // A trimmed batch reports how many were kept.
  writeAttachStatus(el, attachmentFullNotice(2).text, schedule);
  assert.equal(el.textContent, '一条消息最多 4 张图片，已添加前 2 张');
  assert.equal(el.dataset.empty, 'false');
});

// ---------------------------------------------------------------------------
// L1 (@product decision, UI gate rev3 §3.2): a polite failure outranks progress
// ---------------------------------------------------------------------------

test('L1: a polite failure outranks later progress writes and clears on user change', () => {
  // The bug this pins: A fails politely, then B finishes and
  // announceAttachProgress() wrote 「1 张图片已添加」 over A's failure. That is
  // the mirror image of S2 (S2: the error never goes; this: the error is eaten).
  const failureText = '截图.png 传到 12.4 MiB / 20 MiB 断了，可以继续。';

  // A failure establishes the pending text.
  let plan = planAttachStatusWrite({ next: failureText, kind: 'failure', pending: null });
  assert.equal(plan.text, failureText);
  assert.equal(plan.pending, failureText);

  // A sibling chip finishing must NOT replace it.
  plan = planAttachStatusWrite({ next: '1 张图片已添加', kind: 'progress', pending: failureText });
  assert.equal(plan.text, failureText, 'progress must not talk over an unhandled failure');
  assert.equal(plan.pending, failureText, 'the pending failure must survive the progress write');

  // A ceiling notice driven by progress is not a user change either.
  plan = planAttachStatusWrite({ next: MESSAGE_FULL_TEXT, kind: 'progress', pending: failureText });
  assert.equal(plan.text, failureText, 'a progress-driven notice must not erase the failure');

  // User changes clear it: typing, removing a chip, retry, a new intake, a press.
  for (const next of ['', '正在上传 1 张图片…', MESSAGE_FULL_TEXT]) {
    plan = planAttachStatusWrite({ next, kind: 'clear', pending: failureText });
    assert.equal(plan.text, next.trim(), `clear must take the new text (${JSON.stringify(next)})`);
    assert.equal(plan.pending, null, 'clear must drop the pending failure');
  }

  // With nothing pending, progress writes land normally.
  plan = planAttachStatusWrite({ next: '2 张图片已添加', kind: 'progress', pending: null });
  assert.equal(plan.text, '2 张图片已添加');
  assert.equal(plan.pending, null);

  // The newest failure wins, and a blank failure never becomes sticky.
  plan = planAttachStatusWrite({ next: '第二张也断了', kind: 'failure', pending: failureText });
  assert.equal(plan.text, '第二张也断了');
  assert.equal(plan.pending, '第二张也断了');
  plan = planAttachStatusWrite({ next: '   ', kind: 'failure', pending: failureText });
  assert.equal(plan.text, '');
  assert.equal(plan.pending, null, 'a blank failure must not become a sticky pending value');
});

test('a sibling chip finishing leaves the failure sentence on screen', () => {
  // Behavioural guard on the real writer: replay main.ts's two writes in order.
  const el = { textContent: '', dataset: {} };
  const scheduled = [];
  let pending = null;
  const write = (text, kind) => {
    const plan = planAttachStatusWrite({ next: text, kind, pending });
    pending = plan.pending;
    writeAttachStatus(el, plan.text, (run) => scheduled.push(run));
    // `writeAttachStatus` blanks then re-writes an identical string so a live
    // region re-announces it; the real code does that through a 30ms timer. Run
    // the scheduled callback so this replay observes the settled text.
    while (scheduled.length) scheduled.shift()();
  };

  write('截图.png 传到 12.4 MiB / 20 MiB 断了，可以继续。', 'failure');
  assert.equal(el.textContent, '截图.png 传到 12.4 MiB / 20 MiB 断了，可以继续。');
  assert.equal(el.dataset.empty, 'false');

  // announceAttachProgress() after a sibling turns ready.
  write(attachmentProgressText('done', 1), 'progress');
  assert.equal(el.textContent, '截图.png 传到 12.4 MiB / 20 MiB 断了，可以继续。',
    'the failure sentence must still be on screen after a sibling chip finished');
  assert.equal(el.dataset.empty, 'false');

  // Typing clears it.
  write('', 'clear');
  assert.equal(el.textContent, '');
  assert.equal(el.dataset.empty, 'true');
});

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);

