import { describe, it, expect } from 'vitest';
import {
  OneEuroFilter,
  OneEuroPointFilter,
  OneEuroQuadFilter,
  smoothTrajectory,
} from './oneEuroFilter.js';

function highFreqEnergy(values: number[]): number {
  let sum = 0;
  for (let i = 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    sum += d * d;
  }
  return sum / Math.max(1, values.length - 1);
}

describe('OneEuroFilter', () => {
  it('damps high-frequency jitter while still for a stationary signal', () => {
    const raw: number[] = [];
    for (let i = 0; i < 90; i++) {
      // deterministic 30 fps jitter around 100px
      raw.push(100 + (i % 2 === 0 ? 1 : -1) * (4 + (i % 5)));
    }
    const f = new OneEuroFilter({ minCutoff: 1.0, beta: 0.004, dCutoff: 1.0 });
    const out = raw.map((v, i) => f.filter(v, i * (1000 / 30)));
    expect(highFreqEnergy(out.slice(10))).toBeLessThan(highFreqEnergy(raw.slice(10)) * 0.35);
    expect(Math.abs(out[out.length - 1] - 100)).toBeLessThan(2);
  });

  it('tracks a fast pan responsively (small lag, no snap-back)', () => {
    const f = new OneEuroFilter({ minCutoff: 1.0, beta: 0.02, dCutoff: 1.0 });
    const out: number[] = [];
    for (let i = 0; i < 60; i++) {
      const target = i < 15 ? 0 : (i - 15) * 12; // 360 px/s pan
      out.push(f.filter(target, i * (1000 / 30)));
    }
    const actual = (59 - 15) * 12;
    const lag = Math.abs(actual - out[59]);
    expect(lag).toBeLessThan(120); // less than ~10 frames of lag at 30fps
    expect(out[59]).toBeGreaterThan(actual * 0.8);
  });

  it('is timestamp-driven and first sample passes through unchanged', () => {
    const f = new OneEuroFilter();
    expect(f.filter(42, 1000)).toBe(42);
    const a = f.filter(60, 1000 + 1000 / 30);
    expect(a).toBeGreaterThan(42);
    expect(a).toBeLessThan(60);
    f.reset();
    expect(f.filter(7, 0)).toBe(7);
  });

  it('filters 2D points and quads coherently', () => {
    const p = new OneEuroPointFilter({ minCutoff: 1.5, beta: 0.01 });
    const q = new OneEuroQuadFilter({ minCutoff: 1.5, beta: 0.01 });
    const r1 = p.filter(10, 20, 0);
    expect(r1).toEqual({ x: 10, y: 20 });
    const r2 = p.filter(12, 18, 33);
    expect(r2.x).toBeGreaterThan(10);
    expect(r2.x).toBeLessThan(12);
    const quad = q.filter([0, 0, 10, 0, 10, 10, 0, 10], 0);
    expect(quad).toHaveLength(4);
    expect(quad[2]).toEqual({ x: 10, y: 10 });
  });

  it('smooths a recorded trajectory without changing timestamps', () => {
    const samples = Array.from({ length: 20 }, (_, i) => ({
      x: 50 + (i % 2 ? 3 : -3),
      y: 80 + (i % 3 ? 2 : -2),
      t: i * 33,
    }));
    const out = smoothTrajectory(samples);
    expect(out.map((s) => s.t)).toEqual(samples.map((s) => s.t));
    expect(highFreqEnergy(out.map((s) => s.x).slice(5))).toBeLessThan(highFreqEnergy(samples.map((s) => s.x).slice(5)) * 0.5);
  });
});
