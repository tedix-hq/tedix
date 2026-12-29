---
"@tedix/cli": patch
---

When a Mac comes back online, runners on it leave a task whose session lost its Attempt during the outage alone for 10 minutes, so the session can start it again. `tedix work create --only-executor` keeps a new task on the tool named by `--executor`.
