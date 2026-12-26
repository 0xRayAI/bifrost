// #1496: closed GitHub items must not remain live, including server-held packet cards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listenPort } from './free-port.mjs';

const APP = process.env.MESH_APP_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHRONO = 'htafolla/chrono-warp-drive';
const GHOSTS = [28, 32, 34, 65, 68, 69];
const OLD = '2026-11-17T15:23:27Z';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function card(repo, number, extra = {}) {
  return {
    key: repo.toLowerCase() + '#' + number, repo, number, kind: 'issue', title: 'card ' + number,
    url: '', owner: 'forge', state: 'live', stage: 'open', packet: {}, packet_ok: true,
    missing: [], beats: [], last_beat_t: Date.now(), stall: false, ...extra,
  };
}
const packet = (repo, number) => card(repo, number, { born: 'packet', kind: 'packet', title: '' });

async function fixture(t, initial, { github = true, interval = 300 } = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-ghost-1496-'));
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  fs.mkdirSync(path.join(data, 'feed'), { recursive: true });
  fs.mkdirSync(path.join(data, 'bin'), { recursive: true });
  // The server owns this test; do not start the separate Python collector.
  fs.writeFileSync(path.join(data, 'bin', 'python3'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({ updated_ct: new Date().toISOString(), cards: initial }));
  const items = new Map();
  const requests = [];
  const set = (repo, number, state, extra = {}) => items.set(repo.toLowerCase() + '#' + number, {
    number, state, closed_at: state === 'closed' ? OLD : null,
    updated_at: state === 'closed' ? OLD : new Date().toISOString(), ...extra,
  });
  const gh = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    requests.push({ path: u.pathname, auth: !!req.headers.authorization });
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const m = /^\/repos\/([^/]+\/[^/]+)\/issues(?:\/(\d+))?$/.exec(u.pathname);
    if (!m) return send(404, {});
    const repo = m[1].toLowerCase();
    if (repo === CHRONO && req.headers.authorization) return send(404, { message: 'Not Found' });
    if (m[2]) {
      const it = items.get(repo + '#' + Number(m[2]));
      if (!it) return send(404, {});
      if (it.fail) return send(it.fail, {});
      return send(200, it);
    }
    const rows = [...items].filter(([k, v]) => k.startsWith(repo + '#') && v.state === 'open').map(([, v]) => v);
    if ([...items].some(([k, v]) => k.startsWith(repo + '#') && v.listFail)) return send(500, {});
    return send(200, rows);
  });
  await new Promise(r => gh.listen(0, '127.0.0.1', r));
  const forgeKey = 'forge-' + crypto.randomBytes(8).toString('hex');
  const ingest = crypto.randomBytes(32).toString('hex');
  let child = null, base = '', logs = '';

  async function start() {
    const env = {
      PORT: '0', PATH: path.join(data, 'bin') + path.delimiter + process.env.PATH,
      COLLECTOR: 'on', COLLECTOR_REPOS: 'acme/app', SERVER_ROUTING: 'off', MESH_DATA_DIR: data,
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'), INGEST_SECRET: ingest,
      MESH_PASSWORD: 'pw-' + crypto.randomBytes(8).toString('hex'),
      SEAT_KEYS: JSON.stringify({ forge: crypto.createHash('sha256').update(forgeKey).digest('hex') }),
      ARCH1_LAUNCH_ENABLED: '0', BIFROST_CARD_SYNC_MS: String(interval),
      GITHUB_API_URL: 'http://127.0.0.1:' + gh.address().port,
    };
    if (github) env.GITHUB_READ_TOKEN = 'test-read-token';
    child = spawn(process.execPath, [path.join(APP, 'server.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', d => { logs += d; });
    child.stderr.on('data', d => { logs += d; });
    base = 'http://127.0.0.1:' + await listenPort(child);
  }
  async function stop() {
    if (!child) return;
    const c = child; child = null;
    if (c.exitCode != null || c.signalCode) return;
    const done = new Promise(r => c.once('exit', r));
    c.kill();
    await done;
  }
  t.after(async () => {
    await stop();
    gh.closeAllConnections?.();
    await new Promise(r => gh.close(r));
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const cards = async () => {
    const r = await fetch(base + '/cards?seat=forge', { headers: { Authorization: 'Bearer ' + forgeKey } });
    return (await r.json()).cards || [];
  };
  const find = async (repo, number) => (await cards()).find(c => String(c.key).toLowerCase() === repo.toLowerCase() + '#' + number);
  const live = c => !!c && c.state !== 'closed';
  async function until(fn, message, timeout = 6000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await fn()) return;
      await sleep(100);
    }
    assert.fail(message + '\ncards: ' + JSON.stringify((await cards()).map(c => [c.key, c.state])) + '\n' + logs.slice(-2000));
  }
  let lineId = 0;
  async function post(repo, number) {
    const id = 'packet-' + (++lineId) + '-' + crypto.randomBytes(3).toString('hex');
    const r = await fetch(base + '/inbox', {
      method: 'POST', headers: { 'X-Live-Ingest': ingest, 'Content-Type': 'application/json' },
      body: JSON.stringify({ lines: [{
        id, t_ct: new Date().toISOString(), seat: 'forge', type: 'packet', repo, number,
        title: 'packet ' + number, url: 'https://github.com/' + repo + '/issues/' + number, reason: 'packet post',
      }] }),
    });
    assert.equal(r.status, 200, await r.text());
  }
  function feed(events, board) {
    const file = path.join(data, 'feed', 'github-events.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify({ generated_at: new Date().toISOString(), events, ...(board ? { board: { cards: board } } : {}) }));
    fs.renameSync(file + '.tmp', file);
  }
  const stored = () => JSON.parse(fs.readFileSync(path.join(data, 'live', 'cards.json'), 'utf8')).cards;
  return { set, start, stop, cards, find, live, until, post, feed, stored, requests, data, base: () => base, forgeKey };
}

test('startup clears the six persisted chrono-warp-drive ghosts and preserves open or unreadable cards', async t => {
  const initial = [
    ...GHOSTS.map(n => packet(CHRONO, n)),
    packet(CHRONO, 70),
    card('acme/app', 1), card('acme/app', 2, { kind: 'pr', state: 'parked' }),
    card('acme/app', 3), card('acme/app', 4, { state: 'held' }),
    card('acme/app', 5),
    card('acme/app', 6, { pinned: true }),
    card('acme/broken', 1),
    { key: 'packet:holding', born: 'packet', kind: 'packet', repo: '', number: 0, state: 'live', stage: 'open', title: 'holding', beats: [], last_beat_t: Date.now() },
  ];
  const f = await fixture(t, initial);
  for (const n of GHOSTS) f.set(CHRONO, n, 'closed', { pull_request: { merged_at: OLD } });
  f.set(CHRONO, 70, 'open');
  f.set('acme/app', 1, 'closed');
  f.set('acme/app', 2, 'closed', { closed_at: new Date().toISOString() });
  f.set('acme/app', 3, 'open');
  f.set('acme/app', 4, 'closed');
  f.set('acme/app', 5, 'closed', { fail: 500 });
  f.set('acme/app', 6, 'closed');
  f.set('acme/broken', 1, 'closed', { fail: 503 });
  await f.start();

  await f.until(async () => {
    const rows = await f.cards();
    return GHOSTS.every(n => !rows.some(c => c.key === CHRONO + '#' + n && c.state !== 'closed'))
      && !f.live(rows.find(c => c.key === 'acme/app#1'))
      && !f.live(rows.find(c => c.key === 'acme/app#2'))
      && !f.live(rows.find(c => c.key === 'acme/app#4'));
  }, 'persisted closed cards should be reconciled');

  assert.equal((await f.find(CHRONO, 70)).state, 'live');
  assert.equal((await f.find('acme/app', 3)).state, 'live');
  assert.equal((await f.find('acme/app', 5)).state, 'live');
  assert.equal((await f.find('acme/app', 6)).state, 'live');
  assert.equal((await f.find('acme/broken', 1)).state, 'live');
  assert.equal((await f.cards()).find(c => c.key === 'packet:holding').state, 'live');
  assert.equal((await f.find('acme/app', 2)).stage, 'done');
  assert.equal(f.stored().some(c => c.repo === CHRONO && GHOSTS.includes(c.number) && c.state !== 'closed'), false);

  const archiveRows = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.jsonl')) {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          try { archiveRows.push(JSON.parse(line)); } catch { /* empty line */ }
        }
      }
    }
  };
  walk(f.data);
  const archived = archiveRows.find(c => c && String(c.key || '').toLowerCase() === CHRONO + '#28' && c.state === 'closed');
  assert.ok(archived, 'the closed ghost should remain in history');
  assert.equal(archived.verb, 'merged');

  // A stale collector board cannot bring the ghosts back, and neither can a new packet or a restart.
  f.feed([], initial);
  await sleep(2300);
  await f.post(CHRONO, 28);
  await f.stop();
  await f.start();
  await sleep(400);
  for (const n of GHOSTS) assert.equal(f.live(await f.find(CHRONO, n)), false, 'ghost #' + n);
  assert.equal((await f.find(CHRONO, 70)).state, 'live');
});

test('new packets and later closures are checked directly, and a reopened issue returns', async t => {
  const f = await fixture(t, []);
  f.set(CHRONO, 80, 'closed');
  f.set('acme/app', 10, 'open');
  f.set('acme/app', 11, 'open');
  await f.start();

  await f.post(CHRONO, 80);
  await f.post('acme/app', 10);
  await f.post('acme/app', 11);
  await f.until(async () => !f.live(await f.find(CHRONO, 80)), 'a packet for an already closed item must not stay live');
  assert.equal((await f.find('acme/app', 10)).state, 'live');

  f.set('acme/app', 10, 'closed', { closed_at: new Date().toISOString() });
  await f.until(async () => !f.live(await f.find('acme/app', 10)), 'periodic reconciliation should close the item');

  f.set('acme/app', 10, 'open');
  await f.until(async () => f.live(await f.find('acme/app', 10)), 'a reopened item should return to the board');
  assert.equal((await f.find('acme/app', 11)).state, 'live');
});

test('feed closures close reloaded cards even when the collector board is unchanged', async t => {
  const initial = [
    packet('acme/app', 20),
    card('acme/app', 21),
    card('acme/app', 22),
    card('acme/app', 23),
  ];
  const f = await fixture(t, initial, { github: false });
  await f.start();
  const now = Date.now();
  const at = delta => new Date(now + delta).toISOString();
  const ev = (number, kind, delta, extra = {}) => ({
    id: 'acme/app#' + number + ':' + kind + ':' + delta, t_ct: at(delta), kind,
    repo: 'acme/app', number, from: 'forge', to: 'GitHub', label: kind, ...extra,
  });
  const events = [
    ev(20, 'merged', -3000),
    ev(21, 'issue_open', -10000, { pr_state: 'closed', closed_at: at(-2000) }),
    ev(22, 'issue_close', -3000),
    ev(22, 'issue_reopen', -1000),
    ev(23, 'issue_open', -10000, { pr_state: 'open' }),
  ];
  f.feed(events, initial);
  await f.until(async () => !f.live(await f.find('acme/app', 20)) && !f.live(await f.find('acme/app', 21)),
    'feed closure should update the reloaded board');
  assert.equal((await f.find('acme/app', 22)).state, 'live');
  assert.equal((await f.find('acme/app', 23)).state, 'live');

  await f.post('acme/app', 20);
  assert.equal(f.live(await f.find('acme/app', 20)), false);

  // Same collector board, new closure event.
  f.feed([...events, ev(23, 'issue_close', 0)], initial);
  await f.until(async () => !f.live(await f.find('acme/app', 23)), 'a closure event alone should update the board');
});
