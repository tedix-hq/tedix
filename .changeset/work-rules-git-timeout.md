---
"@tedix/cli": patch
---

Limit each Git read in `tedix work rules` to 20 seconds and use the requested checkout even when a Git hook supplies another repository's environment.
