---
"@tedix/cli": patch
---

Keep following a tedi's task after the runner restarts, also when a read of its progress fails or its brief is too long to read back. Its checkout stays open while it works, and losing contact no longer counts as a failure of the task.
