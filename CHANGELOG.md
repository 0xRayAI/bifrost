# Changelog

## Unreleased

- Added the authenticated Teleport relay: POST /teleport, GET /teleport/:id and DELETE /teleport/:id stream bundles through MESH_DATA_DIR/teleport, with sha256 checks, a 100 MiB cap and deletion after at most 24 hours. 0xRayAI/xray#1559

- An open issue whose latest trusted engineering receipts PASS and say Dist HOLD no longer keeps a wave active or gets picked as wave work. The wave ends, Critic gets the normal confer line, and the next wave takes actionable backlog. The GitHub issue stays open and nothing is published. #202
- Delivered non-code requests leave their wave without a formatted ## Packet handoff, while the GitHub issue stays open. A held wave with no card progress for the tripwire window escalates once to Critic. A receipt that reports a hold no longer resolves a card because it mentions an earlier fix. #200

## 1.1.0 — 2026-12-17

- `SEAT_KEYS` accepts two keys per seat for zero-downtime rotation and fleet cutover: `"<hex>"`, `["<primary>", "<secondary>"]`, or `{"primary": "<hex>", "secondary": "<hex>"}`. A single string works as before. Each hash must be 64 lowercase hex; a malformed hash is dropped, and an array with more than 2 items is rejected. A seat with no valid hash has no key. One helper checks all three seat-key checks (inbox, `POST /activity`, `/emit`). `SEAT_WEBHOOKS` stays single-target.
- A shed nudge or station line is acked by the sweep. It is not put back on the queue. Open work lines are still unshed (#71).
- The wake filter docs name the roster `retest` list. A seat on `retest` wakes on every merge line even when it does not own the card. The key is opt-in, the committed roster leaves it empty, and each listed seat costs one wake per fleet merge. Follow-up to #141. #156
- `POST /activity` returns the stored line `id` for every accepted kind, not only `prompt`. A caller can tell which line was written. A cloud finish that folds into a running line stores nothing and still returns `{ok:true}` with no id. #137
- A ping whose two ends are the same node is a ring on that node. A ping between two names the board does not draw is now a ring on GitHub. Before, it was drawn as a hop from GitHub to Railway. #139
- The wave seed counts a settled card that has left the board as closed, and the image ships `house/` so a shipped seed is read first. When every seeded wave is done, the board raises one next-seed plan card for the coordinator to write the next seed. After that replan it expires, and the schedule stays quiet. #145
- A seat may post a station reminder through `POST /inbox`. `from` must be the posting seat, and the seat named in the id is the one woken, which may be another seat. That line wakes the seat it names, because station lines skip the own-actor check. Only the exact reminder shape is accepted. #143 #169
- One helper, `isStationWake`, decides whether a line is a station line. The wake filter, the wake gate, and the woken-item key all use it. #143
- The arch1 launch check reads a board handoff as a real packet. The board posts a ready handoff as `type: packet, kind: ready` (and the same for critic_fail), and the check only accepted `type: ready`, so it returned early on every handoff even after #162 started calling it. Follow-up to #111.
- Cards can carry an optional `lane` and `handoff_to`. Lanes are product, growth, knowledge, intake, credible, and budget. A card with no lane uses `product`, or the lane mapped for its owner in `collector/card-lanes.json` (or the file `CARD_LANES_FILE` names). A later card row that leaves those fields out keeps the earlier values. The board has a By lane button next to By agent, and the status columns stay under each lane. #147
- A handoff is routed to the next seat, not back to the seat that sent it. Acking a merge handoff no longer needs a review link. #159
- The archive keeps a prompt's room. The public board feed and an unauthenticated `/history` read leave the room out. A `/history` read with a seat token still gets it. #140
- The login page shows the board favicon. `/favicon.ico` and `/favicon.png` load before login when the board is password-gated. #135
- CI runs `npm test` on pull requests and on pushes to `main`. #164

## 1.0.3 — 2026-12-07

- A seat whose last wake failed is tried again 15 minutes later. Before, a paused-then-resumed routine stayed marked unreachable, so every line escalated away and the seat was never woken again (forge from 2026-11-24). `WAKE_PROBE_MS` in wake-gate.mjs. #154
- Config portraits and the layout canvas are served by default, so custom seat avatars load on the board. #153

## 1.0.2 — 2026-12-04

- The superseded-review fixture stays inside the seven-day inbox window. A save drops a line older than seven days. The review stamps were 2026-11-18, so the sweep that acks an old head also dropped the current-head review. #136
- The fleet board's resident set is the live window. The collector keeps the newest window plus cards still on the board, and shrinks an oversized store in a short-lived process so the long-running heap never parses it. The feed read keeps that same window. A feed file over 8 MiB is not parsed on the server heap. #148
- Repo collectors run one at a time. One repo is polled, its events are spilled, and that store is released before the next. The merge uses that list in place. A `deploy_pending` that a later commit already closed keeps that proof, so it does not show up as a new stale gap. #149

## 1.0.1 — 2026-11-30

- `/healthz` reports `version` from this package and `sha` from `RAILWAY_GIT_COMMIT_SHA`. A value that is not 7 to 64 hex characters is an empty string. xray#1247
- The header mark follows dark and light. A fleet can pass `logoDark` and `logoLight`.
- The date above the mesh is gone. The clock under the mesh stays.
- The legend shows a work dot, a person circle, and a link square.
- A turn says working or finished. It does not say started.
- The Mesh fold is gone. The roster stays. Seen and working sit on the mesh.
- A seat on the ring no longer covers the owner. The top of the ring stays the owner. The bottom stays Railway.

## 1.0.0 — 2026-11-25

- First tagged release of the live board. Pin `v1.0.0`. bifrost#113
- A prompt can name its receiver. The owner name draws on the mesh. A prompt that names `owner/repo#n` lands on that card. The archive keeps the note. A seat token can read `/history`. A queued ready line still gets its card. A closed needs_human line does not re-arm. A pull that closed without merging is settled, not stored as a review. A reviewer handoff does not take the card. Wake health reports the last wake time, and only an HTTP 400 that says disabled is a paused routine. Refs xray#1263, bifrost#111, bifrost#107, bifrost#104, bifrost#103, bifrost#99.
- A closed nudge leaves the inbox. Seat activity that names a live card becomes a beat on that card when the seat is tied to it, and that beat closes only the posting seat's nudge. A down seat's card nudge, line nudge, missing handoff, and stall wake move to the next live seat. A seat can mark itself offline with turn action `offline`. An acked handoff stays closed after its card ages off the board. Close and reopen share one board write. Refs bifrost#127, bifrost#114, xray#1045.
- A seat that does not answer, or whose wake webhook is disabled or cannot be reached, escalates. Forge falls through to arch1. Any other seat falls through to forge, and to arch1 when forge is down too. The line moves to that seat's inbox, and a next seat that has a webhook is rung. A dropped connection (`UND_ERR_SOCKET`, `ETIMEDOUT`, `ENETUNREACH`, `EHOSTUNREACH`, `EPIPE`) counts as unreachable. A nudge does not escalate, and arch1 is the end of the chain. A delivered wake is still not presence.
- A read-only feed key (`FEED_READ_KEY`, a sha256 hex) opens `GET /v1/events` and `GET /v1/roles`. It is not a seat. The same bearer does not resolve in `seatOf`, and those routes never call `touchSeat`, so a feed read does not mark anyone present. `/v1/events` is `{cursor, events}`, or a `since` delta, with private repo names and titles masked the same way as the login feed and with no fleet. `/v1/roles` is `{seat, role}` from the deployed roster. A seat key, a session cookie, and a missing key are 401.
- A fresh fleet shows and wakes only the seats in `collector/fleet-roster.json` (or `LIVE_SEAT_IDS`). The page sources, the public avatar tree, the `LIVE_SEAT_IDS` fallback, the coordinator / operator / reviewer defaults, and the station tick no longer name a team. `GET /healthz` `seats` is that id list with no password, and `arch1_launch` / `arch1_inbox` are present only when `arch1` is in the fleet. xray#1245 xray#1242
- The board says what the picture means. The clock says Central time. A fleet image can replace the 0xRay mark. The header credit is small: bifrost by 0xray.
- A line nudge keeps the original `t_ct` and writes the nudge time on `nudged_at`. A head change emits `pr_commit` when the author has no GitHub user, and when a newer update is the first time a stored pull shows a head. A needle hit and a review request land with `ask: true` and can wake. A new head still does not. Lines already stored are not re-filtered. #121 #122 #123
- A throw from the station tick is logged. The next minute still runs.
- One login, alias, or `@handle` claimed by two seats is a startup warning and a `conflicts` array on `GET /routing`. The process still boots. The first seat in the map keeps the claim. `wake_filter.reviewer_on_new_head` wakes a reviewer once per pull head and stays off.
- A board ready handoff (type `packet`, kind `ready`) on the current head wakes the seat it is addressed to. Its kind is `ready`, so the filter's `packet` rule never matched it. A queued ready handoff (the seat is busy) still offers its wake; busy sets queue position, not the wake. A head the card moved past is still dropped, the author's own line still skips, and a delivered line wakes once. #108
- A review or `critic_fail` line on a sha the card head has moved past, while the card's verdict is stale, is settled: it leaves open work, stops line-nudging the author, and a `review` line is acked by the board sweep. A review at the head stays. #108
- The collector's `green head returns to critic` line wakes critic once Actions has cached an all-green run list for that full sha, and is remembered like `CI green on current head`. A partial green from the collector still stays quiet. #108
- The Actions-runs retry counts the first arm and each timer retry. A burst of check events on one pending head no longer spends the 30-try cap and drops the head before CI finishes. #108

- `/healthz` `wakes` reports `disabled` when the last attempt was a paused routine (HTTP 400, automation disabled), and `stale` when a fail is older than 6 hours, instead of leaving a sticky `fail`. #105
- A later line nudge updates the existing inbox row in place (same id, bumped level, nudge time on `nudged_at`). It does not append a second line. It does not rewrite `t_ct`. Once the fired set holds that line's key, L2 and L3 of the ladder do not wake; that is intended. The key is dropped when the line is acked or the card closes, so later stale work on the same card can fire once more.
- After the #83 wake filter, two holes still rang seats. A later line nudge copied a board-only GitHub line (a new-head heads-up, a push, a deploy) and prefixed `nudge L1:` on the reason, which the filter treated as an act-now signal. The stall clock also minted a new `clock:<started_at>` id on every run, so one stale line (a #1082 breaker, for example) could wake the seat over and over, and the title counted those clock lines as open work. A stall now fires at most once per card or line id and the title count matches the unacked work inbox. A `needs_human` line to a seat wakes once per card; a line addressed to a human does not wake a bot. Part of 0xRayAI/xray#942.


- A seat is not woken for a GitHub event whose actor is that seat's own App or bot login. The line is still stored, and other seats still wake. Packet R still rings the opener. xray#1060
- The wake breaker (the comment count and the pause on a repo#n) is written to the live volume and reloaded on boot, so a redeploy does not clear it. xray#979

- A quiet pass still leaves the event document in place when the board signature matches. A card change with the same events rewrites the document, then writes a beat that carries `board_sig` and no board body. `updated_ct` and `closed_t` do not force that rewrite.
- The stall clock moves on a board event or an ack. CI, deploys, health, X, and seat presence do not reset it. A still board wakes once and waits for the next move. A nudge line is that wake. `POST /clock` starts the same run, including an empty board. Weekly burn still keeps the empty wake quiet.
- The collector writes the watchdog beat at the start of a pass, and the stall window defaults to 270 seconds. A pass of about two minutes is no longer inside ten seconds of the kill. #65
- One nudge record per card. A later L3 updates that record and does not add an inbox line or wake the seat again. `POST /inbox/<seat>/postpone` keeps the line off the queue head until the card reaches a later phase. The board sweep acks a previous-day station line, a nudge whose card is closed, and a comment on a closed issue or pull. `--upto` still acks a prefix the seat names. The station id is the Chicago date. Shed age at or past `BIFROST_SHED_TTL_S` is acked, and that TTL caps at 7 days.
- Packet R files that seat, including the opener, once inside 48 hours. A dead assignee token stops writes for this process and does not finish the 14-day walk. The open-card refill does not replay routes a seeded volume already refused. The assignee latch remembers every 4xx except 401, treats 401 as a dead token for the process, and leaves a network miss unremembered. The server mints the assignee token and redacts it on collector logs.
- The manual says `GET /archive` takes the `ARCHIVE_KEY` bearer, `GET /fleet-mode` is open, and `POST /fleet-mode` takes the ingest secret or the coordinator seat key. `stalled` follows the accepted clock. `unreadable_repos` lists names, masked only when the site is gated. The card does not store gates. Rollback stays `house/live/app/rollback.sh` on the xray tree.
- A quiet pass writes a clock file and leaves the event document in place. The clock file omits the board. A clock file over 2 MiB still moves the health clock and is not parsed. `card_age` is reported and does not change `ok`.
- A shed inbox row whose card is already closed or merged is acked. A still-open shed row is unshed back into the queue, keeping its original time. Shed rows at or older than `BIFROST_SHED_TTL_S` (default 24h, capped at 7 days) are acked. The sweep runs at boot and on the governor tick. #69
- A line marked shed is never the live head, including the rank-2 fallback. A ready handoff still leads a same-card tip. xray#823
- An unassigned issue wakes arch1 when forge is dark, and forge otherwise. xray#815
- A newer merge tip on the same pull is the live head. An older tip on that pull does not stay in front. A ready handoff still leads. xray#813 bifrost#39
- A new issue open leads an older parent tip. A passed parent stays shed, so later tips on that card do not take the head. xray queue twin.
- A green head that is still critic's posts one ci_pass line to critic. That line rings the chat. A pass on that sha does not. xray#806 bifrost#32
- The roster lists `fleet.seats` plus `product_nodes` only. A seat with no signal for 7 days is dormant.
- The roster calls a 15-minute sighting seen, not active. Working is the same bit as the mesh light. A prompt with no card name does not spin every card.
- A push, merge, or review lights the mapped seat for the turn window, including an Arch1 merge after the card closes. An outside seat missing from the GitHub actor map still needs `live-inbox --turn start/end`.
- `fleet.cloud.last_ct` follows the same cloud launch and finish lines as `cloud_agents`. A finish moves `last_ct` to that time or later, and `open_agents` is empty when nothing is running.
- The mesh keeps a CloudAgents node. A non-empty `open_agents` lights it. An empty list leaves the node with `last_ct`. Seat working on the canvas uses the same bit as the roster chip.
- The board tick is the station-nudge scheduler. Weekday half hours 7:30–17:30 CT post `nudge:station:<seat>:<hour>` for the fleet's station seats, even when the inbox already has work. The queue still holds that line behind the head. The launchd plist is not loaded.
- An outside seat's stall card follows that seat's comment, push, or close on the card. A prompt with no working_on still does not spin every card that seat owns.
- Sync the live app to xray `house/live/app` at `f2008613`. A critic ready or green head rings the owner's chat after the inbox wake. The image COPY list includes `chat-doorbell.mjs`. Chat keys stay in env.
- Sync the live app to xray `house/live/app` at `bc0a635e`. A card spins only when a seat's working_on names it, or a running cloud row is bound to it. A prompt pulse with no working_on does not spin every card that seat owns.
- Sync the live app to xray `house/live/app` at `a0090056` (includes the Arch1 backlog tile). `/healthz` keeps `arch1_inbox` `{open, head, backlog}`. Collector modules are recommitted from that tree's assemble sources. `arch1_launch` stays off.
- The board shows Arch1 backlog depth before open now. A card that already has an L3 does not get another while that backlog is open. #731 #768.
- A missed /healthz makes the supervisor exit 1 so ON_FAILURE replaces the one replica. The replica pid is not SIGKILL'd. The collector is not signaled for that miss.
- The board header says Refreshed for the page pull. The light says Last activity for the newest GitHub event.

## 0.1.0 — 2026-10-22

- First tree. The live app is the repo root, copied from 0xRayAI/xray main `b49fe24cdfbc85126af3337a7e4f129c4e1a9d2f` (`house/live/app`). That path matches this commit on main.
- Collector modules are committed (`house/live/feed` assemble set plus `house/live-mesh/fetch_feed.py` at `collector/upstream/fetch_feed.py`). A clean checkout satisfies the Dockerfile guard. There is no assemble step.
- Railway root is `/`. The health route is `/healthz`.
- xray `house/live` is unchanged. The pointer lands after this SHA is the tree Railway builds.
