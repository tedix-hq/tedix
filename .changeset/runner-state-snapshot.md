---
"@tedix/cli": patch
---

The runner state a tedi reads now starts with its UTC observation time, the window's start and end, the pause state and the CLI version answering. It counts held requests in the window apart from runs held now, and says unavailable instead of zero when a runner's log cannot be read.
