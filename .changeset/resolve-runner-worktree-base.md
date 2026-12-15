---
"@tedix/cli": patch
---

Dispatcher setup fetches `origin/main` again when the cached branch cannot be resolved. If the branch still cannot be resolved, setup reports the missing ref before creating a worktree.
