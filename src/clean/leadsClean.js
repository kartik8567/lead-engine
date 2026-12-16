// LeadsClean (LeadsClean.gs, lcBuild_): rebuilds leads_clean, people, call_queue and the lead dashboard from the
// raw log every 15 minutes. The raw log itself is never touched.
//
//  leads_clean  one row per person per action. Action = tag without "-unverified" (+ course for 1:1 bookings,
//               + session date for dated webinar series). A verified row hides the "-unverified" rows of the same
//               action; only-unverified actions stay as "code not entered". The same action again within 14 days is
//               one row with first/last time and "times".
//  people       one row per person: same email OR same phone (last 10 digits) = same person. Highest stage wins.
//  call_queue   people a human must call: phone-only chatbot / WhatsApp leads, and people who started a sign-up but
//               never entered the code (last 30 days).
import { createHash } from 'node:crypto';
import { getPool } from '../db/pool.js';
import { brand } from '../config/brand.js';
import { formatLocal, zonedTime, localParts, DAY_MS } from '../lib/dates.js';
import { teamDomainRe } from '../lib/identity.js';

export const LC = { REPEAT_DAYS: 14, CALL_DAYS: 30 };
export const LC_STAGE = { 7: 'Bought', 6: 'Attended a webinar', 5: 'Booked a 1:1 call', 4: 'Registered for a webinar',
  3: 'Engaged (quiz / syllabus / chat)', 1: 'Started, code not entered' };

const low = (v) => String(v ?? '').trim().toLowerCase();
const d10 = (v) => { const d = String(v ?? '').replace(/\D/g, ''); return d.length >= 8 ? d.slice(-10) : ''; };
export const isJunkEmail = (e) => Boolean(e) && (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(e) || /\.con$|@gnail\.|@gmial\.|@(meta|example|dhdh)\.com$|^abc@/.test(e));

/** lcAction_: what the person did, as a stable key + the label the team reads + its kind. */
export function actionOf(base, code) {
  const c = String(code || '').toUpperCase();
  const labels = brand().actionLabels;
  if (base === 'book-demo') return { key: `book-demo|${c}`, label: `Booked a 1:1 call${c ? ` (${c})` : ''}`, kind: 'demo' };
  if (/^webinar-/.test(base)) return { key: base, label: labels[base] || `Webinar sign-up (${base.replace(/^webinar-/, '')})`, kind: 'webinar' };
  if (base === 'quiz-finder') return { key: base, label: 'Course quiz', kind: 'engaged' };
  if (/^syllabus-/.test(base)) return { key: base, label: `Syllabus download (${base.replace(/^syllabus-/, '').toUpperCase()})`, kind: 'engaged' };
  if (/^chatbot/.test(base)) return { key: 'chatbot', label: 'Website chatbot', kind: 'chat' };
  if (base === 'whatsapp-direct') return { key: base, label: 'WhatsApp message', kind: 'chat' };
  if (/^popup-/.test(base)) return { key: base, label: `Website popup (${base.replace(/^popup-/, '')})`, kind: 'engaged' };
  return { key: base || 'other', label: base === 'enquiry' ? 'Enquiry form' : base || 'Other', kind: 'engaged' };
}

/** Name used for matching attendee lists (wiNorm_). */
const norm = (s) => low(s).replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
const red = (n) => n.split(' ').filter((w) => w.length > 1).join(' ');

async function loadInputs(c, now) {
  const b = brand();
  // One query at a time: c is a transaction client (a snapshot), which runs a single query at a time.
  const all = async (list) => { const out = []; for (const sql of list) out.push(await c.query(sql)); return out; };
  const [s1, fu, supp, stops, att, keep, cust, webinars] = await all([
    `select id, ts, name, email, phone, phone_cc, tag, course, course_code, city, country, utm_source, first_source, utm_campaign
             from lead_events order by ts, id`,
    'select email, status, converted_at from followups order by enrolled, lead_id',
    'select email from email_suppressions',
    'select phone10, emails from stop_requests',
    'select a.email, a.name from webinar_attendees a',
    'select email from attendance_keep_out',
    'select email from customers',
    'select tag_match, starts_at from webinars order by starts_at',
  ]);
  const team = new Set(b.teamEmails.map(low));
  const domRe = teamDomainRe();
  const students = new Set(cust.rows.map((r) => low(r.email)));
  const stopE = new Set(); const stopP = new Set();
  for (const r of stops.rows) { if (d10(r.phone10)) stopP.add(d10(r.phone10)); for (const e of String(r.emails).split(/[;,\s]+/)) if (/@/.test(e)) stopE.add(low(e)); }
  const fstat = {};
  for (const r of fu.rows) {
    const e = low(r.email); if (!e) continue;
    const st = low(r.status);
    fstat[e] = st;
    if (r.converted_at) students.add(e);
    // "said STOP": the original matched /stop/ (status 'stopped'); the engine's own 'opted_out' is a STOP too
    if (/stop/.test(st) || st === 'opted_out') stopE.add(e);
  }
  const attE = new Set(att.rows.filter((r) => /@/.test(r.email)).map((r) => low(r.email)));
  const attNames = [...new Set(att.rows.map((r) => norm(r.name)).filter(Boolean))];
  const dated = new Set(b.datedWebinarTags);
  const datedSessions = {};
  for (const w of webinars.rows) {
    for (const t of String(w.tag_match).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
      if (dated.has(t)) (datedSessions[t] = datedSessions[t] || []).push(new Date(w.starts_at));
    }
  }
  const past = webinars.rows.map((w) => +new Date(w.starts_at)).filter((t) => t < +now);
  return {
    s1: s1.rows, team, domRe, students, supp: new Set(supp.rows.map((r) => low(r.email))), stopE, stopP, fstat, attE, attNames,
    keep: new Set(keep.rows.map((r) => low(r.email))), datedSessions, lastPastWebinar: past.length ? Math.max(...past) : 0,
  };
}

/** Pure part of the rebuild (no I/O): everything the four tables need. Exported for tests. */
export function buildClean(inp, now = new Date()) {
  const b = brand();
  const tz = b.timezone;
  const isTest = (e, n) => inp.team.has(e) || /\btest\b/i.test(n) || inp.domRe.test(e);
  const q = { raw: inp.s1.length, blank: 0, team: 0, junk: 0, repeats: 0, unvDropped: 0, unvKept: 0, mergedPhone: 0, phoneOnly: 0 };
  const recs = [];
  for (const r of inp.s1) {
    const email = low(r.email); const phone = d10(r.phone); const name = String(r.name || '').trim(); const tag = low(r.tag);
    if (!email && !phone) { q.blank++; continue; }
    if (isTest(email, name)) { q.team++; continue; }
    if (email && isJunkEmail(email) && !phone) { q.junk++; continue; }
    const t = new Date(r.ts);
    if (Number.isNaN(+t)) { q.blank++; continue; }
    const unv = /-unverified$/.test(tag);
    recs.push({ i: r.id, email: isJunkEmail(email) ? '' : email, badEmail: isJunkEmail(email) ? email : '', phone,
      cc: String(r.phone_cc || '').replace(/\D/g, ''), name, t, unv, base: tag.replace(/-unverified$/, ''),
      code: String(r.course_code || '').trim(), course: String(r.course || '').trim(), city: r.city || '', country: r.country || '',
      src: r.utm_source || r.first_source || '', camp: r.utm_campaign || '' });
  }

  // people: union by email and by phone
  const par = {};
  const find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  const uni = (a, c) => { a = find(a); c = find(c); if (a !== c) par[c] = a; };
  for (const r of recs) {
    const ks = [];
    if (r.email) ks.push(`e:${r.email}`);
    if (r.phone) ks.push(`p:${r.phone}`);
    if (!ks.length) ks.push(`row:${r.i}`);
    for (const k of ks) if (!(k in par)) par[k] = k;
    for (let k = 1; k < ks.length; k++) uni(ks[0], ks[k]);
    r.k0 = ks[0]; r.keys = ks;
  }
  const groups = new Map();
  for (const r of recs) { const g = find(r.k0); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(r); }

  // dated webinar series: sign-ups for different sessions stay separate rows (evKey)
  const evKey = (a, r) => {
    const list = inp.datedSessions[a.key];
    if (!list) return '';
    const nx = list.find((d) => { const p = localParts(d, tz); return +zonedTime(p.year, p.month, p.day, 23, 59, 0, tz) >= +r.t; });
    return nx ? formatLocal(nx, tz, 'yyyy-MM-dd') : '';
  };
  const attMulti = inp.attNames.filter((n) => red(n).split(' ').length >= 2).map(red);
  const attSingle = new Set(inp.attNames.filter((n) => red(n).split(' ').length < 2).map((n) => red(n) || n));
  const homeRe = new RegExp(b.home.country, 'i');

  const clean = []; const people = [];
  for (const rsRaw of groups.values()) {
    const rs = rsRaw.sort((a, c) => a.t - c.t || a.i - c.i);
    const keys = [...new Set(rs.flatMap((r) => r.keys))].sort();
    const id = `P${createHash('sha256').update(rs[0].k0).digest('hex').slice(0, 8).toUpperCase()}`;
    const emails = [...new Set(rs.map((r) => r.email).filter(Boolean))];
    if (emails.length > 1) q.mergedPhone++;
    const phoneR = [...rs].reverse().find((r) => r.phone) || {};
    const nameR = [...rs].reverse().find((r) => r.name && !/^\d+$/.test(r.name)) || rs[rs.length - 1];
    const acts = {};
    for (const r of rs) {
      const a = actionOf(r.base, r.code);
      const ev = evKey(a, r); const k = `${a.key}|${ev}`;
      const list = acts[k] = acts[k] || [];
      let slot = ev ? list[0] : list.find((sl) => r.t - sl.last <= LC.REPEAT_DAYS * DAY_MS);
      if (!slot) { slot = { a, ev, first: r.t, last: r.t, ver: 0, unv: 0, code: r.code, course: r.course, src: r.src, camp: r.camp }; list.push(slot); }
      else slot.last = r.t;
      if (r.unv) slot.unv++; else slot.ver++;
      if (!slot.course && r.course) slot.course = r.course;
    }
    const slots = Object.values(acts).flat();
    for (const sl of slots) {
      if (sl.ver) { q.unvDropped += sl.unv; q.repeats += Math.max(0, sl.ver - 1); } else { q.unvKept += sl.unv; q.repeats += Math.max(0, sl.unv - 1); }
    }
    const email = emails[emails.length - 1] || '';
    const allE = emails.concat(rs.map((r) => r.badEmail).filter(Boolean));
    // stage
    const nm = red(norm(nameR.name || ''));
    const pastReg = rs.some((r) => /^webinar-/.test(r.base) && inp.lastPastWebinar && +r.t < inp.lastPastWebinar);
    const attended = !emails.some((e) => inp.keep.has(e)) && (emails.some((e) => inp.attE.has(e)) ||
      (nm && (attMulti.some((a) => nm === a || nm.startsWith(`${a} `)) || (pastReg && attSingle.has(nm.split(' ')[0])))));
    const bought = emails.some((e) => inp.students.has(e));
    const v = (sl) => sl.ver > 0;
    let rank = 1;
    if (slots.some(v)) rank = 3;
    if (slots.some((sl) => v(sl) && sl.a.kind === 'webinar')) rank = 4;
    if (slots.some((sl) => v(sl) && sl.a.kind === 'demo')) rank = 5;
    if (attended) rank = 6;
    if (bought) rank = 7;
    const dnc = emails.some((e) => inp.stopE.has(e)) || (phoneR.phone && inp.stopP.has(phoneR.phone)) ? 'said STOP'
      : emails.some((e) => inp.supp.has(e)) ? 'unsubscribed / bounced' : '';
    const phoneOnly = !email;
    if (phoneOnly) q.phoneOnly++;
    // call queue
    let call = ''; let prio = 9;
    const last = rs[rs.length - 1]; const first = rs[0];
    if (rank < 7 && !dnc && phoneR.phone) {
      if (phoneOnly && slots.some((sl) => sl.a.kind === 'chat')) { call = 'Chatbot / WhatsApp lead with no email: no automated email reaches them'; prio = 1; }
      else if (rank === 1 && now - last.t < LC.CALL_DAYS * DAY_MS) {
        const s0 = [...slots].sort((a, c) => c.last - a.last)[0];
        call = `Started "${s0.a.label}" but never entered the email code`;
        prio = s0.a.kind === 'demo' ? 1 : s0.a.kind === 'webinar' ? 2 : 3;
      } else if (phoneOnly) { call = 'No email on file: only a phone number'; prio = 3; }
    }
    const cc = phoneR.cc || (homeRe.test(phoneR.country || nameR.country || '') ? b.home.dialCode : '');
    const phoneDisp = phoneR.phone ? `${cc ? `+${cc} ` : ''}${phoneR.phone}` : '';
    const wa = phoneR.phone ? `https://wa.me/${cc && !String(phoneR.phone).startsWith(cc) ? cc : ''}${phoneR.phone}` : '';
    const country = last.country || first.country;
    const city = last.city || first.city;
    for (const sl of [...slots].sort((a, c) => a.first - c.first)) {
      clean.push({ person_id: id, name: nameR.name, email, phone: phoneDisp, country, action: sl.a.label + (sl.ev ? ` · ${sl.ev}` : ''),
        status: sl.ver ? 'verified' : 'code not entered', first_at: sl.first, last_at: sl.last, times: sl.ver || sl.unv, course_code: sl.code,
        course: sl.course, city, source: sl.src, campaign: sl.camp });
    }
    people.push({
      id, rank, call, prio, first: first.t, last: last.t, slots,
      row: { person_id: id, name: nameR.name, email, other_emails: allE.filter((e) => e !== email).join(', '), phone: phoneDisp, whatsapp: wa,
        city, country, stage: LC_STAGE[rank], stage_rank: rank, actions: [...new Set(slots.map((sl) => sl.a.label))].join(' · '),
        action_count: slots.length, first_seen: first.t, last_seen: last.t, submissions: rs.length, verified: slots.some(v) ? 'yes' : 'no',
        course_codes: [...new Set(slots.map((sl) => sl.code).filter(Boolean))].join(', '), do_not_contact: dnc,
        followup_status: inp.fstat[email] || '', call_reason: call, identity_keys: keys },
    });
  }

  // dashboard
  const byStage = [7, 6, 5, 4, 3, 1].map((k) => {
    const ps = people.filter((p) => p.rank === k);
    return { stage: LC_STAGE[k], rank: k, people: ps.length, new7: ps.filter((p) => now - p.first < 7 * DAY_MS).length,
      new30: ps.filter((p) => now - p.first < 30 * DAY_MS).length, dnc: ps.filter((p) => p.row.do_not_contact).length };
  });
  const total = { people: people.length, new7: people.filter((p) => now - p.first < 7 * DAY_MS).length,
    new30: people.filter((p) => now - p.first < 30 * DAY_MS).length, dnc: people.filter((p) => p.row.do_not_contact).length };
  const actAgg = {};
  for (const p of people) {
    for (const sl of p.slots) {
      const o = actAgg[sl.a.label] = actAgg[sl.a.label] || { ver: new Set(), unv: new Set(), d7: new Set() };
      (sl.ver ? o.ver : o.unv).add(p.id);
      if (now - sl.last < 7 * DAY_MS) o.d7.add(p.id);
    }
  }
  const byAction = Object.entries(actAgg).map(([action, o]) => ({ action, verified: o.ver.size,
    unverifiedOnly: [...o.unv].filter((x) => !o.ver.has(x)).length, active7: o.d7.size }))
    .sort((a, c) => c.verified + c.unverifiedOnly - a.verified - a.unverifiedOnly);
  const cq = people.filter((p) => p.call).sort((a, c) => a.prio - c.prio || c.last - a.last);
  const quality = [
    ['Rows in the raw log (untouched)', q.raw, 'Every form submission ever, including repeats and unverified starts'],
    ['Clean action rows (leads_clean)', clean.length, 'One row per person per action'],
    ['People (people tab)', people.length, 'Same email or same phone = one person'],
    ['Unverified rows hidden', q.unvDropped, 'The person entered the code later, so the verified row is kept'],
    ['Unverified rows kept', q.unvKept, 'Never verified: kept so the team can call them'],
    ['Repeat submissions merged', q.repeats, `Same action again within ${LC.REPEAT_DAYS} days (see "times")`],
    ['People merged by phone', q.mergedPhone, 'Two different emails, same phone (typos, work + personal)'],
    ['Phone-only people', q.phoneOnly, 'Chatbot / WhatsApp leads with no email'],
    ['Team / test rows left out', q.team, ''],
    ['Junk email rows left out', q.junk, 'No phone either'],
    ['Blank rows left out', q.blank, ''],
    ['In call queue', cq.length, 'See the call queue'],
  ];
  const callQueue = cq.map((p) => ({ priority: p.prio, reason: p.call, name: p.row.name, phone: p.row.phone, whatsapp: p.row.whatsapp,
    email: p.row.email, stage: p.row.stage, actions: p.row.actions, last_seen: p.row.last_seen, country: p.row.country, person_id: p.id }));
  clean.sort((a, c) => c.last_at - a.last_at);
  people.sort((a, c) => c.last - a.last);
  return { clean, people: people.map((p) => p.row), callQueue, dashboard: { byStage, total, byAction }, quality, q };
}

async function insertMany(c, table, cols, list) {
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const params = []; const tuples = [];
    for (const r of chunk) {
      tuples.push(`(${cols.map((col) => { params.push(r[col] ?? null); return `$${params.length}`; }).join(', ')})`);
    }
    await c.query(`insert into ${table} (${cols.join(', ')}) values ${tuples.join(', ')}`, params);
  }
}

const CLEAN_COLS = ['person_id', 'name', 'email', 'phone', 'country', 'action', 'status', 'first_at', 'last_at', 'times', 'course_code', 'course', 'city', 'source', 'campaign'];
const PEOPLE_COLS = ['person_id', 'name', 'email', 'other_emails', 'phone', 'whatsapp', 'city', 'country', 'stage', 'stage_rank', 'actions', 'action_count',
  'first_seen', 'last_seen', 'submissions', 'verified', 'course_codes', 'do_not_contact', 'followup_status', 'call_reason', 'identity_keys'];
const CQ_COLS = ['priority', 'reason', 'name', 'phone', 'whatsapp', 'email', 'stage', 'actions', 'last_seen', 'country', 'person_id'];

/** Rebuild. dry = compute and return the summary without writing (lcPreview). */
export async function rebuildClean({ now = new Date(), dry = false } = {}) {
  const t0 = Date.now();
  const client = await getPool().connect();
  try {
    if (!(await client.query('select pg_try_advisory_lock(hashtext($1)) as ok', ['leads-clean'])).rows[0].ok) return { skipped: 'locked' };
    try {
      const inp = await loadInputs(client, now);
      const out = buildClean(inp, now);
      const log = `raw ${out.q.raw} → clean ${out.clean.length} rows, ${out.people.length} people · unverified hidden ${out.q.unvDropped}, kept ${out.q.unvKept} · repeats ${out.q.repeats} · merged by phone ${out.q.mergedPhone} · phone-only ${out.q.phoneOnly} · call queue ${out.callQueue.length}`;
      if (dry) return { log, dashboard: out.dashboard, quality: out.quality };
      await client.query('begin');
      try {
        // readers keep seeing the previous snapshot until this commits
        await client.query('delete from leads_clean');
        await client.query('delete from people');
        await client.query('delete from call_queue');
        await insertMany(client, 'leads_clean', CLEAN_COLS, out.clean);
        await insertMany(client, 'people', PEOPLE_COLS, out.people);
        await insertMany(client, 'call_queue', CQ_COLS, out.callQueue);
        await client.query('insert into clean_runs (took_ms, dashboard, quality) values ($1, $2, $3)', [Date.now() - t0, out.dashboard, JSON.stringify(out.quality)]);
        await client.query('delete from clean_runs where id not in (select id from clean_runs order by id desc limit 200)');
        await client.query('commit');
      } catch (err) { await client.query('rollback'); throw err; }
      return { log, tookMs: Date.now() - t0 };
    } finally {
      await client.query('select pg_advisory_unlock(hashtext($1))', ['leads-clean']);
    }
  } finally {
    client.release();
  }
}
