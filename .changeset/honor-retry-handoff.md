---
"@tedix/cli": patch
---

When a task returns to a runner after an attempt expires, the runner now checks the new assignment before sending the task back to another runner.
