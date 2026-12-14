---
"@tedix/cli": patch
---

Runners no longer skip ready Work or fail a task's preparation when a busy or sleeping Mac makes a Tedix read miss its deadline. A read whose deadline fired late gets back the time the runner was paused, and a read cut short by its deadline is tried once more even after its time budget is spent. Dispatcher health reports get the same retry, so they stay current under load.
