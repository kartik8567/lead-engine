// Environment configuration, validated once at startup. A bad or missing value stops the process with a clear
// message instead of failing later in the middle of a request or a job.
import { z } from 'zod';

// the default is applied before the transform (zod 4: .default() after .transform() would skip it)
const bool = (d) => z.enum(['true', 'false', '1', '0', 'yes', 'no']).default(d).transform((v) => ['true', '1', 'yes'].includes(v));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8205),
  PUBLIC_BASE_URL: z.url().default('http://localhost:8205'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(200).default(10),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  COOKIE_SECURE: bool('false'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(24 * 30).default(12),
  TRACKING_SECRET: z.string().min(32, 'TRACKING_SECRET must be at least 32 characters'),
  CORS_ORIGINS: z.string().default(''),

  SMTP_HOST: z.string().default('localhost'),
  SMTP_PORT: z.coerce.number().int().default(1025),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  SMTP_SECURE: bool('false'),
  EMAIL_TRANSPORT: z.enum(['smtp', 'memory']).default('smtp'),

  // Third parties: empty = the mock provider is used (default). Set the keys to use the real API.
  META_APP_SECRET: z.string().default(''),
  META_VERIFY_TOKEN: z.string().default(''),
  META_GRAPH_TOKEN: z.string().default(''),
  META_PIXEL_ID: z.string().default(''),
  META_CAPI_TOKEN: z.string().default(''),
  META_CAPI_TEST_CODE: z.string().default(''),
  WHATSAPP_TOKEN: z.string().default(''),
  WHATSAPP_PHONE_ID: z.string().default(''),
  WA_MODE: z.enum(['off', 'link', 'api']).default('api'),
  WEBHOOK_SECRET: z.string().min(16, 'WEBHOOK_SECRET must be at least 16 characters'),
  CRM_WEBHOOK_URL: z.string().default(''),
  CRM_WEBHOOK_SECRET: z.string().default(''),

  BRAND_CONFIG: z.string().default('config/brand.json'),
  BACKUP_DIR: z.string().default('./backups'),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  WORKER_POLL_MS: z.coerce.number().int().min(50).default(1000),
  NURTURE_TRICKLE_MS: z.coerce.number().int().min(0).default(1200),
  NURTURE_TICK_BUDGET_MS: z.coerce.number().int().min(1000).default(270000),
  SEED_ADMIN_PASSWORD: z.string().default(''),
});

let cached;
export function loadEnv(source = process.env) {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    const err = new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
    err.code = 'ENV_INVALID';
    throw err;
  }
  return parsed.data;
}

export function env() {
  if (!cached) cached = loadEnv();
  return cached;
}

/** Tests only: replace the cached env. */
export function setEnvForTests(values) { cached = loadEnv({ ...process.env, ...values }); return cached; }

export const usingRealMeta = () => Boolean(env().META_GRAPH_TOKEN);
export const usingRealCapi = () => Boolean(env().META_CAPI_TOKEN && env().META_PIXEL_ID);
export const usingRealWhatsApp = () => Boolean(env().WHATSAPP_TOKEN && env().WHATSAPP_PHONE_ID);
