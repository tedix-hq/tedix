---
"@tedix/cli": patch
---

`tedix members list` checks that `--limit` is between 1 and 100 and `--offset` is a whole number written with decimal digits before contacting Tedix.
