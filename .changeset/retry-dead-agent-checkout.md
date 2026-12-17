---
"@tedix/cli": patch
---

Let a fresh Attempt continue in the retained checkout when an agent process dies before reporting a result and its session cannot be resumed. The dispatcher still checks for a queued push or landed commits first.
