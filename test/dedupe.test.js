// Dedupe: the follow-up engine (one drip per person, 14-day window, unverified → confirmed) and LeadsClean
// (same email OR same last-10 phone digits = one person; highest stage wins; unverified rows hidden once verified;
// repeats within 14 days merged; call queue reasons).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, q, tx, closePool } from './helpers.js';
import { appendLeadEvent } from '../src/ingest/rawlog.js';
import { ingestNewEvents } from '../src/engine/enrol.js';
import { rebuildClean } from '../src/clean/leadsClean.js';

const DAY = 86400e3;
let n = 0;
async function lead(fields, daysAgo = 0) {
  const ts = new Date(Date.now() - daysAgo * DAY);
  await tx((c) => appendLeadEvent(c, { source: 'website', ts, utm: {}, first: {}, idempotencyKey: `t${++n}`, ...fields }));
}
const people = async () => (await q('select * from people order by person_id')).rows;

before(() => resetDb());
beforeEach(() => resetDb());
after(() => closePool());

test('engine: one follow-up per person; a repeat within 14 days is counted, not re-enrolled', async () => {
  await lead({ name: 'Maya Pillai', email: 'maya@mail.example', phone: '9861111111', cc: '91', tag: 'book-demo', country: 'India' }, 2);
  await lead({ name: 'Maya Pillai', email: 'MAYA@mail.example', phone: '', cc: '', tag: 'book-demo', country: 'India' }, 1);
  await ingestNewEvents({ alerts: false, clockFromRow: true });
  const f = (await q(`select * from followups`)).rows;
  assert.equal(f.length, 1);
  assert.equal(f[0].repeats, 2);
  assert.equal(f[0].sequence, 'demo');
  assert.equal(f[0].status, 'active');
});

test('engine: an unverified webinar start is held (nothing sent) and confirmed when the code is entered', async () => {
  await lead({ name: 'Omar Ali', email: 'omar@mail.example', tag: 'webinar-ai-unverified' }, 0.01);
  await ingestNewEvents({ alerts: false });
  assert.equal((await q(`select status from followups`)).rows[0].status, 'unverified');
  await lead({ name: 'Omar Ali', email: 'omar@mail.example', tag: 'webinar-ai' }, 0);
  await ingestNewEvents({ alerts: false });
  const f = (await q(`select * from followups`)).rows;
  assert.equal(f.length, 1);
  assert.equal(f[0].status, 'active');
  assert.equal(f[0].tag, 'webinar-ai');
  assert.equal(f[0].sequence, 'webinar');
});

test('engine: a different course restarts the drip for that course; the same course is only noted', async () => {
  await lead({ name: 'Leela Rao', email: 'leela@mail.example', tag: 'syllabus-ds' }, 3);
  await ingestNewEvents({ alerts: false, clockFromRow: true });
  await lead({ name: 'Leela Rao', email: 'leela@mail.example', tag: 'syllabus-aie' }, 1);
  await ingestNewEvents({ alerts: false, clockFromRow: true });
  const f = (await q(`select * from followups`)).rows[0];
  assert.equal(f.course_code, 'AIE');
  assert.equal(f.next_step, 1);
  assert.match(f.notes, /now interested in AIE/);
});

test('LeadsClean: same email OR same last-10 phone = one person (0-prefixed, +91 and bare numbers merge)', async () => {
  await lead({ name: 'Dev Shah', email: 'dev@mail.example', phone: '9870000001', cc: '91', tag: 'enquiry' }, 5);
  await lead({ name: 'Dev Shah', email: 'dev.work@company.example', phone: '09870000001', cc: '', tag: 'book-demo' }, 4);     // other email, same phone
  await lead({ name: 'D Shah', email: 'dev@mail.example', phone: '', cc: '', tag: 'syllabus-aie' }, 3);                       // same email, no phone
  await lead({ name: 'Someone Else', email: 'else@mail.example', phone: '9870000002', cc: '91', tag: 'enquiry' }, 3);
  await rebuildClean();
  const ps = await people();
  assert.equal(ps.length, 2);
  const dev = ps.find((p) => p.email.startsWith('dev'));
  assert.equal(dev.submissions, 3);
  assert.match(dev.other_emails, /@/);
  assert.equal(dev.stage, 'Booked a 1:1 call');          // highest stage wins over enquiry / syllabus
});

test('LeadsClean: unverified rows are hidden once the person verifies; kept (and queued for a call) when they never do', async () => {
  await lead({ name: 'Vera One', email: 'vera@mail.example', phone: '9871111111', cc: '91', tag: 'webinar-ai-unverified' }, 2);
  await lead({ name: 'Vera One', email: 'vera@mail.example', phone: '9871111111', cc: '91', tag: 'webinar-ai' }, 2 - 0.01);
  await lead({ name: 'Nina Two', email: 'nina@mail.example', phone: '9872222222', cc: '91', tag: 'webinar-ai-unverified' }, 1);
  await rebuildClean();
  const clean = (await q(`select email, status from leads_clean order by email`)).rows;
  assert.deepEqual(clean.map((r) => [r.email, r.status]), [['nina@mail.example', 'code not entered'], ['vera@mail.example', 'verified']]);
  const cq = (await q(`select email, priority, reason from call_queue`)).rows;
  assert.equal(cq.length, 1);
  assert.equal(cq[0].email, 'nina@mail.example');
  assert.match(cq[0].reason, /never entered the email code/);
  assert.equal(cq[0].priority, 2);                        // webinar = priority 2, demo = 1
});

test('LeadsClean: the same action again within 14 days is one row with times = 2; later it is a new row', async () => {
  await lead({ name: 'Ken Iyer', email: 'ken@mail.example', tag: 'book-demo' }, 30);
  await lead({ name: 'Ken Iyer', email: 'ken@mail.example', tag: 'book-demo' }, 25);
  await lead({ name: 'Ken Iyer', email: 'ken@mail.example', tag: 'book-demo' }, 2);
  await rebuildClean();
  const rows = (await q(`select times from leads_clean where email = 'ken@mail.example' order by first_at`)).rows.map((r) => r.times);
  assert.deepEqual(rows, [2, 1]);
});

test('LeadsClean: team/test rows and junk emails without a phone are left out; phone-only chat leads go to the call queue', async () => {
  await lead({ name: 'Test Person', email: 'tester@mail.example', tag: 'enquiry' }, 1);
  await lead({ name: 'Ops', email: 'ops@brightpath.example', tag: 'enquiry' }, 1);
  await lead({ name: 'Typo', email: 'typo@gmial.com', tag: 'enquiry' }, 1);
  await lead({ name: 'Chat Only', email: '', phone: '9873333333', cc: '91', tag: 'chatbot-chat', source: 'chatbot' }, 1);
  await rebuildClean();
  const ps = await people();
  assert.equal(ps.length, 1);
  assert.equal(ps[0].name, 'Chat Only');
  const cq = (await q('select priority, reason from call_queue')).rows[0];
  assert.equal(cq.priority, 1);
  assert.match(cq.reason, /no email/);
  const run = (await q('select quality from clean_runs order by id desc limit 1')).rows[0];
  const quality = Object.fromEntries(run.quality.map((r) => [r[0], r[1]]));
  assert.equal(quality['Team / test rows left out'], 2);
  assert.equal(quality['Junk email rows left out'], 1);
});

test('LeadsClean: people who said STOP or bounced are marked do-not-contact and not queued for calls', async () => {
  await lead({ name: 'Stop Me', email: 'stopme@mail.example', phone: '9874444444', cc: '91', tag: 'webinar-ai-unverified' }, 1);
  await q(`insert into stop_requests (phone10, wa_number) values ('9874444444', '919874444444')`);
  await rebuildClean();
  const p = (await people())[0];
  assert.equal(p.do_not_contact, 'said STOP');
  assert.equal((await q('select count(*)::int as n from call_queue')).rows[0].n, 0);
});
