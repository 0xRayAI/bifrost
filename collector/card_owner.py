"""Card owner is a seat. A person never owns the card."""
import json
import os
import re
from pathlib import Path

import live_packet

# Every RACI seat, plus the builder default, arch1, and the operator role name.
# One roster source: a seat added to live_packet.RACI_SEATS is a card owner too (bifrost#227).
SEATS = live_packet.RACI_SEATS | frozenset({"builder", "builder-cloud", "arch1", "operator"})
BOARD_OWNER_RE = re.compile(r"(?im)^[ \t]*Board-Owner:[ \t]*([A-Za-z][A-Za-z0-9_-]{0,31})[ \t]*$")


def board_owner_line(body):
    """The seat named by a Board-Owner line. Empty when the body has none."""
    match = BOARD_OWNER_RE.search(str(body or ""))
    return match.group(1).lower() if match else ""


def card_owner(board_owner, assignee, opener, *, cloud=False, operator=False, operator_seat="operator"):
    """Board-Owner line, else a seat assignee, else the operator for a cloud or operator opener, else the opener when that name is a seat, else builder-cloud."""
    named = str(board_owner or "").strip().lower()
    if named in SEATS:
        return named
    who = str(assignee or "").strip().lower()
    if who in SEATS:
        return who
    if cloud or operator:
        op = str(operator_seat or "operator").strip().lower()
        if op in SEATS:
            return op
    raw = str(opener or "").strip()
    if raw.lower() in SEATS:
        return raw
    return "builder-cloud"


HERE = Path(__file__).resolve().parent
_MAP_CACHE = {}


def _read_json(path):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _env_object(name):
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return {}
    try:
        data = json.loads(raw) if raw.startswith("{") else _read_json(raw) if name == "LIVE_NODE_MAP" else {}
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}


def _handle(value):
    return str(value or "").strip().lstrip("@").casefold().removesuffix("[bot]")


def mention_map(roles=None):
    """GitHub handle -> roster seat, from the routing roster, fleet nodes, SEAT_BOTS and LIVE_NODE_MAP."""
    files = (HERE / "fleet-roster.json", HERE / "routing" / "inbox-roles.json", HERE / "fleet-nodes.json")
    stamps = []
    for f in files:
        try:
            stamps.append(f.stat().st_mtime_ns)
        except OSError:
            stamps.append(None)
    live = (os.environ.get("LIVE_NODE_MAP") or "").strip()
    if live and not live.startswith("{"):
        try:
            stamps.append(Path(live).stat().st_mtime_ns)
        except OSError:
            stamps.append(None)
    key = (tuple(stamps), live, os.environ.get("SEAT_BOTS") or "")
    if roles is None and key in _MAP_CACHE:
        return _MAP_CACHE[key]
    roster = {str(s).lower() for s in (_read_json(files[0]).get("seats") or []) if isinstance(s, str)}
    table = roles if isinstance(roles, dict) else _read_json(files[1])
    out = {}

    def add(login, seat, override=False):
        handle = _handle(login)
        target = str(seat or "").strip().lower()
        if not handle or handle.startswith("git:"):
            return
        if target in roster:
            if override or handle not in out:
                out[handle] = target
        elif override:
            out.pop(handle, None)

    for seat, entry in (table.get("routing") or {}).items():
        if isinstance(entry, dict) and isinstance(entry.get("login"), str):
            add(entry["login"], seat)
    for login, seat in _read_json(files[2]).items():
        if isinstance(seat, str):
            add(login, seat)
    for seat, value in _env_object("SEAT_BOTS").items():
        for login in [value] if isinstance(value, str) else value if isinstance(value, list) else []:
            if isinstance(login, str):
                add(login, seat)
    for login, seat in _env_object("LIVE_NODE_MAP").items():
        if isinstance(seat, str) and seat:
            add(login, seat, override=True)
    if roles is None:
        _MAP_CACHE.clear()
        _MAP_CACHE[key] = out
    return out


def mentioned_seats(event, roles=None):
    """Roster seats named by the collected @handles. Arch1 is reached only by its explicit bot login."""
    mapping = mention_map(roles)
    roster = None
    out = []
    for raw in event.get("mentions") or []:
        if not isinstance(raw, str):
            continue
        handle = _handle(raw)
        seat = mapping.get(handle)
        if not seat and handle and handle != "arch1":
            if roster is None:
                roster = {str(s).lower() for s in (_read_json(HERE / "fleet-roster.json").get("seats") or []) if isinstance(s, str)}
            if handle in roster:
                seat = handle
        if seat and seat not in out:
            out.append(seat)
    return out


def responsible_seat(packet, roles=None):
    """The roster seat named by R in a packet. Queued and unknown names are not seats."""
    if not isinstance(packet, dict):
        return ""
    raw = str(live_packet.raci_roles(packet.get("raci")).get("R") or "").strip()
    if not raw:
        return ""
    handle = _handle(raw.rstrip(",;."))
    mapping = mention_map(roles)
    if handle in mapping:
        return mapping[handle]
    roster = {str(s).lower() for s in (_read_json(HERE / "fleet-roster.json").get("seats") or []) if isinstance(s, str)}
    if handle in roster:
        return handle
    table = roles if isinstance(roles, dict) else _read_json(HERE / "routing" / "inbox-roles.json")
    for seat, entry in (table.get("routing") or {}).items():
        if not isinstance(entry, dict):
            continue
        if any(_handle(a) == handle for a in entry.get("aliases") or []) and seat in roster:
            return seat
        rule = (table.get("seats") or {}).get(handle)
        if isinstance(rule, dict) and not rule.get("off") and rule.get("seat") in roster:
            return rule["seat"]
    return ""
