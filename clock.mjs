// Earpiece beat clock bus (0xRayAI/xray#607, Pass 1).
// In-memory state: the latest clock snapshot plus a bounded ring of the last RING_MAX updates.
// No history, no inbox lines, no wakes. snapshot()/restore() let server.mjs persist it across restarts (#235). JSON only: raw audio never touches the bus.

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
  if ('subdivision' in s || 'offbeat' in s || 'accent' in s) return fail('syncopation must be { accents, offbeatRatio, phase }');
  if (!Array.isArray(s.accents) || s.accents.length > 16) return fail('syncopation.accents must be an array of at most 16');
  if (!s.accents.every(unit)) return fail('syncopation.accents values must be in [0, 1]');
  if (!unit(s.offbeatRatio)) return fail('syncopation.offbeatRatio must be in [0, 1]');
  if (!unit(s.phase)) return fail('syncopation.phase must be in [0, 1]');
  return { ok: true, value: { accents: s.accents.slice(), offbeatRatio: s.offbeatRatio, phase: s.phase } };
}


const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const YT_HOSTS = new Set(['youtu.be', 'www.youtube.com', 'youtube.com']);
// Optional track metadata only. Canonical https YouTube watch/short URLs; query t/si may be present and is dropped.
const YT_RAW = /^https:\/\/(?:youtu\.be\/[A-Za-z0-9_-]{11}(?:\?(?:t=\d{1,6}|si=[A-Za-z0-9_-]{1,64})(?:&(?:t=\d{1,6}|si=[A-Za-z0-9_-]{1,64}))?)?|(?:www\.)?youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}(?:&(?:t=\d{1,6}|si=[A-Za-z0-9_-]{1,64})){0,2})$/;

export function normalizeYoutubeUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 128) return null;
  if (!YT_RAW.test(raw)) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hash) return null;
  if (!YT_HOSTS.has(u.hostname)) return null;
  let id = null;
  if (u.hostname === 'youtu.be') {
    const m = /^\/([A-Za-z0-9_-]{11})$/.exec(u.pathname);
    if (!m) return null;
    id = m[1];
  } else {
    if (u.pathname !== '/watch') return null;
    const vs = u.searchParams.getAll('v');
    if (vs.length !== 1 || !YT_ID.test(vs[0])) return null;
    id = vs[0];
    for (const k of u.searchParams.keys()) {
      if (k !== 'v' && k !== 't' && k !== 'si') return null;
    }
  }
  if (!YT_ID.test(id)) return null;
  return 'https://youtu.be/' + id;
}

function checkTitle(raw) {
  if (typeof raw !== 'string') return null;
  if (/[\u0000-\u001f\u007f<>]/.test(raw)) return null;
  const t = raw.trim();
  if (!t || t.length > 80) return null;
  return t;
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
  if (d.youtubeUrl !== undefined) {
    const yt = normalizeYoutubeUrl(d.youtubeUrl);
    if (!yt) return fail('youtubeUrl must be a canonical https YouTube watch or short URL');
    out.youtubeUrl = yt;
  }
  if (d.title !== undefined) {
    const title = checkTitle(d.title);
    if (!title) return fail('title must be a plain string of at most 80 chars');
    out.title = title;
  } else if (out.youtubeUrl) {
    out.title = 'Now playing';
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

  // Persistence (#235): snapshot for live/earpiece-clock.json, and restore of a saved snapshot on boot.
  function snapshot() {
    return { state: copy(latest), ring: copy(ring), tick, updatedAt };
  }

  // Accepts { state, ring, tick } (a snapshot) or a bare recorded state. Ignores anything without a boolean playing.
  function restore(saved) {
    if (!isObj(saved)) return false;
    const st = isObj(saved.state) ? saved.state : (typeof saved.playing === 'boolean' ? saved : null);
    if (!st || typeof st.playing !== 'boolean' || !Number.isFinite(Date.parse(st.updatedAt || ''))) return false;
    const savedRing = Array.isArray(saved.ring) ? saved.ring.filter(e => isObj(e) && typeof e.playing === 'boolean') : [];
    ring = (savedRing.length ? savedRing : [st]).slice(-ringMax).map(copy);
    latest = copy(st);
    updatedAt = st.updatedAt;
    const ticks = [saved.tick, st.tick, ...ring.map(e => e.tick)].filter(n => Number.isInteger(n) && n >= 0);
    tick = ticks.length ? Math.max(...ticks) : 0;
    return true;
  }

  return { record, view, snapshot, restore, size: () => ring.length };
}
