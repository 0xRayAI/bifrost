// POST /activity answers with the stored line id for every accepted kind (#137).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function start(data) {
  const seatKey = 'seat-' + crypto.randomBytes(8).toString('hex');
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    cwd: APP,
    env: {
      PORT: '0',
      PATH: process.env.PATH,
      COLLECTOR: 'off',
      SERVER_ROUTING: 'off',
      MESH_DATA_DIR: data,
      LIVE_PUBLIC: '1',
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      INGEST_SECRET: crypto.randomBytes(32).toString('hex'),
      SEAT_KEYS: JSON.stringify({ forge: crypto.createHash('sha256').update(seatKey).digest('hex') }),
      ARCH1_LAUNCH_ENABLED: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', d => { logs += d; });
  child.stderr.on('data', d => { logs += d; });
  const baseOf = () => { const m = /listening on :(\d+)/.exec(logs); return m ? `http://127.0.0.1:${m[1]}` : null; };
  const ready = (async () => {
    for (let i = 0; i < 300; i++) {
      const base = baseOf();
      try { if (base && (await fetch(base + '/healthz')).ok) return; } catch { /* not up */ }
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('healthz did not come up\n' + logs);
  })();
  return { child, get base() { return baseOf(); }, ready, seatKey };
}

async function stop(child) {
  if (!child || child.exitCode != null) return;
  const done = new Promise(r => child.once('exit', r));
  child.kill();
  await done;
}

test('POST /activity receipt carries an id for every accepted kind', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-receipt-'));
  const srv = start(data);
  try {
    await srv.ready;
    const t_ct = new Date().toISOString();
    const post = async (body) => {
      const res = await fetch(srv.base + '/activity', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + srv.seatKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ t_ct, ...body }),
      });
      assert.equal(res.status, 202, JSON.stringify(body));
      return res.json();
    };
    const sent = [
      { kind: 'prompt', action: 'sent', from: 'forge', to: 'critic', note: 'hello' },
      { kind: 'turn', action: 'start' },
      { kind: 'subagent', action: 'start' },
      { kind: 'cloud_agent', action: 'launch', agent: 'bc-12345678' },
    ];
    const ids = [];
    for (const body of sent) {
      const receipt = await post(body);
      assert.equal(receipt.ok, true, body.kind);
      assert.match(String(receipt.id || ''), /^[^.\s]+\.\d+$/, `${body.kind} receipt has no id`);
      ids.push(receipt.id);
    }
    assert.equal(new Set(ids).size, ids.length, 'each line gets its own id');
  } finally {
    await stop(srv.child);
    fs.rmSync(data, { recursive: true, force: true });
  }
});
