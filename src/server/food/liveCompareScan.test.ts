import { describe, it, expect, vi } from 'vitest';
import { runLiveCompareScan } from './liveCompareScan.js';
import { foodCompareLiveResponseSchema } from './liveCompareSchema.js';
import { foodCompareLiveSystemInstruction } from './liveCompareInstructions.js';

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
