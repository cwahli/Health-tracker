import { describe, expect, it } from 'vitest';
import { matchUntrackedFrameToKeyframe } from './untrackedKeyframeMatch.js';

function makeBowlScene(w: number, h: number, shiftX = 0, shiftY = 0): Uint8Array {
  const buf = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const sx = x - shiftX;
      const sy = y - shiftY;
      // Soft table + bright bowl + dark rice blob + back plate (low ORB corners, strong NCC)
      let v = 90 + Math.round(12 * Math.sin(sx * 0.05) + 8 * Math.cos(sy * 0.06));
      const dBowl = Math.hypot((sx - w * 0.45) / (w * 0.22), (sy - h * 0.62) / (h * 0.2));
      if (dBowl < 1.0) v = Math.round(215 - 50 * dBowl);
      const dRice = Math.hypot((sx - w * 0.36) / (w * 0.08), (sy - h * 0.58) / (h * 0.07));
      if (dRice < 1.0) v = 65;
      const dPlate = Math.hypot((sx - w * 0.65) / (w * 0.16), (sy - h * 0.3) / (h * 0.09));
      if (dPlate < 1.0) v = Math.round(180 - 40 * dPlate);
      buf[y * w + x] = Math.max(0, Math.min(255, v));
    }
  }
  return buf;
}

describe('matchUntrackedFrameToKeyframe (#998 PR C)', () => {
  it('recovers shifted close-up bowl boxes via NCC/ORB when tracker is untracked', () => {
    const w = 160;
    const h = 120;
    const prev = makeBowlScene(w, h, 0, 0);
    const cur = makeBowlScene(w, h, 16, -6); // +10% X, -5% Y shift
    const res = matchUntrackedFrameToKeyframe({
      prevGray: prev,
      prevWidth: w,
      prevHeight: h,
      prevItems: [
        { itemId: 'bowl', box_2d: [420, 230, 820, 670] },
        { itemId: 'plate', box_2d: [210, 490, 390, 810] },
      ],
      curGray: cur,
      curWidth: w,
      curHeight: h,
    });

    expect(res.matched).toBe(true);
    expect(['orb_shift', 'ncc_shift']).toContain(res.method);
    expect(res.dx).toBeGreaterThan(0.06);
    expect(res.dx).toBeLessThan(0.14);
    expect(res.dy).toBeLessThan(-0.01);
    expect(res.projectedBoxesByItemId.bowl).toBeDefined();
    expect(res.projectedBoxesByItemId.plate).toBeDefined();
  });

  it('rejects blank flat frames (no ghost matching on empty walls)', () => {
    const w = 120;
    const h = 90;
    const flat1 = new Uint8Array(w * h).fill(140);
    const flat2 = new Uint8Array(w * h).fill(142);
    const res = matchUntrackedFrameToKeyframe({
      prevGray: flat1,
      prevWidth: w,
      prevHeight: h,
      prevItems: [{ itemId: 'a', box_2d: [200, 200, 600, 600] }],
      curGray: flat2,
      curWidth: w,
      curHeight: h,
    });
    expect(res.matched).toBe(false);
    expect(res.projectedBoxesByItemId).toEqual({});
  });
});
