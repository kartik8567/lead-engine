// Website forms: email OTP (send / verify) and "webinar sign-up started" rows, ported from the OTP backend
// (handleSendOtp_, handleVerifyOtp_, handleWebinarStart_). Verified sign-ups go straight to the raw log, like the
// original appendLeadRow_; the follow-up engine picks them up from there.
import { createHash, randomInt } from 'node:crypto';
import { env } from '../config/env.js';
import { brand } from '../config/brand.js';
import { tx, q } from '../db/pool.js';
import { isValidEmail, normEmail } from '../lib/identity.js';
import { digits } from '../lib/phone.js';

import { sendEmail, emailLayout } from '../providers/mailer.js';
import { appendLeadEvent } from './rawlog.js';

export const OTP = { TTL_SECONDS: 600, COOLDOWN_SECONDS: 45, MAX_ATTEMPTS: 5, MAX_FIELD: 100 };
const UNVERIFIED_RE = /-unverified$/;
const cap = (v) => String(v ?? '').trim().slice(0, OTP.MAX_FIELD);
const codeHash = (tag, email, code) => createHash('sha256').update(`${env().SESSION_SECRET}|${tag}|${email}|${code}`).digest('hex');

export const tagAllowed = (tag) => brand().allowedFormTags.includes(tag);

/** Attribution / quiz fields from the site (camelCase) or a tool (snake_case). */
function leadEngineFields(p) {
  const g = (a, b) => cap(p[a] ?? p[b] ?? '');
  return {
    utm: { source: g('utmSource', 'utm_source'), medium: g('utmMedium', 'utm_medium'), campaign: g('utmCampaign', 'utm_campaign'), content: g('utmContent', 'utm_content'), term: g('utmTerm', 'utm_term') },
    landing: g('landingPage', 'landing_page'), referrer: g('referrer', 'referrer'), page: g('page', 'page'), placement: g('placement', 'placement'),
    first: { source: g('firstSource', 'first_source'), medium: g('firstMedium', 'first_medium'), campaign: g('firstCampaign', 'first_campaign'), landing: g('firstLanding', 'first_landing'), seen: g('firstSeen', 'first_seen') },
    pagesViewed: g('pagesViewed', 'pages_viewed'), visits: g('visits', 'visits'), device: g('device', 'device'), quiz: g('quiz', 'quiz'),
  };
}

export async function sendOtp({ email, tag }, now = new Date()) {
  email = normEmail(email); tag = String(tag ?? '').trim();
  if (!isValidEmail(email)) return { status: 'error', message: 'Please enter a valid email address.' };
  if (!tagAllowed(tag)) return { status: 'error', message: 'Unrecognized submission source.' };
  const code = String(randomInt(100000, 1000000));
  const r = await q(`insert into otp_codes (tag, email, code_hash, attempts, expires_at, cooldown_until) values ($1, $2, $3, 0, $4, $5)
    on conflict (tag, email) do update set code_hash = excluded.code_hash, attempts = 0, expires_at = excluded.expires_at, cooldown_until = excluded.cooldown_until
    where otp_codes.cooldown_until <= $6 returning tag`,
  [tag, email, codeHash(tag, email, code), new Date(+now + OTP.TTL_SECONDS * 1000), new Date(+now + OTP.COOLDOWN_SECONDS * 1000), now]);
  if (!r.rowCount) return { status: 'error', message: 'Please wait a moment before requesting another code.' };
  const b = brand();
  const sent = await sendEmail({
    to: email, subject: `${code} is your ${b.shortName} verification code`,
    html: emailLayout({ inner: `<p>Your verification code is</p><p style="font-size:30px;font-weight:700;letter-spacing:6px;margin:8px 0 16px">${code}</p><p>It expires in 10 minutes. If you did not ask for it, ignore this email.</p>`, title: 'Verification code' }),
  });
  if (!sent.ok) return { status: 'error', message: 'Could not send the code right now. Please try again.' };
  return { status: 'sent' };
}

export async function verifyOtp(p, now = new Date()) {
  const email = normEmail(p.email); const tag = String(p.tag ?? '').trim(); const code = String(p.code ?? '').trim();
  if (!isValidEmail(email) || !tagAllowed(tag)) return { status: 'error', message: 'Invalid request.' };
  if (!/^\d{6}$/.test(code)) return { status: 'error', message: 'Enter the 6-digit code.' };
  return tx(async (c) => {
    const rec = (await c.query('select * from otp_codes where tag = $1 and email = $2 for update', [tag, email])).rows[0];
    if (!rec || rec.expires_at <= now) return { status: 'error', message: 'That code has expired. Please request a new one.' };
    if (rec.attempts >= OTP.MAX_ATTEMPTS) {
      await c.query('delete from otp_codes where tag = $1 and email = $2', [tag, email]);
      return { status: 'error', message: 'Too many attempts. Please request a new code.' };
    }
    if (rec.code_hash !== codeHash(tag, email, code)) {
      await c.query('update otp_codes set attempts = attempts + 1 where tag = $1 and email = $2', [tag, email]);
      const left = OTP.MAX_ATTEMPTS - (rec.attempts + 1);
      return { status: 'invalid', message: `That code didn't match (${left} attempt${left === 1 ? '' : 's'} left).` };
    }
    await c.query('delete from otp_codes where tag = $1 and email = $2', [tag, email]);
    const res = await appendLeadEvent(c, {
      source: 'website', ts: now, name: cap(p.name), email, phone: digits(cap(p.phone)), cc: digits(cap(p.countryCode)), tag,
      ip: cap(p.ip), city: cap(p.city), region: cap(p.region), country: cap(p.country), course: cap(p.course), courseCode: cap(p.courseCode),
      ...leadEngineFields(p), idempotencyKey: `otp:${rec.code_hash}`,
    }, { writer: 'website-otp' });
    return res.parked ? { status: 'verified', saved: 'parked' } : { status: 'verified' };
  });
}

/** Register tapped, code not entered yet: one "<tag>-unverified" row, nothing is emailed (handleWebinarStart_). */
export async function webinarStart(p, now = new Date()) {
  const tag = String(p.tag ?? '').trim().toLowerCase();
  if (!tagAllowed(tag) || UNVERIFIED_RE.test(tag)) return { status: 'error', message: 'Unrecognized submission source.' };
  let email = normEmail(p.email);
  if (!isValidEmail(email)) email = '';
  let cc = digits(p.countryCode);
  let phone = digits(p.phone);
  if (!cc && phone.length === 12 && phone.startsWith(brand().home.dialCode)) { cc = brand().home.dialCode; phone = phone.slice(cc.length); }
  if (phone.length < 6 || phone.length > 14) phone = '';
  if (!email && !phone) return { status: 'error', message: 'Add an email address or a mobile number.' };
  return tx(async (c) => {
    const key = `wstart:${tag}:${email || phone}`;
    const fresh = await c.query(`insert into rate_keys (key, until) values ($1, $2)
      on conflict (key) do update set until = excluded.until where rate_keys.until <= $3 returning key`, [key, new Date(+now + 30 * 60e3), now]);
    if (!fresh.rowCount) return { status: 'saved', repeat: true };
    const res = await appendLeadEvent(c, {
      source: 'website', ts: now, name: cap(p.name || `${p.firstName || ''} ${p.lastName || ''}`.trim()), email, phone, cc,
      tag: `${tag}-unverified`, ip: cap(p.ip), city: cap(p.city), region: cap(p.region), country: cap(p.country), ...leadEngineFields(p),
      idempotencyKey: `wstart:${tag}:${email || phone}:${Math.floor(+now / 1800e3)}`,
    }, { writer: 'website-start' });
    return res.parked ? { status: 'saved', saved: 'parked' } : { status: 'saved' };
  });
}

