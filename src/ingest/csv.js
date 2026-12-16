// CSV import: every row is staged as a 'csv' submission and then goes through exactly the same rules as every other
// source (test/team skip, exclusions, unverified hold, raw-log append, engine). The external id is a hash of the
// row, so importing the same file twice stores each row once.
import { createHash } from 'node:crypto';
import { tx } from '../db/pool.js';
import { stageSubmission } from './sync.js';

export const CSV_MAX_ROWS = 20000;

/** RFC 4180 parser (quoted fields, doubled quotes, CRLF / LF, BOM). Returns an array of string arrays. */
export function parseCsv(text) {
  const s = String(text ?? '').replace(/^\uFEFF/, '');
  const rows = []; let row = []; let field = ''; let inQ = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"') { if (s[i + 1] === '"') { field += '"'; i++; } else inQ = false; } else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((v) => v !== '')) rows.push(row);
  return rows;
}

/** Imports a CSV whose first row is the header. Needs at least an email or a phone column. */
export async function importCsv(text, { actor = 'import', fileName = '' } = {}) {
  const rows = parseCsv(text);
  if (rows.length < 2) return { error: 'The file has no data rows.' };
  const head = rows[0].map((h) => h.trim());
  const keys = head.map((h) => h.toLowerCase().replace(/\s+/g, '_'));
  if (!keys.some((k) => ['email', 'phone', 'mobile', 'whatsapp'].includes(k))) return { error: 'Add an "email" or "phone" column.' };
  if (rows.length - 1 > CSV_MAX_ROWS) return { error: `At most ${CSV_MAX_ROWS} rows per file.` };
  let staged = 0; let duplicate = 0;
  await tx(async (c) => {
    for (const r of rows.slice(1)) {
      const obj = {};
      head.forEach((h, i) => { if (h) obj[h] = String(r[i] ?? '').trim().slice(0, 500); });
      const id = createHash('sha256').update(JSON.stringify(head.map((h, i) => [h.toLowerCase(), String(r[i] ?? '').trim().toLowerCase()]))).digest('hex').slice(0, 32);
      const res = await stageSubmission('csv', id, { ...obj, _file: fileName.slice(0, 100), _by: actor }, c);
      if (res.duplicate) duplicate++; else staged++;
    }
    await c.query(`insert into audit_log (actor, action, detail) values ($1, 'csv-import', $2)`, [actor, { fileName, rows: rows.length - 1, staged, duplicate }]);
  });
  return { rows: rows.length - 1, staged, duplicate };
}
