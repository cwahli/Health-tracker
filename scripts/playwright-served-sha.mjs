/**
 * playwright-served-sha.mjs — fail-closed served-SHA check for QA runs (#1953 M0).
 *
 * Playwright starts the webServer before globalSetup, so the server is already
 * listening here. Fetch /version.json from the configured baseURL and compare
 * its commit with this checkout's HEAD (`EXPECTED_SERVED_SHA` overrides). A
 * mismatch aborts the whole run: a worktree must never test another worktree's
 * server.
 */
import { execFileSync } from 'node:child_process';

function checkoutSha() {
  const fromEnv = String(process.env.EXPECTED_SERVED_SHA || '').trim();
  if (fromEnv) return fromEnv;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function matches(served, expected) {
  return served === expected || served.startsWith(expected) || expected.startsWith(served);
}

export default async function globalSetup(config) {
  const projectUse = config.projects?.[0]?.use || {};
  const baseURL = String(projectUse.baseURL || process.env.PLAYWRIGHT_TEST_BASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  if (!baseURL) throw new Error('playwright served-SHA: no baseURL configured');

  const expected = checkoutSha().toLowerCase();
  if (!expected) {
    throw new Error('playwright served-SHA: cannot resolve checkout HEAD; set EXPECTED_SERVED_SHA');
  }

  const url = `${baseURL}/version.json`;
  const res = await fetch(url, {
    headers: { 'cache-control': 'no-cache' },
    signal: AbortSignal.timeout(10000),
  }).catch((err) => {
    throw new Error(`playwright served-SHA: cannot reach ${url}: ${err?.message || err}`);
  });
  if (!res.ok) {
    throw new Error(
      `playwright served-SHA: ${url} returned HTTP ${res.status} (server must expose /version.json)`,
    );
  }
  const body = await res.json().catch(() => {
    throw new Error(`playwright served-SHA: ${url} did not return JSON`);
  });
  const served = String(body?.commit || '').trim().toLowerCase();
  if (!served) {
    throw new Error(`playwright served-SHA: ${url} has no commit field`);
  }
  if (!matches(served, expected)) {
    throw new Error(
      `playwright served-SHA: MISMATCH on ${baseURL} — server serves ${served}, checkout is ${expected}; refusing to test another worktree's server`,
    );
  }
  console.log(`[playwright] served SHA ${served.slice(0, 12)} matches checkout ${expected.slice(0, 12)} on ${baseURL}`);
}
