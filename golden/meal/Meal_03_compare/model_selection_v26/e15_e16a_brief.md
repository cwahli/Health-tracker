# Execution Brief — E15 (Aspect-Preserving Packed Grid) + E16a (Lean Pass-1 → E15 Pass-2) (#974)

**Worktree:** `/home/administrator/apps/Health-tracker-wt-model-bench`
**Branch:** `task/974-model-selection-bench`
**Rules:**
- **0 production files changed.** Keep PR #979 on hold.
- **Never mutate** locked `/var/tmp/benchmark-v26/benchmark_manifest.json` (assert SHA-256 `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c`).
- **Model:** `deepseek-v4.1-flash-1214` ONLY on OpenKodo (`thinking: { type: "disabled" }`, `reasoning_effort: "none"`, `response_format: { type: "json_object" }`, `max_tokens: 8192`, `temperature: 0.1`, `stream: true`). Do NOT call Gemini, 1017, GLM, or hy4.
- **Scoring:** Score with `path_to_90/product_type_aliases_strict.json` + `audit_v26_ceiling/unidentifiable_gt.json` (`N_clean = 116`) + `path_to_90/gt_corrections_v27.json` overlay (report both v2.6 cleaned `N=116` and v2.7-overlay numbers clearly so apples-to-apples comparison with `d99527ee` is preserved).
- **Outputs:** Save scripts, raw JSON, scores, and `summary.md` under `golden/meal/Meal_03_compare/model_selection_v26/e15_e16a/`. Never commit large images/videos (keep any generated test grids in `/var/tmp/e15_e16a_grids/`).

---

## Task 1 — E15: Aspect-Preserving Tight Packed Grid (All 26 Frames, 184 GT Items, 1 Repeat + Warm-up)

### Why
In E11–E13, the 3×3 grid (`304×304` square `fit: 'contain'`) crushed tall bottles/bags (`149×605`, `180×780`, `497×1075`) to ~70px wide and caused 7 grid-bleed repeat misses (`FRG_07`, `FRG_09`, `FRZ_04`). Meanwhile, E13 proved 15% padding + per-item calls regressed accuracy (`79.3% → 72.4%`) and latency (`2.8s → 6.7s/item`).

### Exact Grid Packing Spec
1. Cut **tight native crops (0% extra padding)** directly from `/var/tmp/benchmark-v26/images/` (or reuse `/var/tmp/benchmark-v26/crops/`).
2. Pack **at most 6 crops per grid** (split frames with >6 items into batches of ≤6) using an **aspect-preserving shelf/strip layout** (e.g., 2 rows of up to 3 items, where each item is scaled to a target row height ~360–420px while preserving its true aspect ratio — tall bottles stay tall/readable instead of being crushed into a square; cap canvas long edge at `1280px`, JPEG q88).
3. Put a **high-contrast 28px header bar ABOVE each crop** (outside the crop pixels, zero overlap with packaging) labelled `#1`, `#2`, …, `#N`, with a clean 12px dark gutter separating every cell so adjacent items never bleed visually.
4. Prompt: identify-only JSON (`{"items":[{"cell":1,"name":"..."},...]}`), instructing the model to inspect each numbered cell independently and never repeat a neighbour's label.
5. Run 1 discarded warm-up + 1 full pass across all 26 frames (~35–40 calls, concurrency 2–3, ~60–90s total).

### E15 Metrics & Pass Gate
Compare directly against `d99527ee` 3×3 baseline (`79.31%` Exact / `83.62%` Strict Type, `2.80s` p50):
- Overall Cleaned Exact-SKU & Strict Product-Type (v2.6 cleaned & v2.7 overlay)
- Breakdown by `Home` / `Close-up` / `Wide-dense`
- Grid-bleed check on the 7 previously collapsed items (`FRG_07#1,#2`, `FRG_09#5,#6`, `FRZ_01#18`, `FRZ_04#1,#4`)
- Latency `p50` / `p95` / TTFT, JSON validity %
- **PASS GATE:** Strict Type **≥88%**, Supermarket **≥92%**, p50 **≤3.0s**, 0 grid-collapse repeats.

---

## Task 2 — E16a: Single Full-Frame Lean Pass-1 (`1214`) → 1 E15 Packed-Grid Pass-2 (10 Track-1 Frames)

### Why
In E10 (Track 1), `1214` only got `17.7%` because it ran the bloated 350-word `foodCompareLiveSinglePassSystemInstruction` (boxes + 10 nutrients + clinical ranking + summary in one JSON). In E14, 2×2 tiling took 40 calls and still missed `FRG_06`. We need one clean, decisive test of **1 lean full-frame grounding call → 1 E15 packed-grid call**.

### Frames (same 10 Track-1 frames)
`FRG_02`, `FRG_05`, `FRG_06`, `BRD_04`, `BSC_04`, `FRZ_04`, `BRD_01`, `BSC_03`, `FRZ_01`, `FRG_11` (empty control).

### Exact Pipeline Spec
1. **Pass 1 (1 call per frame, `1024px` long edge, JPEG q85):**
   - Grounding-only schema:
     `{"scene_type":"menu_or_banner|table_dishes|packaged_shelf|empty","items":[{"label":"<short coarse name>","box_2d":[y0,x0,y1,x1]}]}`
   - Concise prompt: box every distinct visible food/beverage product (collapse identical facings into 1 frontmost box; skip fridge walls/shelves/appliances/empty containers; return `items:[]` on empty scenes like `FRG_11`). **No macros, no clinical ranking, no summaries.**
2. **Pass 2 (conditional, 1–2 E15 aspect-preserving packed-grid calls per frame, max 6 crops/grid):**
   - Crop Pass-1 boxes directly from the **native `1080×1920` frame** (0% extra padding), pack with the E15 layout, and send to `1214` to upgrade coarse labels to exact SKUs and drop false-positive non-food boxes (`is_food: false`).
   - Skip Pass 2 when Pass 1 returns 0 items (`FRG_11`).
3. **Score deterministically** (reuse `score_step3.mjs` logic + strict aliases):
   - Pass-1 box recall `@IoU≥0.25` and `@IoU≥0.50` — overall AND split by **Home / Close-up / Wide-dense** (explicitly check `FRG_06` box count and `FRG_11` FP count).
   - End-to-end Pass-1 → Pass-2 Exact-SKU & Strict Product-Type recall at `@IoU≥0.25` and `@IoU≥0.50` (all GT & cleaned GT, split by Home / Close-up / Wide-dense).
   - Wall latency per frame (`Pass 1 ms`, `Pass 2 ms`, `Total ms`).
- **PASS GATE:** Close-up/Medium (`4–10` items) Pass-1 box recall **≥80% `@IoU≥0.25`**, `FRG_06` > 0 boxes, `FRG_11` = 0 FP, total wall **≤6s/frame**.
- **PIVOT SIGNAL:** If Pass-1 box recall on Close-up/Medium is still <80% (or `FRG_06` is still 0), explicitly record `TRIGGER E16b (retail-pack shelf detector)` in `summary.md` and stop.

---

## Deliverable
1. Run E15 and E16a, write `golden/meal/Meal_03_compare/model_selection_v26/e15_e16a/summary.md` with full tables and a clear Pass / Pivot verdict.
2. Update `golden/meal/Meal_03_compare/EXPERIMENTS_LEDGER.md` with E15 and E16a results.
3. Commit and push on `task/974-model-selection-bench` (no production edits, no large binaries).
4. Post a concise summary comment on `cwahli/Health-tracker#974`.
