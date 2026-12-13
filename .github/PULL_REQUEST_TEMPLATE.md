Closes #<issue>

Author: <model and version> (<thinking level>) <location>

## Summary
<what this change does, in a paragraph a human can review>

## Status
<progress: done / in progress / blocked on what>

## Left
<what remains after this PR>
Next: plan/ROADMAP.md

**Requirement IDs:**
**Head SHA tested:**
**Host used:** VPS2 / VPS4 / Mac

## What changed
-

## Changed files vs Files in scope
Every changed file must be named in the issue's `Files in scope` (a test file may sit outside it). List the diff and where each file is allowed from:
- `src/one.ts` — in `Files in scope`
- `scripts/one.test.mjs` — test file

## Acceptance tests
| item | pass/fail | evidence | verified or reported |
|---|---|---|---|
|  |  |  |  |

One row per acceptance item from the issue. Push a row to `fail` only to say out loud that the PR is not near-complete — the gate blocks on it. In the evidence cell put the command and its output, or a screenshot reference. `verified` means the builder ran it and its output is here; `reported` means the builder is only claiming it. A `verified` row without command output or a screenshot fails the fleet review gate.

**Red proof:** <defect planted -> command -> failing test -> restored and green>

## Screenshots (390 / 768 / 1024 / 1440)
Anything visual under `src/components/` or `src/miniapp/` needs one screenshot per width. If nothing visual changed, delete this section and write the sentence `No UI or visual change` on a line of its own.

| width | screenshot |
|---|---|
| 390 |  |
| 768 |  |
| 1024 |  |
| 1440 |  |

## Peer review (Tier 1)
- Verdict comment on this PR: `PEER-REVIEW approve <head-sha>` (or `changes`)
- Fresh session, never the builder's: <host / tool / model>
- Peer re-ran itself: <commands>
- Round: <1 or 2> — a third round is not posted; the PR is labelled `escalated`

## Gate or baseline changes
none / <list with before-after evidence>

## Data safety
Real data touched: no. Canary (if data path): before/after identical?
