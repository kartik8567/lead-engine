// Time-zone helpers. The business runs on one local clock (brand.timezone); quiet hours, regional send times,
// cron schedules and "dd/mm/yyyy" text dates are all evaluated in it.

const dtf = new Map();
function fmt(tz) {
  if (!dtf.has(tz)) {
    dtf.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
    }));
  }
  return dtf.get(tz);
}

const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Wall-clock parts of an instant in a time zone. */
export function localParts(date, tz) {
  const p = Object.fromEntries(fmt(tz).formatToParts(date).map((x) => [x.type, x.value]));
  return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour, minute: +p.minute, second: +p.second, weekday: WD[p.weekday] };
}

/** Offset (ms) of a time zone at an instant: local wall clock minus UTC. */
export function tzOffsetMs(date, tz) {
  const p = localParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** The instant at which the wall clock in `tz` shows the given local date and time. Handles DST. */
export function zonedTime(year, month, day, hour = 0, minute = 0, second = 0, tz = 'UTC') {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  let t = guess - tzOffsetMs(new Date(guess), tz);
  t = guess - tzOffsetMs(new Date(t), tz);            // second pass settles DST edges
  return new Date(t);
}

const pad = (n, w = 2) => String(n).padStart(w, '0');
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Small formatter: yyyy MM MMM dd d HH H mm EEE a h */
export function formatLocal(date, tz, pattern = 'yyyy-MM-dd HH:mm') {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  const p = localParts(d, tz);
  const h12 = p.hour % 12 || 12;
  return pattern.replace(/yyyy|MMM|MM|dd|d|HH|H|mm|ss|EEE|a|h/g, (tok) => ({
    yyyy: p.year, MMM: MON[p.month - 1], MM: pad(p.month), dd: pad(p.day), d: p.day, HH: pad(p.hour), H: p.hour,
    mm: pad(p.minute), ss: pad(p.second), EEE: DAY[p.weekday], a: p.hour < 12 ? 'AM' : 'PM', h: h12,
  })[tok]);
}

/** A sheet cell: a Date is kept; text "d/m/yyyy[, HH:mm[:ss]]" is read day-first ('dmy', chatbot) or month-first
 *  ('mdy', popup) in the business time zone; ISO strings with an offset are parsed as is. Unreadable → now
 *  (ltdbDate_, mftdDate_). */
export function parseSheetDate(v, order, tz, now = new Date()) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? now : v;
  const s = String(v ?? '').trim();
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (m) {
    const d = order === 'dmy' ? m[1] : m[2];
    const mo = order === 'dmy' ? m[2] : m[1];
    const out = zonedTime(+m[3], +mo, +d, +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), tz);
    return Number.isNaN(out.getTime()) ? now : out;
  }
  if (/^\d{4}-\d\d-\d\d/.test(s)) {
    const t = new Date(s);
    return Number.isNaN(t.getTime()) ? now : t;
  }
  return now;
}

export const DAY_MS = 86400e3;
export const HOUR_MS = 3600e3;
