# Contract #934 — Stage 0 (1× baseline) + Stage 1 (recognition bake-off)

**Date:** 2026-12-24 · **Branch:** `task/934-bg-refine-90pct-gates` (not merged) · **Model mandated:** `openkodo/glm-5.3-flash`
**Video:** unmodified `live_food_720p.mp4` (66.4 s) played 0→66.4 s at 1× (480×854 @ 15 fps y4m; intro warm-up frame only; `.y4m` always deleted). No pause, hold, loop or slowdown.

## What was fixed this pass

1. **glm 400 root cause (real app bug).** The key exposes `glm-5.3-flash` (verified via `/v1/models`), and it supports vision, JSON mode and streaming. But `glm-5.3-flash` **rejects `thinking: {type:"disabled"}`** (deepseek accepts it). `server.ts` now sends that parameter only for deepseek models.
2. **Timeouts.** glm needs more than the default 10 s first-item timeout: the env knobs `LIVE_COMPARE_FIRST_ITEM_TIMEOUT_MS`, `LIVE_COMPARE_PASS1_TIMEOUT_MS`, `LIVE_COMPARE_SINGLE_CALL_TIMEOUT_MS` were raised for the runs (no code change needed).
3. **Portrait stretch.** The y4m was stretching the landscape clip into 480×854; it now letterboxes (`force_original_aspect_ratio=decrease` + `pad`), same 1× timeline.

## Stage 0 result — NO VALID BASELINE

| Attempt | Configuration | Outcome |
|---|---|---|
| r2 | glm 640 px | mapping timeout |
| r3 | glm 640 px, steady maxMotion 12 | mapping timeout: 8 scan responses, 2 with items, initial scan 4 items, **1/96 sampled frames tracked** |
| r4 | glm 640 px, baseline-tolerant mode | initial scan never produced a manifest (`terminated`, then `429 concurrency_limit`) |
| r5 | + first-item 25 s / single-call 60 s | every scan 0 items; 25 s first-item timeouts |
| r6 | + letterboxed frames, first-item 45 s / single-call 90 s | every scan 0 items or immediate failure; initial scan timed out |

**Food Recall & Precision:** not measurable (no inventory was ever produced). **Responsiveness:** TTFI not measurable; scans either returned an empty manifest (~10 s) or hit the 25/45 s first-item timeout. **Live box attachment:** only measurable in r3 at ≈1 % (1/96 frames). Natural revisit at ~60.8 s / ~64.1 s was not reached in any completed run.

Server traces for the empty scans show `itemCount: 0` with `error: null` (glm answered, but the app's strict manifest JSON yielded no items) and repeated `429 concurrency_limit` from the shared OpenKodo account.

## Stage 1 result — script delivered, bake-off NOT scored

`scripts/bench-stage1-recognition-bakeoff.mjs` implements:
- **A:** full-frame 640 px scans over novel-shelf snapshots (6-slot local buffer, live shelf first), `knownLabels` reuse, bilingual dedupe;
- **B:** two-stage visibility (detect boxes → 2×4 object-crop montage via `sharp` → per-cell `food`/`not_food`; only confirmed food mints rows);
- **C:** A plus idle-only 1280 px `mode:'refine'` on shelves with coarse items.

It passes `node --check` but could not be scored: the mandated model cannot complete a scan through the app on this host. No recall / precision / latency numbers are claimed for A, B or C.

## Honest verdict

There is **no data-backed winner** yet. The blocker is not the benchmark rule (1× playback is correct) but the OpenKodo integration on this host: glm-5.3-flash answers empty manifests for the Live Compare prompt, and the account's in-flight limit produces 429s. WebGPU `YOLO26n` (Stage 2) remains a plausible next step for box attachment on continuous motion, but it cannot be justified from these numbers.

## Not done (blocked, not skipped)

- Stage 0 MP4 + 6-frame sheet in Drive `Live food camera` (no passing recording to label as a baseline).
- Stage 1 side-by-side table (no runnable pipeline).
- No merge: the contract says STOP, and no gate passed.

Evidence: Drive “Work done” → `live-compare-934-stage0-1x-glm640-20261224/` (r3/r4) and the r5/r6 folders.

---

## Model Comparison Table (Stage 1 addendum)

**Method:** the same unmodified 1× 66.4 s clip, 6 novel-shelf snapshots per model (2 s frame step), Pipeline A
(full-frame scan, serial 1-in-flight, `LIVE_COMPARE_DISABLE_GEMINI_BUCKETS=1`), scored against the same
22-group ground truth. There was no Stage 1 winner to reuse (no pipeline completed a full run), so Pipeline A
is the common measurable pipeline. Box validity = normalized box with finite ints 0..1000, `xmax>xmin`, `ymax>ymin`.
Tokens = server-side prompt+completion usage captured from the run log.

| Model | px | Food Recall | Naming Precision | Duplicate Pairs | Box Validity | Median TTFI | Median Full Scan | Timeouts/Errors | Tokens |
|---|---|---|---|---|---|---|---|---|---|
| `openkodo/glm-5.3-flash` | 640 | 18.2 % (4/22) | 100 % | 2 | 100 % | n/a (JSON path) | **36,685 ms** | 0 / 0 | 26,924 |
| `openkodo/deepseek-v4.1-flash-1017` | 640 | 22.7 % (5/22) | 100 % | 5 | 88.6 % | n/a | 6,148 ms | 0 / 0 | **16,035** |
| `openkodo/deepseek-v4.1-flash-1017` | 1024 | 22.7 % (5/22) | 92.3 % | **1** | 100 % | n/a | **6,132 ms** | 0 / 0 | 18,607 |
| `openkodo/deepseek-v4.1-flash-1214` | 1024 | **27.3 % (6/22)** | 100 % | 5 | 100 % | n/a | 7,517 ms | 0 / 0 | 18,596 |
| `openkodo/deepseek-v4.1-flash-economy` | 640 | n/a | n/a | 0 | n/a | n/a | 389 ms | **2 / 2 (HTTP 402)** | 0 |

Notes:
- TTFI is not reported on the non-streaming JSON scan path (the server returns it only on the stream path), so
  median full-call latency is the measured responsiveness proxy.
- Recall here is *relative* across a 6-snapshot sample, not the absolute fridge recall: no model reached the
  ≥ 90 % target on this sample.
- `deepseek-v4.1-flash-economy` answers **HTTP 402** on this key (no credit for the model), so its vision
  support could not be checked; it is excluded from the winner decision.

**Clear winner pick for Stage 2: `openkodo/deepseek-v4.1-flash-1214` @ 1024 px** — highest recall (27.3 %),
100 % naming precision, 100 % box validity, and token cost equal to 1017@1024 (18.6k) at 7.5 s median.
Runner-up: `1017` @ 1024 px if duplicate suppression matters more (1 duplicate pair vs 5, 6.1 s), at the cost
of one non-food leak (92.3 % precision). `glm-5.3-flash` is the slowest (36.7 s) with the lowest recall, and
the economy model is unavailable on this key.
