// One connection pool per process. Every query is parameterised; multi-statement work goes through tx().
import pg from 'pg';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

// timestamptz → Date, bigint (count(*)) → number when safe
pg.types.setTypeParser(20, (v) => { const n = Number(v); return Number.isSafeInteger(n) ? n : v; });
pg.types.setTypeParser(1700, (v) => Number(v));

let pool;
export function getPool() {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: env().DATABASE_URL,
      max: env().DB_POOL_MAX,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
      application_name: process.env.SERVICE_NAME || 'lead-engine',
    });
    pool.on('error', (err) => logger.error({ err }, 'idle pg client error'));
  }
  return pool;
}

export const q = (text, params) => getPool().query(text, params);
export const rows = async (text, params) => (await getPool().query(text, params)).rows;
export const one = async (text, params) => (await getPool().query(text, params)).rows[0];

/** Runs fn(client) inside BEGIN/COMMIT; rolls back on any error. */
export async function tx(fn) {
  const client = await getPool().connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    try { await client.query('rollback'); } catch { /* connection already broken */ }
    throw err;
  } finally {
    client.release();
  }
}

/** Like Apps Script's LockService.getScriptLock().tryLock(): a transaction-scoped advisory lock by name.
 *  Returns false (and does nothing) when another process holds it. */
export async function withLock(name, fn) {
  return tx(async (c) => {
    const got = (await c.query('select pg_try_advisory_xact_lock(hashtext($1)) as ok', [name])).rows[0].ok;
    if (!got) return { skipped: 'locked' };
    return fn(c);
  });
}

export async function closePool() {
  if (pool) { const p = pool; pool = undefined; await p.end(); }
}
