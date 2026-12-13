---
"@tedix/cli": patch
---

After a restart, runners check which Attempts are still live before sending heartbeats. If a session is missing, the runner tries to restore it once and saves unfinished checkout work if it cannot continue.
