/**
 * Contract #934 — pure 2D camera motion + directional finder for Live Compare.
 *
 * The scene tracker returns a homography mapping the active keyframe's pixels
 * into the current frame. From its translation we derive how far the CAMERA
 * moved (opposite sign to scene motion: features moving down means the camera
 * moved up). Keyframes anchor the camera pose at capture time; every relock
 * re-anchors from the keyframe's capture pose, resetting accumulated drift.
 */
import type { Pose2D } from './sessionInventory.js';
import { angleDeltaDeg } from './gyroCapture.js';

export interface CameraDelta {
  /** Camera translation in viewport units (positive x = right). */
  dx: number;
  /** Camera translation in viewport units (positive y = down). */
  dy: number;
}

export type MoveDirection =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'up-left'
  | 'up-right'
  | 'down-left'
  | 'down-right';

export interface DirectionGuidance {
  direction: MoveDirection;
  arrow: string;
  /** Direction vector from current camera pose to the target world pose. */
  dx: number;
  dy: number;
  /** Viewport-unit distance to the target. */
  distance: number;
  key: 'liveCompareMoveUp' | 'liveCompareMoveDown' | 'liveCompareMoveLeft' | 'liveCompareMoveRight'
    | 'liveCompareMoveUpLeft' | 'liveCompareMoveUpRight' | 'liveCompareMoveDownLeft' | 'liveCompareMoveDownRight';
  targetKeyframeId: string | null;
  targetLocalId: string | null;
  targetRank: number | null;
  targetLabel: string;
}

export const MOVE_ARROWS: Record<MoveDirection, string> = {
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  'up-left': '↖',
  'up-right': '↗',
  'down-left': '↙',
  'down-right': '↘',
};

export const MOVE_LABEL_KEYS: Record<MoveDirection, DirectionGuidance['key']> = {
  up: 'liveCompareMoveUp',
  down: 'liveCompareMoveDown',
  left: 'liveCompareMoveLeft',
  right: 'liveCompareMoveRight',
  'up-left': 'liveCompareMoveUpLeft',
  'up-right': 'liveCompareMoveUpRight',
  'down-left': 'liveCompareMoveDownLeft',
  'down-right': 'liveCompareMoveDownRight',
};

/**
 * Derive camera translation in viewport units from a keyframe->frame
 * homography. Scene features translating by (+tx, +ty) mean the camera moved
 * by (-tx, -ty). E.g. scene features move DOWN (+ty) => camera moved UP (dy<0).
 */
export function cameraDeltaFromHomography(
  homography: number[] | null | undefined,
  refWidth: number,
  refHeight: number,
): CameraDelta {
  const w = Number(refWidth);
  const h = Number(refHeight);
  if (
    !Array.isArray(homography) ||
    homography.length < 9 ||
    !(w > 0) || !(h > 0) ||
    !Number.isFinite(homography[2]) ||
    !Number.isFinite(homography[5])
  ) {
    return { dx: 0, dy: 0 };
  }
  // #998 PR 2: measure displacement at the image centre (w/2, h/2) so pure
  // wrist roll/rotation around the centre does not trigger false displaced scans.
  const cx = w / 2;
  const cy = h / 2;
  const z = homography[6] * cx + homography[7] * cy + homography[8];
  if (!Number.isFinite(z) || Math.abs(z) < 1e-6) return { dx: 0, dy: 0 };
  const px = (homography[0] * cx + homography[1] * cy + homography[2]) / z;
  const py = (homography[3] * cx + homography[4] * cy + homography[5]) / z;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return { dx: 0, dy: 0 };
  const sceneDx = (px - cx) / w;
  const sceneDy = (py - cy) / h;
  return { dx: -sceneDx, dy: -sceneDy };
}

/**
 * Stateful camera-pose estimator anchored to keyframe capture poses.
 * Call `anchorKeyframe` when a keyframe is snapshotted, then `update` with
 * each tracker result. Relocks/starts on a new keyframe re-anchor from that
 * keyframe's capture pose so homography drift never accumulates across
 * relocks.
 */
export class SpatialPoseTracker {
  private anchors = new Map<string, Pose2D>();
  private currentPose: Pose2D = { camX: 0, camY: 0 };
  private currentKeyframeId: string | null = null;
  private relockResets = 0;
  private gyroAnchor: { aim: { yaw: number; pitch: number }; pose: Pose2D } | null = null;

  anchorKeyframe(keyframeId: string, pose: Pose2D): void {
    if (!keyframeId) return;
    this.anchors.set(keyframeId, {
      camX: Number.isFinite(pose?.camX) ? pose.camX : 0,
      camY: Number.isFinite(pose?.camY) ? pose.camY : 0,
    });
  }

  getPose(): Pose2D {
    return { camX: this.currentPose.camX, camY: this.currentPose.camY };
  }

  getActiveKeyframeId(): string | null {
    return this.currentKeyframeId;
  }

  getAnchor(keyframeId: string | null | undefined): Pose2D | null {
    if (!keyframeId) return null;
    const anchor = this.anchors.get(keyframeId);
    return anchor ? { ...anchor } : null;
  }

  getRelockResets(): number {
    return this.relockResets;
  }

  distanceFromKeyframes(pose: Pose2D = this.currentPose): number {
    if (this.anchors.size === 0) return Infinity;
    let min = Infinity;
    for (const anchor of this.anchors.values()) {
      const d = Math.hypot(pose.camX - anchor.camX, pose.camY - anchor.camY);
      if (d < min) min = d;
    }
    return min;
  }

  /** Keep pose updated from gyroscope deltas while visual tracking is lost. */
  updateFromGyro(
    aim: { yaw: number; pitch: number } | null | undefined,
    fov?: { hDeg?: number; vDeg?: number },
  ): Pose2D {
    if (!aim || !Number.isFinite(aim.yaw) || !Number.isFinite(aim.pitch)) {
      return this.getPose();
    }
    if (!this.gyroAnchor) {
      this.gyroAnchor = { aim: { yaw: aim.yaw, pitch: aim.pitch }, pose: this.getPose() };
      return this.getPose();
    }
    const hDeg = Math.max(10, Number(fov?.hDeg) || 52);
    const vDeg = Math.max(10, Number(fov?.vDeg) || 68);
    const dyaw = angleDeltaDeg(this.gyroAnchor.aim.yaw, aim.yaw);
    const dpitch = aim.pitch - this.gyroAnchor.aim.pitch;
    this.currentPose = {
      camX: this.gyroAnchor.pose.camX + dyaw / hDeg,
      camY: this.gyroAnchor.pose.camY - dpitch / vDeg,
    };
    return this.getPose();
  }

  update(args: {
    keyframeId: string | null;
    tracked: boolean;
    relocked?: boolean;
    homography: number[] | null;
    refWidth: number;
    refHeight: number;
    gyroAim?: { yaw: number; pitch: number } | null;
    fov?: { hDeg?: number; vDeg?: number };
  }): Pose2D {
    const { keyframeId, tracked, homography, refWidth, refHeight, gyroAim, fov } = args;
    if (!tracked || !keyframeId) {
      // Lost/empty frame: integrate gyro deltas when available so new keyframes
      // captured while panning do not collapse onto the old keyframe's pose.
      if (gyroAim) return this.updateFromGyro(gyroAim, fov);
      return this.getPose();
    }
    let anchor = this.anchors.get(keyframeId);
    if (!anchor) {
      anchor = { camX: this.currentPose.camX, camY: this.currentPose.camY };
      this.anchors.set(keyframeId, anchor);
    }
    const delta = cameraDeltaFromHomography(homography, refWidth, refHeight);
    const switchedKeyframe = this.currentKeyframeId !== keyframeId;
    if (args.relocked || switchedKeyframe) {
      this.relockResets += 1;
    }
    // Always anchor to the keyframe's capture pose (+ homography translation
    // from that reference frame). Relock therefore resets drift.
    this.currentKeyframeId = keyframeId;
    this.currentPose = {
      camX: anchor.camX + delta.dx,
      camY: anchor.camY + delta.dy,
    };
    if (gyroAim && Number.isFinite(gyroAim.yaw) && Number.isFinite(gyroAim.pitch)) {
      this.gyroAnchor = { aim: { yaw: gyroAim.yaw, pitch: gyroAim.pitch }, pose: this.getPose() };
    }
    return this.getPose();
  }

  reset(): void {
    this.anchors.clear();
    this.currentPose = { camX: 0, camY: 0 };
    this.currentKeyframeId = null;
    this.relockResets = 0;
    this.gyroAnchor = null;
  }
}

/** Direction from current camera pose to a target world pose. */
export function directionFromPoseToTarget(currentPose: Pose2D, targetPose: Pose2D): {
  direction: MoveDirection;
  arrow: string;
  key: DirectionGuidance['key'];
  dx: number;
  dy: number;
  distance: number;
} {
  const dx = (Number(targetPose?.camX) || 0) - (Number(currentPose?.camX) || 0);
  const dy = (Number(targetPose?.camY) || 0) - (Number(currentPose?.camY) || 0);
  const distance = Math.hypot(dx, dy);
  // Dominant axis gives predictable readable guidance; tiny thresholds avoid
  // flickering between left/up when already nearly centred.
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const eps = 0.04;
  let direction: MoveDirection;
  if (ax < eps && ay < eps) {
    direction = 'up';
  } else if (ay >= ax) {
    direction = dy < 0 ? 'up' : 'down';
  } else {
    direction = dx < 0 ? 'left' : 'right';
  }
  return {
    direction,
    arrow: MOVE_ARROWS[direction],
    key: MOVE_LABEL_KEYS[direction],
    dx,
    dy,
    distance,
  };
}

export interface TargetGuidanceInput {
  currentPose: Pose2D;
  targetPose: Pose2D;
  targetKeyframeId?: string | null;
  activeKeyframeId?: string | null;
  targetVisible?: boolean;
  targetLocalId?: string | null;
  targetRank?: number | null;
  targetLabel?: string;
}

/**
 * Decide whether the user needs directional guidance to the target item.
 * Guidance is required when the target belongs to another keyframe than the
 * active one (even if stale coordinates overlap the viewport) or when the
 * target is not visible in the active frame.
 */
export function computeTargetGuidance(input: TargetGuidanceInput): DirectionGuidance | null {
  const sameKeyframe = !!input.targetKeyframeId && input.targetKeyframeId === (input.activeKeyframeId || null);
  const visible = input.targetVisible === true;
  if (sameKeyframe && visible) return null;
  const dir = directionFromPoseToTarget(input.currentPose, input.targetPose);
  return {
    direction: dir.direction,
    arrow: dir.arrow,
    key: dir.key,
    dx: dir.dx,
    dy: dir.dy,
    distance: dir.distance,
    targetKeyframeId: input.targetKeyframeId || null,
    targetLocalId: input.targetLocalId || null,
    targetRank: input.targetRank ?? null,
    targetLabel: input.targetLabel || '',
  };
}

/**
 * Format the readable guidance label from translations; e.g.
 * `↑ Move up to find #1 Soto Ayam / Chicken Soup`.
 */
export function formatDirectionLabel(
  guidance: DirectionGuidance,
  t: Record<string, string> | undefined,
): string {
  const template = t?.[guidance.key] || `Move ${guidance.direction.replace('-', ' ')} to find {target}`;
  const target = `${guidance.targetRank != null ? `#${guidance.targetRank} ` : ''}${guidance.targetLabel || 'item'}`.trim();
  return `${guidance.arrow} ${template.replace('{target}', target)}`;
}
