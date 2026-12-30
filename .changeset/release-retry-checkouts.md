---
"@tedix/cli": patch
---

Local runners reclaim older retry checkouts while the latest checkout is still waiting for settlement. The runner saves unpushed commits and edits before removing a checkout and keeps checkouts that are still in use.
