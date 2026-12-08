---
"@tedix/cli": patch
---

A runner that retries Work after a provider failure now reroutes it among the eligible routes in the same pass instead of keeping the failed route's model.
