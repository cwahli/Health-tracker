/**
 * #974 v0.3.2 — Feature-flagged single `reg_6` Live Compare scan route.
 *
 * OFF by default: gated behind LIVE_COMPARE_REG6_ENABLED=1|true.
 * Zero barcode / Open Food Facts / external food catalog calls (Contract #934 R4).
 *
 * Design (PIPELINE_V0_3_2_FREEZE.md):
 * - Single `reg_6` route: 3x2 portrait (H >= W) or 2x3 landscape (W > H),
 *   ~10% overlap, longest edge <= 1024px, JPEG q85, fired in parallel.
 * - Model: Vercel AI Gateway `deepseek/deepseek-v4.1-flash-1214` primary,
 *   OpenKodo `deepseek-v4.1-flash-1214` fallback, hedged retry on TTFT > 6 s.
 * - Streaming SSE parser + loop guard (recovers partial valid items).
 * - max_tokens: 1536, thinking: { type: 'disabled' }, reasoning_effort: 'none'.
 * - Unified output contract per item: { name, confidence, region, frame_id }.
 * - Tap-to-identify: native-res crop around (tapX, tapY), one call.
 */
import sharp from 'sharp';
import { cleanEnvValue } from '../../utils/envKey.js';
import { buildNutritionTargetStatus, pickExplicitTargets } from '../../utils/nutritionTargetStatus.js';
import { withScoutLanguage } from '../../utils/i18n.js';
import { buildScoutPersonalizationBlock } from '../../../agents/scoutInstructions.js';
import { getCurrentDateInTimezone } from '../domain/healthTrackerDomain.js';
import {
  foodCompareLivePass2SystemInstruction,
  buildLiveComparePass2Prompt,
} from './liveCompareInstructions.js';
import {
  enforceRealFoodRecommendation,
  normalizeApproxNutrients,
  type LiveCompareItem,
  type LiveCompareRanked,
} from './liveCompareScan.js';
import {
  derivePer100FromApprox,
  normalizeFoodForm,
  sanityCheckPer100,
  sodiumMgToSaltG,
  type FoodForm,
  type Per100Values,
} from '../../liveCompare/nutritionModel.js';
import {
  REG6_FOOD_STATES,
  hasObservedDetailKeys,
  mergeReg6ObservedDetails,
  normalizeReg6FoodState,
  normalizeReg6ObservedDetails,
  type Reg6FoodState,
  type Reg6ObservedDetails,
} from '../../liveCompare/observedDetails.js';
export {
  REG6_FOOD_STATES,
  hasObservedDetailKeys,
  mergeReg6ObservedDetails,
  normalizeReg6FoodState,
  normalizeReg6ObservedDetails,
  type Reg6FoodState,
  type Reg6ObservedDetails,
};

export const REG6_DEFAULT_PRIMARY_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
export const REG6_DEFAULT_FALLBACK_MODEL = 'deepseek-v4.1-flash-1214';
export const REG6_DEFAULT_VERCEL_BASE_URL = 'https://ai-gateway.vercel.sh/v1';
export const REG6_DEFAULT_OPENKODO_BASE_URL = 'https://api.openkodo.dev/v1';
export const REG6_DEFAULT_OVERLAP_FRAC = 0.10;
export const REG6_DEFAULT_MAX_DIM = 1024;
export const REG6_WHOLE_FAST_DIM = 640;
export const REG6_WHOLE_FAST_QUALITY = 75;
export const REG6_TILES_HEADSTART_MS = 350;
export const REG6_DEFAULT_JPEG_QUALITY = 85;
export const REG6_DEFAULT_MAX_TOKENS = 2560;
export const REG6_DEFAULT_HEDGE_TTFT_MS = 6000;
export const REG6_DEFAULT_TIMEOUT_MS = 25000;
export const REG6_CLINICAL_TIMEOUT_MS = 18000;
export const REG6_CLINICAL_DENSE_THRESHOLD = 12;
export const REG6_CLINICAL_MAX_TOKENS = 4096;
export const REG6_LOOP_GUARD_MAX_CHARS = 6000;
export const REG6_RAW_STREAM_MAX_CHARS = 32000;

export const REG6_FOOD_CATEGORIES = [
  'packaged_food',
  'drink',
  'plated_dish',
  'produce',
  'bakery',
  'pantry_ingredient',
] as const;
export type Reg6FoodCategory = (typeof REG6_FOOD_CATEGORIES)[number];
const REG6_FOOD_CATEGORY_SET = new Set<string>(REG6_FOOD_CATEGORIES);
export const REG6_MAX_UNCLEAR_AREA = 0.25;

export function normalizeReg6Category(raw: unknown): Reg6FoodCategory | null {
  const v = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (REG6_FOOD_CATEGORY_SET.has(v)) return v as Reg6FoodCategory;
  return null;
}


export interface Reg6DetectedItem {
  name: string;
  confidence: number;
  region: string;
  frame_id: string;
  box_2d?: [number, number, number, number];
  edible?: boolean;
  category?: Reg6FoodCategory;
  source?: 'whole' | 'tile';
  details?: Reg6ObservedDetails;
}

export interface Reg6UnreadableItem {
  region: string;
  reason: string;
  label?: string;
  box_2d?: [number, number, number, number];
}

export interface Reg6RegionMeta {
  region: string;
  provider: string;
  ttftMs: number | null;
  totalMs: number;
  hedged: boolean;
  fallback: boolean;
  loopGuarded: boolean;
  itemCount: number;
  error?: string;
}

export interface Reg6ScanResult {
  frame_id: string;
  route: 'reg_6';
  items: Reg6DetectedItem[];
  unreadable: Reg6UnreadableItem[];
  meta: {
    latencyMs: number;
    regionCount: number;
    model: string;
    providersUsed: string[];
    hedgedCount: number;
    fallbackCount: number;
    loopGuardedCount: number;
    perRegion: Reg6RegionMeta[];
  };
}

export const TAP_IDENTIFY_MIN_CONFIDENCE = 0.72;

export interface Reg6TapIdentifyResult {
  frame_id: string;
  item: Reg6DetectedItem | null;
  candidates: Reg6DetectedItem[];
  lowConfidence?: boolean;
  suggestNameIt?: boolean;
  meta: {
    latencyMs: number;
    provider: string;
    model?: string;
    ttftMs: number | null;
    hedged: boolean;
    fallback: boolean;
    loopGuarded: boolean;
    usage?: Reg6CallUsage | null;
    cropBox2d: [number, number, number, number];
  };
}

export interface Reg6ClinicalRankedItem {
  id: string;
  label: string;
  rank: number;
  level: 'good' | 'neutral' | 'warning' | 'alert';
  approxNutrients: Record<string, number>;
  per100?: { calories: number; saturatedFat: number; sodium: number; salt: number; addedSugar?: number; transFat?: number };
  portionG?: number;
  form?: FoodForm;
  short_reason: string;
}

export interface Reg6ReadLabelResult {
  frame_id: string;
  hasLabel: boolean;
  productName: string | null;
  per100: Per100Values | null;
  netWeightG: number | null;
  servingSizeG: number | null;
  rawBasis: 'per100' | 'perServing' | 'unknown';
  labelBox2d: [number, number, number, number] | null;
  sanityFail: boolean;
  meta: {
    latencyMs: number;
    provider: string;
    model: string;
    ttftMs: number | null;
    hedged: boolean;
    fallback: boolean;
    usage?: Reg6CallUsage | null;
    error?: string;
  };
}

export interface Reg6ClinicalRankResult {
  frame_id: string;
  ranked: Reg6ClinicalRankedItem[];
  nonFoodIds?: string[];
  nonFoodLabels?: string[];
  summary: string;
  recommendedId: string;
  meta: {
    latencyMs: number;
    provider: string;
    ttftMs: number | null;
    hedged: boolean;
    fallback: boolean;
    degraded: boolean;
    usage?: Reg6CallUsage | null;
    model?: string;
    error?: string;
  };
}

export interface Reg6Slice {
  region: string;
  box2d: [number, number, number, number];
  left: number;
  top: number;
  width: number;
  height: number;
  jpegBase64: string;
}

export interface Reg6ProviderEndpoint {
  name: 'vercel' | 'openkodo';
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface Reg6ParsedResponse {
  status?: string;
  items: Reg6RawItem[];
  unreadable: Array<{ r?: string; label?: string; reason?: string; b?: [number, number, number, number]; edible?: boolean }>;
}

export interface Reg6CallUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number | null;
  costSource: 'gateway' | 'computed' | 'unknown';
}

export type Reg6CallState = 'running' | 'ok' | 'timeout' | 'aborted' | 'loop_guarded' | 'error';

export interface Reg6CallTelemetryEvent {
  callId: string;
  role: 'vision' | 'clinical_rank' | 'nutrition' | 'explain' | 'tap' | 'label';
  region: string;
  triggerReason: string;
  provider: string;
  model: string;
  state: Reg6CallState;
  startedAtMs: number;
  finishedAtMs?: number;
  ttftMs: number | null;
  totalMs: number | null;
  usage: Reg6CallUsage | null;
  error?: string;
}

export interface Reg6CallResult {
  provider: string;
  model: string;
  ttftMs: number | null;
  totalMs: number;
  hedged: boolean;
  fallback: boolean;
  loopGuarded: boolean;
  usage?: Reg6CallUsage | null;
  parsed: Reg6ParsedResponse;
  /** Raw model text (clinical ranking pass parses this directly). */
  text?: string;
}

// Verified token-pass pricing for deepseek/deepseek-v4.1-flash-1214 (used ONLY if gateway omits cost).
const TOKEN_PASS_RATES = {
  uncachedInPerM: 0.015,
  cachedInPerM: 0.0003,
  outPerM: 0.06,
} as const;

export function extractReg6Usage(
  rawUsage: any,
  gatewayMeta?: any,
  model?: string,
): Reg6CallUsage | null {
  if (!rawUsage || typeof rawUsage !== 'object') {
    const gwCost = Number(gatewayMeta?.cost ?? gatewayMeta?.gatewayCost);
    if (Number.isFinite(gwCost) && gwCost >= 0) {
      return {
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        costUsd: gwCost,
        costSource: 'gateway',
      };
    }
    return null;
  }
  const promptTokens = Math.max(0, Math.round(Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens) || 0));
  const cachedTokens = Math.max(
    0,
    Math.round(Number(rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.cache_read_input_tokens ?? rawUsage.cached_tokens) || 0),
  );
  const uncachedIn = Math.max(0, promptTokens - cachedTokens);
  const outputTokens = Math.max(0, Math.round(Number(rawUsage.completion_tokens ?? rawUsage.output_tokens) || 0));
  const reasoningTokens = Math.max(
    0,
    Math.round(Number(rawUsage.completion_tokens_details?.reasoning_tokens ?? rawUsage.reasoning_tokens) || 0),
  );
  const totalTokens = Math.max(0, Math.round(Number(rawUsage.total_tokens) || (promptTokens + outputTokens)));
  const rawCostCandidates = [
    rawUsage.gateway_cost,
    rawUsage.cost,
    gatewayMeta?.gatewayCost,
    gatewayMeta?.cost,
  ];
  let costUsd: number | null = null;
  let costSource: Reg6CallUsage['costSource'] = 'unknown';
  for (const c of rawCostCandidates) {
    if (c === null || c === undefined || c === '') continue;
    const n = Number(c);
    if (Number.isFinite(n) && n >= 0) {
      costUsd = n;
      costSource = 'gateway';
      break;
    }
  }
  if (costUsd === null && String(model || '').includes('1214') && totalTokens > 0) {
    costUsd = (
      uncachedIn * TOKEN_PASS_RATES.uncachedInPerM
      + cachedTokens * TOKEN_PASS_RATES.cachedInPerM
      + outputTokens * TOKEN_PASS_RATES.outPerM
    ) / 1_000_000;
    costSource = 'computed';
  }
  return {
    inputTokens: uncachedIn,
    cachedInputTokens: cachedTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    costUsd,
    costSource,
  };
}

function classifyReg6CallErrorState(err: unknown): Reg6CallState {
  const msg = String((err as any)?.message || err || '').toLowerCase();
  if (msg.includes('timeout') || msg.includes('timed out')) return 'timeout';
  if (msg.includes('abort') || msg.includes('loser_aborted') || msg.includes('stale_pan')) return 'aborted';
  return 'error';
}

export type Reg6FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const REG6_ANTI_LOOP = 'CRITICAL: Never repeat the same item name or JSON line. Each distinct visible food item appears at most once. Stop the JSON immediately after listing unique items.';

export const REG6_IDENTIFY_PROMPT = [
  'You are scanning a food scene (shelf, fridge, menu, brochure, poster, or plated meal).',
  'POSITIVE FOOD CONTRACT: return ONLY edible human food items, caloric/flavoured beverages, or dishes.',
  'Omit all non-food objects even when their printed labels are clear and legible (medicines, antiseptics, cosmetics, toiletries, cleaning/household sprays, pet food, utensils). Never emit a non-food item with "edible": true.',
  'Every entry in "items" MUST include:',
  '- "edible": true',
  '- "cat": one of ["packaged_food","drink","plated_dish","produce","bakery","pantry_ingredient"]',
  '- "n": exact printed name in the original language (or one plain name in the user\'s language for unlabelled food)',
  '- "c": confidence 0.0 to 1.0',
  '- "b": tight bounding box [ymin,xmin,ymax,xmax] normalized 0-1000 relative to THIS image/crop.',
  '- Observed details (use "unknown" whenever unclear; NEVER invent): "st":"dried|cooked|fresh|frozen|canned|liquid|baked|unknown", "ctr":"glass_jar|can|bag|bottle|tub|plate|menu|loose|unknown", "pt":"short product type or unknown", "txt":"short legible printed text or unknown", "br":"visible brand or unknown".',
  'Every entry in "unreadable" MUST be a genuine edible food object whose exact identity cannot be read yet, with "edible": true, "r": short hint, "reason": "small|blurry|occluded|unlabelled|other", and its OWN tight "b" (<=25% of the frame). Omit anything without a tight box.',
  'Collapse identical adjacent retail facings. If one large food item fills the frame, return it ONCE.',
  'Return ONLY valid JSON: {"items":[{"n":"name","c":0.9,"edible":true,"cat":"packaged_food","b":[100,120,880,860],"st":"unknown","ctr":"bag","pt":"tortilla chips","txt":"unknown","br":"unknown"}],"unreadable":[{"r":"hint","reason":"blurry","edible":true,"b":[200,200,380,380]}]}',
  REG6_ANTI_LOOP,
].join('\n');

export const REG6_TAP_IDENTIFY_PROMPT = [
  'You are identifying the single object marked by the user tap.',
  'Image 1 (when two images are provided) is the full frame with a target circle marking the tapped object (use it for scale, surrounding table/shelf context, and original language).',
  'The final image is a zoomed crop centered on the exact tap point (use it for fine texture and small printed text).',
  'POSITIVE FOOD CONTRACT: return ONLY edible human foods, caloric/flavoured beverages, or dishes with "edible": true and "cat" from ["packaged_food","drink","plated_dish","produce","bakery","pantry_ingredient"].',
  'Omit non-food objects (medicines, antiseptics, cosmetics, toiletries, cleaners, utensils); if the tapped object is not edible human food/drink, return {"items":[]}.',
  'Be honest with confidence "c" (0.0 to 1.0). If unsure, report low confidence (< 0.72) rather than guessing.',
  'Keep exact printed packaging/menu language as-is (for unlabelled food use one plain name in the user\'s language; no invented foreign slash translations).',
  'Return ONLY valid JSON: {"items":[{"n":"name","c":0.9,"edible":true,"cat":"packaged_food"}]}',
  REG6_ANTI_LOOP,
].join('\n');

/** Feature flag gate — strictly OFF by default. */
export function isLiveCompareReg6Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.LIVE_COMPARE_REG6_ENABLED || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function resolveReg6Providers(env: NodeJS.ProcessEnv = process.env): {
  primary: Reg6ProviderEndpoint | null;
  fallback: Reg6ProviderEndpoint | null;
} {
  const vercelKey = cleanEnvValue(
    env.VERCEL_AI_GATEWAY_API_KEY || env.AI_GATEWAY_API_KEY || env.Vercel || '',
  );
  const vercelBase = String(
    cleanEnvValue(env.VERCEL_AI_GATEWAY_BASE_URL || '') || REG6_DEFAULT_VERCEL_BASE_URL,
  ).replace(/\/+$/, '');
  const primaryModel = String(
    cleanEnvValue(env.LIVE_COMPARE_REG6_PRIMARY_MODEL || '') || REG6_DEFAULT_PRIMARY_MODEL,
  );

  const openKodoKey = cleanEnvValue(env.OPENKODO_API_KEY || '');
  const openKodoBase = String(
    cleanEnvValue(env.OPENKODO_BASE_URL || '') || REG6_DEFAULT_OPENKODO_BASE_URL,
  ).replace(/\/+$/, '');
  const fallbackModel = String(
    cleanEnvValue(env.LIVE_COMPARE_REG6_FALLBACK_MODEL || '') || REG6_DEFAULT_FALLBACK_MODEL,
  );

  const primary: Reg6ProviderEndpoint | null = vercelKey
    ? { name: 'vercel', baseUrl: vercelBase, apiKey: vercelKey, model: primaryModel }
    : null;
  const fallback: Reg6ProviderEndpoint | null = openKodoKey
    ? { name: 'openkodo', baseUrl: openKodoBase, apiKey: openKodoKey, model: fallbackModel }
    : null;

  return { primary, fallback };
}

function decodeImageBase64(imagePayload: string): Buffer {
  const trimmed = String(imagePayload || '').trim();
  if (!trimmed) throw new Error('Empty image payload');
  const commaIdx = trimmed.indexOf(',');
  const b64 = trimmed.startsWith('data:') && commaIdx >= 0 ? trimmed.slice(commaIdx + 1) : trimmed;
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new Error('Invalid base64 image payload');
  return buf;
}

export interface GridRegionRect {
  region: string;
  left: number;
  top: number;
  width: number;
  height: number;
  box2d: [number, number, number, number];
}

/** Pure geometry helper: 3x2 portrait (H >= W), 2x3 landscape (W > H), ~10% overlap. */
export function computeReg6Grid(
  width: number,
  height: number,
  overlapFrac: number = REG6_DEFAULT_OVERLAP_FRAC,
): GridRegionRect[] {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const isPortrait = h >= w;
  const rows = isPortrait ? 3 : 2;
  const cols = isPortrait ? 2 : 3;
  const cellW = w / cols;
  const cellH = h / rows;
  const padX = Math.round(cellW * (overlapFrac / 2));
  const padY = Math.round(cellH * (overlapFrac / 2));

  const out: GridRegionRect[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const left = Math.max(0, Math.round(c * cellW) - (c > 0 ? padX : 0));
      const top = Math.max(0, Math.round(r * cellH) - (r > 0 ? padY : 0));
      const right = Math.min(w, Math.round((c + 1) * cellW) + (c < cols - 1 ? padX : 0));
      const bottom = Math.min(h, Math.round((r + 1) * cellH) + (r < rows - 1 ? padY : 0));
      const rw = Math.max(1, right - left);
      const rh = Math.max(1, bottom - top);
      out.push({
        region: `r${r}c${c}`,
        left,
        top,
        width: rw,
        height: rh,
        box2d: [
          Math.round((top / h) * 1000),
          Math.round((left / w) * 1000),
          Math.round(((top + rh) / h) * 1000),
          Math.round(((left + rw) / w) * 1000),
        ],
      });
    }
  }
  return out;
}

/** Slice native image into 6 ~10%-overlapping crops, longest edge <= 1024, JPEG q85. */
export async function sliceImageToReg6(
  imagePayload: string,
  options: { overlapFrac?: number; maxDim?: number; jpegQuality?: number; preRotatedBuffer?: Buffer } = {},
): Promise<Reg6Slice[]> {
  const normalized = options.preRotatedBuffer
    ? options.preRotatedBuffer
    : await sharp(decodeImageBase64(imagePayload)).rotate().toBuffer();
  const meta = await sharp(normalized).metadata();
  const width = meta.width || 0;
  const height = meta.height || 0;
  if (!width || !height) throw new Error('Unable to read image dimensions');

  const maxDim = options.maxDim ?? REG6_DEFAULT_MAX_DIM;
  const quality = options.jpegQuality ?? REG6_DEFAULT_JPEG_QUALITY;
  const rects = computeReg6Grid(width, height, options.overlapFrac ?? REG6_DEFAULT_OVERLAP_FRAC);

  return Promise.all(
    rects.map(async (rect) => {
      const tileBuf = await sharp(normalized)
        .extract({ left: rect.left, top: rect.top, width: rect.width, height: rect.height })
        .resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality })
        .toBuffer();
      return {
        region: rect.region,
        box2d: rect.box2d,
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        jpegBase64: tileBuf.toString('base64'),
      };
    }),
  );
}

/** Detect degenerate repetition in streamed model text. */
export function detectReg6Loop(text: string): boolean {
  if (!text) return false;
  // 1) Repeating quoted item name >= 4 times consecutively.
  const names = [...text.matchAll(/"n"\s*:\s*"([^"]{2,80})"/g)].map((m) =>
    m[1].trim().toLowerCase(),
  );
  if (names.length >= 4) {
    let run = 1;
    for (let i = 1; i < names.length; i += 1) {
      if (names[i] === names[i - 1]) {
        run += 1;
        if (run >= 4) return true;
      } else {
        run = 1;
      }
    }
  }
  // 2) Buffer > 6000 chars with a repeating 20+ char tail.
  if (text.length > REG6_LOOP_GUARD_MAX_CHARS) {
    const tail = text.slice(-30);
    const earlier = text.slice(0, -30);
    if (tail.trim().length >= 20 && earlier.includes(tail)) return true;
  }
  return false;
}

function clampConfidence(v: unknown, fallback = 0.7): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, Number(n.toFixed(3))));
}

/** Parse full JSON or recover partial valid items when loop-guarded. */
export function sanitizeBox2d(raw: unknown): [number, number, number, number] | null {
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

export function projectTileBoxToFrame(
  localBox: [number, number, number, number],
  regionBox: [number, number, number, number],
): [number, number, number, number] {
  const [ry0, rx0, ry1, rx1] = regionBox;
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;
  const clamp = (n: number) => Math.max(0, Math.min(1000, Math.round(n)));
  const y0 = clamp(ry0 + (localBox[0] / 1000) * rh);
  const x0 = clamp(rx0 + (localBox[1] / 1000) * rw);
  const y1 = clamp(ry0 + (localBox[2] / 1000) * rh);
  const x1 = clamp(rx0 + (localBox[3] / 1000) * rw);
  return [y0, x0, Math.max(y0 + 1, y1), Math.max(x0 + 1, x1)];
}

export function box2dArea(b: [number, number, number, number]): number {
  return Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]) / 1_000_000;
}

function box2dIntersection(
  a: [number, number, number, number],
  b: [number, number, number, number],
): number {
  const y0 = Math.max(a[0], b[0]);
  const x0 = Math.max(a[1], b[1]);
  const y1 = Math.min(a[2], b[2]);
  const x1 = Math.min(a[3], b[3]);
  return Math.max(0, y1 - y0) * Math.max(0, x1 - x0);
}

export function box2dIoU(
  a: [number, number, number, number],
  b: [number, number, number, number],
): number {
  const inter = box2dIntersection(a, b);
  if (inter <= 0) return 0;
  const aa = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const ab = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = aa + ab - inter;
  return union > 0 ? inter / union : 0;
}

export function box2dContainment(
  inner: [number, number, number, number],
  outer: [number, number, number, number],
): number {
  const innerArea = Math.max(0, inner[2] - inner[0]) * Math.max(0, inner[3] - inner[1]);
  if (innerArea <= 0) return 0;
  return box2dIntersection(inner, outer) / innerArea;
}

export function parseReg6Json(text: string, loopGuarded = false): Reg6ParsedResponse {
  const trimmed = String(text || '').trim();
  const tryParse = (s: string): any | null => {
    try { return JSON.parse(s); } catch { return null; }
  };
  let obj = tryParse(trimmed);
  if (!obj) {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) obj = tryParse(trimmed.slice(start, end + 1));
  }
  if (obj && typeof obj === 'object') {
    const items = (Array.isArray(obj.items) ? obj.items : [])
      .map((raw: any) => {
        const n = String(
          typeof raw === 'string' ? raw : (raw?.n ?? raw?.name ?? raw?.label ?? ''),
        ).replace(/\s+/g, ' ').trim();
        if (!n) return null;
        const b = sanitizeBox2d(raw?.b ?? raw?.box_2d);
        const edible = typeof raw?.edible === 'boolean' ? raw.edible : undefined;
        const cat = normalizeReg6Category(raw?.cat ?? raw?.category);
        const details = hasObservedDetailKeys(raw) ? normalizeReg6ObservedDetails(raw) : undefined;
        return {
          n,
          c: clampConfidence(raw?.c ?? raw?.confidence, 0.7),
          ...(b ? { b } : {}),
          ...(edible !== undefined ? { edible } : {}),
          ...(cat ? { cat } : {}),
          ...(details ? { details } : {}),
        };
      })
      .filter(Boolean) as Reg6RawItem[];
    const unreadable = (Array.isArray(obj.unreadable) ? obj.unreadable : [])
      .map((raw: any) => {
        if (!raw || typeof raw !== 'object') return null;
        const b = sanitizeBox2d(raw?.b ?? raw?.box_2d);
        const edible = typeof raw?.edible === 'boolean' ? raw.edible : undefined;
        return {
          r: typeof raw.r === 'string' ? raw.r.trim() : undefined,
          label: typeof raw.label === 'string' ? raw.label.trim() : undefined,
          reason: typeof raw.reason === 'string' ? raw.reason.trim() : 'unreadable',
          ...(b ? { b } : {}),
          ...(edible !== undefined ? { edible } : {}),
        };
      })
      .filter(Boolean) as Array<{ r?: string; label?: string; reason?: string; b?: [number, number, number, number]; edible?: boolean }>;
    return {
      status: typeof obj.status === 'string' ? obj.status : undefined,
      items,
      unreadable,
    };
  }
  const normalizeItem = (raw: any): Reg6RawItem | null => {
    const n = String(
      typeof raw === 'string' ? raw : (raw?.n ?? raw?.name ?? raw?.label ?? ''),
    ).replace(/\s+/g, ' ').trim();
    if (!n) return null;
    const b = sanitizeBox2d(raw?.b ?? raw?.box_2d);
    const edible = typeof raw?.edible === 'boolean' ? raw.edible : undefined;
    const cat = normalizeReg6Category(raw?.cat ?? raw?.category);
    const details = hasObservedDetailKeys(raw) ? normalizeReg6ObservedDetails(raw) : undefined;
    return {
      n,
      c: clampConfidence(raw?.c ?? raw?.confidence, 0.7),
      ...(b ? { b } : {}),
      ...(edible !== undefined ? { edible } : {}),
      ...(cat ? { cat } : {}),
      ...(details ? { details } : {}),
    };
  };
  const itemsKeyIdx = trimmed.indexOf('"items"');
  if (itemsKeyIdx >= 0) {
    const arrayStart = trimmed.indexOf('[', itemsKeyIdx);
    const recovered: Reg6RawItem[] = [];
    if (arrayStart >= 0) {
      let depth = 0;
      let inStr = false;
      let escape = false;
      let objStart = -1;
      for (let i = arrayStart + 1; i < trimmed.length; i += 1) {
        const ch = trimmed[i];
        if (escape) { escape = false; continue; }
        if (inStr) {
          if (ch === '\\') escape = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{') {
          if (depth === 0) objStart = i;
          depth += 1;
        } else if (ch === '}') {
          if (depth > 0) {
            depth -= 1;
            if (depth === 0 && objStart >= 0) {
              const parsedObj = tryParse(trimmed.slice(objStart, i + 1));
              const norm = parsedObj ? normalizeItem(parsedObj) : null;
              if (norm) recovered.push(norm);
              objStart = -1;
            }
          }
        } else if (ch === ']' && depth === 0) {
          break;
        }
      }
    }
    if (recovered.length > 0 || loopGuarded) {
      return { status: loopGuarded ? 'loop_recovered' : 'truncated_recovered', items: recovered, unreadable: [] };
    }
  } else if (loopGuarded) {
    return { status: 'loop_recovered', items: [], unreadable: [] };
  }
  throw new Error('Invalid JSON response from reg_6 provider');
}

async function runSingleStreamCall(args: {
  endpoint: Reg6ProviderEndpoint;
  systemPrompt: string;
  userPrompt: string;
  imageB64: string;
  imageB64s?: string[];
  signal: AbortSignal;
  fetchFn: Reg6FetchFn;
  maxTokens: number;
  enableLoopGuard?: boolean;
  parseMode?: 'items' | 'raw';
  onFirstToken?: (ttftMs: number) => void;
  onItem?: (item: Reg6RawItem) => void;
}): Promise<{
  provider: string;
  model: string;
  ttftMs: number | null;
  totalMs: number;
  loopGuarded: boolean;
  usage: Reg6CallUsage | null;
  parsed: Reg6ParsedResponse;
  text: string;
}> {
  const t0 = Date.now();
  const url = `${args.endpoint.baseUrl}/chat/completions`;
  const body = {
    model: args.endpoint.model,
    max_tokens: args.maxTokens,
    temperature: 0,
    stream: true,
    stream_options: { include_usage: true },
    response_format: { type: 'json_object' },
    thinking: { type: 'disabled' },
    reasoning_effort: 'none',
    messages: [
      { role: 'system', content: args.systemPrompt },
      {
        role: 'user',
        content: [
          { type: 'text', text: args.userPrompt },
          ...((args.imageB64s && args.imageB64s.length > 0 ? args.imageB64s : (args.imageB64 ? [args.imageB64] : [])).map((b64) => ({
            type: 'image_url',
            image_url: { url: `data:image/jpeg;base64,${b64}` },
          }))),
        ],
      },
    ],
  };
  if (!args.imageB64 && (!args.imageB64s || args.imageB64s.length === 0)) {
    // Text-only clinical call: no image payload at all.
    (body as any).messages = [
      { role: 'system', content: args.systemPrompt },
      { role: 'user', content: args.userPrompt },
    ];
  }

  const res = await args.fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${args.endpoint.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: args.signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`${args.endpoint.name} HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }

  const contentType = String(res.headers.get('content-type') || '');
  if (!contentType.includes('text/event-stream') || !res.body) {
    const json = await res.json();
    const content = String(json?.choices?.[0]?.message?.content ?? '');
    const gwMeta = json?.choices?.[0]?.message?.provider_metadata?.gateway ?? json?.provider_metadata?.gateway;
    const resolvedProvider = String(gwMeta?.finalProvider || gwMeta?.routing?.finalProvider || args.endpoint.name);
    const usage = extractReg6Usage(json?.usage, gwMeta, args.endpoint.model);
    const ttftMs = Date.now() - t0;
    args.onFirstToken?.(ttftMs);
    return {
      provider: resolvedProvider,
      model: args.endpoint.model,
      ttftMs,
      totalMs: ttftMs,
      loopGuarded: false,
      usage,
      parsed: args.parseMode === 'raw'
        ? (parseClinicalRankJson(content), { items: [], unreadable: [] })
        : parseReg6Json(content, false),
      text: content,
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = '';
  let content = '';
  let ttftMs: number | null = null;
  let loopGuarded = false;
  let streamedItemCursor = 0;
  let rawUsage: any = null;
  let gatewayMeta: any = null;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const lines = sseBuf.split('\n');
      sseBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let chunk: any;
        try { chunk = JSON.parse(payload); } catch { continue; }
        if (chunk?.usage) rawUsage = chunk.usage;
        const chunkGw = chunk?.choices?.[0]?.delta?.provider_metadata?.gateway;
        if (chunkGw) gatewayMeta = chunkGw;
        const delta = chunk?.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length > 0) {
          if (ttftMs === null) {
            ttftMs = Date.now() - t0;
            args.onFirstToken?.(ttftMs);
          }
          content += delta;
          if (args.onItem && args.parseMode !== 'raw') {
            const extracted = extractIncrementalReg6Items(content, streamedItemCursor);
            streamedItemCursor = extracted.nextIndex;
            for (const it of extracted.items) {
              try { args.onItem(it); } catch { /* non-fatal stream hook */ }
            }
          }
          if (args.enableLoopGuard !== false) {
            if (detectReg6Loop(content)) {
              loopGuarded = true;
              try { await reader.cancel('loop_guard'); } catch { /* ignore */ }
              break;
            }
          } else if (content.length > REG6_RAW_STREAM_MAX_CHARS) {
            loopGuarded = true;
            try { await reader.cancel('raw_max_chars'); } catch { /* ignore */ }
            break;
          }
        }
      }
      if (loopGuarded) break;
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }

  const resolvedProvider = String(gatewayMeta?.finalProvider || gatewayMeta?.routing?.finalProvider || args.endpoint.name);
  const usage = extractReg6Usage(rawUsage, gatewayMeta, args.endpoint.model);
  return {
    provider: resolvedProvider,
    model: args.endpoint.model,
    ttftMs,
    totalMs: Date.now() - t0,
    loopGuarded,
    usage,
    parsed: args.parseMode === 'raw'
      ? (parseClinicalRankJson(content), { items: [], unreadable: [] })
      : parseReg6Json(content, loopGuarded),
    text: content,
  };
}

/**
 * Call Vercel primary with OpenKodo fallback and hedged retry when TTFT exceeds
 * `hedgeTtftMs` (default 6000 ms). The first valid response wins; the loser is aborted.
 */
export async function callReg6ProviderWithHedge(options: {
  systemPrompt: string;
  userPrompt: string;
  imageB64: string;
  imageB64s?: string[];
  env?: NodeJS.ProcessEnv;
  providers?: { primary: Reg6ProviderEndpoint | null; fallback: Reg6ProviderEndpoint | null };
  hedgeTtftMs?: number;
  timeoutMs?: number;
  maxTokens?: number;
  enableLoopGuard?: boolean;
  parseMode?: 'items' | 'raw';
  fetchFn?: Reg6FetchFn;
  onItem?: (item: Reg6RawItem, meta: { provider: string; model: string }) => void;
}): Promise<Reg6CallResult> {
  const { primary, fallback } = options.providers ?? resolveReg6Providers(options.env);
  if (!primary && !fallback) {
    throw new Error('No reg_6 provider configured (missing Vercel and OpenKodo API keys)');
  }
  const fetchFn: Reg6FetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  const hedgeTtftMs = options.hedgeTtftMs ?? REG6_DEFAULT_HEDGE_TTFT_MS;
  const timeoutMs = options.timeoutMs ?? REG6_DEFAULT_TIMEOUT_MS;
  const maxTokens = options.maxTokens ?? REG6_DEFAULT_MAX_TOKENS;

  // Only one provider configured -> simple guarded call.
  if (!primary || !fallback) {
    const only = (primary || fallback)!;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs);
    try {
      const r = await runSingleStreamCall({
        endpoint: only,
        systemPrompt: options.systemPrompt,
        userPrompt: options.userPrompt,
        imageB64: options.imageB64,
        imageB64s: options.imageB64s,
        signal: ac.signal,
        fetchFn,
        maxTokens,
        enableLoopGuard: options.enableLoopGuard,
        parseMode: options.parseMode,
        onItem: options.onItem ? (it) => options.onItem!(it, { provider: only.name, model: only.model }) : undefined,
      });
      return { ...r, hedged: false, fallback: !primary };
    } finally {
      clearTimeout(timer);
    }
  }

  return new Promise<Reg6CallResult>((resolve, reject) => {
    const primaryAc = new AbortController();
    const fallbackAc = new AbortController();
    let settled = false;
    let firstTokenSeen = false;
    let fallbackStarted = false;
    let hedged = false;
    let fallbackReason = false;
    let primaryError: unknown = null;
    let fallbackError: unknown = null;
    let streamingOwner: string | null = null;
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    const emitOwnedItem = (owner: string, model: string, item: Reg6RawItem) => {
      if (settled || !options.onItem) return;
      if (streamingOwner === null) streamingOwner = owner;
      if (streamingOwner !== owner) return;
      options.onItem(item, { provider: owner, model });
    };
    const hardTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      primaryAc.abort(new Error('timeout'));
      fallbackAc.abort(new Error('timeout'));
      reject(new Error(`reg_6 provider timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    const finishOk = (res: Reg6CallResult) => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      clearTimeout(hardTimer);
      if (res.provider === primary.name) fallbackAc.abort(new Error('loser_aborted'));
      else primaryAc.abort(new Error('loser_aborted'));
      resolve(res);
    };

    const maybeFinishErr = () => {
      if (settled) return;
      if (primaryError && fallbackStarted && fallbackError) {
        settled = true;
        if (hedgeTimer) clearTimeout(hedgeTimer);
        clearTimeout(hardTimer);
        reject(new Error(`reg_6 providers failed: primary=${String((primaryError as any)?.message || primaryError)}; fallback=${String((fallbackError as any)?.message || fallbackError)}`));
      }
    };

    const startFallback = (isHedge: boolean) => {
      if (settled || fallbackStarted) return;
      fallbackStarted = true;
      if (isHedge) hedged = true;
      else fallbackReason = true;
      if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
      runSingleStreamCall({
        endpoint: fallback,
        systemPrompt: options.systemPrompt,
        userPrompt: options.userPrompt,
        imageB64: options.imageB64,
        imageB64s: options.imageB64s,
        signal: fallbackAc.signal,
        fetchFn,
        maxTokens,
        enableLoopGuard: options.enableLoopGuard,
        parseMode: options.parseMode,
        onItem: options.onItem ? (it) => emitOwnedItem(fallback.name, fallback.model, it) : undefined,
      }).then(
        (r) => finishOk({ ...r, hedged, fallback: true }),
        (err) => {
          fallbackError = err;
          maybeFinishErr();
        },
      );
    };

    hedgeTimer = setTimeout(() => {
      if (!settled && !firstTokenSeen) startFallback(true);
    }, hedgeTtftMs);

    runSingleStreamCall({
      endpoint: primary,
      systemPrompt: options.systemPrompt,
      userPrompt: options.userPrompt,
      imageB64: options.imageB64,
      signal: primaryAc.signal,
      fetchFn,
      maxTokens,
      enableLoopGuard: options.enableLoopGuard,
      parseMode: options.parseMode,
      onItem: options.onItem ? (it) => emitOwnedItem(primary.name, primary.model, it) : undefined,
      onFirstToken: () => {
        firstTokenSeen = true;
        if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
      },
    }).then(
      (r) => finishOk({ ...r, hedged, fallback: fallbackReason && r.provider !== primary.name }),
      (err) => {
        primaryError = err;
        if (!fallbackStarted) startFallback(false);
        else maybeFinishErr();
      },
    );
  });
}

// Specific-only bilingual synonym groups (matches sessionInventory.ts; NO bare 'bread', 'biscuit', 'ice cream').
const REG6_SYNONYM_GROUPS: string[][] = [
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
  ['fish', 'poisson', 'pescado', 'colin', 'cod', 'cabillaud'],
  ['chicken', 'poulet', 'pollo'],
  ['soup', 'soupe', 'sopa', 'minestrone'],
  ['mayonnaise', 'mayo'],
  ['ketchup', 'tomato sauce', 'sauce tomate'],
  ['mushroom', 'mushrooms', 'champignon', 'champignons'],
  ['pepper', 'peppers', 'poivron', 'poivrons'],
  ['leek', 'leeks', 'poireau', 'poireaux'],
];

const REG6_SYNONYM_MAP = (() => {
  const m = new Map<string, string>();
  for (const g of REG6_SYNONYM_GROUPS) {
    const canon = g[0];
    for (const phrase of g) m.set(normUnicode(phrase), canon);
  }
  return m;
})();

const REG6_SYNONYM_KEYS = [...REG6_SYNONYM_MAP.keys()].sort((a, b) => b.length - a.length);
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const GENERIC_WORDS = new Set([
  'jar', 'jars', 'bagged', 'bag', 'bags', 'bottle', 'bottles', 'pack', 'packs',
  'packet', 'packets', 'package', 'packages', 'packaging', 'frozen', 'of',
  'sliced', 'mini', 'box', 'boxed', 'tub', 'can', 'tin', 'wrapped', 'in', 'the',
]);

export function normUnicode(s: string): string {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function canonicalVisual(s: string): string {
  const n = normUnicode(s);
  if (!n || CJK_RE.test(n)) return n;
  const toks = n.split(' ').filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < toks.length;) {
    let matched: string | null = null;
    for (const key of REG6_SYNONYM_KEYS) {
      const parts = key.split(' ');
      if (i + parts.length > toks.length) continue;
      if (parts.every((p, k) => toks[i + k] === p)) { matched = key; break; }
    }
    if (matched) {
      const c = REG6_SYNONYM_MAP.get(matched) || matched;
      if (!GENERIC_WORDS.has(c) && out[out.length - 1] !== c) out.push(c);
      i += matched.split(' ').length;
    } else {
      const t = toks[i];
      if (!GENERIC_WORDS.has(t) && out[out.length - 1] !== t) out.push(t);
      i += 1;
    }
  }
  return out.join(' ');
}

function itemsMatchForDedupe(a: string, b: string, textHeavy: boolean): boolean {
  const na = normUnicode(a);
  const nb = normUnicode(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (textHeavy || CJK_RE.test(na) || CJK_RE.test(nb)) return false;
  const ca = canonicalVisual(a);
  const cb = canonicalVisual(b);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  const pa = ` ${ca} `;
  const pb = ` ${cb} `;
  if (ca.length >= 4 && cb.length >= 4 && (pa.includes(pb) || pb.includes(pa))) return true;
  const sa = new Set(ca.split(' ').filter((w) => w.length >= 2));
  const sb = new Set(cb.split(' ').filter((w) => w.length >= 2));
  if (!sa.size || !sb.size) return false;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter += 1;
  return inter / (sa.size + sb.size - inter) >= 0.55;
}

export interface Reg6DedupeCandidate extends Reg6DetectedItem {
  fromWhole?: boolean;
  hasTightBox?: boolean;
}

const GENERIC_SINGLE_WORDS = new Set([
  'food', 'snack', 'snacks', 'product', 'item', 'package', 'bag', 'box', 'jar', 'bottle', 'can', 'logo', 'label',
]);

const VAGUE_LABEL_PHRASING_RE = /\b(with\s+[a-z0-9/]+\s+graphic|graphic|partially\s+visible|partly\s+visible|behind\s+\w+|in\s+clear\s+plastic|clear\s+plastic|unidentif\w*|unknown\s+\w+|second\s+(bag|pack|item|box)|duplicate)\b/i;
const VAGUE_LABEL_PAREN_RE = /\((second|partial|partially\s+visible|duplicate|behind|blurry|unreadable|unclear)\b/i;
const VAGUE_CONTAINER_RE = /^(a\s+|an\s+|the\s+)?((red|green|blue|orange|yellow|white|black|brown|pink|purple|silver|gold|clear|transparent|small|large|big)\s+)*(packaged\s+)?(snack\s+bag|snack\s+pack|food\s+bag|food\s+package|food\s+item|packaged\s+snack|packaged\s+food|bagged\s+snack|plastic\s+bag|foil\s+bag|pouch|bag|package|wrapper|container)(\s*\([^)]*\)|\s+with\b.*)?$/i;
const GENERIC_BEVERAGE_CONTAINER_RE = /^(a\s+|an\s+|the\s+)?((red|green|blue|orange|yellow|white|black|brown|pink|purple|silver|gold|clear|transparent|dark|light|small|large|big|tall|short|canned|bottled|packaged|opened|open|empty|full|unlabelled|unlabeled)\s+)*(?:(beverage|drink|soda|soft\s+drink|cola|juice|liquid)(?:\s+(can|bottle|jar|box|bag|pouch|pack|package|cup|glass|carton|tin|container|food|snack|item|product))?|(can|bottle|jar|box|bag|pouch|pack|package|cup|glass|carton|tin|container|food|snack|item|product))(\s+(in|inside|with)\s+(a\s+)?[a-z0-9\s-]+)?$/i;

function isVagueDescriptiveName(label: string): boolean {
  const trimmed = String(label || '').replace(/\s+/g, ' ').trim();
  const norm = normUnicode(trimmed);
  if (!norm) return true;
  if (GENERIC_SINGLE_WORDS.has(norm)) return true;
  if (VAGUE_LABEL_PHRASING_RE.test(trimmed)) return true;
  if (VAGUE_LABEL_PAREN_RE.test(trimmed)) return true;
  if (VAGUE_CONTAINER_RE.test(trimmed)) return true;
  if (GENERIC_BEVERAGE_CONTAINER_RE.test(trimmed)) return true;
  return false;
}

function pickBetterName(existing: string, incoming: string): string {
  const eNorm = normUnicode(existing);
  const iNorm = normUnicode(incoming);
  if (!eNorm) return incoming;
  if (!iNorm) return existing;
  const eVague = isVagueDescriptiveName(existing);
  const iVague = isVagueDescriptiveName(incoming);
  if (eVague && !iVague) return incoming;
  if (!eVague && iVague) return existing;
  const eSecond = /\((second|partial|duplicate)\b/i.test(existing);
  const iSecond = /\((second|partial|duplicate)\b/i.test(incoming);
  if (eSecond && !iSecond) return incoming;
  if (!eSecond && iSecond) return existing;
  return incoming.length > existing.length ? incoming : existing;
}

/**
 * Dedupe items across overlapping reg_6 borders AND suppress close-up partial
 * tile crops contained inside a large whole-frame item.
 */
// #998 PR 3: exclusion lists removed — positive food contract enforced instead.

export function dedupeReg6Items(items: Reg6DedupeCandidate[], textHeavy = false): Reg6DetectedItem[] {
  // Process whole-frame detections first so large single products anchor containment suppression.
  const ordered = [...items].sort((a, b) => Number(Boolean(b.fromWhole)) - Number(Boolean(a.fromWhole)));
  const kept: Reg6DedupeCandidate[] = [];

  for (const it of ordered) {
    const cleanName = String(it.name || '').replace(/\s+/g, ' ').trim();
    if (!cleanName || !normUnicode(cleanName)) continue;
    const itBox = it.box_2d ? sanitizeBox2d(it.box_2d) : null;
    const itHasTight = Boolean(it.hasTightBox ?? (itBox && box2dArea(itBox) < 0.92));

    let matchIdx = -1;
    // 1) Close-up single-item containment suppression: if a tile item sits inside a large whole-frame item.
    if (!textHeavy && !it.fromWhole && itBox) {
      matchIdx = kept.findIndex((k) =>
        Boolean(k.fromWhole)
        && Boolean(k.box_2d)
        && box2dArea(k.box_2d!) >= 0.12
        && box2dContainment(itBox, k.box_2d!) >= 0.55,
      );
    }
    // 2) Semantic match.
    if (matchIdx < 0) {
      matchIdx = kept.findIndex((k) => itemsMatchForDedupe(k.name, cleanName, textHeavy));
    }
    // 3) Spatial IoU match for overlapping boxes (non-text-heavy scenes).
    if (matchIdx < 0 && !textHeavy && itBox && itHasTight) {
      matchIdx = kept.findIndex((k) =>
        Boolean(k.box_2d)
        && Boolean(k.hasTightBox)
        && box2dIoU(k.box_2d!, itBox) >= 0.45,
      );
    }

    if (matchIdx < 0) {
      // #998 PR 4: unmatched tile-only items MUST have a tight box (area <= 0.60).
      if (!it.fromWhole && it.source !== 'whole') {
        const isWholeExplicit = it.fromWhole === undefined && it.source === undefined && it.region === 'whole';
        if (!isWholeExplicit && (it.fromWhole === false || it.source === 'tile' || (it.region && it.region !== 'whole'))) {
          if (!itBox || !itHasTight || box2dArea(itBox) > 0.60) continue;
        }
      }
      kept.push({
        name: cleanName,
        confidence: clampConfidence(it.confidence, 0.7),
        region: it.region,
        frame_id: it.frame_id,
        ...(itBox ? { box_2d: itBox } : {}),
        ...(it.edible !== undefined ? { edible: it.edible } : {}),
        ...(it.category ? { category: it.category } : {}),
        ...(it.details ? { details: normalizeReg6ObservedDetails(it.details) } : {}),
        source: it.fromWhole || it.source === 'whole' || it.region === 'whole' ? 'whole' : 'tile',
        fromWhole: Boolean(it.fromWhole),
        hasTightBox: itHasTight,
      });
    } else {
      const target = kept[matchIdx];
      const mergedDetails = mergeReg6ObservedDetails(target.details, it.details);
      if (mergedDetails) target.details = mergedDetails;
      const nextName = pickBetterName(target.name, cleanName);
      if (nextName !== target.name) {
        target.name = nextName;
        if (!target.fromWhole) target.region = it.region;
      }
      if (it.confidence > target.confidence) {
        target.confidence = clampConfidence(it.confidence, target.confidence);
      }
      // Keep the whole-frame box for large close-up objects; otherwise prefer tighter non-fallback boxes.
      if (!target.fromWhole && itBox && itHasTight) {
        if (!target.hasTightBox || !target.box_2d) {
          target.box_2d = itBox;
          target.hasTightBox = true;
        }
      }
    }
  }

  return kept.map((k) => ({
    name: k.name,
    confidence: k.confidence,
    region: k.region,
    frame_id: k.frame_id,
    ...(k.box_2d ? { box_2d: k.box_2d } : {}),
    ...(k.edible !== undefined ? { edible: k.edible } : {}),
    ...(k.category ? { category: k.category } : {}),
    ...(k.source ? { source: k.source } : {}),
    ...(k.details ? { details: k.details } : {}),
  }));
}

export interface Reg6RawItem {
  n: string;
  c: number;
  b?: [number, number, number, number];
  edible?: boolean;
  cat?: Reg6FoodCategory;
  details?: Reg6ObservedDetails;
}

function normalizeRawReg6Item(raw: any): Reg6RawItem | null {
  const n = String(
    typeof raw === 'string' ? raw : (raw?.n ?? raw?.name ?? raw?.label ?? ''),
  ).replace(/\s+/g, ' ').trim();
  if (!n) return null;
  const b = sanitizeBox2d(raw?.b ?? raw?.box_2d);
  const edible = typeof raw?.edible === 'boolean' ? raw.edible : undefined;
  const cat = normalizeReg6Category(raw?.cat ?? raw?.category);
  const details = hasObservedDetailKeys(raw) ? normalizeReg6ObservedDetails(raw) : undefined;
  return {
    n,
    c: clampConfidence(raw?.c ?? raw?.confidence, 0.7),
    ...(b ? { b } : {}),
    ...(edible !== undefined ? { edible } : {}),
    ...(cat ? { cat } : {}),
    ...(details ? { details } : {}),
  };
}

/**
 * #998 PR 4: Incrementally extract newly closed JSON item objects from a
 * streaming `"items": [` array without waiting for the rest of the response.
 */
export function extractIncrementalReg6Items(
  content: string,
  fromIndex = 0,
): { items: Reg6RawItem[]; nextIndex: number } {
  const items: Reg6RawItem[] = [];
  let start = fromIndex;
  if (start <= 0) {
    const itemsKeyIdx = content.indexOf('"items"');
    if (itemsKeyIdx < 0) return { items, nextIndex: 0 };
    const arrayStart = content.indexOf('[', itemsKeyIdx);
    if (arrayStart < 0) return { items, nextIndex: 0 };
    start = arrayStart + 1;
  }
  let depth = 0;
  let inStr = false;
  let escape = false;
  let objStart = -1;
  let nextIndex = start;
  for (let i = start; i < content.length; i += 1) {
    const ch = content[i];
    if (escape) { escape = false; continue; }
    if (inStr) {
      if (ch === '\\') escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && objStart >= 0) {
          const slice = content.slice(objStart, i + 1);
          try {
            const parsed = JSON.parse(slice);
            const norm = parsed ? normalizeRawReg6Item(parsed) : null;
            if (norm) items.push(norm);
          } catch { /* skip malformed object */ }
          objStart = -1;
          nextIndex = i + 1;
        }
      }
    } else if (ch === ']' && depth === 0) {
      nextIndex = i;
      break;
    }
  }
  return { items, nextIndex };
}

export interface Reg6ScanProgressEvent {
  stage: 'whole' | 'region';
  region: string;
  model: string;
  provider: string;
  items: Reg6DetectedItem[];
  incremental?: boolean;
}

/**
 * Execute the single `reg_6` route on one frame: 1 whole-frame pass + 6
 * parallel overlapping tiles. Running `whole` in parallel gives fast coarse
 * boxes (~1 s), anchors close-up single-product containment dedupe, and resets
 * the client's idle watchdog via `onProgress`.
 */
export async function runLiveCompareReg6Scan(args: {
  imagePayload?: string;
  imageBuffer?: Buffer;
  frameId: string;
  triggerReason?: string;
  env?: NodeJS.ProcessEnv;
  providers?: { primary: Reg6ProviderEndpoint | null; fallback: Reg6ProviderEndpoint | null };
  hedgeTtftMs?: number;
  timeoutMs?: number;
  tilesDelayMs?: number;
  fetchFn?: Reg6FetchFn;
  onProgress?: (ev: Reg6ScanProgressEvent) => void;
  onCallEvent?: (ev: Reg6CallTelemetryEvent) => void;
}): Promise<Reg6ScanResult> {
  const t0 = Date.now();
  const input = args.imageBuffer && args.imageBuffer.length > 0
    ? args.imageBuffer
    : decodeImageBase64(args.imagePayload || '');
  // Decode & EXIF-rotate ONCE, then launch the fast whole-frame predetection
  // immediately without waiting for the 6 high-res tile encodes.
  const rotatedBuf = await sharp(input).rotate().toBuffer();

  const rawItems: Reg6DedupeCandidate[] = [];
  const unreadable: Reg6UnreadableItem[] = [];
  const perRegion: Reg6RegionMeta[] = [];
  const providersUsed = new Set<string>();
  const modelsUsed = new Set<string>();
  let hedgedCount = 0;
  let fallbackCount = 0;
  let loopGuardedCount = 0;
  let denseTextRegions = 0;

  const runJob = async (job: {
    stage: 'whole' | 'region';
    region: string;
    box2d: [number, number, number, number];
    jpegBase64: string;
  }) => {
    const rt0 = Date.now();
    const callId = `${args.frameId}_${job.region}`;
    const trig = String(args.triggerReason || 'auto');
    const emittedWholeNames = new Set<string>();
    try {
      args.onCallEvent?.({
        callId,
        role: 'vision',
        region: job.region,
        triggerReason: trig,
        provider: args.providers?.primary?.name || 'vercel',
        model: args.providers?.primary?.model || REG6_DEFAULT_PRIMARY_MODEL,
        state: 'running',
        startedAtMs: rt0,
        ttftMs: null,
        totalMs: null,
        usage: null,
      });
    } catch { /* non-fatal */ }
    try {
      const res = await callReg6ProviderWithHedge({
        systemPrompt: REG6_IDENTIFY_PROMPT,
        userPrompt: job.stage === 'whole'
          ? 'List every distinct edible food/drink/dish visible in this FULL frame with tight box_2d [ymin,xmin,ymax,xmax]. If one single product fills the frame, return it once. Return ONLY valid JSON.'
          : 'List every distinct edible food/drink/dish item in this region (including small/distant legible text) with box_2d [ymin,xmin,ymax,xmax]. Return ONLY valid JSON.',
        imageB64: job.jpegBase64,
        env: args.env,
        providers: args.providers,
        hedgeTtftMs: args.hedgeTtftMs,
        timeoutMs: args.timeoutMs,
        fetchFn: args.fetchFn,
        onItem: job.stage === 'whole' && args.onProgress
          ? (it, meta) => {
              if (it.edible !== true || !it.cat || !it.b) return;
              const dedupeKey = it.n.toLowerCase();
              if (emittedWholeNames.has(dedupeKey)) return;
              emittedWholeNames.add(dedupeKey);
              args.onProgress?.({
                stage: 'whole',
                region: 'whole',
                model: meta.model || REG6_DEFAULT_PRIMARY_MODEL,
                provider: meta.provider,
                incremental: true,
                items: [{
                  name: it.n,
                  confidence: it.c,
                  region: 'whole',
                  frame_id: args.frameId,
                  box_2d: it.b,
                  edible: true,
                  category: it.cat,
                  ...(it.details ? { details: it.details } : {}),
                }],
              });
            }
          : undefined,
      });
      providersUsed.add(res.provider);
      if (res.model) modelsUsed.add(res.model);
      if (res.hedged) hedgedCount += 1;
      if (res.fallback) fallbackCount += 1;
      if (res.loopGuarded) loopGuardedCount += 1;
      try {
        args.onCallEvent?.({
          callId,
          role: 'vision',
          region: job.region,
          triggerReason: trig,
          provider: res.provider,
          model: res.model || REG6_DEFAULT_PRIMARY_MODEL,
          state: res.loopGuarded ? 'loop_guarded' : 'ok',
          startedAtMs: rt0,
          finishedAtMs: Date.now(),
          ttftMs: res.ttftMs,
          totalMs: res.totalMs,
          usage: res.usage ?? null,
        });
      } catch { /* non-fatal */ }
      if (res.parsed.items.length >= 8) denseTextRegions += 1;

      const jobItems: Reg6DedupeCandidate[] = [];
      for (const it of res.parsed.items) {
        // #998 PR 3 positive food contract: edible === true, closed category, tight box required. No tile-box fallback.
        if (it.edible !== true || !it.cat || !it.b) continue;
        const projectedBox = job.stage === 'whole' ? it.b : projectTileBoxToFrame(it.b, job.box2d);
        jobItems.push({
          name: it.n,
          confidence: it.c,
          region: job.region,
          frame_id: args.frameId,
          box_2d: projectedBox,
          edible: true,
          category: it.cat,
          ...(it.details ? { details: it.details } : {}),
          source: job.stage === 'whole' ? 'whole' : 'tile',
          fromWhole: job.stage === 'whole',
          hasTightBox: true,
        });
      }
      rawItems.push(...jobItems);

      for (const u of res.parsed.unreadable) {
        // #998 PR 3: unreadable items MUST carry their own tight box (<= 25% of full frame) and must not be marked non-edible. No tile-box fallback.
        if (!u.b || u.edible === false) continue;
        const projectedUnrBox = job.stage === 'whole' ? u.b : projectTileBoxToFrame(u.b, job.box2d);
        if (box2dArea(projectedUnrBox) > REG6_MAX_UNCLEAR_AREA) continue;
        unreadable.push({
          region: job.region,
          reason: u.reason || 'unreadable',
          label: u.label || u.r,
          box_2d: projectedUnrBox,
        });
      }
      perRegion.push({
        region: job.region,
        provider: res.provider,
        ttftMs: res.ttftMs,
        totalMs: res.totalMs,
        hedged: res.hedged,
        fallback: res.fallback,
        loopGuarded: res.loopGuarded,
        itemCount: res.parsed.items.length,
      });
      try {
        const filteredProgressItems = jobItems
          .filter((it) => job.stage !== 'whole' || !emittedWholeNames.has(it.name.toLowerCase()))
          .map((it) => ({
            name: it.name,
            confidence: it.confidence,
            region: it.region,
            frame_id: it.frame_id,
            box_2d: it.box_2d,
            ...(it.edible !== undefined ? { edible: it.edible } : {}),
            ...(it.category ? { category: it.category } : {}),
            ...(it.details ? { details: it.details } : {}),
          }));
        if (filteredProgressItems.length > 0 || job.stage !== 'whole') {
          args.onProgress?.({
            stage: job.stage,
            region: job.region,
            model: res.model || REG6_DEFAULT_PRIMARY_MODEL,
            provider: res.provider,
            items: filteredProgressItems,
          });
        }
      } catch { /* non-fatal progress hook */ }
    } catch (err: any) {
      try {
        args.onCallEvent?.({
          callId,
          role: 'vision',
          region: job.region,
          triggerReason: trig,
          provider: 'none',
          model: REG6_DEFAULT_PRIMARY_MODEL,
          state: classifyReg6CallErrorState(err),
          startedAtMs: rt0,
          finishedAtMs: Date.now(),
          ttftMs: null,
          totalMs: Date.now() - rt0,
          usage: null,
          error: String(err?.message || err).slice(0, 160),
        });
      } catch { /* non-fatal */ }
      perRegion.push({
        region: job.region,
        provider: 'none',
        ttftMs: null,
        totalMs: Date.now() - rt0,
        hedged: false,
        fallback: false,
        loopGuarded: false,
        itemCount: 0,
        error: String(err?.message || err),
      });
    }
  };

  const wholeTask = sharp(rotatedBuf)
    .resize({ width: REG6_WHOLE_FAST_DIM, height: REG6_WHOLE_FAST_DIM, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: REG6_WHOLE_FAST_QUALITY })
    .toBuffer()
    .then((wholeBuf) =>
      runJob({
        stage: 'whole',
        region: 'whole',
        box2d: [0, 0, 1000, 1000],
        jpegBase64: wholeBuf.toString('base64'),
      }),
    );

  const tilesDelayMs = typeof args.tilesDelayMs === 'number'
    ? Math.max(0, args.tilesDelayMs)
    : (args.fetchFn ? 0 : REG6_TILES_HEADSTART_MS);
  let regionCount = 0;
  const tilesTask = sliceImageToReg6(args.imagePayload || '', { preRotatedBuffer: rotatedBuf })
    .then(async (slices) => {
      regionCount = slices.length;
      if (tilesDelayMs > 0) {
        await Promise.race([
          wholeTask,
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, tilesDelayMs);
            timer.unref?.();
          }),
        ]);
      }
      return Promise.all(
        slices.map((sl) =>
          runJob({
            stage: 'region',
            region: sl.region,
            box2d: sl.box2d,
            jpegBase64: sl.jpegBase64,
          }),
        ),
      );
    });

  await Promise.all([wholeTask, tilesTask]);

  const items = dedupeReg6Items(rawItems, denseTextRegions >= 2);
  // #998 PR 4/5: when whole-frame identifies 1 dominant close-up foreground food item (area >= 0.25),
  // drop cropped-tile unreadable entries (bokeh closet/background clutter); keep whole-frame unreadable.
  const wholeItems = rawItems.filter((it) => it.fromWhole && it.box_2d);
  const isSingleHeroCloseUp = wholeItems.length === 1 && box2dArea(wholeItems[0].box_2d!) >= 0.25;
  const filteredUnreadable = isSingleHeroCloseUp
    ? unreadable.filter((u) => u.region === 'whole')
    : unreadable;
  const winningModel = [...modelsUsed][0] || REG6_DEFAULT_PRIMARY_MODEL;
  return {
    frame_id: args.frameId,
    route: 'reg_6',
    items,
    unreadable: filteredUnreadable,
    meta: {
      latencyMs: Date.now() - t0,
      regionCount,
      model: winningModel,
      providersUsed: [...providersUsed],
      hedgedCount,
      fallbackCount,
      loopGuardedCount,
      perRegion: perRegion.sort((a, b) => a.region.localeCompare(b.region)),
    },
  };
}

/** Tap-to-identify: crop native-res box centered on (tapX, tapY), make ONE provider call. */
export async function runLiveCompareTapIdentify(args: {
  imagePayload?: string;
  imageBuffer?: Buffer;
  tapX: number;
  tapY: number;
  frameId: string;
  preCropped?: boolean;
  cropFraction?: number;
  env?: NodeJS.ProcessEnv;
  providers?: { primary: Reg6ProviderEndpoint | null; fallback: Reg6ProviderEndpoint | null };
  hedgeTtftMs?: number;
  timeoutMs?: number;
  fetchFn?: Reg6FetchFn;
}): Promise<Reg6TapIdentifyResult> {
  const t0 = Date.now();
  const tx = Number(args.tapX);
  const ty = Number(args.tapY);
  if (!Number.isFinite(tx) || !Number.isFinite(ty) || tx < 0 || tx > 1 || ty < 0 || ty > 1) {
    throw new Error('tapX and tapY must be normalized numbers in [0, 1]');
  }
  const input = args.imageBuffer && args.imageBuffer.length > 0
    ? args.imageBuffer
    : decodeImageBase64(args.imagePayload || '');
  const rotated = await sharp(input).rotate().toBuffer({ resolveWithObject: true });
  const w = rotated.info.width;
  const h = rotated.info.height;
  let left = 0;
  let top = 0;
  let cropW = w;
  let cropH = h;
  if (!args.preCropped) {
    const frac = Math.max(0.1, Math.min(1, args.cropFraction ?? 0.35));
    cropW = Math.max(16, Math.round(w * frac));
    cropH = Math.max(16, Math.round(h * frac));
    left = Math.max(0, Math.min(w - cropW, Math.round(tx * w - cropW / 2)));
    top = Math.max(0, Math.min(h - cropH, Math.round(ty * h - cropH / 2)));
  }

  const cropPipeline = args.preCropped
    ? sharp(rotated.data)
    : sharp(rotated.data).extract({ left, top, width: cropW, height: cropH });
  const cropBuf = await cropPipeline
    .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: REG6_DEFAULT_JPEG_QUALITY })
    .toBuffer();

  const imagesForCall: string[] = [];
  if (!args.preCropped) {
    // Image 1: full frame <= 1280px with SVG target circle & crosshair marking actual tap point.
    const fullResized = await sharp(rotated.data)
      .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .toBuffer({ resolveWithObject: true });
    const fw = Math.max(1, fullResized.info.width);
    const fh = Math.max(1, fullResized.info.height);
    const mx = Math.round(tx * fw);
    const my = Math.round(ty * fh);
    const radius = Math.max(18, Math.round(Math.min(fw, fh) * 0.06));
    const markerSvg = `<svg width="${fw}" height="${fh}" xmlns="http://www.w3.org/2000/svg">
      <circle cx="${mx}" cy="${my}" r="${radius}" fill="none" stroke="#ffffff" stroke-width="5" stroke-opacity="0.95"/>
      <circle cx="${mx}" cy="${my}" r="${radius}" fill="none" stroke="#ef4444" stroke-width="3"/>
      <line x1="${mx - radius - 8}" y1="${my}" x2="${mx - 6}" y2="${my}" stroke="#ef4444" stroke-width="3"/>
      <line x1="${mx + 6}" y1="${my}" x2="${mx + radius + 8}" y2="${my}" stroke="#ef4444" stroke-width="3"/>
      <line x1="${mx}" y1="${my - radius - 8}" x2="${mx}" y2="${my - 6}" stroke="#ef4444" stroke-width="3"/>
      <line x1="${mx}" y1="${my + 6}" x2="${mx}" y2="${my + radius + 8}" stroke="#ef4444" stroke-width="3"/>
    </svg>`;
    const markedBuf = await sharp(fullResized.data)
      .composite([{ input: Buffer.from(markerSvg), left: 0, top: 0 }])
      .jpeg({ quality: REG6_DEFAULT_JPEG_QUALITY })
      .toBuffer();
    imagesForCall.push(markedBuf.toString('base64'));
  }
  imagesForCall.push(cropBuf.toString('base64'));

  const cropBox2d: [number, number, number, number] = args.preCropped
    ? [0, 0, 1000, 1000]
    : [
      Math.round((top / h) * 1000),
      Math.round((left / w) * 1000),
      Math.round(((top + cropH) / h) * 1000),
      Math.round(((left + cropW) / w) * 1000),
    ];

  const call = await callReg6ProviderWithHedge({
    systemPrompt: REG6_TAP_IDENTIFY_PROMPT,
    userPrompt: args.preCropped
      ? 'Identify the edible food, drink, or dish in this crop. Return ONLY valid JSON with edible, cat, n, c.'
      : 'Image 1 marks the tapped object with a target circle in the full scene. Image 2 is a zoomed crop of that tap. Identify the edible food, drink, or dish at the target mark. Return ONLY valid JSON with edible, cat, n, c.',
    imageB64: cropBuf.toString('base64'),
    imageB64s: imagesForCall,
    env: args.env,
    providers: args.providers,
    hedgeTtftMs: args.hedgeTtftMs,
    timeoutMs: args.timeoutMs,
    fetchFn: args.fetchFn,
  });

  const candidates: Reg6DetectedItem[] = call.parsed.items
    .filter((it) => it.edible !== false)
    .map((it) => ({
      name: it.n,
      confidence: it.c,
      region: 'tap',
      frame_id: args.frameId,
      box_2d: cropBox2d,
      ...(it.edible !== undefined ? { edible: it.edible } : {}),
      ...(it.cat ? { category: it.cat } : {}),
    }));
  const qualified = candidates.filter(
    (c) => (c.edible === true || c.edible === undefined) && c.confidence >= TAP_IDENTIFY_MIN_CONFIDENCE,
  );
  const topCandidate = qualified[0] || null;
  const lowConfidence = topCandidate === null;

  return {
    frame_id: args.frameId,
    item: topCandidate,
    candidates,
    lowConfidence,
    suggestNameIt: lowConfidence,
    meta: {
      latencyMs: Date.now() - t0,
      provider: call.provider,
      model: call.model,
      ttftMs: call.ttftMs,
      hedged: call.hedged,
      fallback: call.fallback,
      loopGuarded: call.loopGuarded,
      usage: call.usage ?? null,
      cropBox2d,
    },
  };
}

function normalizeClinicalLevel(raw: any): Reg6ClinicalRankedItem['level'] {
  const v = String(raw || '').toLowerCase();
  return v === 'good' || v === 'warning' || v === 'alert' ? v : 'neutral';
}

function parseClinicalRankJson(raw: string): any {
  let text = String(raw || '').trim();
  if (!text) throw new Error('Empty clinical rank response');
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error('Invalid JSON response from reg_6 clinical ranker');
  }
}

/**
 * #974 Step 2 — fast text-only clinical nutrition & ranking pass on reg_6.
 *
 * Reuses Compare Pass 2 instructions + patient target/personalization context,
 * makes ONE text-only provider call (zero images, zero external lookups), and
 * normalizes ranked[] to the 10 allowance nutrient keys. Fail-soft: provider
 * or parse errors return degraded:true without throwing so the vision result
 * (reg6_complete) is never lost.
 */
export async function runLiveCompareReg6ClinicalRank(args: {
  items: Reg6DetectedItem[];
  frameId: string;
  triggerReason?: string;
  userProfile?: any;
  foodLogs?: any[] | null;
  dailyNutrientTargets?: Record<string, any> | null;
  biomarkersNeedingImprovement?: any[] | null;
  userMessage?: string;
  todayStr?: string;
  env?: NodeJS.ProcessEnv;
  providers?: { primary: Reg6ProviderEndpoint | null; fallback: Reg6ProviderEndpoint | null };
  hedgeTtftMs?: number;
  timeoutMs?: number;
  fetchFn?: Reg6FetchFn;
  onCallEvent?: (ev: Reg6CallTelemetryEvent) => void;
}): Promise<Reg6ClinicalRankResult> {
  const t0 = Date.now();
  const items = (Array.isArray(args.items) ? args.items : [])
    .map((it) => ({
      name: String(it?.name || '').replace(/\s+/g, ' ').trim(),
      confidence: clampConfidence(it?.confidence, 0.7),
      region: String(it?.region || 'reg_6'),
      frame_id: String(it?.frame_id || args.frameId || ''),
    }))
    .filter((it) => it.name.length > 0);

  if (items.length === 0) {
    return {
      frame_id: args.frameId,
      ranked: [],
      summary: '',
      recommendedId: '',
      meta: {
        latencyMs: 0,
        provider: 'none',
        ttftMs: null,
        hedged: false,
        fallback: false,
        degraded: false,
      },
    };
  }

  const itemModels: LiveCompareItem[] = items.map((it, idx) => ({
    id: `i${idx + 1}`,
    label: it.name,
    box_2d: [0, 0, 1000, 1000],
    sourceImageIndex: 0,
  }));
  const itemById = new Map(itemModels.map((it) => [it.id, it]));
  const idByNormLabel = new Map(itemModels.map((it) => [normUnicode(it.label), it.id]));

  const todayStr = args.todayStr || getCurrentDateInTimezone(args.userProfile?.timezone);
  const nutritionTargetStatus = buildNutritionTargetStatus({
    logs: args.foodLogs,
    targets: pickExplicitTargets(args.dailyNutrientTargets),
    todayStr,
  });
  const rawBiomarkers =
    args.biomarkersNeedingImprovement ?? args.userProfile?.topNutrientsToMonitor;
  const personalization = buildScoutPersonalizationBlock({
    biomarkersNeedingImprovement: Array.isArray(rawBiomarkers) ? rawBiomarkers : [],
  });
  const systemPrompt = withScoutLanguage(foodCompareLivePass2SystemInstruction, args.userProfile?.language)
    + (personalization ? `\n${personalization}` : '')
    + (nutritionTargetStatus ? `\n${nutritionTargetStatus}` : '')
    + '\nAlso include per100:{calories,saturatedFat,sodium,addedSugar,transFat} (kcal, g, mg, g, g per 100g — or per 100ml for drinks), portionG (grams or ml for one pack/can/serving/dish), and form (packaged|drink|plated|menu_line|loose) on each ranked[] entry.'
    + '\nNON-FOOD VETO: If any input item is clearly NOT edible human food or drink (e.g. medicine, antiseptic, cosmetic, toiletry, household cleaner, pet food, utensil), OMIT it from ranked[] and list its id in "nonFoodIds" (e.g. "nonFoodIds":["i3"]). Never fabricate nutrition for a non-food product.'
    + '\nOutput compact minified JSON on a single line (no indentation) and keep short_reason concise (<= 14 words).';

  const runChunk = async (chunkItems: LiveCompareItem[], chunkIdx: number) => {
    const ct0 = Date.now();
    const callId = `${args.frameId}_rank_${chunkIdx}`;
    const trig = String(args.triggerReason || 'rank');
    try {
      args.onCallEvent?.({
        callId,
        role: 'clinical_rank',
        region: `chunk_${chunkIdx + 1}`,
        triggerReason: trig,
        provider: args.providers?.primary?.name || 'vercel',
        model: args.providers?.primary?.model || REG6_DEFAULT_PRIMARY_MODEL,
        state: 'running',
        startedAtMs: ct0,
        ttftMs: null,
        totalMs: null,
        usage: null,
      });
    } catch { /* non-fatal */ }
    const chunkPrompt = buildLiveComparePass2Prompt({
      items: chunkItems.map((it) => ({ id: it.id, label: it.label })),
      userMessage: args.userMessage,
      withVision: false,
    }) + '\nReturn EVERY item above in ranked[] with approxNutrients, per100:{calories,saturatedFat,sodium,addedSugar,transFat}, portionG, form, rank, level, short_reason (except clearly non-food items — omit any non-food item from ranked[] and put its id in nonFoodIds:[]).';
    const call = await callReg6ProviderWithHedge({
      systemPrompt,
      userPrompt: chunkPrompt,
      imageB64: '',
      env: args.env,
      providers: args.providers,
      hedgeTtftMs: args.hedgeTtftMs,
      timeoutMs: args.timeoutMs ?? REG6_CLINICAL_TIMEOUT_MS,
      maxTokens: REG6_CLINICAL_MAX_TOKENS,
      enableLoopGuard: false,
      parseMode: 'raw',
      fetchFn: args.fetchFn,
    });
    try {
      args.onCallEvent?.({
        callId,
        role: 'clinical_rank',
        region: `chunk_${chunkIdx + 1}`,
        triggerReason: trig,
        provider: call.provider,
        model: call.model || REG6_DEFAULT_PRIMARY_MODEL,
        state: call.loopGuarded ? 'loop_guarded' : 'ok',
        startedAtMs: ct0,
        finishedAtMs: Date.now(),
        ttftMs: call.ttftMs,
        totalMs: call.totalMs,
        usage: call.usage ?? null,
      });
    } catch { /* non-fatal */ }
    const parsed = parseClinicalRankJson(String(call.text ?? ''));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.ranked)) {
      throw new Error('Clinical rank response missing ranked[]');
    }
    return { call, parsed };
  };

  const CHUNK_SIZE = 10;
  const chunks: LiveCompareItem[][] = [];
  if (itemModels.length > REG6_CLINICAL_DENSE_THRESHOLD) {
    for (let i = 0; i < itemModels.length; i += CHUNK_SIZE) {
      chunks.push(itemModels.slice(i, i + CHUNK_SIZE));
    }
  } else {
    chunks.push(itemModels);
  }

  const chunkResults = await Promise.allSettled(chunks.map((c, idx) =>
    runChunk(c, idx).catch((err) => {
      try {
        args.onCallEvent?.({
          callId: `${args.frameId}_rank_${idx}`,
          role: 'clinical_rank',
          region: `chunk_${idx + 1}`,
          triggerReason: String(args.triggerReason || 'rank'),
          provider: 'none',
          model: REG6_DEFAULT_PRIMARY_MODEL,
          state: classifyReg6CallErrorState(err),
          startedAtMs: Date.now(),
          finishedAtMs: Date.now(),
          ttftMs: null,
          totalMs: 0,
          usage: null,
          error: String((err as any)?.message || err).slice(0, 160),
        });
      } catch { /* non-fatal */ }
      throw err;
    }),
  ));
  const succeeded = chunkResults
    .filter((r): r is PromiseFulfilledResult<{ call: Reg6CallResult; parsed: any }> => r.status === 'fulfilled')
    .map((r) => r.value);

  if (succeeded.length === 0) {
    const firstErr = chunkResults.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    return {
      frame_id: args.frameId,
      ranked: [],
      summary: '',
      recommendedId: '',
      meta: {
        latencyMs: Date.now() - t0,
        provider: 'none',
        ttftMs: null,
        hedged: false,
        fallback: false,
        degraded: true,
        error: String(firstErr?.reason?.message || firstErr?.reason || 'clinical rank failed'),
      },
    };
  }

  const seenIds = new Set<string>();
  const nonFoodIdSet = new Set<string>();
  const ranked: LiveCompareRanked[] = [];
  const extrasById = new Map<string, {
    per100?: { calories: number; saturatedFat: number; sodium: number; salt: number; addedSugar?: number; transFat?: number };
    portionG?: number;
    form?: FoodForm;
  }>();
  const levelOrder: Record<string, number> = { good: 0, neutral: 1, warning: 2, alert: 3 };
  let summary = '';
  let rawRecommended = '';

  const resolveItemId = (idRaw: unknown, labelRaw?: unknown): string => {
    let id = idRaw != null ? String(idRaw).trim() : '';
    if (itemById.has(id)) return id;
    const label = String(labelRaw ?? idRaw ?? '').trim();
    if (label) {
      const norm = normUnicode(label);
      if (idByNormLabel.has(norm)) return idByNormLabel.get(norm)!;
      const match = itemModels.find((it) => itemsMatchForDedupe(it.label, label, false));
      if (match) return match.id;
    }
    return '';
  };

  for (const { parsed } of succeeded) {
    if (!summary && typeof parsed.summary === 'string' && parsed.summary.trim()) {
      summary = parsed.summary.trim().slice(0, 600);
    }
    if (!rawRecommended) {
      const rr = String(parsed.recommendedId ?? parsed.recommended_id ?? '').trim();
      if (rr) rawRecommended = rr;
    }
    const rawNonFood = Array.isArray(parsed.nonFoodIds)
      ? parsed.nonFoodIds
      : (Array.isArray(parsed.non_food_ids) ? parsed.non_food_ids : []);
    for (const nf of rawNonFood) {
      const nfId = resolveItemId(nf);
      if (nfId) nonFoodIdSet.add(nfId);
    }
    for (const raw of parsed.ranked) {
      if (!raw || typeof raw !== 'object') continue;
      const id = resolveItemId(raw.id, raw.label ?? raw.name);
      if (raw.edible === false) {
        if (id) nonFoodIdSet.add(id);
        continue;
      }
      const rankNum = Number(raw.rank);
      if (!Number.isFinite(rankNum)) continue;
      if (!itemById.has(id) || seenIds.has(id) || nonFoodIdSet.has(id)) continue;
      seenIds.add(id);
      const approxNutrients = normalizeApproxNutrients(
        raw.approxNutrients ?? raw.approx_nutrients ?? raw.nutrients,
      );
      const rawPortion = Number(raw.portionG ?? raw.portion_g ?? raw.weightG ?? raw.weight_g);
      const rawPer100 = raw.per100 && typeof raw.per100 === 'object' ? raw.per100 : null;
      const derived = derivePer100FromApprox({
        per100: rawPer100 ? {
          calories: Number(rawPer100.calories),
          saturatedFat: Number(rawPer100.saturatedFat ?? rawPer100.saturated_fat),
          sodium: Number(rawPer100.sodium),
          ...(rawPer100.salt !== undefined ? { salt: Number(rawPer100.salt) } : {}),
          ...(rawPer100.addedSugar !== undefined || rawPer100.added_sugar !== undefined || rawPer100.sugars !== undefined
            ? { addedSugar: Number(rawPer100.addedSugar ?? rawPer100.added_sugar ?? rawPer100.sugars) }
            : {}),
          ...(rawPer100.transFat !== undefined || rawPer100.trans_fat !== undefined
            ? { transFat: Number(rawPer100.transFat ?? rawPer100.trans_fat) }
            : {}),
        } : null,
        approxNutrients,
        portionG: Number.isFinite(rawPortion) ? rawPortion : null,
      });
      const form = normalizeFoodForm(raw.form, 'packaged');
      const sodiumMg = rawPer100 && Number.isFinite(Number(rawPer100.sodium))
        ? Math.max(0, Math.round(Number(rawPer100.sodium)))
        : Math.max(0, Math.round((approxNutrients.sodium || 0) * (100 / derived.weightG)));
      extrasById.set(id, {
        ...(derived.per100 ? {
          per100: {
            calories: derived.per100.calories,
            saturatedFat: derived.per100.saturatedFat,
            sodium: sodiumMg,
            salt: derived.per100.salt,
            ...(derived.per100.addedSugar !== undefined ? { addedSugar: derived.per100.addedSugar } : {}),
            ...(derived.per100.transFat !== undefined ? { transFat: derived.per100.transFat } : {}),
          },
        } : {}),
        portionG: derived.weightG,
        form,
      });
      ranked.push({
        id,
        rank: Math.max(1, Math.min(99, Math.trunc(rankNum))),
        level: normalizeClinicalLevel(raw.level),
        approxNutrients,
        short_reason: String(raw.short_reason ?? raw.reason ?? '').trim().slice(0, 160),
      });
    }
  }

  const filteredRanked = ranked.filter((r) => !nonFoodIdSet.has(r.id));
  if (chunks.length > 1) {
    filteredRanked.sort((a, b) => (levelOrder[a.level] ?? 1) - (levelOrder[b.level] ?? 1) || a.rank - b.rank);
    filteredRanked.forEach((r, idx) => { r.rank = idx + 1; });
  } else {
    filteredRanked.sort((a, b) => a.rank - b.rank);
  }

  const edibleItemModels = itemModels.filter((it) => !nonFoodIdSet.has(it.id));
  const nonFoodIds = Array.from(nonFoodIdSet);
  const nonFoodLabels = nonFoodIds.map((id) => itemById.get(id)?.label || id).filter(Boolean);

  let recommendedId = itemById.has(rawRecommended) && !nonFoodIdSet.has(rawRecommended)
    ? rawRecommended
    : (() => {
        const byName = idByNormLabel.get(normUnicode(rawRecommended)) || '';
        return byName && !nonFoodIdSet.has(byName) ? byName : '';
      })();
  if (!recommendedId) {
    recommendedId = filteredRanked.find((r) => r.rank === 1)?.id
      || filteredRanked[0]?.id
      || edibleItemModels[0]?.id
      || '';
  }
  const guarded = enforceRealFoodRecommendation(edibleItemModels, filteredRanked, recommendedId);
  const outRanked: Reg6ClinicalRankedItem[] = guarded.ranked.map((r) => {
    const ext = extrasById.get(r.id);
    return {
      id: r.id,
      label: itemById.get(r.id)?.label || r.id,
      rank: r.rank,
      level: normalizeClinicalLevel(r.level),
      approxNutrients: normalizeApproxNutrients(r.approxNutrients),
      ...(ext?.per100 ? { per100: ext.per100 } : {}),
      ...(ext?.portionG ? { portionG: ext.portionG } : {}),
      ...(ext?.form ? { form: ext.form } : {}),
      short_reason: String(r.short_reason || '').trim().slice(0, 160),
    };
  });

  const leadCall = succeeded[0].call;
  return {
    frame_id: args.frameId,
    ranked: outRanked,
    ...(nonFoodIds.length > 0 ? { nonFoodIds, nonFoodLabels } : {}),
    summary,
    recommendedId: guarded.recommendedId,
    meta: {
      latencyMs: Date.now() - t0,
      provider: leadCall.provider,
      model: leadCall.model,
      ttftMs: leadCall.ttftMs,
      hedged: succeeded.some((s) => s.call.hedged),
      fallback: succeeded.some((s) => s.call.fallback),
      degraded: false,
      usage: leadCall.usage ?? null,
    },
  };
}

const REG6_READ_LABEL_SYSTEM_PROMPT = `You read printed nutrition tables from camera frames.
Return ONLY compact valid JSON (no markdown, no explanation):
{"hasLabel":boolean,"productName":string|null,"basis":"per100"|"perServing"|"unknown","servingSizeG":number|null,"netWeightG":number|null,"calories":number|null,"saturatedFatG":number|null,"saltG":number|null,"sodium":number|null,"sodiumUnit":"mg"|"g"|null,"addedSugarG":number|null,"labelBox2d":[ymin,xmin,ymax,xmax]|null}
Rules:
- Set hasLabel=false if no legible nutrition facts table is visible.
- Copy productName/brand verbatim in the original language if legible on the label/pack; otherwise null.
- Read Energy in kcal (if only kJ is printed, convert kJ / 4.184).
- Read Saturated fat in g (saturated / saturates / acides gras saturés / lemak jenuh).
- Read Salt in g directly when printed; otherwise read sodium with sodiumUnit ("mg" or "g").
- Read addedSugarG (added sugars / sugars / sucres / gula in g) when printed.
- Prefer per 100 g / 100 ml column when both per 100 g and per serving appear (set basis="per100").
- Read netWeightG (total pack net weight in g or ml) when printed, distinct from servingSizeG.
- Return labelBox2d normalized 0-1000 around the nutrition table.`;

/**
 * #998 UX-5 — Dedicated nutrition-label OCR endpoint helper (<= 1280px, q85).
 * Converts per-serving values to per-100g when needed and sodium -> salt (g).
 */
export async function runLiveCompareReadLabel(args: {
  imagePayload: string;
  frameId: string;
  env?: NodeJS.ProcessEnv;
  providers?: { primary: Reg6ProviderEndpoint | null; fallback: Reg6ProviderEndpoint | null };
  hedgeTtftMs?: number;
  timeoutMs?: number;
  fetchFn?: Reg6FetchFn;
}): Promise<Reg6ReadLabelResult> {
  const t0 = Date.now();
  const input = decodeImageBase64(args.imagePayload);
  const labelBuf = await sharp(input)
    .rotate()
    .resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: REG6_DEFAULT_JPEG_QUALITY })
    .toBuffer();

  let call: Reg6CallResult;
  try {
    call = await callReg6ProviderWithHedge({
      systemPrompt: REG6_READ_LABEL_SYSTEM_PROMPT,
      userPrompt: 'Read the nutrition facts label in this photo. Return ONLY valid JSON.',
      imageB64: labelBuf.toString('base64'),
      env: args.env,
      providers: args.providers,
      hedgeTtftMs: args.hedgeTtftMs,
      timeoutMs: args.timeoutMs ?? REG6_DEFAULT_TIMEOUT_MS,
      maxTokens: 512,
      enableLoopGuard: false,
      parseMode: 'raw',
      fetchFn: args.fetchFn,
    });
  } catch (err: any) {
    return {
      frame_id: args.frameId,
      hasLabel: false,
      productName: null,
      per100: null,
      netWeightG: null,
      servingSizeG: null,
      rawBasis: 'unknown',
      labelBox2d: null,
      sanityFail: false,
      meta: {
        latencyMs: Date.now() - t0,
        provider: 'none',
        model: REG6_DEFAULT_PRIMARY_MODEL,
        ttftMs: null,
        hedged: false,
        fallback: false,
        error: String(err?.message || err),
      },
    };
  }

  let parsed: any;
  try {
    parsed = parseClinicalRankJson(String(call.text ?? ''));
  } catch (err: any) {
    return {
      frame_id: args.frameId,
      hasLabel: false,
      productName: null,
      per100: null,
      netWeightG: null,
      servingSizeG: null,
      rawBasis: 'unknown',
      labelBox2d: null,
      sanityFail: false,
      meta: {
        latencyMs: Date.now() - t0,
        provider: call.provider,
        model: call.model,
        ttftMs: call.ttftMs,
        hedged: call.hedged,
        fallback: call.fallback,
        error: String(err?.message || err),
      },
    };
  }

  const hasLabel = parsed?.hasLabel === true;
  if (!hasLabel) {
    return {
      frame_id: args.frameId,
      hasLabel: false,
      productName: null,
      per100: null,
      netWeightG: null,
      servingSizeG: null,
      rawBasis: 'unknown',
      labelBox2d: null,
      sanityFail: false,
      meta: {
        latencyMs: Date.now() - t0,
        provider: call.provider,
        model: call.model,
        ttftMs: call.ttftMs,
        hedged: call.hedged,
        fallback: call.fallback,
      },
    };
  }

  const rawBasis: 'per100' | 'perServing' | 'unknown' =
    parsed.basis === 'per100' || parsed.basis === 'perServing' ? parsed.basis : 'unknown';
  const servingSizeG = Number.isFinite(Number(parsed.servingSizeG)) && Number(parsed.servingSizeG) > 0
    ? Math.round(Number(parsed.servingSizeG))
    : null;
  const netWeightG = Number.isFinite(Number(parsed.netWeightG)) && Number(parsed.netWeightG) >= 5 && Number(parsed.netWeightG) <= 5000
    ? Math.round(Number(parsed.netWeightG))
    : null;
  const scale = rawBasis === 'perServing' && servingSizeG ? (100 / servingSizeG) : 1;

  const calRaw = Number(parsed.calories);
  const satRaw = Number(parsed.saturatedFatG);
  const saltDirect = parsed.saltG !== null && parsed.saltG !== undefined && Number.isFinite(Number(parsed.saltG))
    ? Number(parsed.saltG)
    : null;
  const sodRaw = parsed.sodium !== null && parsed.sodium !== undefined && Number.isFinite(Number(parsed.sodium))
    ? Number(parsed.sodium)
    : null;
  let saltVal = 0;
  if (saltDirect !== null) {
    saltVal = Math.max(0, saltDirect * scale);
  } else if (sodRaw !== null) {
    const unit = String(parsed.sodiumUnit || '').toLowerCase();
    saltVal = unit === 'g'
      ? Math.max(0, sodRaw * 2.5 * scale)
      : sodiumMgToSaltG(Math.max(0, sodRaw * scale));
  }

  const sugarRaw = parsed.addedSugarG !== null && parsed.addedSugarG !== undefined && Number.isFinite(Number(parsed.addedSugarG))
    ? Number(parsed.addedSugarG)
    : (parsed.sugarsG !== null && parsed.sugarsG !== undefined && Number.isFinite(Number(parsed.sugarsG)) ? Number(parsed.sugarsG) : null);
  const per100: Per100Values = {
    calories: Number.isFinite(calRaw) ? Math.max(0, Math.round(calRaw * scale * 10) / 10) : 0,
    saturatedFat: Number.isFinite(satRaw) ? Math.max(0, Math.round(satRaw * scale * 100) / 100) : 0,
    salt: Math.round(saltVal * 1000) / 1000,
    ...(sugarRaw !== null ? { addedSugar: Math.max(0, Math.round(sugarRaw * scale * 10) / 10) } : {}),
  };
  const check = sanityCheckPer100(per100);
  const labelBox2d = sanitizeBox2d(parsed.labelBox2d ?? parsed.label_box_2d) || null;
  const productName = typeof parsed.productName === 'string' && parsed.productName.trim()
    ? parsed.productName.trim().slice(0, 120)
    : null;

  return {
    frame_id: args.frameId,
    hasLabel: check.ok,
    productName,
    per100: check.ok ? per100 : null,
    netWeightG,
    servingSizeG,
    rawBasis,
    labelBox2d,
    sanityFail: !check.ok,
    meta: {
      latencyMs: Date.now() - t0,
      provider: call.provider,
      model: call.model,
      ttftMs: call.ttftMs,
      hedged: call.hedged,
      fallback: call.fallback,
      usage: call.usage ?? null,
      ...(check.ok ? {} : { error: check.reason }),
    },
  };
}

export interface Reg6NutritionItemInput {
  id: string;
  label: string;
  category?: string;
  state?: Reg6FoodState | string;
  container?: string;
  productType?: string;
  visibleText?: string;
  brand?: string;
}

export interface Reg6NutritionEstimate {
  id: string;
  per100: {
    calories: number;
    saturatedFat: number;
    sodium: number;
    salt: number;
    addedSugar?: number;
    transFat?: number;
  };
  portionG: number;
  form: FoodForm;
}

export interface Reg6NutritionEstimateResult {
  frame_id: string;
  estimates: Reg6NutritionEstimate[];
  nonFoodIds: string[];
  calls: Reg6CallTelemetryEvent[];
  meta: {
    latencyMs: number;
    chunkCount: number;
    provider: string;
    model: string;
    ttftMs: number | null;
    hedged: boolean;
    fallback: boolean;
    degraded: boolean;
    usage?: Reg6CallUsage | null;
    error?: string;
  };
}

export const REG6_NUTRITION_MAX_TOKENS = 1024;
export const REG6_NUTRITION_TIMEOUT_MS = 12000;

const REG6_NUTRITION_SYSTEM_PROMPT = `You estimate compact nutrition values per 100 g (or per 100 ml for drinks) for the listed items.
Return ONLY minified valid JSON on one line (no markdown, no explanation):
{"items":[{"id":"<exact input id>","per100":{"calories":number,"saturatedFat":number,"sodium":number,"addedSugar":number,"transFat":number},"portionG":number,"form":"packaged|drink|plated|menu_line|loose"}],"nonFoodIds":[]}
Rules:
- Copy every item's exact input "id". Do NOT include approxNutrients, rank, level, short_reason, or summary.
- Use each item's observed fields (state, container, productType, visibleText, brand; ignore "unknown") so per100 matches the actual physical state (e.g. dried vs cooked vs fresh) and product type (not a flavour name alone).
- Units in per100: calories (kcal), saturatedFat (g), sodium (mg), addedSugar (g), transFat (g).
- portionG: return a realistic single eating or recipe serving for the item's form and usage — do NOT default to 100 g (e.g. small pinch/spoonful for dried herbs, spices, or condiments; single can/bottle/glass ml for drinks; single pack/handful for packaged snacks; typical dry portion for dry staples; full dish for plated meals).
- NON-FOOD VETO: if an input item is clearly NOT edible human food or drink (medicine, antiseptic, cosmetic, toiletry, cleaner, pet food, utensil), omit it from items[] and put its exact input id in nonFoodIds[].`;

/**
 * #998 PR 6 — Compact parallel nutrition estimator (chunks of 4-5 items),
 * keyed strictly by session itemId. No rank, level, approxNutrients,
 * short_reason, or summary is requested.
 */
export async function runLiveCompareReg6NutritionEstimate(args: {
  items: Reg6NutritionItemInput[];
  frameId: string;
  triggerReason?: string;
  env?: NodeJS.ProcessEnv;
  providers?: { primary: Reg6ProviderEndpoint | null; fallback: Reg6ProviderEndpoint | null };
  hedgeTtftMs?: number;
  timeoutMs?: number;
  fetchFn?: Reg6FetchFn;
  onCallEvent?: (ev: Reg6CallTelemetryEvent) => void;
}): Promise<Reg6NutritionEstimateResult> {
  const t0 = Date.now();
  const cleanItems = (Array.isArray(args.items) ? args.items : [])
    .map((it) => {
      const d = normalizeReg6ObservedDetails(it);
      return {
        id: String(it?.id || '').trim(),
        label: String(it?.label || '').replace(/\s+/g, ' ').trim(),
        ...(it?.category ? { category: String(it.category).trim() } : {}),
        state: d.state,
        container: d.container,
        productType: d.productType,
        visibleText: d.visibleText,
        brand: d.brand,
      };
    })
    .filter((it) => it.id.length > 0 && it.label.length > 0);

  if (cleanItems.length === 0) {
    return {
      frame_id: args.frameId,
      estimates: [],
      nonFoodIds: [],
      calls: [],
      meta: {
        latencyMs: 0,
        chunkCount: 0,
        provider: 'none',
        model: REG6_DEFAULT_PRIMARY_MODEL,
        ttftMs: null,
        hedged: false,
        fallback: false,
        degraded: false,
      },
    };
  }

  const allowedIds = new Set(cleanItems.map((i) => i.id));
  const chunkSize = cleanItems.length <= 8 ? 4 : 5;
  const chunks: Reg6NutritionItemInput[][] = [];
  for (let i = 0; i < cleanItems.length; i += chunkSize) {
    chunks.push(cleanItems.slice(i, i + chunkSize));
  }

  const trig = String(args.triggerReason || 'nutrition');
  const calls: Reg6CallTelemetryEvent[] = [];

  const runChunk = async (chunk: Reg6NutritionItemInput[], chunkIdx: number) => {
    const ct0 = Date.now();
    const callId = `${args.frameId}_nut_${chunkIdx}`;
    const userPrompt = `Items JSON:\n${JSON.stringify(chunk)}\nReturn ONLY minified JSON with items[] and nonFoodIds[].`;
    try {
      args.onCallEvent?.({
        callId,
        role: 'nutrition',
        region: `${chunk.length} items`,
        triggerReason: trig,
        provider: args.providers?.primary?.name || 'vercel',
        model: args.providers?.primary?.model || REG6_DEFAULT_PRIMARY_MODEL,
        state: 'running',
        startedAtMs: ct0,
        ttftMs: null,
        totalMs: null,
        usage: null,
      });
    } catch { /* non-fatal */ }

    try {
      const call = await callReg6ProviderWithHedge({
        systemPrompt: REG6_NUTRITION_SYSTEM_PROMPT,
        userPrompt,
        imageB64: '',
        env: args.env,
        providers: args.providers,
        hedgeTtftMs: args.hedgeTtftMs,
        timeoutMs: args.timeoutMs ?? REG6_NUTRITION_TIMEOUT_MS,
        maxTokens: REG6_NUTRITION_MAX_TOKENS,
        enableLoopGuard: false,
        parseMode: 'raw',
        fetchFn: args.fetchFn,
      });
      const ev: Reg6CallTelemetryEvent = {
        callId,
        role: 'nutrition',
        region: `${chunk.length} items`,
        triggerReason: trig,
        provider: call.provider,
        model: call.model || REG6_DEFAULT_PRIMARY_MODEL,
        state: call.loopGuarded ? 'loop_guarded' : 'ok',
        startedAtMs: ct0,
        finishedAtMs: Date.now(),
        ttftMs: call.ttftMs,
        totalMs: call.totalMs,
        usage: call.usage ?? null,
      };
      calls.push(ev);
      try { args.onCallEvent?.(ev); } catch { /* non-fatal */ }

      const parsed = parseClinicalRankJson(String(call.text ?? ''));
      const rawArr = Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed?.ranked) ? parsed.ranked : []);
      const rawNonFood = Array.isArray(parsed?.nonFoodIds)
        ? parsed.nonFoodIds
        : (Array.isArray(parsed?.non_food_ids) ? parsed.non_food_ids : []);
      return { call, rawArr, rawNonFood };
    } catch (err: any) {
      const ev: Reg6CallTelemetryEvent = {
        callId,
        role: 'nutrition',
        region: `${chunk.length} items`,
        triggerReason: trig,
        provider: 'none',
        model: REG6_DEFAULT_PRIMARY_MODEL,
        state: classifyReg6CallErrorState(err),
        startedAtMs: ct0,
        finishedAtMs: Date.now(),
        ttftMs: null,
        totalMs: Date.now() - ct0,
        usage: null,
        error: String(err?.message || err).slice(0, 160),
      };
      calls.push(ev);
      try { args.onCallEvent?.(ev); } catch { /* non-fatal */ }
      throw err;
    }
  };

  const settled = await Promise.allSettled(chunks.map((c, idx) => runChunk(c, idx)));
  const succeeded = settled
    .filter((r): r is PromiseFulfilledResult<{ call: Reg6CallResult; rawArr: any[]; rawNonFood: any[] }> => r.status === 'fulfilled')
    .map((r) => r.value);

  if (succeeded.length === 0) {
    const firstErr = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    return {
      frame_id: args.frameId,
      estimates: [],
      nonFoodIds: [],
      calls,
      meta: {
        latencyMs: Date.now() - t0,
        chunkCount: chunks.length,
        provider: 'none',
        model: REG6_DEFAULT_PRIMARY_MODEL,
        ttftMs: null,
        hedged: false,
        fallback: false,
        degraded: true,
        error: String(firstErr?.reason?.message || firstErr?.reason || 'nutrition estimate failed'),
      },
    };
  }

  const nonFoodSet = new Set<string>();
  const estimates: Reg6NutritionEstimate[] = [];
  const seenIds = new Set<string>();

  for (const { rawArr, rawNonFood } of succeeded) {
    for (const nf of rawNonFood) {
      const nfId = String(nf ?? '').trim();
      if (allowedIds.has(nfId)) nonFoodSet.add(nfId);
    }
    for (const raw of rawArr) {
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id ?? '').trim();
      if (!allowedIds.has(id) || seenIds.has(id) || nonFoodSet.has(id)) continue;
      if (raw.edible === false) {
        nonFoodSet.add(id);
        continue;
      }
      const rawPer100 = raw.per100 && typeof raw.per100 === 'object' ? raw.per100 : null;
      const rawPortion = Number(raw.portionG ?? raw.portion_g);
      const derived = derivePer100FromApprox({
        per100: rawPer100 ? {
          calories: Number(rawPer100.calories),
          saturatedFat: Number(rawPer100.saturatedFat ?? rawPer100.saturated_fat),
          ...(rawPer100.sodium !== undefined ? { sodium: Number(rawPer100.sodium) } : {}),
          ...(rawPer100.salt !== undefined ? { salt: Number(rawPer100.salt) } : {}),
          ...(rawPer100.addedSugar !== undefined || rawPer100.added_sugar !== undefined
            ? { addedSugar: Number(rawPer100.addedSugar ?? rawPer100.added_sugar) }
            : {}),
          ...(rawPer100.transFat !== undefined || rawPer100.trans_fat !== undefined
            ? { transFat: Number(rawPer100.transFat ?? rawPer100.trans_fat) }
            : {}),
        } : null,
        portionG: Number.isFinite(rawPortion) ? rawPortion : null,
      });
      if (!derived.per100) continue;
      seenIds.add(id);
      const sodiumMg = rawPer100 && Number.isFinite(Number(rawPer100.sodium))
        ? Math.max(0, Math.round(Number(rawPer100.sodium)))
        : Math.max(0, Math.round(derived.per100.salt * 400));
      estimates.push({
        id,
        per100: {
          calories: derived.per100.calories,
          saturatedFat: derived.per100.saturatedFat,
          sodium: sodiumMg,
          salt: derived.per100.salt,
          ...(derived.per100.addedSugar !== undefined ? { addedSugar: derived.per100.addedSugar } : {}),
          ...(derived.per100.transFat !== undefined ? { transFat: derived.per100.transFat } : {}),
        },
        portionG: derived.weightG,
        form: normalizeFoodForm(raw.form, 'packaged'),
      });
    }
  }

  const lead = succeeded[0].call;
  return {
    frame_id: args.frameId,
    estimates,
    nonFoodIds: [...nonFoodSet],
    calls,
    meta: {
      latencyMs: Date.now() - t0,
      chunkCount: chunks.length,
      provider: lead.provider,
      model: lead.model,
      ttftMs: lead.ttftMs,
      hedged: succeeded.some((s) => s.call.hedged),
      fallback: succeeded.some((s) => s.call.fallback),
      degraded: false,
      usage: lead.usage ?? null,
    },
  };
}

export interface Reg6ItemExplainResult {
  id: string;
  short_reason: string;
  summary: string;
  meta: {
    latencyMs: number;
    provider: string;
    model: string;
    ttftMs: number | null;
    hedged: boolean;
    fallback: boolean;
    degraded: boolean;
    usage?: Reg6CallUsage | null;
    error?: string;
  };
}

/**
 * #998 PR 6 — Lazy single-item explanation loaded only when the detail card opens.
 */
export async function runLiveCompareItemExplain(args: {
  item: {
    id: string;
    label: string;
    per100?: { calories?: number; saturatedFat?: number; salt?: number; addedSugar?: number } | null;
    portionG?: number;
    form?: FoodForm;
  };
  userProfile?: any;
  biomarkersNeedingImprovement?: any[] | null;
  dailyNutrientTargets?: Record<string, any> | null;
  foodLogs?: any[] | null;
  todayStr?: string;
  env?: NodeJS.ProcessEnv;
  providers?: { primary: Reg6ProviderEndpoint | null; fallback: Reg6ProviderEndpoint | null };
  hedgeTtftMs?: number;
  timeoutMs?: number;
  fetchFn?: Reg6FetchFn;
}): Promise<Reg6ItemExplainResult> {
  const t0 = Date.now();
  const todayStr = args.todayStr || getCurrentDateInTimezone(args.userProfile?.timezone);
  const targetStatus = buildNutritionTargetStatus({
    logs: args.foodLogs,
    targets: pickExplicitTargets(args.dailyNutrientTargets),
    todayStr,
  });
  const rawBiomarkers = args.biomarkersNeedingImprovement ?? args.userProfile?.topNutrientsToMonitor;
  const personalization = buildScoutPersonalizationBlock({
    biomarkersNeedingImprovement: Array.isArray(rawBiomarkers) ? rawBiomarkers : [],
  });
  const systemPrompt = withScoutLanguage(
    'You write a concise, practical nutrition note for one food item using the provided user targets. Return ONLY minified JSON: {"short_reason":"<= 14 words","summary":"1 short sentence <= 25 words"}.',
    args.userProfile?.language,
  )
    + (personalization ? `\n${personalization}` : '')
    + (targetStatus ? `\n${targetStatus}` : '');

  try {
    const call = await callReg6ProviderWithHedge({
      systemPrompt,
      userPrompt: JSON.stringify(args.item),
      imageB64: '',
      env: args.env,
      providers: args.providers,
      hedgeTtftMs: args.hedgeTtftMs,
      timeoutMs: args.timeoutMs ?? 8000,
      maxTokens: 160,
      enableLoopGuard: false,
      parseMode: 'raw',
      fetchFn: args.fetchFn,
    });
    const parsed = parseClinicalRankJson(String(call.text ?? ''));
    return {
      id: args.item.id,
      short_reason: String(parsed?.short_reason || '').trim().slice(0, 160),
      summary: String(parsed?.summary || '').trim().slice(0, 240),
      meta: {
        latencyMs: Date.now() - t0,
        provider: call.provider,
        model: call.model,
        ttftMs: call.ttftMs,
        hedged: call.hedged,
        fallback: call.fallback,
        degraded: false,
        usage: call.usage ?? null,
      },
    };
  } catch (err: any) {
    return {
      id: args.item.id,
      short_reason: '',
      summary: '',
      meta: {
        latencyMs: Date.now() - t0,
        provider: 'none',
        model: REG6_DEFAULT_PRIMARY_MODEL,
        ttftMs: null,
        hedged: false,
        fallback: false,
        degraded: true,
        error: String(err?.message || err).slice(0, 160),
      },
    };
  }
}
