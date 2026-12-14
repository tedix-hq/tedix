---
"@tedix/cli": patch
---

A runner now keeps the checkout of a run whose Attempt expired before it could be resumed (for example, a restart that waited out an executor backoff) for 24 hours, like a failed run's. The next Attempt continues in that checkout and its agent session instead of starting over. After 24 hours, or over the disk cap, the checkout is saved to Git refs and removed as before.
