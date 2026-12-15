import { describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/config/logger.js';
import { ProviderError } from '../../src/modules/ingestion/providers/provider-error.js';
import { createIndexHistory } from '../../src/modules/market-index/index-history.js';
import { mapIndexHistory } from '../../src/modules/market-index/index.mapper.js';

const row = (businessDate: string, closingIndex: number, extra: Record<string, unknown> = {}) => ({
  id: 1,
  businessDate,
  exchangeIndexId: 58,
  closingIndex,
  openIndex: closingIndex - 5,
  highIndex: closingIndex + 10,
  lowIndex: closingIndex - 10,
  turnoverValue: 3e9,
  turnoverVolume: 8e6,
  ...extra,
});

const payload = (...rows: unknown[]) => ({ content: rows, totalElements: rows.length, last: true });

describe('mapIndexHistory', () => {
  it('returns sessions oldest first and drops the unfinished session (close 0)', () => {
    const out = mapIndexHistory(payload(row('2026-12-15', 0), row('2026-12-14', 2577.29), row('2026-12-11', 2591.5)));
    expect(out.map((c) => c.time)).toEqual(['2026-12-11', '2026-12-14']);
    expect(out[1]).toEqual({ time: '2026-12-14', open: 2572.29, high: 2587.29, low: 2567.29, close: 2577.29, volume: 8e6, turnover: 3e9 });
  });

  it('falls back to the close for missing open/high/low and keeps high/low consistent', () => {
    const [c] = mapIndexHistory(payload(row('2026-01-05', 2000, { openIndex: 0, highIndex: null, lowIndex: 1990 })));
    expect(c).toMatchObject({ open: 2000, high: 2000, low: 1990, close: 2000 });
  });

  it('skips malformed rows and rejects unusable payloads', () => {
    expect(mapIndexHistory(payload({ businessDate: 'yesterday', closingIndex: 1 }, row('2026-01-05', 2000)))).toHaveLength(1);
    expect(mapIndexHistory([1, 2, 3])).toEqual([]);
  });
});

describe('index history cache', () => {
  const setup = () => {
    let now = new Date('2026-12-15T06:00:00Z');
    const fetchHistory = vi.fn(async () => ({ data: payload(row('2026-12-14', 2577.29)) }));
    const h = createIndexHistory({ fetchHistory, now: () => now, logger, ttlMs: 60_000 });
    return { h, fetchHistory, advance: (ms: number) => (now = new Date(now.getTime() + ms)) };
  };

  it('fetches once within the TTL and again after it', async () => {
    const { h, fetchHistory, advance } = setup();
    await Promise.all([h.get(), h.get()]);
    await h.get();
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    advance(61_000);
    await h.get();
    expect(fetchHistory).toHaveBeenCalledTimes(2);
  });

  it('serves the last good history marked stale when NEPSE fails', async () => {
    const { h, fetchHistory, advance } = setup();
    await h.get();
    advance(61_000);
    fetchHistory.mockRejectedValueOnce(new ProviderError('timeout', 'timed out'));
    const r = await h.get();
    expect(r.stale).toBe(true);
    expect(r.candles).toHaveLength(1);
  });

  it('throws an API error when NEPSE fails and nothing is cached', async () => {
    const { h, fetchHistory } = setup();
    fetchHistory.mockRejectedValueOnce(new ProviderError('timeout', 'timed out'));
    await expect(h.get()).rejects.toMatchObject({ code: 'UPSTREAM_TIMEOUT' });
  });
});
