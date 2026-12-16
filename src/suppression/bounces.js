// EmailBounceGuard: "if an address bounced we remove it from the list and never send to it again".
// Every 30 min the sweep reads the delivery events of the last 30 days (hard bounce, soft bounce, invalid, blocked,
// spam complaint) and ADDS each new address to the permanent never-email list. Nothing here ever removes a row.
import { q, tx } from '../db/pool.js';
import { formatLocal } from '../lib/dates.js';
import { brand } from '../config/brand.js';

export const BOUNCE_EVENTS = ['bounced_hard', 'bounced_soft', 'invalid', 'blocked', 'spam'];
const REASON = { bounced_hard: 'bounced', bounced_soft: 'bounced', invalid: 'bounced', blocked: 'blocked', spam: 'complaint' };

export async function bounceSweep({ now = new Date() } = {}) {
  return tx(async (c) => {
    // oldest first, so first_at is the first bounce
    const ev = (await c.query(`select distinct on (lower(e.email)) lower(e.email) as email, e.event, e.at, e.detail, coalesce(m.template_or_subject, '') as subject
        from email_events e left join messages m on m.message_uid = e.message_uid
        where e.event = any($1) and e.at >= $2 and not exists (select 1 from email_suppressions s where s.email = lower(e.email))
        order by lower(e.email), e.at`, [BOUNCE_EVENTS, new Date(+now - 30 * 86400e3)])).rows;
    let added = 0;
    for (const e of ev) {
      const r = await c.query(`insert into email_suppressions (email, reason, event, first_at, detail, subject, added_by)
        values ($1, $2, $3, $4, $5, $6, 'bounce-sweep') on conflict (email) do nothing`, [e.email, REASON[e.event], e.event, e.at, String(e.detail).slice(0, 200), String(e.subject).slice(0, 120)]);
      added += r.rowCount;
    }
    // audiences: send = no, reason "bounced" (bgMarkAudiences_)
    const marked = (await c.query(`update nurture_audience a set send = false, skip_reason = 'bounced'
      from email_suppressions s where s.email = a.email and s.reason in ('bounced', 'blocked', 'complaint') and a.send`)).rowCount;
    await c.query(`insert into settings (key, value, updated_by) values ('bounce_last_sweep', $1, 'bounce-sweep')
      on conflict (key) do update set value = excluded.value, updated_at = now()`, [String(+now)]);
    const total = Number((await c.query('select count(*)::int as n from email_suppressions')).rows[0].n);
    return { onList: total, added, marked, at: formatLocal(now, brand().timezone) };
  });
}

/** Called by senders before they use the list: refresh it if the last sweep is older than 30 min (bgMaybeSweep_). */
export async function maybeSweep(now = new Date()) {
  const r = (await q(`select value from settings where key = 'bounce_last_sweep'`)).rows[0];
  if (r && +now - Number(r.value) < 30 * 60e3) return null;
  return bounceSweep({ now });
}
