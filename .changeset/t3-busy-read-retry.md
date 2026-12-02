---
"@tedix/cli": patch
---

Thread-host runs now retry a read that fails because the thread host's database is busy, both while following a run and when resuming one, instead of ending the run.
