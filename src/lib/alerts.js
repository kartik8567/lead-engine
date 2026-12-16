// Team alerts (lgAlert_ / alertTeam_): emailed to the team inbox, at most once an hour per kind, and every repair
// or rescue is also written to guard_log (lead_guard_log).
import { q } from '../db/pool.js';
import { brand } from '../config/brand.js';
import { sendEmail } from '../providers/mailer.js';
import { logger } from './logger.js';
import { esc } from './text.js';

export async function guardLog(what, detail = '', db = { query: q }) {
  await db.query('insert into guard_log (what, detail) values ($1, $2)', [what, String(detail).slice(0, 2000)]);
}

/** Rate-limited alert. Never throws. Returns true when an email was sent. */
export async function alertOnce(kind, subject, html, { everySeconds = 3600, db = { query: q } } = {}) {
  try {
    const r = await db.query(`insert into alerts_sent (kind, last_at) values ($1, now())
      on conflict (kind) do update set last_at = now() where alerts_sent.last_at < now() - make_interval(secs => $2)
      returning kind`, [kind, everySeconds]);
    if (!r.rowCount) return false;
    await sendEmail({
      to: brand().email.teamAlertsTo,
      subject: `[Lead engine] ${subject}`,
      html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${html}<br><br><span style="color:#777;font-size:12px">Sent by the lead-engine worker. Log: Sync log → Guard log.</span></div>`,
      fromName: `${brand().shortName} LeadGuard`,
    });
    return true;
  } catch (err) {
    logger.warn({ err, kind }, 'alert failed');
    return false;
  }
}

/** Per-lead team alert (new lead, HOT came back, seat confirmed). Not rate limited: one per event, like the original. */
export async function alertTeam(subject, html) {
  try {
    await sendEmail({ to: brand().email.teamAlertsTo, subject, html: `<div style="font-family:Arial,sans-serif;font-size:14px">${html}</div>`, fromName: `${brand().shortName} leads` });
  } catch (err) { logger.warn({ err }, 'team alert failed'); }
}

export const leadSummaryHtml = (l) => `<p><b>${esc(l.name || l.email || l.wa_number)}</b> · ${esc(l.tag)} · ${esc(l.course || '-')}<br>` +
  `${esc(l.email || '-')} · ${esc(l.wa_number ? '+' + l.wa_number : '-')} · ${esc([l.city, l.country].filter(Boolean).join(', ') || '-')}<br>` +
  `Score ${l.score ?? '-'} (${esc(l.grade || '-')}) · ${esc(l.attribution || '')}</p>`;
