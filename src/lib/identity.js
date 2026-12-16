// Identity keys and test detection, ported from ltdbIds_ / ltdbIsTest_ / mftd test rules.
import { brand } from '../config/brand.js';

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const isValidEmail = (e) => EMAIL_RE.test(String(e ?? '').trim().toLowerCase());
export const normEmail = (e) => String(e ?? '').trim().toLowerCase();

/** Identity keys for de-duping: e:<lower-case email> and p:<last 10 phone digits> (7+ digits only). */
export function idsFor(email, phone) {
  const ids = [];
  const e = normEmail(email);
  if (EMAIL_RE.test(e)) ids.push(`e:${e}`);
  const d = String(phone ?? '').replace(/\D/g, '');
  if (d.length >= 7) ids.push(`p:${d.slice(-10)}`);
  return ids;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function teamDomainRe() { return new RegExp(`@${escapeRe(brand().teamDomain)}$`, 'i'); }

/** Website/chatbot/popup test rows (ltdbIsTest_). */
export function isTestLead(name, email) {
  const e = String(email ?? '');
  return /\b(test|testing|eval)\b/i.test(String(name ?? '')) || teamDomainRe().test(e) || /\btest\b/i.test(e.split('@')[0] || '');
}

/** Ad-form test leads: Meta's sample leads, "dummy data", @meta.com and the team domain (mftdRun_). */
export function isAdFormTest(name, email) {
  return /test lead|dummy data/i.test(String(name ?? '')) || /@meta\.com$/i.test(String(email ?? '')) || teamDomainRe().test(String(email ?? ''));
}
