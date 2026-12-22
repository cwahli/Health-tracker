import { describe, expect, it } from 'vitest';
import {
  LiveCompareItemStreamParser,
  buildCoarseManifestFromPass1Items,
  parseStreamEventLine,
} from './progressiveStream.js';

describe('LiveCompareItemStreamParser', () => {
  it('emits each item the moment its JSON object closes, across arbitrary chunks', () => {
    const parser = new LiveCompareItemStreamParser();
    const full = JSON.stringify({
      items: [
        { id: 'i1', label: 'Oats / Oat', box_2d: [10, 20, 300, 400], rank: 1, level: 'good' },
        { id: 'i2', label: 'Chips / Keripik', box_2d: [500, 100, 900, 600], rank: 2, level: 'alert' },
      ],
    });
    expect(parser.push(full.slice(0, 35))).toEqual([]);
    const firstChunk = parser.push(full.slice(35, 105));
    expect(firstChunk).toHaveLength(1);
    expect(firstChunk[0].id).toBe('i1');
    expect(firstChunk[0].rank).toBe(1);
    expect(firstChunk[0].level).toBe('good');
    const rest = parser.push(full.slice(105));
    expect(rest).toHaveLength(1);
    expect(rest[0].id).toBe('i2');
    expect(rest[0].box_2d).toEqual([500, 100, 900, 600]);
  });

  it('handles strings containing braces/brackets and escaped quotes', () => {
    const parser = new LiveCompareItemStreamParser();
    const full = '```json\n{"items":[{"id":"i1","label":"Soup {\\"hot\\"} [large]","box_2d":[1,2,3,4],"rank":1,"level":"neutral"}]}\n```';
    const events = parser.push(full);
    expect(events).toHaveLength(1);
    expect(events[0].label).toBe('Soup {"hot"} [large]');
  });

  it('emits nothing for an empty items array', () => {
    const parser = new LiveCompareItemStreamParser();
    expect(parser.push('{"items":[]}')).toEqual([]);
  });
});

describe('buildCoarseManifestFromPass1Items', () => {
  it('derives rank #1 recommendation and traffic-light levels without nutrients', () => {
    const manifest = buildCoarseManifestFromPass1Items([
      { id: 'i1', label: 'A', box_2d: [0, 0, 100, 100], rank: 2, level: 'warning' },
      { id: 'i2', label: 'B', box_2d: [100, 100, 200, 200], rank: 1, level: 'good' },
    ]);
    expect(manifest.items.map((i) => i.id)).toEqual(['i1', 'i2']);
    expect(manifest.ranked.map((r) => r.rank)).toEqual([1, 2]);
    expect(manifest.recommendedId).toBe('i2');
    expect(manifest.ranked.every((r) => Object.keys(r.approxNutrients).length === 0)).toBe(true);
  });
});

describe('parseStreamEventLine', () => {
  it('parses valid NDJSON lines and ignores blank/malformed ones', () => {
    expect(parseStreamEventLine('')).toBeNull();
    expect(parseStreamEventLine('{bad')).toBeNull();
    expect(parseStreamEventLine(JSON.stringify({ type: 'pass1_complete', manifest: {} }))?.type).toBe('pass1_complete');
  });
});
