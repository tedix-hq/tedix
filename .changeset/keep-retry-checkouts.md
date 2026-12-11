---
"@tedix/cli": patch
---

A runner now keeps the checkout of a run whose Attempt failed or was rejected for 24 hours, so the retry continues in it instead of starting from a fresh copy. Over its disk cap, the runner removes finished checkouts first and the ones a retry may reuse last. A checkout that is already gone is reported once instead of on every try.
