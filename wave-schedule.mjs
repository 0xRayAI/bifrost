// Wave schedule. A wave is the cards named in the fleet seed, in rank order.
// When a real wave is closed or merged, one "plan next wave" card is raised for
// the CoS seat. The card names the next open wave. The window is a Chicago cron,
// stored on the card, so a restart does not re-arm it. This module only decides.
// It does not post to a board.

import path from 'node:path';

export const PLAN_TITLE = 'plan next wave';
export const NEXT_SEED_WAVE = 'next-seed';
export const PLAN_FLAG = 'nothing carded';
export const DEFAULT_WINDOW = '0 9 * * 1';
export const BURN_QUIET = 0.75;
export const PLAN_EXPIRE_MS = 7 * 24 * 60 * 60 * 1000;

const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The badge is only a packet PR whose PACKET.md is missing. Ordinary PRs pass. */
export function briefOk(card) {
  if (!card || typeof card !== 'object' || card.pinned) return true;
  const kind = String(card.kind || '');
  const title = String(card.title || '').trim();
  const alias = String(card.alias || '').toLowerCase();
  const packetPr = kind === 'pr' && (/^packet\b/i.test(title) || alias.startsWith('packet:'));
  if (!packetPr) return true;
  return !!card.packet_file;
}

/** packet_ok follows briefOk. A packet PR with no PACKET.md is false. Everything else is true. */
export function applyBrief(card) {
  if (!card || typeof card !== 'object') return card;
  if (!briefOk(card)) {
    if (card.packet_ok === false && Array.isArray(card.missing) && card.missing.includes('PACKET.md')) return card;
    return { ...card, packet_ok: false, missing: ['PACKET.md'] };
  }
  if (card.packet_ok === true && (!Array.isArray(card.missing) || card.missing.length === 0)) return card;
  return { ...card, packet_ok: true, missing: [] };
}

export function cardKey(card) {
  if (!card || typeof card !== 'object') return '';
  if (typeof card.key === 'string' && card.key) return card.key.toLowerCase();
  if (card.repo && card.number != null && card.number !== '') return `${String(card.repo).toLowerCase()}#${card.number}`;
  return '';
}

/** Pulls and cloud runs that do not name a card already on the board. */
export function missingCardRuns(runs, cards) {
  const keys = new Set((Array.isArray(cards) ? cards : []).map(cardKey).filter(Boolean));
  const gaps = [];
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || typeof run !== 'object') continue;
    const kind = String(run.kind || (run.bcId ? 'cloud' : ''));
    if (kind === 'pr_open' || kind === 'pull') {
      const key = cardKey({ repo: run.repo, number: run.number });
      if (!key || !keys.has(key)) gaps.push({ kind: 'pull', key });
      continue;
    }
    if (kind === 'cloud' || run.bcId) {
      const named = String(run.card || '').trim().toLowerCase();
      if (!named || !keys.has(named)) gaps.push({ kind: 'cloud', key: named });
    }
  }
  return gaps;
}

export function isPlanCard(card) {
  return !!(card && (card.kind === 'plan' || card.title === PLAN_TITLE));
}

/** Live cards that are open work. A plan card is the scheduler's, not a stalled seat. */
export function liveWorkCount(cards) {
  return (Array.isArray(cards) ? cards : []).filter((card) => card && card.state === 'live' && !isPlanCard(card)).length;
}

export function isSyntheticCard(card) {
  if (!card || typeof card !== 'object' || isPlanCard(card)) return false;
  const number = card.number != null && card.number !== '' ? Number(card.number) : NaN;
  return !card.repo || !Number.isInteger(number);
}

export function cardClosed(card) {
  if (!card || typeof card !== 'object') return false;
  const state = String(card.state || '').toLowerCase();
  const stage = String(card.stage || '').toLowerCase();
  if (state === 'closed' || state === 'merged' || stage === 'done') return true;
  const beats = Array.isArray(card.beats) ? card.beats : [];
  return beats.some((beat) => {
    const what = String(beat && (beat.what || beat.kind) || '').toLowerCase();
    return what === 'merged' || what.startsWith('merged ');
  });
}

export function seedWaves(seed) {
  const waves = Array.isArray(seed && seed.waves) ? seed.waves : [];
  return waves
    .map((wave, index) => ({
      id: String(wave && wave.id || ''),
      rank: Number.isFinite(wave && wave.rank) ? wave.rank : index + 1,
      title: String(wave && wave.title || ''),
      cards: Array.isArray(wave && wave.cards) ? wave.cards : [],
    }))
    .filter((wave) => wave.id)
    .sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
}

export function chicagoParts(ms) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    hourCycle: 'h23',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const map = {};
  for (const part of fmt.formatToParts(new Date(ms))) map[part.type] = part.value;
  let hour = Number(map.hour);
  if (hour === 24) hour = 0;
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour,
    minute: Number(map.minute),
    weekday: WEEKDAY[map.weekday],
  };
}

function cronAtom(field, value, sunday) {
  if (field === '*') return true;
  return field.split(',').some((part) => {
    const stepBits = part.split('/');
    const step = stepBits.length > 1 ? Number(stepBits[1]) : 0;
    const base = stepBits[0];
    const norm = (n) => (sunday && n === 7 ? 0 : n);
    if (base.includes('-')) {
      const [a, b] = base.split('-').map((n) => norm(Number(n)));
      if (value < a || value > b) return false;
      return step ? (value - a) % step === 0 : true;
    }
    if (base === '*') return step ? value % step === 0 : true;
    const start = norm(Number(base));
    if (!step) return value === start;
    return value >= start && (value - start) % step === 0;
  });
}

export function cronMatches(cron, ms) {
  const bits = String(cron || '').trim().split(/\s+/);
  if (bits.length < 5) return false;
  const [minute, hour, dom, month, dow] = bits;
  const parts = chicagoParts(ms);
  if (!cronAtom(minute, parts.minute, false)) return false;
  if (!cronAtom(hour, parts.hour, false)) return false;
  if (!cronAtom(month, parts.month, false)) return false;
  const dayOk = cronAtom(dom, parts.day, false);
  const weekOk = cronAtom(dow, parts.weekday, true);
  if (dom === '*' && dow === '*') return true;
  if (dom === '*') return weekOk;
  if (dow === '*') return dayOk;
  return dayOk || weekOk;
}

export function nextChicagoCron(cron, fromMs) {
  const start = fromMs - (fromMs % 60000) + 60000;
  const end = fromMs + 8 * 24 * 60 * 60000;
  for (let t = start; t <= end; t += 60000) {
    if (cronMatches(cron, t)) return t;
  }
  return end;
}

export function burnQuiet(weeklyBurn) {
  const n = Number(weeklyBurn);
  return Number.isFinite(n) && n >= BURN_QUIET;
}

function findCard(wanted, cards) {
  const key = cardKey(wanted);
  const repo = wanted && wanted.repo ? String(wanted.repo).toLowerCase() : '';
  const number = wanted && wanted.number != null && wanted.number !== '' ? Number(wanted.number) : null;
  return (Array.isArray(cards) ? cards : []).find((card) => {
    if (key && cardKey(card) === key) return true;
    if (repo && number != null && String(card.repo || '').toLowerCase() === repo && Number(card.number) === number) return true;
    return false;
  }) || null;
}

function knownSettled(wanted, cards, opts = {}) {
  const found = findCard(wanted, cards);
  if (found && cardClosed(found)) return true;
  if (found) return false;
  const prior = Array.isArray(opts.prior) ? opts.prior : [];
  const prev = findCard(wanted, prior);
  if (prev && cardClosed(prev)) return true;
  if (typeof opts.closed === 'function' && opts.closed(wanted)) return true;
  return false;
}

/** 'closed' when every real seeded card is closed or merged, including cards that left the board after closing. A card with no GitHub number is closed. Missing unknown cards stay open. */
export function waveStatus(wave, cards, opts = {}) {
  if (!wave.cards.length) return 'open';
  const real = wave.cards.filter((wanted) => !isSyntheticCard(wanted));
  if (!real.length) return 'closed';
  let missing = false;
  let open = false;
  for (const wanted of real) {
    const card = findCard(wanted, cards);
    if (!card) {
      if (knownSettled(wanted, cards, opts)) continue;
      missing = true;
      continue;
    }
    if (!cardClosed(card)) open = true;
  }
  if (open) return 'live';
  if (missing) return 'open';
  return 'closed';
}

/** #200: a seeded wave ends like a dynamic wave when none of its remaining cards is actionable. */
function seededWaveDone(wave, cards, opts) {
  if (waveStatus(wave, cards, opts) === 'closed') return true;
  const real = wave.cards.filter((wanted) => !isSyntheticCard(wanted));
  if (!real.length) return false;
  return !dynamicWaveLive({ cards: real }, cards, opts);
}

export function rankedBacklog(seed, cards, opts = {}) {
  return seedWaves(seed)
    .filter((wave) => !seededWaveDone(wave, cards, opts))
    .map((wave) => ({
      rank: wave.rank,
      wave: wave.id,
      title: wave.title,
      cards: wave.cards.map(cardKey).filter(Boolean),
    }));
}

export function nextWave(seed, cards, opts = {}) {
  const seeded = rankedBacklog(seed, cards, opts)[0] || null;
  // opts.dynamic (the persisted synthesized waves) turns on replenishment once the seed is used up.
  if (seeded || !Array.isArray(opts.dynamic)) return seeded;
  return replenishWaves(seed, cards, opts.dynamic, opts).wave;
}

function realWaveClosed(seed, cards, opts = {}) {
  return seedWaves(seed).some((wave) => wave.cards.some((wanted) => !isSyntheticCard(wanted)) && waveStatus(wave, cards, opts) === 'closed');
}

function closeSynthetic(card) {
  if (!isSyntheticCard(card)) return card;
  return { ...card, state: 'closed', stage: 'done' };
}

export function cardsFromSeed(seed, { now = Date.now(), coord = 'coord' } = {}) {
  const cards = [];
  for (const wave of seedWaves(seed)) {
    const wanted = wave.cards.length ? wave.cards : [{ title: wave.title }];
    for (const raw of wanted) {
      const key = cardKey(raw) || `wave:${wave.id.toLowerCase()}`;
      const number = raw.number != null && raw.number !== '' ? Number(raw.number) : null;
      const repo = raw.repo ? String(raw.repo) : '';
      cards.push(closeSynthetic({
        key,
        repo,
        number,
        title: String(raw.title || wave.title),
        url: raw.url || (repo && number ? `https://github.com/${repo}/issues/${number}` : ''),
        owner: raw.owner || coord,
        stage: raw.stage || 'open',
        state: raw.state || 'live',
        kind: raw.kind || (number ? 'issue' : 'wave'),
        wave: wave.id,
        rank: wave.rank,
        packet: {
          goal: String(raw.title || wave.title).slice(0, 200),
          constraints: `wave ${wave.id}`.slice(0, 200),
          path: 'house/bifrost-waves.json',
          acceptance: 'the wave card is closed or merged',
          evidence: '',
          'next owner': raw.owner || coord,
          escalate: 'coordinator',
        },
        packet_ok: true,
        missing: [],
        beats: [],
        last_beat_t: now,
        stall: false,
        raised_at: now,
      }));
    }
  }
  return cards;
}

/** Cards an apply may put on the board: the one current wave, never a synthetic card and never every wave. */
export function postedCards(seed, opts = {}) {
  const all = cardsFromSeed(seed, opts);
  const next = nextWave(seed, all);
  if (!next) return [];
  return all.filter((card) => card.wave === next.wave && !isSyntheticCard(card) && !cardClosed(card));
}

function planFrom(seed, cards, coord, now, window, opts = {}) {
  if (!realWaveClosed(seed, cards, opts)) return null;
  const next = nextWave(seed, cards, opts);
  const backlog = next ? [next] : [];
  const line = next ? `${next.rank}. ${next.wave} ${next.title}` : 'write the next seed';
  const seen = cards.map(cardKey).filter((key) => key && key !== 'plan:next-wave');
  const due = nextChicagoCron(window, now);
  return {
    key: 'plan:next-wave',
    kind: 'plan',
    title: PLAN_TITLE,
    url: '',
    owner: coord || 'coord',
    stage: 'open',
    state: 'live',
    wave: next ? next.wave : NEXT_SEED_WAVE,
    rank: 0,
    raised_at: now,
    due_at: due,
    flag: '',
    seen,
    backlog,
    packet: {
      goal: PLAN_TITLE,
      constraints: line.slice(0, 200),
      path: 'house/bifrost-waves.json',
      acceptance: next ? 'the next wave is carded' : 'write the next seed',
      evidence: '',
      'next owner': coord || 'coord',
      escalate: 'tripwire',
    },
    packet_ok: true,
    missing: [],
    beats: [],
    last_beat_t: now,
    stall: false,
  };
}

function refreshPlan(card, fresh, now, nudgeMs) {
  const same = JSON.stringify(card.backlog || []) === JSON.stringify(fresh.backlog || [])
    && (card.packet || {}).constraints === (fresh.packet || {}).constraints;
  const beat = Number(card.last_beat_t) || 0;
  const stale = !beat || now - beat >= nudgeMs;
  return {
    ...fresh,
    raised_at: card.raised_at || fresh.raised_at,
    due_at: card.due_at || fresh.due_at,
    last_beat_t: !same || stale ? now : beat,
    flag: card.flag || '',
    beats: Array.isArray(card.beats) ? card.beats : [],
    seen: Array.isArray(card.seen) ? card.seen : fresh.seen,
    replanned: card.replanned || fresh.replanned,
  };
}

function waveOf(card) {
  const backlog = Array.isArray(card && card.backlog) ? card.backlog : [];
  const named = backlog[0] && backlog[0].wave;
  return String(named || (card && card.wave) || '');
}

function planAgeExpired(card, now, expireMs) {
  const raised = Number(card && card.raised_at) || 0;
  return raised > 0 && now - raised >= expireMs;
}

function expirePlan(card, now) {
  return { ...card, state: 'closed', stage: 'done', flag: 'expired', last_beat_t: now };
}

export function isPacketBorn(card) {
  return !!(card && (card.born === 'packet' || String(card.key || '').toLowerCase().startsWith('packet:')));
}

function refName(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.replace(/^refs\/heads\//, '').slice(0, 200);
}

function branchNames(event) {
  if (!event || typeof event !== 'object') return [];
  const names = [];
  const add = (value) => {
    const name = refName(value);
    if (name && !names.includes(name)) names.push(name);
  };
  add(event.branch);
  add(event.head_ref);
  add(event.ref);
  if (Array.isArray(event.branches)) {
    for (const name of event.branches) add(name);
  }
  return names;
}

function shaOf(event) {
  if (!event || typeof event !== 'object') return '';
  return String(event.sha || event.head_sha || '').trim().toLowerCase().replace(/[^0-9a-f]/g, '');
}

function branchOf(event) {
  const names = branchNames(event);
  return names[0] || '';
}

function headOf(event) {
  return branchOf(event) || refName(event && event.head);
}

function shaBranchIndex(events) {
  const found = new Map();
  for (const event of events) {
    const sha = shaOf(event);
    const names = branchNames(event);
    if (!sha || !names.length) continue;
    const bucket = found.get(sha) || [];
    for (const name of names) if (!bucket.includes(name)) bucket.push(name);
    found.set(sha, bucket);
  }
  return found;
}

function baseBySha(events) {
  const found = new Map();
  for (const event of events) {
    if (!event || event.kind !== 'pr_open') continue;
    const sha = shaOf(event);
    const base = refName(event.base);
    if (!sha || !base) continue;
    const skip = found.get(sha) || new Set();
    skip.add(base);
    found.set(sha, skip);
  }
  return found;
}

function chosenBranch(event, bases) {
  const names = branchNames(event);
  if (!names.length) return '';
  const skip = bases.get(shaOf(event));
  return names.find((name) => !skip || !skip.has(name)) || names[0];
}

function prLinks(events) {
  const found = new Map();
  for (const event of events) {
    if (!event || event.kind !== 'pr_commit' || !positiveEvent(event)) continue;
    const sha = shaOf(event);
    const repo = String(event.repo || '').toLowerCase();
    if (!sha || !repo) continue;
    const bucket = found.get(sha) || [];
    const pair = repo + '#' + Number(event.number);
    if (!bucket.includes(pair)) bucket.push(pair);
    found.set(sha, bucket);
  }
  return found;
}

function shaLinked(event, card, links) {
  const numbers = (links.get(shaOf(event)) || [])
    .filter((pair) => pair.startsWith(String(card.repo || '').toLowerCase() + '#'))
    .map((pair) => Number(pair.slice(pair.lastIndexOf('#') + 1)));
  if (!numbers.length) return false;
  const cardNumber = Number(card.number);
  if (Number.isInteger(cardNumber) && cardNumber >= 1 && !numbers.includes(cardNumber)) return false;
  return true;
}

const BASE_NAMES = new Set(['develop', 'main']);

function featureBranch(card) {
  const branch = refName(card && card.branch);
  if (!branch || BASE_NAMES.has(branch)) return '';
  return branch;
}

function branchFor(card, events, list, bases, links) {
  const touching = [];
  for (const event of events) {
    if (!event || event.kind === 'pr_open' || event.kind === 'issue_open') continue;
    const branch = chosenBranch(event, bases);
    if (!branch || !eventTouches(card, event, list)) continue;
    touching.push([event, branch]);
  }
  const linked = touching.filter(([event]) => shaLinked(event, card, links));
  const pool = linked.length ? linked : touching;
  const feature = pool.find(([, branch]) => !BASE_NAMES.has(branch));
  return feature ? feature[1] : '';
}

function agreedOpen(event, links) {
  if (!event || event.kind !== 'pr_open' || !positiveEvent(event)) return false;
  const sha = shaOf(event);
  if (!sha) return false;
  return (links.get(sha) || []).includes(String(event.repo || '').toLowerCase() + '#' + Number(event.number));
}

function branchHit(event, shaBranches, links, feature) {
  const sha = shaOf(event);
  const named = headOf(event) === feature;
  const bySha = !!(sha && (shaBranches.get(sha) || []).includes(feature));
  if (!named && !bySha) return false;
  const pairs = links.get(sha) || [];
  if (!pairs.length) return true;
  return pairs.includes(String(event.repo || '').toLowerCase() + '#' + Number(event.number));
}

function joinEvent(card, events, shaBranches, links, list) {
  const feature = featureBranch(card);
  const hits = [];
  const agreed = [];
  for (const event of events) {
    if (!event || event.kind !== 'pr_open' || !positiveEvent(event)) continue;
    if (!eventTouches(card, event, list)) continue;
    if (feature && branchHit(event, shaBranches, links, feature)) hits.push(event);
    if (agreedOpen(event, links)) agreed.push(event);
  }
  if (hits.length) return hits[0];
  const numbers = new Set(agreed.map((event) => String(event.repo || '').toLowerCase() + '#' + Number(event.number)));
  if (!feature && numbers.size === 1) return agreed[0];
  return null;
}

function branchFromOpen(event) {
  const ref = refName(event && event.head_ref);
  if (ref) return ref;
  const head = headOf(event);
  const base = refName(event && event.base);
  if (head && head !== base) return head;
  return '';
}

function positiveEvent(event) {
  const number = Number(event && event.number);
  return !!(event && event.repo && Number.isInteger(number) && number >= 1);
}

function eventTouches(card, event, list) {
  if (!event || typeof event !== 'object') return false;
  const key = String(card.key || '').toLowerCase();
  const named = String(event.card || '').trim().toLowerCase();
  if (named && named === key) return true;
  const repo = String(event.repo || '').toLowerCase();
  const number = Number(event.number);
  const cardRepo = String(card.repo || '').toLowerCase();
  if (repo && repo === cardRepo && Number.isInteger(number) && number >= 1 && Number(card.number) === number) return true;
  if (!named && key.startsWith('packet:') && repo && repo === cardRepo) {
    const only = list.filter((other) => String(other.key || '').toLowerCase().startsWith('packet:') && String(other.repo || '').toLowerCase() === repo);
    return only.length === 1 && only[0] === card;
  }
  return false;
}

const HANDOFF_LABEL = /^handoff(?:\s+\S+)?$/i;

/** A handoff line is named for its kind. That label is not a GitHub title. */
export function handoffLabel(title) {
  return HANDOFF_LABEL.test(String(title || '').trim());
}

/** Card face copied off an inbox line. A handoff label and its pull URL are not stored. */
export function packetCardFace(line) {
  const title = String(line && line.title || '').trim();
  if (handoffLabel(title)) return { title: '', url: '' };
  return {
    title: title.slice(0, 120),
    url: String(line && line.url || '').slice(0, 300),
  };
}

function openedTitle(event) {
  const title = String(event && event.title || '').trim();
  if (title && !handoffLabel(title)) return title.slice(0, 120);
  const label = String(event && event.label || '').replace(/^.*?opened · /, '').trim();
  if (label && !handoffLabel(label)) return label.slice(0, 120);
  return '';
}

function openEvent(events, card) {
  const repo = String(card && card.repo || '').toLowerCase();
  const number = Number(card && card.number);
  if (!repo || !Number.isInteger(number) || number < 1) return null;
  let hit = null;
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue;
    const kind = String(event.kind || '');
    if (kind !== 'issue_open' && kind !== 'pr_open') continue;
    if (String(event.repo || '').toLowerCase() !== repo) continue;
    if (Number(event.number) !== number) continue;
    if (!openedTitle(event)) continue;
    hit = event;
  }
  return hit;
}

function faceUrl(event, card) {
  const src = typeof event.source === 'string' ? event.source : (typeof event.url === 'string' ? event.url : '');
  const kind = String(event.kind || '');
  if (kind === 'issue_open' && src.includes('/issues/')) return src.slice(0, 300);
  if (kind === 'pr_open' && src.includes('/pull/')) return src.slice(0, 300);
  const repo = String((card && card.repo) || event.repo || '');
  const number = Number(card && card.number);
  if (kind === 'issue_open') return `https://github.com/${repo}/issues/${number}`;
  if (kind === 'pr_open') return `https://github.com/${repo}/pull/${number}`;
  return src.slice(0, 300);
}

/**
 * A ready handoff must not leave "handoff ready" or a pull URL on an issue card.
 * The GitHub open event supplies the title and the URL. A card that already has
 * a real title is left as it is.
 */
export function restoreHandoffFace(cards, events) {
  const list = Array.isArray(cards) ? cards : [];
  return list.map((card) => {
    if (!card || typeof card !== 'object') return card;
    const title = String(card.title || '').trim();
    const blankPacket = card.born === 'packet' && !title;
    if (!handoffLabel(title) && !blankPacket) return card;
    const hit = openEvent(events, card);
    if (!hit) return card;
    const nextTitle = openedTitle(hit);
    const nextUrl = faceUrl(hit, card);
    const kind = hit.kind === 'issue_open' ? 'issue' : 'pr';
    if (nextTitle === title && nextUrl === String(card.url || '') && card.kind === kind) return card;
    return { ...card, title: nextTitle, url: nextUrl || card.url, kind };
  });
}

/** Title and URL from a GitHub issue API body. A pull_request object means a pull. */
export function faceFromGithubIssue(body, card) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const title = String(body.title || '').trim();
  if (!title || handoffLabel(title)) return null;
  const pull = !!(body.pull_request && typeof body.pull_request === 'object');
  const repo = String((card && card.repo) || '');
  const number = Number(card && card.number);
  const fallback = repo && Number.isInteger(number) && number > 0
    ? `https://github.com/${repo}/${pull ? 'pull' : 'issues'}/${number}`
    : '';
  const url = String(body.html_url || fallback);
  if (!url) return null;
  return { title: title.slice(0, 120), url: url.slice(0, 300), kind: pull ? 'pr' : 'issue' };
}

/** Rewrite a holding card onto the PR that pr_open and pr_commit share. */
export function attachPacketCards(cards, events) {
  const list = (Array.isArray(cards) ? cards : []).filter((card) => card && typeof card === 'object').map((card) => ({ ...card }));
  const evs = Array.isArray(events) ? events : [];
  const bases = baseBySha(evs);
  const shaBranches = shaBranchIndex(evs);
  const links = prLinks(evs);
  for (const card of list) {
    if (card.branch) continue;
    const branch = branchFor(card, evs, list, bases, links);
    if (branch) card.branch = branch;
  }
  const gone = new Set();
  for (const card of list) {
    const key = String(card.key || '');
    if (!key.toLowerCase().startsWith('packet:') || gone.has(card)) continue;
    const hit = joinEvent(card, evs, shaBranches, links, list);
    if (!hit) continue;
    const nextKey = String(hit.repo).toLowerCase() + '#' + Number(hit.number);
    const branch = featureBranch(card) || branchFromOpen(hit) || refName(card.branch);
    const existing = list.find((other) => other !== card && !gone.has(other) && String(other.key || '').toLowerCase() === nextKey);
    if (existing) {
      if (!existing.alias) existing.alias = key;
      if (branch && !featureBranch(existing)) existing.branch = branch;
      gone.add(card);
      continue;
    }
    card.alias = key;
    card.key = nextKey;
    card.repo = String(hit.repo);
    card.number = Number(hit.number);
    if (branch) card.branch = branch;
    const url = typeof hit.url === 'string' ? hit.url : (typeof hit.source === 'string' ? hit.source : '');
    if (url) card.url = url.slice(0, 300);
    if (card.kind === 'packet') card.kind = 'pr';
    card.last_beat_t = Date.now();
  }
  return list.filter((card) => !gone.has(card));
}

function packetSettled(card, closed) {
  if (card.state === 'closed' || card.stage === 'done') return true;
  return typeof closed === 'function' && closed(card);
}

/** Keep a plan card, a packet-born card, and loaded wave cards the collector does not send. Earlier cards win on key.
 * A packet-born card whose item is already closed or merged is not kept. */
export function retainSeedCards(collector, prior, seedCards, closed) {
  const base = Array.isArray(collector) ? collector.slice() : [];
  const have = new Set(base.map(cardKey).filter(Boolean));
  const extras = [...(Array.isArray(prior) ? prior : []), ...(Array.isArray(seedCards) ? seedCards : [])];
  for (const card of extras) {
    const key = cardKey(card);
    if (!key || have.has(key)) continue;
    if (isPacketBorn(card) && packetSettled(card, closed)) continue;
    if (!isPlanCard(card) && !card.wave && card.kind !== 'wave' && card.kind !== 'plan' && !isPacketBorn(card)) continue;
    base.push(card);
    have.add(key);
  }
  return base;
}

function oneWave(list, seed, opts = {}) {
  const kept = list.filter((card) => isPlanCard(card) || !isSyntheticCard(card));
  const next = nextWave(seed, kept, opts);
  const id = next ? next.wave : '';
  return kept.filter((card) => {
    if (isPlanCard(card) || !card.wave) return true;
    if (cardClosed(card)) return true;
    return card.wave === id;
  });
}

export function scheduleWaves(incoming, seed, opts = {}) {
  const now = opts.now || Date.now();
  const coord = opts.coord || 'coord';
  const window = opts.window || (seed && seed.window) || DEFAULT_WINDOW;
  const nudgeMs = opts.nudgeMs > 0 ? opts.nudgeMs : 60 * 60000;
  const expireMs = opts.expireMs > 0 ? opts.expireMs : PLAN_EXPIRE_MS;
  const quiet = burnQuiet(opts.weeklyBurn);
  const statusOpts = { prior: opts.prior, closed: opts.closed, tripped: opts.tripped, deferred: opts.deferred, delivery: opts.delivery };
  let replenished = null;
  if (Array.isArray(opts.dynamic)) {
    replenished = replenishWaves(seed, incoming, opts.dynamic, { ...statusOpts, k: opts.k, env: opts.env, now });
    statusOpts.dynamic = replenished.dynamic;
  }
  const list = oneWave(
    retainSeedCards(incoming, opts.prior, [], opts.closed).filter((card) => {
      if (!isPlanCard(card) || !cardClosed(card)) return true;
      return card.flag === 'expired';
    }),
    seed,
    statusOpts,
  );
  const openPlan = list.find((card) => isPlanCard(card) && !cardClosed(card));
  const expiredPlan = list.find((card) => isPlanCard(card) && card.flag === 'expired');
  const fresh = quiet ? null : planFrom(seed, list, coord, now, window, statusOpts);
  let cards = list;
  if (fresh && openPlan) {
    cards = list.map((card) => {
      if (!isPlanCard(card) || cardClosed(card)) return card;
      const refreshed = refreshPlan(card, fresh, now, nudgeMs);
      if (waveOf(card) === waveOf(fresh)) return refreshed;
      return { ...refreshed, raised_at: now, state: 'live', stage: 'open', flag: '' };
    });
  } else if (fresh && expiredPlan && waveOf(expiredPlan) === waveOf(fresh)) {
    // A named next wave is not raised again after expiry. A used-up seed may
    // raise one fresh "write the next seed" card after the first expiry.
    if (waveOf(fresh) === NEXT_SEED_WAVE && !expiredPlan.replanned) {
      cards = list.map((card) => (isPlanCard(card) ? { ...fresh, replanned: true } : card));
    } else {
      cards = list;
    }
  } else if (fresh && expiredPlan) {
    cards = list.map((card) => (isPlanCard(card) ? fresh : card));
  } else if (fresh) {
    cards = [...list, fresh];
  } else if (openPlan && quiet) {
    cards = list.map((card) => (isPlanCard(card) && !cardClosed(card) ? { ...card, last_beat_t: now, flag: '' } : card));
  }
  cards = cards.map((card) => {
    if (!isPlanCard(card) || cardClosed(card)) return card;
    if (!planAgeExpired(card, now, expireMs)) return card;
    return expirePlan(card, now);
  });
  let planDue = false;
  cards = cards.map((card) => {
    if (!isPlanCard(card) || cardClosed(card)) return card;
    const dueAt = Number(card.due_at) || Date.parse(card.due_at) || 0;
    const seen = new Set(Array.isArray(card.seen) ? card.seen.map((key) => String(key).toLowerCase()) : []);
    const carded = cards.some((other) => {
      if (isPlanCard(other)) return false;
      const key = cardKey(other);
      return key && !seen.has(key);
    });
    if (carded || quiet || !dueAt || now < dueAt) {
      if (card.flag === PLAN_FLAG) return { ...card, flag: '' };
      return card;
    }
    planDue = true;
    if (card.flag === PLAN_FLAG) return card;
    return { ...card, flag: PLAN_FLAG };
  });
  const stamp = (rows) => JSON.stringify((rows || []).map((card) => [
    cardKey(card), card.flag || '', card.title, card.state, card.owner,
    card.last_beat_t || 0, card.due_at || '', ((card.backlog || []).map((item) => item.wave)).join(','),
  ]));
  const out = { cards, planDue, changed: stamp(cards) !== stamp(incoming) };
  if (replenished) {
    out.dynamic = replenished.dynamic;
    out.wave = replenished.wave;
    out.idle = replenished.idle;
    if (replenished.changed) out.changed = true;
  }
  return out;
}

/**
 * Empty incoming cards do not replace a non-empty board while the collector is
 * stalled or the feed file is older than the stall window. A missing file is age 0.
 * A non-empty incoming list still replaces. A fresh empty board still clears.
 */
export function acceptWaveCards(incoming, existing, opts = {}) {
  const next = Array.isArray(incoming) ? incoming : [];
  const prior = Array.isArray(existing) ? existing : [];
  if (next.length > 0 || prior.length === 0) return next;
  const windowMs = Number(opts.stallWindowMs);
  const age = Number(opts.feedAgeMs);
  const staleFile = Number.isFinite(age) && Number.isFinite(windowMs) && age > windowMs;
  if (opts.stalled || staleFile) return prior;
  return next;
}

/** House file first (OP-PROC). The bundled copy beside the server is what the image can read. */
/** 'house' when the seed file sits in a directory named house (the shipped copy or the fleet's own tree), else 'bundled'. */
export function waveSeedSource(file) {
  const dir = String(file || '') ? path.basename(path.dirname(String(file))) : '';
  return dir === 'house' ? 'house' : 'bundled';
}

export function resolveWaveSeed(appDir, env = {}, exists = () => false) {
  if (env.BIFROST_WAVE_SEED) return env.BIFROST_WAVE_SEED;
  const shipped = path.join(appDir, 'house', 'bifrost-waves.json');
  if (exists(shipped)) return shipped;
  const house = path.join(appDir, '..', '..', '..', 'house', 'bifrost-waves.json');
  if (exists(house)) return house;
  return path.join(appDir, 'bifrost-waves.json');
}

// Dynamic wave replenishment. Once every seeded wave has settled, the next wave W_{n+1} is
// synthesized from up to K highest-priority open, actionable, unblocked backlog cards. The
// synthesized wave is kept (the caller persists it) until its cards settle, so the board wave
// stays stable while the wave runs. With no eligible card the board is clean IDLE (wave null).

export const DEFAULT_DYNAMIC_WAVE_K = 2;

export function dynamicWaveSize(env = {}, opts = {}) {
  const raw = opts.k != null ? opts.k : env.BIFROST_DYNAMIC_WAVE_K;
  if (raw == null || String(raw).trim() === '') return DEFAULT_DYNAMIC_WAVE_K;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 20) : DEFAULT_DYNAMIC_WAVE_K;
}

export function waveNumber(id) {
  const m = /^W(\d+)$/i.exec(String(id || '').trim());
  return m ? Number(m[1]) : null;
}

const GATED_LABEL = /^(on-hold|hold|dist[ -]?hold|owner[ -]?gated|owner[ -]?gate|needs[ -]?owner|needs[ -]?human|blocked|parked|waiting|icebox)$/i;
const GATED_TEXT = /\b(dist hold|hold|owner[- ]gated|needs[-_ ]human)\b/i;

function labelList(card) {
  const out = [];
  for (const field of [card && card.labels, card && card.flags]) {
    if (Array.isArray(field)) for (const item of field) out.push(typeof item === 'string' ? item : String(item && item.name || ''));
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

function keyOfCard(card) {
  const key = cardKey(card);
  if (key) return key;
  if (card && card.repo && card.number != null) return String(card.repo).toLowerCase() + '#' + Number(card.number);
  return '';
}

/** Why a card is not actionable backlog, or '' when it is eligible. */
export function backlogSkipReason(card, opts = {}) {
  if (!card || typeof card !== 'object') return 'invalid';
  if (isPlanCard(card) || isSyntheticCard(card)) return 'synthetic';
  const number = Number(card.number);
  if (!card.repo || !Number.isInteger(number) || number < 1) return 'synthetic';
  if (String(card.kind || '') === 'source') return 'synthetic';
  if (cardClosed(card)) return 'closed';
  if (typeof opts.closed === 'function' && opts.closed(card)) return 'closed';
  const state = String(card.state || '').toLowerCase();
  if (state === 'held' || state === 'parked' || card.hold) return 'hold';
  if (card.needs_human === true || card.blocked === true || card.waiting === true || card.owner_gated === true) return 'gated';
  if (labelList(card).some((label) => GATED_LABEL.test(label))) return 'hold';
  const text = String(card.title || '') + ' ' + String(card.hold && card.hold.reason || '');
  if (GATED_TEXT.test(text)) return 'hold';
  const tripped = opts.tripped;
  const key = keyOfCard(card);
  if (tripped && key && (typeof tripped.has === 'function' ? tripped.has(key) : Array.isArray(tripped) && tripped.includes(key))) return 'needs_human';
  if (deferredBacklog(card, opts)) return 'deferred';
  if (distributionHeld(card)) return 'dist_hold';
  if (handoffPending(card)) return 'handoff';
  if (deliveredRequest(card, opts)) return 'delivered';
  return '';
}

/**
 * #202: an open issue whose latest trusted engineering receipts PASS and wait only on the owner's distribution gate.
 * Held for wave liveness only: the issue stays open and nothing is published. The collector clears dist_hold_t when
 * a later receipt fails, the owner gives Dist GO, or new work is asked. A Dist HOLD receipt may itself mention R,
 * so issue_ask_t does not override it.
 */
export function distributionHeld(card) {
  if (!card || typeof card !== 'object' || card.kind === 'pr' || card.head) return false;
  if (card.kind && card.kind !== 'issue') return false;
  const held = Number(card.dist_hold_t) || 0;
  if (!held) return false;
  for (const b of Array.isArray(card.beats) ? card.beats : []) {
    if (!b) continue;
    const what = String(b.what || '').toLowerCase();
    if ((what === 'reopened' || what === 'pushed') && (Number(b.t) || 0) > held) return false;
  }
  return true;
}

/**
 * #198: an open issue whose delivering seat posted the deliverable and handed off by comment packet
 * (collector comment_handoff_t), where the new R has not replied since, is not wave work for this fleet:
 * it neither keeps a dynamic wave live nor is picked into a new one. The issue stays open and its
 * assignment and stall nudges are unchanged (server.mjs recoverMissedAssignments allows 'handoff').
 * Once the new R replies (r_reply at or after the handoff) the card is wave work again.
 */
export function handoffPending(card) {
  if (!card || typeof card !== 'object' || card.kind === 'pr' || card.head) return false;
  const handoffT = Number(card.comment_handoff_t) || 0;
  if (!handoffT) return false;
  const reply = card.r_reply && typeof card.r_reply === 'object' ? Number(card.r_reply.t) || 0 : 0;
  return !(reply && reply >= handoffT);
}

// #200: a non-code request whose packet says the deliverable is a comment (or a post on this issue).
const DELIVERY_VERB = '(?:post(?:s|ed|ing)?|deliver(?:s|ed|ing)?|shar(?:e|es|ed|ing)|writ(?:e|es|ten|ing)|drop(?:s|ped)?|leav(?:e|es)|left|provid(?:e|es|ed)|publish(?:es|ed)?|repl(?:y|ies|ied)|answer(?:s|ed)?|respond(?:s|ed)?|report(?:s|ed)?|send(?:s)?|sent)';
const IN_COMMENT = new RegExp('\\b' + DELIVERY_VERB + '\\b[^.\\n]{0,160}?\\b(?:in|as|via|into|with|through)\\s+(?:(?:a|an|one|the|single|full|this|its)\\s+)*(?:(?:issue|github)\\s+)?comments?\\b', 'i');
const POSTED_HERE = new RegExp('\\b' + DELIVERY_VERB + '\\s+here\\b', 'i');
const COMMENT_ONLY = /\bcomment[ -](?:only|deliverable)\b|\bdeliverable\s*[:=]\s*(?:a\s+)?comment\b/i;
const NO_CODE_OWED = /\b(?:no|without|zero)\s+(?:(?:a|any|new|further|more)\s+)?(?:(?:eng(?:ineering)?|code|repo(?:sitory)?)\s+(?:changes?|edits?|work|fixes?)|PRs?|pull\s+requests?|commits?|deploy(?:ment)?|merge)(?:\s+(?:is\s+|are\s+)?(?:owed|needed|required|necessary|pending|left|remaining))?\b/gi;
const CODE_WORK = /\b(?:PRs?|pull[ -]requests?|merg(?:e|es|ed|ing)|deploy(?:s|ed|ing|ment)?|implement(?:s|ed|ing|ation)?|commit(?:s|ted)?|push(?:es|ed)?|patch(?:es|ed)?|refactor(?:s|ed)?|fix(?:es|ed|ing)?|code\s+changes?|CI\s+(?:is\s+)?green|tests?\s+(?:pass|prove|cover))\b/i;

export function commentDeliverable(card) {
  if (!card || typeof card !== 'object' || card.kind === 'pr' || card.head) return false;
  const packet = card.packet && typeof card.packet === 'object' ? card.packet : {};
  const text = [packet.path, packet.acceptance].filter((v) => typeof v === 'string' && v).join('\n');
  if (!text) return false;
  if (CODE_WORK.test(text.replace(NO_CODE_OWED, ' '))) return false;
  const n = Number(card.number) || 0;
  const loc = '(?:this\\s+(?:issue|card|thread)|the\\s+(?:issue|thread)|(?:[\\w.-]+(?:\\/[\\w.-]+)?)?#' + n + '(?!\\d))';
  const onIssue = new RegExp('\\b' + DELIVERY_VERB + '\\b[^.\\n]{0,160}?\\b(?:on|in|to|under)\\s+' + loc, 'i');
  return IN_COMMENT.test(text) || onIssue.test(text) || POSTED_HERE.test(text) || COMMENT_ONLY.test(text);
}

/** #200: a note saying the deliverable is already posted and no engineering change is owed. */
export function deliveryNote(text) {
  const s = String(text || '').replace(/[’]/g, "'");
  if (!s.trim()) return false;
  if (/\b(?:not|never|isn't|wasn't|hasn't\s+been|haven't|will\s+be|to\s+be|needs?\s+to\s+be|should\s+be|if|unless|once)\s+(?:(?:yet|already|been|fully)\s+)*(?:delivered|posted|shared|published|answered|provided|complete|completed)\b/i.test(s)) return false;
  if (/\b(?:partially|partly)\s+(?:delivered|posted|shared)\b|\bacceptance\s+(?:is\s+)?not\s+met\b/i.test(s)) return false;
  const delivered = /\b(?:delivered|posted|shared|published|answered|provided)\b/i.test(s);
  const nothingOwed = /\b(?:no|nothing)\s+(?:(?:further|more|additional|remaining)\s+)?(?:(?:eng(?:ineering)?|code|repo(?:sitory)?)\s+)?(?:changes?|edits?|work|action|fixes?)?\s*(?:is\s+|are\s+)?(?:owed|needed|required|necessary|pending|remaining|remains|left)\b/i.test(s)
    || /\bno\s+(?:(?:further|more|additional)\s+)?(?:eng(?:ineering)?|code|repo(?:sitory)?)\s+(?:changes?|edits?|work|fixes?)\b/i.test(s)
    || /\bacceptance\s+(?:is\s+|was\s+)?(?:already\s+)?(?:met|satisfied|complete|completed)\b/i.test(s);
  const acceptance = /\bacceptance\s+(?:is\s+|was\s+)?(?:already\s+)?(?:met|satisfied|complete|completed)\b/i.test(s);
  return (delivered && nothingOwed) || acceptance;
}

/**
 * #200: an open issue whose deliverable is already posted is not wave work, with or without a ## Packet handoff.
 * Evidence: the responsible seat's standing reply on a comment-deliverable request, or an authorized note that the
 * deliverable is posted and no engineering change is owed. A newer ask makes it wave work again.
 * The GitHub issue itself is never closed here.
 */
export function deliveredRequest(card, opts = {}) {
  if (!card || typeof card !== 'object' || card.kind === 'pr' || card.head) return false;
  if (card.kind && card.kind !== 'issue') return false;
  const ctx = typeof opts.delivery === 'function' ? (opts.delivery(card) || {}) : {};
  let delivered = Math.max(Number(card.delivered_t) || 0, Number(ctx.noteT) || 0);
  const reply = card.r_reply && typeof card.r_reply === 'object' ? card.r_reply : null;
  if (reply && !reply.interim && commentDeliverable(card)) {
    const packet = card.packet && typeof card.packet === 'object' ? card.packet : {};
    const m = /(?:^|[\s,;])R\s*[=:]\s*([^\s,;]+)/i.exec(String(packet.raci || ''));
    const raw = m ? m[1] : String(packet['next owner'] || packet.next_owner || '');
    const want = String(raw || '').trim().split(/\s+/)[0].replace(/^[@\x60*]+|[\x60*.,;()]+$/g, '').toLowerCase();
    const who = String(reply.seat || '').trim().toLowerCase();
    const matches = typeof ctx.replyMatches === 'boolean' ? ctx.replyMatches : (!want || want === who || want === 'lead');
    if (who && matches) delivered = Math.max(delivered, Number(reply.t) || 0);
  }
  if (!delivered) return false;
  let ask = Math.max(Number(card.r_ask_t) || 0, Number(card.issue_ask_t) || 0, Number(ctx.askT) || 0);
  for (const b of Array.isArray(card.beats) ? card.beats : []) {
    if (b && String(b.what || '').toLowerCase() === 'reopened') ask = Math.max(ask, Number(b.t) || 0);
  }
  return ask <= delivered;
}

// #189: an issue marked deferred backlog ("Priority: backlog, after v5") is not actionable wave work.
// The collector does not store issue bodies, so the server also records the mark from its GitHub card read
// (opts.deferred: a Set/array of repo#n keys). Card fields are checked too, for cards that carry the text.
// #191 review: only a line-anchored Priority field marks deferred work ("Priority: backlog, after v5").
// Prose that mentions "after v5" or "deferred backlog" (bifrost#189's own bug report) is live work.
// One copy: card-reconcile.mjs imports DEFERRED_LABEL and deferredText from here.
export const DEFERRED_LABEL = /^(backlog|deferred|after[- ]v\d+|icebox)$/i;
export const DEFERRED_TEXT = /^[ \t]*(?:[-*][ \t]*)?(?:\*\*|__)?priority(?:\*\*|__)?[ \t]*:[ \t]*(?:\*\*|__)?[ \t]*(?:backlog|deferred|after[ -]v\d+)\b/im;

function keyListed(set, key) {
  if (!set || !key) return false;
  if (typeof set.has === 'function') return set.has(key) || set.has(String(key).toLowerCase());
  return Array.isArray(set) && set.some((k) => String(k).toLowerCase() === String(key).toLowerCase());
}

// #192: a line-anchored Milestone / Gate, Milestone, or Gate field whose value starts with "Post-<version> backlog"
// defers the card while that version is unreleased. Prose that mentions post-5.0.0 stays live.
export const DEFERRED_GATE_TEXT = /^[ \t]*(?:[-*][ \t]+)?(?:\*\*|__)?(?:milestone(?:[ \t]*\/[ \t]*gate)?|gate)(?:\*\*|__)?[ \t]*:[ \t]*(?:\*\*|__)?[ \t]*(?:\*\*|__)?post-`?v?(\d+(?:\.\d+){0,2})`?[ \t]+backlog\b/gim;

function versionParts(v) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
}

/** Published, non-draft, non-prerelease product versions from a GitHub releases list. */
export function releasedVersions(releases) {
  const out = [];
  for (const r of Array.isArray(releases) ? releases : []) {
    if (!r || r.draft || r.prerelease) continue;
    const tag = String(r.tag_name || '').trim();
    if (versionParts(tag)) out.push(tag.replace(/^v/, ''));
  }
  return out;
}

function versionReleased(version, released) {
  const want = versionParts(version);
  if (!want) return false;
  for (const v of Array.isArray(released) ? released : []) {
    const have = versionParts(v);
    if (!have) continue;
    for (let i = 0; i < 3; i++) {
      if (have[i] > want[i]) return true;
      if (have[i] < want[i]) break;
      if (i === 2) return true;
    }
  }
  return false;
}

export function hasDeferredGate(text) {
  return [...String(text || '').matchAll(DEFERRED_GATE_TEXT)].length > 0;
}

export function deferredText(text, released = []) {
  const s = String(text || '');
  if (DEFERRED_TEXT.test(s)) return true;
  for (const m of s.matchAll(DEFERRED_GATE_TEXT)) {
    if (!versionReleased(m[1], released)) return true;
  }
  return false;
}

export function deferredBacklog(card, opts = {}) {
  if (!card || typeof card !== 'object') return false;
  if (card.deferred === true) return true;
  if (keyListed(opts.deferred, keyOfCard(card))) return true;
  if (labelList(card).some((label) => DEFERRED_LABEL.test(label))) return true;
  const packet = card.packet && typeof card.packet === 'object' ? card.packet : {};
  const text = [card.title, card.body, typeof card.priority === 'string' ? 'priority: ' + card.priority : '', packet.constraints, packet.goal]
    .filter((part) => typeof part === 'string' && part).join('\n');
  return deferredText(text, opts.released || []);
}

/** A card whose packet names the seat that does the work (RACI R, else next owner). */
export function packetAssigned(card) {
  const packet = card && card.packet && typeof card.packet === 'object' ? card.packet : {};
  if (/(?:^|[\s,;])R\s*[=:]\s*[^\s,;]+/i.test(String(packet.raci || ''))) return true;
  return !!String(packet['next owner'] || packet.next_owner || '').trim();
}

export function backlogEligible(card, opts = {}) {
  return backlogSkipReason(card, opts) === '';
}

function priorityScore(card) {
  const direct = Number(card && card.priority);
  if (card && card.priority != null && card.priority !== '' && Number.isFinite(direct)) return direct;
  for (const label of labelList(card)) {
    const m = /^(?:p|priority[:\s-]?)(\d+)$/i.exec(label);
    if (m) return Number(m[1]);
  }
  return 1000;
}

export function rankBacklogCards(cards, opts = {}) {
  const seen = new Set();
  const rows = [];
  for (const card of Array.isArray(cards) ? cards : []) {
    if (!backlogEligible(card, opts)) continue;
    const key = keyOfCard(card);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    rows.push(card);
  }
  rows.sort((a, b) => {
    // #189: actionable cards with a packet R (or next owner) come before unassigned cards.
    const aa = packetAssigned(a) ? 0 : 1;
    const ba = packetAssigned(b) ? 0 : 1;
    if (aa !== ba) return aa - ba;
    const pa = priorityScore(a);
    const pb = priorityScore(b);
    if (pa !== pb) return pa - pb;
    const ra = Number(a.raised_at) || 0;
    const rb = Number(b.raised_at) || 0;
    if (ra !== rb) return ra - rb;
    return keyOfCard(a).localeCompare(keyOfCard(b));
  });
  return rows;
}

function normalizeDynamic(records) {
  return (Array.isArray(records) ? records : [])
    .filter((rec) => rec && typeof rec === 'object' && waveNumber(rec.id) != null)
    .map((rec) => ({
      id: 'W' + waveNumber(rec.id),
      rank: waveNumber(rec.id),
      title: String(rec.title || ''),
      cards: (Array.isArray(rec.cards) ? rec.cards : []).map((c) => ({
        key: keyOfCard(c), repo: String(c.repo || ''), number: Number(c.number), title: String(c.title || ''),
      })).filter((c) => c.key),
      settled: !!rec.settled,
      synthesized_at: Number(rec.synthesized_at) || 0,
    }));
}

/** An assigned card keeps its wave open while it is open and still actionable (not held, gated, or tripped). */
function dynamicWaveLive(rec, cards, opts) {
  for (const wanted of rec.cards) {
    const found = findCard(wanted, cards);
    if (!found) {
      if (knownSettled(wanted, cards, opts)) continue;
      return true;
    }
    if (cardClosed(found)) continue;
    if (typeof opts.closed === 'function' && opts.closed(found)) continue;
    if (backlogEligible(found, opts)) return true;
  }
  return false;
}

/** True when the wave has at least one open deferred-backlog card and no open actionable card. */
function deferredOnly(rec, cards, opts) {
  let deferred = false;
  for (const wanted of rec.cards) {
    const found = findCard(wanted, cards);
    if (!found) {
      if (knownSettled(wanted, cards, opts)) continue;
      return false;
    }
    if (cardClosed(found)) continue;
    if (typeof opts.closed === 'function' && opts.closed(found)) continue;
    if (deferredBacklog(found, opts)) { deferred = true; continue; }
    if (backlogEligible(found, opts)) return false;
  }
  return deferred;
}

function viewOf(rec) {
  return { rank: rec.rank, wave: rec.id, title: rec.title, cards: rec.cards.map((c) => c.key), dynamic: true };
}

/**
 * Board wave after the seed: seeded wave while one is open, else the live synthesized wave,
 * else a newly synthesized W_{n+1}, else null (IDLE).
 * Returns { wave, idle, seeded, dynamic, changed }.
 */
export function replenishWaves(seed, cards, dynamic, opts = {}) {
  const records = normalizeDynamic(dynamic);
  const statusOpts = { prior: opts.prior, closed: opts.closed, tripped: opts.tripped, deferred: opts.deferred, delivery: opts.delivery };
  const seeded = rankedBacklog(seed, cards, statusOpts)[0] || null;
  if (seeded) return { wave: seeded, idle: false, seeded: true, dynamic: records, changed: false };
  let changed = false;
  for (const rec of records) {
    if (rec.settled) continue;
    // A wave parked only on deferred backlog is refilled below instead of being settled.
    if (!dynamicWaveLive(rec, cards, opts) && !deferredOnly(rec, cards, opts)) { rec.settled = true; changed = true; }
  }
  let live = records.find((rec) => !rec.settled);
  // #189: a synthesized wave whose open cards are all deferred backlog ("after v5") does not trap the board.
  // It keeps its wave id and takes the next actionable cards, so the holder and its wave stay aligned.
  // With nothing actionable left it settles (clean IDLE, or a later wave once work appears).
  if (live && deferredOnly(live, cards, opts)) {
    const k = dynamicWaveSize(opts.env || {}, opts);
    const picked = rankBacklogCards(cards, opts).slice(0, k);
    changed = true;
    if (!picked.length) {
      live.settled = true;
      live = null;
    } else {
      live.title = picked.map((c) => String(c.title || keyOfCard(c))).join('; ').slice(0, 120);
      live.cards = picked.map((c) => ({ key: keyOfCard(c), repo: String(c.repo), number: Number(c.number), title: String(c.title || '').slice(0, 120) }));
      live.synthesized_at = Number(opts.now) || Date.now();
    }
  }
  if (live) return { wave: viewOf(live), idle: false, seeded: false, dynamic: records, changed };
  const k = dynamicWaveSize(opts.env || {}, opts);
  const picked = rankBacklogCards(cards, opts).slice(0, k);
  if (!picked.length) return { wave: null, idle: true, seeded: false, dynamic: records, changed };
  let highest = 0;
  for (const wave of seedWaves(seed)) highest = Math.max(highest, waveNumber(wave.id) || 0, Number(wave.rank) || 0);
  for (const rec of records) highest = Math.max(highest, waveNumber(rec.id) || 0);
  const n = highest + 1;
  const rec = {
    id: 'W' + n,
    rank: n,
    title: picked.map((c) => String(c.title || keyOfCard(c))).join('; ').slice(0, 120),
    cards: picked.map((c) => ({ key: keyOfCard(c), repo: String(c.repo), number: Number(c.number), title: String(c.title || '').slice(0, 120) })),
    settled: false,
    synthesized_at: Number(opts.now) || Date.now(),
  };
  records.push(rec);
  return { wave: viewOf(rec), idle: false, seeded: false, dynamic: records, changed: true };
}



/**
 * #200: latest card progress of a held wave. The hold starts the clock; board activity notes and nudges are not
 * card progress. Returns 0 when nothing dates the hold.
 */
export function waveProgressAt(holder, keys, cards, dynamic = []) {
  if (!holder) return 0;
  const claimed = typeof holder.claimedAt === 'number' ? holder.claimedAt : Date.parse(holder.claimedAt || '');
  let latest = Number.isFinite(claimed) ? claimed : 0;
  const rec = (Array.isArray(dynamic) ? dynamic : []).find((w) => w && String(w.id) === String(holder.wave));
  if (rec) latest = Math.max(latest, Number(rec.synthesized_at) || 0);
  for (const key of Array.isArray(keys) ? keys : []) {
    const want = String(key || '').toLowerCase();
    const card = (Array.isArray(cards) ? cards : []).find((c) => c && (cardKey(c) === want || keyOfCard(c) === want
      || (c.repo && (String(c.repo).toLowerCase() + '#' + Number(c.number)) === want)));
    if (!card) continue;
    let seen = false;
    for (const b of Array.isArray(card.beats) ? card.beats : []) {
      if (!b || b.nudge || b.via === 'activity') continue;
      const what = String(b.what || '').toLowerCase();
      if (!/^(opened|comment|owner|pushed|reviewer|review|merged|reopened|closed|ship|retest)/.test(what)) continue;
      seen = true;
      latest = Math.max(latest, Number(b.t) || 0);
    }
    if (card.r_reply && typeof card.r_reply === 'object') latest = Math.max(latest, Number(card.r_reply.t) || 0);
    latest = Math.max(latest, Number(card.comment_handoff_t) || 0, Number(card.closed_t) || 0);
    if (!seen && !(Array.isArray(card.beats) && card.beats.length)) latest = Math.max(latest, Number(card.last_beat_t) || 0);
  }
  return latest;
}
