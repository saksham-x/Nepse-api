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
import { seedInstruments } from './modules/instruments/seed-instruments.js';
import { createMaintenanceScheduler } from './modules/maintenance/maintenance.js';
import { seedAdmin } from './modules/rbac/seed-admin.js';
import { attachRealtime } from './modules/realtime/realtime.server.js';

const SHUTDOWN_TIMEOUT_MS = 15_000;

const server: Server = createApp().listen(env.PORT, env.HOST, () => {
  logger.info({ host: env.HOST, port: env.PORT, env: env.NODE_ENV }, 'mero-investment-api listening');
});
const realtime = attachRealtime(server);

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
} else if (env.SYNC_INTERVAL_MINUTES > 0) {
  logger.info({ everyMinutes: env.SYNC_INTERVAL_MINUTES }, 'in-process sync scheduler enabled');
  scheduleNextSync();
}

if (env.MAINTENANCE_CRON) validateCronExpressions([env.MAINTENANCE_CRON], env.SYNC_CRON_TZ);
// Upkeep that used to be manual: history for new listings and fresh bonus/right issues.
const maintenance = createMaintenanceScheduler({
  logger,
  cron: env.MAINTENANCE_CRON,
  timezone: env.SYNC_CRON_TZ,
  onStartup: env.MAINTENANCE_ON_STARTUP,
  startupDelayMs: 60_000,
});

async function startupSync(): Promise<void> {
  try {
    if ((await prisma.instrument.count()) === 0) {
      logger.info(await seedInstruments(prisma), 'no instruments found; seeded the NEPSE instrument list');
    }
  } catch (err) {
    logger.error({ err }, 'startup sync skipped: could not check or seed instruments');
    return;
  }
  if (shutdownController.signal.aborted) return;
  if (cronScheduler) return cronScheduler.runNow();
  logger.info('startup sync starting');
  runningSync = getIngestionService()
    .runSync({ signal: shutdownController.signal })
    .then((summary) => logger.info({ status: summary.status, runId: summary.runId }, 'startup sync finished'))
    .catch((err) => {
      if (err instanceof IngestionLockedError) logger.info('startup sync skipped: another run holds the lock');
      else logger.error({ err }, 'startup sync failed');
    })
    .finally(() => {
      runningSync = undefined;
    });
}

async function ensureSuperAdmin(): Promise<void> {
  if (!env.SEED_ADMIN_EMAIL || !env.SEED_ADMIN_PASSWORD) return;
  try {
    const result = await seedAdmin(prisma, {
      email: env.SEED_ADMIN_EMAIL,
      password: env.SEED_ADMIN_PASSWORD,
      name: env.SEED_ADMIN_NAME,
      createOnly: true,
    });
    if (result === 'created') logger.info({ email: env.SEED_ADMIN_EMAIL }, 'super admin created from SEED_ADMIN_* settings');
  } catch (err) {
    logger.error({ err }, 'could not create the super admin from SEED_ADMIN_* settings');
  }
}

void ensureSuperAdmin().then(() => {
  if (env.SYNC_ON_STARTUP) void startupSync();
  maintenance.start();
});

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
  const maintenanceStopped = maintenance.stop();
  await realtime.close();
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  await closed;
  await runningSync;
  await cronStopped;
  await maintenanceStopped;
  await prisma.$disconnect();
  logger.info('shutdown complete');
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandled promise rejection');
});
