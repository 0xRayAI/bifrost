"""bifrost#193: trusted ## Packet comments update issue cards, and a reply by R stops repeat wakes."""
import contextlib
import copy
import io
import json
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
FEED = Path(os.environ.get("MESH_FEED_DIR", HERE.parent / "collector"))
sys.path.insert(0, str(FEED))
import inbox_pass  # noqa: E402
import live_board  # noqa: E402
import live_collect as uc  # noqa: E402
import live_flow  # noqa: E402

REPO = "0xRayAI/xray"
FIXTURE = json.loads((HERE / "fixtures" / "comment-packets-193.json").read_text())


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Client:
    token = None

    def __init__(self):
        self.issues = []
        self.comments = []

    def rest(self, path, params=None, etag=None, essential=False):
        if path.endswith("/issues/comments"):
            if getattr(self, "enforce_etag", False) and etag == "old":
                return 304, None, None, None
            return 200, sorted(self.comments, key=lambda c: c["updated_at"], reverse=True), None, None
        if path.endswith("/issues"):
            return 200, list(self.issues), None, None
        return 200, [], None, None


class CommentPackets193(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        run = Path(self.tmp.name)
        drop = ("LIVE_NODE_MAP", "SEAT_BOTS", "SEAT_WATCHERS", "LIVE_INBOX", "FEED", "INBOX_STATE", "INBOX_CACHE", "LIVE_OWNER")
        env = {k: v for k, v in os.environ.items() if k not in drop}
        self.enterContext(mock.patch.dict(os.environ, env, clear=True))
        ff = type("FF", (), {"CT": ZoneInfo("America/Chicago")})
        self.col = uc.RepoCollector(REPO, run / "store", ff, lambda *a: None)
        self.client = Client()
        self.now = int(time.time())
        self.base = self.now - 4 * 3600
        for name, value in {
            "FEED": run / "live-events.json",
            "INBOX": run / "inbox-spool",
            "STATE": run / "inbox-state.json",
            "CACHE": run / "inbox-events.json",
            "ACTIVITY": run / "activity.jsonl",
        }.items():
            self.enterContext(mock.patch.object(inbox_pass, name, value))
        self.enterContext(mock.patch.object(live_board, "CACHE", run / "inbox-events.json"))
        self.enterContext(mock.patch.object(inbox_pass.inbox, "maybe_board", lambda *a, **k: None))
        self.cid = 1000

    def load(self, replies=True):
        for key, f in FIXTURE.items():
            n = int(key)
            created = datetime.fromisoformat(f["created_at"].replace("Z", "+00:00")).timestamp()
            t = iso(self.base)
            self.client.issues.append({"number": n, "title": f["title"], "body": f["body"], "user": {"login": f["login"]},
                                       "state": "open", "closed_at": None, "labels": [], "created_at": t, "updated_at": t,
                                       "html_url": f"https://github.com/{REPO}/issues/{n}"})
            if replies:
                for c in f["comments"]:
                    ct = datetime.fromisoformat(c["created_at"].replace("Z", "+00:00")).timestamp()
                    self.add(n, c["login"], c["body"], int((ct - created) // 60) + 1, cid=c["id"])

    def add(self, n, login, body, minute, cid=None):
        self.cid += 1
        cid = cid or self.cid
        t = iso(self.base + minute * 60)
        self.client.comments.append({"id": cid, "body": body, "user": {"login": login}, "created_at": t, "updated_at": t,
                                     "issue_url": f"https://api.github.com/repos/{REPO}/issues/{n}",
                                     "html_url": f"https://github.com/{REPO}/issues/{n}#issuecomment-{cid}"})
        return f"{REPO}!{n}:comment:{cid}"

    def events(self):
        self.col.poll_issues(self.client)
        self.col.poll_comments(self.client)
        events = [dict(e) for e in self.col.ev.values()]
        live_flow.Flow.from_facts({}, uc.node).apply(events)
        return uc.fleet_only(events)

    def cards(self, now=None):
        return {c["number"]: c for c in live_board.model(self.events(), now=now or self.now)["cards"] if c.get("number")}

    def test_1556_lookout_packet_comment_hands_card_to_nibbler(self):
        self.load()
        c = self.cards()[1556]
        self.assertEqual(c["packet"]["raci"], "R=nibbler A=Blaze C=lookout I=bity")
        self.assertEqual(c["packet"]["next owner"], "nibbler")
        self.assertEqual(c["owner"], "nibbler")
        self.assertTrue(c["packet"]["goal"].startswith("Share Lookout v2"))
        self.assertTrue(c.get("comment_handoff_t"))
        self.assertFalse(c.get("r_reply"), "nibbler has not answered the new assignment yet")

    def test_1557_voice_reply_clears_stall(self):
        self.load()
        c = self.cards()[1557]
        self.assertEqual(c["packet"]["raci"], "R=voice A=Blaze C=herald I=blinky")
        self.assertEqual((c.get("r_reply") or {}).get("seat"), "voice")
        # bifrost#196: the reply holds stall off only for the stall window after it.
        fresh = self.cards(now=int(c["r_reply"]["t"]) // 1000 + 60)[1557]
        self.assertFalse(fresh["stall"])
        for e in self.col.ev.values():
            self.assertNotIn("body", e)

    def test_196_reply_resets_stall_clock_instead_of_disabling_it(self):
        self.load()
        c = self.cards()[1557]
        reply_t = int(c["r_reply"]["t"]) // 1000
        self.assertGreater(self.now - reply_t, live_board.STALL_S, "fixture reply is older than the stall window")
        self.assertTrue(c["stall"], "an R reply older than the stall window stalls again (#196)")

    def test_only_real_packet_blocks_from_fleet_or_owner_change_the_card(self):
        self.load(replies=False)
        fence = chr(96) * 3
        ignored = [
            ("forge0x1[bot]", "Please add a ## Packet block.\nraci: R=forge A=critic\n- next owner: forge"),
            ("forge0x1[bot]", "Packet: raci: R=forge A=critic | next owner: forge"),
            ("forge0x1[bot]", fence + "\n## Packet\nraci: R=forge A=critic\n- next owner: forge\n" + fence),
            ("forge0x1[bot]", "> ## Packet\n> raci: R=forge A=critic"),
            ("forge0x1[bot]", "## Packet notes\nraci: R=forge A=critic"),
            ("forge0x1[bot]", "## Packet\nSee the example below.\nraci: R=forge A=critic"),
            ("forge0x1[bot]", "## Packet\n- evidence: none\n\n## Notes\nraci: R=forge A=critic"),
            ("github-actions[bot]", "## Packet\nraci: R=forge A=critic\n- next owner: forge"),
            ("stranger-person", "## Packet\nraci: R=forge A=critic\n- next owner: forge"),
        ]
        for i, (login, body) in enumerate(ignored):
            self.add(1556, login, body, 10 + i)
        c = self.cards()[1556]
        self.assertEqual(c["packet"]["raci"], "R=lookout A=Blaze C=nibbler I=bity")
        self.assertEqual(c["packet"]["next owner"], "lookout")
        self.assertFalse(c.get("r_reply"))

        self.add(1556, "htafolla", "## Packet\r\nraci: R=nibbler A=Blaze\r\n", 30)
        c = self.cards()[1556]
        self.assertEqual(c["packet"]["raci"], "R=nibbler A=Blaze")
        self.assertEqual(c["packet"]["next owner"], "nibbler")
        self.add(1556, "forge0x1[bot]", "Handing on.\n\n## Packet\n- next owner: herald\n", 40)
        c = self.cards()[1556]
        self.assertEqual(c["packet"]["raci"], "R=nibbler A=Blaze")
        self.assertEqual(c["packet"]["next owner"], "herald")

    def test_reply_lasts_until_reassignment_or_newer_ask(self):
        self.load(replies=False)
        self.add(1557, "herald0x[bot]", "Looking forward to this.", 5)
        self.add(1557, "htafolla", "Any update?", 6)
        self.assertFalse(self.cards()[1557].get("r_reply"))
        # An outsider's signature does not make the comment a voice reply.
        self.add(1557, "herald0x[bot]", "Signed note.\n\n— 0xRay Voice", 7)
        self.assertFalse(self.cards()[1557].get("r_reply"))

        self.add(1557, "htafolla", FIXTURE["1557"]["comments"][0]["body"], 10)
        self.assertEqual(self.cards()[1557]["r_reply"]["seat"], "voice")
        self.add(1557, "herald0x[bot]", "Thanks, received.", 11)
        self.assertTrue(self.cards()[1557].get("r_reply"), "unrelated chatter is not a new ask")

        self.add(1557, "htafolla", "@voice please add the image calibration steps.", 20)
        c = self.cards()[1557]
        self.assertFalse(c.get("r_reply"))
        self.assertTrue(c.get("r_ask_t"))
        self.assertTrue(c["stall"])

        self.add(1557, "htafolla", "## Packet\n- evidence: added\n\n— 0xRay Voice", 30)
        self.assertTrue(self.cards()[1557].get("r_reply"))
        self.add(1557, "forge0x1[bot]", "## Packet\nraci: R=nibbler A=Blaze\n- next owner: nibbler\n", 40)
        c = self.cards()[1557]
        self.assertEqual(c["packet"]["raci"], "R=nibbler A=Blaze")
        self.assertFalse(c.get("r_reply"))
        self.add(1557, "nibbler0x[bot]", "Done on my side.", 50)
        self.assertEqual(self.cards()[1557]["r_reply"]["seat"], "nibbler")

    def test_existing_store_rereads_comments_once(self):
        self.load()
        self.col.poll_issues(self.client)
        self.col.st["cur"]["comments"] = iso(self.now - 60)
        self.col.st["bf"].update({"comments:critic3": True, "comments:cursorbot": True})
        self.col.st["etags"]["comments"] = "old"
        self.client.enforce_etag = True
        self.col.poll_comments(self.client)
        c = {c["number"]: c for c in live_board.model(list(self.col.ev.values()), now=self.now)["cards"]}
        self.assertEqual(c[1556]["packet"]["next owner"], "nibbler")
        self.assertEqual(c[1557]["r_reply"]["seat"], "voice")

    def inbox(self, seat):
        p = inbox_pass.INBOX / f"{seat}.jsonl"
        return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []

    def run_pass(self):
        inbox_pass.FEED.write_text(json.dumps({"events": self.events()}))
        with contextlib.redirect_stdout(io.StringIO()):
            inbox_pass.cmd_pass()

    def test_python_missed_r_backfill_skips_answered_and_handed_off_issues(self):
        self.load()
        # Control issue: assigned to forge, no reply.
        control = copy.deepcopy(self.client.issues[1])
        control.update(number=1558, body="## Packet\nraci: R=forge A=critic\n", html_url=f"https://github.com/{REPO}/issues/1558")
        self.client.issues.append(control)
        self.run_pass()
        st = json.loads(inbox_pass.STATE.read_text())
        st["r_sent"] = {}
        inbox_pass.STATE.write_text(json.dumps(st))
        self.run_pass()
        synthetic = lambda seat: [l for l in self.inbox(seat) if ":r:" in str(l.get("id"))]
        self.assertEqual([l["number"] for l in synthetic("voice")], [])
        self.assertEqual([l["number"] for l in synthetic("lookout")], [])
        self.assertIn(1558, [l["number"] for l in synthetic("forge")])


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--cards":
        t = CommentPackets193("test_1557_voice_reply_clears_stall")
        t.setUp()
        try:
            t.load(replies="--before" not in sys.argv)
            cards = list(t.cards().values())
            if "--ask" in sys.argv:
                t.add(1557, "htafolla", "@voice please add one more section.", 200)
                cards = list(t.cards().values())
            print(json.dumps(cards))
        finally:
            t.doCleanups()
    else:
        unittest.main()
