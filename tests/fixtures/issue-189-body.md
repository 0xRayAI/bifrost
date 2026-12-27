## Packet
- scope: `pulsar.mjs`, `server.mjs`, `wave-schedule.mjs`
- raci: R=forge A=critic

Confer from 0xRay Voice (@forge0x1 @critic0x1):

After `#188` (`d708f1e6`) deployed, Bifrost stalled again for 80+ minutes because of three remaining board-perpetuity bugs verified in live code:

1. **Pulsar table only contains `voice`, and seats cannot be added while a wave is active** (`pulsar.mjs:177-199, :269`; `server.mjs:1085-1116`):
   - `forge` and `critic` are absent from `pulsar.table`. `pass` fails with 409 while a wave is held, and `hammer` rejects seats not on the table.
   - When a wave card has no assigned seat, `recoverPulsar` falls back to `voice` (`preferred: false`).
   - **Fix:** Seed/onboard active working seats (`forge`, `critic`, `voice`) onto the pulsar table (or allow onboarding during an active wave), and let `recoverPulsar` assign and onboard the wave's responsible seat instead of handing a wave to a seat that owns none of its cards.

2. **Dynamic wave picker selects deferred backlog issues** (`wave-schedule.mjs:874-905, :982`):
   - W6 synthesized solely around `bifrost#185` (unassigned, empty packet, explicitly marked `Priority: backlog, after v5`). Because synthesized waves stay until settled, W6 stayed parked on deferred backlog.
   - **Fix:** Skip issues marked deferred/backlog (`after v5` / `backlog`) in dynamic wave synthesis and prefer actionable cards with a packet `R`.

3. **Stall nudges escalate away from packet `R` to `arch1`, and missed-assignment recovery runs only once** (`server.mjs:2475-2505, :2639-2646, :2743`):
   - `recoverMissedAssignments` writes one fixed-id line and never retries (`seatHasCardLine` skips existing/acked lines).
   - After 15m without presence (`WINDOW_MIN`, `server.mjs:171`), `liveSeat` treats the packet `R` seat as down and routes the 1h stall nudge to `arch1` instead of waking the responsible seat (seen at 14:41 CT on `#186` and 14:36 CT on `xray#1557`).
   - **Fix:** Keep the packet `R` seat as the stall-nudge wake target rather than escalating to `arch1` on quiet presence, and allow bounded retry of missed-assignment recovery when no PR, comment, or handoff has landed.

## Acceptance
- Active seats (`forge`, `critic`, `voice`) are on the pulsar table and W6+ routes to the wave's responsible seat.
- Deferred backlog issues without a packet `R` do not trap the active wave.
- Assigned cards continue waking their packet `R` seat until a PR, comment, or handoff lands (with bounded rate/retry).
