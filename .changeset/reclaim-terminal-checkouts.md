---
"@tedix/cli": patch
---

Reclaim settled and expired Attempt checkouts without waiting for disk pressure, save remaining work in Git recovery refs, and log the disk space freed. Startup sweeps apply the same cleanup to older runs while live interrupted Attempts keep their checkouts.
