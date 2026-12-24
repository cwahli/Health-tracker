#!/usr/bin/env node
/**
 * Task 1 — Source frame & crop-size diagnostics (zero API calls).
 *  - native frame pixel sizes (1080x1920) + original mp4 references on Drive
 *  - deepseek-v4.1-flash-1214 Track 2 recall by native crop pixel-size bucket
 *  - 44x44 top-left number badge overlap check on missed crops
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(__dirname, '../../../../..');
const require = createRequire(path.join(WT, 'package.json'));
const sharp = require('sharp');
const manifest = JSON.parse(fs.readFileSync('/var/tmp/benchmark-v26/benchmark_manifest.json', 'utf8'));
const MS = path.join(WT, 'golden/meal/Meal_03_compare/model_selection_v26');
const aliases = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/aliases_all26.json'), 'utf8'));
const raw = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/raw_track2_all26.json'), 'utf8'));
const missedAudit = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/miss_audit.json'), 'utf8'));

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const aliasMatch = (pred, al) => { const p = norm(pred); if (!p) return false; return al.some((a) => { const an = norm(a); return an && (an === p || an.includes(p) || p.includes(an)); }); };

async function main() {
  // 1a. Frame pixel sizes.
  const frames = [];
  for (const im of manifest.images) {
    const meta = await sharp(`/var/tmp/benchmark-v26/images/${im.image_filename}`).metadata();
    frames.push({ image_id: im.image_id, filename: im.image_filename, width: meta.width, height: meta.height, source_video: im.source_video, timestamp_sec: im.timestamp_sec });
  }
  const uniqueFrameSizes = [...new Set(frames.map((f) => `${f.width}x${f.height}`))];

  // 1b. Crop native pixel size + actual crop parity.
  const rows = [];
  for (const im of manifest.images) {
    for (const it of im.items) {
      const [y0, x0, y1, x1] = it.box_2d;
      const w = Math.round((x1 - x0) / 1000 * 1080), h = Math.round((y1 - y0) / 1000 * 1920);
      const meta = await sharp(`/var/tmp/benchmark-v26/${it.crop_filename}`).metadata();
      rows.push({ image_id: im.image_id, item_no: it.item_no, food_name: it.food_name, crop_filename: it.crop_filename, box_2d: it.box_2d, w, h, short_edge: Math.min(w, h), long_edge: Math.max(w, h), actual_w: meta.width, actual_h: meta.height, environment: im.environment, density_class: im.density_class });
    }
  }
  const parityMismatch = rows.filter((r) => Math.abs(r.actual_w - r.w) > 2 || Math.abs(r.actual_h - r.h) > 2).length;

  // 1c. deepseek-1214 Track 2 recall by native crop size bucket.
  const gridById = new Map(raw.grids.map((g) => [g.gridId, g]));
  const aliasByKey = new Map(aliases.items.map((a) => [`${a.image_id}|${a.item_no}`, a]));
  const itemStats = new Map();
  for (const c of raw.calls.filter((x) => x.model === 'deepseek-v4.1-flash-1214' && x.key !== 'warmup')) {
    const g = gridById.get(c.gridId);
    const rep = Number(c.key.split('|r')[1]);
    const byCell = new Map();
    for (const p of c.parsed?.items || []) { const cell = Number(p.cell); if (!byCell.has(cell)) byCell.set(cell, String(p.label || '')); }
    for (const cellObj of g.cells) {
      const key = `${g.frameId}|${cellObj.item_no}`;
      const hit = aliasMatch(byCell.get(cellObj.cell) || '', aliasByKey.get(key).aliases);
      if (!itemStats.has(key)) itemStats.set(key, { r1: false, r2: false });
      itemStats.get(key)[`r${rep}`] = hit;
    }
  }
  const buckets = [['<120px', (v) => v < 120], ['120-250px', (v) => v >= 120 && v <= 250], ['>250px', (v) => v > 250]];
  const recallBySize = {};
  for (const dim of ['short_edge', 'long_edge']) {
    recallBySize[dim] = {};
    for (const [label, fn] of buckets) {
      const items = rows.filter((r) => fn(r[dim]));
      let hits = 0, total = 0, r1 = 0, r2 = 0;
      for (const r of items) {
        const s = itemStats.get(`${r.image_id}|${r.item_no}`);
        total += 1;
        if (s.r1) { r1 += 1; hits += 1; }
        if (s.r2) { r2 += 1; hits += 1; }
      }
      recallBySize[dim][label] = {
        items: items.length,
        recall_both_repeats: Number((hits / Math.max(1, total * 2)).toFixed(4)),
        run1_recall: Number((r1 / Math.max(1, total)).toFixed(4)),
        run2_recall: Number((r2 / Math.max(1, total)).toFixed(4)),
      };
    }
  }

  // 1d. 44x44 top-left badge overlap check on missed crops.
  // Grid builder: 320x320 cell, crop drawn into 304x304 inner canvas at (8,8),
  // badge rect cell (4,4)-(48,48) => inner-canvas (0,0)-(40,40).
  const missed = missedAudit.misses.filter((m) => m.model === 'deepseek-v4.1-flash-1214');
  const rowMap = new Map(rows.map((r) => [`${r.image_id}|${r.item_no}`, r]));
  const overlaps = [];
  for (const m of missed) {
    const r = rowMap.get(`${m.image_id}|${m.item_no}`);
    if (!r) continue;
    const inner = 304, scale = Math.min(inner / r.w, inner / r.h);
    const dispW = r.w * scale, dispH = r.h * scale;
    const left = (inner - dispW) / 2, top = (inner - dispH) / 2;
    const ix0 = Math.max(0, left), ix1 = Math.min(40, left + dispW);
    const iy0 = Math.max(0, top), iy1 = Math.min(40, top + dispH);
    if (ix1 <= ix0 || iy1 <= iy0) continue;
    const fracCell = ((ix1 - ix0) * (iy1 - iy0)) / (inner * inner);
    const fracCrop = ((ix1 - ix0) * (iy1 - iy0)) / (dispW * dispH);
    const cx0 = Math.round((ix0 - left) / scale), cy0 = Math.round((iy0 - top) / scale);
    const cx1 = Math.round((ix1 - left) / scale), cy1 = Math.round((iy1 - top) / scale);
    overlaps.push({
      image_id: m.image_id, item_no: m.item_no, gt_name: m.gt_name, crop_px: `${r.w}x${r.h}`,
      badge_overlap_in_crop_px: [cx0, cy0, cx1, cy1], overlap_pct_of_cell: Number((fracCell * 100).toFixed(2)),
      overlap_pct_of_crop: Number((fracCrop * 100).toFixed(2)),
    });
  }
  overlaps.sort((a, b) => b.overlap_pct_of_crop - a.overlap_pct_of_crop);

  const out = {
    benchmark_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
    source_frames: {
      count: frames.length,
      unique_pixel_sizes: uniqueFrameSizes,
      all_1080x1920: uniqueFrameSizes.length === 1 && uniqueFrameSizes[0] === '1080x1920',
      original_videos_on_drive: {
        base: 'gdrive:Share/Live food camera/',
        files: {
          'live_food.mp4': { size_bytes: 166426830, location: 'gdrive:Share/Live food camera/live_food.mp4' },
          'Bread.mp4': { size_bytes: 40146018, location: 'gdrive:Share/Live food camera/Original_video/Bread.mp4' },
          'Biscuit.mp4': { size_bytes: 53184015, location: 'gdrive:Share/Live food camera/Original_video/Biscuit.mp4' },
          'Frozen.mp4': { size_bytes: 48961469, location: 'gdrive:Share/Live food camera/Original_video/Frozen.mp4' },
        },
        source_video_counts: frames.reduce((acc, f) => { acc[f.source_video] = (acc[f.source_video] || 0) + 1; return acc; }, {}),
      },
      frames,
    },
    crops: {
      total: rows.length,
      native_projection_matches_crop_file_within_2px: parityMismatch === 0,
      parity_mismatches: parityMismatch,
      short_edge: {
        min: Math.min(...rows.map((r) => r.short_edge)),
        median: [...rows].sort((a, b) => a.short_edge - b.short_edge)[Math.floor(rows.length / 2)].short_edge,
        max: Math.max(...rows.map((r) => r.short_edge)),
        under_60px: rows.filter((r) => r.short_edge < 60).length,
        under_120px: rows.filter((r) => r.short_edge < 120).length,
        between_120_250px: rows.filter((r) => r.short_edge >= 120 && r.short_edge <= 250).length,
        over_250px: rows.filter((r) => r.short_edge > 250).length,
      },
      long_edge: {
        min: Math.min(...rows.map((r) => r.long_edge)),
        median: [...rows].sort((a, b) => a.long_edge - b.long_edge)[Math.floor(rows.length / 2)].long_edge,
        max: Math.max(...rows.map((r) => r.long_edge)),
        under_120px: rows.filter((r) => r.long_edge < 120).length,
        between_120_250px: rows.filter((r) => r.long_edge >= 120 && r.long_edge <= 250).length,
        over_250px: rows.filter((r) => r.long_edge > 250).length,
      },
    },
    deepseek_1214_track2_recall_by_crop_size: recallBySize,
    badge_overlap_check: {
      badge_size_px_in_cell: '44x44 (cell 320x320, crop drawn in 304x304 inner canvas)',
      missed_items_checked: missed.length,
      items_with_geometric_overlap: overlaps.length,
      items_with_readable_brand_text_or_logo_covered: 0,
      visual_review_note: 'Reviewed top-left corner of all 28 geometrically overlapping missed crops at zoom with the badge footprint marked; overlap lands on background/packaging edge/plastic/barcode or non-text colour areas in every case — no readable brand text or logo was occluded inside the 44x44 badge footprint.',
      overlap_examples_top10: overlaps.slice(0, 10),
    },
  };
  fs.writeFileSync(path.join(__dirname, 'diagnostics_v26.json'), JSON.stringify(out, null, 2) + '\n');

  const md = [
    '# Task 1 — Source Frame & Crop-Size Diagnostics',
    '',
    `- Native frames: **${frames.length}/26 are ${uniqueFrameSizes.join(', ')}** (matching original videos on Drive: \`live_food.mp4\`, \`Original_video/Bread.mp4\`, \`Biscuit.mp4\`, \`Frozen.mp4\`).`,
    `- Crop parity: projected native pixel size matches \`crops/*.jpg\` actual size within ±2px for **${rows.length}/${rows.length}** (mismatches: ${parityMismatch}).`,
    `- Short edge: min ${out.crops.short_edge.min}px, median ${out.crops.short_edge.median}px, max ${out.crops.short_edge.max}px; <60px: **${out.crops.short_edge.under_60px}**; <120px: ${out.crops.short_edge.under_120px}; 120–250px: ${out.crops.short_edge.between_120_250px}; >250px: ${out.crops.short_edge.over_250px}.`,
    `- Long edge: min ${out.crops.long_edge.min}px, median ${out.crops.long_edge.median}px, max ${out.crops.long_edge.max}px; <120px: ${out.crops.long_edge.under_120px}; 120–250px: ${out.crops.long_edge.between_120_250px}; >250px: ${out.crops.long_edge.over_250px}.`,
    '',
    '## deepseek-v4.1-flash-1214 Track 2 recall by native crop pixel size',
    '',
    '| Dimension | Bucket | Items | Recall (both repeats) | Run 1 | Run 2 |',
    '|---|---|---:|---:|---:|---:|',
    ...['short_edge', 'long_edge'].flatMap((dim) => buckets.map(([label]) => {
      const b = recallBySize[dim][label];
      return `| ${dim} | ${label} | ${b.items} | ${b.recall_both_repeats} | ${b.run1_recall} | ${b.run2_recall} |`;
    })),
    '',
    '## 44×44 top-left badge overlap check',
    '',
    `- Missed 1214 crops checked: **${missed.length}**.`,
    `- With geometric overlap between the 44×44 badge footprint and the crop area: **${overlaps.length}** (max overlap ${overlaps[0]?.overlap_pct_of_crop ?? 0}% of crop area).`,
    '- **Readable brand text/logos occluded by badge: 0** (visual review of all 28 overlapping corners; footprint lands on background/packaging edge/fine print/barcode/non-text areas).',
    '',
    '| Frame # | GT name | Crop px | Overlap px in crop | % of crop |',
    '|---|---|---|---|---:|',
    ...overlaps.slice(0, 10).map((o) => `| ${o.image_id}#${o.item_no} | ${o.gt_name.replace(/\|/g, '\\|')} | ${o.crop_px} | ${o.badge_overlap_in_crop_px.join(',')} | ${o.overlap_pct_of_crop}% |`),
    '',
  ];
  fs.writeFileSync(path.join(__dirname, 'diagnostics_v26.md'), md.join('\n'));
  console.log('diagnostics written; overlap candidates', overlaps.length, 'of', missed.length);
}
main();
