---
"@tedix/cli": patch
---

Require `--yes` for `tedix roles copy` and `tedix roles apply` when standard input is piped or redirected. Both commands exit before making changes and explain how to proceed.
