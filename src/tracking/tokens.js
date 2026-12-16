// Signed tokens for open/click tracking and unsubscribe links. HMAC-SHA256 with TRACKING_SECRET, so a click
// redirect cannot be abused as an open redirect and an unsubscribe link cannot be forged for another address.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';

const mac = (s) => createHmac('sha256', env().TRACKING_SECRET).update(s).digest('base64url').slice(0, 22);
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const clickSig = (uid, url) => mac(`c|${uid}|${url}`);
export const verifyClick = (uid, url, sig) => typeof sig === 'string' && same(sig, clickSig(uid, url));

export function unsubToken(email) {
  const e = Buffer.from(String(email).toLowerCase()).toString('base64url');
  return `${e}.${mac(`u|${String(email).toLowerCase()}`)}`;
}
export function readUnsubToken(token) {
  const [e, sig] = String(token ?? '').split('.');
  if (!e || !sig) return null;
  let email;
  try { email = Buffer.from(e, 'base64url').toString('utf8'); } catch { return null; }
  return same(sig, mac(`u|${email}`)) ? email : null;
}

export const base = () => env().PUBLIC_BASE_URL.replace(/\/$/, '');
export const unsubUrl = (email) => `${base()}/u/${unsubToken(email)}`;
export const pixelUrl = (uid) => `${base()}/t/o/${uid}.gif`;
export const clickUrl = (uid, url) => `${base()}/t/c/${uid}?u=${encodeURIComponent(url)}&s=${clickSig(uid, url)}`;

/** Adds the open pixel and rewrites http(s) links for click tracking (not mailto/tel, not the unsubscribe link). */
export function instrument(html, uid) {
  const unsubPrefix = `${base()}/u/`;
  let out = String(html).replace(/(<a\b[^>]*\bhref=")(https?:\/\/[^"]+)(")/gi, (m, a, url, z) => (url.startsWith(unsubPrefix) ? m : `${a}${clickUrl(uid, url.replace(/&amp;/g, '&'))}${z}`));
  const pixel = `<img src="${pixelUrl(uid)}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">`;
  out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${pixel}</body>`) : out + pixel;
  return out;
}
