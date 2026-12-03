---
"@tedix/cli": patch
---

When the session exchange answers that it is rate limited, the CLI now waits for the next minute window (with jitter) and retries the same session instead of failing at once. Dispatchers renew thread-host credentials with two minutes left so a renewal that has to wait still finishes before the credential expires.
