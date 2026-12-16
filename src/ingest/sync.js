// Staged submissions → raw log, with the rules of LeadsToFinalDb.gs (chatbot / popup / generic) and
// MetaFormToFinalDb.gs (ad lead forms). Webhooks only stage (fast, idempotent); this job applies the rules,
// writes the raw row and records what happened on the submission (the old *_log tabs).
import { getPool, q } from '../db/pool.js';
import { idsFor } from '../lib/identity.js';
import { DAY_MS } from '../lib/dates.js';
import { esc } from '../lib/text.js';
import { alertOnce, guardLog } from '../lib/alerts.js';
import { logger } from '../lib/logger.js';
import { enqueue } from '../worker/queue.js';
import { appendLeadEvent } from './rawlog.js';
import { chatbotLead, conversationLead, popupLead, adFormLead, genericLead } from './sources.js';

const FAMILY_TAG = { chatbot: 'chatbot%', popup: 'popup%' };
const HELD_SOURCES = new Set(['chatbot', 'chatbot_conversation', 'popup', 'csv', 'push', 'whatsapp']);

/** Stores one inbound payload once per (source, external id). Returns { id, duplicate }. */
export async function stageSubmission(source, externalId, payload, db = { query: q }) {
  const r = await db.query(`insert into inbound_submissions (source, external_id, payload) values ($1, $2, $3)
    on conflict (source, external_id) do nothing returning id`, [source, String(externalId).slice(0, 200), payload]);
  if (r.rows[0]) {
    await enqueue('sync-sources', {}, { dedupeKey: 'sync-sources', db });
    return { id: r.rows[0].id, duplicate: false };
  }
  const ex = await db.query('select id, status from inbound_submissions where source = $1 and external_id = $2', [source, String(externalId).slice(0, 200)]);
  return { id: ex.rows[0]?.id, duplicate: true, status: ex.rows[0]?.status };
}

/** ids → 'e:x'/'p:y' split into the two lookup values. */
const keyParts = (ids) => ({ e: (ids.find((i) => i.startsWith('e:')) || '').slice(2), p: (ids.find((i) => i.startsWith('p:')) || '').slice(2) });

async function excluded(c, ids) {
  return (await c.query('select 1 from exclusions where id_key = any($1) limit 1', [ids])).rowCount > 0;
}

/** Already in the raw log from this source family (chatbot-* / popup-*)? */
async function seenInFamily(c, family, ids) {
  const { e, p } = keyParts(ids);
  return (await c.query(`select 1 from lead_events where tag like $1 and ((email_norm = $2 and $2 <> '') or (phone10 = $3 and $3 <> '')) limit 1`,
    [FAMILY_TAG[family], e, p])).rowCount > 0;
}

/** ltdbUnverifiedPeople_: the person's most recent follow-up enrolled in the last 14 days is 'unverified'
 *  (checked per identity key, like the original). */
async function heldUnverified(c, ids, now) {
  const { e, p } = keyParts(ids);
  const cut = new Date(now - 14 * DAY_MS);
  const r = await c.query(`select
      (select status from followups where $1 <> '' and lower(email) = $1 and enrolled >= $3 order by enrolled desc limit 1) as by_email,
      (select status from followups where $2 <> '' and right(wa_number, 10) = $2 and enrolled >= $3 order by enrolled desc limit 1) as by_phone`, [e, p, cut]);
  return r.rows[0].by_email === 'unverified' || r.rows[0].by_phone === 'unverified';
}

/** Meta: the person already has this tag in the raw log in the last 14 days (registered on the website). */
async function registeredWithTag(c, tag, ids, now) {
  const { e, p } = keyParts(ids);
  return (await c.query(`select 1 from lead_events where tag = $1 and ts >= $4
      and ((email_norm = $2 and $2 <> '') or (phone10 = $3 and $3 <> '')) limit 1`, [tag, e, p, new Date(now - 14 * DAY_MS)])).rowCount > 0;
}

function candidate(sub, now) {
  const p = sub.payload;
  switch (sub.source) {
    case 'chatbot': return chatbotLead(p, now);
    case 'chatbot_conversation': return conversationLead(p, now);
    case 'popup': return popupLead(p, now);
    case 'meta_form': return adFormLead(p);
    default: return genericLead(p, sub.source, now);
  }
}

/** Applies the rules to one submission inside its own transaction. Returns { status, result }. */
async function processOne(c, sub, now) {
  const L = candidate(sub, now);
  if (L.skip) return { status: 'skipped', result: L.skip };
  const ids = idsFor(L.email, `${L.cc}${L.phone}`);
  if (!ids.length) return { status: 'skipped', result: 'skipped: no email/phone' };
  if (await excluded(c, ids)) return { status: 'skipped', result: 'skipped: CRM exclude list' };

  if (sub.source === 'chatbot_conversation' && sub.payload.chat_session) {
    // only a returning visitor whose session has no Leads row (ltdbConversationLeads_)
    const has = await c.query(`select 1 from inbound_submissions where source = 'chatbot' and payload->>'chat_session' = $1 limit 1`, [String(sub.payload.chat_session)]);
    if (has.rowCount) return { status: 'skipped', result: 'skipped: session already has a chatbot lead row' };
  }
  if (FAMILY_TAG[L.family] && await seenInFamily(c, L.family, ids)) {
    return { status: 'skipped', result: `skipped: already in the raw log from ${L.family}` };
  }
  if (sub.source === 'meta_form' && await registeredWithTag(c, L.tag, ids, now)) {
    return { status: 'skipped', result: `skipped: already in the raw log as ${L.tag}` };
  }
  if (HELD_SOURCES.has(sub.source) && await heldUnverified(c, ids, now)) {
    return { status: 'held', result: 'held: latest sign-up is unverified (code not entered); re-checked every run' };
  }
  const res = await appendLeadEvent(c, { ...L, idempotencyKey: `${sub.source}:${sub.external_id}`, sourceRef: L.sourceRef || sub.external_id }, { writer: `sync:${sub.source}` });
  if (res.parked) return { status: 'error', result: 'not saved: parked in lead_rescue, will be retried' };
  return { status: sub.status === 'added' ? 're-added' : 'added', result: sub.status === 'added' ? 're-added to the raw log (was missing)' : 'added to the raw log', eventId: res.id };
}

/** One run over everything pending or held (ltdbRun_ + mftdRun_). Serialised by a session advisory lock. */
export async function syncSources({ now = new Date(), limit = 2000 } = {}) {
  const client = await getPool().connect();
  const out = { processed: 0, added: 0, skipped: 0, held: 0, errors: 0, readded: 0 };
  try {
    const got = (await client.query('select pg_try_advisory_lock(hashtext($1)) as ok', ['sync-sources'])).rows[0].ok;
    if (!got) return { skipped: 'locked' };
    try {
      // A11: logged as added in the last 13 days but no longer in the raw log → add once more (mftdMissing_)
      const missing = (await client.query(`select s.* from inbound_submissions s left join lead_events e on e.id = s.lead_event_id
        where s.status = 'added' and s.processed_at > $1 and (s.lead_event_id is null or e.id is null) limit 200`, [new Date(now - 13 * DAY_MS)])).rows;
      const subs = missing.concat((await client.query(`select * from inbound_submissions where status in ('pending', 'held') order by id limit $1`, [limit])).rows);
      for (const sub of subs) {
        await client.query('begin');
        try {
          const r = await processOne(client, sub, now);
          await client.query(`update inbound_submissions set status = $2, result = $3, processed_at = $4, attempts = attempts + 1,
            lead_event_id = coalesce($5, lead_event_id) where id = $1`, [sub.id, r.status, r.result, now, r.eventId ?? null]);
          await client.query('commit');
          out.processed++;
          if (r.status === 'added') out.added++; else if (r.status === 're-added') out.readded++;
          else if (r.status === 'held') out.held++; else if (r.status === 'skipped') out.skipped++; else out.errors++;
        } catch (err) {
          await client.query('rollback');
          out.errors++;
          logger.error({ err, submission: sub.id }, 'sync: submission failed');
          await client.query(`update inbound_submissions set attempts = attempts + 1, result = $2, status = case when attempts >= 4 then 'error' else status end where id = $1`,
            [sub.id, `error: ${String(err.message).slice(0, 200)}`]);
        }
      }
      if (out.readded) {
        await guardLog('ad form leads re-added', `${out.readded} lead(s) were missing from the raw log and were added again`);
        await alertOnce('readded', `${out.readded} lead(s) were missing from the raw log and were added again`, `See Sync log for the submissions marked ${esc('re-added')}.`);
      }
    } finally {
      await client.query('select pg_advisory_unlock(hashtext($1))', ['sync-sources']);
    }
    return out;
  } finally {
    client.release();
  }
}

export async function syncPreview(limit = 50) {
  return (await q(`select id, source, external_id, status, result, received_at from inbound_submissions order by id desc limit $1`, [limit])).rows;
}
