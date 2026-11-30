// A fleet can give owner-to-lane defaults in a config file instead of editing card-fields.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function tmpRoot(map) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'card-lanes-'));
  fs.mkdirSync(path.join(root, 'collector'), { recursive: true });
  if (map !== undefined) fs.writeFileSync(path.join(root, 'collector', 'card-lanes.json'), typeof map === 'string' ? map : JSON.stringify(map));
  return root;
}

test('loadLaneOwners reads collector/card-lanes.json and keeps only known lanes', async () => {
  const { loadLaneOwners, applyCardFields } = await import('../card-fields.mjs');
  const root = tmpRoot({ owners: { 'Seat-A': 'growth', reviewer: 'knowledge', intake: 'intake', other: 'nope', '': 'growth' } });
  try {
    const owners = loadLaneOwners({ env: {}, root });
    assert.deepEqual(owners, { 'seat-a': 'growth', reviewer: 'knowledge', intake: 'intake' });
    assert.equal(applyCardFields({ key: 'a', owner: 'seat-a' }, owners).lane, 'growth');
    assert.equal(applyCardFields({ key: 'a', owner: 'other' }, owners).lane, 'product');
    assert.equal(applyCardFields({ key: 'a', owner: 'seat-a', lane: 'budget' }, owners).lane, 'budget');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CARD_LANES_FILE points at another file; a missing or bad file is an empty map', async () => {
  const { loadLaneOwners } = await import('../card-fields.mjs');
  const root = tmpRoot();
  try {
    assert.deepEqual(loadLaneOwners({ env: {}, root }), {});
    fs.writeFileSync(path.join(root, 'lanes.json'), JSON.stringify({ owners: { 'seat-b': 'credible' } }));
    assert.deepEqual(loadLaneOwners({ env: { CARD_LANES_FILE: 'lanes.json' }, root }), { 'seat-b': 'credible' });
    assert.deepEqual(loadLaneOwners({ env: { CARD_LANES_FILE: path.join(root, 'lanes.json') }, root }), { 'seat-b': 'credible' });
    fs.writeFileSync(path.join(root, 'collector', 'card-lanes.json'), '{not json');
    assert.deepEqual(loadLaneOwners({ env: {}, root }), {});
    fs.writeFileSync(path.join(root, 'collector', 'card-lanes.json'), JSON.stringify({ owners: ['seat-a'] }));
    assert.deepEqual(loadLaneOwners({ env: {}, root }), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cardsView applies the loaded owner map', () => {
  const src = fs.readFileSync(path.join(APP, 'server.mjs'), 'utf8');
  assert.ok(/import \{[^}]*\bloadLaneOwners\b[^}]*\} from '\.\/card-fields\.mjs'/.test(src), 'server imports loadLaneOwners');
  assert.ok(/const LANE_OWNERS = loadLaneOwners\(/.test(src), 'server loads the map once');
  assert.ok(/applyCardFields\(card, LANE_OWNERS\)/.test(src), 'cardsView passes the map');
});
