---
"@tedix/cli": patch
---

`tedix lane run` now reports `--model-options must be a JSON object` when the flag contains malformed JSON or a value that is not an object.
