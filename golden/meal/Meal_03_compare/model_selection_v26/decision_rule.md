# Pre-declared Model-Selection Decision Rule (written BEFORE running)

Locked Benchmark v2.6 SHA-256: `220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c`
Accepted-alias list: `aliases.json` (77 GT items across 10 frames).

1. **Elimination:** eliminate any model with **< 100% valid JSON** (across all scored Track 1 + Track 2 calls) OR **any `FRG_11` false item**.
2. **Ranking of remaining models (strict lexicographic order):**
   1. **Track 2 identification recall** (oracle crops, highest first)
   2. **Track 1 identification recall** (whole frame, highest first)
   3. **p95 latency** (lowest first, Track 1 + Track 2 combined)

Step 0 exclusions / overrides:
- `opencode/hy4-flash-free` is excluded after owner instruction due to OpenCode free-tier `429 FreeUsageLimitError` (`retryAfterMs: 3687000`, confirmed twice via OpenCode CLI and `https://opencode.ai/inference/openai/v1`). Its Step 0 failure is recorded in `ping_results.json`.
- `glm-5.3` offers only `reasoning_efforts = ["low","medium","high"]` (no `none`), so owner approved `reasoning_effort: "low"` + `response_format: {type:"json_object"}`; its `reasoning_tokens > 0` and Step 0 FRG_02 hallucination are recorded honestly and it is scored alongside the other models.
