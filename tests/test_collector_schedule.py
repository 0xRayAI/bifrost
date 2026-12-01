"""Repo collectors run one at a time. The hop index does not need the live objects."""
import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "collector"))
os.environ.setdefault("LIVE_MESH_SRC", str(ROOT / "collector" / "upstream"))
os.environ.setdefault("LIVE_MODE", "github")
os.environ.setdefault("GH_TOKEN", "x")

import live_flow  # noqa: E402
import live_mesh  # noqa: E402


class Col:
    def __init__(self):
        self.repo = "org/app"
        self.unreadable = None
        self.st = {
            "prs": {"4": {"author": "ada", "head": "abc1234"}},
            "branch_shas": {"main": {"abc1234": 1, "def5678": 1}, "develop": {"abc1234": 1}},
            "gaps": {"deployments": "HTTP 403"},
        }
        self.ev = {
            "push": {"kind": "pr_commit", "sha": "def5678", "number": 9, "repo": "org/app"},
            "tip": {"kind": "commit", "sha": "fff9999", "author": "ada", "repo": "org/app"},
        }


def node(login):
    return {"ada": "Forge"}.get(login, "GitHub")


class ScheduleTest(unittest.TestCase):
    def test_pool_is_one_and_repos_do_not_overlap(self):
        self.assertEqual(live_mesh.collector_pool(), 1)
        seen = []
        inflight = {"n": 0, "max": 0}

        def run(repo):
            inflight["n"] += 1
            inflight["max"] = max(inflight["max"], inflight["n"])
            seen.append(repo)
            inflight["n"] -= 1
            return repo

        out = live_mesh.schedule_repos(["a", "b", "c"], run, pool=2)
        self.assertEqual(out, ["a", "b", "c"])
        self.assertEqual(seen, ["a", "b", "c"])
        self.assertEqual(inflight["max"], 1)

    def test_flow_facts_match_a_live_collector(self):
        col = Col()
        direct = live_flow.Flow({"org/app": col}, node)
        facts = live_flow.facts_from_collector("org/app", col, node)
        built = live_flow.Flow.from_facts([facts], node)
        self.assertEqual(built.author, direct.author)
        self.assertEqual(built.sha_pr, direct.sha_pr)
        self.assertEqual(built.main, direct.main)
        self.assertEqual(built.sha_author, direct.sha_author)
        self.assertEqual(facts["gaps"]["deployments"], "HTTP 403")
        self.assertEqual(facts["main"], {"def5678"})
        self.assertFalse(facts["unreadable"])
        again = live_flow.load_facts(live_flow.dump_facts(facts))
        self.assertEqual(again["author"], facts["author"])
        self.assertEqual(again["sha_pr"], facts["sha_pr"])
        self.assertEqual(again["main"], facts["main"])
        self.assertEqual(again["sha_author"], facts["sha_author"])
        self.assertEqual(again["gaps"], facts["gaps"])


if __name__ == "__main__":
    unittest.main()
