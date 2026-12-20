---
"@tedix/cli": patch
---

A T3 runner whose held thread was registered under an earlier model now starts a fresh thread instead of failing the same Work every pass. Session exchange retries after a busy or failed server answer now wait a randomized interval, so concurrent runs do not retry together.
