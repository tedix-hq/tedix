---
"@tedix/cli": patch
---

An idle lane run now checks for messages and Changes requests every 15 seconds instead of once a minute, so a viewer's Changes request on a waiting claude-code or thread-host run is answered within 30 seconds.
