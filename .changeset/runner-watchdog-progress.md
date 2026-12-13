---
"@tedix/cli": patch
---

The supervisor leaves slow runners alone while they log progress or renew active runs. If an overdue runner goes quiet, the supervisor requests a graceful restart so running tasks can continue.
