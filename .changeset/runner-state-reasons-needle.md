---
"@tedix/cli": patch
---

`read_runner_state` now lists the top reasons for the event you name, per runner and across runners, and takes a `needle` that returns the newest matching dispatcher.log and supervisor.log lines in the window.
