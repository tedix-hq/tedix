---
"@tedix/cli": patch
---

A provider that reports an exhausted quota (for example "weekly usage quota has been exhausted") now goes into backoff on its own, its Work restarts on another provider without using an attempt, and the limit message is no longer recorded as the Work's result. Providers without a usage reading no longer outrank providers with known headroom. A quota refusal no longer uses a Work retry or its retry delay, waits until the reset time the provider states, and its reply stays in the lane log instead of the Work result. Provider balance prefers a route with a usage reading and room left over an unmeasured one.
