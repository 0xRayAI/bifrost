"""#1496: collector reconciliation includes persisted packet cards and persists board-only closures."""
import json, os, subprocess, sys, unittest
from pathlib import Path

FEED = os.environ.get("MESH_FEED_DIR", str(Path(__file__).resolve().parent.parent / "collector"))

CODE = r'''
import json, os, sys, tempfile, types
from pathlib import Path
root = Path(tempfile.mkdtemp())
(root / "feed").mkdir()
(root / "live").mkdir()
os.environ.update(LIVE_MODE="github", GH_TOKEN="x", MESH_RUN=str(root),
                  INBOX_CACHE=str(root / "feed" / "inbox-events.json"),
                  LIVE_INBOX=str(root / "fleet" / "inbox"), LIVE_MERGE_QUEUE=str(root / "mq.md"))
os.environ.pop("LIVE_HELD_CARDS", None)
sys.path.insert(0, sys.argv[1])
os.environ["LIVE_MESH_SRC"] = str(Path(sys.argv[1]) / "upstream")
import live_mesh as lm, live_collect as uc, live_board

repo = "htafolla/chrono-warp-drive"
def packet(n, r=repo):
    return {"key": f"{r}#{n}", "born": "packet", "kind": "packet", "repo": r, "number": n,
            "title": "", "owner": "forge", "state": "live", "stage": "open", "beats": [], "last_beat_t": 1}
held = [packet(n) for n in (28, 32, 34, 65, 68, 69, 70)]
(root / "live" / "cards.json").write_text(json.dumps({"cards": held}))

lm.token_check = lambda: None
lm.upstream.enabled = lambda: False
queried = []
def open_numbers(c, repos, max_pages=20):
    queried.extend(repos)
    return {repo: {70}} if repo in repos else {}
uc.open_numbers = open_numbers

# Bifrost v1.1.0 creates a fresh collector for each repository on every pass.
uc.RepoCollector.run = lambda self, c, deadline: True
os.environ.pop("RAILWAY_TOKEN", None)
out = root / "feed" / "github-events.json"
args = types.SimpleNamespace(out=str(out), repos=["acme/app"], health=None, health_state=str(root / "hs.json"), deploy_repo="")

# The previous quiet document still has the cards live.
lm._write({"events": [], "generated_at": "t0", "board": {"cards": held}}, out)
feed = lm.build(args, None)
states = {c["key"]: c["state"] for c in feed["board"]["cards"]}
lm._write(feed, out)
written = {c["key"]: c["state"] for c in json.loads(out.read_text())["board"]["cards"]}

events = [
    {"id": "c1", "t_ct": "2026-11-17T10:00:00-06:00", "kind": "merged", "repo": repo, "number": 28},
    {"id": "c2", "t_ct": "2026-11-17T10:00:00-06:00", "kind": "issue_close", "repo": repo, "number": 32},
    {"id": "c3", "t_ct": "2026-11-17T11:00:00-06:00", "kind": "issue_reopen", "repo": repo, "number": 32},
    {"id": "c4", "t_ct": "2026-11-16T10:00:00-06:00", "kind": "issue_open", "repo": repo, "number": 34,
     "pr_state": "closed", "closed_at": "2026-11-17T10:00:00-06:00", "title": "closed issue", "from": "forge"},
]
# Use packet cards whose collector card is absent: only the closing event remains.
event_cards = {c["key"]: c["state"] for c in live_board.model(
    events[:3], held=[packet(28), packet(32), packet(70)])["cards"]}
snapshot = {c["key"]: c["state"] for c in live_board.model(
    events[3:], held=[packet(34)])["cards"]}
print(json.dumps({"states": states, "written": written, "queried": queried,
                  "event_cards": event_cards, "snapshot": snapshot}))
'''

class Ghost1496(unittest.TestCase):
    def test_held_cards_reconcile_and_persist(self):
        env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
        p = subprocess.run([sys.executable, "-B", "-c", CODE, FEED], env=env,
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr[-3000:])
        d = json.loads(p.stdout.strip().splitlines()[-1])
        repo = "htafolla/chrono-warp-drive"
        self.assertIn(repo, d["queried"])
        for n in (28, 32, 34, 65, 68, 69):
            self.assertEqual(d["states"][f"{repo}#{n}"], "closed")
            self.assertEqual(d["written"][f"{repo}#{n}"], "closed")
        self.assertEqual(d["states"][f"{repo}#70"], "live")
        self.assertEqual(d["event_cards"][f"{repo}#28"], "closed")
        self.assertEqual(d["event_cards"][f"{repo}#32"], "live")
        self.assertEqual(d["event_cards"][f"{repo}#70"], "live")
        self.assertEqual(d["snapshot"][f"{repo}#34"], "closed")

if __name__ == "__main__":
    unittest.main()
