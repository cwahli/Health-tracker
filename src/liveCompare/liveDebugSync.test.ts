import { describe, it, expect } from 'vitest';
import {
  LIVE_COMPARE_DEBUG_SYNC_DEBOUNCE_MS,
  buildLiveCompareDebugPayload,
  createLiveCompareSessionId,
  formatDebugSyncClock,
  shortLiveCompareSessionId,
} from './liveDebugSync.js';

describe('liveDebugSync — auto-shared debug trace payload (Contract #934)', () => {
  it('creates a stable lc_<timestamp>_<rand> session id per open', () => {
    const id = createLiveCompareSessionId(1766400000000);
    expect(id).toMatch(/^lc_1766400000000_[a-z0-9]{6}$/);
    expect(createLiveCompareSessionId(1766400000000)).not.toBe(id);
    expect(LIVE_COMPARE_DEBUG_SYNC_DEBOUNCE_MS).toBe(4000);
    expect(shortLiveCompareSessionId('lc_1766400000000_abcdef')).toBe('lc_1766400000000_abcdef');
    expect(shortLiveCompareSessionId('lc_1766400000000_abcdefghijklmnop')).toHaveLength(25);
    expect(shortLiveCompareSessionId('')).toBe('—');
  });

  it('builds the server payload shape with sanitized events and summary counts', () => {
    const sessionId = 'lc_1766400000000_abc123';
    const payload = buildLiveCompareDebugPayload({
      sessionId,
      userAgent: 'TestAgent/1.0',
      summary: {
        scanCount: 2,
        acceptedRelocks: 1,
        rejectedRelocks: 3,
        lastError: 'scan_idle_timeout_15000ms',
        lastModel: 'gemini-3.1-flash-lite',
        lastTotalMs: 1234.6,
        voiceState: 'off',
        voiceError: 'google-closed',
        keyframeCount: 2,
        inventoryTotal: 4,
      },
      events: [
        {
          seq: 1,
          t: 1000,
          iso: '2026-12-23T00:00:01.000Z',
          cat: 'scan',
          ev: 'capture',
          data: {
            image: `data:image/jpeg;base64,${'A'.repeat(500)}`,
            raw: 'AbC123+/'.repeat(80),
            note: 'x'.repeat(600),
          },
        },
      ],
    });
    expect(payload.sessionId).toBe(sessionId);
    expect(payload.userAgent).toBe('TestAgent/1.0');
    expect(payload.summary).toEqual(expect.objectContaining({
      sessionId,
      scanCount: 2,
      acceptedRelocks: 1,
      rejectedRelocks: 3,
      lastError: 'scan_idle_timeout_15000ms',
      lastModel: 'gemini-3.1-flash-lite',
      lastTotalMs: 1235,
    }));
    expect(payload.events).toHaveLength(1);
    const evData: any = payload.events[0].data;
    expect(evData.image).toBe('[stripped-image]');
    expect(evData.raw).toBe('[stripped-base64]');
    expect(evData.note.length).toBe(600); // long plain text is not base64
  });

  it('formats the drawer sync clock as HH:MM:SS', () => {
    const d = new Date(2026, 11, 23, 9, 5, 7);
    expect(formatDebugSyncClock(d.getTime())).toBe('09:05:07');
    expect(formatDebugSyncClock(0)).toBe('');
  });
});
