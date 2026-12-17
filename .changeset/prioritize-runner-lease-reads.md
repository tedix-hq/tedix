---
"@tedix/cli": patch
---

Reuse a gateway connection for runner lease checks and keep heartbeat file writes off the lease worker's event loop. Lease checks have their own bounded read queue.
