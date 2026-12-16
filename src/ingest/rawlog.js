// The raw log (Sheet1 of the original). Every source ends here, one row per submission, append-only.
//
// LeadGuard parity: the original had to *prove* each appendRow landed because Google Sheets could drop it
// silently. Here the row is inserted with RETURNING inside the caller's transaction, so success is proven by the
// commit itself. If the insert fails for any other reason than a duplicate, the row is parked in lead_rescue on a
// separate connection (it must survive the caller's rollback) and the lead-guard job moves it in later.
import { getPool } from '../db/pool.js';
import { guardLog, alertOnce } from '../lib/alerts.js';
import { logger } from '../lib/logger.js';
import { esc } from '../lib/text.js';
import { scoreLead } from '../engine/score.js';
import { enqueue } from '../worker/queue.js';

export const RAW_FIELDS = ['ts', 'name', 'email', 'phone', 'phone_cc', 'tag', 'ip', 'city', 'region', 'country', 'course', 'course_code',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'landing_page', 'referrer', 'page', 'placement',
  'first_source', 'first_medium', 'first_campaign', 'first_landing', 'first_seen', 'pages_viewed', 'visits', 'device', 'quiz',
  'score', 'grade', 'source', 'source_ref', 'idempotency_key'];

const TEXT_LIMIT = 500;
const clip = (v) => (typeof v === 'string' ? v.slice(0, TEXT_LIMIT) : v);

/** Normalises a lead object (the "L" of LeadsToFinalDb) into raw-log column values. */
export function toRawRow(L) {
  const r = {
    ts: L.ts instanceof Date ? L.ts : new Date(L.ts || Date.now()),
    name: L.name || '', email: String(L.email || '').trim().toLowerCase(), phone: String(L.phone || ''), phone_cc: String(L.cc ?? L.phone_cc ?? ''),
    tag: String(L.tag || 'enquiry').toLowerCase(), ip: L.ip || '', city: L.city || '', region: L.region || '', country: L.country || '',
    course: L.course || '', course_code: L.courseCode ?? L.course_code ?? '',
    utm_source: L.utm?.source ?? L.utm_source ?? '', utm_medium: L.utm?.medium ?? L.utm_medium ?? '', utm_campaign: L.utm?.campaign ?? L.utm_campaign ?? '',
    utm_content: L.utm?.content ?? L.utm_content ?? '', utm_term: L.utm?.term ?? L.utm_term ?? '',
    landing_page: L.landing ?? L.landing_page ?? '', referrer: L.referrer || '', page: L.page || '', placement: L.placement || '',
    first_source: L.first?.source ?? L.first_source ?? '', first_medium: L.first?.medium ?? L.first_medium ?? '',
    first_campaign: L.first?.campaign ?? L.first_campaign ?? '', first_landing: L.first?.landing ?? L.first_landing ?? '',
    first_seen: String(L.first?.seen ?? L.first_seen ?? ''),
    pages_viewed: Number.isFinite(parseInt(L.pagesViewed ?? L.pages_viewed, 10)) ? parseInt(L.pagesViewed ?? L.pages_viewed, 10) : null,
    visits: Number.isFinite(parseInt(L.visits, 10)) ? parseInt(L.visits, 10) : null,
    device: L.device || '', quiz: L.quiz || '',
    source: L.source || L.family || 'unknown', source_ref: String(L.sourceRef || ''), idempotency_key: L.idempotencyKey || null,
  };
  for (const k of Object.keys(r)) r[k] = clip(r[k]);
  const sc = scoreLead(r, 1);                                   // every row gets a score + grade (appendLeadRowCore_)
  r.score = sc.score; r.grade = sc.grade;
  return r;
}

/**
 * Appends one row. Returns { id, duplicate } or { id: null, parked: true } when it could not be saved.
 * db = a client inside the caller's transaction (or the pool).
 */
export async function appendLeadEvent(db, L, { writer = 'unknown' } = {}) {
  const r = toRawRow(L);
  const cols = RAW_FIELDS;
  const vals = cols.map((c) => r[c]);
  try {
    await db.query('savepoint raw_append');
    const res = await db.query(
      `insert into lead_events (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})
       on conflict (idempotency_key) do nothing returning id`, vals);
    await db.query('release savepoint raw_append');
    if (res.rows[0]) {
      await enqueue('engine-ingest', {}, { dedupeKey: 'engine-ingest', db });
      return { id: res.rows[0].id, duplicate: false };
    }
    const ex = await db.query('select id from lead_events where idempotency_key = $1', [r.idempotency_key]);
    return { id: ex.rows[0]?.id ?? null, duplicate: true };
  } catch (err) {
    await db.query('rollback to savepoint raw_append').catch(() => {});
    await parkRow(writer, r, err);
    return { id: null, parked: true };
  }
}

/** lead_rescue: parked on its own connection so the row survives the caller's rollback. Never throws. */
export async function parkRow(writer, row, err) {
  try {
    await getPool().query('insert into lead_rescue (writer, row_data, reason) values ($1, $2, $3)', [writer, row, `writer failed: ${String(err?.message || err).slice(0, 300)}`]);
    await guardLog('lead parked in lead_rescue', `${writer} · ${row.email || row.phone} · ${row.tag}`);
    await alertOnce('parked', 'A lead could not be written and was parked (will be retried)',
      `${esc(row.email || row.phone)} (${esc(row.tag)})<br>Reason: ${esc(String(err?.message || err))}<br>The lead-guard job retries it within 5 minutes.`);
  } catch (e2) {
    logger.error({ err: e2, row }, 'could not even park the lead row');
  }
}
