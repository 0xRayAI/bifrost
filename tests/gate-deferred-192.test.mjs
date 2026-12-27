// bifrost#192: a line-anchored Milestone / Gate field naming a Post-<version> backlog defers the card until that release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as wave from '../wave-schedule.mjs';
import * as reconcile from '../card-reconcile.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => fs.readFileSync(path.join(dir, 'fixtures', name), 'utf8');
const B1548 = fixture('issue-1548-body.md');
const B1549 = fixture('issue-1549-body.md');
const B189 = fixture('issue-189-body.md');
const B191 = fixture('pr-191-body.md');

const card = (number, extra = {}) => ({
  key: '0xrayai/xray#' + number, repo: '0xRayAI/xray', number, kind: 'issue', title: 'card ' + number,
  state: 'live', stage: 'open', owner: 'forge', packet: { raci: 'R=forge A=critic' }, last_beat_t: Date.now(), beats: [], ...extra,
});

test('xray#1548 and #1549 Post-5.0.0 gate fields are deferred', () => {
  for (const [n, body] of [[1548, B1548], [1549, B1549]]) {
    assert.equal(reconcile.githubDeferred({ body }), true);
    assert.equal(wave.backlogSkipReason(card(n, { body })), 'deferred');
  }
  for (const line of [
    'Milestone / Gate: Post-5.0.0 backlog',
    '- **Milestone:** Post-v5.1 backlog',
    '* Gate: Post-6 backlog (later)',
    '__Milestone/Gate:__ Post-5.0.0 backlog',
    'Priority: high\r\nGate: post-5.0.0 backlog\r\n',
  ]) assert.equal(wave.deferredText(line), true, line);
});

test('prose and bifrost#189/#191 bodies stay live; existing Priority fields are unchanged', () => {
  for (const body of [B189, B191, fixture('issue-192-body.md')]) {
    assert.equal(reconcile.githubDeferred({ body }), false);
    assert.equal(wave.backlogSkipReason(card(189, { body })), '');
  }
  for (const body of [
    'This is not Post-5.0.0 backlog work; ship it now.',
    'The issue says Milestone / Gate: Post-5.0.0 backlog in its report.',
    '> Milestone / Gate: Post-5.0.0 backlog',
    'Gate: ready for review',
    'Milestone: 5.0.0',
    'Milestone / Gate: 5.0.0 release, not a Post-5.0.0 backlog',
    'Priority: high',
  ]) assert.equal(wave.deferredText(body), false, body);
  assert.equal(reconcile.githubDeferred({ body: 'Found in review.\n\nPriority: backlog, after v5. @forge0x1' }), true);
  assert.equal(reconcile.githubDeferred({ body: '- **Priority:** deferred until v6' }), true);
  assert.equal(reconcile.githubDeferred({ labels: [{ name: 'backlog' }], body: '' }), true);
});

function reader(state) {
  const calls = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.pathname.endsWith('/releases')) return state.releaseFail ? json(500, {}) : json(200, state.releases);
    const rows = [
      { number: 1548, state: 'open', body: B1548, labels: [] },
      { number: 1549, state: 'open', body: B1549, labels: [] },
      { number: 1550, state: 'open', body: 'Live work that mentions Post-5.0.0 backlog in prose.', labels: [] },
      { number: 1551, state: 'open', body: 'Priority: backlog, after v5', labels: [] },
    ];
    const m = /\/issues\/(\d+)$/.exec(u.pathname);
    if (m) return json(200, rows.find(r => r.number === Number(m[1])));
    return json(200, rows);
  };
  const read = reconcile.createGithubCardReader({ api: 'http://github.test', token: () => '', fetchImpl, now: () => state.now });
  return { read, calls };
}

test('GitHub card reads defer gated issues only while the version is unreleased', async () => {
  const state = { now: 1000000, releases: [
    { tag_name: 'v4.2.6', draft: false, prerelease: false },
    { tag_name: 'v5.0.0', draft: true, prerelease: false },
    { tag_name: 'v5.0.0-rc.1', draft: false, prerelease: true },
    { tag_name: 'grok-bot-v5.0.0', draft: false, prerelease: false },
  ] };
  const { read, calls } = reader(state);
  const ref = (n) => reconcile.githubCardRef(card(n));
  let one = await read([ref(1548)]);
  assert.equal(one.get('0xrayai/xray#1548').deferred, true);
  let many = await read([1548, 1549, 1550, 1551].map(ref));
  assert.deepEqual([1548, 1549, 1550, 1551].map(n => many.get('0xrayai/xray#' + n).deferred), [true, true, false, true]);
  assert.equal(calls.filter(p => p.endsWith('/releases')).length, 1, 'release list is cached');

  state.releases.push({ tag_name: 'v5.0.0', draft: false, prerelease: false });
  state.now += 6 * 60000;
  many = await read([1548, 1549, 1550, 1551].map(ref));
  assert.deepEqual([1548, 1549, 1550, 1551].map(n => many.get('0xrayai/xray#' + n).deferred), [false, false, false, true]);
  one = await read([ref(1548)]);
  assert.equal(one.get('0xrayai/xray#1548').deferred, false);

  const failed = reader({ now: 1000000, releases: [], releaseFail: true });
  const kept = await failed.read([ref(1548)]);
  assert.equal(kept.get('0xrayai/xray#1548').deferred, true, 'unknown release state keeps the gate closed');
});
