# Independent scorer report — Contract #934 / card #935 (Live Compare M0a)

**Role:** separate scorer (not the builder). Raw output was collected by me with `scripts/bench-live-compare-m0a.mjs` and graded with my own scorer (`score.mjs`), not the builder's `scoreRun()`.

**Key source:** Gemini key loaded at runtime from the deployed Health-tracker `.env` on vps4. Verified non-empty (53 chars); never printed or written.

**Run:** 12 live scans = 6 golden sets × 1024/1280 px long edge, `gemini-3.5-flash-lite`, topN=5, worstCallouts=2.
**Match rule (stated):** names lowercased, punctuation stripped, tokens of length > 1, token **Jaccard ≥ 0.40**, greedy one-to-one (best pairs first). Tier→level map: 1=good, 2=neutral, 3=warning, 4=alert. Nutrients: the 10 allowance keys, only where the expected group value > 0.

## Per-run metrics

| Set | px | API ms | Items exp/live | Matched | Recall | Precision | Top pick | Tier agree n / exact | Nutri MAPE | Box IoU |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 1024 | 6896 | 6/6 | 6 | 1.00 | 1.00 | 1 | 4 / 0.25 | 0.84 | 0.37 |
| 1 | 1280 | 4592 | 6/6 | 4 | 0.67 | 0.67 | 0 | 4 / 0.25 | 0.95 | 0.28 |
| 2 | 1024 | 5257 | 4/4 | 2 | 0.50 | 0.50 | 0 | 2 / 0.00 | 0.33 | 0.57 |
| 2 | 1280 | 3460 | 4/4 | 1 | 0.25 | 0.25 | 0 | 1 / 0.00 | 0.33 | 0.39 |
| 3 | 1024 | 8771 | 95/42 | 36 | 0.38 | 0.86 | 0 | 3 / 0.67 | 0.54 | 0.00 |
| 3 | 1280 | 9728 | 95/30 | 30 | 0.32 | 1.00 | 1 | 7 / 0.71 | 0.56 | 0.00 |
| 4 | 1024 | 8918 | 28/31 | 28 | 1.00 | 0.90 | 0 | 6 / 0.33 | 0.70 | 0.16 |
| 4 | 1280 | 6666 | 28/31 | 27 | 0.96 | 0.87 | 0 | 6 / 0.50 | 0.53 | 0.11 |
| 5 | 1024 | 3953 | 57/6 | 6 | 0.11 | 1.00 | 1 | 5 / 0.20 | 0.38 | 0.01 |
| 5 | 1280 | 6157 | 57/7 | 7 | 0.12 | 1.00 | 1 | 7 / 0.71 | 0.52 | 0.01 |
| 6 | 1024 | 12466 | 14/6 | 4 | 0.29 | 0.67 | 1 | 3 / 0.67 | 0.38 | 0.11 |
| 6 | 1280 | 5072 | 14/7 | 4 | 0.29 | 0.57 | 0 | 2 / 0.50 | 0.32 | 0.08 |

## Aggregate distributions (per run, n=12 unless noted)

| Metric | median | p25 | p75 | min | max |
|---|---|---|---|---|---|
| Label recall | 0.35 | 0.28 | 0.74 | 0.11 | 1.00 |
| Label precision | 0.86 | 0.64 | 1.00 | 0.25 | 1.00 |
| Tier agreement, exact | 0.42 | 0.24 | 0.67 | 0.00 | 0.71 |
| Tier agreement, ±1 level | 1.00 | 0.85 | 1.00 | 0.50 | 1.00 |
| Nutrient MAPE | 0.52 | 0.37 | 0.60 | 0.32 | 0.95 |
| Box IoU (group proxy) | 0.11 | 0.01 | 0.30 | 0.00 | 0.57 |

- **Top-pick match:** 5/12 = **0.42** overall (1024: 3/6 = 0.50; 1280: 2/6 = 0.33). Recommended item was rank 1 in **12/12** runs.
- **Per-key median relative error:** transFat 1.00 (n=12), solubleFibre 0.88 (n=30), addedSugar 0.48, sodium 0.45, saturatedFat 0.37, totalFibre 0.36, protein 0.31, carbohydrates 0.27, potassium 0.25, calories 0.23 (n≈31 each).
- **Nutrient coverage:** 31 of 38 expected-group instances had a matched ranked entry; the rest were skipped because the capped `ranked` list (4–7 entries) had no member.

**Notable per-set failures**
- set2: live names are generic ("Roti Putih / White Bread", "Roti Kuning / Yellow Bread Product") vs package-specific truth → recall 0.50/0.25, no top pick.
- set4: 28/28 and 27/28 items matched, but the top pick is "Es Teh Manis" (rank 1) instead of "Kopi" (rank 3) in both runs — a ranking disagreement, not extraction.
- set3/set5: dense menus under-extract (95 → 30–42; 57 → 6–7) while precision stays 0.86–1.00.
- Tier misses are almost always one level (warning↔alert or neutral↔warning), not two.

## Proposed numeric targets (recommendation only)

**Rule used:** for rates, target = measured cross-run **median rounded down to the next 0.05**; the p25 rounded down is quoted as the regression floor. For the binary top-pick rate: overall rate rounded down to the next 0.10. For nutrients: median MAPE rounded down to the next 5 pp.

| Contract check | Proposed target | Measured basis |
|---|---|---|
| Check 1 — menu item identification | **min label recall 0.35** (regression floor 0.25) | median 0.35, p25 0.28 |
| Check 5 — same top pick | **≥ 0.40** (stretch 0.50) | 0.42 overall |
| Check 5 — same tier | **exact ≥ 0.40**; anti-cross-level guard **±1 level ≥ 0.85** | exact median 0.42; ±1 p25 0.85 |
| Check 5 — nutrient tolerance | **±50%** for the 8 keys with real magnitude; absolute **±0.5 g** for solubleFibre and transFat | median MAPE 0.52; those two medians 0.88/1.00 on tiny denominators |
| Optimal top-N cap | **5** (worstCallouts 2; proven floor 3) | max ranked 7; top pick rank 1 in 12/12 |

**Caveats on the targets**
- 12 runs is a small sample; the top-pick 95% binomial interval at p=0.42 is ≈ 0.14–0.70, so 0.40 and 0.50 are statistically indistinguishable. Lock these as baselines, not as quality claims.
- One model (`gemini-3.5-flash-lite`), one day, default temperature: the two resolutions differ for the same set (set6: 12.5 s/6 items vs 5.1 s/7 items), so run-to-run variance exceeds resolution effects.
- `expected.json` boxes are group-level and its `averageNutrients` are group averages, while live boxes/nutrients are per ranked item: box IoU and nutrient MAPE are proxies that mix estimation error with group-vs-item mismatch.
- Jaccard 0.40 is a stated choice; the bench script itself uses 0.50, at which set2 matches drop further.
- Tier agreement is measured only on the ≤ 7 ranked entries per run (the capped list), not all items.

## What I could not verify
- Item-level box truth: expected boxes are group-level, so I cannot say whether live item boxes hug items correctly.
- Whether `expected.json` itself is exhaustive/correct against the images (assumed frozen truth; I did not hand-check every name).
- Whether dense-menu under-extraction is model choice or output-cap truncation (`finishReason` is not saved in the raw JSON).
- Cross-model generality, and behaviour on real camera frames (blur/glare/angle) — these are static golden images.
- The network vs model split of `wallMs` (only total wall time is recorded).
