import { describe, expect, it } from 'vitest';
import { addDays } from '../../src/common/utils/time.js';
import type { Candle } from '../../src/modules/market-data/market-data.types.js';
import { applyLiquidity, listFor, rankRows, scanStocks, type ScanRow, type ScanStock } from '../../src/modules/signals/signals.scan.js';

const START = '2025-01-01';

function candles(closes: readonly number[], volume = 100_000): Candle[] {
  return closes.map((close, i) => ({
    time: addDays(START, i),
    open: i === 0 ? close : (closes[i - 1] as number),
    high: close * 1.01,
    low: close * 0.99,
    close,
    volume,
    provisional: false,
  }));
}

const wavy = (n: number, from: number, step: number) => Array.from({ length: n }, (_, i) => from + i * step + (i % 2 === 0 ? 1.5 : -1.5));
const stock = (symbol: string, c: Candle[], sector = 'Banks'): ScanStock => ({ symbol, name: `${symbol} Ltd`, sector, candles: c });

const N = 400;
const TODAY = addDays(START, N - 1);
const opts = { today: TODAY };
const liquidity = { minTurnover: 10_000_000, minActiveSessions: 15 };

describe('listFor', () => {
  it('splits scores into the five lists at ±20 and ±40', () => {
    expect([70, 40, 39, 20, 19, 0, -19, -20, -39, -40, -90].map(listFor)).toEqual([
      'buy', 'buy', 'holdNearBuy', 'holdNearBuy', 'hold', 'hold', 'hold', 'holdNearSell', 'holdNearSell', 'sell', 'sell',
    ]);
  });
});

describe('scanStocks', () => {
  it('ranks liquid stocks and explains why others were skipped', () => {
    const r = applyLiquidity(scanStocks(
      [
        stock('UP', candles(wavy(N, 100, 0.5))),
        stock('DOWN', candles(wavy(N, 400, -0.5))),
        stock('THIN', candles(wavy(N, 100, 0.5), 10)),
        stock('NEW', candles(wavy(20, 100, 0.5)).map((c, i) => ({ ...c, time: addDays(START, N - 20 + i) }))),
        stock('GONE', candles(wavy(N - 30, 100, 0.5))),
      ],
      opts,
    ), liquidity);
    expect(r.rows.map((x) => x.symbol).sort()).toEqual(['DOWN', 'UP']);
    expect(r.rows.find((x) => x.symbol === 'UP')?.score).toBeGreaterThanOrEqual(40);
    expect(r.rows.find((x) => x.symbol === 'DOWN')?.score).toBeLessThanOrEqual(-40);
    expect(Object.fromEntries(r.skipped.map((s) => [s.symbol, s.reason]))).toEqual({
      THIN: 'LOW_LIQUIDITY',
      NEW: 'INSUFFICIENT_DATA',
      GONE: 'NOT_TRADED_RECENTLY',
    });
  });

  it('lists the agreeing rules as reasons and reports the previous session', () => {
    const [row] = scanStocks([stock('UP', candles(wavy(N, 100, 0.5)))], opts).rows;
    expect(row?.reasons[0]).toBe('Price vs SMA 50 / 200');
    expect(row?.previousScore).not.toBeNull();
    expect(row?.avgTurnover).toBeGreaterThan(10_000_000);
  });

  it('ranks a stock on the sessions since a bonus adjustment, but skips it when too few remain', () => {
    const gapAt = (c: Candle[], i: number) => c.map((x, j) => (j === i ? { ...x, open: x.close } : x));
    const settled = scanStocks([stock('BONUS', gapAt(candles([...wavy(300, 100, 0.2), ...wavy(N - 300, 130, 0.2)]), 300))], opts);
    expect(settled.rows[0]).toMatchObject({ symbol: 'BONUS', truncated: true, adjustments: [] });
    expect(settled.rows[0]?.coverage).toBeLessThan(1);
    const recent = scanStocks([stock('BONUS', gapAt(candles([...wavy(N - 30, 100, 0.2), ...wavy(30, 130, 0.2)]), N - 30))], opts);
    expect(recent.skipped[0]?.reason).toBe('PRICE_ADJUSTMENT');
  });

  it('uses NEPSE\'s bonus record to adjust the history instead of cutting it', () => {
    const closes = [...wavy(300, 100, 0.2), ...wavy(N - 300, 130, 0.2)];
    const exDate = addDays(START, 300);
    const c = candles(closes).map((x, i) => (i === 300 ? { ...x, open: x.close } : x)); // opens at the adjusted price
    const r = scanStocks([{ ...stock('BONUS', c), actions: [{ kind: 'BONUS', submittedDate: addDays(exDate, -1), bonusPercent: 23, rightPercent: null, rightPrice: null }] }], opts);
    expect(r.rows[0]).toMatchObject({ truncated: false, coverage: 1, adjustments: [{ exDate, label: '23% bonus' }] });
  });

  it('can rank by a different turnover cut-off without rescanning', () => {
    const scanned = scanStocks([stock('UP', candles(wavy(N, 100, 0.5), 10_000))], opts);
    expect(applyLiquidity(scanned, liquidity).rows).toHaveLength(0);
    expect(applyLiquidity(scanned, { ...liquidity, minTurnover: 1_000_000 }).rows).toHaveLength(1);
  });
});

describe('rankRows', () => {
  const row = (symbol: string, score: number, avgTurnover = 1e7): ScanRow => ({
    symbol, name: null, sector: null, signal: 'HOLD', score, previousSignal: null, previousScore: null, changed: false,
    close: 100, changePercent: 0, avgTurnover, activeSessions: 20, counts: { bullish: 0, neutral: 0, bearish: 0, unavailable: 0 }, adjustments: [], truncated: false, coverage: 1, reasons: [], against: [],
  });

  it('sorts each list and caps it at the limit while keeping the total', () => {
    const lists = rankRows([row('A', 50), row('B', 80), row('C', 45), row('D', 5, 5e7), row('E', -3, 9e7), row('F', -60), row('G', -90), row('H', 25), row('I', -25)], 2);
    expect(lists.buy).toEqual({ total: 3, items: [expect.objectContaining({ symbol: 'B' }), expect.objectContaining({ symbol: 'A' })] });
    expect(lists.hold.items.map((r) => r.symbol)).toEqual(['E', 'D']);
    expect(lists.sell.items.map((r) => r.symbol)).toEqual(['G', 'F']);
    expect(lists.holdNearBuy.items.map((r) => r.symbol)).toEqual(['H']);
    expect(lists.holdNearSell.items.map((r) => r.symbol)).toEqual(['I']);
  });
});
