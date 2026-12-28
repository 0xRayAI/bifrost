import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Local mock of the external Dynamo MCP (POST /call_connected_tool, evaluate_governance). Never calls hammer.rippel.ai.
// mcpMode.fail makes the mock answer HTTP 500 so a solve stays pending_dynamo (fail closed).
const mcpMode = { fail: false };
async function mockDynamoMcp() {
  const srv = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      if (mcpMode.fail) { res.writeHead(500); res.end('boom'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, tool: 'evaluate_governance', result: { recommendation: 'PASS', governanceIsotopeId: 'blurrn-core-test', confidence: 0.9, resonanceScore: 0.8 } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: 'http://127.0.0.1:' + srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}

import { fileURLToPath } from 'node:url';
import * as pulsarMod from '../pulsar.mjs';

const {
  emptyPulsar,
  normalizePulsar,
  viewPulsar,
  recoverPulsar,
  routeFallbackHold,
  conferPulsar,
  passPulsar,
} = pulsarMod;
const openRiddleRace = pulsarMod.openRiddleRace || (() => { throw new Error('openRiddleRace missing'); });
const claimPulsar = pulsarMod.claimPulsar || (() => { throw new Error('claimPulsar missing'); });
const generateRiddle = pulsarMod.generateRiddle || (() => { throw new Error('generateRiddle missing'); });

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
  score: 1,
  failStreak: 0,
  lastHeldAt: 1,
  lockedUntilWave: null,
  lockedUntilMs: null,
  hammerUsedInLockout: false,
  ...over,
});

test('recoverPulsar opens a riddle race instead of auto-assigning to RACI R seat or fallback', () => {
  const base = normalizePulsar({
    ...emptyPulsar(),
    table: { voice: baseRow({ score: 5 }), forge: baseRow({ score: 1 }) },
  });
  // Clean IDLE (no wave): no race, no holder.
  const idle = recoverPulsar(base, { currentWave: null, prefer: 'forge', now: 1000 });
  assert.equal(idle.changed, false);
  assert.equal(idle.state.holder, null);
  assert.equal(idle.state.race, null);

  // Wave open with RACI R seat prefer='forge': MUST NOT auto-assign; opens race instead.
  const rec = recoverPulsar(base, { currentWave: 'W14', prefer: 'forge', now: 1000, seed: 'w14-seed' });
  assert.equal(rec.changed, true);
  assert.equal(rec.picked, null);
  assert.equal(rec.state.holder, null, 'no RACI auto-assign');
  assert.ok(rec.state.race, 'riddle race opened');
  assert.equal(rec.state.race.wave, 'W14');
  assert.equal(rec.state.race.winner, null);
  assert.ok(rec.state.race.prompt);
  assert.ok(rec.state.race.answerHash);

  // viewPulsar exposes race metadata and prompt, never answerHash.
  const view = viewPulsar(rec.state, { now: 1000, currentWave: 'W14' });
  assert.equal(view.holder, null);
  assert.ok(view.race && view.race.open === true);
  assert.equal(view.race.wave, 'W14');
  assert.equal(view.race.prompt, rec.state.race.prompt);
  assert.equal('answerHash' in view.race, false, 'answerHash must never leak in GET view');
  assert.equal('answer' in view.race, false, 'plaintext answer must never leak in GET view');

  // Calling recoverPulsar / openRiddleRace again for the same open wave is idempotent.
  const again = openRiddleRace(rec.state, { currentWave: 'W14', now: 2000, seed: 'other-seed' });
  assert.equal(again.changed, false);
  assert.equal(again.state.race.id, rec.state.race.id);
});

test('routeFallbackHold never reroutes a hold to a RACI R seat', () => {
  const held = normalizePulsar({
    holder: { seat: 'voice', wave: 'W14', claimedAt: '2026-12-28T00:00:00.000Z', mark: '\u{1F52B}' },
    table: { voice: baseRow(), forge: baseRow() },
    history: [{ kind: 'recover', seat: 'voice', wave: 'W14', preferred: false, at: '2026-12-28T00:00:00.000Z' }],
    lastConfer: null,
  });
  const routed = routeFallbackHold(held, { currentWave: 'W14', prefer: 'forge', owners: ['forge'], now: 2000 });
  assert.equal(routed.changed, false);
  assert.equal(routed.state.holder.seat, 'voice');
});

test('conferPulsar ends hold and opens a fresh riddle race instead of pickNext score handoff', () => {
  const base = normalizePulsar({
    holder: { seat: 'voice', wave: 'W13', claimedAt: '2026-12-28T00:00:00.000Z', mark: '\u{1F52B}' },
    table: { voice: baseRow({ score: 1 }), critic: baseRow({ score: 5 }), forge: baseRow({ score: 2 }) },
    history: [],
    lastConfer: null,
  });
  const out = conferPulsar(base, { verdict: 'yes', now: 5000, currentWave: 'W14', by: 'critic', seed: 'confer-w14' });
  assert.equal(out.ok, true);
  assert.equal(out.state.holder, null, 'confer must not auto-assign by score');
  assert.equal(out.state.lastConfer.picked, null);
  assert.equal(out.state.table.voice.score, 2);
  assert.ok(out.state.race && out.state.race.wave === 'W14' && out.state.race.winner === null);

  // Confer when no wave is open leaves holder null and no open race.
  const idleBase = normalizePulsar({
    holder: { seat: 'voice', wave: 'W13', claimedAt: '2026-12-28T00:00:00.000Z', mark: '\u{1F52B}' },
    table: { voice: baseRow() },
    history: [],
    lastConfer: null,
  });
  const idleOut = conferPulsar(idleBase, { verdict: 'yes', now: 5000, currentWave: null, by: 'critic' });
  assert.equal(idleOut.ok, true);
  assert.equal(idleOut.state.holder, null);
  assert.equal(idleOut.state.race, null);
});

test('claimPulsar enforces correct answer, lockout eligibility, and rejects wrong/late/duplicate claims', () => {
  const now = 10_000;
  const base = normalizePulsar({
    ...emptyPulsar(),
    table: {
      forge: baseRow({ score: 2 }),
      critic: baseRow({ score: 1 }),
      voice: baseRow({ score: 5, failStreak: 3, lockedUntilMs: now + 86_400_000, lockedUntilWave: 'W14' }),
    },
  });
  const opened = openRiddleRace(base, {
    currentWave: 'W14',
    now,
    riddle: { prompt: 'Compute (10 * 4) + 2. Reply with the integer only.', answer: '42' },
  });
  assert.equal(opened.changed, true);

  // Wrong answer rejected (400), race stays open.
  const wrong = claimPulsar(opened.state, { seat: 'forge', answer: '41', now: now + 100, currentWave: 'W14' });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.status, 400);
  assert.equal(wrong.state.holder, null);

  // Locked-out seat rejected even with correct answer (409), race stays open.
  const locked = claimPulsar(opened.state, { seat: 'voice', answer: '42', now: now + 200, currentWave: 'W14' });
  assert.equal(locked.ok, false);
  assert.equal(locked.status, 409);
  assert.match(locked.error, /locked/i);
  assert.equal(locked.state.holder, null);

  // Eligible seat with correct answer (with extra whitespace) solves; holder waits for Dynamo.
  const win = claimPulsar(opened.state, { seat: 'critic', answer: '  42  ', now: now + 300, currentWave: 'W14' });
  assert.equal(win.ok, true);
  assert.equal(win.status, 200);
  assert.equal(win.state.holder, null, 'solve does not flip holder before Dynamo approves');
  assert.equal(win.state.pendingTransfer.to, 'critic');
  assert.equal(win.state.pendingTransfer.status, 'pending_dynamo');
  assert.equal(win.state.race.winner, 'critic');

  // Late / duplicate claim from another seat rejected (409).
  const late = claimPulsar(win.state, { seat: 'forge', answer: '42', now: now + 400, currentWave: 'W14' });
  assert.equal(late.ok, false);
  assert.equal(late.status, 409);
  assert.equal(late.state.holder, null);

  // Duplicate claim from winner rejected (409).
  const dup = claimPulsar(win.state, { seat: 'critic', answer: '42', now: now + 500, currentWave: 'W14' });
  assert.equal(dup.ok, false);
  assert.equal(dup.status, 409);

  // normalizePulsar preserves race across persistence.
  const reloaded = normalizePulsar(JSON.parse(JSON.stringify(win.state)));
  assert.equal(reloaded.race.id, win.state.race.id);
  assert.equal(reloaded.race.winner, 'critic');

  // Deterministic default generator is solvable.
  const r1 = generateRiddle({ wave: 'W15', seed: 'det-seed' });
  const r2 = generateRiddle({ wave: 'W15', seed: 'det-seed' });
  assert.deepEqual(r1, r2);
  assert.equal(solvePrompt(r1.prompt), r1.answer);
});

// ---- HTTP E2E helpers ----
function sinkServer() {
  const got = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      got.push({ path: req.url, body });
      res.writeHead(200);
      res.end('ok');
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    resolve({ url: 'http://127.0.0.1:' + port, got, close: () => new Promise((r) => srv.close(r)) });
  }));
}

function startServer(dataDir, { sinkUrl, keys, ingest, seedFile, extraEnv = {} }) {
  const port = 27000 + Math.floor(Math.random() * 15000);
  const webhooks = {};
  for (const s of ['forge', 'critic', 'voice', 'dynamo']) webhooks[s] = { url: sinkUrl + '/' + s };
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DYNAMO_MCP_URL: extraEnv.DYNAMO_MCP_URL,
      PORT: String(port),
      HOST: '127.0.0.1',
      MESH_DATA_DIR: dataDir,
      COLLECTOR: 'off',
      INGEST_SECRET: ingest,
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      SEAT_KEYS: JSON.stringify(Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, hash(v)]))),
      SEAT_WEBHOOKS: JSON.stringify(webhooks),
      WAKE_BATCH_S: '0',
      WAKE_STAGGER_MS: '0',
      WAKE_COALESCE_MS: '20',
      WAKE_RETRY_MS: '10',
      WAKE_DEBOUNCE_S: '0',
      SEAT_WAKE_FILTER: 'all',
      WAKE_KEY_CRITIC: 'kc', WAKE_KEY_VOICE: 'kv', WAKE_KEY_FORGE: 'kf',
      ...(seedFile ? { BIFROST_WAVE_SEED: seedFile } : {}),
      ...extraEnv,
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

function storedLines(dataDir, seat) {
  try {
    return fs.readFileSync(path.join(dataDir, 'live', 'inbox', seat + '.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

function allRaceLines(dataDir) {
  const out = [];
  for (const s of ['forge', 'critic', 'voice', 'arch1']) {
    for (const l of storedLines(dataDir, s)) {
      if (String(l.id || '').startsWith('pulsar:race:')) out.push({ seat: s, line: l });
    }
  }
  return out;
}

function allRaceWakes(got) {
  const out = [];
  for (const g of got) {
    const s = JSON.stringify(g.body || {});
    const m = s.match(/pulsar:race:[^"\\\s]+/g) || [];
    for (const id of new Set(m)) out.push({ path: g.path, id });
  }
  return out;
}

test('HTTP E2E: wave open opens a single riddle race (no RACI auto-assign), rejects bad/locked/late claims, winner takes pulsar', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-208-e2e-'));
  const sink = await sinkServer();
  const keys = {
    forge: 'forge-' + crypto.randomBytes(8).toString('hex'),
    critic: 'critic-' + crypto.randomBytes(8).toString('hex'),
    voice: 'voice-' + crypto.randomBytes(8).toString('hex'),
    dynamo: 'dynamo-' + crypto.randomBytes(8).toString('hex'),
  };
  const ingest = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  const seedFile = path.join(data, 'seed.json');
  fs.writeFileSync(seedFile, JSON.stringify({
    window: '0 9 * * 1',
    waves: [{ id: 'W14', rank: 14, title: 'riddle wave', cards: [{ key: 'acme/app#208', repo: 'acme/app', number: 208, kind: 'issue' }] }],
  }));
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({
    updated_ct: new Date().toISOString(),
    cards: [{
      key: 'acme/app#208', repo: 'acme/app', number: 208, kind: 'issue', title: 'riddle wave card',
      state: 'live', stage: 'open', packet: { raci: 'R=forge A=critic', 'next owner': 'forge' },
    }],
  }));
  const futureLock = Date.now() + 86_400_000;
  fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
    holder: null,
    table: {
      forge: baseRow({ score: 2 }),
      critic: baseRow({ score: 1 }),
      voice: baseRow({ score: 5, failStreak: 3, lockedUntilMs: futureLock, lockedUntilWave: 'W14' }),
    },
    history: [],
    lastConfer: null,
    race: null,
  }));

  mcpMode.fail = false;
  const mcp = await mockDynamoMcp();
  const srv = startServer(data, { sinkUrl: sink.url, keys, ingest, seedFile, extraEnv: { DYNAMO_MCP_URL: mcp.url } });
  try {
    await srv.ready;
    // Repeated GET /pulsar ticks open ONE race and never auto-assign forge (RACI R).
    const v1 = await (await fetch(srv.base + '/pulsar')).json();
    const v2 = await (await fetch(srv.base + '/pulsar')).json();
    const v3 = await (await fetch(srv.base + '/pulsar')).json();
    assert.equal(v1.wave, 'W14', JSON.stringify(v1));
    assert.equal(v1.holder, null, 'must NOT auto-assign RACI R seat');
    assert.ok(v1.race && v1.race.open === true, JSON.stringify(v1));
    assert.equal(v1.race.wave, 'W14');
    assert.equal(v1.race.id, v2.race.id);
    assert.equal(v1.race.id, v3.race.id);
    assert.equal('answerHash' in v1.race, false);
    assert.equal('answer' in v1.race, false);

    await sleep(300);
    // Critic Strict #1: one race line per eligible table seat (voice is locked out, so forge + critic).
    assert.deepEqual(allRaceLines(data).map((x) => x.line.id).sort(), ['pulsar:race:W14:critic', 'pulsar:race:W14:forge'], 'one race line per eligible seat: ' + JSON.stringify(allRaceLines(data)));
    assert.deepEqual(allRaceWakes(sink.got).map((x) => x.id).sort(), ['pulsar:race:W14:critic', 'pulsar:race:W14:forge'], 'one race wake per eligible seat: ' + JSON.stringify(allRaceWakes(sink.got)));

    const answer = solvePrompt(v1.race.prompt);

    // Unauthenticated claim -> 401
    const unauth = await fetch(srv.base + '/pulsar', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'claim', answer }),
    });
    assert.equal(unauth.status, 401);

    // Wrong answer -> 400
    const bad = await fetch(srv.base + '/pulsar', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + keys.critic, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'claim', answer: String(Number(answer) + 1) }),
    });
    assert.equal(bad.status, 400);

    // Locked-out seat with right answer -> 409
    const locked = await fetch(srv.base + '/pulsar', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + keys.voice, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'claim', answer }),
    });
    assert.equal(locked.status, 409);

    // Eligible seat solves and claims -> 200 and wins! (mock MCP unavailable so the win stays pending)
    mcpMode.fail = true;
    const win = await fetch(srv.base + '/pulsar', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + keys.critic, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'claim', answer }),
    });
    const winBody = await win.json();
    assert.equal(win.status, 503, JSON.stringify(winBody));
    const winView = await (await fetch(srv.base + '/pulsar')).json();
    winBody.race = winView.race;
    assert.equal(winView.holder, null, 'solve waits for Dynamo approval');
    assert.equal(winBody.pendingTransfer.to, 'critic');
    assert.equal(winBody.pendingTransfer.kind, 'race');
    assert.equal(winBody.race.winner, 'critic');
    assert.equal(winBody.race.open, false);

    // Late claim from forge -> 409
    const late = await fetch(srv.base + '/pulsar', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + keys.forge, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'claim', answer }),
    });
    assert.equal(late.status, 409);

    // No lead before Dynamo votes; Dynamo gets one approve line.
    await sleep(300);
    assert.equal(storedLines(data, 'critic').some((l) => l.id === 'pulsar:lead:W14:critic'), false);
    const tid = winBody.pendingTransfer.id;
    assert.equal(storedLines(data, 'dynamo').filter((l) => String(l.id).startsWith('pulsar:approve:')).length, 0, JSON.stringify(storedLines(data, 'dynamo')));
    mcpMode.fail = false;
    const vote = await fetch(srv.base + '/pulsar/approve/retry', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + keys.forge, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    const voteBody = await vote.json();
    assert.equal(vote.status, 200, JSON.stringify(voteBody));
    assert.equal(voteBody.holder.seat, 'critic');
    assert.equal(voteBody.holder.wave, 'W14');
    assert.equal(voteBody.pendingTransfer, null);
    // Winner receives pulsar:lead:W14:critic
    await sleep(300);
    assert.ok(storedLines(data, 'critic').some((l) => l.id === 'pulsar:lead:W14:critic'));
  } finally {
    await stopServer(srv.child);
    await sink.close();
    await mcp.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('HTTP E2E: POST /pulsar/confer opens a fresh riddle race for the next wave (no silent score handoff)', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-208-confer-'));
  const sink = await sinkServer();
  const keys = {
    forge: 'forge-' + crypto.randomBytes(8).toString('hex'),
    critic: 'critic-' + crypto.randomBytes(8).toString('hex'),
    voice: 'voice-' + crypto.randomBytes(8).toString('hex'),
    dynamo: 'dynamo-' + crypto.randomBytes(8).toString('hex'),
  };
  const ingest = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  const seedFile = path.join(data, 'seed.json');
  fs.writeFileSync(seedFile, JSON.stringify({
    window: '0 9 * * 1',
    waves: [
      { id: 'W14', rank: 14, title: 'done', cards: [{ key: 'acme/app#14', repo: 'acme/app', number: 14, kind: 'issue' }] },
      { id: 'W15', rank: 15, title: 'next', cards: [{ key: 'acme/app#15', repo: 'acme/app', number: 15, kind: 'issue' }] },
    ],
  }));
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({
    updated_ct: new Date().toISOString(),
    cards: [
      { key: 'acme/app#14', repo: 'acme/app', number: 14, kind: 'issue', title: 'w14', state: 'closed', stage: 'done' },
      { key: 'acme/app#15', repo: 'acme/app', number: 15, kind: 'issue', title: 'w15', state: 'live', stage: 'open', packet: { raci: 'R=critic' } },
    ],
  }));
  fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
    holder: { seat: 'voice', wave: 'W14', claimedAt: '2026-12-28T00:00:00.000Z', mark: '\u{1F52B}' },
    table: { voice: baseRow({ score: 1 }), critic: baseRow({ score: 5 }), forge: baseRow({ score: 1 }) },
    history: [],
    lastConfer: null,
    race: null,
  }));

  mcpMode.fail = false;
  const mcp = await mockDynamoMcp();
  const srv = startServer(data, { sinkUrl: sink.url, keys, ingest, seedFile, extraEnv: { DYNAMO_MCP_URL: mcp.url } });
  try {
    await srv.ready;
    const conf = await fetch(srv.base + '/pulsar/confer', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + keys.critic, 'content-type': 'application/json' },
      body: JSON.stringify({ verdict: 'yes' }),
    });
    const confBody = await conf.json();
    assert.equal(conf.status, 200, JSON.stringify(confBody));
    assert.equal(confBody.holder, null, 'confer leaves pulsar unheld in open race');
    assert.equal(confBody.lastConfer.picked, null);
    assert.ok(confBody.race && confBody.race.open === true && confBody.race.wave === 'W15');

    await sleep(300);
    assert.ok(allRaceLines(data).some((x) => x.line.id === 'pulsar:race:W15:forge'), JSON.stringify(allRaceLines(data)));

    // forge (lower score, not RACI R) solves the riddle via POST /pulsar/claim and wins W15!
    const ans = solvePrompt(confBody.race.prompt);
    const claim = await fetch(srv.base + '/pulsar/claim', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + keys.forge, 'content-type': 'application/json' },
      body: JSON.stringify({ answer: ans }),
    });
    const claimBody = await claim.json();
    assert.equal(claim.status, 200, JSON.stringify(claimBody));
    assert.equal(claimBody.holder && claimBody.holder.seat, 'forge', 'solve approved programmatically by dynamo-mcp');
    assert.equal(claimBody.pendingTransfer, null);
    const vote2Body = claimBody;
    assert.equal(vote2Body.holder.seat, 'forge');
    assert.equal(vote2Body.holder.wave, 'W15');
  } finally {
    await stopServer(srv.child);
    await sink.close();
    await mcp.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
