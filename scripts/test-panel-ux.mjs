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

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
