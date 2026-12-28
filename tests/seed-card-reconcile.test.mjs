// Settled WAVE_SEED issues that closed before startup and left the board must be reconciled against GitHub
// so currentBoardWave advances and the pulsar bridge wakes critic. Zero external network: local GitHub mock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const OLD = '2026-10-23T14:01:43Z';

function liveCard(number, extra = {}) {
  return {
    key: 'acme/app#' + number, repo: 'acme/app', number, kind: 'issue', title: 'card ' + number,
    state: 'live', stage: 'open', labels: ['P1'], owner: 'forge', packet: {}, packet_ok: true,
    missing: [], beats: [], last_beat_t: Date.now(), stall: false, ...extra,
  };
}

const SEED = {
  window: '0 9 * * 1',
  waves: [
    { id: 'W1', rank: 1, title: 're-wear close', cards: [{ key: 'wave:W1', title: 're-wear close', kind: 'wave' }] },
    { id: 'W2', rank: 2, title: 'held earlier', cards: [{ key: 'acme/app#389', repo: 'acme/app', number: 389, kind: 'issue' }] },
    { id: 'W3', rank: 3, title: 'pre-closed', cards: [{ key: 'acme/app#386', repo: 'acme/app', number: 386, kind: 'issue' }] },
    { id: 'W4', rank: 4, title: 'pre-closed too', cards: [{ key: 'acme/app#397', repo: 'acme/app', number: 397, kind: 'issue' }] },
    { id: 'W5', rank: 5, title: 'synthetic', cards: [{ key: 'wave:W5', title: 'synthetic', kind: 'wave' }] },
  ],
};

function writeFixture(data, { closedKeys, cards }) {
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  fs.mkdirSync(path.join(data, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(data, 'bin', 'python3'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(data, 'seed.json'), JSON.stringify(SEED));
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({ updated_ct: new Date().toISOString(), cards }));
  fs.writeFileSync(path.join(data, 'live', 'closed-cards.json'), JSON.stringify({
    states: closedKeys.map(k => [k, { closed: true, t: Date.now() - 86400000, observedAt: Date.now() - 86400000, merged: false }]),
    originals: [],
  }));
  fs.writeFileSync(path.join(data, 'live', 'pulsar.json'), JSON.stringify({
    holder: { seat: 'voice', wave: 'W3', claimedAt: '2026-12-01T00:00:00.000Z', mark: '\u{1F52B}' },
    table: {
      voice: { score: 1, failStreak: 0, lastHeldAt: 1, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
      forge: { score: 1, failStreak: 0, lastHeldAt: null, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
      critic: { score: 1, failStreak: 0, lastHeldAt: null, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false },
    },
    history: [], lastConfer: null,
  }));
}

async function githubMock(states) {
  const requests = [];
  const items = new Map(Object.entries(states));
  const gh = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    requests.push(u.pathname + u.search);
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const m = /^\/repos\/([^/]+\/[^/]+)\/issues(?:\/(\d+))?$/.exec(u.pathname);
    if (!m) return send(404, {});
    const repo = m[1].toLowerCase();
    if (m[2]) {
      const it = items.get(repo + '#' + Number(m[2]));
      if (!it) return send(404, {});
      return send(200, {
        number: Number(m[2]),
        state: it.state,
        closed_at: it.state === 'closed' ? OLD : null,
        updated_at: it.state === 'closed' ? OLD : new Date().toISOString(),
        ...(it.merged ? { pull_request: { merged_at: OLD } } : {}),
      });
    }
    const rows = [...items].filter(([k, v]) => k.startsWith(repo + '#') && v.state === 'open').map(([k, v]) => ({
      number: Number(k.split('#')[1]), state: v.state,
    }));
    return send(200, rows);
  });
  await new Promise(r => gh.listen(0, '127.0.0.1', r));
  return { gh, requests, url: 'http://127.0.0.1:' + gh.address().port, close: () => new Promise(r => gh.close(r)) };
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
      PORT: '0', PATH: path.join(data, 'bin') + path.delimiter + process.env.PATH,
      MESH_DATA_DIR: data, COLLECTOR: 'on', COLLECTOR_REPOS: 'acme/app', SERVER_ROUTING: 'off', LIVE_PUBLIC: '1', INGEST_SECRET: crypto.randomBytes(32).toString('hex'),
      MESH_PASSWORD: 'pw-' + crypto.randomBytes(4).toString('hex'),
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      WAKE_BATCH_S: '0', WAKE_STAGGER_MS: '0', WAKE_COALESCE_MS: '20', WAKE_RETRY_MS: '10', LIVE_TURN_OPEN_MIN: '0', WAKE_DEBOUNCE_S: '0',
      BIFROST_TICK_S: '3600', BIFROST_CARD_SYNC_MS: '250',
      BIFROST_WAVE_SEED: path.join(data, 'seed.json'),
      LIVE_SEAT_IDS: 'blinky,critic,forge,mill,near,nibbler,herald,arch1,voice',
      GITHUB_READ_TOKEN: 'test-read-token',
      ARCH1_LAUNCH_ENABLED: '0',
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
function closedStates(data) {
  try { return JSON.parse(fs.readFileSync(path.join(data, 'live', 'closed-cards.json'), 'utf8')).states || []; } catch { return []; }
}
function closedMap(data) {
  return new Map(closedStates(data));
}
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
function issueHits(requests, number) {
  return requests.filter(p => p === '/repos/acme/app/issues/' + number || p.startsWith('/repos/acme/app/issues/' + number + '?')).length;
}

async function until(fn, message, timeout = 8000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(80);
  }
  assert.fail(message + (last ? '' : ''));
}

test('pre-closed seed issues absent from the board are reconciled, replenish W6, and the bridge wakes critic then the next holder', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-seed-reconcile-'));
  writeFixture(data, {
    closedKeys: ['acme/app#389'],
    cards: [liveCard(1548, { labels: ['P2'] }), liveCard(1549, { labels: ['P2'] })],
  });
  const gh = await githubMock({
    'acme/app#386': { state: 'closed' },
    'acme/app#397': { state: 'closed', merged: true },
    'acme/app#1548': { state: 'open' },
    'acme/app#1549': { state: 'open' },
  });
  const sink = await sinkServer();
  const keys = { critic: 'critic-' + crypto.randomBytes(6).toString('hex'), voice: 'voice-' + crypto.randomBytes(6).toString('hex'), forge: 'forge-' + crypto.randomBytes(6).toString('hex') };
  const srv = start(data, {
    GITHUB_API_URL: gh.url,
    SEAT_KEYS: JSON.stringify(Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, hash(v)]))),
    SEAT_WEBHOOKS: JSON.stringify({ critic: { url: sink.url + '/critic' }, voice: { url: sink.url + '/voice' }, forge: { url: sink.url + '/forge' } }),
    WAKE_KEY_CRITIC: 'kc', WAKE_KEY_VOICE: 'kv', WAKE_KEY_FORGE: 'kf',
  });
  try {
    await srv.ready;
    await until(() => {
      const saved = closedMap(data);
      return saved.get('acme/app#386')?.closed && saved.get('acme/app#397')?.closed;
    }, 'closed seed refs were not persisted\n' + srv.logs());
    assert.equal(closedMap(data).get('acme/app#397').merged, true);
    assert.ok(issueHits(gh.requests, 386) >= 1, 'GitHub should be asked about #386: ' + gh.requests.join(','));
    assert.ok(issueHits(gh.requests, 397) >= 1, 'GitHub should be asked about #397: ' + gh.requests.join(','));

    await until(() => stored(data, 'critic').some(l => l.id === 'pulsar:confer:W3:voice'), 'confer line missing without a pulsar GET\n' + srv.logs() + '\ninbox ' + JSON.stringify(stored(data, 'critic')));
    await until(() => wakeIds(sink.got, 'critic').includes('pulsar:confer:W3:voice'), 'critic webhook missing\n' + JSON.stringify(sink.got));

    const view = await (await fetch(srv.base + '/pulsar')).json();
    assert.equal(view.wave, 'W6', JSON.stringify(view));
    assert.equal(view.awaitingConfer, true, JSON.stringify(view));
    assert.equal(view.holder.wave, 'W3');
    assert.equal(view.holder.seat, 'voice');
    const dyn = JSON.parse(fs.readFileSync(path.join(data, 'live', 'dynamic-waves.json'), 'utf8'));
    const w6 = (dyn.waves || []).find(w => w.id === 'W6');
    assert.ok(w6, JSON.stringify(dyn));
    assert.deepEqual(w6.cards.map(c => c.key).sort(), ['acme/app#1548', 'acme/app#1549']);

    const confer = await fetch(srv.base + '/pulsar/confer', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + keys.critic, 'content-type': 'application/json' },
      body: JSON.stringify({ verdict: 'yes' }),
    });
    const body = await confer.json();
    assert.equal(confer.status, 200, JSON.stringify(body));
    assert.equal(body.holder, null, 'confer opens riddle race (#208): ' + JSON.stringify(body));
    assert.ok(body.race && body.race.open === true && body.race.wave === 'W6', JSON.stringify(body));
    const raceId = 'pulsar:race:W6:critic';
    await until(() => stored(data, 'critic').some(l => l.id === raceId), 'race line missing\n' + JSON.stringify(stored(data, 'critic')));
    await until(() => wakeIds(sink.got, 'critic').includes(raceId), 'race webhook missing\n' + JSON.stringify(sink.got));
  } finally {
    await stop(srv.child);
    await sink.close();
    await gh.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('already-recorded closed seed refs are not re-queried on later ticks', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-seed-recorded-'));
  writeFixture(data, {
    closedKeys: ['acme/app#389', 'acme/app#386', 'acme/app#397'],
    cards: [liveCard(1548)],
  });
  const gh = await githubMock({
    'acme/app#386': { state: 'closed' },
    'acme/app#397': { state: 'closed' },
    'acme/app#1548': { state: 'open' },
  });
  const srv = start(data, { GITHUB_API_URL: gh.url });
  try {
    await srv.ready;
    await sleep(1200);
    assert.equal(issueHits(gh.requests, 386), 0, gh.requests.join(','));
    assert.equal(issueHits(gh.requests, 397), 0, gh.requests.join(','));
    assert.equal(issueHits(gh.requests, 389), 0, gh.requests.join(','));
  } finally {
    await stop(srv.child);
    await gh.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('open seed refs absent from the board stay unsettled and keep their wave active', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-seed-open-'));
  writeFixture(data, {
    closedKeys: ['acme/app#389'],
    cards: [liveCard(1548)],
  });
  const gh = await githubMock({
    'acme/app#386': { state: 'open' },
    'acme/app#397': { state: 'closed' },
    'acme/app#1548': { state: 'open' },
  });
  const srv = start(data, { GITHUB_API_URL: gh.url, BIFROST_TICK_S: '3600' });
  try {
    await srv.ready;
    await until(() => issueHits(gh.requests, 386) >= 1, 'open seed ref was never queried\n' + gh.requests.join(',') + '\n' + srv.logs());
    await sleep(700);
    const saved = closedMap(data);
    assert.notEqual(saved.get('acme/app#386')?.closed, true, JSON.stringify([...saved]));
    const view = await (await fetch(srv.base + '/pulsar')).json();
    assert.equal(view.wave, 'W3', JSON.stringify(view));
    assert.equal(view.awaitingConfer, false, JSON.stringify(view));
    assert.equal(stored(data, 'critic').some(l => String(l.id || '').startsWith('pulsar:confer:')), false);
  } finally {
    await stop(srv.child);
    await gh.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
