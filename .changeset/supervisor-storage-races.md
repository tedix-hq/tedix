---
"@tedix/cli": patch
---

Supervisor storage cleanup retries busy restore points on a later pass and no longer reports an error when another process has already removed a run folder.
