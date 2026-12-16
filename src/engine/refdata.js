// Reference tabs of the engine (courses, sequences, events) and the lookups on them: courseFor_, courseByCode_,
// sequenceFor_, stepRow_, eventFor_, parseDelay_, dueFor_.
import { q } from '../db/pool.js';

const s = (v) => String(v ?? '').trim();
const PREFIX_RE = /^(syllabus|webinar|demo|course|signup|book|cart|quiz)[-_]/;

export async function loadRefData(db = { query: q }) {
  // One at a time on purpose: db may be a transaction client, which runs a single query at a time.
  const courses = await db.query('select * from courses');
  const seq = await db.query('select * from sequences order by sequence, step');
  const events = await db.query('select * from webinars order by starts_at');
  return { courses: courses.rows, seq: seq.rows, events: events.rows };
}

const aliases = (v) => s(v).toLowerCase().split(',').map((a) => a.trim()).filter(Boolean);

export function courseFor(ref, tag) {
  const t = s(tag).toLowerCase();
  const stripped = t.replace(PREFIX_RE, '');
  return ref.courses.find((c) => { const a = aliases(c.tag_match); return a.includes(t) || a.includes(stripped); }) || null;
}

export function courseByCode(ref, code) {
  return ref.courses.find((c) => s(c.code).toLowerCase() === s(code).toLowerCase()) || null;
}

export function sequenceFor(ref, tag) {
  const names = new Set(ref.seq.map((r) => s(r.sequence).toLowerCase()));
  if (names.has(tag)) return tag;
  if (/^syllabus/.test(tag) && names.has('syllabus')) return 'syllabus';
  if (/^webinar/.test(tag) && names.has('webinar')) return 'webinar';
  if (/^quiz/.test(tag) && names.has('quiz')) return 'quiz';
  if (/^cart/.test(tag) && names.has('cart')) return 'cart';
  if (/demo/.test(tag) && names.has('demo')) return 'demo';
  if (/signup|register/.test(tag) && names.has('signup')) return 'signup';
  if (/order|purchase/.test(tag) && names.has('converted')) return 'converted';
  return names.has('default') ? 'default' : names.has('demo') ? 'demo' : [...names][0] || '';
}

export function stepRow(ref, seq, stepNo) {
  const r = ref.seq.find((x) => s(x.sequence).toLowerCase() === s(seq).toLowerCase() && Number(x.step) === Number(stepNo));
  if (!r || r.enabled === false) return null;
  return r;
}

export function eventFor(ref, tag, now = new Date()) {
  const t = s(tag).toLowerCase().replace(/-unverified$/, '');
  // the next session for this tag (or the latest one when all are past), like an events-tab row per webinar
  const list = ref.events.filter((e) => aliases(e.tag_match).includes(t));
  return list.find((e) => +e.starts_at >= +now - 6 * 3600e3) || list[list.length - 1] || null;
}

/** "0h", "now", "24h", "3d", "30m", "event-24h", "event+2h" → { ms, event } (null = not a delay). */
export function parseDelay(raw) {
  const t = s(raw).toLowerCase().replace(/\s+/g, '');
  const m = t.match(/^(event)?([+-]?)(\d+)(m|h|d)$/);
  if (!m) return t === '0' || t === 'now' ? { ms: 0, event: false } : null;
  const mult = { m: 60e3, h: 3600e3, d: 86400e3 }[m[4]];
  return { ms: parseInt(m[3], 10) * mult * (m[2] === '-' ? -1 : 1), event: Boolean(m[1]) };
}

/** Due time of a step: lead-relative (from enrolment) or event-relative. null = not sendable. */
export function dueFor(ref, lead, stepNo, now = new Date()) {
  const step = stepRow(ref, lead.sequence, stepNo);
  if (!step) return null;
  const d = parseDelay(step.delay);
  if (!d) return null;
  if (d.event) {
    const ev = eventFor(ref, lead.tag, now);
    if (!ev) return null;
    const t = +new Date(ev.starts_at) + d.ms;
    if (t < +now - 3600e3) return null;           // more than an hour late: no stale reminders
    return new Date(t);
  }
  return new Date(+new Date(lead.enrolled || now) + d.ms);
}
