import pino from 'pino';

const level = process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info');
export const logger = pino({
  level,
  base: { service: process.env.SERVICE_NAME || 'lead-engine' },
  redact: { paths: ['req.headers.cookie', 'req.headers.authorization', 'req.headers["x-hub-signature-256"]', '*.password', '*.token'], remove: true },
  timestamp: pino.stdTimeFunctions.isoTime,
});
