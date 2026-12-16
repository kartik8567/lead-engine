// Nurture audience (nurtureBuildAudience): one row per valid email from the follow-ups, with the reason when the
// person must not get the campaign. Rebuilt when older than an hour, before a tick sends anything.
import { tx } from '../db/pool.js';
import { brand } from '../config/brand.js';
import { EMAIL_RE } from '../lib/identity.js';
import { firstName } from '../lib/text.js';
import { regionFor } from './schedule.js';

export const SKIP_STATUS = { unverified: 'never verified the OTP', stopped: 'said STOP', opted_out: 'said STOP', converted: 'customer' };

export async function buildAudience({ now = new Date() } = {}) {
  const b = brand();
  return tx(async (c) => {
    const skip = {};
    for (const e of b.teamEmails) skip[e.toLowerCase()] = 'team';
    for (const e of b.testInbox) skip[e.toLowerCase()] = 'test inbox';
    for (const r of (await c.query('select email from customers')).rows) skip[r.email] = 'customer';
    const attended = {};
    for (const r of (await c.query(`select lower(a.email) as email, coalesce(w.name, 'a webinar') as w from webinar_attendees a left join webinars w on w.id = a.webinar_id where a.email <> ''`)).rows) attended[r.email] = r.w;
    const fu = (await c.query('select name, email, country, tag, status, converted_at, course_code from followups order by enrolled, lead_id')).rows;
    const seen = new Map();
    for (const r of fu) {
      const email = String(r.email || '').trim().toLowerCase();
      if (!EMAIL_RE.test(email)) continue;
      const why = skip[email] || SKIP_STATUS[String(r.status || '').trim()] || (r.converted_at ? 'customer' : '');
      if (seen.has(email)) { const s = seen.get(email); if (!why && s.why) s.why = ''; continue; }   // one row per email
      seen.set(email, { email, first: firstName(r.name), country: r.country || '', tag: r.tag || '', why, course: String(r.course_code || '').trim().toUpperCase() });
    }
    await c.query('delete from nurture_audience');
    const rows = [...seen.values()];
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500); const params = []; const tuples = [];
      for (const x of chunk) {
        const course = b.courseByCode[x.course] || b.courseByCode[b.mainCourse.toUpperCase()];
        const vals = [x.email, x.first, x.country, regionFor(x.country), x.tag, !x.why, x.why, attended[x.email] || '', x.course, course.short, now];
        tuples.push(`(${vals.map((v) => { params.push(v); return `$${params.length}`; }).join(',')})`);
      }
      await c.query(`insert into nurture_audience (email, first_name, country, region, tag, send, skip_reason, attended, course_code, emails_promote, built_at) values ${tuples.join(',')}`, params);
    }
    // bounced / unsubscribed people stay visible with the reason (bgMarkAudiences_)
    await c.query(`update nurture_audience a set send = false, skip_reason = case s.reason when 'unsubscribed' then 'unsubscribed' else 'bounced' end
      from email_suppressions s where s.email = a.email and a.send`);
    await c.query(`insert into settings (key, value, updated_by) values ('nurture_audience_at', $1, 'nurture') on conflict (key) do update set value = excluded.value, updated_at = now()`, [String(+now)]);
    const yes = rows.filter((x) => !x.why).length;
    return { total: rows.length, send: yes, attendedSkipW: rows.filter((x) => !x.why && attended[x.email]).length };
  });
}
