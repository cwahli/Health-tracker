/**
 * Contract #934 follow-up — forward-propagate scan boxes across the 3–6 s
 * scan delay.
 *
 * A scan is captured at t_capture (frame G_0) but its boxes arrive at t_now.
 * While the scan is in flight the tracker keeps matching G_0 against the live
 * frames, producing a homography H(t_capture -> t_now). On arrival the boxes
 * are warped through H so they land on the live items instead of the stale
 * capture position.
 *
 * Pure TS: no DOM, no tracker state.
 */
import type { LiveCompareManifestData } from '../components/LiveCompare/liveCompareCanvas.js';

export interface CaptureToNowTransform {
  /** 3x3 row-major homography (h33 = 1): capture pixels -> now pixels. */
  homography: number[];
  /** Processing width/height of the capture frame G_0. */
  refWidth: number;
  refHeight: number;
  /** Processing width/height of the live frame. */
  width: number;
  height: number;
}

/** Project one point through a row-major 3x3 homography. */
export function applyHomography(
  homography: number[],
  x: number,
  y: number,
): { x: number; y: number } | null {
  const H = homography;
  if (!Array.isArray(H) || H.length !== 9 || H.some((v) => !Number.isFinite(v))) return null;
  const z = H[6] * x + H[7] * y + H[8];
  if (!Number.isFinite(z) || Math.abs(z) < 1e-9) return null;
  const px = (H[0] * x + H[1] * y + H[2]) / z;
  const py = (H[3] * x + H[4] * y + H[5]) / z;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  return { x: px, y: py };
}

const clamp1000 = (v: number) => Math.max(0, Math.min(1000, Math.round(v)));

/**
 * Warp one `box_2d` [ymin, xmin, ymax, xmax] (0..1000, capture frame) into the
 * live frame. Degenerate/non-finite projections return the original box.
 */
export function warpBox2d(
  box: [number, number, number, number],
  transform: CaptureToNowTransform,
): [number, number, number, number] {
  const [ymin, xmin, ymax, xmax] = box;
  if (!Array.isArray(transform.homography) || transform.refWidth <= 0 || transform.refHeight <= 0) {
    return box;
  }
  const x0 = (xmin / 1000) * transform.refWidth;
  const y0 = (ymin / 1000) * transform.refHeight;
  const x1 = (xmax / 1000) * transform.refWidth;
  const y1 = (ymax / 1000) * transform.refHeight;
  const corners = [
    applyHomography(transform.homography, x0, y0),
    applyHomography(transform.homography, x1, y0),
    applyHomography(transform.homography, x1, y1),
    applyHomography(transform.homography, x0, y1),
  ];
  if (corners.some((c) => !c)) return box;
  const xs = corners.map((c) => c!.x);
  const ys = corners.map((c) => c!.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  if (![minX, minY, maxX, maxY].every(Number.isFinite) || maxX <= minX || maxY <= minY) return box;
  const w = transform.width > 0 ? transform.width : transform.refWidth;
  const h = transform.height > 0 ? transform.height : transform.refHeight;
  const next: [number, number, number, number] = [
    clamp1000((minY / h) * 1000),
    clamp1000((minX / w) * 1000),
    clamp1000((maxY / h) * 1000),
    clamp1000((maxX / w) * 1000),
  ];
  if (next[2] - next[0] < 2 || next[3] - next[1] < 2) return box;
  return next;
}

/** Warp every manifest box to the live frame; ids/labels/ranked are unchanged. */
export function warpManifestToNow(
  manifest: LiveCompareManifestData,
  transform: CaptureToNowTransform,
): LiveCompareManifestData {
  if (!manifest) return manifest;
  return {
    ...manifest,
    items: manifest.items.map((item) => ({
      ...item,
      box_2d: warpBox2d(item.box_2d, transform),
    })),
  };
}
