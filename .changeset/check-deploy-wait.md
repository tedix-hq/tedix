---
"@tedix/cli": patch
---

An independent check can report that a landed result is not deployed yet. The check then waits for Ship to deploy that commit and runs again, instead of failing and opening a fix that cannot deploy.
