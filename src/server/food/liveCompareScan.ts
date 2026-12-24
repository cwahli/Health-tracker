import { buildNutritionTargetStatus, pickExplicitTargets } from '../../utils/nutritionTargetStatus.js';
import { withScoutLanguage } from '../../utils/i18n.js';
import { buildScoutPersonalizationBlock } from '../../../agents/scoutInstructions.js';
import { getCurrentDateInTimezone } from '../domain/healthTrackerDomain.js';
import {
  foodCompareLiveSystemInstruction,
  buildLiveComparePrompt,
  foodCompareLivePass1SystemInstruction,
  buildLiveComparePass1Prompt,
  foodCompareLivePass2SystemInstruction,
  buildLiveComparePass2Prompt,
  foodCompareLiveSinglePassSystemInstruction,
  buildLiveCompareSinglePassPrompt,
} from './liveCompareInstructions.js';
import {
  foodCompareLiveResponseSchema,
  foodCompareLivePass1ResponseSchema,
  foodCompareLivePass2ResponseSchema,
  foodCompareLiveSinglePassResponseSchema,
} from './liveCompareSchema.js';
import {
  LiveCompareItemStreamParser,
  parseStreamEventLine,
  type LiveCompareStreamEvent,
  type Pass1StreamItem,
} from '../../../src/liveCompare/progressiveStream.js';

/**
 * Contract #934 / M0a #935 — fast, output-capped, item-level Compare scan.
 *
 * Pure orchestration: builds the live Mode D instruction (reusing
 * buildNutritionTargetStatus), calls the injected LLM once, then normalizes
 * and caps the response. It performs no network I/O of its own and knows no
 * barcode / Open Food Facts / external catalog path.
 */

// ── 429 daily-quota failover (Contract #934 Option #2) ─────────────────────
//
// The free-tier buckets are per model, and a day's 500 RPD can be gone by
// mid-morning — which turns every shelf pan into a retry against a dead
// bucket. Failover moves the scan to the next bucket, and the exhausted model
// is remembered so the *next* pan does not spend its first attempt on it.
//
// Bucket facts this list encodes (owner's AI Studio table, 2026-12-22):
//   gemini-3.5-flash-lite  15 RPM / 500 RPD
//   gemini-3.1-flash-lite  15 RPM / 500 RPD
//   gemini-2.5-flash-lite  **20 RPD** — deliberately absent: it cannot carry a
//                          hot path, one busy minute would exhaust the day.
//   openkodo/*             only when OPENKODO_API_KEY is configured.
export const OPENKODO_LIVE_COMPARE_PRIMARY = 'openkodo/deepseek-v4.1-flash-1017';
export const OPENKODO_LIVE_COMPARE_FALLBACK = 'openkodo/deepseek-v4.1-flash-1214';
/** Contract #974 M3 — probed OpenKodo `reasoning_effort` field (none|low). */
export const OPENKODO_LIVE_COMPARE_THINKING_EFFORT = 'none';
/** Contract #974 M3 — M2 resolution split: 512px live shelf pan vs 1024px menu stills. */
export { LIVE_COMPARE_SHELF_SCAN_LONG_EDGE, LIVE_COMPARE_MENU_SCAN_LONG_EDGE } from '../../components/LiveCompare/liveCompareHandoff.js';

/**
 * `auto` means "let the server pick": an OpenKodo primary when
 * OPENKODO_API_KEY is configured, the Gemini default otherwise. The client
 * sends this instead of hard-coding a provider so prod and a keyless CI host
 * share one code path.
 */
export const LIVE_COMPARE_SCAN_MODEL_AUTO = 'auto';

/** Contract #934 — stall guards (env-overridable) so a dead bucket fails over fast. */
export const LIVE_COMPARE_DEFAULT_PASS1_TIMEOUT_MS = 10000;
export const LIVE_COMPARE_DEFAULT_FIRST_ITEM_TIMEOUT_MS = 10000;
export const LIVE_COMPARE_DEFAULT_SINGLE_CALL_TIMEOUT_MS = 25000;
/** How long a model that reported a daily 429 is skipped before retrying it. */
export const LIVE_COMPARE_QUOTA_COOLDOWN_MS = 10 * 60 * 1000;

const GEMINI_SCAN_BUCKETS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

/**
 * Contract #934 — when OpenKodo is primary, the lites follow in this order so
 * the fallback the owner asked for (3.1 then 3.5) is what actually runs.
 */
const GEMINI_FAILOVER_AFTER_OPENKODO = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'];

const quotaCooldownUntil = new Map<string, number>();

/** Test seam: forget every recorded cooldown. */
export function resetQuotaCooldownState(): void {
  quotaCooldownUntil.clear();
}

function errorText(err: any): string {
  const parts: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === 'string' && v) parts.push(v);
  };
  push(err?.message);
  push(err?.error?.message);
  push(err?.response?.statusText);
  push(err?.body);
  push(err?.details);
  try { push(JSON.stringify(err?.error)); } catch { /* circular */ }
  return parts.join(' ');
}

/**
 * A 429 / RESOURCE_EXHAUSTED (or a client-side quota message). Deliberately
 * broad: a bucket we cannot use and a bucket that is momentarily busy both
 * deserve the next one, and the caller decides the cooldown separately.
 */
export function isQuotaExhaustedError(err: any): boolean {
  const status = Number(err?.status ?? err?.statusCode ?? err?.code ?? err?.error?.code);
  if (status === 429) return true;
  return /RESOURCE_EXHAUSTED|exceeded your current quota|quota exceeded|daily limit|out of quota/i
    .test(errorText(err));
}

/**
 * True only when the quota is spent for the *day*, so the model is worth
 * skipping for a while. A per-minute (RPM) 429 is transient: failover still
 * helps, but the model must not be put in a ten-minute sin-bin for it.
 */
export function isDailyQuotaExhausted(err: any): boolean {
  if (!isQuotaExhaustedError(err)) return false;
  return !/per minute|per-minute|\bRPM\b|rate limit/i.test(errorText(err));
}

function cooldownRemainingMs(model: string, nowMs: number): number {
  const until = quotaCooldownUntil.get(model);
  if (!until || !Number.isFinite(until)) return 0;
  return Math.max(0, until - nowMs);
}

/** True while a model is known to have spent its daily quota. */
export function isModelInQuotaCooldown(model: string, nowMs: number = Date.now()): boolean {
  return cooldownRemainingMs(model, nowMs) > 0;
}

export function noteQuotaExhausted(
  model: string,
  options: { cooldownMs?: number; nowMs?: number } = {},
): void {
  if (!model) return;
  const now = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();
  const cooldown = Number.isFinite(Number(options.cooldownMs))
    ? Math.max(0, Number(options.cooldownMs))
    : LIVE_COMPARE_QUOTA_COOLDOWN_MS;
  quotaCooldownUntil.set(model, now + cooldown);
}

/**
 * Ordered models to try for one scan: the requested model first, then the
 * fallback buckets. When an OpenKodo model is primary the Gemini lites follow
 * in the contract's order (3.1 then 3.5); a Gemini primary keeps today's
 * order and appends OpenKodo when a key is configured. Models inside a daily
 * quota cooldown are dropped, so a pan after an exhausted day costs one call
 * on a live bucket rather than one dead attempt per shelf.
 *
 * `LIVE_COMPARE_DISABLE_GEMINI_BUCKETS=1` keeps live scans on OpenKodo only
 * (0 Gemini RPD) — the owner's "0 Gemini RPD" goal, and what the live
 * simulation uses so no Gemini call can leak into a proof run.
 */
export function liveCompareGeminiBucketsDisabled(): boolean {
  const raw = String(process.env.LIVE_COMPARE_DISABLE_GEMINI_BUCKETS || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

export function liveCompareFailoverChain(
  primary: string,
  options: {
    openKodoConfigured?: boolean;
    geminiDisabled?: boolean;
    nowMs?: number;
  } = {},
): string[] {
  const now = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();
  const openKodo = options.openKodoConfigured ?? Boolean(process.env.OPENKODO_API_KEY);
  const geminiDisabled = options.geminiDisabled ?? liveCompareGeminiBucketsDisabled();
  const primaryIsOpenKodo = /^openkodo\//i.test(String(primary || ''));
  const chain: string[] = [];
  const push = (model: string) => {
    const id = String(model || '').trim();
    if (!id || chain.includes(id)) return;
    if (cooldownRemainingMs(id, now) > 0) return;
    chain.push(id);
  };
  push(primary);
  if (!geminiDisabled) {
    for (const model of (primaryIsOpenKodo ? GEMINI_FAILOVER_AFTER_OPENKODO : GEMINI_SCAN_BUCKETS)) {
      push(model);
    }
  }
  if (openKodo) push(OPENKODO_LIVE_COMPARE_FALLBACK);
  return chain;
}

/**
 * `auto` (or nothing) = pick for the host: OpenKodo primary when a key is
 * configured, the Gemini default otherwise. An explicit model is respected.
 */
export function resolveLiveCompareScanModel(
  requested: string | null | undefined,
  options: { openKodoConfigured?: boolean } = {},
): string {
  const raw = String(requested ?? '').trim();
  const isAuto = !raw || raw.toLowerCase() === LIVE_COMPARE_SCAN_MODEL_AUTO;
  if (!isAuto) return raw;
  const openKodo = options.openKodoConfigured ?? Boolean(process.env.OPENKODO_API_KEY);
  if (!openKodo) return GEMINI_SCAN_BUCKETS[0];
  // Host override so a slower OpenKodo model can be swapped without a code
  // change: LIVE_COMPARE_OPENKODO_MODEL=openkodo/glm-5.3-flash.
  const override = String(process.env.LIVE_COMPARE_OPENKODO_MODEL || '').trim();
  return override || OPENKODO_LIVE_COMPARE_PRIMARY;
}

/**
 * Run one scan call against the failover chain. Only quota errors advance the
 * chain — a schema error, a timeout or a network failure is still the scan's
 * failure and is rethrown unchanged, so a real bug never masquerades as a
 * quota problem. `canRetry` lets a streaming call refuse a fresh attempt once
 * it has already emitted items (a second stream would duplicate them).
 */
export interface ScanAttemptContext {
  model: string;
  /** Clear the first-progress timer once a chunk/item arrives. */
  markProgress: () => void;
  /** False once this attempt timed out/failed and the chain moved on. */
  isActive: () => boolean;
}

export function isScanTimeoutError(err: any): boolean {
  if (!err) return false;
  const code = String(err?.code || err?.name || '');
  if (code === 'LIVE_COMPARE_TIMEOUT' || code === 'ScanAttemptTimeoutError') return true;
  const message = String(err?.message || err || '');
  return /(?:^|\b)(?:pass1_timeout|single_call_timeout|single_first_item_timeout)_\d+ms\b/i.test(message)
    || /scan attempt timed out/i.test(message);
}

class ScanAttemptTimeoutError extends Error {
  readonly code = 'LIVE_COMPARE_TIMEOUT';
  readonly timeoutMs: number;
  constructor(label: string, timeoutMs: number) {
    super(`${label}_${timeoutMs}ms`);
    this.name = 'ScanAttemptTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export async function callScanWithQuotaFailover<T>(args: {
  primaryModel: string;
  call: (modelId: string, attempt?: ScanAttemptContext) => Promise<T>;
  canRetry?: () => boolean;
  cooldownMs?: number;
  nowMs?: number;
  openKodoConfigured?: boolean;
  onFailover?: (from: string, to: string, error: any) => void;
  onModelUsed?: (modelId: string) => void;
  /**
   * Bound each attempt and let a timeout/stall before any output (`canRetry`
   * still true) fail over to the next bucket just like a 429. Deadline is
   * cleared when the attempt calls `attempt.markProgress()` if
   * `clearAttemptTimeoutOnProgress` is true.
   */
  attemptTimeoutMs?: number;
  attemptTimeoutLabel?: string;
  clearAttemptTimeoutOnProgress?: boolean;
}): Promise<T> {
  const chain = liveCompareFailoverChain(args.primaryModel, {
    openKodoConfigured: args.openKodoConfigured,
    nowMs: args.nowMs,
  });
  const models = chain.length > 0 ? chain : [args.primaryModel];
  let lastError: any = null;
  for (let i = 0; i < models.length; i += 1) {
    const model = models[i];
    if (i > 0) {
      if (args.canRetry && !args.canRetry()) throw lastError;
      try { args.onFailover?.(models[i - 1], model, lastError); } catch { /* tracing */ }
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let markProgress = () => {};
    const attempt: ScanAttemptContext = {
      model,
      markProgress: () => markProgress(),
      isActive: () => active,
    };
    try {
      const callPromise = Promise.resolve().then(() => args.call(model, attempt));
      let value: T;
      const timeoutMs = Number(args.attemptTimeoutMs);
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const label = args.attemptTimeoutLabel || 'scan_attempt_timeout';
        let rejectTimeout: (err: any) => void = () => {};
        const timeoutPromise = new Promise<never>((_, reject) => {
          rejectTimeout = reject;
        });
        const arm = () => {
          if (timer !== null) clearTimeout(timer);
          timer = setTimeout(() => {
            rejectTimeout(new ScanAttemptTimeoutError(label, Math.max(25, Math.trunc(timeoutMs))));
          }, Math.max(25, Math.trunc(timeoutMs)));
          // Do not hold the Node event loop open for a dangling attempt timer.
          try { (timer as any)?.unref?.(); } catch { /* browser tests */ }
        };
        if (args.clearAttemptTimeoutOnProgress) {
          markProgress = () => {
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
          };
        }
        arm();
        callPromise.catch(() => { /* raced below / timeout may win */ });
        value = await Promise.race([callPromise, timeoutPromise]);
      } else {
        value = await callPromise;
      }
      active = true;
      try { args.onModelUsed?.(model); } catch { /* tracing */ }
      return value;
    } catch (err) {
      active = false;
      lastError = err;
      const timeout = isScanTimeoutError(err);
      if (!isQuotaExhaustedError(err) && !timeout) throw err;
      if (isDailyQuotaExhausted(err)) {
        noteQuotaExhausted(model, { cooldownMs: args.cooldownMs, nowMs: args.nowMs });
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
      active = false;
    }
  }
  throw lastError ?? new Error('scan_quota_failover_exhausted');
}

/** The 10 patient allowance keys. Detail vectors never carry trace minerals. */
export const LIVE_COMPARE_ALLOWANCE_KEYS = [
  'calories', 'saturatedFat', 'sodium', 'protein', 'carbohydrates',
  'totalFibre', 'potassium', 'solubleFibre', 'addedSugar', 'transFat',
] as const;

export type LiveCompareBox2d = [number, number, number, number];

export interface LiveCompareItem {
  id: string;
  label: string;
  box_2d: LiveCompareBox2d;
  sourceImageIndex: number;
}

export interface LiveCompareRanked {
  id: string;
  rank: number;
  level: 'good' | 'neutral' | 'warning' | 'alert';
  approxNutrients: Record<string, number>;
  short_reason: string;
}

export interface LiveCompareScanResult {
  items: LiveCompareItem[];
  ranked: LiveCompareRanked[];
  summary: string;
  recommendedId: string;
  meta: {
    latencyMs: number;
    topN: number;
    worstCallouts: number;
    droppedRanked: number;
    ttfiMs?: number | null;
    pass1Ms?: number;
    pass2Ms?: number;
    totalMs?: number;
    model?: string;
    /** Requested model when a 429 quota failover moved the call. */
    failoverFrom?: string | null;
    thinkingFallback?: string | null;
    enrichedCount?: number;
    mode?: 'text' | 'vision';
    degraded?: boolean;
    error?: string;
  };
}

export interface LiveCompareScanArgs {
  imagePayloads: string[];
  userProfile?: any;
  foodLogs?: any[] | null;
  dailyNutrientTargets?: Record<string, any> | null;
  biomarkersNeedingImprovement?: any[] | null;
  userMessage?: string;
  todayStr?: string;
  topN?: number;
  worstCallouts?: number;
  /** Labels already mapped in this session, reused verbatim by the model. */
  knownLabels?: string[];
  engine?: any;
  maxOutputTokens?: number;
  /** Optional route-supplied scan id shared by server trace + meta. */
  scanId?: string;
  /**
   * Contract #974 M3 — `shelf` enables dense-aisle guards (repeated facing
   * dedupe + bare generic container rejection). Menus keep printed-dish lines.
   */
  scene?: 'shelf' | 'menu';
  callUnifiedLLM: (args: any) => Promise<any>;
}

export interface LiveCompareScanTraceEntry {
  scanId: string;
  primaryModel: string;
  answeredModel: string;
  failoverFrom: string | null;
  failoverReason: string | null;
  ttfiMs: number | null;
  pass1Ms: number | null;
  pass2Ms: number | null;
  totalMs: number;
  itemCount: number;
  payloadKb: number;
  /** Reused session labels sent with this scan (Contract #934 Step 2). */
  knownLabels?: number;
  error: string | null;
}

interface LiveCompareTraceState {
  scanId: string;
  primaryModel: string;
  answeredModel: string;
  failoverFrom: string | null;
  failoverReason: string | null;
  payloadKb: number;
  knownLabels: number;
  startedAt: number;
}

/** Approximate decoded payload size in KB from base64 data-URL lengths. */
export function approxLiveComparePayloadKb(imagePayloads: unknown[]): number {
  let chars = 0;
  for (const payload of Array.isArray(imagePayloads) ? imagePayloads : []) {
    if (typeof payload === 'string' && payload.length > 0) chars += payload.length;
  }
  if (chars <= 0) return 0;
  const bytes = (chars * 3) / 4;
  return Math.round((bytes / 1024) * 10) / 10;
}

/** Emit the compact single-line per-scan server trace. */
export function emitLiveCompareScanTrace(entry: LiveCompareScanTraceEntry): void {
  try {
    console.log(`[LiveCompareScan:trace] ${JSON.stringify(entry)}`);
  } catch { /* logging must never break a scan */ }
}

function makeTraceState(args: LiveCompareScanArgs, startedAt: number): LiveCompareTraceState {
  const primaryModel = modelIdOf(args);
  return {
    scanId: args.scanId || `scan_${startedAt.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`,
    primaryModel,
    answeredModel: primaryModel,
    failoverFrom: null,
    failoverReason: null,
    payloadKb: approxLiveComparePayloadKb(args.imagePayloads),
    knownLabels: Array.isArray(args.knownLabels) ? args.knownLabels.length : 0,
    startedAt,
  };
}

function traceFailover(
  state: LiveCompareTraceState,
  from: string,
  _to: string,
  error: any,
): void {
  state.failoverFrom = from;
  const reason = String(error?.message || error || 'quota_exhausted');
  state.failoverReason = reason.slice(0, 160);
}

function emitTraceFromMeta(
  state: LiveCompareTraceState,
  meta: Partial<LiveCompareScanResult['meta']> | null | undefined,
  overrides: { itemCount?: number; error?: string | null; totalMs?: number } = {},
): void {
  const totalMs = overrides.totalMs ?? meta?.totalMs ?? Math.max(0, Date.now() - state.startedAt);
  emitLiveCompareScanTrace({
    scanId: state.scanId,
    primaryModel: state.primaryModel,
    answeredModel: meta?.model || state.answeredModel,
    failoverFrom: state.failoverFrom,
    failoverReason: state.failoverReason,
    ttfiMs: meta?.ttfiMs ?? null,
    pass1Ms: meta?.pass1Ms ?? null,
    pass2Ms: meta?.pass2Ms ?? null,
    totalMs: Math.max(0, Math.round(totalMs)),
    itemCount: overrides.itemCount ?? 0,
    payloadKb: state.payloadKb,
    knownLabels: state.knownLabels,
    error: (overrides.error ?? meta?.error ?? null) as string | null,
  });
}

function emitTraceError(state: LiveCompareTraceState, err: any): void {
  emitLiveCompareScanTrace({
    scanId: state.scanId,
    primaryModel: state.primaryModel,
    answeredModel: state.answeredModel,
    failoverFrom: state.failoverFrom,
    failoverReason: state.failoverReason,
    ttfiMs: null,
    pass1Ms: null,
    pass2Ms: null,
    totalMs: Math.max(0, Date.now() - state.startedAt),
    itemCount: 0,
    payloadKb: state.payloadKb,
    error: String(err?.message || err || 'live_compare_scan_failed').slice(0, 240),
  });
}

function clampInt(v: any, min: number, max: number, fallback: number): number {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}


// Contract #934 follow-up — defensive post-rank guard. The prompt forbids
// generic container-only detections (e.g. "Ramekin / Small Cup", "Bouteille /
// Bottle"), but if the model still ranks one #1 while a real named food is
// present, demote the generic container and promote the best real food.
const GENERIC_CONTAINER_TOKENS = new Set([
  'ramekin', 'ramekins', 'cup', 'cups', 'tasse', 'tasses', 'bowl', 'bowls', 'bol',
  'plate', 'plates', 'assiette', 'assiettes', 'bottle', 'bottles', 'bouteille',
  'bouteilles', 'jar', 'jars', 'bocal', 'bocaux', 'container', 'containers',
  'contenant', 'contenants', 'recipient', 'recipients', 'package', 'packages',
  'packaged', 'packaging', 'emballage', 'emballages', 'paquet', 'paquets', 'packet', 'packets',
  'sachet', 'sachets', 'tupperware', 'box', 'boxes', 'boite', 'boites', 'tin', 'tins',
  'bag', 'bags', 'sac', 'sacs',
  'can', 'cans', 'carton', 'cartons', 'pouch', 'pouches', 'pot', 'pots', 'dish',
  'dishes', 'utensil', 'utensils', 'glass', 'glasses', 'verre', 'verres', 'pitcher',
  'pitchers', 'carafe', 'carafes',
]);

const GENERIC_LABEL_FILLER = new Set([
  'a', 'an', 'the', 'of', 'with', 'and', 'or', 'in', 'on', 'for', 'small', 'medium', 'large', 'mini',
  'tiny', 'big', 'empty', 'full', 'half', 'open', 'closed', 'lidded', 'lid', 'plastic',
  'frozen', 'chilled', 'fresh',
  'plastique', 'metal', 'metallique', 'white', 'black', 'clear', 'transparent', 'red',
  'blue', 'green', 'yellow', 'brown', 'food', 'foods', 'meal', 'meals', 'item', 'items',
  'product', 'products', 'leftover', 'leftovers', 'content', 'contents',
]);

function normalisedLabelTokens(label: string): string[] {
  return String(label || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** True when a label names only a generic container/utensil and no food identity. */
export function isGenericContainerLabel(label: string): boolean {
  const tokens = normalisedLabelTokens(label);
  if (tokens.length === 0) return false;
  let sawContainer = false;
  for (const token of tokens) {
    if (GENERIC_CONTAINER_TOKENS.has(token)) {
      sawContainer = true;
      continue;
    }
    if (GENERIC_LABEL_FILLER.has(token)) continue;
    // Any other identity token (e.g. "mustard", "yogurt", "olives") names food.
    return false;
  }
  return sawContainer;
}

/**
 * If recommendedId points at a generic container while a real named food is
 * in ranked[], promote the highest-ranked real food to #1/recommendedId and
 * demote all generic containers below the real foods (rank order preserved).
 */
export function enforceRealFoodRecommendation(
  items: LiveCompareItem[],
  ranked: LiveCompareRanked[],
  recommendedId: string,
): { ranked: LiveCompareRanked[]; recommendedId: string } {
  const itemById = new Map(items.map((it) => [it.id, it]));
  const recommended = itemById.get(recommendedId);
  if (!recommended || !isGenericContainerLabel(recommended.label)) {
    return { ranked, recommendedId };
  }
  const sorted = [...ranked].sort((a, b) => a.rank - b.rank);
  const isReal = (r: LiveCompareRanked) => {
    const it = itemById.get(r.id);
    return !!it && !isGenericContainerLabel(it.label);
  };
  const real = sorted.filter(isReal);
  if (real.length === 0) return { ranked, recommendedId };
  const generic = sorted.filter((r) => !isReal(r));
  const ordered = [...real, ...generic].map((r, idx) => ({ ...r, rank: idx + 1 }));
  return { ranked: ordered, recommendedId: real[0].id };
}

/**
 * Contract #974 M3 — M2 dense-shelf guard. DeepSeek repeated identical facing
 * boxes and bare generic containers ("Ramekin", "Bouteille") on crowded aisles.
 * Collapse same-label high-overlap duplicates, drop bare generic containers,
 * and keep named foods ("Soy Sauce Bottle", "Mustard Jar") intact.
 */
function box2dOverlap(a: LiveCompareBox2d, b: LiveCompareBox2d): number {
  const y0 = Math.max(a[0], b[0]), x0 = Math.max(a[1], b[1]);
  const y1 = Math.min(a[2], b[2]), x1 = Math.min(a[3], b[3]);
  const inter = Math.max(0, y1 - y0) * Math.max(0, x1 - x0);
  const area = (box: LiveCompareBox2d) => Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
  const union = area(a) + area(b) - inter;
  return union > 0 ? inter / union : 0;
}

export function sanitizeLiveCompareManifest(
  items: LiveCompareItem[],
  ranked: LiveCompareRanked[],
  recommendedId: string,
  summary: string,
): { items: LiveCompareItem[]; ranked: LiveCompareRanked[]; recommendedId: string; summary: string } {
  const kept: LiveCompareItem[] = [];
  const dropped = new Set<string>();
  for (const it of items) {
    const label = String(it?.label || '').trim();
    if (!label || isGenericContainerLabel(label)) {
      dropped.add(it.id);
      continue;
    }
    const box = normalizeBox2d(it.box_2d);
    const canonical = normalisedLabelTokens(label).join(' ');
    const duplicate = kept.find((other) => {
      if (normalisedLabelTokens(other.label).join(' ') !== canonical) return false;
      return box2dOverlap(box, normalizeBox2d(other.box_2d)) >= 0.7;
    });
    if (duplicate) {
      dropped.add(it.id);
      continue;
    }
    kept.push(it);
  }
  const cleanRanked = ranked.filter((r) => !dropped.has(r.id) && kept.some((it) => it.id === r.id));
  const cleanRecommended = kept.some((it) => it.id === recommendedId)
    ? recommendedId
    : (cleanRanked.find((r) => r.rank === 1)?.id || kept[0]?.id || '');
  return {
    items: kept,
    ranked: cleanRanked,
    recommendedId: cleanRecommended,
    summary: kept.length > 0 ? summary : '',
  };
}

/** Clamp any model box into 4 ints in 0-1000 with ymin<=ymax and xmin<=xmax. */
export function normalizeBox2d(raw: any): LiveCompareBox2d {
  const src = Array.isArray(raw) ? raw : [];
  const vals = [0, 1, 2, 3].map((i) => clampInt(src[i], 0, 1000, 0));
  let [ymin, xmin, ymax, xmax] = vals;
  if (ymin > ymax) [ymin, ymax] = [ymax, ymin];
  if (xmin > xmax) [xmin, xmax] = [xmax, xmin];
  return [ymin, xmin, ymax, xmax];
}

/** Keep exactly the 10 allowance keys, numeric, missing values as 0. */
export function normalizeApproxNutrients(raw: any): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of LIVE_COMPARE_ALLOWANCE_KEYS) {
    const n = Number(raw?.[key]);
    out[key] = Number.isFinite(n) ? n : 0;
  }
  return out;
}

function normalizeLevel(raw: any): LiveCompareRanked['level'] {
  const v = String(raw || '').toLowerCase();
  return v === 'good' || v === 'warning' || v === 'alert' ? v : 'neutral';
}

function parseModelJson(raw: any): any {
  let value = raw;
  if (value && typeof value === 'object' && typeof value.text === 'string') value = value.text;
  if (value && typeof value === 'object' && typeof value.response?.text === 'string') value = value.response.text;
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value !== 'string') return value;
  if (typeof value !== 'string') throw new Error('runLiveCompareScan: model output was not text or JSON');
  let text = value.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error('runLiveCompareScan: model output was not valid JSON');
  }
}

function buildLiveCompareContext(args: LiveCompareScanArgs, baseInstruction: string): string {
  const todayStr = args.todayStr || getCurrentDateInTimezone(args.userProfile?.timezone);
  const nutritionTargetStatus = buildNutritionTargetStatus({
    logs: args.foodLogs,
    targets: pickExplicitTargets(args.dailyNutrientTargets),
    todayStr,
  });
  // API boundary: clients normally send an array of at-risk strings/objects,
  // but older/raw payloads may carry the biomarker value map. Never let a
  // malformed personalization field fail the whole live scan.
  const rawBiomarkers =
    args.biomarkersNeedingImprovement ?? args.userProfile?.topNutrientsToMonitor;
  const personalization = buildScoutPersonalizationBlock({
    biomarkersNeedingImprovement: Array.isArray(rawBiomarkers) ? rawBiomarkers : [],
  });
  return withScoutLanguage(baseInstruction, args.userProfile?.language) +
    (personalization ? `\n${personalization}` : '') +
    (nutritionTargetStatus ? `\n${nutritionTargetStatus}` : '');
}

function modelIdOf(args: LiveCompareScanArgs): string {
  return (typeof args.engine === 'object' ? args.engine?.name || args.engine?.model : args.engine) || 'gemini-3.5-flash-lite';
}

/** Normalized client manifest shape from a scan result. */
export function liveCompareResultToManifest(result: LiveCompareScanResult): {
  items: LiveCompareItem[];
  ranked: LiveCompareRanked[];
  summary: string;
  recommendedId: string;
} {
  return {
    items: result.items,
    ranked: result.ranked,
    summary: result.summary,
    recommendedId: result.recommendedId,
  };
}

/**
 * One capped live scan. The caller supplies the LLM transport (the app's
 * callUnifiedLLM, or a bench client); this function never touches the network.
 */
export async function runLiveCompareScan(args: LiveCompareScanArgs): Promise<LiveCompareScanResult> {
  const started = Date.now();
  const imagePayloads = (Array.isArray(args.imagePayloads) ? args.imagePayloads : []).filter(Boolean);
  if (imagePayloads.length === 0) throw new Error('runLiveCompareScan: at least one image payload is required');
  if (typeof args.callUnifiedLLM !== 'function') throw new Error('runLiveCompareScan: callUnifiedLLM is required');

  const topN = clampInt(args.topN, 1, 20, 5);
  const worstCallouts = clampInt(args.worstCallouts, 0, 5, 2);
  const systemInstruction = buildLiveCompareContext(args, foodCompareLiveSystemInstruction);
  const requestedModel = modelIdOf(args);
  const traceState = makeTraceState(args, started);
  let usedModel = requestedModel;

  let raw: any;
  try {
    raw = await callScanWithQuotaFailover({
      primaryModel: requestedModel,
      onModelUsed: (model) => {
        usedModel = model;
        traceState.answeredModel = model;
      },
      onFailover: (from, to, error) => traceFailover(traceState, from, to, error),
      call: (modelId) => args.callUnifiedLLM({
        modelId,
        systemInstruction,
        promptText: buildLiveComparePrompt({
          imageCount: imagePayloads.length,
          topN,
          worstCallouts,
          userMessage: args.userMessage,
          knownLabels: args.knownLabels,
        }),
        imagePayloads,
        responseMimeType: 'application/json',
        responseSchema: foodCompareLiveResponseSchema,
        maxOutputTokens: args.maxOutputTokens ?? 8192,
        temperature: 0.1,
        skipThinking: true,
        logStagePrefix: 'compare_live',
      }),
    });
  } catch (err) {
    traceState.answeredModel = usedModel;
    emitTraceError(traceState, err);
    throw err;
  }

  const parsed = parseModelJson(raw);

  const seenIds = new Set<string>();
  const items: LiveCompareItem[] = (Array.isArray(parsed?.items) ? parsed.items : []).map((it: any, idx: number) => {
    let id = String(it?.id || `i${idx + 1}`).trim() || `i${idx + 1}`;
    if (seenIds.has(id)) id = `${id}_${idx + 1}`;
    seenIds.add(id);
    return {
      id,
      label: String(it?.label || it?.name || `Item ${idx + 1}`).trim(),
      box_2d: normalizeBox2d(it?.box_2d ?? it?.box2d ?? it?.boundingBox2D),
      sourceImageIndex: clampInt(it?.sourceImageIndex, 0, imagePayloads.length - 1, 0),
    };
  });

  const itemsById = new Set(items.map((i) => i.id));
  let droppedRanked = 0;
  const rankedRaw = (Array.isArray(parsed?.ranked) ? parsed.ranked : []).filter((r: any) => {
    const ok = r && itemsById.has(String(r.id)) && Number.isFinite(Number(r.rank));
    if (!ok) droppedRanked++;
    return ok;
  }).map((r: any): LiveCompareRanked => ({
    id: String(r.id),
    rank: Math.trunc(Number(r.rank)),
    level: normalizeLevel(r.level),
    approxNutrients: normalizeApproxNutrients(r.approxNutrients),
    short_reason: String(r.short_reason || '').trim().slice(0, 160),
  })).sort((a, b) => a.rank - b.rank);

  const top = rankedRaw.slice(0, topN);
  const topIds = new Set(top.map((r) => r.id));
  const worst = rankedRaw
    .slice(topN)
    .filter((r) => !topIds.has(r.id) && (r.level === 'alert' || r.level === 'warning'))
    .slice(0, worstCallouts);
  const ranked = [...top, ...worst].sort((a, b) => a.rank - b.rank);
  droppedRanked += rankedRaw.length - ranked.length;

  const rawRecommendedId = itemsById.has(String(parsed?.recommendedId))
    ? String(parsed.recommendedId)
    : ranked[0]?.id || items[0]?.id || '';
  const totalMs = Math.max(0, Date.now() - started);
  const guarded = enforceRealFoodRecommendation(items, ranked, rawRecommendedId);
  const clean = args.scene === 'shelf'
    ? sanitizeLiveCompareManifest(
      items, guarded.ranked, guarded.recommendedId, String(parsed?.summary || '').trim().slice(0, 600),
    )
    : {
      items,
      ranked: guarded.ranked,
      recommendedId: guarded.recommendedId,
      summary: String(parsed?.summary || '').trim().slice(0, 600),
    };
  const result: LiveCompareScanResult = {
    items: clean.items,
    ranked: clean.ranked,
    summary: clean.summary,
    recommendedId: clean.recommendedId,
    meta: {
      latencyMs: totalMs,
      topN,
      worstCallouts,
      droppedRanked,
      ttfiMs: null,
      pass1Ms: totalMs,
      totalMs,
      // Honest label: the bucket that actually answered, which is not the
      // requested one when 429 failover moved the call.
      model: usedModel,
      failoverFrom: traceState.failoverFrom,
    },
  };
  traceState.answeredModel = usedModel;
  emitTraceFromMeta(traceState, result.meta, { totalMs, itemCount: result.items.length });
  return result;
}


// ── Two-pass progressive streaming (Contract #934 follow-up) ───────────────

export interface LiveCompareStreamScanArgs extends LiveCompareScanArgs {
  /** Called for each NDJSON event; may be sync or async (route flush). */
  onEvent: (event: LiveCompareStreamEvent) => void | Promise<void>;
  /** Run async background clinical enrichment after Pass 1 (default true). */
  runPass2?: boolean;
  /** Use the 1024px frame in Pass 2 (default false = faster text-only). */
  pass2Vision?: boolean;
  /**
   * One-call progressive single-pass mode (recommended default): spend ONE
   * streamed model request per section. items[] streams first (coarse boxes),
   * then ranked[] + summary in the same response patch nutrients/ranking.
   * Legacy two-request mode stays available for comparison/backward tests.
   */
  singleCall?: boolean;
  /** Bound the Pass 1 streamed call so a stalled request cannot hold NDJSON open. */
  pass1TimeoutMs?: number;
  /** Bound Pass 2 enrichment; on timeout keep the coarse manifest and close. */
  pass2TimeoutMs?: number;
  /** Bound a single-call stream; on timeout salvage streamed items / degrade. */
  singleCallTimeoutMs?: number;
  /** First-item/first-chunk stall guard for a single-call stream (default 10s). */
  singleCallFirstItemTimeoutMs?: number;
}

function positiveTimeout(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.max(25, Math.trunc(n)) : fallback;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ScanAttemptTimeoutError(label, timeoutMs)), timeoutMs);
    try { (timer as any)?.unref?.(); } catch { /* browser tests */ }
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function buildPass1Result(
  parsedItems: any[] | null,
  streamed: Pass1StreamItem[],
  startedAt: number,
  ttfiMs: number | null,
  pass1Ms: number,
  modelId: string,
  scene?: 'shelf' | 'menu',
): LiveCompareScanResult {
  const rawItems = Array.isArray(parsedItems) && parsedItems.length > 0
    ? parsedItems
    : streamed;
  const seen = new Set<string>();
  const items: LiveCompareItem[] = [];
  const ranked: LiveCompareRanked[] = [];
  rawItems.forEach((raw: any, idx: number) => {
    let id = String(raw?.id || `i${idx + 1}`).trim() || `i${idx + 1}`;
    if (seen.has(id)) id = `${id}_${idx + 1}`;
    seen.add(id);
    items.push({
      id,
      label: String(raw?.label || raw?.name || `Item ${idx + 1}`).trim().slice(0, 120),
      box_2d: normalizeBox2d(raw?.box_2d ?? raw?.box2d ?? raw?.boundingBox2D),
      sourceImageIndex: clampInt(raw?.sourceImageIndex, 0, 10, 0),
    });
    ranked.push({
      id,
      rank: clampInt(raw?.rank, 1, 99, idx + 1),
      level: normalizeLevel(raw?.level),
      approxNutrients: {},
      short_reason: '',
    });
  });
  ranked.sort((a, b) => a.rank - b.rank);
  const rawRecommendedId = ranked.find((r) => r.rank === 1)?.id || items[0]?.id || '';
  const guarded = enforceRealFoodRecommendation(items, ranked, rawRecommendedId);
  const clean = scene === 'shelf'
    ? sanitizeLiveCompareManifest(items, guarded.ranked, guarded.recommendedId, '')
    : { items, ranked: guarded.ranked, recommendedId: guarded.recommendedId, summary: '' };
  return {
    items: clean.items,
    ranked: clean.ranked,
    summary: '',
    recommendedId: clean.recommendedId,
    meta: {
      latencyMs: Math.max(0, Date.now() - startedAt),
      topN: 5,
      worstCallouts: 0,
      droppedRanked: 0,
      ttfiMs,
      pass1Ms: Math.max(0, pass1Ms),
      model: modelId,
    },
  };
}

function mergePass2Enrichment(
  pass1: LiveCompareScanResult,
  parsed: any,
  startedAt: number,
  pass2Start: number,
  modelId: string,
  mode: 'text' | 'vision',
  scene?: 'shelf' | 'menu',
): LiveCompareScanResult {
  const itemIds = new Set(pass1.items.map((it) => it.id));
  const rankedRaw = Array.isArray(parsed?.ranked) ? parsed.ranked : [];
  const byId = new Map<string, LiveCompareRanked>();
  for (const r of rankedRaw) {
    const id = String(r?.id || '');
    if (!itemIds.has(id) || byId.has(id)) continue;
    byId.set(id, {
      id,
      rank: clampInt(r?.rank, 1, 99, byId.size + 1),
      level: normalizeLevel(r?.level),
      approxNutrients: normalizeApproxNutrients(r?.approxNutrients),
      short_reason: String(r?.short_reason || r?.reason || '').trim().slice(0, 160),
    });
  }
  const coarseById = new Map(pass1.ranked.map((r) => [r.id, r]));
  const ranked: LiveCompareRanked[] = pass1.items.map((it, idx) => {
    const enriched = byId.get(it.id);
    if (enriched) return enriched;
    const coarse = coarseById.get(it.id);
    return {
      id: it.id,
      rank: coarse?.rank ?? idx + 1,
      level: coarse?.level ?? 'neutral',
      approxNutrients: normalizeApproxNutrients({}),
      short_reason: '',
    };
  }).sort((a, b) => a.rank - b.rank);
  const rawRecommendedId = itemIds.has(String(parsed?.recommendedId))
    ? String(parsed.recommendedId)
    : (ranked.find((r) => r.rank === 1)?.id || pass1.items[0]?.id || '');
  const guarded = enforceRealFoodRecommendation(pass1.items, ranked, rawRecommendedId);
  const clean = scene === 'shelf'
    ? sanitizeLiveCompareManifest(
      pass1.items, guarded.ranked, guarded.recommendedId, String(parsed?.summary || '').trim().slice(0, 600),
    )
    : {
      items: pass1.items,
      ranked: guarded.ranked,
      recommendedId: guarded.recommendedId,
      summary: String(parsed?.summary || '').trim().slice(0, 600),
    };
  return {
    items: clean.items,
    ranked: clean.ranked,
    summary: clean.summary,
    recommendedId: clean.recommendedId,
    meta: {
      latencyMs: Math.max(0, Date.now() - startedAt),
      topN: pass1.meta.topN,
      worstCallouts: pass1.meta.worstCallouts,
      droppedRanked: Math.max(0, rankedRaw.length - byId.size),
      ttfiMs: pass1.meta.ttfiMs ?? null,
      pass1Ms: pass1.meta.pass1Ms,
      pass2Ms: Math.max(0, Date.now() - pass2Start),
      totalMs: Math.max(0, Date.now() - startedAt),
      model: modelId,
      enrichedCount: byId.size,
      mode,
    },
  };
}

/**
 * One-call progressive single-pass scan (Contract #934 speed addendum).
 * Preserves the daily RPD cap: ONE streamed call per section. The schema and
 * prompt emit lean `items[]` first (each object emits `{type:'item'}` and
 * `{type:'pass1_complete'}` as soon as the array closes), then `ranked[]` /
 * approximate 10-key nutrients / short_reason / summary complete in the same
 * stream and emit `{type:'pass2_complete'}` for a silent in-place patch.
 */
async function runLiveCompareScanSingleCallStream(
  args: LiveCompareStreamScanArgs,
  traceState: LiveCompareTraceState,
): Promise<{ pass1: LiveCompareScanResult; pass2?: LiveCompareScanResult }> {
  const startedAt = Date.now();
  const imagePayloads = (Array.isArray(args.imagePayloads) ? args.imagePayloads : []).filter(Boolean);
  if (imagePayloads.length === 0) throw new Error('runLiveCompareScanStream: at least one image payload is required');
  if (typeof args.callUnifiedLLM !== 'function') throw new Error('runLiveCompareScanStream: callUnifiedLLM is required');
  let modelId = modelIdOf(args);
  const systemInstruction = buildLiveCompareContext(args, foodCompareLiveSinglePassSystemInstruction);
  const streamed: Pass1StreamItem[] = [];
  let firstItemAt: number | null = null;
  let pass1EmittedAt: number | null = null;
  let pass1Emitted = false;
  let pass1Result: LiveCompareScanResult | null = null;

  const emitPass1 = (parsedItems: any[] | null): LiveCompareScanResult => {
    if (pass1Result) return pass1Result;
    pass1Emitted = true;
    pass1EmittedAt = Date.now();
    const ttfiMs = firstItemAt === null ? null : Math.max(0, firstItemAt - startedAt);
    const pass1Ms = Math.max(0, pass1EmittedAt - startedAt);
    const built = buildPass1Result(
      streamed.length > 0 ? null : parsedItems,
      streamed,
      startedAt,
      ttfiMs,
      pass1Ms,
      modelId,
      args.scene,
    );
    // Single call carried the frame + will carry clinical enrichment.
    built.meta.mode = 'vision';
    built.meta.ttfiMs = ttfiMs;
    built.meta.pass1Ms = pass1Ms;
    built.meta.totalMs = pass1Ms;
    built.meta.failoverFrom = traceState.failoverFrom;
    pass1Result = built;
    try {
      args.onEvent({
        type: 'pass1_complete',
        manifest: liveCompareResultToManifest(built),
        meta: {
          ttfiMs,
          pass1Ms,
          latencyMs: built.meta.latencyMs,
          itemCount: built.items.length,
          model: modelId,
          failoverFrom: traceState.failoverFrom,
          totalMs: pass1Ms,
        },
      });
    } catch { /* event delivery must never break the scan */ }
    return built;
  };

  let raw: any = null;
  let callError: any = null;
  // Single-call stall guards: fail over the bucket if the first item has not
  // landed within 10s (env-overridable), and bound the whole call at 25s so a
  // stream that stalls after items can still be salvaged/degraded.
  const singleTimeoutMs = positiveTimeout(
    args.singleCallTimeoutMs ?? process.env.LIVE_COMPARE_SINGLE_CALL_TIMEOUT_MS,
    LIVE_COMPARE_DEFAULT_SINGLE_CALL_TIMEOUT_MS,
  );
  const singleFirstItemTimeoutMs = positiveTimeout(
    args.singleCallFirstItemTimeoutMs ?? process.env.LIVE_COMPARE_FIRST_ITEM_TIMEOUT_MS,
    LIVE_COMPARE_DEFAULT_FIRST_ITEM_TIMEOUT_MS,
  );
  try {
    const callPromise = Promise.resolve().then(() => callScanWithQuotaFailover({
      primaryModel: modelId,
      // Once an item has streamed a second stream would duplicate it, so a
      // stall failover is only allowed before the first item lands.
      canRetry: () => streamed.length === 0,
      attemptTimeoutMs: singleFirstItemTimeoutMs,
      attemptTimeoutLabel: 'single_first_item_timeout',
      clearAttemptTimeoutOnProgress: true,
      onModelUsed: (model) => {
        modelId = model;
        traceState.answeredModel = model;
      },
      onFailover: (from, to, error) => traceFailover(traceState, from, to, error),
      call: (failoverModel, attempt) => {
        const parser = new LiveCompareItemStreamParser();
        return args.callUnifiedLLM({
      modelId: failoverModel,
      systemInstruction,
      promptText: buildLiveCompareSinglePassPrompt({
        imageCount: imagePayloads.length,
        userMessage: args.userMessage,
        knownLabels: args.knownLabels,
      }),
      imagePayloads,
      responseMimeType: 'application/json',
      responseSchema: foodCompareLiveSinglePassResponseSchema,
      maxOutputTokens: args.maxOutputTokens ?? 8192,
      temperature: 0.1,
      skipThinking: true,
      logStagePrefix: 'compare_live_single',
      onStream: (chunk: string, isThought?: boolean) => {
        if (isThought || !chunk) return;
        if (attempt && !attempt.isActive()) return;
        const items = parser.push(chunk);
        for (const item of items) {
          if (firstItemAt === null) firstItemAt = Date.now();
          // First complete item landed: clear the first-item stall timer; the
          // outer total deadline still bounds enrichment.
          attempt?.markProgress();
          streamed.push(item);
          try {
            args.onEvent({
              type: 'item',
              item,
              elapsedMs: Math.max(0, Date.now() - startedAt),
            });
          } catch { /* ignore */ }
        }
        // Emit the coarse manifest the instant items[] closes, while ranked[]
        // is still streaming in the same response (single-call progressive).
        if (!pass1Emitted && parser.itemsClosed) {
          emitPass1(null);
        }
      },
        });
      },
    }));
    callPromise.catch(() => { /* timeout race handled below; avoid unhandled rejection */ });
    raw = await withTimeout(callPromise, singleTimeoutMs, 'single_call_timeout');
  } catch (err) {
    callError = err;
    // If complete items already streamed, still render the coarse manifest.
    if (streamed.length === 0) throw err;
  }

  let parsed: any = null;
  if (raw != null) {
    try { parsed = parseModelJson(raw); } catch { parsed = null; }
  }
  const parsedItems = Array.isArray(parsed?.items) ? parsed.items : null;
  const pass1 = emitPass1(parsedItems);

  // Empty scene (or caller disabled enrichment): keep the lean pass1 event only.
  if (args.runPass2 === false || pass1.items.length === 0) {
    traceState.answeredModel = modelId;
    emitTraceFromMeta(traceState, pass1.meta, { itemCount: pass1.items.length });
    return { pass1 };
  }

  const emitDegradedPass2 = async (errorText: string): Promise<LiveCompareScanResult> => {
    const now = Date.now();
    const degraded: LiveCompareScanResult = {
      ...pass1,
      meta: {
        ...pass1.meta,
        ttfiMs: pass1.meta.ttfiMs ?? null,
        pass1Ms: pass1.meta.pass1Ms,
        pass2Ms: Math.max(0, now - (pass1EmittedAt || startedAt)),
        totalMs: Math.max(0, now - startedAt),
        failoverFrom: traceState.failoverFrom,
        degraded: true,
        error: errorText.slice(0, 240),
      },
    };
    await args.onEvent({
      type: 'pass2_complete',
      manifest: liveCompareResultToManifest(degraded),
      meta: {
        pass2Ms: degraded.meta.pass2Ms,
        totalMs: degraded.meta.totalMs,
        rankedCount: degraded.ranked.length,
        model: modelId,
        mode: 'vision',
        failoverFrom: traceState.failoverFrom,
        ttfiMs: degraded.meta.ttfiMs ?? null,
        pass1Ms: degraded.meta.pass1Ms ?? null,
        degraded: true,
        error: degraded.meta.error,
      } as any,
    });
    traceState.answeredModel = modelId;
    emitTraceFromMeta(traceState, degraded.meta, {
      itemCount: degraded.items.length,
      error: degraded.meta.error,
    });
    return degraded;
  };

  if (!parsed) {
    const degraded = await emitDegradedPass2(String((callError as any)?.message || callError || 'single_pass_enrichment_unparsed'));
    return { pass1, pass2: degraded };
  }

  const pass2Start = pass1EmittedAt || startedAt;
  const pass2 = mergePass2Enrichment(pass1, parsed, startedAt, pass2Start, modelId, 'vision', args.scene);
  const doneAt = Date.now();
  pass2.meta.ttfiMs = pass1.meta.ttfiMs ?? null;
  pass2.meta.pass1Ms = pass1.meta.pass1Ms;
  pass2.meta.pass2Ms = Math.max(0, doneAt - pass2Start);
  pass2.meta.totalMs = Math.max(0, doneAt - startedAt);
  pass2.meta.latencyMs = pass2.meta.totalMs;
  pass2.meta.failoverFrom = traceState.failoverFrom;
  await args.onEvent({
    type: 'pass2_complete',
    manifest: liveCompareResultToManifest(pass2),
    meta: {
      pass2Ms: pass2.meta.pass2Ms,
      totalMs: pass2.meta.totalMs,
      rankedCount: pass2.ranked.length,
      model: modelId,
      mode: 'vision',
      failoverFrom: traceState.failoverFrom,
      ttfiMs: pass2.meta.ttfiMs ?? null,
      pass1Ms: pass2.meta.pass1Ms ?? null,
      enrichmentMs: pass2.meta.pass2Ms,
      ...(callError ? { degraded: true, error: String((callError as any)?.message || callError).slice(0, 240) } : {}),
    } as any,
  });
  traceState.answeredModel = modelId;
  emitTraceFromMeta(traceState, {
    ...pass2.meta,
    ...(callError ? { error: String((callError as any)?.message || callError).slice(0, 240) } : {}),
  }, { itemCount: pass2.items.length });
  return { pass1, pass2 };
}

/**
 * Two-pass progressive scan:
 *   1. Lean Pass 1 streams through generateContentStream; each complete items[]
 *      object emits `{type:'item'}` immediately, then `{type:'pass1_complete'}`
 *      with the coarse manifest for instant canvas + Gemini Live highlight ids.
 *   2. Pass 2 runs asynchronously right after Pass 1 (text-only by default;
 *      optional vision+text) and emits `{type:'pass2_complete'}` with exact
 *      10-key allowance nutrients, short_reason and re-ranked levels.
 *
 * Evaluation-only: no barcode / Open Food Facts / external catalog calls.
 */
export async function runLiveCompareScanStream(
  args: LiveCompareStreamScanArgs,
): Promise<{ pass1: LiveCompareScanResult; pass2?: LiveCompareScanResult }> {
  const startedAt = Date.now();
  const imagePayloads = (Array.isArray(args.imagePayloads) ? args.imagePayloads : []).filter(Boolean);
  if (imagePayloads.length === 0) throw new Error('runLiveCompareScanStream: at least one image payload is required');
  if (typeof args.callUnifiedLLM !== 'function') throw new Error('runLiveCompareScanStream: callUnifiedLLM is required');
  const traceState = makeTraceState(args, startedAt);
  if (args.singleCall) {
    try {
      return await runLiveCompareScanSingleCallStream(args, traceState);
    } catch (err) {
      emitTraceError(traceState, err);
      throw err;
    }
  }
  let modelId = modelIdOf(args);
  const pass1SystemInstruction = buildLiveCompareContext(args, foodCompareLivePass1SystemInstruction);

  const streamed: Pass1StreamItem[] = [];
  let firstItemAt: number | null = null;
  let raw: any;
  const pass1TimeoutMs = positiveTimeout(
    args.pass1TimeoutMs ?? process.env.LIVE_COMPARE_PASS1_TIMEOUT_MS,
    LIVE_COMPARE_DEFAULT_PASS1_TIMEOUT_MS,
  );
  try {
    const callPromise = Promise.resolve().then(() => callScanWithQuotaFailover({
      primaryModel: modelId,
      canRetry: () => streamed.length === 0,
      // A Pass-1 call that stalls before the first item advances to the next
      // available bucket instead of wedging the shelf scan.
      attemptTimeoutMs: pass1TimeoutMs,
      attemptTimeoutLabel: 'pass1_timeout',
      onModelUsed: (model) => {
        modelId = model;
        traceState.answeredModel = model;
      },
      onFailover: (from, to, error) => traceFailover(traceState, from, to, error),
      call: (failoverModel, attempt) => {
        const parser = new LiveCompareItemStreamParser();
        return args.callUnifiedLLM({
      modelId: failoverModel,
      systemInstruction: pass1SystemInstruction,
      promptText: buildLiveComparePass1Prompt({
        imageCount: imagePayloads.length,
        userMessage: args.userMessage,
        knownLabels: args.knownLabels,
      }),
      imagePayloads,
      responseMimeType: 'application/json',
      responseSchema: foodCompareLivePass1ResponseSchema,
      maxOutputTokens: args.maxOutputTokens ?? 2048,
      temperature: 0.1,
      skipThinking: true,
      logStagePrefix: 'compare_live_pass1',
      onStream: (chunk: string, isThought?: boolean) => {
        if (isThought || !chunk) return;
        if (attempt && !attempt.isActive()) return;
        const items = parser.push(chunk);
        for (const item of items) {
          if (firstItemAt === null) firstItemAt = Date.now();
          streamed.push(item);
          try {
            args.onEvent({
              type: 'item',
              item,
              elapsedMs: Math.max(0, Date.now() - startedAt),
            });
          } catch { /* event delivery must never break the scan */ }
        }
      },
        });
      },
    }));
    callPromise.catch(() => { /* timeout race handled below; avoid unhandled rejection */ });
    raw = await callPromise;
  } catch (err) {
    // If at least one complete item already streamed, keep the coarse manifest
    // usable (Pass 2 enrichment can still finish) instead of dropping the scan.
    if (streamed.length === 0) {
      emitTraceError(traceState, err);
      throw err;
    }
    raw = null;
  }
  const pass1DoneAt = Date.now();
  const pass1Ms = Math.max(0, pass1DoneAt - startedAt);
  const ttfiMs = firstItemAt === null ? null : Math.max(0, firstItemAt - startedAt);
  let parsed: any = null;
  try {
    parsed = parseModelJson(raw);
  } catch {
    parsed = null;
  }
  const pass1 = buildPass1Result(
    Array.isArray(parsed?.items) ? parsed.items : null,
    streamed,
    startedAt,
    ttfiMs,
    pass1Ms,
    modelId,
    args.scene,
  );
  pass1.meta.mode = args.pass2Vision ? 'vision' : 'text';
  pass1.meta.failoverFrom = traceState.failoverFrom;
  await args.onEvent({
    type: 'pass1_complete',
    manifest: liveCompareResultToManifest(pass1),
    meta: {
      ttfiMs,
      pass1Ms,
      totalMs: pass1Ms,
      latencyMs: pass1.meta.latencyMs,
      itemCount: pass1.items.length,
      model: modelId,
      failoverFrom: traceState.failoverFrom,
    },
  });

  if (args.runPass2 === false || pass1.items.length === 0) {
    traceState.answeredModel = modelId;
    emitTraceFromMeta(traceState, pass1.meta, {
      itemCount: pass1.items.length,
      totalMs: pass1Ms,
    });
    return { pass1 };
  }

  const pass2Start = Date.now();
  const pass2Vision = args.pass2Vision === true;
  const pass2SystemInstruction = buildLiveCompareContext(args, foodCompareLivePass2SystemInstruction);
  let pass2: LiveCompareScanResult | null = null;
  const pass2TimeoutMs = positiveTimeout(
    args.pass2TimeoutMs ?? process.env.LIVE_COMPARE_PASS2_TIMEOUT_MS,
    12000,
  );
  try {
    const pass2Call = Promise.resolve().then(() => callScanWithQuotaFailover({
      primaryModel: modelId,
      onModelUsed: (model) => {
        modelId = model;
        traceState.answeredModel = model;
      },
      onFailover: (from, to, error) => traceFailover(traceState, from, to, error),
      call: (failoverModel) => args.callUnifiedLLM({
      modelId: failoverModel,
      systemInstruction: pass2SystemInstruction,
      promptText: buildLiveComparePass2Prompt({
        items: pass1.items.map((it) => ({ id: it.id, label: it.label })),
        userMessage: args.userMessage,
        withVision: pass2Vision,
      }),
      imagePayloads: pass2Vision ? imagePayloads : [],
      responseMimeType: 'application/json',
      responseSchema: foodCompareLivePass2ResponseSchema,
      maxOutputTokens: args.maxOutputTokens ?? 4096,
      temperature: 0.1,
      skipThinking: true,
      logStagePrefix: 'compare_live_pass2',
      }),
    }));
    pass2Call.catch(() => { /* timeout race handled below; avoid unhandled rejection */ });
    const pass2Raw = await withTimeout(pass2Call, pass2TimeoutMs, 'pass2_timeout');
    const parsed2 = parseModelJson(pass2Raw);
    pass2 = mergePass2Enrichment(pass1, parsed2, startedAt, pass2Start, modelId, pass2Vision ? 'vision' : 'text', args.scene);
  } catch (err: any) {
    // Pass 1 is already usable; report the degraded enrichment honestly and
    // keep the coarse manifest on screen rather than dropping the scan.
    pass2 = {
      ...pass1,
      meta: {
        ...pass1.meta,
        pass2Ms: Math.max(0, Date.now() - pass2Start),
        totalMs: Math.max(0, Date.now() - startedAt),
        degraded: true,
        error: String(err?.message || err || 'pass2_failed').slice(0, 240),
      },
    };
  }
  pass2.meta.failoverFrom = traceState.failoverFrom;
  await args.onEvent({
    type: 'pass2_complete',
    manifest: liveCompareResultToManifest(pass2),
    meta: {
      pass2Ms: pass2.meta.pass2Ms,
      totalMs: pass2.meta.totalMs ?? Math.max(0, Date.now() - startedAt),
      rankedCount: pass2.ranked.length,
      model: modelId,
      mode: pass2Vision ? 'vision' : 'text',
      failoverFrom: traceState.failoverFrom,
      ttfiMs: pass1.meta.ttfiMs ?? null,
      pass1Ms: pass1.meta.pass1Ms ?? null,
      ...(pass2.meta.degraded ? { degraded: true, error: pass2.meta.error } : {}),
    } as any,
  });
  traceState.answeredModel = modelId;
  emitTraceFromMeta(traceState, pass2.meta, { itemCount: pass2.items.length });
  return { pass1, pass2 };
}
