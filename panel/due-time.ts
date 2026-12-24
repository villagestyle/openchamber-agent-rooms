export const MIN_DUE_AT = Date.UTC(2000, 0, 1, 0, 0, 0, 0);
export const MAX_DUE_AT = Date.UTC(2100, 0, 1, 0, 0, 0, 0);
export const DUE_DAY_MS = 86_400_000;

export type DueErrorKind = 'invalid' | 'missing' | 'ambiguous';
export type LocalDueResult =
  | { ok: true; dueAt: number }
  | { ok: false; kind: DueErrorKind };

export const DUE_ERROR_TEXT: Record<DueErrorKind, string> = {
  invalid: '截止时间无效，请选择 2000–2100 年之间的日期与小时。',
  missing: '该本地时间在夏令时切换时不存在，请选择其他小时。',
  ambiguous: '该本地时间在夏令时切换时重复，请选择其他小时。',
};

function sameLocalHour(value: Date, year: number, month: number, day: number, hour: number): boolean {
  return value.getFullYear() === year
    && value.getMonth() === month - 1
    && value.getDate() === day
    && value.getHours() === hour
    && value.getMinutes() === 0
    && value.getSeconds() === 0
    && value.getMilliseconds() === 0;
}

function sameLocalHourBucket(value: Date, year: number, month: number, day: number, hour: number): boolean {
  return value.getFullYear() === year
    && value.getMonth() === month - 1
    && value.getDate() === day
    && value.getHours() === hour;
}

/**
 * Construct a local whole-hour deadline without accepting Date's DST rollover.
 * The nearby probes deliberately use several intervals because not every IANA
 * zone changes by one hour (Lord Howe, for example, changes by 30 minutes).
 */
export function buildLocalDue(year: number, month: number, day: number, hour: number): LocalDueResult {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day) || !Number.isInteger(hour)
    || year < 2000 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23) {
    return { ok: false, kind: 'invalid' };
  }

  // Reject impossible calendar dates (2026-02-31) before probing DST.
  const calendar = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    return { ok: false, kind: 'invalid' };
  }

  const candidate = new Date(year, month - 1, day, hour, 0, 0, 0);
  if (!sameLocalHour(candidate, year, month, day, hour)) return { ok: false, kind: 'missing' };
  const time = candidate.getTime();
  if (!Number.isSafeInteger(time) || time < MIN_DUE_AT || time > MAX_DUE_AT) {
    return { ok: false, kind: 'invalid' };
  }

  const baseOffset = candidate.getTimezoneOffset();
  const probes = [60_000, 1_800_000, 3_600_000, 7_200_000];
  for (const delta of probes) {
    for (const sign of [-1, 1]) {
      const probe = new Date(time + sign * delta);
      // A whole-hour deadline is ambiguous when the local hour bucket contains
      // more than one UTC offset (for example Lord Howe's 30-minute fall-back
      // splits 01:00-01:59 between +11:00 and +10:30).
      if (
        probe.getTime() !== time
        && sameLocalHourBucket(probe, year, month, day, hour)
        && probe.getTimezoneOffset() !== baseOffset
      ) {
        return { ok: false, kind: 'ambiguous' };
      }
    }
  }
  return { ok: true, dueAt: time };
}

export function dueErrorText(kind: DueErrorKind): string {
  return DUE_ERROR_TEXT[kind];
}

export type DueState = 'none' | 'scheduled' | 'soon' | 'overdue' | 'terminal';

export function deriveDueState(
  dueAt: number | null | undefined,
  status: string,
  now = Date.now(),
): DueState {
  if (dueAt == null) return 'none';
  if (status === 'done' || status === 'cancelled') return 'terminal';
  if (now > dueAt) return 'overdue';
  if (dueAt - now <= DUE_DAY_MS) return 'soon';
  return 'scheduled';
}

function two(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatDueAt(ts: number, withDate = true): string {
  const date = new Date(ts);
  const datePart = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  const timePart = `${two(date.getHours())}:${two(date.getMinutes())}`;
  return withDate ? `${datePart} ${timePart}` : `${two(date.getMonth() + 1)}-${two(date.getDate())} ${timePart}`;
}

export function dueNonZeroHint(ts: number): string {
  return `当前截止时间为 ${formatDueAt(ts)}；修改日期或小时后按整点保存。`;
}

export function matchesDueFilter(
  dueAt: number | null | undefined,
  status: string,
  filter: 'any' | 'overdue' | 'soon' | 'none',
  now = Date.now(),
): boolean {
  if (filter === 'any') return true;
  if (filter === 'none') return dueAt == null;
  if (dueAt == null || status === 'done' || status === 'cancelled') return false;
  if (filter === 'overdue') return now > dueAt;
  return now <= dueAt && dueAt - now <= DUE_DAY_MS;
}

export function dueInputValue(ts: number | null | undefined): { date: string; hour: string } {
  if (ts == null) return { date: '', hour: '18' };
  const date = new Date(ts);
  return {
    date: `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`,
    hour: String(date.getHours()),
  };
}
