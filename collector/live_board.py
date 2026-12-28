"""Board model: cards, packets and beats from the feed's own events (no extra GitHub calls, no poller).

Sources: the box feed's events plus the seat-inbox pass's event cache ($MESH_RUN/feed/inbox-events.json, i.e. the
server's merged feed events pulled by the pusher). Card and packet fields come from the pr_open / issue_open events
the collector pass already writes (live_collect.card_fields: title, state, labels, sanitized packet).

CARD   = one GitHub issue or PR (repo#number): title, url, owner seat, stage (open > review > fix > merge > retest >
         done), state (live | held | parked | closed). A merge, an issue close, or a PR close sets state closed
         and stage done. A failed retest after merge needs a new issue. The board shows a closed card for 24 hours.
         The 40-card cap cuts closed rows only. An open issue or PR stays on the board, including a quiet one.
         A closed row the cap cuts is returned on settled. The 24h drop does not delete it.
HOLD   = the owner posts a comment whose first line is 'Held: <reason>' (optional until:), or the issue / PR
         carries a label in GITHUB_HOLD_LABEL (default on-hold). A Parked: comment still parks and wins over a hold.
         Repos in NO_NUDGE_REPOS (unset means none) stay visible and are never stalled or nudged.
PACKET = goal, constraints, path, acceptance, evidence, next owner, escalate, raci.
         raci names who does the work and who answers. A live card missing R or A sets
         raci_missing. That amber mark is not the PACKET.md badge. The 'needs a brief'
         badge is only a packet PR (title starts with Packet, or a packet: alias)
         whose PACKET.md is missing. Issues, packet cards, release PRs, and ordinary PRs stay
         packet_ok. A body that carries a packet, or PACKET.md on the branch, sets packet_file.
         Evidence fills from the latest beat.
BEAT   = one real event: PR opened/pushed, Reviewer verdict, CI result, merge, reopen, merge-queue.md tick, Lead message, blocker.
         A watcher run whose start and end fall in the same second is never a beat.
STALL  = a live card with no beat for 60 min (red on the page; one line to fleet/inbox/coord.jsonl per stalled beat).
Also writes house/BOARD.md from the same model at most once a minute; board-static.md items are pinned cards."""
import json, os, re, time
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import card_owner
import ci_inbox
import live_packet

CT = ZoneInfo("America/Chicago")
RUN = Path(os.environ.get("MESH_RUN", "/srv/live/run"))
CACHE = Path(os.environ.get("INBOX_CACHE", RUN / "feed" / "inbox-events.json"))
INBOX = Path(os.environ.get("LIVE_INBOX", RUN / "fleet" / "inbox"))
HOUSE = Path(os.environ.get("LIVE_HOUSE", "/srv/fleet-house/house"))
MD = Path(os.environ.get("LIVE_BOARD", HOUSE / "BOARD.md"))
STATIC = Path(os.environ.get("LIVE_BOARD_STATIC", HOUSE / "watchers" / "board-static.md"))
STAGES = ("open", "review", "fix", "merge", "retest", "done")
STALL_S = 60 * 60
CLOSED_KEEP_S = 86400   # display only. A closed card older than this leaves /cards and stays on settled.
PR_PARK_S = 72 * 3600   # a live PR with no beat for 72 h parks
MD_EVERY_S = 60
MAX_CARDS = 40
# parked: a parked/blocked/waiting label, a draft PR quiet for 7 days, or an issue quiet for 24 h (backlog, no stall).
# The hold label (default on-hold) is a hold, not a park.
PARKED = re.compile(r"\b(parked|blocked|waiting|icebox)\b", re.I)
RELEASE_TITLE = re.compile(r"^release\b", re.I)
_last_md = [0.0]


def brief_exempt(card, packet=None):
    """The badge is only a packet PR whose PACKET.md is missing.

    A packet PR has a title that starts with Packet, or a packet: alias. packet_file
    (the body carries a packet or names PACKET.md, or the branch file exists) clears it.
    Issues, packet cards, release titles, and ordinary PRs such as docs #388 and hotfix
    #500 do not show the badge. Acceptance and next owner are not the badge.
    """
    if not isinstance(card, dict) or card.get("pinned"):
        return True
    kind = str(card.get("kind") or "")
    title = str(card.get("title") or "").strip()
    alias = str(card.get("alias") or "").lower()
    packet_pr = kind == "pr" and (bool(re.match(r"(?i)^packet\b", title)) or alias.startswith("packet:"))
    if not packet_pr:
        return True
    return bool(card.get("packet_file"))


def _t(e):
    try:
        return datetime.fromisoformat(str(e.get("t_ct")).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def _ct(ts):
    return datetime.fromtimestamp(ts, CT).strftime("%-I:%M %p CT") if ts else ""


PROMPT_STAMP = re.compile(r"(?m)^Prompt:\s*([A-Za-z0-9][A-Za-z0-9._:-]{0,79})\s*$")


def prompt_stamp(body):
    found = PROMPT_STAMP.search(str(body or ""))
    return found.group(1) if found else ""


def stored_prompt(evs, pid):
    for e in evs:
        if str(e.get("kind") or "") not in ("prompt", "seat_prompt"):
            continue
        eid = str(e.get("id") or "")
        if eid == pid or eid == f"act:{pid}":
            return e
    return None


def prepend_owner_prompt(card, event, prompts, used):
    """One earlier beat when the open event carries Prompt: <id>. A repeated id does not mark a second card.

    Time and note come only from the prompts list. A prompt row that exists only among the card events is ignored.
    """
    pid = str(event.get("prompt") or "") or prompt_stamp(event.get("body"))
    if not pid or pid in used:
        return
    used.add(pid)
    src = stored_prompt(prompts or [], pid)
    beat = {"t": int((_t(src) if src else _t(event)) * 1000), "what": "owner prompt", "url": "", "id": pid, "_ev": ""}
    note = str((src or {}).get("note") or "")
    if note:
        beat["note"] = note
    card["_beats"].append(beat)


def head_key(value):
    """Seven hex digits. A shorter or empty value is not a head, so it cannot match another."""
    got = re.sub(r"[^0-9a-f]", "", str(value or "").lower())[:7]
    return got if len(got) == 7 else ""


def beat_of(e):
    """-> short beat word, or None. Only real events that move a card."""
    k = str(e.get("kind") or "")
    if re.search(r"watcher|turn|subagent", k):
        if e.get("idle") or e.get("dur_s") == 0 or (e.get("start_ct") and e.get("start_ct") == e.get("end_ct")):
            return None                                   # idle watcher run: never a beat
        return None                                       # watcher runs are not card work
    if k in ("pr_open", "issue_open", "pr_ready"):
        return "opened"
    if k in ("pr_reopen", "issue_reopen"):
        return "reopened"
    if k == "review":
        st = str(e.get("state") or "").upper()
        if st == "APPROVED":
            return "Reviewer PASS"
        if st == "CHANGES_REQUESTED":
            return "Reviewer FIX"
    if k in ("pr_commit", "pr_force_push", "pr_update"):
        return "pushed"
    if k.startswith("critic_"):
        # critic_fail stays the wire id. The beat is Reviewer FIX, including a legacy FAIL or HOLD comment.
        result = str(e.get("recheck_result") or "").upper()
        if result:
            return f"Reviewer {result}"
        if k == "critic_fail":
            return "Reviewer FIX"
        return f"Reviewer {k.split('_', 1)[1].upper()}"
    if k in ("check_run", "workflow_run", "ci_pass", "ci_fail") and (e.get("conclusion") or k.startswith("ci_")):
        return "CI " + (e.get("conclusion") or k[3:])
    if k == "merged":
        return "merged"
    if k == "deploy":
        return "ship"
    if k == "deploy_fail":
        return "ship fail"
    if k == "op_deploy":
        st = str(e.get("status") or "").upper()
        if st == "SUCCESS":
            return "ship"
        if st in ("CRASHED", "FAILED", "FAILURE", "ERROR", "REMOVED"):
            return "ship fail"
        return None
    if k.startswith("lab_retest_"):
        return "retest " + k.rsplit("_", 1)[1].upper()
    if k.startswith("prompt") and str(e.get("from")) == "Lead":
        return "Lead message"
    if (k in ("issue_labeled", "pr_labeled") and re.search(r"block", str(e.get("detail") or ""), re.I)) or "blocker" in k:
        return "blocker"
    return None


def _evidence(e, what):
    if what == "merged":
        sha = e.get("merge_sha") or e.get("sha")
        return f"merge {str(sha)[:7]}" if sha else "merged"
    if what.startswith("retest"):
        return "merge-queue.md tick: " + what
    if what.startswith(("CI", "Reviewer")) and str(e.get("source", "")).startswith("https://"):
        return live_packet.clean(e["source"])
    return ""


def _events(extra):
    ev = {}
    try:
        for k, e in (json.loads(CACHE.read_text()).get("events") or {}).items():
            if isinstance(e, dict):
                ev[k] = e
    except (OSError, ValueError):
        pass
    for e in extra or []:
        if isinstance(e, dict) and isinstance(e.get("id"), str):
            ev[e["id"]] = e
    import live_collect   # same fleet-only rule as the feed: the cache never expires, so old unmapped entries stay out
    return sorted(live_collect.fleet_only(list(ev.values())), key=_t)


_CLAIM = {"mill", "blinky", "critic", "arch1"}
_REPLACE_OWNER = {"forge", "github", "-", ""}
_MENTION = re.compile(r"#(\d{1,6})\b")


def _claim_seat(e):
    """A non-forge seat named by the trailer, the credit, or the sender. Forge does not take a card back."""
    for key in ("seat_trailer", "credit", "from"):
        v = str(e.get(key) or "").strip().lower()
        if v in _CLAIM:
            return v
    return None


def _apply_owner(cards, key, seat):
    c = cards.get(key) if key else None
    if not c or not seat:
        return
    cur = str(c.get("owner") or "").strip().lower()
    if cur in _REPLACE_OWNER:
        c["owner"] = seat


def _claim_owners(cards, evs, sha_num):
    for e in evs:
        seat = _claim_seat(e)
        if not seat:
            continue
        _apply_owner(cards, _key(e, sha_num), seat)
        repo = str(e.get("repo") or "").lower()
        try:
            own = int(e["number"]) if e.get("number") is not None else None
        except (TypeError, ValueError):
            own = None
        blob = " ".join(str(e.get(x) or "") for x in ("message", "label"))
        for raw in _MENTION.findall(blob):
            n = int(raw)
            if own is not None and n == own:
                continue
            _apply_owner(cards, f"{repo}#{n}", seat)


def _packet_of(e):
    pk = e.get("packet") if isinstance(e.get("packet"), dict) else {}
    return {f: live_packet.clean(v) for f, v in pk.items() if f in live_packet.FIELDS and v}


def _next_owner_seat(value):
    raw = str(value or "").strip().lower()
    if not raw:
        return None
    token = re.sub(r"[^a-z0-9]", "", raw.split()[0])
    return token if token in _CLAIM else None


# ---- #193: trusted issue-comment packets and replies by the responsible seat ----
_COMMENT_KINDS = ("issue_comment", "comment")


def _norm_packet_seat(value):
    raw = str(value or "").strip()
    if not raw:
        return ""
    token = raw.split()[0].strip("`*.,;()").lstrip("@")
    low = token.lower()
    mapped = card_owner.mention_map().get(low.removesuffix("[bot]"))
    return (mapped or low).lower()


_OWNER_CACHE = {}


def _configured_owner():
    now = time.time()
    if not _OWNER_CACHE or now - _OWNER_CACHE.get("at", 0) > 60:
        _OWNER_CACHE.update(at=now, name=str(owner_name() or "").strip().lower())
    return _OWNER_CACHE["name"]


def _comment_author(e):
    """(author, is_owner) for a comment by a fleet seat/bot or the owner; ('', False) for anyone else.
    The GitHub actor decides when present, so a rewritten hop or a credit fallback never grants trust."""
    import live_collect
    actor = e.get("actor") or e.get("author")
    if isinstance(actor, dict):
        actor = actor.get("login")
    if isinstance(actor, str) and actor.strip():
        who = str(live_collect.node(actor) or "")
        if who in ("Others", "GitHub", ""):
            mapped = _login_seat(actor) or _login_seat(actor.lower() + "[bot]")
            who = mapped
    else:
        who = str(e.get("from") or "")
    low = who.strip().lower()
    if not low or low in ("others", "github", "ci", "upstream"):
        return "", False
    owners = {"blaze", "lead"}
    configured = _configured_owner()
    if configured:
        owners.add(configured)
    if low in owners:
        return low, True
    if fleet_from(low):
        return low, False
    return "", False


def _trusted_comment_packet(e):
    """Strict packet fields of an issue comment written by a fleet seat/bot or the owner."""
    meta = e.get("comment_meta")
    if not isinstance(meta, dict) or not isinstance(meta.get("packet"), dict):
        return {}
    who, _ = _comment_author(e)
    if not who:
        return {}
    return {f: live_packet.clean(v) for f, v in meta["packet"].items() if f in live_packet.FIELDS and v}


def _event_packet(e, c):
    if c.get("kind") == "issue" and e.get("kind") in _COMMENT_KINDS:
        return _trusted_comment_packet(e)
    return _packet_of(e)


def _packet_r(pk):
    return _norm_packet_seat(live_packet.raci_roles((pk or {}).get("raci")).get("R"))


def _merge_comment_packet(current, pk):
    """Latest fields win. A new R without its own next owner also becomes the next owner."""
    old_r = _packet_r(current)
    current.update(pk)
    new_r = _packet_r(current)
    if pk.get("raci") and not pk.get("next owner") and new_r and new_r != old_r:
        current["next owner"] = new_r
    return current


def _clear_dist(st):
    st.pop("dist_hold_t", None)
    st.pop("_dist_pass", None)


def _dist_comment(st, e, t, who, is_owner, meta, pk, change):
    """#202: latest trusted engineering receipt. A PASS that waits only on the owner's distribution gate
    removes the issue from wave work; it does not close it or set the board hold."""
    roles = live_packet.raci_roles(pk.get("raci"))
    r = _packet_r(pk) or _norm_packet_seat(pk.get("next owner"))
    a = _norm_packet_seat(roles.get("A"))
    owner = is_owner and who in ({"blaze", "lead", _configured_owner()} - {""})
    allowed = {s for s in (r, a, "critic") if s}
    if not (is_owner or owner or not r or who in allowed):
        return
    d = meta.get("dist") if isinstance(meta.get("dist"), dict) else {}
    if (d.get("go") and owner) or d.get("release"):
        _clear_dist(st)
        return
    verdict = d.get("verdict")
    if verdict == "fail":
        _clear_dist(st)
        return
    if verdict == "pass":
        st["_dist_pass"] = True
        if d.get("hold"):
            st["dist_hold_t"] = t
        else:
            st.pop("dist_hold_t", None)     # the latest receipt no longer waits on distribution
        return
    if d.get("hold"):
        if st.get("_dist_pass"):
            st["dist_hold_t"] = t
        return
    mentioned = card_owner.mentioned_seats(e) if e.get("mentions") else []
    if change or d.get("work") or (who == r and meta.get("interim")) or (r and who != r and r in mentioned):
        _clear_dist(st)


def issue_reply_states(evs, sha_num=None):
    """Per issue: the responsible seat's reply after its latest assignment or ask.
    -> {key: {"reply": {seat, t, id} | None, "handoff_t": ms, "r": seat}}."""
    sha_num = sha_num or {}
    states = {}
    ordered = sorted((e for e in evs if isinstance(e, dict)), key=_t)
    for e in ordered:
        kind = str(e.get("kind") or "")
        if kind not in ("issue_open", "issue_comment", "comment", "issue_assigned", "issue_reopen"):
            continue
        key = _key(e, sha_num)
        if not key:
            continue
        t = int(_t(e) * 1000)
        if kind == "issue_open":
            states[key] = {"packet": _packet_of(e), "reply": None, "handoff_t": 0, "start": t}
            continue
        st = states.get(key)
        if st is None:
            continue
        if t < st["start"]:
            continue
        pk = st["packet"]
        if kind in ("issue_assigned", "issue_reopen"):
            _clear_dist(st)
            if st["reply"]:
                st["ask_t"] = t
            st["issue_ask_t"] = t
            st.pop("delivered_t", None)
            st["reply"] = None
            continue
        who, is_owner = _comment_author(e)
        if not who:
            continue
        meta = e.get("comment_meta") if isinstance(e.get("comment_meta"), dict) else {}
        if meta.get("empty"):
            continue
        if is_owner:
            signed = str(meta.get("signed") or "").lower()
            if signed and fleet_from(signed):
                who = signed
        before_r = _packet_r(pk) or _norm_packet_seat(pk.get("next owner"))
        before_next = _norm_packet_seat(pk.get("next owner"))
        change = _trusted_comment_packet(e)
        if change:
            _merge_comment_packet(pk, change)
        after_r = _packet_r(pk) or _norm_packet_seat(pk.get("next owner"))
        after_next = _norm_packet_seat(pk.get("next owner"))
        reassigned = bool(change) and (
            after_r != before_r
            or (bool(change.get("next owner")) and after_next != before_next and fleet_from(after_next) and after_next != after_r)
        )
        if reassigned:
            _clear_dist(st)
            if st["reply"]:
                st["ask_t"] = t
            st["issue_ask_t"] = t
            st.pop("delivered_t", None)
            st["reply"] = None
            st["handoff_t"] = t
            continue
        _dist_comment(st, e, t, who, is_owner, meta, pk, change)
        if after_r and who == after_r:
            st["reply"] = {"seat": after_r, "t": t, "id": str(e.get("id") or "")}
            if meta.get("interim"):
                st["reply"]["interim"] = True
            if meta.get("delivered"):
                st["delivered_t"] = t
            continue
        # Another trusted seat or the owner asks again: a new packet, or a mention of the responsible seat.
        mentioned = card_owner.mentioned_seats(e) if e.get("mentions") else []
        if change or (after_r and after_r in mentioned):
            if st["reply"]:
                st["ask_t"] = t
            st["issue_ask_t"] = t
            st.pop("delivered_t", None)
            st["reply"] = None
        elif is_owner and meta.get("delivered"):
            st["delivered_t"] = t
    for st in states.values():
        pk = st.pop("packet")
        st.pop("start", None)
        st.pop("_dist_pass", None)
        st["r"] = _packet_r(pk) or _norm_packet_seat(pk.get("next owner"))
    return states


def _refresh_packets(cards, evs, sha_num):
    """Later packet fields win. A next owner that is arch1, critic, mill, or blinky takes a forge-opened card."""
    for e in evs:
        key = _key(e, sha_num)
        c = cards.get(key) if key else None
        if not c:
            continue
        pk = _event_packet(e, c)
        if not pk:
            continue
        if c.get("kind") == "issue" and e.get("kind") in _COMMENT_KINDS:
            _merge_comment_packet(c["packet"], pk)
        else:
            c["packet"].update(pk)
        if e.get("packet_file"):
            c["packet_file"] = True
        seat = _next_owner_seat(c["packet"].get("next owner"))
        if seat:
            _apply_owner(cards, key, seat)
            if c.get("owner") == seat:
                c["_legacy_handoff"] = seat


_FLEET_FROM = None


START_AFTER_CAP_S = 30 * 86400   # a Start after: date further out than this is ignored


def _assign_issue_owners(cards, evs, sha_num):
    """Issues belong to R, else to a seat assignee, else to the first mapped mention.
    An explicit Board-Owner line and a later next-owner handoff keep their existing priority."""
    for e in evs:
        kind = e.get("kind")
        if kind not in ("issue_open", "issue_comment", "comment", "packet"):
            continue
        key = _key(e, sha_num)
        c = cards.get(key) if key else None
        if not c or c.get("kind") != "issue":
            continue
        pk = _event_packet(e, c)
        if kind == "issue_open":
            board = str(e.get("board_owner") or "").strip().lower()
            c["_explicit_board_owner"] = board in card_owner.SEATS
            if c["_explicit_board_owner"]:
                continue
            responsible = card_owner.responsible_seat(pk)
            if responsible:
                c["owner"] = responsible
                c["_assigned"] = True
            elif not e.get("assignee_seat") and not live_packet.raci_roles(pk.get("raci")).get("R"):
                named = card_owner.mentioned_seats(e)
                if named:
                    c["owner"] = named[0]
                    c["_assigned"] = True
            if c.get("_assigned"):
                nxt = _next_owner_seat(pk.get("next owner"))
                if nxt and nxt != c["owner"] and c.get("_legacy_handoff") == nxt:
                    c["owner"] = nxt
        elif not c.get("_explicit_board_owner") and pk:
            # A later packet from a fleet seat can reassign the issue.
            if _comment_author(e)[0] or (e.get("kind") not in _COMMENT_KINDS and (fleet_from(e.get("from")) or event_seat(e) and fleet_from(event_seat(e)))):
                responsible = card_owner.responsible_seat(pk)
                if responsible:
                    c["owner"] = responsible
                    c["_assigned"] = True
                nxt = _next_owner_seat(pk.get("next owner"))
                if c.get("_assigned") and nxt:
                    c["owner"] = nxt
    for c in cards.values():
        c.pop("_explicit_board_owner", None)
        c.pop("_assigned", None)
        c.pop("_legacy_handoff", None)


def keep_start_after(raw, who, owner, now):
    """A start_after sticks only from the card owner or a fleet seat, and only inside the cap."""
    if not isinstance(raw, str) or not raw.strip():
        return None
    sender = str(who or "")
    if sender != str(owner or "") and not fleet_from(sender):
        return None
    text = raw.strip()[:40]
    try:
        when = datetime.fromisoformat(text).timestamp()
    except ValueError:
        return None
    if when > now + START_AFTER_CAP_S:
        return None
    return text


def fleet_from(name):
    """True when `from` is a fleet seat or a node mapped to one. Others, GitHub, and CI are not."""
    global _FLEET_FROM
    if _FLEET_FROM is None:
        names = set()
        try:
            roster = json.loads((Path(__file__).resolve().parent / "fleet-roster.json").read_text())
            names.update(str(s).lower() for s in roster.get("seats") or [])
        except (OSError, ValueError):
            pass
        try:
            import live_collect
            names.update(str(v).lower() for v in live_collect.NODE.values())
        except (OSError, ValueError, ImportError):
            pass
        names -= {"ci", "github", "others", ""}
        _FLEET_FROM = names
    return str(name or "").strip().lower() in _FLEET_FROM


_LOGIN_SEAT = None


def _login_seat(login):
    """fleet-nodes.json login to seat. A missing file is an empty map."""
    global _LOGIN_SEAT
    if _LOGIN_SEAT is None:
        try:
            raw = json.loads((Path(__file__).resolve().parent / "fleet-nodes.json").read_text())
            _LOGIN_SEAT = {str(k).lower(): str(v).lower() for k, v in raw.items() if isinstance(v, str)}
        except (OSError, ValueError):
            _LOGIN_SEAT = {}
    return _LOGIN_SEAT.get(str(login or "").strip().lower(), "")


def event_seat(e):
    """Seat for a beat when from is GitHub or Others and the actor maps to a fleet seat.

    arch10x and arch10x[bot] are one login. git:arch1 is the CLI author with no GitHub user.
    Seat `working` is not consulted. Outside seats are rarely working.
    """
    for key in ("from", "credit", "actor", "author", "merged_by"):
        raw = str((e or {}).get(key) or "").strip()
        if not raw:
            continue
        low = raw.lower()
        if low.startswith("git:") and fleet_from(low[4:]):
            return low[4:]
        if fleet_from(raw):
            return low
        mapped = _login_seat(raw) or _login_seat(low + "[bot]")
        if not mapped and low.endswith("[bot]"):
            mapped = _login_seat(low[:-5])
        if mapped and fleet_from(mapped):
            return mapped.lower()
    return ""


def _key(e, sha_num):
    repo = e.get("repo")
    if not repo:
        return None
    n = e.get("number")
    if n is None:
        sha = e.get("sha") or e.get("head_sha")
        n = sha_num.get(f"{repo}@{str(sha)[:7]}") if sha else None
    try:
        return f"{str(repo).lower()}#{int(n)}" if n is not None else None
    except (TypeError, ValueError):
        return None


def pinned():
    """board-static.md bullets ('- **Title.** ...') -> pinned cards (title only)."""
    out, sec = [], ""
    try:
        text = STATIC.read_text(encoding="utf-8")
    except OSError:
        return out
    for line in text.splitlines():
        if line.startswith("## "):
            sec = line[3:].strip()
        m = re.match(r"^\s*-\s+\*\*(.+?)\*\*", line)
        if m and sec:
            title = live_packet.clean(m.group(1).rstrip(".:"))[:120]
            out.append({"key": f"pin:{len(out) + 1}", "kind": "pin", "repo": "", "number": 0, "title": title, "url": "",
                        "owner": "Lead" if "lead" in sec.lower() else "Coord", "stage": "open", "state": "parked",
                        "section": live_packet.clean(sec)[:40], "pinned": True, "packet": {}, "packet_ok": True,
                        "missing": [], "beats": [], "last_beat_t": 0, "stall": False})
    return out[:12]


def _keep_push(beats, limit):
    """Keep the newest pushed beat when the window would drop it. Order stays by time."""
    window = beats[-limit:]
    if len(beats) <= limit:
        return window
    latest = next((b for b in reversed(beats) if b.get("what") == "pushed"), None)
    if not latest or any(b.get("id") == latest.get("id") for b in window):
        return window
    window = [latest, *window[1:]]
    window.sort(key=lambda b: b.get("t") or 0)
    return window


def _ref_name(value):
    text = str(value or "").strip()
    if text.startswith("refs/heads/"):
        text = text[len("refs/heads/"):]
    return text[:200]


def _branch_names(event):
    """Branch refs on a collector event. A commit carries branches (a list); a push carries branch."""
    if not isinstance(event, dict):
        return []
    names = []

    def add(value):
        name = _ref_name(value)
        if name and name not in names:
            names.append(name)

    add(event.get("branch"))
    add(event.get("head_ref"))
    add(event.get("ref"))
    branches = event.get("branches")
    if isinstance(branches, list):
        for name in branches:
            add(name)
    return names


def _sha_of(event):
    if not isinstance(event, dict):
        return ""
    raw = event.get("sha") or event.get("head_sha") or ""
    return re.sub(r"[^0-9a-f]", "", str(raw).lower())


def _branch_of(event):
    names = _branch_names(event)
    return names[0] if names else ""


def _head_of(event):
    return _branch_of(event) or _ref_name(event.get("head") if isinstance(event, dict) else "")


def _sha_branch_index(events):
    found = {}
    for event in events:
        sha = _sha_of(event)
        names = _branch_names(event)
        if not sha or not names:
            continue
        bucket = found.setdefault(sha, [])
        for name in names:
            if name not in bucket:
                bucket.append(name)
    return found


def _base_by_sha(events):
    """pr_open.base is the target ref, not the head branch."""
    found = {}
    for event in events:
        if not isinstance(event, dict) or event.get("kind") != "pr_open":
            continue
        sha = _sha_of(event)
        base = _ref_name(event.get("base"))
        if not sha or not base:
            continue
        found.setdefault(sha, set()).add(base)
    return found


def _chosen_branch(event, bases):
    names = _branch_names(event)
    if not names:
        return ""
    skip = bases.get(_sha_of(event), ())
    for name in names:
        if name not in skip:
            return name
    return names[0]


def _pr_links(events):
    """pr_commit maps a sha to (repo, number). A commit has no number of its own."""
    found = {}
    for event in events:
        if not isinstance(event, dict) or event.get("kind") != "pr_commit":
            continue
        sha = _sha_of(event)
        repo = str(event.get("repo") or "").lower()
        if not sha or not repo or not _positive_event(event):
            continue
        pair = (repo, int(event["number"]))
        bucket = found.setdefault(sha, [])
        if pair not in bucket:
            bucket.append(pair)
    return found


def _sha_linked(event, card, links):
    sha = _sha_of(event)
    repo = str(card.get("repo") or "").lower()
    numbers = [number for (linked_repo, number) in links.get(sha, ()) if linked_repo == repo]
    if not numbers:
        return False
    try:
        card_number = int(card.get("number"))
    except (TypeError, ValueError):
        card_number = None
    if card_number is not None and card_number >= 1 and card_number not in numbers:
        return False
    return True


def _feature_branch(card):
    """A develop or main stamp is the merge base, not the PR head."""
    branch = _ref_name(card.get("branch") if isinstance(card, dict) else "")
    if not branch or branch in ("develop", "main"):
        return ""
    return branch


def _branch_for(card, events, cards, bases, links):
    """Prefer a non-base ref whose sha a pr_commit names. A base commit is not the head."""
    touching = []
    for event in events:
        if event.get("kind") in ("pr_open", "issue_open"):
            continue
        branch = _chosen_branch(event, bases)
        if not branch or not _event_touches(card, event, cards):
            continue
        touching.append((event, branch))
    linked = [(event, branch) for event, branch in touching if _sha_linked(event, card, links)]
    pool = linked or touching
    for _event, branch in pool:
        if branch not in ("develop", "main"):
            return branch
    return ""


def _agreed_open(event, links):
    """pr_open and pr_commit name the same repo, number, and sha."""
    if not isinstance(event, dict) or event.get("kind") != "pr_open" or not _positive_event(event):
        return False
    sha = _sha_of(event)
    if not sha:
        return False
    repo = str(event.get("repo") or "").lower()
    number = int(event["number"])
    return any(linked_repo == repo and linked_number == number for linked_repo, linked_number in links.get(sha, ()))


def _branch_hit(event, sha_branches, links, feature):
    sha = _sha_of(event)
    named = _head_of(event) == feature
    by_sha = bool(sha) and feature in sha_branches.get(sha, ())
    if not named and not by_sha:
        return False
    pairs = links.get(sha, ())
    if not pairs:
        return True
    repo = str(event.get("repo") or "").lower()
    number = int(event["number"])
    return any(linked_repo == repo and linked_number == number for linked_repo, linked_number in pairs)


def _join_event(card, events, sha_branches, links, cards):
    """One pr_open for this holding card.

    A feature branch already on the card picks the open whose head matches.
    With no feature branch, pr_open and pr_commit must share one number and sha.
    """
    feature = _feature_branch(card)
    hits = []
    agreed = []
    for event in events:
        if not isinstance(event, dict) or event.get("kind") != "pr_open" or not _positive_event(event):
            continue
        if not _event_touches(card, event, cards):
            continue
        if feature and _branch_hit(event, sha_branches, links, feature):
            hits.append(event)
        if _agreed_open(event, links):
            agreed.append(event)
    if hits:
        return hits[0]
    numbers = {(str(event.get("repo") or "").lower(), int(event["number"])) for event in agreed}
    if not feature and len(numbers) == 1:
        return agreed[0]
    return None


def _branch_from_open(event):
    ref = _ref_name(event.get("head_ref") if isinstance(event, dict) else "")
    if ref:
        return ref
    head = _head_of(event)
    base = _ref_name(event.get("base") if isinstance(event, dict) else "")
    if head and head != base:
        return head
    return ""


def _positive_event(event):
    if not isinstance(event, dict) or not event.get("repo"):
        return False
    try:
        return int(event.get("number")) >= 1
    except (TypeError, ValueError):
        return False


def _event_touches(card, event, cards):
    if not isinstance(event, dict):
        return False
    key = str(card.get("key") or "").lower()
    named = str(event.get("card") or "").strip().lower()
    if named and named == key:
        return True
    repo = str(event.get("repo") or "").lower()
    card_repo = str(card.get("repo") or "").lower()
    try:
        number = int(event.get("number"))
    except (TypeError, ValueError):
        number = None
    try:
        card_number = int(card.get("number"))
    except (TypeError, ValueError):
        card_number = None
    if repo and repo == card_repo and number is not None and number >= 1 and card_number == number:
        return True
    if not named and key.startswith("packet:") and repo and repo == card_repo:
        only = [c for c in cards if str(c.get("key") or "").lower().startswith("packet:") and str(c.get("repo") or "").lower() == repo]
        return len(only) == 1 and only[0] is card
    return False


def attach_held(held, events):
    """Rewrite a holding card onto the PR that pr_open and pr_commit share.

    commit_event names only develop and main. pr_commit carries sha plus
    number. pr_open carries base plus that sha, and the head ref poll_pulls
    stored. That number and sha become one card. A feature branch already on
    the card still selects its own head.
    """
    cards = [dict(card) for card in (held or []) if isinstance(card, dict)]
    evs = [event for event in (events or []) if isinstance(event, dict)]
    bases = _base_by_sha(evs)
    sha_branches = _sha_branch_index(evs)
    links = _pr_links(evs)
    for card in cards:
        if card.get("branch"):
            continue
        branch = _branch_for(card, evs, cards, bases, links)
        if branch:
            card["branch"] = branch
    gone = set()
    for card in cards:
        key = str(card.get("key") or "")
        if not key.lower().startswith("packet:") or id(card) in gone:
            continue
        hit = _join_event(card, evs, sha_branches, links, cards)
        if not hit:
            continue
        next_key = f"{str(hit['repo']).lower()}#{int(hit['number'])}"
        branch = _feature_branch(card) or _branch_from_open(hit) or _ref_name(card.get("branch"))
        existing = next((other for other in cards if other is not card and id(other) not in gone and str(other.get("key") or "").lower() == next_key), None)
        if existing is not None:
            existing.setdefault("alias", key)
            if branch and not _feature_branch(existing):
                existing["branch"] = branch
            gone.add(id(card))
            continue
        card["alias"] = key
        card["key"] = next_key
        card["repo"] = hit["repo"]
        card["number"] = int(hit["number"])
        if branch:
            card["branch"] = branch
        url = hit.get("url") or hit.get("source") or ""
        if url:
            card["url"] = str(url)[:300]
    return [card for card in cards if id(card) not in gone]


def _merge_attached(cards, attached, now):
    by = {}
    order = []
    for card in cards:
        by[str(card.get("key") or "").lower()] = card
        order.append(card)
    for card in attached:
        key = str(card.get("key") or "").lower()
        if key in by:
            dest = by[key]
            if card.get("branch") and not dest.get("branch"):
                dest["branch"] = card["branch"]
            if card.get("alias") and not dest.get("alias"):
                dest["alias"] = card["alias"]
            continue
        if not card.get("last_beat_t"):
            card["last_beat_t"] = int(now * 1000)
        if not card.get("state"):
            card["state"] = "live"
        order.append(card)
        by[key] = card
    return order


def _actor(event, card):
    event = event if isinstance(event, dict) else {}
    credit = event.get("credit")
    seat = credit if isinstance(credit, str) and credit else event.get("from") or (card.get("owner") if isinstance(card, dict) else "") or ""
    login = ""
    for cand in (event.get("actor"), event.get("author"), event.get("merged_by")):
        if isinstance(cand, str) and cand.strip():
            login = cand.strip()
            break
        if isinstance(cand, dict) and isinstance(cand.get("login"), str) and cand.get("login").strip():
            login = cand["login"].strip()
            break
    bc = ""
    bags = [event.get("bc"), event.get("bcId"), event.get("bc_id")]
    actor = event.get("actor")
    if isinstance(actor, dict):
        bags.append(actor.get("bc"))
    for cand in bags:
        if isinstance(cand, str) and cand.lower().startswith("bc-"):
            bc = cand
            break
    return {"seat": str(seat)[:80], "login": str(login)[:80], "bc": str(bc)[:80]}


def _card_transitions(card, beats, by_id, merged, explicit_close, close_id):
    """One row per verb, before the closed-row cap. A merge keeps its own source id."""
    rows = []
    stage = "open" if card.get("kind") == "issue" else "review"
    state = "live"
    was_held = False

    def emit(verb, to_state, to_stage, beat, source=None):
        nonlocal stage, state, was_held
        sid = source or str((beat or {}).get("id") or "")
        if not sid:
            return
        ev = by_id.get(sid) or {}
        t = 0
        if beat and beat.get("t"):
            t = beat["t"] / 1000
        elif ev:
            t = _t(ev)
        if not t:
            return
        title = str(card.get("title") or ev.get("title") or "")[:200]
        rows.append({
            "card": str(card.get("key") or "").lower(),
            "transition": verb,
            "from_state": state,
            "to_state": to_state,
            "from_stage": stage,
            "to_stage": to_stage,
            "actor": _actor(ev, card),
            "t_ct": datetime.fromtimestamp(t, CT).isoformat(timespec="seconds"),
            "source_id": sid[:200],
            "packet": title,
        })
        state, stage = to_state, to_stage

    for b in beats:
        what = b.get("what") or ""
        if what == "opened":
            emit("opened", "live", "review" if card.get("kind") == "pr" else stage, b)
            was_held = False
        elif what == "reopened":
            emit("reopened", "live", "review" if card.get("kind") == "pr" else "open", b)
            was_held = False
        elif what == "parked":
            emit("parked", "parked", stage, b)
        elif what == "held":
            emit("held", "held", stage, b)
            was_held = True
        elif what == "merged":
            if was_held:
                emit("released", "live", stage, b)
                was_held = False
            emit("merged", "closed", "done", b)
        elif what in ("Reviewer FIX", "Reviewer FAIL", "Reviewer HOLD") or what in ("CI failure", "CI timed_out"):
            if stage != "fix":
                emit("stage", "closed" if state == "closed" else "live", "fix", b)
        elif what.startswith("Reviewer PASS") and state != "closed" and stage != "merge":
            emit("stage", state, "merge", b)
        elif was_held:
            emit("released", "live" if state != "closed" else state, stage, b)
            was_held = False
    if explicit_close and not merged and not any(r["transition"] == "closed" for r in rows):
        emit("closed", "closed", "done", None, source=close_id or f"close:{card.get('key')}")
    return rows


def apply_thread_state(card, kind, when=0, event_id=None):
    """One close and reopen write. A reopen clears the close. A close stamps it."""
    name = str(kind or "")
    if name.endswith("_reopen"):
        card["_closed"] = False
        card["_closed_t"] = 0
        card["_stop"] = False
        return "reopen"
    if name in ("issue_close", "pr_close"):
        card["_closed"] = True
        card["_closed_t"] = when
        if event_id is not None:
            card["_close_id"] = str(event_id)
        return "close"
    return ""


def model(extra_events=None, now=None, prompts=None, held=None):
    now = now or time.time()
    evs = _events(extra_events)
    sha_num = {}
    for e in evs:
        if e.get("number") is not None and (e.get("sha") or e.get("head_sha")):
            sha_num[f"{e['repo']}@{str(e.get('sha') or e.get('head_sha'))[:7]}"] = e["number"]
    cards = {}
    for e in evs:                                          # cards from the open events (latest copy wins)
        if e.get("kind") not in ("pr_open", "issue_open"):
            continue
        k = _key(e, sha_num)
        if not k:
            continue
        pk = e.get("packet") if isinstance(e.get("packet"), dict) else {}
        pk = {f: live_packet.clean(v) for f, v in pk.items() if f in live_packet.FIELDS and v}
        title = e.get("title") or re.sub(r"^.*?opened · ", "", str(e.get("label") or ""))
        opener = str(e.get("from") or "")
        owner = card_owner.card_owner(
            e.get("board_owner"), e.get("assignee_seat"), opener,
            cloud=opener.lower() == "cloudagents",
            operator=opener.lower() == "operator",
        )
        cards[k] = {"key": k, "kind": "pr" if e["kind"] == "pr_open" else "issue", "repo": e["repo"],
                    "number": int(e["number"]), "title": live_packet.clean(title)[:120],
                    "url": live_packet.clean(e.get("source") or ""), "owner": owner[:24],
                    "labels": [live_packet.clean(x)[:30] for x in (e.get("labels") or [])][:6],
                    "packet": pk, "packet_file": bool(e.get("packet_file")),
                    "_closed": e.get("pr_state") == "closed", "_closed_t": _t({"t_ct": e.get("closed_at")}) if e.get("closed_at") else 0,
                    "_draft": bool(e.get("draft")), "_beats": [], "_stop": False, "_known": "pr_state" in e}
    for row in ci_inbox.missing_cards(evs, cards):
        cards[row["key"]] = row
    _claim_owners(cards, evs, sha_num)             # mill (trailer, credit, or git name) takes a card forge opened
    _refresh_packets(cards, evs, sha_num)          # a later body or packet comment replaces empty R/A and next owner
    _assign_issue_owners(cards, evs, sha_num)      # issue R or a mapped mention names who does the work
    used_prompts = set()
    prompt_rows = list(prompts or [])
    merged_keys = {_key(e, sha_num) for e in evs if e.get("kind") == "merged"}
    fixed_by = {}                                          # card key -> "#P" when a merged PR says it fixes / supersedes it
    for e in evs:
        if e.get("kind") == "pr_open" and e.get("fixes") and _key(e, sha_num) in merged_keys:
            for n in e["fixes"]:
                fixed_by.setdefault(f"{str(e['repo']).lower()}#{int(n)}", f"#{int(e['number'])}")
    for e in evs:                                          # beats, in time order; a closed card stops collecting
        k = _key(e, sha_num)
        c = cards.get(k) if k else None
        kind = str(e.get("kind") or "")
        reopen = kind.endswith("_reopen")
        if not c or (c["_stop"] and not reopen and kind not in ("pr_comment", "issue_comment", "pr_review", "review_comment")):
            continue                                       # a stopped (closed) card still takes comments and a reopen
        kept = keep_start_after(e.get("start_after"), e.get("from"), c.get("owner"), now)
        if kept:
            c["start_after"] = kept
        apply_thread_state(c, kind, _t(e), e.get("id"))
        if kind == "pr_draft":
            c["_draft_park"] = True
        elif kind == "pr_ready":
            c["_draft_park"] = False
        w = beat_of(e)
        is_comment = e.get("kind") in ("pr_comment", "issue_comment", "pr_review", "review_comment")
        if is_comment and e.get("parked"):                 # Coord rule: a 'Parked:' comment parks the card (no nudges)
            c["_parked_c"] = True
            c["_hold"] = None
            c["_beats"].append({"t": int(_t(e) * 1000), "what": "parked", "url": "", "id": e["id"], "_ev": ""})
            continue
        hold = e.get("hold") if isinstance(e.get("hold"), dict) else None
        if is_comment and hold and str(e.get("from") or "") == str(c.get("owner") or ""):
            c["_parked_c"] = False
            c["_hold"] = {"reason": live_packet.clean(hold.get("reason"))[:live_packet.HOLD_MAX],
                          "until": live_packet.clean(hold.get("until"))[:live_packet.HOLD_MAX],
                          "by": str(e.get("from") or "")[:24], "t": _t(e)}
            c["_beats"].append({"t": int(_t(e) * 1000), "what": "held", "url": "", "id": e["id"], "_ev": ""})
            continue
        if w or is_comment:
            c["_parked_c"] = False                         # a newer beat or a non-'Parked:' comment unparks it
            if c.get("_hold") and str(e.get("from") or "") == str(c.get("owner") or ""):
                c["_hold"] = None
        if not w and kind == "push" and not (c["_closed"] or c.get("_merged_t")):
            seat = event_seat(e)
            owner = str(c.get("owner") or "")
            # A push event on this card. Outside seats have no working pulse, so the push is the beat.
            if seat and (seat == owner.lower() or fleet_from(seat)):
                w = "pushed"
        if not w and kind in ("comment", "pr_comment", "issue_comment", "pr_review"):
            who = str(e.get("from") or "")
            # the owner, or any other fleet seat. a stranger (Others) is not a beat.
            if who == c["owner"] or (fleet_from(who) and not (c["_closed"] or c.get("_merged_t"))):
                if who == c["owner"]:
                    w = "owner: resolved" if e.get("resolved") else "owner comment"
                    if e.get("resolved"):
                        c["_resolved"] = "owner says resolved"
                else:
                    w = "comment"
        if not w and kind in ("comment", "pr_comment", "issue_comment", "pr_review", "review_comment") and not (c["_closed"] or c.get("_merged_t")):
            seat = event_seat(e)
            owner = str(c.get("owner") or "")
            if seat and (seat == owner.lower() or fleet_from(seat)):
                if seat == owner.lower():
                    w = "owner: resolved" if e.get("resolved") else "owner comment"
                    if e.get("resolved"):
                        c["_resolved"] = "owner says resolved"
                else:
                    w = "comment"
        if not w and is_comment and (c["_closed"] or c.get("_merged_t")):
            # a comment on a merged or closed card is a beat: the card stays on the board (24h from the comment)
            w = "comment after merge" if c.get("_merged_t") else "comment after close"
        if w and c.get("_merged_t") and not w.startswith(("retest", "owner", "comment")):
            continue                                       # after the merge only merge-queue.md ticks move the card
        if not w:
            if c["_closed"] and not c.get("_merged_t") and c["_closed_t"] and _t(e) >= c["_closed_t"]:
                c["_stop"] = True
            continue
        if w == "opened" and kind in ("pr_open", "issue_open"):
            prepend_owner_prompt(c, e, prompt_rows, used_prompts)
        b = {"t": int(_t(e) * 1000), "what": w, "url": live_packet.clean(e.get("source") or "")[:160] if w.startswith(("CI", "Reviewer")) else "",
             "id": e["id"], "_ev": _evidence(e, w)}
        sha = re.sub(r"[^0-9a-f]", "", str(e.get("sha") or e.get("head_sha") or "").lower())[:7]
        if w.startswith("Reviewer"):
            b["kind"] = "reviewer verdict"                   # tied to the head SHA it was given at
        if sha and (w.startswith("Reviewer") or w == "pushed"):
            b["sha"] = sha
        c["_beats"].append(b)
        if w == "merged":
            c["_merged_t"] = _t(e)
            mb = e.get("merged_by")
            if isinstance(mb, str) and mb.strip():
                c["merged_by"] = mb.strip()[:80]
    reply_states = issue_reply_states(evs, sha_num)
    out, settled, transitions = [], [], []
    by_id = {}
    for e in evs:
        eid = e.get("id")
        if eid is not None:
            by_id[str(eid)] = e
    for c in cards.values():
        beats = c.pop("_beats")
        merged = any(b["what"] == "merged" for b in beats)
        closed_t = c.pop("_closed_t") or (c.get("_merged_t") or 0)
        last = beats[-1] if beats else None
        # stage from the trail
        stage = "open" if c["kind"] == "issue" else "review"
        for b in beats:
            w = b["what"]
            if w in ("opened", "pushed"):
                stage = "review" if c["kind"] == "pr" else stage
            elif w in ("Reviewer FIX", "Reviewer FAIL", "Reviewer HOLD") or w in ("CI failure", "CI timed_out"):
                stage = "fix"
            elif w.startswith("Reviewer PASS") or (w == "CI success" and stage == "merge"):
                stage = "merge" if stage != "fix" or w.startswith("Reviewer PASS") else stage
            elif w == "merged":
                stage = "retest"
            elif w in ("retest PASS", "retest FAIL"):
                stage = "done"                             # a merge-queue.md PASS / FAIL tick ends the card's retest
        if not c.pop("_known") and not merged and (not last or now - last["t"] / 1000 > 86400):
            continue          # open event from before the collector captured state, quiet a day: state unknown, not shown
        resolved = c.pop("_resolved", None) or (f"fixed by {fixed_by[c['key']]}" if c["key"] in fixed_by else None)
        if resolved:
            stage = "done"                                 # owner says resolved / a later merged PR fixes or supersedes it
        explicit_close = bool(c.pop("_closed"))
        closed = explicit_close or (merged and stage == "done") or bool(resolved)
        if c["kind"] == "issue" and closed:
            stage = "done"
        if merged or explicit_close:
            # A merge, an issue close, or a PR close ends the card. It does not stay live for a retest tick.
            # A failed retest after merge needs a new issue.
            closed = True
            stage = "done"
            closed_t = closed_t or (last["t"] / 1000 if last else now)
        if closed and last and last["what"].startswith(("comment", "owner")):
            closed_t = max(closed_t or 0, last["t"] / 1000)   # a late comment keeps the closed card visible
        display_drop = bool(closed and closed_t and now - closed_t > CLOSED_KEEP_S)
        quiet = bool(last) and now - last["t"] / 1000 > 86400
        pr_quiet = c["kind"] == "pr" and bool(last) and now - last["t"] / 1000 > PR_PARK_S
        parked = (not closed) and (c.pop("_parked_c", False) or c.pop("_draft_park", False) or pr_quiet or (c["kind"] == "issue" and quiet) or any(PARKED.search(x) for x in c["labels"]) or (c.pop("_draft") and (not last or now - last["t"] / 1000 > 7 * 86400)))
        sa = c.get("start_after")
        if isinstance(sa, str) and not closed:
            try:
                when = datetime.fromisoformat(sa).timestamp()
            except ValueError:
                when = 0
            if when > now:
                parked = True
        c.pop("_draft", None); c.pop("_parked_c", None); c.pop("_draft_park", None)
        c.pop("_stop", None); c.pop("_merged_t", None)
        state = "closed" if closed else "parked" if parked else "live"
        pk = dict(c["packet"])
        if not pk.get("evidence"):
            ev = next((b["_ev"] for b in reversed(beats) if b["_ev"]), "")
            if ev:
                pk["evidence"] = ev
        last_t = last["t"] / 1000 if last else 0
        stall = state == "live" and bool(last_t) and now - last_t > STALL_S
        heads = [b["sha"] for b in beats if b["what"] == "pushed" and b.get("sha")]
        head = heads[-1] if heads else None
        crit = next((b for b in reversed(beats) if b.get("kind") == "reviewer verdict"), None)
        cis = [b["what"] for b in beats if b["what"].startswith("CI ")]
        ci_ok = not cis or cis[-1] in ("CI success", "CI skipped", "CI neutral")
        at_head = bool(crit) and head_key(head) != "" and head_key(head) == head_key(crit.get("sha"))
        if head:
            c["head"] = head
        if crit:
            c["reviewer"] = {"verdict": crit["what"].split()[1] if len(crit["what"].split()) > 1 else "", "sha": crit.get("sha"), "t": crit["t"], "at_head": at_head, "stale": not at_head}
        if stage == "retest" and state == "live":
            c["nudge_to"] = "tester"                        # Tester owns the retest: merged cards nudge the lab tester
            c["nudge_via"] = "retest owner"
            pk.setdefault("next owner", "Tester")
        elif not merged and state == "live" and crit and crit["what"].startswith("Reviewer PASS") and at_head and ci_ok:
            stage = "merge"                                # PASS at the current head + green CI: Builder merges
            c["nudge_to"], c["nudge_via"] = "builder", "merge (Reviewer PASS at head)"
            pk["next owner"] = "Builder"
        elif not merged and state == "live" and crit and crit["what"].startswith("Reviewer FIX") and at_head:
            author = str(c.get("owner") or "").strip()
            if author and author not in ("-", "GitHub", "github"):
                pk["next owner"] = author
                c["nudge_to"], c["nudge_via"] = author.lower(), "fix (Reviewer FIX at head)"
        elif not merged and state == "live" and crit and head and not at_head:
            pk["next owner"] = "critic"
            c["nudge_to"], c["nudge_via"] = "critic", "new head"
        elif not merged and re.search(r"tester", str(pk.get("next owner") or ""), re.I):
            c["nudge_to"], c["nudge_via"] = "builder", "unmerged (Tester only retests after merge)"
        hold = c.pop("_hold", None)
        label = live_packet.labels_held(c.get("labels"))
        if hold and hold.get("reason") and not closed and not parked:
            state, stall = "held", False
            c.pop("nudge_to", None); c.pop("nudge_via", None)
            c["hold"] = {"reason": hold["reason"], "until": hold["until"], "by": hold["by"],
                         "at": int((hold["t"] or 0) * 1000)}
        elif label and not closed and not parked:
            state, stall = "held", False
            c.pop("nudge_to", None); c.pop("nudge_via", None)
            c["hold"] = {"reason": live_packet.clean(label)[:live_packet.HOLD_MAX] or "on-hold",
                         "until": "", "by": "github", "at": int((last_t or now) * 1000)}
        if live_packet.repo_no_nudge(c.get("repo")):
            c.pop("nudge_to", None); c.pop("nudge_via", None)
            stall = False
        live_packet.fill_cloud_raci(pk, c.get("owner"))
        missing = [] if brief_exempt(c, pk) else ["PACKET.md"]
        raci_missing = live_packet.raci_gaps(pk, state, c.get("pinned"))
        if resolved:
            c["resolved"] = resolved
        shown = _keep_push(beats, 5)
        if closed:
            c["verb"] = "merged" if merged else "closed"
        c.update(stage=stage, state=state, packet=pk, packet_ok=not missing, missing=missing,
                 raci_missing=raci_missing,
                 beats=[{k: v for k, v in b.items() if not k.startswith("_")} for b in shown],
                 last_beat_t=int(last_t * 1000), stall=stall, closed_t=int(closed_t * 1000) if closed else 0)
        rs = reply_states.get(c.get("key")) if c.get("kind") == "issue" else None
        if rs:
            if rs.get("reply"):
                c["r_reply"] = dict(rs["reply"])
                # #196: the reply resets the stall clock; it does not turn stall off for good.
                c["stall"] = bool(stall) and now - int(rs["reply"].get("t") or 0) / 1000 > STALL_S
            if rs.get("handoff_t"):
                c["comment_handoff_t"] = rs["handoff_t"]
            if rs.get("ask_t") and not rs.get("reply"):
                c["r_ask_t"] = rs["ask_t"]
            if rs.get("issue_ask_t"):
                c["issue_ask_t"] = rs["issue_ask_t"]
            if rs.get("delivered_t"):
                c["delivered_t"] = rs["delivered_t"]
            if rs.get("dist_hold_t") and not closed:
                c["dist_hold_t"] = rs["dist_hold_t"]
        close_id = str(c.pop("_close_id", "") or "")
        transitions.extend(_card_transitions(c, beats, by_id, merged, explicit_close, close_id))
        if display_drop:
            settled.append(c)                              # off the board; /history still gets this final state
        else:
            out.append(c)
    # Open issue and PR cards stay, including ones quiet longer than 14 days.
    # The page cap cuts closed rows only. Live and held stay ahead of closed, then parked.
    rank = {"live": 0, "held": 0, "closed": 1, "parked": 2}
    out.sort(key=lambda c: (rank[c["state"]], STAGES.index(c["stage"]), -c["last_beat_t"]))
    visible, closed_kept = [], 0
    for c in out:
        if c.get("state") == "closed" and closed_kept >= MAX_CARDS:
            settled.append(c)
            continue
        if c.get("state") == "closed":
            closed_kept += 1
        visible.append(c)
    cards = pinned() + visible
    if held:
        cards = _merge_attached(cards, attach_held(held, evs), now)
        _close_held_from_events(cards, evs)
    return {"updated_ct": datetime.fromtimestamp(now, CT).isoformat(timespec="seconds"),
            "stages": list(STAGES), "stats": stats(evs, now, prompt_rows), "cards": cards, "settled": settled,
            "transitions": transitions}


def _close_held_from_events(cards, evs):
    # Held server cards take the latest close or reopen recorded in the feed or its cache.
    held = {str(c.get("key") or "").lower(): c for c in cards
            if isinstance(c, dict) and not c.get("pinned") and c.get("state") != "closed"
            and (c.get("born") == "packet" or str(c.get("key") or "").lower().startswith("packet:"))}
    if not held:
        return
    latest = {}
    for e in evs:
        kind = str(e.get("kind") or "")
        closed = kind in ("merged", "pr_close", "issue_close", "pr_closed", "issue_closed", "closed")
        reopened = kind in ("reopen", "pr_reopen", "issue_reopen", "reopened")
        t = _t(e)
        if kind in ("pr_open", "issue_open") and e.get("pr_state") == "closed" and e.get("closed_at"):
            closed = True
            t = _t({"t_ct": e.get("closed_at")})
        if not closed and not reopened:
            continue
        if e.get("repo") is None or e.get("number") is None:
            continue
        try:
            key = f"{str(e['repo']).lower()}#{int(e['number'])}"
        except (TypeError, ValueError):
            continue
        if key not in held:
            continue
        prev = latest.get(key)
        if prev is None or t > prev[0] or (t == prev[0] and closed):
            latest[key] = (t, closed, kind == "merged" or bool(prev and prev[1] and prev[2] and closed))
    for key, (t, closed, merged) in latest.items():
        if closed:
            c = held[key]
            c.update(state="closed", stage="done", closed_t=int(t * 1000), stall=False,
                     verb="merged" if merged else "closed")
            c.pop("nudge_to", None)
            c.pop("nudge_via", None)


def reconcile(wave, open_now, now=None):
    """Close every non-closed issue, PR, or packet-born card whose item GitHub reports closed or missing."""
    if not open_now or not isinstance(wave, dict) or not isinstance(wave.get("cards"), list):
        return 0
    now = now or time.time()
    n = 0
    for c in wave["cards"]:
        born_packet = c.get("born") == "packet" or str(c.get("key") or "").lower().startswith("packet:") or str(c.get("alias") or "").lower().startswith("packet:")
        if c.get("pinned") or c.get("state") == "closed" or (c.get("kind") not in ("issue", "pr") and not born_packet):
            continue
        key = str(c.get("key") or "")
        if "#" not in key:
            continue
        repo, _, num = key.rpartition("#")
        nums = open_now.get(repo.lower())
        if nums is None:
            continue
        try:
            missing = int(num) not in nums
        except ValueError:
            continue
        if missing:
            c["state"], c["stage"], c["closed_t"], c["stall"] = "closed", "done", int(now * 1000), False
            c.pop("nudge_to", None); c.pop("nudge_via", None)
            n += 1
    return n


def stats(evs, now=None, prompts=None):
    """Board stats strip, from the same feed events (no GitHub calls): last 24 h + open now."""
    now = now or time.time()
    day = lambda e: now - _t(e) <= 86400
    opened, closed, merged, unmerged = {}, {}, {}, {}
    for e in evs:
        k, key = e.get("kind"), (e.get("repo"), e.get("number"))
        if key[1] is None:
            continue
        if k in ("pr_open", "issue_open"):
            opened[key] = e
            if e.get("pr_state") == "closed":
                closed[key] = e
        elif k in ("issue_close", "pr_close"):
            closed[key] = e
        elif k == "merged":
            merged[key] = e; closed[key] = e
        if k == "pr_close":
            if e.get("merged_at") or e.get("merged") is True:
                merged[key] = e
                closed[key] = e
            unmerged[key] = e
    is_pr = lambda key: opened.get(key, {}).get("kind") == "pr_open" or key in merged or key in unmerged
    iss = [k for k in opened if not is_pr(k)]
    prs = [k for k in opened if is_pr(k)]

    def sid(repo, number) -> str:
        """Same repo#number shape as a card key, so a tile click can find the card or the event."""
        try:
            return f"{str(repo).lower()}#{int(number)}"
        except (TypeError, ValueError):
            return f"{repo}#{number}"

    def window_ids(rows):
        ids = [sid(repo, number) for (repo, number), e in rows if day(e)]
        return len(ids), ids

    issues_opened_n, issues_opened_ids = window_ids((k, opened[k]) for k in iss)
    issues_closed_n, issues_closed_ids = window_ids((k, e) for k, e in closed.items() if not is_pr(k))
    prs_opened_n, prs_opened_ids = window_ids((k, opened[k]) for k in prs)
    prs_merged_n, prs_merged_ids = window_ids(merged.items())
    prs_unmerged_n, prs_unmerged_ids = window_ids((k, e) for k, e in unmerged.items() if k not in merged)
    open_issues = [k for k in iss if k not in closed and "pr_state" in opened[k]]
    open_prs = [k for k in prs if k not in closed and "pr_state" in opened[k]]
    out = {"issues_opened_24h": issues_opened_n, "issues_opened_24h_ids": issues_opened_ids,
           "issues_closed_24h": issues_closed_n, "issues_closed_24h_ids": issues_closed_ids,
           "prs_opened_24h": prs_opened_n, "prs_opened_24h_ids": prs_opened_ids,
           "prs_merged_24h": prs_merged_n, "prs_merged_24h_ids": prs_merged_ids,
           "prs_closed_unmerged_24h": prs_unmerged_n, "prs_closed_unmerged_24h_ids": prs_unmerged_ids,
           "issues_open": len(open_issues), "prs_open": len(open_prs),
           "open_total_ids": [sid(repo, number) for repo, number in open_issues + open_prs]}
    out["open_total"] = out["issues_open"] + out["prs_open"]
    prompt_rows = owner_prompt_rows(evs, now, prompts)
    out["owner_prompts_24h"] = len(prompt_rows)
    out["owner_prompts_24h_ids"] = [activity_id(e) for e in prompt_rows]
    out["owner_prompts_24h_bytes"] = sum(archived_bytes(e) for e in prompt_rows)
    return out


OWNER_NAME = re.compile(r"[A-Za-z0-9 ._:@#+/-]{1,40}")


def _owner_token(text):
    line = ""
    if text:
        parts = str(text).splitlines()
        line = parts[0].strip() if parts else ""
    return line if line and OWNER_NAME.fullmatch(line) else ""


def owner_name():
    """Configured owner. LIVE_OWNER, then LIVE_OWNER_FILE, then the name: line under ## Owner."""
    env = _owner_token(os.environ.get("LIVE_OWNER", ""))
    if env:
        return env
    named = os.environ.get("LIVE_OWNER_FILE", "").strip()
    if named:
        try:
            got = _owner_token(Path(named).read_text(encoding="utf-8"))
        except OSError:
            got = ""
        if got:
            return got
    raw = os.environ.get("HOUSE", "").strip()
    path = None
    if raw:
        candidate = Path(raw).expanduser()
        if candidate.is_file():
            path = candidate
    if path is None:
        for candidate in (HOUSE / "HOUSE.md", Path("house") / "HOUSE.md"):
            if candidate.is_file():
                path = candidate
                break
    if path is None:
        return ""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return ""
    section = ""
    for part in re.split(r"(?m)^##\s+", text):
        if part.startswith("Owner"):
            section = part
            break
    found = re.search(r"(?m)^name:\s*(\S.*?)\s*$", section)
    return found.group(1).strip() if found else ""


def activity_id(e):
    eid = str(e.get("id") or "")
    if eid.startswith("act:"):
        return eid[4:]
    return eid


def archived_bytes(e):
    """Byte size of the archived JSON line. An integer bytes field is that size already."""
    if isinstance(e.get("bytes"), int):
        return e["bytes"]
    raw = json.dumps(e, ensure_ascii=False, separators=(",", ":")) + "\n"
    return len(raw.encode("utf-8"))


def owner_prompt_rows(evs, now, prompts=None):
    owner = owner_name().casefold()
    if not owner:
        return []
    rows = []
    seen = set()
    for e in list(prompts or []) + list(evs):
        if str(e.get("kind") or "") not in ("prompt", "seat_prompt"):
            continue
        eid = activity_id(e)
        if eid in seen:
            continue
        seen.add(eid)
        if str(e.get("from") or "").casefold() != owner:
            continue
        if now - _t(e) > 86400:
            continue
        rows.append(e)
    rows.sort(key=lambda e: (_t(e), activity_id(e)))
    return rows


def stall_lines(m, now=None):
    """One fleet/inbox/coord.jsonl line per stalled live card (keyed by its last beat, so once per stall)."""
    lines = []
    for c in m["cards"]:
        if not c.get("stall") or not c.get("beats"):
            continue
        b = c["beats"][-1]
        lines.append({"id": f"stall60:{c['key']}:{b['id']}", "t_ct": datetime.fromtimestamp(now or time.time(), CT).isoformat(timespec="seconds"),
                      "seat": "coord", "type": "stall", "repo": c["repo"], "number": c["number"], "title": c["title"][:120],
                      "url": c["url"][:300], "reason": f"no beat for 60 min ({c['stage']})"})
    if not lines:
        return 0
    INBOX.mkdir(parents=True, exist_ok=True)
    p = INBOX / "coord.jsonl"
    known = set()
    if p.is_file():
        for raw in p.read_text(encoding="utf-8").splitlines():
            try:
                known.add(json.loads(raw).get("id"))
            except ValueError:
                pass
    fresh = [l for l in lines if l["id"] not in known]
    if fresh:
        with p.open("a", encoding="utf-8") as fh:
            for l in fresh:
                fh.write(json.dumps(l, ensure_ascii=False) + "\n")
    return len(fresh)


def write_md(m, now=None, force=False):
    """house/BOARD.md from the same model, at most once a minute."""
    now = now or time.time()
    if not force and now - _last_md[0] < MD_EVERY_S:
        return False
    _last_md[0] = now
    L = ["<!-- GENERATED by live-mesh feed/live_board.py from the live feed model (cards / packets / beats);",
         "     do not hand-edit; pinned items come from watchers/board-static.md. -->", "",
         "# \U0001F30A BOARD (live)", "", f"**Updated: {datetime.fromtimestamp(now, CT).strftime('%a %b %-d, %Y %-I:%M %p')} CT** · "
         "cards = GitHub issues / PRs · stage open > review > fix > merge > retest > done", ""]
    pins = [c for c in m["cards"] if c.get("pinned")]
    if pins:
        L += ["## Pinned", ""] + [f"- **{c['title']}** ({c['section']}, {c['owner']})" for c in pins] + [""]
    for st in STAGES:
        cs = [c for c in m["cards"] if not c.get("pinned") and c["stage"] == st and c["state"] != "closed"]
        if not cs:
            continue
        L += [f"## {st.capitalize()} ({len(cs)})", ""]
        for c in cs:
            flags = []
            if c["state"] == "parked":
                flags.append("parked")
            if c["stall"]:
                flags.append("STALL 60m+")
            if not c["packet_ok"]:
                flags.append("no packet")
            last = c["beats"][-1] if c["beats"] else None
            L.append(f"- [{c['repo'].split('/')[-1]} #{c['number']}]({c['url']}) {c['title']} · owner {c['owner']}"
                     + (f" · last beat {last['what']} {_ct(last['t'] / 1000)}" if last else "")
                     + (f" · next {c['packet'].get('next owner')}" if c['packet'].get('next owner') else "")
                     + (f" · start after {c['start_after']}" if c.get("start_after") else "")
                     + (" · **" + ", ".join(flags) + "**" if flags else ""))
        L.append("")
    closed = [c for c in m["cards"] if c["state"] == "closed"]
    if closed:
        L += ["## Closed (last 24 hours)", ""] + [f"- {c['repo'].split('/')[-1]} #{c['number']} {c['title']}" for c in closed] + [""]
    try:
        MD.parent.mkdir(parents=True, exist_ok=True)
        tmp = MD.with_suffix(f".md.{os.getpid()}.tmp")
        tmp.write_text("\n".join(L), encoding="utf-8")
        os.replace(tmp, MD)
        return True
    except OSError:
        return False


def held_from_disk():
    """Packet cards the server already wrote, so a collector pass can attach them."""
    raw = os.environ.get("LIVE_HELD_CARDS", "").strip()
    path = Path(raw) if raw else RUN / "live" / "cards.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    cards = data.get("cards") if isinstance(data, dict) else data
    if not isinstance(cards, list):
        return None
    held = []
    for card in cards:
        if not isinstance(card, dict) or str(card.get("state") or "").lower() == "closed":
            continue
        key = str(card.get("key") or "").lower()
        if key.startswith("packet:") or card.get("born") == "packet":
            held.append(card)
    return held or None


def run(extra_events=None, write=True, prompts=None, held=None):
    """One feed pass: model for the page header, coord stall lines, BOARD.md (debounced). Never raises."""
    try:
        if held is None:
            held = held_from_disk()
        m = model(extra_events, prompts=prompts, held=held)
        if write and os.environ.get("LIVE_BOARD_LOCAL") == "1":   # retired: the server holds cards + nudges
            stall_lines(m)
            write_md(m)
        return m
    except Exception as ex:  # the feed must keep writing
        print(f"[board] cards: step failed ({type(ex).__name__}: {ex})", flush=True)
        return None
