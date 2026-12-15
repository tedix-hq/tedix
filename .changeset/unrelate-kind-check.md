---
"@tedix/cli": patch
---

`tedix work unrelate` now checks `--kind` before contacting Tedix. A typo such as `blcoks` fails right away and lists the allowed kinds: blocks, supersedes, duplicates, references.
