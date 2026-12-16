// Inbound replies (handleInbound_): a reply on WhatsApp or email stops the person's drip and alerts the team;
// a STOP word opts them out. A WhatsApp message from a number nobody knows becomes a whatsapp-direct lead.
import { tx } from '../db/pool.js';
import { brand } from '../config/brand.js';
import { formatLocal } from '../lib/dates.js';
import { esc } from '../lib/text.js';
import { alertTeam, leadSummaryHtml } from '../lib/alerts.js';
import { last10 } from '../lib/phone.js';
import { stageSubmission } from '../ingest/sync.js';

export const STOP_WORDS = /^\s*(stop|unsubscribe|opt\s*out|remove me|no more messages|don'?t message)\b/i;

/** channel 'whatsapp' | 'email'; from = number or address. Idempotent on providerId. */
export async function handleInbound({ channel, from, text, name = '', providerId = null, at = new Date() }) {
  const body = String(text ?? '').slice(0, 4000);
  const result = await tx(async (c) => {
    const ins = await c.query(`insert into inbox (at, channel, sender, name, body, provider_id) values ($1,$2,$3,$4,$5,$6)
      on conflict (provider_id) do nothing returning id`, [at, channel, String(from), name, body, providerId]);
    if (!ins.rowCount) return { duplicate: true };
    const inboxId = ins.rows[0].id;
    const lead = channel === 'whatsapp'
      ? (await c.query(`select * from followups where wa_number <> '' and right(wa_number, 10) = $1 order by enrolled desc limit 1 for update`, [last10(from)])).rows[0]
      : (await c.query('select * from followups where lower(email) = lower($1) order by enrolled desc limit 1 for update', [String(from)])).rows[0];
    let action = 'unmatched';
    let alert = null;
    if (lead) {
      const stamp = formatLocal(at, brand().timezone, 'dd MMM HH:mm');
      if (STOP_WORDS.test(body)) {
        await c.query(`update followups set status = 'opted_out', next_step = null, next_due = null, notes = left(notes || ' | ' || $2, 2000), updated_at = now() where lead_id = $1`,
          [lead.lead_id, `${stamp} opted out`]);
        action = 'opted_out';
      } else {
        await c.query(`update followups set status = case when status in ('active', 'done') then 'replied' else status end,
            next_step = case when status in ('active', 'done') then null else next_step end,
            next_due = case when status in ('active', 'done') then null else next_due end,
            replied_at = coalesce(replied_at, $2), updated_at = now() where lead_id = $1`, [lead.lead_id, at]);
        action = 'replied';
        alert = [`Reply from ${lead.name || from}: ${body.slice(0, 60)}`, `<p style="font-size:16px">"${esc(body)}"</p><p>Automatic follow-ups for this lead are stopped. Please answer them.</p>${leadSummaryHtml(lead)}`];
      }
      if (channel === 'email') {
        const m = (await c.query(`select message_uid from messages where channel = 'email' and recipient = lower($1) and status = 'sent' order by at desc limit 1`, [String(from)])).rows[0];
        await c.query(`insert into email_events (message_uid, email, event, at, detail) values ($1, lower($2), 'replied', $3, $4)`, [m?.message_uid || null, String(from), at, body.slice(0, 200)]);
      }
    } else if (channel === 'whatsapp' && !STOP_WORDS.test(body)) {
      await stageSubmission('whatsapp', providerId || `${from}:${+at}`, { name, phone: `+${String(from).replace(/\D/g, '')}`, tag: 'whatsapp-direct', timestamp: at.toISOString(), placement: `whatsapp · "${body.slice(0, 40)}"` }, c);
      action = 'new lead (whatsapp-direct)';
    }
    await c.query('update inbox set lead_id = $2, action = $3 where id = $1', [inboxId, lead?.lead_id || null, action]);
    return { action, alert, leadId: lead?.lead_id };
  });
  if (result.alert) await alertTeam(...result.alert);
  return result;
}
