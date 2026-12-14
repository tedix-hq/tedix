---
"@tedix/cli": patch
---

Runners no longer start Git's automatic gc or maintenance while holding the shared source lock, so a repack cannot stall every run setup. Maintenance runs in the background after a fetch, at most hourly. Git commands under the lock stop after 60 seconds, and `checkout-prepared` names the process that held the lock while a setup waited.
