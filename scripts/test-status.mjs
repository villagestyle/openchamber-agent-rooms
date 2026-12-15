import assert from 'node:assert/strict';

import {
  aggregateWakeEntries,
  findLatestStatusLine,
  formatAbsolute,
  formatClock,
  formatRelativeTime,
  normalizeActivity,
  parseStatusLine,
  queueReasonLabel,
  resolveMemberStatus,
  wakeBannerText,
  wakeRetryLabel,
} from '../panel/status.ts';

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
  assert.equal(result.cardMeta, 'Dev / 开发 · 最后活动 5 分钟前');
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
  assert.equal(queued.wakeBlock.detail, '房间额度已满 · 预计 12:30 自动重试');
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
  assert.equal(queueReasonLabel('room-budget'), '房间额度已满');
  assert.equal(queueReasonLabel('agent-budget'), '全局唤醒池已满');
  assert.equal(queueReasonLabel('human-budget'), '全局唤醒池已满');
  assert.equal(queueReasonLabel('force-budget'), '全局唤醒池已满');
  assert.equal(queueReasonLabel('recipient-limit'), '其他');
  assert.equal(queueReasonLabel(null), '其他');
  assert.equal(queueReasonLabel('something-new'), '其他');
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
  assert.equal(plainQueued, '1 条提及在唤醒队列，12:30 重试。');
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
  assert.equal(result.ariaLabel, '查看 @dev 的状态与最近结论，空闲，空闲 · 1 分钟前');
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
