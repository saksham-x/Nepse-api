import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/config/logger.js';
import { IngestionLockedError, type IngestionSummary } from '../../src/modules/ingestion/ingestion.service.js';
import { createSyncScheduler, validateCronExpressions } from '../../src/modules/ingestion/sync-scheduler.js';

const summary = (status = 'SUCCEEDED') => ({ runId: 1, status }) as unknown as IngestionSummary;
const TZ = 'Asia/Kathmandu'; // UTC+05:45

describe('sync scheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Tuesday 2026-12-01 10:58 in Kathmandu.
    vi.setSystemTime(new Date('2026-12-01T05:13:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('reads expressions in the configured timezone and reports the earliest next run', async () => {
    const s = createSyncScheduler({ expressions: ['15 15 * * 0-4', '0 11 * * 0-4'], timezone: TZ, run: vi.fn(), logger });
    s.start();
    expect(s.status().nextRunAt).toBe('2026-12-01T05:15:00.000Z'); // 11:00 NPT
    await s.stop();
    expect(s.status().enabled).toBe(false);
  });

  it('runs a sync when the schedule fires and records the outcome', async () => {
    const run = vi.fn(async () => summary('PARTIAL'));
    const s = createSyncScheduler({ expressions: ['0 11 * * 0-4'], timezone: TZ, run, logger });
    s.start();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(s.status().lastRun?.outcome).toBe('PARTIAL');
    expect(s.status().nextRunAt).toBe('2026-12-02T05:15:00.000Z');
    await s.stop();
  });

  it('skips a fire while the previous run is still going', async () => {
    let finish!: () => void;
    const run = vi.fn(() => new Promise<IngestionSummary>((resolve) => (finish = () => resolve(summary()))));
    const s = createSyncScheduler({ expressions: ['* * * * *'], timezone: TZ, run, logger });
    s.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.status().running).toBe(true);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    finish();
    await s.stop();
  });

  it('treats a held ingestion lock as a skip and a thrown error as a failure, and keeps scheduling', async () => {
    const run = vi
      .fn<(signal: AbortSignal) => Promise<IngestionSummary>>()
      .mockRejectedValueOnce(new IngestionLockedError())
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(summary());
    const s = createSyncScheduler({ expressions: ['* * * * *'], timezone: TZ, run, logger });
    s.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.status().lastRun?.outcome).toBe('SKIPPED_LOCKED');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.status().lastRun?.outcome).toBe('FAILED');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.status().lastRun?.outcome).toBe('SUCCEEDED');
    await s.stop();
  });

  it('runNow syncs immediately, and stop() aborts the signal passed to a running sync', async () => {
    let seen: AbortSignal | undefined;
    const run = vi.fn(async (signal: AbortSignal) => {
      seen = signal;
      return summary();
    });
    const s = createSyncScheduler({ expressions: ['0 11 * * 0-4'], timezone: TZ, run, logger });
    s.start();
    await s.runNow();
    expect(run).toHaveBeenCalledTimes(1);
    await s.stop();
    expect(seen?.aborted).toBe(true);
  });

  it('rejects invalid expressions with the expression in the message', () => {
    expect(() => validateCronExpressions(['*/5 11-14 * * 0-4', 'not a cron'], TZ)).toThrow(/not a cron/);
    expect(() => validateCronExpressions(['*/5 11-14 * * 0-4'], TZ)).not.toThrow();
  });
});
