import { logger as rootLogger, type Logger } from '../../config/logger.js';
import { toAppError } from '../../common/middleware/error-handler.js';
import { NEPSE_SOURCE, getNepseProvider } from '../ingestion/providers/nepse.provider.js';
import { ProviderError } from '../ingestion/providers/provider-error.js';
import { mapIndexHistory, NEPSE_INDEX_ID, type IndexDailyCandle } from './index.mapper.js';

/** A finished session appears once a day, so the history is cached and fetched again at most this often. */
export const INDEX_HISTORY_TTL_MS = 30 * 60_000;

export interface IndexHistoryDeps {
  fetchHistory: () => Promise<{ data: unknown }>;
  now: () => Date;
  logger: Logger;
  ttlMs?: number;
}

export function createIndexHistory(deps: IndexHistoryDeps) {
  const ttl = deps.ttlMs ?? INDEX_HISTORY_TTL_MS;
  const log = deps.logger.child({ module: 'index-history' });
  let cache: { candles: IndexDailyCandle[]; fetchedAt: Date } | null = null;
  let inFlight: Promise<{ candles: IndexDailyCandle[]; fetchedAt: Date }> | null = null;

  async function load() {
    const { data } = await deps.fetchHistory();
    const candles = mapIndexHistory(data);
    if (candles.length === 0) throw new ProviderError('invalid_response', 'index history had no usable sessions');
    cache = { candles, fetchedAt: deps.now() };
    log.debug({ sessions: candles.length }, 'index history loaded');
    return cache;
  }

  async function get() {
    const fresh = cache && deps.now().getTime() - cache.fetchedAt.getTime() < ttl;
    if (fresh && cache) return { ...cache, stale: false };
    inFlight ??= load().finally(() => {
      inFlight = null;
    });
    try {
      return { ...(await inFlight), stale: false };
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      log.warn({ kind: err.kind, message: err.message }, 'index history fetch failed');
      if (cache) return { ...cache, stale: true };
      throw toAppError(err);
    }
  }

  return { get, reset: () => void (cache = null) };
}

let defaultHistory: ReturnType<typeof createIndexHistory> | undefined;

function history() {
  defaultHistory ??= createIndexHistory({
    fetchHistory: () => getNepseProvider().getIndexHistory(NEPSE_INDEX_ID),
    now: () => new Date(),
    logger: rootLogger,
  });
  return defaultHistory;
}

export async function getIndexHistory() {
  const { candles, fetchedAt, stale } = await history().get();
  return {
    data: candles,
    meta: {
      index: 'NEPSE Index',
      interval: '1d' as const,
      source: NEPSE_SOURCE,
      count: candles.length,
      from: candles[0]?.time ?? null,
      to: candles[candles.length - 1]?.time ?? null,
      fetchedAt: fetchedAt.toISOString(),
      stale,
    },
  };
}
