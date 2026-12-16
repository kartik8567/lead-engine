// Phone numbers, ported from ltdbPhone_ / mftdPhone_ / waNumber_ / DIAL of the original scripts.
import { brand } from '../config/brand.js';

const CC2 = ' 20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98 ';

export const ISO_COUNTRY = {
  IN: 'India', US: 'United States', AE: 'United Arab Emirates', GB: 'United Kingdom', CA: 'Canada', AU: 'Australia',
  SG: 'Singapore', SA: 'Saudi Arabia', QA: 'Qatar', KW: 'Kuwait', OM: 'Oman', BH: 'Bahrain', PK: 'Pakistan', BD: 'Bangladesh',
  NP: 'Nepal', LK: 'Sri Lanka', MY: 'Malaysia', DE: 'Germany', NL: 'Netherlands', IE: 'Ireland', NZ: 'New Zealand', ZA: 'South Africa',
  NG: 'Nigeria', KE: 'Kenya', FR: 'France', IT: 'Italy', ES: 'Spain', CH: 'Switzerland', SE: 'Sweden', PH: 'Philippines', ID: 'Indonesia',
};
export const CC_COUNTRY = {
  91: 'India', 1: 'United States', 971: 'United Arab Emirates', 44: 'United Kingdom', 61: 'Australia',
  65: 'Singapore', 966: 'Saudi Arabia', 974: 'Qatar', 965: 'Kuwait', 968: 'Oman', 973: 'Bahrain', 92: 'Pakistan',
  880: 'Bangladesh', 977: 'Nepal', 94: 'Sri Lanka', 60: 'Malaysia', 49: 'Germany', 31: 'Netherlands', 353: 'Ireland',
  64: 'New Zealand', 27: 'South Africa', 234: 'Nigeria', 254: 'Kenya',
};
/** Dial codes for rows whose country-code cell is blank (DIAL). */
export const DIAL = {
  India: '91', 'United States': '1', Canada: '1', 'United Kingdom': '44', 'United Arab Emirates': '971', Singapore: '65',
  Australia: '61', Zimbabwe: '263', Morocco: '212', Germany: '49', France: '33', Qatar: '974', Malaysia: '60', Japan: '81',
  Romania: '40', 'Saudi Arabia': '966', Nigeria: '234', Kenya: '254', 'South Africa': '27', Nepal: '977', 'Sri Lanka': '94',
  Bangladesh: '880', Pakistan: '92', Oman: '968', Kuwait: '965', Bahrain: '973', Netherlands: '31', Ireland: '353',
};

export const digits = (s) => String(s ?? '').replace(/\D/g, '');
export const last10 = (s) => digits(s).slice(-10);

/**
 * "+91 98765 43210" / "+60174757046" / "9876543210" / "p:+919876543210" → { cc, num }.
 * Bare 10 digits get the home dial code (same default as the engine); 12 digits starting with the home code and a
 * mobile first digit are split; "+" numbers are split by the known code lengths.
 */
export function parsePhone(raw) {
  const home = brand().home.dialCode;
  const s = String(raw ?? '').replace(/^p:/i, '').replace(/^'/, '').trim();
  if (!s) return { cc: '', num: '' };
  const m = /^\+?\s*(\d{1,3})[\s-]+([\d\s-]{5,})$/.exec(s);
  if (m && /^\+/.test(s)) return { cc: m[1], num: m[2].replace(/\D/g, '') };
  const d = s.replace(/\D/g, '');
  if (!d) return { cc: '', num: '' };
  if (!/^\+/.test(s)) {
    if (d.length === 10) return { cc: home, num: d };
    if (d.length === 12 && new RegExp(`^${home}[6-9]`).test(d)) return { cc: home, num: d.slice(home.length) };
    return { cc: '', num: d };
  }
  if (d[0] === '1' || d[0] === '7') return { cc: d[0], num: d.slice(1) };
  if (CC2.includes(` ${d.slice(0, 2)} `)) return { cc: d.slice(0, 2), num: d.slice(2) };
  return { cc: d.slice(0, 3), num: d.slice(3) };
}

/** Country name from an ISO code, else from the dial code (ltdbCountry_). */
export function countryFor(iso, cc) {
  if (iso) return ISO_COUNTRY[String(iso).toUpperCase()] || String(iso).toUpperCase();
  return CC_COUNTRY[cc] || '';
}

/** WhatsApp number = dial code + national number, leading zeros dropped, 10–15 digits, else '' (waNumber_). */
export function waNumber(cc, phone) {
  let p = digits(phone).replace(/^0+/, '');
  if (!p) return '';
  if (cc && p.startsWith(cc) && p.length > 10) p = p.slice(cc.length);
  const full = (cc || '') + p;
  return full.length >= 10 && full.length <= 15 ? full : '';
}

/** Dial code for a lead: the cc column, else the country, else the home code for a 10-digit number (enrolLead_). */
export function dialCodeFor(ccCell, country, phoneDigits) {
  return digits(ccCell) || DIAL[country] || (phoneDigits.length === 10 ? brand().home.dialCode : '');
}
