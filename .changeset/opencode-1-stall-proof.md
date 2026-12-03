---
"@tedix/cli": patch
---

Check a stalled OpenCode 1.19 task correctly. The runner now reads the session with `opencode export` when `opencode session export` is unavailable, so a stalled turn with no open tool can be stopped and retried safely.
