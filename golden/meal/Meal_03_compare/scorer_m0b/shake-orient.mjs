// Shake-clip orientation check: is the 1280x720 shake clip rotated content,
// or just landscape container? Compare a shake frame against kf02 (jars @ t=6)
// under rotation hypotheses; compare with the working clip as sanity baseline.
import sharp from 'sharp';
import { spawnSync } from 'node:child_process';

spawnSync('ffmpeg', ['-v', 'error', '-ss', '6', '-i', '.cache/live-compare/live_food_shake_720p.mp4', '-frames:v', '1', '/tmp/opencode/sh_t06.png', '-y']);
spawnSync('ffmpeg', ['-v', 'error', '-ss', '6', '-i', '.cache/live-compare/live_food_720p.mp4', '-frames:v', '1', '/tmp/opencode/wk_t06.png', '-y']);

function mad(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return +(s / a.length).toFixed(1); }
async function g(file, rotate = 0) {
  let p = sharp(file);
  if (rotate) p = p.rotate(rotate);
  const { data } = await p.resize(90, 160, { fit: 'fill' }).greyscale().raw().toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.length);
}

const kf = await g('.cache/live-compare/keyframes/kf02_fridge_top_shelf_jars.jpg');
const shStraight = await g('/tmp/opencode/sh_t06.png');
const shCw = await g('/tmp/opencode/sh_t06.png', 90);
const shCcw = await g('/tmp/opencode/sh_t06.png', -90);
const wk = await g('/tmp/opencode/wk_t06.png');

console.log('shake@6s vs kf02 (jars): straight=' + mad(shStraight, kf) + ' cw90=' + mad(shCw, kf) + ' ccw90=' + mad(shCcw, kf));
console.log('working@6s vs kf02:      straight=' + mad(wk, kf));
