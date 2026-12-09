---
"@tedix/cli": patch
---

The dispatcher no longer holds a task forever when its run waits on a question raised on another Work Item, such as the parent task it serves. It used to log "Work wait returned a cursor for another request" about every minute because an answer to that other question can never resume the task. It now records `interaction-wait-released` and dispatches the task again. A wait position the server refuses is also dropped, so the next check starts fresh instead of failing the same way.
