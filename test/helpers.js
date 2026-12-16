// Test setup: a dedicated database (TEST_DATABASE_URL, default the compose postgres on 5645 / leadengine_test),
// in-memory email transport, mock WhatsApp/Meta/CRM. Each test file calls resetDb() to start from empty tables.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://leadengine:leadengine@127.0.0.1:5645/leadengine_test';
process.env.SESSION_SECRET ||= 'test-session-secret-0123456789abcdef0123456';
process.env.TRACKING_SECRET ||= 'test-tracking-secret-0123456789abcdef01234';
process.env.WEBHOOK_SECRET ||= 'test-webhook-secret-123';
process.env.EMAIL_TRANSPORT = 'memory';
process.env.WA_MODE = 'api';
process.env.LOG_LEVEL = 'silent';
process.env.NURTURE_TRICKLE_MS = '0';
process.env.META_VERIFY_TOKEN = 'verify-me';
for (const k of ['META_GRAPH_TOKEN', 'META_CAPI_TOKEN', 'WHATSAPP_TOKEN', 'CRM_WEBHOOK_URL']) delete process.env[k];

const { createHmac } = await import('node:crypto');
const { migrate } = await import('../src/db/migrate.js');
const { q, tx, closePool } = await import('../src/db/pool.js');
const { brand } = await import('../src/config/brand.js');
const { memoryOutbox } = await import('../src/providers/mailer.js');

let migrated = false;
export async function resetDb({ reference = true } = {}) {
  if (!migrated) { await migrate(); migrated = true; }
  const tables = (await q(`select tablename from pg_tables where schemaname = 'public' and tablename <> 'schema_migrations'`)).rows.map((r) => r.tablename);
  await q(`begin; set local leadengine.rawlog_edit = 'on'; truncate ${tables.map((t) => `"${t}"`).join(', ')} restart identity cascade; commit;`);
  memoryOutbox.length = 0;
  if (reference) await seedReference();
}

/** Courses from the brand file and a small set of sequences + one upcoming webinar. */
export async function seedReference(now = new Date()) {
  for (const c of brand().courses) {
    await q('insert into courses (code, name, short, tag_match, path, next_batch, both_certs) values ($1,$2,$3,$4,$5,$6,$7)', [c.code, c.name, c.short, c.tagMatch, c.path, c.nextBatch, c.both]);
  }
  const seq = [
    ['demo', 1, '0h', 'both', 'le_demo_ack', 'UTILITY', 'Hi {{first_name}}', 'Thanks {{first_name}}', 'Hello {{first_name}}, we will call you.'],
    ['demo', 2, '24h', 'whatsapp', 'le_demo_nudge', 'MARKETING', 'Still keen, {{first_name}}?', '', ''],
    ['webinar', 1, '0h', 'both', 'le_webinar_confirm', 'UTILITY', 'Seat confirmed {{first_name}}', 'You are registered: {{event_name}}', 'See you at {{event_when}}'],
    ['webinar', 2, 'event-2h', 'email', '', 'UTILITY', '', 'Today: your link', '{{join_link}}'],
    ['syllabus', 1, '0h', 'email', '', 'UTILITY', '', 'Your {{course}} syllabus', 'Here it is: {{syllabus_url}}'],
    ['default', 1, '0h', 'email', '', 'UTILITY', '', 'Thanks for contacting us', 'Hi {{first_name}}'],
  ];
  for (const s of seq) {
    await q(`insert into sequences (sequence, step, delay, channel, journey, wa_template, wa_category, wa_text, email_subject, email_body) values ($1,$2,$3,$4,$1,$5,$6,$7,$8,$9)`, s);
  }
  await q(`insert into webinars (tag_match, name, starts_at, join_link) values ('webinar-ai', 'Test webinar', $1, 'https://live.example/w')`, [new Date(+now + 3 * 86400e3)]);
}

export const sign = (body, secret = process.env.WEBHOOK_SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
export const lastMail = () => memoryOutbox[memoryOutbox.length - 1];
export { q, tx, closePool, memoryOutbox, brand };

/** A business-hours time (11:00 in the brand time zone) on the given day offset: WhatsApp caps allow sending. */
export async function businessTime(daysFromNow = 0, hh = 11) {
  const { zonedTime, localParts } = await import('../src/lib/dates.js');
  const tz = brand().timezone;
  const p = localParts(new Date(Date.now() + daysFromNow * 86400e3), tz);
  return zonedTime(p.year, p.month, p.day, hh, 0, 0, tz);
}
