import { describe, expect, it } from 'vitest';
import { mapSecurityHistory } from '../../src/modules/ingestion/providers/nepse.mapper.js';

const ctx = {
  instrumentId: 7,
  symbol: 'PHCL',
  marketStatus: { isOpen: false, rawStatus: 'CLOSE', asOf: new Date('2026-12-07T09:15:00Z'), asOfDate: '2026-12-07' },
  today: '2026-12-07',
};

const entry = (businessDate: string, over: Record<string, unknown> = {}) => ({
  businessDate,
  openPrice: 381.5,
  highPrice: 384,
  lowPrice: 380,
  previousDayClosePrice: 384,
  fiftyTwoWeekHigh: 390,
  lastTradedPrice: 384,
  totalTradedQuantity: 202888,
  closePrice: 384,
  ...over,
});

describe('mapSecurityHistory', () => {
  it('maps graphdata entries into final NEPSE candles, ascending', () => {
    const out = mapSecurityHistory([entry('2026-12-04', { openPrice: 390, highPrice: 390, lowPrice: 375, closePrice: 379.3 }), entry('2026-12-03')], ctx);
    expect(out.skipped).toEqual([]);
    expect(out.candles.map((c) => c.tradeDate)).toEqual(['2026-12-03', '2026-12-04']);
    expect(out.candles[0]).toEqual({
      instrumentId: 7,
      tradeDate: '2026-12-03',
      open: 381.5,
      high: 384,
      low: 380,
      close: 384,
      volume: 202_888n,
      trades: null,
      isProvisional: false,
      source: 'NEPSE',
    });
  });

  it('uses the last traded price when closePrice is missing', () => {
    const out = mapSecurityHistory([entry('2026-12-03', { closePrice: null, lastTradedPrice: 382 })], ctx);
    expect(out.candles[0]?.close).toBe(382);
  });

  it('leaves out the current session while the market is open', () => {
    const open = { ...ctx, marketStatus: { ...ctx.marketStatus, isOpen: true, rawStatus: 'OPEN' } };
    const out = mapSecurityHistory([entry('2026-12-04'), entry('2026-12-07', { closePrice: null })], open);
    expect(out.candles.map((c) => c.tradeDate)).toEqual(['2026-12-04']);
    expect(out.skipped).toEqual([]);
  });

  it('skips bad entries and duplicates without throwing', () => {
    const out = mapSecurityHistory(
      [entry('2026-12-01'), entry('2026-12-01'), entry('not-a-date'), entry('2026-12-02', { lowPrice: 500 }), entry('2026-12-08'), 'junk'],
      ctx,
    );
    expect(out.candles.map((c) => c.tradeDate)).toEqual(['2026-12-01']);
    expect(out.skipped.map((s) => s.reason).sort()).toEqual(['DUPLICATE_IN_INPUT', 'FUTURE_DATE', 'INVALID_DATE', 'INVALID_RECORD', 'OHLC_INCONSISTENT']);
  });

  it('reports a non-array response', () => {
    expect(mapSecurityHistory({ error: 'x' }, ctx)).toEqual({ candles: [], skipped: [expect.objectContaining({ reason: 'INVALID_RECORD' })] });
  });
});
