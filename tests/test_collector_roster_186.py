"""bifrost#186: fleet-bot issues are ingested, and voice / lookout packet R routes to those seats."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
FEED = Path(os.environ.get("MESH_FEED_DIR", HERE.parent / "collector"))
APP = HERE.parent
sys.path.insert(0, str(FEED))
import inbox_pass  # noqa: E402
import live_board  # noqa: E402
import live_collect as uc  # noqa: E402
import live_flow  # noqa: E402
import live_packet  # noqa: E402

REPO = "0xRayAI/xray"


class Client:
    token = None

    def __init__(self):
        self.issues = []

    def rest(self, path, params=None, etag=None, essential=False):
        if path.endswith("/issues"):
            return 200, list(self.issues), None, None
        return 200, [], None, None


def issue(n, login, body):
    return {"number": n, "title": "work", "body": body, "user": {"login": login}, "state": "open",
            "closed_at": None, "labels": [], "created_at": "2026-12-27T18:00:00Z",
            "updated_at": "2026-12-27T18:00:00Z", "html_url": f"https://github.com/{REPO}/issues/{n}"}


class CollectorRoster186(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        run = Path(self.tmp.name)
        (run / "feed").mkdir()
        (run / "store").mkdir()
        drop = ("LIVE_NODE_MAP", "SEAT_BOTS", "SEAT_WATCHERS", "LIVE_INBOX", "FEED", "INBOX_STATE", "INBOX_CACHE")
        saved = {k: os.environ.pop(k) for k in drop if k in os.environ}
        self.addCleanup(os.environ.update, saved)
        ff = type("FF", (), {"CT": ZoneInfo("America/Chicago")})
        self.col = uc.RepoCollector(REPO, run / "store", ff, lambda *a: None)
        self.client = Client()
        self.roles = json.loads((FEED / "routing" / "inbox-roles.json").read_text())

    def ingest(self, issues):
        """Collector store, then the mesh hop pass and the fleet-only filter the feed applies."""
        self.client.issues = list(issues)
        self.col.poll_issues(self.client)
        events = [dict(e) for e in self.col.ev.values()]
        live_flow.Flow.from_facts({}, uc.node).apply(events)
        return uc.fleet_only(events)

    def routes(self, event):
        return [(l.get("seat"), l.get("reason")) for l in inbox_pass._direct_all(inbox_pass.adapt([event])[0], self.roles)]

    def cards(self, events):
        return {c.get("number"): c for c in live_board.model(events)["cards"]}

    def test_fleet_bot_issues_with_r_forge_are_ingested_and_route_to_forge(self):
        body = "Please do this.\n\nraci: R=forge A=critic\n"
        kept = self.ingest([
            issue(1548, "lookout0x[bot]", body),
            issue(1552, "lookout0x[bot]", body),
            issue(1556, "nibbler0x[bot]", "Please do this.\n\nraci: R=forge A=critic\n"),
            issue(1601, "forge0x1[bot]", body),
            issue(1602, "stranger-person", body),
        ])
        ids = {e["id"] for e in kept}
        for n in (1548, 1552, 1556, 1601):
            self.assertIn(f"{REPO}!{n}:open", ids, f"issue {n} was dropped")
        self.assertNotIn(f"{REPO}!1602:open", ids, "a stranger's issue must stay off the feed")
        cards = self.cards(kept)
        for n in (1548, 1552, 1556):
            self.assertEqual(cards[n]["owner"], "forge")
            event = next(e for e in kept if e["id"] == f"{REPO}!{n}:open")
            self.assertIn(("forge", "packet R"), self.routes(event))

    def test_r_voice_and_r_lookout_route_to_their_seats_not_blinky(self):
        kept = self.ingest([
            issue(1557, "htafolla", "- next owner: voice\n- raci: R=voice A=Blaze C=herald I=blinky\n"),
            issue(1556, "nibbler0x[bot]", "Request.\n\nraci: R=lookout A=Blaze C=nibbler\n\n- next owner: lookout\n"),
        ])
        cards = self.cards(kept)
        for n, seat in ((1557, "voice"), (1556, "lookout")):
            with self.subTest(issue=n):
                event = next(e for e in kept if e["id"] == f"{REPO}!{n}:open")
                routes = self.routes(event)
                seats = [s for s, _ in routes]
                self.assertIn(seat, seats, routes)
                self.assertIn((seat, "packet R"), routes, routes)
                self.assertNotIn("blinky", seats, routes)
                self.assertEqual(cards[n]["owner"], seat)

    def test_next_owner_voice_and_lookout_name_their_seats(self):
        self.assertEqual(live_packet.next_owner_seat("voice"), "voice")
        self.assertEqual(live_packet.next_owner_seat("lookout"), "lookout")
        self.assertEqual(live_packet.next_owner_seat("forge"), "forge")
        self.assertEqual(live_packet.next_owner_seat("arch1"), "forge")
        self.assertEqual(live_packet.next_owner_seat("nobody"), "")

    def test_committed_maps_name_the_fleet_bots_and_seats(self):
        nodes = json.loads((FEED / "fleet-nodes.json").read_text())
        self.assertEqual(nodes.get("lookout0x[bot]"), "lookout")
        self.assertEqual(nodes.get("nibbler0x[bot]"), "nibbler")
        roster = json.loads((FEED / "fleet-roster.json").read_text())
        self.assertIn("voice", roster["seats"])
        self.assertIn("lookout", roster["seats"])


if __name__ == "__main__":
    unittest.main()
