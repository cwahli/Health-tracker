import { describe, it, expect } from 'vitest';
import { missingFoodPages, needsFoodFetch, shouldProbeFoodTotal, shouldRunReloadHeal } from '../foodPagination';

/**
 * Sensor for class COMBINED_LIST_PAGINATION: the meals history list mixes
 * saved food logs with job cards, but the server pages food logs only.
 * The old trigger measured the fetch decision against the combined list
 * length, so any job card in the list silently disabled page-2+ meal loads.
 */
describe('Meal history pagination (COMBINED_LIST_PAGINATION sensor)', () => {
  const PAGE = 15;

  it('fetches page 2 when job cards pad the combined list past the food window', () => {
    // Reported shape: 15 meals loaded, 8 job cards visible, 387 meals total.
    const loadedFoods = 15;
    const combinedLength = 23;
    const totalFoodsCount = 387;
    const targetPage = 2;

    // The old inline condition — pinned here as the diagnosis, must stay false:
    // neededIndex (15) >= combinedLength (23) is false, so no fetch ever fired.
    const neededIndex = (targetPage - 1) * PAGE;
    const oldCondition = neededIndex >= combinedLength && combinedLength < totalFoodsCount;
    expect(oldCondition).toBe(false);

    // The fixed food-space decision fires for exactly page 2.
    expect(missingFoodPages(loadedFoods, targetPage, PAGE, totalFoodsCount)).toEqual([2]);
    expect(
      needsFoodFetch({ searchTerm: '', loadedFoods, targetPage, pageSize: PAGE, totalFoods: totalFoodsCount }),
    ).toBe(true);
  });

  it('fills every skipped page so jumps leave no gaps', () => {
    expect(missingFoodPages(15, 3, PAGE, 387)).toEqual([2, 3]);
    expect(missingFoodPages(15, 4, PAGE, 387)).toEqual([2, 3, 4]);
  });

  it('fetches nothing when the target window is already loaded', () => {
    expect(missingFoodPages(30, 2, PAGE, 387)).toEqual([]);
    expect(missingFoodPages(45, 3, PAGE, 387)).toEqual([]);
    expect(
      needsFoodFetch({ searchTerm: '', loadedFoods: 30, targetPage: 2, pageSize: PAGE, totalFoods: 387 }),
    ).toBe(false);
  });

  it('never fetches while searching (server window does not apply to filters)', () => {
    expect(
      needsFoodFetch({ searchTerm: 'oatmeal', loadedFoods: 15, targetPage: 2, pageSize: PAGE, totalFoods: 387 }),
    ).toBe(false);
  });

  it('unknown total still recovers one window at a time (never stuck at ~2 pages)', () => {
    // Count starved on a slow link: 15 loaded, total unknown, turn to page 2.
    expect(missingFoodPages(15, 2, PAGE, undefined)).toEqual([2]);
    expect(missingFoodPages(15, 2, PAGE, 0)).toEqual([2]);
    // No skipping ahead blindly: a jump fills progressively, one window per turn.
    expect(missingFoodPages(15, 3, PAGE, undefined)).toEqual([2]);
    // Covered windows never refetch.
    expect(missingFoodPages(30, 2, PAGE, undefined)).toEqual([]);
    // Past the end with an exhausted server: only the next window is
    // re-attempted (bounded, self-terminating once it comes back short).
    expect(missingFoodPages(45, 4, PAGE, undefined)).toEqual([4]);
    expect(missingFoodPages(45, 5, PAGE, undefined)).toEqual([4]);
  });

  it('stops at the reported total instead of overshooting', () => {
    // 20 meals total: page 2 needs rows 15..19 → only page 2, nothing beyond.
    expect(missingFoodPages(15, 3, PAGE, 20)).toEqual([2]);
    expect(missingFoodPages(20, 3, PAGE, 20)).toEqual([]);
  });

  it('handles boundary equality: exactly one window loaded still pulls the next', () => {
    expect(missingFoodPages(15, 2, PAGE, 30)).toEqual([2]);
  });

  describe('shouldProbeFoodTotal — unknown-total self-heal', () => {
    it('probes when a full window is loaded but no total was ever learned', () => {
      expect(
        shouldProbeFoodTotal({ totalFoods: undefined, loadedFoods: 15, pageSize: PAGE, nowMs: 1000 }),
      ).toBe(true);
    });

    it('never probes once the total is known', () => {
      expect(
        shouldProbeFoodTotal({ totalFoods: 387, loadedFoods: 15, pageSize: PAGE, nowMs: 1000 }),
      ).toBe(false);
    });

    it('never probes on a short (exhausted) window — nothing left to count', () => {
      expect(
        shouldProbeFoodTotal({ totalFoods: undefined, loadedFoods: 7, pageSize: PAGE, nowMs: 1000 }),
      ).toBe(false);
    });

    it('throttles repeat probes while the backend keeps failing', () => {
      const base = { totalFoods: undefined, loadedFoods: 30, pageSize: PAGE, lastProbeAtMs: 1000 };
      expect(shouldProbeFoodTotal({ ...base, nowMs: 1000 })).toBe(false);
      expect(shouldProbeFoodTotal({ ...base, nowMs: 61_000 })).toBe(false);
      expect(shouldProbeFoodTotal({ ...base, nowMs: 301_001 })).toBe(true);
    });
  });

  describe('shouldRunReloadHeal — STALE_TOTAL_DEADLOCK sensor', () => {
    const cached = {
      hasSyncedThisSession: true,
      hasLocalData: true,
      storedTotal: 75, // 5 pages of 15 — the reported symptom
    };

    it('pulls once on reload even when the cached count is positive', () => {
      // Reproduces the deadlock: sessionStorage says synced and the bundle
      // has a positive count, so the old loader skipped the pull forever.
      expect(shouldRunReloadHeal({ ...cached, healedThisPageLoad: false })).toBe(true);
    });

    it('does not pull twice in the same page load', () => {
      expect(shouldRunReloadHeal({ ...cached, healedThisPageLoad: true })).toBe(false);
    });

    it('leaves fresh-session and empty-local loads to their own branches', () => {
      expect(shouldRunReloadHeal({ ...cached, hasSyncedThisSession: false, healedThisPageLoad: false })).toBe(false);
      expect(shouldRunReloadHeal({ ...cached, hasLocalData: false, healedThisPageLoad: false })).toBe(false);
    });

    it('does not duplicate the missing-total heal branch', () => {
      expect(shouldRunReloadHeal({ ...cached, storedTotal: undefined, healedThisPageLoad: false })).toBe(false);
      expect(shouldRunReloadHeal({ ...cached, storedTotal: 0, healedThisPageLoad: false })).toBe(false);
    });
  });
});
