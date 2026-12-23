import { test, expect, chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Contract #934 follow-up — mocked two-pass progressive NDJSON streaming E2E.
 *
 * Uses a fetch tee (not a real key) to serve an application/x-ndjson stream
 * with Pass 1 items/pass1_complete held before Pass 2 enrichment:
 *   - coarse boxes/#1/traffic-light render while `data-scan-phase` is
 *     `coarse`/`refining` and the refining pill is visible,
 *   - pass1_complete pushes the coarse manifest to the Live relay,
 *   - pass2_complete patches exact nutrients/reason in place without wiping
 *     the active highlight or tracker,
 *   - zero console errors / catalog calls; JSON fallback stays covered by
 *     live-compare-menu.spec.ts and live-compare-grocery.spec.ts.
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
  for (let x = 0; x < W; x += 32) fill(x, 0, 2, H, 120);
  for (let yy = 0; yy < H; yy += 32) fill(0, yy, W, 2, 120);
  fill(24, 18, 592, 36, 20);
  fill(40, 28, 280, 14, 235);
  fill(34, 50, 252, 188, 250);
  for (let row = 0; row < 5; row++) {
    fill(46, 66 + row * 30, 150 + ((row * 37) % 60), 10, 30);
    fill(46, 82 + row * 30, 90 + ((row * 23) % 70), 6, 80);
  }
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

const ITEMS = [
  { id: 'i1', label: 'Nasi Uduk / Coconut Rice', box_2d: [100, 50, 500, 450], sourceImageIndex: 0 },
  { id: 'i2', label: 'Soto Ayam / Chicken Soup', box_2d: [520, 520, 900, 950], sourceImageIndex: 0 },
];
const COARSE_MANIFEST = {
  items: ITEMS,
  ranked: [
    { id: 'i2', rank: 1, level: 'good', approxNutrients: {}, short_reason: '' },
    { id: 'i1', rank: 2, level: 'warning', approxNutrients: {}, short_reason: '' },
  ],
  summary: '',
  recommendedId: 'i2',
};
const ENRICHED_MANIFEST = {
  items: ITEMS,
  ranked: [
    {
      id: 'i2',
      rank: 1,
      level: 'good',
      approxNutrients: { calories: 260, protein: 24, sodium: 680, carbohydrates: 12, saturatedFat: 3, addedSugar: 1, totalFibre: 3, potassium: 410 },
      short_reason: 'High protein and lower sodium for your targets.',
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
};

test('Live Compare progressive NDJSON: coarse Pass 1 renders, Live gets manifest, Pass 2 patches silently', async () => {
  test.setTimeout(90000);
  const y4mPath = path.join(os.tmpdir(), `live-compare-progressive-${process.pid}.y4m`);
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
    permissions: ['camera', 'microphone', 'clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();

  const consoleErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const entry = `${msg.text()} [${msg.location().url}]`;
    if (entry.includes('status of 401 (Unauthorized)') && /\/api\/jobs\/status\?userId=anonymous(?:&full=true)?/.test(entry)) return;
    consoleErrors.push(entry);
  });
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));

  const catalogRequests: string[] = [];
  page.on('request', (req) => {
    if (/openfoodfacts|open-food-facts|barcode|food-catalog|nutritionix|usda\.gov/i.test(req.url())) {
      catalogRequests.push(req.url());
    }
  });

  await page.addInitScript(({ coarse, enriched }) => {
    // Desktop Chromium has no motion sensor; expose a minimal constructor plus
    // a dispatcher so the overlay's DeviceOrientationEvent path can be driven.
    if (typeof (window as any).DeviceOrientationEvent === 'undefined') {
      (window as any).DeviceOrientationEvent = function DeviceOrientationEvent() {};
    }
    (window as any).__fireOrientation = (alpha: number, beta: number, gamma: number) => {
      const ev = new Event('deviceorientation');
      Object.defineProperty(ev, 'alpha', { value: alpha });
      Object.defineProperty(ev, 'beta', { value: beta });
      Object.defineProperty(ev, 'gamma', { value: gamma });
      window.dispatchEvent(ev);
    };
    const state: any = {
      requests: [],
      pendingPass2: [] as Array<() => void>,
      pass2Released: false,
    };
    state.firstResponseGate = new Promise<void>((resolve: () => void) => {
      state.releaseFirstResponse = resolve;
    });
    (window as any).__progressiveTest = state;
    const enc = new TextEncoder();
    const origFetch = window.fetch.bind(window);
    const buildStream = (delayPass2: boolean) => {
      let controller: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(c) { controller = c; },
      });
      const push = (obj: any) => controller.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
      const finishPass2 = () => {
        push({ type: 'pass2_complete', manifest: enriched, meta: { pass2Ms: 120, totalMs: 180, rankedCount: 2, mode: 'text' } });
        controller.close();
      };
      // Coarse Pass 1 events arrive immediately, one item at a time.
      push({ type: 'item', item: { ...coarse.items[0], rank: 2, level: 'warning' } });
      push({ type: 'item', item: { ...coarse.items[1], rank: 1, level: 'good' } });
      push({ type: 'pass1_complete', manifest: coarse, meta: { ttfiMs: 25, pass1Ms: 40, itemCount: 2, model: 'mock-pass1' } });
      if (delayPass2 && !state.pass2Released) {
        state.pendingPass2.push(finishPass2);
      } else {
        finishPass2();
      }
      return stream;
    };
    (window as any).__progressiveTest.releasePass2 = () => {
      state.pass2Released = true;
      const pending = state.pendingPass2.splice(0);
      for (const fn of pending) fn();
    };
    window.fetch = async function patchedFetch(input: any, init?: any) {
      const url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      const method = String((init && init.method) || 'GET').toUpperCase();
      if (url.includes('/api/gemini/food-compare-live') && method === 'POST') {
        let body: any = null;
        try { body = JSON.parse(String(init?.body || '{}')); } catch { body = null; }
        const first = state.requests.length === 0;
        state.requests.push({ body, accept: init?.headers?.Accept || init?.headers?.accept || null });
        if (first) await state.firstResponseGate;
        return new Response(buildStream(first), {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
        });
      }
      return origFetch(input, init);
    };
  }, { coarse: COARSE_MANIFEST, enriched: ENRICHED_MANIFEST });

  const receivedManifests: Array<{ items: number; hasDetail: boolean }> = [];
  let highlightSent = false;
  let setupCount = 0;
  let serverWs: any = null;
  await page.routeWebSocket('**/api/gemini/live-ws', (ws) => {
    serverWs = ws;
    const inspectManifest = (manifest: any) => {
      if (!manifest) return;
      const items = Array.isArray(manifest.items) ? manifest.items : [];
      const ranked = Array.isArray(manifest.ranked) ? manifest.ranked : [];
      if (items.length === 0) return;
      const inventory = Array.isArray(manifest.inventory) ? manifest.inventory : [];
      const hasDetail = ranked.some((r: any) => r?.short_reason || r?.approxNutrients?.calories > 0)
        || inventory.some((r: any) => r?.short_reason || r?.approxNutrients?.calories > 0);
      receivedManifests.push({ items: items.length, hasDetail });
      if (!highlightSent) {
        highlightSent = true;
        ws.send(JSON.stringify({
          type: 'toolCall',
          functionCalls: [{ id: 'hl_coarse', name: 'highlight', args: { ids: ['i2', 'unknown_id'] } }],
        }));
      }
    };
    ws.onMessage((message) => {
      let frame: any;
      try {
        frame = JSON.parse(typeof message === 'string' ? message : String(message));
      } catch {
        return;
      }
      if (frame?.type === 'setup') {
        setupCount += 1;
        ws.send(JSON.stringify({ type: 'ready', model: 'fake-live', voice: frame.voice || 'Aoede' }));
        inspectManifest(frame.compareManifest);
      } else if (frame?.type === 'compare_manifest') {
        inspectManifest(frame.manifest);
      }
    });
  });

  const debugSyncs: any[] = [];
  await page.route('**/api/live-compare/debug-trace', async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      try { debugSyncs.push(JSON.parse(req.postData() || '{}')); } catch { debugSyncs.push(null); }
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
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
    consoleErrors.length = 0;

    const quickActionBtn = page.locator('button[title="Open quick actions"], button.w-14.h-14').first();
    await quickActionBtn.click();
    await page.locator('#quick-action-compare-meal').click();

    const overlay = page.locator('[data-testid="live-compare-overlay"]');
    await expect(overlay).toBeVisible({ timeout: 10000 });
    await expect(overlay).toHaveAttribute('data-camera-state', 'ready', { timeout: 15000 });
    // Scanning HUD shows the active agent/model while the response is in flight.
    const mappingPill = page.locator('[data-testid="live-compare-mapping-pill"]');
    await expect(mappingPill).toBeVisible({ timeout: 15000 });
    await expect(mappingPill).toContainText('Analyzing (gemini-3.5-flash-lite)…');
    await page.evaluate(() => (window as any).__progressiveTest.releaseFirstResponse());
    // Pass 1 landed: boxes, #1, traffic light and refining pill show while Pass 2 is still pending.
    await expect(overlay).toHaveAttribute('data-scan-state', 'ready', { timeout: 20000 });
    await expect(overlay).toHaveAttribute('data-manifest-items', '2', { timeout: 10000 });
    await expect(overlay).toHaveAttribute('data-scan-phase', 'refining', { timeout: 5000 });
    await expect(overlay).toHaveAttribute('data-refining', 'true');
    await expect(page.locator('[data-testid="live-compare-refining"]')).toBeVisible();
    await expect(page.locator('[data-testid="live-compare-item-i2"]')).toContainText('#1');
    await expect(page.locator('[data-testid="live-compare-item-i2"]')).toContainText('Soto Ayam');
    await expect(page.locator('[data-testid="live-compare-item-i1"]')).toContainText('#2');

    // Request asked for NDJSON streaming and carried the JPEG frame.
    const reqs = await page.evaluate(() => (window as any).__progressiveTest.requests);
    expect(reqs.length).toBeGreaterThanOrEqual(1);
    expect(reqs[0].body?.stream).toBe(true);
    expect(String(reqs[0].accept || '')).toContain('application/x-ndjson');
    expect(String(reqs[0].body?.images?.[0] || '').startsWith('data:image/jpeg;base64,')).toBe(true);

    // pass1_complete pushed the coarse manifest to the Live relay before Pass 2.
    await expect(overlay).toHaveAttribute('data-voice-state', 'listening', { timeout: 15000 });
    await expect.poll(() => receivedManifests.length, { timeout: 10000 }).toBeGreaterThanOrEqual(1);
    // The relay may receive item-by-item progressive patches before
    // pass1_complete; the contract is that the complete coarse manifest (both
    // items, no Pass 2 detail) reaches it before enrichment.
    expect(receivedManifests.some((m) => m.items === 2 && m.hasDetail === false)).toBe(true);

    // Coarse highlight arrived and is active before Pass 2 enrichment.
    await expect(overlay).toHaveAttribute('data-highlighted-ids', 'i2', { timeout: 15000 });
    await expect(page.locator('[data-testid="live-compare-item-i2"]')).toHaveAttribute('data-highlighted', 'true');

    // Release Pass 2: silent in-place patch keeps highlight + tracker, clears refining state.
    await page.evaluate(() => (window as any).__progressiveTest.releasePass2());
    await expect(overlay).toHaveAttribute('data-scan-phase', 'complete', { timeout: 10000 });
    await expect(overlay).toHaveAttribute('data-refining', 'false');
    await expect(page.locator('[data-testid="live-compare-refining"]')).toHaveCount(0);
    await expect(overlay).toHaveAttribute('data-manifest-items', '2');
    await expect(page.locator('[data-testid="live-compare-item-i2"]')).toContainText('#1');
    await expect(overlay).toHaveAttribute('data-highlighted-ids', 'i2');
    await expect(overlay).toHaveAttribute('data-track-visible', 'true', { timeout: 15000 });
    // Enriched detail was pushed back to the Live relay after Pass 2.
    await expect.poll(() => receivedManifests.some((m) => m.hasDetail), { timeout: 10000 }).toBe(true);

    // Last-scan badge shows the answered model + duration (not clipped by the
    // inventory toggle), and the header voice badge names the active engine.
    const lastScan = page.locator('[data-testid="live-compare-last-scan"]');
    await expect(lastScan).toBeVisible({ timeout: 10000 });
    await expect(lastScan).toContainText('mock-pass1');
    await expect(lastScan).toContainText('· 0.2s');
    await expect(overlay).toHaveAttribute('data-last-scan-ttfi', '25');
    await expect(overlay).toHaveAttribute('data-last-scan-total', '180');
    await expect(page.locator('[data-testid="live-compare-voice-status"]')).toContainText('Live · fake-live');
    await expect(overlay).toHaveAttribute('data-voice-model', 'fake-live');
    const invToggle = page.locator('[data-testid="live-compare-inventory-toggle"]');
    await expect(invToggle).toBeVisible();
    const overlaps = (a: any, b: any) => !!a && !!b
      && a.x < b.x + b.width && b.x < a.x + a.width
      && a.y < b.y + b.height && b.y < a.y + a.height;
    const [lastScanBox, invToggleBox] = await Promise.all([
      lastScan.boundingBox(),
      invToggle.boundingBox(),
    ]);
    expect(overlaps(lastScanBox, invToggleBox)).toBe(false);

    // Debug drawer: live summary metrics, scrollable event log, Copy JSON and
    // Download JSON exports driven by the shared liveDebugTrace ring buffer.
    await page.locator('[data-testid="live-compare-debug-toggle"]').click();
    const debugDrawer = page.locator('[data-testid="live-compare-debug-drawer"]');
    await expect(debugDrawer).toBeVisible();
    const debugSummary = page.locator('[data-testid="live-compare-debug-summary"]');
    // Auto-shared debug trace: stable session id, auto-sync status and Sync Now.
    const debugSession = page.locator('[data-testid="live-compare-debug-session"]');
    await expect(debugSession).toContainText('lc_');
    const sessionId = await debugSession.getAttribute('data-session-id');
    expect(String(sessionId || '')).toMatch(/^lc_\d+_[a-z0-9]+$/);
    const debugSyncStatus = page.locator('[data-testid="live-compare-debug-sync-status"]');
    await expect(debugSyncStatus).toBeVisible();
    await expect(page.locator('[data-testid="live-compare-debug-sync-now"]')).toContainText('Sync Now');
    await expect.poll(() => debugSyncs.length, { timeout: 12000 }).toBeGreaterThanOrEqual(1);
    const autoSync = debugSyncs[debugSyncs.length - 1];
    expect(autoSync.sessionId).toBe(sessionId);
    expect(Array.isArray(autoSync.events)).toBe(true);
    expect(autoSync.events.some((e: any) => e.cat === 'scan' && e.ev === 'pass2_complete')).toBe(true);
    expect(autoSync.summary.scanCount).toBeGreaterThanOrEqual(1);
    await expect(debugSummary).toContainText('Active scan model');
    await expect(debugSummary).toContainText('mock-pass1');
    await expect(debugSummary).toContainText('TTFI 25ms');
    await expect(debugSummary).toContainText('fake-live');
    await expect(debugSummary).toContainText('Keyframes stored');
    await expect(debugSummary).toContainText('Accepted / rejected relocks');
    await expect(debugSummary).toContainText('Gyro yaw / pitch');
    await expect(debugSummary).toContainText('Inventory (total / scanning / coarse / confirmed)');
    const debugEvents = page.locator('[data-testid="live-compare-debug-events"]');
    await expect(debugEvents).toContainText('[scan] trigger');
    await expect(debugEvents).toContainText('[scan] capture');
    await expect(debugEvents).toContainText('[scan] pass1_complete');
    await expect(debugEvents).toContainText('[scan] pass2_complete');
    await expect(debugEvents).toContainText('[inventory] sync');
    // Sync Now posts immediately and flips the status to Synced HH:MM:SS.
    const syncsBefore = debugSyncs.length;
    await page.locator('[data-testid="live-compare-debug-sync-now"]').click();
    await expect.poll(() => debugSyncs.length, { timeout: 10000 }).toBeGreaterThan(syncsBefore);
    await expect(debugSyncStatus).toContainText(/Synced \d{2}:\d{2}:\d{2}/);
    await expect(debugSyncStatus).toHaveAttribute('data-sync-state', 'synced');
    await page.locator('[data-testid="live-compare-debug-copy"]').click();
    await expect(page.locator('[data-testid="live-compare-debug-copy"]')).toContainText('Copied');
    const clipText = await page.evaluate(async () => {
      try { return await navigator.clipboard.readText(); } catch { return ''; }
    });
    if (clipText) {
      const parsedClip = JSON.parse(clipText);
      expect(Array.isArray(parsedClip.events)).toBe(true);
      expect(parsedClip.events.some((e: any) => e.cat === 'scan' && e.ev === 'pass2_complete')).toBe(true);
    }
    const downloadPromise = page.waitForEvent('download');
    await page.locator('[data-testid="live-compare-debug-download"]').click();
    const download = await downloadPromise;
    const downloadPath = await download.path();
    expect(downloadPath).toBeTruthy();
    const downloaded = JSON.parse(fs.readFileSync(downloadPath as string, 'utf8'));
    expect(downloaded.version).toBe(1);
    expect(downloaded.events.some((e: any) => e.cat === 'scan' && e.ev === 'pass1_complete')).toBe(true);
    expect(downloaded.events.some((e: any) => e.cat === 'inventory')).toBe(true);
    await page.locator('[data-testid="live-compare-debug-toggle"]').click();
    await expect(debugDrawer).toHaveCount(0);

    // One clean inventory surface: the bottom LIVE INVENTORY dock (the old
    // popup drawer is gone), collapsible from its header.
    const dock = page.locator('[data-testid="live-compare-inventory-dock"]');
    const dockHeader = page.locator('[data-testid="live-compare-inventory-dock-header"]');
    await expect(dock).toHaveAttribute('data-dock-open', 'true');
    const invItem = page.locator('[data-testid="live-compare-dock-item-kf_1_i2"]');
    await expect(invItem).toHaveAttribute('data-view-count', '1');
    expect(['coarse', 'confirmed']).toContain(await invItem.getAttribute('data-confidence'));
    await dockHeader.click();
    await expect(dock).toHaveAttribute('data-dock-open', 'false');
    await dockHeader.click();
    await expect(dock).toHaveAttribute('data-dock-open', 'true');

    // Simulated phone gyroscope: the overlay subscribes to orientation events
    // and exposes the relative aim used for blank-wall guidance.
    await expect(overlay).toHaveAttribute('data-gyro-sensor', 'false');
    await page.evaluate(() => (window as any).__fireOrientation(30, 90, 0));
    await expect(overlay).toHaveAttribute('data-gyro-sensor', 'true', { timeout: 5000 });
    await expect(overlay).toHaveAttribute('data-gyro-aim', '30.0,0.0');
    await page.evaluate(() => (window as any).__fireOrientation(50, 90, 0));
    await expect(overlay).toHaveAttribute('data-gyro-aim', '50.0,0.0');

    // Fatal server voice error stops auto-reconnect (no 6-attempt loop) and
    // shows a clear close reason instead of endless "Reconnecting…".
    expect(serverWs).toBeTruthy();
    expect(setupCount).toBe(1);
    serverWs.send(JSON.stringify({
      type: 'error',
      message: 'Voice connection closed (1006): google-closed. Reopen the receptionist to continue.',
      fatal: true,
      reason: 'google-closed',
      model: 'gemini-3.8-live',
    }));
    await expect(overlay).toHaveAttribute('data-voice-state', 'off', { timeout: 5000 });
    await expect(overlay).toHaveAttribute('data-voice-error', /google-closed|Voice connection closed/);
    const voiceErrorPill = page.locator('[data-testid="live-compare-voice-error"]');
    await expect(voiceErrorPill).toBeVisible();
    await expect(voiceErrorPill).toContainText('Voice stopped:');
    await expect(page.locator('[data-testid="live-compare-voice-reconnect-pill"]')).toHaveCount(0);
    await page.waitForTimeout(600);
    expect(setupCount).toBe(1);
    await page.locator('[data-testid="live-compare-debug-toggle"]').click();
    await expect(page.locator('[data-testid="live-compare-debug-drawer"]')).toContainText('google-closed');
    await expect(page.locator('[data-testid="live-compare-debug-events"]')).toContainText('[voice] error');
    await page.locator('[data-testid="live-compare-debug-toggle"]').click();

    // Tapping the box exposes Pass 2's exact nutrient/reason detail sheet.
    const canvasBox = await page.locator('[data-testid="live-compare-canvas"]').boundingBox();
    expect(canvasBox).toBeTruthy();
    if (canvasBox) {
      const scale = Math.min(canvasBox.width / W, canvasBox.height / H);
      const videoW = W * scale;
      const videoH = H * scale;
      const offsetX = canvasBox.x + (canvasBox.width - videoW) / 2;
      const offsetY = canvasBox.y + (canvasBox.height - videoH) / 2;
      await page.mouse.click(offsetX + 0.735 * videoW, offsetY + 0.71 * videoH);
    }
    const sheet = page.locator('[data-testid="live-compare-item-sheet"]');
    await expect(sheet).toBeVisible({ timeout: 5000 });
    await expect(sheet).toContainText('Soto Ayam');
    await expect(sheet).toContainText('260 kcal');
    await expect(sheet).toContainText('High protein and lower sodium');

    // Closing the overlay flushes the debug trace immediately (sendBeacon /
    // keepalive fetch) with the same stable sessionId.
    const syncsBeforeClose = debugSyncs.length;
    await page.locator('#live-compare-close').click();
    await expect(overlay).toHaveCount(0, { timeout: 5000 });
    await expect.poll(() => debugSyncs.length, { timeout: 8000 }).toBeGreaterThan(syncsBeforeClose);
    const closeSync = debugSyncs[debugSyncs.length - 1];
    expect(closeSync.sessionId).toBe(sessionId);
    expect(Array.isArray(closeSync.events)).toBe(true);

    expect(catalogRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
  } finally {
    await browser.close();
    try { fs.unlinkSync(y4mPath); } catch { /* ignore */ }
  }
});
