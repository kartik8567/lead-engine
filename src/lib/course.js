// Course codes, page paths and UTM, ported from ltdbCourseCode_ / ltdbPath_ / ltdbUtm_.
import { brand } from '../config/brand.js';

/** Free text or a page path → course code. Ordered rules, first match wins. */
export function courseCode(text) {
  const t = String(text ?? '').toLowerCase();
  if (!t) return '';
  for (const [re, code] of brand().courseRulesCompiled) if (re.test(t)) return code;
  return '';
}

/** "https://site/x/y?z" → "/x/y"; anything else is returned as is. */
export function pathOf(url) {
  const m = /^https?:\/\/[^/]+(\/[^?#]*)?/i.exec(String(url ?? ''));
  return m ? m[1] || '/' : String(url ?? '');
}

/** UTM fields of a URL; a fbclid without utm_source means facebook. */
export function utmOf(url) {
  const q = {};
  const s = String(url ?? '');
  const i = s.indexOf('?');
  if (i >= 0) {
    for (const kv of s.slice(i + 1).split('#')[0].split('&')) {
      const [k, v = ''] = kv.split('=');
      try { q[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' ')); } catch { /* malformed pair */ }
    }
  }
  return {
    source: q.utm_source || (q.fbclid ? 'facebook' : ''), medium: q.utm_medium || '', campaign: q.utm_campaign || '',
    content: q.utm_content || '', term: q.utm_term || '',
  };
}
