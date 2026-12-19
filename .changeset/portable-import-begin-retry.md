---
"@tedix/cli": patch
---

`tedix tedi import` now waits and retries when Tedix rate-limits the start of an import, instead of failing the whole import.
