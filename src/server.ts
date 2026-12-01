import type { Server } from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { prisma } from './config/prisma.js';
import { getIngestionService, IngestionLockedError } from './modules/ingestion/ingestion.service.js';
import {
  createSyncScheduler,
  setActiveSyncScheduler,
  validateCronExpressions,
  type SyncScheduler,
} from './modules/ingestion/sync-scheduler.js';
import { attachRealtime } from './modules/realtime/realtime.server.js';

const SHUTDOWN_TIMEOUT_MS = 15_000;

const server: Server = createApp().listen(env.PORT, env.HOST, () => {
  logger.info({ host: env.HOST, port: env.PORT, env: env.NODE_ENV }, 'nepse-api listening');
});
const realtime = attachRealtime(server);

// ---------------------------------------------------------------------------
// Optional in-process scheduler (single-instance deployments only; see README).
// ---------------------------------------------------------------------------
const shutdownController = new AbortController();
let schedulerTimer: NodeJS.Timeout | undefined;
let runningSync: Promise<unknown> | undefined;

function scheduleNextSync(): void {
  if (env.SYNC_INTERVAL_MINUTES === 0 || shutdownController.signal.aborted) return;
  schedulerTimer = setTimeout(() => {
    runningSync = getIngestionService()
      .runSync({ signal: shutdownController.signal })
      .catch((err) => {
        if (err instanceof IngestionLockedError) logger.info('scheduled sync skipped: another run holds the lock');
        else logger.error({ err }, 'scheduled sync failed');
      })
      .finally(() => {
        runningSync = undefined;
        scheduleNextSync();
      });
  }, env.SYNC_INTERVAL_MINUTES * 60_000);
}

// Cron scheduler (SYNC_CRON) takes precedence over the fixed interval.
let cronScheduler: SyncScheduler | undefined;
if (env.SYNC_CRON.length > 0) {
  validateCronExpressions(env.SYNC_CRON, env.SYNC_CRON_TZ);
  if (env.SYNC_INTERVAL_MINUTES > 0) logger.warn('SYNC_CRON is set, so SYNC_INTERVAL_MINUTES is ignored');
  cronScheduler = createSyncScheduler({
    expressions: env.SYNC_CRON,
    timezone: env.SYNC_CRON_TZ,
    run: (signal) => getIngestionService().runSync({ signal }),
    logger,
  });
  setActiveSyncScheduler(cronScheduler);
  cronScheduler.start();
  if (env.SYNC_ON_STARTUP) void cronScheduler.runNow();
} else if (env.SYNC_INTERVAL_MINUTES > 0) {
  logger.info({ everyMinutes: env.SYNC_INTERVAL_MINUTES }, 'in-process sync scheduler enabled');
  scheduleNextSync();
}

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');

  const force = setTimeout(() => {
    logger.error('shutdown timed out; exiting');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  force.unref();

  shutdownController.abort();
  clearTimeout(schedulerTimer);
  const cronStopped = cronScheduler?.stop();
  await realtime.close();
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  await closed;
  // Let an in-progress sync stop at its next item and record its final status.
  await runningSync;
  await cronStopped;
  await prisma.$disconnect();
  logger.info('shutdown complete');
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandled promise rejection');
});
