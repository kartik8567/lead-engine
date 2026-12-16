// Minimal 5-field cron ("m h dom mon dow") evaluated in a given IANA time zone. Supports *, lists, ranges and
// steps (*/5, 1-5, 0,30, 10-20/2). Used for the schedules table, which replaces Apps Script time triggers.
import { localParts } from '../lib/dates.js';

function field(spec, min, max) {
  const out = new Set();
  for (const part of String(spec).split(',')) {
    const [range, stepRaw] = part.split('/');
    const step = stepRaw ? Number(stepRaw) : 1;
    let lo; let hi;
    if (range === '*') { lo = min; hi = max; } else if (range.includes('-')) { [lo, hi] = range.split('-').map(Number); } else { lo = Number(range); hi = stepRaw ? max : lo; }
    if (![lo, hi, step].every(Number.isInteger) || lo < min || hi > max || step < 1) throw new Error(`bad cron field "${spec}"`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`cron needs 5 fields: "${expr}"`);
  return { m: field(f[0], 0, 59), h: field(f[1], 0, 23), dom: field(f[2], 1, 31), mon: field(f[3], 1, 12), dow: field(f[4].replace(/7/g, '0'), 0, 6),
    domAny: f[2] === '*', dowAny: f[4] === '*' };
}

export function matches(c, date, tz) {
  const p = localParts(date, tz);
  const dow = p.weekday;
  if (!c.m.has(p.minute) || !c.h.has(p.hour) || !c.mon.has(p.month)) return false;
  // standard cron: when both day fields are restricted, either may match
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return c.dow.has(dow);
  if (c.dowAny) return c.dom.has(p.day);
  return c.dom.has(p.day) || c.dow.has(dow);
}

/** Next minute strictly after `after` that matches, in time zone tz. */
export function nextRun(expr, after = new Date(), tz = 'UTC') {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  let t = new Date(Math.floor(+after / 60e3) * 60e3 + 60e3);
  for (let i = 0; i < 366 * 24 * 60; i++, t = new Date(+t + 60e3)) if (matches(c, t, tz)) return t;
  throw new Error(`cron "${expr}" never fires`);
}
