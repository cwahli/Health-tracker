import { describe, expect, it } from 'vitest';
import { matchUntrackedFrameToKeyframe } from './untrackedKeyframeMatch.js';
import { SessionInventory } from './sessionInventory.js';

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

/**
 * Render two visually similar adjacent pantry-shelf scenes: identical white wall,
 * wooden shelf band, and 3 tall metal-lid glass jars in the exact same slots,
 * but DIFFERENT interior textures & fill heights per jar.
 */
function makeAdjacentJarRow(w: number, h: number, row: 'A' | 'B'): Uint8Array {
  const buf = new Uint8Array(w * h);
  const jars = row === 'A'
    ? [
        // Row A: chickpeas (high dotted), vertical spaghetti (tall stripes), dark star anise (low dark lumpy)
        { x0: 0.06, x1: 0.31, top: 0.30, bot: 0.80, fillTop: 0.52, mode: 'dots' as const },
        { x0: 0.36, x1: 0.63, top: 0.26, bot: 0.80, fillTop: 0.36, mode: 'stripes' as const },
        { x0: 0.68, x1: 0.94, top: 0.28, bot: 0.80, fillTop: 0.56, mode: 'dark_lumps' as const },
      ]
    : [
        // Row B: green mung beans (low fine speckles), corn/split peas (high bright diagonal), black-eyed peas (mid light/dark grid)
        { x0: 0.06, x1: 0.31, top: 0.30, bot: 0.80, fillTop: 0.64, mode: 'dark_lumps' as const },
        { x0: 0.36, x1: 0.63, top: 0.26, bot: 0.80, fillTop: 0.44, mode: 'dots' as const },
        { x0: 0.68, x1: 0.94, top: 0.28, bot: 0.80, fillTop: 0.38, mode: 'stripes' as const },
      ];

  for (let y = 0; y < h; y += 1) {
    const ny = y / h;
    for (let x = 0; x < w; x += 1) {
      const nx = x / w;
      // Shared bright wall + dark wood shelf band (creates strong global background correlation!)
      let v = ny >= 0.80 ? 82 + Math.round(6 * Math.sin(x * 0.2)) : 230;
      for (const j of jars) {
        if (nx >= j.x0 && nx <= j.x1 && ny >= j.top && ny <= j.bot) {
          // Shared metal lid
          if (ny < j.top + 0.06) {
            v = 115 + Math.round(20 * Math.cos((nx - j.x0) * 28));
          } else if (nx < j.x0 + 0.015 || nx > j.x1 - 0.015) {
            // Shared vertical glass rim
            v = 165;
          } else if (ny < j.fillTop) {
            // Empty upper glass
            v = 212;
          } else {
            // Distinct contents inside the jar
            if (j.mode === 'dots') {
              v = 158 + Math.round(40 * Math.sin(x * 1.1) * Math.cos(y * 1.1));
            } else if (j.mode === 'stripes') {
              v = 155 + Math.round(45 * Math.sin(x * 1.7 + y * 0.08));
            } else {
              v = 65 + Math.round(32 * Math.sin(x * 0.7) * Math.sin(y * 0.65));
            }
          }
          break;
        }
      }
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

  it('does not false-match or merge two similar-looking adjacent jar rows sharing wall, shelf, and lid geometry', () => {
    const w = 160;
    const h = 120;
    const rowA = makeAdjacentJarRow(w, h, 'A');
    const rowB = makeAdjacentJarRow(w, h, 'B');
    const jarBoxes: Array<[number, number, number, number]> = [
      [300, 60, 800, 310],
      [260, 360, 800, 630],
      [280, 680, 800, 940],
    ];
    const match = matchUntrackedFrameToKeyframe({
      prevGray: rowA,
      prevWidth: w,
      prevHeight: h,
      prevItems: [
        { itemId: 'kf_1_r6_1', box_2d: jarBoxes[0] },
        { itemId: 'kf_1_r6_2', box_2d: jarBoxes[1] },
        { itemId: 'kf_1_r6_3', box_2d: jarBoxes[2] },
      ],
      curGray: rowB,
      curWidth: w,
      curHeight: h,
    });
    if (match.matched) {
      console.log('FALSE_MATCH_ADJACENT_JARS:', JSON.stringify(match));
    }
    expect(match.matched).toBe(false);
    expect(match.projectedBoxesByItemId).toEqual({});

    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'kf_1',
      items: [
        { name: 'dried chickpeas', edible: true, category: 'pantry_ingredient', confidence: 0.9, box_2d: jarBoxes[0], region: 'whole', frame_id: 'kf_1', source: 'whole' },
        { name: 'dried spaghetti', edible: true, category: 'pantry_ingredient', confidence: 0.9, box_2d: jarBoxes[1], region: 'whole', frame_id: 'kf_1', source: 'whole' },
        { name: 'dried star anise', edible: true, category: 'pantry_ingredient', confidence: 0.85, box_2d: jarBoxes[2], region: 'whole', frame_id: 'kf_1', source: 'whole' },
      ],
      pose: { camX: 0, camY: 0 },
      captureAim: { yaw: 0, pitch: 0 },
      captureFov: { hDeg: 52, vDeg: 68 },
    });
    inv.addReg6Frame({
      frameId: 'kf_2',
      items: [
        { name: 'green mung beans', edible: true, category: 'pantry_ingredient', confidence: 0.9, box_2d: jarBoxes[0], region: 'whole', frame_id: 'kf_2', source: 'whole' },
        { name: 'yellow split peas', edible: true, category: 'pantry_ingredient', confidence: 0.9, box_2d: jarBoxes[1], region: 'whole', frame_id: 'kf_2', source: 'whole' },
        { name: 'black-eyed peas', edible: true, category: 'pantry_ingredient', confidence: 0.85, box_2d: jarBoxes[2], region: 'whole', frame_id: 'kf_2', source: 'whole' },
      ],
      pose: { camX: 1, camY: 0 },
      projectedBoxesByItemId: match.projectedBoxesByItemId,
      captureAim: { yaw: -60, pitch: 0 },
      captureFov: { hDeg: 52, vDeg: 68 },
    });
    expect(inv.list()).toHaveLength(6);
  });
});
