import { describe, expect, it } from 'vitest';
import {
  SessionInventory,
  computeItemWorldAngularBox,
  computeItemWorldDirection,
  worldAngularBoxOverlap,
  angularDistanceDeg,
  MAX_NEEDS_USER_PER_SESSION,
  labelsMatchSemanticUnicode,
  isGenericFoodLabel,
  resolveMonotonicItemName,
  NAME_TIER_GENERIC,
  NAME_TIER_SCAN,
  NAME_TIER_LOOK_CLOSER,
  NAME_TIER_LABEL_READ,
} from './sessionInventory.js';

describe('SessionInventory reg_6 temporal & needs_user (#974 v0.3.2)', () => {
  it('marks 1st sighting tentative and promotes to confirmed on 2nd distinct frame', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'f1',
      items: [{ name: 'Miel de fleurs', confidence: 0.85, region: 'r0c0', frame_id: 'f1' }],
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].temporalStatus).toBe('tentative');

    // Same frame repeated does NOT promote
    inv.addReg6Frame({
      frameId: 'f1',
      items: [{ name: 'Honey', confidence: 0.9, region: 'r0c1', frame_id: 'f1' }],
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].temporalStatus).toBe('tentative');

    // Second distinct frame promotes via semantic merge
    inv.addReg6Frame({
      frameId: 'f2',
      items: [{ name: 'Honey', confidence: 0.92, region: 'r1c0', frame_id: 'f2' }],
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].temporalStatus).toBe('confirmed');
    expect(inv.list()[0].confidence).toBe('confirmed');
    expect(inv.list()[0].rawConfidence).toBe(0.92);
  });

  it('preserves CJK labels and never over-merges distinct bread/biscuit/ice cream items', () => {
    expect(labelsMatchSemanticUnicode('酸辣汤', '酸辣汤', { textHeavy: true })).toBe(true);
    expect(labelsMatchSemanticUnicode('酸辣汤', '宫保鸡丁', { textHeavy: true })).toBe(false);
    expect(labelsMatchSemanticUnicode('Harry\'s Rustique whole grain', 'Pain de mie brioche')).toBe(false);
    expect(labelsMatchSemanticUnicode('Magnum Double Caramel', 'Extreme Vanilla cone')).toBe(false);
    expect(labelsMatchSemanticUnicode('Peanut butter', 'Beurre de cacahuete')).toBe(true);
  });

  it('clears the scanning placeholder on non-empty and empty addReg6Frame calls', () => {
    const inv = new SessionInventory();
    inv.addScanningPlaceholder({ keyframeId: 'kf_nonempty', pose: { camX: 0, camY: 0 }, label: 'Scanning…' });
    inv.addScanningPlaceholder({ keyframeId: 'kf_empty', pose: { camX: 0, camY: 0 }, label: 'Scanning…' });
    expect(inv.list().filter((it) => it.confidence === 'scanning')).toHaveLength(2);

    inv.addReg6Frame({
      frameId: 'kf_nonempty',
      items: [{ name: 'Miel de fleurs', confidence: 0.85, region: 'r0c0', frame_id: 'kf_nonempty' }],
    });
    expect(inv.list().some((it) => it.keyframeId === 'kf_nonempty' && it.confidence === 'scanning')).toBe(false);
    expect(inv.list().some((it) => it.keyframeId === 'kf_nonempty' && it.label === 'Miel de fleurs')).toBe(true);

    inv.addReg6Frame({ frameId: 'kf_empty', items: [] });
    expect(inv.list().some((it) => it.keyframeId === 'kf_empty' && it.confidence === 'scanning')).toBe(false);
    expect(inv.list().some((it) => it.keyframeId === 'kf_empty')).toBe(false);
  });

  it('caps needs_user strictly at 3 per session and clears on confirmation or tap', () => {
    const inv = new SessionInventory();
    const tightUnreadable = [
      { region: 'r0c0', reason: 'blurry', label: 'mystery jar alpha', box_2d: [50, 50, 200, 250] as [number, number, number, number] },
      { region: 'r0c1', reason: 'blurry', label: 'blurry sauce beta', box_2d: [50, 550, 200, 750] as [number, number, number, number] },
      { region: 'r1c0', reason: 'occluded', label: 'dark tub gamma', box_2d: [400, 50, 550, 250] as [number, number, number, number] },
      { region: 'r1c1', reason: 'blurry', label: 'small tin delta', box_2d: [400, 550, 550, 750] as [number, number, number, number] },
    ];
    inv.addReg6Frame({ frameId: 'f1', items: [], unreadable: tightUnreadable });
    expect(inv.getNeedsUserPrompts()).toHaveLength(0); // PR 3: 1 frame is not enough
    inv.addReg6Frame({ frameId: 'f2', items: [], unreadable: tightUnreadable });
    const prompts = inv.getNeedsUserPrompts();
    expect(prompts.length).toBeLessThanOrEqual(MAX_NEEDS_USER_PER_SESSION);
    expect(prompts.length).toBe(3);

    // Confirming one item via tap-to-identify removes its needs_user prompt
    const first = prompts[0];
    inv.addTapIdentifiedItem(
      { name: first.label, confidence: 0.95, region: 'tap', frame_id: 'tap_1' },
      [100, 100, 400, 400],
    );
    expect(inv.getNeedsUserPrompts().some((p) => p.label === first.label)).toBe(false);
    const matched = inv.list().find((it) => it.label === first.label);
    expect(matched?.temporalStatus).toBe('confirmed');
    expect(matched?.confidence).toBe('confirmed');
  });

  it('applies reg_6 clinical ranking without clobbering tentative/confirmed temporal status', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'f1',
      items: [
        { name: 'Miel de fleurs', confidence: 0.85, region: 'r0c0', frame_id: 'f1' },
        { name: 'Greek yogurt', confidence: 0.9, region: 'r0c1', frame_id: 'f1' },
      ],
    });
    // Second distinct frame promotes honey to confirmed; yogurt stays tentative.
    inv.addReg6Frame({
      frameId: 'f2',
      items: [{ name: 'Honey', confidence: 0.92, region: 'r0c0', frame_id: 'f2' }],
    });
    const updated = inv.applyReg6ClinicalRanking({
      frameId: 'f1',
      ranked: [
        {
          label: 'Honey',
          rank: 1,
          level: 'good',
          approxNutrients: { calories: 304, protein: 0.3, addedSugar: 82, selenium: 9 },
          short_reason: 'Natural sweetener; keep the portion small.',
        },
        {
          id: 'r6_2',
          label: 'Greek yogurt',
          rank: 2,
          level: 'warning',
          approxNutrients: { calories: 120, protein: 18 },
          short_reason: 'Check added sugar.',
        },
      ],
      summary: 'Honey is preferred in small amounts.',
      recommendedId: 'r6_1',
    });
    expect(updated).toBe(2);
    const honey = inv.list().find((it) => /miel|honey/i.test(it.label));
    expect(honey?.rank).toBe(1);
    expect(honey?.level).toBe('good');
    expect(honey?.approxNutrients.calories).toBe(304);
    expect(honey?.approxNutrients.selenium).toBeUndefined();
    expect(honey?.short_reason).toBe('Natural sweetener; keep the portion small.');
    expect(honey?.temporalStatus).toBe('confirmed');
    expect(honey?.confidence).toBe('confirmed');

    const yogurt = inv.list().find((it) => it.label === 'Greek yogurt');
    expect(yogurt?.rank).toBe(2);
    expect(yogurt?.level).toBe('warning');
    expect(yogurt?.approxNutrients.protein).toBe(18);
    expect(yogurt?.short_reason).toBe('Check added sugar.');
    expect(yogurt?.temporalStatus).toBe('tentative');
    expect(yogurt?.confidence).toBe('coarse');

    expect(inv.applyReg6ClinicalRanking({
      frameId: 'f1',
      ranked: [{ label: 'Not in inventory', rank: 1, level: 'good' }],
    })).toBe(0);
  });
  it('merges overlapping reg_6 observations at the same pose spatially and keeps the specific brand name', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'kf_1',
      pose: { camX: 0, camY: 0 },
      items: [{
        name: "Pom'Lisse Chips Paysannes Nature",
        confidence: 0.94,
        region: 'whole',
        frame_id: 'kf_1',
        box_2d: [80, 60, 950, 920],
      }],
    });
    inv.addReg6Frame({
      frameId: 'kf_2',
      pose: { camX: 0.02, camY: 0.01 },
      items: [{
        name: 'ridged potato chips',
        confidence: 0.85,
        region: 'whole',
        frame_id: 'kf_2',
        box_2d: [90, 70, 940, 910],
      }],
    });
    const list = inv.list();
    expect(list).toHaveLength(1);
    expect(list[0].label).toBe("Pom'Lisse Chips Paysannes Nature");
    expect(list[0].temporalStatus).toBe('confirmed');
    expect(list[0].box_2d).toEqual([90, 70, 940, 910]);
  });

  it('prefers specific product names over vague longer descriptions and absorbs mild hand tremor (#974)', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'kf_1',
      pose: { camX: 0, camY: 0 },
      items: [{
        name: 'snack bag with peanut/nut graphic',
        confidence: 0.72,
        region: 'whole',
        frame_id: 'kf_1',
        box_2d: [120, 220, 520, 820],
      }],
    });
    // Mild hand tremor: box-center cam delta ~0.40 (<= 0.50), shifted box IoU ~0.42 (>= 0.35)
    inv.addReg6Frame({
      frameId: 'kf_2',
      pose: { camX: 0.16, camY: 0.18 },
      items: [{
        name: 'Spicy Chickpeas',
        confidence: 0.91,
        region: 'whole',
        frame_id: 'kf_2',
        box_2d: [240, 320, 640, 920],
      }],
    });
    // Later vague label must never overwrite specific name
    inv.addReg6Frame({
      frameId: 'kf_3',
      pose: { camX: 0.18, camY: 0.19 },
      items: [{
        name: 'green packaged snack (partially visible)',
        confidence: 0.65,
        region: 'r0c1',
        frame_id: 'kf_3',
        box_2d: [240, 320, 640, 920],
      }],
    });
    const list = inv.list();
    expect(list).toHaveLength(1);
    expect(list[0].label).toBe('Spicy Chickpeas');
    expect(list[0].temporalStatus).toBe('confirmed');
  });

  it('attaches tap-identified item to active keyframe & pose and prefers specific label (#974)', () => {
    const inv = new SessionInventory();
    const added = inv.addTapIdentifiedItem(
      {
        name: 'Rillettes de Crabe',
        confidence: 0.92,
        region: 'tap',
        frame_id: 'tap_100',
      },
      [250, 620, 560, 910],
      { keyframeId: 'kf_2', pose: { camX: 0.2, camY: -0.1 } },
    );
    expect(added.keyframeId).toBe('kf_2');
    expect(added.pose.camX).toBeCloseTo(0.2 + 0.765, 3);
    expect(added.pose.camY).toBeCloseTo(-0.1 + 0.405, 3);

    // Merging a longer vague label on tap must not overwrite the clean name
    const merged = inv.addTapIdentifiedItem(
      {
        name: 'Rillettes de Crabe (partially visible)',
        confidence: 0.7,
        region: 'tap',
        frame_id: 'tap_101',
      },
      [250, 620, 560, 910],
      { keyframeId: 'kf_2', pose: { camX: 0.2, camY: -0.1 } },
    );
    expect(merged.itemId).toBe(added.itemId);
    expect(merged.label).toBe('Rillettes de Crabe');
  });

  it('surfaces unreadable items with box_2d as unclear items and merges Look Closer results without duplicates (#998)', () => {
    const inv = new SessionInventory();
    // Frame 1: unreadable with tight box (<=25% area) stays pending, not yet visible!
    inv.addReg6Frame({
      frameId: 'fr_u',
      pose: { camX: 0, camY: 0 },
      items: [{ name: 'Spicy Chickpeas', confidence: 0.55, region: 'r0c0', frame_id: 'fr_u', box_2d: [100, 100, 400, 400] }],
      unreadable: [
        { region: 'r1c1', reason: 'blurry', label: 'jar', box_2d: [500, 500, 750, 750] }, // 0.0625 <= 0.25
        { region: 'r0c1', reason: 'blurry', label: 'huge_tile', box_2d: [0, 0, 600, 600] }, // 0.36 > 0.25 -> rejected
      ],
    });
    // PR 3: conf 0.55 stays identified (no conf < 0.65 -> unclear rule)
    expect(inv.list()[0].nutrition?.status).toBe('identified');
    expect(inv.list().some((it) => it.nutrition?.status === 'unclear')).toBe(false);

    // Frame 2: same tight unreadable box seen again -> now surfaced as Unclear item
    inv.addReg6Frame({
      frameId: 'fr_u2',
      pose: { camX: 0, camY: 0 },
      items: [],
      unreadable: [{ region: 'r1c1', reason: 'blurry', label: 'jar', box_2d: [505, 505, 745, 745] }],
    });
    const all = inv.list();
    expect(all.filter((it) => it.nutrition?.status === 'unclear' && it.label === 'Unclear item')).toHaveLength(1);
    const unclear = all.find((it) => it.nutrition?.status === 'unclear')!;

    const empty = inv.mergeLookCloserResult({
      frameId: 'tap_1',
      pose: { camX: 0, camY: 0 },
      tapBox2d: [500, 500, 750, 750],
      candidate: null,
      targetItemId: unclear.itemId,
    });
    expect(empty.outcome).toBe('nothing_new');
    expect(inv.getItem(unclear.itemId)?.nutrition?.status).toBe('unclear');

    const resolved = inv.mergeLookCloserResult({
      frameId: 'tap_2',
      pose: { camX: 0, camY: 0 },
      tapBox2d: [500, 500, 750, 750],
      candidate: { name: 'Mixed nuts tin', confidence: 0.95, region: 'tap', frame_id: 'tap_2', box_2d: [510, 510, 740, 740] },
      targetItemId: unclear.itemId,
      estimate: { per100: { calories: 600, saturatedFat: 6, sodium: 40 }, portionG: 150, form: 'packaged' },
    });
    expect(resolved.outcome).toBe('resolved_unclear');
    expect(resolved.item?.itemId).toBe(unclear.itemId);
    expect(resolved.item?.label).toBe('Mixed nuts tin');
    expect(resolved.item?.nutrition?.per100?.calories).toBe(600);
    expect(resolved.item?.nutrition?.status).toBe('identified');

    inv.editItemNutrient(unclear.itemId, 'calories', 550, 'per100');
    const updated = inv.mergeLookCloserResult({
      frameId: 'tap_3',
      pose: { camX: 0, camY: 0 },
      tapBox2d: [500, 500, 750, 750],
      candidate: { name: 'Mixed nuts tin', confidence: 0.96, region: 'tap', frame_id: 'tap_3', box_2d: [510, 510, 740, 740] },
      estimate: { per100: { calories: 700, saturatedFat: 8, sodium: 80 }, portionG: 150 },
    });
    expect(updated.outcome).toBe('updated_existing');
    expect(inv.getItem(unclear.itemId)?.nutrition?.per100?.calories).toBe(550);
    expect(inv.getItem(unclear.itemId)?.nutrition?.source.calories).toBe('user');

    const added = inv.mergeLookCloserResult({
      frameId: 'tap_4',
      pose: { camX: 0, camY: 0 },
      tapBox2d: [10, 700, 200, 950],
      candidate: { name: 'Blue snack pouch', confidence: 0.9, region: 'tap', frame_id: 'tap_4', box_2d: [10, 700, 200, 950] },
      estimate: { per100: { calories: 480, saturatedFat: 4.5, sodium: 480 }, portionG: 100 },
    });
    expect(added.outcome).toBe('added_new');
    expect(inv.list().length).toBe(3);
  });


  it('#998 PR 1: updates existing item tight box_2d when re-detected on a newer frame', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'kf_1',
      items: [{ name: 'Cooked shrimp', confidence: 0.9, region: 'r0c0', frame_id: 'kf_1', box_2d: [100, 50, 300, 200] }],
    });
    const first = inv.list()[0];
    expect(first.box_2d).toEqual([100, 50, 300, 200]);
    // #998 PR 3/5: tight non-tile detections confirm immediately; 2-frame rule is strictly for tile-only and unclear items.
    expect(first.temporalStatus).toBe('confirmed');

    inv.addReg6Frame({
      frameId: 'kf_2',
      items: [{ name: 'Cooked shrimp', confidence: 0.92, region: 'r1c1', frame_id: 'kf_2', box_2d: [350, 250, 720, 820] }],
      // #998 PR 2/5: object identity attaches via projected-box IoU in the current frame, never by name.
      projectedBoxesByItemId: { [first.itemId]: [340, 240, 710, 810] },
    });
    const updated = inv.list()[0];
    expect(updated.box_2d).toEqual([350, 250, 720, 820]);
    expect(updated.temporalStatus).toBe('confirmed');
  });

  it('#998 PR 4: tile-only item is held on frame 1 and promoted on frame 2; whole-frame enters immediately', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'f1',
      items: [
        { name: 'Whole Item', confidence: 0.9, region: 'whole', frame_id: 'f1', box_2d: [100, 100, 500, 500], source: 'whole' },
        { name: 'Tile Only Jar', confidence: 0.88, region: 'r0c1', frame_id: 'f1', box_2d: [120, 620, 320, 840], source: 'tile' },
      ],
    });
    expect(inv.list().map((i) => i.label)).toEqual(['Whole Item']);

    inv.addReg6Frame({
      frameId: 'f2',
      items: [
        { name: 'Tile Only Jar', confidence: 0.91, region: 'r0c1', frame_id: 'f2', box_2d: [125, 625, 325, 845], source: 'tile' },
      ],
    });
    const labels = inv.list().map((i) => i.label);
    expect(labels).toEqual(['Whole Item', 'Tile Only Jar']);
    expect(inv.list().find((i) => i.label === 'Tile Only Jar')?.temporalStatus).toBe('confirmed');
  });

  it('#998 PR 2/5: projected-box IoU attaches "beverage in red can" to "Coca-Cola" without downgrade', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'f1',
      items: [{ name: 'Coca-Cola Goût Original', confidence: 0.96, region: 'whole', frame_id: 'f1', box_2d: [150, 220, 820, 740], category: 'drink', source: 'whole' }],
      pose: { camX: 0, camY: 0 },
    });
    const firstId = inv.list()[0].itemId;
    inv.addReg6Frame({
      frameId: 'f2',
      items: [{ name: 'beverage in red can', confidence: 0.78, region: 'whole', frame_id: 'f2', box_2d: [170, 240, 810, 720], category: 'drink', source: 'whole' }],
      pose: { camX: 0.4, camY: 0 },
      projectedBoxesByItemId: { [firstId]: [160, 230, 815, 730] },
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].label).toBe('Coca-Cola Goût Original');
    expect(inv.list()[0].temporalStatus).toBe('confirmed');
  });

  it('#998 PR 2/5: two side-by-side cans with the same name stay 2 distinct items (never merged by name)', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'f1',
      items: [
        { name: 'Coca-Cola', confidence: 0.95, region: 'whole', frame_id: 'f1', box_2d: [200, 50, 800, 400], category: 'drink', source: 'whole' },
        { name: 'Coca-Cola', confidence: 0.95, region: 'whole', frame_id: 'f1', box_2d: [200, 550, 800, 900], category: 'drink', source: 'whole' },
      ],
    });
    expect(inv.list()).toHaveLength(2);
    // Second frame with same two boxes updates both in place, still 2 items
    inv.addReg6Frame({
      frameId: 'f2',
      items: [
        { name: 'red can', confidence: 0.80, region: 'whole', frame_id: 'f2', box_2d: [205, 55, 795, 405], category: 'drink', source: 'whole' },
        { name: 'red can', confidence: 0.80, region: 'whole', frame_id: 'f2', box_2d: [205, 555, 795, 905], category: 'drink', source: 'whole' },
      ],
    });
    expect(inv.list()).toHaveLength(2);
    expect(inv.list().every((it) => it.label === 'Coca-Cola')).toBe(true);
  });

  it('#998 PR 2/5: monotonic specificity (generic < scan < look_closer < label_read) and Look closer updates tapped item', () => {
    expect(isGenericFoodLabel('beverage in red can')).toBe(true);
    expect(isGenericFoodLabel('Coca-Cola Goût Original')).toBe(false);
    expect(resolveMonotonicItemName('beverage in red can', NAME_TIER_GENERIC, 'Coca-Cola', NAME_TIER_SCAN)).toEqual({
      label: 'Coca-Cola', tier: NAME_TIER_SCAN,
    });
    expect(resolveMonotonicItemName('Coca-Cola', NAME_TIER_LOOK_CLOSER, 'Coca-Cola Classic', NAME_TIER_SCAN)).toEqual({
      label: 'Coca-Cola', tier: NAME_TIER_LOOK_CLOSER,
    });
    expect(resolveMonotonicItemName('Coca-Cola', NAME_TIER_LOOK_CLOSER, 'Coca-Cola Zero', NAME_TIER_LABEL_READ)).toEqual({
      label: 'Coca-Cola Zero', tier: NAME_TIER_LABEL_READ,
    });

    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'f1',
      items: [{ name: 'beverage in red can', confidence: 0.8, region: 'whole', frame_id: 'f1', box_2d: [180, 220, 820, 740], category: 'drink', source: 'whole' }],
    });
    const tappedId = inv.list()[0].itemId;
    const merged = inv.mergeLookCloserResult({
      frameId: 'f1',
      pose: { camX: 0, camY: 0 },
      tapBox2d: [180, 220, 820, 740],
      targetItemId: tappedId,
      candidate: { name: 'Coca-Cola Goût Original', confidence: 0.94, region: 'tap', frame_id: 'f1', category: 'drink' },
    });
    expect(merged.outcome).toBe('updated_existing');
    expect(merged.labelUpgraded).toBe(true);
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].label).toBe('Coca-Cola Goût Original');
    expect(inv.list()[0].nameSourceTier).toBe(NAME_TIER_LOOK_CLOSER);
  });

  it('#998 PR 3/5: whole-frame progress shows immediately as grey identifying and clears on ranking; tile-only stays 2-frame', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'f1',
      stage: 'progress',
      items: [
        { name: 'Coca-Cola', confidence: 0.95, region: 'whole', frame_id: 'f1', box_2d: [150, 220, 820, 740], category: 'drink', source: 'whole' },
        { name: 'Tile Snack', confidence: 0.88, region: 'r0c1', frame_id: 'f1', box_2d: [120, 620, 320, 840], category: 'packaged_food', source: 'tile' },
      ],
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].label).toBe('Coca-Cola');
    expect(inv.list()[0].temporalStatus).toBe('confirmed');
    expect(inv.list()[0].identifying).toBe(true);

    inv.applyReg6ClinicalRanking({
      frameId: 'f1',
      ranked: [{ id: inv.list()[0].itemId, label: 'Coca-Cola', rank: 1, level: 'alert', per100: { calories: 42, saturatedFat: 0, sodium: 3 }, portionG: 330, form: 'drink' }],
    });
    inv.clearIdentifyingForFrame('f1');
    expect(inv.list()[0].identifying).toBe(false);
  });

  it('#998 PR 4/5: treats compound generic drink/can phrases as generic and ignores unreadable inside identified box', () => {
    expect(isGenericFoodLabel('orange beverage can')).toBe(true);
    expect(isGenericFoodLabel('orange soda can')).toBe(true);
    expect(isGenericFoodLabel('canned beverage')).toBe(true);
    expect(isGenericFoodLabel('canned drink')).toBe(true);
    expect(isGenericFoodLabel('Coca-Cola Original')).toBe(false);

    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'f1',
      items: [{ name: 'orange beverage can', confidence: 0.9, region: 'whole', frame_id: 'f1', box_2d: [150, 200, 850, 750], category: 'drink', source: 'whole' }],
    });
    const cokeId = inv.list()[0].itemId;
    inv.addReg6Frame({
      frameId: 'f2',
      items: [{ name: 'Coca-Cola', confidence: 0.9, region: 'whole', frame_id: 'f2', box_2d: [160, 210, 840, 740], category: 'drink', source: 'whole' }],
      unreadable: [{ region: 'r1c0', reason: 'blurry', box_2d: [300, 300, 500, 500] }],
      projectedBoxesByItemId: { [cokeId]: [155, 205, 845, 745] },
    });
    inv.addReg6Frame({
      frameId: 'f3',
      items: [{ name: 'orange soda can', confidence: 0.9, region: 'whole', frame_id: 'f3', box_2d: [160, 210, 840, 740], category: 'drink', source: 'whole' }],
      unreadable: [{ region: 'r1c0', reason: 'blurry', box_2d: [300, 300, 500, 500] }],
      projectedBoxesByItemId: { [cokeId]: [160, 210, 840, 740] },
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].label).toBe('Coca-Cola');
  });
});

describe('#998 PR 3 world-direction identity & pendingTileItems leak', () => {
  it('matches the same physical item across camera pan by world direction (~3-5 deg) when projected boxes are absent', () => {
    const inv = new SessionInventory();
    const fov = { hDeg: 52, vDeg: 68 };
    inv.addReg6Frame({
      frameId: 'kf_1',
      items: [{ name: 'dried chickpeas', confidence: 0.9, region: 'whole', frame_id: 'kf_1', box_2d: [300, 600, 700, 800], source: 'whole' }],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    inv.addReg6Frame({
      frameId: 'kf_2',
      items: [{ name: 'chickpeas jar', confidence: 0.95, region: 'whole', frame_id: 'kf_2', box_2d: [300, 215, 700, 415], source: 'whole' }],
      captureAim: { yaw: 20, pitch: 0 },
      captureFov: fov,
    });
    expect(inv.list()).toHaveLength(1);
    const wd = computeItemWorldDirection({ yaw: 0, pitch: 0 }, [300, 600, 700, 800], fov);
    expect(angularDistanceDeg(wd, inv.list()[0].worldDir!)).toBeLessThan(1.0);
  });

  it('does not merge two distinct items at different world directions even with the same label', () => {
    const inv = new SessionInventory();
    const fov = { hDeg: 52, vDeg: 68 };
    inv.addReg6Frame({
      frameId: 'kf_1',
      items: [{ name: 'dried lentils', confidence: 0.9, region: 'whole', frame_id: 'kf_1', box_2d: [300, 700, 700, 900], source: 'whole' }],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    inv.addReg6Frame({
      frameId: 'kf_2',
      items: [{ name: 'dried lentils', confidence: 0.9, region: 'whole', frame_id: 'kf_2', box_2d: [300, 700, 700, 900], source: 'whole' }],
      captureAim: { yaw: -25, pitch: 0 },
      captureFov: fov,
    });
    expect(inv.list()).toHaveLength(2);
  });

  it('breaks close world-direction ties by name without merging unrelated nearby items', () => {
    const inv = new SessionInventory();
    const fov = { hDeg: 52, vDeg: 68 };
    inv.addReg6Frame({
      frameId: 'kf_1',
      items: [
        { name: 'dried spaghetti', confidence: 0.9, region: 'whole', frame_id: 'kf_1', box_2d: [300, 440, 700, 520], source: 'whole' },
        { name: 'green lentils', confidence: 0.9, region: 'whole', frame_id: 'kf_1', box_2d: [300, 480, 700, 560], source: 'whole' },
      ],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    inv.addReg6Frame({
      frameId: 'kf_2',
      items: [{ name: 'spaghetti', confidence: 0.92, region: 'whole', frame_id: 'kf_2', box_2d: [300, 460, 700, 540], source: 'whole' }],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    expect(inv.list()).toHaveLength(2);
    expect(inv.list()[0].label.toLowerCase()).toContain('spaghetti');
    expect(inv.list()[0].lastFrameId).toBe('kf_2');
  });

  it('does not promote a duplicate tile item via name matching in pendingTileItems', () => {
    const inv = new SessionInventory();
    const fov = { hDeg: 52, vDeg: 68 };
    inv.addReg6Frame({
      frameId: 'kf_1',
      items: [{ name: 'corn kernels', confidence: 0.8, region: 'r0c0', frame_id: 'kf_1', box_2d: [100, 100, 280, 280], source: 'tile' }],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    inv.addReg6Frame({
      frameId: 'kf_2',
      items: [{ name: 'corn kernels', confidence: 0.8, region: 'r2c1', frame_id: 'kf_2', box_2d: [700, 700, 880, 880], source: 'tile' }],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    expect(inv.list()).toHaveLength(0);
  });

  it('reconciles two disjoint-frame items brought within <= 5 deg without merging same-frame neighbors', () => {
    const inv = new SessionInventory();
    const fov = { hDeg: 52, vDeg: 68 };
    inv.addReg6Frame({
      frameId: 'kf_1',
      items: [{ name: 'dried chickpeas', confidence: 0.9, region: 'whole', frame_id: 'kf_1', box_2d: [300, 400, 700, 600], source: 'whole' }],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    inv.addReg6Frame({
      frameId: 'kf_2',
      items: [{ name: 'dried peas', confidence: 0.9, region: 'whole', frame_id: 'kf_2', box_2d: [300, 554, 700, 754], source: 'whole' }],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    expect(inv.list()).toHaveLength(2);
    const idA = inv.list()[0].itemId;
    inv.addReg6Frame({
      frameId: 'kf_3',
      items: [{ name: 'dried chickpeas', confidence: 0.95, region: 'whole', frame_id: 'kf_3', box_2d: [300, 535, 700, 735], source: 'whole' }],
      projectedBoxesByItemId: { [idA]: [300, 535, 700, 735] },
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    expect(inv.list()).toHaveLength(1);
    const invSame = new SessionInventory();
    invSame.addReg6Frame({
      frameId: 'kf_1',
      items: [
        { name: 'dried chickpeas', confidence: 0.9, region: 'whole', frame_id: 'kf_1', box_2d: [300, 420, 700, 520], source: 'whole' },
        { name: 'dried lentils', confidence: 0.9, region: 'whole', frame_id: 'kf_1', box_2d: [300, 470, 700, 570], source: 'whole' },
      ],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    expect(invSame.list()).toHaveLength(2);
  });

  it('#998 PR 9: tall/cropped jar merges purely by 2D angular box overlap even with different names', () => {
    const inv = new SessionInventory();
    const fov = { hDeg: 52, vDeg: 68 };
    // Frame 1: dried spaghetti jar shifted right
    inv.addReg6Frame({
      frameId: 'kf_1',
      items: [
        { name: 'dried white beans', confidence: 0.9, region: 'whole', frame_id: 'kf_1', box_2d: [320, 400, 850, 700], source: 'whole' },
      ],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    // Frame 2: same jar seen from slight pan/crop shift (center > 5 deg apart: 6.56 deg) with completely different name
    inv.addReg6Frame({
      frameId: 'kf_2',
      items: [
        { name: 'dried food pieces in jar', confidence: 0.92, region: 'whole', frame_id: 'kf_2', box_2d: [300, 220, 810, 640], source: 'whole' },
      ],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    expect(inv.list()).toHaveLength(1);
    const ab1 = computeItemWorldAngularBox({ yaw: 0, pitch: 0 }, [320, 400, 850, 700], fov);
    const ab2 = computeItemWorldAngularBox({ yaw: 0, pitch: 0 }, [300, 220, 810, 640], fov);
    expect(worldAngularBoxOverlap(ab1, ab2).iou).toBeGreaterThanOrEqual(0.25);
  });

  it('#998 PR 9: two distinct adjacent jars (~8 deg apart, non-overlapping angular boxes) NEVER merge even with identical names', () => {
    const inv = new SessionInventory();
    const fov = { hDeg: 52, vDeg: 68 };
    inv.addReg6Frame({
      frameId: 'kf_1',
      items: [
        { name: 'dried beans', confidence: 0.9, region: 'whole', frame_id: 'kf_1', box_2d: [350, 400, 650, 500], source: 'whole' },
      ],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    // Shifted 8 deg yaw with no angular box overlap -> MUST stay separate even with identical label
    inv.addReg6Frame({
      frameId: 'kf_2',
      items: [
        { name: 'dried beans', confidence: 0.92, region: 'whole', frame_id: 'kf_2', box_2d: [350, 400, 650, 500], source: 'whole' },
      ],
      captureAim: { yaw: 8.0, pitch: 0 },
      captureFov: fov,
    });
    expect(inv.list()).toHaveLength(2);
  });

  it('#998 PR 9: panning sign invariance keeps stationary object at same world yaw & angular box', () => {
    const fov = { hDeg: 52, vDeg: 68 };
    // Stationary object centered at x=0.8 when yaw=0 -> offset +0.3*52 = +15.6 deg
    const boxA: [number, number, number, number] = [300, 700, 700, 900];
    // Pan right by +31.2 deg -> object shifts to x=0.2 (offset -0.3*52 = -15.6 deg -> world yaw still +15.6 deg)
    const boxB: [number, number, number, number] = [300, 100, 700, 300];
    const wdA = computeItemWorldDirection({ yaw: 0, pitch: 0 }, boxA, fov);
    const wdB = computeItemWorldDirection({ yaw: 31.2, pitch: 0 }, boxB, fov);
    expect(angularDistanceDeg(wdA, wdB)).toBeLessThan(0.01);
    const abA = computeItemWorldAngularBox({ yaw: 0, pitch: 0 }, boxA, fov);
    const abB = computeItemWorldAngularBox({ yaw: 31.2, pitch: 0 }, boxB, fov);
    expect(worldAngularBoxOverlap(abA, abB).iou).toBeGreaterThan(0.99);
  });

  it('#998 PR 9: tall jar split top/bottom overlap merges across frames purely by angular box geometry', () => {
    const inv = new SessionInventory();
    const fov = { hDeg: 52, vDeg: 68 };
    inv.addReg6Frame({
      frameId: 'kf_1',
      items: [
        { name: 'tall glass jar top', confidence: 0.9, region: 'whole', frame_id: 'kf_1', box_2d: [250, 500, 480, 700], source: 'whole' },
      ],
      captureAim: { yaw: -110.4, pitch: 0 },
      captureFov: fov,
    });
    inv.addReg6Frame({
      frameId: 'kf_2',
      items: [
        { name: 'tall glass jar bottom', confidence: 0.9, region: 'whole', frame_id: 'kf_2', box_2d: [330, 500, 560, 700], source: 'whole' },
      ],
      captureAim: { yaw: -110.4, pitch: 0 },
      captureFov: fov,
    });
    // Centers are 5.44 deg apart (> 5 deg), but angular box IoU is ~0.48 -> merges purely by position
    expect(inv.list()).toHaveLength(1);
  });

  it('#998 PR 9: pan-drift jar merges via unpadded 2D angular box IoU >= 0.20 with different names', () => {
    const inv = new SessionInventory();
    const fov = { hDeg: 52, vDeg: 68 };
    inv.addReg6Frame({
      frameId: 'kf_2',
      items: [
        { name: 'dried yellow split peas', confidence: 0.9, region: 'whole', frame_id: 'kf_2', box_2d: [330, 640, 600, 850], source: 'whole' },
      ],
      captureAim: { yaw: -86.0, pitch: 0 },
      captureFov: fov,
    });
    inv.addReg6Frame({
      frameId: 'kf_4',
      items: [
        { name: 'pale yellow legumes', confidence: 0.9, region: 'whole', frame_id: 'kf_4', box_2d: [350, 150, 600, 360], source: 'whole' },
      ],
      captureAim: { yaw: -67.5, pitch: 0 },
      captureFov: fov,
    });
    // Centers are 7.01 deg apart (> 5 deg), but unpadded angular box IoU is 0.210 (>= 0.20)
    const ab1 = computeItemWorldAngularBox({ yaw: -86.0, pitch: 0 }, [330, 640, 600, 850], fov);
    const ab2 = computeItemWorldAngularBox({ yaw: -67.5, pitch: 0 }, [350, 150, 600, 360], fov);
    expect(worldAngularBoxOverlap(ab1, ab2).iou).toBeGreaterThanOrEqual(0.20);
    expect(inv.list()).toHaveLength(1);
  });

  it('purges non-food items vetoed by Pass 2 nonFoodIds, nonFoodLabels, or edible:false', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'kf_4',
      items: [
        { name: 'Spaghetti', confidence: 0.95, region: 'whole', frame_id: 'kf_4', box_2d: [200, 200, 800, 500], source: 'whole' },
        { name: 'Biseptine', confidence: 0.88, region: 'whole', frame_id: 'kf_4', box_2d: [500, 600, 850, 800], source: 'whole' },
        { name: 'Hand Sanitizer', confidence: 0.85, region: 'whole', frame_id: 'kf_4', box_2d: [100, 650, 350, 850], source: 'whole' },
      ],
    });
    expect(inv.list()).toHaveLength(3);

    inv.applyReg6ClinicalRanking({
      frameId: 'kf_4',
      ranked: [
        { id: inv.list()[0].itemId, label: 'Spaghetti', rank: 1, level: 'good', per100: { calories: 350, saturatedFat: 0.3, sodium: 5 }, portionG: 80, form: 'packaged' },
        { label: 'Hand Sanitizer', edible: false, rank: 2, level: 'neutral' },
      ],
      nonFoodLabels: ['Biseptine'],
    });
    expect(inv.list().map((it) => it.label)).toEqual(['Spaghetti']);
  });
});

describe('PR 6 once-per-itemId nutrition & lazy explanation', () => {
  it('matches estimates strictly by itemId (never by name) and skips already-estimated items', () => {
    const inv = new SessionInventory();
    const added = inv.addReg6Frame({
      frameId: 'kf_1',
      items: [
        { name: 'Coca-Cola', confidence: 0.95, region: 'whole', frame_id: 'kf_1', box_2d: [100, 100, 800, 400] },
        { name: 'Ping Pong Cleaner', confidence: 0.9, region: 'r1c1', frame_id: 'kf_1', box_2d: [600, 600, 850, 800] },
      ],
    });
    expect(inv.getItemsNeedingNutrition()).toHaveLength(2);
    const cokeId = added[0].itemId;
    const cleanerId = added[1].itemId;

    inv.applyReg6NutritionEstimates({
      estimates: [
        { id: cokeId, per100: { calories: 42, saturatedFat: 0, salt: 0.01, addedSugar: 10.6 }, portionG: 330, form: 'drink' },
        { id: 'wrong_id_same_name', per100: { calories: 999, saturatedFat: 99, salt: 9 }, portionG: 100, form: 'packaged' },
      ],
      nonFoodIds: [cleanerId],
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.getItem(cokeId)?.nutrition?.per100?.calories).toBe(42);
    expect(inv.getItem(cokeId)?.nutritionEstimated).toBe(true);
    expect(inv.getItemsNeedingNutrition()).toHaveLength(0);

    expect(inv.applyItemExplanation(cokeId, { short_reason: 'High added sugar', summary: '35 g sugar per can.' })).toBe(true);
    expect(inv.getItem(cokeId)?.shortReasonLoaded).toBe(true);
    expect(inv.getItem(cokeId)?.detailSummary).toBe('35 g sugar per can.');
  });
});

describe('#998 PR 10 observed details persistence & merge', () => {
  it('merges observed details across frames without overwriting known values with unknown', () => {
    const inv = new SessionInventory();
    const fov = { hDeg: 52, vDeg: 68 };
    inv.addReg6Frame({
      frameId: 'f1',
      items: [{
        name: 'dark beans',
        confidence: 0.85,
        region: 'whole',
        frame_id: 'f1',
        box_2d: [300, 300, 700, 600],
        category: 'pantry_ingredient',
        source: 'whole',
        details: { state: 'dried', container: 'glass_jar', productType: 'legumes', visibleText: 'unknown', brand: 'unknown' },
      }],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    inv.addReg6Frame({
      frameId: 'f2',
      items: [{
        name: 'dark beans',
        confidence: 0.9,
        region: 'whole',
        frame_id: 'f2',
        box_2d: [305, 305, 695, 595],
        category: 'pantry_ingredient',
        source: 'whole',
        details: { state: 'unknown', container: 'unknown', productType: 'unknown', visibleText: 'Haricots Noirs', brand: 'Bio' },
      }],
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: fov,
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].details).toEqual({
      state: 'dried',
      container: 'glass_jar',
      productType: 'legumes',
      visibleText: 'Haricots Noirs',
      brand: 'Bio',
    });
  });
});
