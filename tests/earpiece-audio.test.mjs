// Embedded Earpiece audio (#237): sound uploads our own mix to POST /clock/audio, the board serves it from
// GET /clock/audio with Range support, GET /clock exposes its metadata, and #earpiece gets one play/pause toggle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clockEnv } from './clock-env.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const key = () => 'k-' + crypto.randomBytes(12).toString('hex');
const K = { sound: key(), forge: key() };
const INGEST = crypto.randomBytes(32).toString('hex');
const beat = (extra = {}) => ({ bpm: 120, meter: '4/4', bar: 1, beat: 1, section: 'drop', playing: true, ...extra });

const MP3 = Buffer.concat([Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'latin1'), crypto.randomBytes(2048)]);
const MP3_SYNC = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), crypto.randomBytes(512)]);
const OGG = Buffer.concat([Buffer.from('OggS\x00\x02', 'latin1'), crypto.randomBytes(1024)]);
const WAV = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from([0x24, 0x08, 0, 0]), Buffer.from('WAVEfmt ', 'latin1'), crypto.randomBytes(1024)]);

function start(data, extra = {}) {
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    cwd: APP,
    env: {
      ...clockEnv(),
      PORT: '0', PATH: process.env.PATH, COLLECTOR: 'off', SERVER_ROUTING: 'off', MESH_DATA_DIR: data,
      LIVE_PUBLIC: '1', LIVE_SEAT_IDS: 'forge,sound',
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'), INGEST_SECRET: INGEST,
      MESH_PASSWORD: 'pw-' + crypto.randomBytes(6).toString('hex'),
      ARCH1_LAUNCH_ENABLED: '0',
      SEAT_KEYS: JSON.stringify({ sound: sha(K.sound), forge: sha(K.forge) }),
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', d => { logs += d; });
  child.stderr.on('data', d => { logs += d; });
  const baseOf = () => { const m = /listening on :(\d+)/.exec(logs); return m ? 'http://127.0.0.1:' + m[1] : null; };
  const ready = (async () => {
    for (let i = 0; i < 300; i++) {
      const base = baseOf();
      try { if (base && (await fetch(base + '/healthz')).ok) return; } catch { /* not up */ }
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('healthz did not come up\n' + logs);
  })();
  return { child, ready, get base() { return baseOf(); }, logs: () => logs };
}
async function stop(srv) {
  if (!srv) return;
  if (srv.child.exitCode == null && srv.child.signalCode == null) {
    const done = new Promise(r => srv.child.once('exit', r));
    srv.child.kill();
    await done;
  }
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'earpiece-audio-'));
async function upload(base, body, headers = {}) {
  const res = await fetch(base + '/clock/audio', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...headers }, body });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
}
const sound = { Authorization: 'Bearer ' + K.sound };

test('GET /clock/audio is 404 and GET /clock audio is null before any upload', async () => {
  const data = tmp();
  const srv = start(data);
  try {
    await srv.ready;
    assert.equal((await fetch(srv.base + '/clock/audio')).status, 404);
    const c = await (await fetch(srv.base + '/clock')).json();
    assert.equal(c.audio, null);
  } finally { await stop(srv); fs.rmSync(data, { recursive: true, force: true }); }
});

test('POST /clock/audio is sound or owner only', async () => {
  const data = tmp();
  const srv = start(data);
  try {
    await srv.ready;
    assert.equal((await upload(srv.base, MP3)).status, 401, 'unauthenticated');
    assert.equal((await upload(srv.base, MP3, { Authorization: 'Bearer ' + K.forge })).status, 403, 'other seat');
    assert.equal((await upload(srv.base, MP3, { Authorization: 'Bearer nope' })).status, 401, 'bad key');
    assert.equal((await fetch(srv.base + '/clock/audio')).status, 404, 'nothing stored by rejected uploads');
    const ok = await upload(srv.base, MP3, sound);
    assert.equal(ok.status, 200);
    const owner = await upload(srv.base, OGG, { 'X-Live-Ingest': INGEST });
    assert.equal(owner.status, 200, 'owner ingest secret');
  } finally { await stop(srv); fs.rmSync(data, { recursive: true, force: true }); }
});

test('POST /clock/audio checks magic bytes and the 15 MiB cap', async () => {
  const data = tmp();
  const srv = start(data);
  try {
    await srv.ready;
    for (const [name, body] of [['mp3 ID3', MP3], ['mp3 sync', MP3_SYNC], ['ogg', OGG], ['wav', WAV]]) {
      const r = await upload(srv.base, body, sound);
      assert.equal(r.status, 200, name);
    }
    for (const [name, body] of [
      ['text', Buffer.from('hello this is not audio at all')],
      ['html', Buffer.from('<!doctype html><script>alert(1)</script>')],
      ['json beat', Buffer.from(JSON.stringify(beat()))],
      ['riff not wave', Buffer.concat([Buffer.from('RIFF\x00\x00\x00\x00AVI ', 'latin1'), crypto.randomBytes(32)])],
      ['empty', Buffer.alloc(0)],
    ]) {
      const r = await upload(srv.base, body, sound);
      assert.ok(r.status === 415 || r.status === 400, name + ' -> ' + r.status);
    }
    const big = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.alloc(15 * 1024 * 1024)]);
    assert.equal((await upload(srv.base, big, sound)).status, 413);
    // Rejected uploads leave the last good file (wav) in place.
    const g = await fetch(srv.base + '/clock/audio');
    assert.equal(g.status, 200);
    assert.equal(g.headers.get('content-type'), 'audio/wav');
  } finally { await stop(srv); fs.rmSync(data, { recursive: true, force: true }); }
});

test('GET /clock/audio serves exact type, Range 206, nosniff; GET /clock exposes audio metadata', async () => {
  const data = tmp();
  const srv = start(data);
  try {
    await srv.ready;
    const up = await upload(srv.base, MP3, sound);
    assert.equal(up.status, 200);
    const digest = sha(MP3);
    assert.deepEqual({ ...up.json.audio, updatedAt: undefined }, { url: '/clock/audio', mime: 'audio/mpeg', bytes: MP3.length, sha256: digest, updatedAt: undefined });

    const g = await fetch(srv.base + '/clock/audio');
    assert.equal(g.status, 200);
    assert.equal(g.headers.get('content-type'), 'audio/mpeg');
    assert.equal(g.headers.get('accept-ranges'), 'bytes');
    assert.equal(g.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(g.headers.get('cache-control'), 'no-cache');
    assert.deepEqual(Buffer.from(await g.arrayBuffer()), MP3);

    const part = await fetch(srv.base + '/clock/audio', { headers: { Range: 'bytes=0-99' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 0-99/' + MP3.length);
    assert.equal(part.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), MP3.subarray(0, 100));

    const tail = await fetch(srv.base + '/clock/audio', { headers: { Range: 'bytes=-10' } });
    assert.equal(tail.status, 206);
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), MP3.subarray(MP3.length - 10));

    const open = await fetch(srv.base + '/clock/audio', { headers: { Range: 'bytes=2000-' } });
    assert.equal(open.status, 206);
    assert.equal(open.headers.get('content-range'), 'bytes 2000-' + (MP3.length - 1) + '/' + MP3.length);

    const bad = await fetch(srv.base + '/clock/audio', { headers: { Range: 'bytes=999999-' } });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('content-range'), 'bytes */' + MP3.length);

    const head = await fetch(srv.base + '/clock/audio', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(MP3.length));

    const c = await (await fetch(srv.base + '/clock')).json();
    assert.equal(c.audio.url, '/clock/audio');
    assert.equal(c.audio.sha256, digest);
    assert.equal(c.audio.mime, 'audio/mpeg');
    assert.equal(c.audio.bytes, MP3.length);
    assert.ok(Date.parse(c.audio.updatedAt));

    // Replace mp3 with ogg: old extension removed, sha changes.
    assert.equal((await upload(srv.base, OGG, sound)).status, 200);
    const live = path.join(data, 'live');
    assert.equal(fs.existsSync(path.join(live, 'earpiece-audio.mp3')), false, 'prior extension removed');
    assert.equal(fs.existsSync(path.join(live, 'earpiece-audio.ogg')), true);
    const g2 = await fetch(srv.base + '/clock/audio');
    assert.equal(g2.headers.get('content-type'), 'audio/ogg');
    assert.deepEqual(Buffer.from(await g2.arrayBuffer()), OGG);
    const c2 = await (await fetch(srv.base + '/clock')).json();
    assert.equal(c2.audio.sha256, sha(OGG));
  } finally { await stop(srv); fs.rmSync(data, { recursive: true, force: true }); }
});

test('uploaded audio persists across a restart with zero wakes and zero inbox lines', async () => {
  const data = tmp();
  const hits = [];
  const http = await import('node:http');
  const hook = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('ok'); });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));
  const hookUrl = 'http://127.0.0.1:' + hook.address().port + '/wake';
  const env = { SEAT_WEBHOOKS: JSON.stringify({ sound: { url: hookUrl }, forge: { url: hookUrl } }) };
  let srv = start(data, env);
  try {
    await srv.ready;
    assert.equal((await upload(srv.base, WAV, sound)).status, 200);
    await stop(srv);
    srv = start(data, env);
    await srv.ready;
    const g = await fetch(srv.base + '/clock/audio');
    assert.equal(g.status, 200);
    assert.equal(g.headers.get('content-type'), 'audio/wav');
    assert.deepEqual(Buffer.from(await g.arrayBuffer()), WAV);
    const c = await (await fetch(srv.base + '/clock')).json();
    assert.equal(c.audio.sha256, sha(WAV));
    await new Promise(r => setTimeout(r, 500));
    assert.deepEqual(hits, [], 'no wakes');
    const inboxDir = path.join(data, 'inbox');
    const lines = fs.existsSync(inboxDir) ? fs.readdirSync(inboxDir).flatMap(f => fs.readFileSync(path.join(inboxDir, f), 'utf8').split('\n').filter(Boolean)) : [];
    assert.equal(lines.filter(l => /clock\/audio|earpiece-audio/.test(l)).length, 0, 'no inbox lines');
  } finally {
    await stop(srv);
    await new Promise(r => hook.close(r));
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('CSP lets same-origin media play and adds no external frame-src', async () => {
  const data = tmp();
  const srv = start(data);
  try {
    await srv.ready;
    const csp = (await fetch(srv.base + '/')).headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'self'/);
    assert.equal(/frame-src/.test(csp), false, 'no iframe embed');
    assert.equal(/media-src/.test(csp) && !/media-src[^;]*'self'/.test(csp), false);
    assert.match(csp, /script-src 'self' 'unsafe-inline'/);
    const html = fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8');
    assert.equal(/youtube-nocookie|<iframe/i.test(html.slice(html.indexOf("getElementById('earpiece')"))), false);
  } finally { await stop(srv); fs.rmSync(data, { recursive: true, force: true }); }
});

// ---- page harness ----
function pageScript() {
  const html = fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8');
  const marker = html.indexOf("getElementById('earpiece')");
  const start = html.lastIndexOf('<script>', marker) + '<script>'.length;
  return html.slice(start, html.indexOf('</script>', marker));
}

async function bootPage({ audio = null, playing = true } = {}) {
  const live = fs.readFileSync(path.join(APP, 'public', 'live.js'), 'utf8');
  const root = {};
  new Function('globalThis', live)(root);
  const L = root.LiveMesh;
  const at = Date.parse('2026-12-28T17:04:08.425Z');
  const state = {
    playing, updatedAt: '2026-12-28T17:04:08.425Z', wave: 'W17', bpm: 120, meter: '4/4', bar: 8, beat: 1,
    section: 'drop', kick: false, drop: true, positionMs: 0,
    syncopation: { accents: [1, 0.2, 0.5, 0.1, 0.8, 0.2, 0.5, 0.1, 0.9, 0.2, 0.5, 0.1, 0.8, 0.2, 0.5, 0.1] },
    youtubeUrl: 'https://youtu.be/mh4AQkw4Jjc', title: 'Temper City - Self Aware',
  };
  const h = { payload: { state, audio }, now: at, clockFetches: 0 };

  class Element {
    constructor(tag) {
      this.tag = tag; this.kids = []; this.className = ''; this.hidden = false; this.attrs = {}; this.listeners = {};
      this.parentNode = null;
      this.style = { setProperty() {}, removeProperty() {} };
    }
    // Like a browser HTMLCollection: index + length + item(), iterable, and no Array methods (no indexOf/find).
    get children() {
      const kids = this.kids.slice();
      const c = { length: kids.length, item: i => kids[i] || null, [Symbol.iterator]: () => kids[Symbol.iterator]() };
      kids.forEach((k, i) => { c[i] = k; });
      return c;
    }
    get firstChild() { return this.kids[0] || null; }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      this.kids.push(child); child.parentNode = this; return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      const i = this.kids.indexOf(ref);
      if (i < 0) this.kids.push(child); else this.kids.splice(i, 0, child);
      child.parentNode = this; return child;
    }
    removeChild(child) {
      const i = this.kids.indexOf(child);
      if (i >= 0) this.kids.splice(i, 1);
      child.parentNode = null; return child;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  }
  const box = new Element('div');
  box.hidden = true;
  const timers = new Map();
  let nextTimer = 1;
  const document = {
    hidden: false,
    getElementById: id => (id === 'earpiece' ? box : null),
    createElement: tag => {
      const el = new Element(tag);
      if (tag === 'audio') {
        el.paused = true; el.currentTime = 0; el.playCalls = 0; el.pauseCalls = 0;
        el.play = function () { this.paused = false; this.playCalls++; h.audioEl = this; return Promise.resolve(); };
        el.pause = function () { this.paused = true; this.pauseCalls++; };
        h.audioEl = el;
      }
      return el;
    },
    addEventListener() {},
  };
  const oscs = [];
  class FakeAudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; h.ctxCount = (h.ctxCount || 0) + 1; }
    resume() { return Promise.resolve(); }
    createOscillator() {
      const o = { type: '', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, start() { oscs.push(o); }, stop() {} };
      return o;
    }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
    createBiquadFilter() { return { type: '', frequency: { setValueAtTime() {} }, connect() {} }; }
  }
  const window = { LiveMesh: L, matchMedia: () => ({ matches: false }), AudioContext: FakeAudioContext };
  const fetchClock = async (url) => {
    if (String(url).startsWith('/clock')) h.clockFetches++;
    return { ok: true, headers: { get: () => new Date(at).toUTCString() }, json: async () => JSON.parse(JSON.stringify(h.payload)) };
  };
  const setTimer = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  class FakeDate extends Date { static now() { return h.now; } }
  new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'Date', pageScript())(
    window, document, fetchClock, setTimer, id => timers.delete(id), FakeDate,
  );
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
  await settle();
  h.box = box;
  h.oscs = oscs;
  h.button = () => [...box.children].find(el => el.tag === 'button' && el.className === 'earpiece-audio');
  h.click = async () => {
    const btn = h.button();
    assert.ok(btn, 'audio button rendered');
    for (const fn of box.listeners.click || []) fn({ target: btn });
    await settle();
  };
  h.repoll = async () => {
    const entry = [...timers].find(([, t]) => t.fn.name === 'pollEarpiece');
    assert.ok(entry, 'poll scheduled');
    timers.delete(entry[0]);
    await entry[1].fn();
    await settle();
  };
  h.tick = (ms) => {
    h.now += ms;
    const entry = [...timers].find(([, t]) => t.fn.name === 'paintStep');
    if (!entry) return;
    timers.delete(entry[0]);
    entry[1].fn();
  };
  return h;
}

const META = (ch) => ({ url: '/clock/audio', mime: 'audio/mpeg', bytes: 100, sha256: ch.repeat(64), updatedAt: '2026-12-28T17:04:00.000Z' });

test('#earpiece renders one paused play toggle that survives polls and plays embedded audio', async () => {
  const h = await bootPage({ audio: META('a') });
  assert.equal(h.box.hidden, false);
  const btn = h.button();
  assert.ok(btn, 'play/mute button rendered');
  assert.equal([...h.box.children].filter(el => el.tag === 'button').length, 1, 'exactly one toggle');
  assert.equal(btn.getAttribute('aria-pressed'), 'false', 'starts paused/muted');
  assert.match(btn.getAttribute('aria-label'), /^Play/);
  assert.equal(btn.textContent, '\u25b6');
  assert.equal(h.audioEl, undefined, 'no audio element before a click');
  const link = [...h.box.children].find(el => el.tag === 'a');
  assert.ok(link && link.href === 'https://youtu.be/mh4AQkw4Jjc', 'YouTube stays a plain credit link');
  assert.equal([...h.box.children].some(el => el.tag === 'iframe'), false);

  await h.repoll();
  assert.equal(h.button(), btn, 'poll re-render keeps the same button node');

  await h.click();
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.match(btn.getAttribute('aria-label'), /^Pause/);
  assert.ok(h.audioEl, 'audio element created on click');
  assert.equal(h.audioEl.src, '/clock/audio?v=' + 'a'.repeat(64));
  assert.equal(h.audioEl.loop, true);
  assert.equal(h.audioEl.paused, false);
  assert.equal(h.oscs.length, 0, 'embedded audio, no synth');

  await h.click();
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.equal(h.audioEl.paused, true);
});

test('HTMLCollection children: bars + link stay and playback survives later polls and ticks (bifrost#238 review 6533821219)', async () => {
  const h = await bootPage({ audio: META('a') });
  assert.equal(typeof h.box.children.indexOf, 'undefined', 'fake children is a collection, not an Array');
  assert.equal(h.box.hidden, false, 'first render with an https href does not throw');
  const order = () => [...h.box.children].map(el => el.tag === 'span' ? el.className.split(' ')[0] : el.tag);
  assert.ok(order().includes('earpiece-bars'), 'bars rendered');
  assert.ok([...h.box.children].some(el => el.tag === 'a'), 'link rendered');
  await h.click();
  assert.equal(h.audioEl.paused, false);
  for (let i = 0; i < 3; i++) {
    await h.repoll();
    h.tick(125);
    assert.equal(h.box.hidden, false, 'poll ' + (i + 1) + ' keeps the strip');
    assert.equal(h.audioEl.paused, false, 'poll ' + (i + 1) + ' keeps playback');
    assert.equal(h.button().getAttribute('aria-pressed'), 'true');
  }
  const o = order();
  assert.ok(o.indexOf('earpiece-bars') < o.indexOf('a') && o.indexOf('a') < o.indexOf('button'), 'order bars, link, button: ' + o.join(','));
  h.payload = { ...h.payload, state: { ...h.payload.state, syncopation: { accents: [1, 0.5, 0.2, 0.9] } } };
  await h.repoll();
  assert.equal(h.box.hidden, false, 'new accents re-render the bars without throwing');
  assert.equal(h.audioEl.paused, false);
  const o2 = order();
  assert.ok(o2.indexOf('earpiece-bars') < o2.indexOf('a') && o2.indexOf('a') < o2.indexOf('button'), 'order kept after bars swap: ' + o2.join(','));
});

test('embedded audio swaps source on a new sha256 and pauses and rewinds when stopped', async () => {
  const h = await bootPage({ audio: META('a') });
  await h.click();
  assert.equal(h.audioEl.paused, false);
  h.payload = { ...h.payload, audio: META('b') };
  await h.repoll();
  assert.equal(h.audioEl.src, '/clock/audio?v=' + 'b'.repeat(64), 'new mix swapped in');
  assert.equal(h.audioEl.paused, false, 'kept playing because it was on');
  assert.equal(h.button().getAttribute('aria-pressed'), 'true');

  h.audioEl.currentTime = 12;
  h.payload = { state: { ...h.payload.state, playing: false }, audio: META('b') };
  await h.repoll();
  assert.equal(h.box.hidden, true, 'strip hidden on playing: false');
  assert.equal(h.audioEl.paused, true, 'paused on stop');
  assert.equal(h.audioEl.currentTime, 0, 'rewound on stop');
});

test('with no uploaded audio the toggle falls back to the Web Audio beat synth', async () => {
  const h = await bootPage({ audio: null });
  const btn = h.button();
  assert.ok(btn);
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  for (let i = 0; i < 4; i++) h.tick(125);
  assert.equal(h.oscs.length, 0, 'silent while paused');
  await h.click();
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.equal(h.ctxCount, 1, 'AudioContext created in the click');
  assert.equal(h.audioEl, undefined, 'no <audio> without uploaded audio');
  const before = h.oscs.length;
  for (let i = 0; i < 8; i++) h.tick(125);
  assert.ok(h.oscs.length > before, 'synth plays on accent transitions');
  await h.click();
  const muted = h.oscs.length;
  for (let i = 0; i < 8; i++) h.tick(125);
  assert.equal(h.oscs.length, muted, 'silent after pausing');
});

test('the page script wires the audio test and never uses innerHTML for the strip', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /tests\/earpiece-audio\.test\.mjs/);
  const script = pageScript();
  assert.equal(script.includes('innerHTML'), false);
  assert.match(script, /\/clock\/audio\?v=/);
});
