---
"@tedix/cli": patch
---

When the multi-agent app is too busy to answer after a task's own retries, the runner now pauses that tool briefly and tries the task again on the next pass. It no longer holds the task back for several more minutes as if its setup had failed.
