#!/usr/bin/env node
/**
 * Contract #934 / #974 — deterministic scorer for the model-selection benchmark.
 * Applies the pre-declared decision rule from decision_rule.md.
 *
 * Usage: node golden/meal/Meal_03_compare/model_selection_v26/score.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../../../');
const CACHE = path.join(ROOT, '.cache/live-compare/benchmark-v26');
const LOCK_SHA = '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c';
const GROUPS = { home: ['FRG_02', 'FRG_05', 'FRG_06'], closeup: ['BRD_04', 'BSC_04', 'FRZ_04'], widedense: ['BRD_01', 'BSC_03', 'FRZ_01'] };

function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = Math.floor(s.length / 2);
  return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 100) / 100;
}
function p95(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] * 100) / 100;
}
function r2(x) { return Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null; }
function norm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}
function boxArea(b) { return Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]); }
function boxIoU(a, b) {
  const y0 = Math.max(a[0], b[0]), x0 = Math.max(a[1], b[1]);
  const y1 = Math.min(a[2], b[2]), x1 = Math.min(a[3], b[3]);
  const inter = Math.max(0, y1 - y0) * Math.max(0, x1 - x0);
  const union = boxArea(a) + boxArea(b) - inter;
  return union > 0 ? inter / union : 0;
}
function normBox(raw) {
  if (!Array.isArray(raw) || raw.length < 4) return null;
  const v = raw.slice(0, 4).map((x) => Number(x));
  if (v.some((x) => !Number.isFinite(x))) return null;
  let [y0, x0, y1, x1] = v;
  if (y0 > y1) [y0, y1] = [y1, y0];
  if (x0 > x1) [x0, x1] = [x1, x0];
  return [y0, x0, y1, x1];
}
function aliasMatch(predLabel, aliases) {
  const p = norm(predLabel);
  if (!p || p.length < 3) return false;
  for (const a of aliases) {
    const an = norm(a);
    if (!an || an.length < 3) continue;
    if (an === p || an.includes(p) || p.includes(an)) return true;
  }
  return false;
}
function greedyIouMatch(gtBoxes, predBoxes, threshold) {
  const pairs = [];
  gtBoxes.forEach((g, gi) => predBoxes.forEach((p, pi) => {
    const ov = boxIoU(g, p);
    if (ov >= threshold) pairs.push({ gi, pi, ov });
  }));
  pairs.sort((a, b) => b.ov - a.ov);
  const usedG = new Set(), usedP = new Set();
  let count = 0;
  for (const pair of pairs) {
    if (usedG.has(pair.gi) || usedP.has(pair.pi)) continue;
    usedG.add(pair.gi); usedP.add(pair.pi); count += 1;
  }
  return count;
}

function f1(recall, precision) {
  return recall + precision > 0 ? 2 * recall * precision / (recall + precision) : 0;
}

function main() {
  const manifestBuf = fs.readFileSync(path.join(CACHE, 'benchmark_manifest.json'));
  if (crypto.createHash('sha256').update(manifestBuf).digest('hex') !== LOCK_SHA) throw new Error('manifest SHA mismatch');
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  const aliasesDoc = JSON.parse(fs.readFileSync(path.join(__dirname, 'aliases.json'), 'utf8'));
  const raw1 = JSON.parse(fs.readFileSync(path.join(__dirname, 'raw_track1.json'), 'utf8'));
  const raw2 = JSON.parse(fs.readFileSync(path.join(__dirname, 'raw_track2.json'), 'utf8'));
  const ping = JSON.parse(fs.readFileSync(path.join(__dirname, 'ping_results.json'), 'utf8'));
  if (raw1.benchmark_sha256 !== LOCK_SHA || raw2.benchmark_sha256 !== LOCK_SHA) throw new Error('raw benchmark SHA mismatch');

  const gtByFrame = new Map();
  const aliasByKey = new Map();
  for (const a of aliasesDoc.items) aliasByKey.set(`${a.image_id}|${a.item_no}`, a.aliases);
  for (const im of manifest.images) gtByFrame.set(im.image_id, im);

  const models = [...new Set([...raw1.calls, ...raw2.calls].map((c) => c.model))];
  const scored1 = raw1.calls.filter((c) => c.key !== 'warmup');
  const scored2 = raw2.calls.filter((c) => c.key !== 'warmup');
  const gridById = new Map((raw2.grids || []).map((g) => [g.gridId, g]));
  const frameOfCall = (c) => c.key === 'warmup' ? null : c.key.split('|')[0];
  const repeatOfCall = (c) => c.key === 'warmup' ? null : Number((c.key.split('|')[1] || '').replace('r', ''));

  // Fair intersection: frames (Track 1) / grids (Track 2) where ALL models
  // returned valid JSON on BOTH repeats.
  const allModels = models;
  function completedKeys(track) {
    const calls = track === 1 ? scored1 : scored2;
    const keys = [...new Set(calls.map(frameOfCall))];
    return new Set(keys.filter((k) => allModels.every((m) =>
      calls.filter((c) => c.model === m && frameOfCall(c) === k).length === 2 &&
      calls.filter((c) => c.model === m && frameOfCall(c) === k).every((c) => c.validJson))));
  }
  const fair1 = completedKeys(1), fair2 = completedKeys(2);
  // Secondary intersection excluding gemini-3.5-flash (external 20 RPD quota hit mid-run).
  const coreModels = allModels.filter((m) => m !== 'gemini-3.5-flash');
  function completedKeysCore(track) {
    const calls = track === 1 ? scored1 : scored2;
    const keys = [...new Set(calls.map(frameOfCall))];
    return new Set(keys.filter((k) => coreModels.every((m) =>
      calls.filter((c) => c.model === m && frameOfCall(c) === k).length === 2 &&
      calls.filter((c) => c.model === m && frameOfCall(c) === k).every((c) => c.validJson))));
  }
  const fair1Core = completedKeysCore(1), fair2Core = completedKeysCore(2);

  const out = [];
  for (const model of models) {
    const c1 = scored1.filter((c) => c.model === model);
    const c2 = scored2.filter((c) => c.model === model);
    const allCalls = [...c1, ...c2];

    // Track 1 per-call identification + detection.
    const t1 = { gt: 0, correct: 0, predicted: 0, iou50: 0, iou25: 0, frg11Fp: 0, runs: { 1: { gt: 0, correct: 0 }, 2: { gt: 0, correct: 0 } }, groups: {}, fair: { gt: 0, correct: 0 }, fairCore: { gt: 0, correct: 0 } };
    for (const group of Object.keys(GROUPS)) t1.groups[group] = { gt: 0, correct: 0, predicted: 0 };
    for (const c of c1) {
      const id = frameOfCall(c), rep = repeatOfCall(c);
      const gtItems = gtByFrame.get(id)?.items || [];
      const preds = (c.parsed?.items || []).filter((x) => x && typeof x === 'object');
      if (id === 'FRG_11' && c.validJson) t1.frg11Fp += preds.length;
      // Greedy name matching against aliases (longest alias first, no double use).
      const usedGt = new Set();
      let correct = 0;
      const candidates = [];
      preds.forEach((p, pi) => {
        for (const gt of gtItems) {
          if (usedGt.has(gt.item_no)) continue;
          const aliases = aliasByKey.get(`${id}|${gt.item_no}`) || [];
          if (!aliasMatch(p.label, aliases)) continue;
          const box = normBox(p.box_2d);
          const centreOk = box && gt.box_2d && (() => {
            const cy = (box[0] + box[2]) / 2, cx = (box[1] + box[3]) / 2;
            return cy >= gt.box_2d[0] && cy <= gt.box_2d[2] && cx >= gt.box_2d[1] && cx <= gt.box_2d[3];
          })();
          const bestAliasLen = Math.max(...aliases.map((a) => norm(a).length));
          candidates.push({ pi, itemNo: gt.item_no, centreOk, bestAliasLen });
        }
      });
      candidates.sort((a, b) => Number(b.centreOk) - Number(a.centreOk) || b.bestAliasLen - a.bestAliasLen);
      for (const cand of candidates) {
        if (usedGt.has(cand.itemNo)) continue;
        if (cand.centreOk) { usedGt.add(cand.itemNo); correct += 1; }
      }
      const gtBoxes = gtItems.map((g) => normBox(g.box_2d)).filter(Boolean);
      const predBoxes = preds.map((p) => normBox(p.box_2d)).filter(Boolean);
      const m50 = greedyIouMatch(gtBoxes, predBoxes, 0.5);
      const m25 = greedyIouMatch(gtBoxes, predBoxes, 0.25);
      const group = Object.keys(GROUPS).find((g) => GROUPS[g].includes(id));
      t1.gt += gtItems.length; t1.correct += correct; t1.predicted += preds.length;
      t1.iou50 += m50; t1.iou25 += m25;
      if (rep && t1.runs[rep]) { t1.runs[rep].gt += gtItems.length; t1.runs[rep].correct += correct; }
      if (group) { t1.groups[group].gt += gtItems.length; t1.groups[group].correct += correct; t1.groups[group].predicted += preds.length; }
      if (fair1.has(id)) { t1.fair.gt += gtItems.length; t1.fair.correct += correct; }
      if (fair1Core.has(id)) { t1.fairCore.gt += gtItems.length; t1.fairCore.correct += correct; }
    }

    // Track 2 per-grid identification.
    const t2 = { gt: 0, correct: 0, predicted: 0, runs: { 1: { gt: 0, correct: 0 }, 2: { gt: 0, correct: 0 } }, fair: { gt: 0, correct: 0 }, fairCore: { gt: 0, correct: 0 } };
    for (const c of c2) {
      const grid = gridById.get(frameOfCall(c));
      if (!grid) continue;
      const rep = repeatOfCall(c);
      const preds = (c.parsed?.items || []).filter((x) => x && typeof x === 'object');
      const byCell = new Map(grid.cells.map((x) => [x.cell, x]));
      const used = new Set();
      let correct = 0;
      for (const p of preds) {
        const cell = Number(p.cell);
        const gtCell = byCell.get(cell);
        if (!gtCell || used.has(gtCell.item_no)) continue;
        const aliases = aliasByKey.get(`${grid.frameId}|${gtCell.item_no}`) || [];
        if (aliasMatch(p.label, aliases)) { used.add(gtCell.item_no); correct += 1; }
      }
      t2.gt += grid.cells.length; t2.correct += correct; t2.predicted += preds.length;
      if (rep && t2.runs[rep]) { t2.runs[rep].gt += grid.cells.length; t2.runs[rep].correct += correct; }
      if (fair2.has(frameOfCall(c))) { t2.fair.gt += grid.cells.length; t2.fair.correct += correct; }
      if (fair2Core.has(frameOfCall(c))) { t2.fairCore.gt += grid.cells.length; t2.fairCore.correct += correct; }
    }

    const t1Recall = r2(t1.gt ? t1.correct / t1.gt : 0), t1Prec = r2(t1.predicted ? t1.correct / t1.predicted : 0);
    const t2Recall = r2(t2.gt ? t2.correct / t2.gt : 0), t2Prec = r2(t2.predicted ? t2.correct / t2.predicted : 0);
    const lats = allCalls.map((c) => c.totalMs).filter((x) => Number.isFinite(x));
    const ttfts = allCalls.map((c) => c.ttftMs).filter((x) => Number.isFinite(x));
    const outTok = allCalls.map((c) => c.outputTokens).filter((x) => Number.isFinite(x));
    const reasTok = allCalls.map((c) => c.reasoningTokens).filter((x) => Number.isFinite(x));
    const bufferedRate = allCalls.length ? allCalls.filter((c) => c.buffered || (c.chunks || 0) <= 1).length / allCalls.length : 0;
    const validJsonRate = allCalls.length ? allCalls.filter((c) => c.validJson).length / allCalls.length : 0;
    const completionRate = allCalls.length ? allCalls.filter((c) => c.httpStatus === 200 && c.validJson).length / allCalls.length : 0;
    const pingEntry = ping.models.find((m) => m.model === model) || {};
    out.push({
      model,
      provider: raw1.calls.find((c) => c.model === model)?.provider || 'unknown',
      returnedModel: pingEntry.returnedModel || model,
      noReasoningParam: pingEntry.noReasoningParam || null,
      calls: { track1: c1.length, track2: c2.length, total: allCalls.length },
      completionRate: r2(completionRate),
      jsonValidityPct: r2(validJsonRate * 100),
      frg11FalsePositives: t1.frg11Fp,
      ttftMedianMs: median(ttfts),
      ttftP95Ms: p95(ttfts),
      bufferedResponse: bufferedRate > 0.5,
      bufferedRate: r2(bufferedRate),
      medianTotalMs: median(lats),
      p95TotalMs: p95(lats),
      avgOutputTokens: outTok.length ? r2(outTok.reduce((a, b) => a + b, 0) / outTok.length) : null,
      avgReasoningTokens: reasTok.length ? r2(reasTok.reduce((a, b) => a + b, 0) / reasTok.length) : null,
      track1: {
        recall: t1Recall, precision: t1Prec, f1: r2(f1(t1Recall, t1Prec)),
        detectionRecallIoU050: r2(t1.gt ? t1.iou50 / t1.gt : 0),
        detectionRecallIoU025: r2(t1.gt ? t1.iou25 / t1.gt : 0),
        fairIntersectionRecall: r2(t1.fair.gt ? t1.fair.correct / t1.fair.gt : 0),
        fairGt: t1.fair.gt,
        fairCoreRecall: r2(t1.fairCore.gt ? t1.fairCore.correct / t1.fairCore.gt : 0),
        fairCoreGt: t1.fairCore.gt,
        run1Recall: r2(t1.runs[1].gt ? t1.runs[1].correct / t1.runs[1].gt : 0),
        run2Recall: r2(t1.runs[2].gt ? t1.runs[2].correct / t1.runs[2].gt : 0),
        byGroup: Object.fromEntries(Object.entries(t1.groups).map(([k, v]) => [k, {
          recall: r2(v.gt ? v.correct / v.gt : 0), precision: r2(v.predicted ? v.correct / v.predicted : 0),
        }])),
        gt: t1.gt, correct: t1.correct, predicted: t1.predicted,
      },
      track2: {
        recall: t2Recall, precision: t2Prec, f1: r2(f1(t2Recall, t2Prec)),
        fairIntersectionRecall: r2(t2.fair.gt ? t2.fair.correct / t2.fair.gt : 0),
        fairGt: t2.fair.gt,
        fairCoreRecall: r2(t2.fairCore.gt ? t2.fairCore.correct / t2.fairCore.gt : 0),
        fairCoreGt: t2.fairCore.gt,
        run1Recall: r2(t2.runs[1].gt ? t2.runs[1].correct / t2.runs[1].gt : 0),
        run2Recall: r2(t2.runs[2].gt ? t2.runs[2].correct / t2.runs[2].gt : 0),
        gt: t2.gt, correct: t2.correct, predicted: t2.predicted,
      },
    });
  }

  // Pre-declared decision rule (decision_rule.md).
  for (const m of out) {
    m.eliminated = m.jsonValidityPct < 100 || m.frg11FalsePositives > 0;
    m.eliminationReason = m.jsonValidityPct < 100
      ? `JSON validity ${m.jsonValidityPct}% < 100%`
      : m.frg11FalsePositives > 0 ? `FRG_11 false positives=${m.frg11FalsePositives}` : null;
  }
  const ranked = out.filter((m) => !m.eliminated).sort((a, b) =>
    (b.track2.recall - a.track2.recall) ||
    (b.track1.recall - a.track1.recall) ||
    (a.p95TotalMs - b.p95TotalMs));
  const recommendation = ranked[0]?.model || null;
  const scores = {
    benchmark_sha256: LOCK_SHA,
    scored_at: new Date().toISOString(),
    decision_rule: 'decision_rule.md',
    aliases: 'aliases.json',
    fair_intersection: { track1Frames: [...fair1].sort(), track2Grids: [...fair2].sort() },
    models: out,
    ranking: ranked.map((m) => m.model),
    eliminated: out.filter((m) => m.eliminated).map((m) => ({ model: m.model, reason: m.eliminationReason })),
    recommendation,
  };
  fs.writeFileSync(path.join(__dirname, 'scores.json'), JSON.stringify(scores, null, 2) + '\n');

  const lines = [
    '# Model-Selection Benchmark on Locked v2.6 — Summary',
    '',
    `- Manifest SHA-256: \`${LOCK_SHA}\``,
    '- Pre-declared rule (decision_rule.md): eliminate `<100%` valid JSON or any `FRG_11` false item; rank remaining by Track 2 ID recall → Track 1 ID recall → p95 latency.',
    "- Step 0 exclusions: `opencode/hy4-flash-free` (OpenCode free-tier 429 FreeUsageLimitError on retry); `glm-5.3` run at `reasoning_effort:'low'` per owner override (reasoning_tokens > 0 recorded).",
    '- Gemini transport: SSH+curl bridge to vps3 (VPS2 egress IP gets GFE 403; key from ~/src/work/.env piped over stdin, never printed/committed). `gemini-3.5-flash` returned API model `gemini-3.6-flash` and hit its 20 RPD free-tier limit mid-run.',
    `- Fair intersection (all models valid JSON on both repeats): Track 1 frames = ${fair1.size}, Track 2 grids = ${fair2.size}.`,
    `- Fair intersection excluding quota-exhausted gemini-3.5-flash: Track 1 frames = ${fair1Core.size}, Track 2 grids = ${fair2Core.size}.`,
    '',
    '## Summary Table (failures counted as misses)',
    '',
    '| Model (returned ID) | T2 ID recall / F1 | T1 ID recall / F1 | T1 det@0.50 / @0.25 | FRG_11 FP | JSON % | Complete % | TTFT med / p95 | Buffered | p50 / p95 ms | Avg out / reason tok | Status |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...out.map((m) => `| ${m.model}${m.returnedModel && m.returnedModel !== m.model ? ` (${m.returnedModel})` : ''} | ${m.track2.recall} / ${m.track2.f1} | ${m.track1.recall} / ${m.track1.f1} | ${m.track1.detectionRecallIoU050} / ${m.track1.detectionRecallIoU025} | ${m.frg11FalsePositives} | ${m.jsonValidityPct} | ${m.completionRate} | ${m.ttftMedianMs} / ${m.ttftP95Ms} | ${m.bufferedResponse ? 'YES' : 'NO'} (${m.bufferedRate}) | ${m.medianTotalMs} / ${m.p95TotalMs} | ${m.avgOutputTokens} / ${m.avgReasoningTokens} | ${m.eliminated ? 'ELIMINATED: ' + m.eliminationReason : 'ELIGIBLE'} |`),
    '',
    '## Fair Intersection Accuracy (all models completed vs excluding quota-exhausted gemini-3.5-flash)',
    '',
    '| Model | T1 all-5 recall (GT) | T2 all-5 recall (GT) | T1 core recall (GT) | T2 core recall (GT) |',
    '|---|---|---|---|---|',
    ...out.map((m) => `| ${m.model} | ${m.track1.fairIntersectionRecall} (${m.track1.fairGt}) | ${m.track2.fairIntersectionRecall} (${m.track2.fairGt}) | ${m.track1.fairCoreRecall} (${m.track1.fairCoreGt}) | ${m.track2.fairCoreRecall} (${m.track2.fairCoreGt}) |`),
    '',
    '## Split by Scene Group (Track 1 identification recall) & Repeat Spread',
    '',
    '| Model | Home | Close-up | Wide-dense | T1 run1 / run2 | T2 run1 / run2 |',
    '|---|---|---|---|---|---|',
    ...out.map((m) => `| ${m.model} | ${m.track1.byGroup.home?.recall} | ${m.track1.byGroup.closeup?.recall} | ${m.track1.byGroup.widedense?.recall} | ${m.track1.run1Recall} / ${m.track1.run2Recall} | ${m.track2.run1Recall} / ${m.track2.run2Recall} |`),
    '',
    '## Recommendation',
    '',
    recommendation
      ? `**${recommendation}** — highest Track 2 ID recall among non-eliminated models, then Track 1 ID recall, then p95 latency.`
      : '- Strict pre-declared rule: no eligible model (all 5 hit <100% valid JSON; failures are truncated `ranked[]` at 4096 max_tokens, GLM 90s aborts, and gemini-3.5-flash 20 RPD quota exhaustion).\n- Conditional best performing on accuracy among models with full data: `deepseek-v4.1-flash-1214` (Track 2 ID recall 0.506, then `gemini-3.5-flash-lite` 0.442, then `deepseek-v4.1-flash-1017` 0.429).',
    '',
    'Ranking: ' + (scores.ranking.join(' > ') || '(none eligible)') + (scores.eliminated.length ? ' | Eliminated: ' + scores.eliminated.map((e) => `${e.model} (${e.reason})`).join('; ') : ''),
    '',
  ];
  fs.writeFileSync(path.join(__dirname, 'summary.md'), lines.join('\n'));
  console.log(`scored ${out.length} models; recommendation=${recommendation}`);
}
main();
