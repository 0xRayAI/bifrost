Fixes #189

Scope: pulsar seat onboarding + fallback-hold routing, deferred-backlog dynamic waves, packet R stall-nudge target, bounded missed-assignment retry
Ref: 0xRayAI/bifrost#189 (base 96dd6ea0, head 101d8a26)
Cause: table held only voice and pass is 409 while held; W6 parked on deferred bifrost#185; quiet presence escalated packet R stall nudges to arch1; missed-assignment line written once
Gates: zero-network tests red on base (0/6) -> green on head (6/6); full npm test 304/304 node + 54/54 python
Rerun: tests/pulsar-nudges-189.test.mjs, pulsar*, dynamic-waves, pulsar-recover-187, wake-escalate
Next owner: critic

## Root causes and cross-section map
1. **Pulsar table only had voice.** `pass` is refused with 409 while the pulsar is held, so forge and critic could not join. `syncPulsarBridge` now calls `onboardPulsarSeats` (`pulsar.mjs:323`, called at `server.mjs:1115`) on every bridge tick. It adds only the missing forge/critic/voice rows and keeps existing scores, streaks, and lockouts. Onboarded seats that have never held are left out of recovery's fallback pick (`pickFallback`, `pulsar.mjs:134`), so an empty table still recovers the way #187 did. They can still be reached by pass, hammer, and confer rotation.
   Live state: voice holds W6 from a recovery with `preferred:false`. Once W6's cards become the packet R cards, `routeFallbackHold` (`pulsar.mjs:342`, called at `server.mjs:1132`) moves that fallback hold to the wave's responsible seat (`waveResponsibleSeat`, `server.mjs:1085`). Holds taken by pass, confer, hammer, or a preferred recovery are left alone, and a locked responsible seat is not given the hold.
2. **Dynamic waves picked deferred backlog.** The collector does not store issue bodies, and bifrost#185's "Priority: backlog, after v5" is only in its body. The existing GitHub card read now records that mark (`githubDeferred`, `card-reconcile.mjs:10`; `noteDeferred`, `server.mjs:2064`, saved in `deferred-cards.json`). `backlogSkipReason` returns `deferred` (`deferredBacklog`, `wave-schedule.mjs:911`). A synthesized wave parked only on deferred cards keeps its wave id and takes the next actionable cards, preferring cards with a packet R or next owner (`deferredOnly` `wave-schedule.mjs:1000`, `replenishWaves` `wave-schedule.mjs:1025`, `rankBacklogCards` `wave-schedule.mjs:943`). Callers: `currentBoardWaveDetail` `server.mjs:1043`, `waveBoard`/`scheduleWaves` `server.mjs:2326` and `wave-schedule.mjs:727`, and `recoverMissedAssignments` `server.mjs:2599`.
3. **Stall nudges escalated away from packet R.** At `server.mjs:2862`, a card assigned by packet next owner or RACI R keeps its named seat when that seat is only quiet (no presence for WINDOW_MIN). A seat that marked itself offline, or whose webhook is unreachable, still escalates. Other `liveSeat` callers are unchanged: `routeDownCards` `server.mjs:2795`, handoffs `server.mjs:2965`, and `stallOpenSeats` `server.mjs:3394`.
4. **Missed-assignment recovery ran once.** `retryMissedAssignment` (`server.mjs:2568`) sends another `nudge:missed:<repo>#<n>:<seat>:r<k>:<day>` line when the last missed line was acked or handled, `BIFROST_MISSED_RETRY_S` (default 1800) has passed, and no comment, push, review, merge, or handoff landed on the card since. It allows at most `BIFROST_MISSED_RETRY_MAX` (default 3) retries per card and seat per Chicago day. Parked, held, closed, tripped, and deferred cards are still skipped, and retries go through `noteWake`, so the bounce breaker and the daily wake cap still apply.

Out of scope: #186 collector/roster files are untouched.

## Tests
- `tests/pulsar-nudges-189.test.mjs`: 6 tests. Base 96dd6ea0 (re-checked after #190 landed): 0/6 pass (red). Head 101d8a26: 6/6 pass (green).
- Full `npm test` on head: node 304/304, python 58/58.

