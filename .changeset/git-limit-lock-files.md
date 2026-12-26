---
"@tedix/cli": patch
---

Let a Git command that reaches its time limit remove its lock files before the runner stops it, so the next Git command in that checkout is not blocked.
