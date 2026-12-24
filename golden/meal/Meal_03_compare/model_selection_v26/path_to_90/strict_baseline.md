# Step 1 — Strict Product-Type Baseline Rescore (leaks removed)

- Exact SKU = `aliases_all26_fixed.json`; strict Product Type = `product_type_aliases_strict.json`.
- Old Product Type shown for before/after comparison only.

## Track 2 (cleaned GT N=116 & all 184)

| Model | Level | All 184 | Cleaned overall | Home | Close-up | Wide-dense |
|---|---|---|---|---|---|---|
| deepseek-v4.1-flash-1214 | Exact SKU | 0.5598 (206/368) | 0.7931 (184/232) | 0.4839 | 0.9 | 0.9067 |
| deepseek-v4.1-flash-1214 | Strict Product Type | 0.606 (223/368) | 0.8362 (194/232) | 0.6935 | 0.8 | 0.9 |
| deepseek-v4.1-flash-1214 | Old Product Type (leaky) | 0.6658 (245/368) | 0.8707 (202/232) | 0.7258 | 1 | 0.9133 |
| gemini-3.5-flash-lite | Exact SKU | 0.5625 (207/368) | 0.806 (187/232) | 0.629 | 0.85 | 0.8733 |
| gemini-3.5-flash-lite | Strict Product Type | 0.5788 (213/368) | 0.7802 (181/232) | 0.6613 | 0.65 | 0.8467 |
| gemini-3.5-flash-lite | Old Product Type (leaky) | 0.6005 (221/368) | 0.8103 (188/232) | 0.6935 | 0.65 | 0.88 |
| deepseek-v4.1-flash-1017 | Exact SKU | 0.5272 (194/368) | 0.7371 (171/232) | 0.4677 | 0.55 | 0.8733 |
| deepseek-v4.1-flash-1017 | Strict Product Type | 0.5924 (218/368) | 0.8103 (188/232) | 0.6935 | 0.6 | 0.8867 |
| deepseek-v4.1-flash-1017 | Old Product Type (leaky) | 0.6549 (241/368) | 0.8621 (200/232) | 0.7097 | 0.75 | 0.94 |

## Track 1 (10-frame whole-frame, cleaned GT & all GT)

| Model | Level | All GT | Cleaned overall | Home | Close-up | Wide-dense |
|---|---|---|---|---|---|---|
| deepseek-v4.1-flash-1214 | Exact SKU | 0.1299 (20/154) | 0.1771 (17/96) | 0.3333 | 0.1 | 0.1552 |
| deepseek-v4.1-flash-1214 | Strict Product Type | 0.1558 (24/154) | 0.2396 (23/96) | 0.2222 | 0.1 | 0.2931 |
| gemini-3.5-flash-lite | Exact SKU | 0.1623 (25/154) | 0.2604 (25/96) | 0.5556 | 0.05 | 0.2414 |
| gemini-3.5-flash-lite | Strict Product Type | 0.1818 (28/154) | 0.2813 (27/96) | 0.5 | 0.05 | 0.2931 |
| deepseek-v4.1-flash-1017 | Exact SKU | 0.1753 (27/154) | 0.2396 (23/96) | 0.5556 | 0.05 | 0.2069 |
| deepseek-v4.1-flash-1017 | Strict Product Type | 0.1948 (30/154) | 0.2708 (26/96) | 0.4444 | 0.1 | 0.2759 |
