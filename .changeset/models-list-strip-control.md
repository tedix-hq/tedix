---
"@tedix/cli": patch
---

`tedix models list` prints model refs, providers and unavailable reasons without terminal escape sequences, so a model id from organization data cannot rewrite the terminal.
