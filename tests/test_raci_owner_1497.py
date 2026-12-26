"""xray#1497: standalone RACI and mapped bot mentions attribute and wake the responsible seat."""
import contextlib
import io
import json
import os
import subprocess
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
APP = HERE.parent
sys.path.insert(0, str(FEED))
import inbox_pass  # noqa: E402
import live_board  # noqa: E402
import live_collect as uc  # noqa: E402
import live_packet  # noqa: E402

FIXTURE = json.loads((HERE / "fixtures" / "raci-1497.json").read_text())
REPO = "0xRayAI/xray"
NODES = {"forge0x1[bot]": "forge", "critic0x[bot]": "critic", "arch10x[bot]": "arch1"}

WAKE_JS = r"""
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const app = process.argv[1];
const g = await import(pathToFileURL(app + '/wake-gate.mjs'));
const f = await import(pathToFileURL(app + '/wake-filter.mjs'));
const { lines, owner } = JSON.parse(fs.readFileSync(0, 'utf8'));
const state = g.createWakeState();
const cfg = g.wakeConfig({ WAKE_KIND_COOLDOWN_S: '0' });
cfg.isSeat = s => ['forge','critic','blinky','mill','near','herald'].includes(s);
cfg.isExternal = s => ['arch1','lookout','rivet'].includes(s);
const { wakes } = g.classifyBatch(lines, { owner: () => owner, defaultSeat: 'arch1' });
const out = [];
for (const w of wakes) {
  const now = Date.now();
  const a = f.allowWake(f.readWakeFilter({}), w.seat, w.line, { now, state, owner, head: '' });
  if (!a.allow) { out.push({ seat: w.seat, op: 'skip', reason: a.reason }); continue; }
  const d = g.gateLine(w, state, now, cfg);
  out.push({ seat: w.seat, op: d.op, reason: d.reason || '' });
}
console.log(JSON.stringify(out));
"""


def stamp(ago=30):
    return datetime.fromtimestamp(time.time() - ago, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Client:
    token = None

    def __init__(self):
        self.issues = []
        self.comments = []

    def rest(self, path, params=None, etag=None, essential=False):
        if path.endswith("/issues/comments"):
            return 200, list(self.comments), None, None
        if path.endswith("/issues"):
            return 200, list(self.issues), None, None
        return 200, [], None, None


class RaciOwner1497(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.run_dir = Path(self.tmp.name)
        run = self.run_dir
        (run / "feed").mkdir()
        (run / "store").mkdir()
        drop = ("LIVE_NODE_MAP", "SEAT_BOTS", "SEAT_WATCHERS", "LIVE_INBOX", "FEED", "INBOX_STATE", "INBOX_CACHE")
        env = {k: v for k, v in os.environ.items() if k not in drop}
        self.enterContext(mock.patch.dict(os.environ, env, clear=True))
        self.enterContext(mock.patch.dict(uc.NODE, NODES))
        self.enterContext(mock.patch.dict(uc.NODE_LC, {k.lower(): v for k, v in NODES.items()}))
        ff = type("FF", (), {"CT": ZoneInfo("America/Chicago")})
        self.col = uc.RepoCollector(REPO, run / "store", ff, lambda *a: None)
        self.client = Client()
        self.roles = json.loads((FEED / "routing" / "inbox-roles.json").read_text())
        for name, value in {
            "FEED": run / "feed" / "live-events.json",
            "INBOX": run / "feed" / "inbox-spool",
            "STATE": run / "feed" / "inbox-state.json",
            "CACHE": run / "feed" / "inbox-events.json",
            "ACTIVITY": run / "fleet" / "activity.jsonl",
        }.items():
            self.enterContext(mock.patch.object(inbox_pass, name, value))
        self.enterContext(mock.patch.object(live_board, "CACHE", run / "feed" / "inbox-events.json"))
        self.enterContext(mock.patch.object(inbox_pass.inbox, "maybe_board", lambda *a, **k: None))

    def issue(self, n=1496, body=None, login="critic0x[bot]", ago=30):
        src = FIXTURE.get(str(n), {"title": "work", "body": ""})
        t = stamp(ago)
        return {"number": n, "title": src["title"], "body": src["body"] if body is None else body,
                "user": {"login": login}, "state": "open", "closed_at": None, "labels": [],
                "created_at": t, "updated_at": t, "html_url": f"https://github.com/{REPO}/issues/{n}"}

    def comment(self, n, body, cid=1, login="critic0x[bot]"):
        t = stamp(10)
        return {"id": cid, "body": body, "user": {"login": login}, "created_at": t, "updated_at": t,
                "issue_url": f"https://api.github.com/repos/{REPO}/issues/{n}",
                "html_url": f"https://github.com/{REPO}/issues/{n}#issuecomment-{cid}"}

    def collect(self, issues, comments=()):
        self.client.issues = list(issues)
        self.client.comments = list(comments)
        self.col.poll_issues(self.client)
        self.col.poll_comments(self.client)
        return list(self.col.ev.values())

    def card(self, n):
        rows = [c for c in live_board.model(list(self.col.ev.values()))["cards"] if c.get("number") == n]
        self.assertEqual(len(rows), 1)
        return rows[0]

    def route(self, n=1496, comment=None):
        eid = f"{REPO}!{n}:comment:{comment}" if comment else f"{REPO}!{n}:open"
        return inbox_pass._direct_all(inbox_pass.adapt([self.col.ev[eid]])[0], self.roles)

    def wakes(self, lines, owner):
        p = subprocess.run(["node", "--input-type=module", "-e", WAKE_JS, str(APP)],
                           input=json.dumps({"lines": lines, "owner": owner}),
                           capture_output=True, text=True, check=True)
        return [w["seat"] for w in json.loads(p.stdout) if w["op"] in ("send", "queue")]

    def inbox_pass(self):
        inbox_pass.FEED.write_text(json.dumps({"events": list(self.col.ev.values())}))
        with contextlib.redirect_stdout(io.StringIO()):
            inbox_pass.cmd_pass()

    def inbox(self, seat):
        p = inbox_pass.INBOX / f"{seat}.jsonl"
        return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []

    def test_exact_issue_bodies_attribute_and_wake_forge(self):
        self.inbox_pass()
        numbers = (1490, 1491, 1496, 1497)
        self.collect([self.issue(n) for n in numbers])
        self.inbox_pass()
        for n in numbers:
            with self.subTest(issue=n):
                card = self.card(n)
                self.assertEqual(card["owner"], "forge")
                self.assertEqual(card["packet"].get("raci"),
                                 "R=forge A=rivet" if n == 1490 else "R=forge A=critic")
                lines = [l for l in self.inbox("forge") if l["number"] == n]
                self.assertTrue(lines, "forge inbox has no line")
                self.assertEqual(self.wakes(self.route(n), card["owner"]), ["forge"])
                self.assertFalse([l for l in self.inbox("arch1") if l["number"] == n])
                self.assertNotIn("body", self.col.ev[f"{REPO}!{n}:open"])

    def test_packet_and_standalone_raci_without_mentions(self):
        tick = chr(96)
        bodies = {
            1: "Please do this.\n\nraci: R=forge A=critic\n",
            2: "## Packet\n- goal: ship\n- raci: R=forge A=critic\n",
            3: "## Packet\n- goal: ship\n\n## Notes\nraci: R=forge A=critic\n",
            4: "Please do this.\r\n- **RACI:** R=forge A=critic\r\n",
            5: "Packet: goal: ship\n\nraci: R=forge A=critic\n",
            6: "Please do this.\n" + tick + "raci: R=forge A=critic" + tick + "\n",
        }
        self.collect([self.issue(n, b) for n, b in bodies.items()])
        for n in bodies:
            with self.subTest(body=bodies[n]):
                self.assertEqual(self.card(n)["owner"], "forge")
                self.assertEqual(self.wakes(self.route(n), self.card(n)["owner"]), ["forge"])

    def test_mention_only_issue_attributes_and_wakes_forge(self):
        self.collect([self.issue(1, "@forge0x1 please take this."),
                      self.issue(2, "Owner: @forge0x1[bot]")])
        for n in (1, 2):
            with self.subTest(n=n):
                self.assertEqual(self.card(n)["owner"], "forge")
                self.assertIn("forge", [l["seat"] for l in self.route(n)])
                self.assertEqual(self.wakes(self.route(n), self.card(n)["owner"]), ["forge"])

    def test_critic_comment_mention_wakes_forge(self):
        self.collect([self.issue(1490)], [
            self.comment(1490, FIXTURE["comment"], 1),
            self.comment(1490, "No action needed here.", 2),
            self.comment(1490, "@forge0x1 noting this myself.", 3, login="forge0x1[bot]"),
        ])
        owner = self.card(1490)["owner"]
        self.assertIn("forge", self.wakes(self.route(1490, 1), owner))
        self.assertNotIn("arch1", [l["seat"] for l in self.route(1490, 1)])
        self.assertNotIn("forge", self.wakes(self.route(1490, 2), owner))
        self.assertNotIn("forge", self.wakes(self.route(1490, 3), owner))

    def test_other_mapped_bot_logins(self):
        mapping = {"custom-forge[bot]": "forge", "custom-near[bot]": "near", "person": "Blaze"}
        with mock.patch.dict(os.environ, {"LIVE_NODE_MAP": json.dumps(mapping)}):
            self.collect([
                self.issue(1, "@custom-forge please take this."),
                self.issue(2, "@custom-near please take this."),
                self.issue(4, "raci: R=@custom-forge A=critic"),
                self.issue(5, "@unknown-bot @person hello"),
            ])
            for n, seat in ((1, "forge"), (2, "near"), (4, "forge")):
                with self.subTest(n=n):
                    self.assertEqual(self.card(n)["owner"], seat)
                    self.assertEqual(self.wakes(self.route(n), self.card(n)["owner"]), [seat])
            self.collect([], [self.comment(5, "@custom-forge please look.", 7),
                              self.comment(5, "@critic0x1 please look.", 8, login="forge0x1[bot]")])
            self.assertIn("forge", self.wakes(self.route(5, 7), "critic"))
            self.assertIn("critic", self.wakes(self.route(5, 8), "forge"))
            self.assertEqual(self.card(5)["owner"], "critic")

    def test_existing_open_issues_are_reread_once(self):
        self.col.st["cur"]["issues"] = stamp(5)
        self.col.st["bf"].update({"assign:issues": True, "cards:issues": True})
        self.col.st["etags"]["issues"] = "old-etag"
        old = self.issue(1496, ago=7200)
        self.col.put(f"{REPO}!1496:open", old["created_at"], "critic", "GitHub", "issue_open",
                     "xray issue #1496 opened", old["html_url"], 1496, actor="critic0x[bot]",
                     title=old["title"], pr_state="open")
        self.inbox_pass()
        self.collect([old])
        self.assertEqual(self.card(1496)["owner"], "forge")
        self.inbox_pass()
        self.assertEqual([l["reason"] for l in self.inbox("forge")], ["packet R"])
        self.assertEqual(self.wakes(self.inbox("forge"), self.card(1496)["owner"]), ["forge"])
        self.inbox_pass()
        self.assertEqual(len(self.inbox("forge")), 1)

    def test_genuine_arch1_and_unassigned_cards_stay(self):
        fence = chr(96) * 3
        self.collect([
            self.issue(1, "My work.", login="arch10x[bot]"),
            self.issue(2, "## Packet\nraci: R=arch1 A=Blaze\n"),
            self.issue(3, "raci: R=arch1 A=Blaze\n"),
            self.issue(4, "@arch10x please take this."),
            self.issue(5, "No assignment."),
            self.issue(6, "Board-Owner: arch1\nraci: R=forge A=critic"),
            self.issue(7, "raci: R=queued A=critic"),
            self.issue(8, "Example:\n" + fence + "\nraci: R=forge A=critic\n" + fence + "\n> raci: R=forge A=critic"),
        ])
        for n in (1, 2, 3, 4, 6):
            with self.subTest(n=n):
                self.assertEqual(self.card(n)["owner"], "arch1")
        for n in (2, 3, 4):
            self.assertIn("arch1", [l["seat"] for l in self.route(n)])
        for n in (5, 7, 8):
            with self.subTest(n=n):
                self.assertEqual(self.card(n)["owner"], "critic")
        self.assertEqual(live_packet.parse("no packet here"), {})

    def test_raci_wins_over_other_mentions(self):
        self.collect([self.issue(1, "@critic0x please review.\nraci: R=forge A=critic"),
                      self.issue(2, "@forge0x1 FYI.\nraci: R=arch1 A=critic")])
        self.assertEqual(self.card(1)["owner"], "forge")
        self.assertEqual(self.card(2)["owner"], "arch1")


if __name__ == "__main__":
    unittest.main()
