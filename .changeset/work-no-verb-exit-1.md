---
"@tedix/cli": patch
---

`tedix work` with no verb now exits 1 (usage error) instead of 2, which is reserved for board conflicts and rejected evidence.
