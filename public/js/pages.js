// One module per screen, picked by <body data-page>. Every table is a Grid over a server view (the old sheet tabs).
import { api, el, shell, toast, fmtNum, fmtPct, fmtDate, can, jobButton, state } from './core.js';
import { Grid } from './grid.js';

const main = () => document.getElementById('main');
const tabs = (mount, list, onPick) => {
  const bar = el('div', { class: 'tabs' });
  const body = el('div');
  mount.append(bar, body);
  const pick = (i) => { [...bar.children].forEach((b, j) => b.classList.toggle('on', i === j)); body.replaceChildren(); onPick(list[i][0], body); history.replaceState(null, '', `#${list[i][0]}`); };
  list.forEach(([, label], i) => bar.append(el('button', { onclick: () => pick(i) }, label)));
  const start = Math.max(0, list.findIndex(([k]) => `#${k}` === location.hash));
  pick(start);
};
const card = (n, l, cls = '') => el('div', { class: `card ${cls}` }, el('div', { class: 'n' }, n), el('div', { class: 'l' }, l));
const simpleTable = (cols, rows) => el('div', { class: 'grid short' }, el('div', { class: 'wrap' }, el('table', {},
  el('thead', {}, el('tr', { class: 'h' }, cols.map(([, label]) => el('th', {}, label)))),
  el('tbody', {}, rows.length ? rows.map((r) => el('tr', {}, cols.map(([k, , fmt]) => el('td', { class: fmt ? 'num' : '' }, fmt ? fmt(r[k]) : (r[k] ?? '')))))
    : el('tr', {}, el('td', { class: 'empty', colspan: cols.length }, 'Nothing yet.'))))));

const PAGES = {
  // ------------------------------------------------------------ lead_dashboard tab
  async dashboard(m) {
    m.append(el('h1', {}, 'Lead dashboard'));
    const d = await api('/api/dashboard/leads');
    const run = d.run;
    m.append(el('p', { class: 'sub' }, run ? `Rebuilt ${fmtDate(run.ran_at)} in ${run.took_ms} ms (every 15 minutes) · one person = same email or same last-10 phone digits` : 'Not built yet: the worker builds it every 15 minutes.'),
      el('div', { class: 'row' }, jobButton('leads-clean', 'Rebuild now', { after: () => location.reload() }), el('a', { class: 'btn', href: '/sheet?view=people' }, 'Open people'), el('a', { class: 'btn', href: '/sheet?view=call_queue' }, 'Open call queue')));
    const c = d.counts;
    m.append(el('div', { class: 'cards' }, card(fmtNum(run?.dashboard.total.people ?? 0), 'People'), card(fmtNum(c.raw), 'Raw log rows'), card(fmtNum(run?.dashboard.total.new7 ?? 0), 'New people, 7 days'),
      card(fmtNum(run?.dashboard.total.new30 ?? 0), 'New people, 30 days'), card(fmtNum(c.call_queue), 'In call queue'), card(fmtNum(c.active), 'Active follow-ups'),
      card(fmtNum(c.suppressed), 'Never-email list'), card(fmtNum(c.stopped), 'Said STOP'), card(fmtNum(c.held), 'Held (unverified)'), card(fmtNum(c.parked), 'Parked, not yet rescued')));
    if (!run) return;
    const two = el('div', { class: 'two' });
    m.append(two);
    const left = el('div'); const right = el('div');
    two.append(left, right);
    left.append(el('h2', {}, 'People by stage (highest stage wins)'), simpleTable([['stage', 'Stage'], ['people', 'People', fmtNum], ['new7', 'New 7 d', fmtNum], ['new30', 'New 30 d', fmtNum], ['dnc', 'Do not contact', fmtNum]],
      [...run.dashboard.byStage, { stage: 'Total', ...run.dashboard.total }]));
    left.append(el('h2', {}, 'Leads by source (raw log)'), simpleTable([['source', 'Source'], ['n', 'Rows', fmtNum], ['d7', 'Last 7 days', fmtNum]], d.sources));
    right.append(el('h2', {}, 'People by action'), simpleTable([['action', 'Action'], ['verified', 'Verified', fmtNum], ['unverifiedOnly', 'Code not entered', fmtNum], ['active7', 'Active 7 d', fmtNum]], run.dashboard.byAction));
    right.append(el('h2', {}, 'Data quality'), simpleTable([[0, 'Check'], [1, 'Count', fmtNum], [2, 'What it means']], run.quality));
  },

  // ------------------------------------------------------------ any sheet tab
  async sheet(m) {
    const view = new URLSearchParams(location.search).get('view') || 'lead_events';
    const NOTES = {
      lead_events: 'Every submission from every source, append-only (the database refuses UPDATE and DELETE on this table).',
      leads_clean: 'One row per person per action; unverified rows hidden once the person verified; repeats within 14 days merged ("times").',
      people: 'Same email OR same last-10 phone digits = one person. Highest stage wins.',
      call_queue: 'People the team should call, by priority. Every row is pushed to the CRM webhook once per reason.',
      followups: 'The follow-up engine: one row per lead with its sequence, next step and status.',
      messages: 'Every email and WhatsApp message the engine and campaigns sent, skipped or deferred, with the reason.',
    };
    m.append(el('h1', {}, view), el('p', { class: 'sub' }, NOTES[view] || ''));
    document.title = `${view} · ${state.meta.brand.name}`;
    new Grid(m, view);
  },

  // ------------------------------------------------------------ email tracker
  async email(m) {
    m.append(el('h1', {}, 'Email tracker'), el('p', { class: 'sub' }, 'Sent, delivered, opened, clicked, bounced, unsubscribed and replies per campaign and per day. Team and test addresses are left out. Live: no refresh job needed.'));
    tabs(m, [['campaigns', 'By campaign'], ['days', 'By day'], ['plan', 'Plan'], ['recipients', 'Recipients']], async (key, body) => {
      if (key === 'campaigns') new Grid(body, 'email_campaigns', { title: 'Per campaign' });
      if (key === 'plan') new Grid(body, 'email_plan', { title: 'email_plan: every journey email in order' });
      if (key === 'recipients') new Grid(body, 'email_tracking', { title: 'email_tracking: one row per email sent' });
      if (key === 'days') {
        const sel = el('select', {}, el('option', { value: '' }, 'All campaigns'));
        for (const c of await api('/api/email/campaigns')) sel.append(el('option', { value: c }, c));
        body.append(el('div', { class: 'row' }, 'Campaign', sel));
        const g = new Grid(body, 'email_days', { title: 'Per day' });
        sel.addEventListener('change', () => g.setParams({ campaign: sel.value }));
      }
    });
  },

  // ------------------------------------------------------------ nurture (scheduled campaign emails per region)
  async nurture(m) {
    m.append(el('h1', {}, 'Nurture campaign'), el('p', { class: 'sub' }, 'Each email goes at its regional send time; up to 24 h late after an outage; never twice to the same address; bounced/unsubscribed skipped at send time.'));
    const regions = state.meta.brand.regions;
    const actions = el('div', { class: 'row' }, jobButton('nurture-audience', 'Rebuild audience'), jobButton('nurture-tick', 'Run a tick now'),
      el('button', { disabled: !can('manager'), onclick: async () => { try { const r = await api('/api/nurture/test', { method: 'POST' }); toast(`Sent ${r.sent} test emails to ${r.to.join(', ')}`); } catch (e) { toast(e.message, true); } } }, 'Send [TEST] copies'));
    m.append(actions);
    tabs(m, [...regions.map((r) => [r.code, r.label]), ['audience', 'Audience'], ['sends', 'Send log']], async (key, body) => {
      if (key === 'audience') return new Grid(body, 'nurture_audience');
      if (key === 'sends') return new Grid(body, 'nurture_sends');
      const d = await api(`/api/nurture/dashboard?region=${key}`);
      body.append(el('p', { class: 'muted' }, `${d.label} · times in ${d.timezone} · GO = ${d.go} · paused = ${d.paused}`),
        el('div', { class: 'cards' }, card(fmtNum(d.audience), 'Will receive'), card(fmtNum(d.blocked), 'Blocked (bounced / unsubscribed)'), card(fmtNum(d.skipped), 'Skipped (with reason)'),
          card(`${d.total.sent_count} / ${d.rows.length}`, 'Emails sent'), card(fmtNum(d.total.sent), 'Messages sent'), card(fmtPct(d.total.open_pct), 'Open rate'), card(fmtPct(d.total.click_pct), 'Click rate')));
      const domain = el('div');
      const t = simpleTable([['n', '#'], ['id', 'id'], ['set', 'Set'], ['send_time', 'Send time'], ['subject', 'Subject'], ['status', 'Status'], ['target', 'Target', fmtNum], ['sent', 'Sent', fmtNum],
        ['delivered', 'Delivered', fmtNum], ['opened', 'Opened', fmtNum], ['open_pct', 'Open %', fmtPct], ['clicked', 'Clicked', fmtNum], ['click_pct', 'Click %', fmtPct], ['unsub', 'Unsub', fmtNum],
        ['bounced_failed', 'Bounced/failed', fmtNum], ['spam', 'Spam', fmtNum]], d.rows);
      t.querySelectorAll('tbody tr').forEach((tr, i) => {
        const row = d.rows[i]; if (!row) return;
        tr.style.cursor = 'pointer'; tr.title = 'Click: opens and clicks per mailbox provider';
        tr.addEventListener('click', async () => {
          const rep = await api(`/api/nurture/domains/${encodeURIComponent(row.id)}`);
          domain.replaceChildren(el('h2', {}, `${row.id}: by mailbox provider`), simpleTable([['provider', 'Provider'], ['sent', 'Sent', fmtNum], ['opened', 'Opened', fmtNum], ['open_pct', 'Open %', fmtPct], ['clicked', 'Clicked', fmtNum]], rep));
        });
      });
      body.append(t, domain);
    });
  },

  // ------------------------------------------------------------ WhatsApp
  async whatsapp(m) {
    m.append(el('h1', {}, 'WhatsApp'), el('p', { class: 'sub' }, 'Caps on every send: 1 marketing message per person per 20 h, 09:30–21:00 only, marketing never to +1 numbers or customers, never after STOP. Template sends are a dry run until wa_go = yes.'));
    m.append(el('div', { class: 'row' }, jobButton('wa-audience', 'Rebuild WhatsApp list'), jobButton('stop-requests', 'Process STOP replies now')));
    tabs(m, [['templates', 'Templates'], ['list', 'WhatsApp list'], ['inbox', 'Inbox'], ['stop', 'STOP requests'], ['log', 'Message log']], async (key, body) => {
      if (key === 'list') return new Grid(body, 'wa_audience');
      if (key === 'inbox') return new Grid(body, 'inbox', { filters: { channel: '=whatsapp' } });
      if (key === 'stop') return new Grid(body, 'stop_requests');
      if (key === 'log') return new Grid(body, 'messages', { filters: { channel: '=whatsapp' } });
      const list = await api('/api/whatsapp/templates');
      const tbl = simpleTable([['template', 'Template'], ['segment', 'Segment'], ['category', 'Category'], ['pending', 'Not sent yet', fmtNum], ['sent', 'Sent', fmtNum], ['not_sent', 'Skipped / failed', fmtNum], ['text', 'Text']], list);
      body.append(tbl);
      const sel = el('select', {}, list.map((t) => el('option', { value: t.template }, t.template)));
      const at = el('input', { type: 'datetime-local' });
      body.append(el('div', { class: 'panel' }, el('b', {}, 'Send a template'), el('div', { class: 'row' }, sel,
        el('button', { disabled: !can('manager'), onclick: async () => { try { const r = await api('/api/whatsapp/test', { method: 'POST', body: { template: sel.value } }); toast(`Test to the test number: ${r.status} ${r.detail || ''}`); } catch (e) { toast(e.message, true); } } }, 'Test to the test number'),
        'at', at,
        el('button', { class: 'primary', disabled: !can('admin'), onclick: async () => { try { const r = await api('/api/whatsapp/send', { method: 'POST', body: { template: sel.value, at: at.value ? new Date(at.value).toISOString() : undefined } }); toast(r.queued ? `Queued for ${fmtDate(r.runAt)} (dry run unless wa_go = yes)` : 'Already queued'); } catch (e) { toast(e.message, true); } } }, 'Send to its segment')),
        el('p', { class: 'muted' }, 'Leave the time empty to send now. Webinar templates skip people who already attended a webinar.')));
    });
  },

  // ------------------------------------------------------------ suppression
  async suppression(m) {
    m.append(el('h1', {}, 'Suppression'), el('p', { class: 'sub' }, 'Bounced once = never emailed again (checked at the moment of sending, not only when lists are built). STOP on WhatsApp stops every follow-up.'));
    m.append(el('div', { class: 'row' }, jobButton('bounce-sweep', 'Run the bounce sweep now'), jobButton('stop-requests', 'Process STOP replies now')));
    tabs(m, [['bounced', 'email_bounced'], ['stop', 'stop_requests'], ['exclude', 'Exclude from CRM'], ['customers', 'Customers']], async (key, body) => {
      if (key === 'bounced') {
        const inp = el('input', { placeholder: 'email to let back in', style: 'width:260px' });
        body.append(el('div', { class: 'row' }, inp, el('button', { class: 'danger', disabled: !can('admin'), onclick: async () => {
          if (!confirm(`Remove ${inp.value} from the never-email list? This is logged.`)) return;
          try { await api(`/api/suppressions/${encodeURIComponent(inp.value.trim())}`, { method: 'DELETE' }); toast('Removed'); } catch (e) { toast(e.message, true); }
        } }, 'Remove (admin, audited)')));
        return new Grid(body, 'email_suppressions');
      }
      if (key === 'stop') return new Grid(body, 'stop_requests');
      if (key === 'exclude') {
        const v = el('input', { placeholder: 'email or phone' }); const n = el('input', { placeholder: 'note' });
        body.append(el('div', { class: 'row' }, v, n, el('button', { disabled: !can('manager'), onclick: async () => { try { await api('/api/exclusions', { method: 'POST', body: { value: v.value, note: n.value } }); toast('Added'); g.load(); } catch (e) { toast(e.message, true); } } }, 'Add')));
        const g = new Grid(body, 'exclusions');
        return g;
      }
      const e = el('input', { placeholder: 'customer email' }); const nm = el('input', { placeholder: 'name' });
      body.append(el('div', { class: 'row' }, e, nm, el('button', { disabled: !can('manager'), onclick: async () => { try { await api('/api/customers', { method: 'POST', body: { email: e.value, name: nm.value } }); toast('Marked as customer: follow-ups stopped'); g2.load(); } catch (err) { toast(err.message, true); } } }, 'Mark as customer')));
      const g2 = new Grid(body, 'customers');
      return g2;
    });
  },

  // ------------------------------------------------------------ sync, LeadGuard, conversions, CRM, jobs
  async ops(m) {
    m.append(el('h1', {}, 'Sync & jobs'));
    tabs(m, [['sync', 'Sync log'], ['guard', 'LeadGuard'], ['capi', 'Conversions API'], ['crm', 'CRM push'], ['jobs', 'Jobs'], ['schedules', 'Schedules']], async (key, body) => {
      if (key === 'sync') {
        body.append(el('p', { class: 'muted' }, 'Every inbound submission (chatbot, popup, ad lead forms, CSV, pushes, WhatsApp) with what happened to it and why: added, skipped, held or re-added.'),
          el('div', { class: 'row' }, jobButton('sync-sources', 'Sync now'), jobButton('engine-ingest', 'Run the engine now')));
        return new Grid(body, 'inbound_submissions');
      }
      if (key === 'guard') {
        body.append(el('div', { class: 'row' }, jobButton('lead-guard', 'Rescue + watch now'), jobButton('backup', 'Back up now (2–4 AM only)')));
        new Grid(body, 'lead_rescue', { short: true });
        return new Grid(body, 'guard_log', { short: true });
      }
      if (key === 'capi') {
        const p = await api('/api/capi/preview');
        body.append(el('div', { class: 'cards' }, card(fmtNum(p.toSend), 'Due to send'), card(p.sending, 'Sending (capi_go)'), card(p.client, 'Client'), card(`${p.window.since.slice(0, 10)} → ${p.window.until.slice(0, 10)}`, 'Campaign window')),
          el('div', { class: 'two' }, simpleTable([['k', 'Country · tag'], ['n', 'Events', fmtNum]], Object.entries(p.byCountryTag).map(([k, n]) => ({ k, n }))),
            simpleTable([['k', 'Skipped because'], ['n', 'Rows', fmtNum]], Object.entries(p.skipped).map(([k, n]) => ({ k, n })))),
          el('div', { class: 'row' }, jobButton('capi', 'Run now (obeys capi_go)', { role: 'admin' })));
        return new Grid(body, 'capi_sends');
      }
      if (key === 'crm') { body.append(el('div', { class: 'row' }, jobButton('crm-push', 'Push now'))); return new Grid(body, 'crm_pushes'); }
      if (key === 'jobs') return new Grid(body, 'jobs');
      return new Grid(body, 'schedules');
    });
  },

  // ------------------------------------------------------------ settings
  async settings(m) {
    m.append(el('h1', {}, 'Settings'));
    tabs(m, [['flags', 'Switches'], ['import', 'Import CSV'], ['webinars', 'Webinars'], ['users', 'Users'], ['audit', 'Audit log']], async (key, body) => {
      if (key === 'flags') {
        const s = await api('/api/settings');
        const val = Object.fromEntries(s.settings.map((x) => [x.key, x]));
        const HELP = { engine_paused: 'Pause the follow-up engine (pauseAll / resumeAll)', nurture_go: 'Nurture campaign may send', nurture_paused: 'Pause the nurture campaign',
          wa_go: 'WhatsApp template sends for real (otherwise dry run)', capi_go: 'Send conversions to the ads platform' };
        for (const k of s.flags) {
          const cur = val[k]?.value || 'no';
          body.append(el('div', { class: 'panel row' }, el('b', { style: 'min-width:150px' }, k), el('span', { class: `pill ${cur === 'yes' ? 'ok' : ''}` }, cur), el('span', { class: 'muted', style: 'flex:1' }, HELP[k] || ''),
            val[k] ? el('span', { class: 'muted' }, `${val[k].updated_by || ''} ${fmtDate(val[k].updated_at)}`) : '',
            el('button', { disabled: !can('admin'), onclick: async () => { try { await api(`/api/settings/${k}`, { method: 'PUT', body: { value: cur === 'yes' ? 'no' : 'yes' } }); location.reload(); } catch (e) { toast(e.message, true); } } }, cur === 'yes' ? 'Turn off' : 'Turn on')));
        }
        body.append(el('h2', {}, 'Providers'), simpleTable([['k', 'Integration'], ['v', 'Using']], Object.entries(state.meta.providers).map(([k, v]) => ({ k, v }))));
        return;
      }
      if (key === 'import') {
        const f = el('input', { type: 'file', accept: '.csv,text/csv' });
        const out = el('div', { class: 'muted' });
        body.append(el('div', { class: 'panel' }, el('p', {}, 'Columns: name, email, phone (or phone_country_code + phone), tag, country, city, course, utm_source … Each row goes through the same rules as every other source (test/team skip, exclude list, unverified hold, dedupe). Importing the same file twice stores each row once.'),
          el('div', { class: 'row' }, f, el('button', { class: 'primary', disabled: !can('manager'), onclick: async () => {
            if (!f.files[0]) return toast('Choose a file', true);
            try { const r = await api('/api/import/csv', { method: 'POST', body: { csv: await f.files[0].text(), fileName: f.files[0].name } }); out.textContent = `${r.rows} rows: ${r.staged} staged, ${r.duplicate} already imported. The sync job adds them within a minute (see Sync log).`; } catch (e) { toast(e.message, true); }
          } }, 'Import')), out));
        return new Grid(body, 'inbound_submissions', { filters: { source: '=csv' }, short: true });
      }
      if (key === 'webinars') {
        const ws = await api('/api/webinars');
        const sel = el('select', {}, ws.map((w) => el('option', { value: w.id }, `${w.name} · ${fmtDate(w.starts_at)} · ${w.attendees} attendees`)));
        const f = el('input', { type: 'file', accept: '.csv' });
        body.append(simpleTable([['id', 'id'], ['name', 'Webinar'], ['tag_match', 'Tags'], ['starts_at', 'Starts', fmtDate], ['attendees', 'Attendees', fmtNum]], ws),
          el('div', { class: 'panel' }, el('b', {}, 'Upload an attendee list (CSV with email and/or name)'), el('div', { class: 'row' }, sel, f, el('button', { disabled: !can('manager'), onclick: async () => {
            if (!f.files[0]) return toast('Choose a file', true);
            try { const r = await api(`/api/webinars/${sel.value}/attendees`, { method: 'POST', body: { csv: await f.files[0].text() } }); toast(`${r.added} attendees added`); } catch (e) { toast(e.message, true); }
          } }, 'Upload'))));
        return;
      }
      if (key === 'users') {
        if (!can('admin')) return body.append(el('p', { class: 'muted' }, 'Admins only.'));
        const us = await api('/api/users');
        body.append(simpleTable([['email', 'Email'], ['name', 'Name'], ['role', 'Role'], ['disabled', 'Disabled', (v) => (v ? 'yes' : 'no')], ['last_login_at', 'Last login', fmtDate]], us));
        const e = el('input', { placeholder: 'email' }); const n = el('input', { placeholder: 'name' }); const p = el('input', { placeholder: 'password (10+ chars)', type: 'password' });
        const r = el('select', {}, ['viewer', 'manager', 'admin'].map((x) => el('option', { value: x }, x)));
        body.append(el('div', { class: 'panel row' }, e, n, r, p, el('button', { class: 'primary', onclick: async () => { try { await api('/api/users', { method: 'POST', body: { email: e.value, name: n.value, role: r.value, password: p.value } }); location.reload(); } catch (err) { toast(err.message, true); } } }, 'Add / update user')));
        return;
      }
      if (!can('admin')) return body.append(el('p', { class: 'muted' }, 'Admins only.'));
      return new Grid(body, 'audit_log');
    });
  },
};

(async () => {
  const page = document.body.dataset.page;
  try {
    await shell();
    await PAGES[page](main());
  } catch (err) {
    if (!/Sign in/.test(err.message)) toast(err.message, true);
  }
})();
