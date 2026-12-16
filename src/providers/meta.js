// Meta Lead Ads (Graph API lead retrieval) and the Conversions API, behind interfaces. Mock by default; the real
// API is used only when the tokens are set. The mock is deterministic so tests and load tests are repeatable.
import { createHash } from 'node:crypto';
import { env, usingRealMeta, usingRealCapi } from '../config/env.js';
import { brand } from '../config/brand.js';

const FIRST = ['Aarav', 'Diya', 'Kabir', 'Ananya', 'Rohan', 'Isha', 'Vihaan', 'Meera', 'Arjun', 'Sara', 'Karan', 'Nisha', 'Dev', 'Priya', 'Omar', 'Leah', 'Ravi', 'Tanvi'];
const LAST = ['Rao', 'Mehta', 'Iyer', 'Kapoor', 'Nair', 'Shah', 'Verma', 'Das', 'Pillai', 'Bose', 'Khan', 'Joshi', 'Menon', 'Gill'];

function mockLead(leadgenId) {
  const h = createHash('sha256').update(String(leadgenId)).digest();
  const f = FIRST[h[0] % FIRST.length]; const l = LAST[h[1] % LAST.length];
  const phone = `9${String(h.readUInt32BE(2)).padStart(9, '0').slice(0, 9)}`;
  const forms = ['AI webinar form', 'AIE 1:1 call form', 'Data 1:1 demo form'];
  const form = forms[h[6] % forms.length];
  return {
    id: String(leadgenId), created_time: new Date().toISOString(), platform: h[7] % 2 ? 'ig' : 'fb', is_organic: h[8] % 5 === 0,
    form_name: form, campaign_name: form.replace(' form', ' campaign'), adset_name: 'broad 22-45', ad_name: `creative ${1 + (h[9] % 4)}`,
    field_data: [
      { name: 'full_name', values: [`${f} ${l}`] },
      { name: 'email', values: [`${f}.${l}${h[10] % 90}@inbox.test`.toLowerCase()] },
      { name: 'phone_number', values: [`p:+91${phone}`] },
      { name: 'what_is_your_experience?', values: [['0-2_years', '3-5_years', '6+_years'][h[11] % 3]] },
    ],
  };
}

export const metaLeads = {
  get name() { return usingRealMeta() ? 'graph' : 'mock'; },
  /** Lead details for a leadgen webhook id → flat row like the Meta Sheets connector wrote (meta_form_leads). */
  async fetchLead(leadgenId) {
    let j;
    if (usingRealMeta()) {
      const fields = 'id,created_time,platform,is_organic,form_id,ad_id,ad_name,adset_name,campaign_name,field_data';
      const res = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(leadgenId)}?fields=${fields}&access_token=${encodeURIComponent(env().META_GRAPH_TOKEN)}`, { signal: AbortSignal.timeout(15000) });
      j = await res.json();
      if (!res.ok || j.error) throw Object.assign(new Error(`Graph lead ${leadgenId}: ${j.error?.message || res.status}`), { retryable: res.status >= 500 || res.status === 429 });
    } else {
      j = mockLead(leadgenId);
    }
    const row = { id: j.id, created_time: j.created_time, platform: j.platform || '', is_organic: String(Boolean(j.is_organic)),
      form_name: j.form_name || '', campaign_name: j.campaign_name || '', adset_name: j.adset_name || '', ad_name: j.ad_name || '' };
    for (const f of j.field_data || []) row[f.name] = (f.values || []).join(', ');
    return row;
  },
};

export const capiClient = {
  get name() { return usingRealCapi() ? 'graph' : 'mock'; },
  /** POST /{pixel}/events. Returns { code, text }. */
  async send(events, testCode) {
    if (!usingRealCapi()) return { code: 200, text: JSON.stringify({ events_received: events.length, fbtrace_id: 'mock', mock: true }) };
    const body = { data: events };
    if (testCode) body.test_event_code = testCode;
    const res = await fetch(`https://graph.facebook.com/v23.0/${env().META_PIXEL_ID}/events?access_token=${encodeURIComponent(env().META_CAPI_TOKEN)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    return { code: res.status, text: (await res.text()).slice(0, 200) };
  },
  siteUrl: () => brand().siteUrl,
};
