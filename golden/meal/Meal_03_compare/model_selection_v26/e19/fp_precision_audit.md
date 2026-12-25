# E19 Precision Audit — 30 `shelf` + 30 `fridge` Arm B False Positives

Stratified sample (seed `42`) of unmatched Arm B predictions vs `cleaned_gt` (`304` shelf, `56` fridge), cross-checked against locked v2.6 unidentifiable rows and visually inspected against source frames.

## Summary & Corrected Precision Estimates
| Scene | Sample | Real Missing GT | Duplicate | Hallucinated | Non-Food | Raw Prec (`N_clean`) | Corrected Prec (incl. real missing) | Unique Prec (excl. dups) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **`shelf`** | 30 / 304 | **9** (30.0%) | **15** (50.0%) | 5 (16.7%) | 1 (3.3%) | 21.65% | **45.1%** | **74.2%** |
| **`fridge`** | 30 / 56 | **12** (40.0%) | **11** (36.7%) | 7 (23.3%) | 0 (0.0%) | 27.27% | **56.4%** | **76.9%** |

- **95% Wilson CI:** `shelf` real-missing `[0.1666, 0.4788]`, hallucinated `[0.0734, 0.3356]`; `fridge` real-missing `[0.2459, 0.5768]`, hallucinated `[0.1179, 0.4093]`.
- **Key insight:** Most "false positives" are **NOT** inventions — **80% on `shelf`** (`30%` real missing GT + `50%` duplicates) and **77% on `fridge`** (`40%` real missing GT + `37%` duplicates). True hallucinations concentrate in looping tiles (`BSC_04` `"californium/nihonium"`, `FRZ_02` `"Franchard"`) and opaque/unlabelled fridge items (`FRG_06` `"durian/bread rolls"`).
- **Proposed v2.7 GT overlay:** `e19/gt_additions_v27_overlay.json` (21 proposed additions; v2.6 manifest untouched).

## `shelf` 30 Sampled FPs
| # | Frame | Prediction | Class | Evidence |
|---:|---|---|---|---|
| S01 | `BRD_01` | Pain de campagne | `real_product_missing_from_gt` | Country-style sliced bread visible alongside Rustique on BRD_01 |
| S02 | `BRD_01` | Boulangerie Bouchée (sliced bread) | `duplicate` | Same La Boulangère bread family as cleaned GT/Toustique (sim=0.60) |
| S03 | `BRD_01` | Boulangerie Tartines Campagnardes (country-style sliced bread) | `duplicate` | Same La Boulangère bread family on BRD_01 |
| S04 | `BRD_02` | Boulangerie Bio Pain de Mie Complet | `duplicate` | Near-duplicate of Boulangerie Bio Pain de Mie (sim=0.833) |
| S05 | `BRD_02` | Boulangerie Seigle & Graines bread | `duplicate` | Same La Boulangère Seigle & Graines pack on BRD_02 |
| S06 | `BRD_02` | Harrys American Sandwich bread | `real_product_missing_from_gt` | Harrys American Sandwich packs visible on lower shelves of BRD_02 |
| S07 | `BRD_03` | Harrys Moelleux pain de mie | `duplicate` | Duplicate Harrys Moelleux pack on BRD_03 |
| S08 | `BRD_03` | Harrys Extra Moelleux Sans Sucres Ajoutés | `real_product_missing_from_gt` | Harrys Extra Moelleux blue/white packs visible on lower shelf of BRD_03 |
| S09 | `BRD_04` | Jacquet Classic bread | `real_product_missing_from_gt` | Jacquet packs visible on middle shelf of BRD_04 |
| S10 | `BRD_04` | Harrys Maxi Format American Sandwich bread | `duplicate` | Duplicate of Harrys Classic American Sandwich (sim=0.571) |
| S11 | `BSC_01` | Génoise cake (yellow box) | `real_product_missing_from_gt` | Yellow biscuit/cake boxes visible on lower-left shelf of BSC_01 |
| S12 | `BSC_01` | Milka Wafer | `duplicate` | Duplicate/partial match of Milka Choco Wafer already in cleaned GT |
| S13 | `BSC_02` | Lu Lu Pims Banane-Chocolat | `duplicate` | Near-duplicate of Lu Lu Pims Banane (sim=0.75) |
| S14 | `BSC_02` | Lu Lu Pims Coco-Chocolat | `duplicate` | Flavour-loop duplicate from BSC_02 strip3 (sim=0.60) |
| S15 | `BSC_03` | Bahlsen Choco Leibniz chocolate chip cookies | `duplicate` | Loop duplicate from BSC_03 strip2 (sim=0.75) |
| S16 | `BSC_03` | Knoppers chocolate wafer bars | `real_product_missing_from_gt` | Knoppers pack clearly visible bottom-right edge of BSC_03 |
| S17 | `BSC_04` | Sonko Cookies with californium | `hallucinated` | Chemical-element loop hallucination ("californium") in BSC_04 |
| S18 | `BSC_04` | Sonko Cookies with nihonium | `hallucinated` | Chemical-element loop hallucination ("nihonium") in BSC_04 |
| S19 | `BSC_05` | Sablés nature | `real_product_missing_from_gt` | Yellow Sablés/Shortbread/Sprits packs visible lower shelves of BSC_05 |
| S20 | `BSC_05` | St Michel Chamonix | `hallucinated` | St Michel Chamonix not visible in BSC_05 (brand extrapolation) |
| S21 | `FRZ_01` | Magnum Mini ice cream | `duplicate` | Duplicate of Magnum Mini Double Caramel (sim=0.571) |
| S22 | `FRZ_01` | Magnum Classic Collection ice cream | `duplicate` | Duplicate of Magnum Mini ice cream family in FRZ_01 |
| S23 | `FRZ_02` | Snickers ice cream bars | `hallucinated` | Snickers bars not clearly legible in FRZ_02 (right door blurred) |
| S24 | `FRZ_02` | Franchard ice cream cones | `hallucinated` | Non-existent brand "Franchard" hallucinated in FRZ_02 strip2 loop |
| S25 | `FRZ_03` | McCain Vegetable Nuggets | `duplicate` | Near-duplicate of McCain Vegetable Chicken Nuggets (sim=0.75) |
| S26 | `FRZ_03` | frozen breaded fish fillets | `real_product_missing_from_gt` | Breaded freezer bags visible in FRZ_03 (matches unid GT row) |
| S27 | `FRZ_04` | cabillaud (frozen cod) | `non_food` | Overhead store aisle sign literally reading "cabillaud", not a food pack |
| S28 | `FRZ_04` | frozen hash browns | `real_product_missing_from_gt` | Potato-specialty bags behind glass under "spécialités de pdt" sign in FRZ_04 |
| S29 | `FRZ_05` | Findus Poisson pané familial | `duplicate` | Duplicate of Findus 4 Filets de Colin d'Alaska (sim=0.50) |
| S30 | `FRZ_05` | Frozen fish fillets (blue packaging) | `duplicate` | Duplicate blue-bag frozen fish description in FRZ_05 |

## `fridge` 30 Sampled FPs
| # | Frame | Prediction | Class | Evidence |
|---:|---|---|---|---|
| F01 | `FRG_01` | Migros Oliven - Oliven Manzanilla (green olives) | `duplicate` | Duplicate of Migros Bio Manzanilla Green Olives in FRG_01 |
| F02 | `FRG_01` | Migros Oliven - Oliven Kalamata (black olives) | `real_product_missing_from_gt` | Black olive pouches clearly visible in FRG_01 (was unid in v2.6) |
| F03 | `FRG_01` | MIGROS Olives | `duplicate` | Generic duplicate of Migros olive pouches in FRG_01 |
| F04 | `FRG_02` | Pâte à tartiner aux châtaignes | `hallucinated` | Wrong spread guessed for back-facing crunchy peanut butter jar in FRG_02 |
| F05 | `FRG_02` | Chili flakes | `hallucinated` | No chili flakes visible in FRG_02 |
| F06 | `FRG_02` | Chili oil with fermented black beans | `real_product_missing_from_gt` | Red-cap chili-oil/black-bean jar visible beside honey jar in FRG_02 |
| F07 | `FRG_02` | Ginger paste | `hallucinated` | No ginger paste visible in FRG_02 |
| F08 | `FRG_03` | yellow packaged snack | `real_product_missing_from_gt` | Yellow-lid container/packet behind plate in FRG_03 |
| F09 | `FRG_03` | burnt cheesecake | `duplicate` | Duplicate of Basque burnt cheesecake already in cleaned GT |
| F10 | `FRG_03` | packaged snack food | `duplicate` | Generic duplicate of snack/dried fruit packet in FRG_03 |
| F11 | `FRG_04` | Blue and yellow canned beverage | `duplicate` | Duplicate description of Orangina blue/yellow can in FRG_04 |
| F12 | `FRG_04` | Orangina Original sparkling orange drink | `real_product_missing_from_gt` | Orangina can clearly visible right next to Coca-Cola can in FRG_04 |
| F13 | `FRG_04` | avocado | `hallucinated` | No avocado in FRG_04 (confused by yellow/green cake or lid) |
| F14 | `FRG_05` | bottled sauce (tall glass bottle, red neck label) | `real_product_missing_from_gt` | Tall soy/sauce bottle clearly visible in FRG_05 (was unid in v2.6) |
| F15 | `FRG_05` | jarred spread (yellow lid, dark contents) | `real_product_missing_from_gt` | Yellow-lid jar clearly visible in FRG_05 |
| F16 | `FRG_05` | spread | `duplicate` | Generic duplicate of jarred spread in FRG_05 |
| F17 | `FRG_06` | baked bread rolls in plastic bags | `hallucinated` | No bread rolls in FRG_06 (frozen wrapped chicken/fish drawer) |
| F18 | `FRG_06` | durian flesh | `hallucinated` | No durian in FRG_06 (mistook pale wrapped frozen chicken) |
| F19 | `FRG_07` | frozen mixed vegetables (frozen cauliflower florets and green vegetables) | `real_product_missing_from_gt` | Translucent green frozen vegetable bags visible under peppers in FRG_07 |
| F20 | `FRG_07` | frozen sliced bell peppers (red, yellow, and green pepper strips) | `duplicate` | Duplicate of Delhaize Poivrons en lanières in FRG_07 |
| F21 | `FRG_07` | frozen mixed vegetables (corn, peas, carrots) | `duplicate` | Duplicate mixed-veg description in FRG_07 |
| F22 | `FRG_08` | minestrone soup mix (frozen, with pasta, peas, carrots, leek, celery, basil, and tomato) | `real_product_missing_from_gt` | Green Minestrone surgelato 1 kg bag clearly visible in FRG_08 (was unid in v2.6) |
| F23 | `FRG_08` | minestrone surgelato (frozen mixed vegetable soup) | `duplicate` | Duplicate of Minestrone surgelato in FRG_08 |
| F24 | `FRG_09` | frozen chopped celery | `real_product_missing_from_gt` | Green diced frozen veg bag in FRG_09 (1:1 collision prevented match) |
| F25 | `FRG_09` | frozen green peas | `duplicate` | Duplicate green frozen veg description in FRG_09 |
| F26 | `FRG_09` | bagged food product (1kg, green/white packaging) | `real_product_missing_from_gt` | Partially visible green/white 1 kg bag on left edge of FRG_09 |
| F27 | `FRG_10` | frozen chopped spinach | `duplicate` | Duplicate green diced veg description in FRG_10 |
| F28 | `FRG_12` | Chinese chili oil jar with yellow checkered lid | `real_product_missing_from_gt` | Yellow-checkered-lid chili-oil jar visible front-left in FRG_12 |
| F29 | `FRG_12` | Sesame paste tub | `hallucinated` | No sesame paste tub in FRG_12 (likely mistook filter pitcher or dark jar) |
| F30 | `FRG_12` | Wrapped food item in white paper | `real_product_missing_from_gt` | White paper-wrapped food visible in FRG_12 (saucisson / unid yellow wrap) |
