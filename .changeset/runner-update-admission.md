---
"@tedix/cli": patch
---

Runners pause new starts and keep active Attempts alive for up to four minutes before a CLI update restart. The supervisor waits for runners to exit and records the wait in supervisor.log.
