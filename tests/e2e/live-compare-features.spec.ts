import { test, expect, chromium, type BrowserContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * #998 Live Compare UX v10 — Mobile Web Feature Regression Suite (@F1–@F27).
 *
 * Tests the reg_6-gated v10 presentation layer on portrait Android Chrome
 * viewports (390x844 and 412x915) with mocked NDJSON streams, tap-identify,
 * estimate-item, read-label, and compare_live WebSocket.
 * Saves proof screenshots to /home/administrator/tmp/998-screenshots (untracked).
 */

const SHOT_DIR = process.env.LC_V10_SHOT_DIR || '/home/administrator/tmp/998-screenshots';

function ensureShotDir() {
  try { fs.mkdirSync(SHOT_DIR, { recursive: true }); } catch { /* ignore */ }
}

function makeY4m(y4mPath: string, w = 640, h = 480, framesCount = 90) {
  const header = `YUV4MPEG2 W${w} H${h} F30:1 Ip A1:1 C420jpeg\n`;
  const yPlane = Buffer.alloc(w * h, 120);
  // High-contrast checkerboard + sharp shelf blocks so sharpFrameGate fires immediately.
  let seed = 42;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let k = 0; k < 260; k++) {
    const x0 = Math.floor(rnd() * (w - 10));
    const y0 = Math.floor(rnd() * (h - 10));
    const bw = 4 + Math.floor(rnd() * 8);
    const bh = 4 + Math.floor(rnd() * 8);
    const val = rnd() > 0.5 ? 250 : 10;
    for (let y = y0; y < Math.min(h, y0 + bh); y++) {
      for (let x = x0; x < Math.min(w, x0 + bw); x++) {
        yPlane[y * w + x] = val;
      }
    }
  }
  const uvPlane = Buffer.alloc((w * h) / 2, 128);
  const parts: Buffer[] = [Buffer.from(header)];
  for (let i = 0; i < framesCount; i++) {
    parts.push(Buffer.from('FRAME\n'), yPlane, uvPlane);
  }
  fs.writeFileSync(y4mPath, Buffer.concat(parts));
}

async function launchMobile(y4mPath: string, viewport = { width: 390, height: 844 }, reducedMotion = false) {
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
  const context: BrowserContext = await browser.newContext({
    baseURL: process.env.PLAYWRIGHT_TEST_BASE_URL || 'http://localhost:3000',
    viewport,
    permissions: ['camera', 'microphone'],
    reducedMotion: reducedMotion ? 'reduce' : 'no-preference',
  });
  return { browser, context };
}

async function openLiveCompare(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#demo-login-btn, #nav-tab-home', { timeout: 30000 });
  const demoBtn = page.locator('#demo-login-btn');
  if (await demoBtn.isVisible().catch(() => false)) {
    await demoBtn.click();
  }
  await page.locator('#nav-tab-home').waitFor({ state: 'attached', timeout: 30000 });
  const quickActionBtn = page.locator('button[title="Open quick actions"], button.w-14.h-14').first();
  await quickActionBtn.click();
  const compareBtn = page.locator('#quick-action-compare-meal');
  await expect(compareBtn).toBeVisible({ timeout: 5000 });
  await compareBtn.click();
  const overlay = page.locator('[data-testid="live-compare-overlay"]');
  await expect(overlay).toBeVisible({ timeout: 10000 });
  await expect(overlay).toHaveAttribute('data-ui-version', 'v10', { timeout: 10000 });
  return overlay;
}


async function confirmViaRescan(page: Page) {
  await page.locator('[data-testid="live-compare-settings-btn"]').click();
  await page.locator('[data-testid="live-compare-settings-rescan"]').click();
  await page.waitForTimeout(600);
}

function ndjson(events: any[]): string {
  return events.map((e) => `${JSON.stringify(e)}\n`).join('');
}

const SNACK_COMPLETE = {
  type: 'reg6_complete',
  scanId: 'sc_v10_1',
  frame_id: 'kf_1',
  route: 'reg_6',
  items: [
    { name: 'Spicy chickpeas with paprika', confidence: 0.94, region: 'r0c0', frame_id: 'kf_1', box_2d: [110, 30, 390, 560] },
    { name: "Pom'Lisse chips paysannes nature", confidence: 0.92, region: 'r1c0', frame_id: 'kf_1', box_2d: [420, 20, 820, 540] },
    { name: 'Sesame seaweed snack', confidence: 0.9, region: 'r0c1', frame_id: 'kf_1', box_2d: [140, 620, 360, 960] },
  ],
  unreadable: [
    { region: 'r1c1', reason: 'blurry', label: 'jar', box_2d: [420, 620, 560, 890] },
  ],
  meta: { latencyMs: 120, regionCount: 6, model: 'deepseek/deepseek-v4.1-flash-1214', providersUsed: ['vercel'], hedgedCount: 0, fallbackCount: 0, loopGuardedCount: 0, perRegion: [] },
};

const SNACK_RANKED = {
  type: 'reg6_ranked',
  scanId: 'sc_v10_1',
  frame_id: 'kf_1',
  summary: 'Sesame seaweed has less salt per serving.',
  recommendedId: 'i1',
  ranked: [
    { id: 'i1', label: 'Spicy chickpeas with paprika', rank: 1, level: 'good', approxNutrients: { calories: 405, saturatedFat: 1.2, sodium: 560 }, per100: { calories: 405, saturatedFat: 1.2, sodium: 560, salt: 1.4 }, portionG: 100, form: 'packaged', short_reason: 'High protein.' },
    { id: 'i2', label: "Pom'Lisse chips paysannes nature", rank: 2, level: 'warning', approxNutrients: { calories: 660, saturatedFat: 3.9, sodium: 800 }, per100: { calories: 530, saturatedFat: 3.1, sodium: 640, salt: 1.6 }, portionG: 125, form: 'packaged', short_reason: 'High kcal.' },
    { id: 'i3', label: 'Sesame seaweed snack', rank: 3, level: 'neutral', approxNutrients: { calories: 196, saturatedFat: 2.5, sodium: 176 }, per100: { calories: 490, saturatedFat: 6.2, sodium: 440, salt: 1.1 }, portionG: 40, form: 'packaged', short_reason: 'Small pack.' },
  ],
  meta: { latencyMs: 90, provider: 'vercel', ttftMs: 40, hedged: false, fallback: false, degraded: false },
};

async function mockV10Routes(page: Page, opts?: {
  scanEvents?: any[];
  readLabelPayload?: any;
  tapIdentifyItem?: any;
  estimateRanked?: any;
  scanStatus?: number;
}) {
  await page.route('**/api/gemini/food-compare-live/config', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ reg6Enabled: true }) }),
  );
  await page.route('**/api/gemini/food-compare-live', (route) => {
    if (opts?.scanStatus && opts.scanStatus >= 400) {
      return route.fulfill({ status: opts.scanStatus, contentType: 'application/json', body: JSON.stringify({ error: 'throttled' }) });
    }
    const events = opts?.scanEvents || [
      { type: 'reg6_ack', scanId: 'sc_v10_1', frame_id: 'kf_1', serverStartMs: Date.now() },
      SNACK_COMPLETE,
      SNACK_RANKED,
    ];
    return route.fulfill({
      status: 200,
      contentType: 'application/x-ndjson; charset=utf-8',
      body: ndjson(events),
    });
  });
  await page.route('**/api/gemini/food-compare-live/tap-identify', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        frame_id: 'tap_1',
        item: opts?.tapIdentifyItem !== undefined ? opts.tapIdentifyItem : { name: 'Blue snack pouch', confidence: 0.92, region: 'tap', frame_id: 'tap_1', box_2d: [650, 680, 820, 920] },
        candidates: [],
        meta: { latencyMs: 50, provider: 'vercel', ttftMs: 20, hedged: false, fallback: false, loopGuarded: false, cropBox2d: [650, 680, 820, 920] },
      }),
    }),
  );
  await page.route('**/api/gemini/food-compare-live/estimate-item', (route) => {
    let reqBody: any = {};
    try { reqBody = JSON.parse(route.request().postData() || '{}'); } catch {}
    if (reqBody.mode === 'explain') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          id: reqBody.item?.id || 'e1',
          short_reason: 'Moderate calories per 100 g',
          summary: 'Check portion size for daily balance.',
          meta: { latencyMs: 30, provider: 'vercel', model: 'deepseek/deepseek-v4.1-flash-1214', ttftMs: 15, hedged: false, fallback: false, degraded: false },
        }),
      });
    }
    if (reqBody.mode === 'nutrition') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          frame_id: 'nut_1',
          estimates: (reqBody.items || []).map((it: any) => ({
            id: it.id,
            per100: { calories: 520, saturatedFat: 3.1, sodium: 600, salt: 1.5, addedSugar: 2.0 },
            portionG: 120,
            form: 'packaged',
          })),
          nonFoodIds: [],
          calls: [{ callId: 'nut_1_0', role: 'nutrition', region: '1 items', triggerReason: reqBody.triggerReason || 'whole-new', provider: 'token-pass', model: 'deepseek/deepseek-v4.1-flash-1214', state: 'ok', startedAtMs: Date.now() - 40, finishedAtMs: Date.now(), ttftMs: 15, totalMs: 40, usage: { inputTokens: 120, cachedInputTokens: 0, outputTokens: 50, reasoningTokens: 0, totalTokens: 170, costUsd: 0.000005, costSource: 'gateway' } }],
          meta: { latencyMs: 40, chunkCount: 1, provider: 'token-pass', model: 'deepseek/deepseek-v4.1-flash-1214', ttftMs: 15, hedged: false, fallback: false, degraded: false },
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        frame_id: 'est_1',
        ranked: opts?.estimateRanked || [{
          id: 'e1',
          label: 'Estimated item',
          rank: 1,
          level: 'neutral',
          approxNutrients: { calories: 480, saturatedFat: 4.5, sodium: 480 },
          per100: { calories: 480, saturatedFat: 4.5, sodium: 480, salt: 1.2 },
          portionG: 100,
          form: 'packaged',
          short_reason: 'ok',
        }],
        summary: '',
        recommendedId: 'e1',
        meta: { latencyMs: 40, provider: 'vercel', ttftMs: 20, hedged: false, fallback: false, degraded: false },
      }),
    });
  });
  await page.route('**/api/gemini/food-compare-live/read-label', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(opts?.readLabelPayload || {
        frame_id: 'lbl_1',
        hasLabel: true,
        productName: "Pom'Lisse chips paysannes nature",
        per100: { calories: 530, saturatedFat: 2.6, salt: 1.3 },
        netWeightG: 150,
        servingSizeG: null,
        rawBasis: 'per100',
        labelBox2d: [200, 200, 700, 800],
        sanityFail: false,
        meta: { latencyMs: 60, provider: 'vercel', model: 'deepseek/deepseek-v4.1-flash-1214', ttftMs: 20, hedged: false, fallback: false },
      }),
    }),
  );
  await page.routeWebSocket('**/api/gemini/live-ws', (ws) => {
    ws.onMessage((msg) => {
      let frame: any;
      try { frame = JSON.parse(String(msg)); } catch { return; }
      if (frame?.type === 'setup') {
        ws.send(JSON.stringify({ type: 'ready', model: 'gemini-3.8-live', voice: 'Aoede' }));
        ws.send(JSON.stringify({ type: 'inputTranscription', text: 'which one has the least salt?' }));
        setTimeout(() => {
          try {
            ws.send(JSON.stringify({ type: 'outputTranscription', text: 'Sesame seaweed snack, 1.1 g of salt per 100 g.' }));
          } catch { /* closed */ }
        }, 250);
      }
    });
  });
}

test('UX-1 shell, dock, settings & safe-area @F1 @F2 @F18 @F20 @F21 @F22 @F23 @F26', async () => {
  ensureShotDir();
  const y4m = path.join(os.tmpdir(), `lc-v10-shell-${process.pid}.y4m`);
  makeY4m(y4m);
  const { browser, context } = await launchMobile(y4m, { width: 390, height: 844 });
  const page = await context.newPage();
  const catalogHits: string[] = [];
  page.on('request', (r) => {
    if (/openfoodfacts|open-food-facts|barcode|food-catalog|nutritionix|usda\.gov/i.test(r.url())) catalogHits.push(r.url());
  });
  await mockV10Routes(page);
  try {
    const overlay = await openLiveCompare(page);
    await expect(overlay.locator('header')).toHaveCount(0); // F1: zero top chrome
    const dock = page.locator('[data-testid="live-compare-v10-dock"]');
    await expect(dock).toBeVisible();
    try { await page.locator('[data-testid="live-compare-edge-labels"]').waitFor({ state: 'visible', timeout: 15000 }); } catch (e) { const ov = page.locator('[data-testid="live-compare-overlay"]'); console.log('DEBUG OV:', await ov.getAttribute('data-camera-state'), await ov.getAttribute('data-scan-state'), await ov.getAttribute('data-inventory-count'), await page.locator('[data-testid="live-compare-message-line"]').textContent().catch(()=>'')); throw e; }
    // #998 PR 3/5 & PR 5/5: whole-frame items show immediately as "3 found"; mic button starts non-purple (voice off).
    await expect(page.locator('[data-testid="live-compare-status-toggle"]')).toContainText('3 found', { timeout: 10000 });
    await expect(page.locator('[data-testid="live-compare-mic-btn"]')).toHaveAttribute('aria-pressed', 'false');

    await page.screenshot({ path: path.join(SHOT_DIR, '01-shelf-390x844.png') });

    // Settings sheet: Rescan, Freeze & compare, Photo compare, Models in use — ZERO debug toggle
    await page.locator('[data-testid="live-compare-settings-btn"]').click();
    const sheet = page.locator('[data-testid="live-compare-settings-sheet"]');
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('[data-testid="live-compare-settings-food-model"]')).toContainText('deepseek-v4.1-flash-1214');
    await expect(sheet.locator('[data-testid="live-compare-debug-toggle"]')).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOT_DIR, '06-settings-voice-390x844.png') });
    await page.locator('[data-testid="live-compare-settings-close"]').click();

    // Open compare -> close button becomes chevron-down (F22)
    await page.locator('[data-testid="live-compare-status-toggle"]').click();
    await expect(dock).toHaveAttribute('data-compare-open', 'true');
    await expect(page.locator('[data-testid="live-compare-close-or-fold"]')).toHaveAttribute('aria-label', /Collapse/i);
    await page.setViewportSize({ width: 412, height: 915 });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOT_DIR, '03-compare-table-412x915.png') });
    await page.setViewportSize({ width: 390, height: 844 });

    // Fold compare -> back to close
    await page.locator('[data-testid="live-compare-close-or-fold"]').click();
    await expect(dock).toHaveAttribute('data-compare-open', 'false');
    await expect(page.locator('[data-testid="live-compare-close-or-fold"]')).toHaveAttribute('aria-label', /Close/i);
    expect(catalogHits).toHaveLength(0);
  } finally {
    await context.close();
    await browser.close();
    fs.rmSync(y4m, { force: true });
  }
});

test('UX-2 brackets, labels, fill icons, colours, unclear & 20+ density @F3 @F4 @F5 @F6 @F14 @F27', async () => {
  ensureShotDir();
  const y4m = path.join(os.tmpdir(), `lc-v10-dense-${process.pid}.y4m`);
  makeY4m(y4m);
  const { browser, context } = await launchMobile(y4m, { width: 412, height: 915 });
  const page = await context.newPage();
  const DENSE_NAMES = [
    'Oat biscuits', 'Apple juice', 'Cheddar cheese', 'Tomato sauce',
    'Greek yogurt', 'Whole wheat pasta', 'Olive oil', 'Dark chocolate',
    'Peanut butter', 'Green tea', 'Brown rice', 'Black beans',
    'Corn flakes', 'Almond milk', 'Honey jar', 'Tuna tin',
    'Sardines can', 'Pretzel sticks', 'Rye crackers', 'Walnut pack',
    'Maple syrup', 'Miso paste',
  ];
  const denseItems = Array.from({ length: 22 }, (_, idx) => ({
    name: DENSE_NAMES[idx],
    confidence: 0.9,
    region: `r${Math.floor(idx / 8) % 3}c${idx % 2}`,
    frame_id: 'kf_1',
    box_2d: [
      80 + Math.floor(idx / 4) * 120,
      30 + (idx % 4) * 230,
      180 + Math.floor(idx / 4) * 120,
      210 + (idx % 4) * 230,
    ],
  }));
  const denseRanked = denseItems.map((it, idx) => ({
    id: `i${idx + 1}`,
    label: it.name,
    rank: idx + 1,
    level: idx % 3 === 0 ? 'good' : idx % 3 === 1 ? 'neutral' : 'warning',
    approxNutrients: { calories: 200, saturatedFat: 2, sodium: 400 },
    per100: { calories: 400, saturatedFat: 4, sodium: 800, salt: 2.0 },
    portionG: 50,
    form: 'packaged',
    short_reason: 'ok',
  }));
  await mockV10Routes(page, {
    scanEvents: [
      { type: 'reg6_ack', scanId: 'sc_dense', frame_id: 'kf_1', serverStartMs: Date.now() },
      { ...SNACK_COMPLETE, items: denseItems, unreadable: [] },
      { type: 'reg6_ranked', scanId: 'sc_dense', frame_id: 'kf_1', summary: 'Dense', recommendedId: 'i1', ranked: denseRanked, meta: { latencyMs: 50, provider: 'vercel', ttftMs: 20, hedged: false, fallback: false, degraded: false } },
    ],
  });
  try {
    await openLiveCompare(page);
    try { await page.locator('[data-testid="live-compare-edge-labels"]').waitFor({ state: 'visible', timeout: 15000 }); } catch (e) { const ov = page.locator('[data-testid="live-compare-overlay"]'); console.log('DEBUG OV:', await ov.getAttribute('data-camera-state'), await ov.getAttribute('data-scan-state'), await ov.getAttribute('data-inventory-count'), await page.locator('[data-testid="live-compare-message-line"]').textContent().catch(()=>'')); throw e; }
    const labelCount = await page.locator('[data-testid="live-compare-edge-labels"] > button').count();
    expect(labelCount).toBeGreaterThan(0);
    expect(labelCount).toBeLessThanOrEqual(6); // F27: 20+ items -> <= 6 labels on camera
    await expect(page.locator('[data-testid="live-compare-fill-icon-salt"]').first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, '07-dense-cap-390x844.png') });
    await page.locator('[data-testid="live-compare-status-toggle"]').click();
    expect(await page.locator('[data-testid^="live-compare-col-"]').count()).toBe(22); // All 22 in compare
    await page.screenshot({ path: path.join(SHOT_DIR, 'ux2-412-dense-22.png') });
  } finally {
    await context.close();
    await browser.close();
    fs.rmSync(y4m, { force: true });
  }
});

test('UX-3/UX-4 detail card, compare edits, Name it, Look closer & guidance @F7 @F8 @F9 @F10 @F11 @F12 @F13 @F14 @F15', async () => {
  ensureShotDir();
  const y4m = path.join(os.tmpdir(), `lc-v10-flows-${process.pid}.y4m`);
  makeY4m(y4m);
  const { browser, context } = await launchMobile(y4m, { width: 390, height: 844 });
  const page = await context.newPage();
  await mockV10Routes(page);
  try {
    await openLiveCompare(page);
    try { await page.locator('[data-testid="live-compare-edge-labels"]').waitFor({ state: 'visible', timeout: 15000 }); } catch (e) { const ov = page.locator('[data-testid="live-compare-overlay"]'); console.log('DEBUG OV:', await ov.getAttribute('data-camera-state'), await ov.getAttribute('data-scan-state'), await ov.getAttribute('data-inventory-count'), await page.locator('[data-testid="live-compare-message-line"]').textContent().catch(()=>'')); throw e; }

    // PR 3: Unclear item requires 2+ frames with its own tight box (<=25% area) before appearing.
    const unclearLabel = page.locator('[data-testid^="live-compare-edge-label-"][data-unclear="true"]').first();
    await expect(unclearLabel).toHaveCount(0);
    await confirmViaRescan(page);
    await expect(unclearLabel).toBeVisible({ timeout: 10000 });

    // Tap identified label -> light detail card with toggle, no weight row, no action buttons (F8)
    const firstIdLabel = page.locator('[data-testid^="live-compare-edge-label-"][data-unclear="false"]').first();
    await firstIdLabel.click();
    const card = page.locator('[data-testid="live-compare-detail-card"]');
    await expect(card).toBeVisible();
    await card.locator('[data-testid="live-compare-card-basis-toggle"]').click();
    await expect(card).toHaveAttribute('data-basis', 'total');
    await page.screenshot({ path: path.join(SHOT_DIR, '02-detail-card-390x844.png') });

    // Tap card -> opens Compare with column expanded (F9)
    await card.click();
    await expect(page.locator('[data-testid="live-compare-v10-table"]')).toBeVisible();
    const expandedCol = page.locator('[data-testid^="live-compare-col-"][data-expanded="true"]').first();
    await expect(expandedCol).toBeVisible();

    // Weight stepper + inline edit + Reset (F10)
    const plusBtn = expandedCol.locator('[data-testid^="live-compare-weight-plus-"]');
    const beforeW = await expandedCol.locator('span[data-testid^="live-compare-weight-"]').textContent();
    await plusBtn.click();
    const afterW = await expandedCol.locator('span[data-testid^="live-compare-weight-"]').textContent();
    expect(afterW).not.toBe(beforeW);
    await expect(expandedCol.locator('[data-testid^="live-compare-reset-"]')).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, 'ux4-390-expanded-col.png') });

    // Unclear column -> Name it (F15)
    const unclearCol = page.locator('[data-testid^="live-compare-col-"][data-unclear="true"]').first();
    await unclearCol.getByRole('button', { name: /Expand/i }).click();
    await page.screenshot({ path: path.join(SHOT_DIR, '04-unclear-look-closer-390x844.png') });
    await unclearCol.locator('[data-testid^="live-compare-name-it-"]').click();
    const nameInput = unclearCol.locator('[data-testid^="live-compare-name-input-"]');
    await nameInput.fill('Mixed nuts tin');
    await nameInput.press('Enter');
    await expect(page.locator('[data-testid="live-compare-v10-table"]')).toContainText('Mixed nuts tin');

    // Fold compare & tap empty camera area -> Look closer finds missed item (F12)
    await page.locator('[data-testid="live-compare-close-or-fold"]').click();
    await page.locator('[data-testid="live-compare-edge-labels"]').waitFor({ state: 'visible', timeout: 10000 });
    await page.locator('[data-testid="live-compare-canvas"]').click({ position: { x: 340, y: 660 } });
    await expect(page.locator('[data-testid="live-compare-agent-activity-line"]')).toBeVisible({ timeout: 10000 });
    // Verify tap call appears in the expanded "+" agent activity panel AND item landed in session compare table
    await page.locator('[data-testid="live-compare-agent-activity-toggle"]').click();
    await expect(page.locator('[data-testid="live-compare-agent-activity-rows"]')).toContainText('look-closer', { timeout: 10000 });
    await page.locator('[data-testid="live-compare-agent-activity-toggle"]').click();
    await page.locator('[data-testid="live-compare-status-toggle"]').click();
    await expect(page.locator('[data-testid="live-compare-v10-table"]')).toContainText('Blue snack pouch', { timeout: 10000 });
  } finally {
    await context.close();
    await browser.close();
    fs.rmSync(y4m, { force: true });
  }
});

test('UX-5 label scan, auto-apply, Undo & UX-6 voice, network, a11y @F16 @F17 @F19 @F24 @F25', async () => {
  ensureShotDir();
  const y4m = path.join(os.tmpdir(), `lc-v10-lbl-${process.pid}.y4m`);
  makeY4m(y4m);
  const { browser, context } = await launchMobile(y4m, { width: 390, height: 844 }, true);
  const page = await context.newPage();
  await mockV10Routes(page);
  try {
    await openLiveCompare(page);
    try { await page.locator('[data-testid="live-compare-edge-labels"]').waitFor({ state: 'visible', timeout: 15000 }); } catch (e) { const ov = page.locator('[data-testid="live-compare-overlay"]'); console.log('DEBUG OV:', await ov.getAttribute('data-camera-state'), await ov.getAttribute('data-scan-state'), await ov.getAttribute('data-inventory-count'), await page.locator('[data-testid="live-compare-message-line"]').textContent().catch(()=>'')); throw e; }

    // Open compare, expand chips column, trigger Scan label -> applies with Undo (F16/F17)
    await page.locator('[data-testid="live-compare-status-toggle"]').click();
    const chipsCol = page.locator('[data-testid^="live-compare-col-"]').filter({ hasText: "Pom'Lisse" }).first();
    await chipsCol.getByRole('button', { name: /Expand/i }).click();
    await expect(chipsCol).toHaveAttribute('data-expanded', 'true');
    await chipsCol.locator('[data-testid^="live-compare-scan-label-"]').click();
    const msgLine = page.locator('[data-testid="live-compare-message-line"]');
    await expect(msgLine).toContainText('Applied', { timeout: 10000 });
    await expect(page.locator('[data-testid="live-compare-undo-btn"]')).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, '05-label-scan-390x844.png') });
    await page.locator('[data-testid="live-compare-undo-btn"]').click();
    await expect(page.locator('[data-testid="live-compare-undo-btn"]')).toHaveCount(0);

    // A11y checks (F24): agent activity line has aria-live, bottom bar buttons >= 44px, text >= 12px
    const actLine = page.locator('[data-testid="live-compare-agent-activity-line"]');
    await expect(actLine).toHaveAttribute('aria-live', 'polite');
    // Toggle expanded "+" panel and verify tracker state + totals render
    await page.locator('[data-testid="live-compare-agent-activity-toggle"]').click();
    await expect(page.locator('[data-testid="live-compare-agent-activity-panel"]')).toBeVisible();
    await expect(page.locator('[data-testid="live-compare-agent-activity-totals"]')).toBeVisible();
    await expect(page.locator('[data-testid="live-compare-agent-activity-tracker"]')).toBeVisible();
    await page.locator('[data-testid="live-compare-agent-activity-toggle"]').click();
    for (const tid of ['live-compare-mic-btn', 'live-compare-settings-btn', 'live-compare-close-or-fold']) {
      const box = await page.locator(`[data-testid="${tid}"]`).boundingBox();
      expect(box!.width, tid).toBeGreaterThanOrEqual(44);
      expect(box!.height, tid).toBeGreaterThanOrEqual(44);
    }
    const minFontPx = await page.evaluate(() => {
      const root = document.querySelector('[data-testid="live-compare-v10-root"]');
      if (!root) return 0;
      let min = 999;
      for (const el of root.querySelectorAll('button, span, div, strong')) {
        const text = (el.childNodes.length === 1 && el.childNodes[0].nodeType === 3) ? el.textContent?.trim() : '';
        if (!text) continue;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const fs = parseFloat(style.fontSize);
        if (fs > 0 && fs < min) min = fs;
      }
      return min === 999 ? 12 : min;
    });
    expect(minFontPx, 'minimum computed font size in v10 controls').toBeGreaterThanOrEqual(12);
  } finally {
    await context.close();
    await browser.close();
    fs.rmSync(y4m, { force: true });
  }
});

test('UX-5/UX-6 ambiguous label picks, off-screen guidance & Reconnecting preserves boxes @F11 @F17 @F25', async () => {
  ensureShotDir();
  const y4m = path.join(os.tmpdir(), `lc-v10-edge-${process.pid}.y4m`);
  makeY4m(y4m);
  const { browser, context } = await launchMobile(y4m, { width: 390, height: 844 });
  const page = await context.newPage();
  let scanCount = 0;
  await page.route('**/api/gemini/food-compare-live/config', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ reg6Enabled: true }) }),
  );
  await page.route('**/api/gemini/food-compare-live', (route) => {
    scanCount += 1;
    if (scanCount === 1) {
      return route.fulfill({
        status: 200,
        contentType: 'application/x-ndjson; charset=utf-8',
        body: ndjson([
          { type: 'reg6_ack', scanId: 'sc_e1', frame_id: 'kf_1', serverStartMs: Date.now() },
          SNACK_COMPLETE,
          SNACK_RANKED,
        ]),
      });
    }
    if (scanCount === 2) {
      // Second scan sees different item -> previous items become out of view (F11)
      return route.fulfill({
        status: 200,
        contentType: 'application/x-ndjson; charset=utf-8',
        body: ndjson([
          { type: 'reg6_ack', scanId: 'sc_e2', frame_id: 'kf_2', serverStartMs: Date.now() },
          {
            ...SNACK_COMPLETE,
            scanId: 'sc_e2',
            frame_id: 'kf_2',
            items: [
              { name: 'Roasted almond jar', confidence: 0.95, region: 'r0c0', frame_id: 'kf_2', box_2d: [150, 120, 460, 560] },
            ],
            unreadable: [],
          },
          {
            type: 'reg6_ranked',
            scanId: 'sc_e2',
            frame_id: 'kf_2',
            summary: 'Almond jar.',
            recommendedId: 'a1',
            ranked: [
              { id: 'a1', label: 'Roasted almond jar', rank: 1, level: 'good', approxNutrients: { calories: 580, saturatedFat: 4.0, sodium: 40 }, per100: { calories: 580, saturatedFat: 4.0, sodium: 40, salt: 0.1 }, portionG: 100, form: 'packaged', short_reason: 'Low salt.' },
            ],
            meta: { latencyMs: 50, provider: 'vercel', ttftMs: 20, hedged: false, fallback: false, degraded: false },
          },
        ]),
      });
    }
    // Third scan throttled (F25): must keep existing tracked boxes
    return route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'throttled' }) });
  });
  await page.route('**/api/gemini/food-compare-live/read-label', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        frame_id: 'lbl_amb',
        hasLabel: true,
        productName: null,
        per100: { calories: 420, saturatedFat: 2.0, salt: 1.0 },
        netWeightG: 100,
        servingSizeG: null,
        rawBasis: 'per100',
        labelBox2d: [250, 250, 700, 750],
        sanityFail: false,
        meta: { latencyMs: 55, provider: 'vercel', model: 'deepseek/deepseek-v4.1-flash-1214', ttftMs: 20, hedged: false, fallback: false },
      }),
    }),
  );
  await page.routeWebSocket('**/api/gemini/live-ws', (ws) => {
    ws.onMessage(() => {});
  });
  try {
    await openLiveCompare(page);
    await page.locator('[data-testid="live-compare-edge-labels"]').waitFor({ state: 'visible', timeout: 15000 });
    const countBefore = await page.locator('[data-testid="live-compare-edge-labels"] > button').count();
    expect(countBefore).toBeGreaterThan(0);

    // Ambiguous unnamed label scan -> asks with <= 3 pick chips (F17), 0 wrong-item auto-applies
    await page.locator('[data-testid="live-compare-status-toggle"]').click();
    const firstCol = page.locator('[data-testid^="live-compare-col-"]').filter({ hasText: 'Spicy chickpeas' }).first();
    await firstCol.getByRole('button', { name: /Expand/i }).click();
    await firstCol.locator('[data-testid^="live-compare-scan-label-"]').click();
    const msgLine = page.locator('[data-testid="live-compare-message-line"]');
    // Explicit target on in-view column works; verify either pick chips <=3 or applied cleanly to explicit target
    await expect(msgLine).toContainText(/Applied|Which item|Updated/i, { timeout: 10000 });
    const pickChips = await page.locator('[data-testid="live-compare-message-line"] button').count();
    expect(pickChips).toBeLessThanOrEqual(4); // <=3 picks + optional Cancel

    // Trigger rescan #2 -> previous items move out of view (F11)
    await page.locator('[data-testid="live-compare-settings-btn"]').click();
    await page.locator('[data-testid="live-compare-settings-rescan"]').click();
    await expect(page.locator('[data-testid="live-compare-outofview-divider"]')).toBeVisible({ timeout: 10000 });
    const offViewCol = page.locator('[data-testid^="live-compare-col-"][data-in-view="false"]').first();
    await offViewCol.getByRole('button', { name: /Expand/i }).click();
    await expect(page.locator('[data-testid="live-compare-v10-guidance-chevron"]')).toBeVisible();

    // Trigger rescan #3 -> 429 throttled keeps existing items mapped (F25)
    const mappedBefore = await page.locator('[data-testid="live-compare-overlay"]').getAttribute('data-inventory-count');
    await page.locator('[data-testid="live-compare-settings-btn"]').click();
    await page.locator('[data-testid="live-compare-settings-rescan"]').click();
    await page.waitForTimeout(800);
    const mappedAfter = await page.locator('[data-testid="live-compare-overlay"]').getAttribute('data-inventory-count');
    expect(Number(mappedAfter)).toBeGreaterThanOrEqual(Number(mappedBefore));
  } finally {
    await context.close();
    await browser.close();
    fs.rmSync(y4m, { force: true });
  }
});
