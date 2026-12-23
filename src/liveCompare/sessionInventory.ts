/**
 * Contract #934 — session-wide Live Compare inventory.
 *
 * Pure TypeScript (no DOM): keeps one authoritative manifest per scanned
 * keyframe/section and a globally deduplicated inventory across the whole
 * moving-video session. Switching/relocking a keyframe renders that keyframe's
 * manifest verbatim; the cumulative inventory lets Gemini Live compare items
 * from sections that are no longer in view.
 */
import type {
  CompareLevel,
  LiveCompareBox2d,
  LiveCompareManifestData,
  LiveCompareRanked,
} from '../components/LiveCompare/liveCompareCanvas.js';

export interface Pose2D {
  camX: number;
  camY: number;
}

/** Gradual scan lifecycle per item: placeholder -> coarse -> confirmed. */
export type ItemConfidence = 'scanning' | 'coarse' | 'confirmed';

export interface SessionInventoryItem {
  /** Session-unique id: `${keyframeId}_${localId}`. */
  itemId: string;
  /** Persistent display number (#1, #2, …) assigned once on first discovery. */
  objectId: number;
  /** Local id inside the owning keyframe manifest (e.g. i2). */
  localId: string;
  keyframeId: string;
  label: string;
  section: string;
  box_2d: [number, number, number, number];
  rank: number | null;
  level: CompareLevel;
  approxNutrients: Record<string, number>;
  /** Calories (kcal) derived from approxNutrients; null when unknown. */
  calories: number | null;
  short_reason: string;
  /** World position in viewport units (capture pose + box centre). */
  pose: Pose2D;
  camX: number;
  camY: number;
  /** Confidence tier; confirmed items are locked from redundant re-scans. */
  confidence: ItemConfidence;
  /** Contract alias for `confidence`: scanning | coarse | confirmed. */
  status: ItemConfidence;
  /** Auto-lock: true once confirmed (sharp view or 1280px refine verified). */
  locked: boolean;
  /** Best combined sharpness + closeness score seen for this item (0..1). */
  bestQualityScore: number;
  /** Distinct keyframe angles/crops seen for this item, capped at 3. */
  viewCount: number;
}

export interface KeyframeInventoryRecord {
  keyframeId: string;
  section: string;
  manifest: LiveCompareManifestData;
  /** Capture pose of the camera when this keyframe was snapshotted. */
  pose: Pose2D;
  createdAtMs: number;
  /** True once the shelf is fully mapped (refine returned 0 missed + 0 coarse). */
  complete: boolean;
  /** Background refine passes spent on this shelf angle (capped at 1). */
  refinePasses: number;
  refinedAtMs?: number;
}

export interface AddScanArgs {
  keyframeId: string;
  section: string;
  manifest: LiveCompareManifestData;
  pose: Pose2D;
  createdAtMs?: number;
  /** Per-scan override for the spatial overlap merge radius. */
  overlapRadius?: number;
  /**
   * Contract #934 Step 2 — true when the tracker had lost lock for this scan,
   * so an exact/bilingual label match may merge across a drifted pose. While
   * the tracker holds lock the plain overlap radius still applies.
   */
  driftMerge?: boolean;
  /**
   * Normalised sharpness of the captured frame (0..1). Omitted means the
   * frame was not graded, so items stay `coarse` until a sharp frame arrives.
   */
  frameQuality?: number;
}

export interface AddScanningPlaceholderArgs {
  keyframeId: string;
  section?: string;
  pose: Pose2D;
  createdAtMs?: number;
  /** Localised placeholder label (e.g. "Scanning…"). */
  label?: string;
  /** Optional region being scanned; defaults to the full frame. */
  box_2d?: [number, number, number, number];
}

export interface SessionInventoryOptions {
  /** Max world-pose distance (viewport units) treated as the same physical item. */
  overlapRadius?: number;
  /** Outer radius where a strong bilingual/exact label match may still merge. */
  driftRadius?: number;
  /** Min token Jaccard similarity for fuzzy label matching. */
  labelJaccardThreshold?: number;
}

// ── Contract #934 Step 2 — background refine merge types/helpers ────────────

function normalizeRefinementBox(raw: unknown): [number, number, number, number] {
  const src = Array.isArray(raw) ? raw : [0, 0, 0, 0];
  const vals = [0, 1, 2, 3].map((i) => {
    const n = Math.trunc(Number(src[i]));
    return Number.isFinite(n) ? Math.min(1000, Math.max(0, n)) : 0;
  });
  let [ymin, xmin, ymax, xmax] = vals as [number, number, number, number];
  if (ymin > ymax) [ymin, ymax] = [ymax, ymin];
  if (xmin > xmax) [xmin, xmax] = [xmax, xmin];
  return [ymin, xmin, ymax, xmax];
}

function normalizeRefinementLevel(raw: unknown): CompareLevel {
  const v = String(raw || '').toLowerCase();
  return v === 'good' || v === 'warning' || v === 'alert' ? v : 'neutral';
}

function mergeNutrients(
  base: Record<string, number>,
  extra: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = { ...(base || {}) };
  for (const [k, v] of Object.entries(extra || {})) {
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    if (!Number.isFinite(out[k]) || n > out[k]) out[k] = n;
  }
  return out;
}

export interface RefinementNewItem {
  label: string;
  box_2d: [number, number, number, number];
  approxNutrients?: Record<string, number>;
  calories?: number | null;
  short_reason?: string;
  level?: CompareLevel | string;
  rank?: number | null;
}

export interface RefinementUpgrade {
  id: string;
  label?: string;
  box_2d?: [number, number, number, number];
  approxNutrients?: Record<string, number>;
  calories?: number | null;
  short_reason?: string;
  level?: CompareLevel | string;
}

export interface ApplyRefinementArgs {
  keyframeId: string;
  newItems?: RefinementNewItem[];
  upgrades?: RefinementUpgrade[];
  /** Missed foods still reported by the refine pass (0 => complete). */
  missedCount?: number;
  /** Coarse items still remaining on the shelf after the merge (0 => complete). */
  remainingCoarseCount?: number;
  frameQuality?: number;
  refinedAtMs?: number;
}

export interface RefinementOutcome {
  keyframeId: string;
  addedItemIds: string[];
  upgradedItemIds: string[];
  dedupedCount: number;
  manifest: LiveCompareManifestData | null;
  complete: boolean;
}

/** Default spatial overlap radius in viewport units. */
export const DEFAULT_INVENTORY_OVERLAP_RADIUS = 0.85;
/** Drift allowance for a strong label match when the tracker lost lock. */
export const DEFAULT_DRIFT_MERGE_RADIUS = 2.5;
/** Default fuzzy label token-Jaccard threshold. */
export const DEFAULT_LABEL_JACCARD_THRESHOLD = 0.55;
/** Cap on distinct keyframe views retained per item. */
export const MAX_ITEM_VIEWS = 3;
/** Minimum normalised box area (fraction of the frame) for a confirmed item. */
export const MIN_CONFIRMED_BOX_AREA = 0.05;
/** Normalised frame sharpness floor for a confirmed item. */
export const MIN_CONFIRMED_FRAME_QUALITY = 0.55;
/** Combined sharpness + closeness floor for a confirmed item. */
export const MIN_CONFIRMED_QUALITY_SCORE = 0.72;
/** Local id used for an in-flight scanning placeholder row. */
export const SCANNING_PLACEHOLDER_LOCAL_ID = 'scanning';

// Generic packaging/state words stripped only when comparing labels, so panning
// a few inches does not mint a new inventory row for the same jar/pack.
const GENERIC_LABEL_PHRASES = [
  'jar of', 'bagged', 'bag of', 'bottle of', 'pack of', 'packet of',
  'package of', 'box of', 'tub of', 'container of',
];
const GENERIC_LABEL_WORDS = new Set([
  'jar', 'jars', 'bagged', 'bag', 'bags', 'bottle', 'bottles', 'pack', 'packs',
  'packet', 'packets', 'package', 'packages', 'packaging', 'frozen', 'of',
]);

// Container/utensil + generic filler words. A label made only of these does
// not identify a food, so it stays `coarse` even on a sharp close frame.
const GENERIC_CONFIDENCE_TOKENS = new Set([
  ...GENERIC_LABEL_WORDS,
  'ramekin', 'ramekins', 'cup', 'cups', 'tasse', 'tasses', 'bowl', 'bowls', 'bol',
  'plate', 'plates', 'assiette', 'assiettes', 'bouteille', 'bouteilles',
  'bocal', 'bocaux', 'container', 'containers', 'contenant', 'contenants',
  'recipient', 'recipients', 'packaged', 'emballage', 'emballages', 'paquet',
  'paquets', 'sachet', 'sachets', 'tupperware', 'box', 'boxes', 'boite',
  'boites', 'tin', 'tins', 'sac', 'sacs', 'can', 'cans', 'carton', 'cartons',
  'pouch', 'pouches', 'pot', 'pots', 'dish', 'dishes', 'utensil', 'utensils',
  'glass', 'glasses', 'verre', 'verres', 'pitcher', 'pitchers', 'carafe',
  'carafes', 'tub', 'tubs', 'food', 'foods', 'meal', 'meals', 'item', 'items',
  'product', 'products', 'leftover', 'leftovers', 'content', 'contents',
  'snack', 'snacks', 'unknown',
]);
const GENERIC_CONFIDENCE_FILLER = new Set([
  'a', 'an', 'the', 'of', 'with', 'and', 'or', 'in', 'on', 'for', 'small',
  'medium', 'large', 'mini', 'tiny', 'big', 'empty', 'full', 'half', 'open',
  'closed', 'lidded', 'lid', 'plastic', 'plastique', 'metal', 'metallique',
  'chilled', 'fresh', 'white', 'black', 'clear', 'transparent', 'red', 'blue',
  'green', 'yellow', 'brown',
]);

function stripDiacritics(text: string): string {
  return String(text || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

function labelTokens(label: string): string[] {
  return stripDiacritics(label)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

// ── Bilingual / synonym canonicalisation (Contract #934 Step 2) ────────────
//
// The fridge labels come back as `Local Name / English Translation`, so the
// same jar can be named "Sausage / Saucisson" in one scan and "Saucisson / Dry
// cured sausage" in the next. Comparing whole labels token-by-token would mint
// a second row; instead each bilingual segment is canonicalised through a small
// food-synonym table and then compared segment-to-segment.
const SYNONYM_GROUPS: string[][] = [
  ['peanut butter', 'beurre de cacahuete', 'pate a tartiner aux cacahuetes', 'cacahuete', 'arachide'],
  ['jam', 'fruit spread', 'confiture de fruits', 'confiture', 'preserve', 'preserves', 'marmelade'],
  ['sausage', 'saucisson', 'dry cured sausage', 'saucisson sec', 'saucisse'],
  ['soy sauce', 'sauce soja', 'soja', 'soya sauce'],
  ['mustard', 'moutarde'],
  ['honey', 'miel'],
  ['olive', 'olives', 'olivas', 'elies'],
  ['yogurt', 'yoghurt', 'yaourt', 'yahourt'],
  ['cheese', 'fromage', 'queso'],
  ['butter', 'beurre'],
  ['milk', 'lait', 'leche'],
  ['shrimp', 'prawn', 'crevette', 'crevettes', 'gamba'],
  ['fish', 'poisson', 'pescado'],
  ['chicken', 'poulet', 'pollo'],
  ['soup', 'soupe', 'sopa'],
  ['mayonnaise', 'mayo', 'mayonnaise'],
  ['ketchup', 'tomato sauce', 'sauce tomate'],
];

/** Canonical synonym token per normalised phrase (longest phrase wins). */
const SYNONYM_TO_CANONICAL = (() => {
  const table = new Map<string, string>();
  for (const group of SYNONYM_GROUPS) {
    const canonical = group[0];
    for (const phrase of group) {
      const key = stripDiacritics(phrase).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (key) table.set(key, canonical);
    }
  }
  return table;
})();

const SYNONYM_PHRASES = [...SYNONYM_TO_CANONICAL.keys()].sort((a, b) => b.length - a.length);

/**
 * Split `Local / English (note)` into its independently comparable segments:
 * "Sausage / Saucisson" -> ["Sausage", "Saucisson"].
 */
export function labelSegments(label: string): string[] {
  return String(label || '')
    .split(/\s*\/\s*|\s*\([^)]*\)\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Canonicalise one label: diacritic-free, packaging words stripped, every
 * known synonym phrase collapsed to one canonical entry.
 *
 * Synonyms are resolved in a single left-to-right pass over the tokens, so a
 * canonical phrase is never re-scanned ("dry cured sausage" cannot cascade
 * into "dry cured dry cured sausage").
 */
export function canonicalLabelText(label: string): string {
  const normalized = stripDiacritics(label).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!normalized) return '';
  const tokens = normalized.split(' ').filter(Boolean);
  const canonical: string[] = [];
  for (let i = 0; i < tokens.length;) {
    let matched: string | null = null;
    for (const phrase of SYNONYM_PHRASES) {
      const parts = phrase.split(' ');
      if (i + parts.length > tokens.length) continue;
      let ok = true;
      for (let k = 0; k < parts.length; k += 1) {
        if (tokens[i + k] !== parts[k]) { ok = false; break; }
      }
      if (ok) { matched = phrase; break; }
    }
    if (matched) {
      canonical.push(SYNONYM_TO_CANONICAL.get(matched) || matched);
      i += matched.split(' ').length;
    } else {
      canonical.push(tokens[i]);
      i += 1;
    }
  }
  const out: string[] = [];
  for (const token of canonical) {
    if (!token || GENERIC_LABEL_WORDS.has(token)) continue;
    if (out[out.length - 1] === token) continue; // collapse repeats ("soy sauce soy sauce")
    out.push(token);
  }
  return out.join(' ');
}

/** Token-set comparison of two canonical strings (equality/substring/Jaccard). */
function canonicalTextsMatch(a: string, b: string, minJaccard: number): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const paddedA = ` ${a} `;
  const paddedB = ` ${b} `;
  if (paddedA.includes(paddedB) || paddedB.includes(paddedA)) return true;
  const setA = new Set(a.split(' '));
  const setB = new Set(b.split(' '));
  let intersection = 0;
  for (const token of setA) if (setB.has(token)) intersection += 1;
  const union = setA.size + setB.size - intersection;
  return union > 0 && intersection / union >= minJaccard;
}

/**
 * Fuzzy label match used across overlapping views. Whole labels are compared
 * after canonicalisation, so the English half of one label meets the French
 * half of another ("Sausage / Saucisson" ~ "Saucisson / Dry cured sausage",
 * "Fruit Spread / Confiture de fruits" ~ "Jam / Confiture"). Deliberately not
 * segment-to-segment: a shared translation tail ("… Oats / Oat" vs "… Oats /
 * Oat") would otherwise merge two different shelves.
 */
export function labelsMatch(
  a: string,
  b: string,
  minJaccard: number = DEFAULT_LABEL_JACCARD_THRESHOLD,
): boolean {
  const rawA = labelTokens(a).join(' ');
  const rawB = labelTokens(b).join(' ');
  if (!rawA || !rawB) return false;
  if (rawA === rawB) return true;
  return canonicalTextsMatch(canonicalLabelText(a), canonicalLabelText(b), minJaccard);
}

/**
 * Bare category words are too weak to merge two detections on their own: two
 * different yogurts are still two products. They may never win a drift merge.
 */
const AMBIGUOUS_CATEGORY_TOKENS = new Set([
  'yogurt', 'yoghurt', 'yaourt', 'cheese', 'fromage', 'butter', 'beurre',
  'milk', 'lait', 'bread', 'pain', 'water', 'eau', 'juice', 'jus', 'sauce',
  'soup', 'soupe', 'oil', 'huile', 'rice', 'riz', 'pasta', 'meat', 'viande',
  'fish', 'poisson', 'chicken', 'poulet', 'egg', 'eggs', 'oeuf', 'oeufs',
  'chocolate', 'chocolat', 'coffee', 'cafe', 'tea', 'the', 'sugar', 'sucre',
  'salt', 'sel', 'flour', 'farine', 'fruit', 'fruits', 'vegetable',
  'vegetables', 'legume', 'legumes', 'snack', 'food', 'oat', 'oats', 'avoine',
]);

/**
 * A canonical label specific enough to identify one product: a multi-token
 * name, or a single token that is not a bare food category.
 */
export function isSpecificLabel(label: string): boolean {
  const canonical = canonicalLabelText(label);
  if (!canonical) return false;
  const tokens = canonical.split(' ');
  if (tokens.length >= 2) return true;
  return !AMBIGUOUS_CATEGORY_TOKENS.has(tokens[0]);
}

/**
 * A label match strong enough to survive tracker drift (Contract #934 Step 2):
 * the canonical whole label must be *identical* and specific. Generic
 * containers and bare categories ("Yogurt" vs "Yogurt") never merge on drift,
 * so two different products stay two rows.
 */
export function isStrongLabelMatch(a: string, b: string): boolean {
  if (isGenericConfidenceLabel(a) || isGenericConfidenceLabel(b)) return false;
  const canonA = canonicalLabelText(a);
  const canonB = canonicalLabelText(b);
  if (!canonA || canonA !== canonB) return false;
  return isSpecificLabel(a) && isSpecificLabel(b);
}

function poseDistance(a: { camX: number; camY: number }, b: { camX: number; camY: number }): number {
  return Math.hypot((Number(a.camX) || 0) - (Number(b.camX) || 0), (Number(a.camY) || 0) - (Number(b.camY) || 0));
}

function boxArea(box: [number, number, number, number]): number {
  return Math.max(0, Number(box[2]) - Number(box[0])) * Math.max(0, Number(box[3]) - Number(box[1]));
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/** Calories (kcal) from a nutrients map; null when unavailable. */
export function caloriesFromNutrients(nutrients: Record<string, number> | null | undefined): number | null {
  if (!nutrients) return null;
  const raw = nutrients.calories ?? (nutrients as any).kcal ?? (nutrients as any).energyKcal;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

/** Box area as a 0..1 fraction of the full frame. */
export function normalisedBoxArea(box: [number, number, number, number]): number {
  return clamp01(boxArea(box) / 1_000_000);
}

function closenessScore(box: [number, number, number, number]): number {
  // A box covering ~9% of the frame (300x300 of 1000x1000) counts as close;
  // smaller distant boxes scale down with the square root of their area
  // (linear size), so a 100x100 box scores ~0.33 and never confirms alone.
  return clamp01(Math.sqrt(normalisedBoxArea(box) / 0.09));
}

/**
 * Map raw Laplacian variance from the sharp-frame gate to a 0..1 sharpness
 * score used by item confidence. 250+ is fully sharp; the gate floor (~24)
 * still scores low enough that a barely-sharp frame stays `coarse`.
 */
export function normalisedFrameSharpness(laplacianVar: number): number {
  const value = Number(laplacianVar);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return clamp01(Math.sqrt(value / 250));
}

/** Combined sharpness + closeness score in 0..1. */
export function computeItemQualityScore(
  box: [number, number, number, number],
  frameQuality?: number,
): number {
  const sharpness = Number.isFinite(Number(frameQuality))
    ? clamp01(Number(frameQuality))
    : 0;
  return clamp01(0.6 * sharpness + 0.4 * closenessScore(box));
}

function normalisedFrameQuality(frameQuality?: number): number | null {
  const value = Number(frameQuality);
  if (!Number.isFinite(value)) return null;
  return clamp01(value);
}

/** True when the label names only a generic container/packaging/filler. */
export function isGenericConfidenceLabel(label: string): boolean {
  const tokens = labelTokens(label);
  if (tokens.length === 0) return true;
  for (const token of tokens) {
    if (GENERIC_CONFIDENCE_TOKENS.has(token)) continue;
    if (GENERIC_CONFIDENCE_FILLER.has(token)) continue;
    return false;
  }
  return true;
}

export interface ItemConfidenceInput {
  label: string;
  box_2d: [number, number, number, number];
  /** Normalised captured-frame sharpness (0..1); omitted => coarse. */
  frameQuality?: number;
}

/**
 * Classify a completed scan detection. Distant/small boxes, generic labels
 * and ungraded/blurred frames stay `coarse`; sharp, close, clearly-named food
 * starts `confirmed`.
 */
export function classifyItemConfidence(input: ItemConfidenceInput): ItemConfidence {
  const quality = normalisedFrameQuality(input.frameQuality);
  if (quality === null || quality < MIN_CONFIRMED_FRAME_QUALITY) return 'coarse';
  if (normalisedBoxArea(input.box_2d) < MIN_CONFIRMED_BOX_AREA) return 'coarse';
  if (computeItemQualityScore(input.box_2d, quality) < MIN_CONFIRMED_QUALITY_SCORE) return 'coarse';
  if (isGenericConfidenceLabel(input.label)) return 'coarse';
  return 'confirmed';
}

export function inventoryItemId(keyframeId: string, localId: string): string {
  return `${keyframeId}_${localId}`;
}

/** Normalised centre of a Gemini box_2d [ymin,xmin,ymax,xmax]/1000. */
export function box2dCenter(box: [number, number, number, number]): { x: number; y: number } {
  const [ymin, xmin, ymax, xmax] = box;
  return {
    x: (xmin + xmax) / 2000,
    y: (ymin + ymax) / 2000,
  };
}

function buildItem(
  record: KeyframeInventoryRecord,
  item: LiveCompareBox2d,
  rankedById: Map<string, LiveCompareRanked>,
  frameQuality?: number,
): SessionInventoryItem {
  const ranked = rankedById.get(item.id) || null;
  const center = box2dCenter(item.box_2d);
  const camX = record.pose.camX + center.x;
  const camY = record.pose.camY + center.y;
  const approxNutrients = { ...(ranked?.approxNutrients || {}) };
  const confidence = classifyItemConfidence({
    label: item.label,
    box_2d: item.box_2d,
    frameQuality,
  });
  return {
    itemId: inventoryItemId(record.keyframeId, item.id),
    objectId: 0,
    localId: item.id,
    keyframeId: record.keyframeId,
    label: item.label,
    section: record.section,
    box_2d: [...item.box_2d] as [number, number, number, number],
    rank: ranked?.rank ?? null,
    level: ranked?.level ?? 'neutral',
    approxNutrients,
    calories: caloriesFromNutrients(approxNutrients),
    short_reason: ranked?.short_reason || '',
    pose: { camX, camY },
    camX,
    camY,
    confidence,
    status: confidence,
    locked: confidence === 'confirmed',
    bestQualityScore: computeItemQualityScore(item.box_2d, frameQuality),
    viewCount: 1,
  };
}

function buildScanningPlaceholder(args: AddScanningPlaceholderArgs): SessionInventoryItem {
  const pose = {
    camX: Number(args.pose?.camX) || 0,
    camY: Number(args.pose?.camY) || 0,
  };
  const box_2d: [number, number, number, number] = args.box_2d
    ? [...args.box_2d] as [number, number, number, number]
    : [0, 0, 1000, 1000];
  const center = box2dCenter(box_2d);
  const camX = pose.camX + center.x;
  const camY = pose.camY + center.y;
  return {
    itemId: inventoryItemId(args.keyframeId, SCANNING_PLACEHOLDER_LOCAL_ID),
    objectId: 0,
    localId: SCANNING_PLACEHOLDER_LOCAL_ID,
    keyframeId: args.keyframeId,
    label: String(args.label || 'Scanning…'),
    section: String(args.section || ''),
    box_2d,
    rank: null,
    level: 'neutral',
    approxNutrients: {},
    calories: null,
    short_reason: '',
    pose: { camX, camY },
    camX,
    camY,
    confidence: 'scanning',
    status: 'scanning',
    locked: false,
    bestQualityScore: 0,
    viewCount: 0,
  };
}

function nutrientScore(nutrients: Record<string, number> | undefined): number {
  const values = Object.values(nutrients || {});
  const nonZero = values.filter((v) => Number.isFinite(Number(v)) && Number(v) !== 0).length;
  return nonZero * 100 + values.length;
}

export class SessionInventory {
  private records = new Map<string, KeyframeInventoryRecord>();
  private items = new Map<string, SessionInventoryItem>();
  /** Distinct keyframe views counted per inventory item (internal, capped on read). */
  private itemViews = new Map<string, Set<string>>();
  private order: string[] = [];
  /** Next persistent object number (#1, #2, …). Never reused/decremented. */
  private nextObjectId = 1;
  private overlapRadius: number;
  private labelJaccardThreshold: number;
  /** Outer radius in which a strong bilingual/exact label match may still merge. */
  private driftRadius: number = DEFAULT_DRIFT_MERGE_RADIUS;

  constructor(options: SessionInventoryOptions = {}) {
    const radius = Number(options.overlapRadius);
    this.overlapRadius = Number.isFinite(radius) && radius >= 0
      ? radius
      : DEFAULT_INVENTORY_OVERLAP_RADIUS;
    const drift = Number(options.driftRadius);
    if (Number.isFinite(drift) && drift >= 0) this.driftRadius = Math.max(this.overlapRadius, drift);
    const threshold = Number(options.labelJaccardThreshold);
    this.labelJaccardThreshold = Number.isFinite(threshold) && threshold >= 0 && threshold <= 1
      ? threshold
      : DEFAULT_LABEL_JACCARD_THRESHOLD;
  }

  /** Register a completed scan, keeping its exact per-keyframe manifest. */
  addScan(args: AddScanArgs): KeyframeInventoryRecord {
    const { keyframeId, section } = args;
    if (!keyframeId) throw new Error('keyframeId required');
    const record: KeyframeInventoryRecord = {
      keyframeId,
      section,
      manifest: args.manifest,
      pose: { camX: Number(args.pose?.camX) || 0, camY: Number(args.pose?.camY) || 0 },
      createdAtMs: Number.isFinite(args.createdAtMs) ? Number(args.createdAtMs) : Date.now(),
      complete: false,
      refinePasses: 0,
    };
    this.records.set(keyframeId, record);

    const rankedById = new Map<string, LiveCompareRanked>();
    for (const r of args.manifest.ranked) rankedById.set(r.id, r);
    const radius = Number.isFinite(Number(args.overlapRadius))
      ? Math.max(0, Number(args.overlapRadius))
      : this.overlapRadius;

    // Re-scan of the same keyframe replaces its own rows, but a confirmed row
    // is locked: if the same local item is still present, keep its confidence,
    // best quality score and view count instead of downgrading on a coarse frame.
    const previousSameKeyframe = new Map<string, { item: SessionInventoryItem; views: Set<string> }>();
    for (const id of [...this.order]) {
      const existing = this.items.get(id);
      if (existing?.keyframeId === keyframeId) {
        previousSameKeyframe.set(existing.localId, {
          item: existing,
          views: new Set(this.itemViews.get(id) || [existing.keyframeId]),
        });
        this.removeItem(id);
      }
    }
    for (const item of args.manifest.items) {
      const next = buildItem(record, item, rankedById, args.frameQuality);
      const previous = previousSameKeyframe.get(item.id);
      if (previous && previous.item.confidence !== 'scanning') {
        this.itemViews.set(previous.item.itemId, previous.views);
        const merged = this.mergeSameKeyframeItem(previous.item, next);
        this.items.set(merged.itemId, merged);
        if (!this.order.includes(merged.itemId)) this.order.push(merged.itemId);
        continue;
      }
      const candidate = this.findMergeCandidate(next, keyframeId, radius, args.driftMerge === true);
      if (candidate) {
        this.storeMerged(candidate.itemId, this.mergeItem(candidate, next));
      } else {
        const stored = this.assignObjectId(next);
        this.items.set(stored.itemId, stored);
        this.registerViews(stored);
        if (!this.order.includes(stored.itemId)) this.order.push(stored.itemId);
      }
    }
    return record;
  }

  /**
   * Insert an immediate `scanning` placeholder when a gyro/sharpness capture
   * starts. The completed scan for the same keyframe replaces it with the real
   * rows, so the drawer can show the progressive Scanning -> Coarse -> Confirmed
   * lifecycle before the network round-trip finishes.
   */
  addScanningPlaceholder(args: AddScanningPlaceholderArgs): SessionInventoryItem {
    if (!args?.keyframeId) throw new Error('keyframeId required');
    const placeholder = buildScanningPlaceholder(args);
    const existed = this.items.has(placeholder.itemId);
    const stored = existed
      ? placeholder
      : this.assignObjectId(placeholder);
    this.items.set(stored.itemId, stored);
    this.itemViews.set(placeholder.itemId, new Set());
    if (!existed && !this.order.includes(placeholder.itemId)) this.order.push(placeholder.itemId);
    return stored;
  }

  /** Remove a still-pending scanning placeholder (e.g. capture failed). */
  removeScanningPlaceholder(keyframeId: string | null | undefined): boolean {
    if (!keyframeId) return false;
    const itemId = inventoryItemId(keyframeId, SCANNING_PLACEHOLDER_LOCAL_ID);
    if (!this.items.has(itemId)) return false;
    this.removeItem(itemId);
    return true;
  }

  /**
   * Contract #934 follow-up — progressive stream patch for an existing
   * keyframe (coarse Pass 1 item-by-item growth, or silent Pass 2 nutrient /
   * reason enrichment). Keeps the record's tracker/section ordering and never
   * resets other keyframes; boxes/ids are authoritative from Pass 1.
   */
  updateManifest(
    keyframeId: string,
    manifest: LiveCompareManifestData,
    section?: string,
    frameQuality?: number,
    options: { driftMerge?: boolean } = {},
  ): KeyframeInventoryRecord | null {
    const existing = this.records.get(keyframeId);
    if (!existing) return null;
    const record: KeyframeInventoryRecord = {
      ...existing,
      section: section ?? existing.section,
      manifest,
    };
    this.records.set(keyframeId, record);
    const rankedById = new Map<string, LiveCompareRanked>();
    for (const r of manifest.ranked) rankedById.set(r.id, r);
    const nextLocalIds = new Set(manifest.items.map((it) => it.id));
    // Drop items of this keyframe that disappeared, update/add the rest in place.
    for (const id of [...this.order]) {
      const item = this.items.get(id);
      if (!item || item.keyframeId !== keyframeId) continue;
      if (!nextLocalIds.has(item.localId)) this.removeItem(id);
    }
    for (const item of manifest.items) {
      const next = buildItem(record, item, rankedById, frameQuality);
      const current = this.items.get(next.itemId);
      if (current && current.keyframeId === keyframeId) {
        // Progressive Pass 1/Pass 2 patches keep the existing row's confidence
        // (a confirmed item is never downgraded by an ungraded patch).
        this.items.set(next.itemId, this.mergeSameKeyframeItem(current, next));
        continue;
      }
      const candidate = this.findMergeCandidate(next, keyframeId, this.overlapRadius, options.driftMerge === true);
      if (candidate) {
        this.storeMerged(candidate.itemId, this.mergeItem(candidate, next));
      } else {
        const existed = this.items.has(next.itemId);
        const stored = this.assignObjectId(next);
        this.items.set(stored.itemId, stored);
        this.registerViews(stored);
        if (!existed && !this.order.includes(stored.itemId)) this.order.push(stored.itemId);
      }
    }
    return record;
  }

  private findMergeCandidate(
    incoming: SessionInventoryItem,
    excludeKeyframeId: string,
    radius: number,
    allowDrift = false,
  ): SessionInventoryItem | null {
    if (!incoming || incoming.confidence === 'scanning') return null;
    // Contract #934 Step 2 — when the tracker was untracked/drifted between
    // scans, the world pose can land far outside the overlap radius even though
    // it is plainly the same jar. A *strong* bilingual/exact label match is
    // allowed to merge out to MAX_DRIFT_RADIUS, while generic container words
    // and distinct products stay separate.
    const driftRadius = allowDrift ? Math.max(radius, this.driftRadius) : radius;
    let best: SessionInventoryItem | null = null;
    let bestDistance = Infinity;
    for (const candidate of this.items.values()) {
      if (!candidate || candidate.keyframeId === excludeKeyframeId) continue;
      if (candidate.confidence === 'scanning') continue;
      const distance = poseDistance(incoming, candidate);
      if (distance > driftRadius) continue;
      const drifted = distance > radius;
      if (drifted) {
        if (!isStrongLabelMatch(incoming.label, candidate.label)) continue;
      } else if (!labelsMatch(incoming.label, candidate.label, this.labelJaccardThreshold)) {
        continue;
      }
      if (distance < bestDistance) {
        best = candidate;
        bestDistance = distance;
      }
    }
    return best;
  }

  /**
   * Merge an overlapping detection into one inventory row: keep the richer
   * clinical detail (nutrients/reason), and adopt the latest tighter box +
   * keyframe reference so highlight targets point at the best current box.
   *
   * Confidence lifecycle:
   *  - a `coarse` row auto-upgrades to `confirmed` when a sharper/closer frame
   *    classifies the same item as confirmed;
   *  - a `confirmed` row is locked: redundant re-scans cannot downgrade it or
   *    replace its anchor box/keyframe, though its best score and distinct
   *    view count (capped at MAX_ITEM_VIEWS) still track the evidence.
   */
  private mergeItem(
    existing: SessionInventoryItem,
    incoming: SessionInventoryItem,
    options: { countNewView?: boolean } = {},
  ): SessionInventoryItem {
    const existingScore = nutrientScore(existing.approxNutrients);
    const incomingScore = nutrientScore(incoming.approxNutrients);
    const incomingRicher = incomingScore > existingScore;
    const nutrients = incomingRicher
      ? { ...incoming.approxNutrients }
      : { ...existing.approxNutrients };
    const shorter = (incoming.short_reason || '').length > (existing.short_reason || '').length;
    const shortReason = shorter ? incoming.short_reason : existing.short_reason;

    const lockedConfirmed = existing.confidence === 'confirmed';
    const confidence: ItemConfidence = lockedConfirmed
      ? 'confirmed'
      : incoming.confidence === 'confirmed'
        ? 'confirmed'
        : existing.confidence === 'coarse' || incoming.confidence === 'coarse'
          ? 'coarse'
          : existing.confidence;
    const existingBest = Number.isFinite(existing.bestQualityScore) ? existing.bestQualityScore : 0;
    const incomingBest = Number.isFinite(incoming.bestQualityScore) ? incoming.bestQualityScore : 0;
    const bestQualityScore = Math.max(existingBest, incomingBest);
    const baseViews = Math.max(1, Number.isFinite(existing.viewCount) ? existing.viewCount : 1);
    const countNewView = options.countNewView !== false;
    const seenViews = this.itemViews.get(existing.itemId) || new Set<string>([existing.keyframeId]);
    if (countNewView && incoming.keyframeId) seenViews.add(incoming.keyframeId);
    this.itemViews.set(existing.itemId, seenViews);
    const viewCount = Math.min(MAX_ITEM_VIEWS, Math.max(baseViews, seenViews.size));

    const existingGeneric = isGenericConfidenceLabel(existing.label);
    const incomingGeneric = isGenericConfidenceLabel(incoming.label);
    const label = lockedConfirmed
      ? existing.label
      : existingGeneric && !incomingGeneric
        ? incoming.label
        : (incoming.label || '').length > (existing.label || '').length
          ? incoming.label
          : existing.label;

    let rank = existing.rank;
    let level = existing.level;
    if (existing.rank == null && incoming.rank != null) {
      rank = incoming.rank;
      level = incoming.level;
    } else if (existing.rank != null && incoming.rank != null && incomingRicher) {
      rank = incoming.rank;
      level = incoming.level;
    } else if (existing.rank == null && incoming.rank == null) {
      level = incoming.level !== 'neutral' ? incoming.level : existing.level;
    }

    const existingArea = boxArea(existing.box_2d);
    const incomingArea = boxArea(incoming.box_2d);
    const incomingConfirms = !lockedConfirmed && incoming.confidence === 'confirmed';
    const incomingBetterQuality = !lockedConfirmed && incomingBest > existingBest + 1e-9;
    const takeIncomingRef = !lockedConfirmed && incomingArea > 0 && (
      incomingConfirms
      || incomingBetterQuality
      || existingArea <= 0
      || incomingArea <= existingArea
    );
    const ref = takeIncomingRef ? incoming : existing;
    return {
      ...existing,
      itemId: ref.itemId,
      objectId: existing.objectId || ref.objectId || 0,
      localId: ref.localId,
      keyframeId: ref.keyframeId,
      label,
      section: existing.section,
      box_2d: [...ref.box_2d] as [number, number, number, number],
      rank,
      level,
      approxNutrients: nutrients,
      calories: caloriesFromNutrients(nutrients),
      short_reason: shortReason,
      pose: { camX: ref.camX, camY: ref.camY },
      camX: ref.camX,
      camY: ref.camY,
      confidence,
      status: confidence,
      locked: confidence === 'confirmed',
      bestQualityScore,
      viewCount,
    };
  }

  /**
   * Re-scan/progressive patch of the same keyframe: same angle/crop, so the
   * view count does not grow; confidence follows the same coarse -> confirmed
   * upgrade / confirmed lock rules as a cross-keyframe merge.
   */
  private mergeSameKeyframeItem(
    previous: SessionInventoryItem,
    next: SessionInventoryItem,
  ): SessionInventoryItem {
    return this.mergeItem(previous, next, { countNewView: false });
  }

  private assignObjectId(item: SessionInventoryItem): SessionInventoryItem {
    if (Number.isFinite(item.objectId) && item.objectId > 0) return item;
    const objectId = this.nextObjectId;
    this.nextObjectId += 1;
    return { ...item, objectId };
  }

  /**
   * Contract #934 Step 2 — silently merge a 1280px background refine pass into
   * an existing keyframe: append missed foods (deduped through the bilingual /
   * synonym canonicaliser), upgrade `coarse` labels to the sharp specific
   * name (Coarse -> Confirmed, locked), never duplicate a row, and mark the
   * shelf `complete` when nothing is missed and nothing remains coarse.
   */
  applyRefinement(args: ApplyRefinementArgs): RefinementOutcome {
    const keyframeId = args?.keyframeId;
    const record = keyframeId ? this.records.get(keyframeId) : null;
    const outcome: RefinementOutcome = {
      keyframeId: String(keyframeId || ''),
      addedItemIds: [],
      upgradedItemIds: [],
      dedupedCount: 0,
      manifest: record ? record.manifest : null,
      complete: false,
    };
    if (!record) return outcome;

    const manifestItems: LiveCompareBox2d[] = record.manifest.items.map((it) => ({
      ...it,
      box_2d: [...it.box_2d] as [number, number, number, number],
    }));
    const manifestRanked: LiveCompareRanked[] = record.manifest.ranked.map((r) => ({ ...r }));
    const rankedById = new Map(manifestRanked.map((r) => [r.id, r]));

    // 1) Upgrades: match by local manifest id first, then by label.
    for (const upgrade of args.upgrades || []) {
      const rawId = String(upgrade?.id || '').trim();
      const nextLabel = String(upgrade?.label || '').trim();
      if (!rawId && !nextLabel) continue;
      const localId = rawId.includes('_') && rawId.startsWith(`${keyframeId}_`)
        ? rawId.slice(keyframeId.length + 1)
        : rawId;
      let targetLocalId: string | null = null;
      if (localId && manifestItems.some((it) => it.id === localId)) {
        targetLocalId = localId;
      } else if (nextLabel) {
        const match = manifestItems.find((it) => labelsMatch(it.label, nextLabel, this.labelJaccardThreshold));
        if (match) targetLocalId = match.id;
      }
      if (!targetLocalId) continue;
      const mItem = manifestItems.find((it) => it.id === targetLocalId)!;
      if (nextLabel && nextLabel.length >= 3 && !isGenericConfidenceLabel(nextLabel)) {
        mItem.label = nextLabel.slice(0, 120);
      }
      if (Array.isArray(upgrade?.box_2d) && upgrade.box_2d.length === 4) {
        mItem.box_2d = normalizeRefinementBox(upgrade.box_2d);
      }
      const ranked = rankedById.get(targetLocalId);
      let approxNutrients = ranked?.approxNutrients || {};
      if (upgrade?.approxNutrients && typeof upgrade.approxNutrients === 'object') {
        approxNutrients = mergeNutrients(approxNutrients, upgrade.approxNutrients);
        if (ranked) ranked.approxNutrients = approxNutrients;
      }
      if (upgrade?.calories != null) {
        const cals = Number(upgrade.calories);
        if (Number.isFinite(cals) && cals > 0) {
          approxNutrients = { ...approxNutrients, calories: cals };
          if (ranked) ranked.approxNutrients = approxNutrients;
        }
      }
      if (upgrade?.short_reason && String(upgrade.short_reason).trim()) {
        if (ranked) ranked.short_reason = String(upgrade.short_reason).trim().slice(0, 160);
      }
      if (upgrade?.level) {
        const nextLevel = normalizeRefinementLevel(upgrade.level);
        if (ranked) ranked.level = nextLevel;
      }

      const existingId = inventoryItemId(keyframeId, targetLocalId);
      const existingRow = this.items.get(existingId);
      const row = existingRow || buildItem(record, mItem, rankedById, args.frameQuality);
      const upgraded: SessionInventoryItem = {
        ...row,
        label: mItem.label,
        box_2d: [...mItem.box_2d] as [number, number, number, number],
        approxNutrients: { ...approxNutrients },
        calories: caloriesFromNutrients(approxNutrients),
        short_reason: ranked?.short_reason || row.short_reason,
        level: ranked?.level || row.level,
        // A 1280px refine verification confirms the item and locks it.
        confidence: 'confirmed',
        status: 'confirmed',
        locked: true,
        bestQualityScore: Math.max(row.bestQualityScore, 0.9),
      };
      const stored = this.assignObjectId(upgraded);
      this.storeMerged(existingId, stored);
      const upgradedId = stored.itemId;
      if (!this.order.includes(upgradedId)) this.order.push(upgradedId);
      this.itemViews.set(upgradedId, this.itemViews.get(upgradedId) || new Set([keyframeId]));
      outcome.upgradedItemIds.push(upgradedId);
    }

    // 2) New missed items: dedupe against the current manifest + inventory.
    let nextLocalSeq = 1;
    const usedLocalIds = new Set(manifestItems.map((it) => it.id));
    const nextLocalId = (): string => {
      while (usedLocalIds.has(`r${nextLocalSeq}`)) nextLocalSeq += 1;
      const id = `r${nextLocalSeq}`;
      usedLocalIds.add(id);
      nextLocalSeq += 1;
      return id;
    };
    for (const incoming of args.newItems || []) {
      const label = String(incoming?.label || '').trim().slice(0, 120);
      if (!label) continue;
      const box = normalizeRefinementBox(incoming?.box_2d);
      // Duplicate check against the whole inventory using the same bilingual/
      // synonym matcher as foreground scans (specific + generic-safe).
      const duplicate = this.findDuplicateForRefinement(label, box, keyframeId);
      if (duplicate) {
        outcome.dedupedCount += 1;
        continue;
      }
      const localId = nextLocalId();
      const nutrients = mergeNutrients({}, incoming?.approxNutrients || {});
      if (incoming?.calories != null) {
        const cals = Number(incoming.calories);
        if (Number.isFinite(cals) && cals > 0) nutrients.calories = cals;
      }
      const newManifestItem: LiveCompareBox2d = { id: localId, label, box_2d: box };
      manifestItems.push(newManifestItem);
      const refined = String(incoming?.level || 'neutral');
      const newRanked: LiveCompareRanked = {
        id: localId,
        rank: manifestRanked.length + 1,
        level: normalizeRefinementLevel(refined),
        approxNutrients: nutrients,
        short_reason: String(incoming?.short_reason || '').trim().slice(0, 160),
      };
      manifestRanked.push(newRanked);
      rankedById.set(localId, newRanked);
      // Refine-verified findings are confirmed + locked.
      const center = box2dCenter(box);
      const row: SessionInventoryItem = {
        itemId: inventoryItemId(keyframeId, localId),
        objectId: 0, // assigned below
        localId,
        keyframeId,
        label,
        section: record.section,
        box_2d: box,
        rank: null,
        level: newRanked.level,
        approxNutrients: { ...nutrients },
        calories: caloriesFromNutrients(nutrients),
        short_reason: newRanked.short_reason,
        pose: { camX: record.pose.camX + center.x, camY: record.pose.camY + center.y },
        camX: record.pose.camX + center.x,
        camY: record.pose.camY + center.y,
        confidence: 'confirmed',
        status: 'confirmed',
        locked: true,
        bestQualityScore: 0.9,
        viewCount: 1,
      };
      const stored = this.assignObjectId(row);
      this.items.set(stored.itemId, stored);
      this.itemViews.set(stored.itemId, new Set([keyframeId]));
      if (!this.order.includes(stored.itemId)) this.order.push(stored.itemId);
      outcome.addedItemIds.push(stored.itemId);
    }

    const nextManifest = {
      ...record.manifest,
      items: manifestItems,
      ranked: manifestRanked,
    };
    const refinePasses = record.refinePasses + 1;
    const missedRemaining = Math.max(0, Number(args.missedCount) || 0);
    const coarseRemaining = Math.max(0, Number(args.remainingCoarseCount) || 0);
    // Trust the inventory over the server's claim: a row still `coarse` after
    // the merge means the shelf is not complete even if unresolvedIds was [].
    const coarseAfterMerge = this.countCoarseItems(keyframeId);
    const complete = refinePasses >= 1 && missedRemaining === 0
      && coarseRemaining === 0 && coarseAfterMerge === 0;
    (record as KeyframeInventoryRecord).manifest = nextManifest;
    record.refinePasses = refinePasses;
    record.refinedAtMs = Number.isFinite(args.refinedAtMs) ? Number(args.refinedAtMs) : Date.now();
    record.complete = record.complete || complete; // completion is sticky
    outcome.manifest = nextManifest;
    outcome.complete = record.complete;
    return outcome;
  }

  private findDuplicateForRefinement(
    label: string,
    box: [number, number, number, number],
    keyframeId: string,
  ): SessionInventoryItem | null {
    if (isGenericConfidenceLabel(label)) return null;
    const center = { x: (box[1] + box[3]) / 2000, y: (box[0] + box[2]) / 2000 };
    const record = this.records.get(keyframeId);
    for (const candidate of this.items.values()) {
      if (!candidate || candidate.confidence === 'scanning') continue;
      if (!labelsMatch(label, candidate.label, this.labelJaccardThreshold)) continue;
      // Same shelf: any canonical label match is the same item. Across shelves
      // require a strong specific match (distinct products may share a category).
      if (candidate.keyframeId === keyframeId) return candidate;
      if (isStrongLabelMatch(label, candidate.label)) {
        const incomingCam = record
          ? { camX: record.pose.camX + center.x, camY: record.pose.camY + center.y }
          : { camX: center.x, camY: center.y };
        const distance = poseDistance(incomingCam, candidate);
        if (distance <= this.driftRadius) return candidate;
      }
    }
    return null;
  }

  /** True once the shelf was refined with 0 missed items + 0 remaining coarse. */
  isShelfComplete(keyframeId: string | null | undefined): boolean {
    if (!keyframeId) return false;
    return !!this.records.get(keyframeId)?.complete;
  }

  getShelfRefinePasses(keyframeId: string | null | undefined): number {
    if (!keyframeId) return 0;
    return this.records.get(keyframeId)?.refinePasses || 0;
  }

  /** A shelf angle may be refined at most once (unless not yet complete). */
  canRefineShelf(keyframeId: string | null | undefined): boolean {
    const record = keyframeId ? this.records.get(keyframeId) : null;
    if (!record) return false;
    return !record.complete && record.refinePasses < 1;
  }

  /** Mark a shelf complete directly (e.g. refine returned 0/0). */
  markShelfComplete(keyframeId: string | null | undefined, complete = true): boolean {
    const record = keyframeId ? this.records.get(keyframeId) : null;
    if (!record) return false;
    record.complete = complete;
    return true;
  }

  /** Count inventory items still awaiting a specific confirmed label. */
  countCoarseItems(keyframeId: string | null | undefined): number {
    if (!keyframeId) return 0;
    let count = 0;
    for (const it of this.items.values()) {
      if (it.keyframeId === keyframeId && it.confidence === 'coarse') count += 1;
    }
    return count;
  }

  private registerViews(item: SessionInventoryItem, views?: Set<string>): void {
    if (item.confidence === 'scanning') {
      this.itemViews.set(item.itemId, new Set());
      return;
    }
    const set = views ? new Set(views) : new Set<string>();
    if (item.keyframeId) set.add(item.keyframeId);
    this.itemViews.set(item.itemId, set);
  }

  private storeMerged(existingId: string, merged: SessionInventoryItem): void {
    const views = this.itemViews.get(existingId) || new Set<string>();
    this.itemViews.delete(existingId);
    if (existingId === merged.itemId) {
      this.items.set(existingId, merged);
      this.itemViews.set(merged.itemId, views);
      return;
    }
    let idx = this.order.indexOf(existingId);
    this.items.delete(existingId);
    if (this.items.has(merged.itemId)) {
      this.items.delete(merged.itemId);
      this.itemViews.delete(merged.itemId);
      const otherIdx = this.order.indexOf(merged.itemId);
      if (otherIdx >= 0) {
        this.order.splice(otherIdx, 1);
        if (otherIdx < idx) idx -= 1;
      }
    }
    this.items.set(merged.itemId, merged);
    this.itemViews.set(merged.itemId, views);
    if (idx >= 0) this.order[idx] = merged.itemId;
    else if (!this.order.includes(merged.itemId)) this.order.push(merged.itemId);
  }

  private removeItem(itemId: string): void {
    this.items.delete(itemId);
    this.itemViews.delete(itemId);
    const idx = this.order.indexOf(itemId);
    if (idx >= 0) this.order.splice(idx, 1);
  }

  getRecord(keyframeId: string | null | undefined): KeyframeInventoryRecord | null {
    if (!keyframeId) return null;
    return this.records.get(keyframeId) || null;
  }

  getManifest(keyframeId: string | null | undefined): LiveCompareManifestData | null {
    return this.getRecord(keyframeId)?.manifest || null;
  }

  getKeyframeIds(): string[] {
    return [...this.records.keys()];
  }

  list(): SessionInventoryItem[] {
    return this.order
      .map((id) => this.items.get(id))
      .filter((it): it is SessionInventoryItem => !!it);
  }

  size(): number {
    return this.order.length;
  }

  getItem(itemId: string | null | undefined): SessionInventoryItem | null {
    if (!itemId) return null;
    return this.items.get(itemId) || null;
  }

  /** Find an inventory item by global itemId or by keyframe + local id. */
  findItem(keyframeId: string | null | undefined, localId: string | null | undefined): SessionInventoryItem | null {
    if (!localId) return null;
    if (keyframeId) {
      const direct = this.items.get(inventoryItemId(keyframeId, localId));
      if (direct) return direct;
    }
    for (const item of this.items.values()) {
      if (item.localId === localId) return item;
    }
    return null;
  }

  /**
   * Global #1 target in insertion order (first scanned section's rank 1),
   * falling back to recommended/first item if no ranked item exists.
   */
  getGlobalTopItem(): SessionInventoryItem | null {
    const all = this.list();
    if (all.length === 0) return null;
    const rankOne = all.find((it) => it.rank === 1);
    if (rankOne) return rankOne;
    for (const id of this.records.keys()) {
      const rec = this.records.get(id)!;
      if (rec.manifest.recommendedId) {
        const found = all.find((it) => it.keyframeId === id && it.localId === rec.manifest.recommendedId);
        if (found) return found;
      }
    }
    return all[0];
  }

  clear(): void {
    this.records.clear();
    this.items.clear();
    this.itemViews.clear();
    this.order = [];
    this.nextObjectId = 1;
  }
}

/** Serialisable inventory rows for the compare_manifest WS payload. */
export function serialiseInventory(inventory: SessionInventory): Array<Record<string, any>> {
  return inventory.list().map((it) => ({
    itemId: it.itemId,
    objectId: it.objectId,
    localId: it.localId,
    keyframeId: it.keyframeId,
    label: it.label,
    section: it.section,
    box_2d: it.box_2d,
    rank: it.rank,
    level: it.level,
    approxNutrients: it.approxNutrients,
    calories: it.calories,
    short_reason: it.short_reason,
    pose: it.pose,
    camX: it.camX,
    camY: it.camY,
    confidence: it.confidence,
    status: it.status,
    locked: it.locked,
    bestQualityScore: it.bestQualityScore,
    viewCount: it.viewCount,
  }));
}

export interface CumulativeCompareManifest {
  version: number;
  updatedAt: number;
  activeKeyframeId: string | null;
  items: LiveCompareBox2d[];
  ranked: LiveCompareRanked[];
  summary: string;
  recommendedId: string;
  visibleItemIds: string[];
  inventory: Array<Record<string, any>>;
  inventoryCount: number;
}

/**
 * Build the manifest sent to the real Live relay: active keyframe items/ranks
 * (what is on screen now) plus the cumulative session inventory so Gemini can
 * compare items from every scanned section and highlight off-screen ids.
 */
export function buildCumulativeCompareManifest(args: {
  activeManifest: LiveCompareManifestData | null;
  activeKeyframeId: string | null;
  inventory: SessionInventory;
  visibleItemIds?: string[];
  nowMs?: number;
}): CumulativeCompareManifest {
  const active = args.activeManifest;
  const visibleItemIds = Array.isArray(args.visibleItemIds) ? args.visibleItemIds : [];
  const inventory = serialiseInventory(args.inventory);
  return {
    version: 2,
    updatedAt: args.nowMs ?? Date.now(),
    activeKeyframeId: args.activeKeyframeId || null,
    items: active ? active.items : [],
    ranked: active ? active.ranked : [],
    summary: active?.summary || '',
    recommendedId: active?.recommendedId || '',
    visibleItemIds,
    inventory,
    inventoryCount: inventory.length,
  };
}

export interface ResolvedHighlightTarget {
  /** Raw resolved ids (active local id or session inventory itemId). */
  ids: string[];
  /** Local ids to highlight in the active keyframe manifest. */
  activeLocalIds: string[];
  /** Inventory item id to guide toward off-screen (last highlighted off-screen). */
  offscreenItemId: string | null;
}

/**
 * Map highlight(ids) to active boxes and/or inventory targets. Accepts active
 * manifest local ids and session-unique inventory itemIds; unknown ids are
 * dropped (raw coordinates are never accepted).
 */
export function resolveInventoryHighlightTargets(
  ids: string[],
  args: {
    activeManifest: LiveCompareManifestData | null;
    activeKeyframeId: string | null;
    inventory: SessionInventory;
  },
): ResolvedHighlightTarget {
  const activeIds = new Set((args.activeManifest?.items || []).map((it) => it.id));
  const activeLocalIds: string[] = [];
  const valid: string[] = [];
  let offscreenItemId: string | null = null;
  for (const raw of ids) {
    const id = String(raw || '');
    if (!id) continue;
    if (activeIds.has(id)) {
      if (!valid.includes(id)) valid.push(id);
      if (!activeLocalIds.includes(id)) activeLocalIds.push(id);
      continue;
    }
    const inv = args.inventory.getItem(id);
    if (!inv) continue;
    if (!valid.includes(id)) valid.push(id);
    if (inv.keyframeId === args.activeKeyframeId) {
      if (!activeLocalIds.includes(inv.localId)) activeLocalIds.push(inv.localId);
    } else {
      offscreenItemId = inv.itemId;
    }
  }
  return { ids: valid, activeLocalIds, offscreenItemId };
}
