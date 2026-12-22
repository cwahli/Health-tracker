#!/usr/bin/env node
/**
 * Compiles the independent M0b scorer outputs into scores.json:
 *  - tracker metrics (tracker-verify.json, my own measurement loop)
 *  - scan label metrics (recall-verify.json, my hand-checked ground truth)
 *  - my own cross-resolution box IoU (strict token matcher, greedy 1:1)
 *  - latency distributions from the builder's 24 raw scan rows
 *  - independent re-scan results (rescan-verify.json + kf01/kf07 from rescan.log)
 *  - proposed Check 1-4 targets with rationale
 */
import fs from 'node:fs';
import path from 'node:path';

const HERE = import.meta.dirname;
const ROOT = path.resolve(HERE, '../../../..');
const read = (f) => JSON.parse(fs.readFileSync(path.join(HERE, f), 'utf8'));
const bench = JSON.parse(fs.readFileSync(path.join(ROOT, 'golden/meal/Meal_03_compare/m0b/bench_report.json'), 'utf8'));

const tracker = read('tracker-verify.json');
const recall = read('recall-verify.json');
let rescan = { out: [] };
try { rescan = read('rescan-verify.json'); } catch {}

const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n);
const stats = (a) => {
  const x = a.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((p, q) => p - q);
  if (!x.length) return { n: 0 };
  const q = (p) => { const i = (x.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i); return lo === hi ? x[lo] : x[lo] + (x[hi] - x[lo]) * (i - lo); };
  return { n: x.length, min: round(x[0]), p25: round(q(0.25)), median: round(q(0.5)), p75: round(q(0.75)), max: round(x[x.length - 1]), mean: round(x.reduce((s, v) => s + v, 0) / x.length) };
};

// ---- my cross-resolution box IoU (strict token match, greedy 1:1) ----
function toks(s) { return String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((t) => t.length > 1); }
function jac(a, b) { const A = new Set(toks(a)), B = new Set(toks(b)); if (!A.size || !B.size) return 0; let i = 0; for (const t of A) if (B.has(t)) i++; return i / (A.size + B.size - i); }
function iou(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 4 || b.length !== 4) return null;
  const [ay0, ax0, ay1, ax1] = a.map(Number), [by0, bx0, by1, bx1] = b.map(Number);
  const y0 = Math.max(ay0, by0), x0 = Math.max(ax0, bx0), y1 = Math.min(ay1, by1), x1 = Math.min(ax1, bx1);
  if (y1 <= y0 || x1 <= x0) return 0;
  const inter = (y1 - y0) * (x1 - x0);
  const areaA = (ay1 - ay0) * (ax1 - ax0), areaB = (by1 - by0) * (bx1 - bx0);
  return inter / (areaA + areaB - inter || 1);
}
const crossRes = [];
for (const kfId of bench.scan.rows.map((r) => r.keyframeId).filter((v, i, a) => a.indexOf(v) === i)) {
  const a = bench.scan.rows.find((r) => r.keyframeId === kfId && r.resolution === 1024);
  const b = bench.scan.rows.find((r) => r.keyframeId === kfId && r.resolution === 1280);
  if (!a?.itemsDetail?.length || !b?.itemsDetail?.length) { crossRes.push({ keyframeId: kfId, pairs: 0, meanIou: null }); continue; }
  const pairs = [];
  const pairsIdx = [];
  a.itemsDetail.forEach((ai, i) => b.itemsDetail.forEach((bj, j) => pairsIdx.push({ i, j, jacc: jac(ai.label, bj.label) })));
  pairsIdx.sort((x, y) => y.jacc - x.jacc);
  const usedA = new Set(), usedB = new Set();
  for (const p of pairsIdx) {
    if (p.jacc < 0.4 || usedA.has(p.i) || usedB.has(p.j)) continue;
    usedA.add(p.i); usedB.add(p.j);
    pairs.push({ label: a.itemsDetail[p.i].label, iou: round(iou(a.itemsDetail[p.i].box_2d, b.itemsDetail[p.j].box_2d), 2), jacc: round(p.jacc, 2) });
  }
  crossRes.push({ keyframeId: kfId, pairs: pairs.length, meanIou: pairs.length ? round(pairs.reduce((s, p) => s + p.iou, 0) / pairs.length, 2) : null, detail: pairs });
}
const allIous = crossRes.flatMap((c) => c.detail || []).map((p) => p.iou);

// ---- latency from builder raw rows ----
const latency = {};
for (const res of bench.scan.resolutions) latency[res] = stats(bench.scan.rows.filter((r) => r.resolution === res).map((r) => r.latencyMs));

// ---- empty / near-empty invariants ----
const emptyRows = bench.scan.rows.filter((r) => ['kf10', 'kf11', 'kf07'].includes(r.keyframeId)).map((r) => ({ id: r.keyframeId, res: r.resolution, items: r.items }));

// ---- re-run log (kf01/kf07 independent re-scan, from rescan.log lines) ----
const rescanLog = fs.existsSync(path.join(HERE, 'rescan.log')) ? fs.readFileSync(path.join(HERE, 'rescan.log'), 'utf8') : '';
const logLines = rescanLog.split('\n').filter((l) => l.startsWith('[rescan]'));

const scores = {
  generatedAt: new Date().toISOString(),
  contract: '#934',
  card: '#936',
  role: 'independent scorer (builder != scorer, U3)',
  groundTruth: {
    timeline: 'manifest.json timeline verified independently: (a) each keyframe JPEG matched against clip frames sampled at 5 fps — best match within 0.1 s of manifest timestamp for all 12 with clear margin (timeline-verify.json); (b) 16 clip frames sampled at span midpoints visually confirm every span label (sheet_timeline.jpg); (c) keyframe content vs slug confirmed for all 12 (sheet_keyframes.jpg); (d) shake clip orientation checked numerically: content upright, not rotated (MAD vs kf02: straight 24.8, rotated 53.5/52.9; working clip baseline 1.8) — shake is stored 1280x720 but decodes to the same 270x480 portrait plane as the keyframes (shake-orient.mjs)',
    labels: 'group keyword ground truth hand-checked by scorer against sheet_keyframes.jpg (MY_GROUPS in grade-scan.mjs); builder KEYFRAME_EXPECTATIONS kept separately for comparison.',
  },
  trackerIndependent: {
    method: 'own decode loop + own metric aggregation in score.mjs --tracker; only trackerWorker.ts is builder code (system under test)',
    clips: tracker.clips,
    crossScene: tracker.crossScene,
    fpsCaveat: 'processingFps is machine-load dependent on this 2-core shared box: scorer run 30.5/34.8 fps, builder script re-run on same box 36.2 fps, builder report 47.4/47.1 fps; all semantic metrics identical across all three runs',
  },
  scan: {
    builderReportRows: bench.scan.rows.length,
    myRecall: { byRes: recall.byRes, perRow: recall.recall },
    crossResIou: { myMatcher: { n: allIous.length, mean: allIous.length ? round(allIous.reduce((s, v) => s + v, 0) / allIous.length, 2) : null, stats: stats(allIous) }, perKeyframe: crossRes.map(({ detail, ...rest }) => rest) },
    latencyMs: latency,
    emptyNearEmptyRows: emptyRows,
    independentRescan: { calls: (rescan.out?.length || 0) + logLines.length, rows: rescan.out || [], logLines },
    observations: [
      'kf01 under-extracts: 2-3 of ~4 visible groups (cheese/dip packs missed) in builder run and both independent re-runs',
      "kf12 labels the electric kettle as 'Carafe d'eau / Water Pitcher' at both resolutions (non-food emission, precision defect)",
      'kf09 expectation group [shrimp,prawn,seafood] not clearly visible in the keyframe — builder 0.5 recall for kf09 partly ground-truth noise',
      'kf02/kf12 expectation group [olive] not visible — caps builder recall independently of model quality',
      'box validity 69/69 under independent check; visual sheets show boxes hugging items, with redundant overlap (kf09 #4 vs #1) and over-segmentation (kf08@1280, 6 boxes)',
      'empty scenes kf10/kf11 -> 0 items at both resolutions (builder + my re-run of kf10@1024); near-empty kf07 -> 0 items (builder + my re-runs at 1024/1280)',
    ],
  },
  proposedTargets: {
    note: 'Recommendation only — owner locks numbers before M1 (U7). Measured on one clip pair + 24 scan calls + 6 independent re-scan calls.',
    check1_shelf_label_correctness: {
      target: 'mean group recall >= 0.70 over a frozen shelf keyframe set (regression floor 0.60), per-keyframe floor >= 0.33, and >= 0.90 of emitted labels name a visible item; empty scenes must emit 0 items',
      basis: 'scorer hand-checked group recall 0.82 (1024) / 0.75 (1280) mean, per-keyframe min 0.33 (kf01); builder loose recall 0.77 / 0.74; target = lower resolution mean (0.75) rounded down 5pp for run-to-run model variance and on-device capture; emitted-label precision ~0.97 (1 non-food emission: kf12 kettle)',
      menuCheck1Unchanged: 'M0a menu target recall 0.35 stays as-is',
    },
    check2_overlay_attachment: {
      target: '>= 45% of scanned ground-truth frames show correct+visible overlay during pan/tilt/shake (stretch 50%; conditional metric when locked >= 90%)',
      basis: 'measured 56.2% (compressed) / 50.9% (shake) offline on dev box; conditional correct-when-locked 93-94%; 5-11 pp margin for Android Chrome WASM',
    },
    check3_relock: {
      target: 'relock within <= 3000 ms on >= 80% of revisits; wrong-item relocks = 0; empty-frame ghost overlays = 0',
      basis: 'measured offline: 9/10 revisits <= 2.9 s (median 0 s), 1 shake revisit censored (>2 s span with no correct relock); wrong relocks 0/0 and ghosts 0 reproduced independently',
    },
    check4_voice_to_visual: {
      target: '<= 250 ms p95 from client receipt of highlight(ids) to first rendered highlight frame (median <= 150 ms)',
      basis: 'ARCHITECTURE-DERIVED, no M0b measurement exists (highlight(ids) lands in M1): single WS message + box lookup + next rAF draw with WASM tracker contention; must be instrumented with performance.now() in M1 and re-locked if measured differs',
    },
    resolutionRecommendation: '1024 px long edge for shelf keyframe scans: recall equal-or-better (0.82 vs 0.75 scorer / 0.77 vs 0.74 builder), payload ~30-40% smaller (better for R7 flaky mobile networks), latency difference is network-dominated (builder mean 7412 vs 6165 ms, n=12, single day)',
    emptySceneInvariant: 'scan on empty scene must emit 0 items (both resolutions, repeated runs) — verified 2/2 in builder run and reproduced by scorer re-run; near-empty scenes <= 2 items',
  },
};

fs.writeFileSync(path.join(HERE, 'scores.json'), JSON.stringify(scores, null, 2));
console.log('wrote scores.json');
console.log('cross-res IoU (my matcher): n=' + allIous.length + ' mean=' + (allIous.length ? round(allIous.reduce((s, v) => s + v, 0) / allIous.length, 2) : 'n/a'));
console.log('latency:', JSON.stringify(latency));
console.log('rescan calls:', (rescan.out?.length || 0) + logLines.length);
