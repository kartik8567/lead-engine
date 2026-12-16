// Ingestion against real Postgres through the HTTP layer: signatures, validation, idempotency, OTP, sync rules.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { resetDb, q, closePool, sign, memoryOutbox } from './helpers.js';
import { createApp } from '../src/http/app.js';
import { syncSources } from '../src/ingest/sync.js';
import { ingestNewEvents } from '../src/engine/enrol.js';
import { importCsv } from '../src/ingest/csv.js';

const app = createApp();
const post = (path, body, headers = {}) => {
  const raw = JSON.stringify(body);
  return request(app).post(path).set('Content-Type', 'application/json').set({ 'X-Signature': sign(raw), ...headers }).send(raw);
};
const count = async (sql, p) => (await q(sql, p)).rows[0].n;

before(() => resetDb());
after(() => closePool());

test('webhook without a valid signature is refused', async () => {
  const res = await request(app).post('/webhooks/leads').set('Content-Type', 'application/json').set('X-Signature', 'sha256=bad').send({ email: 'a@mail.example' });
  assert.equal(res.status, 401);
  assert.equal(await count('select count(*)::int as n from inbound_submissions'), 0);
});

test('invalid payload is a 400 with field errors, nothing stored', async () => {
  const res = await post('/webhooks/leads', { name: 'No contact' });
  assert.equal(res.status, 400);
  assert.ok(res.body.details);
  assert.equal(await count('select count(*)::int as n from inbound_submissions'), 0);
});

test('the same lead delivered twice is stored once (staging and raw log)', async () => {
  const body = { id: 'crm-123', name: 'Asha Rao', email: 'asha.rao@mail.example', phone: '+91 9811111111', tag: 'enquiry' };
  const a = await post('/webhooks/leads', body);
  const b = await post('/webhooks/leads', body);
  assert.equal(a.status, 202);
  assert.equal(b.status, 200);
  assert.equal(b.body.duplicate, true);
  assert.equal(await count(`select count(*)::int as n from inbound_submissions where source = 'push'`), 1);
  await syncSources();
  await syncSources();
  assert.equal(await count(`select count(*)::int as n from lead_events where email_norm = 'asha.rao@mail.example'`), 1);
  const s = (await q(`select status, result from inbound_submissions where external_id = 'crm-123'`)).rows[0];
  assert.equal(s.status, 'added');
});

test('Meta lead ads webhook: signed, each lead id handled once, routed by form profile', async () => {
  const body = JSON.stringify({ object: 'page', entry: [{ changes: [{ field: 'leadgen', value: { leadgen_id: '5550001' } }, { field: 'leadgen', value: { leadgen_id: '5550001' } }] }] });
  const bad = await request(app).post('/webhooks/meta/leadgen').set('Content-Type', 'application/json').set('X-Hub-Signature-256', 'sha256=00').send(body);
  assert.equal(bad.status, 401);
  const ok = await request(app).post('/webhooks/meta/leadgen').set('Content-Type', 'application/json').set('X-Hub-Signature-256', sign(body)).send(body);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.staged, 1);
  assert.equal(ok.body.duplicate, 1);
  await syncSources();
  const row = (await q(`select tag, page, utm_source, placement, source_ref from lead_events where source = 'meta_form'`)).rows[0];
  assert.ok(row, 'lead in the raw log');
  assert.equal(row.page, 'meta-instant-form');
  assert.equal(row.source_ref, '5550001');
  assert.match(row.placement, /^instant form · /);
});

test('Meta handshake answers the challenge only with the right token', async () => {
  const ok = await request(app).get('/webhooks/meta/leadgen').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '42' });
  assert.equal(ok.text, '42');
  const no = await request(app).get('/webhooks/meta/leadgen').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '42' });
  assert.equal(no.status, 403);
});

test('website OTP: unknown tag refused, wrong code counts down, right code writes one raw row', async () => {
  const bad = await request(app).post('/api/public/otp/send').send({ email: 'neha@mail.example', tag: 'not-a-form' });
  assert.equal(bad.body.status, 'error');
  const sent = await request(app).post('/api/public/otp/send').send({ email: 'neha@mail.example', tag: 'book-demo' });
  assert.equal(sent.body.status, 'sent');
  const again = await request(app).post('/api/public/otp/send').send({ email: 'neha@mail.example', tag: 'book-demo' });
  assert.match(again.body.message, /wait/i, '45 s cooldown');
  const code = /(\d{6})/.exec(memoryOutbox.at(-1).subject)[1];
  const wrong = await request(app).post('/api/public/otp/verify').send({ email: 'neha@mail.example', tag: 'book-demo', code: code === '000000' ? '111111' : '000000' });
  assert.equal(wrong.body.status, 'invalid');
  assert.match(wrong.body.message, /4 attempts left/);
  const ok = await request(app).post('/api/public/otp/verify').send({ email: 'neha@mail.example', tag: 'book-demo', code, name: 'Neha Iyer', phone: '9822222222', countryCode: '91', country: 'India' });
  assert.equal(ok.body.status, 'verified');
  const reuse = await request(app).post('/api/public/otp/verify').send({ email: 'neha@mail.example', tag: 'book-demo', code });
  assert.notEqual(reuse.body.status, 'verified', 'a code works once');
  assert.equal(await count(`select count(*)::int as n from lead_events where email_norm = 'neha@mail.example' and tag = 'book-demo'`), 1);
});

test('webinar "started" row: tag-unverified, one per 30 minutes, form cannot send -unverified itself', async () => {
  const p = { email: 'kiran@mail.example', tag: 'webinar-ai', name: 'Kiran Das', phone: '919833333333' };
  assert.equal((await request(app).post('/api/public/webinar-start').send(p)).body.status, 'saved');
  assert.equal((await request(app).post('/api/public/webinar-start').send(p)).body.repeat, true);
  assert.equal((await request(app).post('/api/public/webinar-start').send({ ...p, tag: 'webinar-ai-unverified' })).body.status, 'error');
  const r = (await q(`select tag, phone_cc, phone from lead_events where email_norm = 'kiran@mail.example'`)).rows;
  assert.equal(r.length, 1);
  assert.equal(r[0].tag, 'webinar-ai-unverified');
  assert.equal(r[0].phone_cc, '91');                 // 12 digits starting 91 with no code → cc 91
  assert.equal(r[0].phone, '9833333333');
});

test('sync rules: test rows, exclusion list, chatbot family seen once, unverified person held', async () => {
  await q(`insert into exclusions (id_key, value) values ('e:blocked@mail.example', 'blocked@mail.example')`);
  const chat = (id, data) => post('/webhooks/chatbot', { kind: 'lead', id, data });
  await chat('c1', { type: 'Chat lead', name: 'Test User', email: 'x1@mail.example', 'whatsapp_/_phone': '9844444441' });
  await chat('c2', { type: 'Chat lead', name: 'Blocked Person', email: 'blocked@mail.example', 'whatsapp_/_phone': '9844444442' });
  await chat('c3', { type: 'Callback request', name: 'Ravi Menon', email: 'ravi@mail.example', 'whatsapp_/_phone': '09844444443', page: 'https://site.example/courses/data-science' });
  await chat('c4', { type: 'Chat lead', name: 'Ravi Menon', email: 'ravi@mail.example', 'whatsapp_/_phone': '+91 98444 44443' });
  await chat('c5', { type: 'Student support', name: 'Old Student', email: 'old@mail.example' });
  await syncSources();
  const st = Object.fromEntries((await q(`select external_id, status, result from inbound_submissions where source = 'chatbot'`)).rows.map((r) => [r.external_id, r]));
  assert.equal(st.c1.status, 'skipped'); assert.match(st.c1.result, /test/);
  assert.equal(st.c2.status, 'skipped'); assert.match(st.c2.result, /exclude/i);
  assert.equal(st.c3.status, 'added');
  assert.equal(st.c4.status, 'skipped'); assert.match(st.c4.result, /already in the raw log from chatbot/);
  assert.equal(st.c5.status, 'skipped'); assert.match(st.c5.result, /student support/);
  const row = (await q(`select tag, course_code from lead_events where email_norm = 'ravi@mail.example'`)).rows[0];
  assert.equal(row.tag, 'chatbot-callback');
  assert.equal(row.course_code, 'DS');

  // held: the person's latest follow-up is "unverified" (started a webinar sign-up, no code yet)
  await request(app).post('/api/public/webinar-start').send({ email: 'held@mail.example', tag: 'webinar-ai', name: 'Held One' });
  await ingestNewEvents({ alerts: false });
  await post('/webhooks/leads', { id: 'p-held', name: 'Held One', email: 'held@mail.example', tag: 'enquiry' });
  await syncSources();
  assert.equal((await q(`select status from inbound_submissions where external_id = 'p-held'`)).rows[0].status, 'held');
});

test('CSV import: same file twice stores each row once; junk rows are reported, not dropped silently', async () => {
  const csv = 'Name,Email,Phone,Tag\nAnil Kumar,anil@mail.example,+91 9855555555,enquiry\nNo Contact,not-an-email,,enquiry\n';
  const a = await importCsv(csv, { fileName: 'fair.csv' });
  const b = await importCsv(csv, { fileName: 'fair.csv' });
  assert.equal(a.staged, 2);
  assert.equal(b.duplicate, 2);
  await syncSources();
  const rows = (await q(`select status, result from inbound_submissions where source = 'csv' order by id`)).rows;
  assert.equal(rows[0].status, 'added');
  assert.equal(rows[1].status, 'skipped');
  assert.match(rows[1].result, /no email\/phone/);
});

test('the raw log is append-only: UPDATE and DELETE are refused by the database', async () => {
  await assert.rejects(q(`update lead_events set name = 'x'`), /append-only/);
  await assert.rejects(q(`delete from lead_events`), /append-only/);
});
