/**
 * #998 PR C — Stationary gyro hold for last confidently tracked boxes.
 *
 * Close-up shallow-DOF bowls can momentarily dip below ORB's strict relock
 * threshold (without lowering that threshold). While the phone gyro confirms
 * the user is still aiming within `maxStationaryShiftDeg` (default 3.5 deg) of
 * the last tracked pose, keep the last boxes visible instead of flashing them
 * to "out of view". The instant the phone moves past the threshold, blurs, or
 * relocks, the hold releases.
 */

import { shiftDegrees, type YawPitch } from './gyroCapture.js';

export const DEFAULT_MAX_STATIONARY_SHIFT_DEG = 3.5;

export interface HeldProjectedBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  visible?: boolean;
}

export interface StationaryHoldResolveResult<T extends HeldProjectedBox = HeldProjectedBox> {
  holding: boolean;
  keyframeId: string | null;
  projected: T[];
  shiftDeg: number | null;
  /** True only on the call that transitioned active/inactive state. */
  transitioned: boolean;
}

interface StoredHoldState<T extends HeldProjectedBox> {
  keyframeId: string;
  projected: T[];
  gyroAim: YawPitch;
  storedAtMs: number;
}

export class StationaryBoxHold<T extends HeldProjectedBox = HeldProjectedBox> {
  private readonly maxShiftDeg: number;
  private stored: StoredHoldState<T> | null = null;
  private active = false;

  constructor(options: { maxStationaryShiftDeg?: number } = {}) {
    const v = Number(options.maxStationaryShiftDeg);
    this.maxShiftDeg = Number.isFinite(v) && v > 0 ? v : DEFAULT_MAX_STATIONARY_SHIFT_DEG;
  }

  get isHolding(): boolean {
    return this.active && this.stored !== null;
  }

  clear(): void {
    this.stored = null;
    this.active = false;
  }

  noteTracked(args: {
    keyframeId: string;
    projected: T[];
    gyroAim: YawPitch | null | undefined;
    nowMs?: number;
  }): void {
    if (!args.keyframeId || !Array.isArray(args.projected) || args.projected.length === 0) return;
    if (!args.gyroAim || !Number.isFinite(args.gyroAim.yaw) || !Number.isFinite(args.gyroAim.pitch)) return;
    this.stored = {
      keyframeId: args.keyframeId,
      projected: args.projected.map((b) => ({ ...b })),
      gyroAim: { yaw: args.gyroAim.yaw, pitch: args.gyroAim.pitch },
      storedAtMs: Number.isFinite(args.nowMs) ? Number(args.nowMs) : Date.now(),
    };
    this.active = false;
  }

  resolve(args: {
    tracked: boolean;
    overlayBlurred: boolean;
    currentGyroAim: YawPitch | null | undefined;
    nowMs?: number;
  }): StationaryHoldResolveResult<T> {
    const wasActive = this.active;
    if (args.tracked) {
      this.active = false;
      return { holding: false, keyframeId: null, projected: [], shiftDeg: null, transitioned: wasActive };
    }
    if (
      args.overlayBlurred
      || !this.stored
      || !args.currentGyroAim
      || !Number.isFinite(args.currentGyroAim.yaw)
      || !Number.isFinite(args.currentGyroAim.pitch)
    ) {
      this.stored = null;
      this.active = false;
      return { holding: false, keyframeId: null, projected: [], shiftDeg: null, transitioned: wasActive };
    }

    const shiftDeg = shiftDegrees(this.stored.gyroAim, args.currentGyroAim);
    if (shiftDeg <= this.maxShiftDeg) {
      this.active = true;
      return {
        holding: true,
        keyframeId: this.stored.keyframeId,
        projected: this.stored.projected,
        shiftDeg: Math.round(shiftDeg * 100) / 100,
        transitioned: !wasActive,
      };
    }

    this.stored = null;
    this.active = false;
    return {
      holding: false,
      keyframeId: null,
      projected: [],
      shiftDeg: Math.round(shiftDeg * 100) / 100,
      transitioned: wasActive,
    };
  }
}
