# E19 — Universal vs Routed Benchmark (`deepseek/deepseek-v4.1-flash-1214` via Vercel + v0.1 Fixes)

- **Dataset:** 40 images (26 locked v2.6 + 4 menus + 10 `v27_online_candidates`), locked v2.6 SHA-256 untouched (`220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c`).
- **Router 384px:** 38/40 (95.00%), `451.5 ms` p50 / `637 ms` p95. Misroutes: `[{"id":"FRG_01","exp":"fridge","pred":"shelf","conf":0.78},{"id":"poster_01","exp":"poster","pred":"menu","conf":0.78}]`.
- **Arm E (Generic region proposals):** **SKIPPED** (SKIPPED — no generic open-vocab food/text region detector installed on VPS2 (only SKU-110K retail-pack YOLO11n/s ONNX + onnxruntime; no ultralytics/torch/transformers/OCR).).
- **Arm A `shelf` box-localized `@IoU>=0.25` (separate from list-level table):** **68/85 (80.00%)** Strict, **60/85 (70.59%)** Exact, `70/85` boxes kept.

## 1. Per-Scene Headline Comparison (Apples-to-Apples 1:1 Item-List Matcher — NO Blended Score)
| Arm | Worst-Scene Recall | Total Clean Hits (/299) | `shelf` 14f (`N=85` clean) | `fridge` 11f (`N=31` clean) | `menu` 4 stills (`N=183`) | `empty` `FRG_11` FP | Eligible (≤3s live / ≤6s still / 0 FP) |
|---|---:|---:|---|---|---|---|---|
| **A** | **61.29%** (`fridge`) | 264 | 81/85 (**95.29%**), prec 35.22%, 2.1/4.2s | 19/31 (**61.29%**), prec 26.39%, 1.5/3.1s | 164/183 (**89.62%**), prec 98.20%, 3.6/4.5s | **0** (0.441s) | **YES** |
| **B** | **67.74%** (`fridge`) | 263 | 84/85 (**98.82%**), prec 21.65%, 1.7/7.8s | 21/31 (**67.74%**), prec 27.27%, 0.9/2.6s | 158/183 (**86.34%**), prec 95.76%, 2.2/2.7s | **0** (0.397s) | **YES** |
| **C** | **77.42%** (`fridge`) | 267 | 84/85 (**98.82%**), prec 17.65%, 3.6/11.4s | 24/31 (**77.42%**), prec 19.35%, 2.3/10.7s | 159/183 (**86.89%**), prec 88.33%, 6.5/6.9s | **0** (0.478s) | **NO** |
| **D_B** | **67.74%** (`fridge`) | 270 | 84/85 (**98.82%**), prec 14.58%, 3.1/7.8s | 21/31 (**67.74%**), prec 27.27%, 1.1/2.6s | 165/183 (**90.16%**), prec 90.66%, 3.6/4.5s | **0** (0.441s) | **NO** |
| **D_C** | **77.42%** (`fridge`) | 273 | 84/85 (**98.82%**), prec 12.54%, 3.9/11.4s | 24/31 (**77.42%**), prec 19.35%, 2.3/10.7s | 165/183 (**90.16%**), prec 84.62%, 6.5/6.9s | **0** (0.478s) | **NO** |

## 2. Reliability, Calls, Escalation & Cost per Frame
| Arm | Scene | p50 / p95 (s) | Invalid Frames | Loop Frames | Calls/Frame | Cost/Frame ($) | Escalation / Spec Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| A | `shelf` | 2.1 / 4.2 | 0/14 | 0/14 | 4.8571 | $0.001190 | 0.00% / 100.00% |
| A | `fridge` | 1.5 / 3.1 | 0/11 | 0/11 | 3.7273 | $0.000589 | 0.00% / 9.09% |
| A | `menu` | 3.6 / 4.5 | 0/4 | 0/4 | 2 | $0.000796 | 0.00% / 100.00% |
| B | `shelf` | 1.7 / 7.8 | 5/14 | 5/14 | 3 | $0.001142 | 0.00% / 0.00% |
| B | `fridge` | 0.9 / 2.6 | 0/11 | 0/11 | 3 | $0.000537 | 0.00% / 0.00% |
| B | `menu` | 2.2 / 2.7 | 0/4 | 0/4 | 3 | $0.001076 | 0.00% / 0.00% |
| C | `shelf` | 3.6 / 11.4 | 9/14 | 9/14 | 4 | $0.001585 | 100.00% / 0.00% |
| C | `fridge` | 2.3 / 10.7 | 0/11 | 0/11 | 4 | $0.000804 | 100.00% / 0.00% |
| C | `menu` | 6.5 / 6.9 | 0/4 | 0/4 | 4 | $0.001782 | 100.00% / 0.00% |
| D_B | `shelf` | 3.1 / 7.8 | 5/14 | 5/14 | 7.8571 | $0.002332 | 0.00% / 100.00% |
| D_B | `fridge` | 1.1 / 2.6 | 0/11 | 0/11 | 4 | $0.000637 | 0.00% / 0.00% |
| D_B | `menu` | 3.6 / 4.5 | 0/4 | 0/4 | 5 | $0.001872 | 0.00% / 100.00% |
| D_C | `shelf` | 3.9 / 11.4 | 9/14 | 9/14 | 8.8571 | $0.002775 | 100.00% / 100.00% |
| D_C | `fridge` | 2.3 / 10.7 | 0/11 | 0/11 | 5 | $0.000903 | 100.00% / 0.00% |
| D_C | `menu` | 6.5 / 6.9 | 0/4 | 0/4 | 6 | $0.002578 | 100.00% / 100.00% |

## 3. Wrong-Route Stress Test (Arms A vs D_B vs D_C)
| Stress Scenario | Arm A (Routed) | Arm D_B (E18 + Spec) | Arm D_C (Adaptive + Spec) |
|---|---|---|---|
| `shelf` (14f) forced → `menu` | 52/85 (**61.18%**) | 84/85 (**98.82%**) | 84/85 (**98.82%**) |
| `fridge` (11f) forced → `shelf` (YOLO) | 5/31 (**16.13%**) | 22/31 (**70.97%**) | 24/31 (**77.42%**) |
| `menu` (4 stills) forced → `shelf` (YOLO) | 2/183 (**1.09%**) | 156/183 (**85.25%**) | 159/183 (**86.89%**) |
| `empty` (`FRG_11`) forced → `shelf` | 0 FP | 0 FP | 0 FP |
| `empty` (`FRG_11`) forced → `menu` | 0 FP | 0 FP | 0 FP |
| `poster_01.jpg` forced → `menu` | 44 items (loop=true, inv=true) | 84 items (loop=true, inv=true) | 98 items (loop=true, inv=true) |

## 4. `v27_online_candidates` Operational Summary & `poster_01.jpg` CJK Fix Check
| Arm | `poster_01.jpg` items / route / loop | `shelf_01..03` avg items / p50s | `fridge_01..03` avg items / p50s | `table_01..02` avg items / p50s | `poster_01..02` avg items / p50s |
|---|---|---|---|---|---|
| A | **44** (`menu`, loop=true, inv=true) | 13.6667 / 2.9s | 12.3333 / 1.3s | 24.5 / 1.6s | 22 / 2.3s |
| B | **51** (`e18`, loop=false, inv=false) | 218 / 10.4s | 12.3333 / 0.9s | 24.5 / 1.2s | 25.5 / 1.5s |
| C | **72** (`adaptive->e18`, loop=true, inv=true) | 231.6667 / 13.1s | 21 / 2.1s | 31 / 3s | 36 / 3.5s |
| D_B | **51** (`e18+none`, loop=false, inv=false) | 230 / 10.4s | 12.3333 / 0.9s | 24.5 / 1.2s | 25.5 / 1.5s |
| D_C | **72** (`adaptive->e18+none`, loop=true, inv=true) | 244.3333 / 13.1s | 21 / 2.1s | 31 / 3s | 36 / 3.5s |

## 5. Pre-Declared Decision Result
- **Rule:** Highest worst_scene_recall within <=3.0s/frame live (shelf, fridge p50) and <=6.0s/frame still (menu p50), empty FP==0; if within 5 items, pick simpler (B < C < A < D_B < D_C).
- **Eligible arms:** `A, B`
- **Best worst-scene recall:** **67.74%**
- **Finalists within 5 items:** `B`
- **WINNER: Arm `B`**
