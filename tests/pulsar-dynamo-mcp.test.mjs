// Programmatic external Dynamo MCP governance for every Pulsar transfer (Fixes #225).
// Bifrost calls POST <DYNAMO_MCP_URL>/call_connected_tool (evaluate_governance) itself: zero bot wakes, zero bot-seat approvals.
// Every server here talks to a local mock Dynamo MCP; nothing reaches hammer.rippel.ai.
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

// mode: 'PASS' | 'REJECT' | 'NEEDS_REVISION' | 'http500' | 'malformed' | 'unknown' | 'hang'
async function mockMcp() {
  const state = { mode: 'PASS', calls: [] };
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      state.calls.push({ path: req.url, method: req.method, body });
      if (state.mode === 'hang') return; // never answers: exercises the client timeout
      if (state.mode === 'http500') { res.writeHead(500); res.end('boom'); return; }
      if (state.mode === 'malformed') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{not json'); return; }
      const recommendation = state.mode === 'unknown' ? 'MAYBE' : state.mode;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, tool: 'evaluate_governance', result: {
        recommendation, governanceIsotopeId: 'blurrn-core-5781014078131', confidence: 0.75, resonanceScore: 0.3477, reasons: ['mock'],
      } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { state, url: 'http://127.0.0.1:' + srv.address().port, close: () => { srv.closeAllConnections?.(); return new Promise((r) => srv.close(r)); } };
}

async function sinkServer() {
  const got = [];
  const srv = http.createServer((req, res) => { req.on('data', () => {}); req.on('end', () => { got.push({ path: req.url }); res.writeHead(200); res.end('ok'); }); });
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
  const baseOf = () => { const m = /listening on :(\d+)/.exec(logs); return m ? 'http://127.0.0.1:' + m[1] : null; };
  const ready = (async () => {
    for (let i = 0; i < 150; i++) {
      const b = baseOf();
      try { if (b && (await fetch(b + '/healthz')).status) return b; } catch {}
      await sleep(100);
    }
    throw new Error('server did not start\n' + logs);
  })();
  return { child, ready, logs: () => logs };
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

async function scenario(fn, { mcpEnv = {}, table } = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-dynamo-mcp-'));
  const mcp = await mockMcp();
  const sink = await sinkServer();
  const keys = {};
  for (const s of ['forge', 'critic', 'voice', 'dynamo']) keys[s] = s + '-' + crypto.randomBytes(8).toString('hex');
  const ingest = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  fs.writeFileSync(path.join(data, 'seed.json'), JSON.stringify({
    window: '0 9 * * 1',
    waves: [{ id: 'W16', rank: 16, title: 'governance wave', cards: [{ key: 'acme/app#225', repo: 'acme/app', number: 225, kind: 'issue' }] }],
  }));
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({
    updated_ct: new Date().toISOString(),
    cards: [{ key: 'acme/app#225', repo: 'acme/app', number: 225, kind: 'issue', title: 'governance card', state: 'live', stage: 'open', packet: { raci: 'R=forge A=critic' } }],
  }));
  fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
    holder: null, table: table || { forge: row(), critic: row(), voice: row() }, history: [], lastConfer: null, race: null,
  }));
  const webhooks = {};
  for (const s of ['forge', 'critic', 'voice', 'dynamo']) webhooks[s] = { url: sink.url + '/' + s };
  const srv = startServer(data, {
    INGEST_SECRET: ingest,
    SEAT_KEYS: JSON.stringify(Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, hash(v)]))),
    SEAT_WEBHOOKS: JSON.stringify(webhooks),
    DYNAMO_MCP_URL: mcp.url,
    ...mcpEnv,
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
    await fn({ base, data, mcp, sink, keys, ingest, post, get, srv });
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

function assertNoDynamoWake(data, sink) {
  assert.equal(stored(data, 'dynamo').filter((l) => String(l.id).startsWith('pulsar:approve:')).length, 0, 'no pulsar:approve inbox line to dynamo');
  assert.equal(sink.got.filter((g) => g.path === '/dynamo').length, 0, 'no webhook wake to dynamo: ' + JSON.stringify(sink.got));
}

function assertGovernanceRequest(call) {
  assert.equal(call.method, 'POST');
  assert.equal(call.path, '/call_connected_tool');
  assert.equal(call.body.tool_name, 'evaluate_governance');
  const p = call.body.params;
  assert.ok(typeof p.proposalId === 'string' && p.proposalId.length >= 3, 'proposalId >= 3 chars');
  assert.ok(typeof p.proposalText === 'string' && p.proposalText.length >= 30, 'proposalText >= 30 chars');
  assert.ok(Array.isArray(p.agentReviews) && p.agentReviews.length >= 1, 'agentReviews minItems 1');
  assert.deepEqual(Object.keys(call.body).sort(), ['params', 'tool_name']);
}

test('approver reports dynamo_mcp with endpoint host only; DYNAMO_PULSAR_MODE=direct and empty DYNAMO_MCP_URL report direct', async () => {
  await scenario(async ({ base, mcp }) => {
    const text = await (await fetch(base + '/healthz')).text();
    const h = JSON.parse(text);
    assert.deepEqual(h.pulsar_approver, { mode: 'dynamo_mcp', endpoint: new URL(mcp.url).host });
    assert.equal((await (await fetch(base + '/pulsar')).json()).approver.mode, 'dynamo_mcp');
  });
  await scenario(async ({ base }) => {
    assert.deepEqual(JSON.parse(await (await fetch(base + '/healthz')).text()).pulsar_approver, { mode: 'direct', endpoint: null });
  }, { mcpEnv: { DYNAMO_PULSAR_MODE: 'direct' } });
  await scenario(async ({ base }) => {
    assert.deepEqual(JSON.parse(await (await fetch(base + '/healthz')).text()).pulsar_approver, { mode: 'direct', endpoint: null });
  }, { mcpEnv: { DYNAMO_MCP_URL: '' } });
});

test('acceptance 1: mock evaluate_governance PASS approves automatically with by dynamo-mcp and governance proof, no dynamo inbox line or wake', async () => {
  await scenario(async ({ data, mcp, sink, keys, ingest, post, get }) => {
    mcp.state.mode = 'PASS';
    await openRace(get);
    const pass = await post('/pulsar/pass', '', { seat: 'voice' }, { 'x-live-ingest': ingest });
    assert.equal(pass.status, 200, JSON.stringify(pass.body));
    assert.equal(pass.body.holder.seat, 'voice');
    assert.equal(pass.body.pendingTransfer, null);
    assert.equal(mcp.state.calls.length, 1);
    assertGovernanceRequest(mcp.state.calls[0]);
    // Payload fix: the random transfer id is no longer in the text; proposalId still carries it.
    assert.match(mcp.state.calls[0].body.params.proposalText, /^Pulsar transfer \(pass\) for wave W16: crown seat voice/);
    assert.match(mcp.state.calls[0].body.params.proposalId, /^xfer:[0-9a-f]+$/);
    const disk = saved(data);
    const receipt = disk.history.find((h) => h.kind === 'dynamo_approve');
    assert.ok(receipt, 'dynamo_approve receipt');
    assert.equal(receipt.by, 'dynamo-mcp');
    assert.deepEqual(receipt.governance, { governanceIsotopeId: 'blurrn-core-5781014078131', recommendation: 'PASS', confidence: 0.75, resonanceScore: 0.3477 });
    assert.equal(disk.history.some((h) => h.kind === 'transfer_direct'), false);
    await sleep(400);
    assertNoDynamoWake(data, sink);
    void keys;
  });
});

test('acceptance 1b: a Blastr Run solve is approved by the Dynamo MCP PASS in the same request', async () => {
  await scenario(async ({ data, mcp, sink, keys, post, get }) => {
    const v = await openRace(get);
    const claim = await post('/pulsar/claim', keys.forge, { answer: solvePrompt(v.race.prompt) });
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    assert.equal(claim.body.holder && claim.body.holder.seat, 'forge');
    assert.equal(mcp.state.calls.length, 1);
    assert.equal(mcp.state.calls[0].body.params.proposalId.startsWith('xfer:'), true);
    assert.match(mcp.state.calls[0].body.params.agentReviews[0], /kind=race/);
    await sleep(300);
    assertNoDynamoWake(data, sink);
  });
});

// bifrost#230: only REJECT is an immediate veto. NEEDS_REVISION is retry-later (see the bifrost#230 tests below).
for (const verdict of ['REJECT']) {
  test('acceptance 2: mock ' + verdict + ' records dynamo_veto, holder unchanged, race reopened for a race win', async () => {
    await scenario(async ({ data, mcp, sink, keys, post, get }) => {
      mcp.state.mode = verdict;
      const v = await openRace(get);
      const before = saved(data);
      const claim = await post('/pulsar/claim', keys.critic, { answer: solvePrompt(v.race.prompt) });
      assert.equal(claim.status, 200, JSON.stringify(claim.body));
      assert.equal(claim.body.holder, null, 'veto keeps holder unchanged');
      assert.equal(claim.body.pendingTransfer, null);
      assert.ok(claim.body.race && claim.body.race.open === true, 'fresh Blastr Run opened');
      assert.notEqual(claim.body.race.id, before.race.id);
      const disk = saved(data);
      const veto = disk.history.find((h) => h.kind === 'dynamo_veto');
      assert.ok(veto, 'dynamo_veto receipt');
      assert.equal(veto.by, 'dynamo-mcp');
      assert.equal(veto.governance.recommendation, verdict);
      assert.equal(disk.holder, null);
      await sleep(300);
      assertNoDynamoWake(data, sink);
    });
  });
}

test('bifrost#230 RED->GREEN: mock NEEDS_REVISION on a race win keeps pending_dynamo, no dynamo_veto, no algorithm rotation, no fresh Blastr Run', async () => {
  await scenario(async ({ data, mcp, sink, keys, post, get }) => {
    mcp.state.mode = 'NEEDS_REVISION';
    const v = await openRace(get);
    const before = saved(data);
    const claim = await post('/pulsar/claim', keys.critic, { answer: solvePrompt(v.race.prompt) });
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    assert.equal(claim.body.holder, null, 'holder unchanged');
    assert.ok(claim.body.pendingTransfer, 'transfer still pending');
    assert.equal(claim.body.pendingTransfer.status, 'pending_dynamo');
    assert.equal(claim.body.pendingTransfer.to, 'critic');
    assert.equal(claim.body.pendingTransfer.revisions, 1);
    const disk = saved(data);
    assert.equal(disk.history.some((h) => h.kind === 'dynamo_veto'), false, 'no dynamo_veto on NEEDS_REVISION');
    const rev = disk.history.find((h) => h.kind === 'dynamo_revision');
    assert.ok(rev, 'dynamo_revision receipt');
    assert.equal(rev.by, 'dynamo-mcp');
    assert.equal(rev.revisions, 1);
    assert.equal(rev.limit, 3);
    assert.equal(rev.governance.recommendation, 'NEEDS_REVISION');
    assert.deepEqual(disk.algo || null, before.algo || null, 'hidden algorithm not rotated');
    assert.equal(disk.race.id, before.race.id, 'no fresh Blastr Run');
    assert.equal(disk.race.algoIndex, before.race.algoIndex);
    assert.equal(disk.pendingTransfer.revisions, 1, 'revision count persisted');
    assert.equal(disk.holder, null);
    await sleep(300);
    assertNoDynamoWake(data, sink);
  });
});

test('bifrost#230: NEEDS_REVISION then retry PASS crowns the seat; a pass is pending on NEEDS_REVISION too', async () => {
  await scenario(async ({ data, mcp, keys, ingest, post }) => {
    mcp.state.mode = 'NEEDS_REVISION';
    const pass = await post('/pulsar/pass', '', { seat: 'forge' }, { 'x-live-ingest': ingest });
    assert.equal(pass.status, 200, JSON.stringify(pass.body));
    assert.equal(pass.body.holder, null);
    assert.equal(pass.body.pendingTransfer.status, 'pending_dynamo');
    assert.equal(pass.body.pendingTransfer.kind, 'pass');
    const id = pass.body.pendingTransfer.id;
    mcp.state.mode = 'PASS';
    const retry = await post('/pulsar/approve/retry', keys.voice, {});
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.holder.seat, 'forge');
    assert.equal(retry.body.pendingTransfer, null);
    const disk = saved(data);
    assert.ok(disk.history.some((h) => h.kind === 'dynamo_revision' && h.transferId === id));
    assert.ok(disk.history.some((h) => h.kind === 'dynamo_approve' && h.transferId === id));
    assert.equal(disk.history.some((h) => h.kind === 'dynamo_veto'), false);
  });
});

test('bifrost#230 bounded: the NEEDS_REVISION that reaches the limit vetoes (needs_revision limit), rotates, and reopens the Blastr Run', async () => {
  await scenario(async ({ data, mcp, keys, post, get }) => {
    mcp.state.mode = 'NEEDS_REVISION';
    const v = await openRace(get);
    const before = saved(data);
    const claim = await post('/pulsar/claim', keys.critic, { answer: solvePrompt(v.race.prompt) });
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    const id = claim.body.pendingTransfer.id;
    const r2 = await post('/pulsar/approve/retry', keys.voice, {});
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(r2.body.pendingTransfer.id, id);
    assert.equal(r2.body.pendingTransfer.revisions, 2);
    const r3 = await post('/pulsar/approve/retry', keys.voice, {});
    assert.equal(r3.status, 200, JSON.stringify(r3.body));
    assert.equal(r3.body.pendingTransfer, null, 'limit reached: transfer decided');
    assert.equal(r3.body.holder, null);
    assert.ok(r3.body.race && r3.body.race.open === true, 'fresh Blastr Run after the limit veto');
    assert.notEqual(r3.body.race.id, before.race.id);
    const disk = saved(data);
    assert.equal(disk.history.filter((h) => h.kind === 'dynamo_revision' && h.transferId === id).length, 2);
    const veto = disk.history.find((h) => h.kind === 'dynamo_veto' && h.transferId === id);
    assert.ok(veto, 'dynamo_veto at the limit');
    assert.match(veto.reason, /^needs_revision limit 3\/3/);
    assert.equal(veto.governance.recommendation, 'NEEDS_REVISION');
    assert.equal(mcp.state.calls.length, 3, 'one evaluate_governance call per decision attempt');
    assert.equal((await post('/pulsar/approve/retry', keys.voice, {})).status, 409, 'nothing pending after the limit veto');
  }, { mcpEnv: { DYNAMO_REVISION_LIMIT: '3' } });
});

test('bifrost#230: DYNAMO_REVISION_LIMIT=1 makes NEEDS_REVISION an immediate veto (operator opt-in to option a)', async () => {
  await scenario(async ({ data, mcp, ingest, post }) => {
    mcp.state.mode = 'NEEDS_REVISION';
    const pass = await post('/pulsar/pass', '', { seat: 'forge' }, { 'x-live-ingest': ingest });
    assert.equal(pass.status, 200, JSON.stringify(pass.body));
    assert.equal(pass.body.pendingTransfer, null);
    assert.equal(pass.body.holder, null);
    const veto = saved(data).history.find((h) => h.kind === 'dynamo_veto');
    assert.match(veto.reason, /^needs_revision limit 1\/1/);
  }, { mcpEnv: { DYNAMO_REVISION_LIMIT: '1' } });
});

test('acceptance 2b: mock REJECT on a pass keeps holder null and clears the pending transfer', async () => {
  await scenario(async ({ data, mcp, ingest, post }) => {
    mcp.state.mode = 'REJECT';
    const pass = await post('/pulsar/pass', '', { seat: 'forge' }, { 'x-live-ingest': ingest });
    assert.equal(pass.status, 200, JSON.stringify(pass.body));
    assert.equal(pass.body.holder, null);
    assert.equal(pass.body.pendingTransfer, null);
    assert.ok(saved(data).history.some((h) => h.kind === 'dynamo_veto' && h.by === 'dynamo-mcp'));
  });
});

for (const failure of ['http500', 'malformed', 'unknown', 'hang']) {
  test('acceptance 3: mock ' + failure + ' fails closed (503, pending kept, no holder change, no direct transfer, no dynamo wake), retry succeeds on PASS', async () => {
    await scenario(async ({ data, mcp, sink, keys, ingest, post, get }) => {
      mcp.state.mode = failure;
      const pass = await post('/pulsar/pass', '', { seat: 'forge' }, { 'x-live-ingest': ingest });
      assert.equal(pass.status, 503, JSON.stringify(pass.body));
      assert.equal(pass.body.retry, 'POST /pulsar/approve/retry');
      const view = await get();
      assert.equal(view.holder, null);
      assert.equal(view.pendingTransfer && view.pendingTransfer.to, 'forge');
      assert.equal(view.pendingTransfer.status, 'pending_dynamo');
      let disk = saved(data);
      assert.equal(disk.holder, null);
      assert.ok(disk.history.some((h) => h.kind === 'dynamo_error' && h.transferId === view.pendingTransfer.id), 'dynamo_error noted');
      assert.equal(disk.history.some((h) => h.kind === 'transfer_direct' || h.kind === 'dynamo_approve'), false);
      await sleep(300);
      assertNoDynamoWake(data, sink);

      // Retry auth: unauthenticated 401.
      assert.equal((await post('/pulsar/approve/retry', '', {})).status, 401);
      // Still failing: retry fails closed again and keeps the same pending transfer.
      const again = await post('/pulsar/approve/retry', keys.critic, {});
      assert.equal(again.status, 503, JSON.stringify(again.body));
      assert.equal((await get()).pendingTransfer.id, view.pendingTransfer.id);

      mcp.state.mode = 'PASS';
      const retry = await post('/pulsar/approve/retry', keys.voice, {});
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      assert.equal(retry.body.holder.seat, 'forge');
      assert.equal(retry.body.pendingTransfer, null);
      disk = saved(data);
      const ok = disk.history.find((h) => h.kind === 'dynamo_approve');
      assert.equal(ok.by, 'dynamo-mcp');
      assert.equal(ok.transferId, view.pendingTransfer.id);
      assert.equal((await post('/pulsar/approve/retry', keys.voice, {})).status, 409, 'nothing pending after approval');
      await sleep(300);
      assertNoDynamoWake(data, sink);
    }, failure === 'hang' ? { mcpEnv: { DYNAMO_MCP_TIMEOUT_MS: '500' } } : {});
  });
}

test('acceptance 3b: an invalid DYNAMO_MCP_URL stays dynamo_mcp and fails closed instead of falling back to direct', async () => {
  await scenario(async ({ data, ingest, post, get, base }) => {
    assert.equal(JSON.parse(await (await fetch(base + '/healthz')).text()).pulsar_approver.mode, 'dynamo_mcp');
    const pass = await post('/pulsar/pass', '', { seat: 'forge' }, { 'x-live-ingest': ingest });
    assert.equal(pass.status, 503, JSON.stringify(pass.body));
    const view = await get();
    assert.equal(view.holder, null);
    assert.equal(view.pendingTransfer.to, 'forge');
    assert.equal(saved(data).history.some((h) => h.kind === 'transfer_direct'), false);
  }, { mcpEnv: { DYNAMO_MCP_URL: 'ftp://not-http.example' } });
});

test('acceptance 4: manual POST /pulsar/approve and /pulsar/vote with any seat key (dynamo included) return 410', async () => {
  await scenario(async ({ data, mcp, keys, ingest, post, get }) => {
    mcp.state.mode = 'http500';
    const pass = await post('/pulsar/pass', '', { seat: 'forge' }, { 'x-live-ingest': ingest });
    assert.equal(pass.status, 503);
    assert.equal((await post('/pulsar/approve', '', { approve: true })).status, 401);
    for (const seat of ['dynamo', 'forge', 'critic', 'voice']) {
      for (const route of ['/pulsar/approve', '/pulsar/vote']) {
        const r = await post(route, keys[seat], { approve: true });
        assert.equal(r.status, 410, seat + ' ' + route + ': ' + JSON.stringify(r.body));
        assert.equal(r.body.error, 'manual pulsar approval retired; approvals are programmatic via dynamo-mcp');
      }
    }
    const view = await get();
    assert.equal(view.holder, null, 'manual approve never moves the holder');
    assert.equal(view.pendingTransfer.to, 'forge');
    assert.equal(saved(data).history.some((h) => h.kind === 'dynamo_approve'), false);
  });
});

test('direct fallback (DYNAMO_PULSAR_MODE=direct) applies a pass directly and never calls the MCP', async () => {
  await scenario(async ({ mcp, ingest, post }) => {
    const pass = await post('/pulsar/pass', '', { seat: 'forge' }, { 'x-live-ingest': ingest });
    assert.equal(pass.status, 200, JSON.stringify(pass.body));
    assert.equal(pass.body.holder.seat, 'forge');
    assert.equal(mcp.state.calls.length, 0);
  }, { mcpEnv: { DYNAMO_PULSAR_MODE: 'direct' } });
});
