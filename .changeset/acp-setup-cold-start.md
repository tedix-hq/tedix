---
"@tedix/cli": patch
---

OpenCode and other ACP runners no longer fail a task when the agent is slow to start on a busy machine. Reopening a session for its first turn now has the same two-minute setup budget as creating it, and a reopen that runs out of time is tried once more in a new process. When setup still times out, the error lists how long each setup step took.
