---
"@tedix/cli": minor
---

The X-API-Key agent login is gone. `tedix agent start` now signs agents in only with their own machine identity. On upgrade the CLI removes profiles in `~/.tedix/external-agents.json` that hold only a stored API key and have no machine identity; the next `tedix agent start` on that machine enrolls a new identity from your signed-in terminal. `tedix agent status --json` reports `credentialKind` as `aih_m2m` or `session_only`.
