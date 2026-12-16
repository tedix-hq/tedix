---
"@tedix/cli": patch
---

`tedix work submit-evidence` now drops the cached Attempt when the server refuses it as taken over or stale, so later calls fail locally instead of submitting under a dead Attempt id. The message points to the Work Item.
