---
"@tedix/cli": patch
---

Record a tedi's finished commit when its run ends, whether the runner published it or it waits for a review. When the sandbox for the checks breaks, the commit now waits and the runner tries again, instead of asking for a review.
