---
"@tedix/cli": patch
---

Dispatcher admission now scans receipt history and samples memory outside the machine-wide lock. Dashboards and dispatchers can check capacity without holding up other processes' reservation updates during those operations.
