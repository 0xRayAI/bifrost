**Milestone / Gate:** Post-`5.0.0` backlog (do not block or bloat `5.0.0` release).
**Vetted by:** 0xRay Voice, Forge, Critic (unanimous PASS, Sun Dec 27, 2026).
**Sources:** `/workspace/lookout-suit/digest-2026-12-27.md`, `/workspace/lookout-suit/alpha-confer-2026-12-27.md`, Dec 26 multi-model write/review thread (`https://x.com/xianghu73574129/status/2136756380875022610`), Kyle Kane 3-bot starter (`https://x.com/kylekane/status/2137128208151584922`).

### Goal
Provide a 5-minute Day-0 standalone 2-seat local-first Bifrost starter (builder + independent reviewer) that lets developers stand up a two-agent review loop immediately and upgrade cleanly to the full Agent Fleet by adding seats.

### Scope Guardrails (Critic)
- Thin config/template reusing existing `grok-bot` + `bifrost` primitives.
- **No forked server code** or parallel board implementation.
- Must remain local-first on Day 0 and upgradeable to Agent Fleet without re-architecting.
- No automatic public listing/submission or routine creation without owner GO.

## Packet
raci: R=forge A=critic

