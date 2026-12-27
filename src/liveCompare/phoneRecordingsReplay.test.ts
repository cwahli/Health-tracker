import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SessionInventory } from './sessionInventory.js';
import { StationaryBoxHold } from './stationaryHold.js';
import { matchUntrackedFrameToKeyframe } from './untrackedKeyframeMatch.js';
import { handleFlakyNetworkScanRetry } from './relockManager.js';
import { AgentActivityStore } from './agentActivityModel.js';
import { countInventoryDuplicates } from './panReplayGate.js';
import { resolveV10TrackedViewBoxes } from '../components/LiveCompare/liveCompareCanvas.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const frpk2sTrace = JSON.parse(readFileSync(join(__dirname, '__fixtures__/frpk2s.trace.json'), 'utf8'));
const sxpgqgTrace = JSON.parse(readFileSync(join(__dirname, '__fixtures__/sxpgqg.trace.json'), 'utf8'));

function makeTableBowlFrame(w: number, h: number, shiftX = 0, shiftY = 0): Uint8Array {
  const buf = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const sx = x - shiftX;
      const sy = y - shiftY;
      // Soft wooden table + front rice/cabbage bowl + back squid plate (realistic close-up low-texture scene)
      let v = 96 + Math.round(10 * Math.sin(sx * 0.045) + 6 * Math.cos(sy * 0.055));
      const dFrontBowl = Math.hypot((sx - w * 0.44) / (w * 0.25), (sy - h * 0.64) / (h * 0.21));
      if (dFrontBowl < 1.0) v = Math.round(212 - 42 * dFrontBowl);
      const dRice = Math.hypot((sx - w * 0.34) / (w * 0.09), (sy - h * 0.59) / (h * 0.08));
      if (dRice < 1.0) v = 62;
      const dBackPlate = Math.hypot((sx - w * 0.62) / (w * 0.2), (sy - h * 0.28) / (h * 0.1));
      if (dBackPlate < 1.0) v = Math.round(186 - 38 * dBackPlate);
      buf[y * w + x] = Math.max(0, Math.min(255, v));
    }
  }
  return buf;
}

describe('Real phone recordings replay (#998 PR D — frpk2s & sxpgqg)', () => {
  it('sxpgqg: produces 0 duplicates on the two dishes under untracked close-up rescans', () => {
    expect(sxpgqgTrace.events.length).toBeGreaterThan(50);

    const w = 160;
    const h = 120;
    const kf1Gray = makeTableBowlFrame(w, h, 0, 0);
    // Simulate small close-up hand parallax shifts during kf_2, kf_3, kf_4 rescans
    const kfShifts = [
      { kfId: 'kf_2', dxPx: 8, dyPx: -3, aim: { yaw: 277.6, pitch: -42.9 } },
      { kfId: 'kf_3', dxPx: 14, dyPx: -5, aim: { yaw: 275.7, pitch: -41.5 } },
      { kfId: 'kf_4', dxPx: 10, dyPx: -2, aim: { yaw: 275.3, pitch: -36.4 } },
    ];

    const inv = new SessionInventory();
    const frontBox: [number, number, number, number] = [430, 190, 850, 690];
    const backBox: [number, number, number, number] = [180, 420, 380, 820];

    inv.addReg6Frame({
      frameId: 'kf_1',
      items: [
        { name: 'multigrain rice and cabbage bowl', edible: true, category: 'prepared_dish', confidence: 0.9, box_2d: frontBox, region: 'whole', frame_id: 'kf_1', source: 'whole' },
        { name: 'stir-fried squid', edible: true, category: 'prepared_dish', confidence: 0.85, box_2d: backBox, region: 'whole', frame_id: 'kf_1', source: 'whole' },
      ],
      pose: { camX: 0, camY: 0 },
      captureAim: { yaw: 278.0, pitch: -43.0 },
      captureFov: { hDeg: 52, vDeg: 68 },
    });

    for (const s of kfShifts) {
      const savedItems = inv.list().map((r) => ({ itemId: r.itemId, box_2d: r.box_2d }));
      const curGray = makeTableBowlFrame(w, h, s.dxPx, s.dyPx);
      const match = matchUntrackedFrameToKeyframe({
        prevGray: kf1Gray,
        prevWidth: w,
        prevHeight: h,
        prevItems: savedItems,
        curGray,
        curWidth: w,
        curHeight: h,
      });
      expect(match.matched).toBe(true);
      const dx1000 = (s.dxPx / w) * 1000;
      const dy1000 = (s.dyPx / h) * 1000;
      const shiftedFront: [number, number, number, number] = [
        Math.round(frontBox[0] + dy1000),
        Math.round(frontBox[1] + dx1000),
        Math.round(frontBox[2] + dy1000),
        Math.round(frontBox[3] + dx1000),
      ];
      const shiftedBack: [number, number, number, number] = [
        Math.round(backBox[0] + dy1000),
        Math.round(backBox[1] + dx1000),
        Math.round(backBox[2] + dy1000),
        Math.round(backBox[3] + dx1000),
      ];
      inv.addReg6Frame({
        frameId: s.kfId,
        items: [
          { name: 'cooked cabbage', edible: true, category: 'prepared_dish', confidence: 0.72, box_2d: shiftedFront, region: 'whole', frame_id: s.kfId, source: 'whole' },
          { name: 'stir-fried cabbage', edible: true, category: 'prepared_dish', confidence: 0.7, box_2d: shiftedBack, region: 'whole', frame_id: s.kfId, source: 'whole' },
        ],
        pose: { camX: 0, camY: 0 },
        projectedBoxesByItemId: match.projectedBoxesByItemId,
        captureAim: s.aim,
        captureFov: { hDeg: 52, vDeg: 68 },
      });
    }

    const rows = inv.list();
    expect(rows).toHaveLength(2);
    expect(countInventoryDuplicates(rows).duplicateCount).toBe(0);
  });

  it('sxpgqg: keeps boxes visible during stationary low_confidence_rejected dips and clears on pan', () => {
    const hold = new StationaryBoxHold<{ id: string; x: number; y: number; w: number; h: number; visible: boolean }>();
    const projected = [
      { id: 'kf_4_r6_1', x: 0.2, y: 0.43, w: 0.48, h: 0.42, visible: true },
      { id: 'kf_4_r6_2', x: 0.42, y: 0.18, w: 0.4, h: 0.2, visible: true },
    ];
    hold.noteTracked({ keyframeId: 'kf_4', projected, gyroAim: { yaw: 275.3, pitch: -36.4 } });

    const held = hold.resolve({ tracked: false, overlayBlurred: false, currentGyroAim: { yaw: 276.8, pitch: -37.2 } });
    expect(held.holding).toBe(true);
    const map = resolveV10TrackedViewBoxes({
      rows: [
        { itemId: 'kf_4_r6_1', localId: 'r6_1', label: 'rice bowl', box_2d: [430, 200, 850, 680] },
        { itemId: 'kf_4_r6_2', localId: 'r6_2', label: 'squid plate', box_2d: [180, 420, 380, 820] },
      ],
      overlayBlurred: false,
      trackedKeyframeId: held.keyframeId,
      projectedKeyframeId: held.keyframeId,
      projected: held.projected,
      manifestItems: [],
    });
    expect(map.get('kf_4_r6_1')?.inView).toBe(true);
    expect(map.get('kf_4_r6_2')?.inView).toBe(true);

    const panned = hold.resolve({ tracked: false, overlayBlurred: false, currentGyroAim: { yaw: 281.0, pitch: -36.4 } });
    expect(panned.holding).toBe(false);
    expect(panned.projected).toEqual([]);
  });

  it('frpk2s: caps consecutive 15s scan timeouts to one smaller retry after 2.5s backoff', () => {
    const timeouts = frpk2sTrace.events.filter((e: any) => e.cat === 'scan' && e.ev === 'timeout');
    expect(timeouts.length).toBeGreaterThanOrEqual(3);

    const firstDecision = handleFlakyNetworkScanRetry({
      attempt: 1,
      isTimeout: true,
      error: new Error(String(timeouts[0].data?.error || 'scan_idle_timeout_15000ms')),
    });
    expect(firstDecision.retry).toBe(true);
    expect(firstDecision.delayMs).toBe(2500);
    expect(firstDecision.smallerRetry).toBe(true);

    const secondDecision = handleFlakyNetworkScanRetry({
      attempt: 2,
      isTimeout: true,
      error: new Error(String(timeouts[1].data?.error || 'scan_idle_timeout_15000ms')),
    });
    expect(secondDecision.retry).toBe(false);
    expect(secondDecision.smallerRetry).toBe(false);
    expect(secondDecision.classification).toBe('exhausted');
  });

  it('frpk2s: replays agent activity cleanly and verifies duplicate tap timing + stationary soup hold', () => {
    const store = new AgentActivityStore();
    store.ingestEvents(frpk2sTrace.events);
    const snap = store.snapshot();
    expect(snap.totals.callCount).toBeGreaterThan(0);
    expect(snap.totals.timeoutCount).toBeGreaterThanOrEqual(2);

    const tapStarts = frpk2sTrace.events.filter(
      (e: any) => e.cat === 'scan' && e.ev === 'agent_call' && e.data?.role === 'tap' && e.data?.state === 'running',
    );
    expect(tapStarts.length).toBeGreaterThanOrEqual(2);
    expect(tapStarts[1].t - tapStarts[0].t).toBeLessThan(1500);

    const hold = new StationaryBoxHold();
    hold.noteTracked({
      keyframeId: 'kf_1',
      projected: [{ id: 'kf_1_r6_1', x: 0.15, y: 0.55, w: 0.7, h: 0.35, visible: true }],
      gyroAim: { yaw: 282.1, pitch: -34.3 },
    });
    expect(hold.resolve({ tracked: false, overlayBlurred: false, currentGyroAim: { yaw: 283.6, pitch: -33.9 } }).holding).toBe(true);
  });
});
