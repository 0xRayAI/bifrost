// bifrost#189: pulsar seat onboarding, deferred-backlog waves, packet R stall-nudge target, bounded missed-assignment retry.
// Zero external network: pure module checks plus a local board process talking to local webhook and GitHub mocks.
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
import * as waveMod from '../wave-schedule.mjs';
import * as reconcileMod from '../card-reconcile.mjs';
const githubDeferred = reconcileMod.githubDeferred || (() => { throw new Error('githubDeferred missing'); });

const { emptyPulsar, normalizePulsar, recoverPulsar } = pulsarMod;
const onboardPulsarSeats = pulsarMod.onboardPulsarSeats || (() => { throw new Error('onboardPulsarSeats missing'); });
const routeFallbackHold = pulsarMod.routeFallbackHold || (() => { throw new Error('routeFallbackHold missing'); });
const { replenishWaves, backlogSkipReason } = waveMod;

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const hash = s => crypto.createHash('sha256').update(s).digest('hex');

const seed = { window: '0 9 * * 1', waves: [{ id: 'W1', rank: 1, title: 'seeded', cards: [{ key: 'acme/app#1', repo: 'acme/app', number: 1, kind: 'issue' }] }] };
const card = (number, extra = {}) => ({
  key: 'acme/app#' + number, repo: 'acme/app', number, kind: 'issue', title: 'card ' + number, state: 'live', stage: 'open',
  owner: 'arch1', packet: {}, last_beat_t: Date.now() - 2 * 3600000, beats: [], ...extra,
});
const voiceRow = { score: 3, failStreak: 0, lastHeldAt: 1, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false };

// ---- pure: pulsar table ----

test('onboard adds forge and critic, keeps existing rows, scores, and lockouts, and survives normalize', () => {
  const locked = Date.now() + 86400000;
  const base = { ...emptyPulsar(), table: {
    voice: { ...voiceRow },
    critic: { score: 2, failStreak: 3, lastHeldAt: 5, lockedUntilWave: 'W4', lockedUntilMs: locked, hammerUsedInLockout: true },
  } };
  const on = onboardPulsarSeats(base);
  assert.equal(on.changed, true);
  assert.deepEqual(on.added, ['forge']);
  assert.deepEqual(on.state.table.voice, voiceRow);
  assert.equal(on.state.table.critic.score, 2);
  assert.equal(on.state.table.critic.lockedUntilMs, locked);
  assert.equal(on.state.table.critic.hammerUsedInLockout, true);
  assert.equal(on.state.table.forge.score, 1);
  assert.equal(onboardPulsarSeats(on.state).changed, false, 'idempotent');
  const reloaded = normalizePulsar(JSON.parse(JSON.stringify(on.state)));
  assert.equal(reloaded.table.forge.seeded, true, 'onboarded mark persists');
  // Recovery with no responsible seat still falls back to the seat already on the table, not a never-held onboarded seat.
  const rec = recoverPulsar(reloaded, { currentWave: 'W6', prefer: '', now: Date.now() });
  assert.equal(rec.picked, 'voice');
  // Recovery with a responsible seat onboards and assigns it.
  const pref = recoverPulsar(normalizePulsar({ ...emptyPulsar(), table: { voice: { ...voiceRow } } }), { currentWave: 'W6', prefer: 'forge' });
  assert.equal(pref.picked, 'forge');
});

test('a fallback holder moves to the wave responsible seat; a passed or preferred hold stays', () => {
  const base = { ...emptyPulsar(), table: { voice: { ...voiceRow } } };
  const on = onboardPulsarSeats(base).state;
  const fallback = recoverPulsar(on, { currentWave: 'W6', prefer: '', now: 1000 }).state;
  assert.equal(fallback.holder.seat, 'voice');
  const routed = routeFallbackHold(fallback, { currentWave: 'W6', prefer: 'forge', now: 2000 });
  assert.equal(routed.changed, true);
  assert.equal(routed.state.holder.seat, 'forge');
  assert.equal(routed.state.holder.wave, 'W6');
  assert.equal(routed.state.table.voice.score, 3, 'scores untouched');
  const again = routeFallbackHold(routed.state, { currentWave: 'W6', prefer: 'critic', now: 3000 });
  assert.equal(again.changed, false, 'a routed hold is not moved again');
  const preferred = recoverPulsar(on, { currentWave: 'W6', prefer: 'critic', now: 1000 }).state;
  assert.equal(routeFallbackHold(preferred, { currentWave: 'W6', prefer: 'forge' }).changed, false);
  const passed = { ...on, holder: { seat: 'voice', wave: 'W6', claimedAt: 'x', mark: '' }, history: [{ kind: 'pass', seat: 'voice', wave: 'W6' }] };
  assert.equal(routeFallbackHold(passed, { currentWave: 'W6', prefer: 'forge' }).changed, false);
  // The replaced wave: fallback holder of W6, board now on W7 with a responsible seat.
  const moved = routeFallbackHold(fallback, { currentWave: 'W7', prefer: 'forge', now: 2000 });
  assert.equal(moved.state.holder.seat, 'forge');
  assert.equal(moved.state.holder.wave, 'W7');
  const lockedForge = { ...fallback, table: { ...fallback.table, forge: { score: 1, failStreak: 3, lastHeldAt: null, lockedUntilMs: 9000 } } };
  assert.equal(routeFallbackHold(lockedForge, { currentWave: 'W6', prefer: 'forge', now: 2000 }).changed, false, 'locked responsible seat');
});

// ---- pure: deferred backlog waves ----

test('deferred backlog cards are skipped and a wave parked on them takes the actionable packet R cards', () => {
  assert.equal(backlogSkipReason(card(185, { body: 'Found in review.\n\nPriority: backlog, after v5. @forge0x1' })), 'deferred');
  assert.equal(backlogSkipReason(card(185), { deferred: new Set(['acme/app#185']) }), 'deferred');
  assert.equal(backlogSkipReason(card(185, { labels: ['backlog'] })), 'deferred');
  assert.equal(backlogSkipReason(card(186, { title: 'card the ranked backlog' })), '');
  assert.equal(githubDeferred({ body: 'Priority: backlog, after v5.' }), true);
  assert.equal(githubDeferred({ body: 'ordinary issue' }), false);
  const closed1 = card(1, { state: 'closed' });
  const dyn = [{ id: 'W6', title: 'card 185', cards: [{ key: 'acme/app#185', repo: 'acme/app', number: 185 }], settled: false }];
  const cards = [closed1, card(185), card(186, { packet: { raci: 'R=forge A=critic' } }), card(187), card(188, { packet: { 'next owner': 'voice' } })];
  const stuck = replenishWaves(seed, cards, dyn, { k: 2 });
  assert.equal(stuck.wave.wave, 'W6');
  assert.deepEqual(stuck.wave.cards, ['acme/app#185'], 'without the mark the wave stays parked (base behavior)');
  const freed = replenishWaves(seed, cards, dyn, { k: 2, deferred: new Set(['acme/app#185']) });
  assert.equal(freed.wave.wave, 'W6', 'same wave id');
  assert.deepEqual(freed.wave.cards, ['acme/app#186', 'acme/app#188'], 'packet R cards preferred');
  assert.equal(freed.changed, true);
  const stable = replenishWaves(seed, cards, freed.dynamic, { k: 2, deferred: new Set(['acme/app#185']) });
  assert.deepEqual(stable.wave.cards, ['acme/app#186', 'acme/app#188']);
  assert.equal(stable.changed, false);
  const onlyDeferred = replenishWaves(seed, [closed1, card(185)], dyn, { deferred: ['acme/app#185'] });
  assert.equal(onlyDeferred.wave, null);
  assert.equal(onlyDeferred.idle, true);
  const fresh = replenishWaves(seed, cards, [], { k: 2, deferred: new Set(['acme/app#185']) });
  assert.deepEqual(fresh.wave.cards, ['acme/app#186', 'acme/app#188']);
});

// #191 review: prose that mentions "after v5" or "deferred backlog" is live work; only a line-anchored Priority field defers.
const BODY_189 = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'issue-189-body.md'), 'utf8');
test('deferred mark is a line-anchored Priority field: bifrost#189 body text is not deferred, #185 is', () => {
  assert.equal(githubDeferred({ body: BODY_189 }), false);
  assert.equal(backlogSkipReason(card(189, { body: BODY_189 })), '');
  assert.equal(githubDeferred({ body: 'Found in review.\n\nPriority: backlog, after v5. @forge0x1' }), true);
  assert.equal(githubDeferred({ body: '- **Priority:** deferred until v6' }), true);
  assert.equal(githubDeferred({ body: 'Ship this after v5 lands; it was deferred to the next cut.' }), false);
  assert.equal(githubDeferred({ body: 'note: Priority: backlog in prose' }), false);
  assert.equal(waveMod.deferredText('Priority: high\nmentions after v5 here'), false);
  assert.equal(reconcileMod.DEFERRED_LABEL, undefined, 'card-reconcile keeps no second copy of the rule');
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

async function githubMock(items) {
  const gh = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const m = /^\/repos\/([^/]+\/[^/]+)\/issues(?:\/(\d+))?$/.exec(u.pathname);
    if (!m) return send(404, {});
    const repo = m[1].toLowerCase();
    if (m[2]) {
      const it = items[repo + '#' + Number(m[2])];
      if (!it) return send(404, {});
      return send(200, { number: Number(m[2]), state: 'open', body: it.body || '', labels: [], updated_at: new Date().toISOString() });
    }
    const rows = Object.entries(items).filter(([k]) => k.startsWith(repo + '#')).map(([k, v]) => ({ number: Number(k.split('#')[1]), state: 'open', body: v.body || '', labels: [] }));
    return send(200, rows);
  });
  await new Promise(r => gh.listen(0, '127.0.0.1', r));
  return { url: 'http://127.0.0.1:' + gh.address().port, close: () => new Promise(r => gh.close(r)) };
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
      LIVE_SEAT_IDS: 'blinky,critic,forge,mill,near,nibbler,herald,arch1,voice',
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

test('live W6 shape: forge and critic join the table while held, the deferred-backlog wave takes packet R cards, and the fallback holder routes to the responsible seat', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-189-w6-'));
  const sink = await sinkServer();
  const gh = await githubMock({
    'acme/app#185': { body: 'Found in the Strict review.\n\nPriority: backlog, after v5. @forge0x1' },
    'acme/app#186': { body: 'Packet\nraci: R=forge A=critic' },
    'acme/app#188': { body: 'Packet\nraci: R=voice A=critic' },
  });
  freshKeys();
  let srv;
  try {
    writeBoard(data, [
      card(185),
      card(186, { packet: { raci: 'R=forge A=critic', 'next owner': 'forge' } }),
      card(188, { packet: { raci: 'R=voice A=critic' } }),
    ], { dynamic: [{ id: 'W6', title: 'card 185', cards: [{ key: 'acme/app#185', repo: 'acme/app', number: 185, title: 'card 185' }], settled: false }] });
    writePulsar(data, { seat: 'voice', wave: 'W6' }, [{ kind: 'recover', seat: 'voice', wave: 'W6', preferred: false, at: '2026-12-27T19:33:50.741Z' }]);
    srv = start(data, { sink: sink.url, env: {
      COLLECTOR: 'on', COLLECTOR_REPOS: 'acme/app', GITHUB_READ_TOKEN: 'test-read-token', GITHUB_API_URL: gh.url, BIFROST_CARD_SYNC_MS: '250',
    } });
    await srv.ready;
    await until(async () => { const v = await pulsar(srv); return v.table.forge && v.table.critic; }, 'forge/critic not onboarded\n' + srv.logs());
    let view = await pulsar(srv);
    assert.equal(view.table.voice.score, 3, 'existing score preserved');
    assert.equal(view.holder && view.holder.seat !== undefined, true);
    await until(async () => { const v = await pulsar(srv); return v.wave === 'W6' && !v.cards.includes('acme/app#185'); }, 'deferred backlog card still holds W6\n' + srv.logs());
    view = await pulsar(srv);
    assert.ok(view.cards.includes('acme/app#186'), JSON.stringify(view));
    await until(async () => { const v = await pulsar(srv); return v.holder && v.holder.seat === 'forge'; }, 'fallback holder not routed to responsible seat\n' + srv.logs() + JSON.stringify(await pulsar(srv)));
    view = await pulsar(srv);
    assert.equal(view.holder.wave, 'W6');
    assert.equal(view.active, true);
    await until(() => stored(data, 'forge').some(l => l.id === 'pulsar:lead:W6:forge'), 'lead line for forge missing ' + JSON.stringify(stored(data, 'forge')));
    // Hammer can name critic now that critic is on the table (no "seat is not on the table").
    const saved = JSON.parse(fs.readFileSync(path.join(data, 'live', 'pulsar.json'), 'utf8'));
    assert.ok(saved.table.critic && saved.table.forge);
  } finally {
    if (srv) await stop(srv.child);
    await sink.close();
    await gh.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});

test('stall nudge on an assigned card stays on packet R after 15m quiet presence instead of escalating to arch1', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-189-stall-'));
  const sink = await sinkServer();
  freshKeys();
  let srv;
  try {
    writeBoard(data, [card(186, { packet: { raci: 'R=forge A=critic', 'next owner': 'forge' } })]);
    writePulsar(data, { seat: 'forge', wave: 'W2' });
    // forge was last seen 40 minutes ago: quiet presence, not offline.
    const old = new Date(Date.now() - 40 * 60000).toISOString();
    fs.mkdirSync(path.join(data, 'archive', old.slice(0, 10)), { recursive: true });
    fs.writeFileSync(path.join(data, 'archive', old.slice(0, 10), 'acks.jsonl'), JSON.stringify({ seat: 'forge', line: 'old', t_ct: old }) + '\n');
    fs.mkdirSync(path.join(data, 'live', 'inbox'), { recursive: true });
    fs.writeFileSync(path.join(data, 'live', 'inbox', 'forge.jsonl'), JSON.stringify({
      id: 'acme/app!186:open', t_ct: new Date().toISOString(), seat: 'forge', type: 'issue_open', repo: 'acme/app', number: 186, title: 'filed', url: '', reason: 'packet R',
    }) + '\n');
    srv = start(data, { sink: sink.url, env: { NUDGE_L1_S: '1', FLEET_MODE: 'full' } });
    await srv.ready;
    await until(() => nudgesOf(data).some(n => n.card === 'acme/app#186' && n.level === 1), 'no L1 stall nudge\n' + srv.logs());
    await sleep(1500);
    const l1 = nudgesOf(data).filter(n => n.card === 'acme/app#186' && n.level === 1 && !n.closed_at);
    assert.ok(l1.length >= 1);
    assert.equal(l1[l1.length - 1].seat, 'forge', 'stall nudge target: ' + JSON.stringify(l1) + srv.logs());
    assert.equal(l1.some(n => n.seat === 'arch1'), false, 'not escalated to arch1');
    assert.equal(stored(data, 'arch1').some(l => l.type === 'nudge' && Number(l.number) === 186), false, 'arch1 got no stall nudge');
  } finally {
    if (srv) await stop(srv.child);
    await sink.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});

test('missed-assignment recovery retries a bounded number of times after the line is acked with no PR, comment, or handoff; progress and parked cards stop it', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-189-retry-'));
  const sink = await sinkServer();
  freshKeys();
  let srv;
  try {
    writeBoard(data, [
      card(186, { packet: { raci: 'R=forge A=critic', 'next owner': 'forge' } }),
      card(190, { state: 'parked', packet: { raci: 'R=forge A=critic' } }),
      card(193, { packet: { raci: 'R=forge A=critic' }, beats: [{ t: Date.now(), what: 'comment' }] }),
    ]);
    writePulsar(data, { seat: 'voice', wave: 'W2' });
    const oldLine = (n) => JSON.stringify({ id: 'nudge:missed:acme/app#' + n + ':forge', t_ct: new Date(Date.now() - 3600000).toISOString(), seat: 'forge', to: 'forge', type: 'issue_open', repo: 'acme/app', number: n, title: 'x', url: '', reason: 'packet R', ask: true });
    fs.mkdirSync(path.join(data, 'live', 'inbox'), { recursive: true });
    fs.writeFileSync(path.join(data, 'live', 'inbox', 'forge.jsonl'), [oldLine(186), oldLine(190), oldLine(193)].join('\n') + '\n');
    fs.writeFileSync(path.join(data, 'live', 'acks.json'), JSON.stringify({ forge: ['nudge:missed:acme/app#186:forge', 'nudge:missed:acme/app#190:forge', 'nudge:missed:acme/app#193:forge'] }));
    srv = start(data, { sink: sink.url, env: { FLEET_MODE: 'full', BIFROST_MISSED_RETRY_S: '1', BIFROST_MISSED_RETRY_MAX: '2' } });
    await srv.ready;
    const retries = (n) => stored(data, 'forge').filter(l => String(l.id).startsWith('nudge:missed:acme/app#' + n + ':forge:r'));
    await until(() => retries(186).length >= 1, 'no retry line\n' + srv.logs() + JSON.stringify(stored(data, 'forge')));
    // Ack each retry so the next one is allowed; the daily bound stops at 2.
    for (let i = 0; i < 40; i++) {
      for (const l of retries(186)) {
        await fetch(srv.base + '/inbox/forge/ack', { method: 'POST', headers: { authorization: 'Bearer ' + ctx.keys.forge, 'content-type': 'application/json' }, body: JSON.stringify({ id: l.id }) });
      }
      await sleep(250);
    }
    assert.equal(retries(186).length, 2, 'bounded retries: ' + JSON.stringify(retries(186)));
    assert.equal(retries(190).length, 0, 'parked card is not retried');
    assert.equal(retries(193).length, 0, 'a comment on the card stops retries');
  } finally {
    if (srv) await stop(srv.child);
    await sink.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
