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
});
