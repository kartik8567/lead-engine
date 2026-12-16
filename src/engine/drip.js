// The follow-up engine's sender (processDue_ + sendStep_ + advance_): each active follow-up gets the next step of
// its sequence when it is due, on email and/or WhatsApp.
import { getPool } from '../db/pool.js';
import { env } from '../config/env.js';
import { brand } from '../config/brand.js';
import { localParts, formatLocal } from '../lib/dates.js';
import { render, bodyToHtml, firstName, esc } from '../lib/text.js';
import { getFlag, isYes } from '../lib/settings.js';
import { sendEmail, sendTracked } from '../providers/mailer.js';
import { sendWhatsApp, WA_CAPS } from '../providers/whatsapp.js';
import { loadRefData, stepRow, parseDelay, dueFor, eventFor, courseByCode } from './refdata.js';
import { logSystem } from './enrol.js';

export const ENGINE = { QUIET_START: 21, QUIET_END: 9, MAX_SENDS_PER_RUN: 40 };

/** 21:00–09:00 business time: customer messages wait (nothing is skipped). */
export function inQuietHours(d, tz = brand().timezone) {
  const h = localParts(d, tz).hour;
  const { QUIET_START: a, QUIET_END: b } = ENGINE;
  if (a === b) return false;
  return a > b ? h >= a || h < b : h >= a && h < b;
}

function ctxFor(ref, lead, now) {
  const b = brand();
  const course = courseByCode(ref, lead.course_code);
  const ev = eventFor(ref, lead.tag, now);
  const site = b.siteUrl.replace(/\/$/, '');
  return {
    first_name: firstName(lead.name) || 'there', name: lead.name || '', brand: b.name, short_brand: b.shortName, site,
    course: course ? course.name : 'our programmes', course_short: course ? course.short : 'our programmes',
    course_url: course ? `${site}${course.path}` : site, next_batch: (course && course.next_batch) || 'coming up soon',
    syllabus_url: course ? `${site}${course.path}#syllabus` : site, demo_link: `${site}/book-demo`,
    counsellor_link: `https://wa.me/${b.counsellorWhatsApp}`, counsellor_wa: `+${b.counsellorWhatsApp}`,
    event_name: ev ? ev.name : '', event_time: ev ? `${formatLocal(ev.starts_at, b.timezone, 'h:mm a')} (${b.timezone})` : '',
    event_date: ev ? formatLocal(ev.starts_at, b.timezone, 'EEE d MMM') : '', event_day: ev ? formatLocal(ev.starts_at, b.timezone, 'EEE') : '',
    event_when: ev ? `${formatLocal(ev.starts_at, b.timezone, 'EEE d MMM, h:mm a')} (${b.timezone})` : '',
    join_link: ev ? ev.join_link : '', recording_link: ev ? ev.recording_link : '',
  };
}

/** Sends one step. Returns { sends, waitWa } – waitWa = a WhatsApp-only step was deferred by the caps. */
async function sendStep(c, ref, lead, step, now, budget = { wa: 0 }) {
  const ctx = ctxFor(ref, lead, now);
  const channels = step.channel === 'both' ? ['whatsapp', 'email'] : [step.channel];
  const mode = env().WA_MODE;
  let sends = 0; let waitWa = false;
  for (const ch of channels) {
    if (ch === 'whatsapp') {
      const text = render(step.wa_text, ctx);
      // jrSend_: at most WA_CAPS.maxPerTick WhatsApp messages per run; the rest wait for the next tick
      const r = budget.wa >= WA_CAPS.maxPerTick ? { status: 'deferred', detail: `max ${WA_CAPS.maxPerTick} WhatsApp per run` } : await sendWhatsApp({
        to: lead.wa_number, template: step.wa_template, category: step.wa_category, text, params: String(step.wa_params || 'first_name').split(',').map((k) => String(ctx[k.trim()] ?? '')),
        leadId: lead.lead_id, name: lead.name, step: step.step, templateKey: `${step.sequence}#${step.step}`, journey: step.journey || step.sequence,
        dueAt: lead.next_due, now, mode,
      }, c);
      if (r.status === 'deferred') {
        if (step.channel === 'whatsapp') waitWa = true;
        else await c.query(`insert into messages (at, lead_id, name, channel, step, template_key, template_or_subject, recipient, status, detail)
          values ($1,$2,$3,'whatsapp',$4,$5,$6,$7,'skipped',$8)`, [now, lead.lead_id, lead.name, String(step.step), `${step.sequence}#${step.step}`, step.wa_template, lead.wa_number, `cap: ${r.detail}`]);
        continue;
      }
      if (r.status === 'manual') {
        // link mode: the team gets a one-tap wa.me link with the message ready
        await sendEmail({ to: brand().email.teamAlertsTo, subject: `WhatsApp to send: ${lead.name || lead.email} (step ${step.step}, ${lead.tag})`,
          html: `<p>Step ${step.step} of the <b>${esc(lead.sequence)}</b> sequence is due for <b>${esc(lead.name || lead.email)}</b>.</p><p><a href="${r.link}">Open WhatsApp with the message ready</a></p><p style="color:#6b7280">${esc(text).replace(/\n/g, '<br>')}</p>` });
      }
      if (r.status === 'sent' || r.status === 'failed') { sends++; budget.wa++; }
    }
    if (ch === 'email') {
      if (!lead.email) { await logSystemLike(c, lead, step, 'email', 'skipped', 'no email', now); continue; }
      const subject = render(step.email_subject, ctx);
      const inner = bodyToHtml(render(step.email_body, ctx), brand().colors.primary);
      await sendTracked({
        to: lead.email, subject, inner, preheader: '', leadId: lead.lead_id, name: lead.name, step: step.step,
        templateKey: `${step.sequence}#${step.step}`, journey: step.journey || step.sequence, campaign: `drip:${step.sequence}`,
        fromName: brand().email.senderBySet.default, at: now,
      }, c);
      sends++;
    }
  }
  if (!waitWa) {
    lead.last_sent = now;
    lead.steps_sent = (lead.steps_sent || 0) + 1;
  }
  return { sends, waitWa };
}

async function logSystemLike(c, lead, step, channel, status, detail, now) {
  await c.query(`insert into messages (at, lead_id, name, channel, step, template_key, template_or_subject, recipient, status, detail)
    values ($1,$2,$3,$4,$5,$6,$7,'',$8,$9)`, [now, lead.lead_id, lead.name, channel, String(step.step), `${step.sequence}#${step.step}`, step.email_subject || step.wa_template, status, detail]);
}

/** Next sendable step, skipping event steps whose event is missing or past (advance_). */
async function advance(c, ref, lead, now) {
  if (lead.status !== 'active') return;
  let next = (lead.next_step || 0) + 1;
  for (;;) {
    const step = stepRow(ref, lead.sequence, next);
    if (!step) { lead.status = 'done'; lead.next_step = null; lead.next_due = null; break; }
    const due = dueFor(ref, lead, next, now);
    if (due === null) { await logSystem(c, lead, next, '', 'skipped', 'event date missing or already past', now); next++; continue; }
    lead.next_step = next; lead.next_due = due; break;
  }
}

async function save(c, lead) {
  await c.query(`update followups set status = $2, next_step = $3, next_due = $4, last_sent = $5, steps_sent = $6, updated_at = now() where lead_id = $1`,
    [lead.lead_id, lead.status, lead.next_step, lead.next_due, lead.last_sent, lead.steps_sent]);
}

/** One engine run. Quiet hours → nothing; at most MAX_SENDS_PER_RUN sends; oldest due first. */
export async function processDue({ now = new Date(), maxSends = ENGINE.MAX_SENDS_PER_RUN } = {}) {
  if (isYes(await getFlag('engine_paused'))) return { skipped: 'paused' };
  if (inQuietHours(now)) return { skipped: 'quiet hours' };
  const client = await getPool().connect();
  const out = { processed: 0, sends: 0, done: 0, skippedLate: 0, waiting: 0 };
  const budget = { wa: 0 };
  try {
    if (!(await client.query('select pg_try_advisory_lock(hashtext($1)) as ok', ['engine'])).rows[0].ok) return { skipped: 'locked' };
    try {
      const ref = await loadRefData(client);
      const due = (await client.query(`select * from followups where status = 'active' and next_due <= $1 order by next_due limit $2`, [now, maxSends * 3])).rows;
      for (const lead of due) {
        if (out.sends >= maxSends) break;                       // send cap reached, rest next tick
        await client.query('begin');
        try {
          const step = stepRow(ref, lead.sequence, lead.next_step);
          if (!step) {
            lead.status = 'done'; lead.next_step = null; lead.next_due = null; out.done++;
          } else {
            const d = parseDelay(step.delay);
            if (d && d.event && now - new Date(lead.next_due) > 3600e3) {
              await logSystem(client, lead, step.step, '', 'skipped', 'event step more than an hour late', now);
              out.skippedLate++;
              await advance(client, ref, lead, now);
            } else {
              const r = await sendStep(client, ref, lead, step, now, budget);
              out.sends += r.sends;
              if (r.waitWa) out.waiting++;
              else await advance(client, ref, lead, now);
            }
          }
          await save(client, lead);
          await client.query('commit');
          out.processed++;
        } catch (err) {
          await client.query('rollback');
          throw err;
        }
      }
    } finally {
      await client.query('select pg_advisory_unlock(hashtext($1))', ['engine']);
    }
    return out;
  } finally {
    client.release();
  }
}
