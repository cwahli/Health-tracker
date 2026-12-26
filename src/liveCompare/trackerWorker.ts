/**
 * Contract #934 / M0b #936 — whole-scene spatial tracker (worker-ready).
 *
 * Trimmed, dependency-free ORB/rBRIEF + RANSAC homography core designed to run
 * inside a Web Worker (no DOM, no OpenCV.full bundle): grayscale FAST-9
 * keypoints, intensity-centroid orientation, rotated BRIEF descriptors, Hamming
 * ratio matching, 4-point RANSAC + normalized-DLT refinement, strict
 * confidence-gated multi-keyframe relock, and One-Euro overlay smoothing.
 *
 * Contract #934 requires zero wrong-item relocks on repeated packaging and
 * empty-scene rejection: a match is only accepted when it has enough whole-
 * scene inliers, low reprojection error, spatial spread across the frame, and
 * is not ambiguous between two different scanned sections.
 */
import { OneEuroQuadFilter, type FilteredPoint } from './oneEuroFilter.js';
import { angleDeltaDeg } from './gyroCapture.js';

export interface KeyframeGyroAim {
  yaw: number;
  pitch: number;
}

export function gyroAimDistanceDeg(a: KeyframeGyroAim, b: KeyframeGyroAim): number {
  return Math.hypot(angleDeltaDeg(a.yaw, b.yaw), Number(a.pitch) - Number(b.pitch));
}

export interface TrackedBox {
  id: string;
  label?: string;
  /** Normalized 0..1 coordinates in the reference keyframe. */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ProjectedBox {
  id: string;
  label?: string;
  /** Four projected corners in current processing pixels [x0,y0,...x3,y3]. */
  quad: number[];
  /** Axis-aligned bounding box in current processing pixels. */
  bbox: { x: number; y: number; w: number; h: number };
  center: { x: number; y: number };
  /** Smoothed corners after One-Euro filtering (same order as quad). */
  smoothedQuad: number[];
  visible: boolean;
}

export interface OrbKeypoint {
  x: number;
  y: number;
  angle: number;
  response: number;
}

export interface SceneFeatures {
  width: number;
  height: number;
  keypoints: OrbKeypoint[];
  /** Flat descriptors: 8 x uint32 per keypoint (256 bits). */
  descriptors: Uint32Array;
  /** 8x8 coarse luma signature (0..1) used to shortlist relock candidates. */
  coarse: Float32Array;
}

export interface KeyframeReference {
  id: string;
  section?: string;
  label?: string;
  features: SceneFeatures;
  boxes: TrackedBox[];
  gyroAim?: KeyframeGyroAim;
}

export interface KeyframeInput {
  id: string;
  section?: string;
  label?: string;
  gray: Uint8Array;
  width: number;
  height: number;
  boxes?: TrackedBox[];
  /** Optional capture-time camera orientation (degrees) for shortlist & ambiguity resolution. */
  gyroAim?: KeyframeGyroAim;
  /** Replace only an existing keyframe with the exact same id (never evicts other keyframes). */
  replaceSameId?: boolean;
  /** Prefer this newly committed keyframe as activeId without evicting other keyframes. */
  activate?: boolean;
  /** Legacy: replace any existing keyframe with the same id or section in place (no reset). */
  replaceSameSection?: boolean;
}

export interface OrbOptions {
  maxLongEdge?: number;
  maxKeypoints?: number;
  fastThreshold?: number;
  briefPairs?: number;
  matchRatio?: number;
  maxHammingDistance?: number;
}

export interface RelockOptions {
  minMatches?: number;
  minInliers?: number;
  minInlierRatio?: number;
  maxReprojectionError?: number;
  minConfidence?: number;
  /** Accepted match must span at least this fraction of ref width/height. */
  minSpanX?: number;
  minSpanY?: number;
  ransacIterations?: number;
  /** Minimum confidence ratio between best and second-best different section. */
  ambiguityMargin?: number;
  maxRelockCandidates?: number;
  /** Minimum keypoints in the current frame; fewer => low_texture/empty. */
  minFrameKeypoints?: number;
  /** Minimum std-dev of luma; flat/empty walls are rejected. */
  minLumaStd?: number;
}

export interface HomographyResult {
  ok: boolean;
  homography: number[] | null;
  confidence: number;
  inliers: number;
  matches: number;
  inlierRatio: number;
  reprojectionError: number;
  reason: string;
  /** Raw scene corners projected into current frame (processing pixels). */
  corners?: number[];
}

export interface ProcessFrameResult {
  visible: boolean;
  tracked: boolean;
  relocked: boolean;
  keyframeId: string | null;
  section: string | null;
  confidence: number;
  homography: number[] | null;
  boxes: ProjectedBox[];
  inliers: number;
  matches: number;
  reason: string;
  keypoints: number;
  rawCorners?: number[];
  smoothedCorners?: number[];
}

const DEFAULT_ORB: Required<OrbOptions> = {
  maxLongEdge: 480,
  maxKeypoints: 360,
  fastThreshold: 18,
  briefPairs: 256,
  matchRatio: 0.85,
  maxHammingDistance: 110,
};

const MAX_COAST_FRAMES = 30;

const DEFAULT_RELOCK: Required<RelockOptions> = {
  minMatches: 12,
  minInliers: 14,
  minInlierRatio: 0.22,
  maxReprojectionError: 3.2,
  minConfidence: 0.45,
  minSpanX: 0.12,
  minSpanY: 0.12,
  ransacIterations: 240,
  ambiguityMargin: 1.22,
  maxRelockCandidates: 6,
  minFrameKeypoints: 24,
  minLumaStd: 7,
};

// ── Gray helpers ────────────────────────────────────────────────────────────

export function prepareGray(
  gray: Uint8Array,
  width: number,
  height: number,
  maxLongEdge = DEFAULT_ORB.maxLongEdge,
): { data: Uint8Array; width: number; height: number } {
  const longEdge = Math.max(width, height);
  if (!width || !height || longEdge <= maxLongEdge) {
    return { data: gray, width, height };
  }
  const scale = maxLongEdge / longEdge;
  const outW = Math.max(8, Math.round(width * scale));
  const outH = Math.max(8, Math.round(height * scale));
  const out = new Uint8Array(outW * outH);
  const sx = width / outW;
  const sy = height / outH;
  for (let y = 0; y < outH; y++) {
    const fy = Math.min(height - 1, (y + 0.5) * sy - 0.5);
    const y0 = Math.max(0, Math.floor(fy));
    const y1 = Math.min(height - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, fy - y0));
    for (let x = 0; x < outW; x++) {
      const fx = Math.min(width - 1, (x + 0.5) * sx - 0.5);
      const x0 = Math.max(0, Math.floor(fx));
      const x1 = Math.min(width - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, fx - x0));
      const a = gray[y0 * width + x0] * (1 - wx) + gray[y0 * width + x1] * wx;
      const b = gray[y1 * width + x0] * (1 - wx) + gray[y1 * width + x1] * wx;
      out[y * outW + x] = Math.round(a * (1 - wy) + b * wy);
    }
  }
  return { data: out, width: outW, height: outH };
}

function blurGray(src: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(h - 1, y + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(w - 1, x + 1);
      const v = src[y0 * w + x] + src[y0 * w + x0] + src[y0 * w + x1] +
        src[y * w + x0] * 2 + src[y * w + x] * 2 + src[y * w + x1] * 2 +
        src[y1 * w + x] + src[y1 * w + x0] + src[y1 * w + x1];
      out[y * w + x] = v >> 4;
    }
  }
  return out;
}

function lumaStd(gray: Uint8Array): number {
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let i = 0; i < gray.length; i += 3) {
    const v = gray[i];
    sum += v;
    sumSq += v * v;
    n++;
  }
  if (!n) return 0;
  const mean = sum / n;
  return Math.sqrt(Math.max(0, sumSq / n - mean * mean));
}

function coarseSignature(gray: Uint8Array, w: number, h: number): Float32Array {
  const g = 8;
  const out = new Float32Array(g * g);
  const cw = w / g;
  const ch = h / g;
  for (let gy = 0; gy < g; gy++) {
    for (let gx = 0; gx < g; gx++) {
      let sum = 0;
      let n = 0;
      const x0 = Math.floor(gx * cw);
      const x1 = Math.max(x0 + 1, Math.floor((gx + 1) * cw));
      const y0 = Math.floor(gy * ch);
      const y1 = Math.max(y0 + 1, Math.floor((gy + 1) * ch));
      for (let y = y0; y < Math.min(h, y1); y += 2) {
        for (let x = x0; x < Math.min(w, x1); x += 2) {
          sum += gray[y * w + x];
          n++;
        }
      }
      out[gy * g + gx] = n ? sum / n / 255 : 0;
    }
  }
  return out;
}

function coarseSimilarity(a: Float32Array, b: Float32Array): number {
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < a.length; i++) { meanA += a[i]; meanB += b[i]; }
  meanA /= a.length;
  meanB /= b.length;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    dot += da * db;
    na += da * da;
    nb += db * db;
  }
  return dot / (Math.sqrt(na * nb) || 1);
}

// ── Deterministic PRNG / BRIEF pattern ──────────────────────────────────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let cachedPattern: { seed: number; pairs: Int8Array } | null = null;
function briefPattern(seed = 0x51ed270b): Int8Array {
  if (cachedPattern && cachedPattern.seed === seed) return cachedPattern.pairs;
  const rnd = mulberry32(seed);
  const pairs = new Int8Array(256 * 4);
  const gen = () => {
    // Sum of uniforms ~ gaussian-ish inside a radius-12 disc.
    for (let tries = 0; tries < 20; tries++) {
      const x = Math.round((rnd() + rnd() - 1) * 12);
      const y = Math.round((rnd() + rnd() - 1) * 12);
      if (x * x + y * y <= 144) return [x, y];
    }
    return [0, 0];
  };
  for (let i = 0; i < 256; i++) {
    const [x1, y1] = gen();
    const [x2, y2] = gen();
    pairs[i * 4] = x1;
    pairs[i * 4 + 1] = y1;
    pairs[i * 4 + 2] = x2;
    pairs[i * 4 + 3] = y2;
  }
  cachedPattern = { seed, pairs };
  return pairs;
}

// ── ORB feature extraction ──────────────────────────────────────────────────

const FAST_RING: Array<[number, number]> = [
  [0, -3], [1, -3], [2, -2], [3, -1], [3, 0], [3, 1], [2, 2], [1, 3],
  [0, 3], [-1, 3], [-2, 2], [-3, 1], [-3, 0], [-3, -1], [-2, -2], [-1, -3],
];

function detectFast(
  img: Uint8Array,
  w: number,
  h: number,
  threshold: number,
  maxKeypoints: number,
): OrbKeypoint[] {
  const margin = 16; // descriptor patch radius + bilinear safety
  const cellCols = 8;
  const cellRows = 8;
  const cellW = Math.max(1, Math.ceil((w - margin * 2) / cellCols));
  const cellH = Math.max(1, Math.ceil((h - margin * 2) / cellRows));
  const perCellCap = Math.max(4, Math.ceil(maxKeypoints / 28));
  const cells: OrbKeypoint[][] = Array.from({ length: cellCols * cellRows }, () => []);
  const vals = new Int16Array(16);

  for (let y = margin; y < h - margin; y++) {
    const row = y * w;
    for (let x = margin; x < w - margin; x++) {
      const i = row + x;
      const center = img[i];
      const hi = center + threshold;
      const lo = center - threshold;
      // Fast reject using cardinal ring positions.
      const p0 = img[i - 3];
      const p4 = img[i + 3 * w];
      const p8 = img[i + 3];
      const p12 = img[i - 3 * w];
      let brightCard = 0;
      let darkCard = 0;
      if (p0 > hi) brightCard++; else if (p0 < lo) darkCard++;
      if (p4 > hi) brightCard++; else if (p4 < lo) darkCard++;
      if (p8 > hi) brightCard++; else if (p8 < lo) darkCard++;
      if (p12 > hi) brightCard++; else if (p12 < lo) darkCard++;
      if (brightCard < 2 && darkCard < 2) continue;

      let maxBrightRun = 0;
      let maxDarkRun = 0;
      let curBright = 0;
      let curDark = 0;
      let score = 0;
      for (let k = 0; k < 16; k++) {
        const d = img[(y + FAST_RING[k][1]) * w + (x + FAST_RING[k][0])] - center;
        vals[k] = d;
        score += Math.abs(d);
        if (d > threshold) {
          curBright++;
          curDark = 0;
          if (curBright > maxBrightRun) maxBrightRun = curBright;
        } else if (d < -threshold) {
          curDark++;
          curBright = 0;
          if (curDark > maxDarkRun) maxDarkRun = curDark;
        } else {
          curBright = 0;
          curDark = 0;
        }
      }
      if (maxBrightRun < 9 && maxDarkRun < 9) {
        // circular wrap-around run check
        let runB = 0;
        let runD = 0;
        let bestB = 0;
        let bestD = 0;
        for (let k = 0; k < 32; k++) {
          const d = vals[k & 15];
          if (d > threshold) {
            runB++;
            runD = 0;
            if (runB > bestB) bestB = runB;
          } else if (d < -threshold) {
            runD++;
            runB = 0;
            if (runD > bestD) bestD = runD;
          } else {
            runB = 0;
            runD = 0;
          }
        }
        if (bestB < 9 && bestD < 9) continue;
      }
      const cx = Math.min(cellCols - 1, Math.floor((x - margin) / cellW));
      const cy = Math.min(cellRows - 1, Math.floor((y - margin) / cellH));
      cells[cy * cellCols + cx].push({ x, y, angle: 0, response: score });
    }
  }

  // Keep the strongest corners per grid cell, then globally cap.
  const selected: OrbKeypoint[] = [];
  for (const bucket of cells) {
    if (bucket.length <= perCellCap) {
      selected.push(...bucket);
    } else {
      bucket.sort((a, b) => b.response - a.response);
      selected.push(...bucket.slice(0, perCellCap));
    }
  }
  selected.sort((a, b) => b.response - a.response);
  return selected.slice(0, maxKeypoints);
}

function computeOrientationAndDescriptors(
  img: Uint8Array,
  w: number,
  h: number,
  kps: OrbKeypoint[],
): Uint32Array {
  const descriptors = new Uint32Array(kps.length * 8);
  const pattern = briefPattern();
  const orientR = 7;
  for (let k = 0; k < kps.length; k++) {
    const kp = kps[k];
    let m10 = 0;
    let m01 = 0;
    for (let dy = -orientR; dy <= orientR; dy++) {
      const y = kp.y + dy;
      if (y < 0 || y >= h) continue;
      const row = y * w;
      for (let dx = -orientR; dx <= orientR; dx++) {
        if (dx * dx + dy * dy > orientR * orientR) continue;
        const x = kp.x + dx;
        if (x < 0 || x >= w) continue;
        const v = img[row + x];
        m10 += dx * v;
        m01 += dy * v;
      }
    }
    const angle = Math.atan2(m01, m10);
    kp.angle = angle;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const base = k * 8;
    for (let p = 0; p < 256; p++) {
      const x1 = pattern[p * 4];
      const y1 = pattern[p * 4 + 1];
      const x2 = pattern[p * 4 + 2];
      const y2 = pattern[p * 4 + 3];
      const r1x = Math.round(x1 * cosA - y1 * sinA);
      const r1y = Math.round(x1 * sinA + y1 * cosA);
      const r2x = Math.round(x2 * cosA - y2 * sinA);
      const r2y = Math.round(x2 * sinA + y2 * cosA);
      const ax = Math.max(0, Math.min(w - 1, kp.x + r1x));
      const ay = Math.max(0, Math.min(h - 1, kp.y + r1y));
      const bx = Math.max(0, Math.min(w - 1, kp.x + r2x));
      const by = Math.max(0, Math.min(h - 1, kp.y + r2y));
      if (img[ay * w + ax] < img[by * w + bx]) {
        descriptors[base + (p >> 5)] |= 1 << (p & 31);
      }
    }
  }
  return descriptors;
}

export function extractOrbFeatures(
  gray: Uint8Array,
  width: number,
  height: number,
  opts: OrbOptions = {},
): SceneFeatures {
  const o = { ...DEFAULT_ORB, ...opts };
  const prep = prepareGray(gray, width, height, o.maxLongEdge);
  const w = prep.width;
  const h = prep.height;
  const blurred = blurGray(prep.data, w, h);
  const kps = detectFast(blurred, w, h, o.fastThreshold, o.maxKeypoints);
  const descriptors = computeOrientationAndDescriptors(blurred, w, h, kps);
  return {
    width: w,
    height: h,
    keypoints: kps,
    descriptors,
    coarse: coarseSignature(prep.data, w, h),
  };
}

export function buildKeyframeReference(input: KeyframeInput, orbOpts: OrbOptions = {}): KeyframeReference {
  const features = extractOrbFeatures(input.gray, input.width, input.height, orbOpts);
  return {
    id: input.id,
    section: input.section,
    label: input.label,
    features,
    boxes: input.boxes || [],
    ...(input.gyroAim && Number.isFinite(input.gyroAim.yaw) && Number.isFinite(input.gyroAim.pitch)
      ? { gyroAim: { yaw: input.gyroAim.yaw, pitch: input.gyroAim.pitch } }
      : {}),
  };
}

// ── Descriptor matching + homography ────────────────────────────────────────

function popcount32(v: number): number {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

export interface DescriptorMatch {
  refIndex: number;
  curIndex: number;
  distance: number;
}

export function matchDescriptors(
  ref: SceneFeatures,
  cur: SceneFeatures,
  opts: OrbOptions = {},
): DescriptorMatch[] {
  const o = { ...DEFAULT_ORB, ...opts };
  const n = ref.keypoints.length;
  const m = cur.keypoints.length;
  if (!n || !m) return [];
  const rDesc = ref.descriptors;
  const cDesc = cur.descriptors;
  const ratioSq = o.matchRatio * o.matchRatio;
  const matches: DescriptorMatch[] = [];
  for (let i = 0; i < n; i++) {
    const ri = i * 8;
    let best = 999;
    let second = 999;
    let bestJ = -1;
    for (let j = 0; j < m; j++) {
      const cj = j * 8;
      let d = 0;
      for (let k = 0; k < 8; k++) {
        d += popcount32((rDesc[ri + k] ^ cDesc[cj + k]) >>> 0);
      }
      if (d < best) {
        second = best;
        best = d;
        bestJ = j;
      } else if (d < second) {
        second = d;
      }
    }
    if (bestJ >= 0 && best <= o.maxHammingDistance && best <= second * ratioSq) {
      matches.push({ refIndex: i, curIndex: bestJ, distance: best });
    }
  }
  return matches;
}

function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-10) return null;
    if (pivot !== col) [M[pivot], M[col]] = [M[col], M[pivot]];
    const pv = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= pv;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (!f) continue;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row) => row[n]);
}

function applyH(H: number[], x: number, y: number): { x: number; y: number } {
  const z = H[6] * x + H[7] * y + H[8];
  return { x: (H[0] * x + H[1] * y + H[2]) / (z || 1e-9), y: (H[3] * x + H[4] * y + H[5]) / (z || 1e-9) };
}

function homographyFrom4(src: number[][], dst: number[][]): number[] | null {
  // 8x8 DLT with h33 = 1
  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i];
    const [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solveLinearSystem(A, b);
  if (!h) return null;
  return [...h, 1];
}

function normalizePoints(pts: number[][]): { pts: number[][]; T: number[] } {
  let cx = 0;
  let cy = 0;
  for (const p of pts) { cx += p[0]; cy += p[1]; }
  cx /= pts.length;
  cy /= pts.length;
  let meanDist = 0;
  for (const p of pts) meanDist += Math.hypot(p[0] - cx, p[1] - cy);
  meanDist /= pts.length;
  const s = meanDist > 1e-6 ? Math.SQRT2 / meanDist : 1;
  const T = [s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1];
  return { pts: pts.map(([x, y]) => [(x - cx) * s, (y - cy) * s]), T };
}

function mul3(a: number[], b: number[]): number[] {
  const out = new Array(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      for (let k = 0; k < 3; k++) out[r * 3 + c] += a[r * 3 + k] * b[k * 3 + c];
    }
  }
  return out;
}

function inv3(m: number[]): number[] | null {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) return null;
  const id = 1 / det;
  return [
    A * id, -(b * i - c * h) * id, (b * f - c * e) * id,
    B * id, (a * i - c * g) * id, -(a * f - c * d) * id,
    C * id, -(a * h - b * g) * id, (a * e - b * d) * id,
  ];
}

function homographyLeastSquares(src: number[][], dst: number[][]): number[] | null {
  if (src.length < 4) return null;
  const ns = normalizePoints(src);
  const nd = normalizePoints(dst);
  // Build normal equations for 8 unknowns (h33 = 1).
  const ATA = Array.from({ length: 8 }, () => new Array(8).fill(0));
  const ATb = new Array(8).fill(0);
  for (let i = 0; i < ns.pts.length; i++) {
    const [x, y] = ns.pts[i];
    const [u, v] = nd.pts[i];
    const rows = [
      { row: [x, y, 1, 0, 0, 0, -u * x, -u * y], val: u },
      { row: [0, 0, 0, x, y, 1, -v * x, -v * y], val: v },
    ];
    for (const { row, val } of rows) {
      for (let r = 0; r < 8; r++) {
        ATb[r] += row[r] * val;
        for (let c = 0; c < 8; c++) ATA[r][c] += row[r] * row[c];
      }
    }
  }
  // Tiny ridge for numerical stability on near-degenerate inlier sets.
  for (let i = 0; i < 8; i++) ATA[i][i] += 1e-8;
  const h = solveLinearSystem(ATA, ATb);
  if (!h) return null;
  const Hn = [...h, 1];
  const Ti = inv3(nd.T);
  if (!Ti) return null;
  const H = mul3(Ti, mul3(Hn, ns.T));
  if (!Number.isFinite(H[8]) || Math.abs(H[8]) < 1e-9) return null;
  return H.map((v) => v / H[8]);
}

export interface FineHomography {
  H: number[];
  inliers: number;
  inlierMask: boolean[];
  matches: number;
  inlierRatio: number;
  medianError: number;
  confidence: number;
  reason: string;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

export function estimateHomographyRansac(
  refPts: number[][],
  curPts: number[][],
  opts: RelockOptions = {},
  imageW = 1,
  imageH = 1,
): FineHomography {
  const o = { ...DEFAULT_RELOCK, ...opts };
  const matches = refPts.length;
  if (matches < Math.max(4, o.minMatches)) {
    return { H: [1, 0, 0, 0, 1, 0, 0, 0, 1], inliers: 0, inlierMask: [], matches, inlierRatio: 0, medianError: 999, confidence: 0, reason: 'too_few_matches' };
  }
  const rnd = mulberry32(0x9e3779b9 ^ matches);
  let bestInliers = 0;
  let bestErr = Infinity;
  let bestH: number[] | null = null;
  let bestMask: boolean[] = [];
  const thresh = o.maxReprojectionError;
  const threshSq = thresh * thresh;

  for (let iter = 0; iter < o.ransacIterations; iter++) {
    const idx = new Set<number>();
    let guard = 0;
    while (idx.size < 4 && guard++ < 40) idx.add(Math.floor(rnd() * matches));
    if (idx.size < 4) continue;
    const ids = [...idx];
    const src = ids.map((i) => refPts[i]);
    const dst = ids.map((i) => curPts[i]);
    // Reject degenerate near-collinear samples.
    const area = Math.abs(
      (src[1][0] - src[0][0]) * (src[2][1] - src[0][1]) - (src[2][0] - src[0][0]) * (src[1][1] - src[0][1]),
    );
    if (area < 20) continue;
    const H = homographyFrom4(src, dst);
    if (!H) continue;
    let inliers = 0;
    let errSum = 0;
    for (let i = 0; i < matches; i++) {
      const p = applyH(H, refPts[i][0], refPts[i][1]);
      const dx = p.x - curPts[i][0];
      const dy = p.y - curPts[i][1];
      const e = dx * dx + dy * dy;
      if (e <= threshSq) {
        inliers++;
        errSum += e;
      }
    }
    if (inliers > bestInliers || (inliers === bestInliers && errSum < bestErr)) {
      bestInliers = inliers;
      bestErr = errSum;
      bestH = H;
    }
  }
  if (!bestH) {
    return { H: [1, 0, 0, 0, 1, 0, 0, 0, 1], inliers: 0, inlierMask: [], matches, inlierRatio: 0, medianError: 999, confidence: 0, reason: 'ransac_failed' };
  }

  const inlierArrays = (H: number[]) => {
    const mask: boolean[] = [];
    const src: number[][] = [];
    const dst: number[][] = [];
    const errs: number[] = [];
    for (let i = 0; i < matches; i++) {
      const p = applyH(H, refPts[i][0], refPts[i][1]);
      const e = Math.hypot(p.x - curPts[i][0], p.y - curPts[i][1]);
      const ok = e <= thresh;
      mask.push(ok);
      if (ok) {
        src.push(refPts[i]);
        dst.push(curPts[i]);
        errs.push(e);
      }
    }
    return { mask, src, dst, errs };
  };

  let refined = inlierArrays(bestH);
  if (refined.src.length >= 4) {
    const Href = homographyLeastSquares(refined.src, refined.dst);
    if (Href) {
      const check = inlierArrays(Href);
      if (check.src.length >= refined.src.length) {
        bestH = Href;
        refined = check;
      }
    }
  }

  const inliers = refined.src.length;
  const inlierRatio = inliers / matches;
  const medErr = median(refined.errs);
  const coverage = Math.min(1, inliers / Math.max(1, o.minInliers * 2));
  const ratioScore = Math.min(1, inlierRatio / 0.45);
  const errScore = Math.max(0, 1 - medErr / (thresh * 1.6));
  const confidence = Math.max(0, Math.min(1, coverage * ratioScore * errScore));

  // Whole-scene spatial spread check (prevents repeated-packaging local snaps).
  if (inliers >= 2) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of refined.src) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    const spanX = (maxX - minX) / Math.max(1, imageW);
    const spanY = (maxY - minY) / Math.max(1, imageH);
    if (spanX < o.minSpanX || spanY < o.minSpanY) {
      return { H: bestH, inliers, inlierMask: refined.mask, matches, inlierRatio, medianError: medErr, confidence: 0, reason: 'narrow_scene_spread' };
    }
  }

  const sanity = validateHomography(bestH, imageW, imageH);
  if (!sanity.ok) {
    return { H: bestH, inliers, inlierMask: refined.mask, matches, inlierRatio, medianError: medErr, confidence: 0, reason: sanity.reason };
  }

  if (inliers < o.minInliers) {
    return { H: bestH, inliers, inlierMask: refined.mask, matches, inlierRatio, medianError: medErr, confidence, reason: 'low_inliers' };
  }
  if (inlierRatio < o.minInlierRatio) {
    return { H: bestH, inliers, inlierMask: refined.mask, matches, inlierRatio, medianError: medErr, confidence, reason: 'low_inlier_ratio' };
  }
  if (confidence < o.minConfidence) {
    return { H: bestH, inliers, inlierMask: refined.mask, matches, inlierRatio, medianError: medErr, confidence, reason: 'low_confidence' };
  }
  return { H: bestH, inliers, inlierMask: refined.mask, matches, inlierRatio, medianError: medErr, confidence, reason: 'ok' };
}

export function validateHomography(H: number[], width: number, height: number): { ok: boolean; reason: string } {
  if (!H || H.length !== 9 || H.some((v) => !Number.isFinite(v))) return { ok: false, reason: 'invalid_homography' };
  const det2 = H[0] * H[4] - H[1] * H[3];
  if (det2 <= 0.08 || det2 >= 8) return { ok: false, reason: 'bad_scale' };
  const scale = Math.sqrt(Math.abs(det2));
  if (scale < 0.2 || scale > 5) return { ok: false, reason: 'bad_scale' };
  const c0 = applyH(H, 0, 0);
  const c1 = applyH(H, width, 0);
  const c2 = applyH(H, width, height);
  const c3 = applyH(H, 0, height);
  const corners = [c0, c1, c2, c3];
  const margin = Math.max(width, height) * 2.5;
  for (const c of corners) {
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) return { ok: false, reason: 'degenerate_homography' };
    if (Math.abs(c.x) > width + margin || Math.abs(c.y) > height + margin) return { ok: false, reason: 'extreme_projection' };
  }
  // Convexity check (all cross products same sign).
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = corners[i];
    const b = corners[(i + 1) % 4];
    const c = corners[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-3) return { ok: false, reason: 'collapsed_quad' };
    const s = Math.sign(cross);
    if (!sign) sign = s;
    else if (s !== sign) return { ok: false, reason: 'non_convex_quad' };
  }
  return { ok: true, reason: 'ok' };
}

export function computeSceneHomographyRelock(
  ref: SceneFeatures,
  cur: SceneFeatures,
  opts: RelockOptions & OrbOptions = {},
): HomographyResult {
  if (!ref.keypoints.length || !cur.keypoints.length) {
    return { ok: false, homography: null, confidence: 0, inliers: 0, matches: 0, inlierRatio: 0, reprojectionError: 999, reason: 'no_features' };
  }
  const matches = matchDescriptors(ref, cur, opts);
  const refPts = matches.map((m) => [ref.keypoints[m.refIndex].x, ref.keypoints[m.refIndex].y]);
  const curPts = matches.map((m) => [cur.keypoints[m.curIndex].x, cur.keypoints[m.curIndex].y]);
  const fine = estimateHomographyRansac(refPts, curPts, opts, ref.width, ref.height);
  const ok = fine.reason === 'ok';
  const corners = ok && fine.H ? projectCorners(fine.H, ref.width, ref.height) : undefined;
  return {
    ok,
    homography: ok ? fine.H : null,
    confidence: fine.confidence,
    inliers: fine.inliers,
    matches: matches.length,
    inlierRatio: fine.inlierRatio,
    reprojectionError: fine.medianError,
    reason: fine.reason,
    corners,
  };
}

export function projectCorners(H: number[], width: number, height: number): number[] {
  const pts = [
    applyH(H, 0, 0),
    applyH(H, width, 0),
    applyH(H, width, height),
    applyH(H, 0, height),
  ];
  return pts.flatMap((p) => [p.x, p.y]);
}

export function projectBoxWithHomography(box: TrackedBox, H: number[], refW: number, refH: number, curW: number, curH: number): ProjectedBox {
  const x0 = box.x * refW;
  const y0 = box.y * refH;
  const x1 = (box.x + box.w) * refW;
  const y1 = (box.y + box.h) * refH;
  const pts = [
    applyH(H, x0, y0),
    applyH(H, x1, y0),
    applyH(H, x1, y1),
    applyH(H, x0, y1),
  ];
  const quad = pts.flatMap((p) => [p.x, p.y]);
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const center = { x: xs.reduce((a, b) => a + b, 0) / 4, y: ys.reduce((a, b) => a + b, 0) / 4 };
  const visible = center.x >= 0 && center.x <= curW && center.y >= 0 && center.y <= curH;
  return {
    id: box.id,
    label: box.label,
    quad,
    smoothedQuad: quad,
    bbox: { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
    center,
    visible,
  };
}

function composeH(A: number[], B: number[]): number[] {
  // Result maps x -> A(B(x)) (A applied after B).
  const out = mul3(A, B);
  const h33 = out[8] || 1;
  return out.map((v) => v / h33);
}

// ── Multi-keyframe scene tracker ────────────────────────────────────────────

export interface TrackerOptions {
  orb?: OrbOptions;
  relock?: RelockOptions;
  smooth?: boolean;
}

export class MultiKeyframeSceneTracker {
  private orb: OrbOptions;
  private relockOpts: RelockOptions;
  private smooth: boolean;
  private refs: KeyframeReference[] = [];
  private activeId: string | null = null;
  private locked = false;
  private missedFrames = 0;
  private coastFrames = 0;
  private lastH: number[] | null = null;
  private lastRefDims: { w: number; h: number } | null = null;
  private prevFeatures: SceneFeatures | null = null;
  private prevTimeMs = 0;
  private quadFilters = new Map<string, OneEuroQuadFilter>();
  private sceneQuadFilter: OneEuroQuadFilter | null = null;

  constructor(options: TrackerOptions = {}) {
    this.orb = { ...DEFAULT_ORB, ...(options.orb || {}) };
    this.relockOpts = { ...DEFAULT_RELOCK, ...(options.relock || {}) };
    this.smooth = options.smooth !== false;
  }

  get keyframes(): KeyframeReference[] {
    return this.refs;
  }

  get activeKeyframeId(): string | null {
    return this.locked ? this.activeId : null;
  }

  setKeyframes(refs: KeyframeReference[]): void {
    this.refs = refs;
    this.reset();
  }

  addKeyframe(input: KeyframeInput): KeyframeReference {
    const ref = buildKeyframeReference(input, this.orb);
    if (input.replaceSameId) {
      const removed = this.refs.some((existing) => existing.id === input.id);
      if (removed) {
        this.refs = this.refs.filter((existing) => existing.id !== input.id);
        if (this.activeId === input.id) {
          this.activeId = ref.id;
        }
      }
    } else if (input.replaceSameSection) {
      const targetSection = input.section || input.id;
      const removedIds = new Set<string>();
      this.refs = this.refs.filter((existing) => {
        const same = existing.id === input.id || (existing.section || existing.id) === targetSection;
        if (same) removedIds.add(existing.id);
        return !same;
      });
      if (this.activeId && removedIds.has(this.activeId)) {
        this.activeId = ref.id;
      }
    }
    this.refs.push(ref);
    if (input.activate) {
      this.activeId = ref.id;
      this.missedFrames = 0;
      this.coastFrames = 0;
    }
    return ref;
  }

  reset(): void {
    this.activeId = null;
    this.locked = false;
    this.missedFrames = 0;
    this.coastFrames = 0;
    this.lastH = null;
    this.lastRefDims = null;
    this.prevFeatures = null;
    this.prevTimeMs = 0;
    this.quadFilters.clear();
    this.sceneQuadFilter = null;
  }

  private checkFrameUsable(features: SceneFeatures, gray: Uint8Array): string | null {
    if (features.keypoints.length < (this.relockOpts.minFrameKeypoints ?? DEFAULT_RELOCK.minFrameKeypoints)) {
      return 'low_texture_empty';
    }
    if (lumaStd(gray) < (this.relockOpts.minLumaStd ?? DEFAULT_RELOCK.minLumaStd)) {
      return 'flat_frame_empty';
    }
    return null;
  }

  private candidateKeyframes(cur: SceneFeatures, gyroAim?: KeyframeGyroAim): KeyframeReference[] {
    const maxCandidates = Math.max(1, this.relockOpts.maxRelockCandidates ?? DEFAULT_RELOCK.maxRelockCandidates);
    const hasGyro = Boolean(gyroAim && Number.isFinite(gyroAim.yaw) && Number.isFinite(gyroAim.pitch));
    const scored = this.refs.map((ref) => {
      const sim = coarseSimilarity(ref.features.coarse, cur.coarse);
      const deg = hasGyro && ref.gyroAim ? gyroAimDistanceDeg(ref.gyroAim, gyroAim!) : Number.POSITIVE_INFINITY;
      return { ref, sim, deg, nearGyro: deg <= 30 };
    });
    const out: KeyframeReference[] = [];
    const seen = new Set<string>();
    if (hasGyro) {
      const near = scored.filter((s) => s.nearGyro).sort((a, b) => a.deg - b.deg || b.sim - a.sim);
      for (const s of near) {
        out.push(s.ref);
        seen.add(s.ref.id);
      }
    }
    const bySim = [...scored].sort((a, b) => b.sim - a.sim);
    for (const s of bySim) {
      if (out.length >= maxCandidates && !s.nearGyro) break;
      if (!seen.has(s.ref.id)) {
        out.push(s.ref);
        seen.add(s.ref.id);
      }
    }
    return out;
  }

  processFrame(
    gray: Uint8Array,
    width: number,
    height: number,
    timestampMs = this.prevTimeMs + 1000 / 30,
    gyroAim?: KeyframeGyroAim,
  ): ProcessFrameResult {
    const prep = prepareGray(gray, width, height, this.orb.maxLongEdge ?? DEFAULT_ORB.maxLongEdge);
    const features = extractOrbFeatures(prep.data, prep.width, prep.height, {
      ...this.orb,
      maxLongEdge: Math.max(prep.width, prep.height),
    });
    // ExtractOrbFeatures resizes only if bigger than maxLongEdge; passing prep size keeps it stable.
    const usableReason = this.checkFrameUsable(features, prep.data);
    if (usableReason) {
      this.locked = false;
      this.activeId = null;
      this.missedFrames++;
      this.coastFrames = 0;
      this.lastH = null;
      this.prevFeatures = features;
      this.prevTimeMs = timestampMs;
      for (const f of this.quadFilters.values()) f.reset();
      this.sceneQuadFilter = null;
      return {
        visible: false, tracked: false, relocked: false, keyframeId: null, section: null,
        confidence: 0, homography: null, boxes: [], inliers: 0, matches: 0,
        reason: usableReason, keypoints: features.keypoints.length,
      };
    }

    const opts = { ...this.relockOpts };
    const wasLost = !this.locked || this.missedFrames > 0;
    const activeRef = this.activeId ? this.refs.find((r) => r.id === this.activeId) || null : null;
    let chosen: { ref: KeyframeReference; res: HomographyResult; relocked: boolean } | null = null;

    // 1) Direct anchor against the active keyframe (drift-free when it matches).
    if (activeRef) {
      const direct = computeSceneHomographyRelock(activeRef.features, features, { ...this.orb, ...opts });
      if (direct.ok && direct.homography) {
        chosen = { ref: activeRef, res: direct, relocked: wasLost };
      }
    }

    // 2) Strict multi-keyframe relock with ambiguity rejection. Run BEFORE
    // frame-to-frame carrying so a newly visible reference keyframe wins over
    // a stale lock that is only being carried by incremental homographies.
    if (!chosen) {
      const candidates = this.candidateKeyframes(features, gyroAim).filter((ref) => !activeRef || ref.id !== activeRef.id);
      const tried = new Map<string, HomographyResult>();
      for (const ref of candidates) {
        tried.set(ref.id, computeSceneHomographyRelock(ref.features, features, { ...this.orb, ...opts }));
      }
      const hasGyro = Boolean(gyroAim && Number.isFinite(gyroAim.yaw) && Number.isFinite(gyroAim.pitch));
      let passing = [...tried.entries()]
        .filter(([, res]) => res.ok)
        .sort((a, b) => b[1].confidence - a[1].confidence);
      // #998 PR 2: disambiguate competing passing keyframes by gyro direction before rejecting.
      if (passing.length > 1 && hasGyro) {
        const aligned = passing.filter(([id]) => {
          const r = this.refs.find((x) => x.id === id);
          return r?.gyroAim && gyroAimDistanceDeg(r.gyroAim, gyroAim!) <= 25;
        });
        if (aligned.length > 0 && aligned.length < passing.length) {
          passing = aligned;
        }
      }
      if (passing.length) {
        const [bestId, bestRes] = passing[0];
        const bestRef = this.refs.find((r) => r.id === bestId)!;
        let ambiguous = false;
        for (const [otherId, otherRes] of passing.slice(1)) {
          const otherRef = this.refs.find((r) => r.id === otherId)!;
          const sameGyroDirection = Boolean(
            bestRef.gyroAim && otherRef.gyroAim && gyroAimDistanceDeg(bestRef.gyroAim, otherRef.gyroAim) <= 25,
          );
          if (sameGyroDirection) continue;
          const differentSection = (otherRef.section || otherRef.id) !== (bestRef.section || bestRef.id);
          const margin = this.relockOpts.ambiguityMargin ?? DEFAULT_RELOCK.ambiguityMargin;
          if (differentSection && otherRes.confidence * margin >= bestRes.confidence) {
            ambiguous = true;
            break;
          }
        }
        if (!ambiguous) {
          chosen = { ref: bestRef, res: bestRes, relocked: wasLost || this.activeId !== bestRef.id };
        } else {
          this.locked = false;
          this.activeId = null;
          this.missedFrames++;
          this.coastFrames = 0;
          this.lastH = null;
          this.prevFeatures = features;
          this.prevTimeMs = timestampMs;
          return {
            visible: false, tracked: false, relocked: false, keyframeId: null, section: null,
            confidence: bestRes.confidence, homography: null, boxes: [], inliers: bestRes.inliers,
            matches: bestRes.matches, reason: 'ambiguous_scene_relock_rejected',
            keypoints: features.keypoints.length,
          };
        }
      }
    }

    // 3) Incremental frame-to-frame homography composed with last H (fast pan/tilt).
    // Bounded carry: after a few frames without a direct reference anchor the
    // lock is dropped instead of silently drifting across scenes.
    if (!chosen && activeRef && this.locked && this.prevFeatures && this.lastH && this.coastFrames < MAX_COAST_FRAMES) {
      const incr = computeSceneHomographyRelock(this.prevFeatures, features, {
        ...this.orb, ...opts,
        // Incremental frames can be blurrier: accept a slightly looser floor,
        // but still require a solid whole-scene match.
        minConfidence: Math.max(0.3, (opts.minConfidence ?? DEFAULT_RELOCK.minConfidence) * 0.8),
        minInliers: Math.max(8, (opts.minInliers ?? DEFAULT_RELOCK.minInliers) - 2),
      });
      if (incr.ok && incr.homography) {
        const H = composeH(incr.homography, this.lastH);
        const sanity = validateHomography(H, activeRef.features.width, activeRef.features.height);
        if (sanity.ok) {
          chosen = {
            ref: activeRef,
            res: {
              ok: true,
              homography: H,
              confidence: Math.min(incr.confidence, 0.7),
              inliers: incr.inliers,
              matches: incr.matches,
              inlierRatio: incr.inlierRatio,
              reprojectionError: incr.reprojectionError,
              reason: 'incremental',
              corners: projectCorners(H, activeRef.features.width, activeRef.features.height),
            },
            relocked: false,
          };
        }
      }
    }

    if (!chosen || !chosen.res.homography) {
      // No confident match: hide overlays (no ghost boxes on empty/unknown area).
      const hadLock = this.locked;
      this.locked = false;
      this.missedFrames++;
      this.coastFrames = 0;
      this.lastH = null;
      this.prevFeatures = features;
      this.prevTimeMs = timestampMs;
      for (const f of this.quadFilters.values()) f.reset();
      this.sceneQuadFilter = null;
      return {
        visible: false, tracked: false, relocked: false, keyframeId: null, section: null,
        confidence: 0, homography: null, boxes: [], inliers: 0, matches: 0,
        reason: hadLock ? 'tracking_lost_no_ghost' : 'no_confident_scene_match',
        keypoints: features.keypoints.length,
      };
    }

    const ref = chosen.ref;
    const H = chosen.res.homography!;
    const previousActive = this.activeId;
    if (this.activeId !== ref.id) {
      for (const f of this.quadFilters.values()) f.reset();
      this.sceneQuadFilter = null;
    }
    this.activeId = ref.id;
    this.locked = true;
    this.missedFrames = 0;
    if (chosen.res.reason === 'incremental') this.coastFrames++;
    else this.coastFrames = 0;
    this.lastH = H;
    this.prevTimeMs = timestampMs;
    this.prevFeatures = features;

    const rawCorners = projectCorners(H, ref.features.width, ref.features.height);
    let smoothedCorners = rawCorners;
    if (this.smooth) {
      if (!this.sceneQuadFilter) this.sceneQuadFilter = new OneEuroQuadFilter({ minCutoff: 1.2, beta: 0.012, dCutoff: 1.0 });
      const pts = this.sceneQuadFilter.filter(rawCorners, timestampMs);
      smoothedCorners = pts.flatMap((p) => [p.x, p.y]);
    }

    const boxes: ProjectedBox[] = ref.boxes.map((box) => {
      const projected = projectBoxWithHomography(box, H, ref.features.width, ref.features.height, features.width, features.height);
      if (this.smooth) {
        let qf = this.quadFilters.get(box.id);
        if (!qf) {
          qf = new OneEuroQuadFilter({ minCutoff: 1.1, beta: 0.01, dCutoff: 1.0 });
          this.quadFilters.set(box.id, qf);
        }
        const pts = qf.filter(projected.quad, timestampMs);
        projected.smoothedQuad = pts.flatMap((p) => [p.x, p.y]);
      }
      return projected;
    });

    return {
      visible: boxes.some((b) => b.visible),
      tracked: true,
      relocked: chosen.relocked || wasLost || previousActive !== ref.id,
      keyframeId: ref.id,
      section: ref.section || null,
      confidence: chosen.res.confidence,
      homography: H,
      boxes,
      inliers: chosen.res.inliers,
      matches: chosen.res.matches,
      reason: chosen.res.reason,
      keypoints: features.keypoints.length,
      rawCorners,
      smoothedCorners,
    };
  }
}

// ── Worker protocol (main thread <-> tracker Web Worker) ─────────────────────

export type TrackerWorkerRequest =
  | { type: 'init'; refs: KeyframeInput[]; options?: TrackerOptions }
  | { type: 'addKeyframe'; keyframe: KeyframeInput }
  | { type: 'frame'; gray: Uint8Array; width: number; height: number; timestampMs?: number; gyroAim?: KeyframeGyroAim }
  | { type: 'reset' };

export type TrackerWorkerResponse =
  | { type: 'ready'; keyframes: number }
  | { type: 'keyframeAdded'; id: string }
  | { type: 'result'; result: ProcessFrameResult }
  | { type: 'error'; message: string };

export function createTrackerWorkerHandler(options: TrackerOptions = {}) {
  const tracker = new MultiKeyframeSceneTracker(options);
  return (msg: TrackerWorkerRequest): TrackerWorkerResponse => {
    try {
      switch (msg.type) {
        case 'init': {
          tracker.reset();
          tracker.setKeyframes(msg.refs.map((r) => buildKeyframeReference(r, { ...(options.orb || {}), ...(msg.options?.orb || {}) })));
          return { type: 'ready', keyframes: tracker.keyframes.length };
        }
        case 'addKeyframe': {
          const ref = tracker.addKeyframe(msg.keyframe);
          return { type: 'keyframeAdded', id: ref.id };
        }
        case 'frame': {
          const result = tracker.processFrame(msg.gray, msg.width, msg.height, msg.timestampMs, msg.gyroAim);
          return { type: 'result', result };
        }
        case 'reset': {
          tracker.reset();
          return { type: 'ready', keyframes: tracker.keyframes.length };
        }
        default:
          return { type: 'error', message: `unknown tracker message: ${(msg as any)?.type}` };
      }
    } catch (err: any) {
      return { type: 'error', message: String(err?.message || err) };
    }
  };
}

// Auto-wire when loaded as a dedicated Web Worker in the browser.
const g = globalThis as any;
if (typeof g?.postMessage === 'function' && typeof g?.window === 'undefined' && typeof g?.document === 'undefined') {
  const handler = createTrackerWorkerHandler();
  g.onmessage = (ev: MessageEvent) => {
    const res = handler(ev.data as TrackerWorkerRequest);
    const transfer: Transferable[] = [];
    g.postMessage(res, transfer);
  };
}
