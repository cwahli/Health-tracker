# Capability Benchmark — Phase 1 (Reference Inventory, no model tests)

**Contract:** #934 (Milestone 1.5 follow-up)  
**Branch:** `task/934-bg-refine-90pct-gates` (not merged to `main`)  
**Date:** 2026-12-24  
**Status:** Phase 1 only. **No Phase 2 model accuracy/latency evaluation was run.**

## Scope
Build a curated still-image benchmark across all 4 source videos, produce a complete reference ground-truth inventory for owner review, and upload everything to `Live food camera/benchmark/` (sibling to `Original_video/`).

## Source videos (native-resolution, downloaded temporarily then deleted after extraction)
| Video | Source (Drive) | Duration | Native probe | Extracted stills |
|---|---|---:|---|---:|
| `live_food.mp4` | `Live food camera` (`1bKYPkLNrbMop3eIB8-HWu0LNf9G8yGAy`) | 66.48 s | 1920x1080 stored / portrait -90, 30 fps | 12 |
| `Frozen.mp4` | `Original_video` (`1uTLsrs9hA29pG183CC7n6wCOOrXhcvlq`) | 19.54 s | 1920x1080 / portrait -90 | 5 |
| `Biscuit.mp4` | `Original_video` | 20.90 s | 1920x1080 / portrait -90 | 5 |
| `Bread.mp4` | `Original_video` | 15.89 s | 1920x1080 / portrait -90 | 4 |

All 4 MP4s deleted from `/tmp/opencode/cap-bench/videos/` immediately after extraction; `df -h /` verified healthy (11G free).

## Curated stills (26 total, native-res JPEG q=92, sharpness-selected within ±0.8 s window)

### live_food (12) — full scenario coverage
| image_id | t (s) | angle | density | foods | coverage |
|---|---:|---|---|---:|---|
| FRG_01 | 3.3 | frontal | medium_5_10 | 4 | door packs (olives/cheese/cured meat) |
| FRG_02 | 6.2 | frontal | dense_11_plus | 8 | top-shelf jars/condiments/saucisson |
| FRG_03 | 9.9 | frontal | medium_5_10 | 4 | cheesecake/containers/produce pouch |
| FRG_04 | 11.4 | angled | low_1_4 | 3 | cans shelf (Coca-Cola/Orangina/cake) |
| FRG_05 | 13.6 | revisit | dense_11_plus | 5 | top-shelf jars angled revisit |
| FRG_06 | 23.5 | top_down | medium_5_10 | 2 | freezer fish/chicken drawer |
| FRG_07 | 30.5 | top_down | low_1_4 | 2 | freezer red mixed-veg/fries bag |
| FRG_08 | 38.3 | top_down | medium_5_10 | 2 | freezer white-lid / green-veg transition |
| FRG_09 | 40.4 | top_down | medium_5_10 | 2 | freezer green vegetable packs |
| FRG_10 | 48.2 | top_down | medium_5_10 | 3 | freezer mushrooms/meat/shrimp drawer |
| FRG_11 | 53.4 | frontal | empty_0 | 0 | **empty-panel control (no food)** |
| FRG_12 | 64.8 | revisit | dense_11_plus | 6 | top-shelf jars final revisit |

### Frozen (5)
| image_id | t (s) | angle | density | foods | coverage |
|---|---:|---|---|---:|---|
| FRZ_01 | 2.2 | wide_aisle | dense_11_plus | 22 | ice cream/desserts bay, glass glare |
| FRZ_02 | 5.6 | wide_aisle | dense_11_plus | 23 | frozen potato/fries section |
| FRZ_03 | 10.8 | angled | dense_11_plus | 4 | frozen fish/seafood section |
| FRZ_04 | 14.8 | close_up | dense_11_plus | 10 | mixed frozen meals closer bay |
| FRZ_05 | 18.1 | angled | dense_11_plus | 9 | end-of-aisle mixed products |

### Biscuit (5)
| image_id | t (s) | angle | density | foods | coverage |
|---|---:|---|---|---:|---|
| BSC_01 | 1.6 | wide_aisle | dense_11_plus | 16 | BN/Oreo/chocolate biscuit start |
| BSC_02 | 6.8 | wide_aisle | dense_11_plus | 17 | genoise/Knoppers/cakes section |
| BSC_03 | 9.9 | angled | dense_11_plus | 30 | Cadbury Fingers/LU mid-aisle (dense wall) |
| BSC_04 | 14.8 | close_up | dense_11_plus | 14 | dense biscuit wall close-up |
| BSC_05 | 18.8 | angled | dense_11_plus | 11 | end section different brands |

### Bread (4)
| image_id | t (s) | angle | density | foods | coverage |
|---|---:|---|---|---:|---|
| BRD_01 | 2.6 | wide_aisle | dense_11_plus | 17 | wholemeal/sandwich bread section |
| BRD_02 | 6.4 | frontal | dense_11_plus | 26 | Harrys American/brioche/pain de mie |
| BRD_03 | 9.8 | angled | dense_11_plus | 17 | pain de mie/toast angled |
| BRD_04 | 14.6 | close_up | medium_5_10 | 10 | end-of-aisle mixed bread types |

## Reference inventory (Phase 1)
- Total inventory rows: **267**
- Unique foods (deduped): **161**
- `owner_check_needed`: **58**
- `estimated_pack`: **209**
- `verified_label`: **0** (no nutrition panel was readable from shelf-distance stills; names readable but nutrition unverified)

`live_food` rows are curated from verified M0b/M1.5 ground-truth groups (`golden/meal/Meal_03_compare/scorer_m0b/grade-scan.mjs` + Milestone 1.5 report) with best-effort standard-pack nutrition; all flagged for owner verification. Supermarket rows were assembled with VLM label-read assist (OpenKodo `deepseek-v4.1-flash-1017`, same project endpoint, reference extraction only — not Phase 2 benchmarking) and carry `estimated_pack` / `owner_check_needed` where nutrition is not readable.

## Honesty / limits
- The executing model cannot render images via the Read tool in this harness, so "visual inspection" was performed by VLM label-read assist + M0b/M1.5 ground-truth cross-check. Owner review is required.
- Nutrition (full-pack kcal / saturated fat / salt) is mostly **estimated/unknown** for supermarket shelf shots because nutrition panels are not visible at shelf distance. All such rows are flagged.
- BSC_03 VLM response was truncated; 30 items were salvaged from partial JSON (flagged by normal review flow).
- No Phase 2 model evaluation, no latency/accuracy benchmark, no Gemini calls in this pass.

## Drive upload (verified)
Uploaded to `Live food camera/benchmark/` (folder `1bKYPkLNrbMop3eIB8-HWu0LNf9G8yGAy`), verified with `rclone lsf --recursive`:
- `benchmark/images/*.jpg` (26)
- `benchmark/review_sheets/*.jpg` (4)
- `benchmark/benchmark_inventory.xlsx`
- `benchmark/image_scenarios.csv`
- `benchmark/per_image_inventory.csv`
- `benchmark/master_food_catalog.csv`
- `benchmark/benchmark_manifest.json`
- `benchmark/README_owner_review.md`

## Next (Phase 2, only after owner approval)
Run candidate vision models against the owner-approved benchmark for accuracy + latency. Do not start until owner confirms the reference inventory.
