---
"@tedix/cli": patch
---

The runner retries a push once when its lane credential expires. If authorization still fails, a session credential expires during execution, or the provider rejects sign-in, the runner posts a blocker on the Work and records the authentication failure on the expired Attempt.
