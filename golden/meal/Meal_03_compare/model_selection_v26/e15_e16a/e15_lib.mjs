#!/usr/bin/env node
/**
 * Shared helpers for E15 (aspect-preserving tight packed grid) and
 * E16a (lean full-frame Pass-1 -> E15 Pass-2) on deepseek-v4.1-flash-1214.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WT = path.resolve(__dirname, '../../../../..');
const require = createRequire(path.join(WT, 'package.json'));
export const sharp = require('sharp');

export const LOCK_SHA = '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c';
export const MANIFEST_PATH = '/var/tmp/benchmark-v26/benchmark_manifest.json';
export const IMAGES_DIR = '/var/tmp/benchmark-v26/images';
export const GRID_DIR = '/var/tmp/e15_e16a_grids';
export const OUT_DIR = __dirname;
export const OK_BASE = 'https://api.openkodo.dev/v1';
export const MODEL = 'deepseek-v4.1-flash-1214';

export const TRACK1_FRAMES = ['FRG_02', 'FRG_05', 'FRG_06', 'BRD_04', 'BSC_04', 'FRZ_04', 'BRD_01', 'BSC_03', 'FRZ_01', 'FRG_11'];

export function loadManifest() {
  const buf = fs.readFileSync(MANIFEST_PATH);
  if (cryptoHash(buf) !== LOCK_SHA) throw new Error('locked benchmark manifest SHA mismatch');
  return JSON.parse(buf.toString('utf8'));
}
function cryptoHash(buf) {
  // local import to avoid top-level side effects
  return require('node:crypto').createHash('sha256').update(buf).digest('hex');
}

export function okKey() {
  const key = JSON.parse(fs.readFileSync('/home/administrator/.config/opencode/opencode.json', 'utf8'))?.provider?.openkodo?.options?.apiKey || '';
  if (!key) throw new Error('OpenKodo API key missing');
  return key;
}

/** Read a single KEY=value entry from /home/administrator/src/work/.env without logging secrets. */
export function workEnvKey(name) {
  const envPath = '/home/administrator/src/work/.env';
  const line = fs.readFileSync(envPath, 'utf8').split(/\r?\n/).find((l) => new RegExp(`^${name}\\s*=`).test(l));
  if (!line) throw new Error(`${name} key missing from ${envPath}`);
  const val = line.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '');
  if (!val) throw new Error(`${name} key empty in ${envPath}`);
  return val;
}

/**
 * Active provider from BENCH_PROVIDER (default openkodo). Both serve the same
 * locked model deepseek-v4.1-flash-1214; Vercel gateway is used only for the
 * explicit stalling comparison (BENCH_PROVIDER=vercel).
 */
export function providerConfig() {
  const provider = (process.env.BENCH_PROVIDER || 'openkodo').toLowerCase();
  if (provider === 'vercel') {
    return {
      provider: 'vercel',
      baseUrl: process.env.BENCH_BASE_URL || 'https://ai-gateway.vercel.sh/v1',
      model: process.env.BENCH_MODEL || 'deepseek/deepseek-v4.1-flash-1214',
      key: workEnvKey('Vercel'),
    };
  }
  if (provider === 'openkodo') {
    return {
      provider: 'openkodo',
      baseUrl: process.env.BENCH_BASE_URL || OK_BASE,
      model: process.env.BENCH_MODEL || MODEL,
      key: okKey(),
    };
  }
  throw new Error(`unsupported BENCH_PROVIDER=${provider}`);
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function norm(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}
export function aliasMatch(pred, aliases) {
  const p = norm(pred);
  if (!p) return false;
  return (aliases || []).some((a) => {
    const an = norm(a);
    return an && (an === p || an.includes(p) || p.includes(an));
  });
}
export const r4 = (x) => (Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);
export const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = Math.floor(s.length / 2);
  return Math.round((s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) * 10) / 10;
};
export const pct = (a, p) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] * 10) / 10;
};

export function clampBox(b) {
  if (!Array.isArray(b) || b.length < 4) return null;
  let v = b.slice(0, 4).map(Number);
  if (v.some((x) => !Number.isFinite(x))) return null;
  v = v.map((x) => Math.max(0, Math.min(1000, x)));
  let [y0, x0, y1, x1] = v;
  if (y0 > y1) [y0, y1] = [y1, y0];
  if (x0 > x1) [x0, x1] = [x1, x0];
  return [y0, x0, y1, x1];
}
export function iou(a, b) {
  const y0 = Math.max(a[0], b[0]), x0 = Math.max(a[1], b[1]);
  const y1 = Math.min(a[2], b[2]), x1 = Math.min(a[3], b[3]);
  const inter = Math.max(0, y1 - y0) * Math.max(0, x1 - x0);
  const area = (z) => Math.max(0, z[2] - z[0]) * Math.max(0, z[3] - z[1]);
  const union = area(a) + area(b) - inter;
  return union > 0 ? inter / union : 0;
}

export function parseJsonObject(raw) {
  let s = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('no JSON object');
  const body = s.slice(a, b + 1);
  try { return JSON.parse(body); } catch { return JSON.parse(body.replace(/,\s*([}\]])/g, '$1')); }
}

/** Call deepseek-v4.1-flash-1214 via active provider with locked params. */
export async function call1214({ system, user, imageB64, maxTokens = 8192, timeoutMs = 90000 }) {
  const cfg = providerConfig();
  const body = {
    model: cfg.model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: [
        { type: 'text', text: user },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${imageB64}` } },
      ] },
    ],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: maxTokens,
    temperature: 0.1,
    thinking: { type: 'disabled' },
    reasoning_effort: 'none',
    response_format: { type: 'json_object' },
  };
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status}: ${String(text).slice(0, 240)}`);
      err.status = res.status;
      throw err;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '', content = '', usage = null, ttftMs = null, chunks = 0, servedModel = null;
    const handle = (line) => {
      const s = line.trim();
      if (!s.startsWith('data:')) return;
      const p = s.slice(5).trim();
      if (!p || p === '[DONE]') return;
      let ev; try { ev = JSON.parse(p); } catch { return; }
      if (ev.error) { const e = new Error(JSON.stringify(ev.error)); e.status = 400; throw e; }
      if (ev.model) servedModel = ev.model;
      if (ev.usage) usage = ev.usage;
      const d = ev.choices?.[0]?.delta?.content;
      if (typeof d === 'string' && d) {
        content += d; chunks += 1;
        if (ttftMs === null) ttftMs = Date.now() - started;
      }
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
    }
    if (buf.trim()) handle(buf);
    return {
      provider: cfg.provider, requestedModel: cfg.model, servedModel,
      httpStatus: res.status, raw: content, ttftMs,
      totalMs: Date.now() - started, chunks,
      outputTokens: Number(usage?.completion_tokens) || null,
      usage: usage || null,
    };
  } finally { clearTimeout(timer); }
}

/** Extract tight (0% padding) native crop from a native frame using box_2d [y0,x0,y1,x1] 0-1000. */
export async function extractTightCrop(framePath, box, meta) {
  const W = meta.width, H = meta.height;
  const [y0, x0, y1, x1] = box;
  let left = Math.max(0, Math.round(x0 / 1000 * W));
  let top = Math.max(0, Math.round(y0 / 1000 * H));
  let right = Math.min(W, Math.round(x1 / 1000 * W));
  let bottom = Math.min(H, Math.round(y1 / 1000 * H));
  if (right <= left) right = Math.min(W, left + 1);
  if (bottom <= top) bottom = Math.min(H, top + 1);
  const width = Math.max(1, right - left), height = Math.max(1, bottom - top);
  const buf = await sharp(framePath).extract({ left, top, width, height }).jpeg({ quality: 95 }).toBuffer();
  return { buf, left, top, width, height };
}

/**
 * E15 aspect-preserving shelf/strip packed grid.
 * items: [{ item_no, label?, cropBuf, cropW, cropH }]
 * Returns { jpeg: Buffer, width, height, cells: [{cell,item_no,x,y,w,h,header_h,crop_w,crop_h}], layout }
 */
export async function buildPackedGrid(items, opts = {}) {
  const maxLong = opts.maxLongEdge || 1280;
  const targetRowH = opts.targetRowH || 400;
  const headerH = 28;
  const gutter = 12;
  const n = items.length;
  if (!n) throw new Error('empty grid');
  if (n > 6) throw new Error('max 6 crops per grid');

  const rowsPlan = n <= 3 ? [n] : [Math.ceil(n / 2), Math.floor(n / 2)];
  const rows = [];
  let cursor = 0;
  for (const count of rowsPlan) {
    const rowItems = items.slice(cursor, cursor + count);
    cursor += count;
    const availableW = maxLong - gutter * (rowItems.length - 1);
    // preserve true aspect ratio at target row height
    let widths = rowItems.map((it) => Math.max(1, Math.round((it.cropW / it.cropH) * targetRowH)));
    let rowH = targetRowH;
    const sumW = widths.reduce((a, b) => a + b, 0);
    if (sumW > availableW) {
      const scale = availableW / sumW;
      rowH = Math.max(40, Math.floor(targetRowH * scale));
      widths = rowItems.map((it) => Math.max(1, Math.round((it.cropW / it.cropH) * rowH)));
      // guard rounding overflow
      let sq = widths.reduce((a, b) => a + b, 0);
      while (sq > availableW && widths.some((w) => w > 1)) {
        const idx = widths.indexOf(Math.max(...widths));
        widths[idx] -= 1;
        sq = widths.reduce((a, b) => a + b, 0);
      }
    }
    rows.push({ items: rowItems, widths, rowH, headerH, width: widths.reduce((a, b) => a + b, 0) + gutter * (rowItems.length - 1) });
  }
  // cap canvas long edge (height) if needed
  let contentH = rows.reduce((s, r) => s + r.headerH + r.rowH, 0) + gutter * (rows.length - 1);
  let globalScale = 1;
  if (contentH > maxLong) {
    globalScale = (maxLong - gutter * (rows.length - 1)) / (contentH - gutter * (rows.length - 1));
    for (const r of rows) {
      r.rowH = Math.max(20, Math.floor(r.rowH * globalScale));
      r.widths = r.items.map((it) => Math.max(1, Math.round((it.cropW / it.cropH) * r.rowH)));
      r.width = r.widths.reduce((a, b) => a + b, 0) + gutter * (r.items.length - 1);
    }
    contentH = rows.reduce((s, r) => s + r.headerH + r.rowH, 0) + gutter * (rows.length - 1);
  }
  const canvasW = Math.max(...rows.map((r) => r.width));
  const canvasH = contentH;
  const bg = { r: 32, g: 32, b: 32, alpha: 1 };
  const composites = [];
  const cells = [];
  let y = 0;
  let cellNo = 0;
  for (const row of rows) {
    let x = Math.floor((canvasW - row.width) / 2);
    let idxInRow = 0;
    for (const it of row.items) {
      cellNo += 1;
      const w = row.widths[idxInRow];
      const h = row.rowH;
      // header bar high-contrast white with black bold cell number, ABOVE crop pixels
      const label = `#${cellNo}`;
      const svg = `<svg width="${w}" height="${headerH}" xmlns="http://www.w3.org/2000/svg">
        <rect x="0" y="0" width="${w}" height="${headerH}" fill="#f7f7f7"/>
        <rect x="0" y="${headerH - 2}" width="${w}" height="2" fill="#000000"/>
        <text x="${w / 2}" y="21" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="21" font-weight="bold" fill="#000000">${label}</text>
      </svg>`;
      composites.push({ input: Buffer.from(svg), left: x, top: y });
      const resized = await sharp(it.cropBuf).resize({ width: w, height: h, fit: 'fill' }).jpeg({ quality: 88 }).toBuffer();
      composites.push({ input: resized, left: x, top: y + headerH });
      cells.push({ cell: cellNo, item_no: it.item_no, x, y, w, h: headerH + h, header_h: headerH, crop_w: w, crop_h: h, native_crop_w: it.cropW, native_crop_h: it.cropH });
      x += w + gutter;
      idxInRow += 1;
    }
    y += row.headerH + row.rowH + gutter;
  }
  const jpeg = await sharp({ create: { width: canvasW, height: canvasH, channels: 3, background: bg } })
    .composite(composites)
    .jpeg({ quality: 88 })
    .toBuffer();
  return {
    jpeg, width: canvasW, height: canvasH, cells,
    layout: { rows: rowsPlan, header_h: headerH, gutter, target_row_h: targetRowH, max_long_edge: maxLong, crop_padding_pct: 0 },
  };
}

export function groupFor(imageId) {
  if (/^FRG_/.test(imageId)) return 'Home';
  if (['BRD_04', 'BSC_04', 'FRZ_04'].includes(imageId)) return 'Close-up';
  return 'Wide-dense';
}

/** Cleaned / v2.7-overlay GT builder shared by E15 & E16a scorer. */
export function buildGt() {
  const MS = path.join(WT, 'golden/meal/Meal_03_compare/model_selection_v26');
  const manifest = loadManifest();
  const flags = JSON.parse(fs.readFileSync(path.join(MS, 'audit_v26_ceiling/unidentifiable_gt.json'), 'utf8'));
  const flaggedSet = new Set(flags.flagged.map((f) => `${f.image_id}|${f.item_no}`));
  const exactDoc = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/aliases_all26_fixed.json'), 'utf8'));
  const strictDoc = JSON.parse(fs.readFileSync(path.join(MS, 'path_to_90/product_type_aliases_strict.json'), 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(path.join(MS, 'path_to_90/gt_corrections_v27.json'), 'utf8'));

  const exactByKey = new Map(exactDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, [...a.aliases]]));
  const typeByKey = new Map(strictDoc.items.map((a) => [`${a.image_id}|${a.item_no}`, { type: a.product_type, aliases: [...a.type_aliases] }]));
  const corrections = new Map(overlay.gt_label_corrections.map((c) => [`${c.image_id}|${c.item_no}`, c]));
  const aliasAdds = new Map();
  for (const a of overlay.exact_sku_alias_additions || []) {
    const k = `${a.image_id}|${a.item_no}`;
    aliasAdds.set(k, [...(aliasAdds.get(k) || []), ...(a.add_aliases || [])]);
  }
  const strictTypes = new Map(strictDoc.items.map((a) => [a.product_type, a.type_aliases]));
  // explicit v2.7 type overrides for corrected rows whose category changed
  const overlayTypeForCorrection = (c) => {
    const s = c.suggested_label.toLowerCase();
    if (/chinese .*jar|chinese .*paste|chinese sauce/.test(s)) return { type: 'condiment / spread jar', aliases: strictTypes.get('condiment / spread jar') };
    if (/franchard|pate de foie|pâté/.test(s)) return {
      type: 'tinned pâté (overlay)',
      aliases: ['tinned pate', 'pate de foie', 'pate de foie de volaille', 'franchard pate', 'franchard', 'pate tin', 'pate tins', 'savory tin', 'tinned meat', 'pate'],
    };
    return null;
  };
  const correctionExactAliases = (c) => {
    const label = c.suggested_label;
    const stripped = label.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    const out = [label, stripped];
    const low = label.toLowerCase();
    if (/magnum/.test(low)) out.push('magnum', 'magnum mini', 'magnum chocolate ice cream bars', 'magnum ice cream bars');
    if (/extreme/.test(low)) out.push('extreme vanille praline', 'extrême vanille praliné', 'extreme', 'extreme vanille');
    if (/snickers/.test(low)) out.push('snickers', 'snickers ice cream', 'snickers ice cream bars');
    if (/franchard/.test(low)) out.push('franchard', 'franchard pate', 'pate de foie de volaille', 'pate de foie');
    if (/lulu/.test(low)) out.push('lu lulu', 'lulu', 'lulu ourson', 'lu lulu ourson', 'ourson');
    if (/boulangere bio complete/.test(norm(low))) out.push('la boulangere bio complete', 'boulangere bio complete', 'la boulangere bio', 'boulangere bio complete sans sucres ajoutes');
    if (/chinese/.test(low)) {
      if (/chilli|chili|sauce|paste/.test(low)) {
        out.push('chinese sauce jar', 'chinese chilli sauce jar', 'chinese chili sauce jar', 'chinese sauce', 'chinese paste jar', 'chinese cooking paste jar', 'chinese cooking paste', 'chinese sauce/paste jar', 'chinese dark cooking paste jar', 'chinese jar with red and yellow checkered lid', 'chinese jar with checkered lid', 'chinese paste jar with red lid', 'chinese sauce jar with red lid', 'chinese chilli sauce/paste jar', 'chinese cooking paste jar with red lid');
      }
    }
    return [...new Set(out.filter(Boolean))];
  };

  const gtRows = [];
  for (const im of manifest.images) {
    for (const it of im.items) {
      const key = `${im.image_id}|${it.item_no}`;
      const base = {
        key, image_id: im.image_id, item_no: it.item_no, food_name: it.food_name,
        box_2d: it.box_2d, group: groupFor(im.image_id),
        environment: im.environment, density_class: im.density_class,
        cleaned: !flaggedSet.has(key),
        food_category: 'Supermarket' === (String(im.environment || '').startsWith('supermarket') ? 'Supermarket' : 'Home'),
        exact: exactByKey.get(key) || [], type: typeByKey.get(key)?.aliases || [], type_name: typeByKey.get(key)?.type || null,
      };
      // v2.6 cleaned aliases (+ v2.7 alias additions as a separate field)
      const exactV27 = [...base.exact, ...(aliasAdds.get(key) || [])];
      let typeV27 = { ...base, type: [...base.type] };
      let nameV27 = base.food_name;
      if (corrections.has(key)) {
        const c = corrections.get(key);
        nameV27 = c.suggested_label;
        const corrExact = correctionExactAliases(c);
        const corrType = overlayTypeForCorrection(c);
        gtRows.push({
          ...base,
          v27: {
            food_name: nameV27, exact: corrExact,
            type: corrType ? corrType.aliases : base.type,
            type_name: corrType ? corrType.type : base.type_name,
            corrected: true,
          },
        });
      } else {
        gtRows.push({
          ...base,
          v27: { food_name: nameV27, exact: exactV27, type: [...base.type], type_name: base.type_name, corrected: false },
        });
      }
    }
  }
  return { gtRows, flaggedSet, manifest };
}
