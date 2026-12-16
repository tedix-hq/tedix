---
"@tedix/cli": patch
---

A runner lane whose credential renewal is delayed by slow credential exchanges no longer loses its queued push. The dispatcher records each renewal it tries in the lane's store, so the lane reports its run as ended only when the dispatcher has stopped renewing it, and the push gate waits for a delayed renewal instead of refusing the push after a minute.
