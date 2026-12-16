---
"@tedix/cli": patch
---

`tedix work list --limit` now rejects a value outside 1 to 100 locally with the same message as the other list verbs, before any request is sent.
