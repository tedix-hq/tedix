---
"@tedix/cli": minor
---

`tedix supervise runners` now shows a table (runner, executor, project, state, pid, log) in a terminal and JSON when piped or with `--json`. New `tedix supervise runners disable|enable|remove|restart <key>` edit the runners file under a lock, and the running supervisor applies the change at its next check.
