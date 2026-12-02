---
"@tedix/cli": patch
---

A run whose machine slot could not be released on a busy machine no longer blocks its own next try; the release is retried until it succeeds.
