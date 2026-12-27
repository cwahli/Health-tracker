import { describe, expect, it } from 'vitest';
import { sendStreamingScanRequest } from './scanTransport.js';

class FakeXhr {
  readyState = 0;
  status = 0;
  responseText = '';
  headers: Record<string, string> = {};
  sentHeaders: Record<string, string> = {};
  aborted = false;
  upload = {
    onloadstart: null as null | (() => void),
    onload: null as null | (() => void),
  };
  onreadystatechange: null | (() => void) = null;
  onprogress: null | (() => void) = null;
  onload: null | (() => void) = null;
  onerror: null | (() => void) = null;
  onabort: null | (() => void) = null;

  open() { this.readyState = 1; }
  setRequestHeader(k: string, v: string) { this.sentHeaders[k] = v; }
  getResponseHeader(k: string) { return this.headers[k.toLowerCase()] ?? null; }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  send(_body: any) {
    queueMicrotask(() => {
      this.upload.onloadstart?.();
      this.upload.onload?.();
      this.headers = { 'content-type': 'application/x-ndjson; charset=utf-8', 'x-scan-id': 'scan_abc' };
      this.status = 200;
      this.readyState = 2;
      this.onreadystatechange?.();
      this.responseText = '{"type":"reg6_ack","scanId":"scan_abc"}\n';
      this.readyState = 3;
      this.onprogress?.();
      this.responseText += '{"type":"reg6_progress","stage":"whole"}\n{"type":"reg6_complete"';
      this.onprogress?.();
      this.responseText += '}';
      this.readyState = 4;
      this.onload?.();
    });
  }
}

describe('sendStreamingScanRequest (#998 PR A/B)', () => {
  it('emits upload_start, upload_end, response_headers and incremental NDJSON lines via XHR', async () => {
    const events: string[] = [];
    const lines: string[] = [];
    let t = 100;
    const xhr = new FakeXhr();
    const res = await sendStreamingScanRequest({
      url: '/api/gemini/food-compare-live',
      body: JSON.stringify({ hello: 'world' }),
      headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      xhrFactory: () => xhr as unknown as XMLHttpRequest,
      nowMs: () => (t += 15),
      onUploadStart: (ev) => { events.push(`upload_start:${ev.bodyBytes}`); },
      onUploadEnd: (ev) => { events.push(`upload_end:${ev.uploadMs >= 0}`); },
      onResponseHeaders: (ev) => { events.push(`headers:${ev.status}:${ev.scanId}`); },
      onLine: (line) => { lines.push(line); },
    });

    expect(res.ok).toBe(true);
    expect(res.transport).toBe('xhr');
    expect(res.streamed).toBe(true);
    expect(res.scanId).toBe('scan_abc');
    expect(events[0]).toMatch(/^upload_start:17$/);
    expect(events).toContain('upload_end:true');
    expect(events).toContain('headers:200:scan_abc');
    expect(lines).toEqual([
      '{"type":"reg6_ack","scanId":"scan_abc"}',
      '{"type":"reg6_progress","stage":"whole"}',
      '{"type":"reg6_complete"}',
    ]);
  });

  it('does not set Content-Type manually for FormData', async () => {
    const xhr = new FakeXhr();
    const fd = new FormData();
    fd.append('meta', '{}');
    fd.append('image', new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' }), 'frame.jpg');
    await sendStreamingScanRequest({
      url: '/api/gemini/food-compare-live',
      body: fd,
      headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      xhrFactory: () => xhr as unknown as XMLHttpRequest,
    });
    expect(xhr.sentHeaders['Content-Type']).toBeUndefined();
    expect(xhr.sentHeaders.Accept).toBe('application/x-ndjson');
  });

  it('supports abort signal via XHR', async () => {
    const ac = new AbortController();
    const xhr = new FakeXhr();
    xhr.send = () => { /* stall forever */ };
    const p = sendStreamingScanRequest({
      url: '/api/gemini/food-compare-live',
      body: '{}',
      signal: ac.signal,
      xhrFactory: () => xhr as unknown as XMLHttpRequest,
    });
    ac.abort(new Error('scan_idle_timeout_15000ms'));
    await expect(p).rejects.toThrow('scan_idle_timeout_15000ms');
    expect(xhr.aborted).toBe(true);
  });

  it('falls back to fetch when fetchFn is provided', async () => {
    const events: string[] = [];
    const lines: string[] = [];
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(enc.encode('{"type":"reg6_ack"}\n'));
        controller.enqueue(enc.encode('{"type":"reg6_complete"}\n'));
        controller.close();
      },
    });
    const fetchFn = (async () => new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson', 'x-scan-id': 'scan_fetch' },
    })) as typeof fetch;

    const res = await sendStreamingScanRequest({
      url: '/api/gemini/food-compare-live',
      body: '{}',
      fetchFn,
      onUploadStart: () => events.push('upload_start'),
      onUploadEnd: () => events.push('upload_end'),
      onResponseHeaders: (ev) => events.push(`headers:${ev.scanId}`),
      onLine: (line) => lines.push(line),
    });

    expect(res.transport).toBe('fetch');
    expect(res.streamed).toBe(true);
    expect(events).toEqual(['upload_start', 'upload_end', 'headers:scan_fetch']);
    expect(lines).toEqual(['{"type":"reg6_ack"}', '{"type":"reg6_complete"}']);
  });
});
