# E20a — Item Reliability Signals (`deepseek/deepseek-v4.1-flash-1214` via Vercel)

- **Logprobs check:** **UNAVAILABLE** — Vercel AI Gateway (`token-pass`) returns `"logprobs": null` for both `stream=false` and `stream=true` (`e20a_logprobs_probe.json`).
- **OCR tool check:** `tesseract` not installed on VPS2; used Sobel `text_edge_density` + model quoted `evidence` field.
- **Labeled items (26 locked v2.6 frames + `gt_additions_v27_overlay.json`):** **`N = 316`** (`correct=119`, `wrong=96`, `hallucinated=101`, error rate `62.3%`).

## 1. Per-Signal AUROC (Higher = Stronger Error Predictor; 1,000× Bootstrap 95% CI)
| Rank | Signal | AUROC (Error vs Correct) | 95% CI | AUROC (Halluc vs Correct) | Flag 10% Err Recall | Flag 20% Err Recall | Flag 30% Err Recall | Flag % for 80% Err |
|---:|---|---:|---|---:|---:|---:|---:|---:|
| 1 | `view_agreement` — 2d: 3-view agreement fraction (1/3 = risk) | **0.8206** | `[0.7802, 0.859]` | 0.6750 | 15.2% | 30.5% | 45.7% | **65.8%** |
| 2 | `verb_conf` — 2a: Verbalized confidence (inverted: low conf = risk) | **0.7858** | `[0.7326, 0.8369]` | 0.6195 | 14.7% | 28.4% | 41.1% | **63.6%** |
| 3 | `cand_count` — 2b: Verbalized candidate count | **0.7366** | `[0.6826, 0.79]` | 0.5861 | 14.2% | 27.4% | 38.6% | **66.1%** |
| 4 | `alt_count` — 2b: Count of top-3 alternative names | **0.7102** | `[0.655, 0.7633]` | 0.5470 | 14.2% | 25.4% | 37.6% | **67.7%** |
| 5 | `evidence_len` — 2c: Evidence string length (short = risk) | **0.7061** | `[0.6452, 0.7642]` | 0.6141 | 13.7% | 24.4% | 38.6% | **68.3%** |
| 6 | `overlap_max_iou` — 2e: Max sibling IoU overlap/occlusion | **0.6129** | `[0.5464, 0.6765]` | 0.4353 | 12.7% | 23.9% | 35.5% | **75.9%** |
| 7 | `has_evidence` — 2c: Quoted visible text/logo present (empty = risk) | **0.6082** | `[0.5604, 0.6563]` | 0.5667 | 13.2% | 27.4% | 37.1% | **78.2%** |
| 8 | `detector_conf` — 2e: Raw YOLO11n SKU-110K conf (low = risk) | **0.6024** | `[0.5426, 0.6635]` | 0.5442 | 11.7% | 24.4% | 34.5% | **75.0%** |
| 9 | `blur_laplacian_var` — 2e: Laplacian sharpness variance (low = blurry) | **0.5883** | `[0.522, 0.6514]` | 0.4793 | 14.7% | 25.9% | 37.6% | **82.0%** |
| 10 | `text_edge_density` — 2e: Sobel edge density OCR proxy (low = no text) | **0.5768** | `[0.5127, 0.64]` | 0.4848 | 14.7% | 25.9% | 38.1% | **83.9%** |
| 11 | `edge_clipped` — 2e: Box touches 2% frame border | **0.5451** | `[0.4853, 0.6]` | 0.5027 | 10.2% | 21.8% | 34.5% | **75.9%** |
| 12 | `crop_area_px` — 2e: Native crop area px² (small = risk) | **0.5081** | `[0.4418, 0.5694]` | 0.6197 | 13.2% | 23.9% | 30.5% | **80.1%** |
| 13 | `crop_min_side_px` — 2e: Native crop min side px (small = risk) | **0.5018** | `[0.4395, 0.5663]` | 0.6073 | 13.7% | 22.3% | 31.0% | **82.0%** |

## 2. Combined Signals — 5-Fold Stratified CV L2 Logistic Regression
- **Best 2-signal combo:** `['view_agreement', 'verb_conf']` → **CV AUROC = 0.8698** (`95% CI [0.8267, 0.9072]`), weights `[1.394, 0.7757]`, **flag `58.5%` to catch 80% of errors**.
- **Best 3-signal combo:** `['view_agreement', 'verb_conf', 'has_evidence']` → **CV AUROC = 0.8758** (`95% CI [0.8331, 0.9136]`), weights `[1.3845, 0.9468, -0.2425]`, **flag `57.9%` to catch 80% of errors**.

## 3. Verbalized Confidence Reliability Table (Baseline `2a`)
| Bin (`verb_conf`) | N | Errors | Error Rate | 95% Wilson CI |
|---|---:|---:|---:|---|
| `[0.25, 0.55]` | 67 | 59 | 88.1% | `[0.7817, 0.9382]` |
| `[0.55, 0.72]` | 69 | 56 | 81.2% | `[0.7039, 0.8865]` |
| `[0.72, 0.88]` | 99 | 59 | 59.6% | `[0.4975, 0.6873]` |
| `[0.88, 0.98]` | 81 | 23 | 28.4% | `[0.1973, 0.3902]` |

## 4. Omission Analysis (Missed Identifiable GT Items)
- Total identifiable GT: `155` · Missed by View 1: **`103`** across `24/26` frames.
- Missed GT covered by unmatched YOLO11n boxes (`conf>=0.15, IoU>=0.25`): **`21/103`**.
- Frame-level AUROC predicting `has_missed_gt`: unmatched YOLO boxes = **`0.4688`** (`[0.04, 0.88]`), 3-view item-count spread = **`0.7604`** (`[0.4, 1.0]`), `max(v2,v3) - v1` = **`0.5729`** (`[0.24, 0.86]`).

## 5. Added Latency & Uniform List-Price Cost per Frame
| Signal Group | p50 (ms) | p95 (ms) | Avg Cost/Frame ($) | Notes |
|---|---:|---:|---:|---|
| `2a–2c` View 1 rich schema | 4625.0 | 12970.0 | $0.002172 | Replaces Arm B tiles (+JSON metadata overhead) |
| `2d` View 2 (zoomed/shifted) | 1053.5 | 9468.8 | $0.001173 | Parallel w/ View 1 (extra cost only when run) |
| `2d` View 3 (macro/wide) | 1289.0 | 14966.0 | $0.000571 | Parallel w/ View 1 |
| `2e` Objective crop/blur/YOLO | ~18 | ~45 | $0.000000 | Local CPU (`numpy`/`PIL` + cached YOLO) |
