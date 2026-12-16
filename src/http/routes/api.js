// Dashboard API (session + role + CSRF). Read endpoints need 'viewer'; actions 'manager'; switches and users 'admin'.
import { Router } from 'express';
import { z } from 'zod';
import { q, one, rows } from '../../db/pool.js';
import { brand } from '../../config/brand.js';
import { env, usingRealCapi, usingRealMeta, usingRealWhatsApp } from '../../config/env.js';
import { listSettings, setFlag, getSettings, FLAG_DEFAULTS } from '../../lib/settings.js';
import { idsFor } from '../../lib/identity.js';
import { parseCsv, importCsv } from '../../ingest/csv.js';
import { enqueue } from '../../worker/queue.js';
import { HANDLERS } from '../../worker/handlers.js';
import { nurtureDashboard, domainReport } from '../../nurture/dashboard.js';
import { sendNurtureTests } from '../../nurture/tick.js';
import { buildAudience } from '../../nurture/audience.js';
import { buildWaAudience } from '../../nurture/waAudience.js';
import { waTemplateSummary, waTemplateTest, templateDef } from '../../nurture/waSend.js';
import { capiPreview } from '../../capi/capi.js';
import { rebuildClean } from '../../clean/leadsClean.js';
import { campaignNames } from '../../tracking/tracker.js';
import { createUser, requireRole, ROLES } from '../auth.js';
import { runView, facetValues, toCsv, VIEWS } from '../views.js';
import { parse, HttpError } from '../errors.js';

const viewer = requireRole('viewer');
const manager = requireRole('manager');
const admin = requireRole('admin');
const audit = (req, action, detail) => q('insert into audit_log (actor, action, detail) values ($1, $2, $3)', [req.user.email, action, detail]);

export function apiRoutes() {
  const r = Router();

  r.get('/api/meta', viewer, async (req, res) => {
    const b = brand();
    res.json({
      brand: { name: b.name, shortName: b.shortName, logo: b.logo, colors: b.colors, timezone: b.timezone, regions: b.regions.map(({ code, label }) => ({ code, label })) },
      user: { email: req.user.email, name: req.user.name, role: req.user.role }, csrf: req.user.csrf,
      providers: { email: env().EMAIL_TRANSPORT === 'memory' ? 'memory' : `smtp ${env().SMTP_HOST}`, metaLeads: usingRealMeta() ? 'graph' : 'mock',
        capi: usingRealCapi() ? 'graph' : 'mock', whatsapp: usingRealWhatsApp() ? 'cloud' : 'mock', crm: env().CRM_WEBHOOK_URL ? 'webhook' : 'mock' },
      flags: await getSettings(),
      waTemplates: Object.keys(b.waTemplates),
    });
  });

  // ---------------------------------------------------------------- spreadsheet views
  r.get('/api/views/:name', viewer, async (req, res) => {
    const v = VIEWS[req.params.name];
    if (!v) throw new HttpError(404, 'No such view');
    if (ROLES[req.user.role] < ROLES[v.role]) throw new HttpError(403, `Needs the ${v.role} role`);
    if (req.query.format === 'csv') {
      const out = await runView(req.params.name, req.query, { all: true });
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="${req.params.name}-${new Date().toISOString().slice(0, 10)}.csv"`);
      return res.send(`\uFEFF${toCsv(out)}`);
    }
    res.json(await runView(req.params.name, req.query));
  });
  r.get('/api/views/:name/facets/:key', viewer, async (req, res) => res.json(await facetValues(req.params.name, req.params.key)));

  // ---------------------------------------------------------------- lead dashboard (lead_dashboard tab)
  r.get('/api/dashboard/leads', viewer, async (_req, res) => {
    const run = await one('select * from clean_runs order by id desc limit 1');
    const counts = await one(`select (select count(*) from lead_events)::int as raw, (select count(*) from followups)::int as followups,
      (select count(*) from followups where status = 'active')::int as active, (select count(*) from call_queue)::int as call_queue,
      (select count(*) from email_suppressions)::int as suppressed, (select count(*) from stop_requests)::int as stopped,
      (select count(*) from inbound_submissions where status = 'held')::int as held, (select count(*) from lead_rescue where status = '')::int as parked`);
    const sources = await rows(`select source, count(*)::int as n, count(*) filter (where ts > now() - interval '7 days')::int as d7 from lead_events group by 1 order by 2 desc`);
    res.json({ run, counts, sources });
  });
  r.post('/api/clean/rebuild', manager, async (req, res) => { await audit(req, 'leads-clean', {}); res.json(await rebuildClean()); });
  r.get('/api/clean/preview', viewer, async (_req, res) => res.json(await rebuildClean({ dry: true })));

  // ---------------------------------------------------------------- nurture
  r.get('/api/nurture/dashboard', viewer, async (req, res) => res.json(await nurtureDashboard(String(req.query.region || brand().regions[0].code))));
  r.get('/api/nurture/domains/:emailId', viewer, async (req, res) => res.json(await domainReport(req.params.emailId)));
  r.post('/api/nurture/audience', manager, async (req, res) => { await audit(req, 'nurture-audience', {}); res.json(await buildAudience()); });
  r.post('/api/nurture/test', manager, async (req, res) => { await audit(req, 'nurture-test', {}); res.json(await sendNurtureTests()); });
  r.get('/api/email/campaigns', viewer, async (_req, res) => res.json(await campaignNames()));

  // ---------------------------------------------------------------- WhatsApp
  r.get('/api/whatsapp/templates', viewer, async (_req, res) => res.json(await waTemplateSummary()));
  r.post('/api/whatsapp/audience', manager, async (req, res) => { await audit(req, 'wa-audience', {}); res.json(await buildWaAudience()); });
  r.post('/api/whatsapp/test', manager, async (req, res) => {
    const { template } = parse(z.object({ template: z.string().max(80) }), req.body);
    await audit(req, 'wa-test', { template });
    res.json(await waTemplateTest(template));
  });
  // one template to its segment, now or at a given time (the original's one-off triggers); still obeys wa_go
  r.post('/api/whatsapp/send', admin, async (req, res) => {
    const { template, at } = parse(z.object({ template: z.string().max(80), at: z.string().max(40).optional() }), req.body);
    templateDef(template);
    const runAt = at ? new Date(at) : null;
    if (runAt && Number.isNaN(runAt.getTime())) throw new HttpError(400, 'at must be a date-time');
    const id = await enqueue('wa-send', { template }, { runAt, dedupeKey: `wa-send:${template}`, maxAttempts: 1 });
    await audit(req, 'wa-send-scheduled', { template, at: runAt || 'now', job: id });
    res.json({ queued: Boolean(id), job: id, runAt: runAt || new Date() });
  });

  // ---------------------------------------------------------------- conversions API
  r.get('/api/capi/preview', viewer, async (_req, res) => res.json(await capiPreview()));

  // ---------------------------------------------------------------- switches, jobs
  r.get('/api/settings', viewer, async (_req, res) => res.json({ flags: Object.keys(FLAG_DEFAULTS), settings: await listSettings() }));
  r.put('/api/settings/:key', admin, async (req, res) => {
    const { value } = parse(z.object({ value: z.enum(['yes', 'no']) }), req.body);
    await setFlag(req.params.key, value, req.user.email);
    res.json({ ok: true, key: req.params.key, value });
  });
  r.post('/api/jobs/run', manager, async (req, res) => {
    const { kind } = parse(z.object({ kind: z.string().max(40) }), req.body);
    if (!HANDLERS[kind] || kind === 'wa-send') throw new HttpError(400, 'Unknown job');
    const id = await enqueue(kind, {}, { dedupeKey: `manual:${kind}`, maxAttempts: 1 });
    await audit(req, 'run-job', { kind, job: id });
    res.json({ queued: Boolean(id), job: id, note: id ? 'The worker picks it up within a few seconds.' : 'Already queued.' });
  });
  r.get('/api/jobs/:id', viewer, async (req, res) => {
    const j = await one('select id, kind, status, attempts, result, last_error, run_at, finished_at from jobs where id = $1', [Number(req.params.id) || 0]);
    if (!j) throw new HttpError(404, 'No such job');
    res.json(j);
  });

  // ---------------------------------------------------------------- data entry
  r.post('/api/import/csv', manager, async (req, res) => {
    const { csv, fileName } = parse(z.object({ csv: z.string().min(1).max(10_000_000), fileName: z.string().max(200).default('') }), req.body);
    const out = await importCsv(csv, { actor: req.user.email, fileName });
    if (out.error) throw new HttpError(400, out.error);
    res.json(out);
  });
  r.post('/api/exclusions', manager, async (req, res) => {
    const { value, note } = parse(z.object({ value: z.string().trim().min(3).max(200), note: z.string().max(200).default('') }), req.body);
    const ids = value.includes('@') ? idsFor(value, '') : idsFor('', value);
    if (!ids.length) throw new HttpError(400, 'Give a valid email or a phone number with 7+ digits');
    for (const k of ids) await q('insert into exclusions (id_key, value, note) values ($1, $2, $3) on conflict (id_key) do update set note = excluded.note', [k, value, note]);
    await audit(req, 'exclusion-add', { ids });
    res.json({ ok: true, ids });
  });
  r.delete('/api/exclusions/:key', manager, async (req, res) => {
    const n = (await q('delete from exclusions where id_key = $1', [req.params.key])).rowCount;
    await audit(req, 'exclusion-remove', { key: req.params.key });
    res.json({ removed: n });
  });
  // Bounced once = never emailed again. Only an admin can let one address back in, and it is audited.
  r.delete('/api/suppressions/:email', admin, async (req, res) => {
    const email = String(req.params.email).toLowerCase();
    const row = await one('delete from email_suppressions where email = $1 returning *', [email]);
    if (!row) throw new HttpError(404, 'Not on the list');
    await audit(req, 'suppression-remove', { email, was: row.reason });
    res.json({ removed: email });
  });
  r.post('/api/customers', manager, async (req, res) => {
    const { email, name } = parse(z.object({ email: z.email().max(200), name: z.string().max(100).default('') }), req.body);
    await q(`insert into customers (email, name, source) values (lower($1), $2, 'manual') on conflict (email) do nothing`, [email, name]);
    await q(`update followups set status = 'converted', converted_at = coalesce(converted_at, now()), next_step = null, next_due = null, updated_at = now()
      where lower(email) = lower($1) and status not in ('converted')`, [email]);
    await audit(req, 'customer-add', { email });
    res.json({ ok: true });
  });
  r.get('/api/webinars', viewer, async (_req, res) => res.json(await rows(`select w.*, (select count(*) from webinar_attendees a where a.webinar_id = w.id)::int as attendees from webinars w order by starts_at desc`)));
  // the attendee list of a webinar (Zoom report CSV: needs an email or name column)
  r.post('/api/webinars/:id/attendees', manager, async (req, res) => {
    const { csv } = parse(z.object({ csv: z.string().min(1).max(5_000_000) }), req.body);
    const w = await one('select id from webinars where id = $1', [Number(req.params.id) || 0]);
    if (!w) throw new HttpError(404, 'No such webinar');
    const grid = parseCsv(csv);
    const head = (grid[0] || []).map((h) => h.trim().toLowerCase());
    const ei = head.findIndex((h) => /e-?mail/.test(h)); const ni = head.findIndex((h) => /name/.test(h));
    if (ei < 0 && ni < 0) throw new HttpError(400, 'Needs an email or a name column');
    let added = 0;
    for (const row of grid.slice(1)) {
      const email = ei >= 0 ? String(row[ei] || '').trim().toLowerCase() : ''; const name = ni >= 0 ? String(row[ni] || '').trim() : '';
      if (!email && !name) continue;
      added += (await q(`insert into webinar_attendees (webinar_id, email, name) select $1, $2, $3
        where not exists (select 1 from webinar_attendees where coalesce(webinar_id, 0) = $1 and email = $2 and name = $3)`, [w.id, email, name])).rowCount;
    }
    await audit(req, 'attendees-upload', { webinar: w.id, added });
    res.json({ added });
  });

  // ---------------------------------------------------------------- users
  r.get('/api/users', admin, async (_req, res) => res.json(await rows('select id, email, name, role, disabled, created_at, last_login_at from users order by id')));
  r.post('/api/users', admin, async (req, res) => {
    const p = parse(z.object({ email: z.email().max(200), name: z.string().min(1).max(100), role: z.enum(['admin', 'manager', 'viewer']), password: z.string().min(10).max(200) }), req.body);
    const u = await createUser(p);
    await audit(req, 'user-upsert', { email: u.email, role: u.role });
    res.json(u);
  });
  r.patch('/api/users/:id', admin, async (req, res) => {
    const p = parse(z.object({ disabled: z.boolean().optional(), role: z.enum(['admin', 'manager', 'viewer']).optional() }), req.body);
    if (Number(req.params.id) === req.user.id) throw new HttpError(400, 'You cannot change your own account here');
    const u = await one(`update users set disabled = coalesce($2, disabled), role = coalesce($3, role) where id = $1 returning id, email, role, disabled`, [Number(req.params.id) || 0, p.disabled ?? null, p.role ?? null]);
    if (!u) throw new HttpError(404, 'No such user');
    if (p.disabled) await q('delete from sessions where user_id = $1', [u.id]);
    await audit(req, 'user-update', u);
    res.json(u);
  });
  return r;
}
