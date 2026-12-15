import { Cron } from 'croner';
import type { Logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { addDays, kathmanduDate, tradeDateToDb } from '../../common/utils/time.js';
import { sleep } from '../../common/utils/concurrency.js';
import { runCorporateActionsSync } from '../corporate-actions/corporate-actions.service.js';
import { getIngestionService, IngestionLockedError } from '../ingestion/ingestion.service.js';

/** NEPSE serves about a year (~230 sessions); fewer than this in the last 14 months means the history was never imported. */
export const MIN_HISTORY_SESSIONS = 200;
const LOCK_RETRY_MS = 2 * 60_000;
const LOCK_RETRIES = 10;

export interface MaintenanceResult {
  history: { needed: number; symbols: string[]; status: string };
  corporateActions: { fetched: number; fresh: number; actions: number; failures: number } | { error: string };
  durationMs: number;
}

/** Active equities that are missing most of their daily history: new listings, or a database that was never backfilled. */
export async function symbolsNeedingHistory(today = kathmanduDate()): Promise<string[]> {
  const instruments = await prisma.instrument.findMany({ where: { isActive: true, instrumentType: 'Equity' }, select: { id: true, symbol: true, createdAt: true } });
  const counts = await prisma.dailyCandle.groupBy({
    by: ['instrumentId'],
    where: { instrumentId: { in: instruments.map((i) => i.id) }, tradeDate: { gte: tradeDateToDb(addDays(today, -430)) } },
    _count: { _all: true },
  });
  const have = new Map(counts.map((c) => [c.instrumentId, c._count._all]));
  const recent = await recentlyImported();
  return instruments
    .filter((i) => (have.get(i.id) ?? 0) < MIN_HISTORY_SESSIONS && !recent.symbols.has(i.symbol) && !(recent.allAt && i.createdAt <= recent.allAt))
    .map((i) => i.symbol)
    .sort();
}

/** How long an imported history counts as done. Thinly traded stocks (promoter shares) never reach 200 sessions. */
export const HISTORY_REIMPORT_AFTER_MS = 7 * 24 * 60 * 60_000;

/** Symbols whose NEPSE history was imported successfully within the last week; `allAt` is the latest full import. */
async function recentlyImported(): Promise<{ allAt: Date | null; symbols: Set<string> }> {
  const runs = await prisma.ingestionRun.findMany({
    where: { type: 'BACKFILL', status: 'SUCCEEDED', startedAt: { gte: new Date(Date.now() - HISTORY_REIMPORT_AFTER_MS) } },
    select: { params: true, startedAt: true },
  });
  const symbols = new Set<string>();
  let allAt: Date | null = null;
  for (const { params, startedAt } of runs) {
    const p = params as { source?: unknown; symbols?: unknown } | null;
    if (p?.source !== 'nepse-history') continue;
    // A full import covers the instruments that existed when it started, not listings added since.
    if (p.symbols === 'ALL') {
      if (!allAt || startedAt > allAt) allAt = startedAt;
      continue;
    }
    if (Array.isArray(p.symbols)) for (const s of p.symbols) if (typeof s === 'string') symbols.add(s);
  }
  return { allAt, symbols };
}

/**
 * The upkeep that used to be manual: import a year of history for stocks that lack it, then refresh
 * bonus/right issues older than a week. Both steps skip work that is already done, so running it often is cheap.
 */
export async function runMaintenance(options: { logger: Logger; signal?: AbortSignal }): Promise<MaintenanceResult> {
  const log = options.logger.child({ module: 'maintenance' });
  const started = Date.now();

  const symbols = await symbolsNeedingHistory();
  let historyStatus = 'NOT_NEEDED';
  if (symbols.length > 0) {
    log.info({ count: symbols.length, sample: symbols.slice(0, 10) }, 'importing missing history');
    for (let attempt = 0; ; attempt++) {
      if (options.signal?.aborted) {
        historyStatus = 'ABORTED';
        break;
      }
      try {
        const summary = await getIngestionService().runHistoryImport({ symbols, signal: options.signal });
        historyStatus = summary.status;
        break;
      } catch (err) {
        if (!(err instanceof IngestionLockedError) || attempt >= LOCK_RETRIES) {
          historyStatus = err instanceof IngestionLockedError ? 'SKIPPED_LOCKED' : 'FAILED';
          if (historyStatus === 'FAILED') log.error({ err }, 'history import failed');
          break;
        }
        log.info({ retryInSeconds: LOCK_RETRY_MS / 1000 }, 'history import waiting: a sync holds the ingestion lock');
        await sleep(LOCK_RETRY_MS);
      }
    }
  }

  let corporateActions: MaintenanceResult['corporateActions'];
  if (options.signal?.aborted) {
    corporateActions = { error: 'aborted' };
  } else {
    try {
      const run = await runCorporateActionsSync({ signal: options.signal });
      corporateActions = { fetched: run.fetched, fresh: run.fresh, actions: run.actions, failures: run.failures.length };
    } catch (err) {
      log.error({ err }, 'corporate action refresh failed');
      corporateActions = { error: err instanceof Error ? err.message : String(err) };
    }
  }

  const result = { history: { needed: symbols.length, symbols: symbols.slice(0, 50), status: historyStatus }, corporateActions, durationMs: Date.now() - started };
  log.info(result, 'maintenance finished');
  return result;
}

/** Runs maintenance shortly after startup and on a cron schedule; never two at once. */
export function createMaintenanceScheduler(deps: { logger: Logger; cron: string; timezone: string; startupDelayMs: number; onStartup: boolean }) {
  const log = deps.logger.child({ module: 'maintenance' });
  const controller = new AbortController();
  let running: Promise<unknown> | undefined;
  let job: Cron | undefined;
  let startupTimer: NodeJS.Timeout | undefined;

  const fire = (trigger: string) => {
    if (running) {
      log.info({ trigger }, 'maintenance skipped: previous run still in progress');
      return;
    }
    log.info({ trigger }, 'maintenance starting');
    running = runMaintenance({ logger: deps.logger, signal: controller.signal })
      .catch((err) => log.error({ err }, 'maintenance crashed'))
      .finally(() => {
        running = undefined;
      });
  };

  return {
    start(): void {
      if (deps.cron) {
        job = new Cron(deps.cron, { timezone: deps.timezone }, () => fire('schedule'));
        log.info({ cron: deps.cron, timezone: deps.timezone, nextRunAt: job.nextRun()?.toISOString() ?? null }, 'maintenance scheduler enabled');
      }
      if (deps.onStartup) {
        startupTimer = setTimeout(() => fire('startup'), deps.startupDelayMs);
        startupTimer.unref?.();
      }
    },
    async stop(): Promise<void> {
      clearTimeout(startupTimer);
      job?.stop();
      controller.abort();
      await running;
    },
  };
}
