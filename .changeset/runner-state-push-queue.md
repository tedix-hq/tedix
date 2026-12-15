---
"@tedix/cli": patch
---

`read_runner_state` now also reports each Mac checkout's push queue: how many pushes wait and for how long, how many lanes the train running now carries and how long it has run, and the durations of the last three trains. It reads the queue files read-only.
