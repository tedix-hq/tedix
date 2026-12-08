---
"@tedix/cli": patch
---

Runner admission now holds new runs only when free RAM is under the floor (5 GiB by default) or macOS memory pressure is critical. CPU load and warning pressure no longer hold runs.
