# Contract #934 — Part A thinking-level matrix + Part B montage demo

**Date:** 2026-12-24 · **Branch:** `task/934-bg-refine-90pct-gates` (not merged) · **Zero Gemini calls**

## Part A — Thinking-level & model efficiency matrix

**Setup:** two numbered 1024 px cropped-montage grids built from the unmodified 1× `live_food_720p.mp4`
(frame 10 s door/jars, frame 45 s freezer), detections cropped with `sharp`.
- Grid 1: 8 cells (6 food + 2 non-food: empty tray, fridge panel).
- Grid 2: 7 cells (4 food + 3 non-food: freezer rail, shelf edge, panel).
- Ground truth hand-checked by visual inspection of both grids.
- Serial 1-in-flight, 30 s per-call cap, `max_tokens` 2500 (a 900 cap truncated every thinking level to
  an empty answer), `response_format: json_object`.
- `disabled` = `thinking:{type:"disabled"}` (deepseek) / `reasoning_effort:"none"` (glm);
  `low|medium|high` = `reasoning_effort`.

| Model | Thinking | Accepted | Latency (median) | Prompt tok | Completion / reasoning tok | Total tok | Grids parsed | Food/non-food accuracy |
|---|---|---|---|---|---|---|---|---|
| `deepseek-v4.1-flash-1017` | disabled | 2/2 (200) | **2,252 ms** | 1,051 | ~184 / 0 | **1,222** | **2/2** | 67 % |
| `deepseek-v4.1-flash-1017` | low | 2/2 (200) | 12,303 ms | 1,077 | ~2,383 / ~1,980 | 3,344 | 1/2 | **88 %** |
| `deepseek-v4.1-flash-1017` | medium | 2/2 (200) | 18,787 ms | 1,077 | 2,500 / 2,500 | 3,577 | 0/2 | n/a |
| `deepseek-v4.1-flash-1017` | high | 2/2 (200) | 19,591 ms | 1,077 | 2,500 / 2,500 | 3,577 | 0/2 | n/a |
| `deepseek-v4.1-flash-1214` | disabled | 2/2 (200) | 3,455 ms | 1,051 | ~184 / 0 | 1,222 | 2/2 | 67 % |
| `deepseek-v4.1-flash-1214` | low | 2/2 (200) | 12,798 ms | 1,077 | ~2,290 / ~1,879 | 3,156 | 1/2 | 75 % |
| `deepseek-v4.1-flash-1214` | medium | 2/2 (200) | 15,796 ms | 1,077 | 1,848 / 1,674 | 2,925 | 1/2 | 86 % |
| `deepseek-v4.1-flash-1214` | high | 2/2 (200) | 20,230 ms | 1,077 | 2,500 / 2,500 | 3,577 | 0/2 | n/a |
| `glm-5.3-flash` | disabled | 0/2 (timeout) | 30,000 ms | — | — | — | 0/2 | n/a |
| `glm-5.3-flash` | low | 0/2 (timeout) | 30,000 ms | — | — | — | 0/2 | n/a |
| `glm-5.3-flash` | medium | 0/2 (timeout) | 30,000 ms | — | — | — | 0/2 | n/a |
| `glm-5.3-flash` | high | 0/2 (timeout) | 30,000 ms | — | — | — | 0/2 | n/a |

Honest notes:
- `reasoning_effort` levels are **accepted** (HTTP 200) on both deepseek models, but medium/high spend the
  whole 2,500-token budget on reasoning and return no JSON at all (`cells=null` on both grids).
- `glm-5.3-flash` did not answer within 30 s at any level; nothing can be claimed about its thinking params.
- Accuracy is over a small hand-checked sample (15 cells), so treat it as directional.

**Efficiency winner: `deepseek-v4.1-flash-1017` + `disabled`** — 2.25 s median, 1.2k tokens, both grids
parsed. Accuracy-aware runner-up: `deepseek-v4.1-flash-1214` + `medium` (86 % but 15.8 s / 2.9k tokens).
glm is eliminated (timeouts).

## Part B — Working montage demo (66.4 s, 1×, rebuilt standalone)

The old `pathb_v2` scripts had been deleted, so the pipeline was rebuilt from the surviving ONNX spotter
(`scripts/pathb-v2-stage1-demo.py`, staged `--track/--vlm/--render/--score`):

- YOLOE-26n spotter at 15 Hz over the unmodified 1× clip + IoU/velocity tracker on the 30 fps timeline
  (174 merged tracks), 18 % context margin crops, numbered 2×4 1024 px montages, **serial** OpenKodo
  `deepseek-v4.1-flash-1017` (`thinking:disabled`, `max_tokens 1500`, `temperature 0.1`, JSON mode),
  real-latency scheduling (`t_result = t_send + measured latency`), bilingual token dedupe.
- Two-stage visibility in the render: pending tracks get **only dim cyan brackets**; confirmed foods get
  colour-coded L brackets, a 0.6 s lock-on pulse, `#ID label · kcal` pills and dock rows; non-food is
  silently dropped and never gets an ID or a dock row.

| Metric | Result |
|---|---|
| Food recall | **13.6 %** (3/22: Jam jar, Yogurt/cream tub, Mixed vegetables) |
| Naming precision | **100 %** (0 water pitchers, 0 fridge drawers) |
| Duplicate pairs | **0** |
| Live confirmed-box attachment | **15.2 %** of 1 s bins (270/1,994 rendered frames = 13.5 %) |
| Revisit ID stability | 60.8 s: 0 active; 64.1 s: 6 active, 5 stable (**83.3 %**) |
| VLM calls / latency / tokens | 8 batches · median **2,810 ms** (1,950–3,400) · **5,545** tokens |
| Video | 720×1280, 30 fps, 66.4 s, H.264 yuv420p +faststart, **12.6 MB** |

Honest limits: the broad spotter boxes are mostly fridge structure (drawer fronts, frames, handles) and the
VLM correctly rejects them, so recall is far below the 85–90 % target. Boxes are detector-broad, not tight
segmentations, and the async queue still runs past the tour end for later batches. The mechanism (two-stage
pruning, persistent IDs, clean dock) works; the detector is the bottleneck.

Drive (`Live food camera`), verified with `rclone lsf`:
- `stage1_montage_working_demo.mp4`
- `stage1_montage_contact_sheet.jpg` (6 frames: door packs, jars, cans/cheesecake/miso, freezer, distractor
  rejection, revisit keeping `#ID`)
