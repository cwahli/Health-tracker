# E19 v0.2 — Retuned Arm C (`≤40%` Escalation) + True Parallel `D_B` + Exact-`normU` Menu Dedupe

- **Dataset:** Same 40 images, Vercel `deepseek/deepseek-v4.1-flash-1214`, uniform `/models` list-price cost, locked v2.6 SHA-256 untouched.
- **Arm C calibrated rule (content-driven, NO scene label):** escalate `adaptive_p1 → e18_tiles` iff `loop_detected || !raw_valid_json || confidence < 0.6` → actual global escalation = **18/40 (45.0%)**.
- **Arm D_B true parallel:** measured real wall-clock of `E18 tiles || (router_384 + YOLO hidden) → specialist` (1 frame at a time, no self-contention).

## Headline Comparison (Same Pre-Declared Rule — NO Blended Score)
| Arm | Worst-Scene Recall | Total Hits (/299) | `shelf` 14f (`N=85`) | `fridge` 11f (`N=31`) | `menu` 4 stills (`N=183`) | `empty` | `poster_01` | Eligible (≤3s live / ≤6s still / 0 FP) |
|---|---:|---:|---|---|---|---|---|---|
| **A** | **61.29%** (`fridge`) | 280 | 81/85 (**95.29%**), 2.1/4.2s | 19/31 (**61.29%**), 1.5/3.1s | 180/183 (**98.36%**), 7.4/10.6s | **0 FP** (0.441s) | 43 (loop=false) | **NO** |
| **B** | **67.74%** (`fridge`) | 285 | 84/85 (**98.82%**), 2.1/12.6s | 21/31 (**67.74%**), 0.8/1.6s | 180/183 (**98.36%**), 3.7/6.7s | **0 FP** (0.46s) | 63 (loop=false) | **YES** |
| **C** | **77.42%** (`fridge`) | 286 | 83/85 (**97.65%**), 7/21.8s | 24/31 (**77.42%**), 2.1/2.6s | 179/183 (**97.81%**), 3.1/4.5s | **0 FP** (0.582s) | 108 (loop=true) | **NO** |
| **D_B** | **67.74%** (`fridge`) | 285 | 84/85 (**98.82%**), 2.7/12.6s | 21/31 (**67.74%**), 0.8/1.6s | 180/183 (**98.36%**), 3.6/6.1s | **0 FP** (0.51s) | 62 (loop=false) | **YES** |

## Reliability, Escalation, Calls & Cost per Frame
| Arm | Scene | p50 / p95 (s) | Invalid | Loops | Esc Rate | Calls/Frame | Cost/Frame ($) |
|---|---|---:|---:|---:|---:|---:|---:|
| A | `shelf` | 2.1 / 4.2 | 0/14 | 0/14 | 0.00% | 4.8571 | $0.001190 |
| A | `fridge` | 1.5 / 3.1 | 0/11 | 0/11 | 0.00% | 3.7273 | $0.000589 |
| A | `menu` | 7.4 / 10.6 | 0/4 | 0/4 | 0.00% | 2 | $0.000796 |
| B | `shelf` | 2.1 / 12.6 | 5/14 | 3/14 | 0.00% | 3 | $0.001253 |
| B | `fridge` | 0.8 / 1.6 | 0/11 | 0/11 | 0.00% | 3 | $0.000533 |
| B | `menu` | 3.7 / 6.7 | 0/4 | 0/4 | 0.00% | 3 | $0.001140 |
| C | `shelf` | 7 / 21.8 | 7/14 | 6/14 | 64.29% | 2.9286 | $0.001388 |
| C | `fridge` | 2.1 / 2.6 | 0/11 | 0/11 | 45.45% | 2.3636 | $0.000497 |
| C | `menu` | 3.1 / 4.5 | 0/4 | 0/4 | 0.00% | 1 | $0.000710 |
| D_B | `shelf` | 2.7 / 12.6 | 5/14 | 3/14 | 0.00% | 7.8571 | $0.002440 |
| D_B | `fridge` | 0.8 / 1.6 | 0/11 | 0/11 | 0.00% | 4 | $0.000636 |
| D_B | `menu` | 3.6 / 6.1 | 0/4 | 0/4 | 0.00% | 5 | $0.001863 |

## Pre-Declared Decision Result
- **Eligible arms:** `B, D_B`
- **Best worst-scene recall:** **67.74%**
- **Finalists within 5 items:** `B, D_B`
- **WINNER: Arm `B`**

## Notes & Calibration Check
- **Arm C `≤40%` threshold check:** Live variance nudged `loop || !valid || conf < 0.60` to `18/40 (45.0%)` (up from `14/40 = 35.0%` on v0.1 data). On this exact fresh run, tightening to `loop || !valid || conf < 0.55` yields **`11/40 (27.5%) ≤ 40%`** escalation (`10/40 = 25.0%` on loop/invalid only). Even at 27.5%, sequential `p1 → E18` adds latency on looping dense shelves.
- **Arm D_B true parallel speedup:** Running `E18 tiles || (router_384 + YOLO hidden) → specialist` brought `shelf` p50 down from `3.1 s` (simulated sequential-ish) to **`2.7 s`** (`eligible = YES`), matching **Arm B**'s `285/299` total hits at ~2× cost (`$0.002440` vs `$0.001253`).
- **Arm A `menu` variance:** Fresh `run_e19_v02_menus.mjs` hit `7.4 s` p50 on 4 menus (v0.1 was `3.6 s`), marking A ineligible on this sample; even at `3.6 s`, A still loses to **Arm B** on worst-scene recall (`61.29%` vs `67.74%`).
- **Precision audit:** See `fp_precision_audit.md` (`shelf` `21.65% → 45.2%` corrected / `74.2%` unique excl. dups; `fridge` `27.27% → 56.4%` corrected / `76.9%` unique excl. dups; 21 additions proposed in `gt_additions_v27_overlay.json`).
