/**
 * #998 PR 10 — Pure browser-safe observed visual details shared between
 * vision scan (server), SessionInventory (client), and nutrition estimator.
 * Every field allows explicit "unknown" so no stage invents missing details.
 */

export const REG6_FOOD_STATES = [
  'dried',
  'cooked',
  'fresh',
  'frozen',
  'canned',
  'liquid',
  'baked',
  'unknown',
] as const;

export type Reg6FoodState = (typeof REG6_FOOD_STATES)[number];
const REG6_FOOD_STATE_SET = new Set<string>(REG6_FOOD_STATES);

export interface Reg6ObservedDetails {
  state: Reg6FoodState;
  container: string;
  productType: string;
  visibleText: string;
  brand: string;
}

export function normalizeReg6FoodState(raw: unknown): Reg6FoodState {
  const v = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (REG6_FOOD_STATE_SET.has(v)) return v as Reg6FoodState;
  if (v === 'dry') return 'dried';
  if (v === 'raw') return 'fresh';
  return 'unknown';
}

function cleanObservedField(raw: unknown, maxLen: number): string {
  const v = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!v) return 'unknown';
  const low = v.toLowerCase();
  if (low === 'unknown' || low === 'n/a' || low === 'none' || low === 'null' || low === '-') return 'unknown';
  return v.slice(0, maxLen);
}

export function normalizeReg6ObservedDetails(raw: any): Reg6ObservedDetails {
  if (!raw || typeof raw !== 'object') {
    return {
      state: 'unknown',
      container: 'unknown',
      productType: 'unknown',
      visibleText: 'unknown',
      brand: 'unknown',
    };
  }
  const src = raw.details && typeof raw.details === 'object' ? raw.details : raw;
  return {
    state: normalizeReg6FoodState(src.state ?? src.st),
    container: cleanObservedField(src.container ?? src.ctr, 32),
    productType: cleanObservedField(src.productType ?? src.product_type ?? src.pt, 48),
    visibleText: cleanObservedField(src.visibleText ?? src.visible_text ?? src.txt, 80),
    brand: cleanObservedField(src.brand ?? src.br, 40),
  };
}

export function hasObservedDetailKeys(raw: any): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const src = raw.details && typeof raw.details === 'object' ? raw.details : raw;
  return [
    'state', 'st',
    'container', 'ctr',
    'productType', 'product_type', 'pt',
    'visibleText', 'visible_text', 'txt',
    'brand', 'br',
  ].some((k) => src[k] !== undefined && src[k] !== null && String(src[k]).trim() !== '');
}

export function mergeReg6ObservedDetails(
  existing?: Reg6ObservedDetails | null,
  incoming?: Reg6ObservedDetails | null,
): Reg6ObservedDetails | undefined {
  if (!existing && !incoming) return undefined;
  if (!existing) return normalizeReg6ObservedDetails(incoming);
  if (!incoming) return normalizeReg6ObservedDetails(existing);
  const a = normalizeReg6ObservedDetails(existing);
  const b = normalizeReg6ObservedDetails(incoming);
  const pickStr = (x: string, y: string): string => {
    if (x === 'unknown') return y;
    if (y === 'unknown') return x;
    return y.length > x.length ? y : x;
  };
  return {
    state: a.state !== 'unknown' ? a.state : b.state,
    container: pickStr(a.container, b.container),
    productType: pickStr(a.productType, b.productType),
    visibleText: pickStr(a.visibleText, b.visibleText),
    brand: pickStr(a.brand, b.brand),
  };
}
