// Email tracker (EmailTracking.gs + the campaign tracker dashboard). The original pulled the email provider's event feed every
// 10 minutes into two tabs; here the events are our own (pixel, click redirect, SMTP result, bounce webhooks,
// replies, unsubscribes), so the views are plain SQL and always current.
//   plan        every journey email in order with sent / delivered / opened / clicked / bounced     (email_plan)
//   recipients  one row per email sent, status Bounced > Clicked > Opened > Delivered > Sent         (email_tracking)
//   campaigns   per campaign: sent, delivered, opened, clicked, bounced, unsubscribed, replies
//   days        the same per day (business time zone)
import { q } from '../db/pool.js';
import { brand } from '../config/brand.js';
import { parseDelay } from '../engine/refdata.js';

/** Per message: counts and first times of each event, team/test addresses left out. */
const PER_MESSAGE = `
  with msg as (
    select m.message_uid, m.at, m.template_key, m.journey, m.step, m.campaign, m.recipient, m.template_or_subject, m.lead_id
    from messages m
    where m.channel = 'email' and m.recipient <> ''
      -- sent, or refused by the receiving server at send time (a bounce the provider would have reported)
      and (m.status = 'sent' or (m.status = 'failed' and exists (select 1 from email_events b where b.message_uid = m.message_uid and b.event in ('bounced_hard', 'bounced_soft', 'invalid', 'blocked'))))
      and not (m.recipient = any($1::text[])) and m.recipient !~* $2 and m.journey <> 'test'
  ), ev as (
    select e.message_uid,
      count(*) filter (where e.event = 'delivered')::int as n_delivered,
      count(*) filter (where e.event = 'opened')::int as n_opened,
      count(*) filter (where e.event = 'clicked')::int as n_clicked,
      count(*) filter (where e.event = 'bounced_hard')::int as n_hard,
      count(*) filter (where e.event in ('bounced_soft', 'blocked', 'invalid'))::int as n_other_bounce,
      count(*) filter (where e.event = 'unsubscribed')::int as n_unsub,
      count(*) filter (where e.event = 'replied')::int as n_replied,
      count(*) filter (where e.event = 'spam')::int as n_spam,
      min(e.at) filter (where e.event = 'opened') as first_open,
      min(e.at) filter (where e.event = 'clicked') as first_click
    from email_events e join msg using (message_uid) group by e.message_uid
  ), per as (
    select msg.*, coalesce(ev.n_delivered, 0) as n_delivered, coalesce(ev.n_opened, 0) as n_opened, coalesce(ev.n_clicked, 0) as n_clicked,
      coalesce(ev.n_hard, 0) as n_hard, coalesce(ev.n_other_bounce, 0) as n_other_bounce, coalesce(ev.n_unsub, 0) as n_unsub,
      coalesce(ev.n_replied, 0) as n_replied, coalesce(ev.n_spam, 0) as n_spam, ev.first_open, ev.first_click
    from msg left join ev using (message_uid)
  ), flags as (
    select per.*,
      (n_delivered > 0)::int as delivered,
      (n_opened > 0 or n_clicked > 0)::int as opened,                         -- a click implies the email was opened
      (n_clicked > 0)::int as clicked,
      ((n_delivered = 0 and n_other_bounce > 0) or n_hard > 0)::int as bounced,
      (n_unsub > 0)::int as unsubscribed,
      (n_replied > 0)::int as replied
    from per
  )`;

const skipArgs = () => {
  const b = brand();
  const skip = [...b.teamEmails, ...b.testInbox].map((e) => e.toLowerCase());
  return [skip, `@${b.teamDomain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`];
};

/** Recipients view (email_tracking). Filters: key, campaign, status, q (address/name). */
export async function recipients() {
  const tz = brand().timezone;
  return (await q(`${PER_MESSAGE}
    select f.template_key as email_key, f.journey, f.step, f.template_or_subject as email, coalesce(nullif(w.name, ''), split_part(f.recipient, '@', 1)) as name,
      f.recipient as address, coalesce(w.country, '') as country, f.campaign, to_char(f.at at time zone $3, 'YYYY-MM-DD HH24:MI') as sent_at,
      case when bounced = 1 then 'Bounced' when clicked = 1 then 'Clicked' when opened = 1 then 'Opened' when delivered = 1 then 'Delivered' else 'Sent' end as status,
      delivered, opened, clicked, bounced, unsubscribed, replied,
      coalesce(to_char(first_open at time zone $3, 'YYYY-MM-DD HH24:MI'), '') as first_open,
      coalesce(to_char(first_click at time zone $3, 'YYYY-MM-DD HH24:MI'), '') as first_click,
      n_opened as opens, n_clicked as clicks
    from flags f
    left join (select distinct on (lower(email)) lower(email) as em, name, country from followups order by lower(email), enrolled desc) w on w.em = f.recipient
    order by f.at desc`, [...skipArgs(), tz])).rows;
}

function goesOut(seqRow) {
  const d = parseDelay(seqRow.delay);
  if (!d) return seqRow.delay;
  if (d.event) {
    const abs = Math.abs(d.ms); const unit = abs % 86400e3 === 0 ? [abs / 86400e3, 'day'] : abs % 3600e3 === 0 ? [abs / 3600e3, 'hour'] : [abs / 60e3, 'minute'];
    return d.ms === 0 ? 'When the event starts' : `${unit[0]} ${unit[1]}${unit[0] === 1 ? '' : 's'} ${d.ms < 0 ? 'before' : 'after'} the event`;
  }
  if (d.ms === 0) return 'Instantly at sign-up';
  const days = d.ms / 86400e3;
  return Number.isInteger(days) ? `${days} day${days === 1 ? '' : 's'} after sign-up` : `${d.ms / 3600e3} hours after sign-up`;
}

/** Plan view (email_plan): every journey email in order with totals. */
export async function plan() {
  const [seq, nur, sums] = await Promise.all([
    q(`select sequence, step, delay, journey, email_subject from sequences where enabled and channel in ('email', 'both') order by sequence, step`),
    q(`select id, campaign, set_code, position, send_date, subject from nurture_emails where enabled order by send_date, position`),
    q(`${PER_MESSAGE} select template_key, count(*)::int as sent, sum(delivered)::int as delivered, sum(opened)::int as opened, sum(clicked)::int as clicked,
         sum(bounced)::int as bounced, sum(unsubscribed)::int as unsubscribed, sum(replied)::int as replied from flags group by template_key`, skipArgs()),
  ]);
  const by = Object.fromEntries(sums.rows.map((r) => [r.template_key, r]));
  const z = { sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0, replied: 0 };
  const rows = [];
  for (const s of seq.rows) {
    const key = `${s.sequence}#${s.step}`;
    rows.push({ email_key: key, journey: s.journey || s.sequence, step: s.step, email: s.email_subject, goes_out: goesOut(s), ...z, ...(by[key] || {}) });
  }
  const SET = { W: 'Webinar', C: 'New batch', M: 'Missed / talk to us' };
  for (const e of nur.rows) {
    const day = e.send_date instanceof Date ? e.send_date.toISOString().slice(0, 10) : String(e.send_date);
    rows.push({ email_key: e.id, journey: `Nurture · ${SET[e.set_code] || e.set_code}`, step: e.position, email: e.subject, goes_out: `${day} · regional send time`, ...z, ...(by[e.id] || {}) });
  }
  return rows.map((r) => ({ ...r, open_rate: r.delivered ? r.opened / r.delivered : null, click_rate: r.delivered ? r.clicked / r.delivered : null }));
}

const RATE = (r) => ({ ...r, delivery_rate: r.sent ? r.delivered / r.sent : null, open_rate: r.delivered ? r.opened / r.delivered : null,
  click_rate: r.delivered ? r.clicked / r.delivered : null, bounce_rate: r.sent ? r.bounced / r.sent : null });

/** Per campaign. */
export async function byCampaign() {
  return (await q(`${PER_MESSAGE}
    select coalesce(nullif(campaign, ''), journey) as campaign, min(at) as first_sent, max(at) as last_sent, count(*)::int as sent,
      sum(delivered)::int as delivered, sum(opened)::int as opened, sum(clicked)::int as clicked, sum(bounced)::int as bounced,
      sum(unsubscribed)::int as unsubscribed, sum(replied)::int as replies
    from flags group by 1 order by max(at) desc`, skipArgs())).rows.map(RATE);
}

/** Per day (business time zone), optionally for one campaign. */
export async function byDay(campaign = '') {
  return (await q(`${PER_MESSAGE}
    select to_char(at at time zone $3, 'YYYY-MM-DD') as day, count(*)::int as sent,
      sum(delivered)::int as delivered, sum(opened)::int as opened, sum(clicked)::int as clicked, sum(bounced)::int as bounced,
      sum(unsubscribed)::int as unsubscribed, sum(replied)::int as replies
    from flags where ($4 = '' or coalesce(nullif(campaign, ''), journey) = $4) group by 1 order by 1 desc`, [...skipArgs(), brand().timezone, campaign])).rows.map(RATE);
}

/** Campaign names for the filter drop-down. */
export async function campaignNames() {
  return (await q(`select distinct coalesce(nullif(campaign, ''), journey) as c from messages where channel = 'email' and status in ('sent', 'failed') order by 1`)).rows.map((r) => r.c);
}
