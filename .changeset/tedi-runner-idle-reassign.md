---
"@tedix/cli": patch
---

A tedi runner no longer tries to take idle Work from other tools, and failover no longer picks a tedi as the new tool. Tedix only moves idle Work to an external agent, so these requests were refused on every pass and filled the runner log with `reassignment-retained` errors.
