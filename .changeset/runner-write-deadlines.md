---
"@tedix/cli": patch
---

Runners now start the timeout for progress updates and settlement when they send the request. A stalled progress update no longer delays the final message check or holds up settlement.
