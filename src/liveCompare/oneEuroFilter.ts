/**
 * Contract #934 / M0b #936 — One-Euro filter for live spatial tracking.
 *
 * Smooths fingertip/camera jitter from homography-projected overlay geometry
 * while staying responsive to fast pans (Casiez et al., CHI 2012). Pure TS,
 * frame-rate independent, usable in the main thread, a Web Worker, or Node.
 */

export interface OneEuroConfig {
  /** Minimum cutoff frequency in Hz (lower = smoother when still). */
  minCutoff?: number;
  /** Speed coefficient (higher = follows fast motion more closely). */
  beta?: number;
  /** Cutoff frequency for the derivative estimate in Hz. */
  dCutoff?: number;
}

const DEFAULTS: Required<OneEuroConfig> = {
  minCutoff: 1.0,
  beta: 0.007,
  dCutoff: 1.0,
};

function smoothingFactor(dtSec: number, cutoffHz: number): number {
  const tau = 1 / (2 * Math.PI * Math.max(1e-6, cutoffHz));
  return 1 / (1 + tau / Math.max(1e-6, dtSec));
}

function alphaDt(dtSec: number, cutoffHz: number): number {
  return smoothingFactor(dtSec, cutoffHz);
}

/** Scalar One-Euro filter. Timestamps are in milliseconds. */
export class OneEuroFilter {
  private cfg: Required<OneEuroConfig>;
  private hasPrev = false;
  private prevValue = 0;
  private prevTimeMs = 0;
  private prevDeriv = 0;

  constructor(config: OneEuroConfig = {}) {
    this.cfg = { ...DEFAULTS, ...config };
  }

  get lastValue(): number | null {
    return this.hasPrev ? this.prevValue : null;
  }

  reset(): void {
    this.hasPrev = false;
    this.prevValue = 0;
    this.prevTimeMs = 0;
    this.prevDeriv = 0;
  }

  filter(value: number, timestampMs: number): number {
    if (!Number.isFinite(value)) {
      return this.hasPrev ? this.prevValue : 0;
    }
    if (!this.hasPrev) {
      this.hasPrev = true;
      this.prevValue = value;
      this.prevTimeMs = timestampMs;
      this.prevDeriv = 0;
      return value;
    }
    // Clamp dt so a long pause does not make the derivative explode or freeze.
    const dtMs = Math.max(1, timestampMs - this.prevTimeMs);
    const dt = dtMs / 1000;
    const rawDeriv = (value - this.prevValue) / dt;
    const aD = alphaDt(dt, this.cfg.dCutoff);
    const deriv = aD * rawDeriv + (1 - aD) * this.prevDeriv;
    const cutoff = this.cfg.minCutoff + this.cfg.beta * Math.abs(deriv);
    const a = alphaDt(dt, cutoff);
    const filtered = a * value + (1 - a) * this.prevValue;

    this.prevValue = filtered;
    this.prevTimeMs = timestampMs;
    this.prevDeriv = deriv;
    return filtered;
  }
}

export interface FilteredPoint {
  x: number;
  y: number;
}

/** 2D point filter (two independent scalar One-Euro filters). */
export class OneEuroPointFilter {
  private fx: OneEuroFilter;
  private fy: OneEuroFilter;

  constructor(config: OneEuroConfig = {}) {
    this.fx = new OneEuroFilter(config);
    this.fy = new OneEuroFilter(config);
  }

  filter(x: number, y: number, timestampMs: number): FilteredPoint {
    return {
      x: this.fx.filter(x, timestampMs),
      y: this.fy.filter(y, timestampMs),
    };
  }

  reset(): void {
    this.fx.reset();
    this.fy.reset();
  }
}

/** 4-corner polygon filter (useful for projected item boxes / scene quads). */
export class OneEuroQuadFilter {
  private points: OneEuroPointFilter[];

  constructor(config: OneEuroConfig = {}) {
    this.points = [new OneEuroPointFilter(config), new OneEuroPointFilter(config), new OneEuroPointFilter(config), new OneEuroPointFilter(config)];
  }

  filter(quad: ArrayLike<number>, timestampMs: number): FilteredPoint[] {
    // quad = [x0,y0, x1,y1, x2,y2, x3,y3]
    const out: FilteredPoint[] = [];
    for (let i = 0; i < 4; i++) {
      out.push(this.points[i].filter(quad[i * 2], quad[i * 2 + 1], timestampMs));
    }
    return out;
  }

  reset(): void {
    for (const p of this.points) p.reset();
  }
}

/** Convenience: smooth a recorded point trajectory (offline benchmark / tests). */
export function smoothTrajectory(
  samples: Array<{ x: number; y: number; t: number }>,
  config: OneEuroConfig = {},
): Array<{ x: number; y: number; t: number }> {
  const f = new OneEuroPointFilter(config);
  return samples.map((s) => {
    const p = f.filter(s.x, s.y, s.t);
    return { x: p.x, y: p.y, t: s.t };
  });
}
