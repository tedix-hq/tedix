---
"@tedix/cli": patch
---

Recover a saved agent result after the host reconnects. If the interrupted turn has no saved result, keep its checkout for retry and record a transport failure without sending the turn again.
