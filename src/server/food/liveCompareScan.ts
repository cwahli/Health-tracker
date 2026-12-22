import { buildNutritionTargetStatus, pickExplicitTargets } from '../../utils/nutritionTargetStatus.js';
import { withScoutLanguage } from '../../utils/i18n.js';
import { buildScoutPersonalizationBlock } from '../../../agents/scoutInstructions.js';
import { getCurrentDateInTimezone } from '../domain/healthTrackerDomain.js';
import { foodCompareLiveSystemInstruction, buildLiveComparePrompt } from './liveCompareInstructions.js';
import { foodCompareLiveResponseSchema } from './liveCompareSchema.js';

/**
 * Contract #934 / M0a #935 — fast, output-capped, item-level Compare scan.
 *
 * Pure orchestration: builds the live Mode D instruction (reusing
 * buildNutritionTargetStatus), calls the injected LLM once, then normalizes
 * and caps the response. It performs no network I/O of its own and knows no
 * barcode / Open Food Facts / external catalog path.
 */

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
  engine?: any;
  maxOutputTokens?: number;
  callUnifiedLLM: (args: any) => Promise<any>;
}

function clampInt(v: any, min: number, max: number, fallback: number): number {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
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

  const systemInstruction =
    withScoutLanguage(foodCompareLiveSystemInstruction, args.userProfile?.language) +
    (personalization ? `\n${personalization}` : '') +
    (nutritionTargetStatus ? `\n${nutritionTargetStatus}` : '');

  const raw = await args.callUnifiedLLM({
    modelId: (typeof args.engine === 'object' ? args.engine?.name || args.engine?.model : args.engine) || 'gemini-3.5-flash-lite',
    systemInstruction,
    promptText: buildLiveComparePrompt({
      imageCount: imagePayloads.length,
      topN,
      worstCallouts,
      userMessage: args.userMessage,
    }),
    imagePayloads,
    responseMimeType: 'application/json',
    responseSchema: foodCompareLiveResponseSchema,
    maxOutputTokens: args.maxOutputTokens ?? 8192,
    temperature: 0.1,
    skipThinking: true,
    logStagePrefix: 'compare_live',
  });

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

  const recommendedId = itemsById.has(String(parsed?.recommendedId))
    ? String(parsed.recommendedId)
    : ranked[0]?.id || items[0]?.id || '';

  return {
    items,
    ranked,
    summary: String(parsed?.summary || '').trim().slice(0, 600),
    recommendedId,
    meta: {
      latencyMs: Date.now() - started,
      topN,
      worstCallouts,
      droppedRanked,
    },
  };
}
