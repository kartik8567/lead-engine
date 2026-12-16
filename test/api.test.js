// Dashboard API: auth, roles, CSRF, the spreadsheet views (sort / filter whitelist / pagination / CSV), health;
// plus the drip engine end to end, conversions API and CRM push against real Postgres.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { resetDb, q, tx, closePool, memoryOutbox, businessTime } from './helpers.js';
import { createApp } from '../src/http/app.js';
import { createUser } from '../src/http/auth.js';
import { appendLeadEvent } from '../src/ingest/rawlog.js';
import { ingestNewEvents } from '../src/engine/enrol.js';
import { processDue } from '../src/engine/drip.js';
import { rebuildClean } from '../src/clean/leadsClean.js';
import { capiCollect, capiRun } from '../src/capi/capi.js';
import { crmPush } from '../src/crm/push.js';

const app = createApp();
async function login(email, password) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ email, password });
  return { agent, csrf: res.body.csrf, res };
}

before(async () => {
  await resetDb();
  await createUser({ email: 'admin@brightpath.example', name: 'Admin', role: 'admin', password: 'admin-password-1' });
  await createUser({ email: 'viewer@brightpath.example', name: 'Viewer', role: 'viewer', password: 'viewer-password-1' });
});
after(() => closePool());

test('health: /healthz always, /readyz checks the database', async () => {
  assert.equal((await request(app).get('/healthz')).status, 200);
  const r = await request(app).get('/readyz');
  assert.equal(r.status, 200);
  assert.ok(r.headers['x-request-id']);
});

test('login: wrong password 401, cookie is httpOnly + SameSite, no session = 401', async () => {
  assert.equal((await login('admin@brightpath.example', 'nope')).res.status, 401);
  assert.equal((await login('nobody@brightpath.example', 'nope')).res.status, 401);
  const { res } = await login('admin@brightpath.example', 'admin-password-1');
  assert.equal(res.status, 200);
  const cookie = res.headers['set-cookie'][0];
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.equal((await request(app).get('/api/views/people')).status, 401);
});

test('roles and CSRF: a viewer cannot flip switches; an admin needs the CSRF header', async () => {
  const v = await login('viewer@brightpath.example', 'viewer-password-1');
  assert.equal((await v.agent.put('/api/settings/nurture_go').set('X-CSRF-Token', v.csrf).send({ value: 'yes' })).status, 403);
  assert.equal((await v.agent.get('/api/views/audit_log')).status, 403);
  const a = await login('admin@brightpath.example', 'admin-password-1');
  assert.equal((await a.agent.put('/api/settings/nurture_go').send({ value: 'yes' })).status, 403, 'no CSRF header');
  assert.equal((await a.agent.put('/api/settings/nurture_go').set('X-CSRF-Token', a.csrf).send({ value: 'maybe' })).status, 400);
  assert.equal((await a.agent.put('/api/settings/nurture_go').set('X-CSRF-Token', a.csrf).send({ value: 'yes' })).status, 200);
  const audit = (await q(`select actor, action from audit_log where action = 'setting'`)).rows[0];
  assert.equal(audit.actor, 'admin@brightpath.example');
});

test('drip engine: step 1 goes by email + WhatsApp at once, tracked; quiet hours send nothing', async () => {
  const at = await businessTime(0, 11);
  await tx((c) => appendLeadEvent(c, { source: 'website', ts: new Date(+at - 60e3), name: 'Rhea Kapoor', email: 'rhea@mail.example', phone: '9890000001', cc: '91', country: 'India', tag: 'book-demo', utm: { source: 'facebook' }, first: {}, idempotencyKey: 'd1' }));
  await ingestNewEvents({ alerts: false, clockFromRow: true });
  const quiet = await processDue({ now: await businessTime(0, 22) });
  assert.equal(quiet.skipped, 'quiet hours');
  const r = await processDue({ now: at });
  assert.equal(r.sends, 2);
  const msgs = (await q(`select channel, status, template_key from messages where lead_id is not null order by channel`)).rows;
  assert.deepEqual(msgs.map((m) => [m.channel, m.status, m.template_key]), [['email', 'sent', 'demo#1'], ['whatsapp', 'sent', 'demo#1']]);
  const html = memoryOutbox.find((m) => m.to === 'rhea@mail.example').html;
  assert.match(html, /\/t\/o\/[0-9a-f-]+\.gif/, 'open pixel');
  assert.match(html, /\/u\//, 'unsubscribe link');
  const f = (await q('select next_step, steps_sent from followups')).rows[0];
  assert.equal(f.next_step, 2);
  assert.equal(f.steps_sent, 1);
});

test('views: whitelisted sort + filters + pagination; unknown columns ignored; CSV export escapes formulas', async () => {
  await tx((c) => appendLeadEvent(c, { source: 'website', ts: new Date(), name: '=HYPERLINK("x")', email: 'csv@mail.example', tag: 'enquiry', utm: {}, first: {}, idempotencyKey: 'v1' }));
  await rebuildClean();
  const a = await login('viewer@brightpath.example', 'viewer-password-1');
  const r = await a.agent.get('/api/views/lead_events').query({ sort: 'email; drop table users', 'f.tag': '=enquiry', pageSize: 1 });
  assert.equal(r.status, 200);
  assert.equal(r.body.rows.length, 1);
  assert.equal(r.body.pageSize, 1);
  assert.ok(r.body.total >= 1);
  const n = await a.agent.get('/api/views/lead_events').query({ 'f.id': '>abc' });
  assert.equal(n.status, 400);
  const csv = await a.agent.get('/api/views/lead_events').query({ format: 'csv', 'f.email': 'csv@' });
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.text, /'=HYPERLINK/);
  const people = await a.agent.get('/api/views/people');
  assert.equal(people.status, 200);
  const facets = await a.agent.get('/api/views/lead_events/facets/tag');
  assert.ok(facets.body.some((f) => f.value === 'enquiry'));
  const tracker = await a.agent.get('/api/views/email_campaigns');
  assert.equal(tracker.status, 200);
  assert.ok(tracker.body.rows.some((row) => row.campaign === 'drip:demo'));
});

test('conversions API: only confirmed, paid-Meta, non-home-country sign-ups under 7 days; hashed; sent once', async () => {
  await resetDb(); // count skips on this test's rows only
  const now = new Date();
  const row = (k, f) => tx((c) => appendLeadEvent(c, { source: 'website', ts: new Date(+now - 3600e3), utm: { source: 'facebook' }, first: {}, idempotencyKey: k, name: 'Sam Lee', city: 'London', ...f }));
  await row('c1', { email: 'uk@mail.example', tag: 'webinar-ai', country: 'United Kingdom', phone: '7700900123', cc: '44', ip: '203.0.113.9' });
  await row('c2', { email: 'in@mail.example', tag: 'webinar-ai', country: 'India' });
  await row('c3', { email: 'unv@mail.example', tag: 'webinar-ai-unverified', country: 'United Kingdom' });
  await row('c4', { email: 'org@mail.example', tag: 'webinar-ai', country: 'United Kingdom', utm: { source: 'google' } });
  await row('c5', { email: 'uk@mail.example', tag: 'webinar-ai', country: 'United Kingdom' });
  const got = await capiCollect({ now });
  assert.equal(got.events.length, 1);
  assert.equal(got.skipped.home, 1);
  assert.equal(got.skipped.unverified, 1);
  assert.equal(got.skipped.notMeta, 1);
  assert.equal(got.skipped.sent, 1);
  const ev = got.events[0].event;
  assert.match(ev.user_data.em[0], /^[0-9a-f]{64}$/);
  assert.match(ev.user_data.ph[0], /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(ev).includes('uk@mail.example'), 'no plain email leaves');
  assert.equal((await capiRun({ now })).sent, 1);
  assert.equal((await capiCollect({ now })).events.length, 0, 'never twice');
});

test('CRM push: each call-queue person once per reason, idempotent across runs', async () => {
  await tx((c) => appendLeadEvent(c, { source: 'website', ts: new Date(), name: 'Pia Nair', email: 'pia@mail.example', phone: '9890000009', cc: '91', tag: 'book-demo-unverified', utm: {}, first: {}, idempotencyKey: 'crm1' }));
  await rebuildClean();
  const a = await crmPush();
  assert.ok(a.added >= 1);
  assert.equal(a.pushed, a.added);
  const b = await crmPush();
  assert.equal(b.added, 0);
  assert.equal(b.pushed, 0);
  const p = (await q(`select status, payload from crm_pushes where payload->>'email' = 'pia@mail.example'`)).rows[0];
  assert.equal(p.status, 'sent');
});
