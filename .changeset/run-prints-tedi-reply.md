---
"@tedix/cli": patch
---

`tedix run <id>` now prints the run's status and the tedi's final reply for a delegated run, and `--json` includes it as `assistantMessage`, instead of printing an oversized-result handle.
