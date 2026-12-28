---
"@tedix/cli": patch
---

Restart a runner whose process stands still. `tedix supervise` now stops a runner that wrote nothing for four minutes and used no processor time, even while its runs go on, keeps those runs, waits longer before each further start, and says why in the runner's status. Time the computer slept does not count.
