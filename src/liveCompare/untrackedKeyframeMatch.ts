/**
 * #998 PR C — Untracked frame-to-last-keyframe image matching.
 *
 * When ORB tracking is momentarily lost on a close-up table scene (parallax
 * breaks pure rotation / worldDir matching), match the new grayscale capture
 * directly against the last saved keyframe image BEFORE falling back to
 * direction-based matching. Never alters live ORB tracker lock thresholds.
 *
 * Two stages (both gated by a box-interior correlation check so shared wall,
 * shelf, and metal-lid geometry cannot false-match adjacent jar rows):
 *   1. ORB 2D translation shift consensus (>= 6 descriptor matches within 0.04 norm spread).
 *   2. Coarse-to-fine 48x36 mean-subtracted NCC translation search over +/-25% shift
 *      (accepted only when peak NCC >= 0.65 and distinct from the second peak).
 */

import { extractOrbFeatures, matchDescriptors, prepareGray } from './trackerWorker.js';

export interface SavedKeyframeItemBox {
  itemId: string;
  box_2d: [number, number, number, number];
}

export interface UntrackedKeyframeMatchResult {
  matched: boolean;
  method: 'orb_shift' | 'ncc_shift' | 'none';
  score: number;
  dx: number;
  dy: number;
  inliers: number;
  interiorNcc?: number;
  projectedBoxesByItemId: Record<string, [number, number, number, number]>;
}

const NCC_W = 48;
const NCC_H = 36;
const INTERIOR_W = 64;
const INTERIOR_H = 48;
const MAX_SHIFT_FRAC = 0.25;
const MIN_NCC_SCORE = 0.65;
const MIN_INTERIOR_NCC_AVG = 0.58;
const MIN_INTERIOR_NCC_BOX = 0.35;
const MIN_ORB_INLIERS = 6;
const ORB_SPREAD_NORM = 0.04;

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function downsampleGray(gray: Uint8Array, srcW: number, srcH: number, dstW: number, dstH: number): Float32Array {
  const out = new Float32Array(dstW * dstH);
  for (let y = 0; y < dstH; y += 1) {
    const sy0 = Math.floor((y * srcH) / dstH);
    const sy1 = Math.max(sy0 + 1, Math.floor(((y + 1) * srcH) / dstH));
    for (let x = 0; x < dstW; x += 1) {
      const sx0 = Math.floor((x * srcW) / dstW);
      const sx1 = Math.max(sx0 + 1, Math.floor(((x + 1) * srcW) / dstW));
      let sum = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1 && sy < srcH; sy += 1) {
        const row = sy * srcW;
        for (let sx = sx0; sx < sx1 && sx < srcW; sx += 1) {
          sum += gray[row + sx];
          count += 1;
        }
      }
      out[y * dstW + x] = count > 0 ? sum / count : 0;
    }
  }
  return out;
}

function nccAtShift(a: Float32Array, b: Float32Array, w: number, h: number, dx: number, dy: number): number {
  const x0 = Math.max(0, dx);
  const x1 = Math.min(w, w + dx);
  const y0 = Math.max(0, dy);
  const y1 = Math.min(h, h + dy);
  const ow = x1 - x0;
  const oh = y1 - y0;
  if (ow < w * 0.5 || oh < h * 0.5) return -1;

  let sumA = 0;
  let sumB = 0;
  let n = 0;
  for (let y = y0; y < y1; y += 1) {
    const ra = (y - dy) * w;
    const rb = y * w;
    for (let x = x0; x < x1; x += 1) {
      sumA += a[ra + (x - dx)];
      sumB += b[rb + x];
      n += 1;
    }
  }
  if (n < 16) return -1;
  const meanA = sumA / n;
  const meanB = sumB / n;

  let num = 0;
  let varA = 0;
  let varB = 0;
  for (let y = y0; y < y1; y += 1) {
    const ra = (y - dy) * w;
    const rb = y * w;
    for (let x = x0; x < x1; x += 1) {
      const da = a[ra + (x - dx)] - meanA;
      const db = b[rb + x] - meanB;
      num += da * db;
      varA += da * da;
      varB += db * db;
    }
  }
  // Reject flat/blank frames with virtually zero variance (walls/tables).
  if (varA / n < 25 || varB / n < 25) return -1;
  const denom = Math.sqrt(varA * varB);
  return denom > 0 ? num / denom : -1;
}

/**
 * Verify that the *interior contents* of each item box actually match after
 * applying the candidate shift `(dxNorm, dyNorm)`. Insets the box edges so
 * shared shelf edges, lids, and jar outlines cannot mask swapped contents.
 */
function checkBoxInteriorCorrelation(
  prevGray: Uint8Array,
  prevW: number,
  prevH: number,
  curGray: Uint8Array,
  curW: number,
  curH: number,
  items: SavedKeyframeItemBox[],
  dxNorm: number,
  dyNorm: number,
): { ok: boolean; avgNcc: number; minNcc: number; checkedBoxes: number } {
  const prevSmall = downsampleGray(prevGray, prevW, prevH, INTERIOR_W, INTERIOR_H);
  const curSmall = downsampleGray(curGray, curW, curH, INTERIOR_W, INTERIOR_H);
  const dxPx = Math.round(dxNorm * INTERIOR_W);
  const dyPx = Math.round(dyNorm * INTERIOR_H);

  const scores: number[] = [];
  for (const it of items) {
    const [by0, bx0, by1, bx1] = it.box_2d;
    const bh = by1 - by0;
    const bw = bx1 - bx0;
    if (bh < 40 || bw < 40) continue;
    // Inset past rims/lids so we correlate what's inside the container/dish.
    const iy0 = by0 + bh * 0.16;
    const iy1 = by1 - bh * 0.10;
    const ix0 = bx0 + bw * 0.12;
    const ix1 = bx1 - bw * 0.12;

    const x0 = Math.max(0, Math.floor((ix0 / 1000) * INTERIOR_W));
    const x1 = Math.min(INTERIOR_W, Math.ceil((ix1 / 1000) * INTERIOR_W));
    const y0 = Math.max(0, Math.floor((iy0 / 1000) * INTERIOR_H));
    const y1 = Math.min(INTERIOR_H, Math.ceil((iy1 / 1000) * INTERIOR_H));

    let sumA = 0;
    let sumB = 0;
    let n = 0;
    for (let y = y0; y < y1; y += 1) {
      const cy = y + dyPx;
      if (cy < 0 || cy >= INTERIOR_H) continue;
      for (let x = x0; x < x1; x += 1) {
        const cx = x + dxPx;
        if (cx < 0 || cx >= INTERIOR_W) continue;
        sumA += prevSmall[y * INTERIOR_W + x];
        sumB += curSmall[cy * INTERIOR_W + cx];
        n += 1;
      }
    }
    if (n < 12) continue;
    const meanA = sumA / n;
    const meanB = sumB / n;
    let num = 0;
    let varA = 0;
    let varB = 0;
    for (let y = y0; y < y1; y += 1) {
      const cy = y + dyPx;
      if (cy < 0 || cy >= INTERIOR_H) continue;
      for (let x = x0; x < x1; x += 1) {
        const cx = x + dxPx;
        if (cx < 0 || cx >= INTERIOR_W) continue;
        const da = prevSmall[y * INTERIOR_W + x] - meanA;
        const db = curSmall[cy * INTERIOR_W + cx] - meanB;
        num += da * db;
        varA += da * da;
        varB += db * db;
      }
    }
    if (varA / n < 16 || varB / n < 16) continue;
    const denom = Math.sqrt(varA * varB);
    if (denom > 0) scores.push(num / denom);
  }

  if (scores.length === 0) {
    return { ok: false, avgNcc: -1, minNcc: -1, checkedBoxes: 0 };
  }
  const avgNcc = scores.reduce((a, b) => a + b, 0) / scores.length;
  const minNcc = Math.min(...scores);
  const ok = avgNcc >= MIN_INTERIOR_NCC_AVG && minNcc >= MIN_INTERIOR_NCC_BOX;
  return {
    ok,
    avgNcc: Math.round(avgNcc * 1000) / 1000,
    minNcc: Math.round(minNcc * 1000) / 1000,
    checkedBoxes: scores.length,
  };
}

function projectItemsByNormalizedShift(
  items: SavedKeyframeItemBox[],
  dxNorm: number,
  dyNorm: number,
): Record<string, [number, number, number, number]> {
  const out: Record<string, [number, number, number, number]> = {};
  const dx1000 = dxNorm * 1000;
  const dy1000 = dyNorm * 1000;
  for (const it of items) {
    const [y0, x0, y1, x1] = it.box_2d;
    const origArea = Math.max(0, y1 - y0) * Math.max(0, x1 - x0);
    if (origArea <= 0) continue;
    const ny0 = Math.max(0, Math.min(1000, y0 + dy1000));
    const nx0 = Math.max(0, Math.min(1000, x0 + dx1000));
    const ny1 = Math.max(0, Math.min(1000, y1 + dy1000));
    const nx1 = Math.max(0, Math.min(1000, x1 + dx1000));
    const newArea = Math.max(0, ny1 - ny0) * Math.max(0, nx1 - nx0);
    if (newArea / origArea < 0.3) continue;
    out[it.itemId] = [Math.round(ny0), Math.round(nx0), Math.round(ny1), Math.round(nx1)];
  }
  return out;
}

export function matchUntrackedFrameToKeyframe(args: {
  prevGray: Uint8Array;
  prevWidth: number;
  prevHeight: number;
  prevItems: SavedKeyframeItemBox[];
  curGray: Uint8Array;
  curWidth: number;
  curHeight: number;
}): UntrackedKeyframeMatchResult {
  const miss: UntrackedKeyframeMatchResult = {
    matched: false,
    method: 'none',
    score: 0,
    dx: 0,
    dy: 0,
    inliers: 0,
    projectedBoxesByItemId: {},
  };
  if (
    !args.prevGray?.length
    || !args.curGray?.length
    || args.prevWidth < 16
    || args.prevHeight < 16
    || args.curWidth < 16
    || args.curHeight < 16
    || !args.prevItems?.length
  ) {
    return miss;
  }

  // Stage 1: ORB 2D shift consensus (fast and crisp when texture exists).
  try {
    const pPrep = prepareGray(args.prevGray, args.prevWidth, args.prevHeight, 320);
    const cPrep = prepareGray(args.curGray, args.curWidth, args.curHeight, 320);
    const prevFeat = extractOrbFeatures(pPrep.data, pPrep.width, pPrep.height, { maxLongEdge: 320 });
    const curFeat = extractOrbFeatures(cPrep.data, cPrep.width, cPrep.height, { maxLongEdge: 320 });
    if (prevFeat.keypoints.length >= MIN_ORB_INLIERS && curFeat.keypoints.length >= MIN_ORB_INLIERS) {
      const matches = matchDescriptors(prevFeat, curFeat);
      if (matches.length >= MIN_ORB_INLIERS) {
        const dxs: number[] = [];
        const dys: number[] = [];
        for (const m of matches) {
          const kpA = prevFeat.keypoints[m.refIndex];
          const kpB = curFeat.keypoints[m.curIndex];
          if (!kpA || !kpB) continue;
          dxs.push(kpB.x / curFeat.width - kpA.x / prevFeat.width);
          dys.push(kpB.y / curFeat.height - kpA.y / prevFeat.height);
        }
        if (dxs.length >= MIN_ORB_INLIERS) {
          const mdx = median(dxs);
          const mdy = median(dys);
          if (Math.abs(mdx) <= MAX_SHIFT_FRAC && Math.abs(mdy) <= MAX_SHIFT_FRAC) {
            let inliers = 0;
            let sumX = 0;
            let sumY = 0;
            for (let i = 0; i < dxs.length; i += 1) {
              if (Math.hypot(dxs[i] - mdx, dys[i] - mdy) <= ORB_SPREAD_NORM) {
                inliers += 1;
                sumX += dxs[i];
                sumY += dys[i];
              }
            }
            if (inliers >= MIN_ORB_INLIERS) {
              const dx = sumX / inliers;
              const dy = sumY / inliers;
              const interior = checkBoxInteriorCorrelation(
                args.prevGray, args.prevWidth, args.prevHeight,
                args.curGray, args.curWidth, args.curHeight,
                args.prevItems, dx, dy,
              );
              if (interior.ok) {
                const projected = projectItemsByNormalizedShift(args.prevItems, dx, dy);
                if (Object.keys(projected).length > 0) {
                  return {
                    matched: true,
                    method: 'orb_shift',
                    score: Math.round((inliers / Math.max(1, dxs.length)) * 1000) / 1000,
                    dx: Math.round(dx * 1000) / 1000,
                    dy: Math.round(dy * 1000) / 1000,
                    inliers,
                    interiorNcc: interior.avgNcc,
                    projectedBoxesByItemId: projected,
                  };
                }
              }
            }
          }
        }
      }
    }
  } catch {
    /* fall through to NCC */
  }

  // Stage 2: Coarse-to-fine 48x36 mean-subtracted NCC (handles blurry close-up bowls).
  const prevSmall = downsampleGray(args.prevGray, args.prevWidth, args.prevHeight, NCC_W, NCC_H);
  const curSmall = downsampleGray(args.curGray, args.curWidth, args.curHeight, NCC_W, NCC_H);
  const maxDx = Math.round(NCC_W * MAX_SHIFT_FRAC);
  const maxDy = Math.round(NCC_H * MAX_SHIFT_FRAC);

  let bestScore = -1;
  let bestDx = 0;
  let bestDy = 0;
  for (let dy = -maxDy; dy <= maxDy; dy += 2) {
    for (let dx = -maxDx; dx <= maxDx; dx += 2) {
      const score = nccAtShift(prevSmall, curSmall, NCC_W, NCC_H, dx, dy);
      if (score > bestScore) {
        bestScore = score;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }
  const cx = bestDx;
  const cy = bestDy;
  for (let dy = Math.max(-maxDy, cy - 2); dy <= Math.min(maxDy, cy + 2); dy += 1) {
    for (let dx = Math.max(-maxDx, cx - 2); dx <= Math.min(maxDx, cx + 2); dx += 1) {
      const score = nccAtShift(prevSmall, curSmall, NCC_W, NCC_H, dx, dy);
      if (score > bestScore) {
        bestScore = score;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  if (bestScore < MIN_NCC_SCORE) return miss;

  let secondPeak = -1;
  for (let dy = -maxDy; dy <= maxDy; dy += 2) {
    for (let dx = -maxDx; dx <= maxDx; dx += 2) {
      if (Math.abs(dx - bestDx) <= 3 && Math.abs(dy - bestDy) <= 3) continue;
      const score = nccAtShift(prevSmall, curSmall, NCC_W, NCC_H, dx, dy);
      if (score > secondPeak) secondPeak = score;
    }
  }
  if (secondPeak >= 0 && bestScore - secondPeak < 0.04) return miss;

  const dxNorm = bestDx / NCC_W;
  const dyNorm = bestDy / NCC_H;
  const interior = checkBoxInteriorCorrelation(
    args.prevGray, args.prevWidth, args.prevHeight,
    args.curGray, args.curWidth, args.curHeight,
    args.prevItems, dxNorm, dyNorm,
  );
  if (!interior.ok) {
    return { ...miss, interiorNcc: interior.avgNcc };
  }

  const projected = projectItemsByNormalizedShift(args.prevItems, dxNorm, dyNorm);
  if (Object.keys(projected).length === 0) return miss;

  return {
    matched: true,
    method: 'ncc_shift',
    score: Math.round(bestScore * 1000) / 1000,
    dx: Math.round(dxNorm * 1000) / 1000,
    dy: Math.round(dyNorm * 1000) / 1000,
    inliers: 0,
    interiorNcc: interior.avgNcc,
    projectedBoxesByItemId: projected,
  };
}
