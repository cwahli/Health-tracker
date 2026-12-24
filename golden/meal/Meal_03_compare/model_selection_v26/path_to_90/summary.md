# #974 Path to ≥90% — Leak Fix, Padded-Crop Ablation & Localization→ID Check

Branch `task/974-model-selection-bench` · artifacts under `golden/meal/Meal_03_compare/model_selection_v26/path_to_90/` · no production code changed · locked Benchmark v2.6 manifest SHA-256 `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c` (not mutated).

## Step 1 — Tightened Product-Type aliases & honest baseline
- `build_strict_aliases.mjs` → `product_type_aliases_strict.json`: removed `energy drink`/`red bull`/`monster energy`/`can` (soda), `kartoffelchips`/`potato chips`/`chips`/bare `potato(en)` (frozen potato & gratin), `milk chocolate bar`/`chocolate bar`/bare `bar(s)` (ice cream), plus audited leaks: bare `jar`, `container`, `food`, `frozen food`, `soup`, `spread`, `pate`, `dessert`, `assortment`, `collection`, short `lu`/`bn`/`pim`/`choco`, and moved salmon tartare out of `frozen white fish` into its own `salmon tartare` type.
- `rescore_strict.mjs` → `strict_baseline_scores.json` / `strict_baseline.md`.

| Model | Track | Exact SKU (cleaned) | Old leaky Product Type | **Strict Product Type (honest baseline)** |
|---|---|---:|---:|---:|
| deepseek-v4.1-flash-1214 | Track 2 | 0.7931 | 0.8707 | **0.8362** |
| gemini-3.5-flash-lite | Track 2 | 0.8060 | 0.8103 | **0.7802** |
| deepseek-v4.1-flash-1017 | Track 2 | 0.7371 | 0.8621 | **0.8103** |
| deepseek-v4.1-flash-1214 | Track 1 | 0.1771 | 0.2604 | **0.2396** |
| gemini-3.5-flash-lite | Track 1 | 0.2604 | 0.2813 | **0.2813** |
| deepseek-v4.1-flash-1017 | Track 1 | 0.2396 | 0.2708 | **0.2708** |

- `gt_corrections_v27.json`: overlay-only corrections for **12 clearly mislabeled GT rows** (La Boulangère/Harrys, LU Lulu/Lait&Chocolat, Chinese paste/confiture ×4, Magnum/L'Angelys, Extrême/Auchan Crème Brûlée, Franchard pâté/ice cream, Snickers/Mars) + **8 missing Exact-SKU alias additions** + reference to the 68 flagged unidentifiable rows; locked manifest untouched.

## Step 2 — Track-2 ablation: padded native crop + scene context (no 3×3 grid, N=116, 1 repeat)
Input: Image 1 full frame 384px q75 + Image 2 native crop with 15% bbox padding clamped, capped 512px long edge preserving aspect, no badge. 1214: 116/116 valid JSON; Gemini-lite stopped cleanly at 16/116 calls on `429 quota exceeded` (not comparable; `stopped_reason` recorded in `step2_raw_lite.json`).

| Config (1214, cleaned N=116) | Exact-SKU recall | Strict Product-Type recall | Home | Close-up | Wide-dense |
|---|---:|---:|---:|---:|---:|
| 3×3 grid baseline (prior, 2 repeats) | **0.7931** | **0.8362** | 0.4839 / 0.7258 | 0.9000 / 1.0000 | 0.9067 / 0.9133 |
| Padded crop + context (1 repeat) | 0.7241 | 0.7845 | 0.5806 / 0.6774 | 0.7000 / 0.8000 | 0.7867 / 0.8267 |
| Delta | **-0.0690** | **-0.0517** | +0.0967 / -0.0484 | -0.2000 / -0.2000 | -0.1200 / -0.0866 |

- Latency (1214): per-item p50 **6.71s**, p95 **15.44s**, mean 7.52s; TTFT p50 6.52s / p95 15.30s; avg output 13.1 tokens; simulated 6-item parallel batch wall: mean 12.07s, max 22.74s, Monte-Carlo median 14.25s / p95 22.74s.
- Verdict: removing the 3×3 grid + padded crop + context did **not** reach 90% and performed worse overall than the 3×3 grid baseline (Home improved on exact, but Close-up/Wide-dense dropped); likely extra padding introduced neighbouring-product distraction.

## Step 3 — Stage-1 localization → Stage-2 padded-crop+context (10 Track-1 frames)
- YOLOE/ultralytics is **not installed** locally (`import ultralytics`/`torch` fail; no `*.onnx`/`*yolo*` weights found), so used **2×2 overlapping tiles (15% overlap)** box-only localization with `deepseek-v4.1-flash-1214` (`max_tokens=2048`, `reasoning_effort:none`, NMS merge IoU>0.5), 40 tile calls in 121s; FRG_11 produced **0 boxes** (0 FP raw & merged); FRG_06 localizer detected **0** boxes (missed whole frozen frame).
- Stage-1 merged boxes = 411; for bounded Stage-2 budget collapsed to top-8 largest boxes per tile (facing cap, 210 boxes; full 411 used for detection-recall metric); Stage-2 identified all 210/210 valid JSON in 664s (+ ~110s initial partial pass), total wall ≈ **895s (~15 min)** for the 10 frames.

### Stage-1 box detection recall (1214 tile localizer)
| Set | GT | @IoU≥0.25 | @IoU≥0.50 | Home @0.25/@0.50 | Close-up | Wide-dense |
|---|---:|---:|---:|---|---|---|
| All GT (10 frames) | 77 | 0.5584 (43) | 0.2727 (21) | 0.3810 / 0.2857 | 0.5000 / 0.0625 | 0.6750 / 0.3500 |
| Cleaned GT | 48 | 0.6250 (30) | 0.3542 (17) | 0.3333 / 0.3333 | 0.7000 / 0.1000 | 0.6897 / 0.4483 |

### End-to-end Stage-1→Stage-2 recall (1214)
| Set | Exact-SKU @0.50 | Strict Type @0.50 | Exact-SKU @0.25 | Strict Type @0.25 |
|---|---:|---:|---:|---:|
| All GT (77) | 0.2078 (16) | 0.2078 (16) | 0.3377 (26) | 0.3766 (29) |
| Cleaned GT (48) | **0.3333** (16) | **0.3333** (16) | **0.5000** (24) | **0.5000** (24) |

- **FRG_11 false positives:** 0 (raw & merged). **Stage-2 valid JSON:** 210/210.
- **Old whole-frame Track-1 baseline (1214, 10 frames, cleaned):** Exact 0.1771 / Strict Type 0.2396, per-call latency p50 20.58s / p95 47.66s, 10-frame single-repeat total 235.7s. **Pipeline delta:** Exact +0.1562, Strict Type +0.0937; but wall time ~895s (~3.8× slower than old sequential 10-frame pass) and still far from 90% / below Track-2 grid baseline 0.7931 Exact.

## Go / No-Go for M3
**NO-GO for M3 production rollout / merging PR #979 now.**
1. v2.6's answer key itself caps any system at **116/184 = 63.0% human-identifiable**; 90% is impossible until v2.7 GT cleanup + higher-resolution closer stills/pan (12 MP) land.
2. Grid-packing removal + padded crop/context did not improve over the 3×3 grid baseline (0.7241 vs 0.7931 Exact); grid baseline remains the best offline config.
3. LLM tile localization is too weak as Stage-1 (box recall @0.50 only 0.2727 all / 0.3542 cleaned, 0 boxes on FRG_06, ~15 min wall). Need a real detector (YOLOE/YOLO) or Stage-1 tiling/detector training; end-to-end cleaned recall improved 17.7% → 33.3% Exact but remains far below the 90% bar.
4. Recommend: keep PR #979 on hold; next bounded step = install/run YOLOE (or equivalent detector) on the 10 frames + 12 MP capture trial + v2.7 overlay lock before re-evaluating M3 go/no-go. **Conditional Go** only for continuing R&D/offline benchmarking, not production merge.
