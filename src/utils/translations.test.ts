/**
 * Q-11.8 (milestone 8 of Q-11) — the i18n dictionaries moved out of
 * `src/utils/translations.ts` into `src/utils/translations/<lang>.ts`.
 *
 * A data move is only safe if someone can prove nothing was dropped, so these
 * tests pin the dictionary itself rather than trusting the diff:
 *   1. key parity between `en` and every complete pack (`REQUIRED_COMPLETE_LOCALES`),
 *   2. the total key count can only go up, never down,
 *   3. every value is a non-empty string,
 *   4. the frozen digest of each complete pack, so a silent copy edit fails here,
 *   5. placeholder tokens identical across packs, and zh Simplified-only,
 *   6. translated fr/zh copy served, with the English fallback kept for unknown keys.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { en } from './translations/en';
import { id } from './translations/id';
import { fr } from './translations/fr';
import { zh } from './translations/zh';
import { localePacks, translations } from './translations';

/** Baseline recorded when the packs were split out (both packs held 1,980 keys). Lowered once for the L-5 follow-up orphan prune (16 provably-unused keys removed from all four packs; en+id now 1,977 each) — deliberate, sensor-visible, not silent. Raised by one for the ICU pilot sibling key (biomarkersExtractedStatusOne); en+id now 1,978 each. Raised again for the Contract #934 Option #2 confidence-pill keys added to all four packs; en+id now 2,056 each (total 4,112). */
const BASELINE_TOTAL_KEYS = 4182;
/**
 * sha256 of the sorted `[key, value]` pairs, first 16 hex chars.
 *
 * Re-recorded for `phone-bug-intake`, which added three keys per pack
 * (`openBugSnapshotCapture`, `bugReportScreenshot`, `bugReportShotUploadFailed`)
 * so the widened capture button and the report thumbnails are not hardcoded
 * English. No existing copy value was changed. Justified in
 * `specs/active/phone-bug-intake.md` ("Deliberate ratchet move"); the same
 * deliberate-act rule `scripts/assert-parity.mjs` documents. Growth is what
 * this file already permits — parity and the `>=` count floor below exist so
 * the pack can grow without anyone editing existing copy in silence.
 *
 * Re-recorded again for the bug board's card dispositions (PR #392), which
 * added eight keys per pack: the six row-badge words plus the declined KPI
 * tile and its filter. Those words were previously hardcoded English inside
 * BugBoard.tsx, and `dispositionLabel()`'s second argument exists so they stop
 * being. Still growth only — no existing copy value was edited, which is the
 * rule this digest is for.
 *
 * Re-recorded for the L-5 follow-up orphan prune (2026-10-12): 16 keys with
 * zero textual consumers anywhere outside the packs removed from all four
 * packs (agentCreditsLeftTitle, alreadyRanThisFingerprint, bugKpiDeclined,
 * carbohydratesLabel, clickToManuallySync, comparisonSentenceLabel, dueDate,
 * hasNewAttemptSinceLastLoop, maxIterations, omitAccept, parentDish,
 * pipelineRuns, previousFingerprints, syncLabelPrefix, syncReady,
 * transportFailed). Structural removal only — no surviving copy value edited.
 *
 * Re-recorded for the ICU pilot sibling (biomarkersExtractedStatusOne, all
 * four packs): one key added for one/other routing via Intl.PluralRules.
 *
 * Re-recorded for WA-3 (2026-10-12): seven WhatsApp-login keys added to all
 * four packs (continueWithWhatsApp, waCancel, waExpired, waOpenWhatsApp,
 * waUnavailable, waVerifyDesc, waWaiting). Growth only — no existing copy
 * value edited.
 *
 * Re-recorded for the portion-mixup fix (2026-10-14): four staged-portion
 * keys added to all four packs (applyPortions, portionsSelected,
 * selectAllPortionsHint, stagedBadge) for the composite-dish Apply bar.
 * Growth only — no existing copy value edited.
 *
 * Re-recorded for SILENT_AUTH_LOSS (2026-11-16): two keys added to all four
 * packs (`sessionExpiredTitle`, `sessionExpiredBody`) so the "session expired —
 * sign in again" banner is not hardcoded English. The page-count collapse
 * ("Page 1 Of 3" for a 451-meal account) happened silently; these strings are
 * what makes it visible. Growth only — no existing copy value edited.
 *
 * Re-recorded for Live Spatial Compare M1 (#937): 37 liveCompare* keys added
 * to all four packs for the LiveCompareOverlay UI. Growth only — no existing
 * copy value edited.
 *
 * Re-recorded for Live Spatial Compare M2 (#938): one key
 * (`liveCompareNewAreaPrompt`) added to all four packs for the never-scanned
 * shelf rescan prompt. Growth only — no existing copy value edited.
 *
 * Re-recorded for Live Spatial Compare moving-video inventory/navigation
 * (2026-12-22): mapping/inventory/directional-finder keys added to all four
 * packs. Growth only — no existing copy value edited.
 *
 * Re-recorded for progressive streaming status copy (#934 speed follow-up):
 * `liveCompareRefining` added to all four packs. Growth only — no existing
 * copy value edited.
 *
 * Re-recorded for Contract #934 Option #2: three confidence-pill keys
 * (`liveCompareConfidenceScanning`, `liveCompareConfidenceCoarse`,
 * `liveCompareConfidenceConfirmed`) added to all four packs for the gradual
 * inventory drawer. Growth only — no existing copy value edited.
 *
 * Re-recorded for Contract #934 live debug HUD: 22 keys added to all four
 * packs (Analyzing model indicator, last-scan badge, voice model/stopped
 * label, Debug drawer chrome + metric labels). Growth only — no existing
 * copy value edited. en+id now 2,078 each (total 4,156).
 *
 * Re-recorded for Contract #934 auto-shared debug trace: seven keys added to
 * all four packs (`liveCompareDebugSession`, `liveCompareDebugSyncStatus`,
 * `liveCompareDebugSyncNow`, `liveCompareDebugSyncing`,
 * `liveCompareDebugSynced`, `liveCompareDebugSyncFailed`,
 * `liveCompareDebugSyncIdle`) for the drawer session id + auto-sync status and
 * Sync Now button. Growth only — no existing copy value edited. en+id now
 * 2,085 each (total 4,170).
 *
 * Re-recorded for Contract #934 Path B v2 UI: six LIVE INVENTORY dock keys
 * (`liveCompareInventoryDockTitle`, `...Items`, `...Refining`, `...Complete`,
 * `...Collapse`, `...Expand`) added to all four packs. Growth only — no
 * existing copy value edited. en+id now 2,091 each (total 4,182).
 */
const FROZEN_DIGESTS = { en: '33728db6194ff355', id: '2daf466161968cb2', fr: 'a3dbbf896f09b441', zh: 'c91ce12fa91cec5a' } as const;

const stablePairs = (pack: Record<string, unknown>) =>
  JSON.stringify(Object.keys(pack).sort().map((key) => [key, pack[key]]));

const digestOf = (pack: Record<string, unknown>) =>
  createHash('sha256').update(stablePairs(pack)).digest('hex').slice(0, 16);

describe('translations split (Q-11.8)', () => {
  it('keeps every complete pack keyed identically to en', () => {
    const enKeys = Object.keys(en).sort();
    for (const [locale, pack] of Object.entries({ id, fr, zh })) {
      expect(Object.keys(pack).sort(), `${locale} key drift vs en`).toEqual(enKeys);
    }
    expect(enKeys.length).toBeGreaterThan(0);
  });

  it('never drops keys below the pre-split baseline', () => {
    const total = Object.keys(en).length + Object.keys(id).length;
    expect(total).toBeGreaterThanOrEqual(BASELINE_TOTAL_KEYS);
  });

  it('has a string value for every key in every complete pack', () => {
    for (const [locale, pack] of Object.entries({ en, id, fr, zh }) as [string, Record<string, unknown>][]) {
      const notStrings = Object.entries(pack).filter(([, value]) => typeof value !== 'string');
      expect(notStrings, `${locale} has non-string values`).toEqual([]);
      // `adviceNeutral` is intentionally blank in both packs (the agent fills it in at
      // runtime). Any *other* blank value is dropped copy, so it fails here.
      const blanks = Object.entries(pack)
        .filter(([, value]) => (value as string).trim() === '')
        .map(([key]) => key);
      expect(blanks).toEqual(['adviceNeutral']);
    }
  });

  it('has not silently changed any copy since the split', () => {
    expect({
      en: digestOf(en as unknown as Record<string, unknown>),
      id: digestOf(id as unknown as Record<string, unknown>),
      fr: digestOf(fr as unknown as Record<string, unknown>),
      zh: digestOf(zh as unknown as Record<string, unknown>),
    }).toEqual(
      FROZEN_DIGESTS,
    );
  });

  it('still exposes the same import surface via localePacks', () => {
    expect(Object.keys(localePacks)).toEqual(['en', 'id', 'fr', 'zh']);
    expect(localePacks.en).toBe(en);
    expect(localePacks.id).toBe(id);
  });

  it('keeps every placeholder token identical across all complete packs', () => {
    const tokens = (s: unknown) => (typeof s === 'string' ? s.match(/\{[^}]*\}/g) || [] : []);
    for (const [locale, pack] of Object.entries({ id, fr, zh }) as [string, Record<string, unknown>][]) {
      for (const key of Object.keys(en)) {
        expect(tokens((pack as Record<string, unknown>)[key]), `${locale}.${key} placeholder drift`).toEqual(
          tokens((en as unknown as Record<string, unknown>)[key]),
        );
      }
    }
  });

  it('keeps zh Simplified-only', () => {
    const traditionalOnly = '這們為麼發裡後點開關門問聽說語讓時會還過對麵髮來進遠運帳設隱緩權驗際連軟盤標籤頁網郵龍鳳龜';
    for (const [key, value] of Object.entries(zh)) {
      for (const ch of traditionalOnly) {
        expect((value as string).includes(ch), `${key} contains Traditional-only ${ch}`).toBe(false);
      }
    }
  });

  it('serves translated fr/zh copy, falling back to English only for unknown keys', () => {
    expect((translations.fr as Record<string, string>).sendToAdmin).toBe(fr.sendToAdmin);
    expect((translations.zh as Record<string, string>).sendToAdmin).toBe(zh.sendToAdmin);
    expect(fr.sendToAdmin).not.toBe(en.sendToAdmin);
    expect(zh.sendToAdmin).not.toBe(en.sendToAdmin);
    // Unknown keys keep returning the key itself (previous behaviour).
    expect((translations.fr as Record<string, string>).__notAKey__).toBe('__notAKey__');
    expect((translations.zh as Record<string, string>).__notAKey__).toBe('__notAKey__');
  });
});
