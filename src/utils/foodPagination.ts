/**
 * Meal-history pagination math.
 *
 * Class: COMBINED_LIST_PAGINATION — the history list mixes saved food logs
 * with job cards, but the server pages food logs only (`OFFSET` over
 * `food_logs`). Any fetch decision measured against the *combined* list
 * length false-negatives as soon as job cards pad the list (page 2+ then
 * shows job cards and never loads meals), and fetching only the tapped page
 * leaves a permanent gap when a page was skipped. Measure against loaded
 * food logs and fill every missing food window up to the target page.
 *
 * Sensor: `src/utils/__tests__/foodPagination.test.ts`.
 */

export interface FoodFetchPlanArgs {
  /** Food logs currently in memory (NOT the combined logs+jobs list). */
  loadedFoods: number;
  /** 1-based page the user is turning to. */
  targetPage: number;
  /** Rows per page (matches `FOOD_HISTORY_PAGE_SIZE`). */
  pageSize: number;
  /** Server-reported total food count, when known. */
  totalFoods?: number;
}

/**
 * Food-log pages (1-based) still missing to fill `targetPage`.
 *
 * Known total: every missing window up to the target (skipped pages leave
 * no gaps). Unknown total: only the single next window, and only when every
 * previous window came back full — a short window means the server is
 * exhausted, so this self-terminates with no flag and no unbounded
 * fetching. An unknown total must never permanently disable fetching
 * (that failure mode collapses history to ~2 pages with no recovery).
 */
export function missingFoodPages(
  loadedFoods: number,
  targetPage: number,
  pageSize: number,
  totalFoods?: number,
): number[] {
  const safeLoaded = Math.max(0, Math.floor(loadedFoods) || 0);
  const safeSize = Math.max(1, Math.floor(pageSize) || 1);
  const safeTarget = Math.max(1, Math.floor(targetPage) || 1);
  const reported = typeof totalFoods === 'number' && totalFoods > 0 ? Math.floor(totalFoods) : 0;
  if (reported <= 0) {
    const nextPage = Math.floor(safeLoaded / safeSize) + 1;
    if (safeTarget >= nextPage && safeLoaded >= (nextPage - 1) * safeSize) {
      return [nextPage];
    }
    return [];
  }
  const total = Math.max(reported, safeLoaded);
  const needUntil = Math.min(safeTarget * safeSize, total);
  const pages: number[] = [];
  let cursor = safeLoaded;
  let guard = 0;
  while (cursor < needUntil && guard < 1000) {
    guard += 1;
    pages.push(Math.floor(cursor / safeSize) + 1);
    cursor += safeSize;
  }
  return pages;
}

/** Whether turning to `targetPage` must pull food pages first. */
export function needsFoodFetch(args: {
  searchTerm: string;
  loadedFoods: number;
  targetPage: number;
  pageSize: number;
  totalFoods?: number;
}): boolean {
  if ((args.searchTerm || '').length > 0) return false;
  return (
    missingFoodPages(args.loadedFoods, args.targetPage, args.pageSize, args.totalFoods).length > 0
  );
}

/**
 * Whether a sync should fire a one-row count probe to recover an unknown
 * meal total (class ALWAYS_COUNT_FALLBACK self-heal). Fires only when a
 * full window is already loaded (evidence more exists) and the total was
 * never learned, throttled to one probe per `minIntervalMs` so a persistently
 * failing backend is not hammered on every sync.
 */
export function shouldProbeFoodTotal(args: {
  totalFoods?: number;
  loadedFoods: number;
  pageSize: number;
  lastProbeAtMs?: number;
  nowMs: number;
  minIntervalMs?: number;
}): boolean {
  const known = typeof args.totalFoods === 'number' && args.totalFoods > 0;
  if (known) return false;
  const size = Math.max(1, Math.floor(args.pageSize) || 1);
  if (Math.floor(args.loadedFoods) < size) return false;
  const interval = Math.max(0, args.minIntervalMs ?? 5 * 60 * 1000);
  const last = typeof args.lastProbeAtMs === 'number' ? args.lastProbeAtMs : 0;
  if (last <= 0) return true; // never probed: due immediately
  return args.nowMs - last >= interval;
}

/**
 * Whether a fresh page load owes one background incremental pull even though
 * the cached bundle already carries a positive meal total (class
 * STALE_TOTAL_DEADLOCK).
 *
 * `sessionStorage`'s `synced_<uid>` flag survives a reload, and the loader
 * used to read that as "never sync again" whenever local data and a positive
 * count were cached. A poisoned low count (e.g. 75 rows → "Page 1 of 5") and
 * every meal added since the last sync were then permanently invisible.
 * One pull per *page load* is enough: it is incremental, the count query is
 * unfiltered, and the caller's ref caps it at one attempt per load.
 *
 * Fresh-session and empty-local loads have their own dedicated branches and
 * are deliberately excluded here so a single load never pulls twice.
 */
export function shouldRunReloadHeal(args: {
  hasSyncedThisSession: boolean;
  hasLocalData: boolean;
  storedTotal?: number;
  healedThisPageLoad: boolean;
}): boolean {
  if (!args.hasSyncedThisSession) return false;
  if (!args.hasLocalData) return false;
  const knownTotal = typeof args.storedTotal === 'number' && args.storedTotal > 0;
  return knownTotal && !args.healedThisPageLoad;
}
