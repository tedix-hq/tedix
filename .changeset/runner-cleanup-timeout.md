---
"@tedix/cli": patch
---

When the runner cannot check a checkout before cleanup because Git takes too long, the message now reports the actual time limit, such as 90 seconds for `git status`.
