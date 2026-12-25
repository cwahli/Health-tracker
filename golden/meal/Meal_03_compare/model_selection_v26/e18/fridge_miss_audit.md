# Fridge 10-Miss Visual Audit — E18 (`fridge_all11`, `N_clean=31`)

- **Baseline E18 Strict Recall (1:1):** `21/31 = 67.74%` (`10` misses; `33/33` valid JSON, `0` stalls, `869 ms` p50).
- **Contact sheet:** `gdrive:Share/Live food camera/benchmark/phase2_results/fridge_10_misses.jpg` (all 10 crops visually inspected).
- **Key takeaway:** **3 of the 10 misses are the exact same physical saucisson (`FRG_02`, `FRG_05`, `FRG_12`)**, **1 is a v2.6 GT mislabel** (`FRG_02_01` is actually crunchy peanut butter, NOT Dijon mustard!), **1–2 are 1:1 scoring collisions** (`FRG_09`), and **2 are genuinely unlabelled/opaque** (chocolate/burnt cake, plain white frozen bag). No model swap fixes an unlabelled plastic bag.

## All 10 Cleaned Fridge Misses
| # | Frame | Crop (`px`) | GT (`food_name` / `type`) | Human Readable? | Root Cause | Visual & E18 Output Note | UX Fallback |
|---:|---|---|---|---|---|---|---|
| 1 | `FRG_02` | `FRG_02_01_moutarde_de_dijon_525_g.jpg` (`350x470`) | Moutarde de Dijon 525 g / `mustard` | `yes_if_rotated_front` | `gt_mislabel_plus_back_panel` | CRITICAL GT CATCH: crop shows a blue-lid jar literally labelled "PÂTE À TARTINER AUX CACAHUÈTES AVEC MORCEAUX" (crunchy peanut butter 525 g), NOT "Moutarde de Dijon 525 g". Back nutrition panel faces camera; E18 guessed chestnut/chocolate/shallot spreads. | `rotate_label_and_fix_gt` |
| 2 | `FRG_02` | `FRG_02_05_miel_de_fleurs_petit_bocal.jpg` (`280x280`) | Miel de Fleurs (petit bocal) / `honey` | `yes` | `model_miss_in_tile` | Clearly readable golden honeycomb lid and "Miel de Fleurs" label facing camera. E18 missed honey in the dense condiment strip. | `move_closer` |
| 3 | `FRG_02` | `FRG_02_06_saucisson_sec_emballe.jpg` (`280x699`) | Saucisson sec emballé / `dry cured sausage` | `yes` | `model_miss_upside_down_label` | White paper-wrapped cured sausage with upside-down "Saucisson SÈCHE" text. Clearly readable to human; missed by E18. | `move_closer_or_upright` |
| 4 | `FRG_03` | `FRG_03_05_par_amour_du_gout_jar.jpg` (`238x211`) | Par Amour du Goût jar / `condiment / spread jar` | `partial_if_closer` | `occlusion_and_side_label` | Yellow jar with red lid showing only partial "PAR AMOUR DU GOÛT" rim, partially occluded by white bowl in foreground. | `move_closer_rotate_label` |
| 5 | `FRG_04` | `FRG_04_06_chocolate_cake.jpg` (`480x180`) | Chocolate cake / `cake / pastry` | `partial_if_closer` | `unlabelled_cut_food_missed_in_tile` | Dark baked/burnt-crust sponge or cheesecake with yellow interior cut slice; no text label. E18 listed only cans and avocado in FRG_04. | `tap_to_confirm_chip` |
| 6 | `FRG_05` | `FRG_05_11_saucisson_sec_emballe.jpg` (`189x449`) | Saucisson sec emballé / `dry cured sausage` | `unreadable_unless_closer` | `occlusion_and_blur` | Small blurry slice of the same white-wrapped saucisson peeking behind a dark jar; no legible text in this crop. | `move_closer_unocclude` |
| 7 | `FRG_06` | `FRG_06_02_frozen_white_fish_fillets_bulk_bag.jpg` (`227x451`) | Frozen white fish fillets (bulk bag) / `frozen white fish` | `unreadable_unlabelled` | `unlabelled_container` | Plain translucent plastic bag containing a white frozen slab; zero label or shape cue. Could be fish, chicken, dough, or ice. | `tap_to_confirm_chip` |
| 8 | `FRG_09` | `FRG_09_03_legumes_surgeles_green_mix.jpg` (`302x288`) | Légumes surgelés (green mix) / `frozen vegetables` | `yes` | `scoring_1to1_collision` | Frozen diced green vegetables (with Nutri-Score corner). E18 ACTUALLY predicted "frozen chopped celery" and "frozen chopped green vegetables (broccoli/cauliflower)", but 1:1 matching in score_e18.mjs already consumed the green-veg entry for another GT row. | `none_already_detected` |
| 9 | `FRG_09` | `FRG_09_05_legumes_anciens_entieres_bag.jpg` (`227x307`) | Légumes anciens (ENTIÈRES bag) / `frozen vegetables` | `partial_if_closer` | `scoring_1to1_collision_and_partial_label` | Opaque brown bag showing only partial "ENTIÈRES" text; E18 predicted "bagged dry food (1kg)". Collided with 1:1 "frozen vegetables" pool. | `move_closer_rotate_label` |
| 10 | `FRG_12` | `FRG_12_07_saucisson_sec_emballe.jpg` (`221x486`) | Saucisson sec emballé / `dry cured sausage` | `yes` | `model_miss_upside_down_label` | Same white paper-wrapped "Saucisson SÈCHE" upside-down (3rd frame missing the exact same physical item: FRG_02, FRG_05, FRG_12). E18 emitted generic "White wrapped food item". | `move_closer_or_upright` |

## Proposed UX Fallback & Estimated Recall
1. **Move closer / rotate label upright** (trigger when crop is small, occluded, side/back-facing, or upside-down): prompt user `"Turn label to camera / move closer"`.
2. **1-tap quick-confirm category chip** (trigger when E18 emits generic `"White wrapped food item"` / `"bagged dry food"` or detects an unlabelled tub/bag/cake): show 3 quick chips (e.g. `White fish / Chicken / Tofu` or `Cake / Pastry`).

| Scenario | Recall | Delta vs Baseline | Notes |
|---|---:|---:|---|
| E18 Baseline (1:1 strict) | **21/31 (67.74%)** | — | As scored in `e18_scores.json` |
| + Fix `FRG_09_03` 1:1 collision (no model change) | **22/31 (70.97%)** | +3.2 pts | E18 already emitted `frozen chopped celery` / green veg |
| + `"Move closer / rotate label"` UX | **27–28/31 (87.1–90.3%)** | +19–23 pts | Recovers `Miel`, `Saucisson`×3, `Par Amour du Goût`, `ENTIÈRES` bag |
| + `"Tap-to-confirm chip"` for unlabelled items | **30–31/31 (96.8–100%)** | +29–32 pts | Realistic **~90–94%** accounting for user skips; resolves peanut butter jar too |
