# bifrost

Live board for burst-live. Railway root is `/`. The service builds this Dockerfile from git.

The manual is a Docusaurus site in `docs-site/`. It is not copied into the image.

## Release

The current tag is `v1.1.0`. Pin that tag. `main` moves ahead of it.

xray `v4.2.4` does not pin this tag. Its `house/live` mirror is an older copy. The board Railway builds is this repo.

```bash
cd docs-site && npm install && npm run build
```

## Build

`collector/` is committed. The image copies it. Nothing assembles it at build time.

```bash
docker build -t bifrost .
```

The process listens on `PORT` (the image sets 8080). `GET /healthz` is the health check.

## Teleport relay

The Teleport relay is transport only. Run `teleport-pack.sh` before upload and `teleport-verify.sh` on the receiving box to scan bundles for secrets. The relay does not scan bundle contents. Never send `.key`, `.pem`, `.env` or other secrets through it.

All Teleport routes require `Authorization: Bearer <seat key>` matching `SEAT_KEYS`, including both key forms used during rotation. There is no listing endpoint. Any authenticated fleet seat can upload, download or delete a bundle by its id.

| Method | Path | Result |
| --- | --- | --- |
| POST | `/teleport` | Streams the raw request body to disk and returns `201 { id, sha256, bytes, expiresAt }`. Optional `X-Teleport-Sha256` must match the uploaded bytes, otherwise `422` and the upload is deleted. |
| GET | `/teleport/:id` | Streams the bundle with its sha256 in `X-Teleport-Sha256`. |
| DELETE | `/teleport/:id` | Deletes the bundle. Delete it immediately after the receiver verifies and unpacks it. |

Bundles are stored in `$MESH_DATA_DIR/teleport` (default `/data/teleport`). The maximum size is 100 MiB; larger uploads get `413`. Bundles expire after 24 hours and are removed by a timer and on access. `TELEPORT_MAX_BYTES` and `TELEPORT_TTL_MS` can lower these limits but cannot raise them. The relay shares the board volume, so it also caps the total it holds, stored bundles plus in-flight uploads, at `TELEPORT_MAX_TOTAL_BYTES` (default 1 GiB, hard ceiling 4 GiB); an upload that would cross it gets `507`, checked on `Content-Length` before any write and again as a chunked upload streams. At most `TELEPORT_MAX_UPLOADS` uploads run at once (default 3, hard ceiling 8); more get `429`. Authenticated uploads may take up to five minutes; other routes keep the server's 30-second request timeout. Logs contain transfer metadata only.

## Earpiece beat clock

`GET /clock` and `POST /clock` carry the Earpiece beat clock (0xRayAI/xray#607, Pass 1). State is the latest snapshot plus the last 32 updates. Each accepted beat is saved to `live/earpiece-clock.json` under the data dir (atomic tmp + rename), and on boot the server restores it, falling back to the newest `earpiece_clock` row in the events archive, so a restart or redeploy keeps the current track (#235). `live/clock.json` stays the separate timed-run clock snapshot. Accepted beats also append compact `earpiece_clock` rows to the events archive for Replay (#231). Clock ticks never add inbox lines or fire `SEAT_WEBHOOKS`.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/clock` | `200 { ok, state, ring, wave, updatedAt }`. `?sinceTick=<n>` returns only ring entries with `tick > n`. Before the first update, `state` is `null` and `ring` is `[]`. Open in public mode; on a gated board (`LIVE_PUBLIC=0`) it needs a seat key or a session. |
| POST | `/clock` | Records one beat. `sound`'s `SEAT_KEYS` key (either rotation key) or the owner `X-Live-Ingest` header. `200 { ok, state }`, `401` unauthenticated, `403` any other seat, `400` invalid JSON or schema, `413` over 4096 bytes. |

A beat carries `bpm` (20..300), `meter` (`"4/4"`), `bar` (>= 1), `beat` (1..numerator, at most 32), `section` (`intro|verse|build|drop|break|outro`), and `playing`, plus optional `kick`, `drop`, `positionMs`, `wave` (at most 32 chars, otherwise the current board wave), and `syncopation` (`{ accents, offbeatRatio, phase }` only). The server assigns a monotonic `tick` starting at 1; a client `clientTick` or `tick` is kept as `clientTick`. Raw audio and URL fields (`audio`, `pcm`, `wav`, `url`, `clipUrl`, `stems`) are rejected with `400`. Optional `youtubeUrl` (at most 128 chars) is accepted only as `https://youtu.be/<11-char-id>` or `https://www.youtube.com/watch?v=<11-char-id>` (also `https://youtube.com/watch?v=<id>`), with an optional `t` or `si` query that is dropped; the stored value is normalized to `https://youtu.be/<id>`. Other schemes, hosts, fragments, and malformed ids are `400`. Optional `title` is a plain string of at most 80 chars; when a YouTube link is stored and `title` is omitted, the board label is `Now playing`. The board shows a compact Earpiece pulse while the latest beat is `playing`. The current track stays until a newer `POST /clock` replaces it or a beat with `playing: false` stops it; there is no age timeout in Live or Replay (#235). Beat phase is measured against the server `Date` header so a skewed viewer clock does not shift it. The pulse pulses the accent bars at `60/bpm` between polls, and links the track with a normal anchor.

`POST /clock` already starts the CoS timed run for a clock seat (`BIFROST_CLOCK_SEATS`, default the coordinator). That behavior is unchanged: a clock seat's `POST /clock` still starts the run, and an empty-body `POST /clock` keeps the old responses. A beat is a non-empty JSON body from `sound` or the owner.

## Tests

Node 24.22.1:

```bash
npm test
```

That runs the Dockerfile copy check, the collector guard, and the `/healthz` checks.

## Deploy

Forge connects the burst-live service to this repo after critic PASS on the SHA. Do not run `railway up` from a laptop. `deploy.sh` refuses.

## Roster

A chip is a key of `fleet.seats`. `product_nodes` may also appear (CloudAgents). Until that seat map exists, the configured strip stays. A seat with no signal for 7 days is dormant, not a live slot.

Seat ids come from `collector/fleet-roster.json` `seats`. `LIVE_SEAT_IDS` (comma list) replaces that list. `builder` and `builder-cloud` stay kit plumbing and are not board seats. The canvas, the roster chips, and `GET /healthz` `seats` all use that same list. Parked seats stay on the chip strip and off the canvas. `outside` seats stay on the canvas.

The coordinator, operator, and reviewer are resolved in this order: `LIVE_ROLE_COORD`, `LIVE_ROLE_OPS`, `LIVE_ROLE_REVIEW`; then `collector/routing/inbox-roles.json` `seats.coord` / `seats.operator` / `seats.reviewer` when that row has a seat and is not off; then a roster role whose text is `chief of staff`, `coordinator`, `eng primary`, `operator`, or `reviewer`. An unmatched role is empty. `POST /fleet-mode` with a seat key has to be the coordinator.

`GET /healthz` is open. `seats` is the fleet's seat ids, in roster order (or `LIVE_SEAT_IDS` order). It is strings only: no keys, no logins, no webhook URLs. A setup check is `GET /healthz` and a comparison of `seats` to the fleet. The fields `arch1_launch` and `arch1_inbox` are present only when `arch1` is one of those ids. The stats strip adds the arch1 backlog column only when the feed includes that number.

The owner node is `LIVE_OWNER`, otherwise the `owner-name` file. The page title is `site.json` `name` and `title` (`LIVE_SITE_NAME` and `LIVE_SITE_TITLE` win). Names in `site.json` (`name`, `node`, and host values) are the board, not canvas nodes. `config/layout.json` is optional and is the only layout file that is read. `config/layout.example.json` is not. Portraits are `<seat-id>.png` files. `LIVE_AVATAR_DIR` selects that directory. When it is unset, `config/avatars` is used if that directory exists. The public tree ships none.

## Working lights

A push, merge, or review lights that seat on the mesh for `LIVE_TURN_OPEN_MIN` minutes (default 20). The actor has to be in `collector/fleet-nodes.json` or the login on `collector/routing/inbox-roles.json`. `arch10x[bot]` is Arch1.

An outside seat whose GitHub login is not in that map does not light from a merge. That seat posts `live-inbox <seat> --turn start` when the burst starts and `--turn end` when it stops.

## Station nudge

The live scheduler is the board process, not launchd. Each minute the server checks the clock. Inside the window it posts one inbox line, `nudge:station:<seat>:<Chicago date>`, for each station seat. The sentence is `Run station and re-read OP-PROC`. The window is weekdays, America/Chicago, from 7:30 through 17:30. 18:00 stays quiet. A second pass in the same Chicago hour does not post again. A later hour the same day updates that row. An inbox that already has work still gets the line; the queue keeps it behind the head.

Station seats are `STATION_SEATS` when that variable is set. Otherwise they are the roster `station` array when `LIVE_SEAT_IDS` is unset. Otherwise they are every fleet seat except parked seats. Kit plumbing is never nudged.

`STATION_NUDGE=off` stops the tick. `STATION_NUDGE=on` forces it. With the flag unset, Railway posts and a test bind (`PORT=0`) stays quiet. The launchd plist in the xray tree is a template and is not loaded.

## This deploy (0xRay)

The committed `collector/fleet-roster.json`, `collector/fleet-nodes.json`, `collector/routing/inbox-roles.json`, and `collector/site.json` are this fleet. Leave them in place and the board still has these seats, the coordinator on blinky, the operator on forge, and the reviewer on critic. `station` on the roster is `forge`, `critic`, `blinky`, `arch1`, which is the previous station tick. `arch1_launch` and `arch1_inbox` stay on `/healthz` because `arch1` is in that roster.

The committed `config/layout.json` keeps the previous canvas, aliases, and wordmark, and gives lookout 🔭 and rivet 🔩 glyphs (those two seats are on the live `LIVE_SEAT_IDS` list; they are not in the committed roster yet). `config/avatars` holds the portraits and is served when `LIVE_AVATAR_DIR` is unset. `LIVE_OWNER` should be `Blaze` (or write `Blaze` in `owner-name`; the committed file is `owner`). `LIVE_AVATAR_DIR` overrides the portrait directory. Without `config/layout.json`, seats still draw, on a generated ring, with no Coord alias and no wordmark. Without portraits in that directory, seats use the letter badge or a glyph. `STATION_SEATS` overrides the roster `station` array. `LIVE_ROLE_COORD`, `LIVE_ROLE_OPS`, and `LIVE_ROLE_REVIEW` override the routing file and the roster role text.

No secrets belong in this tree. Roster and site mode are the committed JSON under `collector/`.
