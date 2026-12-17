---
"@tedix/cli": patch
---

When a runner is re-enabled, the supervisor waits for the old machine tools process to exit before starting another. If the old process ignores the stop request for 10 seconds, the supervisor force-stops it.
