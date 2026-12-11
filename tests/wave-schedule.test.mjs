import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PLAN_EXPIRE_MS, PLAN_TITLE, resolveWaveSeed, scheduleWaves, waveSeedSource, waveStatus,
} from '../wave-schedule.mjs';
import * as waves from '../wave-schedule.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const seed = {
  window: '0 9 * * 1',
  waves: [
    { id: 'W1', rank: 1, title: 'first', cards: [{ repo: 'acme/one', number: 1, title: 'first', kind: 'issue' }] },
    { id: 'W2', rank: 2, title: 'second', cards: [{ repo: 'acme/one', number: 2, title: 'second', kind: 'issue' }] },
  ],
};

const closed = (card) => ({ ...card, key: `${card.repo}#${card.number}`, state: 'closed', stage: 'done', repo: card.repo, number: card.number });
const live = (card) => ({ ...card, key: `${card.repo}#${card.number}`, state: 'live', stage: 'open', repo: card.repo, number: card.number });

test('resolveWaveSeed prefers BIFROST_WAVE_SEED, then the shipped house file, then the bundled copy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-seed-'));
  const bundled = path.join(dir, 'bifrost-waves.json');
  const house = path.join(dir, 'house', 'bifrost-waves.json');
  fs.mkdirSync(path.join(dir, 'house'));
  fs.writeFileSync(bundled, '{"waves":[]}');
  fs.writeFileSync(house, '{"waves":[1]}');
  const exists = (file) => fs.existsSync(file);
  assert.equal(resolveWaveSeed(dir, { BIFROST_WAVE_SEED: '/tmp/custom.json' }, exists), '/tmp/custom.json');
  assert.equal(resolveWaveSeed(dir, {}, exists), house);
  fs.rmSync(house);
  assert.equal(resolveWaveSeed(dir, {}, exists), bundled);
  fs.rmSync(dir, { recursive: true, force: true });
  const bundledApp = path.join(APP, 'bifrost-waves.json');
  const houseApp = path.join(APP, 'house', 'bifrost-waves.json');
  const resolved = resolveWaveSeed(APP, {}, (file) => fs.existsSync(file));
  if (fs.existsSync(houseApp)) assert.equal(resolved, houseApp);
  else assert.equal(resolved, bundledApp);
});

test('a seeded card that left the board after closing counts as closed, not missing-open', () => {
  const wave = seed.waves[0];
  assert.equal(waveStatus(wave, []), 'open');
  assert.equal(waveStatus(wave, [], { prior: [closed({ repo: 'acme/one', number: 1 })] }), 'closed');
  assert.equal(waveStatus(wave, [], { closed: (wanted) => Number(wanted.number) === 1 }), 'closed');
});

test('when the last seeded wave closes, a plan next wave card is still raised with an empty backlog', () => {
  const now = Date.parse('2026-11-30T15:00:00-06:00');
  const cards = [closed({ repo: 'acme/one', number: 1 }), closed({ repo: 'acme/one', number: 2 })];
  const out = scheduleWaves(cards, seed, { now, coord: 'seat-a', weeklyBurn: 0 });
  const plan = out.cards.find((c) => c.key === 'plan:next-wave');
  assert.ok(plan, 'plan card raised');
  assert.equal(plan.title, PLAN_TITLE);
  assert.equal(waves.NEXT_SEED_WAVE, 'next-seed');
  assert.equal(plan.wave, waves.NEXT_SEED_WAVE);
  assert.deepEqual(plan.backlog, []);
  assert.equal(plan.packet.acceptance, 'write the next seed');
  assert.equal(plan.owner, 'seat-a');
});

test('75% weekly burn keeps a new plan card quiet', () => {
  const now = Date.parse('2026-11-30T15:00:00-06:00');
  const cards = [closed({ repo: 'acme/one', number: 1 }), live({ repo: 'acme/one', number: 2 })];
  const out = scheduleWaves(cards, seed, { now, coord: 'seat-a', weeklyBurn: 0.75 });
  assert.equal(out.cards.some((c) => c.key === 'plan:next-wave'), false);
});

test('after a used-up seed plan expires, one fresh write-the-next-seed card is raised, and not a third', () => {
  const now = Date.parse('2026-11-30T15:00:00-06:00');
  const closedAll = [closed({ repo: 'acme/one', number: 1 }), closed({ repo: 'acme/one', number: 2 })];
  const first = scheduleWaves(closedAll, seed, { now, coord: 'seat-a', weeklyBurn: 0 });
  const plan = first.cards.find((c) => c.key === 'plan:next-wave');
  assert.ok(plan);
  const expiredAt = now + PLAN_EXPIRE_MS + 1000;
  const expired = scheduleWaves(closedAll, seed, {
    now: expiredAt, coord: 'seat-a', weeklyBurn: 0, prior: first.cards,
  });
  const expiredPlan = expired.cards.find((c) => c.key === 'plan:next-wave');
  assert.equal(expiredPlan.state, 'closed');
  assert.equal(expiredPlan.flag, 'expired');
  const raised = scheduleWaves(closedAll, seed, {
    now: expiredAt + 1000, coord: 'seat-a', weeklyBurn: 0, prior: expired.cards,
  });
  const again = raised.cards.filter((c) => c.key === 'plan:next-wave');
  assert.equal(again.length, 1);
  assert.equal(again[0].state, 'live');
  assert.equal(again[0].replanned, true);
  const secondExpireAt = expiredAt + 1000 + PLAN_EXPIRE_MS + 1000;
  const expiredAgain = scheduleWaves(closedAll, seed, {
    now: secondExpireAt, coord: 'seat-a', weeklyBurn: 0, prior: raised.cards,
  });
  assert.equal(expiredAgain.cards.find((c) => c.key === 'plan:next-wave').flag, 'expired');
  const noThird = scheduleWaves(closedAll, seed, {
    now: secondExpireAt + 1000, coord: 'seat-a', weeklyBurn: 0, prior: expiredAgain.cards,
  });
  const last = noThird.cards.filter((c) => c.key === 'plan:next-wave');
  assert.equal(last.length, 1);
  assert.equal(last[0].state, 'closed');
  assert.equal(last[0].flag, 'expired');
});

test('healthz reports the loaded wave seed stamp', () => {
  const src = fs.readFileSync(path.join(APP, 'server.mjs'), 'utf8');
  assert.equal(/function stampWaveSeed\(/.test(src), true);
  assert.equal(/wave_seed: WAVE_SEED_INFO/.test(src), true);
});

test('the image copies the house directory so a shipped seed can be read', () => {
  const docker = fs.readFileSync(path.join(APP, 'Dockerfile'), 'utf8');
  assert.equal(/^\s*COPY house \.\/house\s*$/m.test(docker), true);
});

test('waveSeedSource names a seed file in a house directory, and any other file is bundled', () => {
  assert.equal(waveSeedSource(path.join(APP, 'house', 'bifrost-waves.json')), 'house');
  assert.equal(waveSeedSource(path.join(path.dirname(APP), 'house', 'bifrost-waves.json')), 'house');
  assert.equal(waveSeedSource(path.join(APP, 'bifrost-waves.json')), 'bundled');
  assert.equal(waveSeedSource(path.join(APP, 'warehouse', 'bifrost-waves.json')), 'bundled');
  assert.equal(waveSeedSource('bifrost-waves.json'), 'bundled');
  assert.equal(waveSeedSource(''), 'bundled');
  assert.equal(waveSeedSource(undefined), 'bundled');
});
