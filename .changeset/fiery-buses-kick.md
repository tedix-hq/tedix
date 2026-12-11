---
"@tedix/cli": patch
---

Runners retry failed or slow Work Attempt heartbeats while the lease is still valid. When a heartbeat reply is slow, runners start their next renewal sooner.
