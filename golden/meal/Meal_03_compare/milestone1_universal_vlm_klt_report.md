# Contract #934 — Milestone 1: Universal VLM + 30 FPS KLT tracker

**Date:** 2026-12-24 · **Branch:** `task/934-bg-refine-90pct-gates` (not merged) · **Zero Gemini calls**
**Source:** unmodified `live_food_720p.mp4`, 720×1280, 30 FPS, 66.47 s (intro warm-up excluded from the measured timeline)

## Verdict

The universal architecture works end-to-end (automatic novel-scene capture → ultra-lean full-frame VLM →
persistent inventory → per-object KLT propagation → two-stage Path B v2 rendering), but it does **not** meet
the ≥90 % capture/lock target yet:

- **Food recall: 45.5 % (10/22 groups)**
- **Complete-coverage attachment: 57.6 %**
- **Real-time attachment at today's VLM latency: 4.6 %**

The dominant remaining gaps are (1) the VLM's per-scene recall on dense shelves and (2) KLT segment lifetime
(median 36 frames ≈ 1.2 s) versus a 3.4 s median VLM latency.

## Pipeline

Script: `scripts/universal-vlm-klt-demo.py` (staged `--stage capture|vlm|track|render|score|all`).

1. **Novel-scene capture.** 30 FPS decode; Shi–Tomasi corners + forward–backward KLT at 360×640 tracks
   ~300 points continuously. A scene is captured when cumulative median-flow path exceeds 50 % frame width
   (or histogram novelty spikes), no more often than every 4 s, at the sharpest frame in a ~0.4 s window
   (Laplacian ≥ 45, ≥ 100 tracked points). **16 scenes** were captured at
   2.5, 6.8, 10.9, 14.9, 18.9, 22.9, 27.0, 31.1, 35.4, 39.4, 43.4, 47.7, 51.9, 56.3, 60.4 and 64.8 s.
   The grid was visually inspected: door packs, jars, cheesecake/cans, freezer fish/red bag, green packs,
   shrimp/meat, and both revisits (60.4 s door, 64.8 s jars) are all present.
2. **Universal full-frame VLM.** Every captured scene, serially (1-in-flight), to
   `deepseek-v4.1-flash-1017` with `thinking:{type:"disabled"}`, 1024 px, `max_tokens:900`,
   `temperature:0.1`, JSON mode and a compact `knownItems` list (plain labels; the tuning iteration removed
   the `#ID` prefixes the first run leaked into labels). Output schema is only
   `{label, box_2d, kcal, level}`. Bilingual/synonym canonical tokens plus crop-histogram/average-hash and
   KLT-propagated spatial IoU dedupe revisits to the same persistent `#ID`.
3. **KLT point-cluster tracker.** For each detection, the tracked corners inside its box are followed at
   30 FPS; boxes are propagated with a robust similarity fit of that object's own cluster (global-flow
   fallback for ≤1 s), One-Euro smoothed, and dropped cleanly on viewport exit, severe smear or loss.
   A later detection of the same `#ID` starts a fresh segment with the same ID.

## Results

| Metric | Result |
|---|---|
| Captured novel scenes | 16 |
| VLM detections accepted | 68 |
| Persistent inventory objects | 24 |
| Food recall | **45.5 % (10/22)** |
| Naming precision (non-food leaks) | **100 %** (0 water pitchers, 0 drawers) |
| Duplicate pairs | **0** |
| Complete-coverage attachment | **57.6 %** of 1,108 food-visible frames |
| Real-time attachment (`scene + latency`) | **4.6 %** |
| Empty-panel ghost frames (complete / real-time) | **0 / 0** |
| VLM calls | 16 |
| Median / p95 call latency | **3,442 ms / 7,501 ms** (all 16 calls) |
| Total tokens | **15,113** |
| Video | 720×1280, 30 FPS, 66.47 s, H.264 yuv420p +faststart, 14,874,757 bytes |

Attachment denominator: frames inside the manifest's non-empty timeline spans (1,108 frames); empty spans
(52.3–53.3 s, 57.05–57.55 s) are counted only for ghosts. “Complete coverage” activates a box at its captured
scene frame; “real-time” activates the same propagated box only at `scene_time + measured_latency`.

### Persistent inventory (24)

#1 Green Olives · #2 Sliced Cheese · #3 Orange Juice Bottle · #4 Ground Coffee Bag · #5 Snack Bar Wrapper ·
#6 Canned Food · #7 Peanut Butter Jar · #8 Red Pepper Jelly Jar · #9 Orange Marmalade Jar · #10 Dark Sauce Jar ·
#11 Beer Bottle · #12 Sliced Smoked Salmon · #13 Sliced Meat Package · #14 Coca-Cola Can · #15 Red Bull Can ·
#16 Basque Cheesecake · #17 Yellow Yogurt Tub · #18 Yellow Food Container · #19 Green Salad Bag ·
#20 Frozen Bread Rolls · #21 Frozen Pastry · #22 Frozen White Fish Fillet · #23 Frozen Chicken Pieces ·
#24 Frozen Mixed Bell Pepper Strips

### Line-by-line 22-group score

Ground truth audited against `scorer_m0b/grade-scan.mjs` (`MY_GROUPS`) and expanded to distinct visible
products; matching is whole-token/stem with zone windows (door 1.6–3.4/60.8–63.8 s, jars
4.8–8.2/13.2–15/64.1–66.4 s, cheesecake/cans 8.8–13 s, freezer 21.2–51.4 s).

| Group | Zone | Result |
|---|---|---|
| Olives | door | **MATCHED → #1 Green Olives** |
| Cheese / feta pack | door | **MATCHED → #2 Sliced Cheese** |
| Cured-meat pack | door | MISSED |
| Mustard jar | jars | MISSED |
| Honey jar | jars | MISSED |
| Jam jar | jars | MISSED |
| Spread jar | jars | **MATCHED → #7 Peanut Butter Jar** |
| Soy sauce bottle | jars | MISSED |
| Chili crisp/paste | jars | MISSED |
| Saucisson / cured sausage | jars | MISSED |
| Basque cheesecake | cheesecake/miso | **MATCHED → #16 Basque Cheesecake** |
| Yogurt / cream tubs | cheesecake/miso | **MATCHED → #17 Yellow Yogurt Tub** |
| Produce pouch / salad bag | cheesecake/miso | **MATCHED → #19 Green Salad Bag** |
| Coca-Cola can | cans | **MATCHED → #14 Coca-Cola Can** |
| Orangina / blue soda can | cans | MISSED |
| Chocolate cake | cans | MISSED |
| Frozen chicken | freezer | **MATCHED → #23 Frozen Chicken Pieces** |
| White fish fillet | freezer | **MATCHED → #22 Frozen White Fish Fillet** |
| Frozen fries / potato | freezer | MISSED |
| Frozen meat | freezer | MISSED |
| Green frozen vegetables | freezer | **MATCHED → #19 Green Salad Bag** |
| Mushrooms | freezer | MISSED |

Valid VLM synonyms visible in the inventory but not counted above because they fall outside a group's zone or
are distinct products (e.g. #8 Red Pepper Jelly Jar, #9 Orange Marmalade Jar, #15 Red Bull Can,
#24 Frozen Mixed Bell Pepper Strips) are retained in inventory; the table above is the transparent,
pre-registered 22-group denominator.

### Revisit behaviour

- **60.8 s door revisit:** 5 active segments; object IDs 4, 6, 7, 10 and 12 were first confirmed before the
  revisit → **100 % stable IDs** at that instant.
- **64.1 s jars revisit:** no segment was active at the exact 64.1 s frame (the captured revisit scene is at
  64.8 s, where the same objects #7/#10/#5 reappear with their persistent IDs).

## Proof video & Drive

- `milestone1_universal_vlm_klt_demo.mp4` — https://drive.google.com/file/d/1EhyeSvbn6m0vtQSBTW6Q7KvqOMb2kiWJ/view
- `milestone1_universal_vlm_klt_sheet.jpg` — https://drive.google.com/file/d/11t--_P1ve8ZXTqSUUrjyjctyBiv5lWN-/view

Both were uploaded to Drive folder `Live food camera` (`1bKYPkLNrbMop3eIB8-HWu0LNf9G8yGAy`) and verified with
`rclone lsjson`. The contact sheet was visually inspected (door packs, jars, cheesecake/cans, freezer,
distractor rejection, revisit keeping `#ID`).

## Honest limitations

- Recall is limited by the VLM under-labeling dense shelves (mustard/honey/jam/soy/chili/sausage jars are
  present in the fat frames but are named generically by the model, e.g. “Dark Sauce Jar”).
- Some propagated segments drift onto neighbouring packs (e.g. a peppers segment over mushrooms), so
  attachment overstates semantic correctness for individual boxes.
- Real-time attachment (4.6 %) quantifies the Milestone 2 speed gap: median segment life is ~1.2 s while
  median VLM latency is ~3.4 s.
