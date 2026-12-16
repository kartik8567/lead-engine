// Lead score 0-100 and the one-line attribution, ported from scoreLead_ / attributionSummary_ / quizAnswers_.
import { brand } from '../config/brand.js';

const TIER1 = ['United States', 'United Kingdom', 'Canada', 'Australia', 'United Arab Emirates', 'Singapore', 'Saudi Arabia', 'Qatar', 'Germany', 'Netherlands', 'Ireland'];
const s = (v) => String(v ?? '').trim();

/** "when=now; code=daily" → { when: 'now', code: 'daily' } */
export function quizAnswers(raw) {
  const o = {};
  for (const kv of s(raw).split(';')) {
    const i = kv.indexOf('=');
    if (i > 0) o[kv.slice(0, i).trim().toLowerCase()] = kv.slice(i + 1).trim().toLowerCase();
  }
  return o;
}

/** Fit + intent. HOT >= 60, WARM >= 35, else COLD. `repeats` = how many times the person has enquired (1 = first). */
export function scoreLead(row, repeats = 1) {
  const tag = s(row.tag).toLowerCase();
  let pts; const why = [];
  if (/^cart/.test(tag)) { pts = 45; why.push('reached checkout 45'); }
  else if (/demo/.test(tag)) { pts = 35; why.push('booked a demo 35'); }
  else if (/^quiz/.test(tag)) { pts = 25; why.push('finished the course finder 25'); }
  else if (/^syllabus/.test(tag)) { pts = 20; why.push('downloaded a syllabus 20'); }
  else if (/^webinar/.test(tag)) { pts = 15; why.push('webinar seat 15'); }
  else if (/signup/.test(tag)) { pts = 10; why.push('account signup 10'); }
  else { pts = 10; why.push('enquiry 10'); }

  if (s(row.course_code) || /^(syllabus|webinar)-/.test(tag)) { pts += 10; why.push('named a course +10'); }

  const q = quizAnswers(row.quiz);
  if (q.when === 'now') { pts += 20; why.push('wants to start this month +20'); }
  else if (q.when === 'soon') { pts += 10; why.push('starting in 1-3 months +10'); }
  if (q.code === 'daily') { pts += 5; why.push('codes daily +5'); }
  if (q.role === 'senior') { pts += 5; why.push('8+ years experience +5'); }
  if (q.priority === 'fee') { pts -= 5; why.push('fee-led -5'); }

  const country = s(row.country);
  if (country === brand().home.country) { pts += 10; why.push(`${country} +10`); }
  else if (TIER1.includes(country)) { pts += 8; why.push(`${country} +8`); }
  else if (country) { pts += 3; why.push(`${country} +3`); }

  const pages = parseInt(row.pages_viewed, 10) || 0;
  if (pages >= 5) { pts += 8; why.push(`${pages} pages viewed +8`); }
  else if (pages >= 3) { pts += 4; why.push(`${pages} pages viewed +4`); }
  const visits = parseInt(row.visits, 10) || 0;
  if (visits >= 2) { pts += 7; why.push(`returning visitor (${visits} visits) +7`); }

  const medium = `${s(row.utm_medium)} ${s(row.first_medium)}`.toLowerCase();
  if (/cpc|ppc|paid|ads?\b/.test(medium)) { pts += 5; why.push('came from a paid campaign +5'); }

  const rep = Math.max(0, (parseInt(repeats, 10) || 1) - 1);
  if (rep) { const bonus = Math.min(30, 15 * rep); pts += bonus; why.push(`came back ${rep}x +${bonus}`); }

  pts = Math.max(0, Math.min(100, pts));
  return { score: pts, grade: pts >= 60 ? 'HOT' : pts >= 35 ? 'WARM' : 'COLD', why: why.join(', ') };
}

/** "google / cpc / spring-sale · popup · /courses/x" */
export function attributionSummary(row) {
  const src = s(row.utm_source) || s(row.first_source);
  const med = s(row.utm_medium) || s(row.first_medium);
  const cmp = s(row.utm_campaign) || s(row.first_campaign);
  const parts = [];
  const chan = [src, med, cmp].filter(Boolean).join(' / ');
  if (chan) parts.push(chan);
  if (s(row.placement)) parts.push(s(row.placement));
  const land = s(row.landing_page) || s(row.first_landing);
  if (land) parts.push(land.replace(/^https?:\/\/[^/]+/, '').slice(0, 60));
  return parts.join(' · ').slice(0, 160);
}
