import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { transformSync } from 'esbuild';

import {
  attachMemberStripPan,
  computeDragScroll,
  computeRevealScrollLeft,
  computeWheelPan,
  shouldSuppressStripClick,
  wheelPanDelta,
} from '../panel/member-strip.ts';
import {
  applyMentionTrigger,
  buildMentionCandidates,
  computeMentionPopupPlacement,
  decideMentionKey,
  filterMentionCandidates,
  findMentionTrigger,
  humanMentionHandle,
  insertMentionText,
  mentionCandidateAriaLabel,
  moveMentionActiveIndex,
  normalizeMentionHandle,
} from '../panel/composer-mentions.ts';
import { memberRole, memberRoleLabel } from '../panel/status.ts';
import {
  LEAD_CHATS_PROJECT_ID,
  LEAD_CHATS_PROJECT_NAME,
  leadAutoHandle,
  leadSessionMatchesQuery,
  leadTitleForId,
  mergeLeadSessions,
} from '../panel/lead-sessions.ts';
import {
  DUE_DAY_MS,
  DUE_ERROR_TEXT,
  MAX_DUE_AT,
  MIN_DUE_AT,
  buildLocalDue,
  deriveDueState,
  dueErrorText,
  dueInputValue,
  dueNonZeroHint,
  formatDueAt,
  matchesDueFilter,
} from '../panel/due-time.ts';
import {
  BULK_ERROR_TEXT,
  DOC_BULK_LIMIT,
  DOC_BULK_PREVIEW_LIMIT,
  bulkPreview,
  classifyBulkDeleteFailure,
  computeDocCounts,
  docIsArchived,
  docTitleMatches,
  filterDocs,
  preserveArchivedSelection,
  selectFirstArchived,
} from '../panel/doc-controls.ts';
import {
  OLD_HUB_DUE_MESSAGE,
  OLD_NODE_DUE_MESSAGE,
  TICKET_DUE_CAPABILITY,
  hasHubCapability,
  nodeIsOnline,
  parseSemver,
  remoteDueGate,
  semverAtLeast,
} from '../panel/remote-support.ts';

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

class FakeClassList {
  constructor() {
    this.names = new Set();
  }

  add(...names) {
    for (const name of names) if (name) this.names.add(name);
  }

  remove(...names) {
    for (const name of names) this.names.delete(name);
  }

  contains(name) {
    return this.names.has(name);
  }
}

function makeEvent(props = {}) {
  return {
    cancelable: true,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
    ...props,
  };
}

class FakeStrip {
  constructor({ rect = { left: 0, right: 300, top: 10, bottom: 62 }, scrollWidth = 1000, clientWidth = 300 } = {}) {
    this.listeners = new Map();
    this.classList = new FakeClassList();
    this.rect = rect;
    this.scrollLeft = 0;
    this.scrollWidth = scrollWidth;
    this.clientWidth = clientWidth;
    this.captured = [];
  }

  addEventListener(type, listener, options = {}) {
    const list = this.listeners.get(type) ?? [];
    list.push({ listener, capture: options === true || options?.capture === true, options });
    this.listeners.set(type, list);
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter((entry) => entry.listener !== listener));
  }

  dispatch(type, event) {
    const list = this.listeners.get(type) ?? [];
    if (event.target === undefined) event.target = this;
    for (const entry of list) entry.listener(event);
    return event;
  }

  getBoundingClientRect() {
    return { ...this.rect, width: this.rect.right - this.rect.left, height: this.rect.bottom - this.rect.top };
  }

  setPointerCapture(pointerId) {
    this.captured.push(['set', pointerId]);
  }

  releasePointerCapture(pointerId) {
    this.captured.push(['release', pointerId]);
  }
}

function makeChip(strip, offsetLeft, width = 120) {
  const chip = {
    offsetLeft,
    width,
    closest(selector) {
      return selector === '.status-chip' ? chip : null;
    },
    getBoundingClientRect() {
      const left = offsetLeft - strip.scrollLeft;
      return { left, right: left + width, width, height: 44 };
    },
  };
  return chip;
}

// ---------------------------------------------------------------------------
// #43 Member strip panning helpers
// ---------------------------------------------------------------------------

test('wheel-to-horizontal: vertical wheel scrolls right, trackpad horizontal delta is kept', () => {
  const base = { scrollLeft: 0, scrollWidth: 1000, clientWidth: 300 };
  const vertical = computeWheelPan(base, 0, 120, 0);
  assert.deepEqual(
    { scrollLeft: vertical.scrollLeft, handled: vertical.handled, atEdge: vertical.atEdge },
    { scrollLeft: 120, handled: true, atEdge: false },
  );
  const horizontal = computeWheelPan(base, -45, 10, 0);
  assert.equal(horizontal.scrollLeft, 0);
  assert.equal(horizontal.handled, false);
  const trackpad = computeWheelPan({ ...base, scrollLeft: 200 }, 60, 0, 0);
  assert.equal(trackpad.scrollLeft, 260);
  assert.equal(trackpad.handled, true);
  assert.equal(wheelPanDelta(0, 3, 1, 300), 48);
  assert.equal(wheelPanDelta(0, 1, 2, 300), 300);
  assert.equal(wheelPanDelta(0, 120, 0, 300), 120);
});

test('wheel-to-horizontal: edges and ctrl/zoom/no-overflow release the gesture without preventDefault', () => {
  const maxed = { scrollLeft: 700, scrollWidth: 1000, clientWidth: 300 };
  const atRight = computeWheelPan(maxed, 0, 120, 0);
  assert.equal(atRight.scrollLeft, 700);
  assert.equal(atRight.handled, false);
  assert.equal(atRight.atEdge, true);

  const atLeft = computeWheelPan({ scrollLeft: 0, scrollWidth: 1000, clientWidth: 300 }, 0, -120, 0);
  assert.equal(atLeft.scrollLeft, 0);
  assert.equal(atLeft.handled, false);
  assert.equal(atLeft.atEdge, true);

  const zoom = computeWheelPan({ scrollLeft: 100, scrollWidth: 1000, clientWidth: 300 }, 0, 120, 0, { ctrlKey: true });
  assert.equal(zoom.handled, false);
  assert.equal(zoom.scrollLeft, 100);

  const noOverflow = computeWheelPan({ scrollLeft: 0, scrollWidth: 300, clientWidth: 300 }, 0, 120, 0);
  assert.equal(noOverflow.handled, false);
});

test('drag panning math is clamped and click suppression uses the 8px / 4px thresholds', () => {
  const metrics = { scrollWidth: 1000, clientWidth: 300 };
  assert.equal(computeDragScroll(100, 300, 200, metrics), 200);
  assert.equal(computeDragScroll(0, 300, 400, metrics), 0);
  assert.equal(computeDragScroll(650, 300, 0, metrics), 700);

  const start = { x: 300, y: 20, scrollLeft: 100 };
  assert.equal(shouldSuppressStripClick(start, { clientX: 304, clientY: 22 }, 100), false);
  assert.equal(shouldSuppressStripClick(start, { clientX: 310, clientY: 20 }, 100), true);
  assert.equal(shouldSuppressStripClick(start, { clientX: 300, clientY: 30 }, 100), true);
  assert.equal(shouldSuppressStripClick(start, { clientX: 300, clientY: 20 }, 105), true);
  assert.equal(shouldSuppressStripClick(start, { clientX: 300, clientY: 20 }, 102), false);
});

test('reveal math scrolls offscreen chips into view without touching page scroll', () => {
  assert.equal(
    computeRevealScrollLeft(0, 0, 300, 500, 600, { maxScroll: 700 }),
    324,
  );
  assert.equal(
    computeRevealScrollLeft(300, 0, 300, -250, -150, { maxScroll: 700 }),
    42,
  );
  assert.equal(
    computeRevealScrollLeft(200, 0, 300, 220, 270, { maxScroll: 700 }),
    200,
  );
  assert.equal(
    computeRevealScrollLeft(0, 0, 300, 950, 1100, { maxScroll: 700 }),
    700,
  );
});

test('attached strip: wheel mutates scrollLeft mid-track and releases at the right edge', () => {
  const strip = new FakeStrip();
  let scrollCallbacks = 0;
  attachMemberStripPan(strip, { onScroll: () => { scrollCallbacks += 1; } });
  const mid = strip.dispatch('wheel', makeEvent({ deltaY: 100, deltaX: 0, deltaMode: 0, ctrlKey: false }));
  assert.equal(strip.scrollLeft, 100);
  assert.equal(mid.defaultPrevented, true);
  assert.equal(scrollCallbacks, 1);

  strip.scrollLeft = 700;
  const edge = strip.dispatch('wheel', makeEvent({ deltaY: 100, deltaX: 0, deltaMode: 0, ctrlKey: false }));
  assert.equal(strip.scrollLeft, 700);
  assert.equal(edge.defaultPrevented, false);
  assert.equal(scrollCallbacks, 1);
});

test('attached strip: mouse drag pans and suppresses the trailing click; touch keeps native pan-x', () => {
  const strip = new FakeStrip();
  attachMemberStripPan(strip);
  strip.dispatch('pointerdown', makeEvent({ pointerType: 'mouse', button: 0, pointerId: 1, clientX: 280, clientY: 20 }));
  const move = strip.dispatch('pointermove', makeEvent({ pointerType: 'mouse', pointerId: 1, clientX: 180, clientY: 20, cancelable: true }));
  assert.equal(strip.scrollLeft, 100);
  assert.equal(move.defaultPrevented, true);
  assert.equal(strip.classList.contains('is-dragging'), true);
  strip.dispatch('pointerup', makeEvent({ pointerType: 'mouse', pointerId: 1, clientX: 180, clientY: 20 }));
  assert.equal(strip.classList.contains('is-dragging'), false);
  const suppressed = strip.dispatch('click', makeEvent({ clientX: 180, clientY: 20 }));
  assert.equal(suppressed.defaultPrevented, true);
  assert.equal(suppressed.propagationStopped, true);

  // A plain press/release without movement still reaches the @ button.
  const plainDown = makeEvent({ pointerType: 'mouse', button: 0, pointerId: 2, clientX: 120, clientY: 20 });
  strip.dispatch('pointerdown', plainDown);
  strip.dispatch('pointerup', makeEvent({ pointerType: 'mouse', pointerId: 2, clientX: 120, clientY: 20 }));
  const plainClick = strip.dispatch('click', makeEvent({ clientX: 120, clientY: 20 }));
  assert.equal(plainClick.defaultPrevented, false);

  // Touch pointer events do not pan: the browser keeps native touch scrolling.
  strip.scrollLeft = 0;
  strip.dispatch('pointerdown', makeEvent({ pointerType: 'touch', button: 0, pointerId: 3, clientX: 200, clientY: 20 }));
  strip.dispatch('pointermove', makeEvent({ pointerType: 'touch', pointerId: 3, clientX: 40, clientY: 20, cancelable: true }));
  assert.equal(strip.scrollLeft, 0);
  strip.dispatch('pointerup', makeEvent({ pointerType: 'touch', pointerId: 3, clientX: 40, clientY: 20 }));
});

test('attached strip: focusin reveals an offscreen member and keeps width/scroll bounds', () => {
  const strip = new FakeStrip();
  let callbacks = 0;
  attachMemberStripPan(strip, { onScroll: () => { callbacks += 1; } });
  const chip = makeChip(strip, 500, 120);
  strip.dispatch('focusin', makeEvent({ target: chip }));
  assert.equal(strip.scrollLeft, 344);
  assert.equal(callbacks, 1);
  const rect = chip.getBoundingClientRect();
  assert.ok(rect.left >= 8 && rect.right <= 300 - 24 + 0.01);

  // Already visible: no scroll mutation.
  const before = strip.scrollLeft;
  const visibleChip = makeChip(strip, 500, 120);
  strip.dispatch('focusin', makeEvent({ target: visibleChip }));
  assert.equal(strip.scrollLeft, before);

  // Left offscreen reveals backwards.
  strip.scrollLeft = 500;
  const leftChip = makeChip(strip, 100, 80);
  strip.dispatch('focusin', makeEvent({ target: leftChip }));
  assert.ok(strip.scrollLeft < 500);
});

test('#43 CSS keeps the 52px strip, native pan-x, drag state and right-edge fade', () => {
  const css = readFileSync(path.join(ROOT, 'panel', 'styles.css'), 'utf8');
  const block = css.slice(css.indexOf('.members {'), css.indexOf('.status-chip {'));
  assert.match(block, /height:\s*52px/);
  assert.match(block, /touch-action:\s*pan-x/);
  assert.match(block, /\.members\.is-dragging/);
  assert.match(block, /\.members\.has-more-right/);
  assert.match(css, /\.members\.is-dragging\s*\{[^}]*scroll-snap-type:\s*none/s);
});

// ---------------------------------------------------------------------------
// #44 Composer @mention autocomplete helpers
// ---------------------------------------------------------------------------

const members = [
  { handle: 'dev', title: '开发 · dev', role: '负责人' },
  { handle: 'product', title: '产品负责人 · product', role: '成员' },
  { handle: 'qa', title: '测试 · qa', role: '成员' },
];

test('candidates: room members with title/role plus a clearly marked human @user alias', () => {
  const list = buildMentionCandidates(members);
  assert.deepEqual(list.map((entry) => entry.handle), ['dev', 'product', 'qa', 'user']);
  assert.equal(list[0].kind, 'member');
  assert.equal(list[0].role, '负责人');
  assert.equal(list[0].title, '开发 · dev');
  const human = list[3];
  assert.equal(human.kind, 'human');
  assert.equal(human.role, '人类');
  assert.match(human.title, /人类/);
  assert.match(mentionCandidateAriaLabel(human), /@user，人类/);

  // An owned alias is skipped; the next free alias becomes the human option.
  assert.equal(humanMentionHandle(['dev', 'user']), 'you');
  assert.equal(humanMentionHandle(['dev', 'user', 'you', 'human']), null);
  const noHuman = buildMentionCandidates(
    [{ handle: 'user', title: 'real user' }, { handle: 'USER' }, { handle: '@Dev', title: 'dup' }],
    { includeHuman: false },
  );
  assert.deepEqual(noHuman.map((entry) => entry.handle), ['user', 'dev']);
  assert.equal(noHuman.some((entry) => entry.kind === 'human'), false);
  assert.equal(buildMentionCandidates([{ handle: 'user' }])[1].handle, 'you');
  assert.equal(normalizeMentionHandle(' @Dev '), 'dev');
});

test('filtering is case-insensitive over handle/title and ranks handle prefix first', () => {
  const list = buildMentionCandidates(members);
  assert.deepEqual(filterMentionCandidates(list, '').map((entry) => entry.handle), ['dev', 'product', 'qa', 'user']);
  assert.deepEqual(filterMentionCandidates(list, 'DE').map((entry) => entry.handle), ['dev']);
  assert.deepEqual(filterMentionCandidates(list, '@prod').map((entry) => entry.handle), ['product']);
  assert.deepEqual(filterMentionCandidates(list, '产品').map((entry) => entry.handle), ['product']);
  assert.deepEqual(filterMentionCandidates(list, '测试').map((entry) => entry.handle), ['qa']);
  assert.deepEqual(filterMentionCandidates(list, 'user').map((entry) => entry.handle), ['user']);
  assert.deepEqual(filterMentionCandidates(list, 'zzzz'), []);

  const ranked = buildMentionCandidates([
    { handle: 'dev-ops', title: '运维' },
    { handle: 'dev', title: '开发' },
    { handle: 'adev', title: 'x' },
    { handle: 'other', title: 'dev helper' },
  ]);
  assert.deepEqual(filterMentionCandidates(ranked, 'dev').map((entry) => entry.handle), ['dev', 'dev-ops', 'adev', 'other']);

  // Metadata such as project/activity detail must not make a query match
  // every member; only handle and title are searched.
  const metadata = buildMentionCandidates([
    { handle: 'lead', title: '房间负责人', detail: '空闲 · Panel UX fixtures' },
    { handle: 'product', title: '产品负责人', detail: '空闲 · Panel UX fixtures' },
    { handle: 'support', title: '客户支持', detail: '工作中 · Panel UX fixtures' },
  ]);
  assert.deepEqual(filterMentionCandidates(metadata, 'u').map((entry) => entry.handle), ['user', 'product', 'support']);
  assert.deepEqual(filterMentionCandidates(metadata, 'ux'), []);
});

test('trigger detection: start of line, whitespace and opening brackets only; not e-mails', () => {
  assert.deepEqual(findMentionTrigger('@', 1), { start: 0, end: 1, query: '' });
  assert.deepEqual(findMentionTrigger('hello @', 7), { start: 6, end: 7, query: '' });
  assert.deepEqual(findMentionTrigger('hello @de', 9), { start: 6, end: 9, query: 'de' });
  assert.deepEqual(findMentionTrigger('line1\n@dev', 10), { start: 6, end: 10, query: 'dev' });
  assert.deepEqual(findMentionTrigger('(@dev', 5), { start: 1, end: 5, query: 'dev' });
  assert.deepEqual(findMentionTrigger('（ @开发', 5), { start: 2, end: 5, query: '开发' });
  assert.deepEqual(findMentionTrigger('hi\n\t@qa', 7), { start: 4, end: 7, query: 'qa' });
  assert.equal(findMentionTrigger(`@${'a'.repeat(41)}`, 42), null);

  assert.equal(findMentionTrigger('foo@bar', 7), null);
  assert.equal(findMentionTrigger('a.b@example', 11), null);
  assert.equal(findMentionTrigger('hello @de world', 15), null);
  assert.equal(findMentionTrigger('hello @de', 9, 7), null);
  assert.equal(findMentionTrigger('hello @de!', 10), null);
  assert.equal(findMentionTrigger('@x'.repeat(21), 42), null);
  assert.equal(findMentionTrigger('hello', 5), null);
  assert.equal(findMentionTrigger('hello@', 6), null);
});

test('insertion without trigger preserves selection/space behavior and maxLength', () => {
  const empty = insertMentionText('', 0, 0, 'dev');
  assert.deepEqual(empty, { value: '@dev ', caret: 5, inserted: true });

  const atEnd = insertMentionText('hello', 5, 5, '@Dev');
  assert.deepEqual(atEnd, { value: 'hello @dev ', caret: 11, inserted: true });

  const beforeSpace = insertMentionText('hello world', 5, 5, 'dev');
  assert.equal(beforeSpace.value, 'hello @dev world');
  assert.equal(beforeSpace.caret, 10);

  const selection = insertMentionText('hello OLD!', 6, 9, 'dev');
  assert.equal(selection.value, 'hello @dev !');
  assert.equal(selection.inserted, true);

  const maxed = insertMentionText('12345', 5, 5, 'dev', { maxLength: 8 });
  assert.deepEqual(maxed, { value: '12345', caret: 5, inserted: false });
  const invalid = insertMentionText('x', 1, 1, 'bad handle');
  assert.equal(invalid.inserted, false);
  assert.equal(invalid.value, 'x');
});

test('autocomplete insertion replaces the active @query across spaces, lines and existing text', () => {
  const trigger = findMentionTrigger('hello @de', 9);
  assert.ok(trigger);
  assert.deepEqual(
    applyMentionTrigger('hello @de', trigger, 'dev'),
    { value: 'hello @dev ', caret: 11, inserted: true },
  );
  assert.deepEqual(
    applyMentionTrigger('hello @de world', trigger, 'dev'),
    { value: 'hello @dev world', caret: 10, inserted: true },
  );
  assert.deepEqual(
    applyMentionTrigger('(@de', findMentionTrigger('(@de', 4), 'dev'),
    { value: '(@dev ', caret: 6, inserted: true },
  );
  assert.deepEqual(
    applyMentionTrigger('line1\n@de\nnext', findMentionTrigger('line1\n@de\nnext', 9), 'dev'),
    { value: 'line1\n@dev\nnext', caret: 10, inserted: true },
  );
  assert.deepEqual(
    applyMentionTrigger('a @de b', findMentionTrigger('a @de b', 5), 'dev'),
    { value: 'a @dev b', caret: 6, inserted: true },
  );
  const tooLong = applyMentionTrigger('hello @de', trigger, 'dev', { maxLength: 10 });
  assert.equal(tooLong.inserted, false);
  assert.equal(tooLong.value, 'hello @de');
  assert.equal(applyMentionTrigger('hello @de', null, 'dev').inserted, false);
});

test('keyboard decisions: arrows/Enter/Tab/Esc and IME composition never confirm or send', () => {
  const popup = { open: true, itemCount: 3 };
  assert.equal(decideMentionKey({ key: 'ArrowDown' }, popup), 'next');
  assert.equal(decideMentionKey({ key: 'ArrowUp' }, popup), 'prev');
  assert.equal(decideMentionKey({ key: 'Enter' }, popup), 'confirm');
  assert.equal(decideMentionKey({ key: 'Tab' }, popup), 'confirm');
  assert.equal(decideMentionKey({ key: 'Escape' }, popup), 'dismiss');
  assert.equal(decideMentionKey({ key: 'Enter', shiftKey: true }, popup), 'pass');
  assert.equal(decideMentionKey({ key: 'Enter', ctrlKey: true }, popup), 'pass');
  assert.equal(decideMentionKey({ key: 'Tab', shiftKey: true }, popup), 'pass');
  assert.equal(decideMentionKey({ key: 'Enter', isComposing: true }, popup), 'ignore');
  assert.equal(decideMentionKey({ key: 'Enter', keyCode: 229 }, popup), 'ignore');
  assert.equal(decideMentionKey({ key: 'Enter', composing: true }, popup), 'ignore');
  assert.equal(decideMentionKey({ key: 'Escape', composing: true }, popup), 'ignore');
  assert.equal(decideMentionKey({ key: 'Enter', isComposing: true }, { open: false, itemCount: 0 }), 'ignore');

  const empty = { open: true, itemCount: 0 };
  assert.equal(decideMentionKey({ key: 'Enter' }, empty), 'pass');
  assert.equal(decideMentionKey({ key: 'Tab' }, empty), 'dismiss');
  assert.equal(decideMentionKey({ key: 'Escape' }, empty), 'dismiss');
  assert.equal(decideMentionKey({ key: 'ArrowDown' }, empty), 'pass');

  const closed = { open: false, itemCount: 0 };
  assert.equal(decideMentionKey({ key: 'Enter' }, closed), 'pass');
  assert.equal(decideMentionKey({ key: 'Escape' }, closed), 'pass');
  assert.equal(decideMentionKey({ key: 'ArrowDown' }, closed), 'pass');
});

test('keyboard sequence: wrap selection with arrows then confirm inserts the active candidate', () => {
  const list = buildMentionCandidates(members);
  let active = 0;
  const step = (key) => {
    const action = decideMentionKey({ key }, { open: true, itemCount: list.length });
    if (action === 'next') active = moveMentionActiveIndex(active, list.length, 1);
    else if (action === 'prev') active = moveMentionActiveIndex(active, list.length, -1);
    return action;
  };
  assert.equal(step('ArrowDown'), 'next');
  assert.equal(active, 1);
  assert.equal(step('ArrowDown'), 'next');
  assert.equal(active, 2);
  assert.equal(step('ArrowDown'), 'next');
  assert.equal(active, 3);
  assert.equal(step('ArrowDown'), 'next');
  assert.equal(active, 0);
  assert.equal(step('ArrowUp'), 'prev');
  assert.equal(active, 3);
  assert.equal(step('ArrowUp'), 'prev');
  assert.equal(active, 2);
  assert.equal(step('Enter'), 'confirm');
  assert.equal(list[active].handle, 'qa');
  assert.equal(step('Tab'), 'confirm');
  assert.equal(moveMentionActiveIndex(0, 0, 1), -1);
  assert.equal(moveMentionActiveIndex(1, 3, -1), 0);
});

test('popup placement: prefers above the textarea, falls back below, clamps inside 480px viewport', () => {
  const above = computeMentionPopupPlacement({
    anchor: { left: 8, top: 760, right: 472, bottom: 820 },
    viewport: { width: 480, height: 900 },
    popup: { height: 240 },
  });
  assert.equal(above.placement, 'above');
  assert.equal(above.left, 8);
  assert.equal(above.width, 360);
  assert.equal(above.top, 760 - 6 - 240);
  assert.ok(above.top >= 8);
  assert.ok(above.maxHeight >= 240);

  const below = computeMentionPopupPlacement({
    anchor: { left: 20, top: 60, right: 460, bottom: 120 },
    viewport: { width: 480, height: 900 },
    popup: { height: 240 },
  });
  assert.equal(below.placement, 'below');
  assert.equal(below.top, 126);
  assert.ok(below.top + 240 <= 900 - 8);

  const rightEdge = computeMentionPopupPlacement({
    anchor: { left: 300, top: 400, right: 500, bottom: 460 },
    viewport: { width: 480, height: 900 },
    popup: { height: 200 },
  });
  assert.ok(rightEdge.left >= 8);
  assert.ok(rightEdge.left + rightEdge.width <= 480 - 8);

  const cramped = computeMentionPopupPlacement({
    anchor: { left: 8, top: 520, right: 472, bottom: 580 },
    viewport: { width: 480, height: 900 },
    popup: { height: 500 },
  });
  assert.ok(cramped.top >= 8);
  assert.ok(cramped.top + cramped.maxHeight <= 900 - 8 + 0.01);
  assert.ok(cramped.maxHeight <= 320);
});

test('#44 UI wiring and CSS: combobox/listbox ARIA, 44px options, composition guards and shared insertMention', () => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  const css = readFileSync(path.join(ROOT, 'panel', 'styles.css'), 'utf8');
  assert.match(main, /setupMentionAutocomplete\(\{\s*key: 'local'/);
  assert.match(main, /setupMentionAutocomplete\(\{\s*key: 'remote'/);
  assert.match(main, /localMentionCandidates\(selectedRoom\(\)\)/);
  assert.match(main, /remoteMentionCandidates\(remoteDetail\?\.room \?\? null\)/);
  assert.match(main, /onConfirm: \(candidate, trigger\) => insertMention\(candidate\.handle, inputEl, trigger\)/);
  assert.match(main, /onConfirm: \(candidate, trigger\) => insertMention\(candidate\.handle, remoteInputEl, trigger\)/);
  assert.match(main, /setAttribute\('role', 'combobox'\)/);
  assert.match(main, /setAttribute\('aria-autocomplete', 'list'\)/);
  assert.match(main, /setAttribute\('aria-expanded', 'false'\)/);
  assert.match(main, /setAttribute\('aria-activedescendant'/);
  assert.match(main, /setAttribute\('role', 'listbox'\)/);
  assert.match(main, /setAttribute\('role', 'option'\)/);
  assert.match(main, /compositionstart/);
  assert.match(main, /compositionend/);
  assert.match(main, /isComposing/);
  assert.match(main, /没有匹配的成员/);
  assert.match(main, /setAttribute\('aria-describedby', emptyEl\.id\)/);
  assert.match(main, /removeAttribute\('aria-describedby'\)/);
  assert.match(css, /\.mention-option\s*\{[^}]*min-height:\s*44px/s);
  assert.match(css, /\.mention-popup\s*\{[^}]*position:\s*fixed/s);
});

test('#51 member chip CSS: 120-220 main, title/fallback/role badge, focus-within snap release, detail meta', () => {
  const css = readFileSync(path.join(ROOT, 'panel', 'styles.css'), 'utf8');
  const rule = (selector) => {
    const index = css.indexOf(`${selector} {`);
    assert.ok(index >= 0, `missing CSS rule ${selector}`);
    return css.slice(index, css.indexOf('}', index));
  };

  const main = rule('.status-chip-main');
  assert.match(main, /min-width:\s*120px/);
  assert.match(main, /max-width:\s*220px/);

  const title = rule('.status-chip-title');
  assert.match(title, /flex:\s*0 1 auto/);
  assert.match(title, /min-width:\s*0/);
  assert.match(title, /overflow:\s*hidden/);
  assert.match(title, /text-overflow:\s*ellipsis/);
  assert.match(title, /white-space:\s*nowrap/);
  assert.match(title, /font-size:\s*13px/);
  assert.match(title, /font-weight:\s*600/);
  assert.match(title, /line-height:\s*1\.2/);

  const fallback = rule('.status-chip-title[data-fallback="true"]');
  assert.match(fallback, /font-family:\s*var\(--oc-mono/);
  assert.match(fallback, /font-size:\s*12\.5px/);
  assert.match(fallback, /font-weight:\s*600/);

  const role = rule('.status-chip-role');
  assert.match(role, /flex:\s*0 0 auto/);
  assert.match(role, /display:\s*inline-flex/);
  assert.match(role, /align-items:\s*center/);
  assert.match(role, /justify-content:\s*center/);
  assert.match(role, /height:\s*16px/);
  assert.match(role, /padding:\s*0 4px/);
  assert.match(role, /border:\s*1px solid transparent/);
  assert.match(role, /border-radius:\s*5px/);
  assert.match(role, /color:\s*var\(--oc-fg/);
  assert.match(role, /font-size:\s*10\.5px/);
  assert.match(role, /font-weight:\s*600/);
  assert.match(role, /line-height:\s*1/);
  assert.match(role, /letter-spacing:\s*0\.01em/);
  assert.match(role, /white-space:\s*nowrap/);

  const leadRole = rule('.status-chip-role[data-role="lead"]');
  assert.match(leadRole, /border-color:\s*color-mix\(in oklab, var\(--oc-primary[^)]*\) 45%, transparent\)/);
  assert.match(leadRole, /background:\s*color-mix\(in oklab, var\(--oc-primary[^)]*\) 13%, transparent\)/);

  const memberRoleRule = rule('.status-chip-role[data-role="member"]');
  assert.match(memberRoleRule, /border-color:\s*color-mix\(in oklab, var\(--oc-fg[^)]*\) 16%, transparent\)/);
  assert.match(memberRoleRule, /background:\s*transparent/);
  assert.match(memberRoleRule, /font-weight:\s*500/);

  // 0.4.0 second line is intentionally untouched.
  const second = rule('.status-chip-second');
  assert.match(second, /max-width:\s*calc\(100% - 14px\)/);
  assert.match(second, /margin-left:\s*14px/);
  assert.match(second, /font-size:\s*11px/);
  assert.match(second, /line-height:\s*1\.2/);
  assert.equal(css.includes('status-chip-handle'), false);

  // #51: focus-within releases scroll-snap right after the dragging rule.
  const draggingIndex = css.indexOf('.members.is-dragging {');
  assert.ok(draggingIndex >= 0);
  const draggingEnd = css.indexOf('}', draggingIndex);
  const focusIndex = css.indexOf('.members:focus-within {', draggingEnd);
  assert.ok(focusIndex > draggingEnd);
  assert.ok(css.slice(draggingEnd, focusIndex).includes('#51'));
  assert.match(rule('.members:focus-within'), /scroll-snap-type:\s*none/);
  assert.ok(css.indexOf('}', focusIndex) < css.indexOf('.members.is-dragging .status-chip-main', focusIndex));

  // Detail card: title wraps in full, @handle is a mono meta span.
  const dialogHandle = rule('.status-dialog-handle');
  assert.match(dialogHandle, /align-items:\s*flex-start/);
  assert.match(dialogHandle, /font-size:\s*15px/);
  assert.match(dialogHandle, /font-weight:\s*600/);
  assert.match(dialogHandle, /line-height:\s*1\.35/);
  assert.match(rule('.status-dialog-handle .status-dot'), /margin-top:\s*5px/);
  assert.match(rule('.status-dialog-handle-text'), /overflow-wrap:\s*anywhere/);
  const dialogMeta = rule('.status-dialog-meta');
  assert.match(dialogMeta, /font-size:\s*12px/);
  assert.match(dialogMeta, /line-height:\s*1\.45/);
  assert.match(dialogMeta, /overflow-wrap:\s*anywhere/);
  assert.match(dialogMeta, /color:\s*var\(--oc-muted/);
  const handleMeta = rule('.status-dialog-handle-meta');
  assert.match(handleMeta, /font-family:\s*var\(--oc-mono/);
  assert.match(handleMeta, /font-size:\s*12px/);
  assert.match(handleMeta, /color:\s*var\(--oc-fg/);

  // #51 adds no --oc-* token declarations (host tokens stay untouched).
  // Checked at declaration position only: a full-text match would also hit
  // English prose in a comment ("uses --oc-subtle, not --oc-hover: ...") and
  // var(--oc-x, fallback) references, neither of which declares a token.
  const declaresHostToken = (text) => {
    const withoutComments = text.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const block of withoutComments.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      if (/(?:^|;)\s*--oc-[a-z0-9-]+\s*:/.test(block[2])) return true;
    }
    return false;
  };
  assert.equal(declaresHostToken(css), false, '#51 must not declare host tokens');
});

test('#63 room-list CSS: desktop sidebar, mobile dialog geometry, hit areas and chrome tokens', () => {
  const css = readFileSync(path.join(ROOT, 'panel', 'styles.css'), 'utf8');
  // Strip block comments first: a comment directly above a rule otherwise
  // merges into the captured selector text.
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (selector) => {
    const blocks = clean.matchAll(/([^{}]+)\{([^{}]*)\}/g);
    const matched = [];
    for (const block of blocks) {
      if (block[1].split(',').some((part) => part.trim() === selector)) matched.push(block[0]);
    }
    assert.ok(matched.length, `missing CSS rule ${selector}`);
    return matched.join('\n');
  };
  assert.match(rule('.room-sidebar'), /width:\s*240px/);
  assert.match(rule('.room-sidebar'), /top:\s*61px/);
  assert.match(rule('.room-groups'), /overscroll-behavior:\s*contain/);
  assert.match(rule('.room-list-new'), /width:\s*44px/);
  // B1 row sizing: 76px min height, 10px 12px padding, 2px gap, 13.5px/600 name.
  assert.match(rule('.room-row'), /min-height:\s*76px/);
  assert.match(rule('.room-row'), /padding:\s*10px\s+12px/);
  assert.match(rule('.room-row'), /gap:\s*2px/);
  assert.match(rule('.room-row-name'), /font-size:\s*13\.5px/);
  assert.match(rule('.room-row-name'), /font-weight:\s*600/);
  assert.match(rule('.room-row-name'), /line-height:\s*1\.35/);
  // B1 row-1 time + row-3 preview.
  assert.match(rule('.room-row-time'), /font-size:\s*11px/);
  assert.match(rule('.room-row-time'), /font-variant-numeric:\s*tabular-nums/);
  assert.match(rule('.room-row-preview-text'), /font-size:\s*12px/);
  assert.match(rule('.room-row-preview-text'), /line-height:\s*1\.45/);
  assert.match(rule('.room-row-preview-text'), /text-overflow:\s*ellipsis/);
  assert.match(rule('.room-row-preview-text'), /white-space:\s*nowrap/);
  assert.match(rule('.room-row-preview-text'), /overflow:\s*hidden/);
  // B2 selected: elevated background + border + primary 3px bar.
  assert.match(rule('.room-row.selected'), /background:\s*var\(--oc-elevated/);
  assert.match(rule('.room-row.selected'), /border-color:\s*var\(--oc-border/);
  assert.match(rule('.room-row.selected'), /box-shadow:\s*inset\s+3px\s+0\s+0\s+var\(--oc-primary/);
  // M3: the 240px sidebar filters form a 2-column grid (two rows of chips).
  assert.match(rule('.room-filter-row'), /display:\s*grid/);
  assert.match(rule('.room-filter-row'), /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /\.room-drawer-body\s*>\s*\.room-filter-row\s*\{[^}]*grid-template-columns:\s*repeat\(4/s);
  assert.match(rule('.room-filter-chip'), /min-height:\s*44px/);
  assert.match(rule('#remote-settings-open'), /width:\s*44px/);
  assert.match(rule('.room-group-toggle'), /min-height:\s*44px/);
  assert.match(rule('.room-list-new'), /height:\s*44px/);
  assert.match(rule('.room-row[data-tone="needs-you"]'), /box-shadow:\s*inset\s+3px\s+0\s+0\s+var\(--oc-warning/);
  assert.match(rule('.room-row[data-tone="done"] .room-row-name'), /color:\s*var\(--oc-muted/);
  assert.match(rule('.room-row[data-tone="done"] .room-row-name'), /font-weight:\s*500/);
  assert.match(rule('.room-badge'), /font-size:\s*11px/);
  assert.match(rule('.room-badge'), /padding:\s*1px\s+8px/);
  assert.match(rule('.room-chip'), /height:\s*20px/);
  assert.match(rule('.room-badge[data-tone="warning"]'), /font-weight:\s*700/);
  assert.match(rule('.room-badge[data-tone="warning"]'), /var\(--oc-warning[^)]*\)\s+45%,\s*transparent/);
  assert.match(rule('.room-badge[data-tone="warning"]'), /var\(--oc-warning[^)]*\)\s+16%,\s*transparent/);
  // M4: warning badge/chip text uses the text-safe token, never raw --oc-warning.
  assert.match(rule('.room-badge[data-tone="warning"]'), /color:\s*var\(--oc-warning-text,\s*var\(--oc-warning\)\)/);
  assert.match(rule('.room-badge[data-tone="active"]::before'), /width:\s*7px/);
  assert.match(rule('.room-badge[data-tone="active"]::before'), /background:\s*var\(--oc-primary/);
  assert.match(rule('.room-chip[data-tone="primary"]'), /var\(--oc-primary[^)]*\)\s+55%,\s*transparent/);
  assert.match(rule('.room-chip[data-tone="primary"]'), /var\(--oc-primary[^)]*\)\s+16%,\s*transparent/);
  assert.match(rule('.room-chip[data-tone="primary"]'), /font-weight:\s*700/);
  assert.match(rule('.room-chip[data-tone="primary"]'), /color:\s*var\(--oc-primary-text/);
  assert.match(rule('.room-chip[data-tone="primary"]'), /height:\s*20px/);
  assert.match(rule('.room-chip[data-tone="primary"]'), /padding:\s*1px\s+8px/);
  assert.match(rule('.room-drawer-toggle-badge'), /position:\s*absolute/);
  // S1-A (#66): the toggle no longer declares z-index (the old 42 came from
  // the narrow media query and covered every .overlay at <=700px).
  assert.doesNotMatch(rule('.room-drawer-toggle'), /z-index\s*:/);
  assert.match(rule('.room-drawer-mask'), /z-index:\s*40/);
  assert.match(css, /\.room-drawer-head\s*>\s*\.room-list-head\s*\{[\s\S]*?flex:\s*1\s+1\s+auto/);
  assert.match(css, /\.room-drawer\s*\{[\s\S]*?width:\s*min\(320px,\s*86vw\)/);
  assert.match(css, /\.room-drawer-mask\s*\{[\s\S]*?top:\s*61px/);
  // Minor: an empty drawer footer takes no space.
  assert.match(css, /\.room-list-footer:empty\s*\{\s*display:\s*none/);
  // Declaration position only, for the same reason as #51: comment prose and
  // var(--oc-x, fallback) references are not token declarations.
  assert.equal(
    (() => {
      for (const block of clean.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
        if (/(?:^|;)\s*--oc-[a-z0-9-]+\s*:/.test(block[2])) return true;
      }
      return false;
    })(),
    false,
    'room list must not declare host tokens',
  );
});

test('#63 main.ts wiring: existing read-only endpoints, explicit you assignment, drawer dialog and room row ARIA', () => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  assert.match(main, /countTicketsAssignedToUser/);
  assert.match(main, /messages\?mention=user&limit=200/);
  assert.match(main, /rooms\/\$\{encodeURIComponent\(room\.id\)\}\/tickets/);
  assert.match(main, /role', 'dialog'/);
  assert.match(main, /setAttribute\('aria-modal', 'true'\)/);
  assert.match(main, /Escape/);
  assert.match(main, /roomListAriaLabel\(entry\.signal, lastClock\)/);
  assert.match(main, /topbarCurrentEl/);
  assert.match(main, /doneCollapsed = new Set<string>\(\['all'\]\)/);
  assert.match(main, /if \(id === 'done'\) doneCollapsed\.delete\('done'\)/);
  assert.match(main, /const unreadMentionRooms = signals\.filter\(\(signal\) => signal\.mention\.hasUnread\)\.length/);
  assert.match(main, /个房间有未读提及/);
  assert.match(main, /drawerMentionBadgeEl\.classList\.toggle\('hidden', unreadMentionRooms === 0\)/);
  assert.match(main, /toggle\.append\(label, caret\)/);
  assert.match(main, /remoteRoomListEl\.replaceChildren/);
  // B1: the row now renders the time + preview derived from /state lastMessage.
  assert.match(main, /formatRoomListTime\(room\.lastMessage\?\.ts \?\? null\)/);
  assert.match(main, /roomListPreview\(room\.lastMessage \?\? null\)/);
  assert.match(main, /name\.className = 'room-row-name'/);
  assert.match(main, /time\.className = 'room-row-time'/);
  assert.match(main, /previewText\.className = 'room-row-preview-text'/);
  assert.match(main, /row\.append\(line1, chipWrap, preview\)/);
  // B2: every row declares aria-current; the selected row alone is true.
  assert.match(main, /row\.setAttribute\('aria-current', String\(selected\)\)/);
  assert.match(main, /if \(selected\) row\.classList\.add\('selected'\)/);
  // M1: the room name span is prepended so it leads the wide-screen topbar.
  assert.match(main, /topbar\.prepend\(topbarCurrentEl\)/);
  // M2: the narrow toggle merges room name + badge + @我 N + caret.
  assert.match(main, /drawerToggleCurrentEl\.append\(drawerToggleNameEl, drawerToggleBadgeEl, drawerToggleMentionEl, drawerToggleCaretEl\)/);
  assert.match(main, /drawerToggleMentionEl\.textContent = unreadMentionRooms > 0 \? `@我 \$\{unreadMentionRooms\}` : ''/);
  // M5: rebuild restores focus by room id / filter id / group tone.
  assert.match(main, /\.room-row\[data-room-id="\$\{focus\.roomId\}"\]/);
  assert.match(main, /\[data-filter="\$\{focus\.filter\}"\]/);
  assert.match(main, /\.room-group-toggle\[data-group-tone="\$\{focus\.groupTone\}"\]/);
  // M6: arrow/Home/End move focus; Enter/Space stay native button activation.
  assert.match(main, /roomRowNavIndex\(key, index, rows\.length\)/);
});

test('#63 M1/M2 topbar CSS: room name leads on desktop, merged toggle on ≤700', () => {
  const css = readFileSync(path.join(ROOT, 'panel', 'styles.css'), 'utf8');
  const rule = (selector) => {
    const blocks = css.matchAll(/([^{}]+)\{([^{}]*)\}/g);
    const matched = [];
    for (const block of blocks) {
      if (block[1].split(',').some((part) => part.trim() === selector)) matched.push(block[0]);
    }
    assert.ok(matched.length, `missing CSS rule ${selector}`);
    return matched.join('\n');
  };
  // Desktop room name/badge keep flex grow so they occupy the left side.
  assert.match(css, /\.topbar-room-current\s*\{[^}]*flex:\s*1 1 auto[^}]*\}/s);
  assert.match(css, /\.topbar-room-name\s*\{[^}]*text-overflow:\s*ellipsis/s);
  const media = css.slice(css.indexOf('@media (max-width: 700px)'));
  // ≤700 hides the non-interactive span and makes the toggle the flex:1 switch.
  assert.match(media, /\.topbar-room-current\s*\{\s*display:\s*none/);
  assert.match(media, /\.room-drawer-toggle\s*\{[^}]*order:\s*1/s);
  assert.match(media, /\.room-drawer-toggle\s*\{[^}]*flex:\s*1 1 auto/s);
  // S1-A (#66): inside the narrow media query the toggle must not stack above
  // overlays. The desktop rule above still carries z-index 42.
  const toggleMediaRule = media.match(/\.room-drawer-toggle\s*\{[^}]*\}/s)?.[0] ?? '';
  assert.ok(toggleMediaRule, 'missing narrow .room-drawer-toggle rule');
  assert.doesNotMatch(toggleMediaRule, /z-index\s*:/, 'narrow toggle must not set z-index');
  assert.match(css, /\.overlay\s*\{[^}]*z-index:\s*20/s);
  assert.match(media, /\.room-drawer-toggle-glyph,[\s\S]*?\.room-drawer-toggle-badge\s*\{\s*display:\s*none/);
  assert.match(rule('.room-drawer-toggle-mention'), /font-weight:\s*700/);
  // M5: hover/selected background transition, disabled under reduced motion.
  assert.match(rule('.room-row'), /transition:\s*background-color 120ms/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.room-row,[\s\S]*?transition:\s*none !important/);
  // Minor: group headings are 11.5px/600 muted.
  assert.match(rule('.room-group-head'), /font-size:\s*11\.5px/);
  assert.match(rule('.room-group-head'), /font-weight:\s*600/);
});

test('#51 main.ts wiring: shared memberRole, title/role chip refs, dialog title/meta and @ insertion', () => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  assert.match(main, /import \{[\s\S]*?memberRole,[\s\S]*?memberRoleLabel,[\s\S]*?\} from '\.\/status';/);
  assert.match(main, /role: memberRole\(room, member\)/);
  assert.match(main, /role: memberRoleLabel\(memberRole\(room, member\)\)/);
  assert.match(main, /titleEl\.className = 'status-chip-title'/);
  assert.match(main, /roleEl\.className = 'status-chip-role'/);
  assert.match(main, /row1\.append\(dot, titleEl, roleEl\)/);
  assert.match(main, /ref\.title\.textContent = status\.primaryText/);
  assert.match(main, /ref\.title\.dataset\.fallback = status\.isFallback \? 'true' : 'false'/);
  assert.match(main, /ref\.role\.textContent = status\.roleLabel/);
  assert.match(main, /ref\.role\.dataset\.role = status\.role/);
  assert.match(main, /statusTitleTextEl\.textContent = status\.primaryText/);
  assert.match(main, /handleMeta\.className = 'status-dialog-handle-meta'/);
  assert.match(main, /handleMeta\.textContent = `@\$\{status\.handle\}`/);
  assert.equal(main.includes('status-chip-handle'), false);
  // The @ button still inserts the exact raw handle.
  assert.match(main, /at\.addEventListener\('click', \(\) => \{\s*insertMention\(handle\);/);
  assert.match(main, /ref\.at\.setAttribute\('aria-label', `插入 @\$\{member\.handle\} 到输入框`\)/);

  // Shared role rule: owner and leadSessionId can both be leads; human rooms are all members.
  const members = [
    { sessionId: 'fixture-a', handle: 'Lead-One' },
    { sessionId: 'fixture-b', handle: 'owner-two' },
    { sessionId: 'fixture-c', handle: 'member-three' },
  ];
  assert.equal(memberRole({ owner: 'owner-two', leadSessionId: 'fixture-a', members }, { handle: 'lead-one' }), 'lead');
  assert.equal(memberRole({ owner: 'owner-two', leadSessionId: 'fixture-a', members }, { handle: 'OWNER-TWO' }), 'lead');
  assert.equal(memberRole({ owner: 'owner-two', leadSessionId: 'fixture-a', members }, { handle: 'member-three' }), 'member');
  assert.equal(memberRole({ owner: 'user', leadSessionId: null, members }, { handle: 'lead-one' }), 'member');
  assert.equal(memberRoleLabel(memberRole({ leadSessionId: 'fixture-a', members }, { handle: 'lead-one' })), '负责人');
});

// ---------------------------------------------------------------------------
// S1-B (#67): Add agent merges OpenChamber Chats leads the host cannot list
// ---------------------------------------------------------------------------

test('S1-B fake host: chat leads merge into candidates, real sessions win and search matches label/Chats/handle', () => {
  // Fake host: listProjects/listSessions only know workspace projects. The
  // service /state carries the seven chat leads (labels already derived).
  const hostRows = [
    {
      id: 'ses_ws_0001', title: 'Panel UX fixture', projectId: 'proj_ws', directory: '/work/panel',
      parentId: null, createdAt: 10, updatedAt: 100, archivedAt: null, worktree: null,
      activity: 'idle', outcome: null, items: [], projectName: 'openchamber-agent-rooms',
      doneSuggested: false,
    },
    {
      // Same id as a chat lead: the real host session must win, no duplicate.
      id: 'ses_chat_hr_4AzF', title: 'Host-visible HR session', projectId: 'proj_ws', directory: '/work/hr',
      parentId: null, createdAt: 11, updatedAt: 99, archivedAt: null, worktree: null,
      activity: 'running', outcome: null, items: [], projectName: 'HR project',
      doneSuggested: false,
    },
  ];
  const leadEntries = [
    { id: 'ses_chat_hr_4AzF', label: '招聘人事负责人' },
    { id: 'ses_chat_haimeng_9Kp2', label: '海梦' },
    { id: 'ses_chat_pmo_7Qw3', label: '产品项目管理（PMO）' },
    { id: 'ses_chat_chair_2Mn4', label: '智囊团议事长' },
    { id: 'ses_chat_red_8Zx5', label: '红方 X' },
    { id: 'ses_chat_m1_3Vc6', label: '智囊团 · 成员 1' },
    { id: 'ses_chat_m2_Tlxv', label: '' },
  ];
  const merged = mergeLeadSessions(hostRows, leadEntries);
  assert.equal(merged.length, hostRows.length + 6, 'overlap must not duplicate host session');
  const hr = merged.find((row) => row.id === 'ses_chat_hr_4AzF');
  assert.equal(hr.title, 'Host-visible HR session', 'real host row wins on id');
  assert.equal(hr.projectName, 'HR project');
  assert.equal(hr.leadLabel, '招聘人事负责人');

  const synthetic = merged.filter((row) => row.projectId === LEAD_CHATS_PROJECT_ID);
  assert.equal(synthetic.length, 6);
  assert.deepEqual(
    synthetic.map((row) => row.title).sort(),
    ['产品项目管理（PMO）', '智囊团 · 成员 1', '智囊团议事长', '海梦', '红方 X', '负责人 Tlxv'].sort(),
  );
  const fallbackRow = synthetic.find((row) => row.id === 'ses_chat_m2_Tlxv');
  assert.equal(fallbackRow.title, '负责人 Tlxv');
  for (const row of synthetic) {
    assert.equal(row.projectName, LEAD_CHATS_PROJECT_NAME);
    assert.equal(row.projectId, LEAD_CHATS_PROJECT_ID);
    assert.equal(row.directory, '');
    assert.equal(row.parentId, null);
    assert.equal(row.createdAt, 0);
    assert.equal(row.updatedAt, 0);
    assert.equal(row.archivedAt, null);
    assert.equal(row.worktree, null);
    assert.equal(row.activity, 'unknown');
    assert.equal(row.doneSuggested, false);
    assert.equal(row.outcome, null);
    assert.deepEqual(row.items, []);
  }
  // autoHandle keeps the existing slug / suffix rule; HR falls back to id suffix.
  const hrStandalone = mergeLeadSessions([], [{ id: 'ses_chat_hr_4AzF', label: '招聘人事负责人' }])[0];
  assert.equal(leadAutoHandle(hrStandalone), 'agent-4AzF');
  assert.equal(leadAutoHandle({ id: 'ses_x', title: 'Panel UX' }), 'panel-ux');

  // Search covers title/label, projectName Chats, autoHandle and agent.
  const queries = (needle) => merged.filter((row) => leadSessionMatchesQuery(row, needle)).map((row) => row.id);
  assert.deepEqual(queries('招聘'), ['ses_chat_hr_4AzF']);
  assert.deepEqual(queries('招聘人事负责人'), ['ses_chat_hr_4AzF']);
  assert.deepEqual(queries('人事'), ['ses_chat_hr_4AzF']);
  assert.deepEqual(queries('海梦'), ['ses_chat_haimeng_9Kp2']);
  assert.deepEqual(queries('chats').sort(), synthetic.map((row) => row.id).sort());
  assert.equal(leadSessionMatchesQuery(hrStandalone, 'agent-4AzF'), true);
  assert.deepEqual(queries('tlxv'), ['ses_chat_m2_Tlxv']);
  assert.equal(queries('zzzz-no-match').length, 0);
  // A label on a real host row is still searchable even when host title differs.
  const labeled = mergeLeadSessions(
    [{ ...hostRows[0], id: 'ses_real_1', title: 'plain title' }],
    [{ id: 'ses_real_1', label: '招聘人事负责人' }],
  )[0];
  assert.equal(leadSessionMatchesQuery(labeled, '招聘'), true);
  // Member fallback uses the same lead snapshot.
  assert.equal(leadTitleForId(leadEntries, 'ses_chat_hr_4AzF'), '招聘人事负责人');
  assert.equal(leadTitleForId(leadEntries, 'ses_chat_m2_Tlxv'), '负责人 Tlxv');
  assert.equal(leadTitleForId(leadEntries, 'ses_unknown'), '');

  // 120-row truncation stays the existing cap; merge itself never drops rows.
  const many = Array.from({ length: 130 }, (_, index) => ({
    ...hostRows[0], id: `ses_many_${index}`, updatedAt: 1000 - index,
  }));
  assert.equal(mergeLeadSessions(many, leadEntries).length, 137);
  assert.equal(mergeLeadSessions(many, leadEntries).slice(0, 120).length, 120);
});

test('S1-B main.ts wiring: leadEntries merge lifecycle, fallback title, search, join payload and empty state', () => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  assert.match(main, /leadEntries\?: LeadEntry\[\]/);
  assert.match(main, /allSessions = mergeLeadSessions\(hostSessions, state\?\.leadEntries \?\? \[\]\)/);
  assert.match(main, /hostSessions = rows;\s*\n\s*applyLeadSessions\(\);/);
  assert.match(main, /hostSessions = \[\.\.\.others, \.\.\.rows\]\.sort\(\(a, b\) => b\.updatedAt - a\.updatedAt\);\s*\n\s*applyLeadSessions\(\);/);
  // refreshState and onSessions rebuild the candidate list if the overlay is open.
  assert.match(main, /state = next;\s*\n\s*refreshLeadSessionUi\(\);/);
  assert.match(main, /refreshLeadSessionUi\(\):[\s\S]{0,220}renderMembers\(\);[\s\S]{0,120}if \(!overlayEl\.classList\.contains\('hidden'\)\) renderAgentList\(\);/);
  assert.match(main, /if \(!overlayEl\.classList\.contains\('hidden'\)\) renderAgentList\(\);\s*\n\s*\}\)\.catch/);
  // Cache freshness and 120-row cap remain as before.
  assert.match(main, /if \(!force && Date\.now\(\) - sessionsLoadedAt < 20_000 && sessions\.size\) return;/);
  assert.match(main, /rows\.slice\(0, 120\)\.map/);
  // sessionTitle and member rows fall back to the same lead snapshot.
  assert.match(main, /return safePanelText\(leadTitleForId\(state\?\.leadEntries, sessionId\)\)/);
  assert.match(main, /const fallbackTitle = leadTitleForId\(state\?\.leadEntries, member\.sessionId\)/);
  assert.match(main, /parts\.push\('unknown'\)/);
  assert.match(main, /return leadSessionMatchesQuery\(session, query\)/);
  assert.match(main, /'No matching sessions\.'/);
  // Add still calls the existing join endpoint with autoHandle(session).
  assert.match(main, /function autoHandle\(session: SessionRow\): string \{\s*\n\s*return leadAutoHandle\(session\);/);
  assert.match(main, /service<\{ member: Member; added: boolean \}>\(\s*\n\s*'POST',\s*\n\s*`\/rooms\/\$\{encodeURIComponent\(room\.id\)\}\/join`,\s*\n\s*\{ sessionId: session\.id, handle \},/);
});

test('#16 main.ts wiring: attachment intake, send payload, message strip and lightbox are connected', () => {
  const source = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');

  // Every structural assertion below runs on comment-stripped code. Without
  // this a mutation that comments a line out still matches the text, which is
  // exactly how "wired" can look present and do nothing. (Verified: mutating
  // `attachBtn.addEventListener('click'` into a comment slipped through the
  // first version of this test.)
  const main = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => {
      // Strip a trailing `//` comment, but never one inside a string literal:
      // URLs such as 'http://127.0.0.1' must survive.
      let quote = null;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (quote) {
          if (ch === '\\') i += 1;
          else if (ch === quote) quote = null;
        } else if (ch === "'" || ch === '"' || ch === '`') {
          quote = ch;
        } else if (ch === '/' && line[i + 1] === '/') {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');

  // 1) Imported symbols must actually be used. This is the only judgement that
  //    catches "imported but never wired": on 2026-12-22 the panel imported 38
  //    attachment symbols, used none, and all 27 suites stayed green because
  //    test:attachments-ui exercises the pure module and never main.ts.
  //    The import statement itself is one occurrence, so < 2 means unused.
  const moduleBody = (modulePath) => {
    const escape = modulePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`import \\{([^}]*)\\} from '${escape}';`, 'g');
    const names = [];
    for (const match of main.matchAll(re)) {
      for (const raw of match[1].split(',')) {
        const name = raw.trim().replace(/^type\s+/, '');
        if (name) names.push(name);
      }
    }
    return names;
  };

  const names = [...moduleBody('./attachments-ui'), ...moduleBody('./attachments-client')];
  assert.ok(names.length >= 40, `expected the attachment imports to exist, found ${names.length}`);
  for (const name of names) {
    const used = (main.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length;
    assert.ok(used >= 2, `${name} is imported but never used in main.ts (occurrences=${used})`);
  }

  // 2) Button -> hidden <input type=file> -> upload. The picker is created in
  //    code, never in index.html (index.html is in the G whitelist and must
  //    stay at +1 line for #attach-btn alone).
  assert.match(main, /attachBtn\.addEventListener\('click'/);
  assert.match(main, /createElement\('input'\)/);
  assert.match(main, /input\.accept = 'image\/png,image\/jpeg,image\/webp,image\/gif';/);
  assert.match(main, /void addAttachmentFiles\(/);

  // 3) Paste is bound to the textarea and only swallows the event when an image
  //    item is actually present (D5: text and rich text keep their behaviour).
  assert.match(main, /inputEl\.addEventListener\('paste'/);
  assert.match(main, /const files = pasteFiles\(event\);\s*\n\s*if \(!files\.length\) return;\s*\n\s*event\.preventDefault\(\);/);

  // 4) T2: the document handlers always preventDefault so a stray drop cannot
  //    navigate the panel iframe; only a composer drop reaches the uploader.
  assert.match(main, /document\.addEventListener\('dragover', \(event\) => \{\s*\n\s*event\.preventDefault\(\);/);
  assert.match(main, /document\.addEventListener\('drop', \(event\) => \{\s*\n\s*event\.preventDefault\(\);/);
  assert.match(main, /const decision = dropDecision\(\{/);
  assert.match(main, /composerEl\.addEventListener\('dragover'/);

  // 5) The send payload carries the uploaded ids, and text is optional when a
  //    chip is attached.
  assert.match(main, /if \(\(!text && !pendingAttachments\.length\) \|\| !selectedId \|\| sending\) return;/);
  assert.match(main, /\.\.\.\(ids\.length \? \{ attachments: ids \} : \{\}\)/);
  assert.match(main, /composerSendSignature\(text, ids\)/);

  // 6) A posted message renders its strip through buildAttachmentStrip, and a
  //    thumbnail opens the lightbox.
  assert.match(main, /buildAttachmentStrip\(\{/);
  assert.match(main, /onOpen: \(id\) => openLightbox\(refs, id, roomId\)/);

  // 7) Order is the semantics: the lightbox Esc branch must sit before the doc
  //    overlay branch, because both overlays bind to the same Escape chain and
  //    the lightbox is painted above the doc overlay (z 30).
  const lightboxCloseAt = main.indexOf("if (!lightboxEl.classList.contains('hidden')) {");
  const docOverlayAt = main.indexOf("if (!docOverlayEl.classList.contains('hidden')) {");
  assert.ok(lightboxCloseAt > 0, 'no lightbox branch in the Escape chain');
  assert.ok(docOverlayAt > 0, 'no doc overlay branch in the Escape chain');
  assert.ok(
    lightboxCloseAt < docOverlayAt,
    'the lightbox Escape branch must come before the doc overlay branch',
  );

  // 8) Closing the lightbox returns focus to the thumbnail that opened it.
  assert.match(main, /lightboxReturnFocus = Array\.from\(messagesEl\.querySelectorAll<HTMLElement>\('\.msg-image-btn'\)\)/);
  assert.match(main, /const next = target && target\.isConnected \? target : attachBtn;/);

  // 9) §6 row 8 lives in a polite status region, never in the alert line.
  assert.match(main, /attachStatusEl\.id = 'attach-status'/);
  assert.match(main, /attachStatusEl\.setAttribute\('role', 'status'\)/);
  assert.match(main, /attachStatusEl\.setAttribute\('aria-live', 'polite'\)/);
  assert.match(main, /attachStatusEl\.setAttribute\('aria-atomic', 'true'\)/);
  assert.match(main, /const notice = attachmentFullNotice\(added\);/);
  assert.match(main, /if \(notice\.region === 'status'\) \{/);

  // 10) The composer nodes are created in code; index.html only gained the
  //     button. This is what keeps `data-count="0"` from being welded in.
  const html = readFileSync(path.join(ROOT, 'panel', 'index.html'), 'utf8');
  assert.equal(html.includes('composer-attach-row'), false, 'the attach row must not be in index.html');
  assert.equal(html.includes('attach-status'), false, 'the status line must not be in index.html');
  assert.equal(html.split('id="attach-btn"').length - 1, 1, 'index.html carries exactly one attach button');

  // 11) @ui UI gate round 2 (2026-12-22 23:20). Each assertion below maps to one
  //     of the five findings; the point is that the fix cannot be commented out
  //     or reverted while the suite stays green.

  // S1 (@product decision, UI gate rev3 / criterion L1): the 13 triage branches
  // must announce retryable failures politely. The old code returned 'alert' for
  // every one of them, which made this `else` branch unreachable and left
  // "正在上传…" on screen. Asserted in test:attachments-ui over the real function;
  // here we pin that main.ts consumes the distinction.
  const failFnStart = main.indexOf('function failPendingAttachment');
  const failFnEnd = main.indexOf('function removePendingAttachment');
  assert.ok(failFnStart > 0 && failFnEnd > failFnStart, 'failPendingAttachment is missing');
  const failFn = main.slice(failFnStart, failFnEnd);
  assert.match(failFn, /if \(failure\.announce === 'alert'\) \{/);
  assert.match(failFn, /hideAttachError\(attachErrorRefs\);\s*\n\s*setAttachStatus\(failure\.message, 'failure'\);/);
  assert.match(failFn, /const ready = pendingAttachments\.filter\(\(entry\) => entry\.state === 'ready'\)\.length;/);

  // L1 (@product decision, UI gate rev3 §3.2): a polite failure outranks later
  // progress writes. Every write site must carry the right kind, or the failure
  // gets eaten by a sibling chip finishing.
  assert.match(main, /let attachStatusPending: string \| null = null;/);
  assert.match(main, /const plan = planAttachStatusWrite\(\{ next: text, kind, pending: attachStatusPending \}\);/);
  assert.match(main, /attachStatusPending = plan\.pending;/);
  // The failure write is 'failure'.
  assert.match(failFn, /setAttachStatus\(failure\.message, 'failure'\)/);
  // idle / done progress must stay 'progress' (not 'clear'), so it cannot erase.
  assert.match(failFn, /setAttachStatus\(ready > 0 \? attachmentProgressText\('done', ready\) : '', 'progress'\)/);
  // User changes clear it: typing, removing a chip, retry, a new intake.
  assert.match(main, /inputEl\.addEventListener\('input', \(\) => \{[\s\S]{0,400}setAttachStatus\('', 'clear'\);/);
  assert.match(main, /if \(!isAttachFull\(\)\) setAttachStatus\('', 'clear'\);/);
  assert.match(main, /setAttachStatus\('', 'clear'\);\s*\n\s*void startUpload\(pending\);/);
  // A new intake is a user change even when it is rejected outright.
  assert.match(main, /async function addAttachmentFiles[\s\S]{0,900}setAttachStatus\('', 'clear'\);/);
  // An explicit press/drop/paste re-announces the ceiling and may clear.
  assert.match(main, /if \(isAttachFull\(\)\) \{\s*\n\s*\/\/[^\n]*\n\s*showAttachNotice\(undefined, 'clear'\);|if \(isAttachFull\(\)\) \{\s*\n\s*showAttachNotice\(undefined, 'clear'\);/);

  // S2: a successful (re)upload clears the red B-layer line, and typing does too.
  const uploadFnStart = main.indexOf('async function startUpload(');
  const uploadFnEnd = main.indexOf('function announceAttachProgress');
  assert.ok(uploadFnStart > 0 && uploadFnEnd > uploadFnStart, 'startUpload is missing');
  const uploadFn = main.slice(uploadFnStart, uploadFnEnd);
  assert.match(uploadFn, /pending\.state = 'ready';[\s\S]{0,400}hideAttachError\(attachErrorRefs\);/);
  assert.match(main, /if \(!rejection\) hideAttachError\(attachErrorRefs\);/);
  assert.match(main, /inputEl\.addEventListener\('input', \(\) => \{\s*\n\s*autosize\(\);[\s\S]{0,500}hideAttachError\(attachErrorRefs\);[\s\S]{0,500}setAttachStatus\('', 'clear'\);[\s\S]{0,20}\n\}\);/);

  // G4: resume. The service flattens its details into the body top level, so
  // reading `parsed.details` would silently always be undefined. The offset must
  // be lifted from `expected`, the id remembered before success, and the retry
  // must choose "继续" only with a real resume point.
  assert.match(main, /if \('expected' in body\) extra\.expected = body\.expected;/);
  assert.equal(
    main.includes('error.details = (parsed as { details: unknown }).details;'),
    false,
    'the details key does not exist on the wire; reading it would never resume',
  );
  assert.match(main, /if \(typeof fileId === 'string' && fileId\) pending\.uploadedId = fileId;/);
  assert.match(main, /const resume = pending\.resumeFrom && pending\.resumeFrom\.offset > 0 \? pending\.resumeFrom : null;/);
  assert.match(main, /resume,\s*\n\s*onProgress:/);
  assert.match(main, /const resumable = failure\.resume\s*\n\s*&& pending\.resumeFrom !== null\s*\n\s*&& pending\.resumeFrom\.offset > 0;/);
  assert.match(main, /pending\.resumeFrom = \{ id: haveId, offset: expectedRaw \};/);
  assert.match(main, /pending\.resumeFrom = \{ id: haveId, offset: fallback \};/);

  // D4: the strip must not stretch a short image's button to the tallest cell.
  const css = readFileSync(path.join(ROOT, 'panel', 'styles.css'), 'utf8');
  const stripStart = css.indexOf('.msg-attachments {');
  assert.ok(stripStart > 0, '.msg-attachments rule is missing');
  const stripRule = css.slice(stripStart, css.indexOf('}', stripStart));
  assert.match(stripRule, /align-items: start;/);
  assert.match(stripRule, /justify-content: start;/);

  // D3: CLS = 0 needs the final box pinned inline. The width/height attributes
  // are the ORIGINAL pixels (D2) and only feed aspect-ratio, which is why the
  // unsized single image jumped 135.094x68.547 -> 202x102.
  const uiSource = readFileSync(path.join(ROOT, 'panel', 'attachments-ui.ts'), 'utf8');
  // D3 must not touch multi-image cells: their width comes from the grid and
  // their height from the attributes' ratio. A pinned height there would fight
  // the ratio on every resize and distort the image. Asserted behaviourally in
  // test:attachments-ui (a strip of 2 carries no inline box); pinned here only as
  // a guard on the code path the pure test cannot reach.
  assert.match(uiSource, /if \(known && !multi\) \{/);
  // D3 (@product decision, UI gate rev3): an explicit border-box reserve, because
  // Chrome sizes an unsized img from its alt text and `box-sizing: border-box`
  // counts the 1px border. `attachmentReserveBox` is the pure decision; the
  // browser-measured values are asserted in test:attachments-ui.
  assert.match(uiSource, /export const ATTACHMENT_IMG_BORDER_PX = 1;/);
  assert.match(uiSource, /const reserve = attachmentReserveBox\(width, height\);/);
  assert.match(uiSource, /img.style.width = `\$\{reserve.width\}px`;/);
  assert.match(uiSource, /img.style.height = `\$\{reserve.height\}px`;/);
});

// ---------------------------------------------------------------------------
// v0.5.2 helpers: due-time, doc-controls, remote-support
// ---------------------------------------------------------------------------

const runDueProbe = (tz, body) => {
  const dueUrl = pathToFileURL(path.join(ROOT, 'panel', 'due-time.ts')).href;
  const stdout = execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import * as due from ${JSON.stringify(dueUrl)};\n${body}`,
  ], { env: { ...process.env, TZ: tz }, cwd: ROOT, encoding: 'utf8' });
  return JSON.parse(stdout.trim().split('\n').filter(Boolean).pop());
};

test('v0.5.2 due-time: buildLocalDue round-trip, validation and exact error copy', () => {
  const normal = buildLocalDue(2026, 12, 27, 18);
  assert.equal(normal.ok, true);
  const expected = new Date(2026, 11, 27, 18, 0, 0, 0).getTime();
  assert.equal(normal.dueAt, expected);
  const built = new Date(normal.dueAt);
  assert.deepEqual(
    [built.getFullYear(), built.getMonth(), built.getDate(), built.getHours(), built.getMinutes(), built.getSeconds(), built.getMilliseconds()],
    [2026, 11, 27, 18, 0, 0, 0],
  );
  assert.equal(buildLocalDue(2026, 4, 5, 2).ok, true);
  for (const args of [
    [1999, 12, 31, 23],
    [2100, 1, 1, 0],
    [2026, 2, 31, 12],
    [2026, 2, 29, 12],
    [2026, 13, 1, 12],
    [2026, 0, 10, 12],
    [2026, 4, 31, 12],
    [2026, 1, 1, -1],
    [2026, 1, 1, 24],
    [2026, 1, 1, 1.5],
    [2026, 1.5, 1, 12],
    [2026, 1, 1, Number.NaN],
  ]) {
    assert.deepEqual(buildLocalDue(...args), { ok: false, kind: 'invalid' }, `expected invalid for ${args.join(',')}`);
  }
  const lower = buildLocalDue(2000, 1, 1, 0);
  if (lower.ok) assert.ok(lower.dueAt >= MIN_DUE_AT && lower.dueAt <= MAX_DUE_AT);
  else assert.equal(lower.kind, 'invalid');
  const upper = buildLocalDue(2099, 12, 31, 23);
  if (upper.ok) assert.ok(upper.dueAt >= MIN_DUE_AT && upper.dueAt <= MAX_DUE_AT);
  else assert.equal(upper.kind, 'invalid');
  assert.equal(MIN_DUE_AT, Date.UTC(2000, 0, 1));
  assert.equal(MAX_DUE_AT, Date.UTC(2100, 0, 1));
  assert.equal(DUE_DAY_MS, 86_400_000);

  assert.equal(dueErrorText('invalid'), '截止时间无效，请选择 2000–2100 年之间的日期与小时。');
  assert.equal(dueErrorText('missing'), '该本地时间在夏令时切换时不存在，请选择其他小时。');
  assert.equal(dueErrorText('ambiguous'), '该本地时间在夏令时切换时重复，请选择其他小时。');
  assert.deepEqual(DUE_ERROR_TEXT, {
    invalid: '截止时间无效，请选择 2000–2100 年之间的日期与小时。',
    missing: '该本地时间在夏令时切换时不存在，请选择其他小时。',
    ambiguous: '该本地时间在夏令时切换时重复，请选择其他小时。',
  });
});

test('v0.5.2 due-time: DST missing/ambiguous hours rejected in 60-minute and 30-minute DST zones', () => {
  const dueUrl = pathToFileURL(path.join(ROOT, 'panel', 'due-time.ts')).href;
  const probe = (tz, cases) => JSON.parse(execFileSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import * as due from ${JSON.stringify(dueUrl)};
const cases = ${JSON.stringify(cases)};
console.log(JSON.stringify(cases.map(([y, m, d, h]) => due.buildLocalDue(y, m, d, h))));`,
  ], { env: { ...process.env, TZ: tz }, cwd: ROOT, encoding: 'utf8' }).trim());

  const ny = probe('America/New_York', [[2026, 3, 8, 2], [2026, 11, 1, 1], [2026, 12, 27, 18]]);
  assert.deepEqual(ny[0], { ok: false, kind: 'missing' });
  assert.deepEqual(ny[1], { ok: false, kind: 'ambiguous' });
  assert.equal(ny[2].ok, true);

  const lordHowe = probe('Australia/Lord_Howe', [
    [2026, 10, 4, 2],
    [2026, 4, 5, 1],
    [2026, 4, 5, 2],
    [2026, 3, 8, 3],
  ]);
  assert.deepEqual(lordHowe[0], { ok: false, kind: 'missing' });
  assert.deepEqual(lordHowe[1], { ok: false, kind: 'ambiguous' }, 'Lord Howe repeated 01:30 hour must reject the whole 01 hour');
  assert.deepEqual(lordHowe[2], { ok: true, dueAt: Date.UTC(2026, 3, 4, 15, 30, 0, 0) });
  assert.equal(lordHowe[3].ok, true);
  assert.equal(dueErrorText('missing'), '该本地时间在夏令时切换时不存在，请选择其他小时。');
  assert.equal(dueErrorText('ambiguous'), '该本地时间在夏令时切换时重复，请选择其他小时。');
});

test('v0.5.2 due-time: I2 local 2000/2099 boundaries in UTC+8, UTC-5 and UTC+05:30', () => {
  const rangeError = '截止时间无效，请选择 2000–2100 年之间的日期与小时。';
  const boundaryScript = `
    const lower = due.buildLocalDue(2000, 1, 1, 0);
    const upper = due.buildLocalDue(2099, 12, 31, 23);
    console.log(JSON.stringify({
      lower,
      upper,
      lowerError: lower.ok ? '' : due.dueErrorText(lower.kind),
      upperError: upper.ok ? '' : due.dueErrorText(upper.kind),
    }));`;

  const shanghai = runDueProbe('Asia/Shanghai', boundaryScript);
  assert.deepEqual(shanghai.lower, { ok: false, kind: 'invalid' });
  assert.equal(shanghai.lowerError, rangeError);
  assert.deepEqual(shanghai.upper, { ok: true, dueAt: Date.UTC(2099, 11, 31, 15, 0) });

  const newYork = runDueProbe('America/New_York', boundaryScript);
  assert.deepEqual(newYork.lower, { ok: true, dueAt: Date.UTC(2000, 0, 1, 5, 0) });
  assert.deepEqual(newYork.upper, { ok: false, kind: 'invalid' });
  assert.equal(newYork.upperError, rangeError);

  const kolkata = runDueProbe('Asia/Kolkata', boundaryScript);
  assert.deepEqual(kolkata.lower, { ok: false, kind: 'invalid' });
  assert.equal(kolkata.lowerError, rangeError);
  assert.deepEqual(kolkata.upper, { ok: true, dueAt: Date.UTC(2099, 11, 31, 17, 30) });
});

test('v0.5.2 due-time: I3 Kolkata formatting uses due-instant local fields and hint', () => {
  const result = runDueProbe('Asia/Kolkata', `
    const ts = Date.UTC(2026, 11, 27, 12, 30, 0);
    const upper = Date.UTC(2099, 11, 31, 17, 30, 0);
    const odd = Date.UTC(2026, 11, 27, 12, 45, 15);
    console.log(JSON.stringify({
      fmt: due.formatDueAt(ts),
      fmtShort: due.formatDueAt(ts, false),
      input: due.dueInputValue(ts),
      hint: due.dueNonZeroHint(ts),
      upperFmt: due.formatDueAt(upper),
      upperInput: due.dueInputValue(upper),
      oddFmt: due.formatDueAt(odd),
      oddHint: due.dueNonZeroHint(odd),
    }));`);
  assert.equal(result.fmt, '2026-12-27 18:00');
  assert.equal(result.fmtShort, '12-27 18:00');
  assert.deepEqual(result.input, { date: '2026-12-27', hour: '18' });
  assert.equal(result.hint, '当前截止时间为 2026-12-27 18:00；修改日期或小时后按整点保存。');
  assert.equal(result.upperFmt, '2099-12-31 23:00');
  assert.deepEqual(result.upperInput, { date: '2099-12-31', hour: '23' });
  assert.equal(result.oddFmt, '2026-12-27 18:15');
  assert.equal(result.oddHint, '当前截止时间为 2026-12-27 18:15；修改日期或小时后按整点保存。');
});

test('v0.5.2 due-time: deriveDueState boundaries, formatDueAt/dueInputValue and non-zero hint', () => {
  const now = 1_800_000_000_000;
  assert.equal(deriveDueState(null, 'open', now), 'none');
  assert.equal(deriveDueState(undefined, 'done', now), 'none');
  assert.equal(deriveDueState(now - 1, 'done', now), 'terminal');
  assert.equal(deriveDueState(now + 1000, 'cancelled', now), 'terminal');
  assert.equal(deriveDueState(now, 'open', now), 'soon');
  assert.equal(deriveDueState(now + 1, 'open', now), 'soon');
  assert.equal(deriveDueState(now + DUE_DAY_MS, 'doing', now), 'soon');
  assert.equal(deriveDueState(now + DUE_DAY_MS + 1, 'blocked', now), 'scheduled');
  assert.equal(deriveDueState(now - 1, 'open', now), 'overdue');

  const odd = new Date(2026, 11, 27, 9, 5, 30, 123).getTime();
  assert.equal(formatDueAt(odd), '2026-12-27 09:05');
  assert.equal(formatDueAt(odd, false), '12-27 09:05');
  const midnight = new Date(2026, 0, 2, 0, 0).getTime();
  assert.equal(formatDueAt(midnight), '2026-01-02 00:00');
  assert.equal(formatDueAt(midnight, false), '01-02 00:00');

  assert.deepEqual(dueInputValue(null), { date: '', hour: '18' });
  assert.deepEqual(dueInputValue(undefined), { date: '', hour: '18' });
  assert.deepEqual(dueInputValue(odd), { date: '2026-12-27', hour: '9' });
  assert.deepEqual(dueInputValue(new Date(2026, 0, 2, 0, 30).getTime()), { date: '2026-01-02', hour: '0' });
  assert.equal(dueNonZeroHint(odd), '当前截止时间为 2026-12-27 09:05；修改日期或小时后按整点保存。');
  assert.equal(dueNonZeroHint(new Date(2026, 11, 27, 18, 45).getTime()), '当前截止时间为 2026-12-27 18:45；修改日期或小时后按整点保存。');
});

test('v0.5.2 due-time: P5 four due filters against eight fixtures (done/cancelled with due only in any)', () => {
  const now = 1_800_000_000_000;
  const fixtures = [
    { id: 'a-scheduled', status: 'open', dueAt: now + 2 * DUE_DAY_MS },
    { id: 'a-soon', status: 'doing', dueAt: now + 2 * 3_600_000 },
    { id: 'a-overdue', status: 'blocked', dueAt: now - 1 },
    { id: 'a-none', status: 'open', dueAt: null },
    { id: 'd-due', status: 'done', dueAt: now - DUE_DAY_MS },
    { id: 'd-none', status: 'done', dueAt: null },
    { id: 'c-due', status: 'cancelled', dueAt: now + 2 * 3_600_000 },
    { id: 'c-none', status: 'cancelled', dueAt: null },
  ];
  const visible = (filter) => fixtures
    .filter((fixture) => matchesDueFilter(fixture.dueAt, fixture.status, filter, now))
    .map((fixture) => fixture.id);
  assert.deepEqual(visible('any'), fixtures.map((fixture) => fixture.id));
  assert.deepEqual(visible('overdue'), ['a-overdue']);
  assert.deepEqual(visible('soon'), ['a-soon']);
  assert.deepEqual(visible('none'), ['a-none', 'd-none', 'c-none']);

  assert.equal(matchesDueFilter(now, 'open', 'soon', now), true);
  assert.equal(matchesDueFilter(now, 'open', 'overdue', now), false);
  assert.equal(matchesDueFilter(now + DUE_DAY_MS, 'open', 'soon', now), true);
  assert.equal(matchesDueFilter(now + DUE_DAY_MS + 1, 'open', 'soon', now), false);
  assert.equal(matchesDueFilter(now + DUE_DAY_MS + 1, 'open', 'overdue', now), false);
  assert.equal(matchesDueFilter(now - 1, 'done', 'overdue', now), false);
  assert.equal(matchesDueFilter(now + 1, 'cancelled', 'soon', now), false);
  assert.equal(matchesDueFilter(null, 'cancelled', 'none', now), true);
  assert.equal(matchesDueFilter(0, 'open', 'none', now), false);
  assert.equal(matchesDueFilter(null, 'done', 'any', now), true);
});

test('v0.5.2 doc-controls: scope/search filtering, counts and selection truth table', () => {
  assert.equal(docIsArchived({}), false);
  assert.equal(docIsArchived({ archivedAt: null }), false);
  assert.equal(docIsArchived({ archivedAt: 0 }), true);
  assert.equal(docIsArchived({ archivedAt: 123 }), true);
  assert.equal(docTitleMatches('设计稿 Review', ''), true);
  assert.equal(docTitleMatches('设计稿 Review', '   '), true);
  assert.equal(docTitleMatches('设计稿 Review', ' review '), true);
  assert.equal(docTitleMatches('设计稿 Review', '设计稿'), true);
  assert.equal(docTitleMatches('设计稿 Review', 'draft'), false);
  assert.equal(docTitleMatches('A_B (final) [v2]', '.b'), false);
  assert.equal(docTitleMatches('A_B (final) [v2]', '(final)'), true);

  const docs = [
    { id: 'a', title: 'Alpha plan', archivedAt: null },
    { id: 'b', title: 'Beta notes', archivedAt: null },
    { id: 'c', title: 'Alpha archived', archivedAt: 100 },
    { id: 'd', title: 'Beta archived', archivedAt: 200 },
  ];
  assert.deepEqual(filterDocs(docs, 'active', '').map((doc) => doc.id), ['a', 'b']);
  assert.deepEqual(filterDocs(docs, 'archived', '').map((doc) => doc.id), ['c', 'd']);
  assert.deepEqual(filterDocs(docs, 'active', 'ALP').map((doc) => doc.id), ['a']);
  assert.deepEqual(filterDocs(docs, 'archived', 'alp').map((doc) => doc.id), ['c']);
  assert.deepEqual(filterDocs(docs, 'active', 'zzz'), []);

  assert.deepEqual(computeDocCounts([]), { active: 0, archived: 0, total: 0 });
  assert.deepEqual(computeDocCounts(docs), { active: 2, archived: 2, total: 4 });
  assert.deepEqual(computeDocCounts([
    { archivedAt: null },
    { archivedAt: 0 },
    { archivedAt: 5 },
  ]), { active: 1, archived: 2, total: 3 });

  const selection = preserveArchivedSelection(new Set(['a', 'b', 'c', 'd', 'gone']), docs);
  assert.deepEqual([...selection].sort(), ['c', 'd']);
  assert.equal(preserveArchivedSelection(new Set(['a', 'b']), docs).size, 0);
  assert.equal(preserveArchivedSelection(new Set(['c']), []).size, 0);
  // Recovered-to-active and deleted ids are both dropped, surviving archived ids stay.
  const afterRestore = preserveArchivedSelection(selection, [
    { id: 'c', archivedAt: null },
    { id: 'd', archivedAt: 200 },
  ]);
  assert.deepEqual([...afterRestore], ['d']);

  assert.equal(DOC_BULK_LIMIT, 200);
  assert.equal(DOC_BULK_PREVIEW_LIMIT, 5);
  const many = Array.from({ length: 250 }, (_, index) => `doc-${index}`);
  const capped = selectFirstArchived(many);
  assert.equal(capped.ids.length, 200);
  assert.equal(capped.ids[0], 'doc-0');
  assert.equal(capped.ids[199], 'doc-199');
  assert.equal(capped.truncated, true);
  const exact = selectFirstArchived(many.slice(0, 200));
  assert.equal(exact.ids.length, 200);
  assert.equal(exact.truncated, false);
  assert.deepEqual(selectFirstArchived(['a', 'b', 'a', 'c']), { ids: ['a', 'b', 'c'], truncated: false });
  assert.deepEqual(selectFirstArchived(['a', 'b', 'c'], 2), { ids: ['a', 'b'], truncated: true });
});

test('v0.5.2 doc-controls: bulk preview and delete failure classification copy', () => {
  const docs = Array.from({ length: 7 }, (_, index) => ({ id: `d${index + 1}`, title: `标题 ${index + 1}` }));
  const preview = bulkPreview(docs.map((doc) => doc.id), docs);
  assert.deepEqual(preview, { titles: ['标题 1', '标题 2', '标题 3', '标题 4', '标题 5'], more: 2 });
  assert.deepEqual(bulkPreview(['d2', 'missing', 'd6'], docs), { titles: ['标题 2', '标题 6'], more: 1 });
  assert.deepEqual(bulkPreview([], docs), { titles: [], more: 0 });
  assert.deepEqual(bulkPreview(['d1', 'd2', 'd3'], docs, 2), { titles: ['标题 1', '标题 2'], more: 1 });

  assert.equal(classifyBulkDeleteFailure(400, 'ids must contain 1-200 unique document ids.'), 'limit');
  assert.equal(classifyBulkDeleteFailure(400, 'all ids must exist and are archived; nothing was deleted.'), 'state-changed');
  assert.equal(classifyBulkDeleteFailure(400, 'document archived; nothing was deleted.'), 'state-changed');
  assert.equal(classifyBulkDeleteFailure(500, 'all ids must exist and are archived; nothing was deleted.'), 'state-changed');
  assert.equal(classifyBulkDeleteFailure(400, 'bad request'), 'generic');
  assert.equal(classifyBulkDeleteFailure(500, 'boom'), 'generic');
  assert.equal(classifyBulkDeleteFailure(undefined, 'network down'), 'generic');
  assert.equal(classifyBulkDeleteFailure(400, 'nothing was deleted'), 'generic');

  assert.deepEqual(BULK_ERROR_TEXT, {
    stateChanged: '部分文档状态已变化（可能已恢复为活动或被删除），本次未删除任何文档。请关闭后重新选择。',
    limit: '每次最多删除 200 篇。',
    incomplete: '删除结果不完整，请刷新后核对。',
  });
  assert.equal(`删除失败：${'boom'}`, '删除失败：boom');
});

test('v0.5.2 remote-support: semver, capability, online threshold and four-condition due gate', () => {
  assert.equal(TICKET_DUE_CAPABILITY, 'ticket-due');
  assert.equal(OLD_HUB_DUE_MESSAGE, '当前 Hub 不支持截止时间，请升级 Hub。');
  assert.equal(OLD_NODE_DUE_MESSAGE, '此节点版本低于 v0.5.2，暂不支持截止时间。');

  assert.deepEqual(parseSemver('0.5.2'), { major: 0, minor: 5, patch: 2, prerelease: false });
  assert.deepEqual(parseSemver(' 1.2.3-rc.1 '), { major: 1, minor: 2, patch: 3, prerelease: true });
  assert.deepEqual(parseSemver('1.2.3+build.5'), { major: 1, minor: 2, patch: 3, prerelease: false });
  assert.deepEqual(parseSemver('0.5.2-rc.1+build'), { major: 0, minor: 5, patch: 2, prerelease: true });
  for (const bad of ['', '1.2', 'v1.2.3', '1.2.3.4', '1.x.3', '-1.0.0', '1.2.3-', 'latest']) {
    assert.equal(parseSemver(bad), null, `expected null semver for ${bad}`);
  }
  assert.equal(semverAtLeast('0.5.2'), true);
  assert.equal(semverAtLeast('0.5.1'), false);
  assert.equal(semverAtLeast('0.5.3'), true);
  assert.equal(semverAtLeast('0.5.3-rc.1'), true);
  assert.equal(semverAtLeast('0.6.0'), true);
  assert.equal(semverAtLeast('1.0.0'), true);
  assert.equal(semverAtLeast('0.4.99'), false);
  assert.equal(semverAtLeast('0.5.2-rc.1'), false);
  assert.equal(semverAtLeast('0.5.2-beta'), false);
  assert.equal(semverAtLeast('0.5.2+build'), true);
  assert.equal(semverAtLeast('0.5.2', '0.6.0'), false);
  assert.equal(semverAtLeast('invalid'), false);

  assert.equal(hasHubCapability(['ticket-due', 'other'], 'ticket-due'), true);
  assert.equal(hasHubCapability(['ticket-due-v2'], 'ticket-due'), false);
  assert.equal(hasHubCapability([], 'ticket-due'), false);
  assert.equal(hasHubCapability(null, 'ticket-due'), false);
  assert.equal(hasHubCapability(undefined, 'ticket-due'), false);
  assert.equal(hasHubCapability('ticket-due', 'ticket-due'), false);

  assert.equal(nodeIsOnline(undefined, 5000), false);
  assert.equal(nodeIsOnline(Number.NaN, 5000), false);
  assert.equal(nodeIsOnline(1000, 61_000), true);
  assert.equal(nodeIsOnline(1000, 61_001), false);
  assert.equal(nodeIsOnline(9000, 5000), true);

  const base = {
    capabilities: ['ticket-due'],
    nodeVersion: '0.5.2',
    lastSeenAt: 1000,
    ticketWrites: true,
    syncEnabled: true,
    now: 5000,
  };
  assert.deepEqual(remoteDueGate(base), { supported: true, reason: '', message: '' });
  assert.deepEqual(remoteDueGate({ ...base, ticketWrites: null }), {
    supported: false, reason: 'writes', message: '',
  });
  assert.deepEqual(remoteDueGate({ ...base, ticketWrites: undefined }), {
    supported: false, reason: 'writes', message: '',
  });
  assert.equal(remoteDueGate({ ...base, lastSeenAt: null }).supported, true);
  assert.equal(remoteDueGate({ ...base, lastSeenAt: undefined }).supported, true);
  assert.equal(remoteDueGate({ ...base, syncEnabled: undefined }).supported, true);

  assert.deepEqual(remoteDueGate({ ...base, capabilities: [] }), {
    supported: false, reason: 'hub', message: OLD_HUB_DUE_MESSAGE,
  });
  assert.deepEqual(remoteDueGate({ ...base, capabilities: undefined }), {
    supported: false, reason: 'hub', message: OLD_HUB_DUE_MESSAGE,
  });
  assert.deepEqual(remoteDueGate({ ...base, nodeVersion: null }), {
    supported: false, reason: 'node', message: OLD_NODE_DUE_MESSAGE,
  });
  assert.deepEqual(remoteDueGate({ ...base, nodeVersion: '' }), {
    supported: false, reason: 'node', message: OLD_NODE_DUE_MESSAGE,
  });
  assert.deepEqual(remoteDueGate({ ...base, nodeVersion: '0.5.1' }), {
    supported: false, reason: 'node', message: OLD_NODE_DUE_MESSAGE,
  });
  assert.deepEqual(remoteDueGate({ ...base, nodeVersion: '0.5.2-rc.1' }), {
    supported: false, reason: 'node', message: OLD_NODE_DUE_MESSAGE,
  });
  assert.deepEqual(remoteDueGate({ ...base, lastSeenAt: 1000, now: 62_000 }), {
    supported: false, reason: 'offline', message: '',
  });
  assert.deepEqual(remoteDueGate({ ...base, syncEnabled: false }), {
    supported: false, reason: 'readonly', message: '',
  });
  assert.deepEqual(remoteDueGate({ ...base, ticketWrites: false }), {
    supported: false, reason: 'writes', message: '',
  });
  // Precedence: old Hub is reported first, then old node, offline, readonly, writes.
  assert.equal(remoteDueGate({ ...base, capabilities: [], nodeVersion: '0.1.0' }).reason, 'hub');
  assert.equal(remoteDueGate({ ...base, nodeVersion: '0.1.0', now: 999_999, lastSeenAt: 0 }).reason, 'node');
  assert.equal(remoteDueGate({ ...base, now: 999_999, lastSeenAt: 0, syncEnabled: false }).reason, 'offline');
  assert.equal(remoteDueGate({ ...base, syncEnabled: false, ticketWrites: false }).reason, 'readonly');
  assert.equal(remoteDueGate({ ...base, ticketWrites: false }).reason, 'writes');
});

test('v0.5.2 panel HTML: U4 scope group, due/docs/ticket-doc/remote controls, persistent alerts and exact copy', () => {
  const html = readFileSync(path.join(ROOT, 'panel', 'index.html'), 'utf8');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
  const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  assert.deepEqual(duplicates, [], `duplicate ids: ${duplicates.join(', ')}`);
  const tag = (id) => {
    const match = html.match(new RegExp(`<[^>]*\\bid="${id}"[^>]*>`));
    assert.ok(match, `missing element #${id}`);
    return match[0];
  };
  const sliceBetween = (startMarker, endMarker) => {
    const start = html.indexOf(startMarker);
    assert.ok(start >= 0, `missing ${startMarker}`);
    const end = html.indexOf(endMarker, start + startMarker.length);
    assert.ok(end > start, `missing ${endMarker} after ${startMarker}`);
    return html.slice(start, end);
  };
  const persistentAlert = (id) => {
    const node = tag(id);
    assert.match(node, /role="alert"/, `#${id} must be role=alert`);
    assert.match(node, /class="[^"]*\bhidden\b[^"]*"/, `#${id} must start hidden`);
  };

  // U4: plain button group with aria-pressed, never tab semantics.
  const scopeTag = tag('docs-scope-tabs');
  assert.match(scopeTag, /role="group"/);
  assert.match(scopeTag, /aria-label="文档范围"/);
  assert.match(scopeTag, /tabindex="-1"/);
  const scopeBlock = sliceBetween('id="docs-scope-tabs"', '<div class="doc-search-wrap">');
  assert.doesNotMatch(scopeBlock, /role="tab"|aria-selected|aria-controls|tablist|tabpanel/);
  assert.match(tag('docs-scope-active'), /class="view-tab docs-scope-tab active"/);
  assert.match(tag('docs-scope-active'), /aria-pressed="true"/);
  assert.match(tag('docs-scope-archived'), /class="view-tab docs-scope-tab"/);
  assert.match(tag('docs-scope-archived'), /aria-pressed="false"/);
  assert.ok(html.includes('>全部活动 <span id="docs-active-count" class="view-count">—</span></button>'));
  assert.ok(html.includes('>已归档 <span id="docs-archived-count" class="view-count">—</span></button>'));
  assert.ok(html.includes('<label for="doc-search">搜索文档标题</label>'));
  const docSearchTag = tag('doc-search');
  assert.match(docSearchTag, /type="search"/);
  assert.match(docSearchTag, /aria-label="搜索文档标题"/);
  assert.match(docSearchTag, /aria-describedby="doc-search-help"/);
  assert.ok(html.includes('="搜索文档标题…"'));
  assert.ok(html.includes('<span id="doc-search-help" class="sr-only">仅按标题筛选当前范围，不改变计数。</span>'));
  assert.match(tag('doc-search-clear'), /aria-label="清除搜索"/);
  assert.match(tag('doc-bulk-bar'), /role="region"/);
  assert.match(tag('doc-bulk-bar'), /aria-label="批量清理"/);
  assert.match(tag('doc-bulk-count'), /aria-live="polite"/);
  for (const copy of ['全选当前', '已选 0 篇', '永久删除所选…', '取消选择']) {
    assert.ok(html.includes(copy), `missing bulk bar copy ${copy}`);
  }
  const bulkConfirmTag = tag('doc-bulk-confirm');
  assert.match(bulkConfirmTag, /role="dialog"/);
  assert.match(bulkConfirmTag, /aria-modal="true"/);
  assert.match(bulkConfirmTag, /aria-labelledby="doc-bulk-confirm-title"/);
  assert.match(tag('doc-bulk-confirm-box'), /tabindex="-1"/);
  assert.ok(html.includes('删除后不可恢复。文档内容将从房间文件区移除；工单上的关联文档与消息里的文档引用将无法再打开。'));
  persistentAlert('doc-bulk-confirm-error');
  assert.match(tag('doc-bulk-confirm-error'), /tabindex="-1"/);
  for (const id of ['doc-bulk-confirm-title', 'doc-bulk-confirm-preview', 'doc-bulk-confirm-status', 'doc-bulk-cancel', 'doc-bulk-confirm-btn']) {
    tag(id);
  }

  // Local due filter + detail + editor groups.
  assert.ok(html.includes('<label class="ticket-filter-label" for="ticket-due-filter">截止</label>'));
  assert.match(tag('ticket-due-filter'), /aria-label="按截止筛选"/);
  assert.match(tag('ticket-due-filter'), /aria-describedby="ticket-due-filter-help"/);
  const dueFilterBlock = sliceBetween('id="ticket-due-filter"', '</select>');
  for (const option of ['全部截止', '已逾期', '24 小时内到期', '无截止']) {
    assert.ok(dueFilterBlock.includes(`>${option}</option>`), `missing due filter option ${option}`);
  }
  assert.ok(html.includes('<span id="ticket-due-filter-help" class="sr-only">按截止时间筛选，不隐藏无截止工单。</span>'));
  const detailDueTag = tag('ticket-due-group');
  assert.match(detailDueTag, /role="group"/);
  assert.match(detailDueTag, /aria-labelledby="ticket-due-label"/);
  assert.match(detailDueTag, /aria-describedby="ticket-due-help ticket-due-error"/);
  const detailDue = sliceBetween('id="ticket-due-group"', '<div id="ticket-description"');
  assert.ok(detailDue.includes('<span id="ticket-due-label" class="field-label">截止</span>'));
  assert.ok(detailDue.includes('<label for="ticket-due-date">截止日期</label>'));
  assert.ok(detailDue.includes('<label for="ticket-due-hour">截止小时（本地时间）</label>'));
  const detailDateTag = tag('ticket-due-date');
  assert.match(detailDateTag, /type="date"/);
  assert.match(detailDateTag, /min="2000-01-01"/);
  assert.match(detailDateTag, /max="2099-12-31"/);
  assert.match(detailDateTag, /aria-label="截止日期"/);
  assert.match(detailDateTag, /aria-describedby="ticket-due-help ticket-due-error"/);
  const detailHourTag = tag('ticket-due-hour');
  assert.match(detailHourTag, /aria-label="截止小时（本地时间）"/);
  assert.match(detailHourTag, /aria-describedby="ticket-due-help ticket-due-error"/);
  assert.equal((detailDue.match(/<option value="/g) ?? []).length, 24);
  assert.match(tag('ticket-due-clear'), /aria-label="清除截止时间"/);
  assert.match(tag('ticket-due-clear'), /disabled/);
  assert.ok(html.includes('>清除</button>'));
  assert.match(tag('ticket-due-saving'), /role="status"/);
  assert.ok(html.includes('<p id="ticket-due-help" class="hint"></p>'));
  persistentAlert('ticket-due-error');
  const editorDueTag = tag('ticket-editor-due-group');
  assert.match(editorDueTag, /role="group"/);
  assert.match(editorDueTag, /aria-labelledby="ticket-editor-due-label"/);
  assert.match(editorDueTag, /aria-describedby="ticket-editor-due-error"/);
  const editorDue = sliceBetween('id="ticket-editor-due-group"', '<div class="send-row">');
  assert.ok(editorDue.includes('<span id="ticket-editor-due-label" class="field-label">截止（可选）</span>'));
  assert.ok(editorDue.includes('<label for="ticket-editor-due-date">截止日期</label>'));
  assert.ok(editorDue.includes('<label for="ticket-editor-due-hour">截止小时（本地时间）</label>'));
  const editorDateTag = tag('ticket-editor-due-date');
  assert.match(editorDateTag, /type="date"/);
  assert.match(editorDateTag, /min="2000-01-01"/);
  assert.match(editorDateTag, /max="2099-12-31"/);
  assert.match(editorDateTag, /aria-label="截止日期"/);
  assert.match(editorDateTag, /aria-describedby="ticket-editor-due-error"/);
  const editorHourTag = tag('ticket-editor-due-hour');
  assert.match(editorHourTag, /aria-label="截止小时（本地时间）"/);
  assert.match(editorHourTag, /aria-describedby="ticket-editor-due-error"/);
  assert.match(editorHourTag, /disabled/);
  assert.match(editorDue, /<option value="18" selected>18:00<\/option>/);
  assert.equal((editorDue.match(/<option value="/g) ?? []).length, 24);
  persistentAlert('ticket-editor-due-error');

  // Doc detail relation, archive toggle and editor ticket select.
  assert.ok(html.includes('<label for="doc-ticket-select">所属工单</label>'));
  assert.match(tag('doc-ticket-select'), /aria-describedby="doc-relation-hint doc-relation-error"/);
  tag('doc-relation-hint');
  persistentAlert('doc-relation-error');
  assert.match(tag('doc-relation-error'), /tabindex="-1"/);
  tag('doc-relation-retry');
  assert.match(tag('doc-archive-toggle'), /aria-describedby="doc-actions-error"/);
  assert.match(tag('doc-archive-toggle'), /hidden/);
  assert.ok(html.includes('>归档</button>'));
  persistentAlert('doc-actions-error');
  assert.match(tag('doc-actions-error'), /tabindex="-1"/);
  assert.ok(html.includes('<label class="ticket-field ticket-field-wide" for="doc-editor-ticket">'));
  assert.ok(html.includes('<span>所属工单</span>'));
  assert.match(tag('doc-editor-ticket'), /aria-describedby="doc-editor-ticket-help doc-editor-ticket-error"/);
  assert.ok(html.includes('<span id="doc-editor-ticket-help" class="sr-only">每篇文档最多绑定一个工单；归档状态随工单状态变化。</span>'));
  persistentAlert('doc-editor-ticket-error');
  assert.match(tag('doc-editor-ticket-error'), /tabindex="-1"/);
  tag('doc-editor-ticket-retry');

  // Ticket related docs section + bind row.
  const ticketDocs = sliceBetween('id="ticket-docs-section"', '<div class="ticket-note">');
  assert.ok(ticketDocs.includes('关联文档 <span id="ticket-docs-count">(—)</span>'));
  assert.ok(ticketDocs.includes('>绑定文档</button>'));
  assert.match(tag('ticket-bind-open'), /aria-expanded="false"/);
  persistentAlert('ticket-docs-error');
  assert.match(tag('ticket-docs-error'), /tabindex="-1"/);
  assert.ok(ticketDocs.includes('>重试</button>'));
  assert.ok(ticketDocs.includes('<label for="ticket-bind-doc">选择要绑定的文档</label>'));
  const bindDocTag = tag('ticket-bind-doc');
  assert.match(bindDocTag, /aria-label="选择要绑定的文档"/);
  assert.match(bindDocTag, /aria-describedby="ticket-bind-doc-help ticket-bind-error"/);
  assert.ok(ticketDocs.includes('<label for="ticket-bind-doc-filter">筛选文档</label>'));
  assert.ok(ticketDocs.includes('="按标题筛选文档…"'));
  assert.match(tag('ticket-bind-doc-filter'), /aria-label="筛选文档"/);
  assert.ok(ticketDocs.includes('<p id="ticket-bind-nomatch" class="hint hidden">没有匹配的文档。</p>'));
  assert.match(tag('ticket-bind-confirm'), /disabled/);
  assert.ok(ticketDocs.includes('>绑定</button>'));
  assert.ok(ticketDocs.includes('>取消</button>'));
  persistentAlert('ticket-bind-error');
  assert.match(tag('ticket-bind-error'), /tabindex="-1"/);
  tag('ticket-bind-doc-help');
  tag('ticket-docs-list');

  // Remote docs controls and remote due editor.
  assert.ok(html.includes('<label for="remote-doc-filter">文档范围</label>'));
  assert.match(tag('remote-doc-filter'), /aria-label="文档范围"/);
  const remoteFilter = sliceBetween('id="remote-doc-filter"', '</select>');
  assert.ok(remoteFilter.includes('>活动文档</option>'));
  assert.ok(remoteFilter.includes('>已归档</option>'));
  assert.ok(html.includes('<label for="remote-doc-search">搜索文档标题</label>'));
  const remoteSearchTag = tag('remote-doc-search');
  assert.match(remoteSearchTag, /type="search"/);
  assert.match(remoteSearchTag, /aria-label="搜索文档标题"/);
  assert.match(remoteSearchTag, /aria-describedby="remote-doc-search-help"/);
  assert.ok(html.includes('<span id="remote-doc-search-help" class="sr-only">仅按标题筛选当前范围。</span>'));
  assert.match(tag('remote-doc-search-clear'), /aria-label="清除搜索"/);
  persistentAlert('remote-docs-error');
  assert.ok(html.includes('<button id="remote-docs-retry" class="link-btn hidden" type="button">重试</button>'));
  assert.ok(html.includes('<span id="remote-doc-count" class="view-count">—</span>'));
  assert.ok(html.includes('<span id="remote-docs-counts" class="hint">—</span>'));
  const remoteDueTag = tag('remote-ticket-due-group');
  assert.match(remoteDueTag, /role="group"/);
  assert.match(remoteDueTag, /hidden/);
  assert.match(remoteDueTag, /aria-labelledby="remote-ticket-due-label"/);
  assert.match(remoteDueTag, /aria-describedby="remote-ticket-due-help remote-ticket-due-error"/);
  const remoteDue = sliceBetween('id="remote-ticket-due-group"', '<p id="remote-ticket-due-unsupported"');
  assert.ok(remoteDue.includes('<span id="remote-ticket-due-label" class="field-label">截止（可选）</span>'));
  assert.ok(remoteDue.includes('<label for="remote-ticket-due-date">截止日期</label>'));
  assert.ok(remoteDue.includes('<label for="remote-ticket-due-hour">截止小时（本地时间）</label>'));
  const remoteDateTag = tag('remote-ticket-due-date');
  assert.match(remoteDateTag, /type="date"/);
  assert.match(remoteDateTag, /min="2000-01-01"/);
  assert.match(remoteDateTag, /max="2099-12-31"/);
  assert.match(remoteDateTag, /aria-label="截止日期"/);
  assert.match(remoteDateTag, /aria-describedby="remote-ticket-due-error"/);
  const remoteHourTag = tag('remote-ticket-due-hour');
  assert.match(remoteHourTag, /aria-label="截止小时（本地时间）"/);
  assert.match(remoteHourTag, /aria-describedby="remote-ticket-due-error"/);
  assert.match(remoteHourTag, /disabled/);
  assert.match(remoteDue, /<option value="18" selected>18:00<\/option>/);
  assert.equal((remoteDue.match(/<option value="/g) ?? []).length, 24);
  persistentAlert('remote-ticket-due-error');
  assert.match(tag('remote-ticket-due-unsupported'), /class="hint due-unsupported hidden"/);
  persistentAlert('remote-ticket-create-error');
  assert.match(tag('remote-ticket-create-error'), /tabindex="-1"/);
});

test('v0.5.2 panel CSS: 44px hit areas, focus rings, token-only new styles and S1-A narrow toggle', () => {
  const css = readFileSync(path.join(ROOT, 'panel', 'styles.css'), 'utf8');
  const start = css.indexOf('/* v0.5.2 shared helpers');
  assert.ok(start > 0, 'missing v0.5.2 CSS section');
  const clean = css.slice(start).replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1].split(',').map((part) => part.trim().replace(/\s+/g, ' ')),
    body: match[2],
  }));
  const blocksFor = (selector) => rules.filter((rule) => rule.selectors.includes(selector));
  const expectBody = (selector, pattern) => {
    const blocks = blocksFor(selector);
    assert.ok(blocks.length, `missing CSS rule for ${selector}`);
    assert.ok(blocks.some((rule) => pattern.test(rule.body)), `${selector} missing ${pattern}`);
  };
  const expect44 = (selector) => {
    const blocks = blocksFor(selector);
    assert.ok(blocks.length, `missing CSS rule for ${selector}`);
    assert.ok(
      blocks.some((rule) => /min-height:\s*44px/.test(rule.body) && /min-width:\s*44px/.test(rule.body)),
      `${selector} must have min-height and min-width 44px`,
    );
  };

  // Hit areas >= 44x44 on every new actionable control.
  expect44('.docs-scope-tab');
  expectBody('.docs-controls .search', /min-height:\s*44px/);
  expectBody('.doc-search', /min-height:\s*44px/);
  for (const selector of [
    '#doc-search-clear', '#doc-search-empty-clear', '#doc-bulk-select-all', '#doc-bulk-delete',
    '#doc-bulk-clear', '#doc-bulk-cancel', '#doc-bulk-confirm-btn',
  ]) expect44(selector);
  expectBody('#doc-search-clear', /width:\s*44px/);
  expectBody('#doc-search-clear', /height:\s*44px/);
  expectBody('.doc-select-wrap', /width:\s*44px/);
  expectBody('.doc-select-wrap', /height:\s*44px/);
  expect44('.doc-ticket-chip');
  expectBody('#doc-ticket-select', /min-height:\s*44px/);
  expect44('.doc-actions .secondary');
  expectBody('#doc-editor-ticket', /min-height:\s*44px/);
  for (const selector of ['#ticket-editor-due-date', '#ticket-editor-due-hour', '#ticket-due-date', '#ticket-due-hour', '#ticket-due-clear']) {
    expect44(selector);
  }
  expectBody('.tickets-toolbar .ticket-filters .ticket-filter', /min-height:\s*44px/);
  expect44('#ticket-bind-open');
  expectBody('.ticket-doc-open', /min-height:\s*44px/);
  expect44('.ticket-doc-unbind');
  expectBody('.ticket-bind-row .search', /min-height:\s*44px/);
  expect44('#ticket-bind-confirm');
  expect44('#ticket-bind-cancel');
  for (const selector of ['#remote-doc-filter', '#remote-doc-search', '#remote-docs-retry']) expect44(selector);
  expectBody('#remote-doc-search-clear', /width:\s*44px/);
  expectBody('#remote-doc-search-clear', /height:\s*44px/);
  expect44('.remote-empty .link-btn');
  for (const selector of [
    '#remote-ticket-due-date', '#remote-ticket-due-hour', '#remote-detail-due-date',
    '#remote-detail-due-hour', '#remote-detail-due-clear',
  ]) expect44(selector);

  // New controls get the shared 2px focus ring only on their own rules.
  const focusSelectors = [
    '#ticket-due-filter:focus-visible', '.ticket-due-field input:focus-visible',
    '#docs-scope-active:focus-visible', '#docs-scope-archived:focus-visible', '#doc-search:focus-visible',
    '#doc-search-clear:focus-visible', '#doc-search-empty-clear:focus-visible',
    '#doc-bulk-select-all:focus-visible', '#doc-bulk-delete:focus-visible', '#doc-bulk-clear:focus-visible',
    '#doc-bulk-cancel:focus-visible', '#doc-bulk-confirm-btn:focus-visible', '#doc-bulk-confirm-error:focus',
    '.doc-select:focus-visible', '#doc-ticket-chip:focus-visible', '#doc-ticket-select:focus-visible',
    '#doc-relation-retry:focus-visible', '#doc-archive-toggle:focus-visible', '#doc-export:focus-visible', '#doc-actions-error:focus',
    '#doc-editor-ticket:focus-visible', '#doc-editor-ticket-retry:focus-visible', '#doc-editor-ticket-error:focus',
    '#ticket-bind-open:focus-visible', '#ticket-docs-retry:focus-visible', '#ticket-bind-doc:focus-visible',
    '#ticket-bind-doc-filter:focus-visible', '#ticket-bind-confirm:focus-visible', '#ticket-bind-cancel:focus-visible',
    '#ticket-docs-error:focus', '#ticket-bind-error:focus', '.ticket-doc-open:focus-visible',
    '.ticket-doc-unbind:focus-visible', '#remote-doc-filter:focus-visible', '#remote-doc-search:focus-visible',
    '#remote-doc-search-clear:focus-visible', '#remote-docs-retry:focus-visible',
    '.remote-empty .link-btn:focus-visible', '#remote-ticket-due-date:focus-visible',
    '#remote-ticket-due-hour:focus-visible', '#remote-detail-due-date:focus-visible',
    '#remote-detail-due-hour:focus-visible', '#remote-detail-due-clear:focus-visible',
    '#remote-detail-due-error:focus', '#remote-detail-error:focus', '#remote-ticket-create-error:focus',
  ];
  for (const selector of focusSelectors) {
    expectBody(selector, /outline:\s*2px solid var\(--oc-focus, var\(--oc-primary\)\)/);
    expectBody(selector, /outline-offset:\s*2px/);
  }
  // Global legacy focus rule stays offset 1px.
  assert.match(css, /input:focus-visible \{\s*outline: 2px solid var\(--oc-focus, var\(--oc-primary, #4c8eff\)\);\s*outline-offset: 1px;/);

  // Token discipline: no raw colors, no new --oc-* declarations, only existing tokens.
  const bodies = rules.map((rule) => rule.body).join('\n');
  assert.doesNotMatch(bodies, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(bodies, /\brgba?\(|\bhsla?\(/);
  assert.doesNotMatch(bodies, /(?:^|;)\s*--oc-[a-z0-9-]+\s*:/);
  const tokens = new Set([...clean.matchAll(/var\((--oc-[a-z0-9-]+)/g)].map((match) => match[1]));
  const allowed = [
    '--oc-bg', '--oc-border', '--oc-elevated', '--oc-error', '--oc-fg', '--oc-focus',
    '--oc-hover', '--oc-muted', '--oc-primary', '--oc-primary-text', '--oc-radius',
    '--oc-success-text', '--oc-success',
  ];
  assert.deepEqual([...tokens].filter((token) => !allowed.includes(token)), []);
  assert.match(css, /\.hidden\s*\{\s*display:\s*none/);

  // Due badges use semantic tokens and always pair color with text.
  expectBody('.ticket-due-badge', /background:\s*var\(--oc-bg\)/);
  expectBody('.ticket-due-badge[data-due="overdue"]', /color:\s*var\(--oc-error\)/);
  expectBody('.ticket-due-badge[data-due="soon"]', /color:\s*var\(--oc-primary-text\)/);
  expectBody('.ticket-due[data-due="overdue"]', /color:\s*var\(--oc-error\)/);
  expectBody('.ticket-due[data-due="soon"]', /color:\s*var\(--oc-primary-text\)/);
  expectBody('.ticket-due[data-due="scheduled"]', /color:\s*var\(--oc-muted\)/);
  expectBody('.ticket-due-field', /overflow:\s*visible/);

  // S1-A: narrow media query no longer stacks the room toggle above overlays.
  const firstMedia = css.indexOf('@media (max-width: 700px) {');
  const secondMedia = css.indexOf('@media (max-width: 700px) {', firstMedia + 1);
  assert.ok(firstMedia > 0 && secondMedia > firstMedia);
  const narrow = css.slice(firstMedia, secondMedia);
  const toggleRule = narrow.match(/\.room-drawer-toggle\s*\{[^}]*\}/s)?.[0] ?? '';
  assert.ok(toggleRule, 'missing narrow .room-drawer-toggle rule');
  assert.doesNotMatch(toggleRule, /z-index\s*:/);
});

test('v0.5.2 main.ts wiring: helper imports used, local due, docs scope/bulk delete, doc bindings and ticket docs', () => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  const has = (needle, label = needle) => assert.ok(main.includes(needle), `missing main.ts snippet: ${label}`);
  for (const symbol of [
    'leadAutoHandle', 'leadSessionMatchesQuery', 'leadTitleForId', 'mergeLeadSessions',
    'buildLocalDue', 'deriveDueState', 'dueErrorText', 'dueInputValue', 'dueNonZeroHint', 'formatDueAt', 'matchesDueFilter',
    'BULK_ERROR_TEXT', 'DOC_BULK_LIMIT', 'bulkPreview', 'classifyBulkDeleteFailure', 'computeDocCounts',
    'docIsArchived', 'docTitleMatches', 'filterDocs', 'preserveArchivedSelection', 'selectFirstArchived',
    'remoteDueGate',
  ]) {
    const count = main.match(new RegExp(`\\b${symbol}\\b`, 'g'))?.length ?? 0;
    assert.ok(count >= 2, `${symbol} must be imported and used (found ${count})`);
  }
  assert.equal(main.includes('innerHTML'), false, 'panel rendering must use textContent');

  // 2(a) local due filter, detail draft + validation, editor payload, errors and hint.
  has('return matchesDueFilter(ticket.dueAt, ticket.status, ticketDueFilter, now);');
  has("ticketDueFilter = value === 'overdue' || value === 'soon' || value === 'none' ? value : 'any';");
  has('buildLocalDue(Number(match[1]), Number(match[2]), Number(match[3]), hour)');
  has('buildLocalDue(Number(match[1]), Number(match[2]), Number(match[3]), Number(ticketEditorDueHourEl.value))');
  has('const text = dueErrorText(result.kind);');
  has('showTicketDueError(text);');
  has('ticketDueDateEl.focus();');
  has('showTicketEditorDueError(dueErrorText(result.kind));');
  assert.match(main, /showTicketEditorDueError\(dueErrorText\(result\.kind\)\);\s*ticketEditorDueDateEl\.focus\(\);/);
  has('{ dueAt: sent }');
  has('...(dueAt !== undefined ? { dueAt } : {}),');
  has('保存截止时间失败：${errorMessage(error)}');
  has('dueNonZeroHint(ticketDueServer)');
  has('ticketDueDraft = null;');
  const handleDue = main.slice(
    main.indexOf('function handleTicketDueChange(): void {'),
    main.indexOf('function clearTicketDue(): void {'),
  );
  assert.ok(handleDue.length > 0, 'handleTicketDueChange source must be present');
  assert.match(
    handleDue,
    /if \(!result\.ok\) \{\s*const text = dueErrorText\(result\.kind\);[\s\S]*?ticketDueDraft = ticketDueServer;[\s\S]*?showTicketDueError\(text\);[\s\S]*?clearTicketDueTimer\(\);[\s\S]*?updateTicketDueControlStates\(\);[\s\S]*?ticketDueDateEl\.focus\(\);\s*return;\s*\}/,
  );
  assert.equal(handleDue.includes('service('), false, 'invalid local due must not submit a request');
  assert.equal(handleDue.includes('flushTicketDue()'), false, 'invalid local due must return before flush scheduling');
  assert.match(handleDue, /else scheduleTicketDueFlush\(\);/);
  assert.ok(handleDue.indexOf('if (!result.ok)') < handleDue.indexOf('else scheduleTicketDueFlush();'));
  has('if (ticketDueDraft === ticketDueServer) return;');
  const editorCreate = main.slice(
    main.indexOf('async function createTicketFromEditor(): Promise<void> {'),
    main.indexOf('// Remote Hub (P2)'),
  );
  assert.match(
    editorCreate,
    /if \(!result\.ok\) \{\s*showTicketEditorDueError\(dueErrorText\(result\.kind\)\);\s*ticketEditorDueDateEl\.focus\(\);\s*return;\s*\}/,
  );
  assert.ok(
    editorCreate.indexOf('if (!result.ok)') < editorCreate.indexOf("'POST'"),
    'invalid editor due must return before the create ticket POST',
  );
  const remoteCreate = main.slice(
    main.indexOf('async function createRemoteTicket(): Promise<void> {'),
    main.indexOf('// --- Remote approvals'),
  );
  assert.match(
    remoteCreate,
    /if \(!result\.ok\) \{\s*remoteCreateDueError = dueErrorText\(result\.kind\);\s*syncRemoteCreateDueUi\(\);\s*remoteTicketDueDateEl\.focus\(\);\s*return;\s*\}/,
  );
  assert.ok(
    remoteCreate.indexOf('if (!result.ok)') < remoteCreate.indexOf("service<RemoteCommand>('POST'"),
    'invalid remote create due must return before the command POST',
  );
  assert.match(main, /function showTicketDueError\(message: string\): void \{\s*ticketDueErrorEl\.textContent = message;\s*ticketDueErrorEl\.classList\.remove\('hidden'\);/);
  assert.match(main, /function showTicketEditorDueError\(message: string\): void \{\s*ticketEditorDueErrorEl\.textContent = message;\s*ticketEditorDueErrorEl\.classList\.remove\('hidden'\);/);
  assert.match(main, /ticketDueDateEl\.disabled = locked;[\s\S]*?ticketDueHourEl\.disabled = locked \|\| ticketDueDateEl\.value === '';[\s\S]*?ticketDueClearBtn\.disabled = locked \|\| \(ticketDueServer == null && ticketDueDraft == null\);[\s\S]*?ticketDueGroupEl\.setAttribute\('aria-busy', String\(ticketDueInFlight\)\);/);
  has("ticketEditorDueHourEl.disabled = ticketEditorDueDateEl.value === '';");
  has("ticketEditorDueDateEl.value = '';");
  has("ticketEditorDueHourEl.value = '18';");

  // 2(b) Docs scope/search/counts/selection and bulk delete flow (U2/P2/P3/R7).
  assert.match(main, /function resetDocsForRoom\(\): void \{[\s\S]*?docsScope = 'active';\s*docSearch = '';\s*docSearchEl\.value = '';\s*selectedArchivedIds = new Set\(\);/);
  has("docsScopeActiveBtn.addEventListener('click', () => setDocsScope('active'));");
  has("docsScopeArchivedBtn.addEventListener('click', () => setDocsScope('archived'));");
  assert.match(main, /docSearchEl\.addEventListener\('input', \(\) => \{\s*if \(docSearchEl\.value === docSearch\) return;\s*docSearch = docSearchEl\.value;\s*selectedArchivedIds = new Set\(\);/);
  has('answer.counts ?? computeDocCounts(answer.docs)');
  has('selectedArchivedIds = preserveArchivedSelection(selectedArchivedIds, answer.docs);');
  has('selectedArchivedIds = preserveArchivedSelection(selectedArchivedIds, docs);');
  has('const visible = filterDocs(docs, docsScope, docSearch);');
  has('const result = selectFirstArchived(visible.map((doc) => doc.id), DOC_BULK_LIMIT);');
  has('box.title = `每次最多删除 ${DOC_BULK_LIMIT} 篇`;');
  has('每次最多删除 ${DOC_BULK_LIMIT} 篇，已选择前 ${DOC_BULK_LIMIT} 篇。');
  has('没有匹配“${query}”的已归档文档');
  has('没有匹配“${query}”的活动文档');
  has('还没有已归档的文档');
  has('工单完成或取消时，其绑定的文档会自动归档；未绑定文档可在文档详情中手动归档。');
  has('id = \'doc-search-empty-clear\'');
  has("clear.textContent = '清除搜索';");
  has('docSearchClearBtn.addEventListener(\'click\', () => clearDocSearch(true));');
  has('const ids = [...selectedArchivedIds].slice(0, DOC_BULK_LIMIT);');
  has('docBulkFrozenIds = ids;');
  has('docBulkConfirmTitleEl.textContent = `永久删除 ${ids.length} 篇已归档文档？`;');
  has('const preview = bulkPreview(ids, docs);');
  has('… 等 ${preview.more} 篇');
  has('docBulkConfirmBtn.textContent = `永久删除 ${ids.length} 篇`;');
  has("docBulkCancelBtn.focus();");
  has("docBulkConfirmBtn.textContent = '正在删除…';");
  has("docBulkConfirmBtn.setAttribute('aria-busy', 'true');");
  has('docBulkCancelBtn.disabled = true;');
  has('docBulkConfirmBoxEl.focus();');
  has('/docs/bulk-delete');
  has('const deleted = Array.isArray(answer.deleted) ? answer.deleted : [];');
  has('if (deleted.length !== ids.length) {');
  has('showDocBulkConfirmError(BULK_ERROR_TEXT.incomplete);');
  has('const kind = classifyBulkDeleteFailure(status, raw);');
  has('BULK_ERROR_TEXT.stateChanged');
  has('BULK_ERROR_TEXT.limit');
  has('docBulkAfterError = true;');
  has('docBulkConfirmErrorEl.focus();');
  has('已永久删除 ${ids.length} 篇已归档文档。');
  has("if (!docBulkInFlight) closeDocBulkConfirm();");
  has('const focusables = docBulkFocusable();');
  has('focusables[focusables.length - 1].focus();');
  has('focusables[0].focus();');
  has("docBulkConfirmEl.classList.contains('hidden')");
  assert.match(main, /function maybeCloseBulkConfirmAfterExternalCleanup\(\): void \{[\s\S]*?if \(selectedArchivedIds\.size > 0\) return;[\s\S]*?resetDocBulkConfirmDialog\(\);\s*focusDocScopeArchived\(\);/);
  has('docsScopeArchivedBtn.focus();');

  // 2(c) Doc detail ticket chip/select, archive toggle and editor relation.
  has('{ ticketId: nextId },');
  has('archive ? { archived: true } : { archived: false },');
  has('PATCH');
  has('if (!room || !doc || docActionSaving || doc.ticketId) return;');
  has('const unbound = !doc.ticketId;');
  has("docArchiveToggleBtn.classList.toggle('hidden', !unbound);");
  has("docArchiveToggleBtn.textContent = doc.archivedAt != null ? '恢复' : '归档';");
  assert.match(main, /const chip = document\.createElement\('button'\);\s*chip\.id = 'doc-ticket-chip';\s*chip\.type = 'button';\s*chip\.className = 'link-btn doc-ticket-chip';/);
  has('chip.textContent = boundTicket ? `#${knownNum} · ${boundTicket.title}` : `#${knownNum}`;');
  has('已归档 · ${formatDueAt(doc.archivedAt)}');
  has('归档状态随工单 #${knownNum} 的状态自动变化。');
  has('未绑定工单；可手动归档或恢复。');
  has("docRelationErrorEl.textContent = relationErrorText;");
  has("const relationErrorText = docRelationLoadFailed ? '无法加载工单列表，请重试。' : docRelationSaveError;");
  has('更新所属工单失败：${errorMessage(error)}');
  has('已更新「${updated.title || doc.title}」的所属工单。');
  has('关联工单已结束，文档已归档。');
  has('文档已恢复为活动。');
  has('已归档「${title}」。');
  has('已恢复「${title}」为活动文档。');
  has('if (!ticketLoadFailed) payload.ticketId = ticketValue;');
  has("docEditorTicketErrorEl.textContent = editorTicketLoadFailed ? '无法加载工单列表，请重试。' : '';");
  has("docEditorTicketRetryBtn.classList.toggle('hidden', !editorTicketLoadFailed);");
  has("docEditorTicketRetryBtn.addEventListener('click', retryEditorTickets);");
  has('docTicketSelectEl.addEventListener(\'change\', () => { void changeDocTicket(); });');
  has("docArchiveToggleBtn.addEventListener('click', () => { void toggleDocArchive(); });");

  // 2(c) Ticket related docs section, U3 row semantics, bind/unbind and cascade toasts.
  has("ticketDocsCountEl.textContent = countKnown ? `(${ticketDocs!.length})` : '(—)';");
  has('加载关联文档失败：${ticketDocsError}');
  has("empty.id = 'ticket-docs-empty';");
  has('empty.tabIndex = -1;');
  has("title.textContent = '还没有关联文档。';");
  has('点击“绑定文档”选择一篇；也可在文档详情的“所属工单”中选择本工单。');
  has("item.setAttribute('role', 'group');");
  has("item.setAttribute('aria-label', doc.title);");
  assert.doesNotMatch(main, /item\.tabIndex/);
  assert.doesNotMatch(main, /item\.addEventListener\('click'/);
  has("openBtn.className = 'ticket-doc-open';");
  has("openBtn.setAttribute('aria-label', `打开文档 ${doc.title}`);");
  has("unbindBtn.className = 'ticket-doc-unbind';");
  has("unbindBtn.textContent = '解绑';");
  has("unbindBtn.setAttribute('aria-label', `解绑 ${doc.title}`);");
  has('event.stopPropagation();');
  has('item.append(openBtn, unbindBtn);');
  assert.match(main, /function ticketBindCandidates\(\): Doc\[\] \{[\s\S]*?\.filter\(\(doc\) => doc\.ticketId !== ticket\.id\)[\s\S]*?const archivedA = docIsArchived\(a\) \? 1 : 0;[\s\S]*?return b\.updatedAt - a\.updatedAt;/);
  has('`${doc.title} · rev ${doc.rev}`');
  has(' · 已归档');
  has(' · 当前 #${num}');
  has('docTitleMatches(doc.title, ticketBindFilter)');
  has(".textContent = '选择要绑定的文档…';");
  has('显示 ${filtered.length} / ${all.length} 篇候选');
  has('没有可绑定的文档。');
  has('ticketBindConfirmBtn.disabled = busy || selectDisabled || keep === \'\';');
  has("ticketBindCancelBtn.addEventListener('click', () => closeTicketBindRow(true));");
  has('{ ticketId: ticket.id },');
  has('已将「${doc.title}」绑定到工单 #${ticket.num}。');
  has(' 文档已归档。');
  has('绑定失败：${errorMessage(error)}');
  has("findTicketDocButton('open', doc.id)");
  has('{ ticketId: null },');
  has('已解除「${doc.title}」与工单 #${ticket.num} 的绑定；文档恢复为活动。');
  has("findTicketDocButton('open', nextDocId)");
  has("findTicketDocButton('unbind', doc.id)");
  has('工单 #${answer.ticket.num} 已结束；${boundDocsCount} 篇关联文档已归档。');
  has('工单 #${answer.ticket.num} 已重新打开；${boundDocsCount} 篇关联文档已恢复活动。');
  has('if (patch.status && answer.ticket.status !== previousStatus && boundDocsCount > 0) {');
  has('await loadDocs(true).catch(() => undefined);');
});

test('v0.5.2 main.ts wiring: remote Docs read-only filters/counts and Tickets due gate, touched payload and single-flight', () => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8').replace(/\r\n/g, '\n');
  const has = (needle, label = needle) => assert.ok(main.includes(needle), `missing main.ts snippet: ${label}`);

  // Remote due gate: capabilities + node semver + online + ticketWrites + syncEnabled.
  assert.match(main, /return remoteDueGate\(\{\s*capabilities: detail\.hubCapabilities,\s*nodeVersion: node\?\.version \?\? null,\s*lastSeenAt: node\?\.lastSeenAt \?\? null,\s*ticketWrites: typeof detail\.ticketWrites === 'boolean' \? detail\.ticketWrites : null,\s*syncEnabled: detail\.room\.syncEnabled,\s*now: Date\.now\(\),\s*\}\);/);
  has("remoteTicketDueGroupEl.classList.toggle('hidden', !supported);");
  has("remoteTicketDueUnsupportedEl.textContent = supported ? '' : gate.message;");
  has("remoteTicketDueUnsupportedEl.classList.toggle('hidden', supported || !gate.message);");
  has('remoteTicketDueDateEl.disabled = !supported || remoteCreateSaving;');
  has('remoteTicketDueHourEl.disabled = !supported || remoteCreateSaving || !rawDate;');
  has('const dueSection = gate.supported ? buildRemoteDetailDueSection(ticket) : null;');
  has("unsupported.className = 'hint due-unsupported';");
  has('unsupported.textContent = gate.message;');

  // Remote create due: only send dueAt when supported and valid; persistent error + focus.
  has('if (gate.supported && rawDate) {');
  has('remoteCreateDueError = dueErrorText(result.kind);');
  assert.match(main, /remoteCreateDueError = dueErrorText\(result\.kind\);\s*syncRemoteCreateDueUi\(\);\s*remoteTicketDueDateEl\.focus\(\);\s*return;/);
  has('if (gate.supported && dueAt != null) payload.dueAt = dueAt;');
  has('if (remoteCreateSaving) return;');
  has('remoteCreateSaving = true;');
  has('setRemoteCreateBusy(true);');
  has('remoteTicketTitleEl.disabled = busy;');
  has('remoteTicketDescriptionEl.disabled = busy;');
  has('remoteTicketPriorityEl.disabled = busy;');
  has('remoteTicketCancelBtn.disabled = busy;');
  has('remoteTicketCreateBtn.disabled = busy;');
  has("remoteTicketCreateBtn.setAttribute('aria-busy', 'true');");
  has('if (succeeded) {\n      showRemoteTicketEditor(false);\n    } else {');
  has('remoteCreateError = `工单创建失败：${reason}`;');
  has('remoteCreateError = `工单创建失败：${message}`;');
  has('remoteTicketCreateErrorEl.textContent = remoteCreateError;');
  has("remoteTicketCreateErrorEl.classList.toggle('hidden', !remoteCreateError);");
  has('if (remoteCreateError) remoteTicketCreateErrorEl.focus();');
  has("remoteTicketEditorEl.classList.toggle('hidden', !show);");
  has("remoteTicketDueDateEl.value = '';");
  has("remoteTicketDueHourEl.value = '18';");

  // Remote detail due: touched-only payload keeps non-zero server values bit-for-bit.
  has('touched: false');
  has('draft.touched = true;');
  has('if (!remoteDetailDueDraft.touched) {');
  has('remoteDetailDueDraft.date = initial.date;');
  has('remoteDetailDueDraft.hour = initial.hour;');
  has('dueNonZeroHint(ticket.dueAt)');
  has('&& !draft.touched');
  has('if (gate.supported && draft && draft.touched) {');
  has('remoteDetailDueError = dueErrorText(result.kind);');
  assert.match(main, /if \(result\.dueAt !== \(ticket\.dueAt \?\? null\)\) dueAtForPayload = result\.dueAt;/);
  has('...(dueAtForPayload !== undefined ? { dueAt: dueAtForPayload } : {}),');
  has('保存截止时间失败：${reason}');
  has('保存截止时间失败：${message}');
  has('更新工单失败：${reason}');
  has('更新工单失败：${message}');
  has("actionError.id = 'remote-detail-error';");
  has("actionError.setAttribute('role', 'alert');");
  has('actionError.tabIndex = -1;');
  has('if (!remoteKey || remoteDetailSaving) return;');
  has('remoteDetailSaving = true;');
  has('setRemoteDetailBusy(true);');
  has("remoteTicketDetailEl.setAttribute('aria-busy', String(remoteDetailSaving));");
  has('control.disabled = true;');
  has('remoteDetailSaving = false;');
  has('if (!ui.date.disabled) ui.date.focus();');
  has('else if (ui) ui.error.focus();');
  has("remoteTicketDetailEl.querySelector<HTMLElement>('#remote-detail-error')?.focus();");
  has("section.setAttribute('role', 'group');");
  has("label.textContent = '截止';");
  has("dateLabel.htmlFor = 'remote-detail-due-date';");
  has("dateInput.id = 'remote-detail-due-date';");
  has("hourSelect.id = 'remote-detail-due-hour';");
  has("clear.id = 'remote-detail-due-clear';");
  has("clear.textContent = '清除';");
  has("help.id = 'remote-detail-due-help';");
  has("error.id = 'remote-detail-due-error';");
  has("error.setAttribute('role', 'alert');");
  has('error.tabIndex = -1;');
  has('draft.date = \'\';');
  has('dateInput.focus();');
  has('remoteDetailDueDraft = null;');

  // Remote Docs: counts, scope/search, read-only rows, archived banner, errors/retry and safe text.
  has('const counts = detail ? (detail.docCounts ?? computeDocCounts(detail.docs)) : null;');
  has("if (!detail) remoteDocCountEl.textContent = '—';");
  has("remoteDocsCountsEl.textContent = counts\n    ? `活动文档 ${counts.active} · 已归档 ${counts.archived}`\n    : '—';");
  has('remoteDocFilterEl.value = remoteDocScope;');
  has('remoteDocFilterEl.disabled = !detail;');
  has('remoteDocSearchEl.disabled = !detail;');
  has('remoteDocSearchClearEl.disabled = !detail;');
  has('remoteDocSearchClearEl.classList.toggle(\'hidden\', !remoteDocQuery.trim());');
  has('const filtered = filterDocs(detail.docs, remoteDocScope, remoteDocQuery);');
  has('remoteDocsErrorEl.textContent = remoteDocsError;');
  has("remoteDocsErrorEl.classList.toggle('hidden', !remoteDocsError);");
  has("remoteDocsRetryBtn.classList.toggle('hidden', !remoteDocsError);");
  has('if (remoteDetailError) {');
  has('没有匹配“${query}”的文档。');
  has('还没有已归档的文档。');
  has('Hub 上没有这个房间的文档。');
  has("clear.textContent = '清除搜索';");
  assert.match(main, /const text = document\.createElement\('div'\);\s*text\.textContent = `没有匹配“\$\{query\}”的文档。`;/);
  has('const ticketLabel = remoteDocTicketLabel(doc, detail);');
  has('return num != null ? `#${num}` : \'已绑定\';');
  has('subText += ` · ${ticketLabel}`;');
  has("subText += ' · 已归档';");
  has('metaText += ` · 所属工单 ${ticketLabel}`;');
  has("banner.className = 'remote-archived-banner';");
  has('banner.textContent = `已归档 · ${formatDueAt(doc.archivedAt)}（只读）${ticketNum != null ? ` · 原工单 #${ticketNum}` : \'\'}`;');
  has('remoteDocsError = `加载文档失败：${remoteErrorMessage(error)}`;');
  has('remoteDocsRetryDocId = docId;');
  has('if (remoteDocsRetryDocId) {\n    void openRemoteDoc(remoteDocsRetryDocId);\n    return;\n  }');
  has('remoteDocsError = `加载文档失败：${remoteDetailError}`;');
  has('remoteDocsRetryDocId = \'\';');
  has('remoteDocCountEl.textContent = \'—\';');
  has('remoteDocsCountsEl.textContent = \'—\';');
  has("remoteDocScope = 'active';");
  has("remoteDocQuery = '';");
  has("remoteDocFilterEl.value = 'active';");
  has("remoteDocSearchEl.value = '';");
  has("remoteDocsRetryBtn.addEventListener('click', retryRemoteDocs);");
  has("remoteDocSearchClearEl.addEventListener('click', () => clearRemoteDocSearch(true));");
  assert.match(main, /remoteDocFilterEl\.addEventListener\('change', \(\) => \{\s*remoteDocScope = remoteDocFilterEl\.value === 'archived' \? 'archived' : 'active';\s*renderRemoteDocs\(\);/);
  assert.match(main, /remoteDocSearchEl\.addEventListener\('input', \(\) => \{\s*remoteDocQuery = remoteDocSearchEl\.value;\s*renderRemoteDocs\(\);/);
  assert.match(main, /if \(event\.key !== 'Escape'\) return;\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*clearRemoteDocSearch\(true\);/);

  // Remote Tickets due display: row subtext + detail meta/badges.
  has('subText += ` · 截止 ${formatDueAt(ticket.dueAt, false)}`;');
  has("if (dueState === 'overdue') subText += ' · 已逾期';");
  has("else if (dueState === 'soon') subText += ' · 即将到期';");
  has('meta.append(document.createTextNode(` · 截止 ${formatDueAt(ticket.dueAt)}`));');
  has("badge.textContent = dueState === 'overdue' ? '已逾期' : '即将到期';");
  has('remoteTicketDetailEl.append(dueSection);');
  has("remoteTicketCreateErrorEl.textContent = '';");
  has("remoteTicketCreateErrorEl.classList.add('hidden');");
  has("remoteTicketDueErrorEl.textContent = '';");
  has("remoteTicketDueUnsupportedEl.textContent = '';");
  has('if (remoteTicketDetail?.id === ticket.id) {\n      renderRemoteTickets();\n      if (!succeeded) {');
});

test('D1 ticket editor server 400: persistent near-field alert, focus and recovery contract', () => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  const editorStart = main.indexOf('async function createTicketFromEditor(): Promise<void> {');
  const editorCreate = main.slice(
    editorStart,
    main.indexOf('function remoteErrorMessage(', editorStart),
  );
  assert.ok(editorCreate.length > 0, 'createTicketFromEditor source must be present');
  const catchAt = editorCreate.indexOf('} catch (error) {');
  assert.ok(catchAt >= 0, 'createTicketFromEditor must have a failure catch path');
  const catchBlock = editorCreate.slice(catchAt);
  assert.match(catchBlock, /ticketEditorStatusEl\.textContent = errorMessage\(error\);/, 'existing status banner remains');
  assert.match(
    catchBlock,
    /showTicketEditorDueError\([^)]*\);\s*ticketEditorDueDateEl\.focus\(\);/,
    'server 400 catch must show the persistent near-field role=alert and focus the due date',
  );
  assert.ok(
    catchBlock.indexOf('showTicketEditorDueError') < catchBlock.indexOf('toastError'),
    'near-field error must not be toast-only',
  );
  assert.match(
    catchBlock,
    /creatingTicket = false;\s+ticketEditorSaveBtn\.disabled = false;/,
    'in-progress recovery must still re-enable save after failure',
  );
  const detailDue = main.slice(
    main.indexOf('async function flushTicketDue(): Promise<void> {'),
    main.indexOf('async function applyTicketChange('),
  );
  assert.match(detailDue, /showTicketDueError\(text\);[\s\S]*?ticketDueDraft = ticketDueServer;[\s\S]*?openTicket\(ticketId, \{ keepDueError: true, focusDue: true \}\);/);
});

test('Markdown service export: fixed path feedback, busy state, toast and no focus/scroll side effects', () => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  const css = readFileSync(path.join(ROOT, 'panel', 'styles.css'), 'utf8');
  const html = readFileSync(path.join(ROOT, 'panel', 'index.html'), 'utf8');
  const from = main.indexOf('async function exportCurrentDoc(): Promise<void> {');
  const handler = main.slice(from, main.indexOf('function ticketSelectOptionLabel(', from));
  assert.ok(from > 0 && handler.length > 500);
  assert.match(handler, /if \(docExportInFlight\) return;/);
  assert.match(handler, /setAttribute\('aria-busy', 'true'\)/);
  assert.match(handler, /seq !== docExportSeq/);
  assert.match(handler, /showDocExportSuccess\(answer\.path\)/);
  assert.match(handler, /notifyDocExportToast\(docExportSuccessToast\(answer\.path\)\)/);
  assert.match(handler, /notifyDocExportToast\(docExportErrorToast\(message\)\)/);
  assert.doesNotMatch(handler, /\.focus\(|scrollTop\s*=|\.disabled\s*=|renderDocBody|clipboard|createObjectURL/);
  const slot = css.match(/\.doc-export-feedback\s*\{[^}]*\}/s)?.[0] ?? '';
  for (const rule of ['height: 36px', 'min-height: 36px', 'max-height: 36px', 'overflow-y: auto', 'overflow-wrap: anywhere']) assert.ok(slot.includes(rule), rule);
  assert.match(html, /id="doc-export-status"[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"/);
  assert.match(html, /id="doc-export-error"[^>]*role="alert"[^>]*aria-atomic="true"/);
  assert.equal(main.includes('已开始下载 .md'), false);
});

// ---------------------------------------------------------------------------
// v0.5.5 ticket P0: assignee truth, due five states, Chinese chrome and layout
// ---------------------------------------------------------------------------

class TicketFakeText {
  constructor(text) {
    this.nodeType = 3;
    this.textContent = text;
  }
}

class TicketFakeElement {
  constructor(tag) {
    this.tagName = tag;
    this.nodeType = 1;
    this.className = '';
    this.dataset = {};
    this.children = [];
    this.ownText = '';
  }

  append(...nodes) {
    for (const node of nodes) this.children.push(node);
  }

  replaceChildren(...nodes) {
    this.children = [...nodes];
    this.ownText = '';
  }

  set textContent(value) {
    this.ownText = String(value);
    this.children = [];
  }

  get textContent() {
    if (!this.children.length) return this.ownText;
    return this.children.map((child) => child.textContent).join('');
  }
}

class TicketFakeOption {
  constructor(text, value) {
    this.text = text;
    this.value = value ?? text;
  }
}

class TicketFakeSelect {
  constructor() {
    this.options = [];
    this.value = '';
  }

  replaceChildren(...nodes) {
    this.options = nodes;
  }
}

const loadTicketHelpers = (room = { members: [] }, titles = {}) => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  const start = main.indexOf('const TICKET_STATUS_LABEL: Record<TicketStatus, string> = {');
  const end = main.indexOf('function renderTicketBadge(): void {', start);
  assert.ok(start > 0 && end > start, 'ticket helper slice must be present');
  const summaryStart = main.indexOf('function ticketSummaryItem(label: string, value: Node): HTMLDivElement {');
  const summaryEnd = main.indexOf('function renderTicketDetail(', summaryStart);
  assert.ok(summaryStart > 0 && summaryEnd > summaryStart, 'ticketSummaryItem slice must be present');
  const source = `
let ticketAssigneeFilter = '';
let ticketFilter = 'active';
let ticketDueFilter = 'any';
let ticketsLoading = false;
const ticketAssigneeFilterEl = new FakeSelect();
const ticketEditorAssigneeEl = new FakeSelect();
${transformSync(main.slice(start, end), { loader: 'ts' }).code}
${transformSync(main.slice(summaryStart, summaryEnd), { loader: 'ts' }).code}
globalThis.__ticketApi = {
  TICKET_STATUS_LABEL, TICKET_PRIORITY_LABEL, USER_ASSIGNEE_VALUE,
  assigneeIsUser, assigneeLabel, isActiveTicket, ticketCreatorLabel, ticketActorLabel,
  fillAssigneeSelect, fillEditorAssignees, ticketChip, renderTicketAssigneeFilter,
  matchesTicketFilter, matchesTicketAssigneeFilter, matchesTicketDueFilter, ticketDueElement,
  ticketSummaryItem,
  get filter() { return ticketAssigneeFilter; },
  setFilter(value) { ticketAssigneeFilter = value; },
  filterEl: ticketAssigneeFilterEl,
  editorAssigneeEl: ticketEditorAssigneeEl,
};
`;
  const sandbox = {
    FakeSelect: TicketFakeSelect,
    Option: TicketFakeOption,
    document: {
      createElement: (tag) => new TicketFakeElement(tag),
      createTextNode: (text) => new TicketFakeText(text),
    },
    handleTag: (handle) => `@${handle}`,
    selectedRoom: () => room,
    sessionTitle: (sessionId) => titles[sessionId] ?? '',
    formatDueAt,
    deriveDueState,
    console,
  };
  const context = vm.createContext(sandbox);
  new vm.Script(source, { filename: 'ticket-helpers.js' }).runInContext(context);
  return context.__ticketApi;
};

test('v0.5.5 ticket P0: assignee truth U1-U4 across label, detail/editor select and filter paths', () => {
  const room = {
    members: [
      { handle: 'dev', sessionId: 's-dev' },
      { handle: 'ui', sessionId: 's-ui' },
    ],
  };
  const api = loadTicketHelpers(room, { 's-dev': '开发' });

  // U1: user本人 handle='you'
  assert.equal(api.assigneeIsUser({ handle: 'you' }), true);
  assert.equal(api.assigneeLabel({ handle: 'you' }), '我（用户）');
  const selUser = new TicketFakeSelect();
  api.fillAssigneeSelect(selUser, { handle: 'you' });
  assert.equal(selUser.value, 'you');
  assert.ok(selUser.options.some((option) => option.value === 'you' && option.text === '我（用户）'));

  // U2: ordinary agent { handle: 'dev' } (no sessionId) is never treated as the user
  assert.equal(api.assigneeIsUser({ handle: 'dev' }), false);
  assert.equal(api.assigneeLabel({ handle: 'dev' }), '@dev');
  assert.equal(api.assigneeLabel({ handle: 'ui' }), '@ui');
  const selDev = new TicketFakeSelect();
  api.fillAssigneeSelect(selDev, { handle: 'dev' });
  assert.equal(selDev.value, 'dev');
  assert.ok(selDev.options.some((option) => option.value === 'dev' && option.text === '开发（@dev）'));

  // U3: unassigned null
  assert.equal(api.assigneeIsUser(null), false);
  assert.equal(api.assigneeLabel(null), '未指派');
  const selNone = new TicketFakeSelect();
  api.fillAssigneeSelect(selNone, null);
  assert.equal(selNone.value, '');
  assert.ok(selNone.options.some((option) => option.value === '' && option.text === '未指派'));

  // U4: member who left the room keeps the handle (never falls back to unassigned/user)
  assert.equal(api.assigneeIsUser({ handle: 'oldbot' }), false);
  assert.equal(api.assigneeLabel({ handle: 'oldbot' }), '@oldbot（已不在房间）');
  const selOld = new TicketFakeSelect();
  api.fillAssigneeSelect(selOld, { handle: 'oldbot' });
  assert.equal(selOld.value, 'oldbot');
  const oldOption = selOld.options.find((option) => option.value === 'oldbot');
  assert.ok(oldOption, 'off-room assignee option must keep value=handle');
  assert.equal(oldOption.text, '@oldbot（已不在房间）');

  // New-ticket editor assignee options: Chinese, no off-room option, reset to unassigned.
  api.fillEditorAssignees();
  assert.deepEqual(api.editorAssigneeEl.options.map((option) => [option.text, option.value]), [
    ['未指派', ''],
    ['我（用户）', 'you'],
    ['开发（@dev）', 'dev'],
    ['@ui', 'ui'],
  ]);
  assert.equal(api.editorAssigneeEl.value, '');

  // Assignee filter options and values (member:handle, never sessionId).
  api.renderTicketAssigneeFilter();
  assert.deepEqual(api.filterEl.options.map((option) => [option.text, option.value]), [
    ['所有人', ''],
    ['我（用户）', 'you'],
    ['开发（@dev）', 'member:dev'],
    ['@ui', 'member:ui'],
    ['未指派', 'none'],
  ]);

  const ticket = (assignee) => ({ assignee });
  api.setFilter('you');
  assert.equal(api.matchesTicketAssigneeFilter(ticket({ handle: 'you' })), true);
  assert.equal(api.matchesTicketAssigneeFilter(ticket({ handle: 'dev' })), false);
  assert.equal(api.matchesTicketAssigneeFilter(ticket(null)), false);
  api.setFilter('member:dev');
  assert.equal(api.matchesTicketAssigneeFilter(ticket({ handle: 'dev' })), true);
  assert.equal(api.matchesTicketAssigneeFilter(ticket({ handle: 'you' })), false);
  assert.equal(api.matchesTicketAssigneeFilter(ticket(null)), false);
  api.setFilter('none');
  assert.equal(api.matchesTicketAssigneeFilter(ticket(null)), true);
  assert.equal(api.matchesTicketAssigneeFilter(ticket({ handle: 'dev' })), false);
  api.setFilter('member:oldbot');
  assert.equal(api.matchesTicketAssigneeFilter(ticket({ handle: 'oldbot' })), true);
  api.setFilter('');
  assert.equal(api.matchesTicketAssigneeFilter(ticket(null)), true);

  // Stale member filter resets to 所有人 when the member is no longer in the room.
  api.setFilter('member:oldbot');
  api.renderTicketAssigneeFilter();
  assert.equal(api.filter, '');
  assert.equal(api.filterEl.value, '');

  // Creator / actor labels are local to tickets (unknown/user/agent).
  assert.equal(api.ticketCreatorLabel(undefined), '未知');
  assert.equal(api.ticketCreatorLabel({ kind: 'user', handle: 'you' }), '我（用户）');
  assert.equal(api.ticketCreatorLabel({ kind: 'agent', handle: 'dev' }), '@dev');
  assert.equal(api.ticketActorLabel(undefined), '未知');
  assert.equal(api.ticketActorLabel({ kind: 'user', handle: 'you' }), '我（用户）');
  assert.equal(api.ticketActorLabel({ kind: 'agent', handle: 'ui' }), '@ui');
});

test('v0.5.5 ticket P0: ticketDueElement five states in list/detail and summary item DOM', () => {
  const api = loadTicketHelpers({ members: [] }, {});
  const dueAt = new Date(2026, 11, 27, 18, 0, 0, 0).getTime();

  // none: explicit 无截止, never null, for every status
  for (const status of ['open', 'doing', 'done', 'cancelled']) {
    const el = api.ticketDueElement({ status, dueAt: null }, 'none');
    assert.equal(el.className, 'ticket-due');
    assert.equal(el.dataset.due, 'none');
    assert.equal(el.textContent, '无截止');
    assert.equal(el.children.length, 0);
  }

  // scheduled: muted-style plain text, no badge, short/full formats differ
  const scheduled = api.ticketDueElement({ status: 'open', dueAt }, 'scheduled');
  assert.equal(scheduled.dataset.due, 'scheduled');
  assert.equal(scheduled.textContent, '截止 12-27 18:00');
  assert.equal(scheduled.children.some((child) => child.className === 'ticket-due-badge'), false);
  const scheduledFull = api.ticketDueElement({ status: 'open', dueAt }, 'scheduled', true);
  assert.equal(scheduledFull.textContent, '截止 2026-12-27 18:00');

  // soon: badge with data-due before the text
  const soon = api.ticketDueElement({ status: 'doing', dueAt }, 'soon');
  assert.equal(soon.dataset.due, 'soon');
  assert.equal(soon.children[0].className, 'ticket-due-badge');
  assert.equal(soon.children[0].dataset.due, 'soon');
  assert.equal(soon.children[0].textContent, '即将到期');
  assert.equal(soon.textContent, '即将到期截止 12-27 18:00');
  const soonFull = api.ticketDueElement({ status: 'doing', dueAt }, 'soon', true);
  assert.equal(soonFull.textContent, '即将到期截止 2026-12-27 18:00');

  // overdue: badge with data-due before the text
  const overdue = api.ticketDueElement({ status: 'blocked', dueAt }, 'overdue');
  assert.equal(overdue.dataset.due, 'overdue');
  assert.equal(overdue.children[0].className, 'ticket-due-badge');
  assert.equal(overdue.children[0].dataset.due, 'overdue');
  assert.equal(overdue.children[0].textContent, '已逾期');
  assert.equal(overdue.textContent, '已逾期截止 12-27 18:00');

  // terminal: keeps the time, never a badge or overdue/soon wording
  for (const status of ['done', 'cancelled']) {
    const terminal = api.ticketDueElement({ status, dueAt }, 'terminal', true);
    assert.equal(terminal.dataset.due, 'terminal');
    assert.equal(terminal.children.length, 1);
    assert.equal(terminal.textContent, '截止 2026-12-27 18:00');
    assert.equal(terminal.textContent.includes('已逾期'), false);
    assert.equal(terminal.textContent.includes('即将到期'), false);
  }

  // Summary item DOM: <div class="ticket-summary-item"><dt>…</dt><dd>…</dd></div>
  const value = new TicketFakeElement('span');
  value.textContent = '已阻塞';
  const item = api.ticketSummaryItem('状态', value);
  assert.equal(item.tagName, 'div');
  assert.equal(item.className, 'ticket-summary-item');
  assert.equal(item.children.length, 2);
  assert.equal(item.children[0].tagName, 'dt');
  assert.equal(item.children[0].textContent, '状态');
  assert.equal(item.children[1].tagName, 'dd');
  assert.equal(item.children[1].children[0], value);
});

test('v0.5.5 ticket P0: main.ts source contract for assignee, due, summary, copy and boundaries', () => {
  const main = readFileSync(path.join(ROOT, 'panel', 'main.ts'), 'utf8');
  const sliceBetween = (startMarker, endMarker) => {
    const start = main.indexOf(startMarker);
    assert.ok(start >= 0, `missing ${startMarker}`);
    const end = main.indexOf(endMarker, start + startMarker.length);
    assert.ok(end > start, `missing ${endMarker} after ${startMarker}`);
    return main.slice(start, end);
  };
  const has = (needle, label = needle) => assert.ok(main.includes(needle), `missing main.ts snippet: ${label}`);

  // D1: TicketSummary.assignee narrowed; unique handle === 'you' judgement.
  assert.match(main, /\n  assignee: \{ handle: string \} \| null;\r?\n/);
  const assigneeIsUserSrc = sliceBetween('function assigneeIsUser(', 'function assigneeLabel(');
  assert.match(assigneeIsUserSrc, /return assignee !== null && assignee\.handle === 'you';/);
  assert.doesNotMatch(assigneeIsUserSrc, /sessionId|!\s*assignee\b/);
  const assigneeLabelSrc = sliceBetween('function assigneeLabel(', 'function isActiveTicket(');
  assert.ok(assigneeLabelSrc.includes("if (!assignee) return '未指派';"));
  assert.ok(assigneeLabelSrc.includes("if (assigneeIsUser(assignee)) return '我（用户）';"));
  assert.ok(assigneeLabelSrc.includes("member.handle === assignee.handle"));
  assert.ok(assigneeLabelSrc.includes('（已不在房间）'));
  assert.doesNotMatch(assigneeLabelSrc, /sessionId/);

  // D3: select/filter values never carry sessionId (except sessionTitle(member.sessionId) label lookup).
  const noTitleSessionId = (source, label) => {
    const stripped = source.replace(/sessionTitle\(member\.sessionId\)/g, 'sessionTitle(member)');
    assert.equal(stripped.includes('sessionId'), false, `${label} must not use sessionId for option values/filtering`);
  };
  const fillAssigneeSrc = sliceBetween('function fillAssigneeSelect(', 'function fillEditorAssignees(');
  noTitleSessionId(fillAssigneeSrc, 'fillAssigneeSelect');
  assert.ok(fillAssigneeSrc.includes("new Option('未指派', '')"));
  assert.ok(fillAssigneeSrc.includes("new Option('我（用户）', USER_ASSIGNEE_VALUE)"));
  assert.ok(fillAssigneeSrc.includes('`${handleTag(current.handle)}（已不在房间）`, current.handle'));
  assert.doesNotMatch(fillAssigneeSrc, /current\.sessionId/);
  assert.match(fillAssigneeSrc, /:\s*assigneeIsUser\(current\)\s*\?\s*USER_ASSIGNEE_VALUE\s*:\s*current\.handle;/);
  const fillEditorSrc = sliceBetween('function fillEditorAssignees(', 'function setNonDueTicketControlsEnabled(');
  noTitleSessionId(fillEditorSrc, 'fillEditorAssignees');
  assert.ok(fillEditorSrc.includes('`${title}（${handleTag(member.handle)}）`'));
  const filterRenderSrc = sliceBetween('function renderTicketAssigneeFilter(', 'function matchesTicketFilter(');
  noTitleSessionId(filterRenderSrc, 'renderTicketAssigneeFilter');
  assert.ok(filterRenderSrc.includes("new Option('所有人', '')"));
  assert.ok(filterRenderSrc.includes("new Option('我（用户）', USER_ASSIGNEE_VALUE)"));
  assert.ok(filterRenderSrc.includes("`member:${member.handle}`"));
  assert.ok(filterRenderSrc.includes("new Option('未指派', 'none')"));
  const filterMatchSrc = sliceBetween('function matchesTicketAssigneeFilter(', 'function matchesTicketDueFilter(');
  assert.equal(filterMatchSrc.includes('sessionId'), false, 'matchesTicketAssigneeFilter must not read sessionId');
  assert.ok(filterMatchSrc.includes("ticketAssigneeFilter.startsWith('member:')"));
  assert.ok(filterMatchSrc.includes('ticket.assignee?.handle === handle'));

  // D4/D5: due element always returns a span, explicit none, badge data-due, terminal without badge.
  const dueSrc = sliceBetween('function ticketDueElement(', 'function renderTicketBadge(');
  assert.ok(dueSrc.includes('function ticketDueElement(ticket: TicketSummary, dueState: DueState, full = false): HTMLSpanElement {'));
  assert.equal(dueSrc.includes('| null'), false);
  assert.ok(dueSrc.includes("due.textContent = '无截止';"));
  assert.ok(dueSrc.includes('badge.dataset.due = dueState;'));
  assert.ok(dueSrc.includes('badge.textContent = dueState === \'overdue\' ? \'已逾期\' : \'即将到期\';'));
  assert.ok(dueSrc.includes('formatDueAt(ticket.dueAt, full)'));
  assert.doesNotMatch(dueSrc, /terminal.*badge|badge.*terminal/);

  // D8: detail summary built with createElement/text nodes, 7 items in exact order, no innerHTML.
  const summarySrc = sliceBetween('function ticketSummaryItem(', 'function renderTicketDetail(');
  assert.ok(summarySrc.includes("item.className = 'ticket-summary-item';"));
  assert.ok(summarySrc.includes("const dt = document.createElement('dt');"));
  assert.ok(summarySrc.includes("const dd = document.createElement('dd');"));
  assert.ok(summarySrc.includes('dt.textContent = label;'));
  assert.equal(summarySrc.includes('innerHTML'), false);
  const detailSrc = sliceBetween('function renderTicketDetail(', 'async function openTicket(');
  assert.ok(detailSrc.includes('const now = Date.now();'));
  assert.ok(detailSrc.includes('const dueState = deriveDueState(ticket.dueAt, ticket.status, now);'));
  assert.ok(detailSrc.includes("summary.className = 'ticket-summary';"));
  assert.match(
    detailSrc,
    /ticketSummaryItem\('状态'[\s\S]*ticketSummaryItem\('优先级'[\s\S]*ticketSummaryItem\('负责人'[\s\S]*ticketSummaryItem\('截止'[\s\S]*ticketSummaryItem\('创建者'[\s\S]*ticketSummaryItem\('创建时间'[\s\S]*ticketSummaryItem\('更新时间'/,
  );
  assert.ok(detailSrc.includes('ticketDueElement(ticket, dueState, true)'));
  assert.ok(detailSrc.includes('ticketCreatorLabel(ticket.createdBy)'));
  assert.ok(detailSrc.includes('ticketMetaEl.replaceChildren(summary);'));
  for (const bad of ['opened by', ' priority ·', 'assigned to', 'updated ${', 'docAuthorLabel', 'formatWhen', 'innerHTML']) {
    assert.equal(detailSrc.includes(bad), false, `renderTicketDetail must not contain ${bad}`);
  }
  assert.equal(main.includes('innerHTML'), false, 'panel rendering must use textContent');

  // D6/D7: local copy, full-width colon, formatDueAt for ticket timestamps, event.text untouched.
  const listSrc = sliceBetween('function renderTicketList(', 'async function loadTickets(');
  assert.ok(listSrc.includes('assignee.textContent = `负责人：${assigneeLabel(ticket.assignee)}`;'));
  assert.ok(listSrc.includes('when.textContent = `更新 ${formatDueAt(ticket.updatedAt, false)}`;'));
  assert.ok(listSrc.includes('sub.append(assignee, due, when);'));
  assert.ok(listSrc.includes('? `${ticketActorLabel(ticket.lastEvent.by)}：${ticket.lastEvent.text}`'));
  for (const bad of ['assigned to', 'unassigned', 'formatWhen', 'No tickets yet', 'No active tickets', 'No matching tickets', 'priority ·', 'opened by']) {
    assert.equal(listSrc.includes(bad), false, `renderTicketList must not contain ${bad}`);
  }
  for (const copy of ['没有匹配的工单', '还没有工单', '没有活动工单', '点击“新建工单”创建需要负责人和历史的工单；Agent 也可用 room_ticket_create 与 room_ticket_update 创建和更新同一批工单。', '所有工单都已完成或已取消。将状态筛选切换到“全部”查看历史记录。', '没有工单符合当前筛选。调整状态或负责人筛选查看更多工单。']) {
    assert.ok(listSrc.includes(copy), `missing list copy: ${copy}`);
  }
  const historySrc = sliceBetween('function renderTicketHistory(', 'function hideTicketDueError(');
  assert.ok(historySrc.includes("empty.textContent = '暂无历史记录。';"));
  assert.ok(historySrc.includes('`${ticketActorLabel(event.by)} · ${formatDueAt(event.ts)}`'));
  assert.ok(historySrc.includes('`仅显示最近 ${shown.length} 条，共 ${events.length} 条事件。`'));
  assert.ok(historySrc.includes('text.textContent = event.text;'));
  assert.ok(historySrc.includes('events.length > 100 ? events.slice(-100) : events'));
  assert.equal(historySrc.includes('formatWhen'), false);
  const openSrc = sliceBetween('async function openTicket(', 'function closeTicket(');
  assert.ok(openSrc.includes("ticketTitleEl.textContent = '工单';"));
  assert.ok(openSrc.includes("ticketDescriptionEl.textContent = '正在加载…';"));
  assert.equal(openSrc.includes("ticketTitleEl.textContent = 'Ticket'"), false);
  const noteSrc = sliceBetween('async function addTicketNote(', 'function hideTicketEditorDueError(');
  assert.ok(noteSrc.includes("'已为工单添加备注。'"));
  const editorSrc = sliceBetween('function openTicketEditor(', '// Remote Hub (P2)');
  assert.ok(editorSrc.includes("ticketEditorStatusEl.textContent = '指派给 Agent 会唤醒它一次；指派给我（用户）不会唤醒。';"));
  assert.ok(editorSrc.includes("ticketEditorStatusEl.textContent = '正在创建…';"));
  assert.ok(editorSrc.includes('message: `已创建 #${answer.ticket.num}「${answer.ticket.title}」${assignee ? `，负责人：${assigneeLabel(assignee)}` : \'\'}。`'));
  for (const bad of ['Creating…', 'Created #', 'Assigning to an agent', 'for ${assigneeLabel']) {
    assert.equal(editorSrc.includes(bad), false, `ticket editor must not contain ${bad}`);
  }
  assert.ok(detailSrc.includes("empty.textContent = '暂无描述。';"));
  assert.equal(detailSrc.includes('No description.'), false);

  // D10/D11: no aria-live added inside local ticket code; chat signal card / remote hub untouched.
  const ticketRegion = sliceBetween('// Room tickets', '// Remote Hub (P2)');
  assert.equal(ticketRegion.includes('aria-live'), false, 'P0 must not add aria-live');
  assert.ok(main.includes('function parseTicketSignal('));
  assert.ok(main.includes('function ticketEventNode('));
  assert.ok(ticketRegion.includes("new Option('未指派', '')") || ticketRegion.includes('未指派'));
});

test('v0.5.5 panel HTML: ticket P0 Chinese copy, aria labels, zh-CN roots and untouched shell', () => {
  const html = readFileSync(path.join(ROOT, 'panel', 'index.html'), 'utf8');
  const tag = (id) => {
    const match = html.match(new RegExp(`<[^>]*\\bid="${id}"[^>]*>`));
    assert.ok(match, `missing element #${id}`);
    return match[0];
  };
  const sliceBetween = (startMarker, endMarker) => {
    const start = html.indexOf(startMarker);
    assert.ok(start >= 0, `missing ${startMarker}`);
    const end = html.indexOf(endMarker, start + startMarker.length);
    assert.ok(end > start, `missing ${endMarker} after ${startMarker}`);
    return html.slice(start, end);
  };

  // D11: shared shell stays English; only the three local ticket roots get lang=zh-CN.
  assert.ok(html.includes('<html lang="en">'));
  assert.ok(html.includes('<button id="tab-tickets" class="view-tab" type="button" role="tab" aria-selected="false" aria-controls="view-tickets">Tickets <span id="tickets-count" class="view-count"></span></button>'));
  assert.match(tag('view-tickets'), /lang="zh-CN"/);
  for (const [id, label] of [['ticket-overlay', '工单详情'], ['ticket-editor', '新建工单']]) {
    const node = tag(id);
    assert.match(node, /role="dialog"/);
    assert.match(node, /aria-modal="true"/);
    assert.match(node, new RegExp(`aria-label="${label}"`));
    assert.match(node, /lang="zh-CN"/);
  }

  // Toolbar copy, options and aria labels.
  assert.match(tag('ticket-filter'), /aria-label="按状态筛选工单"/);
  const statusFilter = sliceBetween('id="ticket-filter"', '</select>');
  for (const [value, text] of [['active', '活动'], ['all', '全部'], ['open', '待处理'], ['doing', '进行中'], ['blocked', '已阻塞'], ['done', '已完成'], ['cancelled', '已取消']]) {
    assert.ok(statusFilter.includes(`<option value="${value}">${text}</option>`), `missing status filter option ${value}=${text}`);
  }
  assert.match(tag('ticket-assignee-filter'), /aria-label="按负责人筛选工单"/);
  assert.match(tag('ticket-assignee-filter'), /title="按负责人筛选工单"/);
  assert.match(tag('refresh-tickets'), /title="刷新工单"/);
  assert.match(tag('refresh-tickets'), /aria-label="刷新工单"/);
  assert.ok(html.includes('>新建工单</button>'));

  // Detail overlay copy, labels, options and note/history chrome.
  assert.ok(html.includes('<strong id="ticket-title">工单</strong>'));
  assert.match(tag('ticket-close'), /aria-label="关闭工单详情"/);
  assert.ok(html.includes('<span>状态</span>'));
  assert.ok(html.includes('<span>优先级</span>'));
  assert.ok(html.includes('<span>负责人</span>'));
  const detailStatus = sliceBetween('id="ticket-status"', '</select>');
  for (const [value, text] of [['open', '待处理'], ['doing', '进行中'], ['blocked', '已阻塞'], ['done', '已完成'], ['cancelled', '已取消']]) {
    assert.ok(detailStatus.includes(`<option value="${value}">${text}</option>`), `missing detail status option ${value}=${text}`);
  }
  const detailPriority = sliceBetween('id="ticket-priority"', '</select>');
  for (const [value, text] of [['urgent', '紧急'], ['high', '高'], ['normal', '普通'], ['low', '低']]) {
    assert.ok(detailPriority.includes(`<option value="${value}">${text}</option>`), `missing detail priority option ${value}=${text}`);
  }
  const noteInput = tag('ticket-note-input');
  assert.match(noteInput, /aria-label="添加备注"/);
  assert.match(noteInput, /="给工单历史添加备注…"/);
  assert.ok(html.includes('>添加备注</button>'));
  assert.ok(html.includes('<div class="section-label">历史</div>'));

  // New-ticket editor copy, labels, placeholders, options and busy/initial hints.
  assert.ok(html.includes('<strong>新建工单</strong>'));
  assert.match(tag('ticket-editor-close'), /aria-label="关闭新建工单"/);
  assert.match(tag('ticket-editor-title'), /aria-label="标题"/);
  assert.match(tag('ticket-editor-title'), /="简短任务标题"/);
  assert.match(tag('ticket-editor-description'), /aria-label="描述"/);
  assert.match(tag('ticket-editor-description'), /="需要完成什么？支持 Markdown。"/);
  assert.ok(html.includes('<option value="normal" selected>普通</option>'));
  const editorPriority = sliceBetween('id="ticket-editor-priority"', '</select>');
  for (const [value, text] of [['normal', '普通'], ['high', '高'], ['urgent', '紧急'], ['low', '低']]) {
    assert.ok(editorPriority.includes(`>${text}</option>`) && editorPriority.includes(`value="${value}"`), `missing editor priority ${value}=${text}`);
  }
  assert.ok(html.includes('<span id="ticket-editor-status" class="hint">指派给 Agent 会唤醒它一次；指派给我（用户）不会唤醒。</span>'));
  assert.ok(html.includes('>创建</button>'));

  // No English ticket chrome left in the local ticket blocks; no aria-live added.
  const ticketsView = sliceBetween('id="view-tickets"', 'id="view-docs"');
  for (const bad of ['Active', 'In progress', 'Refresh tickets', 'New ticket', 'Filter tickets by', 'aria-label="Filter']) {
    assert.equal(ticketsView.includes(bad), false, `tickets view still contains ${bad}`);
  }
  const ticketOverlay = sliceBetween('id="ticket-overlay"', 'id="doc-bulk-confirm"');
  for (const bad of ['>Status<', '>Priority<', '>Assignee<', '>Open<', '>In progress<', '>Blocked<', '>Urgent<', '>High<', '>Normal<', '>Low<', 'aria-label="Ticket"', 'aria-label="Close"', 'Add a note', 'Add note', '>History<', 'aria-label="New ticket"', 'Short task title', 'What needs to be done', '>Create<', 'Assigning to an agent', 'New ticket']) {
    assert.equal(ticketOverlay.includes(bad), false, `ticket overlay/editor still contains ${bad}`);
  }
  assert.equal(ticketsView.includes('aria-live'), false, 'ticket list view must not add aria-live');
  assert.equal(ticketOverlay.includes('aria-live'), false, 'ticket overlays must not add aria-live');
  assert.ok(ticketOverlay.includes('<span id="ticket-due-label" class="field-label">截止</span>'));
  assert.ok(ticketOverlay.includes('关联文档 <span id="ticket-docs-count">(—)</span>'));
});

test('v0.5.5 panel CSS: ticket P0 title clamp, summary grid, due non-color cues, responsive and 44px/focus', () => {
  const css = readFileSync(path.join(ROOT, 'panel', 'styles.css'), 'utf8');
  const start = css.indexOf('/* v0.5.2 shared helpers');
  assert.ok(start > 0, 'missing v0.5.2 CSS section');
  const clean = css.slice(start).replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1].split(',').map((part) => part.trim().replace(/\s+/g, ' ')),
    body: match[2],
  }));
  const blocksFor = (selector) => rules.filter((rule) => rule.selectors.includes(selector));
  const expectBody = (selector, pattern) => {
    const blocks = blocksFor(selector);
    assert.ok(blocks.length, `missing CSS rule for ${selector}`);
    assert.ok(blocks.some((rule) => pattern.test(rule.body)), `${selector} missing ${pattern}`);
  };
  const expect44 = (selector) => {
    const blocks = blocksFor(selector);
    assert.ok(blocks.length, `missing CSS rule for ${selector}`);
    assert.ok(
      blocks.some((rule) => /min-height:\s*44px/.test(rule.body) && /min-width:\s*44px/.test(rule.body)),
      `${selector} must have min-height and min-width 44px`,
    );
  };

  // List row: two-line title, status chip pinned right, head top-aligned.
  expectBody('.ticket-row-head', /align-items:\s*flex-start/);
  expectBody('.ticket-row-head .ticket-chip[data-kind="status"]', /margin-left:\s*auto/);
  expectBody('.ticket-title', /display:\s*-webkit-box/);
  expectBody('.ticket-title', /-webkit-line-clamp:\s*2/);
  expectBody('.ticket-title', /white-space:\s*normal/);
  expectBody('.ticket-title', /overflow-wrap:\s*anywhere/);

  // Detail title wraps fully; only the two ticket overlays top-align their head.
  expectBody('#ticket-title', /white-space:\s*normal/);
  expectBody('#ticket-title', /overflow-wrap:\s*anywhere/);
  expectBody('#ticket-overlay .overlay-head', /align-items:\s*flex-start/);
  expectBody('#ticket-editor .overlay-head', /align-items:\s*flex-start/);

  // Summary dl grid: 4 columns default, card style, dt/dd typography.
  expectBody('.ticket-summary', /display:\s*grid/);
  expectBody('.ticket-summary', /grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
  expectBody('.ticket-summary', /gap:\s*8px/);
  expectBody('.ticket-summary-item', /border:\s*1px solid var\(--oc-border\)/);
  expectBody('.ticket-summary-item', /border-radius:\s*8px/);
  expectBody('.ticket-summary-item', /padding:\s*10px 12px/);
  expectBody('.ticket-summary-item', /background:\s*color-mix\(in oklab,\s*var\(--oc-fg\)\s*3%,\s*transparent\)/);
  expectBody('.ticket-summary dt', /color:\s*var\(--oc-muted\)/);
  expectBody('.ticket-summary dt', /font-size:\s*0\.6875rem/);
  expectBody('.ticket-summary dt', /font-weight:\s*600/);
  expectBody('.ticket-summary dd', /color:\s*var\(--oc-fg\)/);
  expectBody('.ticket-summary dd', /font-size:\s*0\.75rem/);
  expectBody('.ticket-summary dd', /overflow-wrap:\s*anywhere/);
  expectBody('.ticket-summary .ticket-due', /flex-wrap:\s*wrap/);
  expectBody('.ticket-summary .ticket-due', /white-space:\s*normal/);

  // Due none + non-color badge cues (shape/border/weight/symbol) kept alongside existing colors.
  expectBody('.ticket-due[data-due="none"]', /color:\s*var\(--oc-muted\)/);
  expectBody('.ticket-due-badge', /background:\s*var\(--oc-bg\)/);
  expectBody('.ticket-due-badge[data-due="overdue"]', /color:\s*var\(--oc-error\)/);
  expectBody('.ticket-due-badge[data-due="soon"]', /color:\s*var\(--oc-primary-text\)/);
  expectBody('.ticket-due[data-due="overdue"]', /color:\s*var\(--oc-error\)/);
  expectBody('.ticket-due[data-due="soon"]', /color:\s*var\(--oc-primary-text\)/);
  expectBody('.ticket-due[data-due="scheduled"]', /color:\s*var\(--oc-muted\)/);
  expectBody('.ticket-due-badge[data-due="overdue"]', /border-style:\s*solid/);
  expectBody('.ticket-due-badge[data-due="overdue"]', /border-radius:\s*4px/);
  expectBody('.ticket-due-badge[data-due="overdue"]', /font-weight:\s*700/);
  expectBody('.ticket-due-badge[data-due="overdue"]::before', /content:\s*"◆"/);
  expectBody('.ticket-due-badge[data-due="soon"]', /border-style:\s*dashed/);
  expectBody('.ticket-due-badge[data-due="soon"]', /border-radius:\s*999px/);
  expectBody('.ticket-due-badge[data-due="soon"]', /font-weight:\s*600/);
  expectBody('.ticket-due-badge[data-due="soon"]::before', /content:\s*"▲"/);

  // Responsive P0 media blocks (all occurrences in the P0 section).
  const p0Start = css.indexOf('/* v0.5.5 ticket P0:');
  assert.ok(p0Start > 0, 'missing v0.5.5 ticket P0 CSS section');
  const p0 = css.slice(p0Start);
  const mediaBlocks = (query) => {
    const results = [];
    let from = 0;
    while (true) {
      const idx = p0.indexOf(query, from);
      if (idx < 0) break;
      const open = p0.indexOf('{', idx);
      let depth = 0;
      let i = open;
      for (; i < p0.length; i += 1) {
        if (p0[i] === '{') depth += 1;
        else if (p0[i] === '}') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      assert.ok(i < p0.length, `unclosed ${query}`);
      results.push(p0.slice(open + 1, i));
      from = i + 1;
    }
    return results;
  };
  const expectMedia = (query, pattern) => {
    const blocks = mediaBlocks(query);
    assert.ok(blocks.length, `missing media ${query}`);
    assert.ok(blocks.some((block) => pattern.test(block)), `${query} missing ${pattern}`);
  };
  expectMedia('@media (max-width: 610px)', /\.ticket-summary\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  expectMedia('@media (max-width: 610px)', /\.tickets-toolbar\s*\{[^}]*flex-direction:\s*column[^}]*align-items:\s*stretch/);
  expectMedia('@media (max-width: 610px)', /\.tickets-toolbar \.ticket-filters\s*\{[^}]*display:\s*grid[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  expectMedia('@media (max-width: 610px)', /\.ticket-filter-label\s*\{[^}]*display:\s*none/);
  expectMedia('@media (max-width: 610px)', /#refresh-tickets\s*\{[^}]*width:\s*44px[^}]*height:\s*44px/);
  expectMedia('@media (max-width: 610px)', /#new-ticket\s*\{[^}]*min-height:\s*44px/);
  expectMedia('@media (max-width: 610px)', /#ticket-note-input\s*\{[^}]*flex:\s*1 1 100%/);
  expectMedia('@media (max-width: 610px)', /\.ticket-row \.ticket-due\s*\{[^}]*flex-wrap:\s*wrap[^}]*white-space:\s*normal/s);
  expectMedia('@media (max-width: 610px)', /#ticket-editor \.send-row\s*\{[^}]*flex-wrap:\s*wrap/);
  expectMedia('@media (max-width: 479px)', /\.ticket-summary\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  expectMedia('@media (min-width: 480px) and (max-width: 610px)', /\.tickets-toolbar \.ticket-filters\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  expectMedia('@media (min-width: 480px) and (max-width: 610px)', /#ticket-due-filter\s*\{[^}]*grid-column:\s*1 \/ -1/);

  // 44px targets and focus-visible rings added by P0.
  for (const selector of [
    '#refresh-tickets', '#new-ticket', '#ticket-close', '#ticket-editor-close', '#ticket-note-add',
    '#ticket-docs-retry', '#ticket-status', '#ticket-priority', '#ticket-assignee',
    '#ticket-editor-title', '#ticket-editor-description', '#ticket-editor-priority',
    '#ticket-editor-assignee', '#ticket-editor-save', '#ticket-note-input', '.ticket-row',
    '.ticket-list .secondary', '#ticket-description .secondary',
  ]) expect44(selector);
  for (const selector of [
    '#refresh-tickets:focus-visible', '#new-ticket:focus-visible', '#ticket-close:focus-visible',
    '#ticket-editor-close:focus-visible', '#ticket-note-add:focus-visible', '#ticket-note-input:focus-visible',
    '#ticket-docs-retry:focus-visible', '#ticket-status:focus-visible', '#ticket-priority:focus-visible',
    '#ticket-assignee:focus-visible', '#ticket-editor-title:focus-visible',
    '#ticket-editor-description:focus-visible', '#ticket-editor-priority:focus-visible',
    '#ticket-editor-assignee:focus-visible', '#ticket-editor-save:focus-visible',
    '.ticket-row:focus-visible', '.ticket-list .secondary:focus-visible',
    '#ticket-description .secondary:focus-visible',
  ]) {
    expectBody(selector, /outline:\s*2px solid var\(--oc-focus, var\(--oc-primary\)\)/);
    expectBody(selector, /outline-offset:\s*2px/);
  }
});

test('v0.5.5 ticket P0 hotfix: scrollable ticket rows keep content height and never shrink', () => {
  const css = readFileSync(path.join(ROOT, 'panel', 'styles.css'), 'utf8');
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1].split(',').map((part) => part.trim().replace(/\s+/g, ' ')),
    body: match[2],
  }));
  const blocksFor = (selector) => rules.filter((rule) => rule.selectors.includes(selector));
  const expectBody = (selector, pattern) => {
    const blocks = blocksFor(selector);
    assert.ok(blocks.length, `missing CSS rule for ${selector}`);
    assert.ok(blocks.some((rule) => pattern.test(rule.body)), `${selector} missing ${pattern}`);
  };

  // The scrollable column must stay a flex column with gap and the row must have
  // a non-shrinking flex declaration as its final flex setting.
  expectBody('.ticket-list', /display:\s*flex/);
  expectBody('.ticket-list', /flex-direction:\s*column/);
  expectBody('.ticket-list', /gap:\s*6px/);
  expectBody('.ticket-list', /overflow-y:\s*auto/);
  const rowBlocks = blocksFor('.ticket-row');
  const flexValues = [];
  for (const rule of rowBlocks) {
    const flex = rule.body.match(/(?:^|;)\s*flex\s*:\s*([^;]+)/);
    if (flex) flexValues.push(flex[1].trim().replace(/\s+/g, ' '));
    const shrink = rule.body.match(/(?:^|;)\s*flex-shrink\s*:\s*([^;]+)/);
    if (shrink) assert.equal(shrink[1].trim(), '0', '.ticket-row must never set a non-zero flex-shrink');
  }
  assert.ok(flexValues.length > 0, '.ticket-row must declare flex');
  assert.equal(flexValues.at(-1), '0 0 auto', '.ticket-row final flex must be 0 0 auto (no shrink)');

  // The hotfix must not drop the 44px touch target or the two-line title clamp.
  assert.ok(
    rowBlocks.some((rule) => /min-height:\s*44px/.test(rule.body) && /min-width:\s*44px/.test(rule.body)),
    '.ticket-row must keep its 44px minimum size',
  );
  expectBody('.ticket-title', /-webkit-line-clamp:\s*2/);
  expectBody('.ticket-title', /white-space:\s*normal/);
  expectBody('.ticket-title', /overflow-wrap:\s*anywhere/);
  assert.ok(css.includes('/* v0.5.5 ticket P0 hotfix (#87)'), 'missing #87 hotfix section');
});

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
