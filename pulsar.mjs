// Pulsar score table for the Bifrost board.
// Pure transitions: callers pass the current board wave and the clock.
// The wave window stays in wave-schedule.mjs. This module only keeps the table.

import crypto from 'node:crypto';

export const MARK = '\u{1F52B}';
export const HISTORY_CAP = 40;
/** Wrong answers allowed per seat per Blastr Run before that seat is out of the race. */
export const RACE_MISS_CAP = 3;

const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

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

/** Next Monday 09:00 America/Chicago, strictly after fromMs. Wall time, so the DST fold is Chicago's. */
export function nextMondayNineChicago(fromMs) {
  const start = fromMs - (fromMs % 60000) + 60000;
  const end = fromMs + 8 * 24 * 60 * 60000;
  for (let t = start; t <= end; t += 60000) {
    const parts = chicagoParts(t);
    if (parts.weekday === 1 && parts.hour === 9 && parts.minute === 0) return t;
  }
  return end;
}

export function emptyPulsar() {
  return { holder: null, table: {}, history: [], lastConfer: null, race: null, pendingTransfer: null, algo: { last: null, next: null, epoch: 0 }, rejectStreak: null, raceHold: null, holdBackoff: null };
}

function clone(state) {
  return structuredClone(state && typeof state === 'object' ? state : emptyPulsar());
}

function rowOf(state, seat) {
  if (!state.table[seat]) {
    state.table[seat] = {
      score: 1,
      failStreak: 0,
      lastHeldAt: null,
      lockedUntilWave: null,
      lockedUntilMs: null,
      hammerUsedInLockout: false,
    };
  }
  return state.table[seat];
}

function iso(now) {
  return new Date(now).toISOString();
}

function note(state, receipt) {
  state.history.push(receipt);
  if (state.history.length > HISTORY_CAP) state.history = state.history.slice(-HISTORY_CAP);
}

/** Normalize a riddle answer before hashing/comparing. */
export function normalizeAnswer(raw) {
  return String(raw ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/** SHA-256 hex digest of a normalized riddle answer. */
export function hashAnswer(answer) {
  return crypto.createHash('sha256').update(normalizeAnswer(answer)).digest('hex');
}

/** SHA-256 hex digest of `salt:normalizedAnswer` (salted Blastr Run answer hash). */
export function hashSaltedAnswer(salt, answer) {
  return crypto.createHash('sha256').update(String(salt || '') + ':' + normalizeAnswer(answer)).digest('hex');
}

function answersMatch(race, submittedAnswer) {
  const expectedHash = race && race.answerHash;
  if (!expectedHash || typeof expectedHash !== 'string') return false;
  const got = race.salt ? hashSaltedAnswer(race.salt, submittedAnswer) : hashAnswer(submittedAnswer);
  if (got.length !== expectedHash.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got, 'utf8'), Buffer.from(expectedHash, 'utf8'));
}

function gcd(a, b) { while (b) { [a, b] = [b, a % b]; } return a; }

/**
 * Hidden Blastr Run discovery engine: distinct algorithm families. Each builds a public clue
 * plus the private answer from random bytes. The family index is server-internal only.
 */
export const BLASTR_FAMILIES = [
  // 0: modular linear transform
  (b) => {
    const m = 11 + (b[0] % 19);
    let a = 2 + (b[1] % (m - 2));
    let guard = 0;
    while (gcd(a, m) !== 1 && guard++ < 64) a = a + 1 > m - 1 ? 2 : a + 1;
    if (gcd(a, m) !== 1) a = 1;
    const c = b[2] % m;
    const x = b[3] % m;
    const r = (a * x + c) % m;
    return { prompt: `Blastr Run: find the integer x, 0 <= x < ${m}, such that (${a} * x + ${c}) mod ${m} = ${r}. Reply with the integer only.`, answer: String(x) };
  },
  // 1: sequence-rule deduction (arithmetic or geometric)
  (b) => {
    const start = 2 + (b[0] % 9);
    if (b[3] % 2 === 0) {
      const d = 2 + (b[1] % 8);
      const seq = [0, 1, 2, 3].map((i) => start + i * d);
      return { prompt: `Blastr Run: the sequence ${seq.join(', ')}, ? follows one rule. Reply with the next term as an integer only.`, answer: String(start + 4 * d) };
    }
    const q = 2 + (b[2] % 2);
    const seq = [0, 1, 2, 3].map((i) => start * q ** i);
    return { prompt: `Blastr Run: the sequence ${seq.join(', ')}, ? follows one rule. Reply with the next term as an integer only.`, answer: String(start * q ** 4) };
  },
  // 2: bitwise relation
  (b) => {
    const x = 20 + (b[0] % 200);
    const y = 20 + (b[1] % 200);
    if (b[2] % 2 === 0) return { prompt: `Blastr Run: compute ${x} XOR ${y}. Reply with the integer only.`, answer: String(x ^ y) };
    return { prompt: `Blastr Run: compute (${x} AND ${y}) + (${x} OR ${y}). Reply with the integer only.`, answer: String((x & y) + (x | y)) };
  },
  // 3: indexed token extraction
  (b) => {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let token = '';
    for (let i = 0; i < 10; i++) token += alphabet[b[i] % alphabet.length];
    const pos = [1 + (b[10] % 10), 1 + (b[11] % 10), 1 + (b[12] % 10)];
    const answer = pos.map((q) => token[q - 1]).join('');
    return { prompt: `Blastr Run: token ${token}. Read the characters at 1-based positions ${pos.join(', ')} in that order and join them. Reply with the 3 characters only.`, answer };
  },
  // 4: multi-constraint modular logic (coprime moduli, unique solution)
  (b) => {
    const pairs = [[3, 5], [4, 7], [5, 6], [5, 7], [4, 9], [7, 8]];
    const [m1, m2] = pairs[b[0] % pairs.length];
    const n = b[1] % (m1 * m2);
    return { prompt: `Blastr Run: find the integer n, 0 <= n < ${m1 * m2}, such that n mod ${m1} = ${n % m1} and n mod ${m2} = ${n % m2}. Reply with the integer only.`, answer: String(n) };
  },
];
export const BLASTR_FAMILY_COUNT = BLASTR_FAMILIES.length;

function algoState(state) {
  if (!state.algo || typeof state.algo !== 'object') state.algo = { last: null, next: null, epoch: 0 };
  return state.algo;
}

/** Pick the family for a new race: the rotated next family if set, else a random start. Never the previous family. */
function pickFamily(state) {
  const a = algoState(state);
  const n = BLASTR_FAMILY_COUNT;
  let idx;
  if (Number.isInteger(a.next)) idx = ((a.next % n) + n) % n;
  else idx = crypto.randomBytes(1)[0] % n;
  if (Number.isInteger(a.last) && idx === a.last) idx = (idx + 1) % n;
  a.last = idx;
  a.next = null;
  return idx;
}

/** Rotate to a different family for the next Blastr Run and bump the epoch. */
function rotateAlgo(state) {
  const a = algoState(state);
  const n = BLASTR_FAMILY_COUNT;
  const last = Number.isInteger(a.last) ? a.last : -1;
  const step = 1 + (crypto.randomBytes(1)[0] % (n - 1));
  a.next = (((last + step) % n) + n) % n;
  a.epoch = (Number(a.epoch) || 0) + 1;
}

/**
 * Legacy arithmetic generator kept for callers/tests that inject a seed.
 * The live Blastr Run uses the hidden rotating engine in makeRace.
 */
export function generateRiddle({ wave = '', seed = '' } = {}) {
  const material = seed ? String(seed) : `${wave}:${crypto.randomBytes(8).toString('hex')}`;
  const digest = crypto.createHash('sha256').update(material).digest();
  const a = 11 + (digest[0] % 39); // 11..49
  const b = 7 + (digest[1] % 23);  // 7..29
  const c = 3 + (digest[2] % 17);  // 3..19
  const kind = digest[3] % 3;
  if (kind === 0) {
    return { prompt: `Compute (${a} * ${b}) + ${c}. Reply with the integer only.`, answer: String(a * b + c) };
  }
  if (kind === 1) {
    return { prompt: `Compute (${a} + ${b}) * ${c}. Reply with the integer only.`, answer: String((a + b) * c) };
  }
  return { prompt: `Compute (${a} * ${c}) - ${b}. Reply with the integer only.`, answer: String(a * c - b) };
}

function makeRace(state, wave, now, { seed, riddle, generator } = {}) {
  const w = String(wave);
  const salt = crypto.randomBytes(16).toString('hex');
  let built;
  let algoIndex = null;
  if (riddle && typeof riddle === 'object' && riddle.prompt != null && riddle.answer != null) {
    built = { prompt: String(riddle.prompt), answer: String(riddle.answer) };
  } else if (typeof generator === 'function') {
    built = generator({ wave: w, now });
  } else if (seed) {
    built = generateRiddle({ wave: w, seed });
  } else {
    algoIndex = pickFamily(state);
    built = BLASTR_FAMILIES[algoIndex](crypto.randomBytes(16));
  }
  const prompt = String(built && built.prompt || '').trim();
  const answer = String(built && built.answer || '').trim();
  const nonce = crypto.randomBytes(4).toString('hex');
  return {
    id: `race:${w}:${nonce}`,
    wave: w,
    openedAt: iso(now),
    prompt,
    answerHash: hashSaltedAnswer(salt, answer),
    salt,
    algoIndex,
    winner: null,
    wonAt: null,
  };
}

function viewRace(race, holder, currentWave, pending, held = false) {
  if (!race || typeof race !== 'object' || !race.id || !race.wave) return null;
  const open = !race.winner && !holder && !pending && !held && (!currentWave || String(race.wave) === String(currentWave));
  return {
    id: race.id,
    wave: race.wave,
    openedAt: race.openedAt || null,
    prompt: race.prompt || '',
    winner: race.winner || null,
    wonAt: race.wonAt || null,
    open,
  };
}

function viewPending(p) {
  if (!p || typeof p !== 'object' || !p.id || !p.to) return null;
  return {
    id: String(p.id),
    wave: String(p.wave || ''),
    from: p.from ? String(p.from) : null,
    to: String(p.to),
    kind: p.kind === 'pass' ? 'pass' : 'race',
    raceId: p.raceId ? String(p.raceId) : null,
    proposedAt: p.proposedAt || null,
    revisions: Number.isInteger(p.revisions) && p.revisions > 0 ? p.revisions : 0,
    status: 'pending_dynamo',
    // Blastr Run cadence: when the board asks the Dynamo MCP again after NEEDS_REVISION.
    ...(typeof p.nextRetryAt === 'string' && p.nextRetryAt ? { nextRetryAt: p.nextRetryAt } : {}),
  };
}

function pendingOf(state) {
  const p = state && state.pendingTransfer;
  return p && typeof p === 'object' && p.id && p.status === 'pending_dynamo' ? p : null;
}

/**
 * Critic Strict FIX (review 6530820137) #2: a transfer proposed in a wave that has closed is expired, recorded in
 * history, and cleared, so the next wave gets its Blastr Run and a late vote cannot crown a stale wave.
 * Returns the expired transfer, or null when nothing changed.
 */
function expireStalePending(state, currentWave, now) {
  const p = pendingOf(state);
  if (!p || !currentWave || String(p.wave) === String(currentWave)) return null;
  note(state, { kind: 'transfer_expired', transferId: p.id, seat: p.to, from: p.from || null, wave: p.wave, raceId: p.raceId || null, reason: 'wave closed', nextWave: String(currentWave), at: iso(now) });
  state.pendingTransfer = null;
  if (state.race && String(state.race.wave) === String(p.wave)) state.race = null;
  return p;
}

/**
 * Critic Strict FIX (review 6530820137) #1: with no Dynamo approver configured (no dynamo seat key or no dynamo wake),
 * nobody can vote, so a transfer applies directly instead of parking as pending forever. The receipt says why.
 */
function directTransfer(state, { wave, to, kind, raceId, now }) {
  give(state, to, wave, now);
  if (kind === 'pass' && state.race && !state.race.winner) state.race = null;
  rotateAlgo(state);
  note(state, { kind: 'transfer_direct', seat: to, wave: String(wave || ''), raceId: raceId || null, transferKind: kind, reason: 'no dynamo approver configured', at: iso(now) });
}

function proposeTransfer(state, { wave, from, to, kind, raceId, now }) {
  const t = {
    id: 'xfer:' + crypto.randomBytes(6).toString('hex'),
    wave: String(wave || ''),
    from: from || null,
    to,
    kind,
    raceId: raceId || null,
    proposedAt: iso(now),
    status: 'pending_dynamo',
  };
  state.pendingTransfer = t;
  return t;
}

/** Serving a lockout clears the streak and leaves the lowered score. */
export function settleLockouts(state, now) {
  for (const row of Object.values(state.table || {})) {
    if (!row || row.lockedUntilMs == null) continue;
    if (now >= row.lockedUntilMs) {
      row.failStreak = 0;
      row.lockedUntilMs = null;
      row.lockedUntilWave = null;
      row.hammerUsedInLockout = false;
    }
  }
  return state;
}

export function isLocked(row, now) {
  return !!(row && row.lockedUntilMs != null && now < row.lockedUntilMs);
}

function heldAt(row) {
  if (!row || row.lastHeldAt == null) return -Infinity;
  const t = typeof row.lastHeldAt === 'number' ? row.lastHeldAt : Date.parse(row.lastHeldAt);
  return Number.isFinite(t) ? t : -Infinity;
}

export function rankEligible(state, { now = Date.now(), exclude = [], admit = null } = {}) {
  const skip = new Set(exclude);
  const rows = [];
  for (const [seat, row] of Object.entries(state.table || {})) {
    if (skip.has(seat)) continue;
    if (isLocked(row, now) && seat !== admit) continue;
    rows.push({ seat, score: Number(row.score) || 0, lastHeldAt: row.lastHeldAt ?? null, locked: isLocked(row, now) });
  }
  rows.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ah = heldAt(state.table[a.seat]);
    const bh = heldAt(state.table[b.seat]);
    if (ah !== bh) return ah - bh;
    return a.seat.localeCompare(b.seat);
  });
  return rows;
}

export function pickNext(state, opts = {}) {
  const ranked = rankEligible(state, opts);
  return ranked.length ? ranked[0].seat : null;
}

function give(state, seat, wave, now) {
  if (!seat || !wave) {
    state.holder = null;
    return null;
  }
  const row = rowOf(state, seat);
  row.lastHeldAt = now;
  if (row.seeded) delete row.seeded;
  state.holder = { seat, wave, claimedAt: iso(now), mark: MARK };
  return seat;
}

export function holderActive(state, currentWave) {
  return !!(state.holder && currentWave && state.holder.wave === currentWave);
}

export function viewPulsar(state, { now = Date.now(), currentWave = null, approver = null } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  const order = rankEligible(next, { now });
  const lockouts = [];
  for (const [seat, row] of Object.entries(next.table)) {
    if (isLocked(row, now)) {
      lockouts.push({
        seat,
        lockedUntilMs: row.lockedUntilMs,
        lockedUntil: iso(row.lockedUntilMs),
        lockedUntilWave: row.lockedUntilWave,
        failStreak: row.failStreak,
        score: row.score,
      });
    }
  }
  return {
    mark: MARK,
    holder: next.holder,
    active: holderActive(next, currentWave),
    wave: currentWave,
    awaitingConfer: !!(next.holder && !holderActive(next, currentWave)),
    race: viewRace(next.race, next.holder, currentWave, pendingOf(next), !!raceHoldOf(next)),
    pendingTransfer: viewPending(pendingOf(next)),
    // Dynamo reject-loop breaker: a race parked after consecutive REJECTs.
    held: raceHoldOf(next) ? 'dynamo' : null,
    ...(raceHoldOf(next) ? { heldAt: next.raceHold.heldAt || null, heldReason: next.raceHold.reason || null, heldWave: next.raceHold.wave || null, heldRejects: next.raceHold.rejects ?? null, heldLastTransferId: next.raceHold.lastTransferId || null, heldLastProbeAt: next.raceHold.lastProbeAt || null, heldExpiresAt: next.raceHold.expiresAt || null, heldResumeAfterMinutes: next.raceHold.resumeAfterMinutes ?? null, holdsInWave: next.raceHold.holdsInWave ?? null } : {}),
    rejectStreak: streakOf(next, currentWave),
    ...(approver ? { approver } : {}),
    order,
    next: order.length ? order[0].seat : null,
    table: next.table,
    lockouts,
    lastConfer: next.lastConfer,
    receipts: next.history,
  };
}

/**
 * #208: Open a fresh riddle race for `currentWave` when the pulsar is unheld.
 * Idempotent: if an open race already exists for `currentWave`, leaves it unchanged.
 * Clean IDLE (no wave) or an existing holder: unchanged.
 */
export function openRiddleRace(state, { now = Date.now(), currentWave = null, seed, riddle, generator } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  const expired = !next.holder && expireStalePending(next, currentWave, now);
  if (next.holder || !currentWave) return { changed: !!expired, state: next, race: next.race || null };
  // A transfer awaiting Dynamo's vote holds the board: no fresh Blastr Run until Dynamo decides.
  if (pendingOf(next)) return { changed: !!expired, state: next, race: next.race || null };
  // Reject-loop breaker: a race held after consecutive Dynamo REJECTs stays parked until it is resumed.
  if (raceHoldOf(next)) return { changed: !!expired, state: next, race: next.race || null };
  const w = String(currentWave);
  if (next.race && !next.race.winner && String(next.race.wave) === w) {
    return { changed: !!expired, state: next, race: next.race };
  }
  const race = makeRace(next, w, now, { seed, riddle, generator });
  next.race = race;
  note(next, { kind: 'race_open', id: race.id, wave: w, at: iso(now) });
  return { changed: true, state: next, race };
}

/**
 * #208: Empty-pulsar recovery never auto-assigns by RACI R or score fallback.
 * When a wave is open and nobody holds the pulsar, opens a riddle race instead.
 */
export function recoverPulsar(state, { now = Date.now(), currentWave = null, seed, riddle, generator } = {}) {
  const out = openRiddleRace(state, { now, currentWave, seed, riddle, generator });
  return { changed: out.changed, state: out.state, picked: null, race: out.race };
}

/**
 * #208: Claim an open riddle race by submitting the correct answer.
 * Enforces seat eligibility / lockouts and rejects wrong, late, or duplicate claims.
 */
export function claimPulsar(state, { seat, answer, raceId = '', now = Date.now(), currentWave = null, approver = true } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  expireStalePending(next, currentWave, now);
  const id = String(seat || '').trim().toLowerCase();
  if (!id || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) {
    return { ok: false, status: 400, error: 'seat required', state: next };
  }
  if (!normalizeAnswer(answer)) {
    return { ok: false, status: 400, error: 'answer required', state: next };
  }
  if (next.holder) {
    return { ok: false, status: 409, error: 'pulsar is held', state: next };
  }
  if (pendingOf(next)) {
    return { ok: false, status: 409, error: 'transfer awaiting dynamo approval', state: next };
  }
  if (raceHoldOf(next)) {
    return { ok: false, status: 409, error: 'race held: dynamo', state: next };
  }
  if (!next.race) {
    return { ok: false, status: 409, error: 'no open riddle race', state: next };
  }
  if (next.race.winner) {
    return { ok: false, status: 409, error: 'race already won', state: next };
  }
  if (currentWave && String(next.race.wave) !== String(currentWave)) {
    return { ok: false, status: 409, error: 'race wave mismatch', state: next };
  }
  const wantRaceId = String(raceId || '').trim();
  if (wantRaceId && wantRaceId !== next.race.id) {
    return { ok: false, status: 409, error: 'race id mismatch', state: next };
  }
  // Critic Strict (review 6530378910) #2: only seats already on the pulsar table may claim.
  const existingRow = next.table[id];
  if (!existingRow) {
    return { ok: false, status: 403, error: 'seat is not on the pulsar table', state: next };
  }
  if (isLocked(existingRow, now)) {
    return { ok: false, status: 409, error: 'seat is locked out', state: next };
  }
  // Critic Strict #3: cap wrong answers per seat per race (brute-force guard).
  const misses = next.race.misses && typeof next.race.misses === 'object' ? next.race.misses : {};
  next.race.misses = misses;
  if ((Number(misses[id]) || 0) >= RACE_MISS_CAP) {
    return { ok: false, status: 429, error: 'too many wrong answers for this race', state: next };
  }
  if (!answersMatch(next.race, answer)) {
    misses[id] = (Number(misses[id]) || 0) + 1;
    return { ok: false, status: 400, error: 'wrong answer', state: next, misses: misses[id] };
  }
  // Blaze 2026-12-28: a correct solve does not flip the holder. It proposes a transfer that Dynamo must approve.
  next.race.winner = id;
  next.race.wonAt = iso(now);
  if (!approver) {
    const raceWave = next.race.wave, rid = next.race.id;
    note(next, { kind: 'claim', seat: id, wave: raceWave, raceId: rid, pending: null, at: iso(now) });
    directTransfer(next, { wave: raceWave, to: id, kind: 'race', raceId: rid, now });
    return { ok: true, status: 200, state: next, pendingTransfer: null, direct: true };
  }
  const t = proposeTransfer(next, { wave: next.race.wave, from: null, to: id, kind: 'race', raceId: next.race.id, now });
  note(next, { kind: 'claim', seat: id, wave: next.race.wave, raceId: next.race.id, transferId: t.id, pending: 'dynamo', at: iso(now) });
  return { ok: true, status: 200, state: next, pendingTransfer: viewPending(t) };
}

export function passPulsar(state, { seat, wave, now = Date.now(), by = '', approver = true } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  expireStalePending(next, wave, now);
  const id = String(seat || '').trim().toLowerCase();
  if (!id || /\s/.test(id) || id.length > 40) return { ok: false, status: 400, error: 'seat required', state: next };
  if (next.holder) return { ok: false, status: 409, error: 'pulsar is held', state: next };
  if (pendingOf(next)) return { ok: false, status: 409, error: 'transfer awaiting dynamo approval', state: next };
  if (!wave) return { ok: false, status: 409, error: 'board has no wave', state: next };
  const existed = !!next.table[id];
  const row = rowOf(next, id);
  if (!existed) {
    row.score = 1;
    row.failStreak = 0;
    row.lastHeldAt = null;
  }
  if (isLocked(row, now)) return { ok: false, status: 409, error: 'seat is locked out', state: next };
  if (!approver) {
    note(next, { kind: 'pass', seat: id, wave, by: by || null, at: iso(now), onboarded: !existed, pending: null });
    directTransfer(next, { wave, to: id, kind: 'pass', raceId: null, now });
    return { ok: true, status: 200, state: next, pendingTransfer: null, direct: true };
  }
  // Blaze 2026-12-28: every Pulsar pass is an external Dynamo vote. The holder flips only on Dynamo approval.
  const t = proposeTransfer(next, { wave, from: null, to: id, kind: 'pass', raceId: next.race && !next.race.winner ? next.race.id : null, now });
  note(next, { kind: 'pass', seat: id, wave, by: by || null, at: iso(now), onboarded: !existed, transferId: t.id, pending: 'dynamo' });
  return { ok: true, status: 200, state: next, pendingTransfer: viewPending(t) };
}

export function conferPulsar(state, { verdict, now = Date.now(), currentWave = null, by = '', seed, riddle, generator } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  if (!next.holder) return { ok: false, status: 409, error: 'nobody holds the pulsar', state: next };
  const v = String(verdict || '').trim().toLowerCase();
  if (v === 'unreviewed' || v === '') {
    note(next, { kind: 'confer', verdict: 'unreviewed', seat: next.holder.seat, wave: next.holder.wave, by: by || null, at: iso(now) });
    return { ok: true, status: 200, state: next, unchanged: true };
  }
  if (v !== 'yes' && v !== 'no') return { ok: false, status: 400, error: 'verdict must be yes, no, or unreviewed', state: next };
  if (holderActive(next, currentWave)) return { ok: false, status: 409, error: 'wave still open', state: next };
  const seat = next.holder.seat;
  const heldWave = next.holder.wave;
  const row = rowOf(next, seat);
  if (v === 'yes') {
    row.score += 1;
    row.failStreak = 0;
  } else {
    row.score = Math.max(0, row.score - 1);
    row.failStreak += 1;
    if (row.failStreak >= 3) {
      row.lockedUntilMs = nextMondayNineChicago(now);
      row.lockedUntilWave = currentWave || heldWave;
      row.hammerUsedInLockout = false;
    }
  }
  next.holder = null;
  next.lastConfer = { seat, verdict: v, wave: heldWave, at: iso(now), hammerUsed: false, picked: null };
  // #208: Never auto-assign by score on confer. Open a fresh riddle race if a wave is open.
  let race = null;
  if (currentWave && !raceHoldOf(next)) {
    race = makeRace(next, String(currentWave), now, { seed, riddle, generator });
    next.race = race;
  } else {
    next.race = null;
  }
  note(next, {
    kind: 'confer',
    verdict: v,
    seat,
    wave: heldWave,
    score: row.score,
    failStreak: row.failStreak,
    picked: null,
    raceId: race ? race.id : null,
    by: by || null,
    at: iso(now),
  });
  if (race) note(next, { kind: 'race_open', id: race.id, wave: race.wave, at: iso(now) });
  return { ok: true, status: 200, state: next };
}


/**
 * bifrost#230: how many NEEDS_REVISION verdicts one pending transfer may collect. The verdict that reaches this
 * limit vetoes the transfer (dynamo_veto, reason "needs_revision limit n/n"). Before that the transfer stays
 * pending_dynamo and POST /pulsar/approve/retry asks the Dynamo MCP again. The wave is the other bound: a pending
 * transfer whose wave closes expires (transfer_expired) when the next wave opens.
 */
export const DYNAMO_REVISION_LIMIT = 3;

/**
 * Blastr Run cadence: after a NEEDS_REVISION verdict that leaves the transfer pending, the board asks the
 * external Dynamo MCP again this long after that verdict (2 minutes).
 */
export const DYNAMO_REVISION_RETRY_MS = 2 * 60 * 1000;

/**
 * When the board's next automatic Dynamo MCP ask for a pending transfer is due (epoch ms), or null when no
 * automatic ask is scheduled: nothing pending, or no NEEDS_REVISION verdict yet (the first ask rides the claim
 * or pass, and a failed first ask stays fail-closed until POST /pulsar/approve/retry). A transfer revised before
 * nextRetryAt was stored is due DYNAMO_REVISION_RETRY_MS after its revisedAt.
 */
export function dynamoRetryDueAt(pending) {
  if (!pending || typeof pending !== 'object' || pending.status !== 'pending_dynamo') return null;
  const stored = typeof pending.nextRetryAt === 'string' ? Date.parse(pending.nextRetryAt) : NaN;
  if (Number.isFinite(stored)) return stored;
  if (!(Number.isInteger(pending.revisions) && pending.revisions > 0)) {
    // A first ask that failed closed (or never finished) is retried by the board 2 minutes after the proposal.
    const proposed = typeof pending.proposedAt === 'string' ? Date.parse(pending.proposedAt) : NaN;
    return Number.isFinite(proposed) ? proposed + DYNAMO_REVISION_RETRY_MS : null;
  }
  const revised = typeof pending.revisedAt === 'string' ? Date.parse(pending.revisedAt) : NaN;
  return Number.isFinite(revised) ? revised + DYNAMO_REVISION_RETRY_MS : null;
}

/** True when a pending transfer has collected NEEDS_REVISION and its next automatic ask is due at now. */
export function dynamoRetryDue(pending, now = Date.now()) {
  const due = dynamoRetryDueAt(pending);
  return due != null && now >= due;
}

/**
 * Blastr Run cadence receipt: the board is about to ask the external Dynamo MCP about a pending transfer.
 * trigger: initial (claim or pass), cadence (automatic retry), or manual (POST /pulsar/approve/retry).
 */
export function noteDynamoAsk(state, { transferId = '', trigger = 'initial', now = Date.now() } = {}) {
  const next = clone(state);
  const pending = pendingOf(next);
  if (!pending || (transferId && String(transferId) !== pending.id)) return next;
  const revisions = Number.isInteger(pending.revisions) && pending.revisions > 0 ? pending.revisions : 0;
  const attempt = revisions + 1;
  const how = trigger === 'cadence' ? 'automatic retry' : trigger === 'manual' ? 'manual retry' : 'first ask';
  note(next, {
    kind: 'dynamo_ask', transferId: pending.id, transferKind: pending.kind === 'pass' ? 'pass' : 'race', seat: pending.to,
    wave: pending.wave, raceId: pending.raceId || null, trigger, attempt, revisions,
    reason: ('ask ' + attempt + ' of ' + DYNAMO_REVISION_LIMIT + ' to the dynamo mcp (' + how + ')').slice(0, 200), at: iso(now),
  });
  return next;
}

/**
 * Blastr Run cadence: a Dynamo MCP ask failed closed. When the transfer already waits on a scheduled retry,
 * move the next automatic ask DYNAMO_REVISION_RETRY_MS out so a failing MCP is not asked on every tick.
 */
export function deferDynamoRetry(state, { transferId = '', now = Date.now(), retryMs = DYNAMO_REVISION_RETRY_MS } = {}) {
  const next = clone(state);
  const pending = pendingOf(next);
  if (!pending || (transferId && String(transferId) !== pending.id)) return next;
  pending.nextRetryAt = iso(now + retryMs);
  return next;
}

/** Compact Dynamo MCP governance proof stored on dynamo_approve / dynamo_veto / dynamo_revision receipts. Scalars only. */
function compactGovernance(g) {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return null;
  const out = {};
  if (typeof g.governanceIsotopeId === 'string' && g.governanceIsotopeId) out.governanceIsotopeId = g.governanceIsotopeId.slice(0, 120);
  if (typeof g.recommendation === 'string' && g.recommendation) out.recommendation = g.recommendation.slice(0, 40);
  if (typeof g.confidence === 'number' && Number.isFinite(g.confidence)) out.confidence = g.confidence;
  if (typeof g.resonanceScore === 'number' && Number.isFinite(g.resonanceScore)) out.resonanceScore = g.resonanceScore;
  return Object.keys(out).length ? out : null;
}

/** Receipt: a Dynamo MCP ask failed closed and the board scheduled its own retry, so the transfer never waits on a manual retry. */
export function noteDynamoRetryScheduled(state, { transferId = '', error = '', now = Date.now() } = {}) {
  const next = clone(state);
  const pending = pendingOf(next);
  if (!pending || (transferId && String(transferId) !== pending.id)) return next;
  const at = typeof pending.nextRetryAt === 'string' ? pending.nextRetryAt : null;
  note(next, {
    kind: 'dynamo_retry', transferId: pending.id, transferKind: pending.kind === 'pass' ? 'pass' : 'race', seat: pending.to,
    wave: pending.wave, raceId: pending.raceId || null, trigger: 'error', nextRetryAt: at,
    reason: ('retry scheduled after dynamo mcp error (' + String(error || 'dynamo mcp error') + '): next ask at ' + (at || 'unknown')).slice(0, 200),
    at: iso(now),
  });
  return next;
}

/**
 * Fail-closed note: the external Dynamo MCP could not decide a pending transfer.
 * The transfer stays pending_dynamo; nothing is approved, vetoed, or applied directly.
 */
export function noteDynamoError(state, { transferId = '', error = '', status = null, now = Date.now() } = {}) {
  const next = clone(state);
  const pending = pendingOf(next);
  if (!pending || (transferId && String(transferId) !== pending.id)) return next;
  const code = Number.isInteger(status) ? status : null;
  note(next, { kind: 'dynamo_error', transferId: pending.id, seat: pending.to, wave: pending.wave, error: String(error || 'dynamo mcp error').slice(0, 200), status: code, at: iso(now) });
  return next;
}

/**
 * Dynamo reject-loop circuit breaker: consecutive Dynamo REJECT verdicts on Blastr Run wins in one wave.
 * A REJECT, or the NEEDS_REVISION verdict that reaches the revision limit, counts as one. NEEDS_REVISION below
 * the limit neither counts nor resets the count. Only an APPROVE, a resume, or a hold expiry resets it.
 * At the threshold (DYNAMO_REJECT_HOLD_AFTER, default 3) the board stops reopening and parks the race as
 * held: dynamo until a Dynamo MCP probe answers PASS, the hold expires, or an owner or the review seat resumes it.
 */
export const DYNAMO_REJECT_HOLD_AFTER = 3;
export const DYNAMO_HOLD_PROBE_MS = 10 * 60 * 1000;

export function raceHoldOf(state) {
  const h = state && state.raceHold;
  return h && typeof h === 'object' && h.held === 'dynamo' ? h : null;
}

function streakOf(state, wave) {
  const s = state && state.rejectStreak;
  if (!s || typeof s !== 'object' || !Number.isInteger(s.count) || s.count <= 0) return 0;
  if (wave && s.wave && String(s.wave) !== String(wave)) return 0;
  return s.count;
}

function resetRejectStreak(state) {
  state.rejectStreak = null;
}

/** Count one Dynamo REJECT on a race win. Returns the new consecutive count for the wave. */
function countReject(state, wave, transferId) {
  const n = streakOf(state, wave) + 1;
  state.rejectStreak = { wave: wave ? String(wave) : null, count: n, lastTransferId: transferId || null };
  return n;
}

/** Probe bookkeeping: record that the board asked the Dynamo MCP a held-race probe at now. */
export function noteHoldProbe(state, { now = Date.now(), recommendation = null, error = '', governance = null } = {}) {
  const next = clone(state);
  const hold = raceHoldOf(next);
  if (!hold) return next;
  hold.lastProbeAt = iso(now);
  hold.probes = (Number.isInteger(hold.probes) ? hold.probes : 0) + 1;
  const proof = compactGovernance(governance);
  note(next, {
    kind: 'dynamo_probe', held: 'dynamo', wave: hold.wave || null, transferId: hold.lastTransferId || null,
    recommendation: recommendation || null, probe: hold.probes,
    reason: (recommendation ? 'held-race probe: dynamo mcp ' + recommendation : 'held-race probe failed closed: ' + (error || 'dynamo mcp error')).slice(0, 200),
    at: iso(now), ...(proof ? { governance: proof } : {}),
  });
  return next;
}

/** True when the race is held and the next Dynamo MCP probe is due (at most one per DYNAMO_HOLD_PROBE_MS). */
export function holdProbeDue(state, now = Date.now(), everyMs = DYNAMO_HOLD_PROBE_MS) {
  const hold = raceHoldOf(state);
  if (!hold) return false;
  const last = Date.parse(hold.lastProbeAt || hold.heldAt || '');
  return !Number.isFinite(last) || now - last >= everyMs;
}

/**
 * Resume a held race: clears the hold and the reject count, writes race_resumed, and opens a fresh Blastr Run
 * with a new riddle when a wave is open and nobody holds the pulsar.
 */
export function resumeHeldRace(state, { now = Date.now(), currentWave = null, by = '', trigger = 'manual', reason = '', seed, riddle, generator } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  const hold = raceHoldOf(next);
  if (!hold) return { ok: false, status: 409, error: 'race is not held', state: next };
  next.raceHold = null;
  resetRejectStreak(next);
  let race = null;
  if (currentWave && !next.holder && !pendingOf(next)) {
    next.race = null;
    race = makeRace(next, String(currentWave), now, { seed, riddle, generator });
    next.race = race;
  }
  note(next, {
    kind: 'race_resumed', held: 'dynamo', wave: currentWave ? String(currentWave) : (hold.wave || null), heldWave: hold.wave || null,
    by: by || null, trigger, rejects: Number.isInteger(hold.rejects) ? hold.rejects : null, transferId: hold.lastTransferId || null,
    raceId: race ? race.id : null,
    reason: (reason ? reason + ': ' : '') + ('race resumed by ' + (by || trigger) + ' (' + trigger + '); fresh Blastr Run ' + (race ? race.id : 'none')).slice(0, 200),
    at: iso(now),
  });
  if (race) note(next, { kind: 'race_open', id: race.id, wave: race.wave, reason: 'resume after race held: dynamo', at: iso(now) });
  return { ok: true, status: 200, state: next, race };
}


/**
 * Self-expiry of a held race: after DYNAMO_HOLD_RESUME_MINUTES (default 30) held, the board resumes by itself.
 * Each further hold in the same wave doubles the wait (30, 60, 120), capped at 240 minutes.
 */
export const DYNAMO_HOLD_RESUME_MINUTES = 30;
export const DYNAMO_HOLD_RESUME_CAP_MINUTES = 240;

export function holdResumeMinutes(holds, base = DYNAMO_HOLD_RESUME_MINUTES) {
  const b = Number.isFinite(base) && base > 0 ? base : DYNAMO_HOLD_RESUME_MINUTES;
  const n = Number.isInteger(holds) && holds > 0 ? holds : 1;
  return Math.min(DYNAMO_HOLD_RESUME_CAP_MINUTES, b * Math.pow(2, n - 1));
}

/** Epoch ms when a held race resumes by itself, or null when not held. */
export function holdExpiresAt(state) {
  const hold = raceHoldOf(state);
  if (!hold) return null;
  const t = Date.parse(hold.expiresAt || '');
  return Number.isFinite(t) ? t : null;
}

export function holdExpiryDue(state, now = Date.now()) {
  const t = holdExpiresAt(state);
  return t != null && now >= t;
}

/** governanceIsotopeIds of the most recent dynamo_approve receipts, newest first, up to max, non-null only. */
export function recentApproveSignalIds(state, max = 5) {
  const hist = state && Array.isArray(state.history) ? state.history : [];
  const out = [];
  for (let i = hist.length - 1; i >= 0 && out.length < max; i--) {
    const h = hist[i];
    if (!h || h.kind !== 'dynamo_approve') continue;
    const id = h.governance && typeof h.governance.governanceIsotopeId === 'string' ? h.governance.governanceIsotopeId : '';
    if (id) out.push(id);
  }
  return out;
}

/**
 * Blaze 2026-12-28: Dynamo's external vote decides every pending Pulsar transfer (Blastr Run win or pass).
 * approve true: holder = pending.to, pending cleared, hidden algorithm rotated for the next Blastr Run.
 * approve false: holder unchanged, veto recorded; a rejected race win rotates the algorithm and opens a fresh Blastr Run.
 */
export function approvePulsarTransfer(state, { approve, transferId = '', reason = '', now = Date.now(), currentWave = null, by = 'dynamo', governance = null, seed, riddle, generator, holdAfter = DYNAMO_REJECT_HOLD_AFTER, holdResumeBaseMinutes = DYNAMO_HOLD_RESUME_MINUTES } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  if (typeof approve !== 'boolean') return { ok: false, status: 400, error: 'approve must be true or false', state: next };
  const stale = expireStalePending(next, currentWave, now);
  if (stale) return { ok: false, status: 409, error: 'transfer expired: its wave closed', state: next, expired: viewPending(stale) };
  const pending = pendingOf(next);
  if (!pending) return { ok: false, status: 409, error: 'no transfer awaiting dynamo approval', state: next };
  const want = String(transferId || '').trim();
  if (want && want !== pending.id) return { ok: false, status: 409, error: 'transfer id mismatch', state: next };
  const why = String(reason || '').trim().slice(0, 200) || null;
  const kind = pending.kind === 'pass' ? 'pass' : 'race';
  const proof = compactGovernance(governance);
  const base = { transferId: pending.id, kind, seat: pending.to, from: pending.from || null, wave: pending.wave, raceId: pending.raceId || null, by: by || 'dynamo', reason: why, at: iso(now), ...(proof ? { governance: proof } : {}) };
  next.pendingTransfer = null;
  if (approve) {
    give(next, pending.to, pending.wave, now);
    if (kind === 'pass' && next.race && !next.race.winner) next.race = null;
    rotateAlgo(next);
    resetRejectStreak(next);
    note(next, { ...base, kind: 'dynamo_approve' });
    return { ok: true, status: 200, state: next, approved: true, transfer: viewPending(pending) };
  }
  note(next, { ...base, kind: 'dynamo_veto' });
  let race = null;
  let held = false;
  if (kind === 'race') {
    rotateAlgo(next);
    next.race = null;
    const w = currentWave ? String(currentWave) : pending.wave;
    // Reject-loop breaker: count this REJECT; at the threshold park the race instead of reopening it.
    const rejects = countReject(next, w, pending.id);
    const cap = Number.isInteger(holdAfter) && holdAfter > 0 ? holdAfter : DYNAMO_REJECT_HOLD_AFTER;
    if (rejects >= cap) {
      held = true;
      const prevHolds = next.holdBackoff && next.holdBackoff.wave === (w || null) && Number.isInteger(next.holdBackoff.holds) ? next.holdBackoff.holds : 0;
      const holds = prevHolds + 1;
      next.holdBackoff = { wave: w || null, holds };
      const resumeMinutes = holdResumeMinutes(holds, holdResumeBaseMinutes);
      const holdReason = (rejects + ' consecutive dynamo REJECT verdicts in wave ' + (w || 'none') + '; last ' + pending.id + (why ? ': ' + why : '')).slice(0, 200);
      next.raceHold = { held: 'dynamo', heldAt: iso(now), reason: holdReason, wave: w || null, rejects, lastTransferId: pending.id, lastProbeAt: null, probes: 0, holdsInWave: holds, resumeAfterMinutes: resumeMinutes, expiresAt: iso(now + resumeMinutes * 60 * 1000) };
      note(next, { kind: 'race_held', held: 'dynamo', wave: w || null, rejects, threshold: cap, transferId: pending.id, seat: pending.to, raceId: pending.raceId || null, holdsInWave: holds, resumeAfterMinutes: resumeMinutes, expiresAt: next.raceHold.expiresAt, reason: (holdReason + '; self-resume at ' + next.raceHold.expiresAt + ' (' + resumeMinutes + ' min) unless a Dynamo probe passes first').slice(0, 300), at: iso(now) });
    } else if (w && !next.holder) {
      race = makeRace(next, w, now, { seed, riddle, generator });
      next.race = race;
      note(next, { kind: 'race_open', id: race.id, wave: w, transferId: pending.id, reason: ('reopen after dynamo veto of ' + pending.id + (why ? ': ' + why : '')).slice(0, 200), at: iso(now) });
    }
  }
  return { ok: true, status: 200, state: next, approved: false, transfer: viewPending(pending), race, held };
}

/**
 * bifrost#230: the Dynamo MCP answered NEEDS_REVISION. This is retry-later, not a veto: the transfer stays
 * pending_dynamo, the holder and the hidden algorithm are unchanged, and a dynamo_revision receipt is recorded.
 * The NEEDS_REVISION verdict that reaches the limit (default DYNAMO_REVISION_LIMIT) vetoes it as approve:false does.
 * Only REJECT is an immediate veto.
 */
export function revisePulsarTransfer(state, { transferId = '', reason = '', now = Date.now(), currentWave = null, by = 'dynamo', governance = null, limit = DYNAMO_REVISION_LIMIT, seed, riddle, generator, holdAfter = DYNAMO_REJECT_HOLD_AFTER, holdResumeBaseMinutes = DYNAMO_HOLD_RESUME_MINUTES } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  const stale = expireStalePending(next, currentWave, now);
  if (stale) return { ok: false, status: 409, error: 'transfer expired: its wave closed', state: next, expired: viewPending(stale) };
  const pending = pendingOf(next);
  if (!pending) return { ok: false, status: 409, error: 'no transfer awaiting dynamo approval', state: next };
  const want = String(transferId || '').trim();
  if (want && want !== pending.id) return { ok: false, status: 409, error: 'transfer id mismatch', state: next };
  const cap = Number.isInteger(limit) && limit > 0 ? limit : DYNAMO_REVISION_LIMIT;
  const n = (Number.isInteger(pending.revisions) && pending.revisions > 0 ? pending.revisions : 0) + 1;
  const why = String(reason || '').trim();
  if (n >= cap) {
    const veto = approvePulsarTransfer(next, {
      approve: false, transferId: pending.id, reason: ('needs_revision limit ' + n + '/' + cap + (why ? ': ' + why : '')).slice(0, 200),
      now, currentWave, by, governance, seed, riddle, generator, holdAfter, holdResumeBaseMinutes,
    });
    return { ...veto, pending: false, revisions: n, limit: cap };
  }
  // Reject-loop breaker: NEEDS_REVISION below the limit neither counts nor resets the consecutive count.
  pending.revisions = n;
  pending.revisedAt = iso(now);
  pending.nextRetryAt = iso(now + DYNAMO_REVISION_RETRY_MS);
  const proof = compactGovernance(governance);
  note(next, {
    kind: 'dynamo_revision', transferId: pending.id, transferKind: pending.kind === 'pass' ? 'pass' : 'race', seat: pending.to,
    from: pending.from || null, wave: pending.wave, raceId: pending.raceId || null, by: by || 'dynamo', reason: why.slice(0, 200) || null,
    revisions: n, limit: cap, nextRetryAt: pending.nextRetryAt, at: iso(now), ...(proof ? { governance: proof } : {}),
  });
  note(next, {
    kind: 'dynamo_retry', transferId: pending.id, transferKind: pending.kind === 'pass' ? 'pass' : 'race', seat: pending.to,
    wave: pending.wave, raceId: pending.raceId || null, revisions: n, limit: cap, nextRetryAt: pending.nextRetryAt,
    reason: ('retry scheduled: ask ' + (n + 1) + ' of ' + cap + ' to the dynamo mcp at ' + pending.nextRetryAt + ' (2 minutes after NEEDS_REVISION ' + n + '/' + cap + ')').slice(0, 200),
    at: iso(now),
  });
  return { ok: true, status: 200, state: next, pending: true, revisions: n, limit: cap, transfer: viewPending(pending) };
}

export function hammerPulsar(state, { action, seat, now = Date.now(), currentWave = null, by = '' } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  const recorded = next.lastConfer && (next.lastConfer.verdict === 'yes' || next.lastConfer.verdict === 'no');
  if (!recorded) return { ok: false, status: 400, error: 'no recorded confer', state: next };
  if (next.lastConfer.hammerUsed) return { ok: false, status: 409, error: 'hammer already used for this confer', state: next };
  const id = String(seat || '').trim().toLowerCase();
  const act = String(action || '').trim().toLowerCase();
  if (!id) return { ok: false, status: 400, error: 'seat required', state: next };
  if (act !== 'admit' && act !== 'exclude') return { ok: false, status: 400, error: 'action must be admit or exclude', state: next };
  if (!next.table[id]) return { ok: false, status: 400, error: 'seat is not on the table', state: next };
  const row = next.table[id];
  if (isLocked(row, now) && row.hammerUsedInLockout) {
    return { ok: false, status: 409, error: 'second hammer pass in the same lockout', state: next };
  }
  if (act === 'admit') {
    if (!currentWave) return { ok: false, status: 409, error: 'board has no wave', state: next };
    give(next, id, currentWave, now);
    if (next.race && !next.race.winner) next.race = null;
    if (isLocked(row, now)) row.hammerUsedInLockout = true;
  } else {
    const ranked = rankEligible(next, { now, exclude: [id] });
    const picked = ranked.length ? ranked[0].seat : null;
    if (next.holder && next.holder.seat === id) {
      if (picked && currentWave) give(next, picked, currentWave, now);
      else next.holder = null;
    }
    if (isLocked(row, now)) row.hammerUsedInLockout = true;
  }
  next.lastConfer.hammerUsed = true;
  if (pendingOf(next)) {
    note(next, { kind: 'transfer_cleared', transferId: next.pendingTransfer.id, by: by || null, reason: 'hammer', at: iso(now) });
    next.pendingTransfer = null;
  }
  note(next, {
    kind: 'hammer',
    action: act,
    seat: id,
    onChain: false,
    holder: next.holder ? next.holder.seat : null,
    by: by || null,
    at: iso(now),
  });
  return { ok: true, status: 200, state: next };
}

/** Working seats that belong on the pulsar table (#189). */
export const PULSAR_WORKING_SEATS = ['forge', 'critic', 'voice'];

/**
 * #189: onboard the working seats onto the table without a pass (pass is refused with 409 while the pulsar is held).
 * Existing rows keep their score, streak, last hold, and lockout. Only missing rows are added, at the default score.
 */
export function onboardPulsarSeats(state, seats = PULSAR_WORKING_SEATS) {
  const next = clone(state);
  if (!next.table || typeof next.table !== 'object') next.table = {};
  const added = [];
  for (const seat of Array.isArray(seats) ? seats : []) {
    const id = String(seat || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id) || next.table[id]) continue;
    rowOf(next, id).seeded = true;
    added.push(id);
  }
  if (added.length) note(next, { kind: 'onboard', seats: added, at: iso(Date.now()) });
  return { changed: added.length > 0, state: next, added };
}

/**
 * #208: Fallback rerouting by RACI R seat is removed. Every Pulsar transfer is a riddle race.
 * Kept exported as a safe no-op for caller compatibility.
 */
export function routeFallbackHold(state, { now = Date.now() } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  return { changed: false, state: next, picked: null };
}

export function normalizePulsar(raw) {
  const base = emptyPulsar();
  if (!raw || typeof raw !== 'object') return base;
  if (raw.holder && typeof raw.holder === 'object' && raw.holder.seat && raw.holder.wave) {
    base.holder = {
      seat: String(raw.holder.seat),
      wave: String(raw.holder.wave),
      claimedAt: raw.holder.claimedAt || null,
      mark: MARK,
    };
  }
  if (raw.table && typeof raw.table === 'object' && !Array.isArray(raw.table)) {
    for (const [seat, row] of Object.entries(raw.table)) {
      if (!row || typeof row !== 'object') continue;
      base.table[seat] = {
        score: Number.isFinite(Number(row.score)) ? Number(row.score) : 1,
        failStreak: Number.isFinite(Number(row.failStreak)) ? Number(row.failStreak) : 0,
        lastHeldAt: row.lastHeldAt ?? null,
        lockedUntilWave: row.lockedUntilWave ?? null,
        lockedUntilMs: row.lockedUntilMs ?? null,
        hammerUsedInLockout: !!row.hammerUsedInLockout,
      };
      if (row.seeded && row.lastHeldAt == null) base.table[seat].seeded = true;
    }
  }
  if (Array.isArray(raw.history)) base.history = raw.history.slice(-HISTORY_CAP);
  if (raw.lastConfer && typeof raw.lastConfer === 'object') base.lastConfer = raw.lastConfer;
  if (raw.race && typeof raw.race === 'object' && raw.race.id && raw.race.wave && raw.race.answerHash) {
    base.race = {
      id: String(raw.race.id),
      wave: String(raw.race.wave),
      openedAt: raw.race.openedAt || null,
      prompt: String(raw.race.prompt || ''),
      answerHash: String(raw.race.answerHash),
      winner: raw.race.winner ? String(raw.race.winner) : null,
      wonAt: raw.race.wonAt || null,
    };
    if (raw.race.salt) base.race.salt = String(raw.race.salt);
    if (Number.isInteger(raw.race.algoIndex)) base.race.algoIndex = raw.race.algoIndex;
    if (raw.race.misses && typeof raw.race.misses === 'object' && !Array.isArray(raw.race.misses)) {
      const misses = {};
      for (const [seat, n] of Object.entries(raw.race.misses)) {
        if (Number.isInteger(n) && n > 0) misses[seat] = n;
      }
      base.race.misses = misses;
    }
  }
  const pt = raw.pendingTransfer;
  if (pt && typeof pt === 'object' && pt.id && pt.to && pt.status === 'pending_dynamo') {
    base.pendingTransfer = {
      id: String(pt.id),
      wave: String(pt.wave || ''),
      from: pt.from ? String(pt.from) : null,
      to: String(pt.to),
      kind: pt.kind === 'pass' ? 'pass' : 'race',
      raceId: pt.raceId ? String(pt.raceId) : null,
      proposedAt: pt.proposedAt || null,
      status: 'pending_dynamo',
    };
    if (Number.isInteger(pt.revisions) && pt.revisions > 0) base.pendingTransfer.revisions = pt.revisions;
    if (typeof pt.revisedAt === 'string' && pt.revisedAt) base.pendingTransfer.revisedAt = pt.revisedAt;
    if (typeof pt.nextRetryAt === 'string' && pt.nextRetryAt) base.pendingTransfer.nextRetryAt = pt.nextRetryAt;
  }
  const rs = raw.rejectStreak;
  if (rs && typeof rs === 'object' && Number.isInteger(rs.count) && rs.count > 0) {
    base.rejectStreak = { wave: rs.wave ? String(rs.wave) : null, count: rs.count, lastTransferId: rs.lastTransferId ? String(rs.lastTransferId) : null };
  }
  const rh = raw.raceHold;
  if (rh && typeof rh === 'object' && rh.held === 'dynamo') {
    base.raceHold = {
      held: 'dynamo', heldAt: typeof rh.heldAt === 'string' ? rh.heldAt : null, reason: typeof rh.reason === 'string' ? rh.reason.slice(0, 200) : null,
      wave: rh.wave ? String(rh.wave) : null, rejects: Number.isInteger(rh.rejects) ? rh.rejects : null,
      lastTransferId: rh.lastTransferId ? String(rh.lastTransferId) : null, lastProbeAt: typeof rh.lastProbeAt === 'string' ? rh.lastProbeAt : null,
      probes: Number.isInteger(rh.probes) ? rh.probes : 0,
      holdsInWave: Number.isInteger(rh.holdsInWave) ? rh.holdsInWave : 1,
      resumeAfterMinutes: Number.isFinite(rh.resumeAfterMinutes) ? rh.resumeAfterMinutes : null,
      expiresAt: typeof rh.expiresAt === 'string' ? rh.expiresAt : (typeof rh.heldAt === 'string' ? iso(Date.parse(rh.heldAt) + DYNAMO_HOLD_RESUME_MINUTES * 60 * 1000) : null),
    };
  }
  const hb = raw.holdBackoff;
  if (hb && typeof hb === 'object' && Number.isInteger(hb.holds) && hb.holds > 0) base.holdBackoff = { wave: hb.wave ? String(hb.wave) : null, holds: hb.holds };
  if (raw.algo && typeof raw.algo === 'object') {
    base.algo = {
      last: Number.isInteger(raw.algo.last) ? raw.algo.last : null,
      next: Number.isInteger(raw.algo.next) ? raw.algo.next : null,
      epoch: Number.isInteger(raw.algo.epoch) ? raw.algo.epoch : 0,
    };
  }
  return base;
}
