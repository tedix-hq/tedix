---
"@tedix/cli": patch
---

A runner that restarts onto an updated CLI now keeps renewing the leases of runs the previous runner left until it continues each one. Before, its first pass could take longer than the five-minute lease, so local runs that were still working expired.
