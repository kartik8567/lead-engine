// Screenshots of the running app for the README, using the locally installed Microsoft Edge (no browser download).
//   docker compose up --build    (wait for the seed)   then:   npm run screenshots
// Env: BASE_URL (default http://localhost:8205), EDGE_PATH, SHOT_EMAIL, SHOT_PASSWORD.
import puppeteer from 'puppeteer-core';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const BASE_URL = process.env.BASE_URL || 'http://127.0.0.1:8205';
const EDGE = process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const OUT = fileURLToPath(new URL('../docs/screenshots/', import.meta.url));
const EMAIL = process.env.SHOT_EMAIL || 'admin@brightpath.example';
const PASSWORD = process.env.SHOT_PASSWORD || 'demo-admin-pass';

// [file, path, optional action after load]
const SHOTS = [
  ['01-lead-dashboard', '/'],
  ['02-leads-clean', '/sheet?view=leads_clean'],
  ['03-people', '/sheet?view=people'],
  ['04-call-queue', '/sheet?view=call_queue'],
  ['05-raw-log', '/sheet?view=lead_events'],
  ['05b-follow-ups', '/sheet?view=followups'],
  ['06-email-tracker-campaigns', '/email'],
  ['07-email-tracker-per-day', '/email#days'],
  ['08-nurture-dashboard', '/nurture'],
  ['09-whatsapp', '/whatsapp'],
  ['10-suppression', '/suppression'],
  ['10b-email-recipients', '/email#recipients'],
  ['10c-email-plan', '/email#plan'],
  ['11-sync-and-jobs', '/ops'],
  ['12-settings', '/settings'],
];


await mkdir(OUT, { recursive: true });
const browser = await puppeteer.launch({ executablePath: EDGE, headless: true, args: ['--no-first-run', '--disable-extensions'] });
try {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('PAGE ERROR', page.url(), e.message));
  page.on('response', (r) => { if (r.status() >= 400 && !r.url().endsWith('/api/meta')) console.error('HTTP', r.status(), r.url()); });
  page.setDefaultNavigationTimeout(120000); page.setDefaultTimeout(120000);
  await page.setViewport({ width: 1600, height: 900, deviceScaleFactor: 1 });

  await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle2' });
  await page.screenshot({ path: `${OUT}00-login.png` });
  // sign in through the same API the form uses (the cookie lands in the browser), then check it worked
  const ok = await page.evaluate(async (email, password) => (await fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })).ok, EMAIL, PASSWORD);
  if (!ok) throw new Error('login failed');

  for (const [file, path, action] of SHOTS) {
    await page.goto('about:blank');   // a hash-only change would not reload the page
    await page.goto(`${BASE_URL}${path}`, { waitUntil: 'networkidle2' });
    await page.waitForSelector('header.top', { timeout: 120000 }).catch(() => {});
    await page.waitForNetworkIdle({ idleTime: 1500, timeout: 120000 }).catch(() => {});
    if (action) await action(page);
    await page.screenshot({ path: `${OUT}${file}.png` });
    console.log('saved', file);
  }

  await page.goto(`${BASE_URL}/demo`, { waitUntil: 'networkidle2' });
  await page.screenshot({ path: `${OUT}13-demo-signup-form.png` });
} finally {
  await browser.close();
}
