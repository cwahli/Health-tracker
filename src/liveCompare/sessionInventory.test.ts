import { describe, it, expect } from 'vitest';
import {
  SessionInventory,
  buildCumulativeCompareManifest,
  inventoryItemId,
  resolveInventoryHighlightTargets,
} from './sessionInventory.js';
import { normalizeLiveCompareManifest } from '../components/LiveCompare/liveCompareCanvas.js';

function manifestFor(prefixLabel: string, recommendedId = 'i2') {
  return normalizeLiveCompareManifest({
    items: [
      { id: 'i1', label: `${prefixLabel} Oats / Oat`, box_2d: [100, 100, 400, 400] },
      { id: 'i2', label: `${prefixLabel} Yogurt / Yogurt`, box_2d: [500, 500, 900, 900] },
    ],
    ranked: [
      { id: 'i2', rank: 1, level: 'good', approxNutrients: { calories: 120, protein: 10 }, short_reason: 'High protein, low sugar.' },
      { id: 'i1', rank: 2, level: 'warning', approxNutrients: { calories: 390, sodium: 500 }, short_reason: 'Higher sodium.' },
    ],
    summary: `${prefixLabel} summary`,
    recommendedId,
  });
}

describe('SessionInventory', () => {
  it('retains per-keyframe manifests verbatim and builds a deduplicated session inventory', () => {
    const inv = new SessionInventory();
    const a = manifestFor('TopShelf');
    const b = manifestFor('Freezer');
    inv.addScan({ keyframeId: 'kf_1', section: 'top-shelf', manifest: a, pose: { camX: 0, camY: 0 } });
    inv.addScan({ keyframeId: 'kf_2', section: 'freezer', manifest: b, pose: { camX: 1.25, camY: -0.5 } });

    // Per-keyframe manifests never cross-contaminate labels.
    expect(inv.getManifest('kf_1')?.items.map((it) => it.label)).toEqual(a.items.map((it) => it.label));
    expect(inv.getManifest('kf_2')?.items.map((it) => it.label)).toEqual(b.items.map((it) => it.label));
    expect(inv.getManifest('kf_missing')).toBeNull();

    const items = inv.list();
    expect(items).toHaveLength(4);
    const topYogurt = inv.getItem(inventoryItemId('kf_1', 'i2'))!;
    expect(topYogurt.itemId).toBe('kf_1_i2');
    expect(topYogurt.keyframeId).toBe('kf_1');
    expect(topYogurt.section).toBe('top-shelf');
    expect(topYogurt.label).toBe('TopShelf Yogurt / Yogurt');
    expect(topYogurt.box_2d).toEqual([500, 500, 900, 900]);
    expect(topYogurt.rank).toBe(1);
    expect(topYogurt.level).toBe('good');
    expect(topYogurt.approxNutrients).toEqual({ calories: 120, protein: 10 });
    expect(topYogurt.short_reason).toBe('High protein, low sugar.');
    // kf_1 capture pose (0,0) + box centre (0.7,0.7)
    expect(topYogurt.camX).toBeCloseTo(0.7, 5);
    expect(topYogurt.camY).toBeCloseTo(0.7, 5);
    expect(topYogurt.pose).toEqual({ camX: topYogurt.camX, camY: topYogurt.camY });

    const freezerYogurt = inv.getItem('kf_2_i2')!;
    expect(freezerYogurt.camX).toBeCloseTo(1.25 + 0.7, 5);
    expect(freezerYogurt.camY).toBeCloseTo(-0.5 + 0.7, 5);
  });

  it('deduplicates rescans of the same section but keeps repeated labels in different sections', () => {
    const inv = new SessionInventory();
    inv.addScan({ keyframeId: 'kf_1', section: 'top-shelf', manifest: manifestFor('TopShelf'), pose: { camX: 0, camY: 0 } });
    // Rescan same shelf => replacement, not duplicates.
    inv.addScan({ keyframeId: 'kf_2', section: 'top-shelf', manifest: manifestFor('TopShelf'), pose: { camX: 0.1, camY: 0 } });
    expect(inv.list()).toHaveLength(2);
    expect(inv.list().every((it) => it.keyframeId === 'kf_2')).toBe(true);
    // Older keyframe still renders its own exact manifest when relocked.
    expect(inv.getManifest('kf_1')?.items[1].label).toBe('TopShelf Yogurt / Yogurt');

    // Identical packaging in another shelf section is a distinct inventory row.
    inv.addScan({ keyframeId: 'kf_3', section: 'bottom-shelf', manifest: manifestFor('TopShelf'), pose: { camX: 1, camY: 0 } });
    expect(inv.list()).toHaveLength(4);
    expect(inv.list().filter((it) => it.keyframeId === 'kf_3')).toHaveLength(2);
  });

  it('merges overlapping views of the same physical item instead of inflating inventory', () => {
    const inv = new SessionInventory();
    inv.addScan({ keyframeId: 'kf_1', section: 'door', manifest: manifestFor('Door'), pose: { camX: 0, camY: 0 } });
    // Small pan (< 0.85 viewport units): same jars, merge instead of doubling to 4.
    inv.addScan({ keyframeId: 'kf_2', section: 'door', manifest: manifestFor('Door'), pose: { camX: 0.25, camY: 0 } });
    expect(inv.list()).toHaveLength(2);
    // Rescan of kf_2 replaces its own rows instead of re-duplicating.
    inv.addScan({ keyframeId: 'kf_2', section: 'door', manifest: manifestFor('Door'), pose: { camX: 0.25, camY: 0 } });
    expect(inv.list()).toHaveLength(2);
    const merged = inv.list().find((it) => it.label.includes('Yogurt'))!;
    expect(merged.keyframeId).toBe('kf_2');
    expect(merged.itemId).toBe('kf_2_i2');
    expect(merged.rank).toBe(1);
    expect(merged.approxNutrients).toEqual({ calories: 120, protein: 10 });
  });

  it('keeps a 5-item shelf at 5 rows across small pans (no 5 -> 27 inflation)', () => {
    const five = normalizeLiveCompareManifest({
      items: Array.from({ length: 5 }, (_, i) => ({
        id: `i${i + 1}`,
        label: `Item${i + 1} ${i % 2 ? 'Yogurt' : 'Oats'}`,
        box_2d: [50 + 150 * i, 100, 150 + 150 * i, 400],
      })),
      ranked: Array.from({ length: 5 }, (_, i) => ({
        id: `i${i + 1}`, rank: i + 1, level: 'neutral',
        approxNutrients: { calories: 50 + i }, short_reason: 'r',
      })),
      summary: 'Five items.',
      recommendedId: 'i1',
    });
    const inv = new SessionInventory();
    for (let step = 0; step < 8; step++) {
      inv.addScan({ keyframeId: `kf_${step}`, section: 'door', manifest: five, pose: { camX: step * 0.2, camY: 0 } });
    }
    expect(inv.list()).toHaveLength(5);
    expect(new Set(inv.list().map((it) => it.keyframeId)).size).toBe(1);
  });

  it('matches fuzzy packaging labels and keeps richer nutrition + latest tighter box on merge', () => {
    const inv = new SessionInventory();
    const rich = normalizeLiveCompareManifest({
      items: [{ id: 'i1', label: 'Jar of Olives / Olives', box_2d: [100, 100, 400, 400] }],
      ranked: [{ id: 'i1', rank: 2, level: 'warning', approxNutrients: { calories: 40, sodium: 300 }, short_reason: 'High sodium.' }],
      summary: 's', recommendedId: 'i1',
    });
    const sparseTighter = normalizeLiveCompareManifest({
      items: [{ id: 'i1', label: 'Frozen Olives / Olives', box_2d: [150, 150, 350, 350] }],
      ranked: [{ id: 'i1', rank: 2, level: 'warning', approxNutrients: {}, short_reason: '' }],
      summary: 's', recommendedId: 'i1',
    });
    inv.addScan({ keyframeId: 'kf_1', section: 'door', manifest: rich, pose: { camX: 0.1, camY: 0 } });
    inv.addScan({ keyframeId: 'kf_2', section: 'door', manifest: sparseTighter, pose: { camX: 0.2, camY: 0 } });
    expect(inv.list()).toHaveLength(1);
    const merged = inv.list()[0];
    expect(merged.keyframeId).toBe('kf_2');
    expect(merged.box_2d).toEqual([150, 150, 350, 350]);
    expect(merged.approxNutrients).toEqual({ calories: 40, sodium: 300 });
    expect(merged.short_reason).toBe('High sodium.');
  });

  it('keeps distinct labels at the same pose and repeated labels far apart separate', () => {
    const inv = new SessionInventory();
    inv.addScan({ keyframeId: 'kf_1', section: 'top-shelf', manifest: manifestFor('TopShelf'), pose: { camX: 0, camY: 0 } });
    inv.addScan({ keyframeId: 'kf_2', section: 'freezer', manifest: manifestFor('Freezer'), pose: { camX: 0, camY: 0 } });
    expect(inv.list()).toHaveLength(4);
    // Far pan (> 0.85 viewport units): repeated labels stay separate.
    inv.addScan({ keyframeId: 'kf_3', section: 'door', manifest: manifestFor('TopShelf'), pose: { camX: 1.0, camY: 0 } });
    expect(inv.list()).toHaveLength(6);
  });

  it('builds a cumulative compare_manifest with active visible items plus full inventory', () => {
    const inv = new SessionInventory();
    const a = manifestFor('TopShelf');
    const b = manifestFor('Freezer');
    inv.addScan({ keyframeId: 'kf_1', section: 'top-shelf', manifest: a, pose: { camX: 0, camY: 0 } });
    inv.addScan({ keyframeId: 'kf_2', section: 'freezer', manifest: b, pose: { camX: 1.2, camY: 0 } });

    const payload = buildCumulativeCompareManifest({
      activeManifest: b,
      activeKeyframeId: 'kf_2',
      inventory: inv,
      visibleItemIds: ['i1', 'i2'],
      nowMs: 1234,
    });
    expect(payload.version).toBe(2);
    expect(payload.updatedAt).toBe(1234);
    expect(payload.activeKeyframeId).toBe('kf_2');
    expect(payload.items.map((it) => it.label)).toEqual(b.items.map((it) => it.label));
    expect(payload.visibleItemIds).toEqual(['i1', 'i2']);
    expect(payload.inventory).toHaveLength(4);
    expect(payload.inventoryCount).toBe(4);
    const offscreen = payload.inventory.find((row) => row.itemId === 'kf_1_i2')!;
    expect(offscreen.keyframeId).toBe('kf_1');
    expect(offscreen.label).toBe('TopShelf Yogurt / Yogurt');
    expect(offscreen.rank).toBe(1);
    expect(offscreen.approxNutrients).toEqual({ calories: 120, protein: 10 });
    expect(typeof offscreen.camX).toBe('number');
    expect(offscreen.pose).toEqual({ camX: offscreen.camX, camY: offscreen.camY });
  });

  it('resolves highlight(ids) against active items and off-screen inventory itemIds only', () => {
    const inv = new SessionInventory();
    const a = manifestFor('TopShelf');
    const b = manifestFor('Freezer');
    inv.addScan({ keyframeId: 'kf_1', section: 'top-shelf', manifest: a, pose: { camX: 0, camY: 0 } });
    inv.addScan({ keyframeId: 'kf_2', section: 'freezer', manifest: b, pose: { camX: 1.1, camY: 0 } });

    const active = resolveInventoryHighlightTargets(['i1', 'unknown', 'kf_1_i2'], {
      activeManifest: b,
      activeKeyframeId: 'kf_2',
      inventory: inv,
    });
    expect(active.ids).toEqual(['i1', 'kf_1_i2']);
    expect(active.activeLocalIds).toEqual(['i1']);
    expect(active.offscreenItemId).toBe('kf_1_i2');

    const sameKf = resolveInventoryHighlightTargets(['kf_2_i2'], {
      activeManifest: b,
      activeKeyframeId: 'kf_2',
      inventory: inv,
    });
    expect(sameKf.activeLocalIds).toEqual(['i2']);
    expect(sameKf.offscreenItemId).toBeNull();
  });

  it('picks the first rank-1 item as the global #1 target', () => {
    const inv = new SessionInventory();
    inv.addScan({ keyframeId: 'kf_1', section: 'top-shelf', manifest: manifestFor('TopShelf'), pose: { camX: 0, camY: 0 } });
    inv.addScan({ keyframeId: 'kf_2', section: 'freezer', manifest: manifestFor('Freezer'), pose: { camX: 1, camY: 0 } });
    expect(inv.getGlobalTopItem()?.itemId).toBe('kf_1_i2');
  });
});
