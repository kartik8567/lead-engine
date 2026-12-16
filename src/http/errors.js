// HTTP errors + the central error handler (every error ends up here; clients never see stack traces).
import { ZodError } from 'zod';
import { logger } from '../lib/logger.js';

export class HttpError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}
export const badRequest = (m, d) => new HttpError(400, m, d);
export const notFound = (m = 'Not found') => new HttpError(404, m);

/** zod parse → 400 with the field errors. */
export function parse(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) throw badRequest('Invalid input', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  return r.data;
}

export function errorHandler(err, req, res, _next) {
  let status = err.status || err.statusCode || 500;
  let body = { error: err.expose === false ? 'Error' : err.message || 'Error' };
  if (err instanceof ZodError) { status = 400; body = { error: 'Invalid input', details: err.issues }; }
  if (err.type === 'entity.parse.failed') { status = 400; body = { error: 'Malformed JSON' }; }
  if (err.type === 'entity.too.large') { status = 413; body = { error: 'Payload too large' }; }
  if (err.details) body.details = err.details;
  if (status >= 500) {
    (req.log || logger).error({ err }, 'request failed');
    body = { error: 'Internal server error' };
  }
  body.requestId = req.id;
  if (res.headersSent) return;
  res.status(status).json(body);
}
