---
"@tedix/cli": patch
---

Keep failed, cancelled and deferred runner Attempts failed when only an earlier Attempt's commits are on main; rewrite the outcome only for commits this Attempt landed beyond its base.
