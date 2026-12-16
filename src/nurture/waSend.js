// WhatsApp nurture sends (nurtWaSendTemplate_): one template to every row of its segment that has no stamp yet.
// DRY RUN (counts only) unless the wa_go flag is yes. Webinar templates skip earlier attendees. Each send goes
// through the central caps (STOP, customers, marketing never to +1, 09:30-21:00, 1 marketing / 20 h).
import { getPool, q } from '../db/pool.js';
import { brand } from '../config/brand.js';
import { getFlag, isYes } from '../lib/settings.js';
import { sendWhatsApp } from '../providers/whatsapp.js';
import { render } from '../lib/text.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const imageUrl = (img) => (!img ? undefined : /^https?:/.test(img) ? img : `${brand().siteUrl.replace(/\/$/, '')}${img}`);

export function templateDef(name) {
  const t = brand().waTemplates[name];
  if (!t) throw Object.assign(new Error(`unknown WhatsApp template ${name}`), { status: 400 });
  return t;
}

export async function waSendTemplate(name, { now = new Date(), pacingMs = 250, live } = {}) {
  const t = templateDef(name);
  const go = live ?? isYes(await getFlag('wa_go'));
  const client = await getPool().connect();
  const out = { template: name, live: go, sent: 0, would: 0, failed: 0, skipped: 0, deferred: 0 };
  try {
    if (!(await client.query('select pg_try_advisory_lock(hashtext($1)) as ok', [`wa-nurture:${name}`])).rows[0].ok) return { ...out, skippedRun: 'locked' };
    try {
      const list = (await client.query(`select * from wa_audience where segment = $1 and skip = '' and not (stamps ? $2) order by wa_number`, [t.segment, name])).rows;
      for (const r of list) {
        if (t.webinar && r.attended) continue;
        if (!go) { out.would++; continue; }
        const res = await sendWhatsApp({ to: r.wa_number, template: name, category: t.category, lang: t.lang, params: [r.first_name || 'there'],
          image: imageUrl(t.image), copyCode: t.copyCode, text: render(t.text.replace(/\{\{1\}\}/g, '{{first}}'), { first: r.first_name || 'there' }),
          name: r.first_name, templateKey: `wa:${name}`, journey: 'nurture:wa', campaign: `wa:${name}`, now, mode: 'api' }, client);
        if (res.status === 'deferred') { out.deferred++; continue; }        // stays unstamped: the next run tries again
        const stamp = `${now.toISOString().slice(0, 16)} ${res.status} ${String(res.detail || '').slice(0, 120)}`;
        await client.query(`update wa_audience set stamps = stamps || jsonb_build_object($2::text, $3::text) where wa_number = $1`, [r.wa_number, name, stamp]);
        if (res.status === 'sent') out.sent++; else if (res.status === 'failed') out.failed++; else out.skipped++;
        if (pacingMs) await sleep(pacingMs);                               // stay well under Cloud API throughput limits
      }
    } finally {
      await client.query('select pg_advisory_unlock(hashtext($1))', [`wa-nurture:${name}`]);
    }
  } finally {
    client.release();
  }
  return out;
}

/** Template test: goes to the configured test number only (nurtureWaTemplateTest). */
export async function waTemplateTest(name) {
  const t = templateDef(name);
  const to = brand().testWhatsApp;
  return sendWhatsApp({ to, template: name, category: 'UTILITY', lang: t.lang, params: ['Tester'], image: imageUrl(t.image), copyCode: t.copyCode,
    templateKey: `wa-test:${name}`, journey: 'test', campaign: 'test', mode: 'api', name: 'Tester' });
}

/** Counts per template for the WhatsApp page. */
export async function waTemplateSummary() {
  const b = brand();
  const out = [];
  for (const [name, t] of Object.entries(b.waTemplates)) {
    const r = (await q(`select
        count(*) filter (where segment = $1 and skip = '' and not (stamps ? $2) and not ($3 and attended <> ''))::int as pending,
        count(*) filter (where stamps ->> $2 like '% sent %')::int as sent,
        count(*) filter (where stamps ? $2 and stamps ->> $2 not like '% sent %')::int as not_sent
      from wa_audience`, [t.segment, name, t.webinar])).rows[0];
    out.push({ template: name, segment: t.segment, category: t.category, webinar: t.webinar, ...r, text: t.text });
  }
  return out;
}
