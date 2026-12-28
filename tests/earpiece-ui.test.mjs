// Earpiece Pass 2 (xray#607): strict YouTube track link + title, and the board pulse strip.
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
const beat = (extra = {}) => ({ bpm: 120, meter: '4/4', bar: 3, beat: 2, section: 'verse', playing: true, ...extra });
const bearer = tok => ({ Authorization: 'Bearer ' + tok });

function start(extra = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'earpiece-pass2-'));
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

test('youtubeUrl and title are accepted and returned on GET /clock', async () => {
  const srv = start();
  try {
    await srv.ready;
    for (const youtubeUrl of ['https://youtu.be/mh4AQkw4Jjc', 'https://www.youtube.com/watch?v=mh4AQkw4Jjc', 'https://youtube.com/watch?v=mh4AQkw4Jjc']) {
      const posted = await post(srv.base, beat({ youtubeUrl, title: 'Temperature City' }));
      assert.equal(posted.status, 200, youtubeUrl);
      assert.equal(posted.json.state.youtubeUrl, 'https://youtu.be/mh4AQkw4Jjc');
      assert.equal(posted.json.state.title, 'Temperature City');
      const got = await (await fetch(srv.base + '/clock')).json();
      assert.equal(got.state.youtubeUrl, 'https://youtu.be/mh4AQkw4Jjc');
      assert.equal(got.state.title, 'Temperature City');
    }
    const timed = await post(srv.base, beat({ youtubeUrl: 'https://youtu.be/mh4AQkw4Jjc?t=12&si=abc_1' }));
    assert.equal(timed.status, 200);
    assert.equal(timed.json.state.youtubeUrl, 'https://youtu.be/mh4AQkw4Jjc');
    assert.equal(timed.json.state.title, 'Now playing');
  } finally { await stop(srv); }
});

test('invalid or malicious youtubeUrl is rejected with 400', async () => {
  const srv = start();
  try {
    await srv.ready;
    const bad = [
      'javascript:alert(1)',
      'http://youtu.be/mh4AQkw4Jjc',
      'https://evil.example/watch?v=mh4AQkw4Jjc',
      'https://youtu.be/short',
      'https://youtu.be/mh4AQkw4Jjc#frag',
      'https://youtu.be/../mh4AQkw4Jjc',
      'https://youtu.be/mh4AQkw4Jjc<script>',
      'https://www.youtube.com/embed/mh4AQkw4Jjc',
      'https://youtu.be/mh4AQkw4Jjcx',
    ];
    for (const youtubeUrl of bad) {
      const res = await post(srv.base, beat({ youtubeUrl }));
      assert.equal(res.status, 400, youtubeUrl);
    }
    const longTitle = await post(srv.base, beat({ title: 'x'.repeat(81) }));
    assert.equal(longTitle.status, 400);
    const ctrl = await post(srv.base, beat({ title: 'bad\u0007title' }));
    assert.equal(ctrl.status, 400);
  } finally { await stop(srv); }
});

test('forbidden raw-audio and url keys are still rejected with 400', async () => {
  const srv = start();
  try {
    await srv.ready;
    for (const k of ['audio', 'pcm', 'wav', 'url', 'clipUrl', 'stems']) {
      const res = await post(srv.base, beat({ [k]: 'https://youtu.be/mh4AQkw4Jjc', youtubeUrl: 'https://youtu.be/mh4AQkw4Jjc' }));
      assert.equal(res.status, 400, k);
    }
  } finally { await stop(srv); }
});

test('board pulse renderer uses safe DOM links and polls GET /clock', () => {
  const html = fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8');
  const live = fs.readFileSync(path.join(APP, 'public', 'live.js'), 'utf8');
  assert.match(html, /id="earpiece"/);
  assert.match(html, /fetch\('\/clock'/);
  assert.match(html, /createElement\('a'\)/);
  assert.match(html, /noopener noreferrer/);
  assert.match(html, /a\.textContent/);
  assert.match(live, /earpieceView/);
  const start = html.indexOf('id="earpiece"');
  const scriptAt = html.indexOf("getElementById('earpiece')");
  assert.ok(scriptAt > 0);
  const chunk = html.slice(scriptAt, scriptAt + 4500);
  assert.equal(chunk.includes('innerHTML'), false, 'earpiece renderer must not use innerHTML');
  assert.ok(start > 0);
});

test('earpieceView shows a playing track however old and hides only stopped ones (#235)', async () => {
  const live = fs.readFileSync(path.join(APP, 'public', 'live.js'), 'utf8');
  const box = {};
  new Function('globalThis', live)(box);
  const L = box.LiveMesh;
  assert.equal(typeof L.earpieceView, 'function');
  const now = Date.parse('2026-12-28T12:00:00.000Z');
  const fresh = {
    state: {
      playing: true, updatedAt: '2026-12-28T11:59:55.000Z', wave: 'W12', bpm: 120, meter: '4/4',
      bar: 3, beat: 2, section: 'verse', kick: true, drop: false,
      syncopation: { accents: [0.2, 1, 0.5], offbeatRatio: 0.4, phase: 0.1 },
      youtubeUrl: 'https://youtu.be/mh4AQkw4Jjc', title: 'Temperature City',
    },
  };
  const view = L.earpieceView(fresh, now);
  assert.ok(view);
  assert.equal(view.href, 'https://youtu.be/mh4AQkw4Jjc');
  assert.equal(view.title, 'Temperature City');
  assert.equal(view.wave, 'W12');
  assert.deepEqual(view.accents, [0.2, 1, 0.5]);
  assert.equal(view.kick, true);
  assert.equal(L.earpieceView({ state: { ...fresh.state, playing: false } }, now), null);
  // #235: 30 s old (past the old 20 s freshness window) still shows; the track holds until replaced or stopped.
  const old = L.earpieceView({ state: { ...fresh.state, updatedAt: '2026-12-28T11:59:30.000Z' } }, now);
  assert.ok(old, 'an older playing track stays visible');
  assert.equal(old.title, 'Temperature City');
  assert.equal(L.earpieceHref('javascript:alert(1)'), '');
  assert.equal(L.earpieceHref('https://evil.example/watch?v=mh4AQkw4Jjc'), '');
  const unsafe = L.earpieceView({ state: { ...fresh.state, youtubeUrl: 'javascript:alert(1)' } }, now);
  assert.equal(unsafe.href, '');
});

test('a playing track never hides by age, and beat phase uses the server clock (#235)', async () => {
  const live = fs.readFileSync(path.join(APP, 'public', 'live.js'), 'utf8');
  const box = {};
  new Function('globalThis', live)(box);
  const L = box.LiveMesh;
  assert.equal(L.EARPIECE_FRESH_MS, undefined, 'no live freshness window (#235)');
  const posted = Date.parse('2026-12-28T12:00:00.000Z');
  const state = { playing: true, updatedAt: '2026-12-28T12:00:00.000Z', bpm: 120, meter: '4/4', bar: 1, beat: 1, section: 'verse' };
  // A beat sampled just after a poll is still shown when the next poll lands.
  const view = L.earpieceView({ state }, posted + L.EARPIECE_POLL_MS);
  assert.ok(view, 'beat must still show at the next poll');
  assert.ok(L.earpieceView({ state }, posted + 5 * 60000), 'beat still shows 5 minutes later');
  assert.equal(view.beatMs, 500, 'bars pulse at 60/bpm between polls');
  // A viewer whose clock is 60s fast still sees a fresh beat: the page measures against the server Date header.
  const skewedClient = posted + 60000;
  const srvNow = L.earpieceServerNow('Mon, 28 Dec 2026 12:00:02 GMT', skewedClient);
  assert.equal(srvNow, posted + 2000);
  assert.ok(L.earpieceView({ state }, srvNow));
  // Age no longer hides a track; the server Date header still corrects the beat phase via clockSkew.
  assert.ok(L.earpieceView({ state }, skewedClient));
  assert.equal(L.earpieceServerNow('', 123), 123);
  assert.equal(L.earpieceServerNow('garbage', 123), 123);
});

test('earpieceStep advances bar and beat by elapsed time at bpm', async () => {
  const live = fs.readFileSync(path.join(APP, 'public', 'live.js'), 'utf8');
  const box = {};
  new Function('globalThis', live)(box);
  const L = box.LiveMesh;
  assert.equal(typeof L.earpieceStep, 'function');
  const updatedAt = '2026-12-28T12:00:00.000Z';
  const at = Date.parse(updatedAt);
  const state = {
    playing: true, updatedAt, bpm: 120, meter: '4/4', bar: 3, beat: 2,
    syncopation: { accents: [0.1, 0.2, 0.9, 0.4], offbeatRatio: 0.3, phase: 0 },
  };
  const start = L.earpieceStep(state, at);
  assert.equal(start.active, true);
  assert.equal(start.beatMs, 500);
  assert.equal(start.bar, 3);
  assert.equal(start.beat, 2);
  assert.equal(start.activeAccent, 1);

  const one = L.earpieceStep(state, at + 500);
  assert.equal(one.bar, 3);
  assert.equal(one.beat, 3);
  assert.equal(one.activeAccent, 2);

  const wrap = L.earpieceStep(state, at + 1500);
  assert.equal(wrap.bar, 4);
  assert.equal(wrap.beat, 1);
  assert.equal(wrap.activeAccent, 0);

  const phased = L.earpieceStep({ ...state, positionMs: 250 }, at + 250);
  assert.equal(phased.beat, 3);
  assert.ok(phased.phase < 0.05);

  assert.equal(L.earpieceStep({ ...state, playing: false }, at + 100).active, false);
  assert.equal(L.earpieceStep({ ...state, playing: false }, at + 100).reason, 'stopped');
  // #235: no stale cutoff; 5 minutes on, the step is still active and keeps advancing beats.
  const later = L.earpieceStep(state, at + 5 * 60000);
  assert.equal(later.active, true);
  assert.equal(later.bar, 153);
  assert.equal(later.beat, 2);

  const slow = L.earpieceStep({ ...state, bpm: 20 }, at);
  assert.equal(slow.beatMs, 3000);
  const fast = L.earpieceStep({ ...state, bpm: 300 }, at);
  assert.equal(fast.beatMs, 200);
});

test('beat pulse uses CSS beat duration, stops when hidden, and does not spin on animation frames', () => {
  const html = fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8');
  const live = fs.readFileSync(path.join(APP, 'public', 'live.js'), 'utf8');
  assert.match(live, /earpieceStep/);
  assert.match(html, /--earpiece-beat-ms/);
  assert.match(html, /earpiece-breathe/);
  assert.match(html, /visibilitychange/);
  assert.match(html, /prefers-reduced-motion/);
  assert.match(html, /EARPIECE_PLAY_POLL_MS/);
  const scriptAt = html.indexOf("getElementById('earpiece')");
  const chunk = html.slice(scriptAt, scriptAt + 7000);
  assert.equal(chunk.includes('requestAnimationFrame'), false);
  assert.equal(chunk.includes('innerHTML'), false);
});

test('earpieceView output drives earpieceStep and lights accent bars in the page', async () => {
  const live = fs.readFileSync(path.join(APP, 'public', 'live.js'), 'utf8');
  const html = fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8');
  const root = {};
  new Function('globalThis', live)(root);
  const L = root.LiveMesh;
  const updatedAt = '2026-12-28T12:00:00.000Z';
  const at = Date.parse(updatedAt);
  const state = {
    playing: true, updatedAt, bpm: 120, meter: '4/4', bar: 3, beat: 2, positionMs: 0,
    syncopation: { accents: [0.1, 0.2, 0.9, 0.4], offbeatRatio: 0.3, phase: 0 },
  };
  const payload = { state };
  const view = L.earpieceView(payload, at);
  assert.ok(view);
  assert.equal(view.syncopation, undefined);
  const expected = [[0, 3, 1], [500, 3, 2], [1000, 3, 3], [1500, 4, 0], [2000, 4, 1]];
  for (const [elapsed, bar, accent] of expected) {
    const step = L.earpieceStep(view, at + elapsed);
    assert.equal(step.active, true);
    assert.ok(step.activeAccent >= 0, 'view accents must select an active accent');
    assert.equal(step.activeAccent, accent);
    assert.equal(step.accentCount, 4);
    assert.equal(step.bar, bar);
    assert.deepEqual(L.earpieceStep(state, at + elapsed), step, 'raw server state uses the same accents');
  }
  assert.equal(L.earpieceStep({ ...view, accents: [] }, at).activeAccent, -1);
  assert.equal(L.earpieceStep({ ...state, accents: [1] }, at).activeAccent, 0, 'top-level accents take precedence');
  const empty = L.earpieceView({ state: { ...state, syncopation: undefined } }, at);
  assert.equal(L.earpieceStep(empty, at).activeAccent, -1);

  // Run the actual page script so the assertion covers the DOM class users see.
  const marker = html.indexOf("getElementById('earpiece')");
  const scriptStart = html.lastIndexOf('<script>', marker) + '<script>'.length;
  const script = html.slice(scriptStart, html.indexOf('</script>', marker));
  class Element {
    constructor(tag) {
      this.tag = tag; this.children = []; this.className = ''; this.hidden = false;
      this.style = { setProperty() {}, removeProperty() {} };
    }
    get firstChild() { return this.children[0] || null; }
    appendChild(child) { this.children.push(child); return child; }
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); return child; }
    setAttribute() {}
  }
  const box = new Element('div');
  let now = at;
  let nextTimer = 1;
  const timers = new Map();
  const calls = [];
  const pageL = {
    ...L,
    earpieceStep(input, time) {
      const result = L.earpieceStep(input, time);
      calls.push({ input, result });
      return result;
    },
  };
  const document = {
    hidden: false,
    getElementById: id => id === 'earpiece' ? box : null,
    createElement: tag => new Element(tag),
    addEventListener() {},
  };
  const window = { LiveMesh: pageL, matchMedia: () => ({ matches: false }) };
  const fetchClock = async () => ({
    ok: true,
    headers: { get: () => new Date(at).toUTCString() },
    json: async () => payload,
  });
  const setTimer = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  class FakeDate extends Date { static now() { return now; } }
  new Function('window', 'document', 'fetch', 'setTimeout', 'clearTimeout', 'Date', script)(
    window, document, fetchClock, setTimer, id => timers.delete(id), FakeDate,
  );
  for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve));
  const bars = box.children.find(el => el.className.startsWith('earpiece-bars'));
  assert.ok(bars, 'page renders accent bars');
  assert.equal(bars.children.length, 4);
  for (const [index, [elapsed, , accent]] of expected.entries()) {
    if (index > 0) {
      now = at + elapsed;
      const entry = [...timers].find(([, timer]) => timer.fn.name === 'paintStep');
      assert.ok(entry, 'page schedules the next paint');
      timers.delete(entry[0]);
      entry[1].fn();
    }
    const call = calls.at(-1);
    assert.ok(call);
    assert.deepEqual(call.input.accents, view.accents);
    assert.equal(call.result.activeAccent, accent);
    assert.deepEqual(bars.children.map(el => el.className), [0, 1, 2, 3].map(i => i === accent ? 'on' : ''));
  }
});
