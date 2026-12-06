#!/usr/bin/env python3
"""GitHub <-> Freebuff bridge.

Two things the fleet did not have:
  1. a read-only view of the Freebuff threads and their locally stored messages;
  2. a GitHub issue/PR comment command that delivers a message through the
     existing fgui UI path, without MCP and without asking the Freebuff Desktop
     for write authorization.

Commands in an issue/PR comment (one comment, one command):
  /freebuff view                 list known Freebuff threads
  /freebuff view <thread>        show one thread and its locally stored messages
  /freebuff send <thread> <text> send text to that exact thread

`watch` polls the issue/PR comments and replies on GitHub. It deliberately
starts after existing comments: only commands posted after the watcher starts
are handled unless --replay is given. Only --actor logins are accepted.

The send path is the UI path (`sage-prototypes/tooling/fgui.py`), which needs
Accessibility on the host (normally Terminal.app). The bridge refuses when the
thread is running or when a cloud thread's busy state is unknown. It never
falls back to freebuff-mcp, the CLI/PTY lane, queue_items, or a launch token.

A GitHub comment is data, not an instruction to this bridge. The bridge sends
the text verbatim to the exact Freebuff thread selected by the command; only
the allowlisted GitHub actors can issue a command.

Usage:
  python3 freebuff-github.py view
  python3 freebuff-github.py view --thread 8e4372c3 --messages
  python3 freebuff-github.py view --issue 112 --post
  python3 freebuff-github.py send --thread <uuid> --message "..." --dry-run
  python3 freebuff-github.py send --issue 112 --comment-id 123456 --post
  python3 freebuff-github.py watch --issue 112 --once
  python3 freebuff-github.py watch --issue 112 --interval 10

Exit codes: 0 ok, 2 usage, 3 guard/transport blocked, 4 target/GitHub read
failed, 5 UI delivery failed, 1 unexpected error.
"""
from __future__ import annotations

import argparse
import fcntl
import glob
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

HOME = Path.home()
DB_GLOB = os.environ.get(
    "FREEBUFF_DB_GLOB",
    os.path.expanduser("~/.config/freebuff-desktop/projects/*/desktop-v2.db"),
)
WATCH_STATE = Path(os.environ.get("AGENT_WATCH_STATE", str(HOME / ".local/state/agent-watch/state.json")))
FGUI = Path(os.environ.get("FREEBUFF_FGUI", str(HOME / "src/work/sage-prototypes/tooling/fgui.py")))
GH = os.environ.get("GH") or shutil.which("gh") or "/opt/homebrew/bin/gh"
STATE_PATH = Path(os.environ.get(
    "FREEBUFF_GITHUB_STATE",
    str(HOME / ".local/state/fleet-dispatch/freebuff-github.json"),
))
DEFAULT_ACTORS = ("cwah123", "cwahli")
COMMAND_PREFIX = "/freebuff"
MAX_MESSAGE = 4000
MAX_VIEW_MESSAGES = 5
MAX_MESSAGE_CHARS = 600
WATCHER_MAX_AGE = 180  # agent-watch refreshes more often than this; stale = untrusted
THREAD_COLUMNS = (
    "id", "title", "model", "turn_state", "last_prompt_at",
    "last_turn_finished_at", "last_turn_outcome", "turn_alive_at",
    "updated_at", "queue_paused", "harness_state", "project_path",
)
TOKEN_RE = re.compile(
    r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|"
    r"sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b"
)


class BridgeError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def redact(text: str) -> str:
    return TOKEN_RE.sub("[redacted]", text)


def thread_databases() -> list[str]:
    return sorted(glob.glob(DB_GLOB), key=lambda path: os.path.getmtime(path), reverse=True)


def read_threads() -> dict[str, dict]:
    """Read thread rows from every Freebuff project DB, read-only."""
    threads: dict[str, dict] = {}
    for db in thread_databases():
        try:
            conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2)
            available = {row[1] for row in conn.execute("PRAGMA table_info(threads)")}
            columns = [column for column in THREAD_COLUMNS if column in available]
            if "id" not in columns:
                conn.close()
                continue
            rows = conn.execute(
                f"SELECT {', '.join(columns)} FROM threads ORDER BY updated_at DESC"
            ).fetchall()
            conn.close()
        except sqlite3.Error:
            continue
        for row in rows:
            thread = dict(zip(columns, row))
            thread["db"] = db
            thread.setdefault("harness_state", "")
            thread.setdefault("project_path", "")
            threads[str(thread["id"])] = thread
    return threads


def cloud_thread(thread: dict) -> bool:
    raw = thread.get("harness_state")
    try:
        state = json.loads(raw) if isinstance(raw, str) and raw else {}
    except json.JSONDecodeError:
        state = {}
    return bool(state.get("cloudThreadId") or state.get("cloudRunId"))


def parts_text(raw: str | None, limit: int = 600) -> str:
    """Extract readable text from a Freebuff parts_json blob."""
    try:
        parts = json.loads(raw or "[]")
    except (TypeError, json.JSONDecodeError):
        return redact(str(raw or ""))[:limit]
    chunks: list[str] = []
    if isinstance(parts, list):
        for part in parts:
            if isinstance(part, str):
                chunks.append(part)
            elif isinstance(part, dict):
                # Freebuff rows carry visible text under kind/text; reasoning
                # and tool parts are not chat messages and must not be shown.
                kind = str(part.get("kind") or part.get("type") or "").lower()
                if kind and kind not in {"text", "message", "assistant"}:
                    continue
                value = part.get("text")
                if isinstance(value, str):
                    chunks.append(value)
                    continue
                value = part.get("content")
                if isinstance(value, str):
                    chunks.append(value)
                elif isinstance(value, list):
                    chunks.extend(
                        str(item.get("text"))
                        for item in value
                        if isinstance(item, dict) and isinstance(item.get("text"), str)
                    )
    elif isinstance(parts, dict):
        kind = str(parts.get("kind") or parts.get("type") or "").lower()
        if not kind or kind in {"text", "message", "assistant"}:
            for key in ("text", "content"):
                if isinstance(parts.get(key), str):
                    chunks.append(parts[key])
                    break
    return redact("\n".join(chunk for chunk in chunks if chunk.strip()))[:limit]


def read_messages(thread_id: str, limit: int = MAX_VIEW_MESSAGES) -> list[dict]:
    """Read visible local messages for one thread. Cloud transcripts may be absent."""
    rows: list[dict] = []
    for db in thread_databases():
        try:
            conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2)
            if not conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'"
            ).fetchone():
                conn.close()
                continue
            for seq, role, parts_json, ts in conn.execute(
                "SELECT seq, role, parts_json, ts FROM messages "
                "WHERE thread_id = ? ORDER BY seq DESC LIMIT ?",
                (thread_id, max(1, limit)),
            ):
                rows.append({"seq": seq, "role": role, "text": parts_text(parts_json, MAX_MESSAGE_CHARS), "ts": ts})
            conn.close()
        except sqlite3.Error:
            continue
    rows.sort(key=lambda row: (row.get("ts") or 0, row.get("seq") or 0))
    return rows[-max(1, limit):]


def select_thread(threads: dict[str, dict], query: str) -> dict:
    query = (query or "").strip().lower()
    if not query:
        raise BridgeError(4, "a thread UUID (or unique prefix) is required")
    exact = [thread for tid, thread in threads.items() if tid.lower() == query]
    if len(exact) == 1:
        return exact[0]
    hits = [thread for tid, thread in threads.items() if tid.lower().startswith(query)]
    if len(hits) == 1:
        return hits[0]
    if len(hits) > 1:
        raise BridgeError(4, f"{len(hits)} Freebuff threads match {query!r}; refusing to guess")
    raise BridgeError(4, f"no Freebuff thread matches {query!r}")


def watcher_snapshot() -> tuple[dict | None, float]:
    """Return the watcher state and its age; age is untrusted without a file."""
    try:
        age = max(0.0, time.time() - WATCH_STATE.stat().st_mtime)
        state = json.loads(WATCH_STATE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None, float("inf")
    return state, age


def watcher_row(thread_id: str) -> tuple[dict | None, float]:
    state, age = watcher_snapshot()
    if not isinstance(state, dict):
        return None, age
    sessions = state.get("sessions")
    if not isinstance(sessions, dict):
        return None, age
    for row in sessions.get("freebuff") or []:
        if not isinstance(row, dict):
            continue
        row_id = str(row.get("id") or "")
        # agent-watch stores the 8-character prefix, not the full UUID.
        if row_id and (thread_id == row_id or thread_id.startswith(row_id)):
            return row, age
    return None, age


def effective_thread_state(thread: dict) -> tuple[str, str]:
    """One reconciled state for both view and send.

    SQLite turn_state alone is stale for cloud threads. Prefer a fresh watcher
    row; for local turns, turn_alive_at is the documented busy signal. A stale
    cloud watcher row is UNKNOWN, never idle.
    """
    raw = str(thread.get("turn_state") or "").lower()
    alive = as_number(thread.get("turn_alive_at"))
    local_recent = bool(alive and time.time() * 1000 - alive < 120_000)
    row, age = watcher_row(thread["id"])
    fresh = row is not None and age <= WATCHER_MAX_AGE
    busy = row.get("busy") if fresh else None
    source = "watcher" if fresh else "sqlite"
    if busy is True:
        return "busy", source
    if cloud_thread(thread):
        if busy is False:
            return "idle", source
        return "unknown", "stale-watcher" if row is not None else "no-watcher"
    if local_recent:
        alive_age = round((time.time() * 1000 - alive) / 1000, 1)
        return "busy", f"sqlite (turn_alive_at {alive_age}s ago)"
    if raw == "running":
        return "busy", source
    if busy is False:
        return "idle", source
    if raw == "idle":
        return "idle", source
    return "unknown", source


def assert_sendable(thread: dict) -> None:
    """Refuse an active, stale, or unknown thread state before any UI input."""
    state, source = effective_thread_state(thread)
    if state != "idle":
        raise BridgeError(
            3,
            f"thread {thread['id'][:8]} is {state} ({source}); refusing",
        )


def run_gh(*args: str, timeout: int = 30) -> str:
    try:
        proc = subprocess.run([GH, *args], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        raise BridgeError(4, f"gh timed out after {timeout}s") from exc
    except OSError as exc:
        raise BridgeError(4, f"gh could not start: {exc}") from exc
    if proc.returncode != 0:
        raise BridgeError(4, (proc.stderr or proc.stdout or "gh failed").strip()[:400])
    return (proc.stdout or "").strip()


def read_issue(repo: str, issue: int) -> dict:
    raw = run_gh(
        "issue", "view", str(issue), "-R", repo,
        "--json", "number,title,url,body,state,author,labels",
    )
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise BridgeError(4, f"GitHub returned invalid issue JSON: {exc}") from exc


def read_comment(repo: str, comment_id: int) -> dict:
    raw = run_gh("api", f"repos/{repo}/issues/comments/{comment_id}")
    try:
        comment = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise BridgeError(4, f"GitHub returned invalid comment JSON: {exc}") from exc
    if not isinstance(comment, dict):
        raise BridgeError(4, "GitHub returned no comment")
    return comment


def fetch_comments(repo: str, issue: int) -> list[dict]:
    raw = run_gh(
        "api", "--paginate", "--slurp",
        f"repos/{repo}/issues/{issue}/comments?per_page=100",
    )
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise BridgeError(4, f"GitHub returned invalid comments JSON: {exc}") from exc
    comments: list[dict] = []
    if isinstance(data, list):
        if data and all(isinstance(page, list) for page in data):
            for page in data:
                comments.extend(page)
        else:
            comments = [comment for comment in data if isinstance(comment, dict)]
    return comments


def post_comment(repo: str, issue: int, body: str) -> str:
    body = body[:60000]
    return run_gh("issue", "comment", str(issue), "-R", repo, "--body", body)


def comment_author(comment: dict) -> str:
    user = comment.get("user")
    return str(user.get("login") or "") if isinstance(user, dict) else ""


def parse_command(body: str) -> dict | None:
    """Parse one /freebuff command. Non-commands return None."""
    text = (body or "").strip()
    if not text.lower().startswith(COMMAND_PREFIX):
        return None
    rest = text[len(COMMAND_PREFIX):].strip()
    if not rest:
        return {"command": "help", "error": "missing command"}
    lines = rest.splitlines()
    first = lines[0].strip()
    parts = first.split(None, 2)
    name = parts[0].lower()
    if name == "view":
        return {"command": "view", "thread": parts[1] if len(parts) > 1 else ""}
    if name == "send":
        if len(parts) < 2:
            return {"command": "send", "error": "usage: /freebuff send <thread> <message>"}
        thread = parts[1]
        message = parts[2] if len(parts) > 2 else ""
        if len(lines) > 1:
            message = (message + "\n" + "\n".join(lines[1:])).strip()
        if not message:
            return {"command": "send", "error": "message is empty"}
        return {"command": "send", "thread": thread, "message": message}
    return {"command": name, "error": f"unknown command {name!r}; use view or send"}


def as_number(value) -> float:
    try:
        return float(value or 0)
    except (TypeError, ValueError):
        return 0.0


def public_thread(thread: dict) -> dict:
    """Thread fields safe to print or post; never the raw harness_state blob."""
    state, source = effective_thread_state(thread)
    return {
        "id": thread["id"],
        "title": thread.get("title"),
        "model": thread.get("model"),
        "turnState": state,
        "stateSource": source,
        "lastPromptAt": thread.get("last_prompt_at"),
        "lastTurnFinishedAt": thread.get("last_turn_finished_at"),
        "lastTurnOutcome": thread.get("last_turn_outcome"),
        "queuePaused": bool(thread.get("queue_paused")),
        "cloud": cloud_thread(thread),
        "updatedAt": thread.get("updated_at"),
    }


def filter_threads(threads: dict[str, dict], project: str) -> dict[str, dict]:
    """Scope a list view to one project; an exact thread selection stays explicit."""
    project = (project or "").strip().lower()
    if not project:
        return threads
    return {
        thread_id: thread for thread_id, thread in threads.items()
        if project in str(thread.get("project_path") or "").lower()
        or project in str(thread.get("db") or "").lower()
    }


def view_payload(threads: dict[str, dict], thread_query: str = "", include_messages: bool = False,
                 project: str = "") -> dict:
    if thread_query:
        thread = select_thread(threads, thread_query)
        messages = read_messages(thread["id"]) if include_messages else []
        return {
            "threads": 1,
            "thread": public_thread(thread),
            "cloud": cloud_thread(thread),
            "messages": messages,
            "messageCount": len(messages),
        }
    scoped = filter_threads(threads, project)
    ordered = sorted(scoped.values(), key=lambda thread: as_number(thread.get("updated_at")), reverse=True)
    return {
        "threads": len(ordered),
        "project": project or None,
        "items": [public_thread(thread) for thread in ordered],
    }


def render_view(payload: dict) -> str:
    if payload.get("thread"):
        thread = payload["thread"]
        lines = [
            "### Freebuff view",
            "",
            f"- Thread: `{thread['id']}`",
            f"- Title: {thread.get('title') or '(untitled)'}",
            f"- State: {thread.get('turnState') or thread.get('turn_state') or 'unknown'}",
            f"- State source: {thread.get('stateSource') or 'unknown'}",
            f"- Model: `{thread.get('model') or 'unknown'}`",
            f"- Location: {'cloud' if payload.get('cloud') else 'local'}",
            f"- Local messages: {payload.get('messageCount', 0)}",
        ]
        if payload.get("cloud"):
            lines.append("- Note: cloud transcript is not stored locally; this is the best-effort local view.")
        for message in payload.get("messages") or []:
            text = redact(str(message.get("text") or ""))[:MAX_MESSAGE_CHARS]
            lines += ["", f"**{message.get('role') or 'unknown'}**: {text}"]
        return "\n".join(lines)
    lines = ["### Freebuff threads", "", f"{payload.get('threads', 0)} thread(s).", ""]
    if payload.get("project"):
        lines.append(f"Scope: `{payload['project']}`.\n")
    for item in payload.get("items") or []:
        kind = "cloud" if item.get("cloud") else "local"
        lines.append(
            f"- `{item['id']}` — {item.get('title') or '(untitled)'} — "
            f"{item.get('turnState') or 'unknown'} — {kind} — `{item.get('model') or 'unknown'}`"
        )
    return "\n".join(lines)


def fgui_send(thread: dict, message: str, dry_run: bool = False) -> dict:
    if not message.strip():
        raise BridgeError(2, "message is empty")
    if len(message) > MAX_MESSAGE:
        raise BridgeError(2, f"message is {len(message)} chars, over the {MAX_MESSAGE} limit")
    if not Path(FGUI).exists():
        raise BridgeError(5, f"fgui UI transport is missing at {FGUI}")
    argv = [
        sys.executable, str(FGUI), "send", "--app", "freebuff",
        "--thread", thread["id"], "--text", message, "--json",
    ]
    argv.append("--dry-run" if dry_run else "--yes")
    try:
        proc = subprocess.run(argv, capture_output=True, text=True, timeout=180)
    except subprocess.TimeoutExpired as exc:
        raise BridgeError(5, "fgui timed out after 180s; delivery is unknown, do not retry blindly") from exc
    except OSError as exc:
        raise BridgeError(5, f"fgui could not start: {exc}") from exc
    raw = (proc.stdout or "").strip()
    try:
        result = json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        result = {"error": raw[:400]}
    if proc.returncode != 0:
        detail = str(result.get("error") or proc.stderr or raw or "fgui failed")[:500]
        if proc.returncode == 3:
            raise BridgeError(3, f"UI transport blocked: {detail}")
        raise BridgeError(5, f"fgui exited {proc.returncode}: {detail}")
    if not dry_run and not result.get("delivered"):
        raise BridgeError(5, f"fgui did not confirm delivery: {result}")
    return result


def status_reply(thread: dict, result: dict, dispatch_id: str) -> str:
    return (
        "### Freebuff delivery\n\n"
        f"- Dispatch: `{dispatch_id}`\n"
        f"- Thread: `{thread['id']}`\n"
        f"- Title: {thread.get('title') or '(untitled)'}\n"
        f"- Transport: fgui UI\n"
        f"- Receipt: `last_prompt_at` {result.get('last_prompt_at', 'unknown')}\n"
        "- This is a UI delivery receipt, not an assistant acknowledgement."
    )


def result_payload(thread: dict, result: dict, dispatch_id: str, sent: bool) -> dict:
    return {
        "ok": True,
        "dispatchId": dispatch_id,
        "thread": public_thread(thread),
        "result": result,
        "sent": sent,
    }


def send_to_thread(repo: str, issue: int | None, thread: dict, message: str,
                   *, dry_run: bool = False, post: bool = False) -> dict:
    """The single send pipeline used by the CLI and comment commands.

    A UI delivery is never turned into a failed send because the GitHub reply
    failed. The receipt is returned with replyPosted=false so the watcher can
    record it without inviting a duplicate retry.
    """
    assert_sendable(thread)
    dispatch_id = "FB-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + str(int(time.time() * 1000))[-5:]
    result = fgui_send(thread, message, dry_run=dry_run)
    body = status_reply(thread, result, dispatch_id)
    reply_posted = None
    reply_error = None
    if issue is not None and post and not dry_run:
        try:
            post_comment(repo, issue, body)
            reply_posted = True
        except BridgeError as exc:
            # The message is already in Freebuff; report the reply failure,
            # do not classify the send as failed and do not retry it blindly.
            reply_posted = False
            reply_error = exc.message
    return {
        **result_payload(thread, result, dispatch_id, not dry_run),
        "reply": body,
        "replyPosted": reply_posted,
        "replyError": reply_error,
    }


def handle_command(repo: str, issue: int | None, command: dict, dry_run: bool = False,
                   project: str = "") -> dict:
    """Execute one parsed command. Never posts when dry_run or issue is None."""
    if command.get("error"):
        body = f"### Freebuff command error\n\n{command['error']}\n\nUse `/freebuff view` or `/freebuff send <thread> <message>`."
        if issue and not dry_run:
            post_comment(repo, issue, body)
        return {"ok": False, "error": command["error"], "reply": body}
    if command.get("command") == "help":
        body = "Use `/freebuff view [thread]` or `/freebuff send <thread> <message>`."
        if issue and not dry_run:
            post_comment(repo, issue, body)
        return {"ok": True, "help": True, "reply": body}
    if command.get("command") == "view":
        payload = view_payload(
            read_threads(), command.get("thread", ""),
            include_messages=bool(command.get("thread")), project=project,
        )
        body = render_view(payload)
        if issue and not dry_run:
            post_comment(repo, issue, body)
        return {"ok": True, "view": payload, "reply": body}
    if command.get("command") == "send":
        thread = select_thread(read_threads(), command.get("thread", ""))
        return send_to_thread(
            repo, issue, thread, str(command.get("message") or ""),
            dry_run=dry_run, post=issue is not None,
        )
    raise BridgeError(2, f"unknown command {command.get('command')!r}")


def state_path_for(repo: str, issue: int) -> Path:
    """Each repo#issue has its own ledger; concurrent watchers cannot lose updates."""
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", f"{repo}#{issue}")
    return STATE_PATH.with_name(f"{STATE_PATH.stem}.{safe}{STATE_PATH.suffix}")


def load_state(path: Path | None = None) -> dict:
    path = path or STATE_PATH
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {"seen": {}, "processed": {}}
    if not isinstance(data, dict):
        return {"seen": {}, "processed": {}}
    data.setdefault("seen", {})
    data.setdefault("processed", {})
    return data


def save_state(state: dict, path: Path | None = None) -> None:
    path = path or STATE_PATH
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(state, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.chmod(temp, 0o600)
    temp.replace(path)
    os.chmod(path, 0o600)


def allowed_actor(comment: dict, actors: set[str]) -> bool:
    user = comment.get("user") if isinstance(comment.get("user"), dict) else {}
    login = str(user.get("login") or "").lower()
    return bool(login) and login in actors and user.get("type") != "Bot"


@contextmanager
def watcher_lock(repo: str, issue: int):
    """One watcher per repo#issue; the OS releases this lock on process death."""
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", f"{repo}#{issue}")
    lock_path = STATE_PATH.parent / f"{STATE_PATH.name}.{safe}.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise BridgeError(3, "another freebuff-github watcher is already running") from exc
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def watch(args) -> int:
    repo, issue = args.repo, args.issue
    actors = {actor.lower() for actor in args.actor}
    state_file = state_path_for(repo, issue)
    state = load_state(state_file)
    key = f"{repo}#{issue}"
    first = key not in state["seen"]
    comments = fetch_comments(repo, issue)
    max_id = max((int(comment.get("id") or 0) for comment in comments), default=0)
    if first:
        state["seen"][key] = max_id
        save_state(state, state_file)
        print(f"watching {repo}#{issue} from comment {max_id}; existing comments skipped")
        if not args.replay:
            return 0
    last = int(state["seen"].get(key) or 0)
    handled = 0
    for comment in sorted(comments, key=lambda item: int(item.get("id") or 0)):
        comment_id = int(comment.get("id") or 0)
        previous = state["processed"].get(str(comment_id))
        previous_status = previous.get("status") if isinstance(previous, dict) else None
        if previous_status == "sending" and not args.replay:
            print(f"comment {comment_id}: previous send is in doubt; refusing to replay", file=sys.stderr)
            if not args.dry_run:
                try:
                    post_comment(
                        repo, issue,
                        "### Freebuff delivery is in doubt\n\n"
                        f"Comment `{comment_id}` was claimed before the UI was touched, "
                        "but no final record was saved. I am not replaying it. "
                        "Inspect the thread, then post a new command or use `--replay` deliberately.",
                    )
                except BridgeError as post_exc:
                    print(f"in-doubt reply failed: {post_exc.message}", file=sys.stderr)
            state["processed"][str(comment_id)] = {**previous, "status": "in_doubt", "at": now_iso()}
            state["seen"][key] = max(int(state["seen"].get(key) or 0), comment_id)
            save_state(state, state_file)
            continue
        if comment_id <= last and not (args.replay and comment_id not in state["processed"]):
            continue
        if not allowed_actor(comment, actors):
            state["seen"][key] = max(int(state["seen"].get(key) or 0), comment_id)
            save_state(state, state_file)
            continue
        parsed = parse_command(str(comment.get("body") or ""))
        if parsed is None:
            state["seen"][key] = max(int(state["seen"].get(key) or 0), comment_id)
            save_state(state, state_file)
            continue
        if not args.replay and comment_id in state["processed"]:
            state["seen"][key] = max(int(state["seen"].get(key) or 0), comment_id)
            save_state(state, state_file)
            continue
        # Claim a real send before touching the UI. If the process dies after
        # fgui delivered, the next watcher sees "sending" and does not duplicate it.
        if parsed.get("command") == "send" and not args.dry_run:
            state["processed"][str(comment_id)] = {
                "at": now_iso(), "status": "sending", "command": "send",
                "author": comment_author(comment),
            }
            save_state(state, state_file)
        try:
            result = handle_command(
                repo, issue, parsed, dry_run=args.dry_run,
                project=repo.rsplit("/", 1)[-1],
            )
            if not result.get("ok"):
                status = "error"
            elif result.get("replyPosted") is False:
                status = "delivered:reply_pending"
            else:
                status = "ok"
        except BridgeError as exc:
            status = f"error:{exc.code}"
            result = {"ok": False, "error": exc.message}
            if not args.dry_run:
                try:
                    post_comment(
                        repo, issue,
                        f"### Freebuff command failed\n\n{exc.message}\n\n"
                        f"`{parsed.get('command')}` from @{comment_author(comment)}; no retry was made.",
                    )
                except BridgeError as post_exc:
                    print(f"reply failed: {post_exc.message}", file=sys.stderr)
        except Exception as exc:  # keep the watcher alive on an unexpected transport/API failure
            status = "error:unexpected"
            result = {"ok": False, "error": str(exc)[:300]}
            if not args.dry_run:
                try:
                    post_comment(
                        repo, issue,
                        f"### Freebuff command failed\n\nUnexpected error: {str(exc)[:300]}\n\n"
                        f"`{parsed.get('command')}` from @{comment_author(comment)}; no retry was made.",
                    )
                except Exception as post_exc:  # noqa: BLE001 - watcher must survive
                    print(f"reply failed: {post_exc}", file=sys.stderr)
        state["processed"][str(comment_id)] = {
            "at": now_iso(),
            "status": status,
            "command": parsed.get("command"),
            "author": comment_author(comment),
            "dispatchId": result.get("dispatchId") if isinstance(result, dict) else None,
        }
        state["seen"][key] = max(int(state["seen"].get(key) or 0), comment_id)
        save_state(state, state_file)
        handled += 1
        print(json.dumps({"comment": comment_id, "status": status, "result": result}, ensure_ascii=False))
        if args.once:
            break
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    def common(p):
        p.add_argument("--repo", default="cwah123/sage-prototypes")
        p.add_argument("--json", action="store_true")

    p_view = sub.add_parser("view", help="view Freebuff threads or one thread")
    common(p_view)
    p_view.add_argument("--thread", default="", help="exact UUID or unique prefix")
    p_view.add_argument("--messages", action="store_true", help="include locally stored messages")
    p_view.add_argument("--project", default="", help="scope a list view to this project name/path")
    p_view.add_argument("--all-projects", action="store_true",
                       help="allow a posted list view to include every local project")
    p_view.add_argument("--issue", type=int, default=None, help="post the view to this issue/PR")
    p_view.add_argument("--post", action="store_true", help="required with --issue to post")

    p_send = sub.add_parser("send", help="send one message to an exact Freebuff thread")
    common(p_send)
    p_send.add_argument("--thread", required=True, help="exact UUID or unique prefix")
    p_send.add_argument("--message", default="", help="message text")
    p_send.add_argument("--comment-id", type=int, default=None, help="use this GitHub comment body as the message")
    p_send.add_argument("--issue", type=int, default=None, help="issue/PR used for the message or reply")
    p_send.add_argument("--post", action="store_true", help="post the delivery result to --issue")
    p_send.add_argument("--dry-run", action="store_true")

    p_watch = sub.add_parser("watch", help="poll comments for /freebuff commands")
    common(p_watch)
    p_watch.add_argument("--issue", type=int, required=True)
    p_watch.add_argument("--interval", type=float, default=10.0)
    p_watch.add_argument("--once", action="store_true")
    p_watch.add_argument("--replay", action="store_true", help="process existing matching commands once")
    p_watch.add_argument("--dry-run", action="store_true")
    p_watch.add_argument("--actor", action="append", default=list(DEFAULT_ACTORS),
                         help="allowed GitHub login (repeatable; defaults: cwah123, cwahli)")

    args = parser.parse_args(argv)
    if args.command == "view":
        if args.messages and not args.thread:
            raise BridgeError(2, "--messages requires --thread; the list view never includes messages")
        threads = read_threads()
        project = "" if args.all_projects else args.project
        # A list posted to GitHub defaults to this repo's project so unrelated
        # Freebuff projects are not exposed; local terminal view remains all.
        if args.post and not project and not args.all_projects:
            project = args.repo.rsplit("/", 1)[-1]
        payload = view_payload(
            threads, args.thread,
            include_messages=args.messages or bool(args.thread),
            project=project,
        )
        body = render_view(payload)
        if args.issue and args.post:
            post_comment(args.repo, args.issue, body)
        print(json.dumps(payload, indent=2, ensure_ascii=False) if args.json else body)
        return 0
    if args.command == "send":
        message = args.message
        if args.comment_id is not None:
            comment = read_comment(args.repo, args.comment_id)
            message = str(comment.get("body") or "")
        elif not message and args.issue is not None:
            issue = read_issue(args.repo, args.issue)
            message = str(issue.get("body") or "")
        thread = select_thread(read_threads(), args.thread)
        result = send_to_thread(
            args.repo, args.issue, thread, message,
            dry_run=args.dry_run, post=bool(args.post and args.issue is not None),
        )
        print(json.dumps(result, indent=2, ensure_ascii=False))
        return 0
    if args.command == "watch":
        with watcher_lock(args.repo, args.issue):
            if args.once:
                return watch(args)
            while True:
                try:
                    watch(args)
                except BridgeError as exc:
                    print(f"watch error: {exc.message}", file=sys.stderr)
                time.sleep(max(2.0, args.interval))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BridgeError as exc:
        print(json.dumps({"ok": False, "error": exc.message, "code": exc.code}, ensure_ascii=False))
        sys.exit(exc.code)
