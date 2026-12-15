---
"@tedix/cli": patch
---

A typo in `--priority`, `--risk` or `--review-policy` on `work accept`, `work priority`, `work edit`, `work create` and `work settle` now prints one line naming the flag, the allowed values and what you typed, instead of a raw validation error.
