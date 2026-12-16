// WhatsApp Cloud API behind an interface (mock by default, real when WHATSAPP_TOKEN + WHATSAPP_PHONE_ID are set),
// plus the sending caps of the original WhatsApp journeys (jrSend_):
//   · at most 1 MARKETING message per person per 20 h      · only 09:30–21:00 business time
//   · marketing never to +1 numbers, never to customers      · never to anyone who said STOP
//   · a queued message that could not go within its max age expires
import { randomUUID } from 'node:crypto';
import { env, usingRealWhatsApp } from '../config/env.js';
import { brand } from '../config/brand.js';
import { q } from '../db/pool.js';
import { localParts } from '../lib/dates.js';
import { render } from '../lib/text.js';

export const WA_CAPS = { marketingGapHours: 20, windowStart: 9 * 60 + 30, windowEnd: 21 * 60, maxPerTick: 20, defaultMaxAgeHours: 24 };

const mock = {
  name: 'mock',
  async sendTemplate({ to }) {
    if (!/^\d{11,15}$/.test(to)) return { ok: false, error: { code: 131026, message: 'Message undeliverable (mock: invalid number)' } };
    return { ok: true, id: `wamid.MOCK.${randomUUID()}` };
  },
  async sendText({ to }) { return mock.sendTemplate({ to }); },
};

const cloud = {
  name: 'cloud',
  async post(body) {
    const e = env();
    const res = await fetch(`https://graph.facebook.com/v21.0/${e.WHATSAPP_PHONE_ID}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${e.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...body }), signal: AbortSignal.timeout(15000),
    });
    const j = await res.json().catch(() => ({}));
    return j.messages ? { ok: true, id: j.messages[0].id } : { ok: false, error: j.error || { message: `HTTP ${res.status}` } };
  },
  async sendTemplate({ to, template, lang, params = [], image, copyCode }) {
    const components = [];
    if (image) components.push({ type: 'header', parameters: [{ type: 'image', image: { link: image } }] });
    components.push({ type: 'body', parameters: params.map((t) => ({ type: 'text', text: String(t) })) });
    if (copyCode) components.push({ type: 'button', sub_type: 'copy_code', index: '0', parameters: [{ type: 'coupon_code', coupon_code: copyCode }] });
    return cloud.post({ to, type: 'template', template: { name: template, language: { code: lang || 'en' }, components } });
  },
  async sendText({ to, text }) { return cloud.post({ to, type: 'text', text: { body: text } }); },
};

let override;
export const waProvider = () => override || (usingRealWhatsApp() ? cloud : mock);
export function useWaProvider(p) { override = p; }

export const waLink = (number, text) => `https://wa.me/${number}${text ? `?text=${encodeURIComponent(text)}` : ''}`;

/** Why this number must not get this message right now, or ''. 'defer:' prefix = try again later. */
export async function capCheck(db, { to, category, now = new Date() }) {
  const p10 = String(to).slice(-10);
  const blocked = (await db.query(`select
      exists(select 1 from stop_requests where phone10 = $1) as stop,
      exists(select 1 from wa_excluded where wa_number = $2) as excl,
      exists(select 1 from followups where wa_number = $2 and status in ('opted_out', 'stopped')) as opted,
      exists(select 1 from customers c join followups f on lower(f.email) = c.email where f.wa_number = $2)
        or exists(select 1 from followups where wa_number = $2 and converted_at is not null) as paid`, [p10, to])).rows[0];
  if (blocked.stop || blocked.opted) return 'said STOP';
  if (blocked.excl) return 'on the WhatsApp excluded list';
  const mkt = category === 'MARKETING';
  if (mkt && /^1/.test(to)) return 'US/Canada number: marketing template not allowed';
  if (mkt && blocked.paid) return 'already paid / customer';
  const lp = localParts(now, brand().timezone);
  const mins = lp.hour * 60 + lp.minute;
  if (mins < WA_CAPS.windowStart || mins >= WA_CAPS.windowEnd) return 'defer: outside 09:30-21:00';
  if (mkt) {
    const last = (await db.query(`select max(at) as at from messages where channel = 'whatsapp' and recipient = $1 and status = 'sent' and category = 'MARKETING'`, [to])).rows[0].at;
    if (last && now - last < WA_CAPS.marketingGapHours * 3600e3) return 'defer: 1 marketing message per 20 h';
  }
  return '';
}

/**
 * Sends one WhatsApp message under the caps and logs it in messages.
 * opts: to, template, category, text (rendered body for link mode / logs), params, image, leadId, name, step,
 * templateKey, journey, campaign, dueAt, maxAgeHours, now, mode ('off'|'link'|'api'), dryRun.
 * Returns { status: sent|failed|skipped|deferred|expired|manual|would_send, detail, link? }.
 */
export async function sendWhatsApp(opts, db = { query: q }) {
  const now = opts.now || new Date();
  const mode = opts.mode || env().WA_MODE;
  const log = async (status, detail = '', providerId = '') => {
    await db.query(`insert into messages (at, lead_id, name, channel, step, template_key, journey, campaign, template_or_subject, recipient, status, detail, provider_id, category)
      values ($1,$2,$3,'whatsapp',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [now, opts.leadId || null, opts.name || '', String(opts.step ?? ''), opts.templateKey || opts.template || '', opts.journey || '', opts.campaign || '',
      opts.template || '', opts.to || '', status, String(detail).slice(0, 500), providerId, opts.category || '']);
    return { status, detail };
  };
  if (!opts.to) return log('skipped', 'no phone');
  if (mode === 'off') return log('skipped', 'WA_MODE off');
  const maxAge = opts.maxAgeHours ?? WA_CAPS.defaultMaxAgeHours;
  if (opts.dueAt && now - new Date(opts.dueAt) > maxAge * 3600e3) return log('expired', `not sent within ${maxAge} h`);
  const why = await capCheck(db, { to: opts.to, category: opts.category, now });
  if (why.startsWith('defer:')) return { status: 'deferred', detail: why.slice(7) };
  if (why) return log('skipped', why);
  if (opts.dryRun) return log('would_send', 'dry run: WhatsApp GO is off');
  if (mode === 'link') {
    const link = waLink(opts.to, opts.text || '');
    await log('manual', link);
    return { status: 'manual', detail: link, link };
  }
  const r = await waProvider().sendTemplate({ to: opts.to, template: opts.template, lang: opts.lang, params: opts.params, image: opts.image, copyCode: opts.copyCode });
  if (r.ok) return log('sent', `${opts.category || ''} via ${waProvider().name}`.trim(), r.id);
  return log('failed', JSON.stringify(r.error).slice(0, 300));
}

export const renderWaText = (tpl, ctx) => render(tpl, ctx);
