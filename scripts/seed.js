// Demo seed: reference data, three users, and ~45 days of synthetic lead traffic pushed through the REAL pipeline
// (staging -> sync rules -> raw log -> engine -> drips -> nurture -> suppression -> LeadsClean), with the clock
// moved forward in 2-hour steps so every table and dashboard looks like a system that has been running for weeks.
// Real-world mess on purpose: duplicates, +91 / 0-prefixed / bare phones, started-but-never-verified sign-ups,
// typo emails, team/test rows, bounces, STOP replies, unsubscribes, replies, webinar attendees, customers.
// Every name, address and number is synthetic: emails use reserved .example / .test domains, phones use
// fictional ranges (US 555-01xx, UK 07700 900xxx). Usage: node scripts/seed.js [--if-empty] [--days 45]
import { loadEnv } from '../src/config/env.js';
import { brand } from '../src/config/brand.js';
import { logger } from '../src/lib/logger.js';
import { q, tx, closePool } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { createUser } from '../src/http/auth.js';
import { useTransport } from '../src/providers/mailer.js';
import { appendLeadEvent } from '../src/ingest/rawlog.js';
import { stageSubmission, syncSources } from '../src/ingest/sync.js';
import { importCsv } from '../src/ingest/csv.js';
import { ingestNewEvents } from '../src/engine/enrol.js';
import { processDue } from '../src/engine/drip.js';
import { handleInbound } from '../src/engine/inbound.js';
import { rebuildClean } from '../src/clean/leadsClean.js';
import { bounceSweep } from '../src/suppression/bounces.js';
import { stopRequestsTick } from '../src/suppression/stopRequests.js';
import { nurtureTick } from '../src/nurture/tick.js';
import { buildAudience } from '../src/nurture/audience.js';
import { buildWaAudience } from '../src/nurture/waAudience.js';
import { waSendTemplate } from '../src/nurture/waSend.js';
import { capiRun } from '../src/capi/capi.js';
import { crmPush } from '../src/crm/push.js';
import { unsubscribe } from '../src/tracking/events.js';
import { rescue } from '../src/jobs/leadGuard.js';
import { formatLocal, localParts } from '../src/lib/dates.js';
import { SEQUENCES, webinarsFor, nurtureEmails, localAt } from './seed-data.js';

const args = process.argv.slice(2);
const IF_EMPTY = args.includes('--if-empty');
const DAYS = Number(args[args.indexOf('--days') + 1]) || 45;
const STEP_H = 2;
const HOUR = 3600e3; const DAY = 24 * HOUR;

// ---------------------------------------------------------------- deterministic randomness
let seed = 20261216;
const rnd = () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const chance = (p) => rnd() < p;
const weighted = (pairs) => { const tot = pairs.reduce((s, [, w]) => s + w, 0); let r = rnd() * tot; for (const [v, w] of pairs) { if ((r -= w) <= 0) return v; } return pairs[0][0]; };
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));

const FIRST = ['Aarav', 'Vivaan', 'Aditya', 'Arjun', 'Rohan', 'Ishaan', 'Kabir', 'Karan', 'Nikhil', 'Rahul', 'Varun', 'Yash', 'Pranav', 'Manish', 'Deepak',
  'Ananya', 'Diya', 'Isha', 'Kavya', 'Meera', 'Neha', 'Pooja', 'Priya', 'Riya', 'Sneha', 'Tanvi', 'Aisha', 'Fatima', 'Sana', 'Lakshmi', 'Divya', 'Harini', 'Nandini',
  'Arun', 'Suresh', 'Ravi', 'Vikram', 'Sanjay', 'Imran', 'Farhan', 'Joseph', 'Thomas', 'Daniel', 'Emily', 'Sarah', 'James', 'Olivia', 'Liam', 'Noah', 'Chloe', 'Omar', 'Layla'];
const LAST = ['Sharma', 'Verma', 'Gupta', 'Iyer', 'Nair', 'Reddy', 'Rao', 'Patel', 'Shah', 'Mehta', 'Joshi', 'Kulkarni', 'Desai', 'Menon', 'Pillai', 'Das', 'Bose', 'Sen',
  'Khan', 'Ali', 'Singh', 'Kaur', 'Malhotra', 'Kapoor', 'Chopra', 'Banerjee', 'Mishra', 'Pandey', 'Yadav', 'Thomas', 'Fernandes', 'Dsouza', 'Smith', 'Brown', 'Wilson', 'Taylor', 'Hassan'];
const IN_CITIES = ['Bengaluru', 'Hyderabad', 'Pune', 'Chennai', 'Mumbai', 'Delhi', 'Noida', 'Gurugram', 'Kolkata', 'Ahmedabad', 'Kochi', 'Jaipur', 'Indore', 'Lucknow', 'Coimbatore'];
const COUNTRIES = [
  ['India', 78, () => ({ cc: '91', num: `${pick(['9', '8', '7', '6'])}${String(int(0, 999999999)).padStart(9, '0')}`, city: pick(IN_CITIES) })],
  ['United States', 9, () => ({ cc: '1', num: `${pick(['212', '415', '512', '617', '206', '408'])}55501${String(int(0, 99)).padStart(2, '0')}`, city: pick(['Austin', 'Seattle', 'San Jose', 'Boston', 'New York']) })],
  ['United Kingdom', 4, () => ({ cc: '44', num: `7700900${String(int(0, 999)).padStart(3, '0')}`, city: pick(['London', 'Manchester', 'Leicester']) })],
  ['United Arab Emirates', 4, () => ({ cc: '971', num: `50${String(int(0, 9999999)).padStart(7, '0')}`, city: pick(['Dubai', 'Abu Dhabi', 'Sharjah']) })],
  ['Singapore', 2, () => ({ cc: '65', num: `8${String(int(0, 9999999)).padStart(7, '0')}`, city: 'Singapore' })],
  ['Canada', 1.5, () => ({ cc: '1', num: `${pick(['416', '604'])}55501${String(int(0, 99)).padStart(2, '0')}`, city: pick(['Toronto', 'Vancouver']) })],
  ['Australia', 1.5, () => ({ cc: '61', num: `4${String(int(0, 99999999)).padStart(8, '0')}`, city: pick(['Sydney', 'Melbourne']) })],
];
const DOMAINS = [['gmail.example', 52], ['outlook.example', 13], ['yahoo.example', 9], ['icloud.example', 4], ['hotmail.example', 4], ['company.example', 8], ['college.example', 7], ['bounce.test', 3]];
const TEST_IP = () => `${pick(['203.0.113', '198.51.100', '192.0.2'])}.${int(1, 254)}`;

// ---------------------------------------------------------------- people
const people = [];
let personNo = 0;
function newPerson() {
  const c = weighted(COUNTRIES.map((x) => [x, x[1]]));
  const country = c[0];
  const ph = c[2]();
  const first = pick(FIRST); const last = pick(LAST);
  const domain = weighted(DOMAINS);
  personNo++;
  const local = pick([`${first}.${last}`, `${first}${last}${int(1, 99)}`, `${first[0]}${last}`, `${first}_${int(80, 99)}`]).toLowerCase();
  const p = { id: personNo, first, last, name: `${first} ${last}`, email: `${local}${personNo % 7 === 0 ? personNo : ''}@${domain}`, cc: ph.cc, num: ph.num, country, city: ph.city,
    hasEmail: true, course: weighted([['AIE', 40], ['DS', 22], ['DA', 15], ['CLOUD', 10], ['FSD', 8], ['PM', 5]]) };
  people.push(p);
  return p;
}
function someone() { return people.length > 30 && chance(0.2) ? pick(people) : newPerson(); }

/** The same phone written the way real forms send it. */
function phoneAs(p, style = pick(['plus', 'plus', 'bare', 'zero', 'joined'])) {
  if (p.cc !== '91') return style === 'bare' ? p.num : `+${p.cc} ${p.num}`;
  if (style === 'plus') return `+91 ${p.num.slice(0, 5)} ${p.num.slice(5)}`;
  if (style === 'zero') return `0${p.num}`;
  if (style === 'joined') return `91${p.num}`;
  return p.num;
}
const emailAs = (p) => (chance(0.08) ? p.email.replace(/^./, (c) => c.toUpperCase()) : p.email);
const typo = (e) => e.replace(/@gmail\.example$/, '@gmial.example').replace(/@outlook\.example$/, '@outlok.con');

// ---------------------------------------------------------------- traffic plan
const plan = [];   // { t, kind, ... }
function addEvent(t, kind, data) { plan.push({ t, kind, ...data }); }

function localHourTime(day0, dayOffset) {
  const h = weighted([[8, 2], [9, 4], [10, 6], [11, 7], [12, 7], [13, 6], [14, 6], [15, 6], [16, 6], [17, 6], [18, 7], [19, 8], [20, 8], [21, 7], [22, 5], [23, 3], [0, 1]]);
  const base = localAt(day0, dayOffset, h, int(0, 59));
  return new Date(+base + int(0, 59) * 1000);
}

function utmFor() {
  return weighted([
    [{ source: '', medium: '', campaign: '' }, 30],
    [{ source: 'google', medium: 'organic', campaign: '' }, 14],
    [{ source: 'facebook', medium: 'paid', campaign: 'winter_intake' }, 18],
    [{ source: 'instagram', medium: 'paid', campaign: 'winter_intake' }, 16],
    [{ source: 'linkedin', medium: 'social', campaign: 'career_switch' }, 6],
    [{ source: 'newsletter', medium: 'email', campaign: 'weekly' }, 6],
    [{ source: 'youtube', medium: 'video', campaign: 'ai_explainer' }, 10],
  ]);
}

function planTraffic(start, webinars) {
  const b = brand();
  for (let d = 0; d < DAYS; d++) {
    const perDay = int(55, 85);
    for (let i = 0; i < perDay; i++) {
      const t = localHourTime(start, d);
      if (+t > Date.now() - 20 * 60e3) continue;
      const kind = weighted([['form', 28], ['webinar', 26], ['meta', 19], ['chatbot', 9], ['conversation', 2], ['popup', 8], ['whatsapp', 3], ['push', 2], ['test', 1.5]]);
      const p = kind === 'test' ? null : someone();
      if (kind === 'form') {
        const tag = weighted([['book-demo', 25], ['enquiry', 20], ['quiz-finder', 15], [`syllabus-${p.course.toLowerCase()}`, 40]]);
        addEvent(t, 'website', { p, tag, utm: utmFor() });
        if (chance(0.06)) addEvent(new Date(+t + int(1, 9) * DAY), 'website', { p, tag, utm: utmFor() });   // the same form again (repeat)
      } else if (kind === 'webinar') {
        const next = webinars.filter((w) => +w.starts_at > +t).sort((a, c) => a.starts_at - c.starts_at);
        const w = next.find(() => chance(0.6)) || next[0];
        if (!w) continue;
        const utm = utmFor();
        addEvent(t, 'webinar-start', { p, tag: w.tag_match, utm });
        if (chance(0.78)) addEvent(new Date(+t + int(1, 12) * 60e3), 'website', { p, tag: w.tag_match, utm });   // entered the code
        else if (chance(0.25)) addEvent(new Date(+t + int(2, 30) * HOUR), 'website', { p, tag: w.tag_match, utm }); // verified much later
      } else if (kind === 'meta') {
        addEvent(t, 'meta', { p, form: weighted([['AI webinar form', 55], ['AIE 1:1 call form', 25], ['Data 1:1 demo form', 20]]) });
      } else if (kind === 'chatbot') {
        addEvent(t, 'chatbot', { p, type: weighted([['Callback request', 40], ['Chat lead', 40], ['Contact', 15], ['Student support', 5]]), noEmail: chance(0.25) });
      } else if (kind === 'conversation') {
        addEvent(t, 'conversation', { p });
      } else if (kind === 'popup') {
        addEvent(t, 'popup', { p, pageType: weighted([['guide', 40], ['blog', 20], ['course', 30], ['home', 10]]) });
      } else if (kind === 'whatsapp') {
        addEvent(t, 'whatsapp-optin', { p });
      } else if (kind === 'push') {
        addEvent(t, 'push', { p, tag: pick(['enquiry', 'book-demo']) });
      } else {
        addEvent(t, 'website-test', { name: pick(['Test Lead', 'testing', 'QA eval']), email: pick(b.teamEmails) });
      }
      // a typo'd email with the same phone (merged by phone in LeadsClean)
      if (p && chance(0.012)) addEvent(new Date(+t + int(1, 3) * DAY), 'website', { p: { ...p, email: typo(p.email) }, tag: 'enquiry', utm: utmFor() });
    }
  }
  plan.sort((a, c) => a.t - c.t);
}

// ---------------------------------------------------------------- applying one planned event through the real entry points
const tsDmy = (t) => formatLocal(t, brand().timezone, 'dd/MM/yyyy HH:mm:ss');
const tsMdy = (t) => formatLocal(t, brand().timezone, 'MM/dd/yyyy HH:mm:ss');
let extId = 0;
const courseName = (code) => brand().courseByCode[code]?.name || '';
const pathFor = (code) => brand().courseByCode[code]?.path || '/';

async function apply(ev) {
  const b = brand(); const p = ev.p; const t = ev.t;
  const site = b.siteUrl.replace(/\/$/, '');
  switch (ev.kind) {
    case 'website':
    case 'webinar-start': {
      const unv = ev.kind === 'webinar-start';
      const tag = unv ? `${ev.tag}-unverified` : ev.tag;
      const quiz = ev.tag === 'quiz-finder' ? `goal=${pick(['switch to AI', 'first job', 'promotion'])}; experience=${pick(['0-2 years', '3-5 years', '6+ years'])}; hours=${pick(['5', '10', '15'])} per week` : '';
      const emailOk = !(unv && chance(0.1));
      await tx((c) => appendLeadEvent(c, {
        source: 'website', ts: t, name: p.name, email: emailOk ? emailAs(p) : '', phone: p.num, cc: p.cc, tag, ip: TEST_IP(), city: p.city, region: '', country: p.country,
        course: ev.tag.startsWith('syllabus-') || ev.tag === 'quiz-finder' ? courseName(p.course) : '', courseCode: ev.tag.startsWith('syllabus-') || ev.tag === 'quiz-finder' ? p.course : '',
        utm: { ...ev.utm, content: ev.utm.source === 'facebook' || ev.utm.source === 'instagram' ? pick(['reel_a', 'static_b', 'carousel_c']) : '', term: '' },
        landing: ev.tag.startsWith('webinar') ? '/webinars' : pathFor(p.course), referrer: '', page: ev.tag.startsWith('webinar') ? '/webinars' : pathFor(p.course),
        placement: ev.tag.startsWith('webinar') ? 'webinar page' : pick(['hero form', 'footer form', 'course page form']), first: { source: ev.utm.source, medium: ev.utm.medium, campaign: ev.utm.campaign, landing: '/', seen: '' },
        pagesViewed: int(1, 14), visits: int(1, 5), device: pick(['mobile', 'mobile', 'desktop']), quiz, idempotencyKey: `seed:${++extId}`,
      }, { writer: 'seed' }));
      return;
    }
    case 'website-test':
      await tx((c) => appendLeadEvent(c, { source: 'website', ts: t, name: ev.name, email: ev.email, phone: '', cc: '', tag: 'enquiry', utm: {}, first: {}, idempotencyKey: `seed:${++extId}` }, { writer: 'seed' }));
      return;
    case 'meta': {
      const id = `${880000000000000 + ++extId}`;
      await stageSubmission('meta_form', id, { id, created_time: t.toISOString(), platform: pick(['fb', 'ig']), is_organic: String(chance(0.15)), form_name: ev.form,
        campaign_name: ev.form.replace(' form', ' campaign'), adset_name: pick(['broad 22-45', 'tech interests', 'lookalike 1%']), ad_name: `creative ${int(1, 4)}`,
        full_name: p.name, email: emailAs(p), phone_number: `p:+${p.cc}${p.num}`, 'what_is_your_experience?': pick(['0-2_years', '3-5_years', '6+_years']) });
      if (chance(0.02)) await stageSubmission('meta_form', id, { id });   // Meta delivers the same lead twice: stored once
      return;
    }
    case 'chatbot': {
      const page = `${site}${pathFor(p.course)}${chance(0.3) ? `?utm_source=${pick(['facebook', 'instagram'])}&utm_campaign=winter_intake&fbclid=x` : ''}`;
      await stageSubmission('chatbot', `chat-${++extId}`, { type: ev.type, name: p.name, email: ev.noEmail ? '' : emailAs(p), 'whatsapp_/_phone': phoneAs(p),
        notes_from_the_chat: `IP ${TEST_IP()} (${p.city}, ${p.country === 'India' ? 'IN' : p.country === 'United States' ? 'US' : 'GB'}) · asked about fees and schedule`,
        page, interested_in: courseName(p.course), best_time_to_call: pick(['morning', 'after 6 pm', 'weekend', '']), 'received_(ist)': tsDmy(t), chat_session: `s${extId}` });
      return;
    }
    case 'conversation':
      await stageSubmission('chatbot_conversation', `conv-${++extId}`, { name: p.name, 'whatsapp_/_phone': phoneAs(p), messages: int(2, 14), 'started_(ist)': tsDmy(t), chat_session: `r${extId}` });
      return;
    case 'popup':
      await stageSubmission('popup', `pop-${++extId}`, { name: p.name, email: emailAs(p), phone: chance(0.6) ? phoneAs(p) : '', page_type: ev.pageType,
        page_url: `${site}${ev.pageType === 'course' ? pathFor(p.course) : `/blog/${pick(['ai-career-roadmap', 'sql-in-30-days', 'cloud-basics', 'portfolio-projects'])}`}`,
        course: ev.pageType === 'course' ? courseName(p.course) : '', hook: pick(['free career guide', 'salary report', 'project ideas']),
        utm_source: pick(['', '', 'google', 'facebook']), utm_medium: '', utm_campaign: '', landing_page: '/blog', 'timestamp_(ist)': tsMdy(t),
        pages_viewed: int(1, 9), visits: int(1, 4), device: pick(['mobile', 'desktop']), city: p.city, country: p.country });
      return;
    case 'whatsapp-optin':
      await handleInbound({ channel: 'whatsapp', from: `${p.cc}${p.num}`, text: pick(['Hi, I want details about the courses', 'Hello, please share the fees', 'Interested in the AI course']), name: p.first, providerId: `wa:seed-${++extId}`, at: t });
      return;
    case 'push':
      await stageSubmission('push', `push-${++extId}`, { name: p.name, email: emailAs(p), phone: `+${p.cc} ${p.num}`, tag: ev.tag, country: p.country, city: p.city,
        utm_source: 'partner', utm_medium: 'referral', utm_campaign: 'campus_partner', timestamp: tsDmy(t) });
      return;
    default:
  }
}

// ---------------------------------------------------------------- engagement and replies
const pendingInbound = [];
async function engageWithWhatsApp(from, to) {
  const sent = (await q(`select m.recipient, m.name, m.at from messages m where m.channel = 'whatsapp' and m.status = 'sent' and m.at > $1 and m.at <= $2`, [from, to])).rows;
  for (const m of sent) {
    if (chance(0.035)) pendingInbound.push({ at: new Date(+m.at + int(10, 300) * 60e3), channel: 'whatsapp', from: m.recipient, name: m.name, text: weighted([['STOP', 5], ['stop', 2], ['Please stop these messages', 2], ['Unsubscribe', 1]]) });
    else if (chance(0.05)) pendingInbound.push({ at: new Date(+m.at + int(5, 240) * 60e3), channel: 'whatsapp', from: m.recipient, name: m.name, text: pick(['Yes please call me', 'What is the fee?', 'Can I join on weekends?', 'Interested', 'Is there EMI?']) });
  }
  const mails = (await q(`select recipient, name, at from messages where channel = 'email' and status = 'sent' and at > $1 and at <= $2 and journey not like 'nurture%'`, [from, to])).rows;
  for (const m of mails) if (chance(0.018)) pendingInbound.push({ at: new Date(+m.at + int(30, 900) * 60e3), channel: 'email', from: m.recipient, name: m.name, text: pick(['Thanks, please call me tomorrow.', 'Can you share the brochure?', 'Is the course online?']) });
}
async function flushInbound(now) {
  pendingInbound.sort((a, c) => a.at - c.at);
  while (pendingInbound.length && +pendingInbound[0].at <= +now) {
    const m = pendingInbound.shift();
    await handleInbound({ channel: m.channel, from: m.from, text: m.text, name: m.name, providerId: `${m.channel}:seed-in-${++extId}`, at: m.at });
  }
}

async function attendance(webinar) {
  const regs = (await q(`select distinct on (email_norm) email_norm, name from lead_events where tag = $1 and email_norm <> '' and ts < $2 and ts > $3`,
    [webinar.tag_match, webinar.starts_at, new Date(+webinar.starts_at - 21 * DAY)])).rows;
  let n = 0;
  for (const r of regs) {
    if (!chance(0.34)) continue;
    const nameOnly = chance(0.12);   // Zoom report rows with a display name and no email
    await q('insert into webinar_attendees (webinar_id, email, name, joined_at) values ($1, $2, $3, $4)', [webinar.id, nameOnly ? '' : r.email_norm, r.name, new Date(+webinar.starts_at + int(0, 20) * 60e3)]);
    n++;
  }
  return n;
}

async function opensAndClicks() {
  const msgs = (await q(`select m.message_uid, m.recipient, m.at, m.journey from messages m where m.channel = 'email' and m.status = 'sent'
    and exists (select 1 from email_events e where e.message_uid = m.message_uid and e.event = 'delivered')`)).rows;
  const ev = [];
  for (const m of msgs) {
    const nurture = m.journey.startsWith('nurture');
    const openP = m.recipient.endsWith('@gmail.example') ? 0.46 : m.recipient.endsWith('@outlook.example') || m.recipient.endsWith('@hotmail.example') ? 0.24 : 0.38;
    if (!chance(nurture ? openP * 0.8 : openP)) continue;
    const opened = new Date(+m.at + int(2, 2400) * 60e3);
    if (+opened > Date.now()) continue;
    ev.push([m.message_uid, m.recipient, 'opened', opened, '']);
    if (chance(0.35)) ev.push([m.message_uid, m.recipient, 'opened', new Date(+opened + int(60, 4000) * 60e3), '']);
    if (chance(0.27)) ev.push([m.message_uid, m.recipient, 'clicked', new Date(+opened + int(1, 20) * 60e3), `${brand().siteUrl}/courses`]);
  }
  for (let i = 0; i < ev.length; i += 1000) {
    const chunk = ev.slice(i, i + 1000).filter((e) => +e[3] <= Date.now()); const params = []; const tuples = [];
    for (const e of chunk) { tuples.push(`(${e.map((v) => { params.push(v); return `$${params.length}`; }).join(',')})`); }
    if (tuples.length) await q(`insert into email_events (message_uid, email, event, at, url) values ${tuples.join(',')}`, params);
  }
  // a few soft bounces / spam complaints / unsubscribes, like any real list
  const sample = msgs.filter(() => chance(0.004));
  for (const m of sample) await q(`insert into email_events (message_uid, email, event, at, detail) values ($1, $2, $3, $4, $5)`, [m.message_uid, m.recipient, pick(['bounced_soft', 'spam', 'blocked']), new Date(+m.at + 5 * 60e3), 'mailbox full / policy']);
  let unsubs = 0;
  for (const m of msgs) {
    if (!chance(m.journey.startsWith('nurture') ? 0.006 : 0.002)) continue;
    const at = new Date(+m.at + int(10, 3000) * 60e3);
    if (+at > Date.now()) continue;
    await unsubscribe(m.recipient, { at }); unsubs++;
  }
  return { events: ev.length, unsubs };
}

// ---------------------------------------------------------------- main
async function main() {
  const e = loadEnv();
  await migrate();
  const users = (await q('select count(*)::int as n from users')).rows[0].n;
  if (IF_EMPTY && users > 0) { logger.info('seed: database already has data, nothing to do'); return; }
  const t0 = Date.now();
  const b = brand();
  const now = new Date();
  const start = new Date(+now - DAYS * DAY);

  // memory transport: history is simulated, nothing leaves the machine; live sends after seeding use SMTP (Mailpit)
  useTransport({ async sendMail(msg) { if (/@bounce\.test$/i.test(String(msg.to))) { const err = new Error('550 5.1.1 mailbox unavailable'); err.responseCode = 550; throw err; } return { messageId: `<seed-${++extId}@memory>`, response: '250 accepted (seed)' }; } });

  // users
  await createUser({ email: `admin@${b.teamDomain}`, name: 'Demo Admin', role: 'admin', password: e.SEED_ADMIN_PASSWORD || 'demo-admin-pass' });
  await createUser({ email: `manager@${b.teamDomain}`, name: 'Demo Manager', role: 'manager', password: 'demo-manager-pass' });
  await createUser({ email: `viewer@${b.teamDomain}`, name: 'Demo Viewer', role: 'viewer', password: 'demo-viewer-pass' });

  // reference data
  for (const c of b.courses) {
    await q(`insert into courses (code, name, short, tag_match, path, next_batch, both_certs) values ($1,$2,$3,$4,$5,$6,$7)
      on conflict (code) do update set name = excluded.name, short = excluded.short, tag_match = excluded.tag_match, path = excluded.path, next_batch = excluded.next_batch, both_certs = excluded.both_certs`,
    [c.code, c.name, c.short, c.tagMatch, c.path, c.nextBatch, c.both]);
  }
  const webinars = [];
  for (const w of webinarsFor(now)) {
    webinars.push((await q('insert into webinars (tag_match, name, starts_at, join_link, recording_link) values ($1,$2,$3,$4,$5) returning *', [w.tag_match, w.name, w.starts_at, w.join_link, w.recording_link])).rows[0]);
  }
  for (const s of SEQUENCES) {
    await q(`insert into sequences (sequence, step, delay, channel, journey, wa_template, wa_category, wa_params, wa_text, email_subject, email_body)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict (sequence, step) do nothing`,
    [s.sequence, s.step, s.delay, s.channel, s.journey, s.wa_template, s.wa_category, s.wa_params, s.wa_text, s.email_subject, s.email_body.replace(/Team \{\{short_brand\}\}/g, 'The {{short_brand}} team')]);
  }
  const nurt = nurtureEmails(now, webinars);
  for (const n of nurt) {
    await q(`insert into nurture_emails (id, campaign, set_code, position, send_date, fixed, subject, subject_other, preheader, body, attach_ics, waits_for_attendance)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) on conflict (id) do nothing`,
    [n.id, n.campaign, n.set_code, n.position, n.send_date, n.fixed, n.subject, n.subject_other, n.preheader, n.body.replace(/Team Brightpath/g, 'The {{brand}} team'), n.attach_ics, n.waits_for_attendance]);
  }
  for (const [k, v] of [['nurture_go', 'yes'], ['capi_go', 'yes']]) await q(`insert into settings (key, value, updated_by) values ($1, $2, 'seed') on conflict (key) do update set value = excluded.value`, [k, v]);
  await q(`insert into exclusions (id_key, value, note) values ('e:partner@company.example', 'partner@company.example', 'partner company, not a lead') on conflict do nothing`);

  // traffic
  planTraffic(start, webinars);
  logger.info({ events: plan.length, days: DAYS }, 'seed: simulating traffic');
  let csvDone = false;
  const attended = new Set();
  const waPlan = [
    { at: localAt(now, -13, 11, 0), template: 'webinar_invite_home' },
    { at: localAt(now, -12, 18, 30), template: 'webinar_seat_confirmed' },
    { at: localAt(now, -4, 12, 0), template: 'next_batch_home' },
  ];
  const prof = {}; const timed = async (k, fn) => { const t0 = Date.now(); try { return await fn(); } finally { prof[k] = (prof[k] || 0) + Date.now() - t0; } };
  let i = 0;
  for (let clock = new Date(+start + STEP_H * HOUR); +clock <= +now; clock = new Date(+clock + STEP_H * HOUR)) {
    const prev = new Date(+clock - STEP_H * HOUR);
    await timed('apply', async () => { while (i < plan.length && +plan[i].t <= +clock) { await apply(plan[i]).catch((err) => logger.warn({ err: err.message, kind: plan[i].kind }, 'seed event failed')); i++; } });
    if (!csvDone && +clock > +start + 20 * DAY) {
      // one CSV import from an education fair: 120 rows, a few already known, a few junk
      const rows = ['Name,Email,Phone,Tag,Country,City,Timestamp'];
      for (let k = 0; k < 120; k++) {
        const p = k % 9 === 0 && people.length ? pick(people) : newPerson();
        rows.push(`${p.name},${k % 25 === 0 ? 'not-an-email' : p.email},${phoneAs(p, 'plus')},enquiry,${p.country},${p.city},${tsDmy(clock)}`);
      }
      await importCsv(rows.join('\n'), { actor: `manager@${b.teamDomain}`, fileName: 'education-fair-leads.csv' });
      csvDone = true;
    }
    await timed('syncSources', () => syncSources({ now: clock }));
    await timed('ingestNewEvents', () => ingestNewEvents({ clockFromRow: true, alerts: false, limit: 5000 }));
    await timed('flushInbound', () => flushInbound(clock));
    await timed('processDue', () => processDue({ now: clock, maxSends: 5000 }));
    await timed('engageWithWhatsApp', () => engageWithWhatsApp(prev, clock));
    for (const w of webinars) {
      if (!attended.has(w.id) && +w.starts_at + 2 * HOUR <= +clock) { attended.add(w.id); await attendance(w); }
    }
    if (localParts(clock, b.timezone).hour < STEP_H) { await bounceSweep({ now: clock }); await stopRequestsTick({ now: clock }); }
    await timed('nurtureTick', () => nurtureTick({ now: clock, trickleMs: 0, budgetMs: 10 * 60e3 }));
    for (const w of waPlan) {
      if (!w.done && +w.at <= +clock) { w.done = true; await buildWaAudience({ now: clock }); await waSendTemplate(w.template, { now: clock, live: true, pacingMs: 0 }); }
    }
    if (chance(0.06)) {   // someone buys: marked as a customer (the manual "Mark as customer" action)
      const f = (await q(`select email from followups where email <> '' and status in ('active', 'done', 'replied') order by random() limit 1`)).rows[0];
      if (f) {
        await q(`insert into customers (email, name, source, purchased_at) values (lower($1), '', 'seed', $2) on conflict do nothing`, [f.email, clock]);
        await q(`update followups set status = 'converted', converted_at = $2, next_step = null, next_due = null where lower(email) = lower($1)`, [f.email, clock]);
      }
    }
  }
  await flushInbound(now);
  if (process.env.SEED_PROFILE) logger.info({ prof }, 'seed: time per phase (ms)');
  logger.info({ s: Math.round((Date.now() - t0) / 1000) }, 'seed: traffic done, adding engagement');

  const eng = await opensAndClicks();
  await bounceSweep({ now });
  await stopRequestsTick({ now });
  await buildAudience({ now });
  await buildWaAudience({ now });

  // LeadGuard: one parked row that is already in the log, one that is rescued
  const known = (await q(`select * from lead_events where email <> '' order by id desc limit 1`)).rows[0];
  await q(`insert into lead_rescue (parked_at, writer, row_data, reason) values (now() - interval '3 hours', 'website-otp', $1, 'writer failed: connection reset (simulated)')`,
    [{ ...known, idempotency_key: null }]);
  const p = newPerson();
  await q(`insert into lead_rescue (parked_at, writer, row_data, reason) values (now() - interval '2 hours', 'sync:popup', $1, 'writer failed: statement timeout (simulated)')`,
    [{ ts: new Date(Date.now() - 2 * HOUR).toISOString(), name: p.name, email: p.email, phone: p.num, phone_cc: p.cc, tag: 'popup-blog', country: p.country, city: p.city, source: 'popup', placement: 'popup · free career guide' }]);
  await rescue();
  await ingestNewEvents({ alerts: false });

  const clean = await rebuildClean({ now });
  const crm = await crmPush({ now });
  const capi = await capiRun({ now });
  await q(`delete from jobs`);   // the seed's own queue entries; the worker schedules from here
  const counts = (await q(`select (select count(*) from lead_events)::int as raw, (select count(*) from inbound_submissions)::int as submissions,
      (select count(*) from followups)::int as followups, (select count(*) from people)::int as people, (select count(*) from call_queue)::int as call_queue,
      (select count(*) from messages)::int as messages, (select count(*) from email_events)::int as email_events, (select count(*) from email_suppressions)::int as suppressed,
      (select count(*) from stop_requests)::int as stop_requests`)).rows[0];
  logger.info({ ...counts, engagement: eng, clean: clean.log, crm, capi, seconds: Math.round((Date.now() - t0) / 1000) }, 'seed: done');
}

main().then(() => closePool()).catch(async (err) => { logger.error({ err }, 'seed failed'); await closePool(); process.exit(1); });
