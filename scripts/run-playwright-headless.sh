#!/usr/bin/env bash
# scripts/run-playwright-headless.sh
# Headless Playwright test runner with container & Termux optimizations

set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

FILTER="${1:-}"

export CI="${CI:-1}"
# #1953 M0: no shared port 3000; playwright.config.ts picks a free port and
# verifies the served SHA. Use an explicit PLAYWRIGHT_TEST_BASE_URL only when
# pointing at an already-running server (its SHA is still verified).
if [ -n "${PLAYWRIGHT_TEST_BASE_URL:-}" ]; then
  export PLAYWRIGHT_TEST_BASE_URL
fi

echo "=========================================================="
echo " [Playwright Runner] Running tests headlessly..."
echo " Filter: ${FILTER:-all}"
echo " Base URL: ${PLAYWRIGHT_TEST_BASE_URL:-auto (ephemeral port, served SHA verified)}"
echo "=========================================================="

if [ -n "$FILTER" ]; then
  npx playwright test "$FILTER" --reporter=list
else
  npx playwright test --reporter=list
fi
