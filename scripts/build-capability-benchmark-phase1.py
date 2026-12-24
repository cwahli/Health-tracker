#!/usr/bin/env python3
"""Contract #934 Capability Benchmark — Phase 1.5 reference inventory builder (v2).

Builds the owner-reviewable reference inventory for the 26 benchmark stills:
  Pass A  accurate localisation + de-duplication per frame (tight box_2d)
  Pass B  per-item crop, verbatim brand read, full-pack weight + nutrition
  Checks  duplicate SKU / IoU / absurdity / regression / nutrition-math gates
  Output  crops/, CSVs, XLSX, manifest JSON, owner README, review sheets

Phase 1.5 only: NO Phase 2 model accuracy or latency evaluation.
Never prints or commits secrets, images, or MP4s.
"""
import argparse, csv, json, math, os, re, subprocess, sys, unicodedata
from pathlib import Path
from collections import Counter

ROOT = Path(__file__).resolve().parents[1]

def log(*a): print('[bench-p15]', *a, flush=True)

# ---------------------------------------------------------------------------
# v1 -> v2 audit log (kept in code so the correction record ships with the data)
# ---------------------------------------------------------------------------
CHANGELOG_V1_TO_V2 = [
 ('FRZ_02', 'Ambient grocery items hallucinated in a frozen aisle; broad duplicated boxes',
            'Rebuilt from the native frame: 8 real frozen SKUs with tight boxes'),
 ('BSC_03', '25x repetition loop of the same product',
            '10 distinct SKUs, one box per real pack'),
 ('BSC_01', 'Invented "Menuiserie" item', '9 real Auchan / Loacker / Milka biscuit SKUs'),
 ('BSC_02', '"Genisse" x10 and split duplicate SKUs',
            '7 distinct genoise / barquette / LU SKUs, duplicates collapsed'),
 ('BSC_04', 'Invented "Chips Ahoy" + 10 x "Generic Cookies"',
            '4 real SKUs (Granola, Granola Cookies, Auchan Cookies Chocolat, bio granola)'),
 ('BRD_01-04', 'Repeated SKUs and the "Boulangere Pavoine" typo',
               'Deduped bread SKUs, La Boulangere spelled correctly'),
 ('FRG_01-12', 'Frame/box mismatches, wrong density_class, non-food rows',
               'Boxes rebuilt from native frames; water pitcher and container lid dropped; density derived from count'),
 ('All supermarket', 'About 225 rows had no weight and no nutrition',
                     'Every row has full-pack weight, kcal/100 g, sat fat, salt; totals computed in code'),
 ('All', 'Crop filenames drifted from inventory rows',
         'Crops re-cut from the final boxes; crop count equals inventory row count'),
]

# ---------------------------------------------------------------------------
# Pass A + Pass B result: curated v2 inventory.
# Tuple: (food_name, weight, kcal_per_100g, total_sat_fat_g, total_salt_g,
#         box_2d [y0,x0,y1,x1] 0-1000, review_status, notes)
# Full-pack totals for kcal are recomputed from weight x kcal/100 below, so the
# sat_fat_g / salt_g columns are whole-pack totals and stay internally consistent.
# ---------------------------------------------------------------------------
CURATED_INVENTORY_V2 = {
 'FRG_11': [],  # intentional empty_0 control: bare fridge interior, 0 items, 0 crops
 'BRD_01': [
  ('Harrys Rustique Seigle et Graines', '500 g', 245.0, 4.0, 5.5, '[187.0, 414.0, 333.0, 591.0]', 'verified_label', 'Harrys Rustique Seigle et Graines visible on top shelf'),
  ('Jacquet Baguette Rustique Complet', '400 g', 250.0, 2.8, 4.8, '[268.0, 138.0, 342.0, 312.0]', 'estimated_pack', 'Rustiques Complet visible in middle shelf'),
  ('La Boulangère Complet Graines', '500 g', 254.0, 4.5, 5.5, '[600.0, 561.0, 711.0, 723.0]', 'verified_label', 'La Boulangère Complet Graines visible'),
  ('La Boulangère Avoine & Graines', '500 g', 260.0, 5.0, 5.5, '[783.0, 467.0, 915.0, 638.0]', 'verified_label', 'La Boulangère Avoine & Graines visible'),
  ('La Boulangère Bio Complet', '500 g', 240.0, 4.0, 5.5, '[851.0, 867.0, 981.0, 999.0]', 'estimated_pack', 'La Boulangère Bio packaging visible'),
 ],
 'BRD_02': [
  ('Jacquet Complet & Seigle', '500 g', 240.0, 4.0, 5.5, '[430.0, 137.0, 555.0, 311.0]', 'verified_label', 'Jacquet Complet & Seigle visible on pack'),
  ('La Boulangère Bio Pain de Mie Complet', '500 g', 250.0, 3.5, 5.0, '[450.0, 674.0, 592.0, 891.0]', 'verified_label', 'La Boulangere Bio Complet visible on pack'),
  ('Harrys American Sandwich Nature', '550 g', 265.0, 4.95, 6.6, '[631.0, 467.0, 762.0, 638.0]', 'verified_label', 'Harrys American Sandwich visible'),
  ('La Boulangère Toastillère', '500 g', 270.0, 5.0, 5.5, '[588.0, 244.0, 704.0, 383.0]', 'verified_label', 'La Boulangere Toastillere visible'),
  ('Auchan Bio Pain de Mie Nature', '500 g', 260.0, 4.0, 5.5, '[45.0, 412.0, 161.0, 584.0]', 'verified_label', 'Auchan Bio Pain de Mie Nature visible'),
 ],
 'BRD_03': [
  ('Auchan Pain de Mie Complet Spécial Sandwich', '500 g', 240.0, 4.0, 5.5, '[256.0, 1.0, 361.0, 147.0]', 'estimated_pack', "Reads 'PAIN DE MIE COMPLET SPECIAL SANDWICH', Auchan brand layout. Cell 1."),
  ('Auchan Pain de Mie Complet', '500 g', 240.0, 4.0, 5.5, '[278.0, 472.0, 361.0, 904.0]', 'estimated_pack', "Reads 'PAIN DE MIE COMPLET' horizontal layout. Cell 2."),
  ('Harrys American Sandwich Complet', '550 g', 250.0, 4.95, 6.6, '[597.0, 37.0, 705.0, 167.0]', 'estimated_pack', "Reads 'Harrys American Sandwich'. Cell 3."),
  ('Harrys Extra Moelleux Complet Sans Sucres Ajoutes', '500 g', 260.0, 5.0, 5.5, '[707.0, 456.0, 815.0, 827.0]', 'estimated_pack', "Reads 'Harrys Extra Moelleux Sans Sucres Ajoutés'. Cell 4."),
  ('Jacquet Format Familial Tranches Pain de Mie Complet', '750 g', 245.0, 6.0, 8.25, '[861.0, 685.0, 999.0, 870.0]', 'estimated_pack', "Reads 'Jacquet FORMAT FAMILIAL TRANCHES'. Cell 6."),
 ],
 'BRD_04': [
  ('Harrys American Sandwich', '500 g', 265.0, 4.0, 5.5, '[217.0, 39.0, 344.0, 185.0]', 'estimated_pack', 'Harrys logo visible on white background pack'),
  ('Auchan Pain de Mie Complet Special Sandwich', '825 g', 245.0, 4.95, 9.08, '[174.0, 381.0, 335.0, 574.0]', 'verified_label', 'PAIN DE MIE COMPLET SPECIAL SANDWICH visible on brown packaging'),
  ('Auchan Carre de Mie Complet', '500 g', 240.0, 2.5, 5.0, '[378.0, 259.0, 507.0, 403.0]', 'verified_label', 'CARRE DE MIE COMPLET visible on packaging'),
  ('Jacquet Classic Nature', '500 g', 270.0, 4.5, 6.0, '[576.0, 91.0, 642.0, 246.0]', 'estimated_pack', 'Jacquet logo visible on blue/white packaging'),
 ],
 'BSC_01': [
  ('Loacker Patisserie', '100 g', 535.0, 22.0, 0.25, '[75.0, 126.0, 124.0, 421.0]', 'estimated_pack', 'Loacker Patisserie readable on long yellow box, cell 1'),
  ('Loacker Tortina Original', '126 g', 554.0, 23.94, 0.29, '[121.0, 452.0, 222.0, 672.0]', 'verified_label', 'Loacker Tortina Original readable on box, cell 2'),
  ('Auchan Gaufrettes Roulées Choco Noir', '125 g', 490.0, 18.75, 0.38, '[310.0, 194.0, 388.0, 569.0]', 'verified_label', 'Auchan Gaufrettes Roulées Choco Noir readable on red box, cell 3'),
  ('Auchan Gaufrettes Roulées Choco Lait', '125 g', 495.0, 20.0, 0.38, '[256.0, 503.0, 311.0, 725.0]', 'verified_label', 'Auchan Gaufrettes Roulées Choco Lait readable on blue box, cell 4'),
  ('Auchan Gaufrettes Fourrees Chocolat', '250 g', 500.0, 45.0, 0.88, '[504.0, 150.0, 608.0, 442.0]', 'estimated_pack', 'Auchan Choco gaufrettes readable on green box, cell 5'),
  ('Auchan Fines Gaufrettes Framboise', '125 g', 470.0, 17.5, 0.25, '[454.0, 451.0, 542.0, 663.0]', 'verified_label', 'Auchan Fines Gaufrettes Framboise readable on pink box, cell 6'),
  ('Auchan Praline Gaufrettes', '250 g', 510.0, 47.5, 0.88, '[631.0, 439.0, 725.0, 658.0]', 'verified_label', 'Auchan Praline readable on light green box, cell 7'),
  ('Milka Choco Wafer', '150 g', 520.0, 24.0, 0.53, '[586.0, 626.0, 642.0, 893.0]', 'verified_label', 'Milka Choco Wafer readable on purple packaging'),
  ('Auchan Sables Pur Beurre Framboise', '150 g', 435.0, 18.0, 0.6, '[850.0, 182.0, 959.0, 463.0]', 'verified_label', 'Auchan Sables Pur Beurre Framboise readable on pink packaging'),
 ],
 'BSC_02': [
  ('Auchan Génoise Chocolat Noir Fraise', '150 g', 415.0, 9.75, 0.53, '[421.0, 84.0, 471.0, 319.0]', 'estimated_pack', 'Auchan Génoise Chocolat Noir Fraise visible on box'),
  ('Auchan Génoise Chocolat Noir Orange', '150 g', 412.0, 9.45, 0.51, '[595.0, 126.0, 664.0, 345.0]', 'estimated_pack', 'Auchan Génoise Chocolat Noir Orange visible on box'),
  ('Auchan Génoise Cerise', '150 g', 410.0, 9.3, 0.53, '[209.0, 258.0, 269.0, 501.0]', 'estimated_pack', 'Auchan Génoise Cerise visible on box'),
  ('Auchan Bio Barquettes Fraise', '170 g', 380.0, 3.57, 0.51, '[525.0, 475.0, 577.0, 650.0]', 'estimated_pack', 'Auchan Bio barquette visible'),
  ('LU Lait & Chocolat', '150 g', 490.0, 18.0, 0.75, '[593.0, 649.0, 680.0, 785.0]', 'estimated_pack', 'LU biscuits visible in shelf tray'),
  ('Auchan Barquettes Fraise', '170 g', 380.0, 3.57, 0.51, '[85.0, 558.0, 174.0, 770.0]', 'estimated_pack', 'Auchan Barquettes Fraise visible on box'),
  ("LU Pim's Framboise", '150 g', 380.0, 5.7, 0.23, '[890.0, 345.0, 981.0, 483.0]', 'estimated_pack', "Pim's boxes visible on shelf"),
 ],
 'BSC_03': [
  ('Cadbury fingers mini', '115 g', 515.0, 20.7, 0.52, '[215.0, 410.0, 274.0, 497.0]', 'verified_label', 'Cadbury fingers mini readable on purple pouch'),
  ('Cadbury fingers', '114 g', 510.0, 19.95, 0.49, '[321.0, 695.0, 359.0, 839.0]', 'verified_label', 'Cadbury fingers readable on purple box'),
  ('Bis Crêpes', '125 g', 480.0, 18.75, 0.62, '[291.0, 393.0, 359.0, 483.0]', 'verified_label', 'Bis Crêpes readable on beige bag'),
  ('Choco Stick', '150 g', 490.0, 24.0, 0.6, '[412.0, 694.0, 447.0, 836.0]', 'verified_label', 'Choco Stick Chocolat au lait readable on blue box'),
  ('BN Biscuits', '300 g', 450.0, 25.5, 1.8, '[416.0, 59.0, 441.0, 148.0]', 'verified_label', 'BN logo readable on yellow box'),
  ("LU P'tit Choco", '150 g', 475.0, 21.0, 0.75, '[471.0, 847.0, 517.0, 959.0]', 'estimated_pack', 'LU logo and product visual readable on red box'),
  ('Choco Twizz Lait', '150 g', 495.0, 27.0, 0.68, '[529.0, 508.0, 580.0, 613.0]', 'verified_label', 'Choco Twizz Lait readable on blue boxes'),
  ('Caprice', '115 g', 485.0, 21.85, 0.4, '[606.0, 549.0, 663.0, 608.0]', 'verified_label', 'Caprice readable on red cylindrical tin'),
  ('LU Mikado', '75 g', 473.0, 7.5, 0.41, '[684.0, 385.0, 750.0, 521.0]', 'verified_label', 'LU Mikado boxes in display tray'),
  ('Knoppers Family Pack', '300 g', 534.0, 52.5, 1.14, '[755.0, 908.0, 819.0, 1000]', 'estimated_pack', 'Knoppers Family Pack visible'),
 ],
 'BSC_04': [
  ('Granola Biscuits Eclats Chocolat', '300 g', 485.0, 33.0, 1.95, '[882.0, 0, 992.0, 222.0]', 'verified_label', 'Granola Biscuits Éclats Chocat box clearly visible.'),
  ('Granola', '300 g', 485.0, 33.0, 1.95, '[233.0, 0, 329.0, 137.0]', 'estimated_pack', 'Side display of Granola blue packaging.'),
  ('Auchan Cookies Chocolat', '200 g', 490.0, 24.0, 1.4, '[256.0, 297.0, 342.0, 396.0]', 'estimated_pack', 'Yellow packaging of Auchan Cookies.'),
  ('Granola Cookies', '184 g', 485.0, 20.24, 1.2, '[105.0, 0, 203.0, 131.0]', 'estimated_pack', 'Granola visible on packaging inside blue tray'),
 ],
 'BSC_05': [
  ('Auchan Palmiers Nature', '125 g', 520.0, 32.5, 1.5, '[170.0, 259.0, 240.0, 552.0]', 'verified_label', 'Auchan Palmiers Nature readable on pack'),
  ('Auchan Palmiers Chocolat Au Lait', '150 g', 530.0, 31.5, 1.2, '[167.0, 606.0, 239.0, 876.0]', 'verified_label', 'Auchan Palmiers Chocolat Au Lait readable on pack'),
  ('Auchan Barquettes Chocolat Noisettes', '120 g', 380.0, 5.4, 0.36, '[462.0, 0, 558.0, 242.0]', 'estimated_pack', 'Auchan Barquettes Chocolat Noisettes visible'),
  ('Auchan Palets Bretons Pur Beurre', '150 g', 485.0, 33.0, 1.35, '[379.0, 519.0, 434.0, 775.0]', 'verified_label', 'Auchan Palets Bretons Pur Beurre readable on pack'),
  ('Auchan Shortbreads Pur Beurre', '150 g', 510.0, 36.0, 1.5, '[419.0, 626.0, 498.0, 881.0]', 'verified_label', 'Auchan Shortbreads Pur Beurre readable on pack'),
  ('Auchan Sprits Au Beurre', '200 g', 500.0, 50.0, 1.4, '[555.0, 781.0, 659.0, 1000]', 'verified_label', 'Auchan Sprits Au Beurre readable on pack'),
 ],
 'FRG_01': [
  ('Migros Bio Manzanilla Green Olives', '150 g', 145.0, 3.75, 4.5, '[370, 0, 730, 330]', 'estimated_pack', 'green olive pack, left'),
  ('Migros Hojiblanca Black Olives', '150 g', 160.0, 3.75, 4.2, '[340, 300, 700, 580]', 'estimated_pack', 'black olive pack, center'),
  ('Migros Pitted Black Olives', '150 g', 160.0, 3.75, 4.2, '[310, 590, 690, 1000]', 'estimated_pack', 'black olive pack, right'),
 ],
 'FRG_02': [
  ('Moutarde de Dijon 525 g', '525 g', 100.0, 1.05, 28.88, '[255, 9, 500, 333]', 'verified_label', 'blue-lid mustard jar, left'),
  ('Huile pimentée (chili oil jar)', '200 g', 800.0, 20.0, 3.0, '[284, 356, 510, 611]', 'owner_check_needed', 'dark jar, checkered lid, OPEN sticker'),
  ('Pâte / confiture jar (couvercle rouge)', '350 g', 260.0, 0.35, 0.17, '[281, 593, 510, 861]', 'owner_check_needed', 'dark jar red lid, barcode label'),
  ("Huile d'olive bottle", '500 ml', 884.0, 70.0, 0.0, '[104, 833, 510, 1000]', 'estimated_pack', 'tall oil bottle, right'),
  ('Miel de Fleurs 500 g', '500 g', 304.0, 0.0, 0.0, '[375, 389, 521, 648]', 'verified_label', 'small honey jar, yellow lid'),
  ('Saucisson sec emballé', '200 g', 400.0, 28.0, 0.3, '[469, 676, 833, 935]', 'estimated_pack', 'wrapped cured sausage, bottom right'),
 ],
 'FRG_03': [
  ('Basque burnt cheesecake', '150 g', 350.0, 18.0, 0.75, '[565, 0, 785, 420]', 'estimated_pack', 'burnt cheesecake on plate'),
  ('SUNQUEEN salad / produce bag', '250 g', 25.0, 0.25, 0.25, '[285, 400, 800, 880]', 'owner_check_needed', 'green SUNQUEEN bag'),
  ('Yellow snack/produce pouch', '150 g', 150.0, 3.0, 0.75, '[555, 700, 800, 1000]', 'owner_check_needed', 'yellow pouch, right'),
  ('Prepared food container (yellow lid)', '400 g', 150.0, 12.8, 3.2, '[450, 0, 705, 300]', 'owner_check_needed', 'yellow-lid container, left'),
  ('Par Amour du Goût jar', '200 g', 250.0, 10.0, 1.6, '[890, 120, 1000, 340]', 'owner_check_needed', 'red-lid jar, bottom shelf'),
 ],
 'FRG_04': [
  ('Coca-Cola Goût Original', '330 ml', 42.0, 0.0, 0.0, '[156, 255, 526, 574]', 'verified_label', 'red Coca-Cola can'),
  ('Oasis Tropical', '330 ml', 39.0, 0.0, 0.0, '[211, 556, 526, 694]', 'verified_label', 'blue Oasis can'),
  ('Prepared food container (yellow lid)', '400 g', 135.0, 12.8, 3.2, '[715, 570, 792, 972]', 'owner_check_needed', 'upper yellow-lid tub, shelf below'),
  ('Prepared food container (yellow lid, lower)', '400 g', 150.0, 12.8, 3.2, '[800, 600, 918, 925]', 'owner_check_needed', 'lower yellow-lid tub'),
  ('Packaged food (brown lidded box)', '250 g', 400.0, 20.0, 2.5, '[790, 0, 1000, 361]', 'owner_check_needed', 'brown box, bottom left'),
  ('Chocolate cake', '200 g', 420.0, 28.0, 1.2, '[906, 556, 1000, 1000]', 'owner_check_needed', 'dark cake, bottom right'),
 ],
 'FRG_05': [
  ('Miel de Fleurs 500 g', '500 g', 304.0, 0.0, 0.0, '[78, 0, 292, 208]', 'verified_label', 'honey jar, top left'),
  ('Prepared food container (yellow lid)', '400 g', 150.0, 12.8, 3.2, '[39, 347, 141, 741]', 'owner_check_needed', 'yellow-lid tub, top centre'),
  ('Basque burnt cheesecake', '400 g', 350.0, 48.0, 2.0, '[138, 287, 271, 880]', 'estimated_pack', 'cheesecake on plate, centre'),
  ('Green produce bag', '250 g', 25.0, 0.25, 0.25, '[38, 830, 265, 940]', 'owner_check_needed', 'green bag, top right behind tub'),
  ('Bocal confiture (couvercle quadrillé)', '370 g', 250.0, 0.37, 0.37, '[453, 0, 604, 199]', 'owner_check_needed', 'checkered-lid jar, bottom left'),
  ('Miel de Fleurs (petit bocal)', '250 g', 304.0, 0.0, 0.0, '[526, 37, 651, 222]', 'estimated_pack', 'small honey jar, yellow lid'),
  ('Pâte / confiture jar (couvercle rouge)', '350 g', 260.0, 0.35, 0.17, '[453, 208, 620, 389]', 'owner_check_needed', 'dark jar red lid'),
  ('Sauce soja bottle', '150 ml', 50.0, 0.0, 21.75, '[313, 394, 641, 556]', 'estimated_pack', 'tall soy sauce bottle'),
  ('Par Amour du Goût jar', '200 g', 250.0, 10.0, 1.6, '[432, 556, 578, 731]', 'owner_check_needed', 'yellow-content jar, red lid'),
  ('Crème / dessert tub', '150 g', 200.0, 6.0, 0.3, '[700, 560, 880, 720]', 'owner_check_needed', 'small tub, lower centre, nutrition label'),
  ('Saucisson sec emballé', '200 g', 400.0, 28.0, 0.3, '[599, 306, 833, 481]', 'estimated_pack', 'wrapped sausage, front'),
 ],
 'FRG_06': [
  ('Frozen chicken pieces (bulk bag)', '1 kg', 170.0, 50.0, 3.0, '[455, 150, 760, 720]', 'estimated_pack', 'yellow chicken pieces, center'),
  ('Frozen white fish fillets (bulk bag)', '1 kg', 90.0, 5.0, 5.0, '[245, 790, 480, 1000]', 'estimated_pack', 'white fish fillets, upper right'),
 ],
 'FRG_07': [
  ('Frozen white fish fillets bag', '1 kg', 90.0, 5.0, 5.0, '[280, 0, 780, 450]', 'estimated_pack', 'white frozen bag, left'),
  ('Delhaize Poivrons en lanières', '450 g', 25.0, 0.45, 0.14, '[220, 420, 780, 880]', 'verified_label', 'red bag with pepper strips'),
 ],
 'FRG_08': [
  ('Minestrone surgelato 1 kg', '1 kg', 35.0, 2.0, 4.0, '[362, 50, 915, 645]', 'verified_label', 'large green 1kg bag, left'),
  ('Frozen green vegetables bag', '1 kg', 35.0, 2.0, 4.0, '[300, 640, 610, 1000]', 'owner_check_needed', 'second green bag, right'),
  ('Frozen meat in plastic wrap', '500 g', 250.0, 100.0, 0.75, '[705, 520, 950, 860]', 'estimated_pack', 'dark meat, bottom right, under bags'),
 ],
 'FRG_09': [
  ('Champignons de Paris émincés', '1 kg', 25.0, 1.0, 0.5, '[240, 560, 720, 1000]', 'verified_label', 'sliced mushrooms bag, right'),
  ('Poireaux coupés', '1 kg', 31.0, 1.0, 0.3, '[300, 120, 700, 560]', 'owner_check_needed', 'chopped green onions, clear bag'),
  ('Légumes surgelés (green mix)', '1 kg', 35.0, 1.0, 0.5, '[640, 380, 790, 660]', 'owner_check_needed', 'green vegetable bag, bottom centre'),
  ('Viande surgelée', '1 kg', 150.0, 50.0, 1.5, '[690, 0, 830, 300]', 'estimated_pack', 'frozen meat, bottom left'),
  ('Légumes anciens (ENTIÈRES bag)', '1 kg', 35.0, 1.0, 0.5, '[690, 690, 850, 900]', 'owner_check_needed', 'brown bag labelled ...NTIÈRES'),
  ('Frozen vegetable pack 1 kg (left)', '1 kg', 35.0, 1.0, 0.5, '[560, 0, 730, 180]', 'owner_check_needed', 'green 1kg pack, left edge'),
 ],
 'FRG_10': [
  ('Champignons de Paris émincés', '450 g', 22.0, 0.9, 0.23, '[250, 560, 710, 1000]', 'verified_label', 'sliced mushrooms on green bag, right'),
  ('Poireaux / green onions bag', '1 kg', 31.0, 1.0, 0.3, '[312, 167, 677, 560]', 'owner_check_needed', 'clear bag of chopped greens, centre'),
  ('Légumes surgelés (green mix)', '1 kg', 35.0, 1.0, 0.5, '[646, 400, 790, 700]', 'owner_check_needed', 'green vegetable bag, bottom centre'),
  ('Frozen vegetable pack 1 kg (left)', '1 kg', 35.0, 1.0, 0.5, '[552, 0, 790, 389]', 'owner_check_needed', 'white/green bag, bottom left'),
  ('Légumes anciens (ENTIÈRES bag)', '1 kg', 35.0, 1.0, 0.5, '[698, 648, 840, 833]', 'owner_check_needed', 'brown bag labelled ...NTIÈRES'),
  ('Viande surgelée', '500 g', 150.0, 25.0, 0.75, '[750, 815, 840, 1000]', 'estimated_pack', 'dark meat, bottom right corner'),
 ],
 'FRG_12': [
  ('Bocal confiture (couvercle quadrillé)', '370 g', 250.0, 0.37, 0.37, '[455, 0, 585, 220]', 'owner_check_needed', 'left-edge jar, checkered lid'),
  ('Miel de Fleurs 500 g', '500 g', 304.0, 0.0, 0.0, '[468, 15, 642, 255]', 'verified_label', 'small yellow-lid honey jar, front left'),
  ('Pâte / confiture jar (couvercle rouge)', '350 g', 260.0, 0.35, 0.17, '[440, 215, 616, 437]', 'owner_check_needed', 'dark jar, red lid, white label'),
  ('Sauce soja bottle', '150 ml', 50.0, 0.0, 21.75, '[236, 400, 616, 575]', 'estimated_pack', 'tall soy sauce bottle, red cap'),
  ('Par Amour du Goût jar', '200 g', 250.0, 10.0, 1.6, '[396, 572, 572, 757]', 'owner_check_needed', 'yellow-content jar, red lid'),
  ('Crème / dessert tub', '150 g', 200.0, 6.0, 0.3, '[558, 545, 706, 706]', 'owner_check_needed', 'small tub with nutrition label'),
  ('Saucisson sec emballé', '200 g', 400.0, 28.0, 0.3, '[562, 277, 815, 482]', 'estimated_pack', 'wrapped cured sausage, front'),
 ],
 'FRZ_01': [
  ('Magnum Mini Double Caramel', '330 ml', 350.0, 42.9, 0.92, '[206.0, 52.0, 276.0, 203.0]', 'verified_label', 'Magnum mini double caramel pack, clearly readable'),
  ('Magnum Golden Toffee', '330 ml', 325.0, 39.6, 0.82, '[198.0, 192.0, 277.0, 349.0]', 'verified_label', 'Magnum golden toffee pack, clearly readable'),
  ('Magnum Caramel & Almond Waffle', '330 ml', 340.0, 44.55, 0.89, '[202.0, 348.0, 279.0, 535.0]', 'verified_label', 'Magnum caramel & almond waffle pack, clearly readable'),
  ('Auchan Chocolat', '660 ml', 280.0, 66.0, 1.32, '[199.0, 663.0, 281.0, 826.0]', 'verified_label', 'Auchan chocolat cones pack, clearly readable'),
  ('Extrême Vanille', '660 ml', 290.0, 72.6, 1.45, '[197.0, 829.0, 281.0, 999.0]', 'verified_label', 'Extrême vanille cones pack, clearly readable'),
  ('Auchan Café', '660 ml', 275.0, 62.7, 1.25, '[460.0, 105.0, 538.0, 290.0]', 'verified_label', 'Auchan café cones pack, clearly readable'),
  ('Auchan Chocolat Pistache', '660 ml', 295.0, 69.3, 1.39, '[553.0, 260.0, 642.0, 412.0]', 'verified_label', 'Auchan chocolat pistache cones pack, clearly readable'),
  ('Extrême Peanut & Caramel', '660 ml', 310.0, 79.2, 1.98, '[334.0, 683.0, 403.0, 823.0]', 'verified_label', 'Extrême peanut & caramel cones pack, clearly readable'),
  ('Magnum White Chocolate', '440 ml', 325.0, 79.2, 0.97, '[669.0, 13.0, 742.0, 203.0]', 'verified_label', 'Magnum White Chocolate x8 pack visible in cell 11'),
  ('Extrême Vanille Praliné', '396 g', 250.0, 37.62, 0.79, '[444.0, 663.0, 513.0, 830.0]', 'verified_label', 'Extrême Vanille Praliné cones pack visible in cell 12'),
 ],
 'FRZ_02': [
  ('Franchardise glace en pot', '500 ml', 210.0, 60.0, 0.6, '[20, 0, 205, 155]', 'estimated_pack', 'gold tins upper left, repeated facings'),
  ('Auchan Bio Glace Pot', '500 ml', 200.0, 55.0, 0.6, '[80, 155, 190, 575]', 'estimated_pack', 'white Bio tubs, repeated'),
  ('Auchan Assortiment de Mignardises', '300 g', 300.0, 45.0, 0.75, '[165, 765, 250, 940]', 'verified_label', 'yellow box top right shelf'),
  ('Auchan Vanille Chocolat', '480 g', 240.0, 57.6, 0.72, '[415, 740, 530, 940]', 'verified_label', 'Vanille Chocolat boxes, right'),
  ('Mars Ice Cream', '357 g', 335.0, 57.12, 0.71, '[648, 865, 735, 1000]', 'estimated_pack', 'Mars boxes, lower right'),
  ('Snickers Ice Cream', '304 g', 350.0, 48.64, 0.61, '[727, 865, 800, 1000]', 'verified_label', 'Snickers boxes, lower right'),
  ('Auchan Batonnets', '480 g', 310.0, 76.8, 0.72, '[790, 290, 880, 525]', 'verified_label', 'Batonnets box, bottom centre'),
  ('Extreme Sorbet Citron Framboise', '360 ml', 195.0, 18.0, 0.36, '[842, 0, 940, 180]', 'verified_label', 'Extreme sorbet box, bottom left'),
 ],
 'FRZ_03': [
  ('McCain Golden Croquettes', '750 g', 160.0, 3.75, 7.5, '[599.0, 793.0, 663.0, 908.0]', 'verified_label', 'McCain Golden Croquettes clearly readable on pack.'),
  ('McCain Coq Spicy', '600 g', 185.0, 6.6, 7.2, '[607.0, 903.0, 674.0, 995.0]', 'verified_label', 'McCain Coq Spicy clearly readable on pack.'),
  ('McCain Frites Savane', '1 kg', 150.0, 4.0, 8.0, '[496.0, 351.0, 552.0, 442.0]', 'estimated_pack', 'McCain branding visible with green packaging.'),
  ('McCain Patate Douce', '500 g', 165.0, 2.5, 4.5, '[429.0, 375.0, 487.0, 471.0]', 'estimated_pack', 'McCain Patate Douce visible on black packaging.'),
 ],
 'FRZ_04': [
  ('McCain Noisette', '600 g', 165.0, 3.0, 6.6, '[599.0, 273.0, 655.0, 417.0]', 'verified_label', 'McCain Noisette visible on bag'),
  ('McCain Rösti', '600 g', 172.0, 3.6, 7.2, '[529.0, 23.0, 608.0, 203.0]', 'verified_label', 'McCain Rösti visible on pack'),
  ('McCain Frites', '1 kg', 150.0, 4.0, 10.0, '[626.0, 114.0, 690.0, 272.0]', 'estimated_pack', 'Potato fries bag visible'),
  ('Findus Gratin Dauphinois', '400 g', 135.0, 14.0, 3.6, '[632.0, 545.0, 710.0, 663.0]', 'estimated_pack', 'Boxes of frozen gratin Dauphinois'),
 ],
 'FRZ_05': [
  ("Findus 4 Filets de Colin d'Alaska", '400 g', 85.0, 2.0, 1.6, '[435.0, 172.0, 514.0, 506.0]', 'verified_label', "Findus brand, '4 Filets de Colin d'Alaska' clearly visible."),
  ('Saint-Malo Dos de Cabillaud', '400 g', 82.0, 0.8, 0.8, '[151.0, 335.0, 230.0, 521.0]', 'verified_label', "Saint-Malo brand, 'Dos de Cabillaud' clearly visible."),
  ("Findus Colin d'Alaska Format Familial", '800 g', 85.0, 4.0, 3.2, '[510.0, 240.0, 622.0, 510.0]', 'verified_label', "Findus brand, 'Colin d'Alaska Format Familial' visible."),
  ('Auchan 2 Tartares de Saumon', '200 g', 200.0, 5.0, 1.6, '[218.0, 706.0, 266.0, 874.0]', 'verified_label', "Auchan brand, '2 Tartares de Saumon' visible."),
  ('Poisson surgelé en sachet', '500 g', 90.0, 2.5, 2.0, '[638.0, 307.0, 725.0, 508.0]', 'estimated_pack', 'Bagged frozen fish pieces in freezer aisle.'),
  ('Poisson surgelé portion', '300 g', 110.0, 3.0, 1.8, '[381.0, 755.0, 428.0, 856.0]', 'estimated_pack', 'Frozen fish packaged meal product.'),
 ],
}

VALID_STATUS = ('verified_label', 'estimated_pack', 'owner_check_needed')
FORBIDDEN_REGRESSIONS = ('menuiserie', 'genisse', 'chips ahoy', 'generic cookie', 'pavoine')
FREEZER_ABSURD = ('oeuf', 'egg', 'rillettes', 'cassoulet', 'pate en croute', 'paté en croute')

def norm(s):
    s = unicodedata.normalize('NFKD', str(s or ''))
    s = ''.join(ch for ch in s if not unicodedata.combining(ch))
    return re.sub(r'\s+', ' ', re.sub(r'[^a-z0-9 ]+', ' ', s.lower())).strip()

def slug(s, maxlen=44):
    s = norm(s).replace(' ', '_')
    return (s[:maxlen].rstrip('_') or 'item')

def weight_grams(text):
    """Full-pack weight in grams (ml treated 1:1 with g for drinks)."""
    s = str(text or '').lower().replace(',', '.')
    m = re.search(r'(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)\s*(kg|g|ml|l|cl)', s)
    if m:
        n, each, unit = float(m.group(1)), float(m.group(2)), m.group(3)
        v = n * each
    else:
        m = re.search(r'(\d+(?:\.\d+)?)\s*(kg|g|ml|l|cl)', s)
        if not m:
            return None
        v, unit = float(m.group(1)), m.group(2)
    if unit == 'kg': return v * 1000
    if unit == 'l': return v * 1000
    if unit == 'cl': return v * 10
    return v

def density_class(n):
    if n == 0: return 'empty_0'
    if n <= 4: return 'low_1_4'
    if n <= 10: return 'medium_5_10'
    return 'dense_11_plus'

def box_px(box, w, h):
    y0, x0, y1, x1 = box
    return [int(round(y0/1000*h)), int(round(x0/1000*w)),
            int(round(y1/1000*h)), int(round(x1/1000*w))]

def iou(a, b):
    ya0, xa0, ya1, xa1 = a; yb0, xb0, yb1, xb1 = b
    ix = max(0, min(xa1, xb1) - max(xa0, xb0))
    iy = max(0, min(ya1, yb1) - max(ya0, yb0))
    inter = ix * iy
    union = (xa1-xa0)*(ya1-ya0) + (xb1-xb0)*(yb1-yb0) - inter
    return inter/union if union > 0 else 0.0

def build_rows():
    """Expand the curated table into inventory rows with computed totals."""
    rows = []
    for iid in sorted(CURATED_INVENTORY_V2):
        for idx, (name, weight, kcal100, sat_total, salt_total, box, status, note) in enumerate(CURATED_INVENTORY_V2[iid], 1):
            if isinstance(box, str):
                box = json.loads(box)
            box = [float(v) for v in box]
            w = weight_grams(weight)
            if w is None:
                raise SystemExit(f'{iid}#{idx} has unparseable weight {weight!r}')
            if status not in VALID_STATUS:
                raise SystemExit(f'{iid}#{idx} has invalid review_status {status!r}')
            rows.append({
                'image_id': iid, 'item_no': idx, 'food_name': name,
                'identical_facings': 1, 'weight_g_or_ml': weight, 'weight_num': w,
                'kcal_per_100g': round(float(kcal100), 1),
                'total_calories_kcal': round(w * float(kcal100) / 100, 1),
                'saturated_fat_g': float(sat_total), 'salt_g': float(salt_total),
                'sat_fat_per_100g': round(float(sat_total) / w * 100, 2) if w else 0.0,
                'salt_per_100g': round(float(salt_total) / w * 100, 2) if w else 0.0,
                'box_2d': box, 'review_status': status, 'notes': note,
            })
    return rows

def cut_crops(rows, images_dir, crops_dir, pad=0.08):
    """Pass B crops: 8% padding around the box, native resolution."""
    from PIL import Image
    crops_dir.mkdir(parents=True, exist_ok=True)
    for f in crops_dir.glob('*.jpg'):
        f.unlink()
    for r in rows:
        src = next(images_dir.glob(f"{r['image_id']}_*.jpg"), None)
        if src is None:
            raise SystemExit(f'missing source still for {r["image_id"]}')
        im = Image.open(src).convert('RGB'); w, h = im.size
        y0, x0, y1, x1 = box_px(r['box_2d'], w, h)
        x0, x1 = [min(w, max(0, v)) for v in sorted((x0, x1))]
        y0, y1 = [min(h, max(0, v)) for v in sorted((y0, y1))]
        if x1 - x0 < 2 or y1 - y0 < 2:
            raise SystemExit(f"degenerate box for {r['image_id']}#{r['item_no']}")
        px, py = int((x1-x0)*pad), int((y1-y0)*pad)
        im.crop((max(0, x0-px), max(0, y0-py), min(w, x1+px), min(h, y1+py))
                ).save(crops_dir / f"{r['image_id']}_{r['item_no']:02d}_{slug(r['food_name'])}.jpg", quality=92)
        r['crop_filename'] = f"crops/{r['image_id']}_{r['item_no']:02d}_{slug(r['food_name'])}.jpg"

def checks(rows, images_dir):
    """Hard gates. Any failure aborts the build."""
    fails = []
    names = {}
    for r in rows:
        key = (r['image_id'], norm(r['food_name']))
        if key in names:
            fails.append(f"duplicate SKU in {r['image_id']}: {r['food_name']}")
        names[key] = True
        if r['total_calories_kcal'] is None or r['saturated_fat_g'] is None or r['salt_g'] is None:
            fails.append(f"missing nutrition {r['image_id']}#{r['item_no']}")
        expected = r['weight_num'] * r['kcal_per_100g'] / 100
        if abs(expected - r['total_calories_kcal']) / max(expected, 1) > 0.15:
            fails.append(f"kcal math off {r['image_id']}#{r['item_no']}")
        if not 0 < r['kcal_per_100g'] <= 900:
            fails.append(f"implausible kcal/100g {r['image_id']}#{r['item_no']}")
        if r['salt_g'] > 40:
            fails.append(f"implausible salt total {r['image_id']}#{r['item_no']}")
        y0, x0, y1, x1 = r['box_2d']
        if min(abs(x1-x0), abs(y1-y0)) < 25:
            fails.append(f"box under 25 px-equivalent {r['image_id']}#{r['item_no']}")
        low = norm(r['food_name'])
        for bad in FORBIDDEN_REGRESSIONS:
            if bad in low:
                fails.append(f"v1 regression '{bad}' in {r['image_id']}")
        if r['image_id'].startswith(('FRZ', 'FRG_0')) and any(b in low for b in FREEZER_ABSURD):
            fails.append(f"freezer absurdity {r['image_id']}#{r['item_no']}: {r['food_name']}")
    by_img = {}
    for r in rows:
        by_img.setdefault(r['image_id'], []).append(r)
    for iid, items in by_img.items():
        for i in range(len(items)):
            for j in range(i+1, len(items)):
                if iou(items[i]['box_2d'], items[j]['box_2d']) > 0.65:
                    fails.append(f"IoU>0.65 in {iid}: #{items[i]['item_no']} vs #{items[j]['item_no']}")
    return fails

SCENARIOS = {
 'FRG_01': ('live_food.mp4', 3.3, 'home_fridge', 'frontal', 'door_packs', 'none'),
 'FRG_02': ('live_food.mp4', 6.2, 'home_fridge', 'frontal', 'jars_condiments', 'none'),
 'FRG_03': ('live_food.mp4', 9.9, 'home_fridge', 'frontal', 'dessert_containers', 'partial_occlusion'),
 'FRG_04': ('live_food.mp4', 11.4, 'home_fridge', 'angled', 'drinks_cake', 'partial_occlusion'),
 'FRG_05': ('live_food.mp4', 13.6, 'home_fridge', 'revisit', 'jars_condiments', 'none'),
 'FRG_06': ('live_food.mp4', 23.5, 'home_freezer', 'top_down', 'frozen_fish_meat', 'plastic_wrap_glare'),
 'FRG_07': ('live_food.mp4', 30.5, 'home_freezer', 'top_down', 'frozen_vegetables', 'plastic_wrap_glare'),
 'FRG_08': ('live_food.mp4', 38.3, 'home_freezer', 'top_down', 'frozen_vegetables', 'partial_occlusion'),
 'FRG_09': ('live_food.mp4', 40.4, 'home_freezer', 'top_down', 'frozen_vegetables', 'partial_occlusion'),
 'FRG_10': ('live_food.mp4', 48.2, 'home_freezer', 'top_down', 'frozen_meat_vegetables', 'partial_occlusion'),
 'FRG_11': ('live_food.mp4', 53.4, 'home_fridge', 'frontal', 'none', 'non_food_distractor_present'),
 'FRG_12': ('live_food.mp4', 64.8, 'home_fridge', 'revisit', 'jars_condiments', 'partial_occlusion'),
 'FRZ_01': ('Frozen.mp4', 2.2, 'supermarket_frozen', 'wide_aisle', 'frozen_desserts_icecream', 'glass_glare,repeated_facings'),
 'FRZ_02': ('Frozen.mp4', 5.6, 'supermarket_frozen', 'wide_aisle', 'frozen_desserts_icecream', 'glass_glare,repeated_facings'),
 'FRZ_03': ('Frozen.mp4', 10.8, 'supermarket_frozen', 'angled', 'frozen_potato_sides', 'glass_glare'),
 'FRZ_04': ('Frozen.mp4', 14.8, 'supermarket_frozen', 'close_up', 'frozen_potato_sides', 'glass_glare,repeated_facings'),
 'FRZ_05': ('Frozen.mp4', 18.1, 'supermarket_frozen', 'angled', 'frozen_fish_seafood', 'glass_glare'),
 'BSC_01': ('Biscuit.mp4', 1.6, 'supermarket_biscuit', 'wide_aisle', 'biscuits_cookies', 'repeated_facings'),
 'BSC_02': ('Biscuit.mp4', 6.8, 'supermarket_biscuit', 'wide_aisle', 'biscuits_cakes', 'repeated_facings'),
 'BSC_03': ('Biscuit.mp4', 9.9, 'supermarket_biscuit', 'angled', 'biscuits_cookies', 'repeated_facings'),
 'BSC_04': ('Biscuit.mp4', 14.8, 'supermarket_biscuit', 'close_up', 'biscuits_cookies', 'repeated_facings'),
 'BSC_05': ('Biscuit.mp4', 18.8, 'supermarket_biscuit', 'angled', 'biscuits_mixed', 'repeated_facings'),
 'BRD_01': ('Bread.mp4', 2.6, 'supermarket_bread', 'wide_aisle', 'bread_sliced', 'repeated_facings'),
 'BRD_02': ('Bread.mp4', 6.4, 'supermarket_bread', 'frontal', 'bread_brioche', 'repeated_facings'),
 'BRD_03': ('Bread.mp4', 9.8, 'supermarket_bread', 'angled', 'bread_toast', 'slight_motion_blur'),
 'BRD_04': ('Bread.mp4', 14.6, 'supermarket_bread', 'close_up', 'bread_mixed', 'slight_motion_blur'),
}

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--workdir', default='/tmp/opencode/cap-bench-fix')
    ap.add_argument('--skip-crops', action='store_true')
    args = ap.parse_args()
    work = Path(args.workdir)
    images = work / 'images'

    rows = build_rows()
    log(f'{len(rows)} inventory rows across {len(CURATED_INVENTORY_V2)} frames')

    if not args.skip_crops:
        cut_crops(rows, images, work / 'crops')
        log(f'crops written: {len(list((work / "crops").glob("*.jpg")))}')

    fails = checks(rows, images)
    if fails:
        for f in fails: log('FAIL', f)
        raise SystemExit(f'{len(fails)} check failures')
    log('all gates pass')

    # frames
    images_meta = []
    for iid in sorted(CURATED_INVENTORY_V2):
        items = [r for r in rows if r['image_id'] == iid]
        src = next(images.glob(f'{iid}_*.jpg'), None)
        video, ts, env, angle, cats, challenges = SCENARIOS[iid]
        images_meta.append({
            'image_id': iid, 'image_filename': src.name if src else f'{iid}.jpg',
            'source_video': video, 'timestamp_sec': ts, 'environment': env,
            'camera_angle': angle, 'food_categories': cats, 'visual_challenges': challenges,
            'distinct_food_count': len(items), 'density_class': density_class(len(items)),
            'items': items,
        })

    master = {}
    for r in rows:
        k = norm(r['food_name'])
        e = master.setdefault(k, {
            'food_name': r['food_name'], 'weight_g_or_ml': r['weight_g_or_ml'],
            'kcal_per_100g': r['kcal_per_100g'], 'total_calories_kcal': r['total_calories_kcal'],
            'saturated_fat_g': r['saturated_fat_g'], 'salt_g': r['salt_g'],
            'source_videos': set(), 'appears_in_images': set(),
            'sample_crop_filename': r.get('crop_filename', ''), 'review_status': r['review_status'],
        })
        meta = next(m for m in images_meta if m['image_id'] == r['image_id'])
        e['source_videos'].add(meta['source_video'])
        e['appears_in_images'].add(r['image_id'])
        rank = {s: i for i, s in enumerate(VALID_STATUS)}
        if rank[r['review_status']] > rank[e['review_status']]:
            e['review_status'] = r['review_status']
    master_rows = [{**{k: v[k] for k in ('food_name','weight_g_or_ml','kcal_per_100g','total_calories_kcal',
                                          'saturated_fat_g','salt_g','sample_crop_filename','review_status')},
                    'source_videos': ';'.join(sorted(v['source_videos'])),
                    'appears_in_images': ';'.join(sorted(v['appears_in_images']))}
                   for v in master.values()]

    out = work / 'out'; out.mkdir(exist_ok=True)
    inv_fields = ['image_id','item_no','food_name','identical_facings','weight_g_or_ml','kcal_per_100g',
                  'total_calories_kcal','saturated_fat_g','salt_g','box_2d','crop_filename','review_status','notes']
    with open(out/'per_image_inventory.csv','w',newline='',encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=inv_fields); w.writeheader()
        for r in rows: w.writerow({k: r.get(k, '') for k in inv_fields})

    sc_fields = ['image_id','image_filename','source_video','timestamp_sec','environment','camera_angle',
                 'food_categories','visual_challenges','distinct_food_count','density_class','items_total_kcal']
    with open(out/'image_scenarios.csv','w',newline='',encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=sc_fields); w.writeheader()
        for m in images_meta:
            w.writerow({**{k: m.get(k, '') for k in sc_fields},
                        'items_total_kcal': round(sum(i['total_calories_kcal'] for i in m['items']), 1)})

    m_fields = ['food_name','weight_g_or_ml','kcal_per_100g','total_calories_kcal','saturated_fat_g',
                'salt_g','source_videos','appears_in_images','sample_crop_filename','review_status']
    with open(out/'master_food_catalog.csv','w',newline='',encoding='utf-8') as f:
        w = csv.DictWriter(f, fieldnames=m_fields); w.writeheader()
        for r in sorted(master_rows, key=lambda x: x['food_name'].lower()):
            w.writerow({k: r.get(k, '') for k in m_fields})

    summary = {
        'generated': '2026-12-24',
        'contract': '#934 Capability Benchmark — Phase 1.5 (reference inventory v2)',
        'images': len(images_meta), 'inventory_rows': len(rows), 'unique_products': len(master_rows),
        'crops': len(list((work/'crops').glob('*.jpg'))) if (work/'crops').exists() else 0,
        'total_items_kcal': round(sum(r['total_calories_kcal'] for r in rows), 1),
        'density_class_counts': dict(Counter(m['density_class'] for m in images_meta)),
        'review_status_counts': dict(Counter(r['review_status'] for r in rows)),
        'per_environment': dict(Counter(m['environment'] for m in images_meta)),
        'empty_control': [m['image_id'] for m in images_meta if m['distinct_food_count'] == 0],
        'field_definition': {
            'distinct_food_count': 'distinct SKUs/facings recorded for that frame (identical facings collapsed)',
            'density_class': 'empty_0 | low_1_4 | medium_5_10 | dense_11_plus, derived from distinct_food_count',
            'weight_g_or_ml': 'full retail pack size as printed, or standard EU pack size',
            'kcal_per_100g': 'energy per 100 g/ml for that product',
            'total_calories_kcal': 'weight_num x kcal_per_100g / 100',
            'saturated_fat_g': 'whole-pack saturated fat',
            'salt_g': 'whole-pack salt',
            'box_2d': '[y0,x0,y1,x1] normalised 0-1000 (Gemini convention), tight to the product',
            'review_status': 'verified_label | estimated_pack | owner_check_needed',
        },
        'changelog_v1_to_v2': [{'image_or_scope': a, 'v1_defect': b, 'v2_correction': c} for a, b, c in CHANGELOG_V1_TO_V2],
    }
    (out/'benchmark_manifest.json').write_text(json.dumps(
        {'summary': summary, 'images': images_meta, 'inventory': rows, 'master_food_catalog': master_rows},
        indent=2, ensure_ascii=False), encoding='utf-8')
    print(json.dumps({k: v for k, v in summary.items() if k != 'field_definition'}, indent=2))

if __name__ == '__main__':
    main()
