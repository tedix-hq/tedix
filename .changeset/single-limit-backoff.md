---
"@tedix/cli": patch
---

One usage-limit failure no longer backs a lane off for days: a first failure whose message names no exact reset waits only for the provider's next window reset or about an hour, a fresh native reading still above the near-limit clears a recorded limit backoff, and a backoff more than 12 hours away shows its date instead of only a clock time.
