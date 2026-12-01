/**
 * Food History "latest uploaded first" ordering.
 *
 * The history list mixes saved food_logs with job cards (including queued,
 * running and succeeded-but-unsaved jobs). Meal `date` is when the food was
 * eaten; it is not when the meal was added to the app. Sorting by meal date
 * first leaves a newly uploaded meal with an older consumption date buried
 * below older uploads — especially visible for airport/trip meals logged in
 * one batch. Use the upload/creation timestamp as the primary key and let
 * meal date break ties.
 */

export type FoodHistoryOrderItem = {
  type: 'log' | 'job';
  data?: any;
  createdAt?: string | number;
};

function normalizeEpoch(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  // A 10-digit value is epoch seconds (e.g. proof_heal_000_1796126400_0);
  // 11–13 digits are epoch milliseconds.
  return Math.floor(Math.abs(raw)).toString().length <= 10 ? raw * 1000 : raw;
}

function timestampOf(value: unknown): number | null {
  if (typeof value === 'number') return normalizeEpoch(value);
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return normalizeEpoch(Number(trimmed));
  const parsed = new Date(trimmed).getTime();
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function idTimestamp(id: unknown): number | null {
  if (typeof id !== 'string') return null;
  // Saved ids carry creation time: food_1795554638665_..., meal_1795818096730,
  // proof_heal_000_1796126400_0. Take the first 10–13 digit run.
  const match = id.match(/(\d{10,13})/);
  if (!match) return null;
  return normalizeEpoch(Number(match[1]));
}

/**
 * When this item was uploaded/added to the app, in epoch ms.
 * Saved logs use the timestamp encoded in their id; job cards use createdAt
 * (the submission time), falling back to updatedAt for retried jobs.
 * Returns null when neither side knows, so the caller can fall back to meal date.
 */
export function getUploadedAtMs(item: FoodHistoryOrderItem): number | null {
  const data = item?.data || {};
  if (item.type === 'job') {
    return timestampOf(data.createdAt) ?? timestampOf(item.createdAt) ?? timestampOf(data.updatedAt);
  }
  return idTimestamp(data.id) ?? timestampOf(item.createdAt) ?? timestampOf(data.updated_at);
}

/**
 * Primary Food History comparator: newest upload first.
 * Returns 0 when both timestamps are missing or equal, letting the caller's
 * meal-date tie-breaker decide.
 */
export function compareUploadRecency(a: FoodHistoryOrderItem, b: FoodHistoryOrderItem): number {
  const aTs = getUploadedAtMs(a);
  const bTs = getUploadedAtMs(b);
  if (aTs === bTs) return 0;
  if (aTs === null) return 1;
  if (bTs === null) return -1;
  return bTs - aTs;
}
