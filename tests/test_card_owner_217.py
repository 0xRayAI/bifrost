"""bifrost#217: Board-Owner and a GitHub assignee of voice or lookout stay those seats."""
import os
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(Path(os.environ.get("MESH_FEED_DIR", HERE.parent / "collector"))))
import card_owner  # noqa: E402
import live_collect  # noqa: E402


class CardOwnerSeats(unittest.TestCase):
    def test_voice_and_lookout_survive_board_owner_and_assignee(self):
        for seat in ("voice", "lookout"):
            self.assertEqual(card_owner.card_owner(seat, "", "person"), seat)
            self.assertEqual(live_collect.assignee_seat({"assignee": {"login": seat}}), seat)
        self.assertEqual(card_owner.card_owner("", "", "person"), "builder-cloud")
        self.assertEqual(live_collect.assignee_seat({"assignee": {"login": "person"}}), "")
