# #974 E15 (Aspect-Preserving Tight Packed Grid) + E16a (Lean Pass-1 → E15 Pass-2)

Branch `task/974-model-selection-bench` · artifacts under `golden/meal/Meal_03_compare/model_selection_v26/e15_e16a/` · **0 production files changed** · PR #979 kept on hold · model `deepseek-v4.1-flash-1214` only (OpenKodo, `thinking:{type:"disabled"}`, `reasoning_effort:"none"`, `response_format:{type:"json_object"}`, `max_tokens:8192`, `temperature:0.1`, `stream:true`).

Locked manifest `/var/tmp/benchmark-v26/benchmark_manifest.json` **not mutated**, SHA-256 verified before scoring: `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c`.

Scoring overlays: `path_to_90/product_type_aliases_strict.json` + `audit_v26_ceiling/unidentifiable_gt.json` (`N_clean = 116`) + `path_to_90/gt_corrections_v27.json` (overlay only: 12 GT label corrections + 8 Exact-SKU alias additions; applied in-memory, never to the locked manifest). Both **v2.6 cleaned N=116** (apples-to-apples with `d99527ee`) and **v2.7 overlay** are reported.

---

## Task 1 — E15: Aspect-Preserving Tight Packed Grid

### Configuration
- All 26 frames / 184 GT items; `FRG_11` is empty (0 items → no grid). Frames with >6 items split into batches of ≤6 → **41 grids** (25 non-empty frames), **1 discarded warm-up** (`BRD_01_g1`, 6024 ms) + **1 full pass**, concurrency 3.
- Input: tight native crops cut directly from `/var/tmp/benchmark-v26/images/` with **0% padding**; ≤6 crops/grid; aspect-preserving 2-row shelf layout (target row height 400px, tall items stay tall), canvas long edge ≤1280px, JPEG q88; **28px high-contrast header bar ABOVE each crop** labelled `#1..#N`; **12px dark gutter** between cells. Test grids kept only in `/var/tmp/e15_e16a_grids/` (not committed).
- Prompt: identify-only JSON `{"items":[{"cell":1,"name":"..."}]}`; inspect each numbered cell independently; never repeat a neighbour's label.
- Raw: `e15_raw.json`; grids metadata: `e15_grids.json`; scores: `e15_scores.json`.

### Accuracy (E15 single pass vs `d99527ee` 3×3 grid baseline)

| GT set / overlay | Exact-SKU recall | Strict Product-Type recall |
|---|---:|---:|
| **v2.6 cleaned N=116** | **0.7586 (88/116)** | **0.7500 (87/116)** |
| v2.6 all 184 | 0.5435 (100/184) | 0.5543 (102/184) |
| v2.7 overlay cleaned N=116 | 0.7759 (90/116) | 0.7500 (87/116) |
| v2.7 overlay all 184 | 0.5707 (105/184) | 0.5598 (103/184) |
| `d99527ee` 3×3 baseline (v2.6 cleaned, 2 repeats) | 0.7931 | 0.8362 |

### Breakdown by group (v2.6 cleaned / v2.7 overlay cleaned)

| Group | GT | Exact (v2.6 / v2.7) | Strict Type (v2.6 / v2.7) |
|---|---:|---:|---:|
| Home | 31 | 0.4194 / 0.4516 | 0.4194 / 0.4194 |
| Close-up | 10 | 0.9000 / 0.9000 | 0.9000 / 0.9000 |
| Wide-dense | 75 | 0.8800 / 0.8933 | 0.8667 / 0.8667 |
| **Supermarket (non-Home)** | 85 | 0.8824 / 0.8941 | **0.8706 / 0.8706** |

All-184 groups (v2.6 exact/strict): Home 17/64 (0.2656/0.3125), Close-up 10/16 (0.6250/0.6875), Wide-dense 73/104 (0.7019/0.6827).

### Grid-bleed check (7 previously collapsed items)

| Item | Grid / cell | Prediction | Repeat in grid? | v2.6 Exact / Type | v2.7 Exact / Type |
|---|---|---|---|---|---|
| FRG_07#1 Frozen white fish fillets | FRG_07_g1 / #1 | *(empty — model returned `items:[]`)* | No | ✗ / ✗ | ✗ / ✗ |
| FRG_07#2 Delhaize Poivrons | FRG_07_g1 / #2 | *(empty — model returned `items:[]`)* | No | ✗ / ✗ | ✗ / ✗ |
| FRG_09#5 Légumes anciens | FRG_09_g1 / #5 | Frozen whole shrimp | No | ✗ / ✗ | ✗ / ✗ |
| FRG_09#6 Frozen vegetable pack 1 kg | FRG_09_g1 / #6 | Frozen green vegetables 1 kg | No | ✓ / ✓ | ✓ / ✓ |
| FRZ_01#18 Magnum Mini x10 | FRZ_01_g3 / #6 | Milka Chocolate | No | ✗ / ✗ | ✗ / ✗ |
| FRZ_04#1 McCain Noisette | FRZ_04_g1 / #1 | McCain Hofstette Potato Croquettes | No | ✓ / ✓ | ✓ / ✓ |
| FRZ_04#4 Findus Gratin Dauphinois | FRZ_04_g1 / #4 | Harvest Morn Cornmeal Porridge | No | ✗ / ✗ | ✗ / ✗ |

- **Grid-collapse repeats: 0/7** (no cell repeated another cell's label in its grid). Previously collapsed items still mostly missed for semantic reasons; `FRG_07_g1` returned 0 items for its 3-cell grid.
- `FRG_09#6` and `FRZ_04#1` are now identified correctly (2/7 Exact & Type hits).

### Latency / JSON
- JSON validity **41/41 = 100%**.
- Per-grid latency: **p50 4077 ms**, p95 26151 ms, mean 10516 ms (min 940, max 37550).
- TTFT: p50 2980 ms / p95 23719 ms.
- Total wall including warm-up: 157.7 s.

### E15 PASS GATE verdict
| Gate | Result |
|---|---|
| Strict Type ≥88% | **FAIL** — 75.0% v2.6 / 75.0% v2.7 (vs 83.62% 3×3 baseline) |
| Supermarket ≥92% | **FAIL** — 87.06% v2.6 / 87.06% v2.7 |
| p50 ≤3.0 s | **FAIL** — 4.08 s p50 (p95 26.2 s) |
| 0 grid-collapse repeats | **PASS** — 0/7 |

**E15 verdict: FAIL / NO-GO.** Aspect-preserving tight 0%-padding packing eliminated grid-bleed repeats but did **not** beat the 3×3 baseline (`-4.4 pts` Exact / `-8.6 pts` Strict Type on v2.6 cleaned), and splitting 184 items into 41 grids worsened latency (p50 4.08 s vs 2.80 s). v2.7 overlay moves Exact +1.7 pts and leaves Strict Type unchanged.

---

## Task 2 — E16a: Lean Full-Frame Pass-1 → E15 Packed-Grid Pass-2 (10 Track-1 frames)

Frames: `FRG_02, FRG_05, FRG_06, BRD_04, BSC_04, FRZ_04, BRD_01, BSC_03, FRZ_01, FRG_11`.
- **Pass 1:** 1 full-frame call/frame, 1024px long edge JPEG q85, lean grounding-only schema `{"scene_type", "items":[{"label","box_2d"}]}`; no macros/ranking/summaries.
- **Pass 2:** conditional E15 packed-grid calls (≤6 tight native 0%-padding crops per grid, max 2 grids/frame, upgrade to exact SKU + `is_food:false` drop). Skipped when Pass 1 returns 0 items (`FRG_11`). Pass-1 output was deduped at IoU>0.6 and capped to 12 boxes (2 grids × 6) for Pass 2; full raw Pass-1 boxes are retained for box-recall scoring.
- Raw: `e16a_raw.json`; scores: `e16a_scores.json`.
- JSON validity: Pass 1 **10/10 = 100%**, Pass 2 **17/17 = 100%** (a degenerate repetition loop on `FRG_05` in an earlier run hit `max_tokens` and was retried per the same invalid-JSON retry policy used by E15; final recorded run has `attempts=1` on all 10 frames).

### Pass-1 box recall (raw Pass-1 boxes, `@IoU≥0.25 / @IoU≥0.50`)

| Set | GT | @IoU≥0.25 | @IoU≥0.50 |
|---|---:|---:|---:|
| All GT | 77 | **0.6494 (50)** | **0.2338 (18)** |
| Cleaned GT | 48 | 0.7083 (34) | 0.2292 (11) |
| Home (all / cleaned) | 21 / 9 | 0.7143 / 0.8889 | 0.4762 / 0.6667 |
| Close-up (all / cleaned) | 16 / 10 | 0.5625 / 0.5000 | 0.1875 / 0.0000 |
| Wide-dense (all / cleaned) | 40 / 29 | 0.6500 / 0.7241 | 0.1250 / 0.1724 |
| **Close-up/Medium (4–10 items, all)** | 35 | **0.7429 (26)** | **0.3143 (11)** |
| Close-up/Medium (4–10 items, cleaned) | 21 | 0.7143 (15) | 0.2857 (6) |

Per-frame Pass-1 boxes (raw) and recall @0.25: `BRD_01` 8/9 (0.889), `BRD_04` 4/6 (0.667), `BSC_03` 7/12 (0.583), `BSC_04` 4/5 (0.800), `FRG_02` 6/6 (1.000), `FRG_05` 6/11 (0.545), `FRG_06` 3/4 (0.750), `FRZ_01` 11/19 (0.579), `FRZ_04` 1/5 (0.200), `FRG_11` 0 GT / 0 boxes.

Post-dedupe/cap pipeline boxes (`items` actually sent to Pass 2) were much worse for box recall: all GT 0.3896 @0.25 / 0.1818 @0.50; cleaned 0.3958 / 0.1875; Close-up/Medium all 0.4571 / 0.2286 (raw Pass-1 emitted 13–90 overlapping boxes on dense shelves, so the 12-box cap dropped many distinct items).

### Controls
- **FRG_06:** 5 Pass-1 boxes (raw & pipeline), 4 GT → 3/4 @IoU≥0.25, 1/4 @IoU≥0.50; 1 Pass-2 grid. **Boxes > 0 PASS.**
- **FRG_11:** `scene_type = "empty"`, **0 Pass-1 FP** (raw & pipeline), **0 Pass-2 calls** (skipped). **0 FP PASS.**

### End-to-end Pass-1 → Pass-2 recall (`@IoU≥0.25` / `@IoU≥0.50`)

| Set | Exact @0.25 | Strict Type @0.25 | Exact @0.50 | Strict Type @0.50 |
|---|---:|---:|---:|---:|
| v2.6 cleaned (48) | 0.2917 (14) | 0.2917 (14) | 0.1042 (5) | 0.1042 (5) |
| v2.6 all GT (77) | 0.1818 (14) | 0.1948 (15) | 0.0649 (5) | 0.0649 (5) |
| v2.7 overlay cleaned (48) | 0.2917 (14) | 0.2917 (14) | 0.1042 (5) | 0.1042 (5) |
| v2.7 overlay all GT (77) | 0.1948 (15) | 0.2078 (16) | 0.0649 (5) | 0.0779 (6) |

v2.7 overlay / all GT breakdown @0.25 exact / strict: Home 0.1905 / 0.1905, Close-up 0.1875 / 0.1875, Wide-dense 0.2000 / 0.2250; Close-up/Medium 0.2000 / 0.2571.
v2.6 cleaned breakdown @0.25 exact / strict: Home 0.4444 / 0.3333, Close-up 0.3000 / 0.3000, Wide-dense 0.2414 / 0.2759; Close-up/Medium 0.3333 / 0.3810.
Prior `d99527ee` E14 pipeline (2×2 tile localization) was cleaned Exact 0.3333 / Type 0.3333 @0.50 and 0.5000 / 0.5000 @0.25; E16a is lower end-to-end.

### Wall latency per frame

| Frame | Pass 1 ms | Pass 2 ms | Total ms | Pass-1 boxes | Pass-2 grids |
|---|---:|---:|---:|---:|---:|
| FRG_02 | 4453 | 13419 | 18009 | 9 | 2 |
| FRG_05 | 2801 | 7488 | 10355 | 11 | 2 |
| FRG_06 | 23481 | 21664 | 45177 | 5 | 1 |
| BRD_04 | 3670 | 26692 | 30412 | 38 | 2 |
| BSC_04 | 2538 | 7472 | 10043 | 13 | 2 |
| FRZ_04 | 16793 | 7401 | 24230 | 11 | 2 |
| BRD_01 | 14085 | 6820 | 20947 | 62 | 2 |
| BSC_03 | 6443 | 7580 | 14062 | 90 | 2 |
| FRZ_01 | 26219 | 12188 | 38442 | 45 | 2 |
| FRG_11 | 9359 | 0 | 9398 | 0 | 0 |

- Mean total **22.1 s/frame**, p50 **19.5 s**, p95 **45.2 s**, max **45.2 s**; **0/10 frames ≤6 s**.
- Pass-1 per-call latency p50 7.90 s / p95 26.22 s; Pass-2 per-grid p50 6.35 s / p95 26.32 s.

### E16a PASS GATE verdict
| Gate | Result |
|---|---|
| Close-up/Medium (4–10 items) Pass-1 box recall ≥80% @0.25 | **FAIL** — 74.29% raw Pass-1 (45.71% post-cap); cleaned 71.43% |
| `FRG_06` > 0 boxes | **PASS** — 5 boxes (3/4 GT @0.25) |
| `FRG_11` = 0 FP | **PASS** — 0 FP, `scene_type:"empty"`, Pass 2 skipped |
| Total wall ≤6 s/frame | **FAIL** — mean 22.1 s/frame, 0/10 frames ≤6 s |

**E16a verdict: FAIL → PIVOT SIGNAL TRIGGERED: `TRIGGER E16b (retail-pack shelf detector)`.** Per brief, stop here. A single lean full-frame 1214 Pass-1 improved over E10 whole-frame bloated prompt (FRG_06 now localizes 5 boxes; FRG_11 stays 0 FP) but still misses the Close-up/Medium ≥80% box-recall gate and is ~3.7× over the 6 s/frame wall budget once Pass-2 grids run. Proceed to E16b (retail-pack shelf detector strictly for `packaged_shelf` → E15 1214 grid) rather than further VLM-only localization tuning.

---

## Files in this directory
- `e15_lib.mjs` — shared OpenKodo 1214 caller, tight-crop extractor, E15 aspect-preserving packed-grid builder, v2.6/v2.7-overlay GT builder.
- `run_e15.mjs`, `score_e15.mjs`, `e15_grids.json`, `e15_raw.json`, `e15_scores.json`.
- `run_e16a.mjs`, `score_e16a.mjs`, `e16a_raw.json`, `e16a_scores.json`.
- `summary.md` (this report).
