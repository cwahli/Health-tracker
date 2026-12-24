# Model-Selection Benchmark on Locked v2.6 — Summary

- Manifest SHA-256: `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c`
- Pre-declared rule (decision_rule.md): eliminate `<100%` valid JSON or any `FRG_11` false item; rank remaining by Track 2 ID recall → Track 1 ID recall → p95 latency.
- Step 0 exclusions: `opencode/hy4-flash-free` (OpenCode free-tier 429 FreeUsageLimitError on retry); `glm-5.3` run at `reasoning_effort:'low'` per owner override (reasoning_tokens > 0 recorded).
- Gemini transport: SSH+curl bridge to vps3 (VPS2 egress IP gets GFE 403; key from ~/src/work/.env piped over stdin, never printed/committed). `gemini-3.5-flash` returned API model `gemini-3.6-flash` and hit its 20 RPD free-tier limit mid-run.
- Fair intersection (all models valid JSON on both repeats): Track 1 frames = 4, Track 2 grids = 0.
- Fair intersection excluding quota-exhausted gemini-3.5-flash: Track 1 frames = 6, Track 2 grids = 3.

## Summary Table (failures counted as misses)

| Model (returned ID) | T2 ID recall / F1 | T1 ID recall / F1 | T1 det@0.50 / @0.25 | FRG_11 FP | JSON % | Complete % | TTFT med / p95 | Buffered | p50 / p95 ms | Avg out / reason tok | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|
| deepseek-v4.1-flash-1214 | 0.506 / 0.506 | 0.175 / 0.178 | 0.188 / 0.331 | 0 | 91.304 | 0.913 | 1858 / 5733 | NO (0) | 3951 / 42666 | 1014.5 / 0 | ELIMINATED: JSON validity 91.304% < 100% |
| deepseek-v4.1-flash-1017 | 0.429 / 0.429 | 0.182 / 0.188 | 0.24 / 0.325 | 0 | 86.957 | 0.87 | 2476 / 3452 | NO (0.239) | 3099.5 / 15664 | 1170.304 / 0 | ELIMINATED: JSON validity 86.957% < 100% |
| glm-5.3 | 0 / 0 | 0 / 0 | 0.006 / 0.045 | 5 | 78.261 | 0.783 | 9416 / 55103 | NO (0.217) | 11554.5 / 45009 | 971.804 / 708.065 | ELIMINATED: JSON validity 78.261% < 100% |
| gemini-3.5-flash | 0 / 0 | 0.123 / 0.178 | 0.175 / 0.214 | 0 | 34.783 | 0.348 | 12514.5 / 30770 | YES (0.652) | 1063 / 22522 | 1081.188 / 0 | ELIMINATED: JSON validity 34.783% < 100% |
| gemini-3.5-flash-lite | 0.442 / 0.482 | 0.149 / 0.233 | 0.175 / 0.208 | 0 | 89.13 | 0.891 | 2469.5 / 5672 | NO (0.087) | 3085.5 / 6656 | 297.326 / 0 | ELIMINATED: JSON validity 89.13% < 100% |

## Fair Intersection Accuracy (all models completed vs excluding quota-exhausted gemini-3.5-flash)

| Model | T1 all-5 recall (GT) | T2 all-5 recall (GT) | T1 core recall (GT) | T2 core recall (GT) |
|---|---|---|---|---|
| deepseek-v4.1-flash-1214 | 0.192 (52) | 0 (0) | 0.256 (90) | 0.783 (46) |
| deepseek-v4.1-flash-1017 | 0.269 (52) | 0 (0) | 0.3 (90) | 0.674 (46) |
| glm-5.3 | 0 (52) | 0 (0) | 0 (90) | 0 (46) |
| gemini-3.5-flash | 0.192 (52) | 0 (0) | 0.133 (90) | 0 (46) |
| gemini-3.5-flash-lite | 0.192 (52) | 0 (0) | 0.233 (90) | 0.761 (46) |

## Split by Scene Group (Track 1 identification recall) & Repeat Spread

| Model | Home | Close-up | Wide-dense | T1 run1 / run2 | T2 run1 / run2 |
|---|---|---|---|---|---|
| deepseek-v4.1-flash-1214 | 0.19 | 0.156 | 0.175 | 0.182 / 0.169 | 0.494 / 0.519 |
| deepseek-v4.1-flash-1017 | 0.333 | 0.031 | 0.163 | 0.195 / 0.169 | 0.455 / 0.403 |
| glm-5.3 | 0 | 0 | 0 | 0 / 0 | 0 / 0 |
| gemini-3.5-flash | 0.238 | 0.125 | 0.063 | 0.091 / 0.156 | 0 / 0 |
| gemini-3.5-flash-lite | 0.238 | 0.031 | 0.15 | 0.13 / 0.169 | 0.442 / 0.442 |

## Recommendation

- Strict pre-declared rule: no eligible model (all 5 hit <100% valid JSON; failures are truncated `ranked[]` at 4096 max_tokens, GLM 90s aborts, and gemini-3.5-flash 20 RPD quota exhaustion).
- Conditional best performing on accuracy among models with full data: `deepseek-v4.1-flash-1214` (Track 2 ID recall 0.506, then `gemini-3.5-flash-lite` 0.442, then `deepseek-v4.1-flash-1017` 0.429).

Ranking: (none eligible) | Eliminated: deepseek-v4.1-flash-1214 (JSON validity 91.304% < 100%); deepseek-v4.1-flash-1017 (JSON validity 86.957% < 100%); glm-5.3 (JSON validity 78.261% < 100%); gemini-3.5-flash (JSON validity 34.783% < 100%); gemini-3.5-flash-lite (JSON validity 89.13% < 100%)
