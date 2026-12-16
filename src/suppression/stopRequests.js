// StopRequests.gs: every hour, find opt-out replies in the WhatsApp inbox, match the number to the lead database
// and turn every reminder off for that person. One log row per person, the first time they are stopped.
import { tx } from '../db/pool.js';
import { brand } from '../config/brand.js';
import { formatLocal } from '../lib/dates.js';
import { last10, digits } from '../lib/phone.js';

export const STOP_RE = /^\s*(stop|unsubscribe|opt[\s-]?out)\b|\b(stop|no more)\s+(the\s+|these\s+|your\s+)?(reminders?|updates?|messages?|msgs?|messaging|sending|texts?|spam|notifications?)\b|\b(don'?t|dont|do not)\s+(send|message|msg|text)\b|\bremove me\b/i;

export async function stopRequestsTick({ now = new Date() } = {}) {
  const tz = brand().timezone;
  return tx(async (c) => {
    // 1. who asked to stop (latest opt-out message per number)
    const asks = {};
    for (const r of (await c.query(`select at, sender, name, body from inbox where channel = 'whatsapp' order by at`)).rows) {
      if (!STOP_RE.test(r.body)) continue;
      const k = last10(r.sender);
      if (k.length < 10) continue;
      asks[k] = { num: digits(r.sender), name: String(r.name || '').trim(), msg: String(r.body).slice(0, 80), at: r.at };
    }
    const keys = Object.keys(asks);
    if (!keys.length) return { optOuts: 0, changed: 0 };

    // 2. their emails, from the raw log and the follow-ups
    const emails = {};
    for (const r of (await c.query(`select phone10, email_norm from lead_events where phone10 = any($1) and email_norm like '%@%'`, [keys])).rows) {
      (emails[r.phone10] = emails[r.phone10] || new Set()).add(r.email_norm);
    }
    const fu = (await c.query(`select lead_id, lower(email) as email, right(coalesce(nullif(wa_number, ''), phone), 10) as k, status, sequence, notes from followups
      where right(coalesce(nullif(wa_number, ''), phone), 10) = any($1) or lower(email) in (select email_norm from lead_events where phone10 = any($1) and email_norm <> '')`, [keys])).rows;
    for (const r of fu) if (asks[r.k] && /@/.test(r.email)) (emails[r.k] = emails[r.k] || new Set()).add(r.email);
    const byEmail = {};
    for (const k of keys) for (const e of emails[k] || []) byEmail[e] = k;
    const acts = {};
    const act = (k, a) => { (acts[k] = acts[k] || []).push(a); };
    const today = formatLocal(now, tz, 'd MMM');

    // 3a. follow-ups → stopped (the engine only sends to active rows)
    for (const r of fu) {
      const k = asks[r.k] ? r.k : byEmail[r.email];
      if (!k) continue;
      const st = String(r.status || '').toLowerCase();
      if (st === 'stopped' || st === 'converted') continue;
      await c.query(`update followups set status = 'stopped', next_step = null, next_due = null, notes = left(case when notes = '' then $2 else notes || ' | ' || $2 end, 2000), updated_at = now()
        where lead_id = $1`, [r.lead_id, `said STOP on WhatsApp ${today}`]);
      act(k, `follow-ups stopped (${r.sequence || 'sequence'}, was ${st || 'blank'})`);
    }
    // 3b. audiences → send = no
    for (const [e, k] of Object.entries(byEmail)) {
      const u = await c.query(`update nurture_audience set send = false, skip_reason = 'said STOP on WhatsApp' where email = $1 and send`, [e]);
      if (u.rowCount) act(k, 'nurture emails off');
    }
    for (const k of keys) {
      const u = await c.query(`update wa_audience set skip = 'said STOP' where right(wa_number, 10) = $1 and skip <> 'said STOP'`, [k]);
      if (u.rowCount) act(k, 'nurture WhatsApp off');
    }
    // 3c. WhatsApp excluded list
    for (const k of keys) {
      const r = await c.query(`insert into wa_excluded (wa_number, reason, name, emails, note) values ($1, 'Said STOP', $2, $3, $4) on conflict (wa_number) do nothing`,
        [asks[k].num, asks[k].name, [...(emails[k] || [])].join(', '), `Asked to stop on WhatsApp: "${asks[k].msg}" (${formatLocal(asks[k].at, tz, 'd MMM, h:mm a')})`]);
      if (r.rowCount) act(k, 'added to WhatsApp excluded list');
    }
    // 4. log what changed this run (one row per person, the first time)
    let logged = 0;
    for (const k of Object.keys(acts)) {
      const r = await c.query(`insert into stop_requests (phone10, wa_number, name, message, asked_at, checked_at, emails, actions) values ($1,$2,$3,$4,$5,$6,$7,$8)
        on conflict (phone10) do update set actions = stop_requests.actions || '; ' || excluded.actions, checked_at = excluded.checked_at`,
      [k, asks[k].num, asks[k].name, asks[k].msg, asks[k].at, now, [...(emails[k] || [])].join(', ') || '(no email in the lead database)', acts[k].join('; ')]);
      logged += r.rowCount;
    }
    // a STOP from a number with nothing to turn off still lands on the stop list (the LeadsClean DNC check reads it)
    for (const k of keys) {
      await c.query(`insert into stop_requests (phone10, wa_number, name, message, asked_at, checked_at, emails, actions) values ($1,$2,$3,$4,$5,$6,$7,'nothing to turn off')
        on conflict (phone10) do nothing`, [k, asks[k].num, asks[k].name, asks[k].msg, asks[k].at, now, [...(emails[k] || [])].join(', ')]);
    }
    return { optOuts: keys.length, changed: logged };
  });
}
