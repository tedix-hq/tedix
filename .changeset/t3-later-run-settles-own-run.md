---
"@tedix/cli": patch
---

Settle a T3 runner Attempt from its own run when the provider starts a later run on the same thread, for example after a background task finishes. The dispatcher waits for the later run to stop, then reads the Attempt's own final answer instead of rejecting it with "T3 thread has a different latest run".
