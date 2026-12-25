# Pipeline v0.3 — Frozen Candidate Baseline for Benchmark v2.7 (`#974` E22)

> **NO-TUNING RULE:** Pipeline v0.3 below is **FROZEN** for the first scored run on Benchmark v2.7 once the owner locks the v2.7 manifest SHA-256. Do **not** adjust prompts, slot counts, overlap, or promotion thresholds before that baseline run is logged.

- **Predecessor:** `PIPELINE_V0_FREEZE.md` (`97dc8099`, routed v0) → superseded by **universal single-route Pipeline v0.3** (zero router SPOF, zero YOLO dependency).
- **Locked Benchmark v2.6 manifest SHA-256:** `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c` (untouched)
- **Production files modified:** `0` (`PR #979` remains on hold)
- **Model & Gateway:** `deepseek/deepseek-v4.1-flash-1214` via **Vercel AI Gateway** (`https://ai-gateway.vercel.sh/v1`, `thinking: { type: "disabled" }`, `reasoning_effort: "none"`, `response_format: { type: "json_object" }`, `temperature: 0.1`, `max_tokens: 2048`)

## Frozen Components
1. **Universal Region Scanner — `slot_6region` (`model_selection_v26/e22/run_e22_regions.mjs`):**
   - **Tiling:** Portrait = 3 overlapping horizontal strips (`45%` H, ~20% overlap); Landscape = `2×2` overlapping tiles (`58%` W×H, ~16% overlap), resized `≤1024px` JPEG q85, fired in parallel.
   - **Prompt:** Mental 6-slot grid (`top_left, top_right, mid_left, mid_right, bot_left, bot_right`) per tile; each slot outputs `status: "item" | "empty" | "unreadable"` and `items: [{"n": "<name>", "c": <0..1>}]`. Anti-loop rule appended.
   - **Streaming Loop Guard (`e19/e19_lib.mjs`):** Aborts on 3× repeat item, 2–5 item cycle, or `>12/20` same 3-char CJK prefix; recovers pre-loop items cleanly.
   - **v0.2 Smart Normalizer & Dedupe (`dedupeSmartV02`):** Unicode `normU` + CJK bigrams; content-driven `isTextList()` selects `exact-normU` on menus/text lists and Jaccard `>= 0.65` on visual items, preserving max `c` per item.
2. **Temporal Multi-Frame Layer (`temporal_5f` — Zero Extra Model Calls):**
   - Maintain a sliding **5-keyframe window** (`~0.4 s` cadence, `±0.8 s` total span) in `sessionInventory.ts`.
   - **Candidate pool (`coarse`):** `1_of_5` union → retains **`fridge 27/31 (87.1%)`**, **`shelf 81/85 (95.3%)`** (`Bread 100%`, `Biscuit 100%`, `Frozen 87.5%`).
   - **Promotion rule (`confirmed`):** **`>= 2 of 5` frames** (`2_of_5`, exact-`normU` baseline) → lifts `shelf` precision **`37.7% → 53.4%`** (`71/85 = 83.5%`) and `fridge` precision **`25.7% → 28.4%`** (`21/31 = 67.7%`). *(Recommend pairing with `SYNONYM_TO_CANONICAL` in future `src/` implementation so phrasing variance doesn't block promotion.)*
3. **`needs_user` UX Policy (`cap_3` per session):**
   - Priority: `tap_to_confirm` (unlabelled ambiguity) > named `item` > `unreadable` slot region; deduplicated by `normU` per scanning session; **hard cap 3 prompts/session** (`133 → 21` prompts, `-84.2%`).

## Baseline Scores (v2.6 Canonical `buildGt()` + 4 Menus + 4 Videos)
| Scene / Metric | Single Frame (`slot_6region`) | With `temporal_5f` (`1_of_5` pool / `2_of_5` confirmed) | Latency p50 / p95 | Invalid / Loop / Trunc | Cost / Frame (list price) |
|---|---:|---:|---:|---:|---:|
| **`shelf` (14f, `N_clean=85`)** | `77/85` (**90.59%**), prec `37.75%` | **`81/85 (95.3%)`** / `71/85 (83.5%, p=53.4%)` | **`1.7 / 2.9 s`** | **`0/0/0`** | `$0.00122` (`$0.0366/min` @ 0.5 fps) |
| **`fridge` (11f, `N_clean=31`)** | `19/31` (**61.29%**), prec `25.68%` | **`27/31 (87.1%)`** / `21/31 (67.7%, p=28.4%)` | **`1.1 / 2.0 s`** | `0/0/0` | `$0.00096` (`$0.0288/min` @ 0.5 fps) |
| **`menu` (4 stills, `N=183`)** | `174/183` (**95.08%**), frag=`4` | — (single still) | **`3.0 / 3.3 s`** | `0/0/0` | `$0.00201` |
| **`empty` (`FRG_11`)** | **`0 FP`** | **`0 FP`** | `0.6 s` | `0/0/0` | — |
| **Confidence calibration** | AUROC **`0.7924`** (`N=278`) | CV `+ temporal_5f` `0.6824` (exact) / `0.8445` (Lean B) | — | — | — |

## Known Limitations Logged at Freeze (DO NOT patch before v2.7 baseline run)
1. **`poster_01.jpg` small-text wall menu:** `slot_6region` returned `8` items (vs E19 Arm B `63` items) because strict `"unreadable"` slot classification rejected tiny distant Chinese text. Measure `v2.7` street posters unmodified first, then decide whether posters need higher tile resolution (`1280px`) or E18 prompt wording in **v0.4**.
2. **`slot_6region` boundary duplicates (`56%–58%` raw→deduped):** Expected from overlapping 3-strip mental slots; deduped cleanly by `dedupeSmartV02`. Note `reg_6` (physical 10%-overlap crops) achieved only `4.9%–17.5%` boundary duplicates and `84/85 (98.82%)` shelf recall at `1.1/1.6 s`, making it the top fallback challenger if `v2.7` menus are split cleanly.
3. **Exact vs semantic temporal matching:** `2_of_5` promotion used exact-`normU` in E22's canonical script; integrating `SYNONYM_TO_CANONICAL` from `sessionInventory.ts` is queued for production implementation.
