---
"@tedix/cli": patch
---

When an agent ends without a final result, the dispatcher tries to push its clean retained Work commits once. If the commits reach main, the Attempt settles as landed and awaiting verification.
