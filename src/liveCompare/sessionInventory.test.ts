import { describe, it, expect } from 'vitest';
import {
  SessionInventory,
  buildCumulativeCompareManifest,
  classifyItemConfidence,
  inventoryItemId,
  isGenericConfidenceLabel,
  normalisedFrameSharpness,
  resolveInventoryHighlightTargets,
  SCANNING_PLACEHOLDER_LOCAL_ID,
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

function singleItemManifest(label: string, box: [number, number, number, number], nutrients: Record<string, number> = {}, reason = '') {
  return normalizeLiveCompareManifest({
    items: [{ id: 'i1', label, box_2d: box }],
    ranked: [{ id: 'i1', rank: 1, level: 'good', approxNutrients: nutrients, short_reason: reason }],
    summary: `${label} summary`,
    recommendedId: 'i1',
  });
}

describe('SessionInventory gradual confidence lifecycle (#934 option 2)', () => {
  it('classifies distant/small boxes, generic labels and ungraded frames as coarse, sharp close named food as confirmed', () => {
    const named = 'Greek Yogurt / Yogurt';
    const closeBox: [number, number, number, number] = [200, 200, 600, 600];

    // No frame grade -> stays coarse until a sharp frame arrives.
    expect(classifyItemConfidence({ label: named, box_2d: closeBox })).toBe('coarse');
    // Blurred frame -> coarse even with a close named item.
    expect(classifyItemConfidence({ label: named, box_2d: closeBox, frameQuality: 0.35 })).toBe('coarse');
    // Distant/small box -> coarse even on a sharp frame.
    expect(classifyItemConfidence({ label: named, box_2d: [0, 0, 120, 120], frameQuality: 0.95 })).toBe('coarse');
    // Generic container/package labels never confirm without a real food name.
    expect(isGenericConfidenceLabel('Ramekin / Small Cup')).toBe(true);
    expect(isGenericConfidenceLabel('Packaged Food / Packaged Food')).toBe(true);
    expect(isGenericConfidenceLabel('Greek Yogurt / Yogurt')).toBe(false);
    expect(classifyItemConfidence({ label: 'Ramekin / Small Cup', box_2d: closeBox, frameQuality: 0.95 })).toBe('coarse');
    expect(classifyItemConfidence({ label: 'Packaged Food', box_2d: closeBox, frameQuality: 0.95 })).toBe('coarse');
    // Sharp, close, clearly named -> confirmed.
    expect(classifyItemConfidence({ label: named, box_2d: closeBox, frameQuality: 0.8 })).toBe('confirmed');
    // Laplacian variance mapping: gate floor stays low, crisp frames score high.
    expect(normalisedFrameSharpness(20)).toBeLessThan(0.4);
    expect(normalisedFrameSharpness(400)).toBe(1);
  });

  it('inserts an immediate scanning placeholder and replaces it when the scan completes', () => {
    const inv = new SessionInventory();
    const placeholder = inv.addScanningPlaceholder({
      keyframeId: 'kf_scan',
      section: 'door',
      pose: { camX: 0.25, camY: 0.1 },
      label: 'Memindai…',
      box_2d: [100, 100, 500, 500],
    });
    expect(placeholder.itemId).toBe(inventoryItemId('kf_scan', SCANNING_PLACEHOLDER_LOCAL_ID));
    expect(placeholder.confidence).toBe('scanning');
    expect(placeholder.viewCount).toBe(0);
    expect(placeholder.bestQualityScore).toBe(0);
    expect(placeholder.label).toBe('Memindai…');
    expect(placeholder.section).toBe('door');
    expect(placeholder.camX).toBeCloseTo(0.25 + 0.3, 5);
    expect(placeholder.camY).toBeCloseTo(0.1 + 0.3, 5);
    expect(inv.list().map((it) => it.confidence)).toEqual(['scanning']);

    // Re-inserting the same pending keyframe updates in place (no duplicate row).
    inv.addScanningPlaceholder({ keyframeId: 'kf_scan', section: 'door', pose: { camX: 0.25, camY: 0.1 } });
    expect(inv.list()).toHaveLength(1);

    inv.addScan({
      keyframeId: 'kf_scan',
      section: 'door',
      manifest: singleItemManifest('Greek Yogurt / Yogurt', [200, 200, 600, 600], { protein: 10 }, 'High protein.'),
      pose: { camX: 0.25, camY: 0.1 },
      frameQuality: 0.9,
    });
    const rows = inv.list();
    expect(rows).toHaveLength(1);
    expect(rows[0].confidence).toBe('confirmed');
    expect(rows[0].localId).toBe('i1');

    // Failed capture: placeholder can be removed without leaving a ghost row.
    inv.addScanningPlaceholder({ keyframeId: 'kf_failed', pose: { camX: 1, camY: 0 } });
    expect(inv.removeScanningPlaceholder('kf_failed')).toBe(true);
    expect(inv.list().find((it) => it.keyframeId === 'kf_failed')).toBeUndefined();
    expect(inv.removeScanningPlaceholder('kf_failed')).toBe(false);
  });

  it('auto-upgrades coarse -> confirmed on a sharper closer frame, then locks the confirmed item from redundant rescans', () => {
    const inv = new SessionInventory();
    const label = 'Greek Yogurt / Yogurt';
    inv.addScan({
      keyframeId: 'kf_1',
      section: 'door',
      manifest: singleItemManifest(label, [200, 200, 600, 600]),
      pose: { camX: 0, camY: 0 },
      frameQuality: 0.4,
    });
    let item = inv.list()[0];
    expect(item.confidence).toBe('coarse');
    expect(item.viewCount).toBe(1);
    const coarseScore = item.bestQualityScore;
    expect(coarseScore).toBeGreaterThan(0);
    expect(coarseScore).toBeLessThan(0.72);

    // Closer + sharper overlapping frame upgrades the same row to confirmed.
    inv.addScan({
      keyframeId: 'kf_2',
      section: 'door',
      manifest: singleItemManifest(label, [100, 100, 700, 700]),
      pose: { camX: 0.1, camY: 0 },
      frameQuality: 0.85,
    });
    expect(inv.list()).toHaveLength(1);
    item = inv.list()[0];
    expect(item.confidence).toBe('confirmed');
    expect(item.keyframeId).toBe('kf_2');
    expect(item.itemId).toBe('kf_2_i1');
    expect(item.box_2d).toEqual([100, 100, 700, 700]);
    expect(item.bestQualityScore).toBeGreaterThan(coarseScore);
    expect(item.viewCount).toBe(2);

    // Two more distinct keyframes count views, capped at 3.
    inv.addScan({
      keyframeId: 'kf_3', section: 'door',
      manifest: singleItemManifest(label, [100, 100, 700, 700]),
      pose: { camX: 0.2, camY: 0 }, frameQuality: 0.9,
    });
    inv.addScan({
      keyframeId: 'kf_4', section: 'door',
      manifest: singleItemManifest(label, [100, 100, 700, 700]),
      pose: { camX: 0.3, camY: 0 }, frameQuality: 0.9,
    });
    expect(inv.list()).toHaveLength(1);
    item = inv.list()[0];
    expect(item.keyframeId).toBe('kf_2');
    expect(item.viewCount).toBe(3);

    // Redundant coarse rescan of the locked item: no downgrade, no box swap,
    // no duplicate row, view count stays capped.
    const confirmedScore = item.bestQualityScore;
    inv.addScan({
      keyframeId: 'kf_5', section: 'door',
      manifest: singleItemManifest(label, [400, 400, 450, 450]),
      pose: { camX: 0.15, camY: 0 }, frameQuality: 0.2,
    });
    expect(inv.list()).toHaveLength(1);
    item = inv.list()[0];
    expect(item.confidence).toBe('confirmed');
    expect(item.keyframeId).toBe('kf_2');
    expect(item.box_2d).toEqual([100, 100, 700, 700]);
    expect(item.bestQualityScore).toBe(confirmedScore);
    expect(item.viewCount).toBe(3);

    // Rescanning the same locked keyframe with blurred/unranked data still
    // enriches nutrient detail without downgrading confidence.
    inv.addScan({
      keyframeId: 'kf_2', section: 'door',
      manifest: singleItemManifest(label, [100, 100, 700, 700], { protein: 12, calories: 90 }, 'High protein.'),
      pose: { camX: 0.1, camY: 0 }, frameQuality: 0.2,
    });
    expect(inv.list()).toHaveLength(1);
    item = inv.list()[0];
    expect(item.confidence).toBe('confirmed');
    expect(item.box_2d).toEqual([100, 100, 700, 700]);
    expect(item.approxNutrients).toEqual({ protein: 12, calories: 90 });
    expect(item.short_reason).toBe('High protein.');
    expect(item.viewCount).toBe(3);
  });

  it('preserves confirmed item status and serialises confidence metadata', () => {
    const inv = new SessionInventory();
    inv.addScan({
      keyframeId: 'kf_1', section: 'door',
      manifest: singleItemManifest('Greek Yogurt / Yogurt', [200, 200, 600, 600], { protein: 10 }, 'High protein.'),
      pose: { camX: 0, camY: 0 }, frameQuality: 0.9,
    });
    // Progressive Patch (Pass 2 enrichment) without a frame grade keeps confirmed.
    inv.updateManifest(
      'kf_1',
      singleItemManifest('Greek Yogurt / Yogurt', [200, 200, 600, 600], { protein: 10, calories: 90 }, 'Rich detailed reason.'),
      'door',
    );
    const payload = buildCumulativeCompareManifest({
      activeManifest: inv.getManifest('kf_1'),
      activeKeyframeId: 'kf_1',
      inventory: inv,
    });
    expect(payload.inventory).toHaveLength(1);
    const row = payload.inventory[0];
    expect(row.confidence).toBe('confirmed');
    expect(typeof row.bestQualityScore).toBe('number');
    expect(row.bestQualityScore).toBeGreaterThan(0.72);
    expect(row.viewCount).toBe(1);
    expect(row.short_reason).toBe('Rich detailed reason.');
    expect(row.approxNutrients).toEqual({ protein: 10, calories: 90 });
  });
});

describe('SessionInventory background refinement (#934 Step 2)', () => {
  it('backfills missed items and upgrades coarse -> confirmed with stable object ids', () => {
    const inv = new SessionInventory();
    inv.addScan({
      keyframeId: 'kf_1',
      section: 'shelf',
      manifest: singleItemManifest('Greek Yogurt / Yogurt', [200, 200, 600, 600]),
      pose: { camX: 0, camY: 0 },
      frameQuality: 0.4,
    });
    const before = inv.list()[0];
    expect(before.confidence).toBe('coarse');
    expect(before.objectId).toBe(1);
    expect(inv.canRefineShelf('kf_1')).toBe(true);

    const outcome = inv.applyRefinement({
      keyframeId: 'kf_1',
      newItems: [{
        label: 'Olive Oil / Huile d’olive',
        box_2d: [650, 650, 900, 900],
        calories: 119,
        approxNutrients: { calories: 119, fat: 13.5 },
        level: 'good',
        short_reason: 'Healthy fat.',
      }],
      upgrades: [{ id: 'i1', label: 'Greek Yogurt 2% / Yaourt grec' }],
      missedCount: 0,
      remainingCoarseCount: 0,
      refinedAtMs: 1234,
    });

    expect(outcome.addedItemIds).toHaveLength(1);
    expect(outcome.upgradedItemIds).toHaveLength(1);
    expect(outcome.complete).toBe(true);
    const rows = inv.list();
    expect(rows).toHaveLength(2);

    // Upgrade: coarse -> confirmed, locked, sharp label, same row/object id.
    const yogurt = inv.findItem('kf_1', 'i1')!;
    expect(yogurt.confidence).toBe('confirmed');
    expect(yogurt.locked).toBe(true);
    expect(yogurt.label).toBe('Greek Yogurt 2% / Yaourt grec');
    expect(yogurt.objectId).toBe(before.objectId);

    // Backfill: new row with the next persistent object number.
    const oil = rows.find((r) => r.label.includes('Olive Oil'))!;
    expect(oil.objectId).toBe(2);
    expect(oil.confidence).toBe('confirmed');
    expect(oil.locked).toBe(true);
    expect(oil.calories).toBe(119);
    expect(inv.getManifest('kf_1')!.items.map((it) => it.label)).toContain('Olive Oil / Huile d’olive');

    // Completed shelf is sticky and never refined again.
    expect(inv.isShelfComplete('kf_1')).toBe(true);
    expect(inv.canRefineShelf('kf_1')).toBe(false);
    expect(inv.getShelfRefinePasses('kf_1')).toBe(1);
  });

  it('keeps a shelf incomplete while coarse ids remain and allows only one refine pass', () => {
    const inv = new SessionInventory();
    inv.addScan({
      keyframeId: 'kf_1',
      section: 'shelf',
      manifest: singleItemManifest('Greek Yogurt / Yogurt', [200, 200, 600, 600]),
      pose: { camX: 0, camY: 0 },
      frameQuality: 0.4,
    });
    const outcome = inv.applyRefinement({
      keyframeId: 'kf_1',
      newItems: [],
      upgrades: [],
      missedCount: 0,
      remainingCoarseCount: 2,
      refinedAtMs: 1,
    });
    expect(outcome.complete).toBe(false);
    expect(inv.isShelfComplete('kf_1')).toBe(false);
    // One refine pass per shelf angle is the contract maximum.
    expect(inv.getShelfRefinePasses('kf_1')).toBe(1);
    expect(inv.canRefineShelf('kf_1')).toBe(false);
    // Explicit completion (server reported 0 missed / 0 coarse) still wins.
    expect(inv.markShelfComplete('kf_1')).toBe(true);
    expect(inv.isShelfComplete('kf_1')).toBe(true);
    expect(inv.canRefineShelf('kf_1')).toBe(false);
  });

  it('dedupes a refined item whose bilingual label matches an existing row', () => {
    const inv = new SessionInventory();
    inv.addScan({
      keyframeId: 'kf_1',
      section: 'shelf',
      manifest: singleItemManifest('Greek Yogurt / Yogurt', [200, 200, 600, 600]),
      pose: { camX: 0, camY: 0 },
      frameQuality: 0.9,
    });
    const outcome = inv.applyRefinement({
      keyframeId: 'kf_1',
      newItems: [{ label: 'Greek Yogurt / Yogurt', box_2d: [210, 210, 610, 610] }],
      upgrades: [],
      missedCount: 0,
      remainingCoarseCount: 0,
      refinedAtMs: 2,
    });
    expect(outcome.addedItemIds).toHaveLength(0);
    expect(outcome.dedupedCount).toBe(1);
    expect(inv.list()).toHaveLength(1);
  });
});
