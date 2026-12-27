---
"@tedix/cli": patch
---

The storage pass now removes the Claude Code temp folders that finished runner sessions leave under `/tmp`, and reclaims `node_modules` from settled run checkouts that still hold uncommitted files.
