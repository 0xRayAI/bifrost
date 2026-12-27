// bifrost#193: collector cards built from xray#1556/#1557 comments drive the board's missed-assignment and stall nudges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

async function withBoard(cards, inbox, acks, fn, env = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-193-'));
  const sink = await sinkServer();
  freshKeys();
  let srv;
  try {
    writeBoard(data, cards);
    writePulsar(data, { seat: 'forge', wave: 'W2' });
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

test('xray#1556 handoff stops waking lookout; xray#1557 voice reply stops missed-assignment and stall nudges', async () => {
  const cards = collected();
  const c1556 = cards.find(c => c.number === 1556);
  const c1557 = cards.find(c => c.number === 1557);
  assert.equal(c1556.packet.raci, 'R=nibbler A=Blaze C=lookout I=bity');
  assert.equal(c1556.packet['next owner'], 'nibbler');

  // A control card with no reply must still be retried.
  const control = { ...structuredClone(collected('--before').find(c => c.number === 1557)), key: '0xrayai/xray#1558', number: 1558,
    owner: 'forge', packet: { raci: 'R=forge A=critic', 'next owner': 'forge' } };
  const ago = 3.5 * 3600000;
  const lLook = line('lookout', 1556, 'nudge:missed:0xrayai/xray#1556:lookout', ago);
  const lVoice = line('voice', 1557, 'nudge:missed:0xrayai/xray#1557:voice', ago);
  const lCtrl = line('forge', 1558, 'nudge:missed:0xrayai/xray#1558:forge', ago);
  const openLook = line('lookout', 1556, '0xRayAI/xray!1556:open:r:lookout', ago);
  const openVoice = line('voice', 1557, '0xRayAI/xray!1557:open:r:voice', ago);

  await withBoard([c1556, c1557, control],
    { lookout: [lLook, openLook], voice: [lVoice, openVoice], forge: [lCtrl] },
    { lookout: [lLook.id], voice: [lVoice.id], forge: [lCtrl.id] },
    async ({ data, srv, sink }) => {
      await until(() => missed(data, 'forge', 1558).some(l => l.id.includes(':r1:')), 'control card was not retried\n' + srv.logs());
      await until(() => nudgesOf(data).some(n => n.card === '0xrayai/xray#1558'), 'control card got no stall nudge\n' + srv.logs());
      await sleep(1500);
      assert.equal(missed(data, 'voice', 1557).length, 1, 'voice replied, so no retry\n' + JSON.stringify(stored(data, 'voice')));
      assert.equal(missed(data, 'lookout', 1556).length, 1, 'lookout handed off, so no retry');
      const ns = nudgesOf(data);
      assert.equal(ns.filter(n => n.card === '0xrayai/xray#1557' && !n.closed_at).length, 0, 'no stall nudge on answered 1557\n' + JSON.stringify(ns));
      assert.equal(ns.filter(n => n.seat === 'voice' && Number(n.number) === 1557 && !n.closed_at).length, 0, 'no line nudge on answered 1557');
      assert.equal(ns.filter(n => n.seat === 'lookout' && Number(n.number) === 1556 && !n.closed_at).length, 0, 'no nudge to previous owner lookout\n' + JSON.stringify(ns));
      const woke = JSON.stringify(sink.got);
      assert.equal(woke.includes('0xrayai/xray#1557'), false, 'voice was not woken for 1557');
      const view = await (await fetch(srv.base + '/cards')).json();
      const shown = (view.cards || []).find(c => c.number === 1556);
      assert.ok(shown, JSON.stringify(view).slice(0, 500));
      assert.equal(shown.packet['next owner'], 'nibbler');
    });
});

test('answered issue gets no first missed-assignment line; a newer ask resumes missed-assignment recovery', async () => {
  const answered = collected().find(c => c.number === 1557);
  const asked = collected('--ask').find(c => c.number === 1557);
  assert.ok(answered.r_reply);
  assert.equal(asked.r_reply, undefined);
  const second = { ...asked, key: '0xrayai/xray#1559', number: 1559 };
  const third = { ...structuredClone(answered), key: '0xrayai/xray#1560', number: 1560 };
  const ago = 3.5 * 3600000;
  const l1 = line('voice', 1559, 'nudge:missed:0xrayai/xray#1559:voice', ago);
  const l2 = line('voice', 1560, 'nudge:missed:0xrayai/xray#1560:voice', ago);
  // A newer board packet to voice after its reply is a new ask.
  const boardAsk = line('voice', 1560, 'board:1560:ask', 30 * 60000, { type: 'packet', kind: 'dispatch', from: 'forge', reason: 'dispatch' });

  await withBoard([answered, second, third],
    { voice: [l1, l2, boardAsk] },
    { voice: [l1.id, l2.id, boardAsk.id] },
    async ({ data, srv }) => {
      await until(() => missed(data, 'voice', 1559).some(l => l.id.includes(':r1:')), 'newer comment ask did not resume retry\n' + srv.logs() + JSON.stringify(stored(data, 'voice')));
      await until(() => missed(data, 'voice', 1560).some(l => l.id.includes(':r1:')), 'newer board ask did not resume retry\n' + srv.logs() + JSON.stringify(stored(data, 'voice')));
      await sleep(1200);
      assert.equal(missed(data, 'voice', 1557).length, 0, 'answered issue gets no missed-assignment line');
    });
});

test('bifrost#196: an R reply older than the reply TTL no longer suppresses stall nudges', async () => {
  const answered = collected().find(c => c.number === 1557);
  assert.ok(answered.r_reply);
  const ago = 3.5 * 3600000;
  const l1 = line('voice', 1557, 'nudge:missed:0xrayai/xray#1557:voice', ago);
  await withBoard([answered], { voice: [l1] }, { voice: [l1.id] }, async ({ data, srv }) => {
    await until(() => nudgesOf(data).some(n => n.card === '0xrayai/xray#1557' && !n.closed_at), 'expired reply did not resume stall nudges\n' + srv.logs());
  }, { BIFROST_REPLY_TTL_S: '60' });
});
