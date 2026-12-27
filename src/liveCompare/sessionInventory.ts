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
import {
  applyLabelToNutrition,
  applyUserNutrientEdit,
  applyUserWeightEdit,
  createEmptyNutrition,
  createNutritionFromEstimate,
  derivePer100FromApprox,
  mergeEstimateIntoNutrition,
  normalizeFoodForm,
  resetNutritionToEstimate,
  stepWeightG,
  undoNutrition,
  type FoodForm,
  type LabelApplicationResult,
  type NutrientKey,
  type NutritionBasis,
  type Per100Values,
  type SessionItemNutrition,
} from './nutritionModel.js';
import { angleDeltaDeg, wrapDeg } from './gyroCapture.js';
import { mergeReg6ObservedDetails, normalizeReg6ObservedDetails, type Reg6ObservedDetails } from './observedDetails.js';

export interface WorldDirection {
  yaw: number;
  pitch: number;
}

/** #998 PR 9: 2D angular bounding box in world coordinates (degrees). */
export interface WorldAngularBox {
  yawCenter: number;
  yawSpan: number;
  yawMin: number;
  yawMax: number;
  pitchMin: number;
  pitchMax: number;
}

export const DEFAULT_WORLD_DIR_MATCH_DEG = 5.0;
export const DEFAULT_WORLD_DIR_TIE_DEG = 1.5;
export const DEFAULT_ANGULAR_BOX_IOU_MATCH = 0.20;
export const DEFAULT_ANGULAR_BOX_CONT_MATCH = 0.65;
export const DEFAULT_ANGULAR_BOX_CONT_MIN_IOU = 0.18;

/**
 * #998 PR 3: Compute an item's world direction from capture orientation + pixel offset * FOV.
 */
export function computeItemWorldDirection(
  captureAim: WorldDirection,
  box2d: [number, number, number, number],
  fov: { hDeg: number; vDeg: number } = { hDeg: 52, vDeg: 68 },
): WorldDirection {
  const cx = (box2d[1] + box2d[3]) / 2000;
  const cy = (box2d[0] + box2d[2]) / 2000;
  const hDeg = Math.max(10, Number(fov?.hDeg) || 52);
  const vDeg = Math.max(10, Number(fov?.vDeg) || 68);
  return {
    yaw: wrapDeg(captureAim.yaw + (cx - 0.5) * hDeg),
    pitch: Math.max(-90, Math.min(90, captureAim.pitch - (cy - 0.5) * vDeg)),
  };
}

/**
 * #998 PR 9: Compute an item's 2D angular bounding box in world coordinates
 * from capture orientation + box edges * FOV (wrap-safe yaw center + span).
 */
export function computeItemWorldAngularBox(
  captureAim: WorldDirection,
  box2d: [number, number, number, number],
  fov: { hDeg: number; vDeg: number } = { hDeg: 52, vDeg: 68 },
): WorldAngularBox {
  const hDeg = Math.max(10, Number(fov?.hDeg) || 52);
  const vDeg = Math.max(10, Number(fov?.vDeg) || 68);
  const yawCenter = wrapDeg(captureAim.yaw + ((box2d[1] + box2d[3]) / 2000 - 0.5) * hDeg);
  const yawSpan = Math.max(0.5, ((box2d[3] - box2d[1]) / 1000) * hDeg);
  const pitchTop = Math.max(-90, Math.min(90, captureAim.pitch - (box2d[0] / 1000 - 0.5) * vDeg));
  const pitchBot = Math.max(-90, Math.min(90, captureAim.pitch - (box2d[2] / 1000 - 0.5) * vDeg));
  return {
    yawCenter,
    yawSpan,
    yawMin: wrapDeg(yawCenter - yawSpan / 2),
    yawMax: wrapDeg(yawCenter + yawSpan / 2),
    pitchMin: Math.min(pitchTop, pitchBot),
    pitchMax: Math.max(pitchTop, pitchBot),
  };
}

/** Angular distance (degrees) between two world directions. */
export function angularDistanceDeg(a: WorldDirection, b: WorldDirection): number {
  return Math.hypot(angleDeltaDeg(a.yaw, b.yaw), Number(a.pitch) - Number(b.pitch));
}

/**
 * #998 PR 9: Wrap-safe 2D angular bounding-box overlap metrics.
 * `padDeg` adds optional gyro-drift padding (defaults to 0 for strict geometry).
 */
export function worldAngularBoxOverlap(
  a: WorldAngularBox,
  b: WorldAngularBox,
  padDeg = 0,
): { iou: number; containment: number; dyaw: number; dpitch: number; centerDistDeg: number } {
  const pad = Math.max(0, Number(padDeg) || 0);
  const dyaw = Math.abs(angleDeltaDeg(a.yawCenter, b.yawCenter));
  const aPitchC = (a.pitchMin + a.pitchMax) / 2;
  const bPitchC = (b.pitchMin + b.pitchMax) / 2;
  const dpitch = Math.abs(aPitchC - bPitchC);
  const yawOv = Math.max(0, (a.yawSpan + b.yawSpan) / 2 + 2 * pad - dyaw);
  const pitchOv = Math.max(0, Math.min(a.pitchMax + pad, b.pitchMax + pad) - Math.max(a.pitchMin - pad, b.pitchMin - pad));
  const inter = yawOv * pitchOv;
  const aW = Math.max(0.5, a.yawSpan + 2 * pad);
  const bW = Math.max(0.5, b.yawSpan + 2 * pad);
  const aH = Math.max(0.5, a.pitchMax - a.pitchMin + 2 * pad);
  const bH = Math.max(0.5, b.pitchMax - b.pitchMin + 2 * pad);
  const areaA = aW * aH;
  const areaB = bW * bH;
  const iou = inter / Math.max(1e-6, areaA + areaB - inter);
  const containment = inter / Math.max(1e-6, Math.min(areaA, areaB));
  return { iou, containment, dyaw, dpitch, centerDistDeg: Math.hypot(dyaw, dpitch) };
}

function geometricWorldMatchScore(
  aDir: WorldDirection,
  bDir: WorldDirection,
  aBox: WorldAngularBox | undefined,
  bBox: WorldAngularBox | undefined,
  matchDeg: number,
): number | null {
  const deg = angularDistanceDeg(aDir, bDir);
  if (deg <= matchDeg) {
    const ov = aBox && bBox ? worldAngularBoxOverlap(aBox, bBox, 0) : null;
    return Math.max(ov ? ov.iou : 0, 1 - deg / Math.max(matchDeg * 2, 1));
  }
  if (aBox && bBox) {
    const ov = worldAngularBoxOverlap(aBox, bBox, 0);
    if (ov.iou >= DEFAULT_ANGULAR_BOX_IOU_MATCH || (ov.containment >= DEFAULT_ANGULAR_BOX_CONT_MATCH && ov.iou >= DEFAULT_ANGULAR_BOX_CONT_MIN_IOU)) {
      return Math.max(ov.iou, ov.containment * 0.5);
    }
    if (ov.iou > 0) {
      const ovPad = worldAngularBoxOverlap(aBox, bBox, 2.0);
      if (ovPad.dyaw <= matchDeg && ovPad.iou >= 0.28) {
        return Math.max(ov.iou, ovPad.iou * 0.85);
      }
    }
  }
  return null;
}

export interface Pose2D {
  camX: number;
  camY: number;
}

/** Gradual scan lifecycle per item: placeholder -> coarse -> confirmed. */
export type ItemConfidence = 'scanning' | 'coarse' | 'confirmed';

/** Temporal confirmation status for reg_6 multi-frame scanning (#974 v0.3.2). */
export type TemporalStatus = 'tentative' | 'confirmed';

export interface Reg6Observation {
  source?: 'whole' | 'tile';
  edible?: boolean;
  category?: string;
  name: string;
  confidence: number;
  region: string;
  frame_id: string;
  box_2d?: [number, number, number, number];
  details?: Reg6ObservedDetails;
}

export interface NeedsUserPrompt {
  id: string;
  itemId?: string;
  label: string;
  reason: 'tap_to_confirm' | 'low_confidence' | 'unreadable';
  region: string;
  frame_id: string;
  priority: number;
}

/** Max deduplicated needs_user prompts surfaced per session (#974 v0.3.2). */
export const MAX_NEEDS_USER_PER_SESSION = 3;

export interface SessionInventoryItem {
  /** Session-unique id: `${keyframeId}_${localId}`. */
  itemId: string;
  /** Local id inside the owning keyframe manifest (e.g. i2). */
  localId: string;
  keyframeId: string;
  label: string;
  section: string;
  box_2d: [number, number, number, number];
  rank: number | null;
  level: CompareLevel;
  approxNutrients: Record<string, number>;
  short_reason: string;
  /** World position in viewport units (capture pose + box centre). */
  pose: Pose2D;
  camX: number;
  camY: number;
  /** Confidence tier; confirmed items are locked from redundant re-scans. */
  confidence: ItemConfidence;
  /** Best combined sharpness + closeness score seen for this item (0..1). */
  bestQualityScore: number;
  /** Distinct keyframe angles/crops seen for this item, capped at 3. */
  viewCount: number;
  /** Optional reg_6 temporal status (tentative after 1 frame, confirmed >= 2). */
  temporalStatus?: TemporalStatus;
  /** Optional raw model confidence (0..1) from reg_6 observations. */
  rawConfidence?: number;
  /** Optional reg_6 source region tag (e.g. r0c1 or tap). */
  region?: string;
  /** Optional most recent reg_6 frame_id where this item was observed. */
  lastFrameId?: string;
  /** #998 PR 1/5: optional closed food category from reg_6 detection. */
  category?: string;
  /** #998 PR 2/5: monotonic name specificity tier (0=generic, 1=scan, 2=look_closer, 3=label_read). */
  nameSourceTier?: number;
  /** #998 PR 3/5: true while whole-frame bracket is displayed immediately before ranking completes. */
  identifying?: boolean;
  /** #998 PR 3: world direction (yaw/pitch deg) derived from capture orientation + pixel offset * FOV. */
  worldDir?: WorldDirection;
  /** #998 PR 9: 2D angular bounding box in world coordinates for position-only matching of tall/cropped items. */
  worldAngularBox?: WorldAngularBox;
  /** #998 UX-0: per-100g master nutrition model with sources & undo history. */
  nutrition?: SessionItemNutrition;
  /** #998 PR 10: observed visual details passed to nutrition estimator ("unknown" allowed). */
  details?: Reg6ObservedDetails;
  /** #998 PR 6: true once nutrition was estimated for this itemId (never re-estimated automatically). */
  nutritionEstimated?: boolean;
  /** #998 PR 6: true once lazy short_reason/summary was loaded on detail card open. */
  shortReasonLoaded?: boolean;
  /** #998 PR 6: lazy 1-sentence summary shown in detail card. */
  detailSummary?: string;
}

export interface KeyframeInventoryRecord {
  keyframeId: string;
  section: string;
  manifest: LiveCompareManifestData;
  /** Capture pose of the camera when this keyframe was snapshotted. */
  pose: Pose2D;
  createdAtMs: number;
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
/** Contract #934 R2: the only 10 patient allowance nutrient keys. */
const REG6_CLINICAL_NUTRIENT_KEYS = [
  'calories', 'saturatedFat', 'sodium', 'protein', 'carbohydrates',
  'totalFibre', 'potassium', 'solubleFibre', 'addedSugar', 'transFat',
] as const;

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
const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function reg6BoxIntersection(a: [number, number, number, number], b: [number, number, number, number]): number {
  const y0 = Math.max(a[0], b[0]);
  const x0 = Math.max(a[1], b[1]);
  const y1 = Math.min(a[2], b[2]);
  const x1 = Math.min(a[3], b[3]);
  return Math.max(0, y1 - y0) * Math.max(0, x1 - x0);
}

export function reg6BoxArea(b: [number, number, number, number]): number {
  return (Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1])) / 1_000_000;
}

export function isFullFrameFallbackBox(b: [number, number, number, number] | null | undefined): boolean {
  if (!b || b.length !== 4) return true;
  return reg6BoxArea(b) >= 0.92;
}

export function reg6BoxIoU(a: [number, number, number, number], b: [number, number, number, number]): number {
  const inter = reg6BoxIntersection(a, b);
  if (inter <= 0) return 0;
  const aa = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const ab = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = aa + ab - inter;
  return union > 0 ? inter / union : 0;
}

export function reg6BoxContainment(inner: [number, number, number, number], outer: [number, number, number, number]): number {
  const innerArea = Math.max(0, inner[2] - inner[0]) * Math.max(0, inner[3] - inner[1]);
  if (innerArea <= 0) return 0;
  return reg6BoxIntersection(inner, outer) / innerArea;
}

function validReg6Box(raw: unknown): [number, number, number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map((v) => Number(v));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const clamp = (n: number) => Math.max(0, Math.min(1000, Math.round(n)));
  const y0 = clamp(nums[0]);
  const x0 = clamp(nums[1]);
  const y1 = clamp(nums[2]);
  const x1 = clamp(nums[3]);
  if (y1 <= y0 || x1 <= x0) return null;
  return [y0, x0, y1, x1];
}

export function normalizeUnicodeLabel(label: string): string {
  return stripDiacritics(String(label || ''))
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function labelsMatchSemanticUnicode(a: string, b: string, options: { textHeavy?: boolean; minJaccard?: number } = {}): boolean {
  const na = normalizeUnicodeLabel(a);
  const nb = normalizeUnicodeLabel(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (options.textHeavy || CJK_SCRIPT_RE.test(na) || CJK_SCRIPT_RE.test(nb)) return false;
  const ca = canonicalLabelText(a);
  const cb = canonicalLabelText(b);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  const pa = ` ${ca} `;
  const pb = ` ${cb} `;
  if (ca.length >= 4 && cb.length >= 4 && (pa.includes(pb) || pb.includes(pa))) return true;
  const minJ = options.minJaccard ?? DEFAULT_LABEL_JACCARD_THRESHOLD;
  const sa = new Set(ca.split(' ').filter((w) => w.length >= 2));
  const sb = new Set(cb.split(' ').filter((w) => w.length >= 2));
  if (!sa.size || !sb.size) return false;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter += 1;
  return inter / (sa.size + sb.size - inter) >= minJ;
}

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
const GENERIC_SINGLE_LABEL_WORDS = new Set([
  'food', 'snack', 'snacks', 'product', 'item', 'package', 'bag', 'box', 'jar', 'bottle', 'can', 'logo', 'label',
]);

const VAGUE_LABEL_PHRASING_RE = /\b(with\s+[a-z0-9/]+\s+graphic|graphic|partially\s+visible|partly\s+visible|behind\s+\w+|in\s+clear\s+plastic|clear\s+plastic|unidentif\w*|unknown\s+\w+|second\s+(bag|pack|item|box)|duplicate)\b/i;
const VAGUE_LABEL_PAREN_RE = /\((second|partial|partially\s+visible|duplicate|behind|blurry|unreadable|unclear)\b/i;
const VAGUE_CONTAINER_RE = /^(a\s+|an\s+|the\s+)?((red|green|blue|orange|yellow|white|black|brown|pink|purple|silver|gold|clear|transparent|small|large|big)\s+)*(packaged\s+)?(snack\s+bag|snack\s+pack|food\s+bag|food\s+package|food\s+item|packaged\s+snack|packaged\s+food|bagged\s+snack|plastic\s+bag|foil\s+bag|pouch|bag|package|wrapper|container)(\s*\([^)]*\)|\s+with\b.*)?$/i;

export function isVagueDescriptiveLabel(label: string): boolean {
  const trimmed = String(label || '').replace(/\s+/g, ' ').trim();
  const norm = normalizeUnicodeLabel(trimmed);
  if (!norm) return true;
  if (GENERIC_SINGLE_LABEL_WORDS.has(norm)) return true;
  if (VAGUE_LABEL_PHRASING_RE.test(trimmed)) return true;
  if (VAGUE_LABEL_PAREN_RE.test(trimmed)) return true;
  if (VAGUE_CONTAINER_RE.test(trimmed)) return true;
  return false;
}

export function pickBetterReg6Label(
  existing: string,
  incoming: string,
  existingConf?: number,
  incomingConf?: number,
): string {
  const eNorm = normalizeUnicodeLabel(existing);
  const iNorm = normalizeUnicodeLabel(incoming);
  if (!eNorm) return incoming;
  if (!iNorm) return existing;
  const eVague = isVagueDescriptiveLabel(existing);
  const iVague = isVagueDescriptiveLabel(incoming);
  if (eVague && !iVague) return incoming;
  if (!eVague && iVague) return existing;
  const eSecond = /\((second|partial|duplicate)\b/i.test(existing);
  const iSecond = /\((second|partial|duplicate)\b/i.test(incoming);
  if (eSecond && !iSecond) return incoming;
  if (!eSecond && iSecond) return existing;
  if (
    typeof existingConf === 'number' && Number.isFinite(existingConf)
    && typeof incomingConf === 'number' && Number.isFinite(incomingConf)
  ) {
    if (incomingConf >= existingConf + 0.15) return incoming;
    if (existingConf >= incomingConf + 0.15) return existing;
  }
  return incoming.length > existing.length ? incoming : existing;
}

export type NameSpecificityTier = 0 | 1 | 2 | 3;

export const NAME_TIER_GENERIC: NameSpecificityTier = 0;
export const NAME_TIER_SCAN: NameSpecificityTier = 1;
export const NAME_TIER_LOOK_CLOSER: NameSpecificityTier = 2;
export const NAME_TIER_LABEL_READ: NameSpecificityTier = 3;

const GENERIC_BEVERAGE_CONTAINER_RE = /^(a\s+|an\s+|the\s+)?((red|green|blue|orange|yellow|white|black|brown|pink|purple|silver|gold|clear|transparent|dark|light|small|large|big|tall|short|canned|bottled|packaged|opened|open|empty|full|unlabelled|unlabeled)\s+)*(?:(beverage|drink|soda|soft\s+drink|cola|juice|liquid)(?:\s+(can|bottle|jar|box|bag|pouch|pack|package|cup|glass|carton|tin|container|food|snack|item|product))?|(can|bottle|jar|box|bag|pouch|pack|package|cup|glass|carton|tin|container|food|snack|item|product))(\s+(in|inside|with)\s+(a\s+)?[a-z0-9\s-]+)?$/i;

/** #998 PR 2/5: Structural generic-descriptor detector (never treats brand names as generic). */
export function isGenericFoodLabel(label: string): boolean {
  const trimmed = String(label || '').replace(/\s+/g, ' ').trim();
  const norm = normalizeUnicodeLabel(trimmed);
  if (!norm) return true;
  if (norm === 'unclear item' || norm === 'unclear' || norm === 'unknown item' || norm === 'item') return true;
  if (isVagueDescriptiveLabel(trimmed)) return true;
  if (GENERIC_BEVERAGE_CONTAINER_RE.test(trimmed)) return true;
  return false;
}

/**
 * #998 PR 2/5: Monotonic name specificity resolver.
 * Precedence: label_read (3) > look_closer (2) > scan (1) > generic (0).
 * A later scan can never downgrade a more specific existing name.
 */
export function resolveMonotonicItemName(
  existingLabel: string,
  existingTier: number | undefined,
  incomingLabel: string,
  incomingTier: number | undefined,
  existingConf?: number,
  incomingConf?: number,
): { label: string; tier: number } {
  const eClean = String(existingLabel || '').replace(/\s+/g, ' ').trim();
  const iClean = String(incomingLabel || '').replace(/\s+/g, ' ').trim();
  if (!normalizeUnicodeLabel(iClean)) return { label: eClean, tier: existingTier ?? NAME_TIER_GENERIC };
  if (!normalizeUnicodeLabel(eClean)) {
    const t = isGenericFoodLabel(iClean) ? NAME_TIER_GENERIC : (incomingTier ?? NAME_TIER_SCAN);
    return { label: iClean, tier: t };
  }
  const eEff = isGenericFoodLabel(eClean) ? NAME_TIER_GENERIC : (existingTier ?? NAME_TIER_SCAN);
  const iEff = isGenericFoodLabel(iClean) ? NAME_TIER_GENERIC : (incomingTier ?? NAME_TIER_SCAN);
  if (iEff > eEff) return { label: iClean, tier: iEff };
  if (eEff > iEff) return { label: eClean, tier: eEff };
  // Same effective tier: keep whichever is non-generic / more specific (never shorten a specific name to a vaguer one).
  if (eEff === NAME_TIER_GENERIC && iEff === NAME_TIER_GENERIC) {
    return { label: eClean, tier: NAME_TIER_GENERIC };
  }
  const picked = pickBetterReg6Label(eClean, iClean, existingConf, incomingConf);
  return { label: picked, tier: eEff };
}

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
  return {
    itemId: inventoryItemId(record.keyframeId, item.id),
    localId: item.id,
    keyframeId: record.keyframeId,
    label: item.label,
    section: record.section,
    box_2d: [...item.box_2d] as [number, number, number, number],
    rank: ranked?.rank ?? null,
    level: ranked?.level ?? 'neutral',
    approxNutrients: { ...(ranked?.approxNutrients || {}) },
    short_reason: ranked?.short_reason || '',
    pose: { camX, camY },
    camX,
    camY,
    confidence: classifyItemConfidence({
      label: item.label,
      box_2d: item.box_2d,
      frameQuality,
    }),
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
    localId: SCANNING_PLACEHOLDER_LOCAL_ID,
    keyframeId: args.keyframeId,
    label: String(args.label || 'Scanning…'),
    section: String(args.section || ''),
    box_2d,
    rank: null,
    level: 'neutral',
    approxNutrients: {},
    short_reason: '',
    pose: { camX, camY },
    camX,
    camY,
    confidence: 'scanning',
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
  /** Distinct reg_6 frame_ids seen per inventory item (#974 v0.3.2). */
  private itemFrames = new Map<string, Set<string>>();
  /** Deduplicated needs_user queue capped at MAX_NEEDS_USER_PER_SESSION. */
  private needsUserPrompts: NeedsUserPrompt[] = [];
  private reg6Seq = 0;
  private pendingTileItems: Array<{ name: string; confidence: number; box_2d: [number, number, number, number]; region: string; frames: Set<string>; pose: Pose2D; worldDir?: WorldDirection; worldAngularBox?: WorldAngularBox }> = [];
  private pendingUnclear: Array<{ box_2d: [number, number, number, number]; region: string; label: string; frames: Set<string>; pose: Pose2D }> = [];
  private order: string[] = [];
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
        this.items.set(next.itemId, next);
        this.registerViews(next);
        if (!this.order.includes(next.itemId)) this.order.push(next.itemId);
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
    this.items.set(placeholder.itemId, placeholder);
    this.itemViews.set(placeholder.itemId, new Set());
    if (!existed && !this.order.includes(placeholder.itemId)) this.order.push(placeholder.itemId);
    return placeholder;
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
        this.items.set(next.itemId, next);
        this.registerViews(next);
        if (!existed && !this.order.includes(next.itemId)) this.order.push(next.itemId);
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
      localId: ref.localId,
      keyframeId: ref.keyframeId,
      label,
      section: existing.section,
      box_2d: [...ref.box_2d] as [number, number, number, number],
      rank,
      level,
      approxNutrients: nutrients,
      short_reason: shortReason,
      pose: { camX: ref.camX, camY: ref.camY },
      camX: ref.camX,
      camY: ref.camY,
      confidence,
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

  /**
   * #974 v0.3.2 — Ingest one reg_6 frame's observations using Unicode-safe
   * semantic merge. Items seen in 1 distinct frame are 'tentative'; items seen
   * in >= 2 distinct frames promote to 'confirmed'. Queues at most
   * MAX_NEEDS_USER_PER_SESSION (3) prioritized needs_user prompts.
   */
  addReg6Frame(args: {
    frameId: string;
    items: Reg6Observation[];
    unreadable?: Array<{ region: string; reason: string; label?: string; box_2d?: [number, number, number, number] }>;
    pose?: Pose2D;
    createdAtMs?: number;
    textHeavy?: boolean;
    projectedBoxesByItemId?: Record<string, [number, number, number, number]>;
    captureAim?: WorldDirection | null;
    captureFov?: { hDeg: number; vDeg: number };
    worldDirMatchDeg?: number;
    nameSourceTier?: number;
    stage?: 'progress' | 'complete';
  }): SessionInventoryItem[] {
    if (args.frameId) this.removeScanningPlaceholder(args.frameId);
    const pose = { camX: Number(args.pose?.camX) || 0, camY: Number(args.pose?.camY) || 0 };
    const touched: SessionInventoryItem[] = [];
    const matchedIdsThisFrame = new Set<string>();
    const incomingTier = args.nameSourceTier ?? NAME_TIER_SCAN;
    const projMap = args.projectedBoxesByItemId || null;
    const isProgressStage = args.stage === 'progress';
    const hasCaptureAim = Boolean(
      args.captureAim
      && Number.isFinite(args.captureAim.yaw)
      && Number.isFinite(args.captureAim.pitch),
    );
    const matchDeg = Math.max(1, Number(args.worldDirMatchDeg) || DEFAULT_WORLD_DIR_MATCH_DEG);

    const findGeometricMatch = (
      box2d: [number, number, number, number],
      camX: number,
      camY: number,
      incomingWorldDir: WorldDirection | undefined,
      incomingWorldAngularBox: WorldAngularBox | undefined,
      cleanName: string,
      excludedIds: Set<string>,
    ): SessionInventoryItem | null => {
      let best: SessionInventoryItem | null = null;
      let bestScore = 0;
      // Pass 1: capture-time tracker-projected boxes.
      if (projMap) {
        for (const id of this.order) {
          if (excludedIds.has(id)) continue;
          const cand = this.items.get(id);
          if (!cand || cand.confidence === 'scanning') continue;
          const projBox = projMap[id];
          if (!projBox || isFullFrameFallbackBox(projBox)) continue;
          const iou = reg6BoxIoU(projBox, box2d);
          const cont = Math.max(reg6BoxContainment(box2d, projBox), reg6BoxContainment(projBox, box2d));
          const score = Math.max(iou, cont >= 0.55 ? cont * 0.9 : 0);
          if ((iou >= 0.25 || cont >= 0.55) && score > bestScore) {
            bestScore = score;
            best = cand;
          }
        }
      }
      if (best) return best;

      // Pass 2a (#998 PR 9): strictly position-only matching via world direction
      // (<= matchDeg) or 2D angular bounding-box overlap (tall/cropped items).
      // Names never expand identity radius; they only break geometric near-ties.
      if (incomingWorldDir) {
        const geomCands: Array<{ cand: SessionInventoryItem; deg: number; score: number }> = [];
        for (const id of this.order) {
          if (excludedIds.has(id)) continue;
          const cand = this.items.get(id);
          if (!cand || cand.confidence === 'scanning' || isFullFrameFallbackBox(cand.box_2d)) continue;
          if (projMap && projMap[id]) continue;
          if (!cand.worldDir) continue;
          const score = geometricWorldMatchScore(
            cand.worldDir,
            incomingWorldDir,
            cand.worldAngularBox,
            incomingWorldAngularBox,
            matchDeg,
          );
          if (score === null) continue;
          geomCands.push({ cand, deg: angularDistanceDeg(cand.worldDir, incomingWorldDir), score });
        }
        if (geomCands.length > 0) {
          geomCands.sort((a, b) => (b.score - a.score) || (a.deg - b.deg));
          const bestC = geomCands[0];
          const tied = geomCands.filter((c) => (bestC.score - c.score) <= 0.05 && Math.abs(c.deg - bestC.deg) <= DEFAULT_WORLD_DIR_TIE_DEG);
          if (tied.length > 1) {
            const nameTie = tied.find((c) =>
              labelsMatchSemanticUnicode(c.cand.label, cleanName, { textHeavy: args.textHeavy, minJaccard: this.labelJaccardThreshold }),
            );
            return (nameTie || tied[0]).cand;
          }
          return bestC.cand;
        }
        return null;
      }

      // Pass 2b: same-pose spatial fallback when no gyro orientation is available.
      for (const id of this.order) {
        if (excludedIds.has(id)) continue;
        const cand = this.items.get(id);
        if (!cand || cand.confidence === 'scanning' || isFullFrameFallbackBox(cand.box_2d)) continue;
        if (projMap && projMap[id]) continue;
        if (Math.hypot(cand.camX - camX, cand.camY - camY) > 0.65) continue;
        const iou = reg6BoxIoU(cand.box_2d, box2d);
        const cont = Math.max(reg6BoxContainment(box2d, cand.box_2d), reg6BoxContainment(cand.box_2d, box2d));
        const score = Math.max(iou, cont >= 0.55 ? cont * 0.9 : 0);
        if ((iou >= 0.25 || cont >= 0.55) && score > bestScore) {
          bestScore = score;
          best = cand;
        }
      }
      return best;
    };

    const orderedObs = [...(args.items || [])].sort((a, b) => {
      const rank = (o: Reg6Observation) => (o?.source === 'whole' ? 0 : o?.source === 'tile' ? 2 : 1);
      return rank(a) - rank(b);
    });
    for (const obs of orderedObs) {
      const cleanName = String(obs?.name || '').replace(/\s+/g, ' ').trim();
      const frameId = String(obs?.frame_id || args.frameId || '').trim();
      if (!cleanName || !frameId || !normalizeUnicodeLabel(cleanName)) continue;
      const conf = Number.isFinite(Number(obs?.confidence))
        ? Math.max(0, Math.min(1, Number(obs.confidence)))
        : 0.7;

      const box2d: [number, number, number, number] = validReg6Box(obs.box_2d) || [0, 0, 1000, 1000];
      const boxCenter = box2dCenter(box2d);
      const camX = pose.camX + boxCenter.x;
      const camY = pose.camY + boxCenter.y;
      const newIsTight = !isFullFrameFallbackBox(box2d);
      const incomingWorldDir = hasCaptureAim && newIsTight
        ? computeItemWorldDirection(args.captureAim!, box2d, args.captureFov)
        : undefined;
      const incomingWorldAngularBox = hasCaptureAim && newIsTight
        ? computeItemWorldAngularBox(args.captureAim!, box2d, args.captureFov)
        : undefined;

      let existing: SessionInventoryItem | null = null;
      if (!args.textHeavy && newIsTight) {
        existing = findGeometricMatch(box2d, camX, camY, incomingWorldDir, incomingWorldAngularBox, cleanName, matchedIdsThisFrame);
      } else {
        // Text-heavy menu lines (or boxless observations) match semantically.
        for (const id of this.order) {
          if (matchedIdsThisFrame.has(id)) continue;
          const cand = this.items.get(id);
          if (!cand || cand.confidence === 'scanning') continue;
          if (labelsMatchSemanticUnicode(cand.label, cleanName, { textHeavy: args.textHeavy, minJaccard: this.labelJaccardThreshold })) {
            existing = cand;
            break;
          }
        }
      }

      if (existing) {
        let frames = this.itemFrames.get(existing.itemId);
        if (!frames) {
          frames = new Set(existing.lastFrameId ? [existing.lastFrameId] : []);
          this.itemFrames.set(existing.itemId, frames);
        }
        matchedIdsThisFrame.add(existing.itemId);
        frames.add(frameId);
        const mono = resolveMonotonicItemName(
          existing.label,
          existing.nameSourceTier,
          cleanName,
          incomingTier,
          existing.rawConfidence,
          conf,
        );
        existing.label = mono.label;
        existing.nameSourceTier = mono.tier;
        if (newIsTight) {
          existing.box_2d = [...box2d] as [number, number, number, number];
          existing.camX = camX;
          existing.camY = camY;
          existing.pose = { camX, camY };
          existing.keyframeId = frameId;
          if (incomingWorldDir) existing.worldDir = incomingWorldDir;
          if (incomingWorldAngularBox) existing.worldAngularBox = incomingWorldAngularBox;
        }
        existing.rawConfidence = Math.max(existing.rawConfidence ?? 0, conf);
        existing.lastFrameId = frameId;
        existing.region = obs.region || existing.region;
        if (obs.category) existing.category = obs.category;
        if (obs.details) {
          const merged = mergeReg6ObservedDetails(existing.details, obs.details);
          if (merged) existing.details = merged;
        }
        existing.viewCount = Math.min(MAX_ITEM_VIEWS, Math.max(existing.viewCount, frames.size));
        if (frames.size >= 2 || obs.source === 'whole' || (obs.source !== 'tile' && newIsTight)) {
          existing.temporalStatus = 'confirmed';
          existing.confidence = 'confirmed';
          this.removeNeedsUserForItem(existing.itemId, existing.label);
        }
        touched.push(existing);
      } else {
        // #998 PR 4: whole-frame decides objects; an unmatched tile item requires
        // a tight box and 2+ distinct frames before entering SessionInventory.
        let promotedFrames: Set<string> | null = null;
        if (obs.source === 'tile') {
          if (!newIsTight) continue;
          // #998 PR 9: pendingTileItems matches strictly geometrically (no name expansion).
          let pt = this.pendingTileItems.find((p) => {
            if (p.worldDir && incomingWorldDir) {
              return geometricWorldMatchScore(
                p.worldDir,
                incomingWorldDir,
                p.worldAngularBox,
                incomingWorldAngularBox,
                matchDeg,
              ) !== null;
            }
            return reg6BoxIoU(p.box_2d, box2d) >= 0.35;
          });
          if (!pt) {
            pt = {
              name: cleanName,
              confidence: conf,
              box_2d: [...box2d] as [number, number, number, number],
              region: obs.region || 'tile',
              frames: new Set<string>(),
              pose: { camX, camY },
              ...(incomingWorldDir ? { worldDir: incomingWorldDir } : {}),
              ...(incomingWorldAngularBox ? { worldAngularBox: incomingWorldAngularBox } : {}),
            };
            this.pendingTileItems.push(pt);
          } else {
            pt.name = pickBetterReg6Label(pt.name, cleanName, pt.confidence, conf);
            pt.confidence = Math.max(pt.confidence, conf);
            pt.box_2d = [...box2d] as [number, number, number, number];
            pt.region = obs.region || pt.region;
            if (incomingWorldDir) pt.worldDir = incomingWorldDir;
            if (incomingWorldAngularBox) pt.worldAngularBox = incomingWorldAngularBox;
          }
          pt.frames.add(frameId);
          if (pt.frames.size < 2) continue;
          promotedFrames = new Set(pt.frames);
          this.pendingTileItems = this.pendingTileItems.filter((p) => p !== pt);
          // Re-check geometric overlap against existing inventory before creating a promoted tile item.
          const overlapExisting = findGeometricMatch(box2d, camX, camY, incomingWorldDir, incomingWorldAngularBox, cleanName, new Set());
          if (overlapExisting) {
            const frames = this.itemFrames.get(overlapExisting.itemId) || new Set<string>();
            for (const f of promotedFrames) frames.add(f);
            this.itemFrames.set(overlapExisting.itemId, frames);
            const mono = resolveMonotonicItemName(
              overlapExisting.label,
              overlapExisting.nameSourceTier,
              cleanName,
              incomingTier,
              overlapExisting.rawConfidence,
              conf,
            );
            overlapExisting.label = mono.label;
            overlapExisting.nameSourceTier = mono.tier;
            overlapExisting.temporalStatus = 'confirmed';
            overlapExisting.confidence = 'confirmed';
            if (obs.details) {
              const merged = mergeReg6ObservedDetails(overlapExisting.details, obs.details);
              if (merged) overlapExisting.details = merged;
            }
            if (incomingWorldDir) overlapExisting.worldDir = incomingWorldDir;
            if (incomingWorldAngularBox) overlapExisting.worldAngularBox = incomingWorldAngularBox;
            matchedIdsThisFrame.add(overlapExisting.itemId);
            touched.push(overlapExisting);
            continue;
          }
        }
        this.reg6Seq += 1;
        const localId = `r6_${this.reg6Seq}`;
        const itemId = inventoryItemId(frameId, localId);
        const created: SessionInventoryItem = {
          itemId,
          localId,
          keyframeId: frameId,
          label: cleanName,
          section: 'reg_6',
          box_2d: [...box2d] as [number, number, number, number],
          rank: null,
          level: 'neutral',
          approxNutrients: {},
          short_reason: '',
          pose: { camX, camY },
          camX,
          camY,
          confidence: (promotedFrames || obs.source === 'whole' || (obs.source !== 'tile' && newIsTight)) ? 'confirmed' : 'coarse',
          bestQualityScore: conf,
          viewCount: promotedFrames ? Math.min(MAX_ITEM_VIEWS, promotedFrames.size) : 1,
          temporalStatus: (promotedFrames || obs.source === 'whole' || (obs.source !== 'tile' && newIsTight)) ? 'confirmed' : 'tentative',
          rawConfidence: conf,
          region: obs.region || 'reg_6',
          ...(obs.category ? { category: obs.category } : {}),
          ...(obs.details ? { details: normalizeReg6ObservedDetails(obs.details) } : {}),
          nameSourceTier: isGenericFoodLabel(cleanName) ? NAME_TIER_GENERIC : incomingTier,
          ...(isProgressStage ? { identifying: true } : {}),
          ...(incomingWorldDir ? { worldDir: incomingWorldDir } : {}),
          ...(incomingWorldAngularBox ? { worldAngularBox: incomingWorldAngularBox } : {}),
          lastFrameId: frameId,
          nutrition: createEmptyNutrition('identified', obs.category === 'drink' ? 'drink' : 'packaged'),
        };
        matchedIdsThisFrame.add(itemId);
        this.items.set(itemId, created);
        this.order.push(itemId);
        this.itemFrames.set(itemId, promotedFrames ? new Set(promotedFrames) : new Set([frameId]));
        this.itemViews.set(itemId, promotedFrames ? new Set(promotedFrames) : new Set([frameId]));
        // #998 PR 3: removed confidence < 0.65 -> unclear rule.
        touched.push(created);
      }
    }

    for (const u of args.unreadable || []) {
      const label = String(u?.label || u?.reason || 'unreadable').trim();
      const region = String(u?.region || 'reg_6').trim();
      const uBox = validReg6Box((u as any)?.box_2d);
      // #998 PR 3: unclear items require their own tight box (<= 25% of frame) and 2+ distinct frames.
      if (!uBox) continue;
      const uArea = ((uBox[2] - uBox[0]) * (uBox[3] - uBox[1])) / 1_000_000;
      if (uArea > 0.25) continue;

      // #998 PR 4/5: never spawn an Unclear item on top of an already-identified product's box.
      const overlapsIdentified = this.list().some((it) => {
        if (it.confidence === 'scanning' || it.nutrition?.status === 'unclear') return false;
        const refBox = (projMap && projMap[it.itemId]) || it.box_2d;
        if (!refBox || isFullFrameFallbackBox(refBox)) return false;
        return reg6BoxIoU(refBox, uBox) >= 0.25 || reg6BoxContainment(uBox, refBox) >= 0.50;
      });
      if (overlapsIdentified) continue;

      const existingUnclear = this.list().find((it) =>
        it.nutrition?.status === 'unclear'
        && !isFullFrameFallbackBox(it.box_2d)
        && reg6BoxIoU(it.box_2d, uBox) >= 0.35,
      );
      if (existingUnclear) {
        existingUnclear.box_2d = [...uBox] as [number, number, number, number];
        existingUnclear.lastFrameId = args.frameId;
        existingUnclear.region = region;
        touched.push(existingUnclear);
        continue;
      }

      let pending = this.pendingUnclear.find((p) => reg6BoxIoU(p.box_2d, uBox) >= 0.35);
      if (!pending) {
        pending = {
          box_2d: [...uBox] as [number, number, number, number],
          region,
          label,
          frames: new Set<string>(),
          pose: { camX: pose.camX, camY: pose.camY },
        };
        this.pendingUnclear.push(pending);
      } else {
        pending.box_2d = [...uBox] as [number, number, number, number];
        pending.region = region;
        pending.label = label;
      }
      pending.frames.add(args.frameId);
      if (pending.frames.size < 2) continue;

      // Promoted after 2+ distinct frames with its own tight box (<= 25% of frame).
      this.pendingUnclear = this.pendingUnclear.filter((p) => p !== pending);
      this.reg6Seq += 1;
      const localId = `unc_${this.reg6Seq}`;
      const itemId = inventoryItemId(args.frameId, localId);
      const boxCenter = box2dCenter(uBox);
      const camX = pose.camX + boxCenter.x;
      const camY = pose.camY + boxCenter.y;
      const unclearItem: SessionInventoryItem = {
        itemId,
        localId,
        keyframeId: args.frameId,
        label: 'Unclear item',
        section: 'reg_6',
        box_2d: [...uBox] as [number, number, number, number],
        rank: null,
        level: 'neutral',
        approxNutrients: {},
        short_reason: label,
        pose: { camX, camY },
        camX,
        camY,
        confidence: 'coarse',
        bestQualityScore: 0.2,
        viewCount: pending.frames.size,
        temporalStatus: 'tentative',
        rawConfidence: 0.2,
        region,
        lastFrameId: args.frameId,
        nutrition: createEmptyNutrition('unclear', 'packaged'),
      };
      this.items.set(itemId, unclearItem);
      this.order.push(itemId);
      this.itemFrames.set(itemId, new Set(pending.frames));
      this.itemViews.set(itemId, new Set(pending.frames));
      touched.push(unclearItem);
      this.enqueueNeedsUser({
        id: `nu_unr_${args.frameId}_${region}`,
        label,
        reason: 'unreadable',
        region,
        frame_id: args.frameId,
        priority: 1,
      });
    }

    // #998 PR 3: post-ingest geometric reconciliation when updating an item's
    // worldDir brings it within <= matchDeg of an older item from disjoint frames.
    if (!args.textHeavy) {
      const removed = new Set<string>();
      const ids = [...this.order];
      for (let i = 0; i < ids.length; i += 1) {
        const idA = ids[i];
        if (removed.has(idA)) continue;
        const a = this.items.get(idA);
        if (!a || a.confidence === 'scanning' || a.nutrition?.status === 'unclear' || !a.worldDir) continue;
        const framesA = this.itemFrames.get(idA) || new Set<string>(a.lastFrameId ? [a.lastFrameId] : []);
        for (let j = i + 1; j < ids.length; j += 1) {
          const idB = ids[j];
          if (removed.has(idB)) continue;
          const b = this.items.get(idB);
          if (!b || b.confidence === 'scanning' || b.nutrition?.status === 'unclear' || !b.worldDir) continue;
          if (geometricWorldMatchScore(a.worldDir, b.worldDir, a.worldAngularBox, b.worldAngularBox, matchDeg) === null) continue;
          const framesB = this.itemFrames.get(idB) || new Set<string>(b.lastFrameId ? [b.lastFrameId] : []);
          let sharedFrame = false;
          for (const f of framesB) {
            if (framesA.has(f)) { sharedFrame = true; break; }
          }
          if (sharedFrame) continue;
          const mono = resolveMonotonicItemName(
            a.label,
            a.nameSourceTier,
            b.label,
            b.nameSourceTier,
            a.rawConfidence,
            b.rawConfidence,
          );
          a.label = mono.label;
          a.nameSourceTier = mono.tier;
          a.rawConfidence = Math.max(a.rawConfidence ?? 0, b.rawConfidence ?? 0);
          const mergedDet = mergeReg6ObservedDetails(a.details, b.details);
          if (mergedDet) a.details = mergedDet;
          for (const f of framesB) framesA.add(f);
          this.itemFrames.set(idA, framesA);
          const viewsA = this.itemViews.get(idA) || new Set<string>();
          const viewsB = this.itemViews.get(idB) || new Set<string>();
          for (const v of viewsB) viewsA.add(v);
          this.itemViews.set(idA, viewsA);
          a.viewCount = Math.min(MAX_ITEM_VIEWS, Math.max(a.viewCount, framesA.size));
          if (b.temporalStatus === 'confirmed' || b.confidence === 'confirmed' || framesA.size >= 2) {
            a.temporalStatus = 'confirmed';
            a.confidence = 'confirmed';
          }
          if (!isFullFrameFallbackBox(b.box_2d)) {
            a.box_2d = [...b.box_2d] as [number, number, number, number];
            a.pose = { ...b.pose };
            a.camX = b.camX;
            a.camY = b.camY;
            a.worldDir = { ...b.worldDir };
            if (b.worldAngularBox) a.worldAngularBox = { ...b.worldAngularBox };
            a.keyframeId = b.keyframeId;
            a.lastFrameId = b.lastFrameId;
          }
          this.removeItem(idB);
          removed.add(idB);
        }
      }
      return touched.filter((it) => !removed.has(it.itemId));
    }

    return touched;
  }

  /**
   * #974 Step 2 — apply the text-only clinical ranking pass to reg_6 rows.
   * Matches by itemId/localId or Unicode-safe semantic label, updates
   * rank/level/approxNutrients/short_reason, and never touches temporalStatus
   * (tentative/confirmed) or confidence. Returns the number of rows updated.
   */
  /** #998 PR 6: items that have never had nutrition estimated (keyed by itemId, not name). */
  getItemsNeedingNutrition(): SessionInventoryItem[] {
    return this.list().filter(
      (it) =>
        it.confidence !== 'scanning'
        && it.nutrition?.status !== 'unclear'
        && it.label !== 'Unclear item'
        && !it.nutritionEstimated
        && !it.nutrition?.per100,
    );
  }

  /**
   * #998 PR 6: apply compact nutrition estimates strictly by `itemId` (NEVER by name).
   * Removes non-food IDs, merges per100/portionG/form, clears `identifying`, and marks `nutritionEstimated`.
   */
  applyReg6NutritionEstimates(args: {
    estimates: Array<{
      id: string;
      per100: { calories: number; saturatedFat: number; sodium?: number; salt: number; addedSugar?: number; transFat?: number };
      portionG?: number;
      form?: FoodForm;
    }>;
    nonFoodIds?: string[];
  }): number {
    let updated = 0;
    for (const nfId of args.nonFoodIds || []) {
      const id = String(nfId || '').trim();
      if (id && this.items.has(id)) {
        this.removeItem(id);
      }
    }
    for (const est of args.estimates || []) {
      const id = String(est?.id || '').trim();
      if (!id) continue;
      const target = this.items.get(id);
      if (!target) continue;
      const derived = derivePer100FromApprox({
        per100: est.per100,
        portionG: est.portionG ?? null,
      });
      if (!derived.per100) continue;
      const form = normalizeFoodForm(est.form, target.nutrition?.form || 'packaged');
      if (target.nutrition) {
        target.nutrition = mergeEstimateIntoNutrition(target.nutrition, {
          per100: derived.per100,
          weightG: derived.weightG,
          form,
          status: 'identified',
        });
      } else {
        target.nutrition = createNutritionFromEstimate({
          per100: derived.per100,
          weightG: derived.weightG,
          form,
          status: 'identified',
        });
      }
      target.identifying = false;
      target.nutritionEstimated = true;
      updated += 1;
    }
    return updated;
  }

  /** #998 PR 6: cache lazy detail-card explanation strictly by `itemId`. */
  applyItemExplanation(itemId: string, payload: { short_reason?: string; summary?: string }): boolean {
    const target = this.items.get(itemId);
    if (!target) return false;
    if (typeof payload.short_reason === 'string' && payload.short_reason.trim()) {
      target.short_reason = payload.short_reason.trim().slice(0, 160);
    }
    if (typeof payload.summary === 'string' && payload.summary.trim()) {
      target.detailSummary = payload.summary.trim().slice(0, 240);
    }
    target.shortReasonLoaded = true;
    return true;
  }

  applyReg6ClinicalRanking(args: {
    frameId: string;
    ranked: Array<{
      id?: string;
      label?: string;
      name?: string;
      edible?: boolean;
      rank: number;
      level: 'good' | 'neutral' | 'warning' | 'alert';
      approxNutrients?: Record<string, number>;
      per100?: { calories?: number; saturatedFat?: number; sodium?: number; salt?: number };
      portionG?: number;
      form?: FoodForm;
      short_reason?: string;
    }>;
    nonFoodIds?: string[];
    nonFoodLabels?: string[];
    summary?: string;
    recommendedId?: string;
  }): number {
    if (!args || !Array.isArray(args.ranked)) return 0;
    const findTarget = (
      idRaw: string | undefined,
      labelRaw: string | undefined,
      exclude: Set<string>,
    ): SessionInventoryItem | null => {
      let target: SessionInventoryItem | null = null;
      if (idRaw) {
        const id = String(idRaw);
        target = this.getItem(id)
          || this.findItem(args.frameId, id)
          || this.findItem(null, id);
      }
      if (!target) {
        const candLabel = String(labelRaw ?? '').trim();
        if (candLabel) {
          const pool = this.list().filter((it) => it.confidence !== 'scanning' && !exclude.has(it.itemId));
          const framePool = pool.filter((it) =>
            it.keyframeId === args.frameId || it.lastFrameId === args.frameId);
          const matchIn = (list: SessionInventoryItem[]) => list.find((it) =>
            labelsMatchSemanticUnicode(it.label, candLabel, { minJaccard: this.labelJaccardThreshold }));
          target = matchIn(framePool) || matchIn(pool) || null;
        }
      }
      return target && !exclude.has(target.itemId) ? target : null;
    };

    const removed = new Set<string>();
    const purgeNonFood = (idRaw?: string, labelRaw?: string) => {
      const target = findTarget(idRaw, labelRaw, removed);
      if (target) {
        this.removeItem(target.itemId);
        removed.add(target.itemId);
      }
    };
    for (const nfId of args.nonFoodIds || []) {
      if (typeof nfId === 'string' && nfId.trim()) purgeNonFood(nfId.trim(), undefined);
    }
    for (const nfLabel of args.nonFoodLabels || []) {
      if (typeof nfLabel === 'string' && nfLabel.trim()) purgeNonFood(undefined, nfLabel.trim());
    }

    const matched = new Set<string>(removed);
    let updated = 0;
    for (const entry of args.ranked) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.edible === false) {
        purgeNonFood(entry.id, entry.label ?? entry.name);
        matched.add(String(entry.id || ''));
        continue;
      }
      const target = findTarget(entry.id, entry.label ?? entry.name, matched);
      if (!target || matched.has(target.itemId)) continue;
      matched.add(target.itemId);
      const rankNum = Math.trunc(Number(entry.rank));
      if (Number.isFinite(rankNum)) target.rank = Math.max(1, Math.min(99, rankNum));
      const level = String(entry.level || '').toLowerCase();
      if (level === 'good' || level === 'neutral' || level === 'warning' || level === 'alert') {
        target.level = level;
      }
      if (entry.approxNutrients && typeof entry.approxNutrients === 'object') {
        const nutrients: Record<string, number> = {};
        for (const key of REG6_CLINICAL_NUTRIENT_KEYS) {
          const n = Number((entry.approxNutrients as any)[key]);
          nutrients[key] = Number.isFinite(n) ? n : 0;
        }
        target.approxNutrients = nutrients;
      }
      if (typeof entry.short_reason === 'string') {
        target.short_reason = entry.short_reason.trim().slice(0, 160);
      }
      const derived = derivePer100FromApprox({
        per100: entry.per100 || null,
        approxNutrients: entry.approxNutrients || target.approxNutrients,
        portionG: entry.portionG ?? null,
      });
      const existingNut = target.nutrition || createEmptyNutrition(
        'identified',
        normalizeFoodForm(entry.form, 'packaged'),
      );
      target.nutrition = mergeEstimateIntoNutrition(existingNut, {
        per100: derived.per100,
        weightG: derived.weightG,
        form: normalizeFoodForm(entry.form, existingNut.form),
        status: derived.per100 ? 'identified' : existingNut.status,
      });
      updated += 1;
    }
    return updated;
  }

  /**
   * #974 v0.3.2 — Upsert a user tap-to-identify result from a native-res crop.
   * Immediately marks the item confirmed and clears any matching needs_user prompt.
   */
  addTapIdentifiedItem(
    obs: Reg6Observation,
    box2d: [number, number, number, number] = [0, 0, 1000, 1000],
    options?: { keyframeId?: string; pose?: Pose2D },
  ): SessionInventoryItem {
    const cleanName = String(obs?.name || '').replace(/\s+/g, ' ').trim();
    const frameId = String(obs?.frame_id || 'tap').trim();
    const targetKeyframeId = String(options?.keyframeId || frameId).trim() || frameId;
    const basePose = { camX: Number(options?.pose?.camX) || 0, camY: Number(options?.pose?.camY) || 0 };
    const boxCenter = box2dCenter(box2d);
    const camX = basePose.camX + boxCenter.x;
    const camY = basePose.camY + boxCenter.y;
    const conf = Number.isFinite(Number(obs?.confidence))
      ? Math.max(0, Math.min(1, Number(obs.confidence)))
      : 0.9;

    for (const id of this.order) {
      const cand = this.items.get(id);
      if (!cand || cand.confidence === 'scanning') continue;
      if (labelsMatchSemanticUnicode(cand.label, cleanName, { minJaccard: this.labelJaccardThreshold })) {
        cand.label = pickBetterReg6Label(cand.label, cleanName, cand.rawConfidence, conf);
        cand.temporalStatus = 'confirmed';
        cand.confidence = 'confirmed';
        cand.rawConfidence = Math.max(cand.rawConfidence ?? 0, conf);
        cand.region = 'tap';
        cand.lastFrameId = frameId;
        cand.box_2d = [...box2d] as [number, number, number, number];
        cand.camX = camX;
        cand.camY = camY;
        cand.pose = { camX, camY };
        const frames = this.itemFrames.get(cand.itemId) || new Set<string>();
        frames.add(frameId);
        this.itemFrames.set(cand.itemId, frames);
        cand.viewCount = Math.min(MAX_ITEM_VIEWS, Math.max(cand.viewCount, frames.size));
        this.removeNeedsUserForItem(cand.itemId, cand.label);
        return cand;
      }
    }

    this.reg6Seq += 1;
    const localId = `tap_${this.reg6Seq}`;
    const itemId = inventoryItemId(targetKeyframeId, localId);
    const created: SessionInventoryItem = {
      itemId,
      localId,
      keyframeId: targetKeyframeId,
      label: cleanName,
      section: 'tap',
      box_2d: [...box2d] as [number, number, number, number],
      rank: null,
      level: 'neutral',
      approxNutrients: {},
      short_reason: '',
      pose: { camX, camY },
      camX,
      camY,
      confidence: 'confirmed',
      bestQualityScore: conf,
      viewCount: 1,
      temporalStatus: 'confirmed',
      rawConfidence: conf,
      region: 'tap',
      lastFrameId: frameId,
      nutrition: createEmptyNutrition('identified', 'packaged'),
    };
    this.items.set(itemId, created);
    this.order.push(itemId);
    this.itemFrames.set(itemId, new Set([frameId]));
    this.itemViews.set(itemId, new Set([frameId]));
    this.removeNeedsUserForItem(itemId, cleanName);
    return created;
  }

  private enqueueNeedsUser(prompt: NeedsUserPrompt): void {
    const key = normalizeUnicodeLabel(prompt.label);
    const dupIdx = this.needsUserPrompts.findIndex(
      (p) => (prompt.itemId && p.itemId === prompt.itemId)
        || (p.reason === 'unreadable' && prompt.reason === 'unreadable' && p.region === prompt.region)
        || (key && normalizeUnicodeLabel(p.label) === key),
    );
    if (dupIdx >= 0) {
      if (prompt.priority > this.needsUserPrompts[dupIdx].priority) {
        this.needsUserPrompts[dupIdx] = prompt;
      }
      return;
    }
    this.needsUserPrompts.push(prompt);
    this.needsUserPrompts.sort((a, b) => b.priority - a.priority);
    if (this.needsUserPrompts.length > MAX_NEEDS_USER_PER_SESSION) {
      this.needsUserPrompts = this.needsUserPrompts.slice(0, MAX_NEEDS_USER_PER_SESSION);
    }
  }

  private removeNeedsUserForItem(itemId: string, label: string): void {
    this.needsUserPrompts = this.needsUserPrompts.filter((p) => {
      if (p.itemId && p.itemId === itemId) return false;
      if (labelsMatchSemanticUnicode(p.label, label, { minJaccard: this.labelJaccardThreshold })) return false;
      return true;
    });
  }

  /** #998 PR 3/5: Clear grey "identifying" state for items belonging to a finished frame. */
  clearIdentifyingForFrame(frameId: string): void {
    for (const id of this.order) {
      const it = this.items.get(id);
      if (it && it.identifying && (!frameId || it.keyframeId === frameId || it.lastFrameId === frameId)) {
        it.identifying = false;
      }
    }
  }

  getNeedsUserPrompts(): NeedsUserPrompt[] {
    return this.needsUserPrompts.map((p) => ({ ...p }));
  }

  dismissNeedsUserPrompt(id: string): void {
    this.needsUserPrompts = this.needsUserPrompts.filter((p) => p.id !== id);
  }

  // ── #998 UX-0 / UX-3 / UX-4 / UX-5 item nutrition mutators ────────────────

  private ensureNutrition(item: SessionInventoryItem): SessionItemNutrition {
    if (!item.nutrition) {
      item.nutrition = createEmptyNutrition(item.label === 'Unclear item' ? 'unclear' : 'identified', 'packaged');
    }
    return item.nutrition;
  }

  editItemNutrient(
    itemId: string,
    key: NutrientKey,
    displayedValue: number,
    basis: NutritionBasis,
  ): SessionInventoryItem | null {
    const item = this.items.get(itemId);
    if (!item) return null;
    item.nutrition = applyUserNutrientEdit(this.ensureNutrition(item), key, displayedValue, basis);
    return item;
  }

  stepItemWeight(itemId: string, deltaDir: -1 | 1): SessionInventoryItem | null {
    const item = this.items.get(itemId);
    if (!item) return null;
    const nut = this.ensureNutrition(item);
    item.nutrition = applyUserWeightEdit(nut, stepWeightG(nut.weightG, deltaDir));
    return item;
  }

  setItemWeight(itemId: string, weightG: number): SessionInventoryItem | null {
    const item = this.items.get(itemId);
    if (!item) return null;
    item.nutrition = applyUserWeightEdit(this.ensureNutrition(item), weightG);
    return item;
  }

  applyLabelToItem(
    itemId: string,
    labelValues: { calories?: number | null; saturatedFat?: number | null; salt?: number | null; netWeightG?: number | null },
    basis: NutritionBasis = 'per100',
  ): { item: SessionInventoryItem; result: LabelApplicationResult } | null {
    const item = this.items.get(itemId);
    if (!item) return null;
    const result = applyLabelToNutrition(this.ensureNutrition(item), labelValues, basis);
    item.nutrition = result.next;
    return { item, result };
  }

  undoItemNutrition(itemId: string): SessionInventoryItem | null {
    const item = this.items.get(itemId);
    if (!item) return null;
    item.nutrition = undoNutrition(this.ensureNutrition(item));
    return item;
  }

  resetItemNutrition(itemId: string): SessionInventoryItem | null {
    const item = this.items.get(itemId);
    if (!item) return null;
    item.nutrition = resetNutritionToEstimate(this.ensureNutrition(item));
    return item;
  }

  resolveUnclearItem(
    itemId: string,
    label: string,
    estimate?: { per100?: Partial<Per100Values & { sodium?: number }> | null; approxNutrients?: Record<string, number>; portionG?: number | null; form?: FoodForm },
  ): SessionInventoryItem | null {
    const item = this.items.get(itemId);
    if (!item) return null;
    const clean = String(label || '').replace(/\s+/g, ' ').trim();
    if (clean) {
      const mono = resolveMonotonicItemName(item.label, item.nameSourceTier, clean, NAME_TIER_LABEL_READ);
      item.label = mono.label;
      item.nameSourceTier = mono.tier;
    }
    item.confidence = 'confirmed';
    item.temporalStatus = 'confirmed';
    item.identifying = false;
    const nut = this.ensureNutrition(item);
    if (estimate) {
      const derived = derivePer100FromApprox({
        per100: estimate.per100 || null,
        approxNutrients: estimate.approxNutrients || null,
        portionG: estimate.portionG ?? null,
      });
      item.nutrition = mergeEstimateIntoNutrition(
        { ...nut, status: 'identified' },
        {
          per100: derived.per100,
          weightG: derived.weightG,
          form: normalizeFoodForm(estimate.form, nut.form),
          status: derived.per100 ? 'identified' : 'identified',
        },
      );
    } else {
      item.nutrition = { ...nut, status: 'identified' };
    }
    this.removeNeedsUserForItem(item.itemId, item.label);
    return item;
  }

  /**
   * #998 UX-3 — Merge rules for Look Closer (tap empty / tap body / tap unclear):
   * - If candidate is null/empty: keep unclear items, never remove anything.
   * - If targetItemId or overlapping box (IoU >= 0.5 or containment >= 0.55):
   *   update THAT item in place (never duplicate, never overwrite strong sources).
   * - Otherwise: add a new confirmed item.
   */
  mergeLookCloserResult(args: {
    frameId: string;
    pose: Pose2D;
    tapBox2d: [number, number, number, number];
    candidate: Reg6Observation | null;
    targetItemId?: string | null;
    projectedBoxesByItemId?: Record<string, [number, number, number, number]>;
    estimate?: { per100?: Partial<Per100Values & { sodium?: number }> | null; approxNutrients?: Record<string, number>; portionG?: number | null; form?: FoodForm };
  }): { outcome: 'nothing_new' | 'resolved_unclear' | 'updated_existing' | 'added_new'; item: SessionInventoryItem | null; labelUpgraded?: boolean } {
    if (!args.candidate || !String(args.candidate.name || '').trim()) {
      return { outcome: 'nothing_new', item: null };
    }
    const cleanName = String(args.candidate.name).replace(/\s+/g, ' ').trim();
    const box = validReg6Box(args.candidate.box_2d) || validReg6Box(args.tapBox2d) || [0, 0, 1000, 1000];
    const projMap = args.projectedBoxesByItemId || null;

    let target: SessionInventoryItem | null = args.targetItemId ? (this.items.get(args.targetItemId) || null) : null;
    if (!target && !isFullFrameFallbackBox(box)) {
      let bestScore = 0;
      for (const id of this.order) {
        const cand = this.items.get(id);
        if (!cand || cand.confidence === 'scanning') continue;
        const refBox = (projMap && projMap[id]) || cand.box_2d;
        if (!refBox || isFullFrameFallbackBox(refBox)) continue;
        const iou = reg6BoxIoU(refBox, box);
        const cont = Math.max(reg6BoxContainment(box, refBox), reg6BoxContainment(refBox, box));
        const score = Math.max(iou, cont >= 0.55 ? cont * 0.9 : 0);
        if ((iou >= 0.25 || cont >= 0.55) && score > bestScore) {
          bestScore = score;
          target = cand;
        }
      }
    }

    if (target) {
      const wasUnclear = target.nutrition?.status === 'unclear' || target.label === 'Unclear item';
      const prevLabel = target.label;
      if (wasUnclear) {
        this.resolveUnclearItem(target.itemId, cleanName, args.estimate);
        target.nameSourceTier = NAME_TIER_LOOK_CLOSER;
        target.lastFrameId = args.frameId;
        return { outcome: 'resolved_unclear', item: target, labelUpgraded: target.label !== prevLabel };
      }
      const mono = resolveMonotonicItemName(
        target.label,
        target.nameSourceTier,
        cleanName,
        NAME_TIER_LOOK_CLOSER,
        target.rawConfidence,
        args.candidate.confidence,
      );
      target.label = mono.label;
      target.nameSourceTier = mono.tier;
      target.confidence = 'confirmed';
      target.temporalStatus = 'confirmed';
      target.identifying = false;
      target.lastFrameId = args.frameId;
      if (args.candidate.category) target.category = args.candidate.category;
      if (args.estimate) {
        const derived = derivePer100FromApprox({
          per100: args.estimate.per100 || null,
          approxNutrients: args.estimate.approxNutrients || null,
          portionG: args.estimate.portionG ?? null,
        });
        target.nutrition = mergeEstimateIntoNutrition(this.ensureNutrition(target), {
          per100: derived.per100,
          weightG: derived.weightG,
          form: normalizeFoodForm(args.estimate.form, this.ensureNutrition(target).form),
          status: 'identified',
        });
      }
      this.removeNeedsUserForItem(target.itemId, target.label);
      return { outcome: 'updated_existing', item: target, labelUpgraded: target.label !== prevLabel };
    }

    const created = this.addTapIdentifiedItem(
      { ...args.candidate, name: cleanName },
      box,
      { keyframeId: args.frameId, pose: args.pose },
    );
    if (args.estimate) {
      this.resolveUnclearItem(created.itemId, created.label, args.estimate);
    }
    return { outcome: 'added_new', item: created };
  }

  /** Store/update the authoritative display manifest for a reg_6 keyframe so tracker relock activates real boxes. */
  setKeyframeManifest(
    keyframeId: string,
    manifest: LiveCompareManifestData,
    pose: Pose2D,
    section = 'reg_6',
    createdAtMs = Date.now(),
  ): void {
    if (!keyframeId) return;
    this.records.set(keyframeId, {
      keyframeId,
      section,
      manifest,
      pose: { camX: Number(pose?.camX) || 0, camY: Number(pose?.camY) || 0 },
      createdAtMs,
    });
  }

  clear(): void {
    this.records.clear();
    this.items.clear();
    this.itemViews.clear();
    this.itemFrames.clear();
    this.needsUserPrompts = [];
    this.order = [];
  }
}

/** Serialisable inventory rows for the compare_manifest WS payload. */
export function serialiseInventory(inventory: SessionInventory): Array<Record<string, any>> {
  return inventory.list().map((it) => ({
    itemId: it.itemId,
    localId: it.localId,
    keyframeId: it.keyframeId,
    label: it.label,
    section: it.section,
    box_2d: it.box_2d,
    rank: it.rank,
    level: it.level,
    approxNutrients: it.approxNutrients,
    short_reason: it.short_reason,
    pose: it.pose,
    camX: it.camX,
    camY: it.camY,
    confidence: it.confidence,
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
