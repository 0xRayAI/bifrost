// Earpiece persistence (#235): the current track stays visible until a newer POST /clock replaces it or
// playing: false stops it (Live and Replay), and the server restores it across restarts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clockEnv } from './clock-env.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const key = () => 'k-' + crypto.randomBytes(12).toString('hex');
const K = { sound: key(), forge: key() };
const YT = 'https://youtu.be/mh4AQkw4Jjc';
const YT2 = 'https://youtu.be/dQw4w9WgXcQ';
const MIN = 60000;
const beat = (extra = {}) => ({
  bpm: 120, meter: '4/4', bar: 3, beat: 2, section: 'verse', playing: true, positionMs: 0,
  syncopation: { accents: [0.1, 0.2, 0.9, 0.4], offbeatRatio: 0.3, phase: 0 },
  ...extra,
});

function loadLive() {
  const root = {};
  new Function('globalThis', fs.readFileSync(path.join(APP, 'public', 'live.js'), 'utf8'))(root);
  return root.LiveMesh;
}
function pageScript() {
  const html = fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8');
  const marker = html.indexOf("getElementById('earpiece')");
  const start = html.lastIndexOf('<script>', marker) + '<script>'.length;
  return html.slice(start, html.indexOf('<\/script>', marker));
}
class Element {
  constructor(tag) {
    this.tag = tag; this.children = []; this.className = ''; this.hidden = false; this.textContent = '';
    this.style = { setProperty() {}, removeProperty() {} };
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(child) { this.children.push(child); return child; }
  removeChild(child) { this.children.splice(this.children.indexOf(child), 1); return child; }
  setAttribute() {}
}
const metaOf = box => { const m = box.children.find(el => el.className === 'earpiece-meta'); return box.hidden || !m ? '' : m.textContent; };
const linkOf = box => box.children.find(el => el.tag === 'a') || null;
const litBars = box => { const b = box.children.find(el => String(el.className).startsWith('earpiece-bars')); return b ? b.children.map(el => el.className) : []; };

// Live page harness: GET /clock returns h.payload, the page clock is h.now.
function liveHarness(payload, now) {
  const h = { payload, now, box: new Element('div') };
  let nextTimer = 1;
  const timers = new Map();
  h.timers = timers;
  const document = { hidden: false, getElementById: id => id === 'earpiece' ? h.box : null, createElement: tag => new Element(tag), addEventListener() {} };
  const window = { LiveMesh: loadLive(), matchMedia: () => ({ matches: false }) };
  const fetchFn = async () => ({ ok: true, headers: { get: () => new Date(h.now).toUTCString() }, json: async () => h.payload });
  const setTimer = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  class FakeDate extends Date { static now() { return h.now; } }
  new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'Date', pageScript())(
    window, document, fetchFn, setTimer, id => timers.delete(id), FakeDate,
  );
  h.flush = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
  h.run = async (name) => {
    const entry = [...timers].find(([, t]) => t.fn.name === name);
    if (!entry) return false;
    timers.delete(entry[0]);
    entry[1].fn();
    await h.flush();
    return true;
  };
  // Fire every pending timer that is not a poll (the old remainMs decay timer hid the strip here).
  h.runNonPollTimers = async () => {
    for (const [id, t] of [...timers]) {
      if (t.fn.name === 'pollEarpiece' || t.fn.name === 'watchReplay') continue;
      timers.delete(id);
      t.fn();
    }
    await h.flush();
  };
  return h;
}

test('live page keeps a 5-minute-old playing track visible and stepping; playing false hides; a new track replaces', async () => {
  const t0 = Date.parse('2026-12-28T15:00:00.000Z');
  const state = { ...beat({ youtubeUrl: YT, title: 'Temperature City' }), tick: 1, updatedAt: new Date(t0).toISOString() };
  const h = liveHarness({ state }, t0 + 5 * MIN);
  await h.flush();
  assert.equal(h.box.hidden, false, 'track pushed 5 minutes ago still renders');
  assert.match(metaOf(h.box), /120 bpm/);
  assert.match(metaOf(h.box), /verse/);
  assert.equal(linkOf(h.box) && linkOf(h.box).href, YT);
  // Any leftover decay timer must not hide it.
  await h.runNonPollTimers();
  assert.equal(h.box.hidden, false, 'no decay timer hides the held track');
  // Beat-by-beat stepping continues: 500 ms at 120 BPM moves beat 2 -> 3 (plus the 5 minutes already elapsed).
  const before = metaOf(h.box);
  h.now += 500;
  assert.equal(await h.run('paintStep'), true, 'page schedules the next beat paint');
  assert.equal(h.box.hidden, false);
  assert.notEqual(metaOf(h.box), before, 'bar:beat steps between paints');
  assert.ok(litBars(h.box).some(c => c === 'on'), 'an accent bar is lit');

  // Explicit stop hides it.
  h.payload = { state: { ...state, playing: false, tick: 2, updatedAt: new Date(h.now).toISOString() } };
  assert.equal(await h.run('pollEarpiece'), true);
  assert.equal(h.box.hidden, true, 'playing: false hides the strip');

  // A new track shows and replaces.
  h.payload = { state: { ...beat({ section: 'drop', youtubeUrl: YT2, title: 'Second Track' }), tick: 3, updatedAt: new Date(h.now).toISOString() } };
  assert.equal(await h.run('pollEarpiece'), true);
  assert.equal(h.box.hidden, false, 'new track renders');
  assert.match(metaOf(h.box), /drop/);
  assert.equal(linkOf(h.box) && linkOf(h.box).textContent, 'Second Track');
});

function replayHarness(history, playhead, now) {
  const h = { history, playhead, now, box: new Element('div') };
  let nextTimer = 1;
  const timers = new Map();
  h.timers = timers;
  const document = { hidden: false, getElementById: id => id === 'earpiece' ? h.box : null, createElement: tag => new Element(tag), addEventListener() {} };
  const window = { LiveMesh: loadLive(), matchMedia: () => ({ matches: false }), bifrostReplayPlayhead: () => h.playhead };
  const fetchFn = async (url) => {
    if (String(url).startsWith('/history')) return { ok: true, json: async () => ({ events: h.history.slice() }) };
    return { ok: true, headers: { get: () => new Date(h.now).toUTCString() }, json: async () => ({ state: null }) };
  };
  const setTimer = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  class FakeDate extends Date { static now() { return h.now; } }
  new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'Date', pageScript())(
    window, document, fetchFn, setTimer, id => timers.delete(id), FakeDate,
  );
  h.flush = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
  h.watch = async () => {
    for (let n = 0; n < 2; n++) {
      const entry = [...timers].find(([, t]) => t.fn.name === 'watchReplay');
      assert.ok(entry, 'watchReplay is scheduled');
      timers.delete(entry[0]);
      entry[1].fn();
      await h.flush();
    }
  };
  return h;
}
const replayBeat = (at, extra = {}) => ({
  id: 'earpiece:' + at, kind: 'earpiece_clock', t_ct: new Date(at).toISOString(), updatedAt: new Date(at).toISOString(),
  ...beat(), ...extra,
});

test('replay keeps a track pushed 10 minutes before the playhead; a later stop hides; a later track replaces', async () => {
  const t0 = Date.parse('2026-12-28T15:37:12.000Z');
  const history = [replayBeat(t0, { youtubeUrl: YT, title: 'Temperature City' })];
  const h = replayHarness(history, t0 + 10 * MIN, t0 + 60 * MIN);
  await h.flush();
  await h.watch();
  assert.equal(h.box.hidden, false, 'track 10 minutes before the playhead still renders');
  assert.match(metaOf(h.box), /120 bpm/);
  assert.equal(linkOf(h.box) && linkOf(h.box).href, YT);
  const before = metaOf(h.box);
  h.playhead += 500;
  await h.watch();
  const paint = [...h.timers].find(([, t]) => t.fn.name === 'paintStep');
  assert.ok(paint, 'replay schedules the next beat paint');
  h.timers.delete(paint[0]);
  paint[1].fn();
  await h.flush();
  assert.equal(h.box.hidden, false);
  assert.notEqual(metaOf(h.box), before, 'replay steps bar:beat as the playhead moves');
  assert.ok(litBars(h.box).some(c => c === 'on'), 'an accent bar is lit in replay');

  // Pure selector agrees.
  const L = loadLive();
  const picked = L.earpieceReplayState(history, t0 + 10 * MIN);
  assert.ok(picked && picked.state.playing === true);
  assert.equal(L.earpieceStep(L.earpieceView(picked, t0 + 10 * MIN), t0 + 10 * MIN).active, true);

  // A later stop hides at and after its timestamp.
  history.push(replayBeat(t0 + 11 * MIN, { playing: false }));
  h.now += 20000;   // past the 15 s Replay history refresh TTL
  h.playhead = t0 + 12 * MIN;
  await h.watch();
  assert.equal(h.box.hidden, true, 'playing: false hides in replay');
  h.playhead = t0 + 40 * MIN;
  await h.watch();
  assert.equal(h.box.hidden, true, 'stays hidden after the stop');

  // A later track replaces and holds.
  history.push(replayBeat(t0 + 41 * MIN, { section: 'drop', youtubeUrl: YT2, title: 'Second Track' }));
  h.now += 20000;
  h.playhead = t0 + 55 * MIN;
  await h.watch();
  assert.equal(h.box.hidden, false, 'later track renders');
  assert.match(metaOf(h.box), /drop/);
  assert.equal(linkOf(h.box) && linkOf(h.box).textContent, 'Second Track');
});

// ---- server persistence ----
function start(data, extra = {}) {
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    cwd: APP,
    env: {
      ...clockEnv(),
      PORT: '0', PATH: process.env.PATH, COLLECTOR: 'off', SERVER_ROUTING: 'off', MESH_DATA_DIR: data,
      LIVE_PUBLIC: '1', LIVE_SEAT_IDS: 'forge,sound',
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'), INGEST_SECRET: crypto.randomBytes(32).toString('hex'),
      MESH_PASSWORD: 'pw-' + crypto.randomBytes(6).toString('hex'), ARCH1_LAUNCH_ENABLED: '0',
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
  if (srv.child.exitCode == null && srv.child.signalCode == null) {
    const done = new Promise(r => srv.child.once('exit', r));
    srv.child.kill();
    await done;
  }
}
async function post(base, body) {
  const res = await fetch(base + '/clock', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + K.sound }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
}
const getClock = async base => (await fetch(base + '/clock')).json();

test('POST /clock persists the current track across a server restart, with zero wakes', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'earpiece-persist-'));
  const hits = [];
  const hook = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('ok'); });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));
  const hookUrl = 'http://127.0.0.1:' + hook.address().port + '/wake';
  const env = { SEAT_WEBHOOKS: JSON.stringify({ sound: { url: hookUrl }, forge: { url: hookUrl } }) };
  let srv = start(data, env);
  try {
    await srv.ready;
    assert.equal((await getClock(srv.base)).state, null);
    const track = beat({ youtubeUrl: YT, title: 'Temperature City', section: 'drop' });
    const p = await post(srv.base, track);
    assert.equal(p.status, 200);
    const posted = p.json.state;
    assert.ok(fs.existsSync(path.join(data, 'live', 'earpiece-clock.json')), 'earpiece state written');
    await stop(srv);

    srv = start(data, env);
    await srv.ready;
    const g = await getClock(srv.base);
    assert.ok(g.state, 'track restored after restart');
    assert.equal(g.state.playing, true);
    assert.equal(g.state.bpm, 120);
    assert.equal(g.state.youtubeUrl, YT);
    assert.equal(g.state.title, 'Temperature City');
    assert.deepEqual(g.state.syncopation, track.syncopation);
    assert.equal(g.state.updatedAt, posted.updatedAt, 'original beat time kept, so beats keep stepping from it');
    assert.equal(g.state.tick, posted.tick);
    assert.match(srv.logs(), /earpiece: restored current track from file/);
    // Tick keeps increasing after restore.
    const next = await post(srv.base, beat({ bar: 4 }));
    assert.equal(next.json.state.tick, posted.tick + 1);

    // An explicit stop persists too.
    assert.equal((await post(srv.base, beat({ playing: false }))).status, 200);
    await stop(srv);
    srv = start(data, env);
    await srv.ready;
    assert.equal((await getClock(srv.base)).state.playing, false, 'stop survives restart');

    // Archive fallback: no saved file, restore from the latest earpiece_clock row.
    await stop(srv);
    fs.rmSync(path.join(data, 'live', 'earpiece-clock.json'));
    assert.equal((await postOnFresh(data, env, beat({ youtubeUrl: YT2, title: 'Second Track' }))), 200);
    fs.rmSync(path.join(data, 'live', 'earpiece-clock.json'));
    srv = start(data, env);
    await srv.ready;
    const f = await getClock(srv.base);
    assert.equal(f.state && f.state.title, 'Second Track', 'archive fallback restores latest track');
    assert.match(srv.logs(), /earpiece: restored current track from archive/);
    await new Promise(r => setTimeout(r, 500));
    assert.deepEqual(hits, [], 'no webhook wakes from clock posts or restores');
  } finally {
    await stop(srv);
    await new Promise(r => hook.close(r));
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});

async function postOnFresh(data, env, body) {
  const s = start(data, env);
  try {
    await s.ready;
    return (await post(s.base, body)).status;
  } finally { await stop(s); }
}
