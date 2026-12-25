# E22 — Full 40-Image Region Benchmark (`slot_6region` vs `reg_4` / `reg_6` / `reg_9` / `reg_adaptive`)

- **Canonical scorer:** `buildGt()` from `e15_lib.mjs` + `aliasMatchU` / `dishMatchU` / `dedupeSmartV02`.
- **Baseline ref — E19 v0.2 Arm B:** `shelf` `84/85 (98.82%)` `2.1/12.6s` (`$0.00125`) · `fridge` `21/31 (67.74%)` `0.8/1.6s` (`$0.00053`) · `menu` `180/183 (98.36%)` `3.7/6.7s` (`$0.00114`) · `empty` `0 FP`.

## 1. Per-Scene Headline Comparison
| Mode | Worst-Scene | Hits (/299) | `shelf` 14f (`N=85`) | `fridge` 11f (`N=31`) | `menu` 4 (`N=183`) | `empty` | `poster_01` | Eligible |
|---|---:|---:|---|---|---|---|---|---|
| **slot_6region** | **61.29%** | 270 | 77/85 (**90.59%**), p=37.75%, 1.7/2.9s | 19/31 (**61.29%**), p=25.68%, 1.1/2s | 174/183 (**95.08%**), frag=4, 3/3.3s | **0 FP** | 8 (lp=false) | **YES** |
| **reg_4** | **61.29%** | 255 | 84/85 (**98.82%**), p=44.44%, 1/6s | 19/31 (**61.29%**), p=33.93%, 0.7/1.9s | 152/183 (**83.06%**), frag=2, 2/2s | **0 FP** | 2 (lp=false) | **YES** |
| **reg_6** | **61.29%** | 264 | 84/85 (**98.82%**), p=38.01%, 1.1/1.6s | 19/31 (**61.29%**), p=32.76%, 0.8/1.9s | 161/183 (**87.98%**), frag=6, 1.7/2s | **0 FP** | 4 (lp=false) | **YES** |
| **reg_9** | **48.39%** | 257 | 84/85 (**98.82%**), p=35.29%, 1.1/2.1s | 15/31 (**48.39%**), p=23.08%, 0.8/1s | 158/183 (**86.34%**), frag=3, 1.7/3s | **0 FP** | 5 (lp=false) | **YES** |
| **reg_adaptive** | **61.29%** | 245 | 84/85 (**98.82%**), p=43.30%, 1/6.6s | 19/31 (**61.29%**), p=33.93%, 0.7/1.9s | 142/183 (**77.60%**), frag=9, 3.2/3.9s | **0 FP** | 2 (lp=false) | **YES** |

## 2. Boundary Duplicates, Unreadable Flags, Truncations & Cost/Frame
| Mode | `shelf` Dup % | `fridge` Dup % | `menu` Dup % | `shelf`/`fridge` Unread Flags | `shelf` Inv/Loop/Trunc | Calls/fr (`s`/`f`/`m`) | Cost/fr (`s`/`f`/`m`) | `conf` AUROC |
|---|---:|---:|---:|---|---|---|---:|---:|
| slot_6region | 56.13% (261) | 57.95% (102) | 27.19% (87) | 0 / 38 | 0/0/0 | 3/3/3 | $0.00122/$0.00096/$0.00201 | **0.7924** |
| reg_4 | 49.47% (185) | 9.68% (6) | 5.75% (10) | 5 / 10 | 2/0/2 | 4/4/4 | $0.00095/$0.00057/$0.00133 | **0.7293** |
| reg_6 | 17.54% (47) | 4.92% (3) | 5.61% (12) | 7 / 23 | 0/0/0 | 6/6/6 | $0.00128/$0.00107/$0.00193 | **0.7844** |
| reg_9 | 28.31% (94) | 5.80% (4) | 7.18% (14) | 14 / 36 | 0/0/0 | 9/9/9 | $0.00149/$0.00122/$0.00216 | **0.8274** |
| reg_adaptive | 17.80% (42) | 9.68% (6) | 6.84% (13) | 5 / 10 | 0/0/0 | 4.4286/4/9.25 | $0.00081/$0.00057/$0.00214 | **0.7181** |

## 3. Item 4 Check — Hard 4 Shelf Frames (`BSC_03, BSC_01, BSC_04, FRZ_02`)
- **slot_6region:** `[{"id":"BSC_03","trunc":false,"inv":false,"lp":false,"n":34},{"id":"BSC_01","trunc":false,"inv":false,"lp":false,"n":27},{"id":"BSC_04","trunc":false,"inv":false,"lp":false,"n":16},{"id":"FRZ_02","trunc":false,"inv":false,"lp":false,"n":12}]` · `conf` AUROC = **`0.7924`** (`N=278`)
- **reg_4:** `[{"id":"BSC_03","trunc":false,"inv":false,"lp":false,"n":28},{"id":"BSC_01","trunc":false,"inv":false,"lp":false,"n":23},{"id":"BSC_04","trunc":false,"inv":false,"lp":false,"n":6},{"id":"FRZ_02","trunc":false,"inv":false,"lp":false,"n":17}]` · `conf` AUROC = **`0.7293`** (`N=245`)
- **reg_6:** `[{"id":"BSC_03","trunc":false,"inv":false,"lp":false,"n":30},{"id":"BSC_01","trunc":false,"inv":false,"lp":false,"n":25},{"id":"BSC_04","trunc":false,"inv":false,"lp":false,"n":11},{"id":"FRZ_02","trunc":false,"inv":false,"lp":false,"n":26}]` · `conf` AUROC = **`0.7844`** (`N=279`)
- **reg_9:** `[{"id":"BSC_03","trunc":false,"inv":false,"lp":false,"n":32},{"id":"BSC_01","trunc":false,"inv":false,"lp":false,"n":29},{"id":"BSC_04","trunc":false,"inv":false,"lp":false,"n":9},{"id":"FRZ_02","trunc":false,"inv":false,"lp":false,"n":23}]` · `conf` AUROC = **`0.8274`** (`N=303`)
- **reg_adaptive:** `[{"id":"BSC_03","trunc":false,"inv":false,"lp":false,"n":28},{"id":"BSC_01","trunc":false,"inv":false,"lp":false,"n":23},{"id":"BSC_04","trunc":false,"inv":false,"lp":false,"n":6},{"id":"FRZ_02","trunc":false,"inv":false,"lp":false,"n":17}]` · `conf` AUROC = **`0.7181`** (`N=250`)

## 4. Winner
- **Eligible:** `slot_6region, reg_4, reg_6, reg_9, reg_adaptive` · **Finalists (≤5 items):** `slot_6region` · **WINNER: `slot_6region`**
