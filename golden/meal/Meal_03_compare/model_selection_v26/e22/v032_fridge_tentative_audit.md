# v0.3.2 Fridge Tentative-Noise Audit (`live_food.mp4`, `reg_6` `1_of_5`)

- **Pool:** 143 total items (25 raw-GT matched, 118 unmatched FPs) across 11 `FRG_*` windows.
- **Sample:** 30 unmatched items, seed `42`, stratified proportionally across the 11 windows, verified visually against `fridge_frames_sheet.jpg` and neighbor-frame contact sheet `v032_audit_neighbors.jpg`.

## Category Breakdown (n = 30)

| Category | Sample Count | Share | Projected in 118 FPs |
|---|---:|---:|---:|
| `real_missing_from_gt` | 12/30 | 40.0% | 47.2 |
| `duplicate_after_merge` | 12/30 | 40.0% | 47.2 |
| `hallucinated` | 5/30 | 16.7% | 19.7 |
| `non_food` | 1/30 | 3.3% | 3.9 |

## Precision Estimates

| Metric | Value | 95% Wilson CI |
|---|---:|---|
| Raw precision (TP / 143) | 17.5% (25/143) | [12.1%, 24.5%] |
| Corrected precision ((TP + est real_missing) / 143) | 50.5% (~72.2/143) | [42.3%, 58.4%] |
| Unique-food corrected precision (excl. est dups) | 75.4% (~72.2/95.8) | [65.5%, 82.6%] |

## Per-Item Audit Table

| # | Frame | Item | Conf | Frames | Category | Evidence |
|---:|---|---|---:|---|---|---|
| 1 | FRG_01 | yellow food pieces (possibly fruit or snack) | 0.3 | 1 (m04) | `real_missing_from_gt` | Visible in FRG_01 m04/m08 neighbor frames (yellow pieces on upper shelf mat next to knife; absent from FRG_01 center GT) |
| 2 | FRG_01 | yellow food pieces in plastic bag | 0.3 | 1 (m08) | `duplicate_after_merge` | Same yellow pieces on upper shelf mat in FRG_01 m08 as item #1; phrased with "in plastic bag" |
| 3 | FRG_02 | jarred preserved food (dark, red-lidded jar) | 0.45 | 1 (p08) | `real_missing_from_gt` | Red-lidded dark jar visible in FRG_02 (v2.6 EXCL "Pâte / confiture jar (couvercle rouge)") |
| 4 | FRG_02 | soy sauce | 0.6 | 1 (p00) | `duplicate_after_merge` | FRG_02 already matched "jarred sauce" (Lee Kum Kee sauce bottle); "soy sauce" refers to the same bottle |
| 5 | FRG_02 | wrapped ice cream bar | 0.55 | 1 (m08) | `hallucinated` | FRG_02 m08 has white-wrapped saucisson sec cylinder; model misread it as a "wrapped ice cream bar" |
| 6 | FRG_02 | jarred spread (yellowish, blue label) | 0.4 | 1 (p04) | `real_missing_from_gt` | Blue-labeled peanut butter jar clearly visible on FRG_02 left (v2.6 GT mislabeled it Moutarde de Dijon) |
| 7 | FRG_02 | yellow food item | 0.3 | 1 (m08) | `real_missing_from_gt` | Yellow food pieces visible next to knife on FRG_02 shelf mat (not in v2.6 GT) |
| 8 | FRG_02 | bottled sauce or condiment | 0.6 | 3 (m08,p04,p08) | `duplicate_after_merge` | FRG_02 already matched "jarred sauce" (Lee Kum Kee bottle); generic "bottled sauce or condiment" refers to the same bottle |
| 9 | FRG_02 | chili oil with fermented black beans | 0.6 | 2 (m08,p00) | `real_missing_from_gt` | Yellow-checkered-lid chili oil jar clearly visible in FRG_02 (in v2.7 overlay) |
| 10 | FRG_02 | jarred honey/spread (yellow honeycomb lid) | 0.5 | 1 (p04) | `duplicate_after_merge` | FRG_02 already matched "flower honey" (Miel de Fleurs); honeycomb-lid jar is the same jar |
| 11 | FRG_03 | dried vegetable chips | 0.6 | 2 (p00,p04) | `duplicate_after_merge` | FRG_03 already matched "SunQueen dried fruit snack"; "dried vegetable chips" refers to the same pouch |
| 12 | FRG_03 | burnt cheesecake slice | 0.72 | 5 (m08,m04,p00,p04,p08) | `duplicate_after_merge` | FRG_03 already matched "burnt cake" (Basque burnt cheesecake); semantic merge missed cake/cheesecake |
| 13 | FRG_04 | burnt bread roll | 0.55 | 1 (p08) | `duplicate_after_merge` | FRG_04 bottom-right dark-topped burnt cheesecake; mislabeled as "burnt bread roll" (already matched as cake) |
| 14 | FRG_04 | canned beverage (purple can) | 0.6 | 1 (p00) | `real_missing_from_gt` | Second soda can (Orangina blue/purple can) clearly visible beside Coca-Cola in FRG_04 (in v2.7 overlay) |
| 15 | FRG_05 | bottled sauce or condiment | 0.45 | 5 (m08,m04,p00,p04,p08) | `real_missing_from_gt` | Tall glass sauce bottle clearly visible in FRG_05 lower shelf (in v2.7 overlay; absent from FRG_05 cleaned GT) |
| 16 | FRG_05 | burnt cheesecake | 0.85 | 2 (m04,p00) | `duplicate_after_merge` | FRG_05 already matched "cake" (Basque burnt cheesecake); semantic merge missed cake/cheesecake |
| 17 | FRG_05 | food in lidded container | 0.35 | 1 (p00) | `real_missing_from_gt` | Yellow-lidded food container clearly visible on FRG_05 shelf (v2.6 EXCL "Prepared food container (yellow lid)") |
| 18 | FRG_07 | vegetable chips | 0.55 | 1 (m08) | `duplicate_after_merge` | FRG_07 m08 shows Delhaize bell pepper strips bag already matched as "yellow bell pepper strips" |
| 19 | FRG_07 | lettuce | 0.55 | 1 (m08) | `hallucinated` | No lettuce visible in FRG_07 m08 freezer drawer (only bell pepper strips, frozen fish, and dark green veg) |
| 20 | FRG_08 | mixed vegetables (minestrone) | 0.85 | 2 (p00,p08) | `real_missing_from_gt` | Minestrone surgelato 1 kg bag clearly visible in FRG_08 (v2.6 EXCL + v2.7 overlay) |
| 21 | FRG_09 | chopped celery | 0.72 | 1 (p08) | `real_missing_from_gt` | Chopped green celery/veg bag visible in FRG_09 (in v2.7 overlay) |
| 22 | FRG_09 | brown bread or pastry | 0.4 | 1 (p04) | `duplicate_after_merge` | FRG_09 p04 bottom-left dark frozen meat slab misnamed "brown bread or pastry" (meat already matched) |
| 23 | FRG_10 | banana slices | 0.6 | 1 (m08) | `hallucinated` | FRG_10 m08 shows sliced white button mushrooms; model hallucinated "banana slices" |
| 24 | FRG_12 | jarred sauce | 0.55 | 2 (p04,p08) | `duplicate_after_merge` | FRG_12 already matched "dark sauce jar" (Par Amour du Goût) and "bottled sauce or condiment" (Sauce soja) |
| 25 | FRG_12 | miso paste | 0.75 | 1 (p08) | `hallucinated` | No miso paste in FRG_12 p08 (dark red-lid jar is jam/confiture/chili spread, not miso) |
| 26 | FRG_12 | yellow cheese pieces | 0.6 | 4 (m08,m04,p04,p08) | `real_missing_from_gt` | Loose yellow pieces next to knife visible in FRG_12 (v2.6 EXCL "Unidentified yellow wrapped food") |
| 27 | FRG_12 | peanut butter | 0.85 | 1 (m08) | `hallucinated` | Blue-labeled peanut butter jar from FRG_02 is cropped out of FRG_12 m08 frame |
| 28 | FRG_12 | sliced yellow fruit | 0.6 | 2 (p00,p08) | `duplicate_after_merge` | Same yellow food pieces on FRG_12 mat as item #26, rephrased as "sliced yellow fruit" |
| 29 | FRG_12 | green olives | 0.85 | 2 (m08,m04) | `real_missing_from_gt` | MIGROS green olives pouch clearly visible at bottom of FRG_12 m08 neighbor frame |
| 30 | FRG_12 | cooked food in a bowl | 0.35 | 1 (p04) | `non_food` | No cooked food in a bowl in FRG_12 p04 (grey water filter pitcher and lidded containers dominate right side) |
