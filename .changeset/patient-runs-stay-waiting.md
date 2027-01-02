---
"@tedix/cli": patch
---

A restarted runner that cannot read runner health yet now keeps its interrupted runs waiting, and recovers them once it can. Meanwhile they no longer hold back other work on the computer.
