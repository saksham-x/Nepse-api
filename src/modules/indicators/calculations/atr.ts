import { assertPeriod } from './sma.js';

interface Hlc {
  high: number;
  low: number;
  close: number;
}

/** Average true range with Wilder smoothing, seeded by the mean of the first `period` true ranges. */
export function atr(bars: readonly Hlc[], period = 14): (number | null)[] {
  assertPeriod(period);
  const out: (number | null)[] = new Array(bars.length).fill(null);
  if (bars.length < period) return out;
  const tr = bars.map((b, i) => {
    const prev = bars[i - 1];
    if (!prev) return b.high - b.low;
    return Math.max(b.high - b.low, Math.abs(b.high - prev.close), Math.abs(b.low - prev.close));
  });
  let prev = 0;
  for (let i = 0; i < period; i++) prev += tr[i] as number;
  prev /= period;
  out[period - 1] = prev;
  for (let i = period; i < bars.length; i++) {
    prev = (prev * (period - 1) + (tr[i] as number)) / period;
    out[i] = prev;
  }
  return out;
}
