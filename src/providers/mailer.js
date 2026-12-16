// Email behind one interface. Transport: SMTP (Mailpit locally, SES/any SMTP in production) or "memory" (tests,
// seeding). sendTracked() is what every lead-facing sender uses: suppression is checked at SEND time, the message
// is logged, links and an open pixel are added, and the provider result is recorded.
import nodemailer from 'nodemailer';
import { randomUUID } from 'node:crypto';
import { env } from '../config/env.js';
import { brand } from '../config/brand.js';
import { q } from '../db/pool.js';
import { esc, htmlToText } from '../lib/text.js';
import { instrument, unsubUrl } from '../tracking/tokens.js';

let transport;
export const memoryOutbox = [];

function getTransport() {
  if (transport) return transport;
  const e = env();
  if (e.EMAIL_TRANSPORT === 'memory') {
    transport = {
      async sendMail(msg) {
        memoryOutbox.push(msg);
        if (memoryOutbox.length > 5000) memoryOutbox.splice(0, memoryOutbox.length - 5000);
        if (/@bounce\.test$/i.test(String(msg.to))) { const err = new Error('550 5.1.1 mailbox unavailable'); err.responseCode = 550; throw err; }
        return { messageId: `<${randomUUID()}@memory>`, response: '250 accepted (memory)' };
      },
    };
  } else {
    transport = nodemailer.createTransport({
      host: e.SMTP_HOST, port: e.SMTP_PORT, secure: e.SMTP_SECURE,
      auth: e.SMTP_USER ? { user: e.SMTP_USER, pass: e.SMTP_PASS } : undefined,
      pool: true, maxConnections: 5,
    });
  }
  return transport;
}

/** Tests / seeding: swap the transport. */
export function useTransport(t) { transport = t; }

/** Low-level send. Returns { ok, id, detail, code }. Never throws. */
export async function sendEmail({ to, subject, html, text, fromName, replyTo, attachments, headers }) {
  const b = brand();
  try {
    const info = await getTransport().sendMail({
      from: { name: fromName || b.email.fromName, address: b.email.fromAddress },
      replyTo: replyTo || b.email.replyTo,
      to, subject, html, text: text || htmlToText(html), attachments, headers,
    });
    return { ok: true, id: String(info.messageId || ''), detail: String(info.response || 'accepted').slice(0, 200), code: 250 };
  } catch (err) {
    const code = Number(err.responseCode) || 0;
    return { ok: false, id: '', detail: String(err.message || err).slice(0, 300), code };
  }
}

/** Branded wrapper for lead-facing emails. */
export function emailLayout({ inner, preheader = '', unsubscribeUrl, title = '' }) {
  const b = brand();
  const c = b.colors;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>` +
    `<body style="margin:0;padding:0;background:${c.bg}">` +
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</div>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${c.bg}"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:10px">` +
    `<tr><td style="padding:22px 28px 0;font-family:Segoe UI,Helvetica,Arial,sans-serif;font-size:18px;font-weight:700;color:${c.primary}">${esc(b.name)}</td></tr>` +
    `<tr><td style="padding:16px 28px 8px;font-family:Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:${c.ink}">${inner}</td></tr>` +
    `</table>` +
    `<p style="font-family:Arial,sans-serif;font-size:12px;color:${c.muted};line-height:1.5;margin:16px 0 0">${esc(b.address)}` +
    (unsubscribeUrl ? `<br><a href="${unsubscribeUrl}" style="color:${c.muted}">Unsubscribe</a>` : '') +
    `</p></td></tr></table></body></html>`;
}

/** Is this address on the permanent never-email list? Checked at send time (nurtSuppressed_). */
export async function suppressionFor(email, db = { query: q }) {
  const r = (await db.query('select reason, event from email_suppressions where email = lower($1)', [email])).rows[0];
  return r || null;
}

/**
 * Lead-facing email with tracking. opts: to, subject, inner (body html), preheader, leadId, name, templateKey,
 * journey, campaign, region, step, fromName, attachments, test (subject prefix, no suppression skip for test inbox).
 * Returns { status: 'sent'|'failed'|'skipped', uid, detail, code }.
 */
export async function sendTracked(opts, db = { query: q }) {
  const at = opts.at || new Date();
  const to = String(opts.to || '').trim().toLowerCase();
  const base = [at, opts.leadId || null, opts.name || '', 'email', String(opts.step ?? ''), opts.templateKey || '', opts.journey || '',
    opts.campaign || '', opts.region || '', opts.subject || '', to];
  const sup = opts.test ? null : await suppressionFor(to, db);
  if (sup) {
    const r = (await db.query(`insert into messages (at, lead_id, name, channel, step, template_key, journey, campaign, region, template_or_subject, recipient, status, detail)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'skipped',$12) returning message_uid`, [...base, `suppressed: ${sup.reason}`])).rows[0];
    return { status: 'skipped', uid: r.message_uid, detail: `suppressed: ${sup.reason}` };
  }
  const uid = (await db.query(`insert into messages (at, lead_id, name, channel, step, template_key, journey, campaign, region, template_or_subject, recipient, status)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'sending') returning message_uid`, base)).rows[0].message_uid;
  const unsub = unsubUrl(to);
  const html = instrument(opts.html || emailLayout({ inner: opts.inner, preheader: opts.preheader, unsubscribeUrl: unsub, title: opts.subject }), uid);
  const res = await sendEmail({ to, subject: opts.subject, html, fromName: opts.fromName, attachments: opts.attachments });
  const status = res.ok ? 'sent' : 'failed';
  await db.query('update messages set status = $2, detail = $3, provider_id = $4 where message_uid = $1', [uid, status, res.detail, res.id]);
  if (res.ok) {
    // SMTP accepted the message. Locally Mailpit is the final mailbox, so acceptance is delivery; with SES the
    // delivery / bounce notifications arrive on /webhooks/email-events instead.
    await db.query(`insert into email_events (message_uid, email, event, at, detail) values ($1, $2, 'delivered', $3, $4)`, [uid, to, at, 'smtp accepted']);
  } else if (res.code >= 500 && res.code < 600 && /mailbox|user unknown|does not exist|unavailable|5\.1\./i.test(res.detail)) {
    await db.query(`insert into email_events (message_uid, email, event, at, detail) values ($1, $2, 'bounced_hard', $3, $4)`, [uid, to, at, res.detail]);
  }
  return { status, uid, detail: res.detail, code: res.code };
}

export { unsubUrl };
