// bifrost#187: empty-pulsar recovery and missed-assignment recovery.
// Zero external network: pure module checks plus a local board process talking to a local webhook sink.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pulsarMod from '../pulsar.mjs';
const { conferPulsar, emptyPulsar } = pulsarMod;
const recoverPulsar = pulsarMod.recoverPulsar || (() => { throw new Error('recoverPulsar missing'); });
import { wakeAllowed } from '../fleet-mode.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const hash = s => crypto.createHash('sha256').update(s).digest('hex');

const seed = { window: '0 9 * * 1', waves: [{ id: 'W1', rank: 1, title: 'seeded', cards: [{ key: 'acme/app#1', repo: 'acme/app', number: 1, kind: 'issue' }] }] };
const card = (number, extra = {}) => ({
  key: 'acme/app#' + number, repo: 'acme/app', number, kind: 'issue', title: 'card ' + number, state: 'live', stage: 'open',
  owner: 'arch1', packet: {}, last_beat_t: Date.now() - 3600000, beats: [], ...extra,
});

// ---- pure ----

test('recoverPulsar assigns only when a wave exists and nobody holds; lockouts and a held pulsar are respected', () => {
  const base = { ...emptyPulsar(), table: { voice: { score: 3, failStreak: 0, lastHeldAt: 1, lockedUntilMs: null } } };
  const idle = recoverPulsar(base, { currentWave: null, prefer: 'forge' });
  assert.equal(idle.changed, false);
  assert.equal(idle.state.holder, null);
  const got = recoverPulsar(base, { currentWave: 'W6', prefer: 'forge', now: 1000 });
  assert.equal(got.changed, true);
  assert.equal(got.state.holder.seat, 'forge', 'preferred responsible seat is admitted to the table');
  assert.equal(got.state.holder.wave, 'W6');
  const locked = { ...base, table: { ...base.table, forge: { score: 1, failStreak: 3, lastHeldAt: null, lockedUntilMs: 5000 } } };
  const alt = recoverPulsar(locked, { currentWave: 'W6', prefer: 'forge', now: 1000 });
  assert.equal(alt.state.holder.seat, 'voice', 'a locked preferred seat falls back to the next eligible seat');
  const held = recoverPulsar(got.state, { currentWave: 'W7', prefer: 'critic' });
  assert.equal(held.changed, false);
  assert.equal(held.state.holder.seat, 'forge');
  // The live shape: confer while the board has no wave leaves holder null with picked null.
  const conf = conferPulsar({ ...base, holder: { seat: 'voice', wave: 'W3' } }, { verdict: 'yes', currentWave: null, now: 1000 });
  assert.equal(conf.state.holder, null);
  assert.equal(conf.state.lastConfer.picked, null);
  assert.equal(recoverPulsar(conf.state, { currentWave: 'W6', prefer: 'forge', now: 2000 }).state.holder.seat, 'forge');
});

test('lights-on lets assigned packet R work and missed-assignment lines nudge, keeps unassigned chatter quiet, dark stays dark', () => {
  assert.equal(wakeAllowed('lights-on', { title: 'plain card' }), false);
  assert.equal(wakeAllowed('lights-on', { title: 'assigned', packet: { raci: 'R=forge A=critic' } }), true);
  assert.equal(wakeAllowed('lights-on', { title: 'next', packet: { 'next owner': 'forge' } }), true);
  assert.equal(wakeAllowed('lights-on', { id: 'nudge:missed:acme/app#186:forge', reason: 'packet R' }), true);
  assert.equal(wakeAllowed('dark', { title: 'assigned', packet: { raci: 'R=forge A=critic' } }), false);
});

// ---- local board ----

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

const ctx = { keys: null, ingest: '' };
function freshKeys() {
  ctx.keys = { critic: 'critic-' + crypto.randomBytes(6).toString('hex'), voice: 'voice-' + crypto.randomBytes(6).toString('hex'), forge: 'forge-' + crypto.randomBytes(6).toString('hex') };
  ctx.ingest = crypto.randomBytes(32).toString('hex');
}

function start(data, extra) {
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    env: {
      PORT: '0', PATH: process.env.PATH, MESH_DATA_DIR: data, COLLECTOR: 'off', LIVE_PUBLIC: '1',
      MESH_PASSWORD: 'pw-' + crypto.randomBytes(4).toString('hex'),
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      WAKE_BATCH_S: '0', WAKE_STAGGER_MS: '0', WAKE_COALESCE_MS: '20', WAKE_RETRY_MS: '10', LIVE_TURN_OPEN_MIN: '0', WAKE_DEBOUNCE_S: '0',
      BIFROST_TICK_S: '1', BIFROST_MISSED_ASSIGN_S: '0',
      LIVE_SEAT_IDS: 'blinky,critic,forge,mill,near,nibbler,herald,arch1,voice',
      INGEST_SECRET: ctx.ingest, BIFROST_WAVE_SEED: path.join(data, 'seed.json'),
      SEAT_KEYS: JSON.stringify(Object.fromEntries(Object.entries(ctx.keys).map(([k, v]) => [k, hash(v)]))),
      SEAT_WEBHOOKS: JSON.stringify({ critic: { url: extra.sink + '/critic' }, voice: { url: extra.sink + '/voice' }, forge: { url: extra.sink + '/forge' } }),
      WAKE_KEY_CRITIC: 'kc', WAKE_KEY_VOICE: 'kv', WAKE_KEY_FORGE: 'kf',
      ...(extra.env || {}),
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
  fs.writeFileSync(path.join(data, 'seed.json'), JSON.stringify(seed));
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({ updated_ct: new Date().toISOString(), cards }));
  fs.writeFileSync(path.join(data, 'live', 'closed-cards.json'), JSON.stringify({
    states: closedKeys.map(k => [k, { closed: true, t: Date.now() - 60000, observedAt: Date.now(), merged: false }]), originals: [],
  }));
}
function writePulsar(data, holder, lastConfer = null) {
  fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
    holder: holder ? { ...holder, claimedAt: '2026-12-01T00:00:00.000Z', mark: '\u{1F52B}' } : null,
    table: { voice: { score: 3, failStreak: 0, lastHeldAt: 1, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false } },
    history: [], lastConfer,
  }));
}
const pulsar = async (srv) => (await fetch(srv.base + '/pulsar')).json();
async function until(fn, message, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await sleep(100); }
  assert.fail(message);
}

test('confer while no wave exists, then a new wave appears: the board assigns and wakes a holder (live W3 -> W6 shape)', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-187-confer-'));
  const sink = await sinkServer();
  freshKeys();
  let srv;
  try {
    writeBoard(data, [card(1)], []);
    writePulsar(data, { seat: 'voice', wave: 'W1' });
    srv = start(data, { sink: sink.url });
    await srv.ready;
    await stop(srv.child);
    // W1 closes and nothing eligible remains: the board is IDLE when critic confers.
    writeBoard(data, [], ['acme/app#1']);
    srv = start(data, { sink: sink.url });
    await srv.ready;
    let view = await pulsar(srv);
    assert.equal(view.wave, null, JSON.stringify(view) + srv.logs());
    assert.equal(view.awaitingConfer, true, JSON.stringify(view));
    const res = await fetch(srv.base + '/pulsar/confer', { method: 'POST', headers: { authorization: 'Bearer ' + ctx.keys.critic, 'content-type': 'application/json' }, body: JSON.stringify({ verdict: 'yes' }) });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.holder, null);
    assert.equal(body.lastConfer.picked, null);
    await stop(srv.child);

    // A new wave is synthesized from an actionable card assigned to forge. Restart with the persisted empty pulsar.
    writeBoard(data, [card(186, { packet: { raci: 'R=forge A=critic', 'next owner': 'forge' } })], ['acme/app#1']);
    srv = start(data, { sink: sink.url });
    await srv.ready;
    await until(async () => { const v = await pulsar(srv); return v.holder && v.holder.seat; }, 'no holder recovered\n' + srv.logs());
    view = await pulsar(srv);
    assert.equal(view.wave, 'W2', JSON.stringify(view));
    assert.equal(view.holder.seat, 'forge', 'responsible seat of the wave leads: ' + JSON.stringify(view));
    assert.equal(view.holder.wave, 'W2');
    assert.equal(view.active, true);
    assert.deepEqual(view.cards, ['acme/app#186']);
    await until(() => stored(data, 'forge').some(l => l.id === 'pulsar:lead:W2:forge'), 'lead line missing ' + JSON.stringify(stored(data, 'forge')));
    // The recovered holder is woken on SEAT_WEBHOOKS. A missed-assignment wake to the same seat moments earlier can
    // put the lead wake inside the existing per-seat cooldown; the lead line is then delivered with that wake.
    await until(() => sink.got.some(g => g.path === '/forge'), 'holder seat was not woken ' + JSON.stringify(wakeIds(sink.got)));
    await sleep(800);
    const forgeWakes = sink.got.filter(g => g.path === '/forge').length;
    assert.ok(forgeWakes >= 1 && forgeWakes <= 3, 'bounded wakes: ' + forgeWakes);
    for (let i = 0; i < 3; i++) { await pulsar(srv); await sleep(200); }
    assert.equal(stored(data, 'forge').filter(l => l.id === 'pulsar:lead:W2:forge').length, 1, 'one lead line');
  } finally {
    if (srv) await stop(srv.child);
    await sink.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});

test('restart with an existing wave and no holder recovers the holder; no work stays clean IDLE with 0 wakes', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-187-restart-'));
  const sink = await sinkServer();
  freshKeys();
  let srv;
  try {
    writeBoard(data, [card(20)], ['acme/app#1']);
    writePulsar(data, null, { seat: 'voice', verdict: 'yes', wave: 'W1', at: '2026-12-27T17:31:56.421Z', picked: null });
    srv = start(data, { sink: sink.url });
    await srv.ready;
    await until(async () => (await pulsar(srv)).holder, 'holder not recovered on restart\n' + srv.logs());
    const view = await pulsar(srv);
    assert.equal(view.wave, 'W2');
    assert.equal(view.holder.seat, 'voice', 'no responsible seat on the card: next eligible seat on the table');
    await until(() => wakeIds(sink.got).includes('voice pulsar:lead:W2:voice'), 'lead wake missing ' + JSON.stringify(wakeIds(sink.got)));
    await stop(srv.child);

    // No actionable work: holder null stays null and nothing is woken.
    const idle = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-187-idle-'));
    writeBoard(idle, [card(30, { state: 'parked' })], ['acme/app#1']);
    writePulsar(idle, null, { seat: 'voice', verdict: 'yes', wave: 'W1', at: '2026-12-27T17:31:56.421Z', picked: null });
    const before = sink.got.length;
    srv = start(idle, { sink: sink.url });
    await srv.ready;
    for (let i = 0; i < 4; i++) { await pulsar(srv); await sleep(300); }
    const v = await pulsar(srv);
    assert.equal(v.wave, null, JSON.stringify(v) + srv.logs());
    assert.equal(v.holder, null, JSON.stringify(v));
    assert.equal(sink.got.length, before, 'IDLE emits 0 wakes ' + JSON.stringify(wakeIds(sink.got.slice(before))));
    fs.rmSync(idle, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } finally {
    if (srv) await stop(srv.child);
    await sink.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});

test('an actionable assigned issue whose initial wake never landed gets one bounded missed-assignment line and wake; parked and already-filed cards do not', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-187-missed-'));
  const sink = await sinkServer();
  freshKeys();
  let srv;
  try {
    writeBoard(data, [
      card(186, { packet: { raci: 'R=forge A=critic', 'next owner': 'forge' } }),
      card(190, { state: 'parked', packet: { raci: 'R=forge A=critic' } }),
      card(191, { packet: { raci: 'R=forge A=critic' } }),
      card(192, { packet: {} }),
    ], ['acme/app#1']);
    writePulsar(data, { seat: 'voice', wave: 'W2' });
    fs.mkdirSync(path.join(data, 'live', 'inbox'), { recursive: true });
    fs.writeFileSync(path.join(data, 'live', 'inbox', 'forge.jsonl'), JSON.stringify({
      id: 'acme/app!191:open', t_ct: new Date().toISOString(), seat: 'forge', type: 'issue_open', repo: 'acme/app', number: 191, title: 'filed', url: '', reason: 'packet R',
    }) + '\n');
    srv = start(data, { sink: sink.url, env: { FLEET_MODE: '' } });
    await srv.ready;
    await until(async () => { await pulsar(srv); return stored(data, 'forge').some(l => l.id === 'nudge:missed:acme/app#186:forge'); }, 'missed assignment line missing\n' + srv.logs() + '\n' + JSON.stringify(stored(data, 'forge')));
    await until(() => wakeIds(sink.got).includes('forge nudge:missed:acme/app#186:forge'), 'missed assignment wake missing ' + JSON.stringify(wakeIds(sink.got)));
    await sleep(2500);
    const rows = stored(data, 'forge');
    assert.equal(rows.filter(l => l.id === 'nudge:missed:acme/app#186:forge').length, 1, 'bounded to one line');
    assert.equal(wakeIds(sink.got).filter(id => id === 'forge nudge:missed:acme/app#186:forge').length, 1, 'bounded to one wake');
    assert.equal(rows.some(l => String(l.id).startsWith('nudge:missed:acme/app#190:')), false, 'parked card is not recovered');
    assert.equal(rows.some(l => String(l.id).startsWith('nudge:missed:acme/app#191:')), false, 'already-filed assignment is not duplicated');
    assert.equal(rows.some(l => String(l.id).startsWith('nudge:missed:acme/app#192:')), false, 'unassigned card is not recovered');
  } finally {
    if (srv) await stop(srv.child);
    await sink.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
