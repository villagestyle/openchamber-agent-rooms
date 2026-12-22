import assert from 'node:assert/strict';

import {
  HOST_LIMIT_SETTLE_NEXT,
  aggregateWakeEntries,
  findLatestStatusLine,
  formatAbsolute,
  formatClock,
  formatRelativeTime,
  hostLimitBannerText,
  hostLimitReasonText,
  hostLimitSettleText,
  memberRole,
  memberRoleLabel,
  normalizeActivity,
  normalizeHostLimit,
  parseStatusLine,
  QUOTA_GUIDANCE_TEXT,
  QUOTA_LEGACY_GUIDANCE_TEXT,
  earliestQuotaRetryAt,
  exhaustedWakePoolSummary,
  queueReasonLabel,
  quotaAriaLabel,
  quotaBadgeText,
  quotaDetailModel,
  quotaGuidanceFor,
  quotaLevel,
  quotaLimitDetailText,
  quotaQueueReasonLabel,
  resolveMemberStatus,
  safePanelText,
  shouldShowTruncatedHint,
  wakeBannerText,
  wakeFailedBannerText,
  wakeRetryLabel,
  wakeSkippedPoolBudgetText,
  wakeSkippedRecipientLimitText,
  wakeSkippedRoomBudgetText,
  wakeUnconfirmedBannerText,
} from '../panel/status.ts';
import {
  LEADER_STATUS_TEXT_MAX,
  sanitizeLeaderStatusLabel,
  sanitizeLeaderStatusText,
} from '../shared/leader-status.ts';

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

const NOW = new Date(2026, 11, 15, 12, 0, 0).getTime();
const justNow = NOW - 20_000;

// ---------------------------------------------------------------------------
// Status-line parser contract
// ---------------------------------------------------------------------------

test('parses the documented full status line example', () => {
  const parsed = parseStatusLine('**状态：完成 | 抽查完，2 张僵尸单已派 | 并行 0/3 | 下一步：明早看 #22**');
  assert.ok(parsed);
  assert.equal(parsed.label, '完成');
  assert.equal(parsed.kind, 'done');
  assert.equal(parsed.tone, 'success');
  assert.equal(parsed.supplement, '');
  assert.equal(parsed.progress, '抽查完，2 张僵尸单已派 · 并行 0/3');
  assert.equal(parsed.next, '明早看 #22');
});

test('parses parenthetical supplement and collapsed progress', () => {
  const parsed = parseStatusLine('状态：完成（rev2 就绪，待复验） | 收到... | 下一步：...');
  assert.ok(parsed);
  assert.equal(parsed.label, '完成');
  assert.equal(parsed.supplement, 'rev2 就绪，待复验');
  assert.equal(parsed.progress, '收到...');
  assert.equal(parsed.next, '...');
});

test('tolerates emphasis wrappers, half-width colon/pipe, whitespace and half-width parentheses', () => {
  const cases = [
    ['__状态: 等待｜进展：等审批｜下一步: 重试__', '等待', 'info', '等审批', '重试'],
    ['_状态：需决策_', '需决策', 'warning', '', ''],
    ['  *状态: 阻塞*  ', '阻塞', 'error', '', ''],
    ['** 状态：失败 | 环境挂了 **', '失败', 'error', '环境挂了', ''],
    ['状态：完成(rev2)', '完成', 'success', '', ''],
  ];
  for (const [text, label, tone, progress, next] of cases) {
    const parsed = parseStatusLine(text);
    assert.ok(parsed, text);
    assert.equal(parsed.label, label, text);
    assert.equal(parsed.tone, tone, text);
    assert.equal(parsed.progress, progress, text);
    assert.equal(parsed.next, next, text);
  }
});

test('keeps an unknown status word as a neutral label', () => {
  const parsed = parseStatusLine('状态：进行中 | 已跑一半');
  assert.ok(parsed);
  assert.equal(parsed.label, '进行中');
  assert.equal(parsed.kind, 'other');
  assert.equal(parsed.tone, 'neutral');
  assert.equal(parsed.progress, '已跑一半');
});

test('ignores non-status lines and takes the last matching line in a message', () => {
  assert.equal(parseStatusLine('hello\nworld'), null);
  assert.equal(parseStatusLine('状态：'), null);
  const parsed = parseStatusLine('状态：等待 | 进展：A\n别的正文\n状态：完成 | 进展：B | 下一步：C');
  assert.ok(parsed);
  assert.equal(parsed.label, '完成');
  assert.equal(parsed.progress, 'B');
  assert.equal(parsed.next, 'C');
});

// ---------------------------------------------------------------------------
// Latest message resolution
// ---------------------------------------------------------------------------

const member = { handle: 'dev', sessionId: 'ses_dev' };
const msg = (id, ts, text, handle = 'dev', extra = {}) => ({
  id,
  ts,
  author: { kind: 'agent', handle, sessionId: handle === 'dev' ? 'ses_dev' : `ses_${handle}` },
  text,
  ...extra,
});

test('findLatestStatusLine scans newest first, only that member, skipping notices', () => {
  const messages = [
    msg('m1', NOW - 50_000, '状态：需决策 | 进展：旧的'),
    msg('m2', NOW - 40_000, '**状态：完成 | 进展：旧的完成**'),
    msg('m3', NOW - 30_000, '状态：阻塞 | 进展：别人的', 'product'),
    msg('m4', NOW - 20_000, '状态：完成 | 进展：系统 notice', 'dev', { notice: true }),
    msg('m5', NOW - 10_000, '普通正文，不是状态行'),
  ];
  const line = findLatestStatusLine(messages, member);
  assert.ok(line);
  assert.equal(line.messageId, 'm2');
  assert.equal(line.label, '完成');
  assert.equal(line.progress, '旧的完成');
  assert.equal(line.ts, NOW - 40_000);
});

test('findLatestStatusLine returns null when there is no valid status line', () => {
  const messages = [
    msg('m1', NOW - 10_000, '进度更新：马上好'),
    msg('m2', NOW - 5_000, '状态：完成', 'product'),
  ];
  assert.equal(findLatestStatusLine(messages, member), null);
});

// ---------------------------------------------------------------------------
// Relative and absolute time (zh-CN only)
// ---------------------------------------------------------------------------

test('relative time buckets: 刚刚 / N 分钟前 / N 小时前 / 昨天 HH:MM / MM-DD HH:MM', () => {
  assert.equal(formatRelativeTime(NOW - 30_000, NOW), '刚刚');
  assert.equal(formatRelativeTime(NOW - 60_000, NOW), '1 分钟前');
  assert.equal(formatRelativeTime(NOW - 59 * 60_000, NOW), '59 分钟前');
  assert.equal(formatRelativeTime(NOW - 60 * 60_000, NOW), '1 小时前');
  assert.equal(formatRelativeTime(NOW - 3 * 60 * 60_000 - 5 * 60_000, NOW), '3 小时前');
  const yesterday = new Date(2026, 11, 14, 9, 5, 0).getTime();
  assert.equal(formatRelativeTime(yesterday, NOW), '昨天 09:05');
  const earlier = new Date(2026, 11, 12, 21, 7, 0).getTime();
  assert.equal(formatRelativeTime(earlier, NOW), '12-12 21:07');
  assert.equal(formatRelativeTime(NOW + 45_000, NOW), '刚刚');
  assert.equal(formatRelativeTime(0, NOW), '');
  assert.equal(formatAbsolute(NOW), '2026-12-15 12:00');
});

test('relative time over one year uses YYYY-MM-DD and never English words', () => {
  const old = new Date(2024, 0, 2, 3, 4, 0).getTime();
  assert.equal(formatRelativeTime(old, NOW), '2024-01-02');
  const samples = [
    formatRelativeTime(NOW - 5_000, NOW),
    formatRelativeTime(NOW - 5 * 60_000, NOW),
    formatRelativeTime(NOW - 5 * 3_600_000, NOW),
    formatRelativeTime(new Date(2026, 11, 14, 23, 59, 0).getTime(), NOW),
    formatRelativeTime(old, NOW),
  ];
  for (const sample of samples) {
    assert.ok(sample.length > 0);
    assert.equal(/ago|just now|minute|hour|yesterday|today/i.test(sample), false, sample);
    assert.equal(/[A-Za-z]/.test(sample), false, sample);
  }
});

// ---------------------------------------------------------------------------
// Session activity labels
// ---------------------------------------------------------------------------

test('normalizeActivity maps busy/waiting/idle/unknown to zh-CN status words and dot tones', () => {
  assert.deepEqual(normalizeActivity('running'), { className: 'running', word: '运行中', dotTone: 'success', active: true });
  assert.deepEqual(normalizeActivity('busy'), { className: 'running', word: '运行中', dotTone: 'success', active: true });
  assert.deepEqual(normalizeActivity('retrying'), { className: 'running', word: '运行中', dotTone: 'success', active: true });
  assert.deepEqual(normalizeActivity('waiting-permission'), { className: 'waiting', word: '等待审批', dotTone: 'warning', active: true });
  assert.deepEqual(normalizeActivity('waiting-question'), { className: 'waiting', word: '等待回答', dotTone: 'warning', active: true });
  assert.deepEqual(normalizeActivity('waiting'), { className: 'waiting', word: '等待中', dotTone: 'warning', active: true });
  assert.deepEqual(normalizeActivity('idle'), { className: 'idle', word: '空闲', dotTone: 'info', active: false });
  assert.deepEqual(normalizeActivity('mystery'), { className: 'unknown', word: '状态未知', dotTone: 'unknown', active: false });
  assert.deepEqual(normalizeActivity(null), { className: 'unknown', word: '状态未知', dotTone: 'unknown', active: false });
});

// ---------------------------------------------------------------------------
// Anti-fake-completion and conclusion rules
// ---------------------------------------------------------------------------

function status(overrides = {}) {
  return resolveMemberStatus({
    handle: 'dev',
    role: 'member',
    sessionId: 'ses_secret_123',
    sessionState: 'ready',
    session: { title: 'Dev / 开发', activity: 'idle', outcome: null, doneSuggested: false, updatedAt: NOW - 5 * 60_000 },
    statusLine: null,
    wake: null,
    now: NOW,
    ...overrides,
  });
}

test('idle without status line / doneSuggested / failure is just 空闲 + 暂无本轮结论 (no fake 完成)', () => {
  const result = status({ session: { title: 'Dev / 开发', activity: 'idle', outcome: null, updatedAt: NOW - 5 * 60_000 } });
  assert.equal(result.statusClass, 'idle');
  assert.equal(result.statusWord, '空闲');
  assert.equal(result.secondLine, '空闲 · 5 分钟前');
  assert.equal(result.highlight, 'none');
  assert.equal(result.conclusion.kind, 'none');
  assert.equal(result.conclusion.badgeLabel, '');
  assert.equal(result.conclusion.explanation, '暂无本轮结论。');
  assert.equal(result.conclusionTitle, '最近一轮结论');
  assert.equal(result.cardMeta, '@dev · 成员 · 最后活动 5 分钟前');
  const visible = JSON.stringify({ second: result.secondLine, conclusion: result.conclusion });
  assert.equal(visible.includes('完成'), false);
  assert.equal(visible.includes('可能完成'), false);
});

test('doneSuggested + idle shows neutral 可能完成 with exact copy, never green', () => {
  const result = status({
    session: { title: 'Dev / 开发', activity: 'idle', outcome: null, doneSuggested: true, updatedAt: NOW - 2 * 60_000 },
  });
  assert.equal(result.secondLine, '可能完成 · 2 分钟前');
  assert.equal(result.secondTone, 'neutral');
  assert.equal(result.highlight, 'none');
  assert.equal(result.conclusion.kind, 'maybe-done');
  assert.equal(result.conclusion.badgeLabel, '可能完成');
  assert.equal(result.conclusion.tone, 'neutral');
  assert.equal(result.conclusion.explanation, '上一轮看起来已结束，但还没有发本轮结论。请确认后再安排下一步。');
  assert.equal(result.conclusion.chipLabel, '可能完成');
});

test('outcome=failed + idle takes priority over doneSuggested and says 上轮失败', () => {
  const result = status({
    session: { title: 'Dev / 开发', activity: 'idle', outcome: 'failed', doneSuggested: true, updatedAt: NOW - 2 * 60_000 },
  });
  assert.equal(result.secondLine, '上轮失败 · 2 分钟前');
  assert.equal(result.conclusion.kind, 'prev-failed');
  assert.equal(result.conclusion.badgeLabel, '上轮失败');
  assert.equal(result.conclusion.tone, 'error');
  assert.equal(result.highlight, 'error');
  assert.equal(result.conclusion.explanation, '上一轮以失败结束，且没有发本轮状态行。');
});

test('explicit 状态：完成 is the only path to green 完成', () => {
  const line = { ...parseStatusLine('状态：完成（rev3 就绪） | 进展：A | 下一步：B'), messageId: 'm1', ts: NOW - 2 * 60_000 };
  const result = status({ statusLine: line });
  assert.equal(result.secondLine, '完成 · 2 分钟前');
  assert.equal(result.secondTone, 'success');
  assert.equal(result.highlight, 'none');
  assert.equal(result.conclusion.kind, 'done');
  assert.equal(result.conclusion.badgeLabel, '完成');
  assert.equal(result.conclusion.tone, 'success');
  assert.equal(result.conclusion.supplement, 'rev3 就绪');
  assert.equal(result.conclusion.sourceLine, `结论来自 ${formatClock(NOW - 2 * 60_000)} 的房间消息`);
  assert.equal(result.conclusion.progress, 'A');
  assert.equal(result.conclusion.next, 'B');
});

test('needs-decision, blocked, failed and waiting status lines map to the specified tones/highlights', () => {
  const at = NOW - 3 * 60_000;
  const lineFor = (text) => ({ ...parseStatusLine(text), messageId: 'm', ts: at });
  const need = status({ statusLine: lineFor('状态：需决策 | 等你选') });
  assert.equal(need.conclusion.tone, 'warning');
  assert.equal(need.highlight, 'warning');
  assert.equal(need.secondTone, 'warning');

  const blocked = status({ statusLine: lineFor('状态：阻塞 | 等 API') });
  assert.equal(blocked.conclusion.tone, 'error');
  assert.equal(blocked.highlight, 'error');
  assert.equal(blocked.secondTone, 'error');

  const failed = status({ statusLine: lineFor('状态：失败 | 测试挂了') });
  assert.equal(failed.conclusion.tone, 'error');
  assert.equal(failed.highlight, 'error');
  assert.equal(failed.conclusion.badgeLabel, '失败');

  const waiting = status({ statusLine: lineFor('状态：等待 | 等审批') });
  assert.equal(waiting.conclusion.tone, 'info');
  assert.equal(waiting.highlight, 'none');
  assert.equal(waiting.secondTone, 'info');
});

test('unknown status word becomes a neutral chip label capped at 8 characters, full badge in card', () => {
  const label = '这是一个非常长的状态标签';
  const line = { ...parseStatusLine(`状态：${label} | 正在跑`), messageId: 'm', ts: NOW - 60_000 };
  const result = status({ statusLine: line });
  assert.equal(result.conclusion.kind, 'other');
  assert.equal(result.conclusion.tone, 'neutral');
  assert.equal(result.conclusion.badgeLabel, label);
  assert.equal(Array.from(result.conclusion.chipLabel).length, 8);
  assert.equal(result.conclusion.chipLabel.endsWith('…'), true);
  assert.equal(result.secondLine, `${result.conclusion.chipLabel} · 1 分钟前`);
  assert.equal(result.highlight, 'none');
});

// ---------------------------------------------------------------------------
// busy / waiting shows the previous conclusion only in the card
// ---------------------------------------------------------------------------

test('busy hides the previous 完成 on the chip and labels the card 上一轮结论（本轮尚未结束）', () => {
  const line = { ...parseStatusLine('状态：完成 | 进展：上轮修完 | 下一步：复验'), messageId: 'm1', ts: NOW - 2 * 60_000 };
  const result = status({
    session: { title: 'Dev / 开发', activity: 'running', outcome: 'completed', updatedAt: NOW - 10_000 },
    statusLine: line,
  });
  assert.equal(result.statusClass, 'running');
  assert.equal(result.statusWord, '运行中');
  assert.equal(result.secondLine, '运行中 · 刚刚');
  assert.equal(result.secondLine.includes('完成'), false);
  assert.equal(result.secondLine.includes('可能完成'), false);
  assert.equal(result.statusActive, true);
  assert.equal(result.conclusionRole, 'previous');
  assert.equal(result.conclusionTitle, '上一轮结论');
  assert.equal(result.conclusionUnfinished, true);
  assert.equal(result.conclusion.kind, 'done');
  assert.equal(result.conclusion.badgeLabel, '完成');
});

test('waiting (incl. waiting-permission) shows waiting word + warning highlight and keeps previous conclusion in card only', () => {
  const line = { ...parseStatusLine('状态：失败 | 上轮挂了'), messageId: 'm1', ts: NOW - 4 * 60_000 };
  const result = status({
    session: { title: 'HR / 人事', activity: 'waiting-permission', outcome: null, updatedAt: NOW - 60_000 },
    statusLine: line,
  });
  assert.equal(result.statusClass, 'waiting');
  assert.equal(result.statusWord, '等待审批');
  assert.equal(result.dotTone, 'warning');
  assert.equal(result.secondLine, '等待审批 · 1 分钟前');
  assert.equal(result.secondTone, 'neutral');
  assert.equal(result.highlight, 'warning');
  assert.equal(result.conclusionRole, 'previous');
  assert.equal(result.conclusionTitle, '上一轮结论');
  assert.equal(result.conclusionUnfinished, true);
  assert.equal(result.conclusion.kind, 'failed');
  assert.equal(result.secondLine.includes('失败'), false);
});

// ---------------------------------------------------------------------------
// Wake priority, counts and blocks
// ---------------------------------------------------------------------------

test('aggregateWakeEntries only counts the member pending queue rows and merges flags', () => {
  const entries = [
    { roomId: 'r1', sessionId: 's1', count: 2, oldestAt: NOW - 300_000, nextAt: NOW + 120_000, failed: false, held: false },
    { roomId: 'r1', sessionId: 's1', count: 1, oldestAt: NOW - 600_000, nextAt: NOW + 60_000, failed: false, held: false },
    { roomId: 'r2', sessionId: 's1', count: 9, oldestAt: NOW - 1000, nextAt: 0, failed: true, held: true },
    { roomId: 'r1', sessionId: 's2', count: 5, oldestAt: NOW - 1000, nextAt: 0, failed: true, held: false },
  ];
  const wake = aggregateWakeEntries(entries, 'r1', 's1', false, 'room-budget', NOW + 300_000);
  assert.equal(wake.count, 3);
  assert.equal(wake.oldestAt, NOW - 600_000);
  assert.equal(wake.nextAt, NOW + 60_000);
  assert.equal(wake.failed, false);
  assert.equal(wake.held, false);
  assert.equal(wake.reason, 'room-budget');
  assert.equal(aggregateWakeEntries(entries, 'r3', 's1', false), null);
});

test('wake failed outranks the conclusion on the chip and keeps the conclusion separate in the card', () => {
  const line = { ...parseStatusLine('状态：失败 | 上轮失败了'), messageId: 'm1', ts: NOW - 4 * 60_000 };
  const result = status({
    statusLine: line,
    wake: {
      count: 2,
      oldestAt: NOW - 2 * 60_000,
      nextAt: 0,
      failed: true,
      held: false,
      waking: true,
      reason: null,
    },
  });
  assert.equal(result.wakeState, 'failed');
  assert.equal(result.secondLine, '唤醒失败 · 2 分钟前');
  assert.equal(result.secondTone, 'error');
  assert.equal(result.highlight, 'error');
  assert.equal(result.wakeBlock.state, 'failed');
  assert.equal(result.wakeBlock.tone, 'error');
  assert.equal(result.wakeBlock.title, '唤醒失败 · 2 条提及未送达');
  assert.equal(result.wakeBlock.detail, '关闭后也可在房间唤醒条重试');
  assert.equal(result.wakeBlock.detail.includes('Wake now'), false);
  assert.equal(result.wakeBlock.detail.includes('房间头'), false);
  assert.equal(result.wakeBlock.action, 'retry');
  assert.equal(result.wakeBlock.actionLabel, '重试唤醒');
  assert.equal(result.conclusion.badgeLabel, '失败');
  assert.notEqual(result.wakeBlock.title, result.conclusion.badgeLabel);
});

test('held, queued and waking wake states have the specified copy and highlight', () => {
  const held = status({
    wake: { count: 3, oldestAt: NOW - 60_000, nextAt: 0, failed: false, held: true, waking: false },
  });
  assert.equal(held.secondLine, '尚未确认 · 1 分钟前');
  assert.equal(held.secondTone, 'warning');
  assert.equal(held.highlight, 'warning');
  assert.equal(held.wakeBlock.title, '尚未确认 · 3 条提及等待重试（自动重发已暂停）');
  assert.equal(held.wakeBlock.actionLabel, '再试');

  const queuedAt = new Date(2026, 11, 15, 12, 30, 0).getTime();
  const queued = status({
    wake: {
      count: 2,
      oldestAt: NOW - 2 * 60_000,
      nextAt: queuedAt,
      failed: false,
      held: false,
      waking: false,
      reason: 'room-budget',
    },
  });
  assert.equal(queued.secondLine, '排队 2 · 2 分钟前');
  assert.equal(queued.secondTone, 'warning');
  assert.equal(queued.highlight, 'none');
  assert.equal(queued.wakeBlock.title, '唤醒排队 · 2 条提及');
  assert.equal(queued.wakeBlock.detail, '本房额度已满 · 最早 12:30 自动重试');
  assert.equal(queued.wakeBlock.action, null);

  const queuedNoTime = status({
    wake: { count: 1, oldestAt: NOW - 60_000, nextAt: 0, failed: false, held: false, waking: false, reason: 'other' },
  });
  assert.equal(queuedNoTime.wakeBlock.detail, '其他 · 等待自动重试');

  const waking = status({
    wake: { count: 2, oldestAt: NOW - 2 * 60_000, nextAt: NOW + 60_000, failed: false, held: false, waking: true },
  });
  assert.equal(waking.wakeState, 'waking');
  assert.equal(waking.secondLine, '唤醒中… · 2 分钟前');
  assert.equal(waking.secondTone, 'info');
  assert.equal(waking.highlight, 'none');
  assert.equal(waking.wakeBlock.title, '正在唤醒… 等待服务端回执');
  assert.equal(waking.wakeBlock.action, null);
});

test('queueReasonLabel maps service wake-skipped reasons to zh-CN labels', () => {
  assert.equal(queueReasonLabel('host-limit'), '唤醒额度已满（限流）');
  assert.equal(queueReasonLabel('room-budget'), '本房额度已满');
  assert.equal(queueReasonLabel('agent-budget'), '全局唤醒池已满');
  assert.equal(queueReasonLabel('human-budget'), '全局唤醒池已满');
  assert.equal(queueReasonLabel('force-budget'), '全局唤醒池已满');
  assert.equal(queueReasonLabel('recipient-limit'), '其他');
  assert.equal(queueReasonLabel(null), '其他');
  assert.equal(queueReasonLabel('something-new'), '其他');
  // The three queue causes must stay distinguishable, never all "池已满".
  assert.notEqual(queueReasonLabel('host-limit'), queueReasonLabel('room-budget'));
  assert.notEqual(queueReasonLabel('room-budget'), queueReasonLabel('agent-budget'));
});

test('wake banner retry label matches the button in failed, held, mixed and queued states', () => {
  // Held entries keep the #22 "再试" label; failed/queued keep "Wake now".
  assert.equal(wakeRetryLabel(false), 'Wake now');
  assert.equal(wakeRetryLabel(true), '再试');

  const failedOnly = wakeBannerText({ total: 2, failed: true, held: false, retryLabel: wakeRetryLabel(false) });
  assert.equal(failedOnly, '2 条提及唤醒失败，仍在队列，点 Wake now 重试。');
  assert.ok(failedOnly.includes(wakeRetryLabel(false)));
  assert.equal(failedOnly.includes('再试'), false);

  const heldOnly = wakeBannerText({ total: 3, failed: false, held: true, retryLabel: wakeRetryLabel(true) });
  assert.equal(heldOnly, '3 条提及未确认');
  assert.equal(heldOnly.includes('Wake now'), false);
  assert.equal(heldOnly.includes('再试'), false);
  assert.equal(wakeRetryLabel(true), '再试');

  // #25 review U1b: a failed + held mix names only the button the banner shows.
  const mixedLabel = wakeRetryLabel(true);
  assert.equal(mixedLabel, '再试');
  const mixed = wakeBannerText({ total: 2, failed: true, held: true, retryLabel: mixedLabel });
  assert.equal(mixed, '2 条提及未确认或唤醒失败，点『再试』重试。');
  assert.ok(mixed.includes(mixedLabel));
  assert.equal(mixed.includes('Wake now'), false);

  // #20 force-full / queued banner copy is unchanged.
  const queuedPool = wakeBannerText({
    total: 4,
    failed: false,
    held: false,
    retryLabel: wakeRetryLabel(false),
    pool: 'agent 8/10',
    nextClock: '12:30',
  });
  assert.equal(queuedPool, 'agent 8/10 池已满，4 条提及排队到 12:30。');
  const forceFull = wakeBannerText({
    total: 4,
    failed: false,
    held: false,
    retryLabel: wakeRetryLabel(false),
    pool: 'force 10/10',
    nextClock: '12:30',
    forceFullNote: '12:45 重置后才能 Wake now。',
  });
  assert.equal(forceFull, 'force 10/10 池已满，4 条提及排队到 12:30。12:45 重置后才能 Wake now。');
  const plainQueued = wakeBannerText({
    total: 1,
    failed: false,
    held: false,
    retryLabel: wakeRetryLabel(false),
    pool: '',
    nextClock: '12:30',
    forceFullNote: '',
  });
  assert.equal(plainQueued, '1 条提及在唤醒队列，最早 12:30 自动重试。');
});

test('0.4.0 off-mode wake pool summary never reports a 0-limit pool as exhausted', () => {
  // Default off snapshot: agent 0/0, human 46/50, force 56/60.
  assert.equal(exhaustedWakePoolSummary({
    agent: { used: 0, limit: 0 },
    human: { used: 46, limit: 50 },
    force: { used: 56, limit: 60 },
  }), '');
  // A zero-limit pool with a zero count is still not exhausted.
  assert.equal(exhaustedWakePoolSummary({
    agent: { used: 0, limit: 0 },
    human: { used: 0, limit: 50 },
    force: { used: 0, limit: 60 },
  }), '');
  // human exhausted but agent off: report the human pool, not agent 0/0.
  assert.equal(exhaustedWakePoolSummary({
    agent: { used: 0, limit: 0 },
    human: { used: 50, limit: 50 },
    force: { used: 40, limit: 60 },
  }), 'human 50/50');
  // force takes precedence and is reported first.
  assert.equal(exhaustedWakePoolSummary({
    agent: { used: 0, limit: 0 },
    human: { used: 50, limit: 50 },
    force: { used: 60, limit: 60 },
  }), 'force 60/60');
  // Legacy snapshot keeps the old agent exhaustion behavior.
  assert.equal(exhaustedWakePoolSummary({
    agent: { used: 100, limit: 100 },
    human: { used: 10, limit: 10 },
    force: { used: 10, limit: 10 },
  }), 'force 10/10');
});

test('host-limit banner, settle, skipped and failed copy follow the product copy table', () => {
  assert.equal(
    hostLimitReasonText(60),
    '唤醒额度已满（OpenChamber 每小时共享上限 60 次）',
  );
  assert.equal(
    hostLimitReasonText(30),
    '唤醒额度已满（OpenChamber 每小时共享上限 30 次）',
  );
  assert.equal(
    hostLimitBannerText(3, 57, 60, '12:30'),
    '唤醒额度 57/60（OpenChamber 每小时共享上限），3 条提及排队到 12:30，不是已送达。紧急事项可改为直接私聊对方负责人；非紧急等待自动重试。',
  );
  assert.equal(
    hostLimitBannerText(2, 28, 30, '13:05'),
    '唤醒额度 28/30（OpenChamber 每小时共享上限），2 条提及排队到 13:05，不是已送达。紧急事项可改为直接私聊对方负责人；非紧急等待自动重试。',
  );
  assert.equal(
    hostLimitSettleText('Dev', 2, 57, 60, '12:30'),
    'Dev 的 2 条提及仍在队列：唤醒额度已满（57/60），最早 12:30 自动重试。',
  );
  assert.equal(
    HOST_LIMIT_SETTLE_NEXT,
    '这不是已送达；紧急事项请改为直接私聊对方负责人，非紧急等待自动重试。',
  );
  assert.equal(
    wakeSkippedRoomBudgetText(4, '12:30'),
    '本房额度已满，4 条提及排队到 12:30，不是已送达。',
  );
  assert.equal(
    wakeSkippedPoolBudgetText('agent', 4, '12:30'),
    '全局唤醒池已满（agent 池），4 条提及排队到 12:30，不是已送达。',
  );
  assert.equal(
    wakeSkippedRecipientLimitText(12, 3),
    '这条消息的可唤醒目标超过 12 个，3 个目标未排队；房间 notice 已记录。',
  );
  assert.equal(
    wakeUnconfirmedBannerText(2, 12),
    '宿主已接受唤醒提示，但目标会话 12 秒内没有启动；2 条提及仍在队列，自动重发已暂停。房间 notice 已记录，点唤醒条的 Wake now 重试。',
  );
  assert.equal(
    wakeFailedBannerText('超时', true),
    '唤醒未完成：超时。稍后自动重试；提及仍在队列。',
  );
  assert.equal(
    wakeFailedBannerText('超时', false),
    '唤醒未完成：超时。提及仍在队列；点唤醒条的 Wake now 重试。',
  );

  // Complement wording for the skipped banner branches in wakeBannerText.
  assert.equal(
    wakeBannerText({
      total: 3,
      failed: false,
      held: false,
      retryLabel: 'Wake now',
      reason: 'host-limit',
      hostPrompt: { used: 57, limit: 60 },
      nextClock: '12:30',
    }),
    '唤醒额度 57/60（OpenChamber 每小时共享上限），3 条提及排队到 12:30，不是已送达。紧急事项可改为直接私聊对方负责人；非紧急等待自动重试。',
  );
  assert.equal(
    wakeBannerText({
      total: 2,
      failed: false,
      held: false,
      retryLabel: 'Wake now',
      reason: 'room-budget',
      nextClock: '12:30',
    }),
    '本房额度已满，2 条提及排队到 12:30，不是已送达。',
  );
  assert.equal(
    wakeBannerText({
      total: 2,
      failed: false,
      held: false,
      retryLabel: 'Wake now',
      reason: 'agent-budget',
      pool: 'agent 8/10',
      nextClock: '12:30',
    }),
    '全局唤醒池已满（agent 8/10 池），2 条提及排队到 12:30，不是已送达。',
  );
});

test('host-limit copy never contains banned wording, @handle or session ids and renders configured limits', () => {
  const texts = [
    hostLimitReasonText(30),
    hostLimitBannerText(3, 28, 30, '12:30'),
    hostLimitSettleText('Dev', 2, 28, 30, '12:30'),
    HOST_LIMIT_SETTLE_NEXT,
    wakeSkippedRoomBudgetText(2, '12:30'),
    wakeSkippedPoolBudgetText('agent', 2, '12:30'),
    wakeUnconfirmedBannerText(2, 12),
    wakeFailedBannerText('超时', true),
    wakeFailedBannerText('超时', false),
  ];
  const joined = texts.join('\n');
  for (const banned of ['宿主拒绝', '重试 5 次', '唤醒失败（已重试 5 次）', '房间头部', '可立即唤醒', '可立即发送']) {
    assert.equal(joined.includes(banned), false, `banned phrase present: ${banned}`);
  }
  assert.equal(texts[0].includes('30'), true);
  assert.equal(texts[0].includes('60'), false);
  assert.equal(texts[1].includes('28/30'), true);
  assert.equal(texts[1].includes('60'), false);
  assert.equal(texts[2].includes('28/30'), true);
  assert.equal(joined.includes('ses_'), false);
  // No parseable @handle / @额度 literals in new copy.
  assert.equal(/@[a-zA-Z0-9]/.test(joined), false);
});

test('member card queued host-limit detail names the limit reason and next retry without failure tone', () => {
  const queuedAt = new Date(2026, 11, 15, 12, 30, 0).getTime();
  const result = status({
    wake: {
      count: 2,
      oldestAt: NOW - 2 * 60_000,
      nextAt: queuedAt,
      failed: false,
      held: false,
      waking: false,
      reason: 'host-limit',
    },
  });
  assert.equal(result.wakeState, 'queued');
  assert.equal(result.wakeBlock.state, 'queued');
  assert.equal(result.wakeBlock.tone, 'warning');
  assert.equal(result.wakeBlock.action, null);
  assert.equal(result.wakeBlock.detail, '唤醒额度已满（限流） · 最早 12:30 自动重试');
  assert.equal(result.secondLine.startsWith('额度已满'), true);
  assert.equal(result.ariaLabel.includes('最早 12:30 自动重试'), true);
  assert.equal(result.ariaLabel.includes('不是已送达'), true);
  assert.equal(result.tooltipTitle.includes('最早 12:30 自动重试'), true);
  const card = `${result.secondLine} ${result.wakeBlock.title} ${result.wakeBlock.detail}`;
  assert.equal(card.includes('失败'), false);
  assert.equal(card.includes('宿主拒绝'), false);
  assert.equal(card.includes('ses_'), false);
});

test('legacy quota badge shows host, agent and room counts and crosses warn/full thresholds', () => {
  const normal = {
    hostUsed: 12,
    hostLimit: 60,
    agentUsed: 20,
    agentLimit: 100,
    roomUsed: 8,
    roomLimit: 40,
    humanUsed: 1,
    humanLimit: 10,
    forceUsed: 0,
    forceLimit: 10,
  };
  assert.equal(
    quotaBadgeText(normal),
    '唤醒额度 宿主 12/60 · agent 20/100 · 本房 8/40',
  );
  assert.equal(quotaLevel(normal), 'ok');
  assert.equal(quotaGuidanceFor('ok', false), '');
  assert.equal(quotaBadgeText({ ...normal, hostUsed: 20, hostLimit: 30 }).includes('20/30'), true);
  assert.equal(quotaBadgeText({ ...normal, hostUsed: 20, hostLimit: 30 }).includes('60'), false);

  assert.equal(quotaLevel({ ...normal, hostUsed: 47 }), 'ok');
  assert.equal(quotaLevel({ ...normal, hostUsed: 48 }), 'warn');
  assert.equal(quotaLevel({ ...normal, agentUsed: 80 }), 'warn');
  assert.equal(quotaLevel({ ...normal, roomUsed: 32 }), 'warn');
  assert.equal(quotaLevel({ ...normal, hostUsed: 60 }), 'host-limit');
  assert.equal(quotaLevel({ ...normal, hostUsed: 10, limited: true }), 'host-limit');
  assert.equal(quotaLevel({ ...normal, forceUsed: 10 }), 'full');
  assert.equal(quotaLevel({ ...normal, queued: 2 }), 'warn');
  assert.equal(quotaGuidanceFor('warn', false), QUOTA_GUIDANCE_TEXT);
  assert.equal(quotaGuidanceFor('host-limit', false), QUOTA_GUIDANCE_TEXT);
  assert.equal(
    QUOTA_GUIDANCE_TEXT,
    '宿主额度留给用户，agent 协作请走私聊；如用户额度紧张可稍候重试。',
  );
});

test('off-mode quota never implies agent exhaustion and distinguishes user pool exhaustion from host exhaustion', () => {
  const base = {
    hostUsed: 5,
    hostLimit: 60,
    agentUsed: 0,
    agentLimit: 0,
    roomUsed: 0,
    roomLimit: 0,
    humanUsed: 0,
    humanLimit: 50,
    forceUsed: 0,
    forceLimit: 60,
  };
  assert.equal(quotaLevel(base), 'ok');
  assert.equal(quotaBadgeText(base), '用户唤醒额度 宿主 5/60（剩 55） · agent 走私聊');
  assert.equal(quotaLevel({ ...base, humanUsed: 50 }), 'warn');
  assert.equal(quotaLevel({ ...base, forceUsed: 60 }), 'warn');
  assert.equal(quotaLevel({ ...base, hostUsed: 59 }), 'warn');
  assert.equal(quotaLevel({ ...base, hostUsed: 60 }), 'full');
  assert.equal(quotaLevel({ ...base, hostUsed: 56, limited: true }), 'host-limit');
  const detail = quotaDetailModel(base);
  assert.ok(detail.lines.some((line) => line.label === '宿主共享窗口（用户专用）'));
  assert.ok(detail.lines.some((line) => line.label === '用户提及' && line.value === '0/50'));
  assert.ok(detail.lines.some((line) => line.label === '审批/优先' && line.value === '0/60'));
  assert.ok(detail.lines.some((line) => line.label === 'agent 协作' && line.value.includes('0 占用宿主额度')));
  assert.equal(detail.lines.some((line) => line.value.includes('agent 0/0') || line.value.includes('本房 0/0')), false);
});

test('normal legacy quota badge and detail stay free of direct-chat guidance until warn/full/queued/limited', () => {
  const normal = {
    hostUsed: 12,
    hostLimit: 60,
    agentUsed: 20,
    agentLimit: 100,
    roomUsed: 8,
    roomLimit: 40,
    humanUsed: 1,
    humanLimit: 10,
    forceUsed: 0,
    forceLimit: 10,
    hostNextAt: new Date(2026, 11, 15, 12, 30, 0).getTime(),
    hostResetAt: new Date(2026, 11, 15, 13, 0, 0).getTime(),
  };
  const detail = quotaDetailModel(normal);
  assert.equal(detail.level, 'ok');
  assert.equal(detail.statusLabel, '');
  assert.equal(detail.guidance, '');
  assert.equal(detail.limitLine, '');
  assert.equal(detail.notDelivered, false);
  assert.equal(detail.lines.some((line) => line.label === '宿主 prompt 窗口'), true);
  assert.equal(detail.lines.some((line) => line.value.includes('human 1/10') && line.value.includes('force 0/10')), true);
  assert.equal(detail.lines.some((line) => line.value.includes('本房') || line.value === 'agent 8/40'), true);
  const normalText = [
    detail.badgeText,
    detail.statusLabel,
    detail.guidance,
    detail.limitLine,
    ...detail.lines.flatMap((line) => [line.label, line.value]),
  ].join(' ');
  assert.equal(normalText.includes('私聊'), false);
  assert.equal(normalText.includes('不是已送达'), false);
  assert.equal(normalText.includes('宿主拒绝'), false);
  assert.equal(normalText.includes('ses_'), false);
  assert.equal(/@[a-zA-Z0-9]/.test(normalText), false);
  // The technical term lives only in the detail rows, never in the badge,
  // status label or guidance.
  assert.equal(detail.badgeText.includes('宿主 prompt 窗口'), false);
  assert.equal(detail.guidance.includes('宿主 prompt 窗口'), false);

  const warn = quotaDetailModel({ ...normal, hostUsed: 48 });
  assert.equal(warn.level, 'warn');
  assert.equal(warn.statusLabel, '接近上限');
  assert.equal(warn.guidance, QUOTA_LEGACY_GUIDANCE_TEXT);
  assert.equal(warn.guidance.includes('直接私聊对方负责人'), true);
  // At 80% the pool is only near the limit, so the "已满" limit line stays hidden.
  assert.equal(warn.limitLine, '');

  const hostLimit = quotaDetailModel({
    ...normal,
    hostUsed: 57,
    limited: true,
    queued: 2,
    queuedReason: 'host-limit',
    queuedNextAt: normal.hostNextAt,
  });
  assert.equal(hostLimit.level, 'host-limit');
  assert.equal(hostLimit.statusLabel, '宿主限流');
  assert.equal(hostLimit.guidance, QUOTA_LEGACY_GUIDANCE_TEXT);
  assert.equal(hostLimit.notDelivered, true);
  assert.equal(
    hostLimit.limitLine,
    '宿主 57/60 当前限流 · 最早 12:30 自动重试 · 紧急事项可改为直接私聊对方负责人，非紧急等待自动重试 · 不是已送达',
  );
  assert.equal(hostLimit.lines.find((line) => line.label === '宿主 prompt 窗口').value.includes('57/60'), true);
  assert.equal(hostLimit.lines.find((line) => line.label === '时间').value.includes('最早 12:30 自动重试'), true);
  assert.equal(hostLimit.lines.find((line) => line.label === '时间').value.includes('窗口重置 13:00'), true);
  assert.equal(hostLimit.lines.find((line) => line.label === '排队').value.includes('唤醒额度已满（限流）'), true);
  assert.equal(hostLimit.lines.find((line) => line.label === '排队').value.includes('不是已送达'), true);

  const earlyOverallLimit = quotaDetailModel({
    ...normal,
    hostUsed: 56,
    overallLevel: 'host-limit',
    limited: false,
    queued: 1,
    queuedReason: 'host-limit',
    queuedNextAt: normal.hostNextAt,
  });
  assert.equal(earlyOverallLimit.level, 'host-limit');
  assert.ok(earlyOverallLimit.limitLine.includes('56/60 当前限流'), earlyOverallLimit.limitLine);
  assert.equal(earlyOverallLimit.limitLine.includes('已满'), false);
  assert.equal(earlyOverallLimit.statusLabel, '宿主限流');

  // 0.4.0: the detail queue row must use the same reason wording as the Hub
  // signal (send-failed / recipient-limit), not the generic "其他" fallback.
  const queuedFailed = quotaDetailModel({ ...normal, queued: 2, queuedReason: 'send-failed', queuedNextAt: normal.hostNextAt });
  assert.equal(queuedFailed.lines.find((line) => line.label === '排队').value.includes('发送失败待重试'), true);
  assert.equal(queuedFailed.lines.find((line) => line.label === '排队').value.includes('不是已送达'), true);
  const queuedRecipient = quotaDetailModel({
    ...normal,
    hostNextAt: null,
    hostResetAt: null,
    limited: false,
    queued: 2,
    queuedReason: 'recipient-limit',
    queuedNextAt: null,
  });
  const recipientRow = queuedRecipient.lines.find((line) => line.label === '排队').value;
  assert.equal(recipientRow.includes('接收方达到上限'), true);
  assert.equal(recipientRow.includes('自动重试'), false);
  assert.equal(recipientRow.includes('不是已送达'), true);
  assert.equal(queuedRecipient.lines.find((line) => line.label === '时间').value, '窗口正常');

  const hostLimitNoQueue = quotaDetailModel({ ...normal, hostUsed: 60, limited: true, queued: 0 });
  assert.equal(hostLimitNoQueue.notDelivered, false);
  assert.equal(hostLimitNoQueue.limitLine.includes('不是已送达'), false);
  assert.equal(
    hostLimitNoQueue.limitLine,
    '唤醒额度已满 · 最早 12:30 自动重试 · 紧急事项可改为直接私聊对方负责人，非紧急等待自动重试',
  );
  assert.equal(quotaLimitDetailText('12:30', false).includes('不是已送达'), false);
  assert.equal(quotaLimitDetailText('12:30', true).endsWith('不是已送达'), true);
});

test('legacy quota aria label includes counts and retry time, and quota copy avoids banned words', () => {
  const view = {
    hostUsed: 57,
    hostLimit: 60,
    agentUsed: 55,
    agentLimit: 100,
    roomUsed: 20,
    roomLimit: 40,
    limited: true,
    queued: 2,
    hostNextAt: new Date(2026, 11, 15, 12, 30, 0).getTime(),
    queuedReason: 'host-limit',
  };
  const aria = quotaAriaLabel(view);
  assert.equal(aria.includes('57/60'), true);
  assert.equal(aria.includes('55/100'), true);
  assert.equal(aria.includes('20/40'), true);
  assert.equal(aria.includes('限流'), true);
  assert.equal(aria.includes('最早 12:30 自动重试'), true);
  assert.equal(aria.includes('ses_'), false);
  assert.equal(/@[a-zA-Z0-9]/.test(aria), false);

  const detail = quotaDetailModel(view);
  const all = [aria, detail.badgeText, detail.statusLabel, detail.guidance, detail.limitLine, ...detail.lines.flatMap((line) => [line.label, line.value])].join('\n');
  for (const banned of ['宿主拒绝', '重试 5 次', '唤醒失败（已重试 5 次）', '房间头部', '可立即唤醒', '可立即发送']) {
    assert.equal(all.includes(banned), false, banned);
  }
});

test('member card shows direct-chat guidance only at warn/full/queued/host-limit', () => {
  const base = {
    session: { title: 'Dev', activity: 'idle', outcome: null, updatedAt: NOW - 60_000 },
  };
  assert.equal(status(base).guidance, '');
  assert.equal(status({ ...base, quotaLevel: 'warn' }).guidance, QUOTA_GUIDANCE_TEXT);
  assert.equal(status({ ...base, quotaLevel: 'full' }).guidance, QUOTA_GUIDANCE_TEXT);
  assert.equal(status({ ...base, quotaLevel: 'host-limit' }).guidance, QUOTA_GUIDANCE_TEXT);
  const queued = status({
    ...base,
    wake: { count: 1, oldestAt: NOW - 60_000, nextAt: 0, failed: false, held: false, waking: false, reason: 'room-budget' },
  });
  assert.equal(queued.guidance, QUOTA_GUIDANCE_TEXT);
  const failed = status({
    ...base,
    wake: { count: 1, oldestAt: NOW - 60_000, nextAt: 0, failed: true, held: false, waking: false, reason: null },
  });
  assert.equal(failed.guidance, '');
  const hostLimit = status({
    ...base,
    quotaLevel: 'host-limit',
    wake: { count: 2, oldestAt: NOW - 60_000, nextAt: new Date(2026, 11, 15, 12, 30, 0).getTime(), failed: false, held: false, waking: false, reason: 'host-limit' },
  });
  assert.equal(hostLimit.guidance, QUOTA_GUIDANCE_TEXT);
  assert.equal(hostLimit.guidance.includes('@'), false);
  assert.equal(hostLimit.guidance.includes('ses_'), false);
});

test('a notice message mentioning a wake count/完成 never becomes the live wake badge or conclusion', () => {
  const noticeText = '唤醒排队 7 条提及未送达：状态：完成';
  const messages = [msg('n1', NOW - 1000, noticeText, 'dev', { notice: true })];
  const line = findLatestStatusLine(messages, member);
  assert.equal(line, null);
  const result = status({ statusLine: line, session: { title: 'Dev / 开发', activity: 'idle', outcome: null, updatedAt: NOW - 5 * 60_000 } });
  assert.equal(result.conclusion.kind, 'none');
  assert.equal(result.wakeCount, 0);
  assert.equal(result.secondLine, '空闲 · 5 分钟前');
  assert.equal(result.wakeBlock, null);
});

// ---------------------------------------------------------------------------
// Loading and unknown states
// ---------------------------------------------------------------------------

test('loading shows 状态加载中… with a hollow dot and never a conclusion', () => {
  const line = { ...parseStatusLine('状态：完成'), messageId: 'm', ts: NOW - 60_000 };
  const result = status({ sessionState: 'loading', session: null, statusLine: line });
  assert.equal(result.statusClass, 'loading');
  assert.equal(result.statusWord, '状态加载中…');
  assert.equal(result.dotTone, 'unknown');
  assert.equal(result.secondLine, '状态加载中…');
  assert.equal(result.highlight, 'none');
  assert.equal(result.conclusion, null);
  assert.equal(result.conclusionTitle, '');
});

test('unknown session shows 状态未知 and explanation, without stale completion status', () => {
  const line = { ...parseStatusLine('状态：完成 | 进展：上次做完了'), messageId: 'm9', ts: NOW - 6 * 60_000 };
  const withLine = status({ sessionState: 'ready', session: null, statusLine: line });
  assert.equal(withLine.statusClass, 'unknown');
  assert.equal(withLine.statusWord, '状态未知');
  assert.equal(withLine.dotTone, 'unknown');
  assert.equal(withLine.secondLine, '状态未知');
  assert.equal(withLine.highlight, 'none');
  assert.equal(withLine.unknownNote, '暂时拿不到该成员的状态（可能未连接或会话已归档）。');
  assert.equal(withLine.conclusionRole, 'latest-line');
  assert.equal(withLine.conclusionTitle, '最近一条状态行');
  assert.equal(withLine.conclusion.kind, 'done');
  assert.equal(withLine.conclusion.sourceLine, `结论来自 ${formatClock(NOW - 6 * 60_000)} 的房间消息`);

  const withoutLine = status({ sessionState: 'ready', session: null, statusLine: null });
  assert.equal(withoutLine.statusClass, 'unknown');
  assert.equal(withoutLine.secondLine, '状态未知');
  assert.equal(withoutLine.conclusion.kind, 'none');
  assert.equal(withoutLine.conclusionTitle, '最近一轮结论');
  assert.equal(withoutLine.highlight, 'none');
});

test('card strings never contain the session id', () => {
  const result = status({
    session: { title: 'Dev / 开发', activity: 'idle', outcome: null, updatedAt: NOW - 60_000 },
  });
  const haystack = [result.cardMeta, result.tooltipTitle, result.ariaLabel, result.secondLine, result.thirdLine ?? ''].join(' ');
  assert.equal(haystack.includes('ses_secret_123'), false);
  assert.equal(result.tooltipTitle.includes('最后活动'), true);
  assert.equal(result.ariaLabel, '查看 Dev / 开发（成员，@dev） 的状态与最近结论，空闲，空闲 · 1 分钟前');
});

// ---------------------------------------------------------------------------
// H2 remote quota helpers / H3 sanitized leader fields / H1 truncation guard
// ---------------------------------------------------------------------------

test('quota queue reason helper maps only the sanitized enum and leaves unknown/legacy blank', () => {
  assert.equal(quotaQueueReasonLabel('host-limit'), '唤醒额度已满（限流）');
  assert.equal(quotaQueueReasonLabel('room-budget'), '本房额度已满');
  assert.equal(quotaQueueReasonLabel('pool-budget'), '全局唤醒池已满');
  assert.equal(quotaQueueReasonLabel('recipient-limit'), '接收方达到上限');
  assert.equal(quotaQueueReasonLabel('send-failed'), '发送失败待重试');
  assert.equal(quotaQueueReasonLabel(null), '');
  assert.equal(quotaQueueReasonLabel(undefined), '');
  assert.equal(quotaQueueReasonLabel('free text secret'), '');
});

test('earliestQuotaRetryAt picks the earliest positive candidate and degrades to null', () => {
  assert.equal(earliestQuotaRetryAt({
    hostPrompt: { nextAt: 5000 },
    room: { queued: { nextAt: 3000 } },
    queued: { nextAt: 4000 },
  }), 3000);
  assert.equal(earliestQuotaRetryAt({
    hostPrompt: { nextAt: null },
    room: { queued: { nextAt: 7000 } },
    queued: { nextAt: 9000 },
  }), 7000);
  assert.equal(earliestQuotaRetryAt({ hostPrompt: { nextAt: null }, room: { queued: { nextAt: null } }, queued: { nextAt: null } }), null);
  assert.equal(earliestQuotaRetryAt({ hostPrompt: { nextAt: 0 }, queued: { nextAt: -5 } }), null);
  assert.equal(earliestQuotaRetryAt(null), null);
  assert.equal(earliestQuotaRetryAt(undefined), null);
});

test('H3 leader status sanitizer keeps safe bounded snippets and rejects paths/ids/secrets', () => {
  assert.equal(sanitizeLeaderStatusText('  已通过\t12 项检查  '), '已通过 12 项检查');
  assert.equal(sanitizeLeaderStatusText(''), '');
  assert.equal(sanitizeLeaderStatusText(null), '');
  assert.equal(sanitizeLeaderStatusText('看 /Users/private/secret'), '');
  assert.equal(sanitizeLeaderStatusText('C:\\Users\\private'), '');
  assert.equal(sanitizeLeaderStatusText('会话 ses_deadbeef'), '');
  assert.equal(sanitizeLeaderStatusText('见 https://example.com/x'), '');
  assert.equal(sanitizeLeaderStatusText('Authorization: Bearer abc123'), '');
  assert.equal(sanitizeLeaderStatusText('token=abc123'), '');
  assert.equal(sanitizeLeaderStatusText('sk-abcdefghijklmnop'), '');
  assert.equal(sanitizeLeaderStatusText('ok '.repeat(100)).length, LEADER_STATUS_TEXT_MAX);
  assert.equal(sanitizeLeaderStatusLabel('完成', 'done'), '完成');
  assert.equal(sanitizeLeaderStatusLabel('', 'done'), '状态');
  assert.equal(sanitizeLeaderStatusLabel('进行中', 'other'), '进行中');
  assert.equal(sanitizeLeaderStatusLabel('ses_deadbeef', 'other'), '其他');
  assert.equal(sanitizeLeaderStatusLabel('x'.repeat(41), 'other'), '其他');
  assert.equal(sanitizeLeaderStatusLabel('/Users/private', 'other'), '其他');
});

test('H1 truncation hint is hidden when zero messages were loaded', () => {
  assert.equal(shouldShowTruncatedHint(0, 0), false);
  assert.equal(shouldShowTruncatedHint(0, 212), false);
  assert.equal(shouldShowTruncatedHint(200, 200), false);
  assert.equal(shouldShowTruncatedHint(200, 212), true);
  assert.equal(shouldShowTruncatedHint(1, 2), true);
});

// ---------------------------------------------------------------------------
// #51 member chip identity: title-first primary text and role badge
// ---------------------------------------------------------------------------

test('#51 memberRole derives lead from owner or leadSessionId case-insensitively and is safe for human/owner-less rooms', () => {
  const members = [
    { sessionId: 'fixture-a', handle: 'Agent-Tbya' },
    { sessionId: 'fixture-b', handle: 'node-js' },
    { sessionId: 'fixture-c', handle: 'chika' },
  ];
  assert.equal(memberRole({ leadSessionId: 'fixture-a', members }, { handle: 'agent-tbya' }), 'lead');
  assert.equal(memberRole({ leadSessionId: 'fixture-a', members }, { handle: 'AGENT-TBYA' }), 'lead');
  assert.equal(memberRole({ leadSessionId: 'fixture-a', members }, { handle: 'chika' }), 'member');
  // Owner handle and leadSessionId can point at two different members: both are leads.
  assert.equal(memberRole({ owner: 'node-js', leadSessionId: 'fixture-a', members }, { handle: 'NODE-JS' }), 'lead');
  assert.equal(memberRole({ owner: 'node-js', leadSessionId: 'fixture-a', members }, { handle: 'agent-tbya' }), 'lead');
  assert.equal(memberRole({ owner: 'node-js', leadSessionId: 'fixture-a', members }, { handle: 'chika' }), 'member');
  assert.equal(memberRole({ owner: 'node-js', leadSessionId: null, members }, { handle: 'node-js' }), 'lead');
  // Human-led rooms (owner user / no leadSessionId), owner-less rooms and unknown lead sessions: all members.
  const nonLeadRooms = [
    { owner: 'user', leadSessionId: null, members },
    { owner: '', leadSessionId: null, members },
    { owner: null, leadSessionId: null, members },
    { owner: undefined, leadSessionId: undefined, members },
    { leadSessionId: '', members },
    { owner: 'user', leadSessionId: 'fixture-missing', members },
  ];
  for (const room of nonLeadRooms) {
    for (const entry of members) assert.equal(memberRole(room, entry), 'member');
  }
  assert.equal(memberRoleLabel('lead'), '负责人');
  assert.equal(memberRoleLabel('member'), '成员');
});

test('#51 role/title fields: titled lead/member, missing role defense and blank/loading/missing fallback', () => {
  const lead = status({ role: 'lead' });
  assert.equal(lead.role, 'lead');
  assert.equal(lead.roleLabel, '负责人');
  assert.equal(lead.title, 'Dev / 开发');
  assert.equal(lead.primaryText, 'Dev / 开发');
  assert.equal(lead.isFallback, false);

  const member = status({ role: 'member' });
  assert.equal(member.role, 'member');
  assert.equal(member.roleLabel, '成员');
  assert.equal(member.primaryText, 'Dev / 开发');
  // Missing role is defended as member without touching the status rules.
  const missingRole = status({ role: undefined });
  assert.equal(missingRole.role, 'member');
  assert.equal(missingRole.roleLabel, '成员');

  // Title is trimmed before it becomes the primary text.
  const padded = status({ session: { title: '  Dev / 开发  ', activity: 'idle', updatedAt: NOW - 5 * 60_000 } });
  assert.equal(padded.primaryText, 'Dev / 开发');
  assert.equal(padded.isFallback, false);

  // Whitespace-only title falls back to the full @handle, never 未命名.
  const blank = status({
    role: 'lead',
    session: { title: '  \t\n ', activity: 'idle', outcome: null, updatedAt: NOW - 2 * 60_000 },
  });
  assert.equal(blank.title, '');
  assert.equal(blank.primaryText, '@dev');
  assert.equal(blank.isFallback, true);
  assert.equal(blank.roleLabel, '负责人');
  assert.equal(JSON.stringify(blank).includes('未命名'), false);

  // No session yet (loading) and missing session both fall back to @handle.
  const loading = status({ session: null, sessionState: 'loading', statusLine: null });
  assert.equal(loading.primaryText, '@dev');
  assert.equal(loading.isFallback, true);
  assert.equal(loading.role, 'member');
  const missing = status({ session: null, sessionState: 'ready', statusLine: null });
  assert.equal(missing.primaryText, '@dev');
  assert.equal(missing.isFallback, true);
});

test('#51 §3.8 exact aria-label, tooltip and detail cardMeta for titled members', () => {
  const lead = status({ role: 'lead' });
  assert.equal(lead.ariaLabel, '查看 Dev / 开发（负责人，@dev） 的状态与最近结论，空闲，空闲 · 5 分钟前');
  assert.equal(lead.tooltipTitle, 'Dev / 开发（@dev · 负责人） — 空闲 · 5 分钟前；最后活动 2026-12-15 11:55；点击查看最近结论');
  assert.equal(lead.cardMeta, '@dev · 负责人 · 最后活动 5 分钟前');

  const member = status();
  assert.equal(member.ariaLabel, '查看 Dev / 开发（成员，@dev） 的状态与最近结论，空闲，空闲 · 5 分钟前');
  assert.equal(member.tooltipTitle, 'Dev / 开发（@dev · 成员） — 空闲 · 5 分钟前；最后活动 2026-12-15 11:55；点击查看最近结论');
  assert.equal(member.cardMeta, '@dev · 成员 · 最后活动 5 分钟前');
});

test('#51 §3.8 untitled / loading / missing fallback strings use the full @handle and role', () => {
  const blank = status({
    role: 'lead',
    session: { title: '   ', activity: 'idle', outcome: null, updatedAt: NOW - 2 * 60_000 },
  });
  assert.equal(blank.ariaLabel, '查看 @dev（负责人） 的状态与最近结论，空闲，空闲 · 2 分钟前');
  assert.equal(blank.tooltipTitle, '@dev（负责人） — 空闲 · 2 分钟前；最后活动 2026-12-15 11:58；点击查看最近结论');
  assert.equal(blank.cardMeta, '负责人 · 最后活动 2 分钟前');

  const missing = status({ role: 'lead', session: null, sessionState: 'ready', statusLine: null });
  assert.equal(missing.ariaLabel, '查看 @dev（负责人） 的状态与最近结论，状态未知，状态未知');
  assert.equal(missing.tooltipTitle, '@dev（负责人） — 状态未知；最后活动 未知；点击查看最近结论');
  assert.equal(missing.cardMeta, '负责人 · 最后活动 未知');

  const loading = status({ session: null, sessionState: 'loading', statusLine: null });
  assert.equal(loading.ariaLabel, '查看 @dev（成员） 的状态与最近结论，状态加载中…，状态加载中…');
  assert.equal(loading.tooltipTitle, '@dev（成员） — 状态加载中…；最后活动 未知；点击查看最近结论');
  assert.equal(loading.cardMeta, '成员 · 最后活动 未知');
});

test('#51 long titles stay complete in primaryText, aria-label, tooltip and cardMeta', () => {
  const longCn = '把成员芯片改成显示会话标题和负责人角色同时保留完整句柄与状态第二行不回归';
  const cn = status({
    role: 'lead',
    session: { title: longCn, activity: 'running', outcome: null, updatedAt: NOW - 10_000 },
  });
  assert.equal(cn.primaryText, longCn);
  assert.equal(cn.isFallback, false);
  assert.equal(cn.ariaLabel, `查看 ${longCn}（负责人，@dev） 的状态与最近结论，运行中，运行中 · 刚刚`);
  assert.equal(cn.tooltipTitle, `${longCn}（@dev · 负责人） — 运行中 · 刚刚；最后活动 2026-12-15 11:59；点击查看最近结论`);
  assert.equal(cn.cardMeta, '@dev · 负责人 · 最后活动 刚刚');

  const longEn = 'Refactor the remote pairing handshake and member presence pipeline for agent rooms';
  const en = status({
    session: { title: longEn, activity: 'waiting', outcome: null, updatedAt: NOW - 5 * 60_000 },
  });
  assert.equal(en.primaryText, longEn);
  assert.equal(en.ariaLabel, `查看 ${longEn}（成员，@dev） 的状态与最近结论，等待中，等待中 · 5 分钟前`);
  assert.equal(en.tooltipTitle, `${longEn}（@dev · 成员） — 等待中 · 5 分钟前；最后活动 2026-12-15 11:55；点击查看最近结论`);
  assert.equal(en.cardMeta, '@dev · 成员 · 最后活动 5 分钟前');
});

test('#51 queued host-limit note keeps the §3.8 order in aria-label and tooltip', () => {
  const queuedAt = new Date(2026, 11, 15, 12, 30, 0).getTime();
  const result = status({
    wake: {
      count: 2,
      oldestAt: NOW - 2 * 60_000,
      nextAt: queuedAt,
      failed: false,
      held: false,
      waking: false,
      reason: 'host-limit',
    },
  });
  assert.equal(
    result.ariaLabel,
    '查看 Dev / 开发（成员，@dev） 的状态与最近结论，空闲，额度已满 · 2 分钟前；最早 12:30 自动重试，不是已送达',
  );
  assert.equal(
    result.tooltipTitle,
    'Dev / 开发（@dev · 成员） — 额度已满 · 2 分钟前（空闲）；最早 12:30 自动重试，不是已送达；最后活动 2026-12-15 11:55；点击查看最近结论',
  );
  assert.equal(result.cardMeta, '@dev · 成员 · 最后活动 5 分钟前');
});

test('#51 HTML-like titles stay literal text and safePanelText masks ses_* tokens', () => {
  const xss = '<img src=x onerror="alert(1)"> & "quoted"';
  const result = status({
    role: 'lead',
    session: { title: xss, activity: 'idle', outcome: null, updatedAt: NOW - 60_000 },
  });
  assert.equal(result.title, xss);
  assert.equal(result.primaryText, xss);
  assert.equal(result.cardMeta, '@dev · 负责人 · 最后活动 1 分钟前');
  assert.equal(result.ariaLabel, `查看 ${xss}（负责人，@dev） 的状态与最近结论，空闲，空闲 · 1 分钟前`);
  assert.equal(result.tooltipTitle, `${xss}（@dev · 负责人） — 空闲 · 1 分钟前；最后活动 2026-12-15 11:59；点击查看最近结论`);

  assert.equal(safePanelText('会话 ses_deadbeef 复盘'), '会话 [SESSION_ID] 复盘');
  assert.equal(safePanelText('ses_alpha'), '[SESSION_ID]');
  assert.equal(safePanelText('前缀-ses_abc123 后缀'), '前缀-[SESSION_ID] 后缀');
  assert.equal(safePanelText('摘要ses_abc'), '摘要[SESSION_ID]');
  assert.equal(safePanelText('notses_abc'), 'notses_abc');
  assert.equal(safePanelText('no ids here'), 'no ids here');

  const masked = status({
    session: { title: safePanelText('修复 ses_secret123 失败'), activity: 'idle', outcome: null, updatedAt: NOW - 60_000 },
  });
  assert.equal(masked.primaryText, '修复 [SESSION_ID] 失败');
  assert.equal(JSON.stringify(masked).includes('ses_secret123'), false);
});

test('#51 existing 0.4.0 status fields stay unchanged for member and lead roles', () => {
  const legacyKeys = [
    'handle', 'sessionId', 'sessionState', 'hasSession', 'statusClass', 'statusWord', 'statusActive', 'dotTone',
    'title', 'updatedAt', 'lastActivityRelative', 'lastActivityAbsolute', 'wakeState', 'wakeCount', 'wakeOldestAt',
    'wakeBlock', 'guidance', 'secondLine', 'secondTone', 'highlight', 'conclusion', 'conclusionRole',
    'conclusionTitle', 'conclusionUnfinished', 'unknownNote',
  ];
  const pick = (value) => Object.fromEntries(legacyKeys.map((key) => [key, value[key]]));
  const scenarios = [
    {},
    { session: { title: 'Dev / 开发', activity: 'running', outcome: null, updatedAt: NOW - 10_000 } },
    { session: { title: '', activity: 'idle', outcome: null, updatedAt: NOW - 2 * 60_000 } },
    { session: null, sessionState: 'loading', statusLine: null },
    { session: null, sessionState: 'ready', statusLine: { ...parseStatusLine('状态：完成 | 进展：A'), messageId: 'm', ts: NOW - 3 * 60_000 } },
    { wake: { count: 2, oldestAt: NOW - 2 * 60_000, nextAt: NOW + 30 * 60_000, failed: false, held: false, waking: false, reason: 'host-limit' } },
    { wake: { count: 1, oldestAt: NOW - 60_000, nextAt: 0, failed: true, held: false, waking: false, reason: null } },
    { quotaLevel: 'host-limit' },
  ];
  for (const overrides of scenarios) {
    const asMember = status({ ...overrides, role: 'member' });
    const asLead = status({ ...overrides, role: 'lead' });
    const omitted = status({ ...overrides, role: undefined });
    assert.deepEqual(pick(asLead), pick(asMember));
    assert.deepEqual(pick(omitted), pick(asMember));
  }
  const idle = status();
  assert.equal(idle.statusClass, 'idle');
  assert.equal(idle.statusWord, '空闲');
  assert.equal(idle.dotTone, 'info');
  assert.equal(idle.secondLine, '空闲 · 5 分钟前');
  assert.equal(idle.secondTone, 'neutral');
  assert.equal(idle.highlight, 'none');
  assert.equal(idle.conclusion.kind, 'none');
  assert.equal(idle.guidance, '');
  assert.equal(idle.unknownNote, '');
});

// ---------------------------------------------------------------------------
// #63 Room list: three-state badge, chips, grouping/sort and mention window
// ---------------------------------------------------------------------------

import {
  countTicketsAssignedToUser,
  deriveMentionWindow,
  deriveRoomTone,
  formatRoomListTime,
  groupAndSortRooms,
  mentionFromStateOnly,
  roomListAriaLabel,
  roomListChips,
  roomListPreview,
  roomRowNavIndex,
  roomSortKey,
} from '../panel/status.ts';

const mentionNone = () => ({ hasUnread: false, count: 0, earliestAt: null });
const mentionCount = (count, earliestAt) => ({ hasUnread: true, count, earliestAt });

function signal(overrides = {}) {
  return {
    id: 'r',
    name: 'agent-rooms',
    pendingApprovals: 0,
    assignedToYou: 0,
    ticketCount: 0,
    ticketTotal: 0,
    mention: mentionNone(),
    plainUnread: 0,
    lastActivityAt: 1000,
    lastMessageAt: 1000,
    ...overrides,
  };
}

test('#63 §1.3 A–K truth table: A no-ticket room is 进行中 (never 已完成)', () => {
  const s = signal({ ticketCount: 0, ticketTotal: 0 });
  assert.equal(deriveRoomTone(s), 'active');
  assert.equal(roomListChips(s).badge.text, '进行中');
  assert.equal(roomListChips(s).badge.tone, 'active');
});

test('#63 §1.3 B: pending approval raises 待我处理 with warning Q1 badge', () => {
  const s = signal({ pendingApprovals: 1, ticketCount: 0, ticketTotal: 0 });
  assert.equal(deriveRoomTone(s), 'needs-you');
  const chips = roomListChips(s);
  assert.equal(chips.badge.text, '待我处理');
  assert.equal(chips.badge.tone, 'warning');
  assert.deepEqual(chips.details.map((c) => c.text), ['待批 1']);
});

test('#63 §1.3 C: an active ticket assigned to you raises 待我处理', () => {
  assert.equal(deriveRoomTone(signal({ assignedToYou: 1, ticketCount: 2, ticketTotal: 3 })), 'needs-you');
});

test('#63 §1.3 D: unread @mention raises 待我处理 with an @我 chip', () => {
  const s = signal({ mention: mentionCount(2, 900) });
  assert.equal(deriveRoomTone(s), 'needs-you');
  const chips = roomListChips(s);
  assert.equal(chips.details.some((c) => c.kind === 'mention' && c.text === '@我 2'), true);
  assert.equal(chips.plainUnreadDot, false); // @我 suppresses plain-unread dot
});

test('#63 §1.3 E: done requires ticketTotal>=1, ticketCount=0, no pending, no mention, no plain unread', () => {
  const done = signal({ ticketTotal: 2, ticketCount: 0 });
  assert.equal(deriveRoomTone(done), 'done');
  assert.equal(roomListChips(done).badge.text, '✓ 已完成');
  assert.equal(roomListChips(done).badge.tone, 'neutral');
  // Guard variants: each single signal breaks 已完成.
  assert.equal(deriveRoomTone(signal({ ticketTotal: 0, ticketCount: 0 })), 'active');
  assert.equal(deriveRoomTone(signal({ ticketTotal: 2, ticketCount: 1 })), 'active');
  assert.equal(deriveRoomTone(signal({ ticketTotal: 2, ticketCount: 0, pendingApprovals: 1 })), 'needs-you');
  assert.equal(deriveRoomTone(signal({ ticketTotal: 2, ticketCount: 0, mention: mentionCount(1, 1) })), 'needs-you');
  assert.equal(deriveRoomTone(signal({ ticketTotal: 2, ticketCount: 0, plainUnread: 1 })), 'active');
});

test('#63 §1.3 F revival: a finished room with new plain unread revives to 进行中', () => {
  const revived = signal({ ticketTotal: 2, ticketCount: 0, plainUnread: 1 });
  assert.equal(deriveRoomTone(revived), 'active');
  assert.equal(roomListChips(revived).plainUnreadDot, true);
});

test('#63 §1.3 G revival: a finished room with a new active ticket revives to 待我处理', () => {
  const revived = signal({ ticketTotal: 3, ticketCount: 1, assignedToYou: 1 });
  assert.equal(deriveRoomTone(revived), 'needs-you');
  // An active ticket not assigned to me stays 进行中, never 已完成.
  assert.equal(deriveRoomTone(signal({ ticketTotal: 3, ticketCount: 1 })), 'active');
});

test('#63 §1.3 H click semantics: clearing only the seen cursor moves a mention-only 待我处理 to 进行中/已完成', () => {
  const before = signal({ mention: mentionCount(1, 900), ticketTotal: 2, ticketCount: 0 });
  assert.equal(deriveRoomTone(before), 'needs-you');
  // markSeen clears only the unread cursor: mention unread becomes zero.
  const after = signal({ ticketTotal: 2, ticketCount: 0 });
  assert.equal(deriveRoomTone(after), 'done');
  // Without any tickets the same cleared room is 进行中.
  assert.equal(deriveRoomTone(signal({})), 'active');
});

test('#63 §1.3 I click semantics: ticket/approval-derived 待我处理 does not disappear on open', () => {
  const approvalRoom = signal({ pendingApprovals: 1, ticketTotal: 2, ticketCount: 0, lastActivityAt: 100 });
  const assignedRoom = signal({ assignedToYou: 1, ticketCount: 2, ticketTotal: 3, lastActivityAt: 200 });
  // Opening a room clears only the unread cursor, not approvals/assignments.
  assert.equal(deriveRoomTone(approvalRoom), 'needs-you');
  assert.equal(deriveRoomTone(assignedRoom), 'needs-you');
  assert.equal(deriveRoomTone(signal({ ...approvalRoom, mention: mentionNone() })), 'needs-you');
});

test('#63 §1.3 J revival: a finished room with a new pending approval revives to 待我处理', () => {
  assert.equal(deriveRoomTone(signal({ ticketTotal: 2, ticketCount: 0, pendingApprovals: 2 })), 'needs-you');
});

test('#63 §1.3 K: a plain-unread revived room returns to 已完成 once read', () => {
  const revived = signal({ ticketTotal: 2, ticketCount: 0, plainUnread: 3 });
  assert.equal(deriveRoomTone(revived), 'active');
  const read = signal({ ticketTotal: 2, ticketCount: 0, plainUnread: 0 });
  assert.equal(deriveRoomTone(read), 'done');
  // A finished group can never contain unread/mention/pending/active tickets.
  const doneRoom = signal({ ticketTotal: 2, ticketCount: 0 });
  assert.equal(deriveRoomTone(doneRoom), 'done');
  assert.equal(doneRoom.pendingApprovals, 0);
  assert.equal(doneRoom.assignedToYou, 0);
  assert.equal(doneRoom.mention.hasUnread, false);
  assert.equal(doneRoom.plainUnread, 0);
});

test('#63 detail chips: at most 2, fixed order [badge][待批 N][@我 N], zeros do not reserve a slot', () => {
  const both = signal({ pendingApprovals: 2, mention: mentionCount(3, 900) });
  const chips = roomListChips(both);
  assert.equal(chips.details.length, 2);
  assert.deepEqual(chips.details.map((c) => c.kind), ['approvals', 'mention']);
  assert.deepEqual(chips.details.map((c) => c.text), ['待批 2', '@我 3']);
  // Zero pending: mention takes the first (and only) detail slot.
  const onlyMention = roomListChips(signal({ mention: mentionCount(1, 1) }));
  assert.equal(onlyMention.details.length, 1);
  assert.equal(onlyMention.details[0].kind, 'mention');
  // No-count @我: same primary chip, adaptive width, reads 未读提及 without a digit.
  const noCount = roomListChips(signal({ mention: { hasUnread: true, count: null, earliestAt: null } }));
  assert.equal(noCount.details[0].text, '@我');
  assert.equal(noCount.details[0].ariaText, '未读提及');
  assert.equal(/[0-9]/.test(noCount.details[0].ariaText), false);
});

test('#63 product decision B: truncated=false counts unread exactly and picks the earliest', () => {
  const window = deriveMentionWindow({
    truncated: false,
    messages: [{ ts: 100 }, { ts: 200 }, { ts: 300 }],
    seenAt: 150,
    lastMentionAt: 300,
  });
  assert.deepEqual(window, { hasUnread: true, count: 2, earliestAt: 200 });
  const allRead = deriveMentionWindow({
    truncated: false,
    messages: [{ ts: 100 }, { ts: 200 }],
    seenAt: 200,
    lastMentionAt: 200,
  });
  assert.deepEqual(allRead, { hasUnread: false, count: 0, earliestAt: null });
});

test('#63 product decision B: truncated=true with seenAt>=T0 still counts exactly', () => {
  const window = deriveMentionWindow({
    truncated: true,
    messages: [{ ts: 100 }, { ts: 200 }, { ts: 300 }],
    seenAt: 100,
    lastMentionAt: 300,
  });
  assert.deepEqual(window, { hasUnread: true, count: 2, earliestAt: 200 });
});

test('#63 product decision B: truncated=true with seenAt<T0 degrades to no-count @我 + unknown sort time', () => {
  const window = deriveMentionWindow({
    truncated: true,
    messages: [{ ts: 500 }, { ts: 600 }],
    seenAt: 100,
    lastMentionAt: 600,
  });
  assert.equal(window.hasUnread, true);
  assert.equal(window.count, null); // never a guessed number / 200+
  assert.equal(window.earliestAt, null); // never lastMentionAt or window min faked
  const chips = roomListChips(signal({ mention: window }));
  assert.equal(chips.details[0].text, '@我');
  assert.equal(chips.details[0].ariaText, '未读提及');
  // Unknown-time unread lands in the frontmost 待我处理 segment.
  assert.deepEqual(roomSortKey(signal({ mention: window })), { segment: 0, primary: 0, secondary: -1000 });
  assert.throws(() => deriveMentionWindow({
    truncated: false,
    messages: [{ ts: 300 }, { ts: 100 }],
    seenAt: 0,
    lastMentionAt: 300,
  }), /not sorted/);
});

test('#63 truncated empty mention window is unknown when the seen cursor predates its unavailable boundary', () => {
  const window = deriveMentionWindow({
    truncated: true,
    messages: [],
    seenAt: 100,
    lastMentionAt: 600,
  });
  assert.deepEqual(window, { hasUnread: true, count: null, earliestAt: null });
});

test('#63 mention request failure: only the /state boolean drives a no-count @我, never a number', () => {
  const stateOnly = mentionFromStateOnly(600, 100);
  assert.equal(stateOnly.hasUnread, true);
  assert.equal(stateOnly.count, null);
  assert.equal(stateOnly.earliestAt, null);
  const read = mentionFromStateOnly(100, 200);
  assert.equal(read.hasUnread, false);
  assert.equal(roomListChips(signal({ mention: stateOnly })).details[0].text, '@我');
});

test('#63 item 1: only assignee.handle===\'you\' in open/doing/blocked counts; never @dev / done / cancelled / null', () => {
  const tickets = [
    { status: 'open', assignee: { handle: 'you' } },
    { status: 'doing', assignee: { handle: 'you' } },
    { status: 'blocked', assignee: { handle: 'you' } },
    { status: 'open', assignee: { handle: '@dev' } }, // agent-assigned: must NOT count
    { status: 'done', assignee: { handle: 'you' } },
    { status: 'cancelled', assignee: { handle: 'you' } },
    { status: 'open', assignee: null },
  ];
  assert.equal(countTicketsAssignedToUser(tickets), 3);
  // Explicit proof this does not rely on assigneeIsUser(): a summary has no
  // sessionId, so that helper's `!assignee.sessionId` would count @dev here.
  assert.equal(countTicketsAssignedToUser([{ status: 'open', assignee: { handle: '@dev' } }]), 0);
  assert.equal(countTicketsAssignedToUser([{ status: 'open', assignee: { handle: 'you' } }]), 1);
});

test('#63 grouping/sort: three segments in 待我处理, others by last activity descending', () => {
  const groups = groupAndSortRooms([
    signal({ id: 'approval', pendingApprovals: 1, lastActivityAt: 500 }),
    signal({ id: 'known', mention: mentionCount(1, 300), lastActivityAt: 100 }),
    signal({ id: 'unknown', mention: { hasUnread: true, count: null, earliestAt: null }, lastActivityAt: 50 }),
    signal({ id: 'assigned', assignedToYou: 1, lastActivityAt: 900 }),
  ]);
  // Segment 0 (unknown) first, then segment 1 (known), then segment 2 (approval/assigned,
  // ordered by last activity descending: assigned 900 before approval 500).
  assert.deepEqual(groups.needsYou.map((e) => e.signal.id), ['unknown', 'known', 'assigned', 'approval']);
  const activeGroups = groupAndSortRooms([
    signal({ id: 'a', lastActivityAt: 100 }),
    signal({ id: 'b', lastActivityAt: 300 }),
    signal({ id: 'c', ticketTotal: 2, ticketCount: 0 }),
  ]);
  assert.deepEqual(activeGroups.active.map((e) => e.signal.id), ['b', 'a']);
  assert.deepEqual(activeGroups.done.map((e) => e.signal.id), ['c']);
  // Activity can be ticket/approval updates even when the last message is older;
  // main.ts folds those /state timestamps into lastActivityAt before grouping.
  const ticketUpdated = signal({ id: 'ticket-updated', lastActivityAt: 700 });
  assert.deepEqual(groupAndSortRooms([signal({ id: 'message-newer', lastActivityAt: 600 }), ticketUpdated]).active.map((e) => e.signal.id), ['ticket-updated', 'message-newer']);
});

test('#63 row aria label: name, tone, chips, last message time; no-count @我 reads 未读提及 without a number', () => {
  const s = signal({ pendingApprovals: 2, mention: mentionCount(1, 900) });
  assert.equal(
    roomListAriaLabel(s, '12:48'),
    '#agent-rooms，待我处理，待批 2，未读提及 1，最后消息 12:48',
  );
  const noCount = signal({ mention: { hasUnread: true, count: null, earliestAt: null } });
  const label = roomListAriaLabel(noCount, '12:48');
  assert.equal(label, '#agent-rooms，待我处理，未读提及，最后消息 12:48');
  assert.equal(/@我|200\+|\?/.test(label), false);
});

// B1: row-1 time formatting (today / yesterday / older / none) and the row-3
// preview derived purely from /state room.lastMessage.
test('#63 B1 row time: today HH:MM, yesterday 昨天 HH:MM, older MM-DD, no message —', () => {
  const now = new Date(2026, 5, 15, 14, 30, 0).getTime(); // 2026-06-15 14:30 local
  const todayNoon = new Date(2026, 5, 15, 9, 5, 0).getTime();
  const yesterday = new Date(2026, 5, 14, 23, 59, 0).getTime();
  const older = new Date(2026, 4, 3, 8, 0, 0).getTime();
  assert.equal(formatRoomListTime(todayNoon, now), '09:05');
  assert.equal(formatRoomListTime(yesterday, now), '昨天 23:59');
  assert.equal(formatRoomListTime(older, now), '05-03');
  // No message / invalid timestamps always render an em dash, never a fake time.
  assert.equal(formatRoomListTime(null, now), '—');
  assert.equal(formatRoomListTime(0, now), '—');
  assert.equal(formatRoomListTime(undefined, now), '—');
  assert.equal(formatRoomListTime(Number.NaN, now), '—');
});

test('#63 B1 row preview: 作者handle: 文本, truncated, whitespace collapsed, no message fallback', () => {
  assert.equal(roomListPreview(null), '还没有消息');
  assert.equal(roomListPreview({ author: { handle: 'dev' }, text: 'hello' }), 'dev: hello');
  // Newlines and runs of whitespace collapse to a single line.
  assert.equal(roomListPreview({ author: { handle: 'qa' }, text: 'a\n\n  b\tc' }), 'qa: a b c');
  const long = roomListPreview({ author: { handle: 'dev' }, text: 'x'.repeat(200) });
  assert.ok(long.startsWith('dev: '));
  assert.ok(long.length <= 72 + 1, `preview length ${long.length}`);
  assert.ok(long.endsWith('…'));
  // Explicit budget is honoured for the whole line.
  assert.ok(roomListPreview({ author: { handle: 'dev' }, text: 'y'.repeat(50) }, 16).length <= 16);
});

test('#63 M6 room-row navigation: arrows move within bounds, Home/End jump, other keys return -1', () => {
  assert.equal(roomRowNavIndex('ArrowDown', 0, 3), 1);
  assert.equal(roomRowNavIndex('ArrowDown', 2, 3), 2); // clamp at the end
  assert.equal(roomRowNavIndex('ArrowUp', 2, 3), 1);
  assert.equal(roomRowNavIndex('ArrowUp', 0, 3), 0); // clamp at the start
  assert.equal(roomRowNavIndex('Home', 2, 3), 0);
  assert.equal(roomRowNavIndex('End', 0, 3), 2);
  // Enter/Space are native <button> activation, never a row move.
  assert.equal(roomRowNavIndex('Enter', 1, 3), -1);
  assert.equal(roomRowNavIndex(' ', 1, 3), -1);
  assert.equal(roomRowNavIndex('Tab', 1, 3), -1);
  assert.equal(roomRowNavIndex('ArrowDown', 0, 0), -1); // no rows
  assert.equal(roomRowNavIndex('ArrowDown', 5, 3), -1); // stale index
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);