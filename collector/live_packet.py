"""Packet fields from an issue / PR body, captured in the existing feed pass (the body itself is never stored).
Holds: a Held: comment, or a GitHub label in GITHUB_HOLD_LABEL (default on-hold).
A PASS receipt with Dist HOLD only takes the card out of wave work (dist_hold_t); the card stays open.
NO_NUDGE_REPOS (unset means none) stay on the board and are never nudged.

A packet is goal, constraints, path, acceptance, evidence, next owner, escalate, and raci.
raci names who does the work (R) and who answers (A): `R=<name> A=<name>`, or one line each for R, A, C, and I.
Three forms:
  ## Packet                         ### Scope / ### Acceptance / ### Next owner
  - Goal: ...                       (Scope fills goal; ### stays inside the packet)
  single line: Packet: goal: ... | acceptance: ... | next owner: ...
                                    (';' also separates fields)
Every field: emails -> [email], links whose host is not GitHub, Railway or example.com are stripped, <= 200 chars."""
import os
import re
from urllib.parse import urlparse

FIELDS = ("goal", "constraints", "path", "acceptance", "evidence", "next owner", "escalate", "raci")
ALIAS = {"next": "next owner", "next_owner": "next owner", "owner": "next owner", "constraint": "constraints",
         "accept": "acceptance", "done when": "acceptance", "escalation": "escalate", "scope": "goal"}
_LETTER = re.compile(r"^\s*(?:[-*]\s*)?(?:\*\*)?([RACI])(?:\*\*)?\s*:\s*(.+)$", re.I)
_ROLE = re.compile(r"(?:^|[\s,;·])([RACI])\s*[=:]\s*(\S+)", re.I)
MAX = 200
EMAIL = re.compile(r"[\w.+-]+@[\w-]+(\.[\w-]+)+")
URL = re.compile(r"https?://[^\s)>\]]+")
MDLINK = re.compile(r"\[([^\]]*)\]\((https?://[^)\s]+)\)")
OK_HOSTS = ("github.com", "railway.app", "railway.com", "example.com")


def _host_ok(u):
    h = (urlparse(u).hostname or "").lower()
    return any(h == d or h.endswith("." + d) for d in OK_HOSTS)


def clean(s):
    s = MDLINK.sub(lambda m: m.group(0) if _host_ok(m.group(2)) else m.group(1), str(s or ""))
    s = URL.sub(lambda m: m.group(0) if _host_ok(m.group(0)) else "", s)
    s = EMAIL.sub("[email]", s)
    s = " ".join(s.replace("**", "").replace("`", "").split())
    return s[:MAX].rstrip()


_HELD_LINE = re.compile(r"^\s*held:\s*(.+?)\s*$", re.I)
_UNTIL_LINE = re.compile(r"^\s*until:\s*(.+?)\s*$", re.I)
HOLD_MAX = 80


def parse_hold(body):
    """Held: comment -> {reason, until}. The body is not returned. None when the first line is not Held:."""
    lines = [ln.strip() for ln in str(body or "").replace("\r\n", "\n").splitlines() if ln.strip()]
    if not lines:
        return None
    m = _HELD_LINE.match(lines[0])
    if not m:
        return None
    raw, until = m.group(1).strip(), ""
    if "|" in raw:
        left, right = raw.split("|", 1)
        raw = left.strip()
        um = re.match(r"until:\s*(.+)$", right.strip(), re.I)
        until = (um.group(1) if um else right).strip()
    for ln in lines[1:6]:
        um = _UNTIL_LINE.match(ln)
        if um and not until:
            until = um.group(1).strip()
    if not until:
        um = re.match(r"until\s+(.+)$", raw, re.I)
        if um:
            until = um.group(1).strip()
    reason = clean(raw)[:HOLD_MAX]
    until = clean(until)[:HOLD_MAX]
    if not reason:
        return None
    return {"reason": reason, "until": until}


def _csv_env(name, default):
    """Unset uses default. A set value is comma-separated; a blank value is an empty list."""
    raw = os.environ.get(name)
    if raw is None:
        return list(default)
    return [part.strip() for part in str(raw).split(",") if part.strip()]


def github_hold_labels():
    """GitHub label names that hold a card. Unset means on-hold."""
    return _csv_env("GITHUB_HOLD_LABEL", ["on-hold"])


def labels_held(labels):
    """Matching label text, or None. The comparison is exact and case-insensitive."""
    wanted = {name.casefold() for name in github_hold_labels()}
    if not wanted:
        return None
    for label in labels or []:
        text = str(label or "").strip()
        if text.casefold() in wanted:
            return text
    return None


def no_nudge_patterns():
    """Repo globs that stay on the board and are never nudged. Unset means none."""
    return _csv_env("NO_NUDGE_REPOS", [])


def repo_no_nudge(repo, patterns=None):
    """True when repo matches owner/name or owner/* . Comparison is case-insensitive."""
    text = str(repo or "").strip()
    if not text:
        return False
    low = text.casefold()
    for pattern in no_nudge_patterns() if patterns is None else patterns:
        pat = str(pattern or "").strip()
        if not pat:
            continue
        if pat.endswith("/*"):
            owner = pat[:-2].casefold()
            if owner and (low == owner or low.startswith(owner + "/")):
                return True
        elif low == pat.casefold():
            return True
    return False


def raci_roles(value):
    """Names after R=, A=, C=, or I= in a raci line."""
    found = {}
    for match in _ROLE.finditer(str(value or "")):
        found[match.group(1).upper()] = match.group(2)
    return found


CLOUD_OWNERS = frozenset({"builder", "builder-cloud", "cloud"})
RACI_SEATS = frozenset({"mill", "near", "critic", "forge", "herald", "nibbler", "magnet", "blinky",
                       "voice", "lookout", "rivet", "dynamo", "x-growth",
                       "sound", "video", "doodle", "bity"})
ENG_SEAT = "forge"


def next_owner_seat(value):
    """The first word of a next-owner line, when it names a seat. arch1 routes to forge."""
    raw = str(value or "").strip().lower()
    if not raw:
        return ""
    word = re.sub(r"[^a-z0-9_-]", "", raw.split()[0])
    if word == "arch1":
        return ENG_SEAT
    return word if word in RACI_SEATS else ""


def fill_cloud_raci(packet, owner):
    """A cloud-owned card takes R from the packet next owner and A from forge."""
    if not isinstance(packet, dict):
        return packet
    who = str(owner or "").strip().lower()
    if who not in CLOUD_OWNERS:
        return packet
    seat = next_owner_seat(packet.get("next owner") or packet.get("next_owner"))
    if not seat:
        return packet
    roles = raci_roles(packet.get("raci"))
    if not roles.get("R"):
        roles["R"] = seat
    if not roles.get("A"):
        roles["A"] = ENG_SEAT
    joined = _join_raci(roles)
    if joined:
        packet["raci"] = joined
    return packet


def raci_gaps(packet, state="live", pinned=False):
    """R and A still missing. Closed and pinned cards stay quiet."""
    if pinned or state == "closed":
        return []
    roles = raci_roles((packet or {}).get("raci") if isinstance(packet, dict) else "")
    return [key for key in ("R", "A") if not roles.get(key)]


def _join_raci(roles):
    parts = [f"{key}={roles[key]}" for key in ("R", "A", "C", "I") if roles.get(key)]
    return clean(" ".join(parts))


def _key(k):
    k = re.sub(r"[*_`]", "", k).strip().lower()
    k = ALIAS.get(k, k)
    return k if k in FIELDS else None


def _packet_block(text):
    """The packet section through the next heading at the same or higher level. ### stays inside."""
    found = re.search(r"^(#{1,6})\s*packet\s*$", text, re.I | re.M)
    if not found:
        return ""
    level = len(found.group(1))
    rest = text[found.end():]
    end = re.search(rf"(?m)^#{{1,{level}}}\s+\S", rest)
    return rest[:end.start()] if end else rest


def _flush_field(out, name, lines):
    if not name:
        return
    value = clean(" ".join(lines))
    if value:
        out.setdefault(name, value)


def carries(body):
    """True when the text is a packet, names PACKET.md, or has a packet heading or Packet: line.

    A parsed field block counts. So does a branch file named in the body. The collector
    still stores only the sanitized fields, never the body.
    """
    text = str(body or "")
    if not text.strip():
        return False
    if _parse_packet(text):
        return True
    if re.search(r"(?i)\bPACKET\.md\b", text):
        return True
    if re.search(r"(?im)^#{1,6}\s*packet\s*$", text):
        return True
    if re.search(r"(?im)^\s*\**packet\**\s*:", text):
        return True
    return False


def _parse_packet(body):
    """Fields inside a Packet section or a Packet: line."""
    if not body:
        return {}
    text = str(body).replace("\r\n", "\n")
    out = {}
    block = _packet_block(text)
    if block:
        current, buf, letters = None, [], {}
        for line in block.splitlines():
            heading = re.match(r"^\s*(#{1,6})\s+(.+?)\s*$", line)
            if heading:
                _flush_field(out, current, buf)
                current, buf = _key(re.sub(r":\s*$", "", heading.group(2).strip())), []
                continue
            letter = _LETTER.match(line)
            if letter and letter.group(2).strip():
                _flush_field(out, current, buf)
                current, buf = None, []
                letters[letter.group(1).upper()] = letter.group(2).strip()
                continue
            lm = re.match(r"^\s*(?:[-*]\s*)?(?:\*\*)?([A-Za-z _]{3,20}?)(?:\*\*)?\s*:\s*(.+)$", line)
            if lm and _key(lm.group(1)) and lm.group(2).strip():
                _flush_field(out, current, buf)
                current, buf = None, []
                out.setdefault(_key(lm.group(1)), clean(lm.group(2)))
                continue
            if current is not None:
                buf.append(line)
        _flush_field(out, current, buf)
        if letters:
            roles = raci_roles(out.get("raci"))
            for key, raw in letters.items():
                value = clean(raw)
                if value:
                    roles[key] = value
            joined = _join_raci(roles)
            if joined:
                out["raci"] = joined
    if not out:
        sm = re.search(r"^\s*\**packet\**\s*:\s*(.+)$", text, re.I | re.M)
        if sm:
            for part in re.split(r"\s[|;]\s|\s*[|;]\s*(?=[A-Za-z _]{3,20}:)", sm.group(1)):
                pm = re.match(r"\s*([A-Za-z _]{3,20}?)\s*[:=]\s*(.+)$", part)
                if pm and _key(pm.group(1)) and pm.group(2).strip():
                    out.setdefault(_key(pm.group(1)), clean(pm.group(2)))
    return {k: v for k, v in out.items() if v}


_STANDALONE_RACI = re.compile(
    r"^[ \t]*(?:[-*][ \t]+)?(?:\*\*|__|`)?raci(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(.+?)[ \t]*$",
    re.I,
)


def standalone_raci(body):
    """A raci: line outside a Packet section. Quoted lines and fenced examples are not assignments."""
    fence = ""
    for line in str(body or "").replace("\r\n", "\n").splitlines():
        stripped = line.strip()
        marker = re.match(r"^(```|~~~)", stripped)
        if marker:
            if not fence:
                fence = marker.group(1)
            elif marker.group(1) == fence:
                fence = ""
            continue
        if fence:
            continue
        match = _STANDALONE_RACI.match(line)
        if match:
            value = clean(match.group(1))
            if raci_roles(value):
                return value
    return ""


def parse(body):
    """-> {field: text} for the fields present (cleaned), or {} when the body has no packet or raci line."""
    out = _parse_packet(body)
    if body and not out.get("raci"):
        value = standalone_raci(body)
        if value:
            out["raci"] = value
    return out


# #193: only a real "## Packet" block in an issue comment can change the card's packet.
_COMMENT_HEADING = re.compile(r"^ {0,3}##[ \t]+Packet[ \t]*$", re.I)
_FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})(.*)$')
_FIELD_LINE = re.compile(r"^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?([A-Za-z _]{3,20}?)(?:\*\*)?[ \t]*:[ \t]*(.+)$")
_ANY_FIELD = re.compile(r"^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?[A-Za-z][A-Za-z _/-]{0,30}(?:\*\*)?[ \t]*:")
_SIGNATURE = re.compile(r"^\s*(?:—|–|--|-)\s*\**(?:0xRay\s+)?([A-Za-z][A-Za-z0-9-]*)\**\s*[^\w\s]*\s*$", re.I)
_SEAT_TRAILER = re.compile(r"^\s*Seat:\s*([A-Za-z0-9-]{2,16})\s*$", re.I)


def _visible_comment_lines(body):
    """Lines outside fenced code and HTML comments. None marks a fenced region."""
    text = re.sub(r"<!--.*?(?:-->|\Z)", "", str(body or "").replace("\r\n", "\n").replace("\r", "\n"), flags=re.S)
    fence = ""
    out = []
    for line in text.split("\n"):
        m = _FENCE.match(line)
        if fence:
            if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence) and not m.group(2).strip():
                fence = ""
            out.append(None)
            continue
        if m:
            fence = m.group(1)
            out.append(None)
            continue
        out.append(line)
    return out


def parse_comment_packet(body):
    """Fields of real, unquoted, unfenced '## Packet' blocks. Prose, 'Packet:' lines and standalone raci are ignored."""
    lines = _visible_comment_lines(body)
    out = {}
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        if line is None or not _COMMENT_HEADING.match(line):
            continue
        block = []
        subsection = False
        while i < len(lines):
            cur = lines[i]
            if cur is None:
                break
            s = cur.strip()
            heading = re.match(r"^ {0,3}(#{1,6})(?:\s+(.*?))?\s*$", cur)
            if heading:
                if len(heading.group(1)) <= 2:
                    break
                name = _key(re.sub(r":\s*$", "", heading.group(2) or ""))
                if not name:
                    break
                block.append(cur)
                subsection = True
                i += 1
                continue
            if re.match(r"^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$", cur):
                break
            if not s:
                i += 1
                continue
            if cur.startswith(("    ", "\t")) or s.startswith(">"):
                break
            field = _FIELD_LINE.match(cur)
            if (field and _key(field.group(1))) or _LETTER.match(cur):
                block.append(cur)
                subsection = False
            elif _ANY_FIELD.match(cur):
                pass   # another packet field that the card does not store
            elif subsection:
                block.append(cur)
            else:
                break   # prose after the fields ends the block
            i += 1
        if block:
            out.update(_parse_packet("## Packet\n" + "\n".join(block)))
    return out


def comment_signature(body):
    """The seat named by a final signature line ('— 0xRay Voice') or a 'Seat:' trailer. Only an owner's comment uses it."""
    lines = [ln for ln in _visible_comment_lines(body) if ln is not None and ln.strip()]
    if not lines:
        return ""
    last = lines[-1].replace(chr(96), "")
    m = _SEAT_TRAILER.match(last) or _SIGNATURE.match(last)
    return m.group(1).strip().lower() if m else ""


_INTERIM_RE = re.compile(
    r"^(?:(?:@?[\w-]+)[,:]?\s+)?(?:ack(?:nowledged)?\b|on it\b|working on\b|i(?:'m| am) working\b|"
    r"looking into\b|starting\b|started\b|in progress\b|wip\b|will (?:post|send|share|write|deliver)\b|"
    r"i(?:'ll| will) (?:post|send|share|write|deliver)\b|not (?:yet )?(?:done|delivered|posted|ready)\b|blocked\b)",
    re.I)
_DELIVERED_WORD = re.compile(r"\b(?:delivered|posted|shared|published|answered|provided)\b", re.I)
_NO_WORK_OWED = re.compile(
    r"\bno\s+(?:(?:further|more|additional)\s+)?(?:eng(?:ineering)?|code|repo(?:sitory)?)\s+(?:changes?|edits?|work|fixes?)\b"
    r"|\bno\s+(?:further|more)\s+(?:work|action|changes?)\s+(?:is\s+)?(?:owed|needed|required)\b", re.I)
_ACCEPTANCE_MET = re.compile(r"\bacceptance\s+(?:is\s+|was\s+)?(?:already\s+)?(?:met|satisfied|complete|completed)\b", re.I)
_NOT_DELIVERED = re.compile(
    r"\b(?:not|never|isn't|wasn't|hasn't\s+been|haven't|will be|to be|needs? to be|should be|if|unless|once)\s+(?:(?:yet|already|been|fully)\s+)*"
    r"(?:delivered|posted|shared|published|answered|provided)\b|\bacceptance\s+(?:is\s+)?not\s+met\b", re.I)


# #202: distribution-gate receipts. Only flags are stored, never the comment body.
_DIST_HOLD = re.compile(r"\bdist(?:ribution)?[ _-]?hold\b", re.I)
_DIST_GO = re.compile(r"\bdist(?:ribution)?[ _-]?go\b", re.I)
_DIST_PREFIX_NEG = re.compile(
    r"(?:\b(?:not|no|never|without|if|unless|until|whether|was|were|previous|previously|earlier|former)"
    r"\s+(?:(?:a|an|on|in|under|the|yet|still)\s+)*)$", re.I)
_DIST_LIFTED = re.compile(
    r"^\s*(?:(?:is|was|has been|now)\s+)*(?:lifted|cleared|released|removed|ended|over|false|no longer)\b", re.I)
_RECEIPT_FAIL = re.compile(
    r"\b(?:FAIL(?:ED|S)?|FIX)\b|\b(?i:changes requested|not\s+(?:yet\s+)?pass(?:ed)?|no\s+pass)\b")
_RECEIPT_PASS = re.compile(r"\bPASS(?:ED)?\b")
_RECEIPT_WORD = re.compile(r"\b(?:receipt|review|verdict|round\s*\d+|strict|wear(?:-test)?|hotpack)\b", re.I)
_REMAINING_WORK = re.compile(
    r"\bPASS(?:ED)?\s+with\s+(?:[1-9]\d*|new|some|several)\b"
    r"|\b(?i:(?:engineering|code|work|testing|fixes?)\s+(?:still\s+)?(?:remains?|remaining|owed|pending))\b"
    r"|\bPASS(?:ED)?\s+(?i:pending|expected|required|needed)\b|\b(?i:will|should|must|expect(?:ed)? to)\s+PASS\b")


def _dist_matches(pattern, text):
    """(affirmed, lifted) for a distribution marker in a sentence."""
    affirmed = lifted = False
    for sentence in re.split(r"(?<=[.!?;])\s+|\n", text):
        for m in pattern.finditer(sentence):
            before = sentence[:m.start()]
            after = sentence[m.end():]
            if _DIST_LIFTED.search(after):
                lifted = True
                continue
            if _DIST_PREFIX_NEG.search(before):
                continue
            if sentence.rstrip().endswith("?"):
                continue
            affirmed = True
    return affirmed, lifted


def distribution_metadata(visible):
    """Flags from the receipt summary. Quoted, fenced and tabular text never declares a distribution gate."""
    lines = [ln for ln in str(visible or "").splitlines() if not ln.lstrip().startswith("|")]
    text = "\n".join(lines).replace("**", "").replace("__", "").replace(chr(96), "").strip()
    if not text:
        return {}
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", text) if p.strip()]
    summary = paragraphs[0] if paragraphs else ""
    if len(paragraphs) > 1 and summary.startswith("#") and "\n" not in summary:
        summary += "\n" + paragraphs[1]
    # A later standalone gate line is also a declaration.
    extra = []
    for ln in lines:
        s = ln.strip().replace("**", "").replace("__", "").replace(chr(96), "")
        s = re.sub(r"^[-*]\s+", "", s)
        if re.fullmatch(r"(?:(?:verdict|distribution|dist(?:ribution)?\s+gate)\s*:\s*)?"
                        r"(?:PASS(?:ED)?|FAIL(?:ED)?|FIX|dist(?:ribution)?[ _-]?(?:hold|go))"
                        r"(?:\s+stands)?[.!]?", s, re.I):
            extra.append(s)
        elif re.match(r"^(?:[-*]\s*)?verdict\s*:", ln.strip().replace("**", ""), re.I):
            extra.append(s)
    summary = "\n".join([summary] + [x for x in dict.fromkeys(extra) if x not in summary])

    out = {}
    hold, lifted = _dist_matches(_DIST_HOLD, summary)
    fail_text = re.sub(r"\b(?:0|no|zero)\s+(?:FAIL(?:ED|S)?|FIX(?:ES)?)\b", " ", summary, flags=re.I)
    failed = bool(_RECEIPT_FAIL.search(fail_text))
    passed = bool(_RECEIPT_PASS.search(summary)) and not failed and not _REMAINING_WORK.search(summary)
    receipt = bool(_RECEIPT_WORD.search(summary)) or bool(re.match(
        r"^\s*(?:#+\s*)?(?:PASS(?:ED)?|FAIL(?:ED)?|FIX)\b", summary))

    if receipt and (failed or _REMAINING_WORK.search(summary)):
        out["verdict"] = "fail"
    elif receipt and passed:
        out["verdict"] = "pass"

    standalone_hold = bool(re.match(r"^\s*(?:[-*]\s*)?dist(?:ribution)?[ _-]?hold\b", summary, re.I))
    if hold and (out.get("verdict") or standalone_hold or receipt):
        out["hold"] = True
    if lifted:
        out["release"] = True

    # Only a direct declaration grants distribution. "waits on Blaze's Dist GO" does not.
    for sentence in re.split(r"(?<=[.!?;])\s+|\n", summary):
        s = re.sub(r"^\s*(?:[-*]\s*)?(?:@[\w.\[\]-]+[,:]?\s*)+", "", sentence).strip()
        s = re.sub(r"^[-*]\s+", "", s)
        m = _DIST_GO.match(s)
        if m and not s.endswith("?"):
            out["go"] = True

    # A direct request for more work returns the card to the wave.
    if re.search(r"\b(?:please|could you|can you|need you to|needs? (?:another|more|a new))\b", summary, re.I) \
            or re.match(r"^\s*(?:resume|resuming|reopen(?:ing)?|start(?:ing)?|started|working on|another round|new round)\b",
                        summary, re.I):
        out["work"] = True
    return out


def comment_metadata(body):
    """Sanitized metadata kept from an issue comment. The body itself is never stored."""
    meta = {"v": 1}
    packet = parse_comment_packet(body)
    if packet:
        meta["packet"] = packet
    signed = comment_signature(body)
    if signed:
        meta["signed"] = signed
    if not str(body or "").strip():
        meta["empty"] = True
    # #200: flags only. An acknowledgement is not a delivery; an explicit delivery declaration needs no Packet.
    visible = "\n".join(ln for ln in _visible_comment_lines(body) if ln is not None and not ln.lstrip().startswith(">"))
    visible = visible.replace("’", "'").strip()
    if visible and len(visible) <= 400 and _INTERIM_RE.search(visible) and not _DELIVERED_WORD.search(visible):
        meta["interim"] = True
    if visible and not _NOT_DELIVERED.search(visible):
        if (_DELIVERED_WORD.search(visible) and _NO_WORK_OWED.search(visible)) or _ACCEPTANCE_MET.search(visible):
            meta["delivered"] = True
    dist = distribution_metadata(visible)
    if dist:
        meta["dist"] = dist
    return meta
