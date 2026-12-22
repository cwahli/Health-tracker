# Live Compare M0b benchmark report

- Date: 2026-12-22T01:00:12.637Z
- Contract: #934 · M0b card: #936
- Clip source: Google Drive `1Nf_0HOll6zhWouBO2AY61ddrMITft144` (live_food.mp4) — master never committed.

## Part 1 — whole-scene tracker (pure-TS ORB/rBRIEF + RANSAC homography + One-Euro)

| Clip | FPS | Frames | Proc FPS | Avg ms | P95 ms | Tracked % | Scanned tracked % | Scanned correct % | Overlay attach % | Empty frames | Empty ghost overlays | Wrong-item relocks | Wrong visible frames |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| compressed | 30 | 1994 | 47.4 | 21.08 | 37.26 | 41.5 | 60.4 | 60.4 | 56.2 | 45 | 0 | 0 | 0 |
| shake | 30 | 1994 | 47.1 | 21.22 | 39.38 | 37.5 | 54 | 54 | 50.9 | 45 | 0 | 0 | 0 |

### compressed

- Registered keyframes: kf01, kf02, kf03, kf04, kf05, kf06, kf07, kf08, kf09, kf12
- Jitter reduction (raw → One-Euro smoothed corner energy): 51.2% (942.818 → 460.046, 802 consecutive pairs)
- Empty spans: 45 frames, tracked 0, ghost overlays 0
- Wrong-item relocks: 0; wrong visible frames: 0
- Cross-scene keyframe pairs: 45, false matches: 0
- Revisit relock latency: fridge_bun_containers@12.2s → kf04 in 0s · fridge_top_shelf@13.2s → kf12 in 0s · freezer_red_bag@34s → kf06 in 1.9s · fridge_door_packs@60.8s → kf01 in 2.73s · fridge_top_shelf@64.1s → kf02 in 0s

### shake

- Registered keyframes: kf01, kf02, kf03, kf04, kf05, kf06, kf07, kf08, kf09, kf12
- Jitter reduction (raw → One-Euro smoothed corner energy): 51.9% (842.388 → 405.279, 728 consecutive pairs)
- Empty spans: 45 frames, tracked 0, ghost overlays 0
- Wrong-item relocks: 0; wrong visible frames: 0
- Cross-scene keyframe pairs: 45, false matches: 0
- Revisit relock latency: fridge_bun_containers@12.2s → kf04 in 0s · fridge_top_shelf@13.2s → kf12 in 0s · fridge_door_packs@60.8s → kf01 in 2.9s · fridge_top_shelf@64.1s → kf02 in 0s

## Part 2 — `food_compare_live` keyframe scan (1024px vs 1280px long edge)

- Model: `gemini-3.5-flash-lite` · topN=5 · worstCallouts=2

| Keyframe | Res px | KB | Latency ms | Items | Group recall | Box validity | Empty pass | Labels |
|---|---|---|---|---|---|---|---|---|
| kf01 fridge_door_packs | 1024 | 63.5 | 5800 | 2 | 0.25 (1/4) | 1 | - | Oliven Manzanilla / Manzanilla Olives; Olives Hojiblanca / Black Olives Hojiblanca |
| kf01 fridge_door_packs | 1280 | 83.9 | 9182 | 3 | 0.25 (1/4) | 1 | - | Migros Manzanilla Oliven / Migros Manzanilla Olives; Migros Hojiblanca Oliven / Migros Hojiblanca Olives; Migros Oliven / Migros Olives (Right pack) |
| kf02 fridge_top_shelf_jars | 1024 | 86.2 | 17071 | 6 | 0.75 (3/4) | 1 | - | Pâte à tartiner / Spread jar; Miel / Honey; Saucisson Sèche / Dry Sausage; Sauce Soja / Soy Sauce Bottle; Piment / Chili Paste Jar |
| kf02 fridge_top_shelf_jars | 1280 | 127.8 | 3944 | 6 | 0.5 (2/4) | 1 | - | Pâte à tartiner aux cacahuètes / Peanut Butter; Miel / Honey; Sauce Huître / Oyster Sauce; Saucisson Sec / Dry Cured Sausage; Piment / Chili Paste |
| kf03 fridge_bun_containers | 1024 | 79.2 | 7830 | 2 | 0.67 (2/3) | 1 | - | Basque burnt cheesecake / Basque burnt cheesecake slice; SUNQUEEN Green Produce Pouch / SUNQUEEN Green Produce Pouch |
| kf03 fridge_bun_containers | 1280 | 114.4 | 9420 | 2 | 0.67 (2/3) | 1 | - | Basque Burnt Cheesecake / Basque Burnt Cheesecake; SUNQUEEN / Sunqueen Vegetable and Fruit Pack |
| kf04 fridge_cans_top | 1024 | 68.9 | 3952 | 3 | 1 (1/1) | 1 | - | Coca-Cola Goût Original / Original Taste Coca-Cola Can; Orangina Can; Gâteau au chocolat / Chocolate Cake |
| kf04 fridge_cans_top | 1280 | 98.6 | 2693 | 3 | 1 (1/1) | 1 | - | Coca-Cola Goût Original / Coca-Cola Original Taste; Orangina Can / Orangina Citrus Soda; Gâteau au chocolat / Chocolate cake |
| kf05 freezer_fish_packs | 1024 | 64.8 | 10158 | 3 | 1 (2/2) | 1 | - | 冷凍鶏肉 / Frozen Chicken Pieces; 白身魚の切り身 / White Fish Fillet; 骨付き鶏肉 / Bone-in Chicken Parts |
| kf05 freezer_fish_packs | 1280 | 88.8 | 4239 | 2 | 1 (2/2) | 1 | - | Frozen Fish Fillet / Fichas de Pescado Congelado; Chicken Portions / Presas de Pollo |
| kf06 freezer_red_bag | 1024 | 63.5 | 8007 | 2 | 1 (1/1) | 1 | - | Frozen Meat / Viande congelée; Frozen Potato Product / Produit de pommes de terre congelé |
| kf06 freezer_red_bag | 1280 | 89.9 | 2686 | 2 | 1 (1/1) | 1 | - | Frozen Meat / Frozen Meat; Frozen Mixed Vegetables / Frozen Mixed Vegetables |
| kf07 freezer_white_lid | 1024 | 54.8 | 1312 | 0 | - (0/0) | 1 | near:true |  |
| kf07 freezer_white_lid | 1280 | 70 | 4174 | 0 | - (0/0) | 1 | near:true |  |
| kf08 freezer_green_packs | 1024 | 100.8 | 9898 | 4 | 1 (1/1) | 1 | - | Sliced Mushrooms / Champignons émincés; Chopped Green Vegetables / Légumes verts coupés; Frozen Meat Pieces / Morceaux de viande congelés; Chestnuts / Châtaignes |
| kf08 freezer_green_packs | 1280 | 151.8 | 12478 | 6 | 1 (1/1) | 1 | - | Frozen Scallions / Leeks (bagged) / Bagged chopped green onions; Champignons émincés / Sliced Mushrooms; Légumes surgelés / Mixed Frozen Vegetables; Viande congelée emballée / Wrap |
| kf09 freezer_shrimp_meat | 1024 | 90.9 | 4006 | 4 | 0.5 (1/2) | 1 | - | Viande congelée / Frozen meat; Champignons de Paris émincés / Sliced mushrooms; Légumes verts / Green vegetables; Cèpes entiers / Whole porcini mushrooms |
| kf09 freezer_shrimp_meat | 1280 | 132.3 | 10642 | 4 | 0.5 (1/2) | 1 | - | Viande congelée enveloppée / Wrapped Frozen Meat; Champignons de Paris émincés surgelés / Frozen Sliced Mushrooms; Légumes verts surgelés / Frozen Green Vegetables; Cèpes entiers s |
| kf10 empty_fridge_panel | 1024 | 38.2 | 1780 | 0 | - (0/0) | 1 | true |  |
| kf10 empty_fridge_panel | 1280 | 48.1 | 7176 | 0 | - (0/0) | 1 | true |  |
| kf11 empty_fresh_zone_drawer | 1024 | 54.1 | 3213 | 0 | - (0/0) | 1 | true |  |
| kf11 empty_fresh_zone_drawer | 1280 | 67 | 3031 | 0 | - (0/0) | 1 | true |  |
| kf12 fridge_top_shelf_revisit | 1024 | 88.2 | 15920 | 8 | 0.75 (3/4) | 1 | - | Miel / Honey; Sauce / Chili Paste Jar; Confiture / Jam; Bouteille de Sauce / Sauce Bottle; Moutarde / Mustard |
| kf12 fridge_top_shelf_revisit | 1280 | 132.9 | 4318 | 7 | 0.75 (3/4) | 1 | - | Miel de Fleurs / Flower Honey Jar; Lao Gan Ma Chili Crisp; Pâte de Haricots / Bean Paste; Sauce Huître / Oyster Sauce Bottle; Moutarde / Mustard Jar |

### Summary by resolution

- **1024px**: calls 12 · mean latency 7412.25 ms · mean items/keyframe 3.78 · mean group recall 0.77 · mean box validity 1 · empty-scene rejected 2/2 (kf10:0, kf11:0) · near-empty pass true
- **1280px**: calls 12 · mean latency 6165.25 ms · mean items/keyframe 3.89 · mean group recall 0.74 · mean box validity 1 · empty-scene rejected 2/2 (kf10:0, kf11:0) · near-empty pass true
- **Cross-resolution box stability (same item 1024↔1280)**: mean IoU 0.79 across 29 matched items

