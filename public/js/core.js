// Shared UI helpers: API calls (session cookie + CSRF header), the top navigation, formatting, toasts.
export const state = { meta: null, csrf: '' };

export async function api(path, { method = 'GET', body, raw = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['X-CSRF-Token'] = state.csrf;
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
  if (res.status === 401 && !path.startsWith('/api/auth/')) { location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`; throw new Error('Sign in required'); }
  if (raw) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ? `${data.error}${data.details ? `: ${JSON.stringify(data.details)}` : ''}` : `HTTP ${res.status}`);
  return data;
}

export const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else if (k === 'html') e.innerHTML = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
};

export function toast(msg, bad = false) {
  const t = el('div', { class: `toast${bad ? ' bad' : ''}` }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), bad ? 7000 : 3500);
}

let tz = 'UTC';
const pad = (n) => String(n).padStart(2, '0');
export function fmtDate(v) {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${pad(p.hour)}:${p.minute}`;
}
export const fmtPct = (v) => (v == null || v === '' ? '' : `${(Number(v) * 100).toFixed(1)}%`);
export const fmtNum = (v) => (v == null || v === '' ? '' : Number(v).toLocaleString('en-IN'));

const NAV = [
  ['/', 'Lead dashboard'], ['/sheet?view=lead_events', 'Raw log'], ['/sheet?view=leads_clean', 'leads_clean'], ['/sheet?view=people', 'people'],
  ['/sheet?view=call_queue', 'Call queue'], ['/sheet?view=followups', 'Follow-ups'], ['/email', 'Email tracker'], ['/nurture', 'Nurture'],
  ['/whatsapp', 'WhatsApp'], ['/suppression', 'Suppression'], ['/ops', 'Sync & jobs'], ['/settings', 'Settings'],
];

/** Loads the session; renders the top bar. Returns the meta object. */
export async function shell() {
  const meta = await api('/api/meta');
  state.meta = meta; state.csrf = meta.csrf; tz = meta.brand.timezone;
  document.title = `${document.title} · ${meta.brand.name}`;
  const here = location.pathname + location.search;
  const isOn = (href) => (href === '/' ? location.pathname === '/' || location.pathname === '/index.html' : here.startsWith(href) && (href.includes('?') || !location.search || !location.pathname.startsWith('/sheet')));
  const top = el('header', { class: 'top' },
    el('img', { class: 'logo', src: meta.brand.logo, alt: meta.brand.name }),
    el('nav', {}, NAV.map(([href, label]) => el('a', { href, class: isOn(href) ? 'on' : '' }, label))),
    el('span', { class: 'who' }, `${meta.user.name} · ${meta.user.role}`),
    el('button', { onclick: async () => { await api('/api/auth/logout', { method: 'POST' }); location.href = '/login'; } }, 'Sign out'));
  document.body.prepend(top);
  return meta;
}

export const can = (role) => ({ viewer: 1, manager: 2, admin: 3 }[state.meta?.user.role] >= { viewer: 1, manager: 2, admin: 3 }[role]);

/** Button that runs a background job and reports back when the worker finished it. */
export function jobButton(kind, label, { role = 'manager', after } = {}) {
  const b = el('button', { disabled: !can(role), title: can(role) ? '' : `Needs the ${role} role` }, label);
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const r = await api('/api/jobs/run', { method: 'POST', body: { kind } });
      if (!r.job) { toast(r.note || 'Already queued'); return; }
      toast(`${label}: queued`);
      for (let i = 0; i < 120; i++) {
        await new Promise((res) => setTimeout(res, 1000));
        const j = await api(`/api/jobs/${r.job}`);
        if (j.status === 'done') { toast(`${label}: done ${j.result ? JSON.stringify(j.result).slice(0, 160) : ''}`); after?.(); return; }
        if (j.status === 'dead' || (j.status === 'queued' && j.last_error)) { toast(`${label}: failed ${j.last_error?.slice(0, 160) || ''}`, true); return; }
      }
    } catch (err) { toast(err.message, true); } finally { b.disabled = !can(role); }
  });
  return b;
}
