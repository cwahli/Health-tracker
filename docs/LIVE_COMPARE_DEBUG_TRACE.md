# Live Compare debug trace & HUD (Contract #934)

Live Compare ships a lightweight, always-on diagnostic trace for scans, the
voice WebSocket lifecycle, tracker/relock state, gyro aim and inventory counts.

## Server trace

`runLiveCompareScan` and `runLiveCompareScanStream` emit exactly one compact
single-line log per scan:

```
[LiveCompareScan:trace] {"scanId":"scan_...","primaryModel":"...","answeredModel":"...","failoverFrom":null,"failoverReason":null,"ttfiMs":null,"pass1Ms":812,"pass2Ms":null,"totalMs":812,"itemCount":4,"payloadKb":148.3,"error":null}
```

Stream / JSON `meta` carries `model`, `failoverFrom`, `ttfiMs`, `pass1Ms` and
`totalMs` (plus `pass2Ms`/degraded `error` where relevant). The route assigns
`scanId = scan_<uuid>`, returns it in the `X-Scan-Id` response header and
includes it on stream `error` events.

## Client ring buffer

`src/liveCompare/liveDebugTrace.ts` keeps the last 100 timestamped events.
Categories: `scan`, `voice`, `tracker`, `relock`, `gyro`, `inventory`, `system`.
Events cover:

- scan trigger reason, capture payload KB + sharpness, response status/scanId,
  first streamed item, `pass1_complete`, `pass2_complete`, JSON completion,
  `refine_enqueued`, `refine_start`, `refine_complete` (backfilled / upgraded /
  remaining coarse + completion), `refine_error`, retry scheduling,
  stream/HTTP errors;
- voice connect, `ready` model/voice, status frames, reconnect attempts,
  WebSocket close code/reason, errors, disconnect and give-up;
- tracker FPS, relock accepted/rejected status, confidence and inliers,
  best/last rejected candidate, gyro yaw/pitch and inventory counts.

## Debug drawer

The bug icon in the Live Compare header toggles a compact drawer with live
summary metrics (active scan model, last scan TTFI/total, voice model/state,
stored keyframes, accepted/rejected relocks + last rejection, gyro yaw/pitch,
tracker FPS, inventory counts), a reverse-chronological event log and
**Copy JSON** / **Download JSON** / **Clear** controls.

## Voice terminal errors

Server terminal error frames are emitted with `fatal: true` plus `reason` and
`model` (`setup-timeout`, `max-session`, `not-configured`, `failover-failed`,
`resume-failed`, `google-closed`, `connect-failed`, `not-ready`). The browser
client stops auto-reconnecting on fatal errors and shows
`Voice stopped: <reason>` instead of looping `Reconnecting…`.

## Auto-shared debug trace

Each overlay open creates a stable session id (`lc_<timestamp>_<rand>`). The
client fire-and-forget POSTs a sanitized trace (`{ sessionId, userAgent,
summary, events }`) to `POST /api/live-compare/debug-trace` ~4 s after a scan
completes/errors/times out, a voice drop or a rejected relock; closing the
overlay flushes immediately with `keepalive`/`sendBeacon`. Base64/image blobs
are stripped and payloads are capped at 150 KB (oldest events dropped).

The debug drawer shows the short session id, the last auto-sync status
(`Synced HH:MM:SS`) and a **Sync Now** button. The server keeps the last 20
sessions in memory and persists them under `/tmp/live-compare-debug-traces/`
(0600 files, pruned to 20), logs one compact
`[LiveCompareDebug:sync] {sessionId,scanCount,acceptedRelocks,rejectedRelocks,lastError,lastModel,lastTotalMs}`
line per sync, and exposes `GET /api/live-compare/debug-trace/latest` (latest
trace + recent index) and `GET /api/live-compare/debug-trace/:sessionId`.
All three routes use the same-origin/loopback/`X-Bug-Api-Token` guard as bug
snapshots.

## HUD stacking

The top HUD is a single absolute flex column (`top-3`, `z-30`): scan/refining/
last-scan badges on the left and the `items mapped` toggle on the right, with
retry/voice-error/voice-reconnect pills stacked below so they never overlap.

## Merge record

Landed in PR #963 (squash recovery after the merge commit omitted the branch
body declarations): multi-shelf activation fix, 15 s/25 s client scan
watchdog, 10 s server Pass-1 stall failover and auto-shared debug trace.

Landed in PR #966 (squash recovery after the merge commit omitted the branch
body declarations): OpenKodo `deepseek-v4.1-flash-1214` primary scan model,
bilingual/synonym inventory dedupe + drift-tolerant merge, `knownLabels`
prompt reuse and the HUD header/voice-pill truncation fix.
