export const INTERVALS = ['1d', '1w', '1mo'] as const;
export type Interval = (typeof INTERVALS)[number];

export interface DailyBar {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  provisional: boolean;
}

export type Candle = DailyBar;

export interface LinePoint {
  time: string;
  value: number;
}

export type DataStatus = 'OK' | 'NO_DATA_IN_RANGE' | 'NO_DATA';

export interface CandlePage {
  candles: Candle[];
  hasMore: boolean;
  nextBefore: string | null;
}
