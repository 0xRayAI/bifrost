import { DEFERRED_LABEL, deferredText, hasDeferredGate, releasedVersions } from './wave-schedule.mjs';
// Reconcile the server-owned board with GitHub. Packet cards can outlive the feed window
// or belong to a repository the collector does not poll.
const CLOSE = new Set(['merged', 'pr_close', 'issue_close', 'pr_closed', 'issue_closed', 'closed']);
const REOPEN = new Set(['reopen', 'pr_reopen', 'issue_reopen', 'reopened']);
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DAY = 86400000;
// #189/#191: deferred-backlog mark (line-anchored "Priority: backlog, after v5" or a backlog label). One rule, in wave-schedule.mjs.
export function githubDeferred(d, released = []) {
  if (!d || typeof d !== 'object') return false;
  const labels = Array.isArray(d.labels) ? d.labels.map((l) => typeof l === 'string' ? l : String(l && l.name || '')) : [];
  if (labels.some((l) => DEFERRED_LABEL.test(l.trim()))) return true;
  return deferredText(d.body, released);
}

const ms = value => {
  const t = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(t) && t > 0 ? t : 0;
};

export function githubRef(repo, number) {
  const r = String(repo || '').trim().toLowerCase();
  const n = Number(number);
  if (!REPO.test(r) || r.split('/').some(p => p === '.' || p === '..') || !Number.isSafeInteger(n) || n < 1) return null;
  return { repo: r, number: n, key: r + '#' + n };
}

export function githubCardRef(card) {
  if (!card || typeof card !== 'object' || card.pinned) return null;
  if (card.kind === 'plan' || card.kind === 'wave') return null;
  if (card.kind === 'source' && card.source !== 'github') return null;
  const key = String(card.key || '');
  const packet = card.born === 'packet' || key.toLowerCase().startsWith('packet:');
  if (!packet && !['issue', 'pr', 'source'].includes(card.kind) && !(card.wave && card.repo)) return null;
  const at = key.lastIndexOf('#');
  if (at > 0 && card.kind !== 'source') {
    const fromKey = githubRef(key.slice(0, at), key.slice(at + 1));
    if (fromKey) return fromKey;
  }
  if (key.toLowerCase().startsWith('packet:') && !card.number) return null;
  return githubRef(card.repo, card.number);
}

export function feedCardStates(events) {
  const states = new Map();
  for (const e of events || []) {
    if (!e || e.number == null) continue;
    let closed, t;
    if (CLOSE.has(e.kind)) {
      closed = true; t = ms(e.t_ct);
    } else if (REOPEN.has(e.kind)) {
      closed = false; t = ms(e.t_ct);
    } else if ((e.kind === 'pr_open' || e.kind === 'issue_open') && e.pr_state === 'closed' && ms(e.closed_at)) {
      // The open event keeps its creation time; closed_at is the latest state GitHub returned.
      closed = true; t = ms(e.closed_at);
    } else continue;
    const ref = githubRef(e.repo, e.number);
    if (!ref) continue;
    const prev = states.get(ref.key);
    const merged = e.kind === 'merged' || (closed && !!e.merged_at);
    if (!prev || t > prev.t || (t === prev.t && (closed || !prev.closed))) {
      states.set(ref.key, { closed, t, merged: merged || !!(closed && prev && prev.closed && prev.merged) });
    } else if (merged && prev.closed && t === prev.t) {
      prev.merged = true;
    }
  }
  return states;
}

/** Combine feed transitions with direct GitHub observations. A later reopen wins. */
export function resolvedCardState(key, feed, direct) {
  const f = feed.get(key);
  const d = direct.get(key);
  if (!d) return f || null;
  if (!f) return d;
  if (d.closed) {
    if (!f.closed && f.t > d.t) return f;
    if (f.closed) return { ...d, merged: !!(d.merged || f.merged) };
    return d;
  }
  if (f.closed && f.t > d.observedAt) return f;
  if (!f.closed) return f;
  return d;
}

export function isActiveCard(card) {
  return !!card && card.state !== 'closed' && card.state !== 'merged' && card.stage !== 'done';
}

/** Close active cards GitHub reports closed. Old closed cards and packet cards leave the board. */
export function closeGithubCards(cards, stateOf, now = Date.now()) {
  const out = [], closed = [];
  for (const card of cards || []) {
    const ref = githubCardRef(card);
    const state = ref && isActiveCard(card) ? stateOf(ref.key) : null;
    if (!state || !state.closed) { out.push(card); continue; }
    const t = state.t || now;
    const next = {
      ...card, state: 'closed', stage: 'done', closed_t: t, stall: false,
      verb: state.merged ? 'merged' : 'closed',
    };
    delete next.nudge_to; delete next.nudge_via; delete next.hold;
    closed.push({ before: card, after: next });
    const packet = card.born === 'packet' || String(card.key || '').toLowerCase().startsWith('packet:');
    if (!packet && now - t <= DAY) out.push(next);
  }
  return { cards: out, closed };
}

/**
 * Read GitHub state for the given references. Only an explicit item response changes state:
 * a missing item, a failed page, or a rate limit leaves the card as it is.
 */
export function createGithubCardReader({ api, token, fetchImpl = (...args) => fetch(...args), now = () => Date.now() }) {
  const root = String(api || 'https://api.github.com').replace(/\/$/, '');
  const cache = new Map();
  let backoffUntil = 0;

  async function request(path, anonymous = false) {
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'Bifrost' };
    if (!anonymous && token()) headers.Authorization = 'Bearer ' + token();
    const cacheKey = (anonymous ? 'anon:' : 'auth:') + path;
    const cached = cache.get(cacheKey);
    if (cached) headers['If-None-Match'] = cached.etag;
    const res = await fetchImpl(root + path, { headers, signal: AbortSignal.timeout(10000) });
    if (res.status === 304 && cached) return { status: 200, data: cached.data, next: cached.next };
    if (res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.get('retry-after')))) {
      const retry = Number(res.headers.get('retry-after')) * 1000;
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      backoffUntil = Math.max(now() + 60000, retry ? now() + retry : 0, reset || 0);
      return { status: res.status, data: null };
    }
    if (!res.ok) return { status: res.status, data: null };
    const data = await res.json();
    const next = /rel="next"/.test(res.headers.get('link') || '');
    const etag = res.headers.get('etag');
    if (etag && path.includes('?state=open')) {
      if (cache.size >= 200) cache.delete(cache.keys().next().value);
      cache.set(cacheKey, { etag, data, next });
    }
    return { status: 200, data, next };
  }

  async function get(path) {
    if (now() < backoffUntil) return { status: 0, data: null };
    try {
      const res = await request(path);
      // A fine-grained token may not cover a public repository owned by another account.
      if ((res.status === 403 || res.status === 404) && token() && now() >= backoffUntil) return await request(path, true);
      return res;
    } catch {
      return { status: 0, data: null };
    }
  }

  // #192: published releases decide whether a Post-<version> gate is still closed. Read only when a gated issue is seen.
  const releaseCache = new Map();
  async function releasedFor(ref, d) {
    if (!d || !hasDeferredGate(d.body)) return [];
    const repo = String(ref.repo || '').toLowerCase();
    const cached = releaseCache.get(repo);
    if (cached && now() - cached.at < 5 * 60000) return cached.promise;
    const promise = (async () => {
      try {
        const res = await get('/repos/' + ref.repo + '/releases?per_page=100');
        if (res.status === 200 && Array.isArray(res.data)) return releasedVersions(res.data);
      } catch { /* unknown release state keeps the gate closed */ }
      return cached ? cached.promise : [];
    })();
    releaseCache.set(repo, { at: now(), promise });
    return promise;
  }

  async function item(ref) {
    const started = now();
    const res = await get('/repos/' + ref.repo + '/issues/' + ref.number);
    const d = res.data;
    if (res.status !== 200 || !d || typeof d !== 'object' || Number(d.number) !== ref.number) return null;
    if (d.state !== 'open' && d.state !== 'closed') return null;
    const closed = d.state === 'closed';
    const released = closed ? [] : await releasedFor(ref, d);
    return {
      deferred: !closed && githubDeferred(d, released),
      closed,
      t: closed ? (ms(d.closed_at) || ms(d.updated_at) || started) : (ms(d.updated_at) || started),
      observedAt: started,
      merged: closed && !!(d.pull_request && d.pull_request.merged_at),
    };
  }

  async function openList(repo) {
    const open = new Set();
    open.deferred = new Set();
    for (let page = 1; page <= 20; page++) {
      const res = await get('/repos/' + repo + '/issues?state=open&per_page=100&page=' + page);
      if (res.status !== 200 || !Array.isArray(res.data)) return null;
      for (const row of res.data) {
        if (!row || !Number.isSafeInteger(Number(row.number)) || Number(row.number) < 1) return null;
        open.add(Number(row.number));
        const released = await releasedFor({ repo }, row);
        if (githubDeferred(row, released)) open.deferred.add(Number(row.number));
      }
      if (!res.next && res.data.length < 100) return open;
      if (!res.next) return open;
    }
    return null;
  }

  return async function read(refs) {
    const groups = new Map();
    for (const ref of refs) {
      if (!ref) continue;
      if (!groups.has(ref.repo)) groups.set(ref.repo, new Map());
      groups.get(ref.repo).set(ref.key, ref);
    }
    const out = new Map();
    for (const [repo, group] of groups) {
      if (now() < backoffUntil) break;
      const rows = [...group.values()];
      let candidates = rows;
      if (rows.length > 3) {
        const started = now();
        const open = await openList(repo);
        if (!open) continue;
        candidates = [];
        for (const ref of rows) {
          if (open.has(ref.number)) out.set(ref.key, { closed: false, t: started, observedAt: started, merged: false, deferred: open.deferred.has(ref.number) });
          else candidates.push(ref);
        }
      }
      for (const ref of candidates) {
        if (now() < backoffUntil) break;
        const state = await item(ref);
        if (state) out.set(ref.key, state);
      }
    }
    return out;
  };
}
