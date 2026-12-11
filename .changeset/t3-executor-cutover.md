---
"@tedix/cli": minor
---

The T3 runner is now called `t3` everywhere: in `supervisor-runners.json`, `TEDIX_AGENT_SESSION`, routing policies and Work assignments. The CLI no longer reads the earlier `thread-host` name, so update any runner entry or routing file that still uses it. Existing T3 dispatcher folders and agent principals keep their names.
