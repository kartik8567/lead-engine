// Webhook signatures. Meta (lead ads + WhatsApp): X-Hub-Signature-256 = sha256=HMAC(app secret, raw body).
// Our own sources (chatbot, other tools, email events): X-Signature = sha256=HMAC(WEBHOOK_SECRET, raw body),
// plus X-Timestamp within 5 minutes when given (replay protection).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { HttpError } from './errors.js';

const eq = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const hmacHex = (secret, body) => createHmac('sha256', secret).update(body).digest('hex');

export function verifyMeta(req, _res, next) {
  const secret = env().META_APP_SECRET || env().WEBHOOK_SECRET;   // without a Meta app secret the demo signs with WEBHOOK_SECRET
  const got = String(req.get('x-hub-signature-256') || '');
  if (!req.rawBody || !got.startsWith('sha256=') || !eq(got, `sha256=${hmacHex(secret, req.rawBody)}`)) return next(new HttpError(401, 'Bad signature'));
  next();
}

export function verifyHmac(req, _res, next) {
  const got = String(req.get('x-signature') || '');
  const ts = req.get('x-timestamp');
  if (ts && Math.abs(Date.now() / 1000 - Number(ts)) > 300) return next(new HttpError(401, 'Stale timestamp'));
  const signed = ts ? Buffer.concat([Buffer.from(`${ts}.`), req.rawBody || Buffer.alloc(0)]) : req.rawBody;
  if (!signed || !got.startsWith('sha256=') || !eq(got, `sha256=${hmacHex(env().WEBHOOK_SECRET, signed)}`)) return next(new HttpError(401, 'Bad signature'));
  next();
}
