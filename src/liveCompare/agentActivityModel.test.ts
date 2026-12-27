import { describe, expect, it } from 'vitest';
import {
  AgentActivityStore,
  formatCostUsd,
  formatDurationMs,
  formatTokens,
} from './agentActivityModel';
import { LiveDebugTrace } from './liveDebugTrace';

describe('AgentActivityStore (#998 PR 5)', () => {
  it('persists calls and totals even after ring-buffer rollover', () => {
    const trace = new LiveDebugTrace(20);
    const store = new AgentActivityStore();

    trace.record('scan', 'trigger', { reason: 'initial' }, 1000);
    trace.record('scan', 'agent_call', {
      callId: 'c1',
      scanId: 's1',
      role: 'vision',
      region: 'whole',
      triggerReason: 'initial',
      provider: 'vercel',
      model: 'deepseek/deepseek-v4.1-flash-1214',
      state: 'running',
      startedAtMs: 1000,
    }, 1000);
    store.ingestEvents(trace.list());

    for (let i = 0; i < 30; i += 1) {
      trace.record('gyro', 'aim', { yaw: i, pitch: 0 }, 1100 + i * 100);
    }
    store.ingestEvents(trace.list());

    trace.record('scan', 'agent_call', {
      callId: 'c1',
      scanId: 's1',
      role: 'vision',
      region: 'whole',
      triggerReason: 'initial',
      provider: 'token-pass',
      model: 'deepseek/deepseek-v4.1-flash-1214',
      state: 'ok',
      startedAtMs: 1000,
      ttftMs: 420,
      totalMs: 1380,
      usage: {
        inputTokens: 296,
        cachedInputTokens: 384,
        outputTokens: 150,
        reasoningTokens: 0,
        totalTokens: 830,
        costUsd: 0.0000135552,
        costSource: 'gateway',
      },
    }, 2380);
    trace.record('tracker', 'fps', {
      fps: 36,
      tracked: true,
      keyframeId: 'kf_1',
      acceptedRelocks: 3,
      rejectedRelocks: 1,
    }, 2400);
    trace.record('inventory', 'sync', { keyframes: 2, activeKeyframeId: 'kf_1' }, 2410);
    store.ingestEvents(trace.list());

    const snap = store.snapshot(2500);
    expect(snap.activeAgents).toBe(0);
    expect(snap.totals.callCount).toBe(1);
    expect(snap.totals.okCount).toBe(1);
    expect(snap.totals.timeoutCount).toBe(0);
    expect(snap.totals.totalCallMs).toBe(1380);
    expect(snap.totals.totalInputTokens).toBe(296);
    expect(snap.totals.totalCachedTokens).toBe(384);
    expect(snap.totals.totalOutputTokens).toBe(150);
    expect(snap.totals.totalCostUsd).toBeCloseTo(0.0000135552, 10);
    expect(snap.totals.hasGatewayCost).toBe(true);
    expect(snap.tracker).toEqual({
      tracked: true,
      keyframeId: 'kf_1',
      keyframeCount: 2,
      fps: 36,
      acceptedRelocks: 3,
      rejectedRelocks: 1,
    });
    expect(snap.calls[0].provider).toBe('token-pass');
    expect(snap.calls[0].ttftMs).toBe(420);
  });

  it('tracks active elapsed, timeouts, and stale-pan aborts', () => {
    const trace = new LiveDebugTrace(50);
    const store = new AgentActivityStore();

    trace.record('scan', 'agent_call', {
      callId: 'c_run',
      scanId: 's2',
      role: 'vision',
      region: 'r0c0',
      triggerReason: 'gyro-shift',
      provider: 'vercel',
      state: 'running',
      startedAtMs: 5000,
    }, 5000);
    store.ingestEvents(trace.list());
    expect(store.snapshot(5750).activeAgents).toBe(1);
    expect(store.snapshot(5750).activeElapsedMs).toBe(750);

    trace.record('scan', 'stale_pan_cancel', { scanId: 's2', reason: 'gyro-shift' }, 6000);
    trace.record('scan', 'timeout', { reason: 'gyro-shift', elapsedMs: 12000 }, 7000);
    store.ingestEvents(trace.list());

    const snap = store.snapshot(7500);
    expect(snap.activeAgents).toBe(0);
    expect(snap.totals.abortedCount).toBe(1);
    expect(snap.totals.timeoutCount).toBe(1);
    expect(snap.totals.callCount).toBe(2);
  });

  it('formats durations, costs, and token counts cleanly', () => {
    expect(formatDurationMs(420)).toBe('420ms');
    expect(formatDurationMs(1380)).toBe('1.38s');
    expect(formatCostUsd(0.0000136)).toBe('$0.000014');
    expect(formatCostUsd(0.0023)).toBe('$0.0023');
    expect(formatTokens({
      inputTokens: 296,
      cachedInputTokens: 384,
      outputTokens: 150,
      reasoningTokens: 0,
      totalTokens: 830,
      costUsd: 0.0000135,
      costSource: 'gateway',
    })).toBe('296+384c/150');
  });
});
