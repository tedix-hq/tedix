---
"@tedix/cli": patch
---

When a heartbeat conflicts, the CLI stops the run and forgets the rejected Attempt so later hooks cannot keep sending heartbeats for it.
