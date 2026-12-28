// bifrost#198: a delivered comment-packet handoff (xray#1556) does not keep a dynamic wave open, so the held wave ends
// and Critic is asked to confer; a standing R reply (xray#1557) is not re-nudged as a missed assignment after the reply TTL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as W from '../wave-schedule.mjs';
import { routeFallbackHold } from '../pulsar.mjs';

const { backlogSkipReason, replenishWaves } = W;
const handoffPending = W.handoffPending || (() => false);

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const seed = { window: '0 9 * * 1', waves: [{ id: 'W1', rank: 1, title: 'seeded', cards: [{ key: 'acme/app#1', repo: 'acme/app', number: 1, kind: 'issue' }] }] };
const voiceRow = { score: 3, failStreak: 0, lastHeldAt: 1, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false };

function collected(...args) {
  const out = execFileSync('python3', [path.join(APP, 'tests', 'test_comment_packets_193.py'), '--cards', ...args], { encoding: 'utf8', cwd: APP });
  return JSON.parse(out.trim().split('\n').pop());
}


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

function start(data, extra = {}) {
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    env: {
      PORT: '0', PATH: process.env.PATH, MESH_DATA_DIR: data, COLLECTOR: 'off', LIVE_PUBLIC: '1',
      MESH_PASSWORD: 'pw-' + crypto.randomBytes(4).toString('hex'),
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      WAKE_BATCH_S: '0', WAKE_STAGGER_MS: '0', WAKE_COALESCE_MS: '20', WAKE_RETRY_MS: '10', LIVE_TURN_OPEN_MIN: '0', WAKE_DEBOUNCE_S: '0',
      BIFROST_TICK_S: '1', BIFROST_MISSED_ASSIGN_S: '0',
      LIVE_SEAT_IDS: 'blinky,critic,forge,mill,near,nibbler,herald,arch1,voice,lookout',
      INGEST_SECRET: ctx.ingest, BIFROST_WAVE_SEED: path.join(data, 'seed.json'),
      SEAT_KEYS: JSON.stringify(Object.fromEntries(Object.entries(ctx.keys).map(([k, v]) => [k, hash(v)]))),
      SEAT_WEBHOOKS: JSON.stringify({ critic: { url: extra.sink + '/critic' }, voice: { url: extra.sink + '/voice' }, forge: { url: extra.sink + '/forge' }, arch1: { url: extra.sink + '/arch1' } }),
      WAKE_KEY_CRITIC: 'kc', WAKE_KEY_VOICE: 'kv', WAKE_KEY_FORGE: 'kf', WAKE_KEY_ARCH1: 'ka',
      ARCH1_LAUNCH_ENABLED: '0',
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
function nudgesOf(data) {
  try { return fs.readFileSync(path.join(data, 'live', 'nudges.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}
function writeBoard(data, cards, { dynamic = null } = {}) {
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  fs.writeFileSync(path.join(data, 'seed.json'), JSON.stringify(seed));
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({ updated_ct: new Date().toISOString(), cards }));
  fs.writeFileSync(path.join(data, 'live', 'closed-cards.json'), JSON.stringify({
    states: [['acme/app#1', { closed: true, t: Date.now() - 60000, observedAt: Date.now(), merged: false }]], originals: [],
  }));
  if (dynamic) fs.writeFileSync(path.join(data, 'live', 'dynamic-waves.json'), JSON.stringify({ waves: dynamic }));
}
function writePulsar(data, holder, history = []) {
  fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
    holder: holder ? { ...holder, claimedAt: '2026-12-27T19:33:50.741Z', mark: '\u{1F52B}' } : null,
    table: { voice: { ...voiceRow } }, history, lastConfer: null,
  }));
}
const pulsar = async (srv) => (await fetch(srv.base + '/pulsar')).json();
async function until(fn, message, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await sleep(100); }
  assert.fail(message);
}


const line = (seat, number, id, ago, extra = {}) => ({
  id, t_ct: new Date(Date.now() - ago).toISOString(), seat, to: seat, type: 'issue_open',
  repo: '0xRayAI/xray', number, title: 'x', url: '', reason: 'packet R', ask: true, ...extra,
});

async function withBoard(cards, inbox, acks, fn, env = {}, board = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-198-'));
  const sink = await sinkServer();
  freshKeys();
  let srv;
  try {
    writeBoard(data, cards, { dynamic: board.dynamic || null });
    writePulsar(data, board.holder || { seat: 'forge', wave: 'W2' }, board.history || []);
    fs.mkdirSync(path.join(data, 'live', 'inbox'), { recursive: true });
    for (const [seat, rows] of Object.entries(inbox)) {
      fs.writeFileSync(path.join(data, 'live', 'inbox', seat + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    }
    fs.writeFileSync(path.join(data, 'live', 'acks.json'), JSON.stringify(acks));
    srv = start(data, { sink: sink.url, env: { FLEET_MODE: 'full', BIFROST_MISSED_RETRY_S: '1', NUDGE_L1_S: '1', NUDGE_LINE_S: '1', BIFROST_REPLY_TTL_S: '86400', ...env } });
    await srv.ready;
    await fn({ data, srv, sink });
  } finally {
    if (srv) await stop(srv.child);
    await sink.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

const missed = (data, seat, n) => stored(data, seat).filter(l => String(l.id).startsWith('nudge:missed:0xrayai/xray#' + n + ':' + seat));
const bif196 = { key: '0xrayai/bifrost#196', repo: '0xRayAI/bifrost', number: 196, kind: 'issue', state: 'closed', stage: 'done', title: 'reply ttl',
  packet: { raci: 'R=forge A=critic', 'next owner': 'forge' } };
const w7 = (c1556) => ({ id: 'W7', rank: 7, title: 'W7', settled: false, synthesized_at: Date.now() - 3600000, cards: [
  { key: '0xrayai/bifrost#196', repo: '0xRayAI/bifrost', number: 196, title: 'reply ttl' },
  { key: '0xrayai/xray#1556', repo: String(c1556.repo), number: 1556, title: 'kt' },
] });

test('handoffPending: a delivered comment-packet handoff is not wave work until the new R replies', () => {
  const c1556 = collected().find(c => c.number === 1556);
  assert.ok(Number(c1556.comment_handoff_t) > 0);
  assert.equal(handoffPending(c1556), true);
  assert.equal(backlogSkipReason(c1556), 'handoff');
  const acted = { ...structuredClone(c1556), r_reply: { seat: 'nibbler', t: Number(c1556.comment_handoff_t) + 1000, id: 'x' } };
  assert.equal(handoffPending(acted), false);
  // #200: the recipient's reply on a comment-deliverable request is also a standing delivery.
  assert.equal(backlogSkipReason(acted), 'delivered');
  const code = { ...structuredClone(acted), packet: { ...acted.packet, path: 'nibbler opens a PR -> critic review -> merge', acceptance: 'PR merged' } };
  assert.equal(backlogSkipReason(code), '', 'after the new R replies, engineering work is wave work again');
  const plain = { ...structuredClone(c1556) };
  delete plain.comment_handoff_t;
  assert.equal(backlogSkipReason(plain), '');
});

test('replenishWaves: W7 with bifrost#196 closed and xray#1556 handed off ends; xray#1556 is not refilled', () => {
  const c1556 = collected().find(c => c.number === 1556);
  const out = replenishWaves({ waves: [] }, [bif196, c1556], [w7(c1556)], { k: 2 });
  const rec = out.dynamic.find(r => r.id === 'W7');
  assert.equal(rec.settled, true, JSON.stringify(out));
  assert.equal(out.wave, null, 'nothing else is wave work: clean IDLE, not a W8 holding xray#1556');
  const other = { key: 'acme/app#9', repo: 'acme/app', number: 9, kind: 'issue', state: 'live', title: 'next', packet: { raci: 'R=forge' } };
  const next = replenishWaves({ waves: [] }, [bif196, c1556, other], [w7(c1556)], { k: 2 });
  assert.equal(next.wave.wave, 'W8');
  assert.deepEqual(next.wave.cards, ['acme/app#9']);
});

test('routeFallbackHold: a confer pick that owns none of the wave cards moves to the responsible seat', () => {
  const base = { holder: { seat: 'voice', wave: 'W8', claimedAt: '', mark: '' }, table: { voice: { ...voiceRow }, forge: { ...voiceRow, score: 1 } },
    history: [{ kind: 'confer', verdict: 'yes', seat: 'forge', wave: 'W7', picked: 'voice', at: '' }], lastConfer: null };
  const routed = routeFallbackHold(base, { currentWave: 'W8', prefer: 'forge', owners: ['forge'], now: 1000 });
  assert.equal(routed.changed, true);
  assert.equal(routed.state.holder.seat, 'forge');
  assert.equal(routeFallbackHold(base, { currentWave: 'W8', prefer: 'forge', owners: ['forge', 'voice'] }).changed, false, 'pick owns a card');
  assert.equal(routeFallbackHold(base, { currentWave: 'W8', prefer: 'forge' }).changed, false, 'no owners: unchanged (old callers)');
});

test('board: W7 held by voice ends on the delivered handoff and Critic gets one pulsar confer W7 line', async () => {
  const c1556 = collected().find(c => c.number === 1556);
  await withBoard([bif196, c1556], {}, {}, async ({ data, srv }) => {
    await until(async () => (await pulsar(srv)).awaitingConfer === true, 'W7 did not end\n' + srv.logs());
    await until(() => stored(data, 'critic').some(l => String(l.id).startsWith('pulsar:confer:W7:voice')), 'critic got no confer line\n' + JSON.stringify(stored(data, 'critic')));
    await sleep(1200);
    assert.equal(stored(data, 'critic').filter(l => String(l.id).startsWith('pulsar:confer:W7')).length, 1);
    const cards = await (await fetch(srv.base + '/cards')).json();
    assert.ok((cards.cards || []).some(c => c.number === 1556 && c.state !== 'closed'), 'xray#1556 stays open');
  }, {}, { dynamic: [w7(c1556)], holder: { seat: 'voice', wave: 'W7' } });
});

test('board: a standing R reply on xray#1557 is not retried as a missed assignment after the reply TTL', async () => {
  const answered = collected().find(c => c.number === 1557);
  assert.ok(answered.r_reply);
  const control = { ...structuredClone(collected('--before').find(c => c.number === 1557)), key: '0xrayai/xray#1558', number: 1558,
    owner: 'forge', packet: { raci: 'R=forge A=critic', 'next owner': 'forge' } };
  // Live shape: the first missed line came after the 12:32 reply, so the reply comment is not progress since that line.
  const ago = Date.now() - Number(answered.r_reply.t) - 10 * 60000;
  assert.ok(ago > 60000, 'the reply is older than the 60 s TTL');
  const l1 = line('voice', 1557, 'nudge:missed:0xrayai/xray#1557:voice', ago);
  const lCtrl = line('forge', 1558, 'nudge:missed:0xrayai/xray#1558:forge', ago);
  await withBoard([answered, control], { voice: [l1], forge: [lCtrl] }, { voice: [l1.id], forge: [lCtrl.id] }, async ({ data, srv }) => {
    await until(() => missed(data, 'forge', 1558).some(l => l.id.includes(':r1:')), 'control card was not retried\n' + srv.logs());
    await sleep(1500);
    assert.equal(missed(data, 'voice', 1557).length, 1, 'voice reply stands: no r retry\n' + JSON.stringify(stored(data, 'voice')));
  }, { BIFROST_REPLY_TTL_S: '60' });
});
