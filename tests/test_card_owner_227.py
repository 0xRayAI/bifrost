"""bifrost#227: every RACI seat survives card_owner(); SEATS and RACI_SEATS cannot drift."""
import os
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(Path(os.environ.get("MESH_FEED_DIR", HERE.parent / "collector"))))
import card_owner  # noqa: E402
import live_collect  # noqa: E402
import live_packet  # noqa: E402


class CardOwnerRaciSeats(unittest.TestCase):
    def test_every_raci_seat_is_a_card_owner(self):
        for seat in sorted(live_packet.RACI_SEATS):
            self.assertEqual(card_owner.card_owner(seat, "", "person"), seat, seat)
            self.assertEqual(card_owner.card_owner("", seat, "person"), seat, seat)
            self.assertEqual(live_collect.assignee_seat({"assignee": {"login": seat}}), seat, seat)

    def test_rivet_dynamo_x_growth_do_not_fall_back(self):
        for seat in ("rivet", "dynamo", "x-growth"):
            self.assertNotEqual(card_owner.card_owner(seat, "", "person"), "builder-cloud")

    def test_builder_operator_and_arch1_stay_seats(self):
        for seat in ("builder", "builder-cloud", "arch1", "operator"):
            self.assertIn(seat, card_owner.SEATS)
        self.assertEqual(card_owner.card_owner("", "", "person"), "builder-cloud")


if __name__ == "__main__":
    unittest.main()
