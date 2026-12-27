---
"@tedix/cli": patch
---

`tedix growth list` and `tedix growth latest` now work for a tedi with a long
history. The table asks only for the figures it prints, and `--json` reads a
large history in parts instead of stopping with "result truncated by gateway".
`latest` says so when a tedi has no snapshots yet instead of failing.
