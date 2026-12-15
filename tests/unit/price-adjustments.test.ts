import { describe, expect, it } from 'vitest';
import { mapCorporateActions } from '../../src/modules/corporate-actions/corporate-actions.mapper.js';
import type { Candle } from '../../src/modules/market-data/market-data.types.js';
import { adjustedPrice, adjustForCorporateActions, type PriceAction } from '../../src/modules/signals/price-adjustments.js';

const bar = (time: string, open: number, close: number, volume = 1000): Candle => ({ time, open, high: Math.max(open, close), low: Math.min(open, close), close, volume, provisional: false });
const bonus = (submittedDate: string, bonusPercent: number): PriceAction => ({ kind: 'BONUS', submittedDate, bonusPercent, rightPercent: null, rightPrice: null });

describe('adjustedPrice', () => {
  it('follows NEPSE: P / (1 + bonus) and (P + R × r) / (1 + r)', () => {
    expect(adjustedPrice(220, bonus('x', 10))).toBeCloseTo(200, 10);
    expect(adjustedPrice(400, { kind: 'RIGHT', submittedDate: 'x', bonusPercent: null, rightPercent: 50, rightPrice: 100 })).toBeCloseTo(300, 10);
    expect(adjustedPrice(400, { kind: 'BONUS', submittedDate: 'x', bonusPercent: 10, rightPercent: 50, rightPrice: 100 })).toBeCloseTo(450 / 1.6, 10);
  });
});

describe('adjustForCorporateActions', () => {
  const candles = [bar('2026-09-25', 218, 220), bar('2026-09-28', 220, 220), bar('2026-09-29', 220, 220), bar('2026-09-30', 200, 201), bar('2026-10-01', 201, 203)];

  it('scales prices before the first session after the record date and raises the volume', () => {
    const { candles: out, applied } = adjustForCorporateActions(candles, [bonus('2026-09-29', 10)]);
    expect(applied).toEqual([{ exDate: '2026-09-30', kind: 'BONUS', label: '10% bonus', factor: 0.909091 }]);
    expect(out[2]?.close).toBeCloseTo(200, 6);
    expect(out[2]?.volume).toBe(1100);
    expect(out[3]).toEqual(candles[3]);
  });

  it('compounds several issues', () => {
    const { candles: out, applied } = adjustForCorporateActions(candles, [bonus('2026-09-29', 10), bonus('2026-09-25', 0.4)]);
    expect(applied).toHaveLength(1); // a 0.4% bonus moves the price by less than half a percent: ignored
    expect(out[0]?.close).toBeCloseTo(200, 6);
  });

  it('refuses an action whose next session did not open near the adjusted price', () => {
    const { candles: out, applied, unmatched } = adjustForCorporateActions(candles, [bonus('2026-09-25', 40)]);
    expect(applied).toEqual([]);
    expect(unmatched[0]?.reason).toMatch(/opened at 220/);
    expect(out).toEqual(candles);
  });

  it('ignores actions before the history or not yet in effect', () => {
    expect(adjustForCorporateActions(candles, [bonus('2026-01-01', 10), bonus('2026-10-01', 10)]).applied).toEqual([]);
  });
});

describe('mapCorporateActions', () => {
  it('maps bonus and right rows, filling percentages from the ratio and the right price from face value', () => {
    const out = mapCorporateActions([
      { sdId: 917, activeStatus: 'RIGHTS_APPROVED', submittedDate: '2026-11-26T15:56:11.377', ratioNum: 1, ratioDen: 2, rightPercentage: null, rightAmountPerShare: null, bonusPercentage: null, cashDividend: null, fiscalYear: '2082-2083' },
      { sdId: 633, activeStatus: 'BONUS_APPROVED', submittedDate: '2023-10-02T15:43:11.67', ratioNum: 29, ratioDen: 100, bonusPercentage: 29 },
      { sdId: 1, activeStatus: 'CASH_DIVIDEND', submittedDate: '2023-10-02T15:43:11', cashDividend: 5 },
      { nope: true },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ nepseActionId: 917, kind: 'RIGHT', rightPercent: 50, rightPrice: 100, bonusPercent: null });
    expect(out[0]?.submittedAt.toISOString()).toBe('2026-11-26T10:11:11.377Z');
    expect(out[1]).toMatchObject({ kind: 'BONUS', bonusPercent: 29 });
    expect(mapCorporateActions({ not: 'a list' })).toEqual([]);
  });
});
