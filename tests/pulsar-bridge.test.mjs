// Pulsar-webhook bridge: awaitingConfer and holder rotation land on the board inbox, SEAT_WEBHOOKS, and line nudges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

// Local mock of the external Dynamo MCP (POST /call_connected_tool, evaluate_governance). Never calls hammer.rippel.ai.
async function mockDynamoMcp(recommendation = 'PASS') {
  const calls = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      calls.push({ path: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, tool: 'evaluate_governance', result: { recommendation, governanceIsotopeId: 'blurrn-core-test', confidence: 0.9, resonanceScore: 0.8 } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { calls, url: 'http://127.0.0.1:' + srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lineRank, nudgeTargets } from '../inbox-queue.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const hash = s => crypto.createHash('sha256').update(s).digest('hex');

function waveCard(number, state = 'live') {
  return { key: 'acme/app#' + number, repo: 'acme/app', number, kind: 'issue', title: 'card ' + number, state, stage: state === 'closed' ? 'done' : 'open' };
}

// W2 held by voice. closed=false: W2 card open (active). closed=true: W2 card closed and gone, board wave W3 (awaiting confer).
function fixture(data, { closed, holder = { seat: 'voice', wave: 'W2' } }) {
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  const seedFile = path.join(data, 'seed.json');
  fs.writeFileSync(seedFile, JSON.stringify({
    window: '0 9 * * 1',
    waves: [
      { id: 'W2', rank: 2, title: 'held', cards: [{ key: 'acme/app#389', repo: 'acme/app', number: 389, kind: 'issue' }] },
      { id: 'W3', rank: 3, title: 'next', cards: [{ key: 'acme/app#500', repo: 'acme/app', number: 500, kind: 'issue' }] },
    ],
  }));
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({ updated_ct: new Date().toISOString(), cards: closed ? [waveCard(500)] : [waveCard(389), waveCard(500)] }));
  if (closed) fs.writeFileSync(path.join(data, 'live', 'closed-cards.json'), JSON.stringify({ states: [['acme/app#389', { closed: true, t: Date.now() - 60000, observedAt: Date.now(), merged: false }]], originals: [] }));
  if (holder) {
    fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
      holder: { ...holder, claimedAt: '2026-12-01T00:00:00.000Z', mark: '\u{1F52B}' },
      table: {
        voice: { score: 1, failStreak: 0, lastHeldAt: 1, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
        forge: { score: 1, failStreak: 0, lastHeldAt: null, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
        critic: { score: 1, failStreak: 0, lastHeldAt: null, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
      },
      history: [], lastConfer: null,
    }));
  }
  return seedFile;
}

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

function start(data, extra) {
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    env: {
      PORT: '0', PATH: process.env.PATH, MESH_DATA_DIR: data, COLLECTOR: 'off', LIVE_PUBLIC: '1',
      MESH_PASSWORD: 'pw-' + crypto.randomBytes(4).toString('hex'),
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      WAKE_BATCH_S: '0', WAKE_STAGGER_MS: '0', WAKE_COALESCE_MS: '20', WAKE_RETRY_MS: '10', LIVE_TURN_OPEN_MIN: '0', WAKE_DEBOUNCE_S: '0',
      BIFROST_TICK_S: '3600',
      LIVE_SEAT_IDS: 'blinky,critic,forge,mill,near,nibbler,herald,arch1,voice',
      ...extra,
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
function acked(data, seat) {
  try { const o = JSON.parse(fs.readFileSync(path.join(data, 'live', 'acks.json'), 'utf8')); return new Set(o[seat] || []); } catch { return new Set(); }
}
const pulsarRows = (rows, prefix) => rows.filter(l => String(l.id || '').startsWith(prefix));
// One entry per delivered webhook POST that names the line (a POST lists the id in both ids and lines).
function wakeIds(got, seat) {
  const ids = [];
  for (const g of got) {
    if (g.path !== '/' + seat) continue;
    const named = new Set();
    for (const l of Array.isArray(g.body.lines) ? g.body.lines : []) if (l && l.id) named.add(String(l.id));
    for (const id of Array.isArray(g.body.ids) ? g.body.ids : []) named.add(String(id));
    if (g.body.inbox_id) named.add(String(g.body.inbox_id));
    ids.push(...named);
  }
  return ids;
}

async function scenario({ closed, holder, webhooks = true, extra = {} }, fn) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-pulsar-bridge-'));
  const seedFile = fixture(data, { closed, holder });
  const sink = await sinkServer();
  const mcp = await mockDynamoMcp('PASS');
  const keys = { critic: 'critic-' + crypto.randomBytes(6).toString('hex'), voice: 'voice-' + crypto.randomBytes(6).toString('hex'), forge: 'forge-' + crypto.randomBytes(6).toString('hex'), dynamo: 'dynamo-' + crypto.randomBytes(6).toString('hex') };
  const ingest = crypto.randomBytes(32).toString('hex');
  const hooks = webhooks ? { critic: { url: sink.url + '/critic' }, voice: { url: sink.url + '/voice' }, forge: { url: sink.url + '/forge' }, dynamo: { url: sink.url + '/dynamo' } } : { forge: { url: sink.url + '/forge' }, dynamo: { url: sink.url + '/dynamo' } };
  const srv = start(data, {
    INGEST_SECRET: ingest, BIFROST_WAVE_SEED: seedFile,
    SEAT_KEYS: JSON.stringify(Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, hash(v)]))),
    SEAT_WEBHOOKS: JSON.stringify(hooks),
    WAKE_KEY_CRITIC: 'kc', WAKE_KEY_VOICE: 'kv', WAKE_KEY_FORGE: 'kf', WAKE_KEY_DYNAMO: 'kd',
    DYNAMO_MCP_URL: mcp.url,
    ...extra,
  });
  try {
    await srv.ready;
    await fn({ srv, data, sink, keys, ingest, mcp });
  } finally {
    await stop(srv.child);
    await sink.close();
    await mcp.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

const pulsar = async (srv) => (await fetch(srv.base + '/pulsar')).json();
async function confer(srv, key, verdict) {
  const res = await fetch(srv.base + '/pulsar/confer', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ verdict }) });
  return { status: res.status, body: await res.json() };
}
async function openInbox(srv, seat, key) {
  const res = await fetch(srv.base + '/inbox/' + seat, { headers: { authorization: 'Bearer ' + key } });
  assert.equal(res.status, 200);
  return (await res.json()).lines;
}

test('pulsar lines rank with real work and stay nudge targets when the seat is over WIP', () => {
  const line = { id: 'pulsar:confer:W2:voice', type: 'pulsar', kind: 'confer', title: 'pulsar confer W2 (voice)', reason: 'x' };
  assert.equal(lineRank(line), 1);
  const busy = [line];
  for (let i = 0; i < 12; i++) busy.push({ id: 'r' + i, type: 'packet', kind: 'ready', repo: 'acme/app', number: i + 1, t_ct: new Date(i * 1000).toISOString() });
  assert.equal(nudgeTargets(busy, {}).some(l => l.id === line.id), true);
});

test('awaitingConfer enqueues one pulsar:confer line to critic and wakes once; repeats do not duplicate', async () => {
  await scenario({ closed: true }, async ({ srv, data, sink, keys }) => {
    const view = await pulsar(srv);
    assert.equal(view.awaitingConfer, true, JSON.stringify(view) + srv.logs());
    for (let i = 0; i < 4; i++) await pulsar(srv);
    await sleep(400);
    const rows = pulsarRows(stored(data, 'critic'), 'pulsar:confer:');
    assert.equal(rows.length, 1, JSON.stringify(stored(data, 'critic')));
    assert.equal(rows[0].id, 'pulsar:confer:W2:voice');
    assert.match(rows[0].reason, /grok-bot pulsar confer/);
    assert.match(rows[0].reason, /W2/);
    assert.match(rows[0].reason, /voice/);
    const open = await openInbox(srv, 'critic', keys.critic);
    assert.equal(open.some(l => l.id === 'pulsar:confer:W2:voice'), true);
    const wakes = wakeIds(sink.got, 'critic').filter(id => id === 'pulsar:confer:W2:voice');
    assert.equal(wakes.length, 1, JSON.stringify(sink.got));
    assert.equal(pulsarRows(stored(data, 'critic'), 'pulsar:lead:').length, 0);
  });
});

test('an active hold (awaitingConfer false) writes no confer line', async () => {
  await scenario({ closed: false }, async ({ srv, data }) => {
    const view = await pulsar(srv);
    assert.equal(view.awaitingConfer, false);
    assert.equal(view.active, true);
    await sleep(300);
    assert.equal(pulsarRows(stored(data, 'critic'), 'pulsar:confer:').length, 0);
  });
});

for (const verdict of ['yes', 'no']) {
  test('POST /pulsar/confer ' + verdict + ' acks the confer line and opens one pulsar:race line + wake (#208)', async () => {
    await scenario({ closed: true }, async ({ srv, data, sink, keys }) => {
      await pulsar(srv);
      await sleep(300);
      assert.equal(pulsarRows(stored(data, 'critic'), 'pulsar:confer:').length, 1);
      const out = await confer(srv, keys.critic, verdict);
      assert.equal(out.status, 200, JSON.stringify(out.body) + srv.logs());
      assert.equal(out.body.holder, null, 'confer opens a riddle race instead of auto-picking');
      assert.ok(out.body.race && out.body.race.open === true && out.body.race.wave === 'W3');
      await pulsar(srv);
      await sleep(400);
      assert.equal(acked(data, 'critic').has('pulsar:confer:W2:voice'), true, 'stale confer line acked');
      const openCritic = await openInbox(srv, 'critic', keys.critic);
      assert.equal(openCritic.some(l => l.id === 'pulsar:confer:W2:voice'), false);
      const raceId = 'pulsar:race:W3:critic';
      const races = pulsarRows(stored(data, 'critic'), 'pulsar:race:');
      assert.equal(races.length, 1, JSON.stringify(stored(data, 'critic')));
      assert.equal(races[0].id, raceId);
      assert.equal(wakeIds(sink.got, 'critic').filter(id => id === raceId).length, 1, JSON.stringify(sink.got));
      // critic re-claiming later is refused by the pulsar itself; nothing new is written
      assert.equal(pulsarRows(stored(data, 'critic'), 'pulsar:confer:').length, 1);
    });
  });
}

test('POST /pulsar/pass gives the new holder one pulsar:lead line and wakes once', async () => {
  await scenario({ closed: false, holder: null }, async ({ srv, data, sink, ingest, keys }) => {
    const dynamoKey = keys.dynamo;
    const res = await fetch(srv.base + '/pulsar/pass', { method: 'POST', headers: { 'x-live-ingest': ingest, 'content-type': 'application/json' }, body: JSON.stringify({ seat: 'forge' }) });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body) + srv.logs());
    // Programmatic: the pass is decided by the external Dynamo MCP (mock PASS) inside the same request.
    assert.equal(body.holder && body.holder.seat, 'forge', 'pass approved by dynamo-mcp');
    assert.equal(body.pendingTransfer, null);
    const voted = body;
    const wave = voted.holder.wave;
    await pulsar(srv);
    await pulsar(srv);
    await sleep(400);
    const leadId = 'pulsar:lead:' + wave + ':forge';
    const leads = pulsarRows(stored(data, 'forge'), 'pulsar:lead:');
    assert.equal(leads.length, 1, JSON.stringify(stored(data, 'forge')));
    assert.equal(leads[0].id, leadId);
    assert.equal(wakeIds(sink.got, 'forge').filter(id => id === leadId).length, 1, JSON.stringify(sink.got));
  });
});

test('no SEAT_WEBHOOKS entry for critic or the holder: lines are still written and nothing crashes', async () => {
  await scenario({ closed: true, webhooks: false }, async ({ srv, data, keys }) => {
    const view = await pulsar(srv);
    assert.equal(view.awaitingConfer, true);
    await sleep(200);
    assert.equal(pulsarRows(stored(data, 'critic'), 'pulsar:confer:').length, 1);
    const out = await confer(srv, keys.critic, 'yes');
    assert.equal(out.status, 200, JSON.stringify(out.body));
    await sleep(200);
    assert.equal(acked(data, 'critic').has('pulsar:confer:W2:voice'), true);
    assert.equal(out.body.holder, null);
    assert.equal(pulsarRows(stored(data, 'critic'), 'pulsar:race:').length, 1);
    assert.equal((await fetch(srv.base + '/healthz')).ok, true);
  });
});

test('evalNudges treats an unacked pulsar line as an open line (L1 stall nudge) and stops once resolved', async () => {
  await scenario({ closed: true, extra: { NUDGE_LINE_S: '1', BIFROST_TICK_S: '1' } }, async ({ srv, data, keys }) => {
    await pulsar(srv);
    const nudgesFile = path.join(data, 'live', 'nudges.jsonl');
    const lineNudges = () => { try { return fs.readFileSync(nudgesFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(n => n.kind === 'line' && String(n.line_key || '').includes('pulsar:')); } catch { return []; } };
    let seen = [];
    for (let i = 0; i < 80 && !seen.length; i++) { await sleep(250); seen = lineNudges(); }
    assert.ok(seen.length >= 1, 'expected a line nudge for the open pulsar confer line\n' + srv.logs());
    assert.equal(seen[0].line_key, 'nudge:line:critic:pulsar:confer:W2:voice');
    assert.equal(seen[0].seat, 'critic');
    const out = await confer(srv, keys.critic, 'yes');
    assert.equal(out.status, 200);
    await sleep(1500);
    const after = lineNudges().filter(n => n.line_key === 'nudge:line:critic:pulsar:confer:W2:voice');
    assert.ok(after.every(n => n.closed_at), JSON.stringify(after));
    const levels = after.map(n => n.level);
    await sleep(2500);
    const later = lineNudges().filter(n => n.line_key === 'nudge:line:critic:pulsar:confer:W2:voice');
    assert.equal(later.length, levels.length, 'no further nudges after the confer line is resolved');
  });
});
