---
"@tedix/cli": patch
---

`tedix channel` now receives MCP ledger events by push: when the gateway offers `events/stream`, the channel holds one SSE response and each `notifications/events` frame delivers immediately instead of waiting on the next poll. Gateways without the method answer `events/poll` as before, and a dropped stream resumes polling from the last delivered cursor, so no event is lost between transports.
