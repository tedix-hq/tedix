---
"@tedix/cli": patch
---

The dispatcher remembers an exhausted Attempt limit until the Work changes or another Attempt is granted. Other Work can continue through the queue without another readiness check for the held item.
