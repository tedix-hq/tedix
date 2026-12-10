---
"@tedix/cli": minor
---

`tedix status --watch [seconds]` keeps the status dashboard up to date. In a terminal it redraws in place; with `--json` or a pipe it prints a new block only when something changed. Failed reads retry with a longer wait, and Ctrl-C stops it.
