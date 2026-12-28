---
"@tedix/cli": patch
---

`tedix work list` no longer repeats a refused read for servers that lack readiness. `tedix storage clean` no longer scans restore points for dependency folders saved before 19 December, and its report shows how many restore points it pruned.
