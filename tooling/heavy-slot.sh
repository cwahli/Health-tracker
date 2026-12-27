#!/usr/bin/env bash
# heavy-slot.sh — Health-tracker entry point onto the ONE shared heavy-job pool.
#
# #1953 M0 / #1963: Health-tracker used to carry its own copy of the legacy
# /tmp/heavy-slot single lock, so its jobs did not queue with sage-prototypes
# jobs. This wrapper delegates to the canonical pool at
# sage-prototypes/tooling/lib/heavy-slot.sh (override with HEAVY_SLOT_POOL) and
# shares its ~/.fleet/slots holder pool and tooling/fleet/slots.json config.
#
# CLI kept compatible with the legacy script:
#   tooling/heavy-slot.sh run --name <job> [--ttl <minutes>] [--wait <seconds>]
#                             [--slots <n>] -- <command...>
#   tooling/heavy-slot.sh status [name]
#   tooling/heavy-slot.sh selftest
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

POOL="${HEAVY_SLOT_POOL:-}"
if [ -z "$POOL" ]; then
  for cand in \
    "$HOME/sage-prototypes/tooling/lib/heavy-slot.sh" \
    "$ROOT/../sage-prototypes/tooling/lib/heavy-slot.sh"; do
    if [ -f "$cand" ]; then
      POOL="$cand"
      break
    fi
  done
fi
if [ -z "$POOL" ] || [ ! -f "$POOL" ]; then
  echo "heavy-slot: shared pool not found (looked in \$HOME/sage-prototypes and sibling sage-prototypes; set HEAVY_SLOT_POOL)" >&2
  exit 1
fi

# One config for every repo: the shared pool's slots.json unless overridden.
if [ -z "${SLOTS_FILE:-}" ]; then
  SHARED_ROOT="$(cd "$(dirname "$POOL")/../.." && pwd)"
  if [ -f "$SHARED_ROOT/tooling/fleet/slots.json" ]; then
    SLOTS_FILE="$SHARED_ROOT/tooling/fleet/slots.json"
    export SLOTS_FILE
  fi
fi

# Legacy env names still honoured by the pool.
if [ -n "${HEAVY_SLOT_DIR:-}" ] && [ -z "${FLEET_DIR:-}" ]; then
  FLEET_DIR="$(dirname "$HEAVY_SLOT_DIR")"
  export FLEET_DIR
fi
if [ -n "${HEAVY_SLOT_LOG:-}" ] && [ -z "${SLOT_HISTORY_LOG:-}" ]; then
  SLOT_HISTORY_LOG="$HEAVY_SLOT_LOG"
  export SLOT_HISTORY_LOG
fi

ARGS=()
if [ "${1:-}" = "run" ]; then
  ARGS+=("run")
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --ttl)
        [ $# -ge 2 ] || { echo "heavy-slot: --ttl needs a value in minutes" >&2; exit 2; }
        ARGS+=("--ttl-min" "$2")
        shift 2
        ;;
      --ttl-min)
        [ $# -ge 2 ] || { echo "heavy-slot: --ttl-min needs a value in minutes" >&2; exit 2; }
        ARGS+=("--ttl-min" "$2")
        shift 2
        ;;
      --)
        ARGS+=("$@")
        break
        ;;
      *)
        ARGS+=("$1")
        shift
        ;;
    esac
  done
else
  ARGS=("$@")
fi

exec bash "$POOL" ${ARGS[@]+"${ARGS[@]}"}
