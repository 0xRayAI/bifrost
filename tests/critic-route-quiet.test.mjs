// Critic review cards must not be rerouted to forge while critic is only quiet
// (no board activity for WINDOW_MIN) and its webhook is healthy. Live burst-live
// wrote route:0xrayai/bifrost#210 and #213 to forge at 2026-12-28 07:27 CT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listenPort } from './free-port.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function reviewCard(number) {
  return {
    key: '0xrayai/bifrost#' + number, repo: '0xRayAI/bifrost', number, kind: 'pr',
    title: 'review card ' + number, url: 'https://github.com/0xRayAI/bifrost/pull/' + number,
    owner: 'forge', state: 'live', stage: 'review',
    packet: { 'next owner': 'critic' }, packet_ok: true, missing: [], beats: [],
    nudge_to: 'critic', nudge_via: 'new head', head: 'abc1234',
    last_beat_t: Date.now(), stall: false,
  };
}

async function boot(t, { criticActivityAgoMin, criticOffline }) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'critic-route-'));
  fs.mkdirSync(path.join(data, 'live'), { recursive: true });
  fs.writeFileSync(path.join(data, 'live', 'cards.json'), JSON.stringify({
    updated_ct: new Date().toISOString(), cards: [reviewCard(210), reviewCard(213)],
  }));
  if (criticActivityAgoMin != null) {
    const at = new Date(Date.now() - criticActivityAgoMin * 60000).toISOString();
    fs.writeFileSync(path.join(data, 'live', 'activity.jsonl'), JSON.stringify({
      id: 'seed.1', seq: 1, seat: 'critic', t_ct: at, kind: 'turn', action: 'end',
    }) + '\n' + (criticOffline ? JSON.stringify({
      id: 'seed.2', seq: 2, seat: 'critic', t_ct: new Date(Date.now() - 60000).toISOString(), kind: 'turn', action: 'offline',
    }) + '\n' : ''));
  }
  const keys = {};
  const plain = {};
  for (const seat of ['forge', 'critic']) {
    plain[seat] = seat + '-' + crypto.randomBytes(8).toString('hex');
    keys[seat] = crypto.createHash('sha256').update(plain[seat]).digest('hex');
  }
  const env = {
    PORT: '0', PATH: process.env.PATH, COLLECTOR: 'off', SERVER_ROUTING: 'off',
    MESH_DATA_DIR: data, LIVE_PUBLIC: '1',
    SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
    INGEST_SECRET: crypto.randomBytes(32).toString('hex'),
    SEAT_KEYS: JSON.stringify(keys), ARCH1_LAUNCH_ENABLED: '0',
    BIFROST_TICK_S: '1',
  };
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', d => { logs += d; });
  child.stderr.on('data', d => { logs += d; });
  const base = 'http://127.0.0.1:' + await listenPort(child);
  t.after(async () => {
    if (child.exitCode == null && !child.signalCode) {
      const done = new Promise(r => child.once('exit', r));
      child.kill();
      await done;
    }
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const inbox = async seat => {
    const r = await fetch(base + '/inbox/' + seat, { headers: { Authorization: 'Bearer ' + plain[seat] } });
    const body = await r.json();
    return body.lines || [];
  };
  const cards = async () => {
    const r = await fetch(base + '/cards?seat=forge', { headers: { Authorization: 'Bearer ' + plain.forge } });
    return (await r.json()).cards || [];
  };
  return { base, plain, inbox, cards, logs: () => logs, data };
}

test('a quiet critic with a healthy webhook keeps its review cards (no critic -> forge route)', async t => {
  const b = await boot(t, { criticActivityAgoMin: 20 });
  await sleep(4500);
  const forgeLines = await b.inbox('forge');
  const routed = forgeLines.filter(l => String(l.id || '').startsWith('route:'));
  const cards = (await b.cards()).filter(c => /bifrost#(210|213)$/.test(String(c.key)));
  assert.equal(routed.length, 0, 'quiet critic review cards were routed to forge: ' + JSON.stringify(routed) + '\n' + b.logs().slice(-1500));
  assert.doesNotMatch(b.logs(), /wake: route critic -> forge/);
  for (const c of cards) assert.equal(c.owner, 'forge', 'owner unchanged');
});

test('a critic that marked itself offline still reroutes its review cards', async t => {
  const b = await boot(t, { criticActivityAgoMin: 20, criticOffline: true });
  await sleep(4500);
  const routed = (await b.inbox('forge')).filter(l => String(l.id || '').startsWith('route:'));
  assert.equal(routed.length, 2, 'offline critic should still reroute\n' + b.logs().slice(-1500));
  assert.match(b.logs(), /wake: route critic -> forge/);
});
