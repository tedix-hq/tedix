---
"@tedix/cli": patch
---

The CLI no longer lets its session-scope folder grow without limit. Each call removes its own lock folder when it finishes, and every ten minutes it deletes scope files and lock folders older than two hours.
