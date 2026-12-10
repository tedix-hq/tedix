---
"@tedix/cli": patch
---

Automatic updates no longer stay blocked by a leftover update lock. When the process that held the lock has exited, or the lock is older than 15 minutes, the updater takes it over, logs that it did, and installs the update.
