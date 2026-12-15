interface Cv {
  close: number;
  volume: number;
}

/** On-balance volume, starting at 0 on the first bar. */
export function obv(bars: readonly Cv[]): number[] {
  const out: number[] = [];
  let total = 0;
  bars.forEach((bar, i) => {
    const prev = bars[i - 1];
    if (prev) {
      if (bar.close > prev.close) total += bar.volume;
      else if (bar.close < prev.close) total -= bar.volume;
    }
    out.push(total);
  });
  return out;
}
