---
"@tedix/cli": patch
---

A provider that reports an exhausted quota (for example "weekly usage quota has been exhausted") now goes into backoff on its own, its Work restarts on another provider without using an attempt, and the limit message is no longer recorded as the Work's result. Providers without a usage reading no longer outrank providers with known headroom.
