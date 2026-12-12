---
"@tedix/cli": patch
---

Offer routing only the executors whose runner on this machine serves the Work's project, when that project has runners of its own, so Work for an ops checkout no longer moves back and forth between runners without starting.
