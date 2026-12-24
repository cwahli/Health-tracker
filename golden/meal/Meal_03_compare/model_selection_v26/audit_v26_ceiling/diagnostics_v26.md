# Task 1 — Source Frame & Crop-Size Diagnostics

- Native frames: **26/26 are 1080x1920** (matching original videos on Drive: `live_food.mp4`, `Original_video/Bread.mp4`, `Biscuit.mp4`, `Frozen.mp4`).
- Crop parity: projected native pixel size matches `crops/*.jpg` actual size within ±2px for **184/184** (mismatches: 0).
- Short edge: min 48px, median 167px, max 643px; <60px: **4**; <120px: 38; 120–250px: 112; >250px: 34.
- Long edge: min 96px, median 252px, max 1075px; <120px: 10; 120–250px: 82; >250px: 92.

## deepseek-v4.1-flash-1214 Track 2 recall by native crop pixel size

| Dimension | Bucket | Items | Recall (both repeats) | Run 1 | Run 2 |
|---|---|---:|---:|---:|---:|
| short_edge | <120px | 38 | 0.5 | 0.4737 | 0.5263 |
| short_edge | 120-250px | 112 | 0.5982 | 0.5982 | 0.5982 |
| short_edge | >250px | 34 | 0.3824 | 0.4118 | 0.3529 |
| long_edge | <120px | 10 | 0.7 | 0.7 | 0.7 |
| long_edge | 120-250px | 82 | 0.6524 | 0.6585 | 0.6463 |
| long_edge | >250px | 92 | 0.4185 | 0.413 | 0.4239 |

## 44×44 top-left badge overlap check

- Missed 1214 crops checked: **89**.
- With geometric overlap between the 44×44 badge footprint and the crop area: **28** (max overlap 1.69% of crop area).
- **Readable brand text/logos occluded by badge: 0** (visual review of all 28 overlapping corners; footprint lands on background/packaging edge/fine print/barcode/non-text areas).

| Frame # | GT name | Crop px | Overlap px in crop | % of crop |
|---|---|---|---|---:|
| FRZ_04#5 | Unidentified frozen pastry bags | 114x115 | 0,0,15,15 | 1.69% |
| FRZ_01#16 | Extrême Café | 130x127 | 0,0,17,16 | 1.62% |
| FRZ_02#4 | Auchan Vanille Chocolat | 216x221 | 0,0,27,29 | 1.62% |
| FRG_04#5 | Packaged food (brown lidded box) | 390x403 | 0,0,47,53 | 1.57% |
| FRG_12#1 | Bocal confiture (couvercle quadrillé) | 238x250 | 0,0,27,33 | 1.49% |
| FRG_10#4 | Frozen vegetable pack 1 kg (left) | 420x457 | 0,0,42,60 | 1.3% |
| BRD_01#8 | Unidentified clear-wrapped loaf | 112x125 | 0,0,10,16 | 1.17% |
| FRG_10#7 | Unidentified dark frozen bag | 216x192 | 0,0,28,16 | 1.13% |
| FRG_03#5 | Par Amour du Goût jar | 238x211 | 0,0,31,18 | 1.11% |
| BSC_02#5 | LU Lait & Chocolat | 147x167 | 0,0,12,22 | 1.07% |
