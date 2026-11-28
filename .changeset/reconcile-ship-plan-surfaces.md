---
"@tedix/cli": patch
---

Reconcile runner deployment verification for shared-package changes against certified Ship `ship-plan` receipts so unrelated surfaces do not block verification, while still waiting for every owed surface and failing closed when receipts are missing or inconclusive.
