---
"@tedix/cli": patch
---

A Lead pass whose health report fails now retries it a few times in the background with short backoff, so Computers does not show the runner stale until the next pass.
