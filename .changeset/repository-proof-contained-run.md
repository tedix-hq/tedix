---
"@tedix/cli": patch
---

Runner results that landed in another repository are accepted when a successful main run covers the commit or a later commit that contains it, even if someone else has pushed since. Before, the next push to a busy main could make a finished result fail.
