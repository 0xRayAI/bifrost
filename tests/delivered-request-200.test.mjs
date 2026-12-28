// bifrost#200: delivered non-code requests leave the wave without a formatted handoff; stalled waves escalate once.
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

const { backlogSkipReason, replenishWaves } = W;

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
    if (board.activity) fs.writeFileSync(path.join(data, 'live', 'activity.jsonl'), board.activity.map(l => JSON.stringify(l)).join('\n') + '\n');
    srv = start(data, { sink: sink.url, env: { FLEET_MODE: 'full', BIFROST_MISSED_RETRY_S: '1', NUDGE_L1_S: '1', NUDGE_LINE_S: '1', BIFROST_REPLY_TTL_S: '86400', ...env } });
    await srv.ready;
    const restart = async () => {
      await stop(srv.child);
      srv = start(data, { sink: sink.url, env: { FLEET_MODE: 'full', BIFROST_MISSED_RETRY_S: '1', NUDGE_L1_S: '1', NUDGE_LINE_S: '1', BIFROST_REPLY_TTL_S: '86400', ...env } });
      await srv.ready;
      return srv;
    };
    await fn({ data, srv, sink, restart });
  } finally {
    if (srv) await stop(srv.child);
    await sink.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}


const waveOfCards = (id, cards) => ({ id, rank: Number(id.slice(1)), title: id, settled: false, synthesized_at: Date.now() - 3600000,
  cards: cards.map(c => ({ key: String(c.key).toLowerCase(), repo: c.repo, number: c.number, title: c.title || 'card' })) });
const codeCard = (number, extra = {}) => ({ key: 'acme/app#' + number, repo: 'acme/app', number, kind: 'issue', state: 'live', stage: 'open',
  title: 'fix ' + number, packet: { raci: 'R=forge A=critic', path: 'forge opens PR -> critic review -> merge', acceptance: 'PR merged' }, ...extra });
const kt = () => collected().find(c => c.number === 1557);

test('#200: xray#1557 delivered by a standing R reply without a handoff ends W9 and stays open', () => {
  const c = kt();
  assert.equal(c.r_reply.seat, 'voice');
  assert.equal(c.comment_handoff_t, undefined);
  assert.equal(backlogSkipReason(c), 'delivered');
  const out = replenishWaves({ waves: [] }, [c], [waveOfCards('W9', [c])], { k: 2 });
  assert.equal(out.dynamic.find(r => r.id === 'W9').settled, true);
  assert.equal(out.wave, null);
  assert.equal(c.state, 'live');
  const next = codeCard(9);
  const refill = replenishWaves({ waves: [] }, [c, next], [waveOfCards('W9', [c])], { k: 2 });
  assert.deepEqual(refill.wave.cards, ['acme/app#9']);
});

test('#200: a later comment deliverable follows the same rule; unanswered, renewed, interim and code work stay', () => {
  const t = Date.now() - 60000;
  const later = { key: 'acme/app#20', repo: 'acme/app', number: 20, kind: 'issue', state: 'live', title: 'research question',
    packet: { raci: 'R=lookout A=critic', path: 'lookout writes the findings as a comment on this issue -> outside team reads it', acceptance: 'Findings posted here' },
    r_reply: { seat: 'lookout', t, id: 'c1' } };
  assert.equal(backlogSkipReason(later), 'delivered');
  const unanswered = { ...later }; delete unanswered.r_reply;
  assert.equal(backlogSkipReason(unanswered), '');
  assert.equal(backlogSkipReason({ ...later, r_ask_t: t + 1 }), '');
  assert.equal(backlogSkipReason({ ...later, issue_ask_t: t + 1 }), '');
  assert.equal(backlogSkipReason({ ...later, r_reply: { seat: 'forge', t } }), '');
  assert.equal(backlogSkipReason({ ...later, r_reply: { seat: 'lookout', t, interim: true } }), '');
  assert.equal(backlogSkipReason({ ...later, beats: [{ t: t + 1, what: 'reopened' }] }), '');
  assert.equal(backlogSkipReason(codeCard(21, { r_reply: { seat: 'forge', t } })), '');
  assert.equal(backlogSkipReason({ ...later, kind: 'pr' }), '');
  const asked = collected('--ask').find(c => c.number === 1557);
  assert.equal(backlogSkipReason(asked), '');
});

test('#200: waves containing only delivered, handed off, deferred or held cards end, seeded or dynamic', () => {
  const c = kt();
  const handed = collected().find(x => x.number === 1556);
  const deferred = codeCard(30, { deferred: true });
  const held = codeCard(31, { state: 'held' });
  const all = [c, handed, deferred, held];
  const out = replenishWaves({ waves: [] }, all, [waveOfCards('W9', all)], { k: 2 });
  assert.equal(out.wave, null);
  const seeded = { waves: [{ id: 'W1', rank: 1, title: 'seed', cards: all.map(x => ({ key: x.key, repo: x.repo, number: x.number })) }] };
  assert.equal(W.nextWave(seeded, all, {}), null);
  const active = codeCard(32);
  const mixed = replenishWaves({ waves: [] }, [...all, active], [waveOfCards('W9', [...all, active])], { k: 2 });
  assert.equal(mixed.wave.wave, 'W9');
});

test('#200 board: W9 ends on delivered xray#1557, Critic gets one confer line, both issues stay open', async () => {
  const c = kt();
  const c1556 = collected().find(x => x.number === 1556);
  await withBoard([c, c1556], {}, {}, async ({ data, srv }) => {
    await until(async () => (await pulsar(srv)).awaitingConfer === true, 'W9 did not end\n' + srv.logs());
    await until(() => stored(data, 'critic').some(l => String(l.id).startsWith('pulsar:confer:W9:voice')), 'critic got no confer line');
    await sleep(1200);
    assert.equal(stored(data, 'critic').filter(l => String(l.id).startsWith('pulsar:confer:W9')).length, 1);
    const cards = await (await fetch(srv.base + '/cards')).json();
    for (const n of [1556, 1557]) assert.ok((cards.cards || []).some(x => x.number === n && x.state !== 'closed'), 'xray#' + n + ' stays open');
  }, {}, { dynamic: [waveOfCards('W9', [c])], holder: { seat: 'voice', wave: 'W9' } });
});

test('#200 board: a newer inbox ask returns a delivered request to wave work', async () => {
  const c = kt();
  const ask = line('voice', 1557, 'packet:followup:1557', 1000, { type: 'packet', from: 'critic' });
  await withBoard([c], { voice: [ask] }, {}, async ({ srv }) => {
    await sleep(1200);
    const v = await pulsar(srv);
    assert.equal(v.wave, 'W9', JSON.stringify(v) + '\n' + srv.logs());
    assert.equal(v.awaitingConfer, false);
  }, {}, { dynamic: [waveOfCards('W9', [c])], holder: { seat: 'voice', wave: 'W9' } });
});

const note = (seat, text, ago = 60000) => ({ id: 'note-' + crypto.randomBytes(4).toString('hex'), seq: 1,
  t_ct: new Date(Date.now() - ago).toISOString(), seat, kind: 'prompt', action: 'received', from: 'routine', to: seat, note: text });

test('#200 board: a holder or lead note releases only the delivered card it names', async () => {
  const a = { key: '0xrayai/xray#1557', repo: '0xRayAI/xray', number: 1557, kind: 'issue', state: 'live', title: 'KT', packet: { raci: 'R=voice' } };
  const b = { key: '0xrayai/bifrost#199', repo: '0xRayAI/bifrost', number: 199, kind: 'issue', state: 'live', title: 'other', packet: { raci: 'R=forge' } };
  const n = note('voice', 'pulsar lead W9: card xray#1557 is voice KT, already delivered on the issue 12:32 CT. no eng change owed; awaiting herald close. bifrost#199 merged 4cb466f.');
  await withBoard([a, b], {}, {}, async ({ srv }) => {
    await until(async () => {
      const v = await pulsar(srv);
      return v.wave !== 'W9';
    }, 'board note did not end W9\n' + srv.logs());
    const v = await pulsar(srv);
    assert.deepEqual(v.cards, ['0xrayai/bifrost#199']);
  }, {}, { dynamic: [waveOfCards('W9', [a])], holder: { seat: 'voice', wave: 'W9' }, activity: [n] });
});

test('#200 board: an unauthorized or negated board note does not release a card', async () => {
  const a = { key: '0xrayai/xray#1557', repo: '0xRayAI/xray', number: 1557, kind: 'issue', state: 'live', title: 'KT', packet: { raci: 'R=voice' } };
  const notes = [
    note('herald', 'xray#1557 already delivered; no engineering change owed.'),
    note('voice', 'xray#1557 not delivered; no engineering change owed.'),
  ];
  await withBoard([a], {}, {}, async ({ srv }) => {
    await sleep(1200);
    const v = await pulsar(srv);
    assert.equal(v.wave, 'W9', JSON.stringify(v) + '\n' + srv.logs());
  }, {}, { dynamic: [waveOfCards('W9', [a])], holder: { seat: 'voice', wave: 'W9' }, activity: notes });
});

test('#200 board: a held wave without card progress escalates once to Critic, including across restart', async () => {
  const old = Date.now() - 3 * 3600000;
  const c = codeCard(40, { last_beat_t: Date.now() - 1000, beats: [
    { t: old, what: 'opened', id: 'o' },
    { t: Date.now() - 1000, what: 'activity', via: 'activity', id: 'act:1', note: 'still here' },
  ] });
  await withBoard([c], {}, {}, async ({ data, srv, restart }) => {
    const stalls = () => stored(data, 'critic').filter(l => String(l.id).startsWith('pulsar:stall:W9:voice'));
    await until(() => stalls().length === 1, 'no stall escalation\n' + srv.logs() + '\n' + JSON.stringify(stored(data, 'critic')));
    await sleep(1500);
    assert.equal(stalls().length, 1);
    assert.match(stalls()[0].reason, /confer or reroute/);
    const v = await pulsar(srv);
    assert.equal(v.wave, 'W9', 'escalation asks Critic; it does not close or drop the work');
    const again = await restart();
    await pulsar(again);
    await sleep(1200);
    assert.equal(stalls().length, 1, 'restart does not repeat the escalation');
  }, {}, { dynamic: [waveOfCards('W9', [c])], holder: { seat: 'voice', wave: 'W9' } });
});

test('#200 board: recent card progress prevents a stall escalation', async () => {
  const c = codeCard(41, { last_beat_t: Date.now(), beats: [{ t: Date.now() - 60000, what: 'comment', id: 'c' }] });
  await withBoard([c], {}, {}, async ({ data, srv }) => {
    await pulsar(srv);
    await sleep(1500);
    assert.equal(stored(data, 'critic').filter(l => String(l.id).startsWith('pulsar:stall:')).length, 0);
  }, {}, { dynamic: [waveOfCards('W9', [c])], holder: { seat: 'voice', wave: 'W9' } });
});
