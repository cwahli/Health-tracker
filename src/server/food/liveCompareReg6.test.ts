import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import {
  isLiveCompareReg6Enabled,
  computeReg6Grid,
  sliceImageToReg6,
  detectReg6Loop,
  parseReg6Json,
  dedupeReg6Items,
  callReg6ProviderWithHedge,
  runLiveCompareReg6Scan,
  runLiveCompareTapIdentify,
  type Reg6FetchFn,
  type Reg6ProviderEndpoint,
} from './liveCompareReg6.js';

const VERCEL_EP: Reg6ProviderEndpoint = {
  name: 'vercel',
  baseUrl: 'https://ai-gateway.vercel.sh/v1',
  apiKey: 'test-vercel-key',
  model: 'deepseek/deepseek-v4.1-flash-1214',
};

const OPENKODO_EP: Reg6ProviderEndpoint = {
  name: 'openkodo',
  baseUrl: 'https://api.openkodo.dev/v1',
  apiKey: 'test-openkodo-key',
  model: 'deepseek-v4.1-flash-1214',
};

function sseResponse(chunks: string[], delayMs = 0): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      for (const c of chunks) {
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        controller.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`));
      }
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function makeSyntheticJpeg(width: number, height: number): Promise<string> {
  const buf = await sharp({
    create: { width, height, channels: 3, background: { r: 180, g: 120, b: 80 } },
  })
    .jpeg({ quality: 85 })
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

describe('liveCompareReg6 (#974 v0.3.2)', () => {
  it('feature flag is OFF by default and ON only for 1/true', () => {
    expect(isLiveCompareReg6Enabled({})).toBe(false);
    expect(isLiveCompareReg6Enabled({ LIVE_COMPARE_REG6_ENABLED: 'false' })).toBe(false);
    expect(isLiveCompareReg6Enabled({ LIVE_COMPARE_REG6_ENABLED: '0' })).toBe(false);
    expect(isLiveCompareReg6Enabled({ LIVE_COMPARE_REG6_ENABLED: '1' })).toBe(true);
    expect(isLiveCompareReg6Enabled({ LIVE_COMPARE_REG6_ENABLED: 'true' })).toBe(true);
  });

  it('computes 3x2 portrait and 2x3 landscape grids with ~10% overlap', () => {
    const portrait = computeReg6Grid(1080, 1920, 0.10);
    expect(portrait).toHaveLength(6);
    expect(portrait.map((r) => r.region)).toEqual(['r0c0', 'r0c1', 'r1c0', 'r1c1', 'r2c0', 'r2c1']);
    // Interior overlap between r0c0 and r0c1
    expect(portrait[0].left + portrait[0].width).toBeGreaterThan(portrait[1].left);

    const landscape = computeReg6Grid(1920, 1080, 0.10);
    expect(landscape).toHaveLength(6);
    expect(landscape.map((r) => r.region)).toEqual(['r0c0', 'r0c1', 'r0c2', 'r1c0', 'r1c1', 'r1c2']);
    expect(landscape[0].left + landscape[0].width).toBeGreaterThan(landscape[1].left);
  });

  it('slices image to 6 JPEG crops with longest edge <= 1024px', async () => {
    const dataUrl = await makeSyntheticJpeg(2400, 1200);
    const slices = await sliceImageToReg6(dataUrl);
    expect(slices).toHaveLength(6);
    for (const s of slices) {
      const meta = await sharp(Buffer.from(s.jpegBase64, 'base64')).metadata();
      expect(meta.format).toBe('jpeg');
      expect(Math.max(meta.width || 0, meta.height || 0)).toBeLessThanOrEqual(1024);
    }
  });

  it('detects repeating item loops and recovers partial JSON', () => {
    const looped = '{"items":[{"n":"olive oil","c":0.9},{"n":"olive oil","c":0.9},{"n":"olive oil","c":0.9},{"n":"olive oil","c":0.9}';
    expect(detectReg6Loop(looped)).toBe(true);
    const recovered = parseReg6Json(looped, true);
    expect(recovered.status).toBe('loop_recovered');
    expect(recovered.items.length).toBeGreaterThanOrEqual(4);
    expect(detectReg6Loop('{"items":[{"n":"milk","c":0.9},{"n":"cheese","c":0.8}]}')).toBe(false);
  });

  it('dedupes border items without over-merging distinct bread/biscuit/ice cream products', () => {
    const items = [
      { name: 'Harry\'s Rustique whole grain bread', confidence: 0.8, region: 'r0c0', frame_id: 'f1' },
      { name: 'Pain de mie brioche', confidence: 0.85, region: 'r0c1', frame_id: 'f1' },
      { name: 'Magnum Double Caramel ice cream', confidence: 0.9, region: 'r1c0', frame_id: 'f1' },
      { name: 'Extreme Vanilla cone ice cream', confidence: 0.82, region: 'r1c1', frame_id: 'f1' },
      { name: 'Peanut butter', confidence: 0.7, region: 'r0c0', frame_id: 'f1' },
      { name: 'Beurre de cacahuete', confidence: 0.9, region: 'r0c1', frame_id: 'f1' },
    ];
    const out = dedupeReg6Items(items);
    // Distinct bread & ice cream stay separate; peanut butter / beurre de cacahuete merge!
    expect(out.length).toBe(5);
    const pb = out.find((x) => /cacahuete|peanut/i.test(x.name));
    expect(pb?.confidence).toBe(0.9);
  });

  it('triggers hedged OpenKodo retry when primary TTFT exceeds hedgeTtftMs and aborts loser', async () => {
    let primaryAborted = false;
    const fetchFn: Reg6FetchFn = async (url, init) => {
      if (url.includes('vercel.sh')) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            primaryAborted = true;
            reject(new Error('aborted'));
          });
        });
      }
      return sseResponse(['{"items":[{"n":"Sourdough bread","c":0.91}],"unreadable":[]}']);
    };

    const res = await callReg6ProviderWithHedge({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      imageB64: 'abc',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      hedgeTtftMs: 40,
      timeoutMs: 2000,
      fetchFn,
    });
    expect(res.provider).toBe('openkodo');
    expect(res.hedged).toBe(true);
    expect(res.fallback).toBe(true);
    expect(primaryAborted).toBe(true);
    expect(res.parsed.items[0].n).toBe('Sourdough bread');
  });

  it('falls back immediately to OpenKodo when primary errors', async () => {
    const fetchFn: Reg6FetchFn = async (url) => {
      if (url.includes('vercel.sh')) {
        return new Response('server error', { status: 503 });
      }
      return sseResponse(['{"items":[{"n":"Greek yogurt","c":0.88}],"unreadable":[]}']);
    };
    const res = await callReg6ProviderWithHedge({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      imageB64: 'abc',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      hedgeTtftMs: 6000,
      fetchFn,
    });
    expect(res.provider).toBe('openkodo');
    expect(res.fallback).toBe(true);
    expect(res.hedged).toBe(false);
    expect(res.parsed.items[0].n).toBe('Greek yogurt');
  });

  it('returns unified {name, confidence, region, frame_id} contract from runLiveCompareReg6Scan', async () => {
    const img = await makeSyntheticJpeg(900, 1200);
    let callIdx = 0;
    const fetchFn: Reg6FetchFn = async () => {
      callIdx += 1;
      const body = callIdx === 1
        ? '{"items":[{"n":"Miel de fleurs","c":0.9}],"unreadable":[]}'
        : '{"items":[{"n":"Honey","c":0.8}],"unreadable":[]}';
      return sseResponse([body]);
    };
    const res = await runLiveCompareReg6Scan({
      imagePayload: img,
      frameId: 'FRG_TEST_01',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn,
    });
    expect(res.route).toBe('reg_6');
    expect(res.frame_id).toBe('FRG_TEST_01');
    expect(res.meta.regionCount).toBe(6);
    expect(res.items.length).toBe(1);
    expect(res.items[0]).toMatchObject({
      name: 'Miel de fleurs',
      confidence: 0.9,
      frame_id: 'FRG_TEST_01',
    });
    expect(typeof res.items[0].region).toBe('string');
  });

  it('performs single native-res crop tap-to-identify call', async () => {
    const img = await makeSyntheticJpeg(1000, 800);
    let calls = 0;
    const fetchFn: Reg6FetchFn = async () => {
      calls += 1;
      return sseResponse(['{"items":[{"n":"Cadbury Fingers","c":0.94}]}']);
    };
    const res = await runLiveCompareTapIdentify({
      imagePayload: img,
      tapX: 0.5,
      tapY: 0.5,
      frameId: 'TAP_01',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn,
    });
    expect(calls).toBe(1);
    expect(res.item).toEqual({
      name: 'Cadbury Fingers',
      confidence: 0.94,
      region: 'tap',
      frame_id: 'TAP_01',
    });
    expect(res.meta.cropBox2d).toHaveLength(4);
  });

  it('preCropped tap-to-identify sends the full 320x240 crop without double-cropping', async () => {
    const img = await makeSyntheticJpeg(320, 240);
    let calls = 0;
    let seenWidth = 0;
    let seenHeight = 0;
    const fetchFn: Reg6FetchFn = async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body || '{}'));
      const imageUrl = String(body?.messages?.[1]?.content?.[1]?.image_url?.url || '');
      const b64 = imageUrl.replace(/^data:image\/jpeg;base64,/, '');
      const meta = await sharp(Buffer.from(b64, 'base64')).metadata();
      seenWidth = meta.width || 0;
      seenHeight = meta.height || 0;
      return sseResponse(['{"items":[{"n":"Cadbury Fingers","c":0.94}]}']);
    };
    const res = await runLiveCompareTapIdentify({
      imagePayload: img,
      tapX: 0.85,
      tapY: 0.15,
      frameId: 'TAP_PRECROPPED',
      preCropped: true,
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn,
    });
    expect(calls).toBe(1);
    expect(seenWidth).toBe(320);
    expect(seenHeight).toBe(240);
    expect(res.meta.cropBox2d).toEqual([0, 0, 1000, 1000]);
  });
});
