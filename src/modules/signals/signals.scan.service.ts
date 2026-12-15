import { z } from 'zod';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { bigintToNumber, decimalToNumber } from '../../common/utils/serialize.js';
import { addDays, kathmanduDate, tradeDateFromDb, tradeDateToDb } from '../../common/utils/time.js';
import { NEPSE_SOURCE } from '../ingestion/providers/nepse.provider.js';
import type { Candle } from '../market-data/market-data.types.js';
import { SIGNAL_DISCLAIMER } from './signals.service.js';
import { loadPriceActions } from '../corporate-actions/corporate-actions.service.js';
import { applyLiquidity, LIQUIDITY_WINDOW, rankRows, scanStocks, type ScanResult, type ScanStock, type SkipReason } from './signals.scan.js';

export const scanQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(10),
  sector: z.string().trim().min(1).max(120).optional(),
  /** Minimum average daily turnover in NPR; defaults to SIGNAL_MIN_TURNOVER. */
  minTurnover: z.coerce.number().int().min(0).max(10_000_000_000).optional(),
});

/** Choices offered on the Signals page. */
export const TURNOVER_PRESETS = [0, 1_000_000, 2_500_000, 5_000_000, 10_000_000, 20_000_000, 50_000_000];
export type ScanQuery = z.infer<typeof scanQuerySchema>;

/** About 14 months: enough for SMA 200 and the 52-week range after weekends and holidays. */
const LOOKBACK_DAYS = 430;

interface Computed {
  key: string;
  result: ScanResult;
  sectors: Map<string, string | null>;
  scanned: number;
  computedAt: Date;
  durationMs: number;
}

let cache: Computed | null = null;
let inFlight: { key: string; promise: Promise<Computed> } | null = null;

async function loadStocks(today: string): Promise<ScanStock[]> {
  const instruments = await prisma.instrument.findMany({
    where: { isActive: true, instrumentType: 'Equity' },
    select: { id: true, symbol: true, name: true, sector: true },
  });
  const rows = await prisma.dailyCandle.findMany({
    where: { instrumentId: { in: instruments.map((i) => i.id) }, tradeDate: { gte: tradeDateToDb(addDays(today, -LOOKBACK_DAYS)) }, isProvisional: false },
    orderBy: [{ instrumentId: 'asc' }, { tradeDate: 'asc' }],
    select: { instrumentId: true, tradeDate: true, open: true, high: true, low: true, close: true, volume: true },
  });
  const byId = new Map<number, Candle[]>();
  for (const r of rows) {
    let list = byId.get(r.instrumentId);
    if (!list) byId.set(r.instrumentId, (list = []));
    list.push({
      time: tradeDateFromDb(r.tradeDate),
      open: decimalToNumber(r.open),
      high: decimalToNumber(r.high),
      low: decimalToNumber(r.low),
      close: decimalToNumber(r.close),
      volume: bigintToNumber(r.volume),
      provisional: false,
    });
  }
  const actions = await loadPriceActions(instruments.map((i) => i.id));
  return instruments.map((i) => ({ symbol: i.symbol, name: i.name, sector: i.sector, candles: byId.get(i.id) ?? [], actions: actions.get(i.id) ?? [] }));
}

/** Changes whenever a candle or a corporate action is added or corrected. */
async function dataKey(): Promise<string> {
  const [candles, actions] = await Promise.all([
    prisma.dailyCandle.aggregate({ _max: { updatedAt: true }, _count: { _all: true }, where: { isProvisional: false } }),
    prisma.corporateAction.aggregate({ _max: { updatedAt: true }, _count: { _all: true } }),
  ]);
  return [
    candles._max.updatedAt?.toISOString() ?? 'none',
    candles._count._all,
    actions._max.updatedAt?.toISOString() ?? 'none',
    actions._count._all,
    kathmanduDate(),
  ].join('|');
}

async function compute(key: string): Promise<Computed> {
  const started = Date.now();
  const today = kathmanduDate();
  const stocks = await loadStocks(today);
  const result = scanStocks(stocks, { today });
  const durationMs = Date.now() - started;
  logger.info({ scanned: stocks.length, ranked: result.rows.length, skipped: result.skipped.length, durationMs }, 'signal scan computed');
  return { key, result, sectors: new Map(stocks.map((s) => [s.symbol, s.sector])), scanned: stocks.length, computedAt: new Date(), durationMs };
}

async function getComputed(): Promise<{ computed: Computed; cached: boolean }> {
  const key = await dataKey();
  if (cache?.key === key) return { computed: cache, cached: true };
  if (inFlight?.key !== key) {
    const promise = compute(key).finally(() => {
      if (inFlight?.promise === promise) inFlight = null;
    });
    inFlight = { key, promise };
  }
  const computed = await inFlight.promise;
  cache = computed;
  return { computed, cached: false };
}

export async function getSignalScan(query: ScanQuery) {
  const { computed, cached } = await getComputed();
  const { result, sectors } = computed;
  const inSector = (symbol: string) => !query.sector || sectors.get(symbol) === query.sector;

  const minTurnover = query.minTurnover ?? env.SIGNAL_MIN_TURNOVER;
  const liquid = applyLiquidity(result, { minTurnover, minActiveSessions: env.SIGNAL_MIN_ACTIVE_SESSIONS });
  const rows = liquid.rows.filter((r) => inSector(r.symbol));
  const skipped = liquid.skipped.filter((s) => inSector(s.symbol));
  const byReason: Record<SkipReason, number> = { INSUFFICIENT_DATA: 0, LIMITED_HISTORY: 0, PRICE_ADJUSTMENT: 0, NOT_TRADED_RECENTLY: 0, LOW_LIQUIDITY: 0 };
  for (const s of skipped) byReason[s.reason]++;

  return {
    data: rankRows(rows, query.limit),
    meta: {
      asOf: result.asOf,
      source: NEPSE_SOURCE,
      interval: '1d' as const,
      sector: query.sector ?? null,
      sectors: [...new Set([...sectors.values()].filter((s): s is string => !!s))].sort(),
      scanned: rows.length + skipped.length,
      ranked: rows.length,
      changedToday: rows.filter((r) => r.changed).length,
      skipped: { total: skipped.length, byReason, items: skipped },
      thresholds: { minTurnover, defaultMinTurnover: env.SIGNAL_MIN_TURNOVER, turnoverPresets: TURNOVER_PRESETS, minActiveSessions: env.SIGNAL_MIN_ACTIVE_SESSIONS, window: LIQUIDITY_WINDOW },
      adjustedStocks: rows.filter((r) => r.adjustments.length > 0).length,
      computedAt: computed.computedAt.toISOString(),
      durationMs: computed.durationMs,
      cached,
      disclaimer: SIGNAL_DISCLAIMER,
    },
  };
}
