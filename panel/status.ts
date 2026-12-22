// Pure display rules for the room-header member status chips and the member
// detail card (#25). No DOM or browser APIs live here, so the status-line
// parser, priority order and anti-fake-completion guards can be unit-tested
// directly with Node.

export type StatusTone = 'success' | 'info' | 'warning' | 'error' | 'neutral';
export type ChipHighlight = 'none' | 'warning' | 'error';
export type SessionLoadState = 'loading' | 'ready' | 'error';

export type StatusMessageLike = {
  id: string;
  ts: number;
  author: { kind: string; handle: string; sessionId?: string };
  text: string;
  notice?: boolean;
};

export type StatusLineKind = 'done' | 'waiting' | 'needs-decision' | 'blocked' | 'failed' | 'other';

export type ParsedStatusBody = {
  label: string;
  kind: StatusLineKind;
  tone: StatusTone;
  supplement: string;
  progress: string;
  next: string;
};

export type ParsedStatusLine = ParsedStatusBody & {
  messageId: string;
  ts: number;
};

export type ConclusionKind =
  | 'done'
  | 'maybe-done'
  | 'prev-failed'
  | 'waiting'
  | 'needs-decision'
  | 'blocked'
  | 'failed'
  | 'other'
  | 'none';

export type Conclusion = {
  kind: ConclusionKind;
  badgeLabel: string;
  chipLabel: string;
  tone: StatusTone;
  supplement: string;
  progress: string;
  next: string;
  sourceTs: number | null;
  sourceLine: string;
  explanation: string;
  fromStatusLine: boolean;
};

export type WakeStateName = 'failed' | 'held' | 'queued' | 'waking';

export type WakeBlock = {
  state: WakeStateName;
  tone: 'error' | 'warning' | 'info';
  title: string;
  detail: string;
  action: 'retry' | 'retry-held' | null;
  actionLabel: string;
};

export type WakePendingLike = {
  roomId: string;
  sessionId: string;
  count: number;
  oldestAt: number;
  nextAt: number;
  attempts?: number;
  failed?: boolean;
  held?: boolean;
  reason?: string | null;
};

export type WakeStatusInput = {
  count: number;
  oldestAt: number;
  nextAt: number;
  failed: boolean;
  held: boolean;
  waking: boolean;
  reason?: string | null;
  resetAt?: number | null;
};

export type SessionStatusInput = {
  title?: string | null;
  activity?: string | null;
  outcome?: string | null;
  doneSuggested?: boolean | null;
  updatedAt?: number | null;
};

export type QuotaLevel = 'ok' | 'warn' | 'full' | 'host-limit';

export type MemberRole = 'lead' | 'member';
export type MemberRoleLabel = '负责人' | '成员';

export type MemberRoleRoom = {
  owner?: string | null;
  leadSessionId?: string | null;
  members: ReadonlyArray<{ sessionId: string; handle: string }>;
};

export type MemberRoleMember = {
  handle: string;
};

// Panel text never carries a literal session id token; a ses_* token in
// user-visible text renders as [SESSION_ID].
export function safePanelText(value: string): string {
  return value.replace(/(^|[^A-Za-z0-9_])ses_[A-Za-z0-9]+(?![A-Za-z0-9_])/g, '$1[SESSION_ID]');
}

// #51: one shared rule for who counts as the room lead, used by the mention
// candidates and the member status chip. A room can have two leads (an owner
// handle and the session pointed to by leadSessionId); a human-led room has no
// leadSessionId and an owner that matches no agent, so every agent is a member.
export function memberRole(room: MemberRoleRoom, member: MemberRoleMember): MemberRole {
  const ownerHandle = String(room.owner ?? '').toLowerCase();
  const leadHandle = room.leadSessionId
    ? room.members.find((entry) => entry.sessionId === room.leadSessionId)?.handle ?? ''
    : '';
  const handle = String(member.handle ?? '').toLowerCase();
  const isLead = (!!ownerHandle && handle === ownerHandle)
    || (!!leadHandle && handle === leadHandle.toLowerCase());
  return isLead ? 'lead' : 'member';
}

export function memberRoleLabel(role: MemberRole): MemberRoleLabel {
  return role === 'lead' ? '负责人' : '成员';
}

export type MemberStatusInput = {
  handle: string;
  role?: MemberRole;
  sessionId?: string;
  sessionState: SessionLoadState;
  session: SessionStatusInput | null;
  statusLine: ParsedStatusLine | null;
  wake: WakeStatusInput | null;
  quotaLevel?: QuotaLevel | null;
  now: number;
};

export type MemberStatus = {
  handle: string;
  role: MemberRole;
  roleLabel: MemberRoleLabel;
  primaryText: string;
  isFallback: boolean;
  sessionId: string;
  sessionState: SessionLoadState;
  hasSession: boolean;
  statusClass: 'running' | 'waiting' | 'idle' | 'unknown' | 'loading';
  statusWord: string;
  statusActive: boolean;
  dotTone: 'success' | 'warning' | 'info' | 'unknown';
  title: string;
  updatedAt: number | null;
  lastActivityRelative: string;
  lastActivityAbsolute: string;
  wakeState: WakeStateName | null;
  wakeCount: number;
  wakeOldestAt: number | null;
  wakeBlock: WakeBlock | null;
  // Shown at the bottom of the member card only when the quota is near/full,
  // a host-limit wait is active, or mentions are queued. Empty in normal use.
  guidance: string;
  secondLine: string;
  secondTone: StatusTone;
  highlight: ChipHighlight;
  conclusion: Conclusion | null;
  conclusionRole: 'current' | 'previous' | 'latest-line';
  conclusionTitle: string;
  conclusionUnfinished: boolean;
  unknownNote: string;
  cardMeta: string;
  ariaLabel: string;
  tooltipTitle: string;
};

const KNOWN_LABELS: Record<string, { kind: StatusLineKind; tone: StatusTone }> = {
  '完成': { kind: 'done', tone: 'success' },
  '等待': { kind: 'waiting', tone: 'info' },
  '需决策': { kind: 'needs-decision', tone: 'warning' },
  '阻塞': { kind: 'blocked', tone: 'error' },
  '失败': { kind: 'failed', tone: 'error' },
};

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function sameDate(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
}

export function formatClock(ts: number): string {
  const date = new Date(ts);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatAbsolute(ts: number): string {
  const date = new Date(ts);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatRelativeTime(ts: number | null | undefined, now: number = Date.now()): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
  const diff = now - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff > 365 * 86_400_000) {
    const date = new Date(ts);
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }
  const date = new Date(ts);
  const nowDate = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(nowDate.getDate() - 1);
  if (sameDate(date, yesterday)) return `昨天 ${formatClock(ts)}`;
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${formatClock(ts)}`;
}

function stripOuterEmphasis(value: string): string {
  let text = value.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const marker of ['**', '__', '*', '_']) {
      if (text.length > marker.length * 2 && text.startsWith(marker) && text.endsWith(marker)) {
        text = text.slice(marker.length, -marker.length).trim();
        changed = true;
        break;
      }
    }
  }
  return text;
}

function cleanSegment(value: string): string {
  let text = stripOuterEmphasis(value);
  text = text.replace(/^[*_]+/, '').replace(/[*_]+$/, '');
  return text.trim();
}

function splitLabel(segment: string): { label: string; supplement: string } {
  const seg = cleanSegment(segment);
  const openFull = seg.indexOf('（');
  const openHalf = seg.indexOf('(');
  let open = -1;
  if (openFull >= 0 && (openHalf < 0 || openFull < openHalf)) open = openFull;
  else if (openHalf >= 0) open = openHalf;
  if (open >= 0) {
    const label = cleanSegment(seg.slice(0, open));
    const rest = seg.slice(open + 1);
    const close = Math.max(rest.lastIndexOf('）'), rest.lastIndexOf(')'));
    const inside = close >= 0 ? rest.slice(0, close) : rest;
    const tail = close >= 0 ? rest.slice(close + 1).trim() : '';
    let supplement = inside.trim();
    if (tail) supplement = supplement ? `${supplement} ${tail}` : tail;
    return { label, supplement };
  }
  const match = /^([^\s]+)(?:\s+([\s\S]*))?$/.exec(seg);
  if (!match) return { label: seg, supplement: '' };
  return { label: cleanSegment(match[1]), supplement: (match[2] ?? '').trim() };
}

export function parseStatusLine(text: string): ParsedStatusBody | null {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  let parsed: ParsedStatusBody | null = null;
  for (const line of lines) {
    const body = parseStatusLineSegment(line);
    if (body) parsed = body;
  }
  return parsed;
}

function parseStatusLineSegment(line: string): ParsedStatusBody | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const unwrapped = stripOuterEmphasis(trimmed);
  const prefix = /^[*_]{0,3}\s*状态\s*[:：]\s*/.exec(unwrapped);
  if (!prefix) return null;
  const rest = unwrapped.slice(prefix[0].length);
  const parts = rest.split(/[|｜]/);
  const first = parts[0] ?? '';
  if (!cleanSegment(first)) return null;
  const { label, supplement } = splitLabel(first);
  if (!label) return null;
  const known = KNOWN_LABELS[label];
  const progressParts: string[] = [];
  const nextParts: string[] = [];
  for (const raw of parts.slice(1)) {
    const segment = cleanSegment(raw);
    if (!segment) continue;
    const nextMatch = /^下一步\s*[:：]\s*([\s\S]*)$/.exec(segment);
    if (nextMatch) {
      const value = stripOuterEmphasis(nextMatch[1].trim());
      if (value) nextParts.push(value);
      continue;
    }
    const progressMatch = /^进展\s*[:：]\s*([\s\S]*)$/.exec(segment);
    if (progressMatch) {
      const value = stripOuterEmphasis(progressMatch[1].trim());
      if (value) progressParts.push(value);
      continue;
    }
    progressParts.push(segment);
  }
  return {
    label,
    kind: known ? known.kind : 'other',
    tone: known ? known.tone : 'neutral',
    supplement,
    progress: progressParts.join(' · '),
    next: nextParts.join(' · '),
  };
}

export function findLatestStatusLine(
  messages: StatusMessageLike[],
  member: { handle: string; sessionId: string },
): ParsedStatusLine | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.notice) continue;
    if (message.author?.kind !== 'agent') continue;
    if (message.author.handle !== member.handle) continue;
    if (message.author.sessionId && member.sessionId && message.author.sessionId !== member.sessionId) continue;
    const body = parseStatusLine(message.text);
    if (body) return { ...body, messageId: message.id, ts: message.ts };
  }
  return null;
}

export type ActivityInfo = {
  className: 'running' | 'waiting' | 'idle' | 'unknown';
  word: string;
  dotTone: 'success' | 'warning' | 'info' | 'unknown';
  active: boolean;
};

export function normalizeActivity(activity: string | null | undefined): ActivityInfo {
  switch (String(activity ?? '').trim()) {
    case 'running':
    case 'busy':
    case 'retrying':
      return { className: 'running', word: '运行中', dotTone: 'success', active: true };
    case 'waiting-permission':
      return { className: 'waiting', word: '等待审批', dotTone: 'warning', active: true };
    case 'waiting-question':
      return { className: 'waiting', word: '等待回答', dotTone: 'warning', active: true };
    case 'waiting':
      return { className: 'waiting', word: '等待中', dotTone: 'warning', active: true };
    case 'idle':
      return { className: 'idle', word: '空闲', dotTone: 'info', active: false };
    default:
      return { className: 'unknown', word: '状态未知', dotTone: 'unknown', active: false };
  }
}

export function queueReasonLabel(reason?: string | null): string {
  if (reason === 'host-limit') return '唤醒额度已满（限流）';
  if (reason === 'room-budget') return '本房额度已满';
  if (reason === 'agent-budget' || reason === 'human-budget' || reason === 'force-budget') {
    return '全局唤醒池已满';
  }
  return '其他';
}

// Conservative fallback only when the service has not exposed its effective
// limit yet. All copy takes the configured number as an argument so a limit of
// 30 renders 30 everywhere instead of a hardcoded 60.
export const FALLBACK_HOST_PROMPT_LIMIT = 60;

export function normalizeHostLimit(hostLimit?: number | null): number {
  const value = Number(hostLimit);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : FALLBACK_HOST_PROMPT_LIMIT;
}

export function hostLimitReasonText(hostLimit: number): string {
  return `唤醒额度已满（OpenChamber 每小时共享上限 ${normalizeHostLimit(hostLimit)} 次）`;
}

export function hostLimitBannerText(total: number, hostUsed: number, hostLimit: number, nextClock: string): string {
  const limit = normalizeHostLimit(hostLimit);
  const used = Math.max(0, Number(hostUsed) || 0);
  return `唤醒额度 ${used}/${limit}（OpenChamber 每小时共享上限），${total} 条提及排队到 ${nextClock}，不是已送达。紧急事项可改为直接私聊对方负责人；非紧急等待自动重试。`;
}

export function hostLimitSettleText(
  label: string,
  queued: number,
  hostUsed: number,
  hostLimit: number,
  whenClock: string,
): string {
  const limit = normalizeHostLimit(hostLimit);
  const used = Math.max(0, Number(hostUsed) || 0);
  const prefix = label ? `${label} 的 ` : '';
  return `${prefix}${queued} 条提及仍在队列：唤醒额度已满（${used}/${limit}），最早 ${whenClock} 自动重试。`;
}

export const HOST_LIMIT_SETTLE_NEXT = '这不是已送达；紧急事项请改为直接私聊对方负责人，非紧急等待自动重试。';

export function wakeFailedBannerText(reason: string, retrying: boolean): string {
  return `唤醒未完成：${reason}。${retrying ? '稍后自动重试；提及仍在队列。' : '提及仍在队列；点唤醒条的 Wake now 重试。'}`;
}

export function wakeUnconfirmedBannerText(queued: number, timeoutS: number): string {
  return `宿主已接受唤醒提示，但目标会话 ${timeoutS} 秒内没有启动；${queued} 条提及仍在队列，自动重发已暂停。房间 notice 已记录，点唤醒条的 Wake now 重试。`;
}

export function wakeSkippedRoomBudgetText(total: number, nextClock: string): string {
  return `本房额度已满，${total} 条提及排队到 ${nextClock}，不是已送达。`;
}

export function wakeSkippedPoolBudgetText(pool: string, total: number, nextClock: string): string {
  return `全局唤醒池已满（${pool} 池），${total} 条提及排队到 ${nextClock}，不是已送达。`;
}

export function wakeSkippedRecipientLimitText(totalTargets: number, queued: number): string {
  return `这条消息的可唤醒目标超过 ${totalTargets} 个，${queued} 个目标未排队；房间 notice 已记录。`;
}

// ---------------------------------------------------------------------------
// Wake quota badge, detail sheet and direct-chat guidance (#31 / #21)

export const QUOTA_WARN_PERCENT_DEFAULT = 80;
export const QUOTA_GUIDANCE_TEXT = '宿主额度留给用户，agent 协作请走私聊；如用户额度紧张可稍候重试。';
export const QUOTA_LEGACY_GUIDANCE_TEXT = '唤醒额度不足时：紧急事项可改为直接私聊对方负责人；非紧急等待自动重试；房间保留工单/文档记录。';

export type QuotaViewInput = {
  hostUsed: number;
  hostLimit: number;
  agentUsed: number;
  agentLimit: number;
  roomUsed: number;
  roomLimit: number;
  humanUsed?: number;
  humanLimit?: number;
  forceUsed?: number;
  forceLimit?: number;
  warnPercent?: number;
  limited?: boolean;
  overallLevel?: string | null;
  queued?: number;
  hostNextAt?: number | null;
  hostResetAt?: number | null;
  queuedNextAt?: number | null;
  queuedReason?: string | null;
  now?: number;
};

export type QuotaDetailModel = {
  level: QuotaLevel;
  badgeText: string;
  statusLabel: string;
  guidance: string;
  limitLine: string;
  lines: { label: string; value: string }[];
  queued: boolean;
  notDelivered: boolean;
};

function percentOf(used: number, limit: number): number {
  const safeUsed = Math.max(0, Number(used) || 0);
  const safeLimit = Number(limit) || 0;
  if (safeLimit <= 0) return 0;
  return (safeUsed / safeLimit) * 100;
}

export function quotaWarnPercent(value?: number | null): number {
  const percent = Number(value);
  if (!Number.isFinite(percent) || percent <= 0 || percent > 100) return QUOTA_WARN_PERCENT_DEFAULT;
  return percent;
}

export function quotaLevel(input: QuotaViewInput): QuotaLevel {
  const hostLimit = normalizeHostLimit(input.hostLimit);
  const hostPct = percentOf(input.hostUsed, hostLimit);
  const warn = quotaWarnPercent(input.warnPercent);
  const legacy = Number(input.agentLimit) > 0;
  if (legacy && (
    input.limited === true
    || input.overallLevel === 'host-limit'
    || (hostLimit > 0 && hostPct >= 100)
  )) return 'host-limit';
  if (hostLimit > 0 && hostPct >= 100) return 'full';
  if (input.limited === true || input.overallLevel === 'host-limit') {
    return 'host-limit';
  }
  const scopes: Array<[number, number]> = [
    [input.hostUsed, hostLimit],
    [input.humanUsed ?? 0, input.humanLimit ?? 0],
    [input.forceUsed ?? 0, input.forceLimit ?? 0],
  ];
  if (legacy) scopes.push([input.agentUsed, input.agentLimit], [input.roomUsed, input.roomLimit]);
  const userPoolFull = [input.humanUsed ?? 0, input.forceUsed ?? 0].some((used, index) => (
    percentOf(used, index === 0 ? input.humanLimit ?? 0 : input.forceLimit ?? 0) >= 100
  ));
  if ((legacy && input.overallLevel === 'full')
    || (legacy && scopes.some(([used, limit]) => limit > 0 && percentOf(used, limit) >= 100))) {
    return 'full';
  }
  if (
    input.overallLevel === 'warn'
    || (Number(input.queued) || 0) > 0
    || scopes.some(([used, limit]) => limit > 0 && percentOf(used, limit) >= warn)
    || (!legacy && userPoolFull)
  ) {
    return 'warn';
  }
  return 'ok';
}

export function quotaBadgeText(input: QuotaViewInput): string {
  const hostLimit = normalizeHostLimit(input.hostLimit);
  if (Number(input.agentLimit) === 0) {
    const hostUsed = Math.max(0, Number(input.hostUsed) || 0);
    return `用户唤醒额度 宿主 ${hostUsed}/${hostLimit}（剩 ${Math.max(0, hostLimit - hostUsed)}） · agent 走私聊`;
  }
  return `唤醒额度 宿主 ${Math.max(0, Number(input.hostUsed) || 0)}/${hostLimit} · agent ${Math.max(0, Number(input.agentUsed) || 0)}/${Math.max(0, Number(input.agentLimit) || 0)} · 本房 ${Math.max(0, Number(input.roomUsed) || 0)}/${Math.max(0, Number(input.roomLimit) || 0)}`;
}

export function quotaLevelLabel(level: QuotaLevel, legacy = false): string {
  switch (level) {
    case 'warn': return '接近上限';
    case 'full': return '已满';
    case 'host-limit': return '宿主限流';
    default: return '';
  }
}

export function quotaGuidanceFor(level: QuotaLevel, queued: boolean, legacy = false): string {
  if (level === 'ok' && !queued) return '';
  return legacy ? QUOTA_LEGACY_GUIDANCE_TEXT : QUOTA_GUIDANCE_TEXT;
}

export function quotaQueueReasonLabel(reason?: string | null): string {
  if (reason === 'host-limit') return '唤醒额度已满（限流）';
  if (reason === 'room-budget') return '本房额度已满';
  if (reason === 'pool-budget') return '全局唤醒池已满';
  if (reason === 'recipient-limit') return '接收方达到上限';
  if (reason === 'send-failed') return '发送失败待重试';
  return '';
}

// Truncation hints are only meaningful when at least one message was actually
// loaded; otherwise a fresh/purged room would say "仅显示最近 0 条".
export function shouldShowTruncatedHint(loaded: number, total: number): boolean {
  return Number(loaded) > 0 && Number(total) > Number(loaded);
}

export type QuotaRetryLike = {
  hostPrompt?: { nextAt?: number | null } | null;
  room?: { queued?: { nextAt?: number | null } | null } | null;
  queued?: { nextAt?: number | null } | null;
};

// Pick the earliest scheduled auto-retry slot from the synced summary. The
// server pre-computes minima inside a room, but the host and queue fields can
// still differ; the client takes the earliest positive finite timestamp and
// returns null when no candidate time is present (old node / held queue).
export function earliestQuotaRetryAt(quota?: QuotaRetryLike | null): number | null {
  if (!quota) return null;
  const candidates = [
    quota.hostPrompt?.nextAt,
    quota.room?.queued?.nextAt,
    quota.queued?.nextAt,
  ]
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0);
  return candidates.length ? Math.min(...candidates) : null;
}

export function quotaLimitDetailText(whenClock: string, queued: boolean, legacy = false): string {
  const base = legacy
    ? `唤醒额度已满 · 最早 ${whenClock} 自动重试 · 紧急事项可改为直接私聊对方负责人，非紧急等待自动重试`
    : `用户唤醒额度已满 · 最早 ${whenClock} 自动重试 · 宿主额度留给用户，agent 协作请走私聊`;
  return queued ? `${base} · 不是已送达` : base;
}

export function quotaAriaLabel(input: QuotaViewInput): string {
  const level = quotaLevel(input);
  const status = quotaLevelLabel(level, Number(input.agentLimit) > 0);
  const nextAt = Number(input.hostNextAt);
  const when = Number.isFinite(nextAt) && nextAt > 0 ? `；最早 ${formatClock(nextAt)} 自动重试` : '';
  const userOnly = Number(input.agentLimit) === 0;
  const hostUsed = Math.max(0, Number(input.hostUsed) || 0);
  const base = userOnly
    ? `用户唤醒额度：宿主 ${hostUsed}/${normalizeHostLimit(input.hostLimit)}（剩 ${Math.max(0, normalizeHostLimit(input.hostLimit) - hostUsed)}） · agent 走私聊`
    : `唤醒额度：宿主 ${hostUsed}/${normalizeHostLimit(input.hostLimit)}，agent ${Math.max(0, Number(input.agentUsed) || 0)}/${Math.max(0, Number(input.agentLimit) || 0)}，本房 ${Math.max(0, Number(input.roomUsed) || 0)}/${Math.max(0, Number(input.roomLimit) || 0)}`;
  return `${base}${status ? `；${status}` : ''}${when}。打开详情`;
}

export function quotaDetailModel(input: QuotaViewInput): QuotaDetailModel {
  const level = quotaLevel(input);
  const queuedCount = Math.max(0, Number(input.queued) || 0);
  const queued = queuedCount > 0;
  const hostLimit = normalizeHostLimit(input.hostLimit);
  const hostUsed = Math.max(0, Number(input.hostUsed) || 0);
  const agentLimit = Math.max(0, Number(input.agentLimit) || 0);
  const agentUsed = Math.max(0, Number(input.agentUsed) || 0);
  const roomLimit = Math.max(0, Number(input.roomLimit) || 0);
  const roomUsed = Math.max(0, Number(input.roomUsed) || 0);
  const humanLimit = Math.max(0, Number(input.humanLimit) || 0);
  const humanUsed = Math.max(0, Number(input.humanUsed) || 0);
  const forceLimit = Math.max(0, Number(input.forceLimit) || 0);
  const forceUsed = Math.max(0, Number(input.forceUsed) || 0);
  const userOnly = agentLimit === 0;
  const hostNextAt = Number(input.hostNextAt);
  const hostResetAt = Number(input.hostResetAt);
  const queuedNextAt = Number(input.queuedNextAt);
  const whenClock = Number.isFinite(hostNextAt) && hostNextAt > 0
    ? formatClock(hostNextAt)
    : Number.isFinite(queuedNextAt) && queuedNextAt > 0
      ? formatClock(queuedNextAt)
      : '稍后';
  const timeParts: string[] = [];
  if (Number.isFinite(hostNextAt) && hostNextAt > 0) timeParts.push(`最早 ${formatClock(hostNextAt)} 自动重试`);
  if (Number.isFinite(hostResetAt) && hostResetAt > 0) timeParts.push(`窗口重置 ${formatClock(hostResetAt)}`);
  if (!timeParts.length && queued && Number.isFinite(queuedNextAt) && queuedNextAt > 0) {
    timeParts.push(`最早 ${formatClock(queuedNextAt)} 自动重试`);
  }
  const limitedNow = input.limited === true || (level === 'host-limit' && hostUsed >= hostLimit);
  const earlyLimited = level === 'host-limit' && hostUsed < hostLimit;
  const queuePart = queued
    ? [
      quotaQueueReasonLabel(input.queuedReason) || queueReasonLabel(input.queuedReason),
      `${queuedCount} 条提及`,
      Number.isFinite(queuedNextAt) && queuedNextAt > 0 ? `最早 ${formatClock(queuedNextAt)} 自动重试` : '',
      '不是已送达',
    ].filter(Boolean).join(' · ')
    : '无';
  return {
    level,
    badgeText: quotaBadgeText(input),
    statusLabel: quotaLevelLabel(level, !userOnly),
    guidance: quotaGuidanceFor(level, queued, !userOnly),
    limitLine: earlyLimited
      ? `宿主 ${hostUsed}/${hostLimit} 当前限流 · 最早 ${whenClock} 自动重试 · ${userOnly ? '宿主额度留给用户，agent 协作请走私聊' : '紧急事项可改为直接私聊对方负责人，非紧急等待自动重试'}${queued ? ' · 不是已送达' : ''}`
      : limitedNow || level === 'full' ? quotaLimitDetailText(whenClock, queued, !userOnly) : '',
    queued,
    notDelivered: queued,
    lines: [
      {
        label: userOnly ? '宿主共享窗口（用户专用）' : '宿主 prompt 窗口',
        value: `${hostUsed}/${hostLimit}${limitedNow ? ' · 已限流' : ` · ${Math.round(percentOf(hostUsed, hostLimit))}%`}`,
      },
      ...(userOnly ? [
        { label: '用户提及', value: `${humanUsed}/${humanLimit}` },
        { label: '审批/优先', value: `${forceUsed}/${forceLimit}` },
        { label: 'agent 协作', value: '宿主额度留给用户，agent 协作已切离并走私聊（0 占用宿主额度）' },
      ] : [
        { label: '全局池', value: `agent ${agentUsed}/${agentLimit} · human ${humanUsed}/${humanLimit} · force ${forceUsed}/${forceLimit}` },
        { label: '本房', value: `agent ${roomUsed}/${roomLimit}` },
      ]),
      {
        label: '时间',
        value: timeParts.length ? timeParts.join(' · ') : '窗口正常',
      },
      {
        label: '排队',
        value: queuePart,
      },
    ],
  };
}

// The room wake banner has one retry action. Its button and any mention of it
// in the banner copy share this label so a held + failed mix can never show
// "点 Wake now 重试" next to a "再试" button (#25 review U1b). Held-only keeps
// the #22 "再试" label and short copy; failed-only and queued keep "Wake now".
export type WakeBannerInput = {
  total: number;
  failed: boolean;
  held: boolean;
  retryLabel: string;
  pool?: string | null;
  nextClock?: string;
  forceFullNote?: string;
  reason?: string | null;
  hostPrompt?: { used: number; limit: number } | null;
};

export function wakeRetryLabel(held: boolean): '再试' | 'Wake now' {
  return held ? '再试' : 'Wake now';
}

export function wakeBannerText(input: WakeBannerInput): string {
  const forced = input.forceFullNote ?? '';
  if (input.failed) {
    if (input.held) return `${input.total} 条提及未确认或唤醒失败，点『${input.retryLabel}』重试。`;
    return `${input.total} 条提及唤醒失败，仍在队列，点 ${input.retryLabel} 重试。`;
  }
  if (input.held) return `${input.total} 条提及未确认`;
  if (input.reason === 'host-limit' || input.hostPrompt) {
    const host = input.hostPrompt;
    return `${hostLimitBannerText(input.total, host?.used ?? 0, host?.limit ?? 0, input.nextClock ?? '稍后')}${forced}`;
  }
  if (input.reason === 'room-budget') {
    return `${wakeSkippedRoomBudgetText(input.total, input.nextClock ?? '稍后')}${forced}`;
  }
  if (input.reason === 'agent-budget' || input.reason === 'human-budget' || input.reason === 'force-budget') {
    const pool = input.pool || input.reason.replace(/-budget$/, '');
    return `${wakeSkippedPoolBudgetText(pool, input.total, input.nextClock ?? '稍后')}${forced}`;
  }
  if (input.pool) return `${input.pool} 池已满，${input.total} 条提及排队到 ${input.nextClock}。${forced}`;
  return `${input.total} 条提及在唤醒队列，最早 ${input.nextClock} 自动重试。${forced}`;
}

export type WakePoolSummaryInput = {
  agent?: { used?: number; limit?: number } | null;
  human?: { used?: number; limit?: number } | null;
  force?: { used?: number; limit?: number } | null;
};

// Summarize the first exhausted pool for a queued wake. A zero-limit pool is
// not "exhausted": in 0.4.0 off mode the agent pool is 0/0 and must never be
// shown as an exhausted pool (UI checklist §2.1/§2.5/§8.1). Wake now spends the
// force pool, so that pool takes precedence.
export function exhaustedWakePoolSummary(wake?: WakePoolSummaryInput | null): string {
  const pools = [
    ['force', wake?.force],
    ['human', wake?.human],
    ['agent', wake?.agent],
  ] as const;
  for (const [name, pool] of pools) {
    const used = Math.max(0, Number(pool?.used) || 0);
    const limit = Math.max(0, Number(pool?.limit) || 0);
    if (limit > 0 && used >= limit) return `${name} ${used}/${limit}`;
  }
  return '';
}

export function aggregateWakeEntries(
  entries: WakePendingLike[],
  roomId: string,
  sessionId: string,
  waking: boolean,
  reason?: string | null,
  resetAt?: number | null,
): WakeStatusInput | null {
  let count = 0;
  let oldestAt = 0;
  let nextAt = 0;
  let failed = false;
  let held = false;
  for (const entry of entries) {
    if (!entry || entry.roomId !== roomId || entry.sessionId !== sessionId) continue;
    count += Math.max(0, Number(entry.count) || 0);
    if (entry.oldestAt > 0 && (oldestAt === 0 || entry.oldestAt < oldestAt)) oldestAt = entry.oldestAt;
    if (entry.nextAt > 0 && (nextAt === 0 || entry.nextAt < nextAt)) nextAt = entry.nextAt;
    failed = failed || entry.failed === true;
    held = held || entry.held === true;
  }
  if (count <= 0) return null;
  return { count, oldestAt, nextAt, failed, held, waking, reason: reason ?? null, resetAt: resetAt ?? null };
}

function truncateLabel(label: string, max = 8): string {
  const chars = Array.from(label);
  if (chars.length <= max) return label;
  return `${chars.slice(0, max - 1).join('')}…`;
}

function joinRelative(label: string, ts: number | null | undefined, now: number): string {
  const relative = formatRelativeTime(ts, now);
  return relative ? `${label} · ${relative}` : label;
}

function conclusionFromStatusLine(line: ParsedStatusLine): Conclusion {
  const badgeLabel = line.kind === 'other' ? line.label : line.label;
  const chipLabel = line.kind === 'other' ? truncateLabel(line.label, 8) : line.label;
  return {
    kind: line.kind,
    badgeLabel,
    chipLabel,
    tone: line.tone,
    supplement: line.supplement,
    progress: line.progress,
    next: line.next,
    sourceTs: line.ts,
    sourceLine: `结论来自 ${formatClock(line.ts)} 的房间消息`,
    explanation: '',
    fromStatusLine: true,
  };
}

function fallbackConclusion(kind: 'maybe-done' | 'prev-failed'): Conclusion {
  if (kind === 'prev-failed') {
    return {
      kind: 'prev-failed',
      badgeLabel: '上轮失败',
      chipLabel: '上轮失败',
      tone: 'error',
      supplement: '',
      progress: '',
      next: '',
      sourceTs: null,
      sourceLine: '',
      explanation: '上一轮以失败结束，且没有发本轮状态行。',
      fromStatusLine: false,
    };
  }
  return {
    kind: 'maybe-done',
    badgeLabel: '可能完成',
    chipLabel: '可能完成',
    tone: 'neutral',
    supplement: '',
    progress: '',
    next: '',
    sourceTs: null,
    sourceLine: '',
    explanation: '上一轮看起来已结束，但还没有发本轮结论。请确认后再安排下一步。',
    fromStatusLine: false,
  };
}

function noneConclusion(): Conclusion {
  return {
    kind: 'none',
    badgeLabel: '',
    chipLabel: '',
    tone: 'neutral',
    supplement: '',
    progress: '',
    next: '',
    sourceTs: null,
    sourceLine: '',
    explanation: '暂无本轮结论。',
    fromStatusLine: false,
  };
}

export function conclusionHighlight(kind: ConclusionKind): ChipHighlight {
  if (kind === 'needs-decision') return 'warning';
  if (kind === 'blocked' || kind === 'failed' || kind === 'prev-failed') return 'error';
  return 'none';
}

export function resolveMemberStatus(input: MemberStatusInput): MemberStatus {
  const session = input.session;
  const loading = !session && input.sessionState === 'loading';
  const activity = normalizeActivity(session?.activity);
  const statusClass: MemberStatus['statusClass'] = loading
    ? 'loading'
    : session
      ? activity.className
      : 'unknown';
  const statusWord = loading ? '状态加载中…' : session ? activity.word : '状态未知';
  const dotTone: MemberStatus['dotTone'] = loading ? 'unknown' : session ? activity.dotTone : 'unknown';
  const statusActive = !loading && Boolean(session) && activity.active;

  const title = (session?.title ?? '').trim();
  const role: MemberRole = input.role === 'lead' ? 'lead' : 'member';
  const roleLabel = memberRoleLabel(role);
  const primaryText = title || `@${input.handle}`;
  const isFallback = !title;
  const updatedAt = session && typeof session.updatedAt === 'number'
    && Number.isFinite(session.updatedAt) && session.updatedAt > 0
    ? session.updatedAt
    : null;
  const lastActivityRelative = formatRelativeTime(updatedAt, input.now);
  const lastActivityAbsolute = formatAbsolute(updatedAt ?? 0);
  const hasLastActivity = updatedAt !== null;

  const statusLine = input.statusLine;
  let conclusion: Conclusion | null = null;
  if (!loading) {
    if (statusLine) {
      conclusion = conclusionFromStatusLine(statusLine);
    } else if (session && session.outcome === 'failed') {
      conclusion = fallbackConclusion('prev-failed');
    } else if (session && session.doneSuggested === true) {
      conclusion = fallbackConclusion('maybe-done');
    } else {
      conclusion = noneConclusion();
    }
  }

  const conclusionRole: MemberStatus['conclusionRole'] = loading
    ? 'current'
    : statusActive
      ? 'previous'
      : statusClass === 'unknown' && statusLine
        ? 'latest-line'
        : 'current';
  const conclusionTitle = loading
    ? ''
    : conclusionRole === 'previous'
      ? '上一轮结论'
      : conclusionRole === 'latest-line'
        ? '最近一条状态行'
        : '最近一轮结论';
  const conclusionUnfinished = conclusionRole === 'previous' && Boolean(conclusion) && conclusion!.kind !== 'none';

  let wakeState: WakeStateName | null = null;
  let wakeCount = 0;
  let wakeOldestAt: number | null = null;
  let wakeBlock: WakeBlock | null = null;
  let secondLine = '';
  let secondTone: StatusTone = 'neutral';
  let highlight: ChipHighlight = 'none';

  const wake = input.wake;
  if (wake && wake.count > 0) {
    wakeCount = wake.count;
    wakeOldestAt = wake.oldestAt > 0 ? wake.oldestAt : null;
    if (wake.failed) {
      wakeState = 'failed';
      secondLine = joinRelative('唤醒失败', wake.oldestAt, input.now);
      secondTone = 'error';
      highlight = 'error';
      wakeBlock = {
        state: 'failed',
        tone: 'error',
        title: `唤醒失败 · ${wake.count} 条提及未送达`,
        detail: '关闭后也可在房间唤醒条重试',
        action: 'retry',
        actionLabel: '重试唤醒',
      };
    } else if (wake.waking) {
      wakeState = 'waking';
      secondLine = joinRelative('唤醒中…', wake.oldestAt, input.now);
      secondTone = 'info';
      highlight = 'none';
      wakeBlock = {
        state: 'waking',
        tone: 'info',
        title: '正在唤醒… 等待服务端回执',
        detail: '',
        action: null,
        actionLabel: '',
      };
    } else if (wake.held) {
      wakeState = 'held';
      secondLine = joinRelative('尚未确认', wake.oldestAt, input.now);
      secondTone = 'warning';
      highlight = 'warning';
      wakeBlock = {
        state: 'held',
        tone: 'warning',
        title: `尚未确认 · ${wake.count} 条提及等待重试（自动重发已暂停）`,
        detail: '',
        action: 'retry-held',
        actionLabel: '再试',
      };
    } else {
      wakeState = 'queued';
      secondLine = joinRelative(
        wake.reason === 'host-limit' ? '额度已满' : `排队 ${wake.count}`,
        wake.oldestAt,
        input.now,
      );
      secondTone = 'warning';
      highlight = 'none';
      const retryText = wake.nextAt > 0
        ? `最早 ${formatClock(wake.nextAt)} 自动重试`
        : '等待自动重试';
      wakeBlock = {
        state: 'queued',
        tone: 'warning',
        title: `唤醒排队 · ${wake.count} 条提及`,
        detail: `${queueReasonLabel(wake.reason)} · ${retryText}`,
        action: null,
        actionLabel: '',
      };
    }
  } else if (loading) {
    secondLine = '状态加载中…';
    secondTone = 'neutral';
    highlight = 'none';
  } else if (statusClass === 'idle' && conclusion && conclusion.kind !== 'none') {
    const timeSource = conclusion.sourceTs ?? updatedAt;
    secondLine = joinRelative(conclusion.chipLabel, timeSource, input.now);
    secondTone = conclusion.tone;
    highlight = conclusionHighlight(conclusion.kind);
  } else if (statusClass === 'waiting') {
    secondLine = joinRelative(statusWord, updatedAt, input.now);
    secondTone = 'neutral';
    highlight = 'warning';
  } else if (statusClass === 'unknown') {
    secondLine = joinRelative('状态未知', updatedAt, input.now);
    secondTone = 'neutral';
    highlight = 'none';
  } else {
    secondLine = joinRelative(statusWord, updatedAt, input.now);
    secondTone = 'neutral';
    highlight = 'none';
  }

  const unknownNote = statusClass === 'unknown'
    ? '暂时拿不到该成员的状态（可能未连接或会话已归档）。'
    : '';
  const quotaLevelValue = input.quotaLevel ?? 'ok';
  const showGuidance = quotaLevelValue === 'warn'
    || quotaLevelValue === 'full'
    || quotaLevelValue === 'host-limit'
    || wakeState === 'queued';
  const guidance = showGuidance ? QUOTA_GUIDANCE_TEXT : '';
  const cardMeta = [
    ...(title ? [`@${input.handle}`] : []),
    roleLabel,
    `最后活动 ${lastActivityRelative || '未知'}`,
  ].join(' · ');
  const whoAria = title ? `${title}（${roleLabel}，@${input.handle}）` : `@${input.handle}（${roleLabel}）`;
  const fullStatus = secondLine.includes(statusWord) ? secondLine : `${secondLine}（${statusWord}）`;
  const activityAbs = hasLastActivity ? lastActivityAbsolute : '';
  const queueWaitNote = wakeState === 'queued' && wake?.reason === 'host-limit' && wake.nextAt > 0
    ? `；最早 ${formatClock(wake.nextAt)} 自动重试，不是已送达`
    : '';
  const whoTip = title ? `${title}（@${input.handle} · ${roleLabel}）` : `@${input.handle}（${roleLabel}）`;
  const tooltipTitle = `${whoTip} — ${fullStatus}${queueWaitNote}；最后活动 ${activityAbs || '未知'}；点击查看最近结论`;
  const ariaLabel = `查看 ${whoAria} 的状态与最近结论，${statusWord}，${secondLine}${queueWaitNote}`;

  return {
    handle: input.handle,
    role,
    roleLabel,
    primaryText,
    isFallback,
    sessionId: input.sessionId ?? '',
    sessionState: input.sessionState,
    hasSession: Boolean(session),
    statusClass,
    statusWord,
    statusActive,
    dotTone,
    title,
    updatedAt,
    lastActivityRelative,
    lastActivityAbsolute: activityAbs,
    wakeState,
    wakeCount,
    wakeOldestAt,
    wakeBlock,
    guidance,
    secondLine,
    secondTone,
    highlight,
    conclusion,
    conclusionRole,
    conclusionTitle,
    conclusionUnfinished,
    unknownNote,
    cardMeta,
    ariaLabel,
    tooltipTitle,
  };
}

// ---------------------------------------------------------------------------
// #63 Panel room list: three-state badge, detail chips and group ordering.
//
// Pure functions over a room view model. No DOM and no browser APIs live here,
// so the §1.3 A–K truth table, the 200-message mention-window rules and the
// explicit `assignee.handle === 'you'` rule can be unit-tested with Node. The
// panel derives every field of RoomListSignal from the existing read-only APIs
// (/state, GET /rooms/{id}/tickets, GET /rooms/{id}/messages?mention=user).
// ---------------------------------------------------------------------------

export type RoomLastMessageLike = {
  author: { handle: string };
  text: string;
};

// Row-1 right-hand timestamp: today HH:MM, yesterday 昨天 HH:MM, older MM-DD.
// A room without a last message shows an em dash (never a fabricated time).
export function formatRoomListTime(
  ts: number | null | undefined,
  now: number = Date.now(),
): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '—';
  const date = new Date(ts);
  const nowDate = new Date(now);
  if (sameDate(date, nowDate)) return formatClock(ts);
  const yesterday = new Date(nowDate);
  yesterday.setDate(nowDate.getDate() - 1);
  if (sameDate(date, yesterday)) return `昨天 ${formatClock(ts)}`;
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

// Row-3 single-line preview derived purely from /state room.lastMessage.
export function roomListPreview(
  message: RoomLastMessageLike | null | undefined,
  maxChars: number = 72,
): string {
  if (!message) return '还没有消息';
  const handle = String(message.author?.handle ?? '').trim();
  const text = String(message.text ?? '').replace(/\s+/g, ' ').trim();
  if (!handle && !text) return '还没有消息';
  const prefix = handle ? `${handle}: ` : '';
  const budget = Math.max(1, Math.floor(maxChars) - prefix.length);
  const body = text.length > budget ? `${text.slice(0, Math.max(0, budget - 1))}…` : text;
  return `${prefix}${body}`;
}

// M6: visible-room roving movement. Native <button> handles Enter/Space
// itself; this helper only decides focus movement for navigation keys.
export function roomRowNavIndex(key: string, index: number, count: number): number {
  if (count <= 0 || index < 0 || index >= count) return -1;
  if (key === 'ArrowDown') return Math.min(count - 1, index + 1);
  if (key === 'ArrowUp') return Math.max(0, index - 1);
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return -1;
}

export type RoomTone = 'needs-you' | 'active' | 'done';

export type RoomMentionView = {
  hasUnread: boolean;
  // null = no trustworthy count (unknown, request failed, or truncated window).
  count: number | null;
  // null = unknown earliest unread mention time (never faked from lastMentionAt).
  earliestAt: number | null;
};

export type RoomListSignal = {
  id: string;
  name: string;
  pendingApprovals: number;
  // Active tickets assigned to the human (handle 'you'). 0 when the per-room
  // tickets request failed — a failure must never raise a 待我处理 badge.
  assignedToYou: number;
  ticketCount: number; // active total from /state
  ticketTotal: number; // total from /state
  mention: RoomMentionView;
  plainUnread: number; // non-mention unread messages
  lastActivityAt: number;
  lastMessageAt: number | null;
};

export type RoomListChipTone = 'warning' | 'success' | 'neutral' | 'primary' | 'active';
export type RoomListChip = {
  kind: 'badge' | 'approvals' | 'mention';
  text: string;
  tone: RoomListChipTone;
  ariaText: string;
};

export type RoomListChips = {
  badge: RoomListChip;
  // At most two detail chips, in the fixed order [approvals, mention].
  details: RoomListChip[];
  plainUnreadDot: boolean;
};

// Three mutually exclusive states, priority top to bottom. Done requires at
// least one ticket (a room with no tickets is always 进行中), no active tickets,
// no pending approvals, no unread @me and no plain unread.
export function deriveRoomTone(signal: RoomListSignal): RoomTone {
  if (signal.pendingApprovals > 0 || signal.assignedToYou > 0 || signal.mention.hasUnread) {
    return 'needs-you';
  }
  if (
    signal.ticketTotal >= 1
    && signal.ticketCount === 0
    && signal.pendingApprovals === 0
    && !signal.mention.hasUnread
    && signal.plainUnread === 0
  ) {
    return 'done';
  }
  return 'active';
}

// Chip row: fixed order [状态徽标][待批 N][@我 N]. Zero-valued detail chips do
// not occupy a slot. A no-count @我 still shows as 强调 pill with adaptive
// width, and reads "未读提及" (never the @ symbol, never a guessed number).
export function roomListChips(signal: RoomListSignal): RoomListChips {
  const tone = deriveRoomTone(signal);
  const badge: RoomListChip = tone === 'needs-you'
    ? { kind: 'badge', text: '待我处理', tone: 'warning', ariaText: '待我处理' }
    : tone === 'done'
      ? { kind: 'badge', text: '✓ 已完成', tone: 'neutral', ariaText: '已完成' }
      : { kind: 'badge', text: '进行中', tone: 'active', ariaText: '进行中' };
  const details: RoomListChip[] = [];
  if (signal.pendingApprovals > 0) {
    details.push({
      kind: 'approvals',
      text: `待批 ${signal.pendingApprovals}`,
      tone: 'warning',
      ariaText: `待批 ${signal.pendingApprovals}`,
    });
  }
  if (signal.mention.hasUnread) {
    if (typeof signal.mention.count === 'number' && signal.mention.count > 0) {
      details.push({
        kind: 'mention',
        text: `@我 ${signal.mention.count}`,
        tone: 'primary',
        ariaText: `未读提及 ${signal.mention.count}`,
      });
    } else {
      details.push({ kind: 'mention', text: '@我', tone: 'primary', ariaText: '未读提及' });
    }
  }
  // Plain unread never takes a chip slot, and is suppressed whenever @我 shows.
  const plainUnreadDot = !signal.mention.hasUnread && signal.plainUnread > 0;
  return { badge, details, plainUnreadDot };
}

// Screen-reader label for a room row: room name, tone, chip text and the last
// message time. A no-count @我 reads "未读提及" with no number and no @ symbol.
export function roomListAriaLabel(signal: RoomListSignal, lastMessageClock: string): string {
  const { badge, details } = roomListChips(signal);
  const parts = [`#${signal.name}`, badge.ariaText];
  for (const chip of details) parts.push(chip.ariaText);
  if (signal.plainUnread > 0 && !signal.mention.hasUnread) parts.push('未读消息');
  if (lastMessageClock) parts.push(`最后消息 ${lastMessageClock}`);
  return parts.join('，');
}

export type RoomSortKey = { segment: number; primary: number; secondary: number };

// Sort key: smaller sorts first. Within 待我处理, three continuous segments
// (no extra sub-headers): 0 = unread @me with unknown earliest time (frontmost),
// 1 = unread @me with a known earliest time (ascending), 2 = approvals/assigned
// only. Ties break on last activity descending. Other groups sort by last
// activity descending.
export function roomSortKey(signal: RoomListSignal): RoomSortKey {
  const tone = deriveRoomTone(signal);
  const secondary = -signal.lastActivityAt;
  if (tone === 'needs-you') {
    if (signal.mention.hasUnread && signal.mention.earliestAt === null) {
      return { segment: 0, primary: 0, secondary };
    }
    if (signal.mention.hasUnread && signal.mention.earliestAt !== null) {
      return { segment: 1, primary: signal.mention.earliestAt, secondary };
    }
    return { segment: 2, primary: 0, secondary };
  }
  return { segment: 0, primary: 0, secondary };
}

export type RoomListEntry = { signal: RoomListSignal; tone: RoomTone; sortKey: RoomSortKey };
export type RoomGroups = {
  needsYou: RoomListEntry[];
  active: RoomListEntry[];
  done: RoomListEntry[];
};

function compareEntries(a: RoomListEntry, b: RoomListEntry): number {
  if (a.sortKey.segment !== b.sortKey.segment) return a.sortKey.segment - b.sortKey.segment;
  if (a.sortKey.primary !== b.sortKey.primary) return a.sortKey.primary - b.sortKey.primary;
  if (a.sortKey.secondary !== b.sortKey.secondary) return a.sortKey.secondary - b.sortKey.secondary;
  return 0;
}

export function groupAndSortRooms(signals: RoomListSignal[]): RoomGroups {
  const groups: RoomGroups = { needsYou: [], active: [], done: [] };
  for (const signal of signals) {
    const tone = deriveRoomTone(signal);
    const entry: RoomListEntry = { signal, tone, sortKey: roomSortKey(signal) };
    if (tone === 'needs-you') groups.needsYou.push(entry);
    else if (tone === 'active') groups.active.push(entry);
    else groups.done.push(entry);
  }
  groups.needsYou.sort(compareEntries);
  groups.active.sort(compareEntries);
  groups.done.sort(compareEntries);
  return groups;
}

// 200-message window rules (product decision B). `messages` are the mention
// messages returned by `?mention=user&limit=200`, expected in ts-ascending
// append order. A non-ascending window is a data-contract violation: throw
// instead of silently assuming an order.
export type MentionWindowInput = {
  truncated: boolean;
  messages: ReadonlyArray<{ ts: number }>;
  seenAt: number;
  lastMentionAt: number;
};

export function deriveMentionWindow(input: MentionWindowInput): RoomMentionView {
  const msgs = input.messages;
  for (let index = 1; index < msgs.length; index += 1) {
    if (msgs[index]!.ts < msgs[index - 1]!.ts) {
      throw new Error('mention messages are not sorted by ts ascending');
    }
  }
  const seen = Number.isFinite(input.seenAt) ? input.seenAt : 0;
  const t0 = msgs.length ? msgs[0]!.ts : null;
  // Rule 3: truncated window whose earliest loaded mention is newer than the
  // seen cursor, or whose empty window has no boundary — earlier mentions are
  // unknown. Keep only the /state boolean; never fabricate count or time.
  if (input.truncated && (t0 === null || seen < t0)) {
    return { hasUnread: (Number(input.lastMentionAt) || 0) > seen, count: null, earliestAt: null };
  }
  // Rule 1 (not truncated) and rule 2 (truncated but seenAt >= T0): count and
  // earliest are exact from the window.
  const unread = msgs.filter((message) => message.ts > seen);
  if (!unread.length) return { hasUnread: false, count: 0, earliestAt: null };
  let earliest = unread[0]!.ts;
  for (const message of unread) if (message.ts < earliest) earliest = message.ts;
  return { hasUnread: true, count: unread.length, earliestAt: earliest };
}

// Mention request failed: no count and no earliest time; only the /state
// boolean (lastMentionAt > seenAt) decides whether to show a no-count @我.
export function mentionFromStateOnly(lastMentionAt: number, seenAt: number): RoomMentionView {
  const seen = Number.isFinite(seenAt) ? seenAt : 0;
  return { hasUnread: (Number(lastMentionAt) || 0) > seen, count: null, earliestAt: null };
}

// Item 1: active tickets assigned to the human. The ticket summary only
// exposes assignee.handle (no sessionId), so the only correct match is an
// explicit handle 'you'. This never reuses assigneeIsUser(): that helper's
// `!assignee.sessionId` guard is always true for a summary and would count any
// agent-assigned ticket as mine.
export function countTicketsAssignedToUser(
  tickets: ReadonlyArray<{ status: string; assignee: { handle: string } | null }>,
): number {
  let count = 0;
  for (const ticket of tickets) {
    if (ticket.status === 'done' || ticket.status === 'cancelled') continue;
    if (ticket.assignee?.handle === 'you') count += 1;
  }
  return count;
}
