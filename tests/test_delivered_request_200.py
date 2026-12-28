"""bifrost#200: delivery declarations, interim replies, and receipts that mention an earlier fix."""
import unittest

from tests import test_comment_packets_193 as base


class DeliveredRequest200(unittest.TestCase):
    def setUp(self):
        self.t = base.CommentPackets193("test_1557_voice_reply_clears_stall")
        self.t.setUp()
        self.addCleanup(self.t.doCleanups)

    def issue(self, n, body):
        t = self.t
        stamp = base.iso(t.base)
        t.client.issues.append({"number": n, "title": "request", "body": body, "user": {"login": "htafolla"},
                                "state": "open", "closed_at": None, "labels": [], "created_at": stamp, "updated_at": stamp,
                                "html_url": f"https://github.com/{base.REPO}/issues/{n}"})

    def test_interim_reply_and_explicit_delivery_declaration(self):
        t = self.t
        self.issue(1600, "## Packet\n- path: voice posts the answer in a comment on this issue\n- raci: R=voice A=critic\n")
        t.add(1600, "htafolla", "Working on it.\n\n— 0xRay Voice", 10)
        self.assertTrue(t.cards()[1600]["r_reply"].get("interim"))
        t.add(1600, "htafolla", "Here is the full answer.\n\n— 0xRay Voice", 20)
        self.assertFalse(t.cards()[1600]["r_reply"].get("interim"))

        self.issue(1601, "## Packet\n- raci: R=voice A=critic\n")
        t.add(1601, "htafolla", "The report was delivered above. No engineering change is owed.\n\n— 0xRay Voice", 30)
        c = t.cards()[1601]
        self.assertTrue(c.get("delivered_t"))
        self.assertEqual(c["state"], "live")
        t.add(1601, "forge0x1[bot]", "@voice please add another section.", 40)
        c = t.cards()[1601]
        self.assertFalse(c.get("delivered_t"))
        self.assertTrue(c.get("issue_ask_t"))

    def test_contraction_negations_do_not_stamp_delivered(self):
        t = self.t
        phrases = [
            "This isn't delivered. No code changes owed.\n\n— 0xRay Voice",
            "This wasn't delivered. No engineering work owed.\n\n— 0xRay Voice",
            "This hasn't been delivered. No code changes owed.\n\n— 0xRay Voice",
            "We haven't delivered it. No code changes owed.\n\n— 0xRay Voice",
        ]
        for i, body in enumerate(phrases):
            n = 1610 + i
            self.issue(n, "## Packet\n- raci: R=voice A=critic\n")
            t.add(n, "htafolla", body, 10 + i)
            self.assertFalse(t.cards()[n].get("delivered_t"), body)

    def test_ask_is_recorded_even_without_an_earlier_reply(self):
        t = self.t
        self.issue(1602, "## Packet\n- raci: R=voice A=critic\n")
        t.add(1602, "forge0x1[bot]", "@voice please write the summary.", 10)
        c = t.cards()[1602]
        self.assertTrue(c.get("issue_ask_t"))
        self.assertFalse(c.get("r_ask_t"), "existing nudge field keeps its meaning")

    def test_1511_held_receipt_mentioning_an_earlier_fix_keeps_the_card_open(self):
        t = self.t
        self.issue(1511, "raci: R=forge A=critic\n\nRebuild wear as a hotpack.")
        receipt = ("Hotpack Round 3 receipt (Forge) — **PASS**, 6/6 checks and 4/4 seats. Dist HOLD.\n\n"
                   "| Check | Result |\n|---|---|\n"
                   "| 5. Non-git malformed config | PASS — Round-2 bug fixed by #1534. |\n\n"
                   "No new bugs.\n")
        t.add(1511, "forge0x1[bot]", receipt, 10)
        c = t.cards()[1511]
        self.assertEqual(c["owner"], "forge")
        self.assertEqual(c["state"], "live")
        self.assertNotEqual(c["stage"], "done")
        self.assertFalse(c.get("resolved"))

        # A later genuine resolution still resolves the card.
        t.add(1511, "forge0x1[bot]", "Resolved. This can be closed.", 20)
        c = t.cards()[1511]
        self.assertEqual(c["state"], "closed")
        self.assertEqual(c["resolved"], "owner says resolved")

    def test_resolution_phrases(self):
        uc = base.uc
        fence = chr(96) * 3
        for body in ["Resolved.", "Fixed by #1534.", "Superseded by the new issue.", "Nothing left to do.",
                     "No further action needed."]:
            self.assertTrue(uc.comment_resolved(body), body)
        for body in ["Dist HOLD. Earlier bug fixed by #1534.", "Not resolved yet.", "This will be resolved tomorrow.",
                     "| 5 | Round-2 bug fixed by #1534 |", "> resolved", fence + "\nresolved\n" + fence,
                     "The first part is resolved, but testing remains."]:
            self.assertFalse(uc.comment_resolved(body), body)

    def test_existing_store_rereads_old_resolution_flags_once(self):
        t = self.t
        self.issue(1511, "raci: R=forge A=critic\n")
        eid = t.add(1511, "forge0x1[bot]", "Round 3 receipt. Dist HOLD.\nRound-2 bug fixed by #1534.", 10)
        t.events()
        t.col.ev[eid]["resolved"] = True   # flag stored by the previous collector
        self.assertEqual(base.live_board.model(list(t.col.ev.values()), now=t.now)["cards"][0]["state"], "closed")
        t.col.st["bf"].pop("comments:delivered200", None)
        t.col.st["cur"]["comments"] = base.iso(t.now - 60)
        t.col.st["etags"]["comments"] = "old"
        t.client.enforce_etag = True
        t.col.poll_comments(t.client)
        self.assertFalse(t.col.ev[eid].get("resolved"))
        self.assertTrue(t.col.st["bf"].get("comments:delivered200"))
        c = base.live_board.model(list(t.col.ev.values()), now=t.now)["cards"][0]
        self.assertEqual(c["state"], "live")


if __name__ == "__main__":
    unittest.main()
