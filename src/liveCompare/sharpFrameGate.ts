/**
 * Contract #934 / M0b #936 — sharp-frame + stillness gating.
 *
 * Pure TS (no canvas/DOM): operates on grayscale buffers so it runs in the
 * browser capture loop, a worker, or the M0b benchmark in Node.
 */

export interface GrayFrame {
  width: number;
  height: number;
  /** one byte per pixel */
  data: Uint8Array;
  timestampMs?: number;
}

export interface SharpFrameOptions {
  /** Laplacian variance floor (default 30). */
  minLaplacianVar?: number;
  /** Mean luma window [min, max] (default [18, 245]). */
  minMeanLuma?: number;
  maxMeanLuma?: number;
  /** Optional stillness gate vs previous frame: max mean abs difference. */
  maxMeanAbsDiff?: number;
}

export interface FrameQuality {
  laplacianVar: number;
  meanLuma: number;
  meanAbsDiff: number | null;
  sharp: boolean;
  still: boolean;
  accepted: boolean;
}

/** Laplacian variance over the interior pixels (blur detector). */
export function computeLaplacianVariance(gray: GrayFrame): number {
  const { width, height, data } = gray;
  if (width < 3 || height < 3) return 0;
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const i = row + x;
      const v = data[i];
      const lap = 4 * v - data[i - width] - data[i + width] - data[i - 1] - data[i + 1];
      sum += lap;
      sumSq += lap * lap;
      n++;
    }
  }
  if (!n) return 0;
  const mean = sum / n;
  return Math.max(0, sumSq / n - mean * mean);
}

export function computeMeanLuma(gray: GrayFrame): number {
  const { data } = gray;
  if (!data.length) return 0;
  let sum = 0;
  // Sample every 2nd pixel for speed; negligible for luma mean.
  let n = 0;
  for (let i = 0; i < data.length; i += 2) {
    sum += data[i];
    n++;
  }
  return sum / Math.max(1, n);
}

/** Mean absolute difference between two same-sized grayscale frames. */
export function computeMeanAbsDiff(a: GrayFrame, b: GrayFrame): number {
  if (a.width !== b.width || a.height !== b.height || a.data.length !== b.data.length) {
    return 255;
  }
  let sum = 0;
  let n = 0;
  for (let i = 0; i < a.data.length; i += 2) {
    sum += Math.abs(a.data[i] - b.data[i]);
    n++;
  }
  return sum / Math.max(1, n);
}

export function evaluateSharpFrame(
  frame: GrayFrame,
  opts: SharpFrameOptions = {},
  previous?: GrayFrame | null,
): FrameQuality {
  const minLap = opts.minLaplacianVar ?? 30;
  const minLuma = opts.minMeanLuma ?? 18;
  const maxLuma = opts.maxMeanLuma ?? 245;
  const lap = computeLaplacianVariance(frame);
  const meanLuma = computeMeanLuma(frame);
  const diff = previous ? computeMeanAbsDiff(previous, frame) : null;
  const sharp = lap >= minLap && meanLuma >= minLuma && meanLuma <= maxLuma;
  const still = diff === null || opts.maxMeanAbsDiff === undefined || diff <= opts.maxMeanAbsDiff;
  return { laplacianVar: lap, meanLuma, meanAbsDiff: diff, sharp, still, accepted: sharp && still };
}

export interface SharpCandidate extends GrayFrame {
  [key: string]: any;
}

/**
 * Pick the sharpest frame that passes the blur/exposure/stillness gates.
 * Returns the original candidate object (so callers keep its metadata/bytes).
 * If no candidate passes the gates, returns null (caller requests another frame).
 */
export function selectSharpestFrame<T extends SharpCandidate>(
  frames: T[],
  opts: SharpFrameOptions = {},
): T | null {
  let best: T | null = null;
  let bestScore = -Infinity;
  let prevSharp: GrayFrame | null = null;
  for (const frame of frames) {
    const q = evaluateSharpFrame(frame, opts, prevSharp);
    if (!q.accepted) continue;
    // Only sharp frames become the stillness baseline so an initial blurred
    // frame cannot veto the crisp frame that follows it.
    prevSharp = frame;
    const score = q.laplacianVar;
    if (score > bestScore) {
      best = frame;
      bestScore = score;
    }
  }
  return best;
}
