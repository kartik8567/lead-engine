// Dashboard auth: users table (bcrypt), opaque session token in an httpOnly SameSite=Lax cookie (only its SHA-256
// is stored), CSRF token required on every state-changing request, roles admin > manager > viewer.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { q, one } from '../db/pool.js';
import { env } from '../config/env.js';
import { HttpError, parse } from './errors.js';
import { rateLimit } from './rateLimit.js';

export const COOKIE = 'le_session';
export const ROLES = { viewer: 1, manager: 2, admin: 3 };
const sha = (s) => createHash('sha256').update(s).digest('hex');

export const hashPassword = (pw) => bcrypt.hash(pw, 12);

export async function createUser({ email, name, role, password }) {
  const hash = await hashPassword(password);
  return one(`insert into users (email, name, role, password_hash) values (lower($1), $2, $3, $4)
    on conflict (email) do update set name = excluded.name, role = excluded.role, password_hash = excluded.password_hash returning id, email, name, role`,
  [email, name, role, hash]);
}

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function setCookie(res, value, maxAgeSec) {
  const parts = [`${COOKIE}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (env().COOKIE_SECURE) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

/** Loads req.user from the session cookie (no error when absent). */
export async function loadSession(req, _res, next) {
  try {
    const token = readCookie(req, COOKIE);
    if (token) {
      const s = await one(`select s.id, s.csrf, s.expires_at, u.id as user_id, u.email, u.name, u.role from sessions s join users u on u.id = s.user_id
        where s.id = $1 and s.expires_at > now() and not u.disabled`, [sha(token)]);
      if (s) req.user = { id: s.user_id, email: s.email, name: s.name, role: s.role, csrf: s.csrf, sessionId: s.id };
    }
    next();
  } catch (err) { next(err); }
}

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** requireRole('viewer'|'manager'|'admin'): 401 without a session, 403 below the role, CSRF on writes. */
export function requireRole(min = 'viewer') {
  return (req, _res, next) => {
    if (!req.user) return next(new HttpError(401, 'Sign in required'));
    if (ROLES[req.user.role] < ROLES[min]) return next(new HttpError(403, `Needs the ${min} role`));
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !same(req.get('x-csrf-token'), req.user.csrf)) return next(new HttpError(403, 'Bad CSRF token'));
    next();
  };
}

const loginSchema = z.object({ email: z.email().max(200), password: z.string().min(1).max(200) });
let dummyHash;   // compared against when the user does not exist, so both paths take the same time
const getDummy = async () => (dummyHash ??= await bcrypt.hash('no-such-user', 12));

export function authRoutes(router) {
  const loginLimit = rateLimit({ windowMs: 15 * 60e3, max: 20, key: (req) => `login:${req.ip}` });
  router.post('/api/auth/login', loginLimit, async (req, res) => {
    const { email, password } = parse(loginSchema, req.body);
    const u = await one('select * from users where email = lower($1) and not disabled', [email]);
    const ok = await bcrypt.compare(password, u ? u.password_hash : await getDummy());   // same timing either way
    if (!u || !ok) throw new HttpError(401, 'Wrong email or password');
    const token = randomBytes(32).toString('base64url');
    const csrf = randomBytes(24).toString('base64url');
    const ttl = env().SESSION_TTL_HOURS * 3600;
    await q(`insert into sessions (id, user_id, csrf, expires_at, ip, user_agent) values ($1, $2, $3, now() + make_interval(secs => $4), $5, $6)`,
      [sha(token), u.id, csrf, ttl, req.ip, String(req.get('user-agent') || '').slice(0, 200)]);
    await q('update users set last_login_at = now() where id = $1', [u.id]);
    await q(`insert into audit_log (actor, action, detail) values ($1, 'login', $2)`, [u.email, { ip: req.ip }]);
    setCookie(res, token, ttl);
    res.json({ user: { email: u.email, name: u.name, role: u.role }, csrf });
  });
  router.post('/api/auth/logout', async (req, res) => {
    if (req.user) await q('delete from sessions where id = $1', [req.user.sessionId]);
    setCookie(res, '', 0);
    res.json({ ok: true });
  });
  router.get('/api/auth/me', (req, res) => {
    if (!req.user) throw new HttpError(401, 'Sign in required');
    res.json({ user: { email: req.user.email, name: req.user.name, role: req.user.role }, csrf: req.user.csrf });
  });
}
