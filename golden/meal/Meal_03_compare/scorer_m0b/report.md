# Independent scorer report — Contract #934 / M0b #936 (Live Compare M0b)

**Role:** separate scorer (Builder ≠ Scorer, U3). All numbers below come from my own
scripts and my own ground-truth survey, not the builder's claims. Builder files were
read-only; this folder (`golden/meal/Meal_03_compare/scorer_m0b/`) holds all my outputs.
Nothing committed.

**Key source:** Gemini key loaded at runtime from `/home/agentuser/apps/Health-tracker/.env`
(never printed or written). Model `gemini-3.5-flash-lite`, topN=5, worstCallouts=2 — same
identity as the M0a/M0b benchmarks.

## Methodology

1. **Timeline ground truth verified independently** (the builder's spans came from a
   contact-sheet survey; I did not take that on trust):
   - `verify-timeline.mjs`: every keyframe JPEG matched against clip frames sampled at
     5 fps — best match within **0.1 s of the manifest timestamp for all 12**, with a
     clear margin over the 2nd-best match (`timeline-verify.json`).
   - `sheet_timeline.jpg`: 16 frames sampled at span midpoints, visually confirmed
     against span labels — **16/16 match** (door packs, jars, buns, cans, revisits,
     freezer drawers, both empty spans).
   - `sheet_keyframes.jpg`: keyframe content vs slug confirmed **12/12**.
   - `shake-orient.mjs`: shake clip stored 1280×720, content verified **upright**
     (MAD vs kf02: straight 24.8, rotated 53.5/52.9; working-clip baseline 1.8), so the
     synthetic-shake benchmark is measuring shake, not rotation.
2. **Tracker re-measured** with my own decode loop, metric definitions and aggregation
   (`score.mjs --tracker` → `tracker-verify.json`). Only `src/liveCompare/trackerWorker.ts`
   is builder code (the system under test). Also re-ran the builder's own bench script once
   on this box for an FPS apples-to-apples (`builder-rerun-tracker.json`).
3. **Scan graded independently** (`grade-scan.mjs`): hand-checked per-keyframe keyword
   ground truth (visible groups), stricter matcher (token/stem, not two-way substring),
   own box-validity check, own cross-resolution IoU (`recall-verify.json`, `scores.json`).
   Box alignment judged visually on `boxes_sheet_1..3.jpg` (emitted boxes drawn on keyframes).
4. **6 targeted re-scans** (`score.mjs --rescan`): kf01@1024+1280, kf07@1024+1280,
   kf09@1024, kf10@1024 → `rescan-verify.json` + `rescan.log`. No quota issues beyond
   one transient 503 (retried).

## Part 1 — tracker: scorer vs builder (identical except FPS)

| Metric | compressed (scorer / builder) | shake (scorer / builder) |
|---|---|---|
| Frames @30 fps, process 270×480 | 1994 / 1994 | 1994 / 1994 |
| Processing FPS | **30.5 / 47.4** | **34.8 / 47.1** |
| Avg / P95 ms | 32.83 / 86.66 vs 21.08 / 37.26 | 28.75 / 69.10 vs 21.22 / 39.38 |
| Tracked % (all frames) | 41.5 / 41.5 | 37.5 / 37.5 |
| Scanned tracked % · correct % | 60.4 · 60.4 / same | 54.0 · 54.0 / same |
| **Overlay attachment %** | **56.2 / 56.2** | **50.9 / 50.9** |
| Empty frames · tracked · **ghost overlays** | 45 · 0 · **0** / same | 45 · 0 · **0** / same |
| **Wrong-item relocks · wrong visible frames** | **0 · 0** / same | **0 · 0** / same |
| Jitter reduction (raw→One-Euro corner energy) | 51.2 % (802 pairs) / same | 51.9 % (728 pairs) / same |
| Cross-scene pairs · false matches | 45 · **0** (kf02↔kf12 allowed pair matches) / same | same |
| Revisit relock latency | 0, 0, 1.9, 2.73, 0 s / identical | 0, 0, 2.9, 0 s / identical |

**Every semantic metric reproduces exactly.** The FPS gap is machine load, not methodology:
this is a shared 2-core box (load ≈ 2.4–3). Builder report 47.4/47.1 was a quiet moment;
builder's own script re-run here now gives 36.2 fps; my script 30.5/34.8. Quote throughput
as **30–47 fps @270×480 on the dev box (≥ real-time in all runs)**, never as an on-device claim.

- **Revisit detail:** 9/10 revisits relock ≤ 2.9 s (median 0 s). The shake clip's
  `freezer_red_bag@34 s` revisit (2 s span) produced **no correct relock within the span** —
  censored > 2 s. The builder's report lists only 4 shake revisit events without flagging
  the miss; both runs agree, so it is real, not noise.
- **Overlay attachment caveat:** denominator = scanned ground-truth spans (1107 of 1994
  frames; gaps between spans excluded, i.e. the metric is generous vs "all frames while an
  item is on screen"). When locked in a scanned span the tracker was always on the *right*
  keyframe (correct == tracked, 60.4/60.4 and 54.0/54.0). Conditional correct-when-locked:
  56.2/60.4 = **93 %** (compressed), 50.9/54.0 = **94 %** (shake).

## Part 2 — `food_compare_live` keyframe scan (1024 vs 1280 px)

### Aggregate (24 builder calls; recall recomputed by me)

| Metric | 1024 px | 1280 px |
|---|---|---|
| Mean group recall — **my hand-checked groups** | **0.82** (median 1.00) | **0.75** (median 0.67) |
| Mean group recall — builder groups, my strict matcher | 0.73 | 0.70 |
| Mean group recall — builder loose (reported) | 0.77 | 0.74 |
| Mean items / keyframe | 3.78 | 3.89 |
| Box validity (my check, all rows) | **69/69** | **69/69** |
| Latency mean / median / max | 7412 / 6815 / 17071 ms | 6165 / 4279 / 12478 ms |
| Empty scenes rejected (kf10, kf11 → 0 items) | **2/2** | **2/2** |
| Near-empty kf07 (≤ 2 items) | 0 items ✓ | 0 items ✓ |
| Cross-resolution box IoU (my matcher, 21 pairs) | **mean 0.89** (builder's looser matcher: 0.79 over 29 pairs) | — |

### Per-keyframe assessment (scorer verdicts; content ↔ slug verified for all 12)

| kf | Content verified | Labels (verdict) | Recall 1024/1280 (mine) | Notes |
|---|---|---|---|---|
| kf01 door packs | ✓ | correct but **under-extracted** (2–3 of ~4 groups; cheese/dip missed) | 0.33 / 0.33 | same in my re-runs — stable model choice, not a fluke |
| kf02 jars | ✓ | correct (6 items: spread, honey, sausage, soy, chili, plum/bean paste) | 1.00 / 0.67 | builder's extra `[olive]`/`[mayo]` groups are not visible → part of builder's 0.75/0.50 is GT noise |
| kf03 buns | ✓ | correct (burnt cheesecake, SUNQUEEN pouch); containers unlabeled | 0.67 / 0.67 | |
| kf04 cans | ✓ | correct (Coca-Cola, blue can, chocolate cake) | 0.67 / 0.67 | builder 1.0 on its single `[can]` group — overstates (3 visible groups) |
| kf05 fish | ✓ | correct (frozen chicken, white fish fillet) | 1.00 / 1.00 | |
| kf06 red bag | ✓ | correct (frozen potato/meat) | 1.00 / 0.67 | |
| kf07 white lid (near-empty) | ✓ | 0 items both res ✓ | — | re-confirmed by my 2 re-runs |
| kf08 green packs | ✓ | correct (5–6 veg/meat items) | 1.00 / 1.00 | 1280 over-segments (6 boxes, overlapping bottom row) |
| kf09 shrimp/meat | ✓ | correct for what's visible (meat, mushrooms, greens, porcini) | 0.75 / 0.75 | **shrimp not clearly visible** → builder's `[shrimp]` group and 0.5 recall are partly GT noise; effectively 3/3 of visible groups |
| kf10/kf11 empty | ✓ | 0 items both res ✓ | — | reproduced by my kf10@1024 re-run |
| kf12 jars revisit | ✓ | mostly correct, **but labels the electric kettle "Carafe d'eau / Water Pitcher" at both res** (non-food emission) | 1.00 / 1.00 | precision defect; 8 items = topN cap hit |
| **kf12 kettle** | — | **only wrong emission found: 67/69 items correct ≈ precision 0.97** | — | |

### Independent re-scans (6 calls)

| Call | Latency | Items | Result vs builder |
|---|---|---|---|
| kf01 @1024 | 3624 ms | 2 | same labels (olives only) — under-extraction stable |
| kf01 @1280 | 2609 ms | 3 | matches builder (3 olive packs) |
| kf07 @1024 / @1280 | 1806 / 2912 ms | 0 / 0 | near-empty rejection stable |
| kf09 @1024 | 13373 ms | 4 | same 4 labels as builder |
| kf10 @1024 | 4014 ms | **0** | empty rejection reproduced independently |

## Proposed numeric targets for owner approval (U7 — recommendation only)

| Check | **Proposed target** | Measured basis | Rationale |
|---|---|---|---|
| **1 — shelf/real-food label correctness** | **mean group recall ≥ 0.70** over a frozen shelf keyframe set (regression floor 0.60), **per-keyframe ≥ 0.33**, **≥ 0.90 of emitted labels name a visible item**, empty scenes → 0 items | my hand-checked recall 0.82 (1024) / 0.75 (1280), min 0.33 (kf01); precision ≈ 0.97 | target = lower-resolution mean (0.75) rounded down 5 pp for run-to-run model variance + on-device capture; menu Check 1 (M0a) stays **0.35** |
| **2 — overlay attachment** | **≥ 45 % of scanned frames** with correct+visible overlay during pan/tilt/shake (stretch 50 %; secondary **≥ 90 % correct-when-locked**) | 56.2 % compressed / 50.9 % shake; conditional 93 % / 94 % | 5–11 pp margin for Android Chrome WASM at 30 fps on the reference phone; denominator = scanned GT spans (stated) |
| **3 — off-screen relock** | **≤ 3000 ms on ≥ 80 % of revisits**; **wrong-item relocks = 0**; **empty-frame ghost overlays = 0** (hard gates) | 9/10 revisits ≤ 2.9 s (median 0 s), 1 shake revisit censored > 2 s; wrong 0/0 and ghosts 0 reproduced by both runs | offline worst is already 2.9 s; 3.0 s / 80 % absorbs the censored miss and modest on-device slowdown; 0-wrong is a hard invariant (already met) |
| **4 — voice-to-visual highlight** | **≤ 250 ms p95** (median ≤ 150 ms) from client receipt of `highlight(ids)` to first rendered highlight frame | **architecture-derived — no M0b measurement exists** (`highlight(ids)` lands in M1): one WS message + box lookup + next-rAF draw (≤ 33 ms) + WASM-tracker main-thread contention | must be instrumented with `performance.now()` in M1 and re-locked if the measurement differs; do not treat as a measured baseline |

**Resolution recommendation:** **1024 px long edge** for shelf keyframe scans — recall
equal-or-better (0.82 vs 0.75; builder 0.77 vs 0.74), payload ≈ 30–40 % smaller (R7 flaky
mobile networks), latency difference is network-dominated (medians 6.8 s vs 4.3 s on one
day's sample — resolution effect is inside run-to-run noise).

**Empty-scene invariant (M1/M2):** a scan on an empty scene must emit **0 items** at any
resolution, repeated runs — verified 2/2 by the builder and reproduced by my re-run; the
builder's strengthened reject prompt (added after fridge parts were emitted as items) must
be kept. Near-empty scenes: ≤ 2 items (measured 0).

## Caveats / discrepancies

1. **FPS not reproducible as reported** (47.4/47.1): machine-load dependent on a shared
   2-core box; range 30.5–47.4 fps across three runs, all semantic metrics identical.
2. **One shake revisit never relocked** within its 2 s span (censored > 2 s) — not flagged
   in the builder report; affects how Check 3 is grounded (hence "≥ 80 %", not "all").
3. **Ground-truth expectation noise in `KEYFRAME_EXPECTATIONS`:** `[olive]` (kf02/kf12),
   `[mayonnaise]` (kf02/kf12), `[dip/hummus]` (kf01), `[shrimp]` (kf09) are not clearly
   visible in the images — they deflate the builder's reported recall independently of
   model quality. My hand-checked groups are the fairer basis; both are in `scores.json`.
4. **Non-food emission:** kf12 kettle labeled "Water Pitcher" at both resolutions →
   recommend Check 1 include a precision term (≥ 0.90), not recall alone.
5. **Box validity ≠ box uniqueness:** 69/69 valid, but kf09 #4 overlaps #1 and kf08@1280
   over-segments; cross-res geometry is otherwise stable (IoU 0.89, my matcher).
6. Sample sizes: 2 clips × 1 trajectory, 24 scan calls + 6 re-scans, one model, one day.
   These are baselines to lock thresholds from (U7), not quality claims.
7. Group recall is a **proxy** — item-level truth (frozen per-keyframe item lists) should be
   frozen in M1 if Check 1 is to be graded item-by-item; group recall was used because only
   keyword groups were hand-checkable here.

## Reproduce

```bash
cd /home/agentuser/dev/live-compare-m0b
node --import tsx golden/meal/Meal_03_compare/scorer_m0b/verify-timeline.mjs      # timeline match table
node --import tsx golden/meal/Meal_03_compare/scorer_m0b/build-sheets.mjs         # keyframe/timeline sheets + MAD matrix
node --import tsx golden/meal/Meal_03_compare/scorer_m0b/score.mjs --tracker      # independent tracker pass (~2 min)
node --import tsx golden/meal/Meal_03_compare/scorer_m0b/grade-scan.mjs           # recall recompute + box overlay sheets
node --import tsx golden/meal/Meal_03_compare/scorer_m0b/score.mjs --rescan=kf01,kf07,kf09,kf10 --res=1024,1280  # 6 API calls
node --import tsx golden/meal/Meal_03_compare/scorer_m0b/compile-scores.mjs       # -> scores.json
```

**Outputs:** `report.md` (this file) · `scores.json` (machine-readable findings + proposed
targets) · `score.mjs`, `verify-timeline.mjs`, `build-sheets.mjs`, `grade-scan.mjs`,
`compile-scores.mjs` · `tracker-verify.json`, `timeline-verify.json`, `recall-verify.json`,
`rescan-verify.json`, `tracker-run.log`, `rescan.log`, `builder-rerun-tracker.{json,md}`,
`sheet_keyframes.jpg`, `sheet_timeline.jpg`, `boxes_sheet_1..3.jpg`, `timeline_frames/`.
