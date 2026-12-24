# Follow-up #974 — Track 2 All-Frame Model Selection Summary

- Manifest SHA-256: `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c` · **184 GT items / 26 frames / 30 oracle grids** · 2 repeats · `max_tokens=8192`
- Track 2 only (oracle crops, identify-only prompt, json_object transport, concurrency 1/provider, 90s guard).
- Skipped after ping: `opencode/hy4-flash-free` (still 429/quota after reset wait: {"type":"error","error":{"type":"FreeUsageLimitError","message":"F); `gemini-3.5-flash` ({"error": {"code": 429,"message": "You exceeded your current quota, please check your plan and billi).
- `gemini-3.5-flash` requested API returns model ID `gemini-3.6-flash` (confirmed from successful earlier call + 429 quota payload); free-tier 20 RPD exhausted (retry ~11h), so it did not run — confirm whether accepting `gemini-3.6-flash` is desired.
- `max_tokens=8192` eliminated length truncation: 1214/1017 have 0 invalid JSON; lite's only 3 invalid calls are Gemini 503 high-demand stream interruptions (2 empty + 1 cut at 53 tokens), not max_tokens truncation.

## Per-model Track 2 results

| Model (returned ID) | ID recall | Prec | F1 | Recall after alias fix | Run1 / Run2 | min–max grid | Complete % | p50 / p95 ms | TTFT med / p95 | Avg out tok | Truncated |
|---|---|---|---|---|---|---|---|---|---|---|---|
| gemini-3.5-flash-lite | 0.549 | 0.605 | 0.575 | 0.563 | 0.56 / 0.538 | 0–1 | 95 | 3237 / 6072 | 2754.5 / 5818 | 114.569 | 1/3 |
| deepseek-v4.1-flash-1214 | 0.538 | 0.538 | 0.538 | 0.56 | 0.538 / 0.538 | 0–1 | 100 | 2803 / 4006 | 1413.5 / 2779 | 99.35 | 0/0 |
| deepseek-v4.1-flash-1017 | 0.508 | 0.508 | 0.508 | 0.527 | 0.505 / 0.511 | 0–1 | 100 | 2827 / 3614 | 2518 / 3109 | 96.85 | 0/0 |

## Miss classification

| Model | correct-but-alias-too-strict | too generic | wrong | unreadable crop | recall before → after alias fix |
|---|---|---|---|---|---|
| gemini-3.5-flash-lite | 5 | 36 | 74 | 51 | 0.549 → 0.563 |
| deepseek-v4.1-flash-1214 | 5 | 24 | 94 | 47 | 0.538 → 0.56 |
| deepseek-v4.1-flash-1017 | 7 | 35 | 89 | 50 | 0.508 → 0.527 |

## deepseek-v4.1-flash-1214 p95 latency outliers

p95 threshold: 4006 ms (4 calls at/above p95)

| Grid | Rep | Total ms | TTFT ms | Decode ms | Output tok | tok/s | Reasoning tok | Chunks | Valid JSON |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| BSC_04_g1 | 1 | 37659 | 37249 | 410 | 84 | 2 | 0 | 29 | true |
| BRD_03_g1 | 1 | 4784 | 3595 | 1189 | 96 | 20 | 0 | 27 | true |
| FRZ_02_g1 | 1 | 4120 | 2041 | 2079 | 142 | 34 | 0 | 47 | true |
| BSC_04_g1 | 2 | 4006 | 3164 | 842 | 69 | 17 | 0 | 21 | true |

## Recommendation

All-JSON-valid candidates → **`deepseek-v4.1-flash-1214`** (Track 2 recall 0.538 → alias-fixed 0.56, precision 0.538, F1 0.538, p50/p95 2803/4006ms).
