# Pipeline v0.3.1 — Frozen Baseline for Benchmark v2.7 (`#974`)

> **NO-TUNING RULE:** Pipeline v0.3.1 below is **FROZEN** for the first scored run on Benchmark v2.7 once the owner locks the v2.7 manifest SHA-256. Supersedes `PIPELINE_V0_3_FREEZE.md` (which had `slot_6region` + exact-`normU` temporal + overly strict poster wording).

- **Locked Benchmark v2.6 manifest SHA-256:** `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c` (untouched)
- **Production files modified:** `0` (`PR #979` remains on hold)
- **Model & Gateway:** `deepseek/deepseek-v4.1-flash-1214` via **Vercel AI Gateway** (`https://ai-gateway.vercel.sh/v1`, `thinking: { type: "disabled" }`, `reasoning_effort: "none"`, `response_format: { type: "json_object" }`, `temperature: 0.1`, `max_tokens: 1536`)

## Frozen Architecture (`reg_6_v031` — Single Universal Route)
- **Zero router SPOF, zero YOLO dependency, zero hybrid switch.**
- **6 physical overlapping crops (`~10%` overlap):**
  - Portrait (`H > W`): **`3 × 2`** grid (`3` rows × `2` cols)
  - Landscape (`W >= H`): **`2 × 3`** grid (`2` rows × `3` cols)
  - Resize each crop `≤ 1024px`, JPEG q85; fire all 6 crops in parallel.
- **Prompt wording (v0.3.1 text fix):** Read ALL legible printed text (including small or distant menu, banner, or poster dish names); **ONLY** mark a region `"unreadable"` when NO characters are legible at all. Return `{"status":"item|empty|unreadable","items":[{"n":"<name>","c":<0..1>}]}`. Append `ANTI_LOOP_RULE`.
- **Streaming Loop Guard (`e19/e19_lib.mjs`):** Abort on 3× repeat, 2–5 cycle, or `>12/20` same 3-char CJK prefix; recover pre-loop items.
- **Dedupe (`e22/v031_lib.mjs`):**
  - Visual scenes (`shelf`, `fridge`, `table`): `dedupeVisualSemantic` (`SYNONYM_TO_CANONICAL` + Unicode `normU` + Jaccard `>= 0.55`, keeping longest name & max `c`).
  - Text-heavy scenes (`menu`, `poster`): `dedupeExactNormU` (never collapses distinct dishes like `PAKET AYAM` vs `PAKET UDUK AYAM`).

## Frozen UX & Temporal Promotion Rules (`sessionInventory.ts`)
- **`seen once` (`1_of_5`):** **`tentative`** (`confidence = 'coarse'`). Keeps high recall (`fridge 25/31 = 80.6%` raw, `27/43 = 62.8%` overlay; `shelf` single `83/85 = 97.7%`).
- **`seen >= 2` (`2_of_3` / `2_of_5`):** **`confirmed`** (`confidence = 'confirmed'`). Lifts precision dramatically (`reg_6` `live_food.mp4`: `17.5% → 50.0%` at `2_of_3`, `34.0%` at `2_of_5`; `shelf` `slot_6region` semantic: `49.7%–64.6%`).
- **`needs_user cap 3`:** At most **3 deduplicated prompts per session** (`tap_to_confirm` > named `item` > `unreadable` region; cuts `133 → 21` prompts, `-84.2%`).

## Verified v0.3.1 Baseline Scores (Per Scene — NO Blended Total)
| Scene | Single Frame (`reg_6_v031`) | Border Dup % | Latency p50 / p95 | Invalid / Loop / Trunc | Cost / Frame (list price) |
|---|---:|---:|---:|---:|---:|
| **`shelf` (14f, `N_clean=85`)** | **`83/85` (97.7%)**, p=`45.1%` (ov `85/94 = 90.4%`) | **`31.3%`** | **`1.1 / 1.6 s`** | **`0/0/0`** | `$0.00128` (`$0.0384/min` @ 0.5 fps) |
| **`fridge` (11f, `N_clean=31`)** | `17/31` (54.8%), p=`33.3%` (`19/31` w/ v0.2) · **`1_of_5`: `25/31 (80.6%)`** | **`16.4%`** | **`0.8 / 1.9 s`** | `0/0/0` | `$0.00107` (`$0.0321/min` @ 0.5 fps) |
| **`menu` (4 stills, `N=183`)** | **`180/183` (98.36%)**, p=`87.8%` (`40/40`, `57/57`, `28/30`, `55/56`) | **`5.6%`** | **`3.3 / 3.7 s`** | `0/0/0` | `$0.00193` |
| **`poster_01.jpg`** | **`48` items (`raw=52`)** | **`7.7%`** | **`5.9 s`** | `0/0/0` | `$0.00185` |
| **`empty` (`FRG_11`)** | **`0 FP`** | `0%` | `0.6 s` | `0/0/0` | — |

## Minor Note Queued Post-v2.7 Baseline
- In `v031_lib.mjs`, adding bare generic tokens (`bread`, `biscuit`, `ice cream`) beyond `sessionInventory.ts`'s original specific groups merged 1–2 distinct items (`fridge 19→17/31`, `shelf 84→83/85`). Keep only specific product synonyms in production.
