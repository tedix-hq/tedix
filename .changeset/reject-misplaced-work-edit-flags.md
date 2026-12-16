---
"@tedix/cli": patch
---

`tedix work` now rejects `--title` and `--description-file` outside `work edit` instead of silently ignoring them. For `work create`, pass the title as an argument and use `--description` for the description.
