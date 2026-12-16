import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeCardRow } from '../archive.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('lane defaults to product unless an owner map names a known lane, and an explicit lane wins', async () => {
  const { defaultLane, applyCardFields, CARD_LANES } = await import('../card-fields.mjs');
  const owners = { 'seat-a': 'growth', reviewer: 'knowledge' };
  assert.equal(defaultLane('seat-a'), 'product');
  assert.equal(defaultLane('seat-a', owners), 'growth');
  assert.equal(defaultLane('reviewer', owners), 'knowledge');
  assert.equal(defaultLane('other', owners), 'product');
  assert.equal(defaultLane(''), 'product');
  assert.equal(defaultLane('seat-a', { 'seat-a': 'nope' }), 'product');
  assert.equal(applyCardFields({ key: 'a', owner: 'seat-a' }).lane, 'product');
  assert.equal(applyCardFields({ key: 'a', owner: 'seat-a' }, owners).lane, 'growth');
  assert.equal(applyCardFields({ key: 'a', owner: 'seat-a', lane: 'budget' }, owners).lane, 'budget');
  assert.equal(applyCardFields({ key: 'a', owner: 'seat-a', lane: 'nope' }, owners).lane, 'growth');
  assert.ok(CARD_LANES.includes('product'));
  assert.ok(CARD_LANES.includes('budget'));
});

test('handoff_to is an optional seat id and survives a merge when the newer row omits it', async () => {
  const { applyCardFields, normalizeHandoffTo } = await import('../card-fields.mjs');
  assert.equal(normalizeHandoffTo('reviewer'), 'reviewer');
  assert.equal(normalizeHandoffTo('not a seat'), '');
  const withFields = applyCardFields({ key: 'acme/one#1', owner: 'seat-a', lane: 'growth', handoff_to: 'reviewer' });
  assert.equal(withFields.handoff_to, 'reviewer');
  const merged = mergeCardRow(withFields, { key: 'acme/one#1', owner: 'seat-a', title: 'later', updated_ct: '2026-11-30T18:00:00Z' });
  assert.equal(merged.lane, 'growth');
  assert.equal(merged.handoff_to, 'reviewer');
});

test('the page has a By lane control next to By agent and keeps the status columns', () => {
  const html = fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8');
  assert.equal(/id="cardGroup"/.test(html), true);
  assert.equal(/id="cardLane"/.test(html), true);
  assert.equal(/>By lane</.test(html), true);
  assert.equal(/wb\.group === 'lane'/.test(html), true);
  assert.equal(/paintOpen\(buckets\[b\]\.sort\(byBeat\), 'lane:' \+ s \+ ':' \+ b/.test(html), true);
});

test('the image copies card-fields.mjs and cardsView applies the fields', () => {
  const docker = fs.readFileSync(path.join(APP, 'Dockerfile'), 'utf8');
  assert.equal(/\bcard-fields\.mjs\b/.test(docker), true);
  const src = fs.readFileSync(path.join(APP, 'server.mjs'), 'utf8');
  assert.equal(/applyCardFields/.test(src), true);
});
