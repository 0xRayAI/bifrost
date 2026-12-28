// The default seat read is a queue head. Stored lines stay until close, merge, or an ack.
// Ready handoffs come first. With a seat, the rest of the head is every card whose
// packet names that seat as R. Hotfix, then P0, then P1 sort ahead of the other cards.
// While that head is open, nudges and station lines stay in the backlog. A read does not pop.

const P_MARK = /\bP[01]\b/;
const HEAD_KINDS = new Set(['ready', 'merge', 'critic_fail', 'ci_fail', 'live_pass']);
const REAL_TYPES = new Set(['issue_open', 'issue_comment', 'pr_comment', 'review', 'review_comment', 'comment']);
const WAKE_WIP = 8;

function lineText(line, cardTitle) {
  const title = String(line && line.title || '');
  const reason = String(line && line.reason || '');
  const labels = Array.isArray(line && line.labels) ? line.labels.join(' ') : '';
  return `${title}\n${reason}\n${labels}\n${cardTitle || ''}`;
}

export function lineRank(line, cardTitle = '') {
  const type = String(line && line.type || '').toLowerCase();
  const kind = String(line && line.kind || '').toLowerCase();
  const title = String(line && line.title || '');
  const text = lineText(line, cardTitle);
  if (line && (line.behind === true || line.behind === '1')) return 2;
  // A pulsar confer/lead line is the seat's wave step: it ranks with real work so a busy queue does not bury it.
  if (/^pulsar:(confer|lead|stall|race|approve):/.test(String(line && line.id || ''))) return 1;
  if (type === 'packet' && HEAD_KINDS.has(kind)) return 0;
  if (/^hotfix:/i.test(title) || P_MARK.test(text)) return 1;
  if (kind === 'station') return 4;
  if (type === 'nudge') return 3;
  if (REAL_TYPES.has(type)) return 1;
  return 2;
}

export function rSeat(raci) {
  const match = String(raci || '').match(/\bR=([A-Za-z][A-Za-z0-9_-]*)/);
  return match ? match[1].toLowerCase().replace(/[^a-z0-9_-]/g, '') : '';
}

function cardPacketText(card) {
  if (!card) return '';
  const packet = card.packet || {};
  return [card.title, packet.goal, packet.acceptance, packet.raci, packet.path].filter(Boolean).join('\n');
}

function packetLevel(card) {
  const text = cardPacketText(card);
  if (/^hotfix:/im.test(text)) return 0;
  if (/\bP0\b/.test(text)) return 1;
  if (/\bP1\b/.test(text)) return 2;
  return 3;
}

function isPriority(line, cardTitle, card, seat) {
  if (seat) {
    const who = String(seat || '').toLowerCase();
    return who !== '' && rSeat((card && card.packet || {}).raci) === who;
  }
  const title = String(line && line.title || '');
  return /^hotfix:/i.test(title) || P_MARK.test(lineText(line, cardTitle));
}

function byAge(a, b) {
  const ta = String(a.line.t_ct || '');
  const tb = String(b.line.t_ct || '');
  if (ta < tb) return -1;
  if (ta > tb) return 1;
  return a.index - b.index;
}

function byLevel(a, b) {
  const d = (a.level ?? 3) - (b.level ?? 3);
  if (d) return d;
  return byAge(a, b);
}

function isIssueOpen(row) {
  return String(row.line && row.line.type || '').toLowerCase() === 'issue_open';
}

function byMotion(a, b) {
  const d = (isIssueOpen(a) ? 0 : 1) - (isIssueOpen(b) ? 0 : 1);
  if (d) return d;
  if (isIssueOpen(a)) return byAge(b, a);
  return byLevel(a, b);
}

const TIP_TYPES = new Set(['issue_comment', 'pr_comment', 'review', 'review_comment', 'comment']);
const PHASES = ['open', 'review', 'fix', 'merge', 'retest', 'done'];

/** True while postpone_phase is still later than the card stage. The flag stays on the line. */
export function stillPostponed(line, card) {
  const want = PHASES.indexOf(String(line && line.postpone_phase || '').toLowerCase());
  if (want < 1) return false;
  const have = PHASES.indexOf(String(card && card.stage || 'open').toLowerCase());
  return want > (have < 0 ? 0 : have);
}

function cardKey(line) {
  const repo = String(line && line.repo || '').toLowerCase();
  const number = Number(line && line.number);
  if (!repo || !Number.isInteger(number)) return '';
  return `${repo}#${number}`;
}

function shedTip(line, shedCards) {
  if (!shedCards || typeof shedCards.has !== 'function' || shedCards.size === 0) return false;
  const type = String(line && line.type || '').toLowerCase();
  if (!TIP_TYPES.has(type)) return false;
  const key = cardKey(line);
  return key !== '' && shedCards.has(key);
}

function zombieHandoff(line, card) {
  const type = String(line && line.type || '').toLowerCase();
  const kind = String(line && line.kind || '').toLowerCase();
  if (type !== 'packet' || (kind !== 'ready' && kind !== 'merge')) return false;
  if (!card || card.kind == null) return false;
  return String(card.kind) !== 'pr';
}

function ranked(lines, opts) {
  const titleOf = typeof opts.titleOf === 'function' ? opts.titleOf : () => '';
  const cardOf = typeof opts.cardOf === 'function' ? opts.cardOf : () => null;
  const seat = String(opts.seat || '');
  return (Array.isArray(lines) ? lines : []).filter(Boolean).map((line, index) => {
    const card = cardOf(line);
    const cardTitle = (card && card.title) || titleOf(line) || '';
    let rank = lineRank(line, cardTitle);
    if (zombieHandoff(line, card)) rank = 2;
    const priority = isPriority(line, cardTitle, card, seat);
    const named = rSeat((card && card.packet || {}).raci);
    if (seat && rank !== 0 && rank !== 3 && rank !== 4 && named !== seat.toLowerCase()) rank = 2;
    if (priority && rank !== 0 && rank !== 3 && rank !== 4) rank = 1;
    if (shedTip(line, opts.shedCards)) rank = 2;
    return { line, index, rank, priority, level: packetLevel(card) };
  });
}

function newestFirst(a, b) {
  return byAge(b, a);
}

function pick(rows, rank) {
  const list = rows.filter((row) => row.rank === rank);
  if (rank !== 0) return list.sort(byAge).map((row) => row.line);
  return list.sort((a, b) => {
    const ar = String(a.line.kind || '').toLowerCase() === 'ready' ? 0 : 1;
    const br = String(b.line.kind || '').toLowerCase() === 'ready' ? 0 : 1;
    if (ar !== br) return ar - br;
    return byAge(a, b);
  }).map((row) => row.line);
}

const SAME_HEAD = new Set(['ready', 'merge', 'critic_fail', 'ci_fail', 'live_pass', 'ci_pass']);

function handoffKind(line) {
  const kind = String(line && line.kind || '').toLowerCase();
  if (SAME_HEAD.has(kind)) return kind;
  const type = String(line && line.type || '').toLowerCase();
  return SAME_HEAD.has(type) ? type : '';
}

/** An older handoff of the same kind on the same pull is shed. A newer sha can be the head. */
function shedOlderHeads(rows) {
  const best = new Map();
  for (const row of rows) {
    const kind = handoffKind(row.line);
    const key = cardKey(row.line);
    if (!kind || !key) continue;
    const id = `${key}\0${kind}`;
    const prev = best.get(id);
    if (!prev || byAge(prev, row) < 0) best.set(id, row);
  }
  if (best.size === 0) return rows;
  const keep = new Set([...best.values()].map((row) => row.line.id));
  return rows.map((row) => {
    const kind = handoffKind(row.line);
    const key = cardKey(row.line);
    if (!kind || !key || keep.has(row.line.id)) return row;
    return { ...row, line: { ...row.line, shed: true } };
  });
}

function shedOlderTips(rows) {
  const best = new Map();
  for (const row of rows) {
    const type = String(row.line && row.line.type || '').toLowerCase();
    if (!TIP_TYPES.has(type)) continue;
    const key = cardKey(row.line);
    if (!key) continue;
    const id = `${key}\0${type}`;
    const prev = best.get(id);
    if (!prev || byAge(prev, row) < 0) best.set(id, row);
  }
  if (best.size === 0) return rows;
  const keep = new Set([...best.values()].map((row) => row.line.id));
  return rows.map((row) => {
    const type = String(row.line && row.line.type || '').toLowerCase();
    const key = cardKey(row.line);
    if (!TIP_TYPES.has(type) || !key || keep.has(row.line.id)) return row;
    return { ...row, line: { ...row.line, shed: true } };
  });
}

function preferNewestTip(rows) {
  const best = new Map();
  for (const row of rows) {
    if (row.rank !== 0) continue;
    const key = cardKey(row.line);
    if (!key) continue;
    const prev = best.get(key);
    if (!prev || byAge(prev, row) < 0) best.set(key, row);
  }
  if (best.size === 0) return rows;
  const keep = new Set([...best.values()].map((row) => row.line.id));
  return rows.map((row) => {
    if (row.rank !== 0) return row;
    const key = cardKey(row.line);
    if (!key || keep.has(row.line.id)) return row;
    return { ...row, rank: 2 };
  });
}

export function queueView(lines, opts = {}) {
  const wip = Number.isInteger(opts.wip) ? opts.wip : WAKE_WIP;
  const seat = String(opts.seat || '');
  const cardOf = typeof opts.cardOf === 'function' ? opts.cardOf : () => null;
  const visible = (Array.isArray(lines) ? lines : []).filter((line) => line && !stillPostponed(line, cardOf(line)));
  const rows = shedOlderTips(shedOlderHeads(preferNewestTip(ranked(visible, opts)))).filter((row) => !row.line || row.line.shed !== true);
  const ready = pick(rows, 0);
  const priority = rows.filter((row) => row.rank === 1 && row.priority).sort(seat ? byMotion : byAge).map((row) => row.line);
  const rest = rows.filter((row) => row.rank === 1 && !row.priority && !row.line.shed).sort(newestFirst).slice(0, opts.nudge ? 0 : wip).map((row) => row.line);
  const head = [...ready, ...priority, ...rest];
  if (head.length) return head;
  const real = pick(rows, 2);
  if (real.length) return real;
  const nudge = pick(rows, 3);
  if (nudge.length) return [nudge[0]];
  const station = pick(rows, 4);
  if (station.length) return [station[station.length - 1]];
  return [];
}

export function liveLine(lines, opts = {}) {
  const head = queueView(lines, opts);
  return head.length ? [head[0]] : [];
}

export function backlogOf(lines, opts = {}) {
  const head = new Set(queueView(lines, opts).map((line) => line && line.id));
  return (Array.isArray(lines) ? lines : []).filter((line) => line && !head.has(line.id));
}

export function keepStation(lines) {
  return !(Array.isArray(lines) ? lines : []).some(Boolean);
}

export function overWip(lines, opts = {}) {
  return backlogOf(lines, opts).length > 0;
}

export function nudgeTargets(lines, opts = {}) {
  const head = queueView(lines, opts);
  if (!overWip(lines, opts)) return head;
  const titleOf = typeof opts.titleOf === 'function' ? opts.titleOf : () => '';
  const cardOf = typeof opts.cardOf === 'function' ? opts.cardOf : () => null;
  return head.filter((line) => {
    const type = String(line && line.type || '').toLowerCase();
    const kind = String(line && line.kind || '').toLowerCase();
    if (type === 'packet' && HEAD_KINDS.has(kind)) return true;
    if (/^pulsar:(confer|lead|stall|race|approve):/.test(String(line && line.id || ''))) return true;
    const card = cardOf(line);
    const cardTitle = (card && card.title) || titleOf(line) || '';
    return isPriority(line, cardTitle, card, opts.seat || '');
  });
}

const SHED_CAP_S = 7 * 86400;

export function shedTtlMs(env = process.env) {
  const n = Number(env && env.BIFROST_SHED_TTL_S);
  const sec = Number.isFinite(n) && n > 0 ? n : 86400;
  return Math.min(sec, SHED_CAP_S) * 1000;
}

/** Chicago date on a station id, including the older hour form. Empty for any other line. */
export function stationDay(line) {
  if (String(line && line.kind || '').toLowerCase() !== 'station') return '';
  const hit = /^nudge:station:[a-z0-9-]{2,16}:(\d{4}-\d{2}-\d{2})(?:T\d{2})?$/.exec(String(line && line.id || ''));
  return hit ? hit[1] : '';
}

/** Ids the board sweep acks. A surviving open row stays. This is not a prefix ack. */
export function staleSweepIds(lines, opts = {}) {
  const today = String(opts.today || '');
  const isSettled = typeof opts.isSettled === 'function' ? opts.isSettled : () => false;
  const rows = (Array.isArray(lines) ? lines : []).filter(Boolean);
  const ack = new Set();
  const byCard = new Map();
  for (const line of rows) {
    const day = stationDay(line);
    if (day && today && day < today) { ack.add(line.id); continue; }
    const type = String(line.type || '').toLowerCase();
    const kind = String(line.kind || '').toLowerCase();
    if (type === 'nudge' && kind !== 'station' && isSettled(line)) { ack.add(line.id); continue; }
    if (TIP_TYPES.has(type) && isSettled(line)) { ack.add(line.id); continue; }
    const key = cardKey(line);
    if (!key) continue;
    if (!byCard.has(key)) byCard.set(key, []);
    byCard.get(key).push(line);
  }
  for (const group of byCard.values()) {
    const live = group.filter((line) => !ack.has(line.id));
    const nudges = live.filter((line) => String(line.type || '').toLowerCase() === 'nudge');
    const rest = live.filter((line) => String(line.type || '').toLowerCase() !== 'nudge');
    if (rest.length && nudges.length) {
      for (const row of nudges) ack.add(row.id);
    }
  }
  return [...ack];
}

/** Closed or aged shed rows are listed as settled (the caller acks). Still-open targets are unshed, keeping t_ct, so they rejoin the normal queue. */
export function settleShed(lines, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : shedTtlMs();
  const isSettled = typeof opts.isSettled === 'function' ? opts.isSettled : () => false;
  const skip = typeof opts.skip === 'function' ? opts.skip : () => false;
  const out = [];
  const settled = [];
  const unshed = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    if (!line || line.shed !== true || skip(line)) { out.push(line); continue; }
    const t = Date.parse(line.t_ct);
    const aged = Number.isFinite(t) && now - t >= ttlMs;
    const type = String(line.type || '').toLowerCase();
    const kind = String(line.kind || '').toLowerCase();
    // A shed nudge or station line is a beat, not work. Ack it. Do not put it back on the queue.
    if (aged || isSettled(line) || type === 'nudge' || kind === 'station') {
      settled.push(line);
      out.push(line);
      continue;
    }
    const next = { ...line };
    delete next.shed;
    unshed.push(next);
    out.push(next);
  }
  return { lines: out, settled, unshed };
}

export function markShed(line, openLines, opts = {}) {
  if (!line || line.shed) return line;
  if (!overWip(openLines, opts)) return line;
  // Never shed into an empty head: with nothing live in the queue, this line becomes the head.
  if (queueView(openLines, opts).length === 0) return line;
  const titleOf = typeof opts.titleOf === 'function' ? opts.titleOf : () => '';
  const cardOf = typeof opts.cardOf === 'function' ? opts.cardOf : () => null;
  const card = cardOf(line);
  const cardTitle = (card && card.title) || titleOf(line) || '';
  const type = String(line.type || '').toLowerCase();
  const kind = String(line.kind || '').toLowerCase();
  if (type === 'packet' && HEAD_KINDS.has(kind)) return line;
  if (isPriority(line, cardTitle, card, opts.seat || '')) return line;
  if (type === 'nudge' || kind === 'station') return line;
  return { ...line, shed: true };
}
