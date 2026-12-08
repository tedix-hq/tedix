---
"@tedix/cli": patch
---

Post one routing hold note per Work revision, even when several dispatchers hold the same Work at once. `tedix work comment` accepts `--idempotency-key <key>`: the first comment with a key is kept, and later writes with the same key return it. A failed note write is retried on the next hold instead of being counted as posted.
