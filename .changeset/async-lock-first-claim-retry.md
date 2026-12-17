---
"@tedix/cli": patch
---

The async file lock now recreates its folder and retries the first claim when an idle-lock cleanup removes the folder just after it is created, so a concurrent session-scope write is no longer dropped.
