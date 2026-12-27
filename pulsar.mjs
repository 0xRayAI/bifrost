// Pulsar score table for the Bifrost board.
// Pure transitions: callers pass the current board wave and the clock.
// The wave window stays in wave-schedule.mjs. This module only keeps the table.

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
  return { holder: null, table: {}, history: [], lastConfer: null };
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
    order,
    next: order.length ? order[0].seat : null,
    table: next.table,
    lockouts,
    lastConfer: next.lastConfer,
    receipts: next.history,
  };
}

/**
 * Empty-pulsar recovery (#187): a confer recorded while the board had no wave leaves holder null
 * (picked null). When a wave exists later, nobody assigns a holder and the loop never restarts.
 * Assign the preferred seat (the responsible seat of the current wave) when it is not locked out,
 * else the next eligible seat on the table. No wave (clean IDLE) or an existing holder: unchanged.
 */
export function recoverPulsar(state, { now = Date.now(), currentWave = null, prefer = '' } = {}) {
  const next = clone(state);
  settleLockouts(next, now);
  if (next.holder || !currentWave) return { changed: false, state: next, picked: null };
  const want = String(prefer || '').trim().toLowerCase();
  let picked = null;
  if (want && /^[a-z0-9][a-z0-9-]{0,39}$/.test(want)) {
    const row = next.table[want];
    if (!row || !isLocked(row, now)) picked = want;
  }
  if (!picked) picked = pickNext(next, { now });
  if (!picked) return { changed: false, state: next, picked: null };
  give(next, picked, currentWave, now);
  note(next, { kind: 'recover', seat: picked, wave: String(currentWave), preferred: !!(want && picked === want), at: iso(now) });
  return { changed: true, state: next, picked };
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
  note(next, { kind: 'pass', seat: id, wave, by: by || null, at: iso(now), onboarded: !existed });
  return { ok: true, status: 200, state: next };
}

export function conferPulsar(state, { verdict, now = Date.now(), currentWave = null, by = '' } = {}) {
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
  const picked = currentWave ? pickNext(next, { now }) : null;
  if (picked) give(next, picked, currentWave, now);
  next.lastConfer.picked = picked;
  note(next, {
    kind: 'confer',
    verdict: v,
    seat,
    wave: heldWave,
    score: row.score,
    failStreak: row.failStreak,
    picked,
    by: by || null,
    at: iso(now),
  });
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
    }
  }
  if (Array.isArray(raw.history)) base.history = raw.history.slice(-HISTORY_CAP);
  if (raw.lastConfer && typeof raw.lastConfer === 'object') base.lastConfer = raw.lastConfer;
  return base;
}
