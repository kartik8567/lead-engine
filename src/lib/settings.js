// Feature flags kept in the database (Script properties of the original): engine_paused, nurture_go,
// nurture_paused, wa_go, capi_go. Read fresh on every tick, so a switch in the UI applies within one run.
import { q, rows } from '../db/pool.js';

export const FLAG_DEFAULTS = {
  engine_paused: 'no',     // pauseAll / resumeAll
  nurture_go: 'no',        // NURT_GO
  nurture_paused: 'no',    // NURT_PAUSED
  wa_go: 'no',             // NURT_WA_GO: WhatsApp nurture is a dry run until yes
  capi_go: 'no',           // CAPI_GO
};

export async function getSettings(db = { query: q }) {
  const out = { ...FLAG_DEFAULTS };
  for (const r of (await db.query('select key, value from settings')).rows) out[r.key] = r.value;
  return out;
}

export async function getFlag(key, db = { query: q }) {
  const r = (await db.query('select value from settings where key = $1', [key])).rows[0];
  return r ? r.value : FLAG_DEFAULTS[key];
}

export const isYes = (v) => String(v).toLowerCase() === 'yes';

export async function setFlag(key, value, actor = 'system', db = { query: q }) {
  if (!(key in FLAG_DEFAULTS)) throw Object.assign(new Error(`unknown setting ${key}`), { status: 400 });
  if (!['yes', 'no'].includes(value)) throw Object.assign(new Error('value must be yes or no'), { status: 400 });
  await db.query(`insert into settings (key, value, updated_by) values ($1, $2, $3)
    on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [key, value, actor]);
  await db.query('insert into audit_log (actor, action, detail) values ($1, $2, $3)', [actor, 'setting', { key, value }]);
}

export async function listSettings() {
  return rows('select key, value, updated_at, updated_by from settings order by key');
}
