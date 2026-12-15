---
"@tedix/cli": patch
---

Runner lanes no longer report the multi-agent app as unresponsive while the runner itself is busy. Placing each task re-read every run record on the Mac (thousands of files) and held the runner for many seconds, so answers the app had already sent were counted as timeouts and the task was deferred. The runner now re-reads only changed run records, counts only its own free time toward the app's 15 s answer limit, and shares one project lookup across runs that start together. Time limits on the app's command-line checks count the same way.
