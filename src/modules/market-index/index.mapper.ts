import { z } from 'zod';
import { round } from '../../common/utils/serialize.js';
import { parseKathmanduDateTime } from '../../common/utils/time.js';
import { indexSummaryItemSchema, indexSummaryResponseSchema, indexGraphResponseSchema, type MarketStatus } from '../ingestion/providers/nepse.types.js';

export const NEPSE_INDEX_ID = 58;

export interface IndexSnapshot {
  name: string;
  value: number;
  previousClose: number | null;
  change: number | null;
  changePercent: number | null;
  high: number | null;
  low: number | null;
  fiftyTwoWeekHigh: number | null;
  fiftyTwoWeekLow: number | null;
  asOf: string;
  marketOpen: boolean;
}

export interface IndexPoint {
  time: number;
  value: number;
}

const positive = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const finite = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function mapIndexSummary(data: unknown, marketStatus: MarketStatus, fetchedAt: Date): IndexSnapshot | null {
  const list = indexSummaryResponseSchema.safeParse(data);
  if (!list.success) return null;

  const items = list.data.flatMap((raw) => {
    const parsed = indexSummaryItemSchema.safeParse(raw);
    return parsed.success ? [parsed.data] : [];
  });
  const item = items.find((i) => i.id === NEPSE_INDEX_ID) ?? items.find((i) => /^nepse\s+index$/i.test(i.index.trim()));
  if (!item) return null;

  const value = positive(item.currentValue) ?? positive(item.close);
  if (value === null) return null;

  const previousClose = positive(item.previousClose);
  const change = finite(item.change) ?? (previousClose !== null ? round(value - previousClose, 2) : null);
  const changePercent = finite(item.perChange) ?? (change !== null && previousClose ? round((change / previousClose) * 100, 2) : null);
  const generated = item.generatedTime ? parseKathmanduDateTime(item.generatedTime) : null;

  return {
    name: item.index.trim(),
    value,
    previousClose,
    change,
    changePercent,
    high: positive(item.high),
    low: positive(item.low),
    fiftyTwoWeekHigh: positive(item.fiftyTwoWeekHigh),
    fiftyTwoWeekLow: positive(item.fiftyTwoWeekLow),
    asOf: (generated ?? fetchedAt).toISOString(),
    marketOpen: marketStatus.isOpen,
  };
}

function toPoint(raw: unknown): IndexPoint | null {
  let t: unknown;
  let v: unknown;
  if (Array.isArray(raw)) [t, v] = raw;
  else if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    t = o.time ?? o.x;
    v = o.value ?? o.y;
  }
  if (typeof t !== 'number' || typeof v !== 'number' || !Number.isFinite(t) || !(v > 0)) return null;
  return { time: Math.floor(t > 1e12 ? t / 1000 : t), value: v };
}

export function mapIndexGraph(data: unknown): IndexPoint[] {
  const list = indexGraphResponseSchema.safeParse(data);
  if (!list.success) return [];
  return mergePoints([], list.data.flatMap((raw) => toPoint(raw) ?? []));
}

export function mergePoints(existing: readonly IndexPoint[], incoming: readonly IndexPoint[]): IndexPoint[] {
  const byTime = new Map<number, IndexPoint>();
  for (const p of existing) byTime.set(p.time, p);
  for (const p of incoming) byTime.set(p.time, p);
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

export interface IndexDailyCandle {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Shares traded across the market that session. */
  volume: number | null;
  /** Rupee turnover across the market that session. */
  turnover: number | null;
}

const historyRowSchema = z.object({
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  closingIndex: z.number().nullish(),
  openIndex: z.number().nullish(),
  highIndex: z.number().nullish(),
  lowIndex: z.number().nullish(),
  turnoverValue: z.number().nullish(),
  turnoverVolume: z.number().nullish(),
});

const historyResponseSchema = z.object({ content: z.array(z.unknown()) });

/**
 * Maps NEPSE's daily index history to candles, oldest first. Rows without a closing value (today's
 * session while it is still trading) are dropped; missing open/high/low fall back to the close.
 */
export function mapIndexHistory(data: unknown): IndexDailyCandle[] {
  const parsed = historyResponseSchema.safeParse(data);
  if (!parsed.success) return [];
  const byDate = new Map<string, IndexDailyCandle>();
  for (const raw of parsed.data.content) {
    const row = historyRowSchema.safeParse(raw);
    if (!row.success) continue;
    const r = row.data;
    const close = positive(r.closingIndex);
    if (close === null) continue;
    const open = positive(r.openIndex) ?? close;
    byDate.set(r.businessDate, {
      time: r.businessDate,
      open,
      high: Math.max(positive(r.highIndex) ?? close, open, close),
      low: Math.min(positive(r.lowIndex) ?? close, open, close),
      close,
      volume: positive(r.turnoverVolume),
      turnover: positive(r.turnoverValue),
    });
  }
  return [...byDate.values()].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
}
