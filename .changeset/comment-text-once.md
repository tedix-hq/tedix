---
"@tedix/cli": patch
---

`tedix work comment` and `work message` now refuse text given both positionally and by `--body`, `--text` or `--message`, or a repeated text flag, instead of posting only one of them.
