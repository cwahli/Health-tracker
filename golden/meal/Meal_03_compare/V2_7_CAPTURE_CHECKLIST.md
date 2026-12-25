# Benchmark v2.7 — One-Page Phone Capture Checklist

**Goal:** Test **frozen Pipeline v0** (no tuning before the first scored run!) on **real full-resolution phone stills** across **all 6 food scene types + empty negative control**. Target: **≥90% per scene type** (never a single blended score).

## General Phone Settings (All Scenes)
- **Camera mode:** Native 12 MP photo still (not video frame grabs, not screenshots). Disable heavy portrait blur and wide-angle `0.5×` distortion.
- **Lighting:** Avoid shooting straight into overhead glare (glass freezers, glossy menus/posters). Shift slightly off-axis (~10–20° angle) until labels are legible without whiteout bands.
- **Focus & sharpness:** Tap to focus on text/labels, hold steady for 0.5 s until sharp, avoid motion blur.
- **Resolution:** Keep original native JPEG/HEIC files (no messaging-app compression); upload originals straight to `gdrive:Share/Live food camera/benchmark/v27_raw/`.
- **Framing rule:** One primary scene per photo; do **not** crop or edit after capture.

| Scene | Count | Distance & Framing | Angle | Distractors / Controls to Include |
|---|---:|---|---|---|
| **`shelf`** (supermarket aisle / chiller / freezer) | **6–8** (2 bread, 2 biscuit/snack, 2 frozen glass-door, 0–2 ambient chiller) | **1.0–1.5 m** medium close-up showing **6–12 distinct products** (at least 1 shelf edge visible). Add **1 wider shot** (~2 m) only to test fallback prompt. | Straight-on or **15° off-axis** on glass doors to kill glare lines. | Shelf price tags, promo stickers, shelf dividers, adjacent non-food bay item (e.g. foil/wrap) if naturally present. |
| **`fridge`** (home fridge / freezer interior) | **6–8** (mix of open door, middle shelf, crisper/door rack, freezer drawer) | **0.5–1.0 m**, door wide open, internal light on. **Rotate front-facing labels** on 2–3 photos; leave 1–2 messy/unlabelled **realistic** shots to test UX fallback. | Slightly downward (10–25°). | Empty jars/containers, fridge racks, plastic wrap, water filter, condiment lids without text. |
| **`menu`** (printed restaurant/café/takeaway menu) | **4–5** (single-page dense, 2-column, drink/dessert list, laminated) | **30–50 cm**, menu fills **85–95%** of frame, all 4 corners inside image. Flat on table or held steady. | **0° perpendicular** (no keystone skew). Slight shift only if laminated glare hits text. | Section headers, phone numbers, addresses, prices, combo footnotes, QR codes, table edge/napkins. |
| **`brochure`** (supermarket promo flyer / folded catalog / leaflet) | **4–5** (single-page grocery flyer, 2-page spread, product-photo + price grid) | **30–50 cm**, flyer fills **85–95%** of frame. Keep tiny captions legible in native still. | **0° perpendicular**, even ambient light (no harsh flash hotspot). | Discount badges (`-30%`, `2+1`), store logos, loyalty-card ads, **non-food promo boxes** (detergent/pet/kitchenware — GT must exclude!). |
| **`table`** (restaurant / home table with plated dishes & drinks) | **5–6** (solo meal 2–3 items, shared spread 5–8 dishes, buffet/tray) | **60–90 cm**, capture all dishes & glasses on the table in one frame without clipping rim items. | **35–55° elevated** (mix 1 top-down `90°` shot). | Cutlery, plates, napkins, phone, condiment bottles, menus in background, empty bowls/cups, hands. |
| **`poster`** (street / storefront / food-court wall poster or banner) | **4–5** (outdoor shop window poster, indoor food-court board, vertical standee, multi-photo banner) | **1.5–3.0 m**, poster fills **60–85%** of frame. Capture readable dish names & product photos. | **0–15°** straight-on (avoid extreme oblique perspective). Watch for glass reflections. | Street clutter, awning/poles, restaurant signage, non-food ads, prices/hours, passers-by. |
| **`empty`** (negative control — zero edible food) | **3** (empty fridge shelf, non-food supermarket bay [soap/tissue], bare table/utensils) | **0.8–1.5 m**, same lighting as real scenes. | Straight-on or natural dining angle. | Empty tubs, bottles of cleaner, paper towels, plates with only cutlery, non-food signage. |

## Total Capture Target
- **32–40 photos** (~20 minutes of phone time in one grocery trip + one meal + home fridge).
- **Acceptance before scoring:** Every `v2.7` image is checked once visually for orientation, native pixel size (`≥ 2000 px` long edge preferred), and **no accidental PII/faces/receipts**.

## Naming Convention
`v27_<scene>_<nn>.jpg` — e.g. `v27_shelf_01.jpg`, `v27_fridge_03.jpg`, `v27_menu_02.jpg`, `v27_brochure_01.jpg`, `v27_table_04.jpg`, `v27_poster_02.jpg`, `v27_empty_01.jpg`.

## Quick Shoot-Day Checklist
- [ ] Clean camera lens before shooting.
- [ ] 6–8 `shelf` (bread / biscuit / frozen glass-door)
- [ ] 6–8 `fridge` (home fridge shelves + freezer drawer)
- [ ] 4–5 `menu` (fill frame, flat, zero glare)
- [ ] 4–5 `brochure` (grocery promo flyer w/ mixed food & non-food)
- [ ] 5–6 `table` (plated dishes + drinks + cutlery distractors)
- [ ] 4–5 `poster` (street/food-court food posters or banners)
- [ ] 3 `empty` (zero-food negative controls)
- [ ] Upload **original** files (no compression) to Drive `benchmark/v27_raw/`

## Paired Still vs. Video Capture (Head-to-Head Comparison)
To score **still vs. short video** on the **exact same scene & GT items**, capture **2 paired sets** back-to-back under identical lighting:

| Pair | Still File | Video File (5–10 s) | How to Shoot the Video |
|---|---|---|---|
| **1 `shelf` pair** | `v27_shelf_pair01_still.jpg` | `v27_shelf_pair01_video.mp4` | Start at the still's framing, hold 1 s, then **slowly pan / shift 10–20° left→right** (5–10 s total, 1080p or 4K, 30 fps, avoid whip-pan blur). Keep the exact same products in view. |
| **1 `fridge` pair** | `v27_fridge_pair01_still.jpg` | `v27_fridge_pair01_video.mp4` | Start at the still's framing, hold 1 s, then **slowly tilt/angle 10–20°** around glare/occlusions (5–10 s total, steady hands). Do not move items between the still and the video. |

- Both files in a pair share the **exact same GT item list** in `benchmark_v27_manifest.json` (`pair_id: "shelf_pair01"` / `"fridge_pair01"`), so recall, precision, latency, and cost compare **1:1 still vs. video**.
- [ ] 1 paired `shelf` still + 5–10 s video (`v27_shelf_pair01_still.jpg` + `v27_shelf_pair01_video.mp4`)
- [ ] 1 paired `fridge` still + 5–10 s video (`v27_fridge_pair01_still.jpg` + `v27_fridge_pair01_video.mp4`)
