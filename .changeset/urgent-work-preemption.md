---
"@tedix/cli": patch
---

When every run slot on a Mac is busy and urgent Work is ready, the runner pauses the lowest-priority running task (low before normal; never high or urgent, and never one waiting for its push) and starts the urgent one in its slot. The paused task keeps its checkout and agent session and resumes when a slot frees, before new non-urgent Work starts. Both Work Items get a comment that names the other and the reason.
