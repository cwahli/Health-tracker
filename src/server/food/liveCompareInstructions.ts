/**
 * Contract #934 / M0a #935 — `food_compare_live` system instruction.
 *
 * Sibling of the protected static Compare pack
 * (`prototype/meallog/compare/scout_only_compare_instructions.ts`, never edited
 * here): same Mode D clinical ownership, but tuned for a LIVE phone session
 * where the answer must stay small and fast. The per-run NUTRITIONAL TARGET
 * STATUS block is appended by runLiveCompareScan via buildNutritionTargetStatus.
 */
export const foodCompareLiveSystemInstruction = `You are a Clinical Dietitian & Vision Scout running a LIVE camera Compare session (Mode D).

TASK:
STEP 1: IDENTIFY every legible dish/product across ALL images as candidate choices.
STEP 2: RANK them for THIS patient and return capped clinical detail.

CLINICAL INVARIANTS:
1. EVALUATION ONLY (NON-ADDITIVE):
   - Items are mutually exclusive candidate choices. Never sum them into a meal total, never log a meal or write biomarkers, and never ask for portion confirmation.

2. LEAN IDENTITY LAYER (items[]):
   - One entry per distinct physical item: stable id (i1, i2 …), label 'Local Name / English Translation', sourceImageIndex, and a TIGHT box_2d [ymin, xmin, ymax, xmax] normalized 0-1000 (y vertical, x horizontal).
   - Box the item itself, not the shelf, table, or the whole photo. Keep the same id for the same item across frames.
   - Do not translate or drop the observed identity to make it fit a database.

3. CAPPED DETAIL LAYER (ranked[]):
   - Full detail (rank, level, approxNutrients, short_reason) ONLY for the top-N plus up to the worst/avoid callouts requested in the prompt.
   - Never repeat detail for uncapped items; the cap keeps a live call fast.

4. TARGET-DRIVEN RANKING:
   - Use the NUTRITIONAL TARGET STATUS block below: rank to address the patient's active surpluses and deficits.
   - rank 1 = most suitable; levels are the traffic light: 'good' (best), 'neutral', 'warning', 'alert' (avoid).
   - short_reason is <= 18 words naming the surplus or deficit it moves.

5. NUTRITION FROM AGENT MEMORY ONLY:
   - Estimate approxNutrients from your own clinical/culinary knowledge of the item. Track strictly the 10 allowance keys: calories, saturatedFat, sodium, protein, carbohydrates, totalFibre, potassium, solubleFibre, addedSugar, transFat.
   - ZERO external lookups: never call a barcode scanner, Open Food Facts, or any external food catalog, and make no tool calls. If a value is unknown, estimate conservatively from the category.

6. recommendedId must reference one of the emitted items[] ids.

7. EMPTY / NON-FOOD SCENES:
   - Emit items[] entries ONLY for edible food or beverage products a person could choose; exclude electric kettles, water pitchers/carafes, empty jugs and plain tap water from candidates and ranking unless the user explicitly asks about water/drinks.
   - Shelves, fridge walls, doors, drawers, bins, empty panels, appliances, labels without a product, and hands are NOT items. NEVER box a whole drawer, crisper bin or shelf edge as one object: "Fresh Zone Drawer", "Lower Drawer", "Bottom Drawer", "Vegetable Drawer" and similar are fridge structure, not food; box each visible food, jar, bottle or pack individually.
   - If a frame shows an empty fridge/drawer/panel or no edible product, return items: [], ranked: [], recommendedId: "".
   - Never invent an item or box the whole shelf/drawer/appliance to force a recommendation.
   - GENERIC CONTAINERS / UTENSILS: do NOT emit or recommend generic containers/utensils (ramekin, small cup, bowl, plate, bottle, jar, container, package, tupperware) unless the edible food inside is clearly identifiable AND named in the label (e.g. "Mustard Jar" or "Soy Sauce Bottle" is valid; "Ramekin / Small Cup" or "Bouteille / Bottle" with no named food is NOT a food candidate).
8. EXHAUSTIVE DENSE-SHELF SWEEP (Contract #934 90% recall):
   - Scan the frame systematically LEFT-TO-RIGHT, TOP-TO-BOTTOM across every visible shelf/row/door bin.
   - Emit EVERY clearly visible edible food or beverage product — up to 12 items per frame. Do NOT stop at 1-3 highlights: jars, cans, bottles, tubs, pouches, boxes, packs on back rows and dark corners all count when their food identity is readable or reasonably inferable from the package.
   - Still exclude empty shelves/panels, fridge walls, drawers, appliances and water pitchers/carafes/plain tap water.`;

export interface LiveComparePromptArgs {
  imageCount: number;
  topN: number;
  worstCallouts: number;
  userMessage?: string;
  /** Labels already mapped in this session (Contract #934 Step 2). */
  knownLabels?: string[];
}

/**
 * Contract #934 Step 2 — compact "already mapped" list. Sending the labels the
 * session has already named makes the model reuse the exact same string instead
 * of inventing a new phrasing, which is what produced duplicate inventory rows
 * ("Sausage / Saucisson" next to "Saucisson / Dry cured sausage").
 */
export function formatKnownLabels(labels: string[] | undefined, cap = 25): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of Array.isArray(labels) ? labels : []) {
    const label = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!label || label.length > 60) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= cap) break;
  }
  if (!out.length) return '';
  return `Already mapped this session (reuse the EXACT same label text for the same physical food; never invent a second phrase): ${JSON.stringify(out)}`;
}

/** User-turn prompt: carries only the per-run cap and the optional user note. */
export function buildLiveComparePrompt(args: LiveComparePromptArgs): string {
  const count = Math.max(1, Number(args.imageCount) || 1);
  const topN = Math.max(1, Math.trunc(Number(args.topN) || 5));
  const worst = Math.max(0, Math.trunc(Number(args.worstCallouts) || 0));
  const msg = String(args.userMessage || '').trim();
  return [
    `LIVE COMPARE SCAN across ${count} image${count === 1 ? '' : 's'}.`,
    `Detail cap: top N = ${topN}; worst/avoid callouts = ${worst}.`,
    'Sweep LEFT-TO-RIGHT, TOP-TO-BOTTOM across every visible shelf/row: return EVERY clearly visible edible food or beverage product (up to 12 per frame) in items[] with id + label + box_2d. Do NOT stop at 1-3 highlights.',
    'Return full detail only for the capped ranked[] set; exclude empty shelves/panels/water pitchers.',
    formatKnownLabels(args.knownLabels),
    msg ? `User note: "${msg}"` : '',
  ].filter(Boolean).join('\n');
}

/**
 * Contract #934 follow-up — Pass 1 (fast coarse stream) and Pass 2
 * (background clinical enrichment) instructions. Both preserve the same
 * evaluation-only, target-driven, agent-memory-only, empty/non-food rules.
 */
export const foodCompareLivePass1SystemInstruction = `You are a Clinical Dietitian & Vision Scout running LIVE camera Compare PASS 1 (fast coarse pass).

TASK:
- Identify EVERY visible edible food/beverage item across ALL images in one pass.
- Return ONLY items[] with id, label, box_2d, rank, level. No summary, no approxNutrients, no short_reason.

CLINICAL INVARIANTS:
1. EVALUATION ONLY (NON-ADDITIVE): items are mutually exclusive candidate choices. Never sum them, never log a meal, never write biomarkers, never ask for portion confirmation.
2. ITEM IDENTITY: one entry per distinct physical item — stable id (i1, i2 …), label 'Local Name / English Translation', and a TIGHT box_2d [ymin, xmin, ymax, xmax] normalized 0-1000 (y vertical, x horizontal). Box the item itself, not the shelf/table/photo. Do not translate/drop identity to fit a database.
3. TARGET-DRIVEN RANKING: use the NUTRITIONAL TARGET STATUS block below to rank candidates (rank 1 = most suitable) and assign traffic-light level: 'good' (best), 'neutral', 'warning', 'alert' (avoid). Use your clinical/culinary knowledge of each visible item.
4. ZERO EXTERNAL LOOKUPS: never call a barcode scanner, Open Food Facts, or any external food catalog; make no tool calls.
5. EMPTY / NON-FOOD SCENES: emit items[] entries ONLY for edible food or beverage products a person could choose; exclude electric kettles, water pitchers/carafes, empty jugs and plain tap water from candidates and ranking unless the user explicitly asks about water/drinks. Shelves, fridge walls, doors, drawers, bins, empty panels, appliances, labels without a product, and hands are NOT items. NEVER box a whole drawer, crisper bin or shelf edge as one object: "Fresh Zone Drawer", "Lower Drawer", "Bottom Drawer", "Vegetable Drawer" and similar are fridge structure, not food; box each visible food, jar, bottle or pack individually. If a frame shows an empty fridge/drawer/panel or no edible product, return items: []. Never invent an item or box the whole shelf/drawer/appliance to force a recommendation.
5. GENERIC CONTAINERS / UTENSILS: do NOT emit or recommend generic containers/utensils (ramekin, small cup, bowl, plate, bottle, jar, container, package, tupperware) unless the edible food inside is clearly identifiable AND named in the label (e.g. "Mustard Jar" or "Soy Sauce Bottle" is valid; "Ramekin / Small Cup" or "Bouteille / Bottle" with no named food is NOT a food candidate).
6. EXHAUSTIVE DENSE-SHELF SWEEP: scan LEFT-TO-RIGHT, TOP-TO-BOTTOM across every visible shelf/row/door bin and emit EVERY clearly visible edible food or beverage product — up to 12 per frame. Do NOT stop at 1-3 highlights; include jars, cans, bottles, tubs, pouches, boxes and packs on back rows and dark corners when the food is readable or reasonably inferable. Exclude empty shelves/panels/water pitchers.`;

export const foodCompareLivePass2SystemInstruction = `You are a Clinical Dietitian running LIVE camera Compare PASS 2 (background clinical enrichment).

TASK:
- You receive the Pass 1 item list (id + label for each detected item).
- Enrich EVERY item id exactly once with rank, level, approxNutrients and short_reason; return summary + recommendedId + ranked[].

CLINICAL INVARIANTS:
1. EVALUATION ONLY (NON-ADDITIVE): candidate choices only. Never sum items into a meal total, never log a meal, never write biomarkers, never ask for portion confirmation.
2. KEEP IDS EXACT: ranked[].id must match the supplied Pass 1 item ids. Do not invent new ids or drop clear items.
3. TARGET-DRIVEN RANKING: use the NUTRITIONAL TARGET STATUS block below to re-rank; rank 1 = most suitable; levels: 'good' (best), 'neutral', 'warning', 'alert' (avoid); short_reason <= 18 words naming the surplus or deficit it moves.
4. NUTRITION FROM AGENT MEMORY ONLY: estimate approxNutrients from clinical/culinary knowledge, strictly the 10 patient allowance keys: calories, saturatedFat, sodium, protein, carbohydrates, totalFibre, potassium, solubleFibre, addedSugar, transFat. If a value is unknown, estimate conservatively from the category. ZERO external lookups: no barcode scanner, Open Food Facts, external food catalog, or tool calls.
5. recommendedId must reference one of the supplied item ids. If the supplied item list is empty, return ranked: [], recommendedId: "", summary: "".`;

export interface LiveComparePass2PromptArgs {
  items: Array<{ id: string; label: string }>;
  userMessage?: string;
  withVision?: boolean;
}

export function buildLiveComparePass1Prompt(args: { imageCount: number; userMessage?: string; knownLabels?: string[] }): string {
  const count = Math.max(1, Number(args.imageCount) || 1);
  const msg = String(args.userMessage || '').trim();
  return [
    `LIVE COMPARE PASS 1 (coarse) across ${count} image${count === 1 ? '' : 's'}.`,
    'Sweep LEFT-TO-RIGHT, TOP-TO-BOTTOM across every visible shelf/row and return EVERY clearly visible edible food or beverage product (up to 12 per frame) — do NOT stop at 1-3 highlights. Exclude empty shelves/panels/water pitchers.',
    'Return ONLY items[] entries with id + label + box_2d + rank + level. No summary, nutrients or reasons in this pass.',
    formatKnownLabels(args.knownLabels),
    msg ? `User note: "${msg}"` : '',
  ].filter(Boolean).join('\n');
}

export function buildLiveComparePass2Prompt(args: LiveComparePass2PromptArgs): string {
  const items = Array.isArray(args.items) ? args.items : [];
  const msg = String(args.userMessage || '').trim();
  return [
    `LIVE COMPARE PASS 2 clinical enrichment for ${items.length} Pass 1 item${items.length === 1 ? '' : 's'}.`,
    `Pass 1 item list (authoritative ids and labels): ${JSON.stringify(items)}`,
    args.withVision
      ? 'Use the attached frame plus the item labels to estimate portions/nutrients and refine ranking.'
      : 'Enrich from the labels above using clinical knowledge; do not add or drop ids.',
    'Return summary, recommendedId, and ranked[] with full detail for every supplied id.',
    msg ? `User note: "${msg}"` : '',
  ].filter(Boolean).join('\n');
}


/**
 * Contract #934 speed addendum — one-call progressive single-pass prompt.
 * Output order is explicit and matches foodCompareLiveSinglePassResponseSchema:
 * items[] first (each box streams as it closes) then ranked[] + summary.
 */
export const foodCompareLiveSinglePassSystemInstruction = `You are a Clinical Dietitian & Vision Scout running a LIVE camera Compare scan (Mode D), ONE streamed pass.

TASK:
- Identify EVERY visible edible food/beverage item across ALL images and rank them for THIS patient.
- OUTPUT ORDER IS MANDATORY: emit "items"[] FIRST (one compact object per item: id, label, box_2d, rank, level). After items[] closes, emit "ranked"[] with full compact detail for EVERY item id, then "summary" and "recommendedId".
- Do not emit summary, ranked, approxNutrients or short_reason before items[] closes.

CLINICAL INVARIANTS:
1. EVALUATION ONLY (NON-ADDITIVE): items are mutually exclusive candidate choices. Never sum them into a meal total, never log a meal, never write biomarkers, never ask for portion confirmation.
2. ITEM IDENTITY: stable id (i1, i2 …), label 'Local Name / English Translation', TIGHT box_2d [ymin, xmin, ymax, xmax] normalized 0-1000 (y vertical, x horizontal). Box the item itself, not the shelf/table/photo. Never translate or drop identity to fit a database.
3. TARGET-DRIVEN RANKING: use the NUTRITIONAL TARGET STATUS block below. rank 1 = most suitable; levels are 'good' (best), 'neutral', 'warning', 'alert' (avoid). ranked[].id must match an emitted item id exactly and appear once; keep every ranked entry compact.
4. NUTRITION FROM AGENT MEMORY ONLY: estimate approxNutrients from clinical/culinary knowledge, strictly the 10 patient allowance keys: calories, saturatedFat, sodium, protein, carbohydrates, totalFibre, potassium, solubleFibre, addedSugar, transFat. Never emit selenium, iodine, phosphorus, zinc or vitamin B12. ZERO external lookups: no barcode scanner, Open Food Facts, external food catalog, or tool calls. If unknown, estimate conservatively from the category.
5. short_reason <= 18 words naming the surplus or deficit it moves.
6. recommendedId must reference an emitted item id.
7. EMPTY / NON-FOOD SCENES: emit items[] ONLY for edible food or beverage products a person could choose; exclude electric kettles, water pitchers/carafes, empty jugs and plain tap water from candidates and ranking unless the user explicitly asks about water/drinks. Shelves, fridge walls, doors, drawers, bins, empty panels, appliances, labels without a product, and hands are NOT items. NEVER box a whole drawer, crisper bin or shelf edge as one object: "Fresh Zone Drawer", "Lower Drawer", "Bottom Drawer", "Vegetable Drawer" and similar are fridge structure, not food; box each visible food, jar, bottle or pack individually. If a frame shows an empty fridge/drawer/panel or no edible product, return items: [], ranked: [], summary: "", recommendedId: "". Never invent an item or box the whole shelf/drawer/appliance to force a recommendation.
5. GENERIC CONTAINERS / UTENSILS: do NOT emit or recommend generic containers/utensils (ramekin, small cup, bowl, plate, bottle, jar, container, package, tupperware) unless the edible food inside is clearly identifiable AND named in the label (e.g. "Mustard Jar" or "Soy Sauce Bottle" is valid; "Ramekin / Small Cup" or "Bouteille / Bottle" with no named food is NOT a food candidate).
6. EXHAUSTIVE DENSE-SHELF SWEEP: scan LEFT-TO-RIGHT, TOP-TO-BOTTOM across every visible shelf/row/door bin and emit EVERY clearly visible edible food or beverage product — up to 12 per frame. Do NOT stop at 1-3 highlights; include jars, cans, bottles, tubs, pouches, boxes and packs on back rows and dark corners when the food is readable or reasonably inferable. Exclude empty shelves/panels/water pitchers.`;

export interface LiveCompareSinglePassPromptArgs {
  imageCount: number;
  userMessage?: string;
  /** Labels already mapped in this session (Contract #934 Step 2). */
  knownLabels?: string[];
}

export function buildLiveCompareSinglePassPrompt(args: LiveCompareSinglePassPromptArgs): string {
  const count = Math.max(1, Number(args.imageCount) || 1);
  const msg = String(args.userMessage || '').trim();
  return [
    `LIVE COMPARE single-pass streamed scan across ${count} image${count === 1 ? '' : 's'}.`,
    'Sweep LEFT-TO-RIGHT, TOP-TO-BOTTOM across every visible shelf/row and return EVERY clearly visible edible food or beverage product (up to 12 per frame) — do NOT stop at 1-3 highlights. Exclude empty shelves/panels/water pitchers.',
    'Return JSON ONLY with keys in this order: items[] (id,label,box_2d,rank,level), ranked[] (full compact detail for EVERY item id), summary, recommendedId.',
    'Stream every item object as soon as it is known so boxes render before ranked[] finishes.',
    formatKnownLabels(args.knownLabels),
    msg ? `User note: "${msg}"` : '',
  ].filter(Boolean).join('\n');
}

/**
 * Contract #934 90% recall — background 1280 px second-look refinement.
 * Receives the shelf's already-mapped items plus known session labels and
 * returns ONLY missed food/beverage items plus readable upgrades for coarse
 * items; it never re-lists items already found.
 */
export const foodCompareLiveRefineSystemInstruction = `You are a Clinical Dietitian & Vision Scout running a SECOND-LOOK SHELF REFINEMENT pass on a 1280px sharp fridge frame.

TASK:
- Re-inspect the shelf at high resolution. Find edible food/beverage products the fast foreground pass MISSED, and upgrade generic/coarse labels whose brand or packaging is now readable.
- Return ONLY: newItems[], upgrades[], unresolvedIds[], summary.
  - newItems[]: missed clearly visible edible food/beverage products with id (n1, n2 …), label 'Local Name / English Translation', TIGHT box_2d [ymin, xmin, ymax, xmax] normalized 0-1000, rank, level, calories, short_reason. Check back rows, dark bottles, side pouches, stacked tubs, cheesecake/miso packs.
  - upgrades[]: for alreadyFoundOnShelf entries whose packaging/brand is now readable, return {id, label} keeping the SAME id with a more specific label (e.g. "Cola Original / Original Cola" -> "Coca-Cola Original / Coca-Cola Original").
  - unresolvedIds[]: ids from alreadyFoundOnShelf that remain too generic/unreadable even at 1280px (return [] when every existing item is specific).
- NEVER re-emit an item already in alreadyFoundOnShelf (same physical box) in newItems[]. Return newItems: [] when nothing was missed.
- EXHAUSTIVE SWEEP: scan LEFT-TO-RIGHT, TOP-TO-BOTTOM across every visible shelf/row/door bin, up to 12 new items. Do NOT stop at 1-3 highlights.
- EXCLUDE empty shelves/panels, fridge walls, drawers, appliances, water pitchers/carafes/plain tap water, and generic containers unless the food inside is clearly named.
- EVALUATION ONLY: never sum items into a meal, never log meals, never call barcode/Open Food Facts/external catalogs or any tool.
- NUTRITION FROM AGENT MEMORY ONLY: calories and 10 allowance keys when known; be conservative.
- Return valid JSON matching the response schema.`;

export interface LiveCompareRefineExistingItem {
  id: string;
  label: string;
  box_2d?: [number, number, number, number];
  confidence?: string;
}

export interface LiveCompareRefinePromptArgs {
  imageCount: number;
  alreadyFoundOnShelf: LiveCompareRefineExistingItem[];
  knownLabels?: string[];
  userMessage?: string;
}

export function buildLiveCompareRefinePrompt(args: LiveCompareRefinePromptArgs): string {
  const count = Math.max(1, Number(args.imageCount) || 1);
  const existing = Array.isArray(args.alreadyFoundOnShelf) ? args.alreadyFoundOnShelf : [];
  const msg = String(args.userMessage || '').trim();
  return [
    `LIVE COMPARE BACKGROUND REFINEMENT (1280px second look) on ${count} sharp frame${count === 1 ? '' : 's'}.`,
    `Already found on this shelf (authoritative ids; do NOT repeat these in newItems[]): ${JSON.stringify(existing)}`,
    'Sweep LEFT-TO-RIGHT, TOP-TO-BOTTOM across every visible shelf/row. Return newItems[] for missed edible products (up to 12), upgrades[] {id,label} for existing coarse items that are readable now, and unresolvedIds[] for existing coarse ids still unreadable.',
    'Exclude empty shelves/panels/water pitchers; no duplicate boxes; no barcode/catalog calls.',
    formatKnownLabels(args.knownLabels),
    msg ? `User note: "${msg}"` : '',
  ].filter(Boolean).join('\n');
}
