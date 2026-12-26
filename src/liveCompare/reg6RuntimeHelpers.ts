/**
 * #998 — Shared pure runtime helpers for Live Compare reg_6.
 * Imported by LiveCompareOverlay.tsx, LiveCompareV10View.tsx, and
 * scripts/eval-pan-replay.mjs so replay assertions exercise exact
 * production logic with zero drift.
 */
import type { LiveCompareManifestData } from '../components/LiveCompare/liveCompareCanvas.js';

export interface KeyframeReplaceOptions {
  replaceSameSection?: boolean;
  replaceSameId?: boolean;
}

/**
 * Keyframe replacement policy used by registerTrackerKeyframe.
 * PR 1 baseline preserves current main behavior (replaceSameSection: true).
 */
export function buildReg6KeyframeReplaceOptions(allowUpdate: boolean): KeyframeReplaceOptions {
  return allowUpdate ? { replaceSameId: true } : {};
}

/**
 * Filter SessionInventory rows entering the v10 camera overlay.
 * #998 PR 3: exclude in-flight scanning placeholders so they never render or inflate counts.
 */
export function filterV10OverlayRows<T extends { confidence?: string }>(rows: T[]): T[] {
  return rows.filter((r) => r.confidence !== 'scanning');
}

/**
 * Select items counted in the v10 dock "N found" / "M out of view" badge.
 * #998 PR 3: include confirmed items only (prefer identified; fall back to confirmed unclear only if none identified).
 */
export function selectV10CountedItems<T extends { unclear: boolean; confirmed?: boolean }>(items: T[]): T[] {
  const confirmed = items.filter((i) => i.confirmed === true);
  const identified = confirmed.filter((i) => !i.unclear);
  return identified.length > 0 ? identified : confirmed;
}

/**
 * Stable section key for the scanned shelf: rescans of the same view share a
 * section (so they never self-ambiguate) while a different shelf section gets
 * its own key (so repeated packaging between sections is rejected).
 */
export function shelfSectionKey(manifest: LiveCompareManifestData): string {
  const labels = manifest.items.map((it) => it.label.trim().toLowerCase()).sort();
  return (labels.join('|') || 'empty').slice(0, 180);
}

function sectionLabelTokens(manifest: LiveCompareManifestData): Set<string> {
  const tokens = new Set<string>();
  for (const it of manifest.items || []) {
    const raw = String(it?.label || '').trim().toLowerCase();
    if (!raw) continue;
    tokens.add(raw);
    for (const word of raw.split(/[^\p{L}\p{N}]+/u)) {
      if (word.length >= 4) tokens.add(word);
    }
  }
  return tokens;
}

/**
 * Reuse an existing tracker section key when a new scan captures the same
 * scene/pose (or nearby pose with overlapping food labels), preventing
 * competing copies of the same shelf from triggering ambiguous_scene_relock_rejected.
 */
export function resolveShelfSectionKey(args: {
  manifest: LiveCompareManifestData;
  capturePose: { camX: number; camY: number };
  existingRecords: Array<{
    section: string;
    pose: { camX: number; camY: number };
    manifest: LiveCompareManifestData;
  }>;
}): string {
  const base = shelfSectionKey(args.manifest);
  const incomingTokens = sectionLabelTokens(args.manifest);
  let bestSection: string | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const rec of args.existingRecords || []) {
    const recSection = String(rec?.section || '').trim();
    if (!recSection) continue;
    const dx = (Number(rec.pose?.camX) || 0) - (Number(args.capturePose?.camX) || 0);
    const dy = (Number(rec.pose?.camY) || 0) - (Number(args.capturePose?.camY) || 0);
    const dist = Math.hypot(dx, dy);
    const samePose = dist <= 0.35;
    let labelOverlap = false;
    if (!samePose && dist <= 0.60 && incomingTokens.size > 0) {
      const recTokens = sectionLabelTokens(rec.manifest);
      for (const tok of incomingTokens) {
        if (recTokens.has(tok)) {
          labelOverlap = true;
          break;
        }
      }
    }
    if ((samePose || labelOverlap) && dist < bestDist) {
      bestDist = dist;
      bestSection = recSection;
    }
  }
  return bestSection || base;
}

/**
 * #998 PR 4: Decide whether an in-flight automatic background scan has been
 * made stale by the user panning away and settling on a new direction.
 * Never cancels manual or initial scans.
 */
export function shouldCancelStalePanScan(args: {
  reason: string;
  captureAim: { yaw: number; pitch: number } | null;
  currentAim: { yaw: number; pitch: number } | null;
  nowMs: number;
  pannedAwaySinceMs: number | null;
  abortAngleDeg?: number;
  settleMs?: number;
}): { cancel: boolean; pannedAwaySinceMs: number | null; angleDeg: number } {
  const reason = String(args.reason || '');
  if (reason === 'manual' || reason === 'initial' || reason === 'initial-sharp' || reason === 'voice') {
    return { cancel: false, pannedAwaySinceMs: null, angleDeg: 0 };
  }
  if (!args.captureAim || !args.currentAim) {
    return { cancel: false, pannedAwaySinceMs: null, angleDeg: 0 };
  }
  const dyaw = ((args.currentAim.yaw - args.captureAim.yaw + 540) % 360) - 180;
  const dpitch = args.currentAim.pitch - args.captureAim.pitch;
  const angleDeg = Math.hypot(dyaw, dpitch);
  const abortAngleDeg = Math.max(15, Number(args.abortAngleDeg) || 35);
  const settleMs = Math.max(100, Number(args.settleMs) || 800);
  if (angleDeg < abortAngleDeg) {
    return { cancel: false, pannedAwaySinceMs: null, angleDeg };
  }
  const since = args.pannedAwaySinceMs !== null ? args.pannedAwaySinceMs : args.nowMs;
  return {
    cancel: args.nowMs - since >= settleMs,
    pannedAwaySinceMs: since,
    angleDeg,
  };
}
