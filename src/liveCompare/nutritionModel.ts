/**
 * #998 UX-0 — Pure nutrition master model for Live Compare v10.
 *
 * Master representation = per 100 g + weightG.
 * Displayed total = per100 * weightG / 100, so both views always agree.
 * Salt is stored and displayed in grams (never sodium):
 *   salt_g = (sodium_mg / 1000) * 2.5 = sodium_mg * 0.0025
 *
 * Precedence (hard rule): user > label / pack > estimate.
 */
import { pickAllExplicitNutritionTargets } from '../utils/nutritionTargetStatus.js';

export type NutritionSource = 'estimate' | 'pack' | 'label' | 'user';
export type FoodForm = 'packaged' | 'drink' | 'plated' | 'menu_line' | 'loose';
export type ItemNutritionStatus = 'identified' | 'unclear';
export type NutritionBasis = 'per100' | 'total';
export type NutritionColorLevel = 'good' | 'neutral' | 'bad' | 'unknown';
export type NutrientLevel = 'low' | 'amber' | 'red';
export type NutrientKey = 'calories' | 'saturatedFat' | 'salt';
export type ExtraDriverKey = 'addedSugar' | 'transFat' | 'carbohydrates' | 'potassium' | 'clinical';
export type DriverNutrientKey = NutrientKey | ExtraDriverKey;

export interface Per100Values {
  calories: number;
  saturatedFat: number;
  salt: number;
  addedSugar?: number;
  transFat?: number;
  carbohydrates?: number;
  protein?: number;
  totalFibre?: number;
  solubleFibre?: number;
  potassium?: number;
}

export interface ExtraDriverIcon {
  key: ExtraDriverKey;
  pct?: number;
  level: NutrientLevel;
}

export interface ItemColorEvaluation {
  color: NutritionColorLevel;
  driverIcon: ExtraDriverIcon | null;
  reason?: 'base' | 'extra_nutrient' | 'clinical_floor' | 'unknown';
}

export function getPer100Unit(form?: FoodForm): '100 ml' | '100 g' {
  return form === 'drink' ? '100 ml' : '100 g';
}

export function getPortionUnit(form?: FoodForm): 'ml' | 'g' {
  return form === 'drink' ? 'ml' : 'g';
}

export interface FieldSources {
  calories: NutritionSource;
  saturatedFat: NutritionSource;
  salt: NutritionSource;
  weightG: NutritionSource;
}

export interface NutritionSnapshot {
  per100: Per100Values | null;
  weightG: number;
  source: FieldSources;
  atMs: number;
  reason?: string;
}

export interface SessionItemNutrition {
  per100: Per100Values | null;
  estimatePer100: Per100Values | null;
  weightG: number;
  estimateWeightG: number;
  source: FieldSources;
  form: FoodForm;
  status: ItemNutritionStatus;
  history: NutritionSnapshot[];
}

export const NUTRIENT_KEYS: readonly NutrientKey[] = ['calories', 'saturatedFat', 'salt'] as const;

export const DAILY_TARGET_FALLBACKS: Per100Values = {
  calories: 2000,
  saturatedFat: 20,
  salt: 6,
  addedSugar: 30,
  transFat: 2,
};

export const DAILY_TARGET_CUTOFFS = {
  amberPct: 15,
  redPct: 35,
} as const;

export const SOURCE_RANK: Record<NutritionSource, number> = {
  estimate: 1,
  pack: 2,
  label: 2,
  user: 3,
};

export const MAX_NUTRITION_HISTORY = 10;

export function defaultFieldSources(source: NutritionSource = 'estimate'): FieldSources {
  return {
    calories: source,
    saturatedFat: source,
    salt: source,
    weightG: source,
  };
}

export function createEmptyNutrition(
  status: ItemNutritionStatus = 'unclear',
  form: FoodForm = 'packaged',
): SessionItemNutrition {
  return {
    per100: null,
    estimatePer100: null,
    weightG: status === 'unclear' ? 0 : 100,
    estimateWeightG: status === 'unclear' ? 0 : 100,
    source: defaultFieldSources('estimate'),
    form,
    status,
    history: [],
  };
}

export function createNutritionFromEstimate(args: {
  per100: Per100Values | null;
  weightG: number;
  form?: FoodForm;
  status?: ItemNutritionStatus;
}): SessionItemNutrition {
  const validWeight = Number.isFinite(args.weightG) && args.weightG > 0 ? Math.round(args.weightG) : 100;
  const cleanPer100 = args.per100 ? clonePer100(args.per100) : null;
  return {
    per100: cleanPer100,
    estimatePer100: cleanPer100 ? clonePer100(cleanPer100) : null,
    weightG: cleanPer100 ? validWeight : 0,
    estimateWeightG: cleanPer100 ? validWeight : 0,
    source: defaultFieldSources('estimate'),
    form: args.form || 'packaged',
    status: args.status || (cleanPer100 ? 'identified' : 'unclear'),
    history: [],
  };
}

const OPTIONAL_EXTRA_KEYS = ['addedSugar', 'transFat', 'carbohydrates', 'protein', 'totalFibre', 'solubleFibre', 'potassium'] as const;

function clonePer100(p: Per100Values): Per100Values {
  const out: Per100Values = {
    calories: Number(p.calories) || 0,
    saturatedFat: Number(p.saturatedFat) || 0,
    salt: Number(p.salt) || 0,
  };
  for (const k of OPTIONAL_EXTRA_KEYS) {
    const val = Number(p[k]);
    if (Number.isFinite(val) && val >= 0) out[k] = val;
  }
  return out;
}

function cloneSources(s: FieldSources): FieldSources {
  return {
    calories: s.calories,
    saturatedFat: s.saturatedFat,
    salt: s.salt,
    weightG: s.weightG,
  };
}

function pushHistory(
  existing: SessionItemNutrition,
  reason?: string,
  atMs = Date.now(),
): NutritionSnapshot[] {
  const snap: NutritionSnapshot = {
    per100: existing.per100 ? clonePer100(existing.per100) : null,
    weightG: existing.weightG,
    source: cloneSources(existing.source),
    atMs,
    ...(reason ? { reason } : {}),
  };
  const next = [...existing.history, snap];
  if (next.length > MAX_NUTRITION_HISTORY) {
    return next.slice(next.length - MAX_NUTRITION_HISTORY);
  }
  return next;
}

/** Convert sodium in milligrams to salt in grams: (mg / 1000) * 2.5. */
export function sodiumMgToSaltG(sodiumMg: number): number {
  const n = Number(sodiumMg);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 0.0025 * 1000) / 1000;
}

/**
 * Resolve numeric daily targets for calories (kcal), saturatedFat (g), and salt (g).
 * Calls pickExplicitTargets() (which reads sodium in mg) and falls back to
 * DAILY_TARGET_FALLBACKS only for missing keys, returning usedDefaults for logging.
 */
export function resolveDailyTargets(
  dailyNutrientTargets: Record<string, any> | null | undefined,
): { targets: Per100Values; usedDefaults: NutrientKey[] } {
  const explicit = pickAllExplicitNutritionTargets(dailyNutrientTargets);
  const usedDefaults: NutrientKey[] = [];

  let calories = explicit.calories;
  if (!(Number.isFinite(calories) && calories > 0)) {
    calories = DAILY_TARGET_FALLBACKS.calories;
    usedDefaults.push('calories');
  }

  let saturatedFat = explicit.saturatedFat;
  if (!(Number.isFinite(saturatedFat) && saturatedFat > 0)) {
    saturatedFat = DAILY_TARGET_FALLBACKS.saturatedFat;
    usedDefaults.push('saturatedFat');
  }

  const explicitSalt = Number(dailyNutrientTargets?.salt);
  let salt: number;
  if (Number.isFinite(explicitSalt) && explicitSalt > 0) {
    salt = explicitSalt;
  } else if (Number.isFinite(explicit.sodium) && explicit.sodium > 0) {
    salt = sodiumMgToSaltG(explicit.sodium);
  } else {
    salt = DAILY_TARGET_FALLBACKS.salt;
    usedDefaults.push('salt');
  }

  const targets: Per100Values = {
    calories,
    saturatedFat,
    salt,
    addedSugar: Number.isFinite(explicit.addedSugar) && explicit.addedSugar > 0 ? explicit.addedSugar : DAILY_TARGET_FALLBACKS.addedSugar,
    transFat: Number.isFinite(explicit.transFat) && explicit.transFat > 0 ? explicit.transFat : DAILY_TARGET_FALLBACKS.transFat,
  };
  if (Number.isFinite(explicit.carbohydrates) && explicit.carbohydrates > 0) targets.carbohydrates = explicit.carbohydrates;
  if (Number.isFinite(explicit.potassium) && explicit.potassium > 0) targets.potassium = explicit.potassium;
  if (Number.isFinite(explicit.protein) && explicit.protein > 0) targets.protein = explicit.protein;
  if (Number.isFinite(explicit.totalFibre) && explicit.totalFibre > 0) targets.totalFibre = explicit.totalFibre;
  if (Number.isFinite(explicit.solubleFibre) && explicit.solubleFibre > 0) targets.solubleFibre = explicit.solubleFibre;
  return { targets, usedDefaults };
}

export function normalizeFoodForm(raw: unknown, fallback: FoodForm = 'packaged'): FoodForm {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'packaged' || v === 'drink' || v === 'plated' || v === 'menu_line' || v === 'loose') return v;
  if (v === 'beverage' || v === 'soda' || v === 'juice' || v === 'coffee' || v === 'tea' || v === 'milk' || v === 'liquid') return 'drink';
  if (v === 'menu' || v === 'menu-line' || v === 'dish_menu') return 'menu_line';
  if (v === 'plate' || v === 'prepared' || v === 'restaurant') return 'plated';
  if (v === 'fresh' || v === 'unlabelled' || v === 'bulk') return 'loose';
  return fallback;
}

export function sanityCheckPer100(per100: Per100Values): { ok: boolean; reason?: string } {
  if (!Number.isFinite(per100.calories) || per100.calories < 0 || per100.calories > 900) {
    return { ok: false, reason: `calories_out_of_range:${per100.calories}` };
  }
  if (!Number.isFinite(per100.saturatedFat) || per100.saturatedFat < 0 || per100.saturatedFat > 100) {
    return { ok: false, reason: `saturatedFat_out_of_range:${per100.saturatedFat}` };
  }
  if (!Number.isFinite(per100.salt) || per100.salt < 0 || per100.salt > 100) {
    return { ok: false, reason: `salt_out_of_range:${per100.salt}` };
  }
  return { ok: true };
}

/**
 * Prefer model-emitted per100 directly (avoiding compounding two estimates).
 * Falls back to deriving per100 from per-serving approxNutrients / portionG * 100.
 * Converts sodium (mg) -> salt (g) when salt is absent.
 */
export function derivePer100FromApprox(args: {
  per100?: Partial<Per100Values & { sodium?: number }> | null;
  approxNutrients?: Record<string, any> | null;
  portionG?: number | null;
}): { per100: Per100Values | null; weightG: number; sanityFail: boolean; sanityReason?: string } {
  const rawPortion = Number(args.portionG);
  const weightG = Number.isFinite(rawPortion) && rawPortion >= 5 && rawPortion <= 5000
    ? Math.round(rawPortion)
    : 100;

  let candidate: Per100Values | null = null;

  if (args.per100 && typeof args.per100 === 'object') {
    const p = args.per100;
    const cal = Number(p.calories);
    const sat = Number(p.saturatedFat);
    const hasSalt = p.salt !== undefined && p.salt !== null && Number.isFinite(Number(p.salt));
    const salt = hasSalt ? Number(p.salt) : sodiumMgToSaltG(Number(p.sodium));
    if (Number.isFinite(cal) || Number.isFinite(sat) || hasSalt || Number.isFinite(Number(p.sodium))) {
      candidate = {
        calories: Number.isFinite(cal) ? Math.max(0, Math.round(cal * 10) / 10) : 0,
        saturatedFat: Number.isFinite(sat) ? Math.max(0, Math.round(sat * 100) / 100) : 0,
        salt: Math.max(0, Math.round(salt * 1000) / 1000),
      };
    }
  }

  if (!candidate && args.approxNutrients && typeof args.approxNutrients === 'object') {
    const a = args.approxNutrients;
    const hasAny =
      (a.calories !== undefined && Number.isFinite(Number(a.calories)))
      || (a.saturatedFat !== undefined && Number.isFinite(Number(a.saturatedFat)))
      || (a.sodium !== undefined && Number.isFinite(Number(a.sodium)))
      || (a.salt !== undefined && Number.isFinite(Number(a.salt)));
    if (hasAny) {
      const scale = 100 / weightG;
      const cal = Math.max(0, Number(a.calories) || 0) * scale;
      const sat = Math.max(0, Number(a.saturatedFat) || 0) * scale;
      const hasSalt = a.salt !== undefined && a.salt !== null && Number.isFinite(Number(a.salt));
      const salt = hasSalt
        ? Math.max(0, Number(a.salt)) * scale
        : sodiumMgToSaltG(Math.max(0, Number(a.sodium) || 0) * scale);
      candidate = {
        calories: Math.round(cal * 10) / 10,
        saturatedFat: Math.round(sat * 100) / 100,
        salt: Math.round(salt * 1000) / 1000,
      };
    }
  }

  if (!candidate) {
    return { per100: null, weightG, sanityFail: false };
  }

  // #998 PR 1/5: preserve/derive optional targeted nutrient keys (addedSugar, transFat, etc.)
  const scale = 100 / weightG;
  const rawP = args.per100 && typeof args.per100 === 'object' ? (args.per100 as Record<string, any>) : null;
  const rawA = args.approxNutrients && typeof args.approxNutrients === 'object' ? args.approxNutrients : null;
  for (const key of OPTIONAL_EXTRA_KEYS) {
    const pv = rawP?.[key];
    if (pv !== undefined && pv !== null && Number.isFinite(Number(pv)) && Number(pv) >= 0) {
      candidate[key] = Math.round(Number(pv) * 10) / 10;
    } else {
      const av = rawA?.[key];
      if (av !== undefined && av !== null && Number.isFinite(Number(av)) && Number(av) >= 0) {
        candidate[key] = Math.round(Number(av) * scale * 10) / 10;
      }
    }
  }

  const check = sanityCheckPer100(candidate);
  if (!check.ok) {
    return { per100: null, weightG, sanityFail: true, sanityReason: check.reason };
  }
  return { per100: candidate, weightG, sanityFail: false };
}

export function computeRawValue(
  nutrition: Pick<SessionItemNutrition, 'per100' | 'weightG' | 'status'>,
  key: NutrientKey,
  basis: NutritionBasis,
): number | null {
  if (nutrition.status === 'unclear' || !nutrition.per100) return null;
  const base = Number(nutrition.per100[key]);
  if (!Number.isFinite(base)) return null;
  if (basis === 'total') {
    const w = Number.isFinite(nutrition.weightG) && nutrition.weightG > 0 ? nutrition.weightG : 0;
    return (base * w) / 100;
  }
  return base;
}

export function computeDisplayedValue(
  nutrition: Pick<SessionItemNutrition, 'per100' | 'weightG' | 'status'>,
  key: NutrientKey,
  basis: NutritionBasis,
): number | null {
  const raw = computeRawValue(nutrition, key, basis);
  if (raw === null) return null;
  if (key === 'calories') return Math.round(raw);
  return Math.round(raw * 10) / 10;
}

export function computeNutrientPct(
  nutrition: Pick<SessionItemNutrition, 'per100' | 'weightG' | 'status'>,
  key: NutrientKey,
  basis: NutritionBasis,
  targets: Per100Values = DAILY_TARGET_FALLBACKS,
): number {
  const raw = computeRawValue(nutrition, key, basis);
  if (raw === null) return 0;
  const target = Number(targets[key]) > 0 ? Number(targets[key]) : DAILY_TARGET_FALLBACKS[key];
  return (raw / target) * 100;
}

export function computeNutrientLevel(pct: number): NutrientLevel {
  if (pct >= DAILY_TARGET_CUTOFFS.redPct) return 'red';
  if (pct > DAILY_TARGET_CUTOFFS.amberPct) return 'amber';
  return 'low';
}

/**
 * Worst-nutrient colour invariant:
 * - unclear / missing values -> 'unknown' (never 'good')
 * - any nutrient > 35% -> 'bad' (red)
 * - any nutrient > 15% -> 'neutral' (amber)
 * - otherwise -> 'good' (green)
 */
function rankLevelFloor(rankedLevel?: string | null): 'bad' | 'neutral' | null {
  const rl = String(rankedLevel || '').toLowerCase();
  if (rl === 'alert') return 'bad';
  if (rl === 'warning') return 'neutral';
  return null;
}

const EXTRA_LIMIT_KEYS: ReadonlyArray<Exclude<ExtraDriverKey, 'clinical'>> = [
  'addedSugar',
  'transFat',
  'carbohydrates',
  'potassium',
];

export function evaluateItemColor(
  nutrition: Pick<SessionItemNutrition, 'per100' | 'weightG' | 'status'>,
  basis: NutritionBasis,
  targets: Per100Values = DAILY_TARGET_FALLBACKS,
  rankedLevel?: string | null,
): ItemColorEvaluation {
  const floor = rankLevelFloor(rankedLevel);
  if (nutrition.status === 'unclear' || !nutrition.per100) {
    if (floor) {
      return {
        color: floor,
        driverIcon: { key: 'clinical', level: floor === 'bad' ? 'red' : 'amber' },
        reason: 'clinical_floor',
      };
    }
    return { color: 'unknown', driverIcon: null, reason: 'unknown' };
  }

  let worstBasePct = 0;
  let worstBaseLevel: NutrientLevel = 'low';
  for (const key of NUTRIENT_KEYS) {
    const pct = computeNutrientPct(nutrition, key, basis, targets);
    const lv = computeNutrientLevel(pct);
    if (pct > worstBasePct) {
      worstBasePct = pct;
      worstBaseLevel = lv;
    }
  }

  let worstExtra: ExtraDriverIcon | null = null;
  let worstExtraPct = 0;
  for (const k of EXTRA_LIMIT_KEYS) {
    const rawBase = Number(nutrition.per100[k]);
    const target = Number(targets[k] ?? DAILY_TARGET_FALLBACKS[k]);
    if (!(Number.isFinite(rawBase) && rawBase >= 0 && Number.isFinite(target) && target > 0)) continue;
    const raw = basis === 'total'
      ? (rawBase * (Number.isFinite(nutrition.weightG) && nutrition.weightG > 0 ? nutrition.weightG : 0)) / 100
      : rawBase;
    const pct = (raw / target) * 100;
    const lv = computeNutrientLevel(pct);
    if (pct > worstExtraPct) {
      worstExtraPct = pct;
      worstExtra = { key: k, pct, level: lv };
    }
  }

  const levelRank = (l: NutrientLevel) => (l === 'red' ? 2 : l === 'amber' ? 1 : 0);
  const colorFromRank = (r: number): NutritionColorLevel => (r >= 2 ? 'bad' : r === 1 ? 'neutral' : 'good');
  const baseRank = levelRank(worstBaseLevel);
  const extraRank = worstExtra ? levelRank(worstExtra.level) : -1;
  const floorRank = floor === 'bad' ? 2 : floor === 'neutral' ? 1 : 0;

  const numericRank = Math.max(baseRank, extraRank);
  const finalRank = Math.max(numericRank, floorRank);
  const finalColor = colorFromRank(finalRank);

  if (worstExtra && extraRank > baseRank && extraRank >= floorRank && extraRank >= 1) {
    return { color: finalColor, driverIcon: worstExtra, reason: 'extra_nutrient' };
  }
  if (floor && floorRank > numericRank) {
    return {
      color: finalColor,
      driverIcon: { key: 'clinical', level: floor === 'bad' ? 'red' : 'amber' },
      reason: 'clinical_floor',
    };
  }
  return { color: finalColor, driverIcon: null, reason: 'base' };
}

export function computeItemColor(
  nutrition: Pick<SessionItemNutrition, 'per100' | 'weightG' | 'status'>,
  basis: NutritionBasis,
  targets: Per100Values = DAILY_TARGET_FALLBACKS,
  rankedLevel?: string | null,
): NutritionColorLevel {
  return evaluateItemColor(nutrition, basis, targets, rankedLevel).color;
}

export function computeIconFillRatio(pct: number): number {
  if (!Number.isFinite(pct) || pct <= 0) return 0;
  return Math.min(1, pct / DAILY_TARGET_CUTOFFS.redPct);
}

/** Detects when daily-target colour disagrees with model rank level (for logging only). */
export function detectColourVsLevelConflict(
  color: NutritionColorLevel,
  rankedLevel?: string | null,
): boolean {
  if (!rankedLevel || color === 'unknown') return false;
  const rl = String(rankedLevel).toLowerCase();
  if (color === 'good' && (rl === 'warning' || rl === 'alert')) return true;
  if (color === 'bad' && rl === 'good') return true;
  return false;
}

/** Default toggle basis: Total when majority of visible items are plated or menu_line. */
export function defaultBasisForItems(items: Array<{ form?: FoodForm }>): NutritionBasis {
  if (!items.length) return 'per100';
  let dishCount = 0;
  for (const it of items) {
    if (it.form === 'plated' || it.form === 'menu_line') dishCount += 1;
  }
  return dishCount > items.length / 2 ? 'total' : 'per100';
}

export function stepWeightG(currentG: number, deltaDir: -1 | 1): number {
  const cur = Number.isFinite(currentG) && currentG > 0 ? currentG : 100;
  const step = cur >= 100 || (cur === 100 && deltaDir > 0) ? (deltaDir < 0 && cur === 100 ? 5 : 10) : 5;
  return Math.max(5, Math.min(5000, Math.round(cur + deltaDir * step)));
}

export function hasAnyNonEstimateSource(nutrition: SessionItemNutrition): boolean {
  return (
    nutrition.source.calories !== 'estimate'
    || nutrition.source.saturatedFat !== 'estimate'
    || nutrition.source.salt !== 'estimate'
    || nutrition.source.weightG !== 'estimate'
  );
}

/**
 * Merge a fresh scan/look-closer estimate without ever overwriting stronger
 * sources (`label`, `pack`, `user`). Always updates stored estimate baseline.
 */
export function mergeEstimateIntoNutrition(
  existing: SessionItemNutrition,
  incoming: {
    per100: Per100Values | null;
    weightG?: number | null;
    form?: FoodForm;
    status?: ItemNutritionStatus;
  },
): SessionItemNutrition {
  const nextForm = incoming.form || existing.form;
  if (!incoming.per100) {
    return { ...existing, form: nextForm };
  }
  const incWeight = Number.isFinite(Number(incoming.weightG)) && Number(incoming.weightG) > 0
    ? Math.round(Number(incoming.weightG))
    : (existing.estimateWeightG > 0 ? existing.estimateWeightG : 100);

  const nextEstimatePer100 = clonePer100(incoming.per100);
  const currentPer100: Per100Values = existing.per100
    ? clonePer100(existing.per100)
    : clonePer100(nextEstimatePer100);

  for (const key of NUTRIENT_KEYS) {
    if (existing.per100 === null || existing.source[key] === 'estimate') {
      currentPer100[key] = nextEstimatePer100[key];
    }
  }
  for (const k of OPTIONAL_EXTRA_KEYS) {
    if (nextEstimatePer100[k] !== undefined) currentPer100[k] = nextEstimatePer100[k];
  }

  const nextWeightG = (existing.weightG <= 0 || existing.source.weightG === 'estimate')
    ? incWeight
    : existing.weightG;

  return {
    per100: currentPer100,
    estimatePer100: nextEstimatePer100,
    weightG: nextWeightG,
    estimateWeightG: incWeight,
    source: cloneSources(existing.source),
    form: nextForm,
    status: incoming.status || 'identified',
    history: existing.history,
  };
}

/**
 * Apply an inline user nutrient edit.
 * If edited in `total` mode, re-derives per100 at the current weightG so a
 * later weight edit rescales consistently (owner decision #3).
 */
export function applyUserNutrientEdit(
  existing: SessionItemNutrition,
  key: NutrientKey,
  displayedValue: number,
  basis: NutritionBasis,
  atMs = Date.now(),
): SessionItemNutrition {
  if (!Number.isFinite(displayedValue) || displayedValue < 0) return existing;
  const weight = existing.weightG > 0 ? existing.weightG : 100;
  const newPer100Val = basis === 'total'
    ? (displayedValue / weight) * 100
    : displayedValue;
  const basePer100: Per100Values = existing.per100
    ? clonePer100(existing.per100)
    : { calories: 0, saturatedFat: 0, salt: 0 };
  basePer100[key] = Math.round(newPer100Val * 1000) / 1000;
  const nextSource = cloneSources(existing.source);
  nextSource[key] = 'user';
  return {
    ...existing,
    per100: basePer100,
    weightG: weight,
    source: nextSource,
    status: 'identified',
    history: pushHistory(existing, `user_edit_${key}`, atMs),
  };
}

export function applyUserWeightEdit(
  existing: SessionItemNutrition,
  newWeightG: number,
  atMs = Date.now(),
): SessionItemNutrition {
  const w = Math.max(5, Math.min(5000, Math.round(Number(newWeightG))));
  if (!Number.isFinite(w) || w === existing.weightG) return existing;
  const nextSource = cloneSources(existing.source);
  nextSource.weightG = 'user';
  return {
    ...existing,
    weightG: w,
    source: nextSource,
    history: pushHistory(existing, 'user_edit_weight', atMs),
  };
}

export interface LabelApplicationResult {
  next: SessionItemNutrition;
  changedFields: Array<NutrientKey | 'weightG'>;
  previousDisplayed: Partial<Record<NutrientKey, number>>;
}

/**
 * Apply OCR nutrition-label values (per 100 g + optional net weight).
 * Never overwrites a field whose source is already `user`.
 */
export function applyLabelToNutrition(
  existing: SessionItemNutrition,
  label: {
    calories?: number | null;
    saturatedFat?: number | null;
    salt?: number | null;
    netWeightG?: number | null;
  },
  basis: NutritionBasis = 'per100',
  atMs = Date.now(),
): LabelApplicationResult {
  const nextPer100: Per100Values = existing.per100
    ? clonePer100(existing.per100)
    : { calories: 0, saturatedFat: 0, salt: 0 };
  const nextSource = cloneSources(existing.source);
  const changedFields: Array<NutrientKey | 'weightG'> = [];
  const previousDisplayed: Partial<Record<NutrientKey, number>> = {};

  for (const key of NUTRIENT_KEYS) {
    const raw = label[key];
    if (raw === undefined || raw === null || !Number.isFinite(Number(raw)) || Number(raw) < 0) continue;
    if (existing.source[key] === 'user') continue;
    const prev = computeDisplayedValue(existing, key, basis);
    const val = Math.round(Number(raw) * 1000) / 1000;
    if (prev !== null) previousDisplayed[key] = prev;
    nextPer100[key] = val;
    nextSource[key] = 'label';
    changedFields.push(key);
  }

  let nextWeightG = existing.weightG;
  const rawW = Number(label.netWeightG);
  if (Number.isFinite(rawW) && rawW >= 5 && rawW <= 5000 && existing.source.weightG !== 'user') {
    nextWeightG = Math.round(rawW);
    nextSource.weightG = 'label';
    changedFields.push('weightG');
  }

  if (changedFields.length === 0) {
    return { next: existing, changedFields: [], previousDisplayed: {} };
  }

  return {
    next: {
      ...existing,
      per100: nextPer100,
      weightG: nextWeightG > 0 ? nextWeightG : 100,
      source: nextSource,
      status: 'identified',
      history: pushHistory(existing, 'label_apply', atMs),
    },
    changedFields,
    previousDisplayed,
  };
}

export function undoNutrition(existing: SessionItemNutrition): SessionItemNutrition {
  if (existing.history.length === 0) return existing;
  const history = existing.history.slice(0, -1);
  const prev = existing.history[existing.history.length - 1];
  return {
    ...existing,
    per100: prev.per100 ? clonePer100(prev.per100) : null,
    weightG: prev.weightG,
    source: cloneSources(prev.source),
    status: prev.per100 ? 'identified' : 'unclear',
    history,
  };
}

export function resetNutritionToEstimate(
  existing: SessionItemNutrition,
  atMs = Date.now(),
): SessionItemNutrition {
  return {
    ...existing,
    per100: existing.estimatePer100 ? clonePer100(existing.estimatePer100) : null,
    weightG: existing.estimateWeightG > 0 ? existing.estimateWeightG : (existing.estimatePer100 ? 100 : 0),
    source: defaultFieldSources('estimate'),
    status: existing.estimatePer100 ? 'identified' : 'unclear',
    history: pushHistory(existing, 'reset_to_estimate', atMs),
  };
}
