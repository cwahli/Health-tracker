# Live Compare latency bench — full vs two-pass vs one-call progressive

- Generated: 2026-12-22T17:08:34.769Z
- Gemini model config: `gemini-3.5-flash-lite` (vision REST; zero barcode/OFF/catalog calls); recorded row models: `gemini-3.1-flash-lite`
- Note: configured `gemini-3.5-flash-lite` free-tier RPD was exhausted; rows were measured with the substitute above (identical prompts/schemas). Prod defaults unchanged.
- Images: keyframes kf02, kf05, kf08, kf10 + golden menus set3_restaurant_menu_page1.jpg, set3_restaurant_menu_page2.jpg
- Long edges: 512, 640, 768, 1024px; modes: full, progressive (full = legacy single-pass, progressive = 2-call, single = 1-call ordered stream); recorded cells: 72 Gemini + 96 OpenKodo + 2 thinking probes

| Long edge | Mode | Samples | Err | TTFI avg | TTFI p95 | Pass1 avg | Pass2 avg | Total avg | Recall | Empty ghosts | Water #1 | Box valid | Box tight |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 512 | full | 6 | 0 | —ms | —ms | —ms | —ms | 4499.2ms | 71% (5/7) | 0 | 0 | 100% | 100% |
| 512 | progressive | 6 | 0 | 1956.8ms | 2804ms | 2818.3ms | 5584.6ms | 5170ms | 71% (5/7) | 0 | 0 | 100% | 96% |
| 512 | single | 6 | 0 | 2913.4ms | 4983ms | 4066.7ms | 5313.2ms | 5612.8ms | 71% (5/7) | 0 | 0 | 100% | 95% |
| 640 | full | 6 | 0 | —ms | —ms | —ms | —ms | 7741.8ms | 71% (5/7) | 0 | 0 | 100% | 97% |
| 640 | progressive | 6 | 1 | 2098ms | 3077ms | 2293ms | 16785.8ms | 13648.4ms | 57% (4/7) | 0 | 0 | 100% | 95% |
| 640 | single | 6 | 0 | 2086.6ms | 3447ms | 2515.5ms | 4059.2ms | 3920.3ms | 43% (3/7) | 0 | 0 | 100% | 95% |
| 768 | full | 6 | 0 | —ms | —ms | —ms | —ms | 10537.3ms | 57% (4/7) | 0 | 0 | 100% | 97% |
| 768 | progressive | 6 | 1 | 29588.5ms | 110051ms | 24396.6ms | 33476ms | 26992.8ms | 83% (5/6) | 0 | 0 | 100% | 96% |
| 768 | single | 6 | 1 | 2246.6ms | 3583ms | 2784.6ms | 4617.2ms | 4617.4ms | 57% (4/7) | 0 | 0 | 100% | 95% |
| 1024 | full | 6 | 0 | —ms | —ms | —ms | —ms | 5523.8ms | 86% (6/7) | 0 | 0 | 100% | 98% |
| 1024 | progressive | 6 | 0 | 2433ms | 4214ms | 2976.7ms | 11079.2ms | 9538.3ms | 86% (6/7) | 0 | 0 | 100% | 96% |
| 1024 | single | 6 | 1 | 6984.4ms | 26325ms | 7350.6ms | 8956.2ms | 8956.4ms | 71% (5/7) | 0 | 0 | 100% | 95% |

## Sparse-frame gemini-3.8-live zero-RPD WebSocket probe

- Model: `gemini-3.8-live`; image: kf02; transport: gemini-live websocket (compare_live session capacity, zero REST RPD)

| Connected | Connect ms | Tool-call ms | Items | Recall | Box valid | Box tight | Audio bytes | Error |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| true | 131 | 3017 | 8 | 3/4 | 100% | 100% | 0 | — |
- Labels: mustard jar; sauce jar; sauce jar; honey jar; sauce bottle; sausage; sliced fruit; tub

## Live voice drop-in probe: `gemini-live-1` (BidiGenerateContent / /api/gemini/live-ws)

- Transport: /api/gemini/live-ws BidiGenerateContent (same config as relay; zero REST RPD); thinking_level: omitted; question: `Which food in my fridge is the healthiest #1 choice for me? Call highlight(ids=[...]) with the exact manifest item id(s) you recommend, then tell me briefly.`

| Ready | Connect ms | Setup complete ms | Manifest inject ok (role=user, turnComplete=false) | Highlight fired | Highlight ids | Highlight ms after question | Highlight ms total | First audio ms | Turn complete | Pass | Error |
|---|---:|---:|---|---|---|---:|---:|---:|---|---|---|
| true | 102 | 911 | true (1152 chars) | true | ["kf_2_i6"] | 650 | 1356 | 1916 | true | true | — |
- Reply text: `Based on your profile, the sausage is your best option due to its high protein and low`

## server.ts skipThinking before/after

| Variant | Image | Long edge | Latency | Error |
|---|---|---:|---:|---|
| default_thinking | kf02 | 1024 | 3279ms | — |
| skip_thinking_budget0 | kf02 | 1024 | 2454ms | — |

## Picked config

**512px long edge + two-pass progressive (2 calls)** — fastest TTFI among configs with recall >= 70%, 0 empty ghosts, no water-pitcher #1: TTFI avg 1956.8ms (p95 2804ms), Pass 1 avg 2818.3ms, Pass 2 avg 5584.6ms, total avg 5170ms, recall 71% (5/7). Meets the <2500ms TTFI target.
Other qualifying progressive configs: 1024px TTFI avg 2433ms, recall 86%, total avg 9538.3ms (kept at 1024px app default for existing tests/back-compat).

OpenKodo `openkodo/deepseek-v4.1-flash-1214` single-call qualified configs (0 errors, 100% box validity): 512px TTFI avg 1851ms, TTFT avg 1360.8ms, eff 165.8 tok/s, recall 86%, full completion avg 5502.2ms; 1024px TTFI avg 1710.5ms, TTFT avg 1355.3ms, eff 190.4 tok/s, recall 86%, full completion avg 11033.7ms.
OpenKodo `openkodo/glm-5.3-flash` single-call qualified configs (0 errors, 100% box validity): 512px TTFI avg 1716.5ms, TTFT avg 1510.5ms, eff 268.9 tok/s, recall 71%, full completion avg 3226.8ms; 640px TTFI avg 2242.3ms, TTFT avg 1912.8ms, eff 266.9 tok/s, recall 86%, full completion avg 4117.5ms; 768px TTFI avg 2028.7ms, TTFT avg 1935.7ms, eff 213.2 tok/s, recall 71%, full completion avg 4097.5ms; 1024px TTFI avg 1941ms, TTFT avg 1642.3ms, eff 239.9 tok/s, recall 43%, full completion avg 3044.3ms.

OpenKodo models stay opt-in wiring only: compare per-model rows above for resolution box collapse, full-mode JSON failures and completion latency. The selected opt-in config remains 512px single-call unless the report recommendation says otherwise.
