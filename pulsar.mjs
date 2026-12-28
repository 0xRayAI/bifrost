// Pulsar score table for the Bifrost board.
// Pure transitions: callers pass the current board wave and the clock.
// The wave window stays in wave-schedule.mjs. This module only keeps the table.

import crypto from 'node:crypto';

export const MARK = '\u{1F52B}';
export const HISTORY_CAP = 40;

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
  return { holder: null, table: {}, history: [], lastConfer: null, race: null };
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

function answersMatch(expectedHash, submittedAnswer) {
  if (!expectedHash || typeof expectedHash !== 'string') return false;
  const got = hashAnswer(submittedAnswer);
  if (got.length !== expectedHash.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got, 'utf8'), Buffer.from(expectedHash, 'utf8'));
}

/**
 * Generate an agent-solvable arithmetic riddle for a wave.
 * Deterministic when `seed` is supplied; random nonce otherwise.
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

function makeRace(wave, now, { seed, riddle, generator } = {}) {
  const w = String(wave);
  let built;
  if (riddle && typeof riddle === 'object' && riddle.prompt != null && riddle.answer != null) {
    built = { prompt: String(riddle.prompt), answer: String(riddle.answer) };
  } else if (typeof generator === 'function') {
    built = generator({ wave: w, now });
  } else {
    built = generateRiddle({ wave: w, seed });
  }
  const prompt = String(built && built.prompt || '').trim();
  const answer = String(built && built.answer || '').trim();
  const nonce = crypto.createHash('sha256')
    .update(`${w}:${now}:${prompt}:${seed || ''}`)
    .digest('hex')
    .slice(0, 8);
  return {
    id: `race:${w}:${nonce}`,
    wave: w,
    openedAt: iso(now),
    prompt,
    answerHash: hashAnswer(answer),
    winner: null,
    wonAt: null,
  };
}

function viewRace(race, holder, currentWave) {
  if (!race || typeof race !== 'object' || !race.id || !race.wave) return null;
  const open = !race.winner && !holder && (!currentWave || String(race.wave) === String(currentWave));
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

export function viewPulsar(state, { now = Date.now(), currentWave = null } = {}) {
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
    race: viewRace(next.race, next.holder, currentWave),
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
  if (next.holder || !currentWave) return { changed: false, state: next, race: next.race || null };
  const w = String(currentWave);
  if (next.race && !next.race.winner && String(next.race.wave) === w) {
    return { changed: false, state: next, race: next.race };
  }
  const race = makeRace(w, now, { seed, riddle, generator });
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
export function claimPulsar(state, { seat, answer, raceId = '', now = Date.now(), currentWave = null } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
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
  const existingRow = next.table[id];
  if (existingRow && isLocked(existingRow, now)) {
    return { ok: false, status: 409, error: 'seat is locked out', state: next };
  }
  if (!answersMatch(next.race.answerHash, answer)) {
    return { ok: false, status: 400, error: 'wrong answer', state: next };
  }
  give(next, id, next.race.wave, now);
  next.race.winner = id;
  next.race.wonAt = iso(now);
  note(next, { kind: 'claim', seat: id, wave: next.race.wave, raceId: next.race.id, at: iso(now) });
  return { ok: true, status: 200, state: next };
}

export function passPulsar(state, { seat, wave, now = Date.now(), by = '' } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  const id = String(seat || '').trim().toLowerCase();
  if (!id || /\s/.test(id) || id.length > 40) return { ok: false, status: 400, error: 'seat required', state: next };
  if (next.holder) return { ok: false, status: 409, error: 'pulsar is held', state: next };
  if (!wave) return { ok: false, status: 409, error: 'board has no wave', state: next };
  const existed = !!next.table[id];
  const row = rowOf(next, id);
  if (!existed) {
    row.score = 1;
    row.failStreak = 0;
    row.lastHeldAt = null;
  }
  if (isLocked(row, now)) return { ok: false, status: 409, error: 'seat is locked out', state: next };
  give(next, id, wave, now);
  if (next.race && !next.race.winner) next.race = null;
  note(next, { kind: 'pass', seat: id, wave, by: by || null, at: iso(now), onboarded: !existed });
  return { ok: true, status: 200, state: next };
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
  if (currentWave) {
    race = makeRace(String(currentWave), now, { seed, riddle, generator });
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
  }
  return base;
}
