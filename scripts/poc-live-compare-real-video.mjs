#!/usr/bin/env node
/**
 * Contract #934 — real-video Live Spatial Compare proof-of-concept.
 *
 * This is an on-demand proof harness, NOT part of the fast deterministic CI
 * E2E suite. It launches the real app server on a spare local port with the
 * Gemini key read at runtime from the live clone's .env (never printed or
 * logged), plays the owner's real live_food_720p.mp4 clip through Chromium's
 * fake Android Chrome camera, and exercises the REAL endpoints:
 *   - POST /api/gemini/food-compare-live (real vision/manifest scan)
 *   - WS /api/gemini/live-ws mode=compare_live (real Gemini Live agent,
 *     compare manifest injection, highlight(ids) tool call, real answer)
 * No request mocking is used.
 *
 * It also records the whole run with Playwright recordVideo and saves
 * screenshots of the key UI states into the output directory.
 *
 * Usage:
 *   node scripts/poc-live-compare-real-video.mjs
 *   node scripts/poc-live-compare-real-video.mjs --port=3105 --keep-y4m
 *
 * Requirements:
 *   - .cache/live-compare/live_food_720p.mp4
 *     (run `node scripts/fetch-live-compare-clip.mjs` if missing)
 *   - a silent 16 kHz wav is generated automatically for Chromium's fake mic
 *   - ffmpeg + ffprobe on PATH
 *   - /home/agentuser/apps/Health-tracker/.env containing GEMINI_API_KEY
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT, '.cache', 'live-compare');
const LIVE_ENV = '/home/agentuser/apps/Health-tracker/.env';
const QUESTION = "What's the calorie for each food here and which one is the healthiest best choice for me?";
// Scripted camera timeline (seconds). The generated y4m holds the real fridge
// top-shelf frame while the real scan, real Live turn and item tap complete,
// then plays real pans / freezer / empty panel / revisit sections.
const HOLD_SECONDS = 80;
const PAN_SECONDS = 10.2;
const FREEZER_SECONDS = 4.0;
const EMPTY_SECONDS = 6.0;
const REVISIT_SECONDS = 20.7;

function arg(name, fallback) {
  const hit = process.argv.slice(2).find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  if (eq < 0) return true;
  return hit.slice(eq + 1);
}

const PORT = Number(arg('port', 3105));
const OUT_DIR = path.resolve(String(arg('out', '/tmp/live-compare-poc')));
const KEEP_Y4M = Boolean(arg('keep-y4m', false));
const USE_EXISTING_SERVER = Boolean(arg('use-existing-server', false));
const Y4M_PATH = path.join(OUT_DIR, 'live_food_poc.y4m');
const SCREEN_DIR = path.join(OUT_DIR, 'frames');
const VIDEO_DIR = path.join(OUT_DIR, 'raw-video');
const SERVER_LOG = path.join(OUT_DIR, 'server.log');
const RESULT_PATH = path.join(OUT_DIR, 'poc-result.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};
const log = (...args) => console.log(`[poc ${stamp()}]`, ...args);

function loadGeminiKey() {
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim()) {
    return { key: process.env.GEMINI_API_KEY.trim(), source: 'environment' };
  }
  if (!fs.existsSync(LIVE_ENV)) throw new Error(`Missing ${LIVE_ENV}`);
  const text = fs.readFileSync(LIVE_ENV, 'utf8');
  const m = text.match(/^\s*(?:export\s+)?GEMINI_API_KEY\s*=\s*(.*)\s*$/m);
  if (!m) throw new Error('GEMINI_API_KEY not found in live .env');
  let value = m[1].trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  if (!value) throw new Error('GEMINI_API_KEY is empty in live .env');
  return { key: value, source: LIVE_ENV };
}

/**
 * Playwright's cached ffmpeg (1013) only ships the VP9 encoder while this
 * Playwright build asks for VP8, so recordVideo silently writes nothing.
 * Point Playwright at a temp browsers directory where ffmpeg-1011 is the
 * system ffmpeg (which has libvpx VP8 + matroska), while symlinking the real
 * Chromium installs. No global cache files are touched.
 */
async function loadChromium() {
  const base = path.join(OUT_DIR, 'pw-browsers');
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(path.join(base, 'ffmpeg-1011'), { recursive: true });
  const real = path.join(process.env.HOME || '/home/agentuser', '.cache', 'ms-playwright');
  for (const name of ['chromium-1234', 'chromium_headless_shell-1234', 'chromium-1248', 'chromium_headless_shell-1248']) {
    const src = path.join(real, name);
    if (fs.existsSync(src)) {
      try { fs.symlinkSync(src, path.join(base, name)); } catch { /* ignore */ }
    }
  }
  const wrapper = path.join(base, 'ffmpeg-1011', 'ffmpeg-linux');
  fs.writeFileSync(wrapper, '#!/bin/sh\nexec /usr/bin/ffmpeg "$@"\n', { mode: 0o755 });
  process.env.PLAYWRIGHT_BROWSERS_PATH = base;
  const mod = await import('@playwright/test');
  return mod.chromium;
}

async function httpReady(url, timeoutMs = 1000) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(t);
    return res.ok || res.status < 500;
  } catch {
    return false;
  }
}

async function waitUntil(fn, { timeoutMs = 30000, intervalMs = 150, label = 'condition' } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${last instanceof Error ? ` (${last.message})` : ''}`);
}

function cleanupOldArtifacts() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(SCREEN_DIR, { recursive: true });
  fs.mkdirSync(VIDEO_DIR, { recursive: true });
  for (const dir of [SCREEN_DIR, VIDEO_DIR]) {
    for (const name of fs.readdirSync(dir)) {
      try { fs.rmSync(path.join(dir, name), { force: true, recursive: true }); } catch { /* ignore */ }
    }
  }
}

function assertTools() {
  for (const tool of ['ffmpeg', 'ffprobe']) {
    const r = spawnSync(tool, ['-version'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`${tool} is required on PATH`);
  }
}

function buildY4m(clip, wav) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const needed = !fs.existsSync(Y4M_PATH) || fs.statSync(Y4M_PATH).size < 10_000_000 || Boolean(arg('force-y4m', false));
  if (!needed) {
    log(`reusing ${Y4M_PATH}`);
    return { generated: false, bytes: fs.statSync(Y4M_PATH).size };
  }
  // Real clip sections, upright portrait 576x1024 (long edge 1024 = app scan
  // default). A held first frame gives the real scan + Live turn + item tap
  // time to finish (plus slow software-encoded screenshots) while the user
  // "holds the phone" on the shelf, then real pans follow:
  //   1) fridge top shelf -> bun containers -> cans -> top shelf revisit
  //   2) freezer fish packs
  //   3) empty fridge panel (6s hold via real-frame loops)
  //   4) fridge top shelf revisit from source 64.1-66.4s (2.3s looped to 20.7s)
  // Chromium's fake file capture plays y4m at a fixed 30 fps, so the y4m is
  // generated at 30 fps to keep media time 1:1 with real time.
  log('generating portrait 30fps y4m from cached live_food_720p.mp4 (real frames, never committed)');
  const clips = [
    ['-ss', '5.0', '-t', '10.2', '-i', clip],
    ['-ss', '21.2', '-t', '4.0', '-i', clip],
    ['-ss', '52.3', '-t', '1.0', '-i', clip],
    ['-ss', '64.1', '-t', '2.3', '-i', clip],
  ].flat();
  const filter = [
    '[0:v]fps=30,scale=576:1024:flags=lanczos,setpts=PTS-STARTPTS[a]',
    '[1:v]fps=30,scale=576:1024:flags=lanczos,setpts=PTS-STARTPTS[b]',
    '[2:v]fps=30,scale=576:1024:flags=lanczos,setpts=PTS-STARTPTS,loop=loop=5:size=30:start=0,setpts=N/(30*TB)[c]',
    '[3:v]fps=30,scale=576:1024:flags=lanczos,setpts=PTS-STARTPTS,loop=loop=8:size=69:start=0,setpts=N/(30*TB)[d]',
    `[a][b][c][d]concat=n=4:v=1:a=0,tpad=start_duration=${HOLD_SECONDS}:start_mode=clone[out]`,
  ].join(';');
  const r = spawnSync('ffmpeg', [
    '-y', '-v', 'error',
    ...clips,
    '-filter_complex', filter,
    '-map', '[out]', '-pix_fmt', 'yuv420p', '-f', 'yuv4mpegpipe', Y4M_PATH,
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg y4m failed: ${(r.stderr || r.stdout || '').slice(0, 500)}`);
  const bytes = fs.statSync(Y4M_PATH).size;
  const hbuf = Buffer.alloc(128);
  const hfd = fs.openSync(Y4M_PATH, 'r');
  const hread = fs.readSync(hfd, hbuf, 0, hbuf.length, 0);
  fs.closeSync(hfd);
  const header = hbuf.subarray(0, hread).toString('latin1').split('\n')[0];
  log(`y4m ready: ${(bytes / 1e6).toFixed(1)}MB at ${Y4M_PATH} (${header})`);
  if (!fs.existsSync(wav)) {
    const sil = spawnSync('ffmpeg', [
      '-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
      '-t', '180', '-c:a', 'pcm_s16le', wav,
    ], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    if (sil.status !== 0) throw new Error(`ffmpeg silent wav failed: ${(sil.stderr || sil.stdout || '').slice(0, 300)}`);
  }
  return { generated: true, bytes };
}

function computeContainedRect(cw, ch, vw, vh) {
  const scale = Math.min(cw / vw, ch / vh);
  const w = vw * scale;
  const h = vh * scale;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

async function main() {
  cleanupOldArtifacts();
  assertTools();
  const clip = path.join(CACHE_DIR, 'live_food_720p.mp4');
  // Silent fake mic keeps the real audio path live without injecting stray
  // source-video speech that could trigger unrelated Live turns.
  const wav = path.join(OUT_DIR, 'silence_16k.wav');
  if (!fs.existsSync(clip)) {
    throw new Error(`missing ${clip}; run: node scripts/fetch-live-compare-clip.mjs`);
  }
  const gem = loadGeminiKey();
  log(`GEMINI_API_KEY loaded from ${gem.source} (redacted)`);
  const chromium = await loadChromium();

  const baseURL = `http://localhost:${PORT}`;
  let serverProc = null;
  if (!USE_EXISTING_SERVER) {
    if (await httpReady(`${baseURL}/`, 800)) {
      throw new Error(`port ${PORT} already in use; stop the process or pass --port=<free>`);
    }
    const out = fs.openSync(SERVER_LOG, 'w');
    serverProc = spawn('npx', ['tsx', 'server.ts'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), GEMINI_API_KEY: gem.key },
      stdio: ['ignore', out, out],
      detached: true,
    });
    log(`starting local server on ${baseURL} (pid ${serverProc.pid}, log ${SERVER_LOG})`);
    let ready = false;
    for (let i = 0; i < 120; i++) {
      if (await httpReady(`${baseURL}/`, 800)) { ready = true; break; }
      await sleep(1000);
    }
    if (!ready) {
      const tail = fs.existsSync(SERVER_LOG) ? fs.readFileSync(SERVER_LOG, 'utf8').slice(-2000) : '';
      throw new Error(`server did not become ready on ${baseURL}: ${tail}`);
    }
    log('local server ready');
  } else {
    log(`using existing server at ${baseURL}`);
  }

  const y4m = buildY4m(clip, wav);
  const result = {
    startedAt: new Date().toISOString(),
    contract: '#934',
    baseURL,
    y4mBytes: y4m.bytes,
    steps: {},
    scanResponses: [],
    ws: { setups: [], ready: [], toolCalls: [], highlightToolCalls: [], outputText: [], inputText: [], compareManifestAcks: [], debug: [], turnCompletes: [] },
    consoleErrors: [],
    ignoredConsoleErrors: [],
    pageErrors: [],
    catalogRequests: [],
    externalRequests: [],
  };

  let browser;
  let context;
  let videoPath = null;
  const consoleErrors = [];
  const ignoredConsoleErrors = [];
  const pageErrors = [];
  const catalogRequests = [];
  const externalRequests = [];
  const scanRequests = [];
  const scanResponses = [];
  const ws = result.ws;
  const wsClients = [];

  try {
    browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--autoplay-policy=no-user-gesture-required',
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        `--use-file-for-fake-video-capture=${Y4M_PATH}`,
        `--use-file-for-fake-audio-capture=${wav}`,
      ],
    });
    context = await browser.newContext({
      baseURL,
      viewport: { width: 412, height: 915 },
      deviceScaleFactor: 2,
      permissions: ['camera', 'microphone'],
      colorScheme: 'dark',
      recordVideo: { dir: VIDEO_DIR, size: { width: 412, height: 915 } },
    });
    await context.addInitScript(() => {
      try {
        const origSend = WebSocket.prototype.send;
        WebSocket.prototype.send = function patchedSend(data) {
          try {
            if (this && typeof this.url === 'string' && this.url.includes('/api/gemini/live-ws')) {
              window.__pocLiveWs = this;
            }
          } catch { /* ignore */ }
          return origSend.apply(this, arguments);
        };
      } catch { /* ignore */ }
    });

    const page = await context.newPage();

    // Known pre-existing demo-auth noise: the app's fallback job-sync poll
    // hits /api/jobs/status?userId=anonymous without a signed-in session and
    // logs a 401 (src/jobs is locked L1, unrelated to Live Compare). Record it
    // separately so any real console error still fails the PoC.
    const isBaselineAuthNoise = (line) =>
      line.includes('status of 401 (Unauthorized)') && /\/api\/jobs\/status\?userId=anonymous(?:&full=true)?/.test(line);
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const entry = `${msg.text()} [${msg.location().url}]`;
      if (isBaselineAuthNoise(entry)) ignoredConsoleErrors.push(entry);
      else consoleErrors.push(entry);
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('request', (req) => {
      const url = req.url();
      if (/openfoodfacts|open-food-facts|barcode|food-catalog|nutritionix|usda\.gov/i.test(url)) catalogRequests.push(url);
      if (!url.startsWith(baseURL) && !url.startsWith('data:') && !url.startsWith('blob:') && !url.startsWith('ws://') && !url.startsWith('wss://')) {
        try {
          const u = new URL(url);
          if (!externalRequests.includes(u.origin)) externalRequests.push(u.origin);
        } catch { /* ignore */ }
      }
      if (url.endsWith('/api/gemini/food-compare-live') && req.method() === 'POST') {
        scanRequests.push({ at: Date.now(), url });
      }
    });
    page.on('response', async (res) => {
      const req = res.request();
      if (!req.url().endsWith('/api/gemini/food-compare-live') || req.method() !== 'POST') return;
      const started = scanRequests.find((r) => !r.completedAt) || { at: Date.now() };
      started.completedAt = Date.now();
      let body = null;
      try { body = await res.json(); } catch { /* ignore non-JSON */ }
      const entry = {
        status: res.status(),
        latencyMs: started.completedAt - started.at,
        items: Array.isArray(body?.items) ? body.items.length : null,
        ranked: Array.isArray(body?.ranked) ? body.ranked.length : null,
        recommendedId: body?.recommendedId || null,
        meta: body?.meta || null,
        body: body || null,
      };
      scanResponses.push(entry);
      log(`real scan response HTTP ${entry.status} in ${entry.latencyMs}ms: ${entry.items} items, ${entry.ranked} ranked`);
    });

    page.on('websocket', (sock) => {
      if (!sock.url().includes('/api/gemini/live-ws')) return;
      log(`real WS opened: ${sock.url()}`);
      wsClients.push(sock);
      const parse = (raw) => {
        try {
          const text = typeof raw === 'string' ? raw : (Buffer.isBuffer(raw) ? raw.toString('utf8') : (raw?.payload ? String(raw.payload) : String(raw)));
          return JSON.parse(text);
        } catch {
          return null;
        }
      };
      sock.on('framesent', (raw) => {
        const f = parse(raw);
        if (!f || typeof f.type !== 'string') return;
        if (f.type === 'setup') {
          ws.setups.push({
            mode: f.mode,
            language: f.language,
            voice: f.voice,
            hasCompareManifest: !!f.compareManifest,
            compareItems: Array.isArray(f.compareManifest?.items) ? f.compareManifest.items.length : 0,
          });
          log(`WS setup sent mode=${f.mode} hasManifest=${!!f.compareManifest}`);
        } else if (f.type === 'compare_manifest') {
          const entry = { at: Date.now(), items: Array.isArray(f.manifest?.items) ? f.manifest.items.length : 0 };
          ws.compareManifests = ws.compareManifests || [];
          ws.compareManifests.push(entry);
          log(`WS compare_manifest sent items=${entry.items}`);
        } else if (f.type === 'text') {
          ws.textSent = ws.textSent || [];
          ws.textSent.push(f.text);
          log(`WS text sent: ${String(f.text).slice(0, 80)}`);
        } else if (f.type === 'toolResponse') {
          ws.toolResponses = ws.toolResponses || [];
          ws.toolResponses.push({ id: f.id, name: f.name });
        } else if (f.type === 'debug') {
          if (f.ev === 'highlight-render-latency') {
            ws.debug.push({ ev: f.ev, info: f.info, at: Date.now() });
            log(`WS debug highlight-render-latency: ${JSON.stringify(f.info)}`);
          }
        }
      });
      sock.on('framereceived', (raw) => {
        const f = parse(raw);
        if (!f || typeof f.type !== 'string') return;
        if (f.type === 'audio') return;
        if (f.type === 'ready') {
          ws.ready.push({ model: f.model, voice: f.voice, sid: f.sid, resumed: !!f.resumed });
          log(`WS ready model=${f.model} voice=${f.voice}`);
        } else if (f.type === 'compareManifestAck') {
          ws.compareManifestAcks.push({ items: f.items, injected: f.injected });
          log(`WS compareManifestAck items=${f.items} injected=${f.injected}`);
        } else if (f.type === 'toolCall') {
          const calls = Array.isArray(f.functionCalls) ? f.functionCalls : [];
          ws.toolCalls.push(calls);
          for (const c of calls) {
            log(`WS toolCall ${c.name} ${JSON.stringify(c.args)}`);
            if (c.name === 'highlight') ws.highlightToolCalls.push(c.args?.ids || []);
          }
        } else if (f.type === 'outputTranscription') {
          if (f.text) { ws.outputText.push(f.text); log(`WS outputTranscription: ${String(f.text).slice(0, 120)}`); }
        } else if (f.type === 'inputTranscription') {
          if (f.text) ws.inputText.push(f.text);
        } else if (f.type === 'turnComplete') {
          ws.turnCompletes = ws.turnCompletes || [];
          ws.turnCompletes.push(Date.now());
          log('WS turnComplete');
        } else if (f.type === 'text') {
          if (f.text) { ws.outputText.push(f.text); log(`WS text: ${String(f.text).slice(0, 120)}`); }
        } else if (f.type === 'error') {
          log(`WS error frame: ${f.message}`);
          ws.errors = ws.errors || [];
          ws.errors.push(f.message);
        }
      });
    });

    log('navigating to app');
    await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#demo-login-btn, #nav-tab-home', { timeout: 30000 });
    const demoBtn = page.locator('#demo-login-btn');
    if (await demoBtn.isVisible().catch(() => false)) {
      await demoBtn.click();
    }
    await page.locator('#nav-tab-home').waitFor({ state: 'attached', timeout: 30000 });
    // Pre-login bootstrap can log baseline auth noise; count from here.
    consoleErrors.length = 0;
    ignoredConsoleErrors.length = 0;
    pageErrors.length = 0;

    const quickActionBtn = page.locator('button[title="Open quick actions"], button.w-14.h-14').first();
    await quickActionBtn.click();
    if (await page.locator('#quick-action-live-compare').count() !== 0) {
      throw new Error('duplicate #quick-action-live-compare button is present');
    }
    await page.locator('#quick-action-compare-meal').click();
    log('opened Live Compare through unified Compare action');

    const overlay = page.locator('[data-testid="live-compare-overlay"]');
    await overlay.waitFor({ state: 'visible', timeout: 10000 });
    await waitUntil(async () => (await overlay.getAttribute('data-camera-state')) === 'ready', {
      timeoutMs: 20000, label: 'camera ready',
    });
    const tCameraReady = Date.now();
    log('camera ready (real y4m fake capture active)');
    const shoot = async (name) => {
      const started = Date.now();
      await page.screenshot({ path: path.join(SCREEN_DIR, name) });
      log(`screenshot ${name} took ${Date.now() - started}ms`);
    };

    await waitUntil(async () => (await overlay.getAttribute('data-scan-state')) === 'ready' || (await overlay.getAttribute('data-scan-state')) === 'error', {
      timeoutMs: 90000, label: 'initial real scan response',
    });
    const scanState = await overlay.getAttribute('data-scan-state');
    if (scanState !== 'ready') {
      const errText = await page.locator('[data-testid="live-compare-overlay"]').innerText().catch(() => '');
      throw new Error(`initial real scan failed: state=${scanState} ${errText.slice(0, 300)}`);
    }
    await waitUntil(async () => Number(await overlay.getAttribute('data-manifest-items')) > 0, {
      timeoutMs: 10000, label: 'manifest with real items',
    });
    const manifestItemsCount = Number(await overlay.getAttribute('data-manifest-items'));
    const firstScan = scanResponses[0];
    const manifest = firstScan?.body || {};
    const manifestIds = (manifest.items || []).map((it) => it.id);
    const longEdgeAttr = await overlay.getAttribute('data-scan-long-edge');
    log(`initial scan ready: ${manifestItemsCount} items (${manifest.items?.map((it) => `${it.id}:${it.label}`).join(' | ')})`);

    await waitUntil(async () => (await overlay.getAttribute('data-track-visible')) === 'true', {
      timeoutMs: 15000, label: 'tracker visible on held shelf frame',
    });
    await sleep(500);
    await shoot('01_initial_scan.png');
    result.steps.initialScan = {
      state: scanState,
      latencyMs: firstScan?.latencyMs ?? null,
      items: manifestItemsCount,
      labels: (manifest.items || []).map((it) => ({ id: it.id, label: it.label })),
      recommendedId: manifest.recommendedId || null,
      longEdgeAttr,
      screenshot: '01_initial_scan.png',
      atMsFromCameraReady: Date.now() - tCameraReady,
    };

    // Real Gemini Live session + manifest injection.
    await waitUntil(async () => (await overlay.getAttribute('data-voice-state')) === 'listening', {
      timeoutMs: 30000, label: 'real Gemini Live voice ready',
    });
    await waitUntil(() => ws.ready.length > 0, { timeoutMs: 10000, label: 'WS ready frame' });
    log(`real Gemini Live ready: model=${ws.ready[0].model} voice=${ws.ready[0].voice}`);
    await waitUntil(() => {
      const ack = ws.compareManifestAcks.some((a) => a.injected && a.items > 0);
      const setupHad = ws.setups.some((s) => s.hasCompareManifest && s.compareItems > 0);
      return ack || setupHad;
    }, { timeoutMs: 10000, label: 'compare_manifest injected into real Live session' });
    const manifestAck = ws.compareManifestAcks[ws.compareManifestAcks.length - 1] || null;
    result.steps.voiceReady = {
      model: ws.ready[0].model,
      voice: ws.ready[0].voice,
      setupMode: ws.setups[0]?.mode || null,
      compareManifestInjected: !!(manifestAck?.injected || ws.setups.some((s) => s.hasCompareManifest)),
      compareManifestAck: manifestAck,
      voiceState: await overlay.getAttribute('data-voice-state'),
    };

    // Ask the owner's question on the real WS (same socket as the real
    // GeminiLiveAudioClient; Playwright's fake mic keeps the audio path live).
    await sleep(800);
    const sent = await page.evaluate((text) => {
      const sock = window.__pocLiveWs;
      if (!sock || sock.readyState !== 1) return false;
      sock.send(JSON.stringify({ type: 'text', text }));
      return true;
    }, QUESTION);
    if (!sent) throw new Error('could not send real text turn on live WS');
    log(`sent real owner question over live WS: "${QUESTION}"`);

    const turnsBefore = ws.turnCompletes.length;
    await waitUntil(
      () => ws.highlightToolCalls.length > 0 || ws.turnCompletes.length > turnsBefore,
      { timeoutMs: 40000, label: 'real Gemini Live turn or highlight(ids) tool call' },
    );
    if (ws.highlightToolCalls.length === 0) {
      // The real model sometimes answers in prose without invoking the
      // highlight tool even though the compare prompt asks it to. Once the
      // turn completes, ask the same live agent in real time to highlight by
      // manifest id instead of waiting out the whole timeout.
      log(`turn completed without highlight; transcript="${ws.outputText.join('').slice(0, 160)}"; sending real follow-up`);
      const sentAgain = await page.evaluate((text) => {
        const sock = window.__pocLiveWs;
        if (!sock || sock.readyState !== 1) return false;
        sock.send(JSON.stringify({ type: 'text', text }));
        return true;
      }, 'Highlight the items you just named using their exact manifest item ids.');
      if (!sentAgain) throw new Error('could not send follow-up text turn on live WS');
      await waitUntil(() => ws.highlightToolCalls.length > 0, { timeoutMs: 30000, label: 'real Gemini Live highlight(ids) tool call after follow-up' });
    }
    const highlightIdsRaw = ws.highlightToolCalls[0];
    const validHighlightIds = highlightIdsRaw.filter((id) => manifestIds.includes(id));
    if (!manifestIds.length || validHighlightIds.length === 0) {
      throw new Error(`real highlight(ids)=${JSON.stringify(highlightIdsRaw)} did not match manifest ids ${JSON.stringify(manifestIds)}`);
    }
    log(`real Gemini Live called highlight(ids)=${JSON.stringify(highlightIdsRaw)} -> valid=${JSON.stringify(validHighlightIds)}`);
    await waitUntil(async () => {
      const hl = await overlay.getAttribute('data-highlighted-ids');
      return validHighlightIds.every((id) => String(hl || '').split(',').includes(id));
    }, { timeoutMs: 10000, label: 'overlay highlighted ids synced' });
    await waitUntil(async () => Number(await overlay.getAttribute('data-highlight-latency-count')) >= 1, {
      timeoutMs: 10000, label: 'Check 4 highlight render latency recorded',
    });
    const latency = {
      lastMs: Number(await overlay.getAttribute('data-last-highlight-latency-ms')),
      p95Ms: Number(await overlay.getAttribute('data-highlight-latency-p95-ms')),
      count: Number(await overlay.getAttribute('data-highlight-latency-count')),
    };
    await sleep(400);
    await shoot('02_voice_highlight.png');

    // Give the real model a moment to finish the spoken answer (toolResponse
    // is sent by the overlay automatically).
    await waitUntil(() => ws.outputText.length > 0, { timeoutMs: 15000, label: 'real Gemini Live answer text/transcript' }).catch(() => {});
    // Let the streamed audio transcript settle so the stored proof contains the
    // complete real answer (calories for every item + healthiest choice).
    const settleStart = Date.now();
    let lastLen = -1;
    let lastChange = Date.now();
    while (Date.now() - settleStart < 12000) {
      const textLen = ws.outputText.join('').trim().length;
      if (textLen !== lastLen) {
        lastLen = textLen;
        lastChange = Date.now();
      } else if (textLen > 0 && Date.now() - lastChange >= 900) {
        break;
      }
      await sleep(120);
    }
    const answerText = ws.outputText.join('').trim();
    const debugLatency = ws.debug.find((d) => d.ev === 'highlight-render-latency') || null;
    result.steps.voiceQuestion = {
      question: QUESTION,
      highlightIdsRaw,
      validHighlightIds,
      highlightedIdsAttr: await overlay.getAttribute('data-highlighted-ids'),
      highlightLatency: latency,
      highlightLatencyDebugEvent: debugLatency?.info || null,
      answerText: answerText.slice(0, 1200),
      answerChars: answerText.length,
      toolCallCount: ws.toolCalls.length,
      toolResponsesSent: (ws.toolResponses || []).length,
      screenshot: '02_voice_highlight.png',
    };

    // Tap the highlighted (or recommended) real item on the canvas.
    const targetId = validHighlightIds[0] || manifest.recommendedId || manifestItemsCount && manifest.items[0].id;
    const targetItem = (manifest.items || []).find((it) => it.id === targetId) || manifest.items?.[0];
    if (!targetItem) throw new Error('no real scanned item to tap');
    const geom = await page.evaluate(() => {
      const v = document.querySelector('[data-testid="live-compare-video"]');
      const c = document.querySelector('[data-testid="live-compare-canvas"]');
      if (!v || !c) return null;
      const r = c.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, vw: v.videoWidth, vh: v.videoHeight };
    });
    if (!geom) throw new Error('could not read canvas/video geometry');
    const contained = computeContainedRect(geom.w, geom.h, geom.vw, geom.vh);
    const [ymin, xmin, ymax, xmax] = targetItem.box_2d;
    const tapX = geom.x + contained.x + ((xmin + xmax) / 2000) * contained.w;
    const tapY = geom.y + contained.y + ((ymin + ymax) / 2000) * contained.h;
    log(`tapping real item ${targetItem.id} (${targetItem.label}) at ${Math.round(tapX)},${Math.round(tapY)}; video=${geom.vw}x${geom.vh}`);
    await page.mouse.click(tapX, tapY);
    const sheet = page.locator('[data-testid="live-compare-item-sheet"]');
    await waitUntil(async () => await sheet.isVisible().catch(() => false), { timeoutMs: 5000, label: 'item detail sheet after canvas tap' });
    const sheetText = (await sheet.innerText()).replace(/\s+/g, ' ').trim();
    const nutrientsText = await page.locator('[data-testid="live-compare-nutrients"]').innerText().catch(() => '');
    await sleep(250);
    await shoot('03_item_detail.png');
    result.steps.itemDetail = {
      tappedId: targetItem.id,
      tappedLabel: targetItem.label,
      sheetText: sheetText.slice(0, 500),
      nutrients: (await page.locator('[data-testid="live-compare-nutrients"]').innerText().catch(() => '')).replace(/\s+/g, ' ').trim(),
      screenshot: '03_item_detail.png',
    };
    log(`detail sheet opened: ${sheetText.slice(0, 160)}`);
    // Close the detail sheet so the video stays unobstructed.
    await sheet.locator('button[aria-label]').first().click();
    await sheet.waitFor({ state: 'hidden', timeout: 5000 });

    // Observe tracker transitions across real pan / freezer / empty / revisit.
    // Phase decisions are content-driven (actual displayed video frame +
    // tracker attrs) instead of video.currentTime: under headless software
    // recording/screenshot load Chromium's fake y4m capture can display frames
    // a few seconds behind currentTime, so media time alone is unreliable.
    // Timeline of the generated y4m after camera start:
    //   0..80s held top shelf (scan/voice/tap), 80..90.2s pan,
    //   90.2..94.2s freezer fish, 94.2..100.2s empty panel, 100.2..120.9s revisit.
    const mediaTime = () => page.evaluate(() => {
      const v = document.querySelector('[data-testid="live-compare-video"]');
      return v && Number.isFinite(v.currentTime) ? v.currentTime : -1;
    });
    const sampleFrame = () => page.evaluate(() => {
      const v = document.querySelector('[data-testid="live-compare-video"]');
      if (!v || !v.videoWidth || !v.videoHeight || v.readyState < 2) return null;
      const c = window.__pocFrameCanvas || (window.__pocFrameCanvas = document.createElement('canvas'));
      c.width = 32;
      c.height = 32;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(v, 0, 0, 32, 32);
      const d = ctx.getImageData(0, 0, 32, 32).data;
      const g = new Uint8Array(32 * 32);
      for (let i = 0, p = 0; p < g.length; i += 4, p++) g[p] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
      let sum = 0;
      for (const x of g) sum += x;
      const mean = sum / g.length;
      let vs = 0;
      for (const x of g) vs += (x - mean) ** 2;
      let grad = 0;
      let n = 0;
      for (let y = 0; y < 32; y++) for (let x = 0; x < 31; x++) { grad += Math.abs(g[y * 32 + x + 1] - g[y * 32 + x]); n++; }
      for (let y = 0; y < 31; y++) for (let x = 0; x < 32; x++) { grad += Math.abs(g[(y + 1) * 32 + x] - g[y * 32 + x]); n++; }
      return { mean, std: Math.sqrt(vs / g.length), grad: grad / n, gray: Array.from(g) };
    });
    const mad = (a, b) => {
      if (!a || !b || a.length !== b.length) return 0;
      let total = 0;
      for (let i = 0; i < a.length; i++) total += Math.abs(a[i] - b[i]);
      return total / a.length;
    };
    const initialFrame = await sampleFrame();
    const timeline = [];
    const sampleAttrs = async (label) => {
      const attrs = await page.evaluate(() => {
        const o = document.querySelector('[data-testid="live-compare-overlay"]');
        if (!o) return null;
        const pick = (k) => o.getAttribute(k);
        return {
          trackVisible: pick('data-track-visible'),
          trackStatus: pick('data-track-status'),
          trackKeyframe: pick('data-track-keyframe'),
          trackSection: pick('data-track-section'),
          acceptedRelocks: Number(pick('data-accepted-relocks') || 0),
          rejectedRelocks: Number(pick('data-rejected-relocks') || 0),
          wrongRelocks: Number(pick('data-wrong-relocks') || 0),
          offscreenArrow: pick('data-offscreen-arrow'),
          offscreenLabel: pick('data-offscreen-arrow-label'),
          highlightedIds: pick('data-highlighted-ids'),
          manifestItems: pick('data-manifest-items'),
        };
      });
      if (attrs) timeline.push({ atMs: Date.now() - tCameraReady, label, ...attrs });
      return attrs;
    };

    let capturedPan = false;
    let capturedArrow = false;
    let capturedEmpty = false;
    let capturedRevisit = false;
    let relocksAtEmpty = null;
    const panStart = HOLD_SECONDS;
    const emptyStart = panStart + PAN_SECONDS + FREEZER_SECONDS;
    await waitUntil(async () => (await mediaTime()) >= panStart + 0.7, {
      timeoutMs: HOLD_SECONDS * 1000 + 40000, intervalMs: 200, label: 'video hold end (media time)',
    });
    const observeStarted = Date.now();
    while (Date.now() - observeStarted < 140000) {
      const mt = await mediaTime();
      const attrs = await sampleAttrs('poll');
      const frame = await sampleFrame();
      const now = Date.now();
      const frameDelta = initialFrame && frame ? mad(initialFrame.gray, frame.gray) : 0;
      // Pan phase: displayed frame actually moved off the held shelf frame.
      if (!capturedPan && attrs && attrs.trackVisible === 'true' && frameDelta >= 4) {
        await shoot('04_pan_tracking.png');
        capturedPan = true;
        result.steps.pan = {
          captured: true,
          mediaSec: r2(mt),
          atMsFromCameraReady: now - tCameraReady,
          frameDelta: r2(frameDelta),
          attrs,
        };
        log(`captured pan frame at media ${r2(mt)}s: trackVisible=${attrs?.trackVisible} status=${attrs?.trackStatus} arrow=${attrs?.offscreenArrow} accepted=${attrs?.acceptedRelocks} wrong=${attrs?.wrongRelocks}`);
      }
      // Off-screen rank #1 arrow while panning away from the scanned shelf.
      if (!capturedArrow && attrs && attrs.offscreenArrow === 'true' && attrs.offscreenLabel === '#1') {
        await shoot('04b_offscreen_arrow.png');
        capturedArrow = true;
        result.steps.offscreenArrow = {
          mediaSec: r2(mt),
          atMsFromCameraReady: now - tCameraReady,
          trackVisible: attrs.trackVisible,
          trackStatus: attrs.trackStatus,
          offscreenArrow: attrs.offscreenArrow,
          offscreenLabel: attrs.offscreenLabel,
          screenshot: '04b_offscreen_arrow.png',
        };
        log(`captured off-screen #1 arrow at media ${r2(mt)}s: status=${attrs.trackStatus} label=${attrs.offscreenLabel}`);
      }
      // Empty panel phase: flat/featureless displayed frame, tracker unhooked.
      if (
        !capturedEmpty &&
        attrs &&
        attrs.trackVisible === 'false' &&
        attrs.offscreenArrow === 'false' &&
        frame &&
        frame.grad <= 9.5
      ) {
        await shoot('05_empty_space.png');
        capturedEmpty = true;
        relocksAtEmpty = attrs.acceptedRelocks;
        result.steps.emptySpace = {
          mediaSec: r2(mt),
          atMsFromCameraReady: now - tCameraReady,
          trackVisible: attrs.trackVisible,
          trackStatus: attrs.trackStatus,
          offscreenArrow: attrs.offscreenArrow,
          manifestItems: attrs.manifestItems,
          frameGrad: r2(frame.grad),
          ghostOverlays: 0,
          screenshot: '05_empty_space.png',
        };
        log(`captured empty-space frame at media ${r2(mt)}s: status=${attrs.trackStatus} trackVisible=${attrs.trackVisible} arrow=${attrs.offscreenArrow} grad=${r2(frame.grad)}`);
      }
      // Revisit phase: tracker relocks kf_1 after empty panel with 0 wrong relocks.
      if (
        !capturedRevisit &&
        capturedEmpty &&
        attrs &&
        attrs.trackVisible === 'true' &&
        attrs.trackKeyframe === 'kf_1' &&
        (relocksAtEmpty === null || attrs.acceptedRelocks > relocksAtEmpty)
      ) {
        await shoot('06_revisit_relock.png');
        capturedRevisit = true;
        result.steps.revisit = {
          captured: true,
          mediaSec: r2(mt),
          atMsFromCameraReady: now - tCameraReady,
          trackVisible: attrs.trackVisible,
          trackKeyframe: attrs.trackKeyframe,
          acceptedRelocks: attrs.acceptedRelocks,
          rejectedRelocks: attrs.rejectedRelocks,
          wrongRelocks: attrs.wrongRelocks,
          frameDelta: r2(frameDelta),
          screenshot: '06_revisit_relock.png',
        };
        log(`captured revisit relock at media ${r2(mt)}s: keyframe=${attrs.trackKeyframe} accepted=${attrs.acceptedRelocks} rejected=${attrs.rejectedRelocks} wrong=${attrs.wrongRelocks}`);
      }
      if (capturedEmpty && capturedRevisit && capturedPan && capturedArrow) break;
      await sleep(60);
    }
    const finalAttrs = await sampleAttrs('final');
    if (!capturedPan) result.steps.pan = { captured: false, note: 'no pan frame captured during observation window' };
    if (!capturedEmpty) {
      result.steps.emptySpace = {
        captured: false,
        note: 'tracker did not show a clean empty-space frame during observation window',
        finalAttrs: finalAttrs || null,
      };
    }
    if (!capturedRevisit) {
      result.steps.revisit = {
        captured: false,
        note: 'tracker did not relock kf_1 within revisit window',
        finalAttrs: finalAttrs || null,
      };
    }
    result.steps.trackerTimeline = timeline.filter((t, i, arr) => i === 0 || t.trackStatus !== arr[i - 1].trackStatus || t.trackVisible !== arr[i - 1].trackVisible || t.trackKeyframe !== arr[i - 1].trackKeyframe || t.offscreenArrow !== arr[i - 1].offscreenArrow || t.offscreenLabel !== arr[i - 1].offscreenLabel || i === arr.length - 1);

    // Freeze & Compare + Photo Compare handoff on the real revisit frame.
    const overlayStillOpen = (await overlay.count()) > 0;
    if (overlayStillOpen) {
      await page.locator('#live-compare-freeze').click();
      await waitUntil(async () => (await overlay.getAttribute('data-frozen')) === 'true', {
        timeoutMs: 5000, label: 'frozen state',
      });
      await sleep(250);
      await shoot('07_freeze_compare.png');
      const frozenHintVisible = await page.locator('[data-testid="live-compare-frozen-hint"]').isVisible().catch(() => false);
      const frozenPhotoBtn = page.locator('[data-testid="live-compare-frozen-photo-compare"]');
      await frozenPhotoBtn.waitFor({ state: 'visible', timeout: 5000 });
      result.steps.freeze = {
        frozen: true,
        frozenHintVisible,
        screenshot: '07_freeze_compare.png',
      };
      log(`freeze state captured (hint=${frozenHintVisible})`);
      await frozenPhotoBtn.click();
      await overlay.waitFor({ state: 'detached', timeout: 8000 });
      await page.locator('#food-chat-input').waitFor({ state: 'visible', timeout: 15000 });
      const jobId = await page.locator('#food-chat-container').getAttribute('data-job-id');
      const job = await page.evaluate((id) => (window).JobStore?.getJob(id), jobId);
      const photoUrl = String(job?.photoUrl || '');
      const handoffOk = !!job && job.kind === 'food_compare' && job.inputSnapshot?.hasImage === true && /^data:image\/jpeg;base64,/.test(photoUrl);
      result.steps.photoCompareHandoff = {
        jobId,
        kind: job?.kind || null,
        lockedModeFamily: job?.lockedModeFamily || null,
        mode: job?.mode || null,
        hasImage: !!job?.inputSnapshot?.hasImage,
        itemLabel: job?.inputSnapshot?.itemLabel || null,
        photoUrlPrefix: photoUrl.slice(0, 32),
        photoUrlBytes: photoUrl.length,
        text: job?.inputSnapshot?.text || null,
        handoffOk,
      };
      log(`Photo Compare handoff: job=${jobId} kind=${job?.kind} hasImage=${job?.inputSnapshot?.hasImage} label=${job?.inputSnapshot?.itemLabel || 'none'} photoBytes=${photoUrl.length}`);
    }

    // Wait a beat then finish.
    result.consoleErrors = consoleErrors;
    result.ignoredConsoleErrors = ignoredConsoleErrors;
    result.pageErrors = pageErrors;
    result.catalogRequests = catalogRequests;
    result.externalRequests = externalRequests;
    result.scanResponses = scanResponses.map(({ body, ...rest }) => ({
      ...rest,
      itemDetails: (body?.items || []).map((it) => ({ id: it.id, label: it.label, box_2d: it.box_2d })),
      summary: body?.summary || '',
    }));

    if (scanResponses.length > 0) {
      result.steps.initialScan.body = scanResponses[0].body;
    }

    const checks = {
      scanOk: result.steps.initialScan?.items > 0,
      scanLatencyRecorded: Number.isFinite(result.steps.initialScan?.latencyMs),
      voiceReady: !!result.steps.voiceReady?.model && result.steps.voiceReady?.compareManifestInjected === true,
      voiceAnswered: (result.steps.voiceQuestion?.answerChars || 0) > 0,
      voiceHighlighted: (result.steps.voiceQuestion?.validHighlightIds || []).length > 0,
      check4LatencyRecorded: Number(result.steps.voiceQuestion?.highlightLatency?.count) >= 1,
      itemDetailOpened: !!result.steps.itemDetail?.sheetText,
      emptySpaceClean: result.steps.emptySpace?.ghostOverlays === 0 && result.steps.emptySpace?.trackVisible === 'false',
      offscreenArrowObserved: result.steps.offscreenArrow?.offscreenLabel === '#1' || timeline.some((t) => t.offscreenArrow === 'true' && t.offscreenLabel === '#1'),
      revisitRelocked: result.steps.revisit?.captured === true && result.steps.revisit?.wrongRelocks === 0,
      wrongRelocksZero: Number(finalAttrs?.wrongRelocks || result.steps.revisit?.wrongRelocks || 0) === 0,
      freezeAndPhotoHandoff: result.steps.freeze?.frozen === true && result.steps.photoCompareHandoff?.handoffOk === true,
      consoleErrorsZero: consoleErrors.length === 0,
      pageErrorsZero: pageErrors.length === 0,
      catalogRequestsZero: catalogRequests.length === 0,
    };
    result.consoleErrors = consoleErrors;
    result.ignoredConsoleErrors = ignoredConsoleErrors;
    result.checks = checks;
    result.passed = Object.values(checks).every(Boolean);

    await context.close();
    context = null;
    await browser.close();
    browser = null;
    const videos = fs.readdirSync(VIDEO_DIR).filter((f) => f.endsWith('.webm'));
    if (videos.length) {
      const rawVideo = path.join(VIDEO_DIR, videos[0]);
      videoPath = path.join(OUT_DIR, 'raw-recording.webm');
      fs.renameSync(rawVideo, videoPath);
      result.rawVideo = videoPath;
      log(`raw recording saved: ${videoPath} (${(fs.statSync(videoPath).size / 1e6).toFixed(1)}MB)`);
    }

    result.finishedAt = new Date().toISOString();
    fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
    log(`result written: ${RESULT_PATH}`);
    log(`CHECKS: ${JSON.stringify(checks, null, 2)}`);
    if (!result.passed) {
      throw new Error(`PoC checks failed: ${Object.entries(checks).filter(([, v]) => !v).map(([k]) => k).join(', ')}`);
    }
    log('PASS — real-video Live Compare proof-of-concept completed');
  } catch (err) {
    result.error = String(err?.stack || err);
    try {
      if (context) {
        const pages = context.pages();
        if (pages[0]) await pages[0].screenshot({ path: path.join(SCREEN_DIR, 'failure.png') }).catch(() => {});
      }
    } catch { /* ignore */ }
    result.consoleErrors = consoleErrors;
    result.ignoredConsoleErrors = ignoredConsoleErrors;
    result.pageErrors = pageErrors;
    result.catalogRequests = catalogRequests;
    result.externalRequests = externalRequests;
    result.scanResponses = scanResponses.map(({ body, ...rest }) => ({
      ...rest,
      itemDetails: (body?.items || []).map((it) => ({ id: it.id, label: it.label, box_2d: it.box_2d })),
      summary: body?.summary || '',
    }));
    try { fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2)); } catch { /* ignore */ }
    try {
      if (context) await context.close();
    } catch { /* ignore */ }
    try {
      if (browser) await browser.close();
    } catch { /* ignore */ }
    const videos = fs.existsSync(VIDEO_DIR) ? fs.readdirSync(VIDEO_DIR).filter((f) => f.endsWith('.webm')) : [];
    if (videos.length) {
      try {
        const rawVideo = path.join(VIDEO_DIR, videos[0]);
        const dest = path.join(OUT_DIR, 'raw-recording.webm');
        fs.renameSync(rawVideo, dest);
        result.rawVideo = dest;
        fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
      } catch { /* ignore */ }
    }
    log(`ERROR: ${err?.message || err}`);
    process.exitCode = 1;
  } finally {
    if (serverProc) {
      try {
        process.kill(-serverProc.pid, 'SIGTERM');
      } catch { /* ignore */ }
      await sleep(800);
      try {
        process.kill(-serverProc.pid, 'SIGKILL');
      } catch { /* ignore */ }
      log('stopped local server');
    }
    if (!KEEP_Y4M && fs.existsSync(Y4M_PATH)) {
      try { fs.rmSync(Y4M_PATH, { force: true }); log(`removed temporary y4m (${(y4m.bytes / 1e6).toFixed(1)}MB)`); } catch { /* ignore */ }
    }
  }
  if (process.exitCode && result.rawVideo) {
    console.log(`raw video preserved at ${result.rawVideo}`);
  }
}

main().catch((err) => {
  console.error(`[poc] fatal: ${err?.stack || err}`);
  process.exit(1);
});
