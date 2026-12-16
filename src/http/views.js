// The spreadsheet tabs as server-side views. Each view whitelists its columns, so sort and filter parameters can
// only ever name a known column (no SQL built from user input), and every value is a bound parameter.
//   GET /api/views/:name?page=1&pageSize=100&sort=col&dir=desc&f.<col>=<filter>&q=<search>&format=csv
// Filters: text "abc" = contains (case-insensitive), "=abc" exact, "!abc" does not contain, "" ignored;
// numbers/dates ">5", "<5", ">=…", "<=…", "=5"; "(blank)" = empty.
import { q } from '../db/pool.js';
import { brand } from '../config/brand.js';
import * as tracker from '../tracking/tracker.js';
import { HttpError } from './errors.js';

const C = (key, label, type = 'text', extra = {}) => ({ key, label, type, ...extra });
const F = { facet: true };

export const VIEWS = {
  lead_events: { title: 'Raw log', from: 'lead_events', sort: ['id', 'desc'], role: 'viewer', columns: [
    C('id', '#', 'int'), C('ts', 'Timestamp', 'date'), C('name', 'Name'), C('email', 'Email'), C('phone_cc', 'Phone Country Code'), C('phone', 'Phone'),
    C('tag', 'Tag', 'text', F), C('country', 'Country', 'text', F), C('city', 'City'), C('course_code', 'Course Code', 'text', F),
    C('utm_source', 'UTM Source', 'text', F), C('utm_medium', 'UTM Medium', 'text', F), C('utm_campaign', 'UTM Campaign', 'text', F), C('utm_content', 'UTM Content'),
    C('page', 'Page'), C('placement', 'Placement'), C('quiz', 'Quiz'), C('score', 'Score', 'int'), C('grade', 'Grade', 'text', F),
    C('source', 'Source', 'text', F), C('source_ref', 'Source ref')] },
  leads_clean: { title: 'leads_clean', from: 'leads_clean', sort: ['last_at', 'desc'], role: 'viewer', columns: [
    C('person_id', 'person_id'), C('name', 'name'), C('email', 'email'), C('phone', 'phone'), C('country', 'country', 'text', F),
    C('action', 'action', 'text', F), C('status', 'status', 'text', F), C('first_at', 'first_at', 'date'), C('last_at', 'last_at', 'date'),
    C('times', 'times', 'int'), C('course_code', 'course_code', 'text', F), C('course', 'course'), C('city', 'city'), C('source', 'source', 'text', F), C('campaign', 'campaign', 'text', F)] },
  people: { title: 'people', from: 'people', sort: ['last_seen', 'desc'], role: 'viewer', columns: [
    C('person_id', 'person_id'), C('name', 'name'), C('email', 'email'), C('other_emails', 'other_emails'), C('phone', 'phone'), C('whatsapp', 'whatsapp', 'link'),
    C('city', 'city'), C('country', 'country', 'text', F), C('stage', 'stage', 'text', F), C('actions', 'actions'), C('action_count', 'action_count', 'int'),
    C('first_seen', 'first_seen', 'date'), C('last_seen', 'last_seen', 'date'), C('submissions', 'submissions', 'int'), C('verified', 'verified', 'text', F),
    C('course_codes', 'course_codes'), C('do_not_contact', 'do_not_contact', 'text', F), C('followup_status', 'followup_status', 'text', F), C('call_reason', 'call_reason', 'text', F)] },
  call_queue: { title: 'call_queue', from: 'call_queue', sort: ['priority', 'asc'], sort2: 'last_seen desc', role: 'viewer', columns: [
    C('priority', 'priority', 'int', F), C('reason', 'reason', 'text', F), C('name', 'name'), C('phone', 'phone'), C('whatsapp', 'whatsapp', 'link'),
    C('email', 'email'), C('stage', 'stage', 'text', F), C('actions', 'actions'), C('last_seen', 'last_seen', 'date'), C('country', 'country', 'text', F), C('person_id', 'person_id'),
    C('crm', 'CRM push', 'text', { facet: true, expr: `coalesce((select p.status from crm_pushes p where p.person_id = call_queue.person_id and p.reason = call_queue.reason), 'not yet')` })] },
  followups: { title: 'followups', from: 'followups', sort: ['enrolled', 'desc'], role: 'viewer', columns: [
    C('lead_id', 'lead_id'), C('created', 'created', 'date'), C('enrolled', 'enrolled', 'date'), C('name', 'name'), C('email', 'email'), C('cc', 'cc'), C('phone', 'phone'),
    C('wa_number', 'wa_number'), C('tag', 'tag', 'text', F), C('sequence', 'sequence', 'text', F), C('course_code', 'course_code', 'text', F),
    C('country', 'country', 'text', F), C('status', 'status', 'text', F), C('next_step', 'next_step', 'int'), C('next_due', 'next_due', 'date'),
    C('last_sent', 'last_sent', 'date'), C('steps_sent', 'steps_sent', 'int'), C('replied_at', 'replied_at', 'date'), C('repeats', 'repeats', 'int'),
    C('score', 'score', 'int'), C('grade', 'grade', 'text', F), C('source', 'source', 'text', F), C('notes', 'notes')] },
  messages: { title: 'messages', from: 'messages', sort: ['id', 'desc'], role: 'viewer', columns: [
    C('id', '#', 'int'), C('at', 'at', 'date'), C('lead_id', 'lead_id'), C('name', 'name'), C('channel', 'channel', 'text', F), C('step', 'step'),
    C('template_key', 'template / key', 'text', F), C('journey', 'journey', 'text', F), C('campaign', 'campaign', 'text', F),
    C('template_or_subject', 'template_or_subject'), C('recipient', 'recipient'), C('status', 'status', 'text', F), C('category', 'category', 'text', F), C('detail', 'detail')] },
  inbound_submissions: { title: 'Sync log', from: 'inbound_submissions', sort: ['id', 'desc'], role: 'viewer', columns: [
    C('id', '#', 'int'), C('received_at', 'received', 'date'), C('source', 'source', 'text', F), C('external_id', 'external id'),
    C('status', 'status', 'text', F), C('result', 'result', 'text', F), C('processed_at', 'processed', 'date'), C('lead_event_id', 'raw row', 'int'),
    C('who', 'who', 'text', { expr: `coalesce(nullif(payload->>'email', ''), nullif(payload->>'name', ''), nullif(payload->>'full_name', ''), '')` })] },
  guard_log: { title: 'LeadGuard log', from: 'guard_log', sort: ['id', 'desc'], role: 'viewer', columns: [
    C('id', '#', 'int'), C('at', 'at', 'date'), C('what', 'what', 'text', F), C('detail', 'detail')] },
  lead_rescue: { title: 'Parked leads', from: 'lead_rescue', sort: ['id', 'desc'], role: 'viewer', columns: [
    C('id', '#', 'int'), C('parked_at', 'parked', 'date'), C('writer', 'writer', 'text', F), C('reason', 'reason'), C('status', 'status', 'text', F),
    C('handled_at', 'handled', 'date'), C('lead_event_id', 'raw row', 'int'), C('who', 'who', 'text', { expr: `coalesce(nullif(row_data->>'email', ''), row_data->>'phone', '')` })] },
  email_suppressions: { title: 'email_bounced', from: 'email_suppressions', sort: ['first_at', 'desc'], role: 'viewer', columns: [
    C('email', 'email'), C('reason', 'reason', 'text', F), C('event', 'event', 'text', F), C('first_at', 'first_at', 'date'),
    C('subject', 'subject'), C('detail', 'detail'), C('added_by', 'added_by', 'text', F)] },
  stop_requests: { title: 'stop_requests', from: 'stop_requests', sort: ['checked_at', 'desc'], role: 'viewer', columns: [
    C('wa_number', 'wa_number'), C('name', 'name'), C('message', 'message'), C('asked_at', 'asked_at', 'date'), C('checked_at', 'stopped_at', 'date'), C('emails', 'emails'), C('actions', 'actions')] },
  inbox: { title: 'inbox', from: 'inbox', sort: ['id', 'desc'], role: 'viewer', columns: [
    C('id', '#', 'int'), C('at', 'at', 'date'), C('channel', 'channel', 'text', F), C('sender', 'from'), C('name', 'name'), C('body', 'message'),
    C('lead_id', 'lead_id'), C('action', 'action', 'text', F)] },
  nurture_audience: { title: 'Nurture audience', from: 'nurture_audience', sort: ['email', 'asc'], role: 'viewer', columns: [
    C('email', 'email'), C('first_name', 'first_name'), C('country', 'country', 'text', F), C('region', 'region', 'text', F), C('tag', 'tag', 'text', F),
    C('send', 'send', 'bool', F), C('skip_reason', 'skip_reason', 'text', F), C('attended', 'attended_webinar'), C('course_code', 'course', 'text', F), C('emails_promote', 'emails promote')] },
  nurture_sends: { title: 'nurture_sends', from: 'nurture_sends', sort: ['id', 'desc'], role: 'viewer', columns: [
    C('id', '#', 'int'), C('at', 'at', 'date'), C('email_id', 'email_id', 'text', F), C('recipient', 'recipient'), C('first_name', 'first_name'),
    C('status', 'status', 'text', F), C('region', 'region', 'text', F), C('detail', 'detail')] },
  wa_audience: { title: 'WhatsApp list', from: 'wa_audience', sort: ['wa_number', 'asc'], role: 'viewer', columns: [
    C('wa_number', 'wa_number'), C('first_name', 'first_name'), C('email', 'email'), C('cc', 'cc', 'text', F), C('country', 'country', 'text', F),
    C('tag', 'tag', 'text', F), C('segment', 'segment', 'text', F), C('skip', 'skip', 'text', F), C('attended', 'attended_webinar'),
    C('stamps', 'sends', 'text', { expr: `coalesce((select string_agg(key || ': ' || value, ' | ') from jsonb_each_text(stamps)), '')` })] },
  capi_sends: { title: 'capi_sends', from: 'capi_sends', sort: ['sent_at', 'desc'], role: 'viewer', columns: [
    C('sent_at', 'sent_at', 'date'), C('event_id', 'event_id'), C('tag', 'tag', 'text', F), C('country', 'country', 'text', F),
    C('utm_content', 'utm_content'), C('status', 'status', 'text', F), C('response', 'response')] },
  crm_pushes: { title: 'CRM pushes', from: 'crm_pushes', sort: ['pushed_at', 'desc'], role: 'viewer', columns: [
    C('person_id', 'person_id'), C('reason', 'reason', 'text', F), C('status', 'status', 'text', F), C('attempts', 'attempts', 'int'),
    C('pushed_at', 'pushed_at', 'date'), C('response', 'response'), C('name', 'name', 'text', { expr: `payload->>'name'` })] },
  jobs: { title: 'Jobs', from: 'jobs', sort: ['id', 'desc'], role: 'manager', columns: [
    C('id', '#', 'int'), C('kind', 'kind', 'text', F), C('status', 'status', 'text', F), C('run_at', 'run_at', 'date'), C('attempts', 'attempts', 'int'),
    C('finished_at', 'finished_at', 'date'), C('result', 'result', 'text', { expr: `coalesce(result::text, '')` }), C('last_error', 'last_error')] },
  schedules: { title: 'Schedules', from: 'schedules', sort: ['name', 'asc'], role: 'manager', columns: [
    C('name', 'name'), C('cron', 'cron'), C('job_kind', 'job'), C('enabled', 'enabled', 'bool'), C('last_run_at', 'last_run_at', 'date'), C('next_run_at', 'next_run_at', 'date')] },
  exclusions: { title: 'Exclude from CRM', from: 'exclusions', sort: ['created_at', 'desc'], role: 'viewer', columns: [
    C('id_key', 'key'), C('value', 'value'), C('note', 'note'), C('created_at', 'added', 'date')] },
  customers: { title: 'Customers', from: 'customers', sort: ['purchased_at', 'desc'], role: 'viewer', columns: [
    C('email', 'email'), C('name', 'name'), C('source', 'source', 'text', F), C('purchased_at', 'since', 'date')] },
  audit_log: { title: 'Audit log', from: 'audit_log', sort: ['id', 'desc'], role: 'admin', columns: [
    C('id', '#', 'int'), C('at', 'at', 'date'), C('actor', 'actor', 'text', F), C('action', 'action', 'text', F), C('detail', 'detail', 'text', { expr: 'detail::text' })] },

  // computed views (email tracker): produced by functions, then filtered / sorted / paged the same way
  email_plan: { title: 'email_plan', fn: tracker.plan, sort: [null, 'asc'], role: 'viewer', columns: [
    C('email_key', 'email_key'), C('journey', 'journey', 'text', F), C('step', 'step', 'int'), C('email', 'email'), C('goes_out', 'goes_out'),
    C('sent', 'sent', 'int'), C('delivered', 'delivered', 'int'), C('opened', 'opened', 'int'), C('clicked', 'clicked', 'int'), C('bounced', 'bounced', 'int'),
    C('unsubscribed', 'unsubscribed', 'int'), C('replied', 'replies', 'int'), C('open_rate', 'open %', 'pct'), C('click_rate', 'click %', 'pct')] },
  email_tracking: { title: 'email_tracking', fn: tracker.recipients, sort: ['sent_at', 'desc'], role: 'viewer', columns: [
    C('email_key', 'email_key', 'text', F), C('journey', 'journey', 'text', F), C('step', 'step'), C('email', 'email'), C('name', 'name'), C('address', 'address'),
    C('country', 'country', 'text', F), C('campaign', 'campaign', 'text', F), C('sent_at', 'sent_at'), C('status', 'status', 'text', F),
    C('delivered', 'delivered', 'int'), C('opened', 'opened', 'int'), C('clicked', 'clicked', 'int'), C('bounced', 'bounced', 'int'), C('unsubscribed', 'unsubscribed', 'int'), C('replied', 'replied', 'int'),
    C('first_open', 'first_open'), C('first_click', 'first_click'), C('opens', 'opens', 'int'), C('clicks', 'clicks', 'int')] },
  email_campaigns: { title: 'By campaign', fn: tracker.byCampaign, sort: ['last_sent', 'desc'], role: 'viewer', columns: [
    C('campaign', 'campaign'), C('first_sent', 'first sent', 'date'), C('last_sent', 'last sent', 'date'), C('sent', 'sent', 'int'), C('delivered', 'delivered', 'int'),
    C('opened', 'opened', 'int'), C('clicked', 'clicked', 'int'), C('bounced', 'bounced', 'int'), C('unsubscribed', 'unsubscribed', 'int'), C('replies', 'replies', 'int'),
    C('delivery_rate', 'delivered %', 'pct'), C('open_rate', 'open %', 'pct'), C('click_rate', 'click %', 'pct'), C('bounce_rate', 'bounce %', 'pct')] },
  email_days: { title: 'By day', fn: (p) => tracker.byDay(p.campaign || ''), sort: ['day', 'desc'], role: 'viewer', columns: [
    C('day', 'day'), C('sent', 'sent', 'int'), C('delivered', 'delivered', 'int'), C('opened', 'opened', 'int'), C('clicked', 'clicked', 'int'), C('bounced', 'bounced', 'int'),
    C('unsubscribed', 'unsubscribed', 'int'), C('replies', 'replies', 'int'), C('delivery_rate', 'delivered %', 'pct'), C('open_rate', 'open %', 'pct'), C('click_rate', 'click %', 'pct'), C('bounce_rate', 'bounce %', 'pct')] },
};

const NUMERIC = new Set(['int', 'num', 'pct']);
const colSql = (c) => (c.expr ? `(${c.expr})` : `"${c.key}"`);

/** Parses one filter string into { op, value } or null. */
export function parseFilter(type, raw) {
  const v = String(raw ?? '').trim();
  if (!v) return null;
  if (v === '(blank)') return { op: 'blank' };
  if (type === 'bool') return { op: 'eq', value: /^(yes|true|1)$/i.test(v) };
  const m = /^(>=|<=|>|<|=|!)(.*)$/.exec(v);
  if (NUMERIC.has(type) || type === 'date') {
    if (m && m[1] !== '!') return { op: m[1], value: m[2].trim() };
    return NUMERIC.has(type) ? { op: '=', value: v } : { op: 'like', value: v };
  }
  if (m && m[1] === '=') return { op: '=', value: m[2] };
  if (m && m[1] === '!') return { op: 'notlike', value: m[2] };
  return { op: 'like', value: v };
}

function buildWhere(view, query, params) {
  const where = [];
  for (const col of view.columns) {
    const f = parseFilter(col.type, query[`f.${col.key}`]);
    if (!f) continue;
    const e = colSql(col);
    if (f.op === 'blank') { where.push(`(${e} is null or ${e}::text = '')`); continue; }
    if (f.op === 'like') { params.push(`%${f.value}%`); where.push(`${e}::text ilike $${params.length}`); continue; }
    if (f.op === 'notlike') { params.push(`%${f.value}%`); where.push(`coalesce(${e}::text, '') not ilike $${params.length}`); continue; }
    if (f.op === 'eq') { params.push(f.value); where.push(`${e} = $${params.length}`); continue; }
    if (NUMERIC.has(col.type)) {
      if (!Number.isFinite(Number(f.value))) throw new HttpError(400, `"${col.label}" needs a number`);
      params.push(Number(f.value));
    } else if (col.type === 'date') {
      if (Number.isNaN(new Date(f.value).getTime())) throw new HttpError(400, `"${col.label}" needs a date`);
      params.push(new Date(f.value));
    } else params.push(f.value);
    where.push(col.type !== 'date' && !NUMERIC.has(col.type) ? `lower(${e}::text) = lower($${params.length})` : `${e} ${f.op} $${params.length}`);
  }
  if (query.q) {
    params.push(`%${String(query.q).slice(0, 100)}%`);
    const texts = view.columns.filter((c) => c.type === 'text' || c.type === 'link').map((c) => `coalesce(${colSql(c)}::text, '')`);
    where.push(`(${texts.join(` || ' ' || `)}) ilike $${params.length}`);
  }
  return where.length ? `where ${where.join(' and ')}` : '';
}

function sortOf(view, query) {
  const col = view.columns.find((c) => c.key === query.sort);
  const d = String(query.dir || '').toLowerCase();
  if (col) return [col, d === 'desc' ? 'desc' : 'asc'];
  return [view.columns.find((c) => c.key === view.sort[0]) || null, view.sort[1]];
}

/** In-memory filter for computed views: same filter grammar. */
function matchRow(view, query, r) {
  for (const col of view.columns) {
    const f = parseFilter(col.type, query[`f.${col.key}`]);
    if (!f) continue;
    const v = r[col.key];
    const s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
    if (f.op === 'blank') { if (s !== '') return false; continue; }
    if (f.op === 'like') { if (!s.toLowerCase().includes(f.value.toLowerCase())) return false; continue; }
    if (f.op === 'notlike') { if (s.toLowerCase().includes(f.value.toLowerCase())) return false; continue; }
    if (f.op === 'eq') { if (Boolean(v) !== f.value) return false; continue; }
    const a = NUMERIC.has(col.type) ? Number(v) : col.type === 'date' ? +new Date(v) : s.toLowerCase();
    const b = NUMERIC.has(col.type) ? Number(f.value) : col.type === 'date' ? +new Date(f.value) : f.value.toLowerCase();
    const ok = { '=': a === b, '>': a > b, '<': a < b, '>=': a >= b, '<=': a <= b }[f.op];
    if (!ok) return false;
  }
  if (query.q) {
    const needle = String(query.q).toLowerCase();
    if (!view.columns.some((c) => String(r[c.key] ?? '').toLowerCase().includes(needle))) return false;
  }
  return true;
}

export async function runView(name, query = {}, { all = false } = {}) {
  const view = VIEWS[name];
  if (!view) throw new HttpError(404, `No view ${name}`);
  const pageSize = all ? 1000000 : Math.min(500, Math.max(1, Number(query.pageSize) || 100));
  const page = all ? 1 : Math.max(1, Number(query.page) || 1);
  const [sortCol, dir] = sortOf(view, query);
  const meta = { name, title: view.title, columns: view.columns.map(({ key, label, type, facet }) => ({ key, label, type, facet: Boolean(facet) })),
    sort: sortCol?.key || null, dir, page, pageSize };

  if (view.fn) {
    let list = (await view.fn(query)).filter((r) => matchRow(view, query, r));
    if (sortCol) {
      const k = sortCol.key; const m = dir === 'asc' ? 1 : -1;
      list = list.slice().sort((a, b) => {
        const x = a[k] instanceof Date ? +a[k] : a[k]; const y = b[k] instanceof Date ? +b[k] : b[k];
        if (x == null && y == null) return 0;
        if (x == null) return 1;
        if (y == null) return -1;
        return (x < y ? -1 : x > y ? 1 : 0) * m;
      });
    }
    return { ...meta, total: list.length, rows: list.slice((page - 1) * pageSize, page * pageSize) };
  }

  const params = [];
  const where = buildWhere(view, query, params);
  const select = view.columns.map((c) => (c.expr ? `${c.expr} as "${c.key}"` : `"${c.key}"`)).join(', ');
  const order = `order by ${colSql(sortCol)} ${dir} nulls last${view.sort2 ? `, ${view.sort2}` : ''}`;
  const total = (await q(`select count(*)::int as n from ${view.from} ${where}`, params)).rows[0].n;
  params.push(pageSize, (page - 1) * pageSize);
  const rows = (await q(`select ${select} from ${view.from} ${where} ${order} limit $${params.length - 1} offset $${params.length}`, params)).rows;
  return { ...meta, total, rows };
}

/** Distinct values of a facet column (for the filter drop-downs). */
export async function facetValues(name, key) {
  const view = VIEWS[name];
  const col = view?.columns.find((c) => c.key === key && c.facet);
  if (!col) throw new HttpError(404, 'No such facet');
  if (view.fn) {
    const counts = {};
    for (const r of await view.fn({})) { const v = String(r[key] ?? ''); counts[v] = (counts[v] || 0) + 1; }
    return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 200).map(([value, n]) => ({ value, n }));
  }
  return (await q(`select ${colSql(col)}::text as value, count(*)::int as n from ${view.from} group by 1 order by 2 desc limit 200`)).rows;
}

const csvCell = (v) => {
  if (v == null) return '';
  let s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;                       // no formula injection when opened in a spreadsheet
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export function toCsv(result) {
  const head = result.columns.map((c) => csvCell(c.label)).join(',');
  return [head, ...result.rows.map((r) => result.columns.map((c) => csvCell(r[c.key])).join(','))].join('\r\n');
}

export const viewTitle = (name) => VIEWS[name]?.title;
export const brandName = () => brand().name;
