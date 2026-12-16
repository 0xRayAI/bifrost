// Board and login pages must use the shipped favicon, and gated /favicon.ico
// must not return the login HTML.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(APP, 'public', 'index.html'), 'utf8');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

function start(data, extra = {}) {
  const child = spawn(process.execPath, [path.join(APP, 'server.mjs')], {
    env: {
      PORT: '0',
      MESH_PASSWORD: 'pw-' + crypto.randomBytes(4).toString('hex'),
      SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
      INGEST_SECRET: crypto.randomBytes(32).toString('hex'),
      PATH: process.env.PATH,
      MESH_DATA_DIR: data,
      COLLECTOR: 'off',
      ...extra,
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

test('board page links to the shipped favicon, not a blank data URI', () => {
  assert.equal(html.includes('href="data:,"'), false);
  assert.match(html, /<link\s+rel="icon"\s+href="\/favicon\.png">/);
});

test('gated board serves the favicon without a session, and the login page links to it', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-favicon-'));
  const srv = start(data, { LIVE_PUBLIC: '0' });
  try {
    await srv.ready;
    const login = await fetch(srv.base + '/', { redirect: 'manual' });
    assert.equal(login.status, 401);
    const loginHtml = await login.text();
    assert.match(loginHtml, /<link\s+rel="icon"\s+href="\/favicon\.png">/);
    assert.equal(loginHtml.includes('href="data:,"'), false);

    for (const p of ['/favicon.ico', '/favicon.png']) {
      const res = await fetch(srv.base + p);
      assert.equal(res.status, 200, p + ' status');
      assert.match(res.headers.get('content-type') || '', /image\/png/);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.ok(buf.length > 0, p + ' empty');
      assert.ok(buf.subarray(0, 4).equals(PNG), p + ' not a png');
    }

    // Only GET and HEAD reach the favicon. Another method gets the 405 guard.
    const head = await fetch(srv.base + '/favicon.png', { method: 'HEAD' });
    assert.equal(head.status, 200);
    const post = await fetch(srv.base + '/favicon.png', { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
  } finally {
    await stop(srv.child);
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
});
