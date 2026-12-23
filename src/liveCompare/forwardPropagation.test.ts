import { describe, it, expect } from 'vitest';
import {
  applyHomography,
  warpBox2d,
  warpManifestToNow,
  type CaptureToNowTransform,
} from './forwardPropagation.js';
import { normalizeLiveCompareManifest } from '../components/LiveCompare/liveCompareCanvas.js';

const base: CaptureToNowTransform = {
  homography: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  refWidth: 480,
  refHeight: 270,
  width: 480,
  height: 270,
};

describe('forwardPropagation (#934 follow-up)', () => {
  it('is identity for an identity homography', () => {
    expect(applyHomography(base.homography, 12, 34)).toEqual({ x: 12, y: 34 });
    expect(warpBox2d([100, 200, 400, 600], base)).toEqual([100, 200, 400, 600]);
  });

  it('warps a box through a pure translation', () => {
    // Shift right by 48 px (= 10% of 480) and down by 27 px (= 10% of 270).
    const tf: CaptureToNowTransform = { ...base, homography: [1, 0, 48, 0, 1, 27, 0, 0, 1] };
    expect(warpBox2d([100, 200, 400, 600], tf)).toEqual([200, 300, 500, 700]);
  });

  it('warps a box through scale + keeps it clamped to the frame', () => {
    const tf: CaptureToNowTransform = { ...base, homography: [2, 0, 0, 0, 2, 0, 0, 0, 1] };
    // 200..600 x -> 400..1200 px of 480 => clamped to 1000.
    expect(warpBox2d([100, 200, 400, 600], tf)).toEqual([200, 400, 800, 1000]);
  });

  it('returns the original box for degenerate transforms', () => {
    expect(warpBox2d([100, 200, 400, 600], { ...base, homography: [0, 0, 0, 0, 0, 0, 0, 0, 1] }))
      .toEqual([100, 200, 400, 600]);
    expect(warpBox2d([100, 200, 400, 600], { ...base, homography: [1, 0] }))
      .toEqual([100, 200, 400, 600]);
  });

  it('warps every manifest item and preserves ids, labels and ranked detail', () => {
    const manifest = normalizeLiveCompareManifest({
      items: [
        { id: 'i1', label: 'Mustard / Moutarde', box_2d: [100, 100, 400, 500] },
        { id: 'i2', label: 'Jam / Confiture', box_2d: [500, 500, 900, 900] },
      ],
      ranked: [
        { id: 'i2', rank: 1, level: 'good', approxNutrients: { calories: 50 }, short_reason: 'Low sugar.' },
        { id: 'i1', rank: 2, level: 'warning', approxNutrients: { calories: 15 }, short_reason: 'High salt.' },
      ],
      summary: 's',
      recommendedId: 'i2',
    });
    const warped = warpManifestToNow(manifest, { ...base, homography: [1, 0, 48, 0, 1, 27, 0, 0, 1] });
    expect(warped.items.map((it) => it.id)).toEqual(['i1', 'i2']);
    expect(warped.items.map((it) => it.label)).toEqual(manifest.items.map((it) => it.label));
    expect(warped.items[0].box_2d).toEqual([200, 200, 500, 600]);
    expect(warped.ranked).toEqual(manifest.ranked);
    expect(warped.recommendedId).toBe('i2');
  });
});
