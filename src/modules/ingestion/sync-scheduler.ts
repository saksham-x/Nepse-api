import { Cron } from 'croner';
import type { Logger } from '../../config/logger.js';
import { IngestionLockedError, type IngestionSummary } from './ingestion.service.js';

export interface SyncSchedulerDeps {
  expressions: string[];
  timezone: string;
  run: (signal: AbortSignal) => Promise<IngestionSummary>;
  logger: Logger;
}

export interface SyncSchedulerStatus {
  enabled: boolean;
  timezone: string;
  expressions: string[];
  running: boolean;
  nextRunAt: string | null;
  lastRun: { startedAt: string; finishedAt: string; outcome: string } | null;
}

export function validateCronExpressions(expressions: string[], timezone: string): void {
  for (const expr of expressions) {
    try {
      new Cron(expr, { timezone, paused: true }).stop();
    } catch (err) {
      throw new Error(`Invalid SYNC_CRON expression "${expr}" (timezone ${timezone}): ${(err as Error).message}`);
    }
  }
}

export function createSyncScheduler(deps: SyncSchedulerDeps) {
  const log = deps.logger.child({ module: 'sync-scheduler' });
  const controller = new AbortController();
  let jobs: Cron[] = [];
  let running: Promise<void> | undefined;
  let lastRun: SyncSchedulerStatus['lastRun'] = null;

  async function fire(trigger: string): Promise<void> {
    if (running) {
      log.info({ trigger }, 'scheduled sync skipped: previous run still in progress');
      return;
    }
    const startedAt = new Date();
    log.info({ trigger }, 'scheduled sync starting');
    running = (async () => {
      let outcome: string;
      try {
        const summary = await deps.run(controller.signal);
        outcome = summary.status;
        log.info({ trigger, status: summary.status, runId: summary.runId }, 'scheduled sync finished');
      } catch (err) {
        if (err instanceof IngestionLockedError) {
          outcome = 'SKIPPED_LOCKED';
          log.info({ trigger }, 'scheduled sync skipped: another run holds the lock');
        } else {
          outcome = 'FAILED';
          log.error({ err, trigger }, 'scheduled sync failed');
        }
      }
      lastRun = { startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), outcome };
    })().finally(() => {
      running = undefined;
    });
    await running;
  }

  function nextRunAt(): Date | null {
    const next = jobs.map((j) => j.nextRun()).filter((d): d is Date => d !== null);
    return next.length ? new Date(Math.min(...next.map((d) => d.getTime()))) : null;
  }

  return {
    start(): void {
      if (jobs.length) return;
      jobs = deps.expressions.map((expr) => new Cron(expr, { timezone: deps.timezone }, () => void fire(expr)));
      log.info(
        { expressions: deps.expressions, timezone: deps.timezone, nextRunAt: nextRunAt()?.toISOString() ?? null },
        'cron sync scheduler enabled',
      );
    },
    async stop(): Promise<void> {
      for (const job of jobs) job.stop();
      jobs = [];
      controller.abort();
      await running;
    },
    runNow: () => fire('manual'),
    status(): SyncSchedulerStatus {
      return {
        enabled: jobs.length > 0,
        timezone: deps.timezone,
        expressions: deps.expressions,
        running: running !== undefined,
        nextRunAt: nextRunAt()?.toISOString() ?? null,
        lastRun,
      };
    },
  };
}

export type SyncScheduler = ReturnType<typeof createSyncScheduler>;

let active: SyncScheduler | undefined;
export const getActiveSyncScheduler = () => active;
export const setActiveSyncScheduler = (s: SyncScheduler | undefined) => {
  active = s;
};
