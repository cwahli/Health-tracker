#!/usr/bin/env node
/**
 * E16b identify step — pipe SKU-110K retail-pack detector boxes into the
 * EXISTING 3x3 numbered crop-grid identify prompt (same 320px-cell layout and
 * ORACLE_SYSTEM/ORACLE_USER as followup_track2_all26/bench_track2_all26.mjs),
 * then expose labels_by_box for scoring.
 *
 * Default scope: supermarket Track-1 frames (packaged_shelf) + empty FRG_11.
 * Reusable for future v2.7 captures via BENCH_DET/BENCH_FRAMES/BENCH_MANIFEST/
 * BENCH_IMAGES/BENCH_OUT env or CLI flags.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LOCK_SHA, IMAGES_DIR, WT, sharp, call1214, parseJsonObject, sleep, providerConfig,
} from '../e15_e16a/e15_lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = __dirname;
const args = process.argv.slice(2);
function arg(name, fallback) {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : (process.env[`BENCH_${name.toUpperCase().replace(/-/g, '_')}`] || fallback);
}
const DET_FILE = path.resolve(OUT_DIR, arg('det', 'det_raw_yolo11n_c005.json'));
const DEFAULT_FRAMES = ['BRD_04', 'BSC_04', 'FRZ_04', 'BRD_01', 'BSC_03', 'FRZ_01', 'FRG_11'];
const FRAMES_ARG = arg('frames', DEFAULT_FRAMES.join(','));
const MANIFEST_PATH = arg('manifest', '/var/tmp/benchmark-v26/benchmark_manifest.json');
const IMAGES = arg('images', IMAGES_DIR);
const GRID_DIR = arg('grid-dir', '/var/tmp/e16b/grids');
const OUT_FILE = path.resolve(OUT_DIR, arg('out', 'e16b_identify_raw.json'));
const CONCURRENCY = Math.max(1, Number(arg('concurrency', '3')));
const PROVIDER = providerConfig();

const ORACLE_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout identifying foods in numbered oracle crop grids (Mode D).',
  'EVALUATION ONLY (NON-ADDITIVE): candidate choices only; no meal logging, no biomarkers, no tool calls.',
  'ZERO EXTERNAL LOOKUPS: no barcode scanner, Open Food Facts, or external food catalog.',
  'Read the bold cell index 1..9 shown in each grid cell and identify the food/product in that cell.',
].join('\n');
const ORACLE_USER = [
  'ORACLE CROP GRID: a 3x3 grid of numbered crop cells (1..9). Some cells may be empty.',
  'Identify the food/product shown in each numbered cell by reading the packaging or product appearance.',
  'Return ONLY valid JSON: {"items":[{"cell":<int 1..9>,"label":"<specific food product name>"}]}.',
  'NO bounding boxes, NO ranks, NO nutrients, NO commentary. Omit blank cells.',
].join('\n');

function parseIdentify(raw) {
  const obj = parseJsonObject(raw);
  const items = Array.isArray(obj.items) ? obj.items : [];
  const byCell = {};
  for (const it of items) {
    const cell = Number(it?.cell ?? it?.index);
    const label = String(it?.label ?? it?.name ?? '').trim();
    if (Number.isFinite(cell) && !(cell in byCell)) byCell[cell] = label;
  }
  return byCell;
}

function parseArgs() {
  const manifest = MANIFEST_PATH === '/var/tmp/benchmark-v26/benchmark_manifest.json'
    ? (() => { const b = fs.readFileSync(MANIFEST_PATH); const h = require_hash(b); if (h !== LOCK_SHA) throw new Error('locked manifest SHA mismatch'); return JSON.parse(b.toString('utf8')); })()
    : JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  return manifest;
}
function require_hash(buf) {
  // eslint-disable-next-line global-require
  return (require('node:crypto')).createHash('sha256').update(buf).digest('hex');
}
import { createRequire } from 'node:module';
const require = createRequire(path.join(WT, 'package.json'));

async function buildGrid(framePath, meta, entries) {
  const CELL = 320, W = CELL * 3, H = CELL * 3;
  const composites = [];
  for (let k = 0; k < entries.length; k += 1) {
    const { box } = entries[k];
    const [y0, x0, y1, x1] = box.box_2d.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)));
    const left = Math.min(Math.round(x0 / 1000 * meta.width), meta.width - 2);
    const top = Math.min(Math.round(y0 / 1000 * meta.height), meta.height - 2);
    const width = Math.max(2, Math.min(meta.width - left, Math.round((x1 - x0) / 1000 * meta.width)));
    const height = Math.max(2, Math.min(meta.height - top, Math.round((y1 - y0) / 1000 * meta.height)));
    const crop = await sharp(framePath).extract({ left, top, width, height })
      .resize(CELL - 16, CELL - 16, { fit: 'contain', background: '#101010' }).toBuffer();
    const col = k % 3, row = Math.floor(k / 3);
    composites.push({ input: crop, left: col * CELL + 8, top: row * CELL + 8 });
    const badge = Buffer.from(`<svg width="${CELL}" height="${CELL}" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="4" width="44" height="44" rx="6" fill="#000" fill-opacity="0.82"/><text x="26" y="37" fill="#fff" font-size="32" font-weight="900" text-anchor="middle" font-family="Arial,sans-serif">${k + 1}</text><rect x="0" y="0" width="${CELL}" height="${CELL}" fill="none" stroke="#fff" stroke-opacity="0.35" stroke-width="2"/></svg>`);
    composites.push({ input: badge, left: col * CELL, top: row * CELL });
  }
  return sharp({ create: { width: W, height: H, channels: 3, background: '#101010' } })
    .composite(composites).jpeg({ quality: 85 }).toBuffer();
}

async function main() {
  const t0 = Date.now();
  const manifest = parseArgs();
  const det = JSON.parse(fs.readFileSync(DET_FILE, 'utf8'));
  const detByFrame = new Map(det.results.map((r) => [r.frameId, r]));
  const framesArg = FRAMES_ARG.trim().toLowerCase();
  const frames = framesArg === 'all'
    ? manifest.images.map((x) => x.image_id)
    : FRAMES_ARG.split(',').map((s) => s.trim()).filter(Boolean);
  fs.mkdirSync(GRID_DIR, { recursive: true });

  const grids = [];
  for (const fid of frames) {
    const im = manifest.images.find((x) => x.image_id === fid);
    if (!im) throw new Error(`frame ${fid} not in manifest`);
    const boxes = detByFrame.get(fid)?.items || [];
    if (!boxes.length) continue;
    const framePath = path.join(IMAGES, im.image_filename);
    const meta = await sharp(framePath).metadata();
    let gridNo = 0;
    for (let start = 0; start < boxes.length; start += 9) {
      gridNo += 1;
      const chunk = boxes.slice(start, start + 9);
      const entries = chunk.map((b, i) => ({ cell: i + 1, box: b, box_id: b.id || `${fid}_b${start + i + 1}` }));
      const jpeg = await buildGrid(framePath, meta, entries);
      const gridId = `${fid}_g${gridNo}`;
      const jpgPath = path.join(GRID_DIR, `${gridId}.jpg`);
      fs.writeFileSync(jpgPath, jpeg);
      grids.push({
        gridId, frameId: fid, gridNo, jpgPath, jpegBytes: jpeg.length,
        cells: entries.map((e) => ({ cell: e.cell, box_id: e.box_id, box_2d: e.box.box_2d, conf: e.box.conf })),
        b64: jpeg.toString('base64'),
      });
    }
  }
  console.log(`built ${grids.length} 3x3 identify grids from ${DET_FILE} for ${frames.join(',')}`);

  const callGrid = async (grid) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const r = await call1214({ system: ORACLE_SYSTEM, user: ORACLE_USER, imageB64: grid.b64, maxTokens: 2048 });
        let byCell = {}, valid = false, err = null;
        try { byCell = parseIdentify(r.raw); valid = true; } catch (e) { err = String(e.message); }
        const rec = {
          gridId: grid.gridId, frameId: grid.frameId, gridNo: grid.gridNo,
          cells: grid.cells.map((c) => ({ cell: c.cell, box_id: c.box_id, box_2d: c.box_2d, conf: c.conf })),
          labels_by_cell: byCell,
          valid_json: valid, parse_error: err,
          raw: String(r.raw || '').slice(0, 8000),
          latency_ms: r.totalMs, ttft_ms: r.ttftMs, output_tokens: r.outputTokens ?? null,
          http_status: r.httpStatus ?? 200,
          provider: r.provider, served_model: r.servedModel || null, error: null,
        };
        if (valid || attempt === 3) return rec;
      } catch (e) {
        const retryable = !e.status || e.status === 429 || e.status >= 500;
        if (attempt === 3 || !retryable) {
          return {
            gridId: grid.gridId, frameId: grid.frameId, gridNo: grid.gridNo,
            cells: grid.cells.map((c) => ({ cell: c.cell, box_id: c.box_id, box_2d: c.box_2d, conf: c.conf })),
            labels_by_cell: {}, valid_json: false, parse_error: null, raw: '',
            latency_ms: 0, ttft_ms: null, output_tokens: null, http_status: e.status || 0,
            provider: PROVIDER.provider, served_model: null, error: String(e.message || e).slice(0, 300),
          };
        }
        await sleep(1000 * (attempt + 1));
      }
    }
  };

  const results = new Array(grids.length);
  let idx = 0, done = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (true) {
      const my = idx++;
      if (my >= grids.length) return;
      const rec = await callGrid(grids[my]);
      results[my] = rec;
      done += 1;
      console.log(`identify ${done}/${grids.length} ${rec.gridId} cells=${rec.cells.length} json=${rec.valid_json} ${rec.latency_ms}ms${rec.error ? ' ERR' : ''}`);
    }
  }));

  const byFrame = {};
  for (const f of frames) byFrame[f] = { grid_count: 0, labels_by_box: {}, calls: [] };
  for (const rec of results) {
    const st = byFrame[rec.frameId];
    st.grid_count += 1;
    st.calls.push(rec);
    const cellToBox = new Map(rec.cells.map((c) => [c.cell, c.box_id]));
    for (const [cell, label] of Object.entries(rec.labels_by_cell || {})) {
      const boxId = cellToBox.get(Number(cell));
      if (boxId) st.labels_by_box[boxId] = { label, cell: Number(cell), gridId: rec.gridId };
    }
  }
  const out = {
    benchmark_sha256: LOCK_SHA,
    experiment: 'E16b-identify',
    model: 'deepseek-v4.1-flash-1214',
    provider: PROVIDER.provider,
    requested_model: PROVIDER.model,
    det_file: DET_FILE,
    det_model_sha256: det.model_sha256 || null,
    input_spec: 'SKU-110K YOLO11 ONNX detected boxes -> EXISTING 3x3 numbered crop-grid identify step (320px cells, contain fit, badge 1..9 in 3x3, ORACLE prompt from followup_track2_all26/bench_track2_all26.mjs), max_tokens 2048, 1214 locked params',
    prompt: { system: ORACLE_SYSTEM, user: ORACLE_USER },
    frames,
    concurrency: CONCURRENCY,
    wall_ms: Date.now() - t0,
    grid_count: grids.length,
    grids: grids.map(({ b64, ...rest }) => rest),
    results,
    by_frame: byFrame,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2) + '\n');
  console.log('E16b identify DONE grids', grids.length, 'valid', results.filter((r) => r.valid_json).length, 'wall', out.wall_ms, 'ms ->', OUT_FILE);
}

main().catch((e) => { console.error(e); process.exit(1); });
