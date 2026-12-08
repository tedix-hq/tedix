---
"@tedix/cli": patch
---

Runners start ready Work sooner. When a runner moves a task to another tool, it now tells that tool's runner on the same machine to check the task at once instead of waiting for its next pass. A failed write or step for one task no longer ends the runner's whole pass; the runner skips that task for a minute and keeps starting the rest.
