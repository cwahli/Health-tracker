import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bug, Camera, Check, Copy, Download, List, Mic, MicOff, RefreshCw, Snowflake, Sun, Trash2, X } from 'lucide-react';
import { translations } from '../../utils/translations';
import {
  GeminiLiveAudioClient,
  isLiveVoiceSupported,
  type LiveAudioClientEvents,
  type LiveToolCall,
} from '../../services/geminiLiveAudioClient';
import { evaluateSharpFrame } from '../../liveCompare/sharpFrameGate';
import { sendStreamingScanRequest } from '../../liveCompare/scanTransport';
import { StationaryBoxHold } from '../../liveCompare/stationaryHold';
import { matchUntrackedFrameToKeyframe } from '../../liveCompare/untrackedKeyframeMatch';
import { computeGyroVisualCalibration } from '../../liveCompare/gyroCalibration';
import {
  createRelockWorkerHandler,
  handleFlakyNetworkScanRetry,
  type RelockFrameResult,
  type RelockWorkerRequest,
  type RelockWorkerResponse,
} from '../../liveCompare/relockManager';
import type { KeyframeInput, ProjectedBox } from '../../liveCompare/trackerWorker';
import {
  box2dToTrackedBox,
  buildOverlayDisplayBoxes,
  canvasPointToVideoPoint,
  computeOffscreenEdgeArrow,
  drawLiveCompareOverlay,
  hitTestOverlayBoxes,
  levelColor,
  levelLabelKey,
  normalizeLiveCompareManifest,
  videoBoxesToCanvasBoxes,
  computeCoverRect,
  canvasPointToVideoPointCover,
  videoBoxesToCanvasBoxesCover,
  dedupeVisibleVsOutOfViewItems,
  resolveV10TrackedViewBoxes,
  drawV10Brackets,
  type V10BracketItem,
  type LiveCompareManifestData,
  type OffscreenEdgeArrow,
  type OverlayDisplayBox,
} from './liveCompareCanvas';
import {
  DEFAULT_SCAN_LONG_EDGE,
  captureVideoFrameDataUrl,
  computeCaptureDimensions,
} from './liveCompareHandoff';
import {
  buildCoarseManifestFromPass1Items,
  parseStreamEventLine,
  type LiveCompareStreamEvent,
  type Pass1StreamItem,
} from '../../liveCompare/progressiveStream';
import {
  latencyAttr,
  summarizeHighlightLatency,
  type HighlightLatencySummary,
} from './liveCompareMetrics';
import { buildBiomarkersNeedingImprovementPayload } from '../../liveCompare/biomarkerContext';
import {
  RollingSharpFrameBuffer,
  evaluateBackgroundScanPolicy,
  shouldActivateScanResult,
  type RollingFrameEntry,
} from '../../liveCompare/movingScan';
import {
  computeItemColor,
  evaluateItemColor,
  createEmptyNutrition,
  defaultBasisForItems,
  detectColourVsLevelConflict,
  resolveDailyTargets,
  type NutrientKey,
  type Per100Values,
  type NutritionBasis,
} from '../../liveCompare/nutritionModel';
import { matchNutritionLabel } from '../../liveCompare/labelMatch';
import {
  LiveCompareV10View,
  type V10GuidanceChevron,
  type V10ViewItem,
} from './LiveCompareV10View';
import { resolveActivityCompareToggle } from './LiveCompareAgentActivity';
import type { DockMessageState } from './LiveCompareDock';
import {
  buildReg6KeyframeReplaceOptions,
  filterV10OverlayRows,
  resolveShelfSectionKey,
  shelfSectionKey,
  shouldCancelStalePanScan,
} from '../../liveCompare/reg6RuntimeHelpers';
export { resolveShelfSectionKey };
import {
  SessionInventory,
  buildCumulativeCompareManifest,
  isFullFrameFallbackBox,
  isGenericConfidenceLabel,
  labelsMatchSemanticUnicode,
  normalisedFrameSharpness,
  resolveInventoryHighlightTargets,
  type KeyframeInventoryRecord,
  type Reg6Observation,
  type SessionInventoryItem,
  type NeedsUserPrompt,
} from '../../liveCompare/sessionInventory';
import {
  SpatialPoseTracker,
  MOVE_ARROWS,
  MOVE_LABEL_KEYS,
  computeTargetGuidance,
  formatDirectionLabel,
  type DirectionGuidance,
  type MoveDirection,
} from '../../liveCompare/spatialNav';
import {
  GYRO_STEADY_EPSILON_DEG,
  GyroCaptureArbiter,
  gyroDirection,
  shiftDegrees,
  supportsDeviceOrientation,
  type YawPitch,
} from '../../liveCompare/gyroCapture';
import {
  clearLiveDebugTrace,
  exportLiveDebugJson,
  formatLiveDebugEvent,
  liveDebugTrace,
  recordLiveDebug,
  subscribeLiveDebugTrace,
  type LiveDebugEvent,
} from '../../liveCompare/liveDebugTrace';
import {
  AgentActivityStore,
  readShowAgentActivityPreference,
  writeShowAgentActivityPreference,
  type AgentActivitySnapshot,
} from '../../liveCompare/agentActivityModel';
import {
  createScanWatchdog,
  isScanTimeoutError,
  raceWithAbort,
  releaseInFlightScanSlot,
  type ScanWatchdog,
} from '../../liveCompare/scanWatchdog';
import {
  LIVE_COMPARE_DEBUG_SYNC_DEBOUNCE_MS,
  LIVE_COMPARE_DEBUG_SYNC_ENDPOINT,
  buildLiveCompareDebugPayload,
  createLiveCompareSessionId,
  formatDebugSyncClock,
  shortLiveCompareSessionId,
} from '../../liveCompare/liveDebugSync';

/**
 * Contract #934 / M1 #937 — Live Spatial Compare overlay (Demo A).
 *
 * Isolated from job lifecycle files: it never touches LogChat submit,
 * loadJobMessages, or src/jobs/*. Evaluation-only: scanning posts one sharp
 * frame to /api/gemini/food-compare-live, persists nothing server-side, and
 * never calls barcode / Open Food Facts / external catalogs.
 */

// Blur gate for tracked projections: on motion-blurred transitions (e.g. a
// fast pan across an empty door/drawer panel) the async tracker result can lag
// one frame and stale boxes would ghost over the new view. Hide projections on
// frames below this Laplacian variance (the same 10fps processing frame the
// tracker consumes) and restore them on the next sharp frame.
const MIN_TRACK_OVERLAY_LAPLACIAN_VAR = 50;

export interface LiveCompareOverlayProps {
  isOpen: boolean;
  onClose: () => void;
  language?: string;
  profile?: any;
  foodLogs?: any[];
  /** Raw biomarker value map (or an already-derived at-risk list). */
  biomarkers?: any;
  biomarkerHistory?: any[];
  /** Opens the existing photo Compare flow (Freeze & Compare / drill-down). */
  onPhotoCompare?: (frozenFrameDataUrl?: string, itemLabel?: string) => void;
  /** Optional callback when a specific item's full analysis is requested. */
  onFullAnalysis?: (args: { item: OverlayDisplayBox; frozenFrameDataUrl?: string }) => void;
  scanEndpoint?: string;
  /** Voice guide is best-effort; tests may disable it. */
  voiceEnabled?: boolean;
  /** Skip the initial automatic scan (embedding/tests can call triggerScan). */
  autoScan?: boolean;
  /** Long edge (px) for scan and frozen-frame JPEG captures. */
  scanLongEdge?: number;
  /** #974 v0.3.2 — Enable reg_6 + tap-to-identify behind default-off flag. */
  reg6Enabled?: boolean;
  /** Override endpoint for tap-to-identify native-res single crop. */
  tapIdentifyEndpoint?: string;
}

type CameraState = 'starting' | 'ready' | 'error' | 'unsupported';
type ScanState = 'idle' | 'scanning' | 'ready' | 'error';
type VoiceState = 'off' | 'connecting' | 'listening' | 'reconnecting' | 'unsupported';

interface ProjectedNorm {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  visible: boolean;
}

interface KeyframeAddedInfo {
  id: string;
  keyframes: number;
  keyframeEpoch: number;
}

interface TrackerBridge {
  addKeyframe(kf: KeyframeInput): void;
  sendFrame(gray: Uint8Array, width: number, height: number, timestampMs: number, gyroAim?: YawPitch): void;
  dispose(): void;
}

function createTrackerBridge(
  onResult: (result: RelockFrameResult) => void,
  onKeyframeAdded?: (info: KeyframeAddedInfo) => void,
): TrackerBridge {
  const refs: KeyframeInput[] = [];
  let worker: Worker | null = null;
  let direct: ((msg: RelockWorkerRequest) => RelockWorkerResponse) | null = null;
  let disposed = false;

  const getDirect = () => {
    if (!direct) direct = createRelockWorkerHandler();
    return direct;
  };

  const emitAdded = (res: RelockWorkerResponse) => {
    if (res?.type === 'keyframeAdded' && onKeyframeAdded) {
      onKeyframeAdded({ id: res.id, keyframes: res.keyframes, keyframeEpoch: res.keyframeEpoch });
    }
  };

  const fallbackToDirect = () => {
    if (disposed) return;
    try { worker?.terminate(); } catch { /* ignore */ }
    worker = null;
    const handler = getDirect();
    for (const kf of refs) {
      try { emitAdded(handler({ type: 'addKeyframe', keyframe: kf })); } catch { /* ignore */ }
    }
  };

  if (typeof Worker !== 'undefined') {
    try {
      worker = new Worker(new URL('../../liveCompare/relockManager.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as RelockWorkerResponse;
        if (msg?.type === 'result') onResult(msg.result);
        else if (msg?.type === 'keyframeAdded') emitAdded(msg);
        else if (msg?.type === 'error') fallbackToDirect();
      };
      worker.onerror = () => fallbackToDirect();
    } catch {
      worker = null;
    }
  }

  return {
    addKeyframe(kf: KeyframeInput) {
      if (disposed) return;
      if (kf.replaceSameId) {
        for (let i = refs.length - 1; i >= 0; i--) {
          if (refs[i].id === kf.id) refs.splice(i, 1);
        }
      } else if (kf.replaceSameSection) {
        const targetSection = kf.section || kf.id;
        for (let i = refs.length - 1; i >= 0; i--) {
          const existing = refs[i];
          if (existing.id === kf.id || (existing.section || existing.id) === targetSection) {
            refs.splice(i, 1);
          }
        }
      }
      refs.push(kf);
      try {
        if (worker) worker.postMessage({ type: 'addKeyframe', keyframe: kf } satisfies RelockWorkerRequest);
        else emitAdded(getDirect()({ type: 'addKeyframe', keyframe: kf }));
      } catch {
        fallbackToDirect();
      }
    },
    sendFrame(gray: Uint8Array, width: number, height: number, timestampMs: number, gyroAim?: YawPitch) {
      if (disposed) return;
      try {
        if (worker) {
          worker.postMessage(
            { type: 'frame', gray, width, height, timestampMs, ...(gyroAim ? { gyroAim } : {}) } satisfies RelockWorkerRequest,
            [gray.buffer],
          );
        } else {
          const res = getDirect()({ type: 'frame', gray, width, height, timestampMs, ...(gyroAim ? { gyroAim } : {}) });
          if (res.type === 'result') onResult(res.result);
        }
      } catch {
        fallbackToDirect();
      }
    },
    dispose() {
      disposed = true;
      try { worker?.terminate(); } catch { /* ignore */ }
      worker = null;
      direct = null;
    },
  };
}

function rgbaToGray(data: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let i = 0, p = 0; p < out.length; i += 4, p++) {
    out[p] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
  }
  return out;
}

function formatScanErrorMessage(t: any, err: any): string {
  const fallback = t.liveCompareScanFailed || 'Scan failed. Showing the last highlights.';
  const msg = typeof err?.message === 'string' ? err.message : '';
  return msg && msg.length < 140 ? `${fallback} (${msg})` : fallback;
}

export const DEFAULT_LIVE_COMPARE_SCAN_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_REG6_SCAN_MODEL = 'deepseek-v4.1-flash-1214';

/** Short scan model label for the on-screen last-scan badge (`glm-5.3-flash`). */
export function scanModelLabel(model: string | null | undefined): string {
  const raw = String(model || '').trim();
  if (!raw) return DEFAULT_LIVE_COMPARE_SCAN_MODEL;
  const slash = raw.lastIndexOf('/');
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

/**
 * Contract #934 Step 2 — the labels already mapped this session, most recent
 * first, capped and de-duplicated, to send with the next scan so the model
 * reuses the exact phrasing instead of minting a synonym row.
 */
export function collectKnownLabels(
  inventory: Pick<SessionInventory, 'list'> | null | undefined,
  cap = 25,
): string[] {
  const items = inventory && typeof inventory.list === 'function' ? inventory.list() : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || item.confidence === 'scanning') continue;
    const label = String(item.label || '').replace(/\s+/g, ' ').trim();
    if (!label || label.length > 60) continue;
    if (isGenericConfidenceLabel(label)) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= cap) break;
  }
  return out;
}

/** Short voice engine label for the header indicator (`3.8-live` / `2.5-audio`). */
export function shortVoiceEngineLabel(model: string | null | undefined): string {
  const raw = String(model || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.includes('3.8-live')) return '3.8-live';
  if (raw.includes('2.5') && raw.includes('native-audio')) return '2.5-audio';
  const cleaned = raw.replace(/^models\//, '').replace(/^gemini-/, '');
  return cleaned.length > 20 ? cleaned.slice(0, 20) : cleaned;
}

export interface LiveCompareInventoryCounts {
  total: number;
  scanning: number;
  coarse: number;
  confirmed: number;
}

export function summarizeInventoryItems(items: SessionInventoryItem[]): LiveCompareInventoryCounts {
  let scanning = 0;
  let coarse = 0;
  let confirmed = 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (item.confidence === 'scanning') scanning += 1;
    else if (item.confidence === 'coarse') coarse += 1;
    else confirmed += 1;
  }
  return { total: items.length, scanning, coarse, confirmed };
}

function approxDataUrlKb(dataUrl: string | null | undefined): number {
  if (!dataUrl) return 0;
  const bytes = (dataUrl.length * 3) / 4;
  return Math.round((bytes / 1024) * 10) / 10;
}

/** Rolling moving-video frame keeps its sharp JPEG capture alongside gray. */
interface MovingFrameEntry extends RollingFrameEntry {
  dataUrl?: string;
}



/**
 * Keep freshly activated reg_6 boxes visible during tracker ambiguity or a
 * short post-commit grace window while the camera stays near the scan pose.
 */
export function shouldHoldActiveBoxesOnUntracked(args: {
  reg6Enabled: boolean;
  activeKeyframeId: string | null;
  status: string;
  activatedAtMs: number | null;
  nowMs: number;
  activationPose: { camX: number; camY: number } | null;
  currentPose: { camX: number; camY: number } | null;
  graceMs?: number;
}): boolean {
  if (!args.reg6Enabled || !args.activeKeyframeId) return false;
  if (args.activationPose && args.currentPose) {
    const drift = Math.hypot(
      (Number(args.currentPose.camX) || 0) - (Number(args.activationPose.camX) || 0),
      (Number(args.currentPose.camY) || 0) - (Number(args.activationPose.camY) || 0),
    );
    if (drift >= 0.25) return false;
  }
  if (args.status === 'ambiguous_rejected') return true;
  if (args.activatedAtMs !== null) {
    const graceMs = typeof args.graceMs === 'number' ? args.graceMs : 2500;
    if (args.nowMs - args.activatedAtMs < graceMs) return true;
  }
  return false;
}

function nutrientLabels(t: any): Array<[string, string]> {
  return [
    ['calories', t.calories || 'Calories'],
    ['protein', t.protein || 'Protein'],
    ['carbohydrates', t.carbohydrates || 'Carbohydrates'],
    ['sodium', t.sodium || 'Sodium'],
    ['addedSugar', t.addedSugar || 'Added sugar'],
    ['saturatedFat', t.saturatedFat || 'Saturated fat'],
    ['totalFibre', t.totalFibre || 'Total fibre'],
    ['potassium', t.potassium || 'Potassium'],
  ];
}

/** Client feature flag gate for #974 v0.3.2 reg_6 & tap-to-identify (OFF by default). */
export function isLiveCompareReg6ClientEnabled(): boolean {
  try {
    const raw = String(import.meta.env.VITE_LIVE_COMPARE_REG6 ?? '').trim().toLowerCase();
    return raw === '1' || raw === 'true';
  } catch {
    return false;
  }
}

/** Crop a native-resolution JPEG rectangle around normalized tap coordinates. */
export function cropNativeRegionAroundTap(
  source: HTMLVideoElement | HTMLCanvasElement | null,
  xNorm: number,
  yNorm: number,
  cropFraction = 0.30,
  maxDim = 1024,
): { dataUrl: string; box2d: [number, number, number, number] } | null {
  if (!source) return null;
  const w = source instanceof HTMLVideoElement ? source.videoWidth : source.width;
  const h = source instanceof HTMLVideoElement ? source.videoHeight : source.height;
  if (!w || !h) return null;
  const frac = Math.max(0.1, Math.min(1, cropFraction));
  const cropW = Math.max(16, Math.round(w * frac));
  const cropH = Math.max(16, Math.round(h * frac));
  const left = Math.max(0, Math.min(w - cropW, Math.round(xNorm * w - cropW / 2)));
  const top = Math.max(0, Math.min(h - cropH, Math.round(yNorm * h - cropH / 2)));
  const scale = Math.min(1, maxDim / Math.max(cropW, cropH));
  const outW = Math.max(1, Math.round(cropW * scale));
  const outH = Math.max(1, Math.round(cropH * scale));
  const c = document.createElement('canvas');
  c.width = outW;
  c.height = outH;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(source, left, top, cropW, cropH, 0, 0, outW, outH);
  return {
    dataUrl: c.toDataURL('image/jpeg', 0.85),
    box2d: [
      Math.round((top / h) * 1000),
      Math.round((left / w) * 1000),
      Math.round(((top + cropH) / h) * 1000),
      Math.round(((left + cropW) / w) * 1000),
    ],
  };
}

export function buildTapIdentifyRequestBody(
  crop: { dataUrl: string },
  frameId: string,
): { image: string; tapX: number; tapY: number; preCropped: boolean; frameId: string } {
  return {
    image: crop.dataUrl,
    tapX: 0.5,
    tapY: 0.5,
    preCropped: true,
    frameId,
  };
}

export function isReg6CompletePayload(payload: any): boolean {
  return Boolean(
    payload
    && typeof payload === 'object'
    && Array.isArray(payload.items)
    && (payload.type === 'reg6_complete' || payload.route === 'reg_6'),
  );
}

export function isReg6RankedPayload(payload: any): boolean {
  return Boolean(
    payload
    && typeof payload === 'object'
    && Array.isArray(payload.ranked)
    && (payload.type === 'reg6_ranked' || payload.route === 'reg_6' || payload.type === undefined),
  );
}

/** Build a drawable LiveCompareManifestData from reg_6 observations with real box_2d coords. */
const COMPACT_NUTRIENT_KEYS = [
  'saturatedFat', 'calories', 'sodium', 'protein', 'carbohydrates',
  'totalFibre', 'potassium', 'solubleFibre', 'addedSugar', 'transFat',
] as const;

/**
 * Strip photos, ingredients, descriptions, and old history from foodLogs before
 * sending a live camera frame. buildNutritionTargetStatus() only needs the
 * last 7 days' date + 10 numeric nutrient keys (cuts ~5.8 MB -> <2 KB).
 */
export function compactFoodLogsForLiveCompare(logs: any[] | null | undefined, maxLogs = 60): Array<{ date: string; nutrients: Record<string, number> }> {
  if (!Array.isArray(logs) || logs.length === 0) return [];
  const cutoffMs = Date.now() - 10 * 24 * 60 * 60 * 1000;
  const out: Array<{ date: string; nutrients: Record<string, number> }> = [];
  for (let i = logs.length - 1; i >= 0 && out.length < maxLogs; i -= 1) {
    const log = logs[i];
    if (!log || typeof log !== 'object') continue;
    const ds = typeof log.date === 'string' ? log.date : '';
    if (!ds) continue;
    const parsedMs = Date.parse(ds);
    if (Number.isFinite(parsedMs) && parsedMs < cutoffMs) continue;
    const srcNuts = log.nutrients && typeof log.nutrients === 'object' ? log.nutrients : {};
    const nutrients: Record<string, number> = {};
    for (const k of COMPACT_NUTRIENT_KEYS) {
      const n = Number(srcNuts[k]);
      if (Number.isFinite(n) && n !== 0) nutrients[k] = n;
    }
    if (Object.keys(nutrients).length > 0) out.push({ date: ds, nutrients });
  }
  return out;
}

/** Keep only lightweight personalization fields needed by liveCompare clinical prompts and voice WS setup. */
export function compactProfileForLiveCompare(profile: any): Record<string, any> | null {
  if (!profile || typeof profile !== 'object') return null;
  const out: Record<string, any> = {};
  if (typeof profile.language === 'string') out.language = profile.language;
  if (typeof profile.timezone === 'string') out.timezone = profile.timezone;
  if (typeof profile.age === 'number' && Number.isFinite(profile.age)) out.age = profile.age;
  if (typeof profile.gender === 'string') out.gender = profile.gender;
  if (typeof profile.heightCm === 'number' && Number.isFinite(profile.heightCm)) out.heightCm = profile.heightCm;
  if (typeof profile.weightKg === 'number' && Number.isFinite(profile.weightKg)) out.weightKg = profile.weightKg;
  if (typeof profile.healthGoal === 'string') out.healthGoal = profile.healthGoal.slice(0, 240);
  if (Array.isArray(profile.dietaryRestrictions)) {
    out.dietaryRestrictions = profile.dietaryRestrictions.slice(0, 20);
  } else if (typeof profile.dietaryRestrictions === 'string') {
    out.dietaryRestrictions = profile.dietaryRestrictions.slice(0, 240);
  }
  if (Array.isArray(profile.topNutrientsToMonitor)) {
    out.topNutrientsToMonitor = profile.topNutrientsToMonitor.slice(0, 12);
  }
  if (profile.dailyNutrientTargets && typeof profile.dailyNutrientTargets === 'object') {
    out.dailyNutrientTargets = profile.dailyNutrientTargets;
  }
  return out;
}

export function resolveProjectedBoxesForManifest(args: {
  manifest: LiveCompareManifestData;
  activeKeyframeId: string | null;
  projected: Array<{ id: string; x: number; y: number; w: number; h: number; visible?: boolean }> | null;
  projectedKeyframeId: string | null;
}): Array<{ id: string; x: number; y: number; w: number; h: number; visible: boolean }> {
  const mismatchedKeyframe =
    args.projectedKeyframeId !== null
    && args.activeKeyframeId !== null
    && args.projectedKeyframeId !== args.activeKeyframeId;
  if (args.projected === null || mismatchedKeyframe) {
    return args.manifest.items.map((it) => {
      const b = box2dToTrackedBox(it);
      return { id: b.id, x: b.x, y: b.y, w: b.w, h: b.h, visible: true };
    });
  }
  return args.projected.map((p) => ({
    id: p.id,
    x: p.x,
    y: p.y,
    w: p.w,
    h: p.h,
    visible: p.visible !== false,
  }));
}

export type Reg6ManifestCommitAction = 'ignore' | 'store_only' | 'update_active' | 'activate_new';

export function computeReg6ScanSpacingMs(args: {
  reg6Enabled: boolean;
  trackedKeyframeId: string | null;
  gyroSuggestedSpacingMs: number;
}): number {
  if (!args.reg6Enabled) return args.gyroSuggestedSpacingMs;
  if (args.trackedKeyframeId === null) {
    return Math.min(args.gyroSuggestedSpacingMs, 1200);
  }
  return Math.max(args.gyroSuggestedSpacingMs, 3500);
}

export function computeReg6MinDisplacement(args: {
  reg6Enabled: boolean;
  trackedKeyframeId: string | null;
}): number {
  if (!args.reg6Enabled) return 0.22;
  return args.trackedKeyframeId === null ? 0.20 : 0.28;
}

export function decideReg6ManifestCommit(args: {
  stage: 'progress' | 'complete' | 'ranked';
  scanKeyframeId: string;
  activeKeyframeId: string | null;
  trackedKeyframeId: string | null;
  reason: string;
  incomingItemCount: number;
  existingItemCount: number;
  scanPose: { camX: number; camY: number };
  currentPose: { camX: number; camY: number };
}): Reg6ManifestCommitAction {
  if (args.stage === 'progress') {
    if (args.incomingItemCount <= 0) return 'ignore';
    if (args.existingItemCount === 0 || args.trackedKeyframeId === null || args.reason === 'manual') {
      return 'activate_new';
    }
    if (args.trackedKeyframeId === args.scanKeyframeId || args.activeKeyframeId === args.scanKeyframeId) {
      return 'update_active';
    }
    return 'ignore';
  }
  if (args.stage === 'ranked') {
    if (args.incomingItemCount <= 0) return 'ignore';
    return args.activeKeyframeId === args.scanKeyframeId ? 'update_active' : 'store_only';
  }
  // stage === 'complete'
  if (shouldPreservePopulatedManifestOnEmptyReg6({
    incomingItemCount: args.incomingItemCount,
    existingItemCount: args.existingItemCount,
    reason: args.reason,
  })) {
    return 'ignore';
  }
  if (args.activeKeyframeId === args.scanKeyframeId) return 'update_active';
  if (
    args.reason === 'manual'
    || shouldActivateScanResult({
      scanKeyframeId: args.scanKeyframeId,
      activeKeyframeId: args.trackedKeyframeId,
      scanPose: args.scanPose,
      currentPose: args.currentPose,
      hasActiveManifest: args.existingItemCount > 0,
      incomingItemCount: args.incomingItemCount,
      activeItemCount: args.existingItemCount,
    })
  ) {
    return 'activate_new';
  }
  return 'store_only';
}

export function isOverlayClosedAbort(err: unknown, isOpen: boolean): boolean {
  if (!isOpen) return true;
  const msg = String((err as any)?.message ?? err ?? '');
  return msg === 'overlay_closed' || msg.includes('overlay_closed');
}

export function isStalePanAbort(err: unknown): boolean {
  const msg = String((err as any)?.message ?? err ?? '');
  return msg === 'stale_pan_cancel' || msg.includes('stale_pan_cancel');
}

export function shouldSuppressReg6AutoScan(args: {
  reg6Enabled: boolean;
  reason: string;
  trackedKeyframeId: string | null;
  manifestItemCount: number;
}): boolean {
  if (!args.reg6Enabled) return false;
  if (args.reason !== 'gyro-pause' && args.reason !== 'needs-new-scan') return false;
  return args.trackedKeyframeId !== null && args.manifestItemCount > 0;
}

export function shouldPreservePopulatedManifestOnEmptyReg6(args: {
  incomingItemCount: number;
  existingItemCount: number;
  reason: string;
}): boolean {
  return args.incomingItemCount === 0 && args.existingItemCount > 0 && args.reason !== 'manual';
}

export function isReg6TargetVisibleOnScreen(args: {
  target: { localId: string; keyframeId: string; label: string; rank: number | null };
  displayBoxes: Array<{
    id: string;
    label?: string;
    rank?: number | null;
    recommended?: boolean;
    visible: boolean;
    x: number;
    y: number;
    w: number;
    h: number;
  }>;
  activeKeyframeId: string | null;
  explicit: boolean;
  reg6Enabled: boolean;
}): boolean {
  const onScreen = args.displayBoxes.filter(
    (b) => b.visible && b.x < 1 && b.y < 1 && b.x + b.w > 0 && b.y + b.h > 0,
  );
  if (onScreen.some((b) => b.id === args.target.localId && args.target.keyframeId === args.activeKeyframeId)) {
    return true;
  }
  if (!args.reg6Enabled) return false;
  return onScreen.some((b) => (
    (!args.explicit && (args.target.rank === 1 || args.target.rank === null) && (b.rank === 1 || Boolean(b.recommended)))
    || (Boolean(b.label) && Boolean(args.target.label) && labelsMatchSemanticUnicode(String(b.label || ''), args.target.label))
  ));
}

export function mergeTapItemIntoManifest(args: {
  manifest: LiveCompareManifestData | null;
  id: string;
  label: string;
  box2d: [number, number, number, number];
}): LiveCompareManifestData {
  const cleanLabel = String(args.label || '').replace(/\s+/g, ' ').trim();
  const box2d: [number, number, number, number] = [
    args.box2d[0], args.box2d[1], args.box2d[2], args.box2d[3],
  ];
  if (!args.manifest) {
    return normalizeLiveCompareManifest({
      items: [{ id: args.id, label: cleanLabel, box_2d: box2d, sourceImageIndex: 0 }],
      ranked: [],
      summary: '',
      recommendedId: args.id,
    });
  }
  const existingIdx = args.manifest.items.findIndex(
    (it) => it.id === args.id || (cleanLabel && labelsMatchSemanticUnicode(it.label, cleanLabel)),
  );
  const nextItems = existingIdx >= 0
    ? args.manifest.items.map((it, idx) => (idx === existingIdx ? { ...it, label: cleanLabel || it.label, box_2d: box2d } : it))
    : [...args.manifest.items, { id: args.id, label: cleanLabel, box_2d: box2d, sourceImageIndex: 0 }];
  return normalizeLiveCompareManifest({
    items: nextItems,
    ranked: args.manifest.ranked,
    summary: args.manifest.summary,
    recommendedId: args.manifest.recommendedId || nextItems[0]?.id || '',
  });
}

export function buildReg6LiveManifest(args: {
  items: Reg6Observation[];
  ranked?: any[];
  nonFoodIds?: string[];
  nonFoodLabels?: string[];
  summary?: string;
  recommendedId?: string;
}): LiveCompareManifestData {
  const obs = Array.isArray(args.items) ? args.items : [];
  const validObs = obs.filter((it) => it && typeof it.name === 'string' && it.name.trim().length > 0);
  const nonFoodIdSet = new Set((args.nonFoodIds || []).map((id) => String(id).trim()).filter(Boolean));
  const nonFoodLabelSet = new Set((args.nonFoodLabels || []).map((l) => String(l).trim().toLowerCase()).filter(Boolean));
  const manifestItems = validObs
    .map((it, idx) => ({
      id: `i${idx + 1}`,
      label: it.name.trim(),
      box_2d: (Array.isArray(it.box_2d) && it.box_2d.length === 4 ? it.box_2d : [0, 0, 1000, 1000]) as [number, number, number, number],
      sourceImageIndex: 0,
    }))
    .filter((it) => !nonFoodIdSet.has(it.id) && !nonFoodLabelSet.has(it.label.toLowerCase()));
  const byId = new Set(manifestItems.map((it) => it.id));
  const rawRanked = Array.isArray(args.ranked) ? args.ranked : [];
  const ranked = rawRanked
    .filter((r: any) => r && byId.has(String(r.id || '')))
    .map((r: any) => ({
      id: String(r.id),
      rank: Math.max(1, Math.min(99, Math.trunc(Number(r.rank) || 1))),
      level: (r.level === 'good' || r.level === 'warning' || r.level === 'alert' ? r.level : 'neutral') as any,
      approxNutrients: (r.approxNutrients && typeof r.approxNutrients === 'object') ? r.approxNutrients : {},
      short_reason: String(r.short_reason || '').trim(),
    }));
  const recommendedId = args.recommendedId && byId.has(args.recommendedId)
    ? args.recommendedId
    : (ranked[0]?.id || manifestItems[0]?.id || '');
  return normalizeLiveCompareManifest({
    items: manifestItems,
    ranked,
    summary: typeof args.summary === 'string' ? args.summary : '',
    recommendedId,
  });
}

export default function LiveCompareOverlay({
  isOpen,
  onClose,
  language,
  profile,
  foodLogs,
  biomarkers,
  biomarkerHistory,
  onPhotoCompare,
  onFullAnalysis,
  scanEndpoint = '/api/gemini/food-compare-live',
  voiceEnabled = true,
  autoScan = true,
  scanLongEdge = DEFAULT_SCAN_LONG_EDGE,
  reg6Enabled: reg6EnabledProp,
  tapIdentifyEndpoint = '/api/gemini/food-compare-live/tap-identify',
}: LiveCompareOverlayProps) {
  const t = translations[language || 'en'] || translations.en;

  const [cameraState, setCameraState] = useState<CameraState>('starting');
  const [cameraError, setCameraError] = useState('');
  const [scanState, setScanState] = useState<ScanState>('idle');
  const [scanError, setScanError] = useState('');
  const [manifest, setManifest] = useState<LiveCompareManifestData | null>(null);
  const [projected, setProjected] = useState<ProjectedNorm[] | null>(null);
  const [projectedKeyframeId, setProjectedKeyframeId] = useState<string | null>(null);
  const [highlightedIds, setHighlightedIds] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [frozen, setFrozen] = useState(false);
  const [frozenFrameUrl, setFrozenFrameUrl] = useState<string | null>(null);
  const [voiceState, setVoiceState] = useState<VoiceState>(voiceEnabled && reg6EnabledProp === false ? 'connecting' : 'off');
  const [voiceCaption, setVoiceCaption] = useState('');
  const [voiceModel, setVoiceModel] = useState('');
  const [voiceStatus, setVoiceStatus] = useState('');
  const [voiceError, setVoiceError] = useState('');
  const [runtimeReg6Enabled, setRuntimeReg6Enabled] = useState<boolean>(() => (
    typeof reg6EnabledProp === 'boolean' ? reg6EnabledProp : isLiveCompareReg6ClientEnabled()
  ));
  const reg6Enabled = typeof reg6EnabledProp === 'boolean' ? reg6EnabledProp : runtimeReg6Enabled;
  const reg6EnabledRef = useRef(reg6Enabled);
  reg6EnabledRef.current = reg6Enabled;
  const [scanModel, setScanModel] = useState(() => (reg6Enabled ? DEFAULT_REG6_SCAN_MODEL : DEFAULT_LIVE_COMPARE_SCAN_MODEL));
  const [lastScanMeta, setLastScanMeta] = useState<{
    scanId: string;
    model: string;
    failoverFrom: string | null;
    ttfiMs: number | null;
    pass1Ms: number | null;
    pass2Ms: number | null;
    totalMs: number;
    itemCount: number;
    error: string | null;
    updatedAt: number;
  } | null>(null);
  const [keyframeCount, setKeyframeCount] = useState(0);
  const [fps, setFps] = useState(0);
  const [debugOpen, setDebugOpen] = useState(false);
  const [debugEvents, setDebugEvents] = useState<LiveDebugEvent[]>(() => liveDebugTrace.list());
  const [debugCopied, setDebugCopied] = useState(false);
  const [debugSessionId, setDebugSessionId] = useState('');
  const [debugSyncStatus, setDebugSyncStatus] = useState<{
    state: 'idle' | 'syncing' | 'synced' | 'error';
    at: number | null;
    error: string;
  }>({ state: 'idle', at: null, error: '' });
  const [sharp, setSharp] = useState(false);
  const [overlayBlurred, setOverlayBlurred] = useState(false);
  const [trackDebug, setTrackDebug] = useState({
    visible: false,
    confidence: 0,
    inliers: 0,
    keyframeId: null as string | null,
    status: 'idle',
    section: null as string | null,
    needsNewScan: false,
    acceptedRelocks: 0,
    rejectedRelocks: 0,
    rejectedLowConfidence: 0,
    rejectedAmbiguous: 0,
    wrongRelocks: 0,
    lastRejection: null as { confidence: number; inliers: number; reason: string; status: string } | null,
    bestCandidate: null as { confidence: number; inliers: number; reason: string; status: string } | null,
  });
  const [offscreenArrow, setOffscreenArrow] = useState<OffscreenEdgeArrow | null>(null);
  const [retryState, setRetryState] = useState<{ active: boolean; attempt: number } | null>(null);
  const [highlightLatency, setHighlightLatency] = useState<HighlightLatencySummary>({
    last: null,
    p95: null,
    count: 0,
  });
  const [inventoryItems, setInventoryItems] = useState<SessionInventoryItem[]>([]);
  const [needsUserPrompts, setNeedsUserPrompts] = useState<NeedsUserPrompt[]>([]);
  const [tapStatus, setTapStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const [tapIndicator, setTapIndicator] = useState<{ xPct: number; yPct: number; status: 'loading' | 'error' | 'empty' } | null>(null);
  const tapIndicatorTimerRef = useRef<number | null>(null);
  const [inventoryOpen, setInventoryOpen] = useState(false);
  // #998 v10 mobile-web presentation state (active when reg6Enabled is true)
  const [v10Revision, setV10Revision] = useState(0);
  const [v10CompareOpen, setV10CompareOpen] = useState(false);
  const [v10CardItemId, setV10CardItemId] = useState<string | null>(null);
  const [v10ExpandedItemId, setV10ExpandedItemId] = useState<string | null>(null);
  const [v10SelectedItemId, setV10SelectedItemId] = useState<string | null>(null);
  const [v10SettingsOpen, setV10SettingsOpen] = useState(false);
  const [v10BasisOverride, setV10BasisOverride] = useState<NutritionBasis | null>(null);
  const [v10FoodModel, setV10FoodModel] = useState<string>('');
  const [v10LabelScanMode, setV10LabelScanMode] = useState<'off' | 'targeted' | 'free'>('off');
  const [v10LabelBoxNorm, setV10LabelBoxNorm] = useState<[number, number, number, number] | null>(null);
  const [v10LookCloserRect, setV10LookCloserRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const [v10MessageOverride, setV10MessageOverride] = useState<DockMessageState | null>(null);
  const [v10ShowAgentActivity, setV10ShowAgentActivity] = useState<boolean>(() => readShowAgentActivityPreference());
  const [v10AgentActivityExpanded, setV10AgentActivityExpanded] = useState(false);
  const agentActivityStoreRef = useRef<AgentActivityStore | null>(null);
  if (!agentActivityStoreRef.current) agentActivityStoreRef.current = new AgentActivityStore();
  const [agentActivitySnapshot, setAgentActivitySnapshot] = useState<AgentActivitySnapshot>(() => agentActivityStoreRef.current!.snapshot());
  const [v10VoiceTranscript, setV10VoiceTranscript] = useState<{ speaker: 'you' | 'agent'; text: string } | null>(null);
  useEffect(() => {
    const store = agentActivityStoreRef.current!;
    const sync = () => {
      store.ingestEvents(liveDebugTrace.list());
      setAgentActivitySnapshot(store.snapshot());
    };
    sync();
    const unsubTrace = subscribeLiveDebugTrace(sync);
    return () => { unsubTrace(); };
  }, []);
  const [v10PreviousValues, setV10PreviousValues] = useState<Record<string, Partial<Record<NutrientKey, number>>>>({});
  const [v10ExplainLoadingId, setV10ExplainLoadingId] = useState<string | null>(null);
  const v10LockedAtRef = useRef<Map<string, number>>(new Map());
  const nutritionInFlightIdsRef = useRef<Set<string>>(new Set());
  const nutritionDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const v10ExplainAbortRef = useRef<AbortController | null>(null);
  const v10FlashUntilRef = useRef<Map<string, number>>(new Map());
  const v10CanvasStateRef = useRef<{
    selectedItemId: string | null;
    cardItemId: string | null;
    expandedItemId: string | null;
    basis: NutritionBasis;
    targets: Per100Values;
    reducedMotion: boolean;
  }>({
    selectedItemId: null,
    cardItemId: null,
    expandedItemId: null,
    basis: 'per100',
    targets: { calories: 2000, saturatedFat: 20, salt: 6 },
    reducedMotion: false,
  });
  const getCurrentProjectedBoxesByItemId = (): Record<string, [number, number, number, number]> => {
    const invNow = inventoryRef.current;
    if (!invNow) return {};
    const trackedMap = resolveV10TrackedViewBoxes({
      rows: invNow.list(),
      overlayBlurred: overlayBlurredRef.current,
      trackedKeyframeId: trackedKeyframeIdRef.current,
      projectedKeyframeId: projectedKeyframeIdRef.current,
      projected: projectedRef.current,
      manifestItems: manifestRef.current?.items || [],
    });
    const out: Record<string, [number, number, number, number]> = {};
    for (const [id, tr] of trackedMap.entries()) {
      if (tr.inView && tr.videoBox) {
        const vb = tr.videoBox;
        out[id] = [
          Math.max(0, Math.min(1000, Math.round(vb.y * 1000))),
          Math.max(0, Math.min(1000, Math.round(vb.x * 1000))),
          Math.max(0, Math.min(1000, Math.round((vb.y + vb.h) * 1000))),
          Math.max(0, Math.min(1000, Math.round((vb.x + vb.w) * 1000))),
        ];
      }
    }
    return out;
  };
  const v10DefaultTargetLoggedRef = useRef(false);
  const reg6RankingPendingRef = useRef(false);
  const v10ConflictLoggedRef = useRef<Set<string>>(new Set());
  const v10LabelAbortRef = useRef<AbortController | null>(null);
  const v10ReducedMotion = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  const v10TargetsInfo = useMemo(
    () => resolveDailyTargets(profile?.dailyNutrientTargets),
    [profile?.dailyNutrientTargets],
  );
  useEffect(() => {
    if (reg6Enabled && v10TargetsInfo.usedDefaults.length > 0 && !v10DefaultTargetLoggedRef.current) {
      v10DefaultTargetLoggedRef.current = true;
      recordLiveDebug('scan', 'default_target_used', { keys: v10TargetsInfo.usedDefaults });
    }
  }, [reg6Enabled, v10TargetsInfo.usedDefaults]);
  const v10Targets = v10TargetsInfo.targets;

  const [activeKeyframeId, setActiveKeyframeId] = useState<string | null>(null);
  const [targetItemId, setTargetItemId] = useState<string | null>(null);
  const [poseSnapshot, setPoseSnapshot] = useState<{ camX: number; camY: number }>({ camX: 0, camY: 0 });
  const [refining, setRefining] = useState(false);
  const [scanPhase, setScanPhase] = useState<'idle' | 'coarse' | 'refining' | 'complete'>('idle');
  const [gyroSensor, setGyroSensor] = useState(false);
  const [gyroPosition, setGyroPosition] = useState<YawPitch | null>(null);

  const overlayRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const trackerRef = useRef<TrackerBridge | null>(null);
  const voiceClientRef = useRef<GeminiLiveAudioClient | null>(null);
  const procCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scanCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const initialScanTimerRef = useRef<number | null>(null);
  const lastProcessAtRef = useRef(0);
  const lastProcDimsRef = useRef({ width: 0, height: 0 });
  const prevGrayRef = useRef<{ width: number; height: number; data: Uint8Array } | null>(null);
  const busyRef = useRef(false);
  const scanningRef = useRef(false);
  const frozenRef = useRef(false);
  const manifestRef = useRef<LiveCompareManifestData | null>(null);
  const highlightedRef = useRef<string[]>([]);
  const overlayBlurredRef = useRef(false);
  const projectedRef = useRef<ProjectedNorm[] | null>(null);
  const projectedKeyframeIdRef = useRef<string | null>(null);
  const isOpenRef = useRef(isOpen);
  const scanCountRef = useRef(0);
  const cameraReadyRef = useRef(false);
  const initialScanDoneRef = useRef(false);
  const lastSharpAtRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
  const scanWatchdogsRef = useRef<Set<ScanWatchdog>>(new Set());
  const debugSessionIdRef = useRef('');
  const debugSyncTimerRef = useRef<number | null>(null);
  const debugSyncDirtyRef = useRef(false);
  const scheduleDebugSyncRef = useRef<(delayMs?: number) => void>(() => {});
  const syncDebugTraceRef = useRef<(opts?: { beacon?: boolean; silent?: boolean }) => void>(() => {});
  const scanErrorRef = useRef('');
  const lastScanMetaRef = useRef<typeof lastScanMeta>(null);
  const voiceStateRef = useRef<VoiceState>(voiceState);
  const voiceErrorRef = useRef('');
  const retryAttemptRef = useRef(0);
  const wrongRelocksRef = useRef(0);
  const arrowKeyRef = useRef('');
  const wasOfflineRef = useRef(false);
  const frozenFrameUrlRef = useRef<string | null>(null);
  const pendingHighlightRef = useRef<{ ids: string[]; startedAt: number } | null>(null);
  const highlightLatencySamplesRef = useRef<number[]>([]);
  const scanLongEdgeRef = useRef(scanLongEdge);
  const onPhotoCompareRef = useRef(onPhotoCompare);
  const onFullAnalysisRef = useRef(onFullAnalysis);
  const scanEndpointRef = useRef(scanEndpoint);
  const profileRef = useRef(profile);
  const foodLogsRef = useRef(foodLogs);
  const biomarkersRef = useRef(biomarkers);
  const biomarkerHistoryRef = useRef(biomarkerHistory);
  const languageRef = useRef(language);
  const inventoryRef = useRef<SessionInventory | null>(null);
  if (!inventoryRef.current) inventoryRef.current = new SessionInventory();
  const v10Basis = useMemo<NutritionBasis>(() => {
    if (v10BasisOverride) return v10BasisOverride;
    const rows = inventoryRef.current?.list() || [];
    return defaultBasisForItems(rows.map((r) => ({ form: r.nutrition?.form || 'packaged' })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v10BasisOverride, v10Revision]);
  v10CanvasStateRef.current = {
    selectedItemId: v10SelectedItemId,
    cardItemId: v10CardItemId,
    expandedItemId: v10ExpandedItemId,
    basis: v10Basis,
    targets: v10Targets,
    reducedMotion: v10ReducedMotion,
  };
  const rollingRef = useRef<RollingSharpFrameBuffer<MovingFrameEntry> | null>(null);
  if (!rollingRef.current) rollingRef.current = new RollingSharpFrameBuffer<MovingFrameEntry>(4, 400);
  const activeKeyframeIdRef = useRef<string | null>(null);
  const activeManifestActivatedAtRef = useRef<number | null>(null);
  const activeManifestActivationPoseRef = useRef<{ camX: number; camY: number } | null>(null);
  const trackedKeyframeIdRef = useRef<string | null>(null);
  const targetItemIdRef = useRef<string | null>(null);
  const poseTrackerRef = useRef<SpatialPoseTracker | null>(null);
  if (!poseTrackerRef.current) poseTrackerRef.current = new SpatialPoseTracker();
  const inFlightScansRef = useRef(0);
  const lastScanStartedAtRef = useRef<number | null>(null);
  const lastScanCompletedAtRef = useRef<number | null>(null);
  const activeBgScanRef = useRef<{
    reason: string;
    captureAim: YawPitch | null;
    pannedAwaySinceMs: number | null;
    abort: () => void;
  } | null>(null);
  const needsNewScanRef = useRef(false);
  const needsNewScanSinceRef = useRef<number | null>(null);
  const trackerKeyframeCountRef = useRef(0);
  const latestKeyframeEpochRef = useRef(0);
  const voiceManifestSignatureRef = useRef('');
  const gyroArbiterRef = useRef<GyroCaptureArbiter | null>(null);
  if (!gyroArbiterRef.current) {
    gyroArbiterRef.current = new GyroCaptureArbiter(
      reg6Enabled
        ? { minShiftDeg: 14, fastSpacingMs: 1600, baseSpacingMs: 3500 }
        : undefined,
    );
  }
  /** Aim recorded when each keyframe was captured, for blank-wall arrows. */
  const keyframeGyroRef = useRef<Map<string, YawPitch>>(new Map());
  const lastGyroRenderedRef = useRef<YawPitch | null>(null);
  const pauseScanAllowedRef = useRef(true);
  const trackDebugRef = useRef(trackDebug);
  trackDebugRef.current = trackDebug;
  const scanModelRef = useRef(reg6Enabled ? DEFAULT_REG6_SCAN_MODEL : DEFAULT_LIVE_COMPARE_SCAN_MODEL);
  scanModelRef.current = scanModel;
  const inventoryTraceSigRef = useRef('');
  const lastRelockRef = useRef<RelockFrameResult | null>(null);
  const bestCandidateRef = useRef<{ confidence: number; inliers: number; reason: string; status: string } | null>(null);
  const fpsFramesRef = useRef(0);
  const fpsWindowStartRef = useRef(0);
  const fpsValueRef = useRef(0);
  const lastFpsTraceAtRef = useRef(0);
  const lastFpsTraceValueRef = useRef(-1);
  const lastFpsTraceTrackedRef = useRef<boolean | null>(null);
  const lastFpsTraceKeyframeRef = useRef<string | null>(null);
  const lookCloserInFlightRef = useRef(false);
  const nextRetrySmallerRef = useRef(false);
  const timeoutRetryCountRef = useRef(0);
  const stationaryHoldRef = useRef(new StationaryBoxHold<ProjectedNorm>());
  const lastSavedKeyframeImageRef = useRef<{
    keyframeId: string;
    gray: Uint8Array;
    width: number;
    height: number;
    items: Array<{ itemId: string; box_2d: [number, number, number, number] }>;
  } | null>(null);
  const lastGyroCalibSampleRef = useRef<{
    keyframeId: string;
    gyro: YawPitch;
    homography: number[];
    loggedAtMs: number;
  } | null>(null);
  const lastGyroTraceAtRef = useRef(0);
  const lastDiagnosticsAtRef = useRef(0);

  onPhotoCompareRef.current = onPhotoCompare;
  onFullAnalysisRef.current = onFullAnalysis;
  scanEndpointRef.current = scanEndpoint;
  profileRef.current = profile;
  foodLogsRef.current = foodLogs;
  biomarkersRef.current = biomarkers;
  biomarkerHistoryRef.current = biomarkerHistory;
  languageRef.current = language;
  scanLongEdgeRef.current = scanLongEdge;
  frozenRef.current = frozen;
  scanErrorRef.current = scanError;
  lastScanMetaRef.current = lastScanMeta;
  voiceStateRef.current = voiceState;
  voiceErrorRef.current = voiceError;
  manifestRef.current = manifest;
  highlightedRef.current = highlightedIds;
  projectedRef.current = projected;
  projectedKeyframeIdRef.current = projectedKeyframeId;
  isOpenRef.current = isOpen;
  activeKeyframeIdRef.current = activeKeyframeId;
  targetItemIdRef.current = targetItemId;

  useEffect(() => {
    setDebugEvents(liveDebugTrace.list());
    return subscribeLiveDebugTrace(() => setDebugEvents(liveDebugTrace.list()));
  }, []);

  const buildDisplayBoxes = useCallback((containerW: number, containerH: number): OverlayDisplayBox[] => {
    const current = manifestRef.current;
    if (!current) return [];
    const video = videoRef.current;
    const videoW = video?.videoWidth || 16;
    const videoH = video?.videoHeight || 9;
    const normProjected = resolveProjectedBoxesForManifest({
      manifest: current,
      activeKeyframeId: activeKeyframeIdRef.current,
      projected: projectedRef.current,
      projectedKeyframeId: projectedKeyframeIdRef.current,
    });
    const canvasBoxes = videoBoxesToCanvasBoxes(
      normProjected,
      containerW > 0 ? containerW : videoW,
      containerH > 0 ? containerH : videoH,
      videoW,
      videoH,
    );
    return buildOverlayDisplayBoxes({
      manifest: current,
      projected: canvasBoxes,
      highlightedIds: highlightedRef.current,
    });
  }, []);

  const displayBoxesRef = useRef<OverlayDisplayBox[]>([]);

  const syncInventoryState = useCallback(() => {
    const inv = inventoryRef.current;
    if (!inv) return;
    const rows = inv.list();
    setInventoryItems(rows);
    setNeedsUserPrompts(inv.getNeedsUserPrompts());
    const counts = summarizeInventoryItems(rows);
    const keyframes = inv.getKeyframeIds().length;
    const sig = `${counts.total}:${counts.scanning}:${counts.coarse}:${counts.confirmed}:${keyframes}`;
    if (sig !== inventoryTraceSigRef.current) {
      inventoryTraceSigRef.current = sig;
      recordLiveDebug('inventory', 'sync', {
        total: counts.total,
        scanning: counts.scanning,
        coarse: counts.coarse,
        confirmed: counts.confirmed,
        keyframes,
        activeKeyframeId: activeKeyframeIdRef.current || null,
      });
    }
  }, []);

  const visibleIdsForManifest = useCallback((active: LiveCompareManifestData | null, activeKf: string | null): string[] => {
    if (!active) return [];
    const activeIds = new Set(active.items.map((it) => it.id));
    const projectedNow = projectedRef.current;
    const projectedKf = projectedKeyframeIdRef.current;
    const kfMatch = projectedKf === null || projectedKf === activeKf;
    if (projectedNow !== null && activeKf === activeKeyframeIdRef.current && kfMatch) {
      const visible = projectedNow
        .filter((b) => activeIds.has(b.id) && b.visible && b.x < 1 && b.y < 1 && b.x + b.w > 0 && b.y + b.h > 0)
        .map((b) => b.id);
      return visible;
    }
    return projectedNow === null || !kfMatch ? active.items.map((it) => it.id) : [];
  }, []);

  const sendCompareManifest = useCallback((active: LiveCompareManifestData | null, activeKf: string | null) => {
    const inv = inventoryRef.current;
    if (!inv) return;
    const payload = buildCumulativeCompareManifest({
      activeManifest: active || null,
      activeKeyframeId: activeKf,
      inventory: inv,
      visibleItemIds: visibleIdsForManifest(active, activeKf),
    });
    const sig = JSON.stringify([
      payload.activeKeyframeId,
      payload.visibleItemIds,
      payload.inventory.map((row) => `${row.itemId}:${row.rank ?? ''}:${row.level || ''}:${row.label}:${row.short_reason ? 1 : 0}`),
    ]);
    if (sig === voiceManifestSignatureRef.current) return;
    voiceManifestSignatureRef.current = sig;
    voiceClientRef.current?.sendCompareManifest(payload);
  }, [visibleIdsForManifest]);

  const activateKeyframeManifest = useCallback((kfId: string): KeyframeInventoryRecord | null => {
    const inv = inventoryRef.current;
    if (!inv) return null;
    const record = inv.getRecord(kfId);
    if (!record) return null;
    activeKeyframeIdRef.current = kfId;
    activeManifestActivatedAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();
    activeManifestActivationPoseRef.current = { camX: record.pose.camX, camY: record.pose.camY };
    setActiveKeyframeId(kfId);
    manifestRef.current = record.manifest;
    setManifest(record.manifest);
    // Never keep a stale keyframe's projections/selection; a tracker result
    // arriving in the same tick repopulates projections for this keyframe.
    projectedRef.current = null;
    setProjected(null);
    projectedKeyframeIdRef.current = null;
    setProjectedKeyframeId(null);
    setSelectedId(null);
    const explicitTarget = targetItemIdRef.current ? inv.getItem(targetItemIdRef.current) : null;
    const target = explicitTarget || inv.getGlobalTopItem();
    const nextHighlights = target && target.keyframeId === kfId
      && record.manifest.items.some((it) => it.id === target.localId)
      ? [target.localId]
      : [];
    highlightedRef.current = nextHighlights;
    setHighlightedIds(nextHighlights);
    return record;
  }, []);

  const applyTrackerPose = useCallback((result: RelockFrameResult) => {
    const tracker = poseTrackerRef.current;
    if (!tracker) return;
    const dims = lastProcDimsRef.current;
    const usable = !!(result.tracked && result.keyframeId && result.homography);
    const curAim = gyroArbiterRef.current?.hasSensor() ? gyroArbiterRef.current.position() : null;
    const pose = tracker.update({
      keyframeId: usable ? result.keyframeId : null,
      tracked: usable,
      relocked: !!(result.relocked || result.acceptedRelock),
      homography: result.homography,
      refWidth: dims.width || 480,
      refHeight: dims.height || 270,
      gyroAim: curAim,
    });
    setPoseSnapshot(pose);
  }, []);

  const drawNow = useCallback((nowMs = performance.now()) => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;
    const rect = container.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width));
    const cssH = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    const pw = Math.round(cssW * dpr);
    const ph = Math.round(cssH * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (reg6EnabledRef.current) {
      const v10Cs = v10CanvasStateRef.current;
      const inv = inventoryRef.current;
      const video = videoRef.current;
      const vw = video?.videoWidth || 16;
      const vh = video?.videoHeight || 9;
      const allRows = inv?.list() || [];
      const liveTrackedKf = trackedKeyframeIdRef.current;
      let effTrackedKf = liveTrackedKf;
      let effProjKf = projectedKeyframeIdRef.current;
      let effProj = projectedRef.current;
      if (liveTrackedKf === null) {
        const curAimNow = gyroArbiterRef.current?.hasSensor() ? gyroArbiterRef.current.position() : null;
        const hold = stationaryHoldRef.current.resolve({
          tracked: false,
          overlayBlurred: overlayBlurredRef.current,
          currentGyroAim: curAimNow,
        });
        if (hold.transitioned) {
          recordLiveDebug('tracker', 'stationary_hold', {
            active: hold.holding,
            keyframeId: hold.keyframeId,
            shiftDeg: hold.shiftDeg,
          });
        }
        if (hold.holding) {
          effTrackedKf = hold.keyframeId;
          effProjKf = hold.keyframeId;
          effProj = hold.projected;
        }
      }
      const trackedMap = resolveV10TrackedViewBoxes({
        rows: allRows,
        overlayBlurred: overlayBlurredRef.current,
        trackedKeyframeId: effTrackedKf,
        projectedKeyframeId: effProjKf,
        projected: effProj,
        manifestItems: manifestRef.current?.items || [],
      });
      const inViewRows = allRows.filter((r) => {
        const tr = trackedMap.get(r.itemId);
        return Boolean(tr?.inView && tr.videoBox);
      });
      const coverBoxes = videoBoxesToCanvasBoxesCover(
        inViewRows.map((r) => {
          const vb = trackedMap.get(r.itemId)!.videoBox!;
          return { id: r.itemId, x: vb.x, y: vb.y, w: vb.w, h: vb.h };
        }),
        cssW,
        cssH,
        vw,
        vh,
      );
      const anySel = v10Cs.selectedItemId !== null && (v10Cs.cardItemId !== null || v10Cs.expandedItemId !== null || voiceStateRef.current === 'listening');
      const v10Items: V10BracketItem[] = inViewRows.map((r, idx) => {
        const b = coverBoxes[idx];
        const nut = r.nutrition || createEmptyNutrition(r.label === 'Unclear item' ? 'unclear' : 'identified');
        const col = computeItemColor(nut, v10Cs.basis, v10Cs.targets, r.level);
        const unclear = nut.status === 'unclear';
        return {
          id: r.itemId,
          x: b.x,
          y: b.y,
          w: b.w,
          h: b.h,
          color: col,
          unclear,
          identifying: Boolean(r.identifying),
          selected: r.itemId === v10Cs.selectedItemId,
          dimmed: anySel && r.itemId !== v10Cs.selectedItemId,
          lockedAtMs: v10LockedAtRef.current.get(r.itemId) ?? null,
          flashUntilMs: v10FlashUntilRef.current.get(r.itemId) ?? null,
        };
      });
      drawV10Brackets(ctx, {
        width: pw,
        height: ph,
        items: v10Items,
        nowMs,
        reducedMotion: v10Cs.reducedMotion,
        dpr,
      });
      displayBoxesRef.current = overlayBlurredRef.current ? [] : buildDisplayBoxes(cssW, cssH);
      return;
    }
    const boxes = overlayBlurredRef.current ? [] : buildDisplayBoxes(cssW, cssH);
    displayBoxesRef.current = boxes;
    // Off-screen directional arrow for rank #1 when the tracked box leaves
    // the viewport (pan away from the shelf item).
    const primary = boxes.find((b) => b.rank === 1) || boxes.find((b) => b.recommended) || null;
    const arrowCanvas = primary
      ? computeOffscreenEdgeArrow({
          box: primary,
          viewportW: pw,
          viewportH: ph,
          margin: 34 * dpr,
          label: primary.rank != null ? `#${primary.rank}` : '#1',
          color: levelColor(primary.level),
        })
      : null;
    const arrowDom = arrowCanvas && arrowCanvas.show
      ? {
          ...arrowCanvas,
          x: arrowCanvas.x / dpr,
          y: arrowCanvas.y / dpr,
          distancePx: arrowCanvas.distancePx / dpr,
        }
      : null;
    const arrowKey = arrowDom
      ? `${arrowDom.side}|${arrowDom.label}|${Math.round(arrowDom.x)}|${Math.round(arrowDom.y)}`
      : '';
    if (arrowKey !== arrowKeyRef.current) {
      arrowKeyRef.current = arrowKey;
      setOffscreenArrow(arrowDom);
    }
    drawLiveCompareOverlay(ctx, {
      width: pw,
      height: ph,
      boxes,
      nowMs,
      offScreenArrows: arrowCanvas && arrowCanvas.show ? [arrowCanvas] : [],
    });

    // Highlight latency: stamp when highlight(ids) arrives in handleToolCalls,
    // measure on the first draw that actually renders those highlighted ids.
    const pending = pendingHighlightRef.current;
    if (
      pending &&
      pending.ids.length > 0 &&
      pending.ids.every((id) => boxes.some((b) => b.id === id && b.highlighted))
    ) {
      pendingHighlightRef.current = null;
      const elapsedMs = Math.max(0, Math.round((performance.now() - pending.startedAt) * 10) / 10);
      const samples = highlightLatencySamplesRef.current;
      samples.push(elapsedMs);
      if (samples.length > 200) samples.splice(0, samples.length - 200);
      const summary = summarizeHighlightLatency(samples);
      setHighlightLatency(summary);
      const client = voiceClientRef.current;
      if (client?.isConnected) {
        client.sendDebugEvent('highlight-render-latency', {
          latencyMs: elapsedMs,
          p95Ms: summary.p95,
          count: summary.count,
          ids: pending.ids,
        });
      }
    }
  }, [buildDisplayBoxes]);

  // Push a compact grayscale + JPEG frame into the rolling moving-video window
  // so background scans snapshot the sharpest recent frame (no stillness veto).
  const pushRollingFrame = useCallback((
    video: HTMLVideoElement,
    gray: Uint8Array,
    pw: number,
    ph: number,
    nowMs: number,
    qualitySharp: boolean,
    vw: number,
    vh: number,
  ) => {
    const rolling = rollingRef.current;
    if (!rolling) return;
    let dataUrl: string | undefined;
    if (qualitySharp) {
      try {
        let scanCanvas = scanCanvasRef.current;
        if (!scanCanvas) {
          scanCanvas = document.createElement('canvas');
          scanCanvasRef.current = scanCanvas;
        }
        const scanDims = computeCaptureDimensions(vw, vh, scanLongEdgeRef.current);
        if (scanDims) {
          scanCanvas.width = scanDims.width;
          scanCanvas.height = scanDims.height;
          const sctx = scanCanvas.getContext('2d');
          if (sctx) {
            sctx.drawImage(video, 0, 0, scanDims.width, scanDims.height);
            dataUrl = scanCanvas.toDataURL('image/jpeg', 0.86);
          }
        }
      } catch {
        dataUrl = undefined;
      }
    }
    const entry: MovingFrameEntry = {
      width: pw,
      height: ph,
      data: gray.slice(),
      timestampMs: nowMs,
      ...(dataUrl ? { dataUrl } : {}),
    };
    rolling.push(entry);
  }, []);

  const triggerScan = useCallback(async (reason: string = 'manual') => {
    if (frozenRef.current) return;
    // Allow at most 2 concurrent background scans (initial/manual/retry also
    // count) so moving-video mapping never stalls the camera loop.
    const maxInFlight = reg6Enabled ? 1 : 2;
    if (inFlightScansRef.current >= maxInFlight) return;
    if (reason === 'initial' && inFlightScansRef.current >= 1) return;
    const video = videoRef.current;
    if (!video || video.readyState < 2 || !video.videoWidth) return;
    if (reason !== 'displaced' && reason !== 'needs-new-scan') {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    }
    if (reason !== 'retry' && retryAttemptRef.current > 0) retryAttemptRef.current = 0;
    const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    lastScanStartedAtRef.current = startMs;
    inFlightScansRef.current += 1;
    scanningRef.current = true;
    setScanState('scanning');
    setScanError('');
    let heldSlot = true;
    let kfId = '';
    let watchdog: ScanWatchdog | null = null;
    recordLiveDebug('scan', 'trigger', {
      reason,
      requestedModel: reg6Enabled ? DEFAULT_REG6_SCAN_MODEL : DEFAULT_LIVE_COMPARE_SCAN_MODEL,
      inFlight: inFlightScansRef.current,
    });
    try {
      // Snapshot the freshest sharp moving-video frame (3-5 frame rolling
      // window, sharpness + exposure only — no stillness veto). Recency keeps
      // the reference aligned with the pose anchored below on motion. Falls
      // back to the current frame for a cold/manual scan with an empty ring.
      const rolling = rollingRef.current;
      const sharpest = rolling
        ? rolling.selectMostRecentSharp({ minLaplacianVar: 24, minMeanLuma: 12, maxMeanLuma: 246 }, startMs)
        : null;
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      let pw = 0;
      let ph = 0;
      let gray: Uint8Array | null = null;
      const useSmallerRetry = nextRetrySmallerRef.current;
      if (useSmallerRetry) nextRetrySmallerRef.current = false;
      const targetLongEdge = useSmallerRetry ? Math.min(scanLongEdgeRef.current, 768) : scanLongEdgeRef.current;
      const targetQuality = useSmallerRetry ? 0.72 : 0.86;
      let dataUrl: string | null = null;
      let imageBlob: Blob | null = null;
      if (!useSmallerRetry && sharpest && sharpest.dataUrl && sharpest.dataUrl.length >= 64 && sharpest.width > 0 && sharpest.height > 0) {
        pw = sharpest.width;
        ph = sharpest.height;
        gray = sharpest.data.slice();
        dataUrl = sharpest.dataUrl;
      } else {
        // Processing-resolution gray frame (used as the tracker keyframe).
        let proc = procCanvasRef.current;
        if (!proc) {
          proc = document.createElement('canvas');
          procCanvasRef.current = proc;
        }
        const pScale = Math.min(1, 480 / Math.max(vw, vh));
        pw = Math.max(2, Math.round(vw * pScale));
        ph = Math.max(2, Math.round(vh * pScale));
        proc.width = pw;
        proc.height = ph;
        const pctx = proc.getContext('2d', { willReadFrequently: true });
        if (!pctx) throw new Error('canvas_unavailable');
        pctx.drawImage(video, 0, 0, pw, ph);
        const pImage = pctx.getImageData(0, 0, pw, ph);
        gray = rgbaToGray(pImage.data, pw, ph);

        // Sharp-frame scan payload (default long edge 1024px, prop-overridable).
        let scanCanvas = scanCanvasRef.current;
        if (!scanCanvas) {
          scanCanvas = document.createElement('canvas');
          scanCanvasRef.current = scanCanvas;
        }
        const scanDims = computeCaptureDimensions(vw, vh, targetLongEdge);
        if (!scanDims) throw new Error('frame_capture_failed');
        const { width: sw, height: sh } = scanDims;
        scanCanvas.width = sw;
        scanCanvas.height = sh;
        const sctx = scanCanvas.getContext('2d');
        if (!sctx) throw new Error('canvas_unavailable');
        sctx.drawImage(video, 0, 0, sw, sh);
        if (reg6Enabled && typeof scanCanvas.toBlob === 'function') {
          imageBlob = await new Promise<Blob | null>((resolve) => {
            try { scanCanvas!.toBlob((b) => resolve(b), 'image/jpeg', targetQuality); } catch { resolve(null); }
          });
        }
        if (!imageBlob) {
          dataUrl = scanCanvas.toDataURL('image/jpeg', targetQuality);
        }
      }
      if (!imageBlob && dataUrl && reg6Enabled && typeof Blob === 'function' && typeof atob === 'function') {
        try {
          const comma = dataUrl.indexOf(',');
          const bin = atob(comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
          imageBlob = new Blob([bytes], { type: 'image/jpeg' });
        } catch {
          imageBlob = null;
        }
      }
      if ((!imageBlob && (!dataUrl || dataUrl.length < 64)) || !gray) throw new Error('frame_capture_failed');

      scanCountRef.current += 1;
      kfId = `kf_${scanCountRef.current}`;
      const capturePose = poseTrackerRef.current
        ? poseTrackerRef.current.getPose()
        : { camX: 0, camY: 0 };
      // #998 PR 3: snapshot projected boxes and FOV at capture time (not response time).
      const captureProjectedBoxes = getCurrentProjectedBoxesByItemId();
      // #998 PR C: when untracked, match capture image against last saved keyframe before direction fallback.
      const prevKfSnap = lastSavedKeyframeImageRef.current;
      if (
        reg6Enabled
        && Object.keys(captureProjectedBoxes).length === 0
        && prevKfSnap
        && gray
        && pw > 0
        && ph > 0
      ) {
        const imgMatch = matchUntrackedFrameToKeyframe({
          prevGray: prevKfSnap.gray,
          prevWidth: prevKfSnap.width,
          prevHeight: prevKfSnap.height,
          prevItems: prevKfSnap.items,
          curGray: gray,
          curWidth: pw,
          curHeight: ph,
        });
        if (imgMatch.matched) {
          Object.assign(captureProjectedBoxes, imgMatch.projectedBoxesByItemId);
        }
        recordLiveDebug('scan', 'untracked_kf_image_match', {
          prevKeyframeId: prevKfSnap.keyframeId,
          matched: imgMatch.matched,
          method: imgMatch.method,
          score: imgMatch.score,
          dx: imgMatch.dx,
          dy: imgMatch.dy,
          inliers: imgMatch.inliers,
          projectedCount: Object.keys(imgMatch.projectedBoxesByItemId).length,
        });
      }
      const captureFov = vw >= vh ? { hDeg: 68, vDeg: 52 } : { hDeg: 52, vDeg: 68 };
      // Anchor the new keyframe's capture pose immediately so displacement is
      // measured from the frame that produced this scan.
      poseTrackerRef.current?.anchorKeyframe(kfId, capturePose);

      // Capture-frame sharpness (0..1) grades each item's confidence tier:
      // sharp + close + clearly-named -> confirmed, otherwise coarse.
      const scanFrameQuality = normalisedFrameSharpness(
        evaluateSharpFrame({ width: pw, height: ph, data: gray }).laplacianVar,
      );
      // Relative gyro aim at capture: later relative deltas point off-screen
      // arrows back to this keyframe even across a blank wall.
      gyroArbiterRef.current?.noteCapture(startMs);
      // A pause-triggered capture keeps the "one pause scan per stationary
      // spell" latch closed until real movement re-arms it; every other
      // capture (turn/displacement) also leaves the latch to the movement
      // handler in the orientation listener.
      const captureAim = gyroArbiterRef.current?.hasSensor()
        ? gyroArbiterRef.current.position()
        : null;
      if (captureAim) keyframeGyroRef.current.set(kfId, { ...captureAim });
      // Immediate scanning placeholder so the inventory drawer shows the
      // progressive Scanning -> Coarse -> Confirmed lifecycle before the
      // network round-trip completes.
      const inv = inventoryRef.current;
      if (inv) {
        inv.addScanningPlaceholder({
          keyframeId: kfId,
          section: '',
          pose: capturePose,
          createdAtMs: Date.now(),
          label: t.liveCompareScanning || 'Scanning…',
        });
        syncInventoryState();
      }

      const payload: Record<string, any> = {
        ...(dataUrl && !imageBlob ? { images: [dataUrl] } : {}),
        profile: compactProfileForLiveCompare(profileRef.current),
        foodLogs: compactFoodLogsForLiveCompare(foodLogsRef.current),
        biomarkersNeedingImprovement: buildBiomarkersNeedingImprovementPayload(
          biomarkersRef.current,
          profileRef.current,
          biomarkerHistoryRef.current,
        ),
      };
      // Send the labels this session already mapped so the model reuses the
      // same string instead of inventing a second phrasing for the same jar
      // (the root of the 29-item duplicate-inflation bug).
      const knownLabels = collectKnownLabels(inv);
      if (knownLabels.length) payload.knownLabels = knownLabels;
      if (reason === 'voice') payload.userMessage = 'Refresh the comparison for the current camera view.';
      recordLiveDebug('scan', 'capture', {
        reason,
        keyframeId: kfId,
        payloadKb: imageBlob ? Math.round((imageBlob.size / 1024) * 10) / 10 : approxDataUrlKb(dataUrl || ''),
        bodyKb: Math.round((((imageBlob ? imageBlob.size : 0) + JSON.stringify(payload).length) / 1024) * 10) / 10,
        binaryUpload: Boolean(imageBlob && typeof FormData === 'function'),
        smallerRetry: useSmallerRetry,
        longEdge: targetLongEdge,
        sharpness: Math.round(scanFrameQuality * 1000) / 1000,
        requestedModel: reg6Enabled ? DEFAULT_REG6_SCAN_MODEL : DEFAULT_LIVE_COMPARE_SCAN_MODEL,
      });

      const finishCommon = () => {
        retryAttemptRef.current = 0;
        timeoutRetryCountRef.current = 0;
        nextRetrySmallerRef.current = false;
        needsNewScanRef.current = false;
        needsNewScanSinceRef.current = null;
        setRetryState(null);
        setScanError('');
      };

      // Per-scan watchdog: 15s idle/first-item timer resets on every chunk and
      // a 25s total deadline, both wired to one AbortController so a stalled
      // fetch/stream releases the in-flight slot instead of wedging Scan.
      watchdog = createScanWatchdog();
      scanWatchdogsRef.current.add(watchdog);
      const isAutoBgScan = reason !== 'manual' && reason !== 'initial' && reason !== 'initial-sharp' && reason !== 'voice';
      const localWatchdog = watchdog;
      if (isAutoBgScan) {
        activeBgScanRef.current = {
          reason,
          captureAim: captureAim ? { ...captureAim } : null,
          pannedAwaySinceMs: null,
          abort: () => {
            try { localWatchdog.controller.abort(new Error('stale_pan_cancel')); } catch { /* ignore */ }
          },
        };
      }
      // Non-blocking background POST: the camera loop + tracker keep running.
      // Request NDJSON progressive streaming (Pass 1 items -> pass1_complete ->
      // background Pass 2 enrichment); JSON fallback stays byte-compatible.
      let scanId = '';
      let nonStreamRawText = '';
      const metaBody = reg6Enabled
        ? { ...payload, stream: true, pipeline: 'reg_6', skipClinicalRank: true, frameId: kfId, triggerReason: reason }
        : { ...payload, stream: true };
      const useMultipart = Boolean(reg6Enabled && imageBlob && typeof FormData === 'function');
      let requestBody: string | FormData;
      if (useMultipart && imageBlob) {
        const fd = new FormData();
        fd.append('meta', JSON.stringify(metaBody));
        fd.append('image', imageBlob, 'frame.jpg');
        requestBody = fd;
      } else {
        requestBody = JSON.stringify({ ...metaBody, ...(dataUrl ? { images: [dataUrl] } : {}) });
      }
      const transportHeaders: Record<string, string> = useMultipart
        ? { Accept: 'application/x-ndjson, application/json' }
        : { 'Content-Type': 'application/json', Accept: 'application/x-ndjson, application/json' };
      const useInlineStream = true;
      if (useInlineStream) {
        const releaseSlot = () => {
          if (!heldSlot) return;
          heldSlot = false;
          lastScanCompletedAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();
          if (activeBgScanRef.current?.reason === reason) activeBgScanRef.current = null;
          releaseInFlightScanSlot(inFlightScansRef);
          scanningRef.current = inFlightScansRef.current > 0;
          if (inFlightScansRef.current === 0 && manifestRef.current !== null) {
            setScanState((prev) => (prev === 'scanning' ? 'ready' : prev));
          }
        };
        let sessionStarted = false;
        let trackerRegistered = false;
        let activated = false;
        const applyProgressiveManifest = (nextManifest: LiveCompareManifestData) => {
          const section = shelfSectionKey(nextManifest);
          if (!sessionStarted) {
            inv?.addScan({
              keyframeId: kfId,
              section,
              manifest: nextManifest,
              pose: capturePose,
              createdAtMs: Date.now(),
              frameQuality: scanFrameQuality,
              // Contract #934 Step 2: with no active tracker relock the pose is
              // a guess, so an exact/bilingual label match may still merge a
              // jar that drifted past the overlap radius.
              driftMerge: trackedKeyframeIdRef.current == null,
            });
            sessionStarted = true;
          } else {
            inv?.updateManifest(kfId, nextManifest, section, scanFrameQuality, {
              driftMerge: trackedKeyframeIdRef.current == null,
            });
          }
          syncInventoryState();
          const shouldActivate = shouldActivateScanResult({
            scanKeyframeId: kfId,
            // Only an active tracker relock blocks a new shelf's activation;
            // the previously rendered keyframe id must not latch the view to
            // the old shelf after the tracker loses lock (tracked = null).
            activeKeyframeId: trackedKeyframeIdRef.current,
            scanPose: capturePose,
            currentPose: poseTrackerRef.current?.getPose() || capturePose,
            hasActiveManifest: !!manifestRef.current,
            incomingItemCount: nextManifest.items.length,
            activeItemCount: manifestRef.current?.items?.length ?? 0,
          });
          if (shouldActivate && !activated) {
            activateKeyframeManifest(kfId);
            activated = true;
          } else if (shouldActivate || activeKeyframeIdRef.current === kfId) {
            // Silent in-place patch: never reset projected boxes, tracker lock
            // or selection while Pass 1 items / Pass 2 details arrive.
            const active = inv?.getRecord(kfId)?.manifest || nextManifest;
            manifestRef.current = active;
            setManifest(active);
          }
          sendCompareManifest(manifestRef.current, activeKeyframeIdRef.current);
        };
        let reg6ResolvedSection: string | null = null;
        const getReg6Section = (nextManifest: LiveCompareManifestData): string => {
          if (reg6ResolvedSection) return reg6ResolvedSection;
          const existingRecords = inv
            ? inv.getKeyframeIds()
                .filter((id) => id !== kfId)
                .map((id) => inv.getRecord(id))
                .filter((r): r is KeyframeInventoryRecord => !!r)
            : [];
          reg6ResolvedSection = resolveShelfSectionKey({
            manifest: nextManifest,
            capturePose,
            existingRecords,
          });
          return reg6ResolvedSection;
        };
        const registerTrackerKeyframe = (nextManifest: LiveCompareManifestData, opts: { allowUpdate?: boolean; activate?: boolean } = {}) => {
          if (trackerRegistered && !opts.allowUpdate) return;
          trackerRegistered = true;
          const section = opts.allowUpdate ? getReg6Section(nextManifest) : shelfSectionKey(nextManifest);
          latestKeyframeEpochRef.current += 1;
          trackerRef.current?.addKeyframe({
            id: kfId,
            section,
            label: nextManifest.summary
              ? nextManifest.summary.slice(0, 60)
              : `live-scan-${scanCountRef.current}`,
            gray: gray.slice(),
            width: pw,
            height: ph,
            boxes: reg6EnabledRef.current
              ? (() => {
                  const invRows = inv?.list().filter((r) => (r.keyframeId === kfId || r.lastFrameId === kfId) && !isFullFrameFallbackBox(r.box_2d)) || [];
                  return invRows.length > 0
                    ? invRows.map((r) => ({ id: r.itemId, x: r.box_2d[1] / 1000, y: r.box_2d[0] / 1000, w: Math.max(0, r.box_2d[3] - r.box_2d[1]) / 1000, h: Math.max(0, r.box_2d[2] - r.box_2d[0]) / 1000 }))
                    : nextManifest.items.map(box2dToTrackedBox);
                })()
              : nextManifest.items.map(box2dToTrackedBox),
            ...(captureAim ? { gyroAim: { yaw: captureAim.yaw, pitch: captureAim.pitch } } : {}),
            ...(opts.activate ? { activate: true } : {}),
            ...buildReg6KeyframeReplaceOptions(Boolean(opts.allowUpdate)),
          });
          if (reg6EnabledRef.current && gray && pw > 0 && ph > 0) {
            const savedItems = (inv?.list() || [])
              .filter((r) => (r.keyframeId === kfId || r.lastFrameId === kfId) && !isFullFrameFallbackBox(r.box_2d))
              .map((r) => ({ itemId: r.itemId, box_2d: r.box_2d }));
            if (savedItems.length > 0) {
              lastSavedKeyframeImageRef.current = {
                keyframeId: kfId,
                gray: gray.slice(),
                width: pw,
                height: ph,
                items: savedItems,
              };
            }
          }
          needsNewScanRef.current = false;
          needsNewScanSinceRef.current = null;
        };
        const streamedItems: Pass1StreamItem[] = [];
        let pass1Seen = false;
        let pass1Manifest: LiveCompareManifestData | null = null;
        let pass2Seen = false;
        let reg6RankingPending = false;
        let reg6CompleteSeen = false;
        let lastReg6Items: Reg6Observation[] = [];
        const reg6ProgressItems: Reg6Observation[] = [];
        const reg6ProgressKeys = new Set<string>();
        const commitReg6Manifest = (stage: 'progress' | 'complete' | 'ranked', nextManifest: LiveCompareManifestData) => {
          const existingCount = manifestRef.current?.items?.length ?? 0;
          const action = decideReg6ManifestCommit({
            stage,
            scanKeyframeId: kfId,
            activeKeyframeId: activeKeyframeIdRef.current,
            trackedKeyframeId: trackedKeyframeIdRef.current,
            reason,
            incomingItemCount: nextManifest.items.length,
            existingItemCount: existingCount,
            scanPose: capturePose,
            currentPose: poseTrackerRef.current?.getPose() || capturePose,
          });
          if (action === 'ignore') return action;
          const section = getReg6Section(nextManifest);
          inv?.setKeyframeManifest(kfId, nextManifest, capturePose, section);
          if (action === 'update_active') {
            manifestRef.current = nextManifest;
            setManifest(nextManifest);
          } else if (action === 'activate_new') {
            activateKeyframeManifest(kfId);
          }
          if ((stage === 'progress' || stage === 'complete') && nextManifest.items.length > 0) {
            registerTrackerKeyframe(nextManifest, {
              allowUpdate: true,
              activate: action === 'activate_new' || action === 'update_active',
            });
          }
          return action;
        };
        let streamError = '';
        let firstStreamItemSeen = false;
        const handleStreamEvent = (ev: LiveCompareStreamEvent) => {
          if (ev.type === 'item' && ev.item) {
            if (!firstStreamItemSeen) {
              firstStreamItemSeen = true;
              recordLiveDebug('scan', 'first_item', {
                scanId,
                elapsedMs: typeof ev.elapsedMs === 'number' ? ev.elapsedMs : null,
                label: String(ev.item.label || '').slice(0, 80),
              });
            }
            streamedItems.push(ev.item);
            if (!pass1Manifest) {
              const partial = buildCoarseManifestFromPass1Items(streamedItems);
              if (partial.items.length > 0) {
                applyProgressiveManifest(partial);
                setRefining(true);
                setScanPhase('coarse');
              }
            }
          } else if (reg6Enabled && (ev as any)?.type === 'reg6_call') {
            const callEv = ev as any;
            recordLiveDebug('scan', 'agent_call', {
              callId: String(callEv.callId || ''),
              scanId,
              role: String(callEv.role || 'vision'),
              region: String(callEv.region || 'whole'),
              triggerReason: String(callEv.triggerReason || reason),
              provider: String(callEv.provider || '—'),
              model: String(callEv.model || DEFAULT_REG6_SCAN_MODEL),
              state: String(callEv.state || 'ok'),
              startedAtMs: callEv.startedAtMs,
              finishedAtMs: callEv.finishedAtMs,
              ttftMs: callEv.ttftMs ?? null,
              totalMs: callEv.totalMs ?? null,
              usage: callEv.usage ?? null,
              ...(callEv.error ? { error: String(callEv.error) } : {}),
            });
          } else if (reg6Enabled && (ev as any)?.type === 'reg6_ack') {
            const ackEv = ev as any;
            recordLiveDebug('scan', 'reg6_ack', {
              scanId,
              serverStartMs: typeof ackEv.serverStartMs === 'number' ? ackEv.serverStartMs : null,
              elapsedMs: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startMs),
            });
          } else if (reg6Enabled && (ev as any)?.type === 'reg6_progress') {
            const progEv = ev as any;
            const progModel = scanModelLabel(progEv.model || DEFAULT_REG6_SCAN_MODEL);
            setScanModel(progModel);
            if (!reg6CompleteSeen && progEv.stage === 'whole' && Array.isArray(progEv.items) && progEv.items.length > 0) {
              let addedCount = 0;
              for (const rawItem of progEv.items as Reg6Observation[]) {
                const key = String(rawItem?.name || '').trim().toLowerCase();
                if (!key) continue;
                const existingIdx = reg6ProgressItems.findIndex((x) => String(x?.name || '').trim().toLowerCase() === key);
                if (existingIdx >= 0) {
                  if (progEv.stage === 'whole') {
                    reg6ProgressItems[existingIdx] = rawItem;
                  }
                  continue;
                }
                if (!reg6ProgressKeys.has(key)) {
                  reg6ProgressKeys.add(key);
                  reg6ProgressItems.push(rawItem);
                  addedCount += 1;
                }
              }
              if (addedCount > 0) {
                // #998 PR 3/5: show whole-frame detections immediately as grey "identifying" brackets.
                inv?.addReg6Frame({
                  frameId: kfId,
                  items: reg6ProgressItems.map((it) => ({ ...it, frame_id: kfId, source: 'whole' as const })),
                  pose: capturePose,
                  createdAtMs: Date.now(),
                  projectedBoxesByItemId: captureProjectedBoxes,
                  captureAim,
                  captureFov,
                  stage: 'progress',
                });
                const coarseReg6 = buildReg6LiveManifest({ items: reg6ProgressItems });
                const action = commitReg6Manifest('progress', coarseReg6);
                syncInventoryState();
                setV10Revision((v) => v + 1);
                recordLiveDebug('scan', 'reg6_progress', {
                  scanId,
                  stage: progEv.stage,
                  region: progEv.region || null,
                  itemCount: reg6ProgressItems.length,
                  commitAction: action,
                  elapsedMs: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startMs),
                });
                if (action !== 'ignore') {
                  setScanPhase('coarse');
                  setRefining(true);
                }
                scheduleNutritionForNewItems('whole-new', false);
              }
            }
          } else if (reg6Enabled && isReg6CompletePayload(ev)) {
            const reg6Ev = ev as any;
            reg6CompleteSeen = true;
            lastReg6Items = Array.isArray(reg6Ev.items) ? reg6Ev.items : [];
            const answeredModel = scanModelLabel(reg6Ev.meta?.model || DEFAULT_REG6_SCAN_MODEL);
            const latencyMs = typeof reg6Ev.meta?.latencyMs === 'number' ? reg6Ev.meta.latencyMs : 0;
            setScanModel(answeredModel);
            setLastScanMeta({
              scanId,
              model: answeredModel,
              failoverFrom: null,
              ttfiMs: null,
              pass1Ms: latencyMs,
              pass2Ms: null,
              totalMs: latencyMs,
              itemCount: lastReg6Items.length,
              error: null,
              updatedAt: Date.now(),
            });
            inv?.removeScanningPlaceholder(kfId);
            const reg6NormalizedItems = lastReg6Items.map((it) => ({
              ...it,
              frame_id: kfId,
            }));
            inv?.addReg6Frame({
              frameId: kfId,
              items: reg6NormalizedItems,
              unreadable: Array.isArray(reg6Ev.unreadable) ? reg6Ev.unreadable : [],
              pose: capturePose,
              createdAtMs: Date.now(),
              projectedBoxesByItemId: captureProjectedBoxes,
              captureAim,
              captureFov,
            });
            setV10FoodModel(answeredModel);
            const nowTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
            for (const row of inv?.list() || []) {
              if (!v10LockedAtRef.current.has(row.itemId)) v10LockedAtRef.current.set(row.itemId, nowTs);
            }
            setV10Revision((v) => v + 1);
            const reg6Manifest = buildReg6LiveManifest({ items: lastReg6Items });
            const commitAction = commitReg6Manifest('complete', reg6Manifest);
            const preserveExisting = commitAction === 'ignore';
            recordLiveDebug('scan', 'reg6_complete', {
              scanId,
              model: answeredModel,
              itemCount: lastReg6Items.length,
              latencyMs,
              preservedExisting: preserveExisting,
              commitAction,
            });
            const hasItems = lastReg6Items.length > 0;
            reg6RankingPending = hasItems;
            reg6RankingPendingRef.current = hasItems;
            pass1Seen = true;
            pass2Seen = true;
            inv?.clearIdentifyingForFrame(kfId);
            setScanPhase('complete');
            syncInventoryState();
            releaseSlot();
            setScanState('ready');
            setRefining(false);
            finishCommon();
            if (hasItems) {
              scheduleNutritionForNewItems('tiles-new', true);
            }
          } else if (reg6Enabled && isReg6RankedPayload(ev)) {
            const rankedEv = ev as any;
            const nonFoodIds = Array.isArray(rankedEv.nonFoodIds) ? rankedEv.nonFoodIds : undefined;
            const nonFoodLabels = Array.isArray(rankedEv.nonFoodLabels) ? rankedEv.nonFoodLabels : undefined;
            inv?.applyReg6ClinicalRanking({
              frameId: kfId,
              ranked: Array.isArray(rankedEv.ranked) ? rankedEv.ranked : [],
              nonFoodIds,
              nonFoodLabels,
              summary: typeof rankedEv.summary === 'string' ? rankedEv.summary : undefined,
              recommendedId: typeof rankedEv.recommendedId === 'string' ? rankedEv.recommendedId : undefined,
            });
            inv?.clearIdentifyingForFrame(kfId);
            if (lastReg6Items.length > 0) {
              const rankedManifest = buildReg6LiveManifest({
                items: lastReg6Items,
                ranked: Array.isArray(rankedEv.ranked) ? rankedEv.ranked : [],
                nonFoodIds,
                nonFoodLabels,
                summary: typeof rankedEv.summary === 'string' ? rankedEv.summary : undefined,
                recommendedId: typeof rankedEv.recommendedId === 'string' ? rankedEv.recommendedId : undefined,
              });
              commitReg6Manifest('ranked', rankedManifest);
            }
            reg6RankingPending = false;
            reg6RankingPendingRef.current = false;
            syncInventoryState();
            setV10Revision((v) => v + 1);
            setRefining(false);
            setScanPhase('complete');
            sendCompareManifest(manifestRef.current, activeKeyframeIdRef.current);
          } else if (ev.type === 'pass1_complete' && ev.manifest) {
            const coarse = normalizeLiveCompareManifest(
              ev.manifest.items?.length || streamedItems.length === 0
                ? ev.manifest
                : { ...ev.manifest, items: streamedItems },
            );
            pass1Manifest = coarse;
            pass1Seen = true;
            applyProgressiveManifest(coarse);
            registerTrackerKeyframe(coarse);
            finishCommon();
            releaseSlot();
            setScanState('ready');
            setRefining(true);
            setScanPhase('refining');
            const meta = ev.meta || {};
            const answeredModel = String(meta.model || DEFAULT_LIVE_COMPARE_SCAN_MODEL);
            const ttfiMs = typeof meta.ttfiMs === 'number' ? meta.ttfiMs : null;
            const pass1Ms = typeof meta.pass1Ms === 'number' ? meta.pass1Ms : null;
            const totalMs = typeof meta.totalMs === 'number' ? meta.totalMs : (pass1Ms ?? 0);
            setScanModel(answeredModel);
            setLastScanMeta((prev) => ({
              scanId,
              model: answeredModel,
              failoverFrom: meta.failoverFrom ?? null,
              ttfiMs,
              pass1Ms,
              pass2Ms: null,
              totalMs,
              itemCount: Number.isFinite(Number(meta.itemCount)) ? Number(meta.itemCount) : coarse.items.length,
              error: null,
              updatedAt: Date.now(),
            }));
            recordLiveDebug('scan', 'pass1_complete', {
              scanId,
              model: answeredModel,
              failoverFrom: meta.failoverFrom ?? null,
              ttfiMs,
              pass1Ms,
              totalMs,
              itemCount: coarse.items.length,
              latencyMs: typeof meta.latencyMs === 'number' ? meta.latencyMs : null,
            });
          } else if (ev.type === 'pass2_complete' && ev.manifest) {
            const enriched = normalizeLiveCompareManifest(ev.manifest);
            if (!pass1Manifest) {
              pass1Manifest = enriched;
              registerTrackerKeyframe(enriched);
              finishCommon();
              releaseSlot();
            }
            pass2Seen = true;
            applyProgressiveManifest(enriched);
            setRefining(false);
            setScanPhase('complete');
            const meta = ev.meta || {};
            const answeredModel = String(meta.model || scanModelRef.current || DEFAULT_LIVE_COMPARE_SCAN_MODEL);
            const ttfiMs = typeof meta.ttfiMs === 'number' ? meta.ttfiMs : null;
            const pass1Ms = typeof meta.pass1Ms === 'number' ? meta.pass1Ms : null;
            const pass2Ms = typeof meta.pass2Ms === 'number' ? meta.pass2Ms : null;
            const totalMs = typeof meta.totalMs === 'number' ? meta.totalMs : null;
            setScanModel(answeredModel);
            setLastScanMeta((prev) => ({
              scanId,
              model: answeredModel,
              failoverFrom: meta.failoverFrom ?? prev?.failoverFrom ?? null,
              ttfiMs: ttfiMs ?? prev?.ttfiMs ?? null,
              pass1Ms: pass1Ms ?? prev?.pass1Ms ?? null,
              pass2Ms,
              totalMs: totalMs ?? prev?.totalMs ?? 0,
              itemCount: enriched.items.length,
              error: meta.error ?? null,
              updatedAt: Date.now(),
            }));
            recordLiveDebug('scan', 'pass2_complete', {
              scanId,
              model: answeredModel,
              failoverFrom: meta.failoverFrom ?? null,
              ttfiMs,
              pass1Ms,
              pass2Ms,
              totalMs,
              rankedCount: typeof meta.rankedCount === 'number' ? meta.rankedCount : (enriched.ranked?.length ?? 0),
              degraded: !!meta.degraded,
              error: meta.error ?? null,
            });
          } else if (ev.type === 'error') {
            streamError = ev.error || 'stream_error';
            recordLiveDebug('scan', 'stream_error', { scanId, error: streamError });
          }
        };
        const transportRes = await raceWithAbort(sendStreamingScanRequest({
          url: scanEndpointRef.current,
          body: requestBody,
          headers: transportHeaders,
          signal: watchdog.signal,
          onUploadStart: (ev) => {
            recordLiveDebug('scan', 'upload_start', {
              keyframeId: kfId,
              bodyBytes: ev.bodyBytes,
            });
          },
          onUploadEnd: (ev) => {
            recordLiveDebug('scan', 'upload_end', {
              keyframeId: kfId,
              uploadMs: ev.uploadMs,
              bodyBytes: ev.bodyBytes,
            });
          },
          onResponseHeaders: (ev) => {
            scanId = ev.scanId;
            recordLiveDebug('scan', 'response_headers', {
              keyframeId: kfId,
              scanId: ev.scanId,
              status: ev.status,
              headersMs: ev.headersMs,
              contentType: ev.contentType,
            });
            recordLiveDebug('scan', 'response', {
              scanId: ev.scanId,
              status: ev.status,
              contentType: ev.contentType,
            });
            watchdog.touch();
          },
          onChunk: () => {
            watchdog.touch();
          },
          onLine: (line) => {
            const ev = parseStreamEventLine(line);
            if (ev) handleStreamEvent(ev);
            watchdog.touch();
          },
        }), watchdog.signal);
        if (!transportRes.ok) {
          const httpErr: any = new Error(`HTTP ${transportRes.status}`);
          httpErr.status = transportRes.status;
          throw httpErr;
        }
        if (!transportRes.streamed) {
          nonStreamRawText = transportRes.rawText;
        } else {
        if (!pass1Seen) {
          if (streamedItems.length > 0) {
            const coarse = buildCoarseManifestFromPass1Items(streamedItems);
            pass1Manifest = coarse;
            applyProgressiveManifest(coarse);
            registerTrackerKeyframe(coarse);
            finishCommon();
            releaseSlot();
            setScanState('ready');
          } else {
            throw new Error(streamError || 'stream_incomplete');
          }
        } else if (!pass2Seen) {
          // Pass 2 degraded/aborted after Pass 1: keep the coarse manifest.
          setRefining(false);
          setScanPhase('complete');
        }
        if (reg6RankingPending) {
          // Ranking skipped/degraded after reg6_complete: keep vision rows.
          inv?.clearIdentifyingForFrame(kfId);
          reg6RankingPending = false;
          reg6RankingPendingRef.current = false;
          setRefining(false);
          setScanPhase('complete');
        }
        scheduleDebugSyncRef.current?.();
        return;
        }
      }
      watchdog.touch();
      const json = JSON.parse(nonStreamRawText || '{}');
      if (reg6Enabled && isReg6CompletePayload(json)) {
        const reg6Json = json as any;
        const reg6Items: Reg6Observation[] = Array.isArray(reg6Json.items) ? reg6Json.items : [];
        const answeredModel = scanModelLabel(reg6Json.meta?.model || DEFAULT_REG6_SCAN_MODEL);
        const latencyMs = typeof reg6Json.meta?.latencyMs === 'number' ? reg6Json.meta.latencyMs : 0;
        setScanModel(answeredModel);
        setLastScanMeta({
          scanId,
          model: answeredModel,
          failoverFrom: null,
          ttfiMs: null,
          pass1Ms: latencyMs,
          pass2Ms: null,
          totalMs: latencyMs,
          itemCount: reg6Items.length,
          error: null,
          updatedAt: Date.now(),
        });
        inv?.removeScanningPlaceholder(kfId);
        inv?.addReg6Frame({
          frameId: String(reg6Json.frame_id || kfId),
          items: reg6Items,
          unreadable: Array.isArray(reg6Json.unreadable) ? reg6Json.unreadable : [],
          pose: capturePose,
          createdAtMs: Date.now(),
          projectedBoxesByItemId: captureProjectedBoxes,
          captureAim,
          captureFov,
        });
        const clinical = reg6Json.clinical;
        const hasClinical = isReg6RankedPayload(clinical);
        const clinicalNonFoodIds = hasClinical && Array.isArray(clinical.nonFoodIds) ? clinical.nonFoodIds : undefined;
        const clinicalNonFoodLabels = hasClinical && Array.isArray(clinical.nonFoodLabels) ? clinical.nonFoodLabels : undefined;
        if (hasClinical) {
          inv?.applyReg6ClinicalRanking({
            frameId: String(clinical.frame_id || reg6Json.frame_id || kfId),
            ranked: Array.isArray(clinical.ranked) ? clinical.ranked : [],
            nonFoodIds: clinicalNonFoodIds,
            nonFoodLabels: clinicalNonFoodLabels,
            summary: typeof clinical.summary === 'string' ? clinical.summary : undefined,
            recommendedId: typeof clinical.recommendedId === 'string' ? clinical.recommendedId : undefined,
          });
        }
        const reg6Manifest = buildReg6LiveManifest({
          items: reg6Items,
          ranked: hasClinical && Array.isArray(clinical.ranked) ? clinical.ranked : undefined,
          nonFoodIds: clinicalNonFoodIds,
          nonFoodLabels: clinicalNonFoodLabels,
          summary: hasClinical && typeof clinical.summary === 'string' ? clinical.summary : undefined,
          recommendedId: hasClinical && typeof clinical.recommendedId === 'string' ? clinical.recommendedId : undefined,
        });
        const existingJsonCount = manifestRef.current?.items?.length ?? 0;
        const jsonAction = decideReg6ManifestCommit({
          stage: 'complete',
          scanKeyframeId: kfId,
          activeKeyframeId: activeKeyframeIdRef.current,
          trackedKeyframeId: trackedKeyframeIdRef.current,
          reason,
          incomingItemCount: reg6Manifest.items.length,
          existingItemCount: existingJsonCount,
          scanPose: capturePose,
          currentPose: poseTrackerRef.current?.getPose() || capturePose,
        });
        if (jsonAction !== 'ignore') {
          inv?.setKeyframeManifest(kfId, reg6Manifest, capturePose, 'reg_6');
          if (jsonAction === 'update_active') {
            manifestRef.current = reg6Manifest;
            setManifest(reg6Manifest);
          } else if (jsonAction === 'activate_new') {
            activateKeyframeManifest(kfId);
          }
        }
        syncInventoryState();
        finishCommon();
        setScanState('ready');
        setRefining(false);
        setScanPhase('complete');
        if (hasClinical) {
          sendCompareManifest(manifestRef.current, activeKeyframeIdRef.current);
        }
        scheduleDebugSyncRef.current?.();
        return;
      }
      const next = normalizeLiveCompareManifest(json);
      const section = shelfSectionKey(next);
      if (inv) {
        inv.addScan({
          keyframeId: kfId,
          section,
          manifest: next,
          pose: capturePose,
          createdAtMs: Date.now(),
          frameQuality: scanFrameQuality,
          driftMerge: trackedKeyframeIdRef.current == null,
        });
        syncInventoryState();
      }
      const jsonMeta = (json as any)?.meta || {};
      const jsonModel = String(jsonMeta.model || DEFAULT_LIVE_COMPARE_SCAN_MODEL);
      setScanModel(jsonModel);
      setLastScanMeta({
        scanId,
        model: jsonModel,
        failoverFrom: jsonMeta.failoverFrom ?? null,
        ttfiMs: typeof jsonMeta.ttfiMs === 'number' ? jsonMeta.ttfiMs : null,
        pass1Ms: typeof jsonMeta.pass1Ms === 'number' ? jsonMeta.pass1Ms : null,
        pass2Ms: typeof jsonMeta.pass2Ms === 'number' ? jsonMeta.pass2Ms : null,
        totalMs: Number(jsonMeta.totalMs ?? jsonMeta.latencyMs ?? 0) || 0,
        itemCount: next.items.length,
        error: jsonMeta.error ?? null,
        updatedAt: Date.now(),
      });
      recordLiveDebug('scan', 'json_complete', {
        scanId,
        model: jsonModel,
        failoverFrom: jsonMeta.failoverFrom ?? null,
        ttfiMs: jsonMeta.ttfiMs ?? null,
        pass1Ms: jsonMeta.pass1Ms ?? null,
        totalMs: jsonMeta.totalMs ?? jsonMeta.latencyMs ?? null,
        itemCount: next.items.length,
        payloadKb: approxDataUrlKb(dataUrl),
      });

      // Register this scan frame as a multi-keyframe tracker reference (with
      // One-Euro smoothing). Stable manifest labels group rescans of the same
      // shelf into one section while a different shelf becomes a new section.
      latestKeyframeEpochRef.current += 1;
      trackerRef.current?.addKeyframe({
        id: kfId,
        section,
        label: next.summary ? next.summary.slice(0, 60) : `live-scan-${scanCountRef.current}`,
        gray: gray.slice(),
        width: pw,
        height: ph,
        boxes: next.items.map(box2dToTrackedBox),
        ...(captureAim ? { gyroAim: { yaw: captureAim.yaw, pitch: captureAim.pitch } } : {}),
      });
      needsNewScanRef.current = false;
      needsNewScanSinceRef.current = null;

      finishCommon();
      setRefining(false);
      setScanPhase('complete');

      // Scans finishing after panning away still enter the session inventory
      // above, but must never paint cross-section labels on the live view.
      // Only the active/initial keyframe activates here; other keyframes switch
      // when the tracker actually relocks them (or when no manifest exists).
      const shouldActivate = shouldActivateScanResult({
        scanKeyframeId: kfId,
        // Same rule as the NDJSON path: a new shelf activates when the
        // tracker is untracked instead of inheriting the stale keyframe id.
        activeKeyframeId: trackedKeyframeIdRef.current,
        scanPose: capturePose,
        currentPose: poseTrackerRef.current?.getPose() || capturePose,
        hasActiveManifest: !!manifestRef.current,
        incomingItemCount: next.items.length,
        activeItemCount: manifestRef.current?.items?.length ?? 0,
      });
      if (shouldActivate) {
        activateKeyframeManifest(kfId);
      }
      // Sync cumulative inventory + active visible items to the real Live guide.
      sendCompareManifest(manifestRef.current, activeKeyframeIdRef.current);
      scheduleDebugSyncRef.current?.();
    } catch (err: any) {
      // A scan that never produced a manifest must not leave its pending
      // placeholder behind in the inventory drawer.
      if (kfId && inventoryRef.current?.removeScanningPlaceholder(kfId)) {
        syncInventoryState();
      }
      if (isOverlayClosedAbort(err, isOpenRef.current)) {
        if (retryTimerRef.current !== null) {
          window.clearTimeout(retryTimerRef.current);
          retryTimerRef.current = null;
        }
        return;
      }
      if (isStalePanAbort(err)) {
        recordLiveDebug('scan', 'stale_pan_cancel', { reason, keyframeId: kfId });
        setRefining(false);
        setScanState(manifestRef.current ? 'ready' : 'idle');
        return;
      }
      if (isScanTimeoutError(err) || watchdog?.timeoutReason) {
        const reason = watchdog?.timeoutReason || 'idle_timeout';
        recordLiveDebug('scan', 'timeout', {
          reason,
          timeoutMs: Number.isFinite(Number(err?.timeoutMs)) ? Number(err?.timeoutMs) : null,
          inFlight: inFlightScansRef.current,
          hasManifest: !!manifestRef.current,
          error: String(err?.message || err).slice(0, 180),
        });
        setRefining(false);
        setScanError(formatScanErrorMessage(t, err));
        setScanState(manifestRef.current ? 'ready' : 'error');
      }
      // Throttled / offline / flaky mobile network: keep the existing manifest,
      // highlights, tracked boxes and canvas; show a non-blocking retry pill
      // and retry the REST scan with backoff (or when connectivity returns).
      const isTimeoutFailure = isScanTimeoutError(err) || Boolean(watchdog?.timeoutReason);
      if (isTimeoutFailure) timeoutRetryCountRef.current += 1;
      const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
      const decision = handleFlakyNetworkScanRetry({
        attempt: isTimeoutFailure ? timeoutRetryCountRef.current : retryAttemptRef.current + 1,
        error: err,
        httpStatus: typeof err?.status === 'number' ? err.status : null,
        online,
        isTimeout: isTimeoutFailure,
      });
      if (decision.retry) {
        retryAttemptRef.current += 1;
        nextRetrySmallerRef.current = Boolean(decision.smallerRetry);
        setRetryState({ active: true, attempt: retryAttemptRef.current });
        recordLiveDebug('scan', 'retry_scheduled', {
          attempt: retryAttemptRef.current,
          classification: decision.classification,
          delayMs: decision.delayMs,
          smallerRetry: Boolean(decision.smallerRetry),
          error: String(err?.message || err).slice(0, 180),
        });
        if (manifestRef.current) {
          setScanState('ready');
          setScanError('');
        } else {
          setScanState('error');
          setScanError(formatScanErrorMessage(t, err));
        }
        if (decision.classification !== 'offline') {
          if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
          retryTimerRef.current = window.setTimeout(() => {
            retryTimerRef.current = null;
            if (frozenRef.current) return;
            void triggerScanRef.current('retry');
          }, decision.delayMs);
        }
      } else {
        retryAttemptRef.current = 0;
        setRetryState(null);
        setRefining(false);
        setScanPhase('idle');
        setScanState('error');
        const msg = formatScanErrorMessage(t, err);
        setScanError(msg);
        recordLiveDebug('scan', 'failed', {
          attempt: retryAttemptRef.current + 1,
          classification: decision.classification,
          reason: decision.reason,
          error: String(err?.message || err).slice(0, 180),
        });
        setLastScanMeta((prev) => (prev
          ? { ...prev, error: String(err?.message || err).slice(0, 180), updatedAt: Date.now() }
          : prev));
      }
      scheduleDebugSyncRef.current?.();
    } finally {
      if (watchdog) {
        watchdog.dispose();
        scanWatchdogsRef.current.delete(watchdog);
      }
      reg6RankingPendingRef.current = false;
      if (activeBgScanRef.current?.reason === reason) activeBgScanRef.current = null;
      lastScanCompletedAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (heldSlot) {
        releaseInFlightScanSlot(inFlightScansRef);
        scanningRef.current = inFlightScansRef.current > 0;
        if (inFlightScansRef.current === 0) {
          setScanState((prev) => (prev === 'scanning' ? (manifestRef.current !== null ? 'ready' : 'idle') : prev));
        }
      }
    }
  }, [t, activateKeyframeManifest, sendCompareManifest, syncInventoryState, reg6Enabled]);

  const triggerScanRef = useRef(triggerScan);
  triggerScanRef.current = triggerScan;

  // Auto-shared debug trace: fire-and-forget POST (debounced ~4s after scan
  // complete/error/timeout, voice drop, rejected relock) and immediate flush
  // (sendBeacon / keepalive fetch) when the overlay closes or unmounts.
  const syncDebugTraceNow = useCallback(async (opts: { beacon?: boolean; silent?: boolean } = {}) => {
    if (typeof window === 'undefined') return;
    const sid = debugSessionIdRef.current;
    if (!sid) return;
    if (debugSyncTimerRef.current !== null) {
      window.clearTimeout(debugSyncTimerRef.current);
      debugSyncTimerRef.current = null;
    }
    debugSyncDirtyRef.current = false;
    const events = liveDebugTrace.list();
    const lastErrorEvent = [...events].reverse().find((ev) => (
      ev.cat === 'scan' && (ev.ev === 'failed' || ev.ev === 'timeout' || ev.ev === 'stream_error')
    ));
    const lastErrorMessage = lastErrorEvent?.data && typeof lastErrorEvent.data === 'object'
      ? String((lastErrorEvent.data as any).error || (lastErrorEvent.data as any).reason || '')
      : '';
    const payload = buildLiveCompareDebugPayload({
      sessionId: sid,
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
      summary: {
        scanCount: scanCountRef.current,
        acceptedRelocks: trackDebugRef.current.acceptedRelocks,
        rejectedRelocks: trackDebugRef.current.rejectedRelocks,
        lastError: scanErrorRef.current || lastScanMetaRef.current?.error || lastErrorMessage || null,
        lastModel: scanModelRef.current,
        lastTotalMs: lastScanMetaRef.current?.totalMs ?? null,
        voiceState: voiceStateRef.current,
        voiceError: voiceErrorRef.current || null,
        keyframeCount: trackerKeyframeCountRef.current,
        inventoryTotal: inventoryRef.current?.list().length ?? 0,
      },
      events,
    });
    let body = '';
    try { body = JSON.stringify(payload); } catch { return; }
    if (!opts.silent && !opts.beacon) {
      setDebugSyncStatus({ state: 'syncing', at: null, error: '' });
    }
    if (opts.beacon) {
      try {
        if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
          const blob = new Blob([body], { type: 'application/json' });
          const sent = navigator.sendBeacon(LIVE_COMPARE_DEBUG_SYNC_ENDPOINT, blob);
          if (sent) {
            if (!opts.silent) setDebugSyncStatus({ state: 'synced', at: Date.now(), error: '' });
            return;
          }
        }
      } catch { /* fall back to keepalive fetch */ }
    }
    try {
      if (typeof fetch !== 'function') throw new Error('fetch_unavailable');
      const res = await fetch(LIVE_COMPARE_DEBUG_SYNC_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (!opts.silent) setDebugSyncStatus({ state: 'synced', at: Date.now(), error: '' });
    } catch (err: any) {
      if (!opts.silent) {
        setDebugSyncStatus({ state: 'error', at: null, error: String(err?.message || err).slice(0, 120) });
      }
    }
  }, []);
  syncDebugTraceRef.current = syncDebugTraceNow;

  const scheduleDebugSync = useCallback((delayMs: number = LIVE_COMPARE_DEBUG_SYNC_DEBOUNCE_MS) => {
    if (typeof window === 'undefined' || !debugSessionIdRef.current) return;
    debugSyncDirtyRef.current = true;
    if (debugSyncTimerRef.current !== null) window.clearTimeout(debugSyncTimerRef.current);
    debugSyncTimerRef.current = window.setTimeout(() => {
      debugSyncTimerRef.current = null;
      void syncDebugTraceRef.current({});
    }, Math.max(0, Number.isFinite(Number(delayMs)) ? Number(delayMs) : LIVE_COMPARE_DEBUG_SYNC_DEBOUNCE_MS));
  }, []);
  scheduleDebugSyncRef.current = scheduleDebugSync;

  const handleToolCalls = useCallback((calls: LiveToolCall[]) => {
    const inv = inventoryRef.current;
    const activeManifest = manifestRef.current;
    const activeKf = activeKeyframeIdRef.current;
    const responses: Array<{ id?: string; name: string; response: any }> = [];
    const collected: string[] = [];
    let rescan = false;
    for (const call of Array.isArray(calls) ? calls : []) {
      const name = String(call?.name || '');
      if (name === 'highlight') {
        const raw = (call?.args as any)?.ids ?? (call?.args as any)?.itemIds;
        const resolved = inv && activeManifest
          ? resolveInventoryHighlightTargets(Array.isArray(raw) ? raw : [], {
              activeManifest,
              activeKeyframeId: activeKf,
              inventory: inv,
            })
          : { ids: [] as string[], activeLocalIds: [] as string[], offscreenItemId: null as string | null };
        for (const id of resolved.ids) if (!collected.includes(id)) collected.push(id);
        responses.push({
          id: call?.id,
          name,
          response: resolved.ids.length > 0
            ? { ok: true, highlighted: resolved.ids }
            : { ok: false, error: 'unknown_item_ids' },
        });
      } else if (name === 'request_rescan') {
        rescan = true;
        responses.push({ id: call?.id, name, response: { ok: true, status: 'rescan_requested' } });
      } else {
        responses.push({ id: call?.id, name: name || 'unknown', response: { ok: false, error: 'unknown_tool' } });
      }
    }
    for (const resp of responses) {
      voiceClientRef.current?.sendToolResult(resp.id, resp.name, resp.response);
    }
    if (collected.length > 0 && inv && activeManifest) {
      const resolved = resolveInventoryHighlightTargets(collected, {
        activeManifest,
        activeKeyframeId: activeKf,
        inventory: inv,
      });
      highlightedRef.current = resolved.activeLocalIds;
      setHighlightedIds(resolved.activeLocalIds);
      if (resolved.offscreenItemId) {
        targetItemIdRef.current = resolved.offscreenItemId;
        setTargetItemId(resolved.offscreenItemId);
        setSelectedId(null);
      } else if (resolved.activeLocalIds.length > 0) {
        const target = inv.findItem(activeKf, resolved.activeLocalIds[0]);
        if (target && reg6Enabled) setV10SelectedItemId(target.itemId);
        if (target) {
          targetItemIdRef.current = target.itemId;
          setTargetItemId(target.itemId);
        }
      }
      if (resolved.activeLocalIds.length > 0) {
        pendingHighlightRef.current = {
          ids: resolved.activeLocalIds,
          startedAt: performance.now(),
        };
      } else {
        pendingHighlightRef.current = null;
      }
    }
    if (rescan) {
      void triggerScanRef.current('voice');
    }
  }, []);

  const handleToolCallsRef = useRef(handleToolCalls);
  handleToolCallsRef.current = handleToolCalls;

  // Expose an internal event so voice/mock adapters (and E2E) can deliver
  // tool calls without bypassing the id-only highlight contract.
  useEffect(() => {
    if (!isOpen || typeof window === 'undefined') return;
    const onEvent = (ev: Event) => {
      const calls = (ev as CustomEvent)?.detail?.calls;
      if (Array.isArray(calls)) handleToolCallsRef.current(calls);
    };
    window.addEventListener('live-compare:toolcall', onEvent as EventListener);
    return () => window.removeEventListener('live-compare:toolcall', onEvent as EventListener);
  }, [isOpen]);

  // Hydrate runtime reg_6 flag from server when caller did not pass reg6Enabled explicitly.
  useEffect(() => {
    if (!isOpen || typeof reg6EnabledProp === 'boolean') return;
    if (typeof fetch !== 'function') return;
    let cancelled = false;
    const base = String(scanEndpoint || '/api/gemini/food-compare-live').replace(/\/+$/, '');
    fetch(`${base}/config`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data || typeof data.reg6Enabled !== 'boolean') return;
        setRuntimeReg6Enabled(data.reg6Enabled);
        if (data.reg6Enabled) {
          try { void voiceClientRef.current?.disconnect('v10-default-off'); } catch { /* ignore */ }
          setVoiceState('off');
          if (!manifestRef.current) {
            setScanModel(DEFAULT_REG6_SCAN_MODEL);
          }
        }
      })
      .catch(() => { /* best-effort; falls back to build-time flag */ });
    return () => { cancelled = true; };
  }, [isOpen, reg6EnabledProp, scanEndpoint]);

  // Bind the overlay lifetime: camera + tracker + voice + draw loop.
  useEffect(() => {
    if (!isOpen) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    let cancelled = false;
    const sessionId = createLiveCompareSessionId();
    debugSessionIdRef.current = sessionId;
    setDebugSessionId(sessionId);
    debugSyncDirtyRef.current = false;
    if (debugSyncTimerRef.current !== null) {
      window.clearTimeout(debugSyncTimerRef.current);
      debugSyncTimerRef.current = null;
    }
    setDebugSyncStatus({ state: 'idle', at: null, error: '' });
    setCameraState('starting');
    setCameraError('');
    setScanState('idle');
    setScanError('');
    setRefining(false);
    setScanPhase('idle');
    setManifest(null);
    manifestRef.current = null;
    setProjected(null);
    projectedRef.current = null;
    setProjectedKeyframeId(null);
    projectedKeyframeIdRef.current = null;
    setTapStatus('idle');
    setTapIndicator(null);
    if (tapIndicatorTimerRef.current !== null) {
      window.clearTimeout(tapIndicatorTimerRef.current);
      tapIndicatorTimerRef.current = null;
    }
    setHighlightedIds([]);
    highlightedRef.current = [];
    setSelectedId(null);
    setFrozen(false);
    frozenRef.current = false;
    frozenFrameUrlRef.current = null;
    setFrozenFrameUrl(null);
    pendingHighlightRef.current = null;
    highlightLatencySamplesRef.current = [];
    setHighlightLatency({ last: null, p95: null, count: 0 });
    setSharp(false);
    setOverlayBlurred(false);
    overlayBlurredRef.current = false;
    setVoiceCaption('');
    setVoiceState(voiceEnabled && !reg6EnabledRef.current ? 'connecting' : 'off');
    scanCountRef.current = 0;
    trackerKeyframeCountRef.current = 0;
    latestKeyframeEpochRef.current = 0;
    cameraReadyRef.current = false;
    initialScanDoneRef.current = false;
    busyRef.current = false;
    scanningRef.current = false;
    prevGrayRef.current = null;
    lastProcessAtRef.current = 0;
    retryAttemptRef.current = 0;
    wrongRelocksRef.current = 0;
    arrowKeyRef.current = '';
    wasOfflineRef.current = typeof navigator !== 'undefined' && navigator.onLine === false;
    setRetryState(null);
    setOffscreenArrow(null);
    setTrackDebug({
      visible: false,
      confidence: 0,
      inliers: 0,
      keyframeId: null,
      status: 'idle',
      section: null,
      needsNewScan: false,
      acceptedRelocks: 0,
      rejectedRelocks: 0,
      rejectedLowConfidence: 0,
      rejectedAmbiguous: 0,
      wrongRelocks: 0,
      lastRejection: null,
      bestCandidate: null,
    });
    lastRelockRef.current = null;
    bestCandidateRef.current = null;
    fpsFramesRef.current = 0;
    fpsWindowStartRef.current = 0;
    fpsValueRef.current = 0;
    lastFpsTraceAtRef.current = 0;
    lastFpsTraceValueRef.current = -1;
    lastFpsTraceTrackedRef.current = null;
    lastFpsTraceKeyframeRef.current = null;
    lookCloserInFlightRef.current = false;
    nextRetrySmallerRef.current = false;
    timeoutRetryCountRef.current = 0;
    stationaryHoldRef.current.clear();
    lastSavedKeyframeImageRef.current = null;
    lastGyroCalibSampleRef.current = null;
    setFps(0);
    // Session-wide state resets for a fresh overlay session.
    inventoryRef.current = new SessionInventory();
    setInventoryItems([]);
    setNeedsUserPrompts([]);
    setTapStatus('idle');
    setInventoryOpen(false);
    setActiveKeyframeId(null);
    activeKeyframeIdRef.current = null;
    trackedKeyframeIdRef.current = null;
    setTargetItemId(null);
    targetItemIdRef.current = null;
    poseTrackerRef.current?.reset();
    setPoseSnapshot({ camX: 0, camY: 0 });
    rollingRef.current?.clear();
    inFlightScansRef.current = 0;
    lastScanStartedAtRef.current = null;
    lastScanCompletedAtRef.current = null;
    nutritionInFlightIdsRef.current.clear();
    if (nutritionDebounceRef.current) { clearTimeout(nutritionDebounceRef.current); nutritionDebounceRef.current = null; }
    v10ExplainAbortRef.current?.abort();
    v10ExplainAbortRef.current = null;
    activeBgScanRef.current = null;
    needsNewScanRef.current = false;
    needsNewScanSinceRef.current = null;
    voiceManifestSignatureRef.current = '';
    gyroArbiterRef.current?.reset();
    keyframeGyroRef.current.clear();
    lastGyroRenderedRef.current = null;
    pauseScanAllowedRef.current = true;
    setGyroSensor(false);
    setGyroPosition(null);

    trackerRef.current = createTrackerBridge((result: RelockFrameResult) => {
      busyRef.current = false;
      if (cancelled) return;
      const { width, height } = lastProcDimsRef.current;
      if (!width || !height) return;
      let next: ProjectedNorm[] = [];
      if (result.tracked && result.boxes.length > 0) {
        // Tracked VLM food boxes arrive after the worker's anti-blink coasting
        // and One-Euro quad smoothing. Display the smoothed quad (deriving its
        // axis-aligned bounds) so jitter during a pan is actually damped on
        // screen, while the raw bbox remains the fallback.
        next = result.boxes.map((b: ProjectedBox) => {
          let x = b.bbox.x;
          let y = b.bbox.y;
          let w = b.bbox.w;
          let h = b.bbox.h;
          const quad = Array.isArray(b.smoothedQuad) && b.smoothedQuad.length === 8 ? b.smoothedQuad : null;
          if (quad) {
            const xs = [quad[0], quad[2], quad[4], quad[6]];
            const ys = [quad[1], quad[3], quad[5], quad[7]];
            const minX = Math.min(...xs);
            const maxX = Math.max(...xs);
            const minY = Math.min(...ys);
            const maxY = Math.max(...ys);
            if ([minX, minY, maxX, maxY].every(Number.isFinite) && maxX > minX && maxY > minY) {
              x = minX;
              y = minY;
              w = maxX - minX;
              h = maxY - minY;
            }
          }
          return {
            id: b.id,
            x: x / width,
            y: y / height,
            w: w / width,
            h: h / height,
            visible: b.visible !== false,
          };
        });
      }
      // Real invariant guard: an accepted relock below the strict floor would
      // be a wrong-item snap. The manager rejects those before display, so
      // this counter must stay at 0.
      if (
        result.acceptedRelock &&
        result.boxes.some((b) => b.visible) &&
        (result.confidence < 0.55 || result.inliers < 18)
      ) {
        wrongRelocksRef.current += 1;
      }
      // Update the 2D pose from the keyframe->frame homography and re-anchor
      // drift on every accepted relock/keyframe switch.
      applyTrackerPose(result);
      if (result.tracked && result.keyframeId) {
        trackedKeyframeIdRef.current = result.keyframeId;
        const calibAim = gyroArbiterRef.current?.hasSensor() ? gyroArbiterRef.current.position() : null;
        if (next.length > 0) {
          stationaryHoldRef.current.noteTracked({
            keyframeId: result.keyframeId,
            projected: next,
            gyroAim: calibAim,
          });
        }
        // #998 PR C: gyro/visual calibration logging (measure only — alpha sign unchanged).
        if (calibAim && result.homography && result.inliers >= 20) {
          const prevCalib = lastGyroCalibSampleRef.current;
          const nowCalibMs = Date.now();
          if (!prevCalib || prevCalib.keyframeId !== result.keyframeId) {
            lastGyroCalibSampleRef.current = {
              keyframeId: result.keyframeId,
              gyro: { ...calibAim },
              homography: result.homography.slice(),
              loggedAtMs: nowCalibMs,
            };
          } else if (nowCalibMs - prevCalib.loggedAtMs >= 2000) {
            const sample = computeGyroVisualCalibration({
              prevGyro: prevCalib.gyro,
              curGyro: calibAim,
              prevHomography: prevCalib.homography,
              curHomography: result.homography,
              refWidth: width,
              refHeight: height,
            });
            if (sample) {
              recordLiveDebug('gyro', 'calibration', {
                keyframeId: result.keyframeId,
                inliers: result.inliers,
                ...sample,
              });
              lastGyroCalibSampleRef.current = {
                keyframeId: result.keyframeId,
                gyro: { ...calibAim },
                homography: result.homography.slice(),
                loggedAtMs: nowCalibMs,
              };
            }
          }
        }
        // Relock succeeded: clear any stale needsNewScan latch so the tracker
        // stops triggering duplicate scans of an already-locked scene.
        needsNewScanRef.current = false;
        needsNewScanSinceRef.current = null;
        const record = inventoryRef.current?.getRecord(result.keyframeId);
        if (record && activeKeyframeIdRef.current !== result.keyframeId) {
          // Relocked/switched section: render this keyframe's exact manifest
          // immediately (never cross-section labels from the previous view).
          activateKeyframeManifest(result.keyframeId);
        }
      } else {
        trackedKeyframeIdRef.current = null;
      }
      // Before the first scanned keyframe is registered there is nothing the
      // tracker can match yet: never latch a spurious needsNewScan prompt (it
      // would trigger a duplicate scan of the same held frame). Also never
      // latch while actively tracked onto a valid keyframe.
      // #998 PR 2: ignore stale tracker needsNewScan signals computed before the latest keyframe was added.
      const isStaleEpoch = typeof result.keyframeEpoch === 'number' && result.keyframeEpoch < latestKeyframeEpochRef.current;
      if (
        !isStaleEpoch
        && !result.tracked
        && result.needsNewScan
        && trackerKeyframeCountRef.current > 0
        && manifestRef.current !== null
      ) {
        needsNewScanRef.current = true;
        if (needsNewScanSinceRef.current === null && typeof performance !== 'undefined') {
          needsNewScanSinceRef.current = performance.now();
        }
      }
      const holdActiveBoxes = !reg6EnabledRef.current && !result.tracked && shouldHoldActiveBoxesOnUntracked({
        reg6Enabled,
        activeKeyframeId: activeKeyframeIdRef.current,
        status: result.status,
        activatedAtMs: activeManifestActivatedAtRef.current,
        nowMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
        activationPose: activeManifestActivationPoseRef.current,
        currentPose: poseTrackerRef.current?.getPose() || null,
      });
      if (holdActiveBoxes) {
        projectedRef.current = null;
        setProjected(null);
        projectedKeyframeIdRef.current = null;
        setProjectedKeyframeId(null);
      } else {
        const nextProjectedKf = result.tracked && result.keyframeId ? result.keyframeId : null;
        setProjected(next);
        projectedRef.current = next;
        setProjectedKeyframeId(nextProjectedKf);
        projectedKeyframeIdRef.current = nextProjectedKf;
      }
      const prevRelock = lastRelockRef.current;
      const relockChanged = !prevRelock
        || prevRelock.status !== result.status
        || prevRelock.keyframeId !== result.keyframeId
        || prevRelock.confidence !== result.confidence
        || prevRelock.inliers !== result.inliers;
      lastRelockRef.current = result;
      let lastRejection = trackDebugRef.current.lastRejection;
      let bestCandidate = bestCandidateRef.current;
      const confidenceRounded = Number.isFinite(result.confidence)
        ? Math.round(result.confidence * 1000) / 1000
        : 0;
      if (
        result.status === 'low_confidence_rejected'
        || result.status === 'ambiguous_rejected'
        || result.status === 'lost'
      ) {
        if (result.confidence > 0 && relockChanged) {
          const candidate = {
            confidence: confidenceRounded,
            inliers: result.inliers,
            reason: String(result.reason || result.status).slice(0, 100),
            status: result.status,
          };
          lastRejection = candidate;
          if (!bestCandidate || candidate.confidence > bestCandidate.confidence) {
            bestCandidate = candidate;
            bestCandidateRef.current = candidate;
          }
          recordLiveDebug('relock', result.status, {
            keyframeId: result.keyframeId,
            confidence: confidenceRounded,
            inliers: result.inliers,
            reason: candidate.reason,
            acceptedRelocks: result.stats.acceptedRelocks,
            rejectedLowConfidence: result.stats.rejectedLowConfidence,
            rejectedAmbiguous: result.stats.rejectedAmbiguous,
          });
          scheduleDebugSyncRef.current?.();
        }
      } else if (result.tracked && result.acceptedRelock && relockChanged) {
        recordLiveDebug('relock', 'accepted', {
          keyframeId: result.keyframeId,
          confidence: confidenceRounded,
          inliers: result.inliers,
          acceptedRelocks: result.stats.acceptedRelocks,
          keyframeSwitches: result.stats.keyframeSwitches,
        });
      }
      setTrackDebug({
        visible: !!result.visible,
        confidence: Number.isFinite(result.confidence) ? result.confidence : 0,
        inliers: Number.isFinite(result.inliers) ? result.inliers : 0,
        keyframeId: result.keyframeId,
        status: result.status,
        section: result.section,
        needsNewScan: !!result.needsNewScan,
        acceptedRelocks: result.stats.acceptedRelocks,
        rejectedRelocks: result.stats.rejectedLowConfidence + result.stats.rejectedAmbiguous,
        rejectedLowConfidence: result.stats.rejectedLowConfidence,
        rejectedAmbiguous: result.stats.rejectedAmbiguous,
        wrongRelocks: wrongRelocksRef.current,
        lastRejection,
        bestCandidate,
      });
      if (result.tracked && result.keyframeId) {
        sendCompareManifest(manifestRef.current, activeKeyframeIdRef.current);
      }
    }, (info) => {
      if (cancelled) return;
      trackerKeyframeCountRef.current = info.keyframes;
      setKeyframeCount(info.keyframes);
      if (info.keyframeEpoch > latestKeyframeEpochRef.current) {
        latestKeyframeEpochRef.current = info.keyframeEpoch;
      }
    });

    const startCamera = async () => {
      const video = videoRef.current;
      if (!video) return;
      const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
      if (!md || typeof md.getUserMedia !== 'function') {
        setCameraState('unsupported');
        return;
      }
      try {
        const stream = await md.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30 },
          },
        });
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        video.srcObject = stream;
        try { await video.play(); } catch { /* autoplay may still resolve */ }
        if (cancelled) return;
        cameraReadyRef.current = true;
        setCameraState('ready');
        if (autoScan && !initialScanDoneRef.current) {
          initialScanTimerRef.current = window.setTimeout(() => {
            if (cancelled || initialScanDoneRef.current || frozenRef.current) return;
            initialScanDoneRef.current = true;
            void triggerScanRef.current('initial');
          }, 450);
        }
      } catch (err: any) {
        if (cancelled) return;
        const name = String(err?.name || '');
        if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
          setCameraState('error');
          setCameraError(t.liveCompareCameraDenied || 'Camera permission was denied.');
        } else {
          setCameraState('error');
          setCameraError(t.liveCompareCameraUnsupported || 'Camera is not available.');
        }
      }
    };

    void startCamera();

    // Offline / connectivity return: keep the canvas + highlights and retry
    // the scan cleanly when the mobile connection comes back.
    const onOffline = () => {
      if (cancelled) return;
      wasOfflineRef.current = true;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      setRetryState((prev) => prev || { active: true, attempt: Math.max(1, retryAttemptRef.current) });
    };
    const onOnline = () => {
      if (cancelled || !wasOfflineRef.current) return;
      wasOfflineRef.current = false;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      setRetryState({ active: true, attempt: Math.max(1, retryAttemptRef.current) });
      if (!frozenRef.current) void triggerScanRef.current('retry');
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);

    // Gyroscope-driven capture cadence (best-effort). Desktop and Playwright
    // have no DeviceOrientationEvent, so no listener is attached and the old
    // 9s cadence stays in force. A sensor that delivers null readings (motion
    // permission not granted) is treated the same way — noteOrientation(false).
    const gyroArbiter = gyroArbiterRef.current;
    let orientationHandler: ((ev: any) => void) | null = null;
    if (gyroArbiter && supportsDeviceOrientation(typeof window !== 'undefined' ? window : undefined)) {
      orientationHandler = (ev: any) => {
        if (cancelled) return;
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const screenAngle = typeof window !== 'undefined'
          ? (window.screen as any)?.orientation?.angle ?? (window as any)?.orientation ?? 0
          : 0;
        const usable = gyroArbiter.noteOrientation({
          alpha: ev?.alpha,
          beta: ev?.beta,
          gamma: ev?.gamma,
          screenAngle,
        }, nowMs);
        if (!usable) return;
        setGyroSensor(true);
        if (gyroArbiter.shiftSinceCapture() > GYRO_STEADY_EPSILON_DEG) {
          pauseScanAllowedRef.current = true;
        }
        const pos = gyroArbiter.position();
        if (!pos) return;
        if (trackedKeyframeIdRef.current === null) {
          poseTrackerRef.current?.updateFromGyro(pos);
        }
        const last = lastGyroRenderedRef.current;
        if (!last || shiftDegrees(last, pos) >= 1.5) {
          lastGyroRenderedRef.current = { ...pos };
          setGyroPosition({ ...pos });
          if (nowMs - lastGyroTraceAtRef.current >= 400) {
            lastGyroTraceAtRef.current = nowMs;
            recordLiveDebug('gyro', 'aim', {
              yaw: Math.round(pos.yaw * 10) / 10,
              pitch: Math.round(pos.pitch * 10) / 10,
              shiftFromCapture: Math.round(gyroArbiter.shiftSinceCapture() * 10) / 10,
              pauseScanAllowed: pauseScanAllowedRef.current,
            });
          }
        }
      };
      window.addEventListener('deviceorientation', orientationHandler as EventListener);
    }

    // Voice guide (best-effort; never blocks camera or scanning).
    if (voiceEnabled && isLiveVoiceSupported()) {
      const events: LiveAudioClientEvents = {
        onReady: (info) => {
          if (cancelled) return;
          setVoiceState('listening');
          if (info?.model) setVoiceModel(info.model);
          setVoiceError('');
          setVoiceCaption('');
          setVoiceStatus(info?.resumed ? 'resumed' : 'ready');
        },
        onReconnecting: (attempt) => {
          if (cancelled) return;
          setVoiceState('reconnecting');
          setVoiceStatus(`reconnecting:${attempt}`);
        },
        onClosed: () => {
          if (cancelled) return;
          setVoiceState('off');
          scheduleDebugSyncRef.current?.();
        },
        onError: (message, info) => {
          if (cancelled) return;
          setVoiceError(message || info?.reason || 'voice_error');
          if (info?.fatal !== false) setVoiceState('off');
          scheduleDebugSyncRef.current?.();
        },
        onStatus: (message) => {
          if (!cancelled && message) {
            setVoiceCaption(message);
            setVoiceStatus(message.slice(0, 120));
          }
        },
        onInputTranscription: (text) => {
          if (!cancelled && text) setV10VoiceTranscript({ speaker: 'you', text: text.slice(-140) });
        },
        onOutputTranscription: (text) => {
          if (!cancelled) {
            setVoiceCaption(text.slice(-180));
            if (text) setV10VoiceTranscript({ speaker: 'agent', text: text.slice(-140) });
          }
        },
        onToolCall: (calls) => { if (!cancelled) handleToolCallsRef.current(calls); },
      };
      const initialInventory = inventoryRef.current;
      const initialCompareManifest = manifestRef.current && initialInventory
        ? buildCumulativeCompareManifest({
            activeManifest: manifestRef.current,
            activeKeyframeId: activeKeyframeIdRef.current,
            inventory: initialInventory,
          })
        : undefined;
      const client = new GeminiLiveAudioClient(events);
      voiceClientRef.current = client;
      // #998 PR 5/5: in v10 (reg_6), do NOT auto-connect voice on open; mic button turns purple only while voice is live.
      if (reg6EnabledRef.current || reg6EnabledProp !== false) {
        setVoiceState('off');
      } else {
        client.connect({
          profile: compactProfileForLiveCompare(profileRef.current),
          language: languageRef.current || profileRef.current?.language || 'en',
          voice: 'Aoede',
          page: 'food',
          authState: profileRef.current ? 'logged-in' : 'logged-out',
          mode: 'compare_live',
          compareManifest: initialCompareManifest,
        }).catch((err: any) => {
          if (cancelled) return;
          setVoiceState('off');
          setVoiceError(String(err?.message || err || 'voice_connect_failed').slice(0, 180));
          scheduleDebugSyncRef.current?.();
        });
      }
    } else if (voiceEnabled) {
      setVoiceState('unsupported');
    } else {
      setVoiceState('off');
    }

    let raf = 0;
    const tick = (now: number) => {
      if (cancelled) return;
      raf = window.requestAnimationFrame(tick);
      rafRef.current = raf;

      // Draw overlay every animation frame (pulsing highlight ~60fps).
      drawNow(now);

      const video = videoRef.current;
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      if (frozenRef.current) return;

      fpsFramesRef.current += 1;
      if (fpsWindowStartRef.current === 0) fpsWindowStartRef.current = now;
      const fpsElapsed = now - fpsWindowStartRef.current;
      if (fpsElapsed >= 1000) {
        const fpsValue = Math.round((fpsFramesRef.current * 1000) / fpsElapsed);
        fpsFramesRef.current = 0;
        fpsWindowStartRef.current = now;
        fpsValueRef.current = fpsValue;
        setFps(fpsValue);
        const td = trackDebugRef.current;
        const trackedNow = td.visible;
        const kfNow = td.keyframeId || null;
        if (
          trackedNow !== lastFpsTraceTrackedRef.current
          || kfNow !== lastFpsTraceKeyframeRef.current
          || now - lastFpsTraceAtRef.current >= 5000
        ) {
          lastFpsTraceValueRef.current = fpsValue;
          lastFpsTraceAtRef.current = now;
          lastFpsTraceTrackedRef.current = trackedNow;
          lastFpsTraceKeyframeRef.current = kfNow;
          recordLiveDebug('tracker', 'fps', {
            fps: fpsValue,
            tracked: trackedNow,
            keyframeId: kfNow,
            acceptedRelocks: td.acceptedRelocks,
            rejectedRelocks: td.rejectedRelocks,
          });
        }
      }

      if (now - lastProcessAtRef.current < 100) return; // ~10 processing fps
      lastProcessAtRef.current = now;

      const vw = video.videoWidth;
      const vh = video.videoHeight;
      let proc = procCanvasRef.current;
      if (!proc) {
        proc = document.createElement('canvas');
        procCanvasRef.current = proc;
      }
      const scale = Math.min(1, 480 / Math.max(vw, vh));
      const pw = Math.max(2, Math.round(vw * scale));
      const ph = Math.max(2, Math.round(vh * scale));
      if (proc.width !== pw || proc.height !== ph) {
        proc.width = pw;
        proc.height = ph;
      }
      const pctx = proc.getContext('2d', { willReadFrequently: true });
      if (!pctx) return;
      try {
        pctx.drawImage(video, 0, 0, pw, ph);
        const image = pctx.getImageData(0, 0, pw, ph);
        const gray = rgbaToGray(image.data, pw, ph);
        lastProcDimsRef.current = { width: pw, height: ph };

        // Sharp-frame gate drives the first scan + rescan affordance.
        const quality = evaluateSharpFrame(
          { width: pw, height: ph, data: gray, timestampMs: now },
          { minLaplacianVar: 24, minMeanLuma: 12, maxMeanLuma: 246 },
          prevGrayRef.current,
        );
        const blurredForOverlay = quality.laplacianVar < MIN_TRACK_OVERLAY_LAPLACIAN_VAR;
        if (blurredForOverlay !== overlayBlurredRef.current) {
          overlayBlurredRef.current = blurredForOverlay;
          setOverlayBlurred(blurredForOverlay);
        }
        prevGrayRef.current = { width: pw, height: ph, data: gray.slice() };
        pushRollingFrame(video, gray, pw, ph, now, quality.sharp, vw, vh);
        if (now - lastSharpAtRef.current > 350) {
          lastSharpAtRef.current = now;
          setSharp(quality.sharp);
        }
        if (
          autoScan &&
          quality.sharp &&
          !initialScanDoneRef.current &&
          cameraReadyRef.current &&
          !scanningRef.current &&
          manifestRef.current === null
        ) {
          initialScanDoneRef.current = true;
          void triggerScanRef.current('initial-sharp');
        }

        if (!busyRef.current && manifestRef.current !== null && trackerKeyframeCountRef.current > 0) {
          busyRef.current = true;
          trackerRef.current?.sendFrame(gray, pw, ph, now, gyroArbiterRef.current?.hasSensor() ? (gyroArbiterRef.current.position() || undefined) : undefined);
        }

        // Moving-video background auto-scan: needsNewScan OR significant
        // cumulative displacement from every anchored keyframe, plus the
        // sensor-driven gyro triggers (>=22 degree turn, or a >=400ms pause
        // next to a still-coarse item). Every path shares the same gates:
        // <=2 in-flight, offline, frozen, sharp frame, and cooldown spacing.
        const trackerPose = poseTrackerRef.current;
        const currentPose = trackerPose ? trackerPose.getPose() : { camX: 0, camY: 0 };
        const displacement = trackerPose ? trackerPose.distanceFromKeyframes(currentPose) : 0;
        const invNow = inventoryRef.current;
        const activeKfNow = activeKeyframeIdRef.current;
        const nearUnconfirmed = !!invNow && invNow.list().some((it) => {
          if (it.confidence !== 'coarse') return false;
          if (!activeKfNow || it.keyframeId === activeKfNow) return true;
          return Math.hypot(it.pose.camX - currentPose.camX, it.pose.camY - currentPose.camY) <= 0.85;
        });
        const gyroHint = gyroArbiterRef.current
          ? gyroArbiterRef.current.cadenceHint({ nowMs: now, nearUnconfirmed })
          : { triggerScan: false, suggestedSpacingMs: 9000, reason: 'cadence' as const };
        let gyroTrigger = gyroHint.triggerScan;
        // One pause-capture per stationary spell per side of the shelf.
        if (gyroHint.reason === 'pause' && !pauseScanAllowedRef.current) gyroTrigger = false;
        // #998 PR 4: cancel an in-flight background scan made stale by a settled pan.
        const activeBg = activeBgScanRef.current;
        if (activeBg && gyroArbiterRef.current?.hasSensor()) {
          const curAim = gyroArbiterRef.current.position();
          const cancelEval = shouldCancelStalePanScan({
            reason: activeBg.reason,
            captureAim: activeBg.captureAim,
            currentAim: curAim,
            nowMs: now,
            pannedAwaySinceMs: activeBg.pannedAwaySinceMs,
          });
          activeBg.pannedAwaySinceMs = cancelEval.pannedAwaySinceMs;
          if (cancelEval.cancel) {
            activeBgScanRef.current = null;
            activeBg.abort();
          }
        }
        const bgDecision = evaluateBackgroundScanPolicy({
          nowMs: now,
          lastScanAtMs: lastScanCompletedAtRef.current,
          inFlight: inFlightScansRef.current,
          maxInFlight: reg6EnabledRef.current ? 1 : 2,
          // No sensor / no gyro trigger: 9s spacing keeps moving-video mapping
          // safely below the free-tier RPM. A gyro turn or pause may scan
          // sooner (2.5s) but still obeys all the shared gates below.
          minSpacingMs: computeReg6ScanSpacingMs({
            reg6Enabled: reg6EnabledRef.current,
            trackedKeyframeId: trackedKeyframeIdRef.current,
            gyroSuggestedSpacingMs: gyroHint.suggestedSpacingMs,
          }),
          frozen: frozenRef.current,
          online: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
          enabled: autoScan && cameraReadyRef.current && initialScanDoneRef.current,
          needsNewScan: needsNewScanRef.current || gyroTrigger,
          displacementFromKeyframe: Number.isFinite(displacement) ? displacement : 0,
          minDisplacement: computeReg6MinDisplacement({
            reg6Enabled: reg6EnabledRef.current,
            trackedKeyframeId: trackedKeyframeIdRef.current,
          }),
          // Only trigger a background scan when the CURRENT frame is sharp:
          // capturing a stale/blurred ring frame makes a keyframe reference
          // that a later revisit cannot relock.
          hasSharpFrame: quality.sharp && !!(rollingRef.current && rollingRef.current.length > 0),
          hasManifest: manifestRef.current !== null && trackerKeyframeCountRef.current > 0,
        });
        if (bgDecision.shouldScan) {
          let reason = bgDecision.reason === 'needs_new_scan' ? 'needs-new-scan' : 'displaced';
          if (bgDecision.reason === 'needs_new_scan' && gyroTrigger) {
            reason = gyroHint.reason === 'pause' ? 'gyro-pause' : 'gyro-shift';
          }
          if (shouldSuppressReg6AutoScan({
            reg6Enabled: reg6EnabledRef.current,
            reason,
            trackedKeyframeId: trackedKeyframeIdRef.current,
            manifestItemCount: manifestRef.current?.items?.length ?? 0,
          })) {
            pauseScanAllowedRef.current = false;
          } else {
            if (reason === 'gyro-pause') pauseScanAllowedRef.current = false;
            void triggerScanRef.current(reason);
          }
        }
      } catch {
        // Frame extraction can transiently fail during camera startup.
      }
    };
    rafRef.current = window.requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (initialScanTimerRef.current !== null) {
        window.clearTimeout(initialScanTimerRef.current);
        initialScanTimerRef.current = null;
      }
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      for (const wd of Array.from(scanWatchdogsRef.current)) {
        try { wd.controller.abort(new Error('overlay_closed')); } catch { /* ignore */ }
        wd.dispose();
      }
      scanWatchdogsRef.current.clear();
      if (debugSyncTimerRef.current !== null) {
        window.clearTimeout(debugSyncTimerRef.current);
        debugSyncTimerRef.current = null;
      }
      if (debugSyncDirtyRef.current || liveDebugTrace.list().length > 0) {
        // Immediate final sync on close/unmount: sendBeacon with keepalive
        // fetch fallback so the last scan/voice/relock state reaches the server.
        debugSyncDirtyRef.current = true;
        syncDebugTraceRef.current({ beacon: true, silent: true });
      }
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      if (orientationHandler) {
        window.removeEventListener('deviceorientation', orientationHandler as EventListener);
        orientationHandler = null;
      }
      try { voiceClientRef.current?.disconnect('live-compare-close'); } catch { /* ignore */ }
      voiceClientRef.current = null;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      const video = videoRef.current;
      if (video) {
        try { video.pause(); } catch { /* ignore */ }
        video.srcObject = null;
      }
      trackerRef.current?.dispose();
      trackerRef.current = null;
      cameraReadyRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const video = videoRef.current;
    const stream = streamRef.current;
    if (!video || !stream) return;
    if (video.srcObject !== stream) {
      video.srcObject = stream;
      try { void video.play().catch(() => {}); } catch { /* ignore */ }
    }
  }, [isOpen, reg6Enabled, cameraState]);

  const handleClose = useCallback(() => {
    onClose();
  }, [onClose]);

  const captureCurrentFrame = useCallback((): string | null => {
    try {
      return captureVideoFrameDataUrl(
        videoRef.current,
        () => {
          if (!scanCanvasRef.current) scanCanvasRef.current = document.createElement('canvas');
          return scanCanvasRef.current as any;
        },
        scanLongEdgeRef.current,
      );
    } catch {
      return null;
    }
  }, []);

  const resolveHandoffFrame = useCallback((): string | undefined => {
    let captured = frozenRef.current ? frozenFrameUrlRef.current : null;
    if (!captured) {
      captured = captureCurrentFrame();
      if (captured) {
        frozenFrameUrlRef.current = captured;
        setFrozenFrameUrl(captured);
      }
    }
    return captured || undefined;
  }, [captureCurrentFrame]);

  const toggleFreeze = useCallback(() => {
    const next = !frozenRef.current;
    if (next) {
      // Capture current frame for the photo Compare fallback / drill-down.
      const captured = captureCurrentFrame();
      if (captured) {
        frozenFrameUrlRef.current = captured;
        setFrozenFrameUrl(captured);
      }
      try { videoRef.current?.pause(); } catch { /* ignore */ }
      setFrozen(true);
      frozenRef.current = true;
      drawNow();
    } else {
      setFrozen(false);
      frozenRef.current = false;
      frozenFrameUrlRef.current = null;
      setFrozenFrameUrl(null);
      try { void videoRef.current?.play(); } catch { /* ignore */ }
      drawNow();
    }
  }, [captureCurrentFrame, drawNow]);

  const openPhotoCompare = useCallback((itemLabel?: string) => {
    // Pass the freshly captured data URL synchronously; never wait for the
    // asynchronous frozenFrameUrl state update.
    const captured = resolveHandoffFrame();
    onPhotoCompareRef.current?.(captured, itemLabel);
  }, [resolveHandoffFrame]);

  const handleCanvasTap = useCallback((ev: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const xNorm = (ev.clientX - rect.left) / rect.width;
    const yNorm = (ev.clientY - rect.top) / rect.height;
    const hit = hitTestOverlayBoxes(displayBoxesRef.current, xNorm, yNorm);
    if (hit) {
      setSelectedId(hit.id);
      setHighlightedIds([hit.id]);
      highlightedRef.current = [hit.id];
      const target = inventoryRef.current?.findItem(activeKeyframeIdRef.current, hit.id);
      if (target) {
        targetItemIdRef.current = target.itemId;
        setTargetItemId(target.itemId);
      }
      return;
    }
    if (!reg6Enabled) return;
    const video = videoRef.current;
    const videoPt = canvasPointToVideoPoint(
      xNorm,
      yNorm,
      rect.width,
      rect.height,
      video?.videoWidth || rect.width,
      video?.videoHeight || rect.height,
    );
    const round3 = (n: number) => Math.round(n * 1000) / 1000;
    if (!videoPt.inside) {
      recordLiveDebug('scan', 'tap_outside_video', {
        xNorm: round3(xNorm),
        yNorm: round3(yNorm),
      });
      return;
    }
    const crop = cropNativeRegionAroundTap(video, videoPt.x, videoPt.y);
    if (!crop) return;
    const frameId = `tap_${Date.now()}`;
    const tapStartMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (tapIndicatorTimerRef.current !== null) {
      window.clearTimeout(tapIndicatorTimerRef.current);
      tapIndicatorTimerRef.current = null;
    }
    setTapStatus('loading');
    setTapIndicator({ xPct: xNorm * 100, yPct: yNorm * 100, status: 'loading' });
    recordLiveDebug('scan', 'tap_trigger', {
      frameId,
      xNorm: round3(xNorm),
      yNorm: round3(yNorm),
      videoX: round3(videoPt.x),
      videoY: round3(videoPt.y),
    });
    const scheduleClearTapFeedback = () => {
      if (tapIndicatorTimerRef.current !== null) window.clearTimeout(tapIndicatorTimerRef.current);
      tapIndicatorTimerRef.current = window.setTimeout(() => {
        tapIndicatorTimerRef.current = null;
        setTapIndicator(null);
        setTapStatus((prev) => (prev === 'error' ? 'idle' : prev));
      }, 2400);
    };
    fetch(tapIdentifyEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildTapIdentifyRequestBody(crop, frameId)),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((data) => {
        const ms = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - tapStartMs);
        if (data?.item?.name && inventoryRef.current) {
          const activeKf = activeKeyframeIdRef.current || frameId;
          const currentPose = poseTrackerRef.current?.getPose() || { camX: 0, camY: 0 };
          const added = inventoryRef.current.addTapIdentifiedItem(
            data.item,
            crop.box2d,
            { keyframeId: activeKf, pose: currentPose },
          );
          const nextManifest = mergeTapItemIntoManifest({
            manifest: manifestRef.current,
            id: added.localId,
            label: added.label,
            box2d: crop.box2d,
          });
          inventoryRef.current.setKeyframeManifest(activeKf, nextManifest, currentPose, 'reg_6');
          manifestRef.current = nextManifest;
          setManifest(nextManifest);
          activeKeyframeIdRef.current = activeKf;
          setActiveKeyframeId(activeKf);
          projectedRef.current = null;
          setProjected(null);
          projectedKeyframeIdRef.current = null;
          setProjectedKeyframeId(null);
          highlightedRef.current = [added.localId];
          setHighlightedIds([added.localId]);
          setSelectedId(added.localId);
          setInventoryItems(inventoryRef.current.list());
          setNeedsUserPrompts(inventoryRef.current.getNeedsUserPrompts());
          targetItemIdRef.current = added.itemId;
          setTargetItemId(added.itemId);
          setTapIndicator(null);
          setTapStatus('idle');
          recordLiveDebug('scan', 'tap_complete', {
            frameId,
            name: added.label,
            confidence: data.item.confidence ?? null,
            ms,
          });
        } else {
          setTapStatus('error');
          setTapIndicator({ xPct: xNorm * 100, yPct: yNorm * 100, status: 'empty' });
          scheduleClearTapFeedback();
          recordLiveDebug('scan', 'tap_empty', { frameId, ms });
        }
        scheduleDebugSyncRef.current?.();
      })
      .catch((err) => {
        const ms = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - tapStartMs);
        setTapStatus('error');
        setTapIndicator({ xPct: xNorm * 100, yPct: yNorm * 100, status: 'error' });
        scheduleClearTapFeedback();
        recordLiveDebug('scan', 'tap_error', {
          frameId,
          ms,
          error: String(err?.message || err).slice(0, 120),
        });
        scheduleDebugSyncRef.current?.();
      });
  }, [reg6Enabled, tapIdentifyEndpoint]);

  const handleInventoryItemTap = useCallback((item: SessionInventoryItem) => {
    targetItemIdRef.current = item.itemId;
    setTargetItemId(item.itemId);
    setInventoryOpen(false);
    const activeManifest = manifestRef.current;
    const activeKf = activeKeyframeIdRef.current;
    if (activeManifest && item.keyframeId === activeKf
      && activeManifest.items.some((it) => it.id === item.localId)) {
      highlightedRef.current = [item.localId];
      setHighlightedIds([item.localId]);
      const box = displayBoxesRef.current.find((b) => b.id === item.localId);
      const onScreen = !!box && box.visible && box.x < 1 && box.y < 1 && box.x + box.w > 0 && box.y + box.h > 0;
      setSelectedId(onScreen ? item.localId : null);
      pendingHighlightRef.current = { ids: [item.localId], startedAt: performance.now() };
    } else {
      // Another section's item: clear active-only highlights and let the
      // directional guidance point the camera back toward its world pose.
      highlightedRef.current = [];
      setHighlightedIds([]);
      setSelectedId(null);
      pendingHighlightRef.current = null;
    }
  }, []);

  const displayBoxes = useMemo(() => {
    if (!manifest) return [];
    // Used for the accessible item list and detail sheet; canvas hit-testing
    // uses the latest layout boxes from displayBoxesRef.
    const video = videoRef.current;
    const vw = video?.videoWidth || 16;
    const vh = video?.videoHeight || 9;
    const normProjected = resolveProjectedBoxesForManifest({
      manifest,
      activeKeyframeId,
      projected,
      projectedKeyframeId,
    });
    const cw = containerRef.current?.clientWidth || 0;
    const ch = containerRef.current?.clientHeight || 0;
    const canvasProjected = cw > 0 && ch > 0
      ? videoBoxesToCanvasBoxes(normProjected, cw, ch, vw, vh)
      : normProjected;
    return buildOverlayDisplayBoxes({
      manifest,
      projected: canvasProjected,
      highlightedIds,
    });
  }, [manifest, activeKeyframeId, projected, projectedKeyframeId, highlightedIds]);

  const selectedItem = useMemo(
    () => displayBoxes.find((b) => b.id === selectedId) || null,
    [displayBoxes, selectedId],
  );

  const itemLabel = (id: string) => manifest?.items.find((it) => it.id === id)?.label || id;

  const directionGuidance = useMemo(() => {
    const inv = inventoryRef.current;
    if (!inv) return null;
    const explicit = targetItemId ? inv.getItem(targetItemId) : null;
    const target = explicit || inv.getGlobalTopItem();
    if (!target) return null;
    if (reg6Enabled && isFullFrameFallbackBox(target.box_2d)) return null;
    const targetVisible = isReg6TargetVisibleOnScreen({
      target,
      displayBoxes,
      activeKeyframeId,
      explicit: !!explicit,
      reg6Enabled,
    });
    let guidance: DirectionGuidance | null = computeTargetGuidance({
      currentPose: poseSnapshot,
      targetPose: target.pose,
      targetKeyframeId: target.keyframeId,
      activeKeyframeId,
      targetVisible,
      targetLocalId: target.localId,
      targetRank: target.rank,
      targetLabel: target.label,
    });
    // Across a blank wall the scene tracker is blind, so the camera pose stops
    // moving; relative gyro yaw/pitch deltas from the current aim back to the
    // target keyframe's capture aim still tell the user which way to turn.
    if (!targetVisible) {
      const targetAim = keyframeGyroRef.current.get(target.keyframeId) || null;
      const currentAim = gyroSensor && gyroPosition ? gyroPosition : null;
      const gyroDir = gyroDirection(currentAim, targetAim);
      if (gyroDir) {
        const dir: MoveDirection = gyroDir;
        guidance = {
          direction: dir,
          arrow: MOVE_ARROWS[dir],
          key: MOVE_LABEL_KEYS[dir],
          dx: dir === 'right' ? 1 : dir === 'left' ? -1 : 0,
          dy: dir === 'down' ? 1 : dir === 'up' ? -1 : 0,
          distance: guidance?.distance ?? 1,
          targetKeyframeId: target.keyframeId,
          targetLocalId: target.localId,
          targetRank: target.rank,
          targetLabel: target.label,
        };
      }
    }
    if (!guidance) return null;
    return {
      ...guidance,
      label: formatDirectionLabel(guidance, t),
    };
  }, [inventoryItems, targetItemId, poseSnapshot, activeKeyframeId, displayBoxes, t, gyroSensor, gyroPosition, reg6Enabled]);

  const flushNutritionForNewItems = useCallback(async (triggerReason: string) => {
    const inv = inventoryRef.current;
    if (!inv || !reg6EnabledRef.current) return;
    const needed = inv.getItemsNeedingNutrition().filter((r) => !nutritionInFlightIdsRef.current.has(r.itemId));
    if (needed.length === 0) return;
    const reqItems = needed.map((r) => ({
      id: r.itemId,
      label: r.label,
      ...(r.category ? { category: r.category } : {}),
      state: r.details?.state || 'unknown',
      container: r.details?.container || 'unknown',
      productType: r.details?.productType || 'unknown',
      visibleText: r.details?.visibleText || 'unknown',
      brand: r.details?.brand || 'unknown',
    }));
    for (const r of reqItems) nutritionInFlightIdsRef.current.add(r.id);
    const frameId = `nut_${Date.now()}`;
    try {
      const res = await fetch('/api/gemini/food-compare-live/estimate-item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'nutrition',
          frameId,
          triggerReason,
          items: reqItems,
        }),
      });
      if (!res.ok) return;
      const json = await res.json();
      if (Array.isArray(json?.calls)) {
        for (const c of json.calls) {
          recordLiveDebug('scan', 'agent_call', {
            callId: String(c.callId || `${frameId}_${c.region || 'nut'}`),
            role: 'nutrition',
            region: String(c.region || `${reqItems.length} items`),
            triggerReason: String(c.triggerReason || triggerReason),
            provider: String(c.provider || 'vercel'),
            model: String(c.model || DEFAULT_REG6_SCAN_MODEL),
            state: String(c.state || 'ok'),
            startedAtMs: c.startedAtMs,
            finishedAtMs: c.finishedAtMs,
            ttftMs: c.ttftMs ?? null,
            totalMs: c.totalMs ?? null,
            usage: c.usage ?? null,
            ...(c.error ? { error: String(c.error) } : {}),
          });
        }
      }
      if (Array.isArray(json?.estimates) || Array.isArray(json?.nonFoodIds)) {
        inv.applyReg6NutritionEstimates({
          estimates: Array.isArray(json.estimates) ? json.estimates : [],
          nonFoodIds: Array.isArray(json.nonFoodIds) ? json.nonFoodIds : [],
        });
        syncInventoryState();
        setV10Revision((v) => v + 1);
      }
    } catch {
      /* fail-soft: items stay uncolored and may retry on next scan if not marked estimated */
    } finally {
      for (const r of reqItems) nutritionInFlightIdsRef.current.delete(r.id);
    }
  }, []);

  const scheduleNutritionForNewItems = useCallback((triggerReason: string, immediate = false) => {
    if (nutritionDebounceRef.current) {
      clearTimeout(nutritionDebounceRef.current);
      nutritionDebounceRef.current = null;
    }
    if (immediate) {
      void flushNutritionForNewItems(triggerReason);
      return;
    }
    nutritionDebounceRef.current = setTimeout(() => {
      nutritionDebounceRef.current = null;
      void flushNutritionForNewItems(triggerReason);
    }, 150);
  }, [flushNutritionForNewItems]);

  // #998 PR 6: lazy single-item explanation fetched ONLY when the detail card opens.
  useEffect(() => {
    v10ExplainAbortRef.current?.abort();
    v10ExplainAbortRef.current = null;
    setV10ExplainLoadingId(null);
    if (!isOpen || !v10CardItemId || !reg6EnabledRef.current) return;
    const inv = inventoryRef.current;
    const item = inv?.getItem(v10CardItemId);
    if (!item || item.shortReasonLoaded || item.nutrition?.status === 'unclear' || !item.nutrition?.per100) return;
    const ac = new AbortController();
    v10ExplainAbortRef.current = ac;
    setV10ExplainLoadingId(item.itemId);
    const t0 = Date.now();
    const callId = `exp_${t0}_${item.itemId}`;
    recordLiveDebug('scan', 'agent_call', {
      callId,
      role: 'explain',
      region: item.label.slice(0, 18),
      triggerReason: 'detail-card',
      provider: 'vercel',
      state: 'running',
      startedAtMs: t0,
    });
    fetch('/api/gemini/food-compare-live/estimate-item', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ac.signal,
      body: JSON.stringify({
        mode: 'explain',
        item: {
          id: item.itemId,
          label: item.label,
          per100: item.nutrition.per100,
          portionG: item.nutrition.weightG,
          form: item.nutrition.form,
        },
        profile: compactProfileForLiveCompare(profileRef.current),
        dailyNutrientTargets: profileRef.current?.dailyNutrientTargets || null,
      }),
    })
      .then(async (res) => {
        if (!res.ok) return;
        const json = await res.json();
        if (ac.signal.aborted) return;
        recordLiveDebug('scan', 'agent_call', {
          callId,
          role: 'explain',
          region: item.label.slice(0, 18),
          triggerReason: 'detail-card',
          provider: String(json?.meta?.provider || 'vercel'),
          model: String(json?.meta?.model || DEFAULT_REG6_SCAN_MODEL),
          state: json?.meta?.degraded ? 'error' : 'ok',
          startedAtMs: t0,
          ttftMs: json?.meta?.ttftMs ?? null,
          totalMs: json?.meta?.latencyMs ?? (Date.now() - t0),
          usage: json?.meta?.usage ?? null,
        });
        inv?.applyItemExplanation(item.itemId, {
          short_reason: json?.short_reason,
          summary: json?.summary,
        });
        setV10Revision((v) => v + 1);
      })
      .catch(() => { /* aborted or offline */ })
      .finally(() => {
        if (v10ExplainAbortRef.current === ac) setV10ExplainLoadingId(null);
      });
    return () => { ac.abort(); };
  }, [isOpen, v10CardItemId]);

  if (!isOpen) return null;

  const freezeButtonText = frozen ? (t.liveCompareBackToLive || 'Back to live') : (t.liveCompareFreeze || 'Freeze & Compare');
  const voiceModelLabel = shortVoiceEngineLabel(voiceModel);
  const voiceText = voiceState === 'listening'
    ? (voiceModelLabel
      ? (t.liveCompareVoiceLiveModel || 'Live · {model}').replace('{model}', voiceModelLabel)
      : (t.liveCompareListening || 'Listening…'))
    : voiceState === 'connecting'
      ? (t.liveCompareVoiceConnecting || 'Connecting voice…')
      : voiceState === 'reconnecting'
        ? (t.liveCompareReconnecting || 'Reconnecting…')
        : voiceState === 'unsupported'
          ? (t.liveCompareVoiceUnsupported || 'Voice guide unavailable in this browser.')
          : (t.liveCompareVoiceOff || 'Voice off');
  const scanText = scanState === 'scanning'
    ? (t.liveCompareScanning || 'Scanning…')
    : scanState === 'ready'
      ? (t.liveCompareManifestReady || 'Overlay ready')
      : scanState === 'error'
        ? scanError || t.liveCompareScanFailed || 'Scan failed. Showing the last highlights.'
        : (t.liveCompareLive || 'Live');
  const mappingText = (t.liveCompareMappingShelf || 'Mapping shelf… ({count} items)')
    .replace('{count}', String(inventoryItems.length));
  const inventoryToggleText = (t.liveCompareItemsMapped || '{count} items mapped')
    .replace('{count}', String(inventoryItems.length));
  const analyzingText = (t.liveCompareAnalyzingModel || 'Analyzing ({model})…')
    .replace('{model}', scanModel || DEFAULT_LIVE_COMPARE_SCAN_MODEL);
  const lastScanBadge = lastScanMeta
    ? (t.liveCompareLastScanModel || '{model} · {seconds}s')
        .replace('{model}', scanModelLabel(lastScanMeta.model))
        .replace('{seconds}', (Math.max(0, lastScanMeta.totalMs) / 1000).toFixed(1))
    : '';
  const voiceStoppedText = voiceError
    ? (t.liveCompareVoiceStopped || 'Voice stopped: {reason}').replace('{reason}', voiceError)
    : '';
  const voiceReconnectAttempt = voiceStatus.startsWith('reconnecting:')
    ? Number(voiceStatus.split(':')[1] || 0)
    : 0;
  const inventoryCounts = summarizeInventoryItems(inventoryItems);

  const handleCopyDebug = async () => {
    const json = exportLiveDebugJson();
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(json);
        copied = true;
      }
    } catch { /* fall through to textarea fallback */ }
    if (!copied && typeof document !== 'undefined') {
      try {
        const ta = document.createElement('textarea');
        ta.value = json;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = !!document.execCommand?.('copy');
        ta.remove();
      } catch { /* ignore */ }
    }
    setDebugCopied(true);
    window.setTimeout(() => setDebugCopied(false), 1500);
  };

  const handleDownloadDebug = () => {
    const json = exportLiveDebugJson();
    try {
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `live-compare-debug-${Date.now()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { /* ignore */ }
  };

  const handleClearDebug = () => {
    clearLiveDebugTrace();
    setDebugEvents([]);
  };

  const lastScanValue = lastScanMeta
    ? `${scanModelLabel(lastScanMeta.model)} · TTFI ${lastScanMeta.ttfiMs ?? '—'}ms · ${Math.round(lastScanMeta.totalMs)}ms${lastScanMeta.failoverFrom ? ` ↔ ${scanModelLabel(lastScanMeta.failoverFrom)}` : ''}${lastScanMeta.error ? ` · ${lastScanMeta.error}` : ''}`
    : '—';
  const rejectionCandidate = trackDebug.lastRejection || trackDebug.bestCandidate;
  const debugSessionShort = shortLiveCompareSessionId(debugSessionId);
  const debugSyncLabel = debugSyncStatus.state === 'syncing'
    ? (t.liveCompareDebugSyncing || 'Syncing…')
    : debugSyncStatus.state === 'synced' && debugSyncStatus.at
      ? (t.liveCompareDebugSynced || 'Synced {time}').replace('{time}', formatDebugSyncClock(debugSyncStatus.at))
      : debugSyncStatus.state === 'error'
        ? `${t.liveCompareDebugSyncFailed || 'Sync failed'}${debugSyncStatus.error ? ` · ${debugSyncStatus.error}` : ''}`
        : (t.liveCompareDebugSyncIdle || 'Not yet synced');
  const debugSummaryRows: Array<[string, string]> = [
    [t.liveCompareDebugActiveScanModel || 'Active scan model', scanModel || DEFAULT_LIVE_COMPARE_SCAN_MODEL],
    [t.liveCompareDebugLastScan || 'Last scan', lastScanValue],
    [t.liveCompareDebugVoice || 'Voice', `${voiceModelLabel || '—'} · ${voiceState}${voiceError ? ` · ${voiceError}` : ''}`],
    [t.liveCompareDebugKeyframes || 'Keyframes stored', String(keyframeCount)],
    [t.liveCompareDebugRelocks || 'Accepted / rejected relocks', `${trackDebug.acceptedRelocks} / ${trackDebug.rejectedRelocks} (low ${trackDebug.rejectedLowConfidence}, ambig ${trackDebug.rejectedAmbiguous})`],
    [t.liveCompareDebugLastRejection || 'Last rejected relock', rejectionCandidate
      ? `${rejectionCandidate.confidence.toFixed(2)} conf · ${rejectionCandidate.inliers} inliers · ${rejectionCandidate.status}${rejectionCandidate.reason ? ` · ${rejectionCandidate.reason}` : ''}`
      : '—'],
    [t.liveCompareDebugGyro || 'Gyro yaw / pitch', gyroSensor && gyroPosition
      ? `${gyroPosition.yaw.toFixed(1)}° / ${gyroPosition.pitch.toFixed(1)}°`
      : '—'],
    [t.liveCompareDebugFps || 'Tracker FPS', String(fps)],
    [t.liveCompareDebugInventory || 'Inventory (total / scanning / coarse / confirmed)', `${inventoryCounts.total} / ${inventoryCounts.scanning} / ${inventoryCounts.coarse} / ${inventoryCounts.confirmed}`],
  ];

  const shortLabelOf = (raw: string): string => {
    const clean = String(raw || '').trim();
    if (!clean) return 'Item';
    return clean.split(/\s+/).slice(0, 2).join(' ').slice(0, 24);
  };

  const triggerV10Flash = (itemId: string) => {
    const nowTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    v10FlashUntilRef.current.set(itemId, nowTs + 1800);
  };

  const estimateItemsForV10 = async (
    names: Array<{
      id: string;
      label: string;
      category?: string;
      state?: string;
      container?: string;
      productType?: string;
      visibleText?: string;
      brand?: string;
    }>,
    triggerReason = 'look-closer',
  ) => {
    const t0 = Date.now();
    const callId = `nut_${t0}_${Math.random().toString(36).slice(2, 6)}`;
    recordLiveDebug('scan', 'agent_call', {
      callId,
      role: 'nutrition',
      region: `${names.length} items`,
      triggerReason,
      provider: 'vercel',
      state: 'running',
      startedAtMs: t0,
    });
    try {
      const res = await fetch('/api/gemini/food-compare-live/estimate-item', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'nutrition',
          frameId: callId,
          items: names,
          triggerReason,
        }),
      });
      if (!res.ok) {
        recordLiveDebug('scan', 'agent_call', { callId, role: 'nutrition', region: `${names.length} items`, triggerReason, provider: 'none', state: 'error', startedAtMs: t0, totalMs: Date.now() - t0, error: `HTTP ${res.status}` });
        return null;
      }
      const json = await res.json();
      const firstCall = Array.isArray(json?.calls) ? json.calls[0] : null;
      recordLiveDebug('scan', 'agent_call', {
        callId,
        role: 'nutrition',
        region: `${names.length} items`,
        triggerReason,
        provider: String(firstCall?.provider || json?.meta?.provider || 'vercel'),
        model: String(firstCall?.model || json?.meta?.model || DEFAULT_REG6_SCAN_MODEL),
        state: json?.meta?.degraded ? 'error' : String(firstCall?.state || 'ok'),
        startedAtMs: t0,
        ttftMs: firstCall?.ttftMs ?? json?.meta?.ttftMs ?? null,
        totalMs: firstCall?.totalMs ?? json?.meta?.latencyMs ?? (Date.now() - t0),
        usage: firstCall?.usage ?? json?.meta?.usage ?? null,
      });
      return json;
    } catch (err: any) {
      recordLiveDebug('scan', 'agent_call', { callId, role: 'nutrition', region: `${names.length} items`, triggerReason, provider: 'none', state: 'error', startedAtMs: t0, totalMs: Date.now() - t0, error: String(err?.message || err).slice(0, 120) });
      return null;
    }
  };

  const handleV10LookCloser = async (targetItemId: string | null, tapXNorm?: number, tapYNorm?: number) => {
    if (lookCloserInFlightRef.current) {
      recordLiveDebug('scan', 'look_closer_ignored_in_flight', { targetItemId });
      return;
    }
    const inv = inventoryRef.current;
    const container = containerRef.current;
    const video = videoRef.current;
    if (!inv || !container) return;
    lookCloserInFlightRef.current = true;
    let tapGray: Uint8Array | null = null;
    let tapPw = 0;
    let tapPh = 0;
    const tapCapturePose = poseTrackerRef.current ? poseTrackerRef.current.getPose() : { camX: 0, camY: 0 };
    const tapCaptureAim = gyroArbiterRef.current?.hasSensor() ? gyroArbiterRef.current.position() : null;
    if (video && video.videoWidth > 0 && video.videoHeight > 0) {
      try {
        let proc = procCanvasRef.current;
        if (!proc) {
          proc = document.createElement('canvas');
          procCanvasRef.current = proc;
        }
        const pScale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
        tapPw = Math.max(2, Math.round(video.videoWidth * pScale));
        tapPh = Math.max(2, Math.round(video.videoHeight * pScale));
        proc.width = tapPw;
        proc.height = tapPh;
        const pctx = proc.getContext('2d', { willReadFrequently: true });
        if (pctx) {
          pctx.drawImage(video, 0, 0, tapPw, tapPh);
          tapGray = rgbaToGray(pctx.getImageData(0, 0, tapPw, tapPh).data, tapPw, tapPh);
        }
      } catch {
        tapGray = null;
      }
    }
    const cw = container.clientWidth || 390;
    const ch = container.clientHeight || 844;
    const vw = video?.videoWidth || cw;
    const vh = video?.videoHeight || ch;
    const targetItem = targetItemId ? inv.getItem(targetItemId) : null;
    const isUnclear = targetItem ? (targetItem.nutrition?.status === 'unclear' || targetItem.label === 'Unclear item') : false;

    let rectPx: { left: number; top: number; width: number; height: number };
    let reqTapX = 0.5;
    let reqTapY = 0.5;
    let tapBox2d: [number, number, number, number] = [250, 250, 750, 750];

    if (targetItem && !isFullFrameFallbackBox(targetItem.box_2d)) {
      const [cov] = videoBoxesToCanvasBoxesCover(
        [{ x: targetItem.box_2d[1] / 1000, y: targetItem.box_2d[0] / 1000, w: (targetItem.box_2d[3] - targetItem.box_2d[1]) / 1000, h: (targetItem.box_2d[2] - targetItem.box_2d[0]) / 1000 }],
        cw, ch, vw, vh,
      );
      rectPx = {
        left: Math.max(4, cov.x * cw - 8),
        top: Math.max(4, cov.y * ch - 8),
        width: Math.min(cw - 8, cov.w * cw + 16),
        height: Math.min(ch - 8, cov.h * ch + 16),
      };
      if (tapXNorm !== undefined && tapYNorm !== undefined) {
        const pt = canvasPointToVideoPointCover(tapXNorm, tapYNorm, cw, ch, vw, vh);
        reqTapX = pt.x;
        reqTapY = pt.y;
      } else {
        reqTapX = (targetItem.box_2d[1] + targetItem.box_2d[3]) / 2000;
        reqTapY = (targetItem.box_2d[0] + targetItem.box_2d[2]) / 2000;
      }
      tapBox2d = targetItem.box_2d;
    } else {
      const cx = (tapXNorm ?? 0.5) * cw;
      const cy = (tapYNorm ?? 0.45) * ch;
      rectPx = { left: Math.max(4, cx - 75), top: Math.max(4, cy - 75), width: 150, height: 150 };
      const pt = canvasPointToVideoPointCover(tapXNorm ?? 0.5, tapYNorm ?? 0.45, cw, ch, vw, vh);
      reqTapX = pt.x;
      reqTapY = pt.y;
      tapBox2d = [
        Math.max(0, Math.round((pt.y - 0.14) * 1000)),
        Math.max(0, Math.round((pt.x - 0.14) * 1000)),
        Math.min(1000, Math.round((pt.y + 0.14) * 1000)),
        Math.min(1000, Math.round((pt.x + 0.14) * 1000)),
      ];
    }

    setV10ExpandedItemId(null);
    setV10CardItemId(null);
    setV10LookCloserRect(rectPx);
    setV10MessageOverride({
      kind: 'scanning',
      accentLabel: 'DeepSeek',
      text: targetItem
        ? (isUnclear ? 'is working out what this is…' : `is looking closer at ${shortLabelOf(targetItem.label).toLowerCase()}…`)
        : 'is re-analysing the area you tapped…',
    });

    const dataUrl = (video && video.videoWidth > 0 ? captureVideoFrameDataUrl(video, () => document.createElement('canvas'), 1280, 0.85) : null) || captureCurrentFrame() || '';
    if (!dataUrl) {
      lookCloserInFlightRef.current = false;
      setV10LookCloserRect(null);
      setV10MessageOverride({ kind: 'info', text: t.lcV10NothingNew || 'Area re-checked · nothing new' });
      return;
    }

    const tapCallStart = Date.now();
    const tapCallId = `tap_${tapCallStart}`;
    recordLiveDebug('scan', 'agent_call', {
      callId: tapCallId,
      role: 'tap',
      region: 'look_closer',
      triggerReason: 'look-closer',
      provider: 'vercel',
      state: 'running',
      startedAtMs: tapCallStart,
    });
    try {
      const res = await fetch(tapIdentifyEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: dataUrl, tapX: reqTapX, tapY: reqTapY, frameId: tapCallId }),
      });
      const json = res.ok ? await res.json() : null;
      recordLiveDebug('scan', 'agent_call', {
        callId: tapCallId,
        role: 'tap',
        region: 'look_closer',
        triggerReason: 'look-closer',
        provider: String(json?.meta?.provider || (res.ok ? 'vercel' : 'none')),
        model: String(json?.meta?.model || DEFAULT_REG6_SCAN_MODEL),
        state: res.ok ? (json?.meta?.loopGuarded ? 'loop_guarded' : 'ok') : 'error',
        startedAtMs: tapCallStart,
        ttftMs: json?.meta?.ttftMs ?? null,
        totalMs: json?.meta?.latencyMs ?? (Date.now() - tapCallStart),
        usage: json?.meta?.usage ?? null,
      });
      const rawCand = json?.item || null;
      const isLowConf = Boolean(json?.lowConfidence || json?.suggestNameIt || (rawCand && Number(rawCand.confidence) < 0.72));
      if (isLowConf) {
        setV10LookCloserRect(null);
        setV10MessageOverride({
          kind: 'info',
          accentLabel: targetItem ? shortLabelOf(targetItem.label) : undefined,
          text: 'Still unclear — try Name it',
          ...(targetItemId ? {
            actions: [{
              label: t.lcV10NameIt || 'Name it',
              variant: 'primary' as const,
              onClick: () => {
                setV10MessageOverride(null);
                setV10CompareOpen(true);
                setV10ExpandedItemId(targetItemId);
                setV10SelectedItemId(targetItemId);
              },
            }],
          } : {}),
        });
        return;
      }
      const cand = rawCand;
      let est: any = undefined;
      if (cand?.name) {
        const det = cand?.details || targetItem?.details || null;
        const estRes = await estimateItemsForV10([{
          id: 'e1',
          label: cand.name,
          ...(cand.category || targetItem?.category ? { category: cand.category || targetItem?.category } : {}),
          ...(det ? {
            state: det.state || 'unknown',
            container: det.container || 'unknown',
            productType: det.productType || 'unknown',
            visibleText: det.visibleText || 'unknown',
            brand: det.brand || 'unknown',
          } : {}),
        }], 'look-closer');
        const first = estRes?.estimates?.[0] || estRes?.ranked?.[0];
        if (first) est = { per100: first.per100, approxNutrients: first.approxNutrients, portionG: first.portionG, form: first.form };
      }
      const merged = inv.mergeLookCloserResult({
        frameId: activeKeyframeIdRef.current || `tap_${Date.now()}`,
        pose: tapCapturePose,
        tapBox2d: json?.meta?.cropBox2d || tapBox2d,
        candidate: cand,
        targetItemId,
        projectedBoxesByItemId: getCurrentProjectedBoxesByItemId(),
        estimate: est,
      });
      if (
        merged.outcome !== 'nothing_new'
        && merged.item
        && trackedKeyframeIdRef.current === null
        && tapGray
        && tapPw > 0
        && tapPh > 0
        && !isFullFrameFallbackBox(merged.item.box_2d)
      ) {
        const seedKfId = merged.item.keyframeId || tapCallId;
        const seedManifest = buildReg6LiveManifest({
          items: [{
            name: merged.item.label,
            confidence: 0.9,
            box_2d: merged.item.box_2d,
            region: 'tap',
            frame_id: seedKfId,
            edible: true,
            ...(merged.item.category ? { category: merged.item.category } : {}),
          }],
        });
        inv.setKeyframeManifest(seedKfId, seedManifest, tapCapturePose, 'tap');
        poseTrackerRef.current?.anchorKeyframe(seedKfId, tapCapturePose);
        if (tapCaptureAim) keyframeGyroRef.current.set(seedKfId, { ...tapCaptureAim });
        latestKeyframeEpochRef.current += 1;
        trackerRef.current?.addKeyframe({
          id: seedKfId,
          section: 'tap',
          label: merged.item.label.slice(0, 60),
          gray: tapGray.slice(),
          width: tapPw,
          height: tapPh,
          boxes: [{
            id: merged.item.itemId,
            x: merged.item.box_2d[1] / 1000,
            y: merged.item.box_2d[0] / 1000,
            w: Math.max(0, merged.item.box_2d[3] - merged.item.box_2d[1]) / 1000,
            h: Math.max(0, merged.item.box_2d[2] - merged.item.box_2d[0]) / 1000,
          }],
          ...(tapCaptureAim ? { gyroAim: { yaw: tapCaptureAim.yaw, pitch: tapCaptureAim.pitch } } : {}),
          activate: true,
          replaceSameId: true,
        });
        activateKeyframeManifest(seedKfId);
        recordLiveDebug('scan', 'look_closer_seeded_keyframe', { keyframeId: seedKfId, itemId: merged.item.itemId });
      }
      setV10LookCloserRect(null);
      if (merged.outcome === 'nothing_new') {
        setV10MessageOverride({ kind: 'info', text: t.lcV10NothingNew || 'Area re-checked · nothing new' });
      } else if (merged.outcome === 'resolved_unclear' && merged.item) {
        triggerV10Flash(merged.item.itemId);
        setV10SelectedItemId(merged.item.itemId);
        setV10MessageOverride({ kind: 'ok', accentLabel: merged.item.label, text: 'identified · was unclear' });
      } else if (merged.outcome === 'added_new' && merged.item) {
        triggerV10Flash(merged.item.itemId);
        setV10SelectedItemId(merged.item.itemId);
        setV10MessageOverride({ kind: 'ok', accentLabel: merged.item.label, text: 'found · it was missed before' });
      } else if (merged.item) {
        if (merged.labelUpgraded) {
          triggerV10Flash(merged.item.itemId);
          setV10SelectedItemId(merged.item.itemId);
          setV10MessageOverride({
            kind: 'ok',
            accentLabel: shortLabelOf(merged.item.label),
            text: 'identified',
          });
        } else {
          const kept = merged.item.nutrition && (merged.item.nutrition.source.calories === 'user' || merged.item.nutrition.source.weightG === 'user');
          setV10MessageOverride({
            kind: 'ok',
            accentLabel: shortLabelOf(merged.item.label),
            text: `checked · values unchanged${kept ? ' · your edits kept' : ''}`,
          });
        }
      }
      syncInventoryState();
      setV10Revision((v) => v + 1);
    } catch {
      setV10LookCloserRect(null);
      setV10MessageOverride({ kind: 'reconnecting', text: t.liveCompareReconnecting || 'Reconnecting…' });
    } finally {
      lookCloserInFlightRef.current = false;
    }
  };

  const handleV10NameUnclear = async (itemId: string, name: string) => {
    const inv = inventoryRef.current;
    if (!inv) return;
    inv.resolveUnclearItem(itemId, name);
    triggerV10Flash(itemId);
    setV10SelectedItemId(itemId);
    setV10MessageOverride({ kind: 'ok', accentLabel: name, text: '· values are estimates' });
    syncInventoryState();
    setV10Revision((v) => v + 1);
    const estRes = await estimateItemsForV10([{ id: 'e1', label: name }], 'name-it');
    const first = estRes?.estimates?.[0] || estRes?.ranked?.[0];
    if (first) {
      inv.resolveUnclearItem(itemId, name, {
        per100: first.per100,
        approxNutrients: first.approxNutrients,
        portionG: first.portionG,
        form: first.form,
      });
      setV10Revision((v) => v + 1);
    }
  };

  const handleV10ScanLabel = async (explicitItemId: string | null) => {
    const inv = inventoryRef.current;
    if (!inv) return;
    v10LabelAbortRef.current?.abort();
    const ac = new AbortController();
    v10LabelAbortRef.current = ac;
    const explicitItem = explicitItemId ? inv.getItem(explicitItemId) : null;
    setV10CompareOpen(false);
    setV10CardItemId(null);
    setV10LabelBoxNorm(null);
    setV10LabelScanMode(explicitItem ? 'targeted' : 'free');
    setV10MessageOverride({
      kind: 'label_reading',
      targetChip: explicitItem ? {
        label: shortLabelOf(explicitItem.label),
        color: computeItemColor(explicitItem.nutrition || createEmptyNutrition('identified'), v10Basis, v10Targets),
      } : null,
      text: t.lcV10ReadingLabel || 'reading label…',
      canCancel: true,
      onCancel: () => {
        ac.abort();
        setV10LabelScanMode('off');
        setV10MessageOverride(null);
        if (explicitItem) setV10CompareOpen(true);
      },
    });
    const dataUrl = captureCurrentFrame() || '';
    if (!dataUrl) {
      setV10LabelScanMode('off');
      setV10MessageOverride({ kind: 'info', text: t.lcV10NoMatchingItem || 'No matching item in view' });
      return;
    }
    const lblStartMs = Date.now();
    const lblCallId = `lbl_${lblStartMs}`;
    recordLiveDebug('scan', 'agent_call', {
      callId: lblCallId,
      role: 'label',
      region: 'label',
      triggerReason: 'read-label',
      provider: 'vercel',
      state: 'running',
      startedAtMs: lblStartMs,
    });
    try {
      const res = await fetch('/api/gemini/food-compare-live/read-label', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ac.signal,
        body: JSON.stringify({ image: dataUrl, frameId: lblCallId }),
      });
      if (!res.ok) {
        recordLiveDebug('scan', 'agent_call', { callId: lblCallId, role: 'label', region: 'label', triggerReason: 'read-label', provider: 'none', state: 'error', startedAtMs: lblStartMs, totalMs: Date.now() - lblStartMs, error: `HTTP ${res.status}` });
        throw new Error(`HTTP ${res.status}`);
      }
      const lbl = await res.json();
      recordLiveDebug('scan', 'agent_call', {
        callId: lblCallId,
        role: 'label',
        region: 'label',
        triggerReason: 'read-label',
        provider: String(lbl?.meta?.provider || 'vercel'),
        model: String(lbl?.meta?.model || DEFAULT_REG6_SCAN_MODEL),
        state: 'ok',
        startedAtMs: lblStartMs,
        ttftMs: lbl?.meta?.ttftMs ?? null,
        totalMs: lbl?.meta?.latencyMs ?? (Date.now() - lblStartMs),
        usage: lbl?.meta?.usage ?? null,
      });
      if (!lbl?.hasLabel || !lbl?.per100) {
        setV10LabelScanMode('off');
        setV10MessageOverride({ kind: 'info', text: t.lcV10NoMatchingItem || 'No matching item in view' });
        return;
      }
      if (lbl.labelBox2d) setV10LabelBoxNorm(lbl.labelBox2d);
      const activeKf = activeKeyframeIdRef.current;
      const candidates = inv.list().map((it) => {
        const nut = it.nutrition || createEmptyNutrition(it.label === 'Unclear item' ? 'unclear' : 'identified');
        return {
          itemId: it.itemId,
          label: it.label,
          form: nut.form,
          status: nut.status,
          box_2d: it.box_2d,
          inView: it.keyframeId === activeKf || it.lastFrameId === activeKf,
          estimateKcalPer100: nut.estimatePer100?.calories ?? nut.per100?.calories ?? null,
          weightG: nut.weightG || null,
        };
      });
      const decision = matchNutritionLabel({
        label: {
          productName: lbl.productName,
          per100: lbl.per100,
          netWeightG: lbl.netWeightG,
          labelBox2d: lbl.labelBox2d,
        },
        candidates,
        explicitTargetItemId: explicitItemId,
      });

      const applyToIds = (targetIds: string[], howText: string) => {
        const prevMap: Record<string, Partial<Record<NutrientKey, number>>> = {};
        for (const tid of targetIds) {
          const applied = inv.applyLabelToItem(tid, { ...lbl.per100, netWeightG: lbl.netWeightG }, v10Basis);
          if (applied) {
            prevMap[tid] = applied.result.previousDisplayed;
            triggerV10Flash(tid);
          }
        }
        setV10PreviousValues(prevMap);
        setV10LabelScanMode('off');
        if (explicitItemId) {
          setV10CompareOpen(true);
          setV10ExpandedItemId(explicitItemId);
        }
        const firstItem = inv.getItem(targetIds[0]);
        setV10MessageOverride({
          kind: 'label_applied',
          accentLabel: targetIds.length > 1
            ? `applied to ${targetIds.length} identical packs`
            : `Applied to ${shortLabelOf(firstItem?.label || 'item')}`,
          text: `· ${howText}`,
          canUndo: true,
          onUndo: () => {
            for (const tid of targetIds) inv.undoItemNutrition(tid);
            setV10PreviousValues({});
            setV10MessageOverride({ kind: 'info', text: 'Undone' });
            setV10Revision((v) => v + 1);
          },
        });
        setV10Revision((v) => v + 1);
      };

      if (decision.action === 'auto_apply' && decision.targetItemIds.length > 0) {
        applyToIds(
          decision.targetItemIds,
          decision.reason === 'explicit_target' ? 'you chose this item' : (lbl.productName || 'name on the label'),
        );
      } else if (decision.action === 'ask' && decision.candidates.length > 0) {
        setV10MessageOverride({
          kind: 'label_ask',
          text: t.lcV10LabelWhichItem || 'Label found · which item is it for?',
          pickCandidates: decision.candidates.slice(0, 3).map((sc, idx) => {
            const full = inv.getItem(sc.candidate.itemId);
            const nut = full?.nutrition || createEmptyNutrition('identified');
            return {
              itemId: sc.candidate.itemId,
              label: shortLabelOf(sc.candidate.label),
              color: computeItemColor(nut, v10Basis, v10Targets),
              closest: idx === 0,
            };
          }),
          onPickCandidate: (pickedId) => applyToIds([pickedId], 'you picked it'),
        });
      } else {
        setV10LabelScanMode('off');
        setV10MessageOverride({ kind: 'info', text: t.lcV10NoMatchingItem || 'No matching item in view' });
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      setV10LabelScanMode('off');
      setV10MessageOverride({ kind: 'reconnecting', text: t.liveCompareReconnecting || 'Reconnecting…' });
    }
  };

  const handleV10ToggleMic = () => {
    const client = voiceClientRef.current;
    if (!client) return;
    if (voiceState === 'listening' || voiceState === 'connecting' || voiceState === 'reconnecting') {
      try { void client.disconnect('v10-mic-off'); } catch { /* ignore */ }
      setVoiceState('off');
      setV10VoiceTranscript(null);
      return;
    }
    const inv = inventoryRef.current;
    const compareManifest = manifestRef.current && inv
      ? buildCumulativeCompareManifest({
          activeManifest: manifestRef.current,
          activeKeyframeId: activeKeyframeIdRef.current,
          inventory: inv,
        })
      : undefined;
    setVoiceState('connecting');
    client.connect({
      profile: compactProfileForLiveCompare(profileRef.current),
      language: languageRef.current || profileRef.current?.language || 'en',
      voice: 'Aoede',
      page: 'food',
      authState: profileRef.current ? 'logged-in' : 'logged-out',
      mode: 'compare_live',
      compareManifest,
    }).catch(() => setVoiceState('off'));
  };

  const handleFullAnalysis = () => {
    if (!selectedItem) return;
    const captured = resolveHandoffFrame();
    if (onFullAnalysisRef.current) {
      onFullAnalysisRef.current({ item: selectedItem, frozenFrameDataUrl: captured });
    } else {
      onPhotoCompareRef.current?.(captured, selectedItem.label);
    }
  };

  let v10ViewElement: React.ReactNode = null;
  let v10TapHandler: React.PointerEventHandler<HTMLCanvasElement> = handleCanvasTap;
  let v10InventoryCount = inventoryItems.length;
  let v10ScanModelAttr = scanModel;

  if (reg6Enabled) {
    const inv = inventoryRef.current;
    const allRows = filterV10OverlayRows(inv?.list() || []);
    const liveTrackedKfV10 = trackedKeyframeIdRef.current;
    let effTrackedKfV10 = liveTrackedKfV10;
    let effProjKfV10 = projectedKeyframeIdRef.current;
    let effProjV10 = projectedRef.current;
    if (liveTrackedKfV10 === null && stationaryHoldRef.current.isHolding) {
      const curAimV10 = gyroArbiterRef.current?.hasSensor() ? gyroArbiterRef.current.position() : null;
      const holdV10 = stationaryHoldRef.current.resolve({
        tracked: false,
        overlayBlurred: overlayBlurredRef.current,
        currentGyroAim: curAimV10,
      });
      if (holdV10.holding) {
        effTrackedKfV10 = holdV10.keyframeId;
        effProjKfV10 = holdV10.keyframeId;
        effProjV10 = holdV10.projected;
      }
    }
    const v10TrackedMap = resolveV10TrackedViewBoxes({
      rows: allRows,
      overlayBlurred: overlayBlurredRef.current,
      trackedKeyframeId: effTrackedKfV10,
      projectedKeyframeId: effProjKfV10,
      projected: effProjV10,
      manifestItems: manifestRef.current?.items || [],
    });
    const containerW = containerRef.current?.clientWidth || 390;
    const containerH = containerRef.current?.clientHeight || 844;
    const vw = videoRef.current?.videoWidth || containerW;
    const vh = videoRef.current?.videoHeight || containerH;
    const curPose = poseSnapshot;

    const v10ViewItemsRaw = allRows.map((row) => {
      const nut = row.nutrition || createEmptyNutrition(
        row.label === 'Unclear item' ? 'unclear' : 'identified',
        'packaged',
      );
      const colorEval = evaluateItemColor(nut, v10Basis, v10Targets, row.level);
      const color = colorEval.color;
      const driverIcon = colorEval.driverIcon;
      if (detectColourVsLevelConflict(color, row.level) && !v10ConflictLoggedRef.current.has(row.itemId)) {
        v10ConflictLoggedRef.current.add(row.itemId);
        recordLiveDebug('scan', 'colour_vs_level_conflict', { itemId: row.itemId, color, rankedLevel: row.level });
      }
      const trackedEntry = v10TrackedMap.get(row.itemId);
      const inView = Boolean(trackedEntry?.inView && trackedEntry.videoBox);
      let boxNorm: { x: number; y: number; w: number; h: number } | null = null;
      if (inView && trackedEntry?.videoBox) {
        const vb = trackedEntry.videoBox;
        const [cov] = videoBoxesToCanvasBoxesCover(
          [{ x: vb.x, y: vb.y, w: vb.w, h: vb.h }],
          containerW, containerH, vw, vh,
        );
        boxNorm = cov;
      }
      let distanceLabel: string | null = null;
      let distanceDirection: 'left' | 'right' | 'top' | 'bottom' | null = null;
      if (!inView) {
        const dx = (Number(row.pose?.camX) || 0) - (Number(curPose?.camX) || 0);
        const dy = (Number(row.pose?.camY) || 0) - (Number(curPose?.camY) || 0);
        const dist = Math.hypot(dx, dy);
        if (dist > 0.05) {
          const screens = Math.max(0.5, Math.round(dist * 2) / 2);
          distanceLabel = `${screens} ${screens === 1 ? 'screen' : 'screens'}`;
          distanceDirection = Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : (dy >= 0 ? 'bottom' : 'top');
        } else {
          distanceLabel = 'seen earlier';
          distanceDirection = 'right';
        }
      }
      return {
        itemId: row.itemId,
        label: row.label,
        shortLabel: shortLabelOf(row.label),
        nutrition: nut,
        color,
        driverIcon,
        shortReason: row.short_reason,
        detailSummary: row.detailSummary,
        shortReasonLoaded: Boolean(row.shortReasonLoaded),
        unclear: nut.status === 'unclear',
        identifying: Boolean(row.identifying),
        inView,
        confirmed: row.temporalStatus === 'confirmed' || row.confidence === 'confirmed',
        boxNorm,
        distanceLabel,
        distanceDirection,
        previousValues: v10PreviousValues[row.itemId] || null,
        box_2d: row.box_2d,
        keyframeId: row.keyframeId,
        pose: row.pose,
      };
    });
    const v10ViewItems: V10ViewItem[] = dedupeVisibleVsOutOfViewItems(v10ViewItemsRaw);

    const expandedOffView = v10ExpandedItemId
      ? v10ViewItems.find((i) => i.itemId === v10ExpandedItemId && !i.inView) || null
      : null;
    const v10GuidanceChevron: V10GuidanceChevron | null = expandedOffView && expandedOffView.distanceDirection && expandedOffView.distanceLabel
      ? { direction: expandedOffView.distanceDirection, distanceLabel: expandedOffView.distanceLabel }
      : null;

    const unclearCount = v10ViewItems.filter((i) => i.unclear).length;
    let activeMessage: DockMessageState | null = v10MessageOverride;
    if (!activeMessage) {
      if (retryState?.active || voiceState === 'reconnecting') {
        activeMessage = { kind: 'reconnecting', text: t.liveCompareReconnecting || 'Reconnecting…' };
      } else if (v10GuidanceChevron && expandedOffView) {
        activeMessage = {
          kind: 'guidance',
          direction: v10GuidanceChevron.direction,
          accentLabel: `Move ${v10GuidanceChevron.direction} about ${v10GuidanceChevron.distanceLabel}`,
          text: `to find ${expandedOffView.shortLabel.toLowerCase()}`,
        };
      } else if (v10VoiceTranscript) {
        activeMessage = {
          kind: 'voice',
          speaker: v10VoiceTranscript.speaker,
          accentLabel: v10VoiceTranscript.speaker === 'you' ? 'You:' : 'Agent:',
          text: v10VoiceTranscript.text,
        };
      } else if (!v10CompareOpen && v10CardItemId === null) {
        if (scanState === 'scanning' && v10ViewItems.length === 0) {
          activeMessage = { kind: 'scanning', accentLabel: 'DeepSeek', text: t.lcV10LookingForFood || 'is looking for food…' };
        } else if (unclearCount > 0) {
          activeMessage = { kind: 'info', text: (t.lcV10UnclearPrompt || '{n} unclear · tap it to look closer').replace('{n}', String(unclearCount)) };
        } else if (v10ViewItems.length > 0) {
          activeMessage = { kind: 'info', text: t.lcV10KeepScanningHint || 'Move right to keep scanning · tap anywhere to look closer' };
        } else {
          activeMessage = { kind: 'info', text: t.lcV10PointAtFood || 'Point at food' };
        }
      }
    }

    const handleV10CameraTap = (ev: React.PointerEvent<HTMLCanvasElement>) => {
      if (v10LabelScanMode !== 'off') return;
      if (v10CardItemId !== null) {
        setV10CardItemId(null);
        setV10SelectedItemId(null);
        return;
      }
      const rect = ev.currentTarget.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const xNorm = (ev.clientX - rect.left) / rect.width;
      const yNorm = (ev.clientY - rect.top) / rect.height;
      const hitItem = v10ViewItems.find((i) => {
        if (!i.inView || !i.boxNorm) return false;
        const b = i.boxNorm;
        return xNorm >= b.x && xNorm <= b.x + b.w && yNorm >= b.y && yNorm <= b.y + b.h;
      }) || null;
      void handleV10LookCloser(hitItem?.itemId || null, xNorm, yNorm);
    };

    const v10Labels = {
      scanning: t.lcV10Scanning || 'Scanning…',
      foundCount: t.lcV10FoundCount || '{n} found',
      outOfViewCount: t.lcV10OutOfViewCount || '{m} out of view',
      per100: t.lcV10Per100 || '100 g',
      total: t.lcV10Total || 'Total',
      wholeDish: t.lcV10WholeDish || 'whole dish',
      wholePack: t.lcV10WholePack || 'whole pack',
      details: t.lcV10Details || 'Details',
      fromLabel: t.lcV10FromLabel || 'From label',
      highTick: t.lcV10HighTick || 'high',
      switchBasis: t.lcV10SwitchBasis || 'Switch between per 100 g and total',
      calories: t.calories || 'Calories',
      saturatedFat: t.saturatedFat || 'Sat fat',
      salt: 'Salt',
      weight: t.lcV10Weight || 'Weight',
      unclearItem: t.lcV10UnclearItem || 'Unclear item',
      notRecognisedYet: t.lcV10NotRecognisedYet || 'Not recognised yet',
      notInView: t.lcV10NotInView || 'Not in view',
      scanLabel: t.lcV10ScanLabel || 'Scan label',
      lookCloser: t.lcV10LookCloser || 'Look closer',
      nameIt: t.lcV10NameIt || 'Name it',
      whatIsIt: t.lcV10WhatIsIt || 'What is it?',
      reset: t.lcV10Reset || 'Reset',
      lessWeight: t.lcV10LessWeight || 'Decrease weight',
      moreWeight: t.lcV10MoreWeight || 'Increase weight',
      toggleNutrientNames: t.lcV10ToggleNames || 'Toggle nutrient names',
      talkToAgent: t.lcV10TalkToAgent || 'Talk to the agent',
      settings: t.lcV10Settings || 'Settings',
      close: t.lcV10Close || 'Close',
      foldCompare: t.lcV10FoldCompare || 'Collapse compare',
      undo: t.lcV10Undo || 'Undo',
      cancel: t.lcV10Cancel || 'Cancel',
      closestValues: t.lcV10ClosestValues || 'closest values',
      fitLabelTip: t.lcV10FitLabelTip || 'Fit the nutrition table in the frame',
      nutritionLabelBadge: t.lcV10NutritionLabelBadge || 'Nutrition label',
      agentActivity: {
        active: t.lcV10ActActive || 'active',
        idle: t.lcV10ActIdle || 'idle',
        total: t.lcV10ActTotal || 'total',
        timeouts: t.lcV10ActTimeouts || 'timeouts',
        expandPanel: t.lcV10ActExpand || 'Show agent activity panel',
        collapsePanel: t.lcV10ActCollapse || 'Hide agent activity panel',
        tracker: t.lcV10ActTracker || 'Tracker',
        tracked: t.lcV10ActTracked || 'tracked',
        untracked: t.lcV10ActUntracked || 'untracked',
        keyframes: t.lcV10ActKeyframes || 'kf',
        relocks: t.lcV10ActRelocks || 'relocks',
        calls: t.lcV10ActCalls || 'calls',
        tokens: t.lcV10ActTokens || 'tokens',
        cost: t.lcV10ActCost || 'cost',
        trigger: t.lcV10ActTrigger || 'Trigger',
        provider: t.lcV10ActProvider || 'Provider',
        state: t.lcV10ActState || 'State',
        ttft: t.lcV10ActTtft || 'TTFT',
        time: t.lcV10ActTime || 'Time',
        noCallsYet: t.lcV10ActNoCalls || 'No model calls yet',
      },
      settingsSheet: {
        title: t.lcV10Settings || 'Settings',
        close: t.lcV10Close || 'Close',
        rescan: t.liveCompareRescan || 'Rescan',
        freezeAndCompare: t.liveCompareFreeze || 'Freeze & compare',
        photoCompare: t.liveComparePhotoFallback || 'Photo compare',
        showAgentActivity: t.lcV10ShowAgentActivity || 'Show agent activity',
        modelsInUse: t.lcV10ModelsInUse || 'Models in use',
        foodDetection: t.lcV10FoodDetection || 'Food detection',
        voiceAgent: t.lcV10VoiceAgent || 'Voice agent',
      },
    };

    v10InventoryCount = v10ViewItems.length;
    v10ScanModelAttr = v10FoodModel || scanModel;
    v10TapHandler = handleV10CameraTap;
    v10ViewElement = (
          <LiveCompareV10View
            viewportW={containerW}
            viewportH={containerH}
            items={v10ViewItems}
            basis={v10Basis}
            targets={v10Targets}
            compareOpen={v10CompareOpen}
            selectedItemId={v10SelectedItemId}
            expandedItemId={v10ExpandedItemId}
            cardItemId={v10CardItemId}
            explainLoadingItemId={v10ExplainLoadingId}
            settingsOpen={v10SettingsOpen}
            labelScanMode={v10LabelScanMode}
            labelScanBoxNorm={v10LabelBoxNorm}
            lookCloserRectPx={v10LookCloserRect}
            guidanceChevron={v10GuidanceChevron}
            voiceLive={voiceState === 'listening'}
            foodModel={v10FoodModel || scanModel || DEFAULT_REG6_SCAN_MODEL}
            voiceModel={voiceModelLabel || '—'}
            message={activeMessage}
            showAgentActivity={v10ShowAgentActivity}
            agentActivitySnapshot={agentActivitySnapshot}
            agentActivityExpanded={v10AgentActivityExpanded}
            onToggleAgentActivityExpanded={() => {
              const next = resolveActivityCompareToggle({
                action: 'toggle_activity',
                activityExpanded: v10AgentActivityExpanded,
                compareOpen: v10CompareOpen,
              });
              setV10AgentActivityExpanded(next.activityExpanded);
              if (next.collapseCompareDetails) {
                setV10CompareOpen(false);
                setV10ExpandedItemId(null);
                setV10CardItemId(null);
              }
            }}
            onToggleShowAgentActivity={() => {
              setV10ShowAgentActivity((prev) => {
                const next = !prev;
                writeShowAgentActivityPreference(next);
                return next;
              });
            }}
            onLabelTap={(it) => {
              if (it.unclear) {
                void handleV10LookCloser(it.itemId);
              } else {
                setV10SelectedItemId(it.itemId);
                setV10CardItemId(it.itemId);
                setV10CompareOpen(false);
                setV10ExpandedItemId(null);
              }
            }}
            onToggleBasis={() => setV10BasisOverride(v10Basis === 'per100' ? 'total' : 'per100')}
            onOpenCompareForItem={(itemId) => {
              const next = resolveActivityCompareToggle({
                action: 'open_compare',
                activityExpanded: v10AgentActivityExpanded,
                compareOpen: v10CompareOpen,
              });
              setV10AgentActivityExpanded(next.activityExpanded);
              setV10CardItemId(null);
              setV10CompareOpen(next.compareOpen);
              setV10ExpandedItemId(itemId);
              setV10SelectedItemId(itemId);
            }}
            onToggleCompare={() => {
              const next = resolveActivityCompareToggle({
                action: 'toggle_compare',
                activityExpanded: v10AgentActivityExpanded,
                compareOpen: v10CompareOpen,
                hasItems: v10ViewItems.length > 0,
              });
              setV10AgentActivityExpanded(next.activityExpanded);
              if (next.collapseCompareDetails) {
                setV10CompareOpen(false);
                setV10ExpandedItemId(null);
                setV10SelectedItemId(null);
              } else if (next.compareOpen) {
                setV10CardItemId(null);
                setV10CompareOpen(true);
              }
            }}
            onSelectOrToggleExpand={(col) => {
              setV10MessageOverride(null);
              if (v10ExpandedItemId === col.itemId) {
                setV10ExpandedItemId(null);
                setV10SelectedItemId(null);
              } else {
                setV10ExpandedItemId(col.itemId);
                setV10SelectedItemId(col.itemId);
              }
            }}
            onStepWeight={(itemId, dir) => {
              inv?.stepItemWeight(itemId, dir);
              setV10PreviousValues({});
              setV10Revision((v) => v + 1);
            }}
            onEditNutrient={(itemId, key, val) => {
              inv?.editItemNutrient(itemId, key, val, v10Basis);
              setV10PreviousValues({});
              setV10Revision((v) => v + 1);
            }}
            onResetItem={(itemId) => {
              inv?.resetItemNutrition(itemId);
              setV10PreviousValues({});
              setV10Revision((v) => v + 1);
            }}
            onScanLabel={(itemId) => void handleV10ScanLabel(itemId)}
            onLookCloser={(itemId) => void handleV10LookCloser(itemId)}
            onNameUnclear={(itemId, name) => void handleV10NameUnclear(itemId, name)}
            onToggleMic={handleV10ToggleMic}
            onOpenSettings={() => setV10SettingsOpen(true)}
            onCloseSettings={() => setV10SettingsOpen(false)}
            onCloseOrFold={() => {
              if (v10CompareOpen) {
                setV10CompareOpen(false);
                setV10ExpandedItemId(null);
                setV10SelectedItemId(null);
              } else {
                handleClose();
              }
            }}
            onRescan={() => {
              setV10MessageOverride(null);
              void triggerScan('manual');
            }}
            onFreeze={toggleFreeze}
            onPhotoCompare={() => openPhotoCompare()}
            labels={v10Labels}
          />
    );
  }

  return (
    <div
      ref={overlayRef}
      data-testid="live-compare-overlay"
      data-ui-version={reg6Enabled ? 'v10' : undefined}
      data-camera-state={cameraState}
      data-scan-state={scanState}
      data-voice-state={voiceState}
      data-voice-model={voiceModel}
      data-voice-error={voiceError}
      data-scan-model={v10ScanModelAttr}
      data-last-scan-ttfi={lastScanMeta?.ttfiMs ?? ''}
      data-last-scan-total={lastScanMeta?.totalMs ?? ''}
      data-frozen={frozen ? 'true' : 'false'}
      data-sharp={sharp ? 'true' : 'false'}
      data-highlighted-ids={highlightedIds.join(',')}
      data-manifest-items={manifest?.items.length ?? 0}
      data-track-visible={trackDebug.visible && !overlayBlurred ? 'true' : 'false'}
      data-track-keyframe={trackDebug.keyframeId || ''}
      data-track-status={trackDebug.status}
      data-track-section={trackDebug.section || ''}
      data-needs-new-scan={trackDebug.needsNewScan ? 'true' : 'false'}
      data-accepted-relocks={trackDebug.acceptedRelocks}
      data-rejected-relocks={trackDebug.rejectedRelocks}
      data-wrong-relocks={trackDebug.wrongRelocks}
      data-offscreen-arrow={offscreenArrow?.show ? 'true' : 'false'}
      data-offscreen-arrow-label={offscreenArrow?.show ? offscreenArrow.label : ''}
      data-retry-active={retryState?.active ? 'true' : 'false'}
      data-last-highlight-latency-ms={latencyAttr(highlightLatency.last)}
      data-highlight-latency-p95-ms={latencyAttr(highlightLatency.p95)}
      data-highlight-latency-count={highlightLatency.count}
      data-scan-long-edge={scanLongEdge}
      data-refining={refining ? 'true' : 'false'}
      data-scan-phase={scanPhase}
      data-inventory-count={v10InventoryCount}
      data-active-keyframe={activeKeyframeId || ''}
      data-camera-pose={`${poseSnapshot.camX.toFixed(3)},${poseSnapshot.camY.toFixed(3)}`}
      data-direction-guidance={directionGuidance ? 'true' : 'false'}
      data-direction={directionGuidance?.direction || ''}
      data-direction-label={directionGuidance?.label || ''}
      data-target-item-id={targetItemId || ''}
      data-gyro-sensor={gyroSensor ? 'true' : 'false'}
      data-gyro-aim={gyroSensor && gyroPosition ? `${gyroPosition.yaw.toFixed(1)},${gyroPosition.pitch.toFixed(1)}` : ''}
      data-debug-session-id={debugSessionId}
      data-debug-sync-state={debugSyncStatus.state}
      data-debug-sync-at={debugSyncStatus.at ?? ''}
      className={`fixed inset-0 z-[100] flex flex-col text-white ${reg6Enabled ? 'bg-black overflow-hidden select-none' : 'bg-slate-950'}`}
    >
      {!reg6Enabled && (
      <header key="lc-header" className="flex items-center justify-between gap-2 px-3 py-2 bg-slate-900/95 border-b border-white/10 shrink-0 min-w-0 overflow-hidden">
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5 text-sm font-bold whitespace-nowrap min-w-0">
            <Camera className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="truncate">{t.liveCompareTitle || 'Live Compare'}</span>
          </span>
          <span
            data-testid="live-compare-mode-badge"
            className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
              frozen ? 'bg-sky-500/20 text-sky-300' : 'bg-emerald-500/20 text-emerald-300'
            }`}
          >
            {frozen ? (t.liveCompareFrozen || 'Frozen') : (t.liveCompareLive || 'Live')}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span
            data-testid="live-compare-voice-status"
            title={voiceError || voiceStatus || voiceText}
            className={`text-[10px] px-2 py-0.5 rounded-full max-w-[8.5rem] truncate whitespace-nowrap overflow-hidden ${
              voiceState === 'listening'
                ? 'bg-indigo-500/20 text-indigo-200'
                : voiceState === 'reconnecting' || voiceState === 'connecting'
                  ? 'bg-amber-500/20 text-amber-200'
                  : 'bg-white/10 text-slate-300'
            }`}
          >
            {voiceState === 'off' || voiceState === 'unsupported' ? (
              <MicOff className="inline w-3 h-3 mr-1" />
            ) : (
              <Mic className="inline w-3 h-3 mr-1" />
            )}
            {voiceText}
          </span>
          <button
            type="button"
            id="live-compare-debug-toggle"
            data-testid="live-compare-debug-toggle"
            aria-label={t.liveCompareDebugButton || 'Debug'}
            aria-expanded={debugOpen}
            onClick={() => setDebugOpen((v) => !v)}
            className={`p-1.5 rounded-full transition-colors ${
              debugOpen ? 'bg-emerald-500/25 text-emerald-200' : 'bg-white/5 text-slate-300 hover:bg-white/15'
            }`}
            title={t.liveCompareDebugButton || 'Debug'}
          >
            <Bug className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            id="live-compare-close"
            onClick={handleClose}
            aria-label={t.liveCompareClose || 'Close'}
            className="p-2 rounded-full bg-white/10 hover:bg-white/20 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>
      )}

      <div key="lc-stage" ref={containerRef} className="relative flex-1 min-h-0 bg-black overflow-hidden">
        <video
          ref={videoRef}
          data-testid="live-compare-video"
          autoPlay
          playsInline
          muted
          className={`absolute inset-0 w-full h-full ${reg6Enabled ? 'object-cover' : `object-contain ${frozen ? 'opacity-95' : ''}`}`}
        />
        {frozen && frozenFrameUrl && (
          <img
            data-testid="live-compare-frozen-frame"
            src={frozenFrameUrl}
            alt={t.liveCompareFrozen || 'Frozen'}
            className={reg6Enabled ? 'absolute inset-0 w-full h-full object-cover pointer-events-none' : 'absolute inset-0 w-full h-full object-contain pointer-events-none opacity-0'}
          />
        )}
        <canvas
          ref={canvasRef}
          data-testid="live-compare-canvas"
          onPointerDown={v10TapHandler}
          className="absolute inset-0 w-full h-full touch-none"
        />
        {reg6Enabled ? v10ViewElement : (
          <>

        {(scanState === 'scanning' || refining || tapStatus === 'loading') && (
          <div
            data-testid="live-compare-activity-bar"
            role="status"
            aria-label={
              tapStatus === 'loading'
                ? (t.liveCompareTapIdentifying || 'Identifying…')
                : refining
                  ? (t.liveCompareRefining || 'Refining details…')
                  : (t.liveCompareScanning || 'Scanning…')
            }
            className="absolute top-0 inset-x-0 h-0.5 z-30 pointer-events-none bg-gradient-to-r from-sky-400/20 via-emerald-400 to-sky-400/20 animate-pulse"
          />
        )}
        {tapIndicator && (
          <div
            data-testid="live-compare-tap-reticle"
            style={{ left: `${tapIndicator.xPct}%`, top: `${tapIndicator.yPct}%` }}
            className="absolute -translate-x-1/2 -translate-y-1/2 z-30 pointer-events-none flex flex-col items-center gap-1.5"
          >
            <span
              className={`block w-11 h-11 rounded-full border-2 ${
                tapIndicator.status === 'loading'
                  ? 'border-sky-300 animate-ping bg-sky-400/15'
                  : 'border-amber-300 bg-amber-400/15'
              }`}
            />
            <span className="px-2 py-0.5 rounded-full bg-slate-950/85 border border-white/20 text-[10px] font-medium text-slate-100 whitespace-nowrap backdrop-blur">
              {tapIndicator.status === 'loading'
                ? (t.liveCompareTapIdentifying || 'Identifying…')
                : (t.liveCompareTapIdentifyFailed || 'Could not identify that spot.')}
            </span>
          </div>
        )}
        <div className="absolute left-3 right-3 top-3 z-30 flex flex-col gap-1.5 pointer-events-none">
          <div className="flex items-start justify-between gap-2">
            <div className="flex flex-col gap-1.5 min-w-0 items-start">
              {tapStatus === 'loading' && scanState !== 'scanning' && (
                <div
                  data-testid="live-compare-tap-pill"
                  role="status"
                  className="pointer-events-none max-w-full inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-950/80 border border-sky-300/40 text-[10px] font-medium text-sky-100 backdrop-blur"
                >
                  <RefreshCw className="w-2.5 h-2.5 animate-spin shrink-0" />
                  <span className="truncate">{t.liveCompareTapIdentifying || 'Identifying…'}</span>
                </div>
              )}
              {scanState === 'scanning' && (
                <div
                  data-testid="live-compare-mapping-pill"
                  role="status"
                  title={mappingText}
                  className="pointer-events-none max-w-full inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-950/75 border border-white/15 text-[10px] font-medium text-slate-200 backdrop-blur"
                >
                  <RefreshCw className="w-2.5 h-2.5 animate-spin shrink-0" />
                  <span className="truncate">{analyzingText}</span>
                  <span data-testid="live-compare-scanning" className="sr-only">
                    {t.liveCompareScanning || 'Scanning…'}
                  </span>
                </div>
              )}
              {refining && scanState !== 'scanning' && (
                <div
                  data-testid="live-compare-refining"
                  role="status"
                  className="pointer-events-none max-w-full inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-950/75 border border-sky-300/30 text-[10px] font-medium text-sky-200 backdrop-blur"
                >
                  <RefreshCw className="w-2.5 h-2.5 animate-spin shrink-0" />
                  {t.liveCompareRefining || 'Refining details…'}
                </div>
              )}
              {lastScanBadge && scanState !== 'scanning' && !refining && (
                <span
                  data-testid="live-compare-last-scan"
                  className="pointer-events-none max-w-full inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-950/75 border border-white/15 text-[10px] font-medium text-slate-200 backdrop-blur truncate"
                >
                  {lastScanBadge}
                </span>
              )}
            </div>
            {inventoryItems.length > 0 && (
              <button
                type="button"
                id="live-compare-inventory-toggle"
                data-testid="live-compare-inventory-toggle"
                aria-expanded={inventoryOpen}
                onClick={() => setInventoryOpen((v) => !v)}
                className="pointer-events-auto shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full bg-slate-950/80 border border-white/20 text-[10px] font-bold text-slate-100 hover:bg-slate-900"
              >
                <List className="w-3 h-3" />
                {inventoryToggleText}
              </button>
            )}
          </div>
          {retryState?.active && (
            <div
              data-testid="live-compare-retry-pill"
              data-retry-attempt={retryState.attempt}
              role="status"
              className="self-center pointer-events-none inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-500/20 border border-amber-300/40 text-amber-100 text-[11px] font-semibold backdrop-blur"
            >
              <RefreshCw className="w-3 h-3 animate-spin" />
              {t.liveCompareReconnecting || 'Reconnecting…'}
            </div>
          )}
          {voiceError && voiceState === 'off' && (
            <div
              data-testid="live-compare-voice-error"
              role="status"
              className="self-center max-w-full pointer-events-none inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-rose-500/20 border border-rose-300/40 text-rose-100 text-[10px] font-semibold backdrop-blur"
            >
              <MicOff className="w-3 h-3 shrink-0" />
              <span className="truncate">{voiceStoppedText}</span>
            </div>
          )}
          {voiceState === 'reconnecting' && (
            <div
              data-testid="live-compare-voice-reconnect-pill"
              role="status"
              className="self-center pointer-events-none inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-500/20 border border-amber-300/40 text-amber-100 text-[10px] font-semibold backdrop-blur"
            >
              <Mic className="w-3 h-3 shrink-0" />
              <span className="truncate">
                {voiceText}{voiceReconnectAttempt > 0 ? ` (${voiceReconnectAttempt}/6)` : ''}
              </span>
            </div>
          )}
        </div>

        {directionGuidance && (
          <div
            data-testid="live-compare-direction-guidance"
            data-direction={directionGuidance.direction}
            data-target-item-id={targetItemId || ''}
            data-target-keyframe-id={directionGuidance.targetKeyframeId || ''}
            role="status"
            aria-live="polite"
            className="absolute left-1/2 top-24 -translate-x-1/2 z-30 pointer-events-none max-w-[88%] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-950/90 border border-emerald-300/50 text-[11px] font-bold text-emerald-100 shadow-lg"
          >
            <span className="truncate">{directionGuidance.label}</span>
          </div>
        )}

        {inventoryOpen && (
          <div
            data-testid="live-compare-inventory-drawer"
            className="absolute right-2 top-16 bottom-2 z-30 w-64 max-w-[84%] rounded-2xl bg-slate-900/96 border border-white/15 shadow-2xl flex flex-col overflow-hidden"
          >
            <div className="flex items-center justify-between px-3 py-2 border-b border-white/10">
              <span className="text-[11px] font-bold">
                {t.liveCompareInventoryTitle || 'Session inventory'}
              </span>
              <button
                type="button"
                aria-label={t.liveCompareInventoryClose || 'Close inventory'}
                onClick={() => setInventoryOpen(false)}
                className="p-1 rounded-full bg-white/10 hover:bg-white/20"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-1.5 space-y-1">
              {inventoryItems.map((item) => (
                <button
                  key={item.itemId}
                  type="button"
                  data-testid={`live-compare-inventory-item-${item.itemId}`}
                  data-item-id={item.itemId}
                  data-keyframe-id={item.keyframeId}
                  data-confidence={item.confidence}
                  data-view-count={item.viewCount}
                  data-target-active={item.keyframeId === activeKeyframeId ? 'true' : 'false'}
                  onClick={() => handleInventoryItemTap(item)}
                  className={`w-full flex items-center gap-2 px-2 py-1.5 rounded-lg text-left text-[10px] transition-colors ${
                    targetItemId === item.itemId ? 'bg-emerald-500/20 ring-1 ring-emerald-300/60' : 'bg-white/5 hover:bg-white/10'
                  }`}
                >
                  <span
                    className="inline-flex items-center justify-center min-w-5 h-5 px-1 rounded-full text-[9px] font-bold text-slate-950 shrink-0"
                    style={{ background: levelColor(item.level) }}
                  >
                    {item.rank ? `#${item.rank}` : '•'}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-semibold">{item.label}</span>
                  <span
                    data-testid={`live-compare-inventory-confidence-${item.itemId}`}
                    className={`shrink-0 text-[8px] font-bold px-1.5 py-0.5 rounded-full border ${
                      item.confidence === 'confirmed'
                        ? 'bg-emerald-500/15 text-emerald-200 border-emerald-300/30'
                        : item.confidence === 'coarse'
                          ? 'bg-amber-500/15 text-amber-200 border-amber-300/30'
                          : 'bg-sky-500/15 text-sky-200 border-sky-300/30'
                    }`}
                  >
                    {reg6Enabled && item.temporalStatus
                      ? (item.temporalStatus === 'confirmed'
                        ? (t.liveCompareConfirmed || 'Confirmed')
                        : (t.liveCompareTentative || 'Tentative'))
                      : item.confidence === 'confirmed'
                        ? (t.liveCompareConfidenceConfirmed || 'Confirmed')
                        : item.confidence === 'coarse'
                          ? (t.liveCompareConfidenceCoarse || 'Coarse')
                          : (t.liveCompareConfidenceScanning || 'Scanning')}
                  </span>
                  <span className="text-[8px] text-slate-400 shrink-0">{item.keyframeId}</span>
                </button>
              ))}
              {reg6Enabled && needsUserPrompts.length > 0 && (
                <div data-testid="live-compare-needs-user" className="pt-1 border-t border-white/10 space-y-1">
                  {needsUserPrompts.slice(0, 3).map((prompt) => (
                    <div
                      key={prompt.id}
                      data-testid={`live-compare-needs-user-${prompt.id}`}
                      className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-amber-500/10 border border-amber-300/25 text-[10px] text-amber-100"
                    >
                      <span className="truncate">{prompt.label}</span>
                      <button
                        type="button"
                        onClick={() => {
                          inventoryRef.current?.dismissNeedsUserPrompt(prompt.id);
                          setNeedsUserPrompts(inventoryRef.current ? inventoryRef.current.getNeedsUserPrompts() : []);
                        }}
                        className="shrink-0 text-[9px] font-bold px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {reg6Enabled && tapStatus !== 'idle' && (
                <div data-testid="live-compare-tap-status" className="px-2 py-1 text-[10px] text-sky-200">
                  {tapStatus === 'loading'
                    ? (t.liveCompareTapIdentifying || 'Identifying…')
                    : (t.liveCompareTapIdentifyFailed || 'Could not identify that spot.')}
                </div>
              )}
            </div>
          </div>
        )}

        {offscreenArrow?.show && (
          <div
            data-testid="live-compare-offscreen-arrow"
            data-arrow-side={offscreenArrow.side || ''}
            data-arrow-label={offscreenArrow.label}
            className="absolute z-20 pointer-events-none flex items-center gap-1"
            style={{ left: offscreenArrow.x, top: offscreenArrow.y, transform: 'translate(-50%, -50%)' }}
            aria-label={`${offscreenArrow.label} off-screen`}
          >
            <span
              className="inline-flex items-center justify-center w-7 h-7 rounded-full bg-slate-950/90 border-2 shadow-lg"
              style={{
                borderColor: offscreenArrow.color,
                color: offscreenArrow.color,
                transform: `rotate(${offscreenArrow.angleRad}rad)`,
              }}
            >
              <svg viewBox="0 0 24 24" className="w-4 h-4" fill="currentColor" aria-hidden="true">
                <path d="M4 12h14l-5-5 1.4-1.4L21.8 12l-7.4 6.4L13 17l5-5H4z" />
              </svg>
            </span>
            <span
              data-testid="live-compare-offscreen-label"
              className="px-1.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-950/90 border"
              style={{ borderColor: offscreenArrow.color, color: '#f8fafc' }}
            >
              {offscreenArrow.label}
            </span>
          </div>
        )}

        {trackDebug.needsNewScan && cameraState === 'ready' && !frozen && !inventoryOpen && scanState !== 'scanning' && (
          <div
            data-testid="live-compare-new-scan-prompt"
            className="absolute left-1/2 bottom-4 -translate-x-1/2 z-30 flex items-center gap-2 bg-slate-900/92 border border-amber-300/40 px-3 py-2 rounded-xl text-[11px] font-medium shadow-lg"
          >
            <span>{t.liveCompareNewAreaPrompt || 'New area — tap Rescan to compare this shelf'}</span>
            <button
              type="button"
              id="live-compare-scan-new-area"
              onClick={() => {
                initialScanDoneRef.current = true;
                void triggerScan('manual');
              }}
              className="shrink-0 px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold"
            >
              {t.liveCompareRescan || 'Rescan'}
            </button>
          </div>
        )}

        {cameraState === 'starting' && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div className="bg-slate-900/85 px-4 py-2 rounded-xl text-xs font-semibold">
              {t.liveCompareCameraStarting || 'Starting camera…'}
            </div>
          </div>
        )}
        {cameraState === 'unsupported' && (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center">
            <div className="max-w-xs space-y-2">
              <p className="text-sm font-semibold">{t.liveCompareCameraUnsupported || 'Camera is not available in this browser.'}</p>
              <p className="text-xs text-slate-300">{t.liveCompareTapHint || 'Tap a box for full analysis'}</p>
            </div>
          </div>
        )}
        {cameraState === 'error' && (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center">
            <div className="max-w-xs space-y-3">
              <p className="text-sm font-semibold" data-testid="live-compare-camera-error">
                {cameraError || t.liveCompareCameraDenied || 'Camera permission was denied.'}
              </p>
              <button
                type="button"
                onClick={() => openPhotoCompare()}
                className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-sm font-bold"
              >
                {t.liveComparePhotoCompare || 'Photo Compare'}
              </button>
            </div>
          </div>
        )}

        {manifest && manifest.items.length === 0 && scanState === 'ready' && (
          <div className="absolute left-1/2 bottom-4 -translate-x-1/2 bg-slate-900/85 px-4 py-2 rounded-xl text-xs font-medium pointer-events-none">
            {t.liveCompareNoItems || 'No food items found yet. Point at a menu or shelf.'}
          </div>
        )}

        {selectedItem && (
          <div
            data-testid="live-compare-item-sheet"
            className="absolute left-0 right-0 bottom-0 bg-slate-900/96 border-t border-white/10 rounded-t-2xl p-4 space-y-3 max-h-[62%] overflow-y-auto"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span
                    className="inline-flex items-center justify-center min-w-6 h-6 px-1.5 rounded-full text-[11px] font-bold text-slate-950"
                    style={{ background: levelColor(selectedItem.level) }}
                  >
                    {selectedItem.rank ? `#${selectedItem.rank}` : '#'}
                  </span>
                  <h3 className="text-sm font-bold truncate">{selectedItem.label}</h3>
                  {selectedItem.recommended && (
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300">
                      {t.liveCompareRecommended || 'Recommended'}
                    </span>
                  )}
                </div>
                <p className="text-[11px] mt-1" style={{ color: levelColor(selectedItem.level) }}>
                  {t[levelLabelKey(selectedItem.level)] || selectedItem.level}
                </p>
              </div>
              <button
                type="button"
                aria-label={t.liveCompareCloseItem || 'Close item details'}
                onClick={() => setSelectedId(null)}
                className="p-2 rounded-full bg-white/10 hover:bg-white/20 shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {selectedItem.short_reason && (
              <p className="text-xs text-slate-200 leading-relaxed">{selectedItem.short_reason}</p>
            )}

            {selectedItem.approxNutrients && (
              <div className="grid grid-cols-2 gap-1.5" data-testid="live-compare-nutrients">
                {nutrientLabels(t)
                  .filter(([key]) => Number.isFinite(selectedItem.approxNutrients?.[key]))
                  .map(([key, label]) => (
                    <div key={key} className="flex items-center justify-between bg-white/5 rounded-lg px-2 py-1 text-[11px]">
                      <span className="text-slate-300">{label}</span>
                      <span className="font-semibold">
                        {Math.round(selectedItem.approxNutrients?.[key] ?? 0)}
                        {key === 'calories' ? ' kcal' : key === 'sodium' || key === 'potassium' ? ' mg' : ' g'}
                      </span>
                    </div>
                  ))}
              </div>
            )}

            <div
              data-testid="live-compare-item-actions"
              className="sticky bottom-0 -mx-4 -mb-4 flex items-center gap-2 border-t border-white/10 bg-slate-900 px-4 py-3"
            >
              <button
                type="button"
                id="live-compare-full-analysis"
                data-testid="live-compare-full-analysis"
                onClick={handleFullAnalysis}
                className="flex-1 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-sm font-bold"
              >
                {t.liveCompareFullAnalysis || 'Full analysis'}
              </button>
              <button
                type="button"
                onClick={() => openPhotoCompare(selectedItem.label)}
                className="px-3 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold"
              >
                {t.liveComparePhotoCompare || 'Photo Compare'}
              </button>
            </div>
          </div>
        )}

        {debugOpen && (
          <div
            data-testid="live-compare-debug-drawer"
            className="absolute right-2 top-2 bottom-2 z-40 w-[min(92%,22rem)] rounded-2xl bg-slate-950/96 border border-white/15 shadow-2xl flex flex-col overflow-hidden"
          >
            <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-white/10">
              <span className="text-[11px] font-bold inline-flex items-center gap-1.5 min-w-0">
                <Bug className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
                <span className="truncate">{t.liveCompareDebugTitle || 'Live debug trace'}</span>
              </span>
              <div className="flex items-center gap-1 shrink-0 flex-wrap justify-end">
                <button
                  type="button"
                  data-testid="live-compare-debug-sync-now"
                  onClick={() => { void syncDebugTraceRef.current({}); }}
                  className="inline-flex items-center gap-1 px-1.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 text-[9px] font-bold"
                >
                  <RefreshCw className={`w-3 h-3 ${debugSyncStatus.state === 'syncing' ? 'animate-spin' : ''}`} />
                  {t.liveCompareDebugSyncNow || 'Sync Now'}
                </button>
                <button
                  type="button"
                  data-testid="live-compare-debug-copy"
                  onClick={() => { void handleCopyDebug(); }}
                  className="inline-flex items-center gap-1 px-1.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[9px] font-bold"
                >
                  {debugCopied ? <Check className="w-3 h-3 text-emerald-300" /> : <Copy className="w-3 h-3" />}
                  {debugCopied
                    ? (t.liveCompareDebugCopied || 'Copied')
                    : (t.liveCompareDebugCopy || 'Copy JSON')}
                </button>
                <button
                  type="button"
                  data-testid="live-compare-debug-download"
                  onClick={handleDownloadDebug}
                  className="inline-flex items-center gap-1 px-1.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[9px] font-bold"
                >
                  <Download className="w-3 h-3" />
                  {t.liveCompareDebugDownload || 'Download JSON'}
                </button>
                <button
                  type="button"
                  data-testid="live-compare-debug-clear"
                  onClick={handleClearDebug}
                  aria-label={t.liveCompareDebugClear || 'Clear'}
                  title={t.liveCompareDebugClear || 'Clear'}
                  className="p-1 rounded-lg bg-white/5 hover:bg-white/15 text-slate-300"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() => setDebugOpen(false)}
                  aria-label={t.liveCompareDebugClose || 'Close debug'}
                  className="p-1 rounded-lg bg-white/5 hover:bg-white/15 text-slate-300"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            </div>
            <div data-testid="live-compare-debug-summary" className="px-3 py-2 border-b border-white/10 space-y-1 text-[10px]">
              <div
                data-testid="live-compare-debug-session"
                data-session-id={debugSessionId}
                title={debugSessionId}
                className="flex items-start justify-between gap-2"
              >
                <span className="text-slate-400 shrink-0 max-w-[48%]">{t.liveCompareDebugSession || 'Session'}</span>
                <span className="font-mono font-semibold text-slate-100 text-right break-all min-w-0">{debugSessionShort}</span>
              </div>
              <div
                data-testid="live-compare-debug-sync-status"
                data-sync-state={debugSyncStatus.state}
                data-sync-at={debugSyncStatus.at ?? ''}
                className="flex items-start justify-between gap-2"
              >
                <span className="text-slate-400 shrink-0 max-w-[48%]">{t.liveCompareDebugSyncStatus || 'Auto-sync'}</span>
                <span className="font-semibold text-slate-100 text-right break-words min-w-0">{debugSyncLabel}</span>
              </div>
              {debugSummaryRows.map(([label, value]) => (
                <div key={label} className="flex items-start justify-between gap-2">
                  <span className="text-slate-400 shrink-0 max-w-[48%]">{label}</span>
                  <span className="font-semibold text-slate-100 text-right break-words min-w-0">{value}</span>
                </div>
              ))}
            </div>
            <div className="px-3 pt-2 pb-1 text-[9px] font-bold uppercase tracking-wide text-slate-400">
              {t.liveCompareDebugEvents || 'Recent events'} ({debugEvents.length})
            </div>
            <div
              data-testid="live-compare-debug-events"
              className="flex-1 overflow-y-auto px-3 pb-2 space-y-1 font-mono text-[9px] leading-relaxed text-slate-300"
            >
              {debugEvents.length === 0 ? (
                <span className="text-slate-500">{t.liveCompareDebugEmpty || 'No debug events yet.'}</span>
              ) : (
                debugEvents.slice().reverse().map((ev) => (
                  <div
                    key={`${ev.seq}-${ev.t}`}
                    data-testid={`live-compare-debug-event-${ev.seq}`}
                    className="break-words"
                  >
                    {formatLiveDebugEvent(ev)}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
          </>
        )}
      </div>

      {!reg6Enabled && (
      <footer key="lc-footer" className="shrink-0 bg-slate-900/95 border-t border-white/10 px-3 py-2.5 space-y-1.5">
        {voiceCaption && (
          <div className="text-[11px] text-indigo-200 truncate" data-testid="live-compare-caption">
            {voiceCaption}
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <span
            data-testid="live-compare-scan-status"
            className={`text-[11px] min-w-0 truncate ${scanState === 'error' ? 'text-rose-300' : 'text-slate-300'}`}
            title={scanText}
          >
            {scanText}
          </span>
          <span className="flex-1" />
          <span
            data-testid="live-compare-track-status"
            className="hidden"
            aria-hidden="true"
          >
            {trackDebug.visible ? 'tracked' : 'untracked'} {trackDebug.confidence.toFixed(2)}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            id="live-compare-rescan"
            onClick={() => {
              initialScanDoneRef.current = true;
              void triggerScan('manual');
            }}
            disabled={scanState === 'scanning' || cameraState !== 'ready'}
            className="flex-1 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 disabled:opacity-40 text-xs font-bold inline-flex items-center justify-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${scanState === 'scanning' ? 'animate-spin' : ''}`} />
            {t.liveCompareRescan || 'Rescan'}
          </button>
          <button
            type="button"
            id="live-compare-freeze"
            onClick={toggleFreeze}
            className={`flex-1 py-2.5 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-1.5 ${
              frozen ? 'bg-sky-600 hover:bg-sky-500' : 'bg-emerald-600 hover:bg-emerald-500'
            }`}
          >
            {frozen ? <Sun className="w-3.5 h-3.5" /> : <Snowflake className="w-3.5 h-3.5" />}
            {freezeButtonText}
          </button>
          <button
            type="button"
            id="live-compare-photo-compare"
            onClick={() => openPhotoCompare()}
            className="flex-1 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold"
          >
            {t.liveComparePhotoCompare || 'Photo Compare'}
          </button>
        </div>
        {frozen && (
          <div
            data-testid="live-compare-frozen-fallback"
            className="flex items-center justify-between gap-2 rounded-xl bg-sky-500/10 border border-sky-400/30 px-2.5 py-1.5"
          >
            <p className="text-[10px] text-sky-200" data-testid="live-compare-frozen-hint">
              {t.liveCompareFrozenHint || 'Frame frozen. Use Photo Compare for fallback analysis.'}
            </p>
            <button
              type="button"
              id="live-compare-frozen-photo-compare"
              data-testid="live-compare-frozen-photo-compare"
              onClick={() => openPhotoCompare(selectedItem?.label)}
              className="shrink-0 px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-[10px] font-bold"
            >
              {t.liveComparePhotoCompare || 'Photo Compare'}
            </button>
          </div>
        )}
        {sharp && scanState !== 'scanning' && !frozen && (
          <p className="text-[10px] text-emerald-300/90">{t.liveCompareCameraLive || 'Camera live'}</p>
        )}

        {manifest && manifest.items.length > 0 && (
          <div className="flex gap-1.5 overflow-x-auto pt-1" data-testid="live-compare-item-list">
            {displayBoxes.map((b) => (
              <button
                key={b.id}
                type="button"
                data-testid={`live-compare-item-${b.id}`}
                data-highlighted={b.highlighted ? 'true' : 'false'}
                onClick={() => {
                  setSelectedId(b.id);
                  setHighlightedIds([b.id]);
                  highlightedRef.current = [b.id];
                  const target = inventoryRef.current?.findItem(activeKeyframeIdRef.current, b.id);
                  if (target) {
                    targetItemIdRef.current = target.itemId;
                    setTargetItemId(target.itemId);
                  }
                }}
                className={`shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10px] font-semibold border ${
                  b.highlighted ? 'ring-2 ring-white/70' : ''
                } ${b.recommended ? 'border-emerald-400/70' : 'border-white/15'} bg-white/5`}
              >
                <span
                  className="inline-block w-2 h-2 rounded-full"
                  style={{ background: levelColor(b.level) }}
                />
                {b.rank ? `#${b.rank} ` : ''}
                {b.label}
              </button>
            ))}
          </div>
        )}
      </footer>
      )}
    </div>
  );
}
