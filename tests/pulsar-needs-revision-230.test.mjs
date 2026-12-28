// bifrost#230: NEEDS_REVISION is retry-later, bounded by DYNAMO_REVISION_LIMIT and by the wave.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyPulsar, passPulsar, revisePulsarTransfer, approvePulsarTransfer, normalizePulsar, viewPulsar, DYNAMO_REVISION_LIMIT } from '../pulsar.mjs';

const row = () => ({ score: 1, failStreak: 0, lastHeldAt: null, lockedUntilWave: null, lockedUntilMs: null, hammerUsedInLockout: false });
function base() {
  const s = emptyPulsar();
  s.table = { forge: row(), critic: row(), voice: row() };
  return s;
}
const gov = { recommendation: 'NEEDS_REVISION', confidence: 0.76, resonanceScore: 0.708, governanceIsotopeId: 'blurrn-core-x' };

test('revisePulsarTransfer keeps pending_dynamo, counts revisions, records dynamo_revision, never vetoes below the limit', () => {
  assert.equal(DYNAMO_REVISION_LIMIT, 3);
  const p = passPulsar(base(), { seat: 'voice', wave: 'W14', now: 1000, by: 'owner', approver: true });
  const id = p.state.pendingTransfer.id;
  const r1 = revisePulsarTransfer(p.state, { transferId: id, reason: 'dynamo-mcp NEEDS_REVISION', now: 1001, currentWave: 'W14', by: 'dynamo-mcp', governance: gov });
  assert.equal(r1.ok, true);
  assert.equal(r1.pending, true);
  assert.equal(r1.revisions, 1);
  assert.equal(r1.state.pendingTransfer.id, id);
  assert.equal(r1.state.pendingTransfer.status, 'pending_dynamo');
  assert.equal(r1.state.holder, null);
  assert.equal(r1.state.history.some((h) => h.kind === 'dynamo_veto'), false);
  const rec = r1.state.history.find((h) => h.kind === 'dynamo_revision');
  assert.equal(rec.transferId, id);
  assert.equal(rec.governance.recommendation, 'NEEDS_REVISION');
  assert.deepEqual(r1.state.algo, p.state.algo, 'no algorithm rotation');
  const view = viewPulsar(r1.state, { now: 1002, currentWave: 'W14' });
  assert.equal(view.pendingTransfer.revisions, 1);
  const r2 = revisePulsarTransfer(r1.state, { transferId: id, now: 1003, currentWave: 'W14', governance: gov });
  assert.equal(r2.pending, true);
  assert.equal(r2.revisions, 2);
  const r3 = revisePulsarTransfer(r2.state, { transferId: id, now: 1004, currentWave: 'W14', governance: gov });
  assert.equal(r3.ok, true);
  assert.equal(r3.pending, false);
  assert.equal(r3.approved, false);
  assert.equal(r3.state.pendingTransfer, null);
  const veto = r3.state.history.find((h) => h.kind === 'dynamo_veto');
  assert.match(veto.reason, /^needs_revision limit 3\/3/);
});

test('revision count survives normalizePulsar (restart) and a PASS after revisions still approves', () => {
  const p = passPulsar(base(), { seat: 'voice', wave: 'W14', now: 1000, by: 'owner', approver: true });
  const r1 = revisePulsarTransfer(p.state, { now: 1001, currentWave: 'W14', governance: gov });
  const back = normalizePulsar(JSON.parse(JSON.stringify(r1.state)));
  assert.equal(back.pendingTransfer.revisions, 1);
  assert.equal(typeof back.pendingTransfer.revisedAt, 'string');
  const r2 = revisePulsarTransfer(back, { now: 1002, currentWave: 'W14', governance: gov });
  assert.equal(r2.revisions, 2, 'count continues after restart');
  const ok = approvePulsarTransfer(r2.state, { approve: true, now: 1003, currentWave: 'W14' });
  assert.equal(ok.state.holder.seat, 'voice');
});

test('a pending transfer whose wave closed expires instead of collecting revisions (wave bound)', () => {
  const p = passPulsar(base(), { seat: 'voice', wave: 'W14', now: 1000, by: 'owner', approver: true });
  const r = revisePulsarTransfer(p.state, { now: 2000, currentWave: 'W15', governance: gov });
  assert.equal(r.ok, false);
  assert.equal(r.status, 409);
  assert.equal(r.state.pendingTransfer, null);
  assert.ok(r.state.history.some((h) => h.kind === 'transfer_expired'));
});

test('revisePulsarTransfer refuses a mismatched id and an empty pending slot', () => {
  const p = passPulsar(base(), { seat: 'voice', wave: 'W14', now: 1000, by: 'owner', approver: true });
  assert.equal(revisePulsarTransfer(p.state, { transferId: 'xfer:nope', now: 1001, currentWave: 'W14' }).status, 409);
  assert.equal(revisePulsarTransfer(base(), { now: 1001, currentWave: 'W14' }).status, 409);
});
