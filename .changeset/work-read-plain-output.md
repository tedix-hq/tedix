---
"@tedix/cli": patch
---

`tedix work readiness`, `tedix work wait` and `tedix work get` now print short text with a next step. Copy the command printed by `work wait` to continue from its cursor. Scripts that read these commands' output should pass `--json`.
