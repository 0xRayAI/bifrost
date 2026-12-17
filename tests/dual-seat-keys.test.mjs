// SEAT_KEYS accepts one hash per seat, or two (primary + secondary) for key rotation and fleet cutover.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const key = () => 'k-' + crypto.randomBytes(12).toString('hex');

function start(data, seatKeys, extra = {}) {
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    cwd: APP,
    env: {
      PORT: '0', PATH: process.env.PATH, COLLECTOR: 'off', SERVER_ROUTING: 'off', MESH_DATA_DIR: data,
      LIVE_PUBLIC: '1', LIVE_SEAT_IDS: 'forge,critic,assistant',
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'), INGEST_SECRET: crypto.randomBytes(32).toString('hex'),
      SEAT_KEYS: JSON.stringify(seatKeys), ARCH1_LAUNCH_ENABLED: '0', ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', d => { logs += d; });
  child.stderr.on('data', d => { logs += d; });
  const baseOf = () => { const m = /listening on :(\d+)/.exec(logs); return m ? `http://127.0.0.1:${m[1]}` : null; };
  const ready = (async () => {
    for (let i = 0; i < 300; i++) {
      const base = baseOf();
      try { if (base && (await fetch(base + '/healthz')).ok) return; } catch { /* not up */ }
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('healthz did not come up\n' + logs);
  })();
  return { child, get base() { return baseOf(); }, ready, logs: () => logs };
}

async function stop(child) {
  if (!child || child.exitCode != null) return;
  const done = new Promise(r => child.once('exit', r));
  child.kill();
  await done;
}

// All three SEAT_KEYS check sites: seatOf (GET /inbox), activitySeatOfKey (POST /activity), /emit (assistant).
async function inbox(base, seat, tok) {
  return (await fetch(`${base}/inbox/${seat}`, { headers: tok == null ? {} : { Authorization: 'Bearer ' + tok } })).status;
}
async function activity(base, tok) {
  const res = await fetch(base + '/activity', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ t_ct: new Date().toISOString(), kind: 'turn', action: 'start' }),
  });
  return res.status;
}
async function emit(base, tok) {
  return emitStatus(base, tok);
}
async function emitStatus(base, tok) {
  const res = await fetch(base + '/emit', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'tool', tool: 'demo', t: new Date().toISOString(), ok: true, client: 'assistant' }),
  });
  return res.status;
}

async function withServer(seatKeys, fn) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'dual-seat-keys-'));
  const srv = start(data, seatKeys);
  try { await srv.ready; await fn(srv.base); }
  finally { await stop(srv.child); fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
}

const OK = new Set([200]);
const isOk = s => s >= 200 && s < 300;

test('single string: match, wrong key', async () => {
  const a = key(), wrong = key();
  await withServer({ forge: sha(a) }, async base => {
    assert.ok(OK.has(await inbox(base, 'forge', a)));
    assert.equal(await inbox(base, 'forge', wrong), 401);
    assert.equal(await activity(base, a), 202);
    assert.equal(await activity(base, wrong), 401);
  });
});

const shapes = {
  'array [primary, secondary]': (p, s) => [sha(p), sha(s)],
  'object {primary, secondary}': (p, s) => ({ primary: sha(p), secondary: sha(s) }),
};
for (const [name, shape] of Object.entries(shapes)) {
  test(`${name}: primary match, secondary match, wrong key (inbox, activity)`, async () => {
    const p = key(), s = key(), wrong = key();
    await withServer({ forge: shape(p, s) }, async base => {
      assert.ok(isOk(await inbox(base, 'forge', p)), 'inbox primary');
      assert.ok(isOk(await inbox(base, 'forge', s)), 'inbox secondary');
      assert.equal(await inbox(base, 'forge', wrong), 401);
      assert.equal(await activity(base, p), 202, 'activity primary');
      assert.equal(await activity(base, s), 202, 'activity secondary');
      assert.equal(await activity(base, wrong), 401);
    });
  });
  test(`${name}: /emit assistant primary, secondary, wrong key`, async () => {
    const p = key(), s = key(), wrong = key();
    await withServer({ assistant: shape(p, s) }, async base => {
      assert.ok(isOk(await emit(base, p)), 'emit primary');
      assert.ok(isOk(await emit(base, s)), 'emit secondary');
      assert.equal(await emit(base, wrong), 401);
    });
  });
}

test('object {primary} only: primary matches, another key does not', async () => {
  const p = key(), wrong = key();
  await withServer({ forge: { primary: sha(p) }, assistant: { primary: sha(p) } }, async base => {
    assert.ok(isOk(await inbox(base, 'forge', p)));
    assert.equal(await inbox(base, 'forge', wrong), 401);
    assert.equal(await activity(base, p), 202);
    assert.ok(isOk(await emit(base, p)));
    assert.equal(await emit(base, wrong), 401);
  });
});

test('single-key array [primary] matches', async () => {
  const p = key();
  await withServer({ forge: [sha(p)] }, async base => {
    assert.ok(isOk(await inbox(base, 'forge', p)));
  });
});

test('a secondary key of one seat does not open another seat', async () => {
  const fp = key(), fs2 = key(), cp = key();
  await withServer({ forge: [sha(fp), sha(fs2)], critic: sha(cp) }, async base => {
    assert.ok([401, 403].includes(await inbox(base, 'critic', fs2)), 'forge secondary denied on critic inbox');
    assert.ok(isOk(await inbox(base, 'critic', cp)));
  });
});

test('malformed entries fail closed and do not weaken a valid sibling or another seat', async () => {
  const good = key(), p = key(), s = key(), other = key();
  const up = sha(good).toUpperCase();
  const cases = {
    'uppercase hex string': up,
    'short string': sha(good).slice(0, 63),
    'non-hex string': 'z'.repeat(64),
    'empty string': '',
    'raw key as string': good,
    'null': null,
    'number': 12345,
    'boolean': true,
    'empty array': [],
    'array of malformed': [up, 'abc', null, 7].slice(0, 2),
    'array with >2 items': [sha(p), sha(s), sha(other)],
    'object empty': {},
    'object malformed primary only': { primary: up },
    'object wrong field names': { key: sha(good), hash: sha(good) },
    'object null values': { primary: null, secondary: null },
  };
  for (const [name, entry] of Object.entries(cases)) {
    await withServer({ forge: entry, critic: sha(other), assistant: entry }, async base => {
      for (const tok of [good, p, '']) {
        assert.equal(await inbox(base, 'forge', tok), 401, `${name}: inbox accepted ${JSON.stringify(tok)}`);
        if (tok) assert.equal(await activity(base, tok), 401, `${name}: activity accepted ${JSON.stringify(tok)}`);
        if (tok) assert.equal(await emit(base, tok), 401, `${name}: emit accepted ${JSON.stringify(tok)}`);
      }
      assert.ok(isOk(await inbox(base, 'critic', other)), `${name}: valid critic key still works`);
    });
  }
});

test('a malformed item beside a valid one is dropped; the valid key still works', async () => {
  const p = key(), s = key();
  const entries = [
    [sha(p), sha(s).toUpperCase()],
    [null, sha(p)],
    { primary: 'nope', secondary: sha(p) },
    { primary: sha(p), secondary: 42 },
  ];
  for (const entry of entries) {
    await withServer({ forge: entry }, async base => {
      assert.ok(isOk(await inbox(base, 'forge', p)), JSON.stringify(entry));
      assert.equal(await inbox(base, 'forge', s), 401, JSON.stringify(entry));
      assert.equal(await inbox(base, 'forge', sha(s).toUpperCase()), 401);
    });
  }
});

test('every SEAT_KEYS reader goes through seatKeyMatch', () => {
  const src = fs.readFileSync(path.join(APP, 'server.mjs'), 'utf8');
  const uses = [...src.matchAll(/SEAT_KEY_HASH(?:\.[a-z]+|\[[a-z]+\])/g)];
  assert.equal(uses.length, 3, uses.map(m => m[0]).join(','));
  for (const m of uses) assert.match(src.slice(Math.max(0, m.index - 60), m.index + 200), /seatKeyMatch\(/, m[0]);
  assert.doesNotMatch(src, /typeof \w+ === 'string' && \/\^\[0-9a-f\]\{64\}\$\/\.test\(\w+\) && safeEq\(h,/);
});
