// nurtureTick_: every 15 minutes, send each campaign email that is due (its regional send moment passed less
// than 24 h ago) to everyone in the audience who has not had it yet. One person at a time, trickled.
import { getPool, q } from '../db/pool.js';
import { env } from '../config/env.js';
import { brand } from '../config/brand.js';
import { getSettings, isYes } from '../lib/settings.js';
import { sendTracked } from '../providers/mailer.js';
import { maybeSweep } from '../suppression/bounces.js';
import { sendTimes, NURT_WINDOW_MS } from './schedule.js';
import { buildAudience } from './audience.js';
import { buildNurtureEmail } from './render.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The webinar the campaign's "joined live" checks refer to: the latest one that already happened. */
async function lastWebinar(now) {
  return (await q('select * from webinars where starts_at <= $1 order by starts_at desc limit 1', [now])).rows[0] || null;
}
async function nextWebinar(now) {
  return (await q('select * from webinars where starts_at > $1 order by starts_at limit 1', [now])).rows[0] || null;
}

/** Emails that joined the last webinar live; null while no attendee list has been recorded (the recap waits). */
async function joinedSet(now) {
  const w = await lastWebinar(now);
  if (!w) return null;
  const r = await q(`select lower(email) as email from webinar_attendees where webinar_id = $1 and email <> ''`, [w.id]);
  if (!r.rowCount) return null;
  return new Set(r.rows.map((x) => x.email));
}

export async function nurtureTick({ now = new Date(), trickleMs = env().NURTURE_TRICKLE_MS, budgetMs = env().NURTURE_TICK_BUDGET_MS } = {}) {
  const flags = await getSettings();
  if (!isYes(flags.nurture_go) || isYes(flags.nurture_paused)) return { skipped: isYes(flags.nurture_go) ? 'paused' : 'off (nurture_go is not yes)' };
  const emails = (await q('select * from nurture_emails where enabled order by send_date, position')).rows;
  const due = [];
  for (const e of emails) {
    const t = sendTimes(e);
    for (const g of Object.keys(t)) if (+t[g] <= +now && +now - +t[g] < NURT_WINDOW_MS) due.push({ e, g });
  }
  if (!due.length) return { due: 0 };

  const client = await getPool().connect();
  const out = { due: due.length, sent: 0, failed: 0, retry: 0, skipped: 0 };
  try {
    if (!(await client.query('select pg_try_advisory_lock(hashtext($1)) as ok', ['nurture'])).rows[0].ok) return { skipped: 'locked' };   // the previous tick is still sending
    try {
      if (+now - Number(flags.nurture_audience_at || 0) > 3600e3) await buildAudience({ now });       // new leads, fresh skips
      await maybeSweep(now);
      const aud = (await client.query('select * from nurture_audience where send order by email')).rows;
      const stop = new Set((await client.query('select email from email_suppressions')).rows.map((r) => r.email));
      const done = new Set((await client.query(`select email_id || '|' || lower(recipient) as k from nurture_sends where status = 'sent'`)).rows.map((r) => r.k));
      const joined = await joinedSet(now);
      const upcoming = await nextWebinar(now);
      const start = Date.now();
      for (const { e, g } of due) {
        if (e.waits_for_attendance && !joined) continue;                          // the recap waits for the attendee list
        for (const p of aud) {
          if (Date.now() - start > budgetMs) return { ...out, stopped: 'time budget' };   // the next tick carries on
          if (p.region !== g || done.has(`${e.id}|${p.email}`) || stop.has(p.email)) continue;
          if (e.set_code === 'W' && p.attended) continue;                         // already attended a webinar
          if (e.waits_for_attendance && joined.has(p.email)) continue;            // joined live: no "missed it" email
          const opts = buildNurtureEmail(e, { email: p.email, first: p.first_name, courseCode: p.course_code, region: g, webinar: upcoming });
          const res = await sendTracked({ ...opts, at: now }, client);
          // SMTP 4xx / connection errors are temporary (provider 5xx in the original): retry this email next tick.
          const status = res.status === 'sent' ? 'sent' : res.status === 'skipped' ? null : (res.code >= 500 ? 'failed' : 'retry');
          if (!status) { out.skipped++; continue; }
          await client.query('insert into nurture_sends (at, email_id, recipient, first_name, status, message_uid, detail, region) values ($1,$2,$3,$4,$5,$6,$7,$8)',
            [now, e.id, p.email, p.first_name, status, res.uid, status === 'sent' ? '' : String(res.detail).slice(0, 160), g]);
          out[status]++;
          if (status === 'sent') done.add(`${e.id}|${p.email}`);
          if (status === 'retry') break;                                          // provider struggling: stop this email for now
          if (trickleMs) await sleep(trickleMs);                                  // trickle, don't burst
        }
      }
      return out;
    } finally {
      await client.query('select pg_advisory_unlock(hashtext($1))', ['nurture']);
    }
  } finally {
    client.release();
  }
}

/** [TEST] copies of every email to the test inbox only: as a main-course lead, and C/M emails as another course. */
export async function sendNurtureTests() {
  const b = brand();
  const emails = (await q('select * from nurture_emails where enabled order by send_date, position')).rows;
  const other = b.courses.find((c) => c.code !== b.mainCourse)?.code;
  const upcoming = await nextWebinar(new Date());
  let n = 0;
  for (const e of emails) {
    for (const to of b.testInbox) {
      await sendTracked(buildNurtureEmail(e, { email: to, first: 'Tester', courseCode: b.mainCourse, region: b.regions[0].code, test: true, webinar: upcoming }));
      n++;
      if (e.set_code !== 'W' && other) { await sendTracked(buildNurtureEmail(e, { email: to, first: 'Tester', courseCode: other, region: b.regions[0].code, test: true, webinar: upcoming })); n++; }
    }
  }
  return { sent: n, to: b.testInbox };
}
