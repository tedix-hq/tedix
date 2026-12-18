---
"@tedix/cli": patch
---

`tedix work find` now rejects `--executor`, `--class`, `--objective`, `--parent`, and `--search` before sending a request. The error lists the filters `work find` supports.
