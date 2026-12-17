---
"@tedix/cli": minor
---

Use OpenCode 2 and the current Tedix storage layout. The host agent no longer moves old data, cache or dispatcher folders at startup. Update plugins so Stop events go to the stop hook.

Use the standard `traceparent` header for request tracing.

Before upgrading, migrate shared agent profiles to version 2 with the previous CLI and drain old runners. The new CLI only opens version 2 profiles and no longer provides `agent migrate-store`.
