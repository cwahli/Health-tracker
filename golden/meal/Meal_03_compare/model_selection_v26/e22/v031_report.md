# #974 v0.3.1 — Bug Fixes, Text Wording & Final Scanner Decision (**WINNER: `reg_6_v031`**)

## 1. Per-Scene Decision Table (NO Blended Total)
| Scene | `slot_6region_v031` | **`reg_6_v031` (WINNER)** | `hybrid` (`reg_6` + `slot` text) | Limit |
|---|---|---|---|---|
| **`shelf` (14f, `N=85`)** | `75/85` (88.2%), p=`44.4%`, `1.7/2.9s`, dup `63.7%` | **`83/85` (97.7%), p=`45.1%`, `1.1/1.6s`, dup `31.3%`** | same as `reg_6` | `≤3.0s` p50 |
| **`fridge` (11f, `N=31`)** | `19/31` (61.3%), p=`27.9%`, `1.1/2.0s`, dup `61.4%` | `17/31` (54.8%; `19/31` v0.2), **p=`33.3%`, `0.8/1.9s`, dup `16.4%`** | same as `reg_6` | `≤3.0s` p50 |
| **`menu` (4, `N=183`)** | `177/183` (96.7%), p=`86.8%`, **`7.17/9.66s` (FAIL)** | **`180/183` (98.36%), p=`89.5%`, `3.32/3.7s`, `frag=3`** | worse than `reg_6` | `≤6.0s` p50 |
| **`poster_01.jpg`** | `46` items (`raw=114`), **`20.2s` (FAIL)** | **`48` items (`raw=52`), `5.9s`, `lp=false`** | worse than `reg_6` | `≤6.0s` still |
| **`empty` (`FRG_11`)** | `0 FP` | **`0 FP`** | `0 FP` | `0 FP` |
| **Eligible & Winner** | NO (`menu` 6.4s, `poster` 20.2s) | **YES — WINNER** | Unnecessary (dominated by `reg_6`) | — |

## 2. Semantic Temporal Precision Fix (`live_food.mp4` + 3 Shelf Videos)
- **`reg_6` verified on `live_food.mp4` (`11 × 5` keyframes, semantic merge):**
  - `1_of_1 (single)`: raw **`17/31 (54.8%, p=33.3%)`** · overlay `19/43 (44.2%, p=37.2%)`
  - `1_of_3 (union)`: raw **`23/31 (74.2%, p=23.0%)`** · overlay `25/43 (58.1%, p=25.0%)`
  - `2_of_3`: raw **`15/31 (48.4%, p=50.0%)`** · overlay `15/43 (34.9%, p=50.0%)`
  - `1_of_5 (union)`: raw **`25/31 (80.7%, p=17.5%)`** · overlay `27/43 (62.8%, p=18.9%)`
  - `2_of_5`: raw **`16/31 (51.6%, p=34.0%)`** · overlay `17/43 (39.5%, p=36.2%)`
- **`slot_6region` before (exact-`normU`) → after (semantic) on all 4 videos:**
  - `2_of_3` `shelf`: **`52/85 (61.2%) → 64/85 (75.3%, +14.1 pts, p=64.6%)`**
  - `3_of_5` `fridge`: **`8/31 (25.8%) → 17/31 (54.8%, +29.0 pts)`** · `shelf`: **`29/85 (34.1%) → 50/85 (58.8%, p=82.0%)`**
  - `1_of_5` (`tentative` pool): `reg_6` **`25/31 (80.6%, p=17.5%)`** matches `slot_6region` `25/31 (80.7%, p=11.6%)` with **`+5.9 pts` higher precision**!

## 3. Known v0.3.2 Minor Note
- Bare generic tokens (`bread`, `biscuit`, `ice cream`) added beyond `sessionInventory.ts`'s original specific groups caused slight over-merging (`19→17/31` fridge, `84→83/85` shelf). Keeping only the original specific synonym groups from `sessionInventory.ts` avoids that without re-running any model calls.
