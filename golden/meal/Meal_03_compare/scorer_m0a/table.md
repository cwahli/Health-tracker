# Live Compare M0a benchmark (food_compare_live)

- Date: 2026-12-21T23:27:34.707Z
- Model: `gemini-3.5-flash-lite` · topN=5 · worstCallouts=2 · resolutions=1024/1280px
- Upload model: Wi-Fi 25 Mbps · throttled mobile 1.5 Mbps (simulated from payload bytes; API latency is measured).
- Ground truth: `golden/meal/Meal_03_compare/expected.json` (labels = item names; boxes = group boundingBox2D, IoU>=0.3 proxy).

| Set | Res px | Imgs | KB | API ms | Up Wi-Fi ms | Up 4G ms | E2E Wi-Fi ms | E2E 4G ms | Items | Ranked | Label R | Label P | Box hit | Rec rank | Tokens |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1024 | 3 | 421 | 6896 | 138 | 2301 | 7034 | 9197 | 6 | 4 | 1 | 1 | 0.67 | 1 | 5255 |
| 1 | 1280 | 3 | 613 | 4592 | 201 | 3349 | 4793 | 7941 | 6 | 5 | 0.67 | 0.5 | 0.33 | 1 | 5481 |
| 2 | 1024 | 4 | 568 | 5257 | 186 | 3102 | 5443 | 8359 | 4 | 4 | 0 | 0 | 1 | 1 | 6233 |
| 2 | 1280 | 4 | 793 | 3460 | 260 | 4329 | 3720 | 7789 | 4 | 4 | 0 | 0 | 1 | 1 | 6234 |
| 3 | 1024 | 2 | 340 | 8771 | 111 | 1858 | 8882 | 10629 | 42 | 7 | 0.4 | 0.88 | 0 | 1 | 7296 |
| 3 | 1280 | 2 | 481 | 9728 | 158 | 2626 | 9886 | 12354 | 30 | 7 | 0.36 | 1 | 0 | 1 | 6396 |
| 4 | 1024 | 1 | 168 | 8918 | 55.04 | 917 | 8973 | 9835 | 31 | 7 | 0.96 | 1 | 0.25 | 1 | 5203 |
| 4 | 1280 | 1 | 236 | 6666 | 77.25 | 1287 | 6743 | 7953 | 31 | 7 | 0.96 | 0.94 | 0.25 | 1 | 5317 |
| 5 | 1024 | 1 | 191 | 3953 | 62.47 | 1041 | 4015 | 4994 | 6 | 5 | 0.4 | 1 | 0 | 1 | 3341 |
| 5 | 1280 | 1 | 262 | 6157 | 85.74 | 1429 | 6243 | 7586 | 7 | 7 | 0.37 | 0.86 | 0 | 1 | 3625 |
| 6 | 1024 | 1 | 211 | 12466 | 69.23 | 1154 | 12535 | 13620 | 6 | 5 | 0.21 | 0.5 | 0.33 | 1 | 3166 |
| 6 | 1280 | 1 | 298 | 5072 | 97.66 | 1628 | 5170 | 6700 | 7 | 5 | 0.29 | 0.57 | 0 | 1 | 3355 |

- **1024px**: mean API 7710 ms · mean E2E Wi-Fi 7814 ms · mean E2E throttled 4G 9439 ms
- **1280px**: mean API 5946 ms · mean E2E Wi-Fi 6092 ms · mean E2E throttled 4G 8387 ms
- **Suggested top-N cap**: 3 (max recommended rank 1 + 2 worst callouts).
