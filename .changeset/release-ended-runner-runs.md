---
"@tedix/cli": patch
---

Runners no longer skip ready Work as "Already preparing or running here" after its Attempt ended. A run whose Attempt ended on the server and whose agent process is gone is released so a fresh Attempt can start. Work whose old run folder is still being cleaned up now waits for the cleanup and starts, instead of being skipped on every pass. The skip log now names the Attempt and its state.
