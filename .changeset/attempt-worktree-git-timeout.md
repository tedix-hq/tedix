---
"@tedix/cli": patch
---

Git commands used to set up or clean up Attempt worktrees now time out after two minutes, so a stalled Git command doesn't leave the CLI waiting indefinitely.
