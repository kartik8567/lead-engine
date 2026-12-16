// Recording opens, clicks and unsubscribes (what the email provider recorded for the original).
import { q, tx } from '../db/pool.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function messageFor(uid) {
  if (!UUID_RE.test(String(uid))) return null;
  return (await q(`select message_uid, recipient from messages where message_uid = $1 and channel = 'email'`, [uid])).rows[0] || null;
}

export async function recordOpen(uid, { at = new Date(), detail = '' } = {}) {
  const m = await messageFor(uid);
  if (!m) return false;
  await q(`insert into email_events (message_uid, email, event, at, detail) values ($1, $2, 'opened', $3, $4)`, [m.message_uid, m.recipient, at, String(detail).slice(0, 200)]);
  return true;
}

export async function recordClick(uid, url, { at = new Date() } = {}) {
  const m = await messageFor(uid);
  if (!m) return false;
  await q(`insert into email_events (message_uid, email, event, at, url) values ($1, $2, 'clicked', $3, $4)`, [m.message_uid, m.recipient, at, String(url).slice(0, 1000)]);
  return true;
}

/** Unsubscribe: permanent suppression (the shared Unsubscribed tab) + event on the latest email to that address. */
export async function unsubscribe(email, { at = new Date(), how = 'link' } = {}) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return false;
  return tx(async (c) => {
    await c.query(`insert into email_suppressions (email, reason, event, first_at, detail, added_by) values ($1, 'unsubscribed', 'unsubscribed', $2, $3, 'unsubscribe-link')
      on conflict (email) do nothing`, [e, at, how]);
    const already = (await c.query(`select 1 from email_events where email = $1 and event = 'unsubscribed' limit 1`, [e])).rowCount;
    if (!already) {
      const m = (await c.query(`select message_uid from messages where channel = 'email' and recipient = $1 and status = 'sent' order by at desc limit 1`, [e])).rows[0];
      await c.query(`insert into email_events (message_uid, email, event, at, detail) values ($1, $2, 'unsubscribed', $3, $4)`, [m?.message_uid || null, e, at, how]);
    }
    await c.query(`update nurture_audience set send = false, skip_reason = 'unsubscribed' where email = $1`, [e]);
    await c.query(`update followups set notes = left(notes || ' | unsubscribed from email', 2000), updated_at = now() where lower(email) = $1 and notes not like '%unsubscribed from email%'`, [e]);
    return true;
  });
}
