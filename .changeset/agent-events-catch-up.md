---
"@tedix/cli": patch
---

Runners no longer fail a run with "Agent event consumer fell behind". When the runner reads agent events slowly, it skips repeated activity and status updates it no longer needs and keeps every message, tool call, request and result.
