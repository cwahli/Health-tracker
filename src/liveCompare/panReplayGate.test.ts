import { describe, expect, it } from 'vitest';
import {
  countInventoryDuplicates,
  evaluateSceneAnchorBoxes,
  panVideoYawForFrame,
} from './panReplayGate.js';
import {
  buildReg6KeyframeReplaceOptions,
  filterV10OverlayRows,
  selectV10CountedItems,
} from './reg6RuntimeHelpers.js';

describe('#998 PR 1 panReplayGate helpers', () => {
  it('evaluates Scene A anchors and flags non-food distractor hits', () => {
    const good = evaluateSceneAnchorBoxes([
      { itemId: '1', label: 'dried chickpeas', inView: true, videoBox: { x: 0.02, y: 0.42, w: 0.22, h: 0.30 } },
      { itemId: '2', label: 'spaghetti pasta', inView: true, videoBox: { x: 0.28, y: 0.26, w: 0.34, h: 0.48 } },
      { itemId: '3', label: 'dried star anise', inView: true, videoBox: { x: 0.66, y: 0.32, w: 0.30, h: 0.30 } },
      { itemId: '4', label: 'St Hubert 41 margarine', inView: true, videoBox: { x: 0.64, y: 0.68, w: 0.32, h: 0.24 } },
    ]);
    expect(good.ok).toBe(true);
    expect(good.matchedAnchors).toHaveLength(4);
    expect(good.distractorHits).toHaveLength(0);

    const bad = evaluateSceneAnchorBoxes([
      { itemId: '1', label: 'dried chickpeas', inView: true, videoBox: { x: 0.02, y: 0.42, w: 0.22, h: 0.30 } },
      { itemId: '2', label: 'spaghetti', inView: true, videoBox: { x: 0.28, y: 0.26, w: 0.34, h: 0.48 } },
      { itemId: '3', label: 'St Hubert', inView: true, videoBox: { x: 0.64, y: 0.68, w: 0.32, h: 0.24 } },
      { itemId: '4', label: 'white sauce bottle', inView: true, videoBox: { x: 0.49, y: 0.62, w: 0.12, h: 0.22 } },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.distractorHits).toHaveLength(1);
    expect(bad.distractorHits[0].distractorId).toBe('ping_pong_cleaner');
  });

  it('counts semantic duplicates on nearby confirmed items while ignoring scanning placeholders', () => {
    const res = countInventoryDuplicates([
      { itemId: 'kf1_1', label: 'dried spaghetti', confidence: 'confirmed', pose: { camX: 0.5, camY: 0.5 } },
      { itemId: 'kf2_1', label: 'spaghetti', confidence: 'confirmed', pose: { camX: 0.52, camY: 0.5 } },
      { itemId: 'kf3_s', label: 'Scanning...', confidence: 'scanning', pose: { camX: 0.5, camY: 0.5 } },
      { itemId: 'kf4_1', label: 'dried spaghetti', confidence: 'confirmed', pose: { camX: 1.8, camY: 0.5 } },
    ]);
    expect(res.duplicateCount).toBe(1);
    expect(res.pairs[0]).toMatchObject({ a: 'kf1_1', b: 'kf2_1' });
  });

  it('computes smooth Scene A -> B -> A -> B -> A yaw trajectory', () => {
    expect(panVideoYawForFrame(1).yaw).toBe(0);
    expect(panVideoYawForFrame(10).yaw).toBeLessThan(-80);
    expect(panVideoYawForFrame(19).yaw).toBeCloseTo(2, 0);
    expect(panVideoYawForFrame(32).yaw).toBeLessThan(-100);
    expect(panVideoYawForFrame(43).yaw).toBe(0);
  });

  it('exposes current baseline runtime helpers unchanged', () => {
    expect(buildReg6KeyframeReplaceOptions(true)).toEqual({ replaceSameId: true });
    expect(buildReg6KeyframeReplaceOptions(false)).toEqual({});
    const rows = [
      { confidence: 'scanning', unclear: false, confirmed: false },
      { confidence: 'coarse', unclear: false, confirmed: false },
      { confidence: 'confirmed', unclear: false, confirmed: true },
    ];
    expect(filterV10OverlayRows(rows)).toHaveLength(2);
    expect(selectV10CountedItems(rows)).toHaveLength(1);
  });
});
