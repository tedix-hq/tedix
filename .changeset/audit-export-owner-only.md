---
"@tedix/cli": patch
---

`tedix audit export --out` now keeps the output file readable by its owner only, even when you export over an existing file with looser permissions, and reports its size in bytes correctly for non-ASCII content.
