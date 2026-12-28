---
"@tedix/cli": patch
---

`tedix run` reads the compact Home run directly, so a failed read reports the original response without requesting the full run.
