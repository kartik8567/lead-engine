// Per-lead nurture email (nurtSendOne_ / nurtPersonalize_ / nurtIcs_ / nurtSender_).
import { brand } from '../config/brand.js';
import { bodyToHtml, esc, render } from '../lib/text.js';
import { emailLayout, unsubUrl } from '../providers/mailer.js';

export function courseOf(code) {
  const b = brand();
  return b.courseByCode[String(code || '').trim().toUpperCase()] || b.courseByCode[b.mainCourse.toUpperCase()];
}
const isMain = (c) => c.code.toUpperCase() === brand().mainCourse.toUpperCase();

/** Keeps the right IF blocks and fills the course tokens. raw = subject line (no escaping). */
export function personalize(text, e, c, raw = false) {
  const keep = isMain(c) ? 'MAIN' : 'OTHER'; const drop = isMain(c) ? 'OTHER' : 'MAIN';
  const site = brand().siteUrl.replace(/\/$/, '');
  const url = `${site}${c.path}?utm_source=lead-engine&utm_medium=email&utm_campaign=${encodeURIComponent(e.campaign)}&utm_content=${encodeURIComponent(e.id)}`;
  const val = (v) => (raw ? v : esc(v));
  return String(text)
    .replace(new RegExp(`<!--IF:${drop}-->[\\s\\S]*?<!--/IF:${drop}-->`, 'g'), '')
    .replace(new RegExp(`<!--/?IF:${keep}-->`, 'g'), '')
    .replace(/\{\{\s*course_name\s*\}\}/g, val(c.name))
    .replace(/\{\{\s*course_short\s*\}\}/g, val(c.short))
    .replace(/\{\{\s*course_url\s*\}\}/g, url)
    .replace(/\{\{\s*next_batch\s*\}\}/g, val(c.nextBatch || 'coming up soon'));
}

/** Webinar sender for the webinar set, the team for everything else. */
export const senderFor = (e) => brand().email.senderBySet[e.set_code] || brand().email.senderBySet.default || brand().email.fromName;

/** iCalendar invite (PUBLISH, so no RSVP mails come back) for pre-event webinar emails. */
export function icsFor(webinar, uidDomain) {
  if (!webinar) return null;
  const f = (d) => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const start = new Date(webinar.starts_at); const end = new Date(+start + 90 * 60e3);
  const b = brand();
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:-//${b.name}//Webinar//EN`, 'METHOD:PUBLISH', 'CALSCALE:GREGORIAN', 'BEGIN:VEVENT',
    `UID:webinar-${webinar.id}@${uidDomain}`, `DTSTAMP:${f(new Date())}`, `DTSTART:${f(start)}`, `DTEND:${f(end)}`,
    `SUMMARY:${webinar.name} · ${b.shortName} (free)`, `DESCRIPTION:Join live: ${webinar.join_link}`, `LOCATION:${webinar.join_link}`, `URL:${webinar.join_link}`,
    `ORGANIZER;CN=${b.name}:mailto:${b.email.replyTo}`, 'BEGIN:VALARM', 'TRIGGER:-PT30M', 'ACTION:DISPLAY', `DESCRIPTION:${webinar.name} starts in 30 minutes`, 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
}

/** Builds the send options for sendTracked(). */
export function buildNurtureEmail(e, { email, first, courseCode, region, test = false, webinar = null }) {
  const c = courseOf(courseCode);
  const subjectBase = personalize(isMain(c) ? e.subject : (e.subject_other || e.subject), e, c, true);
  const body = render(personalize(e.body, e, c, true), { first_name: first || 'there', brand: brand().name });
  const inner = bodyToHtml(body, brand().colors.primary);
  const subject = test ? `[TEST ${e.id}${isMain(c) ? '' : ` · ${c.short}`}] ${subjectBase}` : subjectBase;
  const html = emailLayout({ inner, preheader: personalize(e.preheader, e, c, true), unsubscribeUrl: unsubUrl(email), title: subject });
  const attachments = [];
  if (e.attach_ics && webinar) attachments.push({ filename: 'invite.ics', content: icsFor(webinar, brand().teamDomain), contentType: 'text/calendar; method=PUBLISH' });
  return { to: email, subject, html, fromName: senderFor(e), attachments, templateKey: e.id, journey: `nurture:${e.set_code}`, campaign: e.campaign,
    region, step: e.position, test };
}
