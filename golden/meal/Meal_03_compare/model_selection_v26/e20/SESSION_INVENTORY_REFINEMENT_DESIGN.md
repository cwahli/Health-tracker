# E20 Design — Pending / Flagged Item Resolution Across Video Frames (`sessionInventory.ts`)

> **Design only** — zero edits to `src/liveCompare/sessionInventory.ts` or any production file.
> Grounded verbatim in `src/liveCompare/sessionInventory.ts` (Contract `#934`).

## 1. Existing Primitives Reused (No Parallel Pipeline)
- **Lifecycle type:** `ItemConfidence = 'scanning' | 'coarse' | 'confirmed'`
- **Quality scoring:** `normalisedFrameSharpness(laplacianVar)`, `computeItemQualityScore(box, frameQuality)`, `MIN_CONFIRMED_FRAME_QUALITY = 0.55`, `MIN_CONFIRMED_BOX_AREA = 0.05`, `MIN_CONFIRMED_QUALITY_SCORE = 0.72`
- **Matching & drift:** `SYNONYM_TO_CANONICAL`, `canonicalLabelText()`, `labelsMatch()` (`DEFAULT_LABEL_JACCARD_THRESHOLD = 0.55`), `isStrongLabelMatch()`, `driftMerge` (`DEFAULT_DRIFT_MERGE_RADIUS = 2.5`)
- **Generic label guard:** `isGenericConfidenceLabel()`, `GENERIC_CONFIDENCE_TOKENS`, `GENERIC_CONFIDENCE_FILLER`
- **Multi-view cap:** `MAX_ITEM_VIEWS = 3`

## 2. Minimal Additive Fields on `SessionInventoryItem`
Keep `itemId`, `localId`, `keyframeId`, `label`, `box_2d`, `pose`, `confidence`, `bestQualityScore`, `viewCount` untouched. Add optional refinement metadata:
- `refinementStatus?: 'pending' | 'pass2_confirmed' | 'pass2_corrected' | 'needs_user' | 'rejected'`
- `userAction?: 'none' | 'move_closer' | 'tap_to_confirm'`
- `uncertaintyReason?: 'none' | 'small' | 'blurry' | 'occluded' | 'unlabelled' | 'other'`
- `evidence?: string` (quoted visible package/label text from Pass 1/Pass 2; empty ⇒ stays `'coarse'`)
- `pass2Attempts?: number` (cap at `2` per `itemId` across the whole session)
- `rejectedAtMs?: number` (short tombstone cooldown so a rejected hallucination doesn't flicker back in)

## 3. State Transitions Across Later Video Frames
```text
[Arm B Pass 1 item]
   │
   ├─ passes E20a reliability gate (sharp + close + evidence + not generic)
   │    ──► confidence='confirmed', refinementStatus='pass2_confirmed' (locked)
   │
   └─ flagged (low signal OR unidentified object OR unmatched shelf box)
        ──► confidence='coarse', refinementStatus='pending'
              │
              ├─ Async Pass 2 (native padded crop, ≤6 items/frame, ≤1.5s budget)
              │    ├─ status='confirmed'  ──► promote to 'confirmed' if quality >= 0.72
              │    ├─ status='corrected'  ──► replace label (canonicalize via SYNONYM_TO_CANONICAL), keep 'coarse' unless quality >= 0.72
              │    ├─ status='rejected'   ──► tombstone (hide row, suppress re-add inside overlapRadius for 10 s unless new sharp view > bestQualityScore + 0.15)
              │    └─ status='needs_user' ──► stay 'coarse', attach userAction ('move_closer' | 'tap_to_confirm')
              │
              └─ Subsequent sharp video frame arrives (`addScan()` matches existing world pose within overlapRadius or `isStrongLabelMatch` under `driftMerge`)
                   ├─ View agreement improves (`viewCount` increments up to `MAX_ITEM_VIEWS = 3`, canonical label matches) + higher `frameQuality` / larger `normalisedBoxArea`
                   │    ──► re-evaluate `classifyItemConfidence()` + require `evidence.length > 0`
                   │    ──► if passes, promote `'coarse' → 'confirmed'`, clear `userAction`
                   ├─ Still unlabelled after `pass2Attempts >= 2` AND `viewCount >= 2`
                   │    ──► surface throttled `tap_to_confirm` chip (at most 1 chip/3 s, never block live scanning)
                   └─ Camera moves away (`poseDistance > DEFAULT_DRIFT_MERGE_RADIUS`)
                        ──► keep `'coarse'` entry in cumulative inventory without nagging
```

## 4. Guardrails Against Flicker & Prompt Fatigue
- **Never downgrade a `'confirmed'` item** on a blurrier later frame (monotone lock, preserving Contract `#934`).
- **Tombstone TTL (`rejectedAtMs`, 10 s):** Prevents a hallucinated item (e.g. `"bread rolls"` on raw frozen chicken) from flashing back on the next tile pass, while still allowing recovery if the user rotates the package so a genuinely sharp labelled crop arrives.
- **Re-scan budget:** Pending items consume at most **2 Pass-2 slots per frame** (reserving up to 4 slots for newly arrived flagged/unidentified items), keeping total Pass-2 overhead bounded at `≤ 6` parallel crops / `≤ 1.5 s`.
- **Single-cue UX throttling:** Emit `"Move closer / rotate label"` only when `>= 1` visible `'pending'`/`'needs_user'` item has `uncertaintyReason ∈ {'small','blurry','occluded'}`, with a 4 s cooldown so the user is never spammed.
- **Bilingual / synonym dedupe:** Re-use `canonicalLabelText()` / `SYNONYM_TO_CANONICAL` extended with Unicode `normU` (from E19 v0.1) so CJK/non-Latin menu or poster items don't collapse to `""`.
