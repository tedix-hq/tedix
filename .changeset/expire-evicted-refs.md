---
"@tedix/cli": patch
---

Storage cleanup now deletes saved work in `refs/lane-evicted` once it is older than the restore point keep time (90 days by default), and `tedix storage clean` reports how many it pruned.
