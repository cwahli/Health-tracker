# Live Compare M0b benchmark report

- Date: 2026-12-22T01:42:11.108Z
- Contract: #934 · M0b card: #936
- Clip source: Google Drive `1Nf_0HOll6zhWouBO2AY61ddrMITft144` (live_food.mp4) — master never committed.

## Part 1 — whole-scene tracker (pure-TS ORB/rBRIEF + RANSAC homography + One-Euro)

| Clip | FPS | Frames | Proc FPS | Avg ms | P95 ms | Tracked % | Scanned tracked % | Scanned correct % | Overlay attach % | Empty frames | Empty ghost overlays | Wrong-item relocks | Wrong visible frames |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| compressed | 30 | 1994 | 36.2 | 27.62 | 59.61 | 41.5 | 60.4 | 60.4 | 56.2 | 45 | 0 | 0 | 0 |

### compressed

- Registered keyframes: kf01, kf02, kf03, kf04, kf05, kf06, kf07, kf08, kf09, kf12
- Jitter reduction (raw → One-Euro smoothed corner energy): 51.2% (942.818 → 460.046, 802 consecutive pairs)
- Empty spans: 45 frames, tracked 0, ghost overlays 0
- Wrong-item relocks: 0; wrong visible frames: 0
- Cross-scene keyframe pairs: 45, false matches: 0
- Revisit relock latency: fridge_bun_containers@12.2s → kf04 in 0s · fridge_top_shelf@13.2s → kf12 in 0s · freezer_red_bag@34s → kf06 in 1.9s · fridge_door_packs@60.8s → kf01 in 2.73s · fridge_top_shelf@64.1s → kf02 in 0s

