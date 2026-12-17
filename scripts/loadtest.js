// Load test of the ingestion webhook (POST /webhooks/leads) with autocannon.
//   npm run loadtest                         # against http://localhost:8205 (docker compose up)
//   BASE_URL=... WEBHOOK_SECRET=... DURATION=20 CONNECTIONS=50 npm run loadtest
//
// Phase 1 sends unique, HMAC-signed leads (every request is a new submission).
// Phase 2 replays ids already sent in phase 1, to measure the idempotent path (stored once, answered 200).
import autocannon from 'autocannon';
import { createHmac } from 'node:crypto';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:8205';
const SECRET = process.env.WEBHOOK_SECRET || 'local-dev-only-webhook-secret';
const DURATION = Number(process.env.DURATION || 20);
const CONNECTIONS = Number(process.env.CONNECTIONS || 50);
const run = `lt${Date.now().toString(36)}`;
const sign = (body) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
const tags = ['enquiry', 'syllabus-data-science', 'webinar-ai', 'book-demo-unverified'];
const sent = [];

function lead(id, n) {
  return JSON.stringify({
    id, name: `Load Test ${n}`, email: `${id}@loadtest.example`, phone: String(9000000000 + (n % 999999999)), phone_country_code: '91',
    tag: tags[n % tags.length], country: 'India', city: 'Pune', utm_source: n % 3 ? 'google' : 'facebook', page: '/load-test',
  });
}

function phase(title, nextBody) {
  return new Promise((resolve, reject) => {
    const inst = autocannon({
      url: `${BASE_URL}/webhooks/leads`, method: 'POST', duration: DURATION, connections: CONNECTIONS, pipelining: 1,
      headers: { 'content-type': 'application/json' },
      requests: [{
        setupRequest: (req) => {
          const body = nextBody();
          return { ...req, body, headers: { ...req.headers, 'x-signature': sign(body) } };
        },
      }],
    }, (err, res) => (err ? reject(err) : resolve(res)));
    autocannon.track(inst, { renderProgressBar: false, renderResultsTable: false, renderLatencyTable: false });
    inst.on('done', () => process.stdout.write(`${title}: done\n`));
  });
}

function summary(title, r) {
  const codes = Object.entries(r.statusCodeStats || {}).map(([k, v]) => `${k}:${v.count}`).join(' ');
  return `${title.padEnd(26)} req/s avg ${r.requests.average.toFixed(0).padStart(6)} | latency p50 ${r.latency.p50} ms, p97.5 ${r.latency.p97_5} ms, p99 ${r.latency.p99} ms | ` +
    `${r.requests.total} requests, non-2xx ${r.non2xx}, errors ${r.errors}, timeouts ${r.timeouts} | ${codes}`;
}

const health = await fetch(`${BASE_URL}/readyz`, { signal: AbortSignal.timeout(60000) }).catch(() => null);
if (!health?.ok) { console.error(`${BASE_URL}/readyz is not ready. Start the stack first: docker compose up --build`); process.exit(1); }

let n = 0;
const unique = await phase('unique leads', () => { const id = `${run}-${++n}`; if (sent.length < 200000) sent.push(id); return lead(id, n); });
let k = 0;
const dupes = await phase('replayed duplicates', () => { const i = k++ % sent.length; return lead(sent[i], i + 1); });

console.log(`\nautocannon ${CONNECTIONS} connections x ${DURATION}s each against ${BASE_URL}/webhooks/leads (HMAC verified, zod validated, upsert)`);
console.log(summary('Unique signed leads', unique));
console.log(summary('Replayed (idempotent)', dupes));
console.log(`\nCheck in SQL: select count(*), count(distinct external_id) from inbound_submissions where external_id like '${run}-%';`);
