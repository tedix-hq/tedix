---
"@tedix/cli": patch
---

`tedix flow` and `tedix skill` commands with `--watch` no longer keep waiting after the time you asked for. Before, a watch could wait almost five extra seconds.
