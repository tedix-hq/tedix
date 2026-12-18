---
"@tedix/cli": patch
---

On a Mac, `read_health` now reports free, inactive and speculative memory separately, plus free + inactive, so a 5 GB free + inactive memory floor can be checked directly.
