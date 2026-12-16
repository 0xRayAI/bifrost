// Seat prompts and turns must stay on the seat node in the Mesh view.
// grok-bot posts prompts with to=seat (a self-loop). Turns post to the
// board name (Bifrost). retarget folds those turns onto the seat. resolveNodes
// must not remap that loop onto GitHub, or the pulse never appears on the seat.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadMesh() {
  const live = fs.readFileSync(path.join(APP, 'public/live.js'), 'utf8');
  const prev = globalThis.LiveMesh;
  new Function(live)();
  globalThis.FLEET_SPEC = {
    name: 'Bifrost',
    title: 'Bifrost',
    owner: 'owner',
    board_names: ['Bifrost'],
    seats: [
      { id: 'seat-b', role: 'reviewer' },
      { id: 'seat-a', role: 'tester' },
    ],
    aliases: {},
    layout: { sats: { 'seat-a': [772, 125], 'seat-b': [280, 70], owner: [460, 50] } },
  };
  new Function('window', 'location', fs.readFileSync(path.join(APP, 'public/live-config.js'), 'utf8'))(globalThis, { search: '' });
  new Function('window', fs.readFileSync(path.join(APP, 'public/site-config.js'), 'utf8'))(globalThis);
  const mesh = globalThis.LiveMesh;
  mesh._restore = function () { if (prev) globalThis.LiveMesh = prev; };
  return mesh;
}

const events = [
  { id: 'act:p1', t_ct: '2026-11-30T11:22:27-06:00', kind: 'seat_prompt', from: 'seat-a', to: 'seat-a', src_file: 'activity', direction: 'internal', label: 'seat-a → seat-a: hi' },
  { id: 'act:t1', t_ct: '2026-11-30T11:20:30-06:00', kind: 'seat_turn', from: 'seat-a', to: 'Bifrost', src_file: 'activity', direction: 'internal', label: 'seat-a turn start' },
  { id: 'act:b1', t_ct: '2026-11-30T08:25:46-06:00', kind: 'seat_prompt', from: 'owner', to: 'seat-a', src_file: 'activity', direction: 'internal', label: 'owner → seat-a: yo' },
  { id: 'act:c1', t_ct: '2026-11-30T11:22:28-06:00', kind: 'seat_prompt', from: 'seat-a', to: 'seat-b', src_file: 'activity', direction: 'internal', label: 'seat-a → seat-b: skip' },
];

test('seat-a is a drawn mesh node', () => {
  const L = loadMesh();
  try {
    assert.equal(Object.prototype.hasOwnProperty.call(L.SATS, 'seat-a'), true);
    assert.ok(L.SEAT_NAMES.includes('seat-a'));
  } finally { L._restore(); }
});

test('applyFeed keeps seat-a prompts and board-directed turns', () => {
  const L = loadMesh();
  try {
    const out = L.applyFeed({ events: [] }, { events }, Date.parse('2026-11-30T11:30:00-06:00'));
    const ids = out.state.events.map((e) => e.id).sort();
    assert.deepEqual(ids, ['act:b1', 'act:c1', 'act:p1', 'act:t1']);
    const turn = out.state.events.find((e) => e.id === 'act:t1');
    assert.equal(turn.from, 'seat-a');
    assert.equal(turn.to, 'seat-a');
  } finally { L._restore(); }
});

test('a seat self-prompt and a retargeted turn resolve to a ring on the seat, not a hop to GitHub', () => {
  const L = loadMesh();
  try {
    const out = L.applyFeed({ events: [] }, { events }, Date.parse('2026-11-30T11:30:00-06:00'));
    const byId = Object.fromEntries(out.state.events.map((e) => [e.id, e]));
    assert.deepEqual(L.resolveNodes(byId['act:p1']), ['seat-a', 'seat-a']);
    assert.deepEqual(L.resolveNodes(byId['act:t1']), ['seat-a', 'seat-a']);
    assert.deepEqual(L.resolveNodes(byId['act:b1']), ['owner', 'seat-a']);
    assert.deepEqual(L.resolveNodes(byId['act:c1']), ['seat-a', 'seat-b']);
    const atPrompt = L.pingsAt(out.state.events, Date.parse('2026-11-30T11:22:27.200-06:00'), 1100);
    assert.ok(atPrompt.some((pk) => pk.e.id === 'act:p1' && pk.src === 'seat-a' && pk.dst === 'seat-a'));
    const atTurn = L.pingsAt(out.state.events, Date.parse('2026-11-30T11:20:30.200-06:00'), 1100);
    assert.ok(atTurn.some((pk) => pk.e.id === 'act:t1' && pk.src === 'seat-a' && pk.dst === 'seat-a'));
  } finally { L._restore(); }
});
