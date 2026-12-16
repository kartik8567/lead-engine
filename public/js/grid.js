// Spreadsheet-like table bound to /api/views/:name: sticky header + filter row + row numbers, click a header to
// sort (again to flip), a filter box per column (facet columns get a drop-down of their values), full-text search,
// pages of 100, CSV export of everything that matches the current filters.
import { api, el, fmtDate, fmtPct, fmtNum, toast } from './core.js';

export class Grid {
  constructor(mount, view, { title, pageSize = 100, params = {}, short = false, filters = {} } = {}) {
    this.view = view; this.title = title; this.pageSize = pageSize; this.params = params; this.filters = { ...filters };
    this.page = 1; this.sort = null; this.dir = null; this.q = ''; this.columns = null; this.facets = {};
    this.root = el('div', { class: `grid${short ? ' short' : ''}` });
    mount.append(this.root);
    this.load();
  }

  query(extra = {}) {
    const p = new URLSearchParams({ ...this.params, page: this.page, pageSize: this.pageSize, ...extra });
    if (this.sort) { p.set('sort', this.sort); p.set('dir', this.dir); }
    if (this.q) p.set('q', this.q);
    for (const [k, v] of Object.entries(this.filters)) if (v) p.set(`f.${k}`, v);
    return p.toString();
  }

  async load() {
    this.root.classList.add('loading');
    try {
      const data = await api(`/api/views/${this.view}?${this.query()}`);
      this.data = data;
      if (!this.columns) { this.columns = data.columns; this.sort = this.sort || data.sort; this.dir = this.dir || data.dir; this.build(); }
      this.renderBody();
    } catch (err) {
      toast(err.message, true);
    } finally { this.root.classList.remove('loading'); }
  }

  build() {
    const search = el('input', { type: 'search', placeholder: 'Search all columns', value: this.q });
    let t;
    search.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { this.q = search.value.trim(); this.page = 1; this.load(); }, 300); });
    this.countEl = el('span', { class: 'count' });
    const csv = el('a', { class: 'btn', href: '#', title: 'Download every row that matches the filters' }, 'Export CSV');
    csv.addEventListener('click', (e) => { e.preventDefault(); location.href = `/api/views/${this.view}?${this.query({ format: 'csv', page: 1 })}`; });
    const clear = el('button', { title: 'Clear filters and search' }, 'Clear filters');
    clear.addEventListener('click', () => { this.filters = {}; this.q = ''; search.value = ''; this.page = 1; this.root.querySelectorAll('tr.f input, tr.f select').forEach((i) => { i.value = ''; }); this.load(); });
    const refresh = el('button', { onclick: () => this.load() }, 'Refresh');
    this.root.append(el('div', { class: 'bar' }, el('span', { class: 'title' }, this.title || this.data.title), this.countEl, el('span', { class: 'space' }), search, clear, refresh, csv));

    const head = el('tr', { class: 'h' }, el('th', { class: 'rn' }, ''));
    const filt = el('tr', { class: 'f' }, el('th', { class: 'rn' }, ''));
    for (const c of this.columns) {
      const th = el('th', { title: `${c.label} · click to sort` }, c.label, el('span', { class: 'arrow' }));
      th.addEventListener('click', () => {
        if (this.sort === c.key) this.dir = this.dir === 'asc' ? 'desc' : 'asc'; else { this.sort = c.key; this.dir = c.type === 'date' || c.type === 'int' || c.type === 'pct' ? 'desc' : 'asc'; }
        this.page = 1; this.load();
      });
      c.th = th;
      head.append(th);
      filt.append(el('th', {}, this.filterInput(c)));
    }
    this.tbody = el('tbody');
    this.root.append(el('div', { class: 'wrap' }, el('table', {}, el('thead', {}, head, filt), this.tbody)));
    this.pager = el('div', { class: 'pager' });
    this.root.append(this.pager);
  }

  filterInput(c) {
    const set = (v) => { this.filters[c.key] = v; this.page = 1; this.load(); };
    if (c.facet || c.type === 'bool') {
      const s = el('select', {}, el('option', { value: '' }, 'All'));
      if (c.type === 'bool') { s.append(el('option', { value: 'yes' }, 'yes'), el('option', { value: 'no' }, 'no')); }
      const fill = async () => {
        if (this.facets[c.key] || c.type === 'bool') return;
        this.facets[c.key] = true;
        try {
          for (const f of await api(`/api/views/${this.view}/facets/${c.key}`)) s.append(el('option', { value: f.value === '' ? '(blank)' : `=${f.value}` }, `${f.value === '' ? '(blank)' : f.value} (${f.n})`));
        } catch { /* facet list is a convenience */ }
      };
      s.addEventListener('focus', fill); s.addEventListener('mousedown', fill);
      s.addEventListener('change', () => set(s.value));
      if (this.filters[c.key]) { s.append(el('option', { value: this.filters[c.key], selected: true }, this.filters[c.key])); }
      return s;
    }
    const i = el('input', { placeholder: c.type === 'date' || c.type === 'int' || c.type === 'pct' ? '>, <, =' : 'filter', value: this.filters[c.key] || '' });
    let t;
    i.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => set(i.value.trim()), 350); });
    return i;
  }

  cell(c, v) {
    if (c.type === 'date') return el('td', {}, fmtDate(v));
    if (c.type === 'pct') return el('td', { class: 'num' }, fmtPct(v));
    if (c.type === 'int' || c.type === 'num') return el('td', { class: 'num' }, fmtNum(v));
    if (c.type === 'bool') return el('td', {}, v ? 'yes' : 'no');
    if (c.type === 'link' && v) return el('td', {}, el('a', { href: v, target: '_blank', rel: 'noopener' }, String(v).replace(/^https?:\/\//, '')));
    const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return el('td', { title: s.length > 40 ? s : null }, s);
  }

  renderBody() {
    const d = this.data;
    for (const c of this.columns) c.th.querySelector('.arrow').textContent = this.sort === c.key ? (this.dir === 'asc' ? '▲' : '▼') : '';
    this.countEl.textContent = `${fmtNum(d.total)} row${d.total === 1 ? '' : 's'}`;
    this.tbody.replaceChildren();
    if (!d.rows.length) this.tbody.append(el('tr', {}, el('td', { class: 'empty', colspan: this.columns.length + 1 }, 'No rows match.')));
    const start = (d.page - 1) * d.pageSize;
    d.rows.forEach((r, i) => this.tbody.append(el('tr', {}, el('td', { class: 'rn' }, start + i + 1), this.columns.map((c) => this.cell(c, r[c.key])))));
    const pages = Math.max(1, Math.ceil(d.total / d.pageSize));
    const prev = el('button', { disabled: d.page <= 1, onclick: () => { this.page--; this.load(); } }, '‹ Prev');
    const next = el('button', { disabled: d.page >= pages, onclick: () => { this.page++; this.load(); } }, 'Next ›');
    this.pager.replaceChildren(prev, `Page ${d.page} of ${pages}`, next, el('span', { class: 'muted' }, ` · rows ${d.total ? start + 1 : 0}–${start + d.rows.length}`));
  }

  setParams(p) { this.params = { ...this.params, ...p }; this.page = 1; this.load(); }
}
