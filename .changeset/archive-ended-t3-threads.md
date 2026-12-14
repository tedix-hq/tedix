---
"@tedix/cli": patch
---

The runner now archives a T3 thread once its run has ended, and archives older finished runner threads in batches, so the T3 host's thread list and store stop growing with every run. Archived threads keep their transcript, so the link on a Work Item still opens it.
