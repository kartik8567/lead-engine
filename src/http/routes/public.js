// Endpoints the public website calls from the browser: email OTP send / verify, "webinar sign-up started", and
// the lead popup. CORS limited to CORS_ORIGINS, rate limited per IP, every field validated and capped.
import { Router } from 'express';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { brand } from '../../config/brand.js';
import { sendOtp, verifyOtp, webinarStart } from '../../ingest/website.js';
import { stageSubmission } from '../../ingest/sync.js';
import { rateLimit } from '../rateLimit.js';
import { parse } from '../errors.js';

const str = (n = 100) => z.string().trim().max(n).optional().default('');
const attribution = {
  name: str(), phone: str(30), countryCode: str(6), ip: str(60), city: str(), region: str(), country: str(), course: str(), courseCode: str(20),
  utmSource: str(), utmMedium: str(), utmCampaign: str(), utmContent: str(), utmTerm: str(), landingPage: str(300), referrer: str(300), page: str(300),
  placement: str(200), firstSource: str(), firstMedium: str(), firstCampaign: str(), firstLanding: str(300), firstSeen: str(40),
  pagesViewed: z.union([z.string(), z.number()]).optional(), visits: z.union([z.string(), z.number()]).optional(), device: str(40), quiz: str(500),
};
const sendSchema = z.object({ email: z.string().trim().max(200), tag: z.string().trim().max(60) });
const verifySchema = z.object({ email: z.string().trim().max(200), tag: z.string().trim().max(60), code: z.string().trim().max(10), ...attribution });
const startSchema = z.object({ email: str(200), tag: z.string().trim().max(60), firstName: str(), lastName: str(), ...attribution });
const popupSchema = z.object({
  id: str(80), name: str(), email: str(200), phone: str(30), page_type: str(40), page_url: str(300), course: str(), hook: str(120),
  utm_source: str(), utm_medium: str(), utm_campaign: str(), utm_content: str(), utm_term: str(), landing_page: str(300), referrer: str(300),
  first_source: str(), first_medium: str(), first_campaign: str(), first_landing: str(300), first_seen: str(40),
  pages_viewed: z.union([z.string(), z.number()]).optional(), visits: z.union([z.string(), z.number()]).optional(), device: str(40), city: str(), region: str(), country: str(),
});

function cors(req, res, next) {
  const allowed = env().CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
  const origin = req.get('origin');
  if (origin && (allowed.includes(origin) || allowed.includes('*'))) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

export function publicRoutes() {
  const r = Router();
  r.use('/api/public', cors);
  const perIp = rateLimit({ windowMs: 60e3, max: 30, key: (req) => `pub:${req.ip}` });

  r.get('/api/public/brand', (_req, res) => {
    const b = brand();
    res.json({ name: b.name, shortName: b.shortName, tagline: b.tagline, logo: b.logo, colors: b.colors, allowedFormTags: b.allowedFormTags,
      courses: b.courses.map(({ code, name, short }) => ({ code, name, short })) });
  });
  r.post('/api/public/otp/send', perIp, async (req, res) => {
    res.json(await sendOtp(parse(sendSchema, req.body)));
  });
  r.post('/api/public/otp/verify', perIp, async (req, res) => {
    const p = parse(verifySchema, req.body);
    res.json(await verifyOtp({ ...p, ip: p.ip || req.ip }));
  });
  r.post('/api/public/webinar-start', perIp, async (req, res) => {
    const p = parse(startSchema, req.body);
    res.json(await webinarStart({ ...p, ip: p.ip || req.ip }));
  });
  // The site's lead popup (the "Popup Leads" sheet of the original): staged, then the sync job applies the rules.
  r.post('/api/public/popup', perIp, async (req, res) => {
    const p = parse(popupSchema, req.body);
    if (!p.email && !p.phone) return res.status(400).json({ status: 'error', message: 'Add an email address or a mobile number.' });
    const now = new Date();
    const id = p.id || createHash('sha256').update(`${p.email}|${p.phone}|${p.page_url}|${Math.floor(+now / 60e3)}`).digest('hex').slice(0, 32);
    const tsIst = new Intl.DateTimeFormat('en-US', { timeZone: brand().timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(now).replace(',', '');
    const out = await stageSubmission('popup', id, { ...p, ip: req.ip, timestamp: tsIst });
    res.status(out.duplicate ? 200 : 202).json({ status: 'saved', duplicate: out.duplicate });
  });
  return r;
}
