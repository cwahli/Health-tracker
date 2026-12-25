# Benchmark v2.7 — Multi-Scene Food Identification Design (Contract #934 / #974)

**Scope change (2026-12-25):** Health-tracker Live Compare must identify **food items only** in **ANY scene**:
`shelf`, `fridge`, `menu`, `brochure`, `table`, and `poster` (plus `empty` non-food control).

**Scoring rule:** Every scene type is scored **separately against the ≥90% target**. No single blended score.

**Locked v2.6 untouched:** `/var/tmp/benchmark-v26/benchmark_manifest.json` (`SHA-256: 220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c`).

---

## 1. Photos Needed per Scene Type (Target Dataset)

| Scene type | Target frames (incl. controls) | Framing & capture guidance | Existing in repo (`golden/meal/` & v2.6) | Curated online (Drive `v27_online_candidates/`) | Still needed from owner |
|---|---:|---|---|---|---|
| **`shelf`** (supermarket aisles, chilled/frozen displays) | 16–20 + 1 empty | Close-up / medium (4–12 SKUs), steady, full-res 12 MP stills + 1–2 wide glare stress frames | 14 v2.6 (`BRD_*`, `BSC_*`, `FRZ_*`) + `Meal_03_compare/set1_saybread_bakery_shelf.jpg`, `set6_supermarket_chip_aisle_shelf.jpg` | `shelf_01.jpg` (4080×3060), `shelf_02.jpg` (2048×1365), `shelf_03.jpg` (3000×2000) | 3–4 close-up 12 MP supermarket stills (bread, biscuit, frozen w/ glare) |
| **`fridge`** (home fridge/freezer interior) | 12–15 + 1 empty | Full interior + drawer top-down, clear lid/label lighting | 11 v2.6 (`FRG_01–10`, `FRG_12`) + `FRG_11` (`empty_0`) | `fridge_01.jpg` (8250×4641), `fridge_02.jpg` (8256×5504), `fridge_03.jpg` (4000×3000) | Optional 2–3 well-lit close-ups of labelled fridge items |
| **`menu`** (printed menus, boards, drink lists) | 8–10 | Flat, legible page photos, multilingual (EN/FR/ID), prices visible | `Meal_03_compare/set3_restaurant_menu_page1.jpg`, `set3_restaurant_menu_page2.jpg`, `set4_juice_and_beverage_list.jpg` (183 GT dishes already locked in v2.6 `menu_group`) | — | 2–3 additional café/restaurant menus (EN/FR) |
| **`brochure`** (supermarket flyers, weekly promo leaflets) | 6–8 (incl. non-food promos) | Full page + folded spread containing BOTH food and non-food promo items (shampoo, detergent, kitchenware distractors) | None | None passed visual QA (anonymous Openverse/Wikimedia returned vintage/non-food ads) | **6–8 supermarket flyer/leaflet photos** (1–2 with non-food distractors) |
| **`table`** (restaurant / home plated dishes) | 8–12 | Overhead + 45° angle, multi-dish spreads & solo plates, bowls, beverages | `Meal_04_log/06_menu_receipt_log/photos/06_indonesian_menu_page_1.jpg` (noodles + dim sum + iced drink tray), `Meal_02/09_steak_fish_chips_1.jpg`, `09_steak_fish_chips_2.jpg`, `01_yolk_panini_wrap.jpg`, `Meal_01/photo_02.jpg`, `photo_03.jpg` | `table_01.jpg` (1280×960 Japanese multi-dish dinner), `table_02.jpg` (4080×3072 Chinese round table) | 2–3 multi-dish restaurant table spreads |
| **`poster`** (street posters, billboards, restaurant banners) | 6–8 (incl. non-food street ads) | Outdoor daylight + glare/angle, food promo banners alongside street clutter / non-food signs | `Meal_03_compare/set5_restaurant_banner_menu.jpg` | `poster_01.jpg` (4928×3264 outdoor restaurant menu wall), `poster_02.jpg` (2821×3761 modern street food festival poster) | 3–4 outdoor fast-food / street food posters (incl. 1 non-food street ad control) |
| **`empty` / non-food control** | 3–4 | Empty fridge/shelf, non-food aisle/ad, utensils only | `FRG_11` (`empty_0`) | — | 2–3 non-food distractor controls (e.g. detergent aisle, blank wall) |

> **Drive folder for online candidate review:** `gdrive:Share/Live food camera/benchmark/v27_online_candidates/`  
> Contains the 10 visually curated images (`shelf_01–03`, `fridge_01–03`, `table_01–02`, `poster_01–02`), `sources.json` (URLs, creators, licenses), and `sheets/curated_online_contact_sheet.jpg`. **Zero image binaries are committed to git.**

### Curated Online Candidates (`gdrive:Share/Live food camera/benchmark/v27_online_candidates/`)

| File | Scene | Dimensions | License | Creator | Source |
|---|---|---:|---|---|---|
| `shelf_01.jpg` | `shelf` | 4080×3060 | CC BY-SA 4.0 | Steffen Mokosch | Wikimedia Commons (`curid=180715482`) |
| `shelf_02.jpg` | `shelf` | 2048×1365 | CC0 1.0 | Nilo Velez | WordPress Photo Directory (`259678bae9`) |
| `shelf_03.jpg` | `shelf` | 3000×2000 | CC BY-SA 3.0 | BlueBreezeWiki | Wikimedia Commons (`200324-Abstand-halten-01.jpg`) |
| `fridge_01.jpg` | `fridge` | 8250×4641 | Public domain | USDAgov | Wikimedia Commons (`20200605-FSIS-LSC-0090`) |
| `fridge_02.jpg` | `fridge` | 8256×5504 | Public domain | USDAgov | Wikimedia Commons (`20200608-FSIS-LSC-0198`) |
| `fridge_03.jpg` | `fridge` | 4000×3000 | CC0 | Bretwa | Wikimedia Commons (`Food_into_a_refrigerator_-_20111002.jpg`) |
| `table_01.jpg` | `table` | 1280×960 | CC BY-SA 2.5 tw | Unknown | Wikimedia Commons (`2004東京自由行_118.jpg`) |
| `table_02.jpg` | `table` | 4080×3072 | CC BY-SA 4.0 | Ralff Nestor Nacor | Wikimedia Commons (`Chinese_Foods_in_Round_Table...`) |
| `poster_01.jpg` | `poster` | 4928×3264 | CC BY-SA 2.0 | Sun Taro | Wikimedia Commons (`goat_based_food_restaurant_in_Tainan`) |
| `poster_02.jpg` | `poster` | 2821×3761 | CC BY-SA 4.0 | El Mono Español | Wikimedia Commons (`Día_de_la_Longaniza_2023`) |

*(Existing repo photos noted as **NOT** table/menu after visual review: `Meal_04_log/06_menu_receipt_log/photos/06_indonesian_menu_page_2.jpg` is a phone receipt screenshot; `Meal_01/photo_01.jpg` is a nutrition label; `Meal_01/photo_04.jpg` is a single can; `Meal_02/10_beef_soup_barcode_meal_0.jpg` is raw grocery ingredients.)*

---

## 2. Ground-Truth Format per Scene Type

All items share common metadata (`image_id`, `scene_type`, `source_file`, `identifiable: true|false`, `unidentifiable_reason`), with food-only labels and explicit non-food distractors:

```json
{
  "image_id": "BRCH_01",
  "scene_type": "shelf | fridge | menu | brochure | table | poster | empty",
  "resolution": [4032, 3024],
  "items": [
    {
      "item_no": 1,
      "gt_level": "product_and_type | dish_name | dish_type",
      "exact_label": "Harrys 100% Mie Complet",
      "type_label": "wholemeal sliced bread",
      "aliases": ["Harrys Mie Complet", "pain de mie complet"],
      "price": null,
      "box_2d": [120, 340, 480, 620],
      "identifiable": true,
      "unidentifiable_reason": null
    }
  ],
  "non_food_distractors": ["detergent bottle", "kitchen towel", "promo badge"]
}
```

| Scene type | Required GT identity | `box_2d` required? | Non-food distractors listed? |
|---|---|---|---|
| `shelf` | Exact product (`brand + SKU`) **+** strict nutrition-equivalent `type_label` | Yes (for live overlay & YOLO recall) | Yes (rails, price tags, empty doors) |
| `fridge` | Exact product when legible **+** `type_label` (or flagged `identifiable: false` for opaque/unlabelled tubs) | Optional (required for overlay test) | Yes (pitchers, kettles, empty jars, walls) |
| `menu` | `dish_name` (exact printed name + language aliases) **+** optional `price` | No (or line box for highlight demo) | Yes (headers, addresses, phone numbers) |
| `brochure` | `exact_label` / `dish_name` **+** `type_label` for food promos only | Optional (promo tile box) | **Mandatory** (non-food SKUs, coupons, text disclaimers) |
| `table` | `dish_type` (e.g., `"grilled steak"`, `"fried fish and chips"`, `"clear vegetable soup"`, `"steamed dim sum"`) | Optional (plate/bowl box) | Yes (plates, cutlery, napkins, phone) |
| `poster` | `dish_name` or `product_label` advertised | Optional (ad panel box) | **Mandatory** (street signs, people, non-food text) |
| `empty` | `items: []` | N/A | Listed for audit |

---

## 3. Scoring Rule per Scene Type (Target: ≥90% per Scene, NO Blended Score)

| Scene type | Primary metric (≥90% target) | Secondary metrics | Hard safety gates (must PASS) |
|---|---|---|---|
| **`shelf`** | Strict Product-Type recall on identifiable GT (**≥90%**) | Exact-SKU recall, `@IoU≥0.50` / `@0.25` box recall, p50/p95 wall ms | `FRG_11 FP == 0`, bare-container leaks `== 0`, stall rate `== 0%` |
| **`fridge`** | Strict Product-Type recall on identifiable GT (**≥90%**) | Exact-SKU recall, precision, p50/p95 wall ms | `FRG_11 FP == 0`, appliance/pitcher leaks `== 0` |
| **`menu`** | Dish-name recall (normalized token overlap ≥0.60, **≥90%**) | Precision, F1, price accuracy, p50/p95 wall ms | No invented dishes outside menu, JSON valid `100%` |
| **`brochure`** | Food-item recall (`product_type` / `dish_name`, **≥90%**) | Precision (food vs non-food), F1, p50/p95 wall ms | **`non_food_fp == 0`** (must NOT emit detergent/towels/prices alone) |
| **`table`** | `dish_type` recall on plated dishes (**≥90%**) | Precision, F1, p50/p95 wall ms | Utensil/napkin/tableware FP `== 0` |
| **`poster`** | Advertised food/dish recall (**≥90%**) | Precision, F1, p50/p95 wall ms | **`non_food_fp == 0`** (must ignore street signs/people/store logos without food) |
| **`empty`** | False-positive count (`0` required) | Latency ms | **`empty_frame_fp == 0`** |
