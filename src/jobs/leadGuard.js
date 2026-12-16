// LeadGuard (LeadGuard.gs): nothing is silently dropped.
//   rescue  parked rows (a writer could not save them) are moved into the raw log every 5 minutes; the same
//           email + tag already in the raw log within 15 minutes counts as "already there"; the result is written
//           back on the parked row; an alert goes out when something was rescued.
//   watch   the raw log must never shrink (a trigger already blocks UPDATE/DELETE; this catches TRUNCATE/restores).
//   backup  one gzip'd JSON-lines copy of the lead tables per night between 2 and 4 AM, 14 kept.
import { mkdir, readdir, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { q, tx, getPool } from '../db/pool.js';
import { env } from '../config/env.js';
import { brand } from '../config/brand.js';
import { RAW_FIELDS } from '../ingest/rawlog.js';
import { guardLog, alertOnce } from '../lib/alerts.js';
import { esc } from '../lib/text.js';
import { formatLocal, localParts } from '../lib/dates.js';
import { enqueue } from '../worker/queue.js';

export const LG = { RESCUE_DEDUPE_MIN: 15, BACKUPS_KEPT: 14 };

export async function rescue() {
  const parked = (await q(`select * from lead_rescue where status = '' order by id limit 200`)).rows;
  const moved = [];
  for (const p of parked) {
    const r = p.row_data || {};
    try {
      await tx(async (c) => {
        const email = String(r.email || '').trim().toLowerCase();
        const there = email && (await c.query(`select id from lead_events where email_norm = $1 and tag = $2 and abs(extract(epoch from (ts - $3::timestamptz))) <= $4 limit 1`,
          [email, r.tag, r.ts || p.parked_at, LG.RESCUE_DEDUPE_MIN * 60])).rows[0];
        if (there) {
          await c.query(`update lead_rescue set status = 'already there', handled_at = now(), lead_event_id = $2 where id = $1`, [p.id, there.id]);
          return;
        }
        const NULLABLE = ['ts', 'pages_viewed', 'visits', 'score', 'idempotency_key'];
        const vals = RAW_FIELDS.map((f) => (f === 'idempotency_key' ? (r[f] || `rescue:${p.id}`) : f === 'ts' ? (r.ts || p.parked_at) : r[f] ?? (NULLABLE.includes(f) ? null : '')));
        const res = await c.query(`insert into lead_events (${RAW_FIELDS.join(', ')}) values (${RAW_FIELDS.map((_, i) => `$${i + 1}`).join(', ')})
          on conflict (idempotency_key) do nothing returning id`, vals);
        const id = res.rows[0]?.id ?? (await c.query('select id from lead_events where idempotency_key = $1', [vals[RAW_FIELDS.indexOf('idempotency_key')]])).rows[0].id;
        await c.query(`update lead_rescue set status = 'rescued', handled_at = now(), lead_event_id = $2 where id = $1`, [p.id, id]);
        await enqueue('engine-ingest', {}, { dedupeKey: 'engine-ingest', db: c });
        moved.push(r);
      });
    } catch (err) {
      await q(`update lead_rescue set reason = $2 where id = $1`, [p.id, `retry failed: ${String(err.message).slice(0, 200)}`]);
    }
  }
  if (moved.length) {
    await guardLog('rescued', `${moved.length} parked lead(s) moved into the raw log`);
    await alertOnce('rescued', `${moved.length} parked lead(s) rescued into the lead log`,
      moved.map((r) => `${esc(r.email || r.phone)} · ${esc(r.tag)}`).join('<br>'));
  }
  return { parked: parked.length, rescued: moved.length };
}

export async function watch() {
  const n = (await q('select count(*)::int as n from lead_events')).rows[0].n;
  const prev = Number((await q(`select value from settings where key = 'rawlog_count'`)).rows[0]?.value ?? 0);
  if (n < prev) {
    await guardLog('raw log shrank', `${prev} -> ${n} rows`);
    await alertOnce('shrank', 'The lead log lost rows', `The raw lead log had ${prev} rows and now has ${n}. Restore from the nightly backup in ${esc(env().BACKUP_DIR)}.`);
  }
  await q(`insert into settings (key, value, updated_by) values ('rawlog_count', $1, 'lead-guard') on conflict (key) do update set value = excluded.value, updated_at = now()`, [String(n)]);
  return { rows: n, previous: prev };
}

/** Every 5 minutes: rescue + watch. */
export async function leadGuardTick() {
  return { rescue: await rescue(), watch: await watch() };
}

const BACKUP_TABLES = ['lead_events', 'followups', 'inbound_submissions', 'email_suppressions', 'stop_requests', 'exclusions', 'customers', 'webinar_attendees'];

/** Streams the lead tables to BACKUP_DIR/lead-engine-YYYY-MM-DD.jsonl.gz and keeps the newest 14. */
export async function backupNow({ now = new Date() } = {}) {
  const dir = resolve(env().BACKUP_DIR);
  await mkdir(dir, { recursive: true });
  const day = formatLocal(now, brand().timezone, 'yyyy-MM-dd');
  const file = join(dir, `lead-engine-${day}.jsonl.gz`);
  const client = await getPool().connect();
  let rowsOut = 0;
  try {
    await client.query('begin isolation level repeatable read read only');   // one consistent snapshot
    async function* lines() {
      for (const t of BACKUP_TABLES) {
        let last = 0;
        for (;;) {
          const chunk = (await client.query(`select to_jsonb(x) as j, x.ctid::text as k from ${t} x order by x.ctid offset $1 limit 2000`, [last])).rows;
          if (!chunk.length) break;
          last += chunk.length;
          for (const r of chunk) { rowsOut++; yield `${JSON.stringify({ table: t, row: r.j })}\n`; }
        }
      }
    }
    await pipeline(Readable.from(lines()), createGzip(), createWriteStream(file));
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const files = (await readdir(dir)).filter((f) => /^lead-engine-\d{4}-\d{2}-\d{2}\.jsonl\.gz$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - LG.BACKUPS_KEPT))) await rm(join(dir, f));
  await q(`insert into settings (key, value, updated_by) values ('backup_last', $1, 'lead-guard') on conflict (key) do update set value = excluded.value, updated_at = now()`, [day]);
  await guardLog('backup', `${file} · ${rowsOut} rows`);
  return { file, rows: rowsOut, kept: Math.min(files.length, LG.BACKUPS_KEPT) };
}

/** Nightly: once per local day, only between 2 and 4 AM (the cron runs at 02:30; this guard makes reruns safe). */
export async function backupIfDue({ now = new Date(), force = false } = {}) {
  const hour = localParts(now, brand().timezone).hour;
  const day = formatLocal(now, brand().timezone, 'yyyy-MM-dd');
  const last = (await q(`select value from settings where key = 'backup_last'`)).rows[0]?.value;
  if (!force && (hour < 2 || hour >= 4 || last === day)) return { skipped: last === day ? 'already today' : 'outside 2-4 AM' };
  return backupNow({ now });
}
