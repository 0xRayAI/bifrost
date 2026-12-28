// Teleport relay: seat-authenticated streaming upload, download, delete and TTL.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clockEnv } from './clock-env.mjs';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const key = () => 'k-' + crypto.randomBytes(12).toString('hex');
const keys = { forge: key(), forge2: key(), critic: key(), critic2: key(), assistant: key(), feed: key() };
const CAP = 256 * 1024;

function start(extra = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'teleport-relay-'));
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    cwd: APP,
    env: {
      ...clockEnv(),
      PORT: '0', PATH: process.env.PATH, COLLECTOR: 'off', SERVER_ROUTING: 'off', MESH_DATA_DIR: data,
      LIVE_PUBLIC: '1', LIVE_SEAT_IDS: 'forge,critic,assistant',
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'), INGEST_SECRET: crypto.randomBytes(32).toString('hex'),
      ARCH1_LAUNCH_ENABLED: '0',
      SEAT_KEYS: JSON.stringify({
        forge: [sha(keys.forge), sha(keys.forge2)],
        critic: { primary: sha(keys.critic), secondary: sha(keys.critic2) },
        assistant: sha(keys.assistant),
      }),
      FEED_READ_KEY: sha(keys.feed),
      TELEPORT_MAX_BYTES: String(CAP),
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', d => { logs += d; });
  child.stderr.on('data', d => { logs += d; });
  const baseOf = () => { const m = /listening on :(\d+)/.exec(logs); return m ? 'http://127.0.0.1:' + m[1] : null; };
  const ready = (async () => {
    for (let i = 0; i < 300; i++) {
      const base = baseOf();
      try { if (base && (await fetch(base + '/healthz')).ok) return; } catch { /* not up */ }
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('healthz did not come up\n' + logs);
  })();
  const dir = path.join(data, 'teleport');
  return {
    child, data, dir, ready,
    get base() { return baseOf(); },
    logs: () => logs,
    files: () => fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [],
  };
}

async function stop(srv) {
  if (!srv) return;
  const child = srv.child;
  if (child.exitCode == null && child.signalCode == null) {
    const done = new Promise(r => child.once('exit', r));
    child.kill();
    await done;
  }
  fs.rmSync(srv.data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('condition not met in time');
}

// Raw HTTP keeps the path exactly as given and supports chunked and unfinished uploads.
function raw(srv, method, pathname, { token = keys.forge, headers = {}, body = null, chunks = null } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (token != null) h.Authorization = 'Bearer ' + token;
    if (body != null) h['Content-Length'] = body.length;
    const req = http.request(srv.base + pathname, { method, headers: h, agent: false });
    req.setTimeout(10000, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.on('response', res => {
      const parts = [];
      res.on('data', d => parts.push(d));
      res.on('end', () => {
        const buf = Buffer.concat(parts);
        resolve({ status: res.statusCode, headers: res.headers, body: buf, req });
        if (chunks) req.destroy();
      });
      res.on('error', reject);
    });
    if (chunks) {
      (async () => {
        for (const c of chunks) {
          if (req.destroyed) return;
          req.write(c);
          await new Promise(r => setTimeout(r, 20));
        }
        if (!req.destroyed) req.end();
      })().catch(reject);
      return;
    }
    req.end(body == null ? undefined : body);
  });
}

function openUpload(srv, chunk) {
  const req = http.request(srv.base + '/teleport', {
    method: 'POST', agent: false,
    headers: { Authorization: 'Bearer ' + keys.forge, 'Transfer-Encoding': 'chunked' },
  });
  req.on('error', () => {});
  req.write(chunk);
  return req;
}

let srv;
before(async () => { srv = start(); await srv.ready; });
after(async () => { await stop(srv); });

async function put(body = crypto.randomBytes(1024), headers = {}, s = srv) {
  return raw(s, 'POST', '/teleport', { body, headers });
}

test('all three routes reject missing, wrong and feed-only keys with 401', async () => {
  const id = crypto.randomUUID();
  const beforeFiles = srv.files();
  for (const token of [null, 'wrong', keys.feed]) {
    for (const [method, p] of [['POST', '/teleport'], ['GET', '/teleport/' + id], ['DELETE', '/teleport/' + id]]) {
      const r = await raw(srv, method, p, { token, body: method === 'POST' ? Buffer.from('x') : null });
      assert.equal(r.status, 401, method + ' ' + p);
    }
  }
  assert.deepEqual(srv.files(), beforeFiles);
});

test('upload and download roundtrip preserves bytes and sha256; another seat can read', async () => {
  const body = crypto.randomBytes(CAP);   // exactly at the cap is allowed
  const r = await put(body, { 'X-Teleport-Sha256': sha(body) });
  assert.equal(r.status, 201, r.body.toString());
  const out = JSON.parse(r.body);
  assert.match(out.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(out.sha256, sha(body));
  assert.equal(out.bytes, body.length);
  const ttl = Date.parse(out.expiresAt) - Date.now();
  assert.ok(ttl > 23 * 3600_000 && ttl <= 24 * 3600_000);
  assert.deepEqual(srv.files().filter(f => f.startsWith(out.id)), [out.id + '.bin', out.id + '.json']);

  for (const token of [keys.forge2, keys.critic, keys.critic2, keys.assistant]) {
    const g = await raw(srv, 'GET', '/teleport/' + out.id, { token });
    assert.equal(g.status, 200);
    assert.equal(g.headers['x-teleport-sha256'], out.sha256);
    assert.equal(sha(g.body), out.sha256);
    assert.equal(g.headers['cache-control'], 'no-store');
  }
  const listing = await raw(srv, 'GET', '/teleport');
  assert.equal(listing.status, 405);
  assert.ok(!listing.body.toString().includes(out.id));

  const logs = srv.logs().split('\n').filter(l => l.startsWith('teleport ')).join('\n');
  assert.ok(logs.includes(out.id));
  assert.ok(logs.includes(out.sha256));
  for (const k of Object.values(keys)) assert.ok(!srv.logs().includes(k));
  assert.ok(!/authorization|bearer/i.test(logs));
  assert.equal((await raw(srv, 'DELETE', '/teleport/' + out.id)).status, 200);
});

test('chunked upload streams to disk', async () => {
  const body = crypto.randomBytes(4096);
  const r = await raw(srv, 'POST', '/teleport', { chunks: [body.subarray(0, 1000), body.subarray(1000)] });
  assert.equal(r.status, 201, r.body.toString());
  const out = JSON.parse(r.body);
  assert.equal(out.sha256, sha(body));
  assert.equal((await raw(srv, 'DELETE', '/teleport/' + out.id)).status, 200);
});

test('413 for Content-Length over the cap and for chunked overflow; partial files are removed', async () => {
  const beforeFiles = srv.files();
  const declared = await raw(srv, 'POST', '/teleport', { body: Buffer.alloc(CAP + 1, 1) });
  assert.equal(declared.status, 413);

  // Reject on the declared length without waiting for the body.
  const early = await new Promise((resolve, reject) => {
    const req = http.request(srv.base + '/teleport', {
      method: 'POST', agent: false,
      headers: { Authorization: 'Bearer ' + keys.forge, 'Content-Length': String(CAP + 1) },
    });
    req.on('error', reject);
    req.on('response', res => { res.resume(); res.on('end', () => { resolve(res.statusCode); req.destroy(); }); });
    req.flushHeaders();
  });
  assert.equal(early, 413);

  const chunked = await raw(srv, 'POST', '/teleport', {
    chunks: [Buffer.alloc(CAP / 2, 2), Buffer.alloc(CAP / 2, 3), Buffer.alloc(1, 4)],
  });
  assert.equal(chunked.status, 413);
  await until(() => JSON.stringify(srv.files()) === JSON.stringify(beforeFiles));
});

test('bad ids are rejected and cannot traverse paths', async () => {
  for (const id of ['not-a-uuid', '..%2F..%2Fserver.mjs', crypto.randomUUID().toUpperCase(), crypto.randomUUID() + '.bin', '']) {
    for (const method of ['GET', 'DELETE']) {
      const r = await raw(srv, method, '/teleport/' + id);
      assert.equal(r.status, 400, method + ' ' + id);
    }
  }
  // Send dot segments verbatim; HTTP client libraries normalize them.
  for (const id of ['..', '%2e%2e', '../server.mjs']) {
    const status = await new Promise((resolve, reject) => {
      const u = new URL(srv.base);
      const sock = net.connect(Number(u.port), u.hostname, () => {
        sock.write('GET /teleport/' + id + ' HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ' + keys.forge + '\r\nConnection: close\r\n\r\n');
      });
      let data = '';
      sock.on('data', d => { data += d; });
      sock.on('end', () => resolve(Number(data.split(' ')[1])));
      sock.on('error', reject);
    });
    assert.equal(status, 400, id);
  }
  assert.equal((await raw(srv, 'GET', '/teleport/' + crypto.randomUUID())).status, 404);
});

test('delete wipes the bundle and a later get is 404', async () => {
  const r = await put();
  assert.equal(r.status, 201);
  const { id } = JSON.parse(r.body);
  assert.equal((await raw(srv, 'DELETE', '/teleport/' + id, { token: keys.critic })).status, 200);
  assert.equal(srv.files().filter(f => f.startsWith(id)).length, 0);
  assert.equal((await raw(srv, 'GET', '/teleport/' + id)).status, 404);
  assert.equal((await raw(srv, 'DELETE', '/teleport/' + id)).status, 404);
});

test('sha256 mismatch is rejected and leaves nothing on disk', async () => {
  const beforeFiles = srv.files();
  const r = await put(Buffer.from('bundle'), { 'X-Teleport-Sha256': sha('different') });
  assert.equal(r.status, 422);
  const bad = await put(Buffer.from('bundle'), { 'X-Teleport-Sha256': 'nope' });
  assert.equal(bad.status, 400);
  assert.deepEqual(srv.files(), beforeFiles);
});

test('client abort removes the partial upload', async () => {
  const beforeFiles = srv.files();
  const req = openUpload(srv, Buffer.alloc(4096, 7));
  await until(() => srv.files().some(f => f.endsWith('.part') && fs.statSync(path.join(srv.dir, f)).size > 0));
  req.destroy();
  await until(() => JSON.stringify(srv.files()) === JSON.stringify(beforeFiles));
});

test('TTL timer deletes bundles without access; expired access is not served', async () => {
  const s = start({ TELEPORT_TTL_MS: '1500' });
  try {
    await s.ready;
    const r = await put(Buffer.from('short lived'), {}, s);
    assert.equal(r.status, 201, r.body.toString());
    const out = JSON.parse(r.body);
    assert.equal((await raw(s, 'GET', '/teleport/' + out.id)).status, 200);
    await until(() => s.files().length === 0);
    const g = await raw(s, 'GET', '/teleport/' + out.id);
    assert.ok([404, 410].includes(g.status));
  } finally { await stop(s); }
});

test('expired bundle is deleted on access and TTL cannot exceed 24 hours', async () => {
  const s = start({ TELEPORT_TTL_MS: String(48 * 3600_000), TELEPORT_MAX_BYTES: String(200 * 1024 * 1024) });
  try {
    await s.ready;
    const r = await put(Buffer.from('expires'), {}, s);
    assert.equal(r.status, 201, r.body.toString());
    const out = JSON.parse(r.body);
    assert.ok(Date.parse(out.expiresAt) - Date.now() <= 24 * 3600_000);

    const metaFile = path.join(s.dir, out.id + '.json');
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    meta.createdAt = Date.now() - 25 * 3600_000;
    meta.expiresAt = meta.createdAt + 24 * 3600_000;
    fs.writeFileSync(metaFile, JSON.stringify(meta));
    const g = await raw(s, 'GET', '/teleport/' + out.id);
    assert.ok([404, 410].includes(g.status));
    assert.deepEqual(s.files(), []);

    const status = await new Promise((resolve, reject) => {
      const req = http.request(s.base + '/teleport', {
        method: 'POST', agent: false,
        headers: { Authorization: 'Bearer ' + keys.forge, 'Content-Length': String(100 * 1024 * 1024 + 1) },
      });
      req.on('error', reject);
      req.on('response', res => { res.resume(); res.on('end', () => { resolve(res.statusCode); req.destroy(); }); });
      req.flushHeaders();
    });
    assert.equal(status, 413);
  } finally { await stop(s); }
});

test('aggregate storage cap: 507 on declared and streamed overflow; stored bundles count; delete frees space', async () => {
  const total = 3 * 1024;
  const s = start({ TELEPORT_MAX_BYTES: String(4 * 1024), TELEPORT_MAX_TOTAL_BYTES: String(total) });
  try {
    await s.ready;
    const a = await put(crypto.randomBytes(2048), {}, s);
    assert.equal(a.status, 201, a.body.toString());
    const { id } = JSON.parse(a.body);
    const filesBefore = s.files();

    // Content-Length that would cross the total is rejected before any write.
    const declared = await put(crypto.randomBytes(2048), {}, s);
    assert.equal(declared.status, 507);
    assert.deepEqual(s.files(), filesBefore);

    // A chunked upload is cut off mid-stream when it crosses the total.
    const chunked = await raw(s, 'POST', '/teleport', {
      chunks: [Buffer.alloc(512, 1), Buffer.alloc(512, 2), Buffer.alloc(512, 3)],
    });
    assert.equal(chunked.status, 507);
    await until(() => JSON.stringify(s.files()) === JSON.stringify(filesBefore));

    // Under the total still works, and deleting frees space for a larger one.
    const small = await put(crypto.randomBytes(1024), {}, s);
    assert.equal(small.status, 201, small.body.toString());
    assert.equal((await raw(s, 'DELETE', '/teleport/' + id)).status, 200);
    const again = await put(crypto.randomBytes(2048), {}, s);
    assert.equal(again.status, 201, again.body.toString());
  } finally { await stop(s); }
});

test('aggregate cap counts bundles already on disk at startup and in-flight uploads', async () => {
  const s = start({ TELEPORT_MAX_BYTES: String(4 * 1024), TELEPORT_MAX_TOTAL_BYTES: String(3 * 1024) });
  let open = null;
  try {
    await s.ready;
    open = openUpload(s, Buffer.alloc(2048, 9));
    await until(() => s.files().some(f => f.endsWith('.part') && fs.statSync(path.join(s.dir, f)).size >= 2048));
    const r = await put(crypto.randomBytes(2048), {}, s);
    assert.equal(r.status, 507);
  } finally { if (open) open.destroy(); }
  // Restart on the same volume: the stored bundle still counts toward the total.
  try {
    await until(() => !s.files().some(f => f.endsWith('.part')));
    const a = await put(crypto.randomBytes(2048), {}, s);
    assert.equal(a.status, 201, a.body.toString());
    s.child.kill();
    await new Promise(r => s.child.once('exit', r));
    const s2 = start({ MESH_DATA_DIR: s.data, TELEPORT_MAX_BYTES: String(4 * 1024), TELEPORT_MAX_TOTAL_BYTES: String(3 * 1024) });
    try {
      await s2.ready;
      assert.equal((await put(crypto.randomBytes(2048), {}, s2)).status, 507);
    } finally { await stop(s2); }
  } finally { await stop(s); }
});

test('concurrent upload cap returns 429 and frees the slot when an upload ends', async () => {
  const s = start({ TELEPORT_MAX_UPLOADS: '2' });
  const open = [];
  try {
    await s.ready;
    open.push(openUpload(s, Buffer.alloc(64, 1)), openUpload(s, Buffer.alloc(64, 2)));
    await until(() => s.files().filter(f => f.endsWith('.part')).length === 2);
    const before = s.files();
    const r = await put(Buffer.from('third'), {}, s);
    assert.equal(r.status, 429);
    assert.deepEqual(s.files(), before);
    open.shift().destroy();
    await until(() => s.files().filter(f => f.endsWith('.part')).length === 1);
    const ok = await put(Buffer.from('third'), {}, s);
    assert.equal(ok.status, 201, ok.body.toString());
  } finally { for (const o of open) o.destroy(); await stop(s); }
});

test('authenticated uploads outlive the general request timeout; other requests do not', async () => {
  const { createTeleportRelay } = await import('../teleport-relay.mjs');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'teleport-timeout-'));
  const relay = createTeleportRelay({
    env: { MESH_DATA_DIR: data },
    authenticate: req => req.headers.authorization === 'Bearer test' ? 'forge' : null,
    json: (req, res, status, obj, extra = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extra });
      res.end(JSON.stringify(obj));
    },
    log: () => {},
  });
  const server = http.createServer({ connectionsCheckingInterval: 100 }, (req, res) => {
    if (req.url === '/teleport') return relay.handle(req, res);
    req.on('end', () => res.end('ok'));
    req.resume();
  });
  server.requestTimeout = 200;
  server.headersTimeout = 200;
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const sendSlow = (pathname, token) => new Promise(resolve => {
    const headers = token ? { Authorization: 'Bearer ' + token } : {};
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: pathname, headers, agent: false }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve('error'));
    req.write('abc');
    setTimeout(() => { if (!req.destroyed) req.end('def'); }, 800);
  });
  try {
    const [teleport, other] = await Promise.all([sendSlow('/teleport', 'test'), sendSlow('/other', null)]);
    assert.equal(teleport, 201);
    assert.equal(other, 408);
  } finally {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
