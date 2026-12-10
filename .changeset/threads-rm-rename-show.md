---
"@tedix/cli": patch
---

`tedix threads` can now show, remove and rename a saved conversation: `threads show <name>` prints its id, `threads rm <name>` forgets it, and `threads rename <old> <new>` keeps the conversation and needs `--force` to replace an existing name.
