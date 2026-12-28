"""bifrost#202: PASS receipts waiting on the owner's Dist GO hold an issue for wave liveness only."""
import json
import sys
import unittest

from tests import test_comment_packets_193 as base

FIXTURE = json.loads((base.HERE / "fixtures" / "dist-hold-202.json").read_text())


class DistHold202(unittest.TestCase):
    def setUp(self):
        self.t = base.CommentPackets193("test_1557_voice_reply_clears_stall")
        self.t.setUp()
        self.addCleanup(self.t.doCleanups)
        t = self.t
        stamp = base.iso(t.base)
        t.client.issues.append({"number": 1511, "title": "feat(v5): rebuild wear as a hotpack",
                                "body": "raci: R=forge A=critic\npriority: P1 (v5 pre-cut gate — Dist HOLD until wear cycle completes)\n",
                                "user": {"login": "htafolla"}, "state": "open", "closed_at": None, "labels": [],
                                "created_at": stamp, "updated_at": stamp,
                                "html_url": f"https://github.com/{base.REPO}/issues/1511"})

    def receipts(self, count=None):
        for i, c in enumerate(FIXTURE[:count] if count is not None else FIXTURE):
            self.t.add(1511, c["login"], c["body"], 10 + i * 10)

    def card(self):
        return self.t.cards()[1511]

    def test_1511_round4_pass_dist_hold_marks_wave_hold_and_keeps_card_live(self):
        self.receipts(2)
        self.assertFalse(self.card().get("dist_hold_t"), "the issue body and earlier receipts are not a distribution gate")
        for i, c in enumerate(FIXTURE[2:]):
            self.t.add(1511, c["login"], c["body"], 30 + i * 10)
        c = self.card()
        self.assertEqual(c.get("dist_hold_t"), (self.t.base + 50 * 60) * 1000)
        self.assertEqual(c["state"], "live")
        self.assertNotEqual(c["stage"], "done")
        self.assertFalse(c.get("hold"))
        self.assertFalse(c.get("resolved"))

    def test_hold_requires_a_trusted_passing_engineering_receipt(self):
        t = self.t
        t.add(1511, "htafolla", "Dist HOLD.", 5)
        self.assertFalse(self.card().get("dist_hold_t"))
        t.add(1511, "forge0x1[bot]", "Round 5 receipt (Forge): **FAIL**. Dist HOLD.", 10)
        self.assertFalse(self.card().get("dist_hold_t"))
        t.add(1511, "stranger", "Round 5 receipt: **PASS**. Dist HOLD.", 15)
        self.assertFalse(self.card().get("dist_hold_t"))
        fence = chr(96) * 3
        t.add(1511, "forge0x1[bot]", "> Round 5 receipt: **PASS**. Dist HOLD.\n\n" + fence + "\nRound 5 receipt: PASS. Dist HOLD.\n" + fence, 20)
        self.assertFalse(self.card().get("dist_hold_t"))
        t.add(1511, "forge0x1[bot]", "Round 5 receipt (Forge): **PASS**.", 25)
        self.assertFalse(self.card().get("dist_hold_t"))
        t.add(1511, "htafolla", "Dist HOLD.", 30)
        self.assertTrue(self.card().get("dist_hold_t"), "a separate Dist HOLD follows the earlier PASS")

    def test_later_failure_new_work_or_owner_go_returns_the_card(self):
        cases = [
            ("critic0x[bot]", "Critic Strict review receipt: **FAIL**. Dist HOLD.", True),
            ("critic0x[bot]", "Critic Strict review receipt: **FIX**.", True),
            ("forge0x1[bot]", "Round 5 receipt (Forge): **PASS**.", True),
            ("htafolla", "Dist GO.", True),
            ("htafolla", "@forge0x1 please run another wear round.", True),
            ("forge0x1[bot]", "Working on Round 5.", True),
            ("critic0x[bot]", "Dist GO.", False),
            ("forge0x1[bot]", "Graduation still waits on Blaze's Dist GO.", False),
            ("voice0x[bot]", "Thanks for the receipts.", False),
        ]
        for i, (login, body, released) in enumerate(cases):
            with self.subTest(body=body):
                minute = 10 + i * 10
                self.t.add(1511, FIXTURE[-2]["login"], FIXTURE[-2]["body"], minute)
                self.t.add(1511, FIXTURE[-1]["login"], FIXTURE[-1]["body"], minute + 1)
                self.assertTrue(self.card().get("dist_hold_t"))
                self.t.add(1511, login, body, minute + 2)
                c = self.card()
                self.assertEqual(not c.get("dist_hold_t"), released)
                self.assertEqual(c["state"], "live")

    def test_reopen_clears_the_distribution_hold(self):
        self.receipts()
        t = self.t
        events = t.events()
        first = next(e for e in events if e.get("kind") == "issue_comment")
        reopen = dict(first, id="reopen-1511", kind="issue_reopen", t_ct=base.iso(t.base + 100 * 60))
        c = next(c for c in base.live_board.model(events + [reopen], now=t.now)["cards"] if c.get("number") == 1511)
        self.assertFalse(c.get("dist_hold_t"))

    def test_existing_store_rereads_distribution_receipts_once(self):
        self.receipts()
        t = self.t
        t.events()
        for e in t.col.ev.values():
            if isinstance(e.get("comment_meta"), dict):
                e["comment_meta"].pop("dist", None)
        c = next(c for c in base.live_board.model(list(t.col.ev.values()), now=t.now)["cards"] if c.get("number") == 1511)
        self.assertFalse(c.get("dist_hold_t"))
        t.col.st["bf"].pop("comments:disthold202", None)
        t.col.st["cur"]["comments"] = base.iso(t.now - 60)
        t.col.st["etags"]["comments"] = "old"
        t.client.enforce_etag = True
        t.col.poll_comments(t.client)
        self.assertTrue(t.col.st["bf"].get("comments:disthold202"))
        c = next(c for c in base.live_board.model(list(t.col.ev.values()), now=t.now)["cards"] if c.get("number") == 1511)
        self.assertTrue(c.get("dist_hold_t"))


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--cards":
        t = DistHold202("test_1511_round4_pass_dist_hold_marks_wave_hold_and_keeps_card_live")
        t.setUp()
        try:
            t.receipts(2 if "--before" in sys.argv else None)
            if "--go" in sys.argv:
                t.t.add(1511, "htafolla", "Dist GO.", 100)
            print(json.dumps(list(t.t.cards().values())))
        finally:
            t.doCleanups()
    else:
        unittest.main()
