// Pure sanitization helpers shared by the service sync endpoints, the Hub
// validator and the status unit tests. Kept dependency-free so it can be
// imported from Node and bundled test/build paths alike.

export const LEADER_STATUS_LABEL_MAX = 40;
export const LEADER_STATUS_TEXT_MAX = 120;

function normalizeLeaderText(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasSensitiveLeaderText(text: string): boolean {
  return /[\\/]/.test(text)
    || /(?:^|[^a-z0-9])ses_[a-z0-9]/i.test(text)
    || /https?:\/\//i.test(text)
    || /\bbearer\s+\S+/i.test(text)
    || /\b(?:api[_-]?key|token|secret|password)\s*[:=]/i.test(text)
    || /\bsk-[a-z0-9_-]{8,}/i.test(text);
}

// Bounded, single-line text for optional status-line extras (supplement,
// progress, next). Returns '' when empty or when it looks like a path, URL,
// session id or credential; otherwise truncates to `max` characters.
export function sanitizeLeaderStatusText(value: unknown, max = LEADER_STATUS_TEXT_MAX): string {
  const text = normalizeLeaderText(value);
  if (!text || hasSensitiveLeaderText(text)) return '';
  const cap = Math.max(1, Math.min(LEADER_STATUS_TEXT_MAX, Math.floor(Number(max) || LEADER_STATUS_TEXT_MAX)));
  return text.length > cap ? text.slice(0, cap) : text;
}

// Label rules: known kinds keep their bounded label (falling back to 状态);
// custom/other labels must pass the same sensitive-text checks or become 其他.
export function sanitizeLeaderStatusLabel(label: unknown, kind: string): string {
  if (kind !== 'other' && kind !== 'unknown') {
    const known = String(label ?? '').trim().slice(0, LEADER_STATUS_LABEL_MAX);
    return known || '状态';
  }
  const text = normalizeLeaderText(label);
  if (!text || text.length > LEADER_STATUS_LABEL_MAX || hasSensitiveLeaderText(text)) return '其他';
  return text;
}
