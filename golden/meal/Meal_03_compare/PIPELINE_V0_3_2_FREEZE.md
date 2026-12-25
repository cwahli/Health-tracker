# Pipeline v0.3.2 — Bug-Fix Freeze for Benchmark v2.7 (`#974`)

> **BUG-FIX FREEZE:** Supersedes `PIPELINE_V0_3_1_FREEZE.md` with **zero architecture changes** — only the `v031_lib.mjs` bare synonym over-merge fix, the completed 4-video `reg_6_v031` temporal benchmark, and the 30-item fridge tentative-noise visual audit.

- **Locked Benchmark v2.6 manifest SHA-256:** `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c` (untouched)
- **Production files modified on this branch:** `0` (`PR #979` kept open)
- **Model & Gateway:** `deepseek/deepseek-v4.1-flash-1214` via **Vercel AI Gateway** primary (`https://ai-gateway.vercel.sh/v1`), OpenKodo fallback, **hedged retry on TTFT > 6 s**, `thinking: { type: "disabled" }`, `reasoning_effort: "none"`, `response_format: { type: "json_object" }`, `max_tokens: 1536`.

## Bug Fix Applied in v0.3.2
- Removed bare generic synonym groups `['bread', ...]`, `['biscuit', ...]`, and `['ice cream', ...]` from `e22/v031_lib.mjs` (preventing cross-product over-merging of distinct loaves, biscuits, and ice cream items). Kept `sessionInventory.ts`'s original specific groups + specific vegetable pairs (`mushroom`, `pepper`, `leek`).

## Frozen Architecture (`reg_6_v031` — Single Universal Route)
- **6 physical overlapping crops (`~10%` overlap):** `3×2` portrait (`H >= W`), `2×3` landscape (`W > H`), resized longest edge `≤ 1024px`, JPEG q85, fired in parallel.
- **Prompt wording:** v0.3.1 relaxed small/distant-text wording; mark `"unreadable"` only when no characters or food identity are legible.
- **Streaming loop guard:** abort on repeat loop and recover partial valid items.
- **UX & temporal rules (`sessionInventory.ts`):** seen once = `tentative`, seen `>= 2` distinct frames = `confirmed`, `needs_user` cap **3** per session, tap-to-identify (native-res crop, one call).

## Verified v0.3.2 4-Video `reg_6_v031` Temporal Table (Fixed Synonyms — NO Blended Total)
Shelf neighbor run: **56 frames / 336 Vercel 1214 calls**, p50 **1,093 ms**, p95 **6,086 ms**, invalid **0**, loops **0**, trunc **6**, errors **0**, list-price cost **$0.001057/frame**. (`p00` reused from `e22_regions_raw.json`.)

| Video | `1_of_1` | `1_of_3` | `2_of_3` | `1_of_5` | `2_of_5` |
|---|---|---|---|---|---|
| **`Bread.mp4` (4w, `N=18`)** | `18/18` (**100.0%**, p=48.6%) | `18/18` (100.0%, p=23.1%) | `17/18` (**94.4%**, p=**73.9%**) | `18/18` (100.0%, p=15.8%) | `18/18` (**100.0%**, p=52.9%) |
| **`Biscuit.mp4` (5w, `N=35`)** | `35/35` (**100.0%**, p=36.5%) | `35/35` (100.0%, p=17.1%) | `30/35` (**85.7%**, p=**79.0%**) | `35/35` (100.0%, p=10.2%) | `35/35` (**100.0%**, p=**61.4%**) |
| **`Frozen.mp4` (5w, `N=32`)** | `29/32` (**90.6%**, p=51.8%) | `31/32` (96.9%, p=22.5%) | `15/32` (46.9%, p=65.2%) | `31/32` (96.9%, p=13.8%) | `27/32` (**84.4%**, p=51.9%) |
| **Shelf Aggregate (14w, `N=85`)** | `82/85` (**96.5%**, p=43.4%; ov `84/94=89.4%`) | `84/85` (**98.8%**, p=20.0%; ov `87/94=92.5%`) | `62/85` (72.9%, p=**73.8%**) | `84/85` (**98.8%**, p=12.3%; ov `87/94=92.5%`) | `80/85` (**94.1%**, p=**55.9%**; ov `81/94=86.2%`) |
| **`live_food.mp4` (11w, `N=31`)** | `17/31` (54.8%, p=33.3%; ov `19/43=44.2%`) | `23/31` (74.2%, p=23.0%) | `15/31` (48.4%, p=**50.0%**) | `25/31` (**80.7%**, p=17.5%; ov `27/43=62.8%`) | `16/31` (51.6%, p=34.0%) |

Note: `reg_6` single-frame text scenes from v0.3.1 remain unchanged: `menu` `180/183` (**98.36%**, `3.3/3.7 s`, `0/0/0`), `poster_01` `48` items (`5.9 s`, `0/0/0`), `FRG_11` empty `0 FP`.

## Fridge Tentative-Noise Audit (`live_food.mp4`, `1_of_5`, n = 30 / 118 FPs, seed 42)
Verified visually against `fridge_frames_sheet.jpg` and neighbor-frame contact sheet (`e22/v032_fridge_tentative_audit.{json,md}`):
- `real_missing_from_gt`: **12/30 (40.0%)** (projected 47.2 in 118 FPs)
- `duplicate_after_merge`: **12/30 (40.0%)** (projected 47.2 in 118 FPs)
- `hallucinated`: **5/30 (16.7%)** (projected 19.7 in 118 FPs)
- `non_food`: **1/30 (3.3%)** (projected 3.9 in 118 FPs)
- **Raw precision:** `17.5%` (25/143, 95% CI `[12.1%, 24.5%]`)
- **Corrected precision:** **`50.5%`** (~72.2/143, 95% CI `[42.3%, 58.4%]`)
- **Unique-food corrected precision (excl. est. dups):** **`75.4%`** (~72.2/95.8, 95% CI `[65.5%, 82.6%]`)

**Takeaway:** `2_of_5` hits **94.1% recall** on Shelf (`80/85`, `Bread 100%`, `Biscuit 100%`, `Frozen 84.4%`) vs `2_of_3` dropping on `Frozen.mp4` (`46.9%` glare/pan). For Fridge, **80%** of `1_of_5` unmatched items are real missing GT (`40%`) or uncollapsed duplicates (`40%`), confirming why `tentative` (`1_of_5`) preserves recall while `confirmed` (`>=2`) filters noise.
