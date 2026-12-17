// Suppression (bounced once = never emailed, checked at send time; unsubscribe; STOP) and sending caps
// (WhatsApp: 1 marketing / 20 h, 09:30-21:00, never +1 marketing, never after STOP, expiry; nurture never twice).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { resetDb, q, tx, closePool, memoryOutbox, businessTime } from './helpers.js';
import { sendTracked } from '../src/providers/mailer.js';
import { sendWhatsApp, capCheck } from '../src/providers/whatsapp.js';
import { bounceSweep } from '../src/suppression/bounces.js';
import { stopRequestsTick } from '../src/suppression/stopRequests.js';
import { handleInbound } from '../src/engine/inbound.js';
import { appendLeadEvent } from '../src/ingest/rawlog.js';
import { ingestNewEvents } from '../src/engine/enrol.js';
import { processDue } from '../src/engine/drip.js';
import { nurtureTick } from '../src/nurture/tick.js';
import { unsubToken } from '../src/tracking/tokens.js';
import { createApp } from '../src/http/app.js';
import { byCampaign } from '../src/tracking/tracker.js';

const app = createApp();
before(() => resetDb());
beforeEach(() => resetDb());
after(() => closePool());

async function enrol(fields, ts) {
  await tx((c) => appendLeadEvent(c, { source: 'website', ts, utm: {}, first: {}, idempotencyKey: `k-${Math.random()}`, ...fields }));
  await ingestNewEvents({ alerts: false, clockFromRow: true });
  return (await q('select * from followups order by created desc limit 1')).rows[0];
}

test('a hard bounce at send time puts the address on the never-email list; the next send is skipped at send time', async () => {
  const first = await sendTracked({ to: 'gone@bounce.test', subject: 'Hello', inner: '<p>Hi</p>', templateKey: 'demo#1' });
  assert.equal(first.status, 'failed');
  assert.equal((await q(`select event from email_events where email = 'gone@bounce.test'`)).rows[0].event, 'bounced_hard');
  const sweep = await bounceSweep();
  assert.equal(sweep.added, 1);
  const before = memoryOutbox.length;
  const second = await sendTracked({ to: 'GONE@bounce.test', subject: 'Hello again', inner: '<p>Hi</p>', templateKey: 'demo#2' });
  assert.equal(second.status, 'skipped');
  assert.match(second.detail, /suppressed: bounced/);
  assert.equal(memoryOutbox.length, before, 'nothing left the building');
  const sweep2 = await bounceSweep();
  assert.equal(sweep2.added, 0, 'the sweep only ever adds, once');
});

test('suppression is checked when the email goes out, even if the person was queued before the bounce', async () => {
  const at = await businessTime(0, 11);
  const lead = await enrol({ name: 'Zara Khan', email: 'zara@mail.example', tag: 'syllabus-ds' }, new Date(+at - 60e3));
  assert.equal(lead.status, 'active');
  await q(`insert into email_suppressions (email, reason, event) values ('zara@mail.example', 'bounced', 'bounced_hard')`);
  await processDue({ now: at });
  const m = (await q(`select status, detail from messages where recipient = 'zara@mail.example' and channel = 'email'`)).rows[0];
  assert.equal(m.status, 'skipped');
  assert.match(m.detail, /suppressed/);
});

test('unsubscribe: GET only shows a confirm page (link scanners), POST suppresses for good', async () => {
  const token = unsubToken('sam@mail.example');
  const get = await request(app).get(`/u/${token}`);
  assert.equal(get.status, 200);
  assert.equal((await q('select count(*)::int as n from email_suppressions')).rows[0].n, 0);
  const forged = await request(app).post(`/u/${token.slice(0, -2)}xx`);
  assert.equal(forged.status, 400);
  const post = await request(app).post(`/u/${token}`);
  assert.equal(post.status, 200);
  assert.equal((await q(`select reason from email_suppressions where email = 'sam@mail.example'`)).rows[0].reason, 'unsubscribed');
  const r = await sendTracked({ to: 'sam@mail.example', subject: 'x', inner: 'x' });
  assert.equal(r.status, 'skipped');
});

test('click tracking only redirects to signed URLs; opens and clicks are recorded', async () => {
  const r = await sendTracked({ to: 'click@mail.example', subject: 'Links', inner: '<p><a href="https://www.brightpath.example/courses">See</a></p>' });
  const html = memoryOutbox.at(-1).html;
  const link = /href="(http[^"]*\/t\/c\/[^"]+)"/.exec(html)[1].replace(/&amp;/g, '&');
  const path = link.replace(/^https?:\/\/[^/]+/, '');
  const ok = await request(app).get(path);
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.location, 'https://www.brightpath.example/courses');
  const evil = await request(app).get(path.replace(encodeURIComponent('https://www.brightpath.example/courses'), encodeURIComponent('https://evil.example')));
  assert.equal(evil.status, 400);
  const px = await request(app).get(`/t/o/${r.uid}.gif`);
  assert.equal(px.headers['content-type'], 'image/gif');
  await new Promise((res) => setTimeout(res, 100));
  const ev = (await q(`select event from email_events where message_uid = $1 order by id`, [r.uid])).rows.map((x) => x.event);
  assert.deepEqual(ev, ['delivered', 'clicked', 'opened']);
});

test('STOP on WhatsApp: the follow-up is opted out at once; the hourly job records it and switches off every list', async () => {
  const at = await businessTime(-1, 11);
  await enrol({ name: 'Ira Sen', email: 'ira@mail.example', phone: '9811100000', cc: '91', tag: 'book-demo', country: 'India' }, at);
  await handleInbound({ channel: 'whatsapp', from: '919811100000', text: 'STOP', providerId: 'wa:1', at: new Date(+at + 3600e3) });
  assert.equal((await q('select status from followups')).rows[0].status, 'opted_out');
  const again = await handleInbound({ channel: 'whatsapp', from: '919811100000', text: 'STOP', providerId: 'wa:1' });
  assert.equal(again.duplicate, true, 'the same webhook delivery twice is handled once');
  await stopRequestsTick();
  assert.equal((await q(`select count(*)::int as n from stop_requests where phone10 = '9811100000'`)).rows[0].n, 1);
  assert.equal((await q(`select reason from wa_excluded where wa_number = '919811100000'`)).rows[0].reason, 'Said STOP');
  const r = await sendWhatsApp({ to: '919811100000', template: 'x', category: 'UTILITY', now: await businessTime(0, 12) });
  assert.equal(r.status, 'skipped');
  assert.equal(r.detail, 'said STOP');
});

test('"please stop these messages" is a reply for the engine but a STOP for the hourly job', async () => {
  const at = await businessTime(-1, 11);
  await enrol({ name: 'Ana Roy', email: 'ana@mail.example', phone: '9811100001', cc: '91', tag: 'book-demo', country: 'India' }, at);
  await handleInbound({ channel: 'whatsapp', from: '919811100001', text: 'please stop these messages', providerId: 'wa:2', at: new Date(+at + 3600e3) });
  assert.equal((await q('select status from followups')).rows[0].status, 'replied');
  await stopRequestsTick();
  assert.equal((await q('select status from followups')).rows[0].status, 'stopped');
});

test('WhatsApp caps: business hours only, never marketing to +1, 1 marketing per 20 h, utility not capped, expiry', async () => {
  const db = { query: q };
  const night = await businessTime(0, 22);
  assert.match(await capCheck(db, { to: '919811100002', category: 'UTILITY', now: night }), /^defer: outside/);
  const noon = await businessTime(0, 12);
  assert.equal(await capCheck(db, { to: '14155550123', category: 'MARKETING', now: noon }), 'US/Canada number: marketing template not allowed');
  assert.equal(await capCheck(db, { to: '14155550123', category: 'UTILITY', now: noon }), '');
  const a = await sendWhatsApp({ to: '919811100002', template: 'm1', category: 'MARKETING', now: noon });
  assert.equal(a.status, 'sent');
  const b = await sendWhatsApp({ to: '919811100002', template: 'm2', category: 'MARKETING', now: new Date(+noon + 3 * 3600e3) });
  assert.equal(b.status, 'deferred');
  assert.match(b.detail, /1 marketing message per 20 h/);
  const u = await sendWhatsApp({ to: '919811100002', template: 'u1', category: 'UTILITY', now: new Date(+noon + 3 * 3600e3) });
  assert.equal(u.status, 'sent');
  const c = await sendWhatsApp({ to: '919811100002', template: 'm3', category: 'MARKETING', now: new Date(+noon + 22 * 3600e3) });
  assert.equal(c.status, 'sent', 'allowed again after 20 h');
  const old = await sendWhatsApp({ to: '919811100003', template: 'late', category: 'UTILITY', now: noon, dueAt: new Date(+noon - 30 * 3600e3) });
  assert.equal(old.status, 'expired');
});

test('nurture: an address gets each campaign email once (also enforced by a unique index); suppressed and attendees skipped', async () => {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  await q(`insert into nurture_emails (id, campaign, set_code, position, send_date, fixed, subject, body) values
    ('T1', 'test', 'C', 1, $1, $2, 'Hello {{course_short}}', 'Hi {{first_name}}'), ('TW', 'test', 'W', 2, $1, $2, 'Webinar', 'Hi')`,
  [today, { IN: new Date(+now - 3600e3).toISOString(), US: new Date(+now - 3600e3).toISOString() }]);
  for (const [name, email, status] of [['Ann A', 'ann@mail.example', 'active'], ['Bob B', 'bob@mail.example', 'active'], ['Cy C', 'cy@mail.example', 'unverified'], ['Di D', 'di@mail.example', 'active']]) {
    await q(`insert into followups (lead_id, created, enrolled, name, email, tag, status) values ($1, now(), now(), $2, $3, 'enquiry', $4)`, [email, name, email, status]);
  }
  await q(`insert into email_suppressions (email, reason) values ('bob@mail.example', 'unsubscribed')`);
  await q(`insert into webinar_attendees (email, name) values ('di@mail.example', 'Di D')`);
  await q(`insert into settings (key, value) values ('nurture_go', 'yes')`);
  const r1 = await nurtureTick({ now, trickleMs: 0 });
  assert.equal(r1.sent, 3);   // T1 → ann, di; TW → ann (di attended, bob suppressed, cy never verified)
  const r2 = await nurtureTick({ now: new Date(+now + 15 * 60e3), trickleMs: 0 });
  assert.equal(r2.sent, 0);
  const sends = (await q(`select email_id, recipient from nurture_sends where status = 'sent' order by 1, 2`)).rows.map((x) => `${x.email_id}:${x.recipient}`);
  assert.deepEqual(sends, ['T1:ann@mail.example', 'T1:di@mail.example', 'TW:ann@mail.example']);
  await assert.rejects(q(`insert into nurture_sends (email_id, recipient, status, region) values ('T1', 'ANN@mail.example', 'sent', 'IN')`), /nurture_sends_once/);
  const paused = await (async () => { await q(`update settings set value = 'no' where key = 'nurture_go'`); return nurtureTick({ now }); })();
  assert.match(paused.skipped, /off/);
});

test('engine run: at most 20 WhatsApp messages per run (jrSend_ maxPerTick); email still goes, the rest is logged', async () => {
  const at = await businessTime(0, 11);
  for (let i = 0; i < 25; i++) {
    await tx((c) => appendLeadEvent(c, { source: 'website', ts: at, utm: {}, first: {}, idempotencyKey: `cap-${i}`,
      name: `Cap Person ${i}`, email: `cap${i}@mail.example`, phone: String(9822200000 + i), cc: '91', tag: 'book-demo', country: 'India' }));
  }
  await ingestNewEvents({ alerts: false, clockFromRow: true });
  await processDue({ now: new Date(+at + 60e3), maxSends: 100 });
  const count = async (where) => (await q(`select count(*)::int as n from messages where ${where}`)).rows[0].n;
  assert.equal(await count(`channel = 'whatsapp' and status = 'sent'`), 20);
  assert.equal(await count(`channel = 'whatsapp' and status = 'skipped' and detail like 'cap: max 20 WhatsApp per run'`), 5);
  assert.equal(await count(`channel = 'email' and status = 'sent'`), 25);
});

test('email tracker: a send refused by the receiving server counts as sent + bounced, never as delivered', async () => {
  await sendTracked({ to: 'ok@mail.example', subject: 'Hi', inner: '<p>Hi</p>', templateKey: 'demo#1', campaign: 'drip:demo' });
  await sendTracked({ to: 'gone@bounce.test', subject: 'Hi', inner: '<p>Hi</p>', templateKey: 'demo#1', campaign: 'drip:demo' });
  const row = (await byCampaign()).find((r) => r.campaign === 'drip:demo');
  assert.equal(row.sent, 2);
  assert.equal(row.delivered, 1);
  assert.equal(row.bounced, 1);
});
