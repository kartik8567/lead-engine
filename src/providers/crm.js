// Outbound CRM webhook. Real: POST JSON to CRM_WEBHOOK_URL with an HMAC-SHA256 signature header.
// Mock (no URL set): accepted and recorded, so the call-queue push can be demonstrated end to end.
import { createHmac } from 'node:crypto';
import { env } from '../config/env.js';

export const crmClient = {
  get name() { return env().CRM_WEBHOOK_URL ? 'webhook' : 'mock'; },
  async push(payload) {
    const url = env().CRM_WEBHOOK_URL;
    const body = JSON.stringify(payload);
    if (!url) return { ok: true, code: 202, text: 'mock CRM: accepted' };
    const sig = createHmac('sha256', env().CRM_WEBHOOK_SECRET || env().WEBHOOK_SECRET).update(body).digest('hex');
    const res = await fetch(url, {
      method: 'POST', body, signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', 'X-Lead-Engine-Signature': `sha256=${sig}`, 'Idempotency-Key': `${payload.person_id}:${payload.reason_code}` },
    });
    return { ok: res.ok, code: res.status, text: (await res.text()).slice(0, 200) };
  },
};
