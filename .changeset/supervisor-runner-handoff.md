---
"@tedix/cli": patch
---

When the supervisor restarts, it adopts a verified runner on the current CLI or waits for earlier runners for that dispatcher to exit before starting a replacement. A runner that ignores the stop request is terminated after its drain window.
