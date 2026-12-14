---
"@tedix/cli": minor
---

`tedix work pause <id> [--reason <why>]` pauses the running Attempt on a Work Item, and `tedix work resume <id>` continues it from the same agent session. A paused Attempt keeps its checkout and session, does not count as a failed run, and cannot resume once the Work has changed version.
