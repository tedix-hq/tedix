---
"@tedix/cli": patch
---

On the T3 lane, a run that ends while a task it started in the background (such as a queued push) is still running no longer settles right away. The runner waits for the T3 server to continue the thread when the task ends, for up to two and a half hours, and settles from that answer.
