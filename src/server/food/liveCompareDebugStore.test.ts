import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LIVE_COMPARE_DEBUG_MAX_PAYLOAD_BYTES,
  LIVE_COMPARE_DEBUG_MAX_SESSIONS,
  acceptLiveCompareDebugTrace,
  getLatestLiveCompareDebugTrace,
  getLiveCompareDebugTrace,
  liveCompareDebugGuard,
  resetLiveCompareDebugStoreForTests,
  stripLiveCompareDebugImages,
} from './liveCompareDebugStore.js';

let tmpDir = '';
let prevDir: string | undefined;

function makeEvents(count: number, payloadLen = 200) {
  return Array.from({ length: count }, (_, i) => ({
    seq: i + 1,
    t: 1000 + i,
    iso: new Date(1000 + i).toISOString(),
    cat: i % 2 === 0 ? 'scan' : 'relock',
    ev: i % 2 === 0 ? 'trigger' : 'low_confidence_rejected',
    data: { i, text: 'x'.repeat(payloadLen) },
  }));
}

describe('liveCompareDebugStore (Contract #934)', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    prevDir = process.env.LIVE_COMPARE_DEBUG_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-debug-'));
    process.env.LIVE_COMPARE_DEBUG_DIR = tmpDir;
    resetLiveCompareDebugStoreForTests();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    resetLiveCompareDebugStoreForTests();
    if (prevDir === undefined) delete process.env.LIVE_COMPARE_DEBUG_DIR;
    else process.env.LIVE_COMPARE_DEBUG_DIR = prevDir;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('strips accidental base64 image blobs and emits a compact sync line', () => {
    const rawBase64 = 'AbC123+/'.repeat(100);
    const dataUrl = `data:image/jpeg;base64,${'B'.repeat(1200)}`;
    const stored = acceptLiveCompareDebugTrace({
      sessionId: 'lc_123_abcd',
      userAgent: 'VitestBrowser/1.0',
      summary: {
        scanCount: 3,
        acceptedRelocks: 2,
        rejectedRelocks: 1,
        lastError: 'pass1_timeout_10000ms',
        lastModel: 'gemini-3.1-flash-lite',
        lastTotalMs: 4321,
      },
      events: [
        {
          seq: 1,
          t: 10,
          iso: '2026-12-23T00:00:00.000Z',
          cat: 'scan',
          ev: 'capture',
          data: {
            image: dataUrl,
            dataUrl,
            preview: `data:image/png;base64,${'C'.repeat(700)}`,
            rawBase64,
            nested: { frame: dataUrl },
          },
        },
      ],
    });
    expect(stored.sessionId).toBe('lc_123_abcd');
    expect(stored.bytes).toBeLessThanOrEqual(LIVE_COMPARE_DEBUG_MAX_PAYLOAD_BYTES);
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain('BBBBBBBB');
    expect(serialized).not.toContain('CCCCCCCC');
    expect(serialized).not.toContain(rawBase64);
    expect(serialized).toContain('[stripped-image]');
    expect(serialized).toContain('[stripped-base64]');
    expect(stripLiveCompareDebugImages({ a: dataUrl })).toEqual({ a: '[stripped-image]' });

    expect(stored.summary).toEqual(expect.objectContaining({
      sessionId: 'lc_123_abcd',
      scanCount: 3,
      acceptedRelocks: 2,
      rejectedRelocks: 1,
      lastError: 'pass1_timeout_10000ms',
      lastModel: 'gemini-3.1-flash-lite',
      lastTotalMs: 4321,
    }));
    const logLine = logSpy.mock.calls
      .map((call: any[]) => String(call[0]))
      .find((line: string) => line.startsWith('[LiveCompareDebug:sync] '));
    expect(logLine).toBeTruthy();
    const parsed = JSON.parse(logLine!.slice('[LiveCompareDebug:sync] '.length));
    expect(parsed).toEqual({
      sessionId: 'lc_123_abcd',
      scanCount: 3,
      acceptedRelocks: 2,
      rejectedRelocks: 1,
      lastError: 'pass1_timeout_10000ms',
      lastModel: 'gemini-3.1-flash-lite',
      lastTotalMs: 4321,
    });
    expect(logLine).not.toContain('\n');
  });

  it('caps the stored payload at 150 KB by dropping oldest events', () => {
    const events = makeEvents(100, 3000);
    const stored = acceptLiveCompareDebugTrace({
      sessionId: 'lc_big_1',
      summary: { scanCount: 100 },
      events,
    });
    expect(stored.bytes).toBeLessThanOrEqual(LIVE_COMPARE_DEBUG_MAX_PAYLOAD_BYTES);
    expect(stored.truncated).toBe(true);
    expect(stored.droppedEvents).toBeGreaterThan(0);
    expect(stored.eventCount).toBe(100);
    expect(stored.events.length).toBeLessThan(100);
    expect(stored.events.length).toBeGreaterThan(0);
    // Newest event is kept while oldest events were dropped.
    const lastSeq = stored.events[stored.events.length - 1].seq;
    expect(lastSeq).toBe(100);
    const disk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'lc_big_1.json'), 'utf8'));
    expect(disk.bytes).toBeLessThanOrEqual(LIVE_COMPARE_DEBUG_MAX_PAYLOAD_BYTES);
    expect(disk.truncated).toBe(true);
  });

  it('keeps latest + recent index and reads by sessionId from memory or disk', () => {
    acceptLiveCompareDebugTrace({
      sessionId: 'lc_1_aaaa',
      summary: { scanCount: 1, lastModel: 'gemini-3.5-flash-lite' },
      events: makeEvents(2),
    });
    acceptLiveCompareDebugTrace({
      sessionId: 'lc_2_bbbb',
      summary: { scanCount: 2, lastModel: 'gemini-3.1-flash-lite', lastError: 'boom' },
      events: makeEvents(4),
    });
    const latest = getLatestLiveCompareDebugTrace();
    expect(latest.latest?.sessionId).toBe('lc_2_bbbb');
    expect(latest.recent.map((r) => r.sessionId)).toEqual(['lc_2_bbbb', 'lc_1_aaaa']);
    expect(latest.recent[0].summary).toEqual(expect.objectContaining({
      scanCount: 2,
      lastModel: 'gemini-3.1-flash-lite',
      lastError: 'boom',
    }));
    expect(getLiveCompareDebugTrace('lc_1_aaaa')?.summary.scanCount).toBe(1);
    expect(getLiveCompareDebugTrace('missing_id')).toBeNull();

    // Cold memory: disk files still serve latest + by-id.
    resetLiveCompareDebugStoreForTests();
    const fromDisk = getLatestLiveCompareDebugTrace();
    expect(fromDisk.latest?.sessionId).toBe('lc_2_bbbb');
    expect(fromDisk.recent).toHaveLength(2);
    expect(getLiveCompareDebugTrace('lc_1_aaaa')?.summary.scanCount).toBe(1);
  });

  it('prunes memory and disk to the last 20 sessions', () => {
    for (let i = 0; i < 25; i++) {
      acceptLiveCompareDebugTrace({
        sessionId: `lc_${i}_sess`,
        summary: { scanCount: i },
        events: [],
      });
    }
    const files = fs.readdirSync(tmpDir).filter((name) => name.endsWith('.json'));
    expect(files).toHaveLength(LIVE_COMPARE_DEBUG_MAX_SESSIONS);
    const latest = getLatestLiveCompareDebugTrace();
    expect(latest.recent).toHaveLength(LIVE_COMPARE_DEBUG_MAX_SESSIONS);
    expect(latest.latest?.sessionId).toBe('lc_24_sess');
    resetLiveCompareDebugStoreForTests();
    expect(getLiveCompareDebugTrace('lc_0_sess')).toBeNull();
    expect(getLiveCompareDebugTrace('lc_24_sess')?.summary.scanCount).toBe(24);
  });

  it('guards debug-trace routes like bugWriteGuard (token / same-origin / loopback)', () => {
    const prevToken = process.env.BUG_API_TOKEN;
    try {
      delete process.env.BUG_API_TOKEN;
      const next = vi.fn();
      const res: any = { status: vi.fn(() => res), json: vi.fn(() => res) };
      liveCompareDebugGuard({ headers: {}, socket: { remoteAddress: '127.0.0.1' } } as any, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      liveCompareDebugGuard({
        headers: { origin: 'https://example.test', host: 'example.test' },
        socket: { remoteAddress: '10.0.0.9' },
      } as any, res, next);
      expect(next).toHaveBeenCalledTimes(2);
      // Remote origin-less request denied when no token is configured.
      const res2: any = { status: vi.fn(() => res2), json: vi.fn(() => res2) };
      const next2 = vi.fn();
      liveCompareDebugGuard({ headers: {}, socket: { remoteAddress: '10.0.0.9' } } as any, res2, next2);
      expect(next2).not.toHaveBeenCalled();
      expect(res2.status).toHaveBeenCalledWith(401);

      process.env.BUG_API_TOKEN = 'secret-token';
      const next3 = vi.fn();
      liveCompareDebugGuard({ headers: { 'x-bug-api-token': 'secret-token' } } as any, res as any, next3);
      expect(next3).toHaveBeenCalledTimes(1);
    } finally {
      if (prevToken === undefined) delete process.env.BUG_API_TOKEN;
      else process.env.BUG_API_TOKEN = prevToken;
    }
  });
});
