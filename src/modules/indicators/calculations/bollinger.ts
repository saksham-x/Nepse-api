import { assertPeriod } from './sma.js';

export interface BollingerPoint {
  middle: number;
  upper: number;
  lower: number;
}

/** Bollinger Bands: SMA(period) ± mult × population standard deviation. */
export function bollinger(closes: readonly number[], period = 20, mult = 2): (BollingerPoint | null)[] {
  assertPeriod(period);
  return closes.map((_, i) => {
    if (i < period - 1) return null;
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += closes[j] as number;
    const middle = sum / period;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) sq += ((closes[j] as number) - middle) ** 2;
    const sd = Math.sqrt(sq / period);
    return { middle, upper: middle + mult * sd, lower: middle - mult * sd };
  });
}
