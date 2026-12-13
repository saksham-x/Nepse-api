import { addDays, dayOfWeek } from '../../common/utils/time.js';
import type { Candle, DailyBar, Interval } from './market-data.types.js';

export function bucketStart(date: string, interval: Interval): string {
  switch (interval) {
    case '1d':
      return date;
    case '1w':
      return addDays(date, -dayOfWeek(date));
    case '1mo':
      return `${date.slice(0, 7)}-01`;
  }
}

export const MAX_DAYS_PER_BUCKET: Record<Interval, number> = { '1d': 1, '1w': 7, '1mo': 31 };

export function aggregate(bars: readonly DailyBar[], interval: Interval): Candle[] {
  if (interval === '1d') return [...bars];
  const out: Candle[] = [];
  for (const bar of bars) {
    const time = bucketStart(bar.time, interval);
    const last = out[out.length - 1];
    if (last && last.time === time) {
      last.high = Math.max(last.high, bar.high);
      last.low = Math.min(last.low, bar.low);
      last.close = bar.close;
      last.volume += bar.volume;
      last.provisional ||= bar.provisional;
    } else {
      out.push({ ...bar, time });
    }
  }
  return out;
}
