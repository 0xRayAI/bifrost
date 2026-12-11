// A board ready handoff is type packet, kind ready. The arch1 launch check must see it as a real packet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createArch1Launch, realPacketKind } from '../arch1-launch.mjs';

const line = (over = {}) => ({
  id: 'handoff:0xrayai/xray#1234:ready:bbbbbbb2222222222222222222222222222222bb', seat: 'arch1', from: 'forge', to: 'arch1',
  type: 'packet', kind: 'ready', repo: '0xRayAI/xray', number: 1234, title: 'handoff ready', reason: 'handoff ready',
  url: 'https://github.com/0xRayAI/xray/pull/1234', ...over,
});

test('realPacketKind reads the kind of a packet line', () => {
  assert.equal(realPacketKind(line()), 'ready');
  assert.equal(realPacketKind(line({ kind: 'critic_fail' })), 'critic_fail');
  assert.equal(realPacketKind(line({ kind: 'dispatch' })), 'dispatch');
  assert.equal(realPacketKind(line({ type: 'ready', kind: '' })), 'ready');
});

test('realPacketKind still refuses nudges and other packet kinds', () => {
  assert.equal(realPacketKind(line({ type: 'nudge', kind: 'ready' })), null);
  assert.equal(realPacketKind(line({ reason: 'nudge L1: handoff missing ready' })), null);
  assert.equal(realPacketKind(line({ kind: 'merge' })), null);
  assert.equal(realPacketKind(line({ kind: 'live_pass' })), null);
  assert.equal(realPacketKind(line({ type: 'pr_update', kind: 'ready' })), null);
});

test('a ready packet addressed to arch1 launches a cloud agent when launch is on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch1-launch-'));
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'bc-test-1234' }) };
  };
  const launch = createArch1Launch({
    env: { ARCH1_LAUNCH_ENABLED: '1', CURSOR_API_KEY: 'k-test' }, dataDir: dir, fetchImpl,
    cardOnBoard: () => true,
  });
  await launch.consider(line());
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v0\/agents$/);
  assert.match(calls[0].body.prompt.text, /Type: ready/);
  assert.equal(launch.health().used, 1);
});
