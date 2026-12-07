// /history projects through archive FIELDS. A prompt's room must survive
// that whitelist for seat-token reads. Public board labels and unauthenticated
// /history and /live-events.json must not show or carry the room name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { project } from '../archive.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOM = 'room-1';

function start(data, extra = {}) {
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
      ...extra,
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
  return { child, get base() { return baseOf(); }, ready, logs: () => logs, seatKey };
}

async function stop(child) {
  if (!child || child.exitCode != null) return;
  const done = new Promise(r => child.once('exit', r));
  child.kill();
  await done;
}

function chicagoDay(d = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

test('archive projection keeps room on events and activity lines', () => {
  const ev = project('events', {
    id: 'act:1', t_ct: '2026-11-30T11:22:27-06:00', from: 'seat-a', to: 'seat-b',
    kind: 'seat_prompt', direction: 'internal', label: 'seat-a → seat-b: skip',
    src_file: 'activity', note: 'skip', room: ROOM,
  });
  assert.equal(ev.room, ROOM);
  const line = project('activity', {
    id: '1', seq: 1, seat: 'seat-a', t_ct: '2026-11-30T11:22:27-06:00',
    kind: 'prompt', action: 'sent', from: 'seat-a', to: 'seat-b', note: 'skip', room: ROOM,
  });
  assert.equal(line.room, ROOM);
});

test('promptView keeps room off the public activity label', () => {
  const live = fs.readFileSync(path.join(APP, 'public/live.js'), 'utf8');
  const prev = globalThis.LiveMesh;
  new Function(live)();
  const L = globalThis.LiveMesh;
  try {
    const view = L.promptView({
      kind: 'seat_prompt', from: 'seat-a', to: 'seat-b', note: 'skip', room: ROOM,
    });
    assert.ok(view);
    assert.equal(view.room, ROOM);
    assert.match(view.line, /skip/);
    assert.equal(view.line.includes(ROOM), false);
    const detail = L.activityDetail({
      kind: 'seat_prompt', from: 'seat-a', to: 'seat-b', note: 'skip', room: ROOM,
      label: 'seat-a → seat-b: skip',
    });
    assert.equal((detail.note || '').includes(ROOM), false);
    assert.equal((detail.label || '').includes(ROOM), false);
  } finally {
    if (prev) globalThis.LiveMesh = prev;
  }
});

test('public labels and unauthenticated history hide room; seat-token /history keeps it', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-room-'));
  const srv = start(data);
  try {
    await srv.ready;
    const t_ct = new Date().toISOString();
    const post = await fetch(srv.base + '/activity', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + srv.seatKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'prompt', action: 'sent', t_ct, from: 'forge', to: 'critic', note: 'skip', room: ROOM,
      }),
    });
    assert.equal(post.status, 202, await post.text());

    const feed = await (await fetch(srv.base + '/live-events.json')).json();
    const evs = (feed.events || []).filter(e => e && e.kind === 'seat_prompt' && e.note === 'skip');
    assert.ok(evs.length, 'prompt missing from public live feed');
    for (const ev of evs) {
      assert.equal('room' in ev, false, 'public live-events must not carry room');
      assert.equal(String(ev.label || '').includes(ROOM), false, 'public live label must not show room');
    }

    const day = chicagoDay();
    const anon = await fetch(srv.base + '/history?date=' + day);
    assert.equal(anon.status, 200);
    const anonBody = await anon.json();
    const anonEvs = (anonBody.events || []).filter(e => e && e.kind === 'seat_prompt' && e.note === 'skip');
    assert.ok(anonEvs.length, 'prompt missing from public /history');
    for (const ev of anonEvs) {
      assert.equal('room' in ev, false, 'unauthenticated /history must not carry room');
      assert.equal(String(ev.label || '').includes(ROOM), false);
    }

    const authed = await fetch(srv.base + '/history?date=' + day, {
      headers: { Authorization: 'Bearer ' + srv.seatKey },
    });
    assert.equal(authed.status, 200);
    const authedBody = await authed.json();
    const authedEvs = (authedBody.events || []).filter(e => e && e.kind === 'seat_prompt' && e.note === 'skip');
    assert.ok(authedEvs.length, 'prompt missing from seat-token /history');
    assert.ok(authedEvs.some(e => e.room === ROOM), 'seat-token /history must keep room');
    for (const ev of authedEvs) {
      assert.equal(String(ev.label || '').includes(ROOM), false, 'history label stays room-free even for seats');
    }
  } finally {
    await stop(srv.child);
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
