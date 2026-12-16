---
"@tedix/cli": patch
---

Git commands used by `tedix who` and the neighbours check now time out after 10 seconds, or 30 seconds for a fetch. If `neighbours --fetch` cannot finish fetching, it reports the failure and scans the refs already on disk.
