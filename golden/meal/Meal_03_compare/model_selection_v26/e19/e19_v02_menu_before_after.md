# E19 v0.2 — Exact-`normU` Menu Dedupe Before vs After (4 Menus + `poster_01.jpg`)

| Arm | Before (v0.1 Jaccard `0.65`) | After (v0.2 exact-`normU`) | Delta | `MENU_S3_P1` | `MENU_S3_P2` | `MENU_S4_BEV` | `MENU_S5_BANNER` | `poster_01` (items / loop) |
|---|---|---|---|---|---|---|---|---|
| **A** | 164/183 (**89.62%**), prec 98.20% | **180/183 (98.36%)**, prec 96.77% | **+16** items (8.74 pts) | 40/40 (was 31) | 57/57 (was 53) | 28/30 (was 27) | 55/56 (was 53) | **43** (loop=false, was 44) |
| **B** | 158/183 (**86.34%**), prec 95.76% | **180/183 (98.36%)**, prec 95.74% | **+22** items (12.02 pts) | 40/40 (was 27) | 57/57 (was 53) | 28/30 (was 27) | 55/56 (was 51) | **63** (loop=false, was 51) |
| **D_B** | 165/183 (**90.16%**), prec 90.66% | **180/183 (98.36%)**, prec 78.26% | **+15** items (8.20 pts) | 40/40 (was 33) | 57/57 (was 53) | 28/30 (was 27) | 55/56 (was 52) | **63** (loop=false, was 51) |
