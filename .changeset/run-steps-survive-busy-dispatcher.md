---
"@tedix/cli": patch
---

`tedix lane serve` no longer fails a run's step send because the dispatcher was too busy to read the lease worker's answer: the call's time limit now counts only time the dispatcher could read it. The lease worker sends one run's steps one at a time, and a single failed send is logged as `run-steps-retrying` and retried with the same steps; `run-steps-failed` now means two sends in a row failed.
