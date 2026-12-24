# Phase 2 Capability Benchmark Scorecard (Contract #934 M2)

Benchmark SHA-256: `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c`

Missing matrix cells: **0**

## Shelf matrix (26 frames, resolution 640)

| config | model | thinking | pass | recall | naming precision | mean IoU | duplicates | invalid boxes | leaks | FRG_11 FP | kcal MAE | sat MAE | salt MAE | median ms | p95 ms | parse ok | errors |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| shelf-deepseek-v4.1-flash-1214-disabled-single-640 | deepseek-v4.1-flash-1214 | disabled | single | 0.28 | 0.16 | 0.39 | 4 | 0 | 28 | 0 | 46.21 | 1.8 | 41.58 | 24059 | 46881 | 0.77 | 0 |
| shelf-deepseek-v4.1-flash-1214-low-two-pass-640 | deepseek-v4.1-flash-1214 | low | two-pass | 0.13 | 0.08 | 0.15 | 0 | 0 | 0 | 0 | 36.07 | 0.87 | 0.18 | 47998 | 108290 | 0.85 | 0 |
| shelf-deepseek-v4.1-flash-1017-disabled-single-640 | deepseek-v4.1-flash-1017 | disabled | single | 0.29 | 0.19 | 0.36 | 14 | 0 | 41 | 0 | 25.79 | 1.87 | 1.32 | 16524 | 38161 | 0.96 | 0 |

## Menu Still track

| config | model | resolution | dish recall | OCR error rate | parse ok | median ms | errors |
|---|---|---|---|---|---|---|---|
| menu-1214-disabled-single-640 | deepseek-v4.1-flash-1214 | 640 | 0 | 0 | 0.5 | 29267 | 0 |
| menu-1214-disabled-single-1024 | deepseek-v4.1-flash-1214 | 1024 | 0 | 0 | 0.5 | 64481 | 0 |
| menu-1214-disabled-single-1280 | deepseek-v4.1-flash-1214 | 1280 | 0 | 0 | 0.75 | 19585 | 0 |
| menu-1017-disabled-single-1024 | deepseek-v4.1-flash-1017 | 1024 | 0.17 | 0.05 | 1 | 19327 | 0 |

## Recommended Production Config

- Primary shelf config: **shelf-deepseek-v4.1-flash-1017-disabled-single-640** (model deepseek-v4.1-flash-1017, thinking disabled, single, 640px) with recall 0.29, mean IoU 0.36.
- Fallback model: **deepseek-v4.1-flash-1214** (second model in matrix).
- Menu resolution: **menu-1017-disabled-single-1024** (1024px, dish recall 0.17, parse ok 1; 640/1024/1280 tested).
- Prompt fixes: keep explicit per-100 g nutrition hint in Phase 2 evaluation; tighten box rule for duplicate suppression.

## Notes
- Builder ≠ Scorer: raw model outputs are saved in `raw_results.json`; this scorecard is computed deterministically by `scripts/score-capability-phase2.mjs`.
- Nutrition values are scored only where ground truth is non-null (FRG_11 empty frame has 0 GT items and must yield 0 predictions).
