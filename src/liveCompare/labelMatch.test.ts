import { describe, it, expect } from 'vitest';
import {
  matchNutritionLabel,
  shouldAskRenameConflict,
  tokenSimilarity,
  unicodeTokens,
  type LabelMatchCandidate,
} from './labelMatch.js';

const baseSnackCandidates: LabelMatchCandidate[] = [
  { itemId: 'c1', label: 'Spicy chickpeas with paprika', form: 'packaged', status: 'identified', box_2d: [80, 20, 420, 580], inView: true, estimateKcalPer100: 405, weightG: 100 },
  { itemId: 'c2', label: "Pom'Lisse chips paysannes nature", form: 'packaged', status: 'identified', box_2d: [420, 20, 900, 560], inView: true, estimateKcalPer100: 530, weightG: 125 },
  { itemId: 'c3', label: 'Sesame seaweed snack', form: 'packaged', status: 'identified', box_2d: [120, 620, 420, 980], inView: true, estimateKcalPer100: 490, weightG: 40 },
  { itemId: 'c4', label: 'Unclear item', form: 'packaged', status: 'unclear', box_2d: [300, 600, 450, 750], inView: true, estimateKcalPer100: null, weightG: 0 },
];

describe('#998 UX-5 labelMatch (28 cases, target: 0 wrong-item auto-applies)', () => {
  it('1. explicit target always auto-applies to chosen column item', () => {
    const d = matchNutritionLabel({
      label: { productName: null, per100: { calories: 520 } },
      candidates: baseSnackCandidates,
      explicitTargetItemId: 'c2',
    });
    expect(d.action).toBe('auto_apply');
    expect(d.targetItemIds).toEqual(['c2']);
    expect(d.reason).toBe('explicit_target');
  });

  it('2. named French pack matches Pom Lisse chips', () => {
    const d = matchNutritionLabel({
      label: { productName: "Pom'Lisse chips paysannes nature", per100: { calories: 530, salt: 1.3 }, netWeightG: 150 },
      candidates: baseSnackCandidates,
    });
    expect(d.action).toBe('auto_apply');
    expect(d.targetItemIds).toEqual(['c2']);
  });

  it('3. named label with accents / case mismatch still matches', () => {
    const d = matchNutritionLabel({
      label: { productName: 'ÉPICE CHICKPEAS PAPRIKA', per100: { calories: 400 } },
      candidates: baseSnackCandidates,
    });
    expect(d.action).toBe('auto_apply');
    expect(d.targetItemIds).toEqual(['c1']);
  });

  it('4. label box overlapping a single item auto-applies by box_overlap', () => {
    const d = matchNutritionLabel({
      label: { productName: null, per100: { calories: 410 }, labelBox2d: [120, 80, 340, 400] },
      candidates: baseSnackCandidates,
    });
    expect(d.action).toBe('auto_apply');
    expect(d.targetItemIds).toEqual(['c1']);
    expect(d.reason).toBe('box_overlap');
  });

  it('5. unnamed label fitting multiple packs asks (never guesses)', () => {
    const d = matchNutritionLabel({
      label: { productName: null, per100: { calories: 470, saturatedFat: 5.8, salt: 1.1 }, netWeightG: 45 },
      candidates: baseSnackCandidates,
    });
    expect(d.action).toBe('ask');
    expect(d.targetItemIds).toEqual([]);
    expect(d.candidates.length).toBeLessThanOrEqual(3);
    expect(d.candidates.some((c) => c.candidate.itemId === 'c4')).toBe(false); // unclear excluded
  });

  it('6. single candidate with unnamed label asks safely instead of blind auto-apply', () => {
    const d = matchNutritionLabel({
      label: { productName: null, per100: { calories: 470 } },
      candidates: [baseSnackCandidates[0]],
    });
    expect(d.action).toBe('ask');
    expect(d.targetItemIds).toEqual([]);
  });

  it('7. named label for item NOT in view returns no_match', () => {
    const d = matchNutritionLabel({
      label: { productName: 'Nutella Hazelnut Spread', per100: { calories: 539, saturatedFat: 10.6, salt: 0.1 } },
      candidates: baseSnackCandidates,
    });
    expect(d.action).toBe('no_match');
    expect(d.targetItemIds).toEqual([]);
  });

  it('8. plated dish & menu_line are never matched to packaged nutrition label', () => {
    const restaurant: LabelMatchCandidate[] = [
      { itemId: 'm1', label: 'Spaghetti carbonara', form: 'plated', status: 'identified', inView: true, estimateKcalPer100: 220 },
      { itemId: 'm2', label: 'Garlic bread', form: 'menu_line', status: 'identified', inView: true, estimateKcalPer100: 350 },
    ];
    const d = matchNutritionLabel({
      label: { productName: 'Spaghetti carbonara', per100: { calories: 220 } },
      candidates: restaurant,
    });
    expect(d.action).toBe('no_match');
  });

  it('9. identical packs receive label together with identicalPackCount = 2', () => {
    const twins: LabelMatchCandidate[] = [
      { itemId: 't1', label: "Pom'Lisse chips paysannes", form: 'packaged', status: 'identified', inView: true, estimateKcalPer100: 530, weightG: 125 },
      { itemId: 't2', label: "Pom'Lisse chips paysannes", form: 'packaged', status: 'identified', inView: true, estimateKcalPer100: 530, weightG: 125 },
      { itemId: 't3', label: 'Sesame seaweed snack', form: 'packaged', status: 'identified', inView: true, estimateKcalPer100: 490, weightG: 40 },
    ];
    const d = matchNutritionLabel({
      label: { productName: "Pom'Lisse chips paysannes", per100: { calories: 530 } },
      candidates: twins,
    });
    expect(d.action).toBe('auto_apply');
    expect(d.targetItemIds).toEqual(['t1', 't2']);
    expect(d.identicalPackCount).toBe(2);
  });

  it('10. same product name but very different pack weights does not group as identical packs', () => {
    const diffWeights: LabelMatchCandidate[] = [
      { itemId: 'w1', label: "Pom'Lisse chips paysannes", form: 'packaged', status: 'identified', inView: true, estimateKcalPer100: 530, weightG: 45 },
      { itemId: 'w2', label: "Pom'Lisse chips paysannes", form: 'packaged', status: 'identified', inView: true, estimateKcalPer100: 530, weightG: 200 },
    ];
    const d = matchNutritionLabel({
      label: { productName: "Pom'Lisse chips paysannes", per100: { calories: 530 } },
      candidates: diffWeights,
    });
    expect(d.action).toBe('ask');
  });

  it('11. two similar brands ask instead of guessing wrong brand', () => {
    const similar: LabelMatchCandidate[] = [
      { itemId: 's1', label: 'Chocolate oat biscuits milk', form: 'packaged', status: 'identified', inView: true, estimateKcalPer100: 480 },
      { itemId: 's2', label: 'Chocolate oat biscuits dark', form: 'packaged', status: 'identified', inView: true, estimateKcalPer100: 490 },
    ];
    const d = matchNutritionLabel({
      label: { productName: 'Chocolate oat biscuits', per100: { calories: 485 } },
      candidates: similar,
    });
    expect(d.action).toBe('ask');
  });

  it('12. preserves CJK / non-Latin tokens and matches Asian pack labels', () => {
    expect(unicodeTokens('夾心海苔 芝麻').length).toBeGreaterThan(2);
    const asian: LabelMatchCandidate[] = [
      { itemId: 'a1', label: '夾心海苔 芝麻', form: 'packaged', status: 'identified', inView: true, estimateKcalPer100: 490 },
      { itemId: 'a2', label: '韓風麻辣味 即食海蜇絲', form: 'packaged', status: 'identified', inView: true, estimateKcalPer100: 45 },
    ];
    const d = matchNutritionLabel({
      label: { productName: '芝麻夾心海苔', per100: { calories: 488 } },
      candidates: asian,
    });
    expect(d.action).toBe('auto_apply');
    expect(d.targetItemIds).toEqual(['a1']);
  });

  it('13. Indonesian label matches Indonesian snack pack', () => {
    const idn: LabelMatchCandidate[] = [
      { itemId: 'id1', label: 'Keripik singkong pedas', form: 'packaged', status: 'identified', inView: true, estimateKcalPer100: 510 },
      { itemId: 'id2', label: 'Kacang bawang goreng', form: 'packaged', status: 'identified', inView: true, estimateKcalPer100: 590 },
    ];
    const d = matchNutritionLabel({
      label: { productName: 'Keripik Singkong Pedas', per100: { calories: 500 } },
      candidates: idn,
    });
    expect(d.action).toBe('auto_apply');
    expect(d.targetItemIds).toEqual(['id1']);
  });

  it('14. unclear-only session returns no_match', () => {
    const d = matchNutritionLabel({
      label: { productName: 'Anything', per100: { calories: 300 } },
      candidates: [baseSnackCandidates[3]],
    });
    expect(d.action).toBe('no_match');
  });

  it('15. empty candidate list returns no_match', () => {
    const d = matchNutritionLabel({
      label: { productName: 'Chips', per100: { calories: 500 } },
      candidates: [],
    });
    expect(d.action).toBe('no_match');
  });

  it('16. rename conflict asks only when edited and similarity < 0.50', () => {
    expect(shouldAskRenameConflict('Pom Lisse Chips', 'Beef Jerky', true)).toBe(true);
    expect(shouldAskRenameConflict('Pom Lisse Chips', 'Beef Jerky', false)).toBe(false);
    expect(shouldAskRenameConflict('Pom Lisse Chips', 'Pom Lisse Chips Nature', true)).toBe(false);
  });

  it('17-28. batch safety matrix (wrong language, partial blurry names, loose fruit, out-of-view packs)', () => {
    const matrix: Array<{
      name: string;
      label: { productName: string | null; per100: { calories: number }; labelBox2d?: [number, number, number, number] };
      cands: LabelMatchCandidate[];
      expectAction: 'auto_apply' | 'ask' | 'no_match';
      expectId?: string;
    }> = [
      { name: '17. wrong language generic label', label: { productName: 'Schokolade Vollmilch', per100: { calories: 540 } }, cands: baseSnackCandidates, expectAction: 'no_match' },
      { name: '18. partial blurry 1-word chips', label: { productName: 'chips', per100: { calories: 525 } }, cands: baseSnackCandidates, expectAction: 'auto_apply', expectId: 'c2' },
      { name: '19. blurry seaweed', label: { productName: 'seaweed', per100: { calories: 485 } }, cands: baseSnackCandidates, expectAction: 'auto_apply', expectId: 'c3' },
      { name: '20. unnamed kcal=45 fits none uniquely -> ask', label: { productName: null, per100: { calories: 45 } }, cands: baseSnackCandidates, expectAction: 'ask' },
      { name: '21. unnamed kcal=530 close to c2/c3 -> ask', label: { productName: null, per100: { calories: 530 } }, cands: baseSnackCandidates, expectAction: 'ask' },
      { name: '22. box overlapping TWO items -> does not blind auto-apply', label: { productName: null, per100: { calories: 450 }, labelBox2d: [350, 20, 500, 560] }, cands: baseSnackCandidates, expectAction: 'ask' },
      { name: '23. out-of-view pack still matches by exact name', label: { productName: 'Dried citrus peel', per100: { calories: 290 } }, cands: [{ itemId: 'o1', label: 'Dried citrus peel', form: 'packaged', status: 'identified', inView: false, estimateKcalPer100: 290 }, ...baseSnackCandidates], expectAction: 'auto_apply', expectId: 'o1' },
      { name: '24. loose item eligible for explicit match', label: { productName: 'Roasted almonds', per100: { calories: 580 } }, cands: [{ itemId: 'l1', label: 'Roasted almonds', form: 'loose', status: 'identified', inView: true, estimateKcalPer100: 575 }], expectAction: 'auto_apply', expectId: 'l1' },
      { name: '25. unrelated brand with matching kcal -> no_match', label: { productName: 'Oreo cookies original', per100: { calories: 490 } }, cands: baseSnackCandidates, expectAction: 'no_match' },
      { name: '26. plated dish ignored while packaged item matches', label: { productName: 'Spicy chickpeas', per100: { calories: 405 } }, cands: [{ itemId: 'p1', label: 'Spicy chickpeas salad', form: 'plated', status: 'identified', inView: true, estimateKcalPer100: 150 }, baseSnackCandidates[0]], expectAction: 'auto_apply', expectId: 'c1' },
      { name: '27. empty productName whitespace treated as unnamed', label: { productName: '   ', per100: { calories: 400 } }, cands: baseSnackCandidates, expectAction: 'ask' },
      { name: '28. single-char fragment ignored as unnamed', label: { productName: 'a', per100: { calories: 400 } }, cands: baseSnackCandidates, expectAction: 'ask' },
    ];
    let wrongAutoApplies = 0;
    for (const tc of matrix) {
      const d = matchNutritionLabel({ label: tc.label, candidates: tc.cands });
      if (d.action === 'auto_apply' && tc.expectId && !d.targetItemIds.includes(tc.expectId)) wrongAutoApplies += 1;
      expect(d.action, tc.name).toBe(tc.expectAction);
      if (tc.expectId) expect(d.targetItemIds, tc.name).toEqual([tc.expectId]);
    }
    expect(wrongAutoApplies).toBe(0);
    expect(tokenSimilarity('hello world', 'hello world')).toBe(1);
  });
});
