---
"@tedix/cli": patch
---

Runners stop sending heartbeats and steps when Tedix rejects an Attempt as stale. The runner saves unfinished checkout work under `refs/lane-evicted` for recovery.
