# #974 Follow-Up Audit — v2.6 Ground-Truth, Miss Audit & Dual-Level Ceiling Rescore

Locked Benchmark v2.6 manifest SHA-256: `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c`
No production code changed. Artifacts in this folder (`audit_v26_ceiling/`); flagged-crop contact sheet uploaded outside git to `gdrive:Share/Live food camera/benchmark/phase2_results/audit_v26_ceiling/flagged_crops_contact_sheet.jpg`.

## Task 1 — Source frame & crop-size diagnostics
- All **26/26 frames are 1080×1920** (from `live_food.mp4` 166.4 MB, `Original_video/Bread.mp4` 40.1 MB, `Biscuit.mp4` 53.2 MB, `Frozen.mp4` 49.0 MB on Drive).
- Native crop pixel parity 184/184 within ±2px of `crops/*.jpg`. Only **4/184** crops have short edge <60px (min 48px, median 167px, max 643px).
- deepseek-v4.1-flash-1214 Track 2 recall by native crop size:
  - Short edge: `<120px` **(38 items) 0.500**; `120–250px` **(112) 0.598**; `>250px` **(34) 0.382**.
  - Long edge: `<120px` **(10) 0.700**; `120–250px` **(82) 0.652**; `>250px` **(92) 0.419**.
- 44×44 top-left number badge: 28/89 missed items had geometric badge-footprint overlap with the crop area (max 1.69% of crop), but **0 missed crops had readable brand text/logos inside the badge footprint** (visual review of all 28; overlap lands on background/packaging edge/fine print/barcode/non-text areas).

## Task 2 — Cleaned answer key (flag, not delete)
- Explicit `Unidentified*` GT rows: **29/184** (15.8%).
- Additional visually unidentifiable / wrong-label rows found inspecting all 184 crops: **39/184** (slivers, empty wall, glare/blur, back-of-pack with no readable clue, unlabelled containers, multi-product boxes, and GT label/box mismatches such as Chinese paste called jam, Snickers box labelled Mars, Magnum box labelled L'Angelys, Franchard pâté tins labelled ice cream).
- Total flagged: **68/184** → **Cleaned identifiable subset N_clean = 116/184** → **estimated human ceiling = 63.0%** on these 1080×1920 video frames.
- Details: `unidentifiable_gt.json` / `unidentifiable_gt.md`; contact sheet on Drive.

## Task 3 — All ~60 named deepseek-1214 missing items (run 1)
- Run-1 misses: **85** = **23 explicit `Unidentified*` rows** + **62 named GT misses** audited visually (every one; table in `miss_audit_60_named.json` / `.md`).
- **5-bucket breakdown of the 62 named misses:**
  | Bucket | Count | % |
  |---|---:|---:|
  | `gt_wrong_or_unidentifiable` | 26 | 41.9% |
  | `model_genuinely_wrong` | 11 | 17.7% |
  | `level_of_detail_mismatch` | 10 | 16.1% |
  | `alias_too_strict` | 8 | 12.9% |
  | `grid_bleed_or_badge_occluded` | 7 | 11.3% |

## Task 4 — Single isolated crop (no badge) vs 3×3 grid (10 calls)
- `deepseek-v4.1-flash-1214` on OpenKodo (`reasoning_effort:none`, `json_object`, `max_tokens:1024`), 10 native crops, no badge: **changed 10/10 labels; fixed exact-GT identity on 3/10**.
- Fixed by single crop: `FRG_07#2` Delhaize Poivrons (grid bleed → exact), `FRZ_01#14` Ferrero Collection (grid misread → exact), `FRG_03#2` SUNQUEEN salad (grid bleed → exact).
- `FRZ_04 #1/#4`: single crop broke repeated `Kartoffelchips` bleed but still wrong (`Roisette candy` / `chocolate chip cookies`) — small blurry/upside-down crop remains unreadable.
- `FRZ_01 #12/#15/#16` (owner-named bleed cases): single crops still return Magnum / Extrême Vanilla / unidentified → crop content itself is the neighbouring product (GT box/label mismatch), not grid bleed.
- Oasis Tropical still misread as Monster Energy with single crop → genuine model error.
- Raw + summary: `single_crop_ab.json` / `.md`.

## Task 5 — Dual-level rescore on cleaned GT (Track 2 and Track 1)
Cleaned N_clean = 116/184; Exact SKU (`aliases_all26_fixed.json`) vs Product Type (`product_type_aliases.json`, nutrition-equivalent).

### Track 2 (all 26 frames / 30 grids / 2 repeats)
| Model | Level | All 184 | Cleaned overall | Home | Close-up | Wide-dense |
|---|---|---|---|---|---|---|
| deepseek-v4.1-flash-1214 | Exact SKU | 0.5598 | **0.7931** | 0.4839 | 0.9000 | 0.9067 |
| deepseek-v4.1-flash-1214 | Product Type | 0.6658 | **0.8707** | 0.7258 | 1.0000 | 0.9133 |
| gemini-3.5-flash-lite | Exact SKU | 0.5625 | **0.8060** | 0.6290 | 0.8500 | 0.8733 |
| gemini-3.5-flash-lite | Product Type | 0.6005 | **0.8103** | 0.6935 | 0.6500 | 0.8800 |
| deepseek-v4.1-flash-1017 | Exact SKU | 0.5272 | **0.7371** | 0.4677 | 0.5500 | 0.8733 |
| deepseek-v4.1-flash-1017 | Product Type | 0.6549 | **0.8621** | 0.7097 | 0.7500 | 0.9400 |

### Track 1 (existing 10-frame whole-frame 1024px, box-centre + alias; failures = misses)
| Model | Level | All GT | Cleaned overall | Home | Close-up | Wide-dense |
|---|---|---|---|---|---|---|
| deepseek-v4.1-flash-1214 | Exact SKU | 0.1299 | **0.1771** | 0.3333 | 0.1000 | 0.1552 |
| deepseek-v4.1-flash-1214 | Product Type | 0.1753 | **0.2604** | 0.2222 | 0.2000 | 0.2931 |
| gemini-3.5-flash-lite | Exact SKU | 0.1623 | **0.2604** | 0.5556 | 0.0500 | 0.2414 |
| gemini-3.5-flash-lite | Product Type | 0.1818 | **0.2813** | 0.5000 | 0.0500 | 0.2931 |
| deepseek-v4.1-flash-1017 | Exact SKU | 0.1753 | **0.2396** | 0.5556 | 0.0500 | 0.2069 |
| deepseek-v4.1-flash-1017 | Product Type | 0.1948 | **0.2708** | 0.4444 | 0.1000 | 0.2759 |

Full outputs: `rescore_scores.json`, `summary.md`, `product_type_aliases.json`.

## Task 6 — Conclusion & Recommendation
1. **Miss gap (62 named 1214 misses):** 41.9% GT wrong/unidentifiable, 17.7% model genuinely wrong, 16.1% level-of-detail/variant, 12.9% alias too strict, 11.3% grid bleed (badge covered 0 readable logos).
2. **Estimated human ceiling on these 1080×1920 frames:** **116/184 = 63.0%** identifiable GT (68 rows flagged: 29 explicit Unidentified + 39 visually unidentifiable/wrong-label).
3. **Cleaned recall:** Track 2 Exact-SKU 0.737–0.806 vs Product-Type 0.810–0.871; Track 1 Exact-SKU 0.177–0.260 vs Product-Type 0.260–0.281. Biggest gap is oracle crop (Track 2) vs whole-frame (Track 1) — localization + crop resolution.
4. **A/B verdict:** Removing grid packing/badge fixed 3/10 tested cases (all grid-bleed/confusion); 7/10 remained wrong/misread (GT mismatch, blur/rotation, genuine model error) — grid packing is a real but secondary defect.
5. **Main remaining blocker:** **photo capture / crop readability** (1080p video frames give only a 63.0% human-identifiable answer-key ceiling; 68 unidentifiable/wrong GT rows, many tiny/glare/back-of-pack crops) — next is **Stage-1 localization** (Track 1 whole-frame exact recall 0.18–0.26 vs Track 2 oracle crop 0.74–0.81 shows localization/tiling/YOLO detector is the main *model-side* blocker); **grid-packing removal** is a cheap worthwhile fix (7/62 misses; 3/10 A/B fixes) but not the primary blocker. Recommend 12 MP closer stills/pan + tiling/YOLO Stage-1 localization + removing 3×3 grid packing, and cleaning/flagging the 68 GT rows before the next benchmark.
