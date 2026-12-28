// Blaze 2026-12-28 (#208 follow-up): hidden rotating Blastr Run algorithm + Dynamo external vote on every Pulsar transfer.
// Critic Strict FAIL review 6530378910 blockers: per-seat race fanout, claim eligibility, brute-force cap, Blastr Run naming.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Local mock of the external Dynamo MCP (POST /call_connected_tool, evaluate_governance). Never calls hammer.rippel.ai.
// mode.recommendation picks the verdict; mode.fail makes the mock answer HTTP 500 (fail-closed -> pending stays).
const mcpMode = { recommendation: 'PASS', fail: false };
async function mockDynamoMcp() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      calls.push({ path: req.url, body });
      if (mcpMode.fail) { res.writeHead(500); res.end('boom'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, tool: 'evaluate_governance', result: { recommendation: mcpMode.recommendation, governanceIsotopeId: 'blurrn-core-test', confidence: 0.9, resonanceScore: 0.8 } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { calls, url: 'http://127.0.0.1:' + srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}

import { fileURLToPath } from 'node:url';
import * as pulsarMod from '../pulsar.mjs';

const { emptyPulsar, normalizePulsar, viewPulsar, openRiddleRace, claimPulsar, approvePulsarTransfer, passPulsar, BLASTR_FAMILY_COUNT } = pulsarMod;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function solvePrompt(prompt) {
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

const baseRow = (over = {}) => ({
  score: 1, failStreak: 0, lastHeldAt: 1, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false, ...over,
});

function sinkServer() {
  const got = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { got.push({ path: req.url }); res.writeHead(200); res.end('ok'); });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => {
    resolve({ url: 'http://127.0.0.1:' + srv.address().port, got, close: () => new Promise((r) => srv.close(r)) });
  }));
}

function startServer(dataDir, { sinkUrl, seatKeys, ingest, mcpUrl }) {
  const port = 28000 + Math.floor(Math.random() * 14000);
  const webhooks = {};
  for (const s of ['forge', 'critic', 'voice', 'dynamo']) webhooks[s] = { url: sinkUrl + '/' + s };
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DYNAMO_MCP_URL: mcpUrl,
      PORT: String(port), HOST: '127.0.0.1', MESH_DATA_DIR: dataDir, COLLECTOR: 'off',
      INGEST_SECRET: ingest, SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      SEAT_KEYS: JSON.stringify(seatKeys), SEAT_WEBHOOKS: JSON.stringify(webhooks),
      WAKE_BATCH_S: '0', WAKE_STAGGER_MS: '0', WAKE_COALESCE_MS: '20', WAKE_RETRY_MS: '10', WAKE_DEBOUNCE_S: '0',
      SEAT_WAKE_FILTER: 'all',
      WAKE_KEY_CRITIC: 'kc', WAKE_KEY_VOICE: 'kv', WAKE_KEY_FORGE: 'kf', WAKE_KEY_DYNAMO: 'kd', WAKE_KEY_HERALD: 'kh',
      BIFROST_WAVE_SEED: path.join(dataDir, 'seed.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const base = 'http://127.0.0.1:' + port;
  const ready = (async () => {
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(base + '/healthz'); if (r.ok) return; } catch {}
      await sleep(100);
    }
    throw new Error('server did not start\n' + logs);
  })();
  return { child, base, ready, logs: () => logs };
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
  });
}

const inboxFile = (data, seat) => path.join(data, 'live', 'inbox', seat + '.jsonl');
function stored(data, seat) {
  try { return fs.readFileSync(inboxFile(data, seat), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}
function acked(data, seat) {
  try { return new Set(JSON.parse(fs.readFileSync(path.join(data, 'live', 'acks.json'), 'utf8'))[seat] || []); } catch { return new Set(); }
}
const saved = (data) => JSON.parse(fs.readFileSync(path.join(data, 'live', 'pulsar.json'), 'utf8'));

async function scenario(fn, { table } = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-208-dynamo-'));
  const sink = await sinkServer();
  const keys = {};
  for (const s of ['forge', 'critic', 'voice', 'herald', 'dynamo', 'dynamo2']) keys[s] = s + '-' + crypto.randomBytes(8).toString('hex');
  const ingest = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  fs.writeFileSync(path.join(data, 'seed.json'), JSON.stringify({
    window: '0 9 * * 1',
    waves: [{ id: 'W14', rank: 14, title: 'blastr wave', cards: [{ key: 'acme/app#208', repo: 'acme/app', number: 208, kind: 'issue' }] }],
  }));
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({
    updated_ct: new Date().toISOString(),
    cards: [{ key: 'acme/app#208', repo: 'acme/app', number: 208, kind: 'issue', title: 'blastr card', state: 'live', stage: 'open', packet: { raci: 'R=forge A=critic' } }],
  }));
  fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
    holder: null,
    table: table || { forge: baseRow(), critic: baseRow(), voice: baseRow() },
    history: [], lastConfer: null, race: null,
  }));
  // Dynamo dual-key: primary + secondary both valid.
  const seatKeys = Object.fromEntries(Object.entries(keys).filter(([k]) => !k.startsWith('dynamo')).map(([k, v]) => [k, hash(v)]));
  seatKeys.dynamo = [hash(keys.dynamo), hash(keys.dynamo2)];
  const mcp = await mockDynamoMcp();
  mcpMode.recommendation = 'PASS'; mcpMode.fail = false;
  const srv = startServer(data, { sinkUrl: sink.url, seatKeys, ingest, mcpUrl: mcp.url });
  const post = async (route, key, body, extraHeaders = {}) => {
    const headers = { 'content-type': 'application/json', ...extraHeaders };
    if (key) headers.authorization = 'Bearer ' + key;
    const r = await fetch(srv.base + route, { method: 'POST', headers, body: JSON.stringify(body) });
    let b = null;
    try { b = await r.json(); } catch {}
    return { status: r.status, body: b };
  };
  const get = async () => (await fetch(srv.base + '/pulsar')).json();
  try {
    await srv.ready;
    await fn({ srv, data, sink, keys, ingest, post, get, mcp });
  } finally {
    await stopServer(srv.child);
    await sink.close();
    await mcp.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function openRace(get) {
  for (let i = 0; i < 40; i++) {
    const v = await get();
    if (v.race && v.race.open) return v;
    await sleep(100);
  }
  throw new Error('no open Blastr Run');
}

function assertNoSecrets(view, disk) {
  const text = JSON.stringify(view);
  for (const k of ['answerHash', 'salt', 'algoIndex', 'algo', 'nonce', '"answer"']) {
    assert.equal(text.includes(k), false, 'GET /pulsar leaked ' + k + ': ' + text);
  }
  if (disk && disk.race && disk.race.salt) assert.equal(text.includes(disk.race.salt), false, 'salt leaked');
  if (disk && disk.race) assert.equal(text.includes(disk.race.answerHash), false, 'answerHash leaked');
}

test('hidden engine: five distinct families, salted hash, rotation never repeats a family back-to-back', () => {
  assert.ok(BLASTR_FAMILY_COUNT >= 5, 'at least 5 families');
  let state = normalizePulsar({ ...emptyPulsar(), table: { forge: baseRow(), critic: baseRow() } });
  const seen = new Set();
  let prev = null;
  const salts = new Set();
  for (let i = 0; i < 30; i++) {
    const opened = openRiddleRace(state, { currentWave: 'W14', now: 1000 + i });
    state = opened.state;
    const race = state.race;
    assert.ok(Number.isInteger(race.algoIndex));
    assert.equal(race.salt.length, 32, 'fresh 16-byte salt');
    assert.equal(salts.has(race.salt), false, 'salt unique per race');
    salts.add(race.salt);
    if (prev !== null) assert.notEqual(race.algoIndex, prev, 'family never repeats back-to-back');
    prev = race.algoIndex;
    seen.add(race.algoIndex);
    const answer = solvePrompt(race.prompt);
    assert.equal(race.answerHash, pulsarMod.hashSaltedAnswer(race.salt, answer), 'answer hash is salted');
    const win = claimPulsar(state, { seat: 'forge', answer, now: 2000 + i, currentWave: 'W14' });
    assert.equal(win.ok, true, JSON.stringify(win.error));
    assert.equal(win.state.holder, null);
    const decided = approvePulsarTransfer(win.state, { approve: i % 2 === 0, now: 3000 + i, currentWave: 'W14' });
    assert.equal(decided.ok, true);
    state = decided.state;
    if (i % 2 === 0) {
      // approved: end the hold so the next loop opens a new race
      state = { ...state, holder: null, race: null };
    }
  }
  assert.equal(seen.size, BLASTR_FAMILY_COUNT, 'every family is used: ' + [...seen]);
});

test('claim eligibility and brute-force cap (Critic Strict #2, #3)', () => {
  const now = 10_000;
  const base = normalizePulsar({ ...emptyPulsar(), table: { forge: baseRow(), critic: baseRow(), voice: baseRow() } });
  const opened = openRiddleRace(base, { currentWave: 'W14', now, riddle: { prompt: 'p', answer: '42' } });
  const outsider = claimPulsar(opened.state, { seat: 'herald', answer: '42', now: now + 1, currentWave: 'W14' });
  assert.equal(outsider.ok, false);
  assert.equal(outsider.status, 403);
  assert.equal(outsider.state.pendingTransfer, null);

  let s = opened.state;
  for (let i = 0; i < 3; i++) {
    const bad = claimPulsar(s, { seat: 'forge', answer: 'wrong' + i, now: now + 10 + i, currentWave: 'W14' });
    assert.equal(bad.status, 400);
    s = bad.state;
  }
  const reloaded = normalizePulsar(JSON.parse(JSON.stringify(s)));
  assert.equal(reloaded.race.misses.forge, 3, 'misses persisted by normalizePulsar');
  const capped = claimPulsar(reloaded, { seat: 'forge', answer: '42', now: now + 20, currentWave: 'W14' });
  assert.equal(capped.ok, false);
  assert.equal(capped.status, 429, 'correct answer refused after the cap');
  // Another seat is unaffected by forge's misses.
  const other = claimPulsar(reloaded, { seat: 'critic', answer: '42', now: now + 21, currentWave: 'W14' });
  assert.equal(other.ok, true);
  assert.equal(other.state.pendingTransfer.to, 'critic');
});

test('pass proposes a pending transfer; Dynamo approve finalizes, reject keeps holder null', () => {
  const base = normalizePulsar({ ...emptyPulsar(), table: { forge: baseRow() } });
  const p = passPulsar(base, { seat: 'voice', wave: 'W14', now: 5000, by: 'owner' });
  assert.equal(p.ok, true);
  assert.equal(p.state.holder, null);
  assert.equal(p.state.pendingTransfer.kind, 'pass');
  assert.equal(p.state.pendingTransfer.to, 'voice');
  const mismatch = approvePulsarTransfer(p.state, { approve: true, transferId: 'xfer:nope', now: 5001 });
  assert.equal(mismatch.status, 409);
  const ok = approvePulsarTransfer(p.state, { approve: true, transferId: p.state.pendingTransfer.id, now: 5002 });
  assert.equal(ok.state.holder.seat, 'voice');
  assert.equal(ok.state.pendingTransfer, null);
  const p2 = passPulsar(base, { seat: 'voice', wave: 'W14', now: 5000, by: 'owner' });
  const no = approvePulsarTransfer(p2.state, { approve: false, reason: 'veto', now: 5003 });
  assert.equal(no.state.holder, null);
  assert.equal(no.state.pendingTransfer, null);
  assert.ok(no.state.history.some((h) => h.kind === 'dynamo_veto'));
  const view = viewPulsar(p.state, { now: 5004, currentWave: 'W14' });
  assert.equal(view.pendingTransfer.status, 'pending_dynamo');
});

test('HTTP: Blastr Run fanout to every eligible seat, no secret leak, solve waits for Dynamo, approve rotates algo', async () => {
  await scenario(async ({ data, keys, post, get, srv, mcp, sink }) => {
    mcpMode.fail = true; // Dynamo MCP unavailable: the solve stays pending_dynamo (fail closed)
    const v = await openRace(get);
    assert.equal(v.wave, 'W14');
    assertNoSecrets(v, saved(data));
    assert.match(v.race.prompt, /^Blastr Run: /);
    await sleep(400);
    // Critic Strict #1: forge, critic, voice each get exactly one race line.
    for (const seat of ['forge', 'critic', 'voice']) {
      assert.equal(stored(data, seat).filter((l) => l.id === 'pulsar:race:W14:' + seat).length, 1, seat + ' race line: ' + JSON.stringify(stored(data, seat)));
    }
    const before = saved(data);
    assert.ok(before.race.salt && Number.isInteger(before.race.algoIndex));

    // Critic Strict #2: herald is authenticated but not on the pulsar table.
    const answer = solvePrompt(v.race.prompt);
    const outsider = await post('/pulsar/claim', keys.herald, { answer });
    assert.equal(outsider.status, 403, JSON.stringify(outsider.body));

    const claim = await post('/pulsar/claim', keys.forge, { answer });
    assert.equal(claim.status, 503, JSON.stringify(claim.body) + srv.logs());
    const cv = await get();
    assert.equal(cv.holder, null, 'solve does not flip holder');
    const pt = cv.pendingTransfer;
    assert.equal(pt.to, 'forge');
    assert.equal(pt.kind, 'race');
    assert.equal(pt.status, 'pending_dynamo');
    assertNoSecrets(cv, saved(data));
    await sleep(400);
    assert.equal(stored(data, 'dynamo').filter((l) => String(l.id).startsWith('pulsar:approve:')).length, 0, 'no approve line to dynamo: ' + JSON.stringify(stored(data, 'dynamo')));
    assert.equal(sink.got.filter((g) => g.path === '/dynamo').length, 0, 'no wake to dynamo');
    assert.ok(saved(data).history.some((h) => h.kind === 'dynamo_error' && h.transferId === pt.id), 'dynamo_error noted');
    // Race lines acked once the solve is pending Dynamo.
    for (const seat of ['forge', 'critic', 'voice']) {
      assert.equal(acked(data, seat).has('pulsar:race:W14:' + seat), true, seat + ' race line acked after solve');
    }
    assert.equal(stored(data, 'forge').some((l) => l.id === 'pulsar:lead:W14:forge'), false, 'no lead before approval');

    // Manual bot-seat approval is retired: unauthenticated 401; every seat key (dynamo included) gets 410.
    assert.equal((await post('/pulsar/approve', '', { approve: true })).status, 401);
    for (const seat of ['forge', 'critic', 'voice', 'herald', 'dynamo', 'dynamo2']) {
      const r = await post('/pulsar/approve', keys[seat], { approve: true });
      assert.equal(r.status, 410, seat + ' must not vote manually: ' + JSON.stringify(r.body));
    }
    assert.equal((await post('/pulsar/vote', keys.critic, { approve: true })).status, 410);
    assert.equal((await get()).holder, null);

    // Programmatic retry re-invokes the Dynamo MCP; mock PASS approves.
    mcpMode.fail = false;
    const ok = await post('/pulsar/approve/retry', keys.voice, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.holder.seat, 'forge');
    assert.equal(ok.body.holder.wave, 'W14');
    assert.equal(ok.body.pendingTransfer, null);
    await sleep(400);
    assert.equal(stored(data, 'forge').filter((l) => l.id === 'pulsar:lead:W14:forge').length, 1, 'lead to winner after approval');
    const after = saved(data);
    assert.ok(Number.isInteger(after.algo.next), 'rotation scheduled');
    assert.notEqual(after.algo.next, before.race.algoIndex, 'next Blastr Run uses a different family');
    assert.equal(after.algo.epoch, (before.algo ? before.algo.epoch : 0) + 1);
  });
});

test('HTTP: Dynamo reject keeps holder unchanged, rotates the hidden algorithm, opens a fresh Blastr Run', async () => {
  await scenario(async ({ data, keys, post, get }) => {
    mcpMode.recommendation = 'REJECT';
    const v = await openRace(get);
    const before = saved(data);
    const claim = await post('/pulsar/claim', keys.critic, { answer: solvePrompt(v.race.prompt) });
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    const pt = { id: saved(data).history.find((h) => h.kind === 'dynamo_veto').transferId };
    const no = claim;
    assert.equal(no.body.holder, null, 'veto keeps holder unchanged');
    assert.equal(no.body.pendingTransfer, null);
    assert.ok(no.body.race && no.body.race.open === true, 'fresh Blastr Run opened');
    assert.notEqual(no.body.race.id, before.race.id);
    const after = saved(data);
    assert.notEqual(after.race.id, before.race.id);
    assert.notEqual(after.race.salt, before.race.salt, 'fresh salt');
    assert.notEqual(after.race.algoIndex, before.race.algoIndex, 'different algorithm family');
    assert.ok(after.history.some((h) => h.kind === 'dynamo_veto' && h.transferId === pt.id));
    assertNoSecrets(no.body, after);
    await sleep(400);
    // Fresh race announced again per eligible seat.
    for (const seat of ['forge', 'critic', 'voice']) {
      const lines = stored(data, seat).filter((l) => String(l.id).startsWith('pulsar:race:W14:' + seat));
      assert.ok(lines.length >= 1, seat);
    }
    // The vetoed winner can solve the fresh race.
    mcpMode.fail = true; // keep the next solve pending so the proposal is observable
    const again = await post('/pulsar/claim', keys.voice, { answer: solvePrompt(no.body.race.prompt) });
    assert.equal(again.status, 503, JSON.stringify(again.body));
    assert.equal(again.body.pendingTransfer.to, 'voice');
  });
});

test('HTTP: manual POST /pulsar/pass requires Dynamo approval before holder flips', async () => {
  await scenario(async ({ data, keys, ingest, post, get }) => {
    mcpMode.fail = true;
    await openRace(get);
    const pass = await post('/pulsar/pass', '', { seat: 'voice' }, { 'x-live-ingest': ingest });
    assert.equal(pass.status, 503, JSON.stringify(pass.body));
    const pv = await get();
    assert.equal(pv.holder, null, 'pass does not flip holder before Dynamo');
    const pt = pv.pendingTransfer;
    assert.equal(pt.kind, 'pass');
    assert.equal(pt.to, 'voice');
    await sleep(400);
    assert.equal(stored(data, 'dynamo').filter((l) => String(l.id).startsWith('pulsar:approve:')).length, 0, JSON.stringify(stored(data, 'dynamo')));
    assert.equal(stored(data, 'voice').some((l) => l.id === 'pulsar:lead:W14:voice'), false);
    // Claims are blocked while a pass awaits Dynamo.
    const blocked = await post('/pulsar/claim', keys.forge, { answer: 'x' });
    assert.equal(blocked.status, 409);
    assert.equal((await post('/pulsar/approve', keys.voice, { approve: true })).status, 410);
    mcpMode.fail = false;
    const ok = await post('/pulsar/approve/retry', keys.forge, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.holder.seat, 'voice');
    await sleep(400);
    assert.equal(stored(data, 'voice').filter((l) => l.id === 'pulsar:lead:W14:voice').length, 1);
  });
});

test('HTTP: brute-force cap refuses the correct answer after 3 misses; non-table seat cannot win', async () => {
  await scenario(async ({ data, keys, post, get }) => {
    const v = await openRace(get);
    const answer = solvePrompt(v.race.prompt);
    const wrong = /^\d+$/.test(answer) ? String(Number(answer) + 1) : answer + 'X';
    for (let i = 0; i < 3; i++) {
      const r = await post('/pulsar/claim', keys.forge, { answer: wrong });
      assert.equal(r.status, 400, JSON.stringify(r.body));
    }
    assert.equal(saved(data).race.misses.forge, 3);
    const capped = await post('/pulsar/claim', keys.forge, { answer });
    assert.equal(capped.status, 429, JSON.stringify(capped.body));
    const outsider = await post('/pulsar/claim', keys.herald, { answer });
    assert.equal(outsider.status, 403, JSON.stringify(outsider.body));
    const win = await post('/pulsar/claim', keys.voice, { answer });
    assert.equal(win.status, 200, JSON.stringify(win.body));
    assert.equal(win.body.holder.seat, 'voice', 'mock PASS approves the solve programmatically');
  });
});

test('naming: docs and user-visible race line text say Blastr Run', () => {
  const docs = fs.readFileSync(path.join(ROOT, 'docs-site/docs/inbox.md'), 'utf8');
  assert.match(docs, /Blastr Run/);
  assert.doesNotMatch(docs, /riddle race/i);
  const server = fs.readFileSync(path.join(ROOT, 'server.mjs'), 'utf8');
  assert.doesNotMatch(server, /'pulsar riddle race/);
  for (const f of ['docs-site/docs/inbox.md', 'server.mjs', 'pulsar.mjs']) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, f), 'utf8'), /cold range/i);
  }
});
