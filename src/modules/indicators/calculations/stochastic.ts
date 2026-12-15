import { assertPeriod } from './sma.js';

export interface StochasticPoint {
  k: number;
  d: number;
}

interface Hlc {
  high: number;
  low: number;
  close: number;
}

/** Stochastic oscillator: %K over kPeriod bars, %D = SMA(dPeriod) of %K. */
export function stochastic(bars: readonly Hlc[], kPeriod = 14, dPeriod = 3): (StochasticPoint | null)[] {
  assertPeriod(kPeriod);
  assertPeriod(dPeriod);
  const k = bars.map((bar, i) => {
    if (i < kPeriod - 1) return null;
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = i - kPeriod + 1; j <= i; j++) {
      const b = bars[j] as Hlc;
      if (b.high > hh) hh = b.high;
      if (b.low < ll) ll = b.low;
    }
    return hh === ll ? 50 : ((bar.close - ll) / (hh - ll)) * 100;
  });
  return k.map((kv, i) => {
    if (kv === null || i < kPeriod + dPeriod - 2) return null;
    let sum = 0;
    for (let j = i - dPeriod + 1; j <= i; j++) sum += k[j] as number;
    return { k: kv, d: sum / dPeriod };
  });
}
