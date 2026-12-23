# Contract #934 — Stage 0 (1× baseline) + Stage 1 (recognition bake-off)

**Date:** 2026-12-24 · **Branch:** `task/934-bg-refine-90pct-gates` · **Model mandated:** `openkodo/glm-5.3-flash`
**Video:** unmodified `live_food_720p.mp4` (66.4 s), played 0→66.4 s at 1× (480×854 @ 15 fps y4m, intro warm-up frame only, `.y4m` always deleted).

## Blockers found (in order)

1. **App 400 on glm.** The OpenKodo key *does* expose `glm-5.3-flash` (verified with `/v1/models`), but every app scan returned HTTP 400. Direct probes isolated the cause: `glm-5.3-flash` accepts vision, JSON mode and streaming, but **rejects `thinking: {type:"disabled"}`** (deepseek accepts it). Fixed in `server.ts`: the `thinking` parameter is now sent only for deepseek models. `glm-5.3-flash` now reaches the app's OpenKodo path.
2. **First-item timeout.** Through the full Live Compare prompt glm needs more than the 10 s `single_first_item_timeout`; the request is aborted (`Error connecting to OpenKodo: terminated`). No clean scan body is produced.
3. **Concurrency limit.** OpenKodo answered `429 concurrency_limit` ("This plan's in-flight request limit is reached") even with the route's single-flight queue, indicating account-wide concurrency shared with other work on this host.
4. **Steady-shelf gate vs 1× playback.** On unmodified 1× video the camera is almost always moving; the ~400 ms steady window (even at maxMotion 12) allows very few captures. The tracker also stays unlocked during continuous motion: 1 of 96 sampled frames was tracked in the r3 attempt.

## Stage 0 result (honest baseline) — NO VALID BASELINE

| Attempt | Outcome |
|---|---|
| r2 (glm, 640 px) | mapping timeout (no second successful scan) |
| r3 (glm, 640 px, maxMotion 12) | mapping timeout: 8 scan responses, 2 with items, initial scan 4 items, 96 box samples / 1 tracked |
| r4 (glm, 640 px, baseline-tolerant mode) | initial scan never produced a manifest: OpenKodo terminated by the 10 s first-item timeout, then `429 concurrency_limit` |

**Food Recognition:** not measurable (no completed pass) · **Responsiveness:** not measurable (no successful full scan) · **Live Locking:** 1/96 sampled frames tracked in r3 (≈1 %).

## Stage 1 result — script delivered, bake-off NOT scored

`scripts/bench-live-compare-stage1-bakeoff.mjs` implements:
- **A:** full-frame 640 px scans over novel-shelf snapshots drained from a 6-slot buffer, `knownLabels` reuse, bilingual dedupe;
- **B:** two-stage visibility (detect boxes → 2×4 object-crop montage via `sharp` → per-cell `food`/`not_food` classification, only confirmed food mints rows);
- **C:** A plus idle-only 1280 px `mode:'refine'` per shelf.

It is syntax-checked (`node --check`) but **could not be scored**: the mandated model cannot complete scans through the app on this host (blockers 2–3). No recall/precision/latency numbers are claimed.

## Recommendation for Stage 2 (from the measured facts)

- Recognition on this host must first get a **working OpenKodo scan budget**: raise the single/first-item timeouts for glm, and confirm the account's in-flight limit (queue is not enough if it is shared).
- For **Live Locking on continuous 1× motion**, the ORB relocker is the weak link (1 % tracked); pairing recognition with a WebGPU `YOLO26n` detector is the better bet than Native ARCore for box stability, since the failure is appearance matching under motion, not pose.
- Keep the 66.4 s 1× no-holds rule: any tuning must be measured on it, not on synthetic holds.

## Not done (blocked, not skipped)

- Stage 0 MP4 + contact sheet upload (no passing recording to label as baseline).
- Stage 1 apples-to-apples table (no runnable pipeline).
- No merge: the contract says STOP before merging, and no gate passed.
