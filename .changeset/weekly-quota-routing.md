---
"@tedix/cli": patch
---

Fix weekly quota pacing in `lane serve`: expired usage windows no longer block an on-pace provider or hide a hard spending cap. Short usage windows and short status warnings no longer count as weekly usage, and monthly limits no longer hide an unnamed weekly allowance near its reset.
