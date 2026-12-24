# Unidentifiable / Wrong-Label GT Rows (v2.6, 184 rows)

- Total GT rows: **184**
- Explicit `Unidentified*` rows: **29**
- Additional visually unidentifiable / wrong-label rows: **39**
- Total flagged: **68** → **Cleaned identifiable subset N_clean = 116 / 184**
- Estimated human ceiling on these 1080×1920 video frames: **63.0%** (116/184)

| Idx | Frame # | Crop | Px | GT name | Flag | Reason |
|---:|---|---|---|---|---|---|
| 5 | BRD_01#6 | `crops/BRD_01_06_la_boulangere_toustique.jpg` | 230x209 | La Boulangère Toustique | additional | blurry/side-view yellow pack; no readable La Boulangère / Toustique clue |
| 6 | BRD_01#7 | `crops/BRD_01_07_unidentified_burger_buns_pack.jpg` | 65x219 | Unidentified burger buns pack | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 7 | BRD_01#8 | `crops/BRD_01_08_unidentified_clear_wrapped_loaf.jpg` | 112x125 | Unidentified clear-wrapped loaf | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 8 | BRD_01#9 | `crops/BRD_01_09_unidentified_green_pack_la_boulangere_loaf.jpg` | 139x159 | Unidentified green-pack La Boulangère loaf | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 10 | BRD_02#2 | `crops/BRD_02_02_harrys_extra_moelleux_complet.jpg` | 234x273 | Harrys Extra Moelleux Complet | additional | gt_label_mismatch: crop shows La Boulangère Bio Complète, not Harrys Extra Moelleux Complet |
| 14 | BRD_02#6 | `crops/BRD_02_06_unidentified_green_bag.jpg` | 194x250 | Unidentified green bag | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 15 | BRD_02#7 | `crops/BRD_02_07_unidentified_top_shelf_yellow_pack.jpg` | 151x307 | Unidentified top-shelf yellow pack | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 21 | BRD_03#6 | `crops/BRD_03_06_unidentified_clear_bread_pack.jpg` | 173x346 | Unidentified clear bread pack | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 26 | BRD_04#5 | `crops/BRD_04_05_harrys_100_mie_purple_pack.jpg` | 346x346 | Harrys 100% Mie (purple pack) | additional | multi-product box: several bread loaves/packs in one 346x346 box |
| 27 | BRD_04#6 | `crops/BRD_04_06_unidentified_small_brioche_packs.jpg` | 194x307 | Unidentified small brioche packs | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 37 | BSC_01#10 | `crops/BSC_01_10_unidentified_choco_packs.jpg` | 164x365 | Unidentified Choco packs | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 42 | BSC_02#5 | `crops/BSC_02_05_lu_lait_chocolat.jpg` | 147x167 | LU Lait & Chocolat | additional | gt_label_mismatch: crop shows LU LULU (Ourson) box, not LU Lait & Chocolat |
| 46 | BSC_02#9 | `crops/BSC_02_09_unidentified_genoise_fraise_box.jpg` | 292x211 | Unidentified Génoise Fraise box | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 57 | BSC_03#11 | `crops/BSC_03_11_unidentified_purple_chips_packs.jpg` | 58x131 | Unidentified purple chips packs | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 58 | BSC_03#12 | `crops/BSC_03_12_unidentified_cookie_chips_pack.jpg` | 62x109 | Unidentified cookie chips pack | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 61 | BSC_04#3 | `crops/BSC_04_03_auchan_cookies_chocolat.jpg` | 107x165 | Auchan Cookies Chocolat | additional | blurry yellow side panel / back-of-pack fine print; no readable product name |
| 63 | BSC_04#5 | `crops/BSC_04_05_unidentified_yellow_cookie_boxes.jpg` | 147x261 | Unidentified yellow cookie boxes | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 70 | BSC_05#7 | `crops/BSC_05_07_unidentified_lu_style_yellow_box.jpg` | 162x326 | Unidentified LU-style yellow box | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 71 | BSC_05#8 | `crops/BSC_05_08_unidentified_brown_red_boxes.jpg` | 313x211 | Unidentified brown/red boxes | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 74 | FRG_01#3 | `crops/FRG_01_03_migros_pitted_black_olives.jpg` | 443x730 | Migros Pitted Black Olives | additional | multi-product box: 3 overlapping olive pouches (black-olive bag + white pack + red pouch) |
| 76 | FRG_02#2 | `crops/FRG_02_02_bocal_confiture_couvercle_quadrille.jpg` | 275x434 | Bocal confiture (couvercle quadrillé) | additional | multi-product box (2 jars) + gt_label_mismatch: checkered-lid jar is a Chinese sauce/paste jar, not confiture |
| 77 | FRG_02#3 | `crops/FRG_02_03_pate_confiture_jar_couvercle_rouge.jpg` | 289x440 | Pâte / confiture jar (couvercle rouge) | additional | gt_label_mismatch: dark jar with red lid is a Chinese cooking paste jar (label: water, soybean oil, wheat flour, salt), not sweet pâte/confiture |
| 83 | FRG_03#3 | `crops/FRG_03_03_yellow_snack_produce_pouch.jpg` | 324x470 | Yellow snack/produce pouch | additional | partial yellow/green pouch edge; blurry green text, no readable product name |
| 84 | FRG_03#4 | `crops/FRG_03_04_prepared_food_container_yellow_lid.jpg` | 324x490 | Prepared food container (yellow lid) | additional | multi-item/ambiguous: crop mostly Basque burnt cheesecake slice + yellow lid rim; not a distinct prepared-food container |
| 88 | FRG_04#3 | `crops/FRG_04_03_prepared_food_container_yellow_lid.jpg` | 434x148 | Prepared food container (yellow lid) | additional | lid-only/glare sliver: only blurry yellow plastic lid, no container body/contents |
| 89 | FRG_04#4 | `crops/FRG_04_04_prepared_food_container_yellow_lid_lower.jpg` | 351x227 | Prepared food container (yellow lid, lower) | additional | unlabelled home container, blurry yellow lid/content; no readable clue |
| 90 | FRG_04#5 | `crops/FRG_04_05_packaged_food_brown_lidded_box.jpg` | 390x403 | Packaged food (brown lidded box) | additional | unlabelled blurry brown lidded box; no readable clue |
| 93 | FRG_05#2 | `crops/FRG_05_02_prepared_food_container_yellow_lid.jpg` | 426x196 | Prepared food container (yellow lid) | additional | lid-only sliver: only yellow plastic lid top, no container body/contents |
| 95 | FRG_05#4 | `crops/FRG_05_04_sunqueen_salad_produce_bag.jpg` | 119x436 | SUNQUEEN salad / produce bag | additional | narrow sliver/back nutrition panel of green produce bag; no readable brand/product name |
| 96 | FRG_05#5 | `crops/FRG_05_05_bocal_confiture_couvercle_quadrille.jpg` | 215x290 | Bocal confiture (couvercle quadrillé) | additional | crop mostly empty fridge wall + tiny blurry checkered-lid edge at bottom |
| 97 | FRG_05#6 | `crops/FRG_05_06_miel_de_fleurs_petit_bocal.jpg` | 200x240 | Miel de Fleurs (petit bocal) | additional | gt_label_mismatch / multi-product overlap: box captures the checkered-lid Chinese sauce jar (overlaps FRG_05#5 box), not a honey jar (Miel de Fleurs) |
| 98 | FRG_05#7 | `crops/FRG_05_07_pate_confiture_jar_couvercle_rouge.jpg` | 195x321 | Pâte / confiture jar (couvercle rouge) | additional | crop mostly empty wall + blurry red lid edge at bottom |
| 99 | FRG_05#8 | `crops/FRG_05_08_sauce_soja_bottle.jpg` | 175x630 | Sauce soja bottle | additional | back-of-pack nutrition label only; brand/product name unreadable |
| 100 | FRG_05#9 | `crops/FRG_05_09_par_amour_du_gout_jar.jpg` | 189x280 | Par Amour du Goût jar | additional | crop mostly empty wall + partial red lid at bottom edge |
| 101 | FRG_05#10 | `crops/FRG_05_10_creme_dessert_tub.jpg` | 173x346 | Crème / dessert tub | additional | back-of-pack nutrition table only; no readable product name/brand |
| 105 | FRG_06#3 | `crops/FRG_06_03_unidentified_frozen_bundle.jpg` | 473x566 | Unidentified frozen bundle | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 106 | FRG_06#4 | `crops/FRG_06_04_unidentified_pale_frozen_bundle.jpg` | 495x586 | Unidentified pale frozen bundle | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 107 | FRG_07#1 | `crops/FRG_07_01_frozen_white_fish_fillets_bulk_bag.jpg` | 486x960 | Frozen white fish fillets (bulk bag) | additional | frosted opaque bulk bag; contents not visually identifiable as fish fillets, no readable clue |
| 109 | FRG_07#3 | `crops/FRG_07_03_unidentified_small_white_red_pack.jpg` | 230x111 | Unidentified small white/red pack | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 110 | FRG_08#1 | `crops/FRG_08_01_minestrone_surgelato_1_kg.jpg` | 643x1062 | Minestrone surgelato 1 kg | additional | back-of-pack Italian ingredient fine print; no readable product title/brand |
| 111 | FRG_08#2 | `crops/FRG_08_02_frozen_green_vegetables_bag.jpg` | 389x595 | Frozen green vegetables bag | additional | back-of-pack nutrition table only; no readable product title/brand |
| 112 | FRG_08#3 | `crops/FRG_08_03_frozen_meat_in_plastic_wrap.jpg` | 367x470 | Frozen meat in plastic wrap | additional | unlabelled dark brown frozen mass in clear plastic; ambiguous (could be meat/berries/mushrooms) |
| 113 | FRG_08#4 | `crops/FRG_08_04_unidentified_frosted_white_bag.jpg` | 337x609 | Unidentified frosted white bag | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 119 | FRG_09#6 | `crops/FRG_09_06_frozen_vegetable_pack_1_kg_left.jpg` | 194x326 | Frozen vegetable pack 1 kg (left) | additional | folded green/white bag showing only "1kg"; no readable product name/contents |
| 120 | FRG_09#7 | `crops/FRG_09_07_unidentified_narrow_white_green_bag.jpg` | 180x405 | Unidentified narrow white/green bag | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 124 | FRG_10#4 | `crops/FRG_10_04_frozen_vegetable_pack_1_kg_left.jpg` | 420x457 | Frozen vegetable pack 1 kg (left) | additional | folded bag side / Dutch ingredient fine print + arm; no readable product name |
| 126 | FRG_10#6 | `crops/FRG_10_06_viande_surgelee_500_g.jpg` | 200x173 | Viande surgelée (500 g) | additional | unlabelled dark blurry frozen block; no readable clue (could be meat or mushrooms) |
| 127 | FRG_10#7 | `crops/FRG_10_07_unidentified_dark_frozen_bag.jpg` | 216x192 | Unidentified dark frozen bag | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 128 | FRG_12#1 | `crops/FRG_12_01_bocal_confiture_couvercle_quadrille.jpg` | 238x250 | Bocal confiture (couvercle quadrillé) | additional | multi-product box (2 jars) + gt_label_mismatch: top checkered-lid jar is a Chinese sauce/oil jar (Olitalia/Lee Kum Kee style), not confiture |
| 130 | FRG_12#3 | `crops/FRG_12_03_pate_confiture_jar_couvercle_rouge.jpg` | 240x338 | Pâte / confiture jar (couvercle rouge) | additional | gt_label_mismatch: dark jar red lid is Chinese cooking paste (柱侯酱/甜面酱), not sweet pâte/confiture |
| 133 | FRG_12#6 | `crops/FRG_12_06_creme_dessert_tub.jpg` | 174x284 | Crème / dessert tub | additional | back-of-pack nutrition table only; no readable product name/brand |
| 135 | FRG_12#8 | `crops/FRG_12_08_unidentified_yellow_wrapped_food.jpg` | 360x292 | Unidentified yellow wrapped food | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 146 | FRZ_01#11 | `crops/FRZ_01_11_unidentified_white_box_gold_m.jpg` | 86x134 | Unidentified white box gold M | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 147 | FRZ_01#12 | `crops/FRZ_01_12_l_angelys_chocolat.jpg` | 178x81 | L'Angelys Chocolat | additional | gt_label_mismatch: crop shows Magnum chocolate ice cream bars box, not L'Angelys Chocolat |
| 150 | FRZ_01#15 | `crops/FRZ_01_15_auchan_creme_brulee.jpg` | 173x121 | Auchan Crème Brûlée | additional | gt_label_mismatch: crop shows Extrême Vanille Praliné ice-cream boxes (overlapping GT box of FRZ_01#10), not Auchan Crème Brûlée |
| 151 | FRZ_01#16 | `crops/FRZ_01_16_extreme_cafe.jpg` | 130x127 | Extrême Café | additional | blurry/partial: blurry Extrême box, variant "Café" unreadable (looks like Vanille/Praliné neighbour) |
| 152 | FRZ_01#17 | `crops/FRZ_01_17_extreme_menthe_chocolat.jpg` | 184x50 | Extrême Menthe Chocolat | additional | sliver: 184x50 crop is almost entirely shelf rail + top edge of blue box, no readable clue |
| 155 | FRZ_02#1 | `crops/FRZ_02_01_glace_en_pot_couvercle_dore.jpg` | 167x355 | Glace en pot (couvercle doré) | additional | gt_label_mismatch: crop shows Franchard poultry liver pâté tins (FRANCHARD / pâté de foie de volaille), not ice cream tubs with gold lid |
| 159 | FRZ_02#5 | `crops/FRZ_02_05_mars_ice_cream.jpg` | 146x167 | Mars Ice Cream | additional | gt_label_mismatch: crop shows Snickers boxes, not Mars Ice Cream |
| 160 | FRZ_02#6 | `crops/FRZ_02_06_snickers_ice_cream.jpg` | 146x140 | Snickers Ice Cream | additional | heavy blur/glare: mostly white/grey blur with partial logo edge, product unreadable |
| 163 | FRZ_02#9 | `crops/FRZ_02_09_unidentified_extreme_blue_cone_box.jpg` | 132x115 | Unidentified Extrême blue cone box | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 165 | FRZ_03#2 | `crops/FRZ_03_02_unidentified_mccain_bag.jpg` | 99x129 | Unidentified McCain bag | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 168 | FRZ_03#5 | `crops/FRZ_03_05_unidentified_frozen_potato_bags.jpg` | 127x136 | Unidentified frozen potato bags | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 169 | FRZ_03#6 | `crops/FRZ_03_06_unidentified_red_white_branded_bag.jpg` | 86x146 | Unidentified red/white branded bag | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 170 | FRZ_03#7 | `crops/FRZ_03_07_unidentified_breaded_bags.jpg` | 203x159 | Unidentified breaded bags | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 174 | FRZ_04#4 | `crops/FRZ_04_04_findus_gratin_dauphinois.jpg` | 127x150 | Findus Gratin Dauphinois | additional | blurry box side panels; no readable Findus brand / Gratin Dauphinois name |
| 175 | FRZ_04#5 | `crops/FRZ_04_05_unidentified_frozen_pastry_bags.jpg` | 114x115 | Unidentified frozen pastry bags | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
| 182 | FRZ_05#7 | `crops/FRZ_05_07_unidentified_orange_breaded_tray.jpg` | 58x115 | Unidentified orange breaded tray | explicit | GT row literally named "Unidentified ..." in benchmark_manifest.json |
