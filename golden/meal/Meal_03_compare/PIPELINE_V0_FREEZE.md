# Pipeline v0 — Frozen Held-Out Baseline (`#974`)

> **NO-TUNING RULE:** Pipeline v0 parameters below are **FROZEN** as the held-out baseline before the first scored run on Benchmark v2.7. Do **not** adjust detector thresholds, caps, prompts, router resolution, or `dedupeItems()` until after v2.7's first scored run is logged.

- **Frozen at commit:** `97dc8099` (`origin/task/974-model-selection-bench`)
- **Locked Benchmark v2.6 manifest SHA-256:** `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c` (untouched)
- **Production files modified:** `0` (PR `#979` remains on hold)
- **Vision model & gateway:** `deepseek/deepseek-v4.1-flash-1214` via **Vercel AI Gateway** (`https://ai-gateway.vercel.sh/v1`, `thinking: { type: "disabled" }`, `reasoning_effort: "none"`, `response_format: { type: "json_object" }`, `max_tokens: 4096`, `0` stalls across all Vercel runs)

## Exact Routing & Route Parameters

| Stage / Route | Exact Parameters | Script | Baseline Score (v2.6 / existing stills) |
|---|---|---|---|
| **Front-door Router** | `384px` long edge, JPEG, `7` classes (`shelf`, `fridge`, `menu`, `brochure`, `table`, `poster`, `empty`), Vercel `1214` | `model_selection_v26/e18/run_router.mjs` | **46/48 = 95.83%**, `495.5 ms` p50 / `756 ms` p95 |
| **`shelf` → E16c** | SKU-110K YOLO11n ONNX (`sku110k-yolo11-n640.onnx`, SHA-256 `5810269bf9687ca93b0d4e1bc91cb83ac4311cd48d91c4f6091777721ba083c5`, `conf_raw=0.05`, `iou=0.5`, `threads=2`), post-filter `conf>=0.15`, `min_area=0.002`, `max_area=0.45`, `nms_iou=0.55`, `rank_by=area_conf` (`conf * area^0.35`), `cap_k=30`, 3×3 `320px` grids → Vercel `1214` (`max_tokens=4096`, `concurrency=4`) | `e16b/detect_sku110k.py` + `e16c/run_e16c_all14.mjs` | **All 14 shelves (`N_clean=85`):** `68/85 = 80.00%` Strict (`57/85 = 67.06%` Exact; **68/70 = 97.14% ID acc on kept boxes**), `54/54` valid JSON, `0` stalls, `1.43 s` p50 / `1.88 s` p95 parallel (beats E18 `9.17 s` p50 & `9/42` loops) |
| **`menu` → Single-pass `1280px`** | Resize `1280×1280` fit inside, JPEG q88, 1 call/menu → Vercel `1214` (`max_tokens=4096`) | `e18/run_menu_single.mjs` | **4 menus (`N=183`):** **180/183 = 98.36%** recall, **180/187 = 96.26%** literal precision (**0 hallucinations**), `3.50 s` p50 / `7.38 s` p95 |
| **`fridge`, `table`, `poster`, `brochure` → E18** | Portrait: 3 overlapping horizontal strips (`45%` H, ~20% overlap); Landscape: `2×2` overlapping tiles (`58%` W×H, ~16% overlap); tile `1024px` q85 → Vercel `1214` (`max_tokens=4096`) + `dedupeItems()` (Jaccard `>= 0.65`) | `e18/run_e18.mjs` | **`fridge` 11f (`N_clean=31`):** `21/31 = 67.74%` Strict (`0.87 s` p50, `33/33` JSON). **`table`/`poster`/`brochure`:** awaiting v2.7 GT |
| **`empty` → Short-circuit** | Return `{"items":[]}` immediately after router | `run_router.mjs` | `FRG_11`: `0` FP (`422 ms` E18; `0` YOLO boxes) |

## Known Defects Logged at Freeze (DO NOT patch before v2.7 baseline run)
1. **Non-Latin script bug in `norm()` (`e15_lib.mjs:80-83`):** `.replace(/[^a-z0-9]+/g, ' ')` strips CJK/non-ASCII characters to `""`, causing E18 `dedupeItems()` to collapse **63 raw CJK tile items → 1 merged item** on `poster_01.jpg`. Fix queued for **v0.1** (after v2.7 first scored run).
2. **Router `poster_01.jpg` → `menu` + single-pass CJK repetition loop:** Single-pass `1280px` (`max_tokens=4096`) hit an anatomical repetition loop (`清蒸羊睪/羊睾丸/羊鞭/羊寶/羊蛋`) and returned `no JSON object` on `poster_01.jpg`. Fix queued for **v0.1** (tighter `poster` vs `menu` routing + loop guard).
3. **E16c detector headroom (`15/17` misses are detector, only `2` ID misses):** `5` never detected, `5` dropped by `conf/area`, `5` dropped by `cap_k=30` (on `BSC_03`, `FRZ_01`, `FRZ_02`). Raising `cap_k` or relaxing `conf/area` is held for **v0.1** after v2.7 baseline run.
4. **v2.6 GT mislabel discovered during audit:** `FRG_02_01_moutarde_de_dijon_525_g.jpg` is visually crunchy peanut butter (`PÂTE À TARTINER AUX CACAHUÈTES AVEC MORCEAUX`), not Dijon mustard. Locked v2.6 manifest remains untouched; log under v2.7 overlay notes.
