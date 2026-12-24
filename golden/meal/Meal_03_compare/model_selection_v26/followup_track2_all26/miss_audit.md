# Track 2 Miss Audit (all 184 GT items, 26 frames)

Classification per missed GT item: `correct-but-alias-too-strict`, `too generic`, `wrong`, `unreadable crop`.

## gemini-3.5-flash-lite — 95 missed GT items (recall 0.549 → alias-fixed 0.563)

| Frame | # | GT name | Model output | Class |
|---|---:|---|---|---|
| BRD_01 | 2 | Jacquet Pain de Mie Rustique Complet | r1: Harry's American Sandwich Rustique \| r2: Harrys American Sandwich Rustique | wrong |
| BRD_01 | 4 | La Boulangère Avoine & Graines | r1: La Boulangère Seigle Graines \| r2: La Boulangere Seigle Graines | wrong |
| BRD_01 | 7 | Unidentified burger buns pack | r1: <none> \| r2: <none> | unreadable crop |
| BRD_01 | 8 | Unidentified clear-wrapped loaf | r1: <none> \| r2: <none> | unreadable crop |
| BRD_02 | 2 | Harrys Extra Moelleux Complet | r1: La Boulangere Bio Complet Sans Sucres Ajoutes sliced bread \| r2: La Boulangere Bio Pain de Mie Complet Sans Sucres Ajoutes [hit] | wrong |
| BRD_02 | 5 | Auchan Bio Pain de Mie Nature | r1: Bio Special Sandwich Nature sliced bread \| r2: Bio Special Sandwich Nature sliced bread | too generic |
| BRD_02 | 6 | Unidentified green bag | r1: Sliced sandwich bread \| r2: Sliced bread | unreadable crop |
| BRD_02 | 7 | Unidentified top-shelf yellow pack | r1: Assorted sliced bread loaves \| r2: Jacquet and Bio sliced breads | unreadable crop |
| BRD_03 | 6 | Unidentified clear bread pack | r1: Pain de mie complet \| r2: Pain de Mie Sliced Bread | unreadable crop |
| BRD_04 | 6 | Unidentified small brioche packs | r1: Jacquet sliced bread \| r2: Jacquet sliced bread | unreadable crop |
| BSC_01 | 10 | Unidentified Choco packs | r1: Auchan Fines Gaufrettes Framboise \| r2: Auchan Fines Gaufrettes Framboise | unreadable crop |
| BSC_02 | 5 | LU Lait & Chocolat | r1: Lu LULU Ourson Biscuits \| r2: Lu LULU L'Ourson biscuit | too generic |
| BSC_03 | 6 | LU P'tit Choco | r1: LU Petit Coeur \| r2: LU Petit Ourson Biscuits | too generic |
| BSC_03 | 10 | Knoppers Family Pack | r1: Knop Family Pack \| r2: Knop Family Pack | wrong |
| BSC_03 | 11 | Unidentified purple chips packs | r1: Giants cereal box \| r2: Snack Box | unreadable crop |
| BSC_03 | 12 | Unidentified cookie chips pack | r1: book or manual \| r2: Packaged Product | unreadable crop |
| BSC_04 | 3 | Auchan Cookies Chocolat | r1: Yellow packaged food boxes \| r2: <none> | too generic |
| BSC_04 | 5 | Unidentified yellow cookie boxes | r1: Packaged food items on shelf \| r2: <none> | unreadable crop |
| BSC_04 | 1 | Granola Biscuits Éclats Chocolat | r1: LU Granola Cookies [hit] \| r2: <none> | wrong |
| BSC_04 | 2 | Granola L'Original Lait | r1: LU Granola display box [hit] \| r2: <none> | wrong |
| BSC_04 | 4 | Granola Cookies | r1: LU Granola display box [hit] \| r2: <none> | wrong |
| BSC_05 | 7 | Unidentified LU-style yellow box | r1: Lu Prince Biscuits \| r2: Lu Lait Figolu | unreadable crop |
| BSC_05 | 8 | Unidentified brown/red boxes | r1: Auchan Sprits Au Beurre \| r2: Auchan Sprits Pur Beurre | unreadable crop |
| FRG_02 | 1 | Moutarde de Dijon 525 g | r1: peanut butter jar \| r2: peanut butter jar | wrong |
| FRG_02 | 2 | Bocal confiture (couvercle quadrillé) | r1: honey jar \| r2: honey jar | too generic |
| FRG_02 | 3 | Pâte / confiture jar (couvercle rouge) | r1: sauce jar \| r2: pad thai sauce jar | too generic |
| FRG_02 | 4 | Lee Kum Kee sauce bottle | r1: bottle [hit] \| r2: oil bottle | too generic |
| FRG_03 | 3 | Yellow snack/produce pouch | r1: Salad bag \| r2: Packaged salad greens | wrong |
| FRG_03 | 4 | Prepared food container (yellow lid) | r1: Basque burnt cheesecake \| r2: Basque burnt cheesecake | wrong |
| FRG_03 | 5 | Par Amour du Goût jar | r1: Amour du Gout jar [hit] \| r2: Jar with red lid | too generic |
| FRG_04 | 3 | Prepared food container (yellow lid) | r1: Yellow container \| r2: Container with yellow lid | too generic |
| FRG_04 | 4 | Prepared food container (yellow lid, lower) | r1: Yellow container \| r2: Container with yellow lid | too generic |
| FRG_04 | 5 | Packaged food (brown lidded box) | r1: Chocolate bars \| r2: Chocolate bars | too generic |
| FRG_04 | 6 | Chocolate cake | r1: Black bun \| r2: Black sphere cake [hit] | wrong |
| FRG_04 | 2 | Oasis Tropical | r1: Orangina soda can [hit] \| r2: Energy drink can | wrong |
| FRG_05 | 1 | Miel de Fleurs 500 g | r1: <none> \| r2: Organic Miso paste | wrong |
| FRG_05 | 2 | Prepared food container (yellow lid) | r1: <none> \| r2: <none> | wrong |
| FRG_05 | 4 | SUNQUEEN salad / produce bag | r1: <none> \| r2: <none> | wrong |
| FRG_05 | 5 | Bocal confiture (couvercle quadrillé) | r1: <none> \| r2: <none> | wrong |
| FRG_05 | 6 | Miel de Fleurs (petit bocal) | r1: jam jar \| r2: Jam jar | too generic |
| FRG_05 | 8 | Sauce soja bottle | r1: condiment bottle \| r2: Bottle of sauce [hit] | wrong |
| FRG_05 | 9 | Par Amour du Goût jar | r1: jam jar \| r2: Jar with red lid | too generic |
| FRG_05 | 10 | Crème / dessert tub | r1: peanut butter \| r2: nutritional information food tub | wrong |
| FRG_05 | 11 | Saucisson sec emballé | r1: instant coffee \| r2: packaged food item | wrong |
| FRG_06 | 2 | Frozen white fish fillets (bulk bag) | r1: plastic wrap \| r2: white food product in plastic wrap | too generic |
| FRG_06 | 3 | Unidentified frozen bundle | r1: chicken piece in plastic wrap \| r2: chicken piece in plastic wrap | unreadable crop |
| FRG_06 | 4 | Unidentified pale frozen bundle | r1: chicken piece in plastic wrap \| r2: chicken piece in plastic wrap | unreadable crop |
| FRG_07 | 3 | Unidentified small white/red pack | r1: frozen fish fillet \| r2: Frozen bread | unreadable crop |
| FRG_07 | 1 | Frozen white fish fillets (bulk bag) | r1: frozen whole fish [hit] \| r2: Frozen whole chicken | wrong |
| FRG_08 | 1 | Minestrone surgelato 1 kg | r1: frozen vegetable mix packaging \| r2: frozen vegetable mix bag | too generic |
| FRG_08 | 2 | Frozen green vegetables bag | r1: frozen vegetable mix packaging \| r2: frozen vegetable mix bag | too generic |
| FRG_08 | 3 | Frozen meat in plastic wrap | r1: frozen vegetable mix packaging \| r2: frozen vegetable mix bag | too generic |
| FRG_08 | 4 | Unidentified frosted white bag | r1: frozen vegetable mix packaging \| r2: frozen vegetable mix bag | unreadable crop |
| FRG_09 | 4 | Viande surgelée (1 kg) | r1: frozen vegetable bag \| r2: frozen vegetable bag | too generic |
| FRG_09 | 5 | Légumes anciens (ENTIÈRES bag) | r1: whole chestnuts \| r2: marrons entiers | wrong |
| FRG_09 | 6 | Frozen vegetable pack 1 kg (left) | r1: frozen green beans \| r2: frozen vegetable bag | wrong |
| FRG_09 | 7 | Unidentified narrow white/green bag | r1: frozen green beans \| r2: frozen vegetable bag | unreadable crop |
| FRG_09 | 3 | Légumes surgelés (green mix) | r1: frozen diced green vegetables [hit] \| r2: aloe vera cubes | wrong |
| FRG_10 | 2 | Poireaux coupés | r1: chopped green onions \| r2: chopped green onions | wrong |
| FRG_10 | 4 | Frozen vegetable pack 1 kg (left) | r1: savoy cabbage \| r2: savoy cabbage | wrong |
| FRG_10 | 5 | Légumes anciens (ENTIÈRES bag) | r1: lentils \| r2: lentils | wrong |
| FRG_10 | 6 | Viande surgelée (500 g) | r1: morel mushrooms \| r2: morel mushrooms | wrong |
| FRG_10 | 7 | Unidentified dark frozen bag | r1: chopped vegetables \| r2: savoy cabbage | unreadable crop |
| FRG_10 | 3 | Légumes surgelés (green mix) | r1: chopped vegetables [hit] \| r2: frozen green beans | wrong |
| FRG_12 | 1 | Bocal confiture (couvercle quadrillé) | r1: jar of condiment with yellow lid \| r2: jar of honey with honeycomb pattern lid | wrong |
| FRG_12 | 3 | Pâte / confiture jar (couvercle rouge) | r1: jar of chili paste \| r2: jar of Chinese chili paste | wrong |
| FRG_12 | 5 | Par Amour du Goût jar | r1: jar of mustard \| r2: jar of mustard with Amour du Goût label | too generic |
| FRG_12 | 6 | Crème / dessert tub | r1: tub of spread with nutritional info \| r2: tub of food with nutritional information label | wrong |
| FRG_12 | 8 | Unidentified yellow wrapped food | r1: spreadable cheese \| r2: yellow spread in packaging | unreadable crop |
| FRZ_01 | 12 | L'Angelys Chocolat | r1: Magnum Almond Ice Cream Multipack \| r2: <none> | wrong |
| FRZ_01 | 15 | Auchan Crème Brûlée | r1: Nestle Extrême Vanille Praliné Ice Cream Cones \| r2: <none> | wrong |
| FRZ_01 | 16 | Extrême Café | r1: Magnum Ice Cream Multipack \| r2: <none> | wrong |
| FRZ_01 | 17 | Extrême Menthe Chocolat | r1: Ice cream boxes \| r2: <none> | too generic |
| FRZ_01 | 10 | Extrême Vanille Praliné | r1: Nestle Extrême Vanille Praliné Ice Cream Cones [hit] \| r2: <none> | wrong |
| FRZ_01 | 11 | Unidentified white box gold M | r1: Magnum Ice Cream Boxes [hit] \| r2: <none> | unreadable crop |
| FRZ_01 | 13 | L'Angelys Vanille | r1: Angelys Ice Cream [hit] \| r2: <none> | wrong |
| FRZ_01 | 14 | Ferrero Collection | r1: Ferrero Collection Experience Ice Cream Box [hit] \| r2: <none> | wrong |
| FRZ_01 | 18 | Magnum Mini x10 | r1: Magnum Mini Ice Cream Multipack [hit] \| r2: <none> | wrong |
| FRZ_02 | 1 | Glace en pot (couvercle doré) | r1: <none> \| r2: Franchard jars | wrong |
| FRZ_02 | 2 | Auchan Bio Glace Pot | r1: <none> \| r2: Auchan Bio ice cream tubs [hit] | wrong |
| FRZ_02 | 3 | Auchan Assortiment de Mignardises | r1: <none> \| r2: Auchan Assortiment de Mignardises [hit] | wrong |
| FRZ_02 | 4 | Auchan Vanille Chocolat | r1: <none> \| r2: Vanille Chocolat ice cream boxes [hit] | wrong |
| FRZ_02 | 5 | Mars Ice Cream | r1: <none> \| r2: Snickers Ice Cream multipack [hit] | wrong |
| FRZ_02 | 6 | Snickers Ice Cream | r1: <none> \| r2: Snickers Ice Cream bars [hit] | wrong |
| FRZ_02 | 7 | Auchan Bâtonnets | r1: <none> \| r2: Bâtonnets ice cream [hit] | wrong |
| FRZ_02 | 8 | Extrême Sorbet Citron Framboise | r1: <none> \| r2: Nestlé Xtreme Sorbets Citrons & Framboise [hit] | wrong |
| FRZ_02 | 9 | Unidentified Extrême blue cone box | r1: <none> \| r2: Poppies dessert | unreadable crop |
| FRZ_03 | 5 | Unidentified frozen potato bags | r1: McCain Frites \| r2: McCain Fries | unreadable crop |
| FRZ_03 | 6 | Unidentified red/white branded bag | r1: McCain Frites \| r2: McCain Wedges | unreadable crop |
| FRZ_03 | 7 | Unidentified breaded bags | r1: McCain Frites \| r2: McCain Fries | unreadable crop |
| FRZ_04 | 4 | Findus Gratin Dauphinois | r1: McCain Pommes Croquette \| r2: McCain Croustilles | wrong |
| FRZ_04 | 5 | Unidentified frozen pastry bags | r1: McCain Frites \| r2: McCain Frites | unreadable crop |
| FRZ_05 | 3 | Findus Colin d'Alaska Format Familial | r1: Dos de Colin d'Alaska \| r2: Dos de Colin d'Alaska Format Familial | correct-but-alias-too-strict |
| FRZ_05 | 6 | Poisson surgelé portion | r1: Produit surgelé \| r2: Produit surgelé en barquette | correct-but-alias-too-strict |
| FRZ_05 | 7 | Unidentified orange breaded tray | r1: Produit surgelé \| r2: Poisson surgelé | unreadable crop |

## deepseek-v4.1-flash-1214 — 89 missed GT items (recall 0.538 → alias-fixed 0.56)

| Frame | # | GT name | Model output | Class |
|---|---:|---|---|---|
| BRD_01 | 4 | La Boulangère Avoine & Graines | r1: La Boulangère Bio bread \| r2: La Boulangère Campagne bread | wrong |
| BRD_01 | 7 | Unidentified burger buns pack | r1: sliced sandwich bread \| r2: sliced bread loaf | unreadable crop |
| BRD_01 | 8 | Unidentified clear-wrapped loaf | r1: sliced ham \| r2: sliced ham | unreadable crop |
| BRD_02 | 6 | Unidentified green bag | r1: Pain de mie aux graines \| r2: Pain de mie aux graines (marque non lisible) | unreadable crop |
| BRD_02 | 7 | Unidentified top-shelf yellow pack | r1: Jacquet pain de mie et Bio pain de mie nature \| r2: Jacquet pain de mie et Bio pain de mie nature | unreadable crop |
| BRD_03 | 6 | Unidentified clear bread pack | r1: Pain de mie tranché en sachet \| r2: Pain de mie tranché en sachet | unreadable crop |
| BRD_04 | 6 | Unidentified small brioche packs | r1: Jacquet pain de mie classique \| r2: Jacquet pain de mie classique | unreadable crop |
| BSC_01 | 10 | Unidentified Choco packs | r1: Anchor Finest Strawberry Yoghurt \| r2: Anchor Finest Strawberry Yoghurt | unreadable crop |
| BSC_02 | 1 | Auchan Génoise Chocolat Noir Fraise | r1: Génoise fourrée fraise \| r2: Génoise Chocolat Noir Fraise [hit] | correct-but-alias-too-strict |
| BSC_02 | 2 | Auchan Génoise Chocolat Noir Orange | r1: Génoise fourrée orange \| r2: Génoise Chocolat Noir Orange [hit] | wrong |
| BSC_02 | 3 | Auchan Génoise Cerise | r1: Génoise fourrée \| r2: Génoise [hit] | wrong |
| BSC_02 | 5 | LU Lait & Chocolat | r1: LUCO biscuits \| r2: LUCO | wrong |
| BSC_03 | 6 | LU P'tit Choco | r1: LU Pims \| r2: LU Pims | too generic |
| BSC_03 | 10 | Knoppers Family Pack | r1: Knorr Family Pack 15x bouillon cubes \| r2: Knorr Family Pack 15x bouillon cubes | wrong |
| BSC_03 | 11 | Unidentified purple chips packs | r1: Blue and red packaged food product on shelf \| r2: Blue and red packaged food product on shelf | unreadable crop |
| BSC_03 | 12 | Unidentified cookie chips pack | r1: Blue packaged food product with barcode label \| r2: Blue packaged food product with barcode label | unreadable crop |
| BSC_04 | 3 | Auchan Cookies Chocolat | r1: Yellow boxed cereal or biscuits \| r2: Yellow packaged food box | wrong |
| BSC_04 | 5 | Unidentified yellow cookie boxes | r1: Bagged grain or legume products on shelf \| r2: Packaged grain products on shelf | unreadable crop |
| BSC_05 | 8 | Unidentified brown/red boxes | r1: Auchan Sprits \| r2: Auchan Sprits | unreadable crop |
| FRG_02 | 2 | Bocal confiture (couvercle quadrillé) | r1: Chinese chili oil / chili sauce jar with red-and-yellow checkered lid \| r2: Chinese chili oil / chili sauce jar with red-and-yellow checkered lid | wrong |
| FRG_02 | 3 | Pâte / confiture jar (couvercle rouge) | r1: Dark jar with red lid and brown patterned label (sauce/paste) \| r2: Dark jar with red lid and Chinese-character label (sauce/paste) | wrong |
| FRG_02 | 4 | Lee Kum Kee sauce bottle | r1: Glass bottle with red neck label and yellow back label (oil/vinegar) \| r2: Glass bottle with red neck label and yellow back label (sauce/condiment) [hit] | wrong |
| FRG_02 | 6 | Saucisson sec emballé | r1: White wrapped snack bar with chocolate swirl (cereal/energy bar) \| r2: Wrapped snack bar / confection with chocolate swirl print | wrong |
| FRG_03 | 2 | SUNQUEEN salad / produce bag | r1: Savoieenne green snack bag \| r2: Savoieeen green snack bag | wrong |
| FRG_03 | 3 | Yellow snack/produce pouch | r1: Green and yellow snack bag \| r2: Yellow and green snack bag | too generic |
| FRG_03 | 4 | Prepared food container (yellow lid) | r1: Black sesame and cream sponge cake slice \| r2: Black sesame and cream layered cake | wrong |
| FRG_03 | 5 | Par Amour du Goût jar | r1: Yellow jar with red lid \| r2: Yellow jar with red lid | too generic |
| FRG_04 | 2 | Oasis Tropical | r1: Red Bull Energy Drink can \| r2: Red Bull Energy Drink can | wrong |
| FRG_04 | 3 | Prepared food container (yellow lid) | r1: Yellow lemon-flavored jelly or pudding in a container \| r2: Yellow lemon-flavored jelly or pudding in a container | wrong |
| FRG_04 | 4 | Prepared food container (yellow lid, lower) | r1: Yellow custard or pudding in a jar \| r2: Yellow custard or pudding in a jar | wrong |
| FRG_04 | 5 | Packaged food (brown lidded box) | r1: Brown chocolate pudding or mousse in a container \| r2: Brown chocolate pudding or mousse in a container | wrong |
| FRG_04 | 6 | Chocolate cake | r1: Black sesame or charcoal pastry with yellow filling \| r2: Black sesame or charcoal pastry with yellow filling | wrong |
| FRG_05 | 2 | Prepared food container (yellow lid) | r1: Yellow plastic container with bright yellow lid \| r2: Yellow plastic container with bright yellow lid | wrong |
| FRG_05 | 3 | Basque burnt cheesecake | r1: Yellow-lidded jar with dark black top layer over pale contents \| r2: Round cheese wheel with black rind and yellow wax | wrong |
| FRG_05 | 4 | SUNQUEEN salad / produce bag | r1: Clear glass bottle with white label \| r2: Glass bottle with white label | wrong |
| FRG_05 | 5 | Bocal confiture (couvercle quadrillé) | r1: Jar with reddish-brown lid (partially visible) \| r2: Jar with orange-brown lid | wrong |
| FRG_05 | 6 | Miel de Fleurs (petit bocal) | r1: Jar with red and yellow checkered lid \| r2: Jar with red and yellow checkered lid | wrong |
| FRG_05 | 7 | Pâte / confiture jar (couvercle rouge) | r1: Jar with red lid \| r2: Jar with red lid | too generic |
| FRG_05 | 8 | Sauce soja bottle | r1: Glass bottle with red cap and red neck label \| r2: Glass bottle with red cap and red neck label | wrong |
| FRG_05 | 9 | Par Amour du Goût jar | r1: Jar with red lid \| r2: Jar with red lid | too generic |
| FRG_05 | 10 | Crème / dessert tub | r1: canned soup (nutrition label visible) \| r2: canned soup (nutrition label visible) | wrong |
| FRG_05 | 11 | Saucisson sec emballé | r1: instant noodle cup \| r2: instant noodle cup | wrong |
| FRG_06 | 2 | Frozen white fish fillets (bulk bag) | r1: white plastic container \| r2: white plastic container | too generic |
| FRG_06 | 3 | Unidentified frozen bundle | r1: raw chicken breast in plastic wrap \| r2: raw chicken breast in plastic wrap | unreadable crop |
| FRG_06 | 4 | Unidentified pale frozen bundle | r1: raw chicken breast in plastic wrap \| r2: raw chicken breast in plastic wrap | unreadable crop |
| FRG_07 | 1 | Frozen white fish fillets (bulk bag) | r1: frozen cauliflower florets \| r2: frozen cauliflower florets | wrong |
| FRG_07 | 2 | Delhaize Poivrons en lanières | r1: frozen cauliflower in bag \| r2: frozen cauliflower in bag | wrong |
| FRG_07 | 3 | Unidentified small white/red pack | r1: frozen cauliflower \| r2: frozen cauliflower | unreadable crop |
| FRG_08 | 1 | Minestrone surgelato 1 kg | r1: Green and white food packaging with printed ingredient text \| r2: Green and white food packaging with printed product information | wrong |
| FRG_08 | 2 | Frozen green vegetables bag | r1: Green and white food packaging with nutrition table \| r2: Green and white food packaging with nutrition table | too generic |
| FRG_08 | 3 | Frozen meat in plastic wrap | r1: Dark brown food item in clear plastic inside green and white packaging \| r2: Dark brown food product in clear plastic packaging | wrong |
| FRG_08 | 4 | Unidentified frosted white bag | r1: Dark brown food item in clear plastic inside green and white packaging \| r2: Dark brown food product in clear plastic packaging | unreadable crop |
| FRG_09 | 2 | Poireaux coupés | r1: Frozen chopped green vegetables \| r2: Frozen chopped green vegetables in clear bag | wrong |
| FRG_09 | 5 | Légumes anciens (ENTIÈRES bag) | r1: Frozen green beans (haricots verts) \| r2: Frozen green beans (haricots verts) in brown and green bag | wrong |
| FRG_09 | 6 | Frozen vegetable pack 1 kg (left) | r1: Frozen green beans 1kg bag \| r2: Frozen food in white and green 1 kg bag | wrong |
| FRG_09 | 7 | Unidentified narrow white/green bag | r1: Frozen green beans 1kg bag \| r2: Frozen food in white and green 1 kg bag | unreadable crop |
| FRG_09 | 4 | Viande surgelée (1 kg) | r1: Frozen meat in plastic bag [hit] \| r2: Frozen food in white and green 1 kg bag | too generic |
| FRG_10 | 2 | Poireaux coupés | r1: Frozen green beans and cauliflower florets \| r2: Frozen green beans and cauliflower florets | wrong |
| FRG_10 | 3 | Légumes surgelés (green mix) | r1: Frozen broccoli florets \| r2: Frozen broccoli florets | wrong |
| FRG_10 | 4 | Frozen vegetable pack 1 kg (left) | r1: Frozen green vegetable bag (back label) \| r2: Frozen green vegetable bag (back label) | wrong |
| FRG_10 | 5 | Légumes anciens (ENTIÈRES bag) | r1: Frozen vegetable bag (brown label) \| r2: Frozen vegetable bag (brown label, 'LÉGUMES') | too generic |
| FRG_10 | 6 | Viande surgelée (500 g) | r1: Dried morel mushrooms \| r2: Frozen morel mushrooms | wrong |
| FRG_10 | 7 | Unidentified dark frozen bag | r1: Frozen green beans \| r2: Frozen green beans | unreadable crop |
| FRG_12 | 1 | Bocal confiture (couvercle quadrillé) | r1: Lee Kum Kee oyster sauce jar \| r2: Olitalia 味 调味油/芝麻油 | wrong |
| FRG_12 | 3 | Pâte / confiture jar (couvercle rouge) | r1: Dark sauce jar with red lid \| r2: Chinese dark sauce jar (柱侯酱/甜面酱) | too generic |
| FRG_12 | 5 | Par Amour du Goût jar | r1: Canned meat with red label \| r2: L'amour du goût canned food (meat/vegetable) | wrong |
| FRG_12 | 6 | Crème / dessert tub | r1: Canned food with nutrition label \| r2: Canned food with nutrition label (France) | wrong |
| FRG_12 | 7 | Saucisson sec emballé | r1: White packaged food roll \| r2: Sachet of sugar (Sucre) | wrong |
| FRG_12 | 8 | Unidentified yellow wrapped food | r1: Yellow food pieces in plastic bag [hit] \| r2: Yellow fruit pieces in plastic bag | unreadable crop |
| FRZ_01 | 11 | Unidentified white box gold M | r1: Mövenpick ice cream multipack \| r2: Mövenpick ice cream tub | unreadable crop |
| FRZ_01 | 12 | L'Angelys Chocolat | r1: Magnum ice cream bars \| r2: Magnum ice cream bars | wrong |
| FRZ_01 | 13 | L'Angelys Vanille | r1: Angel's ice cream cones \| r2: Angel's ice cream | wrong |
| FRZ_01 | 14 | Ferrero Collection | r1: Mövenpick Collection ice cream \| r2: Mövenpick Collection ice cream | wrong |
| FRZ_01 | 15 | Auchan Crème Brûlée | r1: Extrême Vanilla Praliné ice cream cones \| r2: Extrême Vanilla Praliné ice cream cones | wrong |
| FRZ_01 | 17 | Extrême Menthe Chocolat | r1: Magnum ice cream bars \| r2: Mövenpick ice cream tub | wrong |
| FRZ_01 | 18 | Magnum Mini x10 | r1: Mint chocolate ice cream bars \| r2: Mövenpick Mini ice cream bars | wrong |
| FRZ_01 | 16 | Extrême Café | r1: Extrême ice cream cones [hit] \| r2: Mövenpick ice cream bar | wrong |
| FRZ_02 | 1 | Glace en pot (couvercle doré) | r1: Franchard pâté de foie de volaille \| r2: Franchard pâté de foie de volaille | wrong |
| FRZ_02 | 2 | Auchan Bio Glace Pot | r1: Bio yaourt nature \| r2: Bio yaourt nature | too generic |
| FRZ_02 | 5 | Mars Ice Cream | r1: Snickers barre chocolatée \| r2: Snickers bar | wrong |
| FRZ_02 | 9 | Unidentified Extrême blue cone box | r1: Glace en bac \| r2: Glace en bac | unreadable crop |
| FRZ_02 | 4 | Auchan Vanille Chocolat | r1: Vanille chocolat glace [hit] \| r2: Vanille & Chocolat biscuits | correct-but-alias-too-strict |
| FRZ_03 | 6 | Unidentified red/white branded bag | r1: frozen potato product \| r2: frozen potato product | unreadable crop |
| FRZ_03 | 7 | Unidentified breaded bags | r1: frozen potato products \| r2: frozen potato bags | unreadable crop |
| FRZ_04 | 1 | McCain Noisette | r1: Röstete Kartoffelchips (potato chips) \| r2: Röstete Kartoffelchips (potato chips) | wrong |
| FRZ_04 | 4 | Findus Gratin Dauphinois | r1: Kartoffelchips (potato chips) \| r2: Kartoffelchips (potato chips) | wrong |
| FRZ_04 | 5 | Unidentified frozen pastry bags | r1: Kartoffelchips (potato chips) \| r2: Kartoffelchips (potato chips) | unreadable crop |
| FRZ_05 | 3 | Findus Colin d'Alaska Format Familial | r1: Colin d'Alaska format familial \| r2: Colin d'Alaska format familial | correct-but-alias-too-strict |
| FRZ_05 | 7 | Unidentified orange breaded tray | r1: Frozen fish fillet \| r2: Frozen fish fillet in clear packaging | unreadable crop |

## deepseek-v4.1-flash-1017 — 94 missed GT items (recall 0.508 → alias-fixed 0.527)

| Frame | # | GT name | Model output | Class |
|---|---:|---|---|---|
| BRD_01 | 4 | La Boulangère Avoine & Graines | r1: La Boulangère pain de mie \| r2: La Boulangère pain de mie | too generic |
| BRD_01 | 7 | Unidentified burger buns pack | r1: pain de mie emballé \| r2: pain de mie emballé | unreadable crop |
| BRD_01 | 8 | Unidentified clear-wrapped loaf | r1: jambon fumé \| r2: jambon fumé | unreadable crop |
| BRD_02 | 2 | Harrys Extra Moelleux Complet | r1: La Boulangère Bio Complete sliced bread \| r2: La Boulangère Bio Complete sliced bread | wrong |
| BRD_02 | 5 | Auchan Bio Pain de Mie Nature | r1: Bio Nature sliced bread \| r2: Bio Nature sliced bread | too generic |
| BRD_02 | 6 | Unidentified green bag | r1: Sliced white bread with grains \| r2: Sliced white bread with raisins | unreadable crop |
| BRD_02 | 7 | Unidentified top-shelf yellow pack | r1: Jacquet and Bio Nature sliced bread loaves \| r2: Jacquet and Bio Nature sliced bread loaves | unreadable crop |
| BRD_03 | 6 | Unidentified clear bread pack | r1: Pain de mie tranché \| r2: Pain de mie tranché | unreadable crop |
| BRD_04 | 6 | Unidentified small brioche packs | r1: Jacquet Classic sandwich bread \| r2: Harrys American Sandwich bread loaves on shelf | unreadable crop |
| BRD_04 | 4 | Jacquet Classic Nature | r1: Jacquet Classic American sandwich bread [hit] \| r2: Harrys American Sandwich Classic | wrong |
| BSC_01 | 10 | Unidentified Choco packs | r1: Andros Fraise Framboise fruit spread \| r2: Andros Fraise Framboise fruit spread | unreadable crop |
| BSC_02 | 1 | Auchan Génoise Chocolat Noir Fraise | r1: Poulain Genoise Fraise \| r2: Poulain Genoise Fraise | correct-but-alias-too-strict |
| BSC_02 | 2 | Auchan Génoise Chocolat Noir Orange | r1: Poulain Genoise Orange \| r2: Poulain Genoise Orange | wrong |
| BSC_02 | 5 | LU Lait & Chocolat | r1: LU Lulu chocolate biscuits \| r2: LU Lulu chocolate sponge cakes | too generic |
| BSC_03 | 3 | Bis Crêpes | r1: B's Crispies \| r2: B's Crispies | wrong |
| BSC_03 | 6 | LU P'tit Choco | r1: LU Pim's Chocolat \| r2: LU Pim's Chocolat | correct-but-alias-too-strict |
| BSC_03 | 10 | Knoppers Family Pack | r1: Knorr Family Pack soup mix \| r2: Knorr Family Pack soup mix | wrong |
| BSC_03 | 11 | Unidentified purple chips packs | r1: Blue packaged food product with red label \| r2: Knorr soup mix sachet | unreadable crop |
| BSC_03 | 12 | Unidentified cookie chips pack | r1: Blue packaged food product with barcode label \| r2: Knorr soup mix sachet | unreadable crop |
| BSC_04 | 1 | Granola Biscuits Éclats Chocolat | r1: Cheerios Chocolate Oat Crunch cereal box \| r2: Cheerios Chocolate Oat Crunch cereal box | wrong |
| BSC_04 | 2 | Granola L'Original Lait | r1: Cheerios cereal box \| r2: Cheerios cereal box | wrong |
| BSC_04 | 3 | Auchan Cookies Chocolat | r1: yellow cereal box \| r2: yellow cereal box | too generic |
| BSC_04 | 4 | Granola Cookies | r1: Cheerios cereal box \| r2: Cheerios cereal box | wrong |
| BSC_04 | 5 | Unidentified yellow cookie boxes | r1: assorted cereal boxes on shelf \| r2: cereal boxes on store shelf | unreadable crop |
| BSC_05 | 3 | Auchan Barquettes Chocolat Noisettes | r1: P'tit Déli Chocolat au Lait Fourrage \| r2: P'tit Déli BIO Chocolat au Lait Fourrage Noisettes | wrong |
| BSC_05 | 7 | Unidentified LU-style yellow box | r1: LU Petit Beurre \| r2: LU Petit Beurre | unreadable crop |
| BSC_05 | 8 | Unidentified brown/red boxes | r1: Auchan Sprits \| r2: Auchan Sprits | unreadable crop |
| FRG_02 | 2 | Bocal confiture (couvercle quadrillé) | r1: Miel de fleurs \| r2: Miel de fleurs | wrong |
| FRG_02 | 3 | Pâte / confiture jar (couvercle rouge) | r1: Miel de fleurs \| r2: Miel de fleurs | wrong |
| FRG_02 | 4 | Lee Kum Kee sauce bottle | r1: Huile d'olive \| r2: Huile d'olive | wrong |
| FRG_02 | 6 | Saucisson sec emballé | r1: Galettes de riz soufflé \| r2: Galettes de riz soufflé | wrong |
| FRG_03 | 2 | SUNQUEEN salad / produce bag | r1: Soulgreen vegetable snack pack \| r2: Sanoliveen green snack bag | wrong |
| FRG_03 | 3 | Yellow snack/produce pouch | r1: Soulgreen green snack bag \| r2: Green packaged snack bag | wrong |
| FRG_03 | 4 | Prepared food container (yellow lid) | r1: Basque burnt cheesecake slice \| r2: Burnt basque cheesecake in container | wrong |
| FRG_03 | 5 | Par Amour du Goût jar | r1: Yellow fruit juice bottle \| r2: Yellow beverage bottle with red cap | wrong |
| FRG_04 | 2 | Oasis Tropical | r1: Cadbury chocolate bar \| r2: Cadbury Dairy Milk chocolate bar | wrong |
| FRG_04 | 5 | Packaged food (brown lidded box) | r1: brown food in clear container \| r2: clear plastic container with brown food | too generic |
| FRG_05 | 2 | Prepared food container (yellow lid) | r1: Yellow plastic lid / container top \| r2: Yellow plastic lid / container top | too generic |
| FRG_05 | 3 | Basque burnt cheesecake | r1: Black-sesame-topped bread roll with yellow lid behind \| r2: Black-sesame-topped bread roll with yellow lid behind | wrong |
| FRG_05 | 4 | SUNQUEEN salad / produce bag | r1: Bottle with label (partially visible) \| r2: Bottle with label (partially visible) | too generic |
| FRG_05 | 5 | Bocal confiture (couvercle quadrillé) | r1: Jar with red lid (partially visible) \| r2: Jar with red lid (partially visible) | too generic |
| FRG_05 | 6 | Miel de Fleurs (petit bocal) | r1: Jar with red and yellow checkered lid \| r2: Jar with red and yellow checkered lid | wrong |
| FRG_05 | 7 | Pâte / confiture jar (couvercle rouge) | r1: Jar with red lid \| r2: Jar with red lid | too generic |
| FRG_05 | 8 | Sauce soja bottle | r1: Glass bottle with red cap and red neck label \| r2: Glass bottle with red cap and red neck label | wrong |
| FRG_05 | 9 | Par Amour du Goût jar | r1: Jar with red lid \| r2: Jar with red lid | too generic |
| FRG_05 | 10 | Crème / dessert tub | r1: canned soup with nutrition label \| r2: canned soup with nutrition label | wrong |
| FRG_05 | 11 | Saucisson sec emballé | r1: packaged food product with label \| r2: packaged food product with label | too generic |
| FRG_06 | 2 | Frozen white fish fillets (bulk bag) | r1: plastic-wrapped white food \| r2: white plastic spoon | too generic |
| FRG_06 | 3 | Unidentified frozen bundle | r1: plastic-wrapped cooked chicken \| r2: plastic-wrapped cooked chicken | unreadable crop |
| FRG_06 | 4 | Unidentified pale frozen bundle | r1: plastic-wrapped cooked chicken \| r2: plastic-wrapped cooked chicken | unreadable crop |
| FRG_07 | 1 | Frozen white fish fillets (bulk bag) | r1: Frozen cauliflower florets in plastic bag \| r2: frozen cauliflower florets in plastic bag | wrong |
| FRG_07 | 2 | Delhaize Poivrons en lanières | r1: Frozen cauliflower florets in plastic bag with red packaging \| r2: frozen food in plastic bag with red packaging | wrong |
| FRG_07 | 3 | Unidentified small white/red pack | r1: Frozen food item in plastic wrap \| r2: frozen food in plastic bag | unreadable crop |
| FRG_08 | 1 | Minestrone surgelato 1 kg | r1: Green packaged food bag with nutrition label \| r2: green packaged food bag with nutrition label | too generic |
| FRG_08 | 2 | Frozen green vegetables bag | r1: Green packaged food bag with nutrition facts label \| r2: green packaged food bag with nutrition label | wrong |
| FRG_08 | 3 | Frozen meat in plastic wrap | r1: Green and white packaged food bag with dark contents \| r2: dark brown food in green and white packaging | wrong |
| FRG_08 | 4 | Unidentified frosted white bag | r1: Green and white packaged food bag with dark contents \| r2: dark brown food in green and white packaging | unreadable crop |
| FRG_09 | 2 | Poireaux coupés | r1: Chopped celery in clear plastic bag \| r2: frozen chopped celery in clear bag | wrong |
| FRG_09 | 5 | Légumes anciens (ENTIÈRES bag) | r1: Frozen whole green beans (haricots entiers) in brown packaging \| r2: frozen whole green beans (haricots verts entiers) | wrong |
| FRG_09 | 6 | Frozen vegetable pack 1 kg (left) | r1: Frozen green beans 1kg in green/white packaging \| r2: frozen green vegetables 1kg bag [hit] | wrong |
| FRG_09 | 7 | Unidentified narrow white/green bag | r1: Frozen green beans 1kg in green/white packaging \| r2: frozen green vegetables 1kg bag | unreadable crop |
| FRG_10 | 2 | Poireaux coupés | r1: frozen green beans \| r2: frozen green vegetables in plastic bag | wrong |
| FRG_10 | 3 | Légumes surgelés (green mix) | r1: frozen broccoli florets \| r2: frozen broccoli florets | wrong |
| FRG_10 | 4 | Frozen vegetable pack 1 kg (left) | r1: frozen green peas \| r2: frozen green vegetables in plastic bag [hit] | wrong |
| FRG_10 | 5 | Légumes anciens (ENTIÈRES bag) | r1: frozen whole green beans \| r2: frozen whole green beans (haricots verts entiers) | wrong |
| FRG_10 | 6 | Viande surgelée (500 g) | r1: morel mushrooms \| r2: morel mushrooms | wrong |
| FRG_10 | 7 | Unidentified dark frozen bag | r1: frozen green beans \| r2: frozen green vegetables in plastic bag | unreadable crop |
| FRG_12 | 1 | Bocal confiture (couvercle quadrillé) | r1: honey jar with checkered lid \| r2: Honey jar with checkered lid | wrong |
| FRG_12 | 3 | Pâte / confiture jar (couvercle rouge) | r1: dark sauce jar with red lid \| r2: Dark sauce jar with red lid | too generic |
| FRG_12 | 4 | Sauce soja bottle | r1: glass bottle with red cap \| r2: Soy sauce bottle [hit] | wrong |
| FRG_12 | 5 | Par Amour du Goût jar | r1: Amour du Goût canned food \| r2: Amour du Goût canned meat pâté | wrong |
| FRG_12 | 6 | Crème / dessert tub | r1: canned food with nutrition label \| r2: Canned food with nutrition label | wrong |
| FRG_12 | 7 | Saucisson sec emballé | r1: wrapped food roll \| r2: Wrapped bread/roll | wrong |
| FRG_12 | 8 | Unidentified yellow wrapped food | r1: yellow food pieces in plastic bag [hit] \| r2: Sliced yellow fruit in plastic bag | unreadable crop |
| FRZ_01 | 11 | Unidentified white box gold M | r1: Yellow ice cream tub packaging \| r2: Ice cream tub packaging (unidentified) | unreadable crop |
| FRZ_01 | 12 | L'Angelys Chocolat | r1: Magnum ice cream bars box \| r2: Magnum ice cream bars | wrong |
| FRZ_01 | 13 | L'Angelys Vanille | r1: Angel's ice cream tub \| r2: Angel's ice cream tub | wrong |
| FRZ_01 | 14 | Ferrero Collection | r1: Tesoro Collection chocolate ice cream box \| r2: Tesori Collection ice cream | wrong |
| FRZ_01 | 15 | Auchan Crème Brûlée | r1: Extreme Vanilla Praline ice cream cones box \| r2: Extreme Vanilla Praline ice cream cones | wrong |
| FRZ_01 | 17 | Extrême Menthe Chocolat | r1: Ice cream box packaging \| r2: Ice cream packaging (unidentified) | too generic |
| FRZ_01 | 16 | Extrême Café | r1: Extreme ice cream cone box [hit] \| r2: Ice cream tub with chocolate bar | too generic |
| FRZ_02 | 1 | Glace en pot (couvercle doré) | r1: Francharu pâté \| r2: Francharu pâté | wrong |
| FRZ_02 | 2 | Auchan Bio Glace Pot | r1: Bio organic yogurt cups \| r2: Bio yogurt | wrong |
| FRZ_02 | 5 | Mars Ice Cream | r1: Snickers bars \| r2: Snickers bar | wrong |
| FRZ_02 | 9 | Unidentified Extrême blue cone box | r1: Frozen dessert box \| r2: Glace | unreadable crop |
| FRZ_03 | 5 | Unidentified frozen potato bags | r1: McCain frozen fries bag \| r2: McCain Fries | unreadable crop |
| FRZ_03 | 6 | Unidentified red/white branded bag | r1: frozen fries bag \| r2: McCain Fries | unreadable crop |
| FRZ_03 | 7 | Unidentified breaded bags | r1: frozen potato products in freezer \| r2: McCain Frozen Fries | unreadable crop |
| FRZ_04 | 3 | McCain Frites | r1: Potato croquettes \| r2: Potato croquettes | wrong |
| FRZ_04 | 4 | Findus Gratin Dauphinois | r1: Potato pancakes \| r2: Breaded chicken nuggets | wrong |
| FRZ_04 | 5 | Unidentified frozen pastry bags | r1: Potato product \| r2: Frozen pastry [hit] | unreadable crop |
| FRZ_05 | 3 | Findus Colin d'Alaska Format Familial | r1: Cabillaud familial surgelé \| r2: Pêche Océan dos de cabillaud | correct-but-alias-too-strict |
| FRZ_05 | 6 | Poisson surgelé portion | r1: Filet de poisson pané surgelé \| r2: Smoked salmon pack | correct-but-alias-too-strict |
| FRZ_05 | 7 | Unidentified orange breaded tray | r1: Filet de poisson surgelé \| r2: Frozen fish fillet | unreadable crop |
