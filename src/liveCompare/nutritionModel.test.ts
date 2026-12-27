import { describe, it, expect } from 'vitest';
import {
  DAILY_TARGET_FALLBACKS,
  applyLabelToNutrition,
  applyUserNutrientEdit,
  applyUserWeightEdit,
  computeDisplayedValue,
  computeIconFillRatio,
  computeItemColor,
  evaluateItemColor,
  getPer100Unit,
  getPortionUnit,
  normalizeFoodForm,
  computeNutrientLevel,
  computeNutrientPct,
  createEmptyNutrition,
  createNutritionFromEstimate,
  defaultBasisForItems,
  derivePer100FromApprox,
  detectColourVsLevelConflict,
  mergeEstimateIntoNutrition,
  resetNutritionToEstimate,
  resolveDailyTargets,
  sanityCheckPer100,
  sodiumMgToSaltG,
  stepWeightG,
  undoNutrition,
} from './nutritionModel.js';

describe('#998 UX-0 nutritionModel', () => {
  it('converts sodium mg to salt g accurately', () => {
    expect(sodiumMgToSaltG(400)).toBeCloseTo(1.0, 3);
    expect(sodiumMgToSaltG(1000)).toBeCloseTo(2.5, 3);
    expect(sodiumMgToSaltG(0)).toBe(0);
    expect(sodiumMgToSaltG(-50)).toBe(0);
  });

  it('resolves daily targets via pickExplicitTargets and flags defaults', () => {
    const empty = resolveDailyTargets(null);
    expect(empty.targets).toEqual(DAILY_TARGET_FALLBACKS);
    expect(empty.usedDefaults).toEqual(['calories', 'saturatedFat', 'salt']);

    const explicit = resolveDailyTargets({ calories: 1800, saturatedFat: 15, sodium: 2000 });
    expect(explicit.targets.calories).toBe(1800);
    expect(explicit.targets.saturatedFat).toBe(15);
    expect(explicit.targets.salt).toBeCloseTo(5.0, 3);
    expect(explicit.usedDefaults).toEqual([]);
  });

  it('prefers direct per100 over approxNutrients/portionG and checks sanity bounds', () => {
    const direct = derivePer100FromApprox({
      per100: { calories: 530, saturatedFat: 3.1, sodium: 640 },
      approxNutrients: { calories: 200, saturatedFat: 1, sodium: 200 },
      portionG: 125,
    });
    expect(direct.sanityFail).toBe(false);
    expect(direct.weightG).toBe(125);
    expect(direct.per100?.calories).toBe(530);
    expect(direct.per100?.salt).toBeCloseTo(1.6, 3);

    const derived = derivePer100FromApprox({
      approxNutrients: { calories: 150, saturatedFat: 1.5, sodium: 300 },
      portionG: 50,
    });
    expect(derived.per100?.calories).toBe(300);
    expect(derived.per100?.saturatedFat).toBe(3);
    expect(derived.per100?.salt).toBeCloseTo(1.5, 3);

    expect(sanityCheckPer100({ calories: 950, saturatedFat: 5, salt: 1 }).ok).toBe(false);
    expect(derivePer100FromApprox({ per100: { calories: 1200, saturatedFat: 5, sodium: 100 } }).sanityFail).toBe(true);
  });

  it('computes totals, pct, fill ratio, cut-offs, and enforces worst-nutrient colour invariant', () => {
    const n = createNutritionFromEstimate({
      per100: { calories: 200, saturatedFat: 2, salt: 2.5 },
      weightG: 150,
      form: 'packaged',
    });
    // Per 100 g: cal=10% (low), sat=10% (low), salt=41.7% (red) -> item MUST be bad!
    expect(computeDisplayedValue(n, 'calories', 'per100')).toBe(200);
    expect(computeDisplayedValue(n, 'calories', 'total')).toBe(300);
    expect(computeDisplayedValue(n, 'salt', 'total')).toBe(3.8);
    expect(computeNutrientLevel(computeNutrientPct(n, 'calories', 'per100'))).toBe('low');
    expect(computeNutrientLevel(computeNutrientPct(n, 'salt', 'per100'))).toBe('red');
    expect(computeItemColor(n, 'per100')).toBe('bad');
    expect(computeIconFillRatio(35)).toBe(1);
    expect(computeIconFillRatio(70)).toBe(1);
    expect(computeIconFillRatio(17.5)).toBeCloseTo(0.5, 3);

    // Amber nutrient -> never green
    const amber = createNutritionFromEstimate({
      per100: { calories: 400, saturatedFat: 1, salt: 0.2 },
      weightG: 50,
    });
    expect(computeItemColor(amber, 'per100')).toBe('neutral'); // 20% kcal
    expect(computeItemColor(amber, 'total')).toBe('good'); // 10% kcal (toggle recolours!)

    // Unclear -> grey, never good
    const unclear = createEmptyNutrition('unclear');
    expect(computeItemColor(unclear, 'per100')).toBe('unknown');
    expect(computeDisplayedValue(unclear, 'calories', 'per100')).toBeNull();
    expect(detectColourVsLevelConflict('bad', 'good')).toBe(true);
    expect(detectColourVsLevelConflict('unknown', 'good')).toBe(false);
  });

  it('defaults basis to Total for plated/menu_line majority', () => {
    expect(defaultBasisForItems([{ form: 'plated' }, { form: 'menu_line' }, { form: 'packaged' }])).toBe('total');
    expect(defaultBasisForItems([{ form: 'packaged' }, { form: 'packaged' }, { form: 'plated' }])).toBe('per100');
  });

  it('steps weight 5 g below 100 g and 10 g at/above 100 g', () => {
    expect(stepWeightG(80, 1)).toBe(85);
    expect(stepWeightG(80, -1)).toBe(75);
    expect(stepWeightG(100, -1)).toBe(95);
    expect(stepWeightG(100, 1)).toBe(110);
    expect(stepWeightG(150, 1)).toBe(160);
    expect(stepWeightG(5, -1)).toBe(5);
  });

  it('enforces precedence user > label > estimate, supports total edit derivation, undo and reset', () => {
    let n = createNutritionFromEstimate({
      per100: { calories: 500, saturatedFat: 3, salt: 1.5 },
      weightG: 100,
    });
    // User edits calories in total mode at 100g -> 400 kcal/100g
    n = applyUserWeightEdit(n, 200); // weight 200g, total kcal now 1000
    n = applyUserNutrientEdit(n, 'calories', 800, 'total'); // per100 = 400
    expect(n.per100?.calories).toBe(400);
    expect(n.source.calories).toBe('user');
    expect(n.source.weightG).toBe('user');

    // Later weight edit rescales from re-derived per100
    n = applyUserWeightEdit(n, 100);
    expect(computeDisplayedValue(n, 'calories', 'total')).toBe(400);

    // Label apply updates sat & salt, NEVER overwrites user calories or weight
    const labRes = applyLabelToNutrition(n, { calories: 999, saturatedFat: 2.1, salt: 1.2, netWeightG: 150 });
    n = labRes.next;
    expect(n.per100?.calories).toBe(400);
    expect(n.per100?.saturatedFat).toBe(2.1);
    expect(n.per100?.salt).toBe(1.2);
    expect(n.weightG).toBe(100);
    expect(n.source.calories).toBe('user');
    expect(n.source.saturatedFat).toBe('label');
    expect(labRes.changedFields).toEqual(['saturatedFat', 'salt']);

    // Rescan estimate updates stored baseline ONLY, never user or label fields
    n = mergeEstimateIntoNutrition(n, {
      per100: { calories: 600, saturatedFat: 9, salt: 4 },
      weightG: 300,
    });
    expect(n.per100?.calories).toBe(400);
    expect(n.per100?.saturatedFat).toBe(2.1);
    expect(n.weightG).toBe(100);
    expect(n.estimatePer100?.calories).toBe(600);
    expect(n.estimateWeightG).toBe(300);

    // Undo reverts label apply
    n = undoNutrition(n);
    expect(n.per100?.saturatedFat).toBe(3);
    expect(n.source.saturatedFat).toBe('estimate');

    // Reset restores latest estimate baseline
    n = resetNutritionToEstimate(n);
    expect(n.per100?.calories).toBe(600);
    expect(n.weightG).toBe(300);
    expect(n.source.calories).toBe('estimate');
  });

  it('#998 PR 2: Coca-Cola (drink, high addedSugar) is red with 100 ml unit and addedSugar 4th driver icon', () => {
    expect(normalizeFoodForm('drink')).toBe('drink');
    expect(normalizeFoodForm('beverage')).toBe('drink');
    expect(getPer100Unit('drink')).toBe('100 ml');
    expect(getPortionUnit('drink')).toBe('ml');

    const coke = createNutritionFromEstimate({
      per100: { calories: 42, saturatedFat: 0, salt: 0, addedSugar: 10.6 },
      weightG: 330,
      form: 'drink',
    });
    const { targets } = resolveDailyTargets(null);
    const ev = evaluateItemColor(coke, 'per100', targets, 'alert');
    expect(ev.color).toBe('bad');
    expect(ev.driverIcon?.key).toBe('addedSugar');
    expect(computeItemColor(coke, 'per100', targets, 'alert')).toBe('bad');
  });

  it('#998 PR 6: ranker level NEVER overrides numeric TS colour (missing per100 stays unknown)', () => {
    const mystery = createNutritionFromEstimate({
      per100: { calories: 40, saturatedFat: 0, salt: 0 },
      weightG: 200,
      form: 'packaged',
    });
    const { targets } = resolveDailyTargets(null);
    const ev = evaluateItemColor(mystery, 'per100', targets, 'alert');
    expect(ev.color).toBe('good');
    expect(ev.driverIcon).toBeNull();

    const warn = evaluateItemColor(mystery, 'per100', targets, 'warning');
    expect(warn.color).toBe('good');
    expect(warn.driverIcon).toBeNull();

    const empty = createEmptyNutrition('identified');
    expect(evaluateItemColor(empty, 'per100', targets, 'alert').color).toBe('unknown');
  });

  it('#998 PR 2: when base 3 (salt) drives red, NO 4th driver icon is shown', () => {
    const chips = createNutritionFromEstimate({
      per100: { calories: 530, saturatedFat: 3.1, salt: 2.5, addedSugar: 1.0 },
      weightG: 100,
      form: 'packaged',
    });
    const { targets } = resolveDailyTargets(null);
    const ev = evaluateItemColor(chips, 'per100', targets, 'alert');
    expect(ev.color).toBe('bad');
    expect(ev.driverIcon).toBeNull();
  });

  it('#998 PR 1/5: derivePer100FromApprox preserves per100.addedSugar and derives it from approxNutrients', () => {
    const fromPer100 = derivePer100FromApprox({
      per100: { calories: 42, saturatedFat: 0, sodium: 3, addedSugar: 10.6, transFat: 0.2 },
      portionG: 330,
    });
    expect(fromPer100.per100?.addedSugar).toBe(10.6);
    expect(fromPer100.per100?.transFat).toBe(0.2);

    const fromApprox = derivePer100FromApprox({
      per100: { calories: 42, saturatedFat: 0, sodium: 3 },
      approxNutrients: { calories: 139, addedSugar: 35 },
      portionG: 330,
    });
    expect(fromApprox.per100?.addedSugar).toBe(10.6);
    const { targets } = resolveDailyTargets(null);
    const coke = createNutritionFromEstimate({
      per100: fromApprox.per100!,
      weightG: 330,
      form: 'drink',
    });
    const ev = evaluateItemColor(coke, 'per100', targets, 'alert');
    expect(ev.color).toBe('bad');
    expect(ev.driverIcon?.key).toBe('addedSugar');
  });
});
