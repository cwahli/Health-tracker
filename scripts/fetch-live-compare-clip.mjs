#!/usr/bin/env node
/**
 * Contract #934 / M0b #936 — fetch and prepare the owner's live_food.mp4 clip.
 *
 * Master stays in Google Drive folder "Live food camera". The raw ~166 MB file
 * is downloaded into gitignored `.cache/live-compare/`, inspected with ffprobe,
 * transcoded to lean working assets, and then DELETED from local disk once the
 * derived assets verify (unless --keep-raw is passed). Never commit videos.
 *
 * Outputs (all inside .cache/live-compare/, gitignored):
 *   - live_food_720p.mp4       720p long edge (1280px), 30 fps H.264 (~8-15 MB)
 *   - live_food_shake_720p.mp4 synthetic unstabilised jitter/tilt stress variant
 *   - keyframes/kfNN_*.jpg     8-12 sharp keyframes at 1280px
 *   - keyframes/manifest.json  timestamps, sections, empty/revisit flags
 *   - live_food_16k.wav        16 kHz mono PCM for M1 deterministic voice replay
 *   - manifest.json            source/derived metadata + verification results
 *
 * Usage:
 *   node scripts/fetch-live-compare-clip.mjs
 *   node scripts/fetch-live-compare-clip.mjs --skip-download --keep-raw
 *   node scripts/fetch-live-compare-clip.mjs --fake-y4m   # optional trimmed 480p y4m for Chromium fake capture
 *
 * Requires Google Drive credentials via scripts/lib/google-store.mjs (host
 * common.env / process env) and ffmpeg + ffprobe on PATH.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  loadHostEnv,
  identityFromEnv,
  accessToken,
  googleReady,
  folderFor,
  listFolder,
  downloadFile,
  redact,
  SCOPES,
} from './lib/google-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_FOLDER = '1bKYPkLNrbMop3eIB8-HWu0LNf9G8yGAy';
const SOURCE_NAME = 'live_food.mp4';
const CACHE_REL = '.cache/live-compare';

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq >= 0 ? hit.slice(eq + 1) : true;
}

const FOLDER = String(arg('folder', DEFAULT_FOLDER));
const OUT_DIR = path.resolve(ROOT, String(arg('out', CACHE_REL)));
const SKIP_DOWNLOAD = Boolean(arg('skip-download', false));
const KEEP_RAW = Boolean(arg('keep-raw', false));
const FAKE_Y4M = Boolean(arg('fake-y4m', false));
const RAW = path.join(OUT_DIR, SOURCE_NAME);

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.error) throw new Error(`${cmd} failed to spawn: ${r.error.message}`);
  if (r.status !== 0) {
    throw new Error(`${cmd} exited ${r.status}: ${String(r.stderr || r.stdout || '').slice(0, 500)}`);
  }
  return r.stdout || '';
}

function probe(file) {
  const out = run('ffprobe', [
    '-v', 'error', '-show_entries',
    'format=duration,size,bit_rate:stream=index,codec_name,codec_type,width,height,r_frame_rate,avg_frame_rate,nb_frames,bit_rate,sample_rate,channels',
    '-of', 'json', file,
  ]);
  const data = JSON.parse(out);
  const v = (data.streams || []).find((s) => s.codec_type === 'video') || {};
  const a = (data.streams || []).find((s) => s.codec_type === 'audio') || {};
  return {
    durationSec: Number(data.format?.duration || 0),
    sizeBytes: Number(data.format?.size || 0),
    bitRate: Number(data.format?.bit_rate || 0),
    video: {
      codec: v.codec_name || '',
      width: Number(v.width || 0),
      height: Number(v.height || 0),
      fps: v.r_frame_rate || v.avg_frame_rate || '',
      frames: Number(v.nb_frames || 0),
    },
    audio: a.codec_name ? {
      codec: a.codec_name,
      sampleRate: Number(a.sample_rate || 0),
      channels: Number(a.channels || 0),
    } : null,
  };
}

function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

async function downloadRaw() {
  const { env } = loadHostEnv('probe');
  const ready = googleReady(env);
  if (!ready.ready) throw new Error(`Google Drive not ready: ${redact(ready.reason || 'missing credential')}`);
  const who = identityFromEnv(env);
  const tok = await accessToken(who, { scopes: Object.values(SCOPES) });
  if (!tok.ok) throw new Error(`Google token grant failed: ${redact(tok.error || '')}`);

  // Prefer an explicit folder argument; if it is the configured health folder,
  // resolve through folderFor; otherwise list the owner-provided folder directly.
  const folder = FOLDER || folderFor(ready, 'health-tracker');
  const listed = await listFolder(folder, tok.token, { pageSize: 100, fields: 'files(id,name,mimeType,size,modifiedTime)' });
  if (!listed.ok) throw new Error(`Drive list failed (${listed.status || ''}): ${redact(listed.error || '')}`);
  const files = listed.json.files || [];
  const hit = files.find((f) => f.name === SOURCE_NAME) || files.find((f) => /\.mp4$/i.test(f.name));
  if (!hit) throw new Error(`No .mp4 found in Drive folder ${folder} (visible: ${files.map((f) => f.name).join(', ') || 'none'})`);

  console.log(`[fetch] downloading ${hit.name} (${Number(hit.size || 0).toLocaleString()} bytes) from Drive folder ${folder.slice(0, 8)}…`);
  const res = await downloadFile(hit.id, tok.token);
  if (!res.ok) throw new Error(`Drive download failed (${res.status}): ${redact(res.error || '')}`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(RAW, res.bytes);
  console.log(`[fetch] wrote ${RAW} (${res.bytes.length.toLocaleString()} bytes)`);
  return { id: hit.id, name: hit.name, size: Number(hit.size || res.bytes.length), modifiedTime: hit.modifiedTime || '' };
}

/** Laplacian variance of one exact frame (sharpness metadata for the manifest). */
async function sharpnessAt(raw, sec, probeW = 320) {
  const h = Math.max(2, Math.round((probeW * 16) / 9 / 2) * 2);
  const buf = spawnSync('ffmpeg', [
    '-v', 'error', '-ss', String(sec), '-i', raw, '-frames:v', '1',
    '-vf', `scale=${probeW}:${h},format=gray`, '-f', 'rawvideo', '-',
  ], { maxBuffer: 16 * 1024 * 1024 });
  if (buf.status !== 0) throw new Error(`sharpness decode failed: ${String(buf.stderr || '').slice(0, 300)}`);
  const data = buf.stdout;
  let lapSum = 0;
  let lapSq = 0;
  const n = (probeW - 2) * (h - 2);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < probeW - 1; x++) {
      const i = y * probeW + x;
      const L = 4 * data[i] - data[i - probeW] - data[i + probeW] - data[i - 1] - data[i + 1];
      lapSum += L;
      lapSq += L * L;
    }
  }
  const mean = lapSum / n;
  return Math.round((lapSq / n - mean * mean) * 100) / 100;
}

// Keyframes curated from the owner clip's section survey (see report):
// distinct food sections, empty areas (side panel / empty drawer), and a
// revisited section (same fridge top shelf as kf02 at 64.8s).
const KEYFRAME_SPECS = [
  { id: 'kf01', slug: 'fridge_door_packs', label: 'Fridge door packs (olives/cheese)', section: 'fridge_door_packs', at: 3.0, empty: false },
  { id: 'kf02', slug: 'fridge_top_shelf_jars', label: 'Fridge top shelf jars, sauces & bottles', section: 'fridge_top_shelf', at: 6.0, empty: false },
  { id: 'kf03', slug: 'fridge_bun_containers', label: 'Black bun, cake box & yellow containers', section: 'fridge_bun_containers', at: 9.8, empty: false },
  { id: 'kf04', slug: 'fridge_cans_top', label: 'Red & blue cans on top shelf', section: 'fridge_cans', at: 10.9, empty: false },
  { id: 'kf05', slug: 'freezer_fish_packs', label: 'Freezer drawer frozen fish/chicken packs', section: 'freezer_fish', at: 22.4, empty: false },
  { id: 'kf06', slug: 'freezer_red_bag', label: 'Freezer red mixed-veg bag (Full Open Box)', section: 'freezer_red_bag', at: 29.3, empty: false },
  { id: 'kf07', slug: 'freezer_white_lid', label: 'Freezer white lid / near-empty drawer front', section: 'freezer_white_lid', at: 37.0, empty: false, nearEmpty: true },
  { id: 'kf08', slug: 'freezer_green_packs', label: 'Freezer green frozen vegetable packs', section: 'freezer_green', at: 40.4, empty: false },
  { id: 'kf09', slug: 'freezer_shrimp_meat', label: 'Freezer shrimp & meat packs', section: 'freezer_shrimp_meat', at: 46.4, empty: false },
  { id: 'kf10', slug: 'empty_fridge_panel', label: 'Empty fridge side panel (no food)', section: 'empty_panel', at: 53.2, empty: true },
  { id: 'kf11', slug: 'empty_fresh_zone_drawer', label: 'Empty fridge door bin (no food)', section: 'empty_fresh_zone', at: 57.2, empty: true },
  { id: 'kf12', slug: 'fridge_top_shelf_revisit', label: 'Fridge top shelf revisited (same scene as kf02)', section: 'fridge_top_shelf', at: 64.8, empty: false, revisitOf: 'kf02' },
];

// Timeline ground truth for the M0b bench (seconds): which keyframe section the
// camera is pointing at, empty spans, unscanned spans and the revisit.
export const TIMELINE_SPEC = [
  // Scanned food sections (ground truth from the clip contact-sheet survey).
  // `allowed` lists every extracted keyframe whose scanned scene is visibly
  // present in that span (continuous pans overlap adjacent keyframes; kf02 and
  // kf12 are the same top shelf revisited, kf03/kf04 overlap on the bun/cans
  // shelf, kf08/kf09/kf07 share the freezer drawer).
  { start: 1.6, end: 3.4, section: 'fridge_door_packs', keyframe: 'kf01', allowed: ['kf01'] },
  { start: 4.8, end: 8.2, section: 'fridge_top_shelf', keyframe: 'kf02', allowed: ['kf02', 'kf12'] },
  { start: 8.8, end: 10.4, section: 'fridge_bun_containers', keyframe: 'kf03', allowed: ['kf03'] },
  { start: 10.6, end: 12.0, section: 'fridge_cans', keyframe: 'kf04', allowed: ['kf04', 'kf03'] },
  { start: 12.2, end: 13.0, section: 'fridge_bun_containers', keyframe: 'kf03', allowed: ['kf03', 'kf04'], revisit: true },
  { start: 13.2, end: 15.0, section: 'fridge_top_shelf', keyframe: 'kf02', allowed: ['kf02', 'kf12'], revisit: true },
  { start: 21.2, end: 25.2, section: 'freezer_fish', keyframe: 'kf05', allowed: ['kf05'] },
  { start: 29.0, end: 31.8, section: 'freezer_red_bag', keyframe: 'kf06', allowed: ['kf06'] },
  { start: 34.0, end: 36.0, section: 'freezer_red_bag', keyframe: 'kf06', allowed: ['kf06'], revisit: true },
  { start: 36.8, end: 38.2, section: 'freezer_white_lid', keyframe: 'kf07', allowed: ['kf07'] },
  { start: 39.2, end: 43.0, section: 'freezer_green', keyframe: 'kf08', allowed: ['kf08', 'kf09', 'kf07'] },
  { start: 44.6, end: 51.4, section: 'freezer_shrimp_meat', keyframe: 'kf09', allowed: ['kf09', 'kf07', 'kf08'] },
  // Empty spans (no food; tracker must not draw ghost overlays).
  { start: 52.3, end: 53.3, section: 'empty_panel', keyframe: 'kf10', allowed: [], empty: true },
  { start: 57.05, end: 57.55, section: 'empty_door_bin', keyframe: 'kf11', allowed: [], empty: true },
  // Unscanned section (door bottles) between 58.0 and 60.8 has no ground-truth keyframe.
  // Revisit pass at the end of the clip (63.8-64.1 is an uncounted transition).
  { start: 60.8, end: 63.8, section: 'fridge_door_packs', keyframe: 'kf01', allowed: ['kf01'], revisit: true },
  { start: 64.1, end: 66.4, section: 'fridge_top_shelf', keyframe: 'kf02', allowed: ['kf02', 'kf12'], revisit: true },
];

function buildVideo(raw, out720) {
  fs.mkdirSync(path.dirname(out720), { recursive: true });
  // 1280px long edge, 30fps, H.264; CRF 29 keeps this ~10s-of-mb for the 66s clip.
  run('ffmpeg', [
    '-v', 'error', '-y', '-i', raw,
    '-vf', "scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))',fps=30",
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '29', '-maxrate', '1800k', '-bufsize', '3600k',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', out720,
  ]);
}

function buildShakeVideo(raw, outShake) {
  // Mild deterministic handheld jitter + tilt. Scale slightly up first so the
  // moving crop/rotation never exposes black borders; output stays 1280x720.
  const jitterX = "34*sin(2*PI*t*2.7)+16*sin(2*PI*t*6.1+0.7)";
  const jitterY = "22*sin(2*PI*t*3.4+1.1)+11*sin(2*PI*t*7.9)";
  const tilt = "0.022*sin(2*PI*t*1.35)+0.009*sin(2*PI*t*4.6)";
  const filter = [
    'fps=30',
    'scale=1440:810',
    `rotate='${tilt}':ow=iw:oh=ih:bilinear=1:fillcolor=black`,
    `crop=1280:720:x='(in_w-out_w)/2+${jitterX}':y='(in_h-out_h)/2+${jitterY}'`,
    'scale=1280:720',
  ].join(',');
  run('ffmpeg', [
    '-v', 'error', '-y', '-i', raw,
    '-vf', filter,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '30', '-maxrate', '2000k', '-bufsize', '4000k',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', outShake,
  ]);
}

async function extractKeyframes(raw) {
  const dir = path.join(OUT_DIR, 'keyframes');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const out = [];
  for (const spec of KEYFRAME_SPECS) {
    const t = spec.at;
    const sharpVar = await sharpnessAt(raw, t);
    const file = `${spec.id}_${spec.slug}.jpg`;
    const abs = path.join(dir, file);
    run('ffmpeg', [
      '-v', 'error', '-y', '-ss', String(t), '-i', raw,
      '-frames:v', '1', '-vf', "scale='if(gt(iw,ih),1280,-2)':'if(gt(iw,ih),-2,1280)'",
      '-q:v', '2', abs,
    ]);
    const meta = await sharp(abs).metadata();
    out.push({
      id: spec.id,
      slug: spec.slug,
      label: spec.label,
      section: spec.section,
      file: `keyframes/${file}`,
      timestampSec: t,
      width: meta.width || 0,
      height: meta.height || 0,
      sharpnessLaplacianVar: sharpVar,
      empty: Boolean(spec.empty),
      nearEmpty: Boolean(spec.nearEmpty),
      revisitOf: spec.revisitOf || null,
    });
  }
  return out;
}

function buildAudio(raw, outWav) {
  run('ffmpeg', [
    '-v', 'error', '-y', '-i', raw, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outWav,
  ]);
}

function buildFakeY4m(out720, outY4m) {
  // Chromium --use-file-for-fake-video-capture wants y4m. Keep it tiny and
  // short: 480px long edge, 10s, 15fps (~25MB) — enough for E2E and removed by callers.
  run('ffmpeg', [
    '-v', 'error', '-y', '-i', out720, '-t', '10',
    '-vf', 'scale=480:-2,fps=15', '-pix_fmt', 'yuv420p', '-f', 'yuv4mpegpipe', outY4m,
  ]);
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  const hasFfprobe = spawnSync('ffprobe', ['-version'], { encoding: 'utf8' });
  if (hasFfmpeg.status !== 0 || hasFfprobe.status !== 0) {
    throw new Error('ffmpeg/ffprobe are required on PATH to prepare the live_food.mp4 working assets');
  }

  let source = { id: '', name: SOURCE_NAME, size: 0, modifiedTime: '', downloaded: false };
  if (!SKIP_DOWNLOAD || !fs.existsSync(RAW)) {
    source = { ...(await downloadRaw()), downloaded: true };
  } else {
    console.log(`[fetch] using existing ${RAW} (--skip-download)`);
    // Keep the Drive metadata recorded by the original download so a resumed
    // run does not blank source.fileId / modifiedTime in the manifest.
    const prevManifestPath = path.join(OUT_DIR, 'manifest.json');
    if (fs.existsSync(prevManifestPath)) {
      try {
        const prev = JSON.parse(fs.readFileSync(prevManifestPath, 'utf8')).source || {};
        source = {
          id: prev.fileId || '',
          name: prev.name || SOURCE_NAME,
          size: prev.sizeBytes || 0,
          modifiedTime: prev.modifiedTime || '',
          downloaded: true,
        };
      } catch {
        // fall through with the empty baseline
      }
    }
  }

  const rawProbe = probe(RAW);
  const rawSha = sha256File(RAW);
  console.log(`[fetch] raw: ${rawProbe.video.width}x${rawProbe.video.height} ${rawProbe.video.fps}fps ${rawProbe.durationSec.toFixed(2)}s ${(rawProbe.sizeBytes / 1e6).toFixed(1)}MB sha256=${rawSha.slice(0, 12)}…`);

  const out720 = path.join(OUT_DIR, 'live_food_720p.mp4');
  const outShake = path.join(OUT_DIR, 'live_food_shake_720p.mp4');
  const outWav = path.join(OUT_DIR, 'live_food_16k.wav');

  console.log('[fetch] transcoding 720p/30fps working clip…');
  buildVideo(RAW, out720);
  console.log('[fetch] rendering synthetic jitter/tilt shake stress clip…');
  buildShakeVideo(RAW, outShake);
  console.log('[fetch] extracting 16 kHz mono audio track…');
  buildAudio(RAW, outWav);
  console.log('[fetch] selecting sharp keyframes…');
  const keyframes = await extractKeyframes(RAW);

  const p720 = probe(out720);
  const pShake = probe(outShake);
  const pWav = probe(outWav);
  const size720 = fs.statSync(out720).size;
  const sizeShake = fs.statSync(outShake).size;
  const sizeWav = fs.statSync(outWav).size;

  const checks = {
    clip720pLongEdge: Math.max(p720.video.width, p720.video.height) === 1280,
    clip720pFpsNear30: Math.abs(Number(String(p720.video.fps).split('/')[0]) / Math.max(1, Number(String(p720.video.fps).split('/')[1] || 1)) - 30) < 1 || p720.video.fps === '30/1' || p720.video.fps === '30/1',
    clip720pSizeInRange: size720 >= 5 * 1024 * 1024 && size720 <= 20 * 1024 * 1024,
    shakeLongEdge: Math.max(pShake.video.width, pShake.video.height) === 1280,
    shakeDurationMatches: Math.abs(pShake.durationSec - rawProbe.durationSec) < 1.0,
    wav16kMono: pWav.audio?.sampleRate === 16000 && pWav.audio?.channels === 1,
    keyframes8to12: keyframes.length >= 8 && keyframes.length <= 12,
    keyframesHaveEmpty: keyframes.some((k) => k.empty),
    keyframesHaveRevisit: keyframes.some((k) => k.revisitOf),
    keyframesAll1280: keyframes.every((k) => Math.max(k.width, k.height) === 1280),
  };
  const failedChecks = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  if (failedChecks.length) throw new Error(`derived asset verification failed: ${failedChecks.join(', ')}`);

  let fakeY4m = null;
  if (FAKE_Y4M) {
    const outY4m = path.join(OUT_DIR, 'live_food_fake_480p_10s.y4m');
    buildFakeY4m(out720, outY4m);
    fakeY4m = { file: path.relative(ROOT, outY4m), bytes: fs.statSync(outY4m).size };
  }

  // Derived assets verified — delete the 166 MB raw master from local disk.
  let rawDeleted = false;
  if (!KEEP_RAW) {
    fs.rmSync(RAW, { force: true });
    rawDeleted = true;
    console.log('[fetch] deleted local raw master (master remains in Google Drive)');
  } else {
    console.log('[fetch] --keep-raw: keeping raw master locally');
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    contract: '#934',
    card: '#936',
    source: {
      driveFolderId: FOLDER,
      fileId: source.id,
      name: source.name,
      sizeBytes: rawProbe.sizeBytes,
      modifiedTime: source.modifiedTime,
      sha256: rawSha,
      probe: rawProbe,
      rawDeleted,
      note: 'Master remains in Google Drive folder "Live food camera"; no video is committed to git.',
    },
    outputs: {
      working: { file: path.relative(ROOT, out720), bytes: size720, probe: p720 },
      shake: {
        file: path.relative(ROOT, outShake),
        bytes: sizeShake,
        probe: pShake,
        jitterSpec: { x: '34*sin(2*PI*t*2.7)+16*sin(2*PI*t*6.1+0.7)', y: '22*sin(2*PI*t*3.4+1.1)+11*sin(2*PI*t*7.9)', tilt: '0.022*sin(2*PI*t*1.35)+0.009*sin(2*PI*t*4.6)' },
      },
      audio: { file: path.relative(ROOT, outWav), bytes: sizeWav, probe: pWav },
      keyframesDir: path.relative(ROOT, path.join(OUT_DIR, 'keyframes')),
      fakeY4m,
    },
    checks,
    timeline: TIMELINE_SPEC,
    keyframes,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'keyframes', 'manifest.json'), JSON.stringify({ contract: '#934', card: '#936', keyframes }, null, 2));
  console.log(`[fetch] OK: 720p=${(size720 / 1e6).toFixed(1)}MB shake=${(sizeShake / 1e6).toFixed(1)}MB wav=${(sizeWav / 1e6).toFixed(2)}MB keyframes=${keyframes.length} rawDeleted=${rawDeleted}`);
}

main().catch((err) => {
  console.error('[fetch] FAILED:', redact(err && err.stack ? err.stack : err));
  process.exit(1);
});
