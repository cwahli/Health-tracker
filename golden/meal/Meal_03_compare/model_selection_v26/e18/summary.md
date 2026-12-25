# #974 Multi-Scene Pivot — E16c, E18, Menu Single-Pass & Scene Router

- Branch: `task/974-model-selection-bench` · **0 production files changed** · PR #979 stays on hold.
- Locked Benchmark v2.6 manifest untouched: `SHA-256 220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c`.
- Provider: **Vercel AI Gateway** (`deepseek/deepseek-v4.1-flash-1214`, `thinking: disabled`, `reasoning_effort: none`, `json_object`).
- **Rule:** Every scene type is reported separately against the **≥90% target**. **NO single blended score.**

---

## 1. Per-Scene Results vs. 90% Target

| Scene type | Route tested | Recall (identifiable / GT) | Exact recall | Valid JSON / Stalls | Frame Latency p50 / p95 | vs. 90% Target |
|---|---|---:|---:|---:|---:|---|
| **`shelf` (6-frame E16b/c subset, `N_clean=39`)** | **E16c** (`YOLO11n conf=0.15 area_conf cap=30` → 3×3 grids → Vercel `1214`) | **32/39 = 82.05%** `@0.25` *(26/39 = 66.67% `@0.50`)* | 26/39 = 66.67% `@0.25` | **23/23 (100%) / 0 stalls** | **~1.43 s/frame** *(961/1,518 ms per grid + 104 ms YOLO)* | **−7.95 pts** *(100% on `BRD_01`, `BRD_04`, `BSC_04`, `FRZ_04`; `FRZ_01` 11/14, `BSC_03` 6/10)* |
| **`shelf` (6-frame subset, `N_clean=39`)** | **E18** (3 overlapping strips → Vercel `1214`) | 28/39 = 71.79% | 25/39 = 64.10% | 14/18 (77.8%) / 0 stalls | 1.54 s / 34.0 s *(4 tiles truncated)* | **−18.21 pts** (loses to E16c) |
| **`shelf` (all 14 supermarket frames, `N_clean=85`)** | **E18** (3 overlapping strips → Vercel `1214`) | 73/85 = 85.88% *(95/120 all)* | 63/85 = 74.12% | 33/42 (78.6%) / 0 stalls | 9.17 s / 34.0 s *(9 tiles hit 4096-tok cap)* | **−4.12 pts** (repetition loops on dense aisles) |
| **`fridge` (11 home frames, `N_clean=31`)** | **E18** (3 overlapping strips → Vercel `1214`) | **21/31 = 67.74%** *(33/64 all)* | 18/31 = 58.06% | **33/33 (100%) / 0 stalls** | **0.87 s / 1.97 s** | **−22.26 pts** *(unlabelled tubs/frosted bags)* |
| **`menu` (4 stills, 183 GT dishes)** | **Menu single-pass `1280px`** (1 call/menu → Vercel `1214`) | **180/183 = 98.36%** *(P1 40/40, P2 57/57, S4 28/30, S5 55/56)* | 180/183 = 98.36% | **4/4 (100%) / 0 stalls** | **3.50 s / 7.38 s** | **PASS (+8.36 pts!)** |
| **`menu` (4 stills, 183 GT dishes)** | **E18** (overlapping strips → Vercel `1214`) | 157/183 = 85.79% *(prec 92.35%, F1 88.95%)* | 157/183 = 85.79% | **12/12 (100%) / 0 stalls** | 2.06 s / 3.14 s | **−4.21 pts** (loses to single-pass) |
| **`empty` (`FRG_11`)** | E16c / E18 / Router | **0 FP** | — | **100% / 0 stalls** | 0.42–0.50 s | **PASS (0 FP)** |
| **`brochure`**, **`table`**, **`poster`** | Pending v2.7 GT lock | — | — | — | — | Design & candidate pack ready (`BENCHMARK_V2_7_DESIGN.md`) |

---

## 2. E16c — Filtered YOLO11n Shelf Sweep & Result

Reused `e16b/det_raw_yolo11n_c005.json` (`104 ms` median YOLO11n CPU inference, no rerun needed). Offline sweep saved in `e16c/e16c_sweep.json` (40 configs):
- **Selected config:** `conf=0.15, area=[0.002..0.45], nms=0.55, rank=area_conf, cap_k=30` → cut **750 boxes / 86 grids (E16b, 556.7 s wall, 50/86 stalls)** down to **175 boxes / 23 grids (E16c, 7.93 s total wall = ~1.43 s/frame, 0 stalls)**.
- **VLM ID accuracy on boxes YOLO found:** **`32/33 = 97.0%` `@0.25`** (`26/26 = 100%` `@0.50`).
- **Subset comparison from same raw run:** `cap_k=24` (18 grids, 3.0 g/f) → `30/39 = 76.92%` Strict; `cap_k=18` (12 grids, 2.0 g/f) → `23/39 = 58.97%` Strict.
- **Per-frame (`cap_k=30`, `@0.25` Strict):** `BRD_01` **5/5**, `BRD_04` **4/4**, `BSC_04` **3/3**, `FRZ_04` **3/3**, `FRZ_01` 11/14, `BSC_03` 6/10, `FRG_11` **0 FP**.

---

## 3. E18 Diagnosis: Why Dense Shelf Strips Failed

In `e18_raw.json`, **0/90 tiles stalled** (TTFT was `346–585 ms` on every slow tile), yet **9/42 `shelf` tiles** (`BRD_03/s3`, `BSC_02/s3`, `BSC_03/s1–s3`, `BSC_04/s3`, `BSC_05/s2`, `FRZ_02/s2`, `FRZ_05/s2`) ran 14.6–34.0 s and failed with `no JSON object`. Those dense supermarket strips hit **`max_tokens=4096` repetition loops** listing hundreds of repeated facings without a detector/cap. By contrast, `fridge` (33/33 valid JSON, `0.87 s` p50) and `menu` (12/12 valid JSON, `2.06 s` p50) had **zero** truncation errors.

---

## 4. Cheap 384px Scene-Type Router (`e18/router_scores.json`)

- **Model:** `deepseek/deepseek-v4.1-flash-1214` @ `384px` JPEG q70, `max_tokens: 128`, Vercel gateway.
- **Total images:** **48** (26 v2.6 + 4 menu stills + 8 repo `golden/meal/` + 10 curated online v2.7).
- **Latency:** **`495.5 ms` p50 / `756 ms` p95** (cheap front-door overhead).
- **Accuracy:** **`46/48 = 95.83%`** (`v26`: 25/26, `menu_stills`: **4/4**, `repo_golden`: **8/8**, `v27_online`: 9/10).

| Expected scene | Correct / Total | Accuracy | Confusions |
|---|---:|---:|---|
| **`shelf`** | 19 / 19 | **100.0%** | — |
| **`empty`** (`FRG_11`) | 1 / 1 | **100.0%** | — |
| **`menu`** | 4 / 4 | **100.0%** | — |
| **`table`** | 8 / 8 | **100.0%** | — |
| **`fridge`** | 13 / 14 | **92.9%** | `shelf`: 1 |
| **`poster`** | 1 / 2 | 50.0% | `menu`: 1 (`poster_01.jpg` is an outdoor wall menu poster) |

---

## 5. Keep vs. Drop Route Decisions (Only Keep Specialised Route If It Beats E18)

| Scene type | Proposed route | Beats E18? | Decision | Next step to hit ≥90% |
|---|---|---|---|---|
| **`shelf`** | **E16c** (`YOLO11n` filtered + 3×3 grids on Vercel) | **YES** (`82.05%` vs `71.79%`, **0 truncations**, **1.43 s/frame** vs `9.17 s` p50, provides boxes for live overlay) | **KEEP E16c** | Move closer (4–10 items) + `cap_k=30–40` or 2-keyframe merge on wide aisles (`BSC_03`, `FRZ_01`) |
| **`menu`** | **Single full-res pass (`1280px`)** on Vercel | **YES** (**`98.36%`** vs `85.79%`, +23 dishes, 1 call/menu, `3.50 s` p50) | **KEEP Single-pass `1280px`** | Already **PASSES ≥90%** — no OCR/text-detector needed on standard menus |
| **`fridge`** | **E18** (3 overlapping strips, identify-only) | Baseline (`67.74%`, `0.87 s` p50, 33/33 JSON, beats E16a Vercel) | **KEEP E18** | Labelled close-ups in v2.7; unlabelled opaque tubs cap recall |
| **`empty`** | **384px Router** short-circuit | **YES** (`0 FP` in `0.50 s`, skips all Stage-2 calls) | **KEEP Router** | Add 2–3 non-food distractor controls in v2.7 |
| **`brochure`** | **E18** default until v2.7 GT | Pending v2.7 | **HOLD (default E18)** | Collect 6–8 real flyers; test block/column text crop only if E18 < 90% |
| **`table`** | **E18** default until v2.7 GT | Pending v2.7 | **HOLD (default E18)** | Label 6 repo + 2 Drive table photos; compare single-pass `1280px` vs E18 |
| **`poster`** | **E18** default until v2.7 GT | Pending v2.7 | **HOLD (default E18)** | Add 3–4 outdoor posters; compare single-pass `1280px` vs E18 |
