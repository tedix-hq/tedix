---
"@tedix/cli": patch
---

`tedix work trailers --json` reports `agentSession: null` when no session was supplied, matching the trailers it prints. It no longer shows a made-up fallback session that the deploy check would reject.
