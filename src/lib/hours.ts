// Business hours for SLA targets. A schedule is a time zone plus, per weekday
// (0 = Sunday … 6 = Saturday), an open and close time in minutes after local
// midnight. SLA minutes only count while the schedule is open.

export interface Schedule {
  tz: string;
  /** weekday → [open, close) in minutes; missing day = closed. */
  days: Partial<Record<0 | 1 | 2 | 3 | 4 | 5 | 6, [number, number]>>;
  /** Closed dates in the schedule's time zone, YYYY-MM-DD. */
  holidays?: string[];
}

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz.length <= 64;
  } catch {
    return false;
  }
}

export function parseSchedule(json: string | null | undefined): Schedule | null {
  if (!json) return null;
  try {
    const s = JSON.parse(json) as Schedule;
    if (!s || typeof s.tz !== 'string' || !validTimeZone(s.tz) || typeof s.days !== 'object') return null;
    const open = Object.values(s.days).filter((d) => Array.isArray(d) && d[1] > d[0]);
    return open.length ? s : null;
  } catch {
    return null;
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
/** Local weekday and minute-of-day of an instant in a time zone. */
export function localParts(ms: number, tz: string): { weekday: number; minute: number } {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    fmtCache.set(tz, f);
  }
  const parts = f.formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '0';
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { weekday, minute: Number(get('hour')) * 60 + Number(get('minute')) };
}

const MIN = 60_000;

const dateFmt = new Map<string, Intl.DateTimeFormat>();
/** YYYY-MM-DD of an instant in a time zone. */
export function localDate(ms: number, tz: string): string {
  let f = dateFmt.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    dateFmt.set(tz, f);
  }
  return f.format(new Date(ms));
}

const wallFmt = new Map<string, Intl.DateTimeFormat>();
/** The wall-clock reading of an instant in a time zone, as if that reading were UTC. */
function wallClockAsUtc(ms: number, tz: string): number {
  let f = wallFmt.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
    wallFmt.set(tz, f);
  }
  const parts = f.formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
}

/**
 * The instant at which clocks in `tz` read `hour`:00, `days` calendar days
 * after the local date of `from`. Around a DST change the result can be an
 * hour off the wall time, which is fine for "tomorrow morning".
 */
export function localMorning(from: number, days: number, hour: number, tz: string): number {
  const wall = new Date(wallClockAsUtc(from, tz));
  const target = Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() + days, hour);
  // Two passes: the zone's offset at the first guess may differ from the one at the answer.
  let guess = target;
  for (let i = 0; i < 2; i++) guess -= wallClockAsUtc(guess, tz) - target;
  return guess;
}

/**
 * Adds `minutes` of open time to `start`. Walks window by window, so cost is
 * proportional to the number of days spanned, not minutes. DST transitions
 * can shift a result by up to an hour, which is acceptable for SLA targets.
 */
export function addBusinessMinutes(start: number, minutes: number, s: Schedule): number {
  let t = start - (start % MIN); // whole minutes
  let left = minutes;
  const holidays = new Set(s.holidays ?? []);
  // Any 7 consecutive days contain exactly one week of open time, so skip
  // whole weeks first; the window walk below then covers less than a week.
  const perWeek = Object.values(s.days).reduce((n, d) => n + (d && d[1] > d[0] ? d[1] - d[0] : 0), 0);
  // Week skipping assumes every week is identical, so not with holidays.
  if (perWeek > 0 && left > perWeek && !holidays.size) {
    const weeks = Math.floor((left - 1) / perWeek);
    t += weeks * 7 * 1440 * MIN;
    left -= weeks * perWeek;
  }
  // ~2 steps per calendar day; without week skipping (holidays) long targets need more.
  const maxSteps = 4000 + Math.ceil(minutes / 60) * 2;
  for (let guard = 0; guard < maxSteps && left > 0; guard++) {
    const { weekday, minute } = localParts(t, s.tz);
    const win = holidays.size && holidays.has(localDate(t, s.tz)) ? undefined : s.days[weekday as 0];
    if (win && minute >= win[0] && minute < win[1]) {
      const take = Math.min(left, win[1] - minute);
      t += take * MIN;
      left -= take;
    } else if (win && minute < win[0]) {
      t += (win[0] - minute) * MIN; // later today
    } else {
      t += (1440 - minute) * MIN; // to local midnight
    }
  }
  return t;
}

/** Whether the schedule is open at an instant (holidays closed). */
export function isOpenAt(t: number, s: Schedule): boolean {
  if (s.holidays?.length && s.holidays.includes(localDate(t, s.tz))) return false;
  const { weekday, minute } = localParts(t, s.tz);
  const win = s.days[weekday as 0];
  return !!win && minute >= win[0] && minute < win[1];
}

/** "Monday 09:00" for the next time the schedule opens (within two weeks), or null. */
export function nextOpening(t: number, s: Schedule): string | null {
  let at = t - (t % MIN);
  const holidays = new Set(s.holidays ?? []);
  for (let i = 0; i < 60; i++) {
    const { weekday, minute } = localParts(at, s.tz);
    const win = holidays.has(localDate(at, s.tz)) ? undefined : s.days[weekday as 0];
    if (win && minute >= win[0] && minute < win[1]) return `${WEEKDAYS[weekday]} ${minutesToHhmm(minute)}`;
    if (win && minute < win[0]) return `${WEEKDAYS[weekday]} ${minutesToHhmm(win[0])}`;
    at += (1440 - minute) * MIN;
  }
  return null;
}

/** Form values ("09:00") → minutes; null for empty/invalid. */
export function hhmmToMinutes(v: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h <= 24 && mi < 60 && h * 60 + mi <= 1440 ? h * 60 + mi : null;
}

export function minutesToHhmm(n: number | undefined): string {
  if (n === undefined) return '';
  return `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
}
