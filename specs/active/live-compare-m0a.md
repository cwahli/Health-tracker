---
id: live-compare-m0a
status: locked
skill: food-calc
edit_mode: patch
allowed_files:
  - src/server/food/liveCompareInstructions.ts
  - src/server/food/liveCompareSchema.ts
  - src/server/food/liveCompareScan.ts
  - src/server/food/liveCompareScan.test.ts
  - scripts/bench-live-compare-m0a.mjs
frozen_files:
  - AGENTS.md
  - docs/agent/standing.json
  - src/components/LogChat.tsx
  - src/jobs/JobStore.ts
  - src/jobs/JobQueueRunner.ts
  - prototype/meallog/compare/scout_only_compare_instructions.ts
gate:
  - npx vitest run src/server/food/liveCompareScan.test.ts src/server/food/journeyFingerprints.test.ts src/utils/nutritionTargetStatus.test.ts
  - npm run lint
  - node scripts/journey-guard.mjs live-compare-m0a
---

# Packet: live-compare-m0a (Contract #934 / card #935)

Agent fills this. Human replies: go | stop | one comment.

## Journey
Live Spatial Compare M0a: re-baseline the 6 Mode D Compare golden sets, build
the output-capped item-level `food_compare_live` scan (boxes for every visible
item; full rank/level/10-nutrient detail only for top-N + worst callouts), and
prepare the exact `docs/agent/standing.json` before→after diff for owner
approval. Measurement gates numeric targets; no production UI in this packet.

Contract: #934 (approved v1, CONTRACT-OK). Card: #935. Requirement IDs R2, R4,
R8, R9. Milestone M0a.

## Findings (do not redo)
- Static Compare lives in the protected
  `prototype/meallog/compare/scout_only_compare_instructions.ts`; this packet
  adds a sibling live module and never edits it.
- `docs/agent/standing.json` is frozen here: post the proposed diff on #935 and
  #934 instead (PR #897 isolation).
- Builder ≠ Scorer: a separate scorer grades accuracy/parity and locks the
  numeric targets for Contract checks 1 and 5.

## Plan
1. Red proof: `liveCompareScan.test.ts` fails on missing modules. Done when: captured.
2. Implement `liveCompareInstructions.ts`, `liveCompareSchema.ts`,
   `liveCompareScan.ts` (reuses `buildNutritionTargetStatus`). Done when: green.
3. `scripts/bench-live-compare-m0a.mjs` measures 1024 vs 1280 long edge,
   Wi-Fi vs throttled mobile, top-N cap, box/label accuracy on all 6 sets.
4. Re-run the 6-set Playwright baseline and replace the Set-1-only table in
   `golden/meal/Meal_03_compare/benchmark_result.md` (packet noise).
5. Post the exact `standing.json` diff proposal on #935 and #934.

## Test plan
```text
npx vitest run src/server/food/liveCompareScan.test.ts src/server/food/journeyFingerprints.test.ts src/utils/nutritionTargetStatus.test.ts
npm run lint
node scripts/journey-guard.mjs live-compare-m0a
npx playwright test prototype/tests/meal03-compare-benchmark.spec.ts --project=chromium
node --import tsx scripts/bench-live-compare-m0a.mjs
```
