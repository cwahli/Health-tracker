#!/usr/bin/env node
/**
 * Independent timeline verification for Contract #934 / M0b scorer.
 * Matches each extracted keyframe JPEG against sampled frames of the working
 * clip to independently confirm the manifest timeline/labels (which the builder
 * derived from a contact-sheet survey).
 *
 * Output: for each keyframe, best-match timestamp + margin, plus the scene
 * order implied by the pixels (not by the manifest).
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import sharp from 'sharp';

const ROOT = path.resolve(import.meta.dirname, '../../../..');
const CACHE = path.join(ROOT, '.cache/live-compare');
const CLIP = path.join(CACHE, 'live_food_720p.mp4');
const KW = 90, KH = 160;

function decodeAll() {
  const res = spawnSync('ffmpeg', ['-v', 'error', '-i', CLIP, '-vf', `fps=5,scale=${KW}:${KH}`, '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 30 });
  if (res.status !== 0) throw new Error(String(res.stderr).slice(0, 400));
  const size = KW * KH;
  const n = Math.floor(res.stdout.length / size);
  const frames = [];
  for (let i = 0; i < n; i++) frames.push(new Uint8Array(res.stdout.subarray(i * size, (i + 1) * size)));
  return frames;
}

async function grayOf(file) {
  const { data } = await sharp(file).resize(KW, KH, { fit: 'fill' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.length);
}

function mad(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

const frames = decodeAll();
const fps = 5;
const manifest = JSON.parse(fs.readFileSync(path.join(CACHE, 'keyframes/manifest.json'), 'utf8'));

const rows = [];
for (const k of manifest.keyframes) {
  const ref = await grayOf(path.join(CACHE, k.file));
  const dists = frames.map((f) => mad(ref, f));
  let best = 0;
  for (let i = 1; i < dists.length; i++) if (dists[i] < dists[best]) best = i;
  const sorted = [...dists].sort((a, b) => a - b);
  rows.push({
    id: k.id,
    slug: k.slug,
    manifestTs: k.timestampSec,
    bestMatchTs: +(best / fps).toFixed(1),
    bestMad: +dists[best].toFixed(1),
    secondMad: +sorted[1].toFixed(1),
    deltaSec: +(Math.abs(best / fps - k.timestampSec)).toFixed(1),
  });
}
console.log('| kf | slug | manifest t | best-match t | MAD best | 2nd MAD | Δt |');
console.log('|---|---|---|---|---|---|---|');
for (const r of rows) console.log(`| ${r.id} | ${r.slug} | ${r.manifestTs} | ${r.bestMatchTs} | ${r.bestMad} | ${r.secondMad} | ${r.deltaSec} |`);
fs.writeFileSync(path.join(import.meta.dirname, 'timeline-verify.json'), JSON.stringify(rows, null, 2));
