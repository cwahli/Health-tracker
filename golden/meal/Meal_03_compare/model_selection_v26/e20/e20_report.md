# E20 — Per-Item Confidence-Gated Refinement on Arm B (v0.2)

- **Gate (chosen from E20a):** Flag item if `conf < 0.75 || !evidence || uncertainty_reason !== 'none'` + all `unidentified_objects`. Parallel native full-res 15%-padded crops, capped at **≤6 items / ≤1.5 s**.
- **Pass-2 actions (40 images):** `confirmed=56`, `corrected=7`, `rejected=2`, `needs_user=133`, `timeout_keep=2`, `added_from_unid=36`.
- **Hallucination rejection audit:** **0** non-GT/hallucinated items rejected vs **0** false rejections (matched GT/overlay).

## 1. Pass-1 Calibration Check (v2.6 `shelf` + `fridge` + `empty`)
| Confidence Bin | N | Errors | Error Rate |
|---|---:|---:|---:|
| `[0.00, 0.55)` | 65 | 36 | **55.38%** |
| `[0.55, 0.75)` | 80 | 25 | **31.25%** |
| `[0.75, 0.90)` | 108 | 21 | **19.44%** |
| `[0.90, 1.00]` | 98 | 6 | **6.12%** |

## 2. Before (Pass 1) vs After (Pass 1 + Pass 2) — Per Scene
| Scene | Raw Recall (Before → After) | Raw Prec (B → A) | Overlay Recall (B → A) | Flagged % (Sent / TO) | p50 / p95 Before (s) | p50 / p95 After (s) | Delta p50 / p95 |
|---|---|---|---|---|---:|---:|---:|
| `shelf` (14f) | 82/85 (**96.47%**) → 83/85 (**97.65%**) | 38.86% → 37.22% | 85/94 (90.43%) → 86/94 (91.49%) | 91.47% (79 / 1) | 9.6 / 17.4 | 10.4 / 18.2 | +0.8 / +0.8 |
| `fridge` (11f) | 24/31 (**77.42%**) → 24/31 (**77.42%**) | 26.97% → 26.97% | 31/43 (72.09%) → 31/43 (72.09%) | 121.51% (60 / 1) | 2.5 / 5.3 | 3.4 / 6.2 | +0.9 / +0.9 |
| `menu` (4 stills) | 178/183 (**97.27%**) → 178/183 (**97.27%**) | 95.19% → 91.28% | — | 15.31% (13 / 0) | 6.9 / 10.5 | 7.6 / 11.1 | +0.7 / +0.6 |
| `empty` (`FRG_11`) | 0 FP → **0 FP** | — | — | — | — | 0.864s | — |
| `v27_online` (10f) | — | — | — | 84.62% (48 / 0) | 4.8 / 21.9 | 5.7 / 22.7 | +0.9 / +0.8 |

## 3. Target Check
- `fridge >= 85% recall` (raw / overlay): **FAIL** (`77.42%`) / **FAIL** (`72.09%`)
- `fridge p95 <= 3.2 s`: **FAIL** (`6.2 s`)
- `shelf latency delta <= +1.0 s` (p50 / p95): **PASS** (`+0.8 s`) / **PASS** (`+0.8 s`)
- `menu latency delta <= +1.0 s` (p50 / p95): **PASS** (`+0.7 s`) / **PASS** (`+0.6 s`)
- `empty == 0 FP`: **PASS**

- **Cost/frame (uniform Vercel list price):** `shelf` $0.003805, `fridge` $0.001512, `menu` $0.003949.
- **Reference E19 v0.2 Arm B (lean):** `shelf` 2.1/12.6s, `fridge` 0.8/1.6s, `menu` 3.7/6.7s.
- **Video-frame resolution design:** See `SESSION_INVENTORY_REFINEMENT_DESIGN.md`.

## 4. Key Takeaways
- **Pass-2 itself meets the `+1.0 s` latency budget everywhere:** `shelf` `+0.8/+0.8 s`, `fridge` `+0.9/+0.9 s`, `menu` `+0.7/+0.6 s` with only **2/200 timeouts (`1.0%`)**.
- **Pass-1 rich JSON (`{n,c,e,b,u}` + `unid`) is the real latency bottleneck:** it pushed Pass 1 alone from E19 v0.2 Arm B's `2.1 / 0.8 / 3.7 s` p50 up to **`9.6 / 2.5 / 6.9 s` p50** (and `fridge` p95 `1.6 → 5.3 s`, causing `fridge p95 <= 3.2 s` to FAIL even before Pass 2 ran!).
- **Why `fridge` jumped `+9.7 pts` over E19 Arm B (`21/31 → 24/31 = 77.42%`) yet stayed `< 85%`:** Pass-1 extra reasoning/box grounding lifted recall, and Pass 2 cleanly routed unlabelled/occluded items to `needs_user` (`133` across 40 images). Breaking `85%` on home fridges requires **multi-angle video (`sessionInventory.ts`) or `move_closer`/`tap_to_confirm` UX**, not more model zoom on the same still.
- **Note on `fridge` `flagged_pct = 121.51%`:** numerator counts flagged Pass-1 items **plus** `unidentified_objects` regions (`unid`), divided by `p1_item_count`.
- **Pass-2 rejection conservatism:** `rejected = 2` (both `unid` regions, **`0` Pass-1 named items rejected**, `0` false rejections). If hallucination pruning is desired, tighten the Pass-2 prompt to explicitly penalize unsupported guesses with empty `evidence`.
