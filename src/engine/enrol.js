// The follow-up engine's intake (ingestNewLeads_ + enrolLead_ + confirmWebinarLead_): every new raw-log row
// becomes a follow-up, or a note on the person's existing one.
import { createHash } from 'node:crypto';
import { getPool } from '../db/pool.js';
import { brand } from '../config/brand.js';
import { digits, waNumber, dialCodeFor } from '../lib/phone.js';
import { formatLocal, DAY_MS } from '../lib/dates.js';
import { esc } from '../lib/text.js';
import { alertTeam, leadSummaryHtml } from '../lib/alerts.js';
import { waLink } from '../providers/whatsapp.js';
import { scoreLead, attributionSummary } from './score.js';
import { loadRefData, courseFor, courseByCode, sequenceFor, dueFor } from './refdata.js';

export const DEDUP_DAYS = 14;
const UNVERIFIED_RE = /-unverified$/;
const s = (v) => String(v ?? '').trim();
const note = (notes, line) => (notes ? `${notes} | ${line}` : line).slice(-2000);

const FOLLOW_COLS = ['lead_id', 'created', 'enrolled', 'name', 'email', 'phone', 'cc', 'wa_number', 'tag', 'sequence', 'course_code', 'course',
  'city', 'country', 'status', 'next_step', 'next_due', 'last_sent', 'steps_sent', 'replied_at', 'converted_at', 'repeats', 'wa_link', 'source',
  'notes', 'score', 'grade', 'attribution', 'lead_event_id'];

async function insertLead(c, l) {
  await c.query(`insert into followups (${FOLLOW_COLS.join(', ')}) values (${FOLLOW_COLS.map((_, i) => `$${i + 1}`).join(', ')})`,
    FOLLOW_COLS.map((k) => (l[k] === undefined ? null : l[k])));
}

async function saveLead(c, l) {
  const cols = FOLLOW_COLS.filter((k) => k !== 'lead_id');
  await c.query(`update followups set ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() where lead_id = $1`,
    [l.lead_id, ...cols.map((k) => (l[k] === undefined ? null : l[k]))]);
}

export async function logSystem(c, lead, step, what, status, detail, at = new Date()) {
  await c.query(`insert into messages (at, lead_id, name, channel, step, template_or_subject, status, detail) values ($1,$2,$3,'system',$4,$5,$6,$7)`,
    [at, lead.lead_id, lead.name || '', String(step ?? ''), what, status, String(detail ?? '').slice(0, 500)]);
}

/** Same person (email or WhatsApp number) enrolled within DEDUP_DAYS, most recent first (priorLead_). */
async function priorLead(c, email, wa, now) {
  const r = await c.query(`select * from followups where enrolled >= $3 and (($1 <> '' and lower(email) = $1) or ($2 <> '' and wa_number = $2))
    order by enrolled desc limit 1 for update`, [email, wa, new Date(now - DEDUP_DAYS * DAY_MS)]);
  return r.rows[0] || null;
}

const leadIdFor = (created, email, tag, phone) => createHash('sha256').update(`${new Date(created).toISOString()}|${email}|${tag}|${phone}`).digest('hex').slice(0, 16);

async function confirmWebinarLead(c, ref, lead, row, tag, course, seqName, now) {
  lead.tag = tag;
  lead.sequence = seqName;
  if (course) { lead.course_code = course.code; lead.course = course.name; }
  if (!s(lead.name) && s(row.name)) lead.name = s(row.name);
  const sc = scoreLead(row, lead.repeats || 1);
  if (sc.score > (lead.score || 0)) { lead.score = sc.score; lead.grade = sc.grade; }
  if (!s(lead.attribution)) lead.attribution = attributionSummary(row);
  lead.status = 'active';
  lead.next_step = 1;
  lead.next_due = dueFor(ref, lead, 1, now);
  if (lead.next_due === null) { lead.status = 'done'; lead.next_step = null; lead.next_due = null; }
  lead.notes = note(lead.notes, `${formatLocal(now, brand().timezone, 'dd MMM HH:mm')} verified the code: ${tag} seat confirmed`);
  await saveLead(c, lead);
  await logSystem(c, lead, '', 'verified', 'sequence started', tag, now);
  return { lead, alert: [`Webinar seat confirmed: ${lead.name || lead.email} (${tag})`, leadSummaryHtml(lead)] };
}

/** Turns one raw-log row into a follow-up (or a re-enquiry note). Returns { lead, action, alert }. */
export async function enrolLead(c, ref, row, source, now = new Date()) {
  const created = row.ts ? new Date(row.ts) : now;
  const email = s(row.email).toLowerCase();
  const tag = s(row.tag).toLowerCase() || 'enquiry';
  const country = s(row.country);
  const phoneRaw = digits(row.phone);
  const cc = dialCodeFor(row.phone_cc, country, phoneRaw);
  const wa = waNumber(cc, phoneRaw);
  const name = s(row.name);
  const leadId = leadIdFor(created, email, tag, phoneRaw);
  if ((await c.query('select 1 from followups where lead_id = $1', [leadId])).rowCount) return { action: 'already enrolled' };

  const unverified = UNVERIFIED_RE.test(tag);
  const baseTag = tag.replace(UNVERIFIED_RE, '');
  const course = (s(row.course_code) && courseByCode(ref, row.course_code)) || courseFor(ref, baseTag);
  const seqName = sequenceFor(ref, baseTag);
  const stamp = formatLocal(now, brand().timezone, 'dd MMM HH:mm');

  const prior = await priorLead(c, email, wa, now);
  if (prior) {
    if (unverified) {                               // an unverified start never changes a drip; it is only noted
      prior.notes = note(prior.notes, `${stamp} started ${baseTag} sign-up (code not entered yet)`);
      await saveLead(c, prior);
      await logSystem(c, prior, '', 're-enquiry', 'noted', tag, now);
      return { lead: prior, action: 'noted (unverified start)' };
    }
    if (s(prior.status) === 'unverified') {
      const r = await confirmWebinarLead(c, ref, prior, row, tag, course, seqName, now);
      return { ...r, action: 'confirmed' };
    }
    prior.repeats = (prior.repeats || 1) + 1;
    prior.notes = note(prior.notes, `${stamp} came back: ${tag}`);
    const rescored = scoreLead(row, prior.repeats);
    const before = prior.score || 0;
    prior.score = Math.max(rescored.score, before);
    prior.grade = rescored.score >= before ? rescored.grade : prior.grade;
    if (!s(prior.attribution)) prior.attribution = attributionSummary(row);

    // A different course is not a duplicate: point the drip at it and restart at step 1. The same course twice is
    // only noted. Someone who replied, bought or opted out is never put back on the drip by this.
    const sameCourse = course && s(prior.course_code).toUpperCase() === s(course.code).toUpperCase();
    const st = s(prior.status);
    const dripable = st === 'active' || st === 'done' || st === '';
    let switched = false;
    if (course && !sameCourse && dripable) {
      prior.tag = tag; prior.sequence = seqName; prior.course_code = course.code; prior.course = course.name;
      prior.status = 'active'; prior.next_step = 1; prior.next_due = now;
      prior.notes = note(prior.notes, `now interested in ${course.code}, sequence restarted`);
      switched = true;
    } else {
      if (course && !prior.course) { prior.course = course.name; prior.course_code = course.code; }
      if (st === 'done' || st === 'stopped') prior.status = 'replied';
    }
    await saveLead(c, prior);
    await logSystem(c, prior, '', 're-enquiry', switched ? `switched to ${course.code}` : 'noted', tag, now);
    return {
      lead: prior, action: switched ? 'switched course' : 'came back',
      alert: [`HOT: ${prior.name || prior.email} came back (${prior.repeats}x), now: ${tag}`,
        `<p>This person has now submitted ${prior.repeats} times. Latest: ${esc(tag)}. Call them.</p>${switched ? `<p>They asked about a different course, so the follow-up sequence now runs for <b>${esc(course.name)}</b>.</p>` : ''}${leadSummaryHtml(prior)}`],
    };
  }

  const sc = scoreLead(row, 1);
  const lead = {
    lead_id: leadId, created, enrolled: now, name, email, phone: phoneRaw, cc, wa_number: wa, tag, sequence: seqName,
    course_code: course ? course.code : '', course: course ? course.name : '', city: s(row.city), country,
    status: email || wa ? 'active' : 'no_channel', next_step: 1, next_due: null, last_sent: null, steps_sent: 0, replied_at: null,
    converted_at: null, repeats: 1, wa_link: wa ? waLink(wa, '') : '', source, notes: '', score: sc.score, grade: sc.grade,
    attribution: attributionSummary(row), lead_event_id: row.id || null,
  };
  lead.next_due = dueFor(ref, lead, 1, now);
  if (lead.next_due === null && lead.status === 'active') { lead.status = 'done'; lead.next_step = null; }
  if (unverified) { lead.status = 'unverified'; lead.next_step = 1; lead.next_due = null; }   // nothing is sent until the code is verified
  await insertLead(c, lead);
  if (unverified) {
    return { lead, action: 'unverified', alert: [`Webinar sign-up started, code not entered yet: ${name || email} (${baseTag})`,
      `<p><b>They tapped Register but have not entered the email code.</b> Call or WhatsApp them while they are still deciding. No automatic message has been sent to them.</p>${leadSummaryHtml(lead)}`] };
  }
  return { lead, action: 'enrolled', alert: [`${lead.grade === 'HOT' ? `HOT lead (${lead.score}): ` : 'New lead: '}${name || email} (${tag})`,
    `${lead.grade === 'HOT' ? `<p><b>Call this one first.</b> ${esc(sc.why)}.</p>` : ''}${leadSummaryHtml(lead)}`] };
}

/** Engine intake: every raw-log row after the pointer, in order, exactly once (pointer moves in the same tx). */
export async function ingestNewEvents({ now = null, limit = 1000, alerts = true, clockFromRow = false } = {}) {
  const client = await getPool().connect();
  const out = { enrolled: 0, rows: 0, actions: {} };
  try {
    if (!(await client.query('select pg_try_advisory_lock(hashtext($1)) as ok', ['engine'])).rows[0].ok) return { skipped: 'locked' };
    try {
      const ref = await loadRefData(client);
      const ptr = Number((await client.query(`select value from engine_state where key = 'last_event_id'`)).rows[0]?.value || 0);
      const evs = (await client.query('select * from lead_events where id > $1 order by id limit $2', [ptr, limit])).rows;
      const pending = [];
      for (const row of evs) {
        await client.query('begin');
        try {
          let r = { action: 'blank' };
          if (s(row.email) || s(row.phone)) r = await enrolLead(client, ref, row, row.source, clockFromRow ? new Date(row.ts) : (now || new Date()));
          await client.query(`insert into engine_state (key, value) values ('last_event_id', $1) on conflict (key) do update set value = excluded.value`, [row.id]);
          await client.query('commit');
          out.rows++;
          out.actions[r.action] = (out.actions[r.action] || 0) + 1;
          if (r.action === 'enrolled') out.enrolled++;
          if (r.alert && alerts) pending.push(r.alert);
        } catch (err) {
          await client.query('rollback');
          throw err;                                   // the pointer did not move: the row is retried next run
        }
      }
      for (const [subject, html] of pending) await alertTeam(subject, html);
    } finally {
      await client.query('select pg_advisory_unlock(hashtext($1))', ['engine']);
    }
    return out;
  } finally {
    client.release();
  }
}
