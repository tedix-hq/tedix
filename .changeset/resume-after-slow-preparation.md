---
"@tedix/cli": patch
---

A run resumed after a supervisor restart renews its Attempt lease when preparing the session took longer than the lease, instead of failing with "Admission returned no live lease". A lease the server no longer accepts ends the resume cleanly so the Work is admitted again. A Mac that only turned its display off while the supervisor holds a sleep assertion on AC power is no longer treated as being in a macOS dark wake.
