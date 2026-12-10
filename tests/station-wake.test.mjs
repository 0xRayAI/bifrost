// A station reminder is not skipped as the seat's own post.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyBatch } from '../wake-gate.mjs';
import { stationLines, STATION_SENTENCE } from '../station-tick.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function stationLine(seat, over = {}) {
  return {
    id: `nudge:station:${seat}:2026-11-30`,
    t_ct: '2026-11-30T13:30:00.000Z',
    seat,
    to: seat,
    type: 'nudge',
    kind: 'station',
    repo: '',
    number: 0,
    title: STATION_SENTENCE,
    url: '',
    reason: STATION_SENTENCE,
    ...over,
  };
}

test('stationLines omits from so the target is not the actor', () => {
  const lines = stationLines('2026-11-30T13', ['seat-a', 'reviewer'], '2026-11-30T13:30:00-06:00');
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.equal(line.from, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(line, 'from'), false);
    assert.equal(line.to, line.seat);
    assert.equal(line.kind, 'station');
    assert.equal(line.type, 'nudge');
    assert.match(line.id, /^nudge:station:/);
  }
});

test('classifyBatch wakes a station line even when from equals the target', () => {
  const line = stationLine('seat-a', { from: 'seat-a' });
  const r = classifyBatch([line]);
  assert.equal(r.skips.some((s) => s.reason === 'own_actor'), false, 'station must not skip as own_actor');
  assert.equal(r.wakes.some((w) => w.seat === 'seat-a' && w.line.id === line.id), true);
});

test('classifyBatch wakes a station line identified only by id prefix', () => {
  const line = stationLine('reviewer', { from: 'reviewer', kind: 'nudge' });
  const r = classifyBatch([line]);
  assert.equal(r.skips.some((s) => s.reason === 'own_actor'), false);
  assert.equal(r.wakes.some((w) => w.seat === 'reviewer'), true);
});

test('GitHub own-actor skip is unchanged', () => {
  const comment = {
    id: 'own-keep',
    type: 'issue_comment',
    repo: 'acme/one',
    number: 1,
    title: 't',
    url: 'https://github.com/acme/one/issues/1',
    reason: 'mention @reviewer',
    seat: 'seat-a',
    from: 'seat-a',
  };
  const r = classifyBatch([comment]);
  assert.equal(r.skips.some((s) => s.seat === 'seat-a' && s.reason === 'own_actor'), true);
  assert.equal(r.wakes.some((w) => w.seat === 'seat-a'), false);
});

test('offerLines uses the same station exemption', () => {
  const src = fs.readFileSync(path.join(APP, 'server.mjs'), 'utf8');
  assert.equal(/!isStationWake\(w\.line\)/.test(src), true);
});
