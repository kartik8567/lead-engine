// Outbound CRM webhook: every person in the call queue is pushed once per reason to the CRM (the sales team's
// tool). Idempotent: crm_pushes (person_id, reason) is the key, the receiver also gets an Idempotency-Key header.
// Failed pushes are retried with the job's backoff; after 8 attempts they stay 'failed' and show on the Sync page.
import { q, withLock } from '../db/pool.js';
import { crmClient } from '../providers/crm.js';

export const CRM = { MAX_PER_RUN: 100, MAX_ATTEMPTS: 8 };

export async function crmPush({ now = new Date() } = {}) {
  return withLock('crm-push', async (c) => {
    // new queue entries -> queued pushes (one per person + reason, never duplicated)
    const added = (await c.query(`insert into crm_pushes (person_id, reason, payload)
        select cq.person_id, cq.reason, jsonb_build_object(
          'person_id', cq.person_id, 'reason', cq.reason, 'reason_code', md5(cq.reason), 'priority', cq.priority, 'name', cq.name, 'phone', cq.phone,
          'whatsapp', cq.whatsapp, 'email', cq.email, 'stage', cq.stage, 'actions', cq.actions, 'last_seen', cq.last_seen, 'country', cq.country)
        from call_queue cq
      on conflict (person_id, reason) do nothing`)).rowCount;
    const due = (await c.query(`select * from crm_pushes where status in ('queued', 'retry') and attempts < $1 order by attempts, person_id limit $2`,
      [CRM.MAX_ATTEMPTS, CRM.MAX_PER_RUN])).rows;
    let ok = 0; let bad = 0;
    for (const p of due) {
      let res;
      try { res = await crmClient.push({ ...p.payload, pushed_at: now.toISOString() }); } catch (err) { res = { ok: false, code: 0, text: String(err.message || err) }; }
      const status = res.ok ? 'sent' : (p.attempts + 1 >= CRM.MAX_ATTEMPTS ? 'failed' : 'retry');
      await c.query('update crm_pushes set status = $3, attempts = attempts + 1, pushed_at = $4, response = $5 where person_id = $1 and reason = $2',
        [p.person_id, p.reason, status, now, `${res.code} ${String(res.text || '').slice(0, 180)}${crmClient.name === 'mock' ? ' · mock' : ''}`]);
      if (res.ok) ok++; else bad++;
    }
    return { added, pushed: ok, failed: bad };
  });
}

export const crmPushStats = async () => (await q(`select status, count(*)::int as n from crm_pushes group by status order by status`)).rows;
