# #974 E15 / E16a Follow-up + E16b Retail-Pack Detector

Branch `task/974-model-selection-bench` · artifacts under `golden/meal/Meal_03_compare/model_selection_v26/e15_e16a/` and `e16b/` · **0 production files changed** · PR #979 kept on hold.

Locked manifest `/var/tmp/benchmark-v26/benchmark_manifest.json` **not mutated**, SHA-256 verified before every scorer: `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c`.

Scoring overlays: `path_to_90/product_type_aliases_strict.json` + `audit_v26_ceiling/unidentifiable_gt.json` (`N_clean = 116` all-26 / `48` Track-1) + `path_to_90/gt_corrections_v27.json` (overlay only: 12 GT label corrections + 8 Exact-SKU alias additions; applied in-memory, never to the locked manifest). All tables report **hit counts next to every percentage**; any difference of **<5 items** is explicitly flagged **within noise** (noise = item hit-count difference, not latency).

Primary canonical provider: **OpenKodo** (`deepseek-v4.1-flash-1214`, locked params `thinking:{type:"disabled"}`, `reasoning_effort:"none"`, `response_format:{type:"json_object"}`, `max_tokens:8192`, `temperature:0.1`, `stream:true`). Vercel gateway (`https://ai-gateway.vercel.sh/v1`, model `deepseek/deepseek-v4.1-flash-1214`) is reported as the explicit stalling comparison only; no locked decision was changed.

---

## 1. Scorer fix — Strict Type ≥ Exact everywhere

`strict_type_hit = exact_hit || aliasMatch(label, type)` is now applied in `e15_e16a/score_e15.mjs` and `e15_e16a/score_e16a.mjs` (including grid-bleed strict flags and E16a end-to-end). Both were rescored from existing raw JSON; **no run was repeated for the scorer fix**.

| Experiment / set | Exact hits | Exact % | Strict Type hits | Strict Type % | Strict ≥ Exact? |
|---|---:|---:|---:|---:|---|
| E15 v2.6 cleaned N=116 | 88/116 | 75.86% | 95/116 | 81.90% | ✓ |
| E15 v2.6 all 184 | 100/184 | 54.35% | 113/184 | 61.41% | ✓ |
| E15 v2.7 cleaned N=116 | 90/116 | 77.59% | 95/116 | 81.90% | ✓ |
| E15 v2.7 all 184 | 105/184 | 57.07% | 116/184 | 63.04% | ✓ |
| E16a capped v2.6 cleaned N=48 @0.25 | 14/48 | 29.17% | 15/48 | 31.25% | ✓ |
| E16a capped v2.6 cleaned N=48 @0.50 | 5/48 | 10.42% | 6/48 | 12.50% | ✓ |
| E16a capped v2.6 all N=77 @0.25 | 14/77 | 18.18% | 16/77 | 20.78% | ✓ |
| E16a capped v2.6 all N=77 @0.50 | 5/77 | 6.49% | 6/77 | 7.79% | ✓ |
| E16a capped v2.7 cleaned N=48 @0.25 / @0.50 | 14/48 / 5/48 | 29.17% / 10.42% | 15/48 / 6/48 | 31.25% / 12.50% | ✓ |
| E16a capped v2.7 all N=77 @0.25 | 15/77 | 19.48% | 17/77 | 22.08% | ✓ |
| E16a capped v2.7 all N=77 @0.50 | 5/77 | 6.49% | 7/77 | 9.09% | ✓ |

The all-Pass2 and Vercel reruns below were scored with the same fixed scorer; every row has Strict Type ≥ Exact.

---

## 2. E15 — corrected results + stall-aware latency

### Accuracy (all 26 frames / 184 items; 41 grids; primary OpenKodo run)

| GT set / overlay | Exact hits | Exact % | Strict Type hits | Strict Type % | Supermarket Strict Type |
|---|---:|---:|---:|---:|---:|
| **v2.6 cleaned N=116** | **88/116** | **75.86%** | **95/116** | **81.90%** | **80/85 = 94.12%** |
| v2.6 all 184 | 100/184 | 54.35% | 113/184 | 61.41% | 91/120 = 75.83% |
| v2.7 cleaned N=116 | 90/116 | 77.59% | 95/116 | 81.90% | 80/85 = 94.12% |
| v2.7 all 184 | 105/184 | 57.07% | 116/184 | 63.04% | 93/120 = 77.50% |
| `d99527ee` 3×3 baseline (v2.6 cleaned, 2 repeats) | ~92/116 | 79.31% | ~97/116 | 83.62% | — |

- **vs baseline:** Exact 88 vs ~92 = **Δ−4 hits → within noise**; Strict 95 vs ~97 = **Δ−2 hits → within noise**. E15 is numerically lower but not distinguishable under the <5-item noise rule; it still misses the absolute gate.

### By group (v2.6 cleaned / v2.7 overlay cleaned)

| Group | GT | Exact hits (v2.6 / v2.7) | Exact % (v2.6 / v2.7) | Strict hits (v2.6 / v2.7) | Strict % (v2.6 / v2.7) |
|---|---:|---:|---:|---:|---:|
| Home | 31 | 13 / 14 | 41.94% / 45.16% | 15 / 15 | 48.39% / 48.39% |
| Close-up | 10 | 9 / 9 | 90.00% / 90.00% | 9 / 9 | 90.00% / 90.00% |
| Wide-dense | 75 | 66 / 67 | 88.00% / 89.33% | 71 / 71 | 94.67% / 94.67% |
| Supermarket (env) | 85 | 75 / 76 | 88.24% / 89.41% | 80 / 80 | 94.12% / 94.12% |

All-184 groups (v2.6 exact/strict hits): Home 17/64 (26.56%) / 22/64 (34.38%); Close-up 10/16 (62.50%) / 11/16 (68.75%); Wide-dense 73/104 (70.19%) / 80/104 (76.92%).

### Grid-bleed check (7 previously collapsed items)

- **Grid-collapse repeats: 0/7.** Labels per cell: `FRG_07_g1` returned `items:[]` for cells #1–#2; `FRZ_04_g1` #1 `McCain Hofstette Potato Croquettes` (Exact + Strict v2.6/v2.7), #4 `Harvest Morn Cornmeal Porridge` (miss); `FRG_09_g1` #5 `Frozen whole shrimp` (miss), #6 `Frozen green vegetables 1 kg` (Exact + Strict v2.6/v2.7); `FRZ_01_g3` #6 `Milka Chocolate` (miss). Bleed-hit counts: **2/7 Exact and 2/7 Strict Type** (both the same two hits).

### E15 latency (41 calls, TTFT>10s stall threshold)

| Run / concurrency | Calls | Stalled TTFT>10s | Raw p50 | Raw p95 | Non-stalled calls | Non-stalled p50 | Non-stalled p95 | JSON valid | Wall |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| OpenKodo concurrency 3 (primary) | 41 | **15/41** | **4077 ms** | **26151 ms** | 26 | 2000.5 ms | 4922 ms | 41/41 | 157.7 s |
| OpenKodo **sequential concurrency 1** (`e15_raw_seq.json`) | 41 | **11/41** | **6832 ms** | **23376 ms** | 30 | 4542 ms | 10049 ms | 41/41 | 404.6 s |
| Vercel concurrency 3 (`e15_raw_vercel.json`) | 41 | **0/41** | **765 ms** | **1361 ms** | 41 | 765 ms | 1361 ms | 41/41 | 20.9 s |

- Sequential concurrency 1 **still stalled 11/41 calls** (p50 6.83 s, p95 23.38 s; non-stalled p50 4.54 s) — stalls are **provider-side, not local queueing**; serializing also made total wall 404.6 s vs 157.7 s concurrent.
- Sequential accuracy: v2.6 cleaned Exact 84/116 = 72.41%, Strict 99/116 = 85.34%; supermarket Strict 81/85 = 95.29%. vs concurrent Exact Δ−4 (**within noise**), Strict Δ+4 (**within noise**), supermarket Δ+1 (**within noise**).

### E15 PASS GATE verdict (primary OpenKodo, corrected scoring)

| Gate | Result |
|---|---|
| Strict Type ≥88% | **FAIL** — 95/116 = 81.90% (needs ≥103/116) v2.6 & v2.7 |
| Supermarket ≥92% | **PASS** — 80/85 = 94.12% (fixed scorer raised this vs prior report) |
| p50 ≤3.0 s | **FAIL** — raw p50 4.08 s (non-stalled p50 2.00 s ≤3 s; 15/41 stalled) |
| 0 grid-collapse repeats | **PASS** — 0/7 |

**E15 verdict: FAIL / NO-GO.** Tight packed grid does not reach Strict Type 88% or raw p50 ≤3 s on OpenKodo; the failure is a latency-stall + Strict-Type gap, not grid collapse (0/7).

---

## 3. E16a — uncapped all-Pass2 rerun + latency

Pass-1 reused from `e16a_raw.json` (10 frames, 10/10 valid JSON, 3/10 stalled TTFT>10 s). Pass-2 rerun from **all 277 deduped Pass-1 boxes** (IoU>0.6 dedupe, no 12-box cap; capped run sent 96 boxes and dropped 181: BRD_04 −25, BSC_04 −1, BRD_01 −50, BSC_03 −78, FRZ_01 −27). Split into **50 grids** (≤6 crops/grid), run at concurrency 3; **50/50 valid JSON**; all-Pass2 rerun wall **261.5 s** (`e16a_raw_allp2.json`). Pass-1 box recall is unchanged: all 77 GT **50/77 = 64.94% @0.25 / 18/77 = 23.38% @0.50**; cleaned 48 GT **34/48 = 70.83% @0.25 / 11/48 = 22.92% @0.50**; Close-up/Medium all 35 GT **26/35 = 74.29% @0.25** (still <80% gate).

### End-to-end Pass-1 → Pass-2 recall: capped (before) vs all-Pass2 (after)

| GT set / overlay | @0.25 Exact before → after | @0.25 Strict before → after | @0.50 Exact before → after | @0.50 Strict before → after |
|---|---|---|---|---|
| v2.6 cleaned N=48 | 14/48 29.17% → 17/48 35.42% (**Δ+3, within noise**) | 15/48 31.25% → 20/48 41.67% (**Δ+5**) | 5/48 10.42% → 4/48 8.33% (**Δ−1, within noise**) | 6/48 12.50% → 5/48 10.42% (**Δ−1, within noise**) |
| v2.6 all GT N=77 | 14/77 18.18% → 21/77 27.27% (**Δ+7**) | 16/77 20.78% → 26/77 33.77% (**Δ+10**) | 5/77 6.49% → 7/77 9.09% (**Δ+2, within noise**) | 6/77 7.79% → 9/77 11.69% (**Δ+3, within noise**) |
| v2.7 cleaned N=48 | 14/48 29.17% → 17/48 35.42% (**Δ+3, within noise**) | 15/48 31.25% → 20/48 41.67% (**Δ+5**) | 5/48 10.42% → 4/48 8.33% (**Δ−1, within noise**) | 6/48 12.50% → 5/48 10.42% (**Δ−1, within noise**) |
| v2.7 all GT N=77 | 15/77 19.48% → 21/77 27.27% (**Δ+6**) | 17/77 22.08% → 26/77 33.77% (**Δ+9**) | 5/77 6.49% → 6/77 7.79% (**Δ+1, within noise**) | 7/77 9.09% → 9/77 11.69% (**Δ+2, within noise**) |

- Removing the cap materially improves **@0.25 all-GT** recall (+7 Exact / +10 Strict hits) but **@0.50 recall does not improve** (within-noise −1 to +3 hits); `@0.50` is limited by Pass-1 localization quality, not the box cap.
- Pass-2 call latency: capped **17 calls / 4 stalled** raw p50 6353 ms, p95 26324 ms, mean 7100 ms; non-stalled 13 calls p50 2362 ms, p95 7174 ms. All-Pass2 **50 calls / 25 stalled** raw p50 10382 ms, p95 35087 ms, mean 13405 ms; non-stalled 25 calls p50 1875 ms, p95 9386 ms, mean 3328 ms.
- All-calls E16a (all-Pass2): Pass-1 10 calls **3 stalled** raw p50 7901 ms / p95 26219 ms; non-stalled 7 calls p50 4453 ms / p95 14085 ms. Combined Pass-1+Pass-2 60 calls **28 stalled**. Per-frame total (Pass-1 + max concurrent Pass-2 latency): mean 34.1 s, p50 34.2 s, p95 64.5 s; 0/10 frames ≤6 s. Measured all-Pass2 wall at concurrency 3: 261.5 s total (~26.1 s/frame averaged across the 10 frames).
- Controls unchanged: `FRG_06` 5 raw Pass-1 boxes (3/4 @0.25), `FRG_11` scene `empty`, 0 raw Pass-1 FP, 0 Pass-2 calls.

**E16a verdict: FAIL → PIVOT E16b.** The all-Pass2 fix improves @0.25 recall but does not clear the Close-up/Medium Pass-1 box-recall gate (26/35 = 74.29% @0.25) or the ≤6 s/frame wall gate (mean 34.1 s / measured ~26.1 s per frame). E16b is triggered.

---

## 4. Vercel DeepSeek 1214 comparison (stalling test)

Gateway `https://ai-gateway.vercel.sh/v1`, key read from `/home/administrator/src/work/.env` `Vercel=` (never printed), requested & served model `deepseek/deepseek-v4.1-flash-1214`. Same locked request params and prompts; provider selection via `BENCH_PROVIDER=vercel` in `e15_lib.mjs`. Artifacts: `e15_raw_vercel.json`, `e15_scores_vercel.json`, `e16a_raw_vercel.json`, `e16a_scores_vercel.json`.

| Experiment / provider | Calls | Stalled TTFT>10s | Raw p50 | Raw p95 | Non-stalled p50 | JSON valid | Wall |
|---|---:|---:|---:|---:|---:|---:|---:|
| E15 OpenKodo concurrency 3 | 41 | 15/41 | 4077 ms | 26151 ms | 2000.5 ms | 41/41 | 157.7 s |
| E15 **Vercel** concurrency 3 | 41 | **0/41** | **765 ms** | **1361 ms** | 765 ms | 41/41 | 20.9 s |
| E16a OpenKodo Pass-1 | 10 | 3/10 | 7901 ms | 26219 ms | 4453 ms | 10/10 | — |
| E16a **Vercel** Pass-1 | 10 | **0/10** | 2732.5 ms | 9626 ms | 2732.5 ms | 10/10 | — |
| E16a OpenKodo all-Pass2 | 50 | 25/50 | 10382 ms | 35087 ms | 1875 ms | 50/50 | 261.5 s rerun |
| E16a **Vercel** all-Pass2 | 55 | **0/55** | 923 ms | 1341 ms | 923 ms | 55/55 | 76.8 s total pipeline |

### Vercel accuracy (same fixed scorer)

| Run / set | Exact hits | Exact % | Strict Type hits | Strict Type % | Difference vs OpenKodo |
|---|---:|---:|---:|---:|---|
| E15 Vercel v2.6 cleaned N=116 | 89/116 | 76.72% | 101/116 | 87.07% | Exact Δ+1 (**within noise**); Strict Δ+6 (**not noise**) |
| E15 Vercel v2.6 all 184 | 104/184 | 56.52% | 122/184 | 66.30% | Exact Δ+4 (**within noise**); Strict Δ+9 (**not noise**) |
| E15 Vercel v2.7 cleaned N=116 | 91/116 | 78.45% | 101/116 | 87.07% | Exact Δ+1 (**within noise**); Strict Δ+6 (**not noise**) |
| E15 Vercel supermarket Strict Type v2.6 cleaned | — | — | 83/85 | 97.65% | Δ+3 hits (**within noise**) vs 80/85 |
| E16a Vercel v2.6 cleaned N=48 @0.25 | 23/48 | 47.92% | 27/48 | 56.25% | Exact Δ+6; Strict Δ+7 (**not noise**) |
| E16a Vercel v2.6 cleaned N=48 @0.50 | 11/48 | 22.92% | 14/48 | 29.17% | Exact Δ+7; Strict Δ+9 (**not noise**) |
| E16a Vercel v2.6 all N=77 @0.25 | 26/77 | 33.77% | 31/77 | 40.26% | Exact Δ+5; Strict Δ+5 (**not noise**) |
| E16a Vercel v2.6 all N=77 @0.50 | 13/77 | 16.88% | 16/77 | 20.78% | Exact Δ+6; Strict Δ+7 (**not noise**) |
| E16a Vercel v2.7 cleaned N=48 @0.25 / @0.50 | 23/48 / 11/48 | 47.92% / 22.92% | 27/48 / 14/48 | 56.25% / 29.17% | same as v2.6 on Track-1 |
| E16a Vercel v2.7 all N=77 @0.25 / @0.50 | 27/77 / 13/77 | 35.06% / 16.88% | 31/77 / 16/77 | 40.26% / 20.78% | Exact Δ+6/+7; Strict Δ+5/+7 (**not noise**) |

- Vercel E15 gates: Strict 101/116 = 87.07% (<88 **FAIL** by 1.07 pts), Supermarket 83/85 = 97.65% (**PASS**), p50 765 ms (**PASS**), grid-collapse repeats **2/7 (FAIL; Δ2 repeats is <5 count but the gate requires exactly 0)**.
- Vercel E16a gates: Close-up/Medium raw Pass-1 box recall @0.25 23/35 = 65.71% (**FAIL**; cleaned 14/21 = 66.67%); `FRG_06` 5 boxes (**PASS**), `FRG_11` 0 FP (**PASS**), mean wall 7.68 s/frame **FAIL** (p50 5.42 s passes), 5/10 frames ≤6 s.
- **Provider takeaway:** Vercel eliminates the 10-s TTFT stalls (0/41 and 0/65 vs 15/41 and 28/60 on OpenKodo), cuts E15 raw p50 4077→765 ms and E16a all-calls p50 9633→951 ms, and shows better E16a end-to-end accuracy (differences ≥5 hits not noise). It does **not** clear the E15 Strict-Type gate or E16a Close-up/Medium box-recall gate; E16b remains the required pivot.

---

## 5. E16b — SKU-110K retail-pack shelf detector → existing 3×3 identify step

**Scope (bounded, one sprint):** retail-pack shelf detector strictly for `packaged_shelf`; SKU-110K-trained YOLO11 ONNX from HuggingFace `chistopat/sku110k-yolo11-object-detector` (not generic YOLOE). Weights kept outside the repo under `/var/tmp/e16b/models/`:
- `sku110k-yolo11-n640.onnx` 10.6 MB, SHA-256 `5810269bf9687ca93b0d4e1bc91cb83ac4311cd48d91c4f6091777721ba083c5`
- `sku110k-yolo11-s640.onnx` 37.9 MB, SHA-256 `e8bc019d4241cf9486c4b6aaf50d51b652b3a0d641fce1189fbba12136794cd1`

Runtime: isolated uv venv `/var/tmp/e16b/venv` (`onnxruntime 1.32.0`, `numpy 2.5.5`, `pillow 13.0.0`); no production deps changed. Harness `e16b/detect_sku110k.py` takes `--model --out --manifest --images --frames <list|all> --conf --iou --threads`, so the same script works on future v2.7 captures (`--frames all`). Decode/pre/post timing includes PIL decode + ONNX inference + NMS/serialization; warm-up discarded.

### Detector box recall (conf 0.05, NMS IoU 0.50)

| Model / threads | Supermarket cleaned GT @0.25 | @0.50 | Supermarket all 56 GT @0.25 | @0.50 | Median ms/frame | p95 ms/frame | FRZ_04 clean @0.50 | FRG_11 FP |
|---|---|---:|---:|---:|---:|---:|---:|---|
| **YOLO11n, 2 threads (selected)** | **38/39 = 97.44%** | **32/39 = 82.05%** | 48/56 = 85.71% | **33/56 = 58.93%** | **104.0** | **106.5** | **3/3 = 100%** | **0 boxes / 0 FP** |
| YOLO11s, 3 threads (comparison) | 38/39 = 97.44% | 32/39 = 82.05% | 49/56 = 87.50% | 35/56 = 62.50% | 250.4 | 292.5 | 3/3 = 100% | 0 boxes / 0 FP |

- **Gate reading:** supermarket **cleaned** box recall @0.50 **PASSES** (32/39 = 82.05%, gate ≥80%); supermarket **all 56 GT** box recall = 33/56 = **58.93% → FAILS** the literal all-GT ≥80% gate (s model only 35/56 = 62.50%). The gap is the 17 audited unidentifiable/wrong-GT rows plus detector domain misses; report both, do not hide the all-GT miss.
- **`FRZ_04` fixed:** clean items 1 McCain Noisette 0.74, 2 McCain Rösti 0.85, 3 McCain Frites 0.86 IoU @0.50 (all 3/3, **PASS**); flagged item 4 Findus 0.46 and explicit-unidentified item 5 0.39 are below 0.50 (see `e16b/det_scores_yolo11n.json` trace). Prior E16a Pass-1 had only 1/5 @0.25 on FRZ_04.
- **`FRG_11` 0 FP:** 0 detector boxes, 0 identify grids/calls (**PASS**).
- **Latency:** YOLO11n median 104.0 ms, p95 106.5 ms per frame (**PASS** <200 ms/frame); YOLO11s median 250.4 ms fails the <200 ms gate. Selected **YOLO11n, conf 0.05, IoU 0.50, threads 2**.
- Per-frame counts (YOLO11n): `BRD_04` 90 boxes, `BSC_04` 173, `FRZ_04` 99, `BRD_01` 75, `BSC_03` 231, `FRZ_01` 82, `FRG_11` 0 (supermarket total 750 boxes → 86 3×3 grids).

### Existing 3×3 grid identify step

`e16b/run_e16b_identify.mjs` crops every detector box from the native frame and builds the **existing 3×3 numbered crop grid** (`320 px` cells, 304×304 contain fit, top-left badge 1..9, 3×3 960×960 JPEG q85) with the exact `ORACLE_SYSTEM`/`ORACLE_USER` prompt from `followup_track2_all26/bench_track2_all26.mjs`. Scope: 6 supermarket frames + empty `FRG_11`; **750 detector boxes → 86 grids**; run OpenKodo `deepseek-v4.1-flash-1214`, concurrency 3. Raw: `e16b_identify_raw.json`; score: `e16b_scores.json`.

- **Identification run (OpenKodo, concurrency 3):** 86 grids / 750 cells (per-frame grids: `BRD_04` 10, `BSC_04` 20, `FRZ_04` 11, `BRD_01` 9, `BSC_03` 26, `FRZ_01` 10); **86/86 valid JSON**, served model `deepseek-v4.1-flash-1214`, identify wall **556.7 s** (~92.8 s per supermarket frame averaged over 6 frames). Latency: raw p50 **15.0 s**, p95 **29.9 s**, mean 15.6 s; **50/86 calls stalled (TTFT >10 s)**; non-stalled 36 calls p50 **4.41 s**, p95 **10.0 s**, mean 5.4 s.

### End-to-end detector → identify recall (supermarket 6 frames: cleaned N=39, all GT N=56)

| GT set / overlay | @0.25 Exact | @0.25 Strict Type | @0.50 Exact | @0.50 Strict Type |
|---|---:|---:|---:|---:|
| **v2.6 cleaned N=39** | **27/39 = 69.23%** | **31/39 = 79.49%** | **24/39 = 61.54%** | **27/39 = 69.23%** |
| v2.6 all GT N=56 | 28/56 = 50.00% | 35/56 = 62.50% | 25/56 = 44.64% | 28/56 = 50.00% |
| v2.7 cleaned N=39 | 27/39 = 69.23% | 31/39 = 79.49% | 24/39 = 61.54% | 27/39 = 69.23% |
| v2.7 all GT N=56 | 29/56 = 51.79% | 35/56 = 62.50% | 25/56 = 44.64% | 28/56 = 50.00% |

**Apples-to-apples vs E16a Pass-1 → all-Pass-2 on the same 6 supermarket frames (both OpenKodo; E16a N=39 cleaned / 56 all = its Wide-dense+Close-up rows, excluding Home):**

| Run (OpenKodo) | @0.25 cleaned Exact / Strict | @0.50 cleaned Exact / Strict | @0.25 all-56 Exact / Strict | @0.50 all-56 Exact / Strict |
|---|---:|---:|---:|---:|
| E16a all-Pass2 supermarket-only | 15/39 38.46% / 18/39 46.15% | 2/39 5.13% / 3/39 7.69% | 18/56 32.14% / 22/56 39.29% | 4/56 7.14% / 5/56 8.93% |
| **E16b detector → identify** | **27/39 69.23% / 31/39 79.49%** | **24/39 61.54% / 27/39 69.23%** | **28/56 50.00% / 35/56 62.50%** | **25/56 44.64% / 28/56 50.00%** |
| Δ hits | +12 / +13 (**not noise**) | +22 / +24 (**not noise**) | +10 / +13 (**not noise**) | +21 / +23 (**not noise**) |

- Cleaned by group (v2.6): Wide-dense 29 → @0.25 18/29 Exact (62.07%) / 22/29 Strict (75.86%), @0.50 16/29 (55.17%) / 19/29 (65.52%); Close-up 10 → @0.25 9/10 (90.00%) / 9/10 (90.00%), @0.50 8/10 (80.00%) / 8/10 (80.00%).
- Cleaned by frame @0.50 Exact/Strict: `BRD_04` 4/4, `BRD_01` 3/5, `BSC_04` 2/3, `BSC_03` 5/10 / 7/10, `FRZ_01` 8/14 / 9/14, `FRZ_04` 2/3.
- **`FRZ_04` fixed — detector yes, identify partial:** all 3 cleaned boxes localized @0.50 (IoU .74/.85/.86) and identify returned labels for cells 1–3, but exact/strict hits are **2/3** (items 1 `Noisette croissant pastry` and 2 `Rösti potato patty` match; item 3 `McCain Frites` mislabeled `Breaded chicken nuggets`). All 5 GT rows: 2 Exact/Strict @0.25 and @0.50; items 4–5 not box-localized @0.50. Detector gate `FRZ_04_clean_items_all_localized_at_iou050` PASS; end-to-end identification not fully fixed.
- **`FRG_11`:** 0 detector boxes, 0 grids, 0 calls, **0 FP** (PASS).
- **E16b verdict (bounded, one sprint):** detector meets the cleaned supermarket ≥80% @0.50 box-recall gate (32/39 = 82.05%), FRZ_04 localization (3/3), FRG_11 0 FP, and <200 ms/frame (median 104.0 ms); it **fails** the literal all-56-GT ≥80% @0.50 box-recall gate (33/56 = 58.93%). End-to-end recall rises sharply vs E16a (all Δ deltas ≥10 hits, not noise) but sending all 750 boxes at conf 0.05 creates **86 grids and 556.7 s wall** with 50/86 stalled — far above the ≤6 s/frame target, so this is **not** a production-ready switch and E16b stops here as scoped. The harness is reusable for future v2.7 captures (`--frames all`).

---

## 6. Files added/changed

Under `golden/meal/Meal_03_compare/model_selection_v26/`:
- `e15_e16a/e15_lib.mjs` — provider switch (`BENCH_PROVIDER=openkodo|vercel`), Vercel key read from work env, `served_model` capture.
- `e15_e16a/run_e15.mjs`, `run_e16a.mjs` — env-configurable concurrency/suffix/all-Pass2/provider; all-Pass2 rerun raw.
- `e15_e16a/score_e15.mjs`, `score_e16a.mjs` — fixed strict-type hits, argv raw/score paths, TTFT>10 s stall breakdowns.
- `e15_e16a/e15_raw.json`, `e15_grids.json`, `e15_scores.json`; `e15_raw_seq.json`, `e15_scores_seq.json`; `e15_raw_vercel.json`, `e15_scores_vercel.json`.
- `e15_e16a/e16a_raw.json`, `e16a_scores.json`; `e16a_raw_allp2.json`, `e16a_scores_allp2.json`; `rerun_e16a_pass2_all.mjs`; `e16a_raw_vercel.json`, `e16a_scores_vercel.json`.
- `e16b/detect_sku110k.py` — reusable SKU-110K YOLO11 ONNX detector harness (`--frames all`, custom manifest/images).
- `e16b/evaluate_e16b.py`, `det_raw_yolo11n_c005.json`, `det_scores_yolo11n.json`, `det_raw_yolo11s_c005.json`, `det_scores_yolo11s.json`.
- `e16b/run_e16b_identify.mjs`, `e16b_identify_raw.json`, `e16b/score_e16b.mjs`, `e16b_scores.json` — detector-box → existing 3×3 identify step + scorer.
- `e15_e16a/summary.md` (this report).
- `golden/meal/Meal_03_compare/EXPERIMENTS_LEDGER.md` — updated E15/E16a corrections + E16b + Vercel comparison.
