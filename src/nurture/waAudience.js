// WhatsApp nurture list (nurtureWaBuildLists): one row per WhatsApp number with its segment.
//   home           home-country number (dial code + cc match)      -> marketing templates
//   us_registrant  +1 number that registered for a dated webinar    -> utility templates only
//   us_other       +1 number, no registration                       -> email only
//   other          everyone else                                    -> email only
// Customers / team / test inbox / STOP are skipped; earlier-webinar attendees skip webinar templates.
// Send stamps survive a rebuild.
import { tx } from '../db/pool.js';
import { brand } from '../config/brand.js';
import { firstName } from '../lib/text.js';
import { SKIP_STATUS } from './audience.js';

export async function buildWaAudience({ now = new Date() } = {}) {
  const b = brand();
  const home = b.home.dialCode;
  const datedRe = new RegExp(`^(${b.datedWebinarTags.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') || '$^'})`);
  return tx(async (c) => {
    const skipMap = {};
    for (const e of b.teamEmails) skipMap[e.toLowerCase()] = 'team';
    for (const e of b.testInbox) skipMap[e.toLowerCase()] = 'test inbox';
    for (const r of (await c.query('select email from customers')).rows) skipMap[r.email] = 'customer';
    const attended = {};
    for (const r of (await c.query(`select lower(a.email) as email, coalesce(w.name, 'a webinar') as w from webinar_attendees a left join webinars w on w.id = a.webinar_id where a.email <> ''`)).rows) attended[r.email] = r.w;
    const old = Object.fromEntries((await c.query('select wa_number, stamps from wa_audience')).rows.map((r) => [r.wa_number, r.stamps]));
    const fu = (await c.query('select name, email, cc, wa_number, country, tag, status, converted_at from followups order by enrolled, lead_id')).rows;
    const seen = new Map();
    for (const r of fu) {
      const wa = String(r.wa_number || '').replace(/\D/g, '');
      if (wa.length < 11) continue;
      const email = String(r.email || '').trim().toLowerCase();
      const cc = String(r.cc || '');
      const tag = String(r.tag || '');
      const country = String(r.country || '');
      const isUs = wa.startsWith('1') && cc === '1';
      const isHome = wa.startsWith(home) && cc === home;
      const segment = isHome ? 'home' : isUs ? (datedRe.test(tag) ? 'us_registrant' : 'us_other') : 'other';
      let skip = skipMap[email] || SKIP_STATUS[String(r.status || '')] || (r.converted_at ? 'customer' : '');
      // Forms default to the home code, so a foreign number can end up saved as home code + 10 digits.
      if (!skip && segment === 'home' && !b.homeMobileRe.test(wa)) skip = `check number: not a valid ${b.home.country} mobile`;
      if (!skip && segment === 'home' && country && country !== b.home.country) skip = `check number: +${home} but form came from ${country}`;
      if (seen.has(wa)) {   // same number twice: keep the best segment
        const s = seen.get(wa);
        if (segment === 'us_registrant') s.segment = segment;
        if (!skip && s.skip === SKIP_STATUS.unverified) s.skip = '';
        continue;
      }
      seen.set(wa, { wa, first: firstName(r.name), email, cc, country, tag, segment, skip, attended: attended[email] || '' });
    }
    await c.query('delete from wa_audience');
    const rows = [...seen.values()];
    for (let i = 0; i < rows.length; i += 500) {
      const params = []; const tuples = [];
      for (const x of rows.slice(i, i + 500)) {
        const vals = [x.wa, x.first, x.email, x.cc, x.country, x.tag, x.segment, x.skip, x.attended, JSON.stringify(old[x.wa] || {}), now];
        tuples.push(`(${vals.map((v) => { params.push(v); return `$${params.length}`; }).join(',')})`);
      }
      await c.query(`insert into wa_audience (wa_number, first_name, email, cc, country, tag, segment, skip, attended, stamps, built_at) values ${tuples.join(',')}`, params);
    }
    const count = (s) => rows.filter((x) => x.segment === s && !x.skip).length;
    return { home: count('home'), us_registrant: count('us_registrant'), us_other: count('us_other'), other: count('other'), total: rows.length };
  });
}
