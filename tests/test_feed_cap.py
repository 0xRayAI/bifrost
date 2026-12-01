"""The collector store keeps the live window and the cards still on the board.

Historical check runs stay out of the process. The newest LIVE_FEED_CAP events
stay, so the document the board serves does not change.
"""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "collector"))

import feed_cap  # noqa: E402
import live_board  # noqa: E402
import live_collect  # noqa: E402


NOW = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc).timestamp()
CAP = 4
SHA = "a" * 40
OLD_SHA = "b" * 40


def ev(eid, kind, t, **extra):
    row = {
        "id": eid,
        "t_ct": t,
        "kind": kind,
        "from": "GitHub",
        "to": "GitHub",
        "repo": "org/app",
        "label": kind,
        "source": "https://github.com/org/app",
        "src_file": "github-api",
    }
    row.update(extra)
    return row


def fixture():
    rows = [
        ev("org/app#1:open", "pr_open", "2026-11-01T12:00:00+00:00", number=1, title="Open work", pr_state="open", sha=SHA),
        ev("org/app#1:commit", "pr_commit", "2026-11-20T12:00:00+00:00", number=1, sha=SHA),
        ev("org/app:check:open", "check_run", "2026-11-20T12:05:00+00:00", sha=SHA, conclusion="success"),
        ev("org/app#1:review", "review", "2026-11-21T12:00:00+00:00", number=1, sha=SHA, state="APPROVED"),
        ev("org/app#2:open", "pr_open", "2026-10-01T12:00:00+00:00", number=2, title="Old", pr_state="closed"),
        ev("org/app#2:merged", "merged", "2026-10-02T12:00:00+00:00", number=2, sha=OLD_SHA),
        ev("org/app#3:open", "issue_open", "2026-09-01T12:00:00+00:00", number=3, title="Still open"),
        ev("org/app#4:open", "pr_open", "2026-08-01T12:00:00+00:00", number=4, title="Fixes three", fixes=[3], pr_state="closed"),
        ev("org/app#4:merged", "merged", "2026-08-02T12:00:00+00:00", number=4),
        ev("org/app:check:old-fix", "check_run", "2026-08-02T13:00:00+00:00", sha="c" * 40, conclusion="success"),
        ev("deploy:old", "deploy_pending", "2026-07-01T12:00:00+00:00", sha="d" * 40),
        ev("tag:old", "tag", "2026-06-01T12:00:00+00:00"),
        ev("commit:old", "commit", "2026-06-02T12:00:00+00:00", sha="e" * 40),
        ev("recent:check", "check_run", "2026-12-01T06:00:00+00:00", sha="f" * 40, conclusion="success"),
        ev("recent:deploy", "deploy", "2026-12-01T11:00:00+00:00", sha="d" * 40),
    ]
    for i in range(12):
        rows.append(ev(
            f"org/app:check:closed:{i}", "check_run", f"2026-10-03T12:{i:02d}:00+00:00",
            sha=OLD_SHA, conclusion="success",
        ))
    state = {
        "prs": {
            "1": {"state": "open", "head": SHA, "updated_at": "2026-11-21T12:00:00Z"},
            "2": {"state": "closed", "merged_at": "2026-10-02T12:00:00Z", "updated_at": "2026-10-02T12:00:00Z"},
            "4": {"state": "closed", "merged_at": "2026-08-02T12:00:00Z", "updated_at": "2026-08-02T12:00:00Z"},
        }
    }
    return {row["id"]: row for row in rows}, state


def window_ids(events, cap):
    rows = list(events.values()) if isinstance(events, dict) else list(events)
    return {e["id"] for e in feed_cap.window_events(rows, cap)}


class FeedCapTest(unittest.TestCase):
    def test_keep_window_matches_the_closed_card_window(self):
        self.assertEqual(feed_cap.BOARD_KEEP_S, live_board.CLOSED_KEEP_S)

    def test_compact_keeps_the_live_window_and_open_cards(self):
        events, state = fixture()
        kept = feed_cap.compact_stored_events(events, state, CAP, now=NOW)
        ids = set(kept)
        self.assertEqual(window_ids(kept, CAP), window_ids(events, CAP))
        self.assertIn("org/app:check:open", ids)
        self.assertIn("org/app#1:open", ids)
        self.assertIn("org/app#1:review", ids)
        self.assertIn("org/app#3:open", ids)
        self.assertIn("org/app#4:open", ids)
        self.assertIn("org/app#4:merged", ids)
        self.assertIn("deploy:old", ids)
        self.assertIn("recent:check", ids)
        self.assertNotIn("org/app:check:old-fix", ids)
        self.assertNotIn("commit:old", ids)
        self.assertNotIn("org/app#2:open", ids)
        for i in range(12):
            self.assertNotIn(f"org/app:check:closed:{i}", ids)
        self.assertLess(len(kept), len(events) / 2)

    def test_compact_is_idempotent(self):
        events, state = fixture()
        once = feed_cap.compact_stored_events(events, state, CAP, now=NOW)
        twice = feed_cap.compact_stored_events(once, state, CAP, now=NOW)
        self.assertEqual(set(once), set(twice))

    def test_cap_zero_keeps_the_store(self):
        events, state = fixture()
        kept = feed_cap.compact_stored_events(events, state, 0, now=NOW)
        self.assertEqual(set(kept), set(events))

    def test_open_card_model_matches(self):
        events, state = fixture()
        kept = feed_cap.compact_stored_events(events, state, CAP, now=NOW)
        full = live_board.model(list(events.values()), now=NOW)
        slim = live_board.model(list(kept.values()), now=NOW)
        def by_key(model):
            return {c["key"]: (c.get("state"), c.get("stage"), c.get("head")) for c in model["cards"]}
        full_cards = by_key(full)
        slim_cards = by_key(slim)
        self.assertIn("org/app#1", full_cards)
        self.assertEqual(slim_cards.get("org/app#1"), full_cards["org/app#1"])
        self.assertNotIn("org/app#2", slim_cards)
        self.assertNotIn("org/app#2", full_cards)

    def test_collector_load_drops_closed_ci(self):
        events, state = fixture()
        state = dict(state)
        state["ci"] = {f"{i:040x}": {"done": True, "date": "2020-01-01T00:00:00Z"} for i in range(600)}
        state["ci"][SHA] = {"done": True, "date": "2020-01-01T00:00:00Z"}
        previous = os.environ.get("LIVE_FEED_CAP")
        os.environ["LIVE_FEED_CAP"] = str(CAP)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                store = Path(tmp) / "store"
                store.mkdir()
                path = store / "app.json"
                path.write_text(json.dumps({"events": events, "state": state}), encoding="utf-8")
                logs = []
                col = live_collect.RepoCollector("org/app", store, type("FF", (), {"CT": timezone.utc})(), logs.append)
                self.assertIn("org/app:check:open", col.ev)
                self.assertNotIn("org/app:check:closed:0", col.ev)
                self.assertIn(SHA, col.st["ci"])
                self.assertLess(len(col.st["ci"]), 600)
                col.save()
                saved = json.loads(path.read_text(encoding="utf-8"))
                self.assertNotIn("org/app:check:closed:0", saved["events"])
                self.assertIn("org/app#1:open", saved["events"])
                self.assertTrue(any("retained" in line for line in logs))
        finally:
            if previous is None:
                os.environ.pop("LIVE_FEED_CAP", None)
            else:
                os.environ["LIVE_FEED_CAP"] = previous

    def test_large_store_compacts_in_a_child(self):
        events, state = fixture()
        previous = os.environ.get("LIVE_FEED_CAP")
        os.environ["LIVE_FEED_CAP"] = str(CAP)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "app.json"
                path.write_text(json.dumps({"events": events, "state": state}), encoding="utf-8")
                before = path.stat().st_size
                feed_cap.ensure_store_compact(path, min_bytes=1)
                saved = json.loads(path.read_text(encoding="utf-8"))
                self.assertNotIn("org/app:check:closed:0", saved["events"])
                self.assertIn("org/app:check:open", saved["events"])
                self.assertLess(path.stat().st_size, before)
        finally:
            if previous is None:
                os.environ.pop("LIVE_FEED_CAP", None)
            else:
                os.environ["LIVE_FEED_CAP"] = previous


class DeployStaleTest(unittest.TestCase):
    def test_later_deploy_does_not_become_a_stale_gap(self):
        import deploy_status
        sha_a = "a" * 40
        sha_b = "b" * 40
        rows = [
            ev("c1", "commit", "2026-10-01T12:00:00+00:00", sha=sha_a, branches=["main"]),
            ev("pend", "deploy_pending", "2026-10-01T12:01:00+00:00", sha=sha_a, state="pending"),
            ev("c2", "commit", "2026-10-02T12:00:00+00:00", sha=sha_b, branches=["main"]),
            ev("ship", "deploy", "2026-10-02T12:05:00+00:00", sha=sha_b, state="success"),
            ev("noise", "check_run", "2026-06-01T12:00:00+00:00", sha="c" * 40, conclusion="success"),
        ]
        events = {row["id"]: row for row in rows}
        full = deploy_status.classify(rows, now=NOW)
        self.assertEqual(full["stale"], [])
        self.assertIn("pend", full["dropped"])
        kept = feed_cap.compact_stored_events(events, {"prs": {}}, 1, now=NOW)
        again = deploy_status.classify(list(kept.values()), now=NOW)
        self.assertEqual(again["stale"], [])
        self.assertIn("pend", kept)
        self.assertIn("c1", kept)
        self.assertIn("c2", kept)
        self.assertNotIn("noise", kept)


if __name__ == "__main__":
    unittest.main()
