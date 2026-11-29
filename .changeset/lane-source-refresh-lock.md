---
"@tedix/cli": patch
---

Serialize the shared source refresh across parallel checkout preparations: two simultaneous admissions used to race the fast-forward of the runner's source checkout and fail on Git's index.lock or ref locks, deferring otherwise ready Work. Fetch and merge now wait their turn under the same cross-process lock the dispatcher already uses for worktree metadata; a genuine Git error or another process's lock still fails and backs off as before.
