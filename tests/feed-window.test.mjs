// The resident feed is the newest LIVE_FEED_CAP events, same order as collector/feed_cap.py.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feedCap, newestEvents } from '../feed-read-worker.mjs';

test('default cap is the live window', () => {
  assert.equal(feedCap({}), 2000);
  assert.equal(feedCap({ LIVE_FEED_CAP: '0' }), 2000);
  assert.equal(feedCap({ LIVE_FEED_CAP: '50' }), 50);
});

test('newest events match the collector window', () => {
  const events = [
    { id: 'b', t_ct: '2026-01-02T00:00:00Z' },
    { id: 'a', t_ct: '2026-01-03T00:00:00Z' },
    { id: 'c', t_ct: '2026-01-01T00:00:00Z' },
    { id: 'd', t_ct: '2026-01-02T00:00:00Z' },
  ];
  assert.deepEqual(newestEvents(events, 2).map((e) => e.id), ['d', 'a']);
  assert.equal(newestEvents(events, 10).length, 4);
  assert.deepEqual(newestEvents(null, 2), []);
});
