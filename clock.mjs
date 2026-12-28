// Earpiece beat clock bus (0xRayAI/xray#607, Pass 1).
// Pure in-memory state: the latest clock snapshot plus a bounded ring of the last RING_MAX updates.
// No disk, no history, no inbox lines, no wakes. JSON only: raw audio never touches the bus.

export const RING_MAX = 32;
export const CLOCK_MAX_BYTES = 4096;
export const SECTIONS = Object.freeze(['intro', 'verse', 'build', 'drop', 'break', 'outro']);

const METER = /^(\d{1,2})\/(\d{1,2})$/;
const FORBIDDEN = new Set(['audio', 'pcm', 'wav', 'url', 'clipurl', 'stems']);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = v => typeof v === 'number' && Number.isFinite(v);
const unit = v => finite(v) && v >= 0 && v <= 1;
const fail = error => ({ ok: false, error });

// Any raw-audio or URL-ish key anywhere in the payload is rejected.
function forbiddenKey(v, depth = 0) {
  if (depth > 8 || !v || typeof v !== 'object') return null;
  if (Array.isArray(v)) {
    for (const x of v) { const k = forbiddenKey(x, depth + 1); if (k) return k; }
    return null;
  }
  for (const k of Object.keys(v)) {
    if (FORBIDDEN.has(k.toLowerCase())) return k;
    const nested = forbiddenKey(v[k], depth + 1);
    if (nested) return nested;
  }
  return null;
}

function checkSyncopation(s) {
  if (!isObj(s)) return fail('syncopation must be an object');
  if ('accents' in s || 'offbeatRatio' in s || 'phase' in s) {
    if (!Array.isArray(s.accents) || s.accents.length > 16) return fail('syncopation.accents must be an array of at most 16');
    if (!s.accents.every(unit)) return fail('syncopation.accents values must be in [0, 1]');
    if (!unit(s.offbeatRatio)) return fail('syncopation.offbeatRatio must be in [0, 1]');
    if (!unit(s.phase)) return fail('syncopation.phase must be in [0, 1]');
    return { ok: true, value: { accents: s.accents.slice(), offbeatRatio: s.offbeatRatio, phase: s.phase } };
  }
  if (typeof s.subdivision !== 'string' || !s.subdivision || s.subdivision.length > 16) return fail('syncopation.subdivision must be a string of 1..16 chars');
  if (typeof s.offbeat !== 'boolean') return fail('syncopation.offbeat must be boolean');
  if (!unit(s.accent)) return fail('syncopation.accent must be in [0, 1]');
  return { ok: true, value: { subdivision: s.subdivision, offbeat: s.offbeat, accent: s.accent } };
}

// Validate one POST /clock payload. Returns { ok: true, value } with only the known fields, or { ok: false, error }.
export function validateClock(d) {
  if (!isObj(d)) return fail('body must be a JSON object');
  const bad = forbiddenKey(d);
  if (bad) return fail('raw audio or url field not allowed: ' + bad.slice(0, 32));
  if (!finite(d.bpm) || d.bpm < 20 || d.bpm > 300) return fail('bpm must be a number 20..300');
  const mm = typeof d.meter === 'string' ? METER.exec(d.meter) : null;
  if (!mm) return fail('meter must look like "4/4"');
  const numerator = Number(mm[1]);
  if (numerator < 1 || Number(mm[2]) < 1) return fail('meter numerator and denominator must be >= 1');
  if (!Number.isInteger(d.bar) || d.bar < 1) return fail('bar must be an integer >= 1');
  const beatMax = Math.min(numerator, 32);
  if (!Number.isInteger(d.beat) || d.beat < 1 || d.beat > beatMax) return fail('beat must be an integer 1..' + beatMax);
  if (!SECTIONS.includes(d.section)) return fail('section must be one of ' + SECTIONS.join('|'));
  if (typeof d.playing !== 'boolean') return fail('playing must be boolean');
  const out = { bpm: d.bpm, meter: d.meter, bar: d.bar, beat: d.beat, section: d.section, playing: d.playing };
  for (const k of ['kick', 'drop']) {
    if (d[k] !== undefined && typeof d[k] !== 'boolean') return fail(k + ' must be boolean');
    out[k] = d[k] === true;
  }
  if (d.positionMs !== undefined) {
    if (!finite(d.positionMs) || d.positionMs < 0) return fail('positionMs must be a number >= 0');
    out.positionMs = d.positionMs;
  }
  // Client sequence: clientTick (preferred) or tick. Kept as clientTick; the served tick is always server-assigned.
  const ct = d.clientTick !== undefined ? d.clientTick : d.tick;
  if (ct !== undefined) {
    if (!Number.isInteger(ct) || ct < 0) return fail('clientTick must be a non-negative integer');
    out.clientTick = ct;
  }
  if (d.wave !== undefined) {
    if (typeof d.wave !== 'string' || d.wave.length > 32) return fail('wave must be a string of at most 32 chars');
    out.wave = d.wave;
  }
  if (d.syncopation !== undefined) {
    const s = checkSyncopation(d.syncopation);
    if (!s.ok) return s;
    out.syncopation = s.value;
  }
  return { ok: true, value: out };
}

// Parse ?sinceTick=. Returns null when absent, the integer, or NaN when malformed.
export function parseSinceTick(raw) {
  if (raw == null) return null;
  if (!/^\d{1,15}$/.test(String(raw))) return NaN;
  return Number(raw);
}

export function createClock({ ringMax = RING_MAX, now = () => Date.now() } = {}) {
  let latest = null;
  let ring = [];
  let tick = 0;
  let updatedAt = null;
  const copy = v => (v == null ? v : JSON.parse(JSON.stringify(v)));

  // Record a validated update. wave = current board wave, used when the client sent none.
  function record(value, wave = null) {
    tick += 1;
    const at = new Date(now()).toISOString();
    const state = { ...copy(value), tick, updatedAt: at };
    if (state.wave === undefined) state.wave = wave == null ? null : String(wave);
    latest = state;
    updatedAt = at;
    ring.push(state);
    if (ring.length > ringMax) ring = ring.slice(ring.length - ringMax);
    return copy(state);
  }

  // Read view. A stored state with no wave picks up the current board wave when served.
  function view({ sinceTick = null, wave = null } = {}) {
    const boardWave = wave == null ? null : String(wave);
    const fill = s => (s && s.wave == null && boardWave != null ? { ...s, wave: boardWave } : s);
    const entries = sinceTick == null ? ring : ring.filter(e => e.tick > sinceTick);
    return { ok: true, state: latest ? fill(copy(latest)) : null, ring: entries.map(e => fill(copy(e))), wave: boardWave, updatedAt };
  }

  return { record, view, size: () => ring.length };
}
