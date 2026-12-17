---
"@tedix/cli": patch
---

When a runner receives a request for work whose last attempt expired, it now checks whether it can restart immediately. Pending approvals and other holds still apply.
