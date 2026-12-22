# Live Compare latency bench — full vs two-pass vs one-call progressive

- Generated: 2026-12-22T16:34:52.784Z
- Gemini model: `gemini-3.1-flash-lite` (vision REST; zero barcode/OFF/catalog calls)
- Images: keyframes kf02, kf05, kf08, kf10 + golden menus set3_restaurant_menu_page1.jpg, set3_restaurant_menu_page2.jpg
- Long edges: 512, 640, 768, 1024px; modes: full, progressive (full = legacy single-pass, progressive = 2-call, single = 1-call ordered stream); recorded cells: 72 Gemini + 48 OpenKodo + 2 thinking probes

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

## OpenKodo OpenAI-compatible vision probe (head-to-head)

- Model: `openkodo/deepseek-v4.1-flash-1214` (API model `deepseek-v4.1-flash-1214`); base: https://api.openkodo.dev/v1; key loaded: yes (runtime, never logged); recorded calls: 48; modes: single, full; resolutions: 512, 640, 768, 1024

| Long edge | Mode | Samples | Err | TTFI avg | TTFI p95 | Total avg | Recall | Empty ghosts | Water #1 | Box valid | Box tight |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 512 | single | 6 | 0 | 1851ms | 2286ms | 5502.2ms | 86% (6/7) | 0 | 0 | 100% | 100% |
| 512 | full | 6 | 3 | —ms | —ms | 6936.7ms | 86% (6/7) | 0 | 0 | 100% | 100% |
| 640 | single | 6 | 0 | 1630.2ms | 1853ms | 15578.2ms | 86% (6/7) | 0 | 0 | 56% | 56% |
| 640 | full | 6 | 4 | —ms | —ms | 5958.5ms | 100% (3/3) | 0 | 0 | 100% | 100% |
| 768 | single | 6 | 0 | 1948.8ms | 2004ms | 10359ms | 71% (5/7) | 0 | 0 | 25% | 24% |
| 768 | full | 6 | 3 | —ms | —ms | 5640.7ms | 100% (3/3) | 0 | 0 | 100% | 100% |
| 1024 | single | 6 | 0 | 1710.5ms | 1951ms | 11033.7ms | 86% (6/7) | 0 | 0 | 100% | 100% |
| 1024 | full | 6 | 1 | —ms | —ms | 8472ms | 86% (6/7) | 0 | 0 | 100% | 100% |

## Sparse-frame gemini-3.8-live zero-RPD WebSocket probe

- Model: `gemini-3.8-live`; image: kf02; transport: gemini-live websocket (compare_live session capacity, zero REST RPD)

| Connected | Connect ms | Tool-call ms | Items | Recall | Box valid | Box tight | Audio bytes | Error |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| true | 131 | 3017 | 8 | 3/4 | 100% | 100% | 0 | — |
- Labels: mustard jar; sauce jar; sauce jar; honey jar; sauce bottle; sausage; sliced fruit; tub

## server.ts skipThinking before/after

| Variant | Image | Long edge | Latency | Error |
|---|---|---:|---:|---|
| default_thinking | kf02 | 1024 | 3279ms | — |
| skip_thinking_budget0 | kf02 | 1024 | 2454ms | — |

## Picked config

**512px long edge + two-pass progressive (2 calls)** — fastest TTFI among configs with recall >= 70%, 0 empty ghosts, no water-pitcher #1: TTFI avg 1956.8ms (p95 2804ms), Pass 1 avg 2818.3ms, Pass 2 avg 5584.6ms, total avg 5170ms, recall 71% (5/7). Meets the <2500ms TTFI target.
Other qualifying progressive configs: 1024px TTFI avg 2433ms, recall 86%, total avg 9538.3ms (kept at 1024px app default for existing tests/back-compat).

OpenKodo single-call qualified configs (0 errors, 100% box validity): 512px TTFI avg 1851ms, recall 86%, total avg 5502.2ms; 1024px TTFI avg 1710.5ms, recall 86%, total avg 11033.7ms.

OpenKodo is opt-in wiring only: 640/768px single-call box validity collapses (56%/25%), legacy full mode failed JSON parsing on 11/24 attempts, and 1024px total latency balloons (~11s avg). The selected opt-in config is 512px single-call.
