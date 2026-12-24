/**
 * Contract #934 / polish pass — pure handoff helpers for Live Compare.
 *
 * Keeps frame capture sizing, fresh-frame capture and the Photo Compare /
 * Full Analysis draft seed deterministic and testable without a DOM.
 */

/** Default long edge for scan / frozen frame capture (menu stills / tests). */
export const DEFAULT_SCAN_LONG_EDGE = 1024;
/** Contract #974 M3 — M2 live-video winner resolution split: 512px shelf pan, 1024px menu still. */
export const LIVE_COMPARE_SHELF_SCAN_LONG_EDGE = 512;
export const LIVE_COMPARE_MENU_SCAN_LONG_EDGE = 1024;

export interface CaptureDimensions {
  width: number;
  height: number;
  scale: number;
}

/** Compute the downscaled capture canvas size for a video frame. */
export function computeCaptureDimensions(
  videoWidth: number,
  videoHeight: number,
  longEdge: number = DEFAULT_SCAN_LONG_EDGE,
): CaptureDimensions | null {
  if (!(videoWidth > 0) || !(videoHeight > 0)) return null;
  const edge = longEdge > 0 ? longEdge : DEFAULT_SCAN_LONG_EDGE;
  const scale = Math.min(1, edge / Math.max(videoWidth, videoHeight));
  return {
    width: Math.max(2, Math.round(videoWidth * scale)),
    height: Math.max(2, Math.round(videoHeight * scale)),
    scale,
  };
}

export interface CaptureVideoLike {
  readyState?: number;
  videoWidth?: number;
  videoHeight?: number;
}

export interface CaptureCanvasLike {
  width: number;
  height: number;
  getContext(type: string): { drawImage: (...args: any[]) => void } | null;
  toDataURL(type?: string, quality?: number): string;
}

/**
 * Capture the current video frame synchronously and return its JPEG data URL.
 * Returns null when the video is not ready or the canvas is unavailable.
 */
export function captureVideoFrameDataUrl(
  video: CaptureVideoLike | null | undefined,
  getCanvas: () => CaptureCanvasLike | null,
  longEdge: number = DEFAULT_SCAN_LONG_EDGE,
  quality = 0.86,
): string | null {
  if (!video || (video.readyState ?? 0) < 2 || !video.videoWidth || !video.videoHeight) {
    return null;
  }
  const dims = computeCaptureDimensions(video.videoWidth, video.videoHeight, longEdge);
  if (!dims) return null;
  const canvas = getCanvas();
  if (!canvas) return null;
  canvas.width = dims.width;
  canvas.height = dims.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', quality);
}

export interface LiveCompareCompareHandoffArgs {
  frozenFrameDataUrl?: string;
  itemLabel?: string;
}

export interface LiveCompareCompareHandoff {
  prefillMessage: string;
  job: {
    kind: 'food_compare';
    lockedModeFamily: 'D';
    mode: 'compare';
    status: 'draft';
    inputSnapshot: {
      text: string;
      imageRefs: string[];
      hasImage: boolean;
      itemLabel?: string;
      handoffSource: 'live-compare';
    };
    photoUrl?: string;
  };
}

/**
 * Build the seeded `food_compare` draft job + composer prefill for the
 * Freeze → Photo Compare / Full Analysis handoff.
 */
export function buildLiveCompareCompareHandoff(
  args: LiveCompareCompareHandoffArgs,
): LiveCompareCompareHandoff {
  const itemLabel = typeof args.itemLabel === 'string' ? args.itemLabel.trim() : '';
  const frozenFrameDataUrl = args.frozenFrameDataUrl || undefined;
  const prefillMessage = itemLabel
    ? `Compare this item in the photo: ${itemLabel}`
    : 'Compare this meal photo.';
  return {
    prefillMessage,
    job: {
      kind: 'food_compare',
      lockedModeFamily: 'D',
      mode: 'compare',
      status: 'draft',
      inputSnapshot: {
        text: prefillMessage,
        imageRefs: [],
        hasImage: !!frozenFrameDataUrl,
        ...(itemLabel ? { itemLabel } : {}),
        handoffSource: 'live-compare',
      },
      ...(frozenFrameDataUrl ? { photoUrl: frozenFrameDataUrl } : {}),
    },
  };
}
