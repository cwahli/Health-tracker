/**
 * Contract #934 Step 2 — async 1280 px Background Shelf Refiner.
 *
 * Pure TypeScript (fetch injected): one low-priority `mode:'refine'` request
 * at a time, never blocking the foreground scan or a manual Rescan. After a
 * foreground scan lands on a sharp frame with >=1 item, the overlay enqueues a
 * refine pass with the 1280 px sharp snapshot + the items already found on
 * that shelf; the delta (missed foods + specific label upgrades) merges
 * silently into the keyframe manifest + SessionInventory.
 */
import {
  labelsMatch,
  type RefinementOutcome,
  type SessionInventory,
  type SessionInventoryItem,
} from './sessionInventory.js';
import type { LiveCompareBox2d, LiveCompareManifestData } from '../components/LiveCompare/liveCompareCanvas.js';

/** Long edge of the sharp snapshot sent to the refiner. */
export const REFINE_SNAPSHOT_LONG_EDGE = 1280;
/** One refine pass per shelf angle is the contract maximum. */
export const MAX_REFINE_PASSES_PER_SHELF = 1;
/** Max items already reported as on-shelf (server also caps at 30). */
export const MAX_REFINE_ALREADY_FOUND = 30;

export interface RefineShelfItem {
  id: string;
  label: string;
  box_2d: [number, number, number, number];
  confidence?: string;
}

export interface RefineShelfTarget {
  keyframeId: string;
  section?: string;
  /** 1280 px sharp JPEG data URL captured from the video at refine enqueue. */
  imageDataUrl: string;
  /** Items already found on this shelf by the foreground scan. */
  alreadyFoundOnShelf: RefineShelfItem[];
  knownLabels: string[];
  /** Optional pose for logs/tests. */
  pose?: { camX: number; camY: number };
}

export interface RefineApiNewItem {
  id?: string;
  label?: string;
  box_2d?: [number, number, number, number];
  rank?: number | null;
  level?: string;
  approxNutrients?: Record<string, number>;
  calories?: number | null;
  short_reason?: string;
}

export interface RefineApiUpgrade {
  id: string;
  label: string;
}

export interface RefineApiResponse {
  newItems?: RefineApiNewItem[];
  upgrades?: RefineApiUpgrade[];
  unresolvedIds?: string[];
  summary?: string;
  meta?: {
    mode?: string;
    latencyMs?: number;
    model?: string;
    failoverFrom?: string | null;
    backfilledCount?: number;
    upgradedCount?: number;
    remainingCoarseCount?: number;
  };
  error?: string;
}

export interface RefineResultInfo {
  keyframeId: string;
  mode: 'refine';
  backfilledCount: number;
  upgradedCount: number;
  dedupedCount: number;
  remainingCoarseCount: number;
  latencyMs: number;
  totalMs: number;
  model: string | null;
  failoverFrom: string | null;
  complete: boolean;
  outcome: RefinementOutcome;
  addedItemIds: string[];
  upgradedItemIds: string[];
}

export interface RefineErrorInfo {
  keyframeId: string;
  error: string;
  latencyMs: number;
  status?: number;
}

export interface BackgroundRefinerArgs {
  inventory: SessionInventory;
  endpoint?: string;
  fetchImpl?: typeof fetch;
  engine?: unknown;
  profile?: unknown;
  /** Client-side request timeout (keeps a hung refine from pinning the slot). */
  timeoutMs?: number;
  now?: () => number;
  onStart?: (keyframeId: string) => void;
  onResult?: (info: RefineResultInfo) => void;
  onError?: (info: RefineErrorInfo) => void;
}

/** Build the JSON body for POST /api/gemini/food-compare-live mode:'refine'. */
export function buildRefineRequestPayload(
  target: RefineShelfTarget,
  options: { engine?: unknown; profile?: unknown; timeoutMs?: number } = {},
): Record<string, unknown> {
  const alreadyFound = (target.alreadyFoundOnShelf || [])
    .filter((it) => it && typeof it.id === 'string' && typeof it.label === 'string')
    .slice(0, MAX_REFINE_ALREADY_FOUND)
    .map((it) => ({
      id: it.id,
      label: it.label.slice(0, 120),
      box_2d: Array.isArray(it.box_2d) ? it.box_2d.slice(0, 4).map((n) => Number(n) || 0) : undefined,
      confidence: it.confidence,
    }));
  const body: Record<string, unknown> = {
    mode: 'refine',
    image: target.imageDataUrl,
    alreadyFoundOnShelf: alreadyFound,
    knownLabels: Array.isArray(target.knownLabels)
      ? target.knownLabels.filter((l) => typeof l === 'string').slice(0, 25)
      : [],
    stream: false,
  };
  if (options.engine) body.engine = options.engine;
  if (options.profile) body.profile = options.profile;
  if (Number.isFinite(Number(options.timeoutMs))) body.timeoutMs = Number(options.timeoutMs);
  return body;
}

/** Build `alreadyFoundOnShelf` from a keyframe manifest + inventory rows. */
export function buildAlreadyFoundOnShelf(
  manifest: LiveCompareManifestData | null | undefined,
  inventory?: SessionInventory | null,
  keyframeId?: string | null,
): RefineShelfItem[] {
  if (!manifest) return [];
  return manifest.items.slice(0, MAX_REFINE_ALREADY_FOUND).map((it) => {
    const invItem: SessionInventoryItem | null = inventory && keyframeId
      ? inventory.findItem(keyframeId, it.id)
      : null;
    return {
      id: it.id,
      label: it.label,
      box_2d: [...it.box_2d] as [number, number, number, number],
      ...(invItem ? { confidence: invItem.confidence } : {}),
    };
  });
}

/**
 * Merge a refine API response into the inventory (and through it the keyframe
 * manifest). Returns the outcome plus counts for trace/HUD. Never duplicates:
 * new items that match an existing row through the bilingual/synonym matcher
 * are counted as deduped instead of appended.
 */
export function mergeRefineResponse(
  inventory: SessionInventory,
  keyframeId: string,
  response: RefineApiResponse,
  options: { nowMs?: number; frameQuality?: number } = {},
): RefineResultInfo {
  const rawNew = Array.isArray(response?.newItems) ? response.newItems : [];
  const rawUpgrades = Array.isArray(response?.upgrades) ? response.upgrades : [];
  const rawUnresolved = Array.isArray(response?.unresolvedIds) ? response.unresolvedIds : [];
  const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();

  const outcome = inventory.applyRefinement({
    keyframeId,
    newItems: rawNew
      .filter((it) => it && String(it.label || '').trim())
      .map((it) => ({
        label: String(it.label || '').trim(),
        box_2d: (Array.isArray(it.box_2d) ? it.box_2d : [0, 0, 0, 0]) as [number, number, number, number],
        approxNutrients: it.approxNutrients,
        calories: it.calories,
        short_reason: it.short_reason,
        level: it.level,
        rank: it.rank,
      })),
    upgrades: rawUpgrades
      .filter((up) => up && String(up.id || '').trim() && String(up.label || '').trim())
      .map((up) => ({ id: String(up.id), label: String(up.label) })),
    // Contract: complete when refine leaves 0 missed + 0 remaining coarse.
    // Every returned new item is merged/deduped (nothing missed remains), so
    // missedCount is 0; unresolved coarse ids still block completion.
    missedCount: 0,
    remainingCoarseCount: rawUnresolved.length,
    frameQuality: options.frameQuality,
    refinedAtMs: nowMs,
  });

  const remainingCoarseCount = rawUnresolved.length > 0
    ? rawUnresolved.length
    : inventory.countCoarseItems(keyframeId);
  const meta = response?.meta || {};
  return {
    keyframeId,
    mode: 'refine',
    backfilledCount: outcome.addedItemIds.length,
    upgradedCount: outcome.upgradedItemIds.length,
    dedupedCount: outcome.dedupedCount,
    remainingCoarseCount,
    latencyMs: Number.isFinite(Number(meta.latencyMs)) ? Number(meta.latencyMs) : 0,
    totalMs: Number.isFinite(Number(meta.latencyMs)) ? Number(meta.latencyMs) : 0,
    model: typeof meta.model === 'string' ? meta.model : null,
    failoverFrom: typeof meta.failoverFrom === 'string' ? meta.failoverFrom : null,
    complete: outcome.complete,
    outcome,
    addedItemIds: outcome.addedItemIds,
    upgradedItemIds: outcome.upgradedItemIds,
  };
}

/**
 * Single-flight background refiner queue. Max 1 refine in flight; new targets
 * for the same shelf are coalesced, completed shelves are never re-refined,
 * and every failure is non-fatal (foreground scan and Rescan are untouched).
 */
export class BackgroundRefiner {
  private readonly inventory: SessionInventory;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly engine?: unknown;
  private readonly profile?: unknown;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly onStart?: (keyframeId: string) => void;
  private readonly onResult?: (info: RefineResultInfo) => void;
  private readonly onError?: (info: RefineErrorInfo) => void;

  private queue: RefineShelfTarget[] = [];
  private inFlight: { keyframeId: string; startedAtMs: number } | null = null;
  private inFlightController: AbortController | null = null;
  private disposed = false;

  constructor(args: BackgroundRefinerArgs) {
    this.inventory = args.inventory;
    this.endpoint = args.endpoint || '/api/gemini/food-compare-live';
    this.fetchImpl = args.fetchImpl
      || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : (async () => {
        throw new Error('fetch unavailable');
      }) as unknown as typeof fetch);
    this.engine = args.engine;
    this.profile = args.profile;
    this.timeoutMs = Number.isFinite(Number(args.timeoutMs)) ? Math.max(1000, Number(args.timeoutMs)) : 20000;
    this.now = args.now || (() => Date.now());
    this.onStart = args.onStart;
    this.onResult = args.onResult;
    this.onError = args.onError;
  }

  get busy(): boolean {
    return this.inFlight !== null;
  }

  get inFlightKeyframeId(): string | null {
    return this.inFlight?.keyframeId || null;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  /** Enqueue a refine pass. Returns false when skipped (complete/duplicate/busy). */
  enqueue(target: RefineShelfTarget): boolean {
    if (this.disposed || !target?.keyframeId) return false;
    if (!target.imageDataUrl) return false;
    if (!this.inventory.canRefineShelf(target.keyframeId)) return false;
    if (this.inFlight && this.inFlight.keyframeId === target.keyframeId) return false;
    if (this.queue.some((q) => q.keyframeId === target.keyframeId)) return false;
    // Cap the waiting queue at 2 shelves; drop the oldest pending target.
    if (this.queue.length >= 2) this.queue.shift();
    this.queue.push(target);
    this.pump();
    return true;
  }

  private pump(): void {
    if (this.disposed || this.inFlight) return;
    const next = this.queue.shift();
    if (!next) return;
    if (!this.inventory.canRefineShelf(next.keyframeId)) return;
    this.inFlight = { keyframeId: next.keyframeId, startedAtMs: this.now() };
    try { this.onStart?.(next.keyframeId); } catch { /* callback must not break */ }
    void this.run(next)
      .catch(() => { /* handled in run */ })
      .finally(() => {
        this.inFlight = null;
        if (!this.disposed) this.pump();
      });
  }

  private async run(target: RefineShelfTarget): Promise<void> {
    const started = this.now();
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.inFlightController = controller;
    const timer = controller ? setTimeout(() => {
      try { controller.abort(new Error('refine_timeout')); } catch { /* ignore */ }
    }, this.timeoutMs) : null;
    try {
      const payload = buildRefineRequestPayload(target, {
        engine: this.engine,
        profile: this.profile,
        timeoutMs: Math.max(2000, this.timeoutMs - 500),
      });
      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw Object.assign(new Error(`refine_http_${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`), {
          status: res.status,
        });
      }
      const json = await res.json() as RefineApiResponse;
      if (json && typeof json === 'object' && typeof json.error === 'string' && json.error) {
        throw new Error(json.error.slice(0, 180));
      }
      const merged = mergeRefineResponse(this.inventory, target.keyframeId, json || {}, {
        nowMs: this.now(),
      });
      merged.latencyMs = merged.latencyMs || Math.max(0, this.now() - started);
      merged.totalMs = Math.max(0, this.now() - started);
      try { this.onResult?.(merged); } catch { /* callback must not break */ }
    } catch (err: any) {
      // A cancelled pass (foreground scan or dispose) is intentional: no error UI.
      const intentional = this.inFlightController !== controller;
      if (!intentional) {
        const info: RefineErrorInfo = {
          keyframeId: target.keyframeId,
          error: String(err?.message || err).slice(0, 180),
          latencyMs: Math.max(0, this.now() - started),
          ...(Number.isFinite(Number(err?.status)) ? { status: Number(err.status) } : {}),
        };
        try { this.onError?.(info); } catch { /* callback must not break */ }
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (this.inFlightController === controller) this.inFlightController = null;
    }
  }

  /**
   * Abort the in-flight pass and drop every queued one. Called when a
   * foreground scan starts so OpenKodo's single slot is 100% free for it.
   * Intentional aborts do not surface through onError.
   */
  cancelAll(reason = 'foreground_scan'): number {
    const dropped = this.queue.length + (this.inFlight ? 1 : 0);
    this.queue = [];
    const controller = this.inFlightController;
    // Null first: the run's catch treats a detached controller as intentional.
    this.inFlightController = null;
    if (controller) {
      try { controller.abort(new Error(reason)); } catch { /* ignore */ }
    }
    return dropped;
  }

  dispose(): void {
    this.disposed = true;
    this.queue = [];
    try { this.inFlightController?.abort(new Error('refiner_disposed')); } catch { /* ignore */ }
    this.inFlightController = null;
  }
}

/** Convenience: enqueue a refine pass for a shelf when it has >=1 item + snapshot. */
export function enqueueShelfRefinement(args: {
  refiner: BackgroundRefiner;
  inventory: SessionInventory;
  keyframeId: string;
  manifest: LiveCompareManifestData | null | undefined;
  imageDataUrl: string | null | undefined;
  knownLabels: string[];
  section?: string;
}): boolean {
  const { refiner, inventory, keyframeId, manifest, imageDataUrl } = args;
  if (!keyframeId || !imageDataUrl || !manifest) return false;
  if (manifest.items.length < 1) return false;
  return refiner.enqueue({
    keyframeId,
    section: args.section,
    imageDataUrl,
    alreadyFoundOnShelf: buildAlreadyFoundOnShelf(manifest, inventory, keyframeId),
    knownLabels: Array.isArray(args.knownLabels) ? args.knownLabels : [],
  });
}

export { labelsMatch, type LiveCompareBox2d };