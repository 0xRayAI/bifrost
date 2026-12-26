#!/usr/bin/env python3
"""Full-history adapter around upstream 0xRayAI/xray house/live-mesh/fetch_feed.py (unmodified).

Imports fetch_feed and replaces build()/write() at runtime; reuses its merge()/ordering and --watch loop.
GitHub data comes from live_collect.RepoCollector (full backfill, then incremental ETag polling; metadata
only, no bodies). Plus lab retests from merge-queue.md and /health status-code changes (code + time only).
Auth: static GH_TOKEN/GITHUB_TOKEN = the read-only ops-app token minted by the supervisor; upstream's
own App self-mint (full permissions) is disabled and there is no fallback.
"""
import fcntl
import os, re, sys, time, json, hashlib, urllib.request, urllib.error, http.client
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.dont_write_bytecode = True   # never write __pycache__ into the upstream checkout
SRC = os.environ.get("LIVE_MESH_SRC", str(Path(__file__).resolve().parent.parent.parent / "live-mesh"))
sys.path.insert(0, SRC)
sys.path.insert(0, str(Path(__file__).resolve().parent))
from feed_cap import cap_file, feed_cap, release_heap, window_events, window_note  # noqa: E402
import fetch_feed as ff  # noqa: E402
import live_collect as uc  # noqa: E402
import live_flow  # noqa: E402
import live_fleet  # noqa: E402
import live_board  # noqa: E402
import upstream  # noqa: E402
import deploy_status  # noqa: E402

def primary_repo(repos):
    """Header repo is the one named xray. Org-list order is not the product (0xray-moltbook sorts first)."""
    names = [str(r).strip() for r in (repos or []) if str(r).strip()]
    for name in names:
        if name.rsplit("/", 1)[-1].lower() == "xray":
            return name
    return names[0] if names else ""


ORG = "example-org"
import live_site  # noqa: E402
HEALTH_URLS = os.environ.get("LIVE_HEALTH_URLS", " ".join(s["health"] for s in live_site.SITE["services"] if s.get("health"))).split()
MERGE_QUEUE = Path(os.environ.get("LIVE_MERGE_QUEUE", "/srv/fleet-house/house/watchers/merge-queue.md"))
QUEUE_RE = re.compile(r"^- \[(.)\] (\S+) #(\d+) ([0-9a-f]{7,40})\b")

for k in ff.AppToken.ENV:
    os.environ.pop(k, None)
ff.AppToken.from_env = classmethod(lambda cls: None)
ff.SEATS = list(live_fleet.BOARD_SEATS)
ff.SERVICES = ["GitHub"] + [s["name"] for s in live_site.SITE["services"]]

# LIVE_MODE: "all" (box, everything; the pre-split default), "github" (Railway collector: GitHub + /health +
# fleet state and the board from those GitHub events; no box files) or "box" (slim box pusher: fleet files,
# merge-queue, Railway deploy list; no GitHub calls and no token). The server merges the two sources by event id.
# Host mode still builds a board. The collector board is the board. An empty box board does not replace it.
MODE = os.environ.get("LIVE_MODE", "all")
UPSTREAM = {}
if MODE not in ("all", "github", "box"):
    raise SystemExit(f"LIVE_MODE must be all, github or box (got {MODE!r})")
COLLECTORS: dict = {}
FLEET: dict = {}
STATS = {"passes": 0}


def collector_pool():
    """How many repo collectors run at once. One keeps a single store resident.

    The GitHub client and the on-disk store are not safe to overlap, so a
    higher COLLECTOR_POOL is clamped to 1.
    """
    try:
        n = int(os.environ.get("COLLECTOR_POOL", "1"))
    except ValueError:
        n = 1
    return 1 if n < 1 else 1


def schedule_repos(repos, run, pool=1):
    """Run each repo pass, one after another. `pool` above 1 is still one at a time."""
    if pool < 1:
        pool = 1
    # One worker. Two stores at once would keep two histories resident.
    _ = pool
    return [run(repo) for repo in repos]


def ts(iso):
    return datetime.fromisoformat(iso.replace("Z", "+00:00"))


# ---- lab retests from merge-queue.md (until Tester posts from its own App)
def queue_events(state_path, github_retests):
    first = not state_path.exists()   # first read: seed the ticks already in the file silently (no live)
    st = json.loads(state_path.read_text()) if not first else {}
    out = []
    if not MERGE_QUEUE.exists():
        return out
    now = datetime.now(ff.CT).replace(microsecond=0).isoformat()
    for line in MERGE_QUEUE.read_text().splitlines():
        m = QUEUE_RE.match(line)
        if not m:
            continue
        mark, short, n, sha = m.groups()
        if mark == " ":
            continue
        v = {"x": "PASS", "X": "PASS", "!": "FAIL"}.get(mark)
        if not v:
            ff.log(f"merge-queue.md: unknown tick '[{mark}]' on {short} #{n}; skipped (not guessed)")
            continue
        repo, n = f"{ORG}/{short}", int(n)
        if (repo, n) in github_retests:
            continue
        key = f"{repo}#{n}:{sha}:{v}"
        st.setdefault(key, "seed" if first else now)
        if st[key] == "seed":
            continue
        out.append({"id": f"{repo}#{n}:retest:{sha[:7]}:{v}", "t_ct": st[key], "from": "Tester", "to": "GitHub",
                    "kind": f"lab_retest_{v.lower()}", "direction": "internal",
                    "label": f"lab retest {v} · {short} #{n}", "source": f"https://github.com/{repo}/pull/{n}",
                    "src_file": "merge-queue.md", "repo": repo, "number": n, "sha": sha,
                    "note": "from merge-queue.md; time = first seen by the watcher (file has no per-row time)"})
    if first and st:
        ff.log(f"merge-queue.md: first read, seeded {len(st)} existing ticks silently")
    tmp = state_path.with_suffix(f".tmp.{os.getpid()}"); tmp.write_text(json.dumps(st, indent=2) + "\n"); os.replace(tmp, state_path)
    return out


# ---- /health: status code + check time only, emit on change
def _status_only(url):
    req = urllib.request.Request(url, method="GET", headers={"User-Agent": "live-board-feed"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status            # body is never read
    except urllib.error.HTTPError as e:
        e.close()                       # error body discarded unread
        return e.code
    except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError):
        return None


def health_events(args, state_path):
    st = json.loads(state_path.read_text()) if state_path.exists() else {}
    if st.get("schema") != "live-health-v1":
        st = {"schema": "live-health-v1", "urls": {}, "events": []}
    now = time.time()
    for url in HEALTH_URLS:
        u = st["urls"].setdefault(url, {})
        if now - u.get("last_probe_unix", 0) < args.health_every:
            continue
        code = _status_only(url)
        t = datetime.now(ff.CT).replace(microsecond=0)
        if code != u.get("http_status", "unset"):
            host = url.split("//", 1)[-1].split("/", 1)[0]
            ok = code is not None and 200 <= code < 300
            st["events"].append({
                "id": f"health:{host}:{code}:{t.strftime('%Y-%m-%dT%H:%M:%S')}", "t_ct": t.isoformat(),
                "from": host, "to": "Operator", "kind": "health_ok" if ok else "health_fail",
                "direction": "internal", "label": f"{host} /health {code if code is not None else 'unreachable'}",
                "source": url, "src_file": "health-probe", "http_status": code})
        u.update(http_status=code, last_probe_unix=now, last_probe_t=t.isoformat())
    state_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = state_path.with_suffix(f".tmp.{os.getpid()}"); tmp.write_text(json.dumps(st, indent=2) + "\n"); os.replace(tmp, state_path)
    return list(st["events"])


TOKEN_MAX_AGE_S = 50 * 60   # installation tokens live 1 h; measured on the WALL clock (box pauses freeze monotonic time)
EXIT_REMINT = 75            # supervisor: exit code meaning "token expired, re-mint now"


def token_check():
    """Exit (no write) when the supervisor-minted token is too old by the wall clock."""
    minted = os.environ.get("LIVE_TOKEN_MINTED")
    if minted and minted.isdigit() and time.time() - int(minted) > TOKEN_MAX_AGE_S:
        ff.log(f"token minted {int(time.time()) - int(minted)}s ago (wall clock) -> exit {EXIT_REMINT} to re-mint")
        raise SystemExit(EXIT_REMINT)


def visible_feed_lists(services, product_nodes):
    """burst-live is the board. The feed JSON does not list it as a service or a product node."""
    def keep(name):
        return name != "burst-live"
    return [s for s in services if keep(s)], sorted(n for n in product_nodes if keep(n))


def stamp_cloud_node(product_nodes, fleet_state):
    """CloudAgents stays on the mesh. An empty open set on fleet_state does not remove it."""
    nodes = [n for n in (product_nodes or []) if n != "burst-live"]
    if "CloudAgents" not in nodes:
        nodes.append("CloudAgents")
    return nodes


def board_wave(events, write, prompts=None):
    """One card pass. A miss is logged and the rest of the feed still writes."""
    try:
        wave = live_board.run(events, write=write, prompts=prompts)
    except Exception as ex:  # noqa: BLE001 — a card miss must not stop the feed write
        ff.log(f"cards: step failed ({type(ex).__name__}: {ex})")
        return None
    if wave is None:
        ff.log("cards: step failed (no board)")
    return wave


def touch_pass_beat(out):
    """Move the watchdog clock before the pass. The end beat still carries the header."""
    out = Path(out)
    guard_out(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    path = out.with_suffix(".beat.json")
    now = datetime.now(ff.CT).isoformat()
    header = {"generated_at": now, "source": MODE}
    try:
        if path.exists() and 0 < path.stat().st_size <= 2 * 1024 * 1024:
            old = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(old, dict):
                old.pop("events", None)
                old.pop("board", None)
                old["generated_at"] = now
                header = old
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError):
        pass
    tmp = path.with_suffix(f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(header, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def build(args, gh):
    ff._live_pass_t0 = time.time()
    touch_pass_beat(args.out)
    token_check()
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if not token and MODE != "box":
        raise SystemExit("no GH_TOKEN/GITHUB_TOKEN (read-only token); refusing to run unauthenticated")
    c = uc.Client(token or "")
    c.assign_token = os.environ.get("GH_ASSIGN_TOKEN") or ""
    out_dir = Path(args.out).parent
    t0 = time.time()
    events, backfill_done = [], {}
    facts = []
    # One repo at a time. Spill that repo's events, then drop the collector
    # before the next repo's API pass. The merged list exists only for the model.
    COLLECTORS.clear()
    store_dir = out_dir / "store"
    if store_dir.is_dir():
        for old in store_dir.glob(".slice.*.json"):
            try:
                old.unlink()
            except OSError:
                pass
    deadline = time.time() + uc.BACKFILL_SECONDS
    repo_times = []
    slices = []

    def poll_repo(repo):
        started = time.time()
        col = uc.RepoCollector(repo, out_dir / "store", ff, ff.log)
        try:
            done = col.run(c, deadline)
        except uc.AuthExpired as e:   # never write a stale feed that looks fresh; let the supervisor re-mint
            ff.log(f"{repo}: {e} (token expired) -> exit {EXIT_REMINT} to re-mint; feed not written")
            raise SystemExit(EXIT_REMINT)
        kept = list(col.ev.values())
        one = live_flow.dump_facts(live_flow.facts_from_collector(repo, col, uc.node))
        elapsed = time.time() - started
        ff.log(f"{col.short}: repo pass {elapsed:.0f}s, {len(kept)} events")
        blob = out_dir / "store" / f".slice.{repo.replace('/', '__')}.{os.getpid()}.json"
        blob.parent.mkdir(parents=True, exist_ok=True)
        blob.write_text(json.dumps({"events": kept, "facts": one}, ensure_ascii=False), encoding="utf-8")
        n_kept = len(kept)
        del col, kept, one
        release_heap()
        return repo, done, blob, n_kept, elapsed

    if MODE != "box":
        try:
            for repo, done, blob, _n, elapsed in schedule_repos(list(args.repos), poll_repo, collector_pool()):
                backfill_done[repo] = done
                slices.append(blob)
                repo_times.append(elapsed)
            for blob in slices:
                payload = json.loads(blob.read_text(encoding="utf-8"))
                events.extend(payload.get("events") or [])
                facts.append(live_flow.load_facts(payload.get("facts")))
        finally:
            for blob in slices:
                try:
                    blob.unlink()
                except OSError:
                    pass
    if MODE != "box" and upstream.enabled():
        watcher = UPSTREAM.get("u") or UPSTREAM.setdefault("u", upstream.UpstreamCollector(out_dir / "store", token or "", uc.node, ff.log))
        events.extend(watcher.run())
    gh_retests = {(e["repo"], e["number"]) for e in events if e["kind"].startswith("lab_retest_")}
    if MODE != "github":            # merge-queue.md lives on the box (the server drops a box retest GitHub also has)
        events.extend(queue_events(out_dir / "retest-seen.json", gh_retests))
    if args.health and MODE != "box":
        events.extend(health_events(args, Path(args.health_state)))
    fleet = FLEET.get("f") or FLEET.setdefault("f", live_fleet.Fleet(out_dir / "fleet-state.json", ff.CT))
    if MODE != "github":
        events.extend(fleet.scan())     # lab bugs/runs + board cards from local files (no API, no LLM)
    else:
        # Deploy list from RAILWAY_TOKEN (env only). No box CLI, no lab trees, no house checkout.
        try:
            import host_poll
            host_poll.poll()
        except Exception as ex:  # noqa: BLE001 (a poll miss must not stop the feed write)
            ff.log(f"railway poll skipped ({type(ex).__name__})")
        try:
            events.extend(fleet.scan_host())
        except Exception as ex:  # noqa: BLE001
            ff.log(f"host scan skipped ({type(ex).__name__})")
    # The store was saved and released. merge and the hop pass mutate this list in place.
    uniq = ff.merge(events)
    live_flow.Flow.from_facts(facts, uc.node).apply(uniq)   # hop list per event (real flow direction)
    uniq = uc.fleet_only(uniq)   # unmapped logins never reach fleet state, board, packets or the feed
    fleet_state = fleet.fleet_state(uniq)
    wave = board_wave(uniq, MODE != "github", live_fleet.activity_prompts(fleet.path))   # host mode: model only, never local board files; cards / packets / beats from the same (fleet-only) events; host mode too
    if wave is not None and MODE != "box" and token:
        # Server-held packet cards may be the only reference to their repository.
        repo_set = {str(e.get("repo")).lower() for e in uniq if e.get("repo")}
        for card in wave.get("cards") or []:
            if not isinstance(card, dict) or card.get("pinned") or card.get("state") == "closed":
                continue
            key = str(card.get("key") or "")
            if "#" in key and (card.get("kind") in ("issue", "pr") or card.get("born") == "packet"):
                repo, _, num = key.rpartition("#")
                if "/" in repo and num.isdigit():
                    repo_set.add(repo.lower())
        repos = sorted(repo_set)
        try:
            n = live_board.reconcile(wave, uc.open_numbers(c, repos))
            if n:
                ff.log(f"reconcile: closed {n} card(s) GitHub no longer lists open")
        except (uc.RateLow, urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError, ValueError):
            ff.log("reconcile: skipped (open-number query failed)")
    STATS["passes"] += 1
    gaps = sorted(
        f"{one['repo']}: deployments {one['gaps'].get('deployments')}"
        for one in facts
        if one.get("gaps", {}).get("deployments")
    )
    if repo_times:
        ff.log(f"cycle {sum(repo_times):.0f}s over {len(repo_times)} repos")
    ff.log(f"pass {STATS['passes']}: REST {c.calls} calls ({c.not_modified} x 304), GraphQL {c.gql_calls} q / "
           f"{c.gql_points} pts, core remaining {c.remaining}, gql remaining {c.gql_remaining}, "
           f"{time.time() - t0:.0f}s, backfill done {all(backfill_done.values())}, "
           f"fleet {fleet_state['active']}/{fleet_state['total']} active")
    first = min((e["t_ct"] for e in uniq), default=None, key=lambda t: ts(t))
    services, product_nodes = visible_feed_lists(
        ff.SERVICES,
        [live_site.SITE["node"], *live_site.SITE["hosts"].values(), *(x["name"] for x in live_site.SITE["services"])],
    )
    product_nodes = stamp_cloud_node(product_nodes, fleet_state)
    return {
        "title": live_site.SITE["title"],
        "sources": [f"https://github.com/{r}" for r in args.repos] + HEALTH_URLS + [MERGE_QUEUE.name],
        "repo": primary_repo(args.repos), "repos": args.repos, "seats": ff.SEATS, "services": services,
        "product_nodes": product_nodes,
        "notes": [
            f"{live_site.SITE['name']} fleet, full GitHub history (backfilled from repo creation, then incremental): PRs, PR pushes, "
            "reviews, reviewer verdicts (latest per PR), comment METADATA (no bodies), issues and issue events, "
            "commits on develop/main, tags, releases, check suites/runs, commit statuses (Railway = deploy*), "
            "workflow runs; plus lab retests and /health status-code changes.",
            f"Window: full history (first event {first}).",
            f"Read-only GitHub token. No bodies of any kind are stored. Titles/messages relabeled for {live_site.SITE['name']}.",
            "/health events carry only the HTTP status code and the check time.",
            "Lab and board events come from files the fleet writes on the box (ids, severity, status words, counts, "
            "times and a short source tag only). Fleet seats are active if an owned file changed or the seat acted "
            "on GitHub in the last 15 min.",
        ] + [f"Gap: {g}" for g in gaps],
        "repos_unreadable": sorted(one["repo"] for one in facts if one.get("unreadable")),
        "backfill_complete": all(backfill_done.values()),
        "source": MODE,
        "fleet": fleet_state,
        "stale_status": len(deploy_status.classify(uniq)["stale"]),
        **({"board": wave} if wave else {}),
        "generated_at": datetime.now(ff.CT).isoformat(),
        "kinds": sorted({e["kind"] for e in uniq}),
        "event_count": len(uniq),
        "events": uniq,
    }


ff.build = build


_REAL_SLEEP = time.sleep


def _cadence_sleep(n):
    """Keep write cadence near --watch seconds: sleep the remainder after the pass, not a full watch on top."""
    started = getattr(ff, "_live_pass_t0", None)
    elapsed = (time.time() - started) if started else 0
    _REAL_SLEEP(max(5.0, float(n) - elapsed))


ff.time.sleep = _cadence_sleep   # fetch_feed.main uses time.sleep(args.watch); ff.time is the time module



LIVE_HOME = Path(os.environ.get("LIVE_HOME", "/srv/live"))   # base dir: releases/, run/
LIVE_ROOT = LIVE_HOME / "releases"      # pinned releases (release.sh); the only code allowed to write live
LIVE_OUT = LIVE_HOME / "run" / "feed" / "live-events.json"


def guard_out(out):
    """Dev/test runs (repo checkout) must never touch the live feed: they write e.g. dev-events.json elsewhere."""
    code = Path(__file__).resolve()
    if Path(out).resolve() == LIVE_OUT and LIVE_ROOT.resolve() not in code.parents:
        raise SystemExit(f"refusing to write the live feed from a dev checkout ({code.parent}); use release.sh")


def write(feed, out):
    """live-events.json (atomic) + append-only live-events.jsonl of new or CHANGED events (content hash).
    Runs under an flock: during a release the old and new feed overlap and share these files."""
    guard_out(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out.parent / "write.lock", "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        n = _write(feed, out)
    mark = os.environ.get("LIVE_WRITE_MARK")   # release.sh waits for this (new release has written once)
    if mark:
        Path(mark).write_text(f"{time.time():.0f}\n")
    # The page file is the window. Drop the full merged list before the next pass.
    if isinstance(feed, dict) and feed.get("events"):
        feed["events"] = []
        release_heap()
    return n


def _card_rows(rows):
    """Card signature fields. closed_t is stamped again on every reconcile pass."""
    out = []
    for row in rows or []:
        if isinstance(row, dict):
            out.append({k: v for k, v in row.items() if k != "closed_t"})
        else:
            out.append(row)
    return out


def board_sig(board):
    """Hash of the board the server keeps. updated_ct changes every pass and stays out."""
    board = board if isinstance(board, dict) else {}
    body = {
        "cards": _card_rows(board.get("cards")),
        "settled": _card_rows(board.get("settled")),
        "transitions": board.get("transitions") or [],
        "stats": board.get("stats") or {},
    }
    raw = json.dumps(body, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode()).hexdigest()[:20]


def recorded_board_sig(out):
    path = Path(out).with_suffix(".beat.json")
    try:
        if not path.exists():
            return None
        st = path.stat()
        if st.st_size <= 0 or st.st_size > 2 * 1024 * 1024:
            return None
        old = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError):
        return None
    sig = old.get("board_sig") if isinstance(old, dict) else None
    return sig if isinstance(sig, str) and sig else None


def _write_beat(feed, out, sig=None):
    """Clock and header only. The board stays on the event document.
    A quiet pass must not rewrite that document, and this file stays small enough to read."""
    header = {k: v for k, v in feed.items() if k not in ("events", "board")}
    if sig:
        header["board_sig"] = sig
    path = out.with_suffix(".beat.json")
    tmp = path.with_suffix(f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(header, ensure_ascii=False, separators=(",", ":")) + "\n")
    os.replace(tmp, path)


def _write(feed, out):
    stream = out.with_suffix(".jsonl")
    seen_path = out.parent / "jsonl-seen.json"
    seen = set(json.loads(seen_path.read_text())) if seen_path.exists() else set()
    def h(e):
        return hashlib.sha1(json.dumps(e, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:20]
    events = list(feed.get("events") or [])
    if MODE == "github":
        events = window_events(events, feed_cap())
    keys = [h(e) for e in events]
    keyset = set(keys)
    new = [(e, k) for e, k in zip(events, keys) if k not in seen]
    payload = dict(feed)
    payload["events"] = events
    payload["event_count"] = len(events)
    if MODE == "github":
        payload["notes"] = window_note(payload.get("notes"), events)
    # Same events and the same board leave the document bytes in place. The beat still moves the clock.
    sig = board_sig(feed.get("board")) if MODE == "github" else None
    if MODE == "github" and out.exists() and keyset == seen and recorded_board_sig(out) == sig:
        _write_beat(payload, out, sig)
        return 0
    tmp = out.with_suffix(f".json.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    os.replace(tmp, out)
    if MODE == "github":                # no append-only archive; the content hashes persist on the volume
        tmp = seen_path.with_suffix(f".tmp.{os.getpid()}")
        tmp.write_text(json.dumps(sorted(keyset))); os.replace(tmp, seen_path)
        _write_beat(payload, out, sig)
        return len(new)
    if new:
        with stream.open("a") as f:
            for e, k in new:
                f.write(json.dumps(e, ensure_ascii=False) + "\n")
                seen.add(k)
        tmp = seen_path.with_suffix(f".tmp.{os.getpid()}"); tmp.write_text(json.dumps(sorted(seen))); os.replace(tmp, seen_path)
    return len(new)


ff.write = write

if __name__ == "__main__":
    sys.argv[0] = "fetch_feed.py"
    sys.exit(ff.main())
