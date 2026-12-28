---
"@tedix/cli": patch
---

`tedix audit search --json` and `tedix audit export` retrieve full audit pages when the gateway saves large responses for paged retrieval. JSON search keeps the next cursor, and exports still report when the row limit leaves matching events out.
