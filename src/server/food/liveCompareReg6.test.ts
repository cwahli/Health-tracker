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
  extractIncrementalReg6Items,
  runLiveCompareTapIdentify,
  runLiveCompareReg6ClinicalRank,
  extractReg6Usage,
  runLiveCompareReg6NutritionEstimate,
  runLiveCompareReadLabel,
  REG6_IDENTIFY_PROMPT,
  REG6_TAP_IDENTIFY_PROMPT,
  projectTileBoxToFrame,
  box2dContainment,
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
      { name: 'Harry\'s Rustique whole grain bread', confidence: 0.8, region: 'r0c0', frame_id: 'f1', box_2d: [20, 20, 180, 180] as [number, number, number, number] },
      { name: 'Pain de mie brioche', confidence: 0.85, region: 'r0c1', frame_id: 'f1', box_2d: [20, 520, 180, 680] as [number, number, number, number] },
      { name: 'Magnum Double Caramel ice cream', confidence: 0.9, region: 'r1c0', frame_id: 'f1', box_2d: [320, 20, 480, 180] as [number, number, number, number] },
      { name: 'Extreme Vanilla cone ice cream', confidence: 0.82, region: 'r1c1', frame_id: 'f1', box_2d: [320, 520, 480, 680] as [number, number, number, number] },
      { name: 'Peanut butter', confidence: 0.7, region: 'r0c0', frame_id: 'f1', box_2d: [620, 20, 780, 180] as [number, number, number, number] },
      { name: 'Beurre de cacahuete', confidence: 0.9, region: 'r0c1', frame_id: 'f1', box_2d: [620, 30, 780, 190] as [number, number, number, number] },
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
        ? '{"items":[{"n":"Miel de fleurs","c":0.9,"edible":true,"cat":"pantry_ingredient","b":[100,100,600,600]}],"unreadable":[]}'
        : '{"items":[{"n":"Honey","c":0.8,"edible":true,"cat":"pantry_ingredient","b":[100,100,600,600]}],"unreadable":[]}';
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
      box_2d: [325, 325, 675, 675],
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

  it('clinical ranker short-circuits empty items with zero provider calls', async () => {
    let calls = 0;
    const fetchFn: Reg6FetchFn = async () => {
      calls += 1;
      return sseResponse(['{"ranked":[],"summary":"","recommendedId":""}']);
    };
    const res = await runLiveCompareReg6ClinicalRank({
      items: [],
      frameId: 'CLIN_EMPTY',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn,
    });
    expect(calls).toBe(0);
    expect(res.frame_id).toBe('CLIN_EMPTY');
    expect(res.ranked).toEqual([]);
    expect(res.summary).toBe('');
    expect(res.recommendedId).toBe('');
    expect(res.meta.degraded).toBe(false);
  });

  it('clinical ranker sends one text-only call with patient targets and clamps the 10 allowance keys', async () => {
    const seenBodies: any[] = [];
    const fetchFn: Reg6FetchFn = async (_url, init) => {
      seenBodies.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse([JSON.stringify({
        ranked: [
          {
            id: 'i1',
            rank: 1,
            level: 'good',
            short_reason: 'High protein, low added sugar.',
            approxNutrients: {
              calories: 120, saturatedFat: 1, sodium: 90, protein: 18, carbohydrates: 6,
              totalFibre: 0, potassium: 220, solubleFibre: 0, addedSugar: 2, transFat: 0,
              selenium: 11, vitaminB12: 4,
            },
          },
          {
            id: 'i2',
            rank: 2,
            level: 'warning',
            short_reason: 'Added sugar surplus.',
            approxNutrients: { calories: 250, addedSugar: 26 },
          },
        ],
        summary: 'Greek yogurt is the better choice.',
        recommendedId: 'i1',
      })]);
    };
    const res = await runLiveCompareReg6ClinicalRank({
      items: [
        { name: 'Greek yogurt', confidence: 0.9, region: 'r0c0', frame_id: 'CLIN_01' },
        { name: 'Strawberry jam', confidence: 0.85, region: 'r0c1', frame_id: 'CLIN_01' },
      ],
      frameId: 'CLIN_01',
      userProfile: { language: 'en' },
      foodLogs: [{
        date: '2026-12-25',
        nutrients: { calories: 2600, saturatedFat: 30, sodium: 3000, protein: 40 },
      }],
      dailyNutrientTargets: { calories: 2000, saturatedFat: 20, sodium: 2300, protein: 80 },
      biomarkersNeedingImprovement: ['LDL is high'],
      userMessage: 'Which one should I pick?',
      todayStr: '2026-12-25',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn,
    });

    expect(seenBodies).toHaveLength(1);
    const body = seenBodies[0];
    expect(body.max_tokens).toBe(4096);
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.reasoning_effort).toBe('none');
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(JSON.stringify(body.messages)).not.toContain('image_url');
    const systemText = String(body.messages?.[0]?.content || '');
    expect(systemText).toContain('NUTRITIONAL TARGET STATUS');
    expect(systemText).toContain('Sat fat (30g - 50% over)');
    expect(systemText).toContain('LDL (high)');
    const promptText = String(body.messages?.[1]?.content || '');
    expect(promptText).toContain('Greek yogurt');

    expect(res.frame_id).toBe('CLIN_01');
    expect(res.ranked).toHaveLength(2);
    expect(Object.keys(res.ranked[0].approxNutrients).sort()).toEqual([
      'addedSugar', 'calories', 'carbohydrates', 'potassium', 'protein',
      'saturatedFat', 'sodium', 'solubleFibre', 'totalFibre', 'transFat',
    ]);
    expect(res.ranked[0].approxNutrients.selenium).toBeUndefined();
    expect(res.ranked[0].approxNutrients.vitaminB12).toBeUndefined();
    expect(res.summary).toBe('Greek yogurt is the better choice.');
    expect(res.recommendedId).toBe('i1');
    expect(res.meta.provider).toBe('vercel');
    expect(res.meta.degraded).toBe(false);
  });

  it('clinical ranker enforces real-food recommendation over generic containers', async () => {
    const fetchFn: Reg6FetchFn = async () => sseResponse([JSON.stringify({
      ranked: [
        { id: 'i1', rank: 1, level: 'warning', short_reason: 'Generic vessel.', approxNutrients: {} },
        { id: 'i2', rank: 2, level: 'good', short_reason: 'Lean protein.', approxNutrients: { protein: 18 } },
      ],
      summary: 'Pick the yogurt.',
      recommendedId: 'i1',
    })]);
    const res = await runLiveCompareReg6ClinicalRank({
      items: [
        { name: 'Ramekin / Small Cup', confidence: 0.9, region: 'r0c0', frame_id: 'CLIN_GEN' },
        { name: 'Greek yogurt', confidence: 0.9, region: 'r0c1', frame_id: 'CLIN_GEN' },
      ],
      frameId: 'CLIN_GEN',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn,
    });
    expect(res.recommendedId).toBe('i2');
    expect(res.ranked[0].id).toBe('i2');
    expect(res.ranked[0].rank).toBe(1);
    expect(res.ranked[0].label).toBe('Greek yogurt');
  });

  it('clinical ranker falls back to OpenKodo and degrades fail-soft when both providers fail', async () => {
    const fallbackFetch: Reg6FetchFn = async (url) => {
      if (url.includes('vercel.sh')) return new Response('server error', { status: 503 });
      return sseResponse([JSON.stringify({
        ranked: [{ id: 'i1', rank: 1, level: 'good', short_reason: 'Good choice.', approxNutrients: { calories: 100 } }],
        summary: 'Fallback answered.',
        recommendedId: 'i1',
      })]);
    };
    const fallbackRes = await runLiveCompareReg6ClinicalRank({
      items: [{ name: 'Honey', confidence: 0.9, region: 'r0c0', frame_id: 'CLIN_FB' }],
      frameId: 'CLIN_FB',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn: fallbackFetch,
    });
    expect(fallbackRes.meta.provider).toBe('openkodo');
    expect(fallbackRes.meta.fallback).toBe(true);
    expect(fallbackRes.meta.hedged).toBe(false);
    expect(fallbackRes.meta.degraded).toBe(false);
    expect(fallbackRes.ranked).toHaveLength(1);

    const failingFetch: Reg6FetchFn = async () => new Response('down', { status: 503 });
    const degradedRes = await runLiveCompareReg6ClinicalRank({
      items: [{ name: 'Honey', confidence: 0.9, region: 'r0c0', frame_id: 'CLIN_DEG' }],
      frameId: 'CLIN_DEG',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn: failingFetch,
    });
    expect(degradedRes.frame_id).toBe('CLIN_DEG');
    expect(degradedRes.ranked).toEqual([]);
    expect(degradedRes.meta.degraded).toBe(true);
    expect(degradedRes.meta.error).toBeTruthy();
  });
  it('clinical ranker streams >6,000-char pretty-printed 20-item JSON without triggering item loop guard', async () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      name: `Artisan Whole Grain Bread Variety #${i + 1}`,
      confidence: 0.9,
      region: `r${i % 3}c${i % 2}`,
      frame_id: 'CLIN_BIG',
    }));
    const fullPayload = JSON.stringify({
      ranked: items.map((it, i) => ({
        id: `i${i + 1}`,
        rank: i + 1,
        level: i < 5 ? 'good' : (i < 15 ? 'neutral' : 'warning'),
        short_reason: 'Balanced whole-grain profile compared against your daily sodium and fiber targets.',
        approxNutrients: {
          calories: 240 + i,
          saturatedFat: 1.5,
          sodium: 380,
          protein: 9,
          carbohydrates: 42,
          totalFibre: 6,
          potassium: 210,
          solubleFibre: 2,
          addedSugar: 3,
          transFat: 0,
        },
      })),
      summary: 'Top choices are lower in sodium and higher in whole-grain fibre.',
      recommendedId: 'i1',
    }, null, 2);
    expect(fullPayload.length).toBeGreaterThan(7000);

    const chunks: string[] = [];
    for (let pos = 0; pos < fullPayload.length; pos += 250) {
      chunks.push(fullPayload.slice(pos, pos + 250));
    }
    const fetchFn: Reg6FetchFn = async () => sseResponse(chunks);

    const res = await runLiveCompareReg6ClinicalRank({
      items,
      frameId: 'CLIN_BIG',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn,
    });

    expect(res.meta.degraded).toBe(false);
    expect(res.ranked).toHaveLength(20);
    expect(res.recommendedId).toBe('i1');
    expect(res.summary.length).toBeGreaterThan(10);
    const allowedKeys = new Set([
      'calories', 'saturatedFat', 'sodium', 'protein', 'carbohydrates',
      'totalFibre', 'potassium', 'solubleFibre', 'addedSugar', 'transFat',
    ]);
    for (const r of res.ranked) {
      const ks = Object.keys(r.approxNutrients);
      expect(ks).toHaveLength(10);
      for (const k of ks) expect(allowedKeys.has(k)).toBe(true);
    }
  });

  it('clinical ranker falls back to OpenKodo when primary returns malformed JSON in raw mode', async () => {
    const fetchFn: Reg6FetchFn = async (url) => {
      if (url.includes('vercel.sh')) {
        return sseResponse(['{"ranked":[{"id":"i1","rank":1, TRUNCATED']);
      }
      return sseResponse([JSON.stringify({
        ranked: [{ id: 'i1', rank: 1, level: 'good', short_reason: 'Clean fallback.', approxNutrients: { calories: 150 } }],
        summary: 'Fallback succeeded.',
        recommendedId: 'i1',
      })]);
    };
    const res = await runLiveCompareReg6ClinicalRank({
      items: [{ name: 'Plain oats', confidence: 0.9, region: 'r0c0', frame_id: 'CLIN_FB' }],
      frameId: 'CLIN_FB',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn,
    });
    expect(res.meta.degraded).toBe(false);
    expect(res.meta.provider).toBe('openkodo');
    expect(res.meta.fallback).toBe(true);
    expect(res.ranked).toHaveLength(1);
    expect(res.recommendedId).toBe('i1');
  });

  it('clinical ranker caps dense-scene (>12 items) prompt to AT MOST 10 entries and returns subset cleanly', async () => {
    const items = Array.from({ length: 55 }, (_, i) => ({
      name: `Biscuit Pack #${i + 1}`,
      confidence: 0.9,
      region: `r${i % 3}c${i % 2}`,
      frame_id: 'CLIN_DENSE',
    }));
    let seenUserPrompt = '';
    const fetchFn: Reg6FetchFn = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      seenUserPrompt = String(body.messages?.[1]?.content || '');
      const subset = Array.from({ length: 10 }, (_, k) => ({
        id: k < 7 ? `i${k + 1}` : `i${46 + (k - 7)}`,
        rank: k < 7 ? k + 1 : 53 + (k - 7),
        level: k < 7 ? 'good' : 'alert',
        short_reason: k < 7 ? 'Lower sugar and higher fibre.' : 'High added sugar and saturated fat.',
        approxNutrients: {
          calories: 140 + k * 20, saturatedFat: 2, sodium: 120, protein: 3, carbohydrates: 22,
          totalFibre: 2, potassium: 90, solubleFibre: 1, addedSugar: k < 7 ? 3 : 18, transFat: 0,
        },
      }));
      return sseResponse([JSON.stringify({
        ranked: subset,
        summary: 'Pick plain oat biscuits; avoid cream-filled packs.',
        recommendedId: 'i1',
      })]);
    };

    const res = await runLiveCompareReg6ClinicalRank({
      items,
      frameId: 'CLIN_DENSE',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn,
    });

    expect(seenUserPrompt).toContain('Return EVERY item above in ranked[]');
    expect(res.meta.degraded).toBe(false);
    expect(res.ranked).toHaveLength(10);
    expect(res.recommendedId).toBe('i1');
    expect(res.summary.length).toBeGreaterThan(10);
  });

  it('projects tile-relative box_2d into full-frame 0..1000 coordinates', () => {
    // Bottom-right tile covering [500, 500, 1000, 1000]
    expect(projectTileBoxToFrame([200, 400, 600, 800], [500, 500, 1000, 1000])).toEqual([600, 700, 800, 900]);
  });

  it('suppresses close-up partial tile crops contained inside a large whole-frame single product', () => {
    const wholeBox: [number, number, number, number] = [80, 60, 950, 920];
    expect(box2dContainment([200, 120, 500, 480], wholeBox)).toBe(1);
    const out = dedupeReg6Items([
      {
        name: "Pom'Lisse Chips Paysannes Nature",
        confidence: 0.94,
        region: 'whole',
        frame_id: 'f_chips',
        box_2d: wholeBox,
        fromWhole: true,
        hasTightBox: true,
      },
      {
        name: 'ridged potato chips',
        confidence: 0.85,
        region: 'r0c0',
        frame_id: 'f_chips',
        box_2d: [120, 100, 420, 500],
        fromWhole: false,
        hasTightBox: true,
      },
      {
        name: 'potato chips',
        confidence: 0.80,
        region: 'r1c1',
        frame_id: 'f_chips',
        box_2d: [450, 420, 780, 860],
        fromWhole: false,
        hasTightBox: true,
      },
      {
        name: 'green snack bag',
        confidence: 0.72,
        region: 'r2c0',
        frame_id: 'f_chips',
        box_2d: [600, 120, 920, 520],
        fromWhole: false,
        hasTightBox: true,
      },
      {
        name: 'Marque Repere logo',
        confidence: 0.65,
        region: 'r0c1',
        frame_id: 'f_chips',
        box_2d: [180, 320, 380, 680],
        fromWhole: false,
        hasTightBox: true,
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe("Pom'Lisse Chips Paysannes Nature");
    expect(out[0].box_2d).toEqual(wholeBox);
  });

  it('runLiveCompareReg6Scan emits onProgress for whole, returns box_2d and meta.model', async () => {
    const img = await makeSyntheticJpeg(900, 1200);
    const stages: string[] = [];
    const fetchFn: Reg6FetchFn = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      const isWhole = String(body.messages?.[1]?.content?.[0]?.text || '').includes('FULL frame');
      if (isWhole) {
        return sseResponse(['{"items":[{"n":"Pom Lisse Chips Paysannes","c":0.95,"edible":true,"cat":"packaged_food","b":[80,60,940,920]}],"unreadable":[]}']);
      }
      return sseResponse(['{"items":[{"n":"potato chips","c":0.8,"edible":true,"cat":"packaged_food","b":[100,100,800,800]}],"unreadable":[]}']);
    };
    const res = await runLiveCompareReg6Scan({
      imagePayload: img,
      frameId: 'FRG_PROG_01',
      providers: { primary: VERCEL_EP, fallback: OPENKODO_EP },
      fetchFn,
      onProgress: (ev) => stages.push(ev.stage),
    });
    expect(stages).toContain('whole');
    expect(stages.filter((x) => x === 'region')).toHaveLength(6);
    expect(res.meta.model).toBe(VERCEL_EP.model);
    expect(res.items).toHaveLength(1);
    expect(res.items[0].box_2d).toEqual([80, 60, 940, 920]);
  });

  it('collapses partial tile boxes inside a 0.184-area whole-frame bag (Pom Lisse field repro)', () => {
    const out = dedupeReg6Items([
      {
        name: "Pom'Lisse Chips Paysannes Nature",
        confidence: 0.95,
        region: 'whole',
        frame_id: 'repro',
        box_2d: [400, 100, 800, 560], // area = 0.184
        fromWhole: true,
        hasTightBox: true,
      },
      {
        name: 'Monlisse Chips Paysannes (second bag)',
        confidence: 0.90,
        region: 'whole',
        frame_id: 'repro',
        box_2d: [400, 100, 800, 560],
        fromWhole: true,
        hasTightBox: true,
      },
      {
        name: 'Paysannes Nature potato chips',
        confidence: 0.90,
        region: 'r2c0',
        frame_id: 'repro',
        box_2d: [650, 94, 811, 524],
        fromWhole: false,
        hasTightBox: true,
      },
      {
        name: "Pom'Lisse Chips Paysannes",
        confidence: 0.95,
        region: 'r1c0',
        frame_id: 'repro',
        box_2d: [482, 0, 683, 524],
        fromWhole: false,
        hasTightBox: true,
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe("Pom'Lisse Chips Paysannes Nature");
    expect(out[0].box_2d).toEqual([400, 100, 800, 560]);
  });

  it('prefers specific product names over vague longer descriptions in dedupeReg6Items (#974)', () => {
    const out = dedupeReg6Items([
      {
        name: 'snack bag with peanut/nut graphic',
        confidence: 0.72,
        region: 'whole',
        frame_id: 'audit',
        box_2d: [120, 220, 520, 820],
        fromWhole: true,
        hasTightBox: true,
      },
      {
        name: 'Spicy Chickpeas',
        confidence: 0.92,
        region: 'r0c1',
        frame_id: 'audit',
        box_2d: [140, 240, 500, 800],
        fromWhole: false,
        hasTightBox: true,
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe('Spicy Chickpeas');

    const out2 = dedupeReg6Items([
      {
        name: 'green packaged snack (partially visible)',
        confidence: 0.65,
        region: 'whole',
        frame_id: 'audit',
        box_2d: [400, 80, 960, 820],
        fromWhole: true,
        hasTightBox: true,
      },
      {
        name: "Pom'Lisse Chips Paysannes",
        confidence: 0.94,
        region: 'r1c0',
        frame_id: 'audit',
        box_2d: [420, 100, 940, 800],
        fromWhole: false,
        hasTightBox: true,
      },
    ]);
    expect(out2).toHaveLength(1);
    expect(out2[0].name).toBe("Pom'Lisse Chips Paysannes");
  });

  it('prompts preserve original packaging language without invented foreign slash translations (#974)', async () => {
    const { REG6_IDENTIFY_PROMPT, REG6_TAP_IDENTIFY_PROMPT } = await import('./liveCompareReg6');
    const { foodCompareLiveSystemInstruction, foodCompareLivePass1SystemInstruction, foodCompareLiveSinglePassSystemInstruction } = await import('./liveCompareInstructions');
    for (const p of [
      REG6_IDENTIFY_PROMPT,
      REG6_TAP_IDENTIFY_PROMPT,
      foodCompareLiveSystemInstruction,
      foodCompareLivePass1SystemInstruction,
      foodCompareLiveSinglePassSystemInstruction,
    ]) {
      expect(p).not.toContain('Local Name / English Translation');
      expect(p.toLowerCase()).toMatch(/original language|printed packaging\/menu language/);
    }
  });

  it('#998 PR 3: positive food contract drops non-edible, bad category, missing box, and oversized unreadable without exclusion lists', async () => {
    const img = await makeSyntheticJpeg(900, 1200);
    const fetchFn: Reg6FetchFn = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      const isWhole = String(body.messages?.[1]?.content?.[0]?.text || '').includes('FULL frame');
      const payload = isWhole
        ? {
            items: [
              { n: 'tissue box', c: 0.95, edible: false, cat: 'packaged_food', b: [10, 10, 200, 200] },
              { n: 'mystery item', c: 0.9, edible: true, cat: 'furniture', b: [200, 200, 400, 400] },
              { n: 'no box bread', c: 0.9, edible: true, cat: 'bakery' },
              { n: 'Coca-Cola Goût Original', c: 0.94, edible: true, cat: 'drink', b: [200, 400, 800, 750] },
            ],
            unreadable: [
              { r: 'no box', reason: 'blurry', edible: true },
              { r: 'too big tile', reason: 'blurry', edible: true, b: [0, 0, 600, 600] },
              { r: 'non edible', reason: 'other', edible: false, b: [100, 100, 250, 250] },
              { r: 'small jar', reason: 'blurry', edible: true, b: [100, 100, 300, 300] },
            ],
          }
        : { items: [], unreadable: [] };
      return sseResponse([JSON.stringify(payload)]);
    };
    const res = await runLiveCompareReg6Scan({
      imagePayload: img,
      frameId: 'POS_01',
      providers: { primary: VERCEL_EP, fallback: null },
      fetchFn,
    });
    expect(res.items.map((x) => x.name)).toEqual(['Coca-Cola Goût Original']);
    expect(res.items[0].category).toBe('drink');
    expect(res.items[0].edible).toBe(true);
    expect(res.unreadable).toHaveLength(1);
    expect(res.unreadable[0].label).toBe('small jar');
  });

  it('fires whole-frame onProgress before slower region tiles complete and still merges all items (#974)', async () => {
    const sharp = (await import('sharp')).default;
    const png = await sharp({
      create: { width: 400, height: 600, channels: 3, background: { r: 220, g: 220, b: 220 } },
    }).jpeg().toBuffer();
    const dataUrl = `data:image/jpeg;base64,${png.toString('base64')}`;
    const events: string[] = [];
    let callIdx = 0;
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      const idx = callIdx++;
      const bodyStr = String(init?.body || '');
      const isWhole = bodyStr.includes('FULL frame');
      if (!isWhole) await new Promise((r) => setTimeout(r, 60));
      const payload = isWhole
        ? { items: [{ n: 'Spicy Chickpeas', c: 0.92, edible: true, cat: 'packaged_food', b: [40, 40, 280, 440] }], unreadable: [] }
        : idx === 6
          ? { items: [{ n: "Pom'Lisse Chips", c: 0.9, edible: true, cat: 'packaged_food', b: [200, 100, 800, 900] }], unreadable: [] }
          : { items: [], unreadable: [] };
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(payload) } }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };
    const res = await runLiveCompareReg6Scan({
      imagePayload: dataUrl,
      frameId: 'sub2s_test',
      providers: {
        primary: { name: 'vercel', baseUrl: 'https://example.test/v1', apiKey: 'test-key', model: 'deepseek/deepseek-v4.1-flash-1214' },
        fallback: null,
      },
      fetchFn: fakeFetch as any,
      onProgress: (ev) => events.push(`${ev.stage}:${ev.region}:${ev.items.length}`),
    });
    expect(events[0]).toBe('whole:whole:1');
    expect(res.items.some((it) => it.name === 'Spicy Chickpeas')).toBe(true);
    expect(res.items.some((it) => it.name === "Pom'Lisse Chips")).toBe(true);
    expect(res.meta.regionCount).toBe(6);
  });

  it('enforces edible flag on onProgress and honors tilesDelayMs head-start', async () => {
    const img = await sharp({
      create: { width: 400, height: 600, channels: 3, background: { r: 220, g: 220, b: 220 } },
    }).jpeg().toBuffer();
    const dataUrl = `data:image/jpeg;base64,${img.toString('base64')}`;
    const progressEvents: Array<{ stage: string; names: string[] }> = [];
    const callOrder: Array<{ isWhole: boolean; at: number }> = [];
    const t0 = Date.now();
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      const bodyStr = String(init?.body || '');
      const isWhole = bodyStr.includes('FULL frame');
      callOrder.push({ isWhole, at: Date.now() - t0 });
      if (isWhole) await new Promise((r) => setTimeout(r, 120));
      const payload = isWhole
        ? {
            items: [
              { n: 'water', c: 0.9, edible: false, cat: 'drink', b: [100, 100, 400, 400] },
              { n: 'brown liquid', c: 0.85, edible: false, cat: 'drink', b: [450, 100, 700, 400] },
              { n: 'nuts', c: 0.92, edible: true, cat: 'pantry_ingredient', b: [200, 500, 600, 850] },
            ],
            unreadable: [],
          }
        : { items: [], unreadable: [] };
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(payload) } }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };
    await runLiveCompareReg6Scan({
      imagePayload: dataUrl,
      frameId: 'progress_filter_headstart',
      tilesDelayMs: 60,
      providers: {
        primary: { name: 'vercel', baseUrl: 'https://example.test/v1', apiKey: 'test-key', model: 'deepseek/deepseek-v4.1-flash-1214' },
        fallback: null,
      },
      fetchFn: fakeFetch as any,
      onProgress: (ev) => progressEvents.push({ stage: ev.stage, names: ev.items.map((it) => it.name) }),
    });
    const wholeProgress = progressEvents.find((e) => e.stage === 'whole');
    expect(wholeProgress?.names).toEqual(['nuts']);
    const wholeCall = callOrder.find((c) => c.isWhole)!;
    const firstTileCall = callOrder.find((c) => !c.isWhole)!;
    expect(firstTileCall.at - wholeCall.at).toBeGreaterThanOrEqual(45);
  });

  it('chunks dense clinical ranking (>12 items) so every item receives per100/portionG/form (#998)', async () => {
    const items = Array.from({ length: 15 }, (_, i) => ({
      name: `Snack Item ${i + 1}`,
      confidence: 0.9,
      region: 'r0c0',
      frame_id: 'dense_rank',
    }));
    let calls = 0;
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      calls += 1;
      const bodyStr = String(init?.body || '');
      const userContent = String(JSON.parse(bodyStr).messages?.[1]?.content || ""); const matches = [...userContent.matchAll(/"(i\d+)"/g)].map((m) => m[1]);
      const uniqueIds = [...new Set(matches)];
      const ranked = uniqueIds.map((id, idx) => ({
        id,
        rank: idx + 1,
        level: idx % 3 === 0 ? 'good' : idx % 3 === 1 ? 'neutral' : 'warning',
        approxNutrients: { calories: 200, saturatedFat: 2, sodium: 300 },
        per100: { calories: 400, saturatedFat: 4, sodium: 600 },
        portionG: 50,
        form: 'packaged',
        short_reason: 'ok',
      }));
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ summary: 'Dense ok', recommendedId: uniqueIds[0], ranked }) } }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };
    const res = await runLiveCompareReg6ClinicalRank({
      frameId: 'dense_rank',
      items,
      providers: {
        primary: { name: 'vercel', baseUrl: 'https://example.test/v1', apiKey: 'test-key', model: 'deepseek/deepseek-v4.1-flash-1214' },
        fallback: null,
      },
      fetchFn: fakeFetch as any,
    });
    expect(calls).toBe(2);
    expect(res.ranked.length).toBe(15);
    expect(res.ranked[0].per100?.calories).toBe(400);
    expect(res.ranked[0].per100?.salt).toBeCloseTo(1.5, 3);
    expect(res.ranked[0].portionG).toBe(50);
    expect(res.ranked[0].form).toBe('packaged');
  });

  it('runLiveCompareReadLabel scales perServing to per100 and converts sodium mg to salt g (#998)', async () => {
    const img = await sharp({
      create: { width: 320, height: 480, channels: 3, background: { r: 250, g: 250, b: 250 } },
    }).jpeg().toBuffer();
    const fakeFetch = async () => {
      const payload = {
        hasLabel: true,
        productName: 'Test Crackers',
        basis: 'perServing',
        servingSizeG: 50,
        netWeightG: 200,
        calories: 220,
        saturatedFatG: 1.5,
        saltG: null,
        sodium: 300,
        sodiumUnit: 'mg',
        labelBox2d: [100, 100, 800, 900],
      };
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(payload) } }] })}\n\ndata: [DONE]\n\n`;
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };
    const res = await runLiveCompareReadLabel({
      imagePayload: `data:image/jpeg;base64,${img.toString('base64')}`,
      frameId: 'lbl_test',
      providers: {
        primary: { name: 'vercel', baseUrl: 'https://example.test/v1', apiKey: 'test-key', model: 'deepseek/deepseek-v4.1-flash-1214' },
        fallback: null,
      },
      fetchFn: fakeFetch as any,
    });
    expect(res.hasLabel).toBe(true);
    expect(res.productName).toBe('Test Crackers');
    expect(res.netWeightG).toBe(200);
    expect(res.per100?.calories).toBe(440);
    expect(res.per100?.saturatedFat).toBe(3);
    expect(res.per100?.salt).toBeCloseTo(1.5, 3);
    expect(res.labelBox2d).toEqual([100, 100, 800, 900]);
  });


  it('#998 PR 4: whole-frame decides objects; tile refines matching whole item and drops oversized unmatched tile', () => {
    const out = dedupeReg6Items([
      { name: 'Cola', confidence: 0.85, region: 'whole', frame_id: 'f1', box_2d: [150, 350, 820, 750], source: 'whole', edible: true, category: 'drink' },
      { name: 'Coca-Cola Goût Original', confidence: 0.96, region: 'r1c1', frame_id: 'f1', box_2d: [160, 360, 800, 740], source: 'tile', edible: true, category: 'drink' },
      { name: 'Tiny jam jar', confidence: 0.88, region: 'r0c0', frame_id: 'f1', box_2d: [20, 20, 180, 180], source: 'tile', edible: true, category: 'pantry_ingredient' },
      { name: 'Huge ghost tile', confidence: 0.8, region: 'r1c0', frame_id: 'f1', box_2d: [0, 0, 900, 800], source: 'tile', edible: true, category: 'packaged_food' },
    ]);
    expect(out.map((x) => x.name)).toEqual(['Coca-Cola Goût Original', 'Tiny jam jar']);
    expect(out[0].source).toBe('whole');
    expect(out[1].source).toBe('tile');
  });

  it('#998 PR 5: tap-identify sends marked full frame + zoomed crop and flags <0.72 as lowConfidence/suggestNameIt', async () => {
    const img = await makeSyntheticJpeg(1200, 1600);
    let imageCount = 0;
    const fetchFn: Reg6FetchFn = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      const parts = body.messages?.[1]?.content || [];
      imageCount = parts.filter((p: any) => p.type === 'image_url').length;
      return sseResponse(['{"items":[{"n":"chocolate cupcake","c":0.48,"edible":true,"cat":"bakery"}]}']);
    };
    const res = await runLiveCompareTapIdentify({
      imagePayload: img,
      tapX: 0.3,
      tapY: 0.75,
      frameId: 'TAP_LC_01',
      providers: { primary: VERCEL_EP, fallback: null },
      fetchFn,
    });
    expect(imageCount).toBe(2);
    expect(res.item).toBeNull();
    expect(res.lowConfidence).toBe(true);
    expect(res.suggestNameIt).toBe(true);
    expect(res.candidates[0].name).toBe('chocolate cupcake');
  });

  it('#998 PR 1/5: parseReg6Json recovers full PR 3 objects on loop-guarded and truncated JSON', () => {
    const truncated = '{"items":[{"n":"Coca-Cola","c":0.95,"edible":true,"cat":"drink","b":[100,200,700,800]},{"n":"Harrys Rustique","c":0.88,"edible":true,"cat":"bakery","b":[120,20,400,450]},{"n":"cut';
    const recTrunc = parseReg6Json(truncated, false);
    expect(recTrunc.status).toBe('truncated_recovered');
    expect(recTrunc.items).toEqual([
      { n: 'Coca-Cola', c: 0.95, edible: true, cat: 'drink', b: [100, 200, 700, 800] },
      { n: 'Harrys Rustique', c: 0.88, edible: true, cat: 'bakery', b: [120, 20, 400, 450] },
    ]);

    const looped = '{"items":[{"n":"milk","c":0.9,"edible":true,"cat":"drink","b":[10,10,50,50]},{"n":"milk","c":0.9,"edible":true,"cat":"drink","b":[10,10,50,50]}';
    const recLoop = parseReg6Json(looped, true);
    expect(recLoop.status).toBe('loop_recovered');
    expect(recLoop.items).toHaveLength(2);
    expect(recLoop.items[0].cat).toBe('drink');
  });

  it('#998 PR 4/5: dedupeReg6Items keeps whole-frame Coca-Cola over tile "orange beverage can"', () => {
    const out = dedupeReg6Items([
      { name: 'Coca-Cola', confidence: 0.96, region: 'whole', frame_id: 'f1', box_2d: [150, 200, 850, 750], edible: true, category: 'drink', source: 'whole', fromWhole: true, hasTightBox: true },
      { name: 'orange beverage can', confidence: 0.92, region: 'r1c0', frame_id: 'f1', box_2d: [170, 210, 840, 740], edible: true, category: 'drink', source: 'tile', fromWhole: false, hasTightBox: true },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe('Coca-Cola');
  });

  it('#998 PR 4/5: drops cropped-tile unreadable bokeh entries on single dominant close-up hero scenes', async () => {
    const img = await makeSyntheticJpeg(900, 1200);
    const fetchFn: Reg6FetchFn = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      const prompt = String(body.messages?.[1]?.content?.[0]?.text || '');
      if (prompt.includes('FULL frame')) {
        return sseResponse(['{"items":[{"n":"Coca-Cola","c":0.96,"edible":true,"cat":"drink","b":[190,200,760,800]}],"unreadable":[{"r":"side label","reason":"blurry","edible":true,"b":[200,200,320,300]}]}']);
      }
      return sseResponse(['{"items":[],"unreadable":[{"r":"blurred shelf items","reason":"blurry","edible":true,"b":[0,0,200,300]}]}']);
    };
    const res = await runLiveCompareReg6Scan({
      imagePayload: img,
      frameId: 'HERO_CLOSE',
      providers: { primary: VERCEL_EP, fallback: null },
      fetchFn,
      tilesDelayMs: 0,
    });
    expect(res.items).toHaveLength(1);
    expect(res.items[0].name).toBe('Coca-Cola');
    expect(res.unreadable).toHaveLength(1);
    expect(res.unreadable[0].region).toBe('whole');
  });
});

describe('#998 PR 4 incremental per-item streaming', () => {
  it('extracts each closed JSON item incrementally across chunk boundaries', () => {
    const p1 = '{"items":[{"n":"Spaghetti","c":0.95,"edible":true,"cat":"pantry_ingredient","b":[200,300,800,600]}';
    const r1 = extractIncrementalReg6Items(p1, 0);
    expect(r1.items).toHaveLength(1);
    expect(r1.items[0].n).toBe('Spaghetti');
    const p2 = p1 + ',{"n":"St Hubert 41","c":0.9,"edible":true,"cat":"packaged_food","b":[650,650,950,980]}]}';
    const r2 = extractIncrementalReg6Items(p2, r1.nextIndex);
    expect(r2.items).toHaveLength(1);
    expect(r2.items[0].n).toBe('St Hubert 41');
  });

  it('emits whole-frame items incrementally before the stream finishes', async () => {
    const img = await makeSyntheticJpeg(900, 1200);
    const seenEvents: Array<{ name: string; incremental?: boolean }> = [];
    const fetchFn: Reg6FetchFn = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      const prompt = String(body.messages?.[1]?.content?.[0]?.text || '');
      if (prompt.includes('FULL frame')) {
        return sseResponse([
          '{"items":[{"n":"Spaghetti","c":0.95,"edible":true,"cat":"pantry_ingredient","b":[200,300,800,600]}',
          ',{"n":"Chickpeas","c":0.92,"edible":true,"cat":"pantry_ingredient","b":[400,50,800,300]}]}',
        ]);
      }
      return sseResponse(['{"items":[],"unreadable":[]}']);
    };
    await runLiveCompareReg6Scan({
      imagePayload: img,
      frameId: 'STREAM_WHOLE',
      providers: { primary: VERCEL_EP, fallback: null },
      fetchFn,
      tilesDelayMs: 0,
      onProgress: (ev) => {
        if (ev.stage === 'whole') {
          for (const it of ev.items) seenEvents.push({ name: it.name, incremental: ev.incremental });
        }
      },
    });
    expect(seenEvents).toEqual([
      { name: 'Spaghetti', incremental: true },
      { name: 'Chickpeas', incremental: true },
    ]);
  });
});

describe('#998 positive food contract & Pass 2 nonFoodIds veto', () => {
  it('instructs vision prompts to omit non-food objects even with legible labels', () => {
    expect(REG6_IDENTIFY_PROMPT).toContain('antiseptics');
    expect(REG6_IDENTIFY_PROMPT).toContain('Never emit a non-food item');
    expect(REG6_TAP_IDENTIFY_PROMPT).toContain('antiseptics');
  });

  it('omits non-food items reported via nonFoodIds or edible:false from ranked[] and recommendedId', async () => {
    const fetchFn: Reg6FetchFn = async () =>
      sseResponse([
        JSON.stringify({
          ranked: [
            {
              id: 'i1',
              label: 'Spaghetti',
              rank: 1,
              level: 'good',
              approxNutrients: { calories: 280, saturatedFat: 0.3, sodium: 5 },
              per100: { calories: 350, saturatedFat: 0.4, sodium: 6 },
              portionG: 80,
              form: 'packaged',
              short_reason: 'Low sat fat and sodium',
            },
            {
              id: 'i3',
              label: 'Hand Sanitizer',
              edible: false,
              rank: 2,
              level: 'neutral',
              approxNutrients: { calories: 0, saturatedFat: 0, sodium: 0 },
              short_reason: 'Not food',
            },
          ],
          nonFoodIds: ['i2'],
          summary: 'Spaghetti is the only edible option.',
          recommendedId: 'i2',
        }),
      ]);

    const res = await runLiveCompareReg6ClinicalRank({
      frameId: 'kf_4',
      items: [
        { name: 'Spaghetti', confidence: 0.95, region: 'whole', frame_id: 'kf_4' },
        { name: 'Biseptine', confidence: 0.9, region: 'r1c1', frame_id: 'kf_4' },
        { name: 'Hand Sanitizer', confidence: 0.85, region: 'r0c1', frame_id: 'kf_4' },
      ],
      providers: { primary: VERCEL_EP, fallback: null },
      fetchFn,
    });

    expect(res.ranked.map((r) => r.label)).toEqual(['Spaghetti']);
    expect(res.nonFoodIds).toEqual(['i2', 'i3']);
    expect(res.nonFoodLabels).toEqual(['Biseptine', 'Hand Sanitizer']);
    expect(res.recommendedId).toBe('i1');
  });
});

describe('extractReg6Usage (#998 PR 5)', () => {
  it('prefers exact gateway cost and separates cached vs uncached input tokens', () => {
    const u = extractReg6Usage(
      {
        prompt_tokens: 680,
        completion_tokens: 150,
        total_tokens: 830,
        cost: 0.0000135552,
        gateway_cost: 0.0000135552,
        prompt_tokens_details: { cached_tokens: 384 },
        completion_tokens_details: { reasoning_tokens: 0 },
      },
      { finalProvider: 'token-pass', gatewayCost: '0.0000135552' },
      'deepseek/deepseek-v4.1-flash-1214',
    );
    expect(u).toEqual({
      inputTokens: 296,
      cachedInputTokens: 384,
      outputTokens: 150,
      reasoningTokens: 0,
      totalTokens: 830,
      costUsd: 0.0000135552,
      costSource: 'gateway',
    });
  });

  it('falls back to verified token-pass rates when gateway cost is omitted', () => {
    const u = extractReg6Usage(
      {
        prompt_tokens: 1000,
        completion_tokens: 100,
        total_tokens: 1100,
        prompt_tokens_details: { cached_tokens: 400 },
      },
      {},
      'deepseek/deepseek-v4.1-flash-1214',
    );
    expect(u?.costSource).toBe('computed');
    expect(u?.inputTokens).toBe(600);
    expect(u?.costUsd).toBeCloseTo(600 * 0.015 / 1e6 + 400 * 0.0003 / 1e6 + 100 * 0.06 / 1e6, 12);
  });
});

describe('runLiveCompareReg6NutritionEstimate (#998 PR 6)', () => {
  it('splits items into parallel chunks of 4-5 and returns compact per100/portionG/form keyed by itemId', async () => {
    const chunkSizes: number[] = [];
    const fetchFn = async (_url: string, init?: RequestInit) => {
      const parsedBody = JSON.parse(String(init?.body || '{}'));
      const rawContent = parsedBody.messages?.[1]?.content;
      const userText = typeof rawContent === 'string' ? rawContent : String(rawContent?.[0]?.text || '');
      const m = userText.match(/Items JSON:\n(\[.*?\])\n/s);
      const batch = m ? JSON.parse(m[1]) : [];
      chunkSizes.push(batch.length);
      const payload = {
        items: batch
          .filter((b: any) => b.id !== 'it_bad')
          .map((b: any) => ({
            id: b.id,
            per100: { calories: 42, saturatedFat: 0, sodium: 4, addedSugar: 10.6, transFat: 0 },
            portionG: 330,
            form: 'drink',
          })),
        nonFoodIds: batch.some((b: any) => b.id === 'it_bad') ? ['it_bad'] : [],
      };
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(payload) } }],
        usage: { prompt_tokens: 180, completion_tokens: 90, total_tokens: 270, cost: 0.0000081 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const items = [
      { id: 'it_1', label: 'Coca-Cola' },
      { id: 'it_2', label: 'Sprite' },
      { id: 'it_3', label: 'Fanta' },
      { id: 'it_4', label: 'Pepsi' },
      { id: 'it_5', label: 'Oasis' },
      { id: 'it_bad', label: 'Biseptine' },
    ];
    const res = await runLiveCompareReg6NutritionEstimate({
      frameId: 'nut_t1',
      items,
      providers: { primary: VERCEL_EP, fallback: null },
      fetchFn: fetchFn as any,
    });
    expect(chunkSizes).toEqual([4, 2]);
    expect(res.meta.chunkCount).toBe(2);
    expect(res.nonFoodIds).toEqual(['it_bad']);
    expect(res.estimates).toHaveLength(5);
    expect(res.estimates[0].per100.addedSugar).toBe(10.6);
    expect(res.estimates[0].per100.salt).toBeCloseTo(0.01, 3);
    expect(res.calls).toHaveLength(2);
  });
});

describe('#998 PR 10 observed details handoff & realistic servings', () => {
  it('parses compact/long detail keys, preserves unknown defaults, and merges non-unknown in dedupeReg6Items', () => {
    const parsed = parseReg6Json(JSON.stringify({
      items: [{
        n: 'dark beans',
        c: 0.9,
        edible: true,
        cat: 'pantry_ingredient',
        b: [300, 300, 700, 600],
        st: 'dried',
        ctr: 'glass_jar',
        pt: 'legumes',
        txt: 'unknown',
        br: '',
      }],
      unreadable: [],
    }));
    expect(parsed.items[0].details).toEqual({
      state: 'dried',
      container: 'glass_jar',
      productType: 'legumes',
      visibleText: 'unknown',
      brand: 'unknown',
    });

    const inc = extractIncrementalReg6Items(
      '{"items":[{"n":"Nacho Cheese","c":0.9,"edible":true,"cat":"packaged_food","b":[100,100,500,500],"st":"baked","ctr":"bag","pt":"tortilla chips","txt":"Nacho Cheese","br":"Doritos"},',
    );
    expect(inc.items).toHaveLength(1);
    expect(inc.items[0].details?.productType).toBe('tortilla chips');
    expect(inc.items[0].details?.brand).toBe('Doritos');

    const deduped = dedupeReg6Items([
      {
        name: 'dark beans',
        confidence: 0.85,
        region: 'whole',
        frame_id: 'f1',
        box_2d: [300, 300, 700, 600],
        edible: true,
        category: 'pantry_ingredient',
        fromWhole: true,
        details: { state: 'unknown', container: 'glass_jar', productType: 'unknown', visibleText: 'unknown', brand: 'unknown' },
      },
      {
        name: 'dark beans',
        confidence: 0.9,
        region: 'r1c1',
        frame_id: 'f1',
        box_2d: [305, 305, 695, 595],
        edible: true,
        category: 'pantry_ingredient',
        fromWhole: false,
        details: { state: 'dried', container: 'unknown', productType: 'legumes', visibleText: 'unknown', brand: 'unknown' },
      },
    ]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0].details).toEqual({
      state: 'dried',
      container: 'glass_jar',
      productType: 'legumes',
      visibleText: 'unknown',
      brand: 'unknown',
    });
  });

  it('forwards state, container, productType, visibleText, and brand (with unknown defaults) to estimator prompt', async () => {
    let sentUserText = '';
    const fetchFn = async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      sentUserText = typeof body.messages?.[1]?.content === 'string' ? body.messages[1].content : '';
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          items: [{ id: 'it_1', per100: { calories: 333, saturatedFat: 0.2, sodium: 10, addedSugar: 0, transFat: 0 }, portionG: 60, form: 'loose' }],
          nonFoodIds: [],
        }) } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const res = await runLiveCompareReg6NutritionEstimate({
      frameId: 'pr10_t1',
      items: [{ id: 'it_1', label: 'dark beans', category: 'pantry_ingredient', state: 'dried', container: 'glass_jar' }],
      providers: { primary: VERCEL_EP, fallback: null },
      fetchFn: fetchFn as any,
    });
    expect(sentUserText).toContain('"state":"dried"');
    expect(sentUserText).toContain('"container":"glass_jar"');
    expect(sentUserText).toContain('"productType":"unknown"');
    expect(sentUserText).toContain('"visibleText":"unknown"');
    expect(sentUserText).toContain('"brand":"unknown"');
    expect(res.estimates[0].per100.calories).toBe(333);
    expect(res.estimates[0].portionG).toBe(60);
  });
});
