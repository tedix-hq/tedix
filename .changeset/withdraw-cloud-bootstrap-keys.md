---
"@tedix/cli": minor
---

Withdraw cloud bootstrap keys. `tedix agent mint` is gone, and `tedix agent start` no longer enrolls an agent from `TEDIX_AGENT_KEY`; enroll from a signed-in owner's terminal instead. The API refuses to create bootstrap keys and rejects any that remain. Agents with a stored API key or their own machine identity keep working. `tedix agent status --json` now reports `credentialKind` as `aih_m2m`, `api_key` or `session_only`.
