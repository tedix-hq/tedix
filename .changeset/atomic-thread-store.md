---
"@tedix/cli": patch
---

Saved conversation names in `threads.json` are written to a temporary file and renamed, so an interrupted write no longer resets them.
