---
"@tedix/cli": patch
---

Runs on a busy runner start sooner. When many runs prepared checkouts at once, each one checked the shared worktree lock in a tight loop. That slowed the runner so much that a finished checkout step held the lock for minutes, and runs waited up to an hour. Runs in one runner now wait their turn in memory, and only one of them checks the shared lock.
