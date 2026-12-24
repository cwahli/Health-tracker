/**
 * Contract #934 Step 1/2 — model resolution and prompt reuse sensors.
 *
 * Locks:
 *  - `auto` resolves to the OpenKodo primary when a key is configured and to
 *    the Gemini default otherwise (so a keyless host never changes behaviour);
 *  - an explicit engine is always respected;
 *  - OpenKodo primary fails over to gemini-3.1-flash-lite then
 *    gemini-3.5-flash-lite, and can be pinned to OpenKodo only (0 Gemini RPD);
 *  - already-mapped labels are sent to the model so it reuses the exact text.
 */
import { describe, it, expect } from 'vitest';
import {
  LIVE_COMPARE_SCAN_MODEL_AUTO,
  LIVE_COMPARE_MENU_SCAN_LONG_EDGE,
  LIVE_COMPARE_SHELF_SCAN_LONG_EDGE,
  OPENKODO_LIVE_COMPARE_FALLBACK,
  OPENKODO_LIVE_COMPARE_PRIMARY,
  OPENKODO_LIVE_COMPARE_THINKING_EFFORT,
  liveCompareFailoverChain,
  resolveLiveCompareScanModel,
} from './liveCompareScan.js';
import {
  buildLiveComparePass1Prompt,
  buildLiveCompareSinglePassPrompt,
  formatKnownLabels,
} from './liveCompareInstructions.js';

describe('resolveLiveCompareScanModel (#934)', () => {
  it('picks the OpenKodo OpenKodo primary only when a key is configured', () => {
    expect(resolveLiveCompareScanModel('auto', { openKodoConfigured: true })).toBe(OPENKODO_LIVE_COMPARE_PRIMARY);
    expect(resolveLiveCompareScanModel(LIVE_COMPARE_SCAN_MODEL_AUTO, { openKodoConfigured: true }))
      .toBe(OPENKODO_LIVE_COMPARE_PRIMARY);
    expect(resolveLiveCompareScanModel(undefined, { openKodoConfigured: true })).toBe(OPENKODO_LIVE_COMPARE_PRIMARY);
  });

  it('keeps the Gemini default when no key is configured', () => {
    expect(resolveLiveCompareScanModel('auto', { openKodoConfigured: false })).toBe('gemini-3.5-flash-lite');
    expect(resolveLiveCompareScanModel('', { openKodoConfigured: false })).toBe('gemini-3.5-flash-lite');
  });

  it('never overrides an explicit engine', () => {
    expect(resolveLiveCompareScanModel('gemini-3.1-flash-lite', { openKodoConfigured: true }))
      .toBe('gemini-3.1-flash-lite');
    expect(resolveLiveCompareScanModel('openkodo/glm-5.3-flash', { openKodoConfigured: true }))
      .toBe('openkodo/glm-5.3-flash');
  });

  it('ships distinct M2-proven DeepSeek buckets (primary / fallback)', () => {
    expect(OPENKODO_LIVE_COMPARE_PRIMARY).toBe('openkodo/deepseek-v4.1-flash-1017');
    expect(OPENKODO_LIVE_COMPARE_FALLBACK).toBe('openkodo/deepseek-v4.1-flash-1214');
  });
});

describe('liveCompareFailoverChain with an OpenKodo primary (#934)', () => {
  it('falls back to gemini-3.1 then gemini-3.5', () => {
    expect(liveCompareFailoverChain(OPENKODO_LIVE_COMPARE_PRIMARY, {
      openKodoConfigured: true,
      geminiDisabled: false,
      nowMs: 1000,
    })).toEqual([
      OPENKODO_LIVE_COMPARE_PRIMARY,
      'gemini-3.1-flash-lite',
      'gemini-3.5-flash-lite',
      OPENKODO_LIVE_COMPARE_FALLBACK,
    ]);
  });

  it('can be pinned to OpenKodo only (0 Gemini RPD)', () => {
    expect(liveCompareFailoverChain(OPENKODO_LIVE_COMPARE_PRIMARY, {
      openKodoConfigured: true,
      geminiDisabled: true,
      nowMs: 1000,
    })).toEqual([OPENKODO_LIVE_COMPARE_PRIMARY, OPENKODO_LIVE_COMPARE_FALLBACK]);
  });

  it('keeps the Gemini-first order for a Gemini primary', () => {
    expect(liveCompareFailoverChain('gemini-3.5-flash-lite', {
      openKodoConfigured: true,
      geminiDisabled: false,
      nowMs: 1000,
    })).toEqual(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', OPENKODO_LIVE_COMPARE_FALLBACK]);
  });
});

describe('knownLabels prompt reuse (#934 Step 2)', () => {
  it('formats a de-duplicated, capped list', () => {
    const text = formatKnownLabels(['Jam / Confiture', 'jam / confiture', 'Sausage / Saucisson'], 25);
    expect(text).toContain('"Jam / Confiture"');
    expect(text).toContain('"Sausage / Saucisson"');
    // case-insensitive duplicate removed
    expect(text.toLowerCase().split('jam / confiture').length - 1).toBe(1);
  });

  it('caps at 25 short labels and ignores oversize strings', () => {
    const labels = Array.from({ length: 40 }, (_, i) => `Item ${i} / Article ${i}`);
    const text = formatKnownLabels([...labels, 'x'.repeat(200)], 25);
    const parsed = JSON.parse(text.slice(text.indexOf('[')));
    expect(parsed).toHaveLength(25);
    expect(parsed).not.toContain('x'.repeat(200));
  });

  it('returns an empty string when there is nothing to reuse', () => {
    expect(formatKnownLabels([])).toBe('');
    expect(formatKnownLabels(undefined)).toBe('');
  });

  it('is appended to the single-pass and Pass 1 prompts', () => {
    const knownLabels = ['Jam / Confiture'];
    expect(buildLiveCompareSinglePassPrompt({ imageCount: 1, knownLabels }))
      .toContain('Jam / Confiture');
    expect(buildLiveComparePass1Prompt({ imageCount: 1, knownLabels }))
      .toContain('Jam / Confiture');
    expect(buildLiveCompareSinglePassPrompt({ imageCount: 1 }))
      .not.toContain('Already mapped');
  });
});

describe('M2-proven production defaults (#974)', () => {
  it('uses distinct primary and fallback OpenKodo buckets', () => {
    expect(OPENKODO_LIVE_COMPARE_PRIMARY).not.toBe(OPENKODO_LIVE_COMPARE_FALLBACK);
    expect(OPENKODO_LIVE_COMPARE_PRIMARY).toMatch(/^openkodo\/deepseek-v4\.1-flash-/);
    expect(OPENKODO_LIVE_COMPARE_FALLBACK).toMatch(/^openkodo\/deepseek-v4\.1-flash-/);
  });

  it('declares the probed OpenKodo reasoning_effort and M2 resolution split', () => {
    expect(['none', 'low']).toContain(OPENKODO_LIVE_COMPARE_THINKING_EFFORT);
    expect(LIVE_COMPARE_SHELF_SCAN_LONG_EDGE).toBe(512);
    expect(LIVE_COMPARE_MENU_SCAN_LONG_EDGE).toBe(1024);
    expect(LIVE_COMPARE_MENU_SCAN_LONG_EDGE).toBeGreaterThanOrEqual(LIVE_COMPARE_SHELF_SCAN_LONG_EDGE);
  });
});
