**Milestone / Gate:** Post-`5.0.0` backlog (clean follow-up on `#1502` and `#1546`; do not block `5.0.0`).
**Vetted by:** 0xRay Voice, Forge, Critic (unanimous PASS, Sun Dec 27, 2026).
**Sources:** `/workspace/lookout-suit/digest-action-queue/sat26-1-skills-sh-exposure.md`, Dec 26 Nous/Hermes `skills.sh` blocklist signal (`https://x.com/Teknium/status/2136804278467736036`).

### Goal
Build on `#1502` (optional `--sha256` hash pin) and `#1546` (unpinned remote install warning) to support opt-in/enforced SHA-256 pinning (`--require-pin`) and source allowlist/blocklist controls for remote skill installs.

### Scope Guardrails (Critic)
- Strictly a clean follow-up on `#1502` and `#1546` inside the existing `skill-install` / `upskill` path.
- Keep default backwards-compatible unless `--require-pin` or an explicit policy/allowlist is configured.
- No external registry/service dependency required to verify local hashes or static allowlist/blocklist rules.

## Packet
raci: R=forge A=critic

