#!/usr/bin/env node
/**
 * #998 PR 4/5 — Live Session-Replay Gate on real phone video frames.
 * Zero binary assets committed. Streams API keys from env only (never logs them).
 *
 * Usage:
 *   npx tsx scripts/eval-session-replay.mjs [--frames-dir=/var/tmp/replay-998/frames] [--video=...] [--out=/var/tmp/replay-998/replay-report.json]
 *
 * Asserts all 5 hard requirements (exits non-zero on any failure):
 *   1. finalItems.length === 1
 *   2. "Coca-Cola" named within <= 3500 ms on first scan (reports both whole TTFI and complete ms)
 *   3. Monotonic label history (never renamed from Coca-Cola to a vaguer/generic name)
 *   4. Zero duplicates on any frame (maxItems === 1, never dual in-view & out-of-view)
 *   5. Final item is red ('bad'), driverIcon.key === 'addedSugar', form === 'drink'
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  runLiveCompareReg6Scan,
  runLiveCompareReg6NutritionEstimate,
} from '../src/server/food/liveCompareReg6.ts';
import {
  SessionInventory,
  isGenericFoodLabel,
} from '../src/liveCompare/sessionInventory.ts';
import {
  createNutritionFromEstimate,
  evaluateItemColor,
  resolveDailyTargets,
} from '../src/liveCompare/nutritionModel.ts';
import { dedupeVisibleVsOutOfViewItems } from '../src/components/LiveCompare/liveCompareCanvas.ts';

function argVal(name, fallback) {
  const pref = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : fallback;
}

const FRAMES_DIR = argVal('frames-dir', '/var/tmp/replay-998/frames');
const VIDEO_PATH = argVal('video', '');
const OUT_PATH = argVal('out', '/var/tmp/replay-998/replay-report.json');
const MAX_FIRST_NAME_MS = Number(argVal('max-first-name-ms', '3500')) || 3500;
const DEFAULT_FRAME_SUBSET = ['frame_01.jpg', 'frame_03.jpg', 'frame_05.jpg', 'frame_07.jpg', 'frame_08.jpg', 'frame_10.jpg'];

function normSimple(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isCocaCola(label) {
  const n = normSimple(label);
  return n.includes('coca cola') || n.includes('coca') || n.includes('coke');
}

function resolveFrames() {
  if (VIDEO_PATH) {
    fs.mkdirSync(FRAMES_DIR, { recursive: true });
    const existing = fs.readdirSync(FRAMES_DIR).filter((f) => f.endsWith('.jpg'));
    if (existing.length === 0) {
      execFileSync('ffmpeg', [
        '-y', '-v', 'error', '-i', VIDEO_PATH,
        '-vf', "fps=1.5,scale='min(1280,iw)':-2", '-q:v', '3',
        path.join(FRAMES_DIR, 'frame_%02d.jpg'),
      ]);
    }
  }
  const all = fs.readdirSync(FRAMES_DIR).filter((f) => f.endsWith('.jpg')).sort();
  if (!all.length) {
    throw new Error(`No .jpg replay frames found in ${FRAMES_DIR}`);
  }
  const preferred = DEFAULT_FRAME_SUBSET.filter((f) => all.includes(f));
  return (preferred.length >= 3 ? preferred : all).map((f) => path.join(FRAMES_DIR, f));
}

async function main() {
  if (!process.env.VERCEL_AI_GATEWAY_API_KEY && !process.env.OPENKODO_API_KEY) {
    console.error('Missing VERCEL_AI_GATEWAY_API_KEY / OPENKODO_API_KEY in environment');
    process.exit(1);
  }
  const framePaths = resolveFrames();
  const targets = resolveDailyTargets(null).targets;
  const inv = new SessionInventory();

  let projectedBoxesByItemId = {};
  let maxItemsSeen = 0;
  let everDualView = false;
  let firstCokeWholeMs = null;
  let firstCokeCompleteMs = null;
  let firstCokeFrame = null;
  let firstCokeElapsedMs = null;
  let cumulativeScanMs = 0;
  let sawCoke = false;
  let labelDowngraded = false;
  let downgradeDetail = null;
  let firstBoxMsGlobal = null;
  let firstColourMsGlobal = null;
  let nutritionCallCount = 0;
  const frameLogs = [];

  console.log(`\n=== SESSION-REPLAY GATE (${framePaths.length} frames from ${FRAMES_DIR}) ===`);

  for (let i = 0; i < framePaths.length; i += 1) {
    const filePath = framePaths[i];
    const baseName = path.basename(filePath);
    const frameId = `replay_${i + 1}`;
    const payload = `data:image/jpeg;base64,${fs.readFileSync(filePath).toString('base64')}`;
    const t0 = Date.now();
    let wholeMs = null;
    let wholeNames = [];

    const scan = await runLiveCompareReg6Scan({
      imagePayload: payload,
      frameId,
      env: process.env,
      timeoutMs: 30000,
      onProgress: (ev) => {
        if (ev.stage === 'whole' && ev.items.length > 0 && wholeMs === null) {
          wholeMs = Date.now() - t0;
          wholeNames = ev.items.map((x) => x.name);
          if (firstCokeWholeMs === null && ev.items.some((x) => isCocaCola(x.name))) {
            firstCokeWholeMs = wholeMs;
          }
          inv.addReg6Frame({
            frameId,
            items: ev.items.map((x) => ({ ...x, frame_id: frameId, source: 'whole' })),
            pose: { camX: 0, camY: 0 },
            projectedBoxesByItemId,
            stage: 'progress',
          });
        }
      },
    });
    const completeMs = Date.now() - t0;

    inv.addReg6Frame({
      frameId,
      items: scan.items.map((x) => ({ ...x, frame_id: frameId })),
      unreadable: scan.unreadable,
      pose: { camX: 0, camY: 0 },
      projectedBoxesByItemId,
      stage: 'complete',
    });

    if (firstBoxMsGlobal === null && scan.items.length > 0) {
      firstBoxMsGlobal = wholeMs ?? completeMs;
    }
    // #998 PR 6: compact nutrition estimated ONCE per session itemId, only for NEW items.
    const needNut = inv.getItemsNeedingNutrition();
    let nutMs = 0;
    if (needNut.length > 0) {
      nutritionCallCount += 1;
      const nutT0 = Date.now();
      const nutRes = await runLiveCompareReg6NutritionEstimate({
        items: needNut.map((it) => ({
          id: it.itemId,
          label: it.label,
          category: it.category,
          state: it.details?.state || 'unknown',
          container: it.details?.container || 'unknown',
          productType: it.details?.productType || 'unknown',
          visibleText: it.details?.visibleText || 'unknown',
          brand: it.details?.brand || 'unknown',
        })),
        frameId: `${frameId}_nut`,
        triggerReason: i === 0 ? 'initial' : 'new-item',
        env: process.env,
        timeoutMs: 15000,
      });
      nutMs = Date.now() - nutT0;
      inv.applyReg6NutritionEstimates({
        estimates: nutRes.estimates,
        nonFoodIds: nutRes.nonFoodIds,
      });
      if (firstColourMsGlobal === null && inv.list().some((it) => Boolean(it.nutrition?.per100))) {
        firstColourMsGlobal = (wholeMs ?? completeMs) + nutMs;
      }
    }
    inv.clearIdentifyingForFrame(frameId);

    const rows = inv.list();
    maxItemsSeen = Math.max(maxItemsSeen, rows.length);

    // Check dual in-view & out-of-view invariant (visible when scan detected an item at this frame)
    const viewCandidates = rows.map((r) => ({
      itemId: r.itemId,
      inView: scan.items.length > 0 && r.lastFrameId === frameId,
      box_2d: r.box_2d,
      keyframeId: r.keyframeId,
      pose: r.pose,
    }));
    const deduped = dedupeVisibleVsOutOfViewItems(viewCandidates);
    const inViewIds = new Set(deduped.filter((d) => d.inView).map((d) => d.itemId));
    const outIds = new Set(deduped.filter((d) => !d.inView).map((d) => d.itemId));
    for (const id of inViewIds) {
      if (outIds.has(id)) everDualView = true;
    }

    // Track projected box forward (only for currently visible items; reset if pan-away returned 0 items)
    const nextProj = {};
    if (scan.items.length > 0) {
      for (const r of rows) {
        if (r.lastFrameId === frameId && r.box_2d) nextProj[r.itemId] = r.box_2d;
      }
    }
    projectedBoxesByItemId = nextProj;

    cumulativeScanMs += completeMs;
    const firstRow = rows[0] || null;
    if (firstRow) {
      if (isCocaCola(firstRow.label)) {
        sawCoke = true;
        if (firstCokeCompleteMs === null) {
          firstCokeCompleteMs = completeMs;
          firstCokeFrame = baseName;
          firstCokeElapsedMs = cumulativeScanMs;
        }
      } else if (sawCoke && isGenericFoodLabel(firstRow.label)) {
        labelDowngraded = true;
        downgradeDetail = { frameId, file: baseName, label: firstRow.label };
      }
    }

    const nut = firstRow?.nutrition || null;
    const ev = nut
      ? evaluateItemColor(nut, 'per100', targets)
      : { color: 'unknown', driverIcon: null };

    const rowSummary = {
      frame: baseName,
      frameId,
      wholeMs,
      completeMs,
      wholeNames,
      scanItemCount: scan.items.length,
      scanNames: scan.items.map((x) => x.name),
      inventoryCount: rows.length,
      labels: rows.map((r) => r.label),
      color: ev.color,
      driverIcon: ev.driverIcon?.key ?? null,
      form: nut?.form ?? null,
      addedSugar: nut?.per100?.addedSugar ?? null,
    };
    frameLogs.push(rowSummary);
    console.log(
      `  ${baseName}  whole=${String(wholeMs ?? '-').padStart(4)}ms  done=${String(completeMs).padStart(4)}ms  inv=${rows.length}  label=${JSON.stringify(rowSummary.labels)}  color=${rowSummary.color}  driver=${rowSummary.driverIcon ?? '-'}  form=${rowSummary.form ?? '-'}  addedSugar=${rowSummary.addedSugar ?? '-'}`,
    );
  }

  const finalRows = inv.list();
  const finalItem = finalRows[0] || null;
  const finalEval = finalItem?.nutrition
    ? evaluateItemColor(finalItem.nutrition, 'per100', targets)
    : { color: 'unknown', driverIcon: null };

  const firstNamedMs = firstCokeWholeMs ?? firstCokeCompleteMs;
  const assertions = {
    one_item_final: {
      passed: finalRows.length === 1,
      actual: finalRows.length,
      expected: 1,
    },
    coca_cola_within_3500ms: {
      passed:
        firstCokeElapsedMs !== null
        && firstCokeElapsedMs <= MAX_FIRST_NAME_MS,
      firstCokeFrame,
      wholeMs: firstCokeWholeMs,
      completeMs: firstCokeCompleteMs,
      cumulativeMs: firstCokeElapsedMs,
      frame1Labels: frameLogs[0]?.labels ?? [],
      limitMs: MAX_FIRST_NAME_MS,
    },
    monotonic_never_downgraded: {
      passed: sawCoke && !labelDowngraded && Boolean(finalItem && isCocaCola(finalItem.label)),
      finalLabel: finalItem?.label ?? null,
      downgradeDetail,
    },
    zero_duplicates_any_frame: {
      passed: maxItemsSeen === 1 && !everDualView,
      maxItemsSeen,
      everDualView,
    },
    red_with_added_sugar_drink: {
      passed:
        finalEval.color === 'bad'
        && finalEval.driverIcon?.key === 'addedSugar'
        && finalItem?.nutrition?.form === 'drink',
      color: finalEval.color,
      driverIcon: finalEval.driverIcon?.key ?? null,
      form: finalItem?.nutrition?.form ?? null,
      addedSugar: finalItem?.nutrition?.per100?.addedSugar ?? null,
    },
    estimated_once_per_item_id: {
      passed: nutritionCallCount === 1,
      nutritionCallCount,
    },
    first_box_under_2s: {
      passed: firstBoxMsGlobal !== null && firstBoxMsGlobal < 2000,
      firstBoxMs: firstBoxMsGlobal,
      limitMs: 2000,
    },
    colour_under_3s: {
      passed: firstColourMsGlobal !== null && firstColourMsGlobal < 3000,
      colourMs: firstColourMsGlobal,
      limitMs: 3000,
    },
  };

  const allPassed = Object.values(assertions).every((a) => a.passed);
  const report = {
    generatedAt: new Date().toISOString(),
    framesDir: FRAMES_DIR,
    allPassed,
    assertions,
    frameLogs,
  };
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));

  console.log('\n=== SESSION-REPLAY ASSERTIONS ===');
  for (const [k, v] of Object.entries(assertions)) {
    console.log(`  [${v.passed ? 'PASS' : 'FAIL'}] ${k}: ${JSON.stringify(v)}`);
  }
  console.log(`Report: ${OUT_PATH}`);
  if (!allPassed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});