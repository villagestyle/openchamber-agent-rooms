// Pure helpers for the composer @mention autocomplete (#44).
//
// Local #input and remote #remote-input share the same trigger detection,
// candidate building/filtering, keyboard decisions and insertion math. The
// module has no DOM or host access so the panel bundle and Node tests use the
// exact same rules. The send protocol is unchanged: mentions are still parsed
// from message text by the service/Hub.

export const HUMAN_MENTION_ALIASES = ['user', 'you', 'human'] as const;
export const MENTION_MAX_QUERY_LENGTH = 40;
const MENTION_HANDLE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
const MENTION_QUERY_CHAR_RE = /[\p{L}\p{N}_-]/u;
const MENTION_BOUNDARY_CHARS = new Set([
  '(', '[', '{', '（', '【', '「', '『', '《', '"', "'", '“', '‘',
]);

export type MentionKind = 'member' | 'human';

export type MentionCandidate = {
  handle: string;
  kind: MentionKind;
  title: string;
  role: string;
  detail: string;
};

export type MentionMemberInput = {
  handle: string;
  title?: string;
  role?: string;
  detail?: string;
};

export type MentionTrigger = {
  start: number;
  end: number;
  query: string;
};

export type MentionInsertResult = {
  value: string;
  caret: number;
  inserted: boolean;
};

export type MentionPopupPlacement = {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  placement: 'above' | 'below';
};

export type MentionKeyAction = 'ignore' | 'next' | 'prev' | 'confirm' | 'dismiss' | 'pass';

export function normalizeMentionHandle(value: unknown): string {
  return String(value ?? '').trim().replace(/^@+/, '').toLowerCase();
}

// The human has no session; the first alias not owned by a real handle is the
// canonical way to mention the human (@user normally).
export function humanMentionHandle(handles: Iterable<string>): string | null {
  const owned = new Set<string>();
  for (const handle of handles) {
    const normalized = normalizeMentionHandle(handle);
    if (normalized) owned.add(normalized);
  }
  for (const alias of HUMAN_MENTION_ALIASES) {
    if (!owned.has(alias)) return alias;
  }
  return null;
}

export function buildMentionCandidates(
  members: MentionMemberInput[],
  options: {
    includeHuman?: boolean;
    humanTitle?: string;
    humanRole?: string;
    humanDetail?: string;
  } = {},
): MentionCandidate[] {
  const candidates: MentionCandidate[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    const handle = normalizeMentionHandle(member.handle);
    if (!handle || seen.has(handle)) continue;
    seen.add(handle);
    candidates.push({
      handle,
      kind: 'member',
      title: String(member.title ?? '').trim(),
      role: String(member.role ?? '').trim() || '成员',
      detail: String(member.detail ?? '').trim(),
    });
  }
  if (options.includeHuman !== false) {
    const alias = humanMentionHandle(seen);
    if (alias) {
      candidates.push({
        handle: alias,
        kind: 'human',
        title: String(options.humanTitle ?? '你自己（人类）').trim(),
        role: String(options.humanRole ?? '人类').trim(),
        detail: String(options.humanDetail ?? '').trim(),
      });
    }
  }
  return candidates;
}

// Case-insensitive filtering over handle and title (never activity/project
// metadata or role labels, which would make short queries match every member).
// Prefix matches on the handle come first, then handle substrings, then title
// matches; room order is preserved within each bucket.
export function filterMentionCandidates(candidates: MentionCandidate[], query: string): MentionCandidate[] {
  const needle = String(query ?? '').trim().replace(/^@+/, '').toLowerCase();
  if (!needle) return candidates.slice();
  const scored: Array<{ candidate: MentionCandidate; score: number; index: number }> = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const handle = candidate.handle.toLowerCase();
    const title = candidate.title.toLowerCase();
    let score = -1;
    if (handle === needle) score = 0;
    else if (handle.startsWith(needle)) score = 1;
    else if (handle.includes(needle)) score = 2;
    else if (title.includes(needle)) score = 3;
    if (score >= 0) scored.push({ candidate, score, index });
  }
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((entry) => entry.candidate);
}

export function isMentionBoundaryChar(char: string): boolean {
  if (!char) return true;
  return /\s/.test(char) || MENTION_BOUNDARY_CHARS.has(char);
}

function clampIndex(value: number, min: number, max: number): number {
  const number = Number.isFinite(value) ? Math.trunc(value) : min;
  return Math.max(min, Math.min(max, number));
}

// Trigger only at the start of the text/line, after whitespace, or after an
// opening bracket/quote. This keeps e-mail-like `foo@bar` tokens from popping
// the menu while supporting `@dev`, `hi @dev`, `(@dev` and multi-line drafts.
export function findMentionTrigger(
  value: string,
  selectionStart: number,
  selectionEnd: number = selectionStart,
): MentionTrigger | null {
  const text = String(value ?? '');
  const startSelection = clampIndex(selectionStart, 0, text.length);
  const endSelection = clampIndex(selectionEnd, 0, text.length);
  if (startSelection !== endSelection) return null;
  const caret = startSelection;
  let start = caret;
  while (start > 0 && MENTION_QUERY_CHAR_RE.test(text[start - 1])) start -= 1;
  if (start === 0 || text[start - 1] !== '@') return null;
  const at = start - 1;
  if (at > 0 && !isMentionBoundaryChar(text[at - 1])) return null;
  const query = text.slice(at + 1, caret);
  if (query.length > MENTION_MAX_QUERY_LENGTH) return null;
  return { start: at, end: caret, query };
}

export type InsertMentionOptions = {
  maxLength?: number;
  replaceStart?: number;
  addLeadingSpace?: boolean;
};

// Insert `@handle` plus a separating trailing space. When `replaceStart` is
// given (autocomplete confirmation), the existing `@query` from replaceStart
// to `end` is replaced instead of adding a leading space. Selections, line
// breaks and adjacent whitespace are preserved without doubling spaces.
export function insertMentionText(
  value: string,
  start: number,
  end: number,
  handle: string,
  options: InsertMentionOptions = {},
): MentionInsertResult {
  const source = String(value ?? '');
  const normalized = normalizeMentionHandle(handle);
  const length = source.length;
  const safeStart = clampIndex(start, 0, length);
  const safeEnd = Math.max(safeStart, clampIndex(end, safeStart, length));
  if (!normalized || !MENTION_HANDLE_RE.test(normalized)) {
    return { value: source, caret: safeStart, inserted: false };
  }
  const replaceStart = clampIndex(options.replaceStart ?? safeStart, 0, safeStart);
  const before = source.slice(0, replaceStart);
  const after = source.slice(safeEnd);
  const addLeadingSpace = options.addLeadingSpace !== false;
  const lead = addLeadingSpace && before && !/\s$/.test(before) ? ' ' : '';
  const trail = /^\s/.test(after) ? '' : ' ';
  const inserted = `${lead}@${normalized}${trail}`;
  const next = `${before}${inserted}${after}`;
  if (typeof options.maxLength === 'number' && Number.isFinite(options.maxLength) && next.length > options.maxLength) {
    return { value: source, caret: safeStart, inserted: false };
  }
  return {
    value: next,
    caret: before.length + inserted.length,
    inserted: true,
  };
}

export function applyMentionTrigger(
  value: string,
  trigger: MentionTrigger | null,
  handle: string,
  options: { maxLength?: number } = {},
): MentionInsertResult {
  const source = String(value ?? '');
  if (!trigger) return { value: source, caret: 0, inserted: false };
  return insertMentionText(source, trigger.start, trigger.end, handle, {
    maxLength: options.maxLength,
    replaceStart: trigger.start,
    addLeadingSpace: false,
  });
}

export type MentionKeyInput = {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  composing?: boolean;
};

// Decide what a keydown does while the menu is open. Composition events always
// win ('ignore'): IME Enter must never confirm a candidate or send the draft.
export function decideMentionKey(
  input: MentionKeyInput,
  popup: { open: boolean; itemCount: number },
): MentionKeyAction {
  if (input.isComposing || input.composing || input.keyCode === 229 || input.key === 'Process') {
    return 'ignore';
  }
  if (!popup.open) return 'pass';
  const plain = !input.shiftKey && !input.ctrlKey && !input.metaKey && !input.altKey;
  if (input.key === 'Escape') return 'dismiss';
  if (input.key === 'ArrowDown') return popup.itemCount > 0 ? 'next' : 'pass';
  if (input.key === 'ArrowUp') return popup.itemCount > 0 ? 'prev' : 'pass';
  if (input.key === 'Enter') return popup.itemCount > 0 && plain ? 'confirm' : 'pass';
  if (input.key === 'Tab') {
    if (popup.itemCount > 0 && plain) return 'confirm';
    if (plain) return 'dismiss';
    return 'pass';
  }
  return 'pass';
}

export function moveMentionActiveIndex(current: number, count: number, delta: number): number {
  if (count <= 0) return -1;
  const base = Number.isFinite(current) && current >= 0 && current < count ? Math.trunc(current) : 0;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  return ((base + step) % count + count) % count;
}

export function mentionCandidateAriaLabel(candidate: MentionCandidate): string {
  const parts = [`@${candidate.handle}`, candidate.role || (candidate.kind === 'human' ? '人类' : '成员')];
  if (candidate.title) parts.push(candidate.title);
  if (candidate.kind === 'human' && !parts.includes('人类')) parts.push('人类');
  return parts.join('，');
}

// Adaptive popup placement: prefer above the textarea (never covering the send
// row), fall back below when there is no room above, clamp inside the viewport
// and cap the list height so the menu stays usable at 480px and 1280px.
export function computeMentionPopupPlacement(input: {
  anchor: { left: number; top: number; right: number; bottom: number };
  viewport: { width: number; height: number };
  popup: { height: number };
  margin?: number;
  gap?: number;
  minWidth?: number;
  maxWidth?: number;
  maxHeight?: number;
}): MentionPopupPlacement {
  const margin = input.margin ?? 8;
  const gap = input.gap ?? 6;
  const minWidth = input.minWidth ?? 240;
  const maxWidth = input.maxWidth ?? 360;
  const maxHeightLimit = input.maxHeight ?? 320;
  const viewportWidth = Math.max(1, input.viewport.width);
  const viewportHeight = Math.max(1, input.viewport.height);
  const availableWidth = Math.max(120, viewportWidth - margin * 2);
  const anchorWidth = Math.max(0, input.anchor.right - input.anchor.left);
  const width = Math.max(120, Math.min(Math.min(maxWidth, Math.max(minWidth, anchorWidth)), availableWidth));
  const maxLeft = Math.max(margin, viewportWidth - margin - width);
  const left = Math.max(margin, Math.min(input.anchor.left, maxLeft));
  const spaceAbove = Math.max(0, input.anchor.top - gap - margin);
  const spaceBelow = Math.max(0, viewportHeight - input.anchor.bottom - gap - margin);
  const desiredHeight = Math.max(0, Number.isFinite(input.popup.height) ? input.popup.height : 0);
  let placement: 'above' | 'below';
  if (desiredHeight > 0 && spaceAbove >= desiredHeight) placement = 'above';
  else if (desiredHeight > 0 && spaceBelow >= desiredHeight) placement = 'below';
  else placement = spaceAbove >= spaceBelow ? 'above' : 'below';
  const available = placement === 'above' ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(44, Math.min(maxHeightLimit, available || maxHeightLimit));
  const height = Math.max(44, Math.min(desiredHeight || 44, maxHeight));
  let top = placement === 'above' ? input.anchor.top - gap - height : input.anchor.bottom + gap;
  const maxTop = Math.max(margin, viewportHeight - margin - height);
  top = Math.max(margin, Math.min(top, maxTop));
  return { left, top, width, maxHeight, placement };
}
