---
"@tedix/cli": patch
---

Dispatcher heartbeats and run-step posts keep using the session's cached
credential while the gateway still honors it, instead of waiting behind a
credential renewal. Heartbeats no longer fail with "Timed out waiting for this
session's credential exchange" while a renewal waits out the exchange rate
limit.
