/**
 * #998 UX-5 — Pure nutrition-label matching engine (Unicode-safe, zero DOM).
 *
 * Signals, strongest first:
 *   1. Explicit target (Scan label from an expanded column)
 *   2. Label box overlapping/inside a tracked packaged item box
 *   3. Product name / brand token overlap (Unicode NFKD, preserves CJK/Latin)
 *   4. Plausibility (label kcal/100g vs item estimate; form-compatible only)
 *
 * Hard safety rule: NEVER auto-apply to a wrong item.
 * - Plated / menu_line items are never label candidates.
 * - Unclear items are never label candidates.
 * - If a product name is present on the label and matches no candidate, return `no_match`.
 * - If no product name is present and 2+ similar packs exist within lead margin, return `ask`.
 */
import type { FoodForm, ItemNutritionStatus, Per100Values } from './nutritionModel.js';

export const LABEL_MATCH_CONFIG = {
  autoNameScore: 0.60,
  autoLeadMargin: 0.25,
  singleCandMinPlausibility: 0.55,
  minNamedMatchScore: 0.25,
  identicalNameThreshold: 0.90,
  identicalWeightTolerance: 0.10,
  boxIoUThreshold: 0.25,
  boxContainmentThreshold: 0.55,
  renameConflictThreshold: 0.50,
} as const;

export interface LabelMatchCandidate {
  itemId: string;
  label: string;
  form: FoodForm;
  status: ItemNutritionStatus;
  box_2d?: [number, number, number, number];
  inView: boolean;
  estimateKcalPer100?: number | null;
  weightG?: number | null;
}

export interface LabelMatchInput {
  productName?: string | null;
  per100: Partial<Per100Values>;
  netWeightG?: number | null;
  labelBox2d?: [number, number, number, number] | null;
}

export interface ScoredLabelCandidate {
  candidate: LabelMatchCandidate;
  nameScore: number;
  plausibility: number;
  boxOverlap: number;
  score: number;
}

export interface LabelMatchDecision {
  action: 'auto_apply' | 'ask' | 'no_match';
  targetItemIds: string[];
  identicalPackCount: number;
  reason:
    | 'explicit_target'
    | 'box_overlap'
    | 'name_match'
    | 'lead_margin'
    | 'identical_packs'
    | 'ambiguous_ask'
    | 'no_compatible_candidate'
    | 'label_name_unmatched';
  candidates: ScoredLabelCandidate[];
}

export function unicodeTokens(text: string | null | undefined): string[] {
  const cleaned = String(text || '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
  const raw = cleaned.match(/[\p{L}\p{N}]+/gu) || [];
  // For CJK/no-space scripts, also split long runs into 2-char bigrams for partial overlap.
  const out: string[] = [];
  for (const tok of raw) {
    out.push(tok);
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(tok) && tok.length >= 2) {
      for (let i = 0; i < tok.length - 1; i += 1) {
        out.push(tok.slice(i, i + 2));
      }
    }
  }
  return out;
}

export function tokenSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const ta = new Set(unicodeTokens(a));
  const tb = new Set(unicodeTokens(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of tb) {
    if (ta.has(t)) shared += 1;
  }
  return shared / Math.max(1, Math.min(ta.size, tb.size));
}

function boxArea(b: [number, number, number, number]): number {
  return Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
}

function intersectionArea(a: [number, number, number, number], b: [number, number, number, number]): number {
  const y0 = Math.max(a[0], b[0]);
  const x0 = Math.max(a[1], b[1]);
  const y1 = Math.min(a[2], b[2]);
  const x1 = Math.min(a[3], b[3]);
  return Math.max(0, y1 - y0) * Math.max(0, x1 - x0);
}

function boxIoU(a: [number, number, number, number], b: [number, number, number, number]): number {
  const inter = intersectionArea(a, b);
  if (inter <= 0) return 0;
  const union = boxArea(a) + boxArea(b) - inter;
  return union > 0 ? inter / union : 0;
}

function boxContainment(inner: [number, number, number, number], outer: [number, number, number, number]): number {
  const area = boxArea(inner);
  if (area <= 0) return 0;
  return intersectionArea(inner, outer) / area;
}

function kcalPlausibility(labelKcal: number | undefined, estimateKcal: number | null | undefined): number {
  if (!Number.isFinite(labelKcal) || !Number.isFinite(estimateKcal as number)) return 0.5;
  const lk = Number(labelKcal);
  const ek = Number(estimateKcal);
  const denom = Math.max(lk, ek, 1);
  return Math.max(0, 1 - Math.min(1, Math.abs(lk - ek) / denom));
}

function isPackCompatible(form: FoodForm): boolean {
  return form === 'packaged' || form === 'loose';
}

function findIdenticalPackIds(
  anchor: LabelMatchCandidate,
  allCompatible: LabelMatchCandidate[],
): string[] {
  const ids = [anchor.itemId];
  const anchorWeight = Number(anchor.weightG);
  for (const other of allCompatible) {
    if (other.itemId === anchor.itemId) continue;
    const sim = tokenSimilarity(anchor.label, other.label);
    if (sim < LABEL_MATCH_CONFIG.identicalNameThreshold) continue;
    const otherWeight = Number(other.weightG);
    if (anchorWeight > 0 && otherWeight > 0) {
      const diffFrac = Math.abs(anchorWeight - otherWeight) / Math.max(anchorWeight, otherWeight);
      if (diffFrac > LABEL_MATCH_CONFIG.identicalWeightTolerance) continue;
    }
    ids.push(other.itemId);
  }
  return ids;
}

export function matchNutritionLabel(args: {
  label: LabelMatchInput;
  candidates: LabelMatchCandidate[];
  explicitTargetItemId?: string | null;
}): LabelMatchDecision {
  const { label, candidates, explicitTargetItemId } = args;

  // Signal 1: Explicit target from expanded column ("Scan label").
  if (explicitTargetItemId) {
    const target = candidates.find((c) => c.itemId === explicitTargetItemId);
    if (target) {
      return {
        action: 'auto_apply',
        targetItemIds: [target.itemId],
        identicalPackCount: 1,
        reason: 'explicit_target',
        candidates: [{ candidate: target, nameScore: 1, plausibility: 1, boxOverlap: 1, score: 2 }],
      };
    }
  }

  // Only identified packaged/loose items are eligible candidates.
  // Unclear items and plated/menu_line dishes are never matched to a nutrition label.
  const compatible = candidates.filter((c) => c.status === 'identified' && isPackCompatible(c.form));
  if (compatible.length === 0) {
    return {
      action: 'no_match',
      targetItemIds: [],
      identicalPackCount: 0,
      reason: 'no_compatible_candidate',
      candidates: [],
    };
  }

  const labelName = String(label.productName || '').trim();
  const hasLabelName = labelName.length >= 2;
  const labelBox = label.labelBox2d && label.labelBox2d.length === 4 ? label.labelBox2d : null;

  // Score every compatible candidate safely (never crashes when length === 1).
  const scored: ScoredLabelCandidate[] = compatible.map((candidate) => {
    const nameScore = hasLabelName ? tokenSimilarity(labelName, candidate.label) : 0;
    const plausibility = kcalPlausibility(label.per100?.calories, candidate.estimateKcalPer100);
    let overlap = 0;
    if (labelBox && candidate.inView && candidate.box_2d && candidate.box_2d.length === 4) {
      overlap = Math.max(
        boxIoU(labelBox, candidate.box_2d),
        boxContainment(labelBox, candidate.box_2d),
      );
    }
    const score = nameScore + 0.3 * plausibility + (overlap >= LABEL_MATCH_CONFIG.boxIoUThreshold ? 0.5 : 0);
    return { candidate, nameScore, plausibility, boxOverlap: overlap, score };
  }).sort((a, b) => b.score - a.score);

  const best = scored[0];
  const second = scored.length >= 2 ? scored[1] : null;

  // Signal 2: Label box sits clearly inside/on a single in-view item box.
  const boxMatches = scored.filter(
    (s) => s.candidate.inView && s.boxOverlap >= LABEL_MATCH_CONFIG.boxIoUThreshold
      && (s.boxOverlap >= LABEL_MATCH_CONFIG.boxContainmentThreshold || boxIoU(labelBox!, s.candidate.box_2d!) >= LABEL_MATCH_CONFIG.boxIoUThreshold),
  );
  if (boxMatches.length === 1) {
    return {
      action: 'auto_apply',
      targetItemIds: [boxMatches[0].candidate.itemId],
      identicalPackCount: 1,
      reason: 'box_overlap',
      candidates: scored.slice(0, 3),
    };
  }

  // Hard guard: if the label explicitly names a product that matches NO candidate,
  // never force-apply it to an unrelated item.
  if (hasLabelName && best.nameScore < LABEL_MATCH_CONFIG.minNamedMatchScore) {
    return {
      action: 'no_match',
      targetItemIds: [],
      identicalPackCount: 0,
      reason: 'label_name_unmatched',
      candidates: scored.slice(0, 3),
    };
  }

  // Signal 3: Strong name match (check for identical packs).
  if (hasLabelName && best.nameScore >= LABEL_MATCH_CONFIG.autoNameScore) {
    const identicalIds = findIdenticalPackIds(best.candidate, compatible);
    // If another ungrouped candidate (different brand OR same name with incompatible pack weight)
    // matches strongly within lead margin, ask instead of guessing.
    if (
      second
      && second.nameScore >= LABEL_MATCH_CONFIG.autoNameScore
      && !identicalIds.includes(second.candidate.itemId)
      && best.score - second.score < LABEL_MATCH_CONFIG.autoLeadMargin
    ) {
      return {
        action: 'ask',
        targetItemIds: [],
        identicalPackCount: 0,
        reason: 'ambiguous_ask',
        candidates: scored.slice(0, 3),
      };
    }
    return {
      action: 'auto_apply',
      targetItemIds: identicalIds,
      identicalPackCount: identicalIds.length,
      reason: identicalIds.length > 1 ? 'identical_packs' : 'name_match',
      candidates: scored.slice(0, 3),
    };
  }

  // Signal 4: Clear lead margin when a partial name exists.
  if (
    hasLabelName
    && best.nameScore >= 0.35
    && second
    && (best.score - second.score) >= LABEL_MATCH_CONFIG.autoLeadMargin
  ) {
    return {
      action: 'auto_apply',
      targetItemIds: [best.candidate.itemId],
      identicalPackCount: 1,
      reason: 'lead_margin',
      candidates: scored.slice(0, 3),
    };
  }

  // Unnamed label with multiple packs OR single weak pack -> ask (never guess blindly).
  return {
    action: 'ask',
    targetItemIds: [],
    identicalPackCount: 0,
    reason: 'ambiguous_ask',
    candidates: scored.slice(0, 3),
  };
}

/** True when a rescan tries to rename an edited item to something clearly different. */
export function shouldAskRenameConflict(
  oldLabel: string,
  newLabel: string,
  hasUserEdits: boolean,
): boolean {
  if (!hasUserEdits) return false;
  return tokenSimilarity(oldLabel, newLabel) < LABEL_MATCH_CONFIG.renameConflictThreshold;
}
