---
"@tedix/cli": patch
---

`tedix memory export` now keeps the output file readable by its owner only, even when you export over an existing file with looser permissions.
