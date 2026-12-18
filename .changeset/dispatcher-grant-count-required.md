---
"@tedix/cli": patch
---

The dispatcher refuses a ready-Work page whose rows lack the granted retry count instead of starting from it, so a retry an owner grants is never hidden behind a stale Attempt limit.
