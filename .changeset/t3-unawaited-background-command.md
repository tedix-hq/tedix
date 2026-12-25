---
"@tedix/cli": patch
---

A T3 run whose answer already declares its result now settles even when a background command it never waited on is still listed. Work the agent waits on with `t3_background_wait`, such as a queued push, still holds the result.
