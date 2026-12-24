/**
 * Contract #934 Step 2 — duplicate-inflation sensor.
 *
 * The owner's fridge run produced 29 inventory rows for ~14 real foods because
 * the same jar came back as "Sausage / Saucisson" and "Saucisson / Dry cured
 * sausage", "Fruit Spread / Confiture de fruits" and "Jam / Confiture". These
 * tests lock the bilingual/synonym matcher and the drift-tolerant merge so the
 * class cannot come back.
 */
import { describe, it, expect } from 'vitest';
import {
  SessionInventory,
  canonicalLabelText,
  isStrongLabelMatch,
  labelSegments,
  labelsMatch,
} from './sessionInventory.js';
import { normalizeLiveCompareManifest } from '../components/LiveCompare/liveCompareCanvas.js';

function manifestWithItems(items: Array<{ id: string; label: string; box: [number, number, number, number] }>) {
  return normalizeLiveCompareManifest({
    items: items.map((it) => ({ id: it.id, label: it.label, box_2d: it.box })),
    ranked: items.map((it, index) => ({ id: it.id, rank: index + 1, level: 'neutral', approxNutrients: {}, short_reason: '' })),
    summary: 'dedupe',
    recommendedId: items[0]?.id || '',
  });
}

describe('labelSegments / canonicalLabelText (#934 Step 2)', () => {
  it('splits a bilingual label into independent segments', () => {
    expect(labelSegments('Sausage / Saucisson')).toEqual(['Sausage', 'Saucisson']);
    expect(labelSegments('Saucisson / Dry cured sausage')).toEqual(['Saucisson', 'Dry cured sausage']);
    expect(labelSegments('Black Olives Pouch (Right) / Black Olives')).toEqual([
      'Black Olives Pouch',
      'Black Olives',
    ]);
  });

  it('collapses bilingual synonyms to one canonical form', () => {
    expect(canonicalLabelText('Jam / Confiture')).toBe('jam');
    expect(canonicalLabelText('Fruit Spread / Confiture de fruits')).toBe('jam');
    expect(canonicalLabelText('Sausage / Saucisson')).toBe('sausage');
    expect(canonicalLabelText('Saucisson / Dry cured sausage')).toBe('sausage');
    expect(canonicalLabelText('Peanut Butter / Beurre de cacahuète')).toBe(canonicalLabelText('Pâte à tartiner aux cacahuètes'));
    expect(canonicalLabelText('Soy Sauce / Sauce soja')).toBe('soy sauce');
    expect(canonicalLabelText('Mustard / Moutarde')).toBe('mustard');
    expect(canonicalLabelText('Honey / Miel')).toBe('honey');
  });

  it('keeps genuinely different products apart', () => {
    expect(canonicalLabelText('Green Olives')).not.toBe(canonicalLabelText('Black Olives'));
    expect(labelsMatch('Green Olives', 'Black Olives')).toBe(false);
    expect(labelsMatch('Greek Yogurt / Yogurt', 'Cheddar Cheese / Fromage')).toBe(false);
  });
});

describe('labelsMatch bilingual pairs (#934 Step 2)', () => {
  it('merges the owner-reported duplicate pairs', () => {
    expect(labelsMatch('Sausage / Saucisson', 'Saucisson / Dry cured sausage')).toBe(true);
    expect(labelsMatch('Fruit Spread / Confiture de fruits', 'Jam / Confiture')).toBe(true);
    expect(labelsMatch('Peanut Butter / Beurre de cacahuète', 'Pâte à tartiner aux cacahuètes / Peanut butter')).toBe(true);
    expect(labelsMatch('Soy Sauce / Sauce soja', 'Sauce soja / Soy sauce')).toBe(true);
  });

  it('still merges an English label with its French half', () => {
    expect(labelsMatch('Mustard', 'Mustard / Moutarde')).toBe(true);
    expect(labelsMatch('Honey', 'Miel')).toBe(true);
  });
});

describe('isStrongLabelMatch (#934 Step 2)', () => {
  it('is true for exact canonical/bilingual equality', () => {
    expect(isStrongLabelMatch('Sausage / Saucisson', 'Saucisson / Dry cured sausage')).toBe(true);
    expect(isStrongLabelMatch('Jam / Confiture', 'Jam')).toBe(true);
  });

  it('is false for generic container labels so packaging never merges blindly', () => {
    expect(isStrongLabelMatch('Jar', 'Jar')).toBe(false);
    expect(isStrongLabelMatch('Packaged Food', 'Packaged Food')).toBe(false);
  });

  it('is false for different products that share a container word', () => {
    expect(isStrongLabelMatch('Green Olives', 'Black Olives')).toBe(false);
  });
});

describe('SessionInventory drift-tolerant dedupe (#934 Step 2)', () => {
  it('merges the same bilingual item across a drifted pose that exceeds the overlap radius', () => {
    const inv = new SessionInventory();
    inv.addScan({
      keyframeId: 'kf_1',
      section: 'fridge_top_shelf',
      manifest: manifestWithItems([{ id: 'i1', label: 'Sausage / Saucisson', box: [200, 200, 500, 500] }]),
      pose: { camX: 0, camY: 0 },
    });
    // Tracker lost lock: the same jar is re-detected ~1.6 viewport units away,
    // past the 0.85 overlap radius, so only a strong label match can merge it.
    inv.addScan({
      keyframeId: 'kf_2',
      section: 'fridge_top_shelf',
      manifest: manifestWithItems([{ id: 'i1', label: 'Saucisson / Dry cured sausage', box: [280, 300, 580, 600] }]),
      pose: { camX: 1.2, camY: 1.0 },
      driftMerge: true,
    });
    expect(inv.list()).toHaveLength(1);
    expect(inv.list()[0].viewCount).toBe(2);
  });

  it('does not drift-merge while the tracker still holds lock', () => {
    const inv = new SessionInventory();
    inv.addScan({
      keyframeId: 'kf_1',
      section: 'top',
      manifest: manifestWithItems([{ id: 'i1', label: 'Sausage / Saucisson', box: [200, 200, 500, 500] }]),
      pose: { camX: 0, camY: 0 },
    });
    inv.addScan({
      keyframeId: 'kf_2',
      section: 'top',
      manifest: manifestWithItems([{ id: 'i1', label: 'Saucisson / Dry cured sausage', box: [280, 300, 580, 600] }]),
      pose: { camX: 1.2, camY: 1.0 },
    });
    expect(inv.list()).toHaveLength(2);
  });

  it('keeps distinct items on different shelves separate even when labels are close', () => {
    const inv = new SessionInventory();
    inv.addScan({
      keyframeId: 'kf_1',
      section: 'fridge_top_shelf',
      manifest: manifestWithItems([{ id: 'i1', label: 'Greek Yogurt / Yogurt', box: [100, 100, 400, 400] }]),
      pose: { camX: 0, camY: 0 },
    });
    // Same wording, far away section: must stay two rows.
    inv.addScan({
      keyframeId: 'kf_2',
      section: 'freezer_drawer',
      manifest: manifestWithItems([{ id: 'i1', label: 'Greek Yogurt / Yogurt', box: [120, 120, 420, 420] }]),
      pose: { camX: 6.0, camY: 6.0 },
      driftMerge: true,
    });
    expect(inv.list()).toHaveLength(2);
  });

  it('does not merge generic container labels across drift', () => {
    const inv = new SessionInventory();
    inv.addScan({
      keyframeId: 'kf_1',
      section: 'door',
      manifest: manifestWithItems([{ id: 'i1', label: 'Jar / Bocal', box: [100, 100, 400, 400] }]),
      pose: { camX: 0, camY: 0 },
    });
    inv.addScan({
      keyframeId: 'kf_2',
      section: 'door',
      manifest: manifestWithItems([{ id: 'i1', label: 'Jar / Bocal', box: [150, 150, 450, 450] }]),
      pose: { camX: 1.3, camY: 1.3 },
      driftMerge: true,
    });
    expect(inv.list()).toHaveLength(2);
  });

  it('collapses the owner 2-shelf case from 4 rows to 2 rows', () => {
    const inv = new SessionInventory();
    inv.addScan({
      keyframeId: 'kf_1',
      section: 'top',
      manifest: manifestWithItems([
        { id: 'i1', label: 'Sausage / Saucisson', box: [100, 100, 300, 300] },
        { id: 'i2', label: 'Fruit Spread / Confiture de fruits', box: [600, 600, 800, 800] },
      ]),
      pose: { camX: 0, camY: 0 },
    });
    inv.addScan({
      keyframeId: 'kf_2',
      section: 'top',
      manifest: manifestWithItems([
        { id: 'i1', label: 'Saucisson / Dry cured sausage', box: [110, 110, 310, 310] },
        { id: 'i2', label: 'Jam / Confiture', box: [610, 610, 810, 810] },
      ]),
      pose: { camX: 0.2, camY: 0.1 },
    });
    expect(inv.list()).toHaveLength(2);
  });
});

describe('M2 dense-shelf duplicate facing guard (#974)', () => {
  it('collapses repeated facing boxes of one SKU inside a single manifest', () => {
    const inv = new SessionInventory();
    inv.addScan({
      keyframeId: 'kf_shelf',
      section: 'bread_aisle',
      manifest: manifestWithItems([
        { id: 'i1', label: 'Harrys Rustique / Rustic Bread', box: [200, 400, 320, 580] },
        { id: 'i2', label: 'Harrys Rustique / Rustic Bread', box: [205, 405, 325, 585] },
        { id: 'i3', label: 'Jacquet Pain de Mie', box: [400, 100, 520, 280] },
      ]),
      pose: { camX: 0, camY: 0 },
      frameQuality: 0.9,
      scene: 'shelf',
    });
    expect(inv.list()).toHaveLength(2);
  });

  it('does not mint inventory rows for bare generic containers', () => {
    const inv = new SessionInventory();
    inv.addScan({
      keyframeId: 'kf_drawer',
      section: 'empty_drawer',
      manifest: manifestWithItems([
        { id: 'i1', label: 'Ramekin', box: [200, 200, 400, 400] },
        { id: 'i2', label: 'Bouteille / Bottle', box: [500, 200, 700, 400] },
        { id: 'i3', label: 'Soy Sauce Bottle', box: [300, 600, 500, 800] },
      ]),
      pose: { camX: 0, camY: 0 },
      frameQuality: 0.9,
      scene: 'shelf',
    });
    expect(inv.list().map((i) => i.label)).toEqual(['Soy Sauce Bottle']);
  });
});
