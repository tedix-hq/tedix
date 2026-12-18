---
"@tedix/cli": patch
---

`tedix work run` now keeps the attempt active while the command runs and records its result even when the server returns a different session key than the local CLI uses.
