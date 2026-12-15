import { describe, expect, it } from 'vitest';
import { addDays } from '../../src/common/utils/time.js';
import { atr } from '../../src/modules/indicators/calculations/atr.js';
import { bollinger } from '../../src/modules/indicators/calculations/bollinger.js';
import { obv } from '../../src/modules/indicators/calculations/obv.js';
import { stochastic } from '../../src/modules/indicators/calculations/stochastic.js';
import type { Candle } from '../../src/modules/market-data/market-data.types.js';
import { evaluateSignals, findAdjustmentGap, labelFor, MIN_BARS } from '../../src/modules/signals/signals.engine.js';

/** Builds daily candles (one per calendar day) from closes, with a 1% high/low band. */
function series(closes: readonly number[], volume = 1000, start = '2025-01-01'): Candle[] {
  return closes.map((close, i) => ({
    time: addDays(start, i),
    open: i === 0 ? close : (closes[i - 1] as number),
    high: close * 1.01,
    low: close * 0.99,
    close,
    volume,
    provisional: false,
  }));
}

const ramp = (n: number, from: number, step: number) => Array.from({ length: n }, (_, i) => from + i * step);
/** Trend with a small zig-zag so RSI and stochastic don't pin at their extremes. */
const wavy = (n: number, from: number, step: number) => ramp(n, from, step).map((v, i) => v + (i % 2 === 0 ? 1.5 : -1.5));

describe('new indicator calculations', () => {
  it('bollinger bands are mean ± 2 population SD', () => {
    const b = bollinger([2, 4, 4, 4, 5, 5, 7, 9], 8, 2);
    expect(b.slice(0, 7).every((x) => x === null)).toBe(true);
    expect(b[7]).toEqual({ middle: 5, upper: 9, lower: 1 });
  });

  it('stochastic %K is the close position in the range, %D its average', () => {
    const bars = [
      { high: 10, low: 0, close: 5 },
      { high: 10, low: 0, close: 10 },
      { high: 10, low: 0, close: 0 },
      { high: 10, low: 0, close: 10 },
    ];
    const s = stochastic(bars, 2, 2);
    expect(s[0]).toBeNull();
    expect(s[1]).toBeNull();
    expect(s[2]).toEqual({ k: 0, d: 50 });
    expect(s[3]).toEqual({ k: 100, d: 50 });
  });

  it('obv adds volume on up days and subtracts on down days', () => {
    expect(obv([{ close: 10, volume: 5 }, { close: 11, volume: 3 }, { close: 11, volume: 9 }, { close: 9, volume: 4 }])).toEqual([0, 3, 3, -1]);
  });

  it('atr seeds with the mean true range then Wilder-smooths', () => {
    const bars = [
      { high: 12, low: 10, close: 11 },
      { high: 13, low: 11, close: 12 },
      { high: 16, low: 12, close: 15 },
    ];
    const a = atr(bars, 2);
    expect(a[0]).toBeNull();
    expect(a[1]).toBe(2);
    expect(a[2]).toBe(3);
  });
});

describe('signal engine', () => {
  it('maps scores to labels at ±40 and ±70', () => {
    expect(labelFor(70)).toBe('STRONG_BUY');
    expect(labelFor(40)).toBe('BUY');
    expect(labelFor(39)).toBe('HOLD');
    expect(labelFor(-39)).toBe('HOLD');
    expect(labelFor(-40)).toBe('SELL');
    expect(labelFor(-70)).toBe('STRONG_SELL');
  });

  it('refuses to give a verdict with too little history', () => {
    const r = evaluateSignals(series(ramp(MIN_BARS - 1, 100, 1)));
    expect(r.signal).toBeNull();
    expect(r.warnings[0]?.code).toBe('INSUFFICIENT_DATA');
  });

  it('calls a long steady uptrend a buy and scores every rule', () => {
    const r = evaluateSignals(series(wavy(400, 100, 0.5)));
    expect(r.coverage).toBe(1);
    expect(r.rules.every((x) => x.available)).toBe(true);
    expect(r.score).toBeGreaterThanOrEqual(40);
    expect(['BUY', 'STRONG_BUY']).toContain(r.signal);
    expect(r.rules.find((x) => x.id === 'trend_sma')?.vote).toBe(1);
    expect(r.levels?.stopLoss).toBeLessThan(r.close as number);
  });

  it('calls a long steady downtrend a sell', () => {
    const r = evaluateSignals(series(wavy(400, 400, -0.5)));
    expect(r.score).toBeLessThanOrEqual(-40);
    expect(['SELL', 'STRONG_SELL']).toContain(r.signal);
  });

  it('skips rules that lack history and says so', () => {
    const r = evaluateSignals(series(wavy(60, 100, 0.5)));
    expect(r.signal).not.toBeNull();
    expect(r.coverage).toBeLessThan(1);
    expect(r.rules.find((x) => x.id === 'ma_cross')?.available).toBe(false);
    expect(r.warnings.map((w) => w.code)).toContain('LIMITED_HISTORY');
  });

  it('treats a drop beyond the 10% circuit as a bonus adjustment and ignores sessions before it', () => {
    const closes = [...wavy(300, 100, 0.2), ...wavy(50, 130, 0.2)]; // 160 → 130 overnight: about −19%
    const candles = series(closes).map((c, i) => (i === 300 ? { ...c, open: c.close } : c)); // opens at the new base price
    expect(findAdjustmentGap(candles)).toBe(300);
    const r = evaluateSignals(candles);
    expect(r.warnings.map((w) => w.code)).toContain('PRICE_ADJUSTMENT');
    expect(r.barsUsed).toBe(50);
    expect(r.rules.find((x) => x.id === 'range_52w')?.available).toBe(false);
  });

  it('does not treat a sell-off that only closes far down as an adjustment', () => {
    const candles = series([...ramp(100, 100, 0), 85]); // opens at 100, closes 15% lower
    expect(findAdjustmentGap(candles)).toBeNull();
  });

  it('does not treat a normal 10% limit-down day as an adjustment', () => {
    const closes = [...ramp(100, 100, 0), 90];
    expect(findAdjustmentGap(series(closes))).toBeNull();
  });

  it('warns when the data is stale', () => {
    const candles = series(wavy(60, 100, 0.5));
    const last = candles[candles.length - 1] as Candle;
    const r = evaluateSignals(candles, { today: addDays(last.time, 30) });
    expect(r.warnings.map((w) => w.code)).toContain('STALE_DATA');
  });
});
