// Pure functions: phone parsing, identity keys, junk emails, course codes, cron, filters, delays, CAPI event ids.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.js';
import { parsePhone, waNumber, last10, countryFor } from '../src/lib/phone.js';
import { idsFor, isTestLead, isAdFormTest } from '../src/lib/identity.js';
import { isJunkEmail } from '../src/clean/leadsClean.js';
import { courseCode, utmOf } from '../src/lib/course.js';
import { parseCron, nextRun } from '../src/worker/cron.js';
import { parseFilter } from '../src/http/views.js';
import { parseDelay } from '../src/engine/refdata.js';
import { eventIdFor } from '../src/capi/capi.js';
import { parseCsv } from '../src/ingest/csv.js';
import { STOP_RE } from '../src/suppression/stopRequests.js';
import { quizAnswers, scoreLead } from '../src/engine/score.js';
import { parseSheetDate } from '../src/lib/dates.js';

test('phone parsing follows the original rules (+cc, bare 10 digits, 91-prefixed 12 digits, Meta p: prefix)', () => {
  assert.deepEqual(parsePhone('+91 98765 43210'), { cc: '91', num: '9876543210' });
  assert.deepEqual(parsePhone('9876543210'), { cc: '91', num: '9876543210' });
  assert.deepEqual(parsePhone('919876543210'), { cc: '91', num: '9876543210' });
  assert.deepEqual(parsePhone('p:+919876543210'), { cc: '91', num: '9876543210' });
  assert.deepEqual(parsePhone('+1 4155550123'), { cc: '1', num: '4155550123' });
  assert.deepEqual(parsePhone('+447700900123'), { cc: '44', num: '7700900123' });
  assert.equal(parsePhone('').num, '');
});

test('a 0-prefixed number, a +91 number and a bare number are the same person (last 10 digits)', () => {
  const a = parsePhone('09876543210'); const b = parsePhone('+91 98765 43210'); const c = parsePhone('9876543210');
  assert.equal(last10(a.cc + a.num), '9876543210');
  assert.equal(last10(b.cc + b.num), last10(c.cc + c.num));
  assert.deepEqual(idsFor('', '09876543210'), idsFor('', '+919876543210'));
});

test('identity keys: lower-case valid email + last 10 digits (7+ digits)', () => {
  assert.deepEqual(idsFor(' Priya@Mail.Example ', '+91 98765 43210'), ['e:priya@mail.example', 'p:9876543210']);
  assert.deepEqual(idsFor('not-an-email', '12345'), []);
});

test('test / team rows are recognised', () => {
  assert.equal(isTestLead('Test Lead', 'a@b.example'), true);
  assert.equal(isTestLead('Priya', 'ops@brightpath.example'), true);
  assert.equal(isTestLead('Priya', 'test.user@mail.example'), true);
  assert.equal(isTestLead('Priya Sharma', 'priya@mail.example'), false);
  assert.equal(isAdFormTest('<test lead: dummy data for full_name>', 'test@meta.com'), true);
});

test('junk emails (typos) are detected like LeadsClean', () => {
  assert.equal(isJunkEmail('a@gmial.com'), true);
  assert.equal(isJunkEmail('a@outlook.con'), true);
  assert.equal(isJunkEmail('abc@x.com'), true);
  assert.equal(isJunkEmail('priya@gmail.example'), false);
});

test('course code from text or page path, first rule wins', () => {
  assert.equal(courseCode('Interested in the AI Engineer programme'), 'AIE');
  assert.equal(courseCode('/courses/data-science'), 'DS');
  assert.equal(courseCode('power bi and sql'), 'DA');
  assert.equal(utmOf('https://x.example/p?fbclid=abc').source, 'facebook');
});

test('country from ISO code, else from dial code; WhatsApp number', () => {
  assert.equal(countryFor('IN', ''), 'India');
  assert.equal(countryFor('', '44'), 'United Kingdom');
  assert.equal(waNumber('91', '9876543210'), '919876543210');
});

test('dates: day-first (chatbot) vs month-first (popup) in the business time zone', () => {
  const a = parseSheetDate('03/04/2026 10:00:00', 'dmy', 'Asia/Kolkata');
  const b = parseSheetDate('04/03/2026 10:00:00', 'mdy', 'Asia/Kolkata');
  assert.equal(+a, +b);
  assert.equal(a.toISOString(), '2026-04-03T04:30:00.000Z');
});

test('cron: */15, fixed times and day-of-week in a time zone', () => {
  const c = parseCron('*/15 * * * *');
  assert.ok(c.m.has(0) && c.m.has(45) && !c.m.has(5));
  const n = nextRun('30 2 * * *', new Date('2026-12-16T00:00:00Z'), 'Asia/Kolkata');
  assert.equal(n.toISOString(), '2026-12-16T21:00:00.000Z');   // 02:30 IST next day
  assert.throws(() => parseCron('* * *'));
});

test('grid filters: text contains, exact, not, numeric comparisons, blank', () => {
  assert.deepEqual(parseFilter('text', 'abc'), { op: 'like', value: 'abc' });
  assert.deepEqual(parseFilter('text', '=abc'), { op: '=', value: 'abc' });
  assert.deepEqual(parseFilter('text', '!abc'), { op: 'notlike', value: 'abc' });
  assert.deepEqual(parseFilter('int', '>=5'), { op: '>=', value: '5' });
  assert.deepEqual(parseFilter('date', '(blank)'), { op: 'blank' });
  assert.equal(parseFilter('text', '  '), null);
});

test('sequence delays: now, hours, days, relative to the event', () => {
  assert.deepEqual(parseDelay('0h'), { ms: 0, event: false });
  assert.deepEqual(parseDelay('3d'), { ms: 3 * 86400e3, event: false });
  assert.deepEqual(parseDelay('event-2h'), { ms: -2 * 3600e3, event: true });
  assert.equal(parseDelay('soon'), null);
});

test('CAPI event id: one per person per tag, case-insensitive', () => {
  assert.equal(eventIdFor('A@B.example', 'webinar-ai'), eventIdFor('a@b.example', 'WEBINAR-AI'));
  assert.notEqual(eventIdFor('a@b.example', 'webinar-ai'), eventIdFor('a@b.example', 'book-demo'));
  assert.match(eventIdFor('a@b.example', 'x'), /^le_[0-9a-f]{32}$/);
});

test('CSV parser: quotes, commas, CRLF, BOM', () => {
  assert.deepEqual(parseCsv('﻿name,email\r\n"Sharma, Priya",p@x.example\r\n"say ""hi""",q@x.example\n'), [['name', 'email'], ['Sharma, Priya', 'p@x.example'], ['say "hi"', 'q@x.example']]);
});

test('STOP detection (StopRequests regex)', () => {
  for (const t of ['STOP', 'stop', 'Unsubscribe', 'please stop these messages', 'opt-out']) assert.ok(STOP_RE.test(t), t);
  for (const t of ['Yes please call me', 'when does it start?']) assert.ok(!STOP_RE.test(t), t);
});

test('lead score: quiz answers, home country and repeats raise it', () => {
  assert.ok(Object.keys(quizAnswers('goal=switch; experience=3-5 years')).length >= 2);
  const a = scoreLead({ tag: 'book-demo', country: 'India', phone: '9876543210', email: 'a@b.example' }, 1);
  const b = scoreLead({ tag: 'book-demo', country: 'India', phone: '9876543210', email: 'a@b.example' }, 3);
  assert.ok(b.score >= a.score);
});
