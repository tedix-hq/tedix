---
"@tedix/cli": patch
---

Stop runners on a Mac standing still while a run checkout receives its dependencies. The dependency folders are now copied package by package, so other processes can keep renaming files in between.
