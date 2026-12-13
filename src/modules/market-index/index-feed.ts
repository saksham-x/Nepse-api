import type { Logger } from '../../config/logger.js';
import { createPollLoop } from '../../common/utils/poll-loop.js';
import { kathmanduDate } from '../../common/utils/time.js';
import { ProviderError } from '../ingestion/providers/provider-error.js';
import type { MarketStatus } from '../ingestion/providers/nepse.types.js';
import { mapIndexGraph, mapIndexSummary, mergePoints, NEPSE_INDEX_ID, type IndexPoint, type IndexSnapshot } from './index.mapper.js';

type ProviderCall = () => Promise<{ data: unknown; marketStatus: MarketStatus }>;

export interface IndexFeedDeps {
  getSummary: ProviderCall;
  getGraph: ProviderCall;
  hasSubscribers: () => boolean;
  publish: (update: IndexUpdate) => void;
  logger: Logger;
  now: () => Date;
  config: {
    openIntervalMs: number;
    closedIntervalMs: number;
    graphRetryMs: number;
  };
}

export interface IndexUpdate {
  snapshot: IndexSnapshot;
  point: IndexPoint | null;
}

export interface IndexState {
  snapshot: IndexSnapshot | null;
  points: IndexPoint[];
}

const MAX_POINTS = 10_000;

export function createIndexFeed(deps: IndexFeedDeps) {
  const log = deps.logger.child({ module: 'index-feed' });
  let snapshot: IndexSnapshot | null = null;
  let points: IndexPoint[] = [];
  let sessionDate: string | null = null;
  let graphLoadedFor: string | null = null;
  let graphFailedAt = 0;
  let inFlight: Promise<number> | null = null;
  let healthy = false;

  async function backfill(date: string): Promise<void> {
    if (graphLoadedFor === date || deps.now().getTime() - graphFailedAt < deps.config.graphRetryMs) return;
    try {
      const { data } = await deps.getGraph();
      const fetched = mapIndexGraph(data).filter((p) => kathmanduDate(new Date(p.time * 1000)) === date);
      if (fetched.length === 0) throw new ProviderError('invalid_response', 'intraday graph had no usable points for the session');
      points = mergePoints(fetched, points);
      graphLoadedFor = date;
      log.debug({ points: fetched.length }, 'intraday index backfilled');
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      graphFailedAt = deps.now().getTime();
      log.warn({ kind: err.kind, message: err.message }, 'intraday index graph unavailable; building the series from polls');
    }
  }

  async function poll(): Promise<number> {
    const fetchedAt = deps.now();
    let mapped: IndexSnapshot | null;
    let raw: unknown;
    try {
      const { data, marketStatus } = await deps.getSummary();
      raw = data;
      mapped = mapIndexSummary(data, marketStatus, fetchedAt);
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      log.warn({ kind: err.kind, message: err.message }, 'index summary fetch failed');
      healthy = false;
      return deps.config.openIntervalMs;
    }
    if (!mapped) {
      log.warn({ sample: JSON.stringify(raw)?.slice(0, 500) }, 'index summary had no usable NEPSE Index entry');
      healthy = false;
      return deps.config.openIntervalMs;
    }

    const date = kathmanduDate(new Date(mapped.asOf));
    if (date !== sessionDate) {
      sessionDate = date;
      points = [];
    }
    await backfill(date);

    let point: IndexPoint | null = null;
    const last = points[points.length - 1];
    if (mapped.marketOpen || !last) {
      const time = Math.max(Math.floor(fetchedAt.getTime() / 1000), (last?.time ?? 0) + 1);
      point = { time, value: mapped.value };
      points.push(point);
      if (points.length > MAX_POINTS) points = points.slice(-MAX_POINTS);
    }

    const changed = JSON.stringify({ ...snapshot, asOf: null }) !== JSON.stringify({ ...mapped, asOf: null });
    snapshot = mapped;
    if (!healthy) {
      healthy = true;
      log.info({ value: mapped.value, marketOpen: mapped.marketOpen, points: points.length }, 'NEPSE index feed is live');
    }
    if (point || changed) deps.publish({ snapshot: mapped, point });
    return mapped.marketOpen ? deps.config.openIntervalMs : deps.config.closedIntervalMs;
  }

  function refresh(): Promise<number> {
    inFlight ??= poll().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  async function tick(): Promise<number> {
    if (!deps.hasSubscribers()) return deps.config.openIntervalMs;
    return refresh();
  }

  const loop = createPollLoop(tick, (err) => {
    log.error({ err }, 'index feed tick failed');
    return deps.config.openIntervalMs;
  });

  return {
    start: loop.start,
    stop: loop.stop,
    tick,
    refresh,
    state: (): IndexState => ({ snapshot, points: [...points] }),
  };
}

export type IndexFeed = ReturnType<typeof createIndexFeed>;
