import { defineConfig, devices } from '@playwright/test';
import { execFileSync } from 'node:child_process';

/**
 * #1953 M0 / #1963 — every QA run owns its server and proves its SHA.
 *
 * Before this, every worktree shared http://localhost:3000 with
 * `reuseExistingServer: true`, so a run could test another worktree's code
 * (and two runs collided on the same port). Now:
 *   - a unique free port is chosen per run (unless PLAYWRIGHT_TEST_BASE_URL
 *     names an explicit external server);
 *   - the runner always starts its own server (`reuseExistingServer: false`);
 *   - scripts/playwright-served-sha.mjs checks /version.json against this
 *     checkout's HEAD before any test runs, and aborts on a mismatch.
 */
const HOST = '127.0.0.1';

function pickFreePort(): number {
  const envPort = Number(process.env.PLAYWRIGHT_TEST_PORT || 0);
  if (Number.isInteger(envPort) && envPort > 0) return envPort;
  const out = execFileSync(
    process.execPath,
    [
      '-e',
      "const net=require('net');const s=net.createServer();s.unref();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close();});",
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    },
  )
    // Playwright can force ANSI colouring in child stdout; strip it before Number().
    .replace(/\u001b\[[0-9;]*m/g, '')
    .trim();
  const picked = Number(out);
  if (!Number.isInteger(picked) || picked <= 0) {
    throw new Error(`playwright.config: could not allocate a free port (got ${JSON.stringify(out)})`);
  }
  // Playwright re-evaluates the config in worker processes; pin the chosen
  // port in the environment so every process uses the SAME server, never a
  // freshly picked second port that nothing listens on.
  process.env.PLAYWRIGHT_TEST_PORT = String(picked);
  return picked;
}

const externalBaseURL = (process.env.PLAYWRIGHT_TEST_BASE_URL || '').trim().replace(/\/+$/, '');
const port = externalBaseURL ? 0 : pickFreePort();
const baseURL = externalBaseURL || `http://${HOST}:${port}`;

function serverEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  env.PORT = String(port);
  // QA servers need no HMR, and Vite's fixed HMR port 24678 collides when two
  // worktree servers run at once; server.ts disables HMR when this is set.
  env.PLAYWRIGHT_QA = '1';
  return env;
}

export default defineConfig({
  testDir: './',
  testMatch: /(prototype\/tests|tests\/e2e)\/.*\.spec\.ts/,
  globalSetup: './scripts/playwright-served-sha.mjs',
  timeout: 60000,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL,
    colorScheme: 'dark', // app's dark: variants follow prefers-color-scheme; default QA to dark theme
    trace: 'on-first-retry',
    launchOptions: {
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  ...(externalBaseURL
    ? {}
    : {
        webServer: {
          command: 'npm run dev',
          url: baseURL,
          reuseExistingServer: false,
          timeout: 120000,
          env: serverEnv(),
        },
      }),
});
