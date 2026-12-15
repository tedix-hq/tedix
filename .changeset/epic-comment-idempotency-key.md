---
"@tedix/cli": patch
---

`tedix work comment` refuses `--idempotency-key` when the ID is an epic, instead of posting the comment without the key. Epic comments cannot be deduplicated, so a retry could post twice; the CLI now posts nothing and says so.
