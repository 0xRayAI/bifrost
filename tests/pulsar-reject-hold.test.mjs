// Dynamo reject-loop circuit breaker tests (see header of the PR).
// Blastr Run revision cadence: after NEEDS_REVISION the board asks the external Dynamo MCP again every 2 minutes,
// up to 3 NEEDS_REVISION verdicts in total. The third NEEDS_REVISION, or a REJECT, kills the transfer and a fresh
// Blastr Run with a new riddle opens, announced to every eligible seat. Every step is a receipt with time and reason.
// The cadence clock is injected through DYNAMO_CADENCE_CLOCK_FILE, so no test sleeps for 2 minutes.
// Every server talks to a local mock Dynamo MCP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const MIN = 60 * 1000;
const SEATS = ['forge', 'critic', 'voice'];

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

async function mockMcp() {
  const state = { mode: 'PASS', calls: [] };
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      state.calls.push({ path: req.url, method: req.method, body, at: Date.now() });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, tool: 'evaluate_governance', result: {
        recommendation: state.mode, governanceIsotopeId: 'blurrn-core-cadence', confidence: 0.75, resonanceScore: 0.5,
        reasons: [state.mode === 'NEEDS_REVISION' ? 'Weak historical alignment with past decisions' : 'mock'],
      } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { state, url: 'http://127.0.0.1:' + srv.address().port, close: () => { srv.closeAllConnections?.(); return new Promise((r) => srv.close(r)); } };
}

async function sinkServer() {
  const got = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      got.push({ path: req.url, body, at: Date.now() });
      res.writeHead(200); res.end('ok');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { got, url: 'http://127.0.0.1:' + srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}

function startServer(data, env) {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1', MESH_DATA_DIR: data, COLLECTOR: 'off', LIVE_PUBLIC: '1',
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'), MESH_PASSWORD: 'pw-' + crypto.randomBytes(4).toString('hex'),
      WAKE_BATCH_S: '0', WAKE_STAGGER_MS: '0', WAKE_COALESCE_MS: '20', WAKE_RETRY_MS: '10', WAKE_DEBOUNCE_S: '0', SEAT_WAKE_FILTER: 'all',
      LIVE_SEAT_IDS: 'blinky,critic,forge,mill,near,nibbler,herald,arch1,voice',
      WAKE_KEY_CRITIC: 'kc', WAKE_KEY_VOICE: 'kv', WAKE_KEY_FORGE: 'kf', WAKE_KEY_DYNAMO: 'kd',
      BIFROST_WAVE_SEED: path.join(data, 'seed.json'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const ready = (async () => {
    for (let i = 0; i < 150; i++) {
      const m = /listening on :(\d+)/.exec(logs);
      const b = m ? 'http://127.0.0.1:' + m[1] : null;
      try { if (b && (await fetch(b + '/healthz')).status) return b; } catch {}
      await sleep(100);
    }
    throw new Error('server did not start\n' + logs);
  })();
  return { child, ready };
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  const done = new Promise((r) => child.once('exit', r));
  child.kill();
  await done;
}

const stored = (data, seat) => { try { return fs.readFileSync(path.join(data, 'live', 'inbox', seat + '.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const saved = (data) => JSON.parse(fs.readFileSync(path.join(data, 'live', 'pulsar.json'), 'utf8'));
const row = () => ({ score: 1, failStreak: 0, lastHeldAt: null, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false });

async function scenario(fn, extraEnv = {}, seedHistory = null) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-cadence-'));
  const mcp = await mockMcp();
  const sink = await sinkServer();
  const ingest = crypto.randomBytes(16).toString('hex');
  const keys = {};
  for (const s of [...SEATS, 'dynamo']) keys[s] = s + '-' + crypto.randomBytes(8).toString('hex');
  const clockFile = path.join(data, 'cadence-clock');
  const clock = { now: Date.now(), set(ms) { this.now = ms; fs.writeFileSync(clockFile, String(ms)); }, advance(ms) { this.set(this.now + ms); } };
  clock.set(clock.now);
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  fs.writeFileSync(path.join(data, 'seed.json'), JSON.stringify({
    window: '0 9 * * 1',
    waves: [{ id: 'W21', rank: 21, title: 'cadence wave', cards: [{ key: 'acme/app#1', repo: 'acme/app', number: 1, kind: 'issue' }] }],
  }));
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({
    updated_ct: new Date().toISOString(),
    cards: [{ key: 'acme/app#1', repo: 'acme/app', number: 1, kind: 'issue', title: 'cadence card', state: 'live', stage: 'open', packet: { raci: 'R=forge A=critic' } }],
  }));
  fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
    holder: null, table: { forge: row(), critic: row(), voice: row() }, history: seedHistory || [], lastConfer: null, race: null,
  }));
  const webhooks = {};
  for (const s of [...SEATS, 'dynamo']) webhooks[s] = { url: sink.url + '/' + s };
  const srv = startServer(data, {
    INGEST_SECRET: ingest,
    SEAT_KEYS: JSON.stringify(Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, hash(v)]))),
    SEAT_WEBHOOKS: JSON.stringify(webhooks),
    DYNAMO_MCP_URL: mcp.url,
    DYNAMO_CADENCE_CLOCK_FILE: clockFile,
    ...extraEnv,
  });
  const base = await srv.ready;
  const post = async (route, key, body = {}, extra = {}) => {
    const headers = { 'content-type': 'application/json', ...extra };
    if (key) headers.authorization = 'Bearer ' + key;
    const r = await fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
    let b = null;
    try { b = await r.json(); } catch {}
    return { status: r.status, body: b };
  };
  const get = async () => (await fetch(base + '/pulsar')).json();
  try {
    await fn({ data, mcp, sink, keys, post, get, clock, ingest });
  } finally {
    await stopServer(srv.child);
    await sink.close();
    await mcp.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function until(cond, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await cond();
    if (v) return v;
    await sleep(50);
  }
  throw new Error('timeout: ' + what);
}

async function openRace(get) {
  return until(async () => { const v = await get(); return v.race && v.race.open ? v : null; }, 'no open Blastr Run');
}

async function claimRace(get, post, key) {
  const v = await openRace(get);
  const claim = await post('/pulsar/claim', key, { answer: solvePrompt(v.race.prompt) });
  return { before: v, claim };
}

const receipts = (data, kind, id) => saved(data).history.filter((h) => h.kind === kind && (!id || h.transferId === id));
// Delivered race wakes for a seat. Two announcements coalesced into one webhook still count twice (ids lists both).
const raceWakes = (sink, data, seat) => {
  let rows = [];
  try { rows = fs.readFileSync(path.join(data, 'live', 'wakes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return 0; }
  const want = 'pulsar:race:W21:' + seat;
  const hit = (x) => String(x) === want || String(x).startsWith(want + ':');
  let n = 0;
  for (const w of rows) {
    if (w.seat !== seat || !w.ok) continue;
    const ids = Array.isArray(w.ids) && w.ids.length ? w.ids : [w.id];
    n += ids.filter(hit).length;
  }
  return n;
};

function assertReceiptShape(list) {
  for (const r of list) {
    assert.ok(typeof r.at === 'string' && Number.isFinite(Date.parse(r.at)), 'receipt has a time: ' + JSON.stringify(r));
    assert.ok(typeof r.reason === 'string' && r.reason.length > 0, 'receipt has a reason: ' + JSON.stringify(r));
  }
}


const raceLines = (data, seat) => stored(data, seat).filter((l) => String(l.id).startsWith('pulsar:race:W21:' + seat)).length;

async function rejectClaim(get, post, key) {
  const { before, claim } = await claimRace(get, post, key);
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  return { before, claim };
}

async function threeRejects(get, post, keys) {
  await rejectClaim(get, post, keys.forge);
  const second = await rejectClaim(get, post, keys.voice);
  assert.ok(second.claim.body.race && second.claim.body.race.open, 'second REJECT still reopens');
  assert.equal(second.claim.body.rejectStreak, 2);
  const third = await claimRace(get, post, keys.forge);
  return third;
}

async function heldView(get) {
  return until(async () => { const v = await get(); return v.held === 'dynamo' ? v : null; }, 'race held: dynamo');
}

test('3 consecutive REJECTs park the race as held: dynamo, with no reopen and no wakes; a claim while held gets 409', async () => {
  await scenario(async ({ data, mcp, sink, keys, post, get }) => {
    mcp.state.mode = 'REJECT';
    const third = await threeRejects(get, post, keys);
    assert.equal(third.claim.status, 200, JSON.stringify(third.claim.body));
    const v = await heldView(get);
    assert.equal(v.held, 'dynamo');
    assert.ok(typeof v.heldAt === 'string' && Number.isFinite(Date.parse(v.heldAt)), 'heldAt shown');
    assert.match(v.heldReason, /3 consecutive dynamo REJECT/);
    assert.equal(v.heldRejects, 3);
    assert.ok(v.heldLastTransferId, 'last transferId shown');
    assert.ok(!v.race || v.race.open === false, 'race open=false while held: ' + JSON.stringify(v.race));
    assert.equal(v.holder, null);
    const disk = saved(data);
    assert.equal(disk.raceHold.held, 'dynamo');
    const held = disk.history.filter((h) => h.kind === 'race_held');
    assert.equal(held.length, 1, 'one race_held receipt');
    assert.equal(held[0].rejects, 3);
    assert.equal(held[0].wave, 'W21');
    assert.equal(held[0].transferId, v.heldLastTransferId);
    assertReceiptShape(held);
    const reopens = disk.history.filter((h) => h.kind === 'race_open' && /^reopen after dynamo veto/.test(String(h.reason || '')));
    assert.equal(reopens.length, 2, 'only the first two REJECTs reopened');
    // No wake for a hold: each seat was announced the first race and the two reopens, nothing more.
    await sleep(1500);
    await get();
    for (const seat of SEATS) {
      assert.equal(raceLines(data, seat), 3, seat + ' race lines: first + 2 reopens, none for the hold');
      assert.equal(raceWakes(sink, data, seat), 3, seat + ' wakes');
    }
    // Claim while held: 409 "race held: dynamo", and no Dynamo ask.
    const calls = mcp.state.calls.length;
    const refused = await post('/pulsar/claim', keys.voice, { answer: '1' });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'race held: dynamo');
    const refused2 = await post('/pulsar', keys.forge, { action: 'claim', answer: '1' });
    assert.equal(refused2.status, 409);
    assert.equal(refused2.body.error, 'race held: dynamo');
    assert.equal(mcp.state.calls.length, calls, 'refused claims do not ask Dynamo');
    assert.equal((await get()).held, 'dynamo', 'still held');
    assert.equal(sink.got.filter((g) => g.path === '/dynamo').length, 0, 'no bot seat in the approval loop');
  });
});

test('a NEEDS_REVISION that reaches the revision limit counts as one REJECT', async () => {
  await scenario(async ({ data, mcp, keys, post, get, clock }) => {
    // NEEDS_REVISION below the limit neither counts nor resets; the limit kill counts as one REJECT.
    // Two REJECTs after it reach 3 and hold.
    mcp.state.mode = 'NEEDS_REVISION';
    const { claim } = await claimRace(get, post, keys.forge);
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    const id = claim.body.pendingTransfer.id;
    let due = Date.parse(saved(data).pendingTransfer.nextRetryAt);
    clock.set(due);
    await get();
    await until(() => saved(data).pendingTransfer && saved(data).pendingTransfer.revisions === 2, 'second NEEDS_REVISION');
    due = Date.parse(saved(data).pendingTransfer.nextRetryAt);
    clock.set(due);
    await get();
    const reopened = await until(async () => { const v = await get(); return v.race && v.race.open && !v.pendingTransfer ? v : null; }, 'reopen after the revision limit');
    assert.equal(reopened.rejectStreak, 1, 'the revision-limit kill counts as one REJECT');
    assert.equal(receipts(data, 'dynamo_veto', id).length, 1);
    mcp.state.mode = 'REJECT';
    await rejectClaim(get, post, keys.voice);
    assert.equal((await get()).rejectStreak, 2);
    await claimRace(get, post, keys.forge);
    const v = await heldView(get);
    assert.equal(v.heldRejects, 3);
    assert.ok(!v.race || v.race.open === false);
  });
});

test('DYNAMO_REJECT_HOLD_AFTER sets the threshold', async () => {
  await scenario(async ({ mcp, keys, post, get }) => {
    mcp.state.mode = 'REJECT';
    const first = await rejectClaim(get, post, keys.forge);
    assert.equal(first.claim.body.held, 'dynamo', 'threshold 1 holds on the first REJECT');
    assert.ok(!first.claim.body.race || first.claim.body.race.open === false);
  }, { DYNAMO_REJECT_HOLD_AFTER: '1' });
});

async function revisionLimitKill(data, mcp, keys, post, get, clock) {
  mcp.state.mode = 'NEEDS_REVISION';
  const { claim } = await claimRace(get, post, keys.forge);
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  const id = claim.body.pendingTransfer.id;
  const initial = saved(data).rejectStreak ? saved(data).rejectStreak.count : 0;
  assert.equal((await get()).rejectStreak, initial);
  let due = Date.parse(saved(data).pendingTransfer.nextRetryAt);
  clock.set(due);
  await get();
  await until(() => saved(data).pendingTransfer && saved(data).pendingTransfer.id === id && saved(data).pendingTransfer.revisions === 2, 'second NEEDS_REVISION');
  assert.equal(saved(data).rejectStreak ? saved(data).rejectStreak.count : 0, initial, 'NEEDS_REVISION below the limit does not change the count');
  due = Date.parse(saved(data).pendingTransfer.nextRetryAt);
  clock.set(due);
  await get();
  return until(async () => {
    const v = await get();
    return !v.pendingTransfer && (v.held === 'dynamo' || (v.race && v.race.open)) ? v : null;
  }, 'decision after the revision limit');
}

test('NEEDS_REVISION below the limit neither counts nor resets the consecutive REJECT count; an APPROVE resets it', async () => {
  await scenario(async ({ data, mcp, keys, post, get, clock }) => {
    mcp.state.mode = 'REJECT';
    await rejectClaim(get, post, keys.forge);
    const second = await rejectClaim(get, post, keys.voice);
    assert.equal(second.claim.body.rejectStreak, 2);
    mcp.state.mode = 'NEEDS_REVISION';
    const { claim } = await claimRace(get, post, keys.forge);
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    assert.equal((await get()).rejectStreak, 2, 'first NEEDS_REVISION neither counts nor resets');
    assert.equal(saved(data).rejectStreak.count, 2);
    const due = Date.parse(saved(data).pendingTransfer.nextRetryAt);
    clock.set(due);
    await get();
    await until(() => saved(data).pendingTransfer && saved(data).pendingTransfer.revisions === 2, 'second NEEDS_REVISION');
    assert.equal((await get()).rejectStreak, 2, 'second NEEDS_REVISION neither counts nor resets');
    mcp.state.mode = 'PASS';
    const retry = await post('/pulsar/approve/retry', keys.forge, {});
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.holder.seat, 'forge');
    assert.equal(retry.body.rejectStreak, 0, 'APPROVE resets the count');
    assert.equal(saved(data).rejectStreak, null);
  });
});

test('REJECT, then a NEEDS_REVISION limit-kill, then REJECT holds the race at 3', async () => {
  await scenario(async ({ data, mcp, keys, post, get, clock }) => {
    mcp.state.mode = 'REJECT';
    const first = await rejectClaim(get, post, keys.forge);
    assert.equal(first.claim.body.rejectStreak, 1);
    const killed = await revisionLimitKill(data, mcp, keys, post, get, clock);
    assert.equal(killed.rejectStreak, 2, 'the revision-limit kill is the second REJECT');
    assert.equal(killed.held, null);
    mcp.state.mode = 'REJECT';
    const third = await rejectClaim(get, post, keys.voice);
    assert.equal(third.claim.body.held, 'dynamo');
    const v = await heldView(get);
    assert.equal(v.heldRejects, 3);
    assert.ok(!v.race || v.race.open === false, 'no reopened race after the third');
    const held = saved(data).history.filter((h) => h.kind === 'race_held');
    assert.equal(held.length, 1);
    assert.equal(held[0].rejects, 3);
    const refused = await post('/pulsar/claim', keys.voice, { answer: '1' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'race held: dynamo');
    await sleep(300);
    for (const seat of SEATS) assert.equal(raceLines(data, seat), 3, seat + ' race lines: first + 2 reopens');
  });
});

test('resume by the review seat opens a fresh race, wakes every seat once, and writes race_resumed', async () => {
  await scenario(async ({ data, mcp, sink, keys, post, get }) => {
    mcp.state.mode = 'REJECT';
    const third = await threeRejects(get, post, keys);
    const heldRaceId = third.before.race.id;
    await heldView(get);
    await sleep(1000);
    const before = Object.fromEntries(SEATS.map((s) => [s, raceWakes(sink, data, s)]));
    // Other seats and unauthenticated callers cannot resume.
    assert.equal((await post('/pulsar', keys.forge, { action: 'resume' })).status, 403);
    assert.equal((await post('/pulsar', keys.voice, { action: 'resume' })).status, 403);
    assert.equal((await post('/pulsar', '', { action: 'resume' })).status, 401);
    assert.equal((await get()).held, 'dynamo');
    const res = await post('/pulsar', keys.critic, { action: 'resume' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.held, null);
    assert.equal(res.body.rejectStreak, 0);
    assert.ok(res.body.race && res.body.race.open, 'fresh race open');
    assert.notEqual(res.body.race.id, heldRaceId);
    assert.notEqual(res.body.race.prompt, third.before.race.prompt, 'new riddle');
    const disk = saved(data);
    const resumed = disk.history.filter((h) => h.kind === 'race_resumed');
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].by, 'critic');
    assert.equal(resumed[0].trigger, 'manual');
    assert.equal(resumed[0].raceId, res.body.race.id);
    assertReceiptShape(resumed);
    await until(() => SEATS.every((s) => raceWakes(sink, data, s) >= before[s] + 1), 'resume wakes delivered', 5000).catch(() => {});
    await sleep(1500);
    await get();
    for (const s of SEATS) assert.equal(raceWakes(sink, data, s), before[s] + 1, s + ' woken exactly once on resume');
    // Resume again when not held: 409.
    assert.equal((await post('/pulsar', keys.critic, { action: 'resume' })).status, 409);
    // The fresh race can be claimed.
    mcp.state.mode = 'PASS';
    const c = await post('/pulsar/claim', keys.voice, { answer: solvePrompt(res.body.race.prompt) });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.holder.seat, 'voice');
  });
});

test('resume by the owner (ingest secret) opens a fresh race', async () => {
  await scenario(async ({ data, mcp, keys, post, get, ingest }) => {
    mcp.state.mode = 'REJECT';
    await threeRejects(get, post, keys);
    await heldView(get);
    assert.equal((await post('/pulsar', '', { action: 'claim', answer: '1' }, { 'x-live-ingest': ingest })).status, 403, 'owner cannot claim');
    const res = await post('/pulsar', '', { action: 'resume' }, { 'x-live-ingest': ingest });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.held, null);
    assert.ok(res.body.race && res.body.race.open);
    const resumed = saved(data).history.filter((h) => h.kind === 'race_resumed');
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].trigger, 'manual');
  });
});

test('a probe PASS resumes the held race; the probe fires at most once per 10 minutes', async () => {
  await scenario(async ({ data, mcp, sink, keys, post, get, clock }) => {
    mcp.state.mode = 'REJECT';
    await threeRejects(get, post, keys);
    const v = await heldView(get);
    const heldAt = Date.parse(v.heldAt);
    const calls = mcp.state.calls.length;
    // Before 10 minutes: no probe.
    clock.set(heldAt + 10 * MIN - 5000);
    await sleep(5500);
    assert.equal(mcp.state.calls.length, calls, 'no probe before 10 minutes');
    // At 10 minutes: one probe, REJECT keeps it held.
    clock.set(heldAt + 10 * MIN);
    await until(() => mcp.state.calls.length === calls + 1, 'first probe at 10 minutes', 12000);
    await until(() => saved(data).history.some((h) => h.kind === 'dynamo_probe'), 'probe receipt');
    await sleep(5500);
    assert.equal(mcp.state.calls.length, calls + 1, 'at most one probe per 10 minutes');
    let disk = saved(data);
    assert.equal(disk.raceHold.held, 'dynamo', 'probe REJECT stays held');
    let probes = disk.history.filter((h) => h.kind === 'dynamo_probe');
    assert.equal(probes.length, 1);
    assert.equal(probes[0].recommendation, 'REJECT');
    assertReceiptShape(probes);
    const refused = await post('/pulsar/claim', keys.voice, { answer: '1' });
    assert.equal(refused.status, 409);
    // Next window: probe PASS resumes.
    mcp.state.mode = 'PASS';
    clock.set(heldAt + 20 * MIN - 5000);
    await sleep(5500);
    assert.equal(mcp.state.calls.length, calls + 1, 'no second probe before the next 10 minutes');
    const before = Object.fromEntries(SEATS.map((s) => [s, raceWakes(sink, data, s)]));
    clock.set(heldAt + 20 * MIN);
    const resumedView = await until(async () => { const x = await get(); return x.held === null && x.race && x.race.open ? x : null; }, 'probe PASS resumes', 12000);
    assert.equal(mcp.state.calls.length, calls + 2);
    assert.equal(resumedView.rejectStreak, 0);
    disk = saved(data);
    probes = disk.history.filter((h) => h.kind === 'dynamo_probe');
    assert.deepEqual(probes.map((p) => p.recommendation), ['REJECT', 'PASS']);
    const resumed = disk.history.filter((h) => h.kind === 'race_resumed');
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].trigger, 'probe');
    assert.equal(resumed[0].by, 'dynamo-mcp');
    assert.equal(resumed[0].raceId, resumedView.race.id);
    assertReceiptShape(resumed);
    assert.notEqual(resumedView.race.prompt, '', 'new riddle');
    await until(() => SEATS.every((s) => raceWakes(sink, data, s) >= before[s] + 1), 'resume wakes delivered', 5000).catch(() => {});
    await sleep(1500);
    for (const s of SEATS) assert.equal(raceWakes(sink, data, s), before[s] + 1, s + ' woken exactly once on probe resume');
    // Not held any more: no more probes.
    clock.set(heldAt + 60 * MIN);
    await sleep(5500);
    assert.equal(mcp.state.calls.length, calls + 2, 'no probes after resume');
    assert.equal(sink.got.filter((g) => g.path === '/dynamo').length, 0, 'no bot seat in the approval loop');
  });
});

test('a held race resumes by itself after 30 minutes with reason "hold expired", and a second hold in the wave waits 60 minutes', async () => {
  await scenario(async ({ data, mcp, sink, keys, post, get, clock }) => {
    mcp.state.mode = 'REJECT';
    await threeRejects(get, post, keys);
    let v = await heldView(get);
    const heldAt = Date.parse(v.heldAt);
    assert.equal(v.heldResumeAfterMinutes, 30);
    assert.equal(v.holdsInWave, 1);
    assert.equal(Date.parse(v.heldExpiresAt) - heldAt, 30 * MIN);
    await sleep(1000);
    let before = Object.fromEntries(SEATS.map((x) => [x, raceWakes(sink, data, x)]));
    clock.set(heldAt + 30 * MIN - 10000);
    await sleep(5500);
    assert.equal((await get()).held, 'dynamo', 'still held before 30 minutes');
    clock.set(heldAt + 30 * MIN);
    v = await until(async () => { const x = await get(); return x.held === null && x.race && x.race.open ? x : null; }, 'hold expires at 30 minutes', 12000);
    assert.equal(v.rejectStreak, 0, 'reject counter re-armed');
    let resumed = saved(data).history.filter((h) => h.kind === 'race_resumed');
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].trigger, 'expiry');
    assert.match(resumed[0].reason, /^hold expired/);
    assert.equal(resumed[0].raceId, v.race.id);
    assertReceiptShape(resumed);
    await until(() => SEATS.every((x) => raceWakes(sink, data, x) >= before[x] + 1), 'expiry wakes delivered', 5000).catch(() => {});
    await sleep(1500);
    for (const x of SEATS) assert.equal(raceWakes(sink, data, x), before[x] + 1, x + ' woken exactly once on hold expiry');

    // Second hold in the same wave: backs off to 60 minutes.
    await threeRejects(get, post, keys);
    v = await heldView(get);
    const held2 = Date.parse(v.heldAt);
    assert.equal(v.holdsInWave, 2);
    assert.equal(v.heldResumeAfterMinutes, 60);
    clock.set(held2 + 60 * MIN - 10000);
    await sleep(5500);
    assert.equal((await get()).held, 'dynamo', 'second hold still held at 60 minutes minus 10 s');
    clock.set(held2 + 60 * MIN);
    v = await until(async () => { const x = await get(); return x.held === null && x.race && x.race.open ? x : null; }, 'second hold expires at 60 minutes', 12000);
    resumed = saved(data).history.filter((h) => h.kind === 'race_resumed');
    assert.equal(resumed.length, 2);
    assert.equal(saved(data).holdBackoff.holds, 2);
  });
});

test('DYNAMO_HOLD_RESUME_MINUTES sets the self-expiry, and the backoff is capped at 240 minutes', async () => {
  const { holdResumeMinutes } = await import('../pulsar.mjs');
  assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => holdResumeMinutes(n)), [30, 60, 120, 240, 240, 240]);
  await scenario(async ({ mcp, keys, post, get, clock }) => {
    mcp.state.mode = 'REJECT';
    await threeRejects(get, post, keys);
    const v = await heldView(get);
    assert.equal(v.heldResumeAfterMinutes, 2);
    clock.set(Date.parse(v.heldAt) + 2 * MIN);
    await until(async () => { const x = await get(); return x.held === null && x.race && x.race.open ? x : null; }, 'hold expires at 2 minutes', 12000);
  }, { DYNAMO_HOLD_RESUME_MINUTES: '2' });
});

test('the Dynamo governance payload carries no random transfer or race id in its text, and sends historicalSignalIds from recent approvals', async () => {
  const approvals = [];
  for (let i = 1; i <= 6; i++) approvals.push({ kind: 'dynamo_approve', transferId: 'xfer:old' + i, governance: { governanceIsotopeId: 'iso-' + i }, at: new Date().toISOString() });
  approvals.push({ kind: 'dynamo_approve', transferId: 'xfer:noid', governance: { recommendation: 'PASS' }, at: new Date().toISOString() });
  await scenario(async ({ mcp, keys, post, get }) => {
    mcp.state.mode = 'REJECT';
    const { before } = await rejectClaim(get, post, keys.forge);
    const call = mcp.state.calls[0].body;
    const text = call.params.proposalText + ' ' + call.params.agentReviews.join(' ');
    assert.doesNotMatch(text, /xfer:[0-9a-f]+/, 'no transfer id in the text: ' + text);
    assert.doesNotMatch(text, /race:[A-Za-z0-9]+:[0-9a-f]+/, 'no race id in the text: ' + text);
    assert.ok(!text.includes(before.race.id), 'race id absent');
    assert.match(String(call.params.proposalId), /^xfer:/, 'proposalId still carries the transfer id');
    assert.deepEqual(call.params.historicalSignalIds, ['iso-6', 'iso-5', 'iso-4', 'iso-3', 'iso-2'], 'newest first, up to 5, non-null only');
  }, {}, approvals);
  await scenario(async ({ mcp, keys, post, get }) => {
    mcp.state.mode = 'REJECT';
    await rejectClaim(get, post, keys.forge);
    const call = mcp.state.calls[0].body;
    assert.equal('historicalSignalIds' in call.params, false, 'omitted when there are no approve receipts');
    const text = call.params.proposalText + ' ' + call.params.agentReviews.join(' ');
    assert.doesNotMatch(text, /xfer:|race:/);
  });
});

test('a transfer whose first Dynamo ask fails closed is retried by the board itself 2 minutes later, with a receipt', async () => {
  await scenario(async ({ data, mcp, keys, post, get, clock }) => {
    mcp.state.mode = 'http500';
    const v0 = await openRace(get);
    const claim = await post('/pulsar/claim', keys.forge, { answer: solvePrompt(v0.race.prompt) });
    assert.equal(claim.status, 503, JSON.stringify(claim.body));
    let disk = saved(data);
    const id = disk.pendingTransfer.id;
    const sched = disk.history.filter((h) => h.kind === 'dynamo_retry' && h.transferId === id);
    assert.equal(sched.length, 1, 'retry scheduled receipt');
    assertReceiptShape(sched);
    const due = Date.parse(sched[0].nextRetryAt);
    mcp.state.mode = 'PASS';
    clock.set(due - 5000);
    await sleep(5500);
    assert.equal(mcp.state.calls.length, 1, 'no retry before 2 minutes');
    clock.set(due);
    const v = await until(async () => { const x = await get(); return x.holder ? x : null; }, 'automatic retry after a failed first ask', 12000);
    assert.equal(v.holder.seat, 'forge');
    assert.equal(v.pendingTransfer, null);
    disk = saved(data);
    assert.deepEqual(receipts(data, 'dynamo_ask', id).map((a) => a.trigger), ['initial', 'cadence']);
  });
});
