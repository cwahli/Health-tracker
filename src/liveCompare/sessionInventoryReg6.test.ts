import { describe, expect, it } from 'vitest';
import {
  SessionInventory,
  MAX_NEEDS_USER_PER_SESSION,
  labelsMatchSemanticUnicode,
} from './sessionInventory.js';

describe('SessionInventory reg_6 temporal & needs_user (#974 v0.3.2)', () => {
  it('marks 1st sighting tentative and promotes to confirmed on 2nd distinct frame', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'f1',
      items: [{ name: 'Miel de fleurs', confidence: 0.85, region: 'r0c0', frame_id: 'f1' }],
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].temporalStatus).toBe('tentative');

    // Same frame repeated does NOT promote
    inv.addReg6Frame({
      frameId: 'f1',
      items: [{ name: 'Honey', confidence: 0.9, region: 'r0c1', frame_id: 'f1' }],
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].temporalStatus).toBe('tentative');

    // Second distinct frame promotes via semantic merge
    inv.addReg6Frame({
      frameId: 'f2',
      items: [{ name: 'Honey', confidence: 0.92, region: 'r1c0', frame_id: 'f2' }],
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].temporalStatus).toBe('confirmed');
    expect(inv.list()[0].confidence).toBe('confirmed');
    expect(inv.list()[0].rawConfidence).toBe(0.92);
  });

  it('preserves CJK labels and never over-merges distinct bread/biscuit/ice cream items', () => {
    expect(labelsMatchSemanticUnicode('酸辣汤', '酸辣汤', { textHeavy: true })).toBe(true);
    expect(labelsMatchSemanticUnicode('酸辣汤', '宫保鸡丁', { textHeavy: true })).toBe(false);
    expect(labelsMatchSemanticUnicode('Harry\'s Rustique whole grain', 'Pain de mie brioche')).toBe(false);
    expect(labelsMatchSemanticUnicode('Magnum Double Caramel', 'Extreme Vanilla cone')).toBe(false);
    expect(labelsMatchSemanticUnicode('Peanut butter', 'Beurre de cacahuete')).toBe(true);
  });

  it('clears the scanning placeholder on non-empty and empty addReg6Frame calls', () => {
    const inv = new SessionInventory();
    inv.addScanningPlaceholder({ keyframeId: 'kf_nonempty', pose: { camX: 0, camY: 0 }, label: 'Scanning…' });
    inv.addScanningPlaceholder({ keyframeId: 'kf_empty', pose: { camX: 0, camY: 0 }, label: 'Scanning…' });
    expect(inv.list().filter((it) => it.confidence === 'scanning')).toHaveLength(2);

    inv.addReg6Frame({
      frameId: 'kf_nonempty',
      items: [{ name: 'Miel de fleurs', confidence: 0.85, region: 'r0c0', frame_id: 'kf_nonempty' }],
    });
    expect(inv.list().some((it) => it.keyframeId === 'kf_nonempty' && it.confidence === 'scanning')).toBe(false);
    expect(inv.list().some((it) => it.keyframeId === 'kf_nonempty' && it.label === 'Miel de fleurs')).toBe(true);

    inv.addReg6Frame({ frameId: 'kf_empty', items: [] });
    expect(inv.list().some((it) => it.keyframeId === 'kf_empty' && it.confidence === 'scanning')).toBe(false);
    expect(inv.list().some((it) => it.keyframeId === 'kf_empty')).toBe(false);
  });

  it('caps needs_user strictly at 3 per session and clears on confirmation or tap', () => {
    const inv = new SessionInventory();
    inv.addReg6Frame({
      frameId: 'f1',
      items: [
        { name: 'mystery jar alpha', confidence: 0.4, region: 'r0c0', frame_id: 'f1' },
        { name: 'blurry sauce beta', confidence: 0.45, region: 'r0c1', frame_id: 'f1' },
        { name: 'dark tub gamma', confidence: 0.5, region: 'r1c0', frame_id: 'f1' },
        { name: 'small tin delta', confidence: 0.55, region: 'r1c1', frame_id: 'f1' },
      ],
      unreadable: [
        { region: 'r2c0', reason: 'blurry', label: 'glare spot' },
        { region: 'r2c1', reason: 'occluded', label: 'hidden box' },
      ],
    });
    const prompts = inv.getNeedsUserPrompts();
    expect(prompts.length).toBeLessThanOrEqual(MAX_NEEDS_USER_PER_SESSION);
    expect(prompts.length).toBe(3);

    // Confirming one item via tap-to-identify removes its needs_user prompt
    const first = prompts[0];
    inv.addTapIdentifiedItem(
      { name: first.label, confidence: 0.95, region: 'tap', frame_id: 'tap_1' },
      [100, 100, 400, 400],
    );
    expect(inv.getNeedsUserPrompts().some((p) => p.label === first.label)).toBe(false);
    const matched = inv.list().find((it) => it.label === first.label);
    expect(matched?.temporalStatus).toBe('confirmed');
    expect(matched?.confidence).toBe('confirmed');
  });
});
