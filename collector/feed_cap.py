"""Keep the newest events in the live GitHub document. No collector imports.

The boot script runs this file before node starts. Importing live_mesh fails there:
fetch_feed.py is assembled under collector/upstream, not beside live_mesh.py.
"""
import gc
import json
import os
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path


def feed_cap():
    """Newest events kept in the live document. The archive holds the rest."""
    try:
        n = int(os.environ.get("LIVE_FEED_CAP", "2000"))
    except ValueError:
        return 2000
    return n if n > 0 else 0


def window_events(events, cap):
    if not isinstance(events, list) or cap <= 0 or len(events) <= cap:
        return list(events) if isinstance(events, list) else []

    def key(item):
        i, e = item
        if not isinstance(e, dict):
            return ("", "", i)
        t = e.get("t_ct")
        return (t if isinstance(t, str) else "", str(e.get("id") or ""), i)

    ranked = sorted(enumerate(events), key=key)
    return [e for _, e in ranked[-cap:]]


def window_note(notes, events):
    """The live document is the newest window. Older days stay in the history archive."""
    oldest = None
    count = len(events) if isinstance(events, list) else 0
    if isinstance(events, list):
        for event in events:
            if not isinstance(event, dict):
                continue
            stamp = event.get("t_ct")
            if isinstance(stamp, str) and (oldest is None or stamp < oldest):
                oldest = stamp
    window = f"Window: newest {count} events"
    window += f" (oldest in this document {oldest})." if oldest else "."
    window += " Older days stay in the history archive."
    out = []
    replaced = False
    for line in notes or []:
        if isinstance(line, str) and line.startswith("Window:"):
            out.append(window)
            replaced = True
        elif isinstance(line, str) and "full GitHub history" in line:
            out.append(line.replace(
                "full GitHub history (backfilled from repo creation, then incremental)",
                "GitHub history archived by day. This document is the newest window (backfilled from repo creation, then incremental)",
            ))
        else:
            out.append(line)
    if not replaced:
        out.append(window)
    return out


def cap_file(path):
    """Shrink an existing document before node parses it. Returns how many events were dropped."""
    path = Path(path)
    try:
        if not path.is_file() or path.stat().st_size == 0:
            return 0
        feed = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return 0
    if not isinstance(feed, dict) or not isinstance(feed.get("events"), list):
        return 0
    cap = feed_cap()
    events = feed["events"]
    if cap <= 0 or len(events) <= cap:
        return 0
    kept = window_events(events, cap)
    dropped = len(events) - len(kept)
    payload = dict(feed)
    payload["events"] = kept
    payload["event_count"] = len(kept)
    tmp = path.with_suffix(f".json.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    os.replace(tmp, path)
    return dropped


# Same display window as live_board.CLOSED_KEEP_S. A closed card older than this
# has already left the board. Stats and the fleet active window sit inside it.
BOARD_KEEP_S = 86400
# Done CI cursors older than this are not polled again. The etag walk does not revisit them.
CI_STATE_KEEP_S = 7 * 86400

# Kinds that pile up per commit. Kept for a card still on the board, the live
# window, and the last day. Everything else stays: deploys, tags, health, opens
# the board still shows.
BULK_KINDS = frozenset({
    "check_run", "check_suite", "workflow_run", "commit_status", "commit",
    "ci_pass", "ci_fail", "pr_commit", "pr_force_push", "pr_update",
    "review", "review_comment", "pr_comment", "issue_comment", "comment",
    "pr_review", "pr_activity", "issue_activity", "pr_edit", "issue_edit",
    "pr_review_requested", "pr_review_request_removed", "pr_draft", "pr_ready",
    "pr_labeled", "issue_labeled", "push", "pr_open", "issue_open", "merged",
    "pr_close", "issue_close", "pr_reopen", "issue_reopen",
})
# One row per item. An old merged PR that fixes an open issue keeps these, not its CI.
SPINE_KINDS = frozenset({
    "pr_open", "issue_open", "merged", "pr_close", "issue_close", "pr_reopen", "issue_reopen",
})
# A check or a deploy status with no issue number still belongs to a card or a pending deploy by sha.
SHA_KINDS = frozenset({
    "check_run", "workflow_run", "ci_pass", "ci_fail", "check_suite", "commit_status",
    "deploy", "deploy_pending", "deploy_fail", "op_deploy", "push",
})
DEPLOY_KINDS = frozenset({"deploy", "deploy_pending", "deploy_fail", "op_deploy"})
CLOSE_KINDS = frozenset({"pr_close", "issue_close", "merged"})
OPEN_KINDS = frozenset({"pr_open", "issue_open"})
REOPEN_KINDS = frozenset({"pr_reopen", "issue_reopen"})


def _epoch(value):
    if isinstance(value, (int, float)):
        return float(value)
    if not isinstance(value, str) or not value:
        return 0.0
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def _number(event):
    if not isinstance(event, dict):
        return None
    try:
        return int(event.get("number"))
    except (TypeError, ValueError):
        return None


def _sha7(value):
    if not isinstance(value, str):
        return ""
    got = "".join(ch for ch in value.lower() if ch in "0123456789abcdef")[:7]
    return got if len(got) == 7 else ""


def _event_sha(event):
    if not isinstance(event, dict):
        return ""
    for key in ("sha", "head_sha", "merge_sha"):
        got = _sha7(event.get(key))
        if got:
            return got
    return ""


def _as_rows(events):
    if isinstance(events, dict):
        return [e for e in events.values() if isinstance(e, dict)]
    if isinstance(events, list):
        return [e for e in events if isinstance(e, dict)]
    return []


def _board_numbers(rows, state, now):
    """Issue and PR numbers still drawn, plus any number touched in the last day.

    GitHub's stored pull state wins. A number with no close stays, so a missing
    close event cannot drop an open card.
    """
    closed = {}
    opened = set()
    last_any = {}
    ordered = sorted(rows, key=lambda e: (_epoch(e.get("t_ct")), str(e.get("id") or "")))
    for event in ordered:
        n = _number(event)
        if n is None:
            continue
        t = _epoch(event.get("t_ct"))
        kind = str(event.get("kind") or "")
        if t:
            last_any[n] = t
        if kind in OPEN_KINDS:
            opened.add(n)
            if str(event.get("pr_state") or "").lower() == "closed":
                closed[n] = max(closed.get(n, 0), _epoch(event.get("closed_at")) or t)
        elif kind in REOPEN_KINDS:
            opened.add(n)
            closed.pop(n, None)
        elif kind in CLOSE_KINDS and t:
            closed[n] = t
    force_open = set()
    prs = state.get("prs") if isinstance(state, dict) else None
    if isinstance(prs, dict):
        for num, pr in prs.items():
            if not isinstance(pr, dict):
                continue
            try:
                n = int(num)
            except (TypeError, ValueError):
                continue
            if str(pr.get("state") or "").lower() == "open" and not pr.get("merged_at"):
                force_open.add(n)
                closed.pop(n, None)
            elif str(pr.get("state") or "").lower() == "closed" or pr.get("merged_at"):
                t = _epoch(pr.get("merged_at") or pr.get("updated_at"))
                if t:
                    closed[n] = max(closed.get(n, 0), t)
    board = set(force_open)
    for n in set(opened) | set(last_any) | set(closed):
        if n in force_open or n not in closed:
            board.add(n)
            continue
        latest = max(closed.get(n, 0), last_any.get(n, 0))
        if latest and now - latest <= BOARD_KEEP_S:
            board.add(n)
    return board


def _link_numbers(rows, board):
    """A merged PR that fixes an open issue still has to name that fix."""
    extra = set()
    for event in rows:
        if str(event.get("kind") or "") != "pr_open" or not isinstance(event.get("fixes"), list):
            continue
        n = _number(event)
        if n is None:
            continue
        for fix in event["fixes"]:
            try:
                if int(fix) in board:
                    extra.add(n)
                    break
            except (TypeError, ValueError):
                continue
    return extra


def _card_shas(rows, board, state):
    shas = set()
    for event in rows:
        n = _number(event)
        if n is None or n not in board:
            continue
        got = _event_sha(event)
        if got:
            shas.add(got)
    prs = state.get("prs") if isinstance(state, dict) else None
    if isinstance(prs, dict):
        for num, pr in prs.items():
            if not isinstance(pr, dict):
                continue
            try:
                n = int(num)
            except (TypeError, ValueError):
                continue
            if n not in board:
                continue
            got = _sha7(pr.get("head") if isinstance(pr.get("head"), str) else "")
            if got:
                shas.add(got)
    return shas


def _deploy_shas(rows):
    shas = set()
    for event in rows:
        if str(event.get("kind") or "") not in DEPLOY_KINDS:
            continue
        got = _event_sha(event)
        if got:
            shas.add(got)
    return shas


def deploy_support_ids(rows, now=None):
    """Events that keep a resolved deploy_pending from turning into a stale gap.

    #148 kept the pending row and dropped the later commit or check that had
    closed it. classify() then counted the pending as stale.
    """
    import deploy_status as ds
    now = time.time() if now is None else now
    verdict = ds.classify(rows, now=now)
    if not verdict["dropped"]:
        return set()
    by_id = {}
    for event in rows:
        eid = event.get("id")
        if eid is not None and eid not in by_id:
            by_id[eid] = event
    lines = ds._history(rows)
    keep = set()
    for eid in verdict["dropped"]:
        pending = by_id.get(eid)
        if not isinstance(pending, dict):
            continue
        repo, sha = ds._repo(pending), ds._sha(pending)
        started = ds._ts(pending.get("t_ct"))
        proof = None
        for event in rows:
            if event is pending or not ds._proves(event):
                continue
            if ds._repo(event) != repo or ds._ts(event.get("t_ct")) <= started:
                continue
            if ds._same(ds._sha(event), sha):
                proof = event
                break
        if proof is not None and proof.get("id") is not None:
            keep.add(proof.get("id"))
            continue
        for branch, _when, _seq, commits in ds._locate(lines, repo, sha):
            if not commits:
                continue
            want = {sha, commits[-1][2]}
            for event in rows:
                if str(event.get("kind") or "") != "commit" or ds._repo(event) != repo:
                    continue
                if branch not in ds._branches(event):
                    continue
                got = ds._sha(event)
                if any(ds._same(got, item) for item in want) and event.get("id") is not None:
                    keep.add(event.get("id"))
    return {eid for eid in keep if eid}


def compact_stored_events(events, state=None, cap=None, now=None):
    """Working set for one repo store.

    The newest `cap` events match the live document. Cards still on the board
    keep the events that rebuild them. Bulk CI on a card that already left the
    board does not stay in the process.
    """
    rows = _as_rows(events)
    if cap is None:
        cap = feed_cap()
    if cap <= 0:
        kept = rows
    else:
        now = time.time() if now is None else now
        state = state if isinstance(state, dict) else {}
        window = window_events(rows, cap)
        window_ids = {event.get("id") for event in window if event.get("id") is not None}
        window_objs = {id(event) for event in window}
        recent_cut = now - BOARD_KEEP_S
        board = _board_numbers(rows, state, now)
        links = _link_numbers(rows, board)
        card_shas = _card_shas(rows, board, state)
        deploy_shas = _deploy_shas(rows)
        support_ids = deploy_support_ids(rows, now)
        kept = []
        for event in rows:
            if id(event) in window_objs:
                kept.append(event)
                continue
            eid = event.get("id")
            if eid is not None and eid in window_ids:
                kept.append(event)
                continue
            if eid is not None and eid in support_ids:
                kept.append(event)
                continue
            t = _epoch(event.get("t_ct"))
            if t and t >= recent_cut:
                kept.append(event)
                continue
            kind = str(event.get("kind") or "")
            n = _number(event)
            if n is not None and n in board:
                kept.append(event)
                continue
            if n is not None and n in links and kind in SPINE_KINDS:
                kept.append(event)
                continue
            sha = _event_sha(event)
            if sha and kind in SHA_KINDS and (sha in card_shas or sha in deploy_shas):
                kept.append(event)
                continue
            if kind in DEPLOY_KINDS:
                kept.append(event)
                continue
            if kind in BULK_KINDS:
                continue
            kept.append(event)
    # Keep the store's own keys. Lookups use "{repo}#{n}:open", which is the dict key.
    if isinstance(events, dict):
        keep_objs = {id(event) for event in kept}
        return {key: event for key, event in events.items() if isinstance(event, dict) and id(event) in keep_objs}
    return kept


def compact_ci_state(state, events, now=None):
    """Drop done per-sha CI cursors the next poll will not open again."""
    if not isinstance(state, dict):
        return 0
    ci = state.get("ci")
    if not isinstance(ci, dict) or len(ci) < 500:
        return 0
    now = time.time() if now is None else now
    keep_after = now - CI_STATE_KEEP_S
    full, short = set(), set()
    for event in _as_rows(events):
        for key in ("sha", "head_sha", "merge_sha"):
            raw = event.get(key)
            if not isinstance(raw, str) or len(raw) < 7:
                continue
            full.add(raw)
            got = _sha7(raw)
            if got:
                short.add(got)
    nxt = {}
    for sha, row in ci.items():
        if not isinstance(row, dict):
            continue
        if sha in full or (isinstance(sha, str) and _sha7(sha) in short):
            nxt[sha] = row
            continue
        if not row.get("done"):
            nxt[sha] = row
            continue
        if _epoch(row.get("date")) >= keep_after:
            nxt[sha] = row
    dropped = len(ci) - len(nxt)
    if dropped > 0:
        state["ci"] = nxt
    return dropped


def release_heap():
    """Return freed collector pages. CPython otherwise keeps the high-water RSS."""
    gc.collect()
    try:
        import ctypes
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except (OSError, AttributeError):
        return


def compact_store_file(path, now=None):
    """Rewrite one repo store down to the working set. Returns how many events were dropped."""
    path = Path(path)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError):
        return 0
    if not isinstance(data, dict) or not isinstance(data.get("events"), dict):
        return 0
    state = data.get("state") if isinstance(data.get("state"), dict) else {}
    kept = compact_stored_events(data["events"], state, feed_cap(), now=now)
    dropped = len(data["events"]) - len(kept)
    ci_dropped = compact_ci_state(state, kept, now=now)
    if dropped <= 0 and ci_dropped <= 0:
        return 0
    data["events"] = kept
    data["state"] = state
    tmp = path.with_suffix(f".json.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)
    return dropped


def ensure_store_compact(path, min_bytes=2_000_000):
    """Shrink a large store in a child process so this process never parses it.

    The boot script's feed cap is a different argv. A child that is already
    compacting does not start another one.
    """
    path = Path(path)
    if os.environ.get("FEED_CAP_CHILD") == "1":
        return 0
    try:
        size = path.stat().st_size
    except OSError:
        return 0
    if size < min_bytes:
        return 0
    env = dict(os.environ)
    env["FEED_CAP_CHILD"] = "1"
    try:
        subprocess.run(
            [sys.executable, str(Path(__file__).resolve()), "--compact-store", str(path)],
            env=env, check=False, timeout=180,
        )
    except (OSError, subprocess.TimeoutExpired):
        return 0
    return 1


if __name__ == "__main__":
    if len(sys.argv) > 2 and sys.argv[1] == "--compact-store":
        dropped = compact_store_file(sys.argv[2])
        print(f"store compact dropped {dropped}", file=sys.stderr)
        raise SystemExit(0)
    target = sys.argv[1] if len(sys.argv) > 1 else ""
    if not target:
        print("feed cap skipped", file=sys.stderr)
        raise SystemExit(0)
    print("feed cap dropped", cap_file(target))
