---
"@tedix/cli": patch
---

When free disk falls within 50 GB of the 150 GB runner floor, automatic cleanup and `tedix storage clean` expire settled run folders early, oldest first, until that headroom is back. Unpushed and uncommitted work is still saved as a restore point first, and the supervisor log says how much was freed.
