---
"@tedix/cli": patch
---

Cap `tedix work activity --since` at 50 pages. If more activity may match, the command keeps the results it collected, marks them as truncated in JSON, and suggests narrowing `--since`.
