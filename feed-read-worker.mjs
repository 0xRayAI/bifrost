// Read the collector feed off the server thread. A pass rewrites the file even when no event changed
// (generated_at and the board clock move). Parsing that file on the request thread makes /healthz sit silent.
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import crypto from 'node:crypto';

// Same newest-window rule as collector/feed_cap.py. The live document is this
// window. A full-history file must not become the resident set.
export function feedCap(env = process.env) {
  const n = Number(env.LIVE_FEED_CAP);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 2000;
}

export function newestEvents(events, cap) {
  if (!Array.isArray(events) || !(cap > 0) || events.length <= cap) return Array.isArray(events) ? events : [];
  return events.map((e, i) => ({ e, i })).sort((a, b) => {
    const ta = typeof a.e?.t_ct === 'string' ? a.e.t_ct : '';
    const tb = typeof b.e?.t_ct === 'string' ? b.e.t_ct : '';
    if (ta < tb) return -1;
    if (ta > tb) return 1;
    const ia = String(a.e?.id ?? '');
    const ib = String(b.e?.id ?? '');
    if (ia < ib) return -1;
    if (ia > ib) return 1;
    return a.i - b.i;
  }).slice(-cap).map((row) => row.e);
}

function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

if (parentPort) {
  try {
    const raw = fs.readFileSync(workerData.file, 'utf8');
    const st = fs.statSync(workerData.file);
    const f = JSON.parse(raw);
    const sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (!f || typeof f !== 'object' || Array.isArray(f) || !Array.isArray(f.events) || f.events.length > 200000) {
      parentPort.postMessage({ ok: false, error: 'invalid', sig });
    } else {
      const kept = newestEvents(f.events, feedCap());
      f.events = kept;
      if (typeof f.event_count === 'number') f.event_count = kept.length;
      const h = crypto.createHash('sha1');
      for (const e of kept) h.update(stable(e));
      h.update('\n');
      const eventHash = h.digest('hex') + ':' + kept.length;
      const same = !!workerData.prevHash && workerData.prevHash === eventHash;
      if (same) {
        const header = {};
        for (const k of Object.keys(f)) if (k !== 'events' && k !== 'cursor') header[k] = f[k];
        parentPort.postMessage({ ok: true, same: true, eventHash, header, sig, mtimeMs: st.mtimeMs });
      } else {
        parentPort.postMessage({ ok: true, same: false, eventHash, feed: f, sig, mtimeMs: st.mtimeMs });
      }
    }
  } catch {
    parentPort.postMessage({ ok: false, error: 'read' });
  }
}
