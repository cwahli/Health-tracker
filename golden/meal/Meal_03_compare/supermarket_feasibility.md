# Supermarket live-annotation feasibility (read-only study)

**Date:** 2026-12-24 · **Clips:** owner's `Frozen.mp4`, `Biscuit.mp4`, `Bread.mp4` (Drive `1uTLsrs9hA29pG183CC7n6wCOOrXhcvlq`)
**Method:** read-only; no app code changed, no branch merge, zero Gemini calls. Temp MP4s deleted after the study.
**Probe model:** Part A winner `openkodo/deepseek-v4.1-flash-1017`, thinking disabled, one sharp frame per clip, 640 px.

## Telemetry (ffprobe + 10 fps gray-frame analysis at 480 px)

| Clip | Duration | Resolution | FPS | Orientation | Pan speed (% frame width/s) | Median Laplacian var | Frames over sharp floor |
|---|---|---|---|---|---|---|---|
| Frozen | 19.54 s | 1920×1080 HEVC | ~29.99 | landscape | 39.6 % | 1,781 | 100 % |
| Biscuit | 20.90 s | 1920×1080 HEVC | 30 | landscape | 70.8 % | 1,721 | 100 % |
| Bread | 15.89 s | 1920×1080 HEVC | ~30 | landscape | 79.2 % | 1,648 | 100 % |

All three clear the sharpness floor numerically, but the contact sheets show real motion blur during fast pans (Bread fastest at ~79 % width/s, Biscuit ~71 %), so pan speed, not Laplacian variance, is the limiting factor.

## Contact sheets (visually inspected)

- `supermarket_frozen_sheet.jpg` — glass-door freezer aisle, dense rows of tubs/jars/ice cream; strong glass reflections and glare.
- `supermarket_biscuit_sheet.jpg` — biscuit shelf, tightly packed boxes with many identical facings (Genoise, Oreo, BN, Knapper); visible blur at 13.9 s / 17.4 s.
- `supermarket_bread_sheet.jpg` — bread shelf, dense bags, heavy blur in the first half, sharper later.

## The four questions

1. **Item density per frame.** Visually 30–50+ products in Frozen (door rows), 25–40 in Biscuit, 20–35 in Bread. The VLM does not enumerate them all: the probe returned 15 / 12 / 12 items, i.e. it names a subset, so live labels would always be partial unless more montages are processed.
2. **Readability & glare (640 px vs 1024 px, same region compared side by side in `supermarket_readability_640_vs_1024.jpg`).** Large brand text is readable at both sizes; 1024 px is clearly crisper on small print (e.g. "Cadbury Fingers"). Frozen glass glare washes out whole regions at both sizes, and Bread's motion blur hides most text. Small nutrition/Nutri-Score cues are not reliably readable at either size on moving frames.
3. **Tracking & repeated facings.** Shelves are planar (good for 2D homography), but they are highly repetitive: Biscuit returned 11/12 rows with the same label ("Cadbury Fingers") and Bread 10/12 ("Pain de mie complet"). ORB/ByteTrack will be confused by identical facings; duplicate suppression and per-facing identity are essential. Frozen is varied and tracked better (15 distinct-ish labels).
4. **1-call sanity probe (3 calls total).**

| Clip | Status | Latency | Items | Box validity | Box area coverage | Overlapping box pairs | Error |
|---|---|---|---|---|---|---|---|
| Frozen | 200 | **56,408 ms** | 15 | 100 % | 32.0 % | 0 | none |
| Biscuit | 200 | 8,878 ms | 12 | 100 % | 8.1 % | 0 | none |
| Bread | 200 | 11,824 ms | 12 | 100 % | 22.9 % | 0 | none |

Boxes are tight and non-overlapping (legible annotation geometry), but latency is 9–56 s per call: far above the 1.5–2 s live cadence. At 15 boxes with 32 % coverage a kcal + traffic-light pill per item would be crowded but not overlapping.

## Verdict

**Feasible as an async "snapshot annotation", not yet as live moving-camera annotation.**
- Product recognition works on varied shelves (Frozen) but collapses into duplicates on repeated facings (Biscuit/Bread) without a stronger identity/dedupe layer.
- Nutrition-cue OCR is limited by glass glare and motion blur; 1024 px helps text marginally, not enough for Nutri-Score.
- The VLM latency (9–56 s) rules out a live 1.5–2 s loop with the current cloud models; a viable design is a local detector (YOLO/ByteTrack) for instant locking + async VLM naming of the top-k confirmed items, with labels shown only after confirmation.
