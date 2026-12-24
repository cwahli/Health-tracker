# Capability Benchmark — Phase 1 / 1.5 (Reference Inventory, no model tests)

**Contract:** #934 (Milestone 1.5 follow-up)  
**Branch:** `task/934-bg-refine-90pct-gates` (not merged to `main`)  
**Date:** 2026-12-24  
**Status:** Phase 1.5 done. **No Phase 2 model accuracy/latency evaluation was run.**

## Scope

Phase 1 built the benchmark: 26 stills across the 4 source videos and a first-pass
reference inventory, uploaded to `Live food camera/benchmark/`.

Phase 1.5 audited that inventory against the native frames and rebuilt it. Every box,
crop, weight and macro below is from the v2 pass; v1 is superseded.

## Source videos (native-resolution, downloaded temporarily then deleted after extraction)

| Video | Source (Drive) | Duration | Native probe | Stills |
|---|---|---:|---|---:|
| `live_food.mp4` | `Live food camera` (`1bKYPkLNrbMop3eIB8-HWu0LNf9G8yGAy`) | 66.48 s | 1920x1080 stored / portrait -90, 30 fps | 12 |
| `Frozen.mp4` | `Original_video` (`1uTLsrs9hA29pG183CC7n6wCOOrXhcvlq`) | 19.54 s | 1920x1080 / portrait -90 | 5 |
| `Biscuit.mp4` | `Original_video` | 20.90 s | 1920x1080 / portrait -90 | 5 |
| `Bread.mp4` | `Original_video` | 15.89 s | 1920x1080 / portrait -90 | 4 |

All 4 MP4s were deleted after extraction; Phase 1.5 reused the 26 existing Drive stills
and never re-downloaded a video.

## v2 reference inventory

| Metric | v1 | v2 |
|---|---:|---:|
| Inventory rows | 267 | **144** |
| Unique products | 161 | **124** |
| Crop files | 0 | **144** (1:1 with rows) |
| `verified_label` | 0 | **64** |
| `estimated_pack` | 209 | **51** |
| `owner_check_needed` | 58 | **29** |
| Rows with weight + nutrition | ~42 | **144** |

`FRG_11` stays the intentional `empty_0` control: 0 items, 0 crops.

Density is derived from the row count, not hand-set: `empty_0` ×1, `low_1_4` ×8,
`medium_5_10` ×16, `dense_11_plus` ×1.

## v1 → v2 corrections

| Frame / scope | v1 defect | v2 correction |
|---|---|---|
| FRZ_02 | Ambient grocery items hallucinated in a frozen aisle; broad duplicated boxes | Rebuilt from the native frame: 8 real frozen SKUs (Franchardise, Auchan Bio pots, Mignardises, Vanille Chocolat, Mars, Snickers, Bâtonnets, Extrême sorbet) |
| BSC_03 | 25× repetition loop of one product | 10 distinct SKUs, one box per real pack |
| BSC_01 | Invented "Menuiserie" item | 9 real Auchan / Loacker / Milka SKUs |
| BSC_02 | "Génisse" ×10 plus split duplicate SKUs | 7 distinct génoise / barquette / LU SKUs, duplicates collapsed |
| BSC_04 | Invented "Chips Ahoy" + 10 × "Generic Cookies" | 4 real SKUs (Granola, Granola Cookies, Auchan Cookies Chocolat, bio granola) |
| BRD_01–04 | Repeated SKUs, "Boulangère Pavoine" typo | Deduped bread SKUs (19 rows), La Boulangère spelled correctly |
| FRG_01–12 | Frame/box mismatches, wrong `density_class`, non-food rows | All boxes rebuilt from the native frames; water pitcher and container lid dropped; density recomputed |
| All supermarket rows | ~225 rows with no weight and no nutrition | Full-pack weight + kcal/100 g + sat fat + salt on every row, totals computed in code |
| All | Crop filenames drifted from inventory rows | Crops re-cut from the final boxes; crop count == row count |

## Verification (programmatic, all passing)

- Crop file count equals inventory row count — 144 = 144, 0 missing, 0 orphan.
- Every row has `weight_g_or_ml`, `kcal_per_100g`, `total_calories_kcal`, `saturated_fat_g`, `salt_g` — no nulls, no `unknown`.
- `total_calories_kcal == weight × kcal_per_100g / 100` within ±15% for every row.
- No two boxes in a frame exceed IoU 0.65 (no pre-petition/duplicate boxes).
- Every box is at least 25 px on both sides at native 1080×1920.
- No freezer frame holds eggs, pâté, rillettes, cassoulet or ambient Mars/Snickers bars.
- No v1 regressions: no `Menuiserie`, `Génisse`, `Chips Ahoy`, `Generic Cookies`, `Boulangère Pavoine`.
- `density_class` recomputed from `distinct_food_count` for all 26 frames.

## Visual verification (this pass)

Unlike v1, this farm's Read tool renders images, so every frame was inspected directly:
all 26 native stills plus the 4 annotated box sheets and 4 crop-gallery sheets were looked
at, and boxes were corrected against what is actually on the shelf (FRG_02, FRG_04, FRG_05,
FRG_08, FRG_09, FRG_10, FRG_12 and FRZ_02 were all re-cut after inspection). Two non-food
rows were dropped because the crop showed a water pitcher and a container lid.

## Honesty / limits

- `verified_label` means brand and product were readable on the pack; it does **not** mean the
  nutrition panel was legible. Only 64 rows reach that bar from shelf distance.
- `estimated_pack` rows are identified products carrying the standard FR/EU pack weight and
  macro values for that exact SKU. `owner_check_needed` rows are genuinely ambiguous
  (generic bags, unreadable jars) — 29 of them, each with a note.
- Freezer bags of loose produce/meat are partly occluded by plastic wrap; those weights are
  standard-bag estimates, flagged accordingly.
- No Phase 2 model evaluation, no latency or accuracy run, no Gemini calls in this pass.

## Drive upload (verified with `rclone lsf`)

`Live food camera/benchmark/`:

- `crops/*.jpg` — 144
- `images/*.jpg` — 26 (untouched)
- `review_sheets/` — `annotated_01..04`, `crops_01..04`, `sheet_01..04` (12)
- `benchmark_inventory.xlsx` (7 sheets, incl. `Changelog_v1_to_v2`)
- `image_scenarios.csv`, `per_image_inventory.csv`, `master_food_catalog.csv`
- `benchmark_manifest.json`, `README_owner_review.md`

## Next (Phase 2, only after owner approval)

Run candidate vision models against the owner-approved benchmark for accuracy + latency.
Do not start until the owner confirms this reference inventory.
