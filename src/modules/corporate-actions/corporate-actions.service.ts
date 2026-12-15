import type { Instrument } from '@prisma/client';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { env } from '../../config/env.js';
import { forEachLimit } from '../../common/utils/concurrency.js';
import { decimalToNumber } from '../../common/utils/serialize.js';
import { kathmanduDate } from '../../common/utils/time.js';
import { getNepseProvider } from '../ingestion/providers/nepse.provider.js';
import { ProviderError } from '../ingestion/providers/provider-error.js';
import type { PriceAction } from '../signals/price-adjustments.js';
import { mapCorporateActions } from './corporate-actions.mapper.js';

/** Bonus/right issues are announced a few times a year, so a week-old copy is fresh enough. */
export const CORPORATE_ACTIONS_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const ON_DEMAND_WAIT_MS = 5_000;

type InstrumentRef = Pick<Instrument, 'id' | 'symbol' | 'nepseSecurityId'>;

/** Fetches one instrument's bonus/right history from NEPSE and upserts it. Returns how many actions it has. */
export async function syncCorporateActions(inst: InstrumentRef): Promise<number> {
  const { data } = await getNepseProvider().getCorporateActions(inst.nepseSecurityId);
  const actions = mapCorporateActions(data);
  await prisma.$transaction([
    ...actions.map((a) =>
      prisma.corporateAction.upsert({
        where: { nepseActionId: a.nepseActionId },
        create: { ...a, instrumentId: inst.id },
        update: { ...a, instrumentId: inst.id },
      }),
    ),
    prisma.instrument.update({ where: { id: inst.id }, data: { corporateActionsSyncedAt: new Date() } }),
  ]);
  return actions.length;
}

const inFlight = new Map<number, Promise<number>>();

/** Refreshes a stale copy, waiting a few seconds at most; the page falls back to stored data if NEPSE is slow. */
export async function ensureCorporateActions(inst: InstrumentRef & { corporateActionsSyncedAt: Date | null }): Promise<void> {
  const age = inst.corporateActionsSyncedAt ? Date.now() - inst.corporateActionsSyncedAt.getTime() : Infinity;
  if (age < CORPORATE_ACTIONS_MAX_AGE_MS) return;
  let task = inFlight.get(inst.id);
  if (!task) {
    task = syncCorporateActions(inst).finally(() => inFlight.delete(inst.id));
    inFlight.set(inst.id, task);
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ON_DEMAND_WAIT_MS);
    timer.unref?.();
  });
  try {
    await Promise.race([task, timeout]);
  } catch (err) {
    if (!(err instanceof ProviderError)) logger.error({ err, symbol: inst.symbol }, 'corporate action sync crashed');
    else logger.warn({ symbol: inst.symbol, kind: err.kind, message: err.message }, 'corporate action sync failed');
  } finally {
    clearTimeout(timer);
    task.catch(() => undefined);
  }
}

/** Stored bonus/right issues per instrument, in the shape the price adjuster needs. */
export async function loadPriceActions(instrumentIds: readonly number[]): Promise<Map<number, PriceAction[]>> {
  const rows = await prisma.corporateAction.findMany({
    where: { instrumentId: { in: [...instrumentIds] } },
    select: { instrumentId: true, kind: true, bonusPercent: true, rightPercent: true, rightPrice: true, submittedAt: true },
  });
  const out = new Map<number, PriceAction[]>();
  for (const r of rows) {
    let list = out.get(r.instrumentId);
    if (!list) out.set(r.instrumentId, (list = []));
    list.push({
      kind: r.kind,
      submittedDate: kathmanduDate(r.submittedAt),
      bonusPercent: decimalToNumber(r.bonusPercent),
      rightPercent: decimalToNumber(r.rightPercent),
      rightPrice: decimalToNumber(r.rightPrice),
    });
  }
  return out;
}

export interface CorporateActionsRun {
  processed: number;
  fetched: number;
  fresh: number;
  actions: number;
  failures: { symbol: string; message: string }[];
}

/** Fetches corporate actions for every active equity (or the given symbols), skipping fresh ones unless forced. */
export async function runCorporateActionsSync(options: { symbols?: string[]; force?: boolean; signal?: AbortSignal } = {}): Promise<CorporateActionsRun> {
  const instruments = await prisma.instrument.findMany({
    where: options.symbols?.length ? { symbol: { in: options.symbols } } : { isActive: true, instrumentType: 'Equity' },
    select: { id: true, symbol: true, nepseSecurityId: true, corporateActionsSyncedAt: true },
    orderBy: { symbol: 'asc' },
  });
  const run: CorporateActionsRun = { processed: 0, fetched: 0, fresh: 0, actions: 0, failures: [] };
  const cutoff = Date.now() - CORPORATE_ACTIONS_MAX_AGE_MS;
  await forEachLimit(
    instruments,
    env.SYNC_CONCURRENCY,
    async (inst) => {
      run.processed++;
      if (!options.force && inst.corporateActionsSyncedAt && inst.corporateActionsSyncedAt.getTime() > cutoff) {
        run.fresh++;
        return;
      }
      try {
        run.actions += await syncCorporateActions(inst);
        run.fetched++;
      } catch (err) {
        if (!(err instanceof ProviderError)) throw err;
        run.failures.push({ symbol: inst.symbol, message: err.message });
      }
      if (run.processed % 50 === 0) logger.info({ processed: run.processed, total: instruments.length }, 'corporate actions progress');
    },
    () => options.signal?.aborted ?? false,
  );
  return run;
}
