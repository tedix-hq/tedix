---
"@tedix/cli": patch
---

On macOS, each call to the system launchctl for the Tedix login service now returns a timeout failure after 30 seconds if the command hangs.
