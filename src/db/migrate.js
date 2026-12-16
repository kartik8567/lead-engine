// Applies migrations/*.sql in name order, once each, inside a transaction, under an advisory lock so that the
// app and the worker starting together cannot both migrate.
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, closePool } from './pool.js';
import { logger } from '../lib/logger.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

export async function migrate() {
  const client = await getPool().connect();
  try {
    await client.query('select pg_advisory_lock(hashtext($1))', ['lead-engine:migrate']);
    await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await client.query('select name from schema_migrations')).rows.map((r) => r.name));
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const applied = [];
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = readFileSync(join(dir, f), 'utf8');
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query('insert into schema_migrations (name) values ($1)', [f]);
        await client.query('commit');
        applied.push(f);
      } catch (err) {
        await client.query('rollback');
        throw new Error(`migration ${f} failed: ${err.message}`, { cause: err });
      }
    }
    return applied;
  } finally {
    await client.query('select pg_advisory_unlock(hashtext($1))', ['lead-engine:migrate']).catch(() => {});
    client.release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  migrate()
    .then((a) => { logger.info({ applied: a }, a.length ? 'migrations applied' : 'schema up to date'); return closePool(); })
    .catch((err) => { logger.error({ err }, 'migration failed'); process.exit(1); });
}
