#!/usr/bin/env python3
"""Regression tests for the GitHub <-> Freebuff bridge.

Run:
  python3 _process/bin/freebuff-github.test.py

These tests never touch the real Freebuff DB, UI, watcher or GitHub. They build
a temporary SQLite DB, a fake watcher state, and a fake fgui executable that
returns the same JSON shape as the real dry-run/delivery path.
"""
from __future__ import annotations

import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("freebuff_github", HERE / "freebuff-github.py")
bridge = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(bridge)

LOCAL = "11111111-1111-4111-8111-111111111111"
RUNNING = "22222222-2222-4222-8222-222222222222"
CLOUD = "33333333-3333-4333-8333-333333333333"
AMBIG_A = "aaaa1111-1111-4111-8111-111111111111"
AMBIG_B = "aaaa2222-2222-4222-8222-222222222222"


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        bridge.DB_GLOB = str(root / "*.db")
        bridge.WATCH_STATE = root / "watcher.json"
        bridge.STATE_PATH = root / "state.json"
        self.db = root / "desktop-v2.db"
        self.fake_fgui = root / "fgui.py"
        self.fake_fgui.write_text(
            "import json, sys\n"
            "dry = '--dry-run' in sys.argv\n"
            "print(json.dumps({'app': 'Freebuff', 'delivered': not dry, "
            "'last_prompt_at': 4242, 'title': 'Fake title', 'dry_run': dry}))\n",
            encoding="utf-8",
        )
        bridge.FGUI = self.fake_fgui
        self._build_db()
        bridge.WATCH_STATE.write_text(json.dumps({"sessions": {"freebuff": []}}), encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def _build_db(self):
        conn = sqlite3.connect(self.db)
        conn.execute(
            "CREATE TABLE threads ("
            "id TEXT, title TEXT, model TEXT, turn_state TEXT, last_prompt_at INTEGER, "
            "last_turn_finished_at INTEGER, last_turn_outcome TEXT, turn_alive_at INTEGER, "
            "updated_at INTEGER, queue_paused INTEGER, harness_state TEXT, project_path TEXT)"
        )
        sage = "/Users/chiwah/src/work/sage-prototypes"
        other = "/Users/chiwah/src/Health-tracker"
        rows = [
            (LOCAL, "Local idle", "model-a", "idle", 100, 90, "succeeded", None, 300, 0, "{}", sage),
            (RUNNING, "Local running", "model-a", "running", 100, None, None, 1, 400, 0, "{}", sage),
            (CLOUD, "Cloud thread", "model-b", "idle", 100, None, None, None, 500, 0,
             json.dumps({"cloudThreadId": CLOUD}), sage),
            (AMBIG_A, "Ambiguous A", "model-c", "idle", 100, 90, "succeeded", None, 600, 0, "{}", other),
            (AMBIG_B, "Ambiguous B", "model-c", "idle", 100, 90, "succeeded", None, 700, 0, "{}", other),
        ]
        conn.executemany("INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", rows)
        conn.execute(
            "CREATE TABLE messages (seq INTEGER, thread_id TEXT, role TEXT, parts_json TEXT, ts INTEGER)"
        )
        conn.executemany(
            "INSERT INTO messages VALUES (?,?,?,?,?)",
            [
                (1, LOCAL, "user", json.dumps([{"kind": "text", "text": "please inspect"}]),
                 1000),
                (2, LOCAL, "assistant",
                 json.dumps([
                     {"kind": "reasoning", "text": "internal chain of thought"},
                     {"kind": "text", "text": "token ghp_" + "a" * 30 + " is here"},
                 ]), 2000),
                (3, LOCAL, "assistant", json.dumps([{"kind": "text", "text": "second"}]),
                 3000),
            ],
        )
        conn.commit()
        conn.close()

    def test_state_paths_are_per_issue(self):
        a = bridge.state_path_for("cwah123/sage-prototypes", 112)
        b = bridge.state_path_for("cwah123/sage-prototypes", 113)
        self.assertNotEqual(a, b)
        self.assertIn("112", a.name)

    def test_parse_view_and_send(self):
        self.assertEqual(
            bridge.parse_command("/freebuff view " + LOCAL),
            {"command": "view", "thread": LOCAL},
        )
        parsed = bridge.parse_command("/freebuff send " + LOCAL + " fix this\nand that")
        self.assertEqual(parsed["command"], "send")
        self.assertEqual(parsed["thread"], LOCAL)
        self.assertEqual(parsed["message"], "fix this\nand that")
        self.assertIsNone(bridge.parse_command("not a command"))
        self.assertIn("error", bridge.parse_command("/freebuff send " + LOCAL))
        self.assertIn("error", bridge.parse_command("/freebuff nope"))

    def test_view_list_is_public_and_bounded(self):
        payload = bridge.view_payload(bridge.read_threads())
        serialized = json.dumps(payload)
        self.assertEqual(payload["threads"], 5)
        self.assertNotIn("harness_state", serialized)
        self.assertNotIn("sessionState", serialized)
        self.assertNotIn("db", serialized)
        self.assertEqual(payload["items"][0]["id"], AMBIG_B)
        scoped = bridge.view_payload(bridge.read_threads(), project="sage-prototypes")
        self.assertEqual(scoped["threads"], 3)
        self.assertNotIn("Ambiguous A", json.dumps(scoped))

    def test_view_thread_messages_are_redacted_and_bounded(self):
        payload = bridge.view_payload(bridge.read_threads(), LOCAL, include_messages=True)
        self.assertEqual(payload["messageCount"], 3)
        self.assertNotIn("ghp_", json.dumps(payload))
        self.assertEqual(payload["messages"][-1]["text"], "second")
        self.assertNotIn("chain of thought", json.dumps(payload))
        rendered = bridge.render_view(payload)
        self.assertIn("Local idle", rendered)
        self.assertIn("State: idle", rendered)
        self.assertIn("assistant", rendered)
        self.assertNotIn("chain of thought", rendered)

    def test_select_exact_prefix_and_ambiguous(self):
        threads = bridge.read_threads()
        self.assertEqual(bridge.select_thread(threads, LOCAL)["id"], LOCAL)
        self.assertEqual(bridge.select_thread(threads, "11111111")["id"], LOCAL)
        with self.assertRaises(bridge.BridgeError) as ctx:
            bridge.select_thread(threads, "aaaa")
        self.assertEqual(ctx.exception.code, 4)
        with self.assertRaises(bridge.BridgeError):
            bridge.select_thread(threads, "deadbeef")

    def test_busy_guard(self):
        threads = bridge.read_threads()
        bridge.assert_sendable(threads[LOCAL])
        with self.assertRaises(bridge.BridgeError) as ctx:
            bridge.assert_sendable(threads[RUNNING])
        self.assertEqual(ctx.exception.code, 3)
        with self.assertRaises(bridge.BridgeError) as ctx:
            bridge.assert_sendable(threads[CLOUD])
        self.assertEqual(ctx.exception.code, 3)
        # The watcher stores an 8-character prefix, not the full UUID.
        bridge.WATCH_STATE.write_text(
            json.dumps({"sessions": {"freebuff": [{"id": CLOUD[:8], "busy": False}]}}),
            encoding="utf-8",
        )
        bridge.assert_sendable(threads[CLOUD])
        old = time.time() - 3600
        os.utime(bridge.WATCH_STATE, (old, old))
        with self.assertRaises(bridge.BridgeError) as ctx:
            bridge.assert_sendable(threads[CLOUD])
        self.assertIn("stale-watcher", ctx.exception.message)
        bridge.WATCH_STATE.write_text(
            json.dumps({"sessions": {"freebuff": [{"id": CLOUD[:8], "busy": True}]}}),
            encoding="utf-8",
        )
        with self.assertRaises(bridge.BridgeError):
            bridge.assert_sendable(threads[CLOUD])
        recent = dict(threads[LOCAL])
        recent["turn_alive_at"] = int(time.time() * 1000)
        with self.assertRaises(bridge.BridgeError):
            bridge.assert_sendable(recent)

    def test_view_effective_cloud_state(self):
        bridge.WATCH_STATE.write_text(
            json.dumps({"sessions": {"freebuff": [{"id": CLOUD[:8], "busy": True}]}}),
            encoding="utf-8",
        )
        payload = bridge.view_payload(bridge.read_threads(), CLOUD)
        self.assertEqual(payload["thread"]["turnState"], "busy")
        self.assertIn("State: busy", bridge.render_view(payload))

    def test_fgui_timeout_is_a_bridge_error(self):
        thread = bridge.read_threads()[LOCAL]
        with mock.patch.object(
            bridge.subprocess, "run",
            side_effect=subprocess.TimeoutExpired("fgui", 180),
        ):
            with self.assertRaises(bridge.BridgeError) as ctx:
                bridge.fgui_send(thread, "hello")
        self.assertEqual(ctx.exception.code, 5)

    def test_gh_timeout_is_a_bridge_error(self):
        with mock.patch.object(
            bridge.subprocess, "run",
            side_effect=subprocess.TimeoutExpired("gh", 30),
        ):
            with self.assertRaises(bridge.BridgeError) as ctx:
                bridge.run_gh("issue", "view", "112")
        self.assertEqual(ctx.exception.code, 4)

    def test_delivery_survives_github_reply_failure(self):
        thread = bridge.read_threads()[LOCAL]
        original = bridge.post_comment
        bridge.post_comment = lambda repo, issue, body: (_ for _ in ()).throw(
            bridge.BridgeError(4, "github unavailable")
        )
        try:
            result = bridge.send_to_thread(
                "cwah123/sage-prototypes", 112, thread, "hello", post=True,
            )
        finally:
            bridge.post_comment = original
        self.assertTrue(result["ok"])
        self.assertTrue(result["sent"])
        self.assertFalse(result["replyPosted"])
        self.assertIn("github unavailable", result["replyError"])

    def test_view_messages_requires_thread(self):
        with self.assertRaises(bridge.BridgeError) as ctx:
            bridge.main(["view", "--messages", "--json"])
        self.assertEqual(ctx.exception.code, 2)

    def test_fgui_dry_run_and_delivery(self):
        thread = bridge.read_threads()[LOCAL]
        plan = bridge.fgui_send(thread, "hello", dry_run=True)
        self.assertTrue(plan["dry_run"])
        self.assertFalse(plan["delivered"])
        delivered = bridge.fgui_send(thread, "hello", dry_run=False)
        self.assertTrue(delivered["delivered"])
        self.assertEqual(delivered["last_prompt_at"], 4242)

    def test_handle_send_dry_run_no_post(self):
        result = bridge.handle_command(
            "cwah123/sage-prototypes", None,
            {"command": "send", "thread": LOCAL, "message": "hello"},
            dry_run=True,
        )
        self.assertTrue(result["ok"])
        self.assertFalse(result["sent"])
        self.assertEqual(result["thread"]["id"], LOCAL)
        self.assertIn("Freebuff delivery", result["reply"])

    def test_actor_allowlist(self):
        actors = {"cwahli"}
        self.assertTrue(bridge.allowed_actor({"user": {"login": "CWAHLI", "type": "User"}}, actors))
        self.assertFalse(bridge.allowed_actor({"user": {"login": "cwahli", "type": "Bot"}}, actors))
        self.assertFalse(bridge.allowed_actor({"user": {"login": "mallory", "type": "User"}}, actors))

    def test_watch_skips_existing_then_handles_new_view(self):
        comments = [
            {"id": 100, "body": "/freebuff view", "user": {"login": "cwahli", "type": "User"}},
        ]
        original = bridge.fetch_comments
        bridge.fetch_comments = lambda repo, issue: comments
        try:
            args = SimpleNamespace(
                repo="cwah123/sage-prototypes", issue=112, actor=["cwahli"],
                replay=False, dry_run=True, once=True,
            )
            self.assertEqual(bridge.watch(args), 0)
            state_path = bridge.state_path_for("cwah123/sage-prototypes", 112)
            self.assertEqual(bridge.load_state(state_path)["seen"]["cwah123/sage-prototypes#112"], 100)
            comments.append(
                {"id": 101, "body": "/freebuff view " + LOCAL,
                 "user": {"login": "cwahli", "type": "User"}}
            )
            self.assertEqual(bridge.watch(args), 0)
            state = bridge.load_state(state_path)
            self.assertIn("101", state["processed"])
            self.assertEqual(state["seen"]["cwah123/sage-prototypes#112"], 101)
        finally:
            bridge.fetch_comments = original

    def test_watch_claims_send_before_transport(self):
        comments = [
            {"id": 100, "body": "/freebuff view", "user": {"login": "cwahli", "type": "User"}},
        ]
        original_fetch, original_handle, original_post = (
            bridge.fetch_comments, bridge.handle_command, bridge.post_comment,
        )
        observed = {}

        def fake_handle(repo, issue, command, dry_run=False, project=""):
            state_path = bridge.state_path_for("cwah123/sage-prototypes", 112)
            observed["status"] = bridge.load_state(state_path)["processed"]["101"]["status"]
            raise bridge.BridgeError(5, "fake transport failure")

        bridge.fetch_comments = lambda repo, issue: comments
        bridge.post_comment = lambda repo, issue, body: ""
        bridge.handle_command = fake_handle
        try:
            args = SimpleNamespace(
                repo="cwah123/sage-prototypes", issue=112, actor=["cwahli"],
                replay=False, dry_run=False, once=True,
            )
            self.assertEqual(bridge.watch(args), 0)
            comments.append(
                {"id": 101, "body": "/freebuff send " + LOCAL + " hi",
                 "user": {"login": "cwahli", "type": "User"}}
            )
            self.assertEqual(bridge.watch(args), 0)
            self.assertEqual(observed["status"], "sending")
            state_path = bridge.state_path_for("cwah123/sage-prototypes", 112)
            self.assertEqual(bridge.load_state(state_path)["processed"]["101"]["status"], "error:5")
        finally:
            bridge.fetch_comments, bridge.handle_command, bridge.post_comment = (
                original_fetch, original_handle, original_post,
            )

    def test_watch_reports_stranded_send_once(self):
        comments = [
            {"id": 100, "body": "/freebuff view", "user": {"login": "cwahli", "type": "User"}},
            {"id": 101, "body": "/freebuff send " + LOCAL + " hi",
             "user": {"login": "cwahli", "type": "User"}},
        ]
        state = {
            "seen": {"cwah123/sage-prototypes#112": 101},
            "processed": {"101": {"status": "sending", "command": "send"}},
        }
        state_path = bridge.state_path_for("cwah123/sage-prototypes", 112)
        bridge.save_state(state, state_path)
        posts = []
        original_fetch, original_post = bridge.fetch_comments, bridge.post_comment
        bridge.fetch_comments = lambda repo, issue: comments
        bridge.post_comment = lambda repo, issue, body: posts.append(body) or ""
        try:
            args = SimpleNamespace(
                repo="cwah123/sage-prototypes", issue=112, actor=["cwahli"],
                replay=False, dry_run=False, once=True,
            )
            self.assertEqual(bridge.watch(args), 0)
            self.assertEqual(len(posts), 1)
            self.assertIn("in doubt", posts[0])
            self.assertEqual(bridge.load_state(state_path)["processed"]["101"]["status"], "in_doubt")
            self.assertEqual(bridge.watch(args), 0)
            self.assertEqual(len(posts), 1)
        finally:
            bridge.fetch_comments, bridge.post_comment = original_fetch, original_post

    def test_redact(self):
        self.assertEqual(bridge.redact("ghp_" + "x" * 30), "[redacted]")
        self.assertEqual(bridge.redact("ordinary text"), "ordinary text")


if __name__ == "__main__":
    unittest.main(verbosity=2)
