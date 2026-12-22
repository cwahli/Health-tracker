import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  LIVE_DEBUG_MAX_EVENTS,
  LiveDebugTrace,
  clearLiveDebugTrace,
  exportLiveDebugJson,
  formatLiveDebugEvent,
  liveDebugTrace,
  recordLiveDebug,
  subscribeLiveDebugTrace,
} from './liveDebugTrace.js';

describe('LiveDebugTrace (Contract #934)', () => {
  it('keeps a bounded oldest-to-newest ring of timestamped events', () => {
    const trace = new LiveDebugTrace(3);
    for (let i = 1; i <= 5; i++) {
      trace.record('scan', `ev${i}`, { i }, 1000 + i);
    }
    const events = trace.list();
    expect(events).toHaveLength(3);
    expect(events.map((e) => e.ev)).toEqual(['ev3', 'ev4', 'ev5']);
    expect(events[2]).toMatchObject({
      seq: 5,
      t: 1005,
      iso: new Date(1005).toISOString(),
      cat: 'scan',
      data: { i: 5 },
    });
    expect(trace.recent(2).map((e) => e.ev)).toEqual(['ev4', 'ev5']);
  });

  it('defaults to the 100-event cap and counts categories', () => {
    expect(LIVE_DEBUG_MAX_EVENTS).toBe(100);
    const trace = new LiveDebugTrace();
    for (let i = 0; i < 105; i++) trace.record('voice', 'tick', { i });
    expect(trace.list()).toHaveLength(100);
    expect(trace.list()[0].data).toEqual({ i: 5 });
    trace.record('scan', 'one');
    trace.record('tracker', 'two');
    expect(trace.counts()).toMatchObject({
      scan: 1,
      voice: 98,
      tracker: 1,
      relock: 0,
      gyro: 0,
      inventory: 0,
      system: 0,
    });
  });

  it('notifies subscribers, tolerates throwing listeners, and clears', () => {
    const trace = new LiveDebugTrace(5);
    const bad = vi.fn(() => { throw new Error('boom'); });
    const good = vi.fn();
    const unsub = trace.subscribe(good);
    trace.subscribe(bad);
    trace.record('relock', 'accepted', { confidence: 0.8 });
    expect(good).toHaveBeenCalledTimes(1);
    expect(bad).toHaveBeenCalledTimes(1);
    unsub();
    trace.clear();
    expect(trace.list()).toEqual([]);
    expect(trace.counts().relock).toBe(0);
  });

  it('exports a versioned JSON snapshot with count and events', () => {
    const trace = new LiveDebugTrace(5);
    trace.record('scan', 'trigger', { reason: 'manual' });
    trace.record('voice', 'ready', { model: 'gemini-3.8-live' });
    const exported = JSON.parse(trace.exportJson());
    expect(exported).toMatchObject({
      version: 1,
      maxEvents: 5,
      count: 2,
      counts: { scan: 1, voice: 1 },
    });
    expect(exported.events.map((e: any) => `${e.cat}:${e.ev}`)).toEqual([
      'scan:trigger',
      'voice:ready',
    ]);
    expect(typeof exported.capturedAt).toBe('string');
  });

  it('handles unserializable data without losing the event', () => {
    const trace = new LiveDebugTrace(5);
    const cyclic: any = { a: 1 };
    cyclic.self = cyclic;
    const ev = trace.record('tracker', 'cyclic', cyclic);
    expect(ev.data).toEqual({ unserializable: true });
  });

  it('wires the singleton helpers and formats compact log lines', () => {
    clearLiveDebugTrace();
    const listener = vi.fn();
    const unsub = subscribeLiveDebugTrace(listener);
    recordLiveDebug('scan', 'trigger', { reason: 'initial' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(liveDebugTrace.list()).toHaveLength(1);
    const parsed = JSON.parse(exportLiveDebugJson());
    expect(parsed.events[0].data).toEqual({ reason: 'initial' });
    const line = formatLiveDebugEvent(liveDebugTrace.list()[0]);
    expect(line).toContain('[scan] trigger');
    expect(line).toContain('{"reason":"initial"}');
    unsub();
  });

  beforeEach(() => {
    clearLiveDebugTrace();
  });
});
