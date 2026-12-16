// Express 5 app: security headers, request ids + pino logs, raw body for webhook signatures, routes, static UI,
// central error handler. Express 5 forwards rejected promises from async handlers to the error handler.
import express from 'express';
import helmet from 'helmet';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import pinoHttp from 'pino-http';
import { logger } from '../lib/logger.js';
import { getPool } from '../db/pool.js';
import { loadSession, authRoutes } from './auth.js';
import { publicRoutes } from './routes/public.js';
import { webhookRoutes } from './routes/webhooks.js';
import { trackingRoutes } from './routes/tracking.js';
import { apiRoutes } from './routes/api.js';
import { errorHandler, notFound } from './errors.js';

export function createApp({ isShuttingDown = () => false } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);                                       // behind one load balancer (ALB)
  app.set('query parser', 'simple');

  app.use(pinoHttp({
    logger,
    genReqId: (req, res) => { const id = req.get?.('x-request-id') || req.headers['x-request-id'] || randomUUID(); res.setHeader('X-Request-Id', id); return id; },
    autoLogging: { ignore: (req) => req.url === '/healthz' || req.url === '/readyz' || req.url.startsWith('/t/o/') },
    customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
    serializers: { req: (r) => ({ id: r.id, method: r.method, url: r.url.replace(/\/u\/[^/?]+/, '/u/[token]') }) },
  }));

  app.use(helmet({
    contentSecurityPolicy: { directives: { 'default-src': ["'self'"], 'img-src': ["'self'", 'data:'], 'style-src': ["'self'", "'unsafe-inline'"],
      'script-src': ["'self'"], 'connect-src': ["'self'"], 'form-action': ["'self'"], 'frame-ancestors': ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'cross-origin' },          // the open pixel and logo load inside mail clients
  }));

  // health: liveness never touches the database; readiness does (and fails while shutting down)
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.get('/readyz', async (_req, res) => {
    if (isShuttingDown()) return res.status(503).json({ ok: false, reason: 'shutting down' });
    try {
      await getPool().query('select 1');
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false, reason: 'database unavailable' });
    }
  });

  // bodies: JSON (raw bytes kept for HMAC checks) and urlencoded for the unsubscribe form
  const keepRaw = (req, _res, buf) => { req.rawBody = buf; };
  app.use(express.json({ limit: '12mb', verify: keepRaw }));
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));

  app.use(publicRoutes());
  app.use(webhookRoutes());
  app.use(trackingRoutes());

  app.use(loadSession);
  const auth = express.Router();
  authRoutes(auth);
  app.use(auth);
  app.use(apiRoutes());

  // UI (static) + brand assets
  app.use('/brand', express.static(resolve('config/assets'), { maxAge: '1h' }));
  app.use(express.static(resolve('public'), { extensions: ['html'], maxAge: process.env.NODE_ENV === 'production' ? '10m' : 0 }));

  app.use((req, _res, next) => next(notFound(`No route ${req.method} ${req.path}`)));
  app.use(errorHandler);
  return app;
}
