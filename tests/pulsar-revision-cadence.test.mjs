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

async function scenario(fn) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-cadence-'));
  const mcp = await mockMcp();
  const sink = await sinkServer();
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
    holder: null, table: { forge: row(), critic: row(), voice: row() }, history: [], lastConfer: null, race: null,
  }));
  const webhooks = {};
  for (const s of [...SEATS, 'dynamo']) webhooks[s] = { url: sink.url + '/' + s };
  const srv = startServer(data, {
    INGEST_SECRET: crypto.randomBytes(16).toString('hex'),
    SEAT_KEYS: JSON.stringify(Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, hash(v)]))),
    SEAT_WEBHOOKS: JSON.stringify(webhooks),
    DYNAMO_MCP_URL: mcp.url,
    DYNAMO_CADENCE_CLOCK_FILE: clockFile,
  });
  const base = await srv.ready;
  const post = async (route, key, body = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (key) headers.authorization = 'Bearer ' + key;
    const r = await fetch(base + route, { method: 'POST', headers, body: JSON.stringify(body) });
    let b = null;
    try { b = await r.json(); } catch {}
    return { status: r.status, body: b };
  };
  const get = async () => (await fetch(base + '/pulsar')).json();
  try {
    await fn({ data, mcp, sink, keys, post, get, clock });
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

test('NEEDS_REVISION schedules an automatic retry 2 minutes later; the board asks again at 2 and 4 minutes, and the third NEEDS_REVISION kills the transfer and reopens a new Blastr Run', async () => {
  await scenario(async ({ data, mcp, sink, keys, post, get, clock }) => {
    mcp.state.mode = 'NEEDS_REVISION';
    const { before, claim } = await claimRace(get, post, keys.voice);
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    const id = claim.body.pendingTransfer.id;
    assert.equal(claim.body.pendingTransfer.revisions, 1);
    assert.equal(mcp.state.calls.length, 1, 'first ask rides the claim');
    let disk = saved(data);
    const retry1 = receipts(data, 'dynamo_retry', id);
    assert.equal(retry1.length, 1, 'retry scheduled receipt');
    const due1 = Date.parse(disk.pendingTransfer.nextRetryAt);
    assert.equal(due1 - Date.parse(disk.pendingTransfer.revisedAt), 2 * MIN, 'next ask 2 minutes after NEEDS_REVISION');
    assert.equal(claim.body.pendingTransfer.nextRetryAt, disk.pendingTransfer.nextRetryAt, 'board shows when the next ask is due');

    // Not yet due: no automatic ask.
    clock.set(due1 - 1000);
    await get();
    await sleep(300);
    assert.equal(mcp.state.calls.length, 1, 'no ask before 2 minutes');

    // Due at 2 minutes: the board asks again by itself (GET /pulsar drives the check here; the 5 s tick does it live).
    clock.set(due1);
    await get();
    await until(() => mcp.state.calls.length === 2, 'automatic retry at 2 minutes');
    disk = saved(data);
    assert.equal(disk.pendingTransfer.id, id);
    assert.equal(disk.pendingTransfer.revisions, 2);
    const due2 = Date.parse(disk.pendingTransfer.nextRetryAt);
    assert.equal(due2 - due1, 2 * MIN, 'second retry 2 minutes after the second NEEDS_REVISION');

    // Third ask at 4 minutes: third NEEDS_REVISION kills the transfer.
    clock.set(due2 - 1000);
    await get();
    await sleep(300);
    assert.equal(mcp.state.calls.length, 2, 'no ask before the second retry is due');
    const killedAt = Date.now();
    clock.set(due2);
    await get();
    await until(() => mcp.state.calls.length === 3, 'automatic retry at 4 minutes');
    const after = await until(async () => { const v = await get(); return v.race && v.race.open && v.race.id !== before.race.id ? v : null; }, 'fresh Blastr Run after the third NEEDS_REVISION');
    assert.ok(Date.now() - killedAt < 60 * 1000, 'fresh race opens within 60 seconds');
    assert.equal(after.pendingTransfer, null);
    assert.equal(after.holder, null);
    assert.notEqual(after.race.prompt, before.race.prompt, 'new riddle');
    disk = saved(data);
    assert.equal(mcp.state.calls.length, 3, 'three asks in total');
    const veto = receipts(data, 'dynamo_veto', id);
    assert.equal(veto.length, 1);
    assert.match(veto[0].reason, /^needs_revision limit 3\/3: dynamo-mcp NEEDS_REVISION/);
    const reopen = disk.history.find((h) => h.kind === 'race_open' && h.id === after.race.id);
    assert.ok(reopen, 'race_open receipt for the fresh race');
    assert.equal(reopen.transferId, id);
    assert.match(reopen.reason, /^reopen after dynamo veto/);
    assert.ok(Date.parse(reopen.at) - Date.parse(veto[0].at) <= 60 * 1000, 'reopen within 60 s of the kill');

    // Receipts: every ask, verdict, retry, kill and reopen, each with time and reason.
    const asks = receipts(data, 'dynamo_ask', id);
    assert.deepEqual(asks.map((a) => a.trigger), ['initial', 'cadence', 'cadence']);
    assert.deepEqual(asks.map((a) => a.attempt), [1, 2, 3]);
    assert.equal(Date.parse(asks[1].at) - Date.parse(asks[0].at), 2 * MIN, 'second ask 2 minutes after the first verdict');
    assert.equal(Date.parse(asks[2].at) - Date.parse(asks[1].at), 2 * MIN, 'third ask 2 minutes after the second verdict');
    const revisions = receipts(data, 'dynamo_revision', id);
    assert.deepEqual(revisions.map((r) => r.revisions), [1, 2]);
    assert.equal(receipts(data, 'dynamo_retry', id).length, 2);
    assertReceiptShape([...asks, ...revisions, ...receipts(data, 'dynamo_retry', id), ...veto, reopen]);
    for (const r of [...revisions, ...veto]) assert.match(r.reason, /Weak historical alignment/);
    const order = disk.history.filter((h) => h.transferId === id || (h.kind === 'race_open' && h.id === after.race.id)).map((h) => h.kind);
    assert.deepEqual(order, ['claim', 'dynamo_ask', 'dynamo_revision', 'dynamo_retry', 'dynamo_ask', 'dynamo_revision', 'dynamo_retry', 'dynamo_ask', 'dynamo_veto', 'race_open']);

    // Wake: every eligible seat is woken again for the reopened race.
    await until(() => SEATS.every((seat) => raceWakes(sink, data, seat) >= 2), 'reopened race wakes delivered to every eligible seat', 5000).catch(() => {});
    for (const seat of SEATS) {
      const lines = stored(data, seat).filter((l) => String(l.id).startsWith('pulsar:race:W21:' + seat));
      assert.ok(lines.some((l) => l.id === 'pulsar:race:W21:' + seat + ':' + after.race.id.split(':').pop()), seat + ' gets a race line for the reopened race: ' + JSON.stringify(lines.map((l) => l.id)));
      assert.ok(lines.some((l) => l.raceId === after.race.id), seat + ' race line announces the reopened race');
      assert.ok(raceWakes(sink, data, seat) >= 2, seat + ' woken for the reopened race: ' + raceWakes(sink, data, seat));
    }
    assert.equal(sink.got.filter((g) => g.path === '/dynamo').length, 0, 'no bot seat in the approval loop');
  });
});

test('REJECT kills the transfer immediately and reopens a fresh Blastr Run with wakes to every eligible seat', async () => {
  await scenario(async ({ data, mcp, sink, keys, post, get }) => {
    mcp.state.mode = 'REJECT';
    const t0 = Date.now();
    const { before, claim } = await claimRace(get, post, keys.forge);
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    assert.equal(claim.body.pendingTransfer, null);
    assert.equal(claim.body.holder, null);
    assert.ok(claim.body.race && claim.body.race.open, 'fresh race open');
    assert.notEqual(claim.body.race.id, before.race.id);
    assert.notEqual(claim.body.race.prompt, before.race.prompt, 'new riddle');
    assert.ok(Date.now() - t0 < 60 * 1000, 'reopen within 60 seconds');
    const disk = saved(data);
    const veto = disk.history.find((h) => h.kind === 'dynamo_veto');
    assert.ok(veto);
    assert.match(veto.reason, /^dynamo-mcp REJECT/);
    const id = veto.transferId;
    const reopen = disk.history.find((h) => h.kind === 'race_open' && h.id === claim.body.race.id);
    assert.equal(reopen.transferId, id);
    assert.match(reopen.reason, /^reopen after dynamo veto/);
    assert.deepEqual(receipts(data, 'dynamo_ask', id).map((a) => a.trigger), ['initial']);
    assert.equal(receipts(data, 'dynamo_retry', id).length, 0, 'no retry after REJECT');
    assertReceiptShape([...receipts(data, 'dynamo_ask', id), veto, reopen]);
    assert.equal(mcp.state.calls.length, 1);
    await until(() => SEATS.every((seat) => raceWakes(sink, data, seat) >= 2), 'reopened race wakes delivered to every eligible seat', 5000).catch(() => {});
    for (const seat of SEATS) {
      const lines = stored(data, seat).filter((l) => String(l.id).startsWith('pulsar:race:W21:' + seat));
      assert.ok(lines.some((l) => l.id === 'pulsar:race:W21:' + seat + ':' + claim.body.race.id.split(':').pop()), seat + ' gets a race line for the reopened race: ' + JSON.stringify(lines.map((l) => l.id)));
      assert.ok(lines.some((l) => l.raceId === claim.body.race.id), seat + ' race line announces the reopened race');
      assert.ok(raceWakes(sink, data, seat) >= 2, seat + ' woken for the reopened race: ' + raceWakes(sink, data, seat));
    }
  });
});

test('an APPROVE on the automatic retry completes the transfer', async () => {
  await scenario(async ({ data, mcp, keys, post, get, clock }) => {
    mcp.state.mode = 'NEEDS_REVISION';
    const { claim } = await claimRace(get, post, keys.voice);
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    const id = claim.body.pendingTransfer.id;
    const due = Date.parse(saved(data).pendingTransfer.nextRetryAt);
    mcp.state.mode = 'PASS';
    clock.set(due);
    await get();
    const v = await until(async () => { const x = await get(); return x.holder ? x : null; }, 'retry PASS crowns the seat');
    assert.equal(v.holder.seat, 'voice');
    assert.equal(v.pendingTransfer, null);
    assert.equal(mcp.state.calls.length, 2);
    const disk = saved(data);
    assert.deepEqual(receipts(data, 'dynamo_ask', id).map((a) => a.trigger), ['initial', 'cadence']);
    const ok = receipts(data, 'dynamo_approve', id);
    assert.equal(ok.length, 1);
    assert.equal(ok[0].by, 'dynamo-mcp');
    assertReceiptShape([...receipts(data, 'dynamo_ask', id), ...receipts(data, 'dynamo_revision', id), ...receipts(data, 'dynamo_retry', id), ...ok]);
    assert.equal(receipts(data, 'dynamo_veto', id).length, 0);
    clock.advance(10 * MIN);
    await get();
    await sleep(300);
    assert.equal(mcp.state.calls.length, 2, 'no further asks after approval');
  });
});

test('a transfer revised before the cadence (revisedAt, no nextRetryAt) is adopted: due 2 minutes after its last NEEDS_REVISION', async () => {
  await scenario(async ({ data, mcp, keys, post, get, clock }) => {
    mcp.state.mode = 'NEEDS_REVISION';
    const { claim } = await claimRace(get, post, keys.voice);
    const id = claim.body.pendingTransfer.id;
    // Simulate state saved by the previous version: drop nextRetryAt from the pending transfer on disk is not
    // possible while the server runs, so check the pure rule instead.
    const { dynamoRetryDueAt } = await import('../pulsar.mjs');
    const revisedAt = saved(data).pendingTransfer.revisedAt;
    assert.equal(dynamoRetryDueAt({ id, to: 'voice', status: 'pending_dynamo', revisions: 2, revisedAt }), Date.parse(revisedAt) + 2 * MIN);
    assert.equal(dynamoRetryDueAt({ id, to: 'voice', status: 'pending_dynamo', revisions: 0 }), null);
    clock.advance(0);
  });
});

test('the manual POST /pulsar/approve/retry endpoint still works after NEEDS_REVISION', async () => {
  await scenario(async ({ data, mcp, keys, post, get }) => {
    mcp.state.mode = 'NEEDS_REVISION';
    const { claim } = await claimRace(get, post, keys.voice);
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    const id = claim.body.pendingTransfer.id;
    mcp.state.mode = 'PASS';
    const retry = await post('/pulsar/approve/retry', keys.forge, {});
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.holder.seat, 'voice');
    assert.equal(retry.body.pendingTransfer, null);
    assert.deepEqual(receipts(data, 'dynamo_ask', id).map((a) => a.trigger), ['initial', 'manual']);
    assert.equal(receipts(data, 'dynamo_approve', id).length, 1);
  });
});
