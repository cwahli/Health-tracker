/**
 * #998 PR 1 — Pure assertion and anchor-geometry helpers for the multi-scene
 * pan replay gate (scripts/eval-pan-replay.mjs).
 */
import { angularDistanceDeg, canonicalLabelText, labelsMatchSemanticUnicode } from './sessionInventory.js';

export interface PanAnchorSpec {
  id: string;
  labelPattern: RegExp;
  /** Expected box center range in normalized [0..1] video coordinates. */
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export interface PanDistractorSpec {
  id: string;
  /** Strict interior rect [xMin, yMin, xMax, yMax] of a non-food distractor. */
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  /** Only flag if the box is mostly inside this distractor (not a wide background jar). */
  maxArea?: number;
}

export interface PanVisibleItemBox {
  itemId: string;
  label: string;
  inView: boolean;
  /** Normalized [0..1] box in video space. */
  videoBox: { x: number; y: number; w: number; h: number } | null;
}

/**
 * Scene A physical anchors verified from PXL_20261226_004111473_19MB.mp4
 * frames t=0.5s (frame_02), t=9.5s (frame_20), t=21.5s (frame_44).
 */
export const SCENE_A_ANCHORS: PanAnchorSpec[] = [
  {
    id: 'chickpeas',
    labelPattern: /chick\s*pea|pois\s*chiche|soy\s*bean|soja|dried\s*bean|yellow\s*bean|bean|pea/i,
    xMin: 0.0,
    xMax: 0.34,
    yMin: 0.28,
    yMax: 0.85,
  },
  {
    id: 'spaghetti',
    labelPattern: /spaghetti|pasta|linguine|fettuccine|noodle|p[aâ]tes/i,
    xMin: 0.22,
    xMax: 0.70,
    yMin: 0.20,
    yMax: 0.85,
  },
  {
    id: 'star_anise_spices',
    labelPattern: /star\s*anise|anise|anis|badiane|spice|clove|peel|dried\s*mushroom|mushroom|mushroom|bark|herb|tangerine|citrus|orange\s*peel|chenpi|tea/i,
    xMin: 0.58,
    xMax: 1.0,
    yMin: 0.22,
    yMax: 0.75,
  },
  {
    id: 'st_hubert',
    labelPattern: /st\.?\s*hubert|hubert|margarine|spread|butter|tub/i,
    xMin: 0.58,
    xMax: 1.0,
    yMin: 0.62,
    yMax: 1.0,
  },
];

/** Strict isolated non-food distractor in Scene A (ping-pong paddle cleaner bottle). */
export const SCENE_A_DISTRACTORS: PanDistractorSpec[] = [
  {
    id: 'ping_pong_cleaner',
    xMin: 0.46,
    xMax: 0.64,
    yMin: 0.58,
    yMax: 0.88,
    maxArea: 0.08,
  },
];

export function evaluateSceneAnchorBoxes(
  visibleItems: PanVisibleItemBox[],
  anchors: PanAnchorSpec[] = SCENE_A_ANCHORS,
  distractors: PanDistractorSpec[] = SCENE_A_DISTRACTORS,
): {
  matchedAnchors: string[];
  missedAnchors: string[];
  distractorHits: Array<{ distractorId: string; label: string; center: { x: number; y: number } }>;
  ok: boolean;
} {
  const inView = visibleItems.filter((it) => it.inView && it.videoBox && it.videoBox.w > 0 && it.videoBox.h > 0);
  const matchedAnchors: string[] = [];
  const missedAnchors: string[] = [];

  for (const anchor of anchors) {
    const hit = inView.some((it) => {
      const b = it.videoBox!;
      const cx = b.x + b.w / 2;
      const cy = b.y + b.h / 2;
      return (
        anchor.labelPattern.test(it.label)
        && cx >= anchor.xMin && cx <= anchor.xMax
        && cy >= anchor.yMin && cy <= anchor.yMax
      );
    });
    if (hit) matchedAnchors.push(anchor.id);
    else missedAnchors.push(anchor.id);
  }

  const distractorHits: Array<{ distractorId: string; label: string; center: { x: number; y: number } }> = [];
  for (const d of distractors) {
    for (const it of inView) {
      const b = it.videoBox!;
      const cx = b.x + b.w / 2;
      const cy = b.y + b.h / 2;
      const area = b.w * b.h;
      if (d.maxArea !== undefined && area > d.maxArea) continue;
      if (cx >= d.xMin && cx <= d.xMax && cy >= d.yMin && cy <= d.yMax) {
        distractorHits.push({ distractorId: d.id, label: it.label, center: { x: cx, y: cy } });
      }
    }
  }

  return {
    matchedAnchors,
    missedAnchors,
    distractorHits,
    ok: matchedAnchors.length >= Math.min(3, anchors.length) && distractorHits.length === 0,
  };
}

/**
 * Count duplicate confirmed items across the final session inventory.
 * Two distinct items are considered duplicates when they share the same
 * canonical semantic label AND are physically near each other (or same view).
 */
export function countInventoryDuplicates(
  items: Array<{
    itemId: string;
    label: string;
    confidence?: string;
    temporalStatus?: string;
    nutrition?: { status?: string };
    worldDir?: { yaw: number; pitch: number };
    pose?: { camX: number; camY: number };
    box_2d?: [number, number, number, number];
  }>,
): {
  duplicateCount: number;
  pairs: Array<{ a: string; b: string; labelA: string; labelB: string }>;
} {
  const confirmed = items.filter((it) =>
    it.confidence !== 'scanning'
    && (it.temporalStatus === 'confirmed' || it.confidence === 'confirmed')
    && it.nutrition?.status !== 'unclear',
  );
  const pairs: Array<{ a: string; b: string; labelA: string; labelB: string }> = [];
  const dupIds = new Set<string>();

  for (let i = 0; i < confirmed.length; i += 1) {
    for (let j = i + 1; j < confirmed.length; j += 1) {
      const a = confirmed[i];
      const b = confirmed[j];
      const sameLabel =
        labelsMatchSemanticUnicode(a.label, b.label, { minJaccard: 0.60 })
        || (canonicalLabelText(a.label) !== '' && canonicalLabelText(a.label) === canonicalLabelText(b.label));
      if (!sameLabel) continue;
      // Check physical overlap (world direction or pose distance) so two genuinely
      // different jars on opposite shelves with the same generic label are allowed.
      let near = true;
      if (a.worldDir && b.worldDir) {
        near = angularDistanceDeg(a.worldDir, b.worldDir) <= 10;
      } else if (a.pose && b.pose) {
        const dist = Math.hypot((a.pose.camX || 0) - (b.pose.camX || 0), (a.pose.camY || 0) - (b.pose.camY || 0));
        if (dist > 0.75) near = false;
      }
      if (near) {
        pairs.push({ a: a.itemId, b: b.itemId, labelA: a.label, labelB: b.label });
        dupIds.add(b.itemId);
      }
    }
  }
  return { duplicateCount: dupIds.size, pairs };
}

/** Deterministic yaw trajectory (degrees) for the 48-frame (24s, 2fps) pan video. */
export function panVideoYawForFrame(frameIndex: number): { yaw: number; pitch: number } {
  // Real timeline measured via ORB matches on PXL_20261226_004111473_19MB.mp4:
  //   0..2   (0.0..1.0s):  Scene A  (0 deg)
  //   3..8   (1.5..4.0s):  pan left 0 -> -60 deg
  //   9..11  (4.5..5.5s):  Scene B  (-60 deg)
  //  12..16  (6.0..8.0s):  pan right -60 -> 0 deg
  //  17..21  (8.5..10.5s): Scene A return 1 (0 deg)
  //  22..28  (11.0..14.0s): pan left 0 -> -65 deg
  //  29..36  (14.5..18.0s): Scene B return 1 (-65 deg)
  //  37..39  (18.5..19.5s): pan right -65 -> 0 deg
  //  40..46  (20.0..23.0s): Scene A return 2 (0 deg)
  //  47      (23.5s):       slight drift left (-15 deg)
  const pts: Array<[number, number]> = [
    [0, 8], [1, 0], [2, -23], [3, -41], [4, -46], [5, -49], [6, -54], [7, -68],
    [8, -86], [9, -94], [10, -96], [11, -82], [12, -61], [13, -52], [14, -50],
    [15, -38], [16, -14], [17, -1], [18, 2], [19, 2], [20, -6], [21, -20],
    [27, -77], [31, -112], [36, -108], [40, 0], [43, 0], [46, 0], [47, -15],
  ];
  const i = Math.max(0, Math.min(47, frameIndex));
  for (let k = 0; k < pts.length - 1; k += 1) {
    const [i0, y0] = pts[k];
    const [i1, y1] = pts[k + 1];
    if (i >= i0 && i <= i1) {
      const frac = i1 === i0 ? 0 : (i - i0) / (i1 - i0);
      return { yaw: Math.round((y0 + (y1 - y0) * frac) * 10) / 10, pitch: 0 };
    }
  }
  return { yaw: 0, pitch: 0 };
}

export function medianNumber(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}
