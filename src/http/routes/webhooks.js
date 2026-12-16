// Inbound webhooks. Every one is signature-checked, validated, and idempotent: the same delivery twice is stored once
// (inbound_submissions (source, external_id), inbox.provider_id, email_events.provider_event_id).
//   GET  /webhooks/meta/leadgen      Meta subscription handshake (hub.verify_token)
//   POST /webhooks/meta/leadgen      Lead Ads: leadgen ids -> lead details (Graph or mock) -> staged
//   GET  /webhooks/whatsapp          WhatsApp Cloud API handshake
//   POST /webhooks/whatsapp          inbound WhatsApp messages -> replies / STOP / new whatsapp-direct leads
//   POST /webhooks/chatbot           website chatbot leads and conversations
//   POST /webhooks/leads             a lead pushed from any other tool (pushLead_)
//   POST /webhooks/email-events      delivery / bounce / complaint / open / click events from the email provider
//   POST /webhooks/email-inbound     email replies (inbound parse)
import { Router } from 'express';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { q } from '../../db/pool.js';
import { metaLeads } from '../../providers/meta.js';
import { stageSubmission } from '../../ingest/sync.js';
import { handleInbound } from '../../engine/inbound.js';
import { verifyMeta, verifyHmac } from '../signature.js';
import { parse, HttpError } from '../errors.js';

const handshake = (tokenOf) => (req, res) => {
  const mode = req.query['hub.mode']; const token = req.query['hub.verify_token']; const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token && token === tokenOf()) return res.type('text/plain').send(String(challenge ?? ''));
  res.sendStatus(403);
};

const leadgenSchema = z.object({
  object: z.string().optional(),
  entry: z.array(z.object({ changes: z.array(z.object({ field: z.string(), value: z.object({ leadgen_id: z.union([z.string(), z.number()]).optional() }).loose() })).default([]) }).loose()).max(100),
});
const waSchema = z.object({
  entry: z.array(z.object({ changes: z.array(z.object({ value: z.object({
    contacts: z.array(z.object({ wa_id: z.string().optional(), profile: z.object({ name: z.string().optional() }).optional() }).loose()).optional(),
    messages: z.array(z.object({ id: z.string(), from: z.string(), timestamp: z.string().optional(), type: z.string().optional(),
      text: z.object({ body: z.string().max(4096) }).optional(), button: z.object({ text: z.string() }).loose().optional() }).loose()).optional(),
  }).loose() }).loose()).default([]) }).loose()).max(100),
});
const chatbotSchema = z.object({
  kind: z.enum(['lead', 'conversation']),
  id: z.string().trim().min(1).max(120),
  data: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
});
const pushSchema = z.object({
  id: z.string().trim().max(120).optional(),
  name: z.string().max(100).optional(), email: z.string().max(200).optional(), phone: z.string().max(30).optional(),
  phone_country_code: z.string().max(6).optional(), tag: z.string().max(60).optional(), country: z.string().max(60).optional(), city: z.string().max(100).optional(),
  course: z.string().max(100).optional(), utm_source: z.string().max(100).optional(), utm_medium: z.string().max(100).optional(),
  utm_campaign: z.string().max(100).optional(), utm_content: z.string().max(100).optional(), page: z.string().max(300).optional(), placement: z.string().max(200).optional(),
  timestamp: z.string().max(40).optional(),
}).refine((v) => v.email || v.phone, 'email or phone is required');
const EVENT_ALIASES = { delivered: 'delivered', delivery: 'delivered', opened: 'opened', open: 'opened', clicked: 'clicked', click: 'clicked',
  bounced_hard: 'bounced_hard', hard_bounce: 'bounced_hard', hardbounce: 'bounced_hard', bounced_soft: 'bounced_soft', soft_bounce: 'bounced_soft', softbounce: 'bounced_soft',
  invalid: 'invalid', blocked: 'blocked', spam: 'spam', complaint: 'spam', unsubscribed: 'unsubscribed', deferred: 'deferred' };
const emailEventSchema = z.object({ events: z.array(z.object({
  id: z.string().min(1).max(200), event: z.string().max(40), email: z.string().max(200), message_id: z.string().max(200).optional(),
  at: z.string().max(40).optional(), url: z.string().max(1000).optional(), detail: z.string().max(500).optional(),
})).min(1).max(500) });
const inboundEmailSchema = z.object({ id: z.string().min(1).max(200), from: z.string().max(200), name: z.string().max(100).optional(), text: z.string().max(20000) });

export function webhookRoutes() {
  const r = Router();

  r.get('/webhooks/meta/leadgen', handshake(() => env().META_VERIFY_TOKEN));
  r.post('/webhooks/meta/leadgen', verifyMeta, async (req, res) => {
    const body = parse(leadgenSchema, req.body);
    const out = { staged: 0, duplicate: 0 };
    for (const e of body.entry) {
      for (const ch of e.changes) {
        if (ch.field !== 'leadgen' || !ch.value.leadgen_id) continue;
        const id = String(ch.value.leadgen_id);
        const seen = await q(`select 1 from inbound_submissions where source = 'meta_form' and external_id = $1`, [id]);
        if (seen.rowCount) { out.duplicate++; continue; }          // each lead id handled exactly once
        const row = await metaLeads.fetchLead(id);                  // throws -> 500 -> Meta retries the delivery
        const s = await stageSubmission('meta_form', id, row);
        if (s.duplicate) out.duplicate++; else out.staged++;
      }
    }
    res.json({ ok: true, ...out });
  });

  r.get('/webhooks/whatsapp', handshake(() => env().META_VERIFY_TOKEN));
  r.post('/webhooks/whatsapp', verifyMeta, async (req, res) => {
    const body = parse(waSchema, req.body);
    const results = [];
    for (const e of body.entry) {
      for (const ch of e.changes) {
        const v = ch.value || {};
        const names = Object.fromEntries((v.contacts || []).map((c) => [c.wa_id, c.profile?.name || '']));
        for (const m of v.messages || []) {
          const text = m.text?.body ?? m.button?.text ?? `[${m.type || 'message'}]`;
          const at = m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date();
          const out = await handleInbound({ channel: 'whatsapp', from: m.from, text, name: names[m.from] || '', providerId: `wa:${m.id}`, at });
          results.push(out.duplicate ? 'duplicate' : out.action);
        }
      }
    }
    res.json({ ok: true, results });                                // statuses (sent/delivered/read) are acknowledged only
  });

  r.post('/webhooks/chatbot', verifyHmac, async (req, res) => {
    const { kind, id, data } = parse(chatbotSchema, req.body);
    const s = await stageSubmission(kind === 'lead' ? 'chatbot' : 'chatbot_conversation', id, data);
    res.status(s.duplicate ? 200 : 202).json({ ok: true, duplicate: s.duplicate, id: s.id });
  });

  r.post('/webhooks/leads', verifyHmac, async (req, res) => {
    const p = parse(pushSchema, req.body);
    const id = p.id || createHash('sha256').update(JSON.stringify(p)).digest('hex').slice(0, 32);
    const s = await stageSubmission('push', id, p);
    res.status(s.duplicate ? 200 : 202).json({ ok: true, duplicate: s.duplicate, id: s.id });
  });

  r.post('/webhooks/email-events', verifyHmac, async (req, res) => {
    const { events } = parse(emailEventSchema, req.body);
    let stored = 0; let ignored = 0;
    for (const ev of events) {
      const kind = EVENT_ALIASES[ev.event.toLowerCase()];
      if (!kind) { ignored++; continue; }
      const m = ev.message_id ? (await q(`select message_uid from messages where message_uid::text = $1 or provider_id = $1 limit 1`, [ev.message_id])).rows[0] : null;
      const at = ev.at && !Number.isNaN(new Date(ev.at).getTime()) ? new Date(ev.at) : new Date();
      const ins = await q(`insert into email_events (message_uid, email, event, at, url, detail, provider_event_id) values ($1, lower($2), $3, $4, $5, $6, $7)
        on conflict (provider_event_id) do nothing`, [m?.message_uid || null, ev.email, kind, at, ev.url || '', ev.detail || '', ev.id]);
      stored += ins.rowCount;
    }
    res.json({ ok: true, stored, ignored, duplicates: events.length - stored - ignored });
  });

  r.post('/webhooks/email-inbound', verifyHmac, async (req, res) => {
    const p = parse(inboundEmailSchema, req.body);
    const email = (/<([^>]+)>/.exec(p.from)?.[1] || p.from).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new HttpError(400, 'from must contain an email address');
    const out = await handleInbound({ channel: 'email', from: email, text: p.text, name: p.name || '', providerId: `email:${p.id}` });
    res.json({ ok: true, action: out.duplicate ? 'duplicate' : out.action });
  });

  return r;
}
