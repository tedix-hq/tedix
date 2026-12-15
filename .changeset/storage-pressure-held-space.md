---
"@tedix/cli": patch
---

When free disk stays short of the target, `tedix storage clean` and the supervisor log now say what keeps the space: the bytes held by run folders that are live, protected (with the reason), without a settled receipt, failed with an error, or not reached, and the largest of those folders. The supervisor no longer repeats an unchanged "expired 0" line every few minutes.
