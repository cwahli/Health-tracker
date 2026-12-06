#!/usr/bin/env python3
"""Check an OpenCode session for a Fleet dispatch acknowledgement or a stuck turn.

Read-only. The agent transcript is the authority: a spawn result is not delivery.

Exit codes:
  0  acknowledged: assistant text contains "DISPATCH-ACK <dispatch-id>"
  2  stuck: no ack after the timeout, or the session went idle without one
  3  pending: no ack yet and the timeout has not elapsed
  4  session not found
  1  usage/transcript error

Example:
  fleet-dispatch-check.py --session ses_... --dispatch-id FD-20261206T120908Z-11991
  fleet-dispatch-check.py --session ses_... --dispatch-id FD-... --timeout 0
  fleet-dispatch-check.py --session ses_... --dispatch-id FD-... --since 2026-12-06T12:09:00Z
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_DB = str(Path.home() / ".local/share/opencode/opencode.db")


def iso(ms: int | None) -> str | None:
    if ms is None:
        return None
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat()


def parse_json(value: str | None) -> dict:
    try:
        parsed = json.loads(value or "{}")
        return parsed if isinstance(parsed, dict) else {}
    except (TypeError, ValueError):
        return {}


def text_of(value: str | None) -> str:
    data = parse_json(value)
    text = data.get("text")
    return text if isinstance(text, str) else ""


def exact_token(text: str, value: str) -> bool:
    if not text:
        return False
    return re.search(
        r"(?<![A-Za-z0-9_-])" + re.escape(value) + r"(?![A-Za-z0-9_-])", text
    ) is not None


def exact_ack(text: str, value: str) -> bool:
    if not text:
        return False
    return re.search(
        r"(?<![A-Za-z0-9_-])DISPATCH-ACK\s+"
        + re.escape(value)
        + r"(?![A-Za-z0-9_-])",
        text,
    ) is not None


def parse_since(value: str | None) -> int | None:
    if not value:
        return None
    raw = value.strip()
    if raw.isdigit():
        number = int(raw)
        return number * 1000 if number < 10_000_000_000 else number
    try:
        return int(datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError as exc:
        raise SystemExit(f"invalid --since value: {value}") from exc


def load_session(conn: sqlite3.Connection, session_id: str) -> sqlite3.Row | None:
    """OpenCode has used both `session` and `session_v2`; prefer v2."""
    queries = [
        "SELECT id, title, slug, directory, time_created, time_updated, time_busy, time_idle, idle_outcome FROM session_v2 WHERE id = ?",
        "SELECT id, title, slug, directory, time_created, time_updated, NULL AS time_busy, NULL AS time_idle, NULL AS idle_outcome FROM session WHERE id = ?",
    ]
    for sql in queries:
        try:
            row = conn.execute(sql, (session_id,)).fetchone()
        except sqlite3.Error:
            continue
        if row is not None:
            return row
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--session", required=True, help="exact OpenCode session id (ses_...)")
    parser.add_argument("--dispatch-id", required=True, help="unique dispatch id, e.g. FD-...")
    parser.add_argument("--timeout", type=int, default=120, help="seconds before no-ack is stuck (default 120)")
    parser.add_argument("--db", default=DEFAULT_DB, help="OpenCode SQLite database")
    parser.add_argument("--since", help="dispatch start time (ISO 8601 or epoch); inferred from the user prompt when omitted")
    parser.add_argument("--json", action="store_true", help="kept for compatibility; output is always JSON")
    args = parser.parse_args()

    db = os.path.expanduser(args.db)
    if not os.path.exists(db):
        print(json.dumps({"ok": False, "status": "error", "error": f"database not found: {db}"}))
        return 1

    now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        conn.row_factory = sqlite3.Row
        session = load_session(conn, args.session)
        if session is None:
            print(json.dumps({"ok": False, "status": "session_not_found", "sessionId": args.session}))
            return 4

        latest = conn.execute(
            "SELECT id, type, time_created, time_updated, data FROM session_message "
            "WHERE session_id = ? ORDER BY time_created DESC LIMIT 1",
            (args.session,),
        ).fetchone()
        latest_data = parse_json(latest["data"]) if latest else {}
        latest_outcome = latest_data.get("outcome") if isinstance(latest_data, dict) else None

        start_rows = conn.execute(
            "SELECT time_created, data FROM session_message "
            "WHERE session_id = ? AND type = 'user' AND instr(data, ?) > 0 "
            "ORDER BY time_created DESC",
            (args.session, args.dispatch_id),
        ).fetchall()
        started_at = None
        for row in start_rows:
            if exact_token(text_of(row["data"]), args.dispatch_id):
                started_at = row["time_created"]
                break
        if started_at is None:
            started_at = parse_since(args.since)

        ack = None
        ack_text = ""
        ack_rows = conn.execute(
            "SELECT p.message_id, p.type, p.time_created, p.data "
            "FROM session_part p "
            "JOIN session_message m ON m.id = p.message_id AND m.session_id = p.session_id "
            "WHERE p.session_id = ? AND m.type = 'assistant' AND p.type = 'text' "
            "AND instr(p.data, ?) > 0 "
            "ORDER BY p.time_created DESC",
            (args.session, args.dispatch_id),
        ).fetchall()
        for row in ack_rows:
            text = text_of(row["data"])
            if not exact_ack(text, args.dispatch_id):
                continue
            if started_at is not None and row["time_created"] < started_at:
                continue
            ack = row
            ack_text = text
            break

        idle = conn.execute(
            "SELECT time_created, data FROM session_message "
            "WHERE session_id = ? AND type = 'idle' ORDER BY time_created DESC LIMIT 1",
            (args.session,),
        ).fetchone()
        session_idle_at = session["time_idle"] or None
        message_idle_at = idle["time_created"] if idle else None
        idle_values = [value for value in (session_idle_at, message_idle_at) if value]
        idle_at = max(idle_values) if idle_values else None
        busy_at = session["time_busy"] or None
        activity_row = conn.execute(
            "SELECT MAX(time_created) AS at FROM session_part "
            "WHERE session_id = ? AND time_created >= ?",
            (args.session, started_at or 0),
        ).fetchone()
        last_activity_at = max(
            latest["time_created"] if latest and latest["time_created"] else 0,
            activity_row["at"] if activity_row and activity_row["at"] else 0,
            session["time_updated"] or 0,
        ) or None
        session_state = (
            "working"
            if busy_at and (not idle_at or busy_at > idle_at)
            else "idle"
            if idle_at or (latest and latest["type"] == "idle")
            else "working"
            if latest and latest["type"] in ("assistant", "user")
            else "unknown"
        )

        base = {
            "sessionId": args.session,
            "dispatchId": args.dispatch_id,
            "title": session["title"] or session["slug"],
            "directory": session["directory"],
            "startedAt": iso(started_at),
            "lastActivityAt": iso(last_activity_at),
            "sessionState": session_state,
            "busyAt": iso(busy_at),
            "sessionIdleAt": iso(session_idle_at),
            "latestMessage": {
                "id": latest["id"] if latest else None,
                "type": latest["type"] if latest else None,
                "at": iso(latest["time_created"] if latest else None),
                "outcome": latest_outcome,
            },
            "latestIdleAt": iso(idle_at),
            "timeoutSeconds": args.timeout,
        }

        if ack:
            base.update(
                {
                    "ok": True,
                    "status": "acknowledged",
                    "ackAt": iso(ack["time_created"]),
                    "ackText": ack_text[:300],
                    "ageSeconds": round((now_ms - ack["time_created"]) / 1000, 1),
                }
            )
            print(json.dumps(base, ensure_ascii=False))
            return 0

        if started_at is None:
            base.update(
                {
                    "ok": False,
                    "status": "pending",
                    "reason": "no ack and no dispatch start time (use --since)",
                }
            )
            print(json.dumps(base, ensure_ascii=False))
            return 3

        age = (now_ms - started_at) / 1000
        inactive = (now_ms - (last_activity_at or started_at)) / 1000
        base["ageSeconds"] = round(age, 1)
        base["inactiveSeconds"] = round(inactive, 1)
        if idle_at is not None and idle_at >= started_at:
            base.update(
                {
                    "ok": False,
                    "status": "stuck",
                    "reason": "session went idle after dispatch without an ack",
                }
            )
            print(json.dumps(base, ensure_ascii=False))
            return 2
        # A timeout is inactivity, not total turn length. A long turn that is
        # still writing parts is working, not stuck.
        if age >= args.timeout and inactive >= args.timeout:
            base.update(
                {
                    "ok": False,
                    "status": "stuck",
                    "reason": f"no ack and no new activity for {args.timeout}s",
                }
            )
            print(json.dumps(base, ensure_ascii=False))
            return 2

        base.update(
            {
                "ok": False,
                "status": "pending",
                "reason": "no ack yet; timeout has not elapsed",
            }
        )
        print(json.dumps(base, ensure_ascii=False))
        return 3
    except (sqlite3.Error, OSError) as exc:
        print(json.dumps({"ok": False, "status": "error", "error": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
