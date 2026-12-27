import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import LiveCompareOverlay, {
  DEFAULT_REG6_SCAN_MODEL,
  buildReg6LiveManifest,
  compactFoodLogsForLiveCompare,
  compactProfileForLiveCompare,
  buildTapIdentifyRequestBody,
  collectKnownLabels,
  computeReg6MinDisplacement,
  computeReg6ScanSpacingMs,
  decideReg6ManifestCommit,
  isOverlayClosedAbort,
  isStalePanAbort,
  isReg6CompletePayload,
  isReg6RankedPayload,
  isReg6TargetVisibleOnScreen,
  mergeTapItemIntoManifest,
  resolveProjectedBoxesForManifest,
  resolveShelfSectionKey,
  shouldHoldActiveBoxesOnUntracked,
  scanModelLabel,
  shouldPreservePopulatedManifestOnEmptyReg6,
  shouldSuppressReg6AutoScan,
  shortVoiceEngineLabel,
  summarizeInventoryItems,
} from './LiveCompareOverlay';
import { shouldCancelStalePanScan } from '../../liveCompare/reg6RuntimeHelpers';
import { SessionInventory } from '../../liveCompare/sessionInventory';
import { en } from '../../utils/translations/en';
import { id } from '../../utils/translations/id';
import { fr } from '../../utils/translations/fr';
import { zh } from '../../utils/translations/zh';
import {
  normalizeLiveCompareManifest,
  handleCompareLiveToolCall,
  buildOverlayDisplayBoxes,
  canvasPointToVideoPoint,
  videoBoxesToCanvasBoxes,
  computeCoverRect,
  canvasPointToVideoPointCover,
  videoBoxesToCanvasBoxesCover,
  resolveV10VisibleLabels,
  dedupeVisibleVsOutOfViewItems,
  resolveV10TrackedViewBoxes,
  resolveHighlightIds,
  levelColor,
  formatCompactNutrition,
  drawLiveCompareOverlay,
  computeOffscreenEdgeArrow,
  type OverlayDisplayBox,
} from './liveCompareCanvas';
import {
  DEFAULT_SCAN_LONG_EDGE,
  buildLiveCompareCompareHandoff,
  captureVideoFrameDataUrl,
  computeCaptureDimensions,
} from './liveCompareHandoff';
import { computePercentile, summarizeHighlightLatency } from './liveCompareMetrics';
import { shouldActivateScanResult } from '../../liveCompare/movingScan';

const esc = (value: string) => value.replace(/&/g, '&amp;');

const MANIFEST = normalizeLiveCompareManifest({
  items: [
    { id: 'i1', label: 'Nasi Uduk / Coconut Rice', box_2d: [100, 50, 500, 450] },
    { id: 'i2', label: 'Soto Ayam / Chicken Soup', box_2d: [520, 520, 900, 950] },
  ],
  ranked: [
    { id: 'i2', rank: 1, level: 'good', approxNutrients: { calories: 260, protein: 24, sodium: 680 }, short_reason: 'High protein, lower sodium.' },
    { id: 'i1', rank: 2, level: 'warning', approxNutrients: { calories: 420, carbohydrates: 58, sodium: 840 }, short_reason: 'Higher refined carbs and sodium.' },
  ],
  summary: 'Soto Ayam is the better choice.',
  recommendedId: 'i2',
});

describe('collectKnownLabels (#934 Step 2 knownLabels prompt reuse)', () => {
  it('returns recent mapped labels, de-duplicated and without generics', () => {
    const manifest = normalizeLiveCompareManifest({
      items: [
        { id: 'i1', label: 'Sausage / Saucisson', box_2d: [100, 100, 300, 300] },
        { id: 'i2', label: 'Jam / Confiture', box_2d: [400, 400, 600, 600] },
        { id: 'i3', label: 'Ramekin / Small Cup', box_2d: [700, 700, 800, 800] },
      ],
      ranked: [{ id: 'i1', rank: 1, level: 'neutral', approxNutrients: {}, short_reason: '' }],
      summary: 's',
      recommendedId: 'i1',
    });
    const inventory = new SessionInventory();
    inventory.addScan({
      keyframeId: 'kf_1',
      section: 'top',
      manifest,
      pose: { camX: 0, camY: 0 },
      frameQuality: 0.9,
    });
    inventory.addScanningPlaceholder({ keyframeId: 'kf_2', pose: { camX: 1, camY: 1 }, label: 'Scanning…' });
    const labels = collectKnownLabels(inventory);
    expect(labels).toContain('Sausage / Saucisson');
    expect(labels).toContain('Jam / Confiture');
    expect(labels).not.toContain('Ramekin / Small Cup');
    expect(labels).not.toContain('Scanning…');
  });

  it('is empty for no inventory and caps at 25 labels', () => {
    expect(collectKnownLabels(null)).toEqual([]);
    const inventory = new SessionInventory();
    const items = Array.from({ length: 40 }, (_, i) => ({
      id: `i${i}`,
      label: `Item ${i} / Article ${i}`,
      box_2d: [10, 10, 20, 20] as [number, number, number, number],
    }));
    inventory.addScan({
      keyframeId: 'kf_1',
      section: 'top',
      manifest: normalizeLiveCompareManifest({
        items,
        ranked: [],
        summary: 's',
        recommendedId: 'i0',
      }),
      pose: { camX: 0, camY: 0 },
    });
    expect(collectKnownLabels(inventory)).toHaveLength(25);
  });
});

describe('LiveCompareOverlay', () => {
  it('renders the live overlay shell with Freeze & Compare and Photo Compare fallback', () => {
    const html = renderToStaticMarkup(
      <LiveCompareOverlay isOpen={true} onClose={() => {}} language="en" />,
    );
    expect(html).toContain('data-testid="live-compare-overlay"');
    expect(html).toContain(en.liveCompareTitle);
    expect(html).toContain(esc(en.liveCompareFreeze));
    expect(html).toContain(en.liveComparePhotoCompare);
    expect(html).toContain(en.liveCompareRescan);
    expect(html).toContain('data-testid="live-compare-video"');
    expect(html).toContain('data-testid="live-compare-canvas"');
    // Polish pass: highlight latency telemetry + 1024px default scan long edge.
    expect(html).toContain('data-last-highlight-latency-ms=""');
    expect(html).toContain('data-highlight-latency-p95-ms=""');
    expect(html).toContain('data-highlight-latency-count="0"');
    expect(html).toContain('data-scan-long-edge="1024"');
    // Desktop / Playwright fallback: no sensor inventing an aim on first paint.
    expect(html).toContain('data-gyro-sensor="false"');
    expect(html).toContain('data-gyro-aim=""');
  });

  it('ships localized Scanning / Coarse / Confirmed confidence labels in every pack', () => {
    for (const pack of [en, id, fr, zh] as Record<string, string>[]) {
      expect(pack.liveCompareConfidenceScanning).toBeTruthy();
      expect(pack.liveCompareConfidenceCoarse).toBeTruthy();
      expect(pack.liveCompareConfidenceConfirmed).toBeTruthy();
    }
    const html = renderToStaticMarkup(
      <LiveCompareOverlay isOpen={true} onClose={() => {}} language="fr" />,
    );
    expect(html).toContain('data-testid="live-compare-overlay"');
  });

  it('allows overriding the scan capture long edge while defaulting to 1024px', () => {
    expect(DEFAULT_SCAN_LONG_EDGE).toBe(1024);
    const html = renderToStaticMarkup(
      <LiveCompareOverlay isOpen={true} onClose={() => {}} language="en" scanLongEdge={1280} />,
    );
    expect(html).toContain('data-scan-long-edge="1280"');
    expect(html).not.toContain('data-scan-long-edge="1024"');
  });

  it('computes 1024px long-edge capture dimensions and honours the prop override', () => {
    expect(computeCaptureDimensions(1920, 1080)).toEqual({ width: 1024, height: 576, scale: 1024 / 1920 });
    expect(computeCaptureDimensions(1080, 1920)).toEqual({ width: 576, height: 1024, scale: 1024 / 1920 });
    expect(computeCaptureDimensions(640, 480)).toEqual({ width: 640, height: 480, scale: 1 });
    expect(computeCaptureDimensions(1920, 1080, 1280)).toEqual({ width: 1280, height: 720, scale: 1280 / 1920 });
    expect(computeCaptureDimensions(0, 1080)).toBeNull();
  });

  it('returns a freshly captured dataUrl synchronously rather than a stale frozen state', () => {
    const drawCalls: any[] = [];
    const fakeVideo = { readyState: 4, videoWidth: 1920, videoHeight: 1080 };
    const fakeCanvas: any = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: (...args: unknown[]) => drawCalls.push(args) }),
      toDataURL: () => 'data:image/jpeg;base64,FRESH_FRAME',
    };
    const captured = captureVideoFrameDataUrl(fakeVideo, () => fakeCanvas, DEFAULT_SCAN_LONG_EDGE);
    expect(captured).toBe('data:image/jpeg;base64,FRESH_FRAME');
    expect(fakeCanvas.width).toBe(1024);
    expect(fakeCanvas.height).toBe(576);
    expect(drawCalls).toHaveLength(1);
    expect(captureVideoFrameDataUrl({ readyState: 1, videoWidth: 1920, videoHeight: 1080 }, () => fakeCanvas)).toBeNull();
  });

  it('seeds the AppShell photo-compare handoff with the captured frame and item label', () => {
    const handoff = buildLiveCompareCompareHandoff({
      frozenFrameDataUrl: 'data:image/jpeg;base64,FRESH_FRAME',
      itemLabel: 'Soto Ayam / Chicken Soup',
    });
    expect(handoff.prefillMessage).toContain('Soto Ayam / Chicken Soup');
    expect(handoff.job.kind).toBe('food_compare');
    expect(handoff.job.lockedModeFamily).toBe('D');
    expect(handoff.job.status).toBe('draft');
    expect(handoff.job.photoUrl).toBe('data:image/jpeg;base64,FRESH_FRAME');
    expect(handoff.job.inputSnapshot.hasImage).toBe(true);
    expect(handoff.job.inputSnapshot.itemLabel).toBe('Soto Ayam / Chicken Soup');
    expect(handoff.job.inputSnapshot.text).toBe(handoff.prefillMessage);

    const noFrame = buildLiveCompareCompareHandoff({});
    expect(noFrame.job.photoUrl).toBeUndefined();
    expect(noFrame.job.inputSnapshot.hasImage).toBe(false);
    expect(noFrame.prefillMessage.length).toBeGreaterThan(0);
  });

  it('summarizes highlight render latency with last, p95 and count', () => {
    expect(computePercentile([], 0.95)).toBeNull();
    expect(computePercentile([5, 1, 3, 2, 4], 0.5)).toBe(3);
    expect(computePercentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 0.95)).toBe(100);
    const summary = summarizeHighlightLatency([4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60, 64, 68, 72, 76, 80]);
    expect(summary.count).toBe(20);
    expect(summary.last).toBe(80);
    expect(summary.p95).toBe(76);
    expect(summarizeHighlightLatency([])).toEqual({ last: null, p95: null, count: 0 });
  });

  it('builds pre-cropped tap-identify requests and recognizes reg_6 complete payloads', () => {
    expect(buildTapIdentifyRequestBody(
      { dataUrl: 'data:image/jpeg;base64,PRECROPPED' },
      'tap_123',
    )).toEqual({
      image: 'data:image/jpeg;base64,PRECROPPED',
      tapX: 0.5,
      tapY: 0.5,
      preCropped: true,
      frameId: 'tap_123',
    });

    expect(isReg6CompletePayload({ type: 'reg6_complete', items: [] })).toBe(true);
    expect(isReg6CompletePayload({ route: 'reg_6', items: [{ name: 'Miel de fleurs' }] })).toBe(true);
    expect(isReg6CompletePayload({ type: 'reg6_complete', items: 'not-an-array' })).toBe(false);
    expect(isReg6CompletePayload({ type: 'pass2_complete', items: [] })).toBe(false);
    expect(isReg6CompletePayload({ route: 'reg_6' })).toBe(false);
    expect(isReg6CompletePayload(null)).toBe(false);
    expect(isReg6CompletePayload(undefined)).toBe(false);
  });

  it('recognizes reg_6 ranked stream events and JSON clinical payloads', () => {
    expect(isReg6RankedPayload({ type: 'reg6_ranked', ranked: [] })).toBe(true);
    expect(isReg6RankedPayload({ route: 'reg_6', ranked: [{ rank: 1, level: 'good' }] })).toBe(true);
    expect(isReg6RankedPayload({
      frame_id: 'f1',
      ranked: [],
      summary: '',
      recommendedId: '',
      meta: { degraded: false },
    })).toBe(true);
    expect(isReg6RankedPayload({ type: 'pass2_complete', ranked: [] })).toBe(false);
    expect(isReg6RankedPayload({ type: 'reg6_ranked', ranked: 'not-an-array' })).toBe(false);
    expect(isReg6RankedPayload({ type: 'reg6_ranked' })).toBe(false);
    expect(isReg6RankedPayload(null)).toBe(false);
    expect(isReg6RankedPayload(undefined)).toBe(false);
  });

  it('renders nothing when closed', () => {
    const html = renderToStaticMarkup(
      <LiveCompareOverlay isOpen={false} onClose={() => {}} language="en" />,
    );
    expect(html).toBe('');
  });

  it('uses translated Indonesian chrome rather than hardcoded English', () => {
    const html = renderToStaticMarkup(
      <LiveCompareOverlay isOpen={true} onClose={() => {}} language="id" />,
    );
    expect(html).toContain(id.liveCompareTitle);
    expect(html).toContain(esc(id.liveCompareFreeze));
    expect(html).not.toContain(esc(en.liveCompareFreeze));
  });

  it('syncs canvas highlights by manifest item id only — raw coordinates are rejected', () => {
    const outcome = handleCompareLiveToolCall(
      [
        { id: 'call_1', name: 'highlight', args: { ids: ['i2', 'does_not_exist'] } },
      ],
      MANIFEST.items,
    );
    expect(outcome.highlightIds).toEqual(['i2']);
    expect(outcome.rescan).toBe(false);
    expect(outcome.responses[0].response).toEqual({ ok: true, highlighted: ['i2'] });

    // Raw coordinates are never a highlight selector.
    const raw = handleCompareLiveToolCall(
      [{ id: 'call_2', name: 'highlight', args: { box_2d: [100, 50, 500, 450], x: 10, y: 20 } }],
      MANIFEST.items,
    );
    expect(raw.highlightIds).toEqual([]);
    expect(raw.responses[0].response.ok).toBe(false);
    expect(resolveHighlightIds({ x: 10, y: 20, w: 30, h: 40 }, MANIFEST.items)).toEqual([]);
  });

  it('builds display boxes from tracked projections and resolves highlight by id', () => {
    const projected = [
      { id: 'i1', x: 0.05, y: 0.1, w: 0.4, h: 0.4, visible: true },
      { id: 'i2', x: 0.52, y: 0.52, w: 0.43, h: 0.38, visible: true },
    ];
    const boxes = buildOverlayDisplayBoxes({
      manifest: MANIFEST,
      projected,
      highlightedIds: ['i2'],
    });
    expect(boxes).toHaveLength(2);
    const byId = Object.fromEntries(boxes.map((b) => [b.id, b]));
    expect(byId.i2.highlighted).toBe(true);
    expect(byId.i2.recommended).toBe(true);
    expect(byId.i2.rank).toBe(1);
    expect(byId.i2.level).toBe('good');
    expect(byId.i1.highlighted).toBe(false);
    expect(byId.i1.level).toBe('warning');
    expect(byId.i1.label).toBe('Nasi Uduk / Coconut Rice');
    expect(byId.i2.label).toBe('Soto Ayam / Chicken Soup');

    // request_rescan sets rescan without touching highlight ids.
    const rescan = handleCompareLiveToolCall(
      [{ id: 'call_3', name: 'request_rescan', args: { reason: 'new shelf' } }],
      MANIFEST.items,
    );
    expect(rescan.rescan).toBe(true);
    expect(rescan.highlightIds).toEqual([]);
    expect(rescan.responses[0].response).toEqual({ ok: true, status: 'rescan_requested' });
  });

  it('draws pulsing highlight using manifest id metadata and traffic-light colors', () => {
    const calls: string[] = [];
    const ctx: any = {
      clearRect: () => calls.push('clear'),
      save: () => calls.push('save'),
      restore: () => calls.push('restore'),
      beginPath: () => calls.push('begin'),
      moveTo: () => {},
      arcTo: () => {},
      closePath: () => {},
      stroke: () => calls.push('stroke'),
      fill: () => calls.push('fill'),
      fillRect: () => calls.push('fillRect'),
      ellipse: () => calls.push('ellipse'),
      fillText: (text: string) => calls.push(`text:${text}`),
      measureText: (text: string) => ({ width: text.length * 7 }),
    };
    const boxes = buildOverlayDisplayBoxes({
      manifest: MANIFEST,
      projected: [
        { id: 'i1', x: 0.05, y: 0.1, w: 0.4, h: 0.4, visible: true },
        { id: 'i2', x: 0.52, y: 0.52, w: 0.43, h: 0.38, visible: true },
      ],
      highlightedIds: ['i2'],
    });
    drawLiveCompareOverlay(ctx, { width: 400, height: 800, boxes, nowMs: 1000 });
    expect(calls).toContain('clear');
    expect(calls).toContain('ellipse');
    expect(calls.some((c) => c.includes('Soto Ayam'))).toBe(true);
    expect(calls.some((c) => c.includes('260 kcal'))).toBe(true);
    expect(levelColor('good')).toBe('#10b981');
    expect(levelColor('warning')).toBe('#f59e0b');
    expect(levelColor('alert')).toBe('#ef4444');
    expect(formatCompactNutrition({ calories: 260, protein: 24 })).toContain('260 kcal');
    expect(formatCompactNutrition({ calories: 260, protein: 24 })).toContain('24g protein');
  });

  it('marks off-panel boxes invisible so they are skipped by hit-testing and drawing', () => {
    const boxes: OverlayDisplayBox[] = buildOverlayDisplayBoxes({
      manifest: MANIFEST,
      projected: [{ id: 'i1', x: 1.2, y: 0.1, w: 0.4, h: 0.4, visible: false }],
      highlightedIds: [],
    });
    expect(boxes[0].visible).toBe(false);
  });

  it('computes a viewport-edge arrow pointing back to off-screen #1', () => {
    const visible = computeOffscreenEdgeArrow({
      box: { id: 'i2', x: 0.5, y: 0.5, w: 0.2, h: 0.2, visible: true },
      viewportW: 400,
      viewportH: 800,
    });
    expect(visible.show).toBe(false);
    expect(visible.side).toBeNull();

    const right = computeOffscreenEdgeArrow({
      box: { id: 'i2', x: 1.1, y: 0.4, w: 0.2, h: 0.2, visible: false },
      viewportW: 400,
      viewportH: 800,
      margin: 28,
      rank: 1,
      color: levelColor('good'),
    });
    expect(right.show).toBe(true);
    expect(right.side).toBe('right');
    expect(right.x).toBeCloseTo(372, 0);
    expect(right.y).toBeCloseTo(400, 0);
    expect(Math.abs(right.angleRad)).toBeLessThan(0.2);
    expect(right.label).toBe('#1');
    expect(right.color).toBe('#10b981');
    expect(right.itemId).toBe('i2');

    const left = computeOffscreenEdgeArrow({
      box: { id: 'i2', x: -0.4, y: 0.4, w: 0.2, h: 0.2, visible: false },
      viewportW: 400,
      viewportH: 800,
      margin: 28,
      label: '#1',
    });
    expect(left.side).toBe('left');
    expect(left.x).toBeCloseTo(28, 0);
    expect(Math.abs(Math.abs(left.angleRad) - Math.PI)).toBeLessThan(0.2);

    const top = computeOffscreenEdgeArrow({
      box: { id: 'i2', x: 0.45, y: -0.4, w: 0.1, h: 0.2, visible: false },
      viewportW: 400,
      viewportH: 800,
      margin: 28,
      label: '#1',
    });
    expect(top.side).toBe('top');
    expect(top.y).toBeCloseTo(28, 0);

    const bottom = computeOffscreenEdgeArrow({
      box: { id: 'i2', x: 0.45, y: 1.2, w: 0.1, h: 0.2, visible: false },
      viewportW: 400,
      viewportH: 800,
      margin: 28,
      label: '#1',
    });
    expect(bottom.side).toBe('bottom');
    expect(bottom.y).toBeCloseTo(772, 0);
  });

  it('draws the off-screen #1 arrow without throwing on a 2D context', () => {
    const texts: string[] = [];
    const ctx: any = {
      clearRect: () => {},
      save: () => {},
      restore: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      arcTo: () => {},
      closePath: () => {},
      stroke: () => {},
      fill: () => {},
      fillRect: () => {},
      ellipse: () => {},
      fillText: (text: string) => texts.push(text),
      measureText: (text: string) => ({ width: text.length * 7 }),
    };
    const arrow = computeOffscreenEdgeArrow({
      box: { id: 'i2', x: 1.1, y: 0.4, w: 0.2, h: 0.2, visible: false },
      viewportW: 400,
      viewportH: 800,
      rank: 1,
    });
    expect(arrow.show).toBe(true);
    expect(() => drawLiveCompareOverlay(ctx, {
      width: 400,
      height: 800,
      boxes: [],
      nowMs: 1000,
      offScreenArrows: [arrow],
    })).not.toThrow();
    expect(texts).toContain('#1');
  });

  it('renders the debug toggle + model indicator attrs and derives HUD labels', () => {
    const html = renderToStaticMarkup(
      <LiveCompareOverlay isOpen={true} onClose={() => {}} language="en" />,
    );
    expect(html).toContain('data-testid="live-compare-debug-toggle"');
    expect(html).toContain('data-testid="live-compare-voice-status"');
    expect(html).toContain('data-scan-model="gemini-3.5-flash-lite"');
    expect(html).toContain('data-voice-model=""');
    expect(html).not.toContain('data-testid="live-compare-debug-drawer"');

    expect(scanModelLabel('openkodo/glm-5.3-flash')).toBe('glm-5.3-flash');
    expect(scanModelLabel('gemini-3.1-flash-lite')).toBe('gemini-3.1-flash-lite');
    expect(shortVoiceEngineLabel('gemini-3.8-live')).toBe('3.8-live');
    expect(shortVoiceEngineLabel('models/gemini-2.5-flash-native-audio-latest')).toBe('2.5-audio');

    expect(summarizeInventoryItems([
      { confidence: 'scanning' },
      { confidence: 'coarse' },
      { confidence: 'coarse' },
      { confidence: 'confirmed' },
    ] as any)).toEqual({ total: 4, scanning: 1, coarse: 2, confirmed: 1 });
  });

  it('activates and renders kf_2 bounding boxes when trackedKeyframeId is null (multi-shelf regression)', () => {
    const trackedKeyframeId: string | null = null;
    const active = shouldActivateScanResult({
      scanKeyframeId: 'kf_2',
      activeKeyframeId: trackedKeyframeId,
      scanPose: { camX: 0.2, camY: 0.1 },
      currentPose: { camX: 0.22, camY: 0.1 },
      hasActiveManifest: true,
    });
    expect(active).toBe(true);
    const kf2Manifest = normalizeLiveCompareManifest({
      items: [
        { id: 's1', label: 'Shelf Two Oats', box_2d: [80, 60, 360, 340], sourceImageIndex: 0 },
        { id: 's2', label: 'Shelf Two Milk', box_2d: [420, 200, 880, 700], sourceImageIndex: 0 },
      ],
      ranked: [
        { id: 's1', rank: 1, level: 'good', approxNutrients: { calories: 150 }, short_reason: 'Oats' },
        { id: 's2', rank: 2, level: 'warning', approxNutrients: { calories: 220 }, short_reason: 'Milk' },
      ],
      summary: 'Shelf two',
      recommendedId: 's1',
    });
    const projected = kf2Manifest.items.map((it) => {
      const b = { id: it.id, x: it.box_2d![1] / 1000, y: it.box_2d![0] / 1000, w: (it.box_2d![3] - it.box_2d![1]) / 1000, h: (it.box_2d![2] - it.box_2d![0]) / 1000, visible: true };
      return b;
    });
    const boxes = buildOverlayDisplayBoxes({
      manifest: kf2Manifest,
      projected,
      highlightedIds: ['s1'],
    });
    expect(boxes.map((b) => b.id)).toEqual(expect.arrayContaining(['s1', 's2']));
    expect(boxes.find((b) => b.id === 's1')?.label).toContain('Shelf Two Oats');
    expect(boxes.find((b) => b.id === 's2')?.w).toBeGreaterThan(0);
  });
});

describe('LiveCompareOverlay reg_6 UX helpers (#974)', () => {
  it('exposes deepseek-v4.1-flash-1214 as the reg_6 scan model label', () => {
    expect(DEFAULT_REG6_SCAN_MODEL).toBe('deepseek-v4.1-flash-1214');
  });

  it('builds a drawable LiveCompareManifestData with box_2d and ranked[] from reg_6 items', () => {
    const manifest = buildReg6LiveManifest({
      items: [
        { name: 'Dark rye bread', confidence: 0.92, region: 'whole', frame_id: 'kf_1', box_2d: [100, 120, 480, 460] },
        { name: 'White toast', confidence: 0.88, region: 'r0c1', frame_id: 'kf_1', box_2d: [110, 500, 490, 880] },
      ],
      ranked: [
        { id: 'i1', rank: 1, level: 'good', approxNutrients: { calories: 220 }, short_reason: 'Higher fibre.' },
      ],
      summary: 'Dark rye is the better pick.',
      recommendedId: 'i1',
    });
    expect(manifest.items).toHaveLength(2);
    expect(manifest.items[0].box_2d).toEqual([100, 120, 480, 460]);
    expect(manifest.ranked).toHaveLength(1);
    expect(manifest.recommendedId).toBe('i1');
    expect(manifest.summary).toBe('Dark rye is the better pick.');
  });
});

describe('LiveCompareOverlay payload compaction (#974 5.8 MB phone fix)', () => {
  it('strips base64 photos and keeps only recent date + 10 numeric nutrient keys', () => {
    const today = new Date().toISOString().slice(0, 10);
    const hugePhoto = 'data:image/jpeg;base64,' + 'A'.repeat(2_000_000);
    const compacted = compactFoodLogsForLiveCompare([
      {
        date: today,
        photoUrl: hugePhoto,
        description: 'Huge lunch description',
        nutrients: { calories: 640, sodium: 820, vitaminB12: 3.1, protein: 28 },
      },
      {
        date: '2020-01-01',
        photoUrl: hugePhoto,
        nutrients: { calories: 500 },
      },
    ]);
    expect(compacted).toHaveLength(1);
    expect(compacted[0]).toEqual({
      date: today,
      nutrients: { calories: 640, sodium: 820, protein: 28 },
    });
    expect(JSON.stringify(compacted).length).toBeLessThan(200);
  });

  it('keeps only lightweight personalization fields on profile', () => {
    const out = compactProfileForLiveCompare({
      language: 'en',
      timezone: 'Europe/Paris',
      topNutrientsToMonitor: ['LDL'],
      avatarDataUrl: 'data:image/png;base64,' + 'B'.repeat(100_000),
      extraBlob: 'x'.repeat(50_000),
    });
    expect(out).toEqual({
      language: 'en',
      timezone: 'Europe/Paris',
      topNutrientsToMonitor: ['LDL'],
    });
  });
});

describe('LiveCompareOverlay reg_6 lock, arrow, and empty-scan guards (#974)', () => {
  it('suppresses gyro-pause auto-scans while reg_6 is locked onto a populated manifest', () => {
    expect(shouldSuppressReg6AutoScan({
      reg6Enabled: true,
      reason: 'gyro-pause',
      trackedKeyframeId: 'kf_2',
      manifestItemCount: 2,
    })).toBe(true);
    expect(shouldSuppressReg6AutoScan({
      reg6Enabled: true,
      reason: 'gyro-shift',
      trackedKeyframeId: 'kf_2',
      manifestItemCount: 2,
    })).toBe(false);
    expect(shouldSuppressReg6AutoScan({
      reg6Enabled: true,
      reason: 'manual',
      trackedKeyframeId: 'kf_2',
      manifestItemCount: 2,
    })).toBe(false);
    expect(shouldSuppressReg6AutoScan({
      reg6Enabled: true,
      reason: 'gyro-pause',
      trackedKeyframeId: null,
      manifestItemCount: 2,
    })).toBe(false);
    expect(shouldSuppressReg6AutoScan({
      reg6Enabled: true,
      reason: 'gyro-pause',
      trackedKeyframeId: 'kf_2',
      manifestItemCount: 0,
    })).toBe(false);
    expect(shouldSuppressReg6AutoScan({
      reg6Enabled: false,
      reason: 'gyro-pause',
      trackedKeyframeId: 'kf_2',
      manifestItemCount: 2,
    })).toBe(false);
  });

  it('treats duplicate #1 or semantically matching visible box as on-screen in reg_6 mode', () => {
    const target = { localId: 'r6_1', keyframeId: 'kf_1', label: 'Spicy Chickpeas', rank: 1 };
    const visibleDuplicateRank1 = [
      { id: 'i1', label: 'snack bag with peanut/nut graphic', rank: 1, visible: true, x: 0.2, y: 0.1, w: 0.5, h: 0.4 },
    ];
    expect(isReg6TargetVisibleOnScreen({
      target,
      displayBoxes: visibleDuplicateRank1,
      activeKeyframeId: 'kf_2',
      explicit: false,
      reg6Enabled: true,
    })).toBe(true);

    // Explicit target must not be suppressed merely because another item is rank 1
    expect(isReg6TargetVisibleOnScreen({
      target,
      displayBoxes: visibleDuplicateRank1,
      activeKeyframeId: 'kf_2',
      explicit: true,
      reg6Enabled: true,
    })).toBe(false);

    // Semantic label match counts as visible even for non-#1 or explicit targets
    expect(isReg6TargetVisibleOnScreen({
      target: { localId: 'r6_3', keyframeId: 'kf_1', label: "Pom'Lisse Chips Paysannes", rank: 2 },
      displayBoxes: [{ id: 'i2', label: "Pom'Lisse Chips Paysannes Nature", rank: 2, visible: true, x: 0.1, y: 0.4, w: 0.6, h: 0.5 }],
      activeKeyframeId: 'kf_2',
      explicit: true,
      reg6Enabled: true,
    })).toBe(true);

    // Off-screen boxes stay false
    expect(isReg6TargetVisibleOnScreen({
      target,
      displayBoxes: [{ id: 'i1', label: 'Spicy Chickpeas', rank: 1, visible: true, x: 1.2, y: 0.1, w: 0.4, h: 0.4 }],
      activeKeyframeId: 'kf_2',
      explicit: false,
      reg6Enabled: true,
    })).toBe(false);
  });

  it('preserves a populated manifest when an auto-scan returns 0 items, unless manual rescan', () => {
    expect(shouldPreservePopulatedManifestOnEmptyReg6({
      incomingItemCount: 0,
      existingItemCount: 2,
      reason: 'gyro-pause',
    })).toBe(true);
    expect(shouldPreservePopulatedManifestOnEmptyReg6({
      incomingItemCount: 0,
      existingItemCount: 2,
      reason: 'displaced',
    })).toBe(true);
    expect(shouldPreservePopulatedManifestOnEmptyReg6({
      incomingItemCount: 0,
      existingItemCount: 2,
      reason: 'manual',
    })).toBe(false);
    expect(shouldPreservePopulatedManifestOnEmptyReg6({
      incomingItemCount: 1,
      existingItemCount: 2,
      reason: 'gyro-pause',
    })).toBe(false);
  });
});

describe('LiveCompareOverlay mergeTapItemIntoManifest (#974)', () => {
  it('appends a tapped item box onto the active manifest while preserving existing items and rankings', () => {
    const base = buildReg6LiveManifest({
      items: [{
        name: 'Cereal with milk',
        confidence: 0.9,
        region: 'whole',
        frame_id: 'kf_2',
        box_2d: [380, 90, 740, 680],
      }],
      ranked: [{
        id: 'i1',
        rank: 1,
        level: 'good',
        approxNutrients: { calories: 220, protein: 7 },
        short_reason: 'Moderate protein breakfast.',
      }],
      summary: 'Good start.',
      recommendedId: 'i1',
    });
    const merged = mergeTapItemIntoManifest({
      manifest: base,
      id: 'tap_1',
      label: 'Carrefour Extra Rillettes de Crabe & Gingembre',
      box2d: [250, 620, 560, 910],
    });
    expect(merged.items).toHaveLength(2);
    expect(merged.items[0].label).toBe('Cereal with milk');
    expect(merged.items[1]).toMatchObject({
      id: 'tap_1',
      label: 'Carrefour Extra Rillettes de Crabe & Gingembre',
      box_2d: [250, 620, 560, 910],
    });
    expect(merged.ranked).toHaveLength(1);
    expect(merged.recommendedId).toBe('i1');
  });

  it('creates a single-item manifest when tapping before any scan completed', () => {
    const created = mergeTapItemIntoManifest({
      manifest: null,
      id: 'tap_1',
      label: 'Rillettes de Crabe',
      box2d: [250, 620, 560, 910],
    });
    expect(created.items).toHaveLength(1);
    expect(created.items[0].id).toBe('tap_1');
    expect(created.recommendedId).toBe('tap_1');
  });
});

describe('LiveCompareOverlay keyframe/projection & lifecycle invariants (#974)', () => {
  it('resolveProjectedBoxesForManifest prevents cross-keyframe box mismatch and preserves empty untracked frames', () => {
    const manifest = buildReg6LiveManifest({
      items: [{
        name: 'Spicy Chickpeas',
        confidence: 0.9,
        region: 'whole',
        frame_id: 'kf_5',
        box_2d: [200, 300, 600, 800],
      }],
    });
    // Mismatched projectedKeyframeId (kf_4 projections vs kf_5 manifest): fall back to manifest boxes
    const fallback = resolveProjectedBoxesForManifest({
      manifest,
      activeKeyframeId: 'kf_5',
      projected: [{ id: 'i1', x: 0.05, y: 0.05, w: 0.2, h: 0.2, visible: true }],
      projectedKeyframeId: 'kf_4',
    });
    expect(fallback).toHaveLength(1);
    expect(fallback[0].x).toBeCloseTo(0.3, 3);
    expect(fallback[0].y).toBeCloseTo(0.2, 3);

    // Matching keyframe: trust tracker's projected coordinates
    const matched = resolveProjectedBoxesForManifest({
      manifest,
      activeKeyframeId: 'kf_4',
      projected: [{ id: 'i1', x: 0.12, y: 0.15, w: 0.4, h: 0.4, visible: true }],
      projectedKeyframeId: 'kf_4',
    });
    expect(matched[0].x).toBeCloseTo(0.12, 3);

    // Untracked empty projection (projectedKeyframeId === null): stay empty so blank walls show no fake boxes
    const empty = resolveProjectedBoxesForManifest({
      manifest,
      activeKeyframeId: 'kf_4',
      projected: [],
      projectedKeyframeId: null,
    });
    expect(empty).toEqual([]);
  });

  it('decideReg6ManifestCommit routes progress, complete, and ranked updates without hijacking a locked view', () => {
    const pose = { camX: 0, camY: 0 };
    // progress: cold start, untracked new scene, and manual rescan paint early; locked view ignores flashes
    expect(decideReg6ManifestCommit({
      stage: 'progress',
      scanKeyframeId: 'kf_1',
      activeKeyframeId: null,
      trackedKeyframeId: null,
      reason: 'initial-sharp',
      incomingItemCount: 2,
      existingItemCount: 0,
      scanPose: pose,
      currentPose: pose,
    })).toBe('activate_new');
    expect(decideReg6ManifestCommit({
      stage: 'progress',
      scanKeyframeId: 'kf_5',
      activeKeyframeId: 'kf_4',
      trackedKeyframeId: null,
      reason: 'displaced',
      incomingItemCount: 2,
      existingItemCount: 5,
      scanPose: pose,
      currentPose: pose,
    })).toBe('activate_new');
    expect(decideReg6ManifestCommit({
      stage: 'progress',
      scanKeyframeId: 'kf_5',
      activeKeyframeId: 'kf_4',
      trackedKeyframeId: 'kf_4',
      reason: 'manual',
      incomingItemCount: 2,
      existingItemCount: 5,
      scanPose: pose,
      currentPose: pose,
    })).toBe('activate_new');
    // #998 PR 7: streaming progress updates boxes in-place while locked on the SAME keyframe
    expect(decideReg6ManifestCommit({
      stage: 'progress',
      scanKeyframeId: 'kf_4',
      activeKeyframeId: 'kf_4',
      trackedKeyframeId: 'kf_4',
      reason: 'gyro-shift',
      incomingItemCount: 3,
      existingItemCount: 2,
      scanPose: pose,
      currentPose: pose,
    })).toBe('update_active');
    expect(decideReg6ManifestCommit({
      stage: 'progress',
      scanKeyframeId: 'kf_4',
      activeKeyframeId: 'kf_4',
      trackedKeyframeId: 'kf_5',
      reason: 'gyro-shift',
      incomingItemCount: 3,
      existingItemCount: 2,
      scanPose: pose,
      currentPose: pose,
    })).toBe('update_active');
    // Different keyframe stays ignored to prevent hijacking the locked view
    expect(decideReg6ManifestCommit({
      stage: 'progress',
      scanKeyframeId: 'kf_5',
      activeKeyframeId: 'kf_4',
      trackedKeyframeId: 'kf_4',
      reason: 'needs-new-scan',
      incomingItemCount: 3,
      existingItemCount: 5,
      scanPose: pose,
      currentPose: pose,
    })).toBe('ignore');

    // complete: same count while locked stores in background instead of blinking
    expect(decideReg6ManifestCommit({
      stage: 'complete',
      scanKeyframeId: 'kf_5',
      activeKeyframeId: 'kf_4',
      trackedKeyframeId: 'kf_4',
      reason: 'needs-new-scan',
      incomingItemCount: 5,
      existingItemCount: 5,
      scanPose: pose,
      currentPose: pose,
    })).toBe('store_only');

    // complete: richer same-view scan upgrades locked frame
    expect(decideReg6ManifestCommit({
      stage: 'complete',
      scanKeyframeId: 'kf_6',
      activeKeyframeId: 'kf_4',
      trackedKeyframeId: 'kf_4',
      reason: 'displaced',
      incomingItemCount: 6,
      existingItemCount: 5,
      scanPose: pose,
      currentPose: { camX: 0.05, camY: 0 },
    })).toBe('activate_new');

    // complete: empty non-manual scan on populated screen is ignored
    expect(decideReg6ManifestCommit({
      stage: 'complete',
      scanKeyframeId: 'kf_7',
      activeKeyframeId: 'kf_4',
      trackedKeyframeId: null,
      reason: 'displaced',
      incomingItemCount: 0,
      existingItemCount: 5,
      scanPose: pose,
      currentPose: pose,
    })).toBe('ignore');

    // ranked: updates in place only when its keyframe is still active
    expect(decideReg6ManifestCommit({
      stage: 'ranked',
      scanKeyframeId: 'kf_4',
      activeKeyframeId: 'kf_4',
      trackedKeyframeId: 'kf_4',
      reason: 'gyro-shift',
      incomingItemCount: 5,
      existingItemCount: 5,
      scanPose: pose,
      currentPose: pose,
    })).toBe('update_active');
    expect(decideReg6ManifestCommit({
      stage: 'ranked',
      scanKeyframeId: 'kf_5',
      activeKeyframeId: 'kf_4',
      trackedKeyframeId: 'kf_4',
      reason: 'needs-new-scan',
      incomingItemCount: 5,
      existingItemCount: 5,
      scanPose: pose,
      currentPose: pose,
    })).toBe('store_only');
  });

  it('shouldSuppressReg6AutoScan suppresses both gyro-pause and needs-new-scan while locked', () => {
    expect(shouldSuppressReg6AutoScan({
      reg6Enabled: true,
      reason: 'needs-new-scan',
      trackedKeyframeId: 'kf_4',
      manifestItemCount: 5,
    })).toBe(true);
    expect(shouldSuppressReg6AutoScan({
      reg6Enabled: true,
      reason: 'gyro-pause',
      trackedKeyframeId: 'kf_4',
      manifestItemCount: 5,
    })).toBe(true);
    expect(shouldSuppressReg6AutoScan({
      reg6Enabled: true,
      reason: 'needs-new-scan',
      trackedKeyframeId: null,
      manifestItemCount: 5,
    })).toBe(false);
    expect(shouldSuppressReg6AutoScan({
      reg6Enabled: true,
      reason: 'gyro-shift',
      trackedKeyframeId: 'kf_4',
      manifestItemCount: 5,
    })).toBe(false);
  });

  it('isOverlayClosedAbort identifies overlay close aborts without swallowing real network errors', () => {
    expect(isOverlayClosedAbort(new Error('overlay_closed'), true)).toBe(true);
    expect(isOverlayClosedAbort(new Error('Failed to fetch'), false)).toBe(true);
    expect(isOverlayClosedAbort(new Error('Failed to fetch'), true)).toBe(false);
  });
});

describe('liveCompareCanvas object-contain inversion & clamping (#974)', () => {
  it('inverts pillarboxed container coordinates accurately and rejects black-bar taps', () => {
    // Portrait phone container 390x600 showing a 3:4 video pillarboxed horizontally?
    // Use 400x500 container with 100x200 video -> scale 2.5 -> rect {x:75, y:0, w:250, h:500}.
    const inside = canvasPointToVideoPoint(0.5, 0.4, 400, 500, 100, 200);
    expect(inside.inside).toBe(true);
    expect(inside.x).toBeCloseTo(0.5, 3);
    expect(inside.y).toBeCloseTo(0.4, 3);

    // Left black bar (x = 40px < 75px)
    const leftBar = canvasPointToVideoPoint(0.1, 0.5, 400, 500, 100, 200);
    expect(leftBar.inside).toBe(false);
    expect(leftBar.x).toBe(0);

    // Right black bar (x = 360px > 325px)
    const rightBar = canvasPointToVideoPoint(0.9, 0.5, 400, 500, 100, 200);
    expect(rightBar.inside).toBe(false);
    expect(rightBar.x).toBe(1);

    // Round-trip a box center from video -> canvas -> video
    const [cb] = videoBoxesToCanvasBoxes([{ x: 0.2, y: 0.3, w: 0.4, h: 0.2 }], 400, 500, 100, 200);
    const back = canvasPointToVideoPoint(cb.x + cb.w / 2, cb.y + cb.h / 2, 400, 500, 100, 200);
    expect(back.inside).toBe(true);
    expect(back.x).toBeCloseTo(0.4, 3);
    expect(back.y).toBeCloseTo(0.4, 3);
  });

  it('clamps boxes strictly inside the contained video rect so they never bleed into black bars', () => {
    const [clamped] = videoBoxesToCanvasBoxes([{ x: -0.2, y: -0.1, w: 0.6, h: 1.3 }], 400, 500, 100, 200);
    // Contained rect x ranges [75/400 = 0.1875, 325/400 = 0.8125]
    expect(clamped.x).toBeCloseTo(75 / 400, 4);
    expect(clamped.y).toBeCloseTo(0, 4);
    expect(clamped.x + clamped.w).toBeCloseTo((75 + 0.4 * 250) / 400, 4);
    expect(clamped.y + clamped.h).toBeCloseTo(1, 4);
  });
});

describe('LiveCompareOverlay sub-2s cadence & active-#1 arrow guards (#974)', () => {
  it('uses fast untracked spacing/displacement in reg_6 and calm spacing when locked', () => {
    expect(computeReg6ScanSpacingMs({
      reg6Enabled: true,
      trackedKeyframeId: null,
      gyroSuggestedSpacingMs: 9000,
    })).toBe(1200);
    expect(computeReg6ScanSpacingMs({
      reg6Enabled: true,
      trackedKeyframeId: 'kf_2',
      gyroSuggestedSpacingMs: 1600,
    })).toBe(3500);
    expect(computeReg6ScanSpacingMs({
      reg6Enabled: false,
      trackedKeyframeId: null,
      gyroSuggestedSpacingMs: 9000,
    })).toBe(9000);
    expect(computeReg6MinDisplacement({ reg6Enabled: true, trackedKeyframeId: null })).toBe(0.20);
    expect(computeReg6MinDisplacement({ reg6Enabled: true, trackedKeyframeId: 'kf_2' })).toBe(0.28);
  });

  it('suppresses stale off-screen #1 arrow when active frame already shows a recommended #1 item', () => {
    expect(isReg6TargetVisibleOnScreen({
      target: { localId: 'r6_1', keyframeId: 'kf_2', label: '韓風麻辣味 即食海蜇絲', rank: 1 },
      displayBoxes: [{
        id: 'i1',
        label: 'SPICY CHICKPEAS WITH PAPRIKA',
        rank: 1,
        recommended: true,
        visible: true,
        x: 0.2,
        y: 0.1,
        w: 0.5,
        h: 0.4,
      }],
      activeKeyframeId: 'kf_4',
      explicit: false,
      reg6Enabled: true,
    })).toBe(true);
  });

  it('reuses tracker section key for same/nearby pose rescans and assigns a new key when panned far', () => {
    const existingManifest = normalizeLiveCompareManifest({
      items: [{ id: 'i1', label: "Pom'Lisse Chips Paysannes", box_2d: [200, 100, 900, 850] }],
      ranked: [],
      summary: '',
    });
    const rescanDiffLabels = normalizeLiveCompareManifest({
      items: [{ id: 'i1', label: 'Spicy Chickpeas', box_2d: [100, 200, 500, 750] }],
      ranked: [],
      summary: '',
    });
    const rescanOverlap = normalizeLiveCompareManifest({
      items: [{ id: 'i1', label: "Pom'Lisse ridged crisps", box_2d: [200, 100, 900, 850] }],
      ranked: [],
      summary: '',
    });
    const existingRecords = [{
      section: 'pom-lisse-section',
      pose: { camX: 0.1, camY: 0.1 },
      manifest: existingManifest,
    }];
    expect(resolveShelfSectionKey({
      manifest: rescanDiffLabels,
      capturePose: { camX: 0.2, camY: 0.2 },
      existingRecords,
    })).toBe('pom-lisse-section');
    expect(resolveShelfSectionKey({
      manifest: rescanOverlap,
      capturePose: { camX: 0.6, camY: 0.1 },
      existingRecords,
    })).toBe('pom-lisse-section');
    expect(resolveShelfSectionKey({
      manifest: rescanDiffLabels,
      capturePose: { camX: 1.5, camY: 0.2 },
      existingRecords,
    })).toBe('spicy chickpeas');
  });

  it('holds freshly activated reg_6 boxes during ambiguity/grace window and releases when panned away or expired', () => {
    expect(shouldHoldActiveBoxesOnUntracked({
      reg6Enabled: true,
      activeKeyframeId: 'kf_5',
      status: 'ambiguous_rejected',
      activatedAtMs: 1000,
      nowMs: 9000,
      activationPose: { camX: 0, camY: 0 },
      currentPose: { camX: 0.05, camY: 0.05 },
    })).toBe(true);
    expect(shouldHoldActiveBoxesOnUntracked({
      reg6Enabled: true,
      activeKeyframeId: 'kf_5',
      status: 'lost',
      activatedAtMs: 1000,
      nowMs: 2500,
      activationPose: { camX: 0, camY: 0 },
      currentPose: { camX: 0.1, camY: 0 },
    })).toBe(true);
    expect(shouldHoldActiveBoxesOnUntracked({
      reg6Enabled: true,
      activeKeyframeId: 'kf_5',
      status: 'lost',
      activatedAtMs: 1000,
      nowMs: 4000,
      activationPose: { camX: 0, camY: 0 },
      currentPose: { camX: 0.05, camY: 0 },
    })).toBe(false);
    expect(shouldHoldActiveBoxesOnUntracked({
      reg6Enabled: true,
      activeKeyframeId: 'kf_5',
      status: 'ambiguous_rejected',
      activatedAtMs: 1000,
      nowMs: 1200,
      activationPose: { camX: 0, camY: 0 },
      currentPose: { camX: 0.4, camY: 0 },
    })).toBe(false);
  });

  it('compactProfileForLiveCompare keeps lightweight voice fields while stripping unknown blobs', () => {
    const compacted = compactProfileForLiveCompare({
      language: 'en',
      timezone: 'Europe/London',
      age: 38,
      gender: 'male',
      heightCm: 178,
      weightKg: 74,
      healthGoal: 'lower cholesterol',
      dietaryRestrictions: ['no shellfish'],
      topNutrientsToMonitor: ['sodium', 'saturatedFat'],
      dailyNutrientTargets: { sodium: 2000 },
      hugeHistoryBlob: 'x'.repeat(50000),
    });
    expect(compacted).toEqual({
      language: 'en',
      timezone: 'Europe/London',
      age: 38,
      gender: 'male',
      heightCm: 178,
      weightKg: 74,
      healthGoal: 'lower cholesterol',
      dietaryRestrictions: ['no shellfish'],
      topNutrientsToMonitor: ['sodium', 'saturatedFat'],
      dailyNutrientTargets: { sodium: 2000 },
    });
    expect((compacted as any).hugeHistoryBlob).toBeUndefined();
  });
});

describe('#998 v10 cover geometry, label collision & 20+ density cap', () => {
  it('computes object-cover rect and inverts taps cleanly without black bars', () => {
    const rect = computeCoverRect(390, 844, 1080, 1920);
    expect(rect.h).toBeCloseTo(844, 1);
    expect(rect.w).toBeGreaterThanOrEqual(390);
    expect(rect.x).toBeLessThanOrEqual(0);
    const centerPt = canvasPointToVideoPointCover(0.5, 0.5, 390, 844, 1080, 1920);
    expect(centerPt.inside).toBe(true);
    expect(centerPt.x).toBeCloseTo(0.5, 3);
    expect(centerPt.y).toBeCloseTo(0.5, 3);
    const [mapped] = videoBoxesToCanvasBoxesCover([{ x: 0.25, y: 0.25, w: 0.5, h: 0.5 }], 390, 844, 1080, 1920);
    expect(mapped.x).toBeGreaterThanOrEqual(0);
    expect(mapped.x + mapped.w).toBeLessThanOrEqual(1);
    expect(mapped.y).toBeCloseTo(0.25, 3);
  });

  it('#998 PR 8: resolveV10VisibleLabels caps on on-screen count (20+), not session total', () => {
    // 26 session items, only 8 on-screen non-overlapping boxes -> all 8 render
    const session26 = Array.from({ length: 26 }, (_, idx) => ({
      id: `s_${idx}`,
      label: `Item ${idx}`,
      inView: idx < 8,
      x: (idx % 2) * 0.52 + 0.02,
      y: Math.floor((idx % 8) / 2) * 0.22 + 0.08,
      w: 0.42,
      h: 0.14,
      unclear: false,
    }));
    const onScreenOnly = session26.filter((i) => i.inView);
    const placed8 = resolveV10VisibleLabels(onScreenOnly, 412, 915, { dockHeightPx: 104, maxDenseLabels: 6, denseThreshold: 20 });
    expect(placed8).toHaveLength(8);
    // 22 on-screen items -> caps at maxDenseLabels (6)
    const onScreen22 = Array.from({ length: 22 }, (_, idx) => ({
      id: `d_${idx}`,
      label: `Dense ${idx}`,
      x: (idx % 3) * 0.31 + 0.02,
      y: Math.floor(idx / 3) * 0.1 + 0.04,
      w: 0.24,
      h: 0.08,
      unclear: false,
    }));
    const placed22 = resolveV10VisibleLabels(onScreen22, 412, 915, { dockHeightPx: 104, maxDenseLabels: 6, denseThreshold: 20 });
    expect(placed22.length).toBeLessThanOrEqual(6);
  });

  it('caps rendered labels to <= 6 on 20+ item dense scenes and drops colliding outer labels', () => {
    const dense = Array.from({ length: 24 }, (_, i) => ({
      id: `item_${i}`,
      label: `Snack Product ${i}`,
      x: (i % 4) * 0.22 + 0.05,
      y: Math.floor(i / 4) * 0.14 + 0.05,
      w: 0.18,
      h: 0.12,
    }));
    const placed = resolveV10VisibleLabels(dense, 390, 844);
    expect(placed.length).toBeGreaterThan(0);
    expect(placed.length).toBeLessThanOrEqual(6);

    // Two overlapping boxes: only the nearer-to-centre item keeps its label
    const overlapping = [
      { id: 'center', label: 'Center Chips', x: 0.35, y: 0.35, w: 0.3, h: 0.3 },
      { id: 'outer', label: 'Outer Chips', x: 0.36, y: 0.35, w: 0.3, h: 0.3 },
    ];
    const resolved = resolveV10VisibleLabels(overlapping, 390, 844);
    expect(resolved.length).toBe(1);
    expect(resolved[0].id).toBe('center');
  });

  it('#998 PR 1: resolveV10TrackedViewBoxes uses only live tracker projections and clears on loss', () => {
    const rows = [
      { itemId: 'kf_1_r6_1', localId: 'r6_1', label: 'Cooked shrimp', box_2d: [100, 100, 300, 300] as [number, number, number, number] },
      { itemId: 'kf_1_r6_2', localId: 'r6_2', label: 'Seaweed snack', box_2d: [400, 400, 600, 600] as [number, number, number, number] },
    ];
    const manifestItems = [
      { id: 'i1', label: 'Cooked shrimp', box_2d: [100, 100, 300, 300] as [number, number, number, number] },
      { id: 'i2', label: 'Seaweed snack', box_2d: [400, 400, 600, 600] as [number, number, number, number] },
    ];
    // Tracker lost scene -> all items out of view, no boxes
    const lost = resolveV10TrackedViewBoxes({
      rows,
      overlayBlurred: false,
      trackedKeyframeId: null,
      projectedKeyframeId: null,
      projected: null,
      manifestItems,
    });
    expect(lost.get('kf_1_r6_1')).toEqual({ itemId: 'kf_1_r6_1', inView: false, videoBox: null });
    expect(lost.get('kf_1_r6_2')).toEqual({ itemId: 'kf_1_r6_2', inView: false, videoBox: null });

    // Tracker locked with shifted homography -> returns live shifted box, not static box_2d
    const locked = resolveV10TrackedViewBoxes({
      rows,
      overlayBlurred: false,
      trackedKeyframeId: 'kf_1',
      projectedKeyframeId: 'kf_1',
      projected: [
        { id: 'i1', x: 0.42, y: 0.52, w: 0.25, h: 0.25, visible: true },
        { id: 'i2', x: 1.25, y: 0.40, w: 0.20, h: 0.20, visible: true }, // off-screen
      ],
      manifestItems,
    });
    expect(locked.get('kf_1_r6_1')?.inView).toBe(true);
    expect(locked.get('kf_1_r6_1')?.videoBox).toEqual({ x: 0.42, y: 0.52, w: 0.25, h: 0.25 });
    expect(locked.get('kf_1_r6_2')?.inView).toBe(false);
    expect(locked.get('kf_1_r6_2')?.videoBox).toBeNull();
  });

  it('#998 PR 2/5: dedupeVisibleVsOutOfViewItems prevents the same visible object appearing out of view', () => {
    const out = dedupeVisibleVsOutOfViewItems([
      { itemId: 'kf_1_r6_1', inView: true, box_2d: [150, 220, 820, 740], keyframeId: 'kf_1', pose: { camX: 0, camY: 0 } },
      { itemId: 'kf_2_r6_2', inView: false, box_2d: [170, 240, 810, 720], keyframeId: 'kf_1', pose: { camX: 0.1, camY: 0 } },
      { itemId: 'kf_1_r6_1', inView: false, box_2d: [150, 220, 820, 740], keyframeId: 'kf_1', pose: { camX: 0, camY: 0 } },
      { itemId: 'kf_0_r6_9', inView: false, box_2d: [150, 220, 820, 740], keyframeId: 'kf_0', pose: { camX: 1.5, camY: 0 } },
    ]);
    expect(out.map((x) => x.itemId)).toEqual(['kf_1_r6_1', 'kf_0_r6_9']);
  });
});

describe('#998 PR 4 stale-pan scan cancellation', () => {
  it('cancels an automatic background scan only after panning >= 35 deg and settling >= 800 ms', () => {
    const still = shouldCancelStalePanScan({
      reason: 'gyro-shift',
      captureAim: { yaw: 0, pitch: 0 },
      currentAim: { yaw: 12, pitch: 0 },
      nowMs: 1000,
      pannedAwaySinceMs: null,
    });
    expect(still.cancel).toBe(false);
    expect(still.pannedAwaySinceMs).toBeNull();

    const firstAway = shouldCancelStalePanScan({
      reason: 'gyro-shift',
      captureAim: { yaw: 0, pitch: 0 },
      currentAim: { yaw: -50, pitch: 0 },
      nowMs: 1000,
      pannedAwaySinceMs: null,
    });
    expect(firstAway.cancel).toBe(false);
    expect(firstAway.pannedAwaySinceMs).toBe(1000);

    const settledAway = shouldCancelStalePanScan({
      reason: 'gyro-shift',
      captureAim: { yaw: 0, pitch: 0 },
      currentAim: { yaw: -50, pitch: 0 },
      nowMs: 1900,
      pannedAwaySinceMs: firstAway.pannedAwaySinceMs,
    });
    expect(settledAway.cancel).toBe(true);

    // Never cancels manual or initial scans.
    expect(shouldCancelStalePanScan({
      reason: 'manual',
      captureAim: { yaw: 0, pitch: 0 },
      currentAim: { yaw: -90, pitch: 0 },
      nowMs: 5000,
      pannedAwaySinceMs: 1000,
    }).cancel).toBe(false);
    expect(isStalePanAbort(new Error('stale_pan_cancel'))).toBe(true);
    expect(isStalePanAbort(new Error('HTTP 500'))).toBe(false);
  });
});
