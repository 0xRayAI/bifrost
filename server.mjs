const TURN_OPEN_MS = (Number(process.env.LIVE_TURN_OPEN_MIN) || 20) * 60000;
const PROMPT_WORK_MS = 10 * 60000;   // a prompt pulse: the seat stays working this long, and the owner is the sender
// Seat -> end time (ms), or 0 for an open turn past TURN_OPEN_MS (full clear).
// An ended turn clears older marks. A newer mark counts only while fresh. A running cloud agent stays.
let turnRelease = new Map();
// Bifrost live mesh: password-gated (or public) static page + in-memory feed (push-only ingest; full or delta, delta polls).
// Node 20, zero dependencies.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { seatPresence, presentSeat, foldSeatTouch, fleetConfigOf, configuredRoster, readWakeOk, writeWakeOk, seatStatus, stampSeatStatus } from './presence.mjs';
import { parseAllowlist, mergeCards, sourceCardsFrom, projectAllowed, validateItem, workEventToItem, cardNoNudge, workItemNewer } from './source.mjs';
import { checkRoutesFromDir, readRoutingMap, createLoginResolver, auditLogins, routingConflictsFromDir } from './routes.mjs';
import { fingerprint, tripwire, createClock, wakeTitle, mutedSeats, selectStallSeats, stallMove, isClockNudge, unackedWorkCount, planStallWakes, loadStallFired, dumpStallFired, applyLineNudge, clearStallFired, keepClosedStall } from './governor.mjs';
import { deliveryNote, waveProgressAt, acceptWaveCards, applyBrief, attachPacketCards, burnQuiet, faceFromGithubIssue, handoffLabel, isPacketBorn, isPlanCard, liveWorkCount, nextWave, packetCardFace, postedCards, restoreHandoffFace, retainSeedCards, resolveWaveSeed, scheduleWaves, waveSeedSource, replenishWaves, dynamicWaveSize, backlogSkipReason } from './wave-schedule.mjs';
import { approvePulsarTransfer, revisePulsarTransfer, DYNAMO_REVISION_LIMIT, DYNAMO_REJECT_HOLD_AFTER, DYNAMO_HOLD_RESUME_MINUTES, raceHoldOf, noteHoldProbe, holdProbeDue, holdExpiryDue, resumeHeldRace, recentApproveSignalIds, noteDynamoRetryScheduled, noteDynamoAsk, deferDynamoRetry, dynamoRetryDue, claimPulsar, noteDynamoError, conferPulsar, emptyPulsar, hammerPulsar, normalizePulsar, onboardPulsarSeats, isLocked as isPulsarLocked, openRiddleRace, passPulsar, settleLockouts, viewPulsar } from './pulsar.mjs';
import { applyCardFields, loadLaneOwners } from './card-fields.mjs';
import { closeGithubCards, createGithubCardReader, feedCardStates, githubCardRef, isActiveCard, resolvedCardState } from './card-reconcile.mjs';
import { createArch1Launch, ARCH1_CANON, cardKeyOf } from './arch1-launch.mjs';
import { configureWorkTrack, acceptCursorWebhook, appendWake, applyCloudOwners, boardCloudAgents, canonSeatToken, cloudIdsAlias, cloudTurnId, deriveTrackFromDir, displaySeat, isPacket, loadSeatAgentMap, openCloudTurns, readJsonl, readWakeRows, safePrUrl, seatForAgentId, stampCloudMesh, stampCriticCloud, stampWorkCards, activityKeepsNudge, mentionedCard, toToken } from './worktrack.mjs';
import { wakeConfig, createWakeState, classifyBatch, gateLine, recordFlush, releaseDue, releaseForTurn, publicStats, fullStats, restoreWakeBook, viewLine, defaultIssueSeat, actorSeat, isStationWake, dumpBreaker, restoreBreaker, trippedCards, loadWoken, dumpWoken, nextLineNudge, releaseWaking, escalateTarget, pickLiveSeat, wakeUnreachable, wakeProbeDue } from './wake-gate.mjs';
import { readWakeFilter, allowWake, owedSeat, commitWake, readyPacket, greenSeen, rememberGreen, dumpGreenHeads, restoreGreenHeads, lineClosed, createCriticHeads } from './wake-filter.mjs';
import { appendDoorbell, criticHeads, loadChatDoorbells, postSeatMessage, seatMessage } from './chat-doorbell.mjs';
const COLLECTOR_DIR_EARLY = () => path.join(path.dirname(fileURLToPath(import.meta.url)), 'collector');
import { initArchive, appendArchive, backfillArchive, readArchive, validArchiveDate, KINDS as ARCHIVE_KINDS, cardHistory, archiveDays, archivedLineBytes, appendTransition, transitionFromEvent, queryTransitions, exportTransitions, archiveRoot, setArchiveSink, foldCardRows, useCardRows, reloadCardRows, adoptFoldedCards, adoptCardBook } from './archive.mjs';
import { openHistory } from './history-store.mjs';
import { oversizedCardDays, compactOversized } from './compact-cards.mjs';
import { creditCiFrom, loadCiNodes } from './ci-credit.mjs';
import { pinnedOrigin } from './origin.mjs';
import { missingHandoffs, hotfixMergeLine, isHotfixTitle, isMergeHandoff, ackMergeRecord, handoffKind, routeHandoff, commitInboxMove } from './handoff.mjs';
import { clockStamp, writeStartAfter } from './chicago-stamp.mjs';
import { shellVersion, SHELL_HEADER } from './shell-version.mjs';
import { createTeleportRelay, isTeleportPath } from './teleport-relay.mjs';
import { CLOCK_MAX_BYTES, createClock as createEarpieceClock, parseSinceTick, validateClock } from './clock.mjs';
import { applySchedule, normalizeFleetMode, normalizeFleetRoute, scheduleBoundary, wakeAllowed } from './fleet-mode.mjs';
import { createBatch } from './pr-batch.mjs';
import { idsToAck, idsToAckOnClose } from './ci-clear.mjs';
import { stationDue } from './station-tick.mjs';
import { loadFleetFace, avatarDirOf } from './fleet-face.mjs';
import { liveLine, backlogOf, nudgeTargets, markShed, settleShed, shedTtlMs, staleSweepIds, stillPostponed } from './inbox-queue.mjs';
import { feedCap, newestEvents } from './feed-read-worker.mjs';
const CI_NODES = loadCiNodes();
const batch = createBatch();

const PORT = process.env.PORT === '0' ? 0 : (Number(process.env.PORT) || 8080);   // PORT=0: the OS picks a free port (tests); the log line names it
// Site mode. Default (no config): GATED = password login + private repos masked on the page, feed and logs.
// PUBLIC = no password, no masking: every repo name shows (build in public). Set by collector/site.json
// ({"public": true, "name": "Bifrost"}, committed for our deploy and copied by deploy.sh) or LIVE_PUBLIC=1|0 (env wins).
function siteConfig(env, dir) {
  let f = {};
  try { const j = JSON.parse(fs.readFileSync(path.join(dir, 'site.json'), 'utf8')); if (j && typeof j === 'object' && !Array.isArray(j)) f = j; } catch {}
  const ev = String(env.LIVE_PUBLIC ?? '').trim().toLowerCase();
  const pub = ['1', 'true', 'yes', 'on'].includes(ev) ? true : ['0', 'false', 'no', 'off'].includes(ev) ? false : f.public === true;
  const name = String(env.LIVE_SITE_NAME || (typeof f.name === 'string' && f.name) || 'Bifrost').replace(/[<>&"']/g, '').slice(0, 60) || 'Bifrost';
  const title = String(env.LIVE_SITE_TITLE || (typeof f.title === 'string' && f.title) || `${name} live mesh`).replace(/[<>&"']/g, '').slice(0, 80);
  return { public: pub, name, title };
}
const SITE = siteConfig(process.env, path.join(path.dirname(fileURLToPath(import.meta.url)), 'collector'));
// Owner-to-lane defaults for cards: collector/card-lanes.json or CARD_LANES_FILE (card-fields.mjs). None means product.
const LANE_OWNERS = loadLaneOwners({ env: process.env, root: path.dirname(fileURLToPath(import.meta.url)) });
const PUBLIC = SITE.public;
const MESH_PASSWORD = process.env.MESH_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const INGEST_SECRET = process.env.INGEST_SECRET || '';
for (const [k, v, min] of [...(PUBLIC ? [] : [['MESH_PASSWORD', MESH_PASSWORD, 1]]), ['SESSION_SECRET', SESSION_SECRET, 32], ['INGEST_SECRET', INGEST_SECRET, 32]]) {
  if (v.length < min) { console.error(`missing or too-short env ${k}; refusing to start`); process.exit(1); }
}
const ORIGIN = pinnedOrigin(process.env);
// Reported ages. They do not gate /healthz (feed_quiet and cards_behind do).
const CARD_STALE_S = Number(process.env.CARD_STALE_S) > 0 ? Number(process.env.CARD_STALE_S) : 600;
const DATA_STALE_S = Number(process.env.DATA_STALE_S) > 0 ? Number(process.env.DATA_STALE_S) : 21600;

// POST /activity auth. Primary: the seat's OWN GitHub App installation token (Builder = app builder-app on org example-org),
// verified against GitHub per token: GraphQL viewer must be the app's bot user (login + pinned id; a PAT or user
// token is a human user, no other app can be that bot) and every repo of the token's installation must belong to the
// org. Verdicts are cached in memory by sha256(token) only; the token itself is never stored or logged.
// Installation-token auth ONLY (the static ACTIVITY_KEY_<SEAT> fallback was removed Oct 9). The token can read nothing here.
const GITHUB_API = process.env.GITHUB_API_URL || 'https://api.github.com';   // overridable for tests only
const GH_SEATS_DEFAULT = [{ seat: 'Builder', bot: 'builder-app[bot]', botId: 100000002, org: 'example-org' }];
// LIVE_GH_SEATS: JSON [{seat, bot, botId, org}] naming each fleet's seat Apps. Unset or invalid keeps the kit example.
function ghSeatsFrom(raw) {
  try { const a = JSON.parse(raw || ''); if (Array.isArray(a) && a.length && a.every(x => x && typeof x.seat === 'string' && typeof x.bot === 'string' && Number.isInteger(x.botId) && typeof x.org === 'string')) return a; } catch {}
  return GH_SEATS_DEFAULT;
}
const GH_SEATS = ghSeatsFrom(process.env.LIVE_GH_SEATS);
const GH_OK_MS = 10 * 60000, GH_BAD_MS = 10 * 60000, GH_CACHE_MAX = 2000;
const ghCache = new Map();     // sha256(token) hex -> { seat | null, exp } or { pending: Promise }
async function ghVerify(tok) {   // -> seat, null (rejected), or throws (GitHub unreachable: caller answers 503)
  if (!/^ghs_[A-Za-z0-9._-]{20,1024}$/.test(tok)) return null;
  const key = crypto.createHash('sha256').update(tok).digest('hex'), now = Date.now();
  const c = ghCache.get(key);
  if (c && c.pending) return c.pending;
  if (c && c.exp > now) return c.seat;
  const pending = (async () => {
    const h = { Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json', 'User-Agent': 'live-board',
      'X-GitHub-Api-Version': '2022-11-28' };
    const g = await fetch(GITHUB_API + '/graphql', { method: 'POST', headers: { ...h, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '{ viewer { login databaseId } }' }), signal: AbortSignal.timeout(6000) });
    if (g.status >= 500) throw new Error('github ' + g.status);
    const v = g.ok ? ((await g.json().catch(() => ({}))).data || {}).viewer : null;
    const m = v && GH_SEATS.find(x => x.bot === v.login && x.botId === v.databaseId);
    if (!m) return null;
    const r = await fetch(GITHUB_API + '/installation/repositories?per_page=100', { headers: h, signal: AbortSignal.timeout(6000) });
    if (r.status >= 500) throw new Error('github ' + r.status);
    if (!r.ok) return null;                       // only installation tokens can list their installation's repos
    const repos = ((await r.json().catch(() => ({}))).repositories) || [];
    return repos.length && repos.every(x => x && x.owner && x.owner.login === m.org) ? m.seat : null;
  })();
  ghCache.set(key, { pending });
  try {
    const seat = await pending;
    ghCache.set(key, { seat, exp: Date.now() + (seat ? GH_OK_MS : GH_BAD_MS) });
    if (ghCache.size > GH_CACHE_MAX) for (const [k, v] of ghCache) if (!v.pending && v.exp <= Date.now()) ghCache.delete(k);
    if (ghCache.size > GH_CACHE_MAX) ghCache.delete(ghCache.keys().next().value);
    return seat;
  } catch (e) { ghCache.delete(key); throw e; }
}
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const COOKIE = 'mesh_session';
const MAX_INGEST = 25 * 1024 * 1024;   // decoded JSON cap (the gzip body is capped at the same size)
const MAX_LOGIN_BODY = 4096;
const RL_MAX = 10, RL_WINDOW_MS = 15 * 60 * 1000;

// ---- static files: whitelist loaded into memory at startup ----
const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
const STATIC = new Map();
for (const f of fs.readdirSync(PUB)) {
  const ext = path.extname(f);
  if (!TYPES[ext]) continue;
  STATIC.set('/' + f, { type: TYPES[ext], body: fs.readFileSync(path.join(PUB, f)) });
}
// Portraits: LIVE_AVATAR_DIR, or config/avatars when that directory exists.
const AVATAR_DIR = avatarDirOf({ env: process.env, root: path.dirname(fileURLToPath(import.meta.url)) });
if (AVATAR_DIR && fs.existsSync(AVATAR_DIR)) for (const f of fs.readdirSync(AVATAR_DIR)) {
  if (/^[a-z0-9._-]+\.png$/i.test(f)) STATIC.set('/avatars/' + f.toLowerCase(), { type: 'image/png', body: fs.readFileSync(path.join(AVATAR_DIR, f)) });
}
if (STATIC.has('/index.html')) STATIC.set('/', STATIC.get('/index.html'));
function shellBody(name) {
  const hit = STATIC.get('/' + name);
  return hit ? hit.body : '';
}
const SHELL_VERSION = shellVersion({
  'index.html': shellBody('index.html'),
  'live.js': shellBody('live.js'),
  'live-config.js': shellBody('live-config.js'),
  'site-config.js': shellBody('site-config.js'),
});

// ---- feed (in memory, delta-capable, two sources merged by event id) ----
// cursor = "<epoch>.<seq>": epoch is random per process (a cold start invalidates every cursor), seq bumps on
// every change. Each event remembers the seq that last changed it, so ?since=<cursor> returns only those.
// Sources: "github" = the Railway collector child (read-only token, file on the volume), "box" = the box pusher
// (POST /ingest, /ingest/delta; box-only signals). Same id in both -> the github copy wins. Each source has its own
// ack cursor "<epoch>_<source>.<n>" so a collector write never invalidates the box pusher's delta base.
const EMPTY_FEED = { title: SITE.title, generated_at: null, event_count: 0, events: [] };
const EPOCH = crypto.randomBytes(6).toString('base64url');
const STARTED = Date.now();
const MAX_REMOVED = 20000;
const BOX_STALE_MS = (Number(process.env.BOX_STALE_S) || 180) * 1000;
let seq = 0, header = {}, floorSeq = 0;
const evs = new Map();          // id -> { e, h, s }  (merged view)
const removed = [];             // [{ id, s }] (ids dropped from the merged view)
let fullDirty = true, feedBody, feedGz, feedEtag;
let activityReady = false;   // activity.jsonl loads later; mergedHeader runs before that
const WINDOW_MIN = Math.max(1, Math.min(1440, Number(process.env.LIVE_WINDOW_MIN) || 15));   // seat 'active' window (minutes)
const SRC_PRIO = ['github', 'box'];
const SRCS = Object.fromEntries(SRC_PRIO.map(n => [n, { evs: new Map(), header: null, seq: 0, at: 0 }]));
let ghRetest = new Set();       // "repo#n" with a GitHub lab retest: the box's merge-queue.md copy is then hidden
const cursor = () => `${EPOCH}.${seq}`;
const srcCursor = n => `${EPOCH}_${n}.${SRCS[n].seq}`;
const evHash = e => crypto.createHash('sha1').update(JSON.stringify(e)).digest('base64url');
function headerOf(f) { const h = {}; for (const k of Object.keys(f)) if (k !== 'events' && k !== 'cursor') h[k] = f[k]; return h; }
function dropId(id) { evs.delete(id); removed.push({ id, s: seq }); if (removed.length > MAX_REMOVED) floorSeq = removed.splice(0, removed.length - MAX_REMOVED).pop().s; }
// Every served event carries a credit (never blank): the collector sets it from logins; anything else (box, Jira, health,
// emitter, older collectors) is credited by its sender node: a roster seat, a human alias (HUMAN_ALIASES), else the github node.
// HUMAN_ALIASES: comma list of alias=Label (e.g. "htafolla=Blaze,lead=Blaze"); default empty, so no human names live in code.
const HUMAN_ALIASES = Object.fromEntries(String(process.env.HUMAN_ALIASES || '').split(',').map(x => x.split('=').map(y => y.trim()))
  .filter(([a, l]) => a && l).map(([a, l]) => [a.toLowerCase(), l]));
let rosterSeats = null;
function creditOf(e) {
  if (typeof e.credit === 'string' && e.credit) return e.credit;
  if (!rosterSeats) { try { rosterSeats = new Set((JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'collector', 'fleet-roster.json'), 'utf8')).seats || []).map(x => String(x).toLowerCase())); } catch { rosterSeats = new Set(); } }
  const named = String(e.seat || '').toLowerCase();
  if (named && named !== 'github') return named;
  const f = String(e.from || '').toLowerCase();
  if (f === 'coord') return cosSeat();
  if (HUMAN_ALIASES[f]) return HUMAN_ALIASES[f];
  return rosterSeats.has(f) ? f : 'github';
}
function upsert(e) { if (!e.credit) e = { ...e, credit: creditOf(e) }; noteGithubWork(e); const h = evHash(e), cur = evs.get(e.id); if (!cur || cur.h !== h) evs.set(e.id, { e, h, s: seq }); }
// Fleet-only (same rule as feed/live_collect.fleet_only): a GitHub-sourced event that shows a login outside the fleet
// map is never served, whichever source sent it (box /ingest included). LIVE_SHOW_UNMAPPED=1 keeps them.
const SHOW_UNMAPPED = process.env.LIVE_SHOW_UNMAPPED === '1';
function unmapped(e) {
  if (SHOW_UNMAPPED) return false;
  const gh = String(e.src_file || '').startsWith('github') || !!e.actor || !!e.author;
  if (!gh) return false;
  if (e.from === 'Others' || e.to === 'Others' || (Array.isArray(e.hops) && e.hops.includes('Others'))) return true;
  return e.external === 'upstream' && !!e.actor && e.from === 'Upstream';
}
// CI is not work: check runs, suites and workflow runs never draw as board traffic (cards still read them from the source).
const CI_KINDS = new Set(['check_run', 'check_suite', 'workflow_run', 'ci_pass', 'ci_fail']);
// Board traffic is packets only (Blaze 10/14): a handoff between parties. State-only kinds stay on cards, never as bursts.
// #337 packets: seat turns, merges, reviews, PRs opened, comments, issues, finished/failed deploys.
// Not packets: commits (including pr_commit, the push stream), edits, review requests, referenced
// activity, draft toggles, commit statuses, unfinished deploys. pr_force_push and pr_ready stay
// (a force-push and ready-for-review are handoffs). CI stays off the board.
const NOT_TRAFFIC = new Set(['commit', 'pr_commit', 'pr_edit', 'issue_edit', 'pr_review_requested', 'pr_review_request_removed', 'pr_activity', 'issue_activity', 'pr_draft', 'commit_status', 'deploy_pending']);
const isTraffic = e => !CI_KINDS.has(e.kind) && !NOT_TRAFFIC.has(e.kind) && !(e.kind === 'deploy' && e.state && !/^(success|failure|failed|error|crashed)$/i.test(e.state));
// GitHub deployment statuses (src github-api) duplicate the Railway poll. op_deploy is the deploy
// source. A github-api deploy/deploy_fail stays only when the poll has no row for that deploy
// (no matching sha or service), and an old unmatched status is history once any poll row exists.
function ghDeployCovered(e) {
  if (!e || (e.kind !== 'deploy' && e.kind !== 'deploy_fail')) return false;
  if (String(e.src_file || '') !== 'github-api') return false;
  const sha = String(e.sha || '').toLowerCase();
  const ctx = (String(e.context || '') + ' ' + String(e.label || '')).toLowerCase();
  let poll = false;
  for (const v of evs.values()) {
    const o = v.e;
    if (!o || o.kind !== 'op_deploy') continue;
    poll = true;
    const os = String(o.sha || '').toLowerCase();
    if (sha && os && (sha.startsWith(os) || os.startsWith(sha))) return true;
    const svc = String(o.service || '').toLowerCase();
    if (svc && ctx.includes(svc)) return true;
  }
  if (!poll) return false;
  const t = Date.parse(e.t_ct || '');
  return !(Number.isFinite(t) && Date.now() - t <= 6 * 3600000);
}
const shown = (n, e) => isTraffic(e) && !ghDeployCovered(e) && !unmapped(e) && !(n === 'box' && e.src_file === 'merge-queue.md' && ghRetest.has(`${e.repo}#${e.number}`));
function touch(id) {
  for (const n of SRC_PRIO) { const e = SRCS[n].evs.get(id); if (e && shown(n, e)) return upsert(e); }
  if (evs.has(id)) dropId(id);
}
function ingestSrc(n, events, hdr, remove = null) {   // remove === null -> full replace of that source
  const S = SRCS[n], changed = new Set();
  seq++; S.seq++; S.at = Date.now(); S.header = hdr;
  if (remove === null) { const ids = new Set(events.map(e => e.id)); for (const id of [...S.evs.keys()]) if (!ids.has(id)) { S.evs.delete(id); changed.add(id); } }
  else for (const id of remove) if (S.evs.delete(id)) changed.add(id);
  for (const e of events) { S.evs.set(e.id, e); changed.add(e.id); }
  if (n === 'github') {
    const rt = new Set(); for (const e of S.evs.values()) if (String(e.kind || '').startsWith('lab_retest_')) rt.add(`${e.repo}#${e.number}`);
    if (rt.size !== ghRetest.size || [...rt].some(k => !ghRetest.has(k))) {
      ghRetest = rt; for (const e of SRCS.box.evs.values()) if (e.src_file === 'merge-queue.md') changed.add(e.id);
    }
  }
  for (const id of changed) touch(id);
  if (events.some(e => e && e.kind === 'op_deploy')) {
    for (const n of SRC_PRIO) for (const [id, e] of SRCS[n].evs) if (e && (e.kind === 'deploy' || e.kind === 'deploy_fail') && e.src_file === 'github-api') touch(id);
  }
  for (const e of events) {
    appendArchive('events', e);
    const row = transitionFromEvent(e);
    if (row) appendTransition(row);
  }
  for (const e of events) if (e && CI_KINDS.has(e.kind)) noteCi(e);
  if (n === 'github') {
    recomputeGithubDataAt();
    const packetHeld = bfCards.some(c => c && (c.born === 'packet' || String(c.key || '').toLowerCase().startsWith('packet:')));
    if (packetHeld && !(S.header && S.header.board)) publishBoard();
    enqueueHotfixMerges(events);
  }
  if (githubCardSyncStarted && syncBoardClosures()) fullDirty = true;
  header = mergedHeader(); fullDirty = true;
}
const ingestFull = f => ingestSrc('box', f.events, headerOf(f));
const ingestDelta = d => ingestSrc('box', d.upsert, headerOf(d.header), d.remove);
// pusher-auth readback (ingest responses only): which seats the merged board shows working, no event data
const fleetBrief = () => { refreshWorking(); const f = header.fleet || {}; return { box_stale: !!f.box_stale, cloud_working: !!f.cloud?.working, working: Object.keys(f.working || {}).sort() }; };
// ---- builder inbox mirror (port of example-org/xray PR #5 house/live/activity.mjs): lines persist on the volume
const INBOX_KEYS = new Set(['id', 't_ct', 'seat', 'type', 'repo', 'number', 'sha', 'title', 'url', 'reason', 'from', 'to', 'kind', 'flag', 'batch', 'labels', 'ask', 'routed_by']);
const INBOX_BANNED = /body|text|message/i;   // tested against field NAMES only; values (e.g. type "prompt_message") are fine
const INBOX_FILE = path.join(process.env.MESH_DATA_DIR || '/data', 'inbox', 'builder.jsonl');
let inboxLines = [];
try { inboxLines = fs.readFileSync(INBOX_FILE, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch {}
function saveInbox() {
  for (const l of inboxLines) appendArchive('inbox', { ...l, seat: l.seat ?? 'builder' });
  const cut = Date.now() - 7 * 86400000;
  inboxLines = inboxLines.filter(l => !(Date.parse(l.t_ct) < cut)).slice(-5000);
  try { fs.mkdirSync(path.dirname(INBOX_FILE), { recursive: true }); fs.writeFileSync(INBOX_FILE + '.tmp', inboxLines.map(l => JSON.stringify(l)).join('\n') + '\n'); fs.renameSync(INBOX_FILE + '.tmp', INBOX_FILE); } catch (e) { console.log('inbox: save failed ' + e.code); }
}
function validInboxLine(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
  for (const k of Object.keys(d)) if (!INBOX_KEYS.has(k) || INBOX_BANNED.test(k)) return false;
  for (const k of ['id', 't_ct', 'seat', 'type', 'repo', 'title', 'url', 'reason']) if (typeof d[k] !== 'string' || (!d[k] && !['repo', 'url', 'title'].includes(k))) return false;
  if (typeof d.number !== 'number' || !Number.isInteger(d.number)) return false;
  if (d.sha != null && typeof d.sha !== 'string') return false;
  if (d.from != null && !canonSeatTokenOk(d.from)) return false;
  if (d.to != null && !toToken(d.to)) return false;
  if (d.kind != null && !tokenOk(d.kind)) return false;
  if (d.flag != null && !tokenOk(d.flag)) return false;
  if (d.ask != null && typeof d.ask !== 'boolean') return false;
  if (d.routed_by != null && !tokenOk(d.routed_by)) return false;
  if (d.labels != null && !labelsOk(d.labels)) return false;
  if (d.batch != null && (typeof d.batch !== 'string' || d.batch.length > 2000)) return false;
  if (d.seat.toLowerCase() !== 'builder') return false;
  return true;
}
function tokenOk(v) { return typeof v === 'string' && /^[a-z0-9_-]{1,40}$/i.test(v); }
function labelsOk(v) { return Array.isArray(v) && v.length <= 20 && v.every(item => typeof item === 'string' && /^[A-Za-z0-9_.:-]{1,40}$/.test(item)); }
function canonSeatTokenOk(v) { return typeof v === 'string' && !!canonSeatToken(v); }
function linesAfter(lines, sinceId) { if (!sinceId) return lines.slice(); const at = lines.findIndex(l => l.id === sinceId); return at < 0 ? lines.slice() : lines.slice(at + 1); }
function postInbox({ secret, headerSecret, body, lines }) {
  if (typeof headerSecret !== 'string' || !headerSecret || !safeEq(headerSecret, secret)) return { status: 401, error: 'unauthorized' };
  let parsed; try { parsed = JSON.parse(body); } catch { return { status: 400, error: 'not json' }; }
  const incoming = parsed && Array.isArray(parsed.lines) ? parsed.lines : null;
  if (!incoming) return { status: 400, error: 'lines required' };
  if (incoming.some(l => !l || String(l.seat || '').toLowerCase() !== 'builder')) return { status: 403, error: 'inbox is not exposed' };
  const good = incoming.filter(validInboxLine);
  if (!good.length && incoming.length) return { status: 400, error: 'no line stored', rejected: incoming.map((l, i) => (l && typeof l.id === 'string' && l.id) ? l.id.slice(0, 120) : '#' + i) };
  if (parsed.replace === true && good.length) lines.length = 0;   // resync only after a line validates
  const known = new Set(lines.map(l => l.id)); let added = 0;
  for (const l of good) { if (known.has(l.id)) continue; known.add(l.id); lines.push(l); added++; }
  return { status: 200, added };
}
// ---- Live board: the server is the source of truth for seat inboxes, cards and nudges ---------------------------------
// Seat auth: Builder = its builder-app installation token (ghVerify, unchanged); every other seat = its own key, checked
// against SEAT_KEYS (Railway variable, JSON seat -> sha256 hex of the key, or two hashes per seat; the keys themselves live only on the box).
// Seat ids come from LIVE_SEAT_IDS or collector/fleet-roster.json. builder / builder-cloud stay kit plumbing.
// coord / operator / reviewer resolve from LIVE_ROLE_*, routing, then the roster role text. An unmatched role is empty.
const OWNER_NAME = /^[A-Za-z0-9 ._:@#+\/-]{1,40}$/;
function ownerFromLine(text) {
  const line = String(text || '').split(/\r?\n/, 1)[0].trim();
  return OWNER_NAME.test(line) ? line : '';
}
function ownerName() {
  const env = ownerFromLine(process.env.LIVE_OWNER || '');
  if (env) return env;
  const named = String(process.env.LIVE_OWNER_FILE || '').trim();
  const ownerFile = named || path.join(process.cwd(), 'owner-name');
  try {
    if (fs.existsSync(ownerFile) && fs.statSync(ownerFile).isFile()) {
      const got = ownerFromLine(fs.readFileSync(ownerFile, 'utf8'));
      if (got) return got;
    }
  } catch { /* fall through to HOUSE.md */ }
  const raw = String(process.env.HOUSE || '').trim();
  let file = '';
  if (raw) {
    const p = path.resolve(raw);
    try { if (fs.existsSync(p) && fs.statSync(p).isFile()) file = p; } catch { file = ''; }
  }
  if (!file) {
    const dir = process.env.LIVE_HOUSE || path.join(process.cwd(), 'house');
    const candidate = path.join(dir, 'HOUSE.md');
    if (fs.existsSync(candidate)) file = candidate;
  }
  if (!file) return '';
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return ''; }
  const section = /(?:^|\n)## Owner\n([\s\S]*?)(?:\n## |$)/.exec(text);
  const found = /^name:\s*(\S.*?)\s*$/m.exec(section ? section[1] : '');
  return found ? found[1].trim() : '';
}
const FLEET = loadFleetFace({
  env: process.env,
  root: path.dirname(fileURLToPath(import.meta.url)),
  owner: ownerName(),
});
STATIC.set('/fleet.js', { type: TYPES['.js'], body: Buffer.from('window.FLEET_SPEC = ' + JSON.stringify(FLEET.spec) + ';\n') });
const cosSeat = () => FLEET.roles.coord;
const operatorSeat = () => FLEET.roles.operator;
const reviewSeat = () => FLEET.roles.review;
const SEAT_ALIAS = {};
if (cosSeat()) for (const name of ['coord', 'coordinator', 'cos', 'triager']) SEAT_ALIAS[name] = cosSeat();
if (operatorSeat()) for (const name of ['operator', 'tester', 'qa', 'lab']) SEAT_ALIAS[name] = operatorSeat();
if (reviewSeat()) SEAT_ALIAS.reviewer = reviewSeat();
const COORD_NAMES = new Set(['coord', 'coordinator', 'cos', 'triager']);
const OPERATOR_NAMES = new Set(['operator', 'tester', 'qa', 'lab']);
// LIVE_SEAT_IDS (comma list) replaces the roster. builder / builder-cloud are kit plumbing and always kept.
const SEAT_IDS = FLEET.seatIds;
function canonSeat(name) {
  const id = String(name || '').toLowerCase();
  if (SEAT_IDS.includes(id)) return id;
  if (COORD_NAMES.has(id) && cosSeat()) return cosSeat();
  if (OPERATOR_NAMES.has(id) && operatorSeat()) return operatorSeat();
  return SEAT_ALIAS[id] || id;
}
function seatToken(name) {
  const id = canonSeat(name);
  if (SEAT_IDS.includes(id)) return id;
  const low = String(name || '').toLowerCase();
  for (const seat of SEAT_IDS) {
    if (seat === 'builder' || seat === 'builder-cloud') continue;
    if (new RegExp('(?:^|[^a-z0-9])' + seat + '(?:[^a-z0-9]|$)').test(low)) return seat;
  }
  return id;
}
// Builder-cloud: the cloud Builder seat (own key). It reads Builder's work: every builder inbox line is mirrored into its inbox,
// nudges to builder land in its inbox as type 'nudge', and /cards?seat=builder-cloud shows Builder's cards.
const SEAT_DISPLAY = { 'builder-cloud': 'Builder-cloud' };
const CARD_SEAT = { 'builder-cloud': 'builder' };
// Work tracking (worktrack.mjs) reads seats from here. SEAT_DISPLAY_NAMES (JSON seat -> label) renames lanes;
// WORK_HUMAN_TO is the inbox `to` that parks a packet with a person, WORK_HUMAN_LANE that lane's label.
const jsonEnvObj = name => { try { const o = JSON.parse(process.env[name] || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; } };
configureWorkTrack({
  seatIds: SEAT_IDS, display: { ...SEAT_DISPLAY, ...jsonEnvObj('SEAT_DISPLAY_NAMES') }, alias: SEAT_ALIAS,
  mirror: { builder: 'builder-cloud' }, launchSeat: operatorSeat(),
  humanTo: process.env.WORK_HUMAN_TO, humanLane: process.env.WORK_HUMAN_LANE,
});
const SEAT_KEY_HASH = (() => { try { const o = JSON.parse(process.env.SEAT_KEYS || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; } })();
// A SEAT_KEYS entry is one sha256 hex, or two keys during rotation / fleet cutover:
//   "<hex>" | ["<primary>", "<secondary>"] | { "primary": "<hex>", "secondary": "<hex>" }
// Each hash must be 64 lowercase hex. A malformed hash is dropped and never matches. An array with more than 2
// items is rejected whole. A seat left with no valid hash has no key (fail closed).
function seatKeyHashes(v) {
  const ok = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
  if (typeof v === 'string') return ok(v) ? [v] : [];
  if (Array.isArray(v)) return v.length > 2 ? [] : v.filter(ok);
  if (v && typeof v === 'object') return [v.primary, v.secondary].filter(ok);
  return [];
}
// True when h (sha256 hex of the bearer) equals any configured hash of the seat. Checks every hash, no early exit.
function seatKeyMatch(h, v, eq = safeEq) {
  let hit = false;
  for (const want of seatKeyHashes(v)) { if (eq(h, want)) hit = true; }
  return hit;
}
// Read-only feed key. One sha256 hex in FEED_READ_KEY, never a SEAT_KEYS entry and never a raw secret.
// Missing or not 64 hex fails closed. A bearer that matches it is not a seat.
const FEED_READ_KEY = (() => {
  const v = String(process.env.FEED_READ_KEY || '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(v) ? v : '';
})();
// Inbox wake. SEAT_WEBHOOKS is JSON {seat: {url, key_env?, header?}}. The key is process.env[key_env], else
// process.env.WAKE_KEY_<SEAT> (seat upper-cased, '-' -> '_'; key_env may be omitted), sent as
// Authorization: Bearer <key> unless header names a different header (then the raw key). A quiet seat sends after
// WAKE_COALESCE_MS (default 50) so a short burst is one POST. Further lines within WAKE_DEBOUNCE_S (default 60)
// wait and share the next POST's ids. Three attempts with backoff. The inbox write never waits on this.
const envNonNeg = (name, fallback) => { const n = Number(process.env[name]); return Number.isFinite(n) && n >= 0 ? n : fallback; };
const WAKE_DEBOUNCE_MS = envNonNeg('WAKE_DEBOUNCE_S', 60) * 1000;
const WAKE_COALESCE_MS = envNonNeg('WAKE_COALESCE_MS', 50);
const WAKE_RETRY_MS = envNonNeg('WAKE_RETRY_MS', 400);
const WAKE_ATTEMPTS = 3;
// Seats due at the same moment (a deploy, one event routed to 4 seats) send WAKE_STAGGER_MS apart, not all at once:
// the seats' automations share one Cursor account.
const WAKE_STAGGER_MS = envNonNeg('WAKE_STAGGER_MS', 1500);
let wakeNextSlot = 0;
function wakeSlot() { const now = Date.now(), at = Math.max(now, wakeNextSlot); wakeNextSlot = at + WAKE_STAGGER_MS; return at - now; }
// Blaze 2026-12-28: Dynamo votes externally on every Pulsar transfer (declared before webhook loading).
const DYNAMO_SEAT = 'dynamo';
const inboxSeatOk = (seat) => SEAT_IDS.includes(seat) || seat === DYNAMO_SEAT;
// Blaze 2026-12-28 (programmatic): every Pulsar transfer is decided by the external Dynamo MCP (evaluate_governance),
// called by Bifrost itself. No bot seat is woken and no bot seat approves. DYNAMO_PULSAR_MODE=direct or an empty
// DYNAMO_MCP_URL keeps the local/test direct fallback. Reports the endpoint host only, never keys or webhook URLs.
const DYNAMO_MCP_DEFAULT_URL = 'https://hammer.rippel.ai';
function dynamoMcpConfig() {
  if (String(process.env.DYNAMO_PULSAR_MODE || '').trim().toLowerCase() === 'direct') return { mode: 'direct', url: null, host: null };
  const raw = process.env.DYNAMO_MCP_URL;
  const text = raw === undefined ? DYNAMO_MCP_DEFAULT_URL : String(raw).trim();
  if (!text) return { mode: 'direct', url: null, host: null };
  let u = null;
  try { u = new URL(text); } catch { u = null; }
  // An invalid URL stays in dynamo_mcp mode and fails closed on every call; it never falls back to direct.
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return { mode: 'dynamo_mcp', url: null, host: null };
  const base = (u.origin + u.pathname).replace(/\/+$/, '');
  return { mode: 'dynamo_mcp', url: base, host: u.host };
}
function dynamoMcpTimeoutMs() {
  const n = Number(process.env.DYNAMO_MCP_TIMEOUT_MS);
  if (!Number.isInteger(n) || n <= 0) return 10000;
  return Math.min(Math.max(n, 100), 60000);
}
function pulsarApprover() {
  const cfg = dynamoMcpConfig();
  return { mode: cfg.mode, endpoint: cfg.mode === 'dynamo_mcp' ? cfg.host : null };
}
const dynamoVotes = () => pulsarApprover().mode === 'dynamo_mcp';
function loadSeatWebhooks() {
  const raw = process.env.SEAT_WEBHOOKS;
  if (!raw) return {};
  let parsed; try { parsed = JSON.parse(raw); } catch { console.log('wake: SEAT_WEBHOOKS is not json'); return {}; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out = {};
  for (const [seat, cfg] of Object.entries(parsed)) {
    const id = canonSeat(seat);
    if (!inboxSeatOk(id) || !cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
    const seatKeyEnv = 'WAKE_KEY_' + id.toUpperCase().replace(/-/g, '_');
    const url = typeof cfg.url === 'string' ? cfg.url : '', keyEnv = typeof cfg.key_env === 'string' ? cfg.key_env : seatKeyEnv;
    const header = typeof cfg.header === 'string' && cfg.header.trim() ? cfg.header.trim() : 'Authorization';
    let okUrl = false; try { const u = new URL(url); okUrl = u.protocol === 'http:' || u.protocol === 'https:'; } catch { okUrl = false; }
    if (!okUrl || !/^[A-Za-z_][A-Za-z0-9_]{0,80}$/.test(keyEnv) || !/^[A-Za-z0-9-]{1,64}$/.test(header)) { console.log('wake: skip bad config for ' + id); continue; }
    out[id] = { url, keyEnv, seatKeyEnv, header, bearer: header.toLowerCase() === 'authorization' };
  }
  return out;
}
const SEAT_WEBHOOKS = loadSeatWebhooks();
const CHAT_DOORBELL = loadChatDoorbells(process.env, SEAT_IDS);
const wakeQ = new Map();
const wakeState = createWakeState();
const turnDirty = new Set();
const turnTimers = new Map();
let holdTimer = null;
let holdAt = Infinity;
const wakeOkAt = {};   // seat -> ISO of the last successful wake POST. Restored at boot from wake-ok.json, and from wakes.jsonl when that seat is missing (loadPersistedWakes). Not memory-only.
// Wake health on the board: each configured seat's last good wake; quiet = none within BIFROST_WAKE_QUIET_MINUTES
// (default 240) of now (or of server start), even with no unacked line.
const WAKE_QUIET_MS = (Number(process.env.BIFROST_WAKE_QUIET_MINUTES) > 0 ? Number(process.env.BIFROST_WAKE_QUIET_MINUTES) : 240) * 60000;
const BOOT_AT = Date.now();
function wakeBoard(now = Date.now()) {
  const out = {};
  for (const seat of Object.keys(SEAT_WEBHOOKS)) {
    const last = wakeOkAt[seat] || null, t = last ? Date.parse(last) : BOOT_AT;
    const st = wakeQ.get(seat)?.status;
    out[seat] = { last_ok: last, last_err: st && !st.ok ? (st.error || 'fail') : null, quiet: now - t > WAKE_QUIET_MS };
  }
  return out;
}
function recordSkip(seat, line, reason) {
  const row = {
    t: Date.now(), seat: seat || '', reason,
    id: String(line && line.id || '').slice(0, 300),
    kind: String(line && (line.type || line.kind) || '').slice(0, 64),
  };
  wakeState.skips.push(row);
  if (wakeState.skips.length > 4000) wakeState.skips.splice(0, wakeState.skips.length - 4000);
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(path.join(STATE_DIR, 'wake-skips.jsonl'), JSON.stringify(row) + '\n');
  } catch (e) { console.log('wake: skip append failed ' + ((e && e.code) || 'write')); }
  console.log(`wake: skip ${row.seat || '-'} ${reason} ${row.id}`);
}
function cardOfLine(line) {
  const repo = String(line && line.repo || '').toLowerCase();
  const n = Number(line && line.number);
  if (!repo || !Number.isInteger(n)) return null;
  return bfCards.find(c => c && String(c.repo || '').toLowerCase() === repo && Number(c.number) === n) || null;
}
function ownerOfLine(line) {
  return owedSeat(cardOfLine(line), seatIdOf);
}
function headOfLine(line) {
  const card = cardOfLine(line);
  if (!card) return '';
  return String(card.sha || card.head_sha || card.head || '').trim();
}
function headUpdatedAt(card) {
  if (!card) return 0;
  const head = String(card.sha || card.head_sha || card.head || '').trim().toLowerCase();
  if (!head) return 0;
  let latest = 0;
  for (const beat of Array.isArray(card.beats) ? card.beats : []) {
    const sha = String(beat && beat.sha || '').trim().toLowerCase();
    if (!sha || !(sha === head || head.startsWith(sha) || sha.startsWith(head))) continue;
    const t = Number(beat.t) || Date.parse(beat && (beat.t_ct || beat.t) || '') || 0;
    if (t > latest) latest = t;
  }
  return latest;
}
function wakeFilterConfig() {
  let roster = null;
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'collector', 'fleet-roster.json');
    roster = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* the env var still decides */ }
  return readWakeFilter(process.env, roster);
}
function seatUnreachable(seat) {
  const id = canonSeat(seat);
  if (!id || !SEAT_WEBHOOKS[id]) return false;
  const health = wakeHealth()[id];
  if (health !== 'disabled' && health !== 'no_key' && health !== 'fail') return false;
  if (health !== 'no_key' && wakeProbeDue(wakeQ.get(id)?.status)) return false;   // probe again after WAKE_PROBE_MS
  return true;
}
function escalateLine(from, line, why) {
  if (!line || typeof line !== 'object') return '';
  const type = String(line.type || line.kind || '').toLowerCase();
  if (!type || type === 'nudge' || String(line.id || '').startsWith('nudge:')) return '';
  const src = canonSeat(from || line.seat);
  if (src && String(line.reason || '').startsWith(`escalated from ${src}:`)) return '';
  if (!src) return '';
  const next = escalateTarget(src, SEAT_IDS, seatUnreachable);
  const id = String(line.id || '').trim();
  if (!next || next === src || !seatInbox[next] || !id) return '';
  const reason = `escalated from ${src}: ${why}`.slice(0, 300);
  const prior = findInboxLine(id);
  if (prior && prior.seat === next) return next;
  if (prior) {
    commitInboxMove(
      { [next]: seatInbox[next] || [], [prior.seat]: seatInbox[prior.seat] || [] },
      { ...prior.line, seat: next, reason },
      (seat, rows) => { seatInbox[seat] = rows; saveSeatInbox(seat); },
    );
  } else {
    const stored = {
      id, t_ct: typeof line.t_ct === 'string' && line.t_ct ? line.t_ct : new Date().toISOString(),
      seat: next, type: String(line.type || line.kind || 'issue_open'),
      repo: String(line.repo || ''), number: Number.isInteger(line.number) ? line.number : 0,
      title: String(line.title || '').slice(0, 120), url: String(line.url || ''), reason,
    };
    if (typeof line.sha === 'string' && line.sha) stored.sha = line.sha;
    seatInbox[next].push(stored);
    saveSeatInbox(next);
  }
  recordSkip(src, line, 'escalated');
  process.stdout.write(`wake: escalate ${src} -> ${next} ${id.slice(0, 80)}\n`);
  if (SEAT_WEBHOOKS[next] && !seatUnreachable(next)) {
    const moved = findInboxLine(id);
    enqueuePending(next, moved ? moved.line : { ...line, seat: next, reason });
  }
  return next;
}
function enqueuePending(seat, line) {
  const id = canonSeat(seat);
  if (!id || !line) return;
  if (seatUnreachable(id)) {
    if (escalateLine(id, line, 'webhook unreachable')) return;
  }
  if (!SEAT_WEBHOOKS[id]) return;
  let st = wakeQ.get(id);
  if (!st) { st = { lastSent: 0, pending: [], timer: null, inflight: false, status: null }; wakeQ.set(id, st); }
  st.pending.push(viewLine(line));
  armWake(id);
}
// Same handled cursor live-inbox reads: $HOME/.burst/cursors/<seat>.txt, keys repo#number|sha|kind.
// A legacy LIVE_CURSORS value is not that folder. Unset LIVE_CURSORS is the fixed folder.
function cursorDir() {
  const home = String(process.env.HOME || '').trim() || os.homedir();
  const fixed = path.resolve(home, '.burst', 'cursors');
  const raw = String(process.env.LIVE_CURSORS || '').trim();
  if (!raw) return fixed;
  const chosen = path.resolve(raw);
  if (chosen === fixed) return fixed;
  const root = String(process.env.LIVE_CURSOR_ROOT || '').trim();
  const legacy = root
    ? [path.resolve(root, 'home/box/burst-run/cursors'), path.resolve(root, 'workspace/.cursors')]
    : [path.resolve('/home/box/burst-run/cursors'), path.resolve('/workspace/.cursors')];
  if (legacy.includes(chosen)) return fixed;
  return chosen;
}
const handledCache = new Map();
function handledKeySet(seat) {
  const name = String(seat || '').toLowerCase();
  const file = path.join(cursorDir(), name + '.txt');
  let st;
  try { st = fs.statSync(file); }
  catch { handledCache.delete(name); return { raw: new Set(), lower: new Set() }; }
  const prev = handledCache.get(name);
  if (prev && prev.mtime === st.mtimeMs && prev.size === st.size && prev.file === file) return prev.keys;
  const raw = new Set();
  const lower = new Set();
  for (const row of fs.readFileSync(file, 'utf8').split('\n')) {
    const key = row.trim();
    if (!key) continue;
    raw.add(key);
    lower.add(key.toLowerCase());
  }
  const keys = { raw, lower };
  handledCache.set(name, { mtime: st.mtimeMs, size: st.size, file, keys });
  return keys;
}
function cardHeadSha(card) {
  return String(card && (card.sha || card.head_sha || card.head) || '').trim().toLowerCase();
}
function headHandled(seat, card) {
  if (!card) return false;
  const keys = handledKeySet(seat);
  if (!keys.lower.size) return false;
  const repo = String(card.repo || '').trim().toLowerCase();
  const number = Number(card.number);
  const sha = cardHeadSha(card);
  if (!repo || !Number.isInteger(number) || !sha) return false;
  const prefix = `${repo}#${number}|${sha}|`;
  for (const key of keys.lower) if (key.startsWith(prefix)) return true;
  return false;
}
function lineHandled(seat, line) {
  if (!line) return false;
  const keys = handledKeySet(seat);
  if (!keys.lower.size) return false;
  const repo = String(line.repo || '').trim().toLowerCase();
  const number = Number(line.number);
  const sha = String(line.sha || line.head || '').trim().toLowerCase();
  const kind = String(line.kind || line.type || '').trim().toLowerCase();
  if (repo && Number.isInteger(number) && sha && kind && keys.lower.has(`${repo}#${number}|${sha}|${kind}`)) return true;
  const id = String(line.id || '').trim();
  if (!id) return false;
  return keys.raw.has(`id:${id}`) || keys.lower.has(`id:${id.toLowerCase()}`);
}
function wakeLineKept(line) {
  if (!line) return false;
  const seat = String(line.seat || line.to || '').trim().toLowerCase();
  if (!seat) return true;
  if (ackedSet(seat).has(String(line.id || ''))) return false;
  if (lineHandled(seat, line)) return false;
  if (staleIssueWake(seat, line)) return false;
  return true;
}
// A seat bot's own GitHub login (inbox-roles, fleet-nodes, LIVE_NODE_MAP, seat ids) marks a comment as seat-to-seat.
// Seats outside the fleet (the roster's `outside` list, e.g. arch1, plus LIVE_OUTSIDE_SEATS). A comment to or from one of
// them is never filtered by the seat-comment rule and never paused by the breaker.
let outsideSeatSet = null;
function outsideSeats() {
  if (outsideSeatSet) return outsideSeatSet;
  const out = new Set(String(process.env.LIVE_OUTSIDE_SEATS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
  const files = [
    process.env.BIFROST_ROSTER,
    path.join(COLLECTOR_DIR_EARLY(), 'fleet-roster.json'),
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'feed', 'fleet-roster.json'),
  ].filter(Boolean);
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && Array.isArray(data.outside)) { for (const x of data.outside) out.add(String(x).trim().toLowerCase()); break; }
    } catch { /* try the next roster */ }
  }
  outsideSeatSet = out;
  return out;
}
function wakeCfg() {
  const cfg = wakeConfig(process.env);
  cfg.isExternal = who => { const low = String(who || '').trim().toLowerCase(); return !!low && (outsideSeats().has(low) || outsideSeats().has(canonSeat(low))); };
  cfg.isSeat = from => {
    const low = String(from || '').trim().toLowerCase();
    if (!low) return false;
    if (SEAT_IDS.includes(canonSeat(low))) return true;
    return loginMap().has(low);
  };
  return cfg;
}
// The breaker tripped on repo#n: one needs_human line to the coordinator, one per rolling hour.
function flagBreaker(line, now, bounce = false) {
  try {
    const repo = String(line && line.repo || '');
    const number = Number(line && line.number);
    if (!repo || !Number.isInteger(number) || number < 1) return;
    const seat = cosSeat();
    const out = bounce ? {
      id: `breaker:bounce:${repo}#${number}:${now}`.slice(0, 300), t_ct: ctStamp(now), seat,
      type: 'needs_human', kind: 'needs_human', to: 'human', repo, number,
      title: `critic_fail bounce cap on #${number}: parked needs_human`.slice(0, 120),
      url: String(line.url || '').slice(0, 300),
      reason: 'breaker: critic_fail bounce cap reached, card parked needs_human until a person or a merge resets it',
    } : {
      id: `breaker:${repo}#${number}:${Math.floor(now / 3600000)}`.slice(0, 300), t_ct: ctStamp(now), seat,
      type: 'needs_human', kind: 'needs_human', to: 'human', repo, number,
      title: `seat comment loop on #${number}: wakes paused`.slice(0, 120),
      url: String(line.url || '').slice(0, 300),
      reason: 'breaker: over 3 seat comments in an hour, wakes paused',};
    console.log(`wake: breaker ${repo}#${number}`);
    postSeatLines({ lines: [out] }, null);
  } catch { /* the skip is already recorded */ }
}
function offerLines(lines) {
  const cfg = wakeCfg();
  const ctx = { owner: ownerOfLine, defaultSeat: defaultIssueSeat(process.env), loginToSeat: loginMap() };
  const { wakes, skips } = classifyBatch((Array.isArray(lines) ? lines : []).filter(wakeLineKept), ctx);
  for (const s of skips) recordSkip(s.seat, s.line, s.reason);
  const now = Date.now();
  for (const w of wakes) {
    const seat = canonSeat(w.seat);
    if (!seat || !SEAT_WEBHOOKS[seat]) continue;
    if (cfg.paused) { recordSkip(seat, w.line, 'paused'); continue; }
    const actor = actorSeat(w.line, ctx);
    if (actor && actor === seat && String(w.line.reason || '').trim().toLowerCase() !== 'packet r' && !isStationWake(w.line)) {
      recordSkip(seat, w.line, 'own_actor');
      continue;
    }
    const card = cardOfLine(w.line);
    const kept = allowWake(wakeFilterConfig(), seat, w.line, {
      now, state: wakeState, owner: ownerOfLine(w.line), head: headOfLine(w.line),
      headAt: headUpdatedAt(card),
      closed: itemClosed(w.line && w.line.repo, w.line && w.line.number),
      fired: stallFired,
      runs: actionRuns,
    });
    if (!kept.allow) { recordSkip(seat, w.line, 'filter'); continue; }
    const d = gateLine({ seat, line: w.line }, wakeState, now, cfg);
    if (d.op === 'skip') {
      recordSkip(seat, d.line, d.reason);
      if (d.needsHuman) flagBreaker(d.line, now, !!d.bounce);
      continue;
    }
    commitWake(wakeState, seat, w.line, now);
    if (d.op === 'queue') {
      wakeState.hold.push({ seat, line: d.line, until: d.until });
      armHold(d.until);
      continue;
    }
    enqueuePending(seat, d.line);
  }
  persistWakeBreaker();
  persistStallFired();
}
function noteWake(seat, line) {
  try {
    if (!line) return;
    offerLines([{ ...line, seat: line.seat || seat }]);
  } catch { /* keep the inbox write */ }
}
function armWake(seat) {
  const st = wakeQ.get(seat);
  if (!st || st.timer || st.inflight || !st.pending.length) return;
  const cfg = wakeConfig(process.env);
  const now = Date.now();
  let wait;
  if (!st.lastSent) wait = cfg.batchMs > 0 ? cfg.batchMs : WAKE_COALESCE_MS;
  else {
    const remain = cfg.batchMs - (now - st.lastSent);
    wait = remain > 0 ? remain : (cfg.batchMs === 0 ? WAKE_COALESCE_MS : 0);
  }
  const t = setTimeout(() => { st.timer = null; void flushWake(seat); }, wait + wakeSlot());
  if (t.unref) t.unref();
  st.timer = t;
}
function pumpHold(now = Date.now()) {
  const cfg = wakeCfg();
  const { due, skips } = releaseDue(wakeState, now, cfg);
  for (const s of skips) { recordSkip(s.seat, s.line, s.reason); if (s.needsHuman) flagBreaker(s.line, now, !!s.bounce); }
  for (const d of due) enqueuePending(d.seat, d.line);
  let next = 0;
  for (const item of wakeState.hold) if (!next || item.until < next) next = item.until;
  if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; holdAt = Infinity; }
  if (next) armHold(next);
}
function armHold(until) {
  if (!until) return;
  if (until <= Date.now()) { pumpHold(Date.now()); return; }
  if (holdTimer && holdAt <= until) return;
  if (holdTimer) clearTimeout(holdTimer);
  holdAt = until;
  holdTimer = setTimeout(() => { holdTimer = null; holdAt = Infinity; pumpHold(Date.now()); }, Math.max(0, until - Date.now()) + 15);
  if (holdTimer.unref) holdTimer.unref();
}
function observeTurn(seat, kind, action) {
  if (kind !== 'turn') return;
  const id = canonSeat(seat);
  if (!id) return;
  if (action === 'start') {
    const now = Date.now();
    wakeState.turnOpen.set(id, now);
    const prev = turnTimers.get(id);
    if (prev) clearTimeout(prev);
    const wait = wakeConfig(process.env).turnOpenMs;
    const t = setTimeout(() => {
      turnTimers.delete(id);
      if (wakeState.turnOpen.get(id) !== now) return;
      wakeState.turnOpen.delete(id);
      pumpHold();
    }, wait);
    if (t.unref) t.unref();
    turnTimers.set(id, t);
    return;
  }
  if (action === 'end') {
    const started = wakeState.turnOpen.get(id) || 0;
    const prev = turnTimers.get(id);
    if (prev) clearTimeout(prev);
    turnTimers.delete(id);
    wakeState.turnOpen.delete(id);
    const now = Date.now();
    const due = started ? releaseForTurn(wakeState, id, started, now, wakeConfig(process.env).turnOpenMs) : [];
    for (const line of due) enqueuePending(id, line);
    pumpHold();
    if (started && turnDirty.has(id)) {
      turnDirty.delete(id);
      const fresh = seatOpenRows(id, false).filter((line) => {
        const t = Date.parse(line && line.t_ct || '');
        return Number.isFinite(t) && t >= started;
      });
      if (fresh.length) {
        const newest = fresh.slice().sort((a, b) => Date.parse(a.t_ct) - Date.parse(b.t_ct)).pop();
        try { offerLines([newest]); } catch { /* the line stays in the inbox */ }
      }
    }
  }
}
function wakePayload(seat, batch) {
  const real = batch.filter(l => !l.clock);
  const shown = real.length ? real : batch;
  const last = shown[shown.length - 1];
  const lines = real.map(l => { const out = { ...l }; delete out.clock; return out; });
  return { seat, inbox_id: last.id, ids: shown.map(l => l.id), type: last.type, repo: last.repo, number: last.number, title: last.title, url: last.url, reason: last.reason, lines };
}
function wakeErr(e) {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return 'timeout';
  const code = e && e.cause && e.cause.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,40}$/.test(code) ? code : 'network';
}
async function deliverWake(cfg, body) {
  const key = process.env[cfg.keyEnv] || process.env[cfg.seatKeyEnv];
  if (typeof key !== 'string' || !key || /[\r\n]/.test(key)) return { ok: false, attempts: 0, error: 'no_key', outcome: 'failed' };
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'bifrost-live' };
  if (cfg.bearer) headers.Authorization = 'Bearer ' + key; else headers[cfg.header] = key;
  let error = 'network', detail = '';
  for (let i = 1; i <= WAKE_ATTEMPTS; i++) {
    try {
      const res = await fetch(cfg.url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(8000) });
      const text = await res.text().catch(() => '');
      // Overlay no-op: every line already acked. Not a seat failure, and not worth a retry.
      if (res.status === 409 && res.headers.get('x-bifrost-wake') === 'noop') {
        let reason = '';
        try { reason = String(JSON.parse(text).reason || ''); } catch { /* not json */ }
        if (reason === 'already_done') return { ok: true, attempts: i, outcome: 'skipped', http: 409 };
        return { ok: false, attempts: i, outcome: 'dropped', http: 409, error: 'claim' };
      }
      if (res.ok) return { ok: true, attempts: i, outcome: 'delivered' };
      error = 'http_' + res.status;
      detail = wakeDetail(text, key, cfg.url);
    } catch (e) { error = wakeErr(e); }
    if (i < WAKE_ATTEMPTS) await new Promise(r => { const t = setTimeout(r, WAKE_RETRY_MS * (2 ** (i - 1))); if (t.unref) t.unref(); });
  }
  return { ok: false, attempts: WAKE_ATTEMPTS, error, detail, outcome: 'failed' };
}
// non-2xx response body for the log: one line, 160 chars, the key and the webhook url (with its automation id) removed
function wakeDetail(text, key, url) {
  let t = String(text || '').replace(/\s+/g, ' ').trim();
  for (const x of [key, url, url.split('/').pop()]) if (x && x.length >= 6) t = t.split(x).join('[redacted]');
  return t.replace(/(crsr|key|sk)[_-][A-Za-z0-9_-]{8,}/gi, '[redacted]').slice(0, 160);
}
async function ringCriticDoorbell(seat, batch) {
  const heads = criticHeads(batch, seat);
  if (!heads.length) return;
  const cfg = CHAT_DOORBELL.critic;
  for (const head of heads) {
    const message = seatMessage(head);
    let result;
    try {
      result = cfg
        ? await postSeatMessage(cfg, message, process.env)
        : { ok: false, error: 'no_chat', attempts: 0 };
    } catch {
      result = { ok: false, error: 'network', attempts: 1 };
    }
    const why = result.ok ? '' : ' ' + (result.error || 'network');
    console.log(`doorbell: critic ${result.ok ? 'ok' : 'fail'} ${message.card}${why}`);
    try {
      appendDoorbell(STATE_DIR, {
        seat: message.seat, kind: message.kind, card: message.card, repo: message.repo,
        number: message.number, sha: message.sha, url: message.url, note: message.note,
        ok: !!result.ok, error: result.ok ? '' : String(result.error || 'network'),
        t_ct: new Date().toISOString(),
      });
    } catch { /* the chat post already finished or was refused */ }
  }
}
async function flushWake(seat) {
  const st = wakeQ.get(seat), cfg = SEAT_WEBHOOKS[seat];
  if (!st || st.inflight || !st.pending.length || !cfg) return;
  const batch = st.pending.splice(0, st.pending.length).filter(l => !staleIssueWake(seat, l));
  if (!batch.length) return;
  st.inflight = true; st.lastSent = Date.now();
  let result; try { result = await deliverWake(cfg, JSON.stringify(wakePayload(seat, batch))); }
  catch { result = { ok: false, attempts: WAKE_ATTEMPTS, error: 'network', outcome: 'failed' }; }
  const outcome = result.outcome || (result.ok ? 'delivered' : 'failed');
  if (outcome === 'dropped') turnDirty.add(seat);
  const at = new Date().toISOString();
  if (outcome === 'skipped') console.log(`wake: ${seat} skipped (noop)`);
  else {
    st.status = { ok: !!result.ok, outcome, attempts: result.attempts, at };
    if (!result.ok) {
      st.status.error = result.error || 'network';
      if (result.detail) st.status.detail = String(result.detail).slice(0, 160);
      if (wakeIsDisabled(st.status) && !/disabled/i.test(String(st.status.error || '')))
        st.status.error = (st.status.error + '_disabled').slice(0, 40);
    }
    console.log(`wake: ${seat} ${result.ok ? 'ok' : 'fail'} attempts=${result.attempts}${result.ok ? '' : ' ' + st.status.error}${result.detail ? ' body=' + JSON.stringify(result.detail) : ''}`);
    if (result.ok) {
      recordFlush(wakeState, seat, batch, result, Date.now());
      persistWoken();
      wakeOkAt[seat] = st.status.at; persistWakeOk();
      serverActivity(seat, 'turn', 'start', 'wake', { moves: false });
    } else releaseWaking(wakeState, seat, batch);
    if (!result.ok && wakeUnreachable(st.status)) {
      for (const line of batch) escalateLine(seat, line, st.status.error || 'webhook unreachable');
    }
  }
  st.inflight = false;
  const last = batch[batch.length - 1] || {};
  try {
    appendWake(STATE_DIR, {
      seat, id: last.id, ids: batch.map(l => l.id).filter(id => typeof id === 'string' && id),
      t_ct: outcome === 'skipped' ? at : st.status.at, ok: outcome === 'skipped' ? true : !!result.ok, attempts: result.attempts,
      outcome,
      ...(outcome === 'skipped' ? { http: 409 } : {}),
      title: String(last.title || '').slice(0, 120),
      repo: String(last.repo || '').slice(0, 200), number: Number.isInteger(last.number) ? last.number : 0,
      kind: String(last.type || last.kind || '').slice(0, 64),
      ...(typeof last.sha === 'string' && last.sha ? { sha: last.sha.slice(0, 80) } : {}),
      ...(outcome === 'failed' ? { error: String((st.status && st.status.error) || result.error || 'network').slice(0, 40), ...(st.status && st.status.detail ? { detail: String(st.status.detail).slice(0, 160) } : {}) } : {}),
    });
  } catch (e) { console.log('wake: append failed ' + ((e && e.code) || 'write')); }
  try { await ringCriticDoorbell(seat, batch); } catch { /* the inbox wake already finished */ }
  armWake(seat);
  try { publishHeader(); } catch { /* the inbox line is already durable */ }
}
// Last time this process saw each seat act through its inbox (read, ack). A delivered wake is wake-ok telemetry and does not call touchSeat.
// Acks survive a restart as append-only archive rows and are folded in at startup.
// The last good wake survives too: persistWakeOk writes wake-ok.json, and loadPersistedWakes restores the last non-skipped wakes.jsonl row.
const seatTouch = {};
const touchSeat = (seat, t = Date.now()) => { if (seat) seatTouch[seat] = Math.max(seatTouch[seat] || 0, t); };
const sha256hex = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const bearerOf = req => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7).trim() : ''; };
async function seatOf(req) {   // -> seat id | null; throws when GitHub can't verify an installation token (caller: 503)
  const tok = bearerOf(req); if (!tok) return null;
  if (tok.startsWith('ghs_')) { const s = await ghVerify(tok); return s ? String(s).toLowerCase() : null; }
  const h = sha256hex(tok);
  // A feed key is not a seat. Matching it returns null before any seat id is considered.
  if (FEED_READ_KEY && safeEq(h, FEED_READ_KEY)) return null;
  for (const s of SEAT_IDS) { const v = SEAT_KEY_HASH[s]; if (s !== 'builder' && seatKeyMatch(h, v)) return s; }
  // Blaze 2026-12-28: Dynamo votes externally on every Pulsar transfer. Its key identifies it even off the roster.
  if (!SEAT_IDS.includes(DYNAMO_SEAT) && SEAT_KEY_HASH[DYNAMO_SEAT] && seatKeyMatch(h, SEAT_KEY_HASH[DYNAMO_SEAT])) return DYNAMO_SEAT;
  return null;
}
function feedKeyOk(req) {   // boolean. Never seatOf, never touchSeat.
  if (!FEED_READ_KEY) return false;
  const tok = bearerOf(req);
  if (!tok || tok.startsWith('ghs_')) return false;
  return safeEq(sha256hex(tok), FEED_READ_KEY);
}
const seatIdOf = name => { const t = String(name || '').toLowerCase().replace(/[^a-z0-9 -]/g, ' ');
  for (const w of t.split(/\s+/)) {
    if (SEAT_IDS.includes(w) || w === 'lead') return w;
    if (COORD_NAMES.has(w) && cosSeat()) return cosSeat();
    if (OPERATOR_NAMES.has(w) && operatorSeat()) return operatorSeat();
    if (SEAT_ALIAS[w]) return SEAT_ALIAS[w];
  } return null; };

const STATE_DIR = path.join(process.env.MESH_DATA_DIR || '/data', 'live');
const PULSAR_FILE = path.join(STATE_DIR, 'pulsar.json');
let pulsarState = emptyPulsar();
function loadPulsar() {
  try {
    if (!fs.existsSync(PULSAR_FILE)) { pulsarState = emptyPulsar(); return; }
    pulsarState = normalizePulsar(JSON.parse(fs.readFileSync(PULSAR_FILE, 'utf8')));
  } catch (e) {
    console.log('pulsar: state unreadable, starting empty ' + ((e && e.code) || 'json'));
    pulsarState = emptyPulsar();
  }
}
function savePulsar() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = PULSAR_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(pulsarState, null, 2) + '\n');
  fs.renameSync(tmp, PULSAR_FILE);
}
// A seeded wave card that closed and then left the board is settled, not missing-open.
// cardIsClosed is the scheduler's own check (card state, then the feed's latest close/reopen).
// githubCardState is the closed-card reconciliation (feed plus the direct GitHub read saved in closed-cards.json),
// which still knows a card that closed before this process started or whose close event left the feed.
function waveSeedCardSettled(card) {
  if (cardIsClosed(card)) return true;
  const ref = githubCardRef(card && card.kind ? card : { ...(card || {}), kind: 'issue' });
  const state = ref && githubCardState(ref.key);
  return !!(state && state.closed);
}
// Synthesized waves W_{n+1} (after the seed is used up) persist beside the other live state.
const DYNAMIC_WAVES_FILE = () => path.join(STATE_DIR, 'dynamic-waves.json');
let dynamicWaves = [];
function loadDynamicWaves() {
  try {
    const raw = JSON.parse(fs.readFileSync(DYNAMIC_WAVES_FILE(), 'utf8'));
    dynamicWaves = Array.isArray(raw && raw.waves) ? raw.waves : [];
  } catch { dynamicWaves = []; }
}
function saveDynamicWaves() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = DYNAMIC_WAVES_FILE() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ waves: dynamicWaves }, null, 2) + '\n');
    fs.renameSync(tmp, DYNAMIC_WAVES_FILE());
  } catch (e) { console.log('waves: dynamic save failed ' + ((e && e.code) || 'write')); }
}
// #200: board delivery notes. Only the holder (current or earlier), a lead, the owner, or the card's R can release a card.
let deliveryNotesCache = { sig: '', rows: [] };
function deliveryBoardNotes() {
  if (!activityReady || !Array.isArray(activity)) return [];
  const last = activity.length ? activity[activity.length - 1] : null;
  const sig = activity.length + ':' + actSeq + ':' + String(last && last.id || '');
  if (deliveryNotesCache.sig === sig) return deliveryNotesCache.rows;
  const rows = [];
  for (const line of activity) {
    if (!line || line.kind !== 'prompt' || typeof line.note !== 'string' || !line.note) continue;
    if (line.by === 'server') continue;
    const t = Date.parse(line.t_ct || '');
    if (!Number.isFinite(t)) continue;
    // Cheap prefilter; the per-card segment is checked below.
    if (!/\b(?:delivered|posted|shared|published|answered|provided|acceptance)\b/i.test(line.note)) continue;
    rows.push({ line, t });
  }
  deliveryNotesCache = { sig, rows };
  return rows;
}

const NOTE_CARD_REF = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:issues|pull)\/(\d+)|(?:([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?))?#(\d{1,8})\b/gi;
function noteRefMatches(card, ref) {
  const repo = String(card.repo || '').toLowerCase();
  const number = Number(card.number);
  if (ref.number !== number) return false;
  if (!ref.repo) {
    const same = bfCards.filter(c => c && Number(c.number) === number);
    return new Set(same.map(c => String(c.repo || '').toLowerCase())).size <= 1;
  }
  if (ref.repo.includes('/')) return ref.repo === repo;
  if (ref.repo !== repo.split('/').pop()) return false;
  const repos = new Set(bfCards.filter(c => c && c.repo).map(c => String(c.repo).toLowerCase()).filter(r => r.split('/').pop() === ref.repo));
  return repos.size <= 1;
}
function noteRefs(text) {
  const out = [];
  for (const m of String(text || '').matchAll(NOTE_CARD_REF)) {
    out.push({ start: m.index, end: m.index + m[0].length, repo: String(m[1] || m[3] || '').toLowerCase(), number: Number(m[2] || m[4]) });
  }
  return out;
}
function noteDeliversCard(card, line) {
  const text = String(line.note || '');
  const refs = noteRefs(text);
  if (!refs.length) {
    const tagged = noteRefs(line.tag || '');
    return tagged.length === 1 && noteRefMatches(card, tagged[0]) && deliveryNote(text);
  }
  const groups = [];
  for (const ref of refs) {
    const prev = groups[groups.length - 1];
    const between = prev ? text.slice(prev.end, ref.start) : '';
    if (prev && /^\s*(?:,|&|and|\+|\/)?\s*$/i.test(between)) {
      prev.refs.push(ref); prev.end = ref.end;
    } else groups.push({ start: ref.start, end: ref.end, refs: [ref] });
  }
  if (groups.length === 1) return groups[0].refs.some(r => noteRefMatches(card, r)) && deliveryNote(text);
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (!g.refs.some(r => noteRefMatches(card, r))) continue;
    const segment = text.slice(g.start, i + 1 < groups.length ? groups[i + 1].start : text.length);
    if (deliveryNote(segment)) return true;
  }
  return false;
}
function waveDeliveryContext(card) {
  if (!card || typeof card !== 'object') return null;
  const seat = assignedSeatOf(card);
  const reply = card.r_reply && typeof card.r_reply === 'object' ? card.r_reply : null;
  const ctx = { noteT: 0, askT: 0 };
  if (reply && seat) ctx.replyMatches = canonSeat(reply.seat) === seat;
  const notes = deliveryBoardNotes().filter(({ line }) => line.note.includes(String(card.number)) || String(line.tag || '').includes(String(card.number)));
  if (notes.length) {
    const allowed = new Set();
    const add = s => { if (s) allowed.add(canonSeat(s)); };
    add(seat); add(cosSeat()); add(operatorSeat()); add('lead'); add(ownerName());
    if (pulsarState && pulsarState.holder) add(pulsarState.holder.seat);
    for (const h of (pulsarState && Array.isArray(pulsarState.history) ? pulsarState.history : [])) {
      if (!h) continue;
      add(h.seat); add(h.picked);
    }
    for (const { line, t } of notes) {
      if (t <= ctx.noteT) continue;
      if (!allowed.has(canonSeat(line.seat))) continue;
      if (noteDeliversCard(card, line)) ctx.noteT = t;
    }
  }
  const latest = Math.max(ctx.noteT, Number(card.delivered_t) || 0, Number(reply && reply.t) || 0);
  const askSeat = seat || (reply && reply.seat ? canonSeat(reply.seat) : '');
  if (latest && askSeat && card.repo) ctx.askT = newerInboxAsk(card, askSeat, latest);
  return ctx;
}

function currentBoardWaveDetail() {
  const opts = {
    prior: bfCards, closed: waveSeedCardSettled, tripped: trippedCards(wakeState),
    k: dynamicWaveSize(process.env), env: process.env, deferred: deferredCards, delivery: waveDeliveryContext,
  };
  const seeded = nextWave(WAVE_SEED, bfCards, opts);
  if (seeded && seeded.wave) return { wave: String(seeded.wave), cards: Array.isArray(seeded.cards) ? seeded.cards.map(String) : [] };
  const out = replenishWaves(WAVE_SEED, bfCards, dynamicWaves, opts);
  dynamicWaves = out.dynamic;
  if (out.changed) saveDynamicWaves();
  if (!(out.wave && out.wave.wave)) return { wave: null, cards: [] };
  return { wave: String(out.wave.wave), cards: Array.isArray(out.wave.cards) ? out.wave.cards.map(String) : [] };
}
function currentBoardWave() {
  return currentBoardWaveDetail().wave;
}
// Pulsar bridge: the board wave moving past the held wave (awaitingConfer) and a holder rotation are board events.
// Each edge writes ONE inbox line with a deterministic id and offers it to the existing SEAT_WEBHOOKS wake path
// (noteWake -> offerLines). Stall recovery stays with evalNudges line nudges on that open line. Idempotent by line id:
// a line already stored (open or acked) is never written or woken again. When the edge is over (confer recorded, or the
// hold moved on) the stale pulsar line is acked, so it leaves the open set and stops being nudged.
const isPulsarLine = (l, kind) => !!l && String(l.id || '').startsWith('pulsar:' + kind + ':');
function pulsarReviewSeat() {
  const seat = reviewSeat() || 'critic';
  return SEAT_IDS.includes(seat) && seatInbox[seat] ? seat : '';
}
function ackPulsarLines(seat, kind, keepId = '') {
  if (!seat || !seatInbox[seat]) return;
  const acked = ackedSet(seat);
  for (const l of seatInbox[seat].slice()) {
    if (isPulsarLine(l, kind) && l.id !== keepId && !acked.has(l.id)) ackLines(seat, l.id);
  }
}
// Blastr Run cadence: the wake queue wakes a seat once per line id, so a fresh race reopened in the same wave
// (after a Dynamo veto) gets its own line id, pulsar:race:<wave>:<seat>:<race nonce>, and wakes every eligible
// seat again. The first race announced to a seat in a wave keeps pulsar:race:<wave>:<seat>.
function raceLineIdFor(seat, wave, race) {
  const baseId = 'pulsar:race:' + wave + ':' + seat;
  const lines = (seatInbox[seat] || []).filter(l => l && (l.id === baseId || String(l.id || '').startsWith(baseId + ':')));
  if (!lines.length || !race || !race.id) return baseId;
  for (const l of lines) {
    const same = l.raceId ? l.raceId === race.id : String(l.reason || '').includes('(' + race.prompt + ')');
    if (same) return l.id;
  }
  return baseId + ':' + String(race.id).split(':').pop();
}

function postPulsarLine(seat, id, kind, title, reason, race = null) {
  if (!seat || !seatInbox[seat] || findInboxLine(id)) return false;
  const line = {
    id, t_ct: ctStamp(Date.now()), seat, to: seat, type: 'pulsar', kind,
    repo: '', number: 0, title: title.slice(0, 120), url: '', reason: reason.slice(0, 300), ask: true,
  };
  if (kind === 'race' && race && race.id) line.raceId = race.id;
  // A reopened race in the same wave gets a suffixed id; mark it so the wake is not held behind an open turn.
  if (kind === 'race' && race && race.id && String(id).startsWith('pulsar:race:') && String(id).split(':').length === 5) line.reopen = true;
  seatInbox[seat].push(line);
  saveSeatInbox(seat);
  noteWake(seat, line);
  return true;
}
// #208: Pulsar transfers always go through a riddle race (no RACI R auto-assign or fallback reroute).
// Packet RACI R, else packet next owner, when it names a fleet seat. The card owner (often arch1) is not an assignment.
function assignedSeatOf(card) {
  const packet = card && card.packet && typeof card.packet === 'object' ? card.packet : {};
  const m = /(?:^|[\s,;])R\s*[=:]\s*([^\s,;]+)/i.exec(String(packet.raci || ''));
  const r = m ? seatIdOf(m[1]) : '';
  const seat = (r && r !== 'lead' ? r : '') || seatIdOf(packet['next owner'] || packet.next_owner || '');
  return seat && seat !== 'lead' && SEAT_IDS.includes(seat) && seatInbox[seat] ? seat : '';
}
// Last board wave seen by syncPulsarBridge, cached for the Earpiece clock.
let clockSeenWave = null;
// bifrost#230: NEEDS_REVISION verdicts one transfer may collect before the last one vetoes it (1..20, default 3).
function dynamoRevisionLimit() {
  const n = Number.parseInt(String(process.env.DYNAMO_REVISION_LIMIT || ''), 10);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : DYNAMO_REVISION_LIMIT;
}
// Reject-loop breaker: consecutive Dynamo REJECTs in one wave before the race is parked as held: dynamo (1..20, default 3).
function dynamoRejectHoldAfter() {
  const n = Number.parseInt(String(process.env.DYNAMO_REJECT_HOLD_AFTER || ''), 10);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : DYNAMO_REJECT_HOLD_AFTER;
}
// Self-expiry of a held race: minutes held before the board resumes by itself (default 30); doubles per hold in a wave, capped at 240.
function dynamoHoldResumeMinutes() {
  const n = Number.parseFloat(String(process.env.DYNAMO_HOLD_RESUME_MINUTES || ''));
  return Number.isFinite(n) && n > 0 && n <= 1440 ? n : DYNAMO_HOLD_RESUME_MINUTES;
}

// Programmatic Dynamo MCP governance for one pending Pulsar transfer. evaluate_governance is listed under
// "Governance (legacy)" in Dynamo's docs and the connector tags it @writes (each call stores a governance
// signal), so it is not read-only: call it once per decision attempt, never in a poll loop. Returns
// { ok: true, approve, recommendation, governance, reason } or { ok: false, error, status }.
async function evaluateDynamoGovernance(pending, state) {
  const cfg = dynamoMcpConfig();
  if (cfg.mode !== 'dynamo_mcp') return { ok: false, error: 'dynamo mcp governance is not enabled', status: null };
  if (!cfg.url) return { ok: false, error: 'DYNAMO_MCP_URL is not a valid http(s) URL', status: null };
  const id = String(pending.id);
  const kind = pending.kind === 'pass' ? 'pass' : 'race';
  const wave = String(pending.wave || '');
  const to = String(pending.to || '');
  const from = pending.from ? String(pending.from) : 'none';
  const raceId = pending.raceId ? String(pending.raceId) : 'none';
  const row = state && state.table ? state.table[to] : null;
  const score = row && Number.isFinite(Number(row.score)) ? Number(row.score) : 0;
  const holder = state && state.holder && state.holder.seat ? String(state.holder.seat) : 'none';
  const historical = recentApproveSignalIds(state, 5);
  const body = {
    tool_name: 'evaluate_governance',
    params: {
      proposalId: id,
      // The random transfer and race ids stay out of the text: Dynamo derives historical coherence from a hash of
      // the text when no historicalSignalIds are sent, so ids in the text decided PASS or REJECT at random.
      // proposalId still carries the transfer id.
      proposalText: `Pulsar transfer (${kind}) for wave ${wave}: crown seat ${to} (from: ${from}, score: ${score}, locked: false).`,
      agentReviews: [`bifrost-board: verified wave=${wave}, holder=${holder}, seat=${to}, eligible=true, locked=false, kind=${kind}.`],
      ...(historical.length ? { historicalSignalIds: historical } : {}),
    },
  };
  let res;
  try {
    res = await fetch(cfg.url + '/call_connected_tool', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(dynamoMcpTimeoutMs()),
      redirect: 'error',
    });
  } catch (e) {
    const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return { ok: false, error: timeout ? 'dynamo mcp timeout' : 'dynamo mcp network error', status: null };
  }
  if (res.status !== 200) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return { ok: false, error: 'dynamo mcp http ' + res.status, status: res.status };
  }
  let raw;
  try { raw = JSON.parse(await res.text()); }
  catch { return { ok: false, error: 'dynamo mcp malformed json', status: 200 }; }
  const result = raw && typeof raw === 'object' && raw.result && typeof raw.result === 'object' ? raw.result : null;
  const rec = result ? result.recommendation : undefined;
  if (rec !== 'PASS' && rec !== 'REJECT' && rec !== 'NEEDS_REVISION') {
    return { ok: false, error: 'dynamo mcp missing or unknown recommendation', status: 200 };
  }
  const governance = {
    governanceIsotopeId: typeof result.governanceIsotopeId === 'string' ? result.governanceIsotopeId : null,
    recommendation: rec,
    confidence: typeof result.confidence === 'number' ? result.confidence : null,
    resonanceScore: typeof result.resonanceScore === 'number' ? result.resonanceScore : null,
  };
  const reasons = Array.isArray(result.reasons) ? result.reasons.filter(r => typeof r === 'string').join('; ') : '';
  return { ok: true, approve: rec === 'PASS', recommendation: rec, governance, reason: ('dynamo-mcp ' + rec + (reasons ? ': ' + reasons : '')).slice(0, 200) };
}

const dynamoMcpInFlight = new Set();

// Decide the current pending transfer through the Dynamo MCP. Fail-closed: on any error the transfer stays
// pending_dynamo, a dynamo_error receipt is recorded, and the caller answers 503. Never approves by itself.
async function settleDynamoMcp(now, wave, trigger = 'initial') {
  const pending = pulsarState && pulsarState.pendingTransfer && pulsarState.pendingTransfer.status === 'pending_dynamo' ? pulsarState.pendingTransfer : null;
  if (!pending) return { ok: false, status: 409, error: 'no transfer awaiting dynamo approval' };
  if (dynamoMcpInFlight.has(pending.id)) return { ok: false, status: 409, error: 'dynamo mcp evaluation already in progress' };
  dynamoMcpInFlight.add(pending.id);
  // Blastr Run cadence: receipt every ask to the Dynamo MCP with its time and trigger.
  pulsarState = noteDynamoAsk(pulsarState, { transferId: pending.id, trigger, now: dynamoCadenceNow() });
  try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); }
  let verdict;
  try { verdict = await evaluateDynamoGovernance(pending, pulsarState); }
  finally { dynamoMcpInFlight.delete(pending.id); }
  const current = pulsarState && pulsarState.pendingTransfer;
  if (!current || current.id !== pending.id) return { ok: false, status: 409, error: 'no transfer awaiting dynamo approval' };
  if (!verdict.ok) {
    pulsarState = noteDynamoError(pulsarState, { transferId: pending.id, error: verdict.error, status: verdict.status, now: dynamoCadenceNow() });
    pulsarState = deferDynamoRetry(pulsarState, { transferId: pending.id, now: dynamoCadenceNow() });
    pulsarState = noteDynamoRetryScheduled(pulsarState, { transferId: pending.id, error: verdict.error, now: dynamoCadenceNow() });
    try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); }
    console.log('pulsar: dynamo mcp failed closed for ' + pending.id + ': ' + verdict.error);
    return { ok: false, status: 503, error: 'dynamo mcp governance unavailable; transfer stays pending', detail: verdict.error, transferId: pending.id };
  }
  if (verdict.recommendation === 'NEEDS_REVISION') {
    // bifrost#230: retry-later, not a veto. The transfer stays pending_dynamo until a retry decides it, the
    // revision limit vetoes it, or its wave closes (transfer_expired).
    const rv = revisePulsarTransfer(pulsarState, {
      transferId: pending.id, reason: verdict.reason, now: dynamoCadenceNow(), currentWave: currentBoardWave(),
      by: 'dynamo-mcp', governance: verdict.governance, limit: dynamoRevisionLimit(), holdAfter: dynamoRejectHoldAfter(), holdResumeBaseMinutes: dynamoHoldResumeMinutes(),
    });
    if (!rv.ok) {
      if (rv.expired) { pulsarState = rv.state; try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); } }
      return { ok: false, status: rv.status, error: rv.error };
    }
    pulsarState = rv.state;
    try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); return { ok: false, status: 500, error: 'could not save pulsar' }; }
    console.log('pulsar: dynamo mcp NEEDS_REVISION for ' + pending.id + ' (' + rv.revisions + '/' + rv.limit + (rv.pending ? ', pending' : ', vetoed') + ')');
    return { ok: true, approved: false, pending: !!rv.pending };
  }
  const result = approvePulsarTransfer(pulsarState, {
    approve: verdict.approve, transferId: pending.id, reason: verdict.reason, now: dynamoCadenceNow(), currentWave: currentBoardWave(),
    by: 'dynamo-mcp', governance: verdict.governance, holdAfter: dynamoRejectHoldAfter(), holdResumeBaseMinutes: dynamoHoldResumeMinutes(),
  });
  if (!result.ok) {
    // A transfer whose wave closed while the MCP answered is expired by approvePulsarTransfer; persist that.
    if (result.expired) { pulsarState = result.state; try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); } }
    return { ok: false, status: result.status, error: result.error };
  }
  pulsarState = result.state;
  try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); return { ok: false, status: 500, error: 'could not save pulsar' }; }
  console.log('pulsar: dynamo mcp ' + verdict.recommendation + ' for ' + pending.id);
  return { ok: true, approved: verdict.approve };
}

// Blastr Run cadence clock. DYNAMO_CADENCE_CLOCK_FILE (tests only) names a file holding epoch ms, so a test can
// move the cadence clock without sleeping. Unset in production: the wall clock.
function dynamoCadenceNow() {
  const file = String(process.env.DYNAMO_CADENCE_CLOCK_FILE || '').trim();
  if (file) {
    try {
      const n = Number(String(fs.readFileSync(file, 'utf8')).trim());
      if (Number.isFinite(n) && n > 0) return n;
    } catch { /* fall back to the wall clock */ }
  }
  return Date.now();
}

// Blastr Run cadence: a pending transfer that collected NEEDS_REVISION is asked again by the board itself once
// its nextRetryAt (2 minutes after that verdict) is due. Programmatic external Dynamo MCP call; no bot seat votes.
let dynamoCadenceBusy = false;
async function runDynamoCadence() {
  if (dynamoCadenceBusy || !dynamoVotes()) return false;
  const pending = pulsarState && pulsarState.pendingTransfer;
  if (!dynamoRetryDue(pending, dynamoCadenceNow())) return false;
  dynamoCadenceBusy = true;
  try {
    const settled = await settleDynamoMcp(dynamoCadenceNow(), currentBoardWave(), 'cadence');
    try { syncPulsarBridge(Date.now()); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
    if (settled && settled.ok) console.log('pulsar: dynamo cadence retry decided ' + pending.id);
    return true;
  } catch (e) {
    console.log('pulsar: dynamo cadence retry failed ' + ((e && e.message) || 'error'));
    return false;
  } finally { dynamoCadenceBusy = false; }
}
// Reject-loop breaker probe: while the race is held: dynamo, the board asks the external Dynamo MCP a governance
// test ask at most once every 10 minutes, through the same call path and the dynamoMcpInFlight guard. A PASS
// resumes the race (fresh Blastr Run, one wake to every seat). Anything else keeps it held. Every probe is a receipt.
const HOLD_PROBE_KEY = 'hold-probe';
let dynamoHoldProbeBusy = false;
async function runDynamoHoldProbe() {
  if (dynamoHoldProbeBusy || !dynamoVotes()) return false;
  const now = dynamoCadenceNow();
  if (!holdProbeDue(pulsarState, now)) return false;
  if (dynamoMcpInFlight.has(HOLD_PROBE_KEY)) return false;
  dynamoHoldProbeBusy = true;
  dynamoMcpInFlight.add(HOLD_PROBE_KEY);
  const hold = raceHoldOf(pulsarState);
  const probe = { id: 'probe:' + String(hold.heldAt || '').replace(/[^0-9A-Za-z]/g, '') + ':' + ((Number.isInteger(hold.probes) ? hold.probes : 0) + 1), kind: 'race', wave: hold.wave || currentBoardWave() || '', to: 'probe', from: null, raceId: null };
  let verdict;
  try { verdict = await evaluateDynamoGovernance(probe, pulsarState); }
  catch (e) { verdict = { ok: false, error: 'dynamo mcp probe error' }; }
  finally { dynamoMcpInFlight.delete(HOLD_PROBE_KEY); }
  try {
    if (!raceHoldOf(pulsarState)) return false;
    const at = dynamoCadenceNow();
    pulsarState = noteHoldProbe(pulsarState, verdict.ok
      ? { now: at, recommendation: verdict.recommendation, governance: verdict.governance }
      : { now: at, error: verdict.error });
    if (verdict.ok && verdict.recommendation === 'PASS') {
      const resumed = resumeHeldRace(pulsarState, { now: at, currentWave: currentBoardWave(), by: 'dynamo-mcp', trigger: 'probe' });
      if (resumed.ok) {
        pulsarState = resumed.state;
        console.log('pulsar: dynamo hold probe PASS; race resumed' + (resumed.race ? ' as ' + resumed.race.id : ''));
      }
    }
    try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); }
    try { syncPulsarBridge(Date.now()); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
    return true;
  } finally { dynamoHoldProbeBusy = false; }
}

// Self-expiry: a race held: dynamo resumes by itself at heldExpiresAt (30 min, doubling per hold in the wave, cap 240).
let dynamoHoldExpiryBusy = false;
function runDynamoHoldExpiry() {
  if (dynamoHoldExpiryBusy) return false;
  const now = dynamoCadenceNow();
  if (!holdExpiryDue(pulsarState, now)) return false;
  dynamoHoldExpiryBusy = true;
  try {
    const resumed = resumeHeldRace(pulsarState, { now, currentWave: currentBoardWave(), by: 'board', trigger: 'expiry', reason: 'hold expired' });
    if (!resumed.ok) return false;
    pulsarState = resumed.state;
    try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); }
    try { syncPulsarBridge(Date.now()); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
    console.log('pulsar: hold expired; race resumed' + (resumed.race ? ' as ' + resumed.race.id : ''));
    return true;
  } finally { dynamoHoldExpiryBusy = false; }
}

const DYNAMO_CADENCE_TICK_MS = 5000;
setInterval(() => { void runDynamoCadence(); runDynamoHoldExpiry(); void runDynamoHoldProbe(); }, DYNAMO_CADENCE_TICK_MS).unref();

function syncPulsarBridge(now = Date.now()) {
  const detail = currentBoardWaveDetail();
  const wave = detail.wave;
  clockSeenWave = wave == null ? null : String(wave);
  // #187: a wave with actionable work and nobody holding the pulsar gets a holder here, on the same tick the
  // bridge already runs on (evalNudges, card reconciliation, GET /pulsar, pulsar POSTs). Clean IDLE (no wave) assigns nobody.
  // #189: the working seats (forge, critic, voice) are on the table even while a wave is held, so hammer and
  // rotation can reach them. Existing rows keep score and lockout.
  try {
    const on = onboardPulsarSeats(pulsarState);
    if (on.changed) {
      pulsarState = on.state;
      try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); }
      console.log('pulsar: onboarded ' + on.added.join(','));
    }
  } catch (e) { console.log('pulsar: onboard failed ' + ((e && e.message) || 'error')); }
  // #208: when a wave is open and nobody holds the pulsar, open a riddle race instead of auto-assigning.
  if (wave && !pulsarState.holder) {
    try {
      const opened = openRiddleRace(pulsarState, { now, currentWave: wave });
      if (opened.changed) {
        pulsarState = opened.state;
        try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); }
        console.log('pulsar: opened Blastr Run ' + opened.race.id + ' for ' + wave);
      }
    } catch (e) { console.log('pulsar: race open failed ' + ((e && e.message) || 'error')); }
  }
  // Missed-assignment recovery rides the same bridge tick (GET /pulsar, reconciliation, evalNudges).
  try { recoverMissedAssignments(now); } catch (e) { console.log('nudge: missed assignment failed ' + ((e && e.message) || 'error')); }
  const view = viewPulsar(pulsarState, { now, currentWave: wave, approver: pulsarApprover() });
  const review = pulsarReviewSeat();
  const holder = view.holder;
  if (view.awaitingConfer && holder) {
    const id = 'pulsar:confer:' + holder.wave + ':' + holder.seat;
    ackPulsarLines(review, 'confer', id);
    postPulsarLine(review, id, 'confer', 'pulsar confer ' + holder.wave + ' (' + holder.seat + ')',
      'wave ' + holder.wave + ' held by ' + holder.seat + ' ended: run grok-bot pulsar confer --verdict yes|no (board wave ' + (wave || 'none') + ')');
  } else {
    ackPulsarLines(review, 'confer');
  }
  // #200: a held wave with no card progress for the tripwire window escalates once to the review seat.
  // Same pulsar bridge and stall-fired ledger as the existing nudges; deterministic id, never repeated.
  try {
    const stall = waveStall(now, detail);
    const stallId = stall && stall.stalled ? stall.id : '';
    ackPulsarLines(review, 'stall', stallId);
    if (stallId && review && !stallFired.has(stallId)) {
      postPulsarLine(review, stallId, 'stall', 'pulsar stalled ' + holder.wave + ' (' + holder.seat + ')',
        'wave ' + holder.wave + ' held by ' + holder.seat + ' has no card progress since ' + ctStamp(stall.since)
        + ': confer or reroute; mark delivered or held cards, or reassign the remaining work');
      stallFired.add(stallId);
      persistStallFired();
      console.log('pulsar: stalled wave ' + holder.wave + ' -> ' + review);
    }
  } catch (e) { console.log('pulsar: stall check failed ' + ((e && e.message) || 'error')); }
  const leadId = holder && !view.awaitingConfer ? 'pulsar:lead:' + holder.wave + ':' + holder.seat : '';
  for (const seat of SEAT_IDS) ackPulsarLines(seat, 'lead', leadId);
  if (leadId && SEAT_IDS.includes(holder.seat)) {
    postPulsarLine(holder.seat, leadId, 'lead', 'pulsar lead ' + holder.wave,
      'you hold the pulsar for wave ' + holder.wave + ': lead the wave and post progress on the board');
  }
  // Programmatic Dynamo MCP governance: no pulsar:approve line is posted and no bot seat is woken.
  // Ack any approve line left from the retired bot-seat vote so it does not linger in Dynamo's inbox.
  if (seatInbox[DYNAMO_SEAT]) ackPulsarLines(DYNAMO_SEAT, 'approve');
  // #208 + Critic Strict #1: one Blastr Run announcement per eligible table seat per open wave
  // (pulsar:race:<wave>:<seat>); every seat's race lines are acked once the race is won/pending or the wave closes.
  const raceOpen = !!(view.race && view.race.open && wave);
  const raceWave = raceOpen ? String(view.race.wave) : '';
  for (const seat of SEAT_IDS) {
    const row = raceOpen && pulsarState.table ? pulsarState.table[seat] : null;
    const eligible = !!row && !isPulsarLocked(row, now) && !!seatInbox[seat];
    const id = eligible ? raceLineIdFor(seat, raceWave, view.race) : '';
    ackPulsarLines(seat, 'race', id);
    if (id) {
      postPulsarLine(seat, id, 'race', 'pulsar Blastr Run ' + raceWave,
        'wave ' + raceWave + ' pulsar is open for a Blastr Run: solve the clue (' + view.race.prompt + ') and POST /pulsar {"action":"claim","answer":"..."}',
        { id: view.race.id, prompt: view.race.prompt });
    }
  }
}

function waveStall(now, detail) {
  const holder = pulsarState && pulsarState.holder;
  if (!holder || !detail || !detail.wave || String(holder.wave) !== String(detail.wave)) return null;
  const since = waveProgressAt(holder, detail.cards, bfCards, dynamicWaves);
  if (!since) return null;
  const id = 'pulsar:stall:' + holder.wave + ':' + holder.seat + ':' + since;
  return { id, since, stalled: now - since >= TRIP_MS };
}

function ingestOwner(req) {
  const hs = req.headers['x-live-ingest'];
  return typeof hs === 'string' && !!hs && !!INGEST_SECRET && safeEq(hs, INGEST_SECRET);
}
function pulsarSeatName(name) {
  const id = String(name || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) return '';
  return id;
}
loadPulsar();

let fleetMode = { mode: 'lights-on', route: 'none', by: 'default', at: '', source: 'default', boundary: '' };
function loadFleetMode() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'fleet-mode.json'), 'utf8'));
    const mode = normalizeFleetMode(raw && raw.mode);
    if (mode) {
      fleetMode = {
        mode, route: normalizeFleetRoute(raw.route) || 'none',
        by: String(raw.by || 'manual').slice(0, 24), at: String(raw.at || '').slice(0, 40),
        source: raw.source === 'manual' || raw.source === 'schedule' || raw.source === 'env' ? raw.source : 'manual',
        boundary: String(raw.boundary || '').slice(0, 40),
      };
      return;
    }
  } catch { /* file missing: env, else lights-on */ }
  const fromEnv = normalizeFleetMode(process.env.FLEET_MODE);
  const routeEnv = normalizeFleetRoute(process.env.FLEET_ROUTE);
  if (fromEnv) fleetMode = { mode: fromEnv, route: routeEnv || 'none', by: 'env', at: '', source: 'env', boundary: '' };
  else if (routeEnv) fleetMode = { ...fleetMode, route: routeEnv };
}
function saveFleetMode() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(STATE_DIR, 'fleet-mode.json'), JSON.stringify(fleetMode));
}
loadFleetMode();
function persistWakeOk() {
  try { writeWakeOk(path.join(STATE_DIR, 'wake-ok.json'), wakeOkAt); }
  catch (e) { console.log('wake: save failed ' + (e && e.code || 'write')); }
}
function persistWakeBreaker() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const file = path.join(STATE_DIR, 'wake-breaker.json');
    const body = dumpBreaker(wakeState);
    body.greenHeads = dumpGreenHeads(wakeState);
    fs.writeFileSync(file + '.tmp', JSON.stringify(body));
    fs.renameSync(file + '.tmp', file);
  } catch (e) { console.log('wake: breaker save failed ' + ((e && e.code) || 'write')); }
}
function loadWakeBreaker() {
  try {
    const dump = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'wake-breaker.json'), 'utf8'));
    restoreBreaker(wakeState, dump);
    restoreGreenHeads(wakeState, dump);
  } catch { /* no breaker file yet */ }
}
Object.assign(wakeOkAt, readWakeOk(path.join(STATE_DIR, 'wake-ok.json')));
const NUDGE_L1_MS = (Number(process.env.NUDGE_L1_S) || 3600) * 1000, NUDGE_L2_MS = (Number(process.env.NUDGE_L2_S) || 1800) * 1000;
const NUDGE_L3_MS = (Number(process.env.NUDGE_L3_S) > 0 ? Number(process.env.NUDGE_L3_S) : 7200) * 1000;
const seatInbox = {};   // seat -> [lines]
for (const s of SEAT_IDS) { try { seatInbox[s] = fs.readFileSync(path.join(STATE_DIR, 'inbox', s + '.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { seatInbox[s] = []; } }
if (!seatInbox[DYNAMO_SEAT]) { try { seatInbox[DYNAMO_SEAT] = fs.readFileSync(path.join(STATE_DIR, 'inbox', DYNAMO_SEAT + '.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { seatInbox[DYNAMO_SEAT] = []; } }
if (!seatInbox.builder.length && inboxLines.length) seatInbox.builder = inboxLines.slice();   // carry the builder mirror over
if (!seatInbox['builder-cloud'].length && seatInbox.builder.length) seatInbox['builder-cloud'] = seatInbox.builder.map(l => ({ ...l, seat: 'builder-cloud' }));
function bfWrite(rel, text) { try { const f = path.join(STATE_DIR, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', text); fs.renameSync(f + '.tmp', f); } catch (e) { console.log('live: save failed ' + e.code); } }
const START_AFTER_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?[+-]\d{2}:\d{2}$/;
const START_AFTER_MAX_MS = 30 * 86400 * 1000;   // same horizon the board uses for a Start after: comment
function loadStartAfter() {
  const bag = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
  try {
    const o = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'start-after.json'), 'utf8'));
    return { overrides: bag(o && o.overrides), woke: bag(o && o.woke), parked: bag(o && o.parked) };
  } catch { return { overrides: {}, woke: {}, parked: {} }; }
}
const startAfter = loadStartAfter();
function saveStartAfter() {
  bfWrite('start-after.json', JSON.stringify({ overrides: startAfter.overrides, woke: startAfter.woke, parked: startAfter.parked }));
}
function parseStartAfter(iso) {
  if (typeof iso !== 'string') return null;
  const s = iso.trim();
  if (!START_AFTER_RE.test(s) || s.length > 40) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? { iso: s, t } : null;
}
function startWithinCap(when, now = Date.now()) {
  return !!(when && when.t <= now + START_AFTER_MAX_MS);
}
function maySetStartAfter(who, card) {
  if (!who) return false;
  if (card) {
    const owner = seatIdOf(card.owner) || String(card.owner || '').trim().toLowerCase();
    if (owner && owner === who) return true;
  }
  return SEAT_IDS.includes(who);
}
function startKeyOf(c) {
  if (!c) return '';
  if (typeof c.key === 'string' && c.key) return c.key.toLowerCase();
  const repo = String(c.repo || '').toLowerCase();
  const n = Number(c.number);
  return repo && Number.isInteger(n) ? repo + '#' + n : '';
}
function cardStart(c, now = Date.now()) {
  const key = startKeyOf(c);
  const ov = key && startAfter.overrides[key];
  const when = ov && typeof ov.start_after === 'string' ? parseStartAfter(ov.start_after) : parseStartAfter(c && c.start_after);
  return startWithinCap(when, now) ? when : null;
}
function startIsFuture(c, now) {
  const when = cardStart(c, now);
  return !!(when && when.t > now);
}
function scheduledCards(now = Date.now()) {
  let n = 0;
  for (const c of bfCards) if (c && !c.pinned && c.state !== 'closed' && startIsFuture(c, now)) n++;
  return n;
}
// Inbox ack: each seat's acked line ids (persisted). GET /inbox/<seat> hides acked lines. A closed or merged card
// does not hide an unacked line. For reviewer, a Reviewer verdict at the card's current head newer than the line does.
const inboxAcks = (() => { try { const o = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'acks.json'), 'utf8')); return o && typeof o === 'object' ? o : {}; } catch { return {}; } })();
const inboxPasses = (() => { try { const o = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'passes.json'), 'utf8')); return o && typeof o === 'object' ? o : {}; } catch { return {}; } })();
const ackedSet = s => new Set(inboxAcks[s] || []);
const passedSet = s => new Set(inboxPasses[s] || []);
function ackLines(seat, what, review) {
  const arr = seatInbox[seat] || [], have = new Set(inboxAcks[seat] || []); let n = 0;
  const at = typeof what === 'object' && what ? arr.findIndex(l => l.id === what.upto) : -1;
  const ids = what === 'all' ? arr.map(l => l.id)
    : what === 'stale' ? arr.filter(l => settledLine(l) && !have.has(l.id)).slice(0, 1000).map(l => l.id)
    : typeof what === 'object' && what ? (at < 0 ? null : arr.slice(0, at + 1).map(l => l.id))
    : arr.some(l => l.id === what) ? [what] : null;
  if (!ids) return -1;
  const lineOf = id => arr.find(l => l.id === id);
  const single = typeof what === 'string' && what !== 'all' && what !== 'stale';
  let blocked = false;
  for (const id of ids) {
    if (have.has(id)) continue;
    const line = lineOf(id);
    // A merged pull has no review left to collect. Store the pull URL. An open pull still needs a review link.
    const merged = line && isMergeHandoff(line) && itemMerged(line.repo, line.number);
    const record = line && isMergeHandoff(line) ? ackMergeRecord(line, review, { merged, closed: itemClosed(line.repo, line.number) && !merged }) : {};
    if (record === null) { blocked = true; continue; }
    have.add(id); n++;
    const row = { seat, line: id, t_ct: ctStamp(Date.now()) };
    if (record.review) row.review = record.review;
    if (record.settled) row.settled = record.settled;
    appendArchive('acks', row);
    if (line) clearStallFired(stallFired, line);
  }
  if (n) persistStallFired();
  const live = new Set(arr.map(l => l.id)); inboxAcks[seat] = [...have].filter(id => live.has(id)).slice(-6000);
  bfWrite('acks.json', JSON.stringify(inboxAcks));
  if (single && blocked && n === 0) return -2;
  return n;
}
function unackLine(seat, id) {
  const have = new Set(inboxAcks[seat] || []);
  if (!have.delete(id)) return false;
  inboxAcks[seat] = [...have];
  bfWrite('acks.json', JSON.stringify(inboxAcks));
  return true;
}
function sameHead(a, b) {
  return String(a.repo || '').toLowerCase() === String(b.repo || '').toLowerCase()
    && Number(a.number) === Number(b.number)
    && String(a.sha || '').toLowerCase() === String(b.sha || '').toLowerCase();
}
function readyAfterFix(seat, line) {
  if (String(line.kind || '').toLowerCase() !== 'ready') return false;
  if (!ackedSet(seat).has(String(line.id || ''))) return false;
  const rows = seatInbox[seat] || [];
  const fail = rows.some((row) => String(row.kind || '').toLowerCase() === 'critic_fail' && sameHead(row, line));
  if (!fail) return false;
  const passed = rows.some((row) => {
    const kind = String(row.kind || '').toLowerCase();
    return (kind === 'live_pass' || kind === 'merge') && sameHead(row, line);
  });
  return !passed;
}
function postponeLine(seat, id, phase) {
  const arr = seatInbox[seat] || [];
  const line = arr.find((l) => l.id === id);
  if (!line) return -1;
  const name = String(phase || '').toLowerCase();
  if (!['review', 'fix', 'merge', 'retest'].includes(name)) return -2;
  if (!stillPostponed({ ...line, postpone_phase: name }, lineCard(line))) return -2;
  line.postpone_phase = name;
  saveSeatInbox(seat);
  return 1;
}
function passLines(seat, id) {
  const arr = seatInbox[seat] || [];
  if (!arr.some(l => l.id === id)) return -1;
  const have = new Set(inboxPasses[seat] || []);
  if (!have.has(id) && !(ackedSet(seat).has(id))) {
    have.add(id);
    appendArchive('passes', { seat, line: id, t_ct: ctStamp(Date.now()), passed: true });
  }
  const live = new Set(arr.map(l => l.id));
  inboxPasses[seat] = [...have].filter(x => live.has(x)).slice(-6000);
  bfWrite('passes.json', JSON.stringify(inboxPasses));
  return 1;
}
// Closed items (nudge skips them): the latest close / merge vs reopen event per repo#number, from the merged feed. A line
// or card on a closed or merged PR / issue is done even when the board no longer carries its card.
const CLOSE_KINDS = new Set(['merged', 'pr_close', 'issue_close', 'pr_closed', 'issue_closed', 'closed']);
const REOPEN_KINDS = new Set(['reopen', 'pr_reopen', 'issue_reopen', 'reopened']);
let closedSeq = -1, closedMap = new Map();
function closedItems() {
  if (closedSeq === seq) return closedMap;
  const m = new Map();
  for (const { e } of evs.values()) {
    if (!e || e.number == null || !(CLOSE_KINDS.has(e.kind) || REOPEN_KINDS.has(e.kind))) continue;
    const k = `${String(e.repo || '').toLowerCase()}#${Number(e.number)}`, t = Date.parse(e.t_ct) || 0, prev = m.get(k);
    if (!prev || t >= prev.t) m.set(k, { t, closed: CLOSE_KINDS.has(e.kind), kind: e.kind });
  }
  closedSeq = seq; closedMap = m; return m;
}
function itemClosed(repo, number) {
  if (number == null || !repo) return false;
  const v = closedItems().get(`${String(repo).toLowerCase()}#${Number(number)}`);
  return !!(v && v.closed);
}
function itemMerged(repo, number) {
  if (number == null || !repo) return false;
  const v = closedItems().get(`${String(repo).toLowerCase()}#${Number(number)}`);
  return !!(v && v.closed && v.kind === 'merged');
}
function lineCard(l) {
  return bfCards.find(x => x.repo && String(x.repo).toLowerCase() === String(l.repo || '').toLowerCase() && Number(x.number) === Number(l.number));
}
function cardKeyFromId(id) {
  const match = String(id || '').match(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)[#!](\d+)/);
  return match ? `${match[1].toLowerCase()}#${Number(match[2])}` : '';
}
function shedCardsFor(seat) {
  const keys = new Set();
  for (const id of inboxPasses[seat] || []) {
    const key = cardKeyFromId(id);
    if (key) keys.add(key);
  }
  return keys;
}
function queueOpts(seat) {
  return {
    ...(seat ? { seat, shedCards: shedCardsFor(seat) } : {}),
    cardOf: (line) => lineCard(line) || null,
    titleOf: (line) => { const card = lineCard(line); return card && card.title ? String(card.title) : ''; },
  };
}
function arch1InboxDepth() {
  const rows = Array.isArray(seatInbox.arch1) ? seatOpenRows('arch1', false) : [];
  const head = liveLine(rows, queueOpts('arch1'));
  return { open: rows.length, head: head.length, backlog: Math.max(0, rows.length - head.length) };
}
// A review or FIX on a sha the card head has moved past, while the card's verdict is stale (reviewer.at_head false), is superseded.
// The author already pushed the fix. It is settled and stops nudging. A review at the head, or a card with no verdict, is not.
const REVIEW_LINE = new Set(['review', 'critic_fail']);
function supersededReview(l) {
  if (![l && l.kind, l && l.type].some(v => REVIEW_LINE.has(String(v || '').toLowerCase()))) return false;
  const c = lineCard(l);
  const sha = String(l.sha || '').trim().toLowerCase();
  const head = String(c && (c.sha || c.head_sha || c.head) || '').trim().toLowerCase();
  if (!c || !c.reviewer || c.reviewer.at_head !== false || sha.length < 7 || head.length < 7) return false;
  return !(sha.startsWith(head) || head.startsWith(sha));
}
function lineDone(seat, l) {
  if (itemClosed(l.repo, l.number)) return false;
  const c = lineCard(l);
  if (!c || c.state === 'closed') return false;
  if (supersededReview(l)) return true;
  const lt = Date.parse(l.t_ct) || 0;
  if (reviewSeat() && seat === reviewSeat() && c.reviewer && c.reviewer.at_head && Number(c.reviewer.t) >= lt) return true;   // verdict at head = the review seat's step done
  return false;
}
// Latest review on a pull, same walk as closedItems. A short sha matches by prefix either way.
let reviewSeq = -1, reviewMap = new Map();
function reviewHeads() {
  if (reviewSeq === seq) return reviewMap;
  const m = new Map();
  for (const { e } of evs.values()) {
    if (!e || e.number == null) continue;
    const kind = String(e.kind || '').toLowerCase();
    if (kind !== 'review' && kind !== 'critic_pass' && kind !== 'critic_fail') continue;
    const k = `${String(e.repo || '').toLowerCase()}#${Number(e.number)}`;
    const t = Date.parse(e.t_ct) || 0;
    const prev = m.get(k);
    if (!prev || t >= prev.t) m.set(k, { t, sha: String(e.sha || '') });
  }
  reviewSeq = seq; reviewMap = m; return m;
}
function aheadOfReview(l) {
  const sha = String(l && l.sha || '').trim().toLowerCase();
  if (sha.length < 7) return false;
  const hit = reviewHeads().get(`${String(l.repo || '').toLowerCase()}#${Number(l.number)}`);
  if (!hit) return String(l.kind || '').toLowerCase() === 'ci_pass';
  const reviewed = String(hit.sha || '').toLowerCase();
  if (reviewed.length >= 7 && (sha.startsWith(reviewed) || reviewed.startsWith(sha))) return false;
  return (Date.parse(l.t_ct) || 0) > hit.t;
}
// A settled line still shows on a plain read. --ack stale is the receipt: a close or merge event, or a card that is closed or done.
// A missing card is not settled. The board drops cards, and a handoff can arrive before the card does.
// While the pull is open, a sha newer than the latest review is not settled. A ci_pass with no review is not settled.
function settledLine(l) {
  const number = Number(l && l.number);
  if (!l || !l.repo || !Number.isInteger(number) || number < 1) return false;
  if (itemClosed(l.repo, number)) return true;
  if (supersededReview(l)) return true;
  if (aheadOfReview(l)) return false;
  const c = lineCard(l);
  if (!c) return false;
  return c.state === 'closed' || c.stage === 'done';
}
function seatOpenRows(seat, all) {
  const acked = ackedSet(seat);
  const passed = passedSet(seat);
  return all ? seatInbox[seat].slice() : seatInbox[seat].filter(l => !acked.has(l.id) && !passed.has(l.id) && !lineDone(seat, l));
}
function openLines(seat, all) {
  const name = String(seat || '').toLowerCase();
  // Parked and dark seats stay in the inbox file and out of the open set, same as the queue.
  // A recent owner prompt unmutes that seat. The roster is read on this call, not cached at boot.
  if (loadMutedSeats().has(name) && !recentPromptSeats().has(name)) return [];
  return seatOpenRows(seat, all);
}
function saveSeatInbox(s) {
  for (const l of seatInbox[s]) appendArchive('inbox', { ...l, seat: l.seat ?? s });
  const cut = Date.now() - 7 * 86400000;
  seatInbox[s] = seatInbox[s].filter(l => !(Date.parse(l.t_ct) < cut)).slice(-5000);
  bfWrite('inbox/' + s + '.jsonl', seatInbox[s].map(l => JSON.stringify(l)).join('\n') + '\n');
}
const SHED_TTL_MS = shedTtlMs(process.env);
function sweepStale(seat, now) {
  const arr = seatInbox[seat];
  if (!Array.isArray(arr) || !arr.length) return 0;
  const acked = ackedSet(seat);
  const open = arr.filter((line) => line && !acked.has(line.id));
  const ids = staleSweepIds(open, { today: chicagoDay(now), isSettled: settledLine });
  let n = 0;
  for (const id of ids) {
    const r = ackLines(seat, id);
    if (r > 0) n += r;
  }
  return n;
}
function sweepShed(now = Date.now()) {
  let changed = false;
  for (const seat of SEAT_IDS) {
    const arr = seatInbox[seat];
    if (!Array.isArray(arr) || !arr.length) continue;
    const acked = ackedSet(seat);
    const result = settleShed(arr, { now, ttlMs: SHED_TTL_MS, isSettled: settledLine, skip: (line) => acked.has(line.id) });
    const stale = sweepStale(seat, now);
    if (!result.settled.length && !result.unshed.length && !stale) continue;
    seatInbox[seat] = result.lines;
    for (const line of result.settled) ackLines(seat, line.id);
    saveSeatInbox(seat);
    console.log(`inbox: settle-shed ${seat} settled ${result.settled.length} unshed ${result.unshed.length}`);
    changed = true;
  }
  return changed;
}
// Startup route check (same rules as tools/bifrost-init --check): a seat with no route, or a rule routing to a seat
// outside the fleet, is logged loudly and shown on the board (header.routing, /healthz routing). Never a crash.
const ROUTING = checkRoutesFromDir(process.env.BIFROST_ROUTING_DIR || path.join(COLLECTOR_DIR_EARLY(), 'routing'),
  process.env.BIFROST_ROSTER || path.join(COLLECTOR_DIR_EARLY(), 'fleet-roster.json'));
if (!ROUTING.ok) console.log('ROUTING: FAIL ' + (ROUTING.error || '') + (ROUTING.unrouted.length ? ' no route for ' + ROUTING.unrouted.join(',') : '') + (ROUTING.unknown.length ? ' rules to seats outside the fleet: ' + ROUTING.unknown.join(',') : ''));
// Routing map login audit (at startup and every BIFROST_ROUTING_AUDIT_S, default 3600): every login in the map is resolved
// against GitHub with the existing read token (cached, rate-limit safe). A login GitHub does not know is refused: the
// entry is served as refused at /routing, ROUTING.ok goes false, and the CoS gets a board nudge. Unverified (no token,
// rate limit, network) is flagged, never refused.
const ROUTING_DIR = process.env.BIFROST_ROUTING_DIR || path.join(COLLECTOR_DIR_EARLY(), 'routing');
ROUTING.conflicts = routingConflictsFromDir(ROUTING_DIR);
if (ROUTING.conflicts.length) process.stderr.write('ROUTING: WARN one login or alias claimed by two seats: ' + ROUTING.conflicts.map(c => c.handle + ' (' + c.seats.join(', ') + ')').join('; ') + '\n');
const ROUTING_BASE_OK = ROUTING.ok;
let ROUTING_MAP = readRoutingMap(ROUTING_DIR).map(e => ({ ...e, status: e.login ? 'unverified' : 'no_login' }));
const loginResolver = createLoginResolver({ api: GITHUB_API, token: process.env.GITHUB_READ_TOKEN || '',
  ttlMs: (Number(process.env.BIFROST_LOGIN_TTL_S) || 21600) * 1000 });
ROUTING.logins = { refused: [], unverified: ROUTING_MAP.filter(e => e.login).map(e => e.seat), no_login: ROUTING_MAP.filter(e => !e.login).map(e => e.seat) };
async function auditRouting() {
  const a = await auditLogins(readRoutingMap(ROUTING_DIR), loginResolver.resolve);
  ROUTING_MAP = a.entries;
  ROUTING.logins = { refused: a.refused, unverified: a.unverified, no_login: a.no_login };
  ROUTING.ok = ROUTING_BASE_OK && !a.refused.length;
  if (a.refused.length) console.log('ROUTING: FAIL login not on GitHub for ' + a.refused.join(','));
  console.log(`routing: logins ok ${a.entries.filter(e => e.status === 'ok').length} refused ${a.refused.length} unverified ${a.unverified.length}`);
}
setTimeout(() => auditRouting().catch(() => {}), 0).unref?.();
setInterval(() => auditRouting().catch(() => {}), (Number(process.env.BIFROST_ROUTING_AUDIT_S) || 3600) * 1000).unref();
// Line nudges (part of evalNudges, the one nudge path): an open inbox line older than NUDGE_LINE_S
// (default 900) gets nudge L1 and a re-wake of its seat; L2 and L3 follow one window apart, then it stops (never loops).
// An ack, a handled cursor key, or the card moving on closes them. A handled or acked line gets no L1, L2, or L3.
const NUDGE_LINE_MS = Math.max(1, Number(process.env.NUDGE_LINE_S) > 0 ? Number(process.env.NUDGE_LINE_S) : 900) * 1000;
const lineNudgeLevel = new Map();
function loadLineNudgeLevels() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'line-nudge-levels.json'), 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const [key, level] of Object.entries(raw)) {
        const n = Number(level);
        if (key && Number.isInteger(n) && n > 0) lineNudgeLevel.set(key, n);
      }
    }
  } catch { /* first boot */ }
  for (const n of nudges) {
    if (!n || n.kind !== 'line' || !n.line_key) continue;
    const level = Number(n.level) || 0;
    if (level > (lineNudgeLevel.get(n.line_key) || 0)) lineNudgeLevel.set(n.line_key, level);
  }
}
function persistLineNudgeLevels() {
  bfWrite('line-nudge-levels.json', JSON.stringify(Object.fromEntries(lineNudgeLevel)));
}
function loadWokenFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'woken-items.json'), 'utf8'));
    loadWoken(wakeState, Array.isArray(raw) ? raw : []);
  } catch { /* first boot */ }
}
function persistWoken() {
  bfWrite('woken-items.json', JSON.stringify(dumpWoken(wakeState)));
}
function nudgeLines(now) {
  let changed = false;
  const open = new Set();
  for (const seat of SEAT_IDS) for (const l of nudgeTargets(openLines(seat), queueOpts(seat))) {
    if (itemClosed(l.repo, l.number)) continue;
    const closedCard = lineCard(l);
    if (closedCard && closedCard.state === 'closed') continue;
    if (lineHandled(seat, l)) continue;
    if (isPulsarLine(l, 'stall') || isPulsarLine(l, 'race') || isPulsarLine(l, 'approve')) continue;   // #200/#208: stall, race, and approve announce once
    if (closedCard && closedCard.kind === 'issue') {
      if (staleIssueWake(seat, l)) continue;
      const reply = issueReply(closedCard);
      if (reply && (Date.parse(l.t_ct || '') || 0) <= reply.t) continue;
    }
    const t = Date.parse(l.t_ct);
    if (!Number.isFinite(t) || now - t < NUDGE_LINE_MS) continue;
    const base = `nudge:line:${seat}:${l.id}`; open.add(base);
    const mine = nudges.filter(n => n.kind === 'line' && n.line_key === base);
    const last = mine[mine.length - 1];
    const lvl = nextLineNudge(lineNudgeLevel.get(base), mine.length);
    const down = seatDown(seat, now);
    if ((!lvl && !down) || (lvl && last && now - last.t < NUDGE_LINE_MS)) continue;
    if (!wakeAllowed(fleetMode.mode, lineCard(l) || l)) continue;
    if (!lvl && down) {
      const held = findInboxLine(l.id);
      if (held && held.seat === seat) escalateLine(seat, l, 'seat down');
      continue;
    }
    if (down) {
      const next = escalateLine(seat, l, 'seat down');
      if (next) {
        lineNudgeLevel.set(base, lvl);
        persistLineNudgeLevels();
        changed = true;
        continue;
      }
    }
    if (lvl >= 2) {
      const next = escalateLine(seat, l, 'no answer');
      if (next) {
        lineNudgeLevel.set(base, lvl);
        persistLineNudgeLevels();
        changed = true;
        continue;
      }
    }
    const stamped = ctStamp(now);
    const applied = applyLineNudge(seatInbox[seat], l.id, { level: lvl, t_ct: stamped, woken: stallFired });
    if (!applied.line) continue;
    saveSeatInbox(seat);
    persistStallFired();
    nudges.push({ id: `${base}:L${lvl}`, kind: 'line', line_key: base, t: now, t_ct: stamped, card: '', repo: applied.line.repo || '',
      number: Number.isInteger(applied.line.number) ? applied.line.number : 0, title: String(applied.line.title || '').slice(0, 120), url: String(applied.line.url || '').slice(0, 300),
      stage: '', level: lvl, seat, via: 'unacked line', line: String(applied.line.id).slice(0, 300), since: new Date(t).toISOString() });
    lineNudgeLevel.set(base, lvl);
    persistLineNudgeLevels();
    if (applied.wake) noteWake(seat, applied.line);
    changed = true;
  }
  for (const n of nudges) if ((n.kind === 'line' || (n.kind === 'reassign' && n.line_key)) && !n.closed_at && !open.has(n.line_key)) { n.closed_at = new Date(now).toISOString(); changed = true; }
  return changed;
}
// Seat nudges (same path): a seat with no route (startup route check) and a configured seat whose wake went quiet
// (no good wake within BIFROST_WAKE_QUIET_MINUTES) each hold one open nudge on that seat until fixed. Not a CoS wake.
function nudgeSeats(now) {
  let changed = false;
  const want = new Map();
  for (const seat of ROUTING.unrouted) want.set(`nudge:unrouted:${seat}`, { seat, kind: 'unrouted', via: 'no route' });
  for (const seat of ROUTING.logins?.refused || []) want.set(`nudge:login:${seat}`, { seat, kind: 'unrouted', via: 'login not on GitHub' });
  const w = wakeBoard(now);
  for (const [seat, v] of Object.entries(w)) if (v.quiet) want.set(`nudge:quiet:${seat}:${v.last_ok || 'boot'}`, { seat, kind: 'quiet', via: 'wake quiet' });
  for (const [id, x] of want) if (!nudges.some(n => n.id === id)) {
    nudges.push({ id, kind: x.kind, t: now, t_ct: ctStamp(now), card: '', repo: '', number: 0, title: `${x.seat}: ${x.via}`, url: '',
      stage: '', level: 1, seat: x.seat, about: x.seat, via: x.via });
    changed = true;
  }
  for (const n of nudges) if ((n.kind === 'unrouted' || n.kind === 'quiet') && !n.closed_at && !want.has(n.id)) { n.closed_at = new Date(now).toISOString(); changed = true; }
  return changed;
}
function validSeatLine(d) { if (!d || typeof d.seat !== 'string' || !SEAT_IDS.includes(canonSeat(d.seat))) return false; return validInboxLine({ ...d, seat: 'builder' }); }
function inboxLineError(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return 'line must be an object';
  const keys = Object.keys(d);
  const banned = keys.filter(k => INBOX_BANNED.test(k)).sort();
  const unknown = keys.filter(k => !INBOX_KEYS.has(k) && !INBOX_BANNED.test(k)).sort();
  const parts = [];
  if (banned.length) parts.push('field names must not include body, text, or message: ' + banned.join(', '));
  if (unknown.length) parts.push('unknown fields: ' + unknown.join(', '));
  const seat = typeof d.seat === 'string' ? canonSeat(d.seat) : '';
  if (!SEAT_IDS.includes(seat)) parts.push('seat must be a seat id');
  if (typeof d.id !== 'string' || !d.id) parts.push('id required');
  if (typeof d.t_ct !== 'string' || !d.t_ct) parts.push('t_ct required');
  if (typeof d.type !== 'string' || !d.type) parts.push('type required');
  if (typeof d.reason !== 'string' || !d.reason) parts.push('reason required');
  for (const k of ['repo', 'title', 'url']) if (typeof d[k] !== 'string') parts.push(k + ' must be a string');
  if (typeof d.number !== 'number' || !Number.isInteger(d.number)) parts.push('number must be an integer');
  if (d.sha != null && typeof d.sha !== 'string') parts.push('sha must be a string');
  if (d.from != null && !canonSeatTokenOk(d.from)) parts.push('from must be a seat id');
  if (d.to != null && !toToken(d.to)) parts.push('to must be a seat id');
  if (d.kind != null && !tokenOk(d.kind)) parts.push('kind must be a string');
  if (d.flag != null && !tokenOk(d.flag)) parts.push('flag must be a string');
  if (d.ask != null && typeof d.ask !== 'boolean') parts.push('ask must be a boolean');
  if (d.routed_by != null && !tokenOk(d.routed_by)) parts.push('routed_by must be a short name');
  if (d.labels != null && !labelsOk(d.labels)) parts.push('labels must be a list of short names');
  if (d.batch != null && typeof d.batch !== 'string') parts.push('batch must be a string');
  else if (typeof d.batch === 'string' && d.batch.length > 2000) parts.push('batch is too long');
  return parts.length ? parts.join('; ') : null;
}
function rejectedRef(l, i) {
  if (l && typeof l.id === 'string' && l.id) return l.id.slice(0, 120);
  return '#' + i;
}
function attentionNow() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const files = [process.env.ATTENTION_STATE_FILE, path.join(here, '..', '..', '..', 'house', 'ATTENTION_STATE.md')].filter(Boolean);
  for (const file of files) {
    try { return fs.readFileSync(file, 'utf8'); } catch { /* the next path */ }
  }
  return '';
}
function prBusy(line) {
  const repo = String(line && line.repo || '').toLowerCase();
  const n = Number(line && line.number);
  if (!repo || !Number.isInteger(n)) return false;
  const key = repo + '#' + n;
  if (batch.busy(key)) return true;
  return cloudAgentBoard().some((row) => row && row.state === 'running' && String(row.card || '').toLowerCase() === key);
}
function storeFlush(src, out) {
  if (!out || !out.line) return null;
  const line = { ...out.line, t_ct: ctStamp(Date.now()) };
  if (src && src.flag === 'hotfix') line.flag = 'hotfix';
  return line;
}
const actionRuns = { fetched: new Map(), quietUntil: 0, deniedLogged: false };
const actionHeadRetry = createCriticHeads({
  state: actionRuns,
  token: () => String(process.env.GITHUB_READ_TOKEN || '').trim(),
  api: () => GITHUB_API,
  closed: (repo, n, ev) => itemClosed(repo, n) || lineClosed(ev),
  seen: (repo, n, sha) => greenSeen(wakeState, { repo, number: n, sha }),
  card: (repo, n) => cardOfLine({ repo, number: n }),
  log: (line) => console.log(line),
  deliver: (batch) => {
    const lines = (Array.isArray(batch) ? batch : [batch]).filter(Boolean);
    if (!lines.length) return;
    if (lines.some(line => !greenSeen(wakeState, line))) postSeatLines({ lines }, null);
    else if (lines.some(line => rememberGreen(wakeState, line))) persistWakeBreaker();
  },
});
function noteCi(ev) {
  const repo = String(ev && ev.repo || '').toLowerCase();
  const n = Number(ev && ev.number);
  const key = repo && Number.isInteger(n) ? repo + '#' + n : '';
  const out = batch.observeCi(ev, { attention: attentionNow(), busy: key ? batch.busy(key) || prBusy({ repo, number: n }) : false });
  const line = storeFlush(ev, out);
  if (line) postSeatLines({ lines: [line] }, null);
  void actionHeadRetry.noteCi(ev, n);
}
function takeBatch(lines) {
  const kept = [];
  for (const line of lines) {
    if (line && String(line.kind || '').toLowerCase() === 'run_end') {
      const out = batch.runEnd(line, { attention: attentionNow(), hotfix: line.flag === 'hotfix' });
      const flush = storeFlush(line, out);
      if (flush) kept.push(flush);
      continue;
    }
    if (line && batch.absorb(line, prBusy(line))) continue;
    kept.push(line);
  }
  return kept;
}
function sameStationDay(seat, line) {
  const hit = /^nudge:station:([a-z0-9-]{2,16}):(\d{4}-\d{2}-\d{2})$/.exec(String(line && line.id || ''));
  if (!hit || canonSeat(hit[1]) !== seat) return false;
  return String(line.kind || '').toLowerCase() === 'station';
}
function seatAvailability(name) {
  const id = canonSeat(name);
  if (!SEAT_IDS.includes(id)) return 'offline';
  const now = Date.now();
  const win = WINDOW_MIN * 60000;
  let last = 0;
  let working = false;
  const touched = seatTouch[id];
  if (Number.isFinite(touched)) last = touched;
  const seats = header && header.fleet && header.fleet.seats;
  const row = seats && seats[id];
  if (row) {
    const t = Date.parse(row.last_ct || '');
    if (Number.isFinite(t)) last = Math.max(last, t);
    working = !!(row.working || row.working_on);
  }
  return seatStatus({ last_ct: last ? new Date(last).toISOString() : '', working }, now, win);
}
function placeHandoff(line) {
  if (!handoffKind(line)) return { queued: false };
  const route = routeHandoff(cardOfLine(line), seatAvailability, line.from);
  const seat = canonSeat(route.seat);
  if (!seat || !SEAT_IDS.includes(seat)) return { queued: false };
  line.seat = seat;
  line.to = seat;
  if (route.queued) line.behind = true;
  return { seat, queued: !!route.queued };
}
function findInboxLine(id) {
  for (const name of inboxSeatOk(DYNAMO_SEAT) && !SEAT_IDS.includes(DYNAMO_SEAT) ? [...SEAT_IDS, DYNAMO_SEAT] : SEAT_IDS) {
    const arr = seatInbox[name];
    if (!arr) continue;
    const hit = arr.find(row => row && row.id === id);
    if (hit) return { seat: name, line: hit };
  }
  return null;
}
function postSeatLines(parsed, onlySeat) {
  const incoming = parsed && Array.isArray(parsed.lines) ? parsed.lines : null;
  if (!incoming || incoming.length > 5000) return { status: 400, error: 'lines required' };
  if (onlySeat && incoming.some(l => !l || canonSeat(l.seat) !== onlySeat)) return { status: 403, error: 'inbox is not exposed' };
  const rejected = []; const good = [];
  for (let i = 0; i < incoming.length; i++) {
    const l = incoming[i];
    const err = inboxLineError(l);
    if (err || !validSeatLine(l)) { rejected.push({ ref: rejectedRef(l, i), error: err || 'line refused' }); continue; }
    good.push(l);
  }
  const refs = rejected.map(r => r.ref);
  if (rejected.length) console.log(`inbox: rejected ${rejected.length} bad line(s)`);
  if (!good.length && rejected.length) {
    const why = rejected.slice(0, 8).map(r => r.ref + ': ' + r.error).join('; ');
    return { status: 400, error: ('no line stored: ' + why).slice(0, 800), rejected: refs };
  }
  const outgoing = takeBatch(good);
  const touched = new Set(); let added = 0; const fresh = [];
  // A queued line sits behind the seat's work, but a ready handoff still offers a wake. Busy sets position, not the wake.
  const offer = [];
  let routedSeat = '';
  let routedQueued = false;
  if (parsed.replace === true && onlySeat && good.length && seatInbox[onlySeat]) {
    seatInbox[onlySeat].length = 0;
    touched.add(onlySeat);
  }
  for (const l of outgoing) {
    const placed = placeHandoff(l);
    if (placed.seat) { routedSeat = placed.seat; routedQueued = placed.queued; }
    const s = canonSeat(l.seat), arr = seatInbox[s];
    if (!arr) continue;
    const prior = findInboxLine(l.id);
    const dup = prior && prior.seat === s ? prior.line : null;
    if (dup) {
      if (sameStationDay(s, l)) {
        dup.t_ct = l.t_ct || ctStamp(Date.now());
        if (typeof l.title === 'string') dup.title = l.title;
        if (typeof l.reason === 'string') dup.reason = l.reason;
        touched.add(s);
        continue;
      }
      if (readyAfterFix(s, l)) {
        unackLine(s, l.id);
        dup.t_ct = l.t_ct || ctStamp(Date.now());
        fresh.push(dup); offer.push(dup); touched.add(s); added++;
      }
      continue;
    }
    let stored = { ...l, seat: s };
    for (const k of ['from', 'to', 'kind', 'flag']) if (typeof stored[k] === 'string') stored[k] = stored[k].toLowerCase();
    if (s === 'arch1') stored = markShed(stored, seatOpenRows(s, false), queueOpts(s));
    if (placed.queued) stored.behind = true;
    if (prior && prior.seat !== s) {
      commitInboxMove(
        { [s]: seatInbox[s] || [], [prior.seat]: seatInbox[prior.seat] || [] },
        stored,
        (seat, rows) => { seatInbox[seat] = rows; saveSeatInbox(seat); },
      );
      touched.add(s);
      touched.add(prior.seat);
      if (!placed.queued) fresh.push(stored);
      if (!placed.queued || readyPacket(stored)) offer.push(stored);
      continue;
    }
    arr.push(stored); touched.add(s);
    if (!prior) added++;
    if (!placed.queued) fresh.push(stored);
    if (!placed.queued || readyPacket(stored)) offer.push(stored);
    if (s === 'builder') { const c = seatInbox['builder-cloud']; if (!c.some(x => x.id === l.id)) { const copy = { ...stored, seat: 'builder-cloud' }; c.push(copy); touched.add('builder-cloud'); fresh.push(copy); offer.push(copy); } } }
  for (const s of touched) saveSeatInbox(s);
  if (offer.length) { try { offerLines(offer); } catch { /* keep the inbox write */ } }
  // bifrost#111: a queued ready handoff is in offer but not fresh. It still gets its card and the arch1 launch check.
  // Same object in both lists, so includes() keeps a line already in fresh from being set up twice.
  const setup = fresh.slice();
  for (const l of offer) if (readyPacket(l) && !setup.includes(l)) setup.push(l);
  for (const l of setup) ensurePacketCard(l);
  for (const l of setup) void arch1Launch.consider(l);
  return { status: 200, added, rejected: refs, ...(routedSeat ? { seat: routedSeat, queued: routedQueued } : {}) };
}
// ---- Assistant / emitter: the sample MCP server posts one event per tool call / OAuth sign-in (POST /emit, Bearer = the
// 'assistant' seat key, checked against SEAT_KEYS.assistant). Write-only and strict: tool name, time, ok, client class,
// latency, kind; any other field (addresses, content, emails, user ids) is refused. Not a reading seat (no inbox/cards).
const EMITTER_WORK_MS = (Number(process.env.EMITTER_WORKING_S) || 120) * 1000;   // a run of calls = working until 2 min after the last
const DOT_FIELDS = new Set(['tool', 't', 'ok', 'client', 'latency_ms', 'kind']);
const emitter = { last: 0, recent: [] };   // in memory: last event time + the last 50 events (no customer data by construction)
function validDot(d, now = Date.now()) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return 'object required';
  for (const k of Object.keys(d)) if (!DOT_FIELDS.has(k)) return 'unknown field ' + String(k).slice(0, 32);
  if (!['tool', 'oauth'].includes(d.kind)) return 'kind must be tool|oauth';
  if (typeof d.tool !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(d.tool)) return 'bad tool';
  if (typeof d.ok !== 'boolean') return 'ok must be boolean';
  if (!['assistant', 'other'].includes(d.client)) return 'client must be assistant|other';
  if (d.latency_ms != null && !(Number.isInteger(d.latency_ms) && d.latency_ms >= 0 && d.latency_ms <= 600000)) return 'bad latency_ms';
  const t = Date.parse(d.t); if (typeof d.t !== 'string' || d.t.length > 40 || !Number.isFinite(t) || Math.abs(now - t) > 3600000) return 'bad t';
  return null;
}
function dotsFleet(fleet, now = Date.now()) {   // Assistant node state, merged into the fleet view
  if (!emitter.last) return fleet;
  const f = fleet || { as_of: iso(now), window_min: WINDOW_MIN, seats: {}, working: {}, active: 0, total: 0 };
  const win = (f.window_min || WINDOW_MIN) * 60000, last = emitter.recent[emitter.recent.length - 1] || {};
  const working = now - emitter.last <= EMITTER_WORK_MS;
  f.seats = { ...(f.seats || {}), Assistant: { active: now - emitter.last <= win, last_ct: iso(emitter.last), via: 'emitter', working, ...(working ? { working_via: 'emitter' } : {}) } };
  f.working = { ...(f.working || {}) }; delete f.working.Assistant;
  if (working) f.working.Assistant = { via: 'emitter', since_ct: iso(emitter.last), tool: last.tool, client: last.client, ok: last.ok };
  return f;
}
// cards: the collector waveboard, plus one card per accepted source item. A collector pass replaces only the wave cards.
let waveCards = []; let bfCards = []; let seedHold = []; let nudges = []; let waveSig = ''; let boardSig = '';
let WAVE_SEED = { waves: [] };
let WAVE_SEED_INFO = { source: '', file: '', sha256: '', waves: 0 };

function stampWaveSeed(file, seed, env = process.env) {
  const waves = Array.isArray(seed && seed.waves) ? seed.waves.length : 0;
  let sha = '';
  try {
    if (file && fs.existsSync(file)) sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
  } catch { /* stamp stays empty */ }
  const source = env && env.BIFROST_WAVE_SEED ? 'env' : waveSeedSource(file);
  WAVE_SEED_INFO = { source, file: path.basename(String(file || '')) || '', sha256: sha, waves };
}
try {
  const seedPath = resolveWaveSeed(path.dirname(fileURLToPath(import.meta.url)), process.env, (file) => fs.existsSync(file));
  const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  if (seed && Array.isArray(seed.waves)) WAVE_SEED = seed;
  stampWaveSeed(seedPath, WAVE_SEED);
} catch { /* a fleet with no seed file does not schedule waves */ }
try {
  const held = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'wave-seed.json'), 'utf8'));
  seedHold = Array.isArray(held.cards) ? held.cards : [];
} catch { /* nothing loaded */ }
let cardsAt = 0;
let githubDataAt = 0;
let githubCardAt = 0;
try {
  const cardsPath = path.join(STATE_DIR, 'cards.json');
  const parsed = JSON.parse(fs.readFileSync(cardsPath, 'utf8'));
  bfCards = (Array.isArray(parsed.cards) ? parsed.cards : []).map(applyBrief);
  waveCards = bfCards.slice();
  const u = parsed.updated_ct;
  const t = typeof u === 'number' ? u : Date.parse(String(u ?? ''));
  if (Number.isFinite(t) && t > 0) cardsAt = t;
  else if (bfCards.length) cardsAt = fs.statSync(cardsPath).mtimeMs;
} catch { /* missing file stays cardsAt 0 */ }
function recordArch1Beat(_beat, line) {
  if (line && line.id && seatInbox.arch1 && !seatInbox.arch1.some(x => x.id === line.id)) {
    seatInbox.arch1.push(line);
    saveSeatInbox('arch1');
    appendArchive('inbox', line);
    noteWake('arch1', line);
  }
  seq++; header = mergedHeader(); fullDirty = true;
}
const arch1Launch = createArch1Launch({
  env: process.env, dataDir: STATE_DIR, onBeat: recordArch1Beat,
  routeOf: () => fleetMode.route,
  runningId: line => {
    const repo = String(line && line.repo || '').toLowerCase();
    const num = Number(line && line.number);
    const card = repo && Number.isInteger(num) ? repo + '#' + num : '';
    if (card) {
      const row = cloudAgentBoard().find(item => item && item.state === 'running' && String(item.card || '').toLowerCase() === card);
      if (row && row.bcId) return row.bcId;
    }
    const sha = String(line && line.sha || '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) return '';
    return runningCloudForHead(sha);
  },
  ownsCard: line => {
    const repo = String(line && line.repo || '').toLowerCase();
    const num = Number(line && line.number);
    if (!repo || !Number.isInteger(num)) return false;
    const card = bfCards.find(c => c && String(c.repo || '').toLowerCase() === repo && Number(c.number) === num);
    if (!card) return false;
    const id = seatIdOf(card.owner);
    return id === 'arch1' || id === 'lead';
  },
  cardOnBoard: key => bfCards.some(c => c && String(c.key || '').toLowerCase() === String(key || '').toLowerCase()),
});
try { nudges = fs.readFileSync(path.join(STATE_DIR, 'nudges.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch {}
loadLineNudgeLevels();
loadWokenFile();
initArchive(process.env.MESH_DATA_DIR || '/data');
function seedTouchFromAcks() {
  for (const day of archiveDays()) {
    for (const row of readArchive(day, 'acks').lines) {
      const seat = String(row && row.seat || '').toLowerCase();
      const t = Date.parse(row && row.t_ct || '');
      if (!seat || !Number.isFinite(t) || t <= 0) continue;
      seatTouch[seat] = Math.max(seatTouch[seat] || 0, t);
    }
  }
}
seedTouchFromAcks();
const saveNudges = () => {
  for (const n of nudges) {
    appendArchive('nudges', n);
    if (n && n.closed_at) appendArchive('nudges', { ...n, id: `${n.id}#closed`, t_ct: n.closed_at });
  }
  nudges = nudges.slice(-3000);
  bfWrite('nudges.jsonl', nudges.map(n => JSON.stringify(n)).join('\n') + '\n');
};
const parsedAllow = parseAllowlist(process.env.SOURCE_ALLOWLIST, '');
if (parsedAllow.badJson) console.log('source: SOURCE_ALLOWLIST is not json');
const SOURCE_ALLOW = parsedAllow.allow;
const work = new Map();
const WORK_MAX = 5000;
function nudgeToCloud(n) {   // a nudge to Builder is also an inbox line for Builder-cloud (either seat can pick it up)
  const l = { id: n.id, t_ct: n.t_ct, seat: 'builder-cloud', type: 'nudge', repo: n.repo, number: n.number, title: n.title, url: n.url, reason: `nudge L${n.level} (${n.via})` };
  if (!validInboxLine({ ...l, seat: 'builder' })) l.title = '';
  if (!validInboxLine({ ...l, seat: 'builder' }) || seatInbox['builder-cloud'].some(x => x.id === l.id)) return;
  seatInbox['builder-cloud'].push(l); saveSeatInbox('builder-cloud'); noteWake('builder-cloud', l);
}
function deliverNudge(n) {
  if (!n) return;
  if (!wakeAllowed(fleetMode.mode, lineCard(n) || n)) return;
  const seats = [];
  const add = seat => {
    const id = canonSeat(seat);
    if (!id || !SEAT_IDS.includes(id) || seats.includes(id)) return;
    seats.push(id);
  };
  add(n.seat);
  for (const seat of seats) {
    const line = {
      id: n.id, t_ct: n.t_ct, seat, type: 'nudge',
      repo: String(n.repo || ''), number: Number.isInteger(n.number) ? n.number : 0,
      title: String(n.title || '').slice(0, 120), url: String(n.url || '').slice(0, 300),
      reason: `nudge L${n.level} (${n.via || 'nudge'})`.slice(0, 200),
    };
    if (!validInboxLine({ ...line, seat: 'builder' })) continue;
    const arr = seatInbox[seat];
    if (!arr || arr.some(x => x.id === line.id)) continue;
    arr.push(line); saveSeatInbox(seat); noteWake(seat, line);
  }
  if (seats.includes('builder')) nudgeToCloud(n);
}
function itemsFromWork() {
  const latest = new Map();
  for (const e of work.values()) {
    if (e.source !== 'jira' && !projectAllowed(SOURCE_ALLOW, e.source, e.project)) continue;
    const item = workEventToItem(e);
    if (!item || validateItem(item)) continue;
    const id = item.source + '\0' + item.key;
    const prev = latest.get(id);
    if (!prev || workItemNewer(prev, item)) latest.set(id, item);
  }
  return [...latest.values()];
}
function weeklyBurnFraction() {
  const raw = process.env.BIFROST_WEEKLY_BURN;
  if (raw == null || String(raw).trim() === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n > 1 ? n / 100 : n;
}
// ---- GitHub state for every server card, including packet cards and cards reloaded from disk (#1496)
const githubCardStates = new Map();
const githubCardOriginals = new Map();
try {
  const saved = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'closed-cards.json'), 'utf8'));
  for (const [k, v] of Array.isArray(saved.states) ? saved.states : []) if (k && v && typeof v.closed === 'boolean') githubCardStates.set(k, v);
  for (const [k, v] of Array.isArray(saved.originals) ? saved.originals : []) if (k && v && typeof v === 'object') githubCardOriginals.set(k, v);
} catch { /* no saved reconciliation yet */ }
let githubCardFeedSeq = -1, githubCardFeed = new Map();
// #189: open issues GitHub marks deferred backlog ("Priority: backlog, after v5"). The collector drops issue bodies,
// so the mark comes from the existing GitHub card read and persists in deferred-cards.json.
const deferredCards = new Set();
try {
  const savedDeferred = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'deferred-cards.json'), 'utf8'));
  for (const k of Array.isArray(savedDeferred && savedDeferred.keys) ? savedDeferred.keys : []) if (typeof k === 'string' && k) deferredCards.add(k);
} catch { /* none saved yet */ }
function noteDeferred(key, state) {
  if (!key || !state || typeof state.deferred !== 'boolean') return false;
  const had = deferredCards.has(key);
  if (state.closed || !state.deferred) deferredCards.delete(key);
  else deferredCards.add(key);
  return had !== deferredCards.has(key);
}
function saveDeferredCards() {
  bfWrite('deferred-cards.json', JSON.stringify({ keys: [...deferredCards] }));
}
let githubCardSyncStarted = false, githubCardSyncRunning = false, githubCardSyncTimer = null;
let githubCardLastFull = 0;
const githubCardQueue = new Map();
const githubCardChecked = new Map();
const githubPendingPackets = new Map();

function saveGithubCardStates() {
  while (githubCardStates.size > 5000) githubCardStates.delete(githubCardStates.keys().next().value);
  while (githubCardOriginals.size > 2000) githubCardOriginals.delete(githubCardOriginals.keys().next().value);
  bfWrite('closed-cards.json', JSON.stringify({ states: [...githubCardStates], originals: [...githubCardOriginals] }));
}
function githubCardState(key) {
  if (githubCardFeedSeq !== seq) {
    const events = [];
    for (const v of evs.values()) events.push(v.e);
    for (const n of SRC_PRIO) for (const e of SRCS[n].evs.values()) events.push(e);
    githubCardFeed = feedCardStates(events);
    githubCardFeedSeq = seq;
  }
  return resolvedCardState(key, githubCardFeed, githubCardStates);
}
function githubCardSyncEnabled() {
  return githubCardSyncStarted && !!process.env.GITHUB_READ_TOKEN && process.env.COLLECTOR !== 'off';
}
function queueGithubCardCheck(ref, throttle = false) {
  if (!ref || !githubCardSyncEnabled()) return;
  if (throttle && Date.now() - (githubCardChecked.get(ref.key) || 0) < githubCardInterval()) return;
  githubCardQueue.set(ref.key, ref);
  if (githubCardSyncTimer) return;
  githubCardSyncTimer = setTimeout(() => {
    githubCardSyncTimer = null;
    void syncGithubCards();
  }, 0);
  githubCardSyncTimer.unref?.();
}
function githubCardInterval() {
  const custom = Number(process.env.BIFROST_CARD_SYNC_MS);
  if (Number.isFinite(custom) && custom >= 100) return custom;
  return Math.max(15, Number(process.env.COLLECTOR_WATCH_S) || 45) * 1000;
}
function reconcileBoardCards(cards, stamp = new Date().toISOString()) {
  const result = closeGithubCards(cards, githubCardState);
  if (!result.closed.length) return cards;
  let changed = false;
  for (const { before, after } of result.closed) {
    const ref = githubCardRef(before);
    const state = githubCardState(ref.key);
    const cardKey = String(before.key || ref.key).toLowerCase();
    if (!githubCardStates.has(ref.key) || !githubCardStates.get(ref.key).closed) {
      githubCardStates.set(ref.key, { closed: true, t: state.t, observedAt: Date.now(), merged: !!state.merged });
      changed = true;
    }
    if (!githubCardOriginals.has(cardKey)) {
      githubCardOriginals.set(cardKey, before);
      changed = true;
    }
    queueGithubCardCheck(ref, true);
  }
  if (changed) saveGithubCardStates();
  archiveFinals(result.closed.map(x => x.after), stamp);
  return result.cards;
}
function syncBoardClosures() {
  const reopened = new Set();
  for (const original of githubCardOriginals.values()) {
    const ref = githubCardRef(original);
    const state = ref && githubCardState(ref.key);
    if (state && !state.closed) reopened.add(ref.key);
  }
  if (reopened.size) restoreReopenedCards(reopened);
  const next = reconcileBoardCards(bfCards);
  if (next === bfCards) return false;
  bfCards = next; cardsAt = Date.now(); boardSig = JSON.stringify(bfCards);
  bfWrite('cards.json', JSON.stringify({ updated_ct: new Date().toISOString(), cards: bfCards }));
  seq++; fullDirty = true;
  return true;
}
function restoreReopenedCards(keys) {
  let changed = false;
  for (const [cardKey, original] of [...githubCardOriginals]) {
    const ref = githubCardRef(original);
    if (!ref || !keys.has(ref.key)) continue;
    const state = githubCardState(ref.key);
    if (state && state.closed) continue;
    githubCardOriginals.delete(cardKey);
    const same = c => c && String(c.key || '').toLowerCase() === cardKey;
    const current = bfCards.find(same);
    if (!current) {
      bfCards = bfCards.concat([original]);
      if (!waveCards.some(same)) waveCards = waveCards.concat([original]);
      changed = true;
    } else if (current.state === 'closed') {
      bfCards = bfCards.map(c => same(c) ? original : c);
      changed = true;
    }
    waveCards = waveCards.map(c => same(c) && c.state === 'closed' ? original : c);
  }
  for (const key of keys) {
    const state = githubCardState(key);
    if (state && state.closed) continue;
    const line = githubPendingPackets.get(key);
    if (line) {
      githubPendingPackets.delete(key);
      ensurePacketCard(line);
      changed = true;
    }
  }
  saveGithubCardStates();
  if (changed) {
    cardsAt = Date.now(); boardSig = JSON.stringify(bfCards);
    bfWrite('cards.json', JSON.stringify({ updated_ct: new Date().toISOString(), cards: bfCards }));
    seq++; fullDirty = true;
  }
}
const readGithubCards = createGithubCardReader({
  api: GITHUB_API,
  token: () => process.env.GITHUB_READ_TOKEN || '',
});
// Seeded wave cards that closed before this process started, and then left the board, are in neither
// bfCards nor closed-cards.json. waveSeedCardSettled cannot see them, so nextWave stays pinned on that
// seed wave and replenishWaves never runs. Ask GitHub for those refs on the existing reconciliation pass.
function seedCardRef(card) {
  return githubCardRef(card && card.kind ? card : { ...(card || {}), kind: 'issue' });
}
function boardHasGithubRef(ref) {
  return bfCards.some((card) => {
    const got = githubCardRef(card);
    if (got && got.key === ref.key) return true;
    return String(card && card.key || '').toLowerCase() === ref.key;
  });
}
function queueUnsettledSeedCards() {
  const waves = Array.isArray(WAVE_SEED && WAVE_SEED.waves) ? WAVE_SEED.waves : [];
  for (const wave of waves) {
    for (const card of Array.isArray(wave && wave.cards) ? wave.cards : []) {
      const ref = seedCardRef(card);
      if (!ref || boardHasGithubRef(ref)) continue;
      const saved = githubCardStates.get(ref.key);
      if (saved && saved.closed) continue;
      const known = githubCardState(ref.key);
      if (known && known.closed) continue;
      githubCardQueue.set(ref.key, ref);
    }
  }
}
async function syncGithubCards(periodic = false) {
  syncBoardClosures();
  if (!githubCardSyncEnabled()) return;
  if (periodic) {
    const full = Date.now() - githubCardLastFull >= 5 * 60000 || Number(process.env.BIFROST_CARD_SYNC_MS) >= 100;
    const tracked = new Set((collector.repos || []).map(r => String(r).toLowerCase()));
    for (const card of bfCards) {
      const ref = githubCardRef(card);
      if (!ref || !isActiveCard(card)) continue;
      if (full || isPacketBorn(card) || card.wave || !tracked.has(ref.repo)) githubCardQueue.set(ref.key, ref);
    }
    for (const key of githubPendingPackets.keys()) {
      const at = key.lastIndexOf('#');
      const ref = githubCardRef({ key, born: 'packet', kind: 'packet', repo: key.slice(0, at), number: Number(key.slice(at + 1)) });
      if (ref) githubCardQueue.set(key, ref);
    }
    if (full) {
      // Recheck recently closed cards, so a reopen is seen even after its event leaves the feed.
      for (const original of githubCardOriginals.values()) {
        const ref = githubCardRef(original);
        const state = ref && githubCardStates.get(ref.key);
        if (ref && state && !state.merged && Date.now() - (Number(state.t) || 0) <= 7 * 86400000) githubCardQueue.set(ref.key, ref);
      }
      githubCardLastFull = Date.now();
    }
  }
  queueUnsettledSeedCards();
  if (githubCardSyncRunning || !githubCardQueue.size) return;
  githubCardSyncRunning = true;
  const refs = [...githubCardQueue.values()];
  githubCardQueue.clear();
  try {
    for (const ref of refs) githubCardChecked.set(ref.key, Date.now());
    while (githubCardChecked.size > 5000) githubCardChecked.delete(githubCardChecked.keys().next().value);
    const found = await readGithubCards(refs);
    let changed = false;
    let deferredChanged = false;
    for (const [key, state] of found) if (noteDeferred(key, state)) deferredChanged = true;
    if (deferredChanged) {
      saveDeferredCards();
      try { syncPulsarBridge(Date.now()); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
    }
    const reopened = new Set();
    for (const [key, state] of found) {
      const prev = githubCardStates.get(key);
      const feed = githubCardState(key);
      if (state.closed) {
        if (!prev || !prev.closed || prev.t !== state.t || !!prev.merged !== !!state.merged) {
          githubCardStates.set(key, state); changed = true;
        }
      } else if ((prev && prev.closed) || (feed && feed.closed)) {
        githubCardStates.set(key, state); changed = true;
        reopened.add(key);
      } else if (githubPendingPackets.has(key)) {
        reopened.add(key);
      }
    }
    if (changed) saveGithubCardStates();
    if (reopened.size) restoreReopenedCards(reopened);
    for (const key of [...githubPendingPackets.keys()]) {
      const state = found.get(key);
      if (state && state.closed) githubPendingPackets.delete(key);
    }
    const boardChanged = syncBoardClosures();
    if (boardChanged || reopened.size) {
      header = mergedHeader(); fullDirty = true;
    }
    // Seed closures recorded above change the board wave. Bridge that edge now, not on the next tick.
    try { syncPulsarBridge(Date.now()); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
  } catch (e) {
    console.log('cards: GitHub reconciliation failed ' + ((e && e.code) || (e && e.name) || 'error'));
  } finally {
    githubCardSyncRunning = false;
    if (githubCardQueue.size && !githubCardSyncTimer) {
      githubCardSyncTimer = setTimeout(() => {
        githubCardSyncTimer = null;
        void syncGithubCards();
      }, 0);
      githubCardSyncTimer.unref?.();
    }
  }
}
function startGithubCardSync() {
  githubCardSyncStarted = true;
  syncBoardClosures();
  if (!githubCardSyncEnabled()) return;
  void syncGithubCards(true);
  setInterval(() => { void syncGithubCards(true); }, githubCardInterval()).unref();
}

function cardIsClosed(card) {
  if (!card || card.pinned) return false;
  if (card.state === 'closed' || card.stage === 'done') return true;
  const number = Number(card.number);
  if (!card.repo || !Number.isInteger(number)) return false;
  return itemClosed(card.repo, number);
}
function rememberDynamic(scheduled) {
  if (!scheduled || !Array.isArray(scheduled.dynamic)) return;
  const before = JSON.stringify(dynamicWaves);
  dynamicWaves = scheduled.dynamic;
  if (JSON.stringify(dynamicWaves) !== before) saveDynamicWaves();
}
function waveBoard(cards, now = Date.now()) {
  const coord = cosSeat();
  return scheduleWaves(retainSeedCards(cards, bfCards, seedHold, cardIsClosed), WAVE_SEED, {
    coord, now, prior: bfCards, weeklyBurn: weeklyBurnFraction(), window: WAVE_SEED.window,
    closed: cardIsClosed, dynamic: dynamicWaves, tripped: trippedCards(wakeState), env: process.env, deferred: deferredCards, delivery: waveDeliveryContext,
  });
}
function notePonder(card) {
  const key = startKeyOf(card) || (card && card.key);
  const row = batch.ponder(key, 'closed');
  if (!row) return;
  try {
    const file = path.join(STATE_DIR, 'ponder.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ...row, t_ct: new Date().toISOString() }) + '\n');
  } catch (e) { console.log('ponder: ' + ((e && e.code) || 'write')); }
}
function ensurePacketCard(line) {
  if (!isPacket(line)) return;
  const key = cardKeyOf(line);
  if (!key || key === 'packet:') return;
  if (bfCards.some(c => c && String(c.key || '').toLowerCase() === key.toLowerCase())) return;
  const number = Number(line.number);
  const ref = githubCardRef({ key, born: 'packet', kind: 'packet', repo: line.repo, number });
  const known = ref ? githubCardState(ref.key) : null;
  if (known && known.closed) {
    // A closed item never becomes a new live card. Recheck in case GitHub reopened it.
    if (githubCardSyncEnabled()) {
      githubPendingPackets.set(ref.key, line);
      queueGithubCardCheck(ref, true);
    }
    return;
  }
  const owner = typeof line.to === 'string' && line.to ? line.to : line.seat;
  const face = packetCardFace(line);
  bfCards = bfCards.concat([{
    key, born: 'packet', kind: 'packet', repo: String(line.repo || ''),
    number: Number.isInteger(number) ? number : 0,
    title: face.title, url: face.url,
    owner: String(owner || '').slice(0, 24), stage: 'open', state: 'live',
    packet: {}, packet_ok: true, missing: [],
    beats: [], last_beat_t: Date.now(), stall: false,
  }]);
  publishBoard();
  queueGithubCardCheck(ref);
}
function githubEvents() {
  try { return [...SRCS.github.evs.values()]; } catch { return []; }
}
function archiveCard(c, stamp) {
  if (!c || c.kind === 'source' || !c.key) return;
  const beat = Number(c.last_beat_t);
  const fromBeat = Number.isFinite(beat) && beat > 0 ? new Date(beat).toISOString() : '';
  const updated = typeof c.updated_ct === 'string' && c.updated_ct ? c.updated_ct : (fromBeat || stamp);
  appendArchive('cards', { ...c, t_ct: c.t_ct || updated || stamp, updated_ct: updated });
}
function mergedEventFor(card, events) {
  const repo = String(card && card.repo || '').toLowerCase();
  const number = Number(card && card.number);
  if (!repo || !Number.isInteger(number)) return null;
  return (events || []).find(e => e && e.kind === 'merged' && String(e.repo || '').toLowerCase() === repo && Number(e.number) === number) || null;
}
// One row per settled card. The close time is the card's own closed_t, not the board clock.
// A moving clock made every restart a new row and filled the day file.
const settledOnce = new Set();
/** Final merged or closed rows the display cap or the 24h window left off the board. */
function archiveFinals(settled, stamp) {
  const events = githubEvents();
  const rows = [];
  for (const c of Array.isArray(settled) ? settled : []) if (c && c.key) rows.push(c);
  for (const c of bfCards) {
    if (!isPacketBorn(c) || !cardIsClosed(c) || c.state === 'closed') continue;
    const hit = mergedEventFor(c, events);
    rows.push({
      ...c, state: 'closed', stage: 'done', verb: hit ? 'merged' : 'closed',
      merged_by: hit ? (hit.merged_by || hit.from) : c.merged_by,
    });
  }
  for (const c of rows) {
    const hit = mergedEventFor(c, events);
    const verb = hit ? 'merged' : (c.verb === 'merged' || c.verb === 'closed' ? c.verb : 'closed');
    const ident = [c.key, 'done', 'closed', verb].join('|').toLowerCase();
    if (settledOnce.has(ident)) continue;
    settledOnce.add(ident);
    const closedMs = Number(c.closed_t);
    const beatMs = Number(c.last_beat_t);
    const stableMs = Number.isFinite(closedMs) && closedMs > 0 ? closedMs : (Number.isFinite(beatMs) && beatMs > 0 ? beatMs : 0);
    archiveCard({
      ...c, state: 'closed', stage: 'done', verb,
      merged_by: (hit && (hit.merged_by || hit.from)) || c.merged_by,
      updated_ct: stableMs ? new Date(stableMs).toISOString() : stamp,
    }, stamp);
  }
}
function publishBoard(updatedCt, settled) {
  const stamp = updatedCt || new Date().toISOString();
  archiveFinals(settled, stamp);
  const merged = mergeCards(waveCards, sourceCardsFrom(itemsFromWork(), { seats: SEAT_IDS }));
  const scheduled = waveBoard(merged);
  rememberDynamic(scheduled);
  const events = githubEvents();
  scheduled.cards = reconcileBoardCards(restoreHandoffFace(attachPacketCards(scheduled.cards, events), events).map(applyBrief), stamp);
  const sig = JSON.stringify(scheduled.cards);
  if (sig === boardSig) return;
  boardSig = sig;
  bfCards = scheduled.cards; cardsAt = Date.now();
  bfWrite('cards.json', JSON.stringify({ updated_ct: stamp, cards: bfCards }));
  for (const c of bfCards) {
    if (c && String(c.state || '').toLowerCase() === 'closed') notePonder(c);
    if (!c || c.kind === 'source') continue;
    archiveCard(c, stamp);
  }
  recomputeGithubDataAt();
  scheduleFaceRepair();
}
const faceRepair = { busy: false, tried: new Map() };
function scheduleFaceRepair() {
  if (faceRepair.busy || !process.env.GITHUB_READ_TOKEN) return;
  if (!bfCards.some(card => card && handoffLabel(card.title))) return;
  faceRepair.busy = true;
  setTimeout(() => { repairHandoffFaces().finally(() => { faceRepair.busy = false; }); }, 0).unref?.();
}
async function githubIssueFace(card, token) {
  const repo = String(card && card.repo || '');
  const number = Number(card && card.number);
  if (!repo.includes('/') || !Number.isInteger(number) || number < 1) return null;
  const root = String(GITHUB_API || '').replace(/\/$/, '');
  let res;
  try {
    res = await fetch(root + '/repos/' + repo + '/issues/' + number, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'User-Agent': 'Bifrost' },
    });
  } catch { return null; }
  if (!res.ok) return null;
  try { return faceFromGithubIssue(await res.json(), card); } catch { return null; }
}
async function repairHandoffFaces() {
  const token = process.env.GITHUB_READ_TOKEN || '';
  if (!token) return;
  let changed = false;
  for (const card of bfCards.slice()) {
    if (!card || !handoffLabel(card.title)) continue;
    const key = String(card.key || '');
    const last = faceRepair.tried.get(key) || 0;
    if (Date.now() - last < 60000) continue;
    faceRepair.tried.set(key, Date.now());
    const face = await githubIssueFace(card, token);
    if (!face) continue;
    const live = bfCards.find(row => row && row.key === card.key);
    if (!live || !handoffLabel(live.title)) continue;
    live.title = face.title;
    live.url = face.url;
    live.kind = face.kind;
    changed = true;
  }
  if (changed) publishBoard();
}
function takeTransitions(rows) {
  if (!Array.isArray(rows)) return;
  for (const row of rows) appendTransition(row);
}
function setCards(wb) {
  if (!wb || typeof wb !== 'object') return;
  takeTransitions(wb.transitions);
  if (!Array.isArray(wb.cards)) return;
  const stamp = wb.updated_ct || new Date().toISOString();
  // Runaway backstop only. The model no longer page-caps an open issue or PR.
  const sliced = wb.cards.slice(0, 2000);
  const kept = acceptWaveCards(sliced, waveCards, {
    stalled: feedStalled(),
    feedAgeMs: feedFileAgeMs(),
    stallWindowMs: watchLimitMs(),
  });
  if (kept === waveCards) { archiveFinals(wb.settled, stamp); return; }
  const sig = JSON.stringify(kept);
  if (sig === waveSig) { archiveFinals(wb.settled, stamp); return; }
  waveSig = sig;
  waveCards = kept;
  publishBoard(stamp, wb.settled);
}
// A future start_after parks the card (no nudge, and it is not an open card for the tripwire). At that time one
// inbox line wakes the owning seat. The command override wins over the collector field. Both the date and the
// woke mark live in start-after.json, so a restart does not lose the date or send the wake twice.
// Packet RACI R as a fleet seat ('' when absent or not a seat).
function raciResponsibleSeat(c) {
  const packet = c && c.packet && typeof c.packet === 'object' ? c.packet : {};
  const m = /(?:^|[\s,;])R\s*[=:]\s*([^\s,;]+)/i.exec(String(packet.raci || ''));
  const r = m ? seatIdOf(m[1]) : '';
  return r && r !== 'lead' && SEAT_IDS.includes(r) ? r : '';
}
// Missed-assignment recovery (#187), on the existing evalNudges path. An actionable live card assigned to a seat
// (packet RACI R, else packet next owner) whose seat inbox holds NO line for that card never reached its owner:
// the initial packet R route was dropped or never filed. After MISSED_ASSIGN_MS, file ONE board line
// nudge:missed:<repo>#<n>:<seat> on that seat and offer it to the existing SEAT_WEBHOOKS wake path (gateLine still
// applies HOLD-free checks, the bounce breaker, and the daily cap). Bounded: the deterministic id is written once,
// and an existing line for the card on that seat (open or acked) means the assignment was delivered.
const MISSED_ASSIGN_S = Number(process.env.BIFROST_MISSED_ASSIGN_S);
const MISSED_ASSIGN_MS = (process.env.BIFROST_MISSED_ASSIGN_S != null && process.env.BIFROST_MISSED_ASSIGN_S !== '' && Number.isFinite(MISSED_ASSIGN_S) ? Math.max(0, MISSED_ASSIGN_S) : 300) * 1000;
function seatHasCardLine(seat, card) {
  const repo = String(card.repo || '').toLowerCase();
  const number = Number(card.number);
  return (seatInbox[seat] || []).some(l => l && String(l.repo || '').toLowerCase() === repo && Number(l.number) === number);
}
// #189: bounded retry. The first missed-assignment line is written once; when it was acked (or handled) and no PR,
// comment, or handoff landed on the card since, the seat is reminded again after MISSED_RETRY_MS, at most
// MISSED_RETRY_MAX retries per card and seat per Chicago day. An open (unacked) missed line is still being nudged,
// so it is not duplicated. Retries go through noteWake, so the bounce breaker and the daily wake cap still apply.
const MISSED_RETRY_S = Number(process.env.BIFROST_MISSED_RETRY_S);
const MISSED_RETRY_MS = (process.env.BIFROST_MISSED_RETRY_S != null && process.env.BIFROST_MISSED_RETRY_S !== '' && Number.isFinite(MISSED_RETRY_S) ? Math.max(0, MISSED_RETRY_S) : 1800) * 1000;
const MISSED_RETRY_MAX_N = Number(process.env.BIFROST_MISSED_RETRY_MAX);
const MISSED_RETRY_MAX = process.env.BIFROST_MISSED_RETRY_MAX != null && process.env.BIFROST_MISSED_RETRY_MAX !== '' && Number.isFinite(MISSED_RETRY_MAX_N) ? Math.max(0, Math.floor(MISSED_RETRY_MAX_N)) : 3;
function chicagoDayKey(now) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now)).replace(/-/g, '');
}
function missedLinesOf(seat, key) {
  const base = 'nudge:missed:' + key + ':' + seat;
  return (seatInbox[seat] || []).filter(l => l && (l.id === base || String(l.id || '').startsWith(base + ':r')));
}
function lineSettledBySeat(seat, line) {
  if (!line) return false;
  if (ackedSet(seat).has(String(line.id || ''))) return true;
  return lineHandled(seat, line);
}
/** A PR, comment, review, push, or handoff on the card at or after since. Board activity notes and nudges are not progress. */
function cardProgressSince(card, since) {
  for (const b of Array.isArray(card && card.beats) ? card.beats : []) {
    if (!b || b.nudge) continue;
    const what = String(b.what || '').toLowerCase();
    if (!/^(comment|pushed|reviewer|merged|reopened)/.test(what)) continue;
    if ((Number(b.t) || 0) >= since) return true;
  }
  if (card && (card.kind === 'pr' || card.head)) return true;
  const repo = String(card && card.repo || '').toLowerCase();
  const number = Number(card && card.number);
  for (const rows of Object.values(seatInbox)) {
    for (const l of Array.isArray(rows) ? rows : []) {
      if (!l || String(l.repo || '').toLowerCase() !== repo || Number(l.number) !== number) continue;
      const type = String(l.type || '').toLowerCase();
      const kind = String(l.kind || '').toLowerCase();
      if (type !== 'packet' && type !== 'handoff' && kind !== 'handoff' && kind !== 'ready') continue;
      const t = Date.parse(l.t_ct || '');
      if (!Number.isFinite(t) || t >= since) return true;
    }
  }
  return false;
}
// #193: the responsible seat answered this issue after its latest assignment or ask.
function newerInboxAsk(c, seat, since) {
  let latest = 0;
  const repo = String(c.repo || '').toLowerCase();
  const number = Number(c.number);
  const replyId = String(c.r_reply && c.r_reply.id || '');
  for (const l of seatInbox[seat] || []) {
    if (!l || String(l.repo || '').toLowerCase() !== repo || Number(l.number) !== number) continue;
    const id = String(l.id || '');
    const type = String(l.type || '').toLowerCase();
    const kind = String(l.kind || '').toLowerCase();
    if (/^(nudge:|route:|clock:|stall)/.test(id) || type === 'nudge' || type === 'stall' || type === 'info') continue;
    if (replyId && (id === replyId || id.startsWith(replyId + ':'))) continue;
    if (l.from && canonSeat(l.from) === seat) continue;
    const t = Date.parse(l.t_ct || '');
    if (!Number.isFinite(t) || t <= since) continue;
    const reason = String(l.reason || '').toLowerCase();
    const ask = type === 'packet' || type === 'dispatch' || kind === 'dispatch' || kind === 'handoff' || type === 'handoff'
      || ((type === 'issue_comment' || type === 'comment') && (l.ask === true || reason.startsWith('mention ') || reason === 'packet r' || reason === 'packet next owner'))
      || id.startsWith('start-after:');
    if (ask && t > latest) latest = t;
  }
  return latest;
}
// #196: a reply holds nudges and down-seat reroutes for REPLY_TTL_MS, then the card can stall or reroute again.
const REPLY_TTL_S = Number(process.env.BIFROST_REPLY_TTL_S);
const REPLY_TTL_MS = (process.env.BIFROST_REPLY_TTL_S != null && process.env.BIFROST_REPLY_TTL_S !== '' && Number.isFinite(REPLY_TTL_S) ? Math.max(0, REPLY_TTL_S) : 3600) * 1000;
function issueReply(c, now = Date.now()) {
  if (!c || c.kind !== 'issue' || !c.r_reply || typeof c.r_reply !== 'object') return null;
  const seat = assignedSeatOf(c);
  const t = Number(c.r_reply.t) || 0;
  if (!seat || !t || canonSeat(c.r_reply.seat) !== seat) return null;
  if (Number.isFinite(now) && now - t >= REPLY_TTL_MS) return null;
  if (newerInboxAsk(c, seat, t)) return null;
  return { seat, t };
}
// #198: the responsible seat's recorded reply with no newer ask (collector or board) since it; no TTL.
function replyStands(c, seat) {
  if (!c || c.kind !== 'issue' || !c.r_reply || typeof c.r_reply !== 'object') return false;
  const t = Number(c.r_reply.t) || 0;
  if (!seat || !t || canonSeat(c.r_reply.seat) !== seat) return false;
  return renewedIssueAsk(c, seat) <= t;
}
function renewedIssueAsk(c, seat) {
  if (!c || c.kind !== 'issue') return 0;
  let t = Number(c.r_ask_t) || 0;
  if (c.r_reply && typeof c.r_reply === 'object') t = Math.max(t, newerInboxAsk(c, seat, Number(c.r_reply.t) || 0));
  return t;
}
function handedOffFrom(c, seatName) {
  if (!c || c.kind !== 'issue' || !Number(c.comment_handoff_t)) return false;
  const seat = canonSeat(seatName);
  const current = assignedSeatOf(c);
  if (!seat || !current) return false;
  const next = seatIdOf((c.packet || {})['next owner']);
  return seat !== current && seat !== next && seat !== seatIdOf(c.nudge_to);
}
/** A nudge or assignment wake that an issue-comment reply or handoff made obsolete. */
function staleIssueWake(seatName, line) {
  if (!line || typeof bfCards === 'undefined' || !Array.isArray(bfCards)) return false;
  const c = cardOfLine(line);
  if (!c || c.kind !== 'issue') return false;
  const seat = canonSeat(seatName || line.seat || line.to);
  const id = String(line.id || '');
  const type = String(line.type || '').toLowerCase();
  const reason = String(line.reason || '').toLowerCase();
  const nudge = id.startsWith('nudge:') || type === 'nudge';
  const assignment = reason === 'packet r' || reason === 'packet next owner' || type === 'issue_open' || reason.startsWith('escalated from ');
  if (!nudge && !assignment) return false;
  const t = Date.parse(line.t_ct || '') || 0;
  if (handedOffFrom(c, seat)) {
    if (id.startsWith('nudge:missed:')) return true;
    if (!t || t <= Number(c.comment_handoff_t)) return true;
  }
  const reply = issueReply(c);
  if (!reply) return false;
  if (nudge) return true;
  if (t > reply.t) return false;
  return seat === reply.seat || reason.startsWith('escalated from ');
}
function retryMissedAssignment(c, seat, key, now) {
  const mine = missedLinesOf(seat, key);
  if (!mine.length) return false;
  const last = mine[mine.length - 1];
  if (!lineSettledBySeat(seat, last)) return false;
  const lastAt = Date.parse(last.t_ct || '') || 0;
  if (now - lastAt < MISSED_RETRY_MS) return false;
  if (issueReply(c, now)) return false;
  // #198: the R's recorded reply answers the assignment even after REPLY_TTL_MS (which only re-opens stall
  // nudges and reroutes, #196) while no newer ask exists.
  if (replyStands(c, seat)) return false;
  const renewed = renewedIssueAsk(c, seat);
  // The newer ask itself is not progress on that ask; only activity after it is.
  if (cardProgressSince(c, renewed > lastAt ? renewed + 1 : lastAt)) return false;
  const day = chicagoDayKey(now);
  const retriesToday = mine.filter(l => String(l.id).includes(':r') && String(l.id).endsWith(':' + day)).length;
  if (retriesToday >= MISSED_RETRY_MAX) return false;
  const id = 'nudge:missed:' + key + ':' + seat + ':r' + (retriesToday + 1) + ':' + day;
  if (findInboxLine(id)) return false;
  const line = {
    id, t_ct: ctStamp(now), seat, to: seat, type: 'nudge',
    repo: String(c.repo), number: Number(c.number), title: String(c.title || '').slice(0, 120),
    url: String(c.url || '').slice(0, 300), reason: 'packet R', ask: true,
  };
  seatInbox[seat].push(line);
  saveSeatInbox(seat);
  noteWake(seat, line);
  console.log('nudge: missed assignment retry ' + key + ' -> ' + seat + ' (' + (retriesToday + 1) + '/' + MISSED_RETRY_MAX + ')');
  return true;
}
function recoverMissedAssignments(now = Date.now()) {
  let changed = false;
  const tripped = trippedCards(wakeState);
  for (const c of bfCards) {
    if (!c || isPlanCard(c) || c.pinned || c.waiting || c.state !== 'live') continue;
    if (cardNoNudge(c) || itemClosed(c.repo, c.number)) continue;
    if (!c.repo || !Number.isInteger(Number(c.number)) || Number(c.number) < 1) continue;
    // #198: 'handoff' (delivered comment-packet handoff) only frees the wave; the new R still gets its assignment nudge.
    const skip = backlogSkipReason(c, { closed: waveSeedCardSettled, tripped, deferred: deferredCards, delivery: waveDeliveryContext });
    if (skip !== '' && skip !== 'handoff') continue;
    const seat = assignedSeatOf(c);
    if (!seat || !seatInbox[seat]) continue;
    if (issueReply(c) || replyStands(c, seat)) continue;   // #193/#198: R already replied; wait for a reassignment or a newer ask
    const since = Number(c.last_beat_t) || 0;
    if (!since || now - since < MISSED_ASSIGN_MS) continue;
    const key = String(c.repo).toLowerCase() + '#' + Number(c.number);
    if (seatHasCardLine(seat, c)) {
      if (retryMissedAssignment(c, seat, key, now)) changed = true;
      continue;
    }
    const id = 'nudge:missed:' + key + ':' + seat;
    if (findInboxLine(id)) continue;
    const line = {
      id, t_ct: ctStamp(now), seat, to: seat, type: 'issue_open',
      repo: String(c.repo), number: Number(c.number), title: String(c.title || '').slice(0, 120),
      url: String(c.url || '').slice(0, 300), reason: 'packet R', ask: true,
    };
    seatInbox[seat].push(line);
    saveSeatInbox(seat);
    noteWake(seat, line);
    console.log('nudge: missed assignment ' + key + ' -> ' + seat);
    changed = true;
  }
  return changed;
}
function owningSeat(c) {
  return seatIdOf(c.nudge_to) || seatIdOf((c.packet || {})['next owner']) || seatIdOf(c.owner);
}
function applyStartAfter(now = Date.now()) {
  let changed = false;
  for (const c of bfCards) {
    if (!c || c.pinned) continue;
    const key = startKeyOf(c);
    if (!key) continue;
    const ov = startAfter.overrides[key];
    if (ov && typeof ov.start_after === 'string' && c.start_after !== ov.start_after) {
      c.start_after = ov.start_after;
      changed = true;
    }
    const when = parseStartAfter(c.start_after);
    if (!when || !startWithinCap(when, now) || c.state === 'closed') {
      if (c.state === 'closed' && startAfter.parked[key]) { delete startAfter.parked[key]; changed = true; }
      continue;
    }
    if (when.t > now) {
      if (c.state !== 'parked' || c.stall) { c.state = 'parked'; c.stall = false; changed = true; }
      if (startAfter.parked[key] !== when.iso) { startAfter.parked[key] = when.iso; changed = true; }
      continue;
    }
    if (startAfter.parked[key]) {
      delete startAfter.parked[key];
      changed = true;
      if (c.state === 'parked') { c.state = 'live'; c.stall = false; }
    }
    const wokeKey = key + '@' + when.iso;
    if (startAfter.woke[wokeKey]) continue;
    const seat = owningSeat(c);
    if (!seat || !SEAT_IDS.includes(seat)) continue;
    const line = {
      id: `start-after:${key}:${when.iso}`, t_ct: ctStamp(now), seat, type: 'start_after',
      repo: String(c.repo || ''), number: Number.isInteger(c.number) ? c.number : Number(c.number) || 0,
      title: String(c.title || '').slice(0, 120), url: String(c.url || '').slice(0, 300), reason: `start after ${when.iso}`,
    };
    const r = postSeatLines({ lines: [line] }, null);
    if (r.status !== 200) continue;
    startAfter.woke[wokeKey] = now;
    changed = true;
  }
  if (changed) saveStartAfter();
  return changed;
}
// NUDGE: a live card with no beat for 60 min sends L1 to the packet next owner, else the card owner.
// L1 is the one inbox line and the one webhook. A later L3 updates that record and that line. It does not append and it does not webhook again.
function retouchNudge(n) {
  const seat = canonSeat(n && n.seat);
  const arr = seat && seatInbox[seat];
  if (!arr) return;
  const l1 = `nudge:${n.card}:L1:${n.beat_t}`;
  const line = arr.find((x) => x.id === l1 || x.id === n.id);
  if (!line) return;
  line.reason = `nudge L${n.level} (${n.via || 'nudge'})`.slice(0, 200);
  if (n.t_ct) line.nudged_at = n.t_ct;
  saveSeatInbox(seat);
}
// Repos in NO_NUDGE_REPOS (unset means none) are shown and never nudged. A held card raises no nudge.
function boardWorkSources(now = Date.now()) {
  const lines = [];
  for (const seat of Object.keys(seatInbox)) {
    for (const line of seatInbox[seat] || []) lines.push(line);
  }
  let agents = [];
  try { agents = cloudAgentBoard(); } catch { agents = []; }
  const repos = [];
  for (const card of bfCards) {
    const repo = String(card && card.repo || '').trim().toLowerCase();
    if (repo && !repos.includes(repo)) repos.push(repo);
  }
  return {
    activity,
    lines,
    comments: githubEvents(),
    agents,
    seats: SEAT_IDS,
    now,
    board: bfCards,
    repos,
    roles: handoffConfig(),
  };
}
function presenceClock(seat) {
  const id = canonSeat(seat);
  if (!id) return 0;
  let last = 0;
  const touched = seatTouch[id];
  if (Number.isFinite(touched)) last = touched;
  const row = header && header.fleet && header.fleet.seats && header.fleet.seats[id];
  const seen = Date.parse(row && row.last_ct || '');
  if (Number.isFinite(seen)) last = Math.max(last, seen);
  return last;
}
function forcedOffline(seat, now = Date.now()) {
  const id = canonSeat(seat);
  if (!id || !Array.isArray(activity)) return false;
  let off = 0;
  let touch = 0;
  for (const line of activity) {
    if (!line || canonSeat(line.seat) !== id) continue;
    if (line.by === 'server' && line.tag === 'wake') continue;
    const t = Date.parse(line.t_ct || '');
    if (!Number.isFinite(t) || t > now + 300000) continue;
    if (line.kind === 'turn' && line.action === 'offline') off = Math.max(off, t);
    else touch = Math.max(touch, t);
  }
  const read = seatTouch[id] || 0;
  if (Number.isFinite(read) && read > off) return false;
  return off > 0 && off >= touch;
}
// Arch1 stays eligible unless the seat marks itself offline. The inbox is how that seat hears.
function seatDown(seat, now = Date.now()) {
  const id = canonSeat(seat);
  if (!id) return false;
  if (forcedOffline(id, now)) return true;
  if (seatUnreachable(id)) return true;
  if (id === 'arch1') return false;
  const last = presenceClock(id);
  if (!last) return false;
  const row = header && header.fleet && header.fleet.seats && header.fleet.seats[id];
  const working = !!(row && (row.working || row.working_on));
  return seatStatus({ last_ct: new Date(last).toISOString(), working }, now, WINDOW_MIN * 60000) === 'offline';
}
function routeFallbackSeat() {
  const roles = handoffConfig();
  const name = canonSeat(roles && roles.fallback && roles.fallback.seat);
  return name && SEAT_IDS.includes(name) ? name : '';
}
function liveSeat(seat, now = Date.now()) {
  const id = canonSeat(seat);
  if (!id) return '';
  if (!seatDown(id, now)) return id;
  const next = pickLiveSeat(id, SEAT_IDS, name => seatDown(name, now));
  if (next) return next;
  const fallback = routeFallbackSeat();
  if (fallback && !seatDown(fallback, now)) return fallback;
  return id;
}
function offerRouteLine(card, from, next, now) {
  const key = String(card && card.key || '').trim().toLowerCase();
  if (!key || !next || !seatInbox[next]) return false;
  const id = `route:${key}`;
  const prior = findInboxLine(id);
  if (prior && prior.seat === next) return false;
  const reason = `escalated from ${from}: webhook or seat down`.slice(0, 300);
  const stored = {
    id, t_ct: ctStamp(now), seat: next, type: 'issue_open',
    repo: String(card.repo || ''), number: Number.isInteger(card.number) ? card.number : (Number.isInteger(Number(card.number)) ? Number(card.number) : 0),
    title: String(card.title || '').slice(0, 120), url: String(card.url || '').slice(0, 300), reason,
  };
  if (prior) {
    commitInboxMove(
      { [next]: seatInbox[next] || [], [prior.seat]: seatInbox[prior.seat] || [] },
      { ...prior.line, seat: next, reason },
      (seat, rows) => { seatInbox[seat] = rows; saveSeatInbox(seat); },
    );
  } else {
    seatInbox[next].push(stored);
    saveSeatInbox(next);
  }
  process.stdout.write(`wake: route ${from} -> ${next} ${id.slice(0, 80)}\n`);
  return true;
}
function routeDownCards(now) {
  let changed = false;
  for (const card of bfCards) {
    if (!card || card.pinned || card.waiting || card.state !== 'live') continue;
    if (issueReply(card, now)) continue;
    const from = owningSeat(card) || seatIdOf(card.owner);
    if (!from) continue;
    // Quiet presence (no board activity for WINDOW_MIN) is not a down seat, same as #189 for stall nudges.
    // A quiet critic with a healthy webhook kept its review cards rerouted to forge (the PR author).
    // Only a seat that marked itself offline, or whose webhook is unreachable, reroutes.
    if (!forcedOffline(from, now) && !seatUnreachable(from)) continue;
    const next = liveSeat(from, now);
    if (!next || next === from) continue;
    if (offerRouteLine(card, from, next, now)) changed = true;
    if (seatIdOf(card.owner) !== next) { card.owner = next; changed = true; }
  }
  return changed;
}
function dropClosedNudgeLines() {
  const closed = new Set();
  for (const nudge of nudges) if (nudge && nudge.closed_at && nudge.id) closed.add(String(nudge.id));
  if (!closed.size) return false;
  let changed = false;
  for (const seat of Object.keys(seatInbox)) {
    const rows = seatInbox[seat];
    if (!Array.isArray(rows)) continue;
    const kept = rows.filter(line => !(line && closed.has(String(line.id))));
    if (kept.length === rows.length) continue;
    seatInbox[seat] = kept;
    saveSeatInbox(seat);
    changed = true;
  }
  return changed;
}
function evalNudges(now = Date.now()) {
  bfCards = stampWorkCards(bfCards, boardWorkSources(now));
  let changed = applyStartAfter(now); const byKey = new Map(bfCards.map(c => [c.key, c]));
  // #193: reset stall and line nudges once the responsible seat replied, and drop nudges to a seat that handed off.
  for (const n of nudges) {
    if (!n || n.closed_at || ['silent', 'unrouted', 'quiet', 'handoff', 'held'].includes(n.kind)) continue;
    const c = (n.card && byKey.get(n.card)) || cardOfLine(n);
    if (!c || c.kind !== 'issue') continue;
    const previous = handedOffFrom(c, n.seat) && (Number(n.t) || 0) <= Number(c.comment_handoff_t);
    if (issueReply(c, now) || previous) {
      n.closed_at = new Date(now).toISOString();
      changed = true;
    }
  }
  for (const n of nudges) {
    if (n.closed_at || ['silent', 'line', 'unrouted', 'quiet', 'handoff'].includes(n.kind) || (n.kind === 'reassign' && (n.line_key || String(n.id || '').includes(':handoff:')))) continue;
    const c = byKey.get(n.card);
    if (cardNoNudge(c) || cardNoNudge({ repo: n.repo, key: n.card }) || itemClosed(n.repo, n.number)) {
      n.closed_at = new Date(now).toISOString(); changed = true; continue;
    }
    if (n.kind === 'held') {
      if (!c || c.state !== 'held' || c.last_beat_t !== n.beat_t) { n.closed_at = new Date(now).toISOString(); changed = true; }
      continue;
    }
    if (!c || c.state !== 'live' || c.waiting || (c.last_beat_t !== n.beat_t && !activityKeepsNudge(c, n))) { n.closed_at = new Date(now).toISOString(); changed = true; }
  }
  if (routeDownCards(now)) changed = true;
  for (const c of bfCards) {
    if (isPlanCard(c)) continue;   // the plan card is the tripwire's, and its beat is refreshed by the scheduler
    if (cardNoNudge(c) || itemClosed(c.repo, c.number)) continue;   // closed / merged PRs and issues are never nudged
    if (c.state === 'held') continue;   // a held card stays on the board and raises no nudge
    if (batch.inBeat(startKeyOf(c))) {
      for (const n of nudges) {
        if (n.closed_at || n.card !== c.key) continue;
        if (n.kind === 'handoff' || n.kind === 'line' || n.kind === 'silent' || n.kind === 'unrouted' || n.kind === 'quiet') continue;
        n.closed_at = new Date(now).toISOString();
        changed = true;
      }
      continue;
    }
    if (issueReply(c, now)) { c.stall = false; continue; }
    if (c.pinned || c.state !== 'live' || c.waiting || !c.last_beat_t || now - c.last_beat_t < NUDGE_L1_MS) continue;
    const id = lvl => `nudge:${c.key}:L${lvl}:${c.last_beat_t}`, has = lvl => nudges.find(n => n.id === id(lvl));
    const mk = (lvl, seat, via, nid = id(lvl)) => {
      if (!wakeAllowed(fleetMode.mode, c)) return;
      nudges.push({ id: nid, t: now, t_ct: ctStamp(now), card: c.key, repo: c.repo || '', number: c.number || 0,
      title: String(c.title || '').slice(0, 120), url: String(c.url || '').slice(0, 300), stage: c.stage || '', level: lvl, seat, via, beat_t: c.last_beat_t }); changed = true;
      deliverNudge(nudges[nudges.length - 1]); };
    const to = seatIdOf(c.nudge_to), nx = to || seatIdOf((c.packet || {})['next owner']);
    // #187: packet RACI R is the seat that does the work; it outranks the card owner (often arch1) for nudges.
    const rr = nx ? '' : raciResponsibleSeat(c);
    const named = nx || rr || seatIdOf(c.owner) || cosSeat();
    // #189: quiet presence (no board activity for WINDOW_MIN) is not a down seat for assigned work. The stall nudge
    // stays on the packet R / next owner seat instead of escalating to arch1. A seat that marked itself offline or
    // whose webhook is unreachable still escalates.
    const assigned = !!(nx || rr);
    const quietOnly = assigned && !!named && !forcedOffline(named, now) && !seatUnreachable(named);
    const tgt = quietOnly ? named : (liveSeat(named, now) || named);
    const via = tgt !== named ? 'escalated' : to ? (c.nudge_via || 'retest owner') : nx ? 'next owner' : rr ? 'packet R' : 'card owner';
    if (headHandled(tgt, c)) {
      for (const n of nudges) {
        if (n.closed_at || n.card !== c.key || n.beat_t !== c.last_beat_t) continue;
        n.closed_at = new Date(now).toISOString();
        changed = true;
      }
      continue;
    }
    const l1s = nudges.filter(n => n.id === id(1) || n.id.startsWith(id(1) + ':'));
    let l1 = l1s[l1s.length - 1];
    if (!l1) { mk(1, tgt, via); l1 = has(1); }
    else if (!l1.closed_at && l1.seat !== tgt) {
      l1.closed_at = new Date(now).toISOString(); changed = true;
      if (!l1s.some(n => n.seat === tgt)) { mk(1, tgt, via, id(1) + ':' + tgt); l1 = nudges[nudges.length - 1]; } }
    if (l1 && !l1.closed_at && now - l1.t >= NUDGE_L2_MS + NUDGE_L3_MS) {
      const reps = nudges.filter(n => n.card === c.key && n.level === 3 && n.beat_t === c.last_beat_t && !n.closed_at);
      const prev = reps.length ? reps[reps.length - 1].t : l1.t + NUDGE_L2_MS;
      if (now - prev >= NUDGE_L3_MS) {
        const row = reps[reps.length - 1];
        if (row) {
          row.t = now; row.t_ct = ctStamp(now); row.via = 'repeat'; changed = true;
          retouchNudge(row);
        } else if (wakeAllowed(fleetMode.mode, c)) {
          const made = { id: `nudge:${c.key}:L3:${c.last_beat_t}`, t: now, t_ct: ctStamp(now), card: c.key, repo: c.repo || '', number: c.number || 0,
            title: String(c.title || '').slice(0, 120), url: String(c.url || '').slice(0, 300), stage: c.stage || '', level: 3, seat: tgt, via: 'repeat', beat_t: c.last_beat_t };
          nudges.push(made); changed = true;
          retouchNudge(made);
        }
      }
    }
  }
  if (recoverMissedAssignments(now)) changed = true;
  try { syncPulsarBridge(now); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
  if (nudgeLines(now)) changed = true;
  if (nudgeSeats(now)) changed = true;
  if (evalHandoffs(now)) changed = true;
  if (dropClosedNudgeLines()) changed = true;
  if (changed) saveNudges();
  return changed;
}
// A handoff event with no /inbox packet to the routed next seat within NUDGE_L1_S is `handoff missing`.
// The owing seat is nudged L1, then L2 after NUDGE_L2_S, then L3 after NUDGE_L3_S. Room posts are not
// lines here, so they never clear the miss. This does not post a packet.
let handoffRolesCache = null;
function handoffConfig() {
  if (handoffRolesCache) return handoffRolesCache;
  const appDir = path.dirname(fileURLToPath(import.meta.url));
  const dir = process.env.BIFROST_ROUTING_DIR || path.join(appDir, 'collector', 'routing');
  for (const file of [path.join(dir, 'inbox-roles.json'), path.join(appDir, '..', 'feed', 'routing', 'inbox-roles.json')]) {
    const parsed = readJson(file);
    if (parsed && parsed.handoffs) { handoffRolesCache = parsed; return parsed; }
  }
  handoffRolesCache = {};
  return handoffRolesCache;
}
function feedEvents() {
  const out = [];
  for (const row of evs.values()) if (row && row.e) out.push(row.e);
  return out;
}
function inboxPackets() {
  const out = [];
  for (const lines of Object.values(seatInbox)) if (Array.isArray(lines)) out.push(...lines);
  return out;
}
function latestPrTitle(repo, number) {
  const key = String(repo || '').toLowerCase() + '#' + Number(number);
  let best = '';
  let when = -1;
  const src = SRCS.github && SRCS.github.evs;
  if (!src) return '';
  for (const e of src.values()) {
    if (!e || typeof e.title !== 'string' || !e.title.trim()) continue;
    if ((String(e.repo || '').toLowerCase() + '#' + Number(e.number)) !== key) continue;
    const t = Date.parse(e.t_ct || '') || 0;
    if (t >= when) { when = t; best = e.title; }
  }
  return best;
}
function enqueueHotfixMerges(batch) {
  if (!Array.isArray(batch) || !batch.length) return;
  const roles = handoffConfig();
  const block = roles && roles.handoffs;
  const reviewer = block && block.reviewer;
  const from = block && block.merger;
  const lines = [];
  for (const e of batch) {
    if (!e || String(e.kind || '').toLowerCase() !== 'merged') continue;
    if (!isHotfixTitle(latestPrTitle(e.repo, e.number))) continue;
    const line = hotfixMergeLine({ repo: e.repo, number: e.number, sha: e.merge_sha || e.sha || '', reviewer, from });
    if (line) lines.push(line);
  }
  if (lines.length) postSeatLines({ lines }, null);
}
function evalHandoffs(now) {
  let changed = false;
  const due = missingHandoffs({ events: feedEvents(), lines: inboxPackets(), roles: handoffConfig(), loginToSeat: loginMap(), now, l1ms: NUDGE_L1_MS });
  const open = new Set();
  for (const ob of due) {
    if (lineHandled(ob.owes, { repo: ob.repo, number: ob.number, sha: ob.sha, kind: ob.kind })) continue;
    const owes = liveSeat(ob.owes, now) || ob.owes;
    if (!SEAT_IDS.includes(owes)) continue;
    const held = bfCards.find(c => c && (c.key === ob.key || (String(c.repo || '').toLowerCase() === String(ob.repo || '').toLowerCase() && Number(c.number) === Number(ob.number))));
    if (held && startIsFuture(held, now)) continue;
    if (!wakeAllowed(fleetMode.mode, held || { title: '', repo: ob.repo, number: ob.number })) continue;
    const base = `nudge:handoff:${ob.key}:${ob.kind}:${ob.sha}`;
    open.add(base);
    if (!nudges.some(n => n.id === base)) {
      nudges.push({ id: base, kind: 'handoff', t: now, t_ct: ctStamp(now), card: ob.key, repo: ob.repo, number: ob.number,
        title: `handoff missing ${ob.kind}`.slice(0, 120), url: '', stage: '', level: 1, seat: owes, via: owes === ob.owes ? 'handoff missing' : 'escalated', beat_t: ob.since, sha: ob.sha, flag: 'handoff missing' });
      changed = true;
      noteWake(owes, { id: base, type: 'nudge', kind: ob.kind, repo: ob.repo, number: ob.number, title: 'handoff missing', reason: `handoff missing ${ob.kind}`, sha: ob.sha });
    }
    const l1 = nudges.find(n => n.id === base && !n.closed_at);
    const l2id = `${base}:L2`;
    if (l1 && !nudges.some(n => n.id === l2id) && now - l1.t >= NUDGE_L2_MS) {
      nudges.push({ ...l1, id: l2id, t: now, t_ct: ctStamp(now), level: 2, seat: owes, via: 'escalation' });
      changed = true;
      noteWake(owes, { id: l2id, type: 'nudge', kind: ob.kind, repo: ob.repo, number: ob.number, title: 'handoff missing', reason: `nudge L2: handoff missing ${ob.kind}`, sha: ob.sha });
    }
    const l2 = nudges.find(n => n.id === l2id && !n.closed_at);
    if (l2 && now - l2.t >= NUDGE_L3_MS) {
      const id = `${base}:L3`;
      const row = nudges.find(n => n.id === id && !n.closed_at);
      if (!row) {
        nudges.push({ ...l2, id, t: now, t_ct: ctStamp(now), level: 3, seat: owes, via: 'repeat' });
        changed = true;
      } else if (now - row.t >= NUDGE_L3_MS) {
        row.t = now; row.t_ct = ctStamp(now); changed = true;
      }
    }
  }
  for (const n of nudges) {
    if (n.closed_at) continue;
    const handoff = n.kind === 'handoff' || (n.kind === 'reassign' && String(n.id || '').includes(':handoff:'));
    if (!handoff) continue;
    const base = String(n.id).replace(/:L3cos$/, '').replace(/:L3:\d+$/, '').replace(/:L3$/, '').replace(/:L2$/, '');
    if (!open.has(base)) { n.closed_at = new Date(now).toISOString(); changed = true; }
  }
  return changed;
}
// SILENT SEAT: no activity / prompt / beat line for > 2 h (merged fleet last_ct) while the seat owns live work (a live
// card where it is owner, next owner or retest owner, or an open nudge to it) -> fleet.seats[name].silent and
// one nudge on that seat per quiet stretch (keyed by the seat's last_ct; closes when the seat acts or owns nothing). Not a CoS wake.
const SILENT_MS = (Number(process.env.SILENT_S) || 7200) * 1000;
function evalSilent(fleet, now = Date.now()) {
  if (!fleet || !fleet.seats) return false;
  let changed = false; const silentIds = new Map();
  const presence = seatPresence();
  for (const [name, o] of Object.entries(fleet.seats)) {
    const id = seatIdOf(name); if (!id || !SEAT_IDS.includes(id)) continue;   // bot seats only (not Lead)
    const owns = bfCards.some(c => !c.pinned && c.state === 'live' && cardSeats(c).includes(id)) ||
      nudges.some(n => !n.closed_at && n.kind !== 'silent' && n.seat === id);
    const folded = presentSeat(fleet.seats, name, presence);
    let last = folded.last;
    if (last > tsOf(o.last_ct)) { o.last_ct = iso(last); o.via = 'presence'; o.active = now - last <= (fleet.window_min || WINDOW_MIN) * 60000; }
    if (folded.working && !o.working) { o.working = true; o.working_via = 'presence'; }
    if (folded.working) continue;
    if (owns && (!last || now - last > SILENT_MS)) { o.silent = true; o.silent_since = iso(last || null); silentIds.set(id, { name, last }); }
  }
  for (const n of nudges) if (n.kind === 'silent' && !n.closed_at) {
    const cur = silentIds.get(n.about);
    if (!cur || cur.last !== n.beat_t) { n.closed_at = new Date(now).toISOString(); changed = true; }
  }
  for (const [id, { name, last }] of silentIds) {
    const nid = `silent:${id}:${last}`;
    if (nudges.some(n => n.id === nid)) continue;
    nudges.push({ id: nid, kind: 'silent', t: now, t_ct: ctStamp(now), card: '', repo: '', number: 0,
      title: `${name} silent 2h while owning live work`, url: '', stage: '', level: 2, seat: id, via: 'silent seat', about: id, beat_t: last });
    changed = true;
  }
  if (changed) saveNudges();
  return changed;
}
function keepPush(beats, limit) {
  if (beats.length <= limit) return beats;
  const window = beats.slice(-limit);
  const latest = [...beats].reverse().find(b => b.what === 'pushed');
  if (!latest || window.some(b => b.id && b.id === latest.id)) return window;
  const next = [latest, ...window.slice(1)];
  next.sort((a, b) => a.t - b.t);
  return next;
}
function cardsView(list = bfCards) {   // cards with their nudges as distinct nudge beats
  applyStartAfter();
  list = stampWorkCards(list, boardWorkSources());
  const by = new Map(); for (const n of nudges) { if (!by.has(n.card)) by.set(n.card, []); by.get(n.card).push(n); }
  const missing = new Set(nudges.filter(n => n.kind === 'handoff' && !n.closed_at).map(n => n.card));
  return list.map(c => {
    const ns = (by.get(c.key) || []).filter(n => n.kind === 'handoff' || n.beat_t === c.last_beat_t || (!n.closed_at && activityKeepsNudge(c, n)));
    let card = c;
    if (ns.length) {
      const beats = keepPush([...(c.beats || []), ...ns.map(n => ({ t: n.t, what: n.kind === 'handoff' ? 'handoff missing' : `nudge L${n.level} → ${n.seat}`, nudge: true, level: n.level, seat: n.seat, id: n.id }))].sort((a, b) => a.t - b.t), 6);
      card = { ...c, beats, nudge: Math.max(...ns.map(n => n.level)), nudge_open: ns.some(n => !n.closed_at) };
    }
    if (!missing.has(c.key)) return card;
    const flags = Array.isArray(card.flags) ? card.flags.filter(f => f !== 'handoff missing') : [];
    flags.push('handoff missing');
    return { ...card, flags, handoff: 'missing' };
  }).map(card => applyCardFields(card, LANE_OWNERS));
}
const cardSeats = c => [seatIdOf(c.owner), seatIdOf((c.packet || {})['next owner']), seatIdOf(c.nudge_to)].filter(Boolean);
const boxStale = (now = Date.now()) => now - (SRCS.box.at || STARTED) > BOX_STALE_MS;
const tsOf = s => { const t = Date.parse(s || ''); return Number.isFinite(t) ? t : 0; };
const iso = t => (t ? new Date(t).toISOString() : null);
// Fleet = GitHub-derived (Railway) + box-derived seat state. "active" is recomputed against the server clock, so a
// silent box ages out on its own. Box-only working drops. That silence is not a board error.
function mergeFleet(g, b, stale, now) {
  if (!g && !b) return undefined;
  const win = ((g || b).window_min || WINDOW_MIN) * 60000;
  const names = [...new Set([...Object.keys(g?.seats || {}), ...Object.keys(b?.seats || {})])];
  const seats = {}, working = {};
  for (const s of names) {
    const gs = g?.seats?.[s], bs = b?.seats?.[s], gl = tsOf(gs?.last_ct), bl = tsOf(bs?.last_ct);
    const src = bl > gl ? bs : gs, last = Math.max(gl, bl);
    const o = { active: !!last && now - last <= win, last_ct: src?.last_ct ?? null, via: src?.via ?? null, working: false };
    let w = g?.working?.[s] || null;
    const bw = b?.working?.[s];
    if (!w && bw && !stale && !(bw.via === 'prompt' && gl > tsOf(bw.since_ct))) w = bw;   // a prompt is answered once the seat acts on GitHub
    if (w) { o.working = true; o.working_via = w.via; working[s] = w; }
    seats[s] = o;
  }
  const gc = g?.cloud || {}, bc = b?.cloud || {};
  const ghl = Math.max(tsOf(gc.github_last_ct), tsOf(bc.github_last_ct));
  const boxOpen = stale ? [] : (bc.open_agents || []);
  const open = [...new Set([...boxOpen, ...(gc.open_agents || [])])];
  const cloud = { active: open.length > 0, open_agents: open, github_last_ct: iso(ghl),
                  last_ct: iso(Math.max(tsOf(gc.last_ct), tsOf(bc.last_ct))) , working: !!gc.working || (!stale && !!bc.working) };
  if (cloud.working) working.CloudAgents = g?.working?.CloudAgents || b?.working?.CloudAgents || { via: 'cloud' };
  return { as_of: iso(now), window_min: win / 60000, seats, active: Object.values(seats).filter(v => v.active).length,
           total: Math.max(names.length, g?.total || 0, b?.total || 0), cloud, working, box_stale: false,
           missing_activity: [...new Set([...(b?.missing_activity || []), ...(g?.missing_activity || [])])].sort() };   // feed only
}
function mergedHeader(now = Date.now()) {
  const g = SRCS.github.header, b = SRCS.box.header, stale = boxStale(now);
  const h = { ...(b || {}), ...(g || {}) };
  if (!g && !b) Object.assign(h, headerOf(EMPTY_FEED));
  delete h.source; delete h.fleet;
  if (Array.isArray(h.product_nodes)) h.product_nodes = h.product_nodes.filter(n => n !== 'burst-live');
  if (Array.isArray(h.services)) h.services = h.services.filter(n => n !== 'burst-live');
  h.title = SITE.title;   // the server's site.json wins: a box pusher or an older collector still sends the template title
  h.generated_at = g?.generated_at || b?.generated_at || null;   // LIVE pill: the Railway collector once it runs
  h.event_count = evs.size;
  h.wakes = wakeBoard(now);   // last successful wake per seat; quiet past BIFROST_WAKE_QUIET_MINUTES
  h.wake_stats = publicStats(wakeState, now, wakeConfig(process.env).statMs);
  h.routing = ROUTING;   // startup route check (bifrost-init rules)
  h.fleet_mode = { mode: fleetMode.mode, route: fleetMode.route, by: fleetMode.by, at: fleetMode.at };
  h.clock = typeof clock === 'undefined' ? null : clock.run;   // timed run: deadlines per seat, cleared by a seat move
  h.kinds = [...new Set([...(g?.kinds || []), ...(b?.kinds || [])])].sort();
  h.notes = [...new Set([...(g?.notes || []), ...(b?.notes || [])])];
  h.sources = {
    github: g ? { generated_at: g.generated_at ?? null, received_at: iso(SRCS.github.at) } : null,
    box: b ? { generated_at: b.generated_at ?? null, received_at: iso(SRCS.box.at), stale } : null,
  };
  // board: the Railway collector's board. An empty box board never overrides real cards.
  const bd = g?.board || b?.board;
  if (bd) {
    try {
      setCards(bd);
      evalNudges(now);
      h.board = { ...bd, cards: cardsView(), source: 'server' };
    } catch (e) { console.log('cards: step failed ' + ((e && e.message) || 'error')); }
  }
  const fleet = mergeFleet(g?.fleet, b?.fleet, stale, now);
  if (fleet) { if (b && !stale) evalSilent(fleet, now); h.fleet = fleet; }   // only with a fresh box view (no restart flaps)
  const df = dotsFleet(h.fleet, now); if (df) h.fleet = df;
  const tf = foldSeatTouch(h.fleet, seatTouch, now); if (tf) h.fleet = tf;   // read / ack activity
  const af = applyStoredActivity(h.fleet, now); if (af) h.fleet = af;   // open turns and tasks (activity.jsonl)
  h.track = trackView(now);   // Cursor agents, packets, wakes and blockers rebuilt from the volume
  h.cloud_agents = foldOpenCloudTurns(cloudAgentBoard(), now);   // first-class board rows: bcId, seat, card, state, last update
    if (h.board) {
    if (ownerName()) h.board.stats = { ...(h.board.stats || {}), ...ownerPromptStats(now) };
    if (h.board.stats && SEAT_IDS.includes('arch1')) h.board.stats.arch1_backlog = arch1InboxDepth().backlog;
    h.board.cloud_agents = h.cloud_agents;
    if (Array.isArray(h.board.cards)) h.board.cards = stampCriticCloud(h.board.cards, h.cloud_agents);
  }
  const wf = applyTrackWorking(h.fleet, h.track, now); if (wf) h.fleet = wf;   // a woken packet, not a running cloud agent
  const gf = applyGithubWorking(h.fleet, now); if (gf) h.fleet = gf;   // GitHub actor on a PR or issue
  if (h.fleet) h.fleet = clearClosedWork(h.fleet);
  if (h.fleet) h.fleet = applyTurnRelease(h.fleet, now);   // an ended turn clears older marks; a fresh later mark stays. a cloud via is not a seat turn
  const cf = applyCloudOwners(h.fleet, h.cloud_agents, now); if (cf) h.fleet = cf;   // a running agent stays on its own id; the seat stays idle
  if (h.fleet) h.fleet = bindSeatWorkToCards(h.fleet);   // working requires an open card once the board has one
  if (h.fleet) h.fleet = stampClockTree(h.fleet);
  if (h.fleet) h.fleet.seat_display = { ...SEAT_DISPLAY, ...jsonEnvObj('SEAT_DISPLAY_NAMES') };
  Object.assign(h, stampCloudMesh(h, h.cloud_agents));
  h.freshness = stampClockTree({
    github_latest_ct: githubDataAt ? new Date(githubDataAt).toISOString() : null,
    github_card_latest_ct: githubCardAt ? new Date(githubCardAt).toISOString() : null,
    cards_at: cardsAt ? new Date(cardsAt).toISOString() : null,
  });
  h.queue = openQueue();
  // Chips read this list. It is the seat config union, not the board subset and not a fixed strip.
  const roster = configuredRoster(process.env, [
    COLLECTOR_DIR_EARLY(),
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'feed'),
  ]);
  if (roster.names.length) {
    h.roster = roster.names;
    h.roster_roles = roster.roles;
  }
  if (h.fleet) h.fleet = stampSeatStatus(h.fleet, now, roster.names);
  drainArch1Handoffs();
  return h;
}
function drainArch1Handoffs() {
  const rows = seatInbox.arch1;
  if (!Array.isArray(rows) || !rows.length) return;
  const acked = ackedSet('arch1');
  for (const line of rows.slice()) {
    if (!handoffKind(line) || acked.has(line.id)) continue;
    const copy = { ...line };
    const placed = placeHandoff(copy);
    if (!placed.seat || placed.seat === 'arch1') continue;
    const stored = { ...copy, seat: placed.seat };
    if (placed.queued) stored.behind = true;
    commitInboxMove(
      { [placed.seat]: seatInbox[placed.seat] || [], arch1: seatInbox.arch1 || [] },
      stored,
      (seat, next) => { seatInbox[seat] = next; saveSeatInbox(seat); },
    );
  }
}
function cardKeySet(wantClosed) {
  const keys = new Set();
  for (const c of bfCards) {
    if (!c) continue;
    const closed = String(c.state || '').toLowerCase() === 'closed';
    if (closed !== wantClosed) continue;
    keys.add(String(c.repo || '').toLowerCase() + '#' + Number(c.number));
  }
  return keys;
}
function closedCardKeys() {
  return cardKeySet(true);
}
function openCardKeys() {
  return cardKeySet(false);
}
function trackView(now) {
  try { return deriveTrackFromDir(STATE_DIR, now, NUDGE_L1_MS, closedCardKeys(), openCardKeys()); }
  catch (e) { console.log('track: ' + ((e && e.message) || 'read failed')); return { items: [], overdue: [], lanes: [] }; }
}
function activityCloudRows() {
  try {
    if (Array.isArray(activity)) return activity;
  } catch { /* the activity tail is declared later; the file is the same log */ }
  return readJsonl(path.join(STATE_DIR, 'activity.jsonl'));
}
function arch1CloudLinks() {
  const links = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'arch1-launch.json'), 'utf8'));
    const cards = parsed && parsed.cards && typeof parsed.cards === 'object' ? parsed.cards : {};
    for (const [card, row] of Object.entries(cards)) {
      if (!row || typeof row.agentId !== 'string' || !row.agentId) continue;
      const state = row.status === 'finished' ? 'finished' : row.status === 'error' ? 'failed' : 'running';
      links.push({
        bcId: row.agentId,
        card,
        seat: ARCH1_CANON,
        state,
        updated_ct: Number(row.at) ? ctStamp(Number(row.at)) : '',
      });
    }
  } catch { /* no launch file */ }
  return links;
}
function foldOpenCloudTurns(rows, now) {
  const out = Array.isArray(rows) ? rows.slice() : [];
  for (const turn of openCloudTurns(activityCloudRows(), now)) {
    if (out.some(row => row && cloudIdsAlias(row.bcId, turn.bcId))) continue;
    out.push({ bcId: turn.bcId, seat: '', card: '', pr: '', state: 'running', updated_ct: turn.updated_ct });
  }
  return out;
}
function readTracks() {
  const files = [];
  const named = String(process.env.LIVE_TRACKS || '').trim();
  if (named) files.push(named);
  const house = String(process.env.LIVE_HOUSE || '').trim();
  if (house) files.push(path.join(house, 'fleet', 'TRACKS.md'));
  const houseFile = String(process.env.HOUSE || '').trim();
  if (houseFile) files.push(path.join(path.dirname(houseFile), 'fleet', 'TRACKS.md'));
  files.push(path.join(process.cwd(), 'house', 'fleet', 'TRACKS.md'));
  for (const file of files) {
    try {
      if (file && fs.existsSync(file) && fs.statSync(file).isFile()) return fs.readFileSync(file, 'utf8');
    } catch { /* the next path */ }
  }
  return '';
}
function cloudAgentBoard() {
  try {
    return boardCloudAgents({
      agents: readJsonl(path.join(STATE_DIR, 'agents.jsonl')),
      activity: activityCloudRows(),
      links: arch1CloudLinks(),
      board: bfCards,
      events: githubEvents(),
      tracks: readTracks(),
    });
  } catch (e) { console.log('cloud agents: ' + ((e && e.message) || 'read failed')); return []; }
}
function applyTrackWorking(fleet, track, now) {
  const workingItems = (track && track.items || []).filter(item => item.working && item.seat_name && item.kind !== 'agent');
  if (!workingItems.length) return fleet;
  const f = fleet ? { ...fleet, seats: { ...(fleet.seats || {}) }, working: { ...(fleet.working || {}) } }
    : { as_of: iso(now), window_min: WINDOW_MIN, seats: {}, working: {}, active: 0, total: 0 };
  for (const item of workingItems) {
    const name = canonSeatToken(item.seat_name) || item.seat_name;   // fleet seats are keyed by seat id
    const via = item.kind === 'agent' ? 'cloud' : 'wake';
    if (!f.working[name]) f.working[name] = { via, since_ct: item.t_ct, on: item.title };
    const src = f.seats[name] || { active: true, last_ct: item.t_ct, via };
    const on = item.kind === 'packet' ? ('working on ' + item.title) : 'working';
    f.seats[name] = { ...src, working: true, working_via: src.working_via || via, working_on: on };
  }
  if (!fleet) f.total = Object.keys(f.seats).length;
  f.active = Object.values(f.seats).filter(v => v.active && !v.external).length;
  return f;
}
const PARKED_QUEUE = new Set(['magnet', 'nibbler', 'sound', 'video', 'doodle']);
const OPEN_ASKS = new Set(['packet', 'dispatch', 'ready', 'critic_fail', 'needs_human', 'issue_comment', 'pr_comment', 'pr_open', 'issue_open', 'comment', 'pr', 'issue']);
function chicagoDay(ms) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}
// Parked seats stay in the inbox file and off the open queue. arch10x lines from a previous Chicago day do too.
function queueStale(line, now) {
  const blob = `${line && line.title || ''} ${line && line.id || ''}`;
  if (!/arch10x/i.test(blob)) return false;
  const t = Date.parse(line && line.t_ct || '');
  if (!Number.isFinite(t)) return true;
  return chicagoDay(t) < chicagoDay(now);
}
function openQueue(now = Date.now()) {
  const lines = [];
  for (const seat of SEAT_IDS) {
    for (const l of openLines(seat)) {
      if (!l || l.id == null || queueStale(l, now) || !OPEN_ASKS.has(String(l.type || ''))) continue;
      lines.push({
        id: String(l.id).slice(0, 120), seat,
        title: String(l.title || '').slice(0, 120),
        t_ct: typeof l.t_ct === 'string' ? l.t_ct : '',
        type: typeof l.type === 'string' ? l.type : '',
      });
    }
  }
  lines.sort((a, b) => (Date.parse(a.t_ct) || 0) - (Date.parse(b.t_ct) || 0));
  return lines.slice(0, 200);
}
// active windows and box staleness move with the clock: re-merge every 15 s, publish only on a real change
const fleetSig = h => JSON.stringify([h.fleet && { ...h.fleet, as_of: 0 }, h.sources?.box?.stale, nudges.length, nudges.filter(n => n.closed_at).length,
  (h.track?.items || []).map(i => i.id + ':' + i.label + ':' + i.lane + ':' + (i.overdue ? 1 : 0)),
  (h.cloud_agents || []).map(a => a.bcId + ':' + a.state + ':' + a.updated_ct + ':' + a.card)]);
function publishHeader(now = Date.now()) {   // re-merge after a wake or a webhook; publish only on a real change
  const h = mergedHeader(now);
  if (fleetSig(h) !== fleetSig(header)) { seq++; header = h; fullDirty = true; }
}
setInterval(() => {
  const h = mergedHeader();
  if (fleetSig(h) !== fleetSig(header)) { seq++; header = h; fullDirty = true; }
}, 15000).unref();
const GOV_MS = Math.max(200, (Number(process.env.BIFROST_TICK_S) > 0 ? Number(process.env.BIFROST_TICK_S) : 60) * 1000);
// Governor: one tick. Nudges first (evalNudges: cards, unacked lines, unrouted and quiet seats); then the tripwire: when no
// seat has moved anything (events, acks) for BIFROST_TRIPWIRE_MINUTES (default 30) and some seat has open work, the
// clock starts a timed run (the same run the CoS starts by hand with POST /clock). A seat's move clears it.
const TRIP_MS = (Number(process.env.BIFROST_TRIPWIRE_MINUTES) > 0 ? Number(process.env.BIFROST_TRIPWIRE_MINUTES) : 30) * 60000;
const PER_SEAT_MS = (Number(process.env.BIFROST_RUN_SEAT_MINUTES) > 0 ? Number(process.env.BIFROST_RUN_SEAT_MINUTES) : 2) * 60000;
const CLOCK_SEATS = (() => {   // who may start a run by hand: BIFROST_CLOCK_SEATS, else the coord (CoS) seat
  const env = String(process.env.BIFROST_CLOCK_SEATS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  return env.length ? env : cosSeat() ? [cosSeat()] : [];
})();
function readClockState() {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'clock.json'), 'utf8'));
    if (saved && typeof saved === 'object') return saved;
  } catch { /* first boot has no clock file */ }
  return null;
}
const clock = createClock({ tripMs: TRIP_MS, perSeatMs: PER_SEAT_MS, state: readClockState() });
function readStallFired() {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'stall-fired.json'), 'utf8'));
    return loadStallFired(saved);
  } catch { /* first boot has no stall-fired file */ }
  return new Set();
}
let stallFired = readStallFired();
function persistStallFired() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const file = path.join(STATE_DIR, 'stall-fired.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify(dumpStallFired(stallFired)));
    fs.renameSync(file + '.tmp', file);
  } catch (e) { console.log('clock: stall-fired save failed ' + ((e && e.code) || 'write')); }
}
const trip = tripwire();
let governorChanges = 0;
function loadMutedSeats() {
  const files = [
    process.env.BIFROST_ROSTER,
    path.join(COLLECTOR_DIR_EARLY(), 'fleet-roster.json'),
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'feed', 'fleet-roster.json'),
  ].filter(Boolean);
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && (Array.isArray(data.parked) || Array.isArray(data.dark))) return mutedSeats(data);
    } catch { /* try the next roster */ }
  }
  return mutedSeats({}, [...PARKED_QUEUE]);
}
function recentPromptSeats(now = Date.now()) {
  const out = new Set();
  if (!activityReady || !Array.isArray(activity)) return out;
  for (const line of activity) {
    if (!line || line.kind !== 'prompt' || (line.action !== 'sent' && line.action !== 'received')) continue;
    const t = Date.parse(line.t_ct);
    if (!Number.isFinite(t) || now - t > PROMPT_WORK_MS || t > now + 300000) continue;
    const seat = String(line.seat || '').toLowerCase();
    if (seat) out.add(seat);
  }
  return out;
}
function stallOpenSeats(now = Date.now()) {
  const counts = {};
  for (const seat of SEAT_IDS) counts[seat] = unackedWorkCount(openLines(seat));
  const picked = selectStallSeats(SEAT_IDS, loadMutedSeats(), counts, recentPromptSeats(now));
  const out = [];
  for (const seat of picked) {
    const next = liveSeat(seat, now);
    if (next && !out.includes(next)) out.push(next);
  }
  return out;
}
function nudgeCoversOpen() {
  let nudge = false;
  for (const seat of SEAT_IDS) {
    for (const line of openLines(seat)) {
      if (!isClockNudge(line)) return false;
      nudge = true;
    }
  }
  return nudge;
}
function clockPicture(now = Date.now()) {
  const wave = waveBoard(bfCards, now);
  rememberDynamic(wave);
  return {
    openCards: liveWorkCount(bfCards), scheduled: scheduledCards(now), openSeats: stallOpenSeats(now),
    coord: cosSeat(), planDue: !!wave.planDue, burnQuiet: burnQuiet(weeklyBurnFraction()), nudgeCovered: nudgeCoversOpen(),
  };
}
function wakeRun(run) {
  const openBySeat = {};
  for (const seat of Object.keys(run.deadlines)) openBySeat[seat] = openLines(seat);
  const planned = planStallWakes({ reason: run.reason, deadlines: run.deadlines, openBySeat, fired: stallFired });
  stallFired = planned.fired;
  persistStallFired();
  for (const item of planned.wakes) {
    const seat = item.seat;
    const by = run.deadlines[seat];
    const n = item.openCount;
    const planning = run.reason === 'plan' || (run.planSeat && seat === run.planSeat);
    const reason = run.reason === 'empty' ? `board empty, pull next work by ${by}`
      : planning ? `plan next wave: nothing carded, card the ranked backlog by ${by}`
      : `timed run (${run.reason}): move your open work or post your blocker in one line by ${by}`;
    noteWake(seat, { id: `clock:${run.started_at}:${seat}`, type: 'timed_run', title: wakeTitle(run, seat, n), reason });
  }
  if (!planned.wakes.length) console.log(`clock: ${run.reason} run skipped, stale lines already fired`);
  else console.log(`clock: ${run.reason} run started, ${planned.wakes.length} seat(s), ends ${run.ends_at}`);
}
function moveFp() { return fingerprint([...evs.values()].map(v => v.e).filter(stallMove), { acks: Object.values(inboxAcks).reduce((n, a) => n + (a ? a.length : 0), 0) }); }
function flushHeld() {
  const ready = batch.drain({ attention: attentionNow() });
  if (!ready.length) return false;
  postSeatLines({ lines: ready.map((out) => storeFlush(null, out)).filter(Boolean) }, null);
  return true;
}
function tickFleetSchedule(now) {
  const next = applySchedule(fleetMode, now);
  if (next === fleetMode) return;
  fleetMode = next;
  saveFleetMode();
  seq++; fullDirty = true;
}
function releaseClosedStallKeys() {
  let changed = false;
  for (const seat of SEAT_IDS) {
    for (const line of seatInbox[seat] || []) {
      if (!line || !(itemClosed(line.repo, line.number) || settledLine(line))) continue;
      if (keepClosedStall(line)) continue;
      const before = stallFired.size;
      clearStallFired(stallFired, line);
      if (stallFired.size !== before) changed = true;
    }
  }
  if (changed) persistStallFired();
}
function governorRun(now = Date.now()) {
  releaseClosedStallKeys();
  if (sweepShed(now)) { seq++; fullDirty = true; }
  tickFleetSchedule(now);
  if (flushHeld()) { seq++; fullDirty = true; }
  if (evalNudges(now)) { seq++; fullDirty = true; }
  const scheduled = waveBoard(bfCards, now);
  rememberDynamic(scheduled);
  const reconciled = reconcileBoardCards(scheduled.cards);
  if (reconciled !== scheduled.cards) { scheduled.cards = reconciled; scheduled.changed = true; }
  if (scheduled.changed) {
    bfCards = scheduled.cards; cardsAt = now; boardSig = JSON.stringify(bfCards);
    bfWrite('cards.json', JSON.stringify({ updated_ct: new Date(now).toISOString(), cards: bfCards }));
    seq++; fullDirty = true;
  }
  const w = wakeBoard(now);
  const r = clock.observe(moveFp(), now, clockPicture(now));
  bfWrite('clock.json', JSON.stringify(clock.snapshot()));
  if (r === 'stall' || r === 'empty' || r === 'plan') wakeRun(clock.run);
  if (r === 'quiet') console.log('clock: weekly burn quiet, empty board not woken');
  if (r === 'cleared') console.log('clock: cleared by a seat move');
  const fp = fingerprint([...evs.values()].map(v => v.e), { nudges: nudges.filter(n => !n.closed_at).map(n => n.id), routing: ROUTING.ok,
    quiet: Object.keys(w).filter(k => w[k].quiet).sort(), clock: clock.run && clock.run.started_at });
  if (trip(fp)) { governorChanges++; seq++; header = mergedHeader(); fullDirty = true; }
}
// GitHub comments, reviews, PR open/push and issue events name an actor, not a seat. Map that login
// (inbox-roles.json, fleet-nodes.json / LIVE_NODE_MAP, LIVE_GH_SEATS, git:<seat> from SEAT_GIT_NAMES)
// and a cloud agent's bc- id (SEAT_AGENT_MAP, or the id in the branch or comment) onto the seat.
// The mark expires on the same clock as an open turn (TURN_OPEN_MS / LIVE_TURN_OPEN_MIN).
const GH_WORK_KINDS = new Set(['pr_comment', 'issue_comment', 'review_comment', 'pr_review', 'review', 'pr_open', 'pr_commit', 'pr_force_push', 'push']);
const SEAT_GIT_NAMES = ['blinky', 'critic', 'forge', 'arch1', 'herald', 'magnet', 'nibbler', 'sound', 'video', 'doodle', 'bity'];
const BC_ID = /\b(bc-[a-z0-9]+(?:-[a-z0-9]+)*)\b/i;
const ghWork = new Map();   // seat -> { at, on, t_ct }
let loginToSeat = null;
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function addLogin(map, login, seat) {
  const l = String(login || '').trim().toLowerCase();
  const id = String(seat || '').trim().toLowerCase();
  if (!l || !SEAT_IDS.includes(id) || map.has(l)) return;
  map.set(l, id);
}
function buildLoginMap() {
  const map = new Map();
  const appDir = path.dirname(fileURLToPath(import.meta.url));
  const routeDir = process.env.BIFROST_ROUTING_DIR || path.join(appDir, 'collector', 'routing');
  for (const file of [path.join(routeDir, 'inbox-roles.json'), path.join(appDir, '..', 'feed', 'routing', 'inbox-roles.json')]) {
    const routing = readJson(file)?.routing;
    if (!routing || typeof routing !== 'object') continue;
    for (const [seat, entry] of Object.entries(routing)) if (entry && typeof entry.login === 'string') addLogin(map, entry.login, seat);
  }
  for (const file of [path.join(appDir, 'collector', 'fleet-nodes.json'), path.join(appDir, '..', 'feed', 'fleet-nodes.json')]) {
    const nodes = readJson(file);
    if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) continue;
    for (const [login, seat] of Object.entries(nodes)) addLogin(map, login, seat);
  }
  for (const [login, seat] of Object.entries(jsonEnvObj('LIVE_NODE_MAP'))) addLogin(map, login, seat);
  for (const row of GH_SEATS) addLogin(map, row.bot, row.seat);
  for (const name of SEAT_GIT_NAMES) addLogin(map, 'git:' + name, name);
  return map;
}
function loginMap() { if (!loginToSeat) loginToSeat = buildLoginMap(); return loginToSeat; }
function githubWorkKind(kind) {
  if (kind === 'merged') return true;
  if (CLOSE_KINDS.has(kind)) return false;
  return GH_WORK_KINDS.has(kind) || kind.startsWith('issue_');
}
function workOnOf(e) {
  const repo = typeof e.repo === 'string' ? e.repo : '';
  const n = Number(e.number);
  if (repo && Number.isInteger(n) && n > 0) return (repo + '#' + n).slice(0, 160);
  const label = typeof e.label === 'string' ? e.label : typeof e.title === 'string' ? e.title : '';
  return label.slice(0, 160);
}
function seatOfGithub(e) {
  const map = loginMap();
  for (const key of ['actor', 'author', 'sender', 'user', 'merged_by', 'triggering_actor', 'from', 'credit']) {
    const login = e[key];
    if (typeof login !== 'string' || !login.trim()) continue;
    const low = login.trim().toLowerCase();
    if (SEAT_IDS.includes(low)) return low;
    const hit = map.get(low);
    if (hit) return hit;
  }
  const blob = ['actor', 'label', 'branch', 'ref', 'head', 'head_ref', 'title', 'source'].map(k => typeof e[k] === 'string' ? e[k] : '').join(' ');
  const bc = BC_ID.exec(blob);
  if (!bc) return '';
  return seatForAgentId(bc[1], loadSeatAgentMap(process.env.SEAT_AGENT_MAP));
}
function noteGithubWork(e) {
  if (!e || typeof e.kind !== 'string' || !githubWorkKind(e.kind)) return;
  const seat = seatOfGithub(e);
  if (!seat) return;
  const t = Date.parse(e.t_ct || '');
  if (!Number.isFinite(t)) return;
  const prev = ghWork.get(seat);
  if (prev && prev.at > t) return;
  const on = workOnOf(e);
  if (!on) return;
  ghWork.set(seat, { at: t, on, t_ct: e.t_ct });
}
function applyGithubWorking(fleet, now) {
  if (!ghWork.size) return fleet;
  let touched = false;
  const f = fleet ? { ...fleet, seats: { ...(fleet.seats || {}) }, working: { ...(fleet.working || {}) } }
    : { as_of: iso(now), window_min: WINDOW_MIN, seats: {}, working: {}, active: 0, total: 0 };
  for (const [seat, w] of ghWork) {
    if (now - w.at > TURN_OPEN_MS || !SEAT_IDS.includes(seat)) continue;
    touched = true;
    const cur = f.working[seat];
    if (!cur) f.working[seat] = { via: 'github', since_ct: w.t_ct, working_on: w.on };
    else if (!cur.working_on) f.working[seat] = { ...cur, working_on: w.on };
    const src = f.seats[seat] || { active: true, last_ct: w.t_ct, via: 'github' };
    f.seats[seat] = { ...src, working: true, working_via: src.working_via || 'github', working_on: src.working_on || w.on };
  }
  if (!touched) return fleet;
  if (!fleet) f.total = Object.keys(f.seats).length;
  f.active = Object.values(f.seats).filter(v => v.active && !v.external).length;
  return f;
}
// #336: fleet.as_of and every *_ct on the fleet and freshness are America/Chicago, never a bare Z.
function ctStamp(t) {
  return clockStamp(t);
}
function stampClockTree(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(stampClockTree);
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if ((k === 'as_of' || k.endsWith('_ct') || k === 'cards_at') && (typeof v === 'string' || typeof v === 'number')) out[k] = v ? ctStamp(v) : v;
    else if (v && typeof v === 'object') out[k] = stampClockTree(v);
    else out[k] = v;
  }
  return out;
}
function workTarget(on) {
  const m = /([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?)#([1-9]\d*)$/.exec(String(on || '').trim());
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}
function closedKeyNumber(k, n) {
  const i = String(k).lastIndexOf('#');
  return i >= 0 && Number(String(k).slice(i + 1)) === n;
}
function workOnClosed(on) {
  const text = String(on || '').trim();
  const key = workTarget(text);
  const bare = /#([1-9]\d*)$/.exec(text);
  const number = key ? key.number : bare ? Number(bare[1]) : 0;
  if (!number) return false;
  const repo = key ? key.repo.toLowerCase() : '';
  if (repo && itemClosed(repo, number)) return true;
  for (const [k, v] of closedItems()) {
    if (!v || !v.closed || !closedKeyNumber(k, number)) continue;
    if (!repo) return true;
    const kr = k.slice(0, k.lastIndexOf('#'));
    if (kr === repo || kr.endsWith('/' + repo) || repo.endsWith('/' + kr)) return true;
  }
  for (const c of bfCards) {
    if (!c || String(c.state || '').toLowerCase() !== 'closed' || Number(c.number) !== number) continue;
    if (!repo) return true;
    const cr = String(c.repo || '').toLowerCase();
    if (cr === repo || cr.endsWith('/' + repo) || repo.endsWith('/' + cr)) return true;
  }
  return false;
}
function clearClosedWork(fleet) {
  if (!fleet) return fleet;
  let changed = false;
  const seats = { ...(fleet.seats || {}) };
  const working = { ...(fleet.working || {}) };
  for (const [name, seat] of Object.entries(seats)) {
    if (!seat || !workOnClosed(seat.working_on)) continue;
    const next = { ...seat };
    delete next.working_on;
    seats[name] = next;
    changed = true;
  }
  for (const [name, row] of Object.entries(working)) {
    if (!row || !workOnClosed(row.working_on)) continue;
    const next = { ...row };
    delete next.working_on;
    working[name] = next;
    changed = true;
  }
  return changed ? { ...fleet, seats, working } : fleet;
}
function cardIsActiveWork(card) {
  if (!card || card.pinned) return false;
  const state = String(card.state || '').toLowerCase();
  const stage = String(card.stage || '').toLowerCase();
  if (state === 'closed' || state === 'parked' || state === 'held') return false;
  if (stage === 'done') return false;
  return !cardIsClosed(card);
}
function cardNextOwner(card) {
  const packet = card && card.packet && typeof card.packet === 'object' ? card.packet : null;
  const next = packet && (packet['next owner'] || packet.next_owner);
  return String(next || (card && card.owner) || '').trim();
}
function workText(row, seat) {
  if (row && row.working_on) return String(row.working_on);
  if (row && row.pr) return String(row.pr);
  if (row && row.on) return String(row.on);
  if (seat && seat.working_on) return String(seat.working_on);
  return '';
}
function cardMatchesWork(card, on) {
  const target = workTarget(on);
  if (!target) {
    const low = String(on || '').trim().toLowerCase();
    return !!low && !!card && String(card.key || '').toLowerCase() === low;
  }
  const repo = String(card.repo || '').toLowerCase();
  const key = String(card.key || '').toLowerCase();
  const full = (String(target.repo) + '#' + target.number).toLowerCase();
  const n = Number(card.number);
  if (key === full) return true;
  if (!repo || n !== target.number) return false;
  const id = repo + '#' + n;
  return id === full || id.endsWith('/' + full) || full.endsWith('/' + id);
}
// A seat stays working only while an open board card is that work.
// Before the first card loads, the in-flight mark stays so a cold boot is not a blank fleet.
// A loaded board with no open card clears working. A GitHub write still inside the turn window stays.
function bindSeatWorkToCards(fleet, now = Date.now()) {
  if (!fleet) return fleet;
  if (!bfCards.length) return fleet;
  const open = bfCards.filter(cardIsActiveWork);
  const seats = { ...(fleet.seats || {}) };
  const working = { ...(fleet.working || {}) };
  let changed = false;
  const names = new Set([...Object.keys(seats), ...Object.keys(working)]);
  for (const name of names) {
    if (name === 'CloudAgents') continue;
    const row = working[name];
    const seat = seats[name];
    if (!row && !(seat && seat.working)) continue;
    const on = workText(row, seat);
    const named = workTarget(on);
    const packetKey = !named && String(on).toLowerCase().startsWith('packet:');
    let keep = false;
    if (named || packetKey) {
      keep = open.some(card => cardMatchesWork(card, on));
      if (keep && on) {
        if (row && !row.working_on) { working[name] = { ...row, working_on: on }; changed = true; }
        if (seat && !seat.working_on) { seats[name] = { ...seat, working_on: on }; changed = true; }
      }
    } else if (on) keep = open.some(card => seatToken(name) === seatToken(cardNextOwner(card)));
    else {
      const owned = open.filter(card => seatToken(name) === seatToken(cardNextOwner(card)));
      keep = owned.length > 0;
      if (owned.length === 1) {
        const card = owned[0];
        const key = card.repo && Number(card.number) >= 1 ? String(card.repo) + '#' + Number(card.number) : String(card.key || '');
        if (key) {
          if (row && !row.working_on) { working[name] = { ...row, working_on: key }; changed = true; }
          if (seat && !seat.working_on) { seats[name] = { ...(seats[name] || seat), working_on: key }; changed = true; }
        }
      }
    }
    if (keep) continue;
    // A merge closes the card. The GitHub write still lights the seat until the turn window ends.
    if (row && row.via === 'github') {
      const at = Date.parse(row.since_ct || '');
      if (Number.isFinite(at) && now - at <= TURN_OPEN_MS && at - now <= 300000) continue;
    }
    if (working[name]) { delete working[name]; changed = true; }
    if (seat && (seat.working || seat.working_on || seat.working_via)) {
      const next = { ...seat, working: false };
      delete next.working_via;
      delete next.working_on;
      seats[name] = next;
      changed = true;
    }
  }
  if (!changed) return fleet;
  return { ...fleet, seats, working, active: Object.values(seats).filter(v => v && v.active && !v.external).length };
}
setInterval(() => governorRun(), GOV_MS).unref();
// Weekday half hour. The board process is the scheduler. A test bind stays quiet.
// Railway posts unless STATION_NUDGE=off. An open inbox still gets the line.
let stationPosted = '';
function stationClock(now) {
  const raw = String(process.env.STATION_NOW || '').trim();
  if (!raw) return now;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
function stationTickOn() {
  const flag = String(process.env.STATION_NUDGE || '').trim();
  if (flag === 'off') return false;
  if (flag === 'on') return true;
  if (!process.env.RAILWAY_ENVIRONMENT) return false;
  return process.env.PORT !== '0';
}
function stationTick(now = new Date()) {
  if (!stationTickOn()) return;
  const when = stationClock(now);
  if (!when) return;
  const due = stationDue(when, stationPosted, SEAT_IDS, FLEET.station);
  if (!due) return;
  const r = postSeatLines({ lines: due.lines }, null);
  if (r.status !== 200) return;
  stationPosted = due.hour;
  if (r.added) { seq++; header = mergedHeader(); fullDirty = true; }
}
function runStationTick() {
  try { stationTick(); }
  catch (err) {
    const why = String(err && err.message ? err.message : err).slice(0, 160);
    process.stderr.write(`station nudge throw ${why}\n`);
  }
}
setInterval(runStationTick, 60000).unref();
runStationTick();
header = mergedHeader();
function full() {   // built lazily: only the first full GET after a change pays for stringify + gzip
  refreshWorking();
  if (fullDirty) {
    feedBody = Buffer.from(JSON.stringify({ ...maskHeader(header), cursor: cursor(), events: [...evs.values()].map(v => hideRoom(mask(v.e))) }));
    feedGz = zlib.gzipSync(feedBody, { level: 6 }); feedEtag = `"${cursor()}"`; fullDirty = false;
  }
  return { body: feedBody, gz: feedGz, etag: feedEtag };
}
// Private repos (D18): on the login-page feed an event or header object of a private repo keeps only its id, times, kind and
// mesh hops (plus number / sha so replay can link packets); repo becomes 'private repo' and title / label / url / branch
// text are dropped. header.fleet and header.board are seat state, never masked (the live page needs seats' active).
const PUBLIC_KEEP = new Set(['id', 't_ct', 'kind', 'from', 'to', 'hops', 'src_file', 'seat', 'credit', 'state', 'status', 'number', 'sha', 'active']);
const HEADER_RAW = ['fleet', 'board'];
// fleet / board stay whole, but every string naming a private repo (repo field, full name, URL) is rewritten.
// One compiled pattern, rebuilt only when the private set grows (not per string per GET).
const reEsc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let privRe = null, privReN = -1;
function privPattern() {
  if (privReN !== privateRepos.size) { privReN = privateRepos.size; privRe = privReN ? new RegExp([...privateRepos].sort((a, b) => b.length - a.length).map(reEsc).join('|'), 'gi') : null; }
  return privRe;
}
function scrub(v) {
  if (!privateRepos.size || v === null) return v;
  if (typeof v === 'string') return v.replace(privPattern(), 'private repo');
  if (Array.isArray(v)) return v.map(scrub);
  if (typeof v !== 'object') return v;
  const o = {}; for (const k of Object.keys(v)) o[k] = scrub(v[k]); return o;
}
// A header repo name is shown only when confirmed public (read OK and private:false); anything else is a placeholder.
// The header is never collapsed like a private event: every field is kept, repo / repos are mapped, the rest masked + scrubbed.
function maskHeader(h) {
  if (!privateRepos.size || !h || typeof h !== 'object') return h;
  const pub = new Set([...readable].map(x => x.toLowerCase()).filter(x => !privateRepos.has(x)));
  const publicRepo = r => typeof r === 'string' && pub.has(r.toLowerCase());
  const o = {};
  for (const k of Object.keys(h)) {
    if (HEADER_RAW.includes(k)) o[k] = scrub(h[k]);
    else if (k === 'repo') o[k] = publicRepo(h[k]) ? h[k] : 'private repo';
    else if (k === 'repos' && Array.isArray(h[k])) o[k] = h[k].map(r => publicRepo(r) ? r : 'private repo');
    else o[k] = scrub(mask(h[k]));
  }
  return o;
}
// Short names are for matching only (an event whose repo is a bare name); scrub never rewrites bare short names.
const privateShort = new Set();
function isPrivate(o) {
  if (!o || typeof o.repo !== 'string') return false;
  const r = o.repo.toLowerCase();
  return privateRepos.has(r) || (!r.includes('/') && privateShort.has(r));
}
// Public board and unauthenticated /history must not carry a prompt room. Seat-token /history keeps it.
function hideRoom(v) {
  if (!v || typeof v !== 'object' || !Object.prototype.hasOwnProperty.call(v, 'room')) return v;
  const o = { ...v };
  delete o.room;
  return o;
}
function mask(v) {
  if (!privateRepos.size || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(mask);
  if (isPrivate(v)) { const o = { repo: 'private repo', label: 'private repo' }; for (const k of PUBLIC_KEEP) if (k in v) o[k] = v[k]; return o; }
  const o = {}; for (const k of Object.keys(v)) o[k] = mask(v[k]); return o;
}
function since(c, raw = false) {   // raw: unmasked (ingest-secret inbox routing only)
  const mk = raw ? x => x : e => hideRoom(mask(e));  // null -> client must refetch the full feed
  const m = /^([A-Za-z0-9_-]+)\.(\d+)$/.exec(String(c || ''));
  if (!m || m[1] !== EPOCH) return null;
  const s = Number(m[2]);
  if (s > seq || s < floorSeq) return null;
  if (s === seq) return 'same';
  const events = []; for (const v of evs.values()) if (v.s > s) events.push(mk(v.e));
  return { ...(raw ? header : maskHeader(header)), delta: true, cursor: cursor(), events, removed: removed.filter(r => r.s > s).map(r => r.id) };
}
// Stable read for a feed key. The page feed keeps header.fleet. This one does not: no presence, no roster, no board.
function feedView(sinceParam) {
  if (sinceParam == null || sinceParam === '') return { cursor: cursor(), events: [...evs.values()].map(v => hideRoom(mask(v.e))) };
  const d = since(sinceParam);
  if (d === 'same') return 'same';
  if (!d) return { reset: true, cursor: cursor() };
  return { cursor: d.cursor, delta: true, events: d.events, removed: d.removed };
}
function roleList() {
  const roster = configuredRoster(process.env, [
    COLLECTOR_DIR_EARLY(),
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'feed'),
  ]);
  const roles = [];
  for (const [seat, role] of Object.entries(roster.roles || {})) {
    if (typeof seat !== 'string' || typeof role !== 'string') continue;
    const id = seat.trim();
    const job = role.trim();
    if (!id || !job) continue;
    roles.push({ seat: id, role: job });
  }
  roles.sort((a, b) => a.seat.localeCompare(b.seat));
  return { roles };
}

// ---- GitHub collector (Railway): python child with ONLY the read-only token; writes a feed file on the volume ----
// GITHUB_READ_TOKEN = fine-grained, read-only (no Checks permission: suites/runs come from Actions instead). The child
// env is built from scratch: no ingest secret, session secret or mesh password, and the token is never logged.
const DATA_DIR = process.env.MESH_DATA_DIR || '/data';
const GH_FEED = path.join(DATA_DIR, 'feed', 'github-events.json');
const GH_BEAT = path.join(DATA_DIR, 'feed', 'github-events.beat.json');
const JIRA_FEED = path.join(DATA_DIR, 'feed', 'jira-events.json');
const jira = { pid: null, restarts: 0, lastWrite: 0, sig: '' };
const COLLECTOR_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'collector');
const COLLECTOR_REPOS = (process.env.COLLECTOR_REPOS || 'example-org/app example-org/mcp').split(/\s+/).filter(Boolean);
const collector = { pid: null, restarts: 0, lastExit: null, lastWrite: 0, sig: '', beatSig: '', repos: COLLECTOR_REPOS, child: null };
// COLLECTOR_ORG=org (D18): watch every repo the token can see in that org, unioned with COLLECTOR_REPOS; re-listed every
// COLLECTOR_ORG_REFRESH_S (3600). A changed list restarts the collector child with the new repos. A failed listing keeps the last list.
async function orgRepos(org, tok) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const r = await fetch(`${GITHUB_API}/orgs/${encodeURIComponent(org)}/repos?per_page=100&type=all&page=${page}`,
      { headers: { Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('org list ' + r.status);
    const rows = await r.json();
    for (const x of rows) if (x && typeof x.full_name === 'string' && !x.archived) out.push(x.full_name);
    if (rows.length < 100) break;
  }
  return out;
}
// Each repo is checked once with GET /repos/<full>: 403/404 is skipped (never handed to the collector); `private` is remembered
// so the session-login page and feed mask that repo (inboxes and /cards keep the real names).
async function readableRepos(list, tok) {
  const ok = [];
  for (const full of list) {
    if (!readable.has(full)) {
      const r = await fetch(`${GITHUB_API}/repos/${full}`, { headers: { Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(15000) }).catch(() => null);
      if (!r || !r.ok) { skipped.add(full); console.log(`collector: skip ${repoTag(full)} (${r ? r.status : 'error'})`); continue; }
      skipped.delete(full);
      const d = await r.json().catch(() => ({}));
      if (d.private !== false && !PUBLIC) {   // public mode: nothing is masked, so nothing is remembered as private
        privateRepos.add(full.toLowerCase()); privateShort.add(full.toLowerCase().split('/').pop()); seq++; floorSeq = seq; fullDirty = true; }
      readable.add(full);
    }
    ok.push(full);
  }
  return ok;
}
const readable = new Set(), privateRepos = new Set(), skipped = new Set();   // listed or pinned but unreadable (token scope)
// Logs never name a repo that is not confirmed public (private or unreadable): it shows as 'private repo #n' (n is stable
// for the process). Collector / route child output passes through redactRepos (full and short names).
const repoNo = new Map();
const hiddenRepo = full => !PUBLIC && (privateRepos.has(String(full).toLowerCase()) || [...skipped].some(x => x.toLowerCase() === String(full).toLowerCase()));
function repoTag(full) {
  if (!hiddenRepo(full)) return full;
  const k = String(full).toLowerCase(); if (!repoNo.has(k)) repoNo.set(k, repoNo.size + 1);
  return `private repo #${repoNo.get(k)}`;
}
function redactRepos(text) {
  let t = String(text);
  const hidden = [...new Set([...privateRepos, ...[...skipped].map(x => x.toLowerCase())])].sort((a, b) => b.length - a.length);
  for (const full of hidden) {
    const tag = repoTag(full), esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    t = t.replace(new RegExp(esc(full), 'gi'), tag);
    const short = full.split('/').pop();
    if (short) t = t.replace(new RegExp(`(^|[^\\w./-])${esc(short)}(?![\\w-])`, 'gi'), (m, a) => a + tag);
  }
  return t;
}
async function collectorRepos(tok) {
  const org = (process.env.COLLECTOR_ORG || '').trim();
  if (!org) return COLLECTOR_REPOS;
  try { return (await readableRepos([...new Set([...COLLECTOR_REPOS, ...await orgRepos(org, tok)])], tok)).sort(); }
  catch (e) { console.log('collector: ' + redactRepos(String(e.message)).slice(0, 80) + '; keeping last repo list'); return collector.repos; }
}
async function refreshOrgRepos() {
  const next = await collectorRepos(process.env.GITHUB_READ_TOKEN || '');
  if (next.join(' ') === collector.repos.join(' ')) return;
  collector.repos = next;
  console.log(`collector: repos ${next.map(repoTag).join(' ')}`);
  if (collector.child) { collector.restarts = 0; collector.child.kill('SIGTERM'); }   // exit handler restarts with the new list
}
// fleetConfig (presence.mjs): committed fleet-roster.json / fleet-nodes.json shipped beside the collector.
const fleetConfig = (e, dir = COLLECTOR_DIR) => fleetConfigOf(e, dir);
function collectorScript() {
  const beside = path.join(COLLECTOR_DIR, 'live_mesh.py');
  if (fs.existsSync(beside)) return beside;
  const feed = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'feed', 'live_mesh.py');
  return fs.existsSync(feed) ? feed : '';
}
function assignToken() {
  const id = process.env.GITHUB_ASSIGN_APP_ID || '';
  const install = process.env.GITHUB_ASSIGN_INSTALLATION_ID || '';
  const key = process.env.GITHUB_ASSIGN_PRIVATE_KEY || '';
  const script = path.join(COLLECTOR_DIR, 'gh-app-token-assign.mjs');
  if (!id || !install || !key || !fs.existsSync(script)) return Promise.resolve('');
  return new Promise(resolve => {
    const child = spawn('node', [script], {
      env: { PATH: process.env.PATH || '', GITHUB_ASSIGN_APP_ID: id, GITHUB_ASSIGN_INSTALLATION_ID: install, GITHUB_ASSIGN_PRIVATE_KEY: key },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks = [];
    child.stdout.on('data', d => chunks.push(d));
    child.on('error', () => resolve(''));
    child.on('close', code => {
      const minted = Buffer.concat(chunks).toString('utf8').trim();
      resolve(code === 0 && minted.startsWith('ghs_') ? minted : '');
    });
  });
}
function learnFeedRepos() {
  if (PUBLIC || process.env.COLLECTOR !== 'off') return;
  const tok = process.env.GITHUB_READ_TOKEN || '';
  if (!tok || !(process.env.COLLECTOR_ORG || '').trim()) return;
  collectorRepos(tok).then(list => {
    collector.repos = list;
    process.stdout.write(`collector: repos ${list.map(repoTag).join(' ')}\n`);
  }).catch(e => process.stdout.write('collector: ' + redactRepos(String(e && e.message || e)).slice(0, 80) + '\n'));
}
async function startCollector() {
  const tok = process.env.GITHUB_READ_TOKEN || '';
  if (!tok || process.env.COLLECTOR === 'off') { console.log('collector: off (no GITHUB_READ_TOKEN or COLLECTOR=off)'); return; }
  if (process.env.COLLECTOR_ORG && !collector.orgTimer) {
    collector.repos = await collectorRepos(tok);
    console.log(`collector: repos ${collector.repos.map(repoTag).join(' ')}`);
    collector.orgTimer = setInterval(() => refreshOrgRepos().catch(() => {}), Number(process.env.COLLECTOR_ORG_REFRESH_S || 3600) * 1000);
    collector.orgTimer.unref();
  }
  const script = collectorScript();
  if (!script) { console.log('collector: code missing; off'); return; }
  fs.mkdirSync(path.join(DATA_DIR, 'feed'), { recursive: true }); fs.mkdirSync(path.join(DATA_DIR, 'home'), { recursive: true });
  seedStore();
  const assign = await assignToken();
  if (assign) process.stdout.write('collector: assignee token set\n');
  else if (process.env.GITHUB_ASSIGN_APP_ID) process.stdout.write('collector: assignee mint failed\n');
  const env = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: path.join(DATA_DIR, 'home'), LANG: 'C.UTF-8',
    TZ: 'America/Chicago', PYTHONDONTWRITEBYTECODE: '1', LIVE_MODE: 'github', LIVE_NO_CHECKS: '1', GH_TOKEN: tok,
    LIVE_MESH_SRC: path.join(COLLECTOR_DIR, 'upstream'),
    LIVE_HEALTH_URLS: (process.env.COLLECTOR_HEALTH_URLS || '').trim(),
    MESH_RUN: DATA_DIR,
    LIVE_ACTIVITY: path.join(STATE_DIR, 'activity.jsonl'),
    LIVE_RAILWAY_FILE: path.join(DATA_DIR, 'feed', 'railway-deploys.json') };
  const railTok = process.env.RAILWAY_TOKEN || '';
  if (railTok) env.RAILWAY_TOKEN = railTok;   // deploy poll. Never written into the image.
  if (process.env.RAILWAY_PROJECTS) env.RAILWAY_PROJECTS = process.env.RAILWAY_PROJECTS;
  if (process.env.RAILWAY_POLL_S) env.RAILWAY_POLL_S = process.env.RAILWAY_POLL_S;
  if (assign) env.GH_ASSIGN_TOKEN = assign;
  if (process.env.GITHUB_HOLD_LABEL) env.GITHUB_HOLD_LABEL = process.env.GITHUB_HOLD_LABEL;
  if (process.env.NO_NUDGE_REPOS != null) env.NO_NUDGE_REPOS = process.env.NO_NUDGE_REPOS;
  for (const k of ['UPSTREAM_REPO', 'UPSTREAM_PINNED', 'UPSTREAM_REPOS', 'XRAY_REPO', 'XRAY_OURS', 'SEAT_PRESENCE', 'LIVE_NODE_MAP', 'LIVE_BRAND', 'LIVE_BRAND_RE', 'LIVE_SHOW_UNMAPPED', 'LIVE_FLEET_SEATS', 'HUMAN_ALIASES', 'LIVE_FEED_CAP']) if (process.env[k] != null) env[k] = process.env[k];
  Object.assign(env, fleetConfig(process.env));
  const healthArg = env.LIVE_HEALTH_URLS.split(/\s+/).filter(Boolean)[0] || '';
  const args = ['-B', '-u', script, '--out', GH_FEED, '--watch', process.env.COLLECTOR_WATCH_S || '45',
    '--repos', ...collector.repos, '--deploy-repo', '', '--health', healthArg];
  const child = spawn('python3', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  collector.pid = child.pid; collector.child = child; collector.startedAt = Date.now(); collector.watchKilled = false;
  console.log(`collector: started pid ${child.pid}`);
  for (const st of [child.stdout, child.stderr]) {
    let buf = '';
    st.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { let line = buf.slice(0, i).replaceAll(tok, '[redacted]'); if (assign) line = line.replaceAll(assign, '[redacted]'); if (railTok) line = line.replaceAll(railTok, '[redacted]'); console.log('collector: ' + redactRepos(line).slice(0, 400)); buf = buf.slice(i + 1); } });
  }
  child.on('error', e => console.log('collector: spawn failed (' + e.code + ')'));
  child.on('exit', (code, sig) => {
    collector.pid = null; collector.child = null; collector.lastExit = code ?? sig; collector.restarts++;
    const wait = Math.min(300, 15 * 2 ** Math.min(collector.restarts - 1, 4)) * 1000;
    console.log(`collector: exited ${code ?? sig}; restart in ${wait / 1000}s`);
    if (!stopping) setTimeout(startCollector, wait).unref();
  });
  process.on('exit', () => { try { child.kill('SIGTERM'); } catch {} });
}
let stopping = false;
// One-time seed (deploy.sh MESH_SEED_STORE=1 ships collector/seed/): the box collector's store (GitHub metadata only,
// no bodies or secrets) so the Railway collector continues incrementally with full history instead of a cold backfill
// (a cold backfill cannot recover check suites/runs of other apps). Never overwrites an existing volume file.
function seedStore() {
  const src = path.join(COLLECTOR_DIR, 'seed');
  if (!fs.existsSync(src)) return;
  for (const rel of ['store/app.json', 'store/mcp.json', 'health-state.json']) {
    const from = path.join(src, rel), to = path.join(DATA_DIR, 'feed', rel);
    if (!fs.existsSync(from) || fs.existsSync(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to + '.seed'); fs.renameSync(to + '.seed', to);
    console.log('collector: seeded ' + rel);
  }
}
// Per-repo collect times (D18), summarized on /healthz as a count and two times.
const repoSeen = new Map();
function repoTimes(f) {
  const at = typeof f.generated_at === 'string' ? f.generated_at : new Date().toISOString();
  const newest = new Map();
  for (const e of f.events || []) {
    const r = String(e && e.repo || '').toLowerCase(), t = String(e && e.t_ct || '');
    if (r && t && Date.parse(t) > Date.parse(newest.get(r) || 0)) newest.set(r, t);
  }
  for (const full of collector.repos) {
    const k = full.toLowerCase(), t = newest.get(k) || newest.get(k.split('/').pop()) || repoSeen.get(full)?.newest_event || null;
    repoSeen.set(full, { last_collected: at, newest_event: t });
  }
}
const ageS = t => (t > 0 ? Math.max(0, Math.round((Date.now() - t) / 1000)) : null);
function eventMovesCard(e) {
  if (!e || typeof e !== 'object') return false;
  const k = typeof e.kind === 'string' ? e.kind : '';
  if (/watcher|turn|subagent/.test(k)) return false;
  if (k === 'check_run' || k === 'check_suite' || k === 'workflow_run' || k === 'ci_pass' || k === 'ci_fail' || k === 'pr_commit') return false;
  if (k === 'pr_open' || k === 'issue_open' || k === 'pr_force_push' || k === 'pr_update' || k === 'merged') return true;
  if (k === 'pr_reopen' || k === 'issue_reopen') return true;
  if (k.startsWith('critic_')) return true;
  if (k.startsWith('lab_retest_')) return true;
  if (k.startsWith('prompt') && e.from === 'Lead') return true;
  if ((k === 'issue_labeled' || k === 'pr_labeled') && /block/i.test(String(e.detail || ''))) return true;
  if (k.includes('blocker')) return true;
  return false;
}
function openCardIndex() {
  const keys = new Set(), closed = new Set();
  for (const c of bfCards) {
    if (!c || typeof c !== 'object' || c.kind === 'source') continue;
    const isClosed = c.state === 'closed';
    let repo = typeof c.repo === 'string' ? c.repo.trim().toLowerCase() : '';
    let n = Number(c.number);
    if (!(repo && Number.isInteger(n) && n > 0) && typeof c.key === 'string') {
      const m = /^([^#]+)#([1-9]\d*)$/.exec(c.key.trim().toLowerCase());
      if (m) { repo = m[1]; n = Number(m[2]); }
    }
    if (!(repo && Number.isInteger(n) && n > 0)) continue;
    (isClosed ? closed : keys).add(repo + '#' + n);
  }
  return { keys, closed };
}
function eventOnOpenCard(e, open) {
  const repo = e && typeof e.repo === 'string' ? e.repo.trim().toLowerCase() : '';
  if (!repo) return false;
  const n = Number(e.number);
  return e.number != null && e.number !== '' && Number.isInteger(n) && n > 0 && open.keys.has(repo + '#' + n);
}
// A merge moves the card clock even after the card is closed. CI still does not.
function mergedMovesClock(e) {
  if (!e || e.kind !== 'merged') return false;
  const repo = typeof e.repo === 'string' ? e.repo.trim() : '';
  const n = Number(e.number);
  return !!repo && e.number != null && e.number !== '' && Number.isInteger(n) && n > 0;
}
function onCardClock(e, open) {
  return eventMovesCard(e) && (eventOnOpenCard(e, open) || mergedMovesClock(e));
}
function recomputeGithubDataAt() {
  const open = openCardIndex();
  let best = 0, card = 0;
  for (const e of SRCS.github.evs.values()) {
    const t = Date.parse(e && typeof e.t_ct === 'string' ? e.t_ct : '');
    if (!Number.isFinite(t) || t <= 0) continue;
    if (t > best) best = t;
    if (t > card && onCardClock(e, open)) card = t;
  }
  githubDataAt = best;
  githubCardAt = card;
}
function boardWord() {
  if (cardsAt === 0) return 'building';
  if (!bfCards.length) return 'empty';
  return 'live';
}
const WAKE_STALE_MS = 6 * 3600 * 1000;
function wakeIsDisabled(st) {   // paused routine: HTTP 400 whose text says disabled. Any other error that contains the word stays a fail.
  if (!st) return false;
  const error = String(st.error || '');
  if (error !== 'http_400' && !error.startsWith('http_400')) return false;
  return /disabled/i.test(`${error} ${st.detail || ''}`);
}
function wakeHealth(now = Date.now()) {   // seat -> ok | fail | disabled | stale | no_key | idle (configured, nothing sent yet); never a url or key
  const out = {};
  for (const [seat, cfg] of Object.entries(SEAT_WEBHOOKS)) {
    const st = wakeQ.get(seat)?.status;
    if (!st) {
      out[seat] = process.env[cfg.keyEnv] || process.env[cfg.seatKeyEnv] ? 'idle' : 'no_key';
      continue;
    }
    if (st.ok) { out[seat] = 'ok'; continue; }
    if (st.error === 'no_key') { out[seat] = 'no_key'; continue; }
    if (wakeIsDisabled(st)) { out[seat] = 'disabled'; continue; }
    const at = Date.parse(st.at || '');
    out[seat] = Number.isFinite(at) && now - at > WAKE_STALE_MS ? 'stale' : 'fail';
  }
  return out;
}
function wakeHealthAt() {
  const out = {};
  for (const [seat] of Object.entries(SEAT_WEBHOOKS)) {
    const at = wakeQ.get(seat)?.status?.at;
    if (typeof at === 'string' && at) out[seat] = at;
  }
  return out;
}
function collectorWatched() {
  if (process.env.COLLECTOR === 'off') return false;
  if (process.env.GITHUB_READ_TOKEN) return true;
  const limit = Number(process.env.COLLECTOR_STALE_S);
  return Number.isFinite(limit) && limit >= 0;
}
function collectorPassAt() {
  return collector.lastWrite || 0;
}
function feedQuiet(now = Date.now()) {
  if (!collectorWatched()) return false;
  const at = collectorPassAt();
  if (!at) return false;
  const limit = Number(process.env.COLLECTOR_STALE_S);
  const ms = (Number.isFinite(limit) && limit >= 0 ? limit : 180) * 1000;
  return now - at > ms;
}
function watchLimitMs() {
  // A healthy pass is about two minutes. Six intervals (270s) sit above that pass.
  const interval = (Number(process.env.COLLECTOR_WATCH_S) || 45) * 1000;
  const n = Number(process.env.COLLECTOR_WATCHDOG_N);
  const mult = Number.isFinite(n) && n > 0 ? n : 6;
  return interval * mult;
}
function collectorTick(fallback = 0) {
  // Count a write only when it is newer than this child. A stale feed mtime must not be the stall clock.
  const wrote = collector.lastWrite || 0;
  const started = collector.startedAt || 0;
  const tick = wrote > started ? wrote : started;
  return tick || fallback;
}
function feedStalled(now = Date.now()) {
  if (process.env.COLLECTOR === 'off' || !process.env.GITHUB_READ_TOKEN) return false;
  if (!collector.child && !collector.watchKilled) return false;
  const tick = collectorTick();
  if (!tick) return false;
  return now - tick > watchLimitMs();
}
function fileAgeMs(file, now) {
  try {
    const age = now - fs.statSync(file).mtimeMs;
    return age > 0 ? age : 0;
  } catch {
    return null;
  }
}
function feedFileAgeMs(now = Date.now()) {
  const ages = [fileAgeMs(GH_FEED, now), fileAgeMs(GH_BEAT, now)].filter((age) => age != null);
  if (!ages.length) return 0;
  return Math.min(...ages);
}
function feedHealthLine(why) {
  upsert({ id: 'health:feed-loop', t_ct: ctStamp(Date.now()), from: 'watchdog', to: 'GitHub', kind: 'health_fail',
    label: String(why).slice(0, 80), src_file: 'watchdog', direction: 'internal' });
  seq++; header = mergedHeader(); fullDirty = true;
  console.log('collector: ' + why);
}
function watchFeed() {
  if (!feedStalled() || collector.watchKilled || !collector.child) return;
  collector.watchKilled = true;
  const age = Math.round((Date.now() - collectorTick(Date.now())) / 1000);
  feedHealthLine(`feed loop stalled ${age}s; restarting`);
  try { collector.child.kill('SIGTERM'); } catch { /* exit handler restarts the loop */ }
}
const CARD_BEHIND_S = (() => {
  const n = Number(process.env.CARD_BEHIND_S);
  return Number.isFinite(n) && n >= 0 ? n : 180;
})();
// Same predicate as the card clock (open card or a merge). A pr_open the board has not carded yet still counts;
// a pr_open on a card that is already closed does not. CI and pr_commit never count.
function lagWorthy(e, open) {
  if (!eventMovesCard(e)) return false;
  if (e.kind === 'pr_open') {
    const repo = typeof e.repo === 'string' ? e.repo.trim().toLowerCase() : '';
    const key = repo + '#' + Number(e.number);
    return !(open.closed && open.closed.has(key)) && !(repo && itemClosed(repo, Number(e.number)));
  }
  return onCardClock(e, open);
}
function cardsBehindData(now) {
  const open = openCardIndex();
  let worthy = 0;
  for (const e of SRCS.github.evs.values()) {
    if (!lagWorthy(e, open)) continue;
    const t = Date.parse(e && typeof e.t_ct === 'string' ? e.t_ct : '');
    if (Number.isFinite(t) && t > worthy) worthy = t;
  }
  const boardLag = !!(cardsAt && worthy && (now - cardsAt) > (now - worthy) + CARD_BEHIND_S * 1000);
  // Card clock versus that same predicate. github_latest_ct still stores raw ingest.
  const cardClock = githubCardAt || 0;
  const clockLag = !!(worthy && cardClock && (worthy - cardClock) > CARD_BEHIND_S * 1000);
  return boardLag || clockLag;
}
function unreadableRepos() {
  const fromFeed = SRCS.github.header && SRCS.github.header.repos_unreadable;
  const names = new Set(skipped);
  if (Array.isArray(fromFeed)) for (const r of fromFeed) if (typeof r === 'string' && r) names.add(r);
  return [...names].map(repoTag).sort((a, b) => a.localeCompare(b));
}
const BOARD_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
})();

function boardSha(env = process.env) {
  const raw = String(env.RAILWAY_GIT_COMMIT_SHA || env.BIFROST_GIT_SHA || '').trim();
  return /^[0-9a-f]{7,64}$/i.test(raw) ? raw.toLowerCase() : '';
}

function healthBody() {   // public: counts, times, ages (s), version, sha, and wake states; no urls or keys. Unreadable repos are listed.
  const now = Date.now();
  const at = collector.repos.map(r => repoSeen.get(r)?.last_collected).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b));
  const cardAge = ageS(cardsAt), dataAge = ageS(githubDataAt);
  const passAt = collectorPassAt();
  const warming = collectorWatched() && !passAt;
  const quiet = feedQuiet(now);
  const behind = !warming && cardsBehindData(now);
  const stalled = feedStalled(now);
  // feed_quiet (event file or quiet beat, whichever the reader accepted) and cards lagging open-card data are the gates.
  // data_age, card_age, and box_age are reported and do not change ok.
  const ok = !quiet && !behind;
  const staleStatus = Number(SRCS.github.header && SRCS.github.header.stale_status) || 0;
  const unread = unreadableRepos();
  const body = { ok, version: BOARD_VERSION, sha: boardSha(), mode: PUBLIC ? 'public' : 'gated', collector: collector.pid ? 'running' : 'stopped', repos: collector.repos.length, repos_unreadable: unread.length, unreadable_repos: unread,
    oldest_collected: at.length === collector.repos.length ? at[0] || null : null, newest_collected: at.at(-1) || null,
    feed_quiet: quiet, box_age: ageS(SRCS.box.at), box_informational: true, collector_age: ageS(passAt), card_age: cardAge, data_age: dataAge,
    card_stale_s: CARD_STALE_S, data_stale_s: DATA_STALE_S, board: boardWord(),
    cards_behind: behind, stale_status: staleStatus,
    last_tick: passAt ? new Date(passAt).toISOString() : null, stalled,
    history_ready: historyState.ready, history_redis: historyState.redis, history_cards: historyState.cards,
    origin: ORIGIN || null, wakes: wakeHealth(), wakes_at: wakeHealthAt(), wake_stats: publicStats(wakeState, now, wakeConfig(process.env).statMs), fleet_mode: { mode: fleetMode.mode, route: fleetMode.route, by: fleetMode.by, at: fleetMode.at }, seats: FLEET.publicSeats, nudged_lines: nudges.filter(n => n.kind === 'line' && !n.closed_at).length, routing: ROUTING.ok ? 'ok' : 'fail', governor_changes: governorChanges, wave_seed: WAVE_SEED_INFO, pulsar_approver: pulsarApprover() };
  if (SEAT_IDS.includes('arch1')) {
    body.arch1_launch = arch1Launch.health();
    body.arch1_inbox = arch1InboxDepth();
  }
  if (warming) body.status = 'warming';
  return body;
}
let feedEventHash = '';
let feedRead = null;
function applyCollectorHeader(hdr) {
  const S = SRCS.github;
  seq++; S.seq++; S.at = Date.now(); S.header = hdr;
  const at = typeof hdr.generated_at === 'string' ? hdr.generated_at : new Date().toISOString();
  for (const full of collector.repos) {
    const prev = repoSeen.get(full);
    repoSeen.set(full, { last_collected: at, newest_event: prev ? prev.newest_event : null });
  }
  recomputeGithubDataAt();
  const packetHeld = bfCards.some(c => c && (c.born === 'packet' || String(c.key || '').toLowerCase().startsWith('packet:')));
  if (packetHeld && !(S.header && S.header.board)) publishBoard();
  header = mergedHeader();
  fullDirty = true;
}
function applyFeedRead(msg) {
  if (!msg || !msg.ok) {
    if (msg && msg.error === 'invalid' && msg.sig) collector.sig = msg.sig;
    return;
  }
  collector.sig = msg.sig; collector.lastWrite = msg.mtimeMs;   // quiet file: age is the file's age, including across a redeploy
  collector.watchKilled = false;
  feedEventHash = msg.eventHash;
  if (evs.has('health:feed-loop')) { evs.delete('health:feed-loop'); fullDirty = true; }
  if (msg.same) { applyCollectorHeader(msg.header); return; }
  if (!validFeed(msg.feed)) return;
  repoTimes(msg.feed);
  ingestSrc('github', msg.feed.events, headerOf(msg.feed));
  routeSoon();
}
function readBeatClock() {
  // A quiet pass rewrites this clock file, not the event document.
  // The board stays on the event document. A file over 2 MiB still moves the clock and is not parsed.
  let st;
  try { st = fs.statSync(GH_BEAT); } catch { return; }
  if (!(st.size > 0)) return;
  if (st.mtimeMs > (collector.lastWrite || 0)) collector.lastWrite = st.mtimeMs;
  if (st.size > 2 * 1024 * 1024) return;
  const sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
  if (sig === collector.beatSig) return;
  let hdr;
  try { hdr = JSON.parse(fs.readFileSync(GH_BEAT, 'utf8')); } catch { return; }
  if (!hdr || typeof hdr !== 'object' || Array.isArray(hdr)) return;
  delete hdr.events;
  const prev = SRCS.github.header;
  if (!hdr.board && prev && prev.board) hdr.board = prev.board;
  collector.beatSig = sig;
  collector.watchKilled = false;
  applyCollectorHeader(hdr);
}
function readCollectorFeed() {   // every 2 s: ingest the collector's file when it changed. The parse runs off the request thread.
  readBeatClock();   // the beat moves the watchdog clock every pass, even while a big feed parse is in flight
  let st;
  try { st = fs.statSync(GH_FEED); }
  catch { return Promise.resolve(); }
  const sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
  if (sig === collector.sig) return Promise.resolve();
  if (feedRead) { feedRead.again = true; return feedRead.promise; }
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  feedRead = { again: false, promise };
  const w = new Worker(new URL('./feed-read-worker.mjs', import.meta.url), { workerData: { file: GH_FEED, prevHash: feedEventHash } });
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    w.terminate().catch(() => {});
    const again = feedRead && feedRead.again;
    feedRead = null;
    resolve();
    if (again) readCollectorFeed();
  };
  w.once('message', (msg) => { try { applyFeedRead(msg); } finally { finish(); } });
  w.once('error', () => finish());
  return promise;
}
// ---- Server inbox routing: after each collector pass, feed/inbox_pass.py (same rules as the box pusher:
// routing/inbox-roles.json) routes events not seen before into seat inboxes, then postSeatLines stores them and fires
// the SEAT_WEBHOOKS wake. State (seen / sent ids, spool) lives on the volume under $MESH_DATA_DIR/route, so an event is
// routed once across restarts. The first pass marks history seen and delivers only events inside the seed grace.
// Older history is never delivered. A line that was
// stored but not yet marked sent (crash in between) is re-posted and dropped by postSeatLines' per-seat id check.
// The python child gets no token or secret. SERVER_ROUTING=off turns this off.
const ROUTE_DIR = path.join(DATA_DIR, 'route');
const route = { busy: false, again: false, passes: 0, lines: 0, last: null };
const routeKids = new Set();
process.on('exit', () => { for (const k of routeKids) { try { k.kill('SIGTERM'); } catch { /* already gone */ } } });
function routeScript() {
  for (const f of [path.join(COLLECTOR_DIR, 'inbox_pass.py'), path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'feed', 'inbox_pass.py')])
    if (fs.existsSync(f)) return f;
  return '';
}
function routePy(script, args) {
  const env = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: path.join(DATA_DIR, 'home'), LANG: 'C.UTF-8',
    TZ: process.env.TZ || 'America/Chicago', MESH_RUN: ROUTE_DIR, FEED: GH_FEED, LIVE_INBOX: path.join(ROUTE_DIR, 'spool'),
    INBOX_STATE: path.join(ROUTE_DIR, 'inbox-state.json'), INBOX_CACHE: path.join(ROUTE_DIR, 'inbox-events.json'),
    LIVE_ACTIVITY: path.join(STATE_DIR, 'activity.jsonl'), LIVE_BOARD: 'off', PYTHONDONTWRITEBYTECODE: '1' };
  for (const k of ['SEAT_BOTS', 'SEAT_WATCHERS', 'LIVE_NODE_MAP']) if (process.env[k]) env[k] = process.env[k];   // routing config only, no secrets
  return new Promise(resolve => {
    let out = '', err = '';
    const c = spawn('python3', ['-B', script, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    routeKids.add(c);
    const finish = (code, errText) => { routeKids.delete(c); resolve({ code, out: out.trim(), err: errText }); };
    c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { err += d; });
    c.on('error', e => finish(-1, String(e.code)));
    c.on('close', code => finish(code, err.trim().split('\n').pop() || ''));
  });
}
async function routeOnce(script) {
  fs.mkdirSync(path.join(DATA_DIR, 'home'), { recursive: true }); fs.mkdirSync(ROUTE_DIR, { recursive: true });
  const p = await routePy(script, ['pass']);
  if (p.code !== 0) { console.log('route: pass failed (' + p.code + ') ' + redactRepos(p.err).slice(0, 120)); return; }
  const out = path.join(ROUTE_DIR, 'unsent.json');
  for (let round = 0; round < 50; round++) {   // unsent hands out 500 lines at a time
    const u = await routePy(script, ['unsent', out]);
    if (u.code !== 0) { console.log('route: unsent failed (' + u.code + ')'); return; }
    if (!(Number(u.out) > 0)) break;
    let parsed; try { parsed = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { return; }
    const r = postSeatLines(parsed, null);   // stores, dedupes by id per seat, wakes; bad lines are logged and dropped
    if (r.status !== 200 && r.status !== 400) return;
    route.lines += r.added || 0;
    const s = await routePy(script, ['sent', out]);
    if (s.code !== 0) { console.log('route: sent failed (' + s.code + ')'); return; }
    if (Number(u.out) < 500) break;
  }
  ackGreenCi();
  route.passes++; route.last = new Date().toISOString();
  console.log(`route: pass ${p.out}`);
}
async function routePass() {
  if (route.busy) { route.again = true; return; }
  const script = routeScript();
  if (!script) { console.log('route: inbox_pass.py missing; off'); return; }
  route.busy = true;
  try { do { route.again = false; await routeOnce(script); } while (route.again); }
  catch (e) { console.log('route: ' + redactRepos(String(e.message)).slice(0, 80)); }
  finally { route.busy = false; }
}
function ackGreenCi() {
  const events = githubEvents();
  for (const seat of Object.keys(seatInbox)) {
    const lines = seatInbox[seat];
    for (const id of idsToAck(lines, events)) ackLines(seat, id);
    for (const id of idsToAckOnClose(lines, events)) ackLines(seat, id);
  }
}
function routeSoon() { if (process.env.SERVER_ROUTING !== 'off') routePass(); }
function jiraScript() {
  const beside = path.join(COLLECTOR_DIR, 'jira_source.py');
  if (fs.existsSync(beside)) return beside;
  const feed = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'feed', 'jira_source.py');
  return fs.existsSync(feed) ? feed : '';
}
function jiraAllowlist() {
  const raw = process.env.JIRA_PROJECTS;
  if (raw == null || !String(raw).trim()) return null;
  const skip = new Set(String(process.env.JIRA_EXCLUDE || '').split(/[\s,]+/).map(s => s.trim().toUpperCase()).filter(Boolean));
  const set = new Set();
  for (const part of String(raw).split(/[\s,]+/)) {
    const key = part.trim().toUpperCase();
    if (!key || skip.has(key) || !/^[A-Z][A-Z0-9]{1,9}$/.test(key)) continue;
    set.add(key);
  }
  return set;
}
function jiraOn() {
  const list = jiraAllowlist();
  return process.env.JIRA_SOURCE !== 'off' && !!process.env.JIRA_SITE && !!process.env.JIRA_EMAIL && !!process.env.JIRA_API_TOKEN && !!list && list.size > 0;
}
function jiraKeyProject(key) {
  const m = /^([A-Z][A-Z0-9]{1,9})-\d+$/.exec(String(key || '').toUpperCase());
  return m ? m[1] : '';
}
function jiraAllowed(e) {
  const fromKey = jiraKeyProject(e.key);
  if (!fromKey) return false;
  const skip = new Set(String(process.env.JIRA_EXCLUDE || '').split(/[\s,]+/).map(s => s.trim().toUpperCase()).filter(Boolean));
  if (skip.has(fromKey)) return false;
  if (e.project != null && String(e.project).toUpperCase() !== fromKey) return false;
  const list = jiraAllowlist();
  if (list && !list.has(fromKey)) return false;
  return true;
}
const WORK_KEYS = new Set(['id', 'source', 't', 'kind', 'key', 'title', 'url', 'state', 'status', 'project', 'actor']);
const WORK_KINDS = new Set(['opened', 'updated', 'closed', 'reopened']);
function validWork(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  for (const k of Object.keys(e)) if (!WORK_KEYS.has(k)) return null;
  if (typeof e.id !== 'string' || !/^[A-Za-z0-9:._#+/-]{1,200}$/.test(e.id)) return null;
  if (typeof e.source !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(e.source)) return null;
  if (typeof e.t !== 'string' || !Number.isFinite(Date.parse(e.t))) return null;
  if (!WORK_KINDS.has(e.kind)) return null;
  if (typeof e.key !== 'string' || e.key.length < 1 || e.key.length > 80 || e.key.includes('@')) return null;
  if (e.source === 'jira' && !jiraAllowed(e)) return null;
  const out = { id: e.id, source: e.source, t: e.t, kind: e.kind, key: e.source === 'jira' ? e.key.toUpperCase() : e.key };
  if (e.title != null) {
    if (typeof e.title !== 'string' || e.title.length > 200 || e.title.includes('@')) return null;
    out.title = e.title;
  }
  if (e.url != null) {
    if (typeof e.url !== 'string' || e.url.length > 300 || !/^https:\/\/\S+$/.test(e.url)) return null;
    out.url = e.url;
  }
  if (e.state != null) {
    if (e.state !== 'open' && e.state !== 'closed') return null;
    out.state = e.state;
  }
  if (e.status != null) {
    if (typeof e.status !== 'string' || e.status.length > 80 || e.status.includes('@')) return null;
    out.status = e.status;
  }
  if (e.source === 'jira') out.project = jiraKeyProject(e.key);
  else if (e.project != null) {
    if (typeof e.project !== 'string' || e.project.length > 80 || e.project.includes('@')) return null;
    out.project = e.project;
  }
  if (e.actor != null) {
    if (typeof e.actor !== 'string' || e.actor.length > 80 || e.actor.includes('@')) return null;
    out.actor = e.actor;
  }
  return out;
}
function loadFeedEvents() {
  try {
    const f = JSON.parse(fs.readFileSync(JIRA_FEED, 'utf8'));
    if (!f || !Array.isArray(f.events)) return [];
    return f.events.filter(e => e && typeof e === 'object' && typeof e.id === 'string');
  } catch { return []; }
}
function persistWork() {
  const disk = loadFeedEvents();
  const byId = new Map();
  for (const raw of disk) { const n = validWork(raw); if (n) byId.set(n.id, n); }
  for (const e of work.values()) byId.set(e.id, e);
  let events = [...byId.values()].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  if (events.length > WORK_MAX) events = events.slice(events.length - WORK_MAX);
  work.clear();
  for (const e of events) work.set(e.id, e);
  const payload = JSON.stringify({ source: 'jira', generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), events });
  fs.mkdirSync(path.dirname(JIRA_FEED), { recursive: true });
  const tmp = `${JIRA_FEED}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, payload);
  fs.renameSync(tmp, JIRA_FEED);
  try { const st = fs.statSync(JIRA_FEED); jira.sig = `${st.ino}:${st.size}:${st.mtimeMs}`; } catch {}
}
function acceptWork(list) {
  let accepted = 0, rejected = 0, changed = false;
  for (const e of list || []) {
    const n = validWork(e);
    if (!n) { rejected++; continue; }
    const prev = work.get(n.id);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(n)) changed = true;
    work.set(n.id, n);
    accepted++;
  }
  if (work.size > WORK_MAX) {
    const drop = [...work.values()].sort((a, b) => (a.t < b.t ? -1 : 1)).slice(0, work.size - WORK_MAX);
    for (const e of drop) work.delete(e.id);
    changed = true;
  }
  if (changed) {
    try { persistWork(); } catch { console.log('source: save failed'); }
    publishBoard();
  }
  return { accepted, rejected };
}
function readJiraFeed() {
  let st; try { st = fs.statSync(JIRA_FEED); } catch { return; }
  const sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
  if (sig === jira.sig) return;
  let f; try { f = JSON.parse(fs.readFileSync(JIRA_FEED, 'utf8')); } catch { return; }
  if (!f || !Array.isArray(f.events)) { jira.sig = sig; console.log('jira: feed file invalid; ignored'); return; }
  jira.lastWrite = Date.now();
  const source = typeof f.source === 'string' ? f.source : '';
  const events = f.events.map(e => (e && typeof e === 'object' && e.source == null && source ? { ...e, source } : e));
  const before = jira.sig;
  const r = acceptWork(events);
  if (jira.sig === before) jira.sig = sig;
  if (r.accepted || r.rejected) console.log(`jira: file ${r.accepted} accepted, ${r.rejected} rejected`);
}
function startJira() {
  if (jira.pid) return;
  if (!jiraOn()) {
    const any = process.env.JIRA_SITE || process.env.JIRA_EMAIL || process.env.JIRA_API_TOKEN || String(process.env.JIRA_PROJECTS || '').trim();
    if (any && process.env.JIRA_SOURCE !== 'off') console.log('jira: off (set JIRA_SITE, JIRA_EMAIL, JIRA_API_TOKEN, and JIRA_PROJECTS)');
    return;
  }
  const script = jiraScript();
  if (!script) { console.log('jira: code missing; off'); return; }
  fs.mkdirSync(path.dirname(JIRA_FEED), { recursive: true });
  fs.mkdirSync(path.join(DATA_DIR, 'home'), { recursive: true });
  const token = process.env.JIRA_API_TOKEN, email = process.env.JIRA_EMAIL;
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: path.join(DATA_DIR, 'home'), LANG: 'C.UTF-8',
    TZ: 'UTC', PYTHONDONTWRITEBYTECODE: '1', JIRA_SITE: process.env.JIRA_SITE, JIRA_PROJECTS: process.env.JIRA_PROJECTS || '',
    JIRA_EMAIL: email, JIRA_API_TOKEN: token,
  };
  if (process.env.JIRA_API_BASE) env.JIRA_API_BASE = process.env.JIRA_API_BASE;
  if (process.env.JIRA_EXCLUDE) env.JIRA_EXCLUDE = process.env.JIRA_EXCLUDE;
  if (process.env.JIRA_HOLD_STATUS) env.JIRA_HOLD_STATUS = process.env.JIRA_HOLD_STATUS;
  const redact = line => line.replaceAll(token, '[redacted]').replaceAll(email, '[redacted]').slice(0, 400);
  const child = spawn('python3', ['-B', '-u', script, 'pull', '--out', JIRA_FEED], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  jira.pid = child.pid;
  console.log(`jira: started pid ${child.pid}`);
  for (const st of [child.stdout, child.stderr]) {
    let buf = '';
    st.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { console.log('jira: ' + redact(buf.slice(0, i).replace(/^jira: /, ''))); buf = buf.slice(i + 1); } });
  }
  child.on('error', e => console.log('jira: spawn failed (' + e.code + ')'));
  child.on('exit', (code, sig) => {
    jira.pid = null; jira.restarts++;
    if (stopping || code === 0) return;
    const wait = Math.min(300, 15 * 2 ** Math.min(jira.restarts - 1, 4)) * 1000;
    console.log(`jira: exited ${code ?? sig}; restart in ${wait / 1000}s`);
    setTimeout(startJira, wait).unref();
  });
  process.on('exit', () => { try { child.kill('SIGTERM'); } catch {} });
}

const validEvent = e => e && typeof e === 'object' && !Array.isArray(e) &&
  typeof e.id === 'string' && typeof e.t_ct === 'string' && (e.kind == null || typeof e.kind === 'string');
function validDelta(d) {
  if (!d || typeof d !== 'object' || typeof d.base !== 'string') return false;
  if (!d.header || typeof d.header !== 'object' || Array.isArray(d.header) || 'events' in d.header) return false;
  if (d.header.generated_at != null && typeof d.header.generated_at !== 'string') return false;
  if (!Array.isArray(d.upsert) || !Array.isArray(d.remove) || d.upsert.length > 200000 || d.remove.length > 200000) return false;
  return d.remove.every(id => typeof id === 'string') && d.upsert.every(validEvent) && evs.size + d.upsert.length <= 400000;
}
function validFeed(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
  if (!Array.isArray(f.events) || f.events.length > 200000) return false;
  if (f.generated_at != null && typeof f.generated_at !== 'string') return false;
  if (f.event_count != null && typeof f.event_count !== 'number') return false;
  return f.events.every(validEvent);
}

// ---- activity (write-only from off-box seats; the box pusher pulls it with the ingest secret) ----
// One JSON line: {t_ct, kind, action, to?, agent?, tag?}. The seat comes from the key, never from the body.
const ACT_KINDS = { prompt: ['received', 'sent'], turn: ['start', 'end', 'tick', 'offline'], subagent: ['start', 'end', 'tick'],
  watcher: ['start', 'end', 'tick'], cloud_agent: ['launch', 'reply', 'finished', 'cancel'],
  agent: ['launch', 'reply', 'finish', 'cancel'] };
const ACT_FIELDS = new Set(['t_ct', 'kind', 'action', 'to', 'from', 'agent', 'tag', 'seat', 'room', 'pr', 'note']);   // seat: optional, must match the token; from: prompt sender (#281); room: optional short name; pr: optional https GitHub pull URL; note: prompt line only
const ACT_BANNED = /body|text|message/i;          // no free-text key, and no free text inside any value except note
const ACT_VALUE = /^[A-Za-z0-9 ._:@#+\/-]{1,80}$/;
const ACT_NOTE = /^[A-Za-z0-9 ._:@#+\/?',;!()\-]{1,240}$/;   // the one capped line a prompt may carry. Keys named body, text, or message stay refused.
const ACT_AGENT = /^[A-Za-z0-9][A-Za-z0-9_-]{2,40}$/;
const ACT_RATE = 60, ACT_RATE_MS = 60000, ACT_KEEP = 5000, ACT_MAX_BODY = 1024;
const ACT_EPOCH = crypto.randomBytes(6).toString('base64url');
const ACT_FILE = path.join(STATE_DIR, 'activity.jsonl');   // append-only on the volume. The memory window is the tail.
const activity = []; let actSeq = 0;
function loadActivity() {
  let rows = [];
  try {
    rows = fs.readFileSync(ACT_FILE, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {}
  for (const line of rows.slice(-ACT_KEEP)) {
    if (!line || typeof line !== 'object') continue;
    activity.push(line);
    if (typeof line.seq === 'number' && line.seq > actSeq) actSeq = line.seq;
  }
}
function rememberActivity(line) {
  activity.push(line);
  if (activity.length > ACT_KEEP) activity.splice(0, activity.length - ACT_KEEP);
  try {
    fs.mkdirSync(path.dirname(ACT_FILE), { recursive: true });
    fs.appendFileSync(ACT_FILE, JSON.stringify(line) + '\n');
  } catch (e) { console.log('activity: append failed ' + ((e && e.code) || 'write')); }
}
// Server-recorded seat activity (hotfix): a delivered wake opens the seat's turn and an inbox ack closes it, so every
// seat shows working from wake until ack without needing its own GitHub App token. Same line shape as POST /activity.
// One t_ct form on the board: America/Chicago wall time with its offset (-05:00 / -06:00), never a bare Z.
function ctOffset(t) {
  const d = new Date(t); if (isNaN(d)) return t;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(d).map(p => [p.type, p.value]));
  const wall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const off = Math.round((wall - Math.floor(d / 1000) * 1000) / 60000), a = Math.abs(off);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${off < 0 ? '-' : '+'}${String(a / 60 | 0).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}
// Seat activity becomes a live board event (seat to seat traffic), not just a fleet flag (hotfix: board was GitHub-only).
function promptSender(line) {
  const raw = String(line.from || '').trim();
  const name = ownerName();
  if (name && (!raw || raw.toLowerCase() === 'owner' || raw.toLowerCase() === name.toLowerCase())) return name;   // --from owner is the generic alias
  return raw;
}
function ownerPromptStats(now = Date.now()) {
  const owner = ownerName().toLowerCase();
  const rows = [];
  if (owner) {
    for (const line of activity) {
      if (!line || line.kind !== 'prompt') continue;
      const fr = String(line.from || '').trim().toLowerCase();
      if (fr !== owner && fr !== 'owner' && fr !== '') continue;
      const t = Date.parse(line.t_ct || '');
      if (!Number.isFinite(t) || now - t > 86400000 || t > now + 300000) continue;
      rows.push(line);
    }
  }
  rows.sort((a, b) => Date.parse(a.t_ct || '') - Date.parse(b.t_ct || ''));
  let bytes = 0;
  for (const line of rows) bytes += archivedLineBytes('activity', line);
  return { owner_prompts_24h: rows.length, owner_prompts_24h_ids: rows.map(l => l.id), owner_prompts_24h_bytes: bytes };
}
function activityEvent(line, opts) {
  const prompt = line.kind === 'prompt';
  const from = prompt ? promptSender(line) : line.seat;
  const to = prompt ? (line.to || line.seat) : (line.to || (line.agent ? 'cloud' : 'Bifrost'));
  const note = prompt && typeof line.note === 'string' ? line.note : '';
  const extra = prompt ? '' : (line.tag ? ' · ' + line.tag : '');
  const label = prompt ? `${from} → ${to}${note ? ': ' + note : ''}` : `${line.seat} ${line.kind} ${line.action}${extra}`;
  const ref = mentionedCard([line.tag, line.note, line.pr].filter(part => typeof part === 'string').join('\n'));
  const ev = { id: `act:${line.id}`, t_ct: ctOffset(line.t_ct), from, to, kind: `seat_${line.kind}`, direction: 'internal',
    label, src_file: 'activity', repo: ref ? ref.repo : null };
  if (ref) ev.number = ref.number;
  if (note) ev.note = note;
  if (prompt && line.room) ev.room = line.room;
  if (opts && opts.moves === false) ev.moves = false;
  upsert(ev);
  // /history reads the events archive: every seat activity line (prompt, turn, ack, cloud) lands there as the
  // same seat_<kind> event the feed draws, so live history and the spectrum show it. Replay on boot skips it.
  if (!(opts && opts.replay)) appendArchive('events', ev);
}
function serverActivity(seat, kind, action, tag, opts) {
  if (!seat) return;
  actSeq++;
  const line = { id: `${ACT_EPOCH}.${actSeq}`, seq: actSeq, seat, t_ct: ctOffset(new Date().toISOString()), kind, action, tag, by: 'server' };
  rememberActivity(line); appendArchive('activity', line); activityEvent(line, opts);
  observeTurn(seat, kind, action);
  seq++; header = mergedHeader(); fullDirty = true;
}
loadActivity();
for (const l of activity.slice(-500)) if (Date.now() - Date.parse(l.t_ct || '') < 86400000) activityEvent(l, { replay: true });
loadPersistedWakes();
activityReady = true;
function legacyWake409(row) {
  return !!row && (row.outcome == null || row.outcome === '') && row.error === 'http_409';
}
// Last row that is not a noop skip. A legacy http_409 (no outcome) is ambiguous, so a trailing one falls back to the earlier row. All-legacy-409 stays fail. The file is not rewritten.
function keptWakeBySeat(rows) {
  const kept = new Map();
  const prior = new Map();
  for (const row of rows) {
    if (!row || !row.seat || row.outcome === 'skipped') continue;
    const seat = String(row.seat);
    if (legacyWake409(row)) {
      kept.set(seat, prior.has(seat) ? prior.get(seat) : row);
      continue;
    }
    prior.set(seat, row);
    kept.set(seat, row);
  }
  return kept;
}
function loadPersistedWakes() {   // last non-skipped wake per seat survives a restart (wakes.jsonl is append-only)
  const rows = readWakeRows(STATE_DIR);
  for (const [seat, row] of keptWakeBySeat(rows)) {
    let st = wakeQ.get(seat);
    if (!st) { st = { lastSent: 0, pending: [], timer: null, inflight: false, status: null }; wakeQ.set(seat, st); }
    st.status = { ok: !!row.ok, attempts: Number(row.attempts) || 0, at: typeof row.t_ct === 'string' ? row.t_ct : new Date().toISOString() };
    if (row.outcome === 'delivered' || row.outcome === 'failed') st.status.outcome = row.outcome;
    if (row.error) st.status.error = String(row.error).slice(0, 40);
    if (row.detail) st.status.detail = String(row.detail).slice(0, 160);
    const t = Date.parse(row.t_ct || '');
    if (Number.isFinite(t)) st.lastSent = t;
    if (row.ok && (row.outcome == null || row.outcome === 'delivered') && typeof row.t_ct === 'string' && !wakeOkAt[seat]) wakeOkAt[seat] = row.t_ct;
  }
  let skipRows = [];
  try {
    skipRows = fs.readFileSync(path.join(STATE_DIR, 'wake-skips.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { /* no skip file yet */ }
  restoreWakeBook(wakeState, rows.filter(row => row && row.outcome !== 'skipped'), skipRows, Date.now(), wakeConfig(process.env).statMs);
  loadWakeBreaker();
  loadDynamicWaves();
}
header = mergedHeader(); fullDirty = true;
function clearSeatWork(f, seat) {
  if (!f || !seat) return;
  if (f.working) delete f.working[seat];
  const row = f.seats && f.seats[seat];
  if (!row) return;
  const src = { ...row, working: false };
  delete src.working_via;
  delete src.working_on;
  f.seats[seat] = src;
}
function turnHeld(open, seat, now) {
  for (const [key, t] of open) {
    if (key.split(':')[0] !== seat) continue;
    const kind = key.split(':')[1];
    if (now - t <= (kind === 'turn' ? TURN_OPEN_MS : 60 * 60 * 1000)) return true;
  }
  return false;
}
function markTime(row) {
  return tsOf(row && (row.since_ct || row.t_ct));
}
// An end drops a mark at or before that end. A newer mark stays only while it is
// inside TURN_OPEN_MS. A cloud via stays through this pass. applyCloudOwners
// then drops every cloud via on a seat. The agent stays on its own id. A mark
// with no time stays.
// endAt 0 is an open turn past the window, not an end.
function spareTurnMark(row, endAt, now = Date.now()) {
  if (row && row.via === 'cloud') return true;
  if (row && row.via === 'prompt') { const at = markTime(row); return !!at && now - at <= PROMPT_WORK_MS; }
  if (!endAt || !row) return false;
  const at = markTime(row);
  if (!at) return true;
  if (!(at > endAt)) return false;
  return now - at <= TURN_OPEN_MS;
}
function spareEndedSeat(seat, row, endAt, now = Date.now()) {
  if (spareTurnMark(row, endAt, now)) return true;
  if (!endAt) return false;
  const gh = ghWork.get(seat);
  return !!(gh && gh.at > endAt && now - gh.at <= TURN_OPEN_MS);
}
function applyTurnRelease(fleet, now = Date.now()) {
  if (!fleet || !turnRelease.size) return fleet;
  const f = { ...fleet, seats: { ...(fleet.seats || {}) }, working: { ...(fleet.working || {}) } };
  for (const [seat, endAt] of turnRelease) {
    if (spareEndedSeat(seat, f.working[seat], endAt, now)) continue;
    clearSeatWork(f, seat);
  }
  return f;
}
function applyStoredActivity(fleet, now) {
  if (!activityReady || !activity.length) { turnRelease = new Map(); return fleet; }
  const f = fleet || { as_of: iso(now), window_min: WINDOW_MIN, seats: {}, working: {}, active: 0, total: 0 };
  const win = (f.window_min || WINDOW_MIN) * 60000;
  const open = new Map();
  const ended = new Map();
  const newest = new Map();
  const prompted = new Map();
  for (const line of activity) {
    if (!line || typeof line.seat !== 'string') continue;
    if (line.by === 'server' && line.tag === 'wake') continue;   // a delivered wake is not presence
    if (line.kind === 'turn' && line.action === 'offline') continue;   // an explicit offline mark is not presence
    if (line.kind === 'turn' && cloudTurnId(line.tag)) continue;   // bc-… track is the agent, not the seat
    const seat = line.seat.toLowerCase();
    if (!SEAT_IDS.includes(seat)) continue;
    const t = Date.parse(line.t_ct);
    if (!Number.isFinite(t) || t > now + 300000) continue;
    newest.set(seat, Math.max(newest.get(seat) || 0, t));
    const ident = String(line.agent || (line.kind === 'turn' ? '-' : line.tag) || '-').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || '-';
    const key = seat + ':' + line.kind + ':' + ident;
    if (line.kind === 'prompt' && (line.action === 'sent' || line.action === 'received')) {
      if (now - t <= PROMPT_WORK_MS) prompted.set(seat, Math.max(prompted.get(seat) || 0, t));
    }
    if (line.kind === 'turn' || line.kind === 'subagent' || line.kind === 'watcher') {
      if (line.action === 'end') {
        if (t >= (open.get(key) || 0)) open.delete(key);
        if (line.kind === 'turn') ended.set(seat, Math.max(ended.get(seat) || 0, t));
      } else if (line.action === 'tick') {
        if (open.has(key)) open.set(key, Math.max(open.get(key), t));   // a tick does not reopen a turn an end already closed
      } else open.set(key, Math.max(open.get(key) || 0, t));
    }
  }
  f.seats = { ...(f.seats || {}) };
  f.working = { ...(f.working || {}) };
  for (const [seat, t] of newest) {
    const prev = tsOf(f.seats[seat]?.last_ct);
    const last = Math.max(prev, t);
    const src = f.seats[seat] || {};
    f.seats[seat] = { ...src, active: !!last && now - last <= win, last_ct: iso(last), via: t > prev ? 'activity' : (src.via ?? null), working: !!src.working };
  }
  const fresh = new Set();
  for (const [key, t] of open) {
    const kind = key.split(':')[1];
    if (now - t > (kind === 'turn' ? TURN_OPEN_MS : 60 * 60 * 1000)) continue;   // a missed ack can't pin a seat as working
    const seat = key.split(':')[0];
    fresh.add(seat);
    if (!f.working[seat]) f.working[seat] = { via: kind || 'activity', since_ct: iso(t) };
    const src = f.seats[seat] || { active: false, last_ct: iso(t), via: 'activity' };
    f.seats[seat] = { ...src, working: true, working_via: src.working_via || 'activity' };
  }
  // A via:turn mark with no open seat turn is a cloud-tagged turn filed under the seat.
  // The collector still counts that tag. It does not keep the chip, and it does not move to another seat.
  for (const seat of Object.keys(f.working)) {
    const row = f.working[seat];
    if (!row || row.via !== 'turn' || fresh.has(seat)) continue;
    delete f.working[seat];
    const src = f.seats[seat];
    if (!src || (src.working_via !== 'turn' && src.working_via !== 'activity')) continue;
    const next = { ...src, working: false };
    delete next.working_via;
    f.seats[seat] = next;
  }
  // An ended turn clears a mark at or before that end, including after TURN_OPEN_MS.
  // A newer mark stays only while it is fresh. A cloud via is cleared later, on the agent's own id.
  // GitHub re-applies after this and expires on the same clock.
  // An open turn older than the window clears the seat. A newer open subagent or watcher keeps it.
  const release = new Map();
  for (const [seat, t] of ended) {
    if (turnHeld(open, seat, now)) continue;
    release.set(seat, t);
  }
  for (const [key, t] of open) {
    if (key.split(':')[1] !== 'turn' || now - t <= TURN_OPEN_MS) continue;
    const seat = key.split(':')[0];
    if (fresh.has(seat) || turnHeld(open, seat, now)) continue;
    if (!release.has(seat)) release.set(seat, 0);
  }
  for (const [seat, endAt] of release) {
    if (spareTurnMark(f.working[seat], endAt, now)) continue;
    clearSeatWork(f, seat);
  }
  turnRelease = release;
  for (const seat of Object.keys(f.working)) {
    const row = f.working[seat];
    if (!row || row.via !== 'prompt') continue;
    const t = prompted.get(seat) || 0;
    if (t && now - t <= PROMPT_WORK_MS) continue;
    delete f.working[seat];
    if (f.seats[seat] && f.seats[seat].working_via === 'prompt') {
      const src = { ...f.seats[seat], working: false };
      delete src.working_via;
      f.seats[seat] = src;
    }
  }
  for (const [seat, t] of prompted) {
    if (now - t > PROMPT_WORK_MS) continue;
    f.working[seat] = { via: 'prompt', since_ct: iso(t) };
    const src = f.seats[seat] || { active: true, last_ct: iso(t), via: 'activity', working: false };
    f.seats[seat] = { ...src, working: true, working_via: 'prompt' };
  }
  const liveTurns = openCloudTurns(activity, now);
  const liveIds = liveTurns.map(row => row.bcId);
  const endedTurns = [];
  for (const line of activity) {
    if (!line || line.kind !== 'turn' || line.action !== 'end') continue;
    const id = cloudTurnId(line.tag);
    if (id) endedTurns.push(id);
  }
  const prevOpen = Array.isArray(f.cloud && f.cloud.open_agents) ? f.cloud.open_agents.map(String) : [];
  if (liveIds.length || endedTurns.length || prevOpen.length) {
    const aliases = (id, ids) => ids.some(other => cloudIdsAlias(id, other));
    const openIds = [...new Set([
      ...prevOpen.filter(id => !aliases(id, endedTurns) || aliases(id, liveIds)),
      ...liveIds,
    ])].filter(Boolean).sort();
    f.cloud = { ...(f.cloud || {}), active: openIds.length > 0, open_agents: openIds, working: openIds.length > 0 };
  }
  f.active = Object.values(f.seats).filter(v => v.active).length;
  return f;
}
function refreshWorking(now = Date.now()) {
  if (!header || !header.fleet) return;
  const before = JSON.stringify(header.fleet.working || {});
  let fleet = applyStoredActivity(header.fleet, now);
  if (fleet) fleet = clearClosedWork(fleet);
  const cleared = applyCloudOwners(fleet, header.cloud_agents || [], now);
  if (cleared) fleet = cleared;
  if (fleet) fleet = bindSeatWorkToCards(fleet);
  if (fleet) header.fleet = stampClockTree(fleet);
  if (JSON.stringify((header.fleet && header.fleet.working) || {}) !== before) { seq++; fullDirty = true; }
}
const actHits = new Map();   // seat -> [timestamps]
function runningCloudId(match) {
  let id = '';
  for (const line of activity) {
    if (!line || (line.kind !== 'cloud_agent' && line.kind !== 'agent')) continue;
    if (!match(line)) continue;
    const agent = typeof line.agent === 'string' ? line.agent : '';
    if (!ACT_AGENT.test(agent)) continue;
    const action = String(line.action || '');
    if (action === 'launch' || action === 'reply') id = agent;
    else if ((action === 'finished' || action === 'finish' || action === 'cancel') && id === agent) id = '';
  }
  if (!id) return '';
  const row = cloudAgentBoard().find(item => item && cloudIdsAlias(item.bcId, id));
  if (!row || row.state !== 'running') return '';
  return row.bcId;
}
function runningCloudForHead(tag) {
  if (!/^[0-9a-f]{40}$/.test(String(tag || ''))) return '';
  return runningCloudId(line => line.tag === tag);
}
function runningCloudForPr(pr) {
  const want = String(pr || '').trim();
  if (!want) return '';
  return runningCloudId(line => String(line.pr || '') === want);
}
// A finished cloud line stays here. It is not copied onto the inbox as run_end.
function foldCloudHead(d) {
  if (!d || (d.kind !== 'cloud_agent' && d.kind !== 'agent')) return { line: d, skip: false };
  const byTag = /^[0-9a-f]{40}$/.test(d.tag || '') ? runningCloudForHead(d.tag) : '';
  const byPr = d.pr ? runningCloudForPr(d.pr) : '';
  const running = byTag || byPr;
  if (!byTag && !byPr) return { line: d, skip: false };
  if (!running || running === d.agent) return { line: d, skip: false };
  if (d.action === 'launch') return { line: { ...d, agent: running, action: 'reply' }, skip: false };
  if (d.action === 'finished' || d.action === 'finish' || d.action === 'cancel') return { line: d, skip: true };
  return { line: d, skip: false };
}
function validActivity(d, now = Date.now()) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return 'not an object';
  for (const k of Object.keys(d)) {
    if (ACT_BANNED.test(k)) return 'free-text fields are not accepted';
    if (!ACT_FIELDS.has(k)) return 'unknown field';
  }
  for (const k of Object.keys(d)) {
    if (k === 'pr' || k === 'note') continue;
    const v = d[k];
    if (typeof v !== 'string' || !ACT_VALUE.test(v)) return 'fields must be short plain strings (<= 80 chars)';
    if (ACT_BANNED.test(v)) return 'free text is not accepted';
  }
  if (!ACT_KINDS[d.kind]) return 'bad kind';
  if (!ACT_KINDS[d.kind].includes(d.action)) return 'bad action for kind';
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,6})?)?([+-]\d\d:\d\d|Z)$/.test(d.t_ct || '')) return 'bad t_ct';
  const t = Date.parse(d.t_ct);
  if (isNaN(t) || t > now + 5 * 60000 || t < now - 24 * 3600000) return 't_ct out of range';
  if ((d.kind === 'cloud_agent' || d.kind === 'agent') && !ACT_AGENT.test(d.agent || '')) return 'agent id required';
  if (d.agent != null && !ACT_AGENT.test(d.agent)) return 'bad agent id';
  if (d.tag != null && d.tag.length > 40) return 'tag too long';
  if (d.room != null && (d.kind !== 'prompt' || d.room.length > 40)) return 'room is only for prompt (<= 40 chars)';
  if (d.to != null && d.to.length > 40) return 'to too long';
  if (d.from != null && (d.kind !== 'prompt' || d.from.length > 40)) return 'from is only for prompt (<= 40 chars)';
  if (d.note != null) {
    if (d.kind !== 'prompt') return 'note is only for prompt (<= 240 chars)';
    if (typeof d.note !== 'string' || !ACT_NOTE.test(d.note)) return 'note must be a short plain line (<= 240 chars)';
  }
  if (d.pr != null) {
    if (d.kind !== 'cloud_agent') return 'pr is only for a cloud agent';
    if (!safePrUrl(d.pr)) return 'bad pr';
  }
  return null;
}
function actRateOk(seat, now = Date.now()) {
  const arr = (actHits.get(seat) || []).filter(t => now - t < ACT_RATE_MS);
  if (arr.length >= ACT_RATE) { actHits.set(seat, arr); return false; }
  arr.push(now); actHits.set(seat, arr); return true;
}
const actFails = new Map();  // ip -> [timestamps] (bad activity keys)
function activitySeatOfKey(tok) {   // every seat but builder posts with its own SEAT_KEYS entry, only as itself
  const h = sha256hex(tok);
  if (FEED_READ_KEY && safeEq(h, FEED_READ_KEY)) return '';
  for (const id of SEAT_IDS) {
    if (id === 'builder') continue;
    if (seatKeyMatch(h, SEAT_KEY_HASH[id])) return displaySeat(id) || id;
  }
  return '';
}
function activitySeatOk(claimed, stored) {
  const raw = String(claimed).trim();
  if (raw.toLowerCase() === stored.toLowerCase()) return true;
  const id = canonSeatToken(raw);
  return !!id && (displaySeat(id) || id).toLowerCase() === stored.toLowerCase();
}

// ---- crypto helpers ----
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b)); // fixed-length digests => constant time
const sign = v => crypto.createHmac('sha256', SESSION_SECRET).update('mesh-session:' + v).digest('base64url');

function makeSession() { const exp = String(Date.now() + SESSION_TTL_MS); return exp + '.' + sign(exp); }
function validSession(req) {
  if (PUBLIC) return true;   // public mode: no login, the page and feed are open
  const m = /(?:^|;\s*)mesh_session=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const [exp, sig] = m[1].split('.');
  if (!exp || !sig || !/^\d+$/.test(exp)) return false;
  return safeEq(sig, sign(exp)) && Number(exp) > Date.now();
}

// ---- rate limit (failed logins per client IP) ----
const fails = new Map(); // ip -> [timestamps]
// Railway's edge overwrites X-Real-IP (and X-Forwarded-For) on every public request, so a
// client-sent copy never reaches us. Prefer X-Real-IP; else the RIGHTMOST XFF hop (the one the
// nearest proxy appended); else the socket peer. Never the leftmost (client-controllable) hop.
function clientIp(req) {
  const real = String(req.headers['x-real-ip'] || '').trim();
  if (net.isIP(real)) return real;
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string') {
    const hops = xff.split(',').map(h => h.trim()).filter(Boolean);
    const last = hops[hops.length - 1];
    if (last && net.isIP(last)) return last;
  }
  return req.socket.remoteAddress || 'unknown';
}
function recentFails(ip) {
  const now = Date.now(), arr = (fails.get(ip) || []).filter(t => now - t < RL_WINDOW_MS);
  if (arr.length) fails.set(ip, arr); else fails.delete(ip);
  return arr;
}
setInterval(() => { for (const ip of fails.keys()) recentFails(ip); }, 60000).unref();

// ---- responses ----
const BASE_HEADERS = {
  'X-Robots-Tag': 'noindex, nofollow',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
function send(req, res, status, type, body, extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(status, { ...BASE_HEADERS, [SHELL_HEADER]: SHELL_VERSION, 'Content-Type': type, 'Content-Length': buf.length, ...extra });
  res.end(req.method === 'HEAD' ? undefined : buf);
}
const json = (req, res, status, obj, extra) => send(req, res, status, 'application/json; charset=utf-8', JSON.stringify(obj), extra);

function loginPage(msg = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${SITE.name} · live mesh</title>
<link rel="icon" href="/favicon.png">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f17;color:#dde3ee;font:15px system-ui,sans-serif}
form{background:#141b27;padding:28px 30px;border-radius:12px;min-width:260px;box-shadow:0 8px 30px #0006}
h1{font-size:17px;margin:0 0 18px;font-weight:600;letter-spacing:.02em}input{width:100%;box-sizing:border-box;padding:10px;border-radius:7px;border:1px solid #2c3850;background:#0b0f17;color:#dde3ee;font-size:15px}
button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:7px;background:#6e8cff;color:#fff;font-size:15px;cursor:pointer}.e{color:#ff8f8f;font-size:13px;margin:10px 0 0}</style></head>
<body><form method="post" action="/login"><h1>${SITE.name} · live mesh</h1>
<input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required aria-label="Password">
<button type="submit">Enter</button>${msg ? `<p class="e">${msg}</p>` : ''}</form></body></html>`;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length']);
    if (len > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.resume(); return; }
    const chunks = []; let size = 0, done = false;
    req.on('data', c => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; reject(Object.assign(new Error('too large'), { code: 413 })); req.resume(); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', e => { if (!done) { done = true; reject(e); } });
  });
}

const cookie = (val, maxAgeS) => `${COOKIE}=${val}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAgeS}`;

// ---- routes ----
// Teleport reuses seatOf, restricted to SEAT_KEYS bearers (including both rotation forms).
// Earpiece clock state (latest + last 32 updates). #235: persisted to live/earpiece-clock.json so a restart or
// redeploy keeps the current track. live/clock.json is the timed-run clock snapshot and is never touched here.
const earpieceClock = createEarpieceClock();
const EARPIECE_STATE_FILE = 'earpiece-clock.json';
function saveEarpieceClock() {
  bfWrite(EARPIECE_STATE_FILE, JSON.stringify(earpieceClock.snapshot()));
}
// Boot restore: the saved file first; if it is missing or unreadable, the newest earpiece_clock row in the archive.
function loadEarpieceClock() {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(STATE_DIR, EARPIECE_STATE_FILE), 'utf8'));
    if (earpieceClock.restore(saved)) return 'file';
  } catch { /* no saved Earpiece state yet */ }
  try {
    const days = archiveDays();
    for (let i = days.length - 1; i >= 0; i--) {
      const rows = readArchive(days[i], 'events').lines.filter(e => e && e.kind === 'earpiece_clock' && typeof e.playing === 'boolean');
      if (!rows.length) continue;
      const strip = r => { const { kind, id, t_ct, from, to, src_file, label, ...x } = r; if (!x.updatedAt && t_ct) x.updatedAt = t_ct; return x; };
      if (earpieceClock.restore({ state: strip(rows[rows.length - 1]), ring: rows.slice(-32).map(strip) })) return 'archive';
      return null;
    }
  } catch (e) { console.log('earpiece: restore failed ' + ((e && e.code) || 'error')); }
  return null;
}
{
  const from = loadEarpieceClock();
  if (from) console.log('earpiece: restored current track from ' + from);
}

// Replay (#231): compact Earpiece history. Changes to track, section, transport, tempo, or accents land immediately.
// Steady mid-section beats are written at most once per EARPIECE_HISTORY_GAP_MS so a 120 BPM stream stays small.
// Archive only: no inbox line, no wake, and the live feed is not touched.
const EARPIECE_HISTORY_GAP_MS = 3000;
let earpieceHistoryLast = null;
function earpieceHistorySig(state) {
  const accents = state.syncopation && Array.isArray(state.syncopation.accents) ? state.syncopation.accents : null;
  return JSON.stringify([
    state.youtubeUrl || '', state.title || '', state.section || '', state.playing === true,
    state.drop === true, state.kick === true, state.bpm, state.meter || '', state.wave || '', accents,
  ]);
}
function archiveEarpieceBeat(state) {
  if (!state || typeof state !== 'object') return false;
  const at = Date.parse(state.updatedAt || '') || Date.now();
  const sig = earpieceHistorySig(state);
  const changed = !earpieceHistoryLast || earpieceHistoryLast.sig !== sig;
  const due = !earpieceHistoryLast || at - earpieceHistoryLast.at >= EARPIECE_HISTORY_GAP_MS;
  if (!changed && !due) return false;
  const ev = {
    id: 'earpiece:' + state.tick + ':' + state.updatedAt,
    t_ct: ctOffset(state.updatedAt || at),
    kind: 'earpiece_clock',
    from: 'sound',
    to: 'Bifrost',
    src_file: 'clock',
    label: 'earpiece',
    bpm: state.bpm,
    meter: state.meter,
    bar: state.bar,
    beat: state.beat,
    section: state.section,
    playing: state.playing === true,
    kick: state.kick === true,
    drop: state.drop === true,
    updatedAt: state.updatedAt,
    tick: state.tick,
  };
  if (state.positionMs !== undefined) ev.positionMs = state.positionMs;
  if (state.syncopation) ev.syncopation = state.syncopation;
  if (state.youtubeUrl) ev.youtubeUrl = state.youtubeUrl;
  if (state.title) ev.title = state.title;
  if (state.wave != null) ev.wave = state.wave;
  const ok = appendArchive('events', ev);
  if (ok) earpieceHistoryLast = { at, sig };
  return ok;
}

// Embedded Earpiece audio (#237): sound uploads our own mix; the board plays it in-page from GET /clock/audio.
// Stored under live/ as earpiece-audio.<ext> plus earpiece-audio.json so it survives restarts. No inbox lines, no wakes.
const EARPIECE_AUDIO_MAX_BYTES = 15 * 1024 * 1024;
const EARPIECE_AUDIO_META_FILE = 'earpiece-audio.json';
const EARPIECE_AUDIO_EXTS = ['mp3', 'ogg', 'wav'];
let earpieceAudio = null; // { mime, ext, bytes, sha256, updatedAt }
function sniffEarpieceAudio(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return { ext: 'mp3', mime: 'audio/mpeg' }; // ID3
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return { ext: 'mp3', mime: 'audio/mpeg' }; // MPEG frame sync
  if (buf.toString('latin1', 0, 4) === 'OggS') return { ext: 'ogg', mime: 'audio/ogg' };
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') return { ext: 'wav', mime: 'audio/wav' };
  return null;
}
function earpieceAudioPath(ext) { return path.join(STATE_DIR, 'earpiece-audio.' + ext); }
function loadEarpieceAudio() {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(STATE_DIR, EARPIECE_AUDIO_META_FILE), 'utf8'));
    if (!meta || !EARPIECE_AUDIO_EXTS.includes(meta.ext) || !/^[0-9a-f]{64}$/.test(String(meta.sha256 || ''))) return;
    const st = fs.statSync(earpieceAudioPath(meta.ext));
    if (!st.isFile() || st.size !== meta.bytes) return;
    const mime = { mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav' }[meta.ext];
    earpieceAudio = { mime, ext: meta.ext, bytes: meta.bytes, sha256: meta.sha256, updatedAt: meta.updatedAt };
  } catch { /* no uploaded Earpiece audio yet */ }
}
function earpieceAudioView() {
  if (!earpieceAudio) return null;
  const { mime, bytes, sha256, updatedAt } = earpieceAudio;
  return { url: '/clock/audio', mime, bytes, sha256, updatedAt };
}
function saveEarpieceAudio(buf, kind) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const file = earpieceAudioPath(kind.ext);
  fs.writeFileSync(file + '.tmp', buf);
  fs.renameSync(file + '.tmp', file);
  const meta = {
    mime: kind.mime, ext: kind.ext, bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    updatedAt: new Date().toISOString(),
  };
  const metaFile = path.join(STATE_DIR, EARPIECE_AUDIO_META_FILE);
  fs.writeFileSync(metaFile + '.tmp', JSON.stringify(meta));
  fs.renameSync(metaFile + '.tmp', metaFile);
  for (const ext of EARPIECE_AUDIO_EXTS) {
    if (ext !== kind.ext) { try { fs.unlinkSync(earpieceAudioPath(ext)); } catch { /* none of that type */ } }
  }
  earpieceAudio = meta;
}
// Single byte range. Returns null (no or ignored range -> 200), 'unsatisfiable' (-> 416), or { start, end }.
function parseByteRange(header, size) {
  if (typeof header !== 'string') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  let end = m[2] === '' ? size - 1 : Number(m[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) return 'unsatisfiable';
  if (end >= size) end = size - 1;
  return { start, end };
}
async function earpieceAudioReader(req, res) {
  if (PUBLIC) return true;
  let reader = null;
  try { reader = await seatOf(req); } catch { json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); return false; }
  if (!reader && !validSession(req)) { json(req, res, 401, { error: 'unauthorized' }); return false; }
  return true;
}
loadEarpieceAudio();

// Last board wave seen by syncPulsarBridge. The clock reads this cache (or the pulsar holder's wave) and never
// runs nextWave/replenishWaves itself, so a beat POST or clock GET does no wave bookkeeping.
function clockBoardWave() {
  if (clockSeenWave != null) return String(clockSeenWave);
  const held = pulsarState && pulsarState.holder && pulsarState.holder.wave;
  return held ? String(held) : null;
}

const teleportRelay = createTeleportRelay({
  authenticate: req => {
    const tok = bearerOf(req);
    if (!tok || tok.startsWith('ghs_')) return null;
    return seatOf(req);
  },
  json, headers: BASE_HEADERS,
});

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const m = req.method;

  if (isTeleportPath(req, p)) return teleportRelay.handle(req, res);

  if (p === '/cursor/webhook' && m === 'POST') {
    let raw;
    try { raw = await readBody(req, 65536); }
    catch (e) { return json(req, res, e && e.code === 413 ? 413 : 400, { error: e && e.code === 413 ? 'too large' : 'bad request' }); }
    const result = arch1Launch.handleWebhook(raw, req.headers);
    if (result.status === 200) {   // signature already verified: note the agent's lifecycle for work tracking
      try {
        const noted = acceptCursorWebhook({ dir: STATE_DIR, raw, headers: req.headers, map: loadSeatAgentMap(process.env.SEAT_AGENT_MAP), now: Date.now() });
        if (noted.appended) publishHeader();
      } catch (e) { console.log('agent: append failed ' + ((e && e.code) || 'write')); }
    }
    return json(req, res, result.status, result.body);
  }
  if (p === '/fleet-mode' && m === 'GET') return json(req, res, 200, fleetMode);
  if (p === '/fleet-mode' && m === 'POST') {
    const hs = req.headers['x-live-ingest'];
    let who = '';
    if (typeof hs === 'string' && hs && safeEq(hs, INGEST_SECRET)) who = ownerName() || 'owner';
    else {
      try { who = await seatOf(req) || ''; } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
      if (!cosSeat() || who !== cosSeat()) { req.resume(); return json(req, res, 403, { error: 'not the mode switch' }); }
    }
    let d; try { d = JSON.parse((await readBody(req, 1024)).toString('utf8')); } catch { return json(req, res, 400, { error: 'invalid json' }); }
    const mode = normalizeFleetMode(d && d.mode);
    if (!mode) return json(req, res, 400, { error: 'mode must be full, lights-on, or dark' });
    const route = d && d.route != null ? normalizeFleetRoute(d.route) : (fleetMode.route || 'none');
    if (!route) return json(req, res, 400, { error: 'route must be arch1, cursor-cloud, grok-cli, or none' });
    fleetMode = { mode, route, by: who, at: new Date().toISOString(), source: 'manual', boundary: scheduleBoundary(Date.now()) };
    saveFleetMode();
    seq++; header = mergedHeader(); fullDirty = true;
    return json(req, res, 200, fleetMode);
  }


  // Earpiece beat clock (xray#607 Pass 1): persisted clock (#235). Never enqueues inbox lines or fires wakes.
  // Replay (#231): an accepted beat also appends a compact earpiece_clock row to the events archive so Replay can play it back.
  // A body that validates as an earpiece beat is recorded and does not start a timed run.
  // An empty body, or a clock seat's non-beat body, stays the legacy timed-run start.
  // Embedded Earpiece audio (#237). POST: sound or owner only (same gate as an earpiece beat on POST /clock).
  if (p === '/clock/audio') {
    if (m === 'GET' || m === 'HEAD') {
      if (!(await earpieceAudioReader(req, res))) return;
      if (!earpieceAudio) return json(req, res, 404, { error: 'no earpiece audio' });
      let buf;
      try { buf = fs.readFileSync(earpieceAudioPath(earpieceAudio.ext)); }
      catch { return json(req, res, 404, { error: 'no earpiece audio' }); }
      const base = {
        'Content-Type': earpieceAudio.mime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        ETag: '"' + earpieceAudio.sha256 + '"',
      };
      const range = parseByteRange(req.headers.range, buf.length);
      if (range === 'unsatisfiable') {
        return send(req, res, 416, earpieceAudio.mime, Buffer.alloc(0), { ...base, 'Content-Range': 'bytes */' + buf.length });
      }
      if (range) {
        const part = buf.subarray(range.start, range.end + 1);
        return send(req, res, 206, earpieceAudio.mime, part, { ...base, 'Content-Range': 'bytes ' + range.start + '-' + range.end + '/' + buf.length });
      }
      return send(req, res, 200, earpieceAudio.mime, buf, base);
    }
    if (m !== 'POST') { req.resume(); return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'GET, HEAD, POST' }); }
    if (!ingestOwner(req)) {
      let who = '';
      try { who = await seatOf(req) || ''; } catch { req.resume(); return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
      if (!who) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
      if (who !== 'sound') { req.resume(); return json(req, res, 403, { error: 'clock audio is sound or owner only' }); }
    }
    let raw;
    try { raw = await readBody(req, EARPIECE_AUDIO_MAX_BYTES); }
    catch (e) { return json(req, res, e && e.code === 413 ? 413 : 400, { error: e && e.code === 413 ? 'too large' : 'bad request' }); }
    if (!raw.length) return json(req, res, 400, { error: 'empty audio body' });
    const kind = sniffEarpieceAudio(raw);
    if (!kind) return json(req, res, 415, { error: 'audio must be mp3, ogg, or wav' });
    try { saveEarpieceAudio(raw, kind); }
    catch (e) { return json(req, res, 500, { error: 'could not store audio' }); }
    return json(req, res, 200, { ok: true, audio: earpieceAudioView() });
  }

  if (p === '/clock') {
    if (m === 'GET' || m === 'HEAD') {
      if (!PUBLIC) {   // gated board: same read gate as the other board reads (seat key or session)
        let reader = null;
        try { reader = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
        if (!reader && !validSession(req)) return json(req, res, 401, { error: 'unauthorized' });
      }
      const sinceTick = parseSinceTick(url.searchParams.get('sinceTick'));
      if (Number.isNaN(sinceTick)) return json(req, res, 400, { error: 'sinceTick must be a non-negative integer' });
      return json(req, res, 200, { ...earpieceClock.view({ sinceTick, wave: clockBoardWave() }), audio: earpieceAudioView() });
    }
    if (m !== 'POST') { req.resume(); return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'GET, HEAD, POST' }); }
    let raw;
    let tooLarge = false;
    try { raw = await readBody(req, CLOCK_MAX_BYTES); }
    catch (e) {
      if (!(e && e.code === 413)) return json(req, res, 400, { error: 'bad request' });
      tooLarge = true;
    }
    // A clock seat (CoS by default) still starts the legacy timed run for an empty or non-beat body.
    // A valid earpiece beat takes the record path below, so that post does not wake a run.
    let legacySeat = '';
    if (!ingestOwner(req)) { try { legacySeat = await seatOf(req) || ''; } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); } }
    let beatValue = null;
    if (!tooLarge) {
      const text = raw.toString('utf8').trim();
      if (text) {
        try {
          const parsed = JSON.parse(text);
          const checked = validateClock(parsed);
          if (checked.ok) beatValue = checked.value;
        } catch { /* non-JSON stays on the legacy path for a clock seat */ }
      }
    }
    const emptyBody = !tooLarge && raw.toString('utf8').trim() === '';
    if ((CLOCK_SEATS.includes(legacySeat) && !beatValue) || emptyBody) {
      if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
      let who; try { who = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
      if (!who) return json(req, res, 401, { error: 'unauthorized' });
      if (!CLOCK_SEATS.includes(who)) return json(req, res, 403, { error: 'not a clock seat' });
      const now = Date.now();
      const picture = clockPicture(now);
      const run = clock.startFromBoard(now, picture, who);
      if (!run) return json(req, res, 200, { ok: true, started: false, reason: picture.burnQuiet && !picture.openCards ? 'weekly burn quiet' : 'no open work' });
      wakeRun(run); touchSeat(who);
      seq++; header = mergedHeader(); fullDirty = true;
      return json(req, res, 200, { ok: true, started: true, clock: run });
    }

    const owner = ingestOwner(req);
    if (!owner) {
      let who = '';
      try { who = await seatOf(req) || ''; } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
      if (!who) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
      if (who !== 'sound') { req.resume(); return json(req, res, 403, { error: 'clock is sound or owner only' }); }
    }
    if (tooLarge) return json(req, res, 413, { error: 'too large' });
    let value = beatValue;
    if (!value) {
      let d;
      try { d = JSON.parse(raw.toString('utf8')); } catch { return json(req, res, 400, { error: 'invalid json' }); }
      const v = validateClock(d);
      if (!v.ok) return json(req, res, 400, { error: v.error });
      value = v.value;
    }
    const state = earpieceClock.record(value, clockBoardWave());
    saveEarpieceClock();
    archiveEarpieceBeat(state);
    return json(req, res, 200, { ok: true, state });
  }

  if (p === '/pulsar' && (m === 'GET' || m === 'HEAD')) {
    if (!PUBLIC) {
      let reader = null;
      try { reader = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
      if (!reader && !validSession(req)) return json(req, res, 401, { error: 'unauthorized' });
    }
    settleLockouts(pulsarState, Date.now());
    try { syncPulsarBridge(Date.now()); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
    if (dynamoRetryDue(pulsarState && pulsarState.pendingTransfer, dynamoCadenceNow())) await runDynamoCadence();
    const detail = currentBoardWaveDetail();
    return json(req, res, 200, { ...viewPulsar(pulsarState, { now: Date.now(), currentWave: detail.wave, approver: pulsarApprover() }), cards: detail.cards });
  }
  if ((p === '/pulsar' && m === 'POST') || p === '/pulsar/claim') {
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    // The owner (ingest secret) may POST here only for {"action":"resume"}; checked after the body is read.
    const pulsarOwner = p === '/pulsar' && ingestOwner(req);
    let who = '';
    if (!pulsarOwner) {
      try { who = await seatOf(req) || ''; } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
      if (!who) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    }
    let d;
    try { d = JSON.parse((await readBody(req, 4096)).toString('utf8')); }
    catch (e) { return json(req, res, e && e.code === 413 ? 413 : 400, { error: e && e.code === 413 ? 'too large' : 'invalid json' }); }
    if (!d || typeof d !== 'object') return json(req, res, 400, { error: 'invalid json' });
    if (p === '/pulsar' && String(d.action || '').trim().toLowerCase() === 'resume') {
      // Reject-loop breaker: resume a race held: dynamo. Owner (ingest secret) or the review seat only, as for hammer.
      const owner = pulsarOwner;
      const review = reviewSeat();
      if (!owner && (!review || who !== review)) return json(req, res, 403, { error: 'resume is owner or review seat only' });
      const at = dynamoCadenceNow();
      const resumed = resumeHeldRace(pulsarState, { now: at, currentWave: currentBoardWave(), by: owner ? (ownerName() || 'owner') : who, trigger: 'manual' });
      if (!resumed.ok) return json(req, res, resumed.status, { error: resumed.error });
      pulsarState = resumed.state;
      try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); return json(req, res, 500, { error: 'could not save pulsar' }); }
      try { syncPulsarBridge(Date.now()); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
      const detail = currentBoardWaveDetail();
      return json(req, res, 200, { ...viewPulsar(pulsarState, { now: Date.now(), currentWave: detail.wave, approver: pulsarApprover() }), cards: detail.cards });
    }
    if (pulsarOwner) return json(req, res, 403, { error: 'owner may only resume here' });
    if (p === '/pulsar' && String(d.action || '').trim().toLowerCase() !== 'claim') {
      return json(req, res, 400, { error: 'action must be claim or resume' });
    }
    const now = Date.now();
    try { syncPulsarBridge(now); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
    const wave = currentBoardWave();
    const result = claimPulsar(pulsarState, { seat: who, answer: d.answer, raceId: d.raceId, now, currentWave: wave, approver: dynamoVotes() });
    if (!result.ok) {
      // Persist a recorded wrong answer so the per-seat brute-force cap survives restarts.
      if (result.status === 400 && result.error === 'wrong answer') {
        pulsarState = result.state;
        try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); }
      }
      return json(req, res, result.status, { error: result.error });
    }
    pulsarState = result.state;
    try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); return json(req, res, 500, { error: 'could not save pulsar' }); }
    try { syncPulsarBridge(now); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
    if (dynamoVotes() && result.pendingTransfer) {
      const settled = await settleDynamoMcp(now, wave);
      try { syncPulsarBridge(Date.now()); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
      if (!settled.ok) return json(req, res, settled.status, { error: settled.error, ...(settled.detail ? { detail: settled.detail } : {}), pendingTransfer: pulsarState.pendingTransfer || null, retry: 'POST /pulsar/approve/retry' });
    }
    return json(req, res, 200, viewPulsar(pulsarState, { now, currentWave: wave, approver: pulsarApprover() }));
  }
  if (p === '/pulsar/approve/retry') {
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    let who = '';
    try { who = await seatOf(req) || ''; } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    if (!who) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    req.resume();
    const now = Date.now();
    const wave = currentBoardWave();
    if (!dynamoVotes()) return json(req, res, 409, { error: 'dynamo mcp governance is not enabled' });
    const settled = await settleDynamoMcp(now, wave, 'manual');
    try { syncPulsarBridge(Date.now()); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
    if (!settled.ok) return json(req, res, settled.status, { error: settled.error, ...(settled.detail ? { detail: settled.detail } : {}), pendingTransfer: pulsarState.pendingTransfer || null, retry: 'POST /pulsar/approve/retry' });
    return json(req, res, 200, viewPulsar(pulsarState, { now: Date.now(), currentWave: wave, approver: pulsarApprover() }));
  }
  if (p === '/pulsar/approve' || p === '/pulsar/vote') {
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    let who = '';
    try { who = await seatOf(req) || ''; } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    if (!who) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    // Blaze 2026-12-28: manual bot-seat approval is retired. Approvals are programmatic via the external Dynamo MCP.
    req.resume();
    return json(req, res, 410, { error: 'manual pulsar approval retired; approvals are programmatic via dynamo-mcp' });
  }
  if (p === '/pulsar/pass' || p === '/pulsar/confer' || p === '/pulsar/hammer') {
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    const owner = ingestOwner(req);
    let who = '';
    if (!owner) {
      try { who = await seatOf(req) || ''; } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
      if (!who) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    }
    const coord = cosSeat();
    const review = reviewSeat();
    if (p === '/pulsar/pass') {
      if (!owner && (!coord || who !== coord)) { req.resume(); return json(req, res, 403, { error: 'pass is owner or coordinator only' }); }
    } else if (p === '/pulsar/confer') {
      if (!review || who !== review) { req.resume(); return json(req, res, 403, { error: 'confer is the review seat only' }); }
    } else {
      const holder = pulsarState.holder && pulsarState.holder.seat;
      if (who && holder && who === holder) { req.resume(); return json(req, res, 403, { error: 'holder cannot override the confer' }); }
      if (!owner && (!review || who !== review)) { req.resume(); return json(req, res, 403, { error: 'hammer is owner or review seat only' }); }
      if (!owner && coord && who === coord && who !== review) { req.resume(); return json(req, res, 403, { error: 'coordinator cannot override the confer' }); }
    }
    let d;
    try { d = JSON.parse((await readBody(req, 4096)).toString('utf8')); }
    catch (e) { return json(req, res, e && e.code === 413 ? 413 : 400, { error: e && e.code === 413 ? 'too large' : 'invalid json' }); }
    if (!d || typeof d !== 'object') return json(req, res, 400, { error: 'invalid json' });
    const now = Date.now();
    const wave = currentBoardWave();
    const by = owner ? (ownerName() || 'owner') : who;
    let result;
    if (p === '/pulsar/pass') {
      const seat = pulsarSeatName(d.seat);
      if (!seat) return json(req, res, 400, { error: 'seat required' });
      result = passPulsar(pulsarState, { seat, wave, now, by, approver: dynamoVotes() });
    } else if (p === '/pulsar/confer') {
      result = conferPulsar(pulsarState, { verdict: d.verdict, now, currentWave: wave, by });
    } else {
      const seat = pulsarSeatName(d.seat);
      if (!seat) return json(req, res, 400, { error: 'seat required' });
      result = hammerPulsar(pulsarState, { action: d.action, seat, now, currentWave: wave, by });
    }
    if (!result.ok) return json(req, res, result.status, { error: result.error });
    pulsarState = result.state;
    try { savePulsar(); } catch (e) { console.log('pulsar: save failed ' + ((e && e.code) || 'write')); return json(req, res, 500, { error: 'could not save pulsar' }); }
    try { syncPulsarBridge(now); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
    if (p === '/pulsar/pass' && dynamoVotes() && result.pendingTransfer) {
      const settled = await settleDynamoMcp(now, wave);
      try { syncPulsarBridge(Date.now()); } catch (e) { console.log('pulsar: bridge failed ' + ((e && e.message) || 'error')); }
      if (!settled.ok) return json(req, res, settled.status, { error: settled.error, ...(settled.detail ? { detail: settled.detail } : {}), pendingTransfer: pulsarState.pendingTransfer || null, retry: 'POST /pulsar/approve/retry' });
    }
    return json(req, res, 200, viewPulsar(pulsarState, { now, currentWave: wave, approver: pulsarApprover() }));
  }

  if (p === '/healthz' && (m === 'GET' || m === 'HEAD')) {
    const body = healthBody();
    return send(req, res, body.ok ? 200 : 503, 'application/json; charset=utf-8', JSON.stringify(body));
  }
  if (p === '/shell-version' && (m === 'GET' || m === 'HEAD')) {
    return send(req, res, 200, 'text/plain; charset=utf-8', SHELL_VERSION + '\n');
  }
  if (p === '/archive' && m === 'GET') {
    const key = String(process.env.ARCHIVE_KEY || '');
    const tok = bearerOf(req);
    if (!key || !tok) return json(req, res, 401, { error: 'unauthorized' });
    if (!safeEq(tok, key)) return json(req, res, 401, { error: 'unauthorized' });
    const date = url.searchParams.get('date') || '';
    const kind = url.searchParams.get('kind') || '';
    if (!validArchiveDate(date) || !ARCHIVE_KINDS.includes(kind)) return json(req, res, 400, { error: 'bad date or kind' });
    return json(req, res, 200, { date, kind, lines: readArchive(date, kind).lines });
  }
  if ((p === '/history' || p === '/history/cards' || p === '/history/transitions' || p === '/history/export') && m === 'GET') {
    let who = null;
    try { who = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    if (!who && !validSession(req)) return json(req, res, 401, { error: 'unauthorized' });
    const q = {
      state: url.searchParams.get('state') || '',
      card: url.searchParams.get('card') || '',
      transition: url.searchParams.get('transition') || '',
      since: url.searchParams.get('since') || '',
      until: url.searchParams.get('until') || '',
      day: url.searchParams.get('day') || '',
      limit: url.searchParams.get('limit') || '',
      cursor: url.searchParams.get('cursor') || '',
    };
    if (p === '/history/export') {
      const date = url.searchParams.get('date') || '';
      if (!validArchiveDate(date)) return json(req, res, 400, { error: 'bad date' });
      return send(req, res, 200, 'application/x-ndjson; charset=utf-8', exportTransitions(date));
    }
    if (p === '/history/transitions') return json(req, res, 200, queryTransitions(q));
    if (p === '/history/cards') {
      const body = cardHistory(q);
      body.ready = historyState.ready;
      return json(req, res, 200, body);
    }
    const date = url.searchParams.get('date') || '';
    if (!date) return json(req, res, 200, { days: archiveDays() });
    if (!validArchiveDate(date)) return json(req, res, 400, { error: 'bad date' });
    const events = await historyEvents(date);
    return json(req, res, 200, { date, events: who ? events : events.map(hideRoom) });
  }
  if (p === '/robots.txt' && (m === 'GET' || m === 'HEAD')) return send(req, res, 200, 'text/plain; charset=utf-8', 'User-agent: *\nDisallow: /\n');

  if (p === '/ingest' || p === '/ingest/delta') {
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    const h = req.headers.authorization || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!tok || !safeEq(tok, INGEST_SECRET)) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    const enc = String(req.headers['content-encoding'] || 'identity').trim().toLowerCase();
    if (enc !== 'identity' && enc !== 'gzip') { req.resume(); return json(req, res, 415, { error: 'unsupported content-encoding' }); }
    let body;
    try { body = await readBody(req, MAX_INGEST); } catch (e) { return json(req, res, e.code === 413 ? 413 : 400, { error: e.code === 413 ? 'too large' : 'bad request' }); }
    if (enc === 'gzip') {
      // maxOutputLength bounds the decoded size (zip-bomb guard)
      try { body = zlib.gunzipSync(body, { maxOutputLength: MAX_INGEST }); }
      catch (e) { return json(req, res, e && e.code === 'ERR_BUFFER_TOO_LARGE' ? 413 : 400, { error: e && e.code === 'ERR_BUFFER_TOO_LARGE' ? 'too large' : 'bad gzip' }); }
    }
    let feed;
    try { feed = JSON.parse(body.toString('utf8')); } catch { return json(req, res, 400, { error: 'invalid json' }); }
    if (p === '/ingest/delta') {   // events changed since the pusher's last acknowledged push; base must be current
      if (!validDelta(feed)) return json(req, res, 422, { error: 'not a delta' });
      if (feed.base !== srcCursor('box')) return json(req, res, 409, { error: 'cursor mismatch', cursor: srcCursor('box') });
      ingestDelta(feed);
      return json(req, res, 200, { ok: true, cursor: srcCursor('box'), events: evs.size, upserts: feed.upsert.length, removes: feed.remove.length, fleet: fleetBrief() });
    }
    if (!validFeed(feed)) return json(req, res, 422, { error: 'not a feed' });
    ingestFull(feed);
    return json(req, res, 200, { ok: true, cursor: srcCursor('box'), events: evs.size, event_count: feed.event_count ?? null, fleet: fleetBrief() });
  }

  if (p === '/activity') {   // write-only; answers {ok} or an error, never any data
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    const ip = clientIp(req), now = Date.now();
    const bad = (actFails.get(ip) || []).filter(t => now - t < RL_WINDOW_MS);
    if (bad.length >= RL_MAX) { req.resume(); return json(req, res, 429, { error: 'too many bad keys' }, { 'Retry-After': String(RL_WINDOW_MS / 1000) }); }
    const h = req.headers.authorization || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    let seat = null;
    if (tok.startsWith('ghs_')) {   // Builder installation token; every other seat uses its own SEAT_KEYS entry
      try { seat = await ghVerify(tok); } catch { req.resume(); return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    } else if (tok) seat = activitySeatOfKey(tok);
    if (!seat) { bad.push(now); actFails.set(ip, bad); req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    let body;
    try { body = await readBody(req, ACT_MAX_BODY); } catch (e) { return json(req, res, e.code === 413 ? 413 : 400, { error: e.code === 413 ? 'too large' : 'bad request' }); }
    const text = body.toString('utf8').replace(/\r?\n$/, '');
    if (text.includes('\n')) return json(req, res, 422, { error: 'one JSON line per request' });
    let d;
    try { d = JSON.parse(text); } catch { return json(req, res, 400, { error: 'invalid json' }); }
    const why = validActivity(d, now);
    if (why) return json(req, res, 422, { error: why });
    // optional seat (one line format everywhere): must name the token's own seat; the stored seat comes from the token
    if (d.seat != null && !activitySeatOk(d.seat, seat)) return json(req, res, 403, { error: 'seat mismatch' });
    if (!actRateOk(seat, now)) return json(req, res, 429, { error: 'rate limited (60/min)' }, { 'Retry-After': '60' });
    const folded = foldCloudHead(d);
    if (folded.skip) return json(req, res, 202, { ok: true });
    const src = folded.line;
    actSeq++;
    const line = { id: `${ACT_EPOCH}.${actSeq}`, seq: actSeq, seat, t_ct: src.t_ct, kind: src.kind, action: src.action };
    for (const k of ['to', 'from', 'agent', 'tag', 'room', 'note']) if (src[k] != null) line[k] = src[k];
    if (src.pr != null) line.pr = safePrUrl(src.pr);
    rememberActivity(line);
    appendArchive('activity', line);
    activityEvent(line);
    observeTurn(seat, d.kind, d.action);
    seq++; header = mergedHeader(); fullDirty = true;
    // Every stored line gets its id back, so the caller can tell which line was written. A folded cloud finish stores nothing and returns {ok:true} above.
    return json(req, res, 202, { ok: true, id: line.id });
  }

  if (p === '/activity/ingest') {   // box uploader (X-Live-Ingest = ingest secret): a JSONL batch of activity lines for any fleet seat
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    const hs = req.headers['x-live-ingest'];
    if (typeof hs !== 'string' || !hs || !safeEq(hs, INGEST_SECRET)) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    let body;
    try { body = await readBody(req, 256 << 10); } catch (e) { return json(req, res, e.code === 413 ? 413 : 400, { error: e.code === 413 ? 'too large' : 'bad request' }); }
    const now = Date.now(), rejected = []; let added = 0;
    body.toString('utf8').split('\n').forEach((raw, i) => {
      if (!raw.trim()) return;
      let d; try { d = JSON.parse(raw); } catch { rejected.push({ n: i + 1, error: 'invalid json' }); return; }
      const id = d && typeof d.seat === 'string' ? canonSeatToken(d.seat) : '';
      if (!id || !SEAT_IDS.includes(id)) { rejected.push({ n: i + 1, error: 'unknown seat' }); return; }
      const why = validActivity(d, now);
      if (why) { rejected.push({ n: i + 1, error: why }); return; }
      const seat = displaySeat(id) || id;
      if (!actRateOk(seat, now)) { rejected.push({ n: i + 1, error: 'rate limited' }); return; }
      const folded = foldCloudHead(d);
      if (folded.skip) return;
      const src = folded.line;
      actSeq++;
      const line = { id: `${ACT_EPOCH}.${actSeq}`, seq: actSeq, seat, t_ct: src.t_ct, kind: src.kind, action: src.action, via: 'ingest' };
      for (const k of ['to', 'from', 'agent', 'tag', 'room', 'note']) if (src[k] != null) line[k] = src[k];
      if (src.pr != null) line.pr = safePrUrl(src.pr);
      rememberActivity(line); appendArchive('activity', line); observeTurn(id, d.kind, d.action); added++;
    });
    if (added) { seq++; header = mergedHeader(); fullDirty = true; }
    return json(req, res, 200, { ok: true, added, rejected: rejected.slice(0, 50) });
  }

  if (p === '/emit') {   // write-only Assistant / emitter events from the sample MCP server; answers {ok} or an error, never data
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    const ip = clientIp(req), now = Date.now();
    const bad = (actFails.get(ip) || []).filter(t => now - t < RL_WINDOW_MS);
    if (bad.length >= RL_MAX) { req.resume(); return json(req, res, 429, { error: 'too many bad keys' }, { 'Retry-After': String(RL_WINDOW_MS / 1000) }); }
    const tok = bearerOf(req), want = SEAT_KEY_HASH.assistant;
    if (!tok || !seatKeyMatch(sha256hex(tok), want)) { bad.push(now); actFails.set(ip, bad); req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    let d; try { d = JSON.parse((await readBody(req, 1024)).toString('utf8')); } catch (e) { return json(req, res, e && e.code === 413 ? 413 : 400, { error: e && e.code === 413 ? 'too large' : 'invalid json' }); }
    const why = validDot(d, now); if (why) return json(req, res, 422, { error: why });
    emitter.last = now; emitter.recent.push({ tool: d.tool, t: d.t, ok: d.ok, client: d.client, latency_ms: d.latency_ms ?? null, kind: d.kind }); emitter.recent = emitter.recent.slice(-50);
    const h = mergedHeader(now); if (fleetSig(h) !== fleetSig(header)) { seq++; header = h; fullDirty = true; }
    return json(req, res, 202, { ok: true });
  }

  if (p === '/ingest/events') {   // the box pusher only (ingest secret): events changed since ?since=<cursor> (inbox routing)
    if (m !== 'GET') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
    const h = req.headers.authorization || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!tok || !safeEq(tok, INGEST_SECRET)) return json(req, res, 401, { error: 'unauthorized' });
    const d = since(url.searchParams.get('since'), true);
    if (d === 'same') return json(req, res, 200, { cursor: cursor(), events: [] });
    if (d) return json(req, res, 200, { cursor: d.cursor, events: d.events });
    const all = [...evs.values()].map(v => v.e).filter(e => e.kind === 'pr_open' || e.kind === 'issue_open' || Date.now() - Date.parse(e.t_ct || '') < 3 * 86400000);   // card events always
    return json(req, res, 200, { cursor: cursor(), reset: true, events: all });
  }

  if (p === '/inbox' && m === 'POST') {   // ingest secret posts lines. A seat key posts a small batch of its own handoff packets.
    const hs = req.headers['x-live-ingest'];
    let sender = null;
    if (typeof hs === 'string' && hs && safeEq(hs, INGEST_SECRET)) sender = 'ingest';
    else { try { sender = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); } }
    if (!sender) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    let parsed; try { parsed = JSON.parse((await readBody(req, 4 << 20)).toString('utf8')); } catch { return json(req, res, 400, { error: 'not json' }); }
    if (sender !== 'ingest') {
      const lines = parsed && Array.isArray(parsed.lines) ? parsed.lines : [];
      const handoffId = /^handoff:([a-z0-9_.-]+\/[a-z0-9_.-]+)#([1-9]\d{0,6}):(ready|critic_fail|live_pass|merge|ci_fail):([0-9a-f]{7,64})$/;
      const stationId = /^nudge:station:([a-z0-9-]{2,16}):(\d{4}-\d{2}-\d{2})(?:T\d{2})?$/;
      const stationSentence = 'Run station and re-read OP-PROC';
      const ownHandoff = (line) => {
        if (!line || typeof line !== 'object' || Array.isArray(line)) return false;
        if (canonSeat(line.from) !== sender || line.type !== 'packet') return false;
        const id = typeof line.id === 'string' ? line.id : '';
        const hit = handoffId.exec(id);
        if (!hit || hit[3] !== line.kind) return false;
        if (hit[1] !== String(line.repo || '').toLowerCase() || Number(hit[2]) !== Number(line.number)) return false;
        const idSha = hit[4] || '';
        const lineSha = typeof line.sha === 'string' ? line.sha.trim().toLowerCase() : '';
        return idSha === lineSha;
      };
      // One reminder shape. type stays nudge, so this is not a packet and arch1 launch stays quiet.
      const ownStation = (line) => {
        if (!line || typeof line !== 'object' || Array.isArray(line)) return false;
        if (canonSeat(line.from) !== sender || line.type !== 'nudge') return false;
        if (String(line.kind || '').toLowerCase() !== 'station') return false;
        if (line.reason !== stationSentence || line.title !== stationSentence) return false;
        if (line.repo !== '' || line.url !== '' || line.number !== 0) return false;
        if (line.sha != null && line.sha !== '') return false;
        const id = typeof line.id === 'string' ? line.id : '';
        const hit = stationId.exec(id);
        if (!hit || canonSeat(hit[1]) !== canonSeat(line.seat)) return false;
        if (line.to != null && canonSeat(line.to) !== canonSeat(line.seat)) return false;
        return true;
      };
      if (parsed && parsed.replace === true) return json(req, res, 403, { error: 'not your handoff' });
      if (!lines.length || lines.length > 8 || lines.some(line => !ownHandoff(line) && !ownStation(line))) return json(req, res, 403, { error: 'not your handoff' });
    }
    const r = postSeatLines(parsed, null);
    if (r.status === 200) { seq++; header = mergedHeader(); fullDirty = true; }
    return json(req, res, r.status, r.status === 200 ? { ok: true, added: r.added, rejected: r.rejected, ...(r.seat ? { seat: r.seat, queued: !!r.queued } : {}) } : { error: r.error, ...(r.rejected ? { rejected: r.rejected } : {}) });
  }
  if (p === '/ingest/source') {
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    const hs = req.headers['x-live-ingest'];
    if (typeof hs !== 'string' || !hs || !safeEq(hs, INGEST_SECRET)) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    let parsed;
    try { parsed = JSON.parse((await readBody(req, 1 << 20)).toString('utf8')); }
    catch (e) { return json(req, res, e && e.code === 413 ? 413 : 400, { error: e && e.code === 413 ? 'too large' : 'not json' }); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.events) || parsed.events.length > 500) {
      return json(req, res, 422, { error: 'events must be a list of at most 500' });
    }
    const source = typeof parsed.source === 'string' ? parsed.source : '';
    const events = parsed.events.map(e => (e && typeof e === 'object' && e.source == null && source ? { ...e, source } : e));
    const r = acceptWork(events);
    return json(req, res, 200, { ok: true, accepted: r.accepted, rejected: r.rejected });
  }
  const inboxM = /^\/inbox\/([a-z0-9-]{2,16})$/.exec(p);
  if (inboxM && m === 'GET') {   // a seat reads its own inbox: GET /inbox/<seat>?since=<id>
    let who; try { who = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    if (!who) return json(req, res, 401, { error: 'unauthorized' });
    if (!inboxSeatOk(inboxM[1]) || who !== inboxM[1]) return json(req, res, 403, { error: 'inbox is not exposed' });
    const since = url.searchParams.get('since'), all = url.searchParams.get('all') === '1', stale = url.searchParams.get('stale') === '1';
    const queue = url.searchParams.get('queue') === '1', backlog = url.searchParams.get('backlog') === '1';
    const base = since && seatInbox[who].some(l => l.id === since) ? linesAfter(seatInbox[who], since) : seatInbox[who];
    const rows = seatOpenRows(who, stale ? false : all);
    const opts = queueOpts(who);
    const head = liveLine(rows, opts);
    const view = (all || stale) ? rows : (backlog ? backlogOf(rows, opts) : (queue ? head : rows));
    const keep = new Set(view.map(l => l.id)); touchSeat(who);
    const lines = base.filter(l => keep.has(l.id) && (!stale || settledLine(l)));
    return json(req, res, 200, { seat: who, head: head.length, backlog: Math.max(0, rows.length - head.length), lines: lines.slice(0, 1000) });
  }
  const ackM = /^\/inbox\/([a-z0-9-]{2,16})\/ack$/.exec(p);
  if (ackM) {   // POST /inbox/<seat>/ack {"id"} | {"upto"} | {"stale": true} | {"all": true}: that seat's key only. stale acks up to 1000 open lines with a close or merge event, or a closed or done card. A newer head than the latest review stays. The same cap is on GET ?stale=1.
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    let who; try { who = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    if (!who) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    if (!inboxSeatOk(ackM[1]) || who !== ackM[1]) { req.resume(); return json(req, res, 403, { error: 'not your inbox' }); }
    let d; try { d = JSON.parse((await readBody(req, 4096)).toString('utf8')); } catch { return json(req, res, 400, { error: 'invalid json' }); }
    const what = d && d.all === true ? 'all' : d && d.stale === true ? 'stale' : d && typeof d.id === 'string' && d.id.length <= 300 ? d.id : d && typeof d.upto === 'string' && d.upto.length <= 300 ? { upto: d.upto } : null;
    if (!what) return json(req, res, 400, { error: 'id, upto, stale, or all required' });
    const review = d && typeof d.review === 'string' && d.review.length <= 300 ? d.review : '';
    const n = ackLines(who, what, review); touchSeat(who);
    if (n === -2) return json(req, res, 400, { error: 'merge handoff requires a review link' });
    if (n < 0) return json(req, res, 404, { error: 'no such line' });
    if (n) serverActivity(who, 'turn', 'end', 'ack');
    if (n > 0) publishHeader();   // work tracking moves the packet to acked
    return json(req, res, 200, { ok: true, acked: n, open: seatOpenRows(who, false).length });
  }
  const passM = /^\/inbox\/([a-z0-9-]{2,16})\/pass$/.exec(p);
  if (passM) {   // POST /inbox/<seat>/pass {"id"}: hide that line. The card stays open. Not an ack.
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    let who; try { who = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    if (!who) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    if (!SEAT_IDS.includes(passM[1]) || who !== passM[1]) { req.resume(); return json(req, res, 403, { error: 'not your inbox' }); }
    let d; try { d = JSON.parse((await readBody(req, 4096)).toString('utf8')); } catch { return json(req, res, 400, { error: 'invalid json' }); }
    const id = d && typeof d.id === 'string' && d.id.length <= 300 ? d.id : '';
    if (!id) return json(req, res, 400, { error: 'id required' });
    const n = passLines(who, id); touchSeat(who);
    if (n < 0) return json(req, res, 404, { error: 'no such line' });
    if (n > 0) publishHeader();
    return json(req, res, 200, { ok: true, passed: n, open: seatOpenRows(who, false).length });
  }
  const postM = /^\/inbox\/([a-z0-9-]{2,16})\/postpone$/.exec(p);
  if (postM) {   // POST /inbox/<seat>/postpone {"id","phase"}: keep the line, drop it from the queue head until the card reaches that phase. Not an ack.
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    let who; try { who = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    if (!who) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    if (!SEAT_IDS.includes(postM[1]) || who !== postM[1]) { req.resume(); return json(req, res, 403, { error: 'not your inbox' }); }
    let d; try { d = JSON.parse((await readBody(req, 4096)).toString('utf8')); } catch { return json(req, res, 400, { error: 'invalid json' }); }
    const id = d && typeof d.id === 'string' && d.id.length <= 300 ? d.id : '';
    const phase = d && typeof d.phase === 'string' ? d.phase : '';
    if (!id) return json(req, res, 400, { error: 'id required' });
    const n = postponeLine(who, id, phase); touchSeat(who);
    if (n === -1) return json(req, res, 404, { error: 'no such line' });
    if (n < 0) return json(req, res, 400, { error: 'phase must be a later kanban phase' });
    if (n > 0) publishHeader();
    return json(req, res, 200, { ok: true, postponed: n, open: seatOpenRows(who, false).length });
  }
  if (p === '/v1/events' || p === '/v1/roles') {   // read-only feed key. Never seatOf, never touchSeat.
    if (m !== 'GET') { req.resume(); return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'GET' }); }
    if (!feedKeyOk(req)) return json(req, res, 401, { error: 'unauthorized' });
    if (p === '/v1/roles') return json(req, res, 200, roleList());
    const view = feedView(url.searchParams.has('since') ? (url.searchParams.get('since') || '') : null);
    if (view === 'same') return send(req, res, 304, 'application/json; charset=utf-8', Buffer.alloc(0), { ETag: `"${cursor()}"` });
    return json(req, res, 200, view);
  }
  if (p === '/routing') {   // GET /routing: the routing map, read-only (seat, login, aliases, status). No keys, no webhook URLs.
    if (m !== 'GET') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
    let who = null; try { who = await seatOf(req); } catch { /* fall through to session / public */ }
    if (!who && !PUBLIC && !validSession(req)) return json(req, res, 401, { error: 'unauthorized' });
    return json(req, res, 200, { ok: ROUTING.ok, conflicts: ROUTING.conflicts || [], seats: ROUTING_MAP.map(e => ({ seat: e.seat, login: e.login, aliases: e.aliases, status: e.status })) });
  }
  if (p === '/cards/start-after') {   // POST {repo, number, start_after}: owner or a fleet seat, inside 30 days. Wins over the collector field while stored.
    if (m !== 'POST') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
    let who; try { who = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    if (!who) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    let d; try { d = JSON.parse((await readBody(req, 4096)).toString('utf8')); } catch { return json(req, res, 400, { error: 'invalid json' }); }
    const repo = d && typeof d.repo === 'string' ? d.repo : '';
    const number = d && d.number;
    const when = parseStartAfter(d && d.start_after);
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !Number.isInteger(number) || number < 1 || number > 9999999 || !when) {
      return json(req, res, 400, { error: 'repo, number, and start_after (ISO with offset) required' });
    }
    if (!startWithinCap(when)) return json(req, res, 400, { error: 'start_after is more than 30 days out' });
    const key = repo.toLowerCase() + '#' + number;
    const held = bfCards.find(c => c && (startKeyOf(c) === key || (String(c.repo || '').toLowerCase() === repo.toLowerCase() && Number(c.number) === number)));
    if (!maySetStartAfter(who, held)) return json(req, res, 403, { error: 'start_after is owner or fleet only' });
    const stamped = writeStartAfter(when.iso);
    if (!stamped) return json(req, res, 400, { error: 'repo, number, and start_after (ISO with offset) required' });
    startAfter.overrides[key] = { start_after: stamped, by: who, set_at: new Date().toISOString() };
    saveStartAfter();
    const now = Date.now();
    applyStartAfter(now);
    evalNudges(now);
    seq++; header = mergedHeader(); fullDirty = true;
    return json(req, res, 200, { ok: true, repo, number, start_after: stamped });
  }
  if (p === '/cards/seed' && m === 'POST') {   // ingest secret only. Loads a fleet wave seed. Does not run unless called.
    const h = req.headers.authorization || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!tok || !safeEq(tok, INGEST_SECRET)) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
    let d; try { d = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8')); } catch { return json(req, res, 400, { error: 'invalid json' }); }
    if (!d || !Array.isArray(d.waves)) return json(req, res, 400, { error: 'waves array required' });
    const now = Date.now();
    WAVE_SEED = d;
    WAVE_SEED_INFO = { source: 'apply', file: '', sha256: crypto.createHash('sha256').update(JSON.stringify(d)).digest('hex').slice(0, 16), waves: d.waves.length };
    seedHold = postedCards(d, { now, coord: cosSeat() });
    bfWrite('wave-seed.json', JSON.stringify({ updated_ct: new Date(now).toISOString(), cards: seedHold }));
    publishBoard(new Date(now).toISOString());
    seq++; header = mergedHeader(); fullDirty = true;
    return json(req, res, 200, { ok: true, cards: seedHold.length });
  }
  if (p === '/cards') {   // GET /cards?seat=<seat>: that seat's key (routing coord and operator may read any seat); ?seat=all (or those seats) sees all.
    // Public mode: no key needed, any ?seat= (default all cards); a key that is sent still limits to its own seat.
    if (m !== 'GET') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
    let who; try { who = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    if (!who && !PUBLIC) return json(req, res, 401, { error: 'unauthorized' });   // public mode: cards are readable without a key
    const want = String(url.searchParams.get('seat') || who || 'all').toLowerCase();
    if (who && want !== who && who !== cosSeat() && who !== operatorSeat()) return json(req, res, 403, { error: 'not your seat' });
    const all = want === 'all' || want === 'coord' || want === cosSeat() || want === operatorSeat();
    const cs = CARD_SEAT[want] || want;
    return json(req, res, 200, { seat: want, cards: stampCriticCloud(cardsView(bfCards.filter(c => all || cardSeats(c).includes(cs))), cloudAgentBoard()) });
  }
  if (p === '/wake-stats') {
    if (m !== 'GET') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
    let who; try { who = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    if (!who && !PUBLIC) return json(req, res, 401, { error: 'unauthorized' });
    const want = String(url.searchParams.get('seat') || who || 'all').toLowerCase();
    if (who && want !== who && who !== cosSeat() && who !== operatorSeat()) return json(req, res, 403, { error: 'not your seat' });
    const body = fullStats(wakeState, Date.now(), wakeConfig(process.env).statMs);
    const all = !who || want === 'all' || want === 'coord' || want === cosSeat() || want === operatorSeat();
    if (!all) {
      const row = body.seats[want] || { sent: 0, skipped: 0, reasons: {}, skips: [], queued: 0 };
      body.seats = { [want]: row };
    }
    return json(req, res, 200, body);
  }
  if (p === '/nudges') {   // GET /nudges?since=<id>: the routing operator seat's key only (that seat delivers them)
    if (m !== 'GET') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
    let who; try { who = await seatOf(req); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); }
    if (!who) return json(req, res, 401, { error: 'unauthorized' });
    if (who !== operatorSeat()) return json(req, res, 403, { error: 'operator only' });
    evalNudges();
    return json(req, res, 200, { nudges: stampClockTree(linesAfter(nudges, url.searchParams.get('since')).slice(0, 500)) });
  }

  if (p === '/inbox/builder') {   // POST: box mirror (X-Live-Ingest = ingest secret); GET: Builder's installation token only
    if (m === 'POST') {
      const hs = req.headers['x-live-ingest'];
      if (typeof hs !== 'string' || !hs || !safeEq(hs, INGEST_SECRET)) { req.resume(); return json(req, res, 401, { error: 'unauthorized' }); }
      let parsed; try { parsed = JSON.parse((await readBody(req, 1 << 20)).toString('utf8')); } catch { return json(req, res, 400, { error: 'not json' }); }
      const r = postSeatLines(parsed, 'builder');
      return json(req, res, r.status, r.status === 200 ? { ok: true, added: r.added, rejected: r.rejected, ...(r.seat ? { seat: r.seat, queued: !!r.queued } : {}) } : { error: r.error, ...(r.rejected ? { rejected: r.rejected } : {}) });
    }
    if (m !== 'GET') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'GET, POST' });
    const h = req.headers.authorization || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    let seat = null;
    if (tok.startsWith('ghs_')) { try { seat = await ghVerify(tok); } catch { return json(req, res, 503, { error: 'could not verify token, retry' }, { 'Retry-After': '30' }); } }
    if (!seat) return json(req, res, 401, { error: 'unauthorized' });
    if (String(seat).toLowerCase() !== 'builder') return json(req, res, 403, { error: 'inbox is not exposed' });
    return json(req, res, 200, { lines: linesAfter(seatInbox.builder, url.searchParams.get('since')) });
  }

  if (p === '/activity/pull') {   // the box pusher only (ingest secret): lines after ?after=<seq> of this epoch
    if (m !== 'GET') return json(req, res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
    const h = req.headers.authorization || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!tok || !safeEq(tok, INGEST_SECRET)) return json(req, res, 401, { error: 'unauthorized' });
    const after = /^\d{1,12}$/.test(url.searchParams.get('after') || '') && url.searchParams.get('epoch') === ACT_EPOCH ? Number(url.searchParams.get('after')) : 0;
    const lines = activity.filter(l => l.seq > after).slice(0, 1000);
    return json(req, res, 200, { epoch: ACT_EPOCH, last: lines.length ? lines[lines.length - 1].seq : Math.max(after, 0), lines });
  }

  if (p === '/login') {
    if (PUBLIC) { req.resume(); return send(req, res, 303, 'text/plain', '', { Location: '/' }); }   // nothing to log in to
    if (m !== 'POST') return send(req, res, 303, 'text/plain', '', { Location: '/' });
    const ip = clientIp(req);
    if (recentFails(ip).length >= RL_MAX) { req.resume(); return send(req, res, 429, 'text/html; charset=utf-8', loginPage('Too many attempts. Try again later.'), { 'Retry-After': String(RL_WINDOW_MS / 1000) }); }
    let pw = '';
    try { pw = new URLSearchParams((await readBody(req, MAX_LOGIN_BODY)).toString('utf8')).get('password') || ''; }
    catch { return send(req, res, 400, 'text/html; charset=utf-8', loginPage('Bad request.')); }
    if (pw && safeEq(pw, MESH_PASSWORD)) {
      fails.delete(ip);
      return send(req, res, 303, 'text/plain', '', { Location: '/', 'Set-Cookie': cookie(makeSession(), SESSION_TTL_MS / 1000) });
    }
    const arr = recentFails(ip); arr.push(Date.now()); fails.set(ip, arr);
    return send(req, res, 401, 'text/html; charset=utf-8', loginPage('Wrong password.'));
  }

  if (p === '/logout') {
    req.resume();
    return send(req, res, 303, 'text/plain', '', { Location: '/', 'Set-Cookie': cookie('', 0) });
  }

  if (m !== 'GET' && m !== 'HEAD') return send(req, res, 405, 'text/plain', 'method not allowed', { Allow: 'GET, HEAD' });

  if (p === '/favicon.ico' || p === '/favicon.png') {   // open in gated mode too (was a 401 before login). GET and HEAD only: the 405 guard above handles the rest.
    const fi = STATIC.get('/favicon.png');
    return fi ? send(req, res, 200, fi.type, fi.body) : send(req, res, 204, 'image/png', Buffer.alloc(0));
  }
  if (!validSession(req)) {
    if (p === '/live-events.json') return json(req, res, 401, { error: 'login required' });
    return send(req, res, 401, 'text/html; charset=utf-8', loginPage());
  }

  if (p === '/live-events.json') {
    const gzOk = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
    if (url.searchParams.has('since')) {   // delta poll: only events changed since the client's cursor
      const d = since(url.searchParams.get('since'));
      if (d === 'same') return send(req, res, 304, 'application/json; charset=utf-8', Buffer.alloc(0), { ETag: `"${cursor()}"` });
      const buf = Buffer.from(JSON.stringify(d || { reset: true, cursor: cursor() }));
      if (gzOk && buf.length > 1024) return send(req, res, 200, 'application/json; charset=utf-8', zlib.gzipSync(buf, { level: 6 }), { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
      return send(req, res, 200, 'application/json; charset=utf-8', buf, { Vary: 'Accept-Encoding' });
    }
    const f = full();
    if (String(req.headers['if-none-match'] || '') === f.etag) return send(req, res, 304, 'application/json; charset=utf-8', Buffer.alloc(0), { ETag: f.etag, Vary: 'Accept-Encoding' });
    if (gzOk) return send(req, res, 200, 'application/json; charset=utf-8', f.gz, { 'Content-Encoding': 'gzip', ETag: f.etag, Vary: 'Accept-Encoding' });
    return send(req, res, 200, 'application/json; charset=utf-8', f.body, { ETag: f.etag, Vary: 'Accept-Encoding' });
  }
  const f = STATIC.get(p);
  if (f) return send(req, res, 200, f.type, f.body);
  return send(req, res, 404, 'text/plain; charset=utf-8', 'not found');
}

const server = http.createServer({ requireHostHeader: false }, (req, res) => {
  handle(req, res).catch(() => { if (!res.headersSent) send(req, res, 500, 'text/plain', 'error'); else res.destroy(); });
});
server.requireHostHeader = false;
server.requestTimeout = 30000;
server.headersTimeout = 15000;
function githubFeedEvents() {
  try {
    // The feed worker windows the document and then exits. Parsing a full-history
    // file on this heap keeps every event resident after the backfill is done.
    const st = fs.statSync(GH_FEED);
    if (st.size > 8 * 1024 * 1024) return [];
    const f = JSON.parse(fs.readFileSync(GH_FEED, 'utf8'));
    const events = f && Array.isArray(f.events) ? f.events : [];
    return newestEvents(events, feedCap());
  } catch (e) {
    if (e && e.code !== 'ENOENT') console.log('archive: github feed ' + (e.code || 'read'));
    return [];
  }
}
backfillArchive({ inboxes: seatInbox, extraInbox: inboxLines, nudges, acks: inboxAcks, cards: bfCards, events: githubFeedEvents() });
server.on('error', (err) => {
  console.log('live mesh listen failed: ' + (err && err.code ? err.code : 'error'));
  process.exit(1);
});
const historyState = { ready: false, redis: 'off', cards: 0, loaded: false };
let historyStore = null;
let historyReplay = null;

function noteArchive(kind, rec, day) {
  if (historyReplay) historyReplay.push({ kind, rec, day });
  else if (historyStore && historyState.loaded) {
    const op = kind === 'cards' ? historyStore.putCard(rec) : kind === 'events' ? historyStore.putEvent(day, rec) : null;
    if (op) op.catch(() => { historyState.redis = 'down'; });
  }
}

function compactChildEnv() {
  const env = { PATH: process.env.PATH || '', TZ: process.env.TZ || 'America/Chicago' };
  if (process.env.MESH_CARDS_READ_MAX) env.MESH_CARDS_READ_MAX = process.env.MESH_CARDS_READ_MAX;
  return env;
}

function runCompactChild(archiveAt) {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'compact-cards.mjs');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--max-old-space-size=1024', script, archiveAt], { env: compactChildEnv(), stdio: ['ignore', 'ignore', 'ignore'] });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, 1800000);
    child.once('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
    child.once('error', () => { clearTimeout(timer); resolve(false); });
  });
}

async function fillHistory() {
  const reduced = foldCardRows(reloadCardRows());
  historyState.cards = reduced.length;
  useCardRows(reduced);
  await historyStore.replaceCards(reduced);
  const days = archiveDays();
  for (const day of days) await historyStore.replaceEvents(day, readArchive(day, 'events').lines);
  return days.length;
}

async function drainHistory() {
  while (historyReplay && historyReplay.length) {
    const batch = historyReplay.splice(0, historyReplay.length);
    for (const item of batch) {
      try {
        if (item.kind === 'cards') await historyStore.putCard(item.rec);
        else if (item.kind === 'events') await historyStore.putEvent(item.day, item.rec);
      } catch { historyState.redis = 'down'; }
    }
  }
}

async function warmHistory() {
  historyReplay = [];
  setArchiveSink(noteArchive);
  try {
    const archiveAt = archiveRoot();
    if (archiveAt && oversizedCardDays(archiveAt).length) {
      let ok = false;
      if (process.env.MESH_COMPACT_IN_PROCESS === '1') {
        compactOversized(archiveAt);
        ok = true;
      } else ok = await runCompactChild(archiveAt);
      if (ok) adoptFoldedCards();
    }
    adoptCardBook();
  } catch { /* the board stays up; oversized days stay unread */ }
  historyState.ready = true;
  const url = process.env.REDIS_URL || '';
  if (!url) {
    historyReplay = null;
    historyState.redis = 'off';
    return;
  }
  try {
    historyStore = await openHistory(url);
    historyState.redis = 'up';
    const days = await fillHistory();
    await drainHistory();
    const reduced = foldCardRows(reloadCardRows());
    historyState.cards = reduced.length;
    useCardRows(reduced);
    historyReplay = null;
    historyState.loaded = true;
    await historyStore.markReady({ cards: reduced.length, days });
  } catch {
    historyReplay = null;
    historyState.loaded = false;
    historyState.redis = 'down';
  }
}

function creditHistory(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => creditCiFrom(row, CI_NODES));
}

async function historyEvents(date) {
  if (historyStore && historyState.loaded) {
    try {
      const rows = await historyStore.readEvents(date);
      if (rows) return creditHistory(rows);
    } catch { historyState.redis = 'down'; }
  }
  return creditHistory(readArchive(date, 'events').lines);
}

async function openMesh() {
  // The first read finishes before the port opens, so health and the board see the feed.
  if (process.env.COLLECTOR !== 'off') await readCollectorFeed();
  try { if (sweepShed()) { seq++; fullDirty = true; } } catch { /* the next governor tick retries */ }
  server.listen(PORT, '0.0.0.0', () => {
    teleportRelay.start();
  const bound = server.address().port;
  const webhookBase = String(process.env.CURSOR_WEBHOOK_BASE || '');
  if (webhookBase.endsWith(':0')) process.env.CURSOR_WEBHOOK_BASE = 'http://127.0.0.1:' + bound;
  console.log(`live mesh listening on :${bound} (${PUBLIC ? 'public: no password, no masking' : 'gated'})`);
  void warmHistory();
  learnFeedRepos();
  // The stall clock starts once the port is open, so a slow bind is not a stall.
  if (process.env.COLLECTOR !== 'off') {
    setInterval(readCollectorFeed, 2000).unref();
    const watchEvery = Math.min(5000, Math.max(500, (Number(process.env.COLLECTOR_WATCH_S) || 45) * 1000));
    setInterval(watchFeed, watchEvery).unref();
    startCollector().catch(e => console.log("collector: start failed " + String(e.message).slice(0, 80)));
  }
  startGithubCardSync();
  });
}
openMesh();
process.on('SIGUSR2', () => process.exit(1));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { stopping = true; server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 5000).unref(); });
readJiraFeed();
setInterval(readJiraFeed, 2000).unref();
startJira();
