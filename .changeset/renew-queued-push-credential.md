---
"@tedix/cli": patch
---

A run whose push is still waiting in the push queue after its turn ends keeps its Tedix credential. The dispatcher already kept the Attempt open while the push waited, but stopped renewing the run's own credential, so a long push train refused the push at Work authorization and re-ran its checks for the other runs.
