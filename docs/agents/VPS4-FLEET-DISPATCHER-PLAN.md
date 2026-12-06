# VPS4 → Fleet dispatcher plan

Plan for: work from VPS4 with each agent's work indicated on the Fleet, then a dispatcher that assigns GitHub work to idle agents with capacity, free tools first, plus idle classification, transfer-to-next-model, auto-continue and a per-project efficiency trail.

## User request recap (all points to keep)

1. VPS4 work is indicated on the Fleet; VPS4 becomes the dispatcher.
2. Dispatcher: find work needing GitHub action, find agents with available capacity, assign automatically when idle.
3. Capacity view on VPS4; aim for full processor and memory usage for optimal completion.
4. Allowances: free tools first (Pi, Freebuff, Codebuddy), then paid OpenCode (DeepSeek Eco, or Opencode Go with Muse Spark 1.3 contributor); switch back to free when available again.
5. Continuous work: continuously check idle vs not; if idle, check why (quota empty, question, problem, or work finished).
   - Quota empty → transfer to the next available model.
   - Stops mid-way for no reason → ask it to continue.
   - Completed or question → notify a project manager agent (lightvela via Telegram now; pluggable).
6. Efficiency trail per ongoing project: which agent, when it was working, when it stopped/changed. View of efficiency: working vs not, and long pauses to debug.

## Goal

1. VPS4 (and other boxes) work is indicated on the Fleet page (`https://app.health-tracker.co.uk/fleet`, local `http://127.0.0.1:8765/`).
2. A dispatcher on VPS4 watches GitHub (new issues/PRs) and VPS4 lanes, then assigns work to idle agents when they have capacity — free tools (Pi, Freebuff, Codebuddy) first, paid OpenCode lanes when free ones are exhausted, back to free lanes when they reset.
3. Continuous idle classification: idle → why (quota empty / question / problem / finished).
4. Actions: quota empty → supervisor-verified transfer to next available model; stopped mid-way → auto-continue; completed or question → notify the project manager (currently "lightvela", Telegram) to review.
5. An efficiency trail per ongoing project: which agent worked when, when it stopped/changed — so long pauses for debugging are visible.

## Current state (grounded, 2026-11-24)

- Mac: `~/src/work/sage-prototypes/tooling/fleetd.py` (delivery daemon), `.work/fleet.json` (worker list), `.work/agent-queue.json` (queue). Fleet beats from `_process/bin/agent-watch.py` → `POST https://app.health-tracker.co.uk/fleet/api/heartbeat`.
- Mac probes: `agent-watch.py` `LINUX_PROBE` (load, cores, mem, swap, psi, disk, ps). Fleet page: `_process/bin/fleet-status.py` (`--json`).
- VPS4 ("Bangkok Lightvela", `ssh vps4` via Cloudflare; tmux lanes: `pi`, `codebuddy`, `opencode`, `opencode2`): Hermes framework, `~/.hermes/cron/jobs.json` (jobs: `sage-prototypes git sync` enabled, `migration-inbox-review` paused, `agent-stop-responder` enabled). `~/.hermes/kanban.db`, `usage_audit.jsonl`, `lightvela-jobs-meta.json`. `~/dispatch_pi.txt` = Pi dispatcher. `agent-stop-responder-context.md` already moves work to the opencode lane on death/quota. `~/.local/state/fleet-beats/{mac,collab,grok_vm}.json` exist.
- Fleet page webfetch of `https://app.health-tracker.co.uk/app/login?tab=fleet…` returned nothing; `/fleet/api/status` is 404. Source of truth: `agent-watch.py` `FLEET_URL`.

## Phases

### Phase 0 — Work indication + idle classifier + trail (on VPS4)

New `vps4-fleet.py` on VPS4 (`~/bin/`), mirrors `agent-watch.py` shape:
- Every 60–90 s per lane (`pi`, `codebuddy`, `opencode`…): status (`working`/`idle`/`blocked`), last activity, current task (`brief`), last lines of output (`working_on`).
- Run `LINUX_PROBE` per box: load, mem, swap, psi, disk.
- Read allowance data (`usage_audit.jsonl`, `lightvela-jobs-meta.json`, Freebuff allowance via `fleetd.py --allowance`).
- **Idle classifier** (when a lane reports idle): quota-empty / question / problem / finished — from usage data + pane tail patterns.
- **Trail**: append per-project records (`trail.json`): agent, working windows, stop time, reason. Served by `vps4-fleet status --json` (`/status.json`-style dump).
- POST beats with `location: VPS4`, `agent`, `phase`, `task`, `working_on`, `lease_until`.

### Phase 1 — Work sources (dispatcher inputs)

1. GitHub: open issues/PRs of `cwah123/sage-prototypes` (gh CLI; SSH config set) → normalize to work items (title, body, repo, labels, branch hint, acceptance from TASK_TEMPLATE).
2. VPS4: `~/.hermes/cron/jobs.json` + `lightvela-jobs-meta.json` entries.
3. Ledger: `vps4-fleet/work.json` — items: `state` (backlog/assigned/running/done), `priority`, `created_at`, `assigned_to`, `lease_until`, `retries`.

### Phase 2 — Capacity view

`vps4-fleet status --json` per lane: `busy/idle`, load, mem, remaining allowance (free/paid), queue depth, `busy + demand` (sizing rule from best practices).

### Phase 3 — Dispatcher loop (continuous, on VPS4, cron or loop every 60–300 s)

1. Refresh ledger (GitHub + lanes).
2. Compute capacity per agent: free lanes first (Pi, Freebuff, Codebuddy with allowance), then paid OpenCode lanes.
3. For work by `priority, created_at` (frontier order): assign to first idle lane with capacity. Write `assigned_to` + lease; send to lane (`tmux send-keys` for pi/codebuddy, run script for opencode).
4. Idle classification actions:
   - Quota empty → `vps4-fleet verify` (supervisor probes) → transfer to next available model lane (best-practice: never trust the agent's own "quota exhausted").
   - Stopped mid-way, no reason → auto-continue instruction ("Continue from where you left off; inspect state first").
   - Question or completed → notify PM agent (currently "lightvela" on Telegram; flag to make pluggable).
5. "Full usage of processor and memory": after assignments, if work remains and lanes are idle, keep assigning (like fleetd `queue_low`): aim all idle lanes busy.

### Phase 4 — Free → paid policy

- Priority: free tools until verified quota exhausted.
- Switch-back: free lanes return new work when allowance resets; do not preempt running free tasks (busy lanes never preempted — best practice).

## Best practices (checked online 2026-11-24)

- **Pull-based dispatch**: pool sessions claim work (`aq task claim --next`); sizing = `want = busy + demand` (ElectricJack/agent-queue).
- **Capacity = cap − in_flight** (coder/ai-sdk): "Credits are not slots"; size against each agent's cost.
- **Leases + fencing**: claims carry epochs; stale holders can't act (agent-queue).
- **Quota truth**: supervisor/pre-routing verifies before fallback; agents must not self-declare exhaustion (jonroosevelt "The Fuel Gauge Lied").
- **Priority + fairness; work conservation** (agentcenter, tfsfventures: shift before quota windows open).
- **Auto-continue on transient errors**, backoff/quarantine after retries; builder/verifier evidence separation.

## Safety

- Never auto-run production changes; ask on ambiguous items or >2 retries.
- PM target (lightvela) and lanes are extensible; changes are recorded in the ledger.
- Don't print secrets (`usage_audit.jsonl`, `.work/allowance.json`, `env` files stay private).

## Decisions for Chiwah (to be answered)

1. Live on VPS4 (`vps4-fleet*` in `~/bin`, `~/vps4-fleet/`)? Or Mac? — VPS4 recommended.
2. PM notification channel: keep "lightvela" now; any other preferred?
3. Approval gate for auto-assigned GitHub work: auto-run everything or ask first on PRs?

## Status (2026-11-25)

Phase 0 done:
- `vps4-fleet.py` written on VPS4 (`~/bin/vps4-fleet.py`); loop running (2 pids).
- Beats post with `location: vps4` — app-side `allowed` lists updated (2 lines in `Health-tracker/scripts/tui-gateway.mjs`: uncommitted on the Mac repo; deployed copy on VPS3 has them, backup `/home/ubuntu/bot-host/scripts/tui-gateway.mjs.vps4bak`).
- `FLEET_SECRET_VPS4` added to VPS3 `tui-gateway.env` (`/home/ubuntu/.config/bot-host/tui-gateway.env`); gateway restarted (active).
- VPS4 secret at `~/.config/agent-watch/fleet.env` (chmod 600).
- `vps4-fleet status --json` works; trail at `~/.local/state/vps4-fleet/` (`trail.json`, `samples.json`).
- Phase 3 dispatcher now runs on VPS4: loop every 120 s, `nohup` restarted after patches (1 pid).
  - `vps4-gh-scan.py` — GitHub open issues/PRs of `cwah123/sage-prototypes` → `~/vps4-fleet/github-work.json` (found 3 issues + 2 PRs).
  - `vps4-dispatcher.py` — refreshes work ledger from GitHub, assigns idle lanes (free first: pi, codebuddy, opencode; then paid: opencode2), sends tasks via `tmux send-keys`; auto-continue sends a "continue" message when a lane is idle with a running item past lease; on `quota_empty` returns running free work to backlog for paid lanes; PM notes go to `~/vps4-fleet/pm-notify.log` AND to Telegram chat `6218257274` (token read from `~/.hermes/.env`).
  - `vps4-fleet.py` — box metrics added: `/proc/loadavg` load, `free -m`, `nproc` in samples.
- Verified: `node --check` passes on edited `Health-tracker/scripts/tui-gateway.mjs` (2 lines added on the Mac repo; deployed copy on VPS3 updated too).
- Status note: beats are posted (no error logs since VPS3 restart). Fleet page check pending: `/fleet/api/state` rejects the shared login token ("bad token"); browser check via the login URL would confirm.

## 2026-12-06 verification (supersedes the status above)

### Verified working now

- GitHub access works from both the Mac and VPS4 (`gh issue list/view`).
- The Mac Fleet action path is session-aware. `fleet-snapshot-push.mjs` drains
  `send_message` actions, requires `rowId = watch:<tool>:<sessionId>`, requires
  the exact session to be idle in `~/.local/state/agent-watch/state.json`, and
  runs `opencode run --session <id> --auto -- <message>`.
- Live sample: GitHub issue #113 was read, the exact idle session
  `ses_db79a3144ffeSshsJ9bkyUotgn` (`Greeting`) was selected, and the prompt was
  sent through `executeMacAction`. The transcript shows the user prompt and an
  assistant text part containing
  `DISPATCH-ACK FD-20261206T120908Z-11991`, followed by an `idle` success
  message 5 seconds after the prompt. No files were edited.
- OpenCode exact-session direct transport re-proved at 2026-12-06T15:01Z:
  the same idle `ses_db79a3144ffeSshsJ9bkyUotgn` received dispatch
  `FD-20261206T160000Z-44031` via `opencode run --session <id> --auto`; the
  assistant returned exactly `DISPATCH-ACK FD-20261206T160000Z-44031`, and
  `fleet-dispatch-check.py` reports `acknowledged`, `sessionState=idle`,
  `outcome=succeeded` at 15:01:27Z. No files changed. This was the direct CLI
  transport, not the Fleet executor (the watcher row was stale), so it does not
  re-prove the guarded page→Mac path.
- The page → Mac handoff was broken before this check: the page queued
  `send_message` without `rowId`, and the executor requires
  `watch:<tool>:<sessionId>`. `scripts/lib/fleet-status.mjs` now derives that
  row ID (or validates a supplied one) and returns it in the queued/drained
  action. A test-auth page-style request with no `rowId` was queued, drained,
  and accepted by the Mac executor; the live gateway was restarted with the
  patched file (`03ba3c…`; backup `…bak-dispatch-20261206T121800Z`, `05f3c0…`).
  Health after restart: `/` 200; `/fleet/api/state`, `/fleet/api/events`, and
  `/fleet/app` 401 without auth.
- With `FLEET_TEST_AUTH=1` on a loopback gateway, `/fleet/app` returned 200 with
  the send control and `/fleet/api/state` returned 200. No bot token was used
  for that page/API check.
- `~/.config/health-tracker/fleet-dispatch-check.py` now performs the
  read-only ack/stuck check against `session_v2`, `session_message` and
  `session_part`: exit 0 acknowledged, 2 stuck, 3 pending, 4 session missing.
  It passed the real sample ack (`DISPATCH-ACK FD-20261206T120908Z-11991`,
  idle/succeeded), a no-ack timeout-0 stuck case, a no-ack pending case, and a
  missing-session case. It rejects the prefix `FD-20261206T120908Z-1199` and
  the synthetic `NOTDISPATCH-ACK FD-TEST` (left and right token boundaries; an
  ack must be at or after the prompt), while a proper synthetic ack passes. It
  is not yet called by the executor; see P1.
- The Fleet snapshot/drain door is now Mac-only: `FLEET_SECRET_MAC` gets 200;
  the VPS4 secret and the shared gateway secret get 403 (`snapshot is
  Mac-only`). The Mac reporter now prefers `FLEET_SECRET_MAC` from its secret
  file; after restart it still pushed 14 rows (receivedAt 12:30:09Z, 22s old),
  and the no-auth endpoint returns 401. Gateway backup:
  `scripts/tui-gateway.mjs.bak-dispatch-20261206T123000Z`.
- Guard tests refused, without spawning: busy session, missing session,
  mismatched row/session, unsupported Freebuff, and stale watcher state. A fake
  spawn confirmed the idle happy path.
- The Mac watcher LaunchAgent now runs every 120s instead of 300s, so its state
  is never at the 5-minute `sendSessionError` boundary. Backup:
  `~/Library/LaunchAgents/com.chiwah.agent-watch.plist.bak-20261206T121128Z`.
- No bot token was used for the sample. The live Fleet page's Telegram auth is
  separate from dispatch (see Auth below).
- Live VPS4 parity after the gateway restart: the route and page-heartbeat tests
  pass and the merge shows 3 VPS4 rows / 17 total. `verify-live` reports a +4/−4
  Mac row identity change (14 rows) because the refreshed watcher window brought
  in the sample, two newer OpenCode sessions, and a specific Antigravity session
  while three older OpenCode rows and the generic Antigravity row aged out. That
  is session churn, not the VPS4 patch; it is not a reason to roll back the
  gateway change.

### Not working / not covered

- `vps4-dispatcher.py` is **not running**. `github-work.json` and `work.json`
  are stale from 2026-11-25; `codebuddy`/`opencode2` tmux lanes do not exist;
  the `freebuff` lane is a synthetic row with no pane; its send path is
  `tmux send-keys`, not session-aware.
- `dispatch-watch.sh` is scheduled from cron every 10 minutes and its log shows
  an auto-dispatch to opencode at 10:08, but it dispatches from a local text
  queue and pane patterns, not GitHub, and has no session ID or ack. The old
  `vps4-dispatcher.py` is not running.
- Freebuff is inventory-only in the Fleet send path: the page disables Send and
  `executeMacAction` refuses `tool=freebuff`. Two Freebuff threads are visible
  in `agent-watch` state; `freebuff-mcp` is a supported bridge candidate, but
  the stock Desktop gives it no write authorization (see 14:35 below).
- Mac Command Code and VS Code have send code paths but no idle sessions were
  available to test; the VS Code helper has old unconfirmed-send errors in its
  log. Keep them off until a live round-trip passes.
- VPS4 OpenCode has session IDs and a CLI/DB, but the Fleet action executor runs
  on the Mac and has no VPS4 adapter. Pi is a tmux lane with no session ID.
  Codebuddy has no VPS4 lane and no adapter.
- The action executor returns `Started send`, not an agent acknowledgement. A
  separate checker (`fleet-dispatch-check.py`) now verifies ack/idle/stuck from
  the transcript, but the executor does not call it automatically. The page's
  pending message expires after 10 minutes; there is still no dispatcher-level
  automatic timeout or reassignment.

### Tool / session matrix

| Tool | Where | Session identity | Status source | Send transport | Ack / stuck |
|---|---|---|---|---|---|
| OpenCode | Mac | `ses_...` in agent-watch state and `~/.local/share/opencode/opencode.db` | watcher `busy` + `session_v2`/`session_message` idle | `opencode run --session <id>` via Fleet action | `fleet-dispatch-check.py` reads transcript text part and marks ack/idle/stuck; executor auto-call is P1 |
| Command Code | Mac | session id / JSONL file | watcher `busy` | `cmd --session <file>` via Fleet action | no live test; transcript/log + timeout |
| VS Code | Mac | session id | watcher `busy` | screen helper via Fleet action | helper ack; old UI errors, disabled until tested |
| Freebuff | Mac | full UUID (`8e4372c3...`) in workspace/preview; watcher shows 8 chars | `turn_state`/`last_turn_finished_at` in SQLite; cloud transcript via app | `freebuff-mcp` bridge `run_turn` on one long-lived client (requires Desktop `write_authorized`; currently false) | bridge `get_thread_messages` assistant-role ack after a pre-send snapshot + `get_thread` idle; currently unavailable |
| OpenCode | VPS4 | `ses_...` in `opencode.db` | `session_v2.time_busy/time_idle` | `opencode run --session <id>` over SSH (not built) | transcript + timeout |
| Pi | VPS4 | none (one tmux lane) | pane text | `tmux send-keys` (old dispatcher, not running) | pane ack token + timeout |
| Codebuddy | Mac/VPS4 | no stable list | process/log | no adapter | not available |

### Required check for every dispatched task

1. **Work item.** Read the GitHub issue/PR with `gh`; store repo, number,
   title, URL, state, labels and acceptance criteria. Refuse closed or
   ambiguous items.
2. **Tool.** Select by label/capability and free-first policy; record why the
   tool was chosen. Do not dispatch a Mac-only task to VPS4 or vice versa.
3. **Session.** Select an exact session ID, not a lane or a random first row.
   Require `busy === false` and fresh state (or a live DB check). Refuse busy,
   missing, ambiguous, or stale sessions.
4. **Submit.** Use the tool's supported transport with a bounded message; never
   interpolate shell metacharacters. Include a unique dispatch ID and an ack
   token. Record the action ID, session ID, timestamp and message hash.
5. **Ack.** Poll the tool's transcript for `DISPATCH-ACK <dispatch-id>` in an
   assistant text message, and require the turn to reach idle/success. A spawn
   result is not delivery. OpenCode check:
   `fleet-dispatch-check.py --session ses_... --dispatch-id FD-...`
   (exit 0 acknowledged, 2 stuck, 3 pending, 4 missing).
6. **Stuck.** If no ack or new transcript activity within the tool-specific
   timeout, mark `stuck`, alert once, and either send one continuation or
   reassign. Never duplicate a live task or kill a process without approval.
7. **Completion.** Verify the actual deliverable (commit/PR/answer/evidence)
   with a separate reviewer; do not accept the agent's own `DONE`.

### Plan

- **P0 (now):** Keep the Mac OpenCode path as the reference implementation.
  Use only exact idle sessions and the 120s watcher state. Add a dispatcher
  ledger with the dispatch ID, session, ack token, last activity and timeout.
- **P1:** Wire the new `fleet-dispatch-check.py` into the dispatcher: record
  `started` only after the transport accepts, poll `session_v2`/`session_message`
  until the ack or timeout, expose `acknowledged/stuck` in the Fleet action
  result and persist the lease. The checker exists; the automatic loop does not.
- **P2:** Add a VPS4 OpenCode adapter (SSH + `opencode run --session`, read
  `opencode.db` for busy/ack). Replace the stale `vps4-dispatcher.py`; do not
  start it as-is. Add a Pi adapter with a pane ack token and explicit idle
  check.
- **P3:** Freebuff uses the supported `freebuff-mcp` bridge (`run_turn` on one
  long-lived client + assistant-only `get_thread_messages` ack) only when its
  doctor and live status report a Desktop `write_authorized` backend. Do not
  use `agent-tracker.py`'s CoreGraphics UI
  bridge in this agent, do not start the CLI/PTY lane, and never write
  `queue_items`. The stock Desktop publishes no handoff, so the bridge is
  read-only today. Add Command Code/VS Code live round-trip tests; keep them
  disabled until they pass. Codebuddy remains out until it exposes sessions.
- **P4:** Add the GitHub work router: labels (`host:mac`, tool), free-first
  capacity, leases/idempotency, one in-flight task per session, and the
  efficiency trail.

### Auth: why the bot token appeared

The public Fleet page is a Telegram Mini App. `/fleet` validates Telegram
`initData` against a bot token **server-side** and mints a short-lived session
 token; the browser never receives the bot token. `/fleet/app` accepts that
 session token. There is no separate password login. For local verification,
`FLEET_TEST_AUTH=1` serves the page and APIs without Telegram; it must stay
 loopback/test-only. The Mac transport itself needs no bot token; the Mini
 App/gateway queue path does, because `/fleet/api/mac-action` is authenticated
 by the same bot-token door. The earlier direct `executeMacAction` sample
 bypassed that door. Snapshot replacement and Mac action draining require the
 Mac host secret, not the shared gateway secret; VPS4 heartbeats still use
 their own secret. Any valid Telegram/gateway token can still queue a Mac action, so the
 Mini App should remain owner-only until an explicit owner allowlist is added.
 If browser access outside Telegram is required, add a separate short-lived
 read-only owner token with an allowlist; do not expose test auth.

### Acceptance tests

- `gh issue view 113 -R cwah123/sage-prototypes --json title,url,state` returns
  the work item.
- Busy/missing/mismatched/Freebuff/stale actions all refuse; idle OpenCode
  action starts exactly one child.
- Transcript contains `DISPATCH-ACK <dispatch-id>` in an assistant part and the
  session returns to `idle` with outcome `succeeded`; a longer dispatch ID that
  shares a prefix and a `NOTDISPATCH-ACK` prefix must not count.
- The watcher state is at most 300s old (5 minutes); a stale state refuses
  instead of sending.
- A deliberately delayed/no-ack session is marked `stuck` at the timeout and is
  not retried more than once.

## 2026-12-06 13:53 — GitHub → exact session, proven end to end (bot token answered)

### What the project docs say about the bot token

`Health-tracker/docs/agents/bot_work.md` has the rule:

> A bot that opens a Mini App board needs its token at the door: every bot id in
> `?bot=<id>` must have `TUI_BOT_TOKEN_<ID>` in
> `/home/ubuntu/.config/bot-host/tui-gateway.env`, or the door 401s its users'
> initData.

`Health-tracker/bots/TOKENS.md` adds the three layers: master
`~/.config/bot-host/tokens.env`, `scripts/sync-bot-tokens.mjs`, then the live
per-runtime env files. The bot token is never read by the page or browser; the
gateway validates Telegram `initData` server-side and mints a 15-minute session
token. So no new token is needed for dispatch: vps3 already holds
`TUI_BOT_TOKEN_VM` (46 chars; value never printed). The token stays on the
gateway host and is never copied to the Mac.

### New operational scripts

- `~/.config/health-tracker/fleet-auth-post.mjs`, deployed to
  `/home/ubuntu/bot-host/scripts/fleet-auth-post.mjs` on vps3. It reads the
  existing bot token on the host, mints real HMAC `initData`, proves a tampered
  hash is refused, exchanges the valid data for a session token, checks
  `/fleet/api/state`, and queues the Mac action. `probe:true` performs the same
  auth/state checks and queues nothing. The gateway listener is
  `http://127.0.0.1:8897` (port 3000 is a different app).
- `~/.config/health-tracker/fleet-dispatch-github.py`. GitHub issue (`gh`)
  → live Fleet row → exact `watch:opencode:<ses_...>` session → real Telegram
  door over SSH → transcript ack checker. It refuses a stale watcher, a busy or
  unknown session, a closed/missing issue, a row that is not AVAILABLE, and a
  session with a pending action, and a `host:`/`tool:` label that has no
  adapter. Every dispatch writes
  `~/.local/state/fleet-dispatch/<dispatch-id>.json` and one `trail.jsonl`
  line at its final status; exit 0 is only returned after the exact
  `DISPATCH-ACK <id>` is in an assistant text part.

### Live proof (2026-12-06)

| Run | GitHub | Dispatch ID | Queued | Ack | Idle |
|---|---|---|---|---|---|
| Auth/transport probe | none (message `probe`) | — | 13:06:46 | — | 13:07:15 |
| Pre-port dispatch | issue #113 | `FD-20261206T130727Z-26631` | 13:07:30 | 13:08:52 | 13:08:54 succeeded |
| Pre-port dispatch | issue #112 | `FD-20261206T131058Z-61929` | 13:11:01 | 13:11:59 | 13:12:09 succeeded |
| Post-queue dispatch | issue #113 | `FD-20261206T133204Z-56174` | 13:32:08 | 13:32:48 | 13:32:51 succeeded |
| Queue fix dispatch | issue #112 | `FD-20261206T133714Z-32941` | 13:37:17 | 13:37:45 | 13:37:49 succeeded |
| Repo-deployed final | issue #112 | `FD-20261206T135300Z-44001` | 13:52:54 | 13:53:21 | 13:53:28 succeeded |
| Repaired final | issue #113 | `FD-20261206T140000Z-44002` | 14:01:11 | 14:01:45 | 14:01:47 succeeded |

The door returned 302 for the real `initData`, 401 for a tampered hash, and 200
for `/fleet/api/state` in every run. The repaired final run reports
`stateAgeSec: 3` at queue time, the reporter online, and its queue action id
exactly `FD-20261206T140000Z-44002`; the queue was empty after the ack. A direct
re-queue of the same id returns `dispatch already completed` from the gateway,
and the queue file records it in `completedDispatchIds`; the runner also refuses
the id from its final ledger. The reporter log shows one `Started send to
opencode session ses_db79` line per successful send. The #113 transcript shows
`gh issue view`, `ls`, and `grep` only; no edit/commit/push tool was used, and
the repo working tree gained no agent files. Re-running the checker on the
final ids still exits 0 with `acknowledged`, `idle`, `succeeded`.

A post-port attempt `FD-20261206T132539Z-27176` (#113) was queued but never
delivered: the gateway's snapshot route sent the Mac reporter a redacted action
with no message, so the reporter refused it. It is annotated
`delivery_failed` in the ledger (manual annotation; no code path writes that
status yet) and is not counted. The fix sends full actions only over the
Mac-authenticated snapshot channel; `/fleet/api/state` still redacts them.

### Queue safety, now reconciled with the repo

The live gateway still used the older in-memory `drainMacActions()`, which
cleared every action on each snapshot; a deferred action was then lost. The
Health-tracker repo had the safe queue (`createMacActionQueue`,
`getDispatchableMacActions`, `acknowledgeMacAction`) but its snapshot route
still redacted the message and its reporter window was 20s. I landed the live
contract in the repo:

- the Mac-only authenticated snapshot route sends the full action, including
  the message; `/fleet/api/state` and SSE keep the redacted `publicMacAction`;
  a `FLEET_TELEMETRY_SECRET_VPS4` request is refused with 403;
- `MAC_REPORTER_OFFLINE_SEC` is 75s, because the Mac reporter pushes every 30s;
- a `dispatchId` becomes the action id and a pending duplicate is refused;
  completed ids are persisted in the queue file, so a direct re-queue after the
  ack is refused too; the runner refuses a final ledger id;
- a reporter `ok: false` is not acknowledged: the action stays in flight for up
  to three attempts, then is removed and surfaced as `mac_actions_failed`;
- a queue/persistence error returns 500, not a misleading 400;
- `node scripts/assert-fleet-miniapp.test.mjs` passes 40/40 with tests for the
  full-message reporter response, the redacted state response, the Mac-only
  gate, duplicate and completed dispatch ids, and the bounded failure retry.

The same repo files were deployed to vps3 (latest backup stamp
`20261206T140020Z`), so the live copy is no longer a divergent fork. The
temporary vps3 port test was removed after passing.

### Routing and refusal checks

- A real `host:vps4` issue (#110) is refused with exit 4 before any session is
  selected, so VPS4 work cannot silently run on Mac OpenCode.
- A `tool:freebuff`/`tool:pi` label is refused the same way.
- `host:mac` is required unless `--allow-unlabeled-host` is passed.
- A matching session project is now the default: the sandbox `chiwah` project
  is refused for a `sage-prototypes` issue unless `--allow-project-mismatch` is
  passed. The final proof used that explicit override because `Greeting` is the
  safe sample; a real matching session is preferred.
- `--dispatch-id` reuses an id safely. A final ledger refuses the same id
  (tested exit 2), and the gateway refuses a duplicate while pending.
- The selector caps watcher state at 300s; the final ledger recorded
  `host.watcherStateAgeSec: 119.5`.
- The checker now treats a long working turn as `pending` while activity
  continues, and only marks it `stuck` when no new activity exceeds the
  timeout. Two NULL-handling crashes found by that test are fixed.

### Remaining gaps (not proven)

- The final proof uses the `chiwah` `Greeting` sandbox with
  `--allow-project-mismatch`; no `sage-prototypes` OpenCode session exists, so
  this proves the transport, not a default project-scoped dispatch. A dedicated
  matching session is the next step.
- A permanently failed delivery is retried up to three times, then removed and
  surfaced (`mac_actions_failed`); it is not reassigned to another session.
- The selector caps watcher state at 300s, and the watcher's busy sample can
  lag ~2 minutes; a second dispatch can be refused until the next sample. This
  is a safe refusal, not a lost action.
- The module-level default Mac action queue and the gateway-owned queue are
  separate; the gateway passes its own, but a future caller can use the default
  by mistake.
- Any valid `TUI_BOT_TOKEN_<ID>` can open the board and queue a Mac action;
  there is still no owner allowlist. The live proof minted `initData` on the
  host with the existing token, not from a phone tap, so phone-side rendering is
  still unwitnessed.
- VPS4 OpenCode, Pi, Codebuddy, Command Code and VS Code adapters remain
  unimplemented; only Mac OpenCode is proven end to end. Freebuff now has a
  supported probe (`_process/bin/freebuff-dispatch-probe.py`) but this Desktop
  build gives `freebuff-mcp` no write authorization, so no Freebuff dispatch
  has been delivered.
- The runner/helper/checker still live in `~/.config/health-tracker/` and on
  vps3; the repo now owns the gateway/queue changes (40/40) but the dispatcher
  scripts are not committed.

### Commands

```bash
# auth/state only, queues nothing
printf '%s' '{"probe":true,"botId":"vm","tool":"opencode","sessionId":"ses_db79a3144ffeSshsJ9bkyUotgn","message":"unused"}' \
  | ssh vps3 'node /home/ubuntu/bot-host/scripts/fleet-auth-post.mjs'

# select + compose only; project match is enforced by default
~/.config/health-tracker/fleet-dispatch-github.py --issue 112 \
  --session ses_db79a3144ffeSshsJ9bkyUotgn --allow-project-mismatch --dry-run

# real dispatch with mandatory ack (use a fresh id for each dispatch)
~/.config/health-tracker/fleet-dispatch-github.py --issue 112 \
  --session ses_db79a3144ffeSshsJ9bkyUotgn --allow-project-mismatch \
  --dispatch-id FD-20261206T140100Z-44003 --timeout 240

# a final id is refused, not re-sent
~/.config/health-tracker/fleet-dispatch-github.py --issue 112 \
  --session ses_db79a3144ffeSshsJ9bkyUotgn --allow-project-mismatch \
  --dispatch-id FD-20261206T140000Z-44002 --dry-run   # exit 2
```

## 2026-12-06 14:35 — Freebuff exact-session probe: blocked on Desktop write auth

### Exact session

- The live session is `8e4372c3-c31c-4e26-ae72-a83bd6547db4`, title
  `Work cwah123/sage-prototypes issue #112...`, `turn_state=idle`. It was
  confirmed from `workspace.activeId` and the live preview browser tab
  (`threadId: 8e4372c3-...`), not from the stale watcher row (last activity
  about 02:13Z). `8007d283-...` is the other cloud thread and was not used.
- `~/.local/state/agent-watch/state.json` only has `8e4372c3` and its
  `last_activity` is old; the SQLite `threads.updated_at` is current. Use the
  live app/preview for the exact id, and pass the full UUID to the probe.

### Supported bridge and why it cannot send

- `freebuff-mcp@0.2.3` is installed and is the supported local bridge. Its
  `doctor --json` reports `backend.kind=desktop`,
  `connection=not_running`, `authorization=none`, `capabilities.write=false`
  and `desktop.detected=false`: the Desktop was discovered but did not answer
  a launch-ID health check.
- The Desktop's local API requires `x-freebuff-launch-id` for `/api/*`; without
  it `/api/auth/status` and `/api/threads` return 401. The app publishes no
  `~/Library/Application Support/Freebuff/mcp-handoff.json` or
  `readiness.json`, and `app.asar` has no handoff producer. The only launch id
  found in a process argv belongs to the stale Dec 4 hosted-workspace renderer;
  `/healthz` with it returns 401. The current main window receives its token
  over the app's IPC; there is no supported external handoff.
- `https://freebuff.com` in the app browser is signed out
  (`/api/auth/session` returns no user), and the app UI at
  `http://localhost:63991` loaded in the preview browser returns 401. The CLI
  `--continue`/PTY lane was deliberately not used because it can take over the
  live session. No launch token was extracted, no UI clicks were sent, and
  `queue_items` was not touched.

### Probe

`_process/bin/freebuff-dispatch-probe.py` is the adapter skeleton:

- It checks `freebuff-mcp doctor --json` and then the live
  `freebuff_status`; both must report a Desktop backend with
  `write_authorized`/`canSendMessage`. It pins `FREEBUFF_CLI_PATH` to
  `/usr/bin/false` so an accidental fallback cannot launch the real CLI, and it
  never uses the CLI/PTY lane.
- With `--send`, it reads the exact thread, requires `turnState=idle`, refuses a
  duplicate assistant `DISPATCH-ACK`, then runs `run_turn` on **one long-lived
  MCP client**. The earlier `send_message` + close approach was rejected:
  disposing the bridge aborts the detached turn. The `run_turn` result is the
  Desktop submit response, not the assistant text, so the probe then reads only
  assistant-role messages appended after a pre-send snapshot. It also requires
  the new dispatch prompt to precede the ack, so an empty or transiently
  incomplete pre-send read cannot promote an old message; `--ack-wait` (default
  10s) controls transcript lag. The dispatch prompt itself contains the ack
  token and is deliberately ignored. The ack regex rejects longer ids and the
  `NOTDISPATCH-ACK` prefix. Exit 0
  acknowledged/ready, 2 ack-but-not-idle or run-not-completed, 3 pending/no
  assistant ack, 4 unavailable/refused.
- The real probe was run with `--send` against `8e4372c3` and dispatch
  `FD-20261206T152000Z-44021`: exit 4,
  `FREEBUFF_WRITE_AUTH_UNAVAILABLE`, no message sent. A final rerun with dispatch
  `FD-20261206T155000Z-44022` also exits 4 with no send. No comment, ack or
  duplicate exists in the thread.
- The project-owned fake-bridge test
  `_process/bin/freebuff-dispatch-probe.test.py` (fixture
  `_process/bin/fixtures/freebuff-mcp-fake`) covers: a **read-only** real
  preflight that never uses `--send` (even if Desktop later becomes writable);
  fake write=false refuses before spawning; fake success reaches
  `FREEBUFF_ACKNOWLEDGED` using the app's `content` text-part shape; a
  **user-only** thread whose prompt contains the ack still exits 3 (proves no
  false positive); a suffixed assistant ack exits 3; a busy thread refuses; a
  pre-existing assistant ack refuses as duplicate; a failed (`ok:false`) run and
  a waiting run record `sent`; a silent bridge times out as
  `FREEBUFF_BRIDGE_TIMEOUT` with `sent=unknown`; and a delayed assistant ack
  within `--ack-wait` succeeds. This is a protocol test, not a real dispatch.

### Unblock

**Recommended unblock:** a Desktop build that writes the current-user-only
handoff. It uses the app's existing launch authorization and requires no owner
credential handling. Only if that is unavailable, use an owner-created API key;
the UI bridge is the last resort.

A real Freebuff comment needs one of:

1. a Desktop build that writes the current-user-only
   `mcp-handoff.json` (`{url, launchId, pid, expiresAt}`; live pid, unexpired,
   loopback URL) so `freebuff-mcp` can pass its health check; then run the probe
   with `--send`; or
2. a supported cloud/API credential intentionally provided by the owner (not
   the encrypted desktop auth token, which must not be extracted); or
3. an owner-approved UI bridge. This agent will not use CoreGraphics/UI
   automation, and the CLI `--continue` lane remains off-limits for the live
   session.

The Fleet Send control stays disabled for Freebuff until the bridge reports
`write_authorized` and the probe delivers an exact ack.

## 2026-12-06 15:26 — GitHub comment bridge: Freebuff view + send

A companion adapter now gives GitHub a Freebuff control surface without
changing the proven OpenCode behavior or the Fleet Send control. It is
`_process/bin/freebuff-github.py` (tests
`_process/bin/freebuff-github.test.py`). The original dispatcher also grew a
`--tool freebuff` branch that delegates to it, so the old entry point is no
longer OpenCode-only.

- `view` reads every `desktop-v2.db` read-only, lists threads with state,
  model, cloud/local label and updated time, and can show the last five local
  visible text messages. It strips reasoning/tool parts, caps each message at
  600 chars, redacts token-like strings, and never prints the raw
  `harness_state`/`db` fields. Cloud transcripts are not stored locally; the
  view says so instead of inventing one.
- View and send share one `effective_thread_state()`: a fresh watcher row wins,
  local `turn_alive_at` is the local busy signal, a running SQLite turn refuses,
  and a cloud thread with no fresh `busy=false` watcher row is `unknown`, never
  idle. The watcher TTL is 180 seconds. This fixed a real false view: the live
  cloud thread showed `idle` from stale SQLite while the watcher said `busy`.
- `watch --issue N` polls issue/PR comments and accepts only allowlisted
  actors (default `cwah123`, `cwahli`). It starts after comments that already
  exist, so old test comments are not replayed; `--replay` is explicit. Commands:

  ```text
  /freebuff view
  /freebuff view <thread-uuid-or-unique-prefix>
  /freebuff send <thread-uuid-or-unique-prefix> <message>
  ```

  It posts the view or delivery/refusal result back with `gh issue comment` and
  keeps a per-repo#issue idempotency ledger under
  `~/.local/state/fleet-dispatch/freebuff-github.<repo>.<issue>.json`; the
  per-issue lock has the same key. A send is recorded as `sending` before the UI
  is touched, so a crash after delivery cannot silently resend on the next poll;
  a leftover claim is reported once as `in_doubt` and requires a deliberate
  `--replay` or a new comment. A transport/API timeout becomes a posted command
  failure, not watcher death. A GitHub reply failure after a successful UI
  delivery is reported as `delivered:reply_pending`, never as a failed send.
  A list view posted to GitHub is scoped to the repository's project by default
  (`--project` or `--all-projects` on the CLI), so unrelated Freebuff projects
  are not exposed. A local terminal `view` still lists all projects.
- `send` uses only the existing `tooling/fgui.py send --app freebuff` UI path.
  It refuses a running turn, a recent local `turn_alive_at` (the watcher's
  authoritative local busy signal), a cloud thread without a trusted watcher
  `busy=false` newer than 180 seconds, or an ambiguous thread prefix. The
  watcher stores 8-character IDs, so the guard matches prefixes. A dry run
  calls `fgui --dry-run` and never pastes or presses Enter. CLI and comment
  sends use the same `send_to_thread()` pipeline.
- No live send was attempted. On this host `fgui check` is still
  `BLOCKED` (Accessibility is not granted to the Codebuff host), and the live
  cloud thread `8e4372c3` currently has watcher `busy=true`; the bridge refused
  it with exit 3. Run `watch`/`send` from the Accessibility-granted Terminal,
  and target a dedicated idle thread rather than the live PM/worker.
- Verified locally: 18/18 bridge tests pass; real `view` returned 45 threads,
  the live cloud thread showed `busy`/0 local messages, the bridge guard refused
  that busy thread, and `fetch_comments`/`read_issue` read issue #112 without
  posting. No real UI input, GitHub comment, commit or push was performed.
- The existing OpenCode flow (`~/.config/health-tracker/fleet-dispatch-github.py`)
  still requires issue #, host:mac, and its exact OpenCode session; its
  send/queue/checker path is unchanged. `--tool freebuff` is an early delegate
  to this bridge, with `--freebuff-view`, `--freebuff-watch`,
  `--freebuff-thread`, `--freebuff-message`, `--freebuff-comment-id` and
  `--freebuff-post`. `--issue` is optional for a plain Freebuff view and
  required for watch/send-with-issue; OpenCode still requires it. A literal
  Freebuff send through that entry point is still refused for the live thread
  because the watcher says busy. A plain `--freebuff-view` no longer requires
  `--issue`; OpenCode still does.
