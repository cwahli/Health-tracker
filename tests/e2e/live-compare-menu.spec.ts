import { test, expect, chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Contract #934 / M1 #937 — Demo A Live Menu Compare E2E.
 *
 * Launches Chromium with a fake rear-camera video file (generated locally,
 * never committed), intercepts /api/gemini/food-compare-live and the
 * /api/gemini/live-ws relay, and proves:
 *   - Live Compare mounts from FloatingActionSheet without touching LogChat.
 *   - The scan posts a JPEG sharp frame to food_compare_live and renders
 *     rank + traffic-light + nutrition chip details.
 *   - Relay compare_live setup + compare_manifest toolCall highlight(ids)
 *     highlights ONLY the matching item id (unknown/raw ids ignored).
 *   - Freeze & Compare + tap-item drill-down + full analysis open the
 *     existing photo Compare flow.
 *   - Zero console errors and zero barcode / Open Food Facts / catalog calls.
 */

const W = 640;
const H = 480;

function writeFakeMenuY4m(filePath: string) {
  const y = Buffer.alloc(W * H, 232);
  const fill = (x0: number, y0: number, w: number, h: number, value: number) => {
    for (let yy = Math.max(0, y0); yy < Math.min(H, y0 + h); yy++) {
      for (let xx = Math.max(0, x0); xx < Math.min(W, x0 + w); xx++) {
        y[yy * W + xx] = value;
      }
    }
  };
  // High-contrast menu board background grid + header strip.
  for (let x = 0; x < W; x += 32) fill(x, 0, 2, H, 120);
  for (let yy = 0; yy < H; yy += 32) fill(0, yy, W, 2, 120);
  fill(24, 18, 592, 36, 20);
  fill(40, 28, 280, 14, 235);
  // Dish card 1 (i1: box_2d [100,50,500,450] -> x 32..288, y 48..240)
  fill(34, 50, 252, 188, 250);
  for (let row = 0; row < 5; row++) {
    fill(46, 66 + row * 30, 150 + ((row * 37) % 60), 10, 30);
    fill(46, 82 + row * 30, 90 + ((row * 23) % 70), 6, 80);
  }
  // Dish card 2 (i2: box_2d [520,520,900,950] -> x 333..608, y 250..432)
  fill(336, 252, 270, 180, 250);
  for (let row = 0; row < 5; row++) {
    fill(350, 268 + row * 28, 160 + ((row * 41) % 70), 10, 30);
    fill(350, 284 + row * 28, 100 + ((row * 29) % 60), 6, 80);
  }
  const u = Buffer.alloc((W / 2) * (H / 2), 128);
  const v = Buffer.alloc((W / 2) * (H / 2), 128);
  const frame = Buffer.concat([Buffer.from('FRAME\n'), y, u, v]);
  const header = Buffer.from(`YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\n`);
  fs.writeFileSync(filePath, Buffer.concat([header, frame, frame, frame]));
}

const MANIFEST_RESPONSE = {
  items: [
    { id: 'i1', label: 'Nasi Uduk / Coconut Rice', box_2d: [100, 50, 500, 450], sourceImageIndex: 0 },
    { id: 'i2', label: 'Soto Ayam / Chicken Soup', box_2d: [520, 520, 900, 950], sourceImageIndex: 0 },
  ],
  ranked: [
    {
      id: 'i2',
      rank: 1,
      level: 'good',
      approxNutrients: { calories: 260, protein: 24, sodium: 680, carbohydrates: 12, saturatedFat: 3, addedSugar: 1, totalFibre: 3, potassium: 410 },
      short_reason: 'High protein and lower sodium for your targets. Grilled preparation with no added sugars makes this the better balanced meal choice today.',
    },
    {
      id: 'i1',
      rank: 2,
      level: 'warning',
      approxNutrients: { calories: 420, protein: 9, sodium: 840, carbohydrates: 58 },
      short_reason: 'Higher refined carbs and sodium.',
    },
  ],
  summary: 'Soto Ayam is the better choice today.',
  recommendedId: 'i2',
  meta: { latencyMs: 10, topN: 5, worstCallouts: 2, droppedRanked: 0 },
};

test('Live Compare Demo A: fake menu stream, highlight sync, freeze/drill-down, zero catalog calls', async () => {
  const y4mPath = path.join(os.tmpdir(), `live-compare-menu-${process.pid}.y4m`);
  writeFakeMenuY4m(y4mPath);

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
    if (/openfoodfacts|open-food-facts|barcode|food-catalog|nutritionix|usda\.gov/i.test(url)) {
      catalogRequests.push(url);
    }
  });

  let scanRequests: any[] = [];
  // Sandbox has no external Firestore egress; stub the SDK's long-poll so the
  // offline CORS failure does not pollute the zero-console-errors assertion.
  await page.route('https://firestore.googleapis.com/**', (route: any) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**/api/gemini/food-compare-live', async (route) => {
    try {
      scanRequests.push(route.request().postDataJSON());
    } catch {
      scanRequests.push({});
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(MANIFEST_RESPONSE),
    });
  });

  let voiceSetups: any[] = [];
  let toolResponses: any[] = [];
  let debugEvents: any[] = [];
  await page.routeWebSocket('**/api/gemini/live-ws', (ws) => {
    ws.onMessage((message) => {
      let frame: any;
      try {
        frame = JSON.parse(typeof message === 'string' ? message : String(message));
      } catch {
        return;
      }
      if (frame?.type === 'setup') {
        voiceSetups.push(frame);
        ws.send(JSON.stringify({ type: 'ready', model: 'fake-live', voice: frame.voice || 'Aoede' }));
        if (frame.compareManifest) {
          ws.send(JSON.stringify({
            type: 'toolCall',
            functionCalls: [{ id: 'hl_1', name: 'highlight', args: { ids: ['i2', 'unknown_id'] } }],
          }));
        }
      } else if (frame?.type === 'compare_manifest') {
        // Simulate the model calling highlight(ids) after manifest injection.
        ws.send(JSON.stringify({
          type: 'toolCall',
          functionCalls: [{ id: 'hl_1', name: 'highlight', args: { ids: ['i2', 'unknown_id'] } }],
        }));
      } else if (frame?.type === 'toolResponse') {
        toolResponses.push(frame);
      } else if (frame?.type === 'debug') {
        debugEvents.push(frame);
      }
    });
  });

  try {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#demo-login-btn, #nav-tab-home', { timeout: 30000 });
    const demoBtn = page.locator('#demo-login-btn');
    if (await demoBtn.isVisible().catch(() => false)) {
      await demoBtn.click();
    }
    await page.locator('#nav-tab-home').waitFor({ state: 'attached', timeout: 30000 });
    // Pre-existing auth bootstrap logs a baseline 401 before login; record
    // console errors from the Live Compare interaction onward.
    consoleErrors.length = 0;

    // FloatingActionSheet -> unified Compare action (no duplicate floating button).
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
    await expect(overlay).toHaveAttribute('data-manifest-items', '2');
    // Contract #974 M3: M2 live-video winner uses 512px shelf/live-pan capture,
    // 1024px is reserved for the offline printed-menu-still track.
    await expect(overlay).toHaveAttribute('data-scan-long-edge', '512');

    // Scan request carried a real JPEG frame to food_compare_live.
    expect(scanRequests.length).toBeGreaterThanOrEqual(1);
    const firstImage = scanRequests[0]?.images?.[0];
    expect(typeof firstImage).toBe('string');
    expect(firstImage.startsWith('data:image/jpeg;base64,')).toBe(true);
    expect(firstImage.length).toBeGreaterThan(500);
    expect(JSON.stringify(scanRequests[0])).not.toMatch(/barcode|openfoodfacts|catalog/i);

    // Relay compare_live setup and highlight toolCall sync by item id only.
    await expect.poll(() => voiceSetups.length, { timeout: 15000 }).toBeGreaterThanOrEqual(1);
    expect(voiceSetups[0].mode).toBe('compare_live');
    await expect(overlay).toHaveAttribute('data-highlighted-ids', 'i2', { timeout: 15000 });
    await expect(page.locator('[data-testid="live-compare-item-i2"]')).toHaveAttribute('data-highlighted', 'true');
    await expect(page.locator('[data-testid="live-compare-item-i1"]')).toHaveAttribute('data-highlighted', 'false');
    await expect.poll(() => toolResponses.length, { timeout: 10000 }).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(toolResponses[0])).toContain('highlight');

    // Highlight render latency is stamped when highlight(ids) arrives and
    // measured on the next draw; exposed as attrs and a debug event.
    await expect.poll(
      async () => Number(await overlay.getAttribute('data-highlight-latency-count')),
      { timeout: 10000 },
    ).toBeGreaterThanOrEqual(1);
    const lastLatency = await overlay.getAttribute('data-last-highlight-latency-ms');
    const p95Latency = await overlay.getAttribute('data-highlight-latency-p95-ms');
    expect(lastLatency).not.toBe('');
    expect(Number.isFinite(Number(lastLatency))).toBe(true);
    expect(Number(lastLatency)).toBeGreaterThanOrEqual(0);
    expect(p95Latency).not.toBe('');
    expect(Number.isFinite(Number(p95Latency))).toBe(true);
    await expect.poll(
      () => debugEvents.filter((e) => e?.ev === 'highlight-render-latency').length,
      { timeout: 10000 },
    ).toBeGreaterThanOrEqual(1);
    const latencyDebug = debugEvents.find((e) => e?.ev === 'highlight-render-latency');
    expect(latencyDebug?.info?.count).toBeGreaterThanOrEqual(1);
    expect(Number.isFinite(latencyDebug?.info?.latencyMs)).toBe(true);

    // Tracker attaches (static fake menu frame relocks to its own keyframe).
    await expect(overlay).toHaveAttribute('data-track-visible', 'true', { timeout: 15000 });
    await expect(page.locator('[data-testid="live-compare-item-i2"]')).toContainText('#1');
    await expect(page.locator('[data-testid="live-compare-item-i2"]')).toContainText('Soto Ayam');

    // Freeze & Compare state.
    await page.locator('#live-compare-freeze').click();
    await expect(overlay).toHaveAttribute('data-frozen', 'true');
    await expect(page.locator('[data-testid="live-compare-frozen-hint"]')).toBeVisible();
    await expect(page.locator('#live-compare-photo-compare')).toBeVisible();

    // Freeze -> Photo Compare hands off the freshly captured frame to a seeded
    // food_compare draft job (item label absent because no box was selected).
    await page.locator('[data-testid="live-compare-frozen-photo-compare"]').click();
    await expect(overlay).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator('#food-chat-input')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#food-chat-input')).toHaveValue(/Compare this meal photo\./);
    await expect(page.locator('#food-chat-container img[alt="Preview thumbnail"]')).toHaveCount(1);
    const photoCompareJobId = await page.locator('#food-chat-container').getAttribute('data-job-id');
    expect(photoCompareJobId).toBeTruthy();
    const photoCompareJob = await page.evaluate((id) => (window as any).JobStore?.getJob(id), photoCompareJobId);
    expect(photoCompareJob?.kind).toBe('food_compare');
    expect(photoCompareJob?.inputSnapshot?.hasImage).toBe(true);
    expect(String(photoCompareJob?.photoUrl || '')).toMatch(/^data:image\/jpeg;base64,/);
    expect(String(photoCompareJob?.inputSnapshot?.text || '').length).toBeGreaterThan(0);

    // Dismiss the handoff composer without invoking the legacy draft-delete
    // endpoint, reopen Live Compare through the unified Compare action, and
    // continue with drill-down -> Full analysis.
    await page.evaluate(() => (window as any).setActiveJobId?.(null));
    await expect(page.locator('#food-chat-input')).toHaveCount(0, { timeout: 5000 });
    await quickActionBtn.click();
    await expect(page.locator('#quick-action-live-compare')).toHaveCount(0);
    await page.locator('#quick-action-compare-meal').click();
    await expect(overlay).toBeVisible({ timeout: 10000 });
    await expect(overlay).toHaveAttribute('data-camera-state', 'ready', { timeout: 15000 });
    await expect(overlay).toHaveAttribute('data-scan-state', 'ready', { timeout: 20000 });
    await expect(overlay).toHaveAttribute('data-manifest-items', '2');
    await expect(overlay).toHaveAttribute('data-track-visible', 'true', { timeout: 15000 });
    await page.locator('#live-compare-freeze').click();
    await expect(overlay).toHaveAttribute('data-frozen', 'true');
    await page.locator('#live-compare-freeze').click();
    await expect(overlay).toHaveAttribute('data-frozen', 'false');

    // Tap a box on the canvas -> detail sheet with rank, tier and nutrients.
    const canvasBox = await page.locator('[data-testid="live-compare-canvas"]').boundingBox();
    expect(canvasBox).toBeTruthy();
    if (canvasBox) {
      const scale = Math.min(canvasBox.width / W, canvasBox.height / H);
      const videoW = W * scale;
      const videoH = H * scale;
      const offsetX = canvasBox.x + (canvasBox.width - videoW) / 2;
      const offsetY = canvasBox.y + (canvasBox.height - videoH) / 2;
      // i2 box_2d center: x=0.735, y=0.71 in the video frame.
      await page.mouse.click(offsetX + 0.735 * videoW, offsetY + 0.71 * videoH);
    }
    const sheet = page.locator('[data-testid="live-compare-item-sheet"]');
    await expect(sheet).toBeVisible({ timeout: 5000 });
    await expect(sheet).toContainText('Soto Ayam');
    await expect(sheet).toContainText('260 kcal');
    await expect(sheet).toContainText('24 g');
    // Detail-sheet actions stay pinned and fully visible at 412x915 (no clip
    // behind the footer when the nutrient grid overflows the sheet).
    const actions = page.locator('[data-testid="live-compare-item-actions"]');
    await expect(actions).toBeVisible();
    const sheetBox = await sheet.boundingBox();
    const actionsBox = await actions.boundingBox();
    expect(sheetBox).toBeTruthy();
    expect(actionsBox).toBeTruthy();
    if (sheetBox && actionsBox) {
      expect(actionsBox.y).toBeGreaterThanOrEqual(sheetBox.y);
      expect(actionsBox.y + actionsBox.height).toBeLessThanOrEqual(sheetBox.y + sheetBox.height + 1);
    }

    // Drill-down "Full analysis" hands off to the existing photo Compare flow
    // with the selected label and freshly captured frame seeded in the draft job.
    await page.locator('#live-compare-full-analysis').click();
    await expect(overlay).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator('#food-chat-input')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('#food-chat-input')).toHaveValue(/Compare this item in the photo: Soto Ayam/);
    await expect(page.locator('#food-chat-container img[alt="Preview thumbnail"]')).toHaveCount(1);
    const fullAnalysisJobId = await page.locator('#food-chat-container').getAttribute('data-job-id');
    const fullAnalysisJob = await page.evaluate((id) => (window as any).JobStore?.getJob(id), fullAnalysisJobId);
    expect(fullAnalysisJob?.kind).toBe('food_compare');
    expect(fullAnalysisJob?.inputSnapshot?.itemLabel).toContain('Soto Ayam');
    expect(fullAnalysisJob?.inputSnapshot?.hasImage).toBe(true);
    expect(String(fullAnalysisJob?.photoUrl || '')).toMatch(/^data:image\/jpeg;base64,/);

    expect(catalogRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await browser.close();
    try { fs.unlinkSync(y4mPath); } catch { /* ignore */ }
  }
});
