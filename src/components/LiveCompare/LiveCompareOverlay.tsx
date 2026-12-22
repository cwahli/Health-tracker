import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Camera, List, Mic, MicOff, RefreshCw, Snowflake, Sun, X } from 'lucide-react';
import { translations } from '../../utils/translations';
import {
  GeminiLiveAudioClient,
  isLiveVoiceSupported,
  type LiveAudioClientEvents,
  type LiveToolCall,
} from '../../services/geminiLiveAudioClient';
import { evaluateSharpFrame } from '../../liveCompare/sharpFrameGate';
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
  computeOffscreenEdgeArrow,
  drawLiveCompareOverlay,
  hitTestOverlayBoxes,
  levelColor,
  levelLabelKey,
  normalizeLiveCompareManifest,
  videoBoxesToCanvasBoxes,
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
  SessionInventory,
  buildCumulativeCompareManifest,
  normalisedFrameSharpness,
  resolveInventoryHighlightTargets,
  type KeyframeInventoryRecord,
  type SessionInventoryItem,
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

interface TrackerBridge {
  addKeyframe(kf: KeyframeInput): void;
  sendFrame(gray: Uint8Array, width: number, height: number, timestampMs: number): void;
  dispose(): void;
}

function createTrackerBridge(onResult: (result: RelockFrameResult) => void): TrackerBridge {
  const refs: KeyframeInput[] = [];
  let worker: Worker | null = null;
  let direct: ((msg: RelockWorkerRequest) => RelockWorkerResponse) | null = null;
  let disposed = false;

  const getDirect = () => {
    if (!direct) direct = createRelockWorkerHandler();
    return direct;
  };

  const fallbackToDirect = () => {
    if (disposed) return;
    try { worker?.terminate(); } catch { /* ignore */ }
    worker = null;
    const handler = getDirect();
    for (const kf of refs) {
      try { handler({ type: 'addKeyframe', keyframe: kf }); } catch { /* ignore */ }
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
      refs.push(kf);
      try {
        if (worker) worker.postMessage({ type: 'addKeyframe', keyframe: kf } satisfies RelockWorkerRequest);
        else getDirect()({ type: 'addKeyframe', keyframe: kf });
      } catch {
        fallbackToDirect();
      }
    },
    sendFrame(gray: Uint8Array, width: number, height: number, timestampMs: number) {
      if (disposed) return;
      try {
        if (worker) {
          worker.postMessage(
            { type: 'frame', gray, width, height, timestampMs } satisfies RelockWorkerRequest,
            [gray.buffer],
          );
        } else {
          const res = getDirect()({ type: 'frame', gray, width, height, timestampMs });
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

/** Rolling moving-video frame keeps its sharp JPEG capture alongside gray. */
interface MovingFrameEntry extends RollingFrameEntry {
  dataUrl?: string;
}

/**
 * Stable section key for the scanned shelf: rescans of the same view share a
 * section (so they never self-ambiguate) while a different shelf section gets
 * its own key (so repeated packaging between sections is rejected).
 */
function shelfSectionKey(manifest: LiveCompareManifestData): string {
  const labels = manifest.items.map((it) => it.label.trim().toLowerCase()).sort();
  return (labels.join('|') || 'empty').slice(0, 180);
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
}: LiveCompareOverlayProps) {
  const t = translations[language || 'en'] || translations.en;

  const [cameraState, setCameraState] = useState<CameraState>('starting');
  const [cameraError, setCameraError] = useState('');
  const [scanState, setScanState] = useState<ScanState>('idle');
  const [scanError, setScanError] = useState('');
  const [manifest, setManifest] = useState<LiveCompareManifestData | null>(null);
  const [projected, setProjected] = useState<ProjectedNorm[] | null>(null);
  const [highlightedIds, setHighlightedIds] = useState<string[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [frozen, setFrozen] = useState(false);
  const [frozenFrameUrl, setFrozenFrameUrl] = useState<string | null>(null);
  const [voiceState, setVoiceState] = useState<VoiceState>(voiceEnabled ? 'connecting' : 'off');
  const [voiceCaption, setVoiceCaption] = useState('');
  const [sharp, setSharp] = useState(false);
  const [overlayBlurred, setOverlayBlurred] = useState(false);
  const [trackDebug, setTrackDebug] = useState({
    visible: false,
    confidence: 0,
    keyframeId: null as string | null,
    status: 'idle',
    section: null as string | null,
    needsNewScan: false,
    acceptedRelocks: 0,
    rejectedRelocks: 0,
    wrongRelocks: 0,
  });
  const [offscreenArrow, setOffscreenArrow] = useState<OffscreenEdgeArrow | null>(null);
  const [retryState, setRetryState] = useState<{ active: boolean; attempt: number } | null>(null);
  const [highlightLatency, setHighlightLatency] = useState<HighlightLatencySummary>({
    last: null,
    p95: null,
    count: 0,
  });
  const [inventoryItems, setInventoryItems] = useState<SessionInventoryItem[]>([]);
  const [inventoryOpen, setInventoryOpen] = useState(false);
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
  const scanCountRef = useRef(0);
  const cameraReadyRef = useRef(false);
  const initialScanDoneRef = useRef(false);
  const lastSharpAtRef = useRef(0);
  const retryTimerRef = useRef<number | null>(null);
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
  const rollingRef = useRef<RollingSharpFrameBuffer<MovingFrameEntry> | null>(null);
  if (!rollingRef.current) rollingRef.current = new RollingSharpFrameBuffer<MovingFrameEntry>(4, 400);
  const activeKeyframeIdRef = useRef<string | null>(null);
  const trackedKeyframeIdRef = useRef<string | null>(null);
  const targetItemIdRef = useRef<string | null>(null);
  const poseTrackerRef = useRef<SpatialPoseTracker | null>(null);
  if (!poseTrackerRef.current) poseTrackerRef.current = new SpatialPoseTracker();
  const inFlightScansRef = useRef(0);
  const lastScanStartedAtRef = useRef<number | null>(null);
  const needsNewScanRef = useRef(false);
  const needsNewScanSinceRef = useRef<number | null>(null);
  const trackerKeyframeCountRef = useRef(0);
  const voiceManifestSignatureRef = useRef('');
  const gyroArbiterRef = useRef<GyroCaptureArbiter | null>(null);
  if (!gyroArbiterRef.current) gyroArbiterRef.current = new GyroCaptureArbiter();
  /** Aim recorded when each keyframe was captured, for blank-wall arrows. */
  const keyframeGyroRef = useRef<Map<string, YawPitch>>(new Map());
  const lastGyroRenderedRef = useRef<YawPitch | null>(null);
  const pauseScanAllowedRef = useRef(true);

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
  manifestRef.current = manifest;
  highlightedRef.current = highlightedIds;
  projectedRef.current = projected;
  activeKeyframeIdRef.current = activeKeyframeId;
  targetItemIdRef.current = targetItemId;

  const buildDisplayBoxes = useCallback((containerW: number, containerH: number): OverlayDisplayBox[] => {
    const current = manifestRef.current;
    if (!current) return [];
    const video = videoRef.current;
    const videoW = video?.videoWidth || 16;
    const videoH = video?.videoHeight || 9;
    let normProjected = projectedRef.current;
    if (normProjected === null) {
      // Before the tracker produces its first result after a scan, show the
      // scan's normalized boxes (same frame coordinate space).
      normProjected = current.items.map((it) => {
        const b = box2dToTrackedBox(it);
        return { id: b.id, x: b.x, y: b.y, w: b.w, h: b.h, visible: true };
      });
    }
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
    if (inv) setInventoryItems(inv.list());
  }, []);

  const visibleIdsForManifest = useCallback((active: LiveCompareManifestData | null, activeKf: string | null): string[] => {
    if (!active) return [];
    const activeIds = new Set(active.items.map((it) => it.id));
    const projectedNow = projectedRef.current;
    if (projectedNow !== null && activeKf === activeKeyframeIdRef.current) {
      const visible = projectedNow
        .filter((b) => activeIds.has(b.id) && b.visible && b.x < 1 && b.y < 1 && b.x + b.w > 0 && b.y + b.h > 0)
        .map((b) => b.id);
      return visible;
    }
    return projectedNow === null ? active.items.map((it) => it.id) : [];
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
    setActiveKeyframeId(kfId);
    manifestRef.current = record.manifest;
    setManifest(record.manifest);
    // Never keep a stale keyframe's projections/selection; a tracker result
    // arriving in the same tick repopulates projections for this keyframe.
    projectedRef.current = null;
    setProjected(null);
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
    const pose = tracker.update({
      keyframeId: usable ? result.keyframeId : null,
      tracked: usable,
      relocked: !!(result.relocked || result.acceptedRelock),
      homography: result.homography,
      refWidth: dims.width || 480,
      refHeight: dims.height || 270,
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
    if (inFlightScansRef.current >= 2) return;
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
      let dataUrl: string | null = null;
      if (sharpest && sharpest.dataUrl && sharpest.dataUrl.length >= 64 && sharpest.width > 0 && sharpest.height > 0) {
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
        const scanDims = computeCaptureDimensions(vw, vh, scanLongEdgeRef.current);
        if (!scanDims) throw new Error('frame_capture_failed');
        const { width: sw, height: sh } = scanDims;
        scanCanvas.width = sw;
        scanCanvas.height = sh;
        const sctx = scanCanvas.getContext('2d');
        if (!sctx) throw new Error('canvas_unavailable');
        sctx.drawImage(video, 0, 0, sw, sh);
        dataUrl = scanCanvas.toDataURL('image/jpeg', 0.86);
      }
      if (!dataUrl || dataUrl.length < 64 || !gray) throw new Error('frame_capture_failed');

      scanCountRef.current += 1;
      kfId = `kf_${scanCountRef.current}`;
      const capturePose = poseTrackerRef.current
        ? poseTrackerRef.current.getPose()
        : { camX: 0, camY: 0 };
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
        images: [dataUrl],
        profile: profileRef.current || null,
        foodLogs: foodLogsRef.current || null,
        biomarkersNeedingImprovement: buildBiomarkersNeedingImprovementPayload(
          biomarkersRef.current,
          profileRef.current,
          biomarkerHistoryRef.current,
        ),
      };
      if (reason === 'voice') payload.userMessage = 'Refresh the comparison for the current camera view.';

      const finishCommon = () => {
        retryAttemptRef.current = 0;
        needsNewScanRef.current = false;
        needsNewScanSinceRef.current = null;
        setRetryState(null);
        setScanError('');
      };

      // Non-blocking background POST: the camera loop + tracker keep running.
      // Request NDJSON progressive streaming (Pass 1 items -> pass1_complete ->
      // background Pass 2 enrichment); JSON fallback stays byte-compatible.
      const res = await fetch(scanEndpointRef.current, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson, application/json',
        },
        body: JSON.stringify({ ...payload, stream: true }),
      });
      if (!res.ok) {
        const httpErr: any = new Error(`HTTP ${res.status}`);
        httpErr.status = res.status;
        throw httpErr;
      }
      const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
      if ((contentType.includes('ndjson') || contentType.includes('event-stream')) && res.body) {
        const releaseSlot = () => {
          if (!heldSlot) return;
          heldSlot = false;
          inFlightScansRef.current = Math.max(0, inFlightScansRef.current - 1);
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
            });
            sessionStarted = true;
          } else {
            inv?.updateManifest(kfId, nextManifest, section, scanFrameQuality);
          }
          syncInventoryState();
          const shouldActivate = shouldActivateScanResult({
            scanKeyframeId: kfId,
            activeKeyframeId: trackedKeyframeIdRef.current || activeKeyframeIdRef.current,
            scanPose: capturePose,
            currentPose: poseTrackerRef.current?.getPose() || capturePose,
            hasActiveManifest: !!manifestRef.current,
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
        const registerTrackerKeyframe = (nextManifest: LiveCompareManifestData) => {
          if (trackerRegistered) return;
          trackerRegistered = true;
          trackerRef.current?.addKeyframe({
            id: kfId,
            section: shelfSectionKey(nextManifest),
            label: nextManifest.summary
              ? nextManifest.summary.slice(0, 60)
              : `live-scan-${scanCountRef.current}`,
            gray: gray.slice(),
            width: pw,
            height: ph,
            boxes: nextManifest.items.map(box2dToTrackedBox),
          });
          trackerKeyframeCountRef.current += 1;
          needsNewScanRef.current = false;
          needsNewScanSinceRef.current = null;
        };
        const streamedItems: Pass1StreamItem[] = [];
        let pass1Seen = false;
        let pass1Manifest: LiveCompareManifestData | null = null;
        let pass2Seen = false;
        let streamError = '';
        const handleStreamEvent = (ev: LiveCompareStreamEvent) => {
          if (ev.type === 'item' && ev.item) {
            streamedItems.push(ev.item);
            if (!pass1Manifest) {
              const partial = buildCoarseManifestFromPass1Items(streamedItems);
              if (partial.items.length > 0) {
                applyProgressiveManifest(partial);
                setRefining(true);
                setScanPhase('coarse');
              }
            }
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
          } else if (ev.type === 'error') {
            streamError = ev.error || 'stream_error';
          }
        };
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let nl = buffer.indexOf('\n');
          while (nl >= 0) {
            const line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            const ev = parseStreamEventLine(line);
            if (ev) handleStreamEvent(ev);
            nl = buffer.indexOf('\n');
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          const tail = parseStreamEventLine(buffer);
          if (tail) handleStreamEvent(tail);
        }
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
        return;
      }
      const json = await res.json();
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
        });
        syncInventoryState();
      }

      // Register this scan frame as a multi-keyframe tracker reference (with
      // One-Euro smoothing). Stable manifest labels group rescans of the same
      // shelf into one section while a different shelf becomes a new section.
      trackerRef.current?.addKeyframe({
        id: kfId,
        section,
        label: next.summary ? next.summary.slice(0, 60) : `live-scan-${scanCountRef.current}`,
        gray: gray.slice(),
        width: pw,
        height: ph,
        boxes: next.items.map(box2dToTrackedBox),
      });
      trackerKeyframeCountRef.current += 1;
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
        activeKeyframeId: trackedKeyframeIdRef.current || activeKeyframeIdRef.current,
        scanPose: capturePose,
        currentPose: poseTrackerRef.current?.getPose() || capturePose,
        hasActiveManifest: !!manifestRef.current,
      });
      if (shouldActivate) {
        activateKeyframeManifest(kfId);
      }
      // Sync cumulative inventory + active visible items to the real Live guide.
      sendCompareManifest(manifestRef.current, activeKeyframeIdRef.current);
    } catch (err: any) {
      // A scan that never produced a manifest must not leave its pending
      // placeholder behind in the inventory drawer.
      if (kfId && inventoryRef.current?.removeScanningPlaceholder(kfId)) {
        syncInventoryState();
      }
      // Throttled / offline / flaky mobile network: keep the existing manifest,
      // highlights, tracked boxes and canvas; show a non-blocking retry pill
      // and retry the REST scan with backoff (or when connectivity returns).
      const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
      const decision = handleFlakyNetworkScanRetry({
        attempt: retryAttemptRef.current + 1,
        error: err,
        httpStatus: typeof err?.status === 'number' ? err.status : null,
        online,
      });
      if (decision.retry) {
        retryAttemptRef.current += 1;
        setRetryState({ active: true, attempt: retryAttemptRef.current });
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
        setScanError(formatScanErrorMessage(t, err));
      }
    } finally {
      if (heldSlot) {
        inFlightScansRef.current = Math.max(0, inFlightScansRef.current - 1);
        scanningRef.current = inFlightScansRef.current > 0;
        if (inFlightScansRef.current === 0 && manifestRef.current !== null) {
          setScanState((prev) => (prev === 'scanning' ? 'ready' : prev));
        }
      }
    }
  }, [t, activateKeyframeManifest, sendCompareManifest, syncInventoryState]);

  const triggerScanRef = useRef(triggerScan);
  triggerScanRef.current = triggerScan;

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

  // Bind the overlay lifetime: camera + tracker + voice + draw loop.
  useEffect(() => {
    if (!isOpen) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    let cancelled = false;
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
    setVoiceState(voiceEnabled ? 'connecting' : 'off');
    scanCountRef.current = 0;
    trackerKeyframeCountRef.current = 0;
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
      keyframeId: null,
      status: 'idle',
      section: null,
      needsNewScan: false,
      acceptedRelocks: 0,
      rejectedRelocks: 0,
      wrongRelocks: 0,
    });
    // Session-wide state resets for a fresh overlay session.
    inventoryRef.current = new SessionInventory();
    setInventoryItems([]);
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
      // would trigger a duplicate scan of the same held frame).
      if (
        result.needsNewScan
        && trackerKeyframeCountRef.current > 0
        && manifestRef.current !== null
      ) {
        needsNewScanRef.current = true;
        if (needsNewScanSinceRef.current === null && typeof performance !== 'undefined') {
          needsNewScanSinceRef.current = performance.now();
        }
      }
      setProjected(next);
      projectedRef.current = next;
      setTrackDebug({
        visible: !!result.visible,
        confidence: Number.isFinite(result.confidence) ? result.confidence : 0,
        keyframeId: result.keyframeId,
        status: result.status,
        section: result.section,
        needsNewScan: !!result.needsNewScan,
        acceptedRelocks: result.stats.acceptedRelocks,
        rejectedRelocks: result.stats.rejectedLowConfidence + result.stats.rejectedAmbiguous,
        wrongRelocks: wrongRelocksRef.current,
      });
      if (result.tracked && result.keyframeId) {
        sendCompareManifest(manifestRef.current, activeKeyframeIdRef.current);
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
        const last = lastGyroRenderedRef.current;
        if (!last || shiftDegrees(last, pos) >= 1.5) {
          lastGyroRenderedRef.current = { ...pos };
          setGyroPosition({ ...pos });
        }
      };
      window.addEventListener('deviceorientation', orientationHandler as EventListener);
    }

    // Voice guide (best-effort; never blocks camera or scanning).
    if (voiceEnabled && isLiveVoiceSupported()) {
      const events: LiveAudioClientEvents = {
        onReady: () => { if (!cancelled) setVoiceState('listening'); },
        onReconnecting: () => { if (!cancelled) setVoiceState('reconnecting'); },
        onClosed: () => { if (!cancelled) setVoiceState('off'); },
        onError: () => { if (!cancelled) setVoiceState('off'); },
        onStatus: (message) => { if (!cancelled && message) setVoiceCaption(message); },
        onOutputTranscription: (text) => { if (!cancelled) setVoiceCaption(text.slice(-180)); },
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
      client.connect({
        profile: profileRef.current || null,
        language: languageRef.current || profileRef.current?.language || 'en',
        voice: 'Aoede',
        page: 'food',
        authState: profileRef.current ? 'logged-in' : 'logged-out',
        mode: 'compare_live',
        compareManifest: initialCompareManifest,
      }).catch(() => {
        if (!cancelled) setVoiceState('off');
      });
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
          trackerRef.current?.sendFrame(gray, pw, ph, now);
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
        const bgDecision = evaluateBackgroundScanPolicy({
          nowMs: now,
          lastScanAtMs: lastScanStartedAtRef.current,
          inFlight: inFlightScansRef.current,
          maxInFlight: 2,
          // No sensor / no gyro trigger: 9s spacing keeps moving-video mapping
          // safely below the free-tier RPM. A gyro turn or pause may scan
          // sooner (2.5s) but still obeys all the shared gates below.
          minSpacingMs: gyroHint.suggestedSpacingMs,
          frozen: frozenRef.current,
          online: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
          enabled: autoScan && cameraReadyRef.current && initialScanDoneRef.current,
          needsNewScan: needsNewScanRef.current || gyroTrigger,
          displacementFromKeyframe: Number.isFinite(displacement) ? displacement : Number.POSITIVE_INFINITY,
          minDisplacement: 0.22,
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
          if (reason === 'gyro-pause') pauseScanAllowedRef.current = false;
          void triggerScanRef.current(reason);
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
    }
  }, []);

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
    const normProjected = projected === null
      ? manifest.items.map((it) => {
          const b = box2dToTrackedBox(it);
          return { id: b.id, x: b.x, y: b.y, w: b.w, h: b.h, visible: true };
        })
      : projected;
    return buildOverlayDisplayBoxes({
      manifest,
      projected: normProjected,
      highlightedIds,
    });
  }, [manifest, projected, highlightedIds]);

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
    const targetBox = displayBoxes.find((b) => (
      b.id === target.localId
      && target.keyframeId === activeKeyframeId
      && b.visible
      && b.x < 1 && b.y < 1 && b.x + b.w > 0 && b.y + b.h > 0
    ));
    let guidance: DirectionGuidance | null = computeTargetGuidance({
      currentPose: poseSnapshot,
      targetPose: target.pose,
      targetKeyframeId: target.keyframeId,
      activeKeyframeId,
      targetVisible: !!targetBox,
      targetLocalId: target.localId,
      targetRank: target.rank,
      targetLabel: target.label,
    });
    // Across a blank wall the scene tracker is blind, so the camera pose stops
    // moving; relative gyro yaw/pitch deltas from the current aim back to the
    // target keyframe's capture aim still tell the user which way to turn.
    if (!targetBox) {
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
  }, [inventoryItems, targetItemId, poseSnapshot, activeKeyframeId, displayBoxes, t, gyroSensor, gyroPosition]);

  if (!isOpen) return null;

  const freezeButtonText = frozen ? (t.liveCompareBackToLive || 'Back to live') : (t.liveCompareFreeze || 'Freeze & Compare');
  const voiceText = voiceState === 'listening'
    ? (t.liveCompareListening || 'Listening…')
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

  const handleFullAnalysis = () => {
    if (!selectedItem) return;
    const captured = resolveHandoffFrame();
    if (onFullAnalysisRef.current) {
      onFullAnalysisRef.current({ item: selectedItem, frozenFrameDataUrl: captured });
    } else {
      onPhotoCompareRef.current?.(captured, selectedItem.label);
    }
  };

  return (
    <div
      ref={overlayRef}
      data-testid="live-compare-overlay"
      data-camera-state={cameraState}
      data-scan-state={scanState}
      data-voice-state={voiceState}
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
      data-inventory-count={inventoryItems.length}
      data-active-keyframe={activeKeyframeId || ''}
      data-camera-pose={`${poseSnapshot.camX.toFixed(3)},${poseSnapshot.camY.toFixed(3)}`}
      data-direction-guidance={directionGuidance ? 'true' : 'false'}
      data-direction={directionGuidance?.direction || ''}
      data-direction-label={directionGuidance?.label || ''}
      data-target-item-id={targetItemId || ''}
      data-gyro-sensor={gyroSensor ? 'true' : 'false'}
      data-gyro-aim={gyroSensor && gyroPosition ? `${gyroPosition.yaw.toFixed(1)},${gyroPosition.pitch.toFixed(1)}` : ''}
      className="fixed inset-0 z-[100] flex flex-col bg-slate-950 text-white"
    >
      <header className="flex items-center justify-between gap-2 px-3 py-2 bg-slate-900/95 border-b border-white/10 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5 text-sm font-bold whitespace-nowrap">
            <Camera className="w-4 h-4 text-emerald-400" />
            {t.liveCompareTitle || 'Live Compare'}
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
        <div className="flex items-center gap-2 shrink-0">
          <span
            data-testid="live-compare-voice-status"
            className={`text-[10px] px-2 py-0.5 rounded-full ${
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
            id="live-compare-close"
            onClick={handleClose}
            aria-label={t.liveCompareClose || 'Close'}
            className="p-2 rounded-full bg-white/10 hover:bg-white/20 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      <div ref={containerRef} className="relative flex-1 min-h-0 bg-black overflow-hidden">
        <video
          ref={videoRef}
          data-testid="live-compare-video"
          autoPlay
          playsInline
          muted
          className={`absolute inset-0 w-full h-full object-contain ${frozen ? 'opacity-95' : ''}`}
        />
        {frozen && frozenFrameUrl && (
          <img
            data-testid="live-compare-frozen-frame"
            src={frozenFrameUrl}
            alt={t.liveCompareFrozen || 'Frozen'}
            className="absolute inset-0 w-full h-full object-contain pointer-events-none opacity-0"
          />
        )}
        <canvas
          ref={canvasRef}
          data-testid="live-compare-canvas"
          onPointerDown={handleCanvasTap}
          className="absolute inset-0 w-full h-full touch-none"
        />

        {scanState === 'scanning' && (
          <div
            data-testid="live-compare-mapping-pill"
            role="status"
            className="absolute left-3 top-3 z-20 pointer-events-none max-w-[58%] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-950/75 border border-white/15 text-[10px] font-medium text-slate-200 backdrop-blur"
          >
            <RefreshCw className="w-2.5 h-2.5 animate-spin shrink-0" />
            <span className="truncate">{mappingText}</span>
            <span data-testid="live-compare-scanning" className="sr-only">
              {t.liveCompareScanning || 'Scanning…'}
            </span>
          </div>
        )}
        {refining && scanState !== 'scanning' && (
          <div
            data-testid="live-compare-refining"
            role="status"
            className="absolute left-3 top-3 z-20 pointer-events-none max-w-[58%] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-950/75 border border-sky-300/30 text-[10px] font-medium text-sky-200 backdrop-blur"
          >
            <RefreshCw className="w-2.5 h-2.5 animate-spin shrink-0" />
            {t.liveCompareRefining || 'Refining details…'}
          </div>
        )}

        {directionGuidance && (
          <div
            data-testid="live-compare-direction-guidance"
            data-direction={directionGuidance.direction}
            data-target-item-id={targetItemId || ''}
            data-target-keyframe-id={directionGuidance.targetKeyframeId || ''}
            role="status"
            aria-live="polite"
            className="absolute left-1/2 top-12 -translate-x-1/2 z-30 pointer-events-none max-w-[88%] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-slate-950/90 border border-emerald-300/50 text-[11px] font-bold text-emerald-100 shadow-lg"
          >
            <span className="truncate">{directionGuidance.label}</span>
          </div>
        )}

        {inventoryItems.length > 0 && (
          <button
            type="button"
            id="live-compare-inventory-toggle"
            data-testid="live-compare-inventory-toggle"
            aria-expanded={inventoryOpen}
            onClick={() => setInventoryOpen((v) => !v)}
            className="absolute right-3 top-3 z-20 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full bg-slate-950/80 border border-white/20 text-[10px] font-bold text-slate-100 hover:bg-slate-900"
          >
            <List className="w-3 h-3" />
            {inventoryToggleText}
          </button>
        )}

        {inventoryOpen && (
          <div
            data-testid="live-compare-inventory-drawer"
            className="absolute right-2 top-12 bottom-2 z-30 w-64 max-w-[84%] rounded-2xl bg-slate-900/96 border border-white/15 shadow-2xl flex flex-col overflow-hidden"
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
                    {item.confidence === 'confirmed'
                      ? (t.liveCompareConfidenceConfirmed || 'Confirmed')
                      : item.confidence === 'coarse'
                        ? (t.liveCompareConfidenceCoarse || 'Coarse')
                        : (t.liveCompareConfidenceScanning || 'Scanning')}
                  </span>
                  <span className="text-[8px] text-slate-400 shrink-0">{item.keyframeId}</span>
                </button>
              ))}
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

        {retryState?.active && (
          <div
            data-testid="live-compare-retry-pill"
            data-retry-attempt={retryState.attempt}
            role="status"
            className="absolute left-1/2 top-3 -translate-x-1/2 z-30 pointer-events-none inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-amber-500/20 border border-amber-300/40 text-amber-100 text-[11px] font-semibold backdrop-blur"
          >
            <RefreshCw className="w-3 h-3 animate-spin" />
            {t.liveCompareReconnecting || 'Reconnecting…'}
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
      </div>

      <footer className="shrink-0 bg-slate-900/95 border-t border-white/10 px-3 py-2.5 space-y-1.5">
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
    </div>
  );
}
