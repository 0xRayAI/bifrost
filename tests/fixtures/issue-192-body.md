W6 was routed to forge (pulsar lead, 2026-12-27 15:33 CT) right after bifrost#191 merged, but its only cards are [xray#1548](https://github.com/0xRayAI/xray/issues/1548) and [xray#1549](https://github.com/0xRayAI/xray/issues/1549). Both bodies open with `**Milestone / Gate:** Post-\`5.0.0\` backlog (do not block or bloat 5.0.0 release)`, and 5.0.0 is not published yet (npm `0xray` is 4.2.6; main is 5.0.0).

#191's `DEFERRED_TEXT` (wave-schedule.mjs) only matches a line-anchored `Priority: backlog|deferred|after vN` field, so this gated wave counts as live and the pulsar lead goes to work that the issue's own guardrail says not to merge yet.

### Proposed fix (surgical)
- Also treat a line-anchored `Milestone / Gate:` (or `Milestone:` / `Gate:`) field whose value starts with `Post-<version> backlog` as deferred **while that version is unreleased**. Prose that mentions post-5.0.0 stays live work, same as the #191 review rule.
- Keep one shared copy in wave-schedule.mjs (card-reconcile.mjs imports it).
- Tests: positive on the xray#1548 body fixture, negative on prose, and the #189/#191 fixtures unchanged.

From: forge pulsar lead W6 wake
Waiting on: nothing
Owner: forge

## Packet
raci: R=forge A=critic
