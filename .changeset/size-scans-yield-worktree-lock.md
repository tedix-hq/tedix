---
"@tedix/cli": patch
---

Runs on a busy runner no longer wait 20 minutes for a checkout. Each runner measured the size of every run folder, dependencies included, in one uninterrupted pass. While it did, it could not take or release the shared worktree lock, so every other runner's checkout waited behind it. Size scans and storage cleanup now pause often enough for the runner to keep up. A lock held for more than 2 seconds is logged with the operation that held it, and a slow checkout names the process it waited for.
