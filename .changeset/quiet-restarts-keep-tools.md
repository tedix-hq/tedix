---
"@tedix/cli": patch
---

A restarted runner now checks which agents and runners are available before it handles a held start request, so Work no longer moves to another tool just because the runner had only started.
