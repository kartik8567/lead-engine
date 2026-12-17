// Postgres job queue: enqueue() from anywhere (web requests, other jobs); the worker claims jobs with
// FOR UPDATE SKIP LOCKED so any number of worker processes can run without double-processing.
import { q } from '../db/pool.js';

/** Adds a job. dedupeKey: at most one QUEUED job per key (later calls are no-ops until it starts). */
export async function enqueue(kind, payload = {}, { runAt = null, dedupeKey = null, maxAttempts = 5, db = { query: q } } = {}) {
  // Hot path (every webhook nudges sync-sources): a plain read first, so concurrent requests do not queue up on the unique index.
  if (dedupeKey && (await db.query(`select 1 from jobs where dedupe_key = $1 and status = 'queued' limit 1`, [dedupeKey])).rowCount) return null;
  const r = await db.query(`insert into jobs (kind, payload, run_at, dedupe_key, max_attempts)
    values ($1, $2, coalesce($3, now()), $4, $5)
    on conflict (dedupe_key) where status = 'queued' and dedupe_key is not null do nothing
    returning id`, [kind, payload, runAt, dedupeKey, maxAttempts]);
  return r.rows[0]?.id ?? null;
}

/** Claims the next due job (or null). */
export async function claim(workerId, db = { query: q }) {
  const r = await db.query(`update jobs set status = 'running', locked_at = now(), locked_by = $1, attempts = attempts + 1
    where id = (select id from jobs where status = 'queued' and run_at <= now() order by run_at, id for update skip locked limit 1)
    returning *`, [workerId]);
  return r.rows[0] || null;
}

export async function complete(id, result, db = { query: q }) {
  await db.query(`update jobs set status = 'done', finished_at = now(), result = $2, last_error = null where id = $1`, [id, result ?? null]);
}

/** Failed attempt: retried with exponential back-off (30 s, 2 min, 8 min …) until max_attempts, then 'dead'. */
export async function fail(job, err, db = { query: q }) {
  const dead = job.attempts >= job.max_attempts;
  const delay = Math.min(3600, 30 * 4 ** (job.attempts - 1));
  await db.query(`update jobs set status = $2, last_error = $3, locked_at = null, locked_by = null,
      run_at = case when $2 = 'queued' then now() + make_interval(secs => $4) else run_at end, finished_at = case when $2 = 'dead' then now() end
    where id = $1`, [job.id, dead ? 'dead' : 'queued', String(err?.stack || err).slice(0, 2000), delay]);
  return dead ? 'dead' : 'retry';
}

/** Jobs stuck in 'running' (worker crashed mid-job) go back to the queue. */
export async function requeueStale(minutes = 15, db = { query: q }) {
  const r = await db.query(`update jobs set status = 'queued', locked_at = null, locked_by = null
    where status = 'running' and locked_at < now() - make_interval(mins => $1) returning id`, [minutes]);
  return r.rowCount;
}
