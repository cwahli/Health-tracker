import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  LIVE_COMPARE_SCAN_IDLE_TIMEOUT_MS,
  LIVE_COMPARE_SCAN_TOTAL_TIMEOUT_MS,
  ScanWatchdog,
  isScanTimeoutError,
  raceWithAbort,
  releaseInFlightScanSlot,
} from './scanWatchdog.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('ScanWatchdog — client per-scan abort timeout (Contract #934)', () => {
  it('defaults to a 15s idle/first-item guard and a 25s total deadline', () => {
    expect(LIVE_COMPARE_SCAN_IDLE_TIMEOUT_MS).toBe(15_000);
    expect(LIVE_COMPARE_SCAN_TOTAL_TIMEOUT_MS).toBe(25_000);
    vi.useFakeTimers();
    const wd = new ScanWatchdog();
    expect(wd.idleTimeoutMs).toBe(15_000);
    expect(wd.totalTimeoutMs).toBe(25_000);
    wd.dispose();
  });

  it('aborts a stalled scan (no first chunk/item) on the 15s idle timer and releases its in-flight slot', async () => {
    vi.useFakeTimers();
    const inFlight = { current: 1 };
    const onTimeout = vi.fn();
    const wd = new ScanWatchdog({ onTimeout });
    const stalled = new Promise<never>(() => { /* reader/fetch ignoring abort */ });
    const raced = raceWithAbort(stalled, wd.signal);
    expect(inFlight.current).toBe(1);

    const rejection = expect(raced).rejects.toSatisfy((err: unknown) => isScanTimeoutError(err));
    await vi.advanceTimersByTimeAsync(15_000);
    await rejection;
    expect(wd.signal.aborted).toBe(true);
    expect(wd.timeoutReason).toBe('idle_timeout');
    expect(onTimeout).toHaveBeenCalledWith('idle_timeout', 15_000);
    expect(isScanTimeoutError(wd.signal.reason)).toBe(true);
    expect((wd.signal.reason as any).timeoutMs).toBe(15_000);

    // The overlay releases the slot once from its finally path; the next Rescan
    // sees a free slot instead of being stuck at in-flight > 0.
    const remaining = releaseInFlightScanSlot(inFlight);
    expect(remaining).toBe(0);
    expect(inFlight.current).toBe(0);
  });

  it('touch() resets the idle timer on stream progress while the total 25s timer still fires', async () => {
    vi.useFakeTimers();
    const wd = new ScanWatchdog();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wd.signal.aborted).toBe(false);
    wd.touch();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wd.signal.aborted).toBe(false);
    wd.touch();
    // At 25s total the deadline wins even though idle keeps getting reset.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(wd.signal.aborted).toBe(true);
    expect(wd.timeoutReason).toBe('total_timeout');
    expect((wd.signal.reason as any).timeoutMs).toBe(25_000);
    wd.dispose();
  });

  it('times out a single-call scan whose first item never arrives (single-call 15s guard)', async () => {
    vi.useFakeTimers();
    const wd = new ScanWatchdog({ totalTimeoutMs: 25_000 });
    const pending = raceWithAbort(new Promise<never>(() => {}), wd.signal);
    const rejection = expect(pending).rejects.toSatisfy((err: unknown) => isScanTimeoutError(err));
    await vi.advanceTimersByTimeAsync(15_000);
    await rejection;
    expect(wd.timeoutReason).toBe('idle_timeout');
    wd.dispose();
  });
});
