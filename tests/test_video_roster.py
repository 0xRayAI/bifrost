"""video is a parked, named packet seat mirroring sound, so R=video and next owner video reach video, not blinky."""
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


class VideoRoster(unittest.TestCase):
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

    def test_r_video_routes_to_video_not_blinky(self):
        kept = self.ingest([
            issue(1558, "htafolla", "Request for video: teleport.\n\nraci: R=video A=Blaze\n\n- next owner: video\n"),
        ])
        event = next(e for e in kept if e["id"] == f"{REPO}!1558:open")
        routes = self.routes(event)
        seats = [s for s, _ in routes]
        self.assertIn(("video", "packet R"), routes, routes)
        self.assertNotIn("blinky", seats, routes)
        self.assertEqual(self.cards(kept)[1558]["owner"], "video")

    def test_next_owner_video_names_video(self):
        self.assertEqual(live_packet.next_owner_seat("video"), "video")
        self.assertEqual(live_packet.next_owner_seat("voice"), "voice")
        self.assertEqual(live_packet.next_owner_seat("arch1"), "forge")
        self.assertEqual(live_packet.next_owner_seat("nobody"), "")

    def test_wake_filter_packet_seat_names_video(self):
        script = (
            "import { packetSeat } from " + json.dumps((APP / "wake-filter.mjs").as_uri()) + ";"
            "console.log(JSON.stringify([packetSeat('video'), packetSeat('voice'), packetSeat('nobody')]));"
        )
        out = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(out.stdout), ["video", "voice", ""])

    def test_committed_roster_and_routes_include_video(self):
        roster = json.loads((FEED / "fleet-roster.json").read_text())
        self.assertIn("video", roster["seats"])
        self.assertEqual(roster.get("roles", {}).get("video"), "video engineer")
        self.assertIn("video", roster.get("parked", []))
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
        self.assertIn("video", roles.get("routing", {}))
        self.assertEqual(roles["routing"]["video"], {"login": None, "aliases": ["Video", "video"]})
        self.assertEqual(roles.get("extra_seats", {}).get("video"),
                         {"needles": ["@video"], "reason": "ask for video"})

    def test_video_mention_routes_to_video(self):
        kept = self.ingest([issue(1559, "htafolla", "@video please make the cut.")])
        event = next(e for e in kept if e["id"] == f"{REPO}!1559:open")
        routes = self.routes(event)
        self.assertIn(("video", "mention @video"), routes, routes)

    def test_video_mirrors_sound_seat_tables(self):
        import re
        self.assertEqual(uc.credit("git:video"), "video")
        self.assertEqual(uc.commit_login({"author": {"name": "video"}}), "git:video")
        self.assertIn("video", live_packet.RACI_SEATS)
        server = (APP / "server.mjs").read_text()
        for name in ("PARKED_QUEUE", "SEAT_GIT_NAMES"):
            with self.subTest(table=name):
                found = re.search(r"const " + name + r" = .*", server)
                self.assertIsNotNone(found)
                self.assertIn("'sound'", found.group(0))
                self.assertIn("'video'", found.group(0))
        script = (
            "import { isSeatComment } from " + json.dumps((APP / "wake-gate.mjs").as_uri()) + ";"
            "console.log(JSON.stringify(['video', 'sound', 'nobody'].map(from => "
            "isSeatComment({ kind: 'issue_comment', from }))));"
        )
        out = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(out.stdout), [True, True, False])


if __name__ == "__main__":
    unittest.main()
