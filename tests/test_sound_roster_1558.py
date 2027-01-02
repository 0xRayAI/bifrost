"""xray#1558: sound is a named packet seat, so R=sound and next owner sound reach sound, not blinky."""
import json
import os
import subprocess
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


class SoundRoster1558(unittest.TestCase):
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
        self.client.issues = list(issues)
        self.col.poll_issues(self.client)
        events = [dict(e) for e in self.col.ev.values()]
        live_flow.Flow.from_facts({}, uc.node).apply(events)
        return uc.fleet_only(events)

    def routes(self, event):
        return [(l.get("seat"), l.get("reason")) for l in inbox_pass._direct_all(inbox_pass.adapt([event])[0], self.roles)]

    def cards(self, events):
        return {c.get("number"): c for c in live_board.model(events)["cards"]}

    def test_r_sound_routes_to_sound_not_blinky(self):
        kept = self.ingest([
            issue(1558, "htafolla", "Request for sound: teleport.\n\nraci: R=sound A=Blaze\n\n- next owner: sound\n"),
        ])
        event = next(e for e in kept if e["id"] == f"{REPO}!1558:open")
        routes = self.routes(event)
        seats = [s for s, _ in routes]
        self.assertIn(("sound", "packet R"), routes, routes)
        self.assertNotIn("blinky", seats, routes)
        self.assertEqual(self.cards(kept)[1558]["owner"], "sound")

    def test_next_owner_sound_names_sound(self):
        self.assertEqual(live_packet.next_owner_seat("sound"), "sound")
        self.assertEqual(live_packet.next_owner_seat("voice"), "voice")
        self.assertEqual(live_packet.next_owner_seat("arch1"), "forge")
        self.assertEqual(live_packet.next_owner_seat("nobody"), "")

    def test_wake_filter_packet_seat_names_sound(self):
        script = (
            "import { packetSeat } from " + json.dumps((APP / "wake-filter.mjs").as_uri()) + ";"
            "console.log(JSON.stringify([packetSeat('sound'), packetSeat('voice'), packetSeat('nobody')]));"
        )
        out = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(out.stdout), ["sound", "voice", ""])

    def test_committed_roster_and_routes_include_sound(self):
        roster = json.loads((FEED / "fleet-roster.json").read_text())
        self.assertIn("sound", roster["seats"])
        self.assertIn("sound", roster.get("roles", {}))
        roles = json.loads((FEED / "routing" / "inbox-roles.json").read_text())
        script = (
            "import { checkRoutes } from " + json.dumps((APP / "routes.mjs").as_uri()) + ";"
            "import fs from 'node:fs';"
            "const roles = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));"
            "const seats = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).seats;"
            "console.log(JSON.stringify(checkRoutes(roles, seats)));"
        )
        out = subprocess.run(
            ["node", "--input-type=module", "-e", script,
             str(FEED / "routing" / "inbox-roles.json"), str(FEED / "fleet-roster.json")],
            capture_output=True, text=True, check=True)
        result = json.loads(out.stdout)
        self.assertTrue(result["ok"], result)
        self.assertIn("sound", roles.get("routing", {}))


    def test_bity_aliases_and_cards_route_to_bity(self):
        entry = self.roles["routing"]["bity"]
        self.assertIsNone(entry["login"])
        self.assertEqual(entry["aliases"], ["Bity", "bity"])
        roster = json.loads((FEED / "fleet-roster.json").read_text())
        self.assertIn("bity", roster["seats"])
        self.assertIn("bity", roster["roles"])
        cases = []
        for alias in entry["aliases"]:
            self.assertEqual(inbox_pass.alias_seat(alias, self.roles), "bity")
            self.assertEqual(live_packet.next_owner_seat(alias), "bity")
            cases.extend([
                f"Request.\n\nraci: R={alias} A=Blaze\n",
                f"Request.\n\nraci: R={alias} A=Blaze\n\n- next owner: {alias}\n",
            ])
            packet = {
                "id": "0xRayAI/xray#1699:packet", "t_ct": "2026-12-27T12:00:00-06:00",
                "from": "critic", "actor": "critic0x[bot]", "kind": "packet",
                "label": "handoff", "repo": REPO, "number": 1699,
                "packet": {"next owner": alias},
            }
            self.assertEqual(
                [(l.get("seat"), l.get("reason")) for l in inbox_pass._direct_all(packet, self.roles)],
                [("bity", "packet next owner")],
            )
        kept = self.ingest([issue(1700 + i, "htafolla", body) for i, body in enumerate(cases)])
        cards = self.cards(kept)
        for i, body in enumerate(cases):
            n = 1700 + i
            with self.subTest(body=body):
                event = next(e for e in kept if e["id"] == f"{REPO}!{n}:open")
                seats = [seat for seat, _ in self.routes(event)]
                self.assertIn("bity", seats, self.routes(event))
                self.assertNotIn("blinky", seats, self.routes(event))
                self.assertEqual(cards[n]["owner"], "bity")
        script = (
            "import { packetSeat } from " + json.dumps((APP / "wake-filter.mjs").as_uri()) + ";"
            "console.log(JSON.stringify([packetSeat('Bity'), packetSeat('bity')]));"
        )
        out = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(out.stdout), ["bity", "bity"])


if __name__ == "__main__":
    unittest.main()
