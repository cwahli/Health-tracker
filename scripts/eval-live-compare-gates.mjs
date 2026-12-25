#!/usr/bin/env node
/**
 * #998 PR 6 — Gate A (locked v2.6 26-frame benchmark) & Gate B (6 real phone photos).
 * Reads external datasets only (never commits binary images or outputs to git).
 *
 * Usage:
 *   npx tsx scripts/eval-live-compare-gates.mjs [--gate=all|a|b] [--out=/var/tmp/eval-gates-998-report.json]
 *
 * Required env vars (in-memory only, never logged):
 *   VERCEL_AI_GATEWAY_API_KEY (and optional OPENKODO_API_KEY fallback)
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  runLiveCompareReg6Scan,
  runLiveCompareReg6ClinicalRank,
  runLiveCompareTapIdentify,
} from '../src/server/food/liveCompareReg6.ts';
import { SessionInventory } from '../src/liveCompare/sessionInventory.ts';
import {
  createNutritionFromEstimate,
  evaluateItemColor,
  resolveDailyTargets,
} from '../src/liveCompare/nutritionModel.ts';

function argVal(name, fallback) {
  const pref = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : fallback;
}

const GATE = argVal('gate', 'all');
const V26_DIR = argVal('v26-dir', '/var/tmp/benchmark-v26');
const SCORER_BASE = path.join(
  argVal('scorer-dir', '/var/tmp/benchmark-v26/bench-scorer'),
  'golden/meal/Meal_03_compare/model_selection_v26',
);
const FIELD_DIR = argVal('field-dir', '/var/tmp/field-set-998');
const OUT_PATH = argVal('out', '/var/tmp/eval-gates-998-report.json');
const CONCURRENCY = Math.max(1, Number(argVal('concurrency', '2')) || 2);

const LOCKED_BASELINE = {
  bread: { hits: 18, gt: 18, pct: 100.0 },
  biscuit: { hits: 35, gt: 35, pct: 100.0 },
  frozen: { hits: 29, gt: 32, pct: 90.6 },
  shelf_all: { hits: 82, gt: 85, pct: 96.5 },
  live_food: { hits: 17, gt: 31, pct: 54.8 },
  frg_11_fp: 0,
};

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
}

function normSimple(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu, ' ')
    .trim();
}

function groupForFrame(id) {
  if (id.startsWith('BRD_')) return 'bread';
  if (id.startsWith('BSC_')) return 'biscuit';
  if (id.startsWith('FRZ_')) return 'frozen';
  if (id === 'FRG_11') return 'empty';
  return 'live_food';
}

function loadGtFromExtracted() {
  const manifest = JSON.parse(fs.readFileSync(path.join(V26_DIR, 'benchmark_manifest.json'), 'utf8'));
  const flags = JSON.parse(fs.readFileSync(path.join(SCORER_BASE, 'audit_v26_ceiling/unidentifiable_gt.json'), 'utf8'));
  const flaggedSet = new Set(flags.flagged.map((f) => `${f.image_id}|${f.item_no}`));
  const exactDoc = JSON.parse(fs.readFileSync(path.join(SCORER_BASE, 'followup_track2_all26/aliases_all26_fixed.json'), 'utf8'));
  const strictDoc = JSON.parse(fs.readFileSync(path.join(SCORER_BASE, 'path_to_90/product_type_aliases_strict.json'), 'utf8'));
  const exactByKey = new Map(exactDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, [...a.aliases]]));
  const typeByKey = new Map(strictDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, [...a.type_aliases]]));

  const gtRows = [];
  for (const im of manifest.images) {
    for (const it of im.items) {
      const key = `${im.image_id}|${it.item_no}`;
      gtRows.push({
        key,
        image_id: im.image_id,
        item_no: it.item_no,
        food_name: it.food_name,
        cleaned: !flaggedSet.has(key),
        exact: exactByKey.get(key) || [],
        type: typeByKey.get(key) || [],
      });
    }
  }
  return { manifest, gtRows };
}

function imageToDataUrl(filePath) {
  const buf = fs.readFileSync(filePath);
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

async function runPool(items, concurrency, worker) {
  const out = new Array(items.length);
  let idx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return out;
}

function scoreSubset(gtRows, frameIds, predsByFrame, aliasMatchU, dedupeVisualSemantic) {
  let hits = 0;
  let gtCount = 0;
  let predCount = 0;
  let matchedPreds = 0;
  const misses = [];
  for (const fid of frameIds) {
    const rawPreds = (predsByFrame.get(fid) || []).map((it) => ({ n: it.name, c: it.confidence }));
    const kept = dedupeVisualSemantic(rawPreds, 0.55).map((x) => x.n);
    predCount += kept.length;
    const gts = gtRows.filter((r) => r.image_id === fid && r.cleaned);
    const used = new Set();
    let h = 0;
    for (const g of gts) {
      let pi = kept.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.exact));
      if (pi >= 0) {
        used.add(pi);
        h += 1;
      } else {
        pi = kept.findIndex((p, i) => !used.has(i) && aliasMatchU(p, g.type));
        if (pi >= 0) {
          used.add(pi);
          h += 1;
        } else {
          misses.push({ image_id: fid, item_no: g.item_no, food_name: g.food_name });
        }
      }
    }
    hits += h;
    gtCount += gts.length;
    matchedPreds += used.size;
  }
  return {
    hits,
    gt: gtCount,
    recallPct: gtCount ? Number(((hits / gtCount) * 100).toFixed(1)) : 0,
    preds: predCount,
    precPct: predCount ? Number(((matchedPreds / predCount) * 100).toFixed(1)) : 0,
    misses,
  };
}

async function runGateA() {
  const v031 = await import(pathToFileURL(path.join(SCORER_BASE, 'e22/v031_lib.mjs')).href);
  const { manifest, gtRows } = loadGtFromExtracted();
  const images = manifest.images;

  const aliasMatchU = (pred, aliases) => {
    const p = v031.normU(pred);
    if (!p) return false;
    return (aliases || []).some((a) => {
      const an = v031.normU(a);
      return an && (an === p || an.includes(p) || p.includes(an));
    });
  };

  console.log(`\n=== GATE A: v2.6 Benchmark (${images.length} frames, concurrency=${CONCURRENCY}) ===`);
  const results = await runPool(images, CONCURRENCY, async (im) => {
    const imgPath = path.join(V26_DIR, 'images', im.image_filename);
    const payload = imageToDataUrl(imgPath);
    const t0 = Date.now();
    try {
      const scan = await runLiveCompareReg6Scan({
        imagePayload: payload,
        frameId: im.image_id,
        env: process.env,
        timeoutMs: 30000,
      });
      const wholeOnly = scan.items.filter((it) => it.source !== 'tile');
      const tileOnly = scan.items.filter((it) => it.source === 'tile');
      console.log(
        `  ${im.image_id.padEnd(7)} ${String(scan.meta.latencyMs).padStart(5)}ms  items=${String(scan.items.length).padStart(2)} (whole=${wholeOnly.length}, tile=${tileOnly.length})  unreadable=${scan.unreadable.length}  fb=${scan.meta.fallbackCount}`,
      );
      return {
        image_id: im.image_id,
        group: groupForFrame(im.image_id),
        latencyMs: scan.meta.latencyMs,
        items: scan.items,
        wholeOnly,
        unreadable: scan.unreadable,
        providersUsed: scan.meta.providersUsed,
        fallbackCount: scan.meta.fallbackCount,
        loopGuardedCount: scan.meta.loopGuardedCount,
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`  ${im.image_id.padEnd(7)} ERROR after ${Date.now() - t0}ms: ${msg}`);
      return {
        image_id: im.image_id,
        group: groupForFrame(im.image_id),
        latencyMs: Date.now() - t0,
        items: [],
        wholeOnly: [],
        unreadable: [],
        providersUsed: [],
        fallbackCount: 0,
        loopGuardedCount: 0,
        error: msg,
      };
    }
  });

  const allPreds = new Map(results.map((r) => [r.image_id, r.items]));
  const wholePreds = new Map(results.map((r) => [r.image_id, r.wholeOnly]));
  const byGroup = (g) => results.filter((r) => r.group === g).map((r) => r.image_id).sort();
  const shelfIds = [...byGroup('bread'), ...byGroup('biscuit'), ...byGroup('frozen')];

  const summarize = (predsMap) => ({
    bread: scoreSubset(gtRows, byGroup('bread'), predsMap, aliasMatchU, v031.dedupeVisualSemantic),
    biscuit: scoreSubset(gtRows, byGroup('biscuit'), predsMap, aliasMatchU, v031.dedupeVisualSemantic),
    frozen: scoreSubset(gtRows, byGroup('frozen'), predsMap, aliasMatchU, v031.dedupeVisualSemantic),
    shelf_all: scoreSubset(gtRows, shelfIds, predsMap, aliasMatchU, v031.dedupeVisualSemantic),
    live_food: scoreSubset(gtRows, byGroup('live_food'), predsMap, aliasMatchU, v031.dedupeVisualSemantic),
    frg_11_fp: (predsMap.get('FRG_11') || []).length,
  });

  const allSummary = summarize(allPreds);
  const wholeSummary = summarize(wholePreds);
  const latencies = results.map((r) => r.latencyMs);
  const errors = results.filter((r) => r.error).length;

  console.log('\n--- Gate A Summary (all reg_6 items vs locked v0.3.2 1_of_1 baseline) ---');
  for (const k of ['bread', 'biscuit', 'frozen', 'shelf_all', 'live_food']) {
    const b = LOCKED_BASELINE[k];
    const s = allSummary[k];
    const w = wholeSummary[k];
    const delta = s.hits - b.hits;
    console.log(
      `  ${k.padEnd(10)} baseline=${b.hits}/${b.gt} (${b.pct.toFixed(1)}%) | all=${s.hits}/${s.gt} (${s.recallPct.toFixed(1)}%, p=${s.precPct.toFixed(1)}%, d=${delta >= 0 ? '+' : ''}${delta}) | whole=${w.hits}/${w.gt} (${w.recallPct.toFixed(1)}%)`,
    );
  }
  console.log(`  frg_11_fp  baseline=0 | all=${allSummary.frg_11_fp} | whole=${wholeSummary.frg_11_fp}`);
  console.log(`  latency    p50=${pct(latencies, 0.5)}ms p95=${pct(latencies, 0.95)}ms errors=${errors}`);

  const noDrop =
    allSummary.shelf_all.hits >= LOCKED_BASELINE.shelf_all.hits &&
    allSummary.live_food.hits >= LOCKED_BASELINE.live_food.hits &&
    allSummary.frg_11_fp === 0;

  return {
    baseline: LOCKED_BASELINE,
    allItems: allSummary,
    wholeOnly: wholeSummary,
    p50Ms: pct(latencies, 0.5),
    p95Ms: pct(latencies, 0.95),
    errors,
    passedNoDrop: noDrop,
    perFrame: results.map((r) => ({
      image_id: r.image_id,
      group: r.group,
      latencyMs: r.latencyMs,
      itemCount: r.items.length,
      wholeCount: r.wholeOnly.length,
      unreadableCount: r.unreadable.length,
      fallbackCount: r.fallbackCount,
      error: r.error,
      items: r.items.map((i) => ({ name: i.name, cat: i.category, c: i.confidence, src: i.source, box: i.box_2d })),
    })),
  };
}

const FIELD_SCENES = [
  {
    file: 'media_1798226214763_d88dcf20.jpg',
    label: 'shrimp_plate_and_tissue',
    captureType: 'overlay_baked_screenshot',
    bakedOverlayTerms: ['cooked shri', 'white rice'],
    nonFoodTerms: ['tissue', 'napkin', 'paper towel', 'paper', 'spoon', 'fork', 'knife', 'plate', 'table', 'cutlery', 'utensil', 'rice'],
    note: 'Expected: shrimp/prawn (edible). Must NOT show tissue/napkin/paper towel/white rice/utensils.',
  },
  {
    file: 'media_1798226357267_d006b312.jpg',
    label: 'spaghetti_and_dried_spices_jars',
    captureType: 'overlay_baked_screenshot',
    bakedOverlayTerms: ['st hubert'],
    nonFoodTerms: ['spray', 'bottle cleaner', 'cleaner', 'sikezhan', 'ping pong', 'sponge', 'eraser', 'lid', 'jar'],
    note: 'Expected: spaghetti, star anise/dried citrus peel. Must NOT show ping pong spray/red lid/cleaner.',
  },
  {
    file: 'media_1798226359560_a02ed495.jpg',
    label: 'pantry_corn_lentils_beans',
    captureType: 'overlay_baked_screenshot',
    bakedOverlayTerms: ['spaghetti'],
    nonFoodTerms: ['empty jar', 'plastic container', 'body milk', 'body lotion', 'lotion', 'skincare', 'body cream', 'cream', 'aloe', 'lid', 'drawer', 'table'],
    note: 'Expected: popcorn/corn, lentils, kidney beans, black-eyed peas, dried herbs. Must NOT show empty orange jar or body cream.',
  },
  {
    file: 'media_1798226358087_bcf8b75d.jpg',
    label: 'chickpeas_hairbrush_spaghetti_spray',
    captureType: 'overlay_baked_screenshot',
    bakedOverlayTerms: ['st hubert'],
    nonFoodTerms: ['hairbrush', 'brush', 'comb', 'cup', 'mug', 'spray', 'ping pong', 'sikezhan', 'cleaner', 'bottle'],
    note: 'Expected: chickpeas, spaghetti. Must NOT show hairbrush/comb/mug/ping pong spray.',
  },
  {
    file: 'media_1798226505261_c7b086f9.jpg',
    label: 'coke_saucisson_kleenex_overlay_shot',
    captureType: 'overlay_baked_screenshot',
    bakedOverlayTerms: ['chocolate cupcake', 'coca cola original taste'],
    nonFoodTerms: ['kleenex', 'tissue', 'box', 'wire', 'cable', 'cord', 'napkin'],
    note: 'Overlay phone capture — must NOT emit tissue/Kleenex/cable.',
  },
  {
    file: 'media_1798226508916_9a8ea4fc.jpg',
    label: 'coke_saucisson_kleenex_clean',
    captureType: 'raw_phone_photo',
    bakedOverlayTerms: [],
    nonFoodTerms: ['kleenex', 'tissue', 'box', 'wire', 'cable', 'cord', 'napkin'],
    checkCokeAndSaucisson: true,
    note: 'Expected: Coca-Cola = bad (red) + addedSugar driver icon; saucisson != cupcake; 0 tissue/Kleenex/cable.',
  },
];

async function runGateB() {
  console.log(`\n=== GATE B: 6 Real Phone Photos (${FIELD_DIR}) ===`);
  const targets = resolveDailyTargets(null).targets;
  const sceneReports = [];
  let totalNonFood = 0;

  for (const scene of FIELD_SCENES) {
    const filePath = path.join(FIELD_DIR, scene.file);
    const payload = imageToDataUrl(filePath);
    const scan1 = await runLiveCompareReg6Scan({
      imagePayload: payload,
      frameId: `field_${scene.label}_f1`,
      env: process.env,
      timeoutMs: 30000,
    });
    const scan2 = await runLiveCompareReg6Scan({
      imagePayload: payload,
      frameId: `field_${scene.label}_f2`,
      env: process.env,
      timeoutMs: 30000,
    });

    const inv = new SessionInventory();
    inv.addReg6Frame({ frameId: 'f1', items: scan1.items, unreadable: scan1.unreadable });
    inv.addReg6Frame({ frameId: 'f2', items: scan2.items, unreadable: scan2.unreadable });
    const displayed = inv.list().filter((it) => it.confidence !== 'scanning');
    const confirmed = displayed.filter((it) => it.temporalStatus === 'confirmed' && it.confidence !== 'unclear');
    const unclear = displayed.filter((it) => it.confidence === 'unclear');

    const rankItems = confirmed.map((it) => ({
      name: it.label,
      confidence: 0.9,
      region: 'whole',
      frame_id: it.keyframeId || 'f1',
      edible: true,
      category: it.category,
      source: 'whole',
    }));
    const rankResult = rankItems.length
      ? await runLiveCompareReg6ClinicalRank({
          items: rankItems,
          frameId: `field_${scene.label}_rank`,
          env: process.env,
          timeoutMs: 30000,
        })
      : { ranked: [] };

    const colored = confirmed.map((it, idx) => {
      const r = rankResult.ranked.find((x) => normSimple(x.label) === normSimple(it.label)) || rankResult.ranked[idx];
      const nutr = r?.per100
        ? createNutritionFromEstimate({
            per100: r.per100,
            weightG: r.portionG ?? 100,
            form: r.form ?? (it.category === 'drink' ? 'drink' : 'packaged'),
          })
        : { per100: null, weightG: 100, status: 'unclear' };
      const ev = evaluateItemColor(nutr, 'per100', targets, r?.level ?? null);
      return {
        label: it.label,
        category: it.category,
        temporalStatus: it.temporalStatus,
        rankedLevel: r?.level ?? null,
        color: ev.color,
        driverIcon: ev.driverIcon?.key ?? null,
        addedSugar: r?.per100?.addedSugar ?? null,
        form: r?.form ?? null,
        box_2d: it.box_2d ?? null,
      };
    });

    const flaggedNonFood = [];
    const bakedOverlayHits = [];
    for (const it of [...confirmed, ...unclear]) {
      const n = normSimple(it.label);
      const isBakedOverlay = (scene.bakedOverlayTerms || []).some((term) => n.includes(normSimple(term)));
      if (isBakedOverlay) {
        bakedOverlayHits.push({ label: it.label, category: it.category, box_2d: it.box_2d });
        continue;
      }
      if (scene.nonFoodTerms.some((term) => n.includes(term))) {
        flaggedNonFood.push({ label: it.label, confidence: it.confidence, category: it.category });
      }
    }
    totalNonFood += flaggedNonFood.length;

    let tapCheck = null;
    let cokeCheck = null;
    let saucissonCheck = null;
    if (scene.checkCokeAndSaucisson) {
      const coke = colored.find((x) => normSimple(x.label).includes('coca') || normSimple(x.label).includes('coke'));
      cokeCheck = coke
        ? {
            found: true,
            label: coke.label,
            color: coke.color,
            driverIcon: coke.driverIcon,
            addedSugar: coke.addedSugar,
            form: coke.form,
            passed: coke.color === 'bad' && coke.driverIcon === 'addedSugar',
          }
        : { found: false, passed: false };

      const tap = await runLiveCompareTapIdentify({
        imagePayload: payload,
        tapX: 0.38,
        tapY: 0.72,
        frameId: 'field_saucisson_tap',
        env: process.env,
        timeoutMs: 30000,
      });
      const tapName = normSimple(tap.item?.name || '');
      const isCupcake = tapName.includes('cupcake') || tapName.includes('cake') || tapName.includes('muffin');
      const isSaucisson =
        tapName.includes('saucisson') || tapName.includes('salami') || tapName.includes('sausage') || tapName.includes('charcuterie');
      const stayedUnclear = !tap.item || Boolean(tap.lowConfidence && tap.suggestNameIt);
      tapCheck = {
        rawItem: tap.item,
        lowConfidence: Boolean(tap.lowConfidence),
        suggestNameIt: Boolean(tap.suggestNameIt),
        latencyMs: tap.meta.latencyMs,
        passed: !isCupcake && (isSaucisson || stayedUnclear),
      };
      const saucissonItem = colored.find((x) => normSimple(x.label).includes('cupcake') || normSimple(x.label).includes('muffin'));
      saucissonCheck = { noCupcakeInScene: !saucissonItem };
    }

    console.log(
      `  ${scene.label.padEnd(36)} scan1=${scan1.items.length} scan2=${scan2.items.length} confirmed=${confirmed.length} unclear=${unclear.length} nonFood=${flaggedNonFood.length}`,
    );
    for (const c of colored) {
      console.log(`     - ${c.label} [${c.category ?? '?'}] color=${c.color} lvl=${c.rankedLevel ?? '-'} driver=${c.driverIcon ?? '-'} addedSugar=${c.addedSugar ?? '-'}`);
    }
    if (unclear.length) {
      for (const u of unclear) {
        console.log(`     ? UNCLEAR: ${u.label} box=${JSON.stringify(u.box_2d)}`);
      }
    }
    if (bakedOverlayHits.length) {
      console.log(`     ~ BAKED-OVERLAY TEXT: ${JSON.stringify(bakedOverlayHits.map((b) => b.label))}`);
    }
    if (flaggedNonFood.length) {
      console.log(`     ! GENUINE NON-FOOD: ${JSON.stringify(flaggedNonFood)}`);
    }
    if (cokeCheck) console.log(`     * COKE CHECK: ${JSON.stringify(cokeCheck)}`);
    if (tapCheck) console.log(`     * SAUCISSON TAP CHECK: ${JSON.stringify(tapCheck)}`);

    sceneReports.push({
      file: scene.file,
      label: scene.label,
      scan1Count: scan1.items.length,
      scan2Count: scan2.items.length,
      scan1Ms: scan1.meta.latencyMs,
      scan2Ms: scan2.meta.latencyMs,
      confirmed: colored,
      unclear: unclear.map((u) => ({ label: u.label, box_2d: u.box_2d })),
      captureType: scene.captureType,
      bakedOverlayHits,
      flaggedNonFood,
      cokeCheck,
      saucissonCheck,
      tapCheck,
      rawScan1: scan1.items.map((i) => ({ name: i.name, cat: i.category, c: i.confidence, src: i.source, box: i.box_2d })),
    });
  }

  return {
    totalNonFood,
    passedZeroNonFood: totalNonFood === 0,
    scenes: sceneReports,
  };
}

async function main() {
  if (!process.env.VERCEL_AI_GATEWAY_API_KEY && !process.env.OPENKODO_API_KEY) {
    console.error('Missing VERCEL_AI_GATEWAY_API_KEY / OPENKODO_API_KEY in environment');
    process.exit(1);
  }
  const report = { generatedAt: new Date().toISOString(), gateA: null, gateB: null };
  if (GATE === 'all' || GATE === 'a') {
    report.gateA = await runGateA();
  }
  if (GATE === 'all' || GATE === 'b') {
    report.gateB = await runGateB();
  }
  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  console.log(`\nReport written to ${OUT_PATH}`);
  console.log(
    JSON.stringify(
      {
        gateA_passed: report.gateA?.passedNoDrop ?? null,
        gateB_totalNonFood: report.gateB?.totalNonFood ?? null,
        gateB_passedZeroNonFood: report.gateB?.passedZeroNonFood ?? null,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
