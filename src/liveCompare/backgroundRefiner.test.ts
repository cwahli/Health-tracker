import { describe, it, expect, vi } from 'vitest';
import {
  BackgroundRefiner,
  buildAlreadyFoundOnShelf,
  buildRefineRequestPayload,
  enqueueShelfRefinement,
  mergeRefineResponse,
  type RefineShelfTarget,
} from './backgroundRefiner.js';
import { SessionInventory } from './sessionInventory.js';
import { normalizeLiveCompareManifest } from '../components/LiveCompare/liveCompareCanvas.js';

function twoItemManifest() {
  return normalizeLiveCompareManifest({
    items: [
      { id: 'i1', label: 'Greek Yogurt / Yogurt', box_2d: [100, 100, 500, 500] },
      { id: 'i2', label: 'Oats / Flocons d’avoine', box_2d: [520, 520, 900, 900] },
    ],
    ranked: [
      { id: 'i1', rank: 1, level: 'good', approxNutrients: { calories: 120, protein: 10 }, short_reason: 'High protein.' },
      { id: 'i2', rank: 2, level: 'warning', approxNutrients: { calories: 390, sodium: 500 }, short_reason: 'Higher sodium.' },
    ],
    summary: 'Shelf summary',
    recommendedId: 'i1',
  });
}

/** Inventory with one scanned shelf whose rows stay `coarse` (blurred grade). */
function coarseInventory(): SessionInventory {
  const inv = new SessionInventory();
  inv.addScan({
    keyframeId: 'kf_1',
    section: 'shelf',
    manifest: twoItemManifest(),
    pose: { camX: 0, camY: 0 },
    frameQuality: 0.4,
  });
  return inv;
}

const targetFor = (imageDataUrl: string): RefineShelfTarget => ({
  keyframeId: 'kf_1',
  imageDataUrl,
  alreadyFoundOnShelf: [],
  knownLabels: [],
});

describe('BackgroundRefiner (#934 Step 2)', () => {
  it('builds a refine payload with the 1280px snapshot, on-shelf ids and known labels', () => {
    const inv = coarseInventory();
    const payload: any = buildRefineRequestPayload({
      keyframeId: 'kf_1',
      imageDataUrl: 'data:image/jpeg;base64,REFINE1280',
      alreadyFoundOnShelf: buildAlreadyFoundOnShelf(inv.getManifest('kf_1'), inv, 'kf_1'),
      knownLabels: ['Greek Yogurt / Yogurt'],
    }, { engine: { model: 'scan-model' }, profile: { language: 'fr' }, timeoutMs: 15000 });

    expect(payload.mode).toBe('refine');
    expect(payload.image).toBe('data:image/jpeg;base64,REFINE1280');
    expect(payload.stream).toBe(false);
    expect(payload.alreadyFoundOnShelf).toHaveLength(2);
    expect(payload.alreadyFoundOnShelf[0]).toMatchObject({ id: 'i1', label: 'Greek Yogurt / Yogurt' });
    expect(payload.knownLabels).toEqual(['Greek Yogurt / Yogurt']);
    expect(payload.engine).toEqual({ model: 'scan-model' });
    expect(payload.profile).toEqual({ language: 'fr' });
    expect(payload.timeoutMs).toBe(15000);
  });

  it('merges new items + upgrades into the inventory and reports completion', () => {
    const inv = coarseInventory();
    const info = mergeRefineResponse(inv, 'kf_1', {
      newItems: [{
        id: 'n1',
        label: 'Olive Oil / Huile d’olive',
        box_2d: [650, 650, 900, 900],
        calories: 119,
        level: 'good',
        short_reason: 'Healthy fat.',
      }],
      upgrades: [
        { id: 'i1', label: 'Greek Yogurt 2% / Yaourt grec' },
        { id: 'i2', label: 'Rolled Oats / Flocons d’avoine' },
      ],
      unresolvedIds: [],
      meta: { latencyMs: 321, model: 'refine-model', failoverFrom: 'primary' },
    }, { nowMs: 999 });

    expect(info.backfilledCount).toBe(1);
    expect(info.upgradedCount).toBe(2);
    expect(info.remainingCoarseCount).toBe(0);
    expect(info.complete).toBe(true);
    expect(info.latencyMs).toBe(321);
    expect(info.model).toBe('refine-model');
    expect(info.failoverFrom).toBe('primary');
    expect(inv.isShelfComplete('kf_1')).toBe(true);
    expect(inv.findItem('kf_1', 'i1')!.label).toBe('Greek Yogurt 2% / Yaourt grec');
  });

  it('runs at most one refine at a time, coalesces the same shelf and never re-refines a completed shelf', async () => {
    const inv = coarseInventory();
    const calls: string[] = [];
    let resolveFirst!: (value: any) => void;
    const fetchImpl = vi.fn((_url: any, init: any) => {
      const image = JSON.parse(init.body).image as string;
      calls.push(image);
      if (calls.length === 1) {
        return new Promise((resolve) => { resolveFirst = resolve; });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ newItems: [], upgrades: [], unresolvedIds: ['i1'], summary: 's' }),
      });
    });
    const results: any[] = [];
    const refiner = new BackgroundRefiner({
      inventory: inv,
      fetchImpl: fetchImpl as any,
      onResult: (info) => results.push(info),
    });

    expect(refiner.enqueue(targetFor('data:image/jpeg;base64,A'))).toBe(true);
    // Same shelf while in flight: coalesced, no second request.
    expect(refiner.enqueue(targetFor('data:image/jpeg;base64,B'))).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(refiner.busy).toBe(true);

    resolveFirst({
      ok: true,
      status: 200,
      json: async () => ({ newItems: [], upgrades: [], unresolvedIds: ['i1'], summary: 's' }),
    });
    await vi.waitFor(() => expect(results).toHaveLength(1));
    expect(refiner.busy).toBe(false);
    // One pass per shelf angle: the shelf is not complete but cannot refine twice.
    expect(inv.canRefineShelf('kf_1')).toBe(false);
    expect(refiner.enqueue(targetFor('data:image/jpeg;base64,C'))).toBe(false);
  });

  it('reports refine failures without throwing or pinning the single-flight slot', async () => {
    const inv = coarseInventory();
    const errors: any[] = [];
    const refiner = new BackgroundRefiner({
      inventory: inv,
      fetchImpl: (async () => ({ ok: false, status: 429, text: async () => 'throttled' })) as any,
      onError: (info) => errors.push(info),
    });
    refiner.enqueue(targetFor('data:image/jpeg;base64,X'));
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].status).toBe(429);
    expect(errors[0].error).toContain('refine_http_429');
    expect(refiner.busy).toBe(false);
  });

  it('skips enqueue when the shelf has no items, no snapshot or is already complete', () => {
    const inv = coarseInventory();
    const refiner = new BackgroundRefiner({
      inventory: inv,
      fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({}) })) as any,
    });
    expect(enqueueShelfRefinement({
      refiner, inventory: inv, keyframeId: 'kf_1', manifest: null,
      imageDataUrl: 'data:image/jpeg;base64,X', knownLabels: [],
    })).toBe(false);
    expect(enqueueShelfRefinement({
      refiner, inventory: inv, keyframeId: 'kf_1', manifest: inv.getManifest('kf_1'),
      imageDataUrl: null, knownLabels: [],
    })).toBe(false);
    inv.markShelfComplete('kf_1');
    expect(enqueueShelfRefinement({
      refiner, inventory: inv, keyframeId: 'kf_1', manifest: inv.getManifest('kf_1'),
      imageDataUrl: 'data:image/jpeg;base64,X', knownLabels: [],
    })).toBe(false);
  });
});
