# Live Compare M0a benchmark (food_compare_live)

- Date: 2026-12-21T22:37:50.740Z
- Model: `gemini-3.5-flash-lite` · topN=5 · worstCallouts=2 · resolutions=1024/1280px
- Upload model: Wi-Fi 25 Mbps · throttled mobile 1.5 Mbps (simulated from payload bytes; API latency is measured).
- Ground truth: `golden/meal/Meal_03_compare/expected.json` (labels = item names; boxes = group boundingBox2D, IoU>=0.3 proxy).

| Set | Res px | Imgs | KB | API ms | Up Wi-Fi ms | Up 4G ms | E2E Wi-Fi ms | E2E 4G ms | Items | Ranked | Label R | Label P | Box hit | Rec rank | Tokens |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1024 | 3 | 421 | 4501 | 138 | 2301 | 4639 | 6802 | 6 | 5 | 0.83 | 0.83 | 0.33 | 1 | 5387 |
| 1 | 1280 | 3 | 613 | 16496 | 201 | 3349 | 16697 | 19845 | 7 | 5 | 1 | 0.86 | 0.67 | 1 | 5544 |
| 2 | 1024 | 4 | 568 | 6362 | 186 | 3102 | 6548 | 9464 | 4 | 4 | 0 | 0 | 1 | 1 | 6200 |
| 2 | 1280 | 4 | 793 | 3487 | 260 | 4329 | 3747 | 7816 | 4 | 4 | 0.25 | 0.25 | 1 | 1 | 6221 |
| 3 | 1024 | 2 | 340 | 8094 | 111 | 1858 | 8205 | 9952 | 23 | 5 | 0.24 | 0.91 | 0 | 1 | 5611 |
| 3 | 1280 | 2 | 481 | 8788 | 158 | 2626 | 8946 | 11414 | 37 | 7 | 0.44 | 0.89 | 0 | 1 | 6959 |
| 4 | 1024 | 1 | 168 | 9560 | 55.04 | 917 | 9615 | 10477 | 29 | 5 | 0.96 | 1 | 0.25 | 1 | 4810 |
| 4 | 1280 | 1 | 236 | 8333 | 77.25 | 1287 | 8410 | 9620 | 28 | 7 | 0.96 | 1 | 0 | 1 | 5121 |
| 5 | 1024 | 1 | 191 | 22788 | 62.47 | 1041 | 22850 | 23829 | 7 | 7 | 0.46 | 0.86 | 0 | 1 | 3727 |
| 5 | 1280 | 1 | 262 | 5990 | 85.74 | 1429 | 6076 | 7419 | 6 | 6 | 0.42 | 1 | 0 | 1 | 3376 |
| 6 | 1024 | 1 | 211 | 7503 | 69.23 | 1154 | 7572 | 8657 | 34 | 5 | 0.57 | 0.5 | 0.33 | 1 | 5177 |
| 6 | 1280 | 1 | 298 | 5295 | 97.66 | 1628 | 5393 | 6923 | 21 | 5 | 0.5 | 0.57 | 0 | 1 | 4215 |

- **1024px**: mean API 9801 ms · mean E2E Wi-Fi 9905 ms · mean E2E throttled 4G 11530 ms
- **1280px**: mean API 8065 ms · mean E2E Wi-Fi 8211 ms · mean E2E throttled 4G 10506 ms
- **Suggested top-N cap**: 3 (max recommended rank 1 + 2 worst callouts).
- *Set 3 @1024px was re-run after a persistent 503; its row is from the re-run.*
