// Horizontal member strip helpers (#43).
//
// The strip keeps native touch pan-x and keyboard Tab order. Desktop mice get
// an explicit wheel-to-horizontal mapping and press-and-drag panning; both
// release the gesture at an edge so vertical page/feed scrolling is not
// hijacked. Pure helpers stay free of DOM access so the panel bundle and Node
// tests share the exact same rules.

export type MemberStripMetrics = {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
};

export type WheelPanResult = {
  scrollLeft: number;
  delta: number;
  handled: boolean;
  atEdge: boolean;
};

export const STRIP_DRAG_THRESHOLD = 4;
export const STRIP_CLICK_MOVE_THRESHOLD = 8;
export const STRIP_CLICK_SCROLL_THRESHOLD = 4;

export function clampScrollLeft(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  if (!Number.isFinite(max) || max <= 0) return 0;
  return Math.max(0, Math.min(max, value));
}

export function wheelPanDelta(deltaX: number, deltaY: number, deltaMode = 0, pageSize = 0): number {
  const scale = deltaMode === 1 ? 16 : deltaMode === 2 ? Math.max(1, pageSize) : 1;
  const x = Number.isFinite(deltaX) ? deltaX * scale : 0;
  const y = Number.isFinite(deltaY) ? deltaY * scale : 0;
  // A regular vertical wheel is the common desktop case: map it to the
  // horizontal axis. Trackpad horizontal gestures keep their own delta.
  return Math.abs(y) >= Math.abs(x) ? y : x;
}

// Convert a wheel gesture into a horizontal scroll. `handled: false` means the
// caller must not call preventDefault: either there is nothing to scroll or the
// strip is already at the edge in that direction, so the browser keeps its
// normal page/feed scroll behavior.
export function computeWheelPan(
  metrics: MemberStripMetrics,
  deltaX: number,
  deltaY: number,
  deltaMode = 0,
  options: { ctrlKey?: boolean } = {},
): WheelPanResult {
  const max = Math.max(0, metrics.scrollWidth - metrics.clientWidth);
  const current = clampScrollLeft(metrics.scrollLeft, max);
  if (options.ctrlKey) return { scrollLeft: current, delta: 0, handled: false, atEdge: false };
  const delta = wheelPanDelta(deltaX, deltaY, deltaMode, metrics.clientWidth);
  if (!delta || max <= 0) return { scrollLeft: current, delta: 0, handled: false, atEdge: max > 0 };
  const next = clampScrollLeft(current + delta, max);
  const handled = Math.abs(next - current) > 0.01;
  return {
    scrollLeft: handled ? next : current,
    delta: handled ? next - current : 0,
    handled,
    atEdge: !handled,
  };
}

export function computeDragScroll(
  startScrollLeft: number,
  startX: number,
  currentX: number,
  metrics: { scrollWidth: number; clientWidth: number },
): number {
  const max = Math.max(0, metrics.scrollWidth - metrics.clientWidth);
  return clampScrollLeft(startScrollLeft - (currentX - startX), max);
}

export function shouldSuppressStripClick(
  pointer: { x: number; y: number; scrollLeft: number },
  click: { clientX: number; clientY: number },
  currentScrollLeft: number,
  thresholds: { move?: number; scroll?: number } = {},
): boolean {
  const move = thresholds.move ?? STRIP_CLICK_MOVE_THRESHOLD;
  const scroll = thresholds.scroll ?? STRIP_CLICK_SCROLL_THRESHOLD;
  return Math.abs(click.clientX - pointer.x) > move
    || Math.abs(click.clientY - pointer.y) > move
    || Math.abs(currentScrollLeft - pointer.scrollLeft) > scroll;
}

// Scroll just enough to bring an item inside the strip viewport, leaving room
// for the left padding and the right-edge fade. Never touches page scroll.
export function computeRevealScrollLeft(
  scrollLeft: number,
  viewportLeft: number,
  viewportRight: number,
  itemLeft: number,
  itemRight: number,
  options: { paddingLeft?: number; paddingRight?: number; maxScroll?: number } = {},
): number {
  const paddingLeft = options.paddingLeft ?? 8;
  const paddingRight = options.paddingRight ?? 24;
  const maxScroll = options.maxScroll ?? Number.POSITIVE_INFINITY;
  const current = Math.max(0, Number.isFinite(scrollLeft) ? scrollLeft : 0);
  const visibleLeft = viewportLeft + paddingLeft;
  const visibleRight = viewportRight - paddingRight;
  let next = current;
  if (itemLeft < visibleLeft) {
    next = current - (visibleLeft - itemLeft);
  } else if (itemRight > visibleRight) {
    next = current + (itemRight - visibleRight);
  }
  // An item wider than the visible track keeps its left edge visible.
  if (itemLeft < visibleLeft && itemRight > visibleRight) {
    next = current - (visibleLeft - itemLeft);
  }
  return clampScrollLeft(next, maxScroll);
}

type StripRect = { left: number; right: number; width?: number; height?: number };

type StripPointerState = {
  pointerId: number;
  x: number;
  y: number;
  scrollLeft: number;
  dragging: boolean;
  captured: boolean;
};

type StripElement = HTMLElement & {
  setPointerCapture?: (pointerId: number) => void;
  releasePointerCapture?: (pointerId: number) => void;
};

export type AttachMemberStripOptions = {
  onScroll?: () => void;
  dragThreshold?: number;
};

export function attachMemberStripPan(element: HTMLElement, options: AttachMemberStripOptions = {}): () => void {
  const el = element as StripElement;
  const dragThreshold = options.dragThreshold ?? STRIP_DRAG_THRESHOLD;
  let pointer: StripPointerState | null = null;
  let finished: StripPointerState | null = null;
  let clearTimer: ReturnType<typeof setTimeout> | null = null;

  const metrics = () => ({
    scrollLeft: el.scrollLeft,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  });

  const clearFinishedLater = (state: StripPointerState): void => {
    finished = state;
    if (clearTimer !== null) clearTimeout(clearTimer);
    clearTimer = setTimeout(() => {
      if (finished === state) finished = null;
      clearTimer = null;
    }, 0);
  };

  const onWheel = (event: WheelEvent): void => {
    const result = computeWheelPan(metrics(), event.deltaX, event.deltaY, event.deltaMode, {
      ctrlKey: event.ctrlKey,
    });
    if (!result.handled) return;
    if (event.cancelable) event.preventDefault();
    el.scrollLeft = result.scrollLeft;
    options.onScroll?.();
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'touch') return;
    if (event.button !== 0) return;
    pointer = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      scrollLeft: el.scrollLeft,
      dragging: false,
      captured: false,
    };
  };

  const onPointerMove = (event: PointerEvent): void => {
    const state = pointer;
    if (!state || event.pointerId !== state.pointerId) return;
    const dx = event.clientX - state.x;
    const dy = event.clientY - state.y;
    if (!state.dragging) {
      if (Math.abs(dx) <= dragThreshold && Math.abs(dy) <= dragThreshold) return;
      state.dragging = true;
      el.classList.add('is-dragging');
      try {
        el.setPointerCapture?.(event.pointerId);
        state.captured = true;
      } catch {
        // Pointer capture is best-effort (some synthetic events omit it).
      }
    }
    if (event.cancelable) event.preventDefault();
    const next = computeDragScroll(state.scrollLeft, state.x, event.clientX, {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    });
    if (next !== el.scrollLeft) {
      el.scrollLeft = next;
      options.onScroll?.();
    }
  };

  const endPointer = (event: PointerEvent, cancelled: boolean): void => {
    const state = pointer;
    if (!state || event.pointerId !== state.pointerId) return;
    pointer = null;
    if (state.captured) {
      try {
        el.releasePointerCapture?.(event.pointerId);
      } catch {
        // ignore missing capture
      }
    }
    el.classList.remove('is-dragging');
    if (cancelled) {
      finished = null;
      return;
    }
    clearFinishedLater(state);
  };

  const onPointerUp = (event: PointerEvent): void => {
    endPointer(event, false);
  };

  const onPointerCancel = (event: PointerEvent): void => {
    endPointer(event, true);
  };

  const onClick = (event: MouseEvent): void => {
    const state = pointer ?? finished;
    pointer = null;
    finished = null;
    if (clearTimer !== null) {
      clearTimeout(clearTimer);
      clearTimer = null;
    }
    if (!state) return;
    if (shouldSuppressStripClick(state, event, el.scrollLeft)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onFocusIn = (event: FocusEvent): void => {
    const target = event.target as (Element & {
      closest?: (selector: string) => Element | null;
      getBoundingClientRect?: () => StripRect;
    }) | null;
    if (!target) return;
    const item = (typeof target.closest === 'function' ? target.closest('.status-chip') : null) ?? target;
    if (typeof item.getBoundingClientRect !== 'function') return;
    const itemRect = item.getBoundingClientRect();
    if ((itemRect.width ?? 0) <= 0 && (itemRect.right - itemRect.left) <= 0) return;
    const viewport = el.getBoundingClientRect();
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const next = computeRevealScrollLeft(
      el.scrollLeft,
      viewport.left,
      viewport.right,
      itemRect.left,
      itemRect.right,
      { maxScroll },
    );
    if (Math.abs(next - el.scrollLeft) > 0.5) {
      el.scrollLeft = next;
      options.onScroll?.();
    }
  };

  el.addEventListener('wheel', onWheel as EventListener, { passive: false });
  el.addEventListener('pointerdown', onPointerDown as EventListener);
  el.addEventListener('pointermove', onPointerMove as EventListener);
  el.addEventListener('pointerup', onPointerUp as EventListener);
  el.addEventListener('pointercancel', onPointerCancel as EventListener);
  el.addEventListener('click', onClick as EventListener, true);
  el.addEventListener('focusin', onFocusIn as EventListener);

  return () => {
    if (clearTimer !== null) clearTimeout(clearTimer);
    el.removeEventListener('wheel', onWheel as EventListener);
    el.removeEventListener('pointerdown', onPointerDown as EventListener);
    el.removeEventListener('pointermove', onPointerMove as EventListener);
    el.removeEventListener('pointerup', onPointerUp as EventListener);
    el.removeEventListener('pointercancel', onPointerCancel as EventListener);
    el.removeEventListener('click', onClick as EventListener, true);
    el.removeEventListener('focusin', onFocusIn as EventListener);
  };
}
