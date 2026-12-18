---
"@tedix/cli": patch
---

The runner no longer retries usage recovery for an Attempt the API permanently refuses, and skips Attempts admitted under an executor whose usage cannot be recovered.
