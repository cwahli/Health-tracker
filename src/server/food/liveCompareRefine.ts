/**
 * Contract #934 90% recall — background 1280 px second-look shelf refiner.
 *
 * Reuses the same OpenKodo/Gemini failover helpers as the foreground scan but
 * returns only a delta: missed items + readable label upgrades + remaining
 * unresolved coarse ids. Pure orchestration (transport injected by the route).
 */
import {
  buildLiveCompareContext,
  callScanWithQuotaFailover,
  emitLiveCompareScanTrace,
  isGenericContainerLabel,
  normalizeApproxNutrients,
  normalizeBox2d,
  type LiveCompareItem,
  type LiveCompareRanked,
  type LiveCompareScanArgs,
} from './liveCompareScan.js';
import {
  foodCompareLiveRefineSystemInstruction,
  buildLiveCompareRefinePrompt,
  type LiveCompareRefineExistingItem,
} from './liveCompareInstructions.js';
import { foodCompareLiveRefineResponseSchema } from './liveCompareSchema.js';
import { canonicalLabelText, labelSegments } from '../../../src/liveCompare/sessionInventory.js';

export interface LiveCompareRefineArgs extends Omit<LiveCompareScanArgs, 'callUnifiedLLM'> {
  alreadyFoundOnShelf: LiveCompareRefineExistingItem[];
  callUnifiedLLM: (args: any) => Promise<any>;
  timeoutMs?: number;
}

export interface LiveCompareRefineNewItem {
  id: string;
  label: string;
  box_2d: [number, number, number, number];
  rank: number | null;
  level: LiveCompareRanked['level'];
  approxNutrients: Record<string, number>;
  short_reason: string;
}

export interface LiveCompareRefineResult {
  newItems: LiveCompareRefineNewItem[];
  upgrades: Array<{ id: string; label: string }>;
  unresolvedIds: string[];
  summary: string;
  meta: {
    mode: 'refine';
    latencyMs: number;
    model: string;
    failoverFrom: string | null;
    backfilledCount: number;
    upgradedCount: number;
    remainingCoarseCount: number;
  };
}

function parseJson(raw: any): any {
  let value = raw;
  if (value && typeof value === 'object' && typeof value.text === 'string') value = value.text;
  if (value && typeof value === 'object' && typeof value.response?.text === 'string') value = value.response.text;
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value !== 'string') return value;
  if (typeof value !== 'string') throw new Error('runLiveCompareRefine: model output was not text or JSON');
  let text = value.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error('runLiveCompareRefine: model output was not valid JSON');
  }
}

function modelIdOf(args: Pick<LiveCompareScanArgs, 'engine'>): string {
  return (typeof args.engine === 'object'
    ? args.engine?.name || args.engine?.model
    : args.engine) || 'gemini-3.5-flash-lite';
}

function normaliseLevel(raw: any): LiveCompareRanked['level'] {
  const v = String(raw || '').toLowerCase();
  return v === 'good' || v === 'warning' || v === 'alert' ? v : 'neutral';
}

function cleanLabel(raw: any): string {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

/** Unique comparable identity: canonical whole label + all bilingual segments. */
function labelIdentity(label: string): string {
  const segments = labelSegments(label)
    .map((s) => canonicalLabelText(s))
    .filter(Boolean)
    .sort();
  return segments.length ? segments.join('|') : canonicalLabelText(label);
}

export async function runLiveCompareRefine(args: LiveCompareRefineArgs): Promise<LiveCompareRefineResult> {
  const started = Date.now();
  const imagePayloads = (Array.isArray(args.imagePayloads) ? args.imagePayloads : []).filter(Boolean);
  if (imagePayloads.length === 0) throw new Error('runLiveCompareRefine: at least one image payload is required');
  if (typeof args.callUnifiedLLM !== 'function') throw new Error('runLiveCompareRefine: callUnifiedLLM is required');
  const existing = Array.isArray(args.alreadyFoundOnShelf)
    ? args.alreadyFoundOnShelf.filter((it) => it && String(it.id || '').trim())
    : [];
  const existingIds = new Set(existing.map((it) => String(it.id)));
  const existingIdentity = new Set(existing.map((it) => labelIdentity(it.label)).filter(Boolean));

  const systemInstruction = buildLiveCompareContext(args as any, foodCompareLiveRefineSystemInstruction);
  const primaryModel = modelIdOf(args);
  let usedModel = primaryModel;
  let failoverFrom: string | null = null;

  let raw: any;
  try {
    raw = await callScanWithQuotaFailover({
      primaryModel,
      onModelUsed: (model) => { usedModel = model; },
      onFailover: (from, _to, error) => {
        failoverFrom = from;
        void error;
      },
      attemptTimeoutMs: args.timeoutMs ?? 25000,
      attemptTimeoutLabel: 'refine_timeout',
      call: (modelId) => args.callUnifiedLLM({
        modelId,
        systemInstruction,
        promptText: buildLiveCompareRefinePrompt({
          imageCount: imagePayloads.length,
          alreadyFoundOnShelf: existing,
          knownLabels: args.knownLabels,
          userMessage: args.userMessage,
        }),
        imagePayloads,
        responseMimeType: 'application/json',
        responseSchema: foodCompareLiveRefineResponseSchema,
        maxOutputTokens: args.maxOutputTokens ?? 4096,
        temperature: 0.1,
        skipThinking: true,
        logStagePrefix: 'compare_live_refine',
      }),
    });
  } catch (err) {
    emitLiveCompareScanTrace({
      scanId: args.scanId || `refine_${started.toString(36)}`,
      primaryModel,
      answeredModel: usedModel,
      failoverFrom,
      failoverReason: String((err as any)?.message || err).slice(0, 160),
      ttfiMs: null,
      pass1Ms: null,
      pass2Ms: null,
      totalMs: Math.max(0, Date.now() - started),
      itemCount: 0,
      payloadKb: 0,
      knownLabels: Array.isArray(args.knownLabels) ? args.knownLabels.length : 0,
      mode: 'refine',
      backfilledCount: 0,
      upgradedCount: 0,
      remainingCoarseCount: existing.filter((it) => it.confidence === 'coarse').length,
      error: String((err as any)?.message || err).slice(0, 180),
    });
    throw err;
  }

  const parsed = parseJson(raw);
  const seenIds = new Set(existingIds);
  const seenIdentities = new Set(existingIdentity);
  const rawNew = Array.isArray(parsed?.newItems) ? parsed.newItems : [];
  const newItems: LiveCompareRefineNewItem[] = [];
  for (let i = 0; i < rawNew.length && newItems.length < 12; i += 1) {
    const it = rawNew[i] || {};
    const label = cleanLabel(it.label ?? it.name);
    if (!label || isGenericContainerLabel(label)) continue;
    const identity = labelIdentity(label);
    if (!identity || seenIdentities.has(identity)) continue;
    const box = normalizeBox2d(it.box_2d ?? it.box2d);
    if (box[2] - box[0] < 8 || box[3] - box[1] < 8) continue;
    let id = String(it.id || `n${newItems.length + 1}`).trim() || `n${newItems.length + 1}`;
    if (seenIds.has(id)) id = `n${newItems.length + 1}_${i + 1}`;
    while (seenIds.has(id)) id = `${id}_x`;
    seenIds.add(id);
    seenIdentities.add(identity);
    const calories = Number(it.calories ?? it.approxNutrients?.calories);
    const approxNutrients = normalizeApproxNutrients({
      ...(it.approxNutrients && typeof it.approxNutrients === 'object' ? it.approxNutrients : {}),
      ...(Number.isFinite(calories) ? { calories } : {}),
    });
    const rankNum = Number(it.rank);
    newItems.push({
      id,
      label,
      box_2d: box,
      rank: Number.isFinite(rankNum) && rankNum > 0 ? Math.trunc(rankNum) : null,
      level: normaliseLevel(it.level),
      approxNutrients,
      short_reason: String(it.short_reason || '').trim().slice(0, 160),
    });
  }

  const upgrades: Array<{ id: string; label: string }> = [];
  const seenUpgradeIds = new Set<string>();
  for (const rawUp of Array.isArray(parsed?.upgrades) ? parsed.upgrades : []) {
    const id = String(rawUp?.id || '').trim();
    const label = cleanLabel(rawUp?.label);
    if (!id || !label || !existingIds.has(id) || seenUpgradeIds.has(id)) continue;
    if (isGenericContainerLabel(label)) continue;
    seenUpgradeIds.add(id);
    upgrades.push({ id, label });
  }

  const unresolvedIds: string[] = [];
  for (const rawId of Array.isArray(parsed?.unresolvedIds) ? parsed.unresolvedIds : []) {
    const id = String(rawId || '').trim();
    if (!id || !existingIds.has(id) || unresolvedIds.includes(id)) continue;
    unresolvedIds.push(id);
  }

  const totalMs = Math.max(0, Date.now() - started);
  emitLiveCompareScanTrace({
    scanId: args.scanId || `refine_${started.toString(36)}`,
    primaryModel,
    answeredModel: usedModel,
    failoverFrom,
    failoverReason: null,
    ttfiMs: null,
    pass1Ms: totalMs,
    pass2Ms: null,
    totalMs,
    itemCount: newItems.length,
    payloadKb: 0,
    knownLabels: Array.isArray(args.knownLabels) ? args.knownLabels.length : 0,
    mode: 'refine',
    backfilledCount: newItems.length,
    upgradedCount: upgrades.length,
    remainingCoarseCount: unresolvedIds.length,
    error: null,
  });

  return {
    newItems,
    upgrades,
    unresolvedIds,
    summary: String(parsed?.summary || '').trim().slice(0, 400),
    meta: {
      mode: 'refine',
      latencyMs: totalMs,
      model: usedModel,
      failoverFrom,
      backfilledCount: newItems.length,
      upgradedCount: upgrades.length,
      remainingCoarseCount: unresolvedIds.length,
    },
  };
}

/** Convert refine new items to the manifest item shape. */
export function refineNewItemsToManifestItems(items: LiveCompareRefineNewItem[]): LiveCompareItem[] {
  return items.map((it) => ({
    id: it.id,
    label: it.label,
    box_2d: it.box_2d,
    sourceImageIndex: 0,
  }));
}
