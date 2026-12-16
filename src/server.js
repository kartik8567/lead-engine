// Web process: validates config, checks the database, serves the app, and shuts down gracefully on SIGTERM
// (readiness goes red first so the load balancer drains it, in-flight requests finish, then the pool closes).
import { loadEnv } from './config/env.js';
import { loadBrand } from './config/brand.js';
import { logger } from './lib/logger.js';
import { getPool, closePool } from './db/pool.js';
import { createApp } from './http/app.js';

let shuttingDown = false;

async function main() {
  const e = loadEnv();                   // throws with a readable list of what is wrong
  loadBrand(e.BRAND_CONFIG);
  await getPool().query('select 1');
  const app = createApp({ isShuttingDown: () => shuttingDown });
  const server = app.listen(e.PORT, () => logger.info({ port: e.PORT, base: e.PUBLIC_BASE_URL }, 'lead-engine web listening'));
  server.keepAliveTimeout = 65000;       // longer than the ALB idle timeout
  server.headersTimeout = 66000;

  const shutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ sig }, 'shutting down: draining connections');
    const force = setTimeout(() => { logger.error('forced exit after 20 s'); process.exit(1); }, 20000);
    server.close(async () => {
      await closePool();
      clearTimeout(force);
      logger.info('stopped');
      process.exit(0);
    });
    server.closeIdleConnections?.();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err: { message: err.message, code: err.code } }, 'failed to start');
  console.error(err.message);
  process.exit(1);
});
