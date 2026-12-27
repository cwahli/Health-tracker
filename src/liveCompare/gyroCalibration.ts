/**
 * #998 PR C — Gyro vs visual homography calibration logger (measure only).
 *
 * Does NOT change `alpha` sign in `gyroCapture.ts`; emits inferred sign data
 * when ORB is confidently locked so a real phone trace confirms the sign before
 * altering orientation math.
 */

import { angleDeltaDeg, type YawPitch } from './gyroCapture.js';

export interface GyroVisualCalibrationSample {
  dAlphaDeg: number;
  dPitchDeg: number;
  visDxNorm: number;
  visDyNorm: number;
  inferredAlphaSign: -1 | 1;
  inferredPitchSign: -1 | 1 | 0;
}

function projectCentre(H: number[], w: number, h: number): { x: number; y: number } | null {
  if (!Array.isArray(H) || H.length !== 9) return null;
  const cx = w / 2;
  const cy = h / 2;
  const denom = H[6] * cx + H[7] * cy + H[8];
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-6) return null;
  const x = (H[0] * cx + H[1] * cy + H[2]) / denom;
  const y = (H[3] * cx + H[4] * cy + H[5]) / denom;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: x / w, y: y / h };
}

export function computeGyroVisualCalibration(args: {
  prevGyro: YawPitch;
  curGyro: YawPitch;
  prevHomography: number[];
  curHomography: number[];
  refWidth: number;
  refHeight: number;
  minAlphaDeg?: number;
}): GyroVisualCalibrationSample | null {
  const minDeg = Math.max(1, Number(args.minAlphaDeg) || 4);
  const dAlphaDeg = angleDeltaDeg(args.prevGyro.yaw, args.curGyro.yaw);
  const dPitchDeg = Number(args.curGyro.pitch) - Number(args.prevGyro.pitch);
  if (Math.abs(dAlphaDeg) < minDeg) return null;

  const p0 = projectCentre(args.prevHomography, args.refWidth, args.refHeight);
  const p1 = projectCentre(args.curHomography, args.refWidth, args.refHeight);
  if (!p0 || !p1) return null;

  const visDxNorm = p1.x - p0.x;
  const visDyNorm = p1.y - p0.y;
  if (Math.abs(visDxNorm) < 0.01) return null;

  const inferredAlphaSign: -1 | 1 = dAlphaDeg * visDxNorm < 0 ? -1 : 1;
  const inferredPitchSign: -1 | 1 | 0 = Math.abs(dPitchDeg) >= 2 && Math.abs(visDyNorm) >= 0.01
    ? (dPitchDeg * visDyNorm < 0 ? -1 : 1)
    : 0;

  return {
    dAlphaDeg: Math.round(dAlphaDeg * 100) / 100,
    dPitchDeg: Math.round(dPitchDeg * 100) / 100,
    visDxNorm: Math.round(visDxNorm * 1000) / 1000,
    visDyNorm: Math.round(visDyNorm * 1000) / 1000,
    inferredAlphaSign,
    inferredPitchSign,
  };
}
