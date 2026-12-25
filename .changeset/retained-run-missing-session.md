---
"@tedix/cli": patch
---

A task whose earlier run lost its saved session starts again by itself. The runner checks such a task at most twice an hour instead of on every pass, and keeps its checkout and unpushed commits.
