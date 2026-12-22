#!/usr/bin/env node
/**
 * Build labeled contact sheets (single image => unambiguous read) for
 * independent visual verification of keyframes and timeline frames,
 * plus a keyframe-vs-keyframe similarity matrix to detect duplicate scenes.
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const HERE = import.meta.dirname;
const ROOT = path.resolve(HERE, '../../../..');
const KF_DIR = path.join(ROOT, '.cache/live-compare/keyframes');
const TL_DIR = path.join(HERE, 'timeline_frames');

async function sheet(files, labels, out, cols) {
  const cw = 200, ch = 356, pad = 4, labelH = 22;
  const rows = Math.ceil(files.length / cols);
  const W = cols * (cw + pad) + pad;
  const H = rows * (ch + labelH + pad) + pad;
  const cells = [];
  for (let i = 0; i < files.length; i++) {
    const buf = await sharp(files[i]).resize(cw, ch, { fit: 'cover' }).jpeg({ quality: 88 }).toBuffer();
    const x = pad + (i % cols) * (cw + pad);
    const y = pad + Math.floor(i / cols) * (ch + labelH + pad);
    cells.push({ input: buf, left: x, top: y + labelH });
    const svg = Buffer.from(`<svg width="${cw}" height="${labelH}" xmlns="http://www.w3.org/2000/svg"><rect width="${cw}" height="${labelH}" fill="#111"/><text x="4" y="16" font-family="sans-serif" font-size="14" fill="#fff">${labels[i]}</text></svg>`);
    cells.push({ input: svg, left: x, top: y });
  }
  await sharp({ create: { width: W, height: H, channels: 3, background: '#000' } }).composite(cells).jpeg({ quality: 90 }).toFile(out);
  console.log('wrote', out, W + 'x' + H);
}

const kfManifest = JSON.parse(fs.readFileSync(path.join(KF_DIR, 'manifest.json'), 'utf8'));
await sheet(kfManifest.keyframes.map((k) => path.join(ROOT, '.cache/live-compare', k.file)), kfManifest.keyframes.map((k) => `${k.id} ${k.slug}`), path.join(HERE, 'sheet_keyframes.jpg'), 4);

const tl = fs.readdirSync(TL_DIR).filter((f) => f.endsWith('.jpg')).sort();
await sheet(tl.map((f) => path.join(TL_DIR, f)), tl.map((f) => f.replace('.jpg', '')), path.join(HERE, 'sheet_timeline.jpg'), 4);

// similarity matrix between keyframe files (mean abs diff at 90x160 gray)
const KW = 90, KH = 160;
async function gray(f) {
  const { data } = await sharp(f).resize(KW, KH, { fit: 'fill' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.length);
}
function mad(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return +(s / a.length).toFixed(1); }
const grays = [];
for (const k of kfManifest.keyframes) grays.push(await gray(path.join(ROOT, '.cache/live-compare', k.file)));
const matrix = [];
for (let i = 0; i < grays.length; i++) {
  const row = [];
  for (let j = 0; j < grays.length; j++) row.push(i === j ? 0 : mad(grays[i], grays[j]));
  matrix.push(row);
}
console.log('\nKeyframe MAD matrix (lower = more similar):');
console.log('      ' + kfManifest.keyframes.map((k) => k.id.padStart(6)).join(''));
for (let i = 0; i < matrix.length; i++) console.log(kfManifest.keyframes[i].id + ' ' + matrix[i].map((v) => String(v).padStart(6)).join(''));
fs.writeFileSync(path.join(HERE, 'keyframe-matrix.json'), JSON.stringify(matrix));
