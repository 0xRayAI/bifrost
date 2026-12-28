// Teleport relay (0xRayAI/xray#1559): authenticated, temporary transport only.
// Secret scanning stays on the boxes in teleport-pack.sh and teleport-verify.sh.
// Never send .key, .pem, .env or other secrets through this relay.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export const TELEPORT_HARD_MAX_BYTES = 100 * 1024 * 1024;
export const TELEPORT_MAX_TTL_MS = 24 * 60 * 60 * 1000;
// The relay shares MESH_DATA_DIR with board state, archive and history, so the
// total it may hold (stored bundles plus in-flight uploads) is capped too.
export const TELEPORT_HARD_MAX_TOTAL_BYTES = 4 * 1024 * 1024 * 1024;
export const TELEPORT_DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
export const TELEPORT_HARD_MAX_UPLOADS = 8;
export const TELEPORT_DEFAULT_MAX_UPLOADS = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FILE = /^([0-9a-f-]{36})\.(bin|json|part|meta\.part)$/;

class RelayError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function bounded(value, max, fallback = max) {
  if (value == null || !/^\d+$/.test(String(value))) return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

export function isTeleportPath(req, p) {
  const raw = String(req.url || '').split('?')[0];
  return p === '/teleport' || p.startsWith('/teleport/') || raw === '/teleport' || raw.startsWith('/teleport/');
}

// The board's general request timeout is 30 seconds. Large bundles may need longer.
// Node has no per-request timeout API, so exempt only authenticated, active Teleport
// uploads from that check, up to Railway's five-minute upload limit. Other requests
// and incomplete headers keep the server's existing timeouts.
const TELEPORT_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const extendedUploads = new WeakMap(); // socket -> { req, deadline }
const extendedServers = new WeakSet();

// Uses Node's internal 'http.server.connections' tracker (checked on Node 24.22.1, the Dockerfile base, and 24.24.0).
// If that internal changes, this is a no-op and the normal 30-second timeout applies.
function extendUploadTimeout(req) {
  const socket = req.socket;
  const server = socket && socket.server;
  if (!server) return () => {};
  const sym = Object.getOwnPropertySymbols(server).find(s => s.description === 'http.server.connections');
  const connections = sym && server[sym];
  if (!connections || typeof connections.expired !== 'function') return () => {};
  if (!extendedServers.has(server)) {
    const original = connections.expired.bind(connections);
    connections.expired = (headersTimeout, requestTimeout) => {
      const now = Date.now();
      return original(headersTimeout, requestTimeout).filter(parser => {
        const e = extendedUploads.get(parser.socket);
        return !(e && parser.incoming === e.req && !e.req.complete && now < e.deadline);
      });
    };
    extendedServers.add(server);
  }
  const entry = { req, deadline: Date.now() + TELEPORT_UPLOAD_TIMEOUT_MS };
  extendedUploads.set(socket, entry);
  return () => {
    if (extendedUploads.get(socket) === entry) extendedUploads.delete(socket);
  };
}

export function createTeleportRelay({ env = process.env, authenticate, json, headers = {}, log = console.log } = {}) {
  const dir = path.join(env.MESH_DATA_DIR || '/data', 'teleport');
  const maxBytes = bounded(env.TELEPORT_MAX_BYTES, TELEPORT_HARD_MAX_BYTES);
  const ttlMs = bounded(env.TELEPORT_TTL_MS, TELEPORT_MAX_TTL_MS);
  const maxTotal = bounded(env.TELEPORT_MAX_TOTAL_BYTES, TELEPORT_HARD_MAX_TOTAL_BYTES, TELEPORT_DEFAULT_MAX_TOTAL_BYTES);
  const maxUploads = bounded(env.TELEPORT_MAX_UPLOADS, TELEPORT_HARD_MAX_UPLOADS, TELEPORT_DEFAULT_MAX_UPLOADS);
  const uploads = new Map();   // id -> { started, reserved, expire() }
  let stored = 0;              // bytes of .bin files on disk; recounted by every sweep
  const inFlight = () => { let n = 0; for (const u of uploads.values()) n += u.reserved; return n; };
  const downloads = new Map(); // id -> Set of read streams
  let timer = null, expiryTimer = null;

  const file = (id, ext) => path.join(dir, id + '.' + ext);
  const remove = f => { try { fs.unlinkSync(f); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
  const iso = t => new Date(t).toISOString();

  function record(event, id, seat, meta = {}) {
    log('teleport ' + JSON.stringify({
      event, id, seat: seat || null,
      sha256: meta.sha256 || null,
      bytes: Number.isFinite(meta.bytes) ? meta.bytes : 0,
      at: iso(Date.now()),
      ...(meta.createdAt ? { createdAt: iso(meta.createdAt) } : {}),
      ...(meta.expiresAt ? { expiresAt: iso(meta.expiresAt) } : {}),
    }));
  }

  function readMeta(id) {
    try {
      const fd = fs.openSync(file(id, 'json'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size > 4096) return null;
        const m = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (!m || m.id !== id || !/^[0-9a-f]{64}$/.test(m.sha256 || '') ||
            !Number.isSafeInteger(m.bytes) || m.bytes < 0 ||
            !Number.isFinite(m.createdAt) || !Number.isFinite(m.expiresAt)) return null;
        m.expiresAt = Math.min(m.expiresAt, m.createdAt + ttlMs, m.createdAt + TELEPORT_MAX_TTL_MS);
        return m;
      } finally { fs.closeSync(fd); }
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ELOOP' || e instanceof SyntaxError) return null;
      throw e;
    }
  }

  function wipe(id) {
    let size = 0;
    try { size = fs.lstatSync(file(id, 'bin')).size; } catch { /* gone */ }
    const hadBin = remove(file(id, 'bin'));
    if (hadBin) stored = Math.max(0, stored - size);
    const hadMeta = remove(file(id, 'json'));
    for (const s of downloads.get(id) || []) s.destroy(new Error('bundle removed'));
    return hadBin || hadMeta;
  }

  function armExpiry(next) {
    if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
    if (!timer || next == null) return;
    expiryTimer = setTimeout(safeSweep, Math.max(1, Math.min(next - Date.now(), 2147483647)));
    expiryTimer.unref();
  }

  // Synchronous metadata operations keep commit, delete and sweep from interleaving.
  function sweep() {
    let names;
    try { names = fs.readdirSync(dir); }
    catch (e) { if (e.code === 'ENOENT') { armExpiry(null); return; } throw e; }
    const now = Date.now();
    const ids = new Set();
    for (const name of names) {
      const m = FILE.exec(name);
      if (m && UUID.test(m[1])) ids.add(m[1]);
    }
    let next = null;
    const consider = t => { if (next == null || t < next) next = t; };
    for (const [id, u] of uploads) {
      const deadline = u.started + ttlMs;
      if (now >= deadline) u.expire();
      else consider(deadline);
    }
    for (const id of ids) {
      if (uploads.has(id)) continue;
      // Leftovers from a crash or an interrupted upload are never served.
      remove(file(id, 'part'));
      remove(file(id, 'meta.part'));
      const meta = readMeta(id);
      const hasBin = fs.existsSync(file(id, 'bin'));
      if (!meta || !hasBin) {
        if (wipe(id)) record('removed', id, null, meta || {});
      } else if (now >= meta.expiresAt) {
        wipe(id);
        record('expired', id, null, meta);
      } else {
        consider(meta.expiresAt);
      }
    }
    let total = 0;
    for (const id of ids) {
      try { total += fs.lstatSync(file(id, 'bin')).size; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    stored = total;
    armExpiry(next);
  }

  function safeSweep() {
    try { sweep(); }
    catch (e) { log('teleport ' + JSON.stringify({ event: 'sweep_error', code: e && e.code || 'error', at: iso(Date.now()) })); }
  }

  function start() {
    if (timer) return;
    timer = setInterval(safeSweep, Math.min(60_000, ttlMs));
    timer.unref();
    safeSweep();
  }

  function reply(req, res, status, obj, extra = {}) {
    if (res.destroyed || res.writableEnded) return;
    if (!req.complete) {
      // Do not drain an unwanted upload. Close the connection after the response is sent.
      res.once('finish', () => {
        const socket = req.socket;
        setTimeout(() => socket && socket.destroy(), 1000).unref();
      });
      return json(req, res, status, obj, { ...extra, Connection: 'close' });
    }
    return json(req, res, status, obj, extra);
  }

  async function upload(req, res, seat) {
    const cl = req.headers['content-length'];
    if (cl !== undefined) {
      if (!/^\d+$/.test(String(cl))) throw new RelayError(400, 'invalid content-length');
      if (Number(cl) > maxBytes) throw new RelayError(413, 'too large');
    }
    // Aggregate guards run before anything is written.
    if (uploads.size >= maxUploads) throw new RelayError(429, 'too many uploads');
    const declared = cl === undefined ? 0 : Number(cl);
    if (stored + inFlight() + declared > maxTotal) throw new RelayError(507, 'relay storage full');
    const expected = req.headers['x-teleport-sha256'];
    if (expected !== undefined && (typeof expected !== 'string' || !/^[0-9a-fA-F]{64}$/.test(expected)))
      throw new RelayError(400, 'invalid sha256');

    const id = crypto.randomUUID();
    const tmp = file(id, 'part');
    const metaTmp = file(id, 'meta.part');
    const hash = crypto.createHash('sha256');
    let bytes = 0, fh = null, committed = false, expired = false;

    const gone = () => req.aborted || (req.destroyed && !req.complete) || res.destroyed;
    const onClose = () => {
      if (!committed && !res.writableFinished && !req.destroyed && !req.complete) req.destroy();
    };
    res.on('close', onClose);
    const clearExtension = extendUploadTimeout(req);
    let timedOut = false;
    const uploadTimer = setTimeout(() => {
      timedOut = true;
      req.destroy(new RelayError(408, 'upload timed out'));
    }, TELEPORT_UPLOAD_TIMEOUT_MS);
    uploadTimer.unref();
    const entry = {
      started: Date.now(),
      reserved: declared,
      expire() { expired = true; req.destroy(new RelayError(408, 'upload expired')); },
    };
    uploads.set(id, entry);

    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fh = await fs.promises.open(tmp,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      if (gone()) throw new RelayError(400, 'upload aborted');

      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        if (expired) throw new RelayError(408, 'upload expired');
        bytes += chunk.length;
        if (bytes > maxBytes) throw new RelayError(413, 'too large');
        if (bytes > entry.reserved) {
          // A chunked (or longer than declared) upload grows its reservation as it streams.
          const growth = bytes - entry.reserved;
          if (stored + inFlight() + growth > maxTotal) throw new RelayError(507, 'relay storage full');
          entry.reserved = bytes;
        }
        hash.update(chunk);
        let off = 0;
        while (off < chunk.length) {
          const { bytesWritten } = await fh.write(chunk, off, chunk.length - off);
          off += bytesWritten;
        }
      }
      await fh.close();
      fh = null;
      if (expired) throw new RelayError(408, 'upload expired');
      if (timedOut) throw new RelayError(408, 'upload timed out');
      if (!req.complete || gone()) throw new RelayError(400, 'upload aborted');
      if (cl !== undefined && bytes !== Number(cl)) throw new RelayError(400, 'incomplete upload');

      const sha256 = hash.digest('hex');
      if (expected !== undefined && expected.toLowerCase() !== sha256)
        throw new RelayError(422, 'sha256 mismatch');

      const createdAt = Date.now();
      const meta = { id, sha256, bytes, createdAt, expiresAt: createdAt + ttlMs };
      fs.writeFileSync(metaTmp, JSON.stringify(meta), { mode: 0o600, flag: 'wx' });
      fs.renameSync(metaTmp, file(id, 'json'));
      fs.renameSync(tmp, file(id, 'bin'));
      committed = true;
      uploads.delete(id);
      stored += bytes;
      record('stored', id, seat, meta);
      safeSweep();
      return json(req, res, 201, { id, sha256, bytes, expiresAt: iso(meta.expiresAt) }, { 'X-Teleport-Sha256': sha256 });
    } catch (e) {
      if (fh) { try { await fh.close(); } catch { /* already closed */ } fh = null; }
      remove(tmp);
      remove(metaTmp);
      if (!committed) {
        remove(file(id, 'bin'));
        remove(file(id, 'json'));
      }
      record('discarded', id, seat, { bytes });
      if (e instanceof RelayError) throw e;
      if (expired) throw new RelayError(408, 'upload expired');
      if (timedOut) throw new RelayError(408, 'upload timed out');
      if (!req.complete || gone()) throw new RelayError(400, 'upload aborted');
      throw e;
    } finally {
      clearTimeout(uploadTimer);
      clearExtension();
      uploads.delete(id);
      res.off('close', onClose);
    }
  }

  function lookup(id) {
    const meta = readMeta(id);
    if (!meta || !fs.existsSync(file(id, 'bin'))) return null;
    if (Date.now() >= meta.expiresAt) {
      wipe(id);
      record('expired', id, null, meta);
      return 'expired';
    }
    return meta;
  }

  async function download(req, res, id, seat) {
    const meta = lookup(id);
    if (!meta) return reply(req, res, 404, { error: 'not found' });
    if (meta === 'expired') return reply(req, res, 410, { error: 'expired' });
    let fd;
    try { fd = fs.openSync(file(id, 'bin'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
    catch (e) { if (e.code === 'ENOENT') return reply(req, res, 404, { error: 'not found' }); throw e; }
    const stream = fs.createReadStream(null, { fd, autoClose: true, highWaterMark: 64 * 1024 });
    if (!downloads.has(id)) downloads.set(id, new Set());
    downloads.get(id).add(stream);
    try {
      res.writeHead(200, {
        ...headers,
        'Content-Type': 'application/octet-stream',
        'Content-Length': meta.bytes,
        'Content-Disposition': 'attachment; filename="' + id + '.tar.gz"',
        'Cache-Control': 'no-store',
        'X-Teleport-Sha256': meta.sha256,
        'X-Teleport-Expires-At': iso(meta.expiresAt),
      });
      record('download', id, seat, meta);
      await pipeline(stream, res);
    } catch {
      stream.destroy();
      if (!res.destroyed) res.destroy();
    } finally {
      const set = downloads.get(id);
      if (set) { set.delete(stream); if (!set.size) downloads.delete(id); }
    }
  }

  async function handle(req, res) {
    const seat = await authenticate(req);
    if (!seat) return reply(req, res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    try {
      sweep();
      const raw = String(req.url || '').split('?')[0];
      const m = req.method;
      if (raw === '/teleport') {
        if (m !== 'POST') return reply(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
        return await upload(req, res, seat);
      }
      const id = raw.startsWith('/teleport/') ? raw.slice('/teleport/'.length) : '';
      if (!UUID.test(id)) return reply(req, res, 400, { error: 'invalid id' });
      if (m === 'GET') return await download(req, res, id, seat);
      if (m === 'DELETE') {
        const meta = lookup(id);
        if (!meta) return reply(req, res, 404, { error: 'not found' });
        if (meta === 'expired') return reply(req, res, 410, { error: 'expired' });
        wipe(id);
        record('deleted', id, seat, meta);
        return reply(req, res, 200, { ok: true, id });
      }
      return reply(req, res, 405, { error: 'method not allowed' }, { Allow: 'GET, DELETE' });
    } catch (e) {
      if (e instanceof RelayError) return reply(req, res, e.status, { error: e.message });
      log('teleport ' + JSON.stringify({ event: 'error', seat, code: e && e.code || 'error', at: iso(Date.now()) }));
      if (!res.headersSent) return reply(req, res, 500, { error: 'error' });
      res.destroy();
    }
  }

  return { handle, start, sweep };
}
