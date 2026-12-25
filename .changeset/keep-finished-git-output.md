---
"@tedix/cli": patch
---

On a busy machine the runner no longer reads an empty answer from a Git command that finished as its time limit passed. Ready tasks keep their start, and a checkout with uncommitted or unpushed work is not mistaken for a clean one.
