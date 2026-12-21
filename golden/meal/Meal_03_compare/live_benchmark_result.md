# Live Compare M0a benchmark (food_compare_live)

- Date: 2026-12-21T23:18:15.171Z
- Model: `gemini-3.5-flash-lite` · topN=5 · worstCallouts=2 · resolutions=1024/1280px
- Upload model: Wi-Fi 25 Mbps · throttled mobile 1.5 Mbps (simulated from payload bytes; API latency is measured).
- Ground truth: `golden/meal/Meal_03_compare/expected.json` (labels = item names; boxes = group boundingBox2D, IoU>=0.3 proxy).

| Set | Res px | Imgs | KB | API ms | Up Wi-Fi ms | Up 4G ms | E2E Wi-Fi ms | E2E 4G ms | Items | Ranked | Label R | Label P | Box hit | Rec rank | Tokens |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1024 | 3 | 421 | 5889 | 138 | 2301 | 6027 | 8190 | 8 | 7 | 1 | 0.75 | 0.67 | 1 | 5921 |
| 1 | 1280 | 3 | 613 | 5238 | 201 | 3349 | 5439 | 8587 | 7 | 5 | 0.83 | 0.71 | 0.67 | 1 | 5540 |
| 2 | 1024 | 4 | 568 | 6101 | 186 | 3102 | 6287 | 9203 | 4 | 4 | 1 | 0.75 | 1 | 1 | 6217 |
| 2 | 1280 | 4 | 793 | 3600 | 260 | 4329 | 3860 | 7929 | 4 | 4 | 0 | 0 | 1 | 1 | 6197 |
| 3 | 1024 | 2 | 340 | 6449 | 111 | 1858 | 6560 | 8307 | 24 | 7 | 0.21 | 0.96 | 0 | 1 | 5980 |
| 3 | 1280 | 2 | 481 | 12039 | 158 | 2626 | 12197 | 14665 | 30 | 7 | 0.23 | 0.87 | 0 | 1 | 6434 |
| 4 | 1024 | 1 | 168 | 7968 | 55.04 | 917 | 8023 | 8885 | 30 | 7 | 0.96 | 1 | 0 | 1 | 5185 |
| 4 | 1280 | 1 | 236 | 6629 | 77.25 | 1287 | 6706 | 7916 | 31 | 7 | 0.96 | 1 | 0.25 | 5 | 5331 |
| 5 | 1024 | 1 | 191 | 6235 | 62.47 | 1041 | 6297 | 7276 | 7 | 7 | 0.39 | 0.86 | 0 | 1 | 3739 |
| 5 | 1280 | 1 | 262 | 5493 | 85.74 | 1429 | 5579 | 6922 | 6 | 5 | 0.39 | 1 | 0 | 1 | 3339 |
| 6 | 1024 | 1 | 211 | 10788 | 69.23 | 1154 | 10857 | 11942 | 49 | 6 | 0.71 | 0.24 | 0.33 | 1 | 6298 |
| 6 | 1280 | 1 | 298 | 4456 | 97.66 | 1628 | 4554 | 6084 | 10 | 5 | 0.36 | 0.4 | 0.33 | 1 | 3537 |

- **1024px**: mean API 7238 ms · mean E2E Wi-Fi 7342 ms · mean E2E throttled 4G 8967 ms
- **1280px**: mean API 6243 ms · mean E2E Wi-Fi 6389 ms · mean E2E throttled 4G 8684 ms
- **Suggested top-N cap**: 7 (max recommended rank 5 + 2 worst callouts).
