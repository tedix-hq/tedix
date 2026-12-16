---
"@tedix/cli": patch
---

`tedix who` now stops with a clear message and exit code 1 when run outside a git repository, instead of reporting an empty scan and exiting 0.
