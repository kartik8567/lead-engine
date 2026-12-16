// Server-side "Lead" events to the ads platform's Conversions API (MetaCapiLeads.gs): confirmed website sign-ups
// that came from paid Meta traffic, so the ads platform sees sign-ups the browser pixel misses.
// One event per person per tag (event_id = prefix + sha256(email|tag)), logged so nothing is sent twice.
// Personal data is SHA-256 hashed before it leaves; logs never contain names, emails or phones.
import { createHash } from 'node:crypto';
import { q, withLock } from '../db/pool.js';
import { env } from '../config/env.js';
import { brand } from '../config/brand.js';
import { capiClient } from '../providers/meta.js';
import { ISO_COUNTRY } from '../lib/phone.js';
import { getFlag, isYes } from '../lib/settings.js';
import { DAY_MS } from '../lib/dates.js';

export const CAPI = { MAX_PER_RUN: 50, MAX_AGE_DAYS: 7 };
const sha = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');
const low = (s) => String(s ?? '').trim().toLowerCase();
const COUNTRY_ISO = Object.fromEntries(Object.entries(ISO_COUNTRY).map(([iso, name]) => [name.toLowerCase(), iso.toLowerCase()]));

export const eventIdFor = (email, tag) => `${brand().capi.eventIdPrefix}${sha(`${low(email)}|${low(tag)}`).slice(0, 32)}`;

/** Builds the events that are due. Returns { events, skipped }: never personal data in the summary. */
export async function capiCollect({ now = new Date(), db = { query: q } } = {}) {
  const b = brand();
  const since = new Date(b.capi.since);
  const weekAgo = +now - CAPI.MAX_AGE_DAYS * DAY_MS + 3600e3;
  const done = new Set((await db.query('select event_id from capi_sends')).rows.map((r) => r.event_id));
  const rows = (await db.query(`select id, ts, name, email, phone, phone_cc, tag, ip, city, country, utm_source, utm_content, landing_page, page, placement
    from lead_events where ts >= $1 order by id`, [since])).rows;
  const events = []; const seen = new Set();
  const skipped = { home: 0, unverified: 0, notMeta: 0, otherTag: 0, old: 0, sent: 0, noEmail: 0 };
  const home = low(b.home.country);
  for (const r of rows) {
    const t = +r.ts;
    if (!/facebook|instagram|^fb$|^ig$/.test(low(r.utm_source))) { skipped.notMeta++; continue; }
    const tag = low(r.tag); const page = low(r.page);
    if (!tag || /-unverified$/.test(tag) || page === 'meta-instant-form') { skipped.unverified++; continue; }
    // Only the sign-ups the ads optimise for. People who came from an instant form's thank-you page are already form leads.
    if (!b.capiConfirmedRe.test(tag) || low(r.utm_content) === 'leadform_thanks') { skipped.otherTag++; continue; }
    const country = low(r.country);
    if (country === home) { skipped.home++; continue; }                  // the browser pixel already counts the home country
    if (t < weekAgo) { skipped.old++; continue; }                         // the API refuses events older than 7 days
    const email = low(r.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { skipped.noEmail++; continue; }
    const id = eventIdFor(email, tag);
    if (done.has(id) || seen.has(id)) { skipped.sent++; continue; }
    seen.add(id);
    const cc = String(r.phone_cc || '').replace(/\D/g, '');
    let ph = String(r.phone || '').replace(/\D/g, '');
    if (ph && cc && ph.indexOf(cc) !== 0) ph = cc + ph;
    const first = low(String(r.name || '').split(/\s+/)[0]);
    const city = low(r.city).replace(/[^a-z]/g, '');
    const iso = COUNTRY_ISO[country] || '';
    const ud = { em: [sha(email)], external_id: [sha(email)] };
    if (ph.length >= 8) ud.ph = [sha(ph)];
    if (first) ud.fn = [sha(first)];
    if (city) ud.ct = [sha(city)];
    if (iso) ud.country = [sha(iso)];
    if (String(r.ip || '').trim()) ud.client_ip_address = String(r.ip).trim();
    const landing = String(r.landing_page || r.page || '/').trim();
    events.push({
      meta: { id, tag, country, content: String(r.utm_content || '') },
      event: {
        event_name: 'Lead', event_time: Math.floor(t / 1000), event_id: id, action_source: 'website',
        event_source_url: /^https?:/.test(landing) ? landing : b.siteUrl.replace(/\/$/, '') + (landing.startsWith('/') ? landing : `/${landing}`),
        user_data: ud,
        custom_data: { content_name: tag, content_category: String(r.placement || ''), lead_source: 'server_confirmed' },
      },
    });
  }
  return { events, skipped };
}

/** Sends what is due (max 50 per run). Marked sent only on success, so an outage is retried next run. */
export async function capiRun({ now = new Date() } = {}) {
  return withLock('capi', async (c) => {
    const got = await capiCollect({ now, db: c });
    const list = got.events.slice(0, CAPI.MAX_PER_RUN);
    if (!list.length) return { sent: 0, due: 0 };
    const test = env().META_CAPI_TEST_CODE;
    const res = await capiClient.send(list.map((x) => x.event), test);
    if (res.code < 300) {
      for (const x of list) {
        await c.query(`insert into capi_sends (event_id, sent_at, tag, country, utm_content, status, response) values ($1,$2,$3,$4,$5,$6,$7) on conflict (event_id) do nothing`,
          [x.meta.id, now, x.meta.tag, x.meta.country, x.meta.content, `${test ? 'sent (test)' : 'sent'}${capiClient.name === 'mock' ? ' · mock' : ''}`, res.text]);
      }
    }
    return { due: got.events.length, sent: res.code < 300 ? list.length : 0, http: res.code };
  });
}

/** Every 5 minutes: only when capi_go = yes and before the campaign end date. */
export async function capiTick({ now = new Date() } = {}) {
  if (+now > +new Date(brand().capi.until)) return { skipped: 'campaign over' };
  if (!isYes(await getFlag('capi_go'))) return { skipped: 'capi_go is not yes' };
  return capiRun({ now });
}

/** DRY RUN: counts by country · tag and skip reasons. */
export async function capiPreview({ now = new Date() } = {}) {
  const got = await capiCollect({ now });
  const by = {};
  for (const x of got.events) { const k = `${x.meta.country} · ${x.meta.tag}`; by[k] = (by[k] || 0) + 1; }
  return { toSend: got.events.length, byCountryTag: by, skipped: got.skipped, client: capiClient.name, sending: isYes(await getFlag('capi_go')) ? 'ON' : 'OFF',
    window: { since: brand().capi.since, until: brand().capi.until } };
}
