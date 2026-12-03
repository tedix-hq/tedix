---
"@tedix/cli": patch
---

Terminal Work cleanup now checks that commits are on remote `main` without updating the shared `origin/main` ref, so it can clean up while a runner is fetching into that ref.
