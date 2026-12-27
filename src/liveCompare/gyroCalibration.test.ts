import { describe, expect, it } from 'vitest';
import { computeGyroVisualCalibration } from './gyroCalibration.js';

describe('computeGyroVisualCalibration (#998 PR C)', () => {
  it('infers negative alpha sign when positive yaw shifts tracked centre left', () => {
    const H0 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const H1 = [1, 0, -48, 0, 1, 0, 0, 0, 1]; // -10% X on 480px wide frame
    const s = computeGyroVisualCalibration({
      prevGyro: { yaw: 100, pitch: -20 },
      curGyro: { yaw: 108, pitch: -20 },
      prevHomography: H0,
      curHomography: H1,
      refWidth: 480,
      refHeight: 270,
    });
    expect(s).not.toBeNull();
    expect(s!.dAlphaDeg).toBe(8);
    expect(s!.visDxNorm).toBeCloseTo(-0.1, 2);
    expect(s!.inferredAlphaSign).toBe(-1);
  });

  it('ignores tiny gyro deltas under 4 deg', () => {
    const H0 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const H1 = [1, 0, -30, 0, 1, 0, 0, 0, 1];
    expect(computeGyroVisualCalibration({
      prevGyro: { yaw: 10, pitch: 0 },
      curGyro: { yaw: 12, pitch: 0 },
      prevHomography: H0,
      curHomography: H1,
      refWidth: 480,
      refHeight: 270,
    })).toBeNull();
  });
});
