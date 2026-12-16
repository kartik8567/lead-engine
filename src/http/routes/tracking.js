// Open pixel, click redirect and unsubscribe pages. Public, no session.
//   GET  /t/o/:uid.gif   1x1 GIF, records "opened"
//   GET  /t/c/:uid       verifies the HMAC of the target URL (no open redirect), records "clicked", 302
//   GET  /u/:token       confirm page (a GET never unsubscribes: mail scanners follow links)
//   POST /u/:token       unsubscribes: permanent suppression, checked at every send
import { Router } from 'express';
import { brand } from '../../config/brand.js';
import { esc } from '../../lib/text.js';
import { logger } from '../../lib/logger.js';
import { verifyClick, readUnsubToken } from '../../tracking/tokens.js';
import { recordOpen, recordClick, unsubscribe } from '../../tracking/events.js';
import { rateLimit } from '../rateLimit.js';

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function page(title, inner) {
  const b = brand();
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · ${esc(b.name)}</title>
<style>body{margin:0;font-family:Segoe UI,Helvetica,Arial,sans-serif;background:${b.colors.bg};color:${b.colors.ink}}main{max-width:460px;margin:12vh auto;background:#fff;border-radius:12px;padding:32px;box-shadow:0 2px 12px rgba(0,0,0,.06)}
h1{font-size:20px;margin:16px 0 8px}p{line-height:1.5;color:${b.colors.muted}}button{background:${b.colors.primary};color:#fff;border:0;border-radius:8px;padding:12px 18px;font-size:15px;cursor:pointer}</style></head>
<body><main><img src="${esc(b.logo)}" alt="${esc(b.name)}" height="32">${inner}</main></body></html>`;
}

export function trackingRoutes() {
  const r = Router();
  const limit = rateLimit({ windowMs: 60e3, max: 120, key: (req) => `trk:${req.ip}` });

  r.get('/t/o/:file', async (req, res) => {
    const uid = String(req.params.file).replace(/\.gif$/, '');
    res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, max-age=0', 'Content-Length': GIF.length });
    res.end(GIF);
    recordOpen(uid, { detail: String(req.get('user-agent') || '').slice(0, 120) }).catch((err) => logger.warn({ err }, 'open not recorded'));
  });

  r.get('/t/c/:uid', limit, async (req, res) => {
    const url = String(req.query.u || ''); const sig = String(req.query.s || '');
    if (!/^https?:\/\//i.test(url) || !verifyClick(req.params.uid, url, sig)) return res.status(400).type('text/plain').send('Invalid link');
    await recordClick(req.params.uid, url).catch((err) => logger.warn({ err }, 'click not recorded'));
    res.redirect(302, url);
  });

  r.get('/u/:token', limit, (req, res) => {
    const email = readUnsubToken(req.params.token);
    if (!email) return res.status(400).send(page('Invalid link', '<h1>This link is not valid</h1><p>Please use the unsubscribe link from the latest email.</p>'));
    res.send(page('Unsubscribe', `<h1>Unsubscribe ${esc(email)}?</h1><p>You will not get any more emails from ${esc(brand().name)}.</p>
      <form method="post"><button type="submit">Unsubscribe</button></form>`));
  });

  r.post('/u/:token', limit, async (req, res) => {
    const email = readUnsubToken(req.params.token);
    if (!email) return res.status(400).send(page('Invalid link', '<h1>This link is not valid</h1>'));
    await unsubscribe(email, { how: req.get('list-unsubscribe') ? 'one-click' : 'link' });
    res.send(page('Unsubscribed', `<h1>You are unsubscribed</h1><p>${esc(email)} will not get any more emails from us. If this was a mistake, reply to any of our emails.</p>`));
  });
  return r;
}
