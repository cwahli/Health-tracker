import { describe, it, expect, vi } from 'vitest';
import { runLiveCompareScan, runLiveCompareScanStream, isGenericContainerLabel } from './liveCompareScan.js';
import {
  foodCompareLiveResponseSchema,
  foodCompareLivePass1ResponseSchema,
  foodCompareLivePass2ResponseSchema,
} from './liveCompareSchema.js';
import {
  foodCompareLiveSystemInstruction,
  foodCompareLivePass1SystemInstruction,
  foodCompareLiveSinglePassSystemInstruction,
} from './liveCompareInstructions.js';
import type { LiveCompareStreamEvent } from '../../liveCompare/progressiveStream.js';

/**
 * Contract #934 / M0a #935 red proof.
 *
 * These tests pin the four M0a invariants before the implementation exists:
 *  1. the live scan rides buildNutritionTargetStatus (targets, not a stale block)
 *  2. output is CAPPED: per-item id+label+box_2d for every visible item, full
 *     rank/level/nutrients/reason only for top-N (+ worst callouts)
 *  3. Compare stays NON-ADDITIVE (evaluation only, candidate choices)
 *  4. zero barcode / Open Food Facts / external catalog calls
 */

const IMG = ['data:image/jpeg;base64,AAAA'];

const VALID_LLM_JSON = JSON.stringify({
  summary: 'Two candidate products.',
  recommendedId: 'i1',
  items: [
    { id: 'i1', label: 'Oat Bar / Bar Oat', box_2d: [10, 20, 300, 400], sourceImageIndex: 0 },
    { id: 'i2', label: 'Choco Bar / Bar Cokelat', box_2d: [500, 100, 900, 600], sourceImageIndex: 0 },
  ],
  ranked: [
    { id: 'i1', rank: 1, level: 'good', approxNutrients: { calories: 120, protein: 4 }, short_reason: 'Lower sugar.' },
    { id: 'i2', rank: 2, level: 'alert', approxNutrients: { calories: 240, addedSugar: 18 }, short_reason: 'Sugar spike.' },
  ],
});

function fakeLLM(payload: any = VALID_LLM_JSON, calls: any[] = []) {
  return async (args: any) => {
    calls.push(args);
    return typeof payload === 'string' ? payload : JSON.stringify(payload);
  };
}

describe('runLiveCompareScan (M0a #935)', () => {
  it('injects buildNutritionTargetStatus from logs + explicit targets', async () => {
    const calls: any[] = [];
    await runLiveCompareScan({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      foodLogs: [{ date: '2026-12-21', nutrients: { calories: 900, sodium: 1800 } }],
      dailyNutrientTargets: { calories: 1800, sodium: 2300 },
      todayStr: '2026-12-21',
      callUnifiedLLM: fakeLLM(VALID_LLM_JSON, calls),
    });

    expect(calls).toHaveLength(1);
    const instruction = String(calls[0].systemInstruction || '');
    expect(instruction).toContain('NUTRITIONAL TARGET STATUS');
    expect(instruction).toContain('Calorie (900kcal - 50% under)');
    expect(instruction).toContain('Sodium (1800mg');
    expect(calls[0].responseSchema).toBe(foodCompareLiveResponseSchema);
  });

  it('caps detail to top-N + worst callouts while every item keeps a 0-1000 box_2d', async () => {
    const llmPayload = {
      summary: 'Crowded shelf.',
      recommendedId: 'a',
      items: [
        { id: 'a', label: 'A / A', box_2d: [-20, 5, 1200, 900], sourceImageIndex: 0 },
        { id: 'b', label: 'B / B', box_2d: [100, 200, 300], sourceImageIndex: 7 },
        { id: 'c', label: 'C / C', box_2d: [400, 500, 600, 700], sourceImageIndex: 0 },
        { id: 'd', label: 'D / D', box_2d: [700, 100, 900, 300], sourceImageIndex: 0 },
      ],
      ranked: [
        { id: 'a', rank: 1, level: 'good', approxNutrients: { calories: 100 }, short_reason: 'r1' },
        { id: 'b', rank: 2, level: 'neutral', approxNutrients: { calories: 150 }, short_reason: 'r2' },
        { id: 'c', rank: 3, level: 'warning', approxNutrients: { calories: 200 }, short_reason: 'r3' },
        { id: 'c', rank: 4, level: 'alert', approxNutrients: { calories: 300 }, short_reason: 'r4' },
        { id: 'b', rank: 5, level: 'alert', approxNutrients: { calories: 350 }, short_reason: 'r5' },
        { id: 'a', rank: 6, level: 'alert', approxNutrients: { calories: 400 }, short_reason: 'r6' },
        { id: 'ghost', rank: 7, level: 'alert', approxNutrients: { calories: 900 }, short_reason: 'ghost' },
        { id: 'd', rank: 8, level: 'alert', approxNutrients: { calories: 500 }, short_reason: 'r8' },
      ],
    };

    const out = await runLiveCompareScan({
      imagePayloads: ['data:image/jpeg;base64,AAAA', 'data:image/jpeg;base64,BBBB'],
      userProfile: { language: 'en' },
      topN: 3,
      worstCallouts: 2,
      callUnifiedLLM: fakeLLM(llmPayload),
    });

    // Every visible item keeps id + label + a normalized 4-int box.
    expect(out.items).toHaveLength(4);
    for (const item of out.items) {
      expect(typeof item.id).toBe('string');
      expect(item.label).toBeTruthy();
      expect(item.box_2d).toHaveLength(4);
      const [ymin, xmin, ymax, xmax] = item.box_2d;
      for (const v of item.box_2d) {
        expect(Number.isInteger(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1000);
      }
      expect(ymin).toBeLessThanOrEqual(ymax);
      expect(xmin).toBeLessThanOrEqual(xmax);
    }
    // Clamped, not dropped.
    expect(out.items[0].box_2d).toEqual([0, 5, 1000, 900]);
    // sourceImageIndex clamps to the supplied image count.
    expect(out.items[1].sourceImageIndex).toBe(1);

    // Detail is capped: top-3 + at most 2 worst callouts, no ghost ids.
    expect(out.ranked.length).toBeLessThanOrEqual(5);
    expect(out.ranked.map((r) => r.rank).slice(0, 3)).toEqual([1, 2, 3]);
    expect(out.ranked.some((r) => r.id === 'ghost')).toBe(false);
    expect(out.ranked.some((r) => r.level === 'alert')).toBe(true);
    expect(out.meta.droppedRanked).toBeGreaterThanOrEqual(1);
  });

  it('keeps only the 10 allowance nutrient keys in ranked detail', async () => {
    const out = await runLiveCompareScan({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      callUnifiedLLM: fakeLLM({
        summary: 's',
        recommendedId: 'i1',
        items: [{ id: 'i1', label: 'L', box_2d: [0, 0, 10, 10], sourceImageIndex: 0 }],
        ranked: [{
          id: 'i1', rank: 1, level: 'good', short_reason: 'r',
          approxNutrients: { calories: 1, protein: 2, sodium: 3, selenium: 99, vitaminB12: 88 },
        }],
      }),
    });
    const keys = Object.keys(out.ranked[0].approxNutrients).sort();
    expect(keys).toEqual([
      'addedSugar', 'calories', 'carbohydrates', 'potassium', 'protein',
      'saturatedFat', 'sodium', 'solubleFibre', 'totalFibre', 'transFat',
    ]);
  });

  it('keeps Compare non-additive (evaluation only, candidate choices)', () => {
    expect(foodCompareLiveSystemInstruction).toContain('EVALUATION ONLY');
    expect(foodCompareLiveSystemInstruction).toMatch(/candidate choices/i);
    expect(foodCompareLiveSystemInstruction).toMatch(/never sum|do not calculate composite meal totals/i);
    expect(foodCompareLiveSystemInstruction).not.toMatch(/log the meal|sum the meal totals/i);
  });

  it('tells the model to reject empty / non-food scenes without inventing items', () => {
    expect(foodCompareLiveSystemInstruction).toMatch(/EMPTY \/ NON-FOOD SCENES/);
    expect(foodCompareLiveSystemInstruction).toMatch(/drawers?|panels?/i);
    expect(foodCompareLiveSystemInstruction).toMatch(/return items: \[\]/i);
  });

  it('excludes kettles, water pitchers/carafes, empty jugs and plain tap water unless the user asks about water/drinks', () => {
    const instruction = foodCompareLiveSystemInstruction;
    expect(instruction).toMatch(/electric kettles/i);
    expect(instruction).toMatch(/water pitchers\/carafes/i);
    expect(instruction).toMatch(/empty jugs/i);
    expect(instruction).toMatch(/plain tap water/i);
    expect(instruction).toMatch(/exclude[\s\S]*from candidates and ranking/i);
    expect(instruction).toMatch(/unless the user explicitly asks about water\/drinks/i);
  });

  it('invariant 7 forbids generic container-only candidates unless the food is named', () => {
    for (const instruction of [
      foodCompareLiveSystemInstruction,
      foodCompareLivePass1SystemInstruction,
      foodCompareLiveSinglePassSystemInstruction,
    ]) {
      expect(instruction).toMatch(/GENERIC CONTAINERS \/ UTENSILS/);
      expect(instruction).toMatch(/ramekin/i);
      expect(instruction).toMatch(/tupperware/i);
      expect(instruction).toMatch(/Mustard Jar/);
      expect(instruction).toMatch(/Bouteille \/ Bottle/);
    }
  });

  it('demotes a generic container #1 recommendation when a real food is ranked', async () => {
    const out = await runLiveCompareScan({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      callUnifiedLLM: fakeLLM({
        summary: 'Shelf.',
        recommendedId: 'i1',
        items: [
          { id: 'i1', label: 'Ramekin / Small Cup', box_2d: [0, 0, 100, 100], sourceImageIndex: 0 },
          { id: 'i2', label: 'Bouteille / Bottle', box_2d: [100, 0, 200, 100], sourceImageIndex: 0 },
          { id: 'i3', label: 'Greek Yogurt / Yogurt', box_2d: [200, 0, 300, 100], sourceImageIndex: 0 },
          { id: 'i4', label: 'Mustard Jar / Moutarde', box_2d: [300, 0, 400, 100], sourceImageIndex: 0 },
        ],
        ranked: [
          { id: 'i1', rank: 1, level: 'good', approxNutrients: { protein: 1 }, short_reason: 'Generic cup.' },
          { id: 'i2', rank: 2, level: 'good', approxNutrients: {}, short_reason: 'Bottle.' },
          { id: 'i3', rank: 3, level: 'good', approxNutrients: { protein: 10 }, short_reason: 'High protein.' },
          { id: 'i4', rank: 4, level: 'warning', approxNutrients: { sodium: 300 }, short_reason: 'High sodium.' },
        ],
      }),
    });
    expect(out.recommendedId).toBe('i3');
    expect(out.ranked.map((r) => r.id).slice(0, 1)).toEqual(['i3']);
    expect(out.ranked[0].rank).toBe(1);
    expect(out.ranked.slice(2).map((r) => r.id).sort()).toEqual(['i1', 'i2']);
    expect(out.ranked.find((r) => r.id === 'i1')!.rank).toBeGreaterThan(1);
  });

  it('treats an unnamed "Packaged Food" label as a generic container', () => {
    expect(isGenericContainerLabel('Packaged Food / Packaged Food')).toBe(true);
    expect(isGenericContainerLabel('Packaged cheese / Fromage emballé')).toBe(false);
    expect(isGenericContainerLabel('Frozen food in plastic bag / Frozen food')).toBe(true);
    expect(isGenericContainerLabel('Frozen fish fillets in bag')).toBe(false);
  });

  it('normalizes an empty-scene scan to zero items and an empty recommendation', async () => {
    const out = await runLiveCompareScan({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      callUnifiedLLM: fakeLLM({ summary: 'No edible food visible.', recommendedId: '', items: [], ranked: [] }),
    });
    expect(out.items).toEqual([]);
    expect(out.ranked).toEqual([]);
    expect(out.recommendedId).toBe('');
  });

  it('ignores a non-array biomarkersNeedingImprovement payload instead of crashing', async () => {
    // Regression: AppShell passes the raw biomarker value map; the API must
    // not throw `.map is not a function` and fail the whole live scan.
    const calls: any[] = [];
    const out = await runLiveCompareScan({
      imagePayloads: IMG,
      userProfile: { language: 'en', topNutrientsToMonitor: ['sodium'] },
      biomarkersNeedingImprovement: { ldl: 132, vitamin_d: 17 } as any,
      callUnifiedLLM: fakeLLM(VALID_LLM_JSON, calls),
    });
    expect(out.items.length).toBeGreaterThan(0);
    expect(String(calls[0].systemInstruction || '')).not.toContain('PATIENT CONTEXT');
  });

  it('injects at-risk biomarkers when supplied as an array of strings', async () => {
    const calls: any[] = [];
    await runLiveCompareScan({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      biomarkersNeedingImprovement: ['LDL-C is high (4.5 mmol/L)'],
      callUnifiedLLM: fakeLLM(VALID_LLM_JSON, calls),
    });
    expect(String(calls[0].systemInstruction || '')).toContain('LDL-C (high)');
  });

  it('makes zero barcode / Open Food Facts / external catalog calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((() => {
      throw new Error('network access is forbidden in the live compare scan');
    }) as any);
    try {
      await runLiveCompareScan({
        imagePayloads: IMG,
        userProfile: { language: 'en' },
        callUnifiedLLM: fakeLLM(),
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});


describe('runLiveCompareScanStream (two-pass progressive, Contract #934 follow-up)', () => {
  const PASS1_CHUNKS = [
    '{"items":[{"id":"i1","label":"Oats / Oat","box_2d":[10,20,300,400],"rank":2,"level":"warning"},',
    '{"id":"i2","label":"Chips / Keripik","box_2d":[500,100,900,600],"rank":1,"level":"good"}]}',
  ];
  const PASS2_JSON = JSON.stringify({
    summary: 'Chips / Keripik is the better pick today (evaluation only).',
    recommendedId: 'i2',
    ranked: [
      {
        id: 'i2', rank: 1, level: 'good', short_reason: 'Lower sodium.',
        approxNutrients: { calories: 160, protein: 6, sodium: 120, traceZinc: 999 },
      },
      {
        id: 'i1', rank: 2, level: 'alert', short_reason: 'Higher added sugar.',
        approxNutrients: { calories: 320, addedSugar: 14, sodium: 480 },
      },
    ],
  });

  it('emits item events, pass1_complete with coarse manifest, then text-only Pass 2 enrichment', async () => {
    const calls: any[] = [];
    const events: LiveCompareStreamEvent[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((() => {
      throw new Error('network access is forbidden in the live compare scan');
    }) as any);
    try {
      const out = await runLiveCompareScanStream({
        imagePayloads: IMG,
        userProfile: { language: 'en' },
        foodLogs: [{ date: '2026-12-21', nutrients: { calories: 900, sodium: 1800 } }],
        dailyNutrientTargets: { calories: 1800, sodium: 2300 },
        todayStr: '2026-12-21',
        onEvent: (ev) => { events.push(ev); },
        callUnifiedLLM: async (args: any) => {
          calls.push(args);
          if (args.logStagePrefix === 'compare_live_pass1') {
            args.onStream?.('{"items":[{"id":"thought-only"', true);
            for (const c of PASS1_CHUNKS) {
              args.onStream?.(c, false);
            }
            return PASS1_CHUNKS.join('');
          }
          // Pass 2 must start only after pass1_complete was delivered.
          expect(events.map((e) => e.type)).toEqual(['item', 'item', 'pass1_complete']);
          return PASS2_JSON;
        },
      });

      expect(calls).toHaveLength(2);
      expect(calls[0].responseSchema).toBe(foodCompareLivePass1ResponseSchema);
      expect(calls[0].skipThinking).toBe(true);
      expect(calls[0].onStream).toBeTypeOf('function');
      expect(calls[1].responseSchema).toBe(foodCompareLivePass2ResponseSchema);
      expect(calls[1].skipThinking).toBe(true);
      // Pass 2 is text-only by default (fastest viable) but reuses the target status.
      expect(calls[1].imagePayloads).toEqual([]);
      expect(String(calls[1].systemInstruction)).toContain('NUTRITIONAL TARGET STATUS');
      expect(String(calls[1].promptText)).toContain('Oats / Oat');
      expect(String(calls[1].promptText)).toContain('Chips / Keripik');

      expect(events.map((e) => e.type)).toEqual([
        'item', 'item', 'pass1_complete', 'pass2_complete',
      ]);
      const items = events.filter((e) => e.type === 'item') as Extract<LiveCompareStreamEvent, { type: 'item' }>[];
      expect(items.map((e) => e.item.id)).toEqual(['i1', 'i2']);
      expect(items[0].item).toMatchObject({
        id: 'i1', label: 'Oats / Oat', box_2d: [10, 20, 300, 400], rank: 2, level: 'warning',
      });

      const p1 = events[2] as Extract<LiveCompareStreamEvent, { type: 'pass1_complete' }>;
      expect(p1.manifest.items.map((it) => it.id)).toEqual(['i1', 'i2']);
      expect(p1.manifest.recommendedId).toBe('i2');
      // Coarse manifest carries no nutrition/reason yet.
      expect(p1.manifest.ranked.every((r) => Object.keys(r.approxNutrients).length === 0)).toBe(true);
      expect(p1.meta?.itemCount).toBe(2);
      expect(typeof p1.meta?.ttfiMs).toBe('number');
      expect(typeof p1.meta?.pass1Ms).toBe('number');

      const p2 = events[3] as Extract<LiveCompareStreamEvent, { type: 'pass2_complete' }>;
      expect(p2.manifest.ranked).toHaveLength(2);
      const top = p2.manifest.ranked.find((r) => r.rank === 1)!;
      expect(top.id).toBe('i2');
      expect(top.short_reason).toBe('Lower sodium.');
      expect(Object.keys(top.approxNutrients).sort()).toEqual([
        'addedSugar', 'calories', 'carbohydrates', 'potassium', 'protein',
        'saturatedFat', 'sodium', 'solubleFibre', 'totalFibre', 'transFat',
      ]);
      expect(top.approxNutrients.calories).toBe(160);
      expect((top.approxNutrients as any).traceZinc).toBeUndefined();
      expect(p2.manifest.summary).toContain('evaluation only');
      expect(p2.meta?.mode).toBe('text');
      expect(out.pass1.items).toHaveLength(2);
      expect(out.pass2?.ranked.find((r) => r.id === 'i1')?.short_reason).toBe('Higher added sugar.');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('pass2Vision:true sends the frame in Pass 2 and reports mode=vision', async () => {
    const calls: any[] = [];
    const events: LiveCompareStreamEvent[] = [];
    await runLiveCompareScanStream({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      pass2Vision: true,
      onEvent: (ev) => { events.push(ev); },
      callUnifiedLLM: async (args: any) => {
        calls.push(args);
        if (args.logStagePrefix === 'compare_live_pass1') {
          for (const c of PASS1_CHUNKS) args.onStream?.(c, false);
          return PASS1_CHUNKS.join('');
        }
        return PASS2_JSON;
      },
    });
    expect(calls[1].imagePayloads).toEqual(IMG);
    const p2 = events[events.length - 1] as Extract<LiveCompareStreamEvent, { type: 'pass2_complete' }>;
    expect(p2.meta?.mode).toBe('vision');
  });

  it('keeps the coarse manifest when Pass 2 fails (honest degraded pass2_complete)', async () => {
    const events: LiveCompareStreamEvent[] = [];
    await runLiveCompareScanStream({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      onEvent: (ev) => { events.push(ev); },
      callUnifiedLLM: async (args: any) => {
        if (args.logStagePrefix === 'compare_live_pass1') {
          for (const c of PASS1_CHUNKS) args.onStream?.(c, false);
          return PASS1_CHUNKS.join('');
        }
        throw new Error('pass2 timeout');
      },
    });
    expect(events.map((e) => e.type)).toEqual(['item', 'item', 'pass1_complete', 'pass2_complete']);
    const p2 = events[3] as Extract<LiveCompareStreamEvent, { type: 'pass2_complete' }>;
    expect((p2.meta as any)?.degraded).toBe(true);
    expect(p2.manifest.items.map((it) => it.id)).toEqual(['i1', 'i2']);
    expect(p2.manifest.ranked.find((r) => r.rank === 1)?.id).toBe('i2');
  });

  it('salvages items from a truncated stream that throws after delivering chunks', async () => {
    const events: LiveCompareStreamEvent[] = [];
    const calls: any[] = [];
    const out = await runLiveCompareScanStream({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      onEvent: (ev) => { events.push(ev); },
      callUnifiedLLM: async (args: any) => {
        calls.push(args);
        if (args.logStagePrefix === 'compare_live_pass1') {
          args.onStream?.(PASS1_CHUNKS[0], false);
          args.onStream?.(PASS1_CHUNKS[1], false);
          throw new Error('Incomplete JSON segment at the end');
        }
        return PASS2_JSON;
      },
    });
    expect(calls).toHaveLength(2);
    expect(events.map((e) => e.type)).toEqual(['item', 'item', 'pass1_complete', 'pass2_complete']);
    const p1 = events[2] as Extract<LiveCompareStreamEvent, { type: 'pass1_complete' }>;
    expect(p1.manifest.items.map((it) => it.id)).toEqual(['i1', 'i2']);
    expect(out.pass1.items).toHaveLength(2);
  });

  it('skips Pass 2 for an empty scene and emits only pass1_complete with zero items', async () => {
    const events: LiveCompareStreamEvent[] = [];
    let calls = 0;
    const out = await runLiveCompareScanStream({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      onEvent: (ev) => { events.push(ev); },
      callUnifiedLLM: async (args: any) => {
        calls += 1;
        args.onStream?.('{"items":[]}', false);
        return '{"items":[]}';
      },
    });
    expect(calls).toBe(1);
    expect(events.map((e) => e.type)).toEqual(['pass1_complete']);
    const p1 = events[0] as Extract<LiveCompareStreamEvent, { type: 'pass1_complete' }>;
    expect(p1.manifest.items).toEqual([]);
    expect(p1.manifest.ranked).toEqual([]);
    expect(out.pass2).toBeUndefined();
  });

  it('bounds a hung Pass 2: emits degraded pass2_complete and resolves so the NDJSON stream closes', async () => {
    const events: LiveCompareStreamEvent[] = [];
    const startedAt = Date.now();
    const out = await runLiveCompareScanStream({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      pass2TimeoutMs: 40,
      onEvent: (ev) => { events.push(ev); },
      callUnifiedLLM: async (args: any) => {
        if (args.logStagePrefix === 'compare_live_pass1') {
          for (const c of PASS1_CHUNKS) args.onStream?.(c, false);
          return PASS1_CHUNKS.join('');
        }
        return new Promise(() => { /* hung Pass 2 */ });
      },
    });
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(events.map((e) => e.type)).toEqual(['item', 'item', 'pass1_complete', 'pass2_complete']);
    const p2 = events[3] as Extract<LiveCompareStreamEvent, { type: 'pass2_complete' }>;
    expect((p2.meta as any)?.degraded).toBe(true);
    expect(String((p2.meta as any)?.error || '')).toContain('pass2_timeout');
    expect(p2.manifest.items.map((it) => it.id)).toEqual(['i1', 'i2']);
    expect(out.pass2?.meta.degraded).toBe(true);
  });

  it('bounds a hung single-call stream that emitted items: keeps coarse manifest and emits pass2_complete', async () => {
    const events: LiveCompareStreamEvent[] = [];
    const out = await runLiveCompareScanStream({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      singleCall: true,
      singleCallTimeoutMs: 40,
      onEvent: (ev) => { events.push(ev); },
      callUnifiedLLM: async (args: any) => {
        args.onStream?.('{"items":[{"id":"i1","label":"Oats / Oat","box_2d":[10,20,300,400],"rank":1,"level":"good"}]}', false);
        return new Promise(() => { /* hung single-call */ });
      },
    });
    expect(events.some((e) => e.type === 'item')).toBe(true);
    expect(events.some((e) => e.type === 'pass1_complete')).toBe(true);
    expect(events.some((e) => e.type === 'pass2_complete')).toBe(true);
    expect(out.pass1.items).toHaveLength(1);
  });

  it('demotes a generic container #1 in single-call stream manifests', async () => {
    const events: LiveCompareStreamEvent[] = [];
    const chunks = [
      '{"items":[{"id":"i1","label":"Ramekin / Small Cup","box_2d":[0,0,100,100],"rank":1,"level":"good"},',
      '{"id":"i2","label":"Greek Yogurt / Yogurt","box_2d":[200,0,300,100],"rank":2,"level":"good"}]}',
    ];
    await runLiveCompareScanStream({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      singleCall: true,
      onEvent: (ev) => { events.push(ev); },
      callUnifiedLLM: async (args: any) => {
        for (const c of chunks) args.onStream?.(c, false);
        return JSON.stringify({
          items: [
            { id: 'i1', label: 'Ramekin / Small Cup', box_2d: [0, 0, 100, 100], sourceImageIndex: 0 },
            { id: 'i2', label: 'Greek Yogurt / Yogurt', box_2d: [200, 0, 300, 100], sourceImageIndex: 0 },
          ],
          ranked: [
            { id: 'i1', rank: 1, level: 'good', approxNutrients: {}, short_reason: 'Cup.' },
            { id: 'i2', rank: 2, level: 'good', approxNutrients: { protein: 10 }, short_reason: 'High protein.' },
          ],
          summary: 'Shelf.',
          recommendedId: 'i1',
        });
      },
    });
    const p2 = events.find((e) => e.type === 'pass2_complete') as Extract<LiveCompareStreamEvent, { type: 'pass2_complete' }>;
    expect(p2.manifest.recommendedId).toBe('i2');
    expect(p2.manifest.ranked[0].id).toBe('i2');
    expect(p2.manifest.ranked[0].rank).toBe(1);
  });

  it('rethrows when Pass 1 fails before any complete item streamed', async () => {
    const events: LiveCompareStreamEvent[] = [];
    await expect(runLiveCompareScanStream({
      imagePayloads: IMG,
      userProfile: { language: 'en' },
      onEvent: (ev) => { events.push(ev); },
      callUnifiedLLM: async () => { throw new Error('503 high demand'); },
    })).rejects.toThrow('503');
    expect(events).toEqual([]);
  });
});
