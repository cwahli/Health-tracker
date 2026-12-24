# Live Compare Experiments Ledger (Contract #934 / #974)

Single source of truth for all completed experiments across branches so agents do **not** repeat disproved configs.
Locked Benchmark v2.6 manifest SHA-256: `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c` (never mutate).

---

## Completed Experiments (E01–E14 — Do Not Redo)

| ID | Branch / Artifact | What Was Tested | Key Result | Status / Do Not Redo |
|---|---|---|---|---|
| **E01** | `main` · `scorer_m0a/report.md` | Static 6-set Mode D vs `food_compare_live` parity | Locked M0a targets (recall `0.35`, top-pick `0.40`, tier ±1 `0.85`) | Done |
| **E02** | `main` · `scorer_m0b/report.md` | WASM ORB/RANSAC + One-Euro + `sharpFrameGate` on `live_food.mp4` | Tracking/relock baseline built & verified | Done |
| **E03** | `task/934-bg-refine-90pct-gates` · `stage0_stage1_bakeoff.md` | 1× clip: `glm-5.3-flash`, `deepseek-economy`, `1017@640/1024`, `1214@1024` | `glm` 18.2% (36.7s); `economy` HTTP 402; `1214@1024` won (27.3%, 100% prec) | **Dead ends:** `glm-5.3-flash`, `deepseek-economy` |
| **E04** | `task/934-bg-refine-90pct-gates` · `stage1_thinking_and_montage_report.md` (A) | Thinking matrix (`disabled`/`low`/`med`/`high`) on `1017`, `1214`, `glm` | `disabled` 2.3–3.5s; `low/med/high` 12–20s+ & truncated JSON; `glm` timed out | **Dead end:** reasoning effort > `none` for live video |
| **E05** | `task/934-bg-refine-90pct-gates` · `stage1_thinking_and_montage_report.md` (B) | Generic **YOLOE-26n** (14 prompts) + ByteTrack + 2×4 montage → `1017` | **27.3% recall (6/22)**, 19.7% attachment; broad prompts fired on fridge walls | **Dead end:** generic open-vocab YOLOE-26n |
| **E06** | `task/934-bg-refine-90pct-gates` · `milestone1_universal_vlm_klt_report.md` | Universal 2-pass VLM (lean Pass-1 + Pass-2 crop grid) + KLT on `live_food.mp4` | **50.0% recall (11/22)**, 100% prec, 98.5% complete / 21.5% RT attach (3.65s + 3.30s) | **Proven:** beats YOLOE-26n on same clip |
| **E07** | `task/934-bg-refine-90pct-gates` · `supermarket_feasibility.md` | `Frozen`/`Biscuit`/`Bread` 640 vs 1024px + pan speed telemetry | Pan speed 40–79% width/s causes blur; 20–50+ items/frame; repeated facings duplicate | **Proven:** need dedupe + close-up/steady framing |
| **E08** | `task/974-benchmark-v26-hy4` · `verify_benchmark.py` | Locked Benchmark v2.6 (26 native 1080p frames, 184 rows, 183 menu items) | SHA `220b9e1e…7c`, checks a–j PASS | **Locked baseline** |
| **E09** | `task/974-benchmark-v26-hy4` (PR #979) · `phase2_results/report.md` | M2 live-video SLA matrix (`512/640/1024px`, `none/low`, single/two-pass) | `low`/two-pass/`1024px` 30–196s disqualified; `1017@512` 28.8% (7.2s); `1214@512` 0% | **Dead end:** `512px` for `1214`; **PR #979 ON HOLD** |
| **E10** | `task/974-model-selection-bench` @ `3b6582f4` | 5-model Track 1 (10 frames, `1024px`) vs Track 2 (3×3 oracle grids) | `hy4` 429; `gemini-3.5-flash` 20 RPD exhausted; `flash-lite` only 43 boxes; `1214` best Track-2 | **Dead ends:** `hy4-flash-free`, `gemini-3.5-flash`, `gemini-3.5-flash-lite` |
| **E11** | `task/974-model-selection-bench` @ `c32fb197` | All-26-frame Track 2 with `max_tokens=8192` | Eliminated truncation: `1214` **100% JSON**, `2.80s` p50, 56.0% raw recall | **Proven:** always set `max_tokens >= 8192` |
| **E12** | `task/974-model-selection-bench` @ `5f146adb` | Full 184-crop GT audit + 10-crop single-vs-grid A/B | **68/184 unidentifiable/wrong → 63.0% human ceiling** (`N_clean=116`); single crop fixed 3/10 (grid bleed) | **Proven:** use v2.7 overlay; `304×304` square cells cause crush/bleed |
| **E13** | `task/974-model-selection-bench` @ `d99527ee` (Steps 1–2) | Strict Product-Type rescore + **15%-padded single crop + 384px context** (`N=116`) | 3×3 grid: **79.3% Exact / 83.6% Strict** (**90%+ supermarket**). Padded single crop **regressed** to 72.4% / 78.5% (6.7s/item) | **Dead end:** 15% crop padding & 1-call-per-item |
| **E14** | `task/974-model-selection-bench` @ `d99527ee` (Step 3) | **2×2 overlapping tiles** (`1214` box-only) → padded single crops (10 frames) | Box recall **35.4% `@0.50` / 62.5% `@0.25`**, 0 boxes on `FRG_06`, end-to-end **33.3% / 50.0%**, ~15 min wall | **Dead end:** 4-tile VLM localization + per-box calls |

---

## Locked Decisions
- **Production Vision Model:** `deepseek-v4.1-flash-1214` (`thinking: { type: "disabled" }`, `reasoning_effort: "none"`, `response_format: { type: "json_object" }`, `max_tokens: 8192`). Do **not** re-test `1017`, `gemini-3.5-flash-lite`, `glm-5.3`, `hy4`, or Qwen-VL.
- **Zero external lookups:** No barcode scanning, Open Food Facts, or external food catalogs (Contract #934 R4).
- **Scoring Overlay:** Score all new runs against locked v2.6 manifest + `path_to_90/gt_corrections_v27.json` (`N_clean = 116`) + `path_to_90/product_type_aliases_strict.json`.

---

## Remaining Gated Roadmap (E15–E17)
- **E15:** Aspect-preserving tight packed grid (≤6 crops, 0% padding, external cell numbers) on `1214` → target Strict Type **≥88%**, Supermarket **≥92%**, p50 **≤3.0s**, 0 grid-bleed repeats.
- **E16a:** Single full-frame `1024px` lean `1214` Pass-1 (`scene_type` + `[{label, box_2d}]`) → 1 E15 Pass-2 grid call on 10 Track-1 frames → target Close-up/Medium box recall **≥80% `@0.25`**, `FRG_06` > 0 boxes, `FRG_11` = 0 FP, wall **≤6s/frame**.
- **E16b (conditional):** Only if E16a fails box recall on shelves — retail-pack shelf detector (SKU-110K / retail ONNX) strictly for `packaged_shelf` → E15 `1214` grid.
- **E17:** Android Chrome `"Move closer (4–10 items)"` cue in `sharpFrameGate.ts` + full-res still (`takePhoto()`) + 2–3 keyframe merge in `sessionInventory.ts` → target **≥90% session recall** on Demo A (`#937`) & Demo B (`#938`).
