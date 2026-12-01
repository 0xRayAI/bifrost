"""Flow directions: a short hop list per event (feed node names), so pulses travel the real way.

Writes:    actor -> GitHub                       (PR open/edit/push, commit, comment, review, label, issue, tag)
Merge:     actor -> GitHub -> Railway -> host    (develop -> dev.example.com, main -> app.example.com)
CI:        seat -> PR author, or GitHub -> PR author, or GitHub alone
                                                  (the actor or app names the seat; otherwise the CI node stays folded
                                                  into GitHub, color = conclusion)
Reviewer:    Reviewer -> GitHub -> PR author
Deploy:    Railway -> host                       (SHA only on main -> app.example.com, else dev.example.com: heuristic,
                                                  Railway's status context does not name the host)
Lab retest: Tester -> GitHub;  /health: host -> product node;  board: Coord -> product node
Lab runs / calls: tester -> instance -> tester (dev.example.com, labtest, app.example.com);  bugs: tester -> instance
Operator:  Railway deploys it triggers / approvals: Operator -> Railway -> host;  live-mesh commits: Operator -> GitHub
Coord:       house files / house commits: Coord -> product node
Cloud agents: writes by cursoragent -> GitHub; cloud-agents.jsonl launch/reply -> Cloud agents, finished -> <by>
Prompts: <from> -> <to> (label 'message'; this flow never copies note or message text; any seat). Seats post with live-inbox --prompt. An old collector still reads prompts.jsonl. The node board is the path that keeps `note`.
Board view (apply): the three product instances collapse into one product node (site.json "node") and QaOne / QA two
fold into "QA"; the instance (dev / labtest / prod) and the seat (qa-one / qa-two) become short label tags.
A hop list that collapses to the product node alone (a /health change) is shown as Railway -> product node.
The page maps each name to a drawn node and skips any hop it cannot draw.
"""
import live_collect  # noqa: E402
import live_site  # noqa: E402

H = live_site.SITE["hosts"]
DEV, APP, GH, RW, CI = H["dev"], H["prod"], "GitHub", "Railway", "CI"
CI_KINDS = {"check_run", "check_suite", "workflow_run", "commit_status"}
CRITIC_KINDS = {"critic_pass", "critic_fail", "critic_hold", "critic_recheck"}
DEPLOY_KINDS = {"deploy", "deploy_fail", "deploy_pending"}
USM = live_site.SITE["node"]
COLLAPSE = {DEV: USM, APP: USM, "labtest": USM, "QaOne": "QA", "QaTwo": "QA", CI: GH}
TAG = {DEV: "dev", "labtest": "labtest", APP: "prod", "QaOne": "qa-one", "QaTwo": "qa-two"}


def facts_from_collector(repo, col, node):
    """The hop index for one repo. The collector object itself does not stay resident."""
    author, sha_pr, sha_author = {}, {}, {}
    for n, p in (col.st.get("prs") or {}).items():
        if not isinstance(p, dict):
            continue
        try:
            num = int(n)
        except (TypeError, ValueError):
            continue
        if p.get("author"):
            author[(repo, num)] = node(p["author"])
        if p.get("head"):
            sha_pr.setdefault((repo, p["head"]), num)
    for e in col.ev.values():
        if e.get("kind") == "pr_commit" and e.get("sha") and e.get("number"):
            sha_pr.setdefault((repo, e["sha"]), e["number"])
        elif e.get("kind") == "commit" and e.get("author"):
            sha_author[(repo, e["sha"])] = node(e["author"])
    bs = col.st.get("branch_shas") or {}
    main = set(bs.get("main", {})) - set(bs.get("develop", {}))
    gaps = col.st.get("gaps") or {}
    return {
        "repo": repo,
        "author": author,
        "sha_pr": sha_pr,
        "main": main,
        "sha_author": sha_author,
        "gaps": gaps if isinstance(gaps, dict) else {},
        "unreadable": bool(getattr(col, "unreadable", None)),
    }


def dump_facts(facts):
    """JSON shape. Tuple keys cannot ride in a slice file."""
    return {
        "repo": facts.get("repo"),
        "author": [[repo, num, name] for (repo, num), name in (facts.get("author") or {}).items()],
        "sha_pr": [[repo, sha, num] for (repo, sha), num in (facts.get("sha_pr") or {}).items()],
        "main": list(facts.get("main") or ()),
        "sha_author": [[repo, sha, name] for (repo, sha), name in (facts.get("sha_author") or {}).items()],
        "gaps": facts.get("gaps") or {},
        "unreadable": bool(facts.get("unreadable")),
    }


def load_facts(raw):
    if not isinstance(raw, dict):
        return {"repo": "", "author": {}, "sha_pr": {}, "main": set(), "sha_author": {}, "gaps": {}, "unreadable": False}
    return {
        "repo": raw.get("repo") or "",
        "author": {(repo, int(num)): name for repo, num, name in raw.get("author") or []},
        "sha_pr": {(repo, sha): int(num) for repo, sha, num in raw.get("sha_pr") or []},
        "main": set(raw.get("main") or ()),
        "sha_author": {(repo, sha): name for repo, sha, name in raw.get("sha_author") or []},
        "gaps": raw.get("gaps") if isinstance(raw.get("gaps"), dict) else {},
        "unreadable": bool(raw.get("unreadable")),
    }


class Flow:
    def __init__(self, collectors, node):
        self.node = node
        self.author = {}    # (repo, pr number) -> author node
        self.sha_pr = {}    # (repo, sha) -> pr number
        self.main = {}      # repo -> set(shas on main)
        self.sha_author = {}
        for repo, col in collectors.items():
            self.add_facts(facts_from_collector(repo, col, node))

    @classmethod
    def from_facts(cls, facts, node):
        self = cls.__new__(cls)
        self.node = node
        self.author = {}
        self.sha_pr = {}
        self.main = {}
        self.sha_author = {}
        for one in facts or []:
            self.add_facts(one)
        return self

    def add_facts(self, facts):
        if not facts:
            return
        self.author.update(facts.get("author") or {})
        for key, num in (facts.get("sha_pr") or {}).items():
            self.sha_pr.setdefault(key, num)
        repo = facts.get("repo")
        if repo:
            self.main[repo] = set(facts.get("main") or ())
        self.sha_author.update(facts.get("sha_author") or {})

    def host(self, repo, sha=None, base=None):
        if base:
            return APP if base == "main" else DEV
        return APP if sha and sha in self.main.get(repo, ()) else DEV

    def pr_author(self, e):
        repo = e.get("repo")
        n = e.get("number") or self.sha_pr.get((repo, e.get("sha") or e.get("head_sha")))
        if n and (repo, int(n)) in self.author:
            return self.author[(repo, int(n))]
        return self.sha_author.get((repo, e.get("sha") or e.get("head_sha")))

    def write_actor(self, e):
        """Who wrote. A GitHub-labeled row still counts when the actor login maps to a seat.

        Outside seats are rarely `working`. Dropping the row as Others is what left their stall
        cards quiet after a comment or push. A stranger stays Others and fleet_only drops it.
        """
        frm = e.get("from")
        if frm not in (None, GH):
            return frm
        for key in ("actor", "author", "credit", "merged_by"):
            login = e.get(key)
            if not isinstance(login, str) or not login.strip():
                continue
            mapped = self.node(login.strip())
            if mapped and mapped not in (GH, "Others", "CI", ""):
                return mapped
        if e.get("hops") == [GH]:
            return GH
        return "Others"

    def hops(self, e):
        k, frm, to = e["kind"], e.get("from"), e.get("to")
        actor = self.write_actor(e)
        if k in DEPLOY_KINDS:
            return [RW, self.host(e.get("repo"), e.get("sha"))]
        if k in CI_KINDS:
            # The actor or app names the seat. A row with neither stays a GitHub pulse.
            seat = live_collect.ci_from_seat(e)
            a = self.pr_author(e)
            start = seat or GH
            hops = [start]
            if a and a not in (GH, CI, start, "Others"):
                hops.append(a)
            elif start != GH:
                hops.append(GH)
            return hops
        if k in CRITIC_KINDS:
            a = self.pr_author(e)
            return ["Reviewer", GH] + ([a] if a and a not in ("Reviewer", GH) else [])
        if k == "merged":
            base = e.get("base")
            tail = [RW, self.host(e.get("repo"), base=base)] if base in ("develop", "main") else []
            # A stored merge whose actor is GitHub is an unmapped merger (cursor[bot] -> Others, kept as GitHub).
            # The re-apply fallback above would demote that to Others, and fleet_only would drop the merge.
            merger = frm if frm not in (None, "Others") else GH
            return [merger, GH] + tail
        if k == "next_parent":
            # Posted as GitHub with no login. The writer fallback would mark that Others,
            # and fleet_only would drop the doorbell before the inbox ever sees it.
            return [GH, USM]
        if k == "op_deploy":
            return ["Operator", RW] + ([e["instance"]] if e.get("instance") else [])
        if k == "op_commit":
            return ["Operator", GH]
        if k in ("cos_file", "cos_commit"):
            return ["Coord", USM]
        if k.startswith("lab_retest_"):
            return ["Tester", GH]
        if k.startswith("health_"):
            return [frm, USM]
        if k in ("lab_run", "lab_calls"):
            return [frm, e.get("instance") or to, frm]   # tester -> instance (calls), instance -> tester (results)
        if k.startswith(("lab_", "board_", "cloud_", "prompt_")):   # cloud_*: <by> -> Cloud agents, finished: Cloud agents -> <by>
            return [frm, to]
        return [actor, GH]   # writes: actor -> GitHub

    def apply(self, events):
        for e in events:
            raw = [x for x in self.hops(e) if x]
            tags = list(e.get("tags") or [])
            for x in raw + [e.get("instance")]:
                t = TAG.get(x)
                if t and t not in tags:
                    tags.append(t)
            h = []
            for x in (COLLAPSE.get(x, x) for x in raw):
                if not h or h[-1] != x:
                    h.append(x)
            if h == [USM]:
                h = [RW, USM]            # host-only flow (/health): Railway -> product node
            if h == [GH]:                # a check with no known author: a GitHub-only pulse
                e["hops"], e["from"], e["to"] = h, GH, GH
            if len(h) >= 2:
                prior = e.get("to")
                if isinstance(prior, str) and prior not in ("GitHub", "Railway", "Bifrost", "CI", "Others", "burst-live", "mymuse.house"):
                    e.setdefault("author_seat", prior)   # hop rewrite must not drop the PR author
                e["hops"] = h
                # round trips (tester -> instance -> tester) keep to = the instance; hops carry the return pulse
                e["from"], e["to"] = h[0], (h[1] if len(h) == 3 and h[0] == h[-1] else h[-1])
            if tags:
                tags.sort(key=lambda t: t in ("qa-one", "qa-two"))   # instance first, then seat
                e["tags"] = tags
                base = e.setdefault("label_base", e.get("label") or "")
                e["label"] = f"{base} · {' / '.join(tags)}"
        return events
