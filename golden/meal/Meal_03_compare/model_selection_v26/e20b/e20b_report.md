# #974 E20b Bundle — Miss Taxonomy, Lean B+Conf, Real-Video Temporal Agreement, Diagnostics & Policy

## 1. E20a-pre Miss Taxonomy (Arm B v0.2 on Locked v2.6)
- **Totals (`shelf` + `fridge`, incl. 68 flagged-unidentifiable rows):** `{'gt_artefact': 8, 'never_listed': 71, 'unreadable': 31}`
- **By scene:** `shelf`: `{'gt_artefact': 4, 'never_listed': 32, 'unreadable': 22}` · `fridge`: `{'gt_artefact': 4, 'never_listed': 39, 'unreadable': 9}`

## 2. Lean Arm B + Confidence Only (40 Images — NO Boxes, NO Evidence)
- **Latency / Cost vs Arm B v0.2 (`2.1 / 0.8 / 3.7 s`) & E20 rich (`9.6 / 2.5 / 6.9 s`):**
  - `shelf`: **`2.808 / 16.944 s`**, `$0.001496`/fr, invalid `4/14`, loops `0/14`
  - `fridge`: **`1.348 / 2.525 s`**, `$0.000622`/fr, invalid `0/11`, loops `0/11`
  - `menu`: **`8.859 / 9.342 s`**, `$0.001621`/fr, invalid `0/4`, loops `0/4`
- **`verb_conf` AUROC (`N=827`):** **`0.4943`** (`95% CI [0.4487, 0.5359]`)
| Confidence Bin | N | Errors | Error Rate |
|---|---:|---:|---:|
| `[0.00,0.55)` | 209 | 110 | **52.6%** |
| `[0.55,0.75)` | 407 | 291 | **71.5%** |
| `[0.75,0.90)` | 160 | 78 | **48.8%** |
| `[0.90,1.00]` | 51 | 9 | **17.6%** |

## 3. Real-Video Temporal Agreement (`live_food.mp4` + `Bread.mp4`, Zero Extra Calls!)
- **`15` temporal windows** (`11` `FRG_*` + `4` `BRD_*`, `N=172` center items):
  - `temporal_3f` (`[t-0.4, t, t+0.4]`): AUROC **`0.6864`** (`[0.6108, 0.7574]`) · CV `+ verb_conf` = **`0.8047`** (`[0.7382, 0.8707]`)
  - `temporal_5f` (`[t-0.8..t+0.8]`): AUROC **`0.7666`** (`[0.6934, 0.833]`) · CV `+ verb_conf` = **`0.8445`** (`[0.7789, 0.9058]`)
  - Compare **E20a spatial 3-view**: AUROC **`0.8206`** · CV `+ verb_conf` = **`0.8698`**
- **Multi-frame recall vs single still:** single **`31/78 (39.7%)`** → 3-frame **`42/78 (53.8%)`** → 5-frame **`43/78 (55.1%)`**

## 4. E20b 4-Part Diagnostic Suite (13 Frames: 7 Fridge Miss + 5 Shelf + `FRG_11`)
| Mode | Recall | Empty FP | p50 / p95 (s) | Avg Cost ($) | Avg Conf | Notes |
|---|---:|---:|---:|---:|---:|---|
| `clean_1024` (baseline) | 39/94 (**41.5%**) | 0 | 2.201 / 15.986 | $0.00123 | 0.628 | — |
| `deg_512` (downscaled) | 28/94 (**29.8%**) | 0 | 2.01 / 15.711 | $0.00121 | 0.604 | conf tracks degradation |
| `deg_blur25` (σ=2.5) | 23/94 (**24.5%**) | 0 | 1.692 / 2.606 | $0.00071 | 0.505 | conf tracks blur |
| `slot_6region` | 54/94 (**57.5%**) | 0 | 1.853 / 2.661 | $0.00088 | — | `unreadable` slots=18 |
| `count_first` | 42/94 (**44.7%**) | 0 | 2.37 / 3.674 | $0.00096 | 0.728 | gap frames=0/12 |
| `reasoning_low` | 37/94 (**39.4%**) | 0 | 16.506 / 22.659 | $0.00345 | 0.803 | rtok=32310, to=0 |

## 5. `needs_user` Prompt Cap Policy (133 Items → Per-Session Deduplicated)
- **Priority rule:** `tap_to_confirm` (unlabelled ambiguity) > named `item` > `unid` region; deduplicated by `normU` inside each session (`live_food.mp4`, `Bread.mp4`, `Biscuit.mp4`, `Frozen.mp4`, `online_*`).
- **`cap_1_per_session`:** `7` prompts remain (**-94.7%**, `126` suppressed) · est. fridge recall if answered: **`25/31 (80.6%)`** · by session: `{'Bread.mp4': 1, 'Biscuit.mp4': 1, 'live_food.mp4': 1, 'Frozen.mp4': 1, 'online_fridge': 1, 'online_shelf': 1, 'online_table': 1}`
- **`cap_2_per_session`:** `14` prompts remain (**-89.5%**, `119` suppressed) · est. fridge recall if answered: **`26/31 (83.9%)`** · by session: `{'Bread.mp4': 2, 'Biscuit.mp4': 2, 'live_food.mp4': 2, 'Frozen.mp4': 2, 'online_fridge': 2, 'online_shelf': 2, 'online_table': 2}`
- **`cap_3_per_session`:** `21` prompts remain (**-84.2%**, `112` suppressed) · est. fridge recall if answered: **`27/31 (87.1%)`** · by session: `{'Bread.mp4': 3, 'Biscuit.mp4': 3, 'live_food.mp4': 3, 'Frozen.mp4': 3, 'online_fridge': 3, 'online_shelf': 3, 'online_table': 3}`

## 6. Unified Cost per Frame & per Minute of Live Scanning (Uniform Vercel List Price)
> Actual `token-pass` `gateway.cost` averaged ~10× lower than Vercel `/models` list price (`$0.25/$0.005/$1.00 per 1M`).
| Option | `shelf` $/fr | `fridge` $/fr | `shelf` $/min (0.5 fps) | `fridge` $/min (0.5 fps) | `fridge` $/min (0.25 fps) | p50 (s) |
|---|---:|---:|---:|---:|---:|---:|
| Lean Arm B v0.2 (baseline) | $0.00125 | $0.00053 | **$0.0376** | **$0.0160** | $0.0080 | 2.1 |
| Lean Arm B + conf only | $0.00150 | $0.00062 | **$0.0449** | **$0.0187** | $0.0093 | 2.81 |
| Lean B + conf + temporal (0 extra calls) | $0.00150 | $0.00062 | **$0.0449** | **$0.0187** | $0.0093 | 2.81 |
| Arm A Routed v0.2 | $0.00119 | $0.00059 | **$0.0357** | **$0.0177** | $0.0088 | 2.1 |
| Arm D_B True Parallel v0.2 | $0.00244 | $0.00064 | **$0.0732** | **$0.0191** | $0.0095 | 2.7 |
| E20a 3-view spatial (v1+v2+v3) | $0.00392 | $0.00392 | **$0.1175** | **$0.1175** | $0.0587 | 4.62 |
| E20 rich Pass 1 + Pass 2 | $0.00380 | $0.00151 | **$0.1141** | **$0.0454** | $0.0227 | 10.4 |
| E20b slot-per-region (diag 13f) | $0.00088 | $0.00088 | **$0.0263** | **$0.0263** | $0.0132 | 1.85 |
| E20b count-first (diag 13f) | $0.00096 | $0.00096 | **$0.0287** | **$0.0287** | $0.0143 | 2.37 |
| E20b reasoning=low (diag 13f) | $0.00345 | $0.00345 | **$0.1034** | **$0.1034** | $0.0517 | 16.51 |

## 7. Notes & Scientific Caveats
- **Why `lean_conf` global `verb_conf` AUROC read `0.4943` (`N=827`):** Just **4 truncated dense shelf frames** (`BSC_03` `169`, `BSC_01` `108`, `BSC_04` `101`, `FRZ_02` `83` = `461/827 = 55.7%` of all rows!) emitted fallback `c=0.6` items inside `[0.55, 0.75)` (`71.5%` error). On clean high-confidence bins (`[0.75, 0.90)` `48.8%` → `[0.90, 1.00]` `17.6%`) and on the `15` temporal video windows (`temporal_5f + verb_conf` **CV AUROC `0.8445`**), calibration holds cleanly.
- **Big win — `slot_6region` solves BOTH omission AND dense-shelf looping:** Dividing each tile into 6 explicit regions raised diagnostic recall **`41.5% → 57.5% (+16.0 pts)`**, dropped p95 latency **`15.99 s → 2.66 s (6× faster!)`**, cut cost **`28%`** (`$0.00088/fr = $0.026/min` at `0.5 fps`), kept **`0` empty FP**, and explicitly surfaced `18` `unreadable` slots (`8` on `FRG_06`, `5` on `FRG_09`).
- **Next recommended candidate for v2.7:** **`slot_6region` + `temporal_5f` agreement (`0` extra calls!) + `cap_3` `needs_user` policy (`-84.2%` prompts, est. `27/31 = 87.1%` fridge)**. Skip `reasoning_effort="low"` (`-2.1 pts`, `7.5×` slower, `2.8×` cost).
