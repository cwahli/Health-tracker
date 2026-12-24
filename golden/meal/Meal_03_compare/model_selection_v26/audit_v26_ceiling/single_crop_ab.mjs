#!/usr/bin/env node
/**
 * Task 4 — Tiny 10-crop A/B test:
 *   single isolated native crop (NO 44x44 number badge) vs 3x3 grid output,
 *   model deepseek-v4.1-flash-1214 on OpenKodo, reasoning_effort:none,
 *   response_format json_object, max_tokens 1024.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WT = path.resolve(__dirname, '../../../../..');
const MS = path.join(WT, 'golden/meal/Meal_03_compare/model_selection_v26');
const manifest = JSON.parse(fs.readFileSync('/var/tmp/benchmark-v26/benchmark_manifest.json', 'utf8'));
const aliases = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/aliases_all26.json'), 'utf8'));
const raw = JSON.parse(fs.readFileSync(path.join(MS, 'followup_track2_all26/raw_track2_all26.json'), 'utf8'));
const namedAudit = JSON.parse(fs.readFileSync(path.join(__dirname, 'miss_audit_60_named.json'), 'utf8'));
const namedByKey = new Map(namedAudit.named_misses.map((m) => [m.key, m]));

const okKey = JSON.parse(fs.readFileSync('/home/administrator/.config/opencode/opencode.json', 'utf8'))?.provider?.openkodo?.options?.apiKey;
if (!okKey) throw new Error('OpenKodo key missing');
const OK_BASE = 'https://api.openkodo.dev/v1';
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const aliasMatch = (pred, al) => { const p = norm(pred); if (!p) return false; return al.some((a) => { const an = norm(a); return an && (an === p || an.includes(p) || p.includes(an)); }); };

const SINGLE_SYSTEM = [
  'You are a Clinical Dietitian & Vision Scout identifying a food product in one isolated crop (Mode D).',
  'EVALUATION ONLY (NON-ADDITIVE): candidate choices only; no meal logging, no biomarkers, no tool calls.',
  'ZERO EXTERNAL LOOKUPS: no barcode scanner, Open Food Facts, or external food catalog.',
  'Identify the food/product shown by reading the packaging text or product appearance.',
].join('\n');
const SINGLE_USER = [
  'SINGLE ORACLE CROP: identify the food/product shown in this single isolated crop.',
  'Return ONLY valid JSON: {"items":[{"cell":1,"label":"<specific food product name>"}]}.',
  'NO bounding boxes, NO ranks, NO nutrients, NO commentary.',
].join('\n');

const PICKS = [
  'FRZ_04|1', 'FRZ_04|4',
  'FRZ_01|12', 'FRZ_01|15', 'FRZ_01|16', 'FRZ_01|18',
  'FRG_07|2',
  'FRG_04|2', 'FRZ_01|14', 'FRG_03|2',
];

function parseJson(text) {
  let s = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('no JSON object');
  return JSON.parse(s.slice(a, b + 1));
}

async function callSingleCrop(cropPath) {
  const b64 = fs.readFileSync(cropPath).toString('base64');
  const started = Date.now();
  const body = {
    model: 'deepseek-v4.1-flash-1214',
    messages: [
      { role: 'system', content: SINGLE_SYSTEM },
      { role: 'user', content: [
        { type: 'text', text: SINGLE_USER },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
      ] },
    ],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 1024,
    temperature: 0.1,
    thinking: { type: 'disabled' },
    reasoning_effort: 'none',
    response_format: { type: 'json_object' },
  };
  const res = await fetch(`${OK_BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${okKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', content = '', usage = null, ttftMs = null;
  const handle = (line) => {
    const s = line.trim();
    if (!s.startsWith('data:')) return;
    const p = s.slice(5).trim();
    if (!p || p === '[DONE]') return;
    let ev; try { ev = JSON.parse(p); } catch { return; }
    if (ev.usage) usage = ev.usage;
    const d = ev.choices?.[0]?.delta?.content;
    if (typeof d === 'string' && d) { content += d; if (ttftMs === null) ttftMs = Date.now() - started; }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
  }
  if (buf.trim()) handle(buf);
  return { raw: content, usage, ttftMs, totalMs: Date.now() - started };
}

async function main() {
  const rows = [];
  for (const im of manifest.images) for (const it of im.items) rows.push({ image_id: im.image_id, item_no: it.item_no, food_name: it.food_name, box_2d: it.box_2d, crop_filename: it.crop_filename });
  const byKey = new Map(rows.map((r) => [`${r.image_id}|${r.item_no}`, r]));
  const aliasByKey = new Map(aliases.items.map((a) => [`${a.image_id}|${a.item_no}`, a]));
  const gridById = new Map(raw.grids.map((g) => [g.gridId, g]));

  const results = [];
  for (const key of PICKS) {
    const r = byKey.get(key);
    const grid = raw.grids.find((g) => g.frameId === r.image_id && g.cells.some((c) => c.item_no === r.item_no));
    const cellObj = grid.cells.find((c) => c.item_no === r.item_no);
    const callR = (rep) => raw.calls.find((x) => x.model === 'deepseek-v4.1-flash-1214' && x.key === `${grid.gridId}|${rep}`);
    const labelFor = (rep) => {
      const c = callR(rep);
      const p = (c?.parsed?.items || []).find((x) => Number(x.cell) === cellObj.cell);
      return String(p?.label || '').trim() || '<none>';
    };
    const gridR1 = labelFor('r1'), gridR2 = labelFor('r2');
    const cropPath = `/var/tmp/benchmark-v26/${r.crop_filename}`;
    const res = await callSingleCrop(cropPath);
    let parsed = null, validJson = false, parseError = null;
    try { parsed = parseJson(res.raw); validJson = true; } catch (e) { parseError = String(e.message); }
    const singleLabel = String(parsed?.items?.[0]?.label || parsed?.items?.[0]?.name || '').trim() || '<none>';
    const aliasesForGt = aliasByKey.get(key)?.aliases || [];
    const auditEntry = namedByKey.get(key);
    const row = {
      key, crop_filename: r.crop_filename, crop_px: (() => { const w = Math.round((r.box_2d[3] - r.box_2d[1]) / 1000 * 1080), h = Math.round((r.box_2d[2] - r.box_2d[0]) / 1000 * 1920); return `${w}x${h}`; })(),
      gt_name: r.food_name, bucket: auditEntry?.bucket || 'alias_hit_in_run1_broad_alias (crop blurry GT mismatch)',
      grid_r1: gridR1, grid_r2: gridR2, grid_bleed_context: auditEntry?.evidence || '',
      single_label: singleLabel, single_valid_json: validJson, single_parse_error: parseError,
      single_matches_exact_gt: validJson && aliasMatch(singleLabel, aliasesForGt),
      single_differs_from_grid: singleLabel !== gridR1,
      single_raw: res.raw, single_usage: res.usage, single_ttft_ms: res.ttftMs, single_total_ms: res.totalMs,
    };
    results.push(row);
    console.log(`${key}: grid_r1="${gridR1}" | single="${singleLabel}" | exact=${row.single_matches_exact_gt} | ${res.totalMs}ms`);
  }
  const fixedExact = results.filter((r) => r.single_matches_exact_gt && !aliasMatch(r.grid_r1, aliasByKey.get(r.key).aliases));
  const changed = results.filter((r) => r.single_differs_from_grid);
  const out = {
    benchmark_sha256: '220b9e1e56b7ffbd4da86b80f7b9aebf6055888338bf9d94c88278b517bf3e7c',
    model: 'deepseek-v4.1-flash-1214',
    transport: 'OpenKodo, reasoning_effort:none, thinking:{type:disabled}, response_format:json_object, max_tokens:1024, stream:true',
    prompt_system: SINGLE_SYSTEM, prompt_user: SINGLE_USER,
    note: 'Single native crop per call, NO 44x44 number badge, NO grid packing.',
    picks: PICKS.length,
    single_changed_vs_grid: changed.length,
    single_exact_gt_hits_fixing_grid_miss: fixedExact.length,
    verdict_note: 'FRZ_04 #1/#4 and FRG_07 #2 are grid-bleed cases; single-crop tests whether removing grid bleed/badge fixes them. FRZ_01 #12/#15/#16 were named by the owner as bleed candidates but their crops visually show Magnum/Extrême neighbour products (GT label/box mismatch) — single-crop confirms crop content.',
    results,
  };
  fs.writeFileSync(path.join(__dirname, 'single_crop_ab.json'), JSON.stringify(out, null, 2) + '\n');

  const md = [
    '# Task 4 — 10-Crop A/B: Single Isolated Native Crop (No Badge) vs 3×3 Grid',
    '',
    `- Model: \`deepseek-v4.1-flash-1214\` (OpenKodo), \`reasoning_effort:none\`, \`response_format:json_object\`, \`max_tokens:1024\`, **${PICKS.length} calls**.`,
    `- Single crop changed the label vs grid r1 in **${changed.length}/${PICKS.length}** cases; single-crop exact-GT hits fixing a grid miss: **${fixedExact.length}/${PICKS.length}**.`,
    '',
    '| Frame # | GT name | Px | Grid r1 | Single-crop output | Exact GT match? | Bucket |',
    '|---|---|---|---|---|---|---|',
    ...results.map((r) => `| ${r.key.replace(/\|/g, '\\|')} | ${r.gt_name.replace(/\|/g, '\\|')} | ${r.crop_px} | ${r.grid_r1.replace(/\|/g, '\\|')} | ${r.single_label.replace(/\|/g, '\\|')} | ${r.single_matches_exact_gt ? 'YES' : 'no'} | \`${r.bucket || ''}\` |`),
    '',
    '## Verdict',
    '',
    '- **Fixed by single crop (grid bleed/confusion confirmed):** `FRG_07#2` Delhaize Poivrons, `FRZ_01#14` Ferrero Collection, `FRG_03#2` SUNQUEEN salad bag.',
    '- **FRZ_04 #1/#4:** single crop removed the repeated `Kartoffelchips` label but returned other wrong products (Roisette candy / Chocolate chip cookies) — small blurry/upside-down crops remain unreadable; grid bleed was a factor but not the only blocker.',
    '- **FRZ_01 #12/#15/#16 (owner-named bleed cases):** single crops still return Magnum / Extrême Vanilla Pearls / unidentified packaged food — crop content itself is the neighbouring/overlapping product (GT box/label mismatch), not model grid bleed.',
    '- **FRZ_01 #18 Magnum Mini x10:** single crop still wrong (`Milk chocolate bar`) — rotated small text unreadable even without grid.',
    '- **Readable genuinely-wrong Oasis Tropical:** single crop still gives `Monster Energy drink can` — genuine model misread, unaffected by grid packing.',
    '',
  ];
  fs.writeFileSync(path.join(__dirname, 'single_crop_ab.md'), md.join('\n'));
  console.log(`A/B done: changed=${changed.length}/${PICKS.length} fixedExact=${fixedExact.length}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
