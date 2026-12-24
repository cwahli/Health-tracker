# Task 5 — Dual-Level Rescore on Cleaned GT (Track 2 + Track 1)

- Cleaned identifiable GT subset: **N_clean = 116 / 184** (flagged=68; ceiling 63.0%).
- Levels: **Exact SKU** (`aliases_all26_fixed.json`) vs **Product Type** (`product_type_aliases.json`, nutrition-equivalent).
- Track 2: all 26 frames / 30 grids / 2 repeats. Track 1: saved 10-frame whole-frame 1024px calls (2 repeats), with box-centre-inside-GT-box + alias requirement.
- Group mapping: Home = all FRG_* non-empty frames; Close-up = BRD_04, BSC_04, FRZ_04; Wide-dense = remaining supermarket frames (BRD_01, BSC_03, FRZ_01 included; Track 1 has only the original 10-frame groups).

## Track 2 — Cleaned GT (N_clean=116) and All-184 recall at both levels

| Model | Level | All 184 overall | Cleaned overall | Cleaned Home | Cleaned Close-up | Cleaned Wide-dense |
|---|---|---|---|---|---|---|
| deepseek-v4.1-flash-1214 | Exact SKU | 0.5598 (206/368) | 0.7931 (184/232) | 0.4839 | 0.9 | 0.9067 |
| deepseek-v4.1-flash-1214 | Product Type | 0.6658 (245/368) | 0.8707 (202/232) | 0.7258 | 1 | 0.9133 |
| gemini-3.5-flash-lite | Exact SKU | 0.5625 (207/368) | 0.806 (187/232) | 0.629 | 0.85 | 0.8733 |
| gemini-3.5-flash-lite | Product Type | 0.6005 (221/368) | 0.8103 (188/232) | 0.6935 | 0.65 | 0.88 |
| deepseek-v4.1-flash-1017 | Exact SKU | 0.5272 (194/368) | 0.7371 (171/232) | 0.4677 | 0.55 | 0.8733 |
| deepseek-v4.1-flash-1017 | Product Type | 0.6549 (241/368) | 0.8621 (200/232) | 0.7097 | 0.75 | 0.94 |

## Track 1 — Cleaned GT (10-frame subset) and All-184 recall at both levels

| Model | Level | All GT overall | Cleaned overall | Cleaned Home | Cleaned Close-up | Cleaned Wide-dense |
|---|---|---|---|---|---|---|
| deepseek-v4.1-flash-1214 | Exact SKU | 0.1299 (20/154) | 0.1771 (17/96) | 0.3333 | 0.1 | 0.1552 |
| deepseek-v4.1-flash-1214 | Product Type | 0.1753 (27/154) | 0.2604 (25/96) | 0.2222 | 0.2 | 0.2931 |
| gemini-3.5-flash-lite | Exact SKU | 0.1623 (25/154) | 0.2604 (25/96) | 0.5556 | 0.05 | 0.2414 |
| gemini-3.5-flash-lite | Product Type | 0.1818 (28/154) | 0.2813 (27/96) | 0.5 | 0.05 | 0.2931 |
| deepseek-v4.1-flash-1017 | Exact SKU | 0.1753 (27/154) | 0.2396 (23/96) | 0.5556 | 0.05 | 0.2069 |
| deepseek-v4.1-flash-1017 | Product Type | 0.1948 (30/154) | 0.2708 (26/96) | 0.4444 | 0.1 | 0.2759 |

## Key observations

- Product-Type rescore credits nutrition-equivalent brand/flavour/variant mismatches; Exact-SKU is the strict identity ceiling.
- Cleaned-GT rescore removes unidentifiable/wrong-label rows from the denominator (N_clean=116/184), exposing the true floor of visual identifiability on these 1080×1920 video frames.
- Track 1 (whole-frame 1024px) vs Track 2 (oracle crop grids): gap shows localization/crop-oracle advantage vs whole-frame detection/box-centre constraint.
