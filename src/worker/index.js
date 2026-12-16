// Worker process: runs the schedules (cron, business time zone) and the job queue. Any number of workers can run:
// schedules are claimed with FOR UPDATE SKIP LOCKED and jobs too, and each job takes its own advisory lock.
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadEnv, env } from '../config/env.js';
import { brand } from '../config/brand.js';
import { logger } from '../lib/logger.js';
import { getPool, tx, closePool } from '../db/pool.js';
import { claim, complete, fail, enqueue, requeueStale } from './queue.js';
import { HANDLERS, SCHEDULES } from './handlers.js';
import { nextRun } from './cron.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function seedSchedules(now = new Date()) {
  const tz = brand().timezone;
  for (const [name, cron, kind] of SCHEDULES) {
    await getPool().query(`insert into schedules (name, cron, job_kind, next_run_at) values ($1, $2, $3, $4)
      on conflict (name) do update set cron = excluded.cron, job_kind = excluded.job_kind,
        next_run_at = case when schedules.cron = excluded.cron then schedules.next_run_at else excluded.next_run_at end`, [name, cron, kind, nextRun(cron, now, tz)]);
  }
}

/** Turns due schedules into jobs. Returns how many were enqueued. */
export async function fireSchedules(now = new Date()) {
  const tz = brand().timezone;
  return tx(async (c) => {
    const due = (await c.query(`select * from schedules where enabled and next_run_at <= $1 for update skip locked`, [now])).rows;
    for (const s of due) {
      await enqueue(s.job_kind, s.payload, { dedupeKey: `schedule:${s.name}`, db: c, maxAttempts: 3 });
      await c.query('update schedules set last_run_at = $2, next_run_at = $3 where name = $1', [s.name, now, nextRun(s.cron, now, tz)]);
    }
    return due.length;
  });
}

export async function runJob(job) {
  const fn = HANDLERS[job.kind];
  if (!fn) throw new Error(`no handler for job kind ${job.kind}`);
  return fn(job.payload || {});
}

export async function startWorker() {
  loadEnv();
  const id = `${hostname()}:${process.pid}`;
  const log = logger.child({ svc: 'worker', worker: id });
  let stopping = false;
  const running = new Set();
  await seedSchedules();
  log.info({ concurrency: env().WORKER_CONCURRENCY, schedules: SCHEDULES.length }, 'worker started');

  const schedulerLoop = (async () => {
    let n = 0;
    while (!stopping) {
      try {
        await fireSchedules();
        if (n++ % 4 === 0) { const r = await requeueStale(15); if (r) log.warn({ requeued: r }, 'stale jobs requeued'); }
      } catch (err) { log.error({ err }, 'scheduler error'); }
      await sleep(15000);
    }
  })();

  const runner = async (slot) => {
    while (!stopping) {
      let job = null;
      try { job = await claim(id); } catch (err) { log.error({ err }, 'claim failed'); await sleep(5000); continue; }
      if (!job) { await sleep(env().WORKER_POLL_MS); continue; }
      const p = (async () => {
        const t0 = Date.now();
        try {
          const result = await runJob(job);
          await complete(job.id, result);
          log.info({ job: job.id, kind: job.kind, ms: Date.now() - t0, result }, 'job done');
        } catch (err) {
          const what = await fail(job, err);
          log.error({ job: job.id, kind: job.kind, err, attempt: job.attempts, what }, 'job failed');
        }
      })();
      running.add(p);
      await p;
      running.delete(p);
    }
    log.debug({ slot }, 'runner stopped');
  };
  const runners = Array.from({ length: env().WORKER_CONCURRENCY }, (_, i) => runner(i));

  const shutdown = async (sig) => {
    if (stopping) return;
    stopping = true;
    log.info({ sig, inFlight: running.size }, 'worker stopping: finishing in-flight jobs');
    const timer = setTimeout(() => { log.error('forced exit after 25 s'); process.exit(1); }, 25000);
    await Promise.allSettled([schedulerLoop, ...runners, ...running]);
    clearTimeout(timer);
    await closePool();
    log.info('worker stopped');
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startWorker().catch((err) => { logger.fatal({ err }, 'worker failed to start'); process.exit(1); });
}
