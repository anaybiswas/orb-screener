/**
 * IST time helpers. The machine clock may be in any timezone, so every
 * market-time decision is derived from explicit Asia/Kolkata formatting.
 */

const PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export interface IstNow {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** "YYYY-MM-DD" */
  date: string;
  /** Minutes since IST midnight. */
  minutes: number;
  /** 0 = Sunday */
  weekday: number;
  /** "HH:mm:ss" */
  clock: string;
}

export function istNow(at: Date = new Date()): IstNow {
  const parts: Record<string, string> = {};
  for (const p of PARTS.formatToParts(at)) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  // en-CA renders midnight as 24:xx in some ICU versions.
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    date,
    minutes: hour * 60 + minute,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    clock: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`,
  };
}

/** "09:15" -> 555 */
export function parseHHMM(value: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) throw new Error(`invalid time "${value}", expected HH:mm`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new Error(`invalid time "${value}"`);
  return h * 60 + min;
}

/**
 * Minutes since IST midnight back to "HH:mm", clamped to a single day.
 * Used for display only (e.g. the range end time).
 */
export function minutesToHHMM(minutes: number): string {
  const m = Math.max(0, Math.min(24 * 60 - 1, Math.round(minutes)));
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/**
 * Feed timestamps look like "2026-12-02 16:00:27" and are already IST.
 * Returns minutes since IST midnight, or null when unparseable.
 */
export function timestampMinutes(ts: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(ts.trim());
  if (!m) return null;
  return Number(m[4]) * 60 + Number(m[5]);
}

/** Whole-day difference between two IST date strings. */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  const ta = Date.UTC(ay ?? 0, (am ?? 1) - 1, ad ?? 1);
  const tb = Date.UTC(by ?? 0, (bm ?? 1) - 1, bd ?? 1);
  return Math.round((tb - ta) / 86_400_000);
}

/**
 * Last <weekday> of a month, as an IST date string. Used for the computed
 * "nearest monthly expiry" hint. This is a heuristic - the real expiry must
 * always be confirmed with the broker.
 */
export function lastWeekdayOfMonth(year: number, month: number, weekday: number): string {
  const last = new Date(Date.UTC(year, month, 0)); // day 0 of next month
  const shift = (last.getUTCDay() - weekday + 7) % 7;
  const day = last.getUTCDate() - shift;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Next monthly expiry on or after `date` (IST date string). */
export function nextMonthlyExpiry(date: string, weekday = 4): string {
  const [y, m] = date.split("-").map(Number);
  const thisMonth = lastWeekdayOfMonth(y ?? 0, m ?? 1, weekday);
  if (thisMonth >= date) return thisMonth;
  const nextMonth = (m ?? 1) + 1;
  return nextMonth === 13
    ? lastWeekdayOfMonth((y ?? 0) + 1, 1, weekday)
    : lastWeekdayOfMonth(y ?? 0, nextMonth, weekday);
}
