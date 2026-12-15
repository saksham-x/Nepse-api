import { round } from '../../common/utils/serialize.js';
import type { Candle } from '../market-data/market-data.types.js';
import { evaluateSignals, type SignalEvaluation, type SignalLabel } from './signals.engine.js';
import type { PriceAction } from './price-adjustments.js';

export interface ScanStock {
  symbol: string;
  name: string | null;
  sector: string | null;
  /** Closed daily candles, oldest first. */
  candles: Candle[];
  /** Bonus/right issues used to back-adjust the candles. */
  actions?: PriceAction[];
}

export interface ScanOptions {
  today: string;
  /** Minimum share of rule weight that must have enough history. */
  minCoverage?: number;
}

export interface LiquidityOptions {
  /** Minimum average daily turnover (close × volume, NPR) over the last 20 sessions. */
  minTurnover: number;
  /** Minimum number of the last 20 market sessions the stock must have traded on. */
  minActiveSessions: number;
}

export type SkipReason = 'INSUFFICIENT_DATA' | 'PRICE_ADJUSTMENT' | 'NOT_TRADED_RECENTLY' | 'LOW_LIQUIDITY' | 'LIMITED_HISTORY';

export interface ScanRow {
  symbol: string;
  name: string | null;
  sector: string | null;
  signal: SignalLabel;
  score: number;
  previousSignal: SignalLabel | null;
  previousScore: number | null;
  /** The label differs from the one the previous session produced. */
  changed: boolean;
  close: number;
  changePercent: number | null;
  avgTurnover: number;
  activeSessions: number;
  counts: SignalEvaluation['counts'];
  /** Names of the rules that agree with the score's direction, heaviest first. */
  reasons: string[];
  /** Bonus/right issues the prices were back-adjusted for. */
  adjustments: { exDate: string; label: string }[];
  /** A price drop NEPSE has no bonus/right issue for, so only the sessions since it were scored. */
  truncated: boolean;
  /** Share of rule weight that had enough history (0–1). */
  coverage: number;
  /** Names of the rules that disagree. */
  against: string[];
}

export interface ScanSkip {
  symbol: string;
  reason: SkipReason;
  detail: string;
}

export interface ScanResult {
  asOf: string | null;
  sessions: string[];
  rows: ScanRow[];
  skipped: ScanSkip[];
}

export const LIQUIDITY_WINDOW = 20;
export const DEFAULT_MIN_COVERAGE = 0.75;

export const SCAN_LISTS = ['buy', 'holdNearBuy', 'hold', 'holdNearSell', 'sell'] as const;
export type ScanList = (typeof SCAN_LISTS)[number];

/** Which list a score falls in: ≥40 buy, 20–39 near buy, −19…19 hold, −39…−20 near sell, ≤−40 sell. */
export function listFor(score: number): ScanList {
  if (score >= 40) return 'buy';
  if (score >= 20) return 'holdNearBuy';
  if (score > -20) return 'hold';
  if (score > -40) return 'holdNearSell';
  return 'sell';
}

const fmtCrore = (npr: number) => `Rs ${(npr / 1e7).toFixed(2)} crore`;

function reasonsFor(e: SignalEvaluation, score: number) {
  const dir = Math.sign(score);
  const usable = e.rules.filter((r) => r.available && r.vote !== 0).sort((a, b) => b.weight - a.weight);
  if (dir === 0) {
    return { reasons: [], against: usable.map((r) => r.name) };
  }
  return {
    reasons: usable.filter((r) => r.vote === dir).map((r) => r.name),
    against: usable.filter((r) => r.vote === -dir).map((r) => r.name),
  };
}

/** Scores every stock and sets aside the ones whose signal can't be computed. Liquidity is applied separately. */
export function scanStocks(stocks: readonly ScanStock[], options: ScanOptions): ScanResult {
  const minCoverage = options.minCoverage ?? DEFAULT_MIN_COVERAGE;

  // The market's own session calendar: the latest dates any stock traded on.
  const allDates = new Set<string>();
  for (const s of stocks) for (const c of s.candles.slice(-LIQUIDITY_WINDOW * 2)) allDates.add(c.time);
  const sessions = [...allDates].sort().slice(-LIQUIDITY_WINDOW);
  const asOf = sessions[sessions.length - 1] ?? null;
  const sessionSet = new Set(sessions);

  const rows: ScanRow[] = [];
  const skipped: ScanSkip[] = [];

  for (const s of stocks) {
    const skip = (reason: SkipReason, detail: string) => skipped.push({ symbol: s.symbol, reason, detail });
    const candles = s.candles;
    const last = candles[candles.length - 1];

    const recent = candles.filter((c) => sessionSet.has(c.time));
    if (!last || last.time !== asOf) {
      skip('NOT_TRADED_RECENTLY', last ? `Last traded ${last.time}` : 'No candles stored');
      continue;
    }

    const now = evaluateSignals(candles, { today: options.today, actions: s.actions });
    if (now.signal === null || now.score === null) {
      const adj = now.warnings.find((w) => w.code === 'PRICE_ADJUSTMENT');
      if (adj) skip('PRICE_ADJUSTMENT', adj.message);
      else skip('INSUFFICIENT_DATA', `Only ${candles.length} sessions of history`);
      continue;
    }
    // After a bonus/right adjustment only the sessions since it are scored; rank the stock if enough rules still have history.
    const adj = now.warnings.find((w) => w.code === 'PRICE_ADJUSTMENT');
    if (now.coverage < minCoverage) {
      if (adj) skip('PRICE_ADJUSTMENT', `${adj.message} Too few sessions since then (${now.barsUsed}).`);
      else skip('LIMITED_HISTORY', `Only ${Math.round(now.coverage * 100)}% of the rules have enough history (${candles.length} sessions)`);
      continue;
    }

    const window = candles.slice(-LIQUIDITY_WINDOW);
    const avgTurnover = window.reduce((t, c) => t + c.close * c.volume, 0) / window.length;

    const prev = evaluateSignals(candles.slice(0, -1), { actions: s.actions });
    // On an ex-date, compare with the adjusted previous close the way NEPSE does.
    const exToday = now.adjustments.find((a) => a.exDate === last.time);
    const rawPrev = candles[candles.length - 2]?.close ?? null;
    const prevClose = rawPrev !== null && exToday ? rawPrev * exToday.factor : rawPrev;
    rows.push({
      symbol: s.symbol,
      name: s.name,
      sector: s.sector,
      signal: now.signal,
      score: now.score,
      previousSignal: prev.signal,
      previousScore: prev.score,
      changed: prev.signal !== null && prev.signal !== now.signal,
      close: last.close,
      changePercent: prevClose ? round(((last.close - prevClose) / prevClose) * 100, 2) : null,
      avgTurnover: Math.round(avgTurnover),
      activeSessions: recent.length,
      counts: now.counts,
      adjustments: now.adjustments.map((a) => ({ exDate: a.exDate, label: a.label })),
      truncated: !!adj,
      coverage: now.coverage,
      ...reasonsFor(now, now.score),
    });
  }

  return { asOf, sessions, rows, skipped };
}

/** Drops stocks that trade too little for their crossovers to mean much. */
export function applyLiquidity(result: ScanResult, options: LiquidityOptions): { rows: ScanRow[]; skipped: ScanSkip[] } {
  const rows: ScanRow[] = [];
  const skipped = [...result.skipped];
  for (const r of result.rows) {
    if (r.activeSessions < options.minActiveSessions) {
      skipped.push({ symbol: r.symbol, reason: 'NOT_TRADED_RECENTLY', detail: `Traded on ${r.activeSessions} of the last ${result.sessions.length} sessions` });
    } else if (r.avgTurnover < options.minTurnover) {
      skipped.push({ symbol: r.symbol, reason: 'LOW_LIQUIDITY', detail: `Average turnover ${fmtCrore(r.avgTurnover)} a day, below ${fmtCrore(options.minTurnover)}` });
    } else {
      rows.push(r);
    }
  }
  return { rows, skipped };
}

/** Splits rows into the five lists, each sorted so the most relevant stock comes first. */
export function rankRows(rows: readonly ScanRow[], limit: number): Record<ScanList, { total: number; items: ScanRow[] }> {
  const byList = Object.fromEntries(SCAN_LISTS.map((l) => [l, [] as ScanRow[]])) as Record<ScanList, ScanRow[]>;
  for (const r of rows) byList[listFor(r.score)].push(r);

  const liquid = (a: ScanRow, b: ScanRow) => b.avgTurnover - a.avgTurnover;
  byList.buy.sort((a, b) => b.score - a.score || liquid(a, b));
  byList.holdNearBuy.sort((a, b) => b.score - a.score || liquid(a, b));
  byList.hold.sort(liquid);
  byList.holdNearSell.sort((a, b) => a.score - b.score || liquid(a, b));
  byList.sell.sort((a, b) => a.score - b.score || liquid(a, b));

  return Object.fromEntries(SCAN_LISTS.map((l) => [l, { total: byList[l].length, items: byList[l].slice(0, limit) }])) as Record<
    ScanList,
    { total: number; items: ScanRow[] }
  >;
}
