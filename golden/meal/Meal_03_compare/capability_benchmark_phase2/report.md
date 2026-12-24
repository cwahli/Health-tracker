# M2 Phase 2 Capability Benchmark Scorecard — Live-Video Override (#974 / Contract #934)

- Locked Benchmark v2.6 manifest SHA-256: `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c`
- Independent deterministic scorer: `scripts/score-capability-phase2.mjs` (Builder ≠ Scorer)
- Wall clock: **254.7s** (owner budget ≤ 300s); raw cells: **107**
- Production transport: `response_format: json_object` + `thinking: disabled` + `reasoning_effort: none` + `stream: true` + `max_tokens: 4096`; items-first lean single-pass via `foodCompareLiveSinglePassSystemInstruction`.
- 3-frame fail-fast gate (`BRD_01`, `FRG_01`, `FRZ_01`): median > 15,000ms or TTFI > 8,000ms ⇒ `DISQUALIFIED_LIVE_LATENCY` (no expansion).
- Default Gemini RPD burned: **0** (`--include-gemini` opt-in, off in this run).
- Nutrition MAE/MAPE restricted strictly to non-null GT rows (112/184).

## Recommended Production Config

- **Winner:** `shelf-1017-none-single-512` (NEAR_SLA, composite 0.475)
- Primary model: `openkodo/deepseek-v4.1-flash-1017`, thinking effort: `none`, shelf resolution: `512px`, pass mode: `single`
- Fallback model: `openkodo/deepseek-v4.1-flash-1214`; menu stills: `1024px`; 0 Gemini RPD when OpenKodo key is present.
- Menu still track best: `menu-1214-none-single-1024` @ 1024px (parse 0.5, dish recall 0.093, OCR error 0.118)

Winner chosen by Live-Video SLA Gate (NEAR_SLA) + composite score (0.475), never raw recall: median=7188.5ms, TTFI=2638ms, p95=12001ms, scans/min=8.347, recall=0.288, FRG_11 FP=0, leaks=0, duplicates/frame=0, parse=0.885, %IoU>=0.50=64.151.

## Live-Video SLA Gate (every shelf config)

| Config | TTFI≤2500 | p50≤8000 | p95≤15000 | FRG_11 FP=0 | Leaks=0 | Parse≥0.95 | Scans/min | Status | Composite |
|---|---|---|---|---|---|---|---|---|---|
| shelf-1214-none-single-512 | FAIL (null) | FAIL (12014) | PASS (12017) | PASS (0) | PASS (0) | FAIL (0) | 4.994 | **DISQUALIFIED_LIVE_LATENCY** | 0.12 |
| shelf-1214-none-single-640 | PASS (1633) | FAIL (10402.5) | PASS (12003) | PASS (0) | PASS (0) | FAIL (0.385) | 5.768 | **DISQUALIFIED_LIVE_LATENCY** | 0.297 |
| shelf-1017-none-single-512 | FAIL (2638) | PASS (7188.5) | PASS (12001) | PASS (0) | PASS (0) | FAIL (0.885) | 8.347 | **NEAR_SLA** | 0.475 |
| shelf-1017-none-single-640 | PASS (2382.5) | FAIL (8291.5) | PASS (12002) | PASS (0) | FAIL (1) | FAIL (0.654) | 7.236 | **NEAR_SLA** | 0.367 |
| shelf-glm-none-single-512 | FAIL (null) | FAIL (12002) | PASS (12002) | PASS (0) | PASS (0) | FAIL (0) | 4.999 | **DISQUALIFIED_LIVE_LATENCY** | 0.12 |
| shelf-glm-none-single-640 | FAIL (null) | FAIL (12002) | PASS (12003) | PASS (0) | PASS (0) | FAIL (0) | 4.999 | **DISQUALIFIED_LIVE_LATENCY** | 0.12 |

## Slow-Config Probe Table (3 frames only — DISQUALIFIED_LIVE_LATENCY > 15s)

Imported from preserved `.cache/live-compare/phase2_slow_probe_backup.json` (no slow expansion).

| Config | Thinking | Res | Pass | Probe frames | Median ms | TTFI ms | Parse | Status |
|---|---|---:|---|---:|---:|---:|---:|---|
| shelf-1017-low-single-1024 | low | 1024 | single | 3 | 39935 | 31891 | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1017-low-single-640 | low | 640 | single | 3 | 28435 | 24947 | 0.667 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1017-low-two-pass-1024 | low | 1024 | two-pass | 3 | 47353 | 11849 | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1017-low-two-pass-640 | low | 640 | two-pass | 3 | 76219 | 20190 | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1017-none-single-1024 | none | 1024 | single | 3 | 31262 | 25022 | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1017-none-two-pass-1024 | none | 1024 | two-pass | 3 | 67988 | 41511 | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1017-none-two-pass-640 | none | 640 | two-pass | 3 | 20931 | 4804 | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1214-low-single-1024 | low | 1024 | single | 3 | 119975 | 100990 | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1214-low-single-640 | low | 640 | single | 3 | 74686 | 58287 | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1214-low-two-pass-1024 | low | 1024 | two-pass | 3 | 126945 | 38032 | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1214-low-two-pass-640 | low | 640 | two-pass | 3 | 136157 | 94127.5 | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1214-none-single-1024 | none | 1024 | single | 3 | 61827 | 37662 | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1214-none-two-pass-1024 | none | 1024 | two-pass | 3 | 9646 | - | 1 | DISQUALIFIED_LIVE_LATENCY |
| shelf-1214-none-two-pass-640 | none | 640 | two-pass | 3 | 11357 | - | 1 | DISQUALIFIED_LIVE_LATENCY |

## Shelf Full Matrix (26 frames incl. FRG_11 empty_0; 3-frame gate cells where disqualified)

| Config | Recall | Naming | Dup/f | Invalid | Leaks/f | FRG_11 FP | Mean IoU | %≥0.50 | kcal MAPE | satFat MAPE | salt MAPE | Level agree | Top3 | TTFI ms | p50/p95 ms | Tokens/f | Parse | Err |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| shelf-1214-none-single-512 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | null | 12014/12017 | 0 | 0 | 1 |
| shelf-1214-none-single-640 | 0.082 | 0.195 | 0 | 0 | 0 | 0 | 0.679 | 86.667 | 125.757 | 81.307 | 52.628 | 0.267 | 0.107 | 1633 | 10402.5/12003 | 1219.885 | 0.385 | 0.615 |
| shelf-1017-none-single-512 | 0.288 | 0.171 | 0 | 0 | 0 | 0 | 0.582 | 64.151 | 24.693 | 34.888 | 40.119 | 0.302 | 0.147 | 2638 | 7188.5/12001 | 2140.192 | 0.885 | 0.115 |
| shelf-1017-none-single-640 | 0.201 | 0.178 | 0.038 | 0 | 0.038 | 0 | 0.571 | 54.054 | 46.341 | 109.404 | 40.349 | 0.243 | 0.147 | 2382.5 | 8291.5/12002 | 1571.269 | 0.654 | 0.346 |
| shelf-glm-none-single-512 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | null | 12002/12002 | 0 | 0 | 1 |
| shelf-glm-none-single-640 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | null | 12002/12003 | 0 | 0 | 1 |

## Recall by Environment & Density Class

| Config | home_fridge | home_freezer | supermarket_frozen | supermarket_biscuit | supermarket_bread | empty_0 | low_1_4 | medium_5_10 | dense_11_plus |
|---|---|---|---|---|---|---|---|---|---|
| shelf-1214-none-single-512 | 0 | - | 0 | - | 0 | - | 0 | 0 | 0 |
| shelf-1214-none-single-640 | 0.256 | 0.16 | 0 | 0 | 0.036 | 0 | 0.5 | 0.063 | 0 |
| shelf-1017-none-single-512 | 0.564 | 0.48 | 0.063 | 0.25 | 0.179 | 0 | 0.571 | 0.305 | 0.143 |
| shelf-1017-none-single-640 | 0.487 | 0.32 | 0.083 | 0.114 | 0.036 | 0 | 0.571 | 0.211 | 0.048 |
| shelf-glm-none-single-512 | 0 | - | 0 | - | 0 | - | 0 | 0 | 0 |
| shelf-glm-none-single-640 | 0 | - | 0 | - | 0 | - | 0 | 0 | 0 |

## Menu Still Track (4 clear stills, 183 GT dishes)

| Config | Dish recall | Matched/GT | Name sim | OCR error | Price acc | Target-rank ρ | Parse | p50 ms | Tokens/f |
|---|---|---|---|---|---|---|---|---|---|
| menu-1214-none-single-1024 | 0.093 | 17/183 | 0.447 | 0.118 | 0.882 | 0.48 | 0.5 | 6344 | 2310 |
| menu-1017-none-single-1024 | 0.202 | 37/183 | 0.226 | 0.027 | 0.973 | 0.98 | 0.25 | 12001.5 | 1085.25 |
| menu-glm-none-single-1024 | 0 | 0/183 | 0 | 1 | null | 0 | 0 | 12002 | 0 |
| menu-1214-none-single-640 | 0.038 | 7/183 | 0.183 | 1 | 0 | 0.734 | 0.25 | 6038 | 2378.5 |
| menu-1214-none-single-1280 | 0 | 0/183 | 0 | 1 | null | 0 | 0 | 12000.5 | 722.5 |

## Error Analysis & M3 Prompt Fixes

- `reasoning_effort: low` burns 4k–7.3k thinking tokens (30–196s/frame); `json_schema strict` + uncapped ranked detail bloated `none` to 30–74s. Both are dead for live video; see Slow-Config Probe Table.
- Lean `json_object` + items-first streaming (`foodCompareLiveSinglePassSystemInstruction` + capped top-3 ranked detail) hits ~2.5s TTFI / ~7.5s median on `deepseek-v4.1-flash-1017 @ 512px`.
- `glm-5.3-flash` rejected `thinking:{type:"disabled"}` with a 200 SSE `invalid_request` and stalled (>12s) on detailed vision prompts; M3 server.ts must gate that field to DeepSeek models only.
- Generic-container leak detector accepts named foods ("Soy Sauce Bottle", "Mustard Jar") and flags only bare containers/utensils/appliances.
- Menu stills require a distinct prompt: read printed dishes + prices, never "packaged food items".
