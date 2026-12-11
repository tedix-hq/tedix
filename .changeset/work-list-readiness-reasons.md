---
"@tedix/cli": patch
---

`tedix work list --disposition accepted` and `tedix work list --readiness not-ready` now end the first page with counts by readiness reason, including Work held at its failure limit and Work waiting for an independent Check or an executor.
