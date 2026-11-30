// /history projects through archive FIELDS. A prompt's room must survive
// that whitelist, and the activity log must show it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { project } from '../archive.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('archive projection keeps room on events and activity lines', () => {
  const ev = project('events', {
    id: 'act:1', t_ct: '2026-11-30T11:22:27-06:00', from: 'seat-a', to: 'seat-b',
    kind: 'seat_prompt', direction: 'internal', label: 'seat-a → seat-b · room-1: skip',
    src_file: 'activity', note: 'skip', room: 'room-1',
  });
  assert.equal(ev.room, 'room-1');
  const line = project('activity', {
    id: '1', seq: 1, seat: 'seat-a', t_ct: '2026-11-30T11:22:27-06:00',
    kind: 'prompt', action: 'sent', from: 'seat-a', to: 'seat-b', note: 'skip', room: 'room-1',
  });
  assert.equal(line.room, 'room-1');
});

test('promptView includes the room in the activity line', () => {
  const live = fs.readFileSync(path.join(APP, 'public/live.js'), 'utf8');
  const prev = globalThis.LiveMesh;
  new Function(live)();
  const L = globalThis.LiveMesh;
  try {
    const view = L.promptView({
      kind: 'seat_prompt', from: 'seat-a', to: 'seat-b', note: 'skip', room: 'room-1',
    });
    assert.ok(view);
    assert.equal(view.room, 'room-1');
    assert.match(view.line, /room-1/);
    assert.match(view.line, /skip/);
  } finally {
    if (prev) globalThis.LiveMesh = prev;
  }
});
