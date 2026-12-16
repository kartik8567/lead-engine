// Regional send moments (nurtTimes_ / nurtRegion_): each campaign email has a send DATE; every region gets it at
// its own local send time on that date (India + all non-US 10:30 IST, US 10:00 New York), unless the email has
// fixed moments per region (NURT_FIXED: e.g. "starts in 1 hour" must go at one instant everywhere).
import { brand } from '../config/brand.js';
import { zonedTime } from '../lib/dates.js';

export function regionFor(country) {
  const regions = brand().regions;
  const c = String(country ?? '').trim();
  return (regions.find((r) => (r.countries || []).includes(c)) || regions.find((r) => r.default) || regions[0]).code;
}

/** { IN: Date, US: Date, … } for one nurture_emails row. */
export function sendTimes(e) {
  const out = {};
  const day = e.send_date instanceof Date ? e.send_date.toISOString().slice(0, 10) : String(e.send_date).slice(0, 10);
  const [y, m, d] = day.split('-').map(Number);
  for (const r of brand().regions) {
    if (e.fixed && e.fixed[r.code]) { out[r.code] = new Date(e.fixed[r.code]); continue; }
    const [hh, mm] = r.sendTime.split(':').map(Number);
    out[r.code] = zonedTime(y, m, d, hh, mm, 0, r.timezone);
  }
  return out;
}

export const NURT_WINDOW_MS = 24 * 3600e3;   // an email still goes out up to 24 h late (outages); after that it is skipped
