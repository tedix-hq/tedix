---
"@tedix/cli": patch
---

Runners retry queued progress updates when the lease worker restarts. If a step write stalls at the end of a turn, the runner checks for follow-ups and stop requests separately so the run can still finish.
