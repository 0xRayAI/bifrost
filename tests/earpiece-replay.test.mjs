// Earpiece Replay (#231): POST /clock archives compact earpiece_clock events, and Replay plays them at the playhead.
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
const INGEST = crypto.randomBytes(32).toString('hex');
const YT = 'https://youtu.be/mh4AQkw4Jjc';
const beat = (extra = {}) => ({
  bpm: 120, meter: '4/4', bar: 3, beat: 2, section: 'verse', playing: true,
  syncopation: { accents: [0.1, 0.2, 0.9, 0.4], offbeatRatio: 0.3, phase: 0 },
  ...extra,
});
const bearer = tok => ({ Authorization: 'Bearer ' + tok });

function start(extra = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'earpiece-replay-'));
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
  return { child, data, ready, get base() { return baseOf(); } };
}

async function stop(srv) {
  if (!srv) return;
  if (srv.child.exitCode == null && srv.child.signalCode == null) {
    const done = new Promise(r => srv.child.once('exit', r));
    srv.child.kill();
    await done;
  }
  fs.rmSync(srv.data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

async function post(base, body) {
  const res = await fetch(base + '/clock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...bearer(K.sound) },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
}

function chicagoDay(ms = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

async function historyEarpiece(base) {
  const res = await fetch(base + '/history?date=' + chicagoDay());
  assert.equal(res.status, 200);
  const body = await res.json();
  return (body.events || []).filter(e => e && e.kind === 'earpiece_clock');
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const f = path.join(dir, name);
    if (fs.statSync(f).isDirectory()) walkFiles(f, out);
    else out.push(f);
  }
  return out;
}

test('POST /clock archives a compact sanitized earpiece event, throttles steady beats, and fires no inbox or wake', async () => {
  const hits = [];
  const hook = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('ok'); });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));
  const hookUrl = 'http://127.0.0.1:' + hook.address().port + '/wake';
  const srv = start({ SEAT_WEBHOOKS: JSON.stringify({ sound: { url: hookUrl }, forge: { url: hookUrl } }) });
  try {
    await srv.ready;
    const first = await post(srv.base, beat({ youtubeUrl: YT, title: 'Temperature City', positionMs: 0 }));
    assert.equal(first.status, 200);
    for (let i = 0; i < 6; i++) {
      const r = await post(srv.base, beat({ youtubeUrl: YT, title: 'Temperature City', bar: 3, beat: (i % 4) + 1, positionMs: 100 * i }));
      assert.equal(r.status, 200);
    }
    const changed = await post(srv.base, beat({ youtubeUrl: YT, title: 'Temperature City', section: 'drop', drop: true }));
    assert.equal(changed.status, 200);
    const stopped = await post(srv.base, beat({ youtubeUrl: YT, title: 'Temperature City', section: 'drop', playing: false }));
    assert.equal(stopped.status, 200);

    const rows = await historyEarpiece(srv.base);
    assert.ok(rows.length >= 3, 'first beat, section change, and stop are archived');
    assert.ok(rows.length <= 4, 'rapid identical steady beats are throttled, got ' + rows.length);
    const track = rows.find(e => e.youtubeUrl === YT && e.playing === true && e.section === 'verse');
    assert.ok(track, 'youtube track is archived');
    assert.equal(track.title, 'Temperature City');
    assert.equal(track.bpm, 120);
    assert.equal(track.meter, '4/4');
    assert.equal(track.section, 'verse');
    assert.ok(Array.isArray(track.syncopation && track.syncopation.accents));
    assert.equal(track.syncopation.accents.length, 4);
    assert.ok(rows.some(e => e.section === 'drop' && e.drop === true));
    assert.ok(rows.some(e => e.playing === false));
    for (const row of rows) {
      for (const k of Object.keys(row)) {
        assert.equal(/secret|token|password|authorization|room|audio|pcm/i.test(k), false, 'private field leaked: ' + k);
      }
    }
    await new Promise(r => setTimeout(r, 400));
    assert.deepEqual(hits, [], 'no webhook wakes from earpiece history writes');
    const inboxish = walkFiles(srv.data).filter(f => /inbox/i.test(f) && fs.statSync(f).size > 0);
    assert.deepEqual(inboxish, [], 'no inbox lines from clock beats');
    const feed = await (await fetch(srv.base + '/live-events.json')).json();
    assert.equal((feed.events || []).some(e => e.kind === 'earpiece_clock'), false, 'earpiece history stays off the live feed');
  } finally {
    await stop(srv);
    await new Promise(r => hook.close(r));
  }
});

function loadLive() {
  const live = fs.readFileSync(path.join(APP, 'public', 'live.js'), 'utf8');
  const root = {};
  new Function('globalThis', live)(root);
  return root.LiveMesh;
}

test('replay playhead selects the earpiece beat at t and hides before it or after stop', () => {
  const L = loadLive();
  assert.equal(typeof L.earpieceReplayState, 'function');
  const t0 = Date.parse('2026-12-28T15:37:12.000Z');
  const events = [
    { id: 'earpiece:1', kind: 'earpiece_clock', t_ct: new Date(t0).toISOString(), updatedAt: new Date(t0).toISOString(),
      bpm: 120, meter: '4/4', bar: 3, beat: 2, section: 'drop', playing: true, positionMs: 0,
      youtubeUrl: YT, title: 'Temperature City', wave: 'W17',
      syncopation: { accents: [0.1, 0.2, 0.9, 0.4], offbeatRatio: 0.3, phase: 0 } },
    { id: 'earpiece:2', kind: 'earpiece_clock', t_ct: new Date(t0 + 8000).toISOString(), updatedAt: new Date(t0 + 8000).toISOString(),
      bpm: 120, meter: '4/4', bar: 7, beat: 1, section: 'drop', playing: false },
    { id: 'other', kind: 'seat_turn', t_ct: new Date(t0 + 1000).toISOString() },
  ];
  assert.equal(L.earpieceReplayState(events, t0 - 1), null, 'before the beat');
  const mid = L.earpieceReplayState(events, t0 + 1500);
  assert.ok(mid && mid.state.playing === true);
  assert.equal(mid.state.section, 'drop');
  assert.equal(mid.state.youtubeUrl, YT);
  assert.equal(mid.state.title, 'Temperature City');
  const view = L.earpieceView(mid, t0 + 1500);
  assert.ok(view, 'replay view survives past the live 20s window');
  assert.equal(view.href, YT);
  assert.equal(view.title, 'Temperature City');
  const step = L.earpieceStep(view, t0 + 1500);
  assert.equal(step.active, true);
  assert.ok(step.activeAccent >= 0);
  assert.equal(L.earpieceReplayState(events, t0 + 8000), null, 'playing false hides');
  assert.equal(L.earpieceReplayState(events, t0 + 8000 + 10), null);
  const later = L.earpieceReplayState(events, t0 + L.EARPIECE_REPLAY_GAP_MS + 1);
  assert.equal(later, null, 'after playing false the strip stays hidden however late');
  // #235: without the stop event, the playing beat holds 10 minutes later (past the old 180 s gap).
  const held = L.earpieceReplayState([events[0]], t0 + 10 * 60000);
  assert.ok(held && held.state.playing === true, 'playing track holds past the old replay gap');
});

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

function pageScript() {
  const html = fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8');
  const marker = html.indexOf("getElementById('earpiece')");
  const scriptStart = html.lastIndexOf('<script>', marker) + '<script>'.length;
  return html.slice(scriptStart, html.indexOf('</script>', marker));
}

test('replay page renders the earpiece strip from history at the playhead and restores live clock after', async () => {
  const L = loadLive();
  const t0 = Date.parse('2026-12-28T15:37:12.000Z');
  const history = [
    { id: 'earpiece:1', kind: 'earpiece_clock', t_ct: new Date(t0).toISOString(), updatedAt: new Date(t0).toISOString(),
      bpm: 120, meter: '4/4', bar: 3, beat: 2, section: 'drop', playing: true, positionMs: 0,
      youtubeUrl: YT, title: 'Temperature City',
      syncopation: { accents: [0.1, 0.2, 0.9, 0.4], offbeatRatio: 0.3, phase: 0 } },
    { id: 'earpiece:2', kind: 'earpiece_clock', t_ct: new Date(t0 + 4000).toISOString(), updatedAt: new Date(t0 + 4000).toISOString(),
      bpm: 120, meter: '4/4', bar: 5, beat: 1, section: 'drop', playing: false },
  ];
  const box = new Element('div');
  let playhead = t0 - 5000;
  let nextTimer = 1;
  const timers = new Map();
  const document = {
    hidden: false,
    getElementById: id => id === 'earpiece' ? box : null,
    createElement: tag => new Element(tag),
    addEventListener() {},
  };
  const window = {
    LiveMesh: L,
    matchMedia: () => ({ matches: false }),
    bifrostReplayPlayhead: () => playhead,
  };
  const fetchFn = async (url) => {
    const u = String(url);
    if (u.startsWith('/history')) return { ok: true, json: async () => ({ events: history }) };
    return {
      ok: true,
      headers: { get: () => new Date(t0).toUTCString() },
      json: async () => ({ state: null }),
    };
  };
  const setTimer = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  class FakeDate extends Date { static now() { return t0 + 3600e3; } }
  new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'Date', pageScript())(
    window, document, fetchFn, setTimer, id => timers.delete(id), FakeDate,
  );
  const flush = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
  const runNamed = (name) => {
    const entry = [...timers].find(([, timer]) => timer.fn.name === name);
    if (!entry) return false;
    timers.delete(entry[0]);
    entry[1].fn();
    return true;
  };
  await flush();
  runNamed('watchReplay');
  await flush();
  assert.equal(box.hidden, true, 'before t0 the strip stays hidden');

  playhead = t0 + 1000;
  assert.equal(runNamed('watchReplay'), true);
  await flush();
  runNamed('watchReplay');
  await flush();
  assert.equal(box.hidden, false, 'replay shows earpiece after t0');
  const meta = box.children.find(el => el.className === 'earpiece-meta');
  assert.ok(meta);
  assert.match(meta.textContent, /120 bpm/);
  assert.match(meta.textContent, /drop/);
  const link = box.children.find(el => el.tag === 'a');
  assert.ok(link, 'youtube link rendered in replay');
  assert.equal(link.href, YT);
  assert.equal(link.textContent, 'Temperature City');
  const bars = box.children.find(el => String(el.className).startsWith('earpiece-bars'));
  assert.ok(bars, 'accent bars rendered');
  assert.ok(bars.children.some(el => el.className === 'on'), 'an accent bar is lit');

  playhead = t0 + 4500;
  runNamed('watchReplay');
  await flush();
  assert.equal(box.hidden, true, 'after playing false the strip hides');

  playhead = null;
  runNamed('watchReplay');
  await flush();
  assert.equal(box.hidden, true, 'leaving replay restores live clock, which is stale here');
});

function replayHarness(initial, initialPlayhead, initialFailure = null) {
  const L = loadLive();
  const t0 = Date.parse('2026-12-28T15:37:12.000Z');
  const h = {
    t0, now: t0 + 3600e3, playhead: initialPlayhead ?? t0 + 1000,
    history: initial, failure: initialFailure, requests: [], pending: null,
    box: new Element('div'),
  };
  let nextTimer = 1;
  const timers = new Map();
  const document = {
    hidden: false,
    getElementById: id => id === 'earpiece' ? h.box : null,
    createElement: tag => new Element(tag),
    addEventListener() {},
  };
  const window = {
    LiveMesh: L,
    matchMedia: () => ({ matches: false }),
    bifrostReplayPlayhead: () => h.playhead,
  };
  const fetchFn = async (url) => {
    const u = String(url);
    if (u.startsWith('/history')) {
      h.requests.push(u);
      if (h.pending) await h.pending;
      const day = decodeURIComponent(u.split('date=')[1] || '');
      if (h.failure && (!h.failureDay || h.failureDay === day)) {
        if (h.failure === 'network') throw new Error('network down');
        if (h.failure === 'http') return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) };
        if (h.failure === 'json') return { ok: true, json: async () => { throw new Error('bad json'); } };
        if (h.failure === 'shape') return { ok: true, json: async () => ({}) };
      }
      const events = h.history.slice();
      return { ok: true, json: async () => ({ events }) };
    }
    return {
      ok: true,
      headers: { get: () => new Date(h.now).toUTCString() },
      json: async () => ({ state: null }),
    };
  };
  const setTimer = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  class FakeDate extends Date { static now() { return h.now; } }
  new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'Date', pageScript())(
    window, document, fetchFn, setTimer, id => timers.delete(id), FakeDate,
  );
  h.flush = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
  h.tick = async (advance = 0) => {
    h.now += advance;
    const entry = [...timers].find(([, timer]) => timer.fn.name === 'watchReplay');
    assert.ok(entry, 'watchReplay is scheduled');
    timers.delete(entry[0]);
    entry[1].fn();
    await h.flush();
    // Paint again after the asynchronous history request settles.
    const next = [...timers].find(([, timer]) => timer.fn.name === 'watchReplay');
    assert.ok(next, 'watchReplay is rescheduled');
    timers.delete(next[0]);
    next[1].fn();
    await h.flush();
  };
  h.section = () => {
    const meta = h.box.children.find(el => el.className === 'earpiece-meta');
    return h.box.hidden || !meta ? '' : meta.textContent;
  };
  return h;
}

function replayBeat(at, extra = {}) {
  return {
    id: 'earpiece:' + at, kind: 'earpiece_clock',
    t_ct: new Date(at).toISOString(), updatedAt: new Date(at).toISOString(),
    ...beat(), ...extra,
  };
}

test('replay refetches history when the playhead passes the newest loaded beat', async () => {
  const t0 = Date.parse('2026-12-28T15:37:12.000Z');
  const h = replayHarness([replayBeat(t0)]);
  await h.flush();
  await h.tick();
  assert.match(h.section(), /verse/);
  const first = h.requests.length;
  assert.ok(first > 0);

  h.history.push(replayBeat(t0 + 600000, { section: 'chorus', youtubeUrl: YT, title: 'Temperature City' }));
  h.playhead = t0 + 601000;
  await h.tick(1000);
  assert.equal(h.requests.length, first, 'watcher ticks do not immediately refetch');
  await h.tick(4000);
  assert.ok(h.requests.length > first, 'passing the newest loaded beat refetches history');
  assert.match(h.section(), /chorus/);
  assert.equal(h.box.children.find(el => el.tag === 'a')?.href, YT);
});

test('replay refreshes today after a short TTL, including an initially empty history', async () => {
  const t0 = Date.parse('2026-12-28T15:37:12.000Z');
  const h = replayHarness([]);
  await h.flush();
  await h.tick();
  assert.equal(h.box.hidden, true);
  h.history.push(replayBeat(t0), replayBeat(t0 + 60000, { playing: false }));
  await h.tick(15000);
  assert.match(h.section(), /verse/, 'empty initial history is refreshed');

  // The playhead is still before the newest loaded beat, so only the TTL can trigger this refresh.
  h.history.push(replayBeat(t0 + 500, { section: 'bridge' }));
  const before = h.requests.length;
  await h.tick(1000);
  assert.equal(h.requests.length, before, 'cached history is reused before the TTL');

  let release;
  h.pending = new Promise(r => { release = r; });
  await h.tick(14000);
  const during = h.requests.length;
  assert.ok(during > before, 'today is refetched when the TTL expires');
  await h.tick(80);
  await h.tick(80);
  assert.equal(h.requests.length, during, 'no overlapping history requests');
  release();
  h.pending = null;
  await h.flush();
  await h.tick();
  assert.match(h.section(), /bridge/);
});

for (const failure of ['http', 'network', 'json', 'shape']) {
  test('replay retries history after a failed ' + failure + ' fetch', async () => {
    const t0 = Date.parse('2026-12-28T15:37:12.000Z');
    const h = replayHarness([replayBeat(t0)], t0 + 1000, failure);
    await h.flush();
    await h.tick();
    assert.equal(h.box.hidden, true);
    const first = h.requests.length;
    assert.ok(first > 0);
    await h.tick(80);
    assert.equal(h.requests.length, first, 'failed fetches are not retried on every watcher tick');

    h.failure = null;
    await h.tick(3000);
    assert.ok(h.requests.length > first, 'history is retried after failure');
    assert.match(h.section(), /verse/, 'replay renders after the retry succeeds');

    // A failed refresh keeps the previously loaded beats and retries sooner than the normal TTL.
    h.failure = failure;
    h.failureDay = chicagoDay(h.now);
    await h.tick(15000);
    assert.match(h.section(), /verse/, 'failed refresh keeps previously loaded beats');
    h.failure = null;
    h.history.push(replayBeat(t0 + 500, { section: 'outro' }));
    const failedCount = h.requests.length;
    await h.tick(3000);
    assert.ok(h.requests.length > failedCount, 'failed refresh is retried');
    assert.match(h.section(), /outro/);
  });
}

test('history day log omits earpiece_clock beats and keeps other activity', async () => {
  const html = fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8');
  const start = html.indexOf("var historySel = $('historyDay');");
  assert.ok(start >= 0, 'historyDay handler exists');
  const end = html.indexOf('function foldSaved()', start);
  assert.ok(end > start, 'historyDay handler end exists');

  const handlers = {};
  const sel = { value: '', addEventListener: (name, fn) => { handlers[name] = fn; } };
  const log = {
    children: [],
    set textContent(v) { this.children = []; },
    appendChild(child) { this.children.push(child); return child; },
  };
  const label = { textContent: 'Activity' };
  const elements = { historyDay: sel, log, activityLabel: label };
  let events = [];
  const urls = [];
  const fetchFn = async url => {
    urls.push(url);
    return { ok: true, json: async () => ({ events }) };
  };
  new Function('$', 'fetch', 'loadHistoryDays', 'appendLogRow', 'wbEl', 'lastLogKey', html.slice(start, end))(
    id => elements[id] || null,
    fetchFn,
    () => {},
    (ul, e) => ul.appendChild({ id: e.id, kind: e.kind }),
    (tag, cls, text) => ({ tag, text }),
    '',
  );
  const flush = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
  const t0 = Date.parse('2026-12-28T15:37:12.000Z');
  const at = ms => new Date(t0 + ms).toISOString();

  events = [
    { id: 'a', kind: 'seat_turn', t_ct: at(0) },
    ...Array.from({ length: 1200 }, (_, i) => replayBeat(t0 + 1000 + i)),
    { id: 'b', kind: 'seat_ack', t_ct: at(5000) },
  ];
  sel.value = '2026-12-28';
  handlers.change();
  await flush();
  assert.equal(urls[0], '/history?date=2026-12-28');
  assert.equal(label.textContent, 'History · 2026-12-28');
  assert.deepEqual(log.children.map(row => row.id), ['b', 'a']);
  assert.equal(events.length, 1202, 'source history is not mutated');

  events = [replayBeat(t0)];
  sel.value = '2026-12-27';
  handlers.change();
  await flush();
  assert.deepEqual(log.children, [{ tag: 'li', text: 'No events this day' }]);

  sel.value = '';
  handlers.change();
  assert.equal(label.textContent, 'Activity');
});
