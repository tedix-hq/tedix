---
"@tedix/cli": patch
---

`tedix work list` shows each accepted Work Item's readiness, the same check runners make before they start a task: `ready`, or the state and one-line reason it cannot start yet. `--disposition accepted` adds a count of ready and not-ready Work, and `--readiness ready|not-ready` keeps only one of them.
