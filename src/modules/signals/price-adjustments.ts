import { round } from '../../common/utils/serialize.js';
import type { Candle } from '../market-data/market-data.types.js';

export interface PriceAction {
  kind: 'BONUS' | 'RIGHT';
  /** Kathmandu date NEPSE recorded the action; the price adjusts on the next session. */
  submittedDate: string;
  bonusPercent: number | null;
  rightPercent: number | null;
  rightPrice: number | null;
}

export interface AppliedAdjustment {
  exDate: string;
  kind: PriceAction['kind'];
  label: string;
  /** Prices before exDate are multiplied by this. */
  factor: number;
}

export interface UnmatchedAdjustment {
  submittedDate: string;
  label: string;
  reason: string;
}

/** The first session's open may sit anywhere inside the ±10% circuit around NEPSE's adjusted base price. */
const MATCH_TOLERANCE = 0.11;

export function actionLabel(a: PriceAction): string {
  const parts: string[] = [];
  if (a.bonusPercent) parts.push(`${round(a.bonusPercent, 2)}% bonus`);
  if (a.rightPercent) parts.push(`${round(a.rightPercent, 2)}% right @ Rs ${round(a.rightPrice ?? 100, 2)}`);
  return parts.join(' + ');
}

/** NEPSE's adjusted price: (P + right price × right ratio) / (1 + bonus ratio + right ratio). */
export function adjustedPrice(previousClose: number, a: PriceAction): number {
  const b = (a.bonusPercent ?? 0) / 100;
  const r = (a.rightPercent ?? 0) / 100;
  return (previousClose + (a.rightPrice ?? 100) * r) / (1 + b + r);
}

/**
 * Back-adjusts candles for bonus and right issues so a share-count change doesn't look like a crash.
 * Each action takes effect on the first session after it was recorded; it is applied only if that
 * session actually opened near NEPSE's adjusted price, so a mismatched date can't distort the history.
 */
export function adjustForCorporateActions(
  candles: readonly Candle[],
  actions: readonly PriceAction[],
): { candles: Candle[]; applied: AppliedAdjustment[]; unmatched: UnmatchedAdjustment[] } {
  const applied: (AppliedAdjustment & { index: number; exact: number })[] = [];
  const unmatched: UnmatchedAdjustment[] = [];
  const first = candles[0];
  if (!first) return { candles: [], applied: [], unmatched };

  for (const a of [...actions].sort((x, y) => x.submittedDate.localeCompare(y.submittedDate))) {
    const label = actionLabel(a);
    const index = candles.findIndex((c) => c.time > a.submittedDate);
    if (index === -1) continue; // not traded since; nothing to adjust yet
    if (index === 0) continue; // before the stored history
    const prev = (candles[index - 1] as Candle).close;
    const ex = candles[index] as Candle;
    if (prev <= 0) continue;
    const factor = adjustedPrice(prev, a) / prev;
    if (factor >= 0.995) continue;
    const observed = ex.open / prev;
    if (Math.abs(observed - factor) > MATCH_TOLERANCE * factor) {
      unmatched.push({
        submittedDate: a.submittedDate,
        label,
        reason: `Expected the price to open near ${round(prev * factor, 2)} on ${ex.time}, but it opened at ${ex.open}`,
      });
      continue;
    }
    applied.push({ exDate: ex.time, kind: a.kind, label, factor: round(factor, 6), index, exact: factor });
  }

  if (applied.length === 0) return { candles: [...candles], applied: [], unmatched };

  // Cumulative factor for each candle: product of every adjustment whose ex-date is after it.
  const out = candles.map((c, i) => {
    let f = 1;
    for (const a of applied) if (i < a.index) f *= a.exact;
    if (f === 1) return c;
    return { ...c, open: c.open * f, high: c.high * f, low: c.low * f, close: c.close * f, volume: Math.round(c.volume / f) };
  });
  return { candles: out, applied: applied.map(({ index: _i, exact: _e, ...a }) => a), unmatched };
}
