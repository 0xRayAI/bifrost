// Critic Strict FIX (review 6530820137) on bifrost#210:
// #1 no Dynamo approver configured -> transfers apply directly and /healthz + GET /pulsar say so (no stall).
// #2 a pending transfer from a closed wave expires so the next wave gets its Blastr Run; a late vote cannot crown it.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

// Local mock Dynamo MCP that is unavailable (HTTP 500): programmatic governance fails closed and the transfer stays pending.
async function failingMcp() {
  const srv = http.createServer((req, res) => { req.on('data', () => {}); req.on('end', () => { res.writeHead(500); res.end('boom'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: 'http://127.0.0.1:' + srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}
import { fileURLToPath } from 'node:url';
import { emptyPulsar, normalizePulsar, openRiddleRace, claimPulsar, passPulsar, approvePulsarTransfer, viewPulsar } from '../pulsar.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const row = () => ({ score: 1, failStreak: 0, lastHeldAt: 1, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false });
const table = () => ({ forge: row(), critic: row(), voice: row() });

test('no approver: a correct Blastr Run solve and a pass flip the holder directly with a transfer_direct receipt', () => {
  const base = normalizePulsar({ ...emptyPulsar(), table: table() });
  const opened = openRiddleRace(base, { currentWave: 'W15', now: 1000, riddle: { prompt: 'p', answer: '42' } });
  const won = claimPulsar(opened.state, { seat: 'forge', answer: '42', now: 1001, currentWave: 'W15', approver: false });
  assert.equal(won.ok, true);
  assert.equal(won.direct, true);
  assert.equal(won.state.pendingTransfer, null);
  assert.equal(won.state.holder.seat, 'forge');
  assert.equal(won.state.holder.wave, 'W15');
  assert.ok(won.state.history.some((h) => h.kind === 'transfer_direct' && h.seat === 'forge' && h.reason === 'no dynamo approver configured'));
  const passed = passPulsar(base, { seat: 'voice', wave: 'W15', now: 2000, by: 'owner', approver: false });
  assert.equal(passed.ok, true);
  assert.equal(passed.state.pendingTransfer, null);
  assert.equal(passed.state.holder.seat, 'voice');
  // Default (approver configured) still parks the transfer for Dynamo.
  const parked = passPulsar(base, { seat: 'voice', wave: 'W15', now: 2000, by: 'owner' });
  assert.equal(parked.state.holder, null);
  assert.equal(parked.state.pendingTransfer.status, 'pending_dynamo');
});

test('a W15 pending transfer expires when W16 opens: history records it, W16 gets a Blastr Run, a late vote is refused', () => {
  const base = normalizePulsar({ ...emptyPulsar(), table: table() });
  const opened = openRiddleRace(base, { currentWave: 'W15', now: 1000, riddle: { prompt: 'p', answer: '42' } });
  const won = claimPulsar(opened.state, { seat: 'forge', answer: '42', now: 1001, currentWave: 'W15' });
  assert.equal(won.state.pendingTransfer.wave, 'W15');
  const xfer = won.state.pendingTransfer.id;
  // Same wave: still blocked on Dynamo.
  const same = openRiddleRace(won.state, { currentWave: 'W15', now: 1002 });
  assert.equal(same.changed, false);
  assert.ok(same.state.pendingTransfer);
  // W15 closed, W16 open: the stale transfer expires and W16 gets its own race.
  const next = openRiddleRace(won.state, { currentWave: 'W16', now: 2000, riddle: { prompt: 'q', answer: '7' } });
  assert.equal(next.changed, true);
  assert.equal(next.state.pendingTransfer, null);
  assert.equal(next.state.holder, null);
  assert.ok(next.state.race && next.state.race.wave === 'W16' && !next.state.race.winner);
  const exp = next.state.history.find((h) => h.kind === 'transfer_expired');
  assert.ok(exp, 'expiry recorded in history');
  assert.equal(exp.transferId, xfer);
  assert.equal(exp.wave, 'W15');
  assert.equal(exp.nextWave, 'W16');
  const late = approvePulsarTransfer(next.state, { approve: true, transferId: xfer, now: 2001, currentWave: 'W16' });
  assert.equal(late.ok, false);
  assert.equal(late.status, 409);
  assert.equal(late.state.holder, null);
  // A late approve on the un-ticked state also refuses instead of crowning the stale wave.
  const lateRaw = approvePulsarTransfer(won.state, { approve: true, transferId: xfer, now: 2001, currentWave: 'W16' });
  assert.equal(lateRaw.ok, false);
  assert.equal(lateRaw.status, 409);
  assert.match(lateRaw.error, /expired/);
  assert.equal(lateRaw.state.holder, null);
  const view = viewPulsar(lateRaw.state, { now: 2002, currentWave: 'W16' });
  assert.equal(view.awaitingConfer, false);
  assert.equal(view.pendingTransfer, null);
  // Claim and pass also clear a stale pending before acting.
  const passed = passPulsar(won.state, { seat: 'voice', wave: 'W16', now: 2003, by: 'owner' });
  assert.equal(passed.ok, true);
  assert.equal(passed.state.pendingTransfer.wave, 'W16');
});

function startServer(dataDir, env) {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1', MESH_DATA_DIR: dataDir, COLLECTOR: 'off', LIVE_PUBLIC: '1',
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'), MESH_PASSWORD: 'pw-' + crypto.randomBytes(4).toString('hex'), ...env },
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
  if (child.exitCode !== null) return;
  const done = new Promise((r) => child.once('exit', r));
  child.kill();
  await done;
}

for (const [label, hooks, mode] of [
  ['DYNAMO_PULSAR_MODE=direct', {}, 'direct'],
  ['default external Dynamo MCP', { dynamo: { url: 'http://127.0.0.1:9/dynamo' } }, 'dynamo_mcp'],
]) {
  test('HTTP: ' + label + ' -> /healthz + GET /pulsar report approver mode ' + mode + ' (booleans only), pass ' + (mode === 'direct' ? 'flips directly' : 'waits for Dynamo'), async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-210-approver-'));
    const ingest = crypto.randomBytes(32).toString('hex');
    const dynamoKey = 'dynamo-' + crypto.randomBytes(8).toString('hex');
    const mcp = await failingMcp();
    const modeEnv = mode === 'direct' ? { DYNAMO_PULSAR_MODE: 'direct' } : { DYNAMO_MCP_URL: mcp.url };
    const srv = startServer(data, { INGEST_SECRET: ingest, SEAT_KEYS: JSON.stringify({ dynamo: hash(dynamoKey) }), SEAT_WEBHOOKS: JSON.stringify(hooks), WAKE_KEY_DYNAMO: 'kd-secret-value', ...modeEnv });
    try {
      const base = await srv.ready;
      const healthText = await (await fetch(base + '/healthz')).text();
      const health = JSON.parse(healthText);
      assert.deepEqual(health.pulsar_approver, { mode, endpoint: mode === 'dynamo_mcp' ? new URL(mcp.url).host : null });
      assert.equal(healthText.includes(hash(dynamoKey)), false, 'no key hash on /healthz');
      assert.equal(healthText.includes('kd-secret-value'), false, 'no wake key on /healthz');
      assert.equal(healthText.includes('127.0.0.1:9'), false, 'no webhook url on /healthz');
      const view = await (await fetch(base + '/pulsar')).json();
      assert.equal(view.approver.mode, mode);
      const passed = await fetch(base + '/pulsar/pass', { method: 'POST', headers: { 'x-live-ingest': ingest, 'content-type': 'application/json' }, body: JSON.stringify({ seat: 'forge' }) });
      const body = await passed.json();
      assert.equal(passed.status, mode === 'direct' ? 200 : 503, JSON.stringify(body) + '\n' + srv.logs());
      if (mode === 'direct') {
        assert.equal(body.holder.seat, 'forge');
        assert.equal(body.pendingTransfer, null);
      } else {
        assert.equal(passed.status, 503, 'unavailable Dynamo MCP fails closed');
        const view2 = await (await fetch(base + '/pulsar')).json();
        assert.equal(view2.holder, null);
        assert.equal(view2.pendingTransfer.to, 'forge');
      }
    } finally {
      await stopServer(srv.child);
      await mcp.close();
      fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
}
