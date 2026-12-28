// Dynamic wave replenishment, clean IDLE, critic_fail bounce breaker, and the daily wake budget.
// Zero external network: pure module checks plus a local board process talking to a local webhook sink.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

// Local mock of the external Dynamo MCP (POST /call_connected_tool, evaluate_governance). Never calls hammer.rippel.ai.
async function mockDynamoMcp(recommendation = 'PASS') {
  const calls = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      calls.push({ path: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, tool: 'evaluate_governance', result: { recommendation, governanceIsotopeId: 'blurrn-core-test', confidence: 0.9, resonanceScore: 0.8 } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  srv.unref(); // module-level mock: do not keep the test process alive
  return { calls, url: 'http://127.0.0.1:' + srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextWave, replenishWaves, backlogSkipReason, dynamicWaveSize, scheduleWaves } from '../wave-schedule.mjs';
import { createWakeState, gateLine, wakeConfig, noteSent, dumpBreaker, restoreBreaker, trippedCards, chicagoDay } from '../wake-gate.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const seed = {
  window: '0 9 * * 1',
  waves: [{ id: 'W1', rank: 1, title: 'seeded', cards: [{ key: 'acme/app#1', repo: 'acme/app', number: 1, kind: 'issue' }] }],
};
const card = (number, extra = {}) => ({ key: 'acme/app#' + number, repo: 'acme/app', number, kind: 'issue', title: 'card ' + number, state: 'live', stage: 'open', ...extra });
const closedCard = (number, extra = {}) => card(number, { state: 'closed', stage: 'done', ...extra });

test('seeded waves keep priority; nextWave without dynamic records is unchanged', () => {
  const cards = [card(1), card(10)];
  assert.equal(nextWave(seed, cards).wave, 'W1');
  assert.equal(nextWave(seed, [closedCard(1), card(10)]), null);
});

test('after the seed settles, W_{n+1} is synthesized from the K highest-priority open backlog cards and stays stable', () => {
  const cards = [closedCard(1), card(10, { labels: ['P2'] }), card(11, { labels: ['P0'] }), card(12, { labels: ['priority:1'] })];
  const first = replenishWaves(seed, cards, [], { k: 2 });
  assert.equal(first.wave.wave, 'W2');
  assert.deepEqual(first.wave.cards, ['acme/app#11', 'acme/app#12']);
  assert.equal(first.changed, true);
  assert.equal(nextWave(seed, cards, { dynamic: first.dynamic }).wave, 'W2');
  const mid = replenishWaves(seed, [closedCard(1), card(10, { labels: ['P2'] }), closedCard(11), card(12)], first.dynamic, { k: 2 });
  assert.equal(mid.wave.wave, 'W2');
  assert.equal(mid.changed, false);
  const next = replenishWaves(seed, [closedCard(1), card(10), closedCard(11), closedCard(12)], mid.dynamic, { k: 2 });
  assert.equal(next.wave.wave, 'W3');
  assert.deepEqual(next.wave.cards, ['acme/app#10']);
  const sched = scheduleWaves(cards, seed, { dynamic: [], k: 2 });
  assert.equal(sched.wave.wave, 'W2');
  assert.equal(sched.idle, false);
});

test('HOLD, Dist HOLD, owner-gated, parked, needs_human, and tripped cards are skipped; none eligible is clean IDLE', () => {
  const held = [
    closedCard(1),
    card(20, { state: 'held', hold: { reason: 'on-hold' } }),
    card(21, { labels: ['Dist HOLD'] }),
    card(22, { title: 'owner-gated: wait for GO' }),
    card(23, { state: 'parked' }),
    card(24, { needs_human: true }),
    card(25),
  ];
  assert.equal(backlogSkipReason(held[1]), 'hold');
  assert.equal(backlogSkipReason(held[2]), 'hold');
  assert.equal(backlogSkipReason(held[5]), 'gated');
  assert.equal(backlogSkipReason(held[6], { tripped: new Set(['acme/app#25']) }), 'needs_human');
  assert.equal(backlogSkipReason(card(939, { title: 'OP-PROC: every HOLD must name an issue' })), '');
  assert.equal(backlogSkipReason(card(940, { title: 'dist hold until the owner says go' })), 'hold');
  const onlyGated = replenishWaves(seed, held.slice(0, 6), [], {});
  assert.equal(onlyGated.wave, null);
  assert.equal(onlyGated.idle, true);
  const tripped = replenishWaves(seed, held, [], { tripped: new Set(['acme/app#25']) });
  assert.equal(tripped.idle, true);
  const ok = replenishWaves(seed, held, [], {});
  assert.deepEqual(ok.wave.cards, ['acme/app#25']);
  assert.equal(dynamicWaveSize({}), 2);
  assert.equal(dynamicWaveSize({ BIFROST_DYNAMIC_WAVE_K: '3' }), 3);
});

const fail = (n, sha, number = 7) => ({ id: 'handoff:acme/app#' + number + ':critic_fail:' + sha, seat: 'forge', type: 'packet', kind: 'critic_fail', repo: 'acme/app', number, sha });

test('max-3 critic_fail bounces trip the existing breaker, park the card, and stop further wakes until reset', () => {
  const state = createWakeState();
  const cfg = wakeConfig({});
  assert.equal(cfg.maxCriticBounces, 3);
  const now = Date.now();
  assert.equal(gateLine({ seat: 'forge', line: fail(1, 'aaaaaaa1') }, state, now, cfg).op, 'send');
  assert.equal(gateLine({ seat: 'forge', line: fail(1, 'aaaaaaa1') }, state, now, cfg).op, 'skip', 'same bounce id is not counted twice');
  assert.equal(gateLine({ seat: 'forge', line: fail(2, 'aaaaaaa2') }, state, now, cfg).op, 'send');
  assert.equal(trippedCards(state).size, 0);
  const third = gateLine({ seat: 'forge', line: fail(3, 'aaaaaaa3') }, state, now, cfg);
  assert.equal(third.op, 'skip');
  assert.equal(third.reason, 'bounce_breaker');
  assert.equal(third.needsHuman, true);
  assert.deepEqual([...trippedCards(state)], ['acme/app#7']);
  const later = gateLine({ seat: 'critic', line: { id: 'handoff:acme/app#7:ready:aaaaaaa4', seat: 'critic', type: 'packet', kind: 'ready', repo: 'acme/app', number: 7, sha: 'aaaaaaa4' } }, state, now, cfg);
  assert.equal(later.op, 'skip');
  assert.equal(later.reason, 'bounce_breaker');
  const restored = createWakeState();
  restoreBreaker(restored, JSON.parse(JSON.stringify(dumpBreaker(state, now))), now);
  assert.equal(trippedCards(restored).has('acme/app#7'), true);
  gateLine({ seat: 'forge', line: { id: 'c1', seat: 'forge', type: 'issue_comment', repo: 'acme/app', number: 7, from: 'a-person' } }, restored, now, cfg);
  assert.equal(trippedCards(restored).size, 0);
  const two = createWakeState();
  const cfg2 = wakeConfig({ BIFROST_MAX_CRITIC_BOUNCES: '2' });
  gateLine({ seat: 'forge', line: fail(1, 'bbbbbbb1', 8) }, two, now, cfg2);
  assert.equal(gateLine({ seat: 'forge', line: fail(2, 'bbbbbbb2', 8) }, two, now, cfg2).reason, 'bounce_breaker');
});

test('daily wake cap trips cleanly in wake-gate and blocks extra wakes; 0 disables it', () => {
  const now = Date.now();
  const cfg = wakeConfig({ BIFROST_DAILY_WAKE_CAP: '2' });
  assert.equal(cfg.dailyWakeCap, 2);
  assert.equal(wakeConfig({}).dailyWakeCap, 120);
  assert.equal(wakeConfig({ BIFROST_DAILY_WAKE_CAP: '0' }).dailyWakeCap, 0);
  const state = createWakeState();
  for (let i = 0; i < 2; i++) {
    const line = { id: 'x' + i, seat: 'forge', type: 'packet', kind: 'ready', repo: 'acme/app', number: 100 + i, sha: 'ccccccc' + i };
    assert.equal(gateLine({ seat: 'forge', line }, state, now, cfg).op, 'send');
    noteSent(state, 'forge', [line], now);
  }
  const extra = gateLine({ seat: 'critic', line: { id: 'x9', seat: 'critic', type: 'packet', kind: 'ready', repo: 'acme/app', number: 200, sha: 'ddddddd1' } }, state, now, cfg);
  assert.equal(extra.op, 'skip');
  assert.equal(extra.reason, 'daily_cap');
  const tomorrow = now + 26 * 3600000;
  if (chicagoDay(tomorrow) !== chicagoDay(now)) {
    assert.notEqual(gateLine({ seat: 'critic', line: { id: 'x10', seat: 'critic', type: 'packet', kind: 'ready', repo: 'acme/app', number: 201, sha: 'ddddddd2' } }, state, tomorrow, cfg).reason, 'daily_cap');
  }
  const off = wakeConfig({ BIFROST_DAILY_WAKE_CAP: '0' });
  assert.notEqual(gateLine({ seat: 'critic', line: { id: 'x11', seat: 'critic', type: 'packet', kind: 'ready', repo: 'acme/app', number: 202, sha: 'ddddddd3' } }, state, now, off).reason, 'daily_cap');
});

// ---- local board simulation ----

const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const ctx = { keys: null, ingest: '' };

async function sinkServer() {
  const got = [];
  const sink = http.createServer((q, s) => {
    let b = '';
    q.on('data', d => { b += d; });
    q.on('end', () => { let body = {}; try { body = JSON.parse(b || '{}'); } catch { /* keep */ } got.push({ path: q.url, body }); s.writeHead(200); s.end('{}'); });
  });
  await new Promise(r => sink.listen(0, '127.0.0.1', r));
  return { got, url: 'http://127.0.0.1:' + sink.address().port, close: () => new Promise(r => sink.close(r)) };
}

function start(data, extra) {
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    env: {
      PORT: '0', PATH: process.env.PATH, MESH_DATA_DIR: data, COLLECTOR: 'off', LIVE_PUBLIC: '1',
      MESH_PASSWORD: 'pw-' + crypto.randomBytes(4).toString('hex'),
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      WAKE_BATCH_S: '0', WAKE_STAGGER_MS: '0', WAKE_COALESCE_MS: '20', WAKE_RETRY_MS: '10', LIVE_TURN_OPEN_MIN: '0', WAKE_DEBOUNCE_S: '0',
      BIFROST_TICK_S: '3600',
      LIVE_SEAT_IDS: 'blinky,critic,forge,mill,near,nibbler,herald,arch1,voice',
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
      await sleep(100);
    }
    throw new Error('healthz did not come up\n' + logs);
  })();
  return { child, get base() { return baseOf(); }, ready, logs: () => logs };
}

async function stop(child) {
  if (!child || child.exitCode != null) return;
  const done = new Promise(r => child.once('exit', r));
  child.kill();
  await done;
}

function stored(data, seat) {
  try { return fs.readFileSync(path.join(data, 'live', 'inbox', seat + '.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}
function allStored(data) {
  const dir = path.join(data, 'live', 'inbox');
  let out = [];
  try { for (const f of fs.readdirSync(dir)) out = out.concat(stored(data, f.replace(/\.jsonl$/, ''))); } catch { /* none */ }
  return out;
}
const pulsarIds = (rows, prefix) => rows.filter(l => String(l.id || '').startsWith(prefix)).map(l => l.id);
function wakeIds(got) {
  const ids = [];
  for (const g of got) {
    const named = new Set();
    for (const l of Array.isArray(g.body.lines) ? g.body.lines : []) if (l && l.id) named.add(String(l.id));
    for (const id of Array.isArray(g.body.ids) ? g.body.ids : []) named.add(String(id));
    if (g.body.inbox_id) named.add(String(g.body.inbox_id));
    ids.push(...[...named].map(id => g.path.slice(1) + ' ' + id));
  }
  return ids;
}

function writeBoard(data, cards, closedKeys) {
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({ updated_ct: new Date().toISOString(), cards }));
  fs.writeFileSync(path.join(data, 'live', 'closed-cards.json'), JSON.stringify({
    states: closedKeys.map(k => [k, { closed: true, t: Date.now() - 60000, observedAt: Date.now(), merged: false }]), originals: [],
  }));
}

function writeSeed(data) {
  fs.writeFileSync(path.join(data, 'seed.json'), JSON.stringify(seed));
}

function writeHolder(data, seat, wave) {
  fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
    holder: { seat, wave, claimedAt: '2026-12-01T00:00:00.000Z', mark: '\u{1F52B}' },
    table: {
      voice: { score: 1, failStreak: 0, lastHeldAt: 1, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
      forge: { score: 1, failStreak: 0, lastHeldAt: null, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
      critic: { score: 1, failStreak: 0, lastHeldAt: null, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
    },
    history: [], lastConfer: null,
  }));
}

function freshKeys() {
  ctx.keys = { critic: 'critic-' + crypto.randomBytes(6).toString('hex'), voice: 'voice-' + crypto.randomBytes(6).toString('hex'), forge: 'forge-' + crypto.randomBytes(6).toString('hex'), dynamo: 'dynamo-' + crypto.randomBytes(6).toString('hex') };
  ctx.ingest = crypto.randomBytes(32).toString('hex');
}

let dynMcp = null;
async function boot(data, sink, extra = {}) {
  if (!dynMcp) dynMcp = await mockDynamoMcp('PASS');
  const srv = start(data, {
    INGEST_SECRET: ctx.ingest, BIFROST_WAVE_SEED: path.join(data, 'seed.json'),
    SEAT_KEYS: JSON.stringify(Object.fromEntries(Object.entries(ctx.keys).map(([k, v]) => [k, hash(v)]))),
    SEAT_WEBHOOKS: JSON.stringify({ critic: { url: sink.url + '/critic' }, voice: { url: sink.url + '/voice' }, forge: { url: sink.url + '/forge' }, dynamo: { url: sink.url + '/dynamo' } }),
    WAKE_KEY_CRITIC: 'kc', WAKE_KEY_VOICE: 'kv', WAKE_KEY_FORGE: 'kf',
    DYNAMO_MCP_URL: dynMcp.url,
    ...extra,
  });
  await srv.ready;
  return srv;
}

const pulsar = async (srv) => (await fetch(srv.base + '/pulsar')).json();
async function confer(srv, verdict = 'yes') {
  const res = await fetch(srv.base + '/pulsar/confer', { method: 'POST', headers: { authorization: 'Bearer ' + ctx.keys.critic, 'content-type': 'application/json' }, body: JSON.stringify({ verdict }) });
  return { status: res.status, body: await res.json() };
}

test('3 consecutive waves run on the board: seeded W1, replenished W2 and W3, then clean IDLE with 0 new wakes', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-dynamic-waves-'));
  const sink = await sinkServer();
  freshKeys();
  writeSeed(data);
  const backlog = [card(10), card(11), card(12), card(13)];
  let srv;
  const waves = [];
  const leads = [];
  try {
    writeBoard(data, [card(1), ...backlog], []);
    writeHolder(data, 'voice', 'W1');
    srv = await boot(data, sink);
    let view = await pulsar(srv);
    assert.equal(view.wave, 'W1');
    assert.equal(view.awaitingConfer, false);
    waves.push('W1');
    await stop(srv.child);

    writeBoard(data, [...backlog], ['acme/app#1']);
    srv = await boot(data, sink);
    view = await pulsar(srv);
    assert.equal(view.wave, 'W2', JSON.stringify(view) + srv.logs());
    assert.equal(view.awaitingConfer, true);
    waves.push(view.wave);
    await sleep(600);
    assert.equal(allStored(data).filter(l => l.id === 'pulsar:confer:W1:voice').length, 1, JSON.stringify(allStored(data)));
    assert.equal(wakeIds(sink.got).filter(id => id === 'critic pulsar:confer:W1:voice').length, 1, JSON.stringify(wakeIds(sink.got)));
    const solveRiddle = function (prompt) {
      let m;
      m = /Compute \((\d+) \* (\d+)\) \+ (\d+)/.exec(prompt);
      if (m) return String(Number(m[1]) * Number(m[2]) + Number(m[3]));
      m = /Compute \((\d+) \+ (\d+)\) \* (\d+)/.exec(prompt);
      if (m) return String((Number(m[1]) + Number(m[2])) * Number(m[3]));
      m = /Compute \((\d+) \* (\d+)\) - (\d+)/.exec(prompt);
      if (m) return String(Number(m[1]) * Number(m[2]) - Number(m[3]));
      m = /find the integer x, 0 <= x < (\d+), such that \((\d+) \* x \+ (\d+)\) mod (\d+) = (\d+)/.exec(prompt);
      if (m) {
        const mod = Number(m[4]);
        for (let x = 0; x < mod; x++) if ((Number(m[2]) * x + Number(m[3])) % mod === Number(m[5])) return String(x);
      }
      m = /the sequence (\d+), (\d+), (\d+), (\d+), \?/.exec(prompt);
      if (m) {
        const s = [1, 2, 3, 4].map((i) => Number(m[i]));
        const d = s[1] - s[0];
        if (s[2] - s[1] === d && s[3] - s[2] === d) return String(s[3] + d);
        return String(s[3] * (s[1] / s[0]));
      }
      m = /compute (\d+) XOR (\d+)/.exec(prompt);
      if (m) return String(Number(m[1]) ^ Number(m[2]));
      m = /compute \((\d+) AND (\d+)\) \+ \((\d+) OR (\d+)\)/.exec(prompt);
      if (m) return String((Number(m[1]) & Number(m[2])) + (Number(m[3]) | Number(m[4])));
      m = /token ([A-Z0-9]+)\. Read the characters at 1-based positions (\d+), (\d+), (\d+)/.exec(prompt);
      if (m) return [2, 3, 4].map((i) => m[1][Number(m[i]) - 1]).join('');
      m = /find the integer n, 0 <= n < (\d+), such that n mod (\d+) = (\d+) and n mod (\d+) = (\d+)/.exec(prompt);
      if (m) {
        for (let n = 0; n < Number(m[1]); n++) if (n % Number(m[2]) === Number(m[3]) && n % Number(m[4]) === Number(m[5])) return String(n);
      }
      throw new Error('cannot solve prompt: ' + prompt);
    }
    const claim = async (s, seat, prompt) => {
      const r = await fetch(s.base + '/pulsar/claim', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + ctx.keys[seat], 'content-type': 'application/json' },
        body: JSON.stringify({ answer: solveRiddle(prompt) }),
      });
      const claimed = await r.json();
      if (r.status !== 200) return { status: r.status, body: claimed };
      // Programmatic: the solve is decided by the external Dynamo MCP (mock PASS) inside the claim request.
      if (!claimed.holder || claimed.pendingTransfer) return { status: 500, body: claimed };
      return { status: r.status, body: claimed };
    };
    let out = await confer(srv);
    assert.equal(out.status, 200, JSON.stringify(out.body) + srv.logs());
    assert.equal(out.body.holder, null, 'confer opens riddle race (#208)');
    assert.equal(out.body.race.wave, 'W2');
    out = await claim(srv, 'forge', out.body.race.prompt);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.holder.wave, 'W2');
    leads.push('pulsar:lead:W2:' + out.body.holder.seat);
    await sleep(600);
    const dyn = JSON.parse(fs.readFileSync(path.join(data, 'live', 'dynamic-waves.json'), 'utf8'));
    assert.deepEqual(dyn.waves[0].cards.map(c => c.key), ['acme/app#10', 'acme/app#11']);
    await stop(srv.child);

    writeBoard(data, [card(12), card(13)], ['acme/app#1', 'acme/app#10', 'acme/app#11']);
    srv = await boot(data, sink);
    view = await pulsar(srv);
    assert.equal(view.wave, 'W3', JSON.stringify(view) + srv.logs());
    assert.equal(view.awaitingConfer, true);
    waves.push(view.wave);
    await sleep(600);
    assert.equal(allStored(data).filter(l => l.id === 'pulsar:confer:W2:' + leads[0].split(':')[3]).length, 1, JSON.stringify(pulsarIds(allStored(data), 'pulsar:')));
    out = await confer(srv);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.holder, null, 'confer opens riddle race (#208)');
    assert.equal(out.body.race.wave, 'W3');
    out = await claim(srv, 'voice', out.body.race.prompt);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.holder.wave, 'W3');
    leads.push('pulsar:lead:W3:' + out.body.holder.seat);
    await sleep(600);
    await stop(srv.child);

    writeBoard(data, [], ['acme/app#1', 'acme/app#10', 'acme/app#11', 'acme/app#12', 'acme/app#13']);
    srv = await boot(data, sink);
    view = await pulsar(srv);
    assert.equal(view.wave, null, JSON.stringify(view) + srv.logs());
    assert.equal(view.awaitingConfer, true);
    await sleep(600);
    out = await confer(srv);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.holder, null, 'closing confer on an empty board picks nobody');
    waves.push('IDLE');
    await sleep(600);
    const before = sink.got.length;
    const pulsarBefore = pulsarIds(allStored(data), 'pulsar:').length;
    for (let i = 0; i < 4; i++) { await pulsar(srv); await sleep(150); }
    await sleep(800);
    assert.equal(sink.got.length, before, 'IDLE emits 0 wakes: ' + JSON.stringify(wakeIds(sink.got.slice(before))));
    assert.equal(pulsarIds(allStored(data), 'pulsar:').length, pulsarBefore, 'IDLE writes no new pulsar line');
    assert.equal((await pulsar(srv)).wave, null);
    assert.deepEqual(waves, ['W1', 'W2', 'W3', 'IDLE']);
    const rows = allStored(data);
    for (const id of leads) assert.equal(rows.filter(l => l.id === id).length, 1, id + ' ' + JSON.stringify(pulsarIds(rows, 'pulsar:')));
    assert.equal(pulsarIds(rows, 'pulsar:lead:').filter(id => !id.startsWith('pulsar:lead:W1:')).length, 2, JSON.stringify(pulsarIds(rows, 'pulsar:')));
    const wakes = wakeIds(sink.got);
    for (const id of leads) assert.equal(wakes.filter(w => w.endsWith(' ' + id)).length, 1, id + ' wakes ' + JSON.stringify(wakes));
  } finally {
    if (srv) await stop(srv.child);
    await sink.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});

test('only HOLD / needs_human backlog after the seed settles is clean IDLE with 0 pulsar wakes', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-dynamic-idle-'));
  const sink = await sinkServer();
  freshKeys();
  writeSeed(data);
  writeBoard(data, [card(30, { state: 'held', hold: { reason: 'Dist HOLD' } }), card(31, { labels: ['owner-gated'] }), card(32, { needs_human: true })], ['acme/app#1']);
  writeHolder(data, 'voice', 'W1');
  const srv = await boot(data, sink);
  try {
    const view = await pulsar(srv);
    assert.equal(view.wave, null, JSON.stringify(view) + srv.logs());
    await sleep(300);
    const out = await confer(srv);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.holder, null);
    await sleep(400);
    const before = sink.got.length;
    for (let i = 0; i < 3; i++) { await pulsar(srv); await sleep(150); }
    await sleep(500);
    assert.equal(sink.got.length, before, JSON.stringify(wakeIds(sink.got.slice(before))));
    assert.equal(pulsarIds(allStored(data), 'pulsar:lead:').filter(id => !id.startsWith('pulsar:lead:W1:')).length, 0);
  } finally {
    await stop(srv.child);
    await sink.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
