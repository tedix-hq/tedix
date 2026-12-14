---
"@tedix/cli": patch
---

Removing or compacting a run checkout now moves its installed dependencies aside for the next run with the same lockfile, instead of deleting them file by file. On macOS this removes about 165,000 file-system events per checkout, which kept fseventsd busy under many concurrent runs.
