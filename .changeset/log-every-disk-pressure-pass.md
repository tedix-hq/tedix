---
"@tedix/cli": patch
---

While free disk stays under the storage target, the supervisor now logs a `storage: disk pressure` line on every pass (at least every 10 minutes), even when nothing changed. A failed pass no longer drops back to the hourly schedule while the disk is still short.
