---
"@tedix/cli": patch
---

`tedix supervise logs -n` now reads each part of the log once, so showing many lines takes less disk reading.
