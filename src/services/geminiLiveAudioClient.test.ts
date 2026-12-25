import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GeminiLiveAudioClient } from './geminiLiveAudioClient.js';
import { clearLiveDebugTrace, liveDebugTrace } from '../liveCompare/liveDebugTrace.js';

function makeClient(events: any = {}) {
  return new GeminiLiveAudioClient(events);
}

describe('GeminiLiveAudioClient fatal server errors (Contract #934)', () => {
  beforeEach(() => {
    clearLiveDebugTrace();
  });

  it('stops auto-reconnect on a fatal connected error and records close reason', () => {
    const onError = vi.fn();
    const onClosed = vi.fn();
    const client = makeClient({ onError, onClosed });
    const c: any = client;
    c.connected = true;
    c.wantConnection = true;
    c.closed = false;
    c.ws = null;

    c.handleFrame(JSON.stringify({
      type: 'error',
      message: 'Voice session reached its 10-minute limit. Start a fresh one to continue.',
      fatal: true,
      reason: 'max-session',
      model: 'gemini-3.8-live',
    }));

    expect(onError).toHaveBeenCalledWith(
      'Voice session reached its 10-minute limit. Start a fresh one to continue.',
      { fatal: true, reason: 'max-session' },
    );
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(c.wantConnection).toBe(false);
    expect(c.closed).toBe(true);
    expect(c.connected).toBe(false);

    const events = liveDebugTrace.list();
    const err = events.find((e) => e.cat === 'voice' && e.ev === 'error');
    expect(err?.data).toMatchObject({ fatal: true, reason: 'max-session', connected: true });
    const giveUp = events.find((e) => e.cat === 'voice' && e.ev === 'give-up');
    expect(giveUp?.data).toMatchObject({ reason: 'max-session' });
  });

  it('rejects a pending connect and does not reconnect on a fatal pre-ready error', () => {
    const onError = vi.fn();
    const client = makeClient({ onError });
    const c: any = client;
    const reject = vi.fn();
    c.connected = false;
    c.wantConnection = true;
    c.closed = false;
    c.readyReject = reject;
    c.ws = null;

    c.handleFrame(JSON.stringify({
      type: 'error',
      message: 'Live voice is not configured on this server (missing Gemini API key).',
      fatal: true,
      reason: 'not-configured',
      model: 'gemini-3.8-live',
    }));

    expect(reject).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Live voice is not configured on this server (missing Gemini API key).',
    }));
    expect(onError).toHaveBeenCalledWith(
      'Live voice is not configured on this server (missing Gemini API key).',
      { fatal: true, reason: 'not-configured' },
    );
    expect(c.wantConnection).toBe(false);
    expect(c.closed).toBe(true);
  });

  it('ignores transient non-fatal pre-ready error frames', () => {
    const onError = vi.fn();
    const client = makeClient({ onError });
    const c: any = client;
    const reject = vi.fn();
    c.connected = false;
    c.wantConnection = true;
    c.closed = false;
    c.readyReject = reject;
    c.ws = null;

    c.handleFrame(JSON.stringify({ type: 'error', message: 'warming up', fatal: false }));
    expect(onError).not.toHaveBeenCalled();
    expect(reject).not.toHaveBeenCalled();
    expect(c.wantConnection).toBe(true);
    expect(c.closed).toBe(false);
    void client.disconnect('test');
  });

  it('reports the ready model for the HUD voice engine indicator', () => {
    const onReady = vi.fn();
    const client = makeClient({ onReady });
    const c: any = client;
    c.connected = false;
    c.wantConnection = true;
    c.closed = false;
    c.ws = null;

    c.handleFrame(JSON.stringify({ type: 'ready', model: 'gemini-3.8-live', voice: 'Aoede', resumed: false }));
    expect(onReady).toHaveBeenCalledWith({ model: 'gemini-3.8-live', voice: 'Aoede', resumed: false });
    const readyEv = liveDebugTrace.list().find((e) => e.cat === 'voice' && e.ev === 'ready');
    expect(readyEv?.data).toMatchObject({ model: 'gemini-3.8-live', voice: 'Aoede' });
    void client.disconnect('test');
  });

  it('sends setup before ws-open mark and logs setup-sent bytes on socket open', async () => {
    const sent: string[] = [];
    const origWS = (globalThis as any).WebSocket;
    const origWindow = (globalThis as any).window;
    let instance: any = null;
    class FakeWS {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: any) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev?: any) => void) | null = null;
      constructor(_url: string) { instance = this; }
      send(data: string) { sent.push(data); }
      close() {}
    }
    (globalThis as any).WebSocket = FakeWS;
    (globalThis as any).window = { location: { protocol: 'https:', host: 'example.test' } };
    try {
      const client = makeClient({});
      const c: any = client;
      c.wantConnection = true;
      c.setup = { profile: { language: 'en' }, language: 'en', mode: 'compare_live' };
      c.pendingMarks.push({ type: 'debug', ev: 'earlier-mark', tRelMs: 1 });
      const openPromise = c.openSocket();
      instance.onopen?.();
      expect(sent.length).toBeGreaterThanOrEqual(2);
      expect(JSON.parse(sent[0]).type).toBe('setup');
      const setupSentEv = liveDebugTrace.list().find((e) => e.cat === 'voice' && e.ev === 'setup-sent');
      expect(setupSentEv?.data?.bytes).toBeGreaterThan(20);
      instance.onmessage?.({ data: JSON.stringify({ type: 'ready', model: 'gemini-3.8-live', voice: 'Aoede' }) });
      await openPromise;
      await client.disconnect('test');
    } finally {
      (globalThis as any).WebSocket = origWS;
      (globalThis as any).window = origWindow;
    }
  });

  it('schedules reconnect immediately if ws.send fails during setup instead of waiting for ready-timeout', async () => {
    const origWS = (globalThis as any).WebSocket;
    const origWindow = (globalThis as any).window;
    const onReconnecting = vi.fn();
    let instance: any = null;
    class FakeWS {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: any) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev?: any) => void) | null = null;
      constructor(_url: string) { instance = this; }
      send(_data: string) { throw new Error('send boom'); }
      close() {}
    }
    (globalThis as any).WebSocket = FakeWS;
    (globalThis as any).window = { location: { protocol: 'https:', host: 'example.test' } };
    try {
      const client = makeClient({ onReconnecting });
      const c: any = client;
      c.wantConnection = true;
      c.setup = { profile: { language: 'en' }, language: 'en', mode: 'compare_live' };
      const openPromise = c.openSocket().catch(() => {});
      instance.onopen?.();
      expect(onReconnecting).toHaveBeenCalledWith(1);
      const errEv = liveDebugTrace.list().find((e) => e.cat === 'voice' && e.ev === 'setup-send-error');
      expect(errEv?.data?.error).toContain('send boom');
      await client.disconnect('test');
      await openPromise;
    } finally {
      (globalThis as any).WebSocket = origWS;
      (globalThis as any).window = origWindow;
    }
  });
});
