---
"@tedix/cli": patch
---

A Mac on battery no longer renews its login while the lid is closed with no external display, or while its sleep state can't be read. The renewal waits and tries again, so a Mac going to sleep can't lose the new login. `renewals.log` now records which check decided.
