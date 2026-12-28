// Earpiece beat clock bus (xray#607 Pass 1): GET/POST /clock, sound-only writes, 4 KiB cap, ring of 32, no wakes.
// #235: beats persist the Earpiece state to live/earpiece-clock.json (never the timed-run live/clock.json).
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
const K = { sound: key(), sound2: key(), sound3: key(), sound4: key(), forge: key(), critic: key() };
const INGEST = crypto.randomBytes(32).toString('hex');

const beat = (extra = {}) => ({ bpm: 120, meter: '4/4', bar: 1, beat: 1, section: 'verse', playing: true, ...extra });

function start(extra = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'earpiece-clock-'));
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    cwd: APP,
    env: {
      ...clockEnv(),
      PORT: '0', PATH: process.env.PATH, COLLECTOR: 'off', SERVER_ROUTING: 'off', MESH_DATA_DIR: data,
      LIVE_PUBLIC: '1', LIVE_SEAT_IDS: 'blinky,forge,critic,sound',
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'), INGEST_SECRET: INGEST,
      MESH_PASSWORD: 'pw-' + crypto.randomBytes(6).toString('hex'),
      ARCH1_LAUNCH_ENABLED: '0',
      SEAT_KEYS: JSON.stringify({
        sound: [sha(K.sound), sha(K.sound2)],
        forge: sha(K.forge),
        critic: { primary: sha(K.critic), secondary: sha(key()) },
      }),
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
  return { child, data, ready, get base() { return baseOf(); }, logs: () => logs };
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

async function post(base, body, headers = {}) {
  const res = await fetch(base + '/clock', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
}
const bearer = tok => ({ Authorization: 'Bearer ' + tok });

function snapshot(dir) {
  const out = {};
  const walk = d => {
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d).sort()) {
      const f = path.join(d, name);
      const st = fs.statSync(f);
      if (st.isDirectory()) walk(f);
      else out[path.relative(dir, f)] = sha(fs.readFileSync(f));
    }
  };
  walk(dir);
  return out;
}

// Chunked upload with no Content-Length, so only the streamed byte count can enforce the cap.
function chunkedPost(base, tok, bytes) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + '/clock');
    const req = http.request({ host: u.hostname, port: u.port, path: '/clock', method: 'POST', headers: { ...bearer(tok), 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write(bytes.subarray(0, 2048));
    req.end(bytes.subarray(2048));
  });
}

test('POST /clock accepts the steady shape and the accents syncopation shape', async () => {
  const srv = start();
  try {
    await srv.ready;
    const h = bearer(K.sound);
    for (const b of [beat(), beat({ syncopation: { accents: [0, 0.5, 1], offbeatRatio: 0.25, phase: 0 } }), beat({ meter: '7/8', beat: 7 })]) {
      assert.equal((await post(srv.base, b, h)).status, 200, JSON.stringify(b));
    }
    assert.equal((await post(srv.base, beat({ meter: '7/8', beat: 8 }), h)).status, 400);
  } finally { await stop(srv); }
});

test('GET /clock starts empty with the wave key present', async () => {
  const srv = start();
  try {
    await srv.ready;
    const res = await fetch(srv.base + '/clock');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.state, null);
    assert.deepEqual(body.ring, []);
    assert.ok('wave' in body);
    const head = await fetch(srv.base + '/clock', { method: 'HEAD' });
    assert.equal(head.status, 200);
  } finally { await stop(srv); }
});

test('POST /clock auth: 401 unauth, 403 other seats, 200 sound (single and dual key) and owner ingest', async () => {
  const srv = start();
  try {
    await srv.ready;
    assert.equal((await post(srv.base, beat())).status, 401);
    assert.equal((await post(srv.base, beat(), bearer('not-a-key'))).status, 401);
    assert.equal((await post(srv.base, beat(), { 'X-Live-Ingest': 'wrong-' + INGEST })).status, 401);
    assert.equal((await post(srv.base, beat(), bearer(K.forge))).status, 403);
    assert.equal((await post(srv.base, beat(), bearer(K.critic))).status, 403);
    const a = await post(srv.base, beat({ bar: 1 }), bearer(K.sound));
    assert.equal(a.status, 200);
    assert.equal(a.json.ok, true);
    assert.equal(a.json.state.tick, 1);
    assert.equal(a.json.state.kick, false);
    assert.equal(a.json.state.drop, false);
    assert.ok('wave' in a.json.state);
    assert.equal((await post(srv.base, beat({ bar: 2 }), bearer(K.sound2))).status, 200, 'secondary rotation key');
    const o = await post(srv.base, beat({ bar: 3, kick: true }), { 'X-Live-Ingest': INGEST });
    assert.equal(o.status, 200);
    assert.equal(o.json.state.tick, 3);
    assert.equal(o.json.state.kick, true);
    const g = await (await fetch(srv.base + '/clock')).json();
    assert.equal(g.state.bar, 3);
    assert.deepEqual(g.ring.map(e => e.tick), [1, 2, 3]);
  } finally { await stop(srv); }

  const obj = start({ SEAT_KEYS: JSON.stringify({ sound: { primary: sha(K.sound3), secondary: sha(K.sound4) }, forge: sha(K.forge) }) });
  try {
    await obj.ready;
    assert.equal((await post(obj.base, beat(), bearer(K.sound3))).status, 200, 'object primary');
    assert.equal((await post(obj.base, beat(), bearer(K.sound4))).status, 200, 'object secondary');
    assert.equal((await post(obj.base, beat(), bearer(K.sound))).status, 401, 'unconfigured key');
  } finally { await stop(obj); }

  const single = start({ SEAT_KEYS: JSON.stringify({ sound: sha(K.sound), forge: sha(K.forge) }) });
  try {
    await single.ready;
    assert.equal((await post(single.base, beat(), bearer(K.sound))).status, 200, 'single key');
  } finally { await stop(single); }
});

test('POST /clock rejects invalid payloads with 400', async () => {
  const srv = start();
  try {
    await srv.ready;
    const h = bearer(K.sound);
    const bad = [
      '{not json',
      '[]',
      beat({ bpm: 10 }),
      beat({ bpm: 301 }),
      beat({ bpm: '120' }),
      beat({ meter: 'four' }),
      beat({ meter: '0/4' }),
      beat({ bar: 0 }),
      beat({ beat: 5 }),
      beat({ section: 'solo' }),
      beat({ playing: 'yes' }),
      beat({ kick: 1 }),
      beat({ positionMs: -1 }),
      beat({ wave: 'w'.repeat(33) }),
      beat({ syncopation: { accents: [0, 1.5], offbeatRatio: 0, phase: 0 } }),
      beat({ syncopation: { accents: Array(17).fill(0.5), offbeatRatio: 0, phase: 0 } }),
      beat({ syncopation: { accents: [0.5], offbeatRatio: 2, phase: 0 } }),
      beat({ syncopation: { subdivision: '8n', offbeat: true, accent: 0.7 } }),
      beat({ syncopation: { subdivision: '8n', offbeat: 'no', accent: 0.5 } }),
      beat({ syncopation: 'swing' }),
      beat({ audio: 'AAAA' }),
      beat({ pcm: [] }),
      beat({ clipUrl: 'https://example.invalid/a.wav' }),
      beat({ stems: {} }),
    ];
    for (const b of bad) {
      const r = await post(srv.base, b, h);
      assert.equal(r.status, 400, 'expected 400 for ' + (typeof b === 'string' ? b : JSON.stringify(b)));
    }
    const g = await (await fetch(srv.base + '/clock')).json();
    assert.equal(g.state, null, 'rejected payloads never change state');
    const ok = await post(srv.base, beat({ clientTick: 7, positionMs: 0, drop: true, wave: 'W13', syncopation: { accents: [1, 0, 0.5, 0], offbeatRatio: 0.25, phase: 0.5 } }), h);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.state.clientTick, 7);
    assert.equal(ok.json.state.tick, 1, 'server tick stays server-monotonic');
    assert.equal(ok.json.state.wave, 'W13');
  } finally { await stop(srv); }
});

test('POST /clock returns 413 over 4096 bytes (Content-Length and chunked)', async () => {
  const srv = start();
  try {
    await srv.ready;
    const big = JSON.stringify(beat({ note: 'x'.repeat(4200) }));
    assert.ok(Buffer.byteLength(big) > 4096);
    assert.equal((await post(srv.base, big, bearer(K.sound))).status, 413);
    assert.equal(await chunkedPost(srv.base, K.sound, Buffer.from(big)), 413);
    const g = await (await fetch(srv.base + '/clock')).json();
    assert.equal(g.state, null);
  } finally { await stop(srv); }
});

test('ring caps at 32, sinceTick filters, and clock ticks write no inbox or wake', async () => {
  const hits = [];
  const hook = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('ok'); });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));
  const hookUrl = 'http://127.0.0.1:' + hook.address().port + '/wake';
  const srv = start({ SEAT_WEBHOOKS: JSON.stringify({ sound: { url: hookUrl }, forge: { url: hookUrl }, critic: { url: hookUrl } }) });
  try {
    await srv.ready;
    const before = snapshot(srv.data);
    for (let i = 1; i <= 50; i++) {
      const r = await post(srv.base, beat({ bar: i, beat: (i % 4) + 1 }), bearer(i % 2 ? K.sound : K.sound2));
      assert.equal(r.status, 200);
      assert.equal(r.json.state.tick, i);
    }
    const g = await (await fetch(srv.base + '/clock')).json();
    assert.equal(g.ring.length, 32);
    assert.equal(g.ring[0].tick, 19);
    assert.equal(g.ring[31].tick, 50);
    assert.equal(g.state.tick, 50);
    assert.equal(g.state.bar, 50);
    const s = await (await fetch(srv.base + '/clock?sinceTick=47')).json();
    assert.deepEqual(s.ring.map(e => e.tick), [48, 49, 50]);
    const none = await (await fetch(srv.base + '/clock?sinceTick=50')).json();
    assert.deepEqual(none.ring, []);
    assert.equal((await fetch(srv.base + '/clock?sinceTick=abc')).status, 400);
    await new Promise(r => setTimeout(r, 500));
    assert.deepEqual(hits, [], 'no webhook wakes from clock ticks');
    // #231: accepted beats append compact earpiece_clock rows to the events archive for Replay.
    // They still must not write the timed-run clock, inbox lines, or any other disk state.
    // #235: the only other write is the persisted Earpiece state, live/earpiece-clock.json.
    const after = snapshot(srv.data);
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[name] === after[name]) continue;
      if (name === 'live/earpiece-clock.json') continue;
      assert.match(name, /^archive\/\d{4}-\d{2}-\d{2}\/events\.jsonl$/, 'unexpected disk write: ' + name);
    }
    assert.ok(fs.existsSync(path.join(srv.data, 'live', 'earpiece-clock.json')), 'earpiece state persisted');
    assert.equal(JSON.parse(fs.readFileSync(path.join(srv.data, 'live', 'earpiece-clock.json'), 'utf8')).state.tick, 50);
    assert.ok(!fs.existsSync(path.join(srv.data, 'live', 'clock.json')));
  } finally {
    await stop(srv);
    await new Promise(r => hook.close(r));
  }
});

test('gated board (LIVE_PUBLIC=0): GET /clock honors the board read gate', async () => {
  const srv = start({ LIVE_PUBLIC: '0' });
  try {
    await srv.ready;
    assert.equal((await fetch(srv.base + '/clock')).status, 401);
    assert.equal((await fetch(srv.base + '/clock', { headers: bearer(K.forge) })).status, 200);
    assert.equal((await fetch(srv.base + '/pulsar')).status, 401);
    assert.equal((await fetch(srv.base + '/pulsar', { headers: bearer(K.forge) })).status, 200);
    assert.equal((await post(srv.base, beat(), bearer(K.sound))).status, 200);
  } finally { await stop(srv); }
});

test('legacy POST /clock from the CoS clock seat still starts the timed run', async () => {
  const blinky = key();
  const srv = start({ SEAT_KEYS: JSON.stringify({ blinky: sha(blinky), sound: sha(K.sound), forge: sha(K.forge) }) });
  try {
    await srv.ready;
    for (const body of [undefined, '{}']) {
      const res = await fetch(srv.base + '/clock', { method: 'POST', headers: bearer(blinky), body });
      const json = await res.json();
      assert.equal(res.status, 200, 'blinky body=' + body);
      assert.equal(typeof json.started, 'boolean');
    }
    const empty = await fetch(srv.base + '/clock', { method: 'POST', headers: bearer(K.forge) });
    assert.equal(empty.status, 403);
    assert.equal((await empty.json()).error, 'not a clock seat');
    const beforeBeat = await (await fetch(srv.base + '/clock')).json();
    const beatRun = await post(srv.base, beat(), bearer(blinky));
    assert.equal(beatRun.status, 403);
    assert.equal(beatRun.json.error, 'clock is sound or owner only');
    assert.equal(beatRun.json.started, undefined);
    const afterBeat = await (await fetch(srv.base + '/clock')).json();
    assert.deepEqual(afterBeat.state, beforeBeat.state);
    assert.equal((await post(srv.base, beat(), bearer(K.sound))).status, 200);
  } finally { await stop(srv); }
});
