/**
 * #998 PR A/B — Streaming scan transport with separate upload vs header timing.
 *
 * `fetch()` cannot report when the request body finishes uploading, so a stalled
 * mobile upload looks identical to a slow model response. In browsers, this uses
 * XMLHttpRequest to emit `upload_start`, `upload_end`, and `response_headers`
 * timestamps independently while streaming NDJSON lines via `onprogress`.
 *
 * Falls back cleanly to `fetch()` when XMLHttpRequest is unavailable (Node/SSR)
 * or when a custom `fetchFn` is explicitly provided by tests.
 */

export interface UploadStartEvent {
  atMs: number;
  bodyBytes: number | null;
}

export interface UploadEndEvent {
  atMs: number;
  uploadMs: number;
  bodyBytes: number | null;
}

export interface ResponseHeadersEvent {
  atMs: number;
  headersMs: number;
  status: number;
  contentType: string;
  scanId: string;
}

export interface StreamingScanRequestOptions {
  url: string;
  body: string | FormData;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  onUploadStart?: (ev: UploadStartEvent) => void;
  onUploadEnd?: (ev: UploadEndEvent) => void;
  onResponseHeaders?: (ev: ResponseHeadersEvent) => void;
  onChunk?: () => void;
  onLine?: (line: string) => void;
  nowMs?: () => number;
  fetchFn?: typeof fetch;
  xhrFactory?: () => XMLHttpRequest;
}

export interface StreamingScanResult {
  status: number;
  ok: boolean;
  contentType: string;
  scanId: string;
  transport: 'xhr' | 'fetch';
  streamed: boolean;
  rawText: string;
}

function estimateBodyBytes(body: string | FormData): number | null {
  if (typeof body === 'string') {
    try {
      return new TextEncoder().encode(body).byteLength;
    } catch {
      return body.length;
    }
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    let total = 0;
    try {
      for (const [, val] of body.entries()) {
        if (typeof val === 'string') total += val.length;
        else if (val && typeof (val as Blob).size === 'number') total += (val as Blob).size;
      }
      return total > 0 ? total : null;
    } catch {
      return null;
    }
  }
  return null;
}

function makeAbortError(signal?: AbortSignal): Error {
  const reason = (signal as any)?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Request aborted');
  err.name = 'AbortError';
  return err;
}

export function isStreamingContentType(contentType: string): boolean {
  const ct = String(contentType || '').toLowerCase();
  return ct.includes('ndjson') || ct.includes('event-stream');
}

export async function sendStreamingScanRequest(
  opts: StreamingScanRequestOptions,
): Promise<StreamingScanResult> {
  const now = opts.nowMs || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const startMs = now();
  const bodyBytes = estimateBodyBytes(opts.body);

  if (opts.signal?.aborted) {
    throw makeAbortError(opts.signal);
  }

  const canUseXhr = !opts.fetchFn && (Boolean(opts.xhrFactory) || typeof XMLHttpRequest === 'function');
  if (canUseXhr) {
    return new Promise<StreamingScanResult>((resolve, reject) => {
      const xhr = opts.xhrFactory ? opts.xhrFactory() : new XMLHttpRequest();
      let settled = false;
      let uploadStarted = false;
      let uploadEnded = false;
      let headersEmitted = false;
      let lastOffset = 0;
      let lineBuf = '';
      let scanId = '';
      let contentType = '';

      const emitUploadStart = () => {
        if (uploadStarted) return;
        uploadStarted = true;
        try { opts.onUploadStart?.({ atMs: now(), bodyBytes }); } catch { /* non-fatal */ }
      };
      const emitUploadEnd = () => {
        emitUploadStart();
        if (uploadEnded) return;
        uploadEnded = true;
        const atMs = now();
        try { opts.onUploadEnd?.({ atMs, uploadMs: Math.max(0, Math.round(atMs - startMs)), bodyBytes }); } catch { /* non-fatal */ }
      };
      const emitHeaders = () => {
        if (headersEmitted) return;
        headersEmitted = true;
        emitUploadEnd();
        try {
          contentType = String(xhr.getResponseHeader('content-type') || '');
          scanId = String(xhr.getResponseHeader('x-scan-id') || '');
        } catch {
          contentType = '';
          scanId = '';
        }
        const atMs = now();
        try {
          opts.onResponseHeaders?.({
            atMs,
            headersMs: Math.max(0, Math.round(atMs - startMs)),
            status: xhr.status || 0,
            contentType: contentType.slice(0, 60),
            scanId,
          });
        } catch { /* non-fatal */ }
      };

      const drainIncrementalLines = (flushTail: boolean) => {
        if (!isStreamingContentType(contentType)) return;
        let text = '';
        try { text = typeof xhr.responseText === 'string' ? xhr.responseText : ''; } catch { text = ''; }
        if (text.length > lastOffset) {
          const delta = text.slice(lastOffset);
          lastOffset = text.length;
          if (delta) {
            try { opts.onChunk?.(); } catch { /* non-fatal */ }
            lineBuf += delta;
            let nl = lineBuf.indexOf('\n');
            while (nl >= 0) {
              const line = lineBuf.slice(0, nl);
              lineBuf = lineBuf.slice(nl + 1);
              try { opts.onLine?.(line); } catch { /* non-fatal */ }
              nl = lineBuf.indexOf('\n');
            }
          }
        }
        if (flushTail && lineBuf.trim()) {
          const tail = lineBuf;
          lineBuf = '';
          try { opts.onLine?.(tail); } catch { /* non-fatal */ }
        }
      };

      const cleanup = () => {
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try { xhr.abort(); } catch { /* ignore */ }
        reject(makeAbortError(opts.signal));
      };

      if (opts.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      xhr.open('POST', opts.url, true);
      if (opts.headers) {
        for (const [k, v] of Object.entries(opts.headers)) {
          // Never set Content-Type manually for FormData so the browser emits the boundary.
          if (k.toLowerCase() === 'content-type' && typeof FormData !== 'undefined' && opts.body instanceof FormData) {
            continue;
          }
          xhr.setRequestHeader(k, v);
        }
      }

      if (xhr.upload) {
        xhr.upload.onloadstart = () => emitUploadStart();
        xhr.upload.onload = () => emitUploadEnd();
      }

      xhr.onreadystatechange = () => {
        if (settled) return;
        if (xhr.readyState >= 2) {
          emitHeaders();
        }
        if (xhr.readyState >= 3 && xhr.status >= 200 && xhr.status < 300) {
          drainIncrementalLines(false);
        }
      };

      xhr.onprogress = () => {
        if (settled) return;
        if (xhr.readyState >= 2) emitHeaders();
        if (xhr.status >= 200 && xhr.status < 300) {
          drainIncrementalLines(false);
        }
      };

      xhr.onload = () => {
        if (settled) return;
        settled = true;
        cleanup();
        emitHeaders();
        const ok = xhr.status >= 200 && xhr.status < 300;
        const streamed = ok && isStreamingContentType(contentType);
        if (streamed) drainIncrementalLines(true);
        let rawText = '';
        try { rawText = typeof xhr.responseText === 'string' ? xhr.responseText : ''; } catch { rawText = ''; }
        resolve({
          status: xhr.status || 0,
          ok,
          contentType,
          scanId,
          transport: 'xhr',
          streamed,
          rawText,
        });
      };

      xhr.onerror = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new TypeError('Failed to fetch'));
      };

      xhr.onabort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(makeAbortError(opts.signal));
      };

      emitUploadStart();
      try {
        xhr.send(opts.body as any);
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      }
    });
  }

  // Fallback for Node/tests or environments without XMLHttpRequest.
  const f = opts.fetchFn || fetch;
  opts.onUploadStart?.({ atMs: now(), bodyBytes });
  const headers: Record<string, string> = {};
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      if (k.toLowerCase() === 'content-type' && typeof FormData !== 'undefined' && opts.body instanceof FormData) {
        continue;
      }
      headers[k] = v;
    }
  }
  const res = await f(opts.url, {
    method: 'POST',
    headers,
    body: opts.body as any,
    signal: opts.signal,
  });
  const headersAt = now();
  opts.onUploadEnd?.({ atMs: headersAt, uploadMs: Math.max(0, Math.round(headersAt - startMs)), bodyBytes });
  const contentType = String(res.headers?.get?.('content-type') || '');
  const scanId = String(res.headers?.get?.('x-scan-id') || '');
  opts.onResponseHeaders?.({
    atMs: headersAt,
    headersMs: Math.max(0, Math.round(headersAt - startMs)),
    status: res.status,
    contentType: contentType.slice(0, 60),
    scanId,
  });

  if (res.ok && isStreamingContentType(contentType) && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        opts.onChunk?.();
        buffer += decoder.decode(chunk.value, { stream: true });
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          opts.onLine?.(line);
          nl = buffer.indexOf('\n');
        }
      }
    } catch (err) {
      try { reader.cancel().catch(() => {}); } catch { /* ignore */ }
      throw err;
    }
    buffer += decoder.decode();
    if (buffer.trim()) opts.onLine?.(buffer);
    return { status: res.status, ok: res.ok, contentType, scanId, transport: 'fetch', streamed: true, rawText: '' };
  }

  const rawText = await res.text();
  return { status: res.status, ok: res.ok, contentType, scanId, transport: 'fetch', streamed: false, rawText };
}
