import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chicagoParts,
  conferPulsar,
  emptyPulsar,
  hammerPulsar,
  nextMondayNineChicago,
  passPulsar,
  approvePulsarTransfer,
  pickNext,
  settleLockouts,
  viewPulsar,
} from '../pulsar.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function held(seat, wave, score = 1) {
  const state = emptyPulsar();
  state.table[seat] = { score, failStreak: 0, lastHeldAt: 1, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false };
  state.holder = { seat, wave, claimedAt: new Date(1).toISOString(), mark: '\u{1F52B}' };
  return state;
}

test('yes adds 1 and clears the streak', () => {
  const state = held('voice', 'W2', 1);
  state.table.voice.failStreak = 2;
  const out = conferPulsar(state, { verdict: 'yes', now: Date.parse('2026-12-22T16:00:00Z'), currentWave: 'W3' });
  assert.equal(out.ok, true);
  assert.equal(out.state.table.voice.score, 2);
  assert.equal(out.state.table.voice.failStreak, 0);
});

test('no subtracts 1, floors at 0, and adds one to the streak', () => {
  const state = held('voice', 'W2', 1);
  const first = conferPulsar(state, { verdict: 'no', now: Date.parse('2026-12-22T16:00:00Z'), currentWave: 'W3' });
  assert.equal(first.state.table.voice.score, 0);
  assert.equal(first.state.table.voice.failStreak, 1);
  first.state.holder = { seat: 'voice', wave: 'W3', claimedAt: new Date(2).toISOString(), mark: '\u{1F52B}' };
  const second = conferPulsar(first.state, { verdict: 'no', now: Date.parse('2026-12-23T16:00:00Z'), currentWave: 'W4' });
  assert.equal(second.state.table.voice.score, 0);
  assert.equal(second.state.table.voice.failStreak, 2);
});

test('third consecutive no starts a one-wave lockout ending at the next Chicago Monday 09:00, including DST', () => {
  let state = held('voice', 'W2', 1);
  const nos = [
    ['W3', '2026-03-03T16:00:00Z'],
    ['W4', '2026-03-04T16:00:00Z'],
    ['W5', '2026-03-06T16:00:00Z'],
  ];
  let out;
  for (const [wave, at] of nos) {
    state.holder = { seat: 'voice', wave: 'OLD', claimedAt: new Date(1).toISOString(), mark: '\u{1F52B}' };
    out = conferPulsar(state, { verdict: 'no', now: Date.parse(at), currentWave: wave });
    assert.equal(out.ok, true);
    state = out.state;
  }
  assert.equal(state.table.voice.failStreak, 3);
  assert.equal(state.table.voice.score, 0);
  const until = state.table.voice.lockedUntilMs;
  assert.equal(until, nextMondayNineChicago(Date.parse('2026-03-06T16:00:00Z')));
  const parts = chicagoParts(until);
  assert.equal(parts.weekday, 1);
  assert.equal(parts.hour, 9);
  assert.equal(parts.minute, 0);
  // 2026-03-08 is the US spring-forward Sunday, so the following Monday is CDT.
  const chicago = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', timeZoneName: 'short', hour: 'numeric' }).format(new Date(until));
  assert.match(chicago, /CDT/);
  const before = until - 60000;
  assert.equal(pickNext(state, { now: before }), null);
  settleLockouts(state, until);
  assert.equal(state.table.voice.failStreak, 0);
  assert.equal(state.table.voice.score, 0);
  assert.equal(state.table.voice.lockedUntilMs, null);
});

test('locked-out row is skipped and the next eligible row is picked', () => {
  const state = emptyPulsar();
  const now = Date.parse('2026-12-22T16:00:00Z');
  state.table.voice = { score: 5, failStreak: 3, lastHeldAt: 1, lockedUntilWave: 'W3', lockedUntilMs: now + 86400000, hammerUsedInLockout: false };
  state.table.forge = { score: 2, failStreak: 0, lastHeldAt: 2, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false };
  state.table.critic = { score: 1, failStreak: 0, lastHeldAt: 3, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false };
  assert.equal(pickNext(state, { now }), 'forge');
});

test('tie uses longest time since the last hold, and a new back wins the tie', () => {
  const state = emptyPulsar();
  const now = Date.parse('2026-12-22T16:00:00Z');
  state.table.forge = { score: 2, failStreak: 0, lastHeldAt: now - 1000, lockedUntilMs: null, lockedUntilWave: null, hammerUsedInLockout: false };
  state.table.critic = { score: 2, failStreak: 0, lastHeldAt: now - 9000, lockedUntilMs: null, lockedUntilWave: null, hammerUsedInLockout: false };
  assert.equal(pickNext(state, { now }), 'critic');
  state.table.voice = { score: 2, failStreak: 0, lastHeldAt: null, lockedUntilMs: null, lockedUntilWave: null, hammerUsedInLockout: false };
  assert.equal(pickNext(state, { now }), 'voice');
});

test('UNREVIEWED leaves the score and the streak unchanged and keeps the hold', () => {
  const state = held('voice', 'W2', 1);
  state.table.voice.failStreak = 2;
  const out = conferPulsar(state, { verdict: 'unreviewed', now: Date.now(), currentWave: 'W3' });
  assert.equal(out.ok, true);
  assert.equal(out.state.table.voice.score, 1);
  assert.equal(out.state.table.voice.failStreak, 2);
  assert.equal(out.state.holder.seat, 'voice');
  assert.equal(out.state.lastConfer, null);
});

test('one solar hammer pass overrides a single pick and leaves score, streak, and lockout alone', () => {
  const now = Date.parse('2026-12-22T16:00:00Z');
  const state = emptyPulsar();
  state.table.voice = { score: 0, failStreak: 3, lastHeldAt: 1, lockedUntilWave: 'W3', lockedUntilMs: now + 3600000, hammerUsedInLockout: false };
  state.table.forge = { score: 4, failStreak: 0, lastHeldAt: 2, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false };
  state.lastConfer = { seat: 'critic', verdict: 'yes', wave: 'W2', at: new Date(now).toISOString(), hammerUsed: false, picked: 'forge' };
  state.holder = { seat: 'forge', wave: 'W3', claimedAt: new Date(now).toISOString(), mark: '\u{1F52B}' };
  const lock = state.table.voice.lockedUntilMs;
  const out = hammerPulsar(state, { action: 'admit', seat: 'voice', now, currentWave: 'W3' });
  assert.equal(out.ok, true);
  assert.equal(out.state.holder.seat, 'voice');
  assert.equal(out.state.table.voice.score, 0);
  assert.equal(out.state.table.voice.failStreak, 3);
  assert.equal(out.state.table.voice.lockedUntilMs, lock);
  assert.equal(out.state.history.at(-1).onChain, false);

  const boosted = emptyPulsar();
  boosted.table.forge = { score: 4, failStreak: 0, lastHeldAt: 2, lockedUntilMs: null, lockedUntilWave: null, hammerUsedInLockout: false };
  boosted.table.critic = { score: 2, failStreak: 0, lastHeldAt: 3, lockedUntilMs: null, lockedUntilWave: null, hammerUsedInLockout: false };
  boosted.lastConfer = { seat: 'voice', verdict: 'yes', wave: 'W2', at: new Date(now).toISOString(), hammerUsed: false, picked: 'forge' };
  boosted.holder = { seat: 'forge', wave: 'W3', claimedAt: new Date(now).toISOString(), mark: '\u{1F52B}' };
  const excluded = hammerPulsar(boosted, { action: 'exclude', seat: 'forge', now, currentWave: 'W3' });
  assert.equal(excluded.ok, true);
  assert.equal(excluded.state.holder.seat, 'critic');
  assert.equal(excluded.state.table.forge.score, 4);
  assert.equal(excluded.state.table.forge.failStreak, 0);
});

test('second hammer pass in the same lockout is refused', () => {
  const now = Date.parse('2026-12-22T16:00:00Z');
  const state = emptyPulsar();
  state.table.voice = { score: 0, failStreak: 3, lastHeldAt: 1, lockedUntilWave: 'W3', lockedUntilMs: now + 3600000, hammerUsedInLockout: false };
  state.table.forge = { score: 4, failStreak: 0, lastHeldAt: 2, lockedUntilMs: null, lockedUntilWave: null, hammerUsedInLockout: false };
  state.lastConfer = { seat: 'critic', verdict: 'no', wave: 'W2', at: new Date(now).toISOString(), hammerUsed: false, picked: 'forge' };
  const first = hammerPulsar(state, { action: 'admit', seat: 'voice', now, currentWave: 'W3' });
  assert.equal(first.ok, true);
  first.state.lastConfer = { ...first.state.lastConfer, hammerUsed: false };
  const second = hammerPulsar(first.state, { action: 'admit', seat: 'voice', now: now + 1000, currentWave: 'W3' });
  assert.equal(second.ok, false);
  assert.equal(second.status, 409);
});

test('hammer without a recorded confer is refused', () => {
  const out = hammerPulsar(emptyPulsar(), { action: 'admit', seat: 'voice', now: Date.now(), currentWave: 'W2' });
  assert.equal(out.status, 400);
});

test('new back can be handed the pulsar when free, and not while someone holds it', () => {
  const proposed = passPulsar(emptyPulsar(), { seat: 'voice', wave: 'W2', now: Date.parse('2026-12-22T16:00:00Z'), by: 'owner' });
  assert.equal(proposed.ok, true);
  assert.equal(proposed.state.holder, null, 'pass waits for Dynamo approval');
  assert.equal(proposed.state.pendingTransfer.to, 'voice');
  assert.equal(proposed.state.table.voice.score, 1);
  const free = approvePulsarTransfer(proposed.state, { approve: true, now: Date.parse('2026-12-22T16:00:01Z') });
  assert.equal(free.ok, true);
  assert.equal(free.state.holder.seat, 'voice');
  assert.equal(free.state.holder.wave, 'W2');
  assert.equal(free.state.holder.mark, '\u{1F52B}');
  assert.equal(free.state.table.voice.score, 1);
  assert.equal(free.state.table.voice.failStreak, 0);
  const again = passPulsar(free.state, { seat: 'forge', wave: 'W2', now: Date.now(), by: 'owner' });
  assert.equal(again.ok, false);
  assert.equal(again.status, 409);
  const view = viewPulsar(free.state, { currentWave: 'W3', now: Date.now() });
  assert.equal(view.active, false);
  assert.equal(view.awaitingConfer, true);
  assert.equal(view.holder.seat, 'voice');
});

function start(data, extra = {}) {
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    env: {
      PORT: '0',
      MESH_PASSWORD: 'pw-' + crypto.randomBytes(4).toString('hex'),
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      INGEST_SECRET: extra.INGEST_SECRET,
      PATH: process.env.PATH,
      MESH_DATA_DIR: data,
      COLLECTOR: 'off',
      LIVE_PUBLIC: '1',
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', d => { logs += d; });
  child.stderr.on('data', d => { logs += d; });
  const baseOf = () => { const m = /listening on :(\d+)/.exec(logs); return m ? `http://127.0.0.1:${m[1]}` : null; };
  const ready = (async () => {
    for (let i = 0; i < 300; i++) {
      const base = baseOf();
      try { if (base && (await fetch(base + '/healthz')).ok) return; } catch { /* not up */ }
      await new Promise(r => setTimeout(r, 100));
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

test('HTTP pulsar read is open, mutations require auth, and a free pass round-trips', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-pulsar-'));
  const ingest = crypto.randomBytes(32).toString('hex');
  const criticKey = 'critic-' + crypto.randomBytes(8).toString('hex');
  const blinkyKey = 'blinky-' + crypto.randomBytes(8).toString('hex');
  const forgeKey = 'forge-' + crypto.randomBytes(8).toString('hex');
  const dynamoKey = 'dynamo-' + crypto.randomBytes(8).toString('hex');
  const hash = s => crypto.createHash('sha256').update(s).digest('hex');
  const mcpCalls = [];
  const mcp = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      mcpCalls.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, tool: 'evaluate_governance', result: { recommendation: 'PASS', governanceIsotopeId: 'blurrn-core-test', confidence: 0.9, resonanceScore: 0.8 } }));
    });
  });
  await new Promise((r) => mcp.listen(0, '127.0.0.1', r));
  mcp.url = 'http://127.0.0.1:' + mcp.address().port;
  const srv = start(data, {
    INGEST_SECRET: ingest,
    SEAT_KEYS: JSON.stringify({ critic: hash(criticKey), blinky: hash(blinkyKey), forge: hash(forgeKey), dynamo: hash(dynamoKey) }),
    SEAT_WEBHOOKS: JSON.stringify({ dynamo: { url: 'http://127.0.0.1:9/dynamo' } }), WAKE_KEY_DYNAMO: 'kd',
    // Programmatic Dynamo MCP governance against a local mock (never the live hammer.rippel.ai).
    DYNAMO_MCP_URL: mcp.url,
  });
  try {
    await srv.ready;
    const empty = await fetch(srv.base + '/pulsar');
    assert.equal(empty.status, 200);
    const body = await empty.json();
    assert.equal(body.holder, null);
    assert.equal(body.mark, '\u{1F52B}');

    const anon = await fetch(srv.base + '/pulsar/pass', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seat: 'forge' }) });
    assert.equal(anon.status, 401);

    const wrong = await fetch(srv.base + '/pulsar/pass', { method: 'POST', headers: { authorization: 'Bearer ' + forgeKey, 'content-type': 'application/json' }, body: JSON.stringify({ seat: 'forge' }) });
    assert.equal(wrong.status, 403);

    const passed = await fetch(srv.base + '/pulsar/pass', { method: 'POST', headers: { 'x-live-ingest': ingest, 'content-type': 'application/json' }, body: JSON.stringify({ seat: 'forge' }) });
    const passedBody = await passed.json();
    assert.equal(passed.status, 200, JSON.stringify(passedBody) + '\n' + srv.logs());
    assert.equal(passedBody.holder.seat, 'forge', 'pass is approved programmatically by the Dynamo MCP mock');
    assert.equal(passedBody.pendingTransfer, null);
    assert.equal(mcpCalls.length, 1);
    assert.equal(mcpCalls[0].path, '/call_connected_tool');
    assert.equal(mcpCalls[0].body.tool_name, 'evaluate_governance');
    const manual = await fetch(srv.base + '/pulsar/approve', { method: 'POST', headers: { authorization: 'Bearer ' + dynamoKey, 'content-type': 'application/json' }, body: JSON.stringify({ approve: true }) });
    assert.equal(manual.status, 410, 'manual bot-seat approval is retired');
    assert.ok(passedBody.holder.wave);
    assert.equal(passedBody.table.forge.score, 1);

    const heldAgain = await fetch(srv.base + '/pulsar/confer', { method: 'POST', headers: { authorization: 'Bearer ' + blinkyKey, 'content-type': 'application/json' }, body: JSON.stringify({ verdict: 'yes' }) });
    assert.equal(heldAgain.status, 403);

    const early = await fetch(srv.base + '/pulsar/confer', { method: 'POST', headers: { authorization: 'Bearer ' + criticKey, 'content-type': 'application/json' }, body: JSON.stringify({ verdict: 'yes' }) });
    assert.equal(early.status, 409);

    const silent = await fetch(srv.base + '/pulsar/confer', { method: 'POST', headers: { authorization: 'Bearer ' + criticKey, 'content-type': 'application/json' }, body: JSON.stringify({ verdict: 'unreviewed' }) });
    assert.equal(silent.status, 200);
    const silentBody = await silent.json();
    assert.equal(silentBody.table.forge.score, 1);
    assert.equal(silentBody.holder.seat, 'forge');

    const blocked = await fetch(srv.base + '/pulsar/pass', { method: 'POST', headers: { authorization: 'Bearer ' + blinkyKey, 'content-type': 'application/json' }, body: JSON.stringify({ seat: 'critic' }) });
    assert.equal(blocked.status, 409);

    const saved = JSON.parse(fs.readFileSync(path.join(data, 'live', 'pulsar.json'), 'utf8'));
    assert.equal(saved.holder.seat, 'forge');

    const page = await fetch(srv.base + '/');
    const html = await page.text();
    assert.match(html, /fetch\('\/pulsar'/);
    assert.match(html, /PULSAR_HOLDER/);
  } finally {
    await stop(srv.child);
    await new Promise((r) => mcp.close(r));
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});

test('HTTP confer after the held wave closes records yes and picks the next holder', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-pulsar-closed-'));
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
    holder: { seat: 'forge', wave: 'CLOSED', claimedAt: '2026-12-01T00:00:00.000Z', mark: '\u{1F52B}' },
    table: {
      forge: { score: 1, failStreak: 0, lastHeldAt: 1, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
      critic: { score: 1, failStreak: 0, lastHeldAt: null, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
    },
    history: [],
    lastConfer: null,
  }));
  const ingest = crypto.randomBytes(32).toString('hex');
  const criticKey = 'critic-' + crypto.randomBytes(8).toString('hex');
  const hash = s => crypto.createHash('sha256').update(s).digest('hex');
  const srv = start(data, { INGEST_SECRET: ingest, SEAT_KEYS: JSON.stringify({ critic: hash(criticKey) }) });
  try {
    await srv.ready;
    const before = await (await fetch(srv.base + '/pulsar')).json();
    assert.equal(before.holder.seat, 'forge');
    assert.equal(before.active, false);
    const res = await fetch(srv.base + '/pulsar/confer', { method: 'POST', headers: { authorization: 'Bearer ' + criticKey, 'content-type': 'application/json' }, body: JSON.stringify({ verdict: 'yes' }) });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.table.forge.score, 2);
    assert.equal(body.table.forge.failStreak, 0);
    assert.ok(body.lastConfer);
    assert.equal(body.lastConfer.verdict, 'yes');
  } finally {
    await stop(srv.child);
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});

// #177: a held wave whose cards closed and left the board must stop counting as open.
function waveSeedFixture(data, { boardCards, closedStates }) {
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  const seed = {
    window: '0 9 * * 1',
    waves: [
      { id: 'W2', rank: 2, title: 'held', cards: [{ key: 'acme/app#389', repo: 'acme/app', number: 389, kind: 'issue' }] },
      { id: 'W3', rank: 3, title: 'next', cards: [{ key: 'acme/app#500', repo: 'acme/app', number: 500, kind: 'issue' }] },
    ],
  };
  const seedFile = path.join(data, 'seed.json');
  fs.writeFileSync(seedFile, JSON.stringify(seed));
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({ updated_ct: new Date().toISOString(), cards: boardCards }));
  if (closedStates) {
    fs.writeFileSync(path.join(data, 'live', 'closed-cards.json'), JSON.stringify({ states: closedStates, originals: [] }));
  }
  fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
    holder: { seat: 'voice', wave: 'W2', claimedAt: '2026-12-01T00:00:00.000Z', mark: '\u{1F52B}' },
    table: {
      voice: { score: 1, failStreak: 0, lastHeldAt: 1, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
      critic: { score: 1, failStreak: 0, lastHeldAt: null, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
    },
    history: [],
    lastConfer: null,
  }));
  return seedFile;
}

const waveCard = (number, state = 'live') => ({
  key: 'acme/app#' + number, repo: 'acme/app', number, kind: 'issue', title: 'card ' + number,
  state, stage: state === 'closed' ? 'done' : 'open',
});

async function withWaveServer(fixture, fn) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-pulsar-177-'));
  const seedFile = waveSeedFixture(data, fixture);
  const criticKey = 'critic-' + crypto.randomBytes(8).toString('hex');
  const hash = s => crypto.createHash('sha256').update(s).digest('hex');
  const srv = start(data, {
    INGEST_SECRET: crypto.randomBytes(32).toString('hex'),
    BIFROST_WAVE_SEED: seedFile,
    SEAT_KEYS: JSON.stringify({ critic: hash(criticKey) }),
  });
  try {
    await srv.ready;
    await fn({ srv, criticKey });
  } finally {
    await stop(srv.child);
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

async function conferYes(srv, criticKey) {
  const res = await fetch(srv.base + '/pulsar/confer', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + criticKey, 'content-type': 'application/json' },
    body: JSON.stringify({ verdict: 'yes' }),
  });
  return { status: res.status, body: await res.json() };
}

test('HTTP held wave stays open while its card is open on the board (#177)', async () => {
  await withWaveServer({ boardCards: [waveCard(389), waveCard(500)] }, async ({ srv, criticKey }) => {
    const view = await (await fetch(srv.base + '/pulsar')).json();
    assert.equal(view.wave, 'W2');
    assert.equal(view.active, true);
    assert.equal(view.awaitingConfer, false);
    const confer = await conferYes(srv, criticKey);
    assert.equal(confer.status, 409, JSON.stringify(confer.body));
  });
});

test('HTTP held wave whose closed card left the board awaits confer and confer rotates (#177)', async () => {
  // #389 closed on GitHub, recorded by closed-card reconciliation, and pruned from the board.
  await withWaveServer({
    boardCards: [waveCard(500)],
    closedStates: [['acme/app#389', { closed: true, t: Date.now() - 60000, observedAt: Date.now(), merged: false }]],
  }, async ({ srv, criticKey }) => {
    const view = await (await fetch(srv.base + '/pulsar')).json();
    assert.equal(view.wave, 'W3', JSON.stringify(view) + '\n' + srv.logs());
    assert.equal(view.active, false);
    assert.equal(view.awaitingConfer, true);
    const confer = await conferYes(srv, criticKey);
    assert.equal(confer.status, 200, JSON.stringify(confer.body));
    assert.equal(confer.body.lastConfer.verdict, 'yes');
    assert.equal(confer.body.lastConfer.wave, 'W2');
    assert.equal(confer.body.holder, null, 'confer opens a riddle race instead of auto-picking (#208)');
    assert.ok(confer.body.race && confer.body.race.open === true && confer.body.race.wave === 'W3');
    assert.equal(confer.body.table.voice.score, 2);
  });
});

test('HTTP held wave card missing from the board with no settled record stays open (#177)', async () => {
  await withWaveServer({ boardCards: [waveCard(500)] }, async ({ srv, criticKey }) => {
    const view = await (await fetch(srv.base + '/pulsar')).json();
    assert.equal(view.wave, 'W2');
    assert.equal(view.active, true);
    assert.equal(view.awaitingConfer, false);
    const confer = await conferYes(srv, criticKey);
    assert.equal(confer.status, 409, JSON.stringify(confer.body));
  });
});
