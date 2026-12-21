#!/usr/bin/env node
/**
 * Contract #934 / M0a #935 — live compare measurement harness.
 *
 * Run with the repo's TS loader (the scan module is TypeScript):
 *
 *   node --import tsx scripts/bench-live-compare-m0a.mjs
 *   node --import tsx scripts/bench-live-compare-m0a.mjs --resolutions=1024,1280 --topN=5
 *   node --import tsx scripts/bench-live-compare-m0a.mjs --dry        # resize/load only, no API
 *   node --import tsx scripts/bench-live-compare-m0a.mjs --saveRaw=tmp/raw --out=tmp/table.md
 *
 * Measures, for all 6 golden Compare sets (12 images):
 *  - 1024px vs 1280px long edge
 *  - API latency, plus simulated end-to-end under Wi-Fi vs throttled mobile upload
 *  - capped top-N output size and the rank position of the recommended item
 *  - label recall/precision against expected.json and group-box IoU proxy
 *
 * Requires GEMINI_API_KEY in the environment (the live scan is one REST model
 * call). It never calls a barcode / Open Food Facts / external catalog.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { GoogleGenAI } from '@google/genai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const GOLDEN_DIR = path.join(ROOT, 'golden/meal/Meal_03_compare');

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq >= 0 ? hit.slice(eq + 1) : true;
}

const DRY = Boolean(arg('dry', false));
const MODEL = String(arg('model', 'gemini-3.5-flash-lite'));
const TOP_N = Number(arg('topN', 5));
const WORST = Number(arg('worst', 2));
const RESOLUTIONS = String(arg('resolutions', '1024,1280')).split(',').map(Number).filter((n) => n > 0);
const OUT = arg('out', '');
const RAW_DIR = arg('saveRaw', '');
const SETS = String(arg('sets', '1,2,3,4,5,6')).split(',').map(Number);

const WIFI_MBPS = 25;        // simulated client upload, Mbps
const MOBILE_MBPS = 1.5;     // throttled mobile upload, Mbps

// Same benchmark identity as prototype/tests/meal03-compare-benchmark.spec.ts.
const BENCH_PROFILE = {
  name: 'Clinical Benchmark Patient',
  age: 38,
  gender: 'male',
  weight: 78,
  height: 175,
  language: 'en',
  dailyNutrientTargets: {
    calories: 1800, saturatedFat: 20, sodium: 2300, protein: 120, carbohydrates: 200,
    totalFibre: 30, addedSugar: 30, potassium: 3500, solubleFibre: 7, transFat: 0,
  },
  topNutrientsToMonitor: ['saturatedFat', 'addedSugar', 'calories', 'sodium', 'protein'],
  threeDayExcesses: {
    saturatedFat: 38, addedSugar: 50, calories: 39, sodium: 30,
    protein: -17, totalFibre: -26, carbohydrates: 32,
  },
};

function setImages(setNum) {
  return fs.readdirSync(GOLDEN_DIR)
    .filter((f) => f.startsWith(`set${setNum}_`) && /\.(jpe?g|png)$/i.test(f))
    .sort();
}

async function resizedPayloads(files, longEdge) {
  const out = [];
  for (const f of files) {
    const buf = fs.readFileSync(path.join(GOLDEN_DIR, f));
    const meta = await sharp(buf).metadata();
    const scale = longEdge / Math.max(meta.width || 1, meta.height || 1);
    const resized = scale < 1
      ? await sharp(buf).resize({ width: Math.round((meta.width || 1) * scale), withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()
      : buf;
    out.push(`data:image/jpeg;base64,${resized.toString('base64')}`);
  }
  return out;
}

function bytesOf(payloads) {
  return payloads.reduce((n, p) => n + Math.round((p.length * 3) / 4), 0);
}

function uploadMs(bytes, mbps) {
  return (bytes * 8) / (mbps * 1e6) * 1000;
}

function tokens(s) {
  return new Set(String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((t) => t.length > 1));
}

function jaccard(a, b) {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

function iou(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 4 || b.length !== 4) return 0;
  const [ay0, ax0, ay1, ax1] = a, [by0, bx0, by1, bx1] = b;
  const y0 = Math.max(ay0, by0), x0 = Math.max(ax0, bx0);
  const y1 = Math.min(ay1, by1), x1 = Math.min(ax1, bx1);
  if (y1 <= y0 || x1 <= x0) return 0;
  const inter = (y1 - y0) * (x1 - x0);
  const areaA = Math.max(0, ay1 - ay0) * Math.max(0, ax1 - ax0);
  const areaB = Math.max(0, by1 - by0) * Math.max(0, bx1 - bx0);
  return inter / (areaA + areaB - inter || 1);
}

function scoreRun(out, expected) {
  const expItemNames = (expected?.data?.items || []).map((i) => i.name).filter(Boolean);
  const gotLabels = out.items.map((i) => i.label);
  let matchedExpected = 0;
  for (const name of expItemNames) {
    if (gotLabels.some((l) => jaccard(l, name) >= 0.5)) matchedExpected++;
  }
  const matchedGot = gotLabels.filter((l) => expItemNames.some((n) => jaccard(l, n) >= 0.5)).length;
  const expBoxes = (expected?.data?.groups || []).map((g) => g.boundingBox2D).filter((b) => Array.isArray(b) && b.length === 4);
  let boxHits = 0;
  for (const eb of expBoxes) {
    const best = Math.max(0, ...out.items.map((i) => iou(i.box_2d, eb)));
    if (best >= 0.3) boxHits++;
  }
  const recRank = out.ranked.find((r) => r.id === out.recommendedId)?.rank ?? null;
  return {
    labelRecall: expItemNames.length ? matchedExpected / expItemNames.length : 0,
    labelPrecision: gotLabels.length ? matchedGot / gotLabels.length : 0,
    boxHitRate: expBoxes.length ? boxHits / expBoxes.length : 0,
    recRank,
    levels: [...new Set(out.ranked.map((r) => r.level))],
  };
}

async function main() {
  if (!fs.existsSync(GOLDEN_DIR)) throw new Error(`golden dir not found: ${GOLDEN_DIR}`);
  const expectedAll = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'expected.json'), 'utf8'));

  let callUnifiedLLM = null;
  let lastUsage = null;
  if (!DRY) {
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    if (!apiKey) throw new Error('GEMINI_API_KEY is not set in the environment (never hardcode it).');
    const ai = new GoogleGenAI({ apiKey });
    callUnifiedLLM = async (args) => {
      const parts = (args.imagePayloads || []).map((p) => ({
        inlineData: { mimeType: 'image/jpeg', data: String(p).replace(/^data:[^;]+;base64,/, '') },
      }));
      parts.push({ text: args.promptText });
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await ai.models.generateContent({
            model: args.modelId || MODEL,
            contents: [{ role: 'user', parts }],
            config: {
              systemInstruction: args.systemInstruction,
              responseMimeType: args.responseMimeType,
              responseSchema: args.responseSchema,
              temperature: args.temperature,
              maxOutputTokens: args.maxOutputTokens,
            },
          });
          lastUsage = res.usageMetadata || null;
          return res.text;
        } catch (e) {
          lastErr = e;
          const msg = String(e?.message || e);
          const retryable = /503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|quota/i.test(msg);
          if (!retryable || attempt === 2) throw e;
          await new Promise((r) => setTimeout(r, 5000 * (attempt + 1)));
        }
      }
      throw lastErr;
    };
  }

  const { runLiveCompareScan } = await import('../src/server/food/liveCompareScan.ts');
  const rows = [];

  for (const setNum of SETS) {
    const files = setImages(setNum);
    if (!files.length) { console.warn(`set${setNum}: no images, skipped`); continue; }
    const expected = expectedAll.find((e) => e.setNum === setNum) || null;

    for (const res of RESOLUTIONS) {
      const payloads = await resizedPayloads(files, res);
      const bytes = bytesOf(payloads);
      const base = {
        setNum, resolution: res, images: files.length, bytes,
        uploadWifiMs: uploadMs(bytes, WIFI_MBPS),
        uploadMobileMs: uploadMs(bytes, MOBILE_MBPS),
      };
      if (DRY) {
        rows.push({ ...base, apiMs: 0, items: '-', ranked: '-', labelRecall: '-', labelPrecision: '-', boxHitRate: '-', recRank: '-', tokens: '-' });
        continue;
      }
      const t0 = Date.now();
      try {
        lastUsage = null;
        const out = await runLiveCompareScan({
          imagePayloads: payloads,
          userProfile: BENCH_PROFILE,
          dailyNutrientTargets: BENCH_PROFILE.dailyNutrientTargets,
          topN: TOP_N,
          worstCallouts: WORST,
          engine: MODEL,
          callUnifiedLLM,
        });
        const wall = Date.now() - t0;
        const score = scoreRun(out, expected);
        if (RAW_DIR) {
          const rawPath = path.resolve(ROOT, String(RAW_DIR));
          fs.mkdirSync(rawPath, { recursive: true });
          fs.writeFileSync(
            path.join(rawPath, `set${setNum}_${res}.json`),
            JSON.stringify({ setNum, resolution: res, wallMs: wall, usage: lastUsage, out }, null, 2),
          );
        }
        rows.push({
          ...base,
          apiMs: wall,
          items: out.items.length,
          ranked: out.ranked.length,
          ...score,
          tokens: lastUsage?.totalTokenCount ?? '-',
        });
        console.log(`set${setNum} @${res}px: ${wall}ms, ${out.items.length} items, ${out.ranked.length} ranked, labelR=${score.labelRecall.toFixed(2)}, boxHit=${score.boxHitRate.toFixed(2)}, recRank=${score.recRank}`);
      } catch (e) {
        rows.push({ ...base, apiMs: -1, items: 'ERR', ranked: 'ERR', labelRecall: 'ERR', labelPrecision: 'ERR', boxHitRate: 'ERR', recRank: 'ERR', tokens: 'ERR' });
        console.error(`set${setNum} @${res}px FAILED: ${e?.message || e}`);
      }
    }
  }

  // ---- report ----
  const fmt = (n) => (typeof n === 'number' ? (n >= 100 ? Math.round(n) : Math.round(n * 100) / 100) : n);
  const lines = [];
  lines.push('# Live Compare M0a benchmark (food_compare_live)');
  lines.push('');
  lines.push(`- Date: ${new Date().toISOString()}`);
  lines.push(`- Model: \`${MODEL}\` · topN=${TOP_N} · worstCallouts=${WORST} · resolutions=${RESOLUTIONS.join('/')}px`);
  lines.push(`- Upload model: Wi-Fi ${WIFI_MBPS} Mbps · throttled mobile ${MOBILE_MBPS} Mbps (simulated from payload bytes; API latency is measured).`);
  lines.push(`- Ground truth: \`golden/meal/Meal_03_compare/expected.json\` (labels = item names; boxes = group boundingBox2D, IoU>=0.3 proxy).`);
  lines.push('');
  lines.push('| Set | Res px | Imgs | KB | API ms | Up Wi-Fi ms | Up 4G ms | E2E Wi-Fi ms | E2E 4G ms | Items | Ranked | Label R | Label P | Box hit | Rec rank | Tokens |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const e2eWifi = typeof r.apiMs === 'number' && r.apiMs >= 0 ? r.apiMs + r.uploadWifiMs : '-';
    const e2eMobile = typeof r.apiMs === 'number' && r.apiMs >= 0 ? r.apiMs + r.uploadMobileMs : '-';
    lines.push(`| ${r.setNum} | ${r.resolution} | ${r.images} | ${fmt(r.bytes / 1024)} | ${fmt(r.apiMs)} | ${fmt(r.uploadWifiMs)} | ${fmt(r.uploadMobileMs)} | ${fmt(e2eWifi)} | ${fmt(e2eMobile)} | ${r.items} | ${r.ranked} | ${fmt(r.labelRecall)} | ${fmt(r.labelPrecision)} | ${fmt(r.boxHitRate)} | ${r.recRank} | ${r.tokens} |`);
  }
  lines.push('');

  const ok = rows.filter((r) => typeof r.apiMs === 'number' && r.apiMs > 0);
  if (ok.length) {
    for (const res of RESOLUTIONS) {
      const at = ok.filter((r) => r.resolution === res);
      if (!at.length) continue;
      const meanApi = at.reduce((s, r) => s + r.apiMs, 0) / at.length;
      const meanWifi = at.reduce((s, r) => s + r.apiMs + r.uploadWifiMs, 0) / at.length;
      const meanMobile = at.reduce((s, r) => s + r.apiMs + r.uploadMobileMs, 0) / at.length;
      lines.push(`- **${res}px**: mean API ${fmt(meanApi)} ms · mean E2E Wi-Fi ${fmt(meanWifi)} ms · mean E2E throttled 4G ${fmt(meanMobile)} ms`);
    }
    const recRanks = ok.map((r) => r.recRank).filter((n) => typeof n === 'number');
    const suggestedTopN = Math.min(20, Math.max(3, (recRanks.length ? Math.max(...recRanks) : TOP_N) + WORST));
    lines.push(`- **Suggested top-N cap**: ${suggestedTopN} (max recommended rank ${recRanks.length ? Math.max(...recRanks) : '-'} + ${WORST} worst callouts).`);
  }

  const md = lines.join('\n') + '\n';
  console.log('\n' + md);
  if (OUT) {
    const outPath = path.resolve(ROOT, String(OUT));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, md, 'utf8');
    console.log(`\nWrote ${outPath}`);
  }
}

main().catch((e) => { console.error(e?.stack || e); process.exit(1); });
