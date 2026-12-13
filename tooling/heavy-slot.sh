#!/usr/bin/env bash
# heavy-slot.sh — SP3 (DELAY-AUDIT §SP3, SR-26/SR-33): one heavy-job slot per
# host, with an owner, a TTL, a reported queue, and a lock history.
#
# Heavy = Chromium/browser batteries, builds, full gates, git gc, janitor
# sweeps. Two heavy jobs at once on this 2-vCPU box are what produced the
# Dec 06 OOM (chrome-headless killed) and the 55-minute gc fights: the jobs
# did not queue, they collided. This wrapper is the queue:
#
#   heavy-slot.sh run --name <job> [--ttl <minutes>] [--wait <seconds>]
#                     [--slots <n>] -- <command...>
#
#   - Acquires a flock slot (default 1 per host; VPS2 Chromium capacity is
#     2 under SR-26, so --slots 2 is a caller decision, recorded in the log).
#   - If every slot is busy the job QUEUES: it registers in a queue directory,
#     posts its position (stdout + history log), and starts automatically
#     when a slot frees. Waiting longer than --wait exits 75 (EX_TEMPFAIL),
#     the same "wait, don't count as failure" signal the publish lock uses.
#   - The holder writes an owner sidecar (name, pid, start, TTL). A holder
#     that outlives its TTL is terminated and the history log says so; a
#     next acquirer that finds a dead holder's sidecar reports it as stale
#     instead of waiting on a ghost.
#   - Every acquire/queue/release/TTL event lands in the history log, which
#     is the SP3 exit evidence ("no hold over its TTL").
#
#   heavy-slot.sh status     # who holds what, who is waiting
#   heavy-slot.sh selftest   # planted proofs: queued second job starts after
#                            # the first; an over-TTL holder is reaped
#
# Lock files live in /tmp ($HEAVY_SLOT_DIR), which is per-host by nature —
# the SR-33 host-neutral property: the same path is correct on every host
# because flock locks are local. The host-neutral Chromium lock name for
# the older flock callers is /tmp/chromium.lock (see DELAY-AUDIT SP3 note).
set -u

SLOT_DIR="${HEAVY_SLOT_DIR:-/tmp/heavy-slot}"
HISTORY_LOG="${HEAVY_SLOT_LOG:-$HOME/.local/share/box-hygiene/heavy-slot.log}"
mkdir -p "$SLOT_DIR/queue" "$(dirname "$HISTORY_LOG")" 2>/dev/null

command -v flock >/dev/null 2>&1 || { echo "heavy-slot: flock not found — refusing to run unguarded" >&2; exit 1; }

# 9>&- everywhere a child is spawned: fd 9 is the flock. If the command, the
# watchdog, or even a `tee` inherits it, the lock stays held after this
# wrapper exits — the queued job then waits on a ghost (measured in selftest).
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$HISTORY_LOG" 9>&-; }

sanitize() { printf '%s' "$1" | tr -cd 'A-Za-z0-9._-' | cut -c1-40; }

owner_info() { # $1=ownerfile -> echoes "name pid started"
  [ -f "$1" ] || return 0
  awk -F= '/^name=/{n=$2} /^pid=/{p=$2} /^started=/{s=$2} END{print n, p, s}' "$1" 2>/dev/null
}

report_stale_owners() { # once, before queueing: name the dead, don't wait on ghosts
  local f info name pid started
  for f in "$SLOT_DIR"/slot-*.owner; do
    [ -f "$f" ] || continue
    info=$(owner_info "$f"); name=${info%% *}; rest=${info#* }; pid=${rest%% *}; started=${rest#* }
    if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
      log "STALE-REPORT slot=${f##*-} previous=$name pid=$pid started=$started holder process is gone"
    fi
  done
}

queue_position() { # $1=our queue file basename -> 1-based position by mtime, 0 if absent
  local base="$1" f i=0
  for f in $(ls -1tr "$SLOT_DIR/queue" 2>/dev/null); do
    i=$((i + 1))
    [ "$f" = "$base" ] && { echo "$i"; return; }
  done
  echo 0
}

# Globals set by acquire(): SLOT_I, QUEUE_FILE
acquire() { # $1=name $2=slots $3=wait_sec
  local name="$1" slots="$2" wait_sec="$3" i deadline qbase pos
  report_stale_owners
  deadline=$(( $(date +%s) + wait_sec ))
  QUEUE_FILE=""
  while :; do
    for i in $(seq 1 "$slots"); do
      exec 9>"$SLOT_DIR/slot-$i.lock"
      if flock -n 9; then
        SLOT_I="$i"
        printf 'name=%s\npid=%s\nstarted=%s\nttl_min=%s\nslot=%s\n' \
          "$name" "$$" "$(date +%s)" "$TTL_MIN" "$i" > "$SLOT_DIR/slot-$i.owner"
        return 0
      fi
      exec 9>&-
    done
    if [ "$(date +%s)" -ge "$deadline" ]; then
      [ -n "$QUEUE_FILE" ] && rm -f "$QUEUE_FILE"
      log "TIMEOUT name=$name wait_s=$wait_sec (exit 75: still busy on every slot)"
      return 75
    fi
    if [ -z "$QUEUE_FILE" ]; then
      qbase="$(printf '%06d' "$$")-$name"
      QUEUE_FILE="$SLOT_DIR/queue/$qbase"
      : > "$QUEUE_FILE"
      pos=$(queue_position "$qbase")
      log "QUEUED name=$name position=$pos wait_up_to=${wait_sec}s"
    fi
    sleep 2
  done
}

cmd_run() {
  local name="" ttl_min=60 wait_sec=1800 slots=1
  while [ $# -gt 0 ]; do
    case "$1" in
      --name) name=$(sanitize "${2:-job}"); shift 2 ;;
      --ttl) TTL_MIN="${2:-60}"; ttl_min="$TTL_MIN"; shift 2 ;;
      --wait) wait_sec="${2:-1800}"; shift 2 ;;
      --slots) slots="${2:-1}"; shift 2 ;;
      --) shift; break ;;
      *) echo "heavy-slot: unknown option $1" >&2; exit 2 ;;
    esac
  done
  [ -n "$name" ] || name="job"
  TTL_MIN="$ttl_min"
  [ $# -gt 0 ] || { echo "heavy-slot: no command after --" >&2; exit 2; }

  acquire "$name" "$slots" "$wait_sec" || exit $?
  local started_epoch
  started_epoch=$(awk -F= '/^started=/{print $2}' "$SLOT_DIR/slot-$SLOT_I.owner")
  [ -n "$QUEUE_FILE" ] && rm -f "$QUEUE_FILE"
  log "ACQUIRE name=$name slot=$SLOT_I pid=$$ ttl_min=$ttl_min slots=$slots"

  local fired_flag
  fired_flag=$(mktemp)
  setsid "$@" 9>&- &
  local cmd_pid=$!
  local watchdog_pid=""
  if [ "$ttl_min" != "0" ]; then
    local ttl_secs
    ttl_secs=$(awk -v m="$ttl_min" 'BEGIN{printf "%d", m*60}')
    # stdout/stderr to /dev/null: an orphaned watchdog sleep must never hold
    # a caller's pipe (ssh/cron) open after the wrapper has finished.
    (
      sleep "$ttl_secs"
      if kill -0 "$cmd_pid" 2>/dev/null; then
        printf 'x' > "$fired_flag"
        # shellcheck disable=SC2046
        kill -TERM -- "-$cmd_pid" 2>/dev/null || kill -TERM "$cmd_pid" 2>/dev/null
        sleep 5
        kill -KILL -- "-$cmd_pid" 2>/dev/null || kill -KILL "$cmd_pid" 2>/dev/null
      fi
    ) 9>&- >/dev/null 2>&1 &
    watchdog_pid=$!
  fi
  trap 'kill -TERM -- "-$cmd_pid" 2>/dev/null; exit 130' INT TERM
  wait "$cmd_pid"; local rc=$?
  trap - INT TERM
  [ -n "$watchdog_pid" ] && kill "$watchdog_pid" 2>/dev/null
  local held=$(( $(date +%s) - started_epoch ))
  rm -f "$SLOT_DIR/slot-$SLOT_I.owner"
  if [ -s "$fired_flag" ]; then
    log "TTL-EXCEEDED name=$name slot=$SLOT_I held_s=$held ttl_min=$ttl_min terminating pid=$cmd_pid"
    rc=124
  else
    log "RELEASE name=$name slot=$SLOT_I held_s=$held rc=$rc"
  fi
  rm -f "$fired_flag"
  exec 9>&-
  exit "$rc"
}

cmd_status() {
  local found=0 f i info name pid started age now
  now=$(date +%s)
  for f in "$SLOT_DIR"/slot-*.owner; do
    [ -f "$f" ] || continue
    found=1
    info=$(owner_info "$f"); name=${info%% *}; rest=${info#* }; pid=${rest%% *}; started=${rest#* }
    age=$(( now - ${started:-now} ))
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then state="held"; else state="STALE (holder gone)"; fi
    echo "slot-${f##*-}: $state name=$name pid=$pid age_s=$age"
  done
  [ "$found" = 0 ] && echo "slot-1: free (no owner recorded)"
  local q
  q=$(ls -1 "$SLOT_DIR/queue" 2>/dev/null)
  if [ -n "$q" ]; then
    echo "queue:"
    echo "$q" | while read -r x; do echo "  waiting: $x"; done
  else
    echo "queue: empty"
  fi
}

cmd_selftest() {
  local tmp pass=0 fail=0
  tmp=$(mktemp -d)
  export HEAVY_SLOT_DIR="$tmp/slots" HEAVY_SLOT_LOG="$tmp/history.log"
  mkdir -p "$HEAVY_SLOT_DIR/queue"
  local order="$tmp/order" hist="$HEAVY_SLOT_LOG"
  check() { # $1=label $2=0/1
    if [ "$2" = 0 ]; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi
  }

  # Planted proof 1+2: a second job queues (position posted) and starts
  # automatically only after the first releases the slot.
  "$0" run --name selftest-first --ttl 5 --wait 20 -- \
    bash -c "echo first-start >>'$order'; sleep 4; echo first-end >>'$order'" &
  local first_pid=$!
  sleep 1
  "$0" run --name selftest-second --ttl 5 --wait 30 -- \
    bash -c "echo second-ran >>'$order'" &
  local second_pid=$!
  sleep 1
  grep -q "QUEUED name=selftest-second position=1" "$hist" 2>/dev/null
  check "second heavy job queues and posts position=1" $?
  wait "$second_pid"; local second_rc=$?
  wait "$first_pid"; local first_rc=$?
  check "queued job exits 0 after starting" "$([ "$second_rc" = 0 ] && echo 0 || echo 1)"
  local seq
  seq=$(paste -sd, "$order" 2>/dev/null)
  [ "$seq" = "first-start,first-end,second-ran" ]
  check "second job started only after first released (order: $seq)" $?

  # Planted proof 3: an over-TTL holder is reaped within the set time and
  # the slot is usable again immediately after.
  local t0_secs el rc
  t0_secs=$(date +%s)
  "$0" run --name selftest-orphan --ttl 0.05 --wait 10 -- sleep 60 >/dev/null 2>&1
  rc=$?
  el=$(( $(date +%s) - t0_secs ))
  [ "$rc" = 124 ] && [ "$el" -lt 20 ]
  check "ORPHAN holder reaped at TTL (rc=$rc after ${el}s, wanted 124 in <20s)" $?
  grep -q "TTL-EXCEEDED name=selftest-orphan" "$hist" 2>/dev/null
  check "TTL reaping is reported in the lock history" $?
  "$0" run --name selftest-after --ttl 1 --wait 5 -- true >/dev/null 2>&1
  check "slot is usable again after the reaped holder" $?

  rm -rf "$tmp"
  if [ "$fail" = 0 ]; then
    echo "heavy-slot: selftest ok — $pass planted case(s) pass (queue+autostart, TTL reap, reuse)"
    return 0
  fi
  echo "heavy-slot: selftest FAIL — $fail of $((pass + fail)) case(s) failed" >&2
  return 1
}

case "${1:-}" in
  run) shift; cmd_run "$@" ;;
  status) cmd_status ;;
  selftest) cmd_selftest ;;
  *) echo "usage: heavy-slot.sh run --name <job> [--ttl <min>] [--wait <sec>] [--slots <n>] -- <cmd...>" >&2
     echo "       heavy-slot.sh status | selftest" >&2; exit 2 ;;
esac
