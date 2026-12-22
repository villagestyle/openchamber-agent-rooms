import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  assert.match(rule('.room-drawer-toggle'), /z-index:\s*42/);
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
  assert.match(media, /\.room-drawer-toggle\s*\{[^}]*z-index:\s*42/s);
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

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
