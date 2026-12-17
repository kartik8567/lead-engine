// Nurture dashboards per region (nurtDashboardFor_) and the per-mailbox-provider report (nurtureDomainReport).
import { q } from '../db/pool.js';
import { brand } from '../config/brand.js';
import { formatLocal } from '../lib/dates.js';
import { getSettings, isYes } from '../lib/settings.js';
import { sendTimes, NURT_WINDOW_MS } from './schedule.js';

const SET = { W: 'Webinar', C: 'New batch', M: 'Missed / talk to us' };

export async function nurtureDashboard(regionCode, now = new Date()) {
  const b = brand();
  const region = b.regions.find((r) => r.code === regionCode) || b.regions[0];
  const flags = await getSettings();
  const [emails, aud, stats, sup] = await Promise.all([
    q('select * from nurture_emails where enabled order by send_date, position'),
    q('select email, send, attended from nurture_audience where region = $1', [region.code]),
    q(`select s.email_id,
          count(distinct lower(s.recipient)) filter (where s.status = 'sent')::int as sent,          -- distinct: the event join repeats rows
          count(distinct lower(s.recipient)) filter (where s.status = 'failed')::int as failed,
          count(distinct s.message_uid) filter (where ev.event = 'delivered')::int as delivered,
          count(distinct s.message_uid) filter (where ev.event = 'opened')::int as opened,
          count(distinct s.message_uid) filter (where ev.event = 'clicked')::int as clicked,
          count(distinct s.message_uid) filter (where ev.event = 'unsubscribed')::int as unsub,
          count(distinct s.message_uid) filter (where ev.event in ('bounced_hard', 'bounced_soft', 'invalid', 'blocked'))::int as bounced,
          count(distinct s.message_uid) filter (where ev.event = 'spam')::int as spam
        from nurture_sends s left join email_events ev on ev.message_uid = s.message_uid
        where s.region = $1 group by s.email_id`, [region.code]),
    q('select email from email_suppressions'),
  ]);
  const stop = new Set(sup.rows.map((r) => r.email));
  const yes = aud.rows.filter((r) => r.send);
  const by = Object.fromEntries(stats.rows.map((r) => [r.email_id, r]));
  const rows = emails.rows.map((e, k) => {
    const t = sendTimes(e)[region.code];
    const g = by[e.id] || {};
    const sent = g.sent || 0;
    const target = yes.filter((r) => !(e.set_code === 'W' && r.attended) && !stop.has(r.email)).length;
    let status = +t > +now ? 'scheduled' : (+t + NURT_WINDOW_MS < +now && !sent ? 'missed' : (sent >= target ? 'sent' : 'sending'));
    if (isYes(flags.nurture_paused) && +t > +now) status = 'paused';
    if (!isYes(flags.nurture_go)) status = 'off';
    const d = g.delivered || 0;
    return { n: k + 1, id: e.id, set: SET[e.set_code] || e.set_code, send_time: `${formatLocal(t, region.timezone, 'EEE d MMM, h:mm a')}`, subject: e.subject,
      status, target, sent, delivered: d, opened: g.opened || 0, open_pct: d ? (g.opened || 0) / d : null, clicked: g.clicked || 0,
      click_pct: d ? (g.clicked || 0) / d : null, unsub: g.unsub || 0, bounced_failed: (g.bounced || 0) + (g.failed || 0), spam: g.spam || 0 };
  });
  const sum = (k) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);
  const tD = sum('delivered');
  return {
    region: region.code, label: region.label, timezone: region.timezone, updated: now, go: flags.nurture_go, paused: flags.nurture_paused,
    audience: yes.length, blocked: yes.filter((r) => stop.has(r.email)).length, skipped: aud.rows.length - yes.length, rows,
    total: { sent_count: rows.filter((r) => r.status === 'sent').length, scheduled: rows.filter((r) => r.status === 'scheduled').length,
      target: sum('target'), sent: sum('sent'), delivered: tD, opened: sum('opened'), open_pct: tD ? sum('opened') / tD : null, clicked: sum('clicked'),
      click_pct: tD ? sum('clicked') / tD : null, unsub: sum('unsub'), bounced_failed: sum('bounced_failed'), spam: sum('spam') },
  };
}

/** Opens and clicks per mailbox provider for one email id (a provider far below the others is filtering us). */
export async function domainReport(emailId) {
  const r = await q(`select case
        when split_part(s.recipient, '@', 2) ~ 'gmail|googlemail' then 'gmail'
        when split_part(s.recipient, '@', 2) ~ 'outlook|hotmail|live\\.|msn' then 'outlook/hotmail'
        when split_part(s.recipient, '@', 2) ~ 'yahoo|ymail' then 'yahoo'
        when split_part(s.recipient, '@', 2) ~ 'icloud|me\\.com|mac\\.com' then 'icloud'
        else 'company/other' end as provider,
      count(distinct s.recipient)::int as sent,
      count(distinct s.recipient) filter (where ev.event = 'opened')::int as opened,
      count(distinct s.recipient) filter (where ev.event = 'clicked')::int as clicked
    from nurture_sends s left join email_events ev on ev.message_uid = s.message_uid
    where s.email_id = $1 and s.status = 'sent' group by 1 order by 2 desc`, [emailId]);
  return r.rows.map((x) => ({ ...x, open_pct: x.sent ? x.opened / x.sent : 0 }));
}
