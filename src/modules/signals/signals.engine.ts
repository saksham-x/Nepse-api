import { round } from '../../common/utils/serialize.js';
import { addDays } from '../../common/utils/time.js';
import { atr } from '../indicators/calculations/atr.js';
import { bollinger } from '../indicators/calculations/bollinger.js';
import { ema } from '../indicators/calculations/ema.js';
import { macd } from '../indicators/calculations/macd.js';
import { obv } from '../indicators/calculations/obv.js';
import { rsi } from '../indicators/calculations/rsi.js';
import { sma } from '../indicators/calculations/sma.js';
import { stochastic } from '../indicators/calculations/stochastic.js';
import type { Candle } from '../market-data/market-data.types.js';
import { adjustForCorporateActions, type AppliedAdjustment, type PriceAction } from './price-adjustments.js';

export type SignalLabel = 'STRONG_BUY' | 'BUY' | 'HOLD' | 'SELL' | 'STRONG_SELL';
export type Vote = -1 | 0 | 1;
export type RuleGroup = 'trend' | 'momentum' | 'confirmation';

export interface RuleResult {
  id: string;
  name: string;
  group: RuleGroup;
  weight: number;
  available: boolean;
  vote: Vote;
  note: string;
}

export type WarningCode = 'INSUFFICIENT_DATA' | 'LIMITED_HISTORY' | 'PRICE_ADJUSTMENT' | 'THIN_TRADING' | 'STALE_DATA';

export interface SignalWarning {
  code: WarningCode;
  message: string;
}

export interface SignalEvaluation {
  signal: SignalLabel | null;
  score: number | null;
  asOf: string | null;
  close: number | null;
  /** Share of the total rule weight that had enough history to vote (0–1). */
  coverage: number;
  barsUsed: number;
  counts: { bullish: number; neutral: number; bearish: number; unavailable: number };
  rules: RuleResult[];
  levels: { atr14: number; atrPercent: number; stopLoss: number } | null;
  /** Bonus/right issues the prices were back-adjusted for, oldest first. */
  adjustments: AppliedAdjustment[];
  warnings: SignalWarning[];
}

export const GROUP_WEIGHT: Record<RuleGroup, number> = { trend: 2, momentum: 1, confirmation: 0.5 };

/** MACD(12, 26, 9) needs 34 sessions; below that most rules are silent and a verdict means little. */
export const MIN_BARS = 35;
/** Bigger than NEPSE's 10% daily circuit: a drop like this is almost always a bonus/right adjustment. */
export const ADJUSTMENT_GAP_RATIO = 0.895;
/** How far back an adjustment gap still distorts the rules (SMA 200 and the 52-week range). */
export const ADJUSTMENT_LOOKBACK = 260;
export const VOLUME_SURGE = 1.5;
const STALE_AFTER_DAYS = 10;
const THIN_TRADING_SPAN_DAYS = 45;

export function labelFor(score: number): SignalLabel {
  if (score >= 70) return 'STRONG_BUY';
  if (score >= 40) return 'BUY';
  if (score <= -70) return 'STRONG_SELL';
  if (score <= -40) return 'SELL';
  return 'HOLD';
}

const sign = (x: number): Vote => (x > 0 ? 1 : x < 0 ? -1 : 0);
const fmt = (x: number, d = 2) => x.toFixed(d);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/**
 * Index of the most recent bar that opened > 10.5% below the previous close, if within the lookback. An adjustment
 * shows in the open (trading starts from NEPSE's new base price); a session that only closes that low is a real sell-off.
 */
export function findAdjustmentGap(candles: readonly Candle[]): number | null {
  const stop = Math.max(1, candles.length - ADJUSTMENT_LOOKBACK);
  for (let i = candles.length - 1; i >= stop; i--) {
    const prev = (candles[i - 1] as Candle).close;
    const c = candles[i] as Candle;
    if (prev > 0 && c.open < prev * ADJUSTMENT_GAP_RATIO) return i;
  }
  return null;
}

/** Bars since the most recent sign change of `diff` (looking back at most `within` bars), or null. */
function barsSinceCross(diff: readonly (number | null)[], within: number): number | null {
  const n = diff.length - 1;
  for (let i = n; i > 0 && n - i < within; i--) {
    const a = diff[i];
    const b = diff[i - 1];
    if (a === null || a === undefined || b === null || b === undefined) return null;
    if (sign(a) !== sign(b) && sign(a) !== 0) return n - i;
  }
  return null;
}

const ago = (bars: number) => (bars === 0 ? 'today' : bars === 1 ? '1 session ago' : `${bars} sessions ago`);

type RuleDef = Omit<RuleResult, 'weight' | 'available' | 'vote' | 'note'> & { evaluate: () => { vote: Vote; note: string } | string };

function buildRules(s: readonly Candle[]): RuleDef[] {
  const n = s.length - 1;
  const last = s[n] as Candle;
  const closes = s.map((c) => c.close);
  const volumes = s.map((c) => c.volume);
  const at = <T,>(arr: readonly (T | null)[], i = n): T | null => (i >= 0 ? (arr[i] ?? null) : null);

  const sma50 = sma(closes, 50);
  const sma200 = sma(closes, 200);

  return [
    {
      id: 'trend_sma',
      name: 'Price vs SMA 50 / 200',
      group: 'trend',
      evaluate: () => {
        const m50 = at(sma50);
        if (m50 === null) return 'Needs 50 sessions';
        const m200 = at(sma200);
        const c = last.close;
        if (m200 === null) {
          const v = sign(c - m50);
          return { vote: v, note: `Close ${fmt(c)} is ${v >= 0 ? 'above' : 'below'} SMA 50 (${fmt(m50)}); SMA 200 needs 200 sessions` };
        }
        if (c > m50 && c > m200) return { vote: 1, note: `Close ${fmt(c)} is above SMA 50 (${fmt(m50)}) and SMA 200 (${fmt(m200)})` };
        if (c < m50 && c < m200) return { vote: -1, note: `Close ${fmt(c)} is below SMA 50 (${fmt(m50)}) and SMA 200 (${fmt(m200)})` };
        return { vote: 0, note: `Close ${fmt(c)} is between SMA 50 (${fmt(m50)}) and SMA 200 (${fmt(m200)})` };
      },
    },
    {
      id: 'ma_cross',
      name: 'SMA 50 / 200 cross',
      group: 'trend',
      evaluate: () => {
        const m50 = at(sma50);
        const m200 = at(sma200);
        if (m50 === null || m200 === null) return 'Needs 200 sessions';
        const diff = sma50.map((v, i) => (v === null || sma200[i] === null ? null : v - (sma200[i] as number)));
        const v = sign(m50 - m200);
        const since = barsSinceCross(diff, 20);
        const what = v >= 0 ? 'Golden cross' : 'Death cross';
        const note = since !== null ? `${what} ${ago(since)}` : `SMA 50 is ${v >= 0 ? 'above' : 'below'} SMA 200`;
        return { vote: v, note };
      },
    },
    {
      id: 'ema_cross',
      name: 'EMA 9 / 21',
      group: 'trend',
      evaluate: () => {
        const e9 = ema(closes, 9);
        const e21 = ema(closes, 21);
        const a = at(e9);
        const b = at(e21);
        if (a === null || b === null) return 'Needs 21 sessions';
        const v = sign(a - b);
        const since = barsSinceCross(e9.map((x, i) => (x === null || e21[i] === null ? null : x - (e21[i] as number))), 5);
        const base = `EMA 9 (${fmt(a)}) is ${v >= 0 ? 'above' : 'below'} EMA 21 (${fmt(b)})`;
        return { vote: v, note: since !== null ? `${base}, crossed ${ago(since)}` : base };
      },
    },
    {
      id: 'rsi',
      name: 'RSI 14',
      group: 'momentum',
      evaluate: () => {
        const r = rsi(closes, 14);
        const now = at(r);
        if (now === null) return 'Needs 15 sessions';
        const recent = [at(r, n - 1), at(r, n - 2), at(r, n - 3)].filter((x): x is number => x !== null);
        if (now < 30) return { vote: 1, note: `RSI ${fmt(now, 1)}: oversold (below 30)` };
        if (now > 70) return { vote: -1, note: `RSI ${fmt(now, 1)}: overbought (above 70)` };
        if (recent.some((x) => x < 30)) return { vote: 1, note: `RSI ${fmt(now, 1)}: rising back out of oversold` };
        if (recent.some((x) => x > 70)) return { vote: -1, note: `RSI ${fmt(now, 1)}: falling back out of overbought` };
        return { vote: 0, note: `RSI ${fmt(now, 1)}: neutral (30–70)` };
      },
    },
    {
      id: 'macd',
      name: 'MACD 12 / 26 / 9',
      group: 'momentum',
      evaluate: () => {
        const m = macd(closes, 12, 26, 9);
        const now = at(m);
        if (now === null) return 'Needs 34 sessions';
        const v = sign(now.histogram);
        const since = barsSinceCross(m.map((p) => (p === null ? null : p.histogram)), 3);
        const side = v >= 0 ? 'above' : 'below';
        const base = `MACD ${fmt(now.macd)} is ${side} its signal line ${fmt(now.signal)}`;
        return { vote: v, note: since !== null ? `${base}, crossed ${ago(since)}` : base };
      },
    },
    {
      id: 'stochastic',
      name: 'Stochastic 14 / 3',
      group: 'momentum',
      evaluate: () => {
        const now = at(stochastic(s, 14, 3));
        if (now === null) return 'Needs 16 sessions';
        const kd = `%K ${fmt(now.k, 1)}, %D ${fmt(now.d, 1)}`;
        if (now.k < 20 && now.k > now.d) return { vote: 1, note: `${kd}: oversold and turning up` };
        if (now.k > 80 && now.k < now.d) return { vote: -1, note: `${kd}: overbought and turning down` };
        if (now.k < 20) return { vote: 0, note: `${kd}: oversold, not turned up yet` };
        if (now.k > 80) return { vote: 0, note: `${kd}: overbought, not turned down yet` };
        return { vote: 0, note: `${kd}: neutral` };
      },
    },
    {
      id: 'bollinger',
      name: 'Bollinger Bands 20 / 2',
      group: 'confirmation',
      evaluate: () => {
        const b = at(bollinger(closes, 20, 2));
        if (b === null) return 'Needs 20 sessions';
        const c = last.close;
        const width = b.upper - b.lower;
        const pctB = width > 0 ? ((c - b.lower) / width) * 100 : 50;
        if (c <= b.lower) return { vote: 1, note: `Close ${fmt(c)} is at or below the lower band (${fmt(b.lower)})` };
        if (c >= b.upper) return { vote: -1, note: `Close ${fmt(c)} is at or above the upper band (${fmt(b.upper)})` };
        return { vote: 0, note: `Close is inside the bands (${fmt(pctB, 0)}% of the way from lower to upper)` };
      },
    },
    {
      id: 'volume',
      name: 'Volume vs 20-day average',
      group: 'confirmation',
      evaluate: () => {
        if (n < 20) return 'Needs 21 sessions';
        let sum = 0;
        for (let i = n - 20; i < n; i++) sum += volumes[i] as number;
        const avg = sum / 20;
        if (avg <= 0) return 'No volume in the last 20 sessions';
        const ratio = last.volume / avg;
        const prev = (s[n - 1] as Candle).close;
        const dir = sign(last.close - prev);
        if (ratio >= VOLUME_SURGE && dir !== 0) {
          return { vote: dir, note: `${fmt(ratio, 1)}× average volume on a ${dir > 0 ? 'rising' : 'falling'} day` };
        }
        return { vote: 0, note: `${fmt(ratio, 1)}× average volume: no surge` };
      },
    },
    {
      id: 'obv',
      name: 'On-balance volume',
      group: 'confirmation',
      evaluate: () => {
        const o = obv(s);
        const avg = at(sma(o, 20));
        if (avg === null) return 'Needs 20 sessions';
        const v = sign((o[n] as number) - avg);
        const note = v > 0 ? 'OBV is above its 20-day average: buyers accumulating' : v < 0 ? 'OBV is below its 20-day average: sellers distributing' : 'OBV is flat';
        return { vote: v, note };
      },
    },
    {
      id: 'range_52w',
      name: '52-week range',
      group: 'confirmation',
      evaluate: () => {
        const since = addDays(last.time, -365);
        const first = s[0] as Candle;
        if (daysBetween(first.time, last.time) < 330) return 'Needs about a year of history';
        let hi = -Infinity;
        let lo = Infinity;
        for (let i = 0; i < n; i++) {
          const c = s[i] as Candle;
          if (c.time < since) continue;
          if (c.high > hi) hi = c.high;
          if (c.low < lo) lo = c.low;
        }
        if (!Number.isFinite(hi)) return 'Needs about a year of history';
        let avgVol = 0;
        const from = Math.max(0, n - 20);
        for (let i = from; i < n; i++) avgVol += (volumes[i] as number) / (n - from);
        const strong = avgVol > 0 && last.volume / avgVol >= VOLUME_SURGE;
        const c = last.close;
        if (c > hi) return strong ? { vote: 1, note: `Breakout above the 52-week high (${fmt(hi)}) on strong volume` } : { vote: 0, note: `New 52-week high (above ${fmt(hi)}) but on weak volume` };
        if (c < lo) return { vote: -1, note: `Broke below the 52-week low (${fmt(lo)})` };
        const pos = hi > lo ? ((c - lo) / (hi - lo)) * 100 : 50;
        return { vote: 0, note: `Inside the 52-week range ${fmt(lo)}–${fmt(hi)} (${fmt(pos, 0)}% from the low)` };
      },
    },
  ];
}

const TOTAL_WEIGHT = 3 * GROUP_WEIGHT.trend + 3 * GROUP_WEIGHT.momentum + 4 * GROUP_WEIGHT.confirmation;

/**
 * Scores the technical rules on closed daily candles (oldest first). Each rule votes +1 / 0 / −1, votes are
 * weighted by group, and the weighted sum is scaled to −100…+100 over the rules that had enough history.
 */
export function evaluateSignals(raw: readonly Candle[], options: { today?: string; actions?: readonly PriceAction[] } = {}): SignalEvaluation {
  const warnings: SignalWarning[] = [];
  const adjusted = options.actions?.length ? adjustForCorporateActions(raw, options.actions) : null;
  const candles: readonly Candle[] = adjusted ? adjusted.candles : raw;
  const adjustments = adjusted?.applied ?? [];
  let series = candles;

  const gap = findAdjustmentGap(candles);
  if (gap !== null) {
    const g = candles[gap] as Candle;
    const prev = (candles[gap - 1] as Candle).close;
    const drop = (1 - g.open / prev) * 100;
    warnings.push({
      code: 'PRICE_ADJUSTMENT',
      message: `Price opened ${fmt(drop, 1)}% lower on ${g.time}, more than the 10% daily limit allows. NEPSE lists no matching bonus or right issue, so only sessions from ${g.time} onward are used.`,
    });
    series = candles.slice(gap);
  }

  const last = series[series.length - 1];
  const empty = { bullish: 0, neutral: 0, bearish: 0, unavailable: 0 };

  if (!last || series.length < MIN_BARS) {
    warnings.unshift({ code: 'INSUFFICIENT_DATA', message: `Needs at least ${MIN_BARS} closed sessions; only ${series.length} available.` });
    return { signal: null, score: null, asOf: last?.time ?? null, close: last?.close ?? null, coverage: 0, barsUsed: series.length, counts: empty, rules: [], levels: null, adjustments, warnings };
  }

  const rules: RuleResult[] = buildRules(series).map(({ evaluate, ...def }) => {
    const weight = GROUP_WEIGHT[def.group];
    const r = evaluate();
    return typeof r === 'string' ? { ...def, weight, available: false, vote: 0, note: r } : { ...def, weight, available: true, ...r };
  });

  const usable = rules.filter((r) => r.available);
  const weightUsed = usable.reduce((t, r) => t + r.weight, 0);
  const weightedVotes = usable.reduce((t, r) => t + r.vote * r.weight, 0);
  const score = weightUsed > 0 ? Math.round((weightedVotes / weightUsed) * 100) : 0;
  const coverage = round(weightUsed / TOTAL_WEIGHT, 2);

  if (coverage < 1) {
    warnings.push({ code: 'LIMITED_HISTORY', message: `${rules.length - usable.length} of ${rules.length} rules lack enough history and were skipped.` });
  }

  const n = series.length - 1;
  if (n >= 19 && daysBetween((series[n - 19] as Candle).time, last.time) > THIN_TRADING_SPAN_DAYS) {
    warnings.push({ code: 'THIN_TRADING', message: 'Traded on few days recently; crossovers can be unreliable.' });
  }
  if (options.today && daysBetween(last.time, options.today) > STALE_AFTER_DAYS) {
    warnings.push({ code: 'STALE_DATA', message: `Last closed session is ${last.time}; the signal may be out of date.` });
  }

  const a = atr(series, 14)[n] ?? null;
  const levels = a === null ? null : { atr14: round(a, 2), atrPercent: round((a / last.close) * 100, 2), stopLoss: round(last.close - 2 * a, 2) };

  return {
    signal: labelFor(score),
    score,
    asOf: last.time,
    close: last.close,
    coverage,
    barsUsed: series.length,
    counts: {
      bullish: usable.filter((r) => r.vote > 0).length,
      neutral: usable.filter((r) => r.vote === 0).length,
      bearish: usable.filter((r) => r.vote < 0).length,
      unavailable: rules.length - usable.length,
    },
    rules,
    levels,
    adjustments,
    warnings,
  };
}
