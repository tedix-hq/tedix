---
"@tedix/cli": patch
---

`--paths` and `--hours` are rejected outside `tedix who`, and `tedix who` exits with a usage error when `--hours` is not a positive number instead of using 24.
