import { test, expect, chromium, type BrowserContext } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Contract #934 / M2 #938 — Demo B Live Grocery Shelf Compare E2E.
 *
 * Deterministic fake rear-camera Y4M grocery-shelf clips (generated locally,
 * never committed) drive the real overlay + WASM/worker relock manager:
 *   1. cutover: quick-action Compare opens Live Compare (default entry),
 *   2. shelf scan -> 4 items, rank #1 highlight sync by id only,
 *   3. pan so #1 leaves the viewport -> directional edge arrow pointing back
 *      to #1,
 *   4. pan to an unscanned repeated-packaging shelf -> overlays lost (0
 *      ghosts, 0 wrong-item relocks) + new-scan prompt,
 *   5. pan back -> relocks the same scanned keyframe,
 *   6. throttled (429) and offline profiles keep highlights/canvas, show the
 *      non-blocking "Reconnecting..." pill, and retry cleanly,
 *   7. zero barcode / Open Food Facts / external catalog network calls.
 */

const W = 256;
const H = 192;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fillRect(
  frame: Uint8Array,
  x0: number,
  y0: number,
  w: number,
  h: number,
  value: number,
): void {
  for (let y = Math.max(0, y0); y < Math.min(H, y0 + h); y++) {
    for (let x = Math.max(0, x0); x < Math.min(W, x0 + w); x++) {
      frame[y * W + x] = value;
    }
  }
}

/** Deterministic unique shelf scene with 4 item packages (item #1 = right). */
function makeShelfA(seed = 7): Uint8Array {
  const frame = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v =
        95 +
        32 * Math.sin(x * 0.07 + seed) * Math.sin(y * 0.05) +
        46 * Math.sin((x + y) * 0.11) +
        18 * Math.sin(x * 0.31 - y * 0.23);
      frame[y * W + x] = Math.max(0, Math.min(255, Math.round(v)));
    }
  }
  // Shelf rails.
  fillRect(frame, 0, 0, W, 6, 25);
  fillRect(frame, 0, 102, W, 4, 30);
  fillRect(frame, 0, 176, W, 5, 30);

  // Four grocery packages with distinct label patterns.
  const packages: Array<[number, number, number, number, number, number]> = [
    [16, 18, 46, 82, 235, 11], // i1
    [72, 24, 46, 74, 225, 23], // i2
    [130, 16, 44, 84, 240, 37], // i3
    [184, 104, 48, 68, 238, 53], // i4 (rank #1, right)
  ];
  for (const [x0, y0, w, h, bg, pseed] of packages) {
    fillRect(frame, x0, y0, w, h, bg);
    fillRect(frame, x0, y0, w, 3, 20);
    fillRect(frame, x0, y0 + h - 3, w, 3, 20);
    const rnd = mulberry32(pseed);
    for (let row = 0; row < 5; row++) {
      const bw = 12 + Math.floor(rnd() * (w - 18));
      fillRect(frame, x0 + 5 + Math.floor(rnd() * 5), y0 + 9 + row * 11, Math.min(bw, w - 10), 4, 25);
      fillRect(frame, x0 + 5 + Math.floor(rnd() * 4), y0 + 15 + row * 11, 8 + Math.floor(rnd() * 12), 2, 70);
    }
    // Barcode stripes on each package.
    for (let k = 0; k < 7; k++) {
      fillRect(frame, x0 + 8 + k * 5, y0 + h - 18, k % 2 === 0 ? 2 : 3, 12, 15);
    }
  }
  // Extra high-contrast texture for ORB keypoints across the whole scene.
  const rnd = mulberry32(seed + 101);
  for (let k = 0; k < 220; k++) {
    const x = Math.floor(rnd() * (W - 8));
    const y = Math.floor(rnd() * (H - 8));
    const bw = 3 + Math.floor(rnd() * 7);
    const bh = 2 + Math.floor(rnd() * 6);
    fillRect(frame, x, y, bw, bh, rnd() > 0.5 ? 248 : 12);
  }
  return frame;
}

/** Unscanned shelf made of identical repeated packaging (lookalike trap). */
function makeRepeatedShelfB(): Uint8Array {
  const frame = new Uint8Array(W * H).fill(232);
  fillRect(frame, 0, 0, W, 6, 22);
  fillRect(frame, 0, 96, W, 4, 28);
  fillRect(frame, 0, 188, W, 4, 28);
  for (let gy = 0; gy < 4; gy++) {
    for (let gx = 0; gx < 5; gx++) {
      const ox = 8 + gx * 49;
      const oy = 12 + gy * 43;
      fillRect(frame, ox, oy, 40, 36, 20);
      fillRect(frame, ox + 4, oy + 4, 32, 28, 238);
      // Identical diamond + stripes on every package.
      for (let y = 0; y < 20; y++) {
        const span = 10 - Math.abs(y - 10);
        fillRect(frame, ox + 20 - span, oy + 8 + y, span * 2, 1, 25);
      }
      for (let k = 0; k < 4; k++) {
        fillRect(frame, ox + 8 + k * 7, oy + 27, 3, 5, 30);
      }
    }
  }
  return frame;
}

function shiftGray(src: Uint8Array, dx: number): Uint8Array {
  const out = new Uint8Array(W * H).fill(128);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const sx = x - dx;
      if (sx >= 0 && sx < W) out[y * W + x] = src[y * W + sx];
    }
  }
  return out;
}

function writeY4m(filePath: string, frames: Uint8Array[]): void {
  const fd = fs.openSync(filePath, 'w');
  try {
    fs.writeSync(fd, Buffer.from(`YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\n`));
    const chroma = Buffer.alloc((W / 2) * (H / 2), 128);
    const frameMarker = Buffer.from('FRAME\n');
    for (const y of frames) {
      fs.writeSync(fd, frameMarker);
      fs.writeSync(fd, Buffer.from(y.buffer, y.byteOffset, y.byteLength));
      fs.writeSync(fd, chroma);
      fs.writeSync(fd, chroma);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function box2d(x: number, y: number, w: number, h: number): [number, number, number, number] {
  return [
    Math.round((y / H) * 1000),
    Math.round((x / W) * 1000),
    Math.round(((y + h) / H) * 1000),
    Math.round(((x + w) / W) * 1000),
  ];
}

const GROCERY_MANIFEST = {
  items: [
    { id: 'i1', label: 'Oats Crackers / Biskuit Oat', box_2d: box2d(16, 18, 46, 82), sourceImageIndex: 0 },
    { id: 'i2', label: 'Chili Paste / Sambal', box_2d: box2d(72, 24, 46, 74), sourceImageIndex: 0 },
    { id: 'i3', label: 'Instant Noodles / Mi Instan', box_2d: box2d(130, 16, 44, 84), sourceImageIndex: 0 },
    { id: 'i4', label: 'Low-Sugar Cereal / Sereal', box_2d: box2d(184, 104, 48, 68), sourceImageIndex: 0 },
  ],
  ranked: [
    {
      id: 'i4', rank: 1, level: 'good',
      approxNutrients: { calories: 180, protein: 12, sodium: 160, carbohydrates: 28, addedSugar: 2 },
      short_reason: 'High protein, low sodium and low added sugar for your targets.',
    },
    {
      id: 'i1', rank: 2, level: 'warning',
      approxNutrients: { calories: 390, protein: 7, sodium: 520, carbohydrates: 64 },
      short_reason: 'Higher refined carbs and sodium.',
    },
    {
      id: 'i3', rank: 3, level: 'warning',
      approxNutrients: { calories: 430, protein: 8, sodium: 890, carbohydrates: 62 },
      short_reason: 'High sodium per pack.',
    },
    {
      id: 'i2', rank: 4, level: 'alert',
      approxNutrients: { calories: 240, protein: 2, sodium: 1240, carbohydrates: 14 },
      short_reason: 'Very high sodium for your daily target.',
    },
  ],
  summary: 'Low-Sugar Cereal is the best match for your profile.',
  recommendedId: 'i4',
  meta: { latencyMs: 12, topN: 5, worstCallouts: 2, droppedRanked: 0 },
};

interface MockHooks {
  scanRequests: any[];
  voiceSetups: any[];
  toolResponses: any[];
  catalogRequests: string[];
}

async function routeOverlayMocks(page: any, hooks: MockHooks, onScan?: () => { status: number; body?: any }) {
  // Sandbox has no external Firestore egress; stub the SDK's long-poll so the
  // offline CORS failure does not pollute the zero-console-errors assertion.
  await page.route('https://firestore.googleapis.com/**', (route: any) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**/api/gemini/food-compare-live', async (route: any) => {
    let post: any = {};
    try { post = route.request().postDataJSON(); } catch { /* ignore */ }
    hooks.scanRequests.push(post);
    const override = onScan ? onScan() : null;
    if (override) {
      await route.fulfill({
        status: override.status,
        contentType: 'application/json',
        body: JSON.stringify(override.body || { error: 'failed' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(GROCERY_MANIFEST),
    });
  });
  await page.routeWebSocket('**/api/gemini/live-ws', (ws: any) => {
    ws.onMessage((message: any) => {
      let frame: any;
      try {
        frame = JSON.parse(typeof message === 'string' ? message : String(message));
      } catch {
        return;
      }
      if (frame?.type === 'setup') {
        hooks.voiceSetups.push(frame);
        ws.send(JSON.stringify({ type: 'ready', model: 'fake-live', voice: frame.voice || 'Aoede' }));
        if (frame.compareManifest) {
          ws.send(JSON.stringify({
            type: 'toolCall',
            functionCalls: [{ id: 'hl_g1', name: 'highlight', args: { ids: ['i4', 'unknown_id'] } }],
          }));
        }
      } else if (frame?.type === 'compare_manifest') {
        ws.send(JSON.stringify({
          type: 'toolCall',
          functionCalls: [{ id: 'hl_g1', name: 'highlight', args: { ids: ['i4', 'unknown_id'] } }],
        }));
      } else if (frame?.type === 'toolResponse') {
        hooks.toolResponses.push(frame);
      }
    });
  });
}

async function launchWithClip(y4mPath: string): Promise<{ browser: any; context: BrowserContext }> {
  const browser = await chromium.launch({
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-video-capture=${y4mPath}`,
    ],
  });
  const context = await browser.newContext({
    baseURL: process.env.PLAYWRIGHT_TEST_BASE_URL || 'http://localhost:3000',
    viewport: { width: 412, height: 915 },
    permissions: ['camera', 'microphone'],
  });
  return { browser, context };
}

async function loginDemoAndOpenCompare(page: any): Promise<void> {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#demo-login-btn, #nav-tab-home', { timeout: 30000 });
  const demoBtn = page.locator('#demo-login-btn');
  if (await demoBtn.isVisible().catch(() => false)) {
    await demoBtn.click();
  }
  await page.locator('#nav-tab-home').waitFor({ state: 'attached', timeout: 30000 });
}

test('Live Compare Demo B: grocery shelf pan away/back, offscreen #1 arrow, repeated packaging rejected, cutover', async () => {
  const y4mPath = path.join(os.tmpdir(), `live-compare-grocery-pan-${process.pid}.y4m`);
  const shelfA = makeShelfA(7);
  const shelfB = makeRepeatedShelfB();
  const panA = shiftGray(shelfA, 90); // #1 leaves the right edge
  const frames: Uint8Array[] = [];
  for (let i = 0; i < 30 * 10; i++) frames.push(shelfA); // 0..10s scanned shelf
  for (let i = 0; i < 30 * 3; i++) frames.push(panA); // 10..13s #1 off-screen
  for (let i = 0; i < 30 * 3; i++) frames.push(shelfB); // 13..16s unscanned repeated packaging
  for (let i = 0; i < 30 * 4; i++) frames.push(shelfA); // 16..20s pan back
  writeY4m(y4mPath, frames);

  const { browser, context } = await launchWithClip(y4mPath);
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const entry = `${msg.text()} [${msg.location().url}]`;
    // Known pre-existing demo-auth noise: the fallback job-sync poll requests
    // /api/jobs/status?userId=anonymous without a signed-in session (src/jobs
    // is locked L1, unrelated to Live Compare).
    if (entry.includes('status of 401 (Unauthorized)') && /\/api\/jobs\/status\?userId=anonymous(?:&full=true)?/.test(entry)) return;
    consoleErrors.push(entry);
  });
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));
  const catalogRequests: string[] = [];
  page.on('request', (req) => {
    const url = req.url();
    if (/openfoodfacts|open-food-facts|barcode|food-catalog|nutritionix|usda\.gov/i.test(url)) catalogRequests.push(url);
  });
  const hooks: MockHooks = { scanRequests: [], voiceSetups: [], toolResponses: [], catalogRequests };
  await routeOverlayMocks(page, hooks);

  try {
    await loginDemoAndOpenCompare(page);
    consoleErrors.length = 0;

    // M2 cutover + polish: the existing Compare quick action is now the single
    // Live Compare entry point; no duplicate floating Live Compare button.
    const quickActionBtn = page.locator('button[title="Open quick actions"], button.w-14.h-14').first();
    await quickActionBtn.click();
    await expect(page.locator('#quick-action-live-compare')).toHaveCount(0);
    const compareBtn = page.locator('#quick-action-compare-meal');
    await expect(compareBtn).toBeVisible({ timeout: 5000 });
    await compareBtn.click();

    const overlay = page.locator('[data-testid="live-compare-overlay"]');
    await expect(overlay).toBeVisible({ timeout: 10000 });
    await expect(overlay).toHaveAttribute('data-camera-state', 'ready', { timeout: 15000 });
    await expect(overlay).toHaveAttribute('data-scan-state', 'ready', { timeout: 20000 });
    await expect(overlay).toHaveAttribute('data-manifest-items', '4');
    await expect(overlay).toHaveAttribute('data-highlighted-ids', 'i4', { timeout: 15000 });
    await expect(overlay).toHaveAttribute('data-track-visible', 'true', { timeout: 15000 });
    expect(await overlay.getAttribute('data-track-keyframe')).toBe('kf_1');

    // Pan left: #1 leaves the right edge -> directional edge arrow back to #1.
    await expect(overlay).toHaveAttribute('data-offscreen-arrow', 'true', { timeout: 20000 });
    const arrow = page.locator('[data-testid="live-compare-offscreen-arrow"]');
    await expect(arrow).toBeVisible();
    await expect(arrow).toHaveAttribute('data-arrow-label', '#1');
    await expect(arrow).toHaveAttribute('data-arrow-side', 'right');
    await expect(page.locator('[data-testid="live-compare-offscreen-label"]')).toHaveText('#1');

    // Unscanned repeated-packaging shelf: no ghost overlays, no wrong relock,
    // and a prompt to scan the new area.
    await expect(overlay).toHaveAttribute('data-track-visible', 'false', { timeout: 15000 });
    await expect(overlay).toHaveAttribute('data-offscreen-arrow', 'false');
    await expect(page.locator('[data-testid="live-compare-new-scan-prompt"]')).toBeVisible({ timeout: 5000 });
    expect(await overlay.getAttribute('data-wrong-relocks')).toBe('0');

    // Pan back to the scanned shelf: relocks the same keyframe and restores #1.
    await expect(overlay).toHaveAttribute('data-track-visible', 'true', { timeout: 15000 });
    expect(await overlay.getAttribute('data-track-keyframe')).toBe('kf_1');
    await expect(overlay).toHaveAttribute('data-offscreen-arrow', 'false');
    expect(await overlay.getAttribute('data-wrong-relocks')).toBe('0');
    expect(Number(await overlay.getAttribute('data-accepted-relocks'))).toBeGreaterThanOrEqual(2);
    expect(await overlay.getAttribute('data-highlighted-ids')).toBe('i4');

    expect(hooks.scanRequests.length).toBeGreaterThanOrEqual(1);
    expect(hooks.voiceSetups[0]?.mode).toBe('compare_live');
    expect(catalogRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await browser.close();
    try { fs.unlinkSync(y4mPath); } catch { /* ignore */ }
  }
});

test('Live Compare Demo B: throttled/offline scan retry keeps highlights and canvas, pill and clean recovery', async () => {
  const y4mPath = path.join(os.tmpdir(), `live-compare-grocery-retry-${process.pid}.y4m`);
  const shelfA = makeShelfA(13);
  // Write a short looping static grocery-shelf clip from the frame.
  writeY4m(y4mPath, [shelfA, shelfA, shelfA, shelfA, shelfA]);

  const { browser, context } = await launchWithClip(y4mPath);
  const page = await context.newPage();
  const consoleErrors: string[] = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(`${msg.text()} [${msg.location().url}]`); });
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));
  const catalogRequests: string[] = [];
  page.on('request', (req) => {
    const url = req.url();
    if (/openfoodfacts|open-food-facts|barcode|food-catalog|nutritionix|usda\.gov/i.test(url)) catalogRequests.push(url);
  });
  const hooks: MockHooks = { scanRequests: [], voiceSetups: [], toolResponses: [], catalogRequests };
  let scanMode: 'ok' | 'throttle' = 'ok';
  await routeOverlayMocks(page, hooks, () => {
    if (scanMode === 'throttle') return { status: 429, body: { error: 'too many requests' } };
    return null as any;
  });

  try {
    await loginDemoAndOpenCompare(page);
    consoleErrors.length = 0;

    const quickActionBtn = page.locator('button[title="Open quick actions"], button.w-14.h-14').first();
    await quickActionBtn.click();
    await expect(page.locator('#quick-action-live-compare')).toHaveCount(0);
    await page.locator('#quick-action-compare-meal').click();

    const overlay = page.locator('[data-testid="live-compare-overlay"]');
    await expect(overlay).toBeVisible({ timeout: 10000 });
    await expect(overlay).toHaveAttribute('data-scan-state', 'ready', { timeout: 20000 });
    await expect(overlay).toHaveAttribute('data-manifest-items', '4');
    await expect(overlay).toHaveAttribute('data-highlighted-ids', 'i4', { timeout: 15000 });
    await expect(overlay).toHaveAttribute('data-track-visible', 'true', { timeout: 15000 });
    const scansBefore = hooks.scanRequests.length;

    // Throttled (HTTP 429): canvas/highlights stay, Reconnecting pill appears.
    scanMode = 'throttle';
    await page.locator('#live-compare-rescan').click();
    const pill = page.locator('[data-testid="live-compare-retry-pill"]');
    await expect(pill).toBeVisible({ timeout: 10000 });
    await expect(pill).toContainText('Reconnecting');
    // Stacked top HUD rows: the retry pill never overlaps the inventory toggle.
    const retryBox = await pill.boundingBox();
    const invToggleBox = await page.locator('[data-testid="live-compare-inventory-toggle"]').boundingBox();
    const boxesOverlap = !!retryBox && !!invToggleBox
      && retryBox.x < invToggleBox.x + invToggleBox.width
      && invToggleBox.x < retryBox.x + retryBox.width
      && retryBox.y < invToggleBox.y + invToggleBox.height
      && invToggleBox.y < retryBox.y + retryBox.height;
    expect(boxesOverlap).toBe(false);
    await expect(overlay).toHaveAttribute('data-manifest-items', '4');
    await expect(overlay).toHaveAttribute('data-highlighted-ids', 'i4');
    await expect(overlay).toHaveAttribute('data-track-visible', 'true');
    expect(await overlay.getAttribute('data-wrong-relocks')).toBe('0');

    // Network recovers: automatic retry succeeds and clears the pill.
    scanMode = 'ok';
    await expect(pill).toHaveCount(0, { timeout: 15000 });
    await expect.poll(() => hooks.scanRequests.length, { timeout: 15000 }).toBeGreaterThan(scansBefore + 1);
    await expect(overlay).toHaveAttribute('data-highlighted-ids', 'i4');
    await expect(overlay).toHaveAttribute('data-manifest-items', '4');
    await expect(overlay).toHaveAttribute('data-track-visible', 'true');

    // Offline mobile profile: highlights/canvas keep rendering offline.
    await context.setOffline(true);
    await expect(pill).toBeVisible({ timeout: 10000 });
    await expect(overlay).toHaveAttribute('data-highlighted-ids', 'i4');
    await expect(overlay).toHaveAttribute('data-manifest-items', '4');
    await expect(overlay).toHaveAttribute('data-track-visible', 'true');
    const scansWhileOffline = hooks.scanRequests.length;

    // Back online: retry REST scan cleanly, never wiping the canvas.
    await context.setOffline(false);
    await expect(pill).toHaveCount(0, { timeout: 20000 });
    await expect.poll(() => hooks.scanRequests.length, { timeout: 15000 }).toBeGreaterThan(scansWhileOffline);
    await expect(overlay).toHaveAttribute('data-highlighted-ids', 'i4');
    await expect(overlay).toHaveAttribute('data-manifest-items', '4');
    await expect(overlay).toHaveAttribute('data-track-visible', 'true');
    expect(await overlay.getAttribute('data-wrong-relocks')).toBe('0');

    expect(catalogRequests).toEqual([]);
    if (consoleErrors.length) {
      // Offline app sync may log pre-existing network noise; surface only
      // overlay/page errors so a real UI crash still fails the test.
      const realErrors = consoleErrors.filter((e) => /live-compare|Uncaught|pageerror/i.test(e));
      expect(realErrors).toEqual([]);
    }
  } finally {
    await browser.close();
    try { fs.unlinkSync(y4mPath); } catch { /* ignore */ }
  }
});
